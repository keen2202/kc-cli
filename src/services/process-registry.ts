// JT-09: residual child-process registry (report-only).
//
// A SIGKILL of the CLI cannot run cleanup code, so a shell command's child may
// outlive the job. This registry records the pids the runtime spawns (with a
// process start time where the OS exposes one) and lets startup *report*
// survivors. It never kills them: pid reuse is real, so a survivor is only
// reported when the recorded start time still matches, otherwise it is marked
// unverified and left alone.
//
// Files live under runtime user data (`~/.kc-cli/runtime/children`) or
// `KC_PROCESS_REGISTRY_DIR` (tests/CI). One file per spawn keeps writes
// lock-free; the owner removes it when the process exits.

import { execFile, execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

export interface ChildProcessRecord {
  pid: number;
  /** Opaque OS start-time identity; null/'' means "cannot verify pid reuse". */
  startTime: string | null;
  commandPreview: string;
  recordedAt: number;
}

export interface RegistryScan {
  /** Alive with a matching start time: a genuine survivor of a crash. */
  residual: ChildProcessRecord[];
  /** Alive but the start time is missing/mismatched: pid may have been reused. */
  unverified: ChildProcessRecord[];
  /** Records for processes that no longer exist (cleaned up by the scan). */
  removed: number;
}

export function processRegistryDir(): string {
  const override = process.env.KC_PROCESS_REGISTRY_DIR;
  return override && override.trim().length > 0
    ? path.resolve(override)
    : path.join(os.homedir(), '.kc-cli', 'runtime', 'children');
}

export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Best-effort process start-time identity; null when the OS cannot provide it. */
export function readProcessStartTime(pid: number): string | null {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  try {
    if (process.platform === 'linux') {
      const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf-8');
      const close = stat.lastIndexOf(')');
      if (close < 0) return null;
      const fields = stat.slice(close + 2).split(' ');
      // Field 22 (starttime) is index 19 after the state field.
      return fields[19] ?? null;
    }
    if (process.platform === 'darwin') {
      const out = execFileSync(
        'ps',
        ['-o', 'lstart=', '-p', String(pid)],
        { encoding: 'utf-8', timeout: 3000, stdio: ['ignore', 'pipe', 'ignore'] },
      );
      return out.trim() || null;
    }
    // Windows start time needs a spawned helper; filled asynchronously below.
    if (process.platform === 'win32') {
      const script = `(Get-Process -Id ${pid} -ErrorAction SilentlyContinue).StartTime.ToUniversalTime().ToString('o')`;
      const out = execFileSync(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-Command', script],
        { encoding: 'utf-8', timeout: 5000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] },
      );
      return out.trim() || null;
    }
    return null;
  } catch {
    return null;
  }
}

function recordFile(pid: number, dir?: string): string {
  return path.join(dir ? path.resolve(dir) : processRegistryDir(), `${pid}-${process.pid}.json`);
}

/**
 * Record a freshly spawned child. Best-effort: registry failures must never
 * break command execution. Windows start time is filled asynchronously.
 */
export function registerChildProcess(input: {
  pid: number;
  commandPreview: string;
  /** Registry directory override (tests); defaults to runtime user data. */
  dir?: string;
}): string | null {
  if (!Number.isInteger(input.pid) || input.pid <= 0) return null;
  const filePath = recordFile(input.pid, input.dir);
  const record: ChildProcessRecord = {
    pid: input.pid,
    startTime: readProcessStartTime(input.pid),
    commandPreview: input.commandPreview.slice(0, 200),
    recordedAt: Date.now(),
  };
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, JSON.stringify(record), 'utf-8');
  } catch {
    return null;
  }
  if (record.startTime === null && process.platform === 'win32') {
    void fillWindowsStartTime(input.pid, filePath);
  }
  return filePath;
}

function fillWindowsStartTime(pid: number, filePath: string): void {
  const script = `(Get-Process -Id ${pid} -ErrorAction SilentlyContinue).StartTime.ToUniversalTime().ToString('o')`;
  execFile(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-Command', script],
    { timeout: 5000, windowsHide: true },
    (error, stdout) => {
      const startTime = !error && stdout ? stdout.trim() : '';
      if (!startTime) return;
      try {
        const record = JSON.parse(fs.readFileSync(filePath, 'utf-8')) as ChildProcessRecord;
        fs.writeFileSync(filePath, JSON.stringify({ ...record, startTime }), 'utf-8');
      } catch {
        /* record disappeared (process exited) */
      }
    },
  );
}

export function unregisterChildProcess(filePath: string | null): void {
  if (!filePath) return;
  try {
    fs.rmSync(filePath, { force: true });
  } catch {
    /* best-effort */
  }
}

/** Read the registry and classify entries. Never kills anything. */
export function scanChildProcessRegistry(options: { dir?: string } = {}): RegistryScan {
  const dir = options.dir ? path.resolve(options.dir) : processRegistryDir();
  const result: RegistryScan = { residual: [], unverified: [], removed: 0 };
  let entries: string[];
  try {
    entries = fs.readdirSync(dir);
  } catch {
    return result;
  }

  for (const entry of entries) {
    if (!entry.endsWith('.json')) continue;
    const filePath = path.join(dir, entry);
    let record: ChildProcessRecord;
    try {
      record = JSON.parse(fs.readFileSync(filePath, 'utf-8')) as ChildProcessRecord;
      if (!record || !Number.isInteger(record.pid) || record.pid <= 0) throw new Error('invalid');
    } catch {
      result.removed += 1;
      try {
        fs.rmSync(filePath, { force: true });
      } catch {
        /* best-effort */
      }
      continue;
    }

    if (!isProcessAlive(record.pid)) {
      result.removed += 1;
      try {
        fs.rmSync(filePath, { force: true });
      } catch {
        /* best-effort */
      }
      continue;
    }

    const currentStart = readProcessStartTime(record.pid);
    if (record.startTime && currentStart && record.startTime === currentStart) {
      result.residual.push(record);
    } else if (!record.startTime || !currentStart) {
      result.unverified.push(record);
    } else {
      // Alive but a different process now owns this pid: do not claim residual.
      result.unverified.push(record);
    }
  }

  return result;
}
