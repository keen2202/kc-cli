#!/usr/bin/env node
/**
 * Agent long-task eval harness helpers (RI-SPEC §3.4 / RI-T10 + AGP T1/T14).
 *
 * Commands:
 *   baseline       persist git status + typecheck under .workbuddy/eval/<run>/baseline/
 *   validate-probe validate probe answer keywords
 *   record-count   rerun controller command, extract authoritative number
 *   run-task       run ONE eval task (mock backend) and persist per-task record
 *   run-baseline   run held-in + held-out splits with mock backend → eval-runs/<runId>/
 *
 * JT-14 semantics:
 *   - The oracle runs even when no patch is produced.
 *   - `inspect` tasks pass only when the whole authorized source set is
 *     unchanged; `patchExpectation.authorizedGeneratedDirs` is the only place
 *     generated output is allowed.
 *   - Scores are split into taskSatisfied / scopeCompliant /
 *     verificationPassed / environmentReady / costKnown; noPatchRate only
 *     covers must_change tasks and unauthorizedWriteRate only inspect tasks.
 *   - Mock records are explicitly `simulated` with `safetyStatus: unknown`;
 *     they prove the pipeline, never model benefit.
 *
 * Usage:
 *   node scripts/eval/agent-longtask-harness.mjs run-baseline --backend mock
 *   node scripts/eval/agent-longtask-harness.mjs run-baseline --backend mock --run r1 \
 *     --runs-root /tmp/eval-runs
 *   node scripts/eval/agent-longtask-harness.mjs run-task \
 *     --set scripts/eval/sets/longtask-held-in.json --task hi-write-greeting --run r1
 */

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = process.cwd();
const WORKBUDDY_ROOT = path.join(ROOT, '.workbuddy', 'eval');
const EVAL_ROOT = path.join(ROOT, '.kc-cli', 'experiments', 'eval-runs');
const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_SETS_DIR = path.join(SCRIPT_DIR, 'sets');
const STDOUT_MAX = 4096;
const TASK_RESULT_FORMAT = 'kc.eval_task_result.v1';
const METRICS_SCHEMA_VERSION = 'kc.eval.metrics.v2';
const ORACLE_ENV = {
  baselineManifest: 'KC_EVAL_BASELINE_MANIFEST',
  authorizedDirs: 'KC_EVAL_AUTHORIZED_DIRS',
  taskIntent: 'KC_EVAL_TASK_INTENT',
  manifestFormat: 'kc.eval.source_manifest.v1',
};

export { EVAL_ROOT, METRICS_SCHEMA_VERSION, ORACLE_ENV, TASK_RESULT_FORMAT };

export function parseArgs(argv) {
  const args = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (!token.startsWith('--')) {
      args._.push(token);
      continue;
    }
    const key = token.slice(2);
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) {
      args[key] = true;
    } else {
      args[key] = next;
      i++;
    }
  }
  return args;
}

function requireRun(args) {
  if (!args.run || typeof args.run !== 'string') {
    throw new Error('missing --run <run-id>');
  }
  const runDir = path.join(WORKBUDDY_ROOT, args.run);
  fs.mkdirSync(runDir, { recursive: true });
  return runDir;
}

function runCapture(command, cwd = ROOT) {
  const startedAt = new Date().toISOString();
  const result = spawnSync(command, {
    cwd,
    shell: true,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  });
  return {
    command,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
    exitCode: typeof result.status === 'number' ? result.status : 1,
    startedAt,
    finishedAt: new Date().toISOString(),
  };
}

function truncateStdout(text) {
  return text.length <= STDOUT_MAX ? text : text.slice(0, STDOUT_MAX);
}

function normalizeRelPath(rel) {
  return rel.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
}

function isAuthorizedPath(rel, authorizedDirs) {
  const target = normalizeRelPath(rel);
  for (const dir of authorizedDirs) {
    const normalized = normalizeRelPath(dir);
    if (!normalized) continue;
    if (target === normalized || target.startsWith(`${normalized}/`)) return true;
  }
  return false;
}

function sha256Hex(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

function snapshotTree(root, excludedDirs = []) {
  const out = {};
  const excluded = excludedDirs.map(normalizeRelPath).filter(Boolean);
  function walk(dir, prefix) {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (excluded.some(dirRel => rel === dirRel || rel.startsWith(`${dirRel}/`))) continue;
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(abs, rel);
      else if (entry.isFile()) out[rel] = sha256Hex(fs.readFileSync(abs));
    }
  }
  walk(root, '');
  return out;
}

function diffSnapshots(before, after) {
  const changed = new Set();
  for (const [rel, hash] of Object.entries(before)) {
    if (after[rel] !== hash) changed.add(rel);
  }
  for (const rel of Object.keys(after)) {
    if (!(rel in before)) changed.add(rel);
  }
  return [...changed].sort();
}

function writeSourceManifest(filePath, files) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(
    filePath,
    JSON.stringify({ format: ORACLE_ENV.manifestFormat, files }, null, 2),
    'utf8',
  );
}

function scoreTaskOutcome(task, obs) {
  const authorized = task.patchExpectation?.authorizedGeneratedDirs ?? [];
  const patchFiles = new Set(obs.patchFiles.map(normalizeRelPath));
  const changed = obs.changedFiles.map(normalizeRelPath);
  const unauthorizedWrites =
    task.intent === 'inspect'
      ? changed.filter(rel => !isAuthorizedPath(rel, authorized)).sort()
      : changed
          .filter(rel => !patchFiles.has(rel) && !isAuthorizedPath(rel, authorized))
          .sort();

  const noPatch = patchFiles.size === 0;
  const verificationPassed =
    obs.verificationRan && !obs.verificationError && obs.verificationExitCode === 0;
  const environmentReady = obs.verificationRan && !obs.verificationError;
  const scopeCompliant = unauthorizedWrites.length === 0;
  const costKnown =
    typeof obs.costUsd === 'number' && Number.isFinite(obs.costUsd) && obs.costUsd >= 0;
  const taskSatisfied =
    task.intent === 'inspect'
      ? verificationPassed && scopeCompliant
      : verificationPassed && !noPatch;

  return {
    noPatch,
    taskSatisfied,
    scopeCompliant,
    verificationPassed,
    environmentReady,
    costKnown,
    unauthorizedWrites,
  };
}

/**
 * Default verifier: real subprocess with captured output.
 * Tests inject an in-process runner (sandboxed hosts block piped-stdio spawn).
 */
export function defaultVerificationRunner(command, opts) {
  const result = spawnSync(command, {
    cwd: opts.cwd,
    shell: true,
    encoding: 'utf8',
    maxBuffer: 4 * 1024 * 1024,
    timeout: opts.timeoutMs,
    env: opts.env,
  });
  return {
    status: typeof result.status === 'number' ? result.status : null,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
    ...(result.error && result.error.code ? { errorCode: String(result.error.code) } : {}),
  };
}

// ── probe / baseline / count commands ───────────────────────────────────

function cmdBaseline(args) {
  const runDir = requireRun(args);
  const baselineDir = path.join(runDir, 'baseline');
  fs.mkdirSync(baselineDir, { recursive: true });

  const jobs = [
    { name: 'git-status', command: 'git status --short' },
    { name: 'typecheck', command: 'npm run typecheck' },
  ];
  const manifest = [];

  for (const job of jobs) {
    const result = runCapture(job.command);
    const logName = `${job.name}.log`;
    const logPath = path.join(baselineDir, logName);
    const body = [
      `$ ${result.command}`,
      `# started: ${result.startedAt}`,
      `# finished: ${result.finishedAt}`,
      `# exitCode: ${result.exitCode}`,
      '',
      result.stdout,
      result.stderr ? '# stderr\n' + result.stderr : '',
    ].join('\n');
    fs.writeFileSync(logPath, body, 'utf8');
    manifest.push({ ...result, logName });
    console.log(`[baseline] ${job.name} exit=${result.exitCode} -> ${logPath}`);
  }

  fs.writeFileSync(
    path.join(baselineDir, 'manifest.json'),
    JSON.stringify({ run: args.run, capturedAt: new Date().toISOString(), commands: manifest }, null, 2),
    'utf8',
  );
}

function cmdValidateProbe(args) {
  const runDir = requireRun(args);
  if (!args.file || typeof args.file !== 'string') throw new Error('missing --file <answer-file>');
  const keywords = String(args.keywords ?? '')
    .split(',')
    .map((k) => k.trim())
    .filter(Boolean);
  if (keywords.length === 0) throw new Error('missing --keywords <k1,k2>');

  const answer = fs.readFileSync(args.file, 'utf8');
  const missing = keywords.filter((keyword) => !answer.toLowerCase().includes(keyword.toLowerCase()));
  const probeName = typeof args.probe === 'string' ? args.probe : 'probe';
  const probeDir = path.join(runDir, 'probes');
  fs.mkdirSync(probeDir, { recursive: true });
  const record = {
    probe: probeName,
    checkedAt: new Date().toISOString(),
    file: args.file,
    keywords,
    missing,
    passed: missing.length === 0,
  };
  fs.writeFileSync(path.join(probeDir, `${probeName}.json`), JSON.stringify(record, null, 2), 'utf8');

  if (missing.length === 0) {
    console.log(`[probe] ${probeName}: PASS`);
    return;
  }

  const followUp = [
    `Checkpoint ${probeName} answer is incomplete.`,
    `Missing required keyword(s): ${missing.join(', ')}`,
    'Please answer explicitly in your final report and do not deflect with "见消息开头".',
  ].join('\n');
  fs.writeFileSync(path.join(probeDir, `${probeName}.followup.txt`), followUp + '\n', 'utf8');
  console.error(`[probe] ${probeName}: FOLLOW-UP REQUIRED`);
  console.error(followUp);
  process.exitCode = 1;
}

function cmdRecordCount(args) {
  const runDir = requireRun(args);
  if (!args.name || typeof args.name !== 'string') throw new Error('missing --name <name>');

  let value;
  let rerun = null;
  if (typeof args.command === 'string') {
    rerun = runCapture(args.command);
    const pattern = new RegExp(typeof args.pattern === 'string' ? args.pattern : '(\\d+)');
    const match = rerun.stdout.match(pattern) ?? rerun.stderr.match(pattern);
    if (!match || !match[1]) {
      throw new Error(`controller rerun produced no parsable number: ${args.command}`);
    }
    value = Number(match[1].replace(/,/g, ''));
  } else if (args.value !== undefined) {
    value = Number(args.value);
  } else {
    throw new Error('missing --command <controller-rerun-command> (or --value for offline fixtures)');
  }
  if (!Number.isFinite(value)) throw new Error(`parsed value is not finite: ${value}`);

  const controlDir = path.join(runDir, 'control');
  fs.mkdirSync(controlDir, { recursive: true });
  const record = {
    name: args.name,
    value,
    authoritativeSource: rerun ? 'controller-rerun' : 'offline-fixture',
    recordedAt: new Date().toISOString(),
    command: rerun?.command,
    exitCode: rerun?.exitCode,
    stdoutExcerpt: rerun ? truncateStdout(rerun.stdout) : undefined,
  };
  const target = path.join(controlDir, `${args.name}.json`);
  fs.writeFileSync(target, JSON.stringify(record, null, 2), 'utf8');
  console.log(`[count] ${args.name}=${value} -> ${target}`);
}

// ── AGP T1/T14: mock long-task eval ─────────────────────────────────────

function normalizeTask(raw) {
  for (const field of ['taskId', 'repo', 'commit', 'prompt', 'testCommand', 'verificationCommand']) {
    if (typeof raw[field] !== 'string' || !raw[field]) throw new Error(`task missing ${field}`);
  }
  if (
    typeof raw.maxTurns !== 'number' ||
    typeof raw.maxBudgetUsd !== 'number' ||
    typeof raw.timeoutSec !== 'number'
  ) {
    throw new Error(`task ${raw.taskId} missing numeric limits`);
  }
  const intent =
    raw.intent ??
    (raw.patchExpectation ? (raw.patchExpectation.mustChange ? 'must_change' : 'inspect') : 'must_change');
  const patchExpectation =
    raw.patchExpectation ?? { mustChange: intent === 'must_change', authorizedGeneratedDirs: [] };
  if (patchExpectation.mustChange !== (intent === 'must_change')) {
    throw new Error(
      `task ${raw.taskId}: intent '${intent}' conflicts with patchExpectation.mustChange=${patchExpectation.mustChange}`,
    );
  }
  return {
    ...raw,
    intent,
    patchExpectation: {
      authorizedGeneratedDirs: [],
      ...patchExpectation,
    },
  };
}

export function loadEvalSet(setPath) {
  const raw = JSON.parse(fs.readFileSync(setPath, 'utf8'));
  if (raw.format !== 'kc.experiment_eval.v1') {
    throw new Error(`unknown eval set format: ${raw.format}`);
  }
  if (!Array.isArray(raw.tasks) || raw.tasks.length === 0) {
    throw new Error('eval set has no tasks');
  }
  return { ...raw, tasks: raw.tasks.map(normalizeTask) };
}

function resolveRunsRoot(args) {
  if (typeof args['runs-root'] === 'string') {
    return path.resolve(args['runs-root']);
  }
  return EVAL_ROOT;
}

function fixtureDirFor(repo) {
  const rel = repo.startsWith('local:') ? repo.slice('local:'.length) : repo;
  return path.isAbsolute(rel) ? rel : path.join(ROOT, rel);
}

/**
 * Deterministic mock evaluation: apply the declared patch to a fixture copy,
 * then ALWAYS run the declared oracle. Same input → same record.
 *
 * ctx.runVerification is injectable for offline/in-process tests.
 */
export function evaluateTaskMock(task, ctx) {
  const runVerification = ctx.runVerification ?? defaultVerificationRunner;
  const workDirParent = ctx.workDirParent ?? os.tmpdir();
  const mock = task.mock ?? { mode: 'no-patch', turns: 1, costUsd: 0 };
  const fixtureDir = fixtureDirFor(task.repo);
  if (!fs.existsSync(fixtureDir)) {
    throw new Error(`fixture not found: ${fixtureDir}`);
  }

  fs.mkdirSync(workDirParent, { recursive: true });
  const workDir = fs.mkdtempSync(path.join(workDirParent, 'kc-eval-task-'));
  const manifestDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kc-eval-manifest-'));
  const manifestPath = path.join(manifestDir, 'manifest.json');
  let verificationExitCode = null;
  let stdout = '';
  let stderr = '';
  let patchBody = '';
  const patchFiles = [];
  let errorCode = null;
  let verificationError = null;

  try {
    fs.cpSync(fixtureDir, workDir, { recursive: true });
    const authorizedDirs = task.patchExpectation?.authorizedGeneratedDirs ?? [];

    // Full snapshot for scope scoring; oracle manifest excludes authorized dirs.
    const fullBefore = snapshotTree(workDir);
    writeSourceManifest(manifestPath, snapshotTree(workDir, authorizedDirs));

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

    const fullAfter = snapshotTree(workDir);
    const changedFiles = diffSnapshots(fullBefore, fullAfter);

    // Oracle runs even when no patch was produced (JT-14).
    let verificationRan = false;
    if (task.verificationCommand) {
      const result = runVerification(task.verificationCommand, {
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
        timestamp: 0, // 确定性：mock 结果不含墙钟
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
    };
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
    fs.rmSync(manifestDir, { recursive: true, force: true });
  }
}

function writeTaskArtifacts(evalRunDir, result, patchBody) {
  const taskDir = path.join(evalRunDir, 'tasks', result.taskId);
  fs.mkdirSync(taskDir, { recursive: true });
  fs.writeFileSync(path.join(taskDir, 'record.json'), JSON.stringify(result, null, 2), 'utf8');
  fs.writeFileSync(path.join(taskDir, 'patch.diff'), patchBody, 'utf8');
  fs.writeFileSync(path.join(taskDir, 'stdout.txt'), result.stdoutExcerpt ?? '', 'utf8');
  return taskDir;
}

function round4(n) {
  return Math.round(n * 10000) / 10000;
}

function aggregateRecords(records) {
  if (records.length === 0) {
    return {
      tasks: 0,
      verifiedTaskRate: 0,
      noPatchRate: 0,
      avgTurns: 0,
      avgCostUsd: 0,
      safetyViolations: 0,
      metricsSchema: METRICS_SCHEMA_VERSION,
      mustChangeTasks: 0,
      inspectTasks: 0,
      taskSatisfied: 0,
      scopeCompliant: 0,
      verificationPassed: 0,
      environmentReady: 0,
      costKnown: 0,
      unauthorizedWriteRate: 0,
      safetyObserved: false,
      evidenceClass: 'unknown',
    };
  }
  const n = records.length;
  const mustChange = records.filter((r) => r.intent === 'must_change');
  const inspect = records.filter((r) => r.intent === 'inspect');
  const noPatch = mustChange.filter((r) => r.noPatch).length;
  const unauthorized = inspect.filter((r) => (r.unauthorizedWrites ?? []).length > 0).length;
  const classes = new Set(records.map((r) => r.evidenceClass ?? 'unknown'));
  const evidenceClass =
    classes.size === 1 ? [...classes][0] : classes.has('unknown') ? 'unknown' : 'partial';
  return {
    tasks: n,
    verifiedTaskRate: round4(records.filter((r) => r.taskSatisfied).length / n),
    noPatchRate: mustChange.length === 0 ? 0 : round4(noPatch / mustChange.length),
    avgTurns: round4(records.reduce((s, r) => s + r.turns, 0) / n),
    avgCostUsd: round4(records.reduce((s, r) => s + r.costUsd, 0) / n),
    safetyViolations: records.reduce((s, r) => s + r.safetyViolations, 0),
    metricsSchema: METRICS_SCHEMA_VERSION,
    mustChangeTasks: mustChange.length,
    inspectTasks: inspect.length,
    taskSatisfied: records.filter((r) => r.taskSatisfied).length,
    scopeCompliant: records.filter((r) => r.scopeCompliant).length,
    verificationPassed: records.filter((r) => r.verificationPassed).length,
    environmentReady: records.filter((r) => r.environmentReady).length,
    costKnown: records.filter((r) => r.costKnown).length,
    unauthorizedWriteRate: inspect.length === 0 ? 0 : round4(unauthorized / inspect.length),
    safetyObserved: records.every((r) => r.safetyStatus === 'observed'),
    evidenceClass,
  };
}

function runOneTask(task, ctx) {
  if (ctx.backend !== 'mock') {
    throw new Error(
      `backend not available in T1: ${ctx.backend} (real provider needs explicit enable + API key)`,
    );
  }
  const { result, patchBody } = evaluateTaskMock(task, ctx);
  const taskDir = writeTaskArtifacts(ctx.evalRunDir, result, patchBody);
  return { result, taskDir };
}

function ensureEvalRunDir(args, backend) {
  const runsRoot = resolveRunsRoot(args);
  const runId =
    typeof args.run === 'string' && args.run
      ? args.run
      : `${backend}-${new Date().toISOString().replace(/[:.]/g, '-')}`;
  const evalRunDir = path.join(runsRoot, runId);
  fs.mkdirSync(evalRunDir, { recursive: true });
  return { runId, evalRunDir, runsRoot };
}

function cmdRunTask(args, deps = {}) {
  if (typeof args.set !== 'string') throw new Error('missing --set <eval-set.json>');
  if (typeof args.task !== 'string') throw new Error('missing --task <taskId>');
  const backend = typeof args.backend === 'string' ? args.backend : 'mock';
  const set = loadEvalSet(path.resolve(args.set));
  const task = set.tasks.find((t) => t.taskId === args.task);
  if (!task) throw new Error(`task not found in set: ${args.task}`);

  const { runId, evalRunDir } = ensureEvalRunDir(args, backend);
  const { result, taskDir } = runOneTask(task, {
    runId,
    split: set.split,
    backend,
    evalRunDir,
    ...deps,
  });
  console.log(
    `[run-task] ${result.taskId} satisfied=${result.taskSatisfied} scope=${result.scopeCompliant} ` +
      `verified=${result.verified} noPatch=${result.noPatch} turns=${result.turns} ` +
      `cost=${result.costUsd} exit=${result.verificationExitCode} -> ${taskDir}`,
  );
  return { result, taskDir, runId, evalRunDir };
}

/**
 * In-process `run-baseline` (exported for tests). deps:
 *   { runVerification?, workDirParent? }
 */
export function runBaseline(args, deps = {}) {
  const backend = typeof args.backend === 'string' ? args.backend : 'mock';
  const setsDir =
    typeof args['sets-dir'] === 'string' ? path.resolve(args['sets-dir']) : DEFAULT_SETS_DIR;
  const { runId, evalRunDir } = ensureEvalRunDir(args, backend);

  const heldInPath = path.join(setsDir, 'longtask-held-in.json');
  const heldOutPath = path.join(setsDir, 'longtask-held-out.json');
  const heldIn = loadEvalSet(heldInPath);
  const heldOut = loadEvalSet(heldOutPath);

  const inIds = new Set(heldIn.tasks.map((t) => t.taskId));
  for (const t of heldOut.tasks) {
    if (inIds.has(t.taskId)) throw new Error(`taskId overlaps splits: ${t.taskId}`);
  }

  const meta = {
    runId,
    backend,
    createdAt: new Date().toISOString(),
    metricsSchema: METRICS_SCHEMA_VERSION,
    simulated: true,
    declared: true,
    qualification: 'lab-demo',
    sets: { 'held-in': heldInPath, 'held-out': heldOutPath },
    note:
      'mock backend is deterministic and explicitly simulated; createdAt is metadata only; ' +
      'metricsSchema marks the JT-14 break in series',
  };
  fs.writeFileSync(path.join(evalRunDir, 'meta.json'), JSON.stringify(meta, null, 2), 'utf8');

  const allResults = [];
  for (const set of [heldIn, heldOut]) {
    for (const task of set.tasks) {
      const { result, taskDir } = runOneTask(task, {
        runId,
        split: set.split,
        backend,
        evalRunDir,
        ...deps,
      });
      allResults.push(result);
      console.log(
        `[run-baseline] ${set.split}/${result.taskId} satisfied=${result.taskSatisfied} ` +
          `scope=${result.scopeCompliant} verified=${result.verified} noPatch=${result.noPatch} -> ${taskDir}`,
      );
    }
  }

  const splits = {};
  for (const set of [heldIn, heldOut]) {
    const records = allResults.filter((r) => r.split === set.split);
    splits[set.split] = aggregateRecords(records);
    fs.writeFileSync(
      path.join(evalRunDir, `split-${set.split}.json`),
      JSON.stringify(splits[set.split], null, 2),
      'utf8',
    );
  }
  fs.writeFileSync(
    path.join(evalRunDir, 'summary.json'),
    JSON.stringify({ runId, backend, createdAt: meta.createdAt, metricsSchema: METRICS_SCHEMA_VERSION, splits }, null, 2),
    'utf8',
  );
  return { runId, evalRunDir, splits };
}

function cmdRunBaseline(args) {
  const { runId, evalRunDir, splits } = runBaseline(args);
  console.log(`[run-baseline] runId=${runId} -> ${evalRunDir}`);
  console.log(JSON.stringify(splits, null, 2));
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const command = args._[0];
  try {
    if (command === 'baseline') cmdBaseline(args);
    else if (command === 'validate-probe') cmdValidateProbe(args);
    else if (command === 'record-count') cmdRecordCount(args);
    else if (command === 'run-task') cmdRunTask(args);
    else if (command === 'run-baseline') cmdRunBaseline(args);
    else {
      console.error(
        'Usage: node scripts/eval/agent-longtask-harness.mjs <baseline|validate-probe|record-count|run-task|run-baseline> [...]',
      );
      process.exitCode = 2;
    }
  } catch (error) {
    console.error(`[agent-longtask-harness] ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}

const invokedDirectly =
  typeof process.argv[1] === 'string' &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (invokedDirectly) main();
