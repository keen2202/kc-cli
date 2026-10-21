// Per-job runtime facts and the single JobOutcome finalizer (JT-05 / JT-06).
//
// The engine's state machine ends when the scheduling loop ends. That is *not*
// a success claim: JTR-SPEC §4.3 requires an external, versioned JobOutcome
// computed from observed facts:
//
//   baseline workspace → agent turns → required checks → delivered workspace
//
// `JobRuntime` owns the observed side of that chain for one job: the baseline
// snapshot captured before the first turn, the verification evidence produced
// by required checks, coexisting stop reasons, and the final digest of what was
// actually delivered. `finalize()` is idempotent and delegates the terminal
// status decision to the pure `computeJobOutcome` table.
//
// It never reads permission/config state and never lets a caller set `status`
// directly; only observed facts feed the decision.

import type {
  JobContract,
  JobOutcome,
  JobStopReason,
  UsageQuality,
  VerificationEvidence,
} from './protocol.js';
import { computeJobOutcome, type JobOutcomeInput } from './JobOutcome.js';
import {
  buildVerificationPlan,
  firstFailingRun,
  runVerificationPlan,
  type VerificationPlan,
  type VerificationRunResult,
} from './JobVerification.js';
import type {
  CommandRegistry,
  ControlledCommandOutcome,
  ControlledCommandRequest,
} from '../executors/controlledCommand.js';
import {
  computeWorkspaceDelta,
  digestEnvironment,
  type WorkspaceDelta,
  type WorkspaceSnapshot,
} from '../services/workspace-snapshot.js';
import { logger } from '../services/logger.js';

/** Options accepted by {@link JobRuntime.finalize}. */
export interface FinalizeOptions {
  /**
   * False when a critical record/evidence write did not complete. Defaults to
   * the runtime's own observation (baseline + final snapshot captured and
   * complete).
   */
  evidenceComplete?: boolean;
  usageQuality?: UsageQuality;
  actualCostUsd?: number | null;
  reservedCostUsd?: number;
}

/** Collaborators injected by the engine (kept explicit for testability). */
export interface JobRuntimeDeps {
  contract: JobContract;
  registry: CommandRegistry;
  /** Controlled command executor (authorization + sandbox + timeout). */
  executeCommand: (request: ControlledCommandRequest) => Promise<ControlledCommandOutcome>;
  /**
   * Capture the workspace; injected so tests can use a temp directory.
   * Reconciliation options are forwarded to `captureWorkspaceSnapshot`.
   */
  captureSnapshot: (
    options?: import('../services/workspace-snapshot.js').WorkspaceSnapshotOptions,
  ) => Promise<WorkspaceSnapshot>;
  /** Active sandbox backend name, or undefined when unsandboxed. */
  sandboxBackend?: string;
  /**
   * Workspace-relative paths the job observed writing. They are re-hashed even
   * when metadata looks unchanged (JTR-SPEC §5.4).
   */
  getObservedWritePaths?: () => readonly string[];
  /** Best-effort persistence sink (the durable ledger arrives in JT-13). */
  persistOutcome?: (outcome: JobOutcome) => Promise<void> | void;
  /**
   * JT-08: awaited before the first side-effecting operation (checkpoint +
   * budget reference). A failure marks the job's evidence as incomplete so it
   * can never be reported as clean success.
   */
  beforeSideEffect?: (facts: {
    jobId: string;
    contractRevision: number;
    workspaceDigest: string | null;
  }) => Promise<void>;
  /** Maximum verification passes before the engine stops retrying (default 2). */
  maxVerificationRetries?: number;
  /** Additional critical-write failure observed by the engine (ledger writes). */
  evidenceWriteFailure?: () => boolean;
  now?: () => number;
}

/**
 * Digest reported when the job produced no observable side effect and ran no
 * required check: nothing could have been delivered, so no content digest was
 * claimed (and none is fabricated).
 */
export const UNOBSERVED_WORKSPACE_DIGEST = 'unobserved';

/** One finalization may run only once; repeated calls return the same outcome. */
export class JobRuntime {
  private _contract: JobContract;
  private readonly deps: JobRuntimeDeps;
  private readonly reasons = new Set<JobStopReason>();
  private readonly evidence: VerificationEvidence[] = [];

  private baseline: WorkspaceSnapshot | null = null;
  private baselineError: string | null = null;
  /** True when the pre-side-effect checkpoint could not be written. */
  private checkpointFailed = false;
  private plan: VerificationPlan | null = null;
  private lastVerification: VerificationRunResult | null = null;
  private verificationAttempts = 0;
  private environmentDigest: string;
  private outcome: JobOutcome | null = null;
  private finalizing: Promise<JobOutcome> | null = null;

  constructor(deps: JobRuntimeDeps) {
    this.deps = deps;
    this._contract = deps.contract;
    this.environmentDigest = this.computeEnvironmentDigest();
  }

  /** The current host-owned contract (revision may advance via user steer). */
  get contract(): JobContract {
    return this._contract;
  }

  private computeEnvironmentDigest(): string {
    return digestEnvironment({
      platform: process.platform,
      arch: process.arch,
      nodeVersion: process.version,
      ...(this.deps.sandboxBackend ? { sandboxBackend: this.deps.sandboxBackend } : {}),
      commandIds: this.deps.registry.list().map((spec) => spec.commandId),
      approvedCommands: this.deps.registry.list().map((spec) => ({
        commandId: spec.commandId,
        command: spec.command,
        ...(spec.cwd !== undefined ? { cwd: spec.cwd } : {}),
        ...(spec.timeoutMs !== undefined ? { timeoutMs: spec.timeoutMs } : {}),
        ...(spec.env !== undefined ? { env: spec.env } : {}),
      })),
    });
  }

  /**
   * Apply a host-confirmed steer revision. Identity cannot change and a stale
   * or same revision is a no-op. Every prior verification record is cleared:
   * old evidence can never certify the new scope/acceptance revision.
   */
  reviseContract(next: JobContract): void {
    if (next.jobId !== this._contract.jobId || next.sessionId !== this._contract.sessionId) {
      throw new Error('JobRuntime contract revision must preserve job/session identity');
    }
    if (next.revision <= this._contract.revision) return;
    this._contract = next;
    this.plan = null;
    this.lastVerification = null;
    this.evidence.length = 0;
    this.verificationAttempts = 0;
    this.environmentDigest = this.computeEnvironmentDigest();
    logger.query.info(
      `[job] contract ${next.jobId} advanced to revision ${next.revision}; prior verification evidence invalidated`,
    );
  }

  /**
   * Capture the baseline once, immediately before the first operation that can
   * change the workspace (or before required checks run).
   *
   * Deferring this is deliberate: a read-only job that only uses read tools
   * must not pay a full content scan, and a job that never mutates anything has
   * nothing to reconcile. The scan still happens *before* the first write, so
   * net-change attribution stays correct.
   */
  async ensureBaseline(): Promise<void> {
    if (this.baseline !== null) return;
    try {
      this.baseline = await this.deps.captureSnapshot();
      if (this.baseline.truncated) {
        logger.query.warn(
          `[job] baseline snapshot for ${this.contract.jobId} is incomplete (${this.baseline.skipped.length} skipped)`,
        );
      }
    } catch (error) {
      this.baselineError = error instanceof Error ? error.message : String(error);
      logger.query.warn(`[job] baseline snapshot failed: ${this.baselineError}`);
    }

    // Durable checkpoint before the first side effect: whatever runs next can
    // be reconciled from this record after a crash.
    if (this.deps.beforeSideEffect) {
      try {
        await this.deps.beforeSideEffect({
          jobId: this.contract.jobId,
          contractRevision: this.contract.revision,
          workspaceDigest: this.baseline?.digest ?? null,
        });
      } catch (error) {
        this.checkpointFailed = true;
        logger.query.error(
          `[job] pre-side-effect checkpoint failed for ${this.contract.jobId}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
  }

  /** @deprecated Use {@link ensureBaseline}; kept for the explicit init call. */
  async initialize(): Promise<void> {
    // Intentionally does not capture: see ensureBaseline().
  }

  get hasBaseline(): boolean {
    return this.baseline !== null;
  }

  get baselineDigest(): string | null {
    return this.baseline?.digest ?? null;
  }

  get baselineComplete(): boolean {
    return this.baseline !== null && !this.baseline.truncated;
  }

  get environmentDigestValue(): string {
    return this.environmentDigest;
  }

  get evidenceRecords(): readonly VerificationEvidence[] {
    return this.evidence;
  }

  get verificationAttemptCount(): number {
    return this.verificationAttempts;
  }

  /** Record a coexisting terminal reason (deduplicated). */
  addReason(reason: JobStopReason): void {
    this.reasons.add(reason);
  }

  getReasons(): JobStopReason[] {
    return [...this.reasons];
  }

  /** Lazily build the plan so a missing command is reported, not thrown away. */
  getPlan(): VerificationPlan {
    if (this.plan === null) {
      this.plan = buildVerificationPlan(this.contract, this.deps.registry);
    }
    return this.plan;
  }

  get hasRequiredChecks(): boolean {
    return this.contract.requiredChecks.some((check) => check.required);
  }

  canRetryVerification(): boolean {
    const limit = this.deps.maxVerificationRetries ?? 2;
    return this.verificationAttempts <= limit;
  }

  getLastVerification(): VerificationRunResult | null {
    return this.lastVerification;
  }

  /**
   * Run the required checks once through the controlled-command boundary.
   * Returns null when the contract declares no required checks.
   */
  async runRequiredChecks(signal?: AbortSignal): Promise<VerificationRunResult | null> {
    if (!this.hasRequiredChecks) return null;
    // A check certifies the delivered version, so the baseline must exist
    // before the first check (the checks themselves may write artifacts).
    await this.ensureBaseline();
    const plan = this.getPlan();
    if (plan.unresolved.length > 0) {
      // Nothing to execute: the operator has not approved these checks. Record
      // a blocking reason instead of silently passing.
      this.addReason('needs_input');
      logger.query.warn(
        `[job] ${this.contract.jobId} has ${plan.unresolved.length} unresolved required check(s): ` +
          plan.unresolved.map((check) => `${check.id}→${check.commandId}`).join(', '),
      );
      return null;
    }

    this.verificationAttempts += 1;
    const result = await runVerificationPlan(plan, {
      execute: this.deps.executeCommand,
      captureDigest: async () => {
        const snapshot = await this.deps.captureSnapshot();
        return snapshot.digest;
      },
      environmentDigest: this.environmentDigest,
      // A retry may reuse checks that already passed against the exact same
      // revision/workspace/environment; a changed byte invalidates them.
      reusableEvidence: [...this.evidence],
      ...(signal ? { signal } : {}),
      ...(this.deps.now ? { now: this.deps.now } : {}),
    });

    this.lastVerification = result;
    for (const run of result.runs) this.evidence.push(run.evidence);
    if (result.cancelled) this.addReason('cancelled');

    return result;
  }

  /**
   * Human-readable steering message for a failed verification pass, or null
   * when every required check passed.
   */
  getVerificationFailureMessage(): string | null {
    const result = this.lastVerification;
    if (!result) return null;
    const failing = firstFailingRun(result);
    if (!failing) return null;
    const lines = [
      '## VERIFICATION FAILED',
      '',
      `Required check \`${failing.checkId}\` did not pass (status: ${failing.status}).`,
      failing.detail,
    ];
    return lines.join('\n');
  }

  /**
   * Compute (once) the only terminal outcome this job may report.
   *
   * Idempotent: a second call returns the first result, so every terminal path
   * (complete / error / cancel / budget) can call it defensively.
   */
  async finalize(stopReason: JobStopReason, options: FinalizeOptions = {}): Promise<JobOutcome> {
    if (this.outcome !== null) return this.outcome;
    if (this.finalizing !== null) return this.finalizing;

    this.finalizing = this.computeFinalOutcome(stopReason, options);
    try {
      this.outcome = await this.finalizing;
    } finally {
      this.finalizing = null;
    }
    return this.outcome;
  }

  /** The computed outcome, or null before finalization. */
  getOutcome(): JobOutcome | null {
    return this.outcome;
  }

  private async computeFinalOutcome(
    stopReason: JobStopReason,
    options: FinalizeOptions,
  ): Promise<JobOutcome> {
    this.addReason(stopReason);

    // Observation is required only when the job could have changed the
    // workspace (a baseline was captured before a mutating operation) or when
    // required checks must be bound to the delivered bytes. A read-only job
    // that never ran a mutating tool has nothing to reconcile.
    const observationRequired = this.baseline !== null || this.hasRequiredChecks;

    let finalSnapshot: WorkspaceSnapshot | null = null;
    if (observationRequired) {
      try {
        // Reconciliation base + observed writes: unchanged files keep their
        // baseline hash, observed writes are always re-hashed. Any mutating
        // tool may have arbitrary external effects (Bash), so the pass is full.
        const observed = this.deps.getObservedWritePaths?.() ?? [];
        finalSnapshot = await this.deps.captureSnapshot({
          ...(this.baseline !== null ? { previous: this.baseline } : {}),
          rehash: observed,
          full: true,
        });
      } catch (error) {
        logger.query.warn(
          `[job] final snapshot failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }

    const delta: WorkspaceDelta | null =
      this.baseline !== null && finalSnapshot !== null
        ? computeWorkspaceDelta(this.baseline, finalSnapshot)
        : null;

    const incompleteSnapshot =
      observationRequired &&
      (this.baseline === null ||
        finalSnapshot === null ||
        this.baseline.truncated ||
        finalSnapshot.truncated ||
        delta?.incomplete === true);

    if (this.deps.evidenceWriteFailure?.()) this.checkpointFailed = true;
    const evidenceComplete =
      options.evidenceComplete ?? !(incompleteSnapshot || this.checkpointFailed);
    if (!evidenceComplete) this.addReason('evidence_io_error');

    // ── Translate verification observations into coexisting reasons ─────
    const plan = this.hasRequiredChecks ? this.getPlan() : null;
    if (plan && plan.unresolved.length > 0) this.addReason('needs_input');

    const verification = this.lastVerification;
    if (verification) {
      for (const run of verification.runs) {
        if (!run.required || run.status === 'pass') continue;
        switch (run.reason) {
          case 'permission_denied':
            this.addReason('permission_denied');
            break;
          case 'sandbox_unavailable':
            this.addReason('sandbox_unavailable');
            break;
          case 'execution_error':
            this.addReason('execution_error');
            break;
          default:
            break;
        }
        if (run.status === 'fail') this.addReason('verification_failed');
        else if (run.status === 'cancelled') this.addReason('cancelled');
        else if (run.status === 'timeout' || run.status === 'infra_error' || run.status === 'unknown') {
          this.addReason('verification_missing');
        } else {
          // skipped: required tests did not execute
          this.addReason('verification_missing');
        }
      }
    } else if (this.hasRequiredChecks) {
      this.addReason('verification_missing');
    }

    // ── Contract expectation vs. delivered bytes ─────────────────────────
    // `must_change` with no net change is handled by computeJobOutcome itself
    // (unresolved + verification_missing); pre-adding that reason here would
    // downgrade it to `unverified`.
    const modifiedFiles = delta?.changed ?? [];
    if (this.contract.patchExpectation === 'must_not_change' && modifiedFiles.length > 0) {
      this.addReason('scope_violation');
    }

    const input: JobOutcomeInput = {
      contract: this.contract,
      stopReason,
      reasons: this.getReasons(),
      workspaceDigest: finalSnapshot?.digest ?? UNOBSERVED_WORKSPACE_DIGEST,
      modifiedFiles,
      verification: this.evidence,
      evidenceComplete,
      usageQuality: options.usageQuality ?? 'unknown',
      ...(options.actualCostUsd !== undefined ? { actualCostUsd: options.actualCostUsd } : {}),
      ...(options.reservedCostUsd !== undefined ? { reservedCostUsd: options.reservedCostUsd } : {}),
    };

    const outcome = computeJobOutcome(input);

    if (this.deps.persistOutcome) {
      try {
        await this.deps.persistOutcome(outcome);
      } catch (error) {
        // A failed critical write means the evidence chain is incomplete; the
        // in-memory result must say so rather than claim clean success.
        logger.query.warn(
          `[job] outcome persistence failed for ${outcome.jobId}: ${error instanceof Error ? error.message : String(error)}`,
        );
        // A failed critical write invalidates the claim that the evidence
        // chain is complete regardless of the otherwise-computed status. For a
        // success this demotes to unverified; for a failure it still preserves
        // the original safety/verification reason while exposing the I/O fault.
        return computeJobOutcome({
          ...input,
          reasons: [...(input.reasons ?? []), 'evidence_io_error'],
          evidenceComplete: false,
        });
      }
    }

    return outcome;
  }
}
