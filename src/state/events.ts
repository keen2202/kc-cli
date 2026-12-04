// Shared event types - single source of truth for agent and orchestrator events
// Single source of truth for agent and orchestrator event types

import type { ChatMessage, ToolCall, ToolResult, PlanningFinding } from '../core/conversation.js';
import type { BudgetSnapshot } from '../services/budget.js';
// AcceptanceReport and TokenUsage are shared contracts owned by the kernel
// (refactor F1). Re-exported so state's public surface is unchanged.
import type { TokenUsage } from '../core/usage.js';
import type { AcceptanceReport } from '../core/completion.js';
import type { CompletionClaim, SubAgentReportMeta } from '../orchestrator/protocol.js';

export type { TokenUsage };

/**
 * Sub-agent result
 */
export interface SubAgentResult {
  agentId: string;
  name: string;
  success: boolean;
  output: string;
  toolUseCount: number;
  totalTokensUsed: number;
  duration: number;
  error?: string;
  /** Optional structured completion claim (zero-trust reporting, RI-SPEC §3.1). */
  claim?: CompletionClaim;
  /** Optional integrity metadata (execution trace, findings, unresolved flag). */
  meta?: SubAgentReportMeta;
}

// T18/M4: AgentEvent and MultiAgentEvent moved to ./protocol.ts (the single
// protocol home for state-machine contracts). Re-exported here for one version
// period — new code should import them from './protocol'.
export type { AgentEvent, MultiAgentEvent } from './protocol.js';

