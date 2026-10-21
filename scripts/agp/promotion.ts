/**
 * Evidence-bound promotion / rollback for the offline AGP lab (T7 + JT-15/JT-16).
 *
 * Promote is allowed only when:
 *  - the variant is a candidate and its payload was frozen after evaluation;
 *  - evidenceRef exists, reads back with a RECOMPUTED canonical hash, and
 *    carries a complete identity binding:
 *      artifactId / variantId / canonicalPayloadHash / baseHash / taskSetHash /
 *      evaluatorHash / backend+version / configHash / provider/model /
 *      runIds / repeat index / environment fingerprint / gate policy version;
 *  - identity matches the overlay payload + baseline, evidence is `measured`
 *    with observed safety, repeatCount >= 3 with distinct run ids;
 *  - the gate report is accept=true, and its identity fields match the record;
 *  - caller passed --yes (confirmation never skips any evidence check).
 *
 * State updates are a recoverable decision transaction:
 *   verify → prepare complete writes → journal(prepared) → atomic catalog
 *   switch → atomic overlay/state write → journal(committed) → decision log.
 * Any failure either leaves the previous catalog intact, or leaves a clearly
 * explainable pending transaction that `recoverPendingPromotion()` completes.
 *
 * Rollback only moves active to a previously verified, compatible variant;
 * otherwise it falls back to baseline (null).
 */

import * as fs from 'fs';
import * as path from 'path';
import {
  canonicalJson,
  computeBaseHashJson,
  readJsonSafe,
  writeJsonAtomic,
  type LabPaths,
} from './lab-paths.js';
import {
  EvidenceStore,
  validateEvidenceIdentity,
  type EvidenceRecord,
} from './evidence-store.js';
import {
  OverlayStore,
  applyStatusToState,
  computeOverlayPayloadHash,
  type OverlayProvenance,
  type OverlayVariant,
  type OverlaysFile,
} from './overlay-store.js';
import {
  buildCatalogFromState,
  loadCatalog,
  writeCatalogObject,
} from './catalog-writer.js';
import { DecisionLog, type DecisionAction } from './decision-log.js';
import { GATE_POLICY_VERSION } from '../eval/metrics.js';
import { MIN_REPEATS } from './acceptance-gate.js';
import type { EvidenceIdentity } from './evaluator-backend.js';

export const PROMOTION_TRANSACTION_FORMAT = 'kc.agp.promotion_transaction.v1';

export type PromotionQualification = 'production';

export interface PromotionTransactionJournal {
  format: typeof PROMOTION_TRANSACTION_FORMAT;
  transactionId: string;
  action: DecisionAction;
  phase: 'prepared' | 'committed';
  createdAt: number;
  artifactId: string;
  variantId: string;
  previousActive: string | null;
  newActive: string | null;
  operator: string;
  reason: string;
  evidenceRef: string | null;
  qualification: PromotionQualification;
  previousCatalogHash: string;
  catalogHash: string;
  overlaysHash: string;
  nextOverlays: OverlaysFile;
}

export interface PromotionFaults {
  /** Simulate a catalog/dir write failure before the atomic switch. */
  failBeforeCatalogSwitch?: boolean;
  /** Simulate an overlay/state write failure after the catalog switch. */
  failAfterCatalogSwitch?: boolean;
}

export type PromoteResult =
  | {
      ok: true;
      variant: OverlayVariant;
      evidenceRef: string;
      qualification: PromotionQualification;
    }
  | {
      ok: false;
      reason: string;
      code?: string;
      /** Present when the catalog switched but state persistence is pending. */
      pending?: { journalPath: string; transactionId: string };
    };

export type RollbackResult =
  | {
      ok: true;
      newActive: string | null;
      previousActive: string | null;
      skippedReason?: string;
    }
  | { ok: false; reason: string };

interface EvidenceCheckOk {
  ok: true;
  record: EvidenceRecord;
  identity: EvidenceIdentity;
  content: Record<string, unknown>;
}
interface EvidenceCheckFail {
  ok: false;
  reason: string;
  code: string;
}
type EvidenceCheck = EvidenceCheckOk | EvidenceCheckFail;

function transactionJournalPath(paths: LabPaths): string {
  return path.join(paths.labDir, 'promote-transaction.json');
}

function emptyCatalogContentHash(): string {
  return computeBaseHashJson({ format: 'kc.experiments.v1', artifacts: {} });
}

function readCatalogContentHash(paths: LabPaths): string | null {
  const loaded = loadCatalog(paths.catalogPath);
  if (loaded.state === 'corrupt') return null;
  if (loaded.state === 'missing') return emptyCatalogContentHash();
  return (
    loaded.catalog.manifest?.catalogHash ??
    computeBaseHashJson({ format: loaded.catalog.format, artifacts: loaded.catalog.artifacts })
  );
}

function jsonEqual(a: unknown, b: unknown): boolean {
  return canonicalJson(a) === canonicalJson(b);
}

/**
 * Re-verify evidence identity against the current overlay payload/baseline.
 * Every failure is deterministic and explains the concrete mismatch.
 */
function verifyEvidence(
  evidence: EvidenceStore,
  overlays: OverlayStore,
  artifactId: string,
  variantId: string,
  variant: OverlayVariant,
): EvidenceCheck {
  if (!variant.evidenceRef) {
    return { ok: false, code: 'missing_evidence', reason: 'variant has empty evidenceRef' };
  }
  if (!evidence.exists(variant.evidenceRef)) {
    return {
      ok: false,
      code: 'missing_evidence',
      reason: `evidence not found: ${variant.evidenceRef}`,
    };
  }
  const read = evidence.readWithReason(variant.evidenceRef);
  if (!read.ok) {
    return { ok: false, code: read.code, reason: read.reason };
  }
  const record = read.record;
  if (record.readOnly || record.identity === null) {
    return {
      ok: false,
      code: 'identity_free',
      reason: 'identity-free (legacy) evidence is read-only and not promotable',
    };
  }

  const identity = record.identity;
  const issues = validateEvidenceIdentity(identity, { requireBinding: true });
  if (issues.length > 0) {
    return {
      ok: false,
      code: 'identity_incomplete',
      reason: `evidence identity incomplete: ${issues.join('; ')}`,
    };
  }

  if (identity.artifactId !== artifactId || identity.variantId !== variantId) {
    return {
      ok: false,
      code: 'identity_target_mismatch',
      reason: `evidence targets ${identity.artifactId}/${identity.variantId}, not ${artifactId}/${variantId}`,
    };
  }

  const payloadHash = computeOverlayPayloadHash(variant.payload);
  if (variant.payloadHash && variant.payloadHash !== payloadHash) {
    return {
      ok: false,
      code: 'payload_hash_drift',
      reason: 'overlay payload does not match its stored payload hash',
    };
  }
  if (variant.evaluatedPayloadHash !== payloadHash) {
    return {
      ok: false,
      code: 'payload_not_frozen',
      reason: 'candidate payload was not frozen after evaluation; re-evaluate before promotion',
    };
  }
  if (identity.canonicalPayloadHash !== payloadHash) {
    return {
      ok: false,
      code: 'payload_mismatch',
      reason: `payload hash mismatch: evidence=${identity.canonicalPayloadHash} overlay=${payloadHash}`,
    };
  }

  const baseline = overlays.getBaseline(artifactId);
  if (!baseline) {
    return { ok: false, code: 'baseline_missing', reason: `no baseline for ${artifactId}` };
  }
  if (identity.baseHash !== baseline.baseHash) {
    return {
      ok: false,
      code: 'base_hash_mismatch',
      reason: `base hash mismatch: evidence=${identity.baseHash} overlay=${baseline.baseHash}`,
    };
  }

  if (identity.gatePolicyVersion !== GATE_POLICY_VERSION) {
    return {
      ok: false,
      code: 'gate_policy_mismatch',
      reason: `gate policy mismatch: evidence=${identity.gatePolicyVersion} current=${GATE_POLICY_VERSION}`,
    };
  }
  if (identity.evidenceClass !== 'measured') {
    return {
      ok: false,
      code: 'evidence_not_measured',
      reason: `${identity.evidenceClass} evidence is not production-eligible (mock/partial/unknown)`,
    };
  }
  if (identity.safetyStatus !== 'observed') {
    return {
      ok: false,
      code: 'safety_unobserved',
      reason: 'safety posture was not observed; cannot promote',
    };
  }
  if (!identity.provider || !identity.model) {
    return {
      ok: false,
      code: 'model_identity_missing',
      reason: 'measured evidence must identify the provider and model configuration',
    };
  }

  if (new Set(identity.runIds).size !== identity.runIds.length) {
    return {
      ok: false,
      code: 'duplicate_run_ids',
      reason: 'evidence runIds contain duplicates; repeats cannot be forged',
    };
  }
  if (identity.repeatCount < MIN_REPEATS) {
    return {
      ok: false,
      code: 'insufficient_repeats',
      reason: `repeatCount=${identity.repeatCount} < ${MIN_REPEATS}`,
    };
  }
  if (identity.runIds.length < identity.repeatCount) {
    return {
      ok: false,
      code: 'insufficient_run_ids',
      reason: `only ${identity.runIds.length} run id(s) for repeatCount=${identity.repeatCount}`,
    };
  }

  const content = record.content;
  const gate = content.gate as { accept?: boolean; outcome?: string } | undefined;
  if (!gate || typeof gate.accept !== 'boolean') {
    return {
      ok: false,
      code: 'not_gate_report',
      reason: 'evidence is not a gate-report (missing gate.accept)',
    };
  }
  if (!gate.accept || (gate.outcome !== undefined && gate.outcome !== 'accept')) {
    return {
      ok: false,
      code: 'gate_rejected',
      reason: `gate rejected candidate (outcome=${gate.outcome ?? 'reject'})`,
    };
  }

  // Independent re-check: the report's identity fields must equal the record
  // identity that was recomputed from the bytes.
  const contentRunIds = content.runIds;
  if (!Array.isArray(contentRunIds) || !jsonEqual([...contentRunIds].sort(), [...identity.runIds].sort())) {
    return {
      ok: false,
      code: 'run_id_mismatch',
      reason: 'gate report runIds do not match evidence identity runIds',
    };
  }
  if (
    content.taskSetHash !== identity.taskSetHash ||
    content.evaluatorHash !== identity.evaluatorHash ||
    content.gatePolicyVersion !== identity.gatePolicyVersion
  ) {
    return {
      ok: false,
      code: 'identity_mismatch',
      reason: 'gate report taskSet/evaluator/policy fields do not match evidence identity',
    };
  }
  if (!content.identity || !jsonEqual(content.identity, identity)) {
    return {
      ok: false,
      code: 'identity_mismatch',
      reason: 'gate report identity does not match recomputed evidence identity',
    };
  }

  return { ok: true, record, identity, content };
}

interface CommitParams {
  action: DecisionAction;
  artifactId: string;
  variantId: string;
  previousActive: string | null;
  newActive: string | null;
  operator: string;
  reason: string;
  evidenceRef: string | null;
  qualification: PromotionQualification;
  nextOverlays: OverlaysFile;
  faults?: PromotionFaults;
}

type CommitResult =
  | { ok: true }
  | {
      ok: false;
      reason: string;
      code: 'catalog_write_failed' | 'pending_transaction' | 'catalog_corrupt';
      pending?: { journalPath: string; transactionId: string };
    };

/**
 * Prepare both writes completely, switch the runtime-visible catalog
 * atomically, then persist lab state and record completion.
 */
function commitStateTransaction(
  paths: LabPaths,
  overlays: OverlayStore,
  params: CommitParams,
): CommitResult {
  const previous = loadCatalog(paths.catalogPath);
  if (previous.state === 'corrupt') {
    return {
      ok: false,
      code: 'catalog_corrupt',
      reason: `refusing to promote over corrupt catalog: ${previous.message}`,
    };
  }
  const previousCatalogHash =
    previous.state === 'missing'
      ? emptyCatalogContentHash()
      : previous.catalog.manifest?.catalogHash ??
        computeBaseHashJson({
          format: previous.catalog.format,
          artifacts: previous.catalog.artifacts,
        });

  const nextCatalog = buildCatalogFromState(params.nextOverlays, {
    qualification: params.qualification,
    gatePolicyVersion: GATE_POLICY_VERSION,
  });
  const transactionId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  const journalPath = transactionJournalPath(paths);
  const journal: PromotionTransactionJournal = {
    format: PROMOTION_TRANSACTION_FORMAT,
    transactionId,
    action: params.action,
    phase: 'prepared',
    createdAt: Date.now(),
    artifactId: params.artifactId,
    variantId: params.variantId,
    previousActive: params.previousActive,
    newActive: params.newActive,
    operator: params.operator,
    reason: params.reason,
    evidenceRef: params.evidenceRef,
    qualification: params.qualification,
    previousCatalogHash,
    catalogHash: nextCatalog.manifest?.catalogHash ?? computeBaseHashJson(nextCatalog),
    overlaysHash: computeBaseHashJson(params.nextOverlays),
    nextOverlays: params.nextOverlays,
  };

  try {
    writeJsonAtomic(journalPath, journal);
  } catch (err) {
    return {
      ok: false,
      code: 'catalog_write_failed',
      reason: `cannot write transaction journal: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  let switched = false;
  try {
    if (params.faults?.failBeforeCatalogSwitch) {
      throw new Error('simulated catalog write failure');
    }
    const catalogWrite = writeCatalogObject(paths, nextCatalog);
    if (!catalogWrite.ok) throw new Error(catalogWrite.message);
    switched = true;

    if (params.faults?.failAfterCatalogSwitch) {
      throw new Error('simulated overlay state write failure');
    }
    writeJsonAtomic(paths.overlaysPath, params.nextOverlays);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (!switched) {
      try {
        if (fs.existsSync(journalPath)) fs.unlinkSync(journalPath);
      } catch {
        /* best-effort cleanup */
      }
      return {
        ok: false,
        code: 'catalog_write_failed',
        reason: `catalog write failed; previous catalog preserved: ${message}`,
      };
    }
    return {
      ok: false,
      code: 'pending_transaction',
      reason:
        `catalog switched but overlay state write failed (${message}); ` +
        `transaction ${transactionId} is pending recovery at ${journalPath}`,
      pending: { journalPath, transactionId },
    };
  }

  // The runtime-visible catalog and lab state agree at this point.
  overlays.replaceState(params.nextOverlays, false);
  try {
    writeJsonAtomic(journalPath, { ...journal, phase: 'committed' });
  } catch {
    /* completion marker is best-effort; state is already consistent */
  }

  const log = new DecisionLog(paths);
  log.append({
    action: params.action,
    artifactId: params.artifactId,
    variantId: params.variantId,
    previousActive: params.previousActive,
    newActive: params.newActive,
    evidenceRef: params.evidenceRef,
    operator: params.operator,
    reason: params.reason,
    timestamp: Date.now(),
  });

  try {
    if (fs.existsSync(journalPath)) fs.unlinkSync(journalPath);
  } catch {
    /* a committed journal is harmless and recoverable */
  }
  return { ok: true };
}

export interface PromoteOptions {
  artifactId: string;
  variantId: string;
  operator: string;
  reason: string;
  /** Must be true — CLI requires --yes. Confirmation never skips checks. */
  confirmed: boolean;
  /** Test-only fault injection for the recoverable transaction. */
  faults?: PromotionFaults;
}

export function promoteVariant(
  paths: LabPaths,
  overlays: OverlayStore,
  evidence: EvidenceStore,
  options: PromoteOptions,
): PromoteResult {
  if (!options.confirmed) {
    return { ok: false, reason: 'promote requires explicit confirmation (--yes)' };
  }

  const variant = overlays.getVariant(options.artifactId, options.variantId);
  if (!variant) {
    return { ok: false, reason: `unknown variant ${options.artifactId}/${options.variantId}` };
  }
  if (variant.status !== 'candidate') {
    return {
      ok: false,
      reason: `variant status is ${variant.status}; only candidates can be promoted`,
    };
  }

  const check = verifyEvidence(evidence, overlays, options.artifactId, options.variantId, variant);
  if (!check.ok) {
    return { ok: false, reason: check.reason, code: check.code };
  }

  const promoted = variantsByRecency(overlays, options.artifactId).filter(
    v => v.status === 'promoted',
  );
  const previousActive = promoted.length > 0 ? promoted[promoted.length - 1]!.variantId : null;

  const preview = overlays.previewStatus(options.artifactId, options.variantId, 'promoted', {
    promotedBy: options.operator,
    promotedAt: Date.now(),
    reason: options.reason,
  } satisfies OverlayProvenance);
  if (!preview.ok) return { ok: false, reason: preview.reason };

  const commit = commitStateTransaction(paths, overlays, {
    action: 'promote',
    artifactId: options.artifactId,
    variantId: options.variantId,
    previousActive,
    newActive: options.variantId,
    operator: options.operator,
    reason: options.reason,
    evidenceRef: variant.evidenceRef,
    qualification: 'production',
    nextOverlays: preview.next,
    faults: options.faults,
  });
  if (!commit.ok) {
    return {
      ok: false,
      reason: commit.reason,
      code: commit.code,
      ...(commit.pending ? { pending: commit.pending } : {}),
    };
  }

  return {
    ok: true,
    variant: preview.variant,
    evidenceRef: variant.evidenceRef,
    qualification: 'production',
  };
}

function variantsByRecency(overlays: OverlayStore, artifactId: string): OverlayVariant[] {
  return overlays.listVariants(artifactId);
}

export interface RecoverResult {
  ok: boolean;
  recovered: boolean;
  aborted?: boolean;
  action?: DecisionAction;
  newActive?: string | null;
  reason?: string;
}

/**
 * Complete (or abort) a pending promotion transaction. Safe to call when no
 * transaction exists.
 */
export function recoverPendingPromotion(
  paths: LabPaths,
  overlays?: OverlayStore,
): RecoverResult {
  const journalPath = transactionJournalPath(paths);
  const result = readJsonSafe<PromotionTransactionJournal>(journalPath);
  if (!result.ok) {
    if (result.reason === 'missing') return { ok: true, recovered: false };
    return { ok: false, recovered: false, reason: `transaction journal unreadable: ${result.message}` };
  }
  const journal = result.value;
  if (!journal || journal.format !== PROMOTION_TRANSACTION_FORMAT) {
    return { ok: false, recovered: false, reason: 'transaction journal format invalid' };
  }
  if (journal.phase === 'committed') {
    try {
      fs.unlinkSync(journalPath);
    } catch {
      /* best-effort */
    }
    return { ok: true, recovered: false };
  }
  if (computeBaseHashJson(journal.nextOverlays) !== journal.overlaysHash) {
    return { ok: false, recovered: false, reason: 'transaction journal payload hash mismatch' };
  }

  const actualCatalogHash = readCatalogContentHash(paths);
  if (actualCatalogHash === null) {
    return { ok: false, recovered: false, reason: 'catalog is corrupt; refusing recovery' };
  }

  if (actualCatalogHash !== journal.catalogHash) {
    if (actualCatalogHash === journal.previousCatalogHash) {
      try {
        fs.unlinkSync(journalPath);
      } catch {
        /* best-effort */
      }
      return {
        ok: true,
        recovered: false,
        aborted: true,
        reason: 'catalog switch never landed; transaction aborted and previous catalog kept',
      };
    }
    return {
      ok: false,
      recovered: false,
      reason: 'catalog diverged from the pending transaction; manual inspection required',
    };
  }

  writeJsonAtomic(paths.overlaysPath, journal.nextOverlays);
  overlays?.replaceState(journal.nextOverlays, false);

  try {
    writeJsonAtomic(journalPath, { ...journal, phase: 'committed' });
  } catch {
    /* best-effort */
  }

  new DecisionLog(paths).append({
    action: journal.action,
    artifactId: journal.artifactId,
    variantId: journal.variantId,
    previousActive: journal.previousActive,
    newActive: journal.newActive,
    evidenceRef: journal.evidenceRef,
    operator: journal.operator,
    reason: `${journal.reason} (recovered pending transaction ${journal.transactionId})`,
    timestamp: Date.now(),
  });

  try {
    fs.unlinkSync(journalPath);
  } catch {
    /* best-effort */
  }
  return {
    ok: true,
    recovered: true,
    action: journal.action,
    newActive: journal.newActive,
  };
}

/**
 * Roll active back to the previous VERIFIED compatible promoted variant (or
 * baseline). Unverified/incompatible variants are retired, never activated.
 */
export function rollbackActive(
  paths: LabPaths,
  overlays: OverlayStore,
  options: { artifactId: string; operator: string; reason: string; confirmed: boolean },
): RollbackResult {
  if (!options.confirmed) {
    return { ok: false, reason: 'rollback requires explicit confirmation (--yes)' };
  }

  const promoted = variantsByRecency(overlays, options.artifactId).filter(
    v => v.status === 'promoted',
  );
  if (promoted.length === 0) {
    return { ok: false, reason: `no promoted variant on ${options.artifactId}` };
  }

  const current = promoted[promoted.length - 1]!;
  const evidence = new EvidenceStore(paths);
  let target: OverlayVariant | null = null;
  let skippedReason: string | undefined;
  for (let i = promoted.length - 2; i >= 0; i--) {
    const candidate = promoted[i]!;
    const check = verifyEvidence(evidence, overlays, options.artifactId, candidate.variantId, candidate);
    if (check.ok) {
      target = candidate;
      break;
    }
    skippedReason = `skipped ${candidate.variantId}: ${check.reason}`;
  }

  const next = overlays.snapshot();
  for (const variant of promoted) {
    if (target && variant.variantId === target.variantId) continue;
    const retired = applyStatusToState(next, options.artifactId, variant.variantId, 'retired', {
      reason: options.reason || 'rollback',
      promotedBy: options.operator,
    });
    if (!retired.ok) return { ok: false, reason: retired.reason };
  }

  const commit = commitStateTransaction(paths, overlays, {
    action: 'rollback',
    artifactId: options.artifactId,
    variantId: current.variantId,
    previousActive: current.variantId,
    newActive: target ? target.variantId : null,
    operator: options.operator,
    reason: options.reason || 'rollback',
    evidenceRef: current.evidenceRef,
    qualification: 'production',
    nextOverlays: next,
  });
  if (!commit.ok) return { ok: false, reason: commit.reason };

  return {
    ok: true,
    newActive: target ? target.variantId : null,
    previousActive: current.variantId,
    ...(skippedReason ? { skippedReason } : {}),
  };
}

/** True when a lock file can be created (simple exclusive create). */
export function tryAcquirePromoteLock(paths: LabPaths): { ok: boolean; lockPath: string } {
  const lockPath = `${paths.catalogPath}.lock`;
  try {
    const fd = fs.openSync(lockPath, 'wx');
    fs.writeSync(fd, String(process.pid));
    fs.closeSync(fd);
    return { ok: true, lockPath };
  } catch {
    return { ok: false, lockPath };
  }
}

export function releasePromoteLock(lockPath: string): void {
  try {
    fs.unlinkSync(lockPath);
  } catch {
    /* best-effort */
  }
}
