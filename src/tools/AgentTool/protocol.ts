import { z } from 'zod';

// Static metadata only. The runtime list remains available in impl.ts for
// validation error messages; this entry must not import the orchestrator at
// startup (Task 1.7).
export const AGENT_TYPE_LIST =
  'researcher, implementer, verifier, explorer, general, frontend, backend, fullstack, code-reviewer, tester, architect, product-manager';

export const AgentInputSchema = z.object({
  prompt: z.string().describe('Instructions for the sub-agent'),
  description: z.string().optional().describe('Brief description of the task'),
  timeout: z.number().default(300).describe('Timeout in seconds'),
  agent_type: z
    .string()
    .optional()
    .describe(`Pre-defined agent type: ${AGENT_TYPE_LIST}`),
  background: z
    .boolean()
    .default(false)
    .describe('Run in background (return immediately with agent ID)'),
  workspace_isolation: z
    .boolean()
    .default(false)
    .describe(
      'Give this sub-agent its own Git worktree lease (required for parallel writes; blocks when the workspace is not a Git repo)',
    ),
});

export type AgentInput = z.infer<typeof AgentInputSchema>;
