// Per-turn overhead benchmark: measures buildApiMessages and full token
// re-estimation across transcript sizes 50/200/800.
//
// Sample policy (JTR-SPEC §8.4): 5 warm-up iterations (discarded) + 30 measured
// iterations per operation; reports p50/p95 and appends the result to
// scripts/perf-current.json (`turn`) for the perf ratchet.
// Run: npx tsx scripts/bench/turn-overhead.ts
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { ConversationState } from '../../src/query/QueryEngineState';
import { buildApiMessages } from '../../src/query/QueryEngineStreaming';
import { estimateMessageTokensArray } from '../../src/utils/tokenEstimation';
import type { ChatMessage } from '../../src/core/conversation.js';

const WARMUP = Math.max(0, Number(process.env.KC_BENCH_WARMUP ?? 5) || 5);
const RUNS = Math.max(1, Number(process.env.KC_BENCH_RUNS ?? 30) || 30);

function makeMessages(n: number): ChatMessage[] {
  const msgs: ChatMessage[] = [];
  for (let i = 0; i < n; i++) {
    if (i % 4 === 1) {
      // assistant with tool calls + following tool result — exercises pairing repair
      const callId = `call_${i}`;
      msgs.push({
        id: randomUUID(), role: 'assistant', timestamp: Date.now(),
        content: `step ${i}: ` + 'analysis of the code change '.repeat(8),
        toolCalls: [{ id: callId, toolName: 'FileRead', input: { path: `src/f${i}.ts` }, status: 'completed' }],
      } as ChatMessage);
      msgs.push({
        id: randomUUID(), role: 'tool', timestamp: Date.now(),
        content: `file content for step ${i} `.repeat(10),
        toolResults: [{ toolCallId: callId, output: `file content for step ${i} `.repeat(10) }],
      } as ChatMessage);
    } else {
      msgs.push({
        id: randomUUID(), role: i % 2 === 0 ? 'user' : 'assistant', timestamp: Date.now(),
        content: `message ${i}: ` + 'lorem ipsum context for benchmarking '.repeat(6),
      } as ChatMessage);
    }
  }
  return msgs;
}

function percentile(samples: number[], pct: number): number {
  const sorted = [...samples].sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.floor((pct / 100) * sorted.length));
  return Math.round(sorted[index]! * 1000) / 1000;
}

function bench(fn: () => unknown): { p50: number; p95: number } {
  for (let i = 0; i < WARMUP; i++) fn();
  const samples: number[] = [];
  for (let i = 0; i < RUNS; i++) {
    const t0 = performance.now();
    fn();
    samples.push(performance.now() - t0);
  }
  return { p50: percentile(samples, 50), p95: percentile(samples, 95) };
}

const results: Array<Record<string, unknown>> = [];
for (const n of [50, 200, 800]) {
  const cs = new ConversationState({ maxMessages: n + 100 });
  for (const m of makeMessages(n)) cs.addMessage(m);
  const api = bench(() => buildApiMessages(cs.getMessagesCopy()));
  const estimate = bench(() => estimateMessageTokensArray(cs.getMessages()));
  results.push({
    messages: cs.messageCount,
    buildApiMessages_p50: api.p50,
    buildApiMessages_p95: api.p95,
    estimateTokens_p50: estimate.p50,
    estimateTokens_p95: estimate.p95,
  });
}

const result = {
  metric: 'turn_overhead',
  warmup: WARMUP,
  runs: RUNS,
  results,
  timestamp: new Date().toISOString(),
};
console.log(JSON.stringify(result, null, 2));

try {
  const currentPath = path.resolve('scripts/perf-current.json');
  let current: Record<string, unknown> = {};
  try { current = JSON.parse(fs.readFileSync(currentPath, 'utf8')) as Record<string, unknown>; } catch { /* first run */ }
  current.turn = result;
  fs.writeFileSync(currentPath, JSON.stringify(current, null, 2) + '\n');
} catch {
  // Benchmark evidence must not fail because the results file is read-only.
}
