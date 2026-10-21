// JT-05/JT-06: JobRuntime finalization — the deterministic boundary between
// "the loop ended" and "this job may be reported as succeeded".

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { JobRuntime } from '../../src/query/JobRuntime';
import { createJobContract, reviseJobContract } from '../../src/query/JobContract';
import { createCommandRegistry } from '../../src/executors/controlledCommand';
import type {
  ApprovedCommandSpec,
  ControlledCommandOutcome,
  ControlledCommandRequest,
} from '../../src/executors/controlledCommand';
import { captureWorkspaceSnapshot } from '../../src/services/workspace-snapshot';
import type { JobContract, JobOutcome } from '../../src/query/protocol';

let root: string;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'kc-job-runtime-'));
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

function write(relative: string, content: string): void {
  const full = path.join(root, relative);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, 'utf-8');
}

function contract(
  overrides: Partial<Parameters<typeof createJobContract>[0]> = {},
  approved: string[] = ['test'],
): JobContract {
  return createJobContract(
    {
      intent: 'modify',
      patchExpectation: 'must_change',
      workspaceRoot: root,
      baselineId: 'baseline-1',
      requiredChecks: [{ id: 'tests', commandId: 'test', required: true }],
      ...overrides,
    },
    {
      identity: { jobId: 'job-1', sessionId: 'session-1' },
      source: 'explicit',
      approvedCommandIds: new Set(approved),
    },
  );
}

const specs: ApprovedCommandSpec[] = [{ commandId: 'test', command: 'npm test' }];

function execution(overrides: Partial<ControlledCommandOutcome> = {}): ControlledCommandOutcome {
  return {
    operationId: 'op-1',
    commandId: 'test',
    origin: 'verification',
    command: 'npm test',
    cwd: root,
    status: 'completed',
    exitCode: 0,
    stdout: 'Tests  3 passed (3)',
    stderr: '',
    startedAt: 1,
    finishedAt: 2,
    sandboxed: false,
    ...overrides,
  };
}

interface Harness {
  runtime: JobRuntime;
  executions: ControlledCommandRequest[];
  persisted: JobOutcome[];
}

function harness(
  jobContract: JobContract,
  outcomes: ControlledCommandOutcome[] = [execution()],
  options: { persist?: (outcome: JobOutcome) => Promise<void> | void; registrySpecs?: ApprovedCommandSpec[] } = {},
): Harness {
  const executions: ControlledCommandRequest[] = [];
  const persisted: JobOutcome[] = [];
  const runtime = new JobRuntime({
    contract: jobContract,
    registry: createCommandRegistry(options.registrySpecs ?? specs, { workspaceRoot: root }),
    executeCommand: async (request) => {
      executions.push(request);
      const next = outcomes.shift();
      if (!next) throw new Error('unexpected verification execution');
      return { ...next, operationId: request.operationId ?? next.operationId };
    },
    captureSnapshot: () => captureWorkspaceSnapshot(root),
    sandboxBackend: 'fake',
    ...(options.persist
      ? { persistOutcome: options.persist }
      : { persistOutcome: (outcome: JobOutcome) => persisted.push(outcome) }),
  });
  return { runtime, executions, persisted };
}

describe('JobRuntime finalize', () => {
  it('succeeds an inspect job with no changes and all required checks passing', async () => {
    write('src/a.ts', 'unchanged\n');
    const { runtime } = harness(contract({ intent: 'inspect', patchExpectation: 'must_not_change' }));
    await runtime.ensureBaseline();
    await runtime.runRequiredChecks();

    const outcome = await runtime.finalize('task_satisfied');
    expect(outcome.status).toBe('succeeded');
    expect(outcome.stopReason).toBe('task_satisfied');
    expect(outcome.assurance).toBe('contract_checks');
    expect(outcome.modifiedFiles).toEqual([]);
    expect(outcome.verification).toHaveLength(1);
    expect(outcome.verification[0]).toMatchObject({ checkId: 'tests', status: 'pass', exitCode: 0 });
    expect(outcome.evidenceComplete).toBe(true);
  });

  it('reports a failing required check as unresolved with the failure reason preserved', async () => {
    write('src/a.ts', 'patched\n');
    const { runtime } = harness(contract(), [execution({ exitCode: 1, stdout: '1 passed' })]);
    await runtime.ensureBaseline();
    await runtime.runRequiredChecks();

    const outcome = await runtime.finalize('task_satisfied');
    expect(outcome.status).toBe('unresolved');
    expect(outcome.stopReason).toBe('verification_failed');
    expect(outcome.reasons).toContain('verification_failed');
    expect(outcome.assurance).toBe('none');
  });

  it('never upgrades a timed-out / empty / all-skipped check to verified', async () => {
    write('src/a.ts', 'patched\n');
    const timedOut = harness(contract(), [
      execution({ status: 'timed_out', exitCode: null, stdout: '' }),
    ]);
    await timedOut.runtime.ensureBaseline();
    await timedOut.runtime.runRequiredChecks();
    const timeoutOutcome = await timedOut.runtime.finalize('task_satisfied');
    expect(timeoutOutcome.status).toBe('unverified');
    expect(timeoutOutcome.reasons).toContain('verification_missing');

    write('src/b.ts', 'patched\n');
    const empty = harness(contract(), [execution({ stdout: 'No test files found' })]);
    await empty.runtime.ensureBaseline();
    await empty.runtime.runRequiredChecks();
    const emptyOutcome = await empty.runtime.finalize('task_satisfied');
    expect(emptyOutcome.status).toBe('unverified');

    const skipped = harness(contract(), [execution({ stdout: 'Tests  2 skipped (2)' })]);
    await skipped.runtime.ensureBaseline();
    await skipped.runtime.runRequiredChecks();
    const skippedOutcome = await skipped.runtime.finalize('task_satisfied');
    expect(skippedOutcome.status).toBe('unverified');
  });

  it('fails a must_not_change job that modified tracked bytes', async () => {
    write('src/a.ts', 'before\n');
    const { runtime } = harness(
      contract({ intent: 'inspect', patchExpectation: 'must_not_change', requiredChecks: [] }),
    );
    await runtime.ensureBaseline();
    write('src/a.ts', 'after\n');

    const outcome = await runtime.finalize('task_satisfied');
    expect(outcome.status).toBe('failed');
    expect(outcome.stopReason).toBe('scope_violation');
    expect(outcome.modifiedFiles).toEqual(['src/a.ts']);
  });

  it('does not invent a patch for a must_change job', async () => {
    write('src/a.ts', 'unchanged\n');
    const { runtime } = harness(contract({ requiredChecks: [] }));
    await runtime.ensureBaseline();
    const outcome = await runtime.finalize('task_satisfied');
    expect(outcome.status).toBe('unresolved');
    expect(outcome.reasons).toContain('verification_missing');
  });

  it('blocks a job whose required check is not in the runtime registry', async () => {
    write('src/a.ts', 'patched\n');
    const { runtime } = harness(
      contract([], ['test']),
      [execution()],
      { registrySpecs: [] },
    );
    await runtime.ensureBaseline();
    const result = await runtime.runRequiredChecks();
    expect(result).toBeNull();
    const outcome = await runtime.finalize('task_satisfied');
    expect(outcome.status).toBe('blocked');
    expect(outcome.stopReason).toBe('needs_input');
  });

  it('invalidates evidence when the workspace changes after verification', async () => {
    write('src/a.ts', 'before\n');
    const { runtime } = harness(contract());
    await runtime.ensureBaseline();
    await runtime.runRequiredChecks();
    write('src/a.ts', 'modified after verification\n');

    const outcome = await runtime.finalize('task_satisfied');
    expect(outcome.status).toBe('unverified');
    expect(outcome.reasons).toContain('verification_missing');
  });

  it('invalidates prior verification evidence when a steer advances the contract', async () => {
    write('src/a.ts', 'unchanged\n');
    const { runtime } = harness(contract());
    await runtime.ensureBaseline();
    await runtime.runRequiredChecks();
    expect(runtime.evidenceRecords).toHaveLength(1);

    const revised = reviseJobContract(
      runtime.contract,
      { patchExpectation: 'may_change' },
      { approvedCommandIds: new Set(['test']) },
    );
    runtime.reviseContract(revised);

    expect(runtime.contract.revision).toBe(2);
    expect(runtime.evidenceRecords).toHaveLength(0);
    const outcome = await runtime.finalize('task_satisfied');
    expect(outcome.status).toBe('unverified');
    expect(outcome.reasons).toContain('verification_missing');
  });

  it('maps cancellation to cancelled and keeps 130/143 semantics available', async () => {
    write('src/a.ts', 'x\n');
    const { runtime } = harness(contract({ requiredChecks: [] }));
    await runtime.ensureBaseline();
    const outcome = await runtime.finalize('sigterm');
    expect(outcome.status).toBe('cancelled');
    expect(outcome.stopReason).toBe('sigterm');
  });

  it('finalizes exactly once and persists a single record', async () => {
    write('src/a.ts', 'patched\n');
    const { runtime, persisted, executions } = harness(contract());
    await runtime.ensureBaseline();
    await runtime.runRequiredChecks();

    const first = await runtime.finalize('task_satisfied');
    const second = await runtime.finalize('task_satisfied');
    expect(second).toBe(first);
    expect(persisted).toHaveLength(1);
    expect(executions).toHaveLength(1);
  });

  it('demotes success when the critical outcome write fails', async () => {
    const { runtime } = harness(contract(), [execution()], {
      persist: () => {
        throw new Error('disk full');
      },
    });
    await runtime.ensureBaseline();
    write('src/a.ts', 'patched after baseline\n');
    await runtime.runRequiredChecks();

    const outcome = await runtime.finalize('task_satisfied');
    expect(outcome.status).not.toBe('succeeded');
    expect(outcome.evidenceComplete).toBe(false);
    expect(outcome.reasons).toContain('evidence_io_error');
  });

  it('surfaces persistence failure even when the computed status was already non-success', async () => {
    const { runtime } = harness(contract(), [execution({ exitCode: 1, stdout: '1 passed' })], {
      persist: () => {
        throw new Error('disk full');
      },
    });
    await runtime.ensureBaseline();
    await runtime.runRequiredChecks();

    const outcome = await runtime.finalize('task_satisfied');
    expect(outcome.status).toBe('unresolved');
    expect(outcome.reasons).toContain('verification_failed');
    expect(outcome.reasons).toContain('evidence_io_error');
    expect(outcome.evidenceComplete).toBe(false);
  });

  it('marks evidence incomplete when the workspace could not be observed', async () => {
    write('src/a.ts', 'patched\n');
    const runtime = new JobRuntime({
      contract: contract(),
      registry: createCommandRegistry(specs, { workspaceRoot: root }),
      executeCommand: async () => execution(),
      captureSnapshot: async () => {
        throw new Error('snapshot unavailable');
      },
    });
    await runtime.runRequiredChecks();
    const outcome = await runtime.finalize('task_satisfied');
    expect(outcome.status).toBe('unverified');
    expect(outcome.evidenceComplete).toBe(false);
    expect(outcome.reasons).toContain('evidence_io_error');
  });

  it('does not scan the workspace for a job that neither wrote nor verified', async () => {
    const snapshots: number[] = [];
    const runtime = new JobRuntime({
      contract: contract({ intent: 'inspect', patchExpectation: 'must_not_change', requiredChecks: [] }),
      registry: createCommandRegistry(specs, { workspaceRoot: root }),
      executeCommand: async () => execution(),
      captureSnapshot: async () => {
        snapshots.push(Date.now());
        return captureWorkspaceSnapshot(root);
      },
    });
    const outcome = await runtime.finalize('task_satisfied');
    expect(snapshots).toHaveLength(0);
    expect(outcome.status).toBe('succeeded');
    expect(outcome.workspaceDigest).toBe('unobserved');
    expect(outcome.modifiedFiles).toEqual([]);
  });
});
