// Trusted job runtime contracts (JTR-SPEC v1.0, JT-01).
//
// Public job contracts shared by the runtime, the ledger, the executors and
// the experiment adapter. These types are deliberately pure data: the
// permission envelope and the actual execution are owned elsewhere. Model or
// user-file input must never be able to manufacture `source: 'confirmed'`,
// a job id, or a wider writable scope (see query/JobContract.ts).
//
// They lived in query/protocol.ts while the state layer (job-ledger,
// job-recovery) imported them back — a capability layer depending on the
// feature layer. Moved to the kernel in refactor F1.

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
