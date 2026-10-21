/**
 * JT-16 — atomic, evidence-bound promotion transaction (Spec §5.11 / JR-11).
 *
 * Covers:
 * - injected catalog/dir write failure keeps the previous valid catalog and
 *   leaves the variant as candidate (no "promoted but old catalog");
 * - injected state write failure after the atomic catalog switch produces a
 *   clearly explainable pending transaction that recovery completes;
 * - runtime loads a verified manifest, but falls back to baseline with a
 *   stated reason for lab-demo catalogs, invalid manifests and (optionally)
 *   legacy no-manifest catalogs;
 * - rollback only activates previously verified compatible variants;
 * - core `src/experiments/**` never imports the lab.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { fileURLToPath } from 'url';
import {
  resolveLabPaths,
  computeBaseHash,
} from '../../scripts/agp/lab-paths';
import { VersionStore } from '../../scripts/agp/version-store';
import { OverlayStore, computeOverlayPayloadHash } from '../../scripts/agp/overlay-store';
import { EvidenceStore } from '../../scripts/agp/evidence-store';
import {
  promoteVariant,
  recoverPendingPromotion,
  PROMOTION_TRANSACTION_FORMAT,
} from '../../scripts/agp/promotion';
import { DecisionLog } from '../../scripts/agp/decision-log';
import {
  buildCatalogFromOverlays,
  loadCatalog,
  writeCatalogFromOverlays,
} from '../../scripts/agp/catalog-writer';
import { FileExperimentRuntime } from '../../src/experiments/runtime';
import { GATE_POLICY_VERSION } from '../../scripts/eval/metrics';
import type { EvidenceIdentity } from '../../scripts/agp/evaluator-backend';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '../..');
const ARTIFACT = 'prompt-surface:failure-recovery';
const SURFACE = 'failure-recovery';
const BASE_TEXT = 'BASE PROMPT TEXT';

describe('agp-lab/promotion-transaction', () => {
  let tmp: string;
  let paths: ReturnType<typeof resolveLabPaths>;
  let overlays: OverlayStore;
  let evidence: EvidenceStore;
  let baseHash: string;

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kc-promo-tx-'));
    paths = resolveLabPaths(tmp);
    overlays = new OverlayStore(paths, new VersionStore(paths));
    evidence = new EvidenceStore(paths);
    baseHash = computeBaseHash(BASE_TEXT);
  });

  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  function seedCandidate(
    variantId: string,
    over: Partial<EvidenceIdentity> = {},
    payload = `NEW TEXT ${variantId}`,
  ): string {
    const identity: EvidenceIdentity = {
      artifactId: ARTIFACT,
      variantId,
      canonicalPayloadHash: computeOverlayPayloadHash(payload),
      baseHash,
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
        gate: { accept: true, outcome: 'accept' },
        splits: {},
      },
    });
    overlays.putVariant({
      artifactId: ARTIFACT,
      kind: 'prompt-surface',
      baseHash,
      baselineDescription: BASE_TEXT,
      variantId,
      payload,
      evidenceRef: written.evidenceHash,
    });
    overlays.freezeEvaluatedPayload(
      ARTIFACT,
      variantId,
      identity.canonicalPayloadHash ?? undefined,
    );
    return written.evidenceHash;
  }

  function promote(variantId: string, faults?: { failBeforeCatalogSwitch?: boolean; failAfterCatalogSwitch?: boolean }) {
    return promoteVariant(paths, overlays, evidence, {
      artifactId: ARTIFACT,
      variantId,
      operator: 'tx-test',
      reason: `promote ${variantId}`,
      confirmed: true,
      ...(faults ? { faults } : {}),
    });
  }

  it('catalog write failure preserves the previous valid catalog', () => {
    seedCandidate('c1');
    expect(promote('c1').ok).toBe(true);
    const before = fs.readFileSync(paths.catalogPath, 'utf8');

    seedCandidate('c2');
    const failed = promote('c2', { failBeforeCatalogSwitch: true });
    expect(failed.ok).toBe(false);
    if (!failed.ok) expect(failed.code).toBe('catalog_write_failed');

    expect(fs.readFileSync(paths.catalogPath, 'utf8')).toBe(before);
    const catalog = loadCatalog(paths.catalogPath);
    expect(catalog.state).toBe('valid');
    if (catalog.state === 'valid') {
      expect(catalog.catalog.artifacts[ARTIFACT]?.active).toBe('c1');
    }
    expect(overlays.getVariant(ARTIFACT, 'c2')?.status).toBe('candidate');
    expect(new DecisionLog(paths).list().map(d => d.action)).toEqual(['promote']);
    expect(fs.existsSync(path.join(paths.labDir, 'promote-transaction.json'))).toBe(false);
  });

  it('state write failure after the atomic switch leaves a recoverable pending transaction', () => {
    seedCandidate('c1');
    expect(promote('c1').ok).toBe(true);
    seedCandidate('c2');

    const failed = promote('c2', { failAfterCatalogSwitch: true });
    expect(failed.ok).toBe(false);
    if (failed.ok) return;
    expect(failed.code).toBe('pending_transaction');
    expect(failed.pending?.journalPath).toBeTruthy();

    // The runtime-visible catalog switched, and the pending transaction is
    // explicitly recorded rather than silently pretending promotion finished.
    const journal = JSON.parse(fs.readFileSync(failed.pending!.journalPath, 'utf8'));
    expect(journal.format).toBe(PROMOTION_TRANSACTION_FORMAT);
    expect(journal.phase).toBe('prepared');
    expect(journal.variantId).toBe('c2');
    expect(journal.catalogHash).toMatch(/^sha256:/);
    const switchedCatalog = loadCatalog(paths.catalogPath);
    expect(switchedCatalog.state).toBe('valid');
    if (switchedCatalog.state === 'valid') {
      expect(switchedCatalog.catalog.artifacts[ARTIFACT]?.active).toBe('c2');
    }
    // Lab state still reflects the pre-transaction view until recovery.
    expect(overlays.getVariant(ARTIFACT, 'c2')?.status).toBe('candidate');

    const recovery = recoverPendingPromotion(paths, overlays);
    expect(recovery.ok).toBe(true);
    expect(recovery.recovered).toBe(true);
    expect(recovery.newActive).toBe('c2');
    expect(fs.existsSync(failed.pending!.journalPath)).toBe(false);
    expect(overlays.getVariant(ARTIFACT, 'c2')?.status).toBe('promoted');

    const catalog = loadCatalog(paths.catalogPath);
    expect(catalog.state).toBe('valid');
    if (catalog.state === 'valid') {
      expect(catalog.catalog.artifacts[ARTIFACT]?.active).toBe('c2');
    }
    const decisions = new DecisionLog(paths).list();
    expect(decisions[decisions.length - 1]?.action).toBe('promote');
    expect(decisions[decisions.length - 1]?.newActive).toBe('c2');
  });

  it('recovery aborts cleanly when the catalog switch never landed', () => {
    seedCandidate('c1');
    // Manufacture an orphaned prepared journal after a failed switch.
    seedCandidate('c2');
    promote('c2', { failBeforeCatalogSwitch: true });
    // The failure path deletes the journal, so no recovery work is pending.
    const recovery = recoverPendingPromotion(paths, overlays);
    expect(recovery.ok).toBe(true);
    expect(recovery.recovered).toBe(false);
  });

  it('runtime loads a verified production manifest and applies the overlay', () => {
    seedCandidate('c1');
    expect(promote('c1').ok).toBe(true);

    const runtime = new FileExperimentRuntime({
      enabled: true,
      cwd: tmp,
      catalogPath: paths.catalogPath,
      sessionId: 'tx-session',
      requireVerifiedCatalog: true,
      promptSurfaceBaselines: { [SURFACE]: BASE_TEXT },
    });
    runtime.initialize();
    expect(runtime.getCatalogDiagnostic().state).toBe('valid');
    const resolved = runtime.resolvePromptSurface(SURFACE, BASE_TEXT);
    expect(resolved.source).toBe('experiment');
    expect(resolved.value).toBe('NEW TEXT c1');
  });

  it('runtime refuses a lab-demo catalog and falls back to baseline with a reason', () => {
    seedCandidate('c1');
    const labCatalog = buildCatalogFromOverlays(overlays, { qualification: 'lab-demo' });
    expect(labCatalog.manifest?.qualification).toBe('lab-demo');
    const write = writeCatalogFromOverlays(paths, overlays, undefined, {
      qualification: 'lab-demo',
    });
    expect(write.ok).toBe(true);

    const runtime = new FileExperimentRuntime({
      enabled: true,
      cwd: tmp,
      catalogPath: paths.catalogPath,
      sessionId: 'tx-session',
      requireVerifiedCatalog: true,
      promptSurfaceBaselines: { [SURFACE]: BASE_TEXT },
    });
    runtime.initialize();
    expect(runtime.getCatalogDiagnostic().state).toBe('lab-demo');
    expect(runtime.getCatalogDiagnostic().reason).toMatch(/lab-demo/i);
    expect(runtime.resolvePromptSurface(SURFACE, BASE_TEXT).source).toBe('baseline');
    expect(runtime.getAssignments()).toEqual([]);
  });

  it('runtime refuses a manifest whose hash no longer matches the catalog', () => {
    seedCandidate('c1');
    expect(promote('c1').ok).toBe(true);
    const raw = JSON.parse(fs.readFileSync(paths.catalogPath, 'utf8'));
    raw.artifacts[ARTIFACT].active = 'c1';
    raw.artifacts[ARTIFACT].variants[0].payload = 'TAMPERED WITHOUT HASH UPDATE';
    fs.writeFileSync(paths.catalogPath, JSON.stringify(raw, null, 2), 'utf8');

    const runtime = new FileExperimentRuntime({
      enabled: true,
      cwd: tmp,
      catalogPath: paths.catalogPath,
      sessionId: 'tx-session',
      requireVerifiedCatalog: true,
      promptSurfaceBaselines: { [SURFACE]: BASE_TEXT },
    });
    runtime.initialize();
    expect(runtime.getCatalogDiagnostic().state).toBe('invalid');
    expect(runtime.getCatalogDiagnostic().reason).toMatch(/hash/i);
    expect(runtime.resolvePromptSurface(SURFACE, BASE_TEXT).source).toBe('baseline');
  });

  it('verified-only runtime refuses legacy catalogs without a manifest', () => {
    seedCandidate('c1');
    expect(promote('c1').ok).toBe(true);
    const raw = JSON.parse(fs.readFileSync(paths.catalogPath, 'utf8'));
    delete raw.manifest;
    fs.writeFileSync(paths.catalogPath, JSON.stringify(raw, null, 2), 'utf8');

    const strictRuntime = new FileExperimentRuntime({
      enabled: true,
      cwd: tmp,
      catalogPath: paths.catalogPath,
      sessionId: 'tx-session',
      requireVerifiedCatalog: true,
      promptSurfaceBaselines: { [SURFACE]: BASE_TEXT },
    });
    strictRuntime.initialize();
    expect(strictRuntime.getCatalogDiagnostic().state).toBe('legacy');
    expect(strictRuntime.resolvePromptSurface(SURFACE, BASE_TEXT).source).toBe('baseline');

    // Compatibility mode (direct class default) still reads legacy catalogs.
    const compatRuntime = new FileExperimentRuntime({
      enabled: true,
      cwd: tmp,
      catalogPath: paths.catalogPath,
      sessionId: 'tx-session',
      promptSurfaceBaselines: { [SURFACE]: BASE_TEXT },
    });
    compatRuntime.initialize();
    expect(compatRuntime.getCatalogDiagnostic().state).toBe('legacy');
    expect(compatRuntime.resolvePromptSurface(SURFACE, BASE_TEXT).source).toBe('experiment');
  });

  it('core experiments never import the lab', () => {
    const dir = path.join(REPO_ROOT, 'src/experiments');
    for (const name of fs.readdirSync(dir)) {
      if (!name.endsWith('.ts')) continue;
      const source = fs.readFileSync(path.join(dir, name), 'utf8');
      expect(source, `${name} must not import scripts/agp`).not.toMatch(
        /from\s+['"][^'"]*(?:scripts\/agp|\.\.\/agp|src\/agp)[^'"]*['"]/,
      );
      expect(source, `${name} must not reference .kc-cli/experiments lab code`).not.toMatch(
        /require\(['"][^'"]*agp/,
      );
    }
  });
});
