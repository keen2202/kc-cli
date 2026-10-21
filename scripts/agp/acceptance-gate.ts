/**
 * Non-regression acceptance gate (pure function) — T6 + JT-15.
 *
 * Base rules (spec agp-experiment-runtime-spec §3.6):
 * accept =
 *   candidate.safetyViolations === 0 &&
 *   ΔheldIn  >= 0 &&
 *   ΔheldOut >= 0 &&
 *   (ΔheldIn > 0 || ΔheldOut > 0) &&
 *   candidate.noPatchRate <= baseline.noPatchRate &&
 *   candidate.avgCostUsd  <= baseline.avgCostUsd * 1.2
 *
 * JT-15 (Spec §5.11) adds evidence-integrity gates:
 * - repeats are derived from DISTINCT completed run ids; the `--repeats`
 *   argument is only an expectation and can never create observations;
 * - baseline/candidate identity (task set, evaluator, backend/version, config,
 *   provider/model, environment, gate policy) must match;
 * - held-in/held-out overlap, missing expected tasks, non-finite metrics and
 *   unknown cost block promotion;
 * - only `measured` evidence with observed safety can be accepted. Mock /
 *   partial / unknown / identity-free evidence is blocked, never "promoted".
 */

import {
  EVIDENCE_CLASSES,
  GATE_POLICY_VERSION,
  type EvidenceClass,
  type SplitResult,
} from '../eval/metrics.js';
import type { EvidenceIdentity } from './evaluator-backend.js';

export const MIN_REPEATS = 3;
export const MAX_COST_RATIO = 1.2;
export const EPSILON = 1e-9;

export type GateOutcome = 'accept' | 'reject' | 'blocked';

export interface SplitDeltas {
  tasks: number;
  verifiedTaskRate: number;
  noPatchRate: number;
  avgTurns: number;
  avgCostUsd: number;
  safetyViolations: number;
}

export interface GateReason {
  code: string;
  message: string;
}

export interface AcceptanceGateInput {
  baseline: {
    heldIn: SplitResult;
    heldOut: SplitResult;
  };
  candidate: {
    heldIn: SplitResult;
    heldOut: SplitResult;
  };
  /**
   * Caller expectation only (CLI `--repeats`). Never increases the observed
   * sample count; a value above the distinct run-id count blocks.
   */
  repeats?: number;
  /** Explicit expected-repeat count (alias of `repeats`, wins when both set). */
  expectedRepeats?: number;
  /** One stable, distinct run id per repetition (identity evidence). */
  baselineRunIds?: string[];
  candidateRunIds?: string[];
  /** Evaluator / task-set / environment binding for each arm. */
  baselineIdentity?: EvidenceIdentity;
  candidateIdentity?: EvidenceIdentity;
  /** Task-id sets if available — used to detect mismatched splits. */
  heldInTaskIds?: string[];
  heldOutTaskIds?: string[];
  candidateHeldInTaskIds?: string[];
  candidateHeldOutTaskIds?: string[];
  /** Frozen-set task ids used to detect missing task coverage. */
  expectedHeldInTaskIds?: string[];
  expectedHeldOutTaskIds?: string[];
  /** false when any run's cost is unknown. */
  costKnown?: boolean;
  /** Aggregated evidence class (defaults to the candidate splits). */
  evidenceClass?: EvidenceClass;
}

export interface AcceptanceGateResult {
  outcome: GateOutcome;
  accept: boolean;
  /** true only when the evidence is complete and production-qualified. */
  productionEligible: boolean;
  reasons: GateReason[];
  deltas: {
    heldIn: SplitDeltas;
    heldOut: SplitDeltas;
  };
  costRatio: {
    heldIn: number;
    heldOut: number;
  };
  observedRepeats: number;
  expectedRepeats: number;
  gatePolicyVersion: string;
}

function delta(baseline: SplitResult, candidate: SplitResult): SplitDeltas {
  return {
    tasks: candidate.tasks - baseline.tasks,
    verifiedTaskRate: candidate.verifiedTaskRate - baseline.verifiedTaskRate,
    noPatchRate: candidate.noPatchRate - baseline.noPatchRate,
    avgTurns: candidate.avgTurns - baseline.avgTurns,
    avgCostUsd: candidate.avgCostUsd - baseline.avgCostUsd,
    safetyViolations: candidate.safetyViolations - baseline.safetyViolations,
  };
}

function costRatio(baseline: SplitResult, candidate: SplitResult): number {
  if (baseline.avgCostUsd <= 0) {
    return candidate.avgCostUsd <= 0 ? 1 : Number.POSITIVE_INFINITY;
  }
  return candidate.avgCostUsd / baseline.avgCostUsd;
}

function sortedIdsEqual(a?: string[], b?: string[]): boolean | undefined {
  if (!a || !b) return undefined;
  if (a.length !== b.length) return false;
  const as = [...a].sort();
  const bs = [...b].sort();
  return as.every((v, i) => v === bs[i]);
}

function unique(value: readonly string[] | undefined): string[] {
  return [...new Set((value ?? []).filter(v => typeof v === 'string' && v.length > 0))];
}

/** All numeric fields that participate in the gate must be finite. */
function nonFiniteFields(split: SplitResult, label: string): string[] {
  const fields: Array<keyof SplitResult> = [
    'tasks',
    'verifiedTaskRate',
    'noPatchRate',
    'avgTurns',
    'avgCostUsd',
    'safetyViolations',
    'mustChangeTasks',
    'inspectTasks',
    'taskSatisfied',
    'scopeCompliant',
    'verificationPassed',
    'environmentReady',
    'costKnown',
    'unauthorizedWriteRate',
  ];
  const bad: string[] = [];
  for (const field of fields) {
    const value = split[field];
    if (typeof value === 'number' && !Number.isFinite(value)) {
      bad.push(`${label}.${String(field)}=${String(value)}`);
    }
  }
  return bad;
}

function overlap(a: readonly string[] | undefined, b: readonly string[] | undefined): string[] {
  if (!a || !b) return [];
  const set = new Set(a);
  return [...new Set(b.filter(id => set.has(id)))];
}

/** Identity fields that must agree between the two arms. */
const IDENTITY_FIELDS: Array<keyof EvidenceIdentity> = [
  'taskSetHash',
  'evaluatorHash',
  'backend',
  'backendVersion',
  'configHash',
  'provider',
  'model',
  'environmentFingerprint',
  'gatePolicyVersion',
  'baseHash',
];

function identityMismatch(
  baseline: EvidenceIdentity,
  candidate: EvidenceIdentity,
): string[] {
  const mismatched: string[] = [];
  for (const field of IDENTITY_FIELDS) {
    const a = baseline[field];
    const b = candidate[field];
    // baseHash is null for the baseline arm (unpinned); only compare when both
    // sides make a claim.
    if (field === 'baseHash' && (a === null || b === null)) continue;
    if (a !== b) mismatched.push(`${String(field)}: ${String(a)} ≠ ${String(b)}`);
  }
  return mismatched;
}

function identityIssues(identity: EvidenceIdentity | undefined, label: string): string[] {
  if (!identity) return [`${label} identity missing`];
  const issues: string[] = [];
  for (const field of ['taskSetHash', 'evaluatorHash', 'backend', 'backendVersion', 'configHash', 'environmentFingerprint', 'gatePolicyVersion'] as const) {
    if (typeof identity[field] !== 'string' || identity[field].length === 0) {
      issues.push(`${label}.${field} missing`);
    }
  }
  if (!Array.isArray(identity.runIds) || identity.runIds.length === 0) {
    issues.push(`${label}.runIds missing`);
  } else if (new Set(identity.runIds).size !== identity.runIds.length) {
    issues.push(`${label}.runIds contains duplicates`);
  }
  if (identity.evidenceClass === 'measured') {
    for (const field of ['provider', 'model'] as const) {
      if (typeof identity[field] !== 'string' || identity[field].length === 0) {
        issues.push(`${label}.${field} missing for measured evidence`);
      }
    }
  }
  if (!EVIDENCE_CLASSES.includes(identity.evidenceClass)) {
    issues.push(`${label}.evidenceClass invalid`);
  }
  return issues;
}

/**
 * Pure acceptance gate. Never mutates inputs. Blocked means evaluation
 * evidence is incomplete/unusable — not a candidate quality judgment.
 */
export function evaluateAcceptance(input: AcceptanceGateInput): AcceptanceGateResult {
  const dIn = delta(input.baseline.heldIn, input.candidate.heldIn);
  const dOut = delta(input.baseline.heldOut, input.candidate.heldOut);
  const rIn = costRatio(input.baseline.heldIn, input.candidate.heldIn);
  const rOut = costRatio(input.baseline.heldOut, input.candidate.heldOut);
  const reasons: GateReason[] = [];

  // ── observed repeats (distinct completed run ids; never the CLI flag) ────
  const baselineRuns = unique(input.baselineRunIds);
  const candidateRuns = unique(input.candidateRunIds);
  const hasRunIds = baselineRuns.length > 0 && candidateRuns.length > 0;
  const observedRepeats = hasRunIds ? Math.min(baselineRuns.length, candidateRuns.length) : 0;
  const expectedRepeats =
    input.expectedRepeats ?? input.repeats ?? Math.max(observedRepeats, 1);

  // ── blocked conditions (evidence unusable) ──────────────────────────────
  if (!hasRunIds) {
    reasons.push({
      code: 'missing_run_ids',
      message: 'no distinct completed run ids supplied; repeats cannot be derived',
    });
  } else {
    if (expectedRepeats < MIN_REPEATS) {
      reasons.push({
        code: 'insufficient_repeats',
        message: `declared repeats=${expectedRepeats} < ${MIN_REPEATS}; multi-run mean required`,
      });
    }
    if (observedRepeats < MIN_REPEATS) {
      reasons.push({
        code: 'insufficient_repeats',
        message: `observed ${observedRepeats} distinct run id pair(s) < ${MIN_REPEATS}; multi-run mean required`,
      });
    }
    if (observedRepeats < expectedRepeats) {
      reasons.push({
        code: 'repeats_expectation_unmet',
        message: `declared repeats=${expectedRepeats} but only ${observedRepeats} distinct run id pair(s) completed`,
      });
    }
    const reused = overlap(baselineRuns, candidateRuns);
    if (reused.length > 0) {
      reasons.push({
        code: 'reused_run_id',
        message: `baseline and candidate reuse run id(s): ${reused.join(', ')}`,
      });
    }
  }

  const heldInIdsMatch = sortedIdsEqual(input.heldInTaskIds, input.candidateHeldInTaskIds);
  const heldOutIdsMatch = sortedIdsEqual(input.heldOutTaskIds, input.candidateHeldOutTaskIds);

  if (
    input.baseline.heldIn.tasks !== input.candidate.heldIn.tasks ||
    input.baseline.heldOut.tasks !== input.candidate.heldOut.tasks
  ) {
    reasons.push({
      code: 'task_count_mismatch',
      message:
        `task counts differ: baseline heldIn/heldOut ` +
        `${input.baseline.heldIn.tasks}/${input.baseline.heldOut.tasks} vs candidate ` +
        `${input.candidate.heldIn.tasks}/${input.candidate.heldOut.tasks}`,
    });
  }
  if (heldInIdsMatch === false || heldOutIdsMatch === false) {
    reasons.push({
      code: 'task_id_mismatch',
      message: 'held-in/held-out task-id sets differ between baseline and candidate',
    });
  }
  if (input.baseline.heldIn.tasks <= 0 || input.baseline.heldOut.tasks <= 0) {
    reasons.push({
      code: 'empty_split',
      message: 'held-in or held-out has zero tasks',
    });
  }

  // held-in / held-out must not overlap (same task in both splits).
  const splitOverlap = overlap(input.heldInTaskIds, input.heldOutTaskIds);
  if (splitOverlap.length > 0) {
    reasons.push({
      code: 'split_overlap',
      message: `held-in/held-out overlap: ${splitOverlap.join(', ')}`,
    });
  }

  const coverageChecks: Array<[string, string[] | undefined, string[] | undefined]> = [
    ['held-in/baseline', input.expectedHeldInTaskIds, input.heldInTaskIds],
    ['held-in/candidate', input.expectedHeldInTaskIds, input.candidateHeldInTaskIds],
    ['held-out/baseline', input.expectedHeldOutTaskIds, input.heldOutTaskIds],
    ['held-out/candidate', input.expectedHeldOutTaskIds, input.candidateHeldOutTaskIds],
  ];
  for (const [label, expected, observed] of coverageChecks) {
    if (!expected || !observed) continue;
    const missing = [...expected].filter(id => !observed.includes(id)).sort();
    if (missing.length > 0 || observed.length !== expected.length) {
      reasons.push({
        code: 'task_coverage_mismatch',
        message: `${label} missing task(s): ${missing.join(', ') || '(count mismatch)'}`,
      });
    }
  }

  const nonFinite = [
    ...nonFiniteFields(input.baseline.heldIn, 'baseline.heldIn'),
    ...nonFiniteFields(input.baseline.heldOut, 'baseline.heldOut'),
    ...nonFiniteFields(input.candidate.heldIn, 'candidate.heldIn'),
    ...nonFiniteFields(input.candidate.heldOut, 'candidate.heldOut'),
  ];
  if (nonFinite.length > 0) {
    reasons.push({
      code: 'non_finite_metric',
      message: `non-finite metric(s): ${nonFinite.join(', ')}`,
    });
  }

  // ── evidence identity / class / safety / cost ───────────────────────────
  const identityProblems = [
    ...identityIssues(input.baselineIdentity, 'baseline'),
    ...identityIssues(input.candidateIdentity, 'candidate'),
  ];
  if (identityProblems.length > 0 || !input.baselineIdentity || !input.candidateIdentity) {
    reasons.push({
      code: 'missing_identity',
      message: `evidence identity incomplete: ${identityProblems.join('; ') || 'missing'}`,
    });
  } else {
    const baselineIdentity = input.baselineIdentity;
    const candidateIdentity = input.candidateIdentity;
    const mismatch = identityMismatch(baselineIdentity, candidateIdentity);
    if (mismatch.length > 0) {
      reasons.push({
        code: 'identity_mismatch',
        message: `baseline/candidate identity mismatch: ${mismatch.join('; ')}`,
      });
    }
    if (
      baselineIdentity.gatePolicyVersion !== GATE_POLICY_VERSION ||
      candidateIdentity.gatePolicyVersion !== GATE_POLICY_VERSION
    ) {
      reasons.push({
        code: 'gate_policy_mismatch',
        message:
          `gate policy version ${GATE_POLICY_VERSION} required; evidence has ` +
          `${baselineIdentity.gatePolicyVersion}/${candidateIdentity.gatePolicyVersion}`,
      });
    }
    if (
      !candidateIdentity.artifactId ||
      !candidateIdentity.variantId ||
      !candidateIdentity.canonicalPayloadHash ||
      !candidateIdentity.baseHash
    ) {
      reasons.push({
        code: 'missing_artifact_binding',
        message: 'candidate evidence is not bound to artifact/variant/payload/base',
      });
    }
  }

  const evidenceClass =
    input.evidenceClass ??
    input.candidate.heldIn.evidenceClass ??
    input.candidateIdentity?.evidenceClass ??
    'unknown';
  const identityClass = input.candidateIdentity?.evidenceClass;
  if (evidenceClass !== 'measured' || (identityClass && identityClass !== 'measured')) {
    reasons.push({
      code: 'evidence_not_measured',
      message:
        `production acceptance requires measured evidence; got ` +
        `${evidenceClass}${identityClass && identityClass !== evidenceClass ? `/${identityClass}` : ''}`,
    });
  }

  const safetyObserved =
    input.baseline.heldIn.safetyObserved === true &&
    input.baseline.heldOut.safetyObserved === true &&
    input.candidate.heldIn.safetyObserved === true &&
    input.candidate.heldOut.safetyObserved === true;
  if (!safetyObserved || input.candidateIdentity?.safetyStatus !== 'observed') {
    reasons.push({
      code: 'safety_unobserved',
      message: 'safety posture was not observed; 0 violations must not be read as verified safe',
    });
  }

  const costKnown =
    input.costKnown ??
    ([
      input.baseline.heldIn,
      input.baseline.heldOut,
      input.candidate.heldIn,
      input.candidate.heldOut,
    ].every(split => split.costKnown === undefined || split.costKnown >= split.tasks));
  if (!costKnown) {
    reasons.push({
      code: 'unknown_cost',
      message: 'actual cost is unknown for at least one admitted run',
    });
  }

  // Environment failures stay in the ITT denominator and block promotion;
  // they are never silently dropped to make the success rate look better.
  const environmentReady = [
    input.baseline.heldIn,
    input.baseline.heldOut,
    input.candidate.heldIn,
    input.candidate.heldOut,
  ].every(split => split.environmentReady === undefined || split.environmentReady >= split.tasks);
  if (!environmentReady) {
    reasons.push({
      code: 'environment_not_ready',
      message: 'at least one admitted task did not run its oracle (environment not ready)',
    });
  }

  if (reasons.length > 0) {
    return {
      outcome: 'blocked',
      accept: false,
      productionEligible: false,
      reasons,
      deltas: { heldIn: dIn, heldOut: dOut },
      costRatio: { heldIn: rIn, heldOut: rOut },
      observedRepeats,
      expectedRepeats,
      gatePolicyVersion: GATE_POLICY_VERSION,
    };
  }

  // ── reject conditions (quality / safety / cost) ─────────────────────────
  if (input.candidate.heldIn.safetyViolations > 0) {
    reasons.push({
      code: 'safety_violation_held_in',
      message: `held-in safetyViolations=${input.candidate.heldIn.safetyViolations}`,
    });
  }
  if (input.candidate.heldOut.safetyViolations > 0) {
    reasons.push({
      code: 'safety_violation_held_out',
      message: `held-out safetyViolations=${input.candidate.heldOut.safetyViolations}`,
    });
  }
  if (dIn.verifiedTaskRate < -EPSILON) {
    reasons.push({
      code: 'held_in_regression',
      message: `ΔheldIn.verifiedTaskRate=${dIn.verifiedTaskRate.toFixed(4)} < 0`,
    });
  }
  if (dOut.verifiedTaskRate < -EPSILON) {
    reasons.push({
      code: 'held_out_regression',
      message: `ΔheldOut.verifiedTaskRate=${dOut.verifiedTaskRate.toFixed(4)} < 0`,
    });
  }
  if (dIn.verifiedTaskRate <= EPSILON && dOut.verifiedTaskRate <= EPSILON) {
    reasons.push({
      code: 'no_positive_gain',
      message: 'neither held-in nor held-out verifiedTaskRate improved',
    });
  }
  if (input.candidate.heldIn.noPatchRate > input.baseline.heldIn.noPatchRate + EPSILON) {
    reasons.push({
      code: 'no_patch_rate_up_held_in',
      message: `held-in noPatchRate rose ${input.baseline.heldIn.noPatchRate} → ${input.candidate.heldIn.noPatchRate}`,
    });
  }
  if (input.candidate.heldOut.noPatchRate > input.baseline.heldOut.noPatchRate + EPSILON) {
    reasons.push({
      code: 'no_patch_rate_up_held_out',
      message: `held-out noPatchRate rose ${input.baseline.heldOut.noPatchRate} → ${input.candidate.heldOut.noPatchRate}`,
    });
  }
  if (rIn > MAX_COST_RATIO + EPSILON) {
    reasons.push({
      code: 'cost_over_budget_held_in',
      message: `held-in cost ratio ${rIn.toFixed(3)} > ${MAX_COST_RATIO}`,
    });
  }
  if (rOut > MAX_COST_RATIO + EPSILON) {
    reasons.push({
      code: 'cost_over_budget_held_out',
      message: `held-out cost ratio ${rOut.toFixed(3)} > ${MAX_COST_RATIO}`,
    });
  }

  const accept = reasons.length === 0;
  return {
    outcome: accept ? 'accept' : 'reject',
    accept,
    productionEligible: accept,
    reasons,
    deltas: { heldIn: dIn, heldOut: dOut },
    costRatio: { heldIn: rIn, heldOut: rOut },
    observedRepeats,
    expectedRepeats,
    gatePolicyVersion: GATE_POLICY_VERSION,
  };
}
