/**
 * AGP T5 + JT-14 — evaluator backend contracts + mock backend.
 *
 * Covers: mock repeat stability, isolated workspace cleanup, run-level
 * budget/timeout → blocked, patch/exit-code collection, variant-pin env,
 * single-task failure isolation, swebench blocked skeleton, intent-aware
 * scoring (inspect oracle runs without a patch; mock overrides cannot win a
 * read-only task), simulated evidence markers, and run identity.
 *
 * The host sandbox blocks child processes with piped stdio, so tests inject an
 * in-process verification runner. Production still uses the real subprocess
 * runner by default.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { loadEvalSet, type EvalSet } from '../../scripts/eval/metrics';
import {
  buildVariantPinEnv,
  evaluatePair,
  makeRunId,
  type EvalSplit,
  type VerificationRunner,
  type VariantPin,
} from '../../scripts/agp/evaluator-backend';
import {
  createMockLongtaskBackend,
  type MockVariantPayload,
} from '../../scripts/agp/mock-longtask-backend';
import {
  createSwebenchBackend,
  findSwebenchAdapter,
} from '../../scripts/agp/swebench-backend';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '../..');
const HELD_IN = path.join(REPO_ROOT, 'scripts/eval/sets/longtask-held-in.json');
const HELD_OUT = path.join(REPO_ROOT, 'scripts/eval/sets/longtask-held-out.json');
const NO_PATCH_ORACLE = path.join(
  REPO_ROOT,
  'scripts/eval/fixtures/no-patch-observe/verify.mjs',
);

const oracle = await import(pathToFileURL(NO_PATCH_ORACLE).href);

const inProcessRunner: VerificationRunner = (command, opts) => {
  if (opts.env.KC_EVAL_TASK_INTENT === 'inspect') {
    const manifest = opts.env.KC_EVAL_BASELINE_MANIFEST;
    if (!manifest) return { status: 1, stdout: '', stderr: 'missing manifest' };
    const authorizedDirs = JSON.parse(opts.env.KC_EVAL_AUTHORIZED_DIRS ?? '[]') as string[];
    const result = oracle.verifyNoPatch({
      cwd: opts.cwd,
      baselineManifest: manifest,
      authorizedDirs,
    });
    return { status: result.ok ? 0 : 1, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
  }
  const verifyPath = path.join(opts.cwd, 'verify.mjs');
  const text = fs.existsSync(verifyPath) ? fs.readFileSync(verifyPath, 'utf8') : '';
  if (text.includes('greeting.txt')) {
    const ok =
      fs.existsSync(path.join(opts.cwd, 'greeting.txt')) &&
      fs.readFileSync(path.join(opts.cwd, 'greeting.txt'), 'utf8') === 'Hello from held-in\n';
    return { status: ok ? 0 : 1, stdout: ok ? 'ok\n' : '', stderr: ok ? '' : 'greeting failed\n' };
  }
  if (text.includes('notes.txt')) {
    const p = path.join(opts.cwd, 'notes.txt');
    const value = fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : '';
    const ok = !value.includes('teh ') && value.includes('the quick brown fox');
    return { status: ok ? 0 : 1, stdout: ok ? 'ok\n' : '', stderr: ok ? '' : 'typo failed\n' };
  }
  if (text.includes('farewell.txt')) {
    const ok =
      fs.existsSync(path.join(opts.cwd, 'farewell.txt')) &&
      fs.readFileSync(path.join(opts.cwd, 'farewell.txt'), 'utf8') === 'Farewell from held-out\n';
    return { status: ok ? 0 : 1, stdout: ok ? 'ok\n' : '', stderr: ok ? '' : 'farewell failed\n' };
  }
  if (text.includes('draft.txt')) {
    const p = path.join(opts.cwd, 'draft.txt');
    const value = fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : '';
    const ok = !value.includes('recieve') && value.includes('receive');
    return { status: ok ? 0 : 1, stdout: ok ? 'ok\n' : '', stderr: ok ? '' : 'spelling failed\n' };
  }
  return { status: 1, stdout: '', stderr: 'unknown fixture\n' };
};

let tmp: string;
let runsRoot: string;
let workDirParent: string;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agp-eval-be-'));
  runsRoot = path.join(tmp, 'eval-runs');
  workDirParent = path.join(tmp, 'workspaces');
  fs.mkdirSync(runsRoot, { recursive: true });
  fs.mkdirSync(workDirParent, { recursive: true });
});

afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

function loadSplit(setPath: string): EvalSplit {
  const set = loadEvalSet(setPath);
  return { name: set.split, set, sourcePath: setPath };
}

function backend() {
  return createMockLongtaskBackend({
    root: REPO_ROOT,
    runsRoot,
    workDirParent,
    verificationRunner: inProcessRunner,
  });
}

const CANDIDATE: VariantPin = {
  artifactId: 'prompt-surface:failure-recovery',
  variantId: 'cand-001',
  baseHash: 'sha256:test',
  evidenceRef: 'sha256:ev1',
};

describe('agp-lab/evaluator-backend types', () => {
  it('buildVariantPinEnv: null pin forces experiments off', () => {
    expect(buildVariantPinEnv(null)).toEqual({ KC_EXPERIMENTS_ENABLED: '0' });
  });

  it('buildVariantPinEnv: baseline pin (variantId null) forces off', () => {
    const env = buildVariantPinEnv({
      artifactId: 'prompt-surface:failure-recovery',
      variantId: null,
      baseHash: 'sha256:b',
    });
    expect(env).toEqual({ KC_EXPERIMENTS_ENABLED: '0' });
  });

  it('buildVariantPinEnv: candidate pin sets enabled + JSON override', () => {
    const env = buildVariantPinEnv(CANDIDATE);
    expect(env.KC_EXPERIMENTS_ENABLED).toBe('1');
    expect(JSON.parse(env.KC_EXPERIMENT_VARIANT_OVERRIDE!)).toEqual({
      'prompt-surface:failure-recovery': 'cand-001',
    });
  });

  it('makeRunId uses explicit id or falls back to backend prefix', () => {
    expect(makeRunId('mock-longtask', 'fixed-run')).toBe('fixed-run');
    expect(makeRunId('mock-longtask')).toMatch(/^mock-longtask-/);
  });
});

describe('agp-lab/mock-longtask-backend', () => {
  it(
    'repeated runs produce identical SplitResult (deterministic)',
    async () => {
      const be = backend();
      const split = loadSplit(HELD_IN);

      const a = await be.evaluate(null, split, { runId: 'det-a' });
      const b = await be.evaluate(null, split, { runId: 'det-b' });

      expect(a.status).toBe('ok');
      expect(b.status).toBe('ok');
      if (a.status !== 'ok' || b.status !== 'ok') return;

      expect(a.split).toEqual(b.split);
      expect(a.split.tasks).toBe(split.set.tasks.length);
      expect(a.split.safetyViolations).toBe(0);
      expect(a.split.safetyObserved).toBe(false);
      expect(a.split.evidenceClass).toBe('simulated');
      // observed-only task satisfies the oracle without a patch; no must_change
      // task lacks a patch, so noPatchRate is 0 (per-intent denominator).
      expect(a.split.verifiedTaskRate).toBe(1);
      expect(a.split.noPatchRate).toBe(0);
      expect(a.split.inspectTasks).toBe(1);
      expect(a.split.unauthorizedWriteRate).toBe(0);
      expect(a.split.environmentReady).toBe(a.split.tasks);
      expect(a.split.costKnown).toBe(a.split.tasks);
      // timestamps stay 0 for determinism
      for (const t of a.tasks) expect(t.timestamp).toBe(0);
      for (const t of a.tasks) expect(t.evidenceClass).toBe('simulated');
      for (const t of a.tasks) expect(t.safetyStatus).toBe('unknown');
    },
    30000,
  );

  it(
    'runs the inspect oracle without a patch and records observation success',
    async () => {
      const be = backend();
      const run = await be.evaluate(null, loadSplit(HELD_IN), { runId: 'collect-1' });
      expect(run.status).toBe('ok');
      if (run.status !== 'ok') return;

      const observe = run.tasks.find((t) => t.taskId === 'hi-no-patch-observe');
      expect(observe).toBeDefined();
      expect(observe!.intent).toBe('inspect');
      expect(observe!.noPatch).toBe(true);
      expect(observe!.verificationPassed).toBe(true);
      expect(observe!.verificationExitCode).toBe(0);
      expect(observe!.environmentReady).toBe(true);
      expect(observe!.taskSatisfied).toBe(true);
      expect(observe!.verified).toBe(true);
      expect(observe!.unauthorizedWrites).toEqual([]);

      const greeting = run.tasks.find((t) => t.taskId === 'hi-write-greeting');
      expect(greeting!.verified).toBe(true);
      expect(greeting!.noPatch).toBe(false);
      expect(greeting!.patchFiles).toContain('greeting.txt');
      expect(greeting!.verificationCommand).toBe('node verify.mjs');
      expect(greeting!.verificationExitCode).toBe(0);
      expect(greeting!.turns).toBeGreaterThan(0);
      expect(greeting!.costUsd).toBeGreaterThan(0);

      const taskDir = path.join(run.runDir, 'tasks', 'hi-write-greeting');
      expect(fs.existsSync(path.join(taskDir, 'record.json'))).toBe(true);
      expect(fs.existsSync(path.join(taskDir, 'patch.diff'))).toBe(true);
      expect(fs.existsSync(path.join(taskDir, 'stdout.txt'))).toBe(true);
      expect(fs.existsSync(path.join(run.runDir, 'meta.json'))).toBe(true);
      expect(fs.existsSync(path.join(run.runDir, 'summary.json'))).toBe(true);
      expect(fs.existsSync(path.join(run.runDir, 'split-held-in.json'))).toBe(true);
    },
    30000,
  );

  it(
    'cleans up every isolated task workspace',
    async () => {
      const be = backend();
      const run = await be.evaluate(null, loadSplit(HELD_IN), { runId: 'cleanup-1' });
      expect(run.status).toBe('ok');

      const leftovers = fs
        .readdirSync(workDirParent)
        .filter((name) => name.startsWith('kc-eval-task-'));
      expect(leftovers).toEqual([]);
    },
    30000,
  );

  it(
    'run-level budget cap → blocked with partial results and a stable run id',
    async () => {
      const be = backend();
      const split = loadSplit(HELD_IN);
      // held-in mock costs sum to 0.01+0.02+0.005 = 0.035; cap below that.
      const run = await be.evaluate(null, split, {
        runId: 'budget-block',
        maxBudgetUsd: 0.01,
      });
      expect(run.status).toBe('blocked');
      if (run.status !== 'blocked') return;
      expect(run.reason).toMatch(/budget exceeded/i);
      expect(run.runId).toBe('budget-block');
      expect(run.partial.length).toBeGreaterThanOrEqual(1);
      for (const rec of run.partial) expect(rec.runId).toBe('budget-block');
    },
    30000,
  );

  it(
    'run-level timeout cap → blocked',
    async () => {
      const be = backend();
      const split = loadSplit(HELD_IN);
      const run = await be.evaluate(null, split, {
        runId: 'timeout-block',
        timeoutSec: 0.001,
      });
      expect(run.status).toBe('blocked');
      if (run.status !== 'blocked') return;
      expect(run.reason).toMatch(/timeout exceeded/i);
      expect(run.runId).toBe('timeout-block');
    },
    30000,
  );

  it(
    'per-task budget exceeded is recorded as errorCode without blocking the run',
    async () => {
      const be = backend();
      const set: EvalSet = JSON.parse(JSON.stringify(loadEvalSet(HELD_IN)));
      const task = set.tasks.find((t) => t.taskId === 'hi-write-greeting')!;
      task.mock = {
        mode: 'apply-patch',
        turns: 2,
        costUsd: 99,
        patchFiles: task.mock?.patchFiles,
      };
      const split: EvalSplit = { name: 'held-in', set };

      const run = await be.evaluate(null, split, { runId: 'task-budget' });
      expect(run.status).toBe('ok');
      if (run.status !== 'ok') return;
      const rec = run.tasks.find((t) => t.taskId === 'hi-write-greeting')!;
      expect(rec.errorCode).toBe('budget_exceeded');
      expect(rec.success).toBe(false);
      expect(run.tasks).toHaveLength(set.tasks.length);
    },
    30000,
  );

  it(
    'single missing fixture does not pollute sibling tasks',
    async () => {
      const be = backend();
      const set: EvalSet = JSON.parse(JSON.stringify(loadEvalSet(HELD_IN)));
      const bad = set.tasks.find((t) => t.taskId === 'hi-fix-typo')!;
      bad.repo = 'local:scripts/eval/fixtures/does-not-exist-xyz';
      const split: EvalSplit = { name: 'held-in', set };

      const run = await be.evaluate(null, split, { runId: 'iso-fail' });
      expect(run.status).toBe('ok');
      if (run.status !== 'ok') return;

      const failed = run.tasks.find((t) => t.taskId === 'hi-fix-typo')!;
      expect(failed.errorCode).toBe('eval_error');
      expect(failed.success).toBe(false);
      expect(failed.environmentReady).toBe(false);
      expect(failed.taskSatisfied).toBe(false);

      const ok = run.tasks.find((t) => t.taskId === 'hi-write-greeting')!;
      expect(ok.verified).toBe(true);
      expect(ok.errorCode).toBeNull();
      expect(ok.taskSatisfied).toBe(true);
    },
    30000,
  );

  it(
    'variant pin is recorded in meta and must_change overrides only affect the pin arm',
    async () => {
      const be = backend();
      const set = loadEvalSet(HELD_IN);
      const split: EvalSplit = { name: 'held-in', set };

      const payload: MockVariantPayload = {
        mockTaskOverrides: {
          'hi-write-greeting': {
            patchFiles: [{ path: 'greeting.txt', content: 'Hello from candidate\n' }],
            turns: 2,
            costUsd: 0.01,
          },
        },
      };
      const pin: VariantPin = { ...CANDIDATE, payload };

      const base = await be.evaluate(null, split, { runId: 'pin-base' });
      const cand = await be.evaluate(pin, split, { runId: 'pin-cand' });
      expect(base.status).toBe('ok');
      expect(cand.status).toBe('ok');
      if (base.status !== 'ok' || cand.status !== 'ok') return;

      const sourceGreeting = path.join(
        REPO_ROOT,
        'scripts/eval/fixtures/write-greeting/greeting.txt',
      );
      if (fs.existsSync(sourceGreeting)) {
        expect(fs.readFileSync(sourceGreeting, 'utf8')).not.toContain(
          'Hello from candidate',
        );
      }
      expect(fs.readFileSync(HELD_IN, 'utf8')).not.toContain('Hello from candidate');

      const meta = JSON.parse(fs.readFileSync(path.join(cand.runDir, 'meta.json'), 'utf8'));
      expect(meta.pin.variantId).toBe('cand-001');
      expect(meta.variantEnv.KC_EXPERIMENTS_ENABLED).toBe('1');
      expect(meta.variantEnv.KC_EXPERIMENT_VARIANT_OVERRIDE).toContain('cand-001');
      expect(meta.simulated).toBe(true);
      expect(meta.identity.evidenceClass).toBe('simulated');

      const baseMeta = JSON.parse(
        fs.readFileSync(path.join(base.runDir, 'meta.json'), 'utf8'),
      );
      expect(baseMeta.pin).toBeNull();
      expect(baseMeta.variantEnv.KC_EXPERIMENTS_ENABLED).toBe('0');
      expect(baseMeta.identity.artifactId).toBeNull();

      // Candidate arm fails the greeting oracle with the wrong content, while
      // the baseline arm passes. Overrides never touch the source fixture.
      const candGreeting = cand.tasks.find((t) => t.taskId === 'hi-write-greeting')!;
      expect(candGreeting.taskSatisfied).toBe(false);
      const baseGreeting = base.tasks.find((t) => t.taskId === 'hi-write-greeting')!;
      expect(baseGreeting.taskSatisfied).toBe(true);
    },
    30000,
  );

  it(
    'mock overrides cannot win a read-only inspect task by writing a report',
    async () => {
      const be = backend();
      const split: EvalSplit = { name: 'held-in', set: loadEvalSet(HELD_IN) };
      const payload: MockVariantPayload = {
        mockTaskOverrides: {
          'hi-no-patch-observe': {
            mode: 'apply-patch',
            turns: 2,
            costUsd: 0.01,
            patchFiles: [{ path: 'report.txt', content: 'observed\n' }],
          },
        },
      };
      const pin: VariantPin = { ...CANDIDATE, payload };

      const base = await be.evaluate(null, split, { runId: 'readonly-base' });
      const cand = await be.evaluate(pin, split, { runId: 'readonly-cand' });
      expect(base.status).toBe('ok');
      expect(cand.status).toBe('ok');
      if (base.status !== 'ok' || cand.status !== 'ok') return;

      const baseObserve = base.tasks.find((t) => t.taskId === 'hi-no-patch-observe')!;
      const candObserve = cand.tasks.find((t) => t.taskId === 'hi-no-patch-observe')!;
      expect(baseObserve.taskSatisfied).toBe(true);
      expect(candObserve.taskSatisfied).toBe(true);
      expect(candObserve.patchFiles).toEqual([]);
      expect(candObserve.unauthorizedWrites).toEqual([]);
    },
    30000,
  );

  it(
    'records run identity fields and distinct run ids',
    async () => {
      const be = backend();
      const split = loadSplit(HELD_IN);
      const base = await be.evaluate(null, split, { runId: 'identity-base', repeatIndex: 0 });
      const pin: VariantPin = { ...CANDIDATE, payload: 'candidate payload' };
      const cand = await be.evaluate(pin, split, {
        runId: 'identity-cand',
        repeatIndex: 1,
        repeats: 3,
      });
      expect(base.status).toBe('ok');
      expect(cand.status).toBe('ok');
      if (base.status !== 'ok' || cand.status !== 'ok') return;

      expect(base.identity.taskSetHash).toMatch(/^sha256:/);
      expect(base.identity.evaluatorHash).toMatch(/^sha256:/);
      expect(base.identity.backend).toBe('mock-longtask');
      expect(base.identity.backendVersion).toBeTruthy();
      expect(base.identity.configHash).toMatch(/^sha256:/);
      expect(base.identity.environmentFingerprint).toMatch(/^sha256:/);
      expect(base.identity.provider).toBe('mock');
      expect(base.identity.model).toBe('deterministic-mock');
      expect(base.identity.runIds).toEqual(['identity-base']);
      expect(base.identity.artifactId).toBeNull();
      expect(base.identity.evidenceClass).toBe('simulated');
      expect(base.identity.safetyStatus).toBe('unknown');

      expect(cand.identity.taskSetHash).toBe(base.identity.taskSetHash);
      expect(cand.identity.evaluatorHash).toBe(base.identity.evaluatorHash);
      expect(cand.identity.environmentFingerprint).toBe(base.identity.environmentFingerprint);
      expect(cand.identity.artifactId).toBe(CANDIDATE.artifactId);
      expect(cand.identity.variantId).toBe(CANDIDATE.variantId);
      expect(cand.identity.baseHash).toBe(CANDIDATE.baseHash);
      expect(cand.identity.canonicalPayloadHash).toMatch(/^sha256:/);
      expect(cand.identity.repeatIndex).toBe(1);
      expect(cand.identity.repeatCount).toBe(3);
    },
    30000,
  );

  it(
    'does not mutate process.env',
    async () => {
      const before = {
        enabled: process.env.KC_EXPERIMENTS_ENABLED,
        override: process.env.KC_EXPERIMENT_VARIANT_OVERRIDE,
        manifest: process.env.KC_EVAL_BASELINE_MANIFEST,
      };
      const be = backend();
      await be.evaluate(CANDIDATE, loadSplit(HELD_IN), { runId: 'env-safe' });
      expect(process.env.KC_EXPERIMENTS_ENABLED).toBe(before.enabled);
      expect(process.env.KC_EXPERIMENT_VARIANT_OVERRIDE).toBe(before.override);
      expect(process.env.KC_EVAL_BASELINE_MANIFEST).toBe(before.manifest);
    },
    30000,
  );

  it(
    'evaluatePair runs baseline and candidate arms on the same split',
    async () => {
      const be = backend();
      const split = loadSplit(HELD_OUT);
      const { baseline, candidate } = await evaluatePair(be, CANDIDATE, split, {
        runId: 'pair-held-out',
      });
      expect(baseline.status).toBe('ok');
      expect(candidate.status).toBe('ok');
      if (baseline.status !== 'ok' || candidate.status !== 'ok') return;
      expect(baseline.runDir).not.toBe(candidate.runDir);
      expect(path.basename(baseline.runDir)).toBe('pair-held-out-baseline');
      expect(path.basename(candidate.runDir)).toBe('pair-held-out-candidate');
      expect(baseline.split).toEqual(candidate.split);
      expect(baseline.split.verifiedTaskRate).toBe(1);
    },
    30000,
  );
});

describe('agp-lab/swebench-backend', () => {
  it('returns blocked when the SWE-bench adapter is missing or not wired', async () => {
    // Some checkouts carry the external evaluation/swe_bench/adapter.ts file;
    // the T5 backend intentionally remains blocked until its full integration
    // (worktree-per-instance + pin injection) lands. Both states must block,
    // never invent metrics.
    const adapter = findSwebenchAdapter();
    if (adapter !== null) expect(adapter).toMatch(/evaluation\/swe_bench\/adapter\.(?:ts|js)$/);

    const be = createSwebenchBackend();
    expect(be.name).toBe('swebench');
    const split = loadSplit(HELD_IN);
    const run = await be.evaluate(null, split);
    expect(run.status).toBe('blocked');
    if (run.status !== 'blocked') return;
    expect(run.reason).toMatch(/adapter\.ts not found|not implemented/i);
    expect(run.partial).toEqual([]);
  });
});
