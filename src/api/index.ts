import { logger } from '../services/logger.js';
// API Client Factory and Index
// Creates appropriate client based on provider configuration

export { BaseApiClient, ApiError } from './BaseApiClient.js';
export type {
  LLMStreamEvent,
  TokenUsage,
  LLMRequestConfig,
  LLMResponse,
} from './BaseApiClient.js';

export { CachePrefixService, buildCacheStrategy, canonicalStringify } from '../services/cachePrefix.js';
export type { FrozenPrefix, EphemeralContent, CacheStrategy as CacheStrategyType } from '../services/cachePrefix.js';

export { OpenAICompatibleClient } from './OpenAICompatibleClient.js';
export type { OpenAICompatibleConfig } from './OpenAICompatibleClient.js';

export { AnthropicClient } from './AnthropicClient.js';
export type { AnthropicConfig } from './AnthropicClient.js';

export { OllamaClient } from './OllamaClient.js';
export type { OllamaConfig } from './OllamaClient.js';

import { BaseApiClient, LLMRequestConfig } from './BaseApiClient.js';
import { OpenAICompatibleClient } from './OpenAICompatibleClient.js';
import { AnthropicClient } from './AnthropicClient.js';
import { OllamaClient } from './OllamaClient.js';
// Single source of truth for provider/model capacity + registry data (T16).
export type { LLMProvider, ProviderModelInfo } from './capabilities.js';
export { PROVIDER_MODELS, resolveModel } from './capabilities.js';
import { resolveModel } from './capabilities.js';
import type { LLMProvider } from './capabilities.js';
import { PROVIDER_SPECS } from './provider-specs.js';

export interface APIClientFactoryConfig {
  provider: LLMProvider;
  apiKey?: string;
  baseUrl?: string;
  model: string;
}

/**
 * Create an LLM API client based on provider configuration.
 * Factory function that abstracts away provider-specific initialization.
 *
 * Provider identity data (default base URLs, key patterns) comes from the
 * PROVIDER_SPECS table (T17) — the explicit switch below only selects the
 * client CLASS, which is genuinely per-provider logic.
 */
export function createAPIClient(config: APIClientFactoryConfig): BaseApiClient {
  const { provider, apiKey, baseUrl, model } = config;

  if (!(provider in PROVIDER_SPECS)) {
    throw new Error(`Unknown LLM provider: ${provider}. Supported: ${Object.keys(PROVIDER_SPECS).join(', ')}`);
  }

  const resolvedBaseUrl = baseUrl || PROVIDER_SPECS[provider].baseUrl;
  const resolvedModel = resolveModel(provider, model);

  switch (provider) {
    case 'anthropic':
      return new AnthropicClient({
        apiKey: apiKey || '',
        baseUrl: resolvedBaseUrl,
        model: resolvedModel,
      });

    case 'ollama':
      return new OllamaClient({
        baseUrl: resolvedBaseUrl,
        model: resolvedModel,
      });

    default:
      // All remaining providers speak the OpenAI-compatible wire protocol.
      return new OpenAICompatibleClient({
        apiKey: apiKey || '',
        baseUrl: resolvedBaseUrl,
        model: resolvedModel,
        provider: provider === 'openai-compatible' ? 'openai' : provider,
      });
  }
}

