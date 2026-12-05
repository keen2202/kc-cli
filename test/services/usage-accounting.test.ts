// JT-11: usage normalization, price profiles, idempotency and stream wiring.

import { describe, it, expect } from 'vitest';
import {
  UsageAccounting,
  computeCostUsd,
  normalizeUsage,
  resolvePriceProfile,
  type PriceProfile,
} from '../../src/services/budget/usage-accounting';
import { streamLLMTurn } from '../../src/query/QueryEngineStreaming';
import type { BaseApiClient } from '../../src/api/BaseApiClient.js';
import type { TokenUsage } from '../../src/core/usage.js';
import type { ChatMessage } from '../../src/core/conversation.js';

const PROFILE: PriceProfile = {
  id: 'test-profile',
  version: '2026-10-18',
  provider: 'openai',
  modelPattern: 'gpt-4o',
  currency: 'USD',
  inputPer1k: 2,
  outputPer1k: 8,
  cacheReadPer1k: 0.5,
  cacheCreationPer1k: 1,
  source: 'unit-test fixture',
  updatedAt: '2026-10-18',
};

describe('normalizeUsage', () => {
  it('keeps Anthropic cache tokens additive to the billable total', () => {
    const { usage, quality } = normalizeUsage(
      {
        inputTokens: 100,
        outputTokens: 20,
        totalTokens: 120,
        cacheReadTokens: 300,
        cacheCreationTokens: 50,
      },
      'anthropic',
    );
    expect(quality).toBe('measured');
    expect(usage.inputTokens).toBe(100);
    expect(usage.outputTokens).toBe(20);
    expect(usage.cacheReadTokens).toBe(300);
    expect(usage.cacheCreationTokens).toBe(50);
    expect(usage.totalTokens).toBe(470);
  });

  it('does not add OpenAI cached tokens again (they are a prompt subset)', () => {
    const { usage } = normalizeUsage(
      { inputTokens: 100, outputTokens: 20, totalTokens: 120, cacheReadTokens: 80, reasoningTokens: 5 },
      'openai',
    );
    expect(usage.totalTokens).toBe(120);
    expect(usage.reasoningTokens).toBe(5);
  });

  it('computes a total when the provider omits one', () => {
    const { usage } = normalizeUsage({ inputTokens: 7, outputTokens: 3 }, 'openai');
    expect(usage.totalTokens).toBe(10);
  });

  it('marks missing/zero usage as unknown, not measured zero', () => {
    expect(normalizeUsage(null, 'openai').quality).toBe('unknown');
    expect(normalizeUsage({}, 'openai').quality).toBe('unknown');
    expect(normalizeUsage({ inputTokens: 0, outputTokens: 0, totalTokens: 0 }, 'openai').quality).toBe(
      'unknown',
    );
  });

  it('clamps invalid/negative values instead of emitting NaN', () => {
    const { usage } = normalizeUsage(
      { inputTokens: -5 as number, outputTokens: Number.NaN as number, totalTokens: 9 },
      'openai',
    );
    expect(usage.inputTokens).toBe(0);
    expect(usage.outputTokens).toBe(0);
    expect(usage.totalTokens).toBe(9);
  });
});

describe('pricing', () => {
  it('resolves exact model before provider-wide profiles', () => {
    const wildcard: PriceProfile = { ...PROFILE, id: 'wild', modelPattern: '*' };
    expect(resolvePriceProfile([wildcard, PROFILE], 'openai', 'gpt-4o')?.id).toBe('test-profile');
    expect(resolvePriceProfile([wildcard], 'openai', 'other')?.id).toBe('wild');
    expect(resolvePriceProfile([PROFILE], 'anthropic', 'gpt-4o')).toBeUndefined();
  });

  it('computes cost from each billing line item', () => {
    const cost = computeCostUsd(
      {
        inputTokens: 1000,
        outputTokens: 1000,
        cacheReadTokens: 1000,
        cacheCreationTokens: 1000,
        reasoningTokens: 0,
        totalTokens: 4000,
      },
      PROFILE,
    );
    // 2 + 8 + 0.5 + 1
    expect(cost).toBeCloseTo(11.5, 8);
  });

  it('rejects invalid price values', () => {
    expect(() =>
      computeCostUsd(
        {
          inputTokens: 1,
          outputTokens: 0,
          cacheReadTokens: 0,
          cacheCreationTokens: 0,
          reasoningTokens: 0,
          totalTokens: 1,
        },
        { ...PROFILE, inputPer1k: Number.NaN },
      ),
    ).toThrow(TypeError);
  });
});

describe('UsageAccounting', () => {
  it('records measured usage once and computes actual cost from a profile', () => {
    const accounting = new UsageAccounting({ priceProfiles: [PROFILE] });
    const record = accounting.record({
      provider: 'openai',
      model: 'gpt-4o',
      source: 'stream',
      requestId: 'req-1',
      usage: { inputTokens: 1000, outputTokens: 500, totalTokens: 1500 },
    });
    expect(record.quality).toBe('measured');
    expect(record.actualCostUsd).toBeCloseTo(6, 8); // 2 + 4

    // Same observation again is idempotent.
    const again = accounting.record({
      provider: 'openai',
      model: 'gpt-4o',
      source: 'stream',
      requestId: 'req-1',
      usage: { inputTokens: 1000, outputTokens: 500, totalTokens: 1500 },
    });
    expect(again).toBe(record);
    expect(accounting.getTotals().records).toBe(1);
  });

  it('keeps unknown usage out of zero-cost claims', () => {
    const accounting = new UsageAccounting({ priceProfiles: [PROFILE] });
    accounting.record({
      provider: 'openai',
      model: 'gpt-4o',
      source: 'stream',
      requestId: 'req-unknown',
      qualityOverride: 'unknown',
    });
    const totals = accounting.getTotals();
    expect(totals.quality).toBe('unknown');
    expect(totals.actualCostUsd).toBeNull();
    expect(totals.costComplete).toBe(false);
    expect(totals.unknownRecords).toBe(1);
  });

  it('uses estimates only when usage is absent and marks them estimated', () => {
    const accounting = new UsageAccounting({ priceProfiles: [PROFILE] });
    const record = accounting.record({
      provider: 'openai',
      model: 'gpt-4o',
      source: 'stream',
      requestId: 'req-est',
      estimatedTokens: 1234,
    });
    expect(record.quality).toBe('estimated');
    expect(record.usage.totalTokens).toBe(1234);
    expect(record.actualCostUsd).toBeNull();
    expect(accounting.getTotals().quality).toBe('estimated');
    expect(accounting.getTotals().actualCostUsd).toBeNull();
  });

  it('mixes records without inventing a complete cost', () => {
    const accounting = new UsageAccounting({ priceProfiles: [PROFILE] });
    accounting.record({
      provider: 'openai',
      model: 'gpt-4o',
      source: 'stream',
      requestId: 'measured',
      usage: { inputTokens: 10, outputTokens: 10, totalTokens: 20 },
    });
    accounting.record({
      provider: 'openai',
      model: 'unknown-model',
      source: 'subagent',
      requestId: 'unpriced',
      usage: { inputTokens: 10, outputTokens: 10, totalTokens: 20 },
    });
    const totals = accounting.getTotals();
    expect(totals.measuredRecords).toBe(2);
    expect(totals.actualCostUsd).toBeNull();
    expect(totals.totalTokens).toBe(40);
  });

  it('reset clears records and totals', () => {
    const accounting = new UsageAccounting();
    accounting.record({
      provider: 'openai',
      model: 'gpt-4o',
      source: 'stream',
      usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
    });
    accounting.reset();
    expect(accounting.getRecords()).toHaveLength(0);
    expect(accounting.getTotals().records).toBe(0);
    expect(accounting.getTotals().quality).toBe('unknown');
  });
});

describe('streamLLMTurn usage hook', () => {
  it('reports provider usage once and preserves cache/reasoning line items', async () => {
    const reported: TokenUsage[] = [];
    const messages: ChatMessage[] = [];
    const usage: TokenUsage = {
      inputTokens: 12,
      outputTokens: 4,
      totalTokens: 16,
      cacheReadTokens: 30,
      cacheCreationTokens: 2,
      reasoningTokens: 1,
    };
    const fakeClient = {
      async *streamChat() {
        yield { type: 'stop', usage };
        // Duplicate stop (some gateways send finish + [DONE]); must not double count.
        yield { type: 'stop', usage };
      },
    } as unknown as BaseApiClient;

    for await (const _event of streamLLMTurn(
      {
        apiClient: fakeClient,
        isAborted: () => false,
        abort: () => undefined,
        addMessage: (message) => messages.push(message),
        onUsage: (reportedUsage) => reported.push(reportedUsage),
      },
      { model: 'test-model', messages: [] },
    )) {
      // drain
    }

    expect(reported).toHaveLength(1);
    expect(reported[0]).toMatchObject({
      inputTokens: 12,
      outputTokens: 4,
      cacheReadTokens: 30,
      cacheCreationTokens: 2,
      reasoningTokens: 1,
    });
    expect(messages).toHaveLength(1);
  });

  it('does not call onUsage when the provider omitted usage', async () => {
    const reported: TokenUsage[] = [];
    const fakeClient = {
      async *streamChat() {
        yield { type: 'text_delta', text: 'hi' };
        yield { type: 'stop' };
      },
    } as unknown as BaseApiClient;

    for await (const _event of streamLLMTurn(
      {
        apiClient: fakeClient,
        isAborted: () => false,
        abort: () => undefined,
        addMessage: () => undefined,
        onUsage: (usage) => reported.push(usage),
      },
      { model: 'test-model', messages: [] },
    )) {
      // drain
    }

    expect(reported).toHaveLength(0);
  });
});
