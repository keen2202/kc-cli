import { logger } from '../services/logger.js';
import * as path from 'node:path';
// Query Engine - Refactored with state machine pattern
// Inspired by OpenHarness's query loop architecture
// Sub-modules (State, Compaction, Memory, Error, Planning, Importance,
// RuntimeControl, Decision, TurnControl, Streaming, Execution) handle
// specific phases to keep QueryEngine as a facade.

import type {
  ChatMessage,
  StreamEvent,
  AssistantMessage,
  QueryEngineConfig,
  JobContract,
  JobIntent,
  JobOutcome,
  JobStopReason,
  PatchExpectation,
} from '../query/protocol.js';
import type { SessionSnapshot } from '../memory/protocol.js';
import type { ToolDefinition, ToolUseContext } from '../tools/protocol.js';
import { AgentStateMachine } from '../state/machine.js';
import { ObservableStateStore, createInitialState } from '../state/store.js';
import { ToolExecutor } from '../executors/toolExecutor.js';
import { FileOperationJournal } from '../state/file-operation-journal.js';
import type { AgentEvent } from '../state/types.js';
import { buildPermissionContext } from '../permissions/engine.js';
import { getState } from '../bootstrap/state.js';
import { executePostTurnHooks } from '../hooks/postTurnHooks.js';
import { createAPIClient } from '../api/index.js';
import type { BaseApiClient, LLMRequestConfig, TokenUsage } from '../api/index.js';
import { UserProfileService } from '../services/userProfile.js';
import { getSystemPromptAdaptation } from '../services/behavioralAdapter.js';
import { PromptCacheMetrics } from '../services/promptCacheMetrics.js';
import { CachePrefixService, buildCacheStrategy } from '../services/cachePrefix.js';
import { estimateTaskComplexity, inferJobIntent, isConversationalMessage, planningCompletionMessage } from '../api/prompts/task-prompts.js';
import {
  applyJobContractSuggestion,
  createJobContract,
  reviseJobContract,
  type JobScopeDraft,
} from './JobContract.js';
import { JobRuntime } from './JobRuntime.js';
import {
  createCommandRegistry,
  executeControlledCommand,
  type ControlledCommandOutcome,
} from '../executors/controlledCommand.js';
import { captureWorkspaceSnapshot } from '../services/workspace-snapshot.js';
import { JobLedger } from '../state/job-ledger.js';
import { KCError } from '../utils/errors.js';
import { validateApiKey } from '../utils/api-key.js';
import { BudgetEnforcer, DEFAULT_BUDGET_CONFIG, type BudgetConfig } from '../services/budget.js';
import {
  UsageAccounting,
  computeCostUsd,
  resolvePriceProfile,
  type PriceProfile,
  type UsageRecord,
  type UsageSource,
} from '../services/usage-accounting.js';
import { BudgetLeaseLedger } from '../services/budget-leases.js';
import { FileBudgetLeaseLedger } from '../services/budget-ledger-file.js';
import { queryOperationAudit } from '../services/operation-audit-log.js';
import { getHeadCommit, getModifiedFiles, getStagedFiles, isInsideGitRepo } from '../utils/git.js';
import {
  buildAcceptanceReport,
  writeAcceptanceReport,
  skippedGate,
} from './completion-report.js';

// Sub-modules
import { ConversationState } from './QueryEngineState.js';
import { CompactionHandler } from './QueryEngineCompaction.js';
import { forceTruncate, estimateTokensAfterCompaction } from '../services/compaction/functional.js';
import { isContextOverflowError } from '../services/error-classifier.js';
import { MemoryHandler } from './QueryEngineMemory.js';
import { ErrorHandler } from './QueryEngineError.js';
import { DecisionGates } from './QueryEngineDecision.js';
import { afterStreamingTurn, type ProgressTracker } from './QueryEngineTurnControl.js';
import { executeToolCalls } from './QueryEngineExecution.js';
import { streamLLMTurn, buildApiMessages } from './QueryEngineStreaming.js';
import { textDeltaEvent } from './QueryEngineEvents.js';

import { PlanningPhaseHandler, planningToolBlockMessage } from './QueryEnginePlanning.js';

import { v4 as uuidv4 } from 'uuid';

import { FileContentCache } from '../services/cache/FileContentCache.js';
import { ImportanceTagger } from './QueryEngineImportance.js';
import { RuntimeControlHandler } from './QueryEngineRuntimeControl.js';
import { computeSurfaceRuntime, buildConditionalInjection, CONDITIONAL_SURFACES } from '../api/prompts/instruction-surfaces.js';
import type { ExperimentRuntime } from '../experiments/protocol.js';

// QueryEngineConfig moved to protocol.ts (4e); re-exported for API stability.
export type { QueryEngineConfig } from './protocol.js';

/**
 * T24 phase 1: optional dependency-injection surface for QueryEngine.
 * Every collaborator previously hard-instantiated (`new X(...)`) can be
 * substituted by tests; each parameter defaults to exactly the instantiation
 * the constructor performed before this change, so the no-deps construction
 * path is behavior-identical.
 */
export interface QueryEngineDeps {
  stateStore: ObservableStateStore;
  stateMachine: AgentStateMachine;
  conversation: ConversationState;
  compaction: CompactionHandler;
  memory: MemoryHandler;
  errorHandler: ErrorHandler;
  toolExecutor: ToolExecutor;
  /**
   * T23: live lookup for tools registered after the executor was constructed
   * (background MCP connections). Wired by Bootstrap to the shared registry.
   */
  dynamicToolSource?: import('../executors/toolExecutor.js').DynamicToolSource;
  userProfile: UserProfileService;
  budgetEnforcer: BudgetEnforcer;
  cacheMetrics: PromptCacheMetrics;
  cachePrefix: CachePrefixService;
  fileContentCache: FileContentCache;
  importanceTagger: ImportanceTagger;
  fileJournal: FileOperationJournal;
  decision: DecisionGates;
  planningHandler: PlanningPhaseHandler;
  runtimeControl: RuntimeControlHandler;
  /** JT-11: per-engine usage ledger (injectable for tests). */
  usageAccounting?: UsageAccounting;
  /**
   * JT-12: shared budget reservation ledger. `undefined` lets the engine create
   * its own (when a budget + price profile exist); `null` explicitly disables
   * strict-dollar reservations. A sub-agent receives the parent's instance so
   * one job cannot double-spend its budget.
   */
  budgetLeaseLedger?: BudgetLeaseLedger | null;
  /** JT-12: resolved price profile for the shared ledger (sub-agents). */
  leasePriceProfile?: PriceProfile | null;
  /**
   * JT-05: execution environment used for required-check commands. Defaults to
   * the tool executor's env; tests (and future sandboxed runners) can inject a
   * different Shell without changing the verification boundary.
   */
  jobExecutionEnv?: import('../services/execution-env.js').ExecutionEnv;
  /**
   * T9: offline experiment runtime (catalog overlay). Optional — when omitted,
   * conditional prompt surfaces use the code baseline (byte-identical to
   * pre-T9 behavior).
   */
  experimentRuntime?: ExperimentRuntime;
}

/**
 * Query Engine with explicit state machine pattern.
 * Manages the full query lifecycle through distinct phases:
 * idle → compacting → streaming → deciding → executing → (loop or complete)
 *
 * Sub-modules handle specific concerns:
 * - ConversationState: message storage, token caching, trimming
 * - CompactionHandler: auto-compaction with micro/full/force strategies
 * - MemoryHandler: memory integration for context loading
 * - ErrorHandler: circuit breaker, retry, error classification
 */
export class QueryEngine {
  // State management
  private stateStore: ObservableStateStore;
  private stateMachine: AgentStateMachine;

  // LLM API Client
  private apiClient: BaseApiClient;

  // Sub-modules (dependency injection points)
  private conversation: ConversationState;
  private compaction: CompactionHandler;
  private memory: MemoryHandler;
  private errorHandler: ErrorHandler;

  // Services
  private toolExecutor: ToolExecutor;
  private userProfile: UserProfileService;
  private config: QueryEngineConfig;
  /** JT-05: injected verification shell (null → the tool executor's env). */
  private jobExecutionEnvOverride?: import('../services/execution-env.js').ExecutionEnv;
  private abortController: AbortController;

  // Cache metrics tracking (T24 phase 1: injectable, defaults preserved)
  private cacheMetrics: PromptCacheMetrics;

  // Cache prefix service for byte-stable prompt prefixes
  private cachePrefix: CachePrefixService;

  /** Cached buildApiMessages output, keyed by conversation version. */
  private apiMessagesCache: { version: number; messages: ChatMessage[] } | null = null;

  // Dual-queue steering system
  private steerQueue: ChatMessage[] = [];
  private followUpQueue: ChatMessage[] = [];
  private steeringEnabled = true;

  // File modification tracking (for incremental memory and patch guarantee)
  private modifiedFiles: Set<string> = new Set();
  // Progress signals for turn auto-extension (file edits vs. tool activity);
  // mutated by the execution / turn-control sub-modules via this shared tracker.
  private progress: ProgressTracker = { lastModifiedTurn: 0, lastProgressTurn: 0 };
  // T3 (H3): session-scoped undo journal, consumed by the FileRestore tool.
  // (T24 phase 1: injectable, defaults preserved)
  private fileJournal: FileOperationJournal;

  // Area 3: Context efficiency components
  private fileContentCache: FileContentCache;
  private importanceTagger: ImportanceTagger;
  private readHistory = new Map<string, number>();
  private editHistory = new Map<string, number>();

  // Area 1: Planning phase handler
  private planningHandler: PlanningPhaseHandler;

  // Area 2: Patch Guarantee — exit gates (zero-patch / verification /
  // type-check retry budgets + T7/M2 gate reports) live in the DecisionGates
  // sub-module (QueryEngineDecision.ts).
  // (T24 phase 1: injectable, defaults preserved)
  private decision: DecisionGates;

  // Conversational-query exemption: greetings/small talk skip the SWE-bench
  // machinery (phase steers, anti-abandonment, patch guarantee) so a plain
  // answer with zero tool calls completes normally. Set per submitMessage().
  private activeQueryConversational = false;

  // JT-02: host-owned contract for the current submit (one job per submit).
  // The contract carries intent/patchExpectation/scope; it never grants
  // permissions by itself.
  private activeJob: JobContract | null = null;

  /** Previous submit's job id; subsequent submits retain it as parentJobId. */
  private lastJobId: string | null = null;
  /** JT-04: VCS baseline captured before the first modifying operation. */
  private jobGitBaseline: {
    head: string | null;
    stagedFiles: string[];
    dirtyFiles: string[];
  } | null = null;

  /**
   * JT-05/JT-06: observed facts for the active job (baseline snapshot, required
   * checks, evidence) plus the single outcome finalizer.
   */
  private jobRuntime: JobRuntime | null = null;

  /**
   * A terminal transition that is not an exception (turn limit, budget stop).
   * The finalizer reads it instead of guessing from the state machine.
   */
  private terminalStopReason: JobStopReason | null = null;

  /** Guards exactly one `agent:job_outcome` emission per job. */
  private jobOutcomeEmitted = false;

  /** JT-08: durable per-job ledger (null when disabled or unavailable). */
  private jobLedger: JobLedger | null = null;

  /**
   * JT-12: reservation ledger for hard-dollar enforcement. Present only when a
   * budget and a versioned price profile exist; `null` means the run cannot
   * promise strict dollar bounds.
   */
  private budgetLeases: BudgetLeaseLedger | null = null;
  private leasePriceProfile: PriceProfile | null = null;
  /** Request currently reserved but not yet settled (stream path only). */
  private activeLeaseRequestId: string | null = null;
  private jobSequence = 0;

  // T3: Budget enforcement
  private budgetEnforcer: BudgetEnforcer;

  // JT-11: normalized usage accounting (one record per provider observation).
  private usageAccounting: UsageAccounting;

  // harness-evolution T2 (H2): cross-turn runtime control policy handler
  private runtimeControl: RuntimeControlHandler;

  // T9: locked experiment assignments (session-scoped; never re-reads catalog)
  private experimentRuntime: ExperimentRuntime | null;

  constructor(config: QueryEngineConfig, tools: ToolDefinition[], deps?: Partial<QueryEngineDeps>) {
    const d = deps ?? {};
    this.config = config;
    this.jobExecutionEnvOverride = d.jobExecutionEnv;
    this.abortController = new AbortController();

    // T24 phase 1: these three were field initializers before; hoisted here
    // verbatim (same defaults, nothing reads them earlier in construction).
    this.cacheMetrics = d.cacheMetrics ?? new PromptCacheMetrics();
    this.fileJournal = d.fileJournal ?? new FileOperationJournal();
    this.decision = d.decision ?? new DecisionGates();

    // Initialize API client
    this.apiClient = createAPIClient({
      provider: config.provider,
      apiKey: config.apiKey || process.env.KC_API_KEY || '',
      baseUrl: config.apiBaseUrl,
      model: config.model,
    });

    // Initialize budget enforcer. Hoisted above the sub-modules so the
    // memory LLM-extraction tier can share this same enforcer (GR6).
    this.budgetEnforcer = d.budgetEnforcer ?? new BudgetEnforcer({
      sessionTokenLimit: config.maxBudgetUsd
        ? Math.ceil(config.maxBudgetUsd / 0.00001) // rough token-per-dollar estimate
        : DEFAULT_BUDGET_CONFIG.sessionTokenLimit,
      costLimitUsd: config.maxBudgetUsd ?? null,
    });

    // JT-11: usage ledger is independent of the budget guard; a missing usage
    // observation stays `unknown` instead of being folded into zero.
    this.usageAccounting = d.usageAccounting ?? new UsageAccounting({
      priceProfiles: config.usagePriceProfiles ?? [],
      ...(d.leasePriceProfile !== undefined ? { profileOverride: d.leasePriceProfile } : {}),
    });

    // JT-12: a hard dollar promise needs both a limit and versioned prices.
    // Without a profile the engine keeps the estimate-based guard only. A
    // sub-agent receives the parent's ledger/profile through deps so spend is
    // shared rather than duplicated.
    const injectedLedger = d.budgetLeaseLedger;
    this.leasePriceProfile =
      d.leasePriceProfile !== undefined
        ? d.leasePriceProfile
        : config.usagePriceProfiles?.length
          ? resolvePriceProfile(config.usagePriceProfiles, config.provider, config.model) ?? null
          : null;
    if (injectedLedger !== undefined) {
      this.budgetLeases = injectedLedger;
    } else if (config.maxBudgetUsd !== null && this.leasePriceProfile) {
      try {
        const sharedPath = config.budgetLedgerPath ?? process.env.KC_BUDGET_LEDGER_FILE;
        this.budgetLeases = sharedPath
          ? new FileBudgetLeaseLedger({ filePath: sharedPath, limitUsd: config.maxBudgetUsd })
          : new BudgetLeaseLedger({ limitUsd: config.maxBudgetUsd });
      } catch (error) {
        logger.query.warn(
          `[QueryEngine] Budget lease ledger unavailable: ${error instanceof Error ? error.message : String(error)}`,
        );
        this.budgetLeases = null;
      }
    }

    // Initialize sub-modules
    this.conversation = d.conversation ?? new ConversationState({
      maxMessages: config.maxMessages,
    });
    this.compaction = d.compaction ?? new CompactionHandler();
    // Memory integration: default-inject the engine's own API client and
    // budget enforcer so the hybrid LLM-extraction tier (spec:
    // memory-llm-extraction-hardening) can actually fire when
    // `llmExtraction.enabled` is turned on. The extraction call still goes
    // through the isolated path in memoryExtraction.ts (no QueryEngine, no
    // post-turn hooks — GR5 recursion isolation is preserved). Explicitly
    // provided values in config.memory (including an explicit null) win
    // over these defaults.
    this.memory = d.memory ?? new MemoryHandler({
      llmClient: this.apiClient,
      budget: this.budgetEnforcer,
      usageAccounting: this.usageAccounting,
      ...config.memory,
    });
    this.errorHandler = d.errorHandler ?? new ErrorHandler();

    // Initialize state store
    this.stateStore = d.stateStore ?? new ObservableStateStore(createInitialState({
      model: config.model,
      provider: config.provider,
      maxTurns: config.maxTurns,
      maxBudgetUsd: config.maxBudgetUsd,
    }));

    // Initialize state machine
    this.stateMachine = d.stateMachine ?? new AgentStateMachine(this.stateStore);

    // Initialize tool executor with permission config from user settings
    const rules = config.permissionRules || {};
    this.toolExecutor = d.toolExecutor ?? new ToolExecutor(tools, getState().cwd, {
      alwaysDenyRules: rules.deny || [],
      alwaysAskRules: rules.ask || [],
      alwaysAllowRules: rules.allow || [],
    }, undefined, {
      failIfNoSandbox: config.sandboxFailIfNoSandbox,
    }, undefined, d.dynamicToolSource);

    // T1 (H1): inject the non-interactive 'ask' fail-safe policy (default 'deny').
    this.toolExecutor.setNoninteractiveAskPolicy(config.noninteractiveAskPolicy ?? 'deny');

    // Initialize user profile (level-based adaptation)
    this.userProfile = d.userProfile ?? new UserProfileService();

    // Initialize cache prefix service
    this.cachePrefix = d.cachePrefix ?? new CachePrefixService(
      config.provider,
      buildCacheStrategy(config.provider),
    );

    // Initialize context efficiency components
    this.fileContentCache = d.fileContentCache ?? new FileContentCache(
      config.contextEfficiency?.dedupCacheSize ?? 500
    );
    this.importanceTagger = d.importanceTagger ?? new ImportanceTagger();

    // Initialize planning phase handler
    this.planningHandler = d.planningHandler ?? new PlanningPhaseHandler(config.planningPhase || {});

    // T9/T10: lock experiment overlay assignments once at construction.
    // Must run BEFORE RuntimeControlHandler so the policy overlay is applied.
    this.experimentRuntime = d.experimentRuntime ?? null;
    if (this.experimentRuntime) {
      try {
        this.experimentRuntime.initialize();
      } catch (err) {
        logger.query.warn('experiment runtime initialize failed; using baseline surfaces', {
          error: err instanceof Error ? err.message : String(err),
        });
        this.experimentRuntime = null;
      }
    }

    // harness-evolution T2 (H2): runtime control policy (default disabled).
    // T10: when experiment runtime is live, apply the locked bounded policy overlay.
    // enabled stays frozen (never taken from overlay). Dual gate: experiments off
    // or runtimeControl.enabled false → identical to baseline.
    let runtimePolicy = config.runtimeControl;
    if (this.experimentRuntime && runtimePolicy !== undefined) {
      const resolved = this.experimentRuntime.resolveRuntimePolicy({
        maxSameCallRetries: runtimePolicy.maxSameCallRetries ?? 2,
        retryIntervention: runtimePolicy.retryIntervention ?? 'soft',
        maxReadOnlyStreak: runtimePolicy.maxReadOnlyStreak ?? 5,
        maxTotalToolMessages: runtimePolicy.maxTotalToolMessages ?? 0,
        ...(runtimePolicy.redirectInstruction !== undefined
          ? { redirectInstruction: runtimePolicy.redirectInstruction }
          : {}),
      });
      if (resolved.source === 'experiment') {
        runtimePolicy = {
          ...runtimePolicy,
          maxSameCallRetries: resolved.value.maxSameCallRetries,
          retryIntervention: resolved.value.retryIntervention,
          maxReadOnlyStreak: resolved.value.maxReadOnlyStreak,
          maxTotalToolMessages: resolved.value.maxTotalToolMessages,
          redirectInstruction: resolved.value.redirectInstruction,
        };
      }
    }
    this.runtimeControl = d.runtimeControl ?? new RuntimeControlHandler(runtimePolicy);

    // Link planning handler to tool executor for defense-in-depth filtering.
    // The gate is state-scoped: it must never outlive the planning phase.
    this.toolExecutor.setToolBlockCheck((toolName: string) =>
      planningToolBlockMessage(
        this.stateMachine.currentState === 'planning',
        this.planningHandler,
        toolName,
      ),
    );
  }

  /** Get the current API key (for startup validation). */
  getApiKey(): string {
    return this.config.apiKey || '';
  }

  /**
   * T11: persist RunOutcome for experiment canary metrics. Never throws.
   * Fields stay summary-only (no messages, tool dumps, or secrets).
   */
  private async recordExperimentOutcomePlaceholder(success: boolean): Promise<void> {
    if (!this.experimentRuntime) return;
    try {
      const usage = this.budgetEnforcer.getSessionUsage();
      const patchFiles = [...this.modifiedFiles].map(p => {
        try {
          return path.relative(getState().cwd, p);
        } catch {
          return p;
        }
      });
      await this.experimentRuntime.recordRunOutcome({
        runId: uuidv4(),
        sessionId: this.getReportSessionId(),
        taskId: process.env.KC_EXPERIMENT_TASK_ID || this.getReportSessionId(),
        artifactAssignments: [...this.experimentRuntime.getAssignments()],
        success,
        verified:
          success &&
          this.decision.lastTypeCheckGate?.result === 'pass' &&
          this.decision.lastTestGate?.result !== 'fail',
        patchFiles,
        verificationCommand: this.decision.lastTypeCheckGate?.command ?? undefined,
        verificationExitCode:
          this.decision.lastTypeCheckGate?.result === 'pass'
            ? 0
            : this.decision.lastTypeCheckGate?.ran
              ? 1
              : undefined,
        turns: this.conversation.getMessages().filter(m => m.role === 'assistant').length,
        noPatch: patchFiles.length === 0,
        costUsd: usage.costUsd,
        errorCode: success ? undefined : 'query_error',
        timestamp: Date.now(),
      });
    } catch {
      /* best-effort; never block completion */
    }
  }

  /**
   * Register an interactive permission handler that the executor invokes when
   * a tool requires explicit user authorization ('ask'). Pass null to detach.
   */
  setPermissionRequestHandler(
    handler: import('../permissions/protocol.js').UIPermissionRequestHandler | null,
  ): void {
    this.toolExecutor.setPermissionRequestHandler(handler);
  }

  /**
   * Update the API key at runtime (e.g., from /key command).
   * Validates the key format and recreates the API client on success.
   * Returns an error message if validation fails, or null on success.
   */
  setApiKey(apiKey: string): string | null {
    const validation = validateApiKey(apiKey, this.config.provider);
    if (validation !== null) return validation;

    this.config.apiKey = apiKey;
    this.apiClient = createAPIClient({
      provider: this.config.provider,
      apiKey,
      baseUrl: this.config.apiBaseUrl,
      model: this.config.model,
    });
    return null;
  }

  /**
   * Switch the active model at runtime (e.g., from the /model command).
   * Recreates the API client under the current provider/key/baseUrl so the
   * next turn uses the new model. Returns the applied model name.
   */
  setModel(model: string): string {
    this.config.model = model;
    this.apiClient = createAPIClient({
      provider: this.config.provider,
      apiKey: this.config.apiKey,
      baseUrl: this.config.apiBaseUrl,
      model,
    });
    return model;
  }

  /**
   * Reset per-query control state so a new user message starts a fresh query
   * loop while preserving the conversation history.
   *
   * Without this, the state machine stays in a terminal state ('completed' or
   * 'error') after the previous turn, and the `while (!isTerminal())` guard in
   * submitMessage() short-circuits immediately — yielding zero events (the UI
   * shows a running state but produces no output/stream). A prior stream
   * timeout or user abort would likewise leave `_aborted`/`abortController`
   * poisoned for every subsequent query.
   *
   * Unlike clear()/restoreSession(), this does NOT touch messages, so multi-turn
   * context is retained.
   */
  private resetForNewQuery(): void {
    // A previous timeout/abort must not poison the new query.
    if (this._aborted || this.abortController.signal.aborted) {
      this._aborted = false;
      this.abortController = new AbortController();
    }
    // Return the loop to a runnable state from any terminal/leftover state.
    if (this.stateMachine.currentState !== 'idle') {
      this.stateMachine.forceTransitionTo('idle');
    }
    // Each user query gets a fresh retry budget: without this, zero-patch /
    // verification retry counters accumulate across queries and a few plain
    // Q&A turns (classified as task-like, modifying no files) exhaust the
    // budget and poison every subsequent query with model_no_patch.
    this.decision.reset();
    // JT-02: a new submit starts a new job; the previous contract must not
    // leak intent/scope into it.
    this.activeJob = null;
    this.jobGitBaseline = null;
    // JT-06: per-job observation state is per-submit, never inherited.
    this.jobRuntime = null;
    this.jobLedger = null;
    this.terminalStopReason = null;
    this.jobOutcomeEmitted = false;
  }

  /** The contract for the current submit (null when idle). */
  getActiveJobContract(): JobContract | null {
    return this.activeJob;
  }

  /** JT-11: normalized usage ledger for this session. */
  getUsageAccounting(): UsageAccounting {
    return this.usageAccounting;
  }

  /** JT-12: reservation ledger (null when strict-dollar bounds are unavailable). */
  getBudgetLeases(): BudgetLeaseLedger | null {
    return this.budgetLeases;
  }

  /**
   * Reserve the worst-case cost of one provider request before it is sent.
   *
   * @returns the request id to settle later, `'denied'` when the reservation
   * does not fit the budget (the request must not be sent), or `null` when no
   * strict bound is available (no price profile / no budget).
   */
  private reserveProviderRequest(estimatedInputTokens: number): string | 'denied' | null {
    if (!this.budgetLeases || !this.leasePriceProfile) return null;
    const maxOutput = Math.max(
      1,
      Math.floor(this.config.maxOutputTokensPerRequest ?? 4096),
    );
    const upperBoundUsd = computeCostUsd(
      {
        inputTokens: Math.max(0, Math.ceil(estimatedInputTokens)),
        outputTokens: maxOutput,
        cacheReadTokens: 0,
        cacheCreationTokens: 0,
        reasoningTokens: 0,
        totalTokens: 0,
      },
      this.leasePriceProfile,
    );
    const requestId = `req-${uuidv4()}`;
    const reserved = this.budgetLeases.reserve(requestId, upperBoundUsd);
    if (!reserved.ok) {
      logger.query.warn(`[QueryEngine] Provider request denied by budget reservation: ${reserved.reason}`);
      return 'denied';
    }
    return requestId;
  }

  /**
   * Settle the active reservation with the provider-reported cost. A missing
   * cost keeps the reservation outstanding (unknown bill != free budget).
   */
  private settleActiveLease(costUsd: number | null, requestId: string | null = this.activeLeaseRequestId): void {
    if (!this.budgetLeases || !requestId) return;
    try {
      this.budgetLeases.settle(requestId, costUsd);
    } catch (error) {
      logger.query.warn(
        `[QueryEngine] Budget settlement failed for ${requestId}: ${error instanceof Error ? error.message : String(error)}`,
      );
    } finally {
      if (this.activeLeaseRequestId === requestId) this.activeLeaseRequestId = null;
    }
  }

  /** Record one provider observation and mirror it into the budget guard. */
  private recordProviderUsage(
    source: UsageSource,
    usage: TokenUsage | null | undefined,
    requestId?: string | null,
  ): UsageRecord {
    const record = this.usageAccounting.record({
      provider: this.config.provider,
      model: this.config.model,
      source,
      usage,
      requestId: requestId ?? `req-${uuidv4()}`,
    });
    this.budgetEnforcer.recordUsage(
      record.usage.totalTokens,
      record.actualCostUsd ?? undefined,
    );
    if (requestId) this.settleActiveLease(record.actualCostUsd, requestId);
    return record;
  }

  /** Record an estimate only when the provider reported no usage. */
  private recordEstimatedUsage(
    source: UsageSource,
    tokens: number,
    requestId?: string | null,
  ): UsageRecord {
    const record = this.usageAccounting.record({
      provider: this.config.provider,
      model: this.config.model,
      source,
      estimatedTokens: tokens,
      requestId: requestId ?? `req-${uuidv4()}`,
    });
    this.budgetEnforcer.recordUsage(record.usage.totalTokens);
    // An estimate is not a provider bill: keep the reservation outstanding.
    if (requestId) this.settleActiveLease(null, requestId);
    return record;
  }

  /**
   * A failed/cancelled request may already have been billed. Keep an explicit
   * `unknown` record instead of letting the observation disappear or become 0.
   */
  private recordUnknownUsage(source: UsageSource, requestId?: string | null): UsageRecord {
    const record = this.usageAccounting.record({
      provider: this.config.provider,
      model: this.config.model,
      source,
      qualityOverride: 'unknown',
      requestId: requestId ?? `req-${uuidv4()}`,
    });
    // Unknown bill: keep the reservation outstanding rather than refunding it.
    if (requestId) this.settleActiveLease(null, requestId);
    return record;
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
    if (!inference.explicitReadOnly && this.config.jobMode) {
      intent = this.config.jobMode;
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
      requiredChecks: [...(this.config.jobChecks ?? [])],
    };
    const scope = this.config.jobContractSuggestion
      ? applyJobContractSuggestion(baseDraft, this.config.jobContractSuggestion)
      : baseDraft;

    const rawSessionId = getState().sessionId || 'session';
    const sessionId = this.safeJobId(rawSessionId);
    const jobId = `job-${uuidv4()}`;
    const parentJobId = this.lastJobId !== null && this.lastJobId !== jobId
      ? this.lastJobId
      : undefined;
    const source = scope.intent === 'modify' ? 'explicit' : 'inferred_restricted';

    const contract = createJobContract(
      {
        intent: scope.intent,
        patchExpectation: scope.patchExpectation,
        workspaceRoot: path.resolve(getState().cwd),
        baselineId: `baseline-${sessionId}-${this.jobSequence}`,
        writablePaths: scope.writablePaths,
        requiredChecks: scope.requiredChecks,
      },
      {
        identity: { jobId, sessionId, ...(parentJobId ? { parentJobId } : {}) },
        source,
        // Acceptance commands require a separate operator approval; only the
        // registry supplied by the operator (JT-05) can satisfy a commandId.
        approvedCommandIds: new Set(
          (this.config.jobCommands ?? []).map((spec) => spec.commandId),
        ),
      },
    );

    this.activeJob = contract;
    this.lastJobId = contract.jobId;
    this.runtimeControl.setContractContext(contract.intent, contract.patchExpectation);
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

  // ── JT-05/JT-06: job observation, verification and finalization ────────

  /**
   * Build the per-job runtime and capture the baseline workspace snapshot
   * before the first model call. Failures never abort the query: the finalizer
   * reports the missing evidence (`evidence_io_error`) instead.
   */
  private async initializeJobRuntime(contract: JobContract): Promise<void> {
    const commands = this.config.jobCommands ?? [];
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

    const sandbox = this.toolExecutor.getSandboxManager();
    const sandboxBackend = sandbox?.isAvailable() ? sandbox.getBackendName() : undefined;
    const env = this.jobExecutionEnvOverride ?? this.toolExecutor.getExecutionEnv();
    await this.captureJobGitBaseline(contract);
    const requireSandbox =
      this.config.requireSandboxForVerification ??
      this.config.sandboxFailIfNoSandbox ??
      false;

    // JT-08: verification commands are side-effecting operations too. Their
    // intent is persisted before the process starts, and the observed process
    // outcome is appended after it ends. Raw stdout/stderr are never stored.
    let operationSequence = 0;
    let operationPersistenceFailed = false;
    const recordOperation = async (record: {
      operationId: string;
      state: 'running' | 'failed' | 'unknown';
      commandId: string;
      startedAt: number;
      finishedAt?: number;
      processOutcome?: 'completed' | 'timed_out' | 'cancelled' | 'spawn_error';
      observedExitCode?: number | null;
    }): Promise<void> => {
      if (!ledger) return;
      try {
        const open = await ensureLedgerOpen();
        const currentContract = this.activeJob ?? contract;
        await open.recordOperation(contract.jobId, {
          schemaVersion: 1,
          jobId: contract.jobId,
          operationId: record.operationId,
          seq: ++operationSequence,
          state: record.state,
          kind: 'verification',
          toolName: 'Bash',
          commandId: record.commandId,
          contractRevision: currentContract.revision,
          startedAt: record.startedAt,
          ...(record.finishedAt !== undefined ? { finishedAt: record.finishedAt } : {}),
          ...(record.processOutcome ? { processOutcome: record.processOutcome } : {}),
          ...(record.observedExitCode !== undefined
            ? { observedExitCode: record.observedExitCode }
            : {}),
        });
      } catch (error) {
        operationPersistenceFailed = true;
        throw error;
      }
    };

    // JT-08: the durable ledger is opened lazily at the first side effect.
    // Opening it here would put disk I/O on the critical path of every submit
    // (and could interleave badly with callers that control the event loop).
    const ledgerEnabled = this.config.jobLedgerRootDir !== null;
    let ledger: JobLedger | null = null;
    let ledgerOpened = false;
    if (ledgerEnabled) {
      // Tests / embedded runs can redirect the runtime-owned data dir so no
      // test process ever writes into the user's home directory.
      const configuredRoot = this.config.jobLedgerRootDir ?? process.env.KC_JOB_LEDGER_DIR;
      try {
        ledger = new JobLedger({
          workspaceRoot: contract.workspaceRoot,
          ...(configuredRoot ? { rootDir: configuredRoot } : {}),
        });
        // JT-09: the CLI opens the job header eagerly so a SIGKILL before the
        // first side effect is still discoverable by recovery. Failures stay
        // lazy and are demoted at finalization if they persist.
        if (this.config.eagerJobLedger) {
          await ledger.open(contract);
          ledgerOpened = true;
        }
      } catch (error) {
        logger.query.error(
          `[QueryEngine] Job ledger unavailable: ${error instanceof Error ? error.message : String(error)}`,
        );
        ledger = null;
      }
    }
    this.jobLedger = ledger;

    const ensureLedgerOpen = async (): Promise<JobLedger> => {
      if (!ledger) throw new Error('Job ledger unavailable');
      if (!ledgerOpened) {
        await ledger.open(contract);
        ledgerOpened = true;
      }
      return ledger;
    };

    const ledgerHooks = ledgerEnabled
      ? {
          beforeSideEffect: async (facts: {
            jobId: string;
            contractRevision: number;
            workspaceDigest: string | null;
          }): Promise<void> => {
            const open = await ensureLedgerOpen();
            const loaded = await open.read(facts.jobId);
            // Use the current contract, not the revision captured when the
            // runtime was constructed: a steer may have advanced it.
            const currentContract = this.activeJob ?? contract;
            await open.recordCheckpoint(facts.jobId, {
              schemaVersion: 1,
              jobId: facts.jobId,
              seq: loaded.lastSeq + 1,
              createdAt: Date.now(),
              contract: currentContract,
              workspaceDigest: facts.workspaceDigest ?? 'unknown',
              pendingOperationIds: [],
              // JT-09: carry still-outstanding dollar reservations so recovery
              // can report them instead of silently freeing the budget.
              budgetReservationIds: (this.budgetLeases?.serialize().reservations ?? [])
                .filter((reservation) => !reservation.settled)
                .map((reservation) => reservation.requestId),
              ...(this.jobGitBaseline ? { gitBaseline: { ...this.jobGitBaseline } } : {}),
            });
          },
          persistOutcome: async (outcome: JobOutcome): Promise<void> => {
            const open = await ensureLedgerOpen();
            await open.recordOutcome(outcome.jobId, outcome);
          },
        }
      : {};

    const runtime = new JobRuntime({
      contract,
      registry,
      sandboxBackend,
      executeCommand: async (request): Promise<ControlledCommandOutcome> => {
        const operationId = request.operationId ?? `op-${uuidv4()}`;
        const effectiveRequest = { ...request, operationId };
        const startedAt = Date.now();
        try {
          await recordOperation({
            operationId,
            state: 'running',
            commandId: request.commandId,
            startedAt,
          });
        } catch (error) {
          const now = Date.now();
          return {
            operationId,
            commandId: request.commandId,
            origin: request.origin,
            command: registry.get(request.commandId)?.command ?? '',
            cwd: registry.resolveCwd(registry.get(request.commandId) ?? {
              commandId: request.commandId,
              command: '',
            }),
            status: 'spawn_error',
            exitCode: null,
            stdout: '',
            stderr: '',
            startedAt,
            finishedAt: now,
            sandboxed: false,
            error: `ledger_io_error:${error instanceof Error ? error.message : String(error)}`,
          };
        }

        const outcome = await executeControlledCommand({
          request: effectiveRequest,
          registry,
          shell: env.shell,
          sandbox,
          requireSandbox,
          // Permission rules still apply. The approved-command registry is the
          // operator's explicit confirmation for a bare default-mode ask; a
          // security-critical/plugin/policy ask is never auto-approved here.
          ...(this.config.permissionRules
            ? {
                permissionConfig: {
                  alwaysDenyRules: this.config.permissionRules.deny ?? [],
                  alwaysAskRules: this.config.permissionRules.ask ?? [],
                  alwaysAllowRules: this.config.permissionRules.allow ?? [],
                },
              }
            : {}),
          allowAsk: (authorization) => authorization.decisionReasonType === undefined,
        });

        const processOutcome =
          outcome.status === 'completed' ||
          outcome.status === 'timed_out' ||
          outcome.status === 'cancelled' ||
          outcome.status === 'spawn_error'
            ? outcome.status
            : undefined;
        const finalState =
          outcome.status === 'denied' || outcome.status === 'sandbox_unavailable' || outcome.status === 'spawn_error'
            ? 'failed'
            : 'unknown';
        try {
          await recordOperation({
            operationId,
            state: finalState,
            commandId: request.commandId,
            startedAt,
            finishedAt: outcome.finishedAt,
            ...(processOutcome ? { processOutcome } : {}),
            observedExitCode: outcome.exitCode,
          });
        } catch (error) {
          logger.query.warn(
            `[QueryEngine] Verification operation record failed after execution: ` +
              `${error instanceof Error ? error.message : String(error)}`,
          );
        }
        return outcome;
      },
      captureSnapshot: (options) =>
        captureWorkspaceSnapshot(contract.workspaceRoot, options),
      getObservedWritePaths: () => this.observedWritePaths(),
      maxVerificationRetries: this.config.patchGuarantee?.maxVerificationRetries ?? 2,
      evidenceWriteFailure: () => operationPersistenceFailed,
      ...ledgerHooks,
    });

    await runtime.initialize();
    this.jobRuntime = runtime;
  }

  /**
   * Snapshot the user's index state before the job can write. A non-empty
   * pre-existing staged set means explicit agent commits must be refused: the
   * runtime cannot prove which staged bytes belong to this job. Non-Git
   * workspaces leave this null and Git commit will lack provenance.
   */
  private async captureJobGitBaseline(contract: JobContract): Promise<void> {
    this.jobGitBaseline = null;
    if (contract.patchExpectation === 'must_not_change') return;
    try {
      if (!(await isInsideGitRepo(contract.workspaceRoot))) return;
      const [head, stagedFiles, dirtyFiles] = await Promise.all([
        getHeadCommit(contract.workspaceRoot),
        getStagedFiles(contract.workspaceRoot),
        getModifiedFiles(contract.workspaceRoot),
      ]);
      this.jobGitBaseline = { head, stagedFiles, dirtyFiles };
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

  /**
   * Workspace-relative paths this job is known to have written. They are
   * re-hashed unconditionally during reconciliation; anything a shell command
   * touched is covered by the full pass instead.
   */
  private observedWritePaths(): string[] {
    const root = this.activeJob?.workspaceRoot ?? getState().cwd;
    const candidates = new Set<string>();
    for (const entry of this.fileJournal.list()) candidates.add(entry.filePath);
    for (const file of this.modifiedFiles) candidates.add(file);
    const relative: string[] = [];
    for (const candidate of candidates) {
      const rel = path.relative(root, path.resolve(root, candidate));
      if (rel.startsWith('..') || path.isAbsolute(rel)) continue;
      relative.push(rel.split(path.sep).join('/'));
    }
    return relative;
  }

  /**
   * Whether the pending tool calls can change the workspace. Read-only tools
   * (annotated via `isReadOnly`) do not force a baseline scan; unknown tools are
   * treated as mutating (fail-safe).
   */
  private toolCallsMayMutate(): boolean {
    const last = this.conversation.getLastMessage();
    if (!last || last.role !== 'assistant') return false;
    const toolCalls = (last as AssistantMessage).toolCalls ?? [];
    return toolCalls.some((call) => {
      const tool = this.toolExecutor.getTool(call.toolName);
      if (tool?.isReadOnly) return !tool.isReadOnly(call.input as never);
      return true;
    });
  }

  /**
   * Run the contract's required checks when the agent signals exit.
   *
   * @returns `'retry'` when a required check failed and the retry budget allows
   * another attempt (a steering message was injected and the loop continues),
   * otherwise `'proceed'` — the finalizer then decides between unverified and
   * unresolved from the recorded evidence.
   */
  private async runRequiredChecksAtExit(): Promise<'retry' | 'proceed'> {
    const runtime = this.jobRuntime;
    if (!runtime || !runtime.hasRequiredChecks) return 'proceed';

    const maxRetries = this.config.patchGuarantee?.maxVerificationRetries ?? 2;
    if (runtime.verificationAttemptCount >= maxRetries) return 'proceed';

    const result = await runtime.runRequiredChecks(this.abortController.signal);
    if (!result) return 'proceed'; // unresolved plan → blocked via needs_input

    const failureMessage = runtime.getVerificationFailureMessage();
    if (!failureMessage) return 'proceed';

    const attempt = runtime.verificationAttemptCount;
    const canRetry = attempt < maxRetries && !result.cancelled;
    if (!canRetry) {
      logger.query.warn(
        `[QueryEngine] Required checks still failing after ${attempt} attempt(s) — completing unverified`,
      );
      return 'proceed';
    }

    const steering = `${failureMessage}\n\nAttempt ${attempt}/${maxRetries}. Fix the failure, then exit again.`;
    logger.query.warn(`[QueryEngine] Required check failed — retry ${attempt}/${maxRetries}`);
    this.conversation.addMessage({
      id: `required_check_failed_${Date.now()}`,
      role: 'user',
      content: steering,
      timestamp: Date.now(),
    });
    this.stateMachine.forceTransitionTo('streaming');
    return 'retry';
  }

  /**
   * Map a thrown error to the job's terminal reason. Only the error code
   * decides: an aborted query is a cancellation, a provider failure is not an
   * execution error, and budget exhaustion keeps its own reason.
   */
  private stopReasonForError(error: unknown): JobStopReason {
    if (this._aborted) return 'cancelled';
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
  private async finalizeJob(stopReason: JobStopReason): Promise<JobOutcome | null> {
    const runtime = this.jobRuntime;
    if (!runtime) return null;

    // JT-13 finalization order: first close any still-open provider request
    // observation. `settle(null)` keeps the reservation outstanding (a failed
    // or cancelled request may already be billed) but clears the active handle
    // so it cannot be accidentally settled after the outcome is computed.
    if (this.activeLeaseRequestId !== null) {
      const requestId = this.activeLeaseRequestId;
      this.settleActiveLease(null, requestId);
      logger.query.warn(
        `[QueryEngine] Provider request ${requestId} ended without usage observation; ` +
          'reservation remains outstanding',
      );
    }

    const totals = this.usageAccounting.getTotals();
    try {
      const outcome = await runtime.finalize(stopReason, {
        usageQuality: totals.quality,
        actualCostUsd: totals.actualCostUsd,
        reservedCostUsd: this.budgetLeases?.snapshot().reservedUsd ?? 0,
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
  private *emitJobOutcomeEvent(outcome: JobOutcome | null): Generator<AgentEvent> {
    if (!outcome || this.jobOutcomeEmitted) return;
    this.jobOutcomeEmitted = true;
    yield { type: 'agent:job_outcome', outcome, timestamp: Date.now() };
  }

  /**
   * Main query entry point - uses state machine to manage lifecycle
   */
  async *submitMessage(userMessage: string): AsyncGenerator<StreamEvent | AgentEvent> {
    // Reset per-query control state (state machine + abort) before starting a
    // new loop. Conversation history is preserved.
    this.resetForNewQuery();

    // Classify once per query: conversational messages (greetings, small talk,
    // simple Q&A) are exempt from the SWE-bench task machinery below.
    this.activeQueryConversational = isConversationalMessage(userMessage);

    // JT-02: create the job contract for this submit before any model call.
    const activeContract = this.createActiveJob(userMessage);
    // JT-05: capture the baseline before the first turn, so the job's net
    // change is attributed from observed content, not tool metadata.
    await this.initializeJobRuntime(activeContract);

    // Add user message
    const userMsg: ChatMessage = {
      id: uuidv4(),
      role: 'user',
      content: userMessage,
      timestamp: Date.now(),
    };
    this.conversation.addMessage(userMsg);

    // Enforce message limit to prevent unbounded memory growth
    const trimmed = this.conversation.trimIfNeeded();
    if (trimmed > 0) {
      logger.query.warn(`[QueryEngine] Message history exceeded limit, trimmed ${trimmed} messages`);
    }

    // State machine loop
    try {
      let turnCount = 0;
      let maxTurns = this.config.maxTurns;
      // Ceiling semantics: 0 or negative = unbounded — an actively-progressing
      // long task is never cut off by the ceiling (stall detection below still
      // stops a stagnant agent at the current budget).
      const ceilingRaw = this.config.maxTurnsCeiling ?? 100;
      const maxTurnsCeiling = ceilingRaw <= 0 ? Number.POSITIVE_INFINITY : ceilingRaw;
      const autoExtend = this.config.autoExtendTurns || false;

      // Complexity-aware turn adjustment (only if no explicit CLI override)
      if (!getState().maxTurns) {
        const estimate = estimateTaskComplexity(userMessage);
        if (estimate.suggestedTurns > maxTurns) {
          const adjusted = Math.min(estimate.suggestedTurns, maxTurnsCeiling);
          logger.query.info(`[QueryEngine] Task complexity: ${estimate.complexity}, adjusting maxTurns ${maxTurns} → ${adjusted}`);
          maxTurns = adjusted;
        } else if (this.activeQueryConversational && estimate.suggestedTurns < maxTurns) {
          // Conversational queries converge to the small suggested budget
          // instead of inheriting the task-sized default.
          logger.query.info(`[QueryEngine] Conversational query: reducing maxTurns ${maxTurns} → ${estimate.suggestedTurns}`);
          maxTurns = estimate.suggestedTurns;
        }
      }

      while (!this.stateMachine.isTerminal()) {
        // Check aborted at each turn start — yield error and stop
        if (this._aborted) {
          this.stateMachine.forceTransitionTo('error');
          yield { type: 'agent:error', error: new Error('Query aborted'), recoverable: false, timestamp: Date.now() } as AgentEvent;
          yield* this.emitJobOutcomeEvent(await this.finalizeJob('cancelled'));
          return;
        }

        const currentState = this.stateMachine.currentState;

        switch (currentState) {
          case 'planning': {
            // Inject planning system prompt on first planning turn
            if (this.planningHandler.currentTurn === 0) {
              this.conversation.addMessage({
                id: `planning_system_${Date.now()}`,
                role: 'system',
                content: this.planningHandler.getSystemPrompt(),
                timestamp: Date.now(),
              });
              yield {
                type: 'agent:planning_started',
                timestamp: Date.now(),
              } as AgentEvent;
            }

            // Run one streaming turn (read/search tools only)
            yield* this.streamingPhase();

            // Check if agent signaled completion
            const lastMsg = this.conversation.getLastMessage();
            const lastAssistantMsg = lastMsg && lastMsg.role === 'assistant'
              ? lastMsg as AssistantMessage
              : undefined;
            const isComplete = lastAssistantMsg
              ? this.planningHandler.evaluateComplete(lastAssistantMsg)
              : false;

            const hasMoreBudget = this.planningHandler.recordTurn();

            yield {
              type: 'agent:planning_turn',
              turn: this.planningHandler.currentTurn,
              timestamp: Date.now(),
            } as AgentEvent;

            if (isComplete || !hasMoreBudget) {
              // Extract findings from planning phase assistant messages
              const allMsgs = this.conversation.getMessages();
              const planMsgs: AssistantMessage[] = [];
              for (let i = allMsgs.length - 1; i >= 0 && planMsgs.length < this.planningHandler.currentTurn; i--) {
                if (allMsgs[i].role === 'assistant') {
                  planMsgs.unshift(allMsgs[i] as AssistantMessage);
                }
              }
              const findings = this.planningHandler.extractFindings(planMsgs);

              yield {
                type: 'agent:planning_complete',
                findings,
                timestamp: Date.now(),
              } as AgentEvent;

              // Add findings summary to conversation for the main phase
              if (findings.length > 0) {
                const summary = findings.map(f =>
                  `- Hypothesis: ${f.hypothesis}\n  Files: ${f.relevantFiles.join(', ')}\n  Confidence: ${f.confidence}`
                ).join('\n\n');
                this.conversation.addMessage({
                  id: `planning_findings_${Date.now()}`,
                  role: 'system',
                  content: `${planningCompletionMessage(this.activeJob?.intent ?? 'inspect')}\n\nKey findings:\n\n${summary}`,
                  timestamp: Date.now(),
                });
              }

              if (isComplete && !this.planningHandler.isExemptFromBudget) {
                turnCount += this.planningHandler.currentTurn;
              }

              this.stateMachine.transitionTo('streaming');
            }
            // else: continue planning loop (state stays 'planning')
            break;
          }

          case 'idle': {
            // Skip planning phase for conversational messages (greetings, small
            // talk, simple questions) — they don't need code exploration.
            const lastUserMsg = this.conversation.findLastUserMessage();
            const isConversational = lastUserMsg?.content
              ? isConversationalMessage(lastUserMsg.content)
              : false;

            if (this.planningHandler.isEnabled && !isConversational) {
              this.stateMachine.transitionTo('planning');
            } else {
              this.stateMachine.transitionTo('compacting');
            }
            break;
          }

          case 'compacting':
            yield* this.compactingPhase();
            this.stateMachine.transitionTo('streaming');
            break;

          case 'streaming':
            // Apply any completed async compaction result before streaming.
            // This picks up the result of a fire-and-forget triggerFullCompactAsync()
            // call that finished during the previous executing / deciding phases.
            // We pass the current messages so that any messages added after the
            // compaction was triggered are preserved in the merge.
            const asyncCompactResult = this.compaction.drainPendingCompactResult(
              this.conversation.getMessages()
            );
            if (asyncCompactResult) {
              // knownTotal: the running estimate already includes any messages
              // added while compaction ran; subtracting the compaction's
              // savings yields the merged total without a full re-estimate.
              this.conversation.setMessages(
                asyncCompactResult.messages,
                estimateTokensAfterCompaction(this.conversation.getTokenEstimate(), asyncCompactResult),
              );
            }

            yield* this.streamingPhase();
            // T3: If budget exceeded (or other terminal event) during streaming,
            // stop the loop immediately to avoid re-entering deciding.
            if (this.stateMachine.isTerminal()) break;
            turnCount++;

            // Post-streaming turn orchestration (QueryEngineTurnControl):
            // progress tracking, importance tagging, phase steers, periodic
            // auto-commit, anti-abandonment and turn-budget extension.
            const budget = { maxTurns, maxTurnsCeiling, autoExtend };
            yield* afterStreamingTurn(
              {
                conversation: this.conversation,
                fileContentCache: this.fileContentCache,
                importanceTagger: this.importanceTagger,
                readHistory: this.readHistory,
                editHistory: this.editHistory,
                modifiedFiles: this.modifiedFiles,
                progress: this.progress,
                conversational: this.activeQueryConversational,
                patchExpectation: this.activeJob?.patchExpectation,
                importanceTagging: this.config.contextEfficiency?.importanceTagging ?? true,
                minTurns: this.config.minTurns || 0,
                cwd: getState().cwd,
                steer: (m) => this.enqueueSteer(m),
              },
              turnCount,
              budget,
            );
            maxTurns = budget.maxTurns;
            this.stateMachine.transitionTo('deciding');
            break;

          case 'deciding':
            const minTurnsEnforced = this.config.minTurns || 0;
            let hasTools: boolean;

            // FUN-13: Emit warning event on final turn instead of silently
            // setting hasTools=false (for better observability).
            if (turnCount >= maxTurns) {
              // JT-06: the turn budget ended the job, not the task. Record the
              // reason so the outcome can never be reported as succeeded.
              this.terminalStopReason = 'max_turns';
              yield {
                type: 'agent:text_delta',
                text: '\n[Turn limit reached — completing]\n',
                timestamp: Date.now(),
              } as AgentEvent;
              hasTools = false;
            } else {
              hasTools = await this.decidingPhase(turnCount, minTurnsEnforced);
            }

            // Area 2: Zero-patch exhaustion error (strict mode only). By
            // default the query completes normally with the model's text
            // answer; SWE-bench runs opt into the hard failure via
            // patchGuarantee.failOnZeroPatch.
            // (T24 phase 1: block extracted to zeroPatchExhaustedEvent().)
            const zeroPatchError = this.zeroPatchExhaustedEvent(hasTools);
            if (zeroPatchError) {
              this.terminalStopReason = 'verification_missing';
              yield zeroPatchError;
            }

            if (hasTools) {
              this.stateMachine.transitionTo('executing');
            } else {
              // Turn complete — drain followUpQueue before finishing
              // (T24 phase 1: block extracted to drainFollowUpsIntoConversation().)
              if (this.drainFollowUpsIntoConversation()) break;

              // JT-05: the contract's required checks are the authoritative
              // gate. A failing check can force another turn (bounded), and its
              // evidence is bound to the delivered workspace digest.
              if (this.terminalStopReason === null) {
                const gate = await this.runRequiredChecksAtExit();
                if (gate === 'retry') break;
              }

              this.stateMachine.transitionTo('completed');
              // Dispatch post-turn hooks (fire-and-forget): plugin postTurn
              // hooks and the T8 failure-signature → memory bridging hook run
              // off this path; hook errors never affect query completion.
              // (T24 phase 1: dispatch extracted to dispatchPostTurnHooks().)
              this.dispatchPostTurnHooks();
              // JT-06: finalize before announcing completion so the complete
              // event never arrives without its versioned outcome.
              const outcome = await this.finalizeJob(this.terminalStopReason ?? 'task_satisfied');
              // T11: best-effort canary telemetry also on the normal completion
              // path (the outer loop exits before visiting the `completed` case).
              void this.recordExperimentOutcomePlaceholder(true);
              yield this.createCompleteEvent(turnCount, outcome);
              yield* this.emitJobOutcomeEvent(outcome);
            }
            break;

          case 'executing':
            yield* this.executingPhase();
            if (!this.stateMachine.isTerminal()) {
              // Drain steerQueue after execution before going back to streaming
              // (T24 phase 1: block extracted to drainSteersIntoConversation().)
              yield* this.drainSteersIntoConversation();
              this.stateMachine.transitionTo('streaming');
            }
            break;

          case 'completed':
          case 'error': {
            // T9 placeholder: T11 fills full RunOutcome fields. Best-effort only.
            void this.recordExperimentOutcomePlaceholder(currentState === 'completed');
            // JT-06: every terminal state (including ones forced by budget in a
            // sub-phase) reaches the same finalizer exactly once.
            const reason =
              this.terminalStopReason ??
              (currentState === 'completed' ? 'task_satisfied' : 'execution_error');
            const outcome = await this.finalizeJob(reason);
            yield* this.emitJobOutcomeEvent(outcome);
            return;
          }

          default:
            throw new Error(`Unknown state: ${currentState}`);
        }
      }

      // JT-06/JT-13: a sub-phase can force the state machine terminal (budget
      // exhaustion in `streaming`) and leave the loop without ever entering the
      // 'completed'/'error' case. Finalize here so no job can end unrecorded;
      // the runtime is idempotent and the outcome event is emitted at most once.
      if (this.jobRuntime?.getOutcome() === null || !this.jobOutcomeEmitted) {
        const outcome = await this.finalizeJob(
          this.terminalStopReason ??
            (this.stateMachine.currentState === 'error' ? 'execution_error' : 'task_satisfied'),
        );
        yield* this.emitJobOutcomeEvent(outcome);
      }
    } catch (error) {
      this.stateMachine.forceTransitionTo('error');
      yield this.errorHandler.createErrorEvent(error);
      // JT-06: exceptions are terminal jobs too; the outcome carries the
      // classified stop reason so a provider/budget/sandbox failure is not
      // flattened into "execution error".
      yield* this.emitJobOutcomeEvent(await this.finalizeJob(this.stopReasonForError(error)));
    }
  }

  // ── Extracted state-machine business blocks (T24 phase 1) ──
  // These were inline bodies inside the submitMessage() switch; extracted
  // verbatim (same conditions, same ordering, same side effects) to slim the
  // state machine without changing observable behavior.

  /**
   * Area 2: Zero-patch exhaustion gate (deciding-phase exit check).
   *
   * Zero-patch exhaustion error (strict mode only). By default the query
   * completes normally with the model's text answer; SWE-bench runs opt into
   * the hard failure via patchGuarantee.failOnZeroPatch.
   *
   * @returns the terminal `agent:error` event to emit when zero-patch retries
   * are exhausted under failOnZeroPatch, otherwise null. The soft-path warn
   * log fires exactly where it did inline.
   */
  private zeroPatchExhaustedEvent(hasTools: boolean): AgentEvent | null {
    if (!(!hasTools && this.decision.zeroPatchRetries > 0 && this.modifiedFiles.size === 0)) {
      return null;
    }
    const maxRetries = this.config.patchGuarantee?.maxZeroPatchRetries ?? 3;
    if (this.decision.zeroPatchRetries < maxRetries) {
      return null;
    }
    if (this.config.patchGuarantee?.failOnZeroPatch) {
      const err = new KCError(
        'model_no_patch',
        'Agent exited without modifying any files after exhausting zero-patch retries',
        { zeroPatchRetries: this.decision.zeroPatchRetries }
      );
      return {
        type: 'agent:error',
        error: err,
        recoverable: false,
        timestamp: Date.now(),
      } as AgentEvent;
    }
    logger.query.warn(
      `[QueryEngine] Zero-patch retries exhausted (${this.decision.zeroPatchRetries}) — completing without patch (failOnZeroPatch disabled)`
    );
    return null;
  }

  /**
   * Dispatch post-turn hooks (fire-and-forget): plugin postTurn hooks and the
   * T8 failure-signature → memory bridging hook run off this path; hook errors
   * never affect query completion.
   */
  private dispatchPostTurnHooks(): void {
    void executePostTurnHooks({
      messages: this.conversation.getMessages(),
      systemPrompt: this.config.systemPrompt ?? '',
      state: this.stateStore.get(),
      querySource: 'query-engine',
    });
  }

  /**
   * Turn complete — drain followUpQueue into the conversation and reset the
   * state machine so the queued messages start a new implicit turn.
   *
   * @returns true when follow-ups were drained (caller must `break` to re-enter
   * the loop at 'streaming'), false when the queue was empty.
   */
  private drainFollowUpsIntoConversation(): boolean {
    const followUps = this.drainFollowUpQueue();
    if (followUps.length === 0) return false;
    for (const msg of followUps) {
      this.conversation.addMessage(msg);
    }
    // Reset state machine to continue processing
    this.stateMachine.forceTransitionTo('streaming');
    return true;
  }

  /**
   * Drain steerQueue after execution and inject each steered message into the
   * conversation, emitting one `agent:steered` event per message.
   */
  private *drainSteersIntoConversation(): Generator<AgentEvent> {
    const steered = this.drainSteerQueue();
    for (const msg of steered) {
      this.conversation.addMessage(msg);
      yield {
        type: 'agent:steered',
        message: msg,
        ...(this.activeJob ? { jobContractRevision: this.activeJob.revision } : {}),
        timestamp: Date.now(),
      };
    }
  }

  /**
   * Phase 1: Auto-compaction check
   * Delegates to CompactionHandler for the actual compaction logic.
   *
   * The LLM-based summarization path is fire-and-forget (async, non-blocking).
   * Compacted results are applied before the next streaming phase via the
   * drain check in the main state-machine loop.  Only the cheap synchronous
   * compaction steps (force truncation, microcompact) run inline here.
   */
  private async *compactingPhase(): AsyncGenerator<StreamEvent | AgentEvent> {
    const config = {
      contextWindow: this.config.contextWindow || 200_000,
      model: this.config.model,
      systemPrompt: this.config.systemPrompt,
      modifiedFiles: Array.from(this.modifiedFiles),
      onUsage: (usage: TokenUsage) => this.recordProviderUsage('compaction', usage),
    };

    if (!this.compaction.shouldAttemptCompaction(this.conversation.getMessages(), config)) {
      return;
    }

    // Fire-and-forget: start compaction in the background.
    // The result will be picked up by drainPendingCompactResult() before the
    // next streaming phase (see the `case 'streaming':` branch in the loop).
    this.compaction.triggerFullCompactAsync(
      this.conversation.getMessages(),
      this.apiClient,
      config
    );
    // Return immediately — no LLM call is awaited.
  }

  /**
   * Phase 2: Stream response from LLM
   * Uses ErrorHandler for retry/circuit-breaker logic.
   * Uses MemoryHandler for context loading.
   */
  private async *streamingPhase(): AsyncGenerator<StreamEvent | AgentEvent> {
    const maxRetries = 10;
    // Context-overflow self-recovery happens at most once per turn: a second
    // overflow after force truncation means the transcript cannot fit the
    // window even halved (e.g. tiny window) — fail cleanly instead of looping.
    let overflowRecoveryAttempted = false;
    let changedAfterOverflow = false;

    // T3: Budget check before provider call
    const estimatedTokens = this.conversation.getTokenEstimate();
    const budgetCheck = this.budgetEnforcer.checkTurnBudget(estimatedTokens);
    if (!budgetCheck.allowed) {
      logger.query.warn(`[QueryEngine] Budget exceeded: ${budgetCheck.reason}`);
      yield {
        type: 'agent:budget_exceeded',
        reason: budgetCheck.reason,
        remaining: budgetCheck.remaining,
        timestamp: Date.now(),
      } as AgentEvent;
      // JT-06: budget exhaustion is an unresolved job, never a success.
      this.terminalStopReason = 'budget_exceeded';
      this.stateMachine.forceTransitionTo('completed');
      return;
    }

    // Cache tool definitions outside retry loop
    const toolsDef = this.toolExecutor.getRegisteredTools().map(toolName => {
      const tool = this.toolExecutor.getTool(toolName);
      return tool;
    }).filter((t): t is ToolDefinition => t !== undefined);

    // Load relevant memories via MemoryHandler
    const lastUserMsg = this.conversation.findLastUserMessage();
    let memoryContext = '';
    if (lastUserMsg && this.memory.isEnabled()) {
      const recentTools = toolsDef.slice(0, 5).map(t => t.name);
      memoryContext = await this.memory.loadRelevantMemories(
        lastUserMsg.content || '',
        recentTools
      );
    }

    // Build system prompt with stable/ephemeral separation for cache optimization
    const level = this.userProfile.getLevel();
    const levelAdaptation = getSystemPromptAdaptation(level, toolsDef);

    if (!this.cachePrefix.isFrozen()) {
      this.cachePrefix.freezePrefix(this.config.systemPrompt || '', toolsDef);
    }

    const stableSystemPrompt = this.cachePrefix.getStableSystemPrompt();
    const ephemeral = this.cachePrefix.getEphemeralAugmentations(memoryContext, levelAdaptation);

    // harness-evolution T1 (H1): conditional instruction surfaces, appended as
    // the LAST system segment via the ephemeral zone (KV prefix-cache safe).
    // Gated by promptSurfaces.conditionalInjection (default off).
    let conditionalInjection = '';
    if (this.config.promptSurfaces?.conditionalInjection) {
      const runtime = computeSurfaceRuntime(this.conversation.getMessages());
      const resolveSurface = this.experimentRuntime
        ? (name: string, base: string) =>
            this.experimentRuntime!.resolvePromptSurface(name, base).value
        : undefined;
      conditionalInjection = buildConditionalInjection(
        runtime,
        CONDITIONAL_SURFACES,
        resolveSurface
      );
    }
    // harness-evolution T2 (H2): drain queued runtime-control interventions
    // (empty string when the policy switch is off).
    const runtimeInjection = this.runtimeControl.drainPendingInjections();

    const ephemeralParts = [
      ...(ephemeral ? [ephemeral.levelAdaptation, ephemeral.memoryContext] : []),
      conditionalInjection,
      runtimeInjection,
    ].filter(Boolean);
    const ephemeralContent = ephemeralParts.length > 0 ? ephemeralParts.join('\n\n') : undefined;

    for (let retryAttempt = 0; retryAttempt <= maxRetries; retryAttempt++) {
      // If aborted, break to error state instead of continuing
      if (this._aborted) {
        throw new Error('Query aborted during streaming');
      }
      // Version-cached: retries within a turn reuse the built array; any
      // conversation mutation (addMessage/setMessages/trim/branch/checkout)
      // bumps the version and forces a rebuild. The cached array is treated
      // as read-only downstream (API clients only serialize it).
      const conversationVersion = this.conversation.version;
      let apiMessages: ChatMessage[];
      if (this.apiMessagesCache !== null && this.apiMessagesCache.version === conversationVersion) {
        apiMessages = this.apiMessagesCache.messages;
      } else {
        apiMessages = buildApiMessages(this.conversation.getMessages());
        this.apiMessagesCache = { version: conversationVersion, messages: apiMessages };
      }

      const requestConfig: LLMRequestConfig = {
        model: this.config.model,
        messages: apiMessages,
        tools: toolsDef,
        systemPrompt: stableSystemPrompt,
        ephemeralContent,
        abortSignal: this.abortController.signal,
        // JT-12: the provider-side output cap is the same bound the budget
        // reservation priced, so "worst case" is actually enforceable.
        maxTokens: this.config.maxOutputTokensPerRequest ?? 4096,
      };

      // JT-12: reserve the worst-case cost of this attempt before the request
      // leaves the process. A denied reservation stops the turn without a
      // provider call and is reported as budget_exceeded.
      const leaseRequestId = this.reserveProviderRequest(estimatedTokens);
      if (leaseRequestId === 'denied') {
        yield {
          type: 'agent:budget_exceeded',
          reason: 'Provider request denied by budget reservation (worst-case cost exceeds remaining budget)',
          remaining: this.budgetEnforcer.getRemaining(),
          timestamp: Date.now(),
        } as AgentEvent;
        this.terminalStopReason = 'budget_exceeded';
        this.stateMachine.forceTransitionTo('completed');
        return;
      }
      this.activeLeaseRequestId = leaseRequestId;

      let usageRecorded = false;
      try {
        yield* streamLLMTurn(
          {
            apiClient: this.apiClient,
            isAborted: () => this._aborted,
            abort: (reason) => this.abort(reason),
            addMessage: (m) => this.conversation.addMessage(m),
            // JT-11: the provider's own usage is the single source of truth
            // for this request. Fall back to the pre-call estimate only when
            // the provider reported nothing.
            onUsage: (usage) => {
              usageRecorded = true;
              this.recordProviderUsage('stream', usage, leaseRequestId);
            },
          },
          requestConfig,
        );
        this.errorHandler.recordApiSuccess();
        if (!usageRecorded) {
          this.recordEstimatedUsage('stream', estimatedTokens, leaseRequestId);
        }
        return;
      } catch (error) {
        // A failed/cancelled request may already have been billed; keep an
        // explicit unknown observation instead of dropping it. The reservation
        // stays outstanding (settle with null) because the bill is unknown.
        if (!usageRecorded) {
          this.recordUnknownUsage('stream', leaseRequestId);
        }
        const err = error instanceof Error ? error : new Error(String(error));

        // Context-window overflow self-recovery: the token estimator can
        // under-count relative to the provider's real accounting, and an
        // overflow is otherwise a permanent (turn-killing) error. Shrink the
        // transcript once and let the loop rebuild the request.
        if (!overflowRecoveryAttempted && isContextOverflowError(err)) {
          overflowRecoveryAttempted = true;
          logger.query.warn(`[QueryEngine] Context overflow — force-truncating transcript and retrying: ${err.message}`);
          yield { type: 'agent:error', error: err, recoverable: true, timestamp: Date.now() };
          yield textDeltaEvent('\n[Context window exceeded — truncating older messages and retrying]\n');
          const messages = this.conversation.getMessagesCopy();
          const truncated = forceTruncate(messages);
          if (truncated.wasCompacted) {
            // knownTotal: running estimate minus what force-truncate dropped.
            this.conversation.setMessages(
              truncated.messages,
              estimateTokensAfterCompaction(this.conversation.getTokenEstimate(), truncated),
            );
            changedAfterOverflow = true;
            logger.query.info(`[QueryEngine] Overflow recovery dropped ${truncated.tokensSaved} estimated tokens`);
          } else if (messages.length > 1) {
            // The estimator thinks the transcript is tiny — that mismatch is
            // exactly why the overflow happened. Shrink by message count
            // instead so the retry actually changes the request.
            this.conversation.setMessages(messages.slice(Math.ceil(messages.length / 2)));
            changedAfterOverflow = true;
            logger.query.info(`[QueryEngine] Overflow recovery halved the transcript (${messages.length} -> ${Math.ceil(messages.length / 2)} messages)`);
          }
          if (changedAfterOverflow) {
            continue;
          }
          // Nothing to drop (transcript already minimal — the window itself is
          // smaller than one turn); fall through to the normal error path.
        }

        // Check if retry is possible
        const retryInfo = this.errorHandler.shouldRetry(err, retryAttempt);
        if (retryInfo) {
          logger.query.warn(`Streaming retry ${retryAttempt + 1}/${maxRetries} after ${retryInfo.delay}ms: ${err.message}`);
          yield { type: 'agent:error', error: err, recoverable: true, timestamp: Date.now() };
          await new Promise(resolve => setTimeout(resolve, retryInfo.delay));
          continue;
        }

        // Non-retryable - check if degraded (non-fatal)
        if (this.errorHandler.isDegradedError(err)) {
          logger.query.warn(`Degraded error in streaming: ${err.message}`);
          yield { type: 'agent:error', error: err, recoverable: true, timestamp: Date.now() };
          yield textDeltaEvent('\n[Response degraded — continuing with partial result]\n');
          return;
        }

        this.errorHandler.recordApiFailure(err);

        // Check circuit breaker
        if (!this.errorHandler.canExecuteApi()) {
          logger.query.warn('API circuit breaker is open, skipping request');
          // Surface a real error event (not just inline text) so the UI error
          // bar and non-UI consumers are notified instead of failing silently.
          const cbError = new KCError(
            'api_server_error',
            'API circuit breaker is open — too many consecutive API failures',
            { lastError: err.message },
            err,
          );
          yield { type: 'agent:error', error: cbError, recoverable: false, timestamp: Date.now() };
          yield textDeltaEvent('\n[API temporarily unavailable — please retry later]\n');
          return;
        }

        throw err;
      }
    }
  }

  // streamLLMResponse moved to QueryEngineStreaming.ts (streamLLMTurn, 4e).

  /**
   * Phase 3: Exit-gate decisions — delegates to the DecisionGates sub-module
   * (anti-abandonment, forced commit on exit, zero-patch detection B1,
   * pre-exit type-check/test verification B2/B3).
   */
  private decidingPhase(turnCount: number = 0, minTurns: number = 0): Promise<boolean> {
    return this.decision.decide({
      turnCount,
      minTurns,
      conversational: this.activeQueryConversational,
      intent: this.activeJob?.intent,
      patchExpectation: this.activeJob?.patchExpectation,
      cwd: getState().cwd,
      modifiedFilesCount: this.modifiedFiles.size,
      patchGuarantee: this.config.patchGuarantee,
      getLastMessage: () => this.conversation.getLastMessage(),
      getMessages: () => this.conversation.getMessages(),
      steer: (m) => this.enqueueSteer(m),
      addMessage: (m) => this.conversation.addMessage(m),
    });
  }

  /**
   * Phase 4: Tool execution — delegates to the execution sub-module
   * (parallel execution, journal/auto-stage tracking, runtime control).
   */
  private async *executingPhase(): AsyncGenerator<StreamEvent | AgentEvent> {
    // JT-05: capture the baseline immediately before the first operation that
    // can modify the workspace, so net-change attribution is correct without
    // scanning the tree for read-only work.
    if (this.jobRuntime && !this.jobRuntime.hasBaseline && this.toolCallsMayMutate()) {
      await this.jobRuntime.ensureBaseline();
    }
    yield* executeToolCalls({
      conversation: this.conversation,
      toolExecutor: this.toolExecutor,
      runtimeControl: this.runtimeControl,
      fileJournal: this.fileJournal,
      modifiedFiles: this.modifiedFiles,
      progress: this.progress,
      getTurnCount: () => this.stateStore.get().turnCount,
      toolContext: this.createToolContext(),
    });
  }

  // ── Pre-Exit Verification ──
  // Extracted to QueryEngineVerification.ts (verifyBeforeExit,
  // verifyTypeCheckBeforeExit, safety validators, gate-report mappers).
  // Tool execution moved to QueryEngineExecution.ts (executeToolCalls, 4e).

  /**
   * Check if a file read would be redundant (content unchanged since last read).
   * Returns shortened note if cached, null if fresh content should be used.
   */
  checkFileReadDedup(filePath: string, content: string): string | null {
    const cacheResult = this.fileContentCache.check(filePath, content);
    if (cacheResult !== 'fresh') {
      return `[File unchanged since turn ${cacheResult.cachedSince}: ${filePath} — use existing context.]`;
    }
    return null;
  }

  // buildApiMessages moved to QueryEngineStreaming.ts (4e).

  private createToolContext(): ToolUseContext {
    return {
      cwd: getState().cwd,
      abortController: this.abortController,
      permissions: buildPermissionContext(),
      sandbox: this.toolExecutor.getSandboxManager(),
      env: this.toolExecutor.getExecutionEnv(),
      journal: this.fileJournal,
      ...(this.activeJob ? { jobContract: this.activeJob } : {}),
      jobModifiedFiles: [...this.modifiedFiles],
      ...(this.jobGitBaseline
        ? {
            jobPreexistingStagedFiles: [...this.jobGitBaseline.stagedFiles],
            jobBaselineCommit: this.jobGitBaseline.head,
          }
        : {}),
      ...(this.budgetLeases ? { budgetLeaseLedger: this.budgetLeases } : {}),
      ...(this.leasePriceProfile ? { budgetPriceProfile: this.leasePriceProfile } : {}),
    };
  }

  // Event factories moved to QueryEngineEvents.ts (4e).

  /**
   * T7 (M2): build the task-completion acceptance report from already-tracked
   * signals (no extra LLM call) and attach it to the `agent:complete` event.
   * Best-effort disk persistence to `.kc-cli/reports/` is fire-and-forget.
   */
  private createCompleteEvent(turnCount: number, outcome?: JobOutcome | null): AgentEvent {
    let report: ReturnType<typeof buildAcceptanceReport> | undefined;
    try {
      const sessionId = this.getReportSessionId();
      const usage = this.budgetEnforcer.getSessionUsage();
      const usageTotals = this.usageAccounting.getTotals();
      report = buildAcceptanceReport({
        sessionId,
        turnCount,
        modifiedFiles: Array.from(this.modifiedFiles),
        journalEntries: this.fileJournal.list(),
        typeCheck: this.decision.lastTypeCheckGate ?? skippedGate(),
        tests: this.decision.lastTestGate ?? skippedGate(),
        auditEntries: queryOperationAudit({ sessionId }),
        tokens: {
          inputTokens: usageTotals.records > 0 ? usageTotals.inputTokens : 0,
          outputTokens: usageTotals.records > 0 ? usageTotals.outputTokens : 0,
          totalTokens: usageTotals.records > 0 ? usageTotals.totalTokens : usage.tokens,
        },
        assignments: this.experimentRuntime
          ? [...this.experimentRuntime.getAssignments()]
          : undefined,
      });
      // Optional persistence — never blocks or fails completion.
      void writeAcceptanceReport(report, getState().cwd);
    } catch {
      report = undefined;
    }
    return {
      type: 'agent:complete',
      timestamp: Date.now(),
      ...(report ? { report } : {}),
      ...(outcome ? { outcome } : {}),
    };
  }

  /** Resolve the session ID for the report, defaulting when state is absent. */
  private getReportSessionId(): string {
    try {
      return getState().sessionId;
    } catch {
      return this.stateStore.get().sessionId ?? 'unknown';
    }
  }

  private _aborted = false;

  /** Abort the current query */
  abort(reason?: string): void {
    this._aborted = true;
    this.abortController.abort(reason);
  }

  /** Check if the current query is aborted */
  isAborted(): boolean {
    return this._aborted;
  }

  /** Clear conversation history and reset state */
  clear(): void {
    this.conversation.clear();
    this.resetPerQueryState();
  }

  /**
   * M7 (round4 §6-M7): the per-query reset shared by `clear()` and
   * `restoreSession()`. Previously 13 identical reset lines existed in both
   * methods; adding a new stateful member required remembering BOTH sites or
   * a `/clear` would leave stale session state behind.
   */
  private resetPerQueryState(): void {
    this.compaction.reset();
    this.errorHandler.reset();
    this._aborted = false;
    this.steerQueue = [];
    this.followUpQueue = [];
    this.modifiedFiles.clear();
    // JT-07 / JTR-SPEC §5.5: a cleared or restored session must not inherit
    // another session's undo history. Durable job-ledger reload is JT-08/JT-09.
    this.fileJournal.clear();
    this.progress.lastModifiedTurn = 0;
    this.progress.lastProgressTurn = 0;
    this.decision.reset();
    this.planningHandler.reset();
    this.activeJob = null;
    // A cleared/restored session starts a new lineage; do not attach a parent
    // job from the previous conversation.
    this.lastJobId = null;
    this.jobGitBaseline = null;
    // JT-05/JT-06: a cleared or restored session must not reuse another job's
    // baseline, evidence or terminal outcome.
    this.jobRuntime = null;
    this.jobLedger = null;
    this.terminalStopReason = null;
    this.jobOutcomeEmitted = false;
    this.fileContentCache.invalidateAll();
    this.readHistory.clear();
    this.editHistory.clear();
    this.abortController = new AbortController();
    this.budgetEnforcer.reset();
    this.usageAccounting.reset();
    if (this.stateMachine.currentState !== 'idle') {
      this.stateMachine.forceTransitionTo('idle');
    }
  }

  /**
   * Restore session from a snapshot (e.g. loaded from disk).
   *
   * Replaces the current conversation with the snapshot's messages, resets
   * compaction cursors and internal counters, and validates that the snapshot
   * contains at minimum the first system+user message pair. On failure the
   * current session is left untouched.
   *
   * @returns The restored turnCount for UI synchronization.
   * @throws {Error} If the snapshot is missing required messages.
   */
  restoreSession(snapshot: SessionSnapshot): number {
    // Validate snapshot integrity — must have at least system + user messages
    const msgs = snapshot.messages;
    if (!msgs || msgs.length === 0) {
      throw new Error('Session snapshot is empty');
    }
    const hasSystem = msgs.some(m => m.role === 'system');
    const hasUser = msgs.some(m => m.role === 'user');
    if (!hasSystem || !hasUser) {
      throw new Error('Session snapshot is missing required system or user message');
    }

    // Reset all internal state to a clean slate (shared with clear())
    this.resetPerQueryState();

    // Replace messages via the controlled API — this also resets the
    // SessionTree active branch and recalculates the token estimate.
    this.conversation.setMessages([...msgs]);

    logger.query.info(`[QueryEngine] Session restored: ${snapshot.sessionId}, ${msgs.length} messages, turnCount=${snapshot.state.turnCount}`);
    return snapshot.state.turnCount;
  }

  // ── Dual-Queue Steering System ──

  /**
   * Enqueue a user steer message. Steer messages are injected into the
   * conversation between tool execution phases, redirecting the agent mid-turn.
   * A user steer that changes intent/patch expectation advances the active
   * JobContract revision and invalidates prior verification evidence.
   * Thread-safe: messages are queued and drained at controlled points in the loop.
   */
  steer(message: string): void {
    this.reviseActiveJobForUserSteer(message);
    this.enqueueSteer(message);
  }

  /** Queue an internal gate/policy instruction without changing the contract. */
  private enqueueSteer(message: string): void {
    this.steerQueue.push({
      role: 'user',
      content: message,
      timestamp: Date.now(),
    } as ChatMessage);
  }

  /**
   * Infer whether a user steer changes the job's authorization envelope. The
   * host owns the revision: model/tool text cannot call this path. An explicit
   * read-only steer always narrows; a widening steer can promote an inferred
   * contract to `confirmed`, but cannot override an operator pin to read-only.
   */
  private reviseActiveJobForUserSteer(message: string): void {
    const current = this.activeJob;
    if (!current) return;

    const inference = inferJobIntent(message);
    if (inference.ambiguous) return;

    const operatorPinnedReadOnly =
      this.config.jobMode === 'inspect' ||
      this.config.jobMode === 'validate' ||
      this.config.jobContractSuggestion?.intent === 'inspect' ||
      this.config.jobContractSuggestion?.intent === 'validate' ||
      this.config.jobContractSuggestion?.patchExpectation === 'must_not_change';

    let changes: import('./JobContract.js').JobContractRevision | null = null;
    if (inference.explicitReadOnly) {
      changes = { intent: 'inspect', patchExpectation: 'must_not_change', writablePaths: [] };
    } else if (inference.intent === 'modify' && !operatorPinnedReadOnly) {
      changes = {
        intent: 'modify',
        patchExpectation: inference.patchExpectation,
      };
    } else if (inference.intent === 'validate' && !operatorPinnedReadOnly) {
      changes = { intent: 'validate', patchExpectation: 'must_not_change', writablePaths: [] };
    }
    if (!changes) return;

    try {
      const next = reviseJobContract(current, changes, {
        approvedCommandIds: new Set(
          (this.config.jobCommands ?? []).map((spec) => spec.commandId),
        ),
        allowSourcePromotion: true,
      });
      if (next === current) return;
      this.activeJob = next;
      this.runtimeControl.setContractContext(next.intent, next.patchExpectation);
      this.jobRuntime?.reviseContract(next);
      logger.query.info(
        `[QueryEngine] User steer advanced job ${next.jobId} to contract revision ${next.revision}: ` +
          `intent=${next.intent} patchExpectation=${next.patchExpectation} source=${next.source}`,
      );
    } catch (error) {
      // Never widen on malformed/inconsistent steering; keep the old contract.
      logger.query.warn(
        `[QueryEngine] Steer contract revision rejected; keeping revision ${current.revision}: ` +
          `${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  /**
   * Enqueue a follow-up message. Follow-up messages are injected after the
   * current turn completes (no more tool calls), starting a new implicit turn.
   * Thread-safe: messages are queued and drained at controlled points in the loop.
   */
  followUp(message: string): void {
    this.followUpQueue.push({
      role: 'user',
      content: message,
      timestamp: Date.now(),
    } as ChatMessage);
  }

  /** Whether the steering system is enabled */
  isSteeringEnabled(): boolean {
    return this.steeringEnabled;
  }

  /** Get the current steer queue length */
  getSteerQueueLength(): number {
    return this.steerQueue.length;
  }

  /** Get the current followUp queue length */
  getFollowUpQueueLength(): number {
    return this.followUpQueue.length;
  }

  /**
   * Drain all messages from the steer queue (atomically).
   * Returns the drained messages and resets the queue.
   */
  private drainSteerQueue(): ChatMessage[] {
    if (this.steerQueue.length === 0) return [];
    const drained = this.steerQueue;
    this.steerQueue = [];
    return drained;
  }

  /**
   * Drain all messages from the followUp queue (atomically).
   * Returns the drained messages and resets the queue.
   */
  private drainFollowUpQueue(): ChatMessage[] {
    if (this.followUpQueue.length === 0) return [];
    const drained = this.followUpQueue;
    this.followUpQueue = [];
    return drained;
  }

  /** Get the current message count */
  get messageCount(): number {
    return this.conversation.messageCount;
  }

  /** Get the state machine (for testing) */
  getStateMachine(): AgentStateMachine {
    return this.stateMachine;
  }

  /** Get the state store (for testing) */
  getStateStore(): ObservableStateStore {
    return this.stateStore;
  }

  /** Expose the tool executor (for testing) */
  getToolExecutor(): ToolExecutor {
    return this.toolExecutor;
  }

  /** Expose the error handler (for testing) */
  getErrorHandler(): ErrorHandler {
    return this.errorHandler;
  }

  /** Get messages (backward compat) */
  getMessages(): ChatMessage[] {
    return this.conversation.getMessages();
  }

  /** Get memory integration (backward compat) */
  getMemoryIntegration() {
    return this.memory.getIntegration();
  }

  /** Get messages as getter (backward compat) */
  get messages(): ChatMessage[] {
    return this.conversation.getMessages();
  }

  /** Set messages (backward compat, delegates to conversation state) */
  set messages(msgs: ChatMessage[]) {
    this.conversation.setMessages(msgs);
  }

  /** Get memory integration as getter (backward compat) */
  get memoryIntegration() {
    return this.memory.getIntegration();
  }

  /** Trim messages (backward compat, delegates to conversation state) */
  trimMessages(): void {
    this.conversation.trimIfNeeded();
  }

  /** Create a new conversation branch. Returns the new branch node ID. */
  branch(): string {
    return this.conversation.branch();
  }

  /** Switch to a different branch by node ID. */
  checkout(nodeId: string): void {
    this.conversation.checkout(nodeId);
  }

  /** Get the session tree structure for visualization. */
  getTree() {
    return this.conversation.getTree();
  }

  /** Get the underlying SessionTree instance (for branch label management). */
  getSessionTree() {
    return this.conversation.getSessionTree();
  }

  /** Get the budget enforcer (for testing and UI). */
  getBudgetEnforcer(): BudgetEnforcer {
    return this.budgetEnforcer;
  }

  /** Get tracked modified files */
  getModifiedFiles(): string[] {
    return Array.from(this.modifiedFiles);
  }
}
