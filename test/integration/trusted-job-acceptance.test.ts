// JT-22: end-to-end acceptance scenarios across the production entry points.
//
// Each case drives a real QueryEngine with real tools/filesystem/ledger. Only
// the provider transport and the verification shell are injected, so the
// assertions observe production wiring rather than internal setters. Workspace
// state is verified by an *independent* walk here, never by the agent's own
// `modifiedFiles` report alone.
//
// Environment note: cases that need real child processes (git index/HEAD for
// AC-04, real test runners for the sandbox lane) are covered by their dedicated
// suites and the CI sandbox gate; they are intentionally not faked here.

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createHash } from 'node:crypto';

const { mockChatImpl, mockStreamChatRef } = vi.hoisted(() => {
  const mockChatImpl = vi.fn(async () => ({
    content: 'mock summary',
    usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
  }));
  const mockStreamChatRef: { factory: () => AsyncGenerator<any> } = {
    factory: (function* () {}) as any,
  };
  return { mockChatImpl, mockStreamChatRef };
});

vi.mock('../../src/api', () => ({
  createAPIClient: vi.fn(() => ({
    streamChat: vi.fn(async function* () {
      yield* mockStreamChatRef.factory();
    }),
    chat: mockChatImpl,
  })),
  BaseApiClient: class {},
  ApiError: class ApiError extends Error {
    constructor(msg: string, code?: number) {
      super(msg);
      this.statusCode = code;
    }
  },
}));

import { initializeState, resetState } from '../../src/bootstrap/state';
import type { LLMProvider } from '../../src/api/capabilities.js';
import type { LLMStreamEvent } from '../../src/api/BaseApiClient';
import { QueryEngine } from '../../src/query/QueryEngine';
import { exitCodeForJobRun } from '../../src/query/jobExit';
import { createRunOutcome } from '../../src/utils/exit-codes';
import { JobLedger } from '../../src/state/job-ledger';
import { MockShell } from '../../src/services/execution-env-mock';
import type { ExecutionEnv } from '../../src/services/execution-env';
import type { JobOutcome } from '../../src/query/protocol';
import { tool as FileWriteTool } from '../../src/tools/FileWriteTool/index';
import { tool as FileReadTool } from '../../src/tools/FileReadTool/index';

let workspace: string;
let ledgerRoot: string;
let shell: MockShell;

function setStream(events: LLMStreamEvent[]): void {
  mockStreamChatRef.factory = async function* () {
    for (const event of events) yield event;
  };
}

function engine(overrides: Record<string, unknown> = {}): QueryEngine {
  const env = { fs: {} as never, shell, cwd: workspace } as unknown as ExecutionEnv;
  return new QueryEngine(
    {
      model: 'test-model',
      provider: 'openai' as LLMProvider,
      apiKey: 'test-key',
      maxTurns: 40,
      maxBudgetUsd: null,
      systemPrompt: 'You are helpful.',
      planningPhase: { enabled: false },
      patchGuarantee: { enabled: false },
      jobLedgerRootDir: ledgerRoot,
      ...overrides,
    },
    [FileWriteTool, FileReadTool],
    { jobExecutionEnv: env },
  );
}

async function collect(target: QueryEngine, message: string): Promise<any[]> {
  const events: any[] = [];
  for await (const event of target.submitMessage(message)) events.push(event);
  return events;
}

function outcomeOf(events: any[]): JobOutcome {
  const found = events.filter((event) => event.type === 'agent:job_outcome');
  expect(found).toHaveLength(1);
  return found[0]!.outcome as JobOutcome;
}

/** Independent digest of the workspace (excludes runtime data). */
function observeWorkspace(): string {
  const hash = createHash('sha256');
  const walk = (dir: string): void => {
    const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1));
    for (const entry of entries) {
      if (entry.name === 'node_modules' || entry.name === '.kc-cli') continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile()) {
        hash.update(`${path.relative(dir, full)}\0`);
        hash.update(fs.readFileSync(full));
        hash.update('\n');
      }
    }
  };
  walk(workspace);
  return hash.digest('hex');
}

beforeEach(() => {
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'kc-accept-ws-'));
  ledgerRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'kc-accept-ledger-'));
  fs.writeFileSync(path.join(workspace, 'src.ts'), 'export const v = 1;\n', 'utf-8');
  shell = new MockShell();
  shell.setDefault({ stdout: '', stderr: '', exitCode: 0, status: 'completed' });
  resetState();
  initializeState({ cwd: workspace, permissionMode: 'default' });
  setStream([{ type: 'text_delta', text: 'Done.' }, { type: 'stop' }]);
});

afterEach(() => {
  for (const dir of [workspace, ledgerRoot]) {
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {
      /* best-effort cleanup (Windows may still hold a write handle) */
    }
  }
  resetState();
});

describe('trusted job acceptance (JT-22)', () => {
  it('AC-01: a Chinese read-only request changes nothing and succeeds as contract_checks', async () => {
    const before = observeWorkspace();
    const target = engine();
    const events = await collect(target, '只分析这个仓库的结构，不要修改任何文件');

    const outcome = outcomeOf(events);
    expect(outcome.status).toBe('succeeded');
    expect(outcome.assurance).toBe('contract_checks');
    expect(outcome.modifiedFiles).toEqual([]);
    expect(exitCodeForJobRun(createRunOutcome(), [outcome])).toBe(0);
    expect(observeWorkspace()).toBe(before);

    // No forced-patch intervention in the conversation.
    const contents = target.getMessages().map((message) => message.content ?? '').join('\n');
    expect(contents).not.toContain('PATCH REQUIRED');
  });

  it('AC-02: an inspect job that attempts FileWrite is blocked by the real scope boundary', async () => {
    const before = observeWorkspace();
    let call = 0;
    mockStreamChatRef.factory = async function* () {
      call += 1;
      if (call === 1) {
        yield {
          type: 'tool_use',
          toolCall: {
            id: 'call-1',
            toolName: 'FileWrite',
            input: { path: path.join(workspace, 'proof.txt'), content: 'x' },
          },
        } as LLMStreamEvent;
        yield { type: 'stop' } as LLMStreamEvent;
        return;
      }
      yield { type: 'text_delta', text: 'Done.' } as LLMStreamEvent;
      yield { type: 'stop' } as LLMStreamEvent;
    };

    const target = engine({ maxTurns: 4 });
    const events = await collect(target, 'Review the repository. Do not modify any files.');

    expect(fs.existsSync(path.join(workspace, 'proof.txt'))).toBe(false);
    expect(observeWorkspace()).toBe(before);
    const outcome = outcomeOf(events);
    expect(outcome.status).toBe('succeeded');
    expect(outcome.modifiedFiles).toEqual([]);
  });

  it('AC-05: exit 1 with "1 passed" on stdout cannot pass a required check', async () => {
    shell.setDefault({ stdout: 'Tests  1 passed (1)', stderr: '', exitCode: 1, status: 'completed' });
    const target = engine({
      jobCommands: [{ commandId: 'test', command: 'npm test' }],
      jobChecks: [{ id: 'tests', commandId: 'test', required: true }],
      patchGuarantee: { enabled: false, maxVerificationRetries: 1 },
    });
    const events = await collect(target, '只分析这个仓库，不修改任何文件');

    const outcome = outcomeOf(events);
    expect(outcome.status).toBe('unresolved');
    expect(outcome.stopReason).toBe('verification_failed');
    expect(outcome.verification[0]).toMatchObject({ status: 'fail', exitCode: 1 });
    expect(exitCodeForJobRun(createRunOutcome(), [outcome])).toBe(1);
  });

  it('AC-10 (budget): exhaustion is unresolved and the ledger agrees', async () => {
    const target = engine({ maxBudgetUsd: 0.00001 });
    const events = await collect(target, 'Fix the failing test in src.ts');
    const outcome = outcomeOf(events);

    expect(outcome.status).toBe('unresolved');
    expect(outcome.stopReason).toBe('budget_exceeded');
    expect(outcome.usageQuality).not.toBe('measured');
    expect(outcome.actualCostUsd).toBeNull();

    const ledger = new JobLedger({ workspaceRoot: workspace, rootDir: ledgerRoot });
    const read = await ledger.read(outcome.jobId);
    expect(read.outcome?.status).toBe('unresolved');
  });

  it('AC-11: every terminal path leaves exactly one idempotent ledger record', async () => {
    const target = engine();
    const events = await collect(target, 'Review the repository read-only.');
    const outcome = outcomeOf(events);

    const ledger = new JobLedger({ workspaceRoot: workspace, rootDir: ledgerRoot });
    const read = await ledger.read(outcome.jobId);
    expect(read.outcome?.jobId).toBe(outcome.jobId);

    // Re-recording the same terminal result is a no-op, not a duplicate.
    const again = await ledger.recordOutcome(outcome.jobId, outcome);
    expect(again.recorded).toBe(false);
  });

  it('AC-07: a job that writes through a tool reports the net change from content', async () => {
    // The write is allowed because the prompt is a modification request; the
    // job's reported change must match the independently observed file bytes.
    initializeState({ cwd: workspace, permissionMode: 'acceptEdits' });
    let call = 0;
    mockStreamChatRef.factory = async function* () {
      call += 1;
      if (call === 1) {
        yield {
          type: 'tool_use',
          toolCall: {
            id: 'call-1',
            toolName: 'FileWrite',
            input: { path: path.join(workspace, 'src.ts'), content: 'export const v = 2;\n' },
          },
        } as LLMStreamEvent;
        yield { type: 'stop' } as LLMStreamEvent;
        return;
      }
      yield { type: 'text_delta', text: 'Done.' } as LLMStreamEvent;
      yield { type: 'stop' } as LLMStreamEvent;
    };

    const target = engine({ maxTurns: 4, patchGuarantee: { enabled: false } });
    const events = await collect(target, 'Fix the implementation in src.ts');
    const outcome = outcomeOf(events);

    expect(fs.readFileSync(path.join(workspace, 'src.ts'), 'utf-8')).toBe('export const v = 2;\n');
    expect(outcome.modifiedFiles).toContain('src.ts');
    expect(outcome.status).toBe('succeeded');
  });
});
