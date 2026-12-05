// Budget reservation ledger (JT-12 / JTR-SPEC §5.8).
//
// A hard dollar promise needs *reservations*, not just post-hoc token counts:
// before a request is sent, its worst-case cost is atomically taken out of the
// available balance; after the provider reports real usage, the reservation is
// settled and the difference released. All arithmetic is in integer micro-USD
// so binary floating point cannot invent or lose a fraction of a cent.
//
// Semantics that matter for correctness:
//   * reserve() is idempotent per requestId; a duplicate does not double-book.
//   * settle() is idempotent; a second call returns the first result.
//   * an operation whose real cost is unknown (`usage` missing, cancelled or
//     failed request that may still have been billed) keeps its reservation
//     outstanding — the budget is NOT refunded, and the outcome reports
//     `actualCostUsd: null` with `reservedCostUsd` covering it.
//   * a real settlement may exceed the reserved upper bound; the difference is
//     charged rather than truncated (the provider's bill is authoritative).
//   * the ledger never resets itself: a new conversation must not turn spent
//     money back into available budget. A new budget requires a new ledger.
//
// Parent/child sharing: one ledger instance is shared by a job and its
// sub-agents (single writer). Serialization is provided for durable storage and
// for a future cross-process single-writer broker; this module never reads or
// writes I/O itself.

import { logger } from '../infra/index.js';

/** Integer micro-USD (1e-6 USD). */
export type MicroUsd = number;

/** One micro-USD in USD. */
export const MICRO_USD = 1_000_000;

/** Convert USD to conservative integer micro-USD (rounds UP). */
export function toMicroUsd(usd: number): MicroUsd {
  assertFiniteNonNegative('usd amount', usd);
  const micro = Math.ceil(usd * MICRO_USD);
  if (!Number.isSafeInteger(micro)) {
    throw new RangeError(`USD amount is too large to represent safely: ${usd}`);
  }
  return micro;
}

/** Convert integer micro-USD back to USD. */
export function fromMicroUsd(micro: MicroUsd): number {
  if (!Number.isFinite(micro)) throw new TypeError(`micro-USD must be finite, got ${micro}`);
  return micro / MICRO_USD;
}

function assertFiniteNonNegative(name: string, value: number): void {
  if (!Number.isFinite(value) || value < 0) {
    throw new RangeError(`${name} must be a finite non-negative number, got ${String(value)}`);
  }
}

/** One reservation in the ledger. */
export interface BudgetReservation {
  requestId: string;
  /** Worst-case cost reserved before the request was sent (micro-USD). */
  reservedMicro: number;
  /** True once a real settlement was applied. */
  settled: boolean;
  /** Real cost charged at settlement (micro-USD); null while unresolved. */
  actualMicro: number | null;
  createdAt: number;
  settledAt?: number;
}

/** Serialized ledger state (for durable storage / hand-off). */
export interface BudgetLeaseState {
  schemaVersion: 1;
  limitMicro: number;
  spentMicro: number;
  reservations: Array<{
    requestId: string;
    reservedMicro: number;
    settled: boolean;
    actualMicro: number | null;
    createdAt: number;
    settledAt?: number;
  }>;
}

/** Snapshot for reporting. */
export interface BudgetLeaseSnapshot {
  limitUsd: number;
  spentUsd: number;
  /** Reserved but not yet settled (includes unresolved/unknown operations). */
  reservedUsd: number;
  availableUsd: number;
  reservations: number;
  unresolvedReservations: number;
}

export type ReserveResult =
  | { ok: true; reservation: BudgetReservation; alreadyReserved: boolean }
  | { ok: false; reason: string; availableUsd: number; requestedUsd: number };

export interface SettleResult {
  settled: boolean;
  /** Real cost charged (micro-USD), or null when settlement was unknown. */
  actualMicro: number | null;
  /** Amount released back to the budget (micro-USD). */
  releasedMicro: number;
  /** True when the reservation remains outstanding because cost is unknown. */
  unresolved: boolean;
}

export interface BudgetLeaseLedgerOptions {
  /** Total budget for this job/tenant (USD, finite non-negative). */
  limitUsd: number;
  /** Set true after the ledger has been persisted once. */
  now?: () => number;
}

/**
 * In-memory reservation ledger with deterministic, idempotent operations.
 * Callers own durability (see `serialize`) and sharing.
 */
export class BudgetLeaseLedger {
  private readonly limitMicro: number;
  private spentMicro = 0;
  private readonly reservations = new Map<string, BudgetReservation>();
  private readonly now: () => number;

  constructor(options: BudgetLeaseLedgerOptions) {
    this.limitMicro = toMicroUsd(options.limitUsd);
    this.now = options.now ?? Date.now;
  }

  get limitUsd(): number {
    return fromMicroUsd(this.limitMicro);
  }

  get spentUsd(): number {
    return fromMicroUsd(this.spentMicro);
  }

  /** Reserved but not settled, including unknown-cost operations. */
  get reservedMicroUsd(): number {
    let total = 0;
    for (const reservation of this.reservations.values()) {
      if (!reservation.settled) total += reservation.reservedMicro;
    }
    return total;
  }

  get availableUsd(): number {
    return fromMicroUsd(Math.max(0, this.limitMicro - this.spentMicro - this.reservedMicroUsd));
  }

  get unresolvedCount(): number {
    let count = 0;
    for (const reservation of this.reservations.values()) {
      if (!reservation.settled) count += 1;
    }
    return count;
  }

  /**
   * Reserve the worst-case cost of one request before it is sent.
   *
   * A request id may be reserved only once; repeating the call returns the
   * existing reservation without consuming budget twice (retries must reuse the
   * id or settle the previous attempt first).
   */
  reserve(requestId: string, upperBoundUsd: number): ReserveResult {
    if (typeof requestId !== 'string' || requestId.trim().length === 0) {
      throw new TypeError('requestId must be a non-empty string');
    }
    const reservedMicro = toMicroUsd(upperBoundUsd);

    const existing = this.reservations.get(requestId);
    if (existing) {
      if (existing.reservedMicro !== reservedMicro) {
        // A retry must not silently inherit a smaller reservation while the
        // caller intends to send a larger worst-case request. Refusing forces
        // the caller to settle/release or use a new request id before sending.
        return {
          ok: false,
          reason:
            `requestId "${requestId}" was already reserved for ` +
            `${fromMicroUsd(existing.reservedMicro).toFixed(6)} USD, not ` +
            `${upperBoundUsd.toFixed(6)} USD`,
          availableUsd: this.availableUsd,
          requestedUsd: upperBoundUsd,
        };
      }
      return { ok: true, reservation: { ...existing }, alreadyReserved: true };
    }

    const availableMicro = this.limitMicro - this.spentMicro - this.reservedMicroUsd;
    if (reservedMicro > availableMicro) {
      logger.services.warn('budget reservation denied', {
        requestId,
        requestedUsd: upperBoundUsd,
        availableUsd: fromMicroUsd(Math.max(0, availableMicro)),
        limitUsd: this.limitUsd,
      });
      return {
        ok: false,
        reason:
          `Reservation of ${upperBoundUsd.toFixed(6)} USD exceeds available budget ` +
          `${fromMicroUsd(Math.max(0, availableMicro)).toFixed(6)} USD ` +
          `(limit ${this.limitUsd.toFixed(6)} USD, spent ${this.spentUsd.toFixed(6)} USD)`,
        availableUsd: fromMicroUsd(Math.max(0, availableMicro)),
        requestedUsd: upperBoundUsd,
      };
    }

    const reservation: BudgetReservation = {
      requestId,
      reservedMicro,
      settled: false,
      actualMicro: null,
      createdAt: this.now(),
    };
    this.reservations.set(requestId, reservation);
    return { ok: true, reservation: { ...reservation }, alreadyReserved: false };
  }

  /**
   * Settle a reservation with the provider-reported cost.
   *
   * `actualUsd === null` means the real cost is unknown (missing usage,
   * cancelled/failed request that may still have been billed): the reservation
   * stays outstanding and the budget is not refunded.
   */
  settle(requestId: string, actualUsd: number | null): SettleResult {
    const reservation = this.reservations.get(requestId);
    if (!reservation) {
      throw new Error(`Cannot settle unknown reservation: ${requestId}`);
    }
    if (reservation.settled) {
      return {
        settled: true,
        actualMicro: reservation.actualMicro,
        releasedMicro: Math.max(0, reservation.reservedMicro - (reservation.actualMicro ?? 0)),
        unresolved: false,
      };
    }

    if (actualUsd === null) {
      // Keep it outstanding: an unknown bill must not become free budget.
      logger.services.warn('budget reservation settled as unknown', { requestId });
      return { settled: false, actualMicro: null, releasedMicro: 0, unresolved: true };
    }

    const actualMicro = toMicroUsd(actualUsd);
    this.spentMicro += actualMicro;
    reservation.settled = true;
    reservation.actualMicro = actualMicro;
    reservation.settledAt = this.now();
    return {
      settled: true,
      actualMicro,
      releasedMicro: Math.max(0, reservation.reservedMicro - actualMicro),
      unresolved: false,
    };
  }

  /**
   * Release a reservation that provably cost nothing (e.g. the request never
   * left the process). Only call when that is actually known.
   */
  release(requestId: string, reason = 'request_not_sent'): boolean {
    const reservation = this.reservations.get(requestId);
    if (!reservation || reservation.settled) return false;
    reservation.settled = true;
    reservation.actualMicro = 0;
    reservation.settledAt = this.now();
    logger.services.info('budget reservation released', { requestId, reason });
    return true;
  }

  snapshot(): BudgetLeaseSnapshot {
    const reservedMicro = this.reservedMicroUsd;
    return {
      limitUsd: this.limitUsd,
      spentUsd: this.spentUsd,
      reservedUsd: fromMicroUsd(reservedMicro),
      availableUsd: fromMicroUsd(Math.max(0, this.limitMicro - this.spentMicro - reservedMicro)),
      reservations: this.reservations.size,
      unresolvedReservations: this.unresolvedCount,
    };
  }

  /** Serialize for durable storage (schema-versioned, no secrets). */
  serialize(): BudgetLeaseState {
    return {
      schemaVersion: 1,
      limitMicro: this.limitMicro,
      spentMicro: this.spentMicro,
      reservations: [...this.reservations.values()].map((reservation) => ({ ...reservation })),
    };
  }

  /** Restore a serialized ledger (validates the schema and every amount). */
  static fromState(state: BudgetLeaseState, options: { now?: () => number } = {}): BudgetLeaseLedger {
    if (!state || state.schemaVersion !== 1) {
      throw new TypeError('BudgetLeaseLedger only supports schemaVersion 1');
    }
    if (!Number.isSafeInteger(state.limitMicro) || state.limitMicro < 0) {
      throw new RangeError('Invalid limitMicro');
    }
    if (!Number.isSafeInteger(state.spentMicro) || state.spentMicro < 0) {
      throw new RangeError('Invalid spentMicro');
    }
    if (!Array.isArray(state.reservations)) {
      throw new TypeError('Invalid reservations array');
    }
    const ledger = new BudgetLeaseLedger({
      limitUsd: fromMicroUsd(state.limitMicro),
      ...(options.now ? { now: options.now } : {}),
    });
    ledger.spentMicro = state.spentMicro;
    for (const raw of state.reservations) {
      if (
        !raw ||
        typeof raw.requestId !== 'string' ||
        raw.requestId.trim().length === 0 ||
        typeof raw.settled !== 'boolean' ||
        !Number.isSafeInteger(raw.reservedMicro) ||
        raw.reservedMicro < 0 ||
        (raw.actualMicro !== null &&
          (!Number.isSafeInteger(raw.actualMicro) || raw.actualMicro < 0)) ||
        !Number.isFinite(raw.createdAt)
      ) {
        throw new RangeError(`Invalid reservation state for ${String(raw?.requestId)}`);
      }
      if (ledger.reservations.has(raw.requestId)) {
        throw new RangeError(`Duplicate reservation id: ${raw.requestId}`);
      }
      ledger.reservations.set(raw.requestId, { ...raw });
    }
    return ledger;
  }
}

/**
 * Whether a versioned price profile can support a strict dollar promise.
 * Without a profile the provider's bill is unknown: estimates may still bound
 * spend, but cannot be presented as a measured amount.
 */
export function supportsStrictDollar(profile: { version?: string; model?: string } | null | undefined): boolean {
  return Boolean(profile && typeof profile.version === 'string' && profile.version.length > 0);
}
