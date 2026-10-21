// JT-09: recovery against a *real* crashed child process.
//
// A fixture child writes durable job state (header/checkpoint/operation and
// sometimes the side effect) and exits before recording a terminal outcome.
// The parent then reconciles what the ledger + workspace can prove. This is
// the child-process fault injection the task list asks for (the previous tests
// constructed the same state in-process).

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { JobLedger } from '../../src/state/job-ledger';
import { recoverJob } from '../../src/state/job-recovery';

const FIXTURE = path.resolve('test/fixtures/trusted-job/crash-writer.mjs');

let workspace: string;
let ledgerRoot: string;

beforeEach(() => {
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'kc-crash-ws-'));
  ledgerRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'kc-crash-ledger-'));
  fs.writeFileSync(path.join(workspace, 'a.ts'), 'export const a = 1;\n', 'utf-8');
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

function runCrash(jobId: string, mode: string): { code: number } {
  try {
    execFileSync(process.execPath, [FIXTURE, ledgerRoot, workspace, jobId, mode], {
      stdio: 'ignore',
    });
    return { code: 0 };
  } catch (error) {
    const code = (error as { status?: number }).status;
    return { code: typeof code === 'number' ? code : 1 };
  }
}

function ledger(): JobLedger {
  return new JobLedger({ workspaceRoot: workspace, rootDir: ledgerRoot });
}

describe('crash recovery with a real child process (JT-09)', () => {
  it('recovers a job that died right after preparing (no side effect)', async () => {
    const { code } = runCrash('job-prepared', 'prepared');
    expect(code).toBe(0);

    const report = await recoverJob({
      ledger: ledger(),
      jobId: 'job-prepared',
      workspaceRoot: workspace,
    });

    expect(report.status).toBe('interrupted');
    expect(report.outcome).toBeNull();
    expect(report.operations).toEqual([]);
    expect(report.requiresOperator).toBe(false);
  });

  it('proves the file operation never executed when the pre-image is intact', async () => {
    const { code } = runCrash('job-before', 'before-write');
    expect(code).toBe(0);

    const report = await recoverJob({
      ledger: ledger(),
      jobId: 'job-before',
      workspaceRoot: workspace,
    });

    expect(report.operations[0]).toMatchObject({
      operationId: 'op-crash',
      decision: 'not_executed',
      matchedBefore: ['a.ts'],
    });
    expect(report.requiresOperator).toBe(false);
    // Nothing was replayed: the workspace is still at the pre-image.
    expect(fs.readFileSync(path.join(workspace, 'a.ts'), 'utf-8')).toBe('export const a = 1;\n');
  });

  it('proves the side effect applied even though the child died before recording it', async () => {
    const { code } = runCrash('job-after', 'after-write');
    expect(code).toBe(1); // the child crashed mid-append

    const report = await recoverJob({
      ledger: ledger(),
      jobId: 'job-after',
      workspaceRoot: workspace,
    });

    expect(report.truncatedTail).toBe(true);
    expect(report.status).toBe('interrupted');
    expect(report.operations[0]).toMatchObject({
      decision: 'applied',
      matchedAfter: ['a.ts'],
    });
    // Recovery reports the fact; it does not roll it back or replay it.
    expect(fs.readFileSync(path.join(workspace, 'a.ts'), 'utf-8')).toBe('export const a = 2;\n');
    expect(report.notes.join('\n')).toContain('incomplete record');
  });

  it('keeps the surviving ledger readable after the crash', async () => {
    runCrash('job-after-read', 'after-write');
    const read = await ledger().read('job-after-read');
    expect(read.contract?.jobId).toBe('job-after-read');
    expect(read.operations).toHaveLength(1);
    expect(read.outcome).toBeNull();
    expect(read.truncatedTail).toBe(true);
  });
});
