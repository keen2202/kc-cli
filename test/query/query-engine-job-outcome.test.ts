// JT-05/JT-06 integration: a real QueryEngine produces exactly one versioned
// JobOutcome per job, and required checks run through the controlled-command
// boundary (here with a MockShell, so no OS process is spawned).

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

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
    statusCode?: number;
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
import { exitCodeForJobOutcome } from '../../src/query/JobOutcome';
import { MockShell, MockFileSystem } from '../../src/services/execution-env-mock';
import type { ExecutionEnv } from '../../src/services/execution-env';
import type { JobOutcome } from '../../src/query/protocol';
import { tool as FileWriteTool } from '../../src/tools/FileWriteTool/index';
import { JobLedger } from '../../src/state/job-ledger';

let root: string;
let ledgerRoot: string;
let shell: MockShell;

function setStream(events: LLMStreamEvent[]): void {
  mockStreamChatRef.factory = async function* () {
    for (const event of events) yield event;
  };
}

function mockEnv(): ExecutionEnv {
  return {
    fs: new MockFileSystem(),
    shell,
    cwd: root,
  } as unknown as ExecutionEnv;
}

function createEngine(overrides: Record<string, unknown> = {}): QueryEngine {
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
    [FileWriteTool],
    { jobExecutionEnv: mockEnv() },
  );
}

async function collect(engine: QueryEngine, message: string): Promise<any[]> {
  const events: any[] = [];
  for await (const event of engine.submitMessage(message)) events.push(event);
  return events;
}

function outcomes(events: any[]): JobOutcome[] {
  return events.filter((event) => event.type === 'agent:job_outcome').map((event) => event.outcome);
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'kc-engine-job-'));
  // The ledger is runtime-owned user data: outside the observed workspace.
  ledgerRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'kc-engine-ledger-'));
  fs.writeFileSync(path.join(root, 'a.ts'), 'export const a = 1;\n', 'utf-8');
  shell = new MockShell();
  shell.setDefault({ stdout: 'Tests  3 passed (3)', stderr: '', exitCode: 0, status: 'completed' });
  resetState();
  initializeState({ cwd: root, permissionMode: 'default' });
  setStream([{ type: 'text_delta', text: 'Done.' }, { type: 'stop' }]);
});

afterEach(() => {
  // Completion fires a best-effort report write; on Windows the directory can
  // still be busy for a moment, so retry rather than failing the test there.
  for (const dir of [root, ledgerRoot]) {
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {
      /* best-effort cleanup */
    }
  }
  resetState();
});

describe('QueryEngine job outcome (JT-06)', () => {
  it('emits exactly one succeeded outcome for a read-only job that changed nothing', async () => {
    const engine = createEngine();
    const events = await collect(engine, 'Review the permission system. Do not modify any files.');

    const emitted = outcomes(events);
    expect(emitted).toHaveLength(1);
    const outcome = emitted[0]!;
    expect(outcome.status).toBe('succeeded');
    expect(outcome.stopReason).toBe('task_satisfied');
    expect(outcome.assurance).toBe('contract_checks');
    expect(outcome.modifiedFiles).toEqual([]);
    expect(exitCodeForJobOutcome(outcome)).toBe(0);

    // The versioned outcome is attached to the complete event too.
    const complete = events.find((event) => event.type === 'agent:complete');
    expect(complete?.outcome?.jobId).toBe(outcome.jobId);
    expect(outcome.jobId).toBe(engine.getActiveJobContract()?.jobId);
    // No mutating operation ran, so no content digest is claimed (and none is
    // fabricated): the job could not have delivered a different workspace.
    expect(outcome.workspaceDigest).toBe('unobserved');
    expect(outcome.evidenceComplete).toBe(true);
  });

  it('reports a must_change job that produced no net change as unresolved', async () => {
    const engine = createEngine();
    const events = await collect(engine, 'Fix the failing test in a.ts');
    const outcome = outcomes(events)[0]!;
    expect(outcome.status).toBe('unresolved');
    expect(outcome.stopReason).toBe('verification_missing');
    expect(exitCodeForJobOutcome(outcome)).toBe(1);
  });

  it('runs required checks and succeeds only when they actually pass', async () => {
    const engine = createEngine({
      jobCommands: [{ commandId: 'test', command: 'npm test' }],
      jobChecks: [{ id: 'tests', commandId: 'test', required: true }],
    });
    const events = await collect(engine, 'Review the permission system. Do not modify any files.');

    const outcome = outcomes(events)[0]!;
    expect(outcome.status).toBe('succeeded');
    expect(outcome.verification).toHaveLength(1);
    expect(outcome.verification[0]).toMatchObject({ checkId: 'tests', status: 'pass', exitCode: 0 });
    // The verification boundary may add a platform sandbox wrapper; the
    // approved command must still be the exact command inside that wrapper.
    expect(shell.executedCommands).toHaveLength(1);
    expect(shell.executedCommands[0]!.command).toContain('npm test');
  });

  it('retries a failing required check, then reports unresolved rather than success', async () => {
    shell.setDefault({ stdout: 'Tests  1 passed (1)', stderr: 'boom', exitCode: 1, status: 'completed' });
    const engine = createEngine({
      jobCommands: [{ commandId: 'test', command: 'npm test' }],
      jobChecks: [{ id: 'tests', commandId: 'test', required: true }],
      patchGuarantee: { enabled: false, maxVerificationRetries: 2 },
    });
    const events = await collect(engine, 'Review the permission system. Do not modify any files.');

    const outcome = outcomes(events)[0]!;
    expect(outcome.status).toBe('unresolved');
    expect(outcome.stopReason).toBe('verification_failed');
    expect(outcome.assurance).toBe('none');
    // Two bounded attempts, never an unbounded retry loop.
    expect(shell.executedCommands).toHaveLength(2);
  });

  it('does not run required checks for a job that exhausted its turn budget', async () => {
    // Pin the CLI-level turn cap so the complexity estimator cannot raise it.
    initializeState({ cwd: root, permissionMode: 'default', maxTurns: 1 });
    const engine = createEngine({
      maxTurns: 1,
      jobCommands: [{ commandId: 'test', command: 'npm test' }],
      jobChecks: [{ id: 'tests', commandId: 'test', required: true }],
    });
    const events = await collect(engine, 'Fix the failing test in a.ts');

    const outcome = outcomes(events)[0]!;
    expect(outcome.status).toBe('unresolved');
    expect(outcome.stopReason).toBe('max_turns');
    expect(shell.executedCommands).toHaveLength(0);
  });

  it('blocks an inspect job that tries to write, and still reports the delivered bytes', async () => {
    let call = 0;
    mockStreamChatRef.factory = async function* () {
      call += 1;
      if (call === 1) {
        yield {
          type: 'tool_use',
          toolCall: {
            id: 'call-1',
            toolName: 'FileWrite',
            input: { path: path.join(root, 'proof.txt'), content: 'should not exist' },
          },
        };
        yield { type: 'stop' };
        return;
      }
      yield { type: 'text_delta', text: 'Done.' };
      yield { type: 'stop' };
    };

    const engine = createEngine({ maxTurns: 4 });
    const events = await collect(engine, 'Review the permission system. Do not modify any files.');

    expect(fs.existsSync(path.join(root, 'proof.txt'))).toBe(false);
    const outcome = outcomes(events)[0]!;
    expect(outcome.status).toBe('succeeded');
    expect(outcome.modifiedFiles).toEqual([]);
  });

  it('persists a checkpoint and exactly one outcome to the durable ledger', async () => {
    let call = 0;
    mockStreamChatRef.factory = async function* () {
      call += 1;
      if (call === 1) {
        yield {
          type: 'tool_use',
          toolCall: {
            id: 'call-1',
            toolName: 'FileWrite',
            input: { path: path.join(root, 'proof.txt'), content: 'x' },
          },
        };
        yield { type: 'stop' };
        return;
      }
      yield { type: 'text_delta', text: 'Done.' };
      yield { type: 'stop' };
    };

    const engine = createEngine({ maxTurns: 4 });
    const events = await collect(engine, 'Review the permission system. Do not modify any files.');
    const outcome = outcomes(events)[0]!;

    const ledger = new JobLedger({
      workspaceRoot: root,
      rootDir: ledgerRoot,
    });
    const read = await ledger.read(outcome.jobId);
    expect(read.contract?.jobId).toBe(outcome.jobId);
    expect(read.checkpoints.length).toBeGreaterThanOrEqual(1);
    expect(read.outcome?.jobId).toBe(outcome.jobId);
    expect(read.outcome?.status).toBe(outcome.status);
  });

  it('keeps the job outcome unchanged when experiment telemetry throws', async () => {
    let telemetryCalls = 0;
    let initCalls = 0;
    let getAssignmentsCalls = 0;
    const runtime = {
      initialize: () => { initCalls += 1; },
      getAssignments: () => { getAssignmentsCalls += 1; return []; },
      resolveRuntimePolicy: (value: unknown) => ({ source: 'baseline', value }),
      resolvePromptSurface: (_name: string, base: unknown) => ({ source: 'baseline', value: base }),
      recordRunOutcome: async () => {
        telemetryCalls += 1;
        throw new Error('telemetry sink unavailable');
      },
    };

    const engine = new QueryEngine(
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
      },
      [],
      { experimentRuntime: runtime as never },
    );

    const events = await collect(engine, 'Review the permission system. Do not modify any files.');
    const outcome = outcomes(events)[0]!;
    expect(outcome.status).toBe('succeeded');

    // Telemetry is fire-and-forget; wait for the attempted write.
    for (let i = 0; i < 50 && telemetryCalls === 0; i++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(telemetryCalls).toBe(1);
    // A failing sink must not surface as a job failure event.
    expect(events.some((event) => event.type === 'agent:job_outcome' && event.outcome.status !== 'succeeded')).toBe(false);
  });
});
