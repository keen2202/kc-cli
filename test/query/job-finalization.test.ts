// JT-13: one finalizer, one durable terminal record per job.
//
// Drives a real QueryEngine (only the provider transport is mocked) and reads
// the on-disk ledger: the assertion is that the terminal record exists exactly
// once and that a non-succeeded status is what reaches the caller.

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const { mockChatImpl, mockStreamChatRef } = vi.hoisted(() => {
  const mockChatImpl = vi.fn(async () => ({
    content: 'mock summary',
    usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
  }));
  const mockStreamChatRef: { factory: () => AsyncGenerator<any> } = {
    factory: (function* () {}) as any,
  };
  return { mockChatImpl, mockStreamChatRef };
});

vi.mock('../../src/api', () => ({
  createAPIClient: vi.fn(() => ({
    streamChat: vi.fn(async function* () {
      yield* mockStreamChatRef.factory();
    }),
    chat: mockChatImpl,
  })),
  BaseApiClient: class {},
  ApiError: class ApiError extends Error {
    statusCode?: number;
    constructor(msg: string, code?: number) {
      super(msg);
      this.statusCode = code;
    }
  },
}));

import { initializeState, resetState } from '../../src/bootstrap/state';
import type { LLMProvider } from '../../src/api/capabilities.js';
import type { LLMStreamEvent } from '../../src/api/BaseApiClient';
import { QueryEngine } from '../../src/query/QueryEngine';
import { JobLedger } from '../../src/state/job-ledger';
import type { JobOutcome } from '../../src/query/protocol';

let workspace: string;
let ledgerRoot: string;

function setStream(events: LLMStreamEvent[]): void {
  mockStreamChatRef.factory = async function* () {
    for (const event of events) yield event;
  };
}

function createEngine(overrides: Record<string, unknown> = {}): QueryEngine {
  return new QueryEngine(
    {
      model: 'test-model',
      provider: 'openai' as LLMProvider,
      apiKey: 'test-key',
      maxTurns: 40,
      maxBudgetUsd: null,
      systemPrompt: 'You are helpful.',
      planningPhase: { enabled: false },
      patchGuarantee: { enabled: false },
      jobLedgerRootDir: ledgerRoot,
      ...overrides,
    },
    [],
  );
}

async function collect(engine: QueryEngine, message: string): Promise<any[]> {
  const events: any[] = [];
  for await (const event of engine.submitMessage(message)) events.push(event);
  return events;
}

function outcomes(events: any[]): JobOutcome[] {
  return events.filter((event) => event.type === 'agent:job_outcome').map((event) => event.outcome);
}

function ledger(): JobLedger {
  return new JobLedger({ workspaceRoot: workspace, rootDir: ledgerRoot });
}

function rawLedgerLines(jobId: string): string[] {
  const dir = ledger().jobDirectory(jobId);
  return fs
    .readFileSync(path.join(dir, 'ledger.jsonl'), 'utf-8')
    .trim()
    .split('\n');
}

beforeEach(() => {
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'kc-finalize-ws-'));
  ledgerRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'kc-finalize-ledger-'));
  resetState();
  initializeState({ cwd: workspace, permissionMode: 'default' });
  setStream([{ type: 'text_delta', text: 'Done.' }, { type: 'stop' }]);
});

afterEach(() => {
  for (const dir of [workspace, ledgerRoot]) {
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {
      /* best-effort cleanup (Windows may still hold a write handle) */
    }
  }
  resetState();
});

describe('job finalization durability (JT-13)', () => {
  it('writes exactly one terminal record per successful job', async () => {
    const engine = createEngine();
    const events = await collect(engine, 'Review the permission system. Do not modify any files.');
    const outcome = outcomes(events)[0]!;

    const lines = rawLedgerLines(outcome.jobId);
    const outcomeLines = lines.filter((line) => line.includes('"kind":"outcome"'));
    expect(outcomeLines).toHaveLength(1);

    const read = await ledger().read(outcome.jobId);
    expect(read.outcome?.jobId).toBe(outcome.jobId);
    expect(read.outcome?.status).toBe('succeeded');
    // Header + outcome at minimum; no duplicate terminal record.
    expect(read.recordCount).toBe(new Set(lines).size);
  });

  it('records budget exhaustion as unresolved, never as success', async () => {
    // $0.00001 → a one-token session limit, so the first turn's budget check fails.
    const engine = createEngine({ maxBudgetUsd: 0.00001 });
    const events = await collect(engine, 'Fix the failing test in a.ts');
    const outcome = outcomes(events)[0]!;

    expect(outcome.status).toBe('unresolved');
    expect(outcome.stopReason).toBe('budget_exceeded');
    expect(outcome.assurance).toBe('none');

    const read = await ledger().read(outcome.jobId);
    expect(read.outcome?.status).toBe('unresolved');
    expect(read.outcome?.stopReason).toBe('budget_exceeded');
  });

  it('demotes success when the durable ledger cannot be written', async () => {
    // A regular file where the ledger root should be a directory makes every
    // ledger operation fail (open/mkdir).
    const blockedRoot = path.join(ledgerRoot, 'not-a-dir');
    fs.writeFileSync(blockedRoot, 'x', 'utf-8');

    const engine = createEngine({ jobLedgerRootDir: blockedRoot });
    const events = await collect(engine, 'Review the permission system. Do not modify any files.');
    const outcome = outcomes(events)[0]!;

    expect(outcome.status).not.toBe('succeeded');
    expect(outcome.evidenceComplete).toBe(false);
    expect(outcome.reasons).toContain('evidence_io_error');
  });

  it('keeps the complete event and the outcome event consistent', async () => {
    const engine = createEngine();
    const events = await collect(engine, 'Review the permission system. Do not modify any files.');

    const complete = events.find((event) => event.type === 'agent:complete');
    const outcome = outcomes(events)[0]!;
    expect(complete?.outcome?.jobId).toBe(outcome.jobId);
    expect(complete?.outcome?.status).toBe(outcome.status);
    expect(events.filter((event) => event.type === 'agent:job_outcome')).toHaveLength(1);
  });
});
