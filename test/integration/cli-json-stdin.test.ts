// JT-06 / JT-13: real CLI `--json` stdin mode with multiple jobs.
//
// Drives the actual CLI entry point (via tsx) in a child process, feeds two
// prompts over stdin, closes stdin, and verifies:
//   - stdout is clean NDJSON (no banner/debug text),
//   - every job gets exactly one terminal `agent:job_outcome`,
//   - the aggregate exit code is 0 only when all jobs succeeded,
//   - stdin EOF waits for all queued jobs to finish (both ledger outcomes on
//     disk), and
//   - a failing job makes the aggregate exit code 1.

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { startProviderServer } from '../fixtures/trusted-job/provider-server.mjs';

interface CliRunResult {
  code: number;
  stdout: string;
  stderr: string;
}

const REPO_ROOT = path.resolve('.');
const CLI_ENTRY = path.join(REPO_ROOT, 'src', 'main.ts');

let workspace: string;
let ledgerRoot: string;

beforeAll(() => {
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'kc-json-stdin-ws-'));
  ledgerRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'kc-json-stdin-ledger-'));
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

function runCli(
  input: string,
  baseUrl: string,
  extraEnv: Record<string, string> = {},
): Promise<CliRunResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      [
        '--import', 'tsx',
        CLI_ENTRY,
        '--json',
        '--cwd', workspace,
        '--provider', 'openai',
        '--model', 'gpt-4o',
        // Scripted provider drives tool calls; the fixture has no human approver.
        '--dangerously-skip-permissions',
        '--max-budget', '1',
        '--max-turns', '8',
      ],
      {
        cwd: REPO_ROOT,
        env: {
          ...process.env,
          KC_API_KEY: 'stdin-test-key',
          KC_API_BASE_URL: baseUrl,
          KC_SANDBOX_FAIL_IF_NO_SANDBOX: 'false',
          KC_JOB_LEDGER_DIR: ledgerRoot,
          LOG_LEVEL: 'error',
          ...extraEnv,
        },
        stdio: ['pipe', 'pipe', 'pipe'],
      },
    );

    let stdout = '';
    let stderr = '';
    const timeout = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`CLI timed out\nstderr: ${stderr.slice(0, 2000)}`));
    }, 120_000);

    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => { stdout += chunk; });
    child.stderr.on('data', (chunk: string) => { stderr += chunk; });
    child.on('error', (error) => {
      clearTimeout(timeout);
      reject(error);
    });
    child.on('close', (code) => {
      clearTimeout(timeout);
      resolve({ code: code ?? 1, stdout, stderr });
    });

    child.stdin.write(input);
    child.stdin.end();
  });
}

interface ParsedEvent {
  type?: string;
  payload?: {
    type?: string;
    outcome?: { jobId?: string; status?: string };
    [key: string]: unknown;
  };
  [key: string]: unknown;
}

function parseNdjson(stdout: string): ParsedEvent[] {
  const lines = stdout.split('\n').map((line) => line.trim()).filter(Boolean);
  return lines.map((line) => {
    try {
      return JSON.parse(line) as ParsedEvent;
    } catch {
      throw new Error(`non-JSON line on stdout: ${line.slice(0, 300)}`);
    }
  });
}

function jobOutcomes(events: ParsedEvent[]): Array<{ jobId?: string; status?: string }> {
  return events
    .filter((event) => event.payload?.type === 'agent:job_outcome')
    .map((event) => event.payload!.outcome!);
}

function journalFiles(): string[] {
  const found: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name === 'ledger.jsonl') found.push(full);
    }
  };
  walk(ledgerRoot);
  return found;
}

function outcomeStatuses(files: string[] = journalFiles()): string[] {
  return files.map((file) => {
    const lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
    const outcome = lines
      .map((line) => JSON.parse(line) as { payload?: { kind?: string; outcome?: { status?: string } } })
      .find((record) => record.payload?.kind === 'outcome');
    return outcome?.payload?.outcome?.status ?? 'missing';
  });
}

describe('CLI --json stdin mode (JT-06)', () => {
  it('runs two queued jobs, emits one outcome each, and exits 0', async () => {
    const provider = await startProviderServer({ mode: 'ok' });
    try {
      const result = await runCli(
        'Create proof.txt, read it, then undo the write.\nSummarize what you did.\n',
        provider.baseUrl,
      );

      expect(result.code).toBe(0);
      const events = parseNdjson(result.stdout);
      const outcomes = jobOutcomes(events);
      expect(outcomes).toHaveLength(2);

      const jobIds = outcomes.map((outcome) => outcome.jobId);
      expect(new Set(jobIds).size).toBe(2);
      for (const outcome of outcomes) {
        expect(outcome.status).toBe('succeeded');
      }

      // Stdin EOF waited for both finalizers, so both ledger outcomes exist.
      expect(outcomeStatuses().sort()).toEqual(['succeeded', 'succeeded']);
    } finally {
      await provider.close();
    }
  }, 180_000);

  it('aggregates a failing job into exit code 1 after all queued work drains', async () => {
    const provider = await startProviderServer({ mode: 'error' });
    try {
      const before = new Set(journalFiles());
      const result = await runCli('Say hello.\n', provider.baseUrl);

      expect(result.code).toBe(1);
      const events = parseNdjson(result.stdout);
      const outcomes = jobOutcomes(events);
      expect(outcomes).toHaveLength(1);
      expect(outcomes[0]!.status).not.toBe('succeeded');

      // The job is still finalized durably (failed, not silently dropped).
      const added = journalFiles().filter((file) => !before.has(file));
      const statuses = outcomeStatuses(added);
      expect(statuses).toHaveLength(1);
      expect(statuses[0]).not.toBe('succeeded');
    } finally {
      await provider.close();
    }
  }, 180_000);
});
