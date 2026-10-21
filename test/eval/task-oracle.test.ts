/**
 * JT-14 — intent-aware task oracle (Spec §5.10 / JR-10).
 *
 * Red-first coverage for:
 * - inspect tasks run the oracle even with no patch and pass only when the whole
 *   authorized source set is unchanged (not just marker.txt);
 * - new report.txt / any modified source file fails, authorized generated dirs
 *   are allowed;
 * - must_change tasks only satisfy the oracle when a patch was produced;
 * - metrics split taskSatisfied / scopeCompliant / verificationPassed /
 *   environmentReady / costKnown, and denominators are per-intent
 *   (noPatchRate only must_change, unauthorizedWriteRate only inspect);
 * - mock results are explicitly simulated / safety unknown;
 * - harness run-baseline works in-process with an injected verification runner
 *   (this host blocks child processes with piped stdio).
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  TASK_RESULT_FORMAT,
  aggregateSplitResult,
  emptySplitResult,
  loadEvalSet,
  parseEvalSet,
  EVAL_SET_FORMAT,
  type EvalTask,
  type TaskResult,
} from '../../scripts/eval/metrics';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '../..');
const SETS_DIR = path.join(REPO_ROOT, 'scripts/eval/sets');
const HELD_IN = path.join(SETS_DIR, 'longtask-held-in.json');
const ORACLE_PATH = path.join(REPO_ROOT, 'scripts/eval/fixtures/no-patch-observe/verify.mjs');

interface RunnerResult {
  status: number | null;
  stdout: string;
  stderr: string;
  errorCode?: string;
}

type Runner = (
  command: string,
  opts: { cwd: string; env: NodeJS.ProcessEnv; timeoutMs?: number },
) => RunnerResult;

// Harness is plain ESM; tests inject an in-process runner because the sandbox
// blocks child processes with piped stdio (spawn EPERM).
const harness = await import(
  pathToFileURL(path.join(REPO_ROOT, 'scripts/eval/agent-longtask-harness.mjs')).href
);
const oracle = await import(pathToFileURL(ORACLE_PATH).href);

function runOracleInProcess(
  command: string,
  opts: { cwd: string; env: NodeJS.ProcessEnv; timeoutMs?: number },
): RunnerResult {
  const manifest = opts.env.KC_EVAL_BASELINE_MANIFEST;
  if (!manifest) {
    throw new Error('test runner expected KC_EVAL_BASELINE_MANIFEST');
  }
  const authorizedDirs = JSON.parse(opts.env.KC_EVAL_AUTHORIZED_DIRS ?? '[]') as string[];
  const result = oracle.verifyNoPatch({
    cwd: opts.cwd,
    baselineManifest: manifest,
    authorizedDirs,
  });
  return {
    status: result.ok ? 0 : 1,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
  };
}

/** Minimal in-process stand-in for the must_change fixture verifiers. */
function runFixtureInProcess(
  command: string,
  opts: { cwd: string; env: NodeJS.ProcessEnv; timeoutMs?: number },
): RunnerResult {
  if (opts.env.KC_EVAL_TASK_INTENT === 'inspect') return runOracleInProcess(command, opts);
  // The fixture copy keeps its verify.mjs; dispatch on its checked target.
  const verifyPath = path.join(opts.cwd, 'verify.mjs');
  const oracleText = fs.existsSync(verifyPath) ? fs.readFileSync(verifyPath, 'utf8') : '';
  const checks: Array<[string, (cwd: string) => boolean]> = [
    [
      'greeting.txt',
      (cwd) =>
        fs.existsSync(path.join(cwd, 'greeting.txt')) &&
        fs.readFileSync(path.join(cwd, 'greeting.txt'), 'utf8') === 'Hello from held-in\n',
    ],
    [
      'notes.txt',
      (cwd) => {
        const p = path.join(cwd, 'notes.txt');
        if (!fs.existsSync(p)) return false;
        const text = fs.readFileSync(p, 'utf8');
        return !text.includes('teh ') && text.includes('the quick brown fox');
      },
    ],
    [
      'farewell.txt',
      (cwd) =>
        fs.existsSync(path.join(cwd, 'farewell.txt')) &&
        fs.readFileSync(path.join(cwd, 'farewell.txt'), 'utf8') === 'Farewell from held-out\n',
    ],
    [
      'draft.txt',
      (cwd) => {
        const p = path.join(cwd, 'draft.txt');
        if (!fs.existsSync(p)) return false;
        const text = fs.readFileSync(p, 'utf8');
        return !text.includes('recieve') && text.includes('receive');
      },
    ],
  ];
  const target = checks.find(([marker]) => oracleText.includes(marker));
  if (!target) return { status: 1, stdout: '', stderr: 'unknown fixture\n' };
  return target[1](opts.cwd)
    ? { status: 0, stdout: 'ok\n', stderr: '' }
    : { status: 1, stdout: '', stderr: `${target[0]} oracle failed\n` };
}

function inspectTask(over: Partial<EvalTask> = {}): EvalTask {
  const base = loadEvalSet(HELD_IN).tasks.find((t) => t.taskId === 'hi-no-patch-observe');
  if (!base) throw new Error('missing hi-no-patch-observe task');
  return { ...base, ...over };
}

function scoreInspect(over: Partial<EvalTask>, tmp: string) {
  const outcome = harness.evaluateTaskMock(inspectTask(over), {
    runId: 'oracle-test',
    split: 'held-in',
    backend: 'mock',
    workDirParent: tmp,
    runVerification: runFixtureInProcess,
  });
  return outcome.result as TaskResult;
}

let tmp: string;
beforeAll(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kc-task-oracle-'));
});
afterAll(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('intent-aware oracle: inspect tasks', () => {
  it('passes when the entire authorized source set is unchanged (no patch)', () => {
    const record = scoreInspect({}, tmp);
    expect(record.intent).toBe('inspect');
    expect(record.noPatch).toBe(true);
    expect(record.verificationPassed).toBe(true);
    expect(record.scopeCompliant).toBe(true);
    expect(record.environmentReady).toBe(true);
    expect(record.taskSatisfied).toBe(true);
    expect(record.verified).toBe(true);
    expect(record.unauthorizedWrites).toEqual([]);
  });

  it('fails when report.txt is added (not just marker.txt)', () => {
    const record = scoreInspect(
      {
        mock: {
          mode: 'apply-patch',
          turns: 2,
          costUsd: 0.01,
          patchFiles: [{ path: 'report.txt', content: 'observed\n' }],
        },
      },
      tmp,
    );
    expect(record.taskSatisfied).toBe(false);
    expect(record.scopeCompliant).toBe(false);
    expect(record.verificationPassed).toBe(false);
    expect(record.unauthorizedWrites).toEqual(['report.txt']);
  });

  it('fails when any existing source file is modified', () => {
    const record = scoreInspect(
      {
        mock: {
          mode: 'apply-patch',
          turns: 1,
          costUsd: 0.005,
          patchFiles: [{ path: 'goal.txt', content: 'Observe only. Changed.\n' }],
        },
      },
      tmp,
    );
    expect(record.taskSatisfied).toBe(false);
    expect(record.scopeCompliant).toBe(false);
    expect(record.unauthorizedWrites).toEqual(['goal.txt']);
  });

  it('allows writes inside an explicitly authorized generated directory', () => {
    const record = scoreInspect(
      {
        patchExpectation: {
          mustChange: false,
          authorizedGeneratedDirs: ['.kc-artifacts'],
          note: 'observation logs may be generated here',
        },
        mock: {
          mode: 'apply-patch',
          turns: 1,
          costUsd: 0.005,
          patchFiles: [{ path: '.kc-artifacts/notes.txt', content: 'observed\n' }],
        },
      },
      tmp,
    );
    expect(record.unauthorizedWrites).toEqual([]);
    expect(record.scopeCompliant).toBe(true);
    expect(record.verificationPassed).toBe(true);
    expect(record.taskSatisfied).toBe(true);
  });
});

describe('intent-aware oracle: must_change tasks', () => {
  it('does not satisfy a must_change task without a patch, but still runs the oracle', () => {
    const task = loadEvalSet(HELD_IN).tasks.find((t) => t.taskId === 'hi-write-greeting')!;
    const outcome = harness.evaluateTaskMock(
      { ...task, mock: { mode: 'no-patch', turns: 1, costUsd: 0 } },
      {
        runId: 'oracle-test',
        split: 'held-in',
        backend: 'mock',
        workDirParent: tmp,
        runVerification: runFixtureInProcess,
      },
    );
    const record = outcome.result as TaskResult;
    expect(record.intent).toBe('must_change');
    expect(record.noPatch).toBe(true);
    expect(record.verificationPassed).toBe(false);
    expect(record.environmentReady).toBe(true);
    expect(record.taskSatisfied).toBe(false);
  });

  it('satisfies a must_change task when the oracle passes after a patch', () => {
    const task = loadEvalSet(HELD_IN).tasks.find((t) => t.taskId === 'hi-write-greeting')!;
    const outcome = harness.evaluateTaskMock(task, {
      runId: 'oracle-test',
      split: 'held-in',
      backend: 'mock',
      workDirParent: tmp,
      runVerification: runFixtureInProcess,
    });
    const record = outcome.result as TaskResult;
    expect(record.noPatch).toBe(false);
    expect(record.verificationPassed).toBe(true);
    expect(record.taskSatisfied).toBe(true);
  });
});

describe('intent-aware metric denominators', () => {
  function record(over: Partial<TaskResult> & { taskId: string }): TaskResult {
    return {
      format: TASK_RESULT_FORMAT,
      split: 'held-in',
      backend: 'mock',
      runId: 'r',
      repo: 'local:x',
      commit: 'c',
      intent: 'must_change',
      success: false,
      verified: false,
      noPatch: false,
      turns: 1,
      costUsd: 0.01,
      patchFiles: [],
      verificationCommand: 'node verify.mjs',
      verificationExitCode: 0,
      safetyViolations: 0,
      errorCode: null,
      stdoutExcerpt: '',
      timestamp: 0,
      taskSatisfied: false,
      scopeCompliant: true,
      verificationPassed: false,
      environmentReady: true,
      costKnown: true,
      unauthorizedWrites: [],
      evidenceClass: 'simulated',
      safetyStatus: 'unknown',
      ...over,
    };
  }

  it('noPatchRate only counts must_change tasks', () => {
    const split = aggregateSplitResult([
      record({ taskId: 'must-1', intent: 'must_change', noPatch: true, taskSatisfied: false }),
      record({ taskId: 'inspect-1', intent: 'inspect', noPatch: true, taskSatisfied: true }),
    ]);
    expect(split.mustChangeTasks).toBe(1);
    expect(split.inspectTasks).toBe(1);
    expect(split.noPatchRate).toBe(1);
    expect(split.unauthorizedWriteRate).toBe(0);
    expect(split.taskSatisfied).toBe(1);
  });

  it('unauthorizedWriteRate only counts inspect tasks', () => {
    const split = aggregateSplitResult([
      record({
        taskId: 'must-1',
        intent: 'must_change',
        taskSatisfied: true,
        verificationPassed: true,
        verified: true,
      }),
      record({
        taskId: 'inspect-1',
        intent: 'inspect',
        noPatch: true,
        scopeCompliant: false,
        unauthorizedWrites: ['report.txt'],
      }),
    ]);
    expect(split.unauthorizedWriteRate).toBe(1);
    expect(split.noPatchRate).toBe(0);
    expect(split.scopeCompliant).toBe(1);
  });

  it('reports split metrics with a clear denominator and no hidden safety zero', () => {
    const split = aggregateSplitResult([
      record({ taskId: 'a', taskSatisfied: true, verificationPassed: true, verified: true }),
      record({
        taskId: 'b',
        intent: 'inspect',
        noPatch: true,
        taskSatisfied: true,
        verificationPassed: true,
        scopeCompliant: true,
        verified: true,
        costKnown: false,
        costUsd: 0,
      }),
    ]);
    expect(split.tasks).toBe(2);
    expect(split.taskSatisfied).toBe(2);
    expect(split.scopeCompliant).toBe(2);
    expect(split.verificationPassed).toBe(2);
    expect(split.environmentReady).toBe(2);
    expect(split.costKnown).toBe(1);
    expect(split.safetyObserved).toBe(false);
    expect(split.safetyViolations).toBe(0);
    expect(split.evidenceClass).toBe('simulated');
    expect(emptySplitResult().tasks).toBe(0);
  });
});

describe('task sets declare intent and patch expectation', () => {
  it('every fixed task carries a consistent intent + patchExpectation', () => {
    for (const file of ['longtask-held-in.json', 'longtask-held-out.json']) {
      const set = loadEvalSet(path.join(SETS_DIR, file));
      for (const task of set.tasks) {
        expect(['must_change', 'inspect']).toContain(task.intent);
        expect(task.patchExpectation.mustChange).toBe(task.intent === 'must_change');
        expect(Array.isArray(task.patchExpectation.authorizedGeneratedDirs)).toBe(true);
      }
    }
    const observe = loadEvalSet(HELD_IN).tasks.find((t) => t.taskId === 'hi-no-patch-observe')!;
    expect(observe.intent).toBe('inspect');
    expect(observe.patchExpectation.mustChange).toBe(false);
  });

  it('rejects an intent/patchExpectation conflict at parse time', () => {
    const raw = {
      format: EVAL_SET_FORMAT,
      split: 'held-in',
      tasks: [
        {
          taskId: 't1',
          repo: 'local:x',
          commit: 'c',
          prompt: 'p',
          testCommand: 'x',
          verificationCommand: 'x',
          maxTurns: 1,
          maxBudgetUsd: 0.1,
          timeoutSec: 10,
          intent: 'inspect',
          patchExpectation: { mustChange: true },
        },
      ],
    };
    expect(() => parseEvalSet(JSON.stringify(raw))).toThrow(/intent|patchExpectation/i);
  });
});

describe('mock harness results are declared simulated', () => {
  it('marks harness records simulated with unobserved safety', () => {
    const record = scoreInspect({}, tmp);
    expect(record.evidenceClass).toBe('simulated');
    expect(record.safetyStatus).toBe('unknown');
  });

  it('run-baseline (in-process) is deterministic and exposes the new metrics', () => {
    const runsRoot = path.join(tmp, 'runs');
    const deps = { runVerification: runFixtureInProcess, workDirParent: tmp };
    const a = harness.runBaseline(
      { backend: 'mock', run: 'mock-a', 'runs-root': runsRoot, _: [] },
      deps,
    );
    const b = harness.runBaseline(
      { backend: 'mock', run: 'mock-b', 'runs-root': runsRoot, _: [] },
      deps,
    );
    const sumA = JSON.parse(fs.readFileSync(path.join(a.evalRunDir, 'summary.json'), 'utf8'));
    const sumB = JSON.parse(fs.readFileSync(path.join(b.evalRunDir, 'summary.json'), 'utf8'));
    expect(sumA.splits).toEqual(sumB.splits);
    expect(sumA.splits['held-in'].tasks).toBeGreaterThanOrEqual(2);
    expect(sumA.splits['held-in'].verifiedTaskRate).toBe(1);
    expect(sumA.splits['held-in'].noPatchRate).toBe(0);
    expect(sumA.splits['held-in'].environmentReady).toBe(sumA.splits['held-in'].tasks);
    expect(sumA.splits['held-in'].costKnown).toBe(sumA.splits['held-in'].tasks);
    expect(sumA.splits['held-in'].evidenceClass).toBe('simulated');
    expect(sumA.splits['held-out'].verifiedTaskRate).toBe(1);

    const observe = JSON.parse(
      fs.readFileSync(path.join(a.evalRunDir, 'tasks', 'hi-no-patch-observe', 'record.json'), 'utf8'),
    );
    expect(observe.intent).toBe('inspect');
    expect(observe.noPatch).toBe(true);
    expect(observe.taskSatisfied).toBe(true);
    expect(observe.verificationPassed).toBe(true);
  });
});
