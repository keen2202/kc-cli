// JT-11: provider usage extraction regressions.
//
// Each client is driven through its real stream parser with a mocked fetch.
// These cases pin the stop/usage semantics the accounting layer depends on:
// no lost output tokens (Anthropic), no unreachable final usage (Ollama), and
// cache/reasoning details (OpenAI-compatible).

import { afterEach, describe, expect, it, vi } from 'vitest';
import { AnthropicClient } from '../../src/api/AnthropicClient';
import { OllamaClient } from '../../src/api/OllamaClient';
import { OpenAICompatibleClient } from '../../src/api/OpenAICompatibleClient';
import type { LLMStreamEvent } from '../../src/api/protocol';

function mockFetchBody(body: string): void {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode(body));
      controller.close();
    },
  });
  vi.stubGlobal('fetch', vi.fn(async () => new Response(stream, {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  })));
}

async function collect(events: AsyncGenerator<LLMStreamEvent>): Promise<LLMStreamEvent[]> {
  const out: LLMStreamEvent[] = [];
  for await (const event of events) out.push(event);
  return out;
}

function lastStop(events: LLMStreamEvent[]): LLMStreamEvent | undefined {
  return [...events].reverse().find((event) => event.type === 'stop');
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('Anthropic usage extraction', () => {
  it('keeps cumulative output tokens and cache line items', async () => {
    mockFetchBody(
      [
        'event: message_start',
        'data: {"type":"message_start","message":{"usage":{"input_tokens":100,"output_tokens":1,"cache_read_input_tokens":300,"cache_creation_input_tokens":20}}}',
        '',
        'event: message_delta',
        'data: {"type":"message_delta","usage":{"output_tokens":42}}',
        '',
        'event: message_stop',
        'data: {"type":"message_stop"}',
        '',
        '',
      ].join('\n'),
    );

    const client = new AnthropicClient({
      apiKey: 'test-key',
      baseUrl: 'http://example.test',
      model: 'claude-test',
    });
    const events = await collect(client.streamChat({ model: 'claude-test', messages: [] }));
    const stop = lastStop(events);

    expect(stop?.usage).toMatchObject({
      inputTokens: 100,
      outputTokens: 42,
      cacheReadTokens: 300,
      cacheCreationTokens: 20,
    });
  });
});

describe('Ollama usage extraction', () => {
  it('does not drop the final usage chunk behind an early stop', async () => {
    mockFetchBody(
      [
        '{"message":{"content":"hello"},"done":false}',
        '{"message":{"content":""},"done":true,"prompt_eval_count":12,"eval_count":7}',
        '',
      ].join('\n'),
    );

    const client = new OllamaClient({ baseUrl: 'http://example.test', model: 'llama-test' });
    const events = await collect(client.streamChat({ model: 'llama-test', messages: [] }));
    const stops = events.filter((event) => event.type === 'stop');

    expect(stops).toHaveLength(1);
    expect(stops[0]?.usage).toMatchObject({ inputTokens: 12, outputTokens: 7, totalTokens: 19 });
  });
});

describe('OpenAI-compatible usage extraction', () => {
  it('carries cache and reasoning details without double counting the total', async () => {
    mockFetchBody(
      [
        'data: {"choices":[{"delta":{"content":"hi"},"finish_reason":null}]}',
        '',
        'data: {"choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":20,"completion_tokens":8,"total_tokens":28,"prompt_tokens_details":{"cached_tokens":5},"completion_tokens_details":{"reasoning_tokens":3}}}',
        '',
        'data: [DONE]',
        '',
        '',
      ].join('\n'),
    );

    const client = new OpenAICompatibleClient({
      apiKey: 'test-key',
      baseUrl: 'http://example.test',
      model: 'gpt-test',
      provider: 'openai',
    });
    const events = await collect(client.streamChat({ model: 'gpt-test', messages: [] }));
    const stop = lastStop(events);

    expect(stop?.usage).toMatchObject({
      inputTokens: 20,
      outputTokens: 8,
      totalTokens: 28,
      cacheReadTokens: 5,
      reasoningTokens: 3,
    });
  });

  it('yields a stop without usage when the provider omits it', async () => {
    mockFetchBody(
      [
        'data: {"choices":[{"delta":{"content":"hi"},"finish_reason":"stop"}]}',
        '',
        'data: [DONE]',
        '',
        '',
      ].join('\n'),
    );

    const client = new OpenAICompatibleClient({
      apiKey: 'test-key',
      baseUrl: 'http://example.test',
      model: 'gpt-test',
      provider: 'openai',
    });
    const events = await collect(client.streamChat({ model: 'gpt-test', messages: [] }));
    const stop = lastStop(events);

    expect(stop).toBeDefined();
    expect(stop?.usage).toBeUndefined();
  });
});
