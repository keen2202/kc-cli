// Message types for the conversation system

import type { ToolResult as ToolResultGeneric } from '../tools/protocol.js';

// Re-export ToolResult<string> for backward compatibility
// This is the ToolResult type used in message passing (string output)
export type ToolResult = ToolResultGeneric<string>;

export type Role = 'user' | 'assistant' | 'system' | 'tool';

export interface Message {
  id: string;
  role: Role;
  content: string | null;
  toolCalls?: ToolCall[];
  toolResults?: ToolResult[];
  timestamp: number;
  metadata?: Record<string, unknown>;
}

export interface ToolCall {
  id: string;
  toolName: string;
  input: Record<string, unknown>;
  status: 'pending' | 'running' | 'completed' | 'failed';
}

/**
 * ToolResult for message passing (string output)
 * Re-exports the unified ToolResult from tools.ts
 * toolCallId is required for message context, output is string for serialization
 */
export type ToolResultMessage = Omit<ToolResult, 'toolCallId' | 'output'> & {
  toolCallId: string;
  output: string;
};

export interface UserMessage extends Message {
  role: 'user';
  content: string;
}

export interface AssistantMessage extends Message {
  role: 'assistant';
  content: string | null;
  toolCalls?: ToolCall[];
}

export interface SystemMessage extends Message {
  role: 'system';
  content: string;
}

export interface ToolMessage extends Message {
  role: 'tool';
  toolResults: ToolResult[];
}

export type ChatMessage = UserMessage | AssistantMessage | SystemMessage | ToolMessage;

// Streaming events
export type StreamEvent =
  | { type: 'text_delta'; text: string }
  | { type: 'thinking_delta'; thinking: string }
  | { type: 'tool_use_start'; toolCall: ToolCall }
  | { type: 'tool_use_end'; toolCall: ToolCall; result: ToolResult }
  | { type: 'error'; error: Error }
  | { type: 'complete'; message: AssistantMessage };

// ─── Benchmark Optimization Types (v3.3) ─────────────────────────

/** Per-turn importance classification for smart compaction. */
export type TurnImportance = 'key_finding' | 'exploration' | 'failed_attempt';

/** Metadata attached to each conversation turn. */
export interface TurnTag {
  importance: TurnImportance;
  keywords: string[];
  filePaths: string[];
  testOutput?: string;
  applied: boolean;
}

/** A ChatMessage annotated with its TurnTag for compaction decisions. */
export interface MessageWithTag {
  message: ChatMessage;
  tag: TurnTag;
  turnIndex: number;
}

/** Structured finding from the planning phase. */
export interface PlanningFinding {
  hypothesis: string;
  relevantFiles: string[];
  testErrorSummary?: string;
  confidence: 'low' | 'medium' | 'high';
}

/** Configuration for the strategic planning phase. */
export interface PlanningPhaseConfig {
  enabled: boolean;
  maxTurns: number;
  exemptFromBudget: boolean;
}

/** Configuration for patch guarantee mechanism. */
export interface PatchGuaranteeConfig {
  enabled: boolean;
  maxZeroPatchRetries: number;
  maxVerificationRetries: number;
  verificationTimeout: number;
  testCommand: string;
  /** Enable pre-exit type-check verification (compile/type errors). */
  typeCheck: boolean;
  /** Type-check command; empty string means auto-detect from project language. */
  typeCheckCommand: string;
  /** Maximum retries when the type-check fails before allowing exit. */
  maxTypeCheckRetries: number;
  /**
   * T5 (H5): when true, a type-check that cannot be executed (spawn/toolchain
   * infrastructure failure, e.g. the runner is missing) blocks exit instead of
   * giving way, so the verification gap is surfaced rather than silently passed.
   * Defaults to false (give way on infra failure; genuine type errors always block).
   */
  typeCheckStrict?: boolean;
  /**
   * When true, exhausting zero-patch retries yields a non-recoverable
   * `model_no_patch` error (SWE-bench strict mode). Defaults to false:
   * interactive sessions complete normally, keeping the model's text answer.
   */
  failOnZeroPatch?: boolean;
}

/** Configuration for context window efficiency. */
export interface ContextEfficiencyConfig {
  enabled: boolean;
  importanceTagging: boolean;
  dedupCache: boolean;
  dedupCacheSize: number;
  failedAttemptMaxAge: number;
  explorationMaxAge: number;
}

// ─── Runtime Control Policy (harness-evolution T2 / H2) ─────────────────

/**
 * Cross-turn runtime behavior policy ported from the Self-Harness golden
 * rules: retry discipline, exploration-loop breaking, and a total
 * tool-message cap with redirection. All interventions are OFF by default
 * (`enabled: false`) — zero behavior change when disabled.
 */
export interface RuntimeControlPolicy {
  enabled: boolean;
  /** Consecutive failures of the same (toolName, inputHash) call before intervention. */
  maxSameCallRetries: number;
  /** 'soft' injects a retry-discipline instruction next turn; 'hard' rejects the repeated call. */
  retryIntervention: 'soft' | 'hard';
  /** Consecutive read-only turns (no write/exec tools) before the loop breaker fires. */
  maxReadOnlyStreak: number;
  /** Total tool messages allowed before a redirect instruction is injected (0 = disabled). */
  maxTotalToolMessages: number;
  /** Custom redirect instruction for the tool-message cap (default provided by the engine). */
  redirectInstruction?: string;
}

/** A single runtime-control intervention, recorded for tracing (T3 consumption). */
export interface RuntimeControlIntervention {
  kind: 'retry_discipline' | 'exploration_break' | 'tool_message_redirect';
  mode: 'soft' | 'hard';
  toolName?: string;
  inputHash?: string;
  detail: string;
  timestamp: number;
}

// ─── Engine Configuration ─────────────────────────────────────────────

/** QueryEngine construction options (moved here from QueryEngine.ts, 4e). */
export interface QueryEngineConfig {
  model: string;
  provider: import('../api/index.js').LLMProvider;
  apiKey?: string;
  apiBaseUrl?: string;
  maxTurns: number;
  maxBudgetUsd: number | null;
  systemPrompt?: string;
  contextWindow?: number;
  maxMessages?: number;
  memory?: import('../memory/integration.js').MemoryIntegrationConfig;
  permissionRules?: {
    deny?: string[];
    ask?: string[];
    allow?: string[];
  };
  /** Auto-extend turn budget when active progress is detected */
  autoExtendTurns?: boolean;
  /** Hard ceiling for auto-extended turns; 0 or negative = unbounded (engine-local default 100) */
  maxTurnsCeiling?: number;
  /** Minimum turns before agent is allowed to exit (prevents early abandonment) */
  minTurns?: number;
  /**
   * @deprecated JT-04: implicit auto-commit was removed. The field is accepted
   * for config compatibility but is ignored by the engine.
   */
  autoCommitInterval?: number;

  /**
   * JT-02: explicit job intent selected by the operator (`--job-mode`). It can
   * only tighten the intent inferred from the prompt; an explicit read-only
   * instruction in the prompt always wins.
   */
  jobMode?: JobIntent;

  /**
   * JT-02: non-trusted contract suggestion (`--job-contract <path>`). It can
   * narrow scope/acceptance but never identity, source or a wider scope.
   */
  jobContractSuggestion?: JobContractSuggestion;

  /**
   * JT-11: versioned price profiles for measured-cost accounting. Empty by
   * default (actualCostUsd stays null rather than inventing a price).
   */
  usagePriceProfiles?: import('../services/usage-accounting.js').PriceProfile[];

  /**
   * JT-05: operator-approved execution descriptions for required checks.
   *
   * A contract may only reference these `commandId`s; verification then runs
   * the exact approved command through the shared controlled-command boundary
   * (permission check + sandbox + timeout). The model can never supply a script
   * here, and an unapproved reference keeps the job blocked.
   */
  jobCommands?: import('../executors/controlledCommand.js').ApprovedCommandSpec[];

  /**
   * JT-05: the pre-confirmed acceptance plan for this run. Each check must
   * reference a `jobCommands` entry; the plan is fixed before the first turn so
   * the model cannot choose (or weaken) its own acceptance criteria.
   */
  jobChecks?: import('./protocol.js').RequiredCheck[];

  /**
   * JT-05: when true, a required check must run inside a real sandbox backend;
   * without one the job is blocked (`sandbox_unavailable`) instead of quietly
   * degrading to an unsandboxed host command. Defaults to the existing
   * `sandboxFailIfNoSandbox` semantics.
   */
  requireSandboxForVerification?: boolean;

  /**
   * JT-08: root directory for the durable job ledger. Defaults to
   * `~/.kc-cli/jobs` (runtime-owned user data, outside the work tree).
   * `null` disables durable persistence entirely (the outcome then reports
   * `evidence_io_error` if a checkpoint was required).
   */
  jobLedgerRootDir?: string | null;

  /**
   * JT-12: bound used to reserve worst-case cost before a provider request.
   * The reservation is then settled with the provider-reported usage. Without
   * a bound (or without a versioned price profile) strict-dollar enforcement is
   * not available and `reservedCostUsd` stays 0.
   */
  maxOutputTokensPerRequest?: number;
  /**
   * JT-12: path to a shared, file-backed budget reservation ledger. Enables
   * cross-process (parent + subprocess backend) budget enforcement. Falls back
   * to `KC_BUDGET_LEDGER_FILE` when unset.
   */
  budgetLedgerPath?: string;
  /**
   * JT-09: write the durable job header at job start instead of at the first
   * side effect. The CLI enables this so a SIGKILL before any tool call still
   * leaves a discoverable, recoverable job. Embedded/test engines keep the lazy
   * default to avoid per-job disk I/O.
   */
  eagerJobLedger?: boolean;

  /** Context window efficiency configuration (Area 3) */
  contextEfficiency?: ContextEfficiencyConfig;

  /** Strategic planning phase configuration (Area 1) */
  planningPhase?: PlanningPhaseConfig;

  /** Patch guarantee configuration (Area 2) */
  patchGuarantee?: PatchGuaranteeConfig;

  /** Sandbox failIfNoSandbox — passed through to SandboxManager */
  sandboxFailIfNoSandbox?: boolean;

  /**
   * T1 (H1): Fail-safe policy for 'ask' permission decisions in non-interactive
   * contexts (no UI approval handler). Default 'deny'. 'allow'/'proceed' require
   * explicit opt-in (config or CLI --dangerously-skip-permissions).
   */
  noninteractiveAskPolicy?: 'deny' | 'allow' | 'proceed';

  /**
   * harness-evolution T1 (H1): conditional instruction-surface injection.
   * When enabled, bootstrap/failure-recovery surfaces are appended as the
   * final system segment based on runtime predicates. Default off.
   */
    promptSurfaces?: {
    conditionalInjection?: boolean;
  };

  /**
   * harness-evolution T2 (H2): cross-turn runtime control policy (retry
   * discipline, exploration-loop breaking, tool-message cap). Default off.
   */
    runtimeControl?: Partial<RuntimeControlPolicy>;
}

// ─── Trusted job runtime (JTR-SPEC v1.0, JT-01) ───────────────────────
//
// Public job contracts shared by the runtime, the ledger, the executors and
// the experiment adapter. These types are deliberately pure data: the
// permission envelope and the actual execution are owned elsewhere. Model or
// user-file input must never be able to manufacture `source: 'confirmed'`,
// a job id, or a wider writable scope (see `JobContract.ts`).

/** Why the user asked for this job to run. */
export type JobIntent = 'inspect' | 'modify' | 'validate';

/** Whether the job is expected to produce a net workspace change. */
export type PatchExpectation = 'must_not_change' | 'may_change' | 'must_change';

/** Outcome of one required check, with no "skipped counts as pass" folding. */
export type VerificationStatus =
  | 'pass'
  | 'fail'
  | 'timeout'
  | 'infra_error'
  | 'cancelled'
  | 'skipped'
  | 'unknown';

/**
 * How the contract was produced. `explicit` and `confirmed` are reserved for
 * the trusted host (user submit / explicit confirmation); anything inferred
 * from model or repository text is `inferred_restricted` and cannot widen the
 * scope by itself.
 */
export type JobContractSource = 'explicit' | 'confirmed' | 'inferred_restricted';

/** One required acceptance check, referencing an operator-approved command. */
export interface RequiredCheck {
  id: string;
  /** Reference to an approved execution description — never a raw model script. */
  commandId: string;
  /** Non-required checks are recorded but never block success. */
  required: boolean;
}

/**
 * The job's authorization envelope and acceptance criteria.
 *
 * `writablePaths` and `commandId` only bound scope; they never grant an
 * allow decision. The effective permission remains
 * parent permissions ∩ user authorization ∩ job upper bound.
 */
export interface JobContract {
  schemaVersion: 1;
  jobId: string;
  sessionId: string;
  parentJobId?: string;
  /** Monotonic per-job revision; any scope change invalidates old evidence. */
  revision: number;
  intent: JobIntent;
  patchExpectation: PatchExpectation;
  workspaceRoot: string;
  baselineId: string;
  /** Empty means "the whole workspace root is the upper bound", never "allow all". */
  writablePaths: string[];
  requiredChecks: RequiredCheck[];
  source: JobContractSource;
}

/**
 * A non-trusted contract suggestion (e.g. `--job-contract <path>`). It may
 * narrow the host-inferred contract but cannot supply identity, source or a
 * wider scope; the engine rejects any broadening field.
 */
export interface JobContractSuggestion {
  intent?: JobIntent;
  patchExpectation?: PatchExpectation;
  writablePaths?: string[];
  requiredChecks?: RequiredCheck[];
}

/** Evidence that one required check was actually executed for this job. */
export interface VerificationEvidence {
  checkId: string;
  operationId: string;
  commandId: string;
  status: VerificationStatus;
  exitCode: number | null;
  workspaceDigest: string;
  contractRevision: number;
  environmentDigest: string;
  /** True only when the command actually ran inside a sandbox backend. */
  sandboxed: boolean;
  /** Sandbox backend name when known. */
  sandboxBackend?: string;
  startedAt: number;
  finishedAt: number;
}

/** The only machine-readable terminal reasons a job may report. */
export const JOB_STOP_REASONS = [
  'task_satisfied',
  'verification_failed',
  'verification_missing',
  'max_turns',
  'budget_exceeded',
  'permission_denied',
  'needs_input',
  'sandbox_unavailable',
  'workspace_conflict',
  'evidence_io_error',
  'scope_violation',
  'evidence_tampered',
  'execution_error',
  'unknown_effect',
  'provider_error',
  'cancelled',
  'sigterm',
] as const;

export type JobStopReason = (typeof JOB_STOP_REASONS)[number];

/** The only machine-readable terminal statuses a job may report. */
export const JOB_STATUSES = [
  'succeeded',
  'unverified',
  'unresolved',
  'blocked',
  'failed',
  'cancelled',
] as const;

export type JobStatus = (typeof JOB_STATUSES)[number];

/** How much verification backs a terminal status. */
export type JobAssurance = 'contract_checks' | 'project_checks' | 'none';

/** Measured vs. inferred spend quality; `actualCostUsd` is only real when measured. */
export type UsageQuality = 'measured' | 'estimated' | 'unknown';

/**
 * External, versioned result of one job. The legacy loop-completion event is
 * not a success claim; consumers must render this outcome.
 */
export interface JobOutcome {
  schemaVersion: 1;
  jobId: string;
  sessionId: string;
  status: JobStatus;
  /** Primary reason, selected deterministically from `reasons`. */
  stopReason: JobStopReason;
  /** Every coexisting reason, deduplicated, primary first. */
  reasons: JobStopReason[];
  assurance: JobAssurance;
  workspaceDigest: string;
  modifiedFiles: string[];
  verification: VerificationEvidence[];
  evidenceComplete: boolean;
  usageQuality: UsageQuality;
  /** `null` unless usage quality is `measured`; never fabricate zero. */
  actualCostUsd: number | null;
  reservedCostUsd: number;
}
