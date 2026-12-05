// State machine types for the agent system

import type { ChatMessage, ToolCall, ToolResult, PlanningFinding } from '../core/conversation.js';
import type { JobContract, JobOutcome } from '../core/job.js';
import type { PermissionMode } from '../permissions/protocol.js';
import type { LLMProvider } from '../api/capabilities.js';
import type { BudgetSnapshot } from '../services/budget/index.js';
import type { AcceptanceReport } from '../core/completion.js';
import type { TokenUsage } from '../core/usage.js';
import type { ExecutionTrace } from '../services/execution-env.js';

/**
 * Agent state names - represents the current phase of the query loop
 */
export type AgentStateName =
  | 'idle'
  | 'planning'      // NEW: strategic planning phase before code changes
  | 'compacting'
  | 'streaming'
  | 'deciding'
  | 'executing'
  | 'completed'
  | 'error';

/**
 * Tool execution state tracking
 */
export interface ToolExecutionState {
  id: string;
  toolCall: ToolCall;
  status: 'pending' | 'running' | 'completed' | 'failed' | 'killed';
  startedAt?: number;
  completedAt?: number;
  result?: ToolResult;
  error?: Error;
}

/**
 * Complete immutable agent state snapshot
 */
export interface AgentState {
  // Core
  cwd: string;
  sessionId: string;
  verbose: boolean;
  printMode: boolean;
  bareMode: boolean;

  // API
  model: string;
  provider: LLMProvider;
  maxTokens: number;

  // Permissions
  permissionMode: PermissionMode;

  // Execution
  currentState: AgentStateName;
  turnCount: number;
  maxTurns: number;
  maxBudgetUsd: number | null;
  totalTokensUsed: number;

  // Budget tracking
  budgetUsed: {
    session: number;
    currentTurn: number;
    toolResults: number;
  };

  // Compaction
  compactFailureCount: number;
  lastCompactedAt: number | null;

  // Tool execution (observable parallel state)
  activeToolExecutions: Map<string, ToolExecutionState>;

  // Branching
  activeBranchId: string;

  // File modification tracking
  modifiedFiles?: string[];

  // Timestamps
  createdAt: number;
  lastActivityAt: number;
}

/**
 * State transition validation rules
 * Defines which states can transition to which other states
 */
export const VALID_TRANSITIONS: Record<AgentStateName, AgentStateName[]> = {
  idle: ['planning', 'compacting'],  // modified: added 'planning'
  planning: ['compacting', 'streaming', 'error'],  // NEW
  compacting: ['streaming', 'error'],
  streaming: ['deciding', 'compacting', 'error'],
  deciding: ['executing', 'completed', 'compacting', 'error'],
  executing: ['streaming', 'compacting', 'completed', 'error'],
  completed: ['idle'],
  error: ['idle'],
};

// Pre-built Set-based transitions for O(1) lookup (replaces Array.includes per validation)
const VALID_TRANSITION_SETS: Record<AgentStateName, Set<AgentStateName>> = Object.fromEntries(
  Object.entries(VALID_TRANSITIONS).map(([key, values]) => [key, new Set(values)])
) as Record<AgentStateName, Set<AgentStateName>>;

/**
 * Check if a state transition is valid
 */
export function isValidTransition(from: AgentStateName, to: AgentStateName): boolean {
  return VALID_TRANSITION_SETS[from]?.has(to) ?? false;
}

/** A completed command reported by a sub-agent, with optional verbatim evidence. */
export interface CommandRunClaim {
  command: string;
  exitCode: number;
  /** Exact output line used as evidence for numeric claims. */
  evidenceLine?: string;
}

/**
 * Structured completion claim. Numeric conclusions must cite an
 * `evidenceLine`; process obligations must cite where they came from.
 */
export interface CompletionClaim {
  filesCreated: string[];
  filesModified: string[];
  commands: CommandRunClaim[];
  /** Each process obligation → source (message index / section id). */
  obligationCitations: string[];
}

/** Report validation rule identifiers (R1–R5 in RI-SPEC §3). */
export type ReportFindingRule = 'R1' | 'R2' | 'R3' | 'R4' | 'R5';

export type ReportFindingSeverity = 'blocker' | 'warning';

/** A deterministic finding produced by `validateReport()`. */
export interface ReportFinding {
  rule: ReportFindingRule;
  severity: ReportFindingSeverity;
  /** Stable machine-readable code, e.g. `missing_section`. */
  code: string;
  /** Human-readable summary shown to the controller. */
  message: string;
  /** Present for R1/R2 findings about a specific required section. */
  section?: string;
  /** Raw detail (claimed value, evidence excerpt, path, …). */
  detail?: string;
  /** R2 sets this when a numeric claim lacks verifiable evidence. */
  unsubstantiated?: boolean;
}

/**
 * Optional metadata attached to `SubAgentResult`. All fields are optional so
 * legacy consumers and producers keep compiling.
 */
export interface SubAgentReportMeta {
  /** In-memory execution trace captured in the sub-agent's AsyncLocalStorage scope. */
  executionTrace?: ExecutionTrace;
  /** Alias for callers that carry the trace as `meta.trace`. */
  trace?: ExecutionTrace;
  /** Findings produced by `validateReport()` for this result. */
  reportFindings?: ReportFinding[];
  /** True when blocker findings survived the follow-up budget. */
  unresolved?: boolean;
  /** Number of report follow-up turns already consumed. */
  followUpsUsed?: number;
  /**
   * JT-06: the child engine's terminal job outcome, when it emitted one. The
   * parent must not treat a child as completed just because its loop ended.
   */
  jobOutcome?: JobOutcome;
  /** JT-10: provider-reported usage aggregated inside a subprocess worker. */
  usage?: {
    inputTokens: number;
    outputTokens: number;
    totalTokens: number;
  };
}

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

/**
 * Multi-agent events - discriminated union
 */
export type MultiAgentEvent =
  | {
      type: 'agent:subagent_spawned';
      agentId: string;
      name: string;
      timestamp: number;
    }
  | {
      type: 'agent:subagent_progress';
      agentId: string;
      event: AgentEvent;
      timestamp: number;
    }
  | {
      type: 'agent:subagent_completed';
      agentId: string;
      result: SubAgentResult;
      timestamp: number;
    }
  | {
      type: 'agent:subagent_failed';
      agentId: string;
      error: string;
      timestamp: number;
    }
  | {
      type: 'agent:subagent_timed_out';
      agentId: string;
      elapsed: number;
      timestamp: number;
    }
  | {
      type: 'agent:subagent_cancelled';
      agentId: string;
      timestamp: number;
    };

// ─── Trusted job ledger contracts (JTR-SPEC §4.1, JT-01/JT-08) ─────────
//
// These are the persisted record shapes. The ledger implementation
// (`state/job-ledger.ts`) owns sequence numbers, checksums, atomic replace and
// recovery; these interfaces only freeze the data contract so the runtime and
// the ledger cannot drift into two different vocabularies.

/** Lifecycle of one job as persisted by the ledger. */
export type JobLifecycleState =
  | 'prepared'
  | 'running'
  | 'applied'
  | 'failed'
  | 'unknown'
  | 'terminal';

/** Durable per-job header. `outcome` is present only once terminal. */
export interface JobRecord {
  schemaVersion: 1;
  jobId: string;
  sessionId: string;
  parentJobId?: string;
  contractRevision: number;
  state: JobLifecycleState;
  createdAt: number;
  updatedAt: number;
  /** Terminal result; written idempotently for (jobId, contractRevision). */
  outcome?: JobOutcome;
}

/** Lifecycle of one side-effecting operation recorded before it runs. */
export type OperationLifecycleState = 'prepared' | 'running' | 'applied' | 'failed' | 'unknown';

/** Structured process result; `timed_out` never implies the effect stopped. */
export type OperationProcessOutcome = 'completed' | 'timed_out' | 'cancelled' | 'spawn_error';

/**
 * Minimal, non-secret operation record. Raw stdout/stderr stay in memory per
 * RI-SPEC; only the command identity, exit status, file hashes and budget
 * references are persisted here.
 */
export interface OperationRecord {
  schemaVersion: 1;
  jobId: string;
  operationId: string;
  /** Monotonic per job; the ledger rejects gaps in the committed sequence. */
  seq: number;
  state: OperationLifecycleState;
  kind: 'tool' | 'verification';
  toolName: string;
  /** Approved execution-description reference when this is a required check. */
  commandId?: string;
  contractRevision: number;
  startedAt: number;
  finishedAt?: number;
  processOutcome?: OperationProcessOutcome;
  observedExitCode?: number | null;
  /** Content hashes around a file mutation; `null` means absent. */
  fileHashes?: Record<string, { before: string | null; after: string | null }>;
}

/**
 * Atomic checkpoint: enough to reconcile a job after a crash without replaying
 * unknown external effects. The ledger wraps it with seq/checksum.
 */
export interface CheckpointRecord {
  schemaVersion: 1;
  jobId: string;
  seq: number;
  createdAt: number;
  contract: JobContract;
  workspaceDigest: string;
  pendingOperationIds: string[];
  budgetReservationIds: string[];
  /** JT-04/JT-09: observed VCS baseline used for delivery attribution. */
  gitBaseline?: {
    head: string | null;
    stagedFiles: string[];
    dirtyFiles: string[];
  };
}

/**
 * Rich agent events - discriminated union for type-safe event handling
 * Includes both single-agent and multi-agent events
 *
 * T18/M4: canonical definition moved here from state/events.ts (which now
 * re-exports it for one version period).
 */
export type AgentEvent =
  | { type: 'agent:text_delta'; text: string; timestamp: number }
  | { type: 'agent:turn_complete'; message: ChatMessage; usage: TokenUsage; timestamp: number }
  | { type: 'agent:tool_started'; toolCall: ToolCall; timestamp: number }
  | { type: 'agent:tool_completed'; toolCall: ToolCall; result: ToolResult; timestamp: number }
  | { type: 'agent:tool_failed'; toolCall: ToolCall; error: Error; timestamp: number }
  | { type: 'agent:tool_permission_denied'; toolCall: ToolCall; reason: string; timestamp: number }
  | { type: 'agent:compact_micro'; tokensSaved: number; timestamp: number }
  | { type: 'agent:compact_full'; originalTokens: number; compactedTokens: number; timestamp: number }
  | { type: 'agent:error'; error: Error; recoverable: boolean; timestamp: number }
  | {
      type: 'agent:steered';
      message: ChatMessage;
      /** Active JobContract revision after the user steer was applied. */
      jobContractRevision?: number;
      timestamp: number;
    }
  | {
      type: 'agent:complete';
      timestamp: number;
      report?: AcceptanceReport;
      /**
       * JT-06: the external, versioned terminal result. Consumers that show
       * success must render this instead of inferring it from "the loop ended".
       */
      outcome?: JobOutcome;
    }
  | {
      /**
       * JT-06: emitted exactly once per finalized job, including error/cancel
       * paths where `agent:complete` is never produced.
       */
      type: 'agent:job_outcome';
      outcome: JobOutcome;
      timestamp: number;
    }
  | { type: 'agent:tool_hint'; toolName: string; hint: string; timestamp: number }
  | { type: 'agent:thinking_delta'; thinking: string; timestamp: number }
  | { type: 'agent:cache_status'; hit: boolean; timestamp: number }
  // Planning events
  | { type: 'agent:planning_started'; timestamp: number }
  | { type: 'agent:planning_turn'; turn: number; timestamp: number }
  | { type: 'agent:planning_complete'; findings: PlanningFinding[]; timestamp: number }
  | { type: 'agent:budget_exceeded'; reason: string; remaining: BudgetSnapshot; timestamp: number }
  | MultiAgentEvent;
