// JT-03: structured shell process outcomes.

import { describe, expect, it } from 'vitest';
import * as os from 'node:os';
import type { ToolUseContext } from '../../src/tools/protocol';
import { createMockExecutionEnv, type MockShell } from '../../src/services/execution-env-mock';
import { createLocalExecutionEnv } from '../../src/services/execution-env-local';
import { tool as BashTool } from '../../src/tools/BashTool/index';
import { tool as RunTool } from '../../src/tools/RunTool/index';

function context(env: ToolUseContext['env']): ToolUseContext {
  return {
    cwd: os.tmpdir(),
    abortController: new AbortController(),
    permissions: { mode: 'auto', rules: [], bypassEnabled: false } as ToolUseContext['permissions'],
    env,
  };
}

describe('structured shell outcomes', () => {
  it.each([
    [0, 'fixture stdout', '', false],
    [7, '', 'fixture stderr', true],
  ])('returns a completed Run result with exit code %d preserved', async (exitCode, stdout, stderr, isError) => {
    const env = createMockExecutionEnv('/mock');
    (env.shell as MockShell).setDefault({ stdout, stderr, exitCode });
    const input = RunTool.inputSchema.parse({ command: 'node fixture.cjs', timeout: 1 });
    const result = await RunTool.call(input, context(env));
    expect(result.isError).toBe(isError);
    expect(result.metadata).toMatchObject({ exitCode });
    expect(isError ? result.message : result.output).toContain(stdout || stderr);
  });

  it('reports a timed-out command without labeling it exit-1 failure', async () => {
    const env = createMockExecutionEnv('/mock');
    (env.shell as any).setDefault({
      stdout: '',
      stderr: 'still running',
      exitCode: 1,
      status: 'timed_out',
    });

    const result: any = await BashTool.call(
      { command: 'sleep 60', timeout: 1, background: false },
      context(env),
    );

    expect(result.isError).toBe(true);
    expect(result.message).toContain('timed out');
    expect(result.metadata).toMatchObject({ processOutcome: 'timed_out', timedOut: true });
  });

  it('reports a spawn failure as infrastructure, not a command exit', async () => {
    const env = createMockExecutionEnv('/mock');
    (env.shell as any).setDefault({ stdout: '', stderr: 'ENOENT', exitCode: 1, status: 'spawn_error' });

    const result: any = await RunTool.call({ command: 'missing-binary', timeout: 1 }, context(env));

    expect(result.isError).toBe(true);
    expect(result.message).toContain('could not start');
    expect(result.metadata).toMatchObject({ processOutcome: 'spawn_error' });
  });

  it('LocalShell marks a real timeout as timed_out', async () => {
    const env = createLocalExecutionEnv(os.tmpdir());
    const result = await env.shell.exec('node -e "setTimeout(()=>{}, 5000)"', {
      timeout: 150,
    });

    expect(result.status).toBe('timed_out');
  });

  it('LocalShell marks a normal command as completed', async () => {
    const env = createLocalExecutionEnv(os.tmpdir());
    const result = await env.shell.exec('node -e "console.log(1)"', { timeout: 5000 });

    expect(result.status).toBe('completed');
    expect(result.exitCode).toBe(0);
  });
});
