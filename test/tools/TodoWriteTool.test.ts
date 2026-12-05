import { describe, expect, it } from 'vitest';
import { tool } from '../../src/tools/TodoWriteTool/index.js';
import { createToolContext } from '../helpers/tool-context.js';

describe('TodoWrite tool', () => {
  const context = createToolContext();

  it('applies defaults, renders progress, and replaces or clears the list', async () => {
    const input = tool.inputSchema.parse({ todos: [
      { content: 'Inspect project' },
      { content: 'Run checks', status: 'in_progress', priority: 'high' },
      { content: 'Read changelog', status: 'completed', priority: 'low' },
    ] });
    expect(tool.checkPermissions?.(input, context)?.behavior).toBe('allow');
    const first = await tool.call(input, context);
    expect(first).toMatchObject({ isError: false, metadata: { total: 3, completed: 1, pending: 1 } });
    expect(first.output.split('\n')).toEqual([
      '3 todo(s):', '  ○ 🟡 Inspect project', '  → 🔴 Run checks', '  ✓ 🟢 Read changelog',
    ]);

    const replacement = tool.inputSchema.parse({ todos: [{ content: 'Review results', status: 'completed' }] });
    const second = await tool.call(replacement, context);
    expect(second.metadata).toMatchObject({ total: 1, completed: 1, pending: 0 });
    expect(second.output).not.toContain('Inspect project');
    expect((await tool.call({ todos: [] }, context)).output).toBe('Todo list cleared');
  });
});
