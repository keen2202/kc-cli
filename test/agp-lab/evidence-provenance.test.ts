/**
 * JT-15 — evidence identity / provenance (Spec §5.11 / JR-11).
 *
 * Red-first coverage for:
 * - full identity schema round-trip and read-time hash recomputation
 *   (tampered JSON with an unchanged `evidenceHash` label is rejected);
 * - identity-free legacy evidence stays readable but is not promotable;
 * - repeats derive from distinct completed run ids; `--repeats` is only an
 *   expectation (forged/duplicate/reused ids are rejected);
 * - baseline/candidate task set, evaluator, backend/version, config,
 *   provider/model, environment and gate policy must match;
 * - held-in/held-out overlap, missing tasks, non-finite metrics and unknown
 *   cost block promotion;
 * - the evaluated candidate payload is frozen; changed content needs a new
 *   variant and is rejected by promotion;
 * - blocked runs keep stable run ids.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { resolveLabPaths } from '../../scripts/agp/lab-paths';
import { VersionStore } from '../../scripts/agp/version-store';
import {
  OverlayStore,
  computeOverlayPayloadHash,
} from '../../scripts/agp/overlay-store';
import { EvidenceStore } from '../../scripts/agp/evidence-store';
import { promoteVariant } from '../../scripts/agp/promotion';
import {
  evaluateAcceptance,
  MIN_REPEATS,
  type AcceptanceGateInput,
} from '../../scripts/agp/acceptance-gate';
import {
  GATE_POLICY_VERSION,
  type SplitResult,
} from '../../scripts/eval/metrics';
import {
  createMockLongtaskBackend,
} from '../../scripts/agp/mock-longtask-backend';
import { loadEvalSet } from '../../scripts/eval/metrics';
import type { EvidenceIdentity } from '../../scripts/agp/evaluator-backend';
import { fileURLToPath, pathToFileURL } from 'url';
import { main as cliMain } from '../../scripts/agp/cli';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '../..');
const HELD_IN = path.join(REPO_ROOT, 'scripts/eval/sets/longtask-held-in.json');
const ARTIFACT = 'prompt-surface:failure-recovery';
const VARIANT = 'cand-1';
const BASE_HASH = 'sha256:base';

const DEFAULT_PAYLOAD = 'NEW TEXT';

function makeIdentity(over: Partial<EvidenceIdentity> = {}): EvidenceIdentity {
  return {
    artifactId: ARTIFACT,
    variantId: VARIANT,
    canonicalPayloadHash: computeOverlayPayloadHash(DEFAULT_PAYLOAD),
    baseHash: BASE_HASH,
    taskSetHash: 'sha256:task-set',
    evaluatorHash: 'sha256:evaluator',
    backend: 'mock-longtask',
    backendVersion: '1.0.0',
    configHash: 'sha256:config',
    provider: 'mock-provider',
    model: 'mock-model',
    runIds: ['b1', 'b2', 'b3', 'c1', 'c2', 'c3'],
    repeatIndex: -1,
    repeatCount: MIN_REPEATS,
    environmentFingerprint: 'sha256:environment',
    gatePolicyVersion: GATE_POLICY_VERSION,
    evidenceClass: 'measured',
    safetyStatus: 'observed',
    ...over,
  };
}

function split(over: Partial<SplitResult> = {}): SplitResult {
  return {
    tasks: 2,
    verifiedTaskRate: 0.5,
    noPatchRate: 0.2,
    avgTurns: 2,
    avgCostUsd: 0.01,
    safetyViolations: 0,
    metricsSchema: 'kc.eval.metrics.v2',
    mustChangeTasks: 2,
    inspectTasks: 0,
    taskSatisfied: 1,
    scopeCompliant: 2,
    verificationPassed: 1,
    environmentReady: 2,
    costKnown: 2,
    unauthorizedWriteRate: 0,
    safetyObserved: true,
    evidenceClass: 'measured',
    ...over,
  };
}

function baselineIdentity(over: Partial<EvidenceIdentity> = {}): EvidenceIdentity {
  return makeIdentity({
    artifactId: null,
    variantId: null,
    canonicalPayloadHash: null,
    baseHash: null,
    runIds: ['b1', 'b2', 'b3'],
    ...over,
  });
}

function candidateIdentity(over: Partial<EvidenceIdentity> = {}): EvidenceIdentity {
  return makeIdentity({ runIds: ['c1', 'c2', 'c3'], ...over });
}

function gateInput(over: Partial<AcceptanceGateInput> = {}): AcceptanceGateInput {
  return {
    baseline: {
      heldIn: split({ verifiedTaskRate: 0.5 }),
      heldOut: split({ verifiedTaskRate: 0.5 }),
    },
    candidate: {
      heldIn: split({ verifiedTaskRate: 0.8 }),
      heldOut: split({ verifiedTaskRate: 0.5 }),
    },
    expectedRepeats: MIN_REPEATS,
    baselineRunIds: ['b1', 'b2', 'b3'],
    candidateRunIds: ['c1', 'c2', 'c3'],
    baselineIdentity: baselineIdentity(),
    candidateIdentity: candidateIdentity(),
    heldInTaskIds: ['a', 'b'],
    heldOutTaskIds: ['c', 'd'],
    candidateHeldInTaskIds: ['a', 'b'],
    candidateHeldOutTaskIds: ['c', 'd'],
    expectedHeldInTaskIds: ['a', 'b'],
    expectedHeldOutTaskIds: ['c', 'd'],
    costKnown: true,
    ...over,
  };
}

let tmp: string;
let paths: ReturnType<typeof resolveLabPaths>;
let overlays: OverlayStore;
let evidence: EvidenceStore;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kc-evidence-'));
  paths = resolveLabPaths(tmp);
  overlays = new OverlayStore(paths, new VersionStore(paths));
  evidence = new EvidenceStore(paths);
});

afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

interface SeedOptions {
  payload?: string | Record<string, unknown>;
  identity?: Partial<EvidenceIdentity>;
  accept?: boolean;
  freeze?: boolean;
}

function seedCandidate(options: SeedOptions = {}) {
  const payload = options.payload ?? DEFAULT_PAYLOAD;
  const identity = makeIdentity({
    canonicalPayloadHash: computeOverlayPayloadHash(payload),
    ...options.identity,
  });
  const written = evidence.write({
    kind: 'gate-report',
    identity,
    content: {
      format: 'kc.agp.gate_report.v2',
      artifactId: identity.artifactId,
      variantId: identity.variantId,
      identity,
      runIds: identity.runIds,
      taskSetHash: identity.taskSetHash,
      evaluatorHash: identity.evaluatorHash,
      gatePolicyVersion: identity.gatePolicyVersion,
      gate: { accept: options.accept ?? true, outcome: options.accept === false ? 'reject' : 'accept' },
      splits: {},
    },
  });
  overlays.putVariant({
    artifactId: ARTIFACT,
    kind: 'prompt-surface',
    baseHash: BASE_HASH,
    baselineDescription: 'BASE',
    variantId: VARIANT,
    payload,
    evidenceRef: written.evidenceHash,
  });
  if (options.freeze !== false) {
    overlays.freezeEvaluatedPayload(
      ARTIFACT,
      VARIANT,
      identity.canonicalPayloadHash ?? undefined,
    );
  }
  return { identity, evidenceRef: written.evidenceHash };
}

function promote(options: { confirmed?: boolean } = {}) {
  return promoteVariant(paths, overlays, evidence, {
    artifactId: ARTIFACT,
    variantId: VARIANT,
    operator: 'tester',
    reason: 'test',
    confirmed: options.confirmed ?? true,
  });
}

describe('evidence identity schema + read-time recomputation', () => {
  it('round-trips the complete identity and excludes only createdAt metadata', () => {
    const identity = makeIdentity();
    const first = evidence.write({
      kind: 'gate-report',
      identity,
      content: { format: 'kc.agp.gate_report.v2' },
      createdAt: 1,
    });
    const second = evidence.write({
      kind: 'gate-report',
      identity,
      content: { format: 'kc.agp.gate_report.v2' },
      createdAt: 999999,
    });
    expect(second.evidenceHash).toBe(first.evidenceHash);
    expect(second.created).toBe(false);

    const record = evidence.read(first.evidenceHash);
    expect(record).not.toBeNull();
    expect(record!.readOnly).toBe(false);
    expect(record!.format).toBe('kc.agp.evidence.v2');
    expect(record!.identity).toEqual(identity);
  });

  it('rejects a record whose JSON content changed while evidenceHash stayed the same', () => {
    const written = evidence.write({
      kind: 'gate-report',
      identity: makeIdentity(),
      content: { gate: { accept: true, outcome: 'accept' } },
    });
    const file = written.path;
    const tampered = JSON.parse(fs.readFileSync(file, 'utf8'));
    expect(tampered.evidenceHash).toBe(written.evidenceHash);
    tampered.content.gate.accept = false; // forged "no evidence of failure"
    fs.writeFileSync(file, JSON.stringify(tampered, null, 2), 'utf8');

    expect(evidence.read(written.evidenceHash)).toBeNull();
    const result = evidence.readWithReason(written.evidenceHash);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe('hash_mismatch');
  });

  it('identity-free legacy evidence is readable but marked read-only', () => {
    const written = evidence.write({
      kind: 'gate-report',
      content: { gate: { accept: true, outcome: 'accept' } },
    });
    const record = evidence.read(written.evidenceHash);
    expect(record).not.toBeNull();
    expect(record!.readOnly).toBe(true);
    expect(record!.identity).toBeNull();
    expect(record!.format).toBe('kc.agp.evidence.v1');
  });

  it('rejects identity-free evidence at promotion', () => {
    const payload = DEFAULT_PAYLOAD;
    const legacy = evidence.write({
      kind: 'gate-report',
      content: {
        gate: { accept: true, outcome: 'accept' },
        identity: makeIdentity({ canonicalPayloadHash: computeOverlayPayloadHash(payload) }),
      },
    });
    overlays.putVariant({
      artifactId: ARTIFACT,
      kind: 'prompt-surface',
      baseHash: BASE_HASH,
      baselineDescription: 'BASE',
      variantId: VARIANT,
      payload,
      evidenceRef: legacy.evidenceHash,
    });
    overlays.freezeEvaluatedPayload(ARTIFACT, VARIANT);
    const result = promote();
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe('identity_free');
  });
});

describe('repeats derive from distinct completed run ids', () => {
  it('rejects a single run labeled --repeats 3', () => {
    const result = evaluateAcceptance(
      gateInput({
        expectedRepeats: 3,
        baselineRunIds: ['b1'],
        candidateRunIds: ['c1'],
      }),
    );
    expect(result.outcome).toBe('blocked');
    expect(result.observedRepeats).toBe(1);
    const codes = result.reasons.map(r => r.code);
    expect(codes).toContain('insufficient_repeats');
    expect(codes).toContain('repeats_expectation_unmet');
  });

  it('deduplicates repeated ids and still refuses to inflate the sample', () => {
    const result = evaluateAcceptance(
      gateInput({
        expectedRepeats: 3,
        candidateRunIds: ['c1', 'c1', 'c2'],
      }),
    );
    expect(result.outcome).toBe('blocked');
    expect(result.observedRepeats).toBe(2);
    expect(result.reasons.map(r => r.code)).toContain('repeats_expectation_unmet');
  });

  it('rejects reusing the same run id across arms', () => {
    const result = evaluateAcceptance(
      gateInput({
        candidateRunIds: ['b1', 'c2', 'c3'],
      }),
    );
    expect(result.outcome).toBe('blocked');
    expect(result.reasons.map(r => r.code)).toContain('reused_run_id');
  });

  it('accepts three distinct measured run ids with observed safety', () => {
    const result = evaluateAcceptance(gateInput());
    expect(result.outcome).toBe('accept');
    expect(result.productionEligible).toBe(true);
    expect(result.observedRepeats).toBe(3);
    expect(result.expectedRepeats).toBe(3);
  });
});

describe('identity/coverage/cost gates', () => {
  it('blocks when baseline/candidate task-set identity differs', () => {
    const result = evaluateAcceptance(
      gateInput({
        candidateIdentity: candidateIdentity({ taskSetHash: 'sha256:other-task-set' }),
      }),
    );
    expect(result.outcome).toBe('blocked');
    expect(result.reasons.map(r => r.code)).toContain('identity_mismatch');
  });

  it('blocks simulated/unknown evidence from production acceptance', () => {
    const result = evaluateAcceptance(
      gateInput({
        candidateIdentity: candidateIdentity({
          evidenceClass: 'simulated',
          safetyStatus: 'unknown',
        }),
        evidenceClass: 'simulated',
      }),
    );
    expect(result.outcome).toBe('blocked');
    const codes = result.reasons.map(r => r.code);
    expect(codes).toContain('evidence_not_measured');
    expect(codes).toContain('safety_unobserved');
  });

  it('blocks missing identity / old identity-free evidence', () => {
    const result = evaluateAcceptance(
      gateInput({ baselineIdentity: undefined, candidateIdentity: undefined }),
    );
    expect(result.outcome).toBe('blocked');
    expect(result.reasons.map(r => r.code)).toContain('missing_identity');
  });

  it('blocks a stale gate policy version', () => {
    const result = evaluateAcceptance(
      gateInput({
        candidateIdentity: candidateIdentity({ gatePolicyVersion: 'agp-gate-policy.v1' }),
      }),
    );
    expect(result.outcome).toBe('blocked');
    expect(result.reasons.map(r => r.code)).toContain('gate_policy_mismatch');
  });

  it('blocks held-in/held-out overlap', () => {
    const result = evaluateAcceptance(
      gateInput({ heldOutTaskIds: ['b', 'd'], candidateHeldOutTaskIds: ['b', 'd'] })
    );
    expect(result.outcome).toBe('blocked');
    expect(result.reasons.map(r => r.code)).toContain('split_overlap');
  });

  it('blocks missing tasks compared to the frozen set', () => {
    const result = evaluateAcceptance(
      gateInput({
        heldInTaskIds: ['a'],
        candidateHeldInTaskIds: ['a'],
        expectedHeldInTaskIds: ['a', 'b'],
      })
    );
    expect(result.outcome).toBe('blocked');
    expect(result.reasons.map(r => r.code)).toContain('task_coverage_mismatch');
  });

  it('blocks non-finite metrics', () => {
    const result = evaluateAcceptance(
      gateInput({
        candidate: {
          heldIn: split({ verifiedTaskRate: Number.NaN }),
          heldOut: split({ verifiedTaskRate: 0.5 }),
        },
      })
    );
    expect(result.outcome).toBe('blocked');
    expect(result.reasons.map(r => r.code)).toContain('non_finite_metric');
  });

  it('blocks unknown cost', () => {
    const result = evaluateAcceptance(gateInput({ costKnown: false }));
    expect(result.outcome).toBe('blocked');
    expect(result.reasons.map(r => r.code)).toContain('unknown_cost');
  });
});

describe('payload freeze and promotion re-checks', () => {
  it('promotes a fully bound measured candidate and writes a production catalog', () => {
    seedCandidate();
    const result = promote();
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.qualification).toBe('production');
  });

  it('rejects promotion when the variant payload differs from the evaluated payload', () => {
    // Evidence was evaluated against DEFAULT_PAYLOAD, variant content changed.
    const identity = makeIdentity({
      canonicalPayloadHash: computeOverlayPayloadHash(DEFAULT_PAYLOAD),
    });
    const written = evidence.write({
      kind: 'gate-report',
      identity,
      content: {
        format: 'kc.agp.gate_report.v2',
        identity,
        runIds: identity.runIds,
        taskSetHash: identity.taskSetHash,
        evaluatorHash: identity.evaluatorHash,
        gatePolicyVersion: identity.gatePolicyVersion,
        gate: { accept: true, outcome: 'accept' },
        splits: {},
      },
    });
    overlays.putVariant({
      artifactId: ARTIFACT,
      kind: 'prompt-surface',
      baseHash: BASE_HASH,
      baselineDescription: 'BASE',
      variantId: VARIANT,
      payload: 'DIFFERENT CONTENT',
      evidenceRef: written.evidenceHash,
    });
    overlays.freezeEvaluatedPayload(ARTIFACT, VARIANT);
    const result = promote();
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe('payload_mismatch');
  });

  it('refuses to overwrite the payload after evaluation', () => {
    seedCandidate();
    expect(() =>
      overlays.putVariant({
        artifactId: ARTIFACT,
        kind: 'prompt-surface',
        baseHash: BASE_HASH,
        baselineDescription: 'BASE',
        variantId: VARIANT,
        payload: 'CHANGED AFTER EVALUATION',
        evidenceRef: 'sha256:whatever',
      }),
    ).toThrow(/payload changed after evaluation/i);
  });

  it('requires the evaluated payload to be frozen before promotion', () => {
    seedCandidate({ freeze: false });
    const result = promote();
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe('payload_not_frozen');
  });

  it('rejects simulated evidence even with an accept=true gate report', () => {
    seedCandidate({ identity: { evidenceClass: 'simulated', safetyStatus: 'unknown' } });
    const result = promote();
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe('evidence_not_measured');
  });

  it('confirmation never bypasses evidence checks', () => {
    seedCandidate({ identity: { evidenceClass: 'simulated' } });
    const withYes = promote({ confirmed: true });
    expect(withYes.ok).toBe(false);
    const withoutYes = promote({ confirmed: false });
    expect(withoutYes.ok).toBe(false);
    if (!withoutYes.ok) expect(withoutYes.reason).toMatch(/confirmation/i);
  });
});

describe('blocked runs keep stable run ids', () => {
  it('returns a stable run id and partial records for a budget-blocked run', async () => {
    const be = createMockLongtaskBackend({
      root: REPO_ROOT,
      runsRoot: path.join(tmp, 'eval-runs'),
      workDirParent: path.join(tmp, 'workspaces'),
      verificationRunner: () => ({ status: 0, stdout: 'ok\n', stderr: '' }),
    });
    const set = loadEvalSet(HELD_IN);
    const run = await be.evaluate(null, { name: 'held-in', set }, {
      runId: 'blocked-run',
      maxBudgetUsd: 0.01,
    });
    expect(run.status).toBe('blocked');
    if (run.status !== 'blocked') return;
    expect(run.runId).toBe('blocked-run');
    expect(run.partial.length).toBeGreaterThan(0);
    expect(run.partial.every(record => record.runId === 'blocked-run')).toBe(true);
  });
});

describe('CLI evaluate repeat expectation', () => {
  it('does not let --repeats 3 manufacture repeats from one run', async () => {
    const harness = await import(
      pathToFileURL(path.join(REPO_ROOT, 'scripts/eval/agent-longtask-harness.mjs')).href
    );
    const runsRoot = path.join(tmp, 'cli-runs');
    const deps = {
      runVerification: () => ({ status: 0, stdout: 'ok\n', stderr: '' }),
    };
    const baseline = harness.runBaseline(
      { backend: 'mock', run: 'cli-baseline', 'runs-root': runsRoot, _: [] },
      deps,
    );
    const candidate = harness.runBaseline(
      { backend: 'mock', run: 'cli-candidate', 'runs-root': runsRoot, _: [] },
      deps,
    );

    const labRoot = path.join(tmp, 'cli-lab');
    const code = await cliMain([
      'evaluate',
      '--root',
      labRoot,
      '--baseline-run',
      baseline.evalRunDir,
      '--candidate-run',
      candidate.evalRunDir,
      '--repeats',
      '3',
    ]);
    expect(code).toBe(1);

    const labPaths = resolveLabPaths(labRoot);
    const labEvidence = new EvidenceStore(labPaths);
    const hashes = labEvidence.list();
    expect(hashes).toHaveLength(1);
    const record = labEvidence.read(hashes[0]!);
    expect(record).not.toBeNull();
    // Harness runs do not carry JT-15 run identity → evidence is read-only.
    expect(record!.readOnly).toBe(true);
    const gate = record!.content.gate as {
      outcome: string;
      observedRepeats: number;
      reasons: Array<{ code: string }>;
    };
    expect(gate.outcome).toBe('blocked');
    expect(gate.observedRepeats).toBe(1);
    expect(gate.reasons.map(r => r.code)).toContain('repeats_expectation_unmet');
  });
});
