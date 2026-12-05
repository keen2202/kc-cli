// JT-09: child-process registry for crash survivors (report-only, pid-reuse safe).

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  isProcessAlive,
  registerChildProcess,
  scanChildProcessRegistry,
  unregisterChildProcess,
} from '../../src/services/infra/process-registry';

let dir: string;
let child: ChildProcess | null;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kc-proc-reg-'));
  child = null;
});

afterEach(() => {
  if (child && child.pid && isProcessAlive(child.pid)) child.kill('SIGKILL');
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  } catch {
    /* best-effort */
  }
});

function spawnSleeper(): ChildProcess {
  child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000);'], {
    stdio: 'ignore',
    windowsHide: true,
  });
  return child;
}

async function waitFor<T>(fn: () => T | null, ms = 5000): Promise<T> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    const value = fn();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error('timed out waiting for registry entry');
}

function readRecord(filePath: string): { startTime: string | null } | null {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf-8')) as { startTime: string | null };
  } catch {
    return null;
  }
}

describe('child-process registry (JT-09)', () => {
  it('reports an alive process with a matching start time as residual', async () => {
    const running = spawnSleeper();
    const file = registerChildProcess({ pid: running.pid!, commandPreview: 'node sleeper', dir });
    expect(file).not.toBeNull();
    await waitFor(() => {
      const record = readRecord(file!);
      return record && record.startTime ? record : null;
    });

    const scan = scanChildProcessRegistry({ dir });
    expect(scan.residual.map((entry) => entry.pid)).toContain(running.pid);
    expect(scan.unverified).toEqual([]);

    unregisterChildProcess(file);
  }, 20_000);

  it('drops dead processes instead of reporting them', async () => {
    const running = spawnSleeper();
    const file = registerChildProcess({ pid: running.pid!, commandPreview: 'node sleeper', dir });
    await waitFor(() => {
      const record = readRecord(file!);
      return record && record.startTime ? record : null;
    });

    const exited = new Promise<void>((resolve) => running.once('exit', () => resolve()));
    running.kill('SIGKILL');
    await exited;

    const scan = scanChildProcessRegistry({ dir });
    expect(scan.residual).toEqual([]);
    expect(scan.removed).toBeGreaterThanOrEqual(1);
    expect(fs.existsSync(file!)).toBe(false);
  }, 20_000);

  it('does not claim a pid whose start time no longer matches (pid reuse)', () => {
    fs.writeFileSync(
      path.join(dir, '424242-1.json'),
      JSON.stringify({
        pid: process.pid,
        startTime: 'not-the-real-start-time',
        commandPreview: 'npx vitest',
        recordedAt: Date.now(),
      }),
      'utf-8',
    );

    const scan = scanChildProcessRegistry({ dir });
    expect(scan.residual).toEqual([]);
    expect(scan.unverified.map((entry) => entry.commandPreview)).toContain('npx vitest');
  });

  it('removes corrupt registry files', () => {
    fs.writeFileSync(path.join(dir, 'bad.json'), '{nope', 'utf-8');
    const scan = scanChildProcessRegistry({ dir });
    expect(scan.removed).toBe(1);
    expect(fs.existsSync(path.join(dir, 'bad.json'))).toBe(false);
  });
});
