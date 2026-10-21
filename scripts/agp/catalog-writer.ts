/**
 * Catalog writer — builds and atomically updates .kc-cli/experiments/catalog.json
 * (kc.experiments.v1) from the lab overlay store.
 *
 * Offline lab only. Type-only coupling to src/experiments/{protocol,catalog}.ts.
 * Every write is temp + rename. A corrupt existing catalog is never overwritten.
 *
 * JT-16: every new catalog carries a verification manifest (content hash +
 * qualification). `lab-demo` catalogs are produced by mock/simulated runs and
 * are refused by the production runtime; only measured evidence promotion
 * writes a `production` catalog.
 */

import {
  CATALOG_FORMAT,
  computeBaseHash,
  readJsonSafe,
  writeJsonAtomic,
  type LabPaths,
  type WriteJsonAtomicOptions,
} from './lab-paths.js';
import type {
  Catalog,
  CatalogArtifact,
  CatalogManifest,
  CatalogQualification,
  CatalogVariant,
} from '../../src/experiments/catalog.js';
import { CATALOG_MANIFEST_FORMAT, computeCatalogContentHash } from '../../src/experiments/catalog.js';
import type { OverlayStore } from './overlay-store.js';
import type { OverlaysFile } from './overlay-store.js';
import { GATE_POLICY_VERSION } from '../eval/metrics.js';

export type LoadCatalogState =
  | { state: 'missing'; catalog: Catalog }
  | { state: 'valid'; catalog: Catalog }
  | { state: 'corrupt'; message: string };

function emptyCatalog(): Catalog {
  return { format: CATALOG_FORMAT, updatedAt: 0, artifacts: {} };
}

/** Minimal structural validation matching src/experiments/catalog.ts contract. */
export function isCatalogShape(value: unknown): value is Catalog {
  if (!value || typeof value !== 'object') return false;
  const obj = value as Record<string, unknown>;
  if (obj.format !== CATALOG_FORMAT) return false;
  if (!obj.artifacts || typeof obj.artifacts !== 'object') return false;
  for (const artifact of Object.values(obj.artifacts as Record<string, unknown>)) {
    if (!artifact || typeof artifact !== 'object') return false;
    const a = artifact as Record<string, unknown>;
    if (typeof a.kind !== 'string') return false;
    if (typeof a.baseHash !== 'string') return false;
    if (!Array.isArray(a.variants)) return false;
  }
  return true;
}

/**
 * Load catalog. Missing and corrupt are distinguished so writers can refuse
 * to clobber a corrupt file (runtime falls back to baseline; lab must not
 * silently replace evidence of corruption).
 */
export function loadCatalog(catalogPath: string): LoadCatalogState {
  const result = readJsonSafe(catalogPath);
  if (!result.ok) {
    if (result.reason === 'missing') {
      return { state: 'missing', catalog: emptyCatalog() };
    }
    return { state: 'corrupt', message: result.message };
  }
  if (!isCatalogShape(result.value)) {
    return { state: 'corrupt', message: 'catalog shape invalid (format/artifacts)' };
  }
  // A manifest that no longer matches the bytes is corruption, not a valid
  // catalog: lab writers must not build on silently tampered content.
  if (
    result.value.manifest &&
    result.value.manifest.catalogHash !== computeCatalogContentHash(result.value)
  ) {
    return {
      state: 'corrupt',
      message: 'catalog manifest hash does not match catalog content',
    };
  }
  return { state: 'valid', catalog: result.value };
}

export type UpdateCatalogResult =
  | { ok: true; catalog: Catalog }
  | { ok: false; reason: 'corrupt' | 'io'; message: string };

/**
 * Read-modify-write catalog. Refuses to touch the file when the existing
 * catalog is corrupt. Atomic temp + rename on success.
 */
export function updateCatalog(
  catalogPath: string,
  mutate: (current: Catalog) => Catalog,
  writeOptions?: WriteJsonAtomicOptions
): UpdateCatalogResult {
  const loaded = loadCatalog(catalogPath);
  if (loaded.state === 'corrupt') {
    return {
      ok: false,
      reason: 'corrupt',
      message: `refusing to overwrite corrupt catalog: ${loaded.message}`,
    };
  }

  const next = mutate(structuredClone(loaded.catalog));
  next.format = CATALOG_FORMAT;
  next.updatedAt = Date.now();

  try {
    writeJsonAtomic(catalogPath, next, writeOptions);
    return { ok: true, catalog: next };
  } catch (err) {
    return {
      ok: false,
      reason: 'io',
      message: err instanceof Error ? err.message : String(err),
    };
  }
}

export interface CatalogBuildOptions {
  now?: number;
  /** Default `lab-demo`: plain lab writes must never authorize production. */
  qualification?: CatalogQualification;
  evidenceRefs?: string[];
  gatePolicyVersion?: string;
}

function stampManifest(
  catalog: Catalog,
  options: CatalogBuildOptions = {},
): Catalog {
  const createdAt = options.now ?? Date.now();
  const evidenceRefs =
    options.evidenceRefs ??
    [...new Set(
      Object.values(catalog.artifacts)
        .flatMap(artifact => artifact.variants.map(v => v.evidenceRef))
        .filter((ref): ref is string => typeof ref === 'string' && ref.length > 0),
    )].sort();
  const manifest: CatalogManifest = {
    format: CATALOG_MANIFEST_FORMAT,
    verified: true,
    qualification: options.qualification ?? 'lab-demo',
    catalogHash: computeCatalogContentHash(catalog),
    evidenceRefs,
    gatePolicyVersion: options.gatePolicyVersion ?? GATE_POLICY_VERSION,
    createdAt,
  };
  catalog.manifest = manifest;
  return catalog;
}

/**
 * Rebuild a catalog from a prepared overlay state (transaction-friendly).
 * Only variants with a non-empty evidenceRef are exported; runtime only
 * honors promoted + active, but the catalog keeps the full lab history.
 */
export function buildCatalogFromState(
  state: OverlaysFile,
  options: CatalogBuildOptions = {},
): Catalog {
  const catalog = emptyCatalog();
  catalog.updatedAt = options.now ?? Date.now();

  for (const artifactId of Object.keys(state.artifacts).sort()) {
    const artifactState = state.artifacts[artifactId];
    if (!artifactState) continue;
    const baseline = artifactState.baseline;
    if (!baseline) continue;

    const variants = Object.values(artifactState.variants)
      .filter(v => v && typeof v.variantId === 'string')
      .sort((a, b) => a.createdAt - b.createdAt || a.variantId.localeCompare(b.variantId));
    const catalogVariants: CatalogVariant[] = variants.map(v => ({
      variantId: v.variantId,
      parentVariantId: v.parentVariantId,
      status: v.status as CatalogVariant['status'],
      payload: v.payload,
      evidenceRef: v.evidenceRef,
      ...(v.provenance ? { provenance: v.provenance } : {}),
    }));

    const promoted = variants.filter(v => v.status === 'promoted');
    const active =
      promoted.length > 0 ? promoted[promoted.length - 1].variantId : null;

    const artifact: CatalogArtifact = {
      kind: baseline.kind,
      baseHash: baseline.baseHash,
      active,
      variants: catalogVariants,
    };
    catalog.artifacts[artifactId] = artifact;
  }
  return stampManifest(catalog, options);
}

/**
 * Rebuild the full catalog from overlay-store state.
 * Plain lab writes default to `lab-demo` qualification.
 */
export function buildCatalogFromOverlays(
  overlays: OverlayStore,
  options: CatalogBuildOptions = {},
): Catalog {
  return buildCatalogFromState(overlays.snapshot(), options);
}

export type WriteCatalogResult =
  | { ok: true; catalog: Catalog }
  | { ok: false; reason: 'corrupt' | 'io'; message: string };

/** Write a verified catalog object atomically. */
export function writeCatalogObject(
  paths: LabPaths,
  catalog: Catalog,
  writeOptions?: WriteJsonAtomicOptions,
): WriteCatalogResult {
  const manifest = catalog.manifest;
  if (!manifest || manifest.catalogHash !== computeCatalogContentHash(catalog)) {
    // Re-stamp rather than writing a self-inconsistent manifest.
    stampManifest(catalog, {
      qualification: manifest?.qualification ?? 'lab-demo',
      gatePolicyVersion: manifest?.gatePolicyVersion,
      evidenceRefs: manifest?.evidenceRefs,
      now: manifest?.createdAt,
    });
  }
  try {
    writeJsonAtomic(paths.catalogPath, catalog, writeOptions);
    return { ok: true, catalog };
  } catch (err) {
    return {
      ok: false,
      reason: 'io',
      message: err instanceof Error ? err.message : String(err),
    };
  }
}

/** Write the rebuilt catalog atomically. Corrupt existing file is preserved. */
export function writeCatalogFromOverlays(
  paths: LabPaths,
  overlays: OverlayStore,
  writeOptions?: WriteJsonAtomicOptions,
  buildOptions: CatalogBuildOptions = {},
): WriteCatalogResult {
  const loaded = loadCatalog(paths.catalogPath);
  if (loaded.state === 'corrupt') {
    return {
      ok: false,
      reason: 'corrupt',
      message: `refusing to overwrite corrupt catalog: ${loaded.message}`,
    };
  }
  const catalog = buildCatalogFromOverlays(overlays, buildOptions);
  return writeCatalogObject(paths, catalog, writeOptions);
}

/**
 * Ensure a baseline entry exists for an artifact (used by tests and candidate
 * intake). Does not create a catalog entry by itself — catalog is rebuilt from
 * overlays.
 */
export function ensureArtifactBaseline(
  overlays: OverlayStore,
  artifactId: string,
  kind: CatalogArtifact['kind'],
  baselineText: string,
  description?: string
): string {
  const baseHash = computeBaseHash(baselineText);
  overlays.setBaseline(artifactId, kind, baseHash, description ?? baselineText.slice(0, 200));
  return baseHash;
}
