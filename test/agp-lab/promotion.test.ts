import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  resolveLabPaths,
  computeBaseHash,
  computeBaseHashJson,
} from '../../scripts/agp/lab-paths';
import { VersionStore } from '../../scripts/agp/version-store';
import { OverlayStore, computeOverlayPayloadHash } from '../../scripts/agp/overlay-store';
import { EvidenceStore } from '../../scripts/agp/evidence-store';
import {
  promoteVariant,
  rollbackActive,
  tryAcquirePromoteLock,
  releasePromoteLock,
} from '../../scripts/agp/promotion';
import { DecisionLog } from '../../scripts/agp/decision-log';
import { loadCatalog } from '../../scripts/agp/catalog-writer';
import { GATE_POLICY_VERSION } from '../../scripts/eval/metrics';
import type { EvidenceIdentity } from '../../scripts/agp/evaluator-backend';

const ARTIFACT = 'prompt-surface:failure-recovery';

describe('agp-lab/promotion', () => {
  let tmp: string;
  let paths: ReturnType<typeof resolveLabPaths>;
  let overlays: OverlayStore;
  let evidence: EvidenceStore;

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kc-promo-'));
    paths = resolveLabPaths(tmp);
    const versions = new VersionStore(paths);
    overlays = new OverlayStore(paths, versions);
    evidence = new EvidenceStore(paths);
  });

  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  function identityFor(
    variantId: string,
    payload: string,
    over: Partial<EvidenceIdentity> = {},
  ): EvidenceIdentity {
    return {
      artifactId: ARTIFACT,
      variantId,
      canonicalPayloadHash: computeOverlayPayloadHash(payload),
      baseHash: 'sha256:base',
      taskSetHash: 'sha256:task-set',
      evaluatorHash: 'sha256:evaluator',
      backend: 'mock-longtask',
      backendVersion: '1.0.0',
      configHash: 'sha256:config',
      provider: 'mock-provider',
      model: 'mock-model',
      runIds: ['b1', 'c1', 'b2', 'c2', 'b3', 'c3'],
      repeatIndex: -1,
      repeatCount: 3,
      environmentFingerprint: 'sha256:env',
      gatePolicyVersion: GATE_POLICY_VERSION,
      evidenceClass: 'measured',
      safetyStatus: 'observed',
      ...over,
    };
  }

  function seedCandidate(
    variantId: string,
    evidenceRef: string,
    accept: boolean,
    over: Partial<EvidenceIdentity> = {},
  ): string {
    const payload = `NEW TEXT ${variantId}`;
    const identity = identityFor(variantId, payload, over);
    const written = evidence.write({
      kind: 'gate-report',
      identity,
      content: {
        format: 'kc.agp.gate_report.v2',
        artifactId: ARTIFACT,
        variantId,
        identity,
        runIds: identity.runIds,
        taskSetHash: identity.taskSetHash,
        evaluatorHash: identity.evaluatorHash,
        gatePolicyVersion: identity.gatePolicyVersion,
        gate: { accept, outcome: accept ? 'accept' : 'reject' },
        splits: {},
      },
    });
    const ref = evidenceRef === 'auto' ? written.evidenceHash : evidenceRef;
    overlays.putVariant({
      artifactId: ARTIFACT,
      kind: 'prompt-surface',
      baseHash: 'sha256:base',
      baselineDescription: 'BASE',
      variantId,
      payload,
      evidenceRef: ref,
    });
    overlays.freezeEvaluatedPayload(ARTIFACT, variantId, identity.canonicalPayloadHash ?? undefined);
    return payload;
  }

  it('rejects promote without confirmation', () => {
    seedCandidate('c1', 'auto', true);
    const result = promoteVariant(paths, overlays, evidence, {
      artifactId: ARTIFACT,
      variantId: 'c1',
      operator: 'tester',
      reason: 'test',
      confirmed: false,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toContain('confirmation');
  });

  it('rejects promote without evidence', () => {
    overlays.putVariant({
      artifactId: ARTIFACT,
      kind: 'prompt-surface',
      baseHash: 'sha256:base',
      baselineDescription: 'BASE',
      variantId: 'c1',
      payload: 'X',
      evidenceRef: 'sha256:missing',
    });
    const result = promoteVariant(paths, overlays, evidence, {
      artifactId: ARTIFACT,
      variantId: 'c1',
      operator: 'tester',
      reason: 'test',
      confirmed: true,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toContain('evidence not found');
      expect(result.code).toBe('missing_evidence');
    }
  });

  it('rejects promote when gate rejected the candidate', () => {
    seedCandidate('c1', 'auto', false);
    const result = promoteVariant(paths, overlays, evidence, {
      artifactId: ARTIFACT,
      variantId: 'c1',
      operator: 'tester',
      reason: 'test',
      confirmed: true,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toContain('gate rejected');
      expect(result.code).toBe('gate_rejected');
    }
  });

  it('rejects promote when evidence is identity-free (old evidence)', () => {
    const payload = 'LEGACY SLEEVE';
    const legacy = evidence.write({
      kind: 'gate-report',
      content: { gate: { accept: true, outcome: 'accept' } },
    });
    overlays.putVariant({
      artifactId: ARTIFACT,
      kind: 'prompt-surface',
      baseHash: 'sha256:base',
      baselineDescription: 'BASE',
      variantId: 'c1',
      payload,
      evidenceRef: legacy.evidenceHash,
    });
    overlays.freezeEvaluatedPayload(ARTIFACT, 'c1');
    const result = promoteVariant(paths, overlays, evidence, {
      artifactId: ARTIFACT,
      variantId: 'c1',
      operator: 'tester',
      reason: 'test',
      confirmed: true,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe('identity_free');
  });

  it('rejects promote when evidence is simulated (mock)', () => {
    seedCandidate('c1', 'auto', true, {
      evidenceClass: 'simulated',
      safetyStatus: 'unknown',
    });
    const result = promoteVariant(paths, overlays, evidence, {
      artifactId: ARTIFACT,
      variantId: 'c1',
      operator: 'tester',
      reason: 'test',
      confirmed: true,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe('evidence_not_measured');
  });

  it('rejects measured evidence that does not identify provider/model', () => {
    seedCandidate('c1', 'auto', true, { provider: null, model: null });
    const result = promoteVariant(paths, overlays, evidence, {
      artifactId: ARTIFACT,
      variantId: 'c1',
      operator: 'tester',
      reason: 'test',
      confirmed: true,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe('model_identity_missing');
  });

  it('promotes a candidate with accepted measured evidence and updates catalog', () => {
    seedCandidate('c1', 'auto', true);
    const result = promoteVariant(paths, overlays, evidence, {
      artifactId: ARTIFACT,
      variantId: 'c1',
      operator: 'tester',
      reason: 'improved recovery',
      confirmed: true,
    });
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.qualification).toBe('production');

    const catalog = loadCatalog(paths.catalogPath);
    expect(catalog.state).toBe('valid');
    if (catalog.state === 'valid') {
      const artifact = catalog.catalog.artifacts[ARTIFACT];
      expect(artifact?.active).toBe('c1');
      expect(catalog.catalog.manifest?.qualification).toBe('production');
      expect(catalog.catalog.manifest?.catalogHash).toBe(
        computeBaseHashJson({
          format: catalog.catalog.format,
          artifacts: catalog.catalog.artifacts,
        }),
      );
    }

    const decisions = new DecisionLog(paths).list();
    expect(decisions).toHaveLength(1);
    expect(decisions[0].action).toBe('promote');
    expect(decisions[0].newActive).toBe('c1');
  });

  it('rollback retires current and falls back to baseline when no verified previous', () => {
    seedCandidate('c1', 'auto', true);
    promoteVariant(paths, overlays, evidence, {
      artifactId: ARTIFACT,
      variantId: 'c1',
      operator: 'tester',
      reason: 'ok',
      confirmed: true,
    });

    const result = rollbackActive(paths, overlays, {
      artifactId: ARTIFACT,
      operator: 'tester',
      reason: 'regression',
      confirmed: true,
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.newActive).toBeNull();
      expect(result.previousActive).toBe('c1');
    }

    const catalog = loadCatalog(paths.catalogPath);
    if (catalog.state === 'valid') {
      expect(catalog.catalog.artifacts[ARTIFACT]?.active).toBeNull();
    }
  });

  it('rollback moves to previous verified promoted variant when one exists', () => {
    seedCandidate('c1', 'auto', true);
    promoteVariant(paths, overlays, evidence, {
      artifactId: ARTIFACT,
      variantId: 'c1',
      operator: 'tester',
      reason: 'v1',
      confirmed: true,
    });
    seedCandidate('c2', 'auto', true);
    promoteVariant(paths, overlays, evidence, {
      artifactId: ARTIFACT,
      variantId: 'c2',
      operator: 'tester',
      reason: 'v2',
      confirmed: true,
    });

    const result = rollbackActive(paths, overlays, {
      artifactId: ARTIFACT,
      operator: 'tester',
      reason: 'v2 bad',
      confirmed: true,
    });
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.newActive).toBe('c1');
  });

  it('does not roll back to a previous variant whose evidence no longer verifies', () => {
    seedCandidate('c1', 'auto', true);
    promoteVariant(paths, overlays, evidence, {
      artifactId: ARTIFACT,
      variantId: 'c1',
      operator: 'tester',
      reason: 'v1',
      confirmed: true,
    });
    seedCandidate('c2', 'auto', true);
    promoteVariant(paths, overlays, evidence, {
      artifactId: ARTIFACT,
      variantId: 'c2',
      operator: 'tester',
      reason: 'v2',
      confirmed: true,
    });

    // Tamper with c1's evidence after it was promoted.
    const c1 = overlays.getVariant(ARTIFACT, 'c1')!;
    const file = evidence.pathFor(c1.evidenceRef);
    const tampered = JSON.parse(fs.readFileSync(file, 'utf8'));
    tampered.content.gate.accept = false;
    fs.writeFileSync(file, JSON.stringify(tampered, null, 2), 'utf8');

    const result = rollbackActive(paths, overlays, {
      artifactId: ARTIFACT,
      operator: 'tester',
      reason: 'v2 bad',
      confirmed: true,
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.newActive).toBeNull();
      expect(result.skippedReason).toMatch(/hash mismatch|evidence/i);
    }
    const catalog = loadCatalog(paths.catalogPath);
    if (catalog.state === 'valid') {
      expect(catalog.catalog.artifacts[ARTIFACT]?.active).toBeNull();
    }
  });

  it('decision log is append-only across multiple actions', () => {
    seedCandidate('c1', 'auto', true);
    promoteVariant(paths, overlays, evidence, {
      artifactId: ARTIFACT,
      variantId: 'c1',
      operator: 'tester',
      reason: 'ok',
      confirmed: true,
    });
    rollbackActive(paths, overlays, {
      artifactId: ARTIFACT,
      operator: 'tester',
      reason: 'undo',
      confirmed: true,
    });
    const decisions = new DecisionLog(paths).list();
    expect(decisions.map(d => d.action)).toEqual(['promote', 'rollback']);
  });

  it('concurrent promote lock: only one winner', () => {
    const a = tryAcquirePromoteLock(paths);
    expect(a.ok).toBe(true);
    const b = tryAcquirePromoteLock(paths);
    expect(b.ok).toBe(false);
    releasePromoteLock(a.lockPath);
    const c = tryAcquirePromoteLock(paths);
    expect(c.ok).toBe(true);
    releasePromoteLock(c.lockPath);
  });
});
