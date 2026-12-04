// Execution behaviour matrix (refactor phase P2 / T14).
//
// Two controlled-execution paths exist: `operationExecutor` (tool calls) and
// `controlledCommand` (operator-approved verification commands). They look
// similar but are NOT the same contract — before merging any mechanics into a
// shared kernel, this file pins what each path actually does for the same
// stimulus, so the extraction in T15 is provably behaviour-preserving.
//
// Reading guide: every row marked "intentional" must survive the refactor;
// rows marked "historical" are candidates for alignment but are asserted as-is
// until a separate decision changes them.

import { describe, it, expect, vi } from 'vitest';
import { z } from 'zod';

import { executeOperation } from '../../src/executors/operationExecutor';
import { executeControlledCommand, createCommandRegistry } from '../../src/executors/controlledCommand';
import { createMockExecutionEnv } from '../../src/services/execution-env-mock';
import type { ToolDefinition, ToolUseContext } from '../../src/tools/protocol';

const WORKSPACE = process.platform === 'win32' ? 'C:\\tmp\\kc-exec-matrix' : '/tmp/kc-exec-matrix';

function makeTool(call: ToolDefinition['call']): ToolDefinition {
  return {
    name: 'ProbeTool',
    description: 'behaviour matrix probe',
    inputSchema: z.object({}).passthrough(),
    call,
  } as ToolDefinition;
}

function makeContext(env: ReturnType<typeof createMockExecutionEnv>['env']): ToolUseContext {
  return {
    cwd: WORKSPACE,
    abortController: new AbortController(),
    permissions: {} as ToolUseContext['permissions'],
    env,
  };
}

function neverResolves<T>(): Promise<T> {
  return new Promise<T>(() => {
    /* intentionally pending until the deadline fires */
  });
}

const hang = (): Promise<never> => neverResolves<never>();

describe('execution behaviour matrix: operationExecutor (tool path)', () => {
  const env = createMockExecutionEnv(WORKSPACE).env;

  it('completes: returns the tool result unchanged', async () => {
    const tool = makeTool(async () => ({ output: 'ok', isError: false, metadata: { k: 1 } }));
    const outcome = await executeOperation({
      tool,
      input: {},
      context: makeContext(env),
      request: { operationId: 'op1', toolName: 'ProbeTool', origin: 'tool', timeoutMs: 5_000 },
    });

    expect(outcome.status).toBe('completed');
    expect(outcome.result?.output).toBe('ok');
    expect(outcome.result?.isError).toBe(false);
    expect(outcome.result?.metadata).toEqual({ k: 1 });
    expect(outcome.error).toBeNull();
  });

  it('timeout: timed_out + timedOut flag + human message (intentional)', async () => {
    const tool = makeTool(hang);
    const outcome = await executeOperation({
      tool,
      input: {},
      context: makeContext(env),
      request: { operationId: 'op2', toolName: 'ProbeTool', origin: 'tool', timeoutMs: 40 },
    });

    expect(outcome.status).toBe('timed_out');
    expect(outcome.result?.timedOut).toBe(true);
    expect(outcome.result?.isError).toBe(true);
    expect(outcome.result?.output).toMatch(/timed out after 0\.04s/);
  });

  it('pre-aborted parent: cancelled before start, distinct message (intentional)', async () => {
    const context = makeContext(env);
    context.abortController.abort();
    const tool = makeTool(async () => ({ output: 'never', isError: false }));

    const outcome = await executeOperation({
      tool,
      input: {},
      context,
      request: { operationId: 'op3', toolName: 'ProbeTool', origin: 'tool', timeoutMs: 5_000 },
    });

    expect(outcome.status).toBe('cancelled');
    expect(outcome.result?.output).toMatch(/cancelled before it started/);
  });

  it('abort during run: cancelled, not spawn_error', async () => {
    const context = makeContext(env);
    const tool = makeTool(async () => {
      await new Promise((r) => setTimeout(r, 30));
      return { output: 'late', isError: false };
    });

    const pending = executeOperation({
      tool,
      input: {},
      context,
      request: { operationId: 'op4', toolName: 'ProbeTool', origin: 'tool', timeoutMs: 5_000 },
    });
    setTimeout(() => context.abortController.abort(), 5);

    const outcome = await pending;
    expect(outcome.status).toBe('cancelled');
    expect(outcome.result?.output).toMatch(/was cancelled/);
  });

  it('tool throws: spawn_error carrying the original error (intentional)', async () => {
    const tool = makeTool(async () => {
      throw new Error('boom');
    });

    const outcome = await executeOperation({
      tool,
      input: {},
      context: makeContext(env),
      request: { operationId: 'op5', toolName: 'ProbeTool', origin: 'tool', timeoutMs: 5_000 },
    });

    expect(outcome.status).toBe('spawn_error');
    expect(outcome.error?.message).toBe('boom');
    expect(outcome.result).toBeNull();
  });
});

describe('execution behaviour matrix: controlledCommand (verification path)', () => {
  const registry = createCommandRegistry(
    [
      { commandId: 'ok', command: 'echo hi', timeoutMs: 5_000 },
      { commandId: 'slow', command: 'sleep', timeoutMs: 1_000 },
    ],
    { workspaceRoot: WORKSPACE },
  );
  const allow = async () => ({ behavior: 'allow' as const });

  function makeShell(exec: (command: string, options: { signal?: AbortSignal }) => Promise<unknown>) {
    return { exec: vi.fn(exec) } as never;
  }

  /**
   * A shell that honours its abort signal, like the real backends do. This
   * matters: cancellation on this path is delegated to the shell, so a backend
   * that ignored `signal` would surface an abort as `timed_out` once the
   * deadline fires. Pinned here so the shared kernel keeps that contract.
   */
  function hangingShell() {
    return makeShell(
      (_command, options) =>
        new Promise((_resolve, reject) => {
          options.signal?.addEventListener('abort', () => reject(new Error('aborted by signal')), {
            once: true,
          });
        }),
    );
  }

  it('completes: exit code and streams are reported', async () => {
    const shell = makeShell(async () => ({ stdout: 'hi\n', stderr: '', exitCode: 0, status: 'completed' }));
    const outcome = await executeControlledCommand({
      request: { commandId: 'ok', origin: 'verification' },
      registry,
      shell,
      authorize: allow,
    });

    expect(outcome.status).toBe('completed');
    expect(outcome.exitCode).toBe(0);
    expect(outcome.stdout).toBe('hi\n');
    expect(outcome.sandboxed).toBe(false);
  });

  it('timeout: timed_out with timeout:<ms> reason and no exit code (intentional)', async () => {
    const shell = hangingShell();
    const outcome = await executeControlledCommand({
      request: { commandId: 'slow', origin: 'verification' },
      registry,
      shell,
      authorize: allow,
    });

    expect(outcome.status).toBe('timed_out');
    expect(outcome.exitCode).toBeNull();
    expect(outcome.error).toBe('timeout:1000ms');
  }, 15_000);

  it('pre-aborted signal: cancelled without executing the shell (intentional)', async () => {
    const shell = makeShell(async () => ({ stdout: 'never', stderr: '', exitCode: 0 }));
    const controller = new AbortController();
    controller.abort();

    const outcome = await executeControlledCommand({
      request: { commandId: 'ok', origin: 'verification', signal: controller.signal },
      registry,
      shell,
      authorize: allow,
    });

    expect(outcome.status).toBe('cancelled');
    expect((shell as unknown as { exec: ReturnType<typeof vi.fn> }).exec).not.toHaveBeenCalled();
  });

  it('abort during run: cancelled (the shell honours the signal)', async () => {
    const shell = hangingShell();
    const controller = new AbortController();
    const pending = executeControlledCommand({
      request: { commandId: 'slow', origin: 'verification', signal: controller.signal },
      registry,
      shell,
      authorize: allow,
    });
    setTimeout(() => controller.abort(), 20);

    const outcome = await pending;
    expect(outcome.status).toBe('cancelled');
  });

  it('unapproved command: denied before any sandbox or shell work (intentional)', async () => {
    const shell = makeShell(async () => ({ stdout: '', stderr: '', exitCode: 0 }));
    const outcome = await executeControlledCommand({
      request: { commandId: 'not-registered', origin: 'verification' },
      registry,
      shell,
      authorize: allow,
    });

    expect(outcome.status).toBe('denied');
    expect(outcome.error).toBe('unapproved_command:not-registered');
  });

  it('strict job without a sandbox: sandbox_unavailable, never a silent host run (intentional)', async () => {
    const shell = makeShell(async () => ({ stdout: '', stderr: '', exitCode: 0 }));
    const outcome = await executeControlledCommand({
      request: { commandId: 'ok', origin: 'verification' },
      registry,
      shell,
      authorize: allow,
      requireSandbox: true,
    });

    expect(outcome.status).toBe('sandbox_unavailable');
    expect((shell as unknown as { exec: ReturnType<typeof vi.fn> }).exec).not.toHaveBeenCalled();
  });

  it('shell throws: spawn_error with the message (intentional)', async () => {
    const shell = makeShell(async () => {
      throw new Error('spawn failed');
    });
    const outcome = await executeControlledCommand({
      request: { commandId: 'ok', origin: 'verification' },
      registry,
      shell,
      authorize: allow,
    });

    expect(outcome.status).toBe('spawn_error');
    expect(outcome.error).toBe('spawn failed');
  });

  it('historical divergence: denied/unavailable outcomes carry no authorization when spec is missing', async () => {
    // Documented difference vs the tool path: the verification path reports
    // policy failures as statuses, the tool path reports them as ToolResult
    // errors handled by ToolExecutor. Keep both; do not "unify" here.
    const shell = makeShell(async () => ({ stdout: '', stderr: '', exitCode: 0 }));
    const outcome = await executeControlledCommand({
      request: { commandId: 'not-registered', origin: 'verification' },
      registry,
      shell,
    });

    expect(outcome.authorization).toBeUndefined();
    expect(outcome.command).toBe('');
  });
});
