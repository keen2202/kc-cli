// JT-03/JT-05: operator-approved required checks run end to end.
//
// A job contract may only reference commandIds the operator registered. The
// QueryEngine executes them through the controlled boundary (permission +
// sandbox policy + timeout) and the exit code becomes versioned evidence.

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const { streamFactory } = vi.hoisted(() => ({
  streamFactory: { current: (async function* () {}) as () => AsyncGenerator<any> },
}));

vi.mock('../../src/api', () => ({
  createAPIClient: vi.fn(() => ({
    streamChat: vi.fn(async function* () {
      yield* streamFactory.current();
    }),
    chat: vi.fn(async () => ({ content: 'mock', usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 } })),
  })),
  BaseApiClient: class {},
  ApiError: class ApiError extends Error {},
}));

import { initializeState, resetState } from '../../src/bootstrap/state';
import type { LLMProvider } from '../../src/api/capabilities.js';
import { QueryEngine } from '../../src/query/QueryEngine';
import type { JobOutcome } from '../../src/query/protocol';
import { JobLedger } from '../../src/state/job-ledger';

let workspace: string;
let ledgerRoot: string;

beforeEach(() => {
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'kc-required-checks-'));
  ledgerRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'kc-required-checks-ledger-'));
  process.env.KC_ALLOW_BYPASS = '1';
  process.env.KC_SANDBOX_FAIL_IF_NO_SANDBOX = 'false';
  initializeState({
    cwd: workspace,
    permissionMode: 'bypassPermissions',
    maxBudgetUsd: null,
  });
  streamFactory.current = async function* () {
    yield { type: 'text_delta', text: 'done' };
    yield { type: 'stop', usage: { inputTokens: 10, outputTokens: 2, totalTokens: 12 } };
  };
});

afterEach(() => {
  delete process.env.KC_ALLOW_BYPASS;
  resetState();
  for (const dir of [workspace, ledgerRoot]) {
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {
      /* best-effort */
    }
  }
});

function engine(options: {
  command: string;
  commandId?: string;
}): QueryEngine {
  return new QueryEngine(
    {
      model: 'test-model',
      provider: 'openai' as LLMProvider,
      apiKey: 'test-key',
      maxTurns: 4,
      maxBudgetUsd: null,
      systemPrompt: 'You are helpful.',
      planningPhase: { enabled: false },
      patchGuarantee: { enabled: false },
      jobLedgerRootDir: ledgerRoot,
      jobMode: 'inspect',
      jobCommands: [
        {
          commandId: options.commandId ?? 'unit-check',
          command: options.command,
          label: 'unit check',
        },
      ],
      jobChecks: [
        { id: 'check-1', commandId: options.commandId ?? 'unit-check', required: true },
      ],
      jobContractSuggestion: {
        intent: 'inspect',
        patchExpectation: 'must_not_change',
      },
      requireSandboxForVerification: false,
      sandboxFailIfNoSandbox: false,
    },
    [],
  );
}

async function runJob(target: QueryEngine): Promise<JobOutcome> {
  let outcome: JobOutcome | null = null;
  for await (const event of target.submitMessage('Verify the workspace. Do not modify any files.')) {
    if (event.type === 'agent:job_outcome') {
      outcome = (event as { outcome: JobOutcome }).outcome;
    }
  }
  if (!outcome) throw new Error('job did not emit an outcome');
  return outcome;
}

describe('required checks through the controlled boundary (JT-03/JT-05)', () => {
  it('records passing evidence and reports succeeded', async () => {
    const outcome = await runJob(engine({ command: 'node -e "process.exit(0)"' }));

    expect(outcome.status).toBe('succeeded');
    expect(outcome.evidenceComplete).toBe(true);
    expect(outcome.verification).toHaveLength(1);
    expect(outcome.verification[0]).toMatchObject({
      checkId: 'check-1',
      commandId: 'unit-check',
      status: 'pass',
      exitCode: 0,
    });
    expect(outcome.workspaceDigest).toMatch(/^sha256:/);

    // JT-08: the verification command's intent/observation are durable ledger
    // operations, including the same operationId bound into evidence.
    const ledger = new JobLedger({ workspaceRoot: workspace, rootDir: ledgerRoot });
    const read = await ledger.read(outcome.jobId);
    const operations = read.operations.filter((operation) => operation.kind === 'verification');
    expect(operations.length).toBeGreaterThanOrEqual(2);
    expect(operations.some((operation) => operation.state === 'running')).toBe(true);
    expect(operations.some((operation) => operation.state === 'unknown')).toBe(true);
    expect(
      operations.some((operation) => operation.operationId === outcome.verification[0]!.operationId),
    ).toBe(true);
    expect(JSON.stringify(operations)).not.toContain('process.exit(0)');
  });

  it('refuses to pass a check whose command exits non-zero', async () => {
    const outcome = await runJob(engine({ command: 'node -e "process.exit(1)"' }));

    expect(outcome.status).not.toBe('succeeded');
    expect(outcome.stopReason).toBe('verification_failed');
    expect(outcome.verification.length).toBeGreaterThanOrEqual(1);
    expect(outcome.verification.every((evidence) => evidence.status === 'fail')).toBe(true);
    expect(outcome.verification[0]).toMatchObject({
      checkId: 'check-1',
      exitCode: 1,
    });
  });

  it('rejects a check whose commandId was not approved', async () => {
    const target = new QueryEngine(
      {
        model: 'test-model',
        provider: 'openai' as LLMProvider,
        apiKey: 'test-key',
        maxTurns: 4,
        maxBudgetUsd: null,
        systemPrompt: 'You are helpful.',
        planningPhase: { enabled: false },
        patchGuarantee: { enabled: false },
        jobLedgerRootDir: ledgerRoot,
        jobMode: 'inspect',
        // The fixed plan references a command the operator never approved.
        jobChecks: [{ id: 'check-1', commandId: 'missing-command', required: true }],
        jobContractSuggestion: { intent: 'inspect' },
        requireSandboxForVerification: false,
        sandboxFailIfNoSandbox: false,
      },
      [],
    );

    let threw = false;
    try {
      for await (const _event of target.submitMessage('Verify the workspace.')) {
        // drain
      }
    } catch {
      threw = true;
    }
    expect(threw).toBe(true);
  });
});
