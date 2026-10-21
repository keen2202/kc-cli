/**
 * AgentTool heavy runtime — loaded lazily on first Agent invocation via dynamic import.
 *
 * This module contains everything that pulls in the orchestrator, agent config
 * factory, and tool registry. None of these execute at tool-registration time;
 * they are deferred until the user actually invokes the Agent tool.
 */

import { toolResult, toolError } from '../../Tool.js';
import type { ToolResult as ToolResultType } from '../protocol.js';
import type { ToolUseContext } from '../protocol.js';
import type { SubAgentSpawnConfig } from '../../orchestrator/types.js';
import { getOrchestrator } from '../../orchestrator/agent-orchestrator.js';
import { createAgentConfig, listAgentTypes } from '../../orchestrator/agent-definitions.js';
import { secondsToMs } from '../../utils/timeout.js';
import type { AgentInput } from './index.js';

export async function executeAgent(
  input: AgentInput,
  context: ToolUseContext,
  // Accepted for ToolDefinition.call conformance; Agent execution reports no
  // incremental progress.
  _onProgress?: (progress: unknown) => void,
): Promise<ToolResultType<string>> {
  try {
    // toolRegistry is imported dynamically inside the function body to keep
    // the ESM cycle safe: src/tools.ts will later statically import this
    // tool's entry, and this impl imports toolRegistry from src/tools.ts.
    // Keeping the access inside the function body (not at module top level)
    // ensures the cycle resolves correctly.
    const { toolRegistry } = await import('../../tools.js');
    const tools = toolRegistry.getAllTools();
    const orchestrator = getOrchestrator(tools);

    let config: SubAgentSpawnConfig;

    if (input.agent_type) {
      const agentConfig = createAgentConfig(input.agent_type, input.prompt, {
        timeoutSeconds: input.timeout,
      });
      if (!agentConfig) {
        return toolError(
          `Unknown agent type: ${input.agent_type}. Available types: ${listAgentTypes().join(', ')}`
        );
      }
      config = agentConfig;
    } else {
      config = {
        name: input.description || `agent-${Date.now()}`,
        prompt: input.prompt,
        systemPromptMode: 'default',
        timeoutSeconds: input.timeout,
      };
    }

    if (input.workspace_isolation) {
      // JT-10: opt-in isolation for write-capable sub-agents. Spawn fails
      // (rather than sharing the parent directory) when no lease is possible.
      config = { ...config, workspaceIsolation: true };
    }

    const agentId = await orchestrator.spawn(config, context);
    const lease = orchestrator.getWorkspaceLease(agentId);
    const workspaceMeta = lease
      ? { workspace_lease: lease.leaseId, workspace_worktree: lease.worktreePath }
      : {};

    // If background mode, return immediately with the agent ID
    if (input.background) {
      return toolResult(
        `Sub-agent spawned in background.\nAgent ID: ${agentId}\nTask: ${input.description || input.prompt.slice(0, 100)}` +
          (lease?.worktreePath ? `\nIsolated worktree: ${lease.worktreePath}` : ''),
        {
          metadata: {
            agent_id: agentId,
            agent_type: input.agent_type || 'general',
            background: true,
            status: 'running',
            ...workspaceMeta,
          },
        }
      );
    }

    // Wait for the sub-agent to complete
    const result = await orchestrator.waitForCompletion(
      agentId,
      secondsToMs(input.timeout, 300_000)
    );

    const childOutcome = result.meta?.jobOutcome;
    const usage = result.meta?.usage;
    const outcomeNote = childOutcome
      ? `\n\nChild job outcome: ${childOutcome.status}` +
        (childOutcome.stopReason ? ` (${childOutcome.stopReason})` : '') +
        (childOutcome.status === 'succeeded' ? '' : ' — not a successful job outcome.')
      : '';
    const usageNote = usage
      ? `\n\nChild usage: ${usage.totalTokens} tokens (in ${usage.inputTokens} / out ${usage.outputTokens})`
      : '';
    return toolResult(
      result.output +
        outcomeNote +
        usageNote +
        (lease?.worktreePath
          ? `\n\nWorkspace: isolated worktree ${lease.worktreePath} (lease ${lease.leaseId}). ` +
            'The parent workspace is unchanged; review its diff explicitly and merge only when authorized.'
          : ''),
      {
        metadata: {
          agent_id: agentId,
          agent_type: input.agent_type || 'general',
          success: result.success,
          duration_ms: result.duration,
          tool_use_count: result.toolUseCount,
          total_tokens_used: result.totalTokensUsed,
          ...(childOutcome ? { child_job_outcome: childOutcome.status } : {}),
          ...(usage ? { child_usage: usage } : {}),
          ...workspaceMeta,
        },
      }
    );
  } catch (error) {
    return toolError(`Agent spawn failed: ${error instanceof Error ? error.message : String(error)}`);
  }
}
