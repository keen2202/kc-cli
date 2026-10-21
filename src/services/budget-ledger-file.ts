// File-backed budget reservation ledger (JT-12: cross-process single writer).
//
// The in-memory ledger in `budget-leases.ts` is the policy authority; this
// module adds the durability/locking layer that lets the parent CLI and a
// separately spawned child process share **one** dollar budget.
//
// Invariants:
//   * every mutation holds an exclusive lock file, reloads the latest durable
//     state, applies the existing ledger semantics, then atomically replaces
//     the state file (write temp + rename);
//   * a crashed holder's lock is broken only when its pid is gone or the lock
//     is older than STALE_LOCK_MS — a live holder is never bypassed;
//   * reads never need the lock (rename is atomic), and a corrupt/mismatched
//     state file fails closed instead of silently resetting spend;
//   * the ledger limit is part of the durable state, so two processes cannot
//     quietly use different limits against the same file.

import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  BudgetLeaseLedger,
  type BudgetLeaseSnapshot,
  type BudgetLeaseState,
  type ReserveResult,
  type SettleResult,
  toMicroUsd,
} from './budget-leases.js';

export type FileBudgetLeaseErrorCode =
  | 'limit_mismatch'
  | 'lock_timeout'
  | 'corrupt_state'
  | 'io_error';

export class FileBudgetLeaseError extends Error {
  readonly code: FileBudgetLeaseErrorCode;

  constructor(code: FileBudgetLeaseErrorCode, message: string) {
    super(message);
    this.name = 'FileBudgetLeaseError';
    this.code = code;
  }
}

export interface FileBudgetLedgerSummary {
  filePath: string;
  limitUsd: number;
  spentUsd: number;
  reservedUsd: number;
  availableUsd: number;
  reservations: number;
  unresolvedReservations: number;
}

/**
 * Read-only inspection of a shared budget file (no lock, no mutation). Used by
 * crash recovery to disclose reservations that were still outstanding when the
 * process died, without changing the budget.
 */
export function inspectBudgetLedgerFile(filePath: string): FileBudgetLedgerSummary | null {
  const resolved = path.resolve(filePath);
  let raw: string;
  try {
    raw = fs.readFileSync(resolved, 'utf-8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw new FileBudgetLeaseError(
      'io_error',
      `Cannot read budget ledger ${resolved}: ${(error as Error).message}`,
    );
  }
  let parsed: BudgetLeaseState;
  try {
    parsed = JSON.parse(raw) as BudgetLeaseState;
    if (!parsed || parsed.schemaVersion !== 1 || !Array.isArray(parsed.reservations)) {
      throw new Error('unsupported schema');
    }
    // Reuse the policy ledger's validation so NaN/negative/corrupt accounting
    // fields cannot leak into a recovery report.
    BudgetLeaseLedger.fromState(parsed);
  } catch (error) {
    throw new FileBudgetLeaseError(
      'corrupt_state',
      `Corrupt budget ledger ${resolved}: ${(error as Error).message}`,
    );
  }

  const limitMicro = parsed.limitMicro;
  const spentMicro = parsed.spentMicro;
  const reservedMicro = parsed.reservations
    .filter((reservation) => !reservation.settled)
    .reduce((sum, reservation) => sum + reservation.reservedMicro, 0);
  return {
    filePath: resolved,
    limitUsd: limitMicro / 1_000_000,
    spentUsd: spentMicro / 1_000_000,
    reservedUsd: reservedMicro / 1_000_000,
    availableUsd: Math.max(0, limitMicro - spentMicro - reservedMicro) / 1_000_000,
    reservations: parsed.reservations.length,
    unresolvedReservations: parsed.reservations.filter((reservation) => !reservation.settled).length,
  };
}

export interface FileBudgetLeaseLedgerOptions {
  /** Absolute path to the shared state file (one file = one budget). */
  filePath: string;
  limitUsd: number;
  /** Lock acquisition budget (default 10s). */
  lockTimeoutMs?: number;
  /** A lock older than this with a live pid is still considered abandoned (default 30s). */
  staleLockMs?: number;
  now?: () => number;
}

const LOCK_SUFFIX = '.lock';
const TMP_SUFFIX = '.tmp';

/** Synchronous sleep without a subprocess (Atomics.wait is allowed in Node). */
function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * Minimal durable ledger that mirrors `BudgetLeaseLedger`'s API but persists
 * every mutation and reloads before mutating. It is a subclass only so callers
 * typed against `BudgetLeaseLedger` keep working; all state access is overridden.
 */
export class FileBudgetLeaseLedger extends BudgetLeaseLedger {
  readonly filePath: string;
  private readonly lockPath: string;
  private readonly lockTimeoutMs: number;
  private readonly staleLockMs: number;
  private readonly clock: () => number;

  constructor(options: FileBudgetLeaseLedgerOptions) {
    super({ limitUsd: options.limitUsd, ...(options.now ? { now: options.now } : {}) });
    if (typeof options.filePath !== 'string' || options.filePath.trim().length === 0) {
      throw new TypeError('FileBudgetLeaseLedger requires a non-empty filePath');
    }
    this.filePath = path.resolve(options.filePath);
    this.lockPath = `${this.filePath}${LOCK_SUFFIX}`;
    this.lockTimeoutMs = options.lockTimeoutMs ?? 10_000;
    this.staleLockMs = options.staleLockMs ?? 30_000;
    this.clock = options.now ?? Date.now;

    const existing = this.readState();
    if (existing && existing.limitMicro !== toMicroUsd(options.limitUsd)) {
      throw new FileBudgetLeaseError(
        'limit_mismatch',
        `Budget ledger ${this.filePath} already uses limit ` +
          `${(existing.limitMicro / 1_000_000).toFixed(6)} USD, not ${options.limitUsd.toFixed(6)} USD`,
      );
    }
    if (!existing) {
      fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
      this.writeState(new BudgetLeaseLedger({ limitUsd: options.limitUsd }).serialize());
    }
  }

  override get limitUsd(): number {
    return super.limitUsd;
  }

  override get spentUsd(): number {
    return this.withState((ledger) => ledger.spentUsd);
  }

  override get reservedMicroUsd(): number {
    return this.withState((ledger) => ledger.reservedMicroUsd);
  }

  override get availableUsd(): number {
    return this.withState((ledger) => ledger.availableUsd);
  }

  override get unresolvedCount(): number {
    return this.withState((ledger) => ledger.unresolvedCount);
  }

  override reserve(requestId: string, upperBoundUsd: number): ReserveResult {
    return this.withLock(() => {
      const ledger = this.loadLatest();
      const result = ledger.reserve(requestId, upperBoundUsd);
      this.writeState(ledger.serialize());
      return result;
    });
  }

  override settle(requestId: string, actualUsd: number | null): SettleResult {
    return this.withLock(() => {
      const ledger = this.loadLatest();
      const result = ledger.settle(requestId, actualUsd);
      this.writeState(ledger.serialize());
      return result;
    });
  }

  override release(requestId: string, reason = 'request_not_sent'): boolean {
    return this.withLock(() => {
      const ledger = this.loadLatest();
      const released = ledger.release(requestId, reason);
      if (released) this.writeState(ledger.serialize());
      return released;
    });
  }

  override snapshot(): BudgetLeaseSnapshot {
    return this.withState((ledger) => ledger.snapshot());
  }

  override serialize(): BudgetLeaseState {
    return this.withState((ledger) => ledger.serialize());
  }

  private withState<T>(fn: (ledger: BudgetLeaseLedger) => T): T {
    const ledger = this.loadLatest();
    return fn(ledger);
  }

  private loadLatest(): BudgetLeaseLedger {
    const state = this.readState();
    if (!state) {
      return new BudgetLeaseLedger({ limitUsd: this.limitUsd, now: this.clock });
    }
    if (state.limitMicro !== toMicroUsd(this.limitUsd)) {
      throw new FileBudgetLeaseError(
        'limit_mismatch',
        `Budget ledger ${this.filePath} has limit ${state.limitMicro} micro-USD, expected ${toMicroUsd(this.limitUsd)}`,
      );
    }
    return BudgetLeaseLedger.fromState(state, { now: this.clock });
  }

  private readState(): BudgetLeaseState | null {
    let raw: string;
    try {
      raw = fs.readFileSync(this.filePath, 'utf-8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw new FileBudgetLeaseError(
        'io_error',
        `Cannot read budget ledger ${this.filePath}: ${(error as Error).message}`,
      );
    }
    try {
      const parsed = JSON.parse(raw) as BudgetLeaseState;
      if (!parsed || parsed.schemaVersion !== 1 || !Array.isArray(parsed.reservations)) {
        throw new Error('unsupported schema');
      }
      BudgetLeaseLedger.fromState(parsed);
      return parsed;
    } catch (error) {
      throw new FileBudgetLeaseError(
        'corrupt_state',
        `Corrupt budget ledger ${this.filePath}: ${(error as Error).message}`,
      );
    }
  }

  private writeState(state: BudgetLeaseState): void {
    const tmpPath = `${this.filePath}${TMP_SUFFIX}-${process.pid}`;
    try {
      fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
      fs.writeFileSync(tmpPath, JSON.stringify(state), 'utf-8');
      this.renameWithRetry(tmpPath);
    } catch (error) {
      try {
        fs.rmSync(tmpPath, { force: true });
      } catch {
        /* best-effort */
      }
      throw new FileBudgetLeaseError(
        'io_error',
        `Cannot write budget ledger ${this.filePath}: ${(error as Error).message}`,
      );
    }
  }

  /**
   * Windows can transiently refuse rename-over-existing while another process
   * has the file open (EPERM/EBUSY/EACCES). Retry briefly under the lock so a
   * racing reader does not turn into a spurious "both denied" reservation.
   */
  private renameWithRetry(tmpPath: string): void {
    for (let attempt = 0; ; attempt++) {
      try {
        fs.renameSync(tmpPath, this.filePath);
        return;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        const transient = code === 'EPERM' || code === 'EBUSY' || code === 'EACCES';
        if (!transient || attempt >= 19) throw error;
        sleepSync(10 + attempt * 5);
      }
    }
  }

  private withLock<T>(fn: () => T): T {
    this.acquireLock();
    try {
      return fn();
    } finally {
      try {
        fs.rmSync(this.lockPath, { force: true });
      } catch {
        /* best-effort: a stale lock is recoverable */
      }
    }
  }

  private acquireLock(): void {
    const start = Date.now();
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    for (;;) {
      try {
        const fd = fs.openSync(this.lockPath, 'wx');
        fs.writeFileSync(fd, String(process.pid));
        fs.closeSync(fd);
        return;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
          throw new FileBudgetLeaseError(
            'io_error',
            `Cannot create budget lock ${this.lockPath}: ${(error as Error).message}`,
          );
        }
      }

      // Reclaim a lock whose holder is gone (or that is implausibly old).
      try {
        const stat = fs.statSync(this.lockPath);
        let holderPid = 0;
        try {
          holderPid = Number.parseInt(fs.readFileSync(this.lockPath, 'utf-8'), 10);
        } catch {
          /* unreadable: fall through to age check */
        }
        const holderAlive = Number.isInteger(holderPid) && holderPid > 0 ? isPidAlive(holderPid) : false;
        if ((!holderAlive && holderPid > 0) || Date.now() - stat.mtimeMs > this.staleLockMs) {
          fs.rmSync(this.lockPath, { force: true });
          continue;
        }
      } catch {
        // Lock disappeared between EEXIST and stat; retry immediately.
        continue;
      }

      if (Date.now() - start > this.lockTimeoutMs) {
        throw new FileBudgetLeaseError(
          'lock_timeout',
          `Timed out after ${this.lockTimeoutMs}ms waiting for budget lock ${this.lockPath}`,
        );
      }
      sleepSync(2 + Math.floor(Math.random() * 5));
    }
  }
}
