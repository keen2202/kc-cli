// Team Create Tool - Lightweight entry: schema + metadata + permission check + delegating call.
// Heavy runtime (orchestrator, agent config factory) is deferred to team-create-impl.ts
// and loaded on first TeamCreate invocation via dynamic import.

import { buildTool } from '../Tool.js';
import type { PermissionResult } from '../permissions/protocol.js';
import { TeamCreateInputSchema, type TeamCreateInput } from './team-create-schema.js';

export type { TeamCreateInput } from './team-create-schema.js';

export const tool = buildTool<TeamCreateInput, string>({
  name: 'TeamCreate',
  description:
    'Spawn multiple sub-agents in parallel for batch processing. Use wait_for_all=true to wait for completion.',

  inputSchema: TeamCreateInputSchema,

  call: async (input, context, onProgress) => {
    const { executeTeamCreate } = await import('./team-create-impl.js');
    return executeTeamCreate(input, context, onProgress);
  },

  checkPermissions: (input, context): PermissionResult => ({
    behavior: 'ask',
    message: `Create team with ${input.agents.length} agent(s)`,
  }),

  isReadOnly: () => false,
  isConcurrencySafe: () => false, // Spawning multiple agents has side effects
  isDestructive: () => false,

  prompt: () =>
    'Spawn multiple sub-agents in parallel for batch processing.',

  getToolUseSummary: (input) =>
    `TeamCreate: ${input.agents.length} agent(s)`,
  getActivityDescription: (input) =>
    `Creating team of ${input.agents.length} agents`,
});
