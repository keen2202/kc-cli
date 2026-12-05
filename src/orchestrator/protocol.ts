// Multi-agent coordination types

import type { ToolName } from '../tools/protocol.js';
import type { PermissionMode } from '../permissions/protocol.js';
import type { AgentEvent, ReportFinding, SubAgentResult } from '../state/protocol.js';
import type { StreamEvent } from '../core/events.js';
import type { LLMProvider } from '../api/capabilities.js';

/**
 * QueryEngine interface - avoids circular import while providing type safety
 */
export interface QueryEngineLike {
  submitMessage(message: string): AsyncGenerator<StreamEvent | AgentEvent>;
  abort(reason?: string): void;
  isAborted(): boolean;
}

/**
 * Sub-agent identity
 */
export interface SubAgentIdentity {
  agentId: string; // Format: "name@teamName"
  name: string; // Human-readable name
  team: string; // Team name
  parentId: string | null; // Parent agent ID
  color?: string; // UI display color
}

/**
 * Sub-agent spawn configuration
 */
export interface SubAgentSpawnConfig {
  name: string;
  prompt: string; // Task instruction
  systemPrompt?: string; // Optional system prompt
  systemPromptMode: 'default' | 'replace' | 'append';
  tools?: ToolName[]; // Allowed tool whitelist (default: inherit all)
  deniedTools?: ToolName[]; // Explicitly denied tools
  maxTurns?: number; // Max turns (default: 15)
  timeoutSeconds?: number; // Timeout in seconds (default: 300)
  tokenBudget?: number; // Token budget
  model?: string; // Model override
  /** Provider for a process-isolated child (defaults to the parent's config). */
  provider?: LLMProvider;
  /** Dollar cap inherited by a process-isolated child (null = unlimited). */
  maxBudgetUsd?: number | null;
  permissions?: PermissionMode; // Permission mode (cannot exceed parent)
  cwd?: string; // Working directory
  /**
   * JT-10: give this sub-agent its own Git worktree lease. Required for
   * write-capable parallel work: two agents editing the same relative path must
   * not share a directory. When the workspace is not a Git repo (or the
   * worktree cannot be created) spawning fails instead of silently sharing.
   */
  workspaceIsolation?: boolean;
  /**
   * JT-10: sandbox enforcement for this child's tool execution. The
   * orchestrator fills it from the resolved runtime config; a spawn may only
   * tighten the inherited value.
   */
  sandboxFailIfNoSandbox?: boolean;
  /** Controller checkpoint questions that must be answered explicitly. */
  checkpoints?: string[];
  /**
   * Zero-trust report policy for this sub-agent. Omit to keep the legacy
   * (pre-integrity) path: no report validation and no follow-up turns.
   */
  reportPolicy?: ReportPolicy;
}

// ─── Agent Report Integrity (RI-SPEC v1.0) ──────────────────────────────

/** Sections the validator must find in a completion report. */
export interface RequiredSections {
  /** Canonical required section names. */
  requiredSections?: string[];
  /** Alias used by callers that build the object from a named list. */
  sections?: string[];
  /** Alias matching the spec signature field name. */
  required?: string[];
  /** Controller checkpoint questions that must be answered explicitly. */
  checkpoints?: string[];
}

/** Runtime gate policy for a sub-agent completion report. */
export interface ReportPolicy {
  /** Required section names (R1). */
  requiredSections: string[];
  /** Follow-up budget; default 1, hard-capped at 2 by the orchestrator. */
  maxFollowUps?: number;
}

/**
 * Sub-agent status
 */
export type SubAgentStatus =
  | 'spawning'
  | 'running'
  | 'idle'
  | 'completed'
  | 'failed'
  | 'timed_out'
  | 'cancelled';

/**
 * Sub-agent runtime information
 */
export interface SubAgentRuntime {
  identity: SubAgentIdentity;
  status: SubAgentStatus;
  config: SubAgentSpawnConfig;
  queryEngine: QueryEngineLike | null; // QueryEngine instance (circular import avoided)
  abortController: AbortController;
  startedAt: number;
  completedAt?: number;
  toolUseCount: number;
  totalTokensUsed: number;
  error?: Error;
}

export type {
  CommandRunClaim,
  CompletionClaim,
  MultiAgentEvent,
  ReportFinding,
  ReportFindingRule,
  ReportFindingSeverity,
  SubAgentReportMeta,
  SubAgentResult,
} from '../state/protocol.js';

/**
 * Aggregated result from multiple sub-agents
 */
export interface AggregatedResult {
  results: SubAgentResult[];
  totalDuration: number;
  totalTokensUsed: number;
  totalToolUses: number;
  summary: string; // Natural language summary for LLM
  /** All report-integrity findings collected from gated sub-agent results. */
  findings?: ReportFinding[];
  /** Alias for `findings` used by callers wired to `SubAgentResult.meta`. */
  reportFindings?: ReportFinding[];
  /** Agent IDs whose report still has unresolved blocker findings. */
  unresolvedAgents?: string[];
  /** Convenience flag: true when at least one agent is unresolved. */
  unresolved?: boolean;
}

/**
 * Sub-agent error types
 */
export type SubAgentError =
  | { type: 'timeout'; elapsed: number; partialOutput: string }
  | { type: 'llm_error'; message: string }
  | { type: 'tool_error'; toolName: string; message: string }
  | { type: 'permission_denied'; toolName: string }
  | { type: 'max_turns_exceeded'; turns: number }
  | { type: 'cancelled'; reason: string }
  | { type: 'unexpected'; error: Error };

/**
 * Spawn result
 */
export interface SpawnResult {
  agentId: string;
  success: boolean;
  error?: string;
  queryEngine: QueryEngineLike | null; // QueryEngine instance
}

/**
 * Sub-agent message
 */
export interface SubAgentMessage {
  type: 'user_message' | 'shutdown' | 'permission_request' | 'permission_response';
  from: string;
  payload: Record<string, unknown>;
}

/**
 * Per-tool restriction for an agent profile.
 * Used to enforce capability limits (e.g., read-only Bash for researcher).
 */
export interface AgentToolRestriction {
  toolName: string;
  restrictions: Record<string, unknown>;
}

/**
 * Agent definition for pre-defined agent types
 */
export interface AgentDefinition {
  name: string;
  description: string;
  systemPrompt?: string;
  allowedTools?: ToolName[];
  deniedTools?: ToolName[];
  /** Per-tool capability restrictions enforced at execution time */
  toolRestrictions?: AgentToolRestriction[];
  defaultMaxTurns?: number;
  defaultTimeoutSeconds?: number;
}
