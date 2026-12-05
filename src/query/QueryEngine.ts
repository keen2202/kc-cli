import { logger } from '../services/infra/index.js';
import type { ChatMessage } from '../core/conversation.js';
import type { QueryEngineConfig, QueryEngineEvent } from './protocol.js';
import type { SessionSnapshot } from '../memory/protocol.js';
import type { ToolDefinition } from '../tools/protocol.js';
import { AgentStateMachine } from '../state/machine.js';
import { ObservableStateStore, createInitialState } from '../state/store.js';
import { ToolExecutor } from '../executors/toolExecutor.js';
import { FileOperationJournal } from '../state/file-operation-journal.js';
import type { AgentEvent } from '../state/types.js';
import { getState, type GlobalState } from '../bootstrap/state.js';
import { createAPIClient } from '../api/index.js';
import type { BaseApiClient, TokenUsage } from '../api/BaseApiClient.js';
import { UserProfileService } from '../services/userProfile.js';
import { PromptCacheMetrics } from '../services/observability/index.js';
import { CachePrefixService, buildCacheStrategy } from '../services/cachePrefix.js';
import { isConversationalMessage } from '../api/prompts/task-prompts.js';
import { JobLifecycle } from './JobLifecycle.js';
import { createQueryBudget, type JobBudgetGovernor } from './JobBudgetGovernor.js';
import { validateApiKey } from '../utils/api-key.js';
import type { BudgetEnforcer, BudgetLeaseLedger, PriceProfile, UsageAccounting } from '../services/budget/index.js';
import { QueryEngineReporting } from './QueryEngineReporting.js';
import { ConversationState } from './QueryEngineState.js';
import { CompactionHandler, applyPendingCompaction } from './QueryEngineCompaction.js';
import { MemoryHandler } from './QueryEngineMemory.js';
import { ErrorHandler } from './QueryEngineError.js';
import { DecisionGates, decideAfterStreaming } from './QueryEngineDecision.js';
import { afterStreamingTurn, createTurnBudget, type ProgressTracker, type TurnBudget } from './QueryEngineTurnControl.js';
import { executeTurn } from './QueryEngineExecution.js';
import { StreamingHandler } from './QueryEngineStreaming.js';

import { PlanningPhaseHandler, planningToolBlockMessage, runPlanningTurn } from './QueryEnginePlanning.js';

import { FileContentCache } from '../services/cache/FileContentCache.js';
import { ImportanceTagger } from './QueryEngineImportance.js';
import { RuntimeControlHandler, initializeExperimentRuntime, resolveRuntimeControlPolicy } from './QueryEngineRuntimeControl.js';
import type { ExperimentRuntime } from '../experiments/protocol.js';

// QueryEngineConfig moved to protocol.ts (4e); re-exported for API stability.
export type { QueryEngineConfig } from './protocol.js';

/** Overrides for the engine’s default collaborators. */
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

/** Runs jobs through planning, compaction, streaming, decision and execution. */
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
  private abortController: AbortController;

  // Cache metrics tracking (T24 phase 1: injectable, defaults preserved)
  private cacheMetrics: PromptCacheMetrics;

  private readonly streaming: StreamingHandler;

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

  private planningHandler: PlanningPhaseHandler;
  private decision: DecisionGates;

  // Conversational-query exemption: greetings/small talk skip the SWE-bench
  // machinery (phase steers, anti-abandonment, patch guarantee) so a plain
  // answer with zero tool calls completes normally. Set per submitMessage().
  private activeQueryConversational = false;

  private readonly job: JobLifecycle;

  private readonly budget: JobBudgetGovernor;
  private readonly budgetEnforcer: BudgetEnforcer;
  private readonly usageAccounting: UsageAccounting;
  private readonly runtimeControl: RuntimeControlHandler;
  private readonly reporting: QueryEngineReporting;

  constructor(config: QueryEngineConfig, tools: ToolDefinition[], deps?: Partial<QueryEngineDeps>) {
    const d = deps ?? {};
    this.config = config;
    this.abortController = new AbortController();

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

    const { enforcer, usage, governor } = createQueryBudget(config, d);
    this.budgetEnforcer = enforcer;
    this.usageAccounting = usage;
    this.budget = governor;

    // Initialize sub-modules
    this.conversation = d.conversation ?? new ConversationState({
      maxMessages: config.maxMessages,
    });
    this.compaction = d.compaction ?? new CompactionHandler();
    // Share the client and budget with memory extraction unless overridden.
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
    // @global-state Default executors are bound to the workspace of the engine's construction scope.
    this.toolExecutor = d.toolExecutor ?? new ToolExecutor(tools, getState().cwd, {
      alwaysDenyRules: rules.deny || [],
      alwaysAskRules: rules.ask || [],
      alwaysAllowRules: rules.allow || [],
    }, undefined, {
      failIfNoSandbox: config.sandboxFailIfNoSandbox,
    }, undefined, d.dynamicToolSource);

    this.job = new JobLifecycle({
      config,
      getSandboxManager: () => this.toolExecutor.getSandboxManager(),
      getExecutionEnv: () => d.jobExecutionEnv ?? this.toolExecutor.getExecutionEnv(),
      getWrittenPaths: () => [
        ...this.fileJournal.list().map(entry => entry.filePath),
        ...this.modifiedFiles,
      ],
      usageAccounting: this.usageAccounting,
      budget: this.budget,
    });

    // T1 (H1): inject the non-interactive 'ask' fail-safe policy (default 'deny').
    this.toolExecutor.setNoninteractiveAskPolicy(config.noninteractiveAskPolicy ?? 'deny');

    // Initialize user profile (level-based adaptation)
    this.userProfile = d.userProfile ?? new UserProfileService();

    // Initialize cache prefix service
    const cachePrefix = d.cachePrefix ?? new CachePrefixService(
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

    const experimentRuntime = initializeExperimentRuntime(d.experimentRuntime);
    const runtimePolicy = resolveRuntimeControlPolicy(config.runtimeControl, experimentRuntime);
    this.runtimeControl = d.runtimeControl ?? new RuntimeControlHandler(runtimePolicy);

    this.streaming = new StreamingHandler({
      config,
      conversation: this.conversation,
      cachePrefix,
      budget: this.budget,
      budgetEnforcer: this.budgetEnforcer,
      errorHandler: this.errorHandler,
      memory: this.memory,
      runtimeControl: this.runtimeControl,
      experimentRuntime,
      userProfile: this.userProfile,
      toolExecutor: this.toolExecutor,
      getApiClient: () => this.apiClient,
      getAbortSignal: () => this.abortController.signal,
      isAborted: () => this._aborted,
      abort: (reason) => this.abort(reason),
    });

    this.reporting = new QueryEngineReporting({
      conversation: this.conversation,
      stateStore: this.stateStore,
      modifiedFiles: this.modifiedFiles,
      fileJournal: this.fileJournal,
      decision: this.decision,
      budgetEnforcer: this.budgetEnforcer,
      usageAccounting: this.usageAccounting,
      experimentRuntime,
      // @global-state Completion and experiment reports follow the live session scope across resumes.
      getSessionContext: getState,
      systemPrompt: () => this.config.systemPrompt,
    });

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
    this.job.reset();
  }

  /** The contract for the current submit (null when idle). */
  getActiveJobContract() {
    return this.job.contract;
  }

  /** JT-11: normalized usage ledger for this session. */
  getUsageAccounting(): UsageAccounting {
    return this.usageAccounting;
  }

  /** JT-12: reservation ledger (null when strict-dollar bounds are unavailable). */
  getBudgetLeases(): BudgetLeaseLedger | null {
    return this.budget.ledger;
  }

  /** Submit a user message and publish the events from each query phase. */
  async *submitMessage(userMessage: string): AsyncGenerator<QueryEngineEvent> {
    this.resetForNewQuery();
    this.activeQueryConversational = isConversationalMessage(userMessage);

    // @global-state A submit starts in the caller's session, including its latest resume or mode change.
    const scope = getState();
    const contract = await this.job.start(userMessage, scope);
    this.runtimeControl.setContractContext(contract.intent, contract.patchExpectation);
    this.conversation.addUserMessage(userMessage);

    const trimmed = this.conversation.trimIfNeeded();
    if (trimmed > 0) logger.query.warn(`[QueryEngine] Message history exceeded limit, trimmed ${trimmed} messages`);

    try {
      let turnCount = 0;
      const budget = createTurnBudget(this.config, userMessage, this.activeQueryConversational, !!scope.maxTurns);
      while (!this.stateMachine.isTerminal()) {
        if (this._aborted) {
          this.stateMachine.forceTransitionTo('error');
          yield { type: 'agent:error', error: new Error('Query aborted'), recoverable: false, timestamp: Date.now() };
          yield* this.job.emitOutcome(await this.job.finalize('cancelled'));
          return;
        }

        const state = this.stateMachine.currentState;
        switch (state) {
          case 'idle': {
            const lastUser = this.conversation.findLastUserMessage();
            const conversational = lastUser?.content ? isConversationalMessage(lastUser.content) : false;
            this.stateMachine.transitionTo(this.planningHandler.isEnabled && !conversational ? 'planning' : 'compacting');
            break;
          }

          case 'planning': {
            const turns = yield* runPlanningTurn(
              this.planningHandler, this.conversation, () => this.streamingPhase(), () => this.job.contract?.intent,
            );
            if (turns !== undefined) {
              turnCount += turns;
              this.stateMachine.transitionTo('streaming');
            }
            break;
          }

          case 'compacting':
            yield* this.compactingPhase();
            this.stateMachine.transitionTo('streaming');
            break;

          case 'streaming':
            applyPendingCompaction(this.compaction, this.conversation);
            yield* this.streamingPhase();
            if (this.stateMachine.isTerminal()) break;
            yield* this.afterStreaming(++turnCount, budget, scope.cwd);
            this.stateMachine.transitionTo('deciding');
            break;

          case 'deciding': {
            const next = yield* this.decidingPhase(turnCount, budget.maxTurns, scope);
            if (next === 'streaming') {
              this.stateMachine.forceTransitionTo(next);
            } else {
              this.stateMachine.transitionTo(next);
              if (next === 'completed') yield* this.completeQuery(turnCount);
            }
            break;
          }

          case 'executing':
            yield* this.executingPhase(scope);
            if (!this.stateMachine.isTerminal()) {
              yield* this.drainSteersIntoConversation();
              this.stateMachine.transitionTo('streaming');
            }
            break;

          case 'completed':
          case 'error':
            void this.reporting.recordExperimentOutcome(state === 'completed');
            yield* this.finalizeTerminalQuery();
            return;

          default:
            throw new Error(`Unknown state: ${state}`);
        }
      }

      // Streaming may force a terminal state before the loop visits it.
      if (this.job.needsFinalization) yield* this.finalizeTerminalQuery();
    } catch (error) {
      this.stateMachine.forceTransitionTo('error');
      yield this.errorHandler.createErrorEvent(error);
      yield* this.job.emitOutcome(await this.job.finalize(this.job.stopReasonForError(error, this._aborted)));
    }
  }

  private async *completeQuery(turnCount: number): AsyncGenerator<AgentEvent> {
    this.reporting.dispatchPostTurnHooks();
    const outcome = await this.job.finalize(this.job.terminalStopReason ?? 'task_satisfied');
    void this.reporting.recordExperimentOutcome(true);
    yield this.reporting.createCompleteEvent(turnCount, outcome);
    yield* this.job.emitOutcome(outcome);
  }

  private async *finalizeTerminalQuery(): AsyncGenerator<AgentEvent> {
    const reason = this.job.terminalStopReason ??
      (this.stateMachine.currentState === 'error' ? 'execution_error' : 'task_satisfied');
    yield* this.job.emitOutcome(await this.job.finalize(reason));
  }

  private afterStreaming(turnCount: number, budget: TurnBudget, cwd: string): AsyncGenerator<AgentEvent> {
    return afterStreamingTurn({
      conversation: this.conversation,
      fileContentCache: this.fileContentCache,
      importanceTagger: this.importanceTagger,
      readHistory: this.readHistory,
      editHistory: this.editHistory,
      modifiedFiles: this.modifiedFiles,
      progress: this.progress,
      conversational: this.activeQueryConversational,
      patchExpectation: this.job.contract?.patchExpectation,
      importanceTagging: this.config.contextEfficiency?.importanceTagging ?? true,
      minTurns: this.config.minTurns || 0,
      cwd,
      steer: (message) => this.enqueueSteer(message),
    }, turnCount, budget);
  }

  /**
   * Drain steerQueue after execution and inject each steered message into the
   * conversation, emitting one `agent:steered` event per message.
   */
  private *drainSteersIntoConversation(): Generator<AgentEvent> {
    const steered = this.drainSteerQueue();
    for (const msg of steered) {
      this.conversation.addMessage(msg);
      const contract = this.job.contract;
      yield {
        type: 'agent:steered',
        message: msg,
        ...(contract ? { jobContractRevision: contract.revision } : {}),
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
  private async *compactingPhase(): AsyncGenerator<QueryEngineEvent> {
    const config = {
      contextWindow: this.config.contextWindow || 200_000,
      model: this.config.model,
      systemPrompt: this.config.systemPrompt,
      modifiedFiles: Array.from(this.modifiedFiles),
      onUsage: (usage: TokenUsage) => this.budget.recordProviderUsage('compaction', usage),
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

  private async *streamingPhase(): AsyncGenerator<QueryEngineEvent> {
    if ((yield* this.streaming.run()) === 'budget_exceeded') {
      this.job.terminalStopReason = 'budget_exceeded';
      this.stateMachine.forceTransitionTo('completed');
    }
  }

  private decidingPhase(turnCount: number, maxTurns: number, scope: Pick<GlobalState, 'cwd' | 'failToPass'>) {
    return decideAfterStreaming({
      config: this.config,
      job: this.job,
      decision: this.decision,
      conversation: this.conversation,
      conversational: this.activeQueryConversational,
      modifiedFiles: this.modifiedFiles,
      cwd: scope.cwd,
      failToPass: scope.failToPass,
      getAbortSignal: () => this.abortController.signal,
      steer: (message) => this.enqueueSteer(message),
      drainFollowUps: () => this.drainFollowUpQueue(),
    }, turnCount, maxTurns);
  }

  private executingPhase(scope: Pick<GlobalState, 'cwd' | 'permissionMode'>): AsyncGenerator<QueryEngineEvent> {
    return executeTurn({
      conversation: this.conversation,
      toolExecutor: this.toolExecutor,
      runtimeControl: this.runtimeControl,
      fileJournal: this.fileJournal,
      modifiedFiles: this.modifiedFiles,
      progress: this.progress,
      getTurnCount: () => this.stateStore.get().turnCount,
    }, this.job, this.budget, () => ({
      cwd: scope.cwd,
      abortController: this.abortController,
      permissionMode: scope.permissionMode,
    }));
  }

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
    this.job.reset(true);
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
   * Enqueue a steer message. Steer messages are injected into the conversation
   * between tool execution phases, redirecting the agent mid-turn.
   * Thread-safe: messages are queued and drained at controlled points in the loop.
   */
  steer(message: string): void {
    const contract = this.job.reviseForUserSteer(message);
    if (contract) this.runtimeControl.setContractContext(contract.intent, contract.patchExpectation);
    this.enqueueSteer(message);
  }

  /** Queue an internal instruction without revising the user's contract. */
  private enqueueSteer(message: string): void {
    this.steerQueue.push({
      role: 'user',
      content: message,
      timestamp: Date.now(),
    } as ChatMessage);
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
