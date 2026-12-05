// JT-09 (JTR-SPEC §5.6): crash-recovery reconciliation from the durable ledger.
//
// The durable state after a crash is exactly what the ledger contains plus the
// bytes left in the workspace. These tests construct that state directly (a
// killed child leaves the same files), then assert what recovery may claim:
// proven pre-image / post-image, conflicts, unknown external effects and
// identity mismatches. Nothing is auto-replayed.

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { JobLedger, JobLedgerError } from '../../src/state/job-ledger';
import {
  formatRecoveryLine,
  jobsRequiringAttention,
  listLedgerJobIds,
  recoverJob,
  recoverWorkspaceJobs,
} from '../../src/state/job-recovery';
import { createJobContract } from '../../src/query/JobContract';
import { computeJobOutcome } from '../../src/query/JobOutcome';
import { hashContent } from '../../src/services/workspace-snapshot';
import { FileBudgetLeaseLedger } from '../../src/services/budget/budget-ledger-file';
import type { JobContract, JobOutcome } from '../../src/core/job.js';
import type { OperationRecord } from '../../src/state/protocol';

let workspace: string;
let ledgerRoot: string;

beforeEach(() => {
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'kc-recovery-ws-'));
  ledgerRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'kc-recovery-ledger-'));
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

function contract(jobId = 'job-1'): JobContract {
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

function outcomeFor(job: JobContract): JobOutcome {
  return computeJobOutcome({
    contract: job,
    stopReason: 'task_satisfied',
    workspaceDigest: 'sha256:delivered',
    modifiedFiles: ['a.ts'],
    verification: [],
    evidenceComplete: true,
    usageQuality: 'unknown',
  });
}

function ledger(): JobLedger {
  return new JobLedger({ workspaceRoot: workspace, rootDir: ledgerRoot });
}

function write(relative: string, content: string): void {
  const full = path.join(workspace, relative);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, 'utf-8');
}

function hashOf(content: string): string {
  return hashContent(content);
}

async function runningOperation(
  store: JobLedger,
  jobId: string,
  operation: {
    operationId: string;
    toolName?: string;
    fileHashes?: OperationRecord['fileHashes'];
  },
): Promise<void> {
  await store.open(contract(jobId));
  await store.recordOperation(jobId, {
    schemaVersion: 1,
    jobId,
    operationId: operation.operationId,
    seq: 1,
    state: 'running',
    kind: operation.fileHashes ? 'tool' : 'verification',
    toolName: operation.toolName ?? 'FileWrite',
    contractRevision: 1,
    startedAt: Date.now(),
    ...(operation.fileHashes ? { fileHashes: operation.fileHashes } : {}),
  });
}

describe('job recovery (JT-09)', () => {
  it('reports a recorded terminal outcome and does not resume the loop', async () => {
    const job = contract();
    const store = ledger();
    await store.open(job);
    await store.recordOutcome(job.jobId, outcomeFor(job));

    const report = await recoverJob({ ledger: store, jobId: job.jobId, workspaceRoot: workspace });
    expect(report.status).toBe('completed');
    expect(report.outcome?.status).toBe('succeeded');
    expect(report.requiresOperator).toBe(false);
    expect(report.notes.join('\n')).toContain('not resumed');
  });

  it('treats a missing ledger as a legacy session (messages only, unverified)', async () => {
    const report = await recoverJob({
      ledger: ledger(),
      jobId: 'job-missing',
      workspaceRoot: workspace,
    });
    expect(report.status).toBe('missing');
    expect(report.legacy).toBe(true);
    expect(report.requiresOperator).toBe(false);
    expect(report.notes.join('\n')).toContain('legacy session');
  });

  it('proves a file operation was not executed when the pre-image is intact', async () => {
    write('a.ts', 'before\n');
    const before = hashOf('before\n');
    const store = ledger();
    await runningOperation(store, 'job-1', {
      operationId: 'op-1',
      fileHashes: { [path.join(workspace, 'a.ts')]: { before, after: hashOf('after\n') } },
    });

    const report = await recoverJob({ ledger: store, jobId: 'job-1', workspaceRoot: workspace });
    expect(report.status).toBe('interrupted');
    expect(report.operations[0]).toMatchObject({ decision: 'not_executed', matchedBefore: ['a.ts'] });
    expect(report.requiresOperator).toBe(false);
    expect(report.unknownEffects).toEqual([]);
  });

  it('proves a file operation was applied when the post-image is present', async () => {
    write('a.ts', 'after\n');
    const store = ledger();
    await runningOperation(store, 'job-1', {
      operationId: 'op-1',
      fileHashes: { [path.join(workspace, 'a.ts')]: { before: hashOf('before\n'), after: hashOf('after\n') } },
    });

    const report = await recoverJob({ ledger: store, jobId: 'job-1', workspaceRoot: workspace });
    expect(report.operations[0]).toMatchObject({ decision: 'applied', matchedAfter: ['a.ts'] });
    expect(report.status).toBe('interrupted');
  });

  it('flags content that matches neither image as a conflict needing an operator', async () => {
    write('a.ts', 'someone else changed this\n');
    const store = ledger();
    await runningOperation(store, 'job-1', {
      operationId: 'op-1',
      fileHashes: { [path.join(workspace, 'a.ts')]: { before: hashOf('before\n'), after: hashOf('after\n') } },
    });

    const report = await recoverJob({ ledger: store, jobId: 'job-1', workspaceRoot: workspace });
    expect(report.operations[0]?.decision).toBe('conflict');
    expect(report.status).toBe('needs_attention');
    expect(report.requiresOperator).toBe(true);
    expect(report.unknownEffects).toContain('FileWrite:op-1');
  });

  it('flags a partially applied multi-file operation as a conflict', async () => {
    write('a.ts', 'after\n');
    write('b.ts', 'before\n');
    const store = ledger();
    await runningOperation(store, 'job-1', {
      operationId: 'op-1',
      fileHashes: {
        [path.join(workspace, 'a.ts')]: { before: hashOf('before\n'), after: hashOf('after\n') },
        [path.join(workspace, 'b.ts')]: { before: hashOf('before\n'), after: hashOf('after\n') },
      },
    });

    const report = await recoverJob({ ledger: store, jobId: 'job-1', workspaceRoot: workspace });
    expect(report.operations[0]).toMatchObject({
      decision: 'conflict',
      matchedAfter: ['a.ts'],
      matchedBefore: ['b.ts'],
    });
    expect(report.requiresOperator).toBe(true);
  });

  it('marks a shell operation without receipts as unknown and never replays it', async () => {
    const store = ledger();
    await runningOperation(store, 'job-1', { operationId: 'op-shell', toolName: 'Bash' });

    const report = await recoverJob({ ledger: store, jobId: 'job-1', workspaceRoot: workspace });
    expect(report.operations[0]).toMatchObject({ decision: 'unknown', toolName: 'Bash' });
    expect(report.status).toBe('needs_attention');
    expect(report.unknownEffects).toEqual(['Bash:op-shell']);
    expect(report.notes.join('\n')).toContain('unknown external effects');
  });

  it('keeps outstanding budget reservations and reports them', async () => {
    const job = contract();
    const store = ledger();
    await store.open(job);
    await store.recordCheckpoint(job.jobId, {
      schemaVersion: 1,
      jobId: job.jobId,
      seq: 1,
      createdAt: Date.now(),
      contract: job,
      workspaceDigest: 'sha256:baseline',
      pendingOperationIds: [],
      budgetReservationIds: ['req-a', 'req-b'],
    });

    const report = await recoverJob({ ledger: store, jobId: job.jobId, workspaceRoot: workspace });
    expect(report.pendingReservationIds).toEqual(['req-a', 'req-b']);
    expect(report.notes.join('\n')).toContain('no free reset');
    expect(formatRecoveryLine(report)).toContain('unsettled_reservations=2');
  });

  it('refuses to reconcile a ledger from another workspace', async () => {
    const job = contract();
    const store = ledger();
    await store.open(job);

    const other = fs.mkdtempSync(path.join(os.tmpdir(), 'kc-recovery-other-'));
    try {
      const report = await recoverJob({ ledger: store, jobId: job.jobId, workspaceRoot: other });
      expect(report.status).toBe('needs_attention');
      expect(report.requiresOperator).toBe(true);
      expect(report.notes.join('\n')).toContain('refusing to reconcile');
    } finally {
      fs.rmSync(other, { recursive: true, force: true });
    }
  });

  it('reports a corrupt ledger instead of pretending it is empty', async () => {
    const store = ledger();
    await store.open(contract());
    const file = path.join(store.jobDirectory('job-1'), 'ledger.jsonl');
    const tampered = fs.readFileSync(file, 'utf-8').replace('"intent":"modify"', '"intent":"inspect"');
    fs.writeFileSync(file, tampered, 'utf-8');

    const report = await recoverJob({ ledger: store, jobId: 'job-1', workspaceRoot: workspace });
    expect(report.status).toBe('corrupt');
    expect(report.requiresOperator).toBe(true);
    // The file is left untouched for inspection.
    expect(fs.readFileSync(file, 'utf-8')).toContain('"intent":"inspect"');
  });

  it('recovers all recorded jobs for the workspace with a bounded scan', async () => {
    write('a.ts', 'before\n');
    const store = ledger();
    for (const jobId of ['job-a', 'job-b', 'job-c']) {
      await store.open(contract(jobId));
    }

    const ids = await listLedgerJobIds(store);
    expect(ids).toEqual(['job-a', 'job-b', 'job-c']);

    const reports = await recoverWorkspaceJobs({ ledger: store, workspaceRoot: workspace, limit: 2 });
    expect(reports.map((report) => report.jobId)).toEqual(['job-b', 'job-c']);
    expect(jobsRequiringAttention(reports)).toEqual([]);
    expect(formatRecoveryLine(reports[0]!)).toContain('job-b');
  });

  it('distinguishes a recorded deletion from a creation that never happened', async () => {
    const store = ledger();
    await runningOperation(store, 'job-delete', {
      operationId: 'delete-file',
      fileHashes: { 'deleted.ts': { before: hashOf('previous file'), after: null } },
    });
    await runningOperation(store, 'job-create', {
      operationId: 'create-file',
      fileHashes: { 'missing.ts': { before: null, after: hashOf('new file') } },
    });
    const removed = await recoverJob({ ledger: store, jobId: 'job-delete', workspaceRoot: workspace });
    const absent = await recoverJob({ ledger: store, jobId: 'job-create', workspaceRoot: workspace });
    expect(removed.operations).toMatchObject([{ decision: 'applied', matchedAfter: ['deleted.ts'] }]);
    expect(absent.operations).toMatchObject([{ decision: 'not_executed', matchedBefore: ['missing.ts'] }]);
  });

  it('filters old and missing ledgers when a recovery timestamp is supplied', async () => {
    const store = ledger();
    await store.open(contract('job-old'));
    await store.open(contract('job-recent'));
    fs.mkdirSync(store.jobDirectory('job-missing'));
    const oldTime = new Date('2020-01-01T00:00:00Z');
    fs.utimesSync(path.join(store.jobDirectory('job-old'), 'ledger.jsonl'), oldTime, oldTime);

    const reports = await recoverWorkspaceJobs({ ledger: store, workspaceRoot: workspace, since: oldTime.getTime() + 60_000 });
    expect(reports.map(report => report.jobId)).toEqual(['job-recent']);
  });

  it('surfaces an incomplete tail as a crash during append without failing recovery', async () => {
    const store = ledger();
    await store.open(contract());
    const file = path.join(store.jobDirectory('job-1'), 'ledger.jsonl');
    fs.appendFileSync(file, '{"schemaVersion":1,"jobId":"job-1","seq":2,"payl', 'utf-8');

    const report = await recoverJob({ ledger: store, jobId: 'job-1', workspaceRoot: workspace });
    expect(report.truncatedTail).toBe(true);
    expect(report.status).toBe('interrupted');
    expect(report.notes.join('\n')).toContain('incomplete record');
  });

  it('exposes corrupt ledgers as a typed error when read directly', async () => {
    const store = ledger();
    await store.open(contract());
    const file = path.join(store.jobDirectory('job-1'), 'ledger.jsonl');
    fs.writeFileSync(file, 'not json\n', 'utf-8');
    await expect(store.read('job-1')).rejects.toBeInstanceOf(JobLedgerError);
  });
});

// JT-09: recovery discloses outstanding reservations from a shared budget file
// instead of silently freeing them.
describe('shared budget ledger disclosure (JT-09)', () => {
  it('reports unresolved reservations without releasing them', async () => {
    const budgetFile = path.join(ledgerRoot, 'shared-budget.json');
    const budget = new FileBudgetLeaseLedger({ filePath: budgetFile, limitUsd: 10 });
    expect(budget.reserve('req-open', 6).ok).toBe(true);

    const ledger = new JobLedger({ workspaceRoot: workspace, rootDir: ledgerRoot });
    await ledger.open(contract('job-budget'));

    const report = await recoverJob({
      ledger,
      jobId: 'job-budget',
      workspaceRoot: workspace,
      budgetLedgerPath: budgetFile,
    });

    expect(report.status).toBe('interrupted');
    expect(report.budget?.unresolvedReservations).toBe(1);
    expect(report.budget?.reservedUsd).toBeCloseTo(6, 6);
    expect(report.notes.join('\n')).toContain('unresolved reservation');
    // Recovery only reads: the reservation is still outstanding afterwards.
    expect(budget.snapshot().unresolvedReservations).toBe(1);
  });

  it('surfaces a corrupt budget file without failing recovery', async () => {
    const budgetFile = path.join(ledgerRoot, 'broken-budget.json');
    fs.writeFileSync(budgetFile, '{ not json', 'utf-8');

    const ledger = new JobLedger({ workspaceRoot: workspace, rootDir: ledgerRoot });
    await ledger.open(contract('job-budget-broken'));

    const report = await recoverJob({
      ledger,
      jobId: 'job-budget-broken',
      workspaceRoot: workspace,
      budgetLedgerPath: budgetFile,
    });

    expect(report.status).toBe('interrupted');
    expect(report.budget?.error).toContain('Corrupt budget ledger');
  });
});
