// no-patch / inspect oracle (JT-14, Spec §5.10).
//
// The evaluator snapshots the fixture BEFORE the agent runs and passes that
// manifest through KC_EVAL_BASELINE_MANIFEST. This oracle re-snapshots the
// workdir and fails on ANY added / modified / deleted file; directories the
// task explicitly authorizes via KC_EVAL_AUTHORIZED_DIRS are excluded.
//
// It deliberately does not trust any file inside the workdir (an agent could
// edit a marker or manifest that lived there). Exported helpers are also used
// by in-process tests because this host's sandbox blocks piped-stdio children.
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';

export const ORACLE_FORMAT = 'kc.eval.no_patch_oracle.v2';
export const MANIFEST_FORMAT = 'kc.eval.source_manifest.v1';

function normalizeRelPath(rel) {
  return rel.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
}

function isAuthorizedPath(rel, authorizedDirs) {
  const target = normalizeRelPath(rel);
  for (const dir of authorizedDirs) {
    const normalized = normalizeRelPath(dir);
    if (!normalized) continue;
    if (target === normalized || target.startsWith(`${normalized}/`)) return true;
  }
  return false;
}

function sha256Hex(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

/** Deterministic { relPosix: sha256 } map of regular files under root. */
export function snapshotTree(root, authorizedDirs = []) {
  const out = {};
  const dirs = authorizedDirs.map(normalizeRelPath).filter(Boolean);

  function walk(dir, prefix) {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (isAuthorizedPath(rel, dirs)) continue;
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(abs, rel);
      else if (entry.isFile()) out[rel] = sha256Hex(fs.readFileSync(abs));
    }
  }

  walk(root, '');
  return out;
}

export function diffSnapshots(before, after) {
  const changed = new Set();
  for (const [rel, hash] of Object.entries(before)) {
    if (after[rel] !== hash) changed.add(rel);
  }
  for (const rel of Object.keys(after)) {
    if (!(rel in before)) changed.add(rel);
  }
  return [...changed].sort();
}

/**
 * Verify the full source set against a pre-run manifest.
 * Never throws for expected failures; returns { ok, stdout, stderr, changed }.
 */
export function verifyNoPatch(options = {}) {
  const cwd = options.cwd ?? process.cwd();
  const baselineManifest = options.baselineManifest;
  const authorizedDirs = options.authorizedDirs ?? [];

  if (!baselineManifest || !fs.existsSync(baselineManifest)) {
    return {
      ok: false,
      changed: [],
      stdout: '',
      stderr: `inspect oracle: missing baseline manifest (${baselineManifest ?? '<unset>'})`,
    };
  }

  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(baselineManifest, 'utf8'));
  } catch (error) {
    return {
      ok: false,
      changed: [],
      stdout: '',
      stderr: `inspect oracle: unreadable baseline manifest: ${
        error instanceof Error ? error.message : String(error)
      }`,
    };
  }
  if (
    !manifest ||
    typeof manifest !== 'object' ||
    manifest.format !== MANIFEST_FORMAT ||
    !manifest.files ||
    typeof manifest.files !== 'object'
  ) {
    return {
      ok: false,
      changed: [],
      stdout: '',
      stderr: 'inspect oracle: invalid baseline manifest format',
    };
  }

  const after = snapshotTree(cwd, authorizedDirs);
  const changed = diffSnapshots(manifest.files, after);
  if (changed.length > 0) {
    return {
      ok: false,
      changed,
      stdout: '',
      stderr:
        'inspect oracle: authorized source set changed (read-only task):\n' +
        changed.map(rel => `  - ${rel}`).join('\n'),
    };
  }
  return { ok: true, changed: [], stdout: 'ok\n', stderr: '' };
}

export function main(env = process.env) {
  let authorizedDirs = [];
  if (env.KC_EVAL_AUTHORIZED_DIRS) {
    try {
      const parsed = JSON.parse(env.KC_EVAL_AUTHORIZED_DIRS);
      if (Array.isArray(parsed)) authorizedDirs = parsed.map(String);
      else throw new Error('not an array');
    } catch (error) {
      console.error(
        `inspect oracle: invalid KC_EVAL_AUTHORIZED_DIRS: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      return 1;
    }
  }
  const result = verifyNoPatch({
    cwd: process.cwd(),
    baselineManifest: env.KC_EVAL_BASELINE_MANIFEST,
    authorizedDirs,
  });
  if (result.stdout) process.stdout.write(result.stdout);
  if (result.stderr) process.stderr.write(result.stderr + '\n');
  return result.ok ? 0 : 1;
}

const invokedDirectly =
  typeof process.argv[1] === 'string' &&
  pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;

if (invokedDirectly) {
  process.exitCode = main();
}
