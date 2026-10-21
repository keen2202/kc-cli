// JT-05 (JTR-SPEC §5.4): workspace snapshots, net change, environment digests.
//
// Uses real temporary directories: the point is that content (not tool
// metadata, not mtime) decides identity.

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  captureWorkspaceSnapshot,
  computeWorkspaceDelta,
  computeWorkspaceDigest,
  digestEnvironment,
  hashContent,
  type WorkspaceSnapshot,
} from '../../src/services/workspace-snapshot';

let root: string;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'kc-ws-snapshot-'));
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

function write(relative: string, content: string): void {
  const full = path.join(root, relative);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, 'utf-8');
}

async function snap(): Promise<WorkspaceSnapshot> {
  return captureWorkspaceSnapshot(root);
}

describe('captureWorkspaceSnapshot', () => {
  it('reports adds, modifications, deletions and renames from content', async () => {
    write('src/a.ts', 'export const a = 1;\n');
    write('src/b.ts', 'export const b = 2;\n');
    write('README.md', 'hello\n');
    const baseline = await snap();

    write('src/a.ts', 'export const a = 42;\n'); // modified
    write('src/new.ts', 'export const n = 3;\n'); // added
    fs.rmSync(path.join(root, 'README.md')); // removed
    fs.renameSync(path.join(root, 'src/b.ts'), path.join(root, 'src/c.ts')); // renamed

    const current = await snap();
    const delta = computeWorkspaceDelta(baseline, current);

    expect(delta.added).toEqual(['src/c.ts', 'src/new.ts']);
    expect(delta.removed).toEqual(['README.md', 'src/b.ts']);
    expect(delta.modified).toEqual(['src/a.ts']);
    expect(delta.renamed).toEqual([{ from: 'src/b.ts', to: 'src/c.ts' }]);
    expect(delta.changed).toEqual(['README.md', 'src/a.ts', 'src/new.ts']);
    expect(delta.incomplete).toBe(false);
    expect(delta.baselineDigest).not.toBe(delta.currentDigest);
  });

  it('is content-addressed: rewriting identical bytes does not change the digest', async () => {
    write('src/a.ts', 'same bytes\n');
    const first = await snap();
    // Touch (rewrite identical content) — mtime changes, content does not.
    write('src/a.ts', 'same bytes\n');
    const second = await snap();
    expect(second.digest).toBe(first.digest);
    expect(computeWorkspaceDelta(first, second).changed).toEqual([]);
  });

  it('excludes VCS/dependency/runtime directories by default', async () => {
    write('src/a.ts', 'a\n');
    write('.git/HEAD', 'ref: refs/heads/main\n');
    write('node_modules/pkg/index.js', 'module.exports = 1;\n');
    write('.kc-cli/audit/x.jsonl', '{}\n');

    const snapshot = await snap();
    expect([...snapshot.files.keys()]).toEqual(['src/a.ts']);
  });

  it('honors a custom exclusion set and binds it into the digest', async () => {
    write('src/a.ts', 'a\n');
    write('dist/bundle.js', 'bundle\n');

    const withDist = await captureWorkspaceSnapshot(root);
    const withoutDist = await captureWorkspaceSnapshot(root, { exclude: ['dist'] });
    expect([...withDist.files.keys()]).toEqual(['dist/bundle.js', 'src/a.ts']);
    expect([...withoutDist.files.keys()]).toEqual(['src/a.ts']);
    expect(withDist.digest).not.toBe(withoutDist.digest);
  });

  it('records oversize files explicitly instead of dropping them', async () => {
    write('src/small.ts', 'small\n');
    write('src/big.bin', 'x'.repeat(64));
    const snapshot = await captureWorkspaceSnapshot(root, { maxFileBytes: 16 });

    const big = snapshot.files.get('src/big.bin');
    expect(big).toBeDefined();
    expect(big!.hash).toBe('oversize:64');
    expect(snapshot.truncated).toBe(true);
    expect(snapshot.skipped).toContain('src/big.bin');
  });

  it('marks truncated snapshots incomplete so a delta cannot claim authority', async () => {
    write('a.ts', 'a\n');
    write('b.ts', 'b\n');
    const baseline = await captureWorkspaceSnapshot(root, { maxFiles: 1 });
    expect(baseline.truncated).toBe(true);

    write('c.ts', 'c\n');
    const current = await captureWorkspaceSnapshot(root, { maxFiles: 1 });
    const delta = computeWorkspaceDelta(baseline, current);
    expect(delta.incomplete).toBe(true);
  });

  it('records symlinks by target, without following them', async () => {
    write('src/a.ts', 'a\n');
    try {
      fs.symlinkSync(path.join(root, 'src/a.ts'), path.join(root, 'src/link.ts'), 'file');
    } catch {
      return; // symlink creation is privileged on some Windows configurations
    }
    const snapshot = await snap();
    const link = snapshot.files.get('src/link.ts');
    expect(link?.kind).toBe('symlink');
    expect(link?.hash.startsWith('link:')).toBe(true);
  });

  it('fails rather than returning an empty digest for an unreadable root', async () => {
    const missing = path.join(root, 'does-not-exist');
    await expect(captureWorkspaceSnapshot(missing)).rejects.toThrow();
  });

  it('re-hashes observed writes instead of trusting unchanged metadata', async () => {
    write('a.ts', 'aaaa');
    const baseline = await snap();
    const oldHash = baseline.files.get('a.ts')!.hash;

    write('a.ts', 'bbbb');
    const stat = fs.statSync(path.join(root, 'a.ts'));
    // Simulate an editor restoring size+mtime while changing bytes.
    const forgedPrevious: WorkspaceSnapshot = {
      ...baseline,
      files: new Map([
        ['a.ts', { ...baseline.files.get('a.ts')!, size: stat.size, mtimeMs: stat.mtimeMs }],
      ]),
    };

    // The restricted fast path is allowed to reuse metadata; observed writes
    // must opt into rehash so the content hash is always recomputed.
    const cached = await captureWorkspaceSnapshot(root, { previous: forgedPrevious });
    expect(cached.files.get('a.ts')!.hash).toBe(oldHash);

    const reconciled = await captureWorkspaceSnapshot(root, {
      previous: forgedPrevious,
      rehash: ['a.ts'],
    });
    expect(reconciled.files.get('a.ts')!.hash).toBe(hashContent('bbbb'));
  });
});

describe('computeWorkspaceDigest', () => {
  it('is order independent and stable across snapshots', async () => {
    write('b.ts', 'b\n');
    write('a.ts', 'a\n');
    const first = await snap();
    const second = await snap();
    expect(second.digest).toBe(first.digest);
    expect(first.digest).toMatch(/^sha256:[0-9a-f]{64}$/);
  });

  it('changes when any tracked byte changes', () => {
    const base = new Map([
      ['a.ts', { path: 'a.ts', kind: 'file' as const, size: 1, hash: hashContent('a') }],
    ]);
    const changed = new Map([
      ['a.ts', { path: 'a.ts', kind: 'file' as const, size: 2, hash: hashContent('ab') }],
    ]);
    expect(computeWorkspaceDigest(base)).not.toBe(computeWorkspaceDigest(changed));
  });
});

describe('digestEnvironment', () => {
  const facts = {
    platform: 'win32',
    arch: 'x64',
    nodeVersion: 'v24.0.0',
    sandboxBackend: 'docker',
    commandIds: ['test', 'typecheck'],
  };

  it('is stable for the same facts regardless of command order', () => {
    expect(digestEnvironment(facts)).toBe(
      digestEnvironment({ ...facts, commandIds: ['typecheck', 'test'] }),
    );
  });

  it('changes when the sandbox backend, command ids or command definitions change', () => {
    const base = digestEnvironment(facts);
    expect(digestEnvironment({ ...facts, sandboxBackend: 'none' })).not.toBe(base);
    expect(digestEnvironment({ ...facts, commandIds: ['test'] })).not.toBe(base);
    expect(digestEnvironment({ ...facts, platform: 'linux' })).not.toBe(base);

    const approved = [{
      commandId: 'test',
      command: 'npm test',
      cwd: '/workspace',
      timeoutMs: 120_000,
      env: { A: '1', B: '2' },
    }];
    const withCommand = digestEnvironment({ ...facts, approvedCommands: approved });
    expect(digestEnvironment({ ...facts, approvedCommands: approved })).toBe(withCommand);
    expect(
      digestEnvironment({
        ...facts,
        approvedCommands: [{ ...approved[0]!, command: 'npm run test:ci' }],
      }),
    ).not.toBe(withCommand);
    expect(
      digestEnvironment({
        ...facts,
        approvedCommands: [{ ...approved[0]!, env: { A: '1', B: '3' } }],
      }),
    ).not.toBe(withCommand);
  });
});
