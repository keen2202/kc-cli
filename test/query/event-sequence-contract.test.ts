// Event-sequence contract (refactor phase P0 / T05).
//
// Refactor phases P3 (QueryEngine split) and P4 (UI transcript reducer) move
// code across module boundaries without intending to change observable
// behaviour. Unit tests pin individual decisions; this pins the *order and
// shape* of the emitted event stream for a fixed scenario, so a re-ordering or
// a dropped terminal event fails loudly instead of looking "close enough".
//
// Regenerate on purpose only:
//   UPDATE_EVENT_SNAPSHOTS=1 npx vitest run test/query/event-sequence-contract.test.ts
// then review the fixture diff — every change here is a behaviour change.

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { KCError } from '../../src/utils/errors.js';

import {
  resetHarness,
  createTestEngine,
  collectEvents,
  setStream,
  setCustomStreamChat,
  setTokenEstimate,
  textStream,
  textEvents,
  toolStream,
  twoTurnStream,
  makeToolCall,
  makeTool,
  fail as toolFail,
  ok as toolOk,
  getStreamFactory,
} from './helpers/coverage-harness';

const { mockChatImpl } = vi.hoisted(() => ({
  mockChatImpl: vi.fn(async () => ({
    content: 'mock summary',
    usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
  })),
}));

vi.mock('../../src/api', () => ({
  createAPIClient: vi.fn(() => ({
    streamChat: vi.fn(async function* () {
      yield* getStreamFactory()();
    }),
    chat: mockChatImpl,
  })),
  BaseApiClient: class {},
  ApiError: class ApiError extends Error {
    statusCode?: number;
    responseHeaders?: Record<string, string>;
    constructor(msg: string, code?: number, headers?: Record<string, string>) {
      super(msg);
      this.statusCode = code;
      this.responseHeaders = headers;
    }
  },
}));

vi.mock('../../src/services/compaction/functional', () => ({
  shouldCompact: vi.fn(() => false),
  microcompact: vi.fn((msgs: unknown[]) => ({ wasCompacted: false, messages: msgs, tokensSaved: 0 })),
  fullCompact: vi.fn(async (msgs: unknown[]) => ({ wasCompacted: false, messages: msgs, tokensSaved: 0 })),
  needsForceTruncation: vi.fn(() => false),
  forceTruncate: vi.fn((msgs: unknown[]) => ({ messages: msgs, tokensSaved: 0, wasCompacted: false })),
  MAX_CONSECUTIVE_AUTOCOMPACT_FAILURES: 3,
}));

vi.mock('../../src/utils/tokenEstimation', () => ({
  estimateMessageTokensArray: vi.fn(() => 100),
  estimateTokens: vi.fn((text: string) => Math.ceil(text.length / 4)),
  estimateMessageTokens: vi.fn(() => 100),
}));

const here = path.dirname(fileURLToPath(import.meta.url));
const fixtureDir = path.resolve(here, '../fixtures/event-sequences');
const UPDATE = process.env.UPDATE_EVENT_SNAPSHOTS === '1';

interface RawEvent {
  type?: string;
  text?: string;
  toolCall?: { toolName?: string };
  result?: { isError?: boolean; output?: unknown };
  message?: { role?: string };
  outcome?: { status?: string; stopReason?: string };
}

/**
 * Collapse the stream to its behavioural skeleton: event order, which tool ran,
 * whether it succeeded, and the terminal job status. Text payloads are reduced
 * to a length so prompt wording changes do not masquerade as refactor damage.
 */
function summarise(events: RawEvent[]): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = [];
  for (const event of events) {
    const type = event.type ?? 'unknown';
    if (type === 'agent:text_delta') {
      const last = out[out.length - 1];
      if (last && last.type === type) {
        last.chars = Number(last.chars) + (event.text?.length ?? 0);
        continue;
      }
      out.push({ type, chars: event.text?.length ?? 0 });
      continue;
    }
    if (type === 'agent:thinking_delta') {
      const last = out[out.length - 1];
      if (last && last.type === type) {
        last.chars = Number(last.chars) + 1;
        continue;
      }
      out.push({ type, chars: 1 });
      continue;
    }
    if (type === 'agent:tool_started') {
      out.push({ type, tool: event.toolCall?.toolName ?? null });
      continue;
    }
    if (type === 'agent:tool_completed') {
      out.push({
        type,
        tool: event.toolCall?.toolName ?? null,
        failed: event.result?.isError === true,
      });
      continue;
    }
    if (type === 'agent:turn_complete') {
      out.push({ type, role: event.message?.role ?? null });
      continue;
    }
    if (type === 'agent:job_outcome') {
      out.push({
        type,
        status: event.outcome?.status ?? null,
        stopReason: event.outcome?.stopReason ?? null,
      });
      continue;
    }
    if (type === 'agent:complete') {
      out.push({ type, hasOutcome: event.outcome !== undefined });
      continue;
    }
    out.push({ type });
  }
  return out;
}

function assertSnapshot(name: string, sequence: Array<Record<string, unknown>>): void {
  const file = path.join(fixtureDir, `${name}.json`);
  if (UPDATE) {
    fs.mkdirSync(fixtureDir, { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ scenario: name, events: sequence }, null, 2) + '\n', 'utf8');
    return;
  }
  const expected = JSON.parse(fs.readFileSync(file, 'utf8')) as {
    scenario: string;
    events: Array<Record<string, unknown>>;
  };
  expect(sequence, `event sequence drifted for scenario "${name}" (see ${path.relative(process.cwd(), file)})`)
    .toEqual(expected.events);
}

describe('event sequence contract', () => {
  let workspace: string;

  beforeEach(() => {
    workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'kc-event-sequence-'));
    resetHarness(workspace);
    setTokenEstimate(100);
  });

  afterEach(() => {
    fs.rmSync(workspace, { recursive: true, force: true });
  });

  it('text-only turn: deltas, turn_complete, complete, one job outcome', async () => {
    setStream(textEvents('Hello there.'));
    const engine = createTestEngine();
    const events = await collectEvents(engine, 'Say hello');
    assertSnapshot('text-only', summarise(events as RawEvent[]));
  });

  it('finishes planning before streaming the answer and publishing one outcome', async () => {
    twoTurnStream(
      textStream('Hypothesis: src/parser.ts handles this branch.\nPlan complete.'),
      'The parser handles the branch.',
    );
    const engine = createTestEngine({
      planningPhase: { enabled: true, maxTurns: 3, exemptFromBudget: false },
    });
    const events = await collectEvents(engine, 'Investigate the parser behavior in this repository');

    expect(events.find(event => event.type === 'agent:planning_complete')?.findings).toEqual([
      {
        hypothesis: 'src/parser.ts handles this branch.',
        relevantFiles: ['src/parser.ts'],
        confidence: 'medium',
      },
    ]);
    assertSnapshot('planning', summarise(events));
  });

  it('single tool call: tool_started precedes tool_completed before the next turn', async () => {
    const tool = makeTool('ProbeTool', async () => toolOk('probe-ok'));
    twoTurnStream(toolStream('Let me check.', [makeToolCall('ProbeTool', { q: 'x' })]), 'Done.');
    const engine = createTestEngine({}, [tool]);
    const events = await collectEvents(engine, 'Use the probe');
    assertSnapshot('tool-success', summarise(events as RawEvent[]));
  });

  it('reports a failed read-only tool before the following answer and outcome', async () => {
    const tool = makeTool('ProbeTool', async () => toolFail('unavailable'), {
      isReadOnly: () => true,
    });
    twoTurnStream(toolStream('Checking.', [makeToolCall('ProbeTool')]), 'Unavailable.');
    const events = await collectEvents(createTestEngine({}, [tool]), 'Use the probe');
    assertSnapshot('tool-failure', summarise(events));
  });

  it('publishes the budget stop before its single unresolved outcome', async () => {
    const engine = createTestEngine({ maxBudgetUsd: 0.00001 });
    const events = await collectEvents(engine, 'Say hello');
    assertSnapshot('budget-stop', summarise(events));
  });

  it('emits an error and one failed outcome on a terminal provider error', async () => {
    setCustomStreamChat(() => { throw new KCError('api_auth_failed', '401 unauthorized'); });
    const events = await collectEvents(createTestEngine(), 'Say hello');
    expect(summarise(events)).toEqual([
      { type: 'agent:error' },
      { type: 'agent:job_outcome', status: 'failed', stopReason: 'provider_error' },
    ]);
  });

  it('cancels a streaming job and gives the next submit its own outcome', async () => {
    const engine = createTestEngine();
    setStream(textEvents('Hello there.'));
    const interrupted = [];
    for await (const event of engine.submitMessage('Say hello')) {
      interrupted.push(event);
      if (event.type === 'agent:text_delta') engine.abort('test cancellation');
    }
    assertSnapshot('cancelled', summarise(interrupted as RawEvent[]));
    const cancelled = interrupted.filter(event => event.type === 'agent:job_outcome');
    expect(cancelled).toHaveLength(1);
    expect(cancelled[0]).toMatchObject({ outcome: { status: 'cancelled' } });
    const contract = engine.getActiveJobContract()!;
    expect(contract.baselineId).toBe(`baseline-${contract.sessionId}-0`);

    const next = await collectEvents(engine, 'Say hello');
    assertSnapshot('text-only', summarise(next));
    const resumed = next.filter(event => event.type === 'agent:job_outcome');
    expect(resumed).toHaveLength(1);
    expect(resumed[0].outcome.jobId).not.toBe(cancelled[0]!.outcome.jobId);
    expect(engine.getActiveJobContract()?.baselineId).toBe(contract.baselineId);
  });
});
