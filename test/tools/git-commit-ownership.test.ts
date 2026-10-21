// JT-04: explicit Git commits include only job-owned staged paths and refuse
// to mix pre-existing user index state. Uses a real temporary repository.

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { tool as GitTool } from '../../src/tools/GitTool/index';
import { createLocalExecutionEnv } from '../../src/services/execution-env-local';
import type { ToolUseContext } from '../../src/tools/protocol';

let repo: string;

function git(args: string[]): string {
  return execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();
}

function write(relative: string, content: string): string {
  const full = path.join(repo, relative);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, 'utf-8');
  return full;
}

function context(overrides: Record<string, unknown> = {}): ToolUseContext {
  return {
    cwd: repo,
    abortController: new AbortController(),
    permissions: {
      mode: 'auto',
      cwd: repo,
      toolName: '',
      input: {},
      alwaysDenyRules: [],
      alwaysAskRules: [],
      alwaysAllowRules: [],
      bypassPermissions: false,
    },
    env: createLocalExecutionEnv(repo),
    jobContract: {
      intent: 'modify',
      patchExpectation: 'must_change',
      workspaceRoot: repo,
      writablePaths: [],
    },
    jobModifiedFiles: [],
    jobPreexistingStagedFiles: [],
    ...overrides,
  } as unknown as ToolUseContext;
}

beforeEach(() => {
  repo = fs.mkdtempSync(path.join(os.tmpdir(), 'kc-git-commit-'));
  git(['init', '-q']);
  git(['config', 'user.email', 'kc@example.test']);
  git(['config', 'user.name', 'KC Test']);
  write('base.txt', 'base\n');
  git(['add', 'base.txt']);
  git(['commit', '-q', '-m', 'base']);
});

afterEach(() => {
  fs.rmSync(repo, { recursive: true, force: true });
});

describe('GitTool job-owned commit preflight (JT-04)', () => {
  it('commits only staged paths attributable to the current job', async () => {
    const jobFile = write('job.txt', 'job change\n');
    git(['add', 'job.txt']);

    const result = (await GitTool.call(
      { command: 'commit -m "job commit"', cwd: repo, timeout: 5 },
      context({ jobModifiedFiles: [jobFile] }),
    )) as any;

    expect(result.isError).toBe(false);
    expect(git(['rev-list', '--count', 'HEAD'])).toBe('2');
    expect(git(['show', '--name-only', '--format=', 'HEAD'])).toBe('job.txt');
  });

  it('refuses to commit when the user already had staged changes', async () => {
    write('user.txt', 'user staged\n');
    git(['add', 'user.txt']);
    const headBefore = git(['rev-parse', 'HEAD']);

    const result = (await GitTool.call(
      { command: 'commit -m "must not run"', cwd: repo, timeout: 5 },
      context({
        jobPreexistingStagedFiles: ['user.txt'],
        jobModifiedFiles: [path.join(repo, 'user.txt')],
      }),
    )) as any;

    expect(result.isError).toBe(true);
    expect(result.message).toContain('already had staged changes');
    expect(git(['rev-parse', 'HEAD'])).toBe(headBefore);
  });

  it('refuses a staged path not attributable to the job', async () => {
    write('user.txt', 'user staged\n');
    git(['add', 'user.txt']);
    const headBefore = git(['rev-parse', 'HEAD']);

    const result = (await GitTool.call(
      { command: 'commit -m "unowned"', cwd: repo, timeout: 5 },
      context({ jobModifiedFiles: [path.join(repo, 'job.txt')] }),
    )) as any;

    expect(result.isError).toBe(true);
    expect(result.message).toContain('not attributable');
    expect(git(['rev-parse', 'HEAD'])).toBe(headBefore);
  });

  it('rejects commit -a and hook-bypass flags', async () => {
    const headBefore = git(['rev-parse', 'HEAD']);
    const result = (await GitTool.call(
      { command: 'commit -am "unsafe"', cwd: repo, timeout: 5 },
      context(),
    )) as any;

    expect(result.isError).toBe(true);
    expect(result.message).toContain('unsafe flag');
    expect(git(['rev-parse', 'HEAD'])).toBe(headBefore);
  });
});
