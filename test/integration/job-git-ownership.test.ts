// JT-04: job edits must not mutate the user's git index/HEAD.
//
// Drives the REAL QueryEngine + ToolExecutor + FileWrite tool against a real
// temporary git repository. Only the LLM transport, permission decision and
// sandbox backend are doubled (no real commits or host commands are needed).

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const { mockStreamChatRef } = vi.hoisted(() => ({
  mockStreamChatRef: { factory: (function* () {}) as any },
}));

vi.mock('../../src/api', () => ({
  createAPIClient: vi.fn(() => ({
    streamChat: vi.fn(async function* () { yield* mockStreamChatRef.factory(); }),
    chat: vi.fn(async () => ({
      content: 'mock',
      usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
    })),
  })),
  BaseApiClient: class {},
  ApiError: class ApiError extends Error {
    statusCode?: number;
    responseHeaders?: Record<string, string>;
    constructor(msg: string, code?: number, headers?: Record<string, string>) {
      super(msg); this.statusCode = code; this.responseHeaders = headers;
    }
  },
}));

vi.mock('../../src/services/compaction/functional', () => ({
  shouldCompact: vi.fn(() => false),
  microcompact: vi.fn((msgs: any) => ({ wasCompacted: false, messages: msgs, tokensSaved: 0 })),
  fullCompact: vi.fn(async (msgs: any) => ({ wasCompacted: false, messages: msgs, tokensSaved: 0 })),
  needsForceTruncation: vi.fn(() => false),
  forceTruncate: vi.fn((msgs: any) => ({ messages: msgs, tokensSaved: 0, wasCompacted: false })),
  MAX_CONSECUTIVE_AUTOCOMPACT_FAILURES: 3,
}));

vi.mock('../../src/utils/tokenEstimation', () => ({
  estimateMessageTokensArray: vi.fn(() => 1000),
  estimateTokens: vi.fn((text: string) => Math.ceil(text.length / 4)),
  estimateMessageTokens: vi.fn(() => 1000),
  calculateTokensSaved: vi.fn(() => 0),
}));

vi.mock('../../src/permissions/engine', () => ({
  hasPermissionsToUseTool: vi.fn(async () => ({ behavior: 'allow', message: 'auto-allowed' })),
  buildPermissionContext: vi.fn(() => ({
    mode: 'bypassPermissions', cwd: '/tmp', toolName: '', input: {},
    alwaysDenyRules: [], alwaysAskRules: [], alwaysAllowRules: [], bypassPermissions: true,
  })),
}));

vi.mock('../../src/services/sandbox/sandbox', () => {
  class MockSandboxManager {
    isAvailable = vi.fn(() => false);
    wrapCommand = vi.fn((cmd: string) => cmd);
    getBackendName = vi.fn(() => 'noop');
    shouldSandboxTool = vi.fn(() => 'run-unsandboxed');
  }
  return { SandboxManager: MockSandboxManager };
});

vi.mock('../../src/services/sandbox/sandbox-policy', () => ({
  mergeSandboxPolicy: vi.fn((p: any) => p), DEFAULT_SANDBOX_POLICY: {},
  getToolPolicy: vi.fn(() => null), shouldSandbox: vi.fn(() => 'run-unsandboxed'),
}));

vi.mock('../../src/services/sandbox/sandbox-profiles', () => ({
  BubblewrapSandbox: vi.fn().mockImplementation(() => ({ name: 'bubblewrap', isAvailable: vi.fn(() => false), wrapCommand: vi.fn((c: string) => c) })),
  SeccompSandbox: vi.fn().mockImplementation(() => ({ name: 'seccomp', isAvailable: vi.fn(() => false), wrapCommand: vi.fn((c: string) => c) })),
  NoopSandbox: vi.fn().mockImplementation(() => ({ name: 'noop', isAvailable: vi.fn(() => false), wrapCommand: vi.fn((c: string) => c) })),
}));

vi.mock('../../src/services/sandbox/sandbox-probe', () => ({
  SandboxProbe: vi.fn().mockImplementation(() => ({ runProbe: vi.fn(async () => ({ passed: true, issues: [] })) })),
}));

vi.mock('../../src/services/sandbox/sandbox-monitor', () => ({
  SandboxMonitor: vi.fn().mockImplementation(() => ({ start: vi.fn(), stop: vi.fn(), getMetrics: vi.fn(() => ({})) })),
}));

vi.mock('../../src/services/sandbox/sandbox-images', () => ({
  ImageManager: vi.fn().mockImplementation(() => ({ getBaseImage: vi.fn(() => null) })),
}));

import { initializeState } from '../../src/bootstrap/state';
import { QueryEngine } from '../../src/query/QueryEngine';
import { tool as FileWriteTool } from '../../src/tools/FileWriteTool/index';

function git(cwd: string, args: string[]): string {
  return execFileSync('git', ['-c', 'user.name=KC Test', '-c', 'user.email=kc@example.test', ...args], {
    cwd,
    encoding: 'utf8',
  }).trim();
}

function snapshot(cwd: string): { head: string; staged: string; status: string } {
  return {
    head: git(cwd, ['rev-parse', 'HEAD']),
    staged: git(cwd, ['diff', '--cached', '--name-status']),
    status: git(cwd, ['status', '--porcelain']),
  };
}

let repo: string;

beforeEach(async () => {
  repo = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'jtr-git-ownership-'));
  git(repo, ['init', '-q']);
  await fs.promises.writeFile(path.join(repo, 'base.txt'), 'base\n', 'utf-8');
  await fs.promises.writeFile(path.join(repo, 'user-staged.txt'), 'v1\n', 'utf-8');
  await fs.promises.writeFile(path.join(repo, 'user-unstaged.txt'), 'v1\n', 'utf-8');
  git(repo, ['add', '.']);
  git(repo, ['commit', '-q', '-m', 'base']);

  // User work present before the job starts.
  await fs.promises.writeFile(path.join(repo, 'user-staged.txt'), 'staged change\n', 'utf-8');
  git(repo, ['add', 'user-staged.txt']);
  await fs.promises.writeFile(path.join(repo, 'user-unstaged.txt'), 'unstaged change\n', 'utf-8');

  initializeState({ cwd: repo, permissionMode: 'default' });

  let call = 0;
  mockStreamChatRef.factory = async function* () {
    call++;
    if (call === 1) {
      // Planning phase: the model only plans; write tools are not executed.
      yield { type: 'text_delta', text: 'Here is my plan. Plan complete.' };
      yield { type: 'stop', usage: { inputTokens: 5, outputTokens: 5, totalTokens: 10 } };
      return;
    }
    if (call === 2) {
      yield {
        type: 'tool_use',
        toolCall: {
          id: 'call-write',
          toolName: 'FileWrite',
          input: { path: 'job-file.txt', content: 'job change\n' },
          status: 'completed',
        },
      };
      yield { type: 'stop', usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } };
      return;
    }
    yield { type: 'text_delta', text: 'done' };
    yield { type: 'stop', usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } };
  };
});

afterEach(async () => {
  await fs.promises.rm(repo, { recursive: true, force: true });
});

describe('JT-04 job git ownership', () => {
  it('writes the job file without touching the user index or HEAD', async () => {
    const before = snapshot(repo);

    const engine = new QueryEngine(
      {
        model: 'test-model',
        provider: 'anthropic',
        apiKey: 'test-key',
        maxTurns: 5,
        maxBudgetUsd: null,
        sandboxFailIfNoSandbox: false,
        noninteractiveAskPolicy: 'proceed',
      },
      [FileWriteTool],
    );

    for await (const _event of engine.submitMessage('fix the bug')) {
      // drain
    }

    expect(fs.existsSync(path.join(repo, 'job-file.txt'))).toBe(true);
    expect(await fs.promises.readFile(path.join(repo, 'job-file.txt'), 'utf-8')).toBe('job change\n');

    const after = snapshot(repo);
    expect(after.head).toBe(before.head);
    expect(after.staged).toBe(before.staged);
    // The only new status entry is the job's own untracked file.
    expect(after.status).toContain('?? job-file.txt');
    expect(after.status).toContain('M  user-staged.txt');
    expect(after.status).toContain(' M user-unstaged.txt');

    // No new commit was created by the engine.
    expect(git(repo, ['rev-list', '--count', 'HEAD'])).toBe('1');
  });
});
