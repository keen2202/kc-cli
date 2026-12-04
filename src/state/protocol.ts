// State machine types for the agent system

import type { ChatMessage, ToolCall, ToolResult, PlanningFinding } from '../core/conversation.js';
import type { JobContract, JobOutcome } from '../core/job.js';
import type { PermissionMode } from '../permissions/protocol.js';
import type { LLMProvider } from '../api/capabilities.js';
import type { BudgetSnapshot } from '../services/budget.js';
import type { AcceptanceReport } from '../core/completion.js';
// T18/M4: AgentEvent + MultiAgentEvent now LIVE here (single protocol home for
// state-machine event contracts). TokenUsage/SubAgentResult remain in
// ./events; the type-only import below is one direction of an intentional,
// erased-at-runtime cycle (events.ts re-exports the event types back).
import type { TokenUsage, SubAgentResult } from './events.js';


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
