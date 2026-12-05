import { logger } from '../../services/infra/index.js';
// In-process backend for sub-agent execution
// Uses AsyncLocalStorage for async context isolation

import { AsyncLocalStorage } from 'async_hooks';
import type { SubAgentBackend } from './types.js';
import type {
  SubAgentSpawnConfig,
  SubAgentRuntime,
  SubAgentStatus,
  SpawnResult,
  SubAgentMessage,
  SubAgentResult,
  QueryEngineLike,
} from '../types.js';
import type { ToolUseContext, ToolDefinition, ToolName } from '../../tools/protocol.js';
import type { PermissionMode } from '../../permissions/protocol.js';
import type { AgentEvent } from '../../state/types.js';
import type { JobOutcome } from '../../core/job.js';
import { EventBus } from '../event-bus.js';
import {
  deriveChildPermissions,
  buildChildToolAllowList,
  createChildPermissionContext,
} from '../permission-cascader.js';
import { ResultAggregator } from '../result-aggregator.js';
import { createExecutionTrace, runWithExecutionTrace, type ExecutionTrace } from '../../services/execution-env.js';
import { createScopedState, runWithScopedState, getState } from '../../bootstrap/state.js';
import {
  BaseSubAgentBackend,
  createAgentIdCounter,
  createSubAgentRuntime,
  capMessageQueue,
  resolveTimeoutMs,
} from './backend-shared.js';
import { WorkspaceLeaseManager, WorkspaceLeaseError, type WorkspaceLease } from '../workspace-lease.js';

// Async context store for sub-agent isolation
const agentContextStore = new AsyncLocalStorage<SubAgentRuntime>();

// Cached QueryEngine class to avoid repeated dynamic import on every spawn
let CachedQueryEngine:
  | (new (
      config: Record<string, unknown>,
      tools: unknown[],
      deps?: Record<string, unknown>,
    ) => QueryEngineLike)
  | null = null;

/**
 * Reset the cached QueryEngine (for testing)
 */
export function resetCachedQueryEngine(): void {
  CachedQueryEngine = null;
}

/**
 * Get current sub-agent context from AsyncLocalStorage
 */
export function getCurrentAgentContext(): SubAgentRuntime | undefined {
  return agentContextStore.getStore();
}

/**
 * InProcessBackend - Executes sub-agents in the same process
 * with AsyncLocalStorage-based context isolation
 */
export class InProcessBackend extends BaseSubAgentBackend implements SubAgentBackend {
  readonly type = 'in_process' as const;

  private eventBus: EventBus;
  private allTools: Map<string, ToolDefinition>;
  private parentPermissionMode: PermissionMode;
  private parentCwd: string;
  private nextAgentId = createAgentIdCounter();
  /** Completed runtimes retained briefly so the report gate can resume them. */
  private completedAgents = new Map<string, SubAgentRuntime>();
  /** Parent context retained for resume() calls. */
  private parentContexts = new Map<string, ToolUseContext>();
  /** Per-agent trace reused across report follow-up turns. */
  private executionTraces = new Map<string, ExecutionTrace>();
  /** JT-10: workspace leases held by running sub-agents. */
  private leaseManager: WorkspaceLeaseManager | null;
  private workspaceLeases = new Map<string, WorkspaceLease>();
  /**
   * JT-10: enforce isolation for writing sub-agents (production). Disabled for
   * bare backend constructions/tests so legacy shared-cwd callers keep working.
   */
  private readonly enforceWorkspaceIsolation: boolean;
  /** Agent currently using the shared directory as a single writer. */
  private sharedWriterAgentId: string | null = null;

  constructor(
    eventBus: EventBus,
    allTools: ToolDefinition[],
    parentPermissionMode: PermissionMode,
    parentCwd: string,
    leaseManager?: WorkspaceLeaseManager | null,
    options: { enforceWorkspaceIsolation?: boolean } = {},
  ) {
    super();
    this.eventBus = eventBus;
    this.allTools = new Map(allTools.map((t) => [t.name, t]));
    this.parentPermissionMode = parentPermissionMode;
    this.parentCwd = parentCwd;
    this.leaseManager = leaseManager ?? null;
    this.enforceWorkspaceIsolation = options.enforceWorkspaceIsolation ?? false;
  }

  /**
   * Whether this child's filtered toolset can modify the workspace.
   * Unknown/unannotated tools are treated as write-capable (fail-safe); only
   * tools marked read-only (or on the explicit read-only list) may share.
   */
  private toolsMayWrite(tools: readonly ToolDefinition[]): boolean {
    const explicitReadOnly = new Set([
      'FileRead', 'Grep', 'Glob', 'WebFetch', 'WebSearch', 'LSP', 'Config',
      'Monitor', 'TodoWrite', 'AskUser', 'TaskList', 'TaskGet',
    ]);
    return tools.some((tool) => {
      if (explicitReadOnly.has(tool.name)) return false;
      if (!tool.isReadOnly) return true;
      try {
        return tool.isReadOnly({} as never) !== true;
      } catch {
        return true;
      }
    });
  }

  /** JT-10: only one shared-directory writer at a time. */
  private markSharedWriter(agentId: string): boolean {
    if (this.sharedWriterAgentId !== null) return false;
    this.sharedWriterAgentId = agentId;
    return true;
  }

  private releaseSharedWriter(agentId: string): void {
    if (this.sharedWriterAgentId === agentId) this.sharedWriterAgentId = null;
  }

  /** JT-10: the lease held by a sub-agent, if any. */
  getWorkspaceLease(agentId: string): WorkspaceLease | null {
    return this.workspaceLeases.get(agentId) ?? null;
  }

  /** JT-10: all leases currently held by sub-agents of this backend. */
  listWorkspaceLeases(): WorkspaceLease[] {
    return [...this.workspaceLeases.values()];
  }

  /**
   * Release a sub-agent's own lease. Retained leases (completed agents) stay on
   * disk for review until explicitly released.
   */
  async releaseWorkspaceLease(agentId: string): Promise<boolean> {
    const lease = this.workspaceLeases.get(agentId);
    if (!lease || !this.leaseManager) return false;
    const released = await this.leaseManager.release(lease.leaseId, lease.ownerToken);
    this.workspaceLeases.delete(agentId);
    return released;
  }

  /**
   * Merge a sub-agent's worktree into the parent workspace (explicit delivery).
   * Requires operator authorization; the lease stays on disk for review until
   * released.
   */
  async mergeWorkspaceLease(
    agentId: string,
    options: { authorized?: boolean } = {},
  ): Promise<import('../workspace-lease.js').MergeResult> {
    const lease = this.workspaceLeases.get(agentId);
    if (!lease || !this.leaseManager) {
      throw new Error(`No workspace lease for agent ${agentId}`);
    }
    return this.leaseManager.mergeToParent(lease, options);
  }

  /**
   * Spawn a new sub-agent
   */
  async spawn(
    config: SubAgentSpawnConfig,
    parentContext: ToolUseContext
  ): Promise<SpawnResult> {
    const agentId = this.nextAgentId(config.name);
    const startedAt = Date.now();

    try {
      // Derive child permissions
      const childPermissionMode = deriveChildPermissions(
        this.parentPermissionMode,
        config.permissions
      );

      // Build allowed tool list first: the isolation policy depends on whether
      // this child can modify the workspace.
      const parentTools = Array.from(this.allTools.keys()) as ToolName[];
      const allowedToolNames = buildChildToolAllowList(parentTools, {
        tools: config.tools,
        deniedTools: config.deniedTools,
      });
      const allowedToolNamesSet = new Set(allowedToolNames);
      const childTools = Array.from(this.allTools.values()).filter((tool) =>
        allowedToolNamesSet.has(tool.name as ToolName)
      );
      const writeCapable = this.toolsMayWrite(childTools);

      // Determine child working directory
      let childCwd = config.cwd || this.parentCwd;

      // JT-10: a writing sub-agent gets its own Git worktree lease. When the
      // workspace is not a Git repository, an enforced run allows a single
      // shared-directory writer and rejects a second one instead of silently
      // letting two writers race.
      const isolationRequested = config.workspaceIsolation === true;
      const isolationDisabled = config.workspaceIsolation === false;
      if (isolationRequested || (this.enforceWorkspaceIsolation && writeCapable && !isolationDisabled)) {
        try {
          this.leaseManager ??= new WorkspaceLeaseManager({ workspaceRoot: this.parentCwd });
          const lease = await this.leaseManager.acquire({
            jobId: `sub-${agentId}`.replace(/[^A-Za-z0-9._-]/g, '-'),
            ownerToken: `agent:${agentId}`,
            mode: 'worktree',
          });
          this.workspaceLeases.set(agentId, lease);
          childCwd = lease.worktreePath!;
        } catch (error) {
          // Match by stable code, not class identity: injected managers/tests
          // may load a different module instance of WorkspaceLeaseError.
          const code =
            (error as { code?: string }).code ??
            (error instanceof WorkspaceLeaseError ? error.code : 'worktree_create_failed');
          if (code === 'not_a_git_repo' && this.enforceWorkspaceIsolation && !isolationRequested) {
            // Non-Git workspace: exactly one writing sub-agent may use the
            // shared directory; a concurrent writer is blocked.
            if (!this.markSharedWriter(agentId)) {
              return {
                agentId,
                success: false,
                error:
                  'Workspace isolation is enforced, the workspace is not a Git repository, and ' +
                  'another writing sub-agent already uses the shared directory. ' +
                  'Wait for it to finish or run the workspace under Git.',
                queryEngine: null,
              };
            }
          } else {
            return {
              agentId,
              success: false,
              error:
                'Workspace isolation was requested but no lease could be created ' +
                `(${error instanceof Error ? error.message : String(error)}). ` +
                'A writing sub-agent will not share the parent workspace.',
              queryEngine: null,
            };
          }
        }
      } else if (this.enforceWorkspaceIsolation && writeCapable && isolationDisabled) {
        // Explicitly opted out of isolation: still never allow two writers.
        if (!this.markSharedWriter(agentId)) {
          return {
            agentId,
            success: false,
            error:
              'Workspace isolation was explicitly disabled, but another writing sub-agent is ' +
              'already using the shared directory. Serialize write agents or enable isolation.',
            queryEngine: null,
          };
        }
      }

      // @global-state Copy the parent scope before entering the isolated child scope.
      const scopedState = createScopedState(getState(), {
        cwd: childCwd,
        permissionMode: childPermissionMode,
      });

      // Create runtime (shared builder supplies abortController + counters)
      const runtime = createSubAgentRuntime(agentId, config, startedAt);

      // Store runtime
      this.activeAgents.set(agentId, runtime);
      this.parentContexts.set(agentId, parentContext);

      // Update status
      runtime.status = 'running';

      // Emit spawned event
      this.eventBus.emit(agentId, {
        type: 'agent:subagent_spawned',
        agentId,
        name: config.name,
        timestamp: Date.now(),
      });

      // Create child permission context
      const childPermissionContext = createChildPermissionContext(
        parentContext.permissions,
        childPermissionMode
      );

      // Create QueryEngine for sub-agent
      // Cache the import to avoid repeated module resolution on every spawn
      if (!CachedQueryEngine) {
        const mod = await import('../../query/QueryEngine.js');
        CachedQueryEngine = mod.QueryEngine as unknown as typeof CachedQueryEngine;
      }
      const QueryEngineClass = CachedQueryEngine!;

      // Create QueryEngine and run agent loop inside scoped state context
      // so that getState() returns the isolated child state for all operations
      // within the child agent's async execution chain.
      const queryEngine = runWithScopedState(scopedState, () => {
        const qe = new QueryEngineClass(
          {
            model: config.model || 'claude-sonnet-4-20250514',
            provider: 'anthropic',
            maxTurns: config.maxTurns || 15,
            maxBudgetUsd: null,
            systemPrompt: config.systemPrompt,
          },
          childTools,
          // JT-12: a sub-agent shares the parent's budget ledger/profile, so a
          // job cannot multiply its budget by spawning children.
          {
            ...(parentContext.budgetLeaseLedger
              ? { budgetLeaseLedger: parentContext.budgetLeaseLedger }
              : {}),
            ...(parentContext.budgetPriceProfile
              ? { leasePriceProfile: parentContext.budgetPriceProfile }
              : {}),
          },
        );

        runtime.queryEngine = qe;

        // Start agent loop asynchronously — the ALS context from runWithScopedState
        // propagates through the entire promise chain, keeping getState() scoped.
        this.runAgentLoop(runtime, parentContext, qe).catch((error) => {
          logger.orchestrator.error(`Agent ${agentId} loop error:`, error);
          runtime.status = 'failed';
          runtime.error = error;
          runtime.completedAt = Date.now();

          this.terminalGuard.emitOnce(agentId, this.eventBus, {
              type: 'agent:subagent_failed',
              agentId,
              error: error.message || String(error),
              timestamp: Date.now(),
            });
        });

        // Wire up abort controller to query engine
        runtime.abortController.signal.addEventListener('abort', () => {
          qe.abort('Sub-agent timeout or cancellation requested');
        }, { once: true });

        return qe;
      });

      return {
        agentId,
        success: true,
        queryEngine,
      };
    } catch (error) {
      // A lease acquired before a later failure must not be left dangling.
      const lease = this.workspaceLeases.get(agentId);
      if (lease && this.leaseManager) {
        try {
          await this.leaseManager.release(lease.leaseId, lease.ownerToken);
        } catch (releaseError) {
          logger.orchestrator.warn(
            `[in-process] Failed to release workspace lease ${lease.leaseId}: ` +
              `${releaseError instanceof Error ? releaseError.message : String(releaseError)}`,
          );
        }
        this.workspaceLeases.delete(agentId);
      }
      this.releaseSharedWriter(agentId);
      return {
        agentId,
        success: false,
        error: error instanceof Error ? error.message : String(error),
        queryEngine: null,
      };
    }
  }

  /**
   * Run the agent loop for a sub-agent
   */
  private async runAgentLoop(
    runtime: SubAgentRuntime,
    _parentContext: ToolUseContext,
    queryEngine: QueryEngineLike,
    promptOverride?: string,
  ): Promise<void> {
    const { config, abortController } = runtime;
    const agentId = runtime.identity.agentId;
    const executionTrace = this.executionTraces.get(agentId) ?? createExecutionTrace(config.cwd ?? this.parentCwd);
    this.executionTraces.set(agentId, executionTrace);

    // Wrap in AsyncLocalStorage for context isolation and install the bounded
    // RI-SPEC §3.3 execution trace for all tool calls in this async chain.
    await runWithExecutionTrace(executionTrace, () => agentContextStore.run(runtime, async () => {
      try {
        // Set up timeout
        const timeoutMs = resolveTimeoutMs(config.timeoutSeconds);
        const timeoutId = setTimeout(() => {
          abortController.abort();
        }, timeoutMs);

        // Submit message and collect events
        const eventGenerator = queryEngine.submitMessage(promptOverride ?? config.prompt);

        let lastAssistantMessage = '';
        let hasToolCalls = false;
        /** JT-06: child job outcome (authoritative over "loop ended"). */
        let childJobOutcome: JobOutcome | undefined;

        for await (const rawEvent of eventGenerator) {
          // Check if aborted
          if (abortController.signal.aborted) {
            break;
          }

          // Forward event to parent via EventBus
          this.eventBus.emit(agentId, rawEvent as AgentEvent);

          // Collect final message from agent-prefixed events
          const event = rawEvent as AgentEvent;
          if (event.type === 'agent:text_delta') {
            lastAssistantMessage += event.text;
          } else if (event.type === 'agent:turn_complete') {
            if (event.message?.content) {
              lastAssistantMessage = event.message.content;
            }
            if (event.message?.toolCalls && event.message.toolCalls.length > 0) {
              hasToolCalls = true;
              runtime.toolUseCount += event.message.toolCalls.length;
            }
          } else if (event.type === 'agent:tool_completed') {
            const tokensUsed = Number(event.result?.metadata?.tokensUsed) || 0;
            runtime.totalTokensUsed += tokensUsed;
          } else if (event.type === 'agent:job_outcome') {
            childJobOutcome = (event as { outcome?: JobOutcome }).outcome;
          }
        }

        clearTimeout(timeoutId);

        // Determine completion status
        const isTimedOut = abortController.signal.aborted;
        const duration = Date.now() - runtime.startedAt;

        if (isTimedOut) {
          runtime.status = 'timed_out';
          this.terminalGuard.emitOnce(agentId, this.eventBus, {
              type: 'agent:subagent_timed_out',
              agentId,
              elapsed: Math.round(duration / 1000),
              timestamp: Date.now(),
            });
        } else {
          runtime.status = 'completed';
          runtime.completedAt = Date.now();

          const result: SubAgentResult = {
            agentId,
            name: config.name,
            // JT-06: the child's job outcome outranks "the loop ended normally".
            success: childJobOutcome ? childJobOutcome.status === 'succeeded' : true,
            output: lastAssistantMessage || 'No output generated',
            toolUseCount: runtime.toolUseCount,
            totalTokensUsed: runtime.totalTokensUsed,
            duration,
            meta: {
              executionTrace,
              trace: executionTrace,
              ...(childJobOutcome ? { jobOutcome: childJobOutcome } : {}),
            },
          };

          this.terminalGuard.emitOnce(agentId, this.eventBus, {
              type: 'agent:subagent_completed',
              agentId,
              result,
              timestamp: Date.now(),
            });
        }
      } catch (error) {
        runtime.status = 'failed';
        runtime.error = error instanceof Error ? error : new Error(String(error));
        runtime.completedAt = Date.now();

        this.terminalGuard.emitOnce(agentId, this.eventBus, {
            type: 'agent:subagent_failed',
            agentId,
            error: runtime.error.message,
            timestamp: Date.now(),
          });
      } finally {
        // A report-gate follow-up may have synchronously flipped the runtime
        // back to `running` while the completion event was being dispatched.
        // Only clean up when this loop is genuinely terminal.
        if (runtime.status !== 'running') {
          this.activeAgents.delete(agentId);
          this.releaseSharedWriter(agentId);
        }
        const gated = Boolean(config.reportPolicy) ||
          (Array.isArray(config.checkpoints) && config.checkpoints.length > 0);
        if (runtime.status === 'completed' && gated) {
          // Retain just enough state for a possible follow-up resume; the
          // orchestrator releases it once the report gate reaches a verdict.
          this.completedAgents.set(agentId, runtime);
        } else if (runtime.status !== 'running') {
          this.executionTraces.delete(agentId);
          this.parentContexts.delete(agentId);
        }
      }
    }));
  }

  /**
   * Resume a completed sub-agent with one controller follow-up message. The
   * QueryEngine keeps its conversation state, so `submitMessage(message)`
   * appends the follow-up as a new user turn.
   */
  async resume(agentId: string, message: string): Promise<boolean> {
    const runtime = this.activeAgents.get(agentId) ?? this.completedAgents.get(agentId);
    const parentContext = this.parentContexts.get(agentId);
    if (!runtime?.queryEngine || !parentContext || runtime.status === 'running') {
      return false;
    }

    this.completedAgents.delete(agentId);
    this.activeAgents.set(agentId, runtime);
    runtime.status = 'running';
    runtime.completedAt = undefined;
    runtime.error = undefined;
    this.terminalGuard.reset(agentId);

    void this.runAgentLoop(runtime, parentContext, runtime.queryEngine, message);
    return true;
  }

  /**
   * Drop the runtime/trace retained for a report-gate resume. Safe to call
   * for non-gated agents (no-op).
   */
  releaseReportContext(agentId: string): void {
    this.completedAgents.delete(agentId);
    this.parentContexts.delete(agentId);
    this.executionTraces.delete(agentId);
  }

  /** Clear any retained completion state. */
  override async shutdownAll(): Promise<void> {
    await super.shutdownAll();
    this.completedAgents.clear();
    this.parentContexts.clear();
    this.executionTraces.clear();
  }

  /** Per-agent message queues for inter-agent communication */
  private messageQueues = new Map<string, Array<SubAgentMessage>>();

  /**
   * Send a message to a sub-agent via EventBus.
   * Messages are emitted as inter-agent events on the target agent's namespace
   * for async consumption, and also queued for sync polling.
   */
  async sendMessage(agentId: string, message: SubAgentMessage): Promise<void> {
    const runtime = this.activeAgents.get(agentId);
    if (!runtime) {
      throw new Error(`Agent ${agentId} not found`);
    }

    // Queue the message for sync access
    if (!this.messageQueues.has(agentId)) {
      this.messageQueues.set(agentId, []);
    }
    const queue = this.messageQueues.get(agentId)!;
    capMessageQueue(queue); // Cap queue size
    queue.push(message);

    // Emit as inter-agent event on the target agent's EventBus
    this.eventBus.emit(agentId, {
      type: 'agent:inter_agent_message',
      agentId,
      from: message.from,
      messageType: message.type,
      payload: message.payload,
      timestamp: Date.now(),
    } as unknown as AgentEvent);

    logger.orchestrator.info(
      `Message to ${agentId} from ${message.from}: type=${message.type}`
    );

    // Handle shutdown messages immediately
    if (message.type === 'shutdown') {
      await this.shutdown(agentId, false);
    }
  }

  /**
   * Drain pending messages for an agent (for polling).
   */
  drainMessages(agentId: string): SubAgentMessage[] {
    const queue = this.messageQueues.get(agentId);
    if (!queue || queue.length === 0) return [];
    const drained = [...queue];
    queue.length = 0;
    return drained;
  }

  /**
   * Shutdown a sub-agent
   */
  async shutdown(agentId: string, force = false): Promise<boolean> {
    const runtime = this.activeAgents.get(agentId);
    if (!runtime) {
      return false;
    }

    if (force) {
      runtime.abortController.abort();
      runtime.status = 'cancelled';
      runtime.completedAt = Date.now();

      this.terminalGuard.emitOnce(agentId, this.eventBus, {
          type: 'agent:subagent_cancelled',
          agentId,
          timestamp: Date.now(),
        });

      this.activeAgents.delete(agentId);
      this.releaseSharedWriter(agentId);
      return true;
    }

    // Graceful shutdown: wait for current tool to complete
    runtime.abortController.abort();
    return true;
  }

  // getStatus / listActive / shutdownAll are inherited from BaseSubAgentBackend
  // (T26: one shared implementation for both backends).
}
