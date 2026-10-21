// JT-20/JT-03: `kc readiness --json` drives the real CLI config path.
//
// The loader-level tests cover evaluate/load directly; this one proves the CLI
// subcommand reads project settings, renders the structured acceptance plan and
// exits non-zero on an unapproved command reference.

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const REPO_ROOT = path.resolve('.');
const CLI_ENTRY = path.join(REPO_ROOT, 'src', 'main.ts');

let workspace: string;
let home: string;

beforeEach(() => {
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'kc-readiness-cli-ws-'));
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'kc-readiness-cli-home-'));
  fs.mkdirSync(path.join(workspace, '.kc-cli'), { recursive: true });
});

afterEach(() => {
  for (const dir of [workspace, home]) {
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {
      /* best-effort */
    }
  }
});

function writeSettings(settings: Record<string, unknown>): void {
  fs.writeFileSync(path.join(workspace, '.kc-cli', 'settings.json'), JSON.stringify(settings), 'utf-8');
}

interface CliResult {
  code: number;
  stdout: string;
  stderr: string;
}

function runReadiness(): Promise<CliResult> {
  return new Promise((resolve, reject) => {
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      KC_SANDBOX_FAIL_IF_NO_SANDBOX: 'false',
      LOG_LEVEL: 'error',
    };
    // Project settings must win over a developer shell's provider/model env.
    delete env.KC_PROVIDER;
    delete env.KC_MODEL;
    delete env.KC_API_KEY;

    const child = spawn(
      process.execPath,
      ['--import', 'tsx', CLI_ENTRY, '--json', '--cwd', workspace, 'readiness'],
      { cwd: REPO_ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] },
    );
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`readiness timed out\nstderr: ${stderr.slice(0, 2000)}`));
    }, 60_000);

    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => { stdout += chunk; });
    child.stderr.on('data', (chunk: string) => { stderr += chunk; });
    child.on('error', (error) => { clearTimeout(timer); reject(error); });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? 1, stdout, stderr });
    });
  });
}

function parseReport(stdout: string): any {
  const start = stdout.indexOf('{');
  expect(start).toBeGreaterThanOrEqual(0);
  return JSON.parse(stdout.slice(start));
}

describe('kc readiness CLI (JT-20)', () => {
  it('prints the structured approved checks and exits 0', async () => {
    writeSettings({
      provider: 'openai',
      model: 'gpt-4o',
      job: {
        strict: false,
        commands: [{ commandId: 'unit', command: 'npm test' }],
        checks: [{ id: 'unit-check', commandId: 'unit', required: true }],
      },
    });

    const result = await runReadiness();
    expect(result.code).toBe(0);
    const report = parseReport(result.stdout);
    expect(report.verification.required).toBe(true);
    expect(report.verification.runner).toBe('job.checks');
    expect(report.verification.checks).toEqual([
      { id: 'unit-check', commandId: 'unit', required: true, approved: true },
    ]);
    expect(report.verification.commands).toBe(1);
  }, 90_000);

  it('blocks with a machine-readable reason when a check references an unapproved command', async () => {
    writeSettings({
      provider: 'openai',
      model: 'gpt-4o',
      job: {
        strict: false,
        commands: [{ commandId: 'unit', command: 'npm test' }],
        checks: [{ id: 'unit-check', commandId: 'missing', required: true }],
      },
    });

    const result = await runReadiness();
    expect(result.code).toBe(1);
    const report = parseReport(result.stdout);
    expect(report.ready).toBe(false);
    expect(report.blockers.map((blocker: { code: string }) => blocker.code)).toContain(
      'verification_command_missing',
    );
    expect(report.verification.checks[0].approved).toBe(false);
  }, 90_000);
});
