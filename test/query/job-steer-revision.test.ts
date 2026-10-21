// JT-02: user steering changes the JobContract through a host-owned revision,
// and each subsequent submit retains the prior job as parentJobId.

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const { streamFactory } = vi.hoisted(() => ({
  streamFactory: { current: (async function* () {}) as () => AsyncGenerator<any> },
}));

vi.mock('../../src/api', () => ({
  createAPIClient: vi.fn(() => ({
    streamChat: vi.fn(async function* () {
      yield* streamFactory.current();
    }),
    chat: vi.fn(async () => ({
      content: 'mock',
      usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
    })),
  })),
  BaseApiClient: class {},
  ApiError: class ApiError extends Error {},
}));

import { initializeState, resetState } from '../../src/bootstrap/state';
import type { LLMProvider } from '../../src/api';
import { QueryEngine } from '../../src/query/QueryEngine';

let workspace: string;
let ledgerRoot: string;

function setStream(): void {
  streamFactory.current = async function* () {
    yield { type: 'text_delta', text: 'done' };
    yield { type: 'stop', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } };
  };
}

function engine(overrides: Record<string, unknown> = {}): QueryEngine {
  return new QueryEngine(
    {
      model: 'test-model',
      provider: 'openai' as LLMProvider,
      apiKey: 'test-key',
      maxTurns: 4,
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

async function collect(target: QueryEngine, message: string): Promise<void> {
  for await (const _event of target.submitMessage(message)) {
    // drain
  }
}

beforeEach(() => {
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'kc-steer-ws-'));
  ledgerRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'kc-steer-ledger-'));
  resetState();
  initializeState({ cwd: workspace, permissionMode: 'default' });
  setStream();
});

afterEach(() => {
  for (const dir of [workspace, ledgerRoot]) {
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {
      /* best-effort */ }
  }
  resetState();
});

describe('JobContract steering revisions (JT-02)', () => {
  it('narrows an active modify job when the user steers to read-only', async () => {
    const target = engine();
    const iterator = target.submitMessage('Fix the bug in src/a.ts');
    await iterator.next(); // job is active before the first visible event

    const before = target.getActiveJobContract()!;
    expect(before.intent).toBe('modify');
    expect(before.patchExpectation).toBe('must_change');

    target.steer('Do not modify any files; only inspect the system.');

    const after = target.getActiveJobContract()!;
    expect(after.jobId).toBe(before.jobId);
    expect(after.revision).toBe(before.revision + 1);
    expect(after.intent).toBe('inspect');
    expect(after.patchExpectation).toBe('must_not_change');
    await iterator.return(undefined as never);
  });

  it('promotes an inferred inspect job only when a user explicitly authorizes changes', async () => {
    const target = engine();
    const iterator = target.submitMessage('Inspect the permission system.');
    await iterator.next();

    const before = target.getActiveJobContract()!;
    expect(before.intent).toBe('inspect');
    expect(before.source).toBe('inferred_restricted');

    target.steer('Actually fix the permission bug in src/a.ts now.');

    const after = target.getActiveJobContract()!;
    expect(after.jobId).toBe(before.jobId);
    expect(after.revision).toBe(before.revision + 1);
    expect(after.intent).toBe('modify');
    expect(after.patchExpectation).toBe('must_change');
    expect(after.source).toBe('confirmed');
    await iterator.return(undefined as never);
  });

  it('does not let a steer override an operator read-only pin', async () => {
    const target = engine({ jobMode: 'inspect' });
    const iterator = target.submitMessage('Inspect the system.');
    await iterator.next();

    const before = target.getActiveJobContract()!;
    target.steer('Fix the bug in src/a.ts now.');
    const after = target.getActiveJobContract()!;

    expect(after.revision).toBe(before.revision);
    expect(after.intent).toBe('inspect');
    expect(after.patchExpectation).toBe('must_not_change');
    await iterator.return(undefined as never);
  });

  it('assigns the previous submit jobId as parentJobId on the next submit', async () => {
    const target = engine();
    await collect(target, 'Inspect the first topic.');
    const first = target.getActiveJobContract()!;

    await collect(target, 'Inspect the second topic.');
    const second = target.getActiveJobContract()!;

    expect(second.jobId).not.toBe(first.jobId);
    expect(second.parentJobId).toBe(first.jobId);
  });
});
