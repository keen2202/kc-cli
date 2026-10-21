/**
 * Evaluator backend contracts for the offline AGP lab (T5).
 *
 * Spec: docs/specs/agp-experiment-runtime-spec.md §3.6 / §4.4
 *
 * Offline lab only — never imported by src/**.
 * SplitResult / TaskResult shapes are re-exported from scripts/eval/metrics.ts
 * so baseline (T1 harness) and lab evaluators stay byte-compatible.
 *
 * ── Run isolation (non-negotiable) ────────────────────────────────────────
 * 1. Candidates must not write eval task sets, fixtures, or evaluator code.
 *    Backends treat split.set / set files as read-only inputs.
 * 2. Every task executes inside a fresh temp copy of its fixture workspace.
 *    The copy is removed even when the task fails.
 * 3. Network / wall-clock / budget follow the task manifest
 *    (timeoutSec, maxBudgetUsd) and optional run-level EvalOptions caps.
 * 4. A single task failure is recorded as a TaskResult and must not abort
 *    or mutate sibling tasks.
 *
 * ── Variant pin injection (T5 types only; T9 wires QueryEngine) ───────────
 *   KC_EXPERIMENTS_ENABLED=1
 *   KC_EXPERIMENT_VARIANT_OVERRIDE={"<artifactId>":"<variantId>"}
 *   KC_EXPERIMENT_TASK_ID=<taskId>          (optional, per task)
 *
 * Backends MUST pass these via the child-process `env` option and MUST NOT
 * mutate process.env. Evaluation结束后不残留 ambient override（父进程 env
 * 从未被改写；baseline 指针由 catalog/runtime 默认路径保证）。
 */

import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type {
  EvalSet,
  EvalTask,
  EvidenceClass,
  SplitResult,
  TaskResult,
} from '../eval/metrics.js';
import { GATE_POLICY_VERSION, METRICS_SCHEMA_VERSION, snapshotTree } from '../eval/metrics.js';
import { computeBaseHashJson } from './lab-paths.js';

export type { EvalSet, EvalTask, SplitResult, TaskResult };

export interface EvidenceIdentity {
  artifactId: string | null;
  variantId: string | null;
  /** SHA-256 of the complete candidate payload (never a display summary). */
  canonicalPayloadHash: string | null;
  baseHash: string | null;
  /** Prompt + fixture + oracle hash of the frozen eval set. */
  taskSetHash: string;
  evaluatorHash: string;
  backend: string;
  backendVersion: string;
  configHash: string;
  provider: string | null;
  model: string | null;
  /** Distinct completed run ids covered by this evidence. */
  runIds: string[];
  /** 0-based index of this run inside a repeat series (negative = aggregate). */
  repeatIndex: number;
  /** Number of independent repeated runs the evidence claims. */
  repeatCount: number;
  environmentFingerprint: string;
  gatePolicyVersion: string;
  evidenceClass: EvidenceClass;
  safetyStatus: 'observed' | 'unknown';
}

export const EVALUATOR_PROTOCOL_VERSION = 'agp-evaluator.v2';
export const EVALUATOR_BACKEND_VERSION = '1.0.0';
export const EVALUATION_SCHEMA_VERSION = 'kc.agp.evaluation.v2';

/** SHA-256 of the frozen set: prompts, fixtures, oracles and limits. */
export function computeTaskSetHash(
  set: EvalSet,
  options: { fixturesRoot?: string } = {},
): string {
  const root = options.fixturesRoot ?? process.cwd();
  const tasks = [...set.tasks]
    .sort((a, b) => a.taskId.localeCompare(b.taskId))
    .map(task => {
      const rel = task.repo.startsWith('local:') ? task.repo.slice('local:'.length) : task.repo;
      const fixtureDir = path.isAbsolute(rel) ? rel : path.join(root, rel);
      let fixtureHash: string;
      try {
        fixtureHash = computeBaseHashJson(snapshotTree(fixtureDir));
      } catch {
        fixtureHash = 'sha256:missing-fixture';
      }
      return {
        taskId: task.taskId,
        repo: task.repo,
        commit: task.commit,
        prompt: task.prompt,
        testCommand: task.testCommand,
        verificationCommand: task.verificationCommand,
        maxTurns: task.maxTurns,
        maxBudgetUsd: task.maxBudgetUsd,
        timeoutSec: task.timeoutSec,
        intent: task.intent,
        patchExpectation: task.patchExpectation,
        fixtureHash,
      };
    });
  return computeBaseHashJson({ format: 'kc.agp.task_set.v1', split: set.split, tasks });
}

/** Combine per-split task-set hashes into one stable gate-report identity. */
export function combineTaskSetHashes(hashes: readonly string[]): string {
  return computeBaseHashJson({
    format: 'kc.agp.task_set.aggregate.v1',
    hashes: [...new Set(hashes)].sort(),
  });
}

/** SHA-256 of the complete candidate payload (never a sanitized excerpt). */
export function computePayloadHash(payload: unknown): string {
  return computeBaseHashJson(payload);
}

export function computeEvaluatorHash(backend: string): string {
  return computeBaseHashJson({
    protocol: EVALUATOR_PROTOCOL_VERSION,
    backend,
    backendVersion: EVALUATOR_BACKEND_VERSION,
    metricsSchema: METRICS_SCHEMA_VERSION,
    evaluationSchema: EVALUATION_SCHEMA_VERSION,
  });
}

export function computeConfigHash(options: EvalOptions = {}): string {
  return computeBaseHashJson({
    protocol: EVALUATOR_PROTOCOL_VERSION,
    timeoutSec: options.timeoutSec ?? null,
    maxBudgetUsd: options.maxBudgetUsd ?? null,
    repeats: options.repeats ?? null,
  });
}

/** Deterministic environment fingerprint (no hostnames / paths / clock). */
export function environmentFingerprint(): string {
  return computeBaseHashJson({
    protocol: EVALUATOR_PROTOCOL_VERSION,
    platform: process.platform,
    arch: process.arch,
    node: process.versions.node,
  });
}

export interface BuildIdentityInput {
  pin: VariantPin | null;
  taskSetHash: string;
  evaluatorHash: string;
  backend: string;
  configHash: string;
  runId: string;
  repeatIndex?: number;
  repeatCount?: number;
  evidenceClass: EvidenceClass;
  safetyStatus: 'observed' | 'unknown';
  provider?: string | null;
  model?: string | null;
}

/** Build a per-run evidence identity. */
export function buildEvidenceIdentity(input: BuildIdentityInput): EvidenceIdentity {
  const pin = input.pin;
  return {
    artifactId: pin?.artifactId ?? null,
    variantId: pin?.variantId ?? null,
    canonicalPayloadHash:
      pin && pin.payload !== undefined ? computePayloadHash(pin.payload) : null,
    baseHash: pin?.baseHash ?? null,
    taskSetHash: input.taskSetHash,
    evaluatorHash: input.evaluatorHash,
    backend: input.backend,
    backendVersion: EVALUATOR_BACKEND_VERSION,
    configHash: input.configHash,
    provider: input.provider ?? 'mock',
    model: input.model ?? 'deterministic-mock',
    runIds: [input.runId],
    repeatIndex: input.repeatIndex ?? 0,
    repeatCount: input.repeatCount ?? 1,
    environmentFingerprint: environmentFingerprint(),
    gatePolicyVersion: GATE_POLICY_VERSION,
    evidenceClass: input.evidenceClass,
    safetyStatus: input.safetyStatus,
  };
}

export interface VerificationCommandResult {
  status: number | null;
  stdout: string;
  stderr: string;
  /** Node error code when the command could not run (EPERM, ETIMEDOUT, …). */
  errorCode?: string;
}

export type VerificationRunner = (
  command: string,
  opts: { cwd: string; env: NodeJS.ProcessEnv; timeoutMs?: number },
) => VerificationCommandResult;

/** Real subprocess runner. Tests inject an in-process runner offline. */
export const defaultVerificationRunner: VerificationRunner = (command, opts) => {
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
    ...(result.error && (result.error as NodeJS.ErrnoException).code
      ? { errorCode: String((result.error as NodeJS.ErrnoException).code) }
      : {}),
  };
};

/** Pin one evaluation arm to baseline or a candidate variant. */
export interface VariantPin {
  /** e.g. `prompt-surface:failure-recovery` */
  artifactId: string;
  /** null = baseline (code default). */
  variantId: string | null;
  /** SHA-256 of the canonical baseline the variant was built against. */
  baseHash: string;
  /** Optional immutable evidence hash (T3 evidence-store). */
  evidenceRef?: string;
  /**
   * Backend-specific injection payload.
   * - mock-longtask-backend: optional MockVariantPayload (see mock backend).
   * - swebench / real backends: opaque; applied via production ExperimentRuntime,
   *   never by re-concatenating prompts inside the evaluator.
   */
  payload?: unknown;
}

/** A frozen split ready for evaluation. Sets are read-only to candidates. */
export interface EvalSplit {
  name: 'held-in' | 'held-out';
  set: EvalSet;
  /** Absolute path of the source set file (audit / evidence). */
  sourcePath?: string;
}

/** Env keys used to inject a variant pin into a child process. */
export const VARIANT_PIN_ENV = {
  enabled: 'KC_EXPERIMENTS_ENABLED',
  override: 'KC_EXPERIMENT_VARIANT_OVERRIDE',
  taskId: 'KC_EXPERIMENT_TASK_ID',
} as const;

export type VariantPinEnv = Readonly<Record<string, string>>;

/**
 * Build the child-process env overlay for a pin.
 * - pin=null or variantId=null → force experiments off (baseline arm).
 * - otherwise → enable + JSON per-run override keyed by artifactId.
 *
 * T5 only defines the convention and this builder; QueryEngine consumption
 * of the same env keys lands in T9.
 */
export function buildVariantPinEnv(pin: VariantPin | null): VariantPinEnv {
  if (!pin || pin.variantId === null) {
    return { [VARIANT_PIN_ENV.enabled]: '0' };
  }
  const override: Record<string, string> = {
    [pin.artifactId]: pin.variantId,
  };
  return {
    [VARIANT_PIN_ENV.enabled]: '1',
    [VARIANT_PIN_ENV.override]: JSON.stringify(override),
  };
}

export interface EvalOptions {
  /** Artifact root. Default: <cwd>/.kc-cli/experiments/eval-runs */
  runsRoot?: string;
  /** Explicit run directory name. Default: generated. */
  runId?: string;
  /**
   * Hard wall-clock cap for the whole evaluate() call, in seconds.
   * When exceeded the backend stops remaining tasks and returns blocked
   * with whatever partial TaskResults were already collected.
   */
  timeoutSec?: number;
  /**
   * Hard cumulative cost cap (USD) for the whole evaluate() call.
   * When exceeded → blocked (same partial-result semantics as timeout).
   */
  maxBudgetUsd?: number;
  /** Reserved for T6 gate (repeats >= 3). Default 1. */
  repeats?: number;
  /** 0-based index of this run inside a repeat series (identity only). */
  repeatIndex?: number;
}

export type EvalRunStatus = 'ok' | 'blocked';

export interface EvalRunBlocked {
  status: 'blocked';
  /** Stable run id even when evaluation is blocked (JT-15). */
  runId?: string;
  reason: string;
  backend: string;
  /** Task records collected before the block (may be empty). */
  partial: TaskResult[];
}

export interface EvalRunOk {
  status: 'ok';
  runId: string;
  backend: string;
  pin: VariantPin | null;
  splitName: EvalSplit['name'];
  split: SplitResult;
  tasks: TaskResult[];
  /** Absolute path of `.kc-cli/experiments/eval-runs/<runId>/` (or override). */
  runDir: string;
  /** Full evidence identity for this run (JT-15). */
  identity: EvidenceIdentity;
}

export type EvalRunResult = EvalRunOk | EvalRunBlocked;

export interface EvaluatorBackend {
  readonly name: string;
  /**
   * Run every task in `split` under `pin` and return aggregated SplitResult.
   *
   * Contract:
   * - read-only w.r.t. eval sets / fixtures / evaluator sources
   * - per-task isolated temp workspace, always cleaned up
   * - single-task failure does not abort siblings
   * - run-level budget/timeout → status 'blocked' + partial results
   */
  evaluate(
    pin: VariantPin | null,
    split: EvalSplit,
    opts?: EvalOptions,
  ): Promise<EvalRunResult>;
}

/**
 * Run baseline and candidate arms on the same split.
 * Convenience helper only — the non-regression decision is T6's acceptance
 * gate, not this function.
 *
 * When opts.runId is set, arms are written to `<runId>-baseline` and
 * `<runId>-candidate` so artifacts never overwrite each other.
 */
export async function evaluatePair(
  backend: EvaluatorBackend,
  candidatePin: VariantPin,
  split: EvalSplit,
  opts?: EvalOptions,
): Promise<{ baseline: EvalRunResult; candidate: EvalRunResult }> {
  const baseId = opts?.runId?.trim();
  const baselineOpts: EvalOptions = {
    ...opts,
    runId: baseId ? `${baseId}-baseline` : undefined,
  };
  const candidateOpts: EvalOptions = {
    ...opts,
    runId: baseId ? `${baseId}-candidate` : undefined,
  };
  const baseline = await backend.evaluate(null, split, baselineOpts);
  const candidate = await backend.evaluate(candidatePin, split, candidateOpts);
  return { baseline, candidate };
}

/** Default eval-runs root (mirrors scripts/eval harness). */
export function defaultRunsRoot(cwd: string = process.cwd()): string {
  return path.join(cwd, '.kc-cli', 'experiments', 'eval-runs');
}

/** Create `<runsRoot>/<runId>/` and return both. */
export function ensureRunDir(runsRoot: string, runId: string): string {
  const runDir = path.join(runsRoot, runId);
  fs.mkdirSync(runDir, { recursive: true });
  return runDir;
}

/** Unique-but-stable-enough run id (metadata only; metrics stay deterministic). */
export function makeRunId(backend: string, explicit?: string): string {
  if (explicit && explicit.trim()) return explicit.trim();
  return `${backend}-${new Date().toISOString().replace(/[:.]/g, '-')}`;
}
