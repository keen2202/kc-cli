// JT-10/JT-06: AgentTool surfaces the child job outcome and provider usage.
//
// The orchestrator is doubled at its module seam; AgentTool's formatting and
// metadata derivation stay real.

import { describe, it, expect, vi } from 'vitest';
import { getOrchestrator } from '../../src/orchestrator/agent-orchestrator.js';
import { registerBuiltInTools, toolRegistry } from '../../src/tools.js';
import { createToolContext } from '../helpers/tool-context.js';

vi.mock('../../src/orchestrator/agent-orchestrator.js', () => ({
  getOrchestrator: vi.fn(() => ({
    spawn: async () => 'agent-1',
    getWorkspaceLease: () => null,
    waitForCompletion: async () => ({
      agentId: 'agent-1',
      name: 'child',
      success: true,
      output: 'child output',
      toolUseCount: 2,
      totalTokensUsed: 12,
      duration: 5,
      meta: {
        usage: { inputTokens: 7, outputTokens: 5, totalTokens: 12 },
        jobOutcome: { status: 'succeeded', stopReason: 'task_satisfied' },
      },
    }),
  })),
}));

describe('AgentTool result metadata (JT-10)', () => {
  it('uses the registered tool pool and reports child usage and job outcome', async () => {
    await registerBuiltInTools();
    const agent = toolRegistry.getTool('Agent')!;
    const result = await agent.call(agent.inputSchema.parse({ prompt: 'do work' }), createToolContext());

    expect(getOrchestrator).toHaveBeenCalledWith(toolRegistry.getAllTools());
    expect(result.output).toContain('Child job outcome: succeeded');
    expect(result.output).toContain('Child usage: 12 tokens (in 7 / out 5)');
    expect(result.metadata).toMatchObject({
      agent_id: 'agent-1',
      success: true,
      total_tokens_used: 12,
      child_job_outcome: 'succeeded',
      child_usage: { inputTokens: 7, outputTokens: 5, totalTokens: 12 },
    });
  });
});
