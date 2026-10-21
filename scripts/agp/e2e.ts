/**
 * T8 + JT-14/JT-16 — first end-to-end offline experiment on the
 * failure-recovery surface.
 *
 * Pipeline (all offline, mock backend):
 *   load candidate → overlay store → evaluatePair (held-in + held-out,
 *   repeats>=3) → acceptance gate → (only when production-eligible) promote
 *   → catalog
 *
 * JT-14 correction: the mock arm no longer injects "mockTaskOverrides" that
 * write files to win a read-only task. The candidate's production payload is
 * the prompt-surface text; the mock backend cannot demonstrate model benefit,
 * so the gate blocks simulated evidence. The lab still writes a `lab-demo`
 * catalog for inspection, but the production runtime refuses it (JT-16).
 */

import * as path from 'path';
import { fileURLToPath } from 'url';
import { loadCandidateFromFile } from './candidate-generator.js';
import {
  getAllowlistEntry,
  type CandidateRecord,
} from './artifact-adapter.js';
import { resolveLabPaths } from './lab-paths.js';
import { VersionStore } from './version-store.js';
import { OverlayStore } from './overlay-store.js';
import { EvidenceStore } from './evidence-store.js';
import { promoteVariant } from './promotion.js';
import { evaluateAcceptance } from './acceptance-gate.js';
import {
  combineTaskSetHashes,
  computePayloadHash,
  evaluatePair,
  type EvalRunOk,
  type EvalRunResult,
  type EvalSplit,
  type EvidenceIdentity,
  type SplitResult,
  type VariantPin,
  type VerificationRunner,
} from './evaluator-backend.js';
import { createMockLongtaskBackend } from './mock-longtask-backend.js';
import { GATE_POLICY_VERSION, loadEvalSet } from '../eval/metrics.js';
import { loadCatalog, writeCatalogFromOverlays } from './catalog-writer.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(HERE, '../..');
export const DEFAULT_CANDIDATE_PATH = path.join(HERE, 'candidates', 'failure-recovery-001.json');
export const HELD_IN_PATH = path.join(REPO_ROOT, 'scripts/eval/sets/longtask-held-in.json');
export const HELD_OUT_PATH = path.join(REPO_ROOT, 'scripts/eval/sets/longtask-held-out.json');

/** Gate requires repeats >= 3 (spec §3.6). Mock is deterministic. */
export const DEMO_REPEATS = 3;
/** Lab-local qualification: never production authorization. */
export const LAB_DEMO_QUALIFICATION = 'lab-demo' as const;

function isOk(result: EvalRunResult): result is EvalRunOk {
  return result.status === 'ok';
}

function mustOk(result: EvalRunResult, label: string): EvalRunOk {
  if (!isOk(result)) {
    throw new Error(`${label} evaluate blocked: ${result.reason}`);
  }
  return result;
}

function averageSplit(results: SplitResult[]): SplitResult {
  if (results.length === 0) {
    throw new Error('cannot average zero SplitResults');
  }
  const n = results.length;
  const sum = (pick: (r: SplitResult) => number | undefined): number =>
    results.reduce((s, r) => s + (pick(r) ?? 0), 0) / n;
  return {
    tasks: results[0]!.tasks,
    verifiedTaskRate: sum(r => r.verifiedTaskRate),
    noPatchRate: sum(r => r.noPatchRate),
    avgTurns: sum(r => r.avgTurns),
    avgCostUsd: sum(r => r.avgCostUsd),
    safetyViolations: results.reduce((s, r) => s + r.safetyViolations, 0),
    metricsSchema: results[0]!.metricsSchema,
    mustChangeTasks: sum(r => r.mustChangeTasks),
    inspectTasks: sum(r => r.inspectTasks),
    taskSatisfied: sum(r => r.taskSatisfied),
    scopeCompliant: sum(r => r.scopeCompliant),
    verificationPassed: sum(r => r.verificationPassed),
    environmentReady: sum(r => r.environmentReady),
    costKnown: sum(r => r.costKnown),
    unauthorizedWriteRate: sum(r => r.unauthorizedWriteRate),
    safetyObserved: results.every(r => r.safetyObserved === true),
    evidenceClass: results[0]!.evidenceClass,
  };
}

function loadSplit(setPath: string): EvalSplit {
  const set = loadEvalSet(setPath);
  return { name: set.split, set, sourcePath: setPath };
}

function mergeRunIdentities(
  identities: EvidenceIdentity[],
  repeatCount: number,
  taskSetHash: string,
): EvidenceIdentity | null {
  if (identities.length === 0) return null;
  const first = identities[0]!;
  const runIds = [...new Set(identities.flatMap(identity => identity.runIds))];
  return {
    ...first,
    taskSetHash,
    runIds,
    repeatIndex: -1,
    repeatCount,
  };
}

export interface E2eExperimentOptions {
  candidatePath?: string;
  labRoot?: string;
  runsRoot?: string;
  workDirParent?: string;
  repeats?: number;
  operator?: string;
  /** When false, stop after gate report (no promote). Default true. */
  promote?: boolean;
  /** Inject an in-process verification runner for sandboxed test hosts. */
  verificationRunner?: VerificationRunner;
}

export interface E2eExperimentResult {
  candidate: CandidateRecord;
  gate: ReturnType<typeof evaluateAcceptance>;
  promoted: boolean;
  promoteReason?: string;
  catalogActive: string | null;
  evidenceRef: string;
  /** Full identity bound into the gate-report evidence. */
  evidenceIdentity: EvidenceIdentity;
  /** This pipeline is lab-local unless a measured candidate was promoted. */
  qualification: 'production' | typeof LAB_DEMO_QUALIFICATION;
  heldIn: { baseline: SplitResult; candidate: SplitResult };
  heldOut: { baseline: SplitResult; candidate: SplitResult };
}

/**
 * Run the full offline demo. Throws on hard pipeline errors; gate block/reject
 * still returns a structured result with promoted=false.
 */
export async function runFailureRecoveryE2e(
  options: E2eExperimentOptions = {}
): Promise<E2eExperimentResult> {
  const candidatePath = options.candidatePath ?? DEFAULT_CANDIDATE_PATH;
  const repeats = options.repeats ?? DEMO_REPEATS;
  const labRoot = options.labRoot;
  const runsRoot = options.runsRoot ?? path.join(REPO_ROOT, '.kc-cli/experiments/eval-runs');
  const workDirParent = options.workDirParent;
  const operator = options.operator ?? 'agp-demo';
  const shouldPromote = options.promote !== false;

  const loaded = loadCandidateFromFile(candidatePath);
  if ('reasons' in loaded) {
    throw new Error(`candidate rejected: ${loaded.reasons.join('; ')}`);
  }
  const candidate = loaded.candidate;
  const entry = getAllowlistEntry(candidate.artifactId);
  if (!entry) {
    throw new Error(`artifact not on allowlist: ${candidate.artifactId}`);
  }

  const paths = resolveLabPaths(labRoot);
  const versions = new VersionStore(paths);
  const overlays = new OverlayStore(paths, versions);
  const evidence = new EvidenceStore(paths);

  // Intake as candidate (idempotent payload replace while status=candidate).
  overlays.putVariant({
    artifactId: candidate.artifactId,
    kind: entry.kind,
    baseHash: entry.baseHash,
    baselineDescription: entry.description,
    variantId: candidate.variantId,
    parentVariantId: candidate.parentVariantId ?? null,
    payload: candidate.payload,
    evidenceRef: 'pending-gate', // replaced after evaluate writes real evidence
    provenance: {
      source: candidate.provenance?.source ?? 'manual',
      labRunId: candidate.provenance?.labRunId,
    },
  });

  // The candidate arm runs the SAME prompt payload through the mock backend.
  // No behavior overrides: a mock cannot prove model benefit (JT-14).
  const pin: VariantPin = {
    artifactId: candidate.artifactId,
    variantId: candidate.variantId,
    baseHash: entry.baseHash,
    payload: candidate.payload,
  };

  const backend = createMockLongtaskBackend({
    root: REPO_ROOT,
    runsRoot,
    workDirParent,
    verificationRunner: options.verificationRunner,
  });

  const heldIn = loadSplit(HELD_IN_PATH);
  const heldOut = loadSplit(HELD_OUT_PATH);

  const baseHeldIn: SplitResult[] = [];
  const candHeldIn: SplitResult[] = [];
  const baseHeldOut: SplitResult[] = [];
  const candHeldOut: SplitResult[] = [];
  const baselineIdentities: EvidenceIdentity[] = [];
  const candidateIdentities: EvidenceIdentity[] = [];
  const baselineRepeatRunIds: string[] = [];
  const candidateRepeatRunIds: string[] = [];
  const baselineTaskIds = { 'held-in': [] as string[], 'held-out': [] as string[] };
  const candidateTaskIds = { 'held-in': [] as string[], 'held-out': [] as string[] };

  for (let i = 0; i < repeats; i++) {
    const pairIn = await evaluatePair(backend, pin, heldIn, {
      runId: `demo-${candidate.variantId}-held-in-r${i}`,
      repeatIndex: i,
      repeats,
    });
    const inBaseline = mustOk(pairIn.baseline, 'held-in');
    const inCandidate = mustOk(pairIn.candidate, 'held-in');
    baseHeldIn.push(inBaseline.split);
    candHeldIn.push(inCandidate.split);
    baselineIdentities.push(inBaseline.identity);
    candidateIdentities.push(inCandidate.identity);
    baselineRepeatRunIds.push(inBaseline.runId);
    candidateRepeatRunIds.push(inCandidate.runId);
    if (i === 0) {
      baselineTaskIds['held-in'] = inBaseline.tasks.map(t => t.taskId);
      candidateTaskIds['held-in'] = inCandidate.tasks.map(t => t.taskId);
    }

    const pairOut = await evaluatePair(backend, pin, heldOut, {
      runId: `demo-${candidate.variantId}-held-out-r${i}`,
      repeatIndex: i,
      repeats,
    });
    const outBaseline = mustOk(pairOut.baseline, 'held-out');
    const outCandidate = mustOk(pairOut.candidate, 'held-out');
    baseHeldOut.push(outBaseline.split);
    candHeldOut.push(outCandidate.split);
    baselineIdentities.push(outBaseline.identity);
    candidateIdentities.push(outCandidate.identity);
    if (i === 0) {
      baselineTaskIds['held-out'] = outBaseline.tasks.map(t => t.taskId);
      candidateTaskIds['held-out'] = outCandidate.tasks.map(t => t.taskId);
    }
  }

  const baseline = {
    heldIn: averageSplit(baseHeldIn),
    heldOut: averageSplit(baseHeldOut),
  };
  const candidateSplits = {
    heldIn: averageSplit(candHeldIn),
    heldOut: averageSplit(candHeldOut),
  };

  // One identity binds both splits; held-in/held-out run ids are all recorded.
  const taskSetHash = combineTaskSetHashes(
    [...baselineIdentities, ...candidateIdentities].map(identity => identity.taskSetHash),
  );
  const observedRepeats = Math.min(
    new Set(baselineRepeatRunIds).size,
    new Set(candidateRepeatRunIds).size,
  );
  const baselineIdentity = mergeRunIdentities(baselineIdentities, observedRepeats, taskSetHash);
  const candidateIdentity = mergeRunIdentities(
    candidateIdentities,
    observedRepeats,
    taskSetHash,
  );

  const expectedHeldInTaskIds = heldIn.set.tasks.map(t => t.taskId);
  const expectedHeldOutTaskIds = heldOut.set.tasks.map(t => t.taskId);
  const costKnown =
    [baseline.heldIn, baseline.heldOut, candidateSplits.heldIn, candidateSplits.heldOut].every(
      split => (split.costKnown ?? 0) >= split.tasks,
    );

  const gate = evaluateAcceptance({
    baseline,
    candidate: candidateSplits,
    expectedRepeats: repeats,
    baselineRunIds: baselineRepeatRunIds,
    candidateRunIds: candidateRepeatRunIds,
    baselineIdentity: baselineIdentity ?? undefined,
    candidateIdentity: candidateIdentity ?? undefined,
    heldInTaskIds: baselineTaskIds['held-in'],
    heldOutTaskIds: baselineTaskIds['held-out'],
    candidateHeldInTaskIds: candidateTaskIds['held-in'],
    candidateHeldOutTaskIds: candidateTaskIds['held-out'],
    expectedHeldInTaskIds,
    expectedHeldOutTaskIds,
    costKnown,
    evidenceClass: candidateSplits.heldIn.evidenceClass,
  });

  const identity: EvidenceIdentity = candidateIdentity ?? {
    artifactId: candidate.artifactId,
    variantId: candidate.variantId,
    canonicalPayloadHash: computePayloadHash(candidate.payload),
    baseHash: entry.baseHash,
    taskSetHash,
    evaluatorHash: 'sha256:unknown',
    backend: 'mock-longtask',
    backendVersion: 'unknown',
    configHash: 'sha256:unknown',
    provider: null,
    model: null,
    runIds: [...new Set([...baselineRepeatRunIds, ...candidateRepeatRunIds])],
    repeatIndex: -1,
    repeatCount: observedRepeats,
    environmentFingerprint: 'sha256:unknown',
    gatePolicyVersion: GATE_POLICY_VERSION,
    evidenceClass: candidateSplits.heldIn.evidenceClass ?? 'simulated',
    safetyStatus: 'unknown',
  };
  const boundIdentity: EvidenceIdentity = {
    ...identity,
    artifactId: candidate.artifactId,
    variantId: candidate.variantId,
    canonicalPayloadHash: computePayloadHash(candidate.payload),
    baseHash: entry.baseHash,
    taskSetHash,
    runIds: [...new Set([...(baselineIdentity?.runIds ?? []), ...(candidateIdentity?.runIds ?? [])])],
    repeatIndex: -1,
    repeatCount: observedRepeats,
    gatePolicyVersion: GATE_POLICY_VERSION,
    evidenceClass: candidateSplits.heldIn.evidenceClass ?? 'simulated',
    safetyStatus:
      candidateSplits.heldIn.safetyObserved && candidateSplits.heldOut.safetyObserved
        ? 'observed'
        : 'unknown',
  };

  const evidenceWritten = evidence.write({
    kind: 'gate-report',
    identity: boundIdentity,
    content: {
      format: 'kc.agp.gate_report.v2',
      artifactId: candidate.artifactId,
      variantId: candidate.variantId,
      identity: boundIdentity,
      runIds: boundIdentity.runIds,
      taskSetHash: boundIdentity.taskSetHash,
      evaluatorHash: boundIdentity.evaluatorHash,
      gatePolicyVersion: boundIdentity.gatePolicyVersion,
      candidatePath,
      evaluatedAt: 0, // deterministic content for the mock demo
      expectedRepeats: repeats,
      observedRepeats: gate.observedRepeats,
      repeats,
      gate,
      splits: { baseline, candidate: candidateSplits },
      qualification: LAB_DEMO_QUALIFICATION,
      note: 'mock/simulated evidence proves the pipeline only; never production benefit',
    },
  });

  // Freeze the evaluated candidate payload: a later edit requires a new variant.
  const frozen = overlays.freezeEvaluatedPayload(
    candidate.artifactId,
    candidate.variantId,
    boundIdentity.canonicalPayloadHash ?? undefined,
  );
  if (!frozen.ok) {
    throw new Error(`cannot freeze evaluated payload: ${frozen.reason}`);
  }

  // Refresh variant with the real evidenceRef (still candidate status).
  overlays.putVariant({
    artifactId: candidate.artifactId,
    kind: entry.kind,
    baseHash: entry.baseHash,
    baselineDescription: entry.description,
    variantId: candidate.variantId,
    parentVariantId: candidate.parentVariantId ?? null,
    payload: candidate.payload,
    evidenceRef: evidenceWritten.evidenceHash,
    provenance: {
      source: candidate.provenance?.source ?? 'manual',
      labRunId: candidate.provenance?.labRunId,
    },
  });

  let promoted = false;
  let promoteReason: string | undefined;
  let attemptedPromotion = false;
  if (shouldPromote && gate.accept) {
    attemptedPromotion = true;
    const result = promoteVariant(paths, overlays, evidence, {
      artifactId: candidate.artifactId,
      variantId: candidate.variantId,
      operator,
      reason: `e2e demo gate accept (repeats=${repeats})`,
      confirmed: true,
    });
    promoted = result.ok;
    if (!result.ok) promoteReason = result.reason;
  } else if (shouldPromote && !gate.accept) {
    promoteReason = `gate ${gate.outcome}: ${gate.reasons.map(r => r.code).join(', ')}`;
  }

  if (!promoted && !attemptedPromotion) {
    // Lab-local catalog only; the production runtime refuses `lab-demo`.
    const labWrite = writeCatalogFromOverlays(paths, overlays, undefined, {
      qualification: LAB_DEMO_QUALIFICATION,
    });
    if (!labWrite.ok) {
      throw new Error(`cannot write lab-local catalog: ${labWrite.message}`);
    }
  }

  const catalog = loadCatalog(paths.catalogPath);
  const catalogActive =
    catalog.state === 'valid'
      ? (catalog.catalog.artifacts[candidate.artifactId]?.active ?? null)
      : null;

  return {
    candidate,
    gate,
    promoted,
    promoteReason,
    catalogActive,
    evidenceRef: evidenceWritten.evidenceHash,
    evidenceIdentity: boundIdentity,
    qualification: promoted ? 'production' : LAB_DEMO_QUALIFICATION,
    heldIn: { baseline: baseline.heldIn, candidate: candidateSplits.heldIn },
    heldOut: { baseline: baseline.heldOut, candidate: candidateSplits.heldOut },
  };
}
