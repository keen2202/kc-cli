import * as path from 'node:path';
import { v4 as uuidv4 } from 'uuid';
import { inferJobIntent } from '../api/prompts/task-prompts.js';
import type { JobContract, JobIntent, JobOutcome, JobStopReason, PatchExpectation } from '../core/job.js';
import { createCommandRegistry } from '../executors/controlledCommand.js';
import type { ExecutionEnv } from '../services/execution-env.js';
import { logger } from '../services/infra/index.js';
import type { SandboxManager } from '../services/sandbox/index.js';
import { captureWorkspaceSnapshot } from '../services/workspace-snapshot.js';
import type { AgentEvent, CheckpointRecord } from '../state/protocol.js';
import { KCError } from '../utils/errors.js';
import { getHeadCommit, getModifiedFiles, getStagedFiles, isInsideGitRepo } from '../utils/git.js';
import type { UsageAccounting } from '../services/budget/index.js';
import type { JobBudgetGovernor } from './JobBudgetGovernor.js';
import {
  applyJobContractSuggestion,
  createJobContract,
  reviseJobContract,
  type JobContractRevision,
  type JobScopeDraft,
} from './JobContract.js';
import { createJobExecutionLedger } from './JobExecutionLedger.js';
import { JobRuntime } from './JobRuntime.js';
import type { QueryEngineConfig } from './protocol.js';

interface JobLifecycleDeps {
  config: Pick<QueryEngineConfig,
    | 'jobMode' | 'jobChecks' | 'jobContractSuggestion' | 'jobCommands'
    | 'requireSandboxForVerification' | 'sandboxFailIfNoSandbox'
    | 'jobLedgerRootDir' | 'eagerJobLedger' | 'patchGuarantee' | 'permissionRules'
  >;
  getExecutionEnv(): ExecutionEnv;
  getSandboxManager(): SandboxManager | undefined;
  getWrittenPaths(): Iterable<string>;
  usageAccounting: UsageAccounting;
  budget: JobBudgetGovernor;
}

interface JobStartContext {
  cwd: string;
  sessionId: string;
}

/** Coordinates per-submit authorization, evidence and publication of the terminal outcome. */
export class JobLifecycle {
  private activeJob: JobContract | null = null;
  private lastJobId: string | null = null;
  private gitBaseline: CheckpointRecord['gitBaseline'] | null;
  private runtime: JobRuntime | null = null;
  private outcomeEmitted = false;
  terminalStopReason: JobStopReason | null = null;

  constructor(private readonly deps: JobLifecycleDeps) {}

  get contract(): JobContract | null {
    return this.activeJob;
  }

  get deliveryBaseline(): CheckpointRecord['gitBaseline'] {
    return this.gitBaseline ?? undefined;
  }

  reset(clearLineage = false): void {
    this.activeJob = null;
    if (clearLineage) this.lastJobId = null;
    this.gitBaseline = undefined;
    this.runtime = null;
    this.terminalStopReason = null;
    this.outcomeEmitted = false;
  }

  async start(userMessage: string, context: JobStartContext): Promise<JobContract> {
    const contract = this.createActiveJob(userMessage, context);
    await this.ensureGitBaseline();
    await this.initializeJobRuntime(contract);
    return this.activeJob ?? contract;
  }

  /** Only user steering can revise the active contract. */
  reviseForUserSteer(message: string): JobContract | null {
    const current = this.activeJob;
    if (!current) return null;

    const inference = inferJobIntent(message);
    if (inference.ambiguous) return null;

    const { jobMode, jobContractSuggestion, jobCommands } = this.deps.config;
    const pinnedReadOnly = jobMode === 'inspect' || jobMode === 'validate' ||
      jobContractSuggestion?.intent === 'inspect' || jobContractSuggestion?.intent === 'validate' ||
      jobContractSuggestion?.patchExpectation === 'must_not_change';

    let changes: JobContractRevision;
    if (inference.explicitReadOnly) {
      changes = { intent: 'inspect', patchExpectation: 'must_not_change', writablePaths: [] };
    } else if (!pinnedReadOnly && inference.intent === 'modify') {
      changes = { intent: 'modify', patchExpectation: inference.patchExpectation };
    } else if (!pinnedReadOnly && inference.intent === 'validate') {
      changes = { intent: 'validate', patchExpectation: 'must_not_change', writablePaths: [] };
    } else {
      return null;
    }

    try {
      const next = reviseJobContract(current, changes, {
        approvedCommandIds: new Set((jobCommands ?? []).map((spec) => spec.commandId)),
        allowSourcePromotion: true,
      });
      if (next === current) return null;
      this.runtime?.reviseContract(next);
      this.activeJob = next;
      logger.query.info(
        `[QueryEngine] User steer advanced job ${next.jobId} to contract revision ${next.revision}: ` +
          `intent=${next.intent} patchExpectation=${next.patchExpectation} source=${next.source}`,
      );
      return next;
    } catch (error) {
      logger.query.warn(
        `[QueryEngine] Steer contract revision rejected; keeping revision ${current.revision}: ` +
          `${error instanceof Error ? error.message : String(error)}`,
      );
      return null;
    }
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

  /** Assign host-owned identity and apply operator scope restrictions. */
  private createActiveJob(userMessage: string, context: JobStartContext): JobContract {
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

    const sessionId = this.safeJobId(context.sessionId || 'session');
    const jobId = `job-${uuidv4()}`;
    const source = scope.intent === 'modify' ? 'explicit' : 'inferred_restricted';

    const contract = createJobContract(
      {
        intent: scope.intent,
        patchExpectation: scope.patchExpectation,
        workspaceRoot: path.resolve(context.cwd),
        // Preserve the session baseline label used in existing ledger records.
        // The host-generated jobId identifies each individual submission.
        baselineId: `baseline-${sessionId}-0`,
        writablePaths: scope.writablePaths,
        requiredChecks: scope.requiredChecks,
      },
      {
        identity: { jobId, sessionId, ...(this.lastJobId ? { parentJobId: this.lastJobId } : {}) },
        source,
        // Acceptance commands require a separate operator approval; only the
        // registry supplied by the operator (JT-05) can satisfy a commandId.
        approvedCommandIds: new Set(
          (this.deps.config.jobCommands ?? []).map((spec) => spec.commandId),
        ),
      },
    );

    this.activeJob = contract;
    this.lastJobId = contract.jobId;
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

  /** Capture staging ownership before a newly modifying job can write. */
  async ensureGitBaseline(): Promise<void> {
    const contract = this.activeJob;
    if (!contract || contract.patchExpectation === 'must_not_change' || this.gitBaseline !== undefined) return;
    this.gitBaseline = null;
    try {
      if (!(await isInsideGitRepo(contract.workspaceRoot))) return;
      const [head, stagedFiles, dirtyFiles] = await Promise.all([
        getHeadCommit(contract.workspaceRoot),
        getStagedFiles(contract.workspaceRoot),
        getModifiedFiles(contract.workspaceRoot),
      ]);
      this.gitBaseline = { head, stagedFiles, dirtyFiles };
      if (stagedFiles.length > 0) {
        logger.query.warn(
          `[QueryEngine] Job ${contract.jobId} starts with ${stagedFiles.length} user-staged path(s); ` +
            'agent commits are blocked to avoid mixing ownership',
        );
      }
    } catch (error) {
      logger.query.warn(
        `[QueryEngine] Git baseline capture failed for ${contract.jobId}: ` +
          `${error instanceof Error ? error.message : String(error)}`,
      );
    }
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

    const { executeVerification, ...ledgerHooks } = await createJobExecutionLedger(contract, {
      rootDir: this.deps.config.jobLedgerRootDir,
      eager: this.deps.config.eagerJobLedger,
      budgetLedger: this.deps.budget.ledger,
      getContract: () => this.activeJob ?? contract,
      getGitBaseline: () => this.deliveryBaseline,
    });
    const rules = this.deps.config.permissionRules;
    const runtime = new JobRuntime({
      contract,
      registry,
      sandboxBackend,
      executeCommand: (request) =>
        executeVerification({
          request,
          registry,
          shell: env.shell,
          sandbox,
          requireSandbox,
          ...(rules ? { permissionConfig: {
            alwaysDenyRules: rules.deny ?? [],
            alwaysAskRules: rules.ask ?? [],
            alwaysAllowRules: rules.allow ?? [],
          } } : {}),
          // The approved registry confirms bare default asks, never escalated asks.
          allowAsk: (authorization) => authorization.decisionReasonType === undefined,
        }),
      captureSnapshot: (options) =>
        captureWorkspaceSnapshot(contract.workspaceRoot, options),
      getObservedWritePaths: () => this.observedWritePaths(contract.workspaceRoot),
      maxVerificationRetries: this.deps.config.patchGuarantee?.maxVerificationRetries ?? 2,
      ...ledgerHooks,
    });

    if (this.activeJob) runtime.reviseContract(this.activeJob);
    this.runtime = runtime;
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
    this.deps.budget.closeActiveRequest();
    const totals = this.deps.usageAccounting.getTotals();
    try {
      const outcome = await runtime.finalize(stopReason, {
        usageQuality: totals.quality,
        actualCostUsd: totals.actualCostUsd,
        reservedCostUsd: this.deps.budget.ledger?.snapshot().reservedUsd ?? 0,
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
