// JT-23 (JTR-SPEC §5.14): ledger retention and GC.
//
// Terminal jobs expire by age or by the project byte budget; unresolved jobs,
// protected ids and corrupt ledgers are never deleted.

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { JobLedger } from '../../src/state/job-ledger';
import { pruneJobLedgers, DEFAULT_JOB_RETENTION } from '../../src/state/job-retention';
import { createJobContract } from '../../src/query/JobContract';
import { computeJobOutcome } from '../../src/query/JobOutcome';
import type { JobContract } from '../../src/query/protocol';

let workspace: string;
let ledgerRoot: string;

beforeEach(() => {
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'kc-retention-ws-'));
  ledgerRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'kc-retention-ledger-'));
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

function ledger(): JobLedger {
  return new JobLedger({ workspaceRoot: workspace, rootDir: ledgerRoot });
}

function contract(jobId: string): JobContract {
  return createJobContract(
    {
      intent: 'inspect',
      patchExpectation: 'must_not_change',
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

async function terminalJob(store: JobLedger, jobId: string): Promise<string> {
  const job = contract(jobId);
  await store.open(job);
  await store.recordOutcome(
    jobId,
    computeJobOutcome({
      contract: job,
      stopReason: 'task_satisfied',
      workspaceDigest: 'sha256:x',
      modifiedFiles: [],
      verification: [],
      evidenceComplete: true,
      usageQuality: 'unknown',
    }),
  );
  return store.jobDirectory(jobId);
}

async function interruptedJob(store: JobLedger, jobId: string): Promise<void> {
  await store.open(contract(jobId));
}

function ageJob(dir: string, ageMs: number): void {
  const when = new Date(Date.now() - ageMs);
  fs.utimesSync(path.join(dir, 'ledger.jsonl'), when, when);
}

describe('pruneJobLedgers', () => {
  it('deletes expired terminal jobs and keeps fresh, unresolved, protected and corrupt ledgers', async () => {
    const store = ledger();
    const oldDir = await terminalJob(store, 'job-old');
    await terminalJob(store, 'job-fresh');
    await interruptedJob(store, 'job-active');
    const protectedDir = await terminalJob(store, 'job-protected');
    await terminalJob(store, 'job-corrupt');

    ageJob(oldDir, 40 * 24 * 60 * 60 * 1000);
    ageJob(protectedDir, 40 * 24 * 60 * 60 * 1000);
    const corruptDir = store.jobDirectory('job-corrupt');
    ageJob(corruptDir, 40 * 24 * 60 * 60 * 1000);
    fs.writeFileSync(path.join(corruptDir, 'ledger.jsonl'), 'not json\n', 'utf-8');

    const result = await pruneJobLedgers({
      ledger: store,
      policy: { maxAgeDays: 30, maxBytes: 0 },
      protectedJobIds: ['job-protected'],
    });

    expect(result.deleted).toEqual(['job-old']);
    expect(result.keptUnresolved).toContain('job-active');
    expect(result.keptProtected).toContain('job-protected');
    expect(result.keptCorrupt).toContain('job-corrupt');
    expect(result.kept).toContain('job-fresh');
    expect(fs.existsSync(store.jobDirectory('job-old'))).toBe(false);
    expect(fs.existsSync(store.jobDirectory('job-fresh'))).toBe(true);
  });

  it('deletes the oldest terminal jobs when the byte budget is exceeded', async () => {
    const store = ledger();
    await terminalJob(store, 'job-a');
    await terminalJob(store, 'job-b');
    await interruptedJob(store, 'job-active');

    // Force a tiny budget: everything terminal must go (oldest first).
    const result = await pruneJobLedgers({
      ledger: store,
      policy: { maxAgeDays: 3650, maxBytes: 1 },
    });

    expect(result.deleted).toEqual(['job-a', 'job-b']);
    expect(result.keptUnresolved).toContain('job-active');
    expect(result.overBudget).toBe(true); // the unresolved job still occupies space
    expect(fs.existsSync(store.jobDirectory('job-a'))).toBe(false);
    expect(fs.existsSync(store.jobDirectory('job-active'))).toBe(true);
  });

  it('reports over-budget without deleting unresolved work', async () => {
    const store = ledger();
    await interruptedJob(store, 'job-active');

    const result = await pruneJobLedgers({
      ledger: store,
      policy: { maxAgeDays: 3650, maxBytes: 1 },
    });

    expect(result.deleted).toEqual([]);
    expect(result.keptUnresolved).toEqual(['job-active']);
    expect(result.overBudget).toBe(true);
  });

  it('is a no-op for a workspace with no ledger namespace', async () => {
    const result = await pruneJobLedgers({ ledger: ledger() });
    expect(result.deleted).toEqual([]);
    expect(result.bytesBefore).toBe(0);
    expect(result.overBudget).toBe(false);
  });

  it('keeps fresh terminal jobs within the age and size limits', async () => {
    const store = ledger();
    await terminalJob(store, 'job-a');
    const result = await pruneJobLedgers({
      ledger: store,
      policy: { ...DEFAULT_JOB_RETENTION, maxBytes: 10 * 1024 * 1024 },
    });
    expect(result.deleted).toEqual([]);
    expect(result.kept).toEqual(['job-a']);
    expect(result.overBudget).toBe(false);
  });
});
