/**
 * JT-06 UI behavior: a terminal JobOutcome must be visible in the transcript.
 *
 * Regression target: the loop ending silently looked like success. The real
 * AppRoot tree must render the versioned status (succeeded / unverified /
 * unresolved / blocked / failed) exactly once per job.
 */

import { describe, it, expect, afterEach } from 'vitest';
import { renderApp, FakeQueryEngine, KEYS, type Harness } from './harness';
import type { JobOutcome } from '../../../src/query/protocol';

let h: Harness | null = null;

afterEach(() => {
  h?.unmount();
  h = null;
});

function outcome(overrides: Partial<JobOutcome> = {}): JobOutcome {
  return {
    schemaVersion: 1,
    jobId: 'job-ui',
    sessionId: 'session-ui',
    status: 'succeeded',
    stopReason: 'task_satisfied',
    reasons: ['task_satisfied'],
    assurance: 'contract_checks',
    workspaceDigest: 'sha256:x',
    modifiedFiles: [],
    verification: [],
    evidenceComplete: true,
    usageQuality: 'unknown',
    actualCostUsd: null,
    reservedCostUsd: 0,
    ...overrides,
  };
}

async function runTurn(events: Array<Record<string, unknown>>): Promise<Harness> {
  const engine = new FakeQueryEngine();
  engine.scriptEvents(events);
  const harness = await renderApp({ width: 100, height: 30, engine });
  await harness.type('do the task');
  await harness.press(KEYS.enter);
  await harness.waitFor(() => engine.completedTurns === 1, 5000, 'turn to complete');
  return harness;
}

describe('job outcome display (behavior)', () => {
  it('shows a failed verification as unresolved instead of a silent success', async () => {
    h = await runTurn([
      { type: 'text_delta', text: 'working' },
      { type: 'turn_complete' },
      {
        type: 'agent:job_outcome',
        outcome: outcome({
          status: 'unresolved',
          stopReason: 'verification_failed',
          reasons: ['verification_failed'],
          assurance: 'none',
          verification: [
            {
              checkId: 'tests',
              operationId: 'op-1',
              commandId: 'test',
              status: 'fail',
              exitCode: 1,
              workspaceDigest: 'sha256:x',
              contractRevision: 1,
              environmentDigest: 'sha256:env',
              sandboxed: false,
              startedAt: 1,
              finishedAt: 2,
            },
          ],
        }),
      },
    ]);

    await h.waitForText('Job unresolved (verification_failed)', 5000);
    const frame = h.plainFrame();
    expect(frame).toContain('Job unresolved (verification_failed)');
    expect(frame).toContain('1 verification record(s)');
    expect(frame).toContain('0/1');
    expect(frame).toContain('sandboxed');
    expect(frame).not.toContain('Job succeeded');
  });

  it('renders a succeeded outcome with its changed-file count', async () => {
    h = await runTurn([
      { type: 'text_delta', text: 'done' },
      { type: 'turn_complete' },
      {
        type: 'agent:job_outcome',
        outcome: outcome({ modifiedFiles: ['src/a.ts', 'src/b.ts'] }),
      },
    ]);

    await h.waitForText('Job succeeded (task_satisfied)', 5000);
    expect(h.plainFrame()).toContain('2 file(s) changed');
  });

  it('renders unverified outcomes with the evidence gap flagged', async () => {
    h = await runTurn([
      { type: 'text_delta', text: 'done' },
      { type: 'turn_complete' },
      {
        type: 'agent:job_outcome',
        outcome: outcome({
          status: 'unverified',
          stopReason: 'evidence_io_error',
          reasons: ['evidence_io_error'],
          assurance: 'none',
          evidenceComplete: false,
          reservedCostUsd: 0.25,
        }),
      },
    ]);

    await h.waitForText('Job unverified (evidence_io_error)', 5000);
    const frame = h.plainFrame();
    expect(frame).toContain('evidence incomplete');
    // The notice wraps at terminal width; assert the amount and the label separately.
    expect(frame).toContain('$0.2500');
    expect(frame).toContain('reserved');
  });

  it('shows the outcome notice exactly once even if the event repeats', async () => {
    const event = {
      type: 'agent:job_outcome',
      outcome: outcome({ jobId: 'job-dup' }),
    };
    h = await runTurn([
      { type: 'text_delta', text: 'done' },
      { type: 'turn_complete' },
      event,
      event,
    ]);

    await h.waitForText('Job succeeded (task_satisfied)', 5000);
    const frame = h.plainFrame();
    const occurrences = frame.split('Job succeeded (task_satisfied)').length - 1;
    expect(occurrences).toBe(1);
  });

  it('shows startup crash-recovery findings as transcript notices', async () => {
    h = await renderApp({
      width: 100,
      height: 30,
      recoveryNotes: [
        'Recovery: job job-crash — needs_attention (an interrupted operation has unknown external effects)',
      ],
    });

    await h.waitForText('Recovery: job job-crash', 5000);
    const frame = h.plainFrame();
    expect(frame).toContain('needs_attention');
    expect(frame).toContain('unknown external effects');
  });
});
