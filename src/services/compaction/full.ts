// Full Compaction Engine
// Priority 20 - LLM-based conversation summarization.
// Self-contained implementation that doesn't depend on the original compaction.ts.

import type { ChatMessage } from '../../query/protocol.js';
import type { CompactionEngine, CompactionContext, CompactionEngineResult } from './types.js';
import type { BaseApiClient } from '../../api/BaseApiClient.js';
import type { TokenUsage } from '../../api/protocol.js';
import { ok, err } from './types.js';
import { estimateMessageTokensArray, calculateTokensSaved } from '../../utils/tokenEstimation.js';
import { classifyApiError, getRetryDelay } from '../error-classifier.js';
import { logger } from '../logger.js';
import { withTimeout, TimeoutError } from '../../utils/async-helpers.js';
import { buildSummaryPrompt, buildFallbackSummary } from './prompts.js';

/** Default compaction timeout in milliseconds */
const DEFAULT_COMPACTION_TIMEOUT_MS = 60_000;

/** Maximum retry attempts for compaction */
const MAX_COMPACTION_RETRIES = 2;

/** Number of recent messages to preserve during full compaction */
const PRESERVE_RECENT = 6;

/** Buffer tokens to leave room for response */
const AUTOCOMPACT_BUFFER_TOKENS = 13_000;

/** Maximum output tokens for summary */
const MAX_OUTPUT_TOKENS_FOR_SUMMARY = 20_000;

/**
 * Full compaction: LLM-based conversation summarization.
 */
async function fullCompact(
  messages: ChatMessage[],
  apiClient: BaseApiClient,
  contextWindow: number,
  model: string,
  systemPrompt: string = '',
  abortSignal?: AbortSignal,
  onUsage?: (usage: TokenUsage) => void,
): Promise<{ messages: ChatMessage[]; tokensSaved: number; wasCompacted: boolean }> {
  if (messages.length <= PRESERVE_RECENT + 2) {
    return { messages, tokensSaved: 0, wasCompacted: false };
  }

  try {
    // Split messages into old (to summarize) and recent (to preserve)
    const oldMessages = messages.slice(0, -PRESERVE_RECENT);
    const recentMessages = messages.slice(-PRESERVE_RECENT);

    // Build summary prompt
    const summaryPrompt = buildSummaryPrompt(oldMessages, systemPrompt);

    // Call LLM to generate summary (no tools)
    let summaryResponse: string;
    try {
      const response = await apiClient.chat({
        model,
        messages: [{
          id: `summary_${Date.now()}`,
          role: 'user',
          content: summaryPrompt,
          timestamp: Date.now(),
        }],
        maxTokens: MAX_OUTPUT_TOKENS_FOR_SUMMARY,
        temperature: 0.3,
        stream: false,
        abortSignal,
      });
      summaryResponse = response.content;
      onUsage?.(response.usage);
    } catch {
      // If API client fails, fall back to a simple truncation summary
      summaryResponse = buildFallbackSummary(oldMessages);
    }

    // Build compacted messages
    const summaryMessage: ChatMessage = {
      id: `compact_${Date.now()}`,
      role: 'user',
      content: `<conversation_summary>\n${summaryResponse}\n</conversation_summary>`,
      timestamp: Date.now(),
    };

    const compactedMessages = [summaryMessage, ...recentMessages];
    const tokensSaved = calculateTokensSaved(messages, compactedMessages);

    return {
      messages: compactedMessages,
      tokensSaved,
      wasCompacted: true,
    };
  } catch (error) {
    // Return original messages on error
    return {
      messages,
      tokensSaved: 0,
      wasCompacted: false,
    };
  }
}

/**
 * Full compaction engine.
 * Uses LLM-based conversation summarization.
 * Includes retry logic and timeout handling.
 */
export class FullCompactionEngine implements CompactionEngine {
  readonly name = 'full';
  readonly priority = 20;

  private apiClient: BaseApiClient;
  private model: string;
  private systemPrompt: string;
  private compactionTimeoutMs: number;
  private onUsage?: (usage: TokenUsage) => void;

  constructor(
    apiClient: BaseApiClient,
    model: string,
    systemPrompt: string = '',
    timeoutMs?: number,
    onUsage?: (usage: TokenUsage) => void,
  ) {
    this.apiClient = apiClient;
    this.model = model;
    this.systemPrompt = systemPrompt;
    this.compactionTimeoutMs = this.resolveTimeout(timeoutMs);
    this.onUsage = onUsage;
  }

  canHandle(_messages: ChatMessage[], context: CompactionContext): boolean {
    // Handle when we're above 80% of the token budget
    // This allows chaining: if a lighter engine reduces tokens but not enough,
    // this engine can still run as a fallback
    return context.currentTokens > context.tokenBudget * 0.8;
  }

  async compact(messages: ChatMessage[], context: CompactionContext): Promise<CompactionEngineResult> {
    let lastError: Error | null = null;

    for (let attempt = 0; attempt <= MAX_COMPACTION_RETRIES; attempt++) {
      const abortController = new AbortController();

      try {
        // Race compaction against timeout
        const result = await withTimeout(
          fullCompact(
            messages,
            this.apiClient,
            context.tokenBudget,
            this.model,
            this.systemPrompt,
            abortController.signal,
            this.onUsage,
          ),
          this.compactionTimeoutMs,
          `Compaction timed out after ${this.compactionTimeoutMs / 1000}s`,
        ).catch(compactError => {
          // On timeout (or any error), cancel in-flight LLM call
          abortController.abort();
          throw compactError;
        });

        if (result.wasCompacted) {
          return ok({
            messages: result.messages,
            tokensSaved: result.tokensSaved,
            method: 'full',
          });
        }

        // No compaction needed
        return ok({
          messages,
          tokensSaved: 0,
          method: 'full:noop',
        });
      } catch (compactError) {
        lastError = compactError instanceof Error ? compactError : new Error(String(compactError));

        // Don't retry timeout'd summaries
        if (lastError instanceof TimeoutError) {
          logger.query.warn(`Full compaction timed out, not retrying: ${lastError.message}`);
          break;
        }

        const classified = classifyApiError(lastError);

        if (classified.retryable && attempt < MAX_COMPACTION_RETRIES) {
          const delay = classified.retryAfterMs ?? getRetryDelay(attempt);
          logger.query.warn(`Full compaction retry ${attempt + 1}/${MAX_COMPACTION_RETRIES} after ${delay}ms: ${lastError.message}`);
          await new Promise(resolve => setTimeout(resolve, delay));
          continue;
        }

        break;
      }
    }

    return err({
      code: 'FULL_COMPACTION_FAILED',
      message: lastError?.message ?? 'Unknown compaction error',
    });
  }

  /**
   * Resolve compaction timeout from environment or default.
   */
  private resolveTimeout(override?: number): number {
    if (override !== undefined && override > 0) {
      return override;
    }

    const envTimeout = parseInt(process.env.KC_COMPACTION_TIMEOUT_MS || '', 10);
    if (Number.isFinite(envTimeout) && envTimeout > 0) {
      return envTimeout;
    }

    return DEFAULT_COMPACTION_TIMEOUT_MS;
  }
}
