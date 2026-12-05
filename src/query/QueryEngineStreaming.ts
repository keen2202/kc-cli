import { logger } from '../services/infra/index.js';
import { v4 as uuidv4 } from 'uuid';
import type { LLMRequestConfig, BaseApiClient, TokenUsage } from '../api/BaseApiClient.js';
import type { AgentEvent } from '../state/types.js';
import type { AssistantMessage, ChatMessage, ToolCall } from '../core/conversation.js';
import type { QueryEngineConfig, QueryEngineEvent } from './protocol.js';
import { textDeltaEvent, thinkingDeltaEvent, turnCompleteEvent } from './QueryEngineEvents.js';
import { buildApiMessages } from './QueryEngineMessages.js';

import { getSystemPromptAdaptation } from '../services/behavioralAdapter.js';
import { isContextOverflowError } from '../services/error-classifier.js';
import { forceTruncate, estimateTokensAfterCompaction } from '../services/compaction/functional.js';
import { buildConditionalInjection, computeSurfaceRuntime, CONDITIONAL_SURFACES } from '../api/prompts/instruction-surfaces.js';
import { KCError } from '../utils/errors.js';
import type { CachePrefixService } from '../services/cachePrefix.js';
import type { BudgetEnforcer } from '../services/budget/index.js';
import type { UserProfileService } from '../services/userProfile.js';
import type { ExperimentRuntime } from '../experiments/protocol.js';
import type { ToolExecutor } from '../executors/toolExecutor.js';
import type { ToolDefinition } from '../tools/protocol.js';
import type { JobBudgetGovernor } from './JobBudgetGovernor.js';
import type { ConversationState } from './QueryEngineState.js';
import type { ErrorHandler } from './QueryEngineError.js';
import type { MemoryHandler } from './QueryEngineMemory.js';
import type { RuntimeControlHandler } from './QueryEngineRuntimeControl.js';

export { buildApiMessages };

/** Engine hooks the stream consumer needs, passed per call. */
export interface StreamTurnDeps {
  apiClient: BaseApiClient;
  isAborted(): boolean;
  abort(reason?: string): void;
  addMessage(message: ChatMessage): void;
  /** Called once when the provider reports usage. */
  onUsage?(usage: TokenUsage): void;
}

/**
 * Consume one provider stream: map provider events to engine events, enforce
 * the global stream timeout, and append the resulting assistant message.
 */
export async function* streamLLMTurn(
  deps: StreamTurnDeps,
  requestConfig: LLMRequestConfig,
): AsyncGenerator<QueryEngineEvent> {
  let currentContent = '';
  const currentToolCalls: ToolCall[] = [];
  let turnUsage: TokenUsage | undefined;

  const STREAM_TIMEOUT_MS = parseInt(process.env.KC_STREAM_TIMEOUT_MS || '300000', 10);
  const streamTimeoutMs = Number.isFinite(STREAM_TIMEOUT_MS) && STREAM_TIMEOUT_MS > 0
    ? STREAM_TIMEOUT_MS
    : 300000;

  const timeoutId = setTimeout(() => {
    deps.abort('LLM stream timeout');
  }, streamTimeoutMs);
  timeoutId.unref?.();

  try {
    for await (const event of deps.apiClient.streamChat(requestConfig)) {
      if (deps.isAborted()) break;
      switch (event.type) {
        case 'text_delta':
          if (event.text) {
            currentContent += event.text;
            yield textDeltaEvent(event.text);
          }
          break;
        case 'thinking_delta':
          if (event.thinking) {
            yield thinkingDeltaEvent(event.thinking);
          }
          break;
        case 'tool_use':
          if (event.toolCall) {
            currentToolCalls.push(event.toolCall);
          }
          break;
        case 'error':
          if (event.error) throw event.error;
          break;
        case 'stop':
          if (event.usage) {
            // Preserve every billing line item (cache/reasoning), while keeping
            // the historical fallback total = input + output when omitted.
            turnUsage = {
              ...event.usage,
              totalTokens:
                event.usage.totalTokens
                || (event.usage.inputTokens || 0) + (event.usage.outputTokens || 0),
            };
          }
          break;
      }
    }
  } catch (error) {
    if (deps.isAborted()) {
      // Preserve the underlying cause instead of replacing it with a generic
      // message — the original reason must reach the user, not just debug logs.
      const cause = error instanceof Error ? error : new Error(String(error));
      logger.query.warn(
        `[QueryEngine] LLM stream aborted (timeout ${streamTimeoutMs / 1000}s): ${cause.message}`
      );
      throw new Error(`LLM stream aborted: ${cause.message}`, { cause });
    } else {
      throw error;
    }
  } finally {
    clearTimeout(timeoutId);
  }

  if (turnUsage) deps.onUsage?.(turnUsage);
  const assistantMsg: AssistantMessage = {
    id: uuidv4(),
    role: 'assistant',
    content: currentContent || '[stream interrupted]',
    toolCalls: currentToolCalls.length > 0 ? currentToolCalls : undefined,
    timestamp: Date.now(),
  };

  deps.addMessage(assistantMsg);
  yield turnCompleteEvent(assistantMsg, turnUsage);
}

interface StreamingHandlerDeps {
  config: QueryEngineConfig;
  conversation: ConversationState;
  cachePrefix: CachePrefixService;
  budget: JobBudgetGovernor;
  budgetEnforcer: BudgetEnforcer;
  errorHandler: ErrorHandler;
  memory: MemoryHandler;
  runtimeControl: RuntimeControlHandler;
  experimentRuntime: ExperimentRuntime | null;
  userProfile: UserProfileService;
  toolExecutor: ToolExecutor;
  getApiClient(): BaseApiClient;
  getAbortSignal(): AbortSignal;
  isAborted(): boolean;
  abort(reason?: string): void;
}

/** Prepares provider requests and owns retries, usage and the message cache. */
export class StreamingHandler {
  private apiMessagesCache: { version: number; messages: ChatMessage[] } | null = null;

  constructor(private readonly deps: StreamingHandlerDeps) {}

  async *run(): AsyncGenerator<QueryEngineEvent, 'budget_exceeded' | void> {
    const { budget, budgetEnforcer, config, conversation, errorHandler, toolExecutor } = this.deps;
    const maxRetries = 10;
    let overflowRecoveryAttempted = false;

    const estimatedTokens = conversation.getTokenEstimate();
    const budgetCheck = budgetEnforcer.checkTurnBudget(estimatedTokens);
    if (!budgetCheck.allowed) {
      logger.query.warn(`[QueryEngine] Budget exceeded: ${budgetCheck.reason}`);
      yield {
        type: 'agent:budget_exceeded',
        reason: budgetCheck.reason,
        remaining: budgetCheck.remaining,
        timestamp: Date.now(),
      } as AgentEvent;
      return 'budget_exceeded';
    }

    const tools = toolExecutor.getRegisteredTools().map(name => toolExecutor.getTool(name))
      .filter((tool): tool is ToolDefinition => tool !== undefined);
    const lastUser = conversation.findLastUserMessage();
    const memory = this.deps.memory;
    const memoryContext = lastUser && memory.isEnabled()
      ? await memory.loadRelevantMemories(lastUser.content || '', tools.slice(0, 5).map(tool => tool.name))
      : '';
    const { systemPrompt, ephemeralContent } = this.preparePrompt(tools, memoryContext);

    for (let retryAttempt = 0; retryAttempt <= maxRetries; retryAttempt++) {
      if (this.deps.isAborted()) {
        throw new Error('Query aborted during streaming');
      }
      const requestConfig: LLMRequestConfig = {
        model: config.model,
        messages: this.getApiMessages(),
        tools,
        systemPrompt,
        ephemeralContent,
        abortSignal: this.deps.getAbortSignal(),
        // JT-12: the provider-side output cap is the same bound the budget
        // reservation priced, so "worst case" is actually enforceable.
        maxTokens: config.maxOutputTokensPerRequest ?? 4096,
      };

      const leaseRequestId = budget.reserve(estimatedTokens);
      if (leaseRequestId === 'denied') {
        yield {
          type: 'agent:budget_exceeded',
          reason: 'Provider request denied by budget reservation (worst-case cost exceeds remaining budget)',
          remaining: budgetEnforcer.getRemaining(),
          timestamp: Date.now(),
        } as AgentEvent;
        return 'budget_exceeded';
      }
      budget.setActiveRequest(leaseRequestId);

      let usageRecorded = false;
      try {
        yield* streamLLMTurn(
          {
            apiClient: this.deps.getApiClient(),
            isAborted: this.deps.isAborted,
            abort: this.deps.abort,
            addMessage: (m) => conversation.addMessage(m),
            onUsage: (usage) => {
              usageRecorded = true;
              budget.recordProviderUsage('stream', usage, leaseRequestId);
            },
          },
          requestConfig,
        );
        errorHandler.recordApiSuccess();
        if (!usageRecorded) {
          budget.recordEstimatedUsage('stream', estimatedTokens, leaseRequestId);
        }
        return;
      } catch (error) {
        // The failed request may still be billed. Keep its reservation outstanding.
        if (!usageRecorded) {
          budget.recordUnknownUsage('stream', leaseRequestId);
        }
        const err = error instanceof Error ? error : new Error(String(error));

        // Shrink the transcript at most once per turn before normal retry handling.
        if (!overflowRecoveryAttempted && isContextOverflowError(err)) {
          overflowRecoveryAttempted = true;
          logger.query.warn(`[QueryEngine] Context overflow — force-truncating transcript and retrying: ${err.message}`);
          yield { type: 'agent:error', error: err, recoverable: true, timestamp: Date.now() };
          yield textDeltaEvent('\n[Context window exceeded — truncating older messages and retrying]\n');
          if (this.recoverOverflow()) continue;
        }

        const retryInfo = errorHandler.shouldRetry(err, retryAttempt);
        if (retryInfo) {
          logger.query.warn(`Streaming retry ${retryAttempt + 1}/${maxRetries} after ${retryInfo.delay}ms: ${err.message}`);
          yield { type: 'agent:error', error: err, recoverable: true, timestamp: Date.now() };
          await new Promise(resolve => setTimeout(resolve, retryInfo.delay));
          continue;
        }

        if (errorHandler.isDegradedError(err)) {
          logger.query.warn(`Degraded error in streaming: ${err.message}`);
          yield { type: 'agent:error', error: err, recoverable: true, timestamp: Date.now() };
          yield textDeltaEvent('\n[Response degraded — continuing with partial result]\n');
          return;
        }

        errorHandler.recordApiFailure(err);

        if (!errorHandler.canExecuteApi()) {
          logger.query.warn('API circuit breaker is open, skipping request');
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

  private getApiMessages(): ChatMessage[] {
    const { conversation } = this.deps;
    const version = conversation.version;
    if (this.apiMessagesCache?.version !== version) {
      this.apiMessagesCache = { version, messages: buildApiMessages(conversation.getMessages()) };
    }
    return this.apiMessagesCache.messages;
  }

  private preparePrompt(
    tools: ToolDefinition[],
    memoryContext: string,
  ): Pick<LLMRequestConfig, 'systemPrompt' | 'ephemeralContent'> {
    const { cachePrefix, config, conversation, experimentRuntime, runtimeControl, userProfile } = this.deps;
    const level = userProfile.getLevel();
    const levelAdaptation = getSystemPromptAdaptation(level, tools);

    if (!cachePrefix.isFrozen()) {
      cachePrefix.freezePrefix(config.systemPrompt || '', tools);
    }

    const systemPrompt = cachePrefix.getStableSystemPrompt();
    const ephemeral = cachePrefix.getEphemeralAugmentations(memoryContext, levelAdaptation);

    // harness-evolution T1 (H1): conditional instruction surfaces, appended as
    // the LAST system segment via the ephemeral zone (KV prefix-cache safe).
    // Gated by promptSurfaces.conditionalInjection (default off).
    let conditionalInjection = '';
    if (config.promptSurfaces?.conditionalInjection) {
      const runtime = computeSurfaceRuntime(conversation.getMessages());
      const resolveSurface = experimentRuntime
        ? (name: string, base: string) =>
            experimentRuntime.resolvePromptSurface(name, base).value
        : undefined;
      conditionalInjection = buildConditionalInjection(
        runtime,
        CONDITIONAL_SURFACES,
        resolveSurface
      );
    }
    // harness-evolution T2 (H2): drain queued runtime-control interventions
    // (empty string when the policy switch is off).
    const runtimeInjection = runtimeControl.drainPendingInjections();

    const ephemeralParts = [
      ...(ephemeral ? [ephemeral.levelAdaptation, ephemeral.memoryContext] : []),
      conditionalInjection,
      runtimeInjection,
    ].filter(Boolean);
    const ephemeralContent = ephemeralParts.length > 0 ? ephemeralParts.join('\n\n') : undefined;
    return { systemPrompt, ephemeralContent };
  }

  private recoverOverflow(): boolean {
    const { conversation } = this.deps;
    const messages = conversation.getMessagesCopy();
    const truncated = forceTruncate(messages);
    if (truncated.wasCompacted) {
      // knownTotal: running estimate minus what force-truncate dropped.
      conversation.setMessages(
        truncated.messages,
        estimateTokensAfterCompaction(conversation.getTokenEstimate(), truncated),
      );
      logger.query.info(`[QueryEngine] Overflow recovery dropped ${truncated.tokensSaved} estimated tokens`);
      return true;
    }
    if (messages.length > 1) {
      // The estimator thinks the transcript is tiny — that mismatch is
      // exactly why the overflow happened. Shrink by message count
      // instead so the retry actually changes the request.
      conversation.setMessages(messages.slice(Math.ceil(messages.length / 2)));
      logger.query.info(`[QueryEngine] Overflow recovery halved the transcript (${messages.length} -> ${Math.ceil(messages.length / 2)} messages)`);
      return true;
    }
    return false;
  }
}
