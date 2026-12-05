// JT-23: performance contract for the pure job-runtime path.
//
// The Spec sets p95 targets for the pure contract/outcome evaluation (5 ms and
// 20 ms) excluding filesystem/sandbox/model time. This test measures the real
// functions with 5 warm-up iterations + 50 samples and fails only when the p95
// exceeds the published target. Actual values are printed so a regression is
// diagnosable from CI output.

import { describe, it, expect } from 'vitest';
import { createJobContract } from '../../src/query/JobContract';
import { computeJobOutcome } from '../../src/query/JobOutcome';
import { classifyVerificationOutcome, parseRunnerOutput } from '../../src/query/JobVerification';
import { createCommandRegistry } from '../../src/executors/controlledCommand';
import type { JobContract } from '../../src/core/job.js';
import type { ControlledCommandOutcome } from '../../src/executors/controlledCommand';
import { toMicroUsd, fromMicroUsd, BudgetLeaseLedger } from '../../src/services/budget/budget-leases';

const ROOT = process.cwd();

function measure(fn: () => void, warmup = 5, samples = 50): { p50: number; p95: number; max: number } {
  for (let i = 0; i < warmup; i++) fn();
  const durations: number[] = [];
  for (let i = 0; i < samples; i++) {
    const start = performance.now();
    fn();
    durations.push(performance.now() - start);
  }
  durations.sort((a, b) => a - b);
  const at = (percentile: number): number =>
    durations[Math.min(durations.length - 1, Math.floor((percentile / 100) * durations.length))]!;
  return { p50: at(50), p95: at(95), max: durations[durations.length - 1]! };
}

function contract(): JobContract {
  return createJobContract(
    {
      intent: 'inspect',
      patchExpectation: 'must_not_change',
      workspaceRoot: ROOT,
      baselineId: 'baseline-1',
    },
    {
      identity: { jobId: 'job-perf', sessionId: 'session-perf' },
      source: 'explicit',
      approvedCommandIds: new Set(['test']),
    },
  );
}

describe('job runtime performance contract (JT-23)', () => {
  it('contract creation stays under the 5ms p95 target', () => {
    const result = measure(() => {
      createJobContract(
        {
          intent: 'inspect',
          patchExpectation: 'must_not_change',
          workspaceRoot: ROOT,
          baselineId: 'baseline-1',
        },
        {
          identity: { jobId: 'job-perf', sessionId: 'session-perf' },
          source: 'explicit',
          approvedCommandIds: new Set(['test']),
        },
      );
    });
    // eslint-disable-next-line no-console
    console.log(
      `[perf] createJobContract p50=${result.p50.toFixed(3)}ms p95=${result.p95.toFixed(3)}ms max=${result.max.toFixed(3)}ms`,
    );
    expect(result.p95).toBeLessThanOrEqual(5);
  });

  it('outcome computation stays under the 20ms p95 target', () => {
    const job = contract();
    const result = measure(() => {
      computeJobOutcome({
        contract: job,
        stopReason: 'task_satisfied',
        workspaceDigest: 'sha256:x',
        modifiedFiles: [],
        verification: [],
        evidenceComplete: true,
        usageQuality: 'unknown',
      });
    });
    // eslint-disable-next-line no-console
    console.log(
      `[perf] computeJobOutcome p50=${result.p50.toFixed(3)}ms p95=${result.p95.toFixed(3)}ms max=${result.max.toFixed(3)}ms`,
    );
    expect(result.p95).toBeLessThanOrEqual(20);
  });

  it('runner-output classification and budget arithmetic stay sub-millisecond-scale', () => {
    const sample =
      'Tests  12 passed (12)\nTests  1 failed (1)\n' +
      'No test files found\n3 skipped\n';
    const runner = measure(() => {
      parseRunnerOutput(sample);
    });
    const classification = measure(() => {
      classifyVerificationOutcome({
        operationId: 'op-1',
        commandId: 'test',
        origin: 'verification',
        command: 'npm test',
        cwd: ROOT,
        status: 'completed',
        exitCode: 0,
        stdout: sample,
        stderr: '',
        startedAt: 1,
        finishedAt: 2,
        sandboxed: false,
      } satisfies ControlledCommandOutcome);
    });
    const budget = measure(() => {
      const micro = toMicroUsd(0.012345);
      fromMicroUsd(micro);
      const ledger = new BudgetLeaseLedger({ limitUsd: 1 });
      ledger.reserve('req-perf', 0.5);
      ledger.settle('req-perf', 0.25);
    });

    // eslint-disable-next-line no-console
    console.log(
      `[perf] parse=${runner.p95.toFixed(3)}ms classify=${classification.p95.toFixed(3)}ms budget=${budget.p95.toFixed(3)}ms`,
    );
    expect(runner.p95).toBeLessThanOrEqual(5);
    expect(classification.p95).toBeLessThanOrEqual(5);
    expect(budget.p95).toBeLessThanOrEqual(5);
  });

  it('verification plan stays independent of repository size (registry lookup only)', () => {
    const registry = createCommandRegistry(
      [{ commandId: 'test', command: 'npm test' }],
      { workspaceRoot: ROOT },
    );
    const job = contract();
    const result = measure(() => {
      for (const check of job.requiredChecks) registry.get(check.commandId);
    });
    expect(result.p95).toBeLessThanOrEqual(5);
  });
});
