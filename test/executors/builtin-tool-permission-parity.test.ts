import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { initializeState, resetState } from '../../src/bootstrap/state.js';
import { ToolExecutor } from '../../src/executors/toolExecutor.js';
import type { ToolCall } from '../../src/core/conversation.js';
import { registerBuiltInTools, toolRegistry } from '../../src/tools.js';
import { TOOL_MANIFEST } from '../../src/tools/registry.js';
import type { ToolName } from '../../src/tools/protocol.js';
import { createToolContext } from '../helpers/tool-context.js';

// Recorded against 8df64d1, before the authorization constructors and executor split.
const fixtures = [
  { name: 'Agent', input: { prompt: 'Summarize the fixture' }, intrinsic: 'ask' },
  { name: 'AskUser', input: { question: 'Choose a fixture' }, intrinsic: 'allow-empty' },
  { name: 'Bash', input: { command: 'ls' }, intrinsic: 'allow-input' },
  { name: 'Config', input: { action: 'set', key: 'memory.enabled', value: 'false' }, intrinsic: 'ask' },
  { name: 'Deploy', input: { target: 'local', environment: 'staging' }, intrinsic: 'ask' },
  { name: 'Docker', input: { command: 'ps' }, intrinsic: 'allow-input' },
  { name: 'FileEdit', input: { file_path: 'sample.txt', edits: [{ old_string: 'before', new_string: 'after' }] }, intrinsic: 'ask' },
  { name: 'FileRead', input: { path: 'sample.txt' }, intrinsic: 'allow-input' },
  { name: 'FileRestore', input: { action: 'undo-last' }, intrinsic: 'ask' },
  { name: 'FileWrite', input: { path: 'sample.txt', content: 'fixture' }, intrinsic: 'ask' },
  { name: 'Git', input: { command: 'status' }, intrinsic: 'allow-input' },
  { name: 'Glob', input: { pattern: '*.txt' }, intrinsic: 'allow-empty' },
  { name: 'Grep', input: { pattern: 'fixture' }, intrinsic: 'allow-empty' },
  { name: 'Monitor', input: { metric: 'memory' }, intrinsic: 'allow-empty' },
  { name: 'Run', input: { command: 'node --version' }, intrinsic: 'ask' },
  { name: 'Sql', input: { query: 'SELECT 1', database: 'fixture.sqlite' }, intrinsic: 'allow-input' },
  { name: 'TaskCreate', input: { command: 'node --version' }, intrinsic: 'ask' },
  { name: 'TaskGet', input: { task_id: 'fixture-task' }, intrinsic: 'allow-empty' },
  { name: 'TodoWrite', input: { todos: [{ content: 'Review the fixture' }] }, intrinsic: 'allow-empty' },
  { name: 'WebFetch', input: { url: 'https://example.com/reference' }, intrinsic: 'ask' },
  { name: 'WebSearch', input: { query: 'fixture query' }, intrinsic: 'allow-input' },
] as const satisfies ReadonlyArray<{ name: ToolName; input: unknown; intrinsic: 'ask' | 'allow-input' | 'allow-empty' }>;

describe('built-in tool permission parity', () => {
  let cwd: string;

  beforeAll(registerBuiltInTools);
  beforeEach(() => {
    cwd = mkdtempSync(path.join(tmpdir(), 'kc-permission-parity-'));
    resetState();
    initializeState({ cwd, permissionMode: 'default' });
  });
  afterEach(() => {
    resetState();
    rmSync(cwd, { recursive: true, force: true });
  });

  it('includes every tool declared under src/tools', () => {
    const names = TOOL_MANIFEST.filter((tool) => tool.modulePath.startsWith('./')).map((tool) => tool.name);
    expect(fixtures.map(({ name }) => name).sort()).toEqual(names.sort());
  });

  it.each([
    { policy: 'allow', rule: 'alwaysAllowRules' },
    { policy: 'ask', rule: 'alwaysAskRules' },
    { policy: 'deny', rule: 'alwaysDenyRules' },
  ] as const)('keeps the recorded decisions for a matching $policy policy', async ({ policy, rule }) => {
    const tools = fixtures.map(({ name }) => {
      const tool = toolRegistry.getTool(name);
      if (!tool) throw new Error(`Built-in tool was not registered: ${name}`);
      return tool;
    });
    const calls = fixtures.map(({ name, input }, index): ToolCall => ({
      id: name,
      toolName: name,
      input: tools[index]!.inputSchema.parse(input),
      status: 'pending',
    }));
    const executor = new ToolExecutor(tools, cwd, { [rule]: calls.map(({ toolName }) => toolName) }, undefined, { backend: 'noop' });
    const decisions = await executor.batchPermissionCheck(calls, createToolContext(cwd));

    const actual = decisions.map((decision, index) => ({
      tool: calls[index]!.toolName,
      behavior: decision.behavior,
      reason: 'decisionReason' in decision ? decision.decisionReason?.type ?? null : null,
      updatedInput: 'updatedInput' in decision ? decision.updatedInput : undefined,
    }));
    const expected = fixtures.map(({ name, intrinsic }, index) => {
      if (policy === 'deny') return { tool: name, behavior: 'deny', reason: 'policy_deny', updatedInput: undefined };
      if (intrinsic === 'ask') return { tool: name, behavior: 'ask', reason: null, updatedInput: undefined };
      return { tool: name, behavior: 'allow', reason: 'readonly', updatedInput: intrinsic === 'allow-empty' ? {} : calls[index]!.input };
    });
    expect(actual).toEqual(expected);
  });
});
