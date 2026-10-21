// JT-09: a real SIGKILL while a job is in flight.
//
// The CLI writes the job header eagerly (no side effect yet), then blocks on a
// provider request that never answers. The test kills the process with SIGKILL
// and reconciles from the durable ledger: the job must be discoverable, marked
// interrupted, expose no fabricated outcome, and never replay anything.

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { startProviderServer } from '../fixtures/trusted-job/provider-server.mjs';
import { JobLedger } from '../../src/state/job-ledger';
import { listLedgerJobIds, recoverJob } from '../../src/state/job-recovery';

const REPO_ROOT = path.resolve('.');
const CLI_ENTRY = path.join(REPO_ROOT, 'src', 'main.ts');

let workspace: string;
let ledgerRoot: string;

beforeAll(() => {
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'kc-sigkill-ws-'));
  ledgerRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'kc-sigkill-ledger-'));
});

afterAll(() => {
  for (const dir of [workspace, ledgerRoot]) {
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {
      /* best-effort */
    }
  }
});

function failedLedgerFiles(): string[] {
  const found: string[] = [];
  const walk = (dir: string): void => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name === 'ledger.jsonl') found.push(full);
    }
  };
  walk(ledgerRoot);
  return found;
}

async function waitForLedger(timeoutMs: number): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (failedLedgerFiles().length > 0) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error('timed out waiting for the CLI to write its job ledger header');
}

describe('SIGKILL recovery (JT-09)', () => {
  it('recovers an interrupted job that was killed before any side effect', async () => {
    const provider = await startProviderServer({ mode: 'hang' });
    let child: ChildProcess | null = null;
    try {
      child = spawn(
        process.execPath,
        [
          '--import', 'tsx',
          CLI_ENTRY,
          '--print',
          '--cwd', workspace,
          '--provider', 'openai',
          '--model', 'gpt-4o',
          '--dangerously-skip-permissions',
          '--max-turns', '3',
          'Say hello.',
        ],
        {
          cwd: REPO_ROOT,
          env: {
            ...process.env,
            KC_API_KEY: 'sigkill-key',
            KC_API_BASE_URL: provider.baseUrl,
            KC_SANDBOX_FAIL_IF_NO_SANDBOX: 'false',
            KC_JOB_LEDGER_DIR: ledgerRoot,
            LOG_LEVEL: 'error',
          },
          stdio: ['ignore', 'pipe', 'pipe'],
        },
      );

      await waitForLedger(30_000);
      child.kill('SIGKILL');
      await new Promise<void>((resolve) => child!.once('close', () => resolve()));
      expect(child.exitCode !== 0 || child.signalCode === 'SIGKILL').toBe(true);

      // Reconcile exactly like the startup report does.
      const ledger = new JobLedger({ workspaceRoot: workspace, rootDir: ledgerRoot });
      const jobIds = await listLedgerJobIds(ledger);
      expect(jobIds).toHaveLength(1);

      const report = await recoverJob({ ledger, jobId: jobIds[0]!, workspaceRoot: workspace });
      expect(report.status).toBe('interrupted');
      expect(report.contract?.jobId).toBe(jobIds[0]);
      expect(report.outcome).toBeNull();
      expect(report.operations).toEqual([]);
      expect(report.unknownEffects).toEqual([]);
      expect(report.requiresOperator).toBe(false);

      // No side effect existed, so nothing may have been replayed or created.
      expect(fs.readdirSync(workspace)).toEqual([]);
    } finally {
      if (child && child.exitCode === null && child.signalCode === null) {
        child.kill('SIGKILL');
      }
      await provider.close();
    }
  }, 120_000);
});
