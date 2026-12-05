// JT-12: cross-process budget reservation ledger.
//
// Two ledgers pointing at the same file must behave as one budget: reservations
// made by one process are visible (and enforced) in the other, settlement is
// shared, and a crashed lock holder is reclaimed without bypassing a live one.

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  FileBudgetLeaseLedger,
  FileBudgetLeaseError,
} from '../../src/services/budget/budget-ledger-file';

let dir: string;
let file: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kc-budget-file-'));
  file = path.join(dir, 'budget.json');
});

afterEach(() => {
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  } catch {
    /* best-effort */
  }
});

function ledger(limitUsd = 10, options: Record<string, unknown> = {}): FileBudgetLeaseLedger {
  return new FileBudgetLeaseLedger({ filePath: file, limitUsd, ...options });
}

describe('FileBudgetLeaseLedger (JT-12)', () => {
  it('shares reservations between two instances through one file', () => {
    const a = ledger();
    const b = ledger();

    const reserved = a.reserve('req-a', 6);
    expect(reserved.ok).toBe(true);

    expect(b.spentUsd).toBe(0);
    expect(b.availableUsd).toBeCloseTo(4, 6);
    expect(b.snapshot().reservedUsd).toBeCloseTo(6, 6);

    // Duplicate id is idempotent across instances.
    const duplicate = b.reserve('req-a', 6);
    expect(duplicate.ok).toBe(true);
    if (duplicate.ok) expect(duplicate.alreadyReserved).toBe(true);
    expect(b.snapshot().reservations).toBe(1);
  });

  it('denies a second process reservation that would exceed the shared limit', () => {
    const a = ledger(10);
    const b = ledger(10);

    expect(a.reserve('req-a', 7).ok).toBe(true);
    const denied = b.reserve('req-b', 4);
    expect(denied.ok).toBe(false);
    if (!denied.ok) {
      expect(denied.availableUsd).toBeCloseTo(3, 6);
      expect(denied.requestedUsd).toBe(4);
    }
  });

  it('settles in one process and reflects spend in the other', () => {
    const a = ledger();
    const b = ledger();
    a.reserve('req-a', 5);

    const settled = b.settle('req-a', 2);
    expect(settled.settled).toBe(true);
    expect(settled.unresolved).toBe(false);

    expect(a.spentUsd).toBeCloseTo(2, 6);
    expect(a.availableUsd).toBeCloseTo(8, 6);
    expect(a.snapshot().unresolvedReservations).toBe(0);
  });

  it('keeps an unknown-cost reservation outstanding across processes', () => {
    const a = ledger();
    const b = ledger();
    a.reserve('req-a', 5);

    const settled = b.settle('req-a', null);
    expect(settled.unresolved).toBe(true);
    expect(a.spentUsd).toBe(0);
    expect(a.availableUsd).toBeCloseTo(5, 6);
    expect(a.snapshot().unresolvedReservations).toBe(1);
  });

  it('releases a never-sent reservation across processes', () => {
    const a = ledger();
    const b = ledger();
    a.reserve('req-a', 5);

    expect(b.release('req-a', 'request_not_sent')).toBe(true);
    expect(a.availableUsd).toBeCloseTo(10, 6);
    expect(a.snapshot().reservations).toBe(1);
    expect(a.snapshot().unresolvedReservations).toBe(0);
  });

  it('refuses a different limit against the same file', () => {
    ledger(10);
    expect(() => ledger(20)).toThrowError(FileBudgetLeaseError);
    try {
      ledger(20);
    } catch (error) {
      expect((error as FileBudgetLeaseError).code).toBe('limit_mismatch');
    }
  });

  it('fails closed on a corrupt state file', () => {
    fs.writeFileSync(file, '{ not json', 'utf-8');
    expect(() => ledger()).toThrowError(FileBudgetLeaseError);
    try {
      ledger();
    } catch (error) {
      expect((error as FileBudgetLeaseError).code).toBe('corrupt_state');
    }
  });

  it('reclaims a lock left by a dead process', () => {
    const a = ledger();
    fs.writeFileSync(`${file}.lock`, '999999', 'utf-8');
    expect(a.reserve('req-a', 1).ok).toBe(true);
    expect(fs.existsSync(`${file}.lock`)).toBe(false);
  });

  it('does not bypass a live lock holder (times out instead)', () => {
    const a = ledger(10, { lockTimeoutMs: 100, staleLockMs: 60_000 });
    fs.writeFileSync(`${file}.lock`, String(process.pid), 'utf-8');
    expect(() => a.reserve('req-a', 1)).toThrowError(FileBudgetLeaseError);
    try {
      a.reserve('req-a', 1);
    } catch (error) {
      expect((error as FileBudgetLeaseError).code).toBe('lock_timeout');
    }
  });
});
