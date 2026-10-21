// Provider capability detection system
// Defines and queries the capabilities of each LLM provider and model.

import { getCacheManager } from '../services/cache/index.js';

/**
 * Provider-specific prompt caching strategy.
 * - 'explicit-breakpoints': Uses cache_control markers (Anthropic)
 * - 'auto-prefix': Relies on byte-stable prefix for automatic caching (DeepSeek)
 * - 'prompt-cache': Uses provider-specific opt-in param (OpenAI prompt_cache)
 * - 'none': No caching optimization
 */
export type CacheStrategy = 'explicit-breakpoints' | 'auto-prefix' | 'prompt-cache' | 'none';

export interface ProviderCapabilities {
  // Context limits
  maxContextWindow: number;
  maxOutputTokens: number;

  // Tool use
  supportsToolUse: boolean;
  supportsParallelToolCalls: boolean;
  supportsForcedToolUse: boolean; // tool_choice=required

  // Reasoning
  supportsThinking: boolean; // Claude thinking blocks
  supportsExtendedThinking: boolean;
  supportsChainOfThought: boolean;

  // Output control
  supportsStructuredOutput: boolean;
  supportsJsonMode: boolean;
  supportsFunctionCalling: boolean;

  // Streaming
  supportsStreaming: boolean;
  supportsStreamingToolCalls: boolean;

  // Token encoding
  tokenEncoding: 'cl100k_base' | 'o200k_base' | 'tiktoken' | 'custom';

  // Recommended defaults
  recommendedTemperature: number;
  recommendedMaxTools: number; // Max tools per request

  // Prompt caching strategy
  prefixCachingStrategy: CacheStrategy;
}

/**
 * Default capabilities for unknown providers.
 */
const DEFAULT_CAPABILITIES: ProviderCapabilities = {
  maxContextWindow: 128_000,
  maxOutputTokens: 4_096,
  supportsToolUse: false,
  supportsParallelToolCalls: false,
  supportsForcedToolUse: false,
  supportsThinking: false,
  supportsExtendedThinking: false,
  supportsChainOfThought: false,
  supportsStructuredOutput: false,
  supportsJsonMode: false,
  supportsFunctionCalling: false,
  supportsStreaming: true,
  supportsStreamingToolCalls: false,
  tokenEncoding: 'cl100k_base',
  recommendedTemperature: 0.7,
  recommendedMaxTools: 10,
  prefixCachingStrategy: 'none',
};

// ── Provider / model registry (single source of truth, audit round3 T16) ────
//
// This module is the ONLY place that declares provider/model capacity data.
// The duplicates that used to live in api/index.ts (PROVIDER_MODELS table)
// and in AnthropicClient/OpenAICompatibleClient getModelInfo() hardcoded
// tables were removed and now read from here. Do not reintroduce local
// copies — extend the tables below instead (guarded by
// capabilities-consistency.test.ts).

/**
 * Providers understood by the API client factory.
 * Derived from the PROVIDER_SPECS table (T17) — the id set is owned there;
 * this alias keeps the historical name used across the codebase.
 */
import type { ProviderId } from './provider-specs.js';
export type LLMProvider = ProviderId;

export interface ProviderModelInfo {
  default: string;
  supported: string[];
}

/**
 * Default/supported model names per provider (identity data, not capacity).
 * Capacity numbers live in PROVIDER_CAPABILITIES + MODEL_OVERRIDES below.
 */
export const PROVIDER_MODELS: Record<LLMProvider, ProviderModelInfo> = {
  'anthropic': {
    default: 'claude-sonnet-4-20250514',
    supported: ['claude-sonnet-4-20250514', 'claude-3-5-sonnet-20241022', 'claude-3-5-haiku-20241022', 'claude-3-opus-20240229', 'mimo-v2.5-pro'],
  },
  'openai': {
    default: 'gpt-4o',
    supported: ['gpt-4o', 'gpt-4o-mini', 'gpt-4-turbo', 'gpt-3.5-turbo'],
  },
  'deepseek': {
    default: 'deepseek-v4-pro',
    supported: ['deepseek-v4-pro', 'deepseek-v4-flash'],
  },
  'qwen': {
    default: 'qwen-plus',
    supported: ['qwen-turbo', 'qwen-plus', 'qwen-max', 'qwen-long'],
  },
  'glm': {
    default: 'glm-4-plus',
    supported: ['glm-4', 'glm-4-plus', 'glm-4-flash', 'glm-4-air'],
  },
  'mimo': {
    default: 'mimo-v2.5-pro',
    supported: ['mimo-v2.5-pro', 'mimo-v2.5', 'mimo-v2-flash'],
  },
  'kimi': {
    default: 'kimi-k2.6',
    supported: ['kimi-k2.6', 'kimi-k2.5', 'kimi-k2', 'kimi-k2-thinking', 'moonshot-v1-8k', 'moonshot-v1-32k', 'moonshot-v1-128k'],
  },
  'step': {
    default: 'step-3.7-flash',
    supported: ['step-3.7-flash', 'step-3.5-flash', 'step-2-16k', 'step-1-8k', 'step-1-32k', 'step-1-128k'],
  },
  'gemini': {
    default: 'gemini-2.5-pro',
    supported: [
      'gemini-2.5-pro', 'gemini-2.5-flash', 'gemini-2.5-flash-lite',
      'gemini-2.0-flash', 'gemini-2.0-flash-lite',
      'gemini-3.1-pro-preview', 'gemini-3.1-flash-lite',
      'gemini-3.5-flash',
    ],
  },
  'openai-compatible': {
    default: '',
    supported: [],
  },
  'ollama': {
    default: 'llama3',
    supported: [],
  },
};

/**
 * Resolve a requested model name against a provider's supported list,
 * falling back to the provider default with a console warning.
 */
export function resolveModel(provider: LLMProvider, requestedModel: string): string {
  const info = PROVIDER_MODELS[provider];
  if (!info) return requestedModel;

  // Open-ended providers accept any model
  if (info.supported.length === 0) {
    return requestedModel || info.default;
  }

  // Model is valid for this provider
  if (info.supported.includes(requestedModel)) {
    return requestedModel;
  }

  // Fall back to provider default
  if (requestedModel !== info.default) {
    console.warn(`Model '${requestedModel}' not supported by ${provider}, using '${info.default}'`);
  }
  return info.default;
}

/**
 * Provider-level capabilities. Model-specific overrides can be applied on top.
 */
export const PROVIDER_CAPABILITIES: Record<string, ProviderCapabilities> = {
  anthropic: {
    maxContextWindow: 200_000,
    maxOutputTokens: 8_192,
    supportsToolUse: true,
    supportsParallelToolCalls: true,
    supportsForcedToolUse: true,
    supportsThinking: true,
    supportsExtendedThinking: true,
    supportsChainOfThought: false,
    supportsStructuredOutput: false,
    supportsJsonMode: false,
    supportsFunctionCalling: false,
    supportsStreaming: true,
    supportsStreamingToolCalls: true,
    tokenEncoding: 'custom',
    recommendedTemperature: 0,
    recommendedMaxTools: 20,
    prefixCachingStrategy: 'explicit-breakpoints',
  },

  openai: {
    maxContextWindow: 128_000,
    maxOutputTokens: 16_384,
    supportsToolUse: true,
    supportsParallelToolCalls: true,
    supportsForcedToolUse: true,
    supportsThinking: false,
    supportsExtendedThinking: false,
    supportsChainOfThought: false,
    supportsStructuredOutput: true,
    supportsJsonMode: true,
    supportsFunctionCalling: true,
    supportsStreaming: true,
    supportsStreamingToolCalls: true,
    tokenEncoding: 'o200k_base',
    recommendedTemperature: 0.7,
    recommendedMaxTools: 20,
    prefixCachingStrategy: 'prompt-cache',
  },

  deepseek: {
    maxContextWindow: 128_000,
    maxOutputTokens: 8_192,
    supportsToolUse: true,
    // OpenAI-compatible wire format: multiple tool_calls per assistant message
    // are supported, so the instruction surface can encourage batching
    // independent searches (docs/specs/tool-search-efficiency-spec.md).
    supportsParallelToolCalls: true,
    supportsForcedToolUse: false,
    supportsThinking: false,
    supportsExtendedThinking: false,
    supportsChainOfThought: true,
    supportsStructuredOutput: false,
    supportsJsonMode: true,
    supportsFunctionCalling: true,
    supportsStreaming: true,
    supportsStreamingToolCalls: true,
    tokenEncoding: 'cl100k_base',
    recommendedTemperature: 0.3,
    recommendedMaxTools: 15,
    prefixCachingStrategy: 'auto-prefix',
  },

  qwen: {
    maxContextWindow: 128_000,
    maxOutputTokens: 8_192,
    supportsToolUse: true,
    supportsParallelToolCalls: true,
    supportsForcedToolUse: false,
    supportsThinking: false,
    supportsExtendedThinking: false,
    supportsChainOfThought: false,
    supportsStructuredOutput: false,
    supportsJsonMode: true,
    supportsFunctionCalling: true,
    supportsStreaming: true,
    supportsStreamingToolCalls: true,
    tokenEncoding: 'cl100k_base',
    recommendedTemperature: 0.7,
    recommendedMaxTools: 15,
    prefixCachingStrategy: 'none',
  },

  glm: {
    maxContextWindow: 128_000,
    maxOutputTokens: 4_096,
    supportsToolUse: true,
    supportsParallelToolCalls: true,
    supportsForcedToolUse: false,
    supportsThinking: false,
    supportsExtendedThinking: false,
    supportsChainOfThought: false,
    supportsStructuredOutput: false,
    supportsJsonMode: true,
    supportsFunctionCalling: true,
    supportsStreaming: true,
    supportsStreamingToolCalls: true,
    tokenEncoding: 'cl100k_base',
    recommendedTemperature: 0.7,
    recommendedMaxTools: 10,
    prefixCachingStrategy: 'none',
  },

  // OpenAI-compatible endpoints with documented parallel function calling.
  // Previously absent (fell through to DEFAULT_CAPABILITIES), which kept the
  // instruction surface on "call tools one at a time" and multiplied search
  // round-trips.
  kimi: {
    ...DEFAULT_CAPABILITIES,
    supportsToolUse: true,
    supportsParallelToolCalls: true,
    supportsForcedToolUse: false,
    supportsFunctionCalling: true,
    supportsStreamingToolCalls: true,
    supportsJsonMode: true,
    recommendedMaxTools: 15,
  },

  mimo: {
    ...DEFAULT_CAPABILITIES,
    supportsToolUse: true,
    supportsParallelToolCalls: true,
    supportsForcedToolUse: false,
    supportsFunctionCalling: true,
    supportsStreamingToolCalls: true,
    supportsJsonMode: true,
    recommendedMaxTools: 15,
  },

  step: {
    ...DEFAULT_CAPABILITIES,
    supportsToolUse: true,
    supportsParallelToolCalls: true,
    supportsForcedToolUse: false,
    supportsFunctionCalling: true,
    supportsStreamingToolCalls: true,
    supportsJsonMode: true,
    recommendedMaxTools: 15,
  },

  gemini: {
    ...DEFAULT_CAPABILITIES,
    supportsToolUse: true,
    supportsParallelToolCalls: true,
    supportsForcedToolUse: false,
    supportsFunctionCalling: true,
    supportsStreamingToolCalls: true,
    supportsJsonMode: true,
    recommendedMaxTools: 20,
  },

  ollama: {
    maxContextWindow: 32_000,
    maxOutputTokens: 4_096,
    supportsToolUse: false,
    supportsParallelToolCalls: false,
    supportsForcedToolUse: false,
    supportsThinking: false,
    supportsExtendedThinking: false,
    supportsChainOfThought: false,
    supportsStructuredOutput: false,
    supportsJsonMode: true,
    supportsFunctionCalling: false,
    supportsStreaming: true,
    supportsStreamingToolCalls: false,
    tokenEncoding: 'cl100k_base',
    recommendedTemperature: 0.8,
    recommendedMaxTools: 5,
    prefixCachingStrategy: 'none',
  },
};

/**
 * Model-specific capability overrides.
 * Key format: "provider/model"
 * Exported for the T16 consistency test (capabilities-consistency.test.ts),
 * which walks PROVIDER_MODELS ∩ MODEL_OVERRIDES to guard against drift.
 */
export const MODEL_OVERRIDES: Record<string, Partial<ProviderCapabilities>> = {
  // Anthropic models
  'anthropic/claude-sonnet-4-20250514': {
    maxContextWindow: 200_000,
    maxOutputTokens: 8_192,
    supportsExtendedThinking: true,
  },
  'anthropic/claude-3-5-sonnet-20241022': {
    maxContextWindow: 200_000,
    maxOutputTokens: 8_192,
    supportsExtendedThinking: false,
  },
  'anthropic/claude-3-5-haiku-20241022': {
    maxContextWindow: 200_000,
    maxOutputTokens: 8_192,
    supportsExtendedThinking: false,
  },
  'anthropic/claude-3-opus-20240229': {
    maxContextWindow: 200_000,
    maxOutputTokens: 4_096,
    supportsExtendedThinking: false,
  },
  // Absorbed from AnthropicClient's duplicate getModelInfo table (T16):
  // claude-3 generation sonnet/haiku cap output at 4096 (vs 8192 for 3.5+).
  'anthropic/claude-3-sonnet-20240229': {
    maxContextWindow: 200_000,
    maxOutputTokens: 4_096,
    supportsExtendedThinking: false,
  },
  'anthropic/claude-3-haiku-20240307': {
    maxContextWindow: 200_000,
    maxOutputTokens: 4_096,
    supportsExtendedThinking: false,
  },

  // OpenAI models
  'openai/gpt-4o': {
    maxContextWindow: 128_000,
    maxOutputTokens: 16_384,
    supportsStructuredOutput: true,
  },
  // Absorbed from OpenAICompatibleClient's duplicate getModelInfo table (T16):
  // classic gpt-4 has an 8K context, distinct from gpt-4-turbo/4o at 128K.
  'openai/gpt-4': {
    maxContextWindow: 8_192,
    maxOutputTokens: 8_192,
  },
  'openai/gpt-4o-mini': {
    maxContextWindow: 128_000,
    maxOutputTokens: 16_384,
    supportsStructuredOutput: true,
  },
  'openai/gpt-4-turbo': {
    maxContextWindow: 128_000,
    maxOutputTokens: 4_096,
    supportsStructuredOutput: false,
  },
  'openai/gpt-3.5-turbo': {
    maxContextWindow: 16_385,
    maxOutputTokens: 4_096,
    supportsStructuredOutput: false,
  },

  // DeepSeek models
  // Adjudication (audit round3 T16): maxContextWindow is canonical at
  // 128_000. The 131_072 value that lived in OpenAICompatibleClient.getModelInfo
  // was a binary reinterpretation (128×1024) of DeepSeek's documented "128K"
  // context length, added ad hoc (commit ccac398) after this table existed
  // (commit ff52cc5). Every other 128K-class row in this table uses decimal
  // 128_000, so the lone binary multiple was the drift. Do not change without
  // updating capabilities-consistency.test.ts.
  'deepseek/deepseek-v4-pro': {
    maxContextWindow: 128_000,
    maxOutputTokens: 8_192,
  },
  'deepseek/deepseek-v4-flash': {
    maxContextWindow: 128_000,
    maxOutputTokens: 8_192,
  },

  // Qwen models
  'qwen/qwen-max': {
    maxContextWindow: 32_000,
    maxOutputTokens: 8_192,
  },
  'qwen/qwen-plus': {
    maxContextWindow: 128_000,
    maxOutputTokens: 8_192,
  },
  'qwen/qwen-turbo': {
    maxContextWindow: 128_000,
    maxOutputTokens: 8_192,
  },
  // Absorbed from OpenAICompatibleClient's duplicate getModelInfo table (T16);
  // qwen-long is a long-context retrieval model, distinct from the 128K rows.
  'qwen/qwen-long': {
    maxContextWindow: 1_000_000,
    maxOutputTokens: 8_192,
  },

  // GLM models
  'glm/glm-4-plus': {
    maxContextWindow: 128_000,
    maxOutputTokens: 4_096,
  },
  'glm/glm-4-flash': {
    maxContextWindow: 128_000,
    maxOutputTokens: 4_096,
  },

  // Ollama models — tool support and context window are model-dependent
  'ollama/llama3': {
    maxContextWindow: 8_192,
    supportsToolUse: false,
  },
  'ollama/llama3.1': {
    maxContextWindow: 128_000,
    supportsToolUse: true,
  },
  'ollama/llama3.2': {
    maxContextWindow: 128_000,
    supportsToolUse: true,
  },
  'ollama/llama3.3': {
    maxContextWindow: 128_000,
    supportsToolUse: true,
  },
  'ollama/mistral': {
    maxContextWindow: 8_192,
    supportsToolUse: false,
  },
  'ollama/mixtral': {
    maxContextWindow: 32_768,
    supportsToolUse: true,
  },
  'ollama/qwen2': {
    maxContextWindow: 32_000,
    supportsToolUse: true,
  },
  'ollama/qwen2.5': {
    maxContextWindow: 128_000,
    supportsToolUse: true,
  },
  'ollama/gemma2': {
    maxContextWindow: 8_192,
    supportsToolUse: false,
  },
  'ollama/phi3': {
    maxContextWindow: 128_000,
    supportsToolUse: false,
  },
  'ollama/deepseek-coder': {
    maxContextWindow: 16_384,
    supportsToolUse: true,
  },
  'ollama/codellama': {
    maxContextWindow: 100_000,
    supportsToolUse: true,
  },
};

// TieredCache for merged capabilities with hit rate tracking
const capabilitiesCache = getCacheManager().getOrCreate<ProviderCapabilities>(
  'provider-capabilities', 'capability', { maxSize: 100 }
);

/**
 * Get capabilities for a provider, with optional model-specific overrides.
 * Caches merged results for repeated lookups.
 */
export function getCapabilities(provider: string, model?: string): ProviderCapabilities {
  const base = PROVIDER_CAPABILITIES[provider] ?? DEFAULT_CAPABILITIES;

  if (!model) return base;

  const cacheKey = `${provider}/${model}`;
  const cached = capabilitiesCache.get(cacheKey);
  if (cached) return cached;

  const override = MODEL_OVERRIDES[cacheKey];
  if (!override) return base;

  const merged = { ...base, ...override };
  capabilitiesCache.set(cacheKey, merged);
  return merged;
}

/**
 * Check if a provider supports a specific capability.
 */
export function hasCapability(provider: string, capability: keyof ProviderCapabilities, model?: string): boolean {
  const caps = getCapabilities(provider, model);
  const value = caps[capability];
  return typeof value === 'boolean' ? value : false;
}

/**
 * Get the max context window for a provider/model.
 */
export function getMaxContextWindow(provider: string, model?: string): number {
  return getCapabilities(provider, model).maxContextWindow;
}

// ── Static capability registry & provider/model selection (JT-20) ──────────
//
// The tables above answer "what can this provider/model do" but a caller
// cannot tell an explicit registry entry from the permissive
// DEFAULT_CAPABILITIES fallback. Trusted job readiness must not treat that
// fallback as verified capability data, so the helpers below add an explicit
// source label and keep operator-supplied declarations separate.

/**
 * Explicit source table for capability data.
 * - `registry`: shipped, statically reviewed data (not a live-provider claim).
 * - `operator`: supplied in operator configuration; NEVER marked verified.
 */
export const MODEL_CAPABILITY_SOURCES = {
  registry: {
    verified: true,
    description: 'shipped static model registry (not a live-provider verification)',
  },
  operator: {
    verified: false,
    description: 'operator-supplied declaration, unverified',
  },
} as const;

export type ModelCapabilitySource = keyof typeof MODEL_CAPABILITY_SOURCES;

/** Operator-supplied model capability declaration (custom/self-hosted models). */
export interface OperatorModelCapability {
  provider: string;
  model: string;
  supportsToolUse: boolean;
  supportsStreamingToolCalls?: boolean;
  maxContextWindow?: number;
  maxOutputTokens?: number;
}

/** A capability record with an explicit provenance label. */
export interface ModelCapabilityRecord {
  provider: string;
  model: string;
  source: ModelCapabilitySource;
  /** Only shipped registry rows can be verified; operator rows are always false. */
  verified: boolean;
  supportsToolUse: boolean;
  supportsStreamingToolCalls: boolean;
  maxContextWindow: number;
  maxOutputTokens: number;
}

function modelRegistryKey(provider: string, model: string): string {
  return `${provider}/${model}`;
}

/**
 * Model ids the registry actually declares (defaults, supported lists and
 * model-specific overrides). Anything else is "unknown capability", never
 * silently treated as the permissive provider fallback.
 */
const REGISTRY_KNOWN_MODELS: ReadonlySet<string> = new Set<string>([
  ...(Object.keys(PROVIDER_MODELS) as LLMProvider[]).flatMap((provider) => {
    const info = PROVIDER_MODELS[provider];
    const keys = info.supported.map((model) => modelRegistryKey(provider, model));
    if (info.default) keys.push(modelRegistryKey(provider, info.default));
    return keys;
  }),
  ...Object.keys(MODEL_OVERRIDES),
]);

/** Whether the shipped registry has an explicit row for provider/model. */
export function isModelKnownToRegistry(provider: string, model: string): boolean {
  if (!model) return false;
  return REGISTRY_KNOWN_MODELS.has(modelRegistryKey(provider, model));
}

function providersForModel(model: string): LLMProvider[] {
  if (!model) return [];
  return (Object.keys(PROVIDER_MODELS) as LLMProvider[]).filter((provider) => {
    const info = PROVIDER_MODELS[provider];
    return (
      info.default === model ||
      info.supported.includes(model) ||
      Object.prototype.hasOwnProperty.call(MODEL_OVERRIDES, modelRegistryKey(provider, model))
    );
  });
}

/**
 * Resolve a capability record for one provider/model, preferring the shipped
 * registry over an operator declaration. Returns `undefined` when neither
 * source knows the model — callers must fail closed for strict jobs.
 */
export function getModelCapabilityRecord(
  provider: string,
  model: string,
  operator?: OperatorModelCapability,
): ModelCapabilityRecord | undefined {
  if (!model) return undefined;
  const base = getCapabilities(provider, model);

  if (isModelKnownToRegistry(provider, model)) {
    return {
      provider,
      model,
      source: 'registry',
      verified: MODEL_CAPABILITY_SOURCES.registry.verified,
      supportsToolUse: base.supportsToolUse,
      supportsStreamingToolCalls: base.supportsStreamingToolCalls,
      maxContextWindow: base.maxContextWindow,
      maxOutputTokens: base.maxOutputTokens,
    };
  }

  if (operator && operator.provider === provider && operator.model === model) {
    return {
      provider,
      model,
      source: 'operator',
      // Never flip this to true: operator data is a declaration, not evidence.
      verified: MODEL_CAPABILITY_SOURCES.operator.verified,
      supportsToolUse: operator.supportsToolUse,
      supportsStreamingToolCalls:
        operator.supportsStreamingToolCalls ?? base.supportsStreamingToolCalls,
      maxContextWindow: operator.maxContextWindow ?? base.maxContextWindow,
      maxOutputTokens: operator.maxOutputTokens ?? base.maxOutputTokens,
    };
  }

  return undefined;
}

export type ModelSelectionSource = 'explicit' | 'configured' | 'provider-default';

export type ModelSelectionIssueCode =
  | 'unknown-provider'
  | 'provider-requires-explicit-model'
  | 'incompatible-explicit-model';

export interface ModelSelectionIssue {
  code: ModelSelectionIssueCode;
  detail: string;
  fix: string;
}

export interface ResolveProviderModelInput {
  provider: string;
  /** Model from config/CLI, before provider-compatibility handling. */
  requestedModel: string;
  /** True only when the operator explicitly selected the model (CLI/env/config layer). */
  modelExplicit: boolean;
}

export interface ModelSelection {
  provider: string;
  requestedModel: string;
  model: string;
  source: ModelSelectionSource;
  /** Set when a non-explicit model was replaced to avoid cross-provider inheritance. */
  replacedModel?: string;
  issue?: ModelSelectionIssue;
}

/**
 * Resolve the effective model for a provider.
 *
 * - An explicitly selected model is never silently rewritten; an incompatible
 *   explicit choice returns an issue so the caller can block instead.
 * - A config default inherited from another provider (the historical
 *   `KC_PROVIDER` switch bug) is replaced by the provider's known default.
 * - A provider with no known default (openai-compatible) requires an explicit
 *   model; Ollama keeps the model tag namespace open but never auto-pulls.
 */
export function resolveProviderModelSelection(
  input: ResolveProviderModelInput,
): ModelSelection {
  const provider = input.provider;
  const requestedModel = input.requestedModel?.trim() ?? '';
  const info = (PROVIDER_MODELS as Record<string, ProviderModelInfo | undefined>)[provider];

  if (!info) {
    return {
      provider,
      requestedModel,
      model: requestedModel,
      source: input.modelExplicit && requestedModel ? 'explicit' : 'configured',
      issue: {
        code: 'unknown-provider',
        detail: `Unknown provider "${provider}".`,
        fix: `Choose one of: ${Object.keys(PROVIDER_MODELS).join(', ')}.`,
      },
    };
  }

  const defaultModel = info.default?.trim() ?? '';

  if (input.modelExplicit && requestedModel) {
    if (info.supported.length > 0 && !isModelKnownToRegistry(provider, requestedModel)) {
      const owners = providersForModel(requestedModel).filter((owner) => owner !== provider);
      if (owners.length > 0) {
        return {
          provider,
          requestedModel,
          model: requestedModel,
          source: 'explicit',
          issue: {
            code: 'incompatible-explicit-model',
            detail:
              `Model "${requestedModel}" belongs to ${owners.join(', ')}, not "${provider}". ` +
              'An explicit model is never silently rewritten.',
            fix:
              `Pass --model with a ${provider} model (e.g. "${defaultModel || info.supported[0]}") ` +
              'or change the provider.',
          },
        };
      }
    }
    return { provider, requestedModel, model: requestedModel, source: 'explicit' };
  }

  if (!requestedModel) {
    if (defaultModel) {
      return { provider, requestedModel, model: defaultModel, source: 'provider-default' };
    }
    return {
      provider,
      requestedModel,
      model: '',
      source: 'configured',
      issue: {
        code: 'provider-requires-explicit-model',
        detail: `Provider "${provider}" has no known default model.`,
        fix: 'Pass --model (or set model in settings) to select one explicitly.',
      },
    };
  }

  if (isModelKnownToRegistry(provider, requestedModel)) {
    return { provider, requestedModel, model: requestedModel, source: 'configured' };
  }

  const owners = providersForModel(requestedModel).filter((owner) => owner !== provider);
  if (owners.length > 0) {
    if (defaultModel) {
      return {
        provider,
        requestedModel,
        model: defaultModel,
        source: 'provider-default',
        replacedModel: requestedModel,
      };
    }
    return {
      provider,
      requestedModel,
      model: requestedModel,
      source: 'configured',
      issue: {
        code: 'provider-requires-explicit-model',
        detail:
          `Configured model "${requestedModel}" belongs to ${owners.join(', ')} and ` +
          `provider "${provider}" has no known compatible default.`,
        fix: 'Pass --model with a model supported by this provider.',
      },
    };
  }

  // Open-ended providers (Ollama / openai-compatible) accept custom tags.
  if (info.supported.length === 0) {
    return { provider, requestedModel, model: requestedModel, source: 'configured' };
  }

  if (defaultModel) {
    return {
      provider,
      requestedModel,
      model: defaultModel,
      source: 'provider-default',
      replacedModel: requestedModel,
    };
  }

  return {
    provider,
    requestedModel,
    model: requestedModel,
    source: 'configured',
    issue: {
      code: 'provider-requires-explicit-model',
      detail: `Provider "${provider}" cannot resolve model "${requestedModel}".`,
      fix: 'Pass --model with a model supported by this provider.',
    },
  };
}
