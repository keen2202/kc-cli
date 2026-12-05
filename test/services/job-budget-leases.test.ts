// JT-12 (JTR-SPEC §5.8): reservation leases for a hard dollar budget.
//
// Integer micro-USD arithmetic, idempotent reserve/settle, no refund for
// unknown-cost operations, and concurrent reservations that cannot over-book.

import { describe, it, expect } from 'vitest';
import {
  BudgetLeaseLedger,
  MICRO_USD,
  fromMicroUsd,
  supportsStrictDollar,
  toMicroUsd,
} from '../../src/services/budget/budget-leases';

describe('micro-USD arithmetic', () => {
  it('rounds conservatively upward and round-trips', () => {
    expect(toMicroUsd(0.1)).toBe(100_000);
    expect(toMicroUsd(0.0000001)).toBe(1); // rounds up: never under-reserve
    expect(fromMicroUsd(MICRO_USD)).toBe(1);
    expect(fromMicroUsd(toMicroUsd(1.234567))).toBe(1.234567);
  });

  it('rejects NaN / Infinity / negative / unsafe magnitudes', () => {
    expect(() => toMicroUsd(Number.NaN)).toThrow(RangeError);
    expect(() => toMicroUsd(Number.POSITIVE_INFINITY)).toThrow(RangeError);
    expect(() => toMicroUsd(-1)).toThrow(RangeError);
    expect(() => toMicroUsd(Number.MAX_VALUE)).toThrow(RangeError);
  });
});

describe('BudgetLeaseLedger', () => {
  it('prevents two concurrent 0.6 reservations from both passing a 1.0 budget', () => {
    const ledger = new BudgetLeaseLedger({ limitUsd: 1 });
    const first = ledger.reserve('req-a', 0.6);
    const second = ledger.reserve('req-b', 0.6);

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(false);
    if (!second.ok) {
      expect(second.availableUsd).toBeCloseTo(0.4, 6);
      expect(second.reason).toContain('exceeds available budget');
    }
    expect(ledger.availableUsd).toBeCloseTo(0.4, 6);
    expect(ledger.snapshot()).toMatchObject({
      limitUsd: 1,
      spentUsd: 0,
      reservedUsd: 0.6,
      reservations: 1,
    });
  });

  it('does not double-book an idempotent retry with the same request id', () => {
    const ledger = new BudgetLeaseLedger({ limitUsd: 1 });
    ledger.reserve('req-a', 0.7);
    const retry = ledger.reserve('req-a', 0.7);
    expect(retry.ok).toBe(true);
    if (retry.ok) expect(retry.alreadyReserved).toBe(true);
    expect(ledger.reservedMicroUsd).toBe(toMicroUsd(0.7));
  });

  it('refuses to reuse a request id with a different worst-case bound', () => {
    const ledger = new BudgetLeaseLedger({ limitUsd: 1 });
    expect(ledger.reserve('req-a', 0.5).ok).toBe(true);

    const changed = ledger.reserve('req-a', 0.8);
    expect(changed.ok).toBe(false);
    if (!changed.ok) expect(changed.reason).toContain('already reserved');
    expect(ledger.reservedMicroUsd).toBe(toMicroUsd(0.5));
  });

  it('settles once and releases the unused difference', () => {
    const ledger = new BudgetLeaseLedger({ limitUsd: 1 });
    ledger.reserve('req-a', 0.8);
    const settled = ledger.settle('req-a', 0.25);
    expect(settled).toMatchObject({ settled: true, unresolved: false });
    expect(settled.actualMicro).toBe(toMicroUsd(0.25));
    expect(settled.releasedMicro).toBe(toMicroUsd(0.55));
    expect(ledger.spentUsd).toBeCloseTo(0.25, 6);
    expect(ledger.availableUsd).toBeCloseTo(0.75, 6);

    // Re-settlement is a no-op, not a second charge.
    const again = ledger.settle('req-a', 0.25);
    expect(again.settled).toBe(true);
    expect(ledger.spentUsd).toBeCloseTo(0.25, 6);
  });

  it('charges the real cost even when it exceeds the reserved bound', () => {
    const ledger = new BudgetLeaseLedger({ limitUsd: 2 });
    ledger.reserve('req-a', 0.5);
    ledger.settle('req-a', 0.75);
    expect(ledger.spentUsd).toBeCloseTo(0.75, 6);
    expect(ledger.availableUsd).toBeCloseTo(1.25, 6);
  });

  it('keeps an unknown-cost reservation outstanding instead of refunding it', () => {
    const ledger = new BudgetLeaseLedger({ limitUsd: 1 });
    ledger.reserve('req-a', 0.9);
    const result = ledger.settle('req-a', null);

    expect(result.unresolved).toBe(true);
    expect(result.settled).toBe(false);
    expect(ledger.spentUsd).toBe(0);
    expect(ledger.availableUsd).toBeCloseTo(0.1, 6);
    expect(ledger.snapshot().unresolvedReservations).toBe(1);
  });

  it('releases only reservations that provably never cost anything', () => {
    const ledger = new BudgetLeaseLedger({ limitUsd: 1 });
    ledger.reserve('req-a', 0.5);
    expect(ledger.release('req-a')).toBe(true);
    expect(ledger.release('req-a')).toBe(false); // already released
    expect(ledger.availableUsd).toBeCloseTo(1, 6);
  });

  it('serializes and restores without increasing available budget', () => {
    const ledger = new BudgetLeaseLedger({ limitUsd: 1 });
    ledger.reserve('req-a', 0.4);
    ledger.settle('req-a', 0.3);
    ledger.reserve('req-b', 0.2); // outstanding

    const state = ledger.serialize();
    const restored = BudgetLeaseLedger.fromState(state);
    expect(restored.limitUsd).toBeCloseTo(1, 6);
    expect(restored.spentUsd).toBeCloseTo(0.3, 6);
    expect(restored.availableUsd).toBeCloseTo(0.5, 6);
    expect(restored.snapshot().unresolvedReservations).toBe(1);
  });

  it('rejects unknown reservations and invalid ids', () => {
    const ledger = new BudgetLeaseLedger({ limitUsd: 1 });
    expect(() => ledger.settle('missing', 0.1)).toThrow(/unknown reservation/);
    expect(() => ledger.reserve('', 0.1)).toThrow(TypeError);
  });

  it('rejects corrupt serialized accounting fields instead of loading them', () => {
    const ledger = new BudgetLeaseLedger({ limitUsd: 1 });
    ledger.reserve('req-a', 0.2);
    const state = ledger.serialize();

    expect(() =>
      BudgetLeaseLedger.fromState({ ...state, spentMicro: Number.NaN }),
    ).toThrow(/spentMicro/);
    expect(() =>
      BudgetLeaseLedger.fromState({
        ...state,
        reservations: [{ ...state.reservations[0]!, reservedMicro: -1 }],
      }),
    ).toThrow(/Invalid reservation/);
    expect(() =>
      BudgetLeaseLedger.fromState({
        ...state,
        reservations: [state.reservations[0]!, { ...state.reservations[0]! }],
      }),
    ).toThrow(/Duplicate reservation/);
  });

  it('never resets spent budget implicitly', () => {
    const ledger = new BudgetLeaseLedger({ limitUsd: 1 });
    ledger.reserve('req-a', 0.5);
    ledger.settle('req-a', 0.5);
    // A "new conversation" using the same ledger keeps the spend.
    expect(ledger.reserve('req-b', 1).ok).toBe(false);
  });
});

describe('supportsStrictDollar', () => {
  it('requires a versioned price profile', () => {
    expect(supportsStrictDollar(null)).toBe(false);
    expect(supportsStrictDollar({ model: 'x' })).toBe(false);
    expect(supportsStrictDollar({ version: '2026-10-01' })).toBe(true);
  });
});
