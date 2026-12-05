// Sub-agent workspace leases (JT-10 / JTR-SPEC §5.3, §5.7).
//
// Two writing sub-agents must not share a working directory: AsyncLocalStorage
// isolates state, not files. A lease gives a write-capable child its own Git
// worktree, bound to the parent's baseline, so:
//
//   * A's edits and B's edits live in different directories;
//   * A's undo/rollback cannot touch B (or the parent);
//   * verification in the child certifies the child's worktree version;
//   * merging is a separate, explicit step that checks the parent digest first.
//
// Invariants enforced here:
//   * a worktree lease requires a Git repository whose root IS the workspace
//     root (a worktree of a parent directory would see unrelated files);
//   * creation failure is reported (`worktree_create_failed`) so the caller can
//     block instead of silently falling back to a shared directory;
//   * only the owner token that acquired a lease may release it;
//   * the parent's dirty files are never copied implicitly — only an explicit,
//     authorized path list can be carried into the child worktree;
//   * the lease registry lives in runtime-owned user data (never in the repo),
//     so a crashed process leaves explainable metadata behind.

import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { logger } from '../services/infra/index.js';
import {
  captureWorkspaceSnapshot,
  type WorkspaceSnapshot,
} from '../services/workspace-snapshot.js';

/** Minimal git runner so tests can inject failures deterministically. */
export interface GitRunner {
  run(
    args: readonly string[],
    options: { cwd: string },
  ): Promise<{ code: number; stdout: string; stderr: string }>;
}

/** Production git runner (never uses a shell, so arguments cannot be injected). */
export const nodeGitRunner: GitRunner = {
  run(args, options) {
    return new Promise((resolve) => {
      execFile(
        'git',
        [...args],
        { cwd: options.cwd, windowsHide: true, maxBuffer: 16 * 1024 * 1024 },
        (error, stdout, stderr) => {
          const code = error
            ? typeof (error as { code?: unknown }).code === 'number'
              ? (error as { code: number }).code
              : 1
            : 0;
          resolve({ code, stdout: stdout ?? '', stderr: stderr ?? '' });
        },
      );
    });
  },
};

/** Raised when a lease cannot be created/used safely. */
export class WorkspaceLeaseError extends Error {
  readonly code:
    | 'not_a_git_repo'
    | 'worktree_create_failed'
    | 'worktree_missing'
    | 'lease_not_found'
    | 'lease_owner_mismatch'
    | 'invalid_lease_id'
    | 'path_outside_workspace'
    | 'dirty_baseline_refused'
    | 'patch_failed'
    | 'workspace_conflict'
    | 'merge_failed'
    | 'registry_io_error';

  constructor(code: WorkspaceLeaseError['code'], message: string) {
    super(message);
    this.name = 'WorkspaceLeaseError';
    this.code = code;
  }
}

export type WorkspaceLeaseMode = 'shared_readonly' | 'worktree';

/** Result of merging one lease into the parent workspace. */
export interface MergeResult {
  /** False when the lease produced no changes. */
  applied: boolean;
  /** Workspace-relative files delivered by the patch. */
  files: string[];
  /** Parent digest after the merge (unchanged when `applied` is false). */
  parentDigest: string;
}

/** One durable lease. */
export interface WorkspaceLease {
  schemaVersion: 1;
  leaseId: string;
  jobId: string;
  /** Opaque token of the process/agent that owns the lease. */
  ownerToken: string;
  mode: WorkspaceLeaseMode;
  workspaceRoot: string;
  /** Parent workspace digest at acquisition; merging requires it to match. */
  baselineDigest: string;
  /** Absolute worktree path (null for shared read-only leases). */
  worktreePath: string | null;
  createdAt: number;
}

export interface WorkspaceLeaseManagerOptions {
  /** Parent workspace root (must be the Git repository root for worktrees). */
  workspaceRoot: string;
  /** Where worktrees are created; defaults to ~/.kc-cli/worktrees/<project>. */
  worktreeRoot?: string;
  /** Registry file; defaults to <worktreeRoot>/leases.json. */
  registryPath?: string;
  git?: GitRunner;
  now?: () => number;
  generateId?: () => string;
}

const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

function assertSafeId(value: string, label: string): void {
  if (!SAFE_ID.test(value)) {
    throw new WorkspaceLeaseError('invalid_lease_id', `Unsafe ${label}: ${value}`);
  }
}

function projectNamespace(workspaceRoot: string): string {
  return createHash('sha256').update(path.resolve(workspaceRoot)).digest('hex').slice(0, 16);
}

function isWithin(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

/** Parse `git status --porcelain` into workspace-relative paths. */
export function parsePorcelainPaths(output: string): string[] {
  const paths = new Set<string>();
  for (const rawLine of output.split('\n')) {
    const line = rawLine.replace(/\r$/, '');
    if (line.trim().length < 4) continue;
    const payload = line.slice(3);
    // Renames appear as "old -> new"; both sides are part of the change.
    const parts = payload.split(' -> ');
    for (const part of parts) {
      const cleaned = part.replace(/^"|"$/g, '').trim();
      if (cleaned.length > 0) paths.add(cleaned.split(path.sep).join('/'));
    }
  }
  return [...paths].sort();
}

/**
 * Durable lease registry + worktree lifecycle for one workspace.
 *
 * All mutating operations are serialized per manager instance through a single
 * promise chain; the registry itself is replaced atomically.
 */
export class WorkspaceLeaseManager {
  private readonly workspaceRoot: string;
  private readonly worktreeRoot: string;
  private readonly registryPath: string;
  private readonly git: GitRunner;
  private readonly now: () => number;
  private readonly generateId: () => string;
  private queue: Promise<unknown> = Promise.resolve();
  private leases: Map<string, WorkspaceLease> | null = null;

  constructor(options: WorkspaceLeaseManagerOptions) {
    this.workspaceRoot = path.resolve(options.workspaceRoot);
    this.worktreeRoot = path.resolve(
      options.worktreeRoot ??
        path.join(os.homedir(), '.kc-cli', 'worktrees', projectNamespace(this.workspaceRoot)),
    );
    this.registryPath = path.resolve(
      options.registryPath ?? path.join(this.worktreeRoot, 'leases.json'),
    );
    this.git = options.git ?? nodeGitRunner;
    this.now = options.now ?? Date.now;
    this.generateId = options.generateId ?? (() => `lease-${randomUUID()}`);
  }

  get root(): string {
    return this.workspaceRoot;
  }

  get worktreesDirectory(): string {
    return this.worktreeRoot;
  }

  private async exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.queue.then(fn, fn);
    this.queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  /** Verify the workspace root is the Git repository root. */
  async assertGitRepo(): Promise<string> {
    const result = await this.git.run(['rev-parse', '--show-toplevel'], { cwd: this.workspaceRoot });
    if (result.code !== 0) {
      throw new WorkspaceLeaseError(
        'not_a_git_repo',
        `Workspace is not a Git repository: ${result.stderr.trim() || this.workspaceRoot}`,
      );
    }
    const topLevel = path.resolve(result.stdout.trim());
    if (topLevel.toLowerCase() !== this.workspaceRoot.toLowerCase()) {
      throw new WorkspaceLeaseError(
        'not_a_git_repo',
        `Workspace root ${this.workspaceRoot} is not the Git repository root (${topLevel})`,
      );
    }
    return topLevel;
  }

  /** Current parent workspace digest (content-addressed, runtime data excluded). */
  async captureParentDigest(): Promise<{ digest: string; snapshot: WorkspaceSnapshot }> {
    const snapshot = await captureWorkspaceSnapshot(this.workspaceRoot);
    return { digest: snapshot.digest, snapshot };
  }

  /**
   * Acquire a lease for one sub-agent.
   *
   * `shared_readonly` returns metadata only (no worktree). `worktree` creates a
   * detached worktree at HEAD; creation failure throws so the caller blocks
   * rather than silently sharing a directory.
   */
  async acquire(input: {
    jobId: string;
    ownerToken: string;
    mode: WorkspaceLeaseMode;
    baselineDigest?: string;
    /** Explicit, authorized parent-dirty paths to copy into the worktree. */
    carryDirtyPaths?: readonly string[];
  }): Promise<WorkspaceLease> {
    assertSafeId(input.jobId, 'jobId');
    if (input.ownerToken.trim().length === 0) {
      throw new WorkspaceLeaseError('lease_owner_mismatch', 'ownerToken must be non-empty');
    }

    return this.exclusive(async () => {
      const leases = await this.loadRegistry();
      const leaseId = this.generateId();
      assertSafeId(leaseId, 'leaseId');

      let baselineDigest = input.baselineDigest;
      if (!baselineDigest) {
        baselineDigest = (await this.captureParentDigest()).digest;
      }

      if (input.mode === 'shared_readonly') {
        const lease: WorkspaceLease = {
          schemaVersion: 1,
          leaseId,
          jobId: input.jobId,
          ownerToken: input.ownerToken,
          mode: 'shared_readonly',
          workspaceRoot: this.workspaceRoot,
          baselineDigest,
          worktreePath: null,
          createdAt: this.now(),
        };
        leases.set(leaseId, lease);
        await this.saveRegistry(leases);
        return lease;
      }

      await this.assertGitRepo();
      const worktreePath = path.join(this.worktreeRoot, leaseId);
      if (!isWithin(this.worktreeRoot, worktreePath)) {
        throw new WorkspaceLeaseError('invalid_lease_id', 'lease id escapes the worktree root');
      }

      await fs.mkdir(this.worktreeRoot, { recursive: true });
      // Detached HEAD: the child never owns a branch, so no cleanup deletes a
      // user branch and concurrent leases cannot collide on a ref.
      const created = await this.git.run(
        ['worktree', 'add', '--detach', worktreePath, 'HEAD'],
        { cwd: this.workspaceRoot },
      );
      if (created.code !== 0) {
        throw new WorkspaceLeaseError(
          'worktree_create_failed',
          `git worktree add failed: ${created.stderr.trim() || created.stdout.trim()}`,
        );
      }

      const lease: WorkspaceLease = {
        schemaVersion: 1,
        leaseId,
        jobId: input.jobId,
        ownerToken: input.ownerToken,
        mode: 'worktree',
        workspaceRoot: this.workspaceRoot,
        baselineDigest,
        worktreePath,
        createdAt: this.now(),
      };
      leases.set(leaseId, lease);
      await this.saveRegistry(leases);

      if (input.carryDirtyPaths && input.carryDirtyPaths.length > 0) {
        await this.copyPathsInto(lease, input.carryDirtyPaths);
      }
      return lease;
    });
  }

  /** Read a lease or throw. */
  async get(leaseId: string): Promise<WorkspaceLease> {
    assertSafeId(leaseId, 'leaseId');
    const leases = await this.loadRegistry();
    const lease = leases.get(leaseId);
    if (!lease) {
      throw new WorkspaceLeaseError('lease_not_found', `No lease ${leaseId}`);
    }
    return lease;
  }

  /** List active leases (durable across process restarts). */
  async list(): Promise<WorkspaceLease[]> {
    const leases = await this.loadRegistry();
    return [...leases.values()].sort((a, b) => a.createdAt - b.createdAt);
  }

  /**
   * Copy an explicit, authorized set of parent-dirty files into a child
   * worktree. Never copies secrets or undeclared files: only the listed
   * workspace-relative paths, and only when they are actually dirty.
   */
  async copyPathsInto(lease: WorkspaceLease, relativePaths: readonly string[]): Promise<string[]> {
    if (lease.mode !== 'worktree' || lease.worktreePath === null) {
      throw new WorkspaceLeaseError('worktree_missing', 'Lease has no worktree to copy into');
    }
    const status = await this.git.run(['status', '--porcelain'], { cwd: this.workspaceRoot });
    if (status.code !== 0) {
      throw new WorkspaceLeaseError('patch_failed', `git status failed: ${status.stderr.trim()}`);
    }
    const dirty = new Set(parsePorcelainPaths(status.stdout));
    const copied: string[] = [];

    for (const raw of relativePaths) {
      const relative = raw.replace(/\\/g, '/').replace(/^\.\/+/, '');
      if (relative.length === 0 || relative.split('/').includes('..')) {
        throw new WorkspaceLeaseError('path_outside_workspace', `Invalid path: ${raw}`);
      }
      const source = path.resolve(this.workspaceRoot, relative);
      const target = path.resolve(lease.worktreePath, relative);
      if (!isWithin(this.workspaceRoot, source) || !isWithin(lease.worktreePath, target)) {
        throw new WorkspaceLeaseError('path_outside_workspace', `Path escapes the workspace: ${raw}`);
      }
      if (!dirty.has(relative)) {
        // Only dirty paths may be carried; a clean file already exists at HEAD.
        continue;
      }
      await fs.mkdir(path.dirname(target), { recursive: true });
      try {
        const content = await fs.readFile(source);
        await fs.writeFile(target, content);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
          // Parent deleted the file: mirror the deletion in the worktree.
          await fs.rm(target, { force: true });
        } else {
          throw new WorkspaceLeaseError(
            'patch_failed',
            `Cannot carry ${relative}: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }
      copied.push(relative);
    }
    return copied;
  }

  /**
   * Produce the child's patch (tracked + untracked) and the changed file list.
   * The worktree's own index is staged inside the worktree only.
   */
  async producePatch(lease: WorkspaceLease): Promise<{ patch: string; files: string[] }> {
    if (lease.mode !== 'worktree' || lease.worktreePath === null) {
      throw new WorkspaceLeaseError('worktree_missing', 'Lease has no worktree');
    }
    const exists = await fs
      .stat(lease.worktreePath)
      .then(() => true)
      .catch(() => false);
    if (!exists) {
      throw new WorkspaceLeaseError('worktree_missing', `Worktree is gone: ${lease.worktreePath}`);
    }

    // Intent-to-add includes untracked files in the diff without committing.
    await this.git.run(['add', '-A', '-N'], { cwd: lease.worktreePath });
    const diff = await this.git.run(['diff', '--binary', 'HEAD'], { cwd: lease.worktreePath });
    if (diff.code !== 0) {
      throw new WorkspaceLeaseError('patch_failed', `git diff failed: ${diff.stderr.trim()}`);
    }
    const status = await this.git.run(['status', '--porcelain'], { cwd: lease.worktreePath });
    const files = status.code === 0 ? parsePorcelainPaths(status.stdout) : [];
    return { patch: diff.stdout, files };
  }

  /**
   * Whether the child's work can be merged without overwriting parent work.
   * `conflict` means the parent workspace changed after the lease was created.
   */
  async checkMerge(lease: WorkspaceLease): Promise<'ok' | 'conflict'> {
    const { digest } = await this.captureParentDigest();
    return digest === lease.baselineDigest ? 'ok' : 'conflict';
  }

  /**
   * Merge a lease's work into the parent workspace.
   *
   * Refuses unless the parent still matches the lease baseline (otherwise the
   * merge would overwrite someone else's work). The patch is applied to the
   * working tree only: no commit, no index change, no push. Explicit
   * authorization is the caller's responsibility (`authorized: false` rejects).
   */
  async mergeToParent(
    lease: WorkspaceLease,
    options: { authorized?: boolean } = {},
  ): Promise<MergeResult> {
    if (options.authorized === false) {
      throw new WorkspaceLeaseError(
        'merge_failed',
        'Merging requires explicit operator authorization',
      );
    }
    if (lease.mode !== 'worktree' || lease.worktreePath === null) {
      throw new WorkspaceLeaseError('worktree_missing', 'Lease has no worktree to merge');
    }
    if ((await this.checkMerge(lease)) === 'conflict') {
      throw new WorkspaceLeaseError(
        'workspace_conflict',
        `Parent workspace changed after lease ${lease.leaseId} was created; refusing to merge`,
      );
    }

    const { patch, files } = await this.producePatch(lease);
    if (patch.trim().length === 0) {
      return { applied: false, files: [], parentDigest: lease.baselineDigest };
    }

    await fs.mkdir(this.worktreeRoot, { recursive: true });
    const patchFile = path.join(this.worktreeRoot, `.merge-${lease.leaseId}-${Date.now()}.patch`);
    await fs.writeFile(patchFile, patch, 'utf-8');
    try {
      const check = await this.git.run(['apply', '--check', patchFile], { cwd: this.workspaceRoot });
      if (check.code !== 0) {
        throw new WorkspaceLeaseError(
          'merge_failed',
          `git apply --check failed: ${check.stderr.trim() || check.stdout.trim()}`,
        );
      }
      const applied = await this.git.run(['apply', patchFile], { cwd: this.workspaceRoot });
      if (applied.code !== 0) {
        throw new WorkspaceLeaseError(
          'merge_failed',
          `git apply failed: ${applied.stderr.trim() || applied.stdout.trim()}`,
        );
      }
    } finally {
      await fs.rm(patchFile, { force: true }).catch(() => undefined);
    }

    const parentDigest = (await this.captureParentDigest()).digest;
    return { applied: true, files, parentDigest };
  }

  /**
   * Release a lease: only its owner may do so, and only its own worktree is
   * removed. Other leases and the parent directory are never touched.
   */
  async release(leaseId: string, ownerToken: string): Promise<boolean> {
    return this.exclusive(async () => {
      assertSafeId(leaseId, 'leaseId');
      const leases = await this.loadRegistry();
      const lease = leases.get(leaseId);
      if (!lease) return false;
      if (lease.ownerToken !== ownerToken) {
        throw new WorkspaceLeaseError(
          'lease_owner_mismatch',
          `Lease ${leaseId} belongs to another owner`,
        );
      }

      if (lease.mode === 'worktree' && lease.worktreePath !== null) {
        const removed = await this.git.run(['worktree', 'remove', '--force', lease.worktreePath], {
          cwd: this.workspaceRoot,
        });
        if (removed.code !== 0) {
          // The directory may already be gone (crash/cleanup); prune metadata
          // but never delete an unknown directory automatically.
          logger.orchestrator.warn(
            `[workspace-lease] git worktree remove failed for ${lease.worktreePath}: ${removed.stderr.trim()}`,
          );
        }
        await this.git.run(['worktree', 'prune'], { cwd: this.workspaceRoot });
      }

      leases.delete(leaseId);
      await this.saveRegistry(leases);
      return true;
    });
  }

  /**
   * Crash reconciliation: report leases whose worktree no longer exists or is
   * unreadable. Nothing is deleted here — an unresolved lease needs an
   * operator/cleanup decision.
   */
  async reconcile(): Promise<{ orphaned: WorkspaceLease[]; active: WorkspaceLease[] }> {
    const leases = await this.loadRegistry();
    const orphaned: WorkspaceLease[] = [];
    const active: WorkspaceLease[] = [];
    for (const lease of leases.values()) {
      if (lease.mode === 'shared_readonly' || lease.worktreePath === null) {
        active.push(lease);
        continue;
      }
      const ok = await fs
        .stat(lease.worktreePath)
        .then((stat) => stat.isDirectory())
        .catch(() => false);
      if (ok) active.push(lease);
      else orphaned.push(lease);
    }
    return { orphaned, active };
  }

  private async loadRegistry(): Promise<Map<string, WorkspaceLease>> {
    if (this.leases !== null) return this.leases;
    try {
      const raw = await fs.readFile(this.registryPath, 'utf-8');
      const parsed = JSON.parse(raw) as { schemaVersion?: number; leases?: WorkspaceLease[] };
      if (parsed.schemaVersion !== 1) {
        throw new WorkspaceLeaseError(
          'registry_io_error',
          `Unsupported lease registry schema in ${this.registryPath}`,
        );
      }
      const map = new Map<string, WorkspaceLease>();
      for (const lease of parsed.leases ?? []) {
        if (!SAFE_ID.test(lease.leaseId)) continue;
        map.set(lease.leaseId, lease);
      }
      this.leases = map;
      return map;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        this.leases = new Map();
        return this.leases;
      }
      if (error instanceof WorkspaceLeaseError) throw error;
      throw new WorkspaceLeaseError(
        'registry_io_error',
        `Cannot read lease registry ${this.registryPath}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  private async saveRegistry(leases: Map<string, WorkspaceLease>): Promise<void> {
    this.leases = leases;
    await fs.mkdir(path.dirname(this.registryPath), { recursive: true });
    const payload = JSON.stringify(
      { schemaVersion: 1, leases: [...leases.values()] },
      null,
      2,
    );
    const tmp = `${this.registryPath}.tmp-${process.pid}-${Date.now()}`;
    await fs.writeFile(tmp, payload, 'utf-8');
    await fs.rename(tmp, this.registryPath);
  }
}
