// Durable ledger flush benchmark (JTR-SPEC §8.4: durable write path flush cost
// is reported separately so asynchronous under-recording cannot fake an
// improvement).
//
// Measures JobLedger.append() with fsync on (production) vs off (in-memory-ish
// baseline) using 5 warm-up + 30 measured appends per mode. Writes to a temp
// directory and removes it afterwards; never touches a real job ledger.
//
// Run: npx tsx scripts/bench/ledger-flush.ts
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { JobLedger } from '../../src/state/job-ledger';
import { createJobContract } from '../../src/query/JobContract';

const WARMUP = Math.max(0, Number(process.env.KC_BENCH_WARMUP ?? 5) || 5);
const RUNS = Math.max(1, Number(process.env.KC_BENCH_RUNS ?? 30) || 30);

function percentile(samples: number[], pct: number): number {
  const sorted = [...samples].sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.floor((pct / 100) * sorted.length));
  return Math.round(sorted[index]! * 1000) / 1000;
}

async function measure(syncOnWrite: boolean): Promise<{ p50: number; p95: number }> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kc-ledger-flush-'));
  try {
    const workspace = path.join(root, 'ws');
    fs.mkdirSync(workspace, { recursive: true });
    const contract = createJobContract(
      {
        intent: 'inspect',
        patchExpectation: 'must_not_change',
        workspaceRoot: workspace,
        baselineId: 'baseline-flush',
      },
      {
        identity: { jobId: 'job-flush', sessionId: 'session-flush' },
        source: 'explicit',
        approvedCommandIds: new Set(),
      },
    );
    const ledger = new JobLedger({
      workspaceRoot: workspace,
      rootDir: path.join(root, 'ledger'),
      syncOnWrite,
    });
    await ledger.open(contract);

    const samples: number[] = [];
    for (let i = 0; i < WARMUP; i++) {
      await ledger.append('job-flush', { kind: 'note', note: `warmup ${i}` });
    }
    for (let i = 0; i < RUNS; i++) {
      const t0 = performance.now();
      await ledger.append('job-flush', { kind: 'note', note: `sample ${i}` });
      samples.push(performance.now() - t0);
    }
    return { p50: percentile(samples, 50), p95: percentile(samples, 95) };
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  }
}

const fsync = await measure(true);
const noFsync = await measure(false);
const result = {
  metric: 'ledger_flush',
  warmup: WARMUP,
  runs: RUNS,
  fsync,
  noFsync,
  timestamp: new Date().toISOString(),
};
console.log(JSON.stringify(result, null, 2));

try {
  const currentPath = path.resolve('scripts/perf-current.json');
  let current: Record<string, unknown> = {};
  try { current = JSON.parse(fs.readFileSync(currentPath, 'utf8')) as Record<string, unknown>; } catch { /* first run */ }
  current.ledgerFlush = result;
  fs.writeFileSync(currentPath, JSON.stringify(current, null, 2) + '\n');
} catch {
  // Benchmark evidence must not fail because the results file is read-only.
}
