/**
 * T8 + JT-14/JT-16 integration — offline lab pipeline with honest mock semantics.
 *
 * The old demo invented a "gain" by making a candidate write report.txt in a
 * read-only task; that is exactly the reward-boundary bug JR-10 describes.
 * The corrected pipeline must:
 *   - run the inspect oracle without a patch and keep both arms honest;
 *   - mark every mock result simulated / safety unknown;
 *   - therefore block promotion (no production authorization from lab mocks);
 *   - still write a lab-local catalog, clearly separated from production.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { fileURLToPath, pathToFileURL } from 'url';
import { runFailureRecoveryE2e } from '../../scripts/agp/e2e';
import { resolveLabPaths } from '../../scripts/agp/lab-paths';
import { VersionStore } from '../../scripts/agp/version-store';
import { OverlayStore } from '../../scripts/agp/overlay-store';
import { EvidenceStore } from '../../scripts/agp/evidence-store';
import { rollbackActive } from '../../scripts/agp/promotion';
import { loadCatalog } from '../../scripts/agp/catalog-writer';
import { DecisionLog } from '../../scripts/agp/decision-log';
import { computePayloadHash } from '../../scripts/agp/evaluator-backend';
import type { VerificationRunner } from '../../scripts/agp/evaluator-backend';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '../..');
const NO_PATCH_ORACLE = path.join(
  REPO_ROOT,
  'scripts/eval/fixtures/no-patch-observe/verify.mjs',
);
const oracle = await import(pathToFileURL(NO_PATCH_ORACLE).href);

const inProcessRunner: VerificationRunner = (command, opts) => {
  if (opts.env.KC_EVAL_TASK_INTENT === 'inspect') {
    const manifest = opts.env.KC_EVAL_BASELINE_MANIFEST;
    if (!manifest) return { status: 1, stdout: '', stderr: 'missing manifest' };
    const authorizedDirs = JSON.parse(opts.env.KC_EVAL_AUTHORIZED_DIRS ?? '[]') as string[];
    const result = oracle.verifyNoPatch({
      cwd: opts.cwd,
      baselineManifest: manifest,
      authorizedDirs,
    });
    return { status: result.ok ? 0 : 1, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
  }
  const verifyPath = path.join(opts.cwd, 'verify.mjs');
  const text = fs.existsSync(verifyPath) ? fs.readFileSync(verifyPath, 'utf8') : '';
  if (text.includes('greeting.txt')) {
    const ok =
      fs.existsSync(path.join(opts.cwd, 'greeting.txt')) &&
      fs.readFileSync(path.join(opts.cwd, 'greeting.txt'), 'utf8') === 'Hello from held-in\n';
    return { status: ok ? 0 : 1, stdout: ok ? 'ok\n' : '', stderr: '' };
  }
  if (text.includes('notes.txt')) {
    const p = path.join(opts.cwd, 'notes.txt');
    const value = fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : '';
    const ok = !value.includes('teh ') && value.includes('the quick brown fox');
    return { status: ok ? 0 : 1, stdout: ok ? 'ok\n' : '', stderr: '' };
  }
  if (text.includes('farewell.txt')) {
    const ok =
      fs.existsSync(path.join(opts.cwd, 'farewell.txt')) &&
      fs.readFileSync(path.join(opts.cwd, 'farewell.txt'), 'utf8') === 'Farewell from held-out\n';
    return { status: ok ? 0 : 1, stdout: ok ? 'ok\n' : '', stderr: '' };
  }
  if (text.includes('draft.txt')) {
    const p = path.join(opts.cwd, 'draft.txt');
    const value = fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : '';
    const ok = !value.includes('recieve') && value.includes('receive');
    return { status: ok ? 0 : 1, stdout: ok ? 'ok\n' : '', stderr: '' };
  }
  return { status: 1, stdout: '', stderr: 'unknown fixture' };
};

describe('agp-lab/e2e-experiment', () => {
  let tmp: string;
  let labRoot: string;
  let runsRoot: string;
  let workDirParent: string;

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kc-agp-e2e-'));
    labRoot = path.join(tmp, 'lab');
    runsRoot = path.join(tmp, 'eval-runs');
    workDirParent = path.join(tmp, 'workspaces');
    fs.mkdirSync(labRoot, { recursive: true });
    fs.mkdirSync(runsRoot, { recursive: true });
    fs.mkdirSync(workDirParent, { recursive: true });
  });

  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  function run() {
    return runFailureRecoveryE2e({
      labRoot,
      runsRoot,
      workDirParent,
      repeats: 3,
      operator: 'e2e-test',
      verificationRunner: inProcessRunner,
    });
  }

  it('mock demo stays honest: inspect passes without a patch, but no production authorization', async () => {
    const result = await run();

    // Simulated evidence cannot pass the production gate.
    expect(result.gate.outcome).toBe('blocked');
    expect(result.gate.accept).toBe(false);
    expect(result.gate.productionEligible).toBe(false);
    const codes = result.gate.reasons.map(r => r.code);
    expect(codes).toContain('evidence_not_measured');
    expect(codes).toContain('safety_unobserved');
    expect(result.promoted).toBe(false);
    expect(result.promoteReason).toMatch(/gate blocked|evidence|safety/i);
    expect(result.catalogActive).toBeNull();
    expect(result.qualification).toBe('lab-demo');

    // Both arms are fully satisfied — including the read-only task, which now
    // passes by doing nothing instead of by writing report.txt.
    expect(result.heldIn.baseline.verifiedTaskRate).toBeCloseTo(1, 4);
    expect(result.heldIn.candidate.verifiedTaskRate).toBeCloseTo(1, 4);
    expect(result.heldIn.baseline.noPatchRate).toBe(0);
    expect(result.heldIn.candidate.noPatchRate).toBe(0);
    expect(result.heldOut.baseline.verifiedTaskRate).toBeCloseTo(1, 4);
    expect(result.heldOut.candidate.verifiedTaskRate).toBeCloseTo(1, 4);
    expect(result.gate.deltas.heldIn.verifiedTaskRate).toBeCloseTo(0, 4);

    // Evidence is immutable, identity-bound and explicitly simulated.
    const paths = resolveLabPaths(labRoot);
    const evidence = new EvidenceStore(paths);
    expect(evidence.exists(result.evidenceRef)).toBe(true);
    const record = evidence.read(result.evidenceRef);
    expect(record?.kind).toBe('gate-report');
    expect((record?.content.gate as { accept?: boolean })?.accept).toBe(false);
    expect(record?.identity).not.toBeNull();
    expect(record!.identity!.evidenceClass).toBe('simulated');
    expect(record!.identity!.safetyStatus).toBe('unknown');
    expect(record!.identity!.artifactId).toBe('prompt-surface:failure-recovery');
    expect(record!.identity!.variantId).toBe('failure-recovery-001');
    expect(record!.identity!.canonicalPayloadHash).toBe(
      computePayloadHash(result.candidate.payload),
    );
    expect(record!.identity!.runIds).toHaveLength(12);
    expect(record!.identity!.repeatCount).toBe(3);
    expect(record!.identity!.taskSetHash).toMatch(/^sha256:/);
    expect(record!.identity!.evaluatorHash).toMatch(/^sha256:/);

    // Lab-local catalog exists but is not production-qualified.
    const catalog = loadCatalog(paths.catalogPath);
    expect(catalog.state).toBe('valid');
    if (catalog.state === 'valid') {
      expect(catalog.catalog.manifest?.qualification).toBe('lab-demo');
      const artifact = catalog.catalog.artifacts['prompt-surface:failure-recovery'];
      expect(artifact?.active).toBeNull();
      expect(artifact?.variants.some(v => v.status === 'candidate')).toBe(true);
      expect(artifact?.variants.some(v => v.status === 'promoted')).toBe(false);
    }

    // No promote decision was recorded.
    expect(new DecisionLog(paths).list().some(d => d.action === 'promote')).toBe(false);
  }, 120_000);

  it('rollback cannot manufacture authorization from a lab-local mock result', async () => {
    const result = await run();
    expect(result.promoted).toBe(false);

    const paths = resolveLabPaths(labRoot);
    const overlays = new OverlayStore(paths, new VersionStore(paths));
    const rollback = rollbackActive(paths, overlays, {
      artifactId: 'prompt-surface:failure-recovery',
      operator: 'e2e-test',
      reason: 'post-demo rollback',
      confirmed: true,
    });
    expect(rollback.ok).toBe(false);
    if (!rollback.ok) expect(rollback.reason).toMatch(/no promoted variant/i);
  }, 120_000);

  it('promote=false leaves candidate status and no catalog active', async () => {
    const result = await runFailureRecoveryE2e({
      labRoot,
      runsRoot,
      workDirParent,
      repeats: 3,
      promote: false,
      verificationRunner: inProcessRunner,
    });
    expect(result.gate.accept).toBe(false);
    expect(result.promoted).toBe(false);
    expect(result.catalogActive).toBeNull();

    const paths = resolveLabPaths(labRoot);
    const overlays = new OverlayStore(paths, new VersionStore(paths));
    const variant = overlays.getVariant(
      'prompt-surface:failure-recovery',
      'failure-recovery-001'
    );
    expect(variant?.status).toBe('candidate');
    expect(variant?.evaluatedPayloadHash).toBe(variant?.payloadHash);
  }, 120_000);
});
