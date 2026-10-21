// JT-08: ledger fault injection — write/flush failures must be observable and
// must not advance the sequence or fabricate a recorded outcome.

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  JobLedger,
  JobLedgerError,
  nodeLedgerIo,
  projectNamespace,
  type LedgerIo,
  type LedgerWriteHandle,
} from '../../src/state/job-ledger';
import { createJobContract } from '../../src/query/JobContract';
import { computeJobOutcome } from '../../src/query/JobOutcome';
import type { JobContract, JobOutcome } from '../../src/query/protocol';

let workspaceRoot: string;
let ledgerRoot: string;

beforeEach(() => {
  workspaceRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'kc-ledger-fault-ws-'));
  ledgerRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'kc-ledger-fault-root-'));
});

afterEach(() => {
  fs.rmSync(workspaceRoot, { recursive: true, force: true });
  fs.rmSync(ledgerRoot, { recursive: true, force: true });
});

function contract(): JobContract {
  return createJobContract(
    {
      intent: 'inspect',
      patchExpectation: 'must_not_change',
      workspaceRoot,
      baselineId: 'baseline-1',
    },
    {
      identity: { jobId: 'job-1', sessionId: 'session-1' },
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

interface Faults {
  failWrite?: boolean;
  failSync?: boolean;
  failOpen?: boolean;
  failRead?: boolean;
}

function faultingIo(faults: Faults): LedgerIo {
  return {
    ...nodeLedgerIo,
    async openAppend(file: string): Promise<LedgerWriteHandle> {
      if (faults.failOpen) throw new Error('open denied');
      const handle = await nodeLedgerIo.openAppend(file);
      return {
        async write(data: string): Promise<void> {
          if (faults.failWrite) throw new Error('disk full');
          await handle.write(data);
        },
        async sync(): Promise<void> {
          if (faults.failSync) throw new Error('fsync failed');
          await handle.sync();
        },
        close: () => handle.close(),
      };
    },
    async readFile(file: string): Promise<string> {
      if (faults.failRead) throw new Error('read denied');
      return nodeLedgerIo.readFile(file);
    },
  };
}

function ledger(faults: Faults, syncOnWrite = true): JobLedger {
  return new JobLedger({ workspaceRoot, rootDir: ledgerRoot, io: faultingIo(faults), syncOnWrite });
}

function ledgerFile(): string {
  return path.join(ledgerRoot, projectNamespace(workspaceRoot), 'job-1', 'ledger.jsonl');
}

describe('JobLedger faults', () => {
  it('reports a write failure and does not advance the sequence', async () => {
    const faults: Faults = { failWrite: true };
    const store = ledger(faults);
    await expect(store.open(contract())).rejects.toMatchObject({
      code: 'ledger_io_error',
    });

    faults.failWrite = false;
    const read = await store.open(contract());
    expect(read.contract).not.toBeNull();
    expect(read.lastSeq).toBe(1);
    expect(read.recordCount).toBe(1);
  });

  it('reports an fsync failure instead of claiming durability', async () => {
    const faults: Faults = { failSync: true };
    const store = ledger(faults);
    await expect(store.open(contract())).rejects.toBeInstanceOf(JobLedgerError);
  });

  it('reports an open failure', async () => {
    const store = ledger({ failOpen: true });
    await expect(store.open(contract())).rejects.toMatchObject({ code: 'ledger_io_error' });
  });

  it('reports a read failure instead of treating the ledger as empty', async () => {
    const healthy = ledger({});
    await healthy.open(contract());
    await expect(ledger({ failRead: true }).read('job-1')).rejects.toMatchObject({
      code: 'ledger_io_error',
    });
  });

  it('does not record an outcome when the append fails', async () => {
    const store = ledger({});
    const job = contract();
    await store.open(job);

    const faults: Faults = { failWrite: true };
    const failing = ledger(faults);
    await expect(failing.recordOutcome('job-1', outcomeFor(job))).rejects.toMatchObject({
      code: 'ledger_io_error',
    });
    expect(await healthyHasOutcome()).toBe(false);

    faults.failWrite = false;
    const recorded = await failing.recordOutcome('job-1', outcomeFor(job));
    expect(recorded.recorded).toBe(true);
    expect(await healthyHasOutcome()).toBe(true);

    async function healthyHasOutcome(): Promise<boolean> {
      return new JobLedger({ workspaceRoot, rootDir: ledgerRoot }).hasOutcome('job-1');
    }
  });

  it('treats a file containing only a partial first record as empty-but-truncated', async () => {
    const store = ledger({});
    const dir = path.dirname(ledgerFile());
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(ledgerFile(), '{"schemaVersion":1,"jobId":"job-1"', 'utf-8');

    const read = await store.read('job-1');
    expect(read.truncatedTail).toBe(true);
    expect(read.recordCount).toBe(0);
    expect(read.contract).toBeNull();

    const opened = await store.open(contract());
    expect(opened.lastSeq).toBe(1);
    expect(opened.contract?.jobId).toBe('job-1');
  });
});
