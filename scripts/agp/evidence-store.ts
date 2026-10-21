/**
 * Immutable evidence store — JSON files keyed by a recomputed content hash.
 *
 * Offline lab only. Evidence is write-once: a given hash always maps to the
 * same bytes. No raw tool dumps, no secrets; stdout-like fields are truncated
 * to ≤4KB.
 *
 * JT-15 / Spec §5.11 identity rules:
 * - New evidence records carry a full EvidenceIdentity (artifact/variant,
 *   canonical payload hash, base hash, task-set hash incl. prompt/fixture/
 *   oracle, evaluator hash, backend/version, config hash, provider/model,
 *   run ids, repeat index, environment fingerprint, gate policy version).
 * - `read()` RECOMPUTES the canonical hash from the stored bytes; a
 *   self-reported `evidenceHash` or file name is never trusted.
 * - Old identity-free records remain readable but are marked `readOnly` and
 *   can never be promoted.
 * - Canonicalization excludes only `createdAt`/`evidenceHash` metadata; all
 *   identity and content fields are hashed and therefore write-once.
 * - Hashes are consistency checks, NOT signatures: a local admin who can
 *   rewrite every file is outside this threat model (Spec §5.11.8).
 *
 * Layout: <labRoot>/evidence/<evidenceHash-without-prefix>.json
 */

import * as fs from 'fs';
import * as path from 'path';
import {
  EVIDENCE_FORMAT,
  MAX_STDOUT_CHARS,
  canonicalJson,
  computeBaseHash,
  readJsonSafe,
  writeJsonAtomic,
  type LabPaths,
} from './lab-paths.js';
import type { EvidenceIdentity } from './evaluator-backend.js';
import { GATE_POLICY_VERSION, type EvidenceClass } from '../eval/metrics.js';

export const EVIDENCE_FORMAT_V2 = 'kc.agp.evidence.v2';

/**
 * Explicit canonicalization contract (documented so hashes are reproducible
 * across writers/readers).
 */
export const EVIDENCE_CANONICALIZATION = {
  version: 'kc.agp.evidence.canonicalization.v1',
  formatV1: EVIDENCE_FORMAT,
  formatV2: EVIDENCE_FORMAT_V2,
  hashedFields: ['format', 'kind', 'identity', 'content'],
  excludedFields: ['createdAt', 'evidenceHash', 'readOnly'],
  timestampPolicy:
    'createdAt is write metadata and is excluded from the identity hash; any timestamp placed inside identity or content is immutable and hashed.',
  orderingPolicy: 'canonical JSON: object keys sorted recursively, arrays keep order.',
  guarantee:
    'content-addressed consistency only; not a signature, and not resistant to a local administrator who can rewrite all files.',
} as const;

export interface EvidenceRecord {
  format: string;
  evidenceHash: string;
  kind: string;
  createdAt: number;
  /** v2 identity; null for legacy identity-free evidence. */
  identity: EvidenceIdentity | null;
  content: Record<string, unknown>;
  /** True for pre-JT-15 identity-free evidence (never promotable). */
  readOnly: boolean;
}

export interface WriteEvidenceInput {
  kind: string;
  content: Record<string, unknown>;
  /** Required for promotable evidence; omitted → legacy read-only record. */
  identity?: EvidenceIdentity;
  createdAt?: number;
}

export interface WriteEvidenceResult {
  evidenceHash: string;
  /** true when a new file was created; false when the immutable file already existed. */
  created: boolean;
  path: string;
  readOnly: boolean;
}

export type EvidenceReadResult =
  | { ok: true; record: EvidenceRecord }
  | { ok: false; reason: string; code: 'missing' | 'corrupt' | 'hash_mismatch' | 'identity_invalid' | 'legacy' };

const SECRET_KEY_PATTERN = /(api[_-]?key|secret|password|passwd|token|credential|authorization)/i;
const STDOUT_KEY_PATTERN = /^(stdout|stderr|output|rawOutput|raw_output|toolOutput|combinedOutput)$/i;

/** Truncate to ≤ MAX_STDOUT_CHARS, marking the cut. */
export function truncateStdout(text: string): string {
  if (text.length <= MAX_STDOUT_CHARS) return text;
  return text.slice(0, MAX_STDOUT_CHARS) + '\n…[truncated]';
}

/**
 * Deep-sanitize evidence content:
 * - secret-looking keys → '[redacted]'
 * - stdout-like keys and any over-long string → truncated to ≤4KB
 */
export function sanitizeEvidenceContent(value: unknown, keyHint?: string): unknown {
  if (typeof value === 'string') {
    if (keyHint && SECRET_KEY_PATTERN.test(keyHint)) return '[redacted]';
    if ((keyHint && STDOUT_KEY_PATTERN.test(keyHint)) || value.length > MAX_STDOUT_CHARS) {
      return truncateStdout(value);
    }
    return value;
  }
  if (Array.isArray(value)) {
    return value.map(item => sanitizeEvidenceContent(item, keyHint));
  }
  if (value && typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(obj)) {
      out[k] = sanitizeEvidenceContent(v, k);
    }
    return out;
  }
  return value;
}

export interface ValidateIdentityOptions {
  /** Promotion requires artifact/variant/payload/base binding. */
  requireBinding?: boolean;
}

/** Structural validation for an EvidenceIdentity. */
export function validateEvidenceIdentity(
  identity: unknown,
  options: ValidateIdentityOptions = {},
): string[] {
  if (!identity || typeof identity !== 'object') return ['identity missing'];
  const value = identity as Record<string, unknown>;
  const issues: string[] = [];
  const requireString = (field: string): void => {
    if (typeof value[field] !== 'string' || (value[field] as string).length === 0) {
      issues.push(`${field} missing`);
    }
  };
  for (const field of [
    'taskSetHash',
    'evaluatorHash',
    'backend',
    'backendVersion',
    'configHash',
    'environmentFingerprint',
    'gatePolicyVersion',
  ]) {
    requireString(field);
  }
  if (options.requireBinding) {
    for (const field of ['artifactId', 'variantId', 'canonicalPayloadHash', 'baseHash']) {
      requireString(field);
    }
  } else {
    for (const field of ['artifactId', 'variantId', 'canonicalPayloadHash', 'baseHash']) {
      const v = value[field];
      if (v !== null && (typeof v !== 'string' || v.length === 0)) {
        issues.push(`${field} invalid`);
      }
    }
  }
  if (!Array.isArray(value.runIds) || value.runIds.length === 0) {
    issues.push('runIds missing');
  } else {
    const runIds = value.runIds as unknown[];
    if (!runIds.every(id => typeof id === 'string' && id.length > 0)) {
      issues.push('runIds invalid');
    } else if (new Set(runIds).size !== runIds.length) {
      issues.push('runIds contains duplicates');
    }
  }
  if (
    typeof value.repeatIndex !== 'number' ||
    !Number.isInteger(value.repeatIndex) ||
    (value.repeatIndex as number) < -1
  ) {
    issues.push('repeatIndex invalid');
  }
  if (
    typeof value.repeatCount !== 'number' ||
    !Number.isInteger(value.repeatCount) ||
    (value.repeatCount as number) < 1
  ) {
    issues.push('repeatCount invalid');
  }
  const classes: EvidenceClass[] = ['measured', 'simulated', 'partial', 'unknown'];
  if (!classes.includes(value.evidenceClass as EvidenceClass)) {
    issues.push('evidenceClass invalid');
  }
  if (value.safetyStatus !== 'observed' && value.safetyStatus !== 'unknown') {
    issues.push('safetyStatus invalid');
  }
  if (value.provider !== null && typeof value.provider !== 'string') {
    issues.push('provider invalid');
  }
  if (value.model !== null && typeof value.model !== 'string') {
    issues.push('model invalid');
  }
  return issues;
}

function hashToFileName(evidenceHash: string): string {
  const bare = evidenceHash.replace(/^sha256:/, '');
  return bare.replace(/[^A-Za-z0-9._-]/g, '_') + '.json';
}

/** Canonical v2 hash: excludes only write metadata (createdAt/evidenceHash). */
export function computeEvidenceHash(
  kind: string,
  identity: EvidenceIdentity,
  content: Record<string, unknown>,
): string {
  return computeBaseHash(
    canonicalJson({ format: EVIDENCE_FORMAT_V2, kind, identity, content }),
  );
}

/** Canonical legacy (identity-free) hash — read-only compatibility. */
export function computeLegacyEvidenceHash(
  kind: string,
  content: Record<string, unknown>,
): string {
  return computeBaseHash(canonicalJson({ format: EVIDENCE_FORMAT, kind, content }));
}

export class EvidenceStore {
  private readonly evidenceDir: string;

  constructor(paths: LabPaths) {
    this.evidenceDir = paths.evidenceDir;
  }

  pathFor(evidenceHash: string): string {
    return path.join(this.evidenceDir, hashToFileName(evidenceHash));
  }

  /**
   * Write immutable evidence. Content is sanitized first; identity is hashed
   * verbatim. Re-writing the same content is a no-op (created=false).
   * Existing bytes are never overwritten.
   */
  write(input: WriteEvidenceInput): WriteEvidenceResult {
    const content = sanitizeEvidenceContent(input.content) as Record<string, unknown>;
    const createdAt = input.createdAt ?? Date.now();

    if (input.identity) {
      const issues = validateEvidenceIdentity(input.identity);
      if (issues.length > 0) {
        throw new Error(`evidence identity invalid: ${issues.join('; ')}`);
      }
      const identity = input.identity;
      const evidenceHash = computeEvidenceHash(input.kind, identity, content);
      const filePath = this.pathFor(evidenceHash);
      const full: EvidenceRecord = {
        format: EVIDENCE_FORMAT_V2,
        evidenceHash,
        kind: input.kind,
        createdAt,
        identity,
        content,
        readOnly: false,
      };

      if (fs.existsSync(filePath)) {
        const existing = readJsonSafe<EvidenceRecord>(filePath);
        const existingIdentity = existing.ok ? existing.value.identity : null;
        const recomputed =
          existing.ok && existingIdentity && validateEvidenceIdentity(existingIdentity).length === 0
            ? computeEvidenceHash(
                existing.value.kind,
                existingIdentity as EvidenceIdentity,
                (existing.value.content ?? {}) as Record<string, unknown>,
              )
            : null;
        if (
          existing.ok &&
          existing.value.evidenceHash === evidenceHash &&
          recomputed === evidenceHash
        ) {
          return { evidenceHash, created: false, path: filePath, readOnly: false };
        }
        throw new Error(
          `evidence store: immutable file ${filePath} exists but does not match hash ${evidenceHash}`,
        );
      }
      writeJsonAtomic(filePath, full);
      return { evidenceHash, created: true, path: filePath, readOnly: false };
    }

    // Legacy identity-free record: readable, explicitly read-only, never
    // promotable (JT-15).
    const evidenceHash = computeLegacyEvidenceHash(input.kind, content);
    const filePath = this.pathFor(evidenceHash);
    const full: EvidenceRecord = {
      format: EVIDENCE_FORMAT,
      evidenceHash,
      kind: input.kind,
      createdAt,
      identity: null,
      content,
      readOnly: true,
    };
    if (fs.existsSync(filePath)) {
      const existing = readJsonSafe<EvidenceRecord>(filePath);
      const recomputed = existing.ok
        ? computeLegacyEvidenceHash(
            existing.value.kind,
            (existing.value.content ?? {}) as Record<string, unknown>,
          )
        : null;
      if (
        existing.ok &&
        existing.value.evidenceHash === evidenceHash &&
        recomputed === evidenceHash
      ) {
        return { evidenceHash, created: false, path: filePath, readOnly: true };
      }
      throw new Error(
        `evidence store: immutable file ${filePath} exists but does not match hash ${evidenceHash}`,
      );
    }
    writeJsonAtomic(filePath, full);
    return { evidenceHash, created: true, path: filePath, readOnly: true };
  }

  /**
   * Read + VERIFY evidence. The stored `evidenceHash` label is never trusted:
   * the canonical hash is recomputed from the bytes. Tampered records, hash
   * mismatches and malformed identities are rejected.
   */
  readWithReason(evidenceHash: string): EvidenceReadResult {
    const filePath = this.pathFor(evidenceHash);
    if (!fs.existsSync(filePath)) {
      return { ok: false, code: 'missing', reason: `evidence not found: ${evidenceHash}` };
    }
    const result = readJsonSafe<EvidenceRecord>(filePath);
    if (!result.ok) {
      return { ok: false, code: 'corrupt', reason: `evidence unreadable: ${evidenceHash}` };
    }
    const value = result.value;
    if (!value || typeof value !== 'object' || typeof value.kind !== 'string') {
      return { ok: false, code: 'corrupt', reason: `evidence shape invalid: ${evidenceHash}` };
    }
    const content = (value.content ?? {}) as Record<string, unknown>;

    if (value.format === EVIDENCE_FORMAT_V2) {
      const issues = validateEvidenceIdentity(value.identity);
      if (issues.length > 0) {
        return {
          ok: false,
          code: 'identity_invalid',
          reason: `evidence identity invalid: ${issues.join('; ')}`,
        };
      }
      const identity = value.identity as EvidenceIdentity;
      const recomputed = computeEvidenceHash(value.kind, identity, content);
      if (recomputed !== evidenceHash || recomputed !== value.evidenceHash) {
        return {
          ok: false,
          code: 'hash_mismatch',
          reason: `evidence hash mismatch: requested ${evidenceHash}, stored ${String(
            value.evidenceHash,
          )}, recomputed ${recomputed}`,
        };
      }
      return {
        ok: true,
        record: {
          format: EVIDENCE_FORMAT_V2,
          evidenceHash: recomputed,
          kind: value.kind,
          createdAt: typeof value.createdAt === 'number' ? value.createdAt : 0,
          identity,
          content,
          readOnly: false,
        },
      };
    }

    if (value.format === EVIDENCE_FORMAT) {
      const recomputed = computeLegacyEvidenceHash(value.kind, content);
      if (recomputed !== evidenceHash || recomputed !== value.evidenceHash) {
        return {
          ok: false,
          code: 'hash_mismatch',
          reason: `legacy evidence hash mismatch: recomputed ${recomputed}`,
        };
      }
      return {
        ok: true,
        record: {
          format: EVIDENCE_FORMAT,
          evidenceHash: recomputed,
          kind: value.kind,
          createdAt: typeof value.createdAt === 'number' ? value.createdAt : 0,
          identity: null,
          content,
          readOnly: true,
        },
      };
    }

    return {
      ok: false,
      code: 'corrupt',
      reason: `unknown evidence format: ${String(value.format)}`,
    };
  }

  read(evidenceHash: string): EvidenceRecord | null {
    const result = this.readWithReason(evidenceHash);
    return result.ok ? result.record : null;
  }

  exists(evidenceHash: string): boolean {
    return fs.existsSync(this.pathFor(evidenceHash));
  }

  /** All evidence hashes present on disk (sorted). */
  list(): string[] {
    if (!fs.existsSync(this.evidenceDir)) return [];
    const hashes: string[] = [];
    for (const name of fs.readdirSync(this.evidenceDir)) {
      if (!name.endsWith('.json')) continue;
      const bare = name.slice(0, -'.json'.length);
      hashes.push(`sha256:${bare}`);
    }
    return hashes.sort();
  }
}

export function createEvidenceStore(paths: LabPaths): EvidenceStore {
  return new EvidenceStore(paths);
}

/** Convenience for gate-report writers: pin the current gate policy version. */
export const CURRENT_GATE_POLICY_VERSION = GATE_POLICY_VERSION;
