import * as path from 'node:path';
import { v4 as uuidv4 } from 'uuid';
import { inferJobIntent } from '../api/prompts/task-prompts.js';
import { getState } from '../bootstrap/state.js';
import type { JobContract, JobIntent, JobOutcome, JobStopReason, PatchExpectation } from '../core/job.js';
import { createCommandRegistry, executeControlledCommand } from '../executors/controlledCommand.js';
import type { BudgetLeaseLedger } from '../services/budget-leases.js';
import type { ExecutionEnv } from '../services/execution-env.js';
import { logger } from '../services/logger.js';
import type { SandboxManager } from '../services/sandbox.js';
import type { UsageAccounting } from '../services/usage-accounting.js';
import { captureWorkspaceSnapshot } from '../services/workspace-snapshot.js';
import { JobLedger } from '../state/job-ledger.js';
import type { AgentEvent } from '../state/types.js';
import { KCError } from '../utils/errors.js';
import { applyJobContractSuggestion, createJobContract, type JobScopeDraft } from './JobContract.js';
import { JobRuntime, type JobRuntimeDeps } from './JobRuntime.js';
import type { QueryEngineConfig } from './protocol.js';

interface JobLifecycleDeps {
  config: Pick<QueryEngineConfig,
    | 'jobMode' | 'jobChecks' | 'jobContractSuggestion' | 'jobCommands'
    | 'requireSandboxForVerification' | 'sandboxFailIfNoSandbox'
    | 'jobLedgerRootDir' | 'eagerJobLedger' | 'patchGuarantee'
  >;
  getExecutionEnv(): ExecutionEnv;
  getSandboxManager(): SandboxManager | undefined;
  getWrittenPaths(): Iterable<string>;
  usageAccounting: UsageAccounting;
  budgetLedger: BudgetLeaseLedger | null;
}

/** Coordinates per-submit authorization, evidence and publication of the terminal outcome. */
export class JobLifecycle {
  private activeJob: JobContract | null = null;
  private runtime: JobRuntime | null = null;
  private outcomeEmitted = false;
  terminalStopReason: JobStopReason | null = null;

  constructor(private readonly deps: JobLifecycleDeps) {}

  get contract(): JobContract | null {
    return this.activeJob;
  }

  reset(): void {
    this.activeJob = null;
    this.runtime = null;
    this.terminalStopReason = null;
    this.outcomeEmitted = false;
  }

  async start(userMessage: string): Promise<void> {
    const contract = this.createActiveJob(userMessage);
    await this.initializeJobRuntime(contract);
  }

  get needsFinalization(): boolean {
    return this.runtime?.getOutcome() === null || !this.outcomeEmitted;
  }

  get needsBaseline(): boolean {
    return this.runtime !== null && !this.runtime.hasBaseline;
  }

  async ensureBaseline(): Promise<void> {
    await this.runtime?.ensureBaseline();
  }

  /**
   * Build the host-owned contract for one submit. Identity and source are
   * assigned here (never read from user/model text); the inferred intent is
   * only a candidate and can be tightened by `--job-mode` / `--job-contract`.
   */
  private createActiveJob(userMessage: string): JobContract {
    const inference = inferJobIntent(userMessage);

    let intent: JobIntent = inference.intent;
    let patchExpectation: PatchExpectation = inference.patchExpectation;

    // An explicit "do not modify" instruction always wins; --job-mode can
    // otherwise pin the operator's intent. A read-only mode can never widen a
    // conflicting inferred intent.
    if (!inference.explicitReadOnly && this.deps.config.jobMode) {
      intent = this.deps.config.jobMode;
      if (intent === 'modify') {
        patchExpectation = inference.intent === 'modify'
          ? inference.patchExpectation
          : 'must_change';
      } else {
        patchExpectation = 'must_not_change';
      }
    }

    const baseDraft: JobScopeDraft = {
      intent,
      patchExpectation,
      writablePaths: [],
      requiredChecks: [...(this.deps.config.jobChecks ?? [])],
    };
    const scope = this.deps.config.jobContractSuggestion
      ? applyJobContractSuggestion(baseDraft, this.deps.config.jobContractSuggestion)
      : baseDraft;

    const rawSessionId = getState().sessionId || 'session';
    const sessionId = this.safeJobId(rawSessionId);
    const jobId = `job-${uuidv4()}`;
    const source = scope.intent === 'modify' ? 'explicit' : 'inferred_restricted';

    const contract = createJobContract(
      {
        intent: scope.intent,
        patchExpectation: scope.patchExpectation,
        workspaceRoot: path.resolve(getState().cwd),
        // Preserve the session baseline label used in existing ledger records.
        // The host-generated jobId identifies each individual submission.
        baselineId: `baseline-${sessionId}-0`,
        writablePaths: scope.writablePaths,
        requiredChecks: scope.requiredChecks,
      },
      {
        identity: { jobId, sessionId },
        source,
        // Acceptance commands require a separate operator approval; only the
        // registry supplied by the operator (JT-05) can satisfy a commandId.
        approvedCommandIds: new Set(
          (this.deps.config.jobCommands ?? []).map((spec) => spec.commandId),
        ),
      },
    );

    this.activeJob = contract;
    logger.query.info(
      `[QueryEngine] Job contract ${contract.jobId} rev ${contract.revision}: ` +
        `intent=${contract.intent} patchExpectation=${contract.patchExpectation} source=${contract.source}`,
    );
    return contract;
  }

  /** Keep ids within the safe regex used by JobContract. */
  private safeJobId(value: string): string {
    const cleaned = value.replace(/[^A-Za-z0-9._-]/g, '-').slice(0, 120);
    return /^[A-Za-z0-9]/.test(cleaned) ? cleaned : `s-${cleaned || 'session'}`;
  }

  private async initializeJobRuntime(contract: JobContract): Promise<void> {
    const commands = this.deps.config.jobCommands ?? [];
    let registry: ReturnType<typeof createCommandRegistry>;
    try {
      registry = createCommandRegistry(commands, { workspaceRoot: contract.workspaceRoot });
    } catch (error) {
      // Invalid operator configuration cannot become an allow: required checks
      // will stay unresolved and block the job.
      logger.query.error(
        `[QueryEngine] Approved-command registry rejected: ${error instanceof Error ? error.message : String(error)}`,
      );
      registry = createCommandRegistry([], { workspaceRoot: contract.workspaceRoot });
    }

    const sandbox = this.deps.getSandboxManager();
    const sandboxBackend = sandbox?.isAvailable() ? sandbox.getBackendName() : undefined;
    const env = this.deps.getExecutionEnv();
    const requireSandbox =
      this.deps.config.requireSandboxForVerification ??
      this.deps.config.sandboxFailIfNoSandbox ??
      false;

    const ledgerHooks = await this.createLedgerHooks(contract);
    const runtime = new JobRuntime({
      contract,
      registry,
      sandboxBackend,
      executeCommand: (request) =>
        executeControlledCommand({
          request,
          registry,
          shell: env.shell,
          sandbox,
          requireSandbox,
        }),
      captureSnapshot: (options) =>
        captureWorkspaceSnapshot(contract.workspaceRoot, options),
      getObservedWritePaths: () => this.observedWritePaths(contract.workspaceRoot),
      maxVerificationRetries: this.deps.config.patchGuarantee?.maxVerificationRetries ?? 2,
      ...ledgerHooks,
    });

    await runtime.initialize();
    this.runtime = runtime;
  }

  private async createLedgerHooks(
    contract: JobContract,
  ): Promise<Pick<JobRuntimeDeps, 'beforeSideEffect' | 'persistOutcome'>> {
    if (this.deps.config.jobLedgerRootDir === null) return {};

    // The CLI opens its ledger at submit so recovery can see interrupted jobs.
    // Other callers defer the first disk write until a checkpoint or outcome.
    let ledger: JobLedger | null = null;
    let ledgerOpened = false;
    const configuredRoot = this.deps.config.jobLedgerRootDir ?? process.env.KC_JOB_LEDGER_DIR;
    try {
      ledger = new JobLedger({
        workspaceRoot: contract.workspaceRoot,
        ...(configuredRoot ? { rootDir: configuredRoot } : {}),
      });
      // JT-09: the CLI opens the job header eagerly so a SIGKILL before the
      // first side effect is still discoverable by recovery. Failures stay
      // lazy and are demoted at finalization if they persist.
      if (this.deps.config.eagerJobLedger) {
        await ledger.open(contract);
        ledgerOpened = true;
      }
    } catch (error) {
      logger.query.error(
        `[QueryEngine] Job ledger unavailable: ${error instanceof Error ? error.message : String(error)}`,
      );
      ledger = null;
    }

    const ensureLedgerOpen = async (): Promise<JobLedger> => {
      if (!ledger) throw new Error('Job ledger unavailable');
      if (!ledgerOpened) {
        await ledger.open(contract);
        ledgerOpened = true;
      }
      return ledger;
    };

    return {
      beforeSideEffect: async (facts) => {
        const open = await ensureLedgerOpen();
        const loaded = await open.read(facts.jobId);
        await open.recordCheckpoint(facts.jobId, {
          schemaVersion: 1,
          jobId: facts.jobId,
          seq: loaded.lastSeq + 1,
          createdAt: Date.now(),
          contract,
          workspaceDigest: facts.workspaceDigest ?? 'unknown',
          pendingOperationIds: [],
          // JT-09: carry still-outstanding dollar reservations so recovery
          // can report them instead of silently freeing the budget.
          budgetReservationIds: (this.deps.budgetLedger?.serialize().reservations ?? [])
            .filter((reservation) => !reservation.settled)
            .map((reservation) => reservation.requestId),
        });
      },
      persistOutcome: async (outcome) => {
        const open = await ensureLedgerOpen();
        await open.recordOutcome(outcome.jobId, outcome);
      },
    };
  }

  /**
   * Workspace-relative paths this job is known to have written. They are
   * re-hashed unconditionally during reconciliation; anything a shell command
   * touched is covered by the full pass instead.
   */
  private observedWritePaths(root: string): string[] {
    const candidates = new Set(this.deps.getWrittenPaths());
    const relative: string[] = [];
    for (const candidate of candidates) {
      const rel = path.relative(root, path.resolve(root, candidate));
      if (rel.startsWith('..') || path.isAbsolute(rel)) continue;
      relative.push(rel.split(path.sep).join('/'));
    }
    return relative;
  }

  /** Return a steering message when a failed check still has a retry available. */
  async verificationRetryMessage(signal: AbortSignal): Promise<string | null> {
    const runtime = this.runtime;
    if (!runtime || !runtime.hasRequiredChecks) return null;

    const maxRetries = this.deps.config.patchGuarantee?.maxVerificationRetries ?? 2;
    if (runtime.verificationAttemptCount >= maxRetries) return null;

    const result = await runtime.runRequiredChecks(signal);
    if (!result) return null; // unresolved plan → blocked via needs_input

    const failureMessage = runtime.getVerificationFailureMessage();
    if (!failureMessage) return null;

    const attempt = runtime.verificationAttemptCount;
    const canRetry = attempt < maxRetries && !result.cancelled;
    if (!canRetry) {
      logger.query.warn(
        `[QueryEngine] Required checks still failing after ${attempt} attempt(s) — completing unverified`,
      );
      return null;
    }

    logger.query.warn(`[QueryEngine] Required check failed — retry ${attempt}/${maxRetries}`);
    return `${failureMessage}\n\nAttempt ${attempt}/${maxRetries}. Fix the failure, then exit again.`;
  }

  stopReasonForError(error: unknown, aborted: boolean): JobStopReason {
    if (aborted) return 'cancelled';
    if (error instanceof KCError) {
      switch (error.code) {
        case 'budget_exceeded':
          return 'budget_exceeded';
        case 'api_rate_limit':
        case 'api_auth_failed':
        case 'api_bad_request':
        case 'api_server_error':
        case 'api_timeout':
          return 'provider_error';
        case 'sandbox_unavailable':
        case 'sandbox_denied':
          return 'sandbox_unavailable';
        case 'tool_permission_denied':
          return 'permission_denied';
        case 'tool_timeout':
        case 'tool_not_found':
        case 'tool_execution_failed':
          return 'execution_error';
        default:
          return 'execution_error';
      }
    }
    return 'execution_error';
  }

  /**
   * Compute the terminal outcome once (idempotent in JobRuntime) using the
   * session's normalized usage facts. Never throws: a missing outcome event is
   * better than a crash during teardown, and the error path logs it.
   */
  async finalize(stopReason: JobStopReason): Promise<JobOutcome | null> {
    const runtime = this.runtime;
    if (!runtime) return null;
    const totals = this.deps.usageAccounting.getTotals();
    try {
      const outcome = await runtime.finalize(stopReason, {
        usageQuality: totals.quality,
        actualCostUsd: totals.actualCostUsd,
        reservedCostUsd: this.deps.budgetLedger?.snapshot().reservedUsd ?? 0,
      });
      logger.query.info(
        `[QueryEngine] Job ${outcome.jobId} → ${outcome.status} (${outcome.stopReason}); ` +
          `assurance=${outcome.assurance} modified=${outcome.modifiedFiles.length}`,
      );
      return outcome;
    } catch (error) {
      logger.query.error(
        `[QueryEngine] Job finalization failed: ${error instanceof Error ? error.message : String(error)}`,
      );
      return null;
    }
  }

  /** Emit the versioned outcome at most once per job. */
  *emitOutcome(outcome: JobOutcome | null): Generator<AgentEvent> {
    if (!outcome || this.outcomeEmitted) return;
    this.outcomeEmitted = true;
    yield { type: 'agent:job_outcome', outcome, timestamp: Date.now() };
  }
}
