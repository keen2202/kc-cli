// JT-12: real cross-process budget enforcement.
//
// Two child processes race to reserve from the same file-backed budget. The
// exclusive lock + reload-before-mutate must admit exactly one reservation and
// keep the shared invariant (spent + outstanding <= limit) afterwards.

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { execFile } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { promisify } from 'node:util';
import { FileBudgetLeaseLedger } from '../../src/services/budget/budget-ledger-file';

const execFileAsync = promisify(execFile);
const FIXTURE = path.resolve('test/fixtures/trusted-job/budget-child.ts');

let dir: string;
let file: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kc-budget-xproc-'));
  file = path.join(dir, 'budget.json');
});

afterEach(() => {
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  } catch {
    /* best-effort */
  }
});

async function runChild(requestId: string, amountUsd: number, limitUsd = 10): Promise<{ ok: boolean; availableUsd: number }> {
  const { stdout } = await execFileAsync(
    process.execPath,
    ['--import', 'tsx', FIXTURE, file, String(limitUsd), requestId, String(amountUsd)],
    { cwd: path.resolve('.'), timeout: 60_000 },
  );
  const line = stdout.trim().split('\n').filter(Boolean).pop() ?? '{}';
  return JSON.parse(line) as { ok: boolean; availableUsd: number };
}

describe('cross-process budget ledger (JT-12)', () => {
  it('admits exactly one of two racing child reservations', async () => {
    const results = await Promise.all([
      runChild('req-a', 6),
      runChild('req-b', 6),
    ]);

    const accepted = results.filter((result) => result.ok);
    const denied = results.filter((result) => !result.ok);
    expect(accepted).toHaveLength(1);
    expect(denied).toHaveLength(1);

    const shared = new FileBudgetLeaseLedger({ filePath: file, limitUsd: 10 });
    expect(shared.snapshot().reservedUsd).toBeCloseTo(6, 6);
    expect(shared.spentUsd).toBe(0);
    expect(shared.availableUsd).toBeCloseTo(4, 6);
  }, 120_000);

  it('shares settlement between processes', async () => {
    const first = await runChild('req-a', 6);
    expect(first.ok).toBe(true);

    const parent = new FileBudgetLeaseLedger({ filePath: file, limitUsd: 10 });
    parent.settle('req-a', 4);

    // A fresh child now sees $6 free (10 - 4 spent) and can reserve $5.
    const second = await runChild('req-b', 5);
    expect(second.ok).toBe(true);

    const shared = new FileBudgetLeaseLedger({ filePath: file, limitUsd: 10 });
    expect(shared.spentUsd).toBeCloseTo(4, 6);
    expect(shared.snapshot().reservedUsd).toBeCloseTo(5, 6);
    expect(shared.availableUsd).toBeCloseTo(1, 6);
  }, 120_000);

  it('keeps unknown-cost reservations outstanding across processes', async () => {
    await runChild('req-a', 6);
    const parent = new FileBudgetLeaseLedger({ filePath: file, limitUsd: 10 });
    parent.settle('req-a', null);

    const next = await runChild('req-b', 5);
    expect(next.ok).toBe(false); // 6 is still reserved (unknown bill)

    const shared = new FileBudgetLeaseLedger({ filePath: file, limitUsd: 10 });
    expect(shared.spentUsd).toBe(0);
    expect(shared.snapshot().unresolvedReservations).toBe(1);
    expect(shared.availableUsd).toBeCloseTo(4, 6);
  }, 120_000);
});
