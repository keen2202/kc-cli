// Agent Tool - Lightweight entry: schema + metadata + permission check + delegating call.
// Heavy runtime (orchestrator, agent config factory, tool registry) is deferred to impl.ts
// and loaded on first Agent invocation via dynamic import.

import { buildTool } from '../../Tool.js';
import type { PermissionResult } from '../../permissions/protocol.js';
import { askDecision } from '../../permissions/decisions.js';
import { AGENT_TYPE_LIST, AgentInputSchema, type AgentInput } from './protocol.js';

export type { AgentInput };

export const tool = buildTool<AgentInput, string>({
  name: 'Agent',
  description:
    'Spawn sub-agents for parallel task execution. Use agent_type for pre-configured specialists ' +
    `(${AGENT_TYPE_LIST}).`,

  inputSchema: AgentInputSchema,

  call: async (input, context, onProgress) => {
    const { executeAgent } = await import('./impl.js');
    return executeAgent(input, context, onProgress);
  },

  checkPermissions: (input): PermissionResult =>
    askDecision(`Spawn sub-agent: ${input.description || input.prompt.slice(0, 50)}...`),

  prompt: () =>
    'Spawn sub-agents for parallel work. Use agent_type for pre-configured specialists.',

  getToolUseSummary: (input) =>
    `Agent: ${input.description || input.prompt.slice(0, 50)}...`,
  getActivityDescription: (input) =>
    `Spawning sub-agent: ${input.agent_type || 'general'}`,
});
