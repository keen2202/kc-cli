// API client factory.
//
// This module used to be a barrel that also re-exported every client class, the
// error type, the capability registry AND `services/cachePrefix` — which made
// `api/` depend on `services/` and turned any `import { something } from
// '../api/index.js'` into a load of the whole client surface (refactor F1/F8).
//
// The only thing that genuinely belongs here is the provider→client selection.
// Import contracts from their owning modules:
//   providers/models  -> api/capabilities.js
//   client base types -> api/BaseApiClient.js
//   wire contracts    -> api/protocol.js

import { BaseApiClient } from './BaseApiClient.js';
import type { LLMRequestConfig } from './BaseApiClient.js';
import { OpenAICompatibleClient } from './OpenAICompatibleClient.js';
import { AnthropicClient } from './AnthropicClient.js';
import { OllamaClient } from './OllamaClient.js';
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

/** Re-exported for callers that only need the request shape. */
export type { LLMRequestConfig };
