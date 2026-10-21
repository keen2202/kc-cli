// Long-session benchmark: drives QueryEngine with MockLLMClient for N turns,
// samples heap usage every K turns to produce a growth curve, and computes the
// Spec's post-GC style metric: median heap of the last 20 turns vs the middle
// 20 turns (JTR-SPEC §8.4 target: ≤10% growth).
//
// `global.gc` is used when the runner exposes it (NODE_OPTIONS=--expose-gc),
// otherwise the sample is a normal heap reading and `gcAvailable: false` is
// recorded so the number is not mistaken for a forced-GC measurement.
//
// Run: npx tsx scripts/bench/long-session.ts
import fs from 'node:fs';
import path from 'node:path';
import { initializeState } from '../../src/bootstrap/state';
import { QueryEngine } from '../../src/query/QueryEngine';
import { MockLLMClient } from '../../test/utils/mock-llm';
import type { BaseApiClient } from '../../src/api/BaseApiClient';

const TURNS = 60;
const SAMPLE_EVERY = 5;

initializeState();
process.env.KC_API_KEY = 'bench-dummy-key';

const mock = new MockLLMClient();
mock.setResponses(Array.from({ length: TURNS }, (_, i) => ({ content: `reply ${i}: ` + 'content '.repeat(40) })));

const engine = new QueryEngine(
  {
    model: 'bench-model', provider: 'anthropic', apiKey: 'bench-dummy-key',
    maxTurns: TURNS + 10, maxBudgetUsd: null,
    // The bench bypasses loadConfig (which applies KC_SANDBOX_FAIL_IF_NO_SANDBOX);
    // pass the flag directly so the engine constructs on hosts without a
    // sandbox backend (Windows dev machines).
    sandboxFailIfNoSandbox: false,
  },
  [],
);
// Established test pattern (see test/query/QueryEngineStreaming.test.ts): the
// engine always constructs its own client, so inject the mock afterwards.
(engine as unknown as { apiClient: BaseApiClient }).apiClient = mock as unknown as BaseApiClient;

const gc = (globalThis as { gc?: () => void }).gc;
const gcAvailable = typeof gc === 'function';

function sampleHeap(): number {
  if (gcAvailable) gc!();
  return Math.round(process.memoryUsage().heapUsed / 1048576);
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)] ?? 0;
}

const curve: Array<{ turn: number; heapUsedMb: number }> = [];
for (let turn = 1; turn <= TURNS; turn++) {
  for await (const _event of engine.submitMessage(`turn ${turn}: please answer briefly`)) {
    // drain the stream; events are irrelevant for this benchmark
  }
  if (turn % SAMPLE_EVERY === 0) {
    curve.push({ turn, heapUsedMb: sampleHeap() });
  }
}

const middle = curve.filter((entry) => entry.turn > 20 && entry.turn <= 40).map((entry) => entry.heapUsedMb);
const last = curve.filter((entry) => entry.turn > 40).map((entry) => entry.heapUsedMb);
const middleMedian = median(middle);
const lastMedian = median(last);
const growthPct = middleMedian > 0
  ? Math.round(((lastMedian - middleMedian) / middleMedian) * 1000) / 10
  : 0;

const result = {
  metric: 'long_session',
  turns: TURNS,
  sampleEvery: SAMPLE_EVERY,
  gcAvailable,
  curve,
  middleWindowMedianMb: middleMedian,
  lastWindowMedianMb: lastMedian,
  heapGrowthPct: growthPct,
  timestamp: new Date().toISOString(),
};
console.log(JSON.stringify(result, null, 2));

try {
  const currentPath = path.resolve('scripts/perf-current.json');
  let current: Record<string, unknown> = {};
  try { current = JSON.parse(fs.readFileSync(currentPath, 'utf8')) as Record<string, unknown>; } catch { /* first run */ }
  current.longSession = result;
  fs.writeFileSync(currentPath, JSON.stringify(current, null, 2) + '\n');
} catch {
  // Benchmark evidence must not fail because the results file is read-only.
}
