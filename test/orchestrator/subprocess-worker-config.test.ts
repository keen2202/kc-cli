// JT-10: the subprocess worker builds its child engine from the parent payload.
//
// Importing the worker must not announce IPC readiness outside a fork; the
// exported builder is pure enough to unit-test provider/model/budget/sandbox
// inheritance without spawning a process.

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { buildChildEngineConfig } from '../../src/orchestrator/backends/subprocess-worker';

const saved = new Map<string, string | undefined>();

beforeEach(() => {
  for (const key of ['KC_API_KEY', 'KC_API_BASE_URL']) {
    saved.set(key, process.env[key]);
  }
  process.env.KC_API_KEY = 'worker-test-key';
  process.env.KC_API_BASE_URL = 'http://127.0.0.1:9999/v1';
});

afterEach(() => {
  for (const [key, value] of saved) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

describe('subprocess worker engine config (JT-10)', () => {
  it('carries provider, model, budget, sandbox and API env into the child', () => {
    const config = buildChildEngineConfig({
      name: 'child',
      prompt: 'work',
      systemPromptMode: 'default',
      provider: 'openai',
      model: 'gpt-4o',
      maxTurns: 3,
      maxBudgetUsd: 2.5,
      sandboxFailIfNoSandbox: true,
    });

    expect(config).toMatchObject({
      provider: 'openai',
      model: 'gpt-4o',
      apiKey: 'worker-test-key',
      apiBaseUrl: 'http://127.0.0.1:9999/v1',
      maxTurns: 3,
      maxBudgetUsd: 2.5,
      sandboxFailIfNoSandbox: true,
    });
  });

  it('uses explicit safe defaults when the parent omits optional fields', () => {
    const config = buildChildEngineConfig({
      name: 'child',
      prompt: 'work',
      systemPromptMode: 'default',
    });

    expect(config.provider).toBe('anthropic');
    expect(config.model).toBe('claude-sonnet-4-20250514');
    expect(config.maxTurns).toBe(15);
    expect(config.maxBudgetUsd).toBeNull();
    expect('sandboxFailIfNoSandbox' in config).toBe(false);
  });
});
