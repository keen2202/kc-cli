// JT-09: startup recovery visibility (text + JSON mode).

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { reportJobRecovery } from '../../src/bootstrap/job-recovery-report';
import { JobLedger } from '../../src/state/job-ledger';
import { FileBudgetLeaseLedger } from '../../src/services/budget/budget-ledger-file';
import { createJobContract } from '../../src/query/JobContract';
import { computeJobOutcome } from '../../src/query/JobOutcome';
import type { JobContract } from '../../src/core/job.js';

let workspace: string;
let ledgerRoot: string;
const lines: Array<{ line: string; stream: 'stdout' | 'stderr' }> = [];

beforeEach(() => {
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'kc-recovery-report-ws-'));
  ledgerRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'kc-recovery-report-ledger-'));
  lines.length = 0;
});

afterEach(() => {
  for (const dir of [workspace, ledgerRoot]) {
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {
      /* best-effort */
    }
  }
});

function contract(jobId: string): JobContract {
  return createJobContract(
    {
      intent: 'modify',
      patchExpectation: 'must_change',
      workspaceRoot: workspace,
      baselineId: 'baseline-1',
    },
    {
      identity: { jobId, sessionId: 'session-1' },
      source: 'explicit',
      approvedCommandIds: new Set(),
    },
  );
}

function ledger(): JobLedger {
  return new JobLedger({ workspaceRoot: workspace, rootDir: ledgerRoot });
}

async function interruptedJob(store: JobLedger, jobId: string): Promise<void> {
  const job = contract(jobId);
  await store.open(job);
  await store.recordOperation(jobId, {
    schemaVersion: 1,
    jobId,
    operationId: `op-${jobId}`,
    seq: 1,
    state: 'running',
    kind: 'verification',
    toolName: 'Bash',
    contractRevision: 1,
    startedAt: Date.now(),
  });
}

function write(line: string, stream: 'stdout' | 'stderr'): void {
  lines.push({ line, stream });
}

describe('reportJobRecovery', () => {
  it('writes a warning for an interrupted job in text mode', async () => {
    const store = ledger();
    await interruptedJob(store, 'job-1');

    const reported = await reportJobRecovery({
      workspaceRoot: workspace,
      jsonMode: false,
      ledger: store,
      write,
    });

    expect(reported).toHaveLength(1);
    expect(reported[0]!.status).toBe('needs_attention');
    expect(lines).toHaveLength(2);
    expect(lines[0]!.stream).toBe('stdout');
    expect(lines[0]!.line).toContain('job-1');
    expect(lines[0]!.line).toContain('needs_attention');
    expect(lines[1]!.line).toContain('requires operator review');
  });

  it('emits machine-readable recovery on stderr in JSON mode', async () => {
    const store = ledger();
    await interruptedJob(store, 'job-json');

    await reportJobRecovery({
      workspaceRoot: workspace,
      jsonMode: true,
      ledger: store,
      write,
    });

    expect(lines).toHaveLength(1);
    expect(lines[0]!.stream).toBe('stderr');
    const payload = JSON.parse(lines[0]!.line) as Record<string, unknown>;
    expect(payload).toMatchObject({
      type: 'job:recovery',
      jobId: 'job-json',
      status: 'needs_attention',
      requiresOperator: true,
    });
    expect(Array.isArray(payload.unknownEffects)).toBe(true);
  });

  it('stays silent for completed jobs and legacy sessions', async () => {
    const store = ledger();
    const job = contract('job-done');
    await store.open(job);
    await store.recordOutcome(
      job.jobId,
      computeJobOutcome({
        contract: job,
        stopReason: 'task_satisfied',
        workspaceDigest: 'sha256:x',
        modifiedFiles: ['a.ts'],
        verification: [],
        evidenceComplete: true,
        usageQuality: 'unknown',
      }),
    );

    const reported = await reportJobRecovery({
      workspaceRoot: workspace,
      jsonMode: false,
      ledger: store,
      write,
    });
    expect(reported).toEqual([]);
    expect(lines).toEqual([]);
  });

  it('does not fail startup when no ledger exists', async () => {
    const reported = await reportJobRecovery({
      workspaceRoot: workspace,
      jsonMode: false,
      ledgerRoot,
      write,
    });
    expect(reported).toEqual([]);
    expect(lines).toEqual([]);
  });

  it('does not fail startup when the ledger cannot be read', async () => {
    const broken: Pick<JobLedger, 'directory' | 'read' | 'jobDirectory'> = {
      directory: path.join(ledgerRoot, 'missing'),
      async read() {
        throw new Error('disk unavailable');
      },
      jobDirectory: (jobId: string) => path.join(ledgerRoot, jobId),
    };

    const reported = await reportJobRecovery({
      workspaceRoot: workspace,
      jsonMode: false,
      ledger: broken as unknown as JobLedger,
      write,
    });
    expect(reported).toEqual([]);
    expect(lines).toEqual([]);
  });
});

// JT-09: the startup report also discloses shared-budget reservations.
describe('shared budget disclosure', () => {
  it('prints outstanding reservations from a shared budget file', async () => {
    const store = ledger();
    await interruptedJob(store, 'job-budget');
    const budgetFile = path.join(ledgerRoot, 'budget.json');
    const budget = new FileBudgetLeaseLedger({ filePath: budgetFile, limitUsd: 10 });
    expect(budget.reserve('req-open', 4).ok).toBe(true);

    const reports = await reportJobRecovery({
      workspaceRoot: workspace,
      jsonMode: false,
      ledger: store,
      budgetLedgerPath: budgetFile,
      write,
    });

    expect(reports).toHaveLength(1);
    expect(reports[0]!.budget?.unresolvedReservations).toBe(1);
    expect(lines.map((entry) => entry.line).join('\n')).toContain('shared budget: 1 unresolved reservation');
    // Disclosure is read-only.
    expect(budget.snapshot().unresolvedReservations).toBe(1);
  });
});
