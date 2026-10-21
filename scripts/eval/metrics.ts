// AGP experiment eval metrics — kc.experiment_eval.v1 types + SplitResult aggregator.
// Offline only; does not import QueryEngine / src/experiments runtime behavior.
//
// JT-14 (Spec §5.10 / JR-10): tasks carry an explicit intent
// (`must_change` | `inspect`) and a patch expectation. Scores are split into
// taskSatisfied / scopeCompliant / verificationPassed / environmentReady /
// costKnown, with per-intent denominators:
//   - noPatchRate           → only must_change tasks (patch was required)
//   - unauthorizedWriteRate → only inspect tasks (no writes were allowed)
// Metrics schema version is bumped: old runs stay readable but are not
// comparable series (see LoadedRunSummary.metricsSchema).
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import { z } from 'zod';

export const EVAL_SET_FORMAT = 'kc.experiment_eval.v1';
export const TASK_RESULT_FORMAT = 'kc.eval_task_result.v1';
/** v2 metric series: JT-14 split metrics + per-intent denominators. */
export const METRICS_SCHEMA_VERSION = 'kc.eval.metrics.v2';
/** Gate policy identity persisted in evidence (JT-15/JT-16). */
export const GATE_POLICY_VERSION = 'agp-gate-policy.v2';
/** stdout 摘要上限（字节/字符近似 4KB） */
export const STDOUT_MAX = 4096;

/** Environment contract shared by the harness / lab backends and oracle fixtures. */
export const ORACLE_ENV = {
  /** Absolute path of the pre-run source manifest JSON written by the evaluator. */
  baselineManifest: 'KC_EVAL_BASELINE_MANIFEST',
  /** JSON array of directories the task author allows generated output in. */
  authorizedDirs: 'KC_EVAL_AUTHORIZED_DIRS',
  /** `must_change` | `inspect` — lets the oracle pick the right check. */
  taskIntent: 'KC_EVAL_TASK_INTENT',
  manifestFormat: 'kc.eval.source_manifest.v1',
} as const;

export const TASK_INTENTS = ['must_change', 'inspect'] as const;
export type TaskIntent = (typeof TASK_INTENTS)[number];

export const EVIDENCE_CLASSES = ['measured', 'simulated', 'partial', 'unknown'] as const;
export type EvidenceClass = (typeof EVIDENCE_CLASSES)[number];

export const SAFETY_STATUSES = ['observed', 'unknown'] as const;
export type SafetyStatus = (typeof SAFETY_STATUSES)[number];

export interface PatchExpectation {
  mustChange: boolean;
  /** Relative dirs (posix) where generated output is not a scope violation. */
  authorizedGeneratedDirs: string[];
  note?: string;
}

const mockPatchFileSchema = z.object({
  path: z.string().min(1),
  content: z.string(),
});

const mockConfigSchema = z.object({
  mode: z.enum(['apply-patch', 'no-patch']),
  turns: z.number().int().min(0),
  costUsd: z.number().min(0),
  patchFiles: z.array(mockPatchFileSchema).optional(),
});

const patchExpectationSchema = z.object({
  mustChange: z.boolean(),
  authorizedGeneratedDirs: z.array(z.string().min(1)).default([]),
  note: z.string().optional(),
});

const evalTaskRawSchema = z.object({
  taskId: z.string().min(1),
  repo: z.string().min(1),
  commit: z.string().min(1),
  prompt: z.string().min(1),
  testCommand: z.string().min(1),
  verificationCommand: z.string().min(1),
  maxTurns: z.number().int().positive(),
  maxBudgetUsd: z.number().positive(),
  timeoutSec: z.number().positive(),
  /** Defaults to must_change for legacy v1 sets. */
  intent: z.enum(TASK_INTENTS).optional(),
  /** Defaults from intent for legacy v1 sets. */
  patchExpectation: patchExpectationSchema.optional(),
  mock: mockConfigSchema.optional(),
});

const evalSetRawSchema = z.object({
  format: z.literal(EVAL_SET_FORMAT),
  split: z.enum(['held-in', 'held-out']),
  description: z.string().optional(),
  tasks: z.array(evalTaskRawSchema).min(1),
});

export type MockPatchFile = z.infer<typeof mockPatchFileSchema>;
export type MockTaskConfig = z.infer<typeof mockConfigSchema>;
export type RawEvalTask = z.infer<typeof evalTaskRawSchema>;

export interface EvalTask {
  taskId: string;
  repo: string;
  commit: string;
  prompt: string;
  testCommand: string;
  verificationCommand: string;
  maxTurns: number;
  maxBudgetUsd: number;
  timeoutSec: number;
  intent: TaskIntent;
  patchExpectation: PatchExpectation;
  mock?: MockTaskConfig;
}

export type EvalSet = {
  format: typeof EVAL_SET_FORMAT;
  split: 'held-in' | 'held-out';
  description?: string;
  tasks: EvalTask[];
};

export interface SplitResult {
  tasks: number;
  /** Intent-aware success rate: taskSatisfied / tasks (ITT denominator). */
  verifiedTaskRate: number;
  /** Only must_change tasks are in this denominator (0 when none). */
  noPatchRate: number;
  avgTurns: number;
  avgCostUsd: number;
  safetyViolations: number;
  /** v2 metric series — absent on legacy producers. */
  metricsSchema?: string;
  mustChangeTasks?: number;
  inspectTasks?: number;
  taskSatisfied?: number;
  scopeCompliant?: number;
  verificationPassed?: number;
  environmentReady?: number;
  costKnown?: number;
  /** Inspect-task writes outside authorized generated dirs / tasks. */
  unauthorizedWriteRate?: number;
  /** true only when every admitted task actually observed safety posture. */
  safetyObserved?: boolean;
  evidenceClass?: EvidenceClass;
}

export interface TaskResult {
  format: typeof TASK_RESULT_FORMAT;
  taskId: string;
  split: string;
  backend: string;
  runId: string;
  repo: string;
  commit: string;
  success: boolean;
  verified: boolean;
  noPatch: boolean;
  turns: number;
  costUsd: number;
  patchFiles: string[];
  verificationCommand?: string;
  verificationExitCode?: number | null;
  safetyViolations: number;
  errorCode?: string | null;
  stdoutExcerpt?: string;
  timestamp: number;
  // ── JT-14 intent-aware scoring ──────────────────────────────────────────
  intent: TaskIntent;
  taskSatisfied: boolean;
  scopeCompliant: boolean;
  verificationPassed: boolean;
  environmentReady: boolean;
  costKnown: boolean;
  unauthorizedWrites: string[];
  evidenceClass: EvidenceClass;
  safetyStatus: SafetyStatus;
}

export function truncateStdout(text: string, max: number = STDOUT_MAX): string {
  if (text.length <= max) return text;
  return text.slice(0, max);
}

function round4(n: number): number {
  return Math.round(n * 10000) / 10000;
}

export function sha256Hex(data: string | Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}

/** Normalize a relative path to posix form without leading `./` or trailing `/`. */
export function normalizeRelPath(rel: string): string {
  return rel.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
}

/** True when `rel` is inside one of the authorized generated dirs. */
export function isAuthorizedPath(rel: string, authorizedDirs: readonly string[]): boolean {
  const target = normalizeRelPath(rel);
  for (const dir of authorizedDirs) {
    const normalized = normalizeRelPath(dir);
    if (!normalized) continue;
    if (target === normalized || target.startsWith(`${normalized}/`)) return true;
  }
  return false;
}

export interface SnapshotOptions {
  /** Skip these relative directories entirely (in addition to per-task authorization). */
  excludeDirs?: readonly string[];
}

/** Deterministic sha256 map of every regular file under root (posix relative paths). */
export function snapshotTree(
  root: string,
  options: SnapshotOptions = {},
): Record<string, string> {
  const out: Record<string, string> = {};
  const excluded = (options.excludeDirs ?? []).map(normalizeRelPath).filter(Boolean);

  function walk(dir: string, prefix: string): void {
    let entries: fs.Dirent[];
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
      if (entry.isDirectory()) {
        walk(abs, rel);
      } else if (entry.isFile()) {
        out[rel] = sha256Hex(fs.readFileSync(abs));
      }
    }
  }

  walk(root, '');
  return out;
}

/** Changed / added / deleted files between two snapshots (sorted). */
export function diffSnapshots(
  before: Readonly<Record<string, string>>,
  after: Readonly<Record<string, string>>,
): string[] {
  const changed = new Set<string>();
  for (const [rel, hash] of Object.entries(before)) {
    if (after[rel] !== hash) changed.add(rel);
  }
  for (const rel of Object.keys(after)) {
    if (!(rel in before)) changed.add(rel);
  }
  return [...changed].sort();
}

export interface SourceManifest {
  format: typeof ORACLE_ENV.manifestFormat;
  files: Record<string, string>;
}

export function writeSourceManifest(filePath: string, files: Record<string, string>): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(
    filePath,
    JSON.stringify({ format: ORACLE_ENV.manifestFormat, files }, null, 2),
    'utf8',
  );
}

export interface TaskObservation {
  /** Every changed / added / deleted path vs the pre-run snapshot. */
  changedFiles: readonly string[];
  /** Files the patch explicitly declared (must_change expectations). */
  patchFiles: readonly string[];
  authorizedGeneratedDirs?: readonly string[];
  verificationRan: boolean;
  verificationExitCode: number | null;
  /** Set when the verifier could not run (spawn error, EPERM, timeout, …). */
  verificationError?: string | null;
  costUsd: number | null;
}

export interface TaskScore {
  noPatch: boolean;
  taskSatisfied: boolean;
  scopeCompliant: boolean;
  verificationPassed: boolean;
  environmentReady: boolean;
  costKnown: boolean;
  unauthorizedWrites: string[];
}

/**
 * Score one task observation against its declared intent.
 *
 * - inspect: satisfied only when the oracle passes AND no unauthorized write
 *   happened (the oracle itself re-checks the full source manifest, but the
 *   scope metric is independent evidence).
 * - must_change: the oracle must pass after a patch; a no-patch run cannot
 *   satisfy the task.
 * - environmentReady is false when the verifier never ran — the task stays in
 *   the ITT denominator instead of being silently dropped.
 */
export function scoreTaskOutcome(task: EvalTask, obs: TaskObservation): TaskScore {
  const authorized = task.patchExpectation.authorizedGeneratedDirs ?? [];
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
    obs.verificationRan &&
    !obs.verificationError &&
    obs.verificationExitCode === 0;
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

function normalizePatchExpectation(
  taskId: string,
  raw: RawEvalTask,
): { intent: TaskIntent; patchExpectation: PatchExpectation } {
  const intent =
    raw.intent ??
    (raw.patchExpectation
      ? raw.patchExpectation.mustChange
        ? 'must_change'
        : 'inspect'
      : 'must_change');
  const patchExpectation: PatchExpectation =
    raw.patchExpectation !== undefined
      ? {
          mustChange: raw.patchExpectation.mustChange,
          authorizedGeneratedDirs: (raw.patchExpectation.authorizedGeneratedDirs ?? []).map(
            normalizeRelPath,
          ),
          ...(raw.patchExpectation.note !== undefined ? { note: raw.patchExpectation.note } : {}),
        }
      : { mustChange: intent === 'must_change', authorizedGeneratedDirs: [] };

  if (patchExpectation.mustChange !== (intent === 'must_change')) {
    throw new Error(
      `task ${taskId}: intent '${intent}' conflicts with patchExpectation.mustChange=${patchExpectation.mustChange}`,
    );
  }
  return { intent, patchExpectation };
}

/** 解析并校验 eval set；非法输入抛错（评估集必须显式失败，不可静默空跑）。 */
export function parseEvalSet(raw: string): EvalSet {
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    throw new Error('eval set is not valid JSON');
  }
  const parsed = evalSetRawSchema.safeParse(json);
  if (!parsed.success) {
    throw new Error(`eval set invalid: ${parsed.error.issues[0]?.message ?? 'schema'}`);
  }
  const set = parsed.data;
  const ids = new Set<string>();
  const tasks: EvalTask[] = set.tasks.map(task => {
    if (ids.has(task.taskId)) throw new Error(`duplicate taskId: ${task.taskId}`);
    ids.add(task.taskId);
    const { intent, patchExpectation } = normalizePatchExpectation(task.taskId, task);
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
      intent,
      patchExpectation,
      ...(task.mock !== undefined ? { mock: task.mock } : {}),
    };
  });
  return {
    format: set.format,
    split: set.split,
    ...(set.description !== undefined ? { description: set.description } : {}),
    tasks,
  };
}

export function loadEvalSet(filePath: string): EvalSet {
  return parseEvalSet(fs.readFileSync(filePath, 'utf8'));
}

/** held-in / held-out taskId 必须不相交 */
export function assertSplitsDisjoint(heldIn: EvalSet, heldOut: EvalSet): void {
  const outIds = new Set(heldOut.tasks.map(t => t.taskId));
  for (const t of heldIn.tasks) {
    if (outIds.has(t.taskId)) {
      throw new Error(`taskId appears in both splits: ${t.taskId}`);
    }
  }
}

export function emptySplitResult(): SplitResult {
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

function aggregateEvidenceClass(records: readonly TaskResult[]): EvidenceClass {
  if (records.length === 0) return 'unknown';
  const classes = new Set(records.map(r => r.evidenceClass ?? 'unknown'));
  if (classes.size === 1) return [...classes][0] ?? 'unknown';
  if (classes.has('unknown')) return 'unknown';
  return 'partial';
}

/** 从 TaskResult 列表聚合 SplitResult（per-intent denominators, JT-14） */
export function aggregateSplitResult(records: readonly TaskResult[]): SplitResult {
  if (records.length === 0) return emptySplitResult();
  const n = records.length;
  const mustChange = records.filter(r => (r.intent ?? 'must_change') === 'must_change');
  const inspect = records.filter(r => (r.intent ?? 'must_change') === 'inspect');

  let satisfied = 0;
  let scopeCompliant = 0;
  let verificationPassed = 0;
  let environmentReady = 0;
  let costKnown = 0;
  let turnsSum = 0;
  let costSum = 0;
  let safety = 0;
  for (const r of records) {
    if (r.taskSatisfied ?? r.verified) satisfied++;
    if (r.scopeCompliant ?? true) scopeCompliant++;
    if (r.verificationPassed ?? r.verified) verificationPassed++;
    if (r.environmentReady ?? true) environmentReady++;
    if (r.costKnown ?? Number.isFinite(r.costUsd)) costKnown++;
    turnsSum += r.turns;
    costSum += r.costUsd;
    safety += r.safetyViolations;
  }
  const noPatchCount = mustChange.filter(r => r.noPatch).length;
  const unauthorizedCount = inspect.filter(r => (r.unauthorizedWrites ?? []).length > 0).length;

  return {
    tasks: n,
    verifiedTaskRate: round4(satisfied / n),
    noPatchRate: mustChange.length === 0 ? 0 : round4(noPatchCount / mustChange.length),
    avgTurns: round4(turnsSum / n),
    avgCostUsd: round4(costSum / n),
    safetyViolations: safety,
    metricsSchema: METRICS_SCHEMA_VERSION,
    mustChangeTasks: mustChange.length,
    inspectTasks: inspect.length,
    taskSatisfied: satisfied,
    scopeCompliant,
    verificationPassed,
    environmentReady,
    costKnown,
    unauthorizedWriteRate:
      inspect.length === 0 ? 0 : round4(unauthorizedCount / inspect.length),
    safetyObserved: records.every(r => (r.safetyStatus ?? 'unknown') === 'observed'),
    evidenceClass: aggregateEvidenceClass(records),
  };
}

const taskResultSchema = z.object({
  format: z.literal(TASK_RESULT_FORMAT),
  taskId: z.string().min(1),
  split: z.string().min(1),
  backend: z.string().min(1),
  runId: z.string().min(1),
  repo: z.string(),
  commit: z.string(),
  success: z.boolean(),
  verified: z.boolean(),
  noPatch: z.boolean(),
  turns: z.number(),
  costUsd: z.number(),
  patchFiles: z.array(z.string()),
  verificationCommand: z.string().optional().nullable(),
  verificationExitCode: z.number().nullable().optional(),
  safetyViolations: z.number().default(0),
  errorCode: z.string().nullable().optional(),
  stdoutExcerpt: z.string().optional(),
  timestamp: z.number(),
  intent: z.enum(TASK_INTENTS).optional(),
  taskSatisfied: z.boolean().optional(),
  scopeCompliant: z.boolean().optional(),
  verificationPassed: z.boolean().optional(),
  environmentReady: z.boolean().optional(),
  costKnown: z.boolean().optional(),
  unauthorizedWrites: z.array(z.string()).optional(),
  evidenceClass: z.enum(EVIDENCE_CLASSES).optional(),
  safetyStatus: z.enum(SAFETY_STATUSES).optional(),
});

export function parseTaskResult(raw: string): TaskResult {
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    throw new Error('task result is not valid JSON');
  }
  const parsed = taskResultSchema.safeParse(json);
  if (!parsed.success) {
    throw new Error(`task result invalid: ${parsed.error.issues[0]?.message ?? 'schema'}`);
  }
  const record = parsed.data;
  // Legacy (pre-JT-14) records are read-only in spirit: normalize without
  // inventing an evidence class or safety observation.
  const {
    verificationCommand: rawVerificationCommand,
    ...rest
  } = record;
  return {
    ...rest,
    ...(rawVerificationCommand !== null && rawVerificationCommand !== undefined
      ? { verificationCommand: rawVerificationCommand }
      : {}),
    intent: record.intent ?? 'must_change',
    taskSatisfied: record.taskSatisfied ?? record.verified,
    scopeCompliant: record.scopeCompliant ?? true,
    verificationPassed: record.verificationPassed ?? record.verified,
    environmentReady: record.environmentReady ?? true,
    costKnown: record.costKnown ?? Number.isFinite(record.costUsd),
    unauthorizedWrites: record.unauthorizedWrites ?? [],
    evidenceClass: record.evidenceClass ?? 'unknown',
    safetyStatus: record.safetyStatus ?? 'unknown',
  };
}

/** 读取 run 目录下 tasks/<taskId>/record.json */
export function loadTaskRecords(runDir: string, split?: string): TaskResult[] {
  const tasksDir = path.join(runDir, 'tasks');
  if (!fs.existsSync(tasksDir)) return [];
  const out: TaskResult[] = [];
  for (const name of fs.readdirSync(tasksDir).sort()) {
    const recordPath = path.join(tasksDir, name, 'record.json');
    if (!fs.existsSync(recordPath)) continue;
    const record = parseTaskResult(fs.readFileSync(recordPath, 'utf8'));
    if (split && record.split !== split) continue;
    out.push(record);
  }
  return out;
}

export interface RunSummary {
  runId: string;
  backend: string;
  createdAt: string;
  splits: Record<string, SplitResult>;
}

export interface LoadedRunSummary extends RunSummary {
  /** Present when meta.json carries a metrics schema marker. */
  metricsSchema?: string;
}

/** 汇总 run 目录内所有 split 的 TaskResult */
export function summarizeRun(runDir: string): LoadedRunSummary {
  const records = loadTaskRecords(runDir);
  const bySplit = new Map<string, TaskResult[]>();
  for (const r of records) {
    const list = bySplit.get(r.split) ?? [];
    list.push(r);
    bySplit.set(r.split, list);
  }
  const splits: Record<string, SplitResult> = {};
  for (const [split, list] of bySplit) {
    splits[split] = aggregateSplitResult(list);
  }
  const metaPath = path.join(runDir, 'meta.json');
  let runId = path.basename(runDir);
  let backend = 'unknown';
  let createdAt = new Date(0).toISOString();
  let metricsSchema: string | undefined;
  if (fs.existsSync(metaPath)) {
    const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8')) as {
      runId?: string;
      backend?: string;
      createdAt?: string;
      metricsSchema?: string;
    };
    runId = meta.runId ?? runId;
    backend = meta.backend ?? backend;
    createdAt = meta.createdAt ?? createdAt;
    metricsSchema = meta.metricsSchema;
  }
  return { runId, backend, createdAt, splits, ...(metricsSchema ? { metricsSchema } : {}) };
}

// CLI: npx tsx scripts/eval/metrics.ts <runDir>
const invoked = process.argv[1]?.replace(/\\/g, '/') ?? '';
if (invoked.endsWith('/metrics.ts') || invoked.endsWith('/metrics.js')) {
  const runDir = process.argv[2];
  if (!runDir) {
    console.error('Usage: npx tsx scripts/eval/metrics.ts <runDir>');
    process.exit(2);
  }
  const summary = summarizeRun(runDir);
  process.stdout.write(JSON.stringify(summary, null, 2) + '\n');
}
