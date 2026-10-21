// JT-05 (JTR-SPEC §5.4): verification plan, runner-output classification and
// versioned evidence binding.
//
// The controlled command executor is a pure stub here: these tests are about
// what the *evidence* may claim given a real process outcome, not about process
// mechanics (covered by controlled-command.test.ts).

import { describe, it, expect, beforeEach } from 'vitest';
import {
  buildVerificationPlan,
  classifyVerificationOutcome,
  parseRunnerOutput,
  runVerificationPlan,
} from '../../src/query/JobVerification';
import { createJobContract } from '../../src/query/JobContract';
import { createCommandRegistry } from '../../src/executors/controlledCommand';
import type { ControlledCommandOutcome, ControlledCommandRequest } from '../../src/executors/controlledCommand';
import type { JobContract } from '../../src/query/protocol';

const ROOT = process.cwd();
const ENV_DIGEST = 'sha256:environment';
const WS_DIGEST = 'sha256:workspace';

function outcome(overrides: Partial<ControlledCommandOutcome> = {}): ControlledCommandOutcome {
  return {
    operationId: 'op-1',
    commandId: 'test',
    origin: 'verification',
    command: 'npm test',
    cwd: ROOT,
    status: 'completed',
    exitCode: 0,
    stdout: '',
    stderr: '',
    startedAt: 100,
    finishedAt: 200,
    sandboxed: true,
    sandboxBackend: 'fake',
    ...overrides,
  };
}

function makeContract(
  requiredChecks: JobContract['requiredChecks'] = [],
  approved: string[] = ['test', 'typecheck'],
): JobContract {
  return createJobContract(
    {
      intent: 'modify',
      patchExpectation: 'must_change',
      workspaceRoot: ROOT,
      baselineId: 'baseline-1',
      requiredChecks,
    },
    {
      identity: { jobId: 'job-1', sessionId: 'session-1' },
      source: 'explicit',
      approvedCommandIds: new Set(approved),
    },
  );
}

const registry = createCommandRegistry(
  [
    { commandId: 'test', command: 'npm test' },
    { commandId: 'typecheck', command: 'npm run typecheck' },
  ],
  { workspaceRoot: ROOT },
);

beforeEach(() => {
  // nothing global needed; kept for symmetry with other JT tests
});

describe('parseRunnerOutput', () => {
  it('parses vitest / pytest / jest summaries', () => {
    expect(parseRunnerOutput(' Tests  12 passed (12)')).toMatchObject({
      executedTests: true,
      passed: 12,
      failed: null,
    });
    expect(parseRunnerOutput(' 3 passed, 1 failed in 0.42s')).toMatchObject({
      passed: 3,
      failed: 1,
    });
    expect(parseRunnerOutput('Tests:       2 passed, 2 total')).toMatchObject({ passed: 2 });
  });

  it('detects empty collections and all-skipped runs', () => {
    expect(parseRunnerOutput('No test files found, exiting with code 0').emptyCollection).toBe(true);
    expect(parseRunnerOutput('no tests ran in 0.01s').emptyCollection).toBe(true);
    expect(parseRunnerOutput('Tests  0 passed (0)').emptyCollection).toBe(true);
    const skipped = parseRunnerOutput(' Tests  4 skipped (4)');
    expect(skipped.allSkipped).toBe(true);
    expect(skipped.executedTests).toBe(false);
  });
});

describe('classifyVerificationOutcome', () => {
  it('fails a non-zero exit even when stdout claims tests passed', () => {
    const classified = classifyVerificationOutcome(
      outcome({ exitCode: 1, stdout: '1 passed' }),
    );
    expect(classified.status).toBe('fail');
    expect(classified.detail).toContain('exited with code 1');
  });

  it('never passes an empty collection or an all-skipped run', () => {
    expect(
      classifyVerificationOutcome(outcome({ stdout: 'No test files found' })).status,
    ).toBe('skipped');
    expect(
      classifyVerificationOutcome(outcome({ stdout: 'Tests  3 skipped (3)' })).status,
    ).toBe('skipped');
    expect(
      classifyVerificationOutcome(outcome({ stdout: 'Tests  0 passed (0)' })).status,
    ).toBe('skipped');
  });

  it('passes a clean exit without inventing a test count (type-check style)', () => {
    const classified = classifyVerificationOutcome(outcome({ stdout: 'tsc: no errors' }));
    expect(classified.status).toBe('pass');
    expect(classified.detail).toContain('counts unknown');
  });

  it('maps process outcomes to distinct verification statuses', () => {
    expect(classifyVerificationOutcome(outcome({ status: 'timed_out', exitCode: null })).status).toBe(
      'timeout',
    );
    expect(
      classifyVerificationOutcome(outcome({ status: 'spawn_error', exitCode: null })).status,
    ).toBe('infra_error');
    expect(classifyVerificationOutcome(outcome({ status: 'cancelled' })).status).toBe('cancelled');
    expect(classifyVerificationOutcome(outcome({ status: 'denied' })).status).toBe('infra_error');
    expect(classifyVerificationOutcome(outcome({ status: 'denied' })).reason).toBe(
      'permission_denied',
    );
    expect(
      classifyVerificationOutcome(outcome({ status: 'sandbox_unavailable' })).reason,
    ).toBe('sandbox_unavailable');
  });
});

describe('buildVerificationPlan', () => {
  it('resolves approved checks and reports unapproved references as unresolved', () => {
    // The contract was created with `ghost` approved, but the runtime registry
    // no longer contains it (operator config drift): it must stay unresolved.
    const contract = makeContract(
      [
        { id: 'tests', commandId: 'test', required: true },
        { id: 'ghost', commandId: 'ghost', required: true },
      ],
      ['test', 'typecheck', 'ghost'],
    );
    const plan = buildVerificationPlan(contract, registry);
    expect(plan.entries.map((entry) => entry.check.id)).toEqual(['tests']);
    expect(plan.unresolved.map((check) => check.id)).toEqual(['ghost']);
    expect(plan.contractRevision).toBe(contract.revision);
  });
});

describe('runVerificationPlan', () => {
  function context(executions: ControlledCommandOutcome[], digest: () => Promise<string>) {
    const requests: ControlledCommandRequest[] = [];
    return {
      requests,
      ctx: {
        environmentDigest: ENV_DIGEST,
        captureDigest: digest,
        execute: async (request: ControlledCommandRequest) => {
          requests.push(request);
          const next = executions.shift();
          if (!next) throw new Error('unexpected execution');
          return { ...next, operationId: request.operationId ?? next.operationId };
        },
      },
    };
  }

  it('binds evidence to revision, digests, exit code and operation id', async () => {
    const contract = makeContract([{ id: 'tests', commandId: 'test', required: true }]);
    const plan = buildVerificationPlan(contract, registry);
    const { ctx, requests } = context(
      [outcome({ operationId: 'op-42', stdout: 'Tests  2 passed (2)' })],
      async () => WS_DIGEST,
    );

    const result = await runVerificationPlan(plan, ctx);
    expect(result.runs).toHaveLength(1);
    expect(result.cancelled).toBe(false);
    expect(result.workspaceChanged).toBe(false);
    expect(requests[0]!.origin).toBe('verification');

    const evidence = result.runs[0]!.evidence;
    expect(evidence).toMatchObject({
      checkId: 'tests',
      commandId: 'test',
      operationId: 'op-42',
      status: 'pass',
      exitCode: 0,
      workspaceDigest: WS_DIGEST,
      contractRevision: contract.revision,
      environmentDigest: ENV_DIGEST,
      sandboxed: true,
      sandboxBackend: 'fake',
      startedAt: 100,
      finishedAt: 200,
    });
  });

  it('demotes a pass to unknown when the workspace changed during the check', async () => {
    const contract = makeContract([{ id: 'tests', commandId: 'test', required: true }]);
    const plan = buildVerificationPlan(contract, registry);
    let calls = 0;
    const { ctx } = context(
      [outcome({ stdout: 'Tests  1 passed (1)' })],
      async () => `sha256:workspace-${calls++}`,
    );

    const result = await runVerificationPlan(plan, ctx);
    expect(result.workspaceChanged).toBe(true);
    expect(result.runs[0]!.status).toBe('unknown');
    expect(result.runs[0]!.evidence.status).toBe('unknown');
    expect(result.runs[0]!.detail).toContain('workspace changed during verification');
  });

  it('reuses only passing evidence from the exact same version', async () => {
    const contract = makeContract([{ id: 'tests', commandId: 'test', required: true }]);
    const plan = buildVerificationPlan(contract, registry);
    const prior = outcome({ operationId: 'op-old', status: 'completed', exitCode: 0, stdout: 'Tests  1 passed (1)' });
    let executed = 0;
    const ctx = {
      environmentDigest: ENV_DIGEST,
      captureDigest: async () => WS_DIGEST,
      execute: async () => {
        executed += 1;
        throw new Error('must not execute reusable evidence');
      },
      reusableEvidence: [{
        checkId: 'tests',
        commandId: 'test',
        operationId: 'op-old',
        status: 'pass' as const,
        exitCode: 0,
        workspaceDigest: WS_DIGEST,
        contractRevision: contract.revision,
        environmentDigest: ENV_DIGEST,
        startedAt: prior.startedAt,
        finishedAt: prior.finishedAt,
        sandboxed: true,
      }],
    };

    const result = await runVerificationPlan(plan, ctx);
    expect(executed).toBe(0);
    expect(result.runs).toHaveLength(1);
    expect(result.runs[0]!.status).toBe('pass');
    expect(result.runs[0]!.evidence.operationId).toBe('op-old');
    expect(result.runs[0]!.detail).toContain('Reused');
  });

  it('does not reuse evidence from a stale revision, digest or environment', async () => {
    const contract = makeContract([{ id: 'tests', commandId: 'test', required: true }]);
    const plan = buildVerificationPlan(contract, registry);
    let executed = 0;
    const stale = outcome({ operationId: 'op-stale', exitCode: 0, stdout: 'Tests  1 passed (1)' });
    const prior = {
      checkId: 'tests',
      commandId: 'test',
      operationId: 'op-stale',
      status: 'pass' as const,
      exitCode: 0,
      workspaceDigest: WS_DIGEST,
      contractRevision: contract.revision,
      environmentDigest: ENV_DIGEST,
      startedAt: stale.startedAt,
      finishedAt: stale.finishedAt,
      sandboxed: false,
    };
    const ctx = {
      environmentDigest: 'sha256:different-env',
      captureDigest: async () => WS_DIGEST,
      execute: async (request: ControlledCommandRequest) => {
        executed += 1;
        return outcome({ operationId: request.operationId ?? 'op-new', stdout: 'Tests  1 passed (1)' });
      },
      reusableEvidence: [prior],
    };

    const result = await runVerificationPlan(plan, ctx);
    expect(executed).toBe(1);
    expect(result.runs[0]!.detail).not.toContain('Reused');
  });

  it('stops after cancellation and records the cancelled status', async () => {
    const contract = makeContract([
      { id: 'tests', commandId: 'test', required: true },
      { id: 'types', commandId: 'typecheck', required: true },
    ]);
    const plan = buildVerificationPlan(contract, registry);
    const { ctx } = context([outcome({ status: 'cancelled', exitCode: null })], async () => WS_DIGEST);

    const result = await runVerificationPlan(plan, ctx);
    expect(result.cancelled).toBe(true);
    expect(result.runs).toHaveLength(1);
    expect(result.runs[0]!.status).toBe('cancelled');
  });
});
