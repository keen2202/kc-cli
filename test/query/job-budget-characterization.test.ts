// Budget/terminal characterization (refactor phase P3 / T20).
//
// Phase 3 moves the budget reservation lifecycle out of QueryEngine into a
// dedicated owner. Money arithmetic is the one place where "looks the same"
// is not good enough, so this file pins the CURRENT behaviour through the
// public surface only (submitMessage + getBudgetLeases + getUsageAccounting).
// It must pass BEFORE the extraction and after it, unchanged.
//
// Invariants pinned here:
//   I1  a request that fits is reserved, then settled with the MEASURED cost
//   I2  a request that does not fit is denied WITHOUT calling the provider
//   I3  an estimate (provider reported no usage) does NOT refund the reservation
//   I4  a failed request (unknown bill) does NOT refund the reservation
//   I5  without a limit + price profile there is no ledger at all
//
// "No refund" is the subtle one: an unknown bill is not a free request. A
// refactor that settles with 0 would look green everywhere else and silently
// hand out unbudgeted spend.

import { describe, it, expect, vi, beforeEach } from 'vitest';

import {
  resetHarness,
  createTestEngine,
  collectEvents,
  setStream,
  setTokenEstimate,
  textEvents,
  getStreamFactory,
  makeStream,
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
  estimateMessageTokensArray: vi.fn(() => 1_000),
  estimateTokens: vi.fn((text: string) => Math.ceil(text.length / 4)),
  estimateMessageTokens: vi.fn(() => 1_000),
}));

/** 1 USD per 1k input, 2 USD per 1k output — round numbers keep the math legible. */
const PROFILE = {
  id: 'test-profile',
  version: '1',
  provider: 'openai',
  modelPattern: '*',
  currency: 'USD' as const,
  inputPer1k: 1,
  outputPer1k: 2,
  source: 'refactor characterization',
  updatedAt: '2026-12-02',
};

/** Reservation = 1000 est. input tokens (1 USD) + 1000 max output (2 USD). */
const ESTIMATED_INPUT = 1_000;
const MAX_OUTPUT = 1_000;
const RESERVATION_USD = 3;

function usageEvents(inputTokens: number, outputTokens: number) {
  return makeStream([
    { type: 'text_delta', text: 'ok' },
    {
      type: 'stop',
      usage: { inputTokens, outputTokens, totalTokens: inputTokens + outputTokens },
    },
  ]);
}

describe('budget reservation lifecycle (characterization)', () => {
  beforeEach(() => {
    resetHarness();
    setTokenEstimate(ESTIMATED_INPUT);
  });

  it('I1: reserves worst case, then settles with the measured cost', async () => {
    setStream([
      { type: 'text_delta', text: 'ok' },
      { type: 'stop', usage: { inputTokens: 1_000, outputTokens: 500, totalTokens: 1_500 } },
    ]);

    const engine = createTestEngine({
      maxBudgetUsd: 100,
      usagePriceProfiles: [PROFILE],
      maxOutputTokensPerRequest: MAX_OUTPUT,
    });

    const ledger = engine.getBudgetLeases();
    expect(ledger, 'a limit plus a price profile must produce a ledger').not.toBeNull();

    await collectEvents(engine, 'do the thing');

    const snapshot = ledger!.snapshot();
    // 1000 in * 1 USD/1k + 500 out * 2 USD/1k = 2 USD, not the 3 USD reserved.
    expect(snapshot.spentUsd).toBeCloseTo(2, 6);
    expect(snapshot.reservedUsd).toBeCloseTo(0, 6);
    expect(snapshot.unresolvedReservations).toBe(0);

    const records = engine.getUsageAccounting().getRecords();
    const streamRecord = records.find((r) => r.source === 'stream');
    expect(streamRecord?.quality).toBe('measured');
    expect(streamRecord?.actualCostUsd).toBeCloseTo(2, 6);
  });

  it('I2: denies the request without calling the provider when the worst case does not fit', async () => {
    setStream(textEvents('should never be sent'));

    const engine = createTestEngine({
      maxBudgetUsd: RESERVATION_USD - 1,
      usagePriceProfiles: [PROFILE],
      maxOutputTokensPerRequest: MAX_OUTPUT,
    });

    const events = await collectEvents(engine, 'do the thing');

    expect(events.some((e: { type?: string }) => e.type === 'agent:budget_exceeded')).toBe(true);
    const snapshot = engine.getBudgetLeases()!.snapshot();
    expect(snapshot.spentUsd).toBeCloseTo(0, 6);
    expect(snapshot.reservedUsd).toBeCloseTo(0, 6);
    expect(engine.getUsageAccounting().getRecords().length).toBe(0);
  });

  it('I3: an estimate keeps the reservation outstanding (no refund)', async () => {
    // textEvents yields a stop with no usage → the engine falls back to an estimate.
    setStream(textEvents('ok'));

    const engine = createTestEngine({
      maxBudgetUsd: 100,
      usagePriceProfiles: [PROFILE],
      maxOutputTokensPerRequest: MAX_OUTPUT,
    });

    await collectEvents(engine, 'do the thing');

    const ledger = engine.getBudgetLeases()!;
    const snapshot = ledger.snapshot();
    expect(snapshot.unresolvedReservations).toBe(1);
    // The full worst-case reservation stays held: an unmeasured request is not free.
    // Asserted structurally (the reservation is untouched and unsettled) rather
    // than against a hardcoded amount, because the estimate depends on the
    // system prompt size.
    const reservation = ledger.serialize().reservations[0]!;
    expect(reservation.settled).toBe(false);
    expect(reservation.actualMicro).toBeNull();
    expect(snapshot.reservedUsd).toBeCloseTo(reservation.reservedMicro / 1_000_000, 6);
    expect(snapshot.spentUsd).toBeCloseTo(0, 6);

    const streamRecord = engine.getUsageAccounting().getRecords().find((r) => r.source === 'stream');
    expect(streamRecord?.quality).toBe('estimated');
    expect(streamRecord?.actualCostUsd).toBeNull();
  });

  it('I4: a failed request records unknown usage and keeps the reservation', async () => {
    const engine = createTestEngine({
      maxBudgetUsd: 100,
      usagePriceProfiles: [PROFILE],
      maxOutputTokensPerRequest: MAX_OUTPUT,
    });

    // The provider fails before reporting usage: the bill may still exist.
    const { setCustomStreamChat } = await import('./helpers/coverage-harness');
    setCustomStreamChat(() =>
      (async function* () {
        throw new Error('provider exploded');
      })(),
    );

    await collectEvents(engine, 'do the thing').catch(() => undefined);

    const ledger = engine.getBudgetLeases()!;
    const snapshot = ledger.snapshot();
    expect(snapshot.unresolvedReservations).toBe(1);
    const reservation = ledger.serialize().reservations[0]!;
    expect(reservation.settled).toBe(false);
    expect(reservation.actualMicro).toBeNull();
    expect(snapshot.reservedUsd).toBeCloseTo(reservation.reservedMicro / 1_000_000, 6);

    const streamRecord = engine.getUsageAccounting().getRecords().find((r) => r.source === 'stream');
    expect(streamRecord?.quality).toBe('unknown');
  });

  it('I5: without a limit or without a price profile there is no ledger', async () => {
    setStream(textEvents('ok'));

    const noLimit = createTestEngine({ maxBudgetUsd: null, usagePriceProfiles: [PROFILE] });
    expect(noLimit.getBudgetLeases()).toBeNull();
    await collectEvents(noLimit, 'do the thing');

    resetHarness();
    setTokenEstimate(ESTIMATED_INPUT);
    setStream(textEvents('ok'));

    const noProfile = createTestEngine({ maxBudgetUsd: 100, usagePriceProfiles: [] });
    expect(noProfile.getBudgetLeases()).toBeNull();
    await collectEvents(noProfile, 'do the thing');
  });
});

// Keep the helper import used in both shapes above (vi.mock factories are hoisted).
void usageEvents;
