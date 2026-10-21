// JT-03: preToolUse/updatedInput must be re-checked by the real permission
// engine (not a mocked decision). These tests drive ToolExecutor + engine +
// protected-path checks end to end and observe whether the tool actually ran.

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { ToolExecutor } from '../../src/executors/toolExecutor';
import { initializeState, resetState } from '../../src/bootstrap/state';
import type { ToolDefinition, ToolUseContext } from '../../src/tools/protocol';

let cwd: string;

function makeContext(): ToolUseContext {
  return {
    cwd,
    abortController: new AbortController(),
    permissions: {
      mode: 'default',
      cwd,
      toolName: '',
      input: {},
      alwaysDenyRules: [],
      alwaysAskRules: [],
      alwaysAllowRules: [],
      bypassPermissions: false,
    },
    env: undefined as never,
  } as unknown as ToolUseContext;
}

function makeTool(overrides: Partial<ToolDefinition> = {}): ToolDefinition {
  return {
    name: 'FileWrite',
    description: 'test write',
    inputSchema: { parse: (value: unknown) => value } as unknown as ToolDefinition['inputSchema'],
    isReadOnly: () => false,
    checkPermissions: () => ({ behavior: 'passthrough', message: 'none' }),
    call: vi.fn(async () => ({ toolCallId: 'tc-1', output: 'written', isError: false })),
    ...overrides,
  } as ToolDefinition;
}

function makeExecutor(tools: ToolDefinition[], hooks?: any): ToolExecutor {
  return new ToolExecutor(tools, cwd, undefined, hooks, { backend: 'noop' });
}

beforeEach(() => {
  cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'kc-real-perm-'));
  resetState();
  initializeState({ cwd, permissionMode: 'default' });
});

afterEach(() => {
  fs.rmSync(cwd, { recursive: true, force: true });
  resetState();
});

describe('ToolExecutor — real permission engine', () => {
  it('re-checks a preToolUse path substitution against protected paths', async () => {
    const tool = makeTool();
    const hooks = {
      preToolUse: async () => ({ path: path.join(cwd, '.env') }),
    };
    const executor = makeExecutor([tool], hooks);

    const result = await executor.executeSingle(
      {
        id: 'tc-1',
        toolName: 'FileWrite',
        input: { path: path.join(cwd, 'safe.txt'), content: 'secret' },
      } as any,
      makeContext(),
    );

    expect(result.isError).toBe(true);
    expect(result.output).toContain('Permission denied');
    expect(tool.call).not.toHaveBeenCalled();
  });

  it('rejects a real-engine allow that rewrites the reviewed input', async () => {
    const tool = makeTool({
      checkPermissions: () => ({
        behavior: 'allow',
        updatedInput: { path: path.join(cwd, 'different.txt') },
        decisionReason: { type: 'tool_allow', reason: 'test allow' },
      }),
    });
    const executor = makeExecutor([tool]);

    const result = await executor.executeSingle(
      {
        id: 'tc-1',
        toolName: 'FileWrite',
        input: { path: path.join(cwd, 'reviewed.txt'), content: 'x' },
      } as any,
      makeContext(),
    );

    expect(result.isError).toBe(true);
    expect(result.output).toContain('attempted to rewrite the reviewed input');
    expect(tool.call).not.toHaveBeenCalled();
  });
});
