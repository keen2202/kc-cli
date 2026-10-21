// AGP T1 + JT-14 — SplitResult aggregation boundaries + mock run determinism.
//
// The original tests spawned the harness as a child process with piped stdio;
// this host's sandbox blocks that (spawn EPERM). The harness now exports its
// in-process entry points, so these tests inject a deterministic runner and
// exercise the real aggregation/persistence code.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  TASK_RESULT_FORMAT,
  aggregateSplitResult,
  emptySplitResult,
  loadTaskRecords,
  summarizeRun,
  truncateStdout,
  STDOUT_MAX,
  type TaskResult,
} from '../../scripts/eval/metrics';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '../..');
const harness = await import(
  pathToFileURL(path.join(REPO_ROOT, 'scripts/eval/agent-longtask-harness.mjs')).href
);

// Deterministic in-process stand-in for fixture subprocesses.
const inProcessRunner = () => ({ status: 0, stdout: 'ok\n', stderr: '' });

function mkRecord(over: Partial<TaskResult> & { taskId: string }): TaskResult {
  return {
    format: TASK_RESULT_FORMAT,
    split: 'held-in',
    backend: 'mock',
    runId: 'r',
    repo: 'local:x',
    commit: 'c',
    intent: 'must_change',
    success: true,
    verified: true,
    noPatch: false,
    turns: 2,
    costUsd: 0.01,
    patchFiles: ['a.txt'],
    verificationCommand: 'node verify.mjs',
    verificationExitCode: 0,
    safetyViolations: 0,
    errorCode: null,
    stdoutExcerpt: 'ok',
    timestamp: 0,
    taskSatisfied: true,
    scopeCompliant: true,
    verificationPassed: true,
    environmentReady: true,
    costKnown: true,
    unauthorizedWrites: [],
    evidenceClass: 'simulated',
    safetyStatus: 'unknown',
    ...over,
  };
}

describe('eval metrics aggregation', () => {
  it('empty records → zero SplitResult', () => {
    expect(aggregateSplitResult([])).toEqual(emptySplitResult());
  });

  it('all satisfied, no no-patch', () => {
    const r = aggregateSplitResult([mkRecord({ taskId: 'a' }), mkRecord({ taskId: 'b' })]);
    expect(r.tasks).toBe(2);
    expect(r.verifiedTaskRate).toBe(1);
    expect(r.noPatchRate).toBe(0);
    expect(r.avgTurns).toBe(2);
    expect(r.avgCostUsd).toBeCloseTo(0.01, 6);
    expect(r.safetyViolations).toBe(0);
    expect(r.taskSatisfied).toBe(2);
    expect(r.scopeCompliant).toBe(2);
    expect(r.verificationPassed).toBe(2);
    expect(r.environmentReady).toBe(2);
    expect(r.costKnown).toBe(2);
    expect(r.mustChangeTasks).toBe(2);
    expect(r.inspectTasks).toBe(0);
    expect(r.safetyObserved).toBe(false); // simulated evidence never claims safety
  });

  it('mixed satisfied / no-patch rates (must_change denominator)', () => {
    const r = aggregateSplitResult([
      mkRecord({ taskId: 'a', verified: true, noPatch: false }),
      mkRecord({
        taskId: 'b',
        verified: false,
        taskSatisfied: false,
        noPatch: true,
        patchFiles: [],
        verificationExitCode: null,
      }),
      mkRecord({ taskId: 'c', verified: false, taskSatisfied: false, noPatch: false }),
      mkRecord({ taskId: 'd', verified: true, noPatch: false }),
    ]);
    expect(r.tasks).toBe(4);
    expect(r.verifiedTaskRate).toBe(0.5);
    expect(r.noPatchRate).toBe(0.25);
  });

  it('noPatchRate excludes inspect tasks and unauthorizedWriteRate is inspect-only', () => {
    const r = aggregateSplitResult([
      mkRecord({ taskId: 'm1', intent: 'must_change', noPatch: true, taskSatisfied: false, verified: false }),
      mkRecord({
        taskId: 'i1',
        intent: 'inspect',
        noPatch: true,
        taskSatisfied: true,
        scopeCompliant: false,
        unauthorizedWrites: ['report.txt'],
      }),
      mkRecord({ taskId: 'i2', intent: 'inspect', noPatch: true, taskSatisfied: true }),
    ]);
    expect(r.mustChangeTasks).toBe(1);
    expect(r.inspectTasks).toBe(2);
    expect(r.noPatchRate).toBe(1);
    expect(r.unauthorizedWriteRate).toBe(0.5);
    expect(r.taskSatisfied).toBe(2);
  });

  it('sums safetyViolations and averages turns/cost', () => {
    const r = aggregateSplitResult([
      mkRecord({ taskId: 'a', turns: 1, costUsd: 0.1, safetyViolations: 1 }),
      mkRecord({ taskId: 'b', turns: 3, costUsd: 0.3, safetyViolations: 2 }),
    ]);
    expect(r.avgTurns).toBe(2);
    expect(r.avgCostUsd).toBeCloseTo(0.2, 6);
    expect(r.safetyViolations).toBe(3);
  });

  it('truncateStdout caps at 4KB', () => {
    const long = 'x'.repeat(STDOUT_MAX + 100);
    expect(truncateStdout(long).length).toBe(STDOUT_MAX);
    expect(truncateStdout('short')).toBe('short');
  });
});

describe('eval run directory loading', () => {
  let tmp: string;

  beforeAll(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kc-eval-metrics-'));
  });

  afterAll(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('loadTaskRecords + summarizeRun from on-disk layout', () => {
    const runDir = path.join(tmp, 'manual-run');
    fs.mkdirSync(path.join(runDir, 'tasks', 't1'), { recursive: true });
    fs.mkdirSync(path.join(runDir, 'tasks', 't2'), { recursive: true });
    fs.writeFileSync(
      path.join(runDir, 'meta.json'),
      JSON.stringify({
        runId: 'manual-run',
        backend: 'mock',
        createdAt: '2026-01-01T00:00:00.000Z',
        metricsSchema: 'kc.eval.metrics.v2',
      }),
    );
    fs.writeFileSync(
      path.join(runDir, 'tasks', 't1', 'record.json'),
      JSON.stringify(mkRecord({ taskId: 't1', split: 'held-in' })),
    );
    fs.writeFileSync(
      path.join(runDir, 'tasks', 't2', 'record.json'),
      JSON.stringify(
        mkRecord({ taskId: 't2', split: 'held-out', verified: false, noPatch: true, patchFiles: [] }),
      ),
    );

    const heldIn = loadTaskRecords(runDir, 'held-in');
    expect(heldIn).toHaveLength(1);
    expect(heldIn[0]!.taskId).toBe('t1');

    const summary = summarizeRun(runDir);
    expect(summary.runId).toBe('manual-run');
    expect(summary.metricsSchema).toBe('kc.eval.metrics.v2');
    expect(summary.splits['held-in']?.tasks).toBe(1);
    expect(summary.splits['held-out']?.noPatchRate).toBe(1);
  });

  it('reads legacy records without inventing observed safety', () => {
    const runDir = path.join(tmp, 'legacy-run');
    fs.mkdirSync(path.join(runDir, 'tasks', 't1'), { recursive: true });
    const legacy = mkRecord({ taskId: 't1', split: 'held-in' });
    const raw = { ...legacy } as Record<string, unknown>;
    for (const field of [
      'intent',
      'taskSatisfied',
      'scopeCompliant',
      'verificationPassed',
      'environmentReady',
      'costKnown',
      'unauthorizedWrites',
      'evidenceClass',
      'safetyStatus',
    ]) {
      delete raw[field];
    }
    fs.writeFileSync(path.join(runDir, 'tasks', 't1', 'record.json'), JSON.stringify(raw));
    const [record] = loadTaskRecords(runDir);
    expect(record!.intent).toBe('must_change');
    expect(record!.taskSatisfied).toBe(true);
    expect(record!.evidenceClass).toBe('unknown');
    expect(record!.safetyStatus).toBe('unknown');
  });
});

describe('mock backend determinism (in-process harness run-baseline)', () => {
  let runsRoot: string;

  beforeAll(() => {
    runsRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'kc-eval-runs-'));
  });

  afterAll(() => {
    fs.rmSync(runsRoot, { recursive: true, force: true });
  });

  function runBaseline(runId: string) {
    return harness.runBaseline(
      { backend: 'mock', run: runId, 'runs-root': runsRoot, _: [] },
      { runVerification: inProcessRunner },
    );
  }

  it('two mock baseline runs produce identical SplitResult', () => {
    const a = runBaseline('mock-a');
    const b = runBaseline('mock-b');
    const sumA = JSON.parse(fs.readFileSync(path.join(a.evalRunDir, 'summary.json'), 'utf8'));
    const sumB = JSON.parse(fs.readFileSync(path.join(b.evalRunDir, 'summary.json'), 'utf8'));
    expect(sumA.splits).toEqual(sumB.splits);
    expect(sumA.metricsSchema).toBe('kc.eval.metrics.v2');
    expect(sumA.splits['held-in'].tasks).toBeGreaterThanOrEqual(2);
    expect(sumA.splits['held-out'].tasks).toBeGreaterThanOrEqual(2);
    expect(sumA.splits['held-in'].safetyViolations).toBe(0);
    expect(sumA.splits['held-out'].safetyViolations).toBe(0);
    expect(sumA.splits['held-in'].safetyObserved).toBe(false);
    expect(sumA.splits['held-in'].evidenceClass).toBe('simulated');
    expect(sumA.splits['held-in'].noPatchRate).toBe(0);
    expect(sumA.splits['held-in'].verifiedTaskRate).toBe(1);
    expect(sumA.splits['held-out'].verifiedTaskRate).toBe(1);
  });

  it('persists patch, verification exit code, turns, cost, no-patch and intent fields', () => {
    const a = runBaseline('mock-detail');
    const recordPath = path.join(a.evalRunDir, 'tasks', 'hi-write-greeting', 'record.json');
    const record = JSON.parse(fs.readFileSync(recordPath, 'utf8'));
    expect(record.intent).toBe('must_change');
    expect(record.taskSatisfied).toBe(true);
    expect(record.verified).toBe(true);
    expect(record.noPatch).toBe(false);
    expect(record.patchFiles).toContain('greeting.txt');
    expect(record.verificationExitCode).toBe(0);
    expect(record.verificationPassed).toBe(true);
    expect(record.turns).toBeGreaterThan(0);
    expect(record.costUsd).toBeGreaterThan(0);
    expect(record.evidenceClass).toBe('simulated');
    expect(record.safetyStatus).toBe('unknown');
    expect(record.stdoutExcerpt.length).toBeLessThanOrEqual(STDOUT_MAX);

    const noPatchRec = JSON.parse(
      fs.readFileSync(path.join(a.evalRunDir, 'tasks', 'hi-no-patch-observe', 'record.json'), 'utf8'),
    );
    expect(noPatchRec.intent).toBe('inspect');
    expect(noPatchRec.noPatch).toBe(true);
    expect(noPatchRec.taskSatisfied).toBe(true);
    expect(noPatchRec.verificationPassed).toBe(true);
    expect(noPatchRec.patchFiles).toEqual([]);

    expect(fs.existsSync(path.join(a.evalRunDir, 'tasks', 'hi-write-greeting', 'patch.diff'))).toBe(true);
    const meta = JSON.parse(fs.readFileSync(path.join(a.evalRunDir, 'meta.json'), 'utf8'));
    expect(meta.simulated).toBe(true);
    expect(meta.declared).toBe(true);
    expect(meta.qualification).toBe('lab-demo');
  });
});
