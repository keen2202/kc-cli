// Required-check verification plan and versioned evidence (JT-05).
//
// JTR-SPEC §5.4: a job succeeds only when every required check actually ran
// against the *delivered* workspace version and exited cleanly. This module
// turns the contract's `requiredChecks` into an executable plan backed by
// operator-approved commands, runs them through the shared controlled-command
// boundary, and produces `VerificationEvidence` records bound to:
//
//   commandId · operationId · contract revision · workspace digest ·
//   environment digest · real exit code · start/finish timestamps
//
// Honesty rules enforced here (not by the caller):
//   * A non-zero exit is `fail` even if stdout contains "N passed".
//   * A runner that collected no tests, or skipped them all, is `skipped`
//     (never `pass`).
//   * Timeout / spawn failure / cancellation / sandbox absence are distinct
//     statuses; `exitCode` stays `null` instead of being folded to 0.
//   * If the workspace digest changes while the check runs, the result is
//     `unknown` — the check did not certify the delivered bytes.

import type {
  JobContract,
  RequiredCheck,
  VerificationEvidence,
  VerificationStatus,
} from './protocol.js';
import type {
  ApprovedCommandSpec,
  CommandRegistry,
  ControlledCommandOutcome,
  ControlledCommandRequest,
} from '../executors/controlledCommand.js';
import { logger } from '../services/logger.js';

/** One executable entry of the verification plan. */
export interface VerificationPlanEntry {
  check: RequiredCheck;
  spec: ApprovedCommandSpec;
}

/** A plan built from a contract plus the operator's approved commands. */
export interface VerificationPlan {
  jobId: string;
  contractRevision: number;
  entries: VerificationPlanEntry[];
  /**
   * Checks whose `commandId` is not in the registry. They cannot run and must
   * block/unverify the job instead of being silently dropped.
   */
  unresolved: RequiredCheck[];
}

/** Raised when a plan cannot be built at all (malformed contract). */
export class VerificationPlanError extends Error {
  readonly code = 'verification_plan_invalid';

  constructor(message: string) {
    super(message);
    this.name = 'VerificationPlanError';
  }
}

/**
 * Build the verification plan. An unknown `commandId` is *not* an exception:
 * the plan records it as unresolved so the job becomes blocked with an
 * explainable reason instead of pretending nothing was required.
 */
export function buildVerificationPlan(
  contract: JobContract,
  registry: CommandRegistry,
): VerificationPlan {
  if (contract.schemaVersion !== 1) {
    throw new VerificationPlanError('VerificationPlan only supports JobContract schemaVersion 1');
  }
  const entries: VerificationPlanEntry[] = [];
  const unresolved: RequiredCheck[] = [];
  for (const check of contract.requiredChecks) {
    const spec = registry.get(check.commandId);
    if (!spec) {
      unresolved.push({ ...check });
      continue;
    }
    entries.push({ check: { ...check }, spec });
  }
  return {
    jobId: contract.jobId,
    contractRevision: contract.revision,
    entries,
    unresolved,
  };
}

/** Parsed structured summary of a test-runner's output. */
export interface RunnerOutputSummary {
  /** True when the output proves at least one test executed. */
  executedTests: boolean;
  /** True when the runner clearly collected/executed nothing. */
  emptyCollection: boolean;
  /** True when tests ran but every one was skipped. */
  allSkipped: boolean;
  passed: number | null;
  failed: number | null;
  skipped: number | null;
}

const EMPTY_COLLECTION_PATTERNS: readonly RegExp[] = [
  /no test files? found/i,
  /no tests? (?:ran|found|executed)/i,
  /no test files/i,
  /0 passing/i,
  /0 passed/i,
  /0 tests? (?:passed|ran|executed)/i,
  /test files?\s+no tests/i,
];

function firstNumber(pattern: RegExp, text: string): number | null {
  const match = pattern.exec(text);
  if (!match) return null;
  const value = Number.parseInt(match[1]!, 10);
  return Number.isFinite(value) ? value : null;
}

/**
 * Parse the common runner summaries (vitest / pytest / jest / mocha / go).
 * Unknown formats return all-null counts and `executedTests: false`; callers
 * must then prove success from the exit code only, never claim a test count.
 */
export function parseRunnerOutput(output: string): RunnerOutputSummary {
  const text = output ?? '';
  const passed =
    firstNumber(/Tests?\s+(\d+) passed/i, text) ??
    firstNumber(/(\d+) passed/i, text) ??
    firstNumber(/Tests:\s+(\d+) passed/i, text) ??
    firstNumber(/(\d+) passing/i, text);
  const failed =
    firstNumber(/Tests?\s+(\d+) failed/i, text) ??
    firstNumber(/(\d+) failed/i, text) ??
    firstNumber(/Tests:\s+(\d+) failed/i, text) ??
    firstNumber(/(\d+) failing/i, text);
  const skipped =
    firstNumber(/Tests?\s+(\d+) skipped/i, text) ??
    firstNumber(/(\d+) skipped/i, text) ??
    firstNumber(/(\d+) pending/i, text);

  const emptyCollection = EMPTY_COLLECTION_PATTERNS.some((pattern) => pattern.test(text));
  const numericPassed = passed ?? 0;
  const numericFailed = failed ?? 0;
  const numericSkipped = skipped ?? 0;

  const executedTests = numericPassed + numericFailed > 0;
  const allSkipped = !emptyCollection && executedTests === false && numericSkipped > 0;

  return {
    executedTests,
    emptyCollection,
    allSkipped,
    passed: passed ?? null,
    failed: failed ?? null,
    skipped: skipped ?? null,
  };
}

/**
 * Classify a controlled-command outcome into a verification status.
 *
 * `exitCode === 0` is necessary but not sufficient: empty/all-skipped runner
 * collections cannot certify a required check.
 */
export function classifyVerificationOutcome(outcome: ControlledCommandOutcome): {
  status: VerificationStatus;
  detail: string;
  reason?: 'permission_denied' | 'sandbox_unavailable' | 'execution_error';
} {
  switch (outcome.status) {
    case 'denied':
      return {
        status: 'infra_error',
        detail: `Required check was not authorized: ${outcome.error ?? 'denied'}`,
        reason: 'permission_denied',
      };
    case 'sandbox_unavailable':
      return {
        status: 'infra_error',
        detail: 'Required check requires OS isolation but no sandbox backend is available',
        reason: 'sandbox_unavailable',
      };
    case 'timed_out':
      return { status: 'timeout', detail: `Required check timed out: ${outcome.command}` };
    case 'cancelled':
      return { status: 'cancelled', detail: 'Required check was cancelled' };
    case 'spawn_error':
      return {
        status: 'infra_error',
        detail: `Required check could not start: ${outcome.error ?? outcome.command}`,
        reason: 'execution_error',
      };
    case 'completed':
    default:
      break;
  }

  const exitCode = outcome.exitCode;
  if (exitCode !== 0) {
    return {
      status: 'fail',
      detail: `Required check exited with code ${exitCode ?? 'unknown'}`,
    };
  }

  const summary = parseRunnerOutput(`${outcome.stdout}\n${outcome.stderr}`);
  if (summary.emptyCollection) {
    return {
      status: 'skipped',
      detail: 'Required check collected no tests; a required check must execute',
    };
  }
  if (summary.allSkipped) {
    return {
      status: 'skipped',
      detail: 'Required check skipped every test; a required check must execute',
    };
  }
  if (!summary.executedTests) {
    // Type-check / build style command: the clean exit is the evidence. We do
    // not invent a test count.
    return {
      status: 'pass',
      detail: 'Required check completed without a parsed test summary (counts unknown)',
    };
  }
  return {
    status: 'pass',
    detail: `Required check passed (${summary.passed ?? 0} passed, ${summary.failed ?? 0} failed)`,
  };
}

/** Result of one required check, with its bound evidence. */
export interface VerificationCheckRun {
  checkId: string;
  commandId: string;
  required: boolean;
  status: VerificationStatus;
  evidence: VerificationEvidence;
  detail: string;
  reason?: 'permission_denied' | 'sandbox_unavailable' | 'execution_error';
}

/** Execution context for one verification pass. */
export interface VerificationRunContext {
  execute: (request: ControlledCommandRequest) => Promise<ControlledCommandOutcome>;
  /** Capture the workspace digest bound into each evidence record. */
  captureDigest: () => Promise<string>;
  environmentDigest: string;
  /**
   * Evidence from an earlier verification pass. A passing record is reusable
   * only when checkId/commandId, contract revision, workspace digest and
   * environment digest all match the current pass; otherwise the check runs
   * again. This avoids re-executing unchanged checks without trusting age.
   */
  reusableEvidence?: readonly VerificationEvidence[];
  signal?: AbortSignal;
  now?: () => number;
}

/** Aggregate result of running a plan once. */
export interface VerificationRunResult {
  runs: VerificationCheckRun[];
  /** Digest observed before the pass; `null` when it could not be captured. */
  workspaceDigest: string | null;
  /** True when a cancellation interrupted the pass. */
  cancelled: boolean;
  /** True when the workspace changed while checks ran (evidence is stale). */
  workspaceChanged: boolean;
}

function evidenceFor(
  entry: VerificationPlanEntry,
  outcome: ControlledCommandOutcome,
  status: VerificationStatus,
  workspaceDigest: string,
  contractRevision: number,
  environmentDigest: string,
): VerificationEvidence {
  return {
    checkId: entry.check.id,
    operationId: outcome.operationId,
    commandId: entry.check.commandId,
    status,
    exitCode: outcome.exitCode,
    workspaceDigest,
    contractRevision,
    environmentDigest,
    sandboxed: outcome.sandboxed,
    ...(outcome.sandboxBackend ? { sandboxBackend: outcome.sandboxBackend } : {}),
    startedAt: outcome.startedAt,
    finishedAt: outcome.finishedAt,
  };
}

/**
 * Find an evidence record that certifies exactly the current check against the
 * same contract revision, workspace bytes and execution environment. A stale
 * revision/env/digest can never be reused; a non-pass/non-zero record likewise
 * cannot be promoted to a pass.
 */
function reusableEvidenceFor(
  entry: VerificationPlanEntry,
  evidence: readonly VerificationEvidence[] | undefined,
  workspaceDigest: string,
  contractRevision: number,
  environmentDigest: string,
): VerificationEvidence | undefined {
  if (!evidence) return undefined;
  let latest: VerificationEvidence | undefined;
  for (const candidate of evidence) {
    if (
      candidate.checkId === entry.check.id &&
      candidate.commandId === entry.check.commandId &&
      candidate.contractRevision === contractRevision &&
      candidate.workspaceDigest === workspaceDigest &&
      candidate.environmentDigest === environmentDigest &&
      candidate.status === 'pass' &&
      candidate.exitCode === 0 &&
      Number.isFinite(candidate.startedAt) &&
      Number.isFinite(candidate.finishedAt) &&
      candidate.finishedAt >= candidate.startedAt
    ) {
      if (latest === undefined || candidate.finishedAt >= latest.finishedAt) latest = candidate;
    }
  }
  return latest;
}

/**
 * Run every resolved check once, in contract order, stopping early on
 * cancellation. Each check binds the workspace digest observed before the
 * pass; when that digest no longer matches the delivered workspace the result
 * is reported as `unknown` and `workspaceChanged` is set.
 */
export async function runVerificationPlan(
  plan: VerificationPlan,
  context: VerificationRunContext,
): Promise<VerificationRunResult> {
  const now = context.now ?? Date.now;
  const runs: VerificationCheckRun[] = [];
  let cancelled = false;

  let workspaceDigest: string | null = null;
  try {
    workspaceDigest = await context.captureDigest();
  } catch (error) {
    logger.query.warn(
      `[verification] workspace digest unavailable: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  for (const entry of plan.entries) {
    if (context.signal?.aborted === true) {
      cancelled = true;
      break;
    }

    const reusable = workspaceDigest === null
      ? undefined
      : reusableEvidenceFor(
          entry,
          context.reusableEvidence,
          workspaceDigest,
          plan.contractRevision,
          context.environmentDigest,
        );
    if (reusable) {
      runs.push({
        checkId: entry.check.id,
        commandId: entry.check.commandId,
        required: entry.check.required,
        status: 'pass',
        detail: 'Reused a passing evidence record for the same contract/workspace/environment version',
        evidence: { ...reusable },
      });
      continue;
    }

    const outcome = await context.execute({
      commandId: entry.check.commandId,
      origin: 'verification',
      ...(context.signal ? { signal: context.signal } : {}),
      ...(entry.spec.timeoutMs !== undefined ? { timeoutMs: entry.spec.timeoutMs } : {}),
    });

    const classified = classifyVerificationOutcome(outcome);
    if (classified.status === 'cancelled') cancelled = true;
    // Bind evidence to the actually-observed digest; when the digest could not
    // be captured the evidence is explicitly incomplete rather than empty.
    const boundDigest = workspaceDigest ?? 'unknown';
    runs.push({
      checkId: entry.check.id,
      commandId: entry.check.commandId,
      required: entry.check.required,
      status: classified.status,
      detail: classified.detail,
      ...(classified.reason ? { reason: classified.reason } : {}),
      evidence: evidenceFor(
        entry,
        outcome,
        classified.status,
        boundDigest,
        plan.contractRevision,
        context.environmentDigest,
      ),
    });
    // A cancelled check ends the pass: the remaining required checks cannot be
    // certified by it, and continuing would race the cancellation.
    if (cancelled) break;
  }

  let workspaceChanged = false;
  if (workspaceDigest !== null && !cancelled) {
    try {
      const after = await context.captureDigest();
      workspaceChanged = after !== workspaceDigest;
    } catch {
      workspaceChanged = true;
    }
  }

  if (workspaceChanged) {
    // The check did not certify the delivered bytes: keep the observation but
    // demote it to `unknown` so it can never count as a pass.
    for (const run of runs) {
      if (run.status === 'pass') {
        run.status = 'unknown';
        run.detail = `${run.detail}; workspace changed during verification`;
        run.evidence = { ...run.evidence, status: 'unknown' };
      }
    }
  }

  void now;
  return { runs, workspaceDigest, cancelled, workspaceChanged };
}

/** True when any required run did not pass. */
export function firstFailingRun(result: VerificationRunResult): VerificationCheckRun | undefined {
  return result.runs.find((run) => run.required && run.status !== 'pass');
}
