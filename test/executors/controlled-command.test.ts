// JT-03 / JT-05: controlled command execution boundary.
//
// The registry is the authorization object, so tests drive the real permission
// engine for the deny path and a MockShell for process outcomes. No OS process
// is spawned: "did it run?" is observed through the shell's recorded commands.

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { Shell, ShellOptions, ShellResult } from '../../src/services/execution-env';
import type { SandboxManagerLike } from '../../src/tools/protocol';
import {
  createCommandRegistry,
  executeControlledCommand,
  CommandRegistryError,
  type ApprovedCommandSpec,
  type ControlledCommandOutcome,
} from '../../src/executors/controlledCommand';
import { initializeState, resetState } from '../../src/bootstrap/state';
import { LocalShell } from '../../src/services/execution-env-local';

let root: string;

class RecordingShell implements Shell {
  readonly commands: Array<{ command: string; options: ShellOptions }> = [];
  constructor(
    private readonly handler: (command: string) => ShellResult | Promise<ShellResult> =
      () => ({ stdout: 'ok', stderr: '', exitCode: 0, status: 'completed' }),
  ) {}

  async exec(command: string, options: ShellOptions): Promise<ShellResult> {
    this.commands.push({ command, options });
    return this.handler(command);
  }
}

function spec(overrides: Partial<ApprovedCommandSpec> = {}): ApprovedCommandSpec {
  return {
    commandId: 'test',
    command: 'npm test',
    ...overrides,
  };
}

function registry(specs: ApprovedCommandSpec[] = [spec()]) {
  return createCommandRegistry(specs, { workspaceRoot: root });
}

async function run(
  shell: Shell,
  options: {
    commandId?: string;
    sandbox?: SandboxManagerLike;
    requireSandbox?: boolean;
    authorize?: Parameters<typeof executeControlledCommand>[0]['authorize'];
    allowAsk?: Parameters<typeof executeControlledCommand>[0]['allowAsk'];
    pluginManager?: Parameters<typeof executeControlledCommand>[0]['pluginManager'];
    permissionConfig?: Parameters<typeof executeControlledCommand>[0]['permissionConfig'];
    signal?: AbortSignal;
    timeoutMs?: number;
    specs?: ApprovedCommandSpec[];
    onComplete?: (outcome: ControlledCommandOutcome) => void;
  } = {},
): Promise<ControlledCommandOutcome> {
  return executeControlledCommand({
    request: {
      commandId: options.commandId ?? 'test',
      origin: 'verification',
      ...(options.signal ? { signal: options.signal } : {}),
      ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    },
    registry: registry(options.specs),
    shell,
    ...(options.sandbox ? { sandbox: options.sandbox } : {}),
    ...(options.requireSandbox !== undefined ? { requireSandbox: options.requireSandbox } : {}),
    ...(options.authorize ? { authorize: options.authorize } : {}),
    ...(options.allowAsk ? { allowAsk: options.allowAsk } : {}),
    ...(options.pluginManager ? { pluginManager: options.pluginManager } : {}),
    ...(options.permissionConfig ? { permissionConfig: options.permissionConfig } : {}),
    ...(options.onComplete ? { onComplete: options.onComplete } : {}),
  });
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'kc-controlled-cmd-'));
  // Most cases here exercise process/sandbox mechanics, not the permission
  // prompt. Arm bypass for those; the dedicated ask tests below switch back to
  // non-interactive default mode.
  process.env.KC_ALLOW_BYPASS = '1';
  resetState();
  initializeState({ cwd: root, permissionMode: 'bypassPermissions' });
});

afterEach(() => {
  delete process.env.KC_ALLOW_BYPASS;
  fs.rmSync(root, { recursive: true, force: true });
  resetState();
  vi.useRealTimers();
});

describe('approved-command registry', () => {
  it('rejects duplicate ids, escaping cwd, multi-line commands and invalid timeouts', () => {
    expect(() =>
      createCommandRegistry([spec(), spec({ command: 'other' })], { workspaceRoot: root }),
    ).toThrow(CommandRegistryError);

    expect(() =>
      createCommandRegistry([spec({ cwd: '../outside' })], { workspaceRoot: root }),
    ).toThrow(/escapes the workspace root/);

    expect(() =>
      createCommandRegistry([spec({ command: 'npm test\nrm -rf /' })], { workspaceRoot: root }),
    ).toThrow(/single line/);

    expect(() =>
      createCommandRegistry([spec({ timeoutMs: 10 })], { workspaceRoot: root }),
    ).toThrow(/timeoutMs/);

    expect(() => createCommandRegistry([spec()], { workspaceRoot: 'relative/dir' })).toThrow(
      /workspaceRoot must be absolute/,
    );
  });

  it('rejects dangerous approved env names instead of silently dropping them', () => {
    expect(() =>
      createCommandRegistry([spec({ env: { NODE_OPTIONS: '--require attacker.js' } })], {
        workspaceRoot: root,
      }),
    ).toThrow(/cannot be safely forwarded/);
    expect(() =>
      createCommandRegistry([spec({ env: { 'BAD-KEY': 'x' } })], { workspaceRoot: root }),
    ).toThrow(/env key/);
  });

  it('resolves a relative cwd inside the workspace only', () => {
    fs.mkdirSync(path.join(root, 'pkg'), { recursive: true });
    const reg = createCommandRegistry([spec({ cwd: 'pkg' })], { workspaceRoot: root });
    expect(reg.resolveCwd(reg.get('test')!)).toBe(path.join(root, 'pkg'));
    expect(reg.resolveCwd(reg.get('test')!)).not.toBe('..');
  });
});

describe('executeControlledCommand', () => {
  it('does not execute an unapproved command reference', async () => {
    const shell = new RecordingShell();
    const outcome = await run(shell, { commandId: 'not-approved' });
    expect(outcome.status).toBe('denied');
    expect(outcome.error).toContain('unapproved_command');
    expect(shell.commands).toHaveLength(0);
  });

  it('refuses to execute an approved command when the permission engine denies it', async () => {
    const shell = new RecordingShell();
    // The real engine's bypass-immune destructive-command classifier denies this.
    const outcome = await run(shell, {
      specs: [spec({ command: 'rm -rf /' })],
    });
    expect(outcome.status).toBe('denied');
    expect(outcome.error).toMatch(/permission_denied|Dangerous command/);
    expect(outcome.authorization?.behavior).toBe('deny');
    expect(shell.commands).toHaveLength(0);
  });

  it('runs the exact approved command with a sanitized environment and structured exit code', async () => {
    const shell = new RecordingShell(() => ({
      stdout: 'Tests  3 passed (3)',
      stderr: '',
      exitCode: 0,
      status: 'completed',
    }));
    const outcome = await run(shell);
    expect(outcome.status).toBe('completed');
    expect(outcome.exitCode).toBe(0);
    expect(outcome.sandboxed).toBe(false);
    expect(shell.commands).toHaveLength(1);
    expect(shell.commands[0]!.command).toBe('npm test');
    expect(shell.commands[0]!.options.cwd).toBe(root);
    // Verification commands opt into whole-tree termination (JT-09).
    expect(shell.commands[0]!.options.killTree).toBe(true);
    // Safe env: KC_* credentials are not inherited.
    expect(Object.keys(shell.commands[0]!.options.env ?? {})).not.toContain('KC_API_KEY');
  });

  it('passes explicitly approved environment variables to the command', async () => {
    const shell = new RecordingShell();
    const outcome = await run(shell, { specs: [spec({ env: { MY_FLAG: 'approved' } })] });
    expect(outcome.status).toBe('completed');
    expect(shell.commands[0]!.options.env).toMatchObject({ MY_FLAG: 'approved' });
  });

  it('preserves a non-zero exit code instead of folding it to success', async () => {
    const shell = new RecordingShell(() => ({
      stdout: 'Tests  1 passed (1)',
      stderr: 'boom',
      exitCode: 1,
      status: 'completed',
    }));
    const outcome = await run(shell);
    expect(outcome.status).toBe('completed');
    expect(outcome.exitCode).toBe(1);
  });

  it('keeps exitCode null for timed-out and spawn-failed commands', async () => {
    const timedOut = await run(new RecordingShell(() => ({ stdout: '', stderr: '', exitCode: -1, status: 'timed_out' })));
    expect(timedOut.status).toBe('timed_out');
    expect(timedOut.exitCode).toBeNull();

    const spawnFailed = await run(
      new RecordingShell(() => {
        throw new Error('ENOENT');
      }),
    );
    expect(spawnFailed.status).toBe('spawn_error');
    expect(spawnFailed.exitCode).toBeNull();
    expect(spawnFailed.error).toContain('ENOENT');
  });

  it('enforces the approved timeout and never reports a completed exit code', async () => {
    vi.useFakeTimers();
    const shell = new RecordingShell(() => new Promise<ShellResult>(() => {}));
    const pending = run(shell, { timeoutMs: 1_000 });
    await vi.advanceTimersByTimeAsync(1_000);
    const outcome = await pending;
    expect(outcome.status).toBe('timed_out');
    expect(outcome.exitCode).toBeNull();
    expect(outcome.error).toContain('timeout');
  });

  it('does not start a command whose signal is already aborted', async () => {
    const shell = new RecordingShell();
    const controller = new AbortController();
    controller.abort();
    const outcome = await run(shell, { signal: controller.signal });
    expect(outcome.status).toBe('cancelled');
    expect(shell.commands).toHaveLength(0);
  });

  it('fails closed when the permission engine asks in non-interactive mode', async () => {
    delete process.env.KC_ALLOW_BYPASS;
    initializeState({ cwd: root, permissionMode: 'default' });
    const shell = new RecordingShell();
    const outcome = await run(shell);

    expect(outcome.status).toBe('denied');
    expect(outcome.authorization?.behavior).toBe('ask');
    expect(outcome.error).toContain('permission_ask_not_approved');
    expect(shell.commands).toHaveLength(0);
  });

  it('honors an explicit operator approval for a bare ask', async () => {
    delete process.env.KC_ALLOW_BYPASS;
    initializeState({ cwd: root, permissionMode: 'default' });
    const shell = new RecordingShell();
    const outcome = await run(shell, { allowAsk: (authorization) => authorization.behavior === 'ask' });

    expect(outcome.status).toBe('completed');
    expect(shell.commands).toHaveLength(1);
  });

  it('lets a real plugin deny rule override approval and bypass', async () => {
    // The permission engine applies plugin rules after security checks and
    // before bypass; a plugin deny must remain deny.
    initializeState({ cwd: root, permissionMode: 'bypassPermissions' });
    const shell = new RecordingShell();
    const outcome = await run(shell, {
      pluginManager: {
        getPluginPermissionRules: () => [
          { toolPattern: 'Bash', behavior: 'deny', priority: 0 },
        ],
      },
    });

    expect(outcome.status).toBe('denied');
    expect(outcome.authorization?.behavior).toBe('deny');
    expect(outcome.authorization?.decisionReasonType).toBe('plugin_rule');
    expect(shell.commands).toHaveLength(0);
  });

  it('stops waiting for authorization when the parent signal aborts', async () => {
    const shell = new RecordingShell();
    const controller = new AbortController();
    const pending = run(shell, {
      signal: controller.signal,
      authorize: () => new Promise(() => {}),
    });
    setTimeout(() => controller.abort('operator cancelled'), 5);

    const outcome = await pending;
    expect(outcome.status).toBe('cancelled');
    expect(shell.commands).toHaveLength(0);
  });

  it('returns cancelled promptly when a shell ignores the abort signal', async () => {
    const shell = new RecordingShell(() => new Promise<ShellResult>(() => {}));
    const controller = new AbortController();
    const pending = run(shell, { signal: controller.signal });
    setTimeout(() => controller.abort('operator cancelled'), 5);

    const outcome = await pending;
    expect(outcome.status).toBe('cancelled');
    expect(outcome.exitCode).toBeNull();
    expect(shell.commands).toHaveLength(1);
    expect(shell.commands[0]!.options.signal?.aborted).toBe(true);
  });

  it('does not leave a grandchild alive to write after a timeout', async () => {
    const lateFile = path.join(root, 'late-write.txt');
    const code = "setTimeout(()=>require('fs').writeFileSync('late-write.txt','late'),1500);setInterval(()=>{},1000)";
    const command = `${JSON.stringify(process.execPath)} -e ${JSON.stringify(code)}`;
    const outcome = await executeControlledCommand({
      request: { commandId: 'test', origin: 'verification', timeoutMs: 1_000 },
      registry: registry([spec({ command })]),
      shell: new LocalShell(),
    });

    expect(outcome.status).toBe('timed_out');
    await new Promise((resolve) => setTimeout(resolve, 1_200));
    expect(fs.existsSync(lateFile)).toBe(false);
  }, 20_000);

  it('blocks a strict check when no real sandbox backend exists', async () => {
    const shell = new RecordingShell();
    const outcome = await run(shell, { requireSandbox: true });
    expect(outcome.status).toBe('sandbox_unavailable');
    expect(shell.commands).toHaveLength(0);
  });

  it('runs through the sandbox wrapper and records that it was isolated', async () => {
    const shell = new RecordingShell(() => ({ stdout: '', stderr: '', exitCode: 0 }));
    const sandbox: SandboxManagerLike = {
      isAvailable: () => true,
      wrapCommand: (command) => `sandboxed(${command})`,
      getBackendName: () => 'fake-sandbox',
      shouldSandboxTool: () => 'run-sandboxed',
    };
    const outcome = await run(shell, { sandbox, requireSandbox: true });
    expect(outcome.status).toBe('completed');
    expect(outcome.sandboxed).toBe(true);
    expect(outcome.sandboxBackend).toBe('fake-sandbox');
    expect(shell.commands[0]!.command).toBe('sandboxed(npm test)');
  });

  it('reports sandbox_unavailable when a strict check is denied sandboxing', async () => {
    const shell = new RecordingShell();
    const sandbox: SandboxManagerLike = {
      isAvailable: () => true,
      wrapCommand: (command) => command,
      getBackendName: () => 'fake-sandbox',
      shouldSandboxTool: () => 'deny',
    };
    const outcome = await run(shell, { sandbox, requireSandbox: true });
    expect(outcome.status).toBe('sandbox_unavailable');
    expect(shell.commands).toHaveLength(0);
  });

  it('degrades to an unsandboxed run when isolation is not required', async () => {
    const shell = new RecordingShell();
    const sandbox: SandboxManagerLike = {
      isAvailable: () => false,
      wrapCommand: (command) => command,
      getBackendName: () => 'noop',
      shouldSandboxTool: () => 'deny',
    };
    const outcome = await run(shell, { sandbox });
    expect(outcome.status).toBe('completed');
    expect(outcome.sandboxed).toBe(false);
    expect(shell.commands).toHaveLength(1);
  });

  it('truncates captured output and notifies the audit sink without changing the result', async () => {
    const shell = new RecordingShell(() => ({
      stdout: 'x'.repeat(500),
      stderr: '',
      exitCode: 0,
    }));
    let audited: ControlledCommandOutcome | null = null;
    const outcome = await executeControlledCommand({
      request: { commandId: 'test', origin: 'verification' },
      registry: registry(),
      shell,
      maxOutputChars: 100,
      onComplete: (o) => {
        audited = o;
        throw new Error('audit sink failure must not change the result');
      },
    });
    expect(outcome.status).toBe('completed');
    expect(outcome.stdout).toContain('[output truncated at 100 characters]');
    expect(audited).not.toBeNull();
  });
});
