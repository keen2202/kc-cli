// Read-only catalog parser for .kc-cli/experiments/catalog.json (kc.experiments.v1).
// Parse failures return an empty catalog — never throw into the main loop.

import { createHash } from 'crypto';
import { z } from 'zod';
import { logger } from '../services/logger.js';

export const CATALOG_FORMAT = 'kc.experiments.v1';
/** Verification manifest embedded in catalogs written after JT-16. */
export const CATALOG_MANIFEST_FORMAT = 'kc.agp.catalog_manifest.v1';
export type CatalogQualification = 'production' | 'lab-demo';

const catalogManifestSchema = z.object({
  format: z.literal(CATALOG_MANIFEST_FORMAT),
  /** Only a fully verified manifest may enable experiments. */
  verified: z.literal(true),
  /**
   * `lab-demo` catalogs come from mock/simulated lab runs and must never
   * confer production authorization; the runtime falls back to baseline.
   */
  qualification: z.enum(['production', 'lab-demo']),
  /** SHA-256 over `{format, artifacts}` (stable across updatedAt/manifest). */
  catalogHash: z.string().min(1),
  evidenceRefs: z.array(z.string()).default([]),
  gatePolicyVersion: z.string().min(1),
  createdAt: z.number(),
});

const variantSchema = z.object({
  variantId: z.string().min(1),
  parentVariantId: z.string().nullable().optional(),
  status: z.enum(['candidate', 'promoted', 'retired', 'rejected']),
  payload: z.union([z.string(), z.record(z.unknown())]),
  evidenceRef: z.string().min(1),
  provenance: z
    .object({
      source: z.string().optional(),
      labRunId: z.string().optional(),
      promotedBy: z.string().optional(),
      promotedAt: z.number().optional(),
      reason: z.string().optional(),
    })
    .optional(),
});

const rolloutSchema = z
  .object({
    mode: z.literal('canary'),
    /** 0–50. 0 means full baseline for every session. */
    percent: z.number().int().min(0).max(50),
  })
  .optional();

const artifactSchema = z.object({
  kind: z.enum(['prompt-surface', 'runtime-policy']),
  baseHash: z.string().min(1),
  active: z.string().nullable().optional(),
  /** P2 canary: serve `active` only to a sessionId-hash bucket. */
  rollout: rolloutSchema,
  variants: z.array(variantSchema).default([]),
});

const catalogSchema = z.object({
  format: z.literal(CATALOG_FORMAT),
  updatedAt: z.number().optional(),
  artifacts: z.record(artifactSchema).default({}),
  /** JT-16: absence = legacy catalog (compatibility mode). */
  manifest: catalogManifestSchema.optional(),
});

export type CatalogVariant = z.infer<typeof variantSchema>;
export type CatalogArtifact = z.infer<typeof artifactSchema>;
export type CatalogManifest = z.infer<typeof catalogManifestSchema>;
export type Catalog = z.infer<typeof catalogSchema>;

export const EMPTY_CATALOG: Catalog = {
  format: CATALOG_FORMAT,
  updatedAt: 0,
  artifacts: {},
};

/** SHA-256 of a canonical text baseline (used for drift detection). */
export function computeBaseHash(text: string): string {
  return `sha256:${createHash('sha256').update(text, 'utf8').digest('hex')}`;
}

/** SHA-256 of a canonical JSON baseline. */
export function computeBaseHashJson(value: unknown): string {
  return computeBaseHash(canonicalJson(value));
}

export function canonicalJson(value: unknown): string {
  return JSON.stringify(sortDeep(value));
}

function sortDeep(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortDeep);
  if (value && typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(obj).sort()) {
      out[key] = sortDeep(obj[key]);
    }
    return out;
  }
  return value;
}

/** Stable content hash of the runtime-relevant catalog body. */
export function computeCatalogContentHash(catalog: Pick<Catalog, 'format' | 'artifacts'>): string {
  return computeBaseHashJson({ format: catalog.format, artifacts: catalog.artifacts });
}

export type CatalogParseState = 'valid' | 'legacy' | 'invalid' | 'lab-demo';

export interface CatalogParseResult {
  catalog: Catalog;
  state: CatalogParseState;
  /** Human-readable reason, always set for non-valid states. */
  reason?: string;
}

/**
 * Parse and VERIFY a catalog (JT-16).
 *
 * - `valid`   → verified production manifest; safe to load.
 * - `legacy`  → no manifest (pre-JT-16 catalog); callers decide whether to
 *               accept compatibility mode or fall back to baseline.
 * - `lab-demo`→ verified manifest but lab-only qualification; runtime refuses.
 * - `invalid` → missing/unparsable/hash-mismatched manifest; runtime refuses.
 */
export function parseCatalogDetailed(raw: string): CatalogParseResult {
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch (err) {
    return {
      catalog: EMPTY_CATALOG,
      state: 'invalid',
      reason: `catalog JSON parse failed: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  const result = catalogSchema.safeParse(json);
  if (!result.success) {
    return {
      catalog: EMPTY_CATALOG,
      state: 'invalid',
      reason: `catalog schema invalid (${result.error.issues.length} issues)`,
    };
  }

  const catalog = result.data;
  if (!catalog.manifest) {
    return {
      catalog,
      state: 'legacy',
      reason: 'catalog has no verification manifest (pre-JT-16 schema)',
    };
  }

  const expectedHash = computeCatalogContentHash(catalog);
  if (catalog.manifest.catalogHash !== expectedHash) {
    return {
      catalog: EMPTY_CATALOG,
      state: 'invalid',
      reason: 'catalog manifest hash does not match catalog content',
    };
  }
  if (catalog.manifest.qualification !== 'production') {
    return {
      catalog,
      state: 'lab-demo',
      reason: 'catalog is lab-demo qualified and never authorizes production experiments',
    };
  }
  return { catalog, state: 'valid' };
}

/**
 * Parse catalog JSON text. Invalid / unknown / missing → empty catalog + warn.
 * Compatibility wrapper; runtime uses parseCatalogDetailed to decide fallback.
 */
export function parseCatalog(raw: string): Catalog {
  const result = parseCatalogDetailed(raw);
  if (result.state === 'invalid') {
    logger.services.warn(`[experiments] ${result.reason ?? 'catalog invalid'}; using baseline`);
  }
  return result.catalog;
}

/** Active promoted variant for an artifact, if any. */
export function getActivePromotedVariant(
  catalog: Catalog,
  artifactId: string
): CatalogVariant | null {
  const artifact = catalog.artifacts[artifactId];
  if (!artifact?.active) return null;
  const variant = artifact.variants.find(
    v => v.variantId === artifact.active && v.status === 'promoted'
  );
  return variant ?? null;
}

export function artifactIdForPromptSurface(name: string): string {
  return `prompt-surface:${name}`;
}

export const POLICY_ARTIFACT_ID = 'runtime-policy:default';
