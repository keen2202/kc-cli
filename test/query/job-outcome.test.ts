// JT-01 (JTR-SPEC §4.3): JobOutcome truth table.
//
// The pure function is driven directly with observed facts. These cases check
// the deterministic status/reason mapping, evidence binding, patch expectation
// handling, and the "unknown cost is not zero" rule.

import { describe, expect, it } from 'vitest';
import * as os from 'os';
import * as path from 'path';
import {
  createJobContract,
  reviseJobContract,
  type JobContractDraft,
} from '../../src/query/JobContract';
import {
  computeJobOutcome,
  exitCodeForJobOutcome,
  selectPrimaryStopReason,
  toLegacyRunOutcome,
  type JobOutcomeInput,
} from '../../src/query/JobOutcome';
import type {
  JobContract,
  JobStopReason,
  VerificationEvidence,
} from '../../src/query/protocol';

const DIGEST = 'workspace-digest-1';
const ENV = 'environment-digest-1';
const ROOT = path.resolve(os.tmpdir(), 'jtr-outcome-root');
const APPROVED = new Set(['test:unit', 'typecheck']);

function makeContract(
  overrides: Partial<JobContractDraft> = {},
  source: 'explicit' | 'confirmed' | 'inferred_restricted' = 'explicit',
): JobContract {
  return createJobContract(
    {
      intent: 'inspect',
      patchExpectation: 'must_not_change',
      workspaceRoot: ROOT,
      baselineId: 'baseline-1',
      writablePaths: [],
      requiredChecks: [{ id: 'unit', commandId: 'test:unit', required: true }],
      ...overrides,
    },
    {
      identity: { jobId: 'job-1', sessionId: 'session-1' },
      source,
      approvedCommandIds: APPROVED,
    },
  );
}

function evidence(
  contract: JobContract,
  overrides: Partial<VerificationEvidence> = {},
): VerificationEvidence {
  return {
    checkId: 'unit',
    operationId: 'op-1',
    commandId: 'test:unit',
    status: 'pass',
    exitCode: 0,
    workspaceDigest: DIGEST,
    contractRevision: contract.revision,
    environmentDigest: ENV,
    startedAt: 1_000,
    finishedAt: 1_500,
    ...overrides,
  };
}

function input(
  contract: JobContract,
  overrides: Partial<JobOutcomeInput> = {},
): JobOutcomeInput {
  return {
    contract,
    stopReason: 'task_satisfied',
    workspaceDigest: DIGEST,
    modifiedFiles: [],
    verification: [evidence(contract)],
    evidenceComplete: true,
    usageQuality: 'measured',
    actualCostUsd: 0.25,
    reservedCostUsd: 0.5,
    ...overrides,
  };
}

describe('JobOutcome truth table', () => {
  it('succeeds for a read-only job with unchanged sources and passing checks', () => {
    const contract = makeContract();
    const outcome = computeJobOutcome(input(contract));

    expect(outcome.status).toBe('succeeded');
    expect(outcome.stopReason).toBe('task_satisfied');
    expect(outcome.assurance).toBe('contract_checks');
    expect(outcome.reasons).toEqual(['task_satisfied']);
    expect(exitCodeForJobOutcome(outcome)).toBe(0);
  });

  it('succeeds with zero required checks when the contract constraints hold', () => {
    const contract = makeContract({ requiredChecks: [] });
    const outcome = computeJobOutcome(input(contract, { verification: [] }));

    expect(outcome.status).toBe('succeeded');
    expect(outcome.assurance).toBe('contract_checks');
  });

  it('maps an explicitly failed required check to unresolved', () => {
    const contract = makeContract();
    const outcome = computeJobOutcome(
      input(contract, {
        verification: [evidence(contract, { status: 'fail', exitCode: 1 })],
      }),
    );

    expect(outcome.status).toBe('unresolved');
    expect(outcome.stopReason).toBe('verification_failed');
    expect(exitCodeForJobOutcome(outcome)).toBe(1);
  });

  it('does not treat skipped, timeout, infra_error or unknown checks as pass', () => {
    for (const status of ['skipped', 'timeout', 'infra_error', 'unknown', 'cancelled'] as const) {
      const contract = makeContract();
      const outcome = computeJobOutcome(
        input(contract, {
          verification: [evidence(contract, { status, exitCode: null })],
        }),
      );
      expect(outcome.status, status).toBe('unverified');
      expect(outcome.stopReason, status).toBe('verification_missing');
      expect(outcome.assurance, status).toBe('none');
      expect(exitCodeForJobOutcome(outcome), status).toBe(1);
    }
  });

  it('requires evidence for every required check', () => {
    const contract = makeContract();
    const outcome = computeJobOutcome(input(contract, { verification: [] }));
    expect(outcome.status).toBe('unverified');
    expect(outcome.stopReason).toBe('verification_missing');
  });

  it('ignores non-required check failures', () => {
    const contract = makeContract({
      requiredChecks: [
        { id: 'unit', commandId: 'test:unit', required: true },
        { id: 'lint', commandId: 'typecheck', required: false },
      ],
    });
    const outcome = computeJobOutcome(
      input(contract, {
        verification: [
          evidence(contract),
          evidence(contract, { checkId: 'lint', commandId: 'typecheck', status: 'fail', exitCode: 1 }),
        ],
      }),
    );
    expect(outcome.status).toBe('succeeded');
  });

  it('rejects evidence produced for another command id', () => {
    const contract = makeContract();
    const outcome = computeJobOutcome(
      input(contract, {
        verification: [evidence(contract, { commandId: 'other-command' })],
      }),
    );
    expect(outcome.status).toBe('unverified');
  });

  it('invalidates evidence when the workspace changed after verification', () => {
    const contract = makeContract();
    const outcome = computeJobOutcome(
      input(contract, { verification: [evidence(contract, { workspaceDigest: 'stale-digest' })] }),
    );
    expect(outcome.status).toBe('unverified');
    expect(outcome.stopReason).toBe('verification_missing');
  });

  it('invalidates evidence produced under an older contract revision', () => {
    const base = makeContract();
    const revised = reviseJobContract(
      base,
      { requiredChecks: [{ id: 'unit', commandId: 'test:unit', required: true }], writablePaths: [] },
      { approvedCommandIds: APPROVED },
    );
    // A no-op revision keeps revision 1; use a real scope change to revision 2.
    expect(revised.revision).toBe(1);
    const changed = reviseJobContract(
      base,
      { intent: 'modify', patchExpectation: 'may_change', writablePaths: ['src'] },
      { approvedCommandIds: APPROVED },
    );
    expect(changed.revision).toBe(2);

    const outcome = computeJobOutcome(
      input(changed, {
        modifiedFiles: ['src/a.ts'],
        verification: [evidence(base, { contractRevision: 1 })],
      }),
    );
    expect(outcome.status).toBe('unverified');
    expect(outcome.stopReason).toBe('verification_missing');
  });

  it('rejects a pass claim contradicted by a non-zero exit code', () => {
    const contract = makeContract();
    const outcome = computeJobOutcome(
      input(contract, { verification: [evidence(contract, { exitCode: 1 })] }),
    );
    expect(outcome.status).toBe('unverified');
  });

  it('does not accept a null exit code as zero', () => {
    const contract = makeContract();
    const outcome = computeJobOutcome(
      input(contract, { verification: [evidence(contract, { exitCode: null })] }),
    );
    expect(outcome.status).toBe('unverified');
  });

  it('marks incomplete evidence as unverified', () => {
    const contract = makeContract();
    const outcome = computeJobOutcome(input(contract, { evidenceComplete: false }));
    expect(outcome.status).toBe('unverified');
  });

  it('maps budget exhaustion and max turns to unresolved', () => {
    const contract = makeContract();
    for (const stopReason of ['budget_exceeded', 'max_turns'] as const) {
      const outcome = computeJobOutcome(input(contract, { stopReason }));
      expect(outcome.status, stopReason).toBe('unresolved');
      expect(outcome.stopReason, stopReason).toBe(stopReason);
      expect(exitCodeForJobOutcome(outcome), stopReason).toBe(1);
    }
  });

  it('maps needs_input, permission denial, missing sandbox and conflicts to blocked', () => {
    const contract = makeContract();
    for (const stopReason of [
      'needs_input',
      'permission_denied',
      'sandbox_unavailable',
      'workspace_conflict',
      'unknown_effect',
    ] as const) {
      const outcome = computeJobOutcome(input(contract, { stopReason }));
      expect(outcome.status, stopReason).toBe('blocked');
      expect(outcome.stopReason, stopReason).toBe(stopReason);
      expect(exitCodeForJobOutcome(outcome), stopReason).toBe(1);
    }
  });

  it('maps scope violations, tampering and execution errors to failed', () => {
    const contract = makeContract();
    for (const stopReason of ['scope_violation', 'evidence_tampered', 'execution_error', 'provider_error'] as const) {
      const outcome = computeJobOutcome(input(contract, { stopReason }));
      expect(outcome.status, stopReason).toBe('failed');
      expect(exitCodeForJobOutcome(outcome), stopReason).toBe(1);
    }
  });

  it('maps cancellation to cancelled with the 130/143 signal semantics', () => {
    const contract = makeContract();
    const cancelled = computeJobOutcome(input(contract, { stopReason: 'cancelled' }));
    expect(cancelled.status).toBe('cancelled');
    expect(exitCodeForJobOutcome(cancelled)).toBe(130);

    const sigterm = computeJobOutcome(input(contract, { stopReason: 'sigterm' }));
    expect(sigterm.status).toBe('cancelled');
    expect(exitCodeForJobOutcome(sigterm)).toBe(143);
  });

  it('keeps a non-recoverable safety failure above cancellation', () => {
    const contract = makeContract();
    const outcome = computeJobOutcome(
      input(contract, {
        stopReason: 'cancelled',
        reasons: ['scope_violation'],
      }),
    );
    expect(outcome.status).toBe('failed');
    expect(outcome.stopReason).toBe('scope_violation');
    expect(outcome.reasons).toContain('cancelled');
  });

  it('fails a must_not_change contract that produced net changes', () => {
    const contract = makeContract();
    const outcome = computeJobOutcome(input(contract, { modifiedFiles: ['src/a.ts'] }));
    expect(outcome.status).toBe('failed');
    expect(outcome.stopReason).toBe('scope_violation');
    expect(outcome.reasons).toContain('scope_violation');
  });

  it('treats a must_change job with no net patch as unresolved', () => {
    const contract = makeContract({ intent: 'modify', patchExpectation: 'must_change', writablePaths: [] });
    const outcome = computeJobOutcome(input(contract));
    expect(outcome.status).toBe('unresolved');
    expect(outcome.stopReason).toBe('verification_missing');
    expect(outcome.reasons).toContain('verification_missing');
  });

  it('allows a must_change job with a net patch and passing checks', () => {
    const contract = makeContract({ intent: 'modify', patchExpectation: 'must_change', writablePaths: [] });
    const outcome = computeJobOutcome(input(contract, { modifiedFiles: ['src/a.ts'] }));
    expect(outcome.status).toBe('succeeded');
  });

  it('dedupes coexisting reasons and selects the primary by fixed priority', () => {
    const contract = makeContract();
    const outcome = computeJobOutcome(
      input(contract, {
        stopReason: 'task_satisfied',
        reasons: ['task_satisfied', 'verification_failed', 'verification_failed'],
      }),
    );
    expect(outcome.status).toBe('unresolved');
    expect(outcome.reasons).toEqual(['task_satisfied', 'verification_failed']);
    expect(outcome.stopReason).toBe('verification_failed');
  });

  it('never reports a measured zero when usage is estimated or unknown', () => {
    const contract = makeContract();
    const estimated = computeJobOutcome(
      input(contract, { usageQuality: 'estimated', actualCostUsd: 3.5 }),
    );
    expect(estimated.usageQuality).toBe('estimated');
    expect(estimated.actualCostUsd).toBeNull();

    const unknown = computeJobOutcome(
      input(contract, { usageQuality: 'unknown', actualCostUsd: 0 }),
    );
    expect(unknown.actualCostUsd).toBeNull();
  });

  it('downgrades measured usage that has no actual cost to estimated', () => {
    const contract = makeContract();
    const outcome = computeJobOutcome(
      input(contract, { usageQuality: 'measured', actualCostUsd: null }),
    );
    expect(outcome.usageQuality).toBe('estimated');
    expect(outcome.actualCostUsd).toBeNull();
  });

  it('rejects invalid measured costs instead of normalizing them silently', () => {
    const contract = makeContract();
    expect(() => computeJobOutcome(input(contract, { actualCostUsd: Number.NaN }))).toThrow(TypeError);
    expect(() => computeJobOutcome(input(contract, { actualCostUsd: -1 }))).toThrow(TypeError);
    expect(() => computeJobOutcome(input(contract, { actualCostUsd: Number.POSITIVE_INFINITY }))).toThrow(TypeError);
    expect(() => computeJobOutcome(input(contract, { reservedCostUsd: -1 }))).toThrow(TypeError);
  });

  it('rejects arbitrary model-generated stop reasons', () => {
    const contract = makeContract();
    expect(() =>
      computeJobOutcome(input(contract, { stopReason: 'all_good_trust_me' as JobStopReason })),
    ).toThrow(TypeError);
  });

  it('reports the job/session identity from the contract', () => {
    const contract = makeContract();
    const outcome = computeJobOutcome(input(contract));
    expect(outcome.jobId).toBe('job-1');
    expect(outcome.sessionId).toBe('session-1');
    expect(outcome.schemaVersion).toBe(1);
  });
});

describe('JobOutcome helpers', () => {
  it('selects the highest-priority reason deterministically', () => {
    expect(selectPrimaryStopReason(['task_satisfied', 'permission_denied'])).toBe('permission_denied');
    expect(selectPrimaryStopReason(['budget_exceeded', 'verification_failed'])).toBe('verification_failed');
    expect(selectPrimaryStopReason(['cancelled', 'scope_violation'])).toBe('scope_violation');
    expect(selectPrimaryStopReason(['task_satisfied'])).toBe('task_satisfied');
  });

  it('adapts to the legacy failure accumulator without aliasing the outcome', () => {
    const contract = makeContract();
    const succeeded = computeJobOutcome(input(contract));
    const failed = computeJobOutcome(input(contract, { stopReason: 'permission_denied' }));

    const legacyOk = toLegacyRunOutcome(succeeded);
    expect(legacyOk.failed).toBe(false);
    expect(legacyOk.reasons).toEqual(['task_satisfied']);
    expect(legacyOk).not.toBe(succeeded);

    const legacyFailed = toLegacyRunOutcome(failed);
    expect(legacyFailed.failed).toBe(true);
    expect(legacyFailed.reasons).toContain('permission_denied');
  });

  it('is deterministic for identical facts', () => {
    const contract = makeContract();
    const a = computeJobOutcome(input(contract));
    const b = computeJobOutcome(input(contract));
    expect(a).toEqual(b);
  });
});
