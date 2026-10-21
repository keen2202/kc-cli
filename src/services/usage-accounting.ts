// Usage accounting (JT-11).
//
// One normalized record per provider observation. The module never fabricates
// a measured cost: unknown usage stays `unknown`, estimated usage stays
// `estimated`, and `actualCostUsd` is `null` unless a measured usage was
// priced by an explicit, versioned profile. Budget enforcement remains owned by
// `services/budget.ts`; this module only produces the facts it consumes.

import { randomUUID } from 'node:crypto';
import type { TokenUsage } from '../api/protocol.js';

export type UsageSource = 'stream' | 'chat' | 'memory-extraction' | 'compaction' | 'subagent';
export type UsageQuality = 'measured' | 'estimated' | 'unknown';

/** Normalized token line items; reasoning is a subset of output. */
export interface NormalizedUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  reasoningTokens: number;
  totalTokens: number;
}

/** Versioned price data; JT-12 owns reserve/settle leases around it. */
export interface PriceProfile {
  id: string;
  version: string;
  provider: string;
  /** Exact model id, or `*` for a provider-wide profile. */
  modelPattern: string;
  currency: 'USD';
  inputPer1k: number;
  outputPer1k: number;
  cacheReadPer1k?: number;
  cacheCreationPer1k?: number;
  /** Where the numbers came from (e.g. provider pricing page + date). */
  source: string;
  updatedAt: string;
}

export interface UsageRecord {
  requestId: string;
  provider: string;
  model: string;
  source: UsageSource;
  usage: NormalizedUsage;
  quality: UsageQuality;
  actualCostUsd: number | null;
  priceProfileId: string | null;
  priceProfileVersion: string | null;
  timestamp: number;
}

export interface RecordUsageInput {
  provider: string;
  model: string;
  source: UsageSource;
  /** Provider-reported usage; missing/invalid means `unknown`. */
  usage?: Partial<TokenUsage> | null;
  /** Used only when no provider usage exists; recorded as `estimated`. */
  estimatedTokens?: number;
  /** Explicit override for callers that know why usage is unavailable. */
  qualityOverride?: UsageQuality;
  requestId?: string;
}

export interface UsageTotals extends NormalizedUsage {
  actualCostUsd: number | null;
  costComplete: boolean;
  quality: UsageQuality;
  records: number;
  measuredRecords: number;
  estimatedRecords: number;
  unknownRecords: number;
}

function safeCount(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return 0;
  return Math.floor(value);
}

function hasMeaningfulUsage(raw: Partial<TokenUsage> | null | undefined): boolean {
  if (!raw) return false;
  return [
    raw.inputTokens,
    raw.outputTokens,
    raw.totalTokens,
    raw.cacheReadTokens,
    raw.cacheCreationTokens,
    raw.reasoningTokens,
  ].some((value) => typeof value === 'number' && Number.isFinite(value) && value > 0);
}

/**
 * Normalize one provider observation.
 *
 * Anthropic reports cache read/creation as separate billable inputs; the
 * OpenAI-compatible providers report cached tokens as a subset of the prompt,
 * so adding them again would double count. `provider` therefore decides
 * whether cache tokens extend the total.
 */
export function normalizeUsage(
  raw: Partial<TokenUsage> | null | undefined,
  provider: string,
): { usage: NormalizedUsage; quality: UsageQuality } {
  if (!hasMeaningfulUsage(raw)) {
    return {
      usage: {
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheCreationTokens: 0,
        reasoningTokens: 0,
        totalTokens: 0,
      },
      quality: 'unknown',
    };
  }

  const inputTokens = safeCount(raw?.inputTokens);
  const outputTokens = safeCount(raw?.outputTokens);
  const cacheReadTokens = safeCount(raw?.cacheReadTokens);
  const cacheCreationTokens = safeCount(raw?.cacheCreationTokens);
  const reasoningTokens = Math.min(safeCount(raw?.reasoningTokens), outputTokens);

  const reportedTotal = safeCount(raw?.totalTokens);
  const billableTotal = provider === 'anthropic'
    ? inputTokens + outputTokens + cacheReadTokens + cacheCreationTokens
    : inputTokens + outputTokens;

  return {
    usage: {
      inputTokens,
      outputTokens,
      cacheReadTokens,
      cacheCreationTokens,
      reasoningTokens,
      // Prefer the provider's own total when it is at least the billable
      // token floor; never accept a total that hides reported tokens.
      totalTokens: reportedTotal >= billableTotal ? reportedTotal : billableTotal,
    },
    quality: 'measured',
  };
}

/** Resolve an exact model profile first, then a provider-wide `*` profile. */
export function resolvePriceProfile(
  profiles: readonly PriceProfile[],
  provider: string,
  model: string,
): PriceProfile | undefined {
  return (
    profiles.find((profile) => profile.provider === provider && profile.modelPattern === model)
    ?? profiles.find((profile) => profile.provider === provider && profile.modelPattern === '*')
  );
}

function assertNonNegativeFinite(name: string, value: number): void {
  if (!Number.isFinite(value) || value < 0) {
    throw new TypeError(`price ${name} must be a finite non-negative number`);
  }
}

/** Compute actual cost from normalized usage and a versioned profile. */
export function computeCostUsd(usage: NormalizedUsage, profile: PriceProfile): number {
  assertNonNegativeFinite('inputPer1k', profile.inputPer1k);
  assertNonNegativeFinite('outputPer1k', profile.outputPer1k);
  assertNonNegativeFinite('cacheReadPer1k', profile.cacheReadPer1k ?? 0);
  assertNonNegativeFinite('cacheCreationPer1k', profile.cacheCreationPer1k ?? 0);

  const cost =
    (usage.inputTokens / 1000) * profile.inputPer1k +
    (usage.outputTokens / 1000) * profile.outputPer1k +
    (usage.cacheReadTokens / 1000) * (profile.cacheReadPer1k ?? 0) +
    (usage.cacheCreationTokens / 1000) * (profile.cacheCreationPer1k ?? 0);

  if (!Number.isFinite(cost) || cost < 0) {
    throw new TypeError('price profile produced a non-finite/negative cost');
  }
  // Keep sub-cent precision without pretending more accuracy than pricing has.
  return Math.round(cost * 1e8) / 1e8;
}

/**
 * In-memory, per-engine usage ledger. Records are idempotent by requestId so
 * one provider observation cannot be counted twice by a UI/event consumer.
 */
export class UsageAccounting {
  private readonly priceProfiles: readonly PriceProfile[];
  /**
   * JT-12: explicit profile used instead of provider/model lookup. A sub-agent
   * shares its parent's resolved profile so its spend settles against the same
   * ledger; the caller is responsible for that profile matching the child model
   * (documented limitation until per-child pricing is wired).
   */
  private readonly profileOverride: PriceProfile | null;
  private readonly records: UsageRecord[] = [];
  private readonly byRequestId = new Map<string, UsageRecord>();

  constructor(
    options: { priceProfiles?: readonly PriceProfile[]; profileOverride?: PriceProfile | null } = {},
  ) {
    this.priceProfiles = options.priceProfiles ?? [];
    this.profileOverride = options.profileOverride ?? null;
  }

  record(input: RecordUsageInput): UsageRecord {
    const requestId = input.requestId ?? `req-${randomUUID()}`;
    const existing = this.byRequestId.get(requestId);
    if (existing) return existing;

    let usage: NormalizedUsage;
    let quality: UsageQuality;

    if (input.usage && hasMeaningfulUsage(input.usage)) {
      const normalized = normalizeUsage(input.usage, input.provider);
      usage = normalized.usage;
      quality = input.qualityOverride ?? normalized.quality;
    } else if (typeof input.estimatedTokens === 'number' && input.estimatedTokens > 0) {
      const tokens = safeCount(input.estimatedTokens);
      usage = {
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheCreationTokens: 0,
        reasoningTokens: 0,
        totalTokens: tokens,
      };
      quality = input.qualityOverride ?? 'estimated';
    } else {
      usage = {
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheCreationTokens: 0,
        reasoningTokens: 0,
        totalTokens: 0,
      };
      quality = input.qualityOverride ?? 'unknown';
    }

    const profile = quality === 'measured'
      ? this.profileOverride ?? resolvePriceProfile(this.priceProfiles, input.provider, input.model)
      : undefined;
    const actualCostUsd = profile ? computeCostUsd(usage, profile) : null;

    const record: UsageRecord = {
      requestId,
      provider: input.provider,
      model: input.model,
      source: input.source,
      usage,
      quality,
      actualCostUsd,
      priceProfileId: profile?.id ?? null,
      priceProfileVersion: profile?.version ?? null,
      timestamp: Date.now(),
    };
    this.records.push(record);
    this.byRequestId.set(requestId, record);
    return record;
  }

  getRecords(): readonly UsageRecord[] {
    return [...this.records];
  }

  getTotals(): UsageTotals {
    const totals: NormalizedUsage = {
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheCreationTokens: 0,
      reasoningTokens: 0,
      totalTokens: 0,
    };
    let measuredRecords = 0;
    let estimatedRecords = 0;
    let unknownRecords = 0;
    let costComplete = this.records.length > 0;

    for (const record of this.records) {
      totals.inputTokens += record.usage.inputTokens;
      totals.outputTokens += record.usage.outputTokens;
      totals.cacheReadTokens += record.usage.cacheReadTokens;
      totals.cacheCreationTokens += record.usage.cacheCreationTokens;
      totals.reasoningTokens += record.usage.reasoningTokens;
      totals.totalTokens += record.usage.totalTokens;
      if (record.quality === 'measured') measuredRecords++;
      else if (record.quality === 'estimated') estimatedRecords++;
      else unknownRecords++;
      if (record.actualCostUsd === null) costComplete = false;
    }

    let quality: UsageQuality;
    if (this.records.length === 0 || unknownRecords > 0) quality = 'unknown';
    else if (estimatedRecords > 0) quality = 'estimated';
    else quality = 'measured';

    const actualCostUsd = costComplete
      ? this.records.reduce((sum, record) => sum + (record.actualCostUsd ?? 0), 0)
      : null;

    return {
      ...totals,
      actualCostUsd,
      costComplete,
      quality,
      records: this.records.length,
      measuredRecords,
      estimatedRecords,
      unknownRecords,
    };
  }

  reset(): void {
    this.records.length = 0;
    this.byRequestId.clear();
  }
}
