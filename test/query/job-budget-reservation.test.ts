// JT-12: request-path budget reservations (reserve → send → settle).
//
// A hard dollar promise must be enforced *before* the provider call: the
// worst-case cost is reserved, and the real usage settles the reservation.
// Unknown usage keeps the reservation outstanding instead of refunding it.

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const { mockChatImpl, mockStreamChatRef, streamChatCalls } = vi.hoisted(() => {
  const mockChatImpl = vi.fn(async () => ({
    content: 'mock summary',
    usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
  }));
  const mockStreamChatRef: { factory: () => AsyncGenerator<any> } = {
    factory: (function* () {}) as any,
  };
  return { mockChatImpl, mockStreamChatRef, streamChatCalls: { count: 0, lastConfig: null as any } };
});

vi.mock('../../src/api', () => ({
  createAPIClient: vi.fn(() => ({
    streamChat: vi.fn(async function* (config: any) {
      streamChatCalls.count += 1;
      streamChatCalls.lastConfig = config;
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
import { QueryEngine } from '../../src/query/QueryEngine';
import type { JobOutcome } from '../../src/core/job.js';
import type { PriceProfile } from '../../src/services/budget/usage-accounting';
import { FileBudgetLeaseLedger } from '../../src/services/budget/budget-ledger-file';

let workspace: string;
let ledgerRoot: string;

const profile: PriceProfile = {
  id: 'test-profile',
  version: '2026-10-01',
  provider: 'openai',
  modelPattern: 'test-model',
  currency: 'USD',
  inputPer1k: 1,
  outputPer1k: 2,
  source: 'unit-test',
  updatedAt: '2026-10-01T00:00:00Z',
};

function setStream(events: any[]): void {
  mockStreamChatRef.factory = async function* () {
    for (const event of events) yield event;
  };
}

function engine(overrides: Record<string, unknown> = {}): QueryEngine {
  return new QueryEngine(
    {
      model: 'test-model',
      provider: 'openai' as LLMProvider,
      apiKey: 'test-key',
      maxTurns: 10,
      maxBudgetUsd: 10,
      systemPrompt: 'You are helpful.',
      planningPhase: { enabled: false },
      patchGuarantee: { enabled: false },
      jobLedgerRootDir: ledgerRoot,
      usagePriceProfiles: [profile],
      ...overrides,
    },
    [],
  );
}

/** A sub-agent engine: no budget of its own, shares the parent's ledger. */
function childEngine(parent: QueryEngine): QueryEngine {
  const parentLedger = parent.getBudgetLeases();
  return new QueryEngine(
    {
      model: 'test-model',
      provider: 'openai' as LLMProvider,
      apiKey: 'test-key',
      maxTurns: 10,
      maxBudgetUsd: null,
      systemPrompt: 'You are helpful.',
      planningPhase: { enabled: false },
      patchGuarantee: { enabled: false },
      jobLedgerRootDir: ledgerRoot,
    },
    [],
    {
      ...(parentLedger ? { budgetLeaseLedger: parentLedger } : {}),
      leasePriceProfile: profile,
    },
  );
}

async function collect(target: QueryEngine, message: string): Promise<any[]> {
  const events: any[] = [];
  for await (const event of target.submitMessage(message)) events.push(event);
  return events;
}

function outcomeOf(events: any[]): JobOutcome {
  const found = events.filter((event) => event.type === 'agent:job_outcome');
  expect(found).toHaveLength(1);
  return found[0]!.outcome as JobOutcome;
}

beforeEach(() => {
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'kc-lease-ws-'));
  ledgerRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'kc-lease-ledger-'));
  resetState();
  initializeState({ cwd: workspace, permissionMode: 'default' });
  streamChatCalls.count = 0;
  setStream([
    { type: 'text_delta', text: 'Done.' },
    { type: 'stop', usage: { inputTokens: 100, outputTokens: 50, totalTokens: 150 } },
  ]);
});

afterEach(() => {
  for (const dir of [workspace, ledgerRoot]) {
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {
      /* best-effort */
    }
  }
  resetState();
});

describe('budget reservations in the request path (JT-12)', () => {
  it('denies a request whose worst-case cost exceeds the budget, before sending', async () => {
    const target = engine({
      maxBudgetUsd: 1,
      usagePriceProfiles: [{ ...profile, inputPer1k: 1000, outputPer1k: 1000 }],
    });
    const events = await collect(target, 'Review the repository. Do not modify any files.');

    expect(streamChatCalls.count).toBe(0);
    expect(events.some((event) => event.type === 'agent:budget_exceeded')).toBe(true);
    const outcome = outcomeOf(events);
    expect(outcome.status).toBe('unresolved');
    expect(outcome.stopReason).toBe('budget_exceeded');
  });

  it('settles a successful request with the provider-reported cost', async () => {
    const target = engine();
    const events = await collect(target, 'Review the repository. Do not modify any files.');

    expect(streamChatCalls.count).toBe(1);
    const outcome = outcomeOf(events);
    expect(outcome.status).toBe('succeeded');
    expect(outcome.usageQuality).toBe('measured');
    // (100/1000)*1 + (50/1000)*2 = 0.2
    expect(outcome.actualCostUsd).toBeCloseTo(0.2, 6);
    expect(outcome.reservedCostUsd).toBe(0);

    const leases = target.getBudgetLeases();
    expect(leases).not.toBeNull();
    expect(leases!.spentUsd).toBeCloseTo(0.2, 6);
    expect(leases!.snapshot().unresolvedReservations).toBe(0);
  });

  it('passes the reservation output bound to the provider request', async () => {
    const target = engine({ maxOutputTokensPerRequest: 2222 });
    await collect(target, 'Review the repository. Do not modify any files.');

    expect(streamChatCalls.count).toBe(1);
    // The worst-case reservation bound must also cap the actual request,
    // otherwise the reservation and the provider can disagree.
    expect(streamChatCalls.lastConfig?.maxTokens).toBe(2222);
  });

  it('uses the default 4096-token bound when none is configured', async () => {
    const target = engine();
    await collect(target, 'Review the repository. Do not modify any files.');
    expect(streamChatCalls.lastConfig?.maxTokens).toBe(4096);
  });

  it('shares the reservation ledger through a configured file path', async () => {
    const filePath = path.join(ledgerRoot, 'shared-budget.json');
    const target = engine({ budgetLedgerPath: filePath });
    const events = await collect(target, 'Review the repository. Do not modify any files.');

    expect(outcomeOf(events).status).toBe('succeeded');

    const shared = new FileBudgetLeaseLedger({ filePath, limitUsd: 10 });
    expect(shared.spentUsd).toBeCloseTo(0.2, 6);
    expect(shared.snapshot().unresolvedReservations).toBe(0);
    expect(shared.snapshot().reservations).toBe(1);
  });

  it('keeps the reservation outstanding when the provider reports no usage', async () => {    setStream([{ type: 'text_delta', text: 'Done.' }, { type: 'stop' }]);
    const target = engine();
    const events = await collect(target, 'Review the repository. Do not modify any files.');

    const outcome = outcomeOf(events);
    expect(outcome.usageQuality).not.toBe('measured');
    expect(outcome.actualCostUsd).toBeNull();
    expect(outcome.reservedCostUsd).toBeGreaterThan(0);

    const leases = target.getBudgetLeases()!;
    expect(leases.spentUsd).toBe(0);
    expect(leases.snapshot().unresolvedReservations).toBe(1);
  });

  it('keeps an unresolved reservation when a provider stream ends without usage', async () => {
    mockStreamChatRef.factory = async function* () {
      yield { type: 'text_delta', text: 'partial' };
      throw new Error('provider stream crashed before usage');
    };
    const target = engine();
    const events = await collect(target, 'Review the repository. Do not modify any files.');

    const outcome = outcomeOf(events);
    expect(outcome.actualCostUsd).toBeNull();
    expect(outcome.reservedCostUsd).toBeGreaterThan(0);
    const leases = target.getBudgetLeases()!;
    expect(leases.snapshot().unresolvedReservations).toBeGreaterThanOrEqual(1);
  });

  it('does not reserve anything without a versioned price profile', async () => {
    const target = engine({ usagePriceProfiles: [] });
    const events = await collect(target, 'Review the repository. Do not modify any files.');

    expect(target.getBudgetLeases()).toBeNull();
    const outcome = outcomeOf(events);
    expect(outcome.reservedCostUsd).toBe(0);
    expect(outcome.actualCostUsd).toBeNull();
  });

  it('keeps spent budget across /clear so a new conversation is not free', async () => {
    const target = engine();
    await collect(target, 'Review the repository. Do not modify any files.');
    const spentBefore = target.getBudgetLeases()!.spentUsd;
    expect(spentBefore).toBeGreaterThan(0);

    target.clear();
    expect(target.getBudgetLeases()!.spentUsd).toBeCloseTo(spentBefore, 6);
  });

  it('shares one reservation ledger between a parent and its sub-agent', async () => {
    const parent = engine();
    const parentLedger = parent.getBudgetLeases();
    expect(parentLedger).not.toBeNull();

    const child = childEngine(parent);
    expect(child.getBudgetLeases()).toBe(parentLedger);

    await collect(child, 'Review the repository. Do not modify any files.');
    // The child spent the parent's budget, not a fresh copy of it.
    expect(parentLedger!.spentUsd).toBeCloseTo(0.2, 6);
    expect(child.getBudgetLeases()!.spentUsd).toBeCloseTo(0.2, 6);
  });

  it('denies a sub-agent request that the parent budget cannot cover', async () => {
    const parent = engine();
    const parentLedger = parent.getBudgetLeases()!;
    // Reserve almost the whole parent budget before the child runs.
    expect(parentLedger.reserve('parent-hold', 9.5).ok).toBe(true);

    const child = childEngine(parent);
    const events = await collect(child, 'Review the repository. Do not modify any files.');

    expect(streamChatCalls.count).toBe(0);
    const outcome = outcomeOf(events);
    expect(outcome.status).toBe('unresolved');
    expect(outcome.stopReason).toBe('budget_exceeded');
    // The parent's outstanding reservation is preserved.
    expect(parentLedger.snapshot().unresolvedReservations).toBe(1);
  });
});
