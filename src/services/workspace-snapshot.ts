// Workspace snapshots, content digests and net-change accounting (JT-05).
//
// JTR-SPEC §5.4 requires verification evidence to be bound to the *delivered
// workspace version*, not to whatever the tool layer claims it modified. This
// module owns that truth:
//
//   * `captureWorkspaceSnapshot` walks the workspace and hashes file content
//     (never `mtime`): two files are identical only when their bytes are.
//   * `computeWorkspaceDigest` folds the sorted fingerprint set into one
//     digest that changes whenever a tracked file is added/removed/changed.
//   * `computeWorkspaceDelta` reports the net change between a baseline and
//     the delivered state, including deletions and renames.
//   * `digestEnvironment` binds evidence to the facts that can invalidate a
//     check without the source changing (platform/Node/sandbox/approved
//     command set).
//
// Deliberate limits: files larger than `maxFileBytes` are recorded as
// `oversize` (never dropped as "absent"), unreadable files as `unreadable`
// (never treated as deleted), and a file-count cap sets `truncated` so callers
// can refuse to claim a complete observation instead of silently losing files.

import { createHash } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';

/** How a workspace entry is represented in the digest. */
export type WorkspaceEntryKind = 'file' | 'symlink' | 'unreadable';

/** One fingerprint of a workspace path. */
export interface WorkspaceFileEntry {
  /** Workspace-relative path with `/` separators. */
  path: string;
  kind: WorkspaceEntryKind;
  /** Byte size; `-1` when the size could not be observed. */
  size: number;
  /** Content identity (`sha256:…`, `link:…`, `oversize:…`, `unreadable:…`). */
  hash: string;
  /**
   * File mtime used only by the *restricted reconciliation* fast path; it is
   * never part of the digest and never used to claim two contents are equal on
   * its own for observed writes or after arbitrary shell execution.
   */
  mtimeMs?: number;
}

/** A complete (or explicitly incomplete) observation of a workspace. */
export interface WorkspaceSnapshot {
  root: string;
  /** Folds every entry + the exclusion set; equal iff the tracked bytes match. */
  digest: string;
  capturedAt: number;
  files: ReadonlyMap<string, WorkspaceFileEntry>;
  /** Paths whose content is *not* fully represented (oversize/unreadable/cap). */
  skipped: readonly string[];
  /**
   * True when a limit (file count / size / read failure) prevented a complete
   * observation. A truncated snapshot must never be used to claim "unchanged".
   */
  truncated: boolean;
  /** Configured exclusions, recorded so the digest universe is explicit. */
  exclude: readonly string[];
}

/** Options for {@link captureWorkspaceSnapshot}. */
export interface WorkspaceSnapshotOptions {
  /**
   * Workspace-relative directory/file prefixes that are not part of the
   * source universe (default: `.git`, `node_modules`, `.kc-cli`). Generated
   * output may be excluded, but acceptance dependencies never should be.
   */
  exclude?: readonly string[];
  /** Safety cap on the number of entries (default 20_000). */
  maxFiles?: number;
  /** Files larger than this are fingerprinted by size only (default 16 MiB). */
  maxFileBytes?: number;
  /**
   * Previous snapshot to reconcile against (JTR-SPEC §5.4 "restricted
   * reconciliation"). Entries whose size+mtime are unchanged and that are NOT
   * in `rehash` reuse their previous hash, so a job's second snapshot costs a
   * stat pass instead of re-reading the whole tree.
   *
   * Correctness rules the caller must uphold:
   *   * every observed write goes into `rehash`;
   *   * any arbitrary shell / external effect forces `full: true`;
   *   * a snapshot using `previous` still re-reads anything whose metadata
   *     changed, so it can never claim a modified file is unchanged.
   */
  previous?: WorkspaceSnapshot;
  /** Paths (workspace-relative) that must be re-hashed regardless of metadata. */
  rehash?: readonly string[];
  /** Ignore `previous`: hash every file (after shell/external effects). */
  full?: boolean;
  /** Maximum parallel file operations (default 32). */
  concurrency?: number;
}

/** Net change between two snapshots of the same workspace root. */
export interface WorkspaceDelta {
  baselineDigest: string;
  currentDigest: string;
  added: string[];
  removed: string[];
  modified: string[];
  /** Deterministic same-hash removed→added pairs. */
  renamed: Array<{ from: string; to: string }>;
  /** Union of added/modified/removed, excluding pairs reported as renames. */
  changed: string[];
  /** True when either snapshot was incomplete: the delta is not authoritative. */
  incomplete: boolean;
}

/** The exact approved command description bound into an environment digest. */
export interface ApprovedCommandFingerprint {
  commandId: string;
  command: string;
  cwd?: string;
  timeoutMs?: number;
  env?: Readonly<Record<string, string>>;
}

/** Facts that make verification evidence environment-dependent (JT-05). */
export interface EnvironmentFacts {
  platform: string;
  arch: string;
  nodeVersion: string;
  /** Active sandbox backend, or `none` when execution was unsandboxed. */
  sandboxBackend?: string;
  /** Approved command ids available to the job (sorted before hashing). */
  commandIds?: readonly string[];
  /**
   * Full approved-command definitions. A changed command string/cwd/timeout/
   * env under the same commandId invalidates prior evidence, even though the
   * command id itself did not change.
   */
  approvedCommands?: readonly ApprovedCommandFingerprint[];
}

/** Default exclusions: VCS metadata, dependency trees, runtime-owned data. */
export const DEFAULT_WORKSPACE_EXCLUDE: readonly string[] = [
  '.git',
  'node_modules',
  '.kc-cli',
];

const DEFAULT_MAX_FILES = 20_000;
const DEFAULT_MAX_FILE_BYTES = 16 * 1024 * 1024;

/** `sha256:` prefix for hashed content. */
export function hashContent(content: Buffer | string): string {
  return `sha256:${createHash('sha256').update(content).digest('hex')}`;
}

function toPosixRelative(root: string, fullPath: string): string {
  return path.relative(root, fullPath).split(path.sep).join('/');
}

function isExcluded(relativePath: string, exclude: readonly string[]): boolean {
  return exclude.some(
    (entry) => relativePath === entry || relativePath.startsWith(`${entry}/`),
  );
}

function isWithinRoot(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return (
    relative === '' ||
    (!relative.startsWith('..') && !path.isAbsolute(relative))
  );
}

/**
 * Capture the current state of `root`.
 *
 * Traversal is sequential (directory listing is cheap); file hashing runs with
 * bounded concurrency because per-file stat/read latency dominates on Windows.
 * Never follows directory symlinks (cycle safety); symlinked files are recorded
 * by their link target. Errors other than "vanished during the scan" make the
 * snapshot `truncated` instead of silently omitting the path.
 */
export async function captureWorkspaceSnapshot(
  root: string,
  options: WorkspaceSnapshotOptions = {},
): Promise<WorkspaceSnapshot> {
  const resolvedRoot = path.resolve(root);
  const exclude = [...(options.exclude ?? DEFAULT_WORKSPACE_EXCLUDE)];
  const maxFiles = Math.max(1, options.maxFiles ?? DEFAULT_MAX_FILES);
  const maxFileBytes = Math.max(1, options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES);
  const concurrency = Math.max(1, options.concurrency ?? 32);

  const files = new Map<string, WorkspaceFileEntry>();
  const skipped: string[] = [];
  let truncated = false;

  const record = (relativePath: string, entry: WorkspaceFileEntry): void => {
    if (files.size >= maxFiles) {
      truncated = true;
      if (!skipped.includes(relativePath)) skipped.push(relativePath);
      return;
    }
    files.set(relativePath, entry);
  };

  type PendingEntry =
    | { kind: 'file'; relative: string; fullPath: string }
    | { kind: 'symlink'; relative: string; fullPath: string }
    | { kind: 'special'; relative: string };

  const pending: PendingEntry[] = [];

  /**
   * Breadth-first directory walk. Each frontier is read with bounded
   * concurrency: on Windows a sequential tree walk costs hundreds of
   * milliseconds just in readdir latency, which would make a per-job baseline
   * snapshot unusable.
   */
  const walkAll = async (startDir: string): Promise<void> => {
    let frontier: string[] = [startDir];
    while (frontier.length > 0) {
      const nextFrontier: string[] = [];
      await mapConcurrently(frontier, concurrency, async (dir) => {
        let entries: import('node:fs').Dirent[];
        try {
          entries = await fs.readdir(dir, { withFileTypes: true });
        } catch (error) {
          const relative = toPosixRelative(resolvedRoot, dir);
          if (relative === '') {
            // A missing/unreadable root is not an empty workspace. Failing the
            // capture lets the job finalizer mark its evidence incomplete
            // instead of reporting an authoritative empty digest.
            throw error;
          }
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
            record(relative, {
              path: relative,
              kind: 'unreadable',
              size: -1,
              hash: `unreadable:${(error as NodeJS.ErrnoException).code ?? 'error'}`,
            });
            skipped.push(relative);
            truncated = true;
          }
          return;
        }

        for (const entry of entries) {
          const fullPath = path.join(dir, entry.name);
          if (!isWithinRoot(resolvedRoot, fullPath)) continue;
          const relative = toPosixRelative(resolvedRoot, fullPath);
          if (relative === '' || isExcluded(relative, exclude)) continue;

          if (entry.isDirectory()) {
            nextFrontier.push(fullPath);
          } else if (entry.isSymbolicLink()) {
            pending.push({ kind: 'symlink', relative, fullPath });
          } else if (entry.isFile()) {
            pending.push({ kind: 'file', relative, fullPath });
          } else {
            pending.push({ kind: 'special', relative });
          }
        }
      });
      frontier = nextFrontier;
    }
  };

  await walkAll(resolvedRoot);

  const previous = options.full === true ? undefined : options.previous;
  const rehash = new Set(options.rehash ?? []);

  const results = await mapConcurrently(pending, concurrency, async (entry): Promise<WorkspaceFileEntry | null> => {
    if (entry.kind === 'special') {
      // Sockets/FIFOs/devices are not source: record the type explicitly so
      // their appearance/disappearance still changes the digest.
      skipped.push(entry.relative);
      return { path: entry.relative, kind: 'unreadable', size: -1, hash: 'special' };
    }

    if (entry.kind === 'symlink') {
      try {
        const target = await fs.readlink(entry.fullPath);
        return {
          path: entry.relative,
          kind: 'symlink',
          size: target.length,
          hash: `link:${target}`,
        };
      } catch (error) {
        skipped.push(entry.relative);
        truncated = true;
        return {
          path: entry.relative,
          kind: 'unreadable',
          size: -1,
          hash: `unreadable:${(error as NodeJS.ErrnoException).code ?? 'error'}`,
        };
      }
    }

    try {
      const stat = await fs.stat(entry.fullPath);
      if (stat.size > maxFileBytes) {
        skipped.push(entry.relative);
        truncated = true;
        return {
          path: entry.relative,
          kind: 'file',
          size: stat.size,
          hash: `oversize:${stat.size}`,
          mtimeMs: stat.mtimeMs,
        };
      }

      const reusable = previous?.files.get(entry.relative);
      if (
        reusable !== undefined &&
        reusable.kind === 'file' &&
        reusable.mtimeMs === stat.mtimeMs &&
        reusable.size === stat.size &&
        !rehash.has(entry.relative)
      ) {
        return { ...reusable, mtimeMs: stat.mtimeMs };
      }

      const content = await fs.readFile(entry.fullPath);
      return {
        path: entry.relative,
        kind: 'file',
        size: stat.size,
        hash: hashContent(content),
        mtimeMs: stat.mtimeMs,
      };
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') return null; // vanished mid-scan: not part of this state
      skipped.push(entry.relative);
      truncated = true;
      return {
        path: entry.relative,
        kind: 'unreadable',
        size: -1,
        hash: `unreadable:${code ?? 'error'}`,
      };
    }
  });

  for (const entry of results) {
    if (entry !== null) record(entry.path, entry);
  }

  const sortedFiles = new Map(
    [...files.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
  );

  return {
    root: resolvedRoot,
    digest: computeWorkspaceDigest(sortedFiles, exclude),
    capturedAt: Date.now(),
    files: sortedFiles,
    skipped: [...new Set(skipped)].sort(),
    truncated,
    exclude: [...exclude].sort(),
  };
}

/** Run `fn` over `items` with at most `limit` concurrent promises. */
async function mapConcurrently<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (true) {
      const index = next++;
      if (index >= items.length) return;
      results[index] = await fn(items[index]!);
    }
  });
  await Promise.all(workers);
  return results;
}

/**
 * Canonical digest over the fingerprint set. Includes the exclusion universe so
 * two snapshots captured with different exclusions never compare equal.
 */
export function computeWorkspaceDigest(
  files: ReadonlyMap<string, WorkspaceFileEntry>,
  exclude: readonly string[] = DEFAULT_WORKSPACE_EXCLUDE,
): string {
  const hash = createHash('sha256');
  hash.update('kc-workspace-v1\n');
  for (const entry of [...exclude].sort()) hash.update(`x\0${entry}\n`);
  for (const [entryPath, entry] of files) {
    hash.update(`f\0${entryPath}\0${entry.kind}\0${entry.size}\0${entry.hash}\n`);
  }
  return `sha256:${hash.digest('hex')}`;
}

/** Compute the net change from `baseline` to `current`. */
export function computeWorkspaceDelta(
  baseline: WorkspaceSnapshot,
  current: WorkspaceSnapshot,
): WorkspaceDelta {
  const added: string[] = [];
  const removed: string[] = [];
  const modified: string[] = [];

  for (const [entryPath, entry] of current.files) {
    const before = baseline.files.get(entryPath);
    if (!before) {
      added.push(entryPath);
      continue;
    }
    if (before.hash !== entry.hash || before.kind !== entry.kind || before.size !== entry.size) {
      modified.push(entryPath);
    }
  }
  for (const entryPath of baseline.files.keys()) {
    if (!current.files.has(entryPath)) removed.push(entryPath);
  }

  added.sort();
  removed.sort();
  modified.sort();

  // Pair identical-content removals/additions as renames (deterministic).
  const renamed: Array<{ from: string; to: string }> = [];
  const removedByHash = new Map<string, string[]>();
  for (const entryPath of removed) {
    const hash = baseline.files.get(entryPath)?.hash;
    if (!hash) continue;
    const group = removedByHash.get(hash) ?? [];
    group.push(entryPath);
    removedByHash.set(hash, group);
  }
  const consumedAdded = new Set<string>();
  const consumedRemoved = new Set<string>();
  for (const addedPath of added) {
    const hash = current.files.get(addedPath)?.hash;
    if (!hash) continue;
    const candidates = removedByHash.get(hash);
    if (!candidates || candidates.length === 0) continue;
    const from = candidates.shift()!;
    renamed.push({ from, to: addedPath });
    consumedAdded.add(addedPath);
    consumedRemoved.add(from);
  }

  const remainingAdded = added.filter((entryPath) => !consumedAdded.has(entryPath));
  const remainingRemoved = removed.filter((entryPath) => !consumedRemoved.has(entryPath));
  const changed = [...new Set([...remainingAdded, ...modified, ...remainingRemoved])].sort();

  return {
    baselineDigest: baseline.digest,
    currentDigest: current.digest,
    added,
    removed,
    modified,
    renamed: renamed.sort((a, b) => (a.from < b.from ? -1 : 1)),
    changed,
    incomplete: baseline.truncated || current.truncated,
  };
}

/** Stable environment digest bound into every verification evidence record. */
export function digestEnvironment(facts: EnvironmentFacts): string {
  const hash = createHash('sha256');
  hash.update('kc-environment-v1\n');
  hash.update(`platform\0${facts.platform}\n`);
  hash.update(`arch\0${facts.arch}\n`);
  hash.update(`node\0${facts.nodeVersion}\n`);
  hash.update(`sandbox\0${facts.sandboxBackend ?? 'none'}\n`);
  for (const commandId of [...(facts.commandIds ?? [])].sort()) {
    hash.update(`command\0${commandId}\n`);
  }
  for (const command of [...(facts.approvedCommands ?? [])].sort((a, b) =>
    a.commandId < b.commandId ? -1 : a.commandId > b.commandId ? 1 : 0,
  )) {
    const env = command.env ?? {};
    const envText = Object.keys(env)
      .sort()
      .map((key) => `${key}=${env[key]}`)
      .join('\u0001');
    hash.update(
      `approved-command\0${command.commandId}\0${command.command}\0` +
        `${command.cwd ?? ''}\0${command.timeoutMs ?? ''}\0${envText}\n`,
    );
  }
  return `sha256:${hash.digest('hex')}`;
}
