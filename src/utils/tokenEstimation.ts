// Token estimation utilities - tiktoken-based with character heuristic fallback
// Provides precise token counting using js-tiktoken with LRU caching.

import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
import type { ChatMessage } from '../core/conversation.js';
import { getCacheManager } from '../services/cache/index.js';

// ESM-compatible require for lazy loading js-tiktoken (CommonJS module)
const require = createRequire(import.meta.url);

/**
 * Interface for tiktoken encoder
 */
interface TiktokenEncoder {
  encode(text: string): number[];
  free?(): void;
}

// Lazy-loaded tiktoken encoder
let encoder: TiktokenEncoder | null = null;
let encoderLoadFailed = false;

function getEncoder(): TiktokenEncoder | null {
  if (encoderLoadFailed) return null;
  if (encoder) return encoder;

  try {
    const tiktoken = require('js-tiktoken');
    encoder = tiktoken.encoding_for_model('gpt-4o') as TiktokenEncoder;
    return encoder;
  } catch {
    try {
      const tiktoken = require('js-tiktoken');
      encoder = tiktoken.get_encoding('cl100k_base') as TiktokenEncoder;
      return encoder;
    } catch {
      encoderLoadFailed = true;
      return null;
    }
  }
}

export type TokenEncoding = 'cl100k_base' | 'o200k_base' | 'tiktoken' | 'custom';

// Global token cache managed by CacheManager for unified hit rate tracking
const tokenCache = getCacheManager().getOrCreate<number>('token-estimation', 'token', { maxSize: 2000 });

/**
 * Cache-key length cutoff: texts longer than this are keyed by
 * `<length>:<sha1>` instead of the full text, so multi-KB tool outputs do not
 * bloat cache memory by being retained as Map keys.
 */
const LONG_TEXT_KEY_THRESHOLD = 1024;

function cacheKeyFor(text: string): string {
  if (text.length <= LONG_TEXT_KEY_THRESHOLD) return text;
  return `${text.length}:${createHash('sha1').update(text).digest('base64')}`;
}

/**
 * Token counter with TieredCache for LRU eviction and hit rate tracking.
 */
export class TokenCounter {
  private encoder: TiktokenEncoder | null = null;
  private provider: string;
  private model: string;
  private encoding: TokenEncoding;

  constructor(provider: string, model: string, _maxCacheSize?: number, encoding?: TokenEncoding) {
    this.provider = provider;
    this.model = model;
    this.encoding = encoding ?? this.inferEncoding(provider, model);
  }

  /**
   * Count tokens in a text string.
   */
  count(text: string): number {
    if (!text || text.length === 0) return 0;

    // Check managed TieredCache (with automatic LRU eviction and hit tracking)
    const cacheKey = cacheKeyFor(text);
    const cached = tokenCache.get(cacheKey);
    if (cached !== undefined) return cached;

    // Get encoder
    if (!this.encoder) {
      this.encoder = this.getEncoder();
    }

    let result: number;
    if (this.encoder) {
      try {
        result = this.encoder.encode(text).length;
      } catch {
        result = this.heuristicCount(text);
      }
    } else {
      result = this.heuristicCount(text);
    }

    tokenCache.set(cacheKey, result);
    return result;
  }

  /**
   * Count tokens in a message array.
   */
  countMessages(messages: ChatMessage[]): number {
    return messages.reduce((total, msg) => total + this.countMessage(msg), 0);
  }

  /**
   * Count tokens in a single message.
   */
  countMessage(message: ChatMessage): number {
    let tokens = 4; // Role overhead

    if (message.content) {
      tokens += this.count(message.content);
    }

    if (message.toolCalls && message.toolCalls.length > 0) {
      for (const toolCall of message.toolCalls) {
        tokens += 10; // Structural overhead
        tokens += this.count(JSON.stringify(toolCall.input || {}));
      }
    }

    if (message.toolResults && message.toolResults.length > 0) {
      for (const result of message.toolResults) {
        tokens += 10; // Structural overhead
        tokens += this.count(result.output || '');
      }
    }

    return tokens;
  }

  /**
   * Clear the cache.
   */
  clearCache(): void {
    tokenCache.clear();
  }

  private getEncoder(): TiktokenEncoder | null {
    try {
      const tiktoken = require('js-tiktoken');
      // Use encoding from capabilities if available
      if (this.encoding === 'o200k_base') {
        return tiktoken.get_encoding('o200k_base') as TiktokenEncoder;
      }
      if (this.encoding === 'cl100k_base') {
        return tiktoken.get_encoding('cl100k_base') as TiktokenEncoder;
      }
      // For 'custom' or 'tiktoken', try model-specific first
      try {
        return tiktoken.encoding_for_model(this.model) as TiktokenEncoder;
      } catch {
        return tiktoken.get_encoding('cl100k_base') as TiktokenEncoder;
      }
    } catch {
      return null;
    }
  }

  /**
   * Infer the best encoding from provider and model names.
   */
  private inferEncoding(provider: string, model: string): TokenEncoding {
    // Anthropic uses its own tokenizer, but cl100k is a reasonable approximation
    if (provider === 'anthropic') return 'cl100k_base';
    // GPT-4o and newer OpenAI models use o200k
    if (provider === 'openai' && (model.includes('gpt-4o') || model.includes('o1') || model.includes('o3'))) return 'o200k_base';
    // Default to cl100k for most models
    return 'cl100k_base';
  }

  private heuristicCount(text: string): number {
    return Math.ceil(((text.length + 3) / 4) * (4 / 3));
  }
}

// Singleton instance for backward compatibility
let defaultCounter: TokenCounter | null = null;

function getDefaultCounter(): TokenCounter {
  if (!defaultCounter) {
    defaultCounter = new TokenCounter('openai', 'gpt-4o');
  }
  return defaultCounter;
}

/**
 * Count tokens in a text string using tiktoken (exact count).
 * Falls back to character heuristic if tiktoken is unavailable.
 */
export function countTokens(text: string): number {
  return getDefaultCounter().count(text);
}

/**
 * Estimate tokens in a text string (alias for countTokens).
 */
export function estimateTokens(text: string): number {
  return countTokens(text);
}

/**
 * Estimate tokens in a single message including role and content overhead.
 */
export function estimateMessageTokens(message: ChatMessage): number {
  return getDefaultCounter().countMessage(message);
}

/**
 * Estimate total tokens in a message array.
 */
export function estimateMessageTokensArray(messages: ChatMessage[]): number {
  return getDefaultCounter().countMessages(messages);
}

/**
 * Estimate tokens for a tool call input.
 */
export function estimateToolCallTokens(input: Record<string, unknown>): number {
  return countTokens(JSON.stringify(input));
}

/**
 * Estimate tokens for a tool result output.
 */
export function estimateToolResultTokens(output: string): number {
  return countTokens(output);
}

/**
 * Calculate tokens saved by compaction.
 */
export function calculateTokensSaved(before: ChatMessage[], after: ChatMessage[]): number {
  return estimateMessageTokensArray(before) - estimateMessageTokensArray(after);
}

/**
 * Estimate token savings from importance-aware compaction.
 * Returns rough estimate of tokens saved vs. uniform compaction.
 */
export function estimateCompactionSavings(
  totalTurns: number,
  keyFindingsCount: number,
  failedAttemptsCount: number,
  explorationCount: number
): { savedTokens: number; savingsPercent: number } {
  // Assume ~2K tokens per turn on average
  const AVG_TOKENS_PER_TURN = 2000;
  const totalTokens = totalTurns * AVG_TOKENS_PER_TURN;

  // Without importance tagging: compact everything uniformly after 15 turns
  // ~50% compaction ratio
  const uniformSavings = Math.max(0, (totalTurns - 15)) * AVG_TOKENS_PER_TURN * 0.5;

  // With importance tagging:
  // - key_findings: 0% compaction (preserved)
  // - failed_attempts after 3 turns: 90% compaction
  // - exploration after 10 turns: 60% compaction
  const failedSavings = Math.max(0, failedAttemptsCount - 3) * AVG_TOKENS_PER_TURN * 0.9;
  const explorationSavings = Math.max(0, explorationCount - 10) * AVG_TOKENS_PER_TURN * 0.6;
  const taggedSavings = failedSavings + explorationSavings;

  const savingsDelta = taggedSavings - uniformSavings;
  const savingsPercent = totalTokens > 0 ? (savingsDelta / totalTokens) * 100 : 0;

  return {
    savedTokens: Math.max(0, Math.round(savingsDelta)),
    savingsPercent: Math.round(savingsPercent * 10) / 10,
  };
}

/**
 * Free tiktoken encoder resources (for graceful shutdown).
 */
export function disposeTokenizer(): void {
  if (encoder && typeof encoder.free === 'function') {
    encoder.free();
  }
  encoder = null;
  if (defaultCounter) {
    defaultCounter.clearCache();
  }
}
