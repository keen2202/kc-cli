import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { startProviderServer } from '../../test/fixtures/trusted-job/provider-server.mjs';

export async function withTemp(run) {
  const root = await mkdtemp(join(tmpdir(), 'kc-rust-probe-'));
  try {
    const dirs = { root, workspace: join(root, 'workspace'), home: join(root, 'home'), ledger: join(root, 'ledger') };
    await Promise.all([dirs.workspace, dirs.home, dirs.ledger].map((dir) => mkdir(dir)));
    return await run(dirs);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

export async function withProvider(mode, run) {
  const provider = await startProviderServer({ mode });
  try {
    return await run(provider);
  } finally {
    await provider.close();
  }
}

export function cliEnv(dirs, baseUrl) {
  return {
    PATH: process.env.PATH,
    LANG: 'C.UTF-8',
    HOME: dirs.home,
    KC_API_BASE_URL: baseUrl,
    KC_API_KEY: 'fixture-key',
    KC_JOB_LEDGER_DIR: dirs.ledger,
    KC_RUST_PROBE_LEDGER_DIR: dirs.ledger,
    KC_SANDBOX_FAIL_IF_NO_SANDBOX: 'false',
    LOG_LEVEL: 'error',
  };
}

export function inspectArgs(workspace) {
  return ['--json', '--job-mode', 'inspect', '--cwd', workspace, '--provider', 'openai', '--model', 'gpt-4o'];
}

export async function runEvents(command, args, { dirs, baseUrl, onStart, onEvent, timeoutMs = 60_000 }) {
  const started = performance.now();
  const child = spawn(command, args, { cwd: dirs.workspace, env: cliEnv(dirs, baseUrl) });
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  const events = [];
  let stderr = '';
  let failure;
  child.stderr.setEncoding('utf8').on('data', (chunk) => { stderr += chunk; });
  child.stdin.on('error', (error) => { if (error.code !== 'EPIPE') failure ??= error; });
  const timer = setTimeout(() => {
    failure ??= new Error(`timed out running ${command}`);
    child.kill('SIGKILL');
  }, timeoutMs);
  const terminated = new Promise((resolve) => {
    child.on('error', (error) => { failure ??= error; });
    child.on('close', (code, signal) => resolve({ code, signal }));
  });
  lines.on('line', (line) => {
    if (failure || !line.trim()) return;
    try {
      const now = performance.now();
      const event = JSON.parse(line);
      events.push(event);
      onEvent?.(event.payload, child, now);
    } catch (error) {
      failure = error;
      child.kill('SIGKILL');
    }
  });
  try {
    if (onStart) onStart(child);
    else child.stdin.end();
    const exit = await terminated;
    if (failure) throw new Error(`${failure.message}\n${stderr}`, { cause: failure });
    return { ...exit, events, stderr, started };
  } finally {
    clearTimeout(timer);
    lines.close();
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  }
}

export function outcomes(result) {
  assert.equal(result.signal, null, result.stderr);
  const first = result.events[0];
  const terminal = [];
  for (const [sequence, event] of result.events.entries()) {
    assert.equal(event.type, 'event');
    assert.equal(event.sequence, sequence);
    assert.ok(event.sessionId);
    assert.equal(event.sessionId, first.sessionId);
    if (event.payload.type === 'agent:job_outcome') terminal.push(event.payload.outcome);
  }
  assert.equal(new Set(terminal.map(({ jobId }) => jobId)).size, terminal.length);
  for (const outcome of terminal) assert.equal(outcome.schemaVersion, 1);
  return terminal;
}
