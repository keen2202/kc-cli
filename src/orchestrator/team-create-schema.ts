import { z } from 'zod';

// Static metadata only. The runtime list remains available in
// team-create-impl.ts for validation error messages; this entry must not
// import the orchestrator at startup (Task 1.7).
const AGENT_TYPE_LIST =
  'researcher, implementer, verifier, explorer, general, frontend, backend, fullstack, code-reviewer, tester, architect, product-manager';

const TeamAgentConfigSchema = z.object({
  name: z.string().describe('Unique name for this sub-agent'),
  agent_type: z
    .string()
    .optional()
    .describe(`Pre-defined agent type: ${AGENT_TYPE_LIST}`),
  prompt: z.string().describe('Task instruction for this agent'),
  tools_allow: z
    .array(z.string())
    .optional()
    .describe('Whitelist of allowed tool names'),
  tools_deny: z
    .array(z.string())
    .optional()
    .describe('Blacklist of denied tool names'),
  max_turns: z
    .number()
    .optional()
    .describe('Maximum number of LLM turns'),
  timeout: z
    .number()
    .optional()
    .describe('Timeout in seconds (default: 300)'),
});

export const TeamCreateInputSchema = z.object({
  agents: z
    .array(TeamAgentConfigSchema)
    .describe('Array of agent configurations to spawn'),
  wait_for_all: z
    .boolean()
    .default(false)
    .describe('Wait for all agents to complete before returning'),
  timeout: z
    .number()
    .optional()
    .describe('Overall timeout for wait_for_all mode (seconds)'),
});

export type TeamCreateInput = z.infer<typeof TeamCreateInputSchema>;
