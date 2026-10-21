// JT-08 (JTR-SPEC §5.5/§5.6): durable, append-only job ledger.
//
// Real temporary directories: the contract under test is the on-disk record
// (sequence, checksum, idempotent outcome), not an in-memory fake.

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  JobLedger,
  JobLedgerError,
  canonicalJson,
  ledgerChecksum,
  projectNamespace,
  type LedgerEnvelope,
} from '../../src/state/job-ledger';
import { createJobContract } from '../../src/query/JobContract';
import { computeJobOutcome } from '../../src/query/JobOutcome';
import type { JobContract, JobOutcome } from '../../src/query/protocol';

let workspaceRoot: string;
let ledgerRoot: string;

beforeEach(() => {
  workspaceRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'kc-ledger-ws-'));
  ledgerRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'kc-ledger-root-'));
});

afterEach(() => {
  fs.rmSync(workspaceRoot, { recursive: true, force: true });
  fs.rmSync(ledgerRoot, { recursive: true, force: true });
});

function contract(jobId = 'job-1'): JobContract {
  return createJobContract(
    {
      intent: 'inspect',
      patchExpectation: 'must_not_change',
      workspaceRoot,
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
    modifiedFiles: [],
    verification: [],
    evidenceComplete: true,
    usageQuality: 'unknown',
  });
}

function ledger(): JobLedger {
  return new JobLedger({ workspaceRoot, rootDir: ledgerRoot });
}

function ledgerFile(jobId = 'job-1'): string {
  return path.join(ledgerRoot, projectNamespace(workspaceRoot), jobId, 'ledger.jsonl');
}

describe('JobLedger persistence', () => {
  it('writes a validated header and reports the job contract', async () => {
    const job = contract();
    const read = await ledger().open(job);

    expect(read.contract?.jobId).toBe('job-1');
    expect(read.contract?.revision).toBe(1);
    expect(read.recordCount).toBe(1);
    expect(read.lastSeq).toBe(1);
    expect(read.truncatedTail).toBe(false);
    expect(fs.existsSync(ledgerFile())).toBe(true);
  });

  it('keeps a contiguous sequence across checkpoints, operations and outcome', async () => {
    const job = contract();
    const store = ledger();
    await store.open(job);

    await store.recordCheckpoint('job-1', {
      schemaVersion: 1,
      jobId: 'job-1',
      seq: 1,
      createdAt: Date.now(),
      contract: job,
      workspaceDigest: 'sha256:baseline',
      pendingOperationIds: ['op-1'],
      budgetReservationIds: [],
    });
    await store.recordOperation('job-1', {
      schemaVersion: 1,
      jobId: 'job-1',
      operationId: 'op-1',
      seq: 1,
      state: 'running',
      kind: 'verification',
      toolName: 'Bash',
      commandId: 'test',
      contractRevision: 1,
      startedAt: Date.now(),
    });
    await store.recordOutcome('job-1', outcomeFor(job));

    const read = await store.read('job-1');
    expect(read.recordCount).toBe(4);
    expect(read.lastSeq).toBe(4);
    expect(read.checkpoints).toHaveLength(1);
    expect(read.operations).toHaveLength(1);
    expect(read.outcome?.status).toBe('succeeded');
  });

  it('records an outcome exactly once for a job', async () => {
    const job = contract();
    const store = ledger();
    await store.open(job);
    const outcome = outcomeFor(job);

    const first = await store.recordOutcome('job-1', outcome);
    const second = await store.recordOutcome('job-1', outcome);
    expect(first.recorded).toBe(true);
    expect(second.recorded).toBe(false);
    expect(second.outcome.status).toBe(outcome.status);

    const lines = fs.readFileSync(ledgerFile(), 'utf-8').trim().split('\n');
    const outcomeLines = lines.filter((line) => line.includes('"kind":"outcome"'));
    expect(outcomeLines).toHaveLength(1);
  });

  it('serializes concurrent outcome finalizers to one terminal record', async () => {
    const job = contract();
    const store = ledger();
    await store.open(job);
    const outcome = outcomeFor(job);

    const results = await Promise.all([
      store.recordOutcome('job-1', outcome),
      store.recordOutcome('job-1', outcome),
      store.recordOutcome('job-1', outcome),
    ]);
    expect(results.filter((result) => result.recorded)).toHaveLength(1);
    expect(results.filter((result) => !result.recorded)).toHaveLength(2);

    const lines = fs.readFileSync(ledgerFile(), 'utf-8').trim().split('\n');
    expect(lines.filter((line) => line.includes('"kind":"outcome"'))).toHaveLength(1);
  });

  it('survives a restart and continues the same sequence', async () => {
    const job = contract();
    const first = ledger();
    await first.open(job);
    await first.recordCheckpoint('job-1', {
      schemaVersion: 1,
      jobId: 'job-1',
      seq: 1,
      createdAt: Date.now(),
      contract: job,
      workspaceDigest: 'sha256:baseline',
      pendingOperationIds: [],
      budgetReservationIds: [],
    });

    const restarted = ledger();
    const loaded = await restarted.open(job);
    expect(loaded.lastSeq).toBe(2);

    await restarted.recordOutcome('job-1', outcomeFor(job));
    expect((await restarted.read('job-1')).lastSeq).toBe(3);
  });

  it('rejects a job id that could escape the ledger namespace', async () => {
    const store = ledger();
    expect(() => store.jobDirectory('../escape')).toThrow(JobLedgerError);
    await expect(
      store.append('../escape', { kind: 'note', note: 'nope' }),
    ).rejects.toMatchObject({ code: 'ledger_invalid_job_id' });
  });

  it('refuses a ledger path that resolves outside the ledger root', async () => {
    const job = contract('job-link');
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'kc-ledger-outside-'));
    const jobDir = path.join(ledgerRoot, projectNamespace(workspaceRoot), 'job-link');
    fs.mkdirSync(path.dirname(jobDir), { recursive: true });
    try {
      fs.symlinkSync(outside, jobDir, 'dir');
    } catch {
      fs.rmSync(outside, { recursive: true, force: true });
      return; // symlink creation is privileged on some Windows configurations
    }

    await expect(ledger().open(job)).rejects.toMatchObject({ code: 'ledger_outside_root' });
    fs.rmSync(outside, { recursive: true, force: true });
  });

  it('uses a per-workspace namespace', () => {
    expect(projectNamespace(workspaceRoot)).not.toBe(projectNamespace(path.join(workspaceRoot, 'x')));
    expect(projectNamespace(workspaceRoot)).toMatch(/^[0-9a-f]{16}$/);
  });
});

describe('JobLedger integrity', () => {
  it('ignores an incomplete tail record and repairs it before the next append', async () => {
    const job = contract();
    const store = ledger();
    await store.open(job);
    fs.appendFileSync(ledgerFile(), '{"schemaVersion":1,"jobId":"job-1","seq":2,"payl', 'utf-8');

    const readAfterCrash = await store.read('job-1');
    expect(readAfterCrash.truncatedTail).toBe(true);
    expect(readAfterCrash.recordCount).toBe(1);

    await store.recordOutcome('job-1', outcomeFor(job));

    const afterRepair = await ledger().read('job-1');
    expect(afterRepair.lastSeq).toBe(2);
    expect(afterRepair.truncatedTail).toBe(false);
    expect(afterRepair.recordCount).toBe(2);
    expect(afterRepair.outcome).not.toBeNull();
  });

  it('rejects a sequence gap instead of accepting a partial history', async () => {
    const job = contract();
    const store = ledger();
    await store.open(job);
    const payload = { kind: 'note' as const, note: 'second' };
    const envelope: LedgerEnvelope = {
      schemaVersion: 1,
      jobId: 'job-1',
      seq: 3, // skips 2
      recordedAt: Date.now(),
      checksum: ledgerChecksum(3, payload),
      payload,
    };
    fs.appendFileSync(ledgerFile(), `${JSON.stringify(envelope)}\n`, 'utf-8');

    await expect(store.read('job-1')).rejects.toMatchObject({ code: 'ledger_corrupt' });
  });

  it('rejects a tampered payload (checksum mismatch)', async () => {
    const job = contract();
    const store = ledger();
    await store.open(job);
    const original = fs.readFileSync(ledgerFile(), 'utf-8');
    const tampered = original.replace('"intent":"inspect"', '"intent":"modify"');
    expect(tampered).not.toBe(original);
    fs.writeFileSync(ledgerFile(), tampered, 'utf-8');

    await expect(store.read('job-1')).rejects.toMatchObject({ code: 'ledger_corrupt' });
  });

  it('refuses an unknown schema version instead of reinterpreting it', async () => {
    const job = contract();
    const store = ledger();
    await store.open(job);
    const original = JSON.parse(
      fs.readFileSync(ledgerFile(), 'utf-8').trim().split('\n')[0]!,
    ) as LedgerEnvelope;
    const upgraded = { ...original, schemaVersion: 2 };
    fs.writeFileSync(ledgerFile(), `${JSON.stringify(upgraded)}\n`, 'utf-8');

    await expect(store.read('job-1')).rejects.toMatchObject({
      code: 'ledger_schema_unsupported',
    });
  });

  it('rejects reopening a job under a different identity', async () => {
    const job = contract();
    await ledger().open(job);

    const otherSession = createJobContract(
      {
        intent: 'inspect',
        patchExpectation: 'must_not_change',
        workspaceRoot,
        baselineId: 'baseline-1',
      },
      {
        identity: { jobId: 'job-1', sessionId: 'session-2' },
        source: 'explicit',
        approvedCommandIds: new Set(),
      },
    );
    await expect(ledger().open(otherSession)).rejects.toMatchObject({ code: 'ledger_corrupt' });
  });
});

describe('canonicalJson', () => {
  it('is key-order independent and stable for nested values', () => {
    const a = { b: 1, a: { d: [1, 2, { z: true, y: null }], c: 'x' } };
    const b = { a: { c: 'x', d: [1, 2, { y: null, z: true }] }, b: 1 };
    expect(canonicalJson(a)).toBe(canonicalJson(b));
    expect(ledgerChecksum(1, { kind: 'note', note: 'x' })).toMatch(/^sha256:[0-9a-f]{64}$/);
  });
});
