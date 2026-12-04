// Query-layer protocol.
//
// Shared contracts moved to src/core/* (refactor F1): conversation messages,
// streaming events and job contracts are consumed by api/, state/, services/,
// memory/ and ui/, so keeping them here forced every capability layer to
// import the feature layer. What remains is genuinely query-owned:
// engine configuration and the query-only conversation tags.
//
// The re-exports below are a compatibility surface for query-internal imports.
// New code outside src/query must import from src/core/* directly — the
// dependency-direction gate in test/architecture/layering.test.ts enforces it.

import type { LLMProvider } from '../api/capabilities.js';
import type {
  JobContractSuggestion,
  JobIntent,
  RequiredCheck,
} from '../core/job.js';
import type { MemoryIntegrationConfig } from '../memory/integration.js';

export type {
  AssistantMessage,
  ChatMessage,
  Message,
  PlanningFinding,
  Role,
  SystemMessage,
  ToolCall,
  ToolMessage,
  ToolResult,
  ToolResultMessage,
  UserMessage,
} from '../core/conversation.js';
export type { StreamEvent } from '../core/events.js';
export type {
  JobAssurance,
  JobContract,
  JobContractSource,
  JobContractSuggestion,
  JobIntent,
  JobOutcome,
  JobStatus,
  JobStopReason,
  PatchExpectation,
  RequiredCheck,
  UsageQuality,
  VerificationEvidence,
  VerificationStatus,
} from '../core/job.js';
export { JOB_STATUSES, JOB_STOP_REASONS } from '../core/job.js';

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
  message: import('../core/conversation.js').ChatMessage;
  tag: TurnTag;
  turnIndex: number;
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
  provider: LLMProvider;
  apiKey?: string;
  apiBaseUrl?: string;
  maxTurns: number;
  maxBudgetUsd: number | null;
  systemPrompt?: string;
  contextWindow?: number;
  maxMessages?: number;
  memory?: MemoryIntegrationConfig;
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
  jobChecks?: RequiredCheck[];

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
   * cross-process (parent + subprocess backend) enforcement. Falls back to
   * `KC_BUDGET_LEDGER_FILE` when unset.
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
