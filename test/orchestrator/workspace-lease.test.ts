// JT-10 (JTR-SPEC §5.3/§5.7): sub-agent workspace leases over real Git worktrees.
//
// Real temporary repositories: the contract under test is filesystem/worktree
// isolation, not an in-memory fake. Two leases writing the same relative path
// must stay independent, and releasing one must never touch the other.

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  WorkspaceLeaseError,
  WorkspaceLeaseManager,
  nodeGitRunner,
  parsePorcelainPaths,
  type GitRunner,
} from '../../src/orchestrator/workspace-lease';

let workspace: string;
let worktreeRoot: string;
let manager: WorkspaceLeaseManager;

function git(cwd: string, args: string[]): string {
  return execFileSync(
    'git',
    [
      '-c', 'user.name=KC Test',
      '-c', 'user.email=kc@test.local',
      '-c', 'commit.gpgsign=false',
      '-c', 'core.autocrlf=false',
      ...args,
    ],
    { cwd, encoding: 'utf8' },
  );
}

function write(root: string, relative: string, content: string): void {
  const full = path.join(root, relative);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, 'utf-8');
}

function newManager(options: { git?: GitRunner } = {}): WorkspaceLeaseManager {
  return new WorkspaceLeaseManager({
    workspaceRoot: workspace,
    worktreeRoot,
    ...(options.git ? { git: options.git } : {}),
  });
}

beforeEach(() => {
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'kc-lease-repo-'));
  worktreeRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'kc-lease-wt-'));
  git(workspace, ['init', '-q', '-b', 'main']);
  // Worktree checkouts must preserve the exact bytes the tests compare.
  git(workspace, ['config', 'core.autocrlf', 'false']);
  write(workspace, 'src/a.ts', 'export const a = 1;\n');
  write(workspace, 'README.md', 'hello\n');
  git(workspace, ['add', '-A']);
  git(workspace, ['commit', '-q', '-m', 'baseline']);
  manager = newManager();
});

afterEach(() => {
  for (const dir of [workspace, worktreeRoot]) {
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {
      /* best-effort */
    }
  }
});

describe('parsePorcelainPaths', () => {
  it('extracts modified, added, deleted and renamed paths', () => {
    const output = [
      ' M src/a.ts',
      '?? src/new.ts',
      ' D old.ts',
      'R  old-name.ts -> new-name.ts',
      '',
    ].join('\n');
    expect(parsePorcelainPaths(output)).toEqual([
      'new-name.ts',
      'old-name.ts',
      'old.ts',
      'src/a.ts',
      'src/new.ts',
    ]);
  });
});

describe('WorkspaceLeaseManager', () => {
  it('creates an isolated detached worktree for a writing lease', async () => {
    const lease = await manager.acquire({
      jobId: 'job-a',
      ownerToken: 'owner-a',
      mode: 'worktree',
      baselineDigest: (await manager.captureParentDigest()).digest,
    });

    expect(lease.mode).toBe('worktree');
    expect(lease.worktreePath).toBeTruthy();
    expect(fs.existsSync(lease.worktreePath!)).toBe(true);
    expect(fs.readFileSync(path.join(lease.worktreePath!, 'src/a.ts'), 'utf-8')).toBe(
      'export const a = 1;\n',
    );
    // Detached HEAD: no branch is owned by the lease.
    const branch = await nodeGitRunner.run(['rev-parse', '--abbrev-ref', 'HEAD'], {
      cwd: lease.worktreePath!,
    });
    expect(branch.stdout.trim()).toBe('HEAD');
    await manager.release(lease.leaseId, 'owner-a');
  });

  it('refuses a non-Git workspace instead of falling back to a shared directory', async () => {
    const plain = fs.mkdtempSync(path.join(os.tmpdir(), 'kc-lease-plain-'));
    try {
      const plainManager = new WorkspaceLeaseManager({
        workspaceRoot: plain,
        worktreeRoot: path.join(worktreeRoot, 'plain'),
      });
      await expect(
        plainManager.acquire({ jobId: 'job-1', ownerToken: 'o', mode: 'worktree' }),
      ).rejects.toMatchObject({ code: 'not_a_git_repo' });
    } finally {
      fs.rmSync(plain, { recursive: true, force: true });
    }
  });

  it('keeps two leases writing the same relative path independent', async () => {
    const digest = (await manager.captureParentDigest()).digest;
    const a = await manager.acquire({ jobId: 'job-a', ownerToken: 'owner-a', mode: 'worktree', baselineDigest: digest });
    const b = await manager.acquire({ jobId: 'job-b', ownerToken: 'owner-b', mode: 'worktree', baselineDigest: digest });

    write(a.worktreePath!, 'src/a.ts', 'export const a = "A";\n');
    write(b.worktreePath!, 'src/a.ts', 'export const a = "B";\n');

    expect(fs.readFileSync(path.join(a.worktreePath!, 'src/a.ts'), 'utf-8')).toContain('"A"');
    expect(fs.readFileSync(path.join(b.worktreePath!, 'src/a.ts'), 'utf-8')).toContain('"B"');
    // The parent workspace is untouched by either lease.
    expect(fs.readFileSync(path.join(workspace, 'src/a.ts'), 'utf-8')).toBe('export const a = 1;\n');

    const patchA = await manager.producePatch(a);
    const patchB = await manager.producePatch(b);
    expect(patchA.files).toContain('src/a.ts');
    expect(patchB.files).toContain('src/a.ts');
    expect(patchA.patch).toContain('"A"');
    expect(patchB.patch).toContain('"B"');
    expect(patchA.patch).not.toContain('"B"');

    // Releasing A removes A's worktree only.
    await manager.release(a.leaseId, 'owner-a');
    expect(fs.existsSync(a.worktreePath!)).toBe(false);
    expect(fs.existsSync(b.worktreePath!)).toBe(true);
    expect(fs.readFileSync(path.join(b.worktreePath!, 'src/a.ts'), 'utf-8')).toContain('"B"');
    await manager.release(b.leaseId, 'owner-b');
  });

  it('includes tracked modifications and untracked files in the produced patch', async () => {
    const lease = await manager.acquire({ jobId: 'job-a', ownerToken: 'owner-a', mode: 'worktree' });
    write(lease.worktreePath!, 'src/a.ts', 'export const a = 2;\n');
    write(lease.worktreePath!, 'src/new.ts', 'export const n = 3;\n');

    const patch = await manager.producePatch(lease);
    expect(patch.files).toEqual(['src/a.ts', 'src/new.ts']);
    expect(patch.patch).toContain('diff --git a/src/a.ts b/src/a.ts');
    expect(patch.patch).toContain('src/new.ts');
    await manager.release(lease.leaseId, 'owner-a');
  });

  it('detects a parent workspace change since the lease was acquired', async () => {
    const lease = await manager.acquire({ jobId: 'job-a', ownerToken: 'owner-a', mode: 'worktree' });
    await expect(manager.checkMerge(lease)).resolves.toBe('ok');

    write(workspace, 'src/a.ts', 'export const a = 99;\n');
    await expect(manager.checkMerge(lease)).resolves.toBe('conflict');
    await manager.release(lease.leaseId, 'owner-a');
  });

  it('never copies parent dirty files unless explicitly authorized', async () => {
    write(workspace, 'src/a.ts', 'dirty parent content\n');

    const withoutCarry = await manager.acquire({
      jobId: 'job-a',
      ownerToken: 'owner-a',
      mode: 'worktree',
    });
    expect(fs.readFileSync(path.join(withoutCarry.worktreePath!, 'src/a.ts'), 'utf-8')).toBe(
      'export const a = 1;\n',
    );
    await manager.release(withoutCarry.leaseId, 'owner-a');

    const withCarry = await manager.acquire({
      jobId: 'job-b',
      ownerToken: 'owner-b',
      mode: 'worktree',
      carryDirtyPaths: ['src/a.ts'],
    });
    expect(fs.readFileSync(path.join(withCarry.worktreePath!, 'src/a.ts'), 'utf-8')).toBe(
      'dirty parent content\n',
    );
    await manager.release(withCarry.leaseId, 'owner-b');
  });

  it('refuses to carry a path outside the workspace', async () => {
    const lease = await manager.acquire({ jobId: 'job-a', ownerToken: 'owner-a', mode: 'worktree' });
    await expect(manager.copyPathsInto(lease, ['../outside.txt'])).rejects.toMatchObject({
      code: 'path_outside_workspace',
    });
    await manager.release(lease.leaseId, 'owner-a');
  });

  it('enforces owner-only release', async () => {
    const lease = await manager.acquire({ jobId: 'job-a', ownerToken: 'owner-a', mode: 'worktree' });
    await expect(manager.release(lease.leaseId, 'someone-else')).rejects.toMatchObject({
      code: 'lease_owner_mismatch',
    });
    expect(fs.existsSync(lease.worktreePath!)).toBe(true);
    await manager.release(lease.leaseId, 'owner-a');
    await expect(manager.release(lease.leaseId, 'owner-a')).resolves.toBe(false);
  });

  it('persists leases across manager instances and prunes git worktree metadata', async () => {
    const lease = await manager.acquire({ jobId: 'job-a', ownerToken: 'owner-a', mode: 'worktree' });

    const restarted = newManager();
    const listed = await restarted.list();
    expect(listed.map((entry) => entry.leaseId)).toContain(lease.leaseId);

    await restarted.release(lease.leaseId, 'owner-a');
    const worktrees = git(workspace, ['worktree', 'list', '--porcelain']);
    expect(worktrees).not.toContain(lease.worktreePath!);
  });

  it('reports orphaned leases instead of deleting unknown directories', async () => {
    const lease = await manager.acquire({ jobId: 'job-a', ownerToken: 'owner-a', mode: 'worktree' });
    fs.rmSync(lease.worktreePath!, { recursive: true, force: true });

    const { orphaned, active } = await manager.reconcile();
    expect(active).toEqual([]);
    expect(orphaned.map((entry) => entry.leaseId)).toEqual([lease.leaseId]);
    // The registry still knows it; nothing was silently cleaned.
    expect((await manager.list()).map((entry) => entry.leaseId)).toContain(lease.leaseId);
    await expect(manager.release(lease.leaseId, 'owner-a')).resolves.toBe(true);
  });

  it('supports a shared read-only lease without creating a worktree', async () => {
    const lease = await manager.acquire({ jobId: 'job-inspect', ownerToken: 'owner-a', mode: 'shared_readonly' });
    expect(lease.mode).toBe('shared_readonly');
    expect(lease.worktreePath).toBeNull();
    await expect(manager.producePatch(lease)).rejects.toMatchObject({ code: 'worktree_missing' });
    await manager.release(lease.leaseId, 'owner-a');
  });

  it('blocks instead of degrading when worktree creation fails', async () => {
    const failingGit: GitRunner = {
      run: async (args, options) => {
        if (args[0] === 'worktree' && args[1] === 'add') {
          return { code: 1, stdout: '', stderr: 'worktree add denied' };
        }
        return nodeGitRunner.run(args, options);
      },
    };
    const failing = newManager({ git: failingGit });
    await expect(
      failing.acquire({ jobId: 'job-a', ownerToken: 'owner-a', mode: 'worktree' }),
    ).rejects.toBeInstanceOf(WorkspaceLeaseError);
    await expect(
      failing.acquire({ jobId: 'job-a', ownerToken: 'owner-a', mode: 'worktree' }),
    ).rejects.toMatchObject({ code: 'worktree_create_failed' });
    // No lease was registered for the failed attempt.
    expect(await failing.list()).toEqual([]);
  });

  it('rejects unsafe job ids before touching the filesystem', async () => {
    await expect(
      manager.acquire({ jobId: '../escape', ownerToken: 'owner-a', mode: 'worktree' }),
    ).rejects.toMatchObject({ code: 'invalid_lease_id' });
  });

  it('merges a lease patch into an unchanged parent without touching index or HEAD', async () => {
    const lease = await manager.acquire({ jobId: 'job-a', ownerToken: 'owner-a', mode: 'worktree' });
    write(lease.worktreePath!, 'src/a.ts', 'export const a = 2;\n');
    write(lease.worktreePath!, 'src/new.ts', 'export const n = 3;\n');

    const headBefore = git(workspace, ['rev-parse', 'HEAD']).trim();
    const merge = await manager.mergeToParent(lease);

    expect(merge.applied).toBe(true);
    expect(merge.files).toEqual(['src/a.ts', 'src/new.ts']);
    expect(fs.readFileSync(path.join(workspace, 'src/a.ts'), 'utf-8')).toBe('export const a = 2;\n');
    expect(fs.readFileSync(path.join(workspace, 'src/new.ts'), 'utf-8')).toBe('export const n = 3;\n');
    // Delivery never commits and never stages into the user's index.
    expect(git(workspace, ['rev-parse', 'HEAD']).trim()).toBe(headBefore);
    expect(git(workspace, ['diff', '--cached', '--name-only']).trim()).toBe('');
    await manager.release(lease.leaseId, 'owner-a');
  });

  it('refuses to merge after the parent workspace changed', async () => {
    const lease = await manager.acquire({ jobId: 'job-a', ownerToken: 'owner-a', mode: 'worktree' });
    write(lease.worktreePath!, 'src/a.ts', 'child version\n');
    write(workspace, 'README.md', 'parent moved on\n');

    await expect(manager.mergeToParent(lease)).rejects.toMatchObject({
      code: 'workspace_conflict',
    });
    expect(fs.readFileSync(path.join(workspace, 'src/a.ts'), 'utf-8')).toBe('export const a = 1;\n');
    await manager.release(lease.leaseId, 'owner-a');
  });

  it('rejects a merge without explicit authorization', async () => {
    const lease = await manager.acquire({ jobId: 'job-a', ownerToken: 'owner-a', mode: 'worktree' });
    write(lease.worktreePath!, 'src/a.ts', 'child version\n');
    await expect(manager.mergeToParent(lease, { authorized: false })).rejects.toMatchObject({
      code: 'merge_failed',
    });
    await manager.release(lease.leaseId, 'owner-a');
  });

  it('refuses the second of two same-baseline merges once the parent changed', async () => {
    const digest = (await manager.captureParentDigest()).digest;
    const a = await manager.acquire({ jobId: 'job-a', ownerToken: 'owner-a', mode: 'worktree', baselineDigest: digest });
    const b = await manager.acquire({ jobId: 'job-b', ownerToken: 'owner-b', mode: 'worktree', baselineDigest: digest });
    write(a.worktreePath!, 'src/a.ts', 'version A\n');
    write(b.worktreePath!, 'src/a.ts', 'version B\n');

    await expect(manager.mergeToParent(a)).resolves.toMatchObject({ applied: true });
    await expect(manager.mergeToParent(b)).rejects.toMatchObject({ code: 'workspace_conflict' });
    expect(fs.readFileSync(path.join(workspace, 'src/a.ts'), 'utf-8')).toBe('version A\n');

    await manager.release(a.leaseId, 'owner-a');
    await manager.release(b.leaseId, 'owner-b');
  });

  it('reports a no-op merge when the lease produced no changes', async () => {
    const lease = await manager.acquire({ jobId: 'job-a', ownerToken: 'owner-a', mode: 'worktree' });
    const merge = await manager.mergeToParent(lease);
    expect(merge).toMatchObject({ applied: false, files: [] });
    await manager.release(lease.leaseId, 'owner-a');
  });
});
