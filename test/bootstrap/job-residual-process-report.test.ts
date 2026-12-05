// JT-09: startup recovery also reports child processes left by a killed run.

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { reportJobRecovery } from '../../src/bootstrap/job-recovery-report';
import {
  isProcessAlive,
  registerChildProcess,
} from '../../src/services/infra/process-registry';

let workspace: string;
let ledgerRoot: string;
let registryDir: string;
let child: ChildProcess | null;
const lines: Array<{ line: string; stream: 'stdout' | 'stderr' }> = [];

beforeEach(() => {
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'kc-residual-ws-'));
  ledgerRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'kc-residual-ledger-'));
  registryDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kc-residual-reg-'));
  lines.length = 0;
  child = null;
});

afterEach(() => {
  if (child && child.pid && isProcessAlive(child.pid)) child.kill('SIGKILL');
  for (const dir of [workspace, ledgerRoot, registryDir]) {
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {
      /* best-effort */
    }
  }
});

function write(line: string, stream: 'stdout' | 'stderr'): void {
  lines.push({ line, stream });
}

async function registerSleeper(): Promise<string> {
  child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000);'], {
    stdio: 'ignore',
    windowsHide: true,
  });
  const file = registerChildProcess({
    pid: child.pid!,
    commandPreview: 'node -e setInterval',
    dir: registryDir,
  });
  expect(file).not.toBeNull();

  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    try {
      const record = JSON.parse(fs.readFileSync(file!, 'utf-8')) as { startTime: string | null };
      if (record.startTime) return file!;
    } catch {
      /* not written yet */
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error('start time was not recorded');
}

describe('startup residual process report (JT-09)', () => {
  it('prints surviving child processes without killing them', async () => {
    await registerSleeper();

    const reports = await reportJobRecovery({
      workspaceRoot: workspace,
      jsonMode: false,
      ledgerRoot,
      processRegistryDir: registryDir,
      write,
    });

    expect(reports).toEqual([]);
    const output = lines.map((entry) => entry.line).join('\n');
    expect(output).toContain('[process-residual]');
    expect(output).toContain('node -e setInterval');
    expect(output).toContain('not terminated automatically');
    // Report-only: the child must still be alive.
    expect(isProcessAlive(child!.pid!)).toBe(true);
  }, 30_000);

  it('emits a machine-readable residual event on stderr in JSON mode', async () => {
    await registerSleeper();

    await reportJobRecovery({
      workspaceRoot: workspace,
      jsonMode: true,
      ledgerRoot,
      processRegistryDir: registryDir,
      write,
    });

    const residual = lines
      .filter((entry) => entry.stream === 'stderr')
      .map((entry) => JSON.parse(entry.line) as { type?: string; pid?: number })
      .find((event) => event.type === 'process:residual');
    expect(residual?.pid).toBe(child!.pid);
  }, 30_000);
});
