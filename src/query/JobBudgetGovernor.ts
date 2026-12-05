// Per-job budget governance.
//
// QueryEngine used to own the whole reservation lifecycle inline: reserving a
// worst-case cost before each provider request, settling it with the measured
// cost, and recording every usage observation. That put money arithmetic in the
// middle of the turn state machine and made it impossible to test without
// driving a full query.
//
// This module is a pure extraction (refactor P3/T21). Behaviour is pinned by
// test/query/job-budget-characterization.test.ts, which runs unchanged before
// and after the move:
//   * a request that fits is reserved, then settled with the MEASURED cost
//   * an estimate (provider reported no usage) does NOT refund the reservation
//   * a failed request (unknown bill) does NOT refund the reservation
//   * reserve/settle are idempotent per requestId
//
// The "no refund" rules are the reason this cannot be simplified: an unknown
// bill is not a free request, and settling it as 0 would silently hand out
// unbudgeted spend.

import { v4 as uuidv4 } from 'uuid';
import { logger } from '../services/infra/index.js';
import {
  BudgetEnforcer, BudgetLeaseLedger, DEFAULT_BUDGET_CONFIG, FileBudgetLeaseLedger,
  computeCostUsd, resolvePriceProfile, UsageAccounting,
  type PriceProfile, type UsageRecord, type UsageSource,
} from '../services/budget/index.js';
import type { TokenUsage } from '../core/usage.js';
import type { QueryEngineConfig } from './protocol.js';

interface BudgetOverrides {
  budgetEnforcer?: BudgetEnforcer;
  usageAccounting?: UsageAccounting;
  budgetLeaseLedger?: BudgetLeaseLedger | null;
  leasePriceProfile?: PriceProfile | null;
}

export function createQueryBudget(config: QueryEngineConfig, overrides: BudgetOverrides) {
  const enforcer = overrides.budgetEnforcer ?? new BudgetEnforcer({
    sessionTokenLimit: config.maxBudgetUsd
      ? Math.ceil(config.maxBudgetUsd / 0.00001)
      : DEFAULT_BUDGET_CONFIG.sessionTokenLimit,
    costLimitUsd: config.maxBudgetUsd ?? null,
  });
  const usage = overrides.usageAccounting ?? new UsageAccounting({
    priceProfiles: config.usagePriceProfiles ?? [],
    ...(overrides.leasePriceProfile !== undefined ? { profileOverride: overrides.leasePriceProfile } : {}),
  });
  const leasePriceProfile = overrides.leasePriceProfile !== undefined
    ? overrides.leasePriceProfile
    : resolvePriceProfile(config.usagePriceProfiles ?? [], config.provider, config.model) ?? null;

  // An explicitly supplied ledger (including null) belongs to the caller.
  let ledger = overrides.budgetLeaseLedger;
  if (ledger === undefined && config.maxBudgetUsd !== null && leasePriceProfile) {
    try {
      const sharedPath = config.budgetLedgerPath ?? process.env.KC_BUDGET_LEDGER_FILE;
      ledger = sharedPath
        ? new FileBudgetLeaseLedger({ filePath: sharedPath, limitUsd: config.maxBudgetUsd })
        : new BudgetLeaseLedger({ limitUsd: config.maxBudgetUsd });
    } catch (error) {
      logger.query.warn(
        `[QueryEngine] Budget lease ledger unavailable: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  const governor = new JobBudgetGovernor({
    budgetLeases: ledger ?? null,
    leasePriceProfile,
    usageAccounting: usage,
    budgetEnforcer: enforcer,
    provider: config.provider,
    model: config.model,
    maxOutputTokensPerRequest: config.maxOutputTokensPerRequest,
  });
  return { enforcer, usage, governor };
}

export interface JobBudgetGovernorDeps {
  /** Reservation ledger; null when no limit or no versioned price profile. */
  budgetLeases: BudgetLeaseLedger | null;
  /** Resolved price profile used to size reservations. */
  leasePriceProfile: PriceProfile | null;
  usageAccounting: UsageAccounting;
  budgetEnforcer: BudgetEnforcer;
  provider: string;
  model: string;
  /** Bound used to price the worst case; the request's own output cap. */
  maxOutputTokensPerRequest?: number;
}

export class JobBudgetGovernor {
  private readonly deps: JobBudgetGovernorDeps;
  private activeLeaseRequestId: string | null = null;

  constructor(deps: JobBudgetGovernorDeps) {
    this.deps = deps;
  }

  /** Reservation ledger, or null when strict-dollar bounds are unavailable. */
  get ledger(): BudgetLeaseLedger | null {
    return this.deps.budgetLeases;
  }

  /** Resolved price profile backing the ledger. */
  get priceProfile(): PriceProfile | null {
    return this.deps.leasePriceProfile;
  }

  /** The reservation currently awaiting settlement, if any. */
  get activeRequestId(): string | null {
    return this.activeLeaseRequestId;
  }

  /** Mark which reservation the next settlement belongs to. */
  setActiveRequest(requestId: string | null): void {
    this.activeLeaseRequestId = requestId;
  }

  /**
   * Reserve the worst-case cost of one provider request before it is sent.
   *
   * @returns the request id to settle later, `'denied'` when the reservation
   * does not fit the budget (the request must not be sent), or `null` when no
   * strict bound is available (no price profile / no budget).
   */
  reserve(estimatedInputTokens: number): string | 'denied' | null {
    const { budgetLeases, leasePriceProfile } = this.deps;
    if (!budgetLeases || !leasePriceProfile) return null;

    const maxOutput = Math.max(1, Math.floor(this.deps.maxOutputTokensPerRequest ?? 4096));
    const upperBoundUsd = computeCostUsd(
      {
        inputTokens: Math.max(0, Math.ceil(estimatedInputTokens)),
        outputTokens: maxOutput,
        cacheReadTokens: 0,
        cacheCreationTokens: 0,
        reasoningTokens: 0,
        totalTokens: 0,
      },
      leasePriceProfile,
    );
    const requestId = `req-${uuidv4()}`;
    const reserved = budgetLeases.reserve(requestId, upperBoundUsd);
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
  settle(costUsd: number | null, requestId: string | null = this.activeLeaseRequestId): void {
    const { budgetLeases } = this.deps;
    if (!budgetLeases || !requestId) return;
    try {
      budgetLeases.settle(requestId, costUsd);
    } catch (error) {
      logger.query.warn(
        `[QueryEngine] Budget settlement failed for ${requestId}: ${error instanceof Error ? error.message : String(error)}`,
      );
    } finally {
      if (this.activeLeaseRequestId === requestId) this.activeLeaseRequestId = null;
    }
  }

  /** Keep an unobserved bill outstanding while closing the job's active handle. */
  closeActiveRequest(): void {
    const requestId = this.activeLeaseRequestId;
    if (!requestId) return;
    this.settle(null, requestId);
    logger.query.warn(
      `[QueryEngine] Provider request ${requestId} ended without usage observation; ` +
        'reservation remains outstanding',
    );
  }

  /** Record one provider observation and mirror it into the budget guard. */
  recordProviderUsage(
    source: UsageSource,
    usage: TokenUsage | null | undefined,
    requestId?: string | null,
  ): UsageRecord {
    const record = this.deps.usageAccounting.record({
      provider: this.deps.provider,
      model: this.deps.model,
      source,
      usage,
      requestId: requestId ?? `req-${uuidv4()}`,
    });
    this.deps.budgetEnforcer.recordUsage(record.usage.totalTokens, record.actualCostUsd ?? undefined);
    if (requestId) this.settle(record.actualCostUsd, requestId);
    return record;
  }

  /** Record an estimate only when the provider reported no usage. */
  recordEstimatedUsage(source: UsageSource, tokens: number, requestId?: string | null): UsageRecord {
    const record = this.deps.usageAccounting.record({
      provider: this.deps.provider,
      model: this.deps.model,
      source,
      estimatedTokens: tokens,
      requestId: requestId ?? `req-${uuidv4()}`,
    });
    this.deps.budgetEnforcer.recordUsage(record.usage.totalTokens);
    // An estimate is not a provider bill: keep the reservation outstanding.
    if (requestId) this.settle(null, requestId);
    return record;
  }

  /**
   * A failed/cancelled request may already have been billed. Keep an explicit
   * `unknown` record instead of letting the observation disappear or become 0.
   */
  recordUnknownUsage(source: UsageSource, requestId?: string | null): UsageRecord {
    const record = this.deps.usageAccounting.record({
      provider: this.deps.provider,
      model: this.deps.model,
      source,
      qualityOverride: 'unknown',
      requestId: requestId ?? `req-${uuidv4()}`,
    });
    // Unknown bill: keep the reservation outstanding rather than refunding it.
    if (requestId) this.settle(null, requestId);
    return record;
  }
}
