// JT-07 (JTR-SPEC §5.5): append/undo pre-image, hash-bound undo, conflict and
// path re-validation. Uses the real FileWrite/FileRestore tools and a real
// temporary filesystem; only the read-error case swaps a read-only proxy.

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createLocalExecutionEnv } from '../../src/services/execution-env-local';
import type { ExecutionEnv } from '../../src/services/execution-env';
import {
  FileOperationJournal,
  hashFileContent,
} from '../../src/state/file-operation-journal';
import { tool as FileWriteTool } from '../../src/tools/FileWriteTool/index';
import { tool as FileRestoreTool } from '../../src/tools/FileRestoreTool/index';

function makeContext(cwd: string, journal: FileOperationJournal, env?: ExecutionEnv): any {
  return {
    cwd,
    abortController: new AbortController(),
    permissions: { mode: 'auto', rules: [], bypassEnabled: false },
    env: env ?? createLocalExecutionEnv(cwd),
    journal,
  };
}

/** Write via FileWriteTool and mirror QueryEngine's journal recording. */
async function writeAndJournal(
  cwd: string,
  journal: FileOperationJournal,
  input: { path: string; content: string; append?: boolean },
  env?: ExecutionEnv,
): Promise<any> {
  const res: any = await FileWriteTool.call(input, makeContext(cwd, journal, env));
  expect(res.isError).toBeFalsy();
  const m = res.metadata;
  journal.record({
    filePath: m.path,
    operation: 'write',
    oldContent: (m.oldContent ?? null) as string | null,
    newContent: (m.newContent ?? null) as string | null,
    backupPath: (m.backupPath ?? null) as string | null,
    jobId: 'job-1',
    agentId: 'agent-1',
    operationId: 'op-1',
  });
  return res;
}

describe('FileWrite append pre-image (JT-07)', () => {
  let tmpDir: string;
  let journal: FileOperationJournal;

  beforeEach(async () => {
    tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'jtr-append-'));
    journal = new FileOperationJournal();
  });

  afterEach(async () => {
    await fs.promises.rm(tmpDir, { recursive: true, force: true });
  });

  it('records the full pre- and post-image when appending to an existing file', async () => {
    const target = path.join(tmpDir, 'existing.txt');
    await fs.promises.writeFile(target, 'original\n', 'utf-8');

    const res = await writeAndJournal(tmpDir, journal, {
      path: 'existing.txt',
      content: 'appended\n',
      append: true,
    });

    expect(res.metadata.oldContent).toBe('original\n');
    expect(res.metadata.newContent).toBe('original\nappended\n');
    expect(res.metadata.existedBefore).toBe(true);
    expect(res.metadata.size).toBe('original\nappended\n'.length);
    expect(res.metadata.payloadSize).toBe('appended\n'.length);

    const entry = journal.last()!;
    expect(entry.oldHash).toBe(hashFileContent('original\n'));
    expect(entry.newHash).toBe(hashFileContent('original\nappended\n'));
    expect(entry.jobId).toBe('job-1');
    expect(entry.agentId).toBe('agent-1');
    expect(entry.operationId).toBe('op-1');
  });

  it('undo of an append restores the original file instead of deleting it', async () => {
    const target = path.join(tmpDir, 'existing.txt');
    await fs.promises.writeFile(target, 'original\n', 'utf-8');
    await writeAndJournal(tmpDir, journal, {
      path: 'existing.txt',
      content: 'appended\n',
      append: true,
    });

    const res: any = await FileRestoreTool.call({ action: 'undo-last' }, makeContext(tmpDir, journal));

    expect(res.isError).toBeFalsy();
    expect(await fs.promises.readFile(target, 'utf-8')).toBe('original\n');
  });

  it('distinguishes an empty existing file from a missing one', async () => {
    const empty = path.join(tmpDir, 'empty.txt');
    await fs.promises.writeFile(empty, '', 'utf-8');

    const res = await writeAndJournal(tmpDir, journal, {
      path: 'empty.txt',
      content: 'first\n',
      append: true,
    });
    expect(res.metadata.oldContent).toBe('');
    expect(res.metadata.newContent).toBe('first\n');

    await FileRestoreTool.call({ action: 'undo-last' }, makeContext(tmpDir, journal));
    expect(fs.existsSync(empty)).toBe(true);
    expect(await fs.promises.readFile(empty, 'utf-8')).toBe('');
  });

  it('records null for a new file and undo removes it again', async () => {
    const res = await writeAndJournal(tmpDir, journal, {
      path: 'brand-new.txt',
      content: 'created\n',
      append: true,
    });
    expect(res.metadata.oldContent).toBeNull();
    expect(res.metadata.newContent).toBe('created\n');

    await FileRestoreTool.call({ action: 'undo-last' }, makeContext(tmpDir, journal));
    expect(fs.existsSync(path.join(tmpDir, 'brand-new.txt'))).toBe(false);
  });

  it('aborts before writing when the pre-image cannot be read', async () => {
    const target = path.join(tmpDir, 'unreadable.txt');
    await fs.promises.writeFile(target, 'must stay\n', 'utf-8');

    const env = createLocalExecutionEnv(tmpDir);
    const brokenEnv: ExecutionEnv = {
      ...env,
      fs: new Proxy(env.fs, {
        get(base, prop, receiver) {
          if (prop === 'readFile') {
            return async (filePath: string, encoding?: string) => {
              if (filePath === target) throw new Error('EACCES: permission denied');
              return base.readFile(filePath, encoding);
            };
          }
          const value = Reflect.get(base, prop, receiver);
          return typeof value === 'function' ? value.bind(base) : value;
        },
      }),
    };

    const res: any = await FileWriteTool.call(
      { path: 'unreadable.txt', content: 'should not land', append: true },
      makeContext(tmpDir, journal, brokenEnv),
    );

    expect(res.isError).toBe(true);
    expect(res.message).toContain('Failed to read');
    expect(await fs.promises.readFile(target, 'utf-8')).toBe('must stay\n');
    expect(journal.size()).toBe(0);
  });
});

describe('Undo conflict detection (JT-07)', () => {
  let tmpDir: string;
  let journal: FileOperationJournal;

  beforeEach(async () => {
    tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'jtr-undo-conflict-'));
    journal = new FileOperationJournal();
  });

  afterEach(async () => {
    await fs.promises.rm(tmpDir, { recursive: true, force: true });
  });

  it('refuses to undo over a user edit that happened after the write', async () => {
    const target = path.join(tmpDir, 'a.txt');
    await fs.promises.writeFile(target, 'original', 'utf-8');
    await writeAndJournal(tmpDir, journal, { path: 'a.txt', content: 'agent edit' });
    await fs.promises.writeFile(target, 'user edit', 'utf-8');

    const res: any = await FileRestoreTool.call({ action: 'undo-last' }, makeContext(tmpDir, journal));

    expect(res.isError).toBe(true);
    expect(res.message).toContain('file changed after the recorded operation');
    expect(await fs.promises.readFile(target, 'utf-8')).toBe('user edit');
    // A refused undo must not append a bogus restore entry.
    expect(journal.size()).toBe(1);
  });

  it('refuses restore when the latest post-image no longer matches', async () => {
    const target = path.join(tmpDir, 'b.txt');
    await fs.promises.writeFile(target, 'base', 'utf-8');
    await writeAndJournal(tmpDir, journal, { path: 'b.txt', content: 'edit1' });
    await writeAndJournal(tmpDir, journal, { path: 'b.txt', content: 'edit2' });
    await fs.promises.writeFile(target, 'external', 'utf-8');

    const res: any = await FileRestoreTool.call(
      { action: 'restore', file: 'b.txt' },
      makeContext(tmpDir, journal),
    );

    expect(res.isError).toBe(true);
    expect(res.message).toContain('restore of b.txt');
    expect(await fs.promises.readFile(target, 'utf-8')).toBe('external');
    expect(journal.size()).toBe(2);
  });

  it('refuses an undo target outside the job workspace', async () => {
    const outsideDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'jtr-outside-'));
    const outsideFile = path.join(outsideDir, 'secret.txt');
    await fs.promises.writeFile(outsideFile, 'outside', 'utf-8');
    try {
      journal.record({
        filePath: outsideFile,
        operation: 'write',
        oldContent: 'before',
        newContent: 'outside',
      });

      const res: any = await FileRestoreTool.call({ action: 'undo-last' }, makeContext(tmpDir, journal));

      expect(res.isError).toBe(true);
      expect(res.message).toContain('outside the job workspace');
      expect(await fs.promises.readFile(outsideFile, 'utf-8')).toBe('outside');
    } finally {
      await fs.promises.rm(outsideDir, { recursive: true, force: true });
    }
  });

  it('refuses to auto-undo a protected path without an explicit file target', async () => {
    const envFile = path.join(tmpDir, '.env');
    await fs.promises.writeFile(envFile, 'TOKEN=new', 'utf-8');
    journal.record({
      filePath: envFile,
      operation: 'write',
      oldContent: 'TOKEN=old',
      newContent: 'TOKEN=new',
    });

    const res: any = await FileRestoreTool.call({ action: 'undo-last' }, makeContext(tmpDir, journal));

    expect(res.isError).toBe(true);
    expect(res.message).toContain('protected path');
    expect(await fs.promises.readFile(envFile, 'utf-8')).toBe('TOKEN=new');
  });

  it('refuses when the journal target is now a directory', async () => {
    const dirTarget = path.join(tmpDir, 'now-a-directory');
    await fs.promises.mkdir(dirTarget);
    journal.record({
      filePath: dirTarget,
      operation: 'write',
      oldContent: null,
      newContent: 'not a real file',
    });

    const res: any = await FileRestoreTool.call({ action: 'undo-last' }, makeContext(tmpDir, journal));

    expect(res.isError).toBe(true);
    expect(res.message).toContain('not a regular file');
  });

  it('supports a re-undoable chain and an explicit baseline restore', async () => {
    const target = path.join(tmpDir, 'chain.txt');
    await fs.promises.writeFile(target, 's1', 'utf-8');
    await writeAndJournal(tmpDir, journal, { path: 'chain.txt', content: 's2' });
    await writeAndJournal(tmpDir, journal, { path: 'chain.txt', content: 's3' });

    const first: any = await FileRestoreTool.call({ action: 'undo-last' }, makeContext(tmpDir, journal));
    expect(first.isError).toBeFalsy();
    expect(await fs.promises.readFile(target, 'utf-8')).toBe('s2');

    // The undo itself is journaled, so the next undo re-applies s3.
    const second: any = await FileRestoreTool.call({ action: 'undo-last' }, makeContext(tmpDir, journal));
    expect(second.isError).toBeFalsy();
    expect(await fs.promises.readFile(target, 'utf-8')).toBe('s3');

    const third: any = await FileRestoreTool.call({ action: 'undo-last' }, makeContext(tmpDir, journal));
    expect(third.isError).toBeFalsy();
    expect(await fs.promises.readFile(target, 'utf-8')).toBe('s2');

    const restored: any = await FileRestoreTool.call(
      { action: 'restore', file: 'chain.txt' },
      makeContext(tmpDir, journal),
    );
    expect(restored.isError).toBeFalsy();
    expect(await fs.promises.readFile(target, 'utf-8')).toBe('s1');
  });
});

describe('FileOperationJournal integrity (JT-07)', () => {
  it('computes SHA-256 hashes and preserves null vs empty', () => {
    const journal = new FileOperationJournal();
    const entry = journal.record({
      filePath: '/tmp/x',
      operation: 'write',
      oldContent: '',
      newContent: null,
    });

    expect(entry.oldHash).toBe(createHash('sha256').update('', 'utf-8').digest('hex'));
    expect(entry.newHash).toBeNull();
  });

  it('clear resets the sequence counter and drops all entries', () => {
    const journal = new FileOperationJournal();
    journal.record({ filePath: '/tmp/a', operation: 'write', oldContent: null, newContent: 'a' });
    journal.record({ filePath: '/tmp/b', operation: 'write', oldContent: null, newContent: 'b' });
    expect(journal.last()!.seq).toBe(2);

    journal.clear();
    expect(journal.size()).toBe(0);
    expect(journal.last()).toBeUndefined();

    const next = journal.record({
      filePath: '/tmp/c',
      operation: 'write',
      oldContent: null,
      newContent: 'c',
    });
    expect(next.seq).toBe(1);
  });
});
