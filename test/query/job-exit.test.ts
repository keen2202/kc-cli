// JT-06: process exit-code projection from versioned job outcomes.

import { describe, it, expect } from 'vitest';
import { exitCodeForJobRun } from '../../src/query/jobExit';
import { createRunOutcome, markFailed } from '../../src/utils/exit-codes';
import type { JobStatus, JobStopReason, JobOutcome } from '../../src/query/protocol';

function outcome(status: JobStatus, stopReason: JobStopReason): JobOutcome {
  return {
    schemaVersion: 1,
    jobId: 'job-1',
    sessionId: 'session-1',
    status,
    stopReason,
    reasons: [stopReason],
    assurance: status === 'succeeded' ? 'contract_checks' : 'none',
    workspaceDigest: 'sha256:x',
    modifiedFiles: [],
    verification: [],
    evidenceComplete: status !== 'unverified',
    usageQuality: 'unknown',
    actualCostUsd: null,
    reservedCostUsd: 0,
  };
}

describe('exitCodeForJobRun', () => {
  it('falls back to the legacy accumulator when no job outcome exists', () => {
    const legacy = createRunOutcome();
    expect(exitCodeForJobRun(legacy, [])).toBe(0);
    markFailed(legacy, 'agent:error');
    expect(exitCodeForJobRun(legacy, [])).toBe(1);
  });

  it('uses outcomes as authoritative once present', () => {
    const legacy = createRunOutcome();
    markFailed(legacy, 'agent:tool_failed'); // a resolved mid-run error
    expect(exitCodeForJobRun(legacy, [outcome('succeeded', 'task_satisfied')])).toBe(0);
  });

  it('returns 0 only when every job succeeded', () => {
    expect(
      exitCodeForJobRun(createRunOutcome(), [
        outcome('succeeded', 'task_satisfied'),
        outcome('succeeded', 'task_satisfied'),
      ]),
    ).toBe(0);
    expect(
      exitCodeForJobRun(createRunOutcome(), [
        outcome('succeeded', 'task_satisfied'),
        outcome('unresolved', 'verification_failed'),
      ]),
    ).toBe(1);
  });

  it('maps unverified/blocked/failed to 1', () => {
    expect(exitCodeForJobRun(createRunOutcome(), [outcome('unverified', 'verification_missing')])).toBe(1);
    expect(exitCodeForJobRun(createRunOutcome(), [outcome('blocked', 'permission_denied')])).toBe(1);
    expect(exitCodeForJobRun(createRunOutcome(), [outcome('failed', 'scope_violation')])).toBe(1);
  });

  it('keeps 130 for cancellation and 143 for SIGTERM', () => {
    expect(exitCodeForJobRun(createRunOutcome(), [outcome('cancelled', 'cancelled')])).toBe(130);
    expect(exitCodeForJobRun(createRunOutcome(), [outcome('cancelled', 'sigterm')])).toBe(143);
    // Mixed batch: a real failure outranks plain cancellation, SIGTERM wins over both.
    expect(
      exitCodeForJobRun(createRunOutcome(), [
        outcome('cancelled', 'cancelled'),
        outcome('failed', 'execution_error'),
      ]),
    ).toBe(1);
    expect(
      exitCodeForJobRun(createRunOutcome(), [
        outcome('failed', 'execution_error'),
        outcome('cancelled', 'sigterm'),
      ]),
    ).toBe(143);
  });
});
