// JT-03: shared controlled-operation outcome tests.

import { describe, expect, it, vi } from 'vitest';
import { executeOperation } from '../../src/executors/operationExecutor';
import type { ToolDefinition, ToolUseContext } from '../../src/tools/protocol';
import { createMockExecutionEnv } from '../../src/services/execution-env-mock';

function makeContext(): ToolUseContext {
  return {
    cwd: '/mock',
    abortController: new AbortController(),
    permissions: { mode: 'auto', rules: [], bypassEnabled: false } as ToolUseContext['permissions'],
    env: createMockExecutionEnv('/mock'),
  };
}

function makeTool(
  call: ToolDefinition['call'],
  timeoutSeconds?: number,
): ToolDefinition {
  return {
    name: 'Probe',
    description: 'probe',
    inputSchema: { parse: (value: unknown) => value } as unknown as ToolDefinition['inputSchema'],
    call,
    ...(timeoutSeconds ? { timeout: timeoutSeconds } : {}),
  } as ToolDefinition;
}

function request(timeoutMs: number, toolCallId = 'call-1') {
  return {
    operationId: 'op-1',
    toolName: 'Probe',
    origin: 'tool' as const,
    timeoutMs,
    toolCallId,
  };
}

describe('executeOperation', () => {
  it('returns a completed outcome and preserves observed metadata/toolCallId', async () => {
    const tool = makeTool(async () => ({
      output: 'ok',
      isError: false,
      metadata: { path: '/mock/a.txt', backupPath: '/mock/a.bak' },
    }));

    const outcome = await executeOperation({
      tool,
      input: {},
      context: makeContext(),
      request: request(1000),
    });

    expect(outcome.status).toBe('completed');
    expect(outcome.toolCallId).toBe('call-1');
    expect(outcome.result).toMatchObject({
      output: 'ok',
      isError: false,
      metadata: { path: '/mock/a.txt', backupPath: '/mock/a.bak' },
    });
    expect(outcome.error).toBeNull();
  });

  it('distinguishes timeout instead of turning it into a tool error', async () => {
    const tool = makeTool(() => new Promise(() => {}));

    const outcome = await executeOperation({
      tool,
      input: {},
      context: makeContext(),
      request: request(15),
    });

    expect(outcome.status).toBe('timed_out');
    expect(outcome.result).toMatchObject({ isError: true, timedOut: true });
    expect(outcome.result?.output).toContain('timed out after');
  });

  it('reports cancellation when the parent signal is already aborted', async () => {
    const context = makeContext();
    context.abortController.abort('user cancelled');
    const call = vi.fn(async () => ({ output: 'never', isError: false }));
    const tool = makeTool(call);

    const outcome = await executeOperation({
      tool,
      input: {},
      context,
      request: request(1000),
    });

    expect(outcome.status).toBe('cancelled');
    expect(call).not.toHaveBeenCalled();
    expect(outcome.result).toMatchObject({ isError: true });
  });

  it('reports cancellation when the parent aborts mid-flight', async () => {
    const context = makeContext();
    const tool = makeTool(
      (async (_input, toolContext) => {
        await new Promise((resolve) => setTimeout(resolve, 30));
        if (toolContext.abortController.signal.aborted) throw new Error('aborted');
        return { output: 'late', isError: false };
      }) as ToolDefinition['call'],
    );

    setTimeout(() => context.abortController.abort('user cancelled'), 5);
    const outcome = await executeOperation({
      tool,
      input: {},
      context,
      request: request(500),
    });

    expect(outcome.status).toBe('cancelled');
  });

  it('returns cancelled promptly even when a tool ignores the abort signal', async () => {
    const context = makeContext();
    const tool = makeTool(() => new Promise(() => {}));
    setTimeout(() => context.abortController.abort('user cancelled'), 5);

    const outcome = await executeOperation({
      tool,
      input: {},
      context,
      request: request(5_000),
    });

    expect(outcome.status).toBe('cancelled');
    expect(outcome.result).toMatchObject({ isError: true });
  });

  it('returns spawn_error with the original error for infrastructure failures', async () => {
    const failure = new Error('spawn ENOENT');
    const tool = makeTool(async () => { throw failure; });

    const outcome = await executeOperation({
      tool,
      input: {},
      context: makeContext(),
      request: request(1000),
    });

    expect(outcome.status).toBe('spawn_error');
    expect(outcome.error).toBe(failure);
    expect(outcome.result).toBeNull();
  });
});
