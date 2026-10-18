// Trusted job runtime — deterministic JobOutcome computation (JT-01).
//
// `computeJobOutcome` is a pure function: it never reads the filesystem,
// executes a command, or calls a model. It maps the observed job facts
// (contract, stop reasons, workspace digest, evidence) to the single terminal
// status the rest of the runtime may render. "The loop ended", "files
// changed", or "a report exists" are inputs here, never success by
// themselves.
//
// Result priority is fixed by JTR-SPEC §4.3:
//   non-recoverable safety/evidence failure → cancelled → blocked →
//   unresolved → missing evidence → success.
// Every coexisting reason is preserved; `stopReason` is selected from them by
// that order.

import {
  JOB_STOP_REASONS,
  type JobContract,
  type JobOutcome,
  type JobStatus,
  type JobStopReason,
  type RequiredCheck,
  type UsageQuality,
  type VerificationEvidence,
} from './protocol.js';
import type { RunOutcome as LegacyRunOutcome } from '../utils/exit-codes.js';

const STOP_REASON_SET: ReadonlySet<string> = new Set(JOB_STOP_REASONS);

/**
 * Canonical reason priority. Within the fatal group the order is
 * scope violation → tampering → execution/provider error; cancellation keeps
 * the existing 130/143 distinction.
 */
export const JOB_STOP_REASON_PRIORITY: readonly JobStopReason[] = [
  'scope_violation',
  'evidence_tampered',
  'execution_error',
  'provider_error',
  'cancelled',
  'sigterm',
  'permission_denied',
  'needs_input',
  'sandbox_unavailable',
  'workspace_conflict',
  'unknown_effect',
  'verification_failed',
  'max_turns',
  'budget_exceeded',
  'verification_missing',
  'evidence_io_error',
  'task_satisfied',
];

/** Observed facts handed to {@link computeJobOutcome}. */
export interface JobOutcomeInput {
  contract: JobContract;
  stopReason: JobStopReason;
  /** Additional coexisting reasons (deduplicated, primary included). */
  reasons?: readonly JobStopReason[];
  /** Digest of the workspace as delivered, used to reject stale evidence. */
  workspaceDigest: string;
  /** Net source changes attributed to this job (not raw tool metadata). */
  modifiedFiles?: readonly string[];
  verification?: readonly VerificationEvidence[];
  /** False when a critical record/evidence write did not complete. */
  evidenceComplete: boolean;
  usageQuality: UsageQuality;
  /** Only honored (and required) when `usageQuality === 'measured'`. */
  actualCostUsd?: number | null;
  reservedCostUsd?: number;
}

type CheckVerdict = 'pass' | 'fail' | 'missing' | 'invalid';

function assertStopReason(reason: string): asserts reason is JobStopReason {
  if (!STOP_REASON_SET.has(reason)) {
    throw new TypeError(
      `JobOutcome received an unknown stop reason "${reason}"; only JOB_STOP_REASONS values are allowed`,
    );
  }
}

function assertCost(name: string, value: number): void {
  if (!Number.isFinite(value) || value < 0) {
    throw new TypeError(`${name} must be a finite non-negative number, got ${String(value)}`);
  }
}

function uniqueReasons(reasons: readonly JobStopReason[]): JobStopReason[] {
  const seen = new Set<JobStopReason>();
  const out: JobStopReason[] = [];
  for (const reason of reasons) {
    assertStopReason(reason);
    if (seen.has(reason)) continue;
    seen.add(reason);
    out.push(reason);
  }
  return out;
}

/** Pick the primary reason deterministically from the fixed priority list. */
export function selectPrimaryStopReason(reasons: readonly JobStopReason[]): JobStopReason {
  const present = new Set(reasons);
  for (const candidate of JOB_STOP_REASON_PRIORITY) {
    if (present.has(candidate)) return candidate;
  }
  return reasons[0] ?? 'task_satisfied';
}

function latestEvidence(
  evidence: readonly VerificationEvidence[],
  check: RequiredCheck,
): VerificationEvidence | undefined {
  let latest: VerificationEvidence | undefined;
  for (const entry of evidence) {
    if (entry.checkId !== check.id || entry.commandId !== check.commandId) continue;
    if (latest === undefined || entry.finishedAt >= latest.finishedAt) latest = entry;
  }
  return latest;
}

function evaluateCheck(
  entry: VerificationEvidence | undefined,
  contract: JobContract,
  workspaceDigest: string,
): CheckVerdict {
  if (!entry) return 'missing';
  // Evidence only counts for the exact contract revision and delivered
  // workspace; a later edit invalidates it even if the check once passed.
  if (entry.contractRevision !== contract.revision) return 'invalid';
  if (entry.workspaceDigest !== workspaceDigest) return 'invalid';
  if (!entry.environmentDigest) return 'invalid';
  if (!Number.isFinite(entry.startedAt) || !Number.isFinite(entry.finishedAt)) return 'invalid';
  if (entry.finishedAt < entry.startedAt) return 'invalid';

  if (entry.status === 'fail') return 'fail';
  if (entry.status !== 'pass') return 'missing';
  // A pass must be backed by a clean exit. `exitCode: null` is never folded to 0.
  if (entry.exitCode !== 0) return 'invalid';
  return 'pass';
}

function evaluateRequiredChecks(
  contract: JobContract,
  evidence: readonly VerificationEvidence[],
  workspaceDigest: string,
): CheckVerdict {
  const required = contract.requiredChecks.filter((check) => check.required);
  let anyMissing = false;
  let anyInvalid = false;
  for (const check of required) {
    const verdict = evaluateCheck(latestEvidence(evidence, check), contract, workspaceDigest);
    if (verdict === 'fail') return 'fail';
    if (verdict === 'invalid') anyInvalid = true;
    if (verdict === 'missing') anyMissing = true;
  }
  if (anyInvalid) return 'invalid';
  if (anyMissing) return 'missing';
  return 'pass';
}

function normalizeModifiedFiles(files: readonly string[] | undefined): string[] {
  return [...new Set((files ?? []).filter((file) => file.length > 0))].sort();
}

/**
 * Compute the only terminal status this job may report.
 *
 * The function is total over the reason enum: every accepted `stopReason`
 * maps to a status, and reasons that are not supplied can be injected when the
 * observed facts contradict the claimed reason (e.g. a `must_not_change`
 * contract with a non-empty net change adds `scope_violation`).
 */
export function computeJobOutcome(input: JobOutcomeInput): JobOutcome {
  assertStopReason(input.stopReason);

  const contract = input.contract;
  if (contract.schemaVersion !== 1) {
    throw new TypeError('JobOutcome only supports JobContract schemaVersion 1');
  }

  const reasonSet = uniqueReasons([input.stopReason, ...(input.reasons ?? [])]);
  const has = (reason: JobStopReason): boolean => reasonSet.includes(reason);
  const addReason = (reason: JobStopReason): void => {
    if (!has(reason)) {
      reasonSet.push(reason);
      assertStopReason(reason);
    }
  };

  const workspaceDigest = input.workspaceDigest;
  const modifiedFiles = normalizeModifiedFiles(input.modifiedFiles);
  const evidence = input.verification ?? [];

  let status: JobStatus;

  // ── Fixed priority: safety/evidence failure → cancel → blocked ─────────
  if (has('scope_violation') || has('evidence_tampered') || has('execution_error') || has('provider_error')) {
    status = 'failed';
  } else if (has('cancelled') || has('sigterm')) {
    status = 'cancelled';
  } else if (
    has('permission_denied') ||
    has('needs_input') ||
    has('sandbox_unavailable') ||
    has('workspace_conflict') ||
    has('unknown_effect')
  ) {
    status = 'blocked';
  } else if (has('verification_failed') || has('max_turns') || has('budget_exceeded')) {
    status = 'unresolved';
  } else if (has('verification_missing') || has('evidence_io_error')) {
    status = 'unverified';
  } else {
    // Only `task_satisfied` remains: validate it against the delivered facts.
    if (contract.patchExpectation === 'must_not_change' && modifiedFiles.length > 0) {
      status = 'failed';
      addReason('scope_violation');
    } else if (contract.patchExpectation === 'must_change' && modifiedFiles.length === 0) {
      status = 'unresolved';
      addReason('verification_missing');
    } else {
      const verdict = evaluateRequiredChecks(contract, evidence, workspaceDigest);
      if (verdict === 'fail') {
        status = 'unresolved';
        addReason('verification_failed');
      } else if (!input.evidenceComplete || verdict !== 'pass') {
        status = 'unverified';
        addReason('verification_missing');
      } else {
        status = 'succeeded';
      }
    }
  }

  // ── Cost normalization: never fabricate a measured zero ───────────────
  let usageQuality: UsageQuality = input.usageQuality;
  let actualCostUsd: number | null = input.actualCostUsd ?? null;
  if (usageQuality !== 'measured') {
    actualCostUsd = null;
  } else if (actualCostUsd === null) {
    // Measured usage without a cost value cannot claim measured spend.
    usageQuality = 'estimated';
  } else {
    assertCost('actualCostUsd', actualCostUsd);
  }
  const reservedCostUsd = input.reservedCostUsd ?? 0;
  assertCost('reservedCostUsd', reservedCostUsd);

  const stopReason = selectPrimaryStopReason(reasonSet);

  return {
    schemaVersion: 1,
    jobId: contract.jobId,
    sessionId: contract.sessionId,
    status,
    stopReason,
    reasons: reasonSet,
    assurance: status === 'succeeded' ? 'contract_checks' : 'none',
    workspaceDigest,
    modifiedFiles,
    verification: [...evidence],
    evidenceComplete: input.evidenceComplete,
    usageQuality,
    actualCostUsd,
    reservedCostUsd,
  };
}

/** Process exit code implied by a terminal outcome. */
export function exitCodeForJobOutcome(
  outcome: Pick<JobOutcome, 'status' | 'stopReason'>,
): number {
  if (outcome.status === 'succeeded') return 0;
  if (outcome.status === 'cancelled') {
    return outcome.stopReason === 'sigterm' ? 143 : 130;
  }
  return 1;
}

/**
 * Adapter boundary for the legacy failure accumulator in
 * `utils/exit-codes.ts`. This intentionally returns a new value object rather
 * than aliasing JobOutcome: `failed` is the only field the legacy consumer
 * understands, and "not failed" must still not mean "verified".
 */
export function toLegacyRunOutcome(outcome: JobOutcome): LegacyRunOutcome {
  return {
    failed: outcome.status !== 'succeeded',
    reasons: [...outcome.reasons],
  };
}
