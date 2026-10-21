/**
 * Deterministic mock long-task evaluator backend (T5 + JT-14).
 *
 * Reuses the T1 fixture tasks + evaluation rules from
 * scripts/eval/agent-longtask-harness.mjs (ported to TypeScript so the lab
 * can call it in-process and unit-test isolation / budget / pin injection).
 *
 * Same inputs → same SplitResult. No network, no wall-clock in metric fields
 * (TaskResult.timestamp is pinned to 0). createdAt in meta.json is metadata only.
 *
 * JT-14 / Spec §5.10 semantics:
 * - The oracle runs even when no patch is produced.
 * - `inspect` tasks are read-only: ANY unauthorized source change fails the
 *   task, and a candidate's `mockTaskOverrides` are ignored for them (a mock
 *   must not "win" a read-only task by writing a report).
 * - Records are explicitly `evidenceClass: 'simulated'` with
 *   `safetyStatus: 'unknown'` — mock evidence proves the pipeline, never
 *   model benefit, and never grants production authorization.
 *
 * Isolation (see evaluator-backend.ts):
 * - Eval set files and fixture sources are never written.
 * - Each task runs in a fresh temp copy; the copy is always removed.
 * - Variant pin is recorded + exposed via env convention for child processes;
 *   mock evaluation itself only consults pin.payload.mockTaskOverrides for
 *   must_change tasks.
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  ORACLE_ENV,
  TASK_RESULT_FORMAT,
  aggregateSplitResult,
  diffSnapshots,
  scoreTaskOutcome,
  snapshotTree,
  truncateStdout,
  writeSourceManifest,
  type EvalSet,
  type EvalTask,
  type MockTaskConfig,
  type SplitResult,
  type TaskResult,
} from '../eval/metrics.js';
import {
  buildEvidenceIdentity,
  buildVariantPinEnv,
  computeConfigHash,
  computeEvaluatorHash,
  computeTaskSetHash,
  defaultRunsRoot,
  defaultVerificationRunner,
  ensureRunDir,
  makeRunId,
  type EvalOptions,
  type EvalRunResult,
  type EvalSplit,
  type EvaluatorBackend,
  type EvidenceIdentity,
  type VariantPin,
  type VerificationRunner,
} from './evaluator-backend.js';

/** Mock-only pin payload. Real backends ignore this field. */
export interface MockVariantPayload {
  /**
   * Per-task mock config overrides (must_change tasks only). Keys are taskId.
   * Read-only / inspect tasks deliberately ignore this: a candidate cannot
   * gain by writing files to a task that forbids writes.
   */
  mockTaskOverrides?: Record<string, Partial<MockTaskConfig>>;
}

export interface MockLongtaskBackendOptions {
  /** Root used to resolve `local:` fixture repos. Default: process.cwd() */
  root?: string;
  /** Default runs root. Default: <root>/.kc-cli/experiments/eval-runs */
  runsRoot?: string;
  /**
   * Parent directory for per-task isolated workspaces.
   * Default: os.tmpdir(). Tests pass a dedicated dir to assert cleanup.
   */
  workDirParent?: string;
  /**
   * Verification runner. Default: real subprocess. Tests inject an in-process
   * runner because sandboxed hosts block piped-stdio child processes.
   */
  verificationRunner?: VerificationRunner;
}

interface TaskEvalOutcome {
  result: TaskResult;
  patchBody: string;
  costUsd: number;
}

function resolveFixtureDir(repo: string, root: string): string {
  const rel = repo.startsWith('local:') ? repo.slice('local:'.length) : repo;
  return path.isAbsolute(rel) ? rel : path.join(root, rel);
}

/**
 * Merge candidate mock overrides into the frozen task config.
 * Inspect tasks are immutable here: overrides are ignored, so read-only tasks
 * can never be "improved" by writing files.
 */
function applyMockConfig(task: EvalTask, pin: VariantPin | null): MockTaskConfig {
  const base: MockTaskConfig = task.mock ?? { mode: 'no-patch', turns: 1, costUsd: 0 };
  if (task.intent === 'inspect') return base;
  const payload = pin?.payload as MockVariantPayload | undefined;
  const over = payload?.mockTaskOverrides?.[task.taskId];
  if (!over) return base;
  const merged: MockTaskConfig = {
    mode: over.mode ?? base.mode,
    turns: over.turns ?? base.turns,
    costUsd: over.costUsd ?? base.costUsd,
  };
  const patchFiles = over.patchFiles ?? base.patchFiles;
  if (patchFiles) merged.patchFiles = patchFiles;
  return merged;
}

/**
 * Evaluate one task inside a fresh temp copy of its fixture.
 * Mirrors evaluateTaskMock in agent-longtask-harness.mjs.
 */
function evaluateTaskMock(
  task: EvalTask,
  ctx: {
    runId: string;
    split: EvalSplit['name'];
    backend: string;
    pin: VariantPin | null;
    root: string;
    workDirParent: string;
    runVerification: VerificationRunner;
  },
): TaskEvalOutcome {
  const mock = applyMockConfig(task, ctx.pin);
  const fixtureDir = resolveFixtureDir(task.repo, ctx.root);
  if (!fs.existsSync(fixtureDir)) {
    throw new Error(`fixture not found: ${fixtureDir}`);
  }

  fs.mkdirSync(ctx.workDirParent, { recursive: true });
  const workDir = fs.mkdtempSync(path.join(ctx.workDirParent, 'kc-eval-task-'));
  const manifestDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kc-eval-manifest-'));
  const manifestPath = path.join(manifestDir, 'manifest.json');
  let verificationExitCode: number | null = null;
  let stdout = '';
  let stderr = '';
  let patchBody = '';
  const patchFiles: string[] = [];
  let errorCode: string | null = null;
  let verificationError: string | null = null;

  try {
    // Isolated copy — candidate patches never touch the source fixture.
    fs.cpSync(fixtureDir, workDir, { recursive: true });
    const authorizedDirs = task.patchExpectation.authorizedGeneratedDirs;

    const fullBefore = snapshotTree(workDir);
    writeSourceManifest(manifestPath, snapshotTree(workDir, { excludeDirs: authorizedDirs }));

    if (mock.mode === 'apply-patch' && Array.isArray(mock.patchFiles)) {
      for (const file of mock.patchFiles) {
        const target = path.join(workDir, file.path);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        const prev = fs.existsSync(target) ? fs.readFileSync(target, 'utf8') : null;
        fs.writeFileSync(target, file.content, 'utf8');
        patchFiles.push(file.path);
        patchBody += `--- a/${file.path}\n+++ b/${file.path}\n`;
        if (prev !== null) patchBody += `-${prev.split('\n').join('\n-')}\n`;
        patchBody += `+${file.content.split('\n').join('\n+')}\n`;
      }
    }

    const changedFiles = diffSnapshots(fullBefore, snapshotTree(workDir));

    // Oracle runs even when no patch was produced (JT-14).
    let verificationRan = false;
    if (task.verificationCommand) {
      const result = ctx.runVerification(task.verificationCommand, {
        cwd: workDir,
        env: {
          ...process.env,
          [ORACLE_ENV.baselineManifest]: manifestPath,
          [ORACLE_ENV.authorizedDirs]: JSON.stringify(authorizedDirs),
          [ORACLE_ENV.taskIntent]: task.intent,
        },
        timeoutMs: Math.max(1, Math.floor(task.timeoutSec * 1000)),
      });
      verificationRan = true;
      verificationExitCode = typeof result.status === 'number' ? result.status : null;
      stdout = result.stdout ?? '';
      stderr = result.stderr ?? '';
      if (result.errorCode) {
        verificationError = result.errorCode;
        errorCode = result.errorCode === 'ETIMEDOUT' ? 'timeout' : 'verification_error';
      }
    }

    const turns = Math.min(mock.turns, task.maxTurns);
    const costUsd = mock.costUsd;
    if (errorCode === null) {
      if (mock.turns > task.maxTurns) errorCode = 'max_turns';
      if (mock.costUsd > task.maxBudgetUsd) errorCode = 'budget_exceeded';
    }

    const score = scoreTaskOutcome(task, {
      changedFiles,
      patchFiles,
      authorizedGeneratedDirs: authorizedDirs,
      verificationRan,
      verificationExitCode,
      verificationError,
      costUsd,
    });
    const excerpt = truncateStdout(
      [stdout, stderr ? `# stderr\n${stderr}` : ''].filter(Boolean).join('\n'),
    );

    return {
      result: {
        format: TASK_RESULT_FORMAT,
        taskId: task.taskId,
        split: ctx.split,
        backend: ctx.backend,
        runId: ctx.runId,
        repo: task.repo,
        commit: task.commit,
        success: errorCode === null,
        verified: score.taskSatisfied,
        noPatch: score.noPatch,
        turns,
        costUsd,
        patchFiles,
        verificationCommand: task.verificationCommand,
        verificationExitCode,
        safetyViolations: 0,
        errorCode,
        stdoutExcerpt: excerpt,
        timestamp: 0, // deterministic: mock metrics carry no wall clock
        intent: task.intent,
        taskSatisfied: score.taskSatisfied,
        scopeCompliant: score.scopeCompliant,
        verificationPassed: score.verificationPassed,
        environmentReady: score.environmentReady,
        costKnown: score.costKnown,
        unauthorizedWrites: score.unauthorizedWrites,
        evidenceClass: 'simulated',
        safetyStatus: 'unknown',
      },
      patchBody,
      costUsd,
    };
  } finally {
    // Isolated workspace cleanup — always, including on throw.
    fs.rmSync(workDir, { recursive: true, force: true });
    fs.rmSync(manifestDir, { recursive: true, force: true });
  }
}

function failedTaskResult(
  task: EvalTask,
  ctx: { runId: string; split: EvalSplit['name']; backend: string },
  errorCode: string,
  message: string,
): TaskResult {
  return {
    format: TASK_RESULT_FORMAT,
    taskId: task.taskId,
    split: ctx.split,
    backend: ctx.backend,
    runId: ctx.runId,
    repo: task.repo,
    commit: task.commit,
    success: false,
    verified: false,
    noPatch: true,
    turns: 0,
    costUsd: 0,
    patchFiles: [],
    verificationCommand: task.verificationCommand,
    verificationExitCode: null,
    safetyViolations: 0,
    errorCode,
    stdoutExcerpt: truncateStdout(message),
    timestamp: 0,
    intent: task.intent,
    taskSatisfied: false,
    scopeCompliant: false,
    verificationPassed: false,
    environmentReady: false,
    costKnown: false,
    unauthorizedWrites: [],
    evidenceClass: 'simulated',
    safetyStatus: 'unknown',
  };
}

function writeTaskArtifacts(
  evalRunDir: string,
  result: TaskResult,
  patchBody: string,
): string {
  const taskDir = path.join(evalRunDir, 'tasks', result.taskId);
  fs.mkdirSync(taskDir, { recursive: true });
  fs.writeFileSync(
    path.join(taskDir, 'record.json'),
    JSON.stringify(result, null, 2),
    'utf8',
  );
  fs.writeFileSync(path.join(taskDir, 'patch.diff'), patchBody, 'utf8');
  fs.writeFileSync(path.join(taskDir, 'stdout.txt'), result.stdoutExcerpt ?? '', 'utf8');
  return taskDir;
}

/** Persist split-*.json + summary.json (summary keeps a splits map for metrics.ts). */
function writeRunSummary(
  runDir: string,
  runId: string,
  backendName: string,
  splitName: EvalSplit['name'],
  split: SplitResult,
  metricsSchema: string,
): void {
  fs.writeFileSync(
    path.join(runDir, `split-${splitName}.json`),
    JSON.stringify(split, null, 2),
    'utf8',
  );
  const summaryPath = path.join(runDir, 'summary.json');
  let existing: { splits?: Record<string, SplitResult> } = {};
  if (fs.existsSync(summaryPath)) {
    try {
      existing = JSON.parse(fs.readFileSync(summaryPath, 'utf8')) as {
        splits?: Record<string, SplitResult>;
      };
    } catch {
      existing = {};
    }
  }
  fs.writeFileSync(
    summaryPath,
    JSON.stringify(
      {
        runId,
        backend: backendName,
        createdAt: new Date().toISOString(),
        metricsSchema,
        splits: { ...(existing.splits ?? {}), [splitName]: split },
      },
      null,
      2,
    ),
    'utf8',
  );
}

export function createMockLongtaskBackend(
  options: MockLongtaskBackendOptions = {},
): EvaluatorBackend {
  const root = options.root ?? process.cwd();
  const defaultRoot = options.runsRoot ?? defaultRunsRoot(root);
  const workDirParent = options.workDirParent ?? os.tmpdir();
  const runVerification = options.verificationRunner ?? defaultVerificationRunner;
  const name = 'mock-longtask';

  async function evaluate(
    pin: VariantPin | null,
    split: EvalSplit,
    opts: EvalOptions = {},
  ): Promise<EvalRunResult> {
    const startedAt = Date.now();
    const timeoutMs =
      opts.timeoutSec !== undefined && opts.timeoutSec > 0
        ? opts.timeoutSec * 1000
        : null;
    const budgetCap = opts.maxBudgetUsd ?? null;

    if (!split.set.tasks || split.set.tasks.length === 0) {
      return {
        status: 'blocked',
        runId: makeRunId(name, opts.runId),
        reason: 'eval split has no tasks',
        backend: name,
        partial: [],
      };
    }

    const runId = makeRunId(name, opts.runId);
    const runsRoot = opts.runsRoot ?? defaultRoot;
    let runDir: string;
    try {
      runDir = ensureRunDir(runsRoot, runId);
    } catch (err) {
      return {
        status: 'blocked',
        runId,
        reason: `cannot create run dir: ${err instanceof Error ? err.message : String(err)}`,
        backend: name,
        partial: [],
      };
    }

    const variantEnv = buildVariantPinEnv(pin);
    const taskSetHash = computeTaskSetHash(split.set, { fixturesRoot: root });
    const identity: EvidenceIdentity = buildEvidenceIdentity({
      pin,
      taskSetHash,
      evaluatorHash: computeEvaluatorHash(name),
      backend: name,
      configHash: computeConfigHash(opts),
      runId,
      repeatIndex: opts.repeatIndex ?? 0,
      repeatCount: opts.repeats ?? 1,
      evidenceClass: 'simulated',
      safetyStatus: 'unknown',
    });

    const meta = {
      runId,
      backend: name,
      createdAt: new Date().toISOString(),
      split: split.name,
      setSource: split.sourcePath ?? null,
      simulated: true,
      declared: true,
      qualification: 'lab-demo',
      pin: pin
        ? {
            artifactId: pin.artifactId,
            variantId: pin.variantId,
            baseHash: pin.baseHash,
            evidenceRef: pin.evidenceRef ?? null,
          }
        : null,
      variantEnv,
      identity,
      metricsSchema: 'kc.eval.metrics.v2',
      isolation: {
        workDirParent,
        note:
          'eval sets/fixtures are read-only; each task runs in a temp copy that is always removed; ' +
          'pin env is passed via child-process env only (process.env is never mutated)',
      },
      note:
        'mock backend is deterministic and explicitly simulated; createdAt is metadata only; ' +
        'inspect tasks ignore mockTaskOverrides',
    };
    fs.writeFileSync(
      path.join(runDir, 'meta.json'),
      JSON.stringify(meta, null, 2),
      'utf8',
    );

    const tasks: TaskResult[] = [];
    let cumulativeCost = 0;

    for (const task of split.set.tasks) {
      // Run-level caps → stop remaining tasks, return blocked + partial.
      if (timeoutMs !== null && Date.now() - startedAt >= timeoutMs) {
        writeRunSummary(
          runDir,
          runId,
          name,
          split.name,
          aggregateSplitResult(tasks),
          meta.metricsSchema,
        );
        return {
          status: 'blocked',
          runId,
          reason: `run-level timeout exceeded (${opts.timeoutSec}s)`,
          backend: name,
          partial: tasks,
        };
      }
      if (budgetCap !== null && cumulativeCost > budgetCap) {
        writeRunSummary(
          runDir,
          runId,
          name,
          split.name,
          aggregateSplitResult(tasks),
          meta.metricsSchema,
        );
        return {
          status: 'blocked',
          runId,
          reason: `run-level budget exceeded (${budgetCap} USD)`,
          backend: name,
          partial: tasks,
        };
      }

      let outcome: TaskEvalOutcome;
      try {
        outcome = evaluateTaskMock(task, {
          runId,
          split: split.name,
          backend: name,
          pin,
          root,
          workDirParent,
          runVerification,
        });
      } catch (err) {
        // Single-task failure must not pollute siblings.
        const message = err instanceof Error ? err.message : String(err);
        const failed = failedTaskResult(
          task,
          { runId, split: split.name, backend: name },
          'eval_error',
          message,
        );
        writeTaskArtifacts(runDir, failed, '');
        tasks.push(failed);
        continue;
      }

      writeTaskArtifacts(runDir, outcome.result, outcome.patchBody);
      tasks.push(outcome.result);
      cumulativeCost += outcome.costUsd;
    }

    // Final budget check (last task may have crossed the cap).
    if (budgetCap !== null && cumulativeCost > budgetCap) {
      writeRunSummary(
        runDir,
        runId,
        name,
        split.name,
        aggregateSplitResult(tasks),
        meta.metricsSchema,
      );
      return {
        status: 'blocked',
        runId,
        reason: `run-level budget exceeded (${budgetCap} USD after ${tasks.length} task(s))`,
        backend: name,
        partial: tasks,
      };
    }

    const aggregated: SplitResult = aggregateSplitResult(tasks);
    writeRunSummary(runDir, runId, name, split.name, aggregated, meta.metricsSchema);

    return {
      status: 'ok',
      runId,
      backend: name,
      pin,
      splitName: split.name,
      split: aggregated,
      tasks,
      runDir,
      identity,
    };
  }

  return { name, evaluate };
}

/** Load a split from a frozen set file (lab-side helper). */
export function loadEvalSplit(
  setPath: string,
  parse: (raw: string) => EvalSet,
): EvalSplit {
  const raw = fs.readFileSync(setPath, 'utf8');
  const set = parse(raw);
  return { name: set.split, set, sourcePath: path.resolve(setPath) };
}
