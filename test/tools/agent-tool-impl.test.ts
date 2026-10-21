// JT-10/JT-06: AgentTool surfaces the child job outcome and provider usage.
//
// The orchestrator is doubled at its module seam; AgentTool's formatting and
// metadata derivation stay real.

import { describe, it, expect, vi } from 'vitest';

vi.mock('../../src/orchestrator/agent-orchestrator.js', () => ({
  getOrchestrator: () => ({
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
  }),
}));

vi.mock('../../src/tools.js', () => ({
  toolRegistry: { getAllTools: () => [] },
}));

import { executeAgent } from '../../src/tools/AgentTool/impl';

describe('AgentTool result metadata (JT-10)', () => {
  it('reports child usage and job outcome alongside tokens', async () => {
    const result = await executeAgent(
      { prompt: 'do work' } as never,
      {} as never,
    );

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
