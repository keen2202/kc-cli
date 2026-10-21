// Trusted job runtime — JobContract validation and normalization (JT-01).
//
// This module is deliberately pure: it validates and normalizes the job's
// authorization envelope, but never grants permission, calls a model, or
// touches the filesystem. The actual permission decision remains
// "parent permissions ∩ user authorization ∩ job upper bound".
//
// Identity (`jobId`, `sessionId`, `parentJobId`) and `source` are host-owned:
// creation takes them from a separate trusted argument, so a contract file or
// model output cannot self-report `source: 'confirmed'` to widen authorization.

import * as path from 'path';
import { z } from 'zod';
import type {
  JobContract,
  JobContractSource,
  JobContractSuggestion,
  JobIntent,
  PatchExpectation,
  RequiredCheck,
} from './protocol.js';

// Backward-compatible surface for the JT-02 tests/consumers; the pure
// implementation lives in `utils/jobScope.ts` so tools never import `query`.
export {
  evaluateJobToolScope,
  isPathWithinJobScope,
  type JobScopeDecision,
} from '../utils/jobScope.js';

/** Stable job/session id shape; also blocks path traversal through ids. */
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/** Maximum number of explicit writable paths in one contract. */
const MAX_WRITABLE_PATHS = 1024;

/** Maximum number of acceptance checks in one contract. */
const MAX_REQUIRED_CHECKS = 64;

/**
 * Raised when a contract is malformed or would widen its own authorization.
 * Carries every detected issue so callers can surface a deterministic reason
 * instead of the first parse error.
 */
export class JobContractValidationError extends Error {
  readonly code = 'job_contract_invalid';
  readonly issues: readonly string[];

  constructor(issues: readonly string[]) {
    super(`Invalid job contract: ${issues.join('; ')}`);
    this.name = 'JobContractValidationError';
    this.issues = Object.freeze([...issues]);
  }
}

/** Host-owned identity for a job. Never accepted from untrusted contract input. */
export interface JobContractIdentity {
  jobId: string;
  sessionId: string;
  parentJobId?: string;
}

/** Scope/acceptance fields that the host or a confirmed edit may set. */
export interface JobContractDraft {
  intent: JobIntent;
  patchExpectation: PatchExpectation;
  workspaceRoot: string;
  baselineId: string;
  /** Empty = workspace root is the upper bound (never a permission grant). */
  writablePaths?: readonly string[];
  requiredChecks?: readonly RequiredCheck[];
}

/** Changes allowed when the user steers an existing job. */
export interface JobContractRevision {
  intent?: JobIntent;
  patchExpectation?: PatchExpectation;
  writablePaths?: readonly string[];
  requiredChecks?: readonly RequiredCheck[];
}

export interface CreateJobContractOptions {
  identity: JobContractIdentity;
  source: JobContractSource;
  /** commandIds the operator has approved; any other reference is rejected. */
  approvedCommandIds: ReadonlySet<string>;
}

export interface ReviseJobContractOptions {
  approvedCommandIds: ReadonlySet<string>;
  /**
   * Host-owned user steering may explicitly confirm a wider job intent. This
   * can promote an inferred read-only contract to `confirmed`, but never
   * changes explicit/confirmed identity or bypasses command approval.
   */
  allowSourcePromotion?: boolean;
}

const RequiredCheckSchema = z
  .object({
    id: z.string().trim().min(1).max(128),
    commandId: z.string().trim().min(1).max(256),
    required: z.boolean(),
  })
  .strict();

const IdentitySchema = z
  .object({
    jobId: z.string().regex(SAFE_ID, 'jobId must match [A-Za-z0-9][A-Za-z0-9._-]{0,127}'),
    sessionId: z.string().regex(SAFE_ID, 'sessionId must match [A-Za-z0-9][A-Za-z0-9._-]{0,127}'),
    parentJobId: z
      .string()
      .regex(SAFE_ID, 'parentJobId must match [A-Za-z0-9][A-Za-z0-9._-]{0,127}')
      .optional(),
  })
  .strict();

const DraftSchema = z
  .object({
    intent: z.enum(['inspect', 'modify', 'validate']),
    patchExpectation: z.enum(['must_not_change', 'may_change', 'must_change']),
    workspaceRoot: z.string().min(1).max(4096),
    baselineId: z.string().min(1).max(512),
    writablePaths: z.array(z.string().min(1).max(1024)).max(MAX_WRITABLE_PATHS).optional(),
    requiredChecks: z.array(RequiredCheckSchema).max(MAX_REQUIRED_CHECKS).optional(),
  })
  .strict();

const RevisionSchema = z
  .object({
    intent: z.enum(['inspect', 'modify', 'validate']).optional(),
    patchExpectation: z.enum(['must_not_change', 'may_change', 'must_change']).optional(),
    writablePaths: z.array(z.string().min(1).max(1024)).max(MAX_WRITABLE_PATHS).optional(),
    requiredChecks: z.array(RequiredCheckSchema).max(MAX_REQUIRED_CHECKS).optional(),
  })
  .strict();

const PersistedContractSchema = z
  .object({
    schemaVersion: z.literal(1),
    jobId: z.string().regex(SAFE_ID),
    sessionId: z.string().regex(SAFE_ID),
    parentJobId: z.string().regex(SAFE_ID).optional(),
    revision: z.number().int().positive().max(1_000_000),
    intent: z.enum(['inspect', 'modify', 'validate']),
    patchExpectation: z.enum(['must_not_change', 'may_change', 'must_change']),
    workspaceRoot: z.string().min(1).max(4096),
    baselineId: z.string().min(1).max(512),
    writablePaths: z.array(z.string().min(1).max(1024)).max(MAX_WRITABLE_PATHS),
    requiredChecks: z.array(RequiredCheckSchema).max(MAX_REQUIRED_CHECKS),
    source: z.enum(['explicit', 'confirmed', 'inferred_restricted']),
  })
  .strict();

/** Patch expectations each intent may legally declare. */
const ALLOWED_PATCH_EXPECTATIONS: Record<JobIntent, readonly PatchExpectation[]> = {
  inspect: ['must_not_change', 'may_change'],
  modify: ['may_change', 'must_change'],
  validate: ['must_not_change', 'may_change'],
};

function collectZodIssues(error: z.ZodError, prefix = ''): string[] {
  return error.issues.map((issue) => {
    const where = issue.path.length > 0 ? `${prefix}${issue.path.join('.')}: ` : prefix;
    return `${where}${issue.message}`;
  });
}

function assertValid<T>(schema: z.ZodType<T>, value: unknown, label: string): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    throw new JobContractValidationError(collectZodIssues(parsed.error, `${label}.`));
  }
  return parsed.data;
}

/**
 * Normalize one declared writable path.
 *
 * Only workspace-relative paths are accepted: absolute paths, drive-relative
 * Windows paths, UNC paths, NUL bytes and any `..` segment are rejected rather
 * than silently clamped. The result uses `/` separators so scope comparisons
 * are platform-independent.
 */
function normalizeWritablePath(raw: string): string {
  if (raw.trim().length === 0) {
    throw new JobContractValidationError(['writablePaths entries must not be empty']);
  }
  if (raw.includes('\0')) {
    throw new JobContractValidationError(['writablePaths entries must not contain NUL bytes']);
  }
  if (raw.startsWith('\\\\') || raw.startsWith('//')) {
    throw new JobContractValidationError([`writablePaths entry is a UNC path: ${raw}`]);
  }
  if (/^[A-Za-z]:/.test(raw) || path.isAbsolute(raw)) {
    throw new JobContractValidationError([`writablePaths entry must be workspace-relative: ${raw}`]);
  }
  const posix = raw.replace(/\\/g, '/');
  if (posix.split('/').includes('..')) {
    throw new JobContractValidationError([`writablePaths entry must not contain '..': ${raw}`]);
  }
  const normalized = path.posix.normalize(posix).replace(/^\.\/+/, '').replace(/\/+$/, '');
  if (normalized.length === 0 || normalized === '.') {
    throw new JobContractValidationError([
      `writablePaths entry must name a path below the workspace root: ${raw}`,
    ]);
  }
  return normalized;
}

/** Normalize + deduplicate + sort declared writable paths. */
export function normalizeWritablePaths(raw: readonly string[]): string[] {
  const normalized = new Set<string>();
  for (const entry of raw) normalized.add(normalizeWritablePath(entry));
  return [...normalized].sort();
}

function normalizeWorkspaceRoot(raw: string): string {
  if (!path.isAbsolute(raw)) {
    throw new JobContractValidationError([
      `workspaceRoot must be absolute, got: ${raw}`,
    ]);
  }
  if (raw.includes('\0')) {
    throw new JobContractValidationError(['workspaceRoot must not contain NUL bytes']);
  }
  return path.resolve(raw);
}

function validateCommandReferences(
  checks: readonly RequiredCheck[],
  approvedCommandIds: ReadonlySet<string>,
): void {
  const issues: string[] = [];
  const seen = new Set<string>();
  for (const check of checks) {
    if (seen.has(check.id)) {
      issues.push(`duplicate required check id: ${check.id}`);
    }
    seen.add(check.id);
    if (!approvedCommandIds.has(check.commandId)) {
      issues.push(
        `required check "${check.id}" references unapproved commandId "${check.commandId}"`,
      );
    }
  }
  if (issues.length > 0) throw new JobContractValidationError(issues);
}

function validateSemantics(
  intent: JobIntent,
  patchExpectation: PatchExpectation,
  writablePaths: readonly string[],
  source: JobContractSource,
): void {
  const issues: string[] = [];

  if (!ALLOWED_PATCH_EXPECTATIONS[intent].includes(patchExpectation)) {
    issues.push(
      `intent "${intent}" cannot declare patchExpectation "${patchExpectation}"`,
    );
  }
  if (patchExpectation === 'must_not_change' && writablePaths.length > 0) {
    issues.push('patchExpectation "must_not_change" cannot declare writablePaths');
  }
  if (source === 'inferred_restricted') {
    // Inferred contracts may only describe the read-only candidate. Any write
    // authorization requires an explicit user confirmation or a parent job.
    if (patchExpectation !== 'must_not_change') {
      issues.push(
        'source "inferred_restricted" must use patchExpectation "must_not_change"',
      );
    }
    if (writablePaths.length > 0) {
      issues.push('source "inferred_restricted" must not declare writablePaths');
    }
  }

  if (issues.length > 0) throw new JobContractValidationError(issues);
}

function freezeContract(contract: JobContract): JobContract {
  for (const check of contract.requiredChecks) Object.freeze(check);
  Object.freeze(contract.writablePaths);
  Object.freeze(contract.requiredChecks);
  return Object.freeze(contract);
}

/**
 * Create a revision-1 contract from a host-owned identity plus a validated
 * draft. Throws {@link JobContractValidationError} on any malformed or
 * self-widening input.
 */
export function createJobContract(
  draft: JobContractDraft,
  options: CreateJobContractOptions,
): JobContract {
  const identity = assertValid(IdentitySchema, options.identity, 'identity');
  const parsedDraft = assertValid(DraftSchema, draft, 'draft');
  const source = assertValid(
    z.enum(['explicit', 'confirmed', 'inferred_restricted']),
    options.source,
    'source',
  );

  const workspaceRoot = normalizeWorkspaceRoot(parsedDraft.workspaceRoot);
  const writablePaths = normalizeWritablePaths(parsedDraft.writablePaths ?? []);
  const requiredChecks = parsedDraft.requiredChecks ?? [];

  if (identity.parentJobId !== undefined && identity.parentJobId === identity.jobId) {
    throw new JobContractValidationError(['parentJobId must differ from jobId']);
  }
  validateSemantics(parsedDraft.intent, parsedDraft.patchExpectation, writablePaths, source);
  validateCommandReferences(requiredChecks, options.approvedCommandIds);

  return freezeContract({
    schemaVersion: 1,
    jobId: identity.jobId,
    sessionId: identity.sessionId,
    ...(identity.parentJobId ? { parentJobId: identity.parentJobId } : {}),
    revision: 1,
    intent: parsedDraft.intent,
    patchExpectation: parsedDraft.patchExpectation,
    workspaceRoot,
    baselineId: parsedDraft.baselineId,
    writablePaths,
    requiredChecks: requiredChecks.map((check) => ({ ...check })),
    source,
  });
}

/**
 * Parse a persisted contract (e.g. from the ledger). Re-validates shape and
 * scope semantics, but does not re-check command approvals: approval was part
 * of the trusted host decision that produced the record. Unknown fields are
 * rejected so a forged file cannot smuggle extra authorization.
 */
export function parseJobContract(value: unknown): JobContract {
  const parsed = assertValid(PersistedContractSchema, value, 'contract');
  const workspaceRoot = normalizeWorkspaceRoot(parsed.workspaceRoot);
  const writablePaths = normalizeWritablePaths(parsed.writablePaths);

  validateSemantics(parsed.intent, parsed.patchExpectation, writablePaths, parsed.source);
  if (parsed.parentJobId !== undefined && parsed.parentJobId === parsed.jobId) {
    throw new JobContractValidationError(['parentJobId must differ from jobId']);
  }

  return freezeContract({
    schemaVersion: 1,
    jobId: parsed.jobId,
    sessionId: parsed.sessionId,
    ...(parsed.parentJobId ? { parentJobId: parsed.parentJobId } : {}),
    revision: parsed.revision,
    intent: parsed.intent,
    patchExpectation: parsed.patchExpectation,
    workspaceRoot,
    baselineId: parsed.baselineId,
    writablePaths,
    requiredChecks: parsed.requiredChecks.map((check) => ({ ...check })),
    source: parsed.source,
  });
}

/**
 * Apply a confirmed scope/acceptance change and increment `revision`, which
 * invalidates every verification produced under the previous revision. Identity
 * and source cannot be changed; a no-op revision returns the same contract.
 */
export function reviseJobContract(
  contract: JobContract,
  changes: JobContractRevision,
  options: ReviseJobContractOptions,
): JobContract {
  const parsedChanges = assertValid(RevisionSchema, changes, 'revision');

  const nextDraft: JobContractDraft = {
    intent: parsedChanges.intent ?? contract.intent,
    patchExpectation: parsedChanges.patchExpectation ?? contract.patchExpectation,
    workspaceRoot: contract.workspaceRoot,
    baselineId: contract.baselineId,
    writablePaths: parsedChanges.writablePaths ?? contract.writablePaths,
    requiredChecks: parsedChanges.requiredChecks ?? contract.requiredChecks,
  };

  const nextWritablePaths = normalizeWritablePaths(nextDraft.writablePaths ?? []);
  const nextChecks = nextDraft.requiredChecks ?? [];
  const unchanged =
    nextDraft.intent === contract.intent &&
    nextDraft.patchExpectation === contract.patchExpectation &&
    arraysEqual(nextWritablePaths, contract.writablePaths) &&
    checksEqual(nextChecks, contract.requiredChecks);

  if (unchanged) return contract;

  let nextSource = contract.source;
  if (
    nextSource === 'inferred_restricted' &&
    (nextDraft.patchExpectation !== 'must_not_change' || nextWritablePaths.length > 0)
  ) {
    if (!options.allowSourcePromotion) {
      throw new JobContractValidationError([
        'source "inferred_restricted" cannot widen to a modifying contract without explicit host confirmation',
      ]);
    }
    // Only the trusted host calls reviseJobContract with this option after a
    // user steer; model output and persisted contracts cannot set it.
    nextSource = 'confirmed';
  }

  validateSemantics(nextDraft.intent, nextDraft.patchExpectation, nextWritablePaths, nextSource);
  validateCommandReferences(nextChecks, options.approvedCommandIds);

  return freezeContract({
    ...contract,
    revision: contract.revision + 1,
    intent: nextDraft.intent,
    patchExpectation: nextDraft.patchExpectation,
    writablePaths: nextWritablePaths,
    requiredChecks: nextChecks.map((check) => ({ ...check })),
    source: nextSource,
  });
}

function arraysEqual(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((value, index) => value === b[index]);
}

function checksEqual(a: readonly RequiredCheck[], b: readonly RequiredCheck[]): boolean {
  return (
    a.length === b.length &&
    a.every(
      (check, index) =>
        check.id === b[index]!.id &&
        check.commandId === b[index]!.commandId &&
        check.required === b[index]!.required,
    )
  );
}

// ─── Job contract suggestions (JT-02) ─────────────────────────────────

const SuggestionSchema = z
  .object({
    intent: z.enum(['inspect', 'modify', 'validate']).optional(),
    patchExpectation: z.enum(['must_not_change', 'may_change', 'must_change']).optional(),
    writablePaths: z.array(z.string().min(1).max(1024)).max(MAX_WRITABLE_PATHS).optional(),
    requiredChecks: z.array(RequiredCheckSchema).max(MAX_REQUIRED_CHECKS).optional(),
  })
  .strict();

/** Parse an untrusted contract suggestion (strict; unknown fields reject). */
export function parseJobContractSuggestion(value: unknown): JobContractSuggestion {
  const parsed = assertValid(SuggestionSchema, value, 'suggestion');
  return {
    ...(parsed.intent ? { intent: parsed.intent } : {}),
    ...(parsed.patchExpectation ? { patchExpectation: parsed.patchExpectation } : {}),
    ...(parsed.writablePaths
      ? { writablePaths: normalizeWritablePaths(parsed.writablePaths) }
      : {}),
    ...(parsed.requiredChecks ? { requiredChecks: parsed.requiredChecks } : {}),
  };
}

/** The mutable scope candidate before host identity is attached. */
export interface JobScopeDraft {
  intent: JobIntent;
  patchExpectation: PatchExpectation;
  writablePaths: string[];
  requiredChecks: RequiredCheck[];
}

const PATCH_RANK: Record<PatchExpectation, number> = {
  must_not_change: 0,
  may_change: 1,
  must_change: 2,
};

const INTENT_BREADTH: Record<JobIntent, number> = {
  inspect: 0,
  validate: 1,
  modify: 2,
};

/**
 * Apply a non-trusted suggestion to a host-inferred draft. Every field may
 * only narrow: intent cannot broaden, patch expectation cannot become more
 * demanding, writable paths must intersect the existing scope, and checks
 * cannot introduce unapproved command references.
 */
export function applyJobContractSuggestion(
  base: JobScopeDraft,
  suggestion: JobContractSuggestion,
): JobScopeDraft {
  const issues: string[] = [];

  let intent = base.intent;
  if (suggestion.intent && suggestion.intent !== base.intent) {
    if (INTENT_BREADTH[suggestion.intent] > INTENT_BREADTH[base.intent]) {
      issues.push(
        `suggestion intent "${suggestion.intent}" broadens the inferred intent "${base.intent}"`,
      );
    } else {
      intent = suggestion.intent;
    }
  }

  let patchExpectation = base.patchExpectation;
  if (intent === 'inspect' || intent === 'validate') {
    patchExpectation = 'must_not_change';
  } else if (suggestion.patchExpectation) {
    if (PATCH_RANK[suggestion.patchExpectation] > PATCH_RANK[base.patchExpectation]) {
      issues.push(
        `suggestion patchExpectation "${suggestion.patchExpectation}" broadens ` +
          `"${base.patchExpectation}"`,
      );
    } else {
      patchExpectation = suggestion.patchExpectation;
    }
  }

  // A must_not_change goal cannot keep the modify intent (the contract matrix
  // rejects modify + must_not_change). Narrowing to no-write is inspection.
  if (patchExpectation === 'must_not_change' && intent === 'modify') {
    intent = 'inspect';
  }

  let writablePaths = base.writablePaths;
  if (suggestion.writablePaths && suggestion.writablePaths.length > 0) {
    if (patchExpectation === 'must_not_change') {
      issues.push('suggestion declares writablePaths for a must_not_change job');
    } else if (base.writablePaths.length === 0) {
      writablePaths = [...suggestion.writablePaths].sort();
    } else {
      const narrowed = suggestion.writablePaths.filter((candidate) =>
        base.writablePaths.some(
          (allowed) => candidate === allowed || candidate.startsWith(`${allowed}/`),
        ),
      );
      if (narrowed.length === 0) {
        issues.push('suggestion writablePaths do not intersect the inferred scope');
      } else {
        writablePaths = [...new Set(narrowed)].sort();
      }
    }
  }

  if (suggestion.requiredChecks && suggestion.requiredChecks.length > 0) {
    const known = new Set(
      base.requiredChecks.map((check) => `${check.id}\u0000${check.commandId}`),
    );
    const unknown = suggestion.requiredChecks.filter(
      (check) => !known.has(`${check.id}\u0000${check.commandId}`),
    );
    if (unknown.length > 0) {
      issues.push(
        'suggestion adds required checks without an approved command reference: ' +
          unknown.map((check) => check.id).join(', '),
      );
    }
  }

  if (issues.length > 0) throw new JobContractValidationError(issues);

  return {
    intent,
    patchExpectation,
    writablePaths,
    // Acceptance checks already approved by the host remain the authority.
    requiredChecks: [...base.requiredChecks],
  };
}
