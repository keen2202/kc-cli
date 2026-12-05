// DockerTool Tests — SEC-01 command injection prevention

import { EventEmitter } from 'node:events';
import { afterEach, describe, it, expect, vi } from 'vitest';
import { tool as DockerTool } from '../../src/tools/DockerTool/index.js';
import { createToolContext } from '../helpers/tool-context.js';

const spawn = vi.hoisted(() => vi.fn());
vi.mock('child_process', async importOriginal => ({
  ...await importOriginal<typeof import('child_process')>(),
  spawn,
}));

afterEach(() => spawn.mockReset());

function makeCtx() {
  return { cwd: process.cwd(), abortController: new AbortController() } as any;
}

describe('DockerTool security', () => {
  it('should reject command injection via semicolon', () => {
    const result = DockerTool.checkPermissions!({ command: 'ps; rm -rf /', timeout: 60 }, makeCtx());
    expect(result.behavior).toBe('deny');
  });

  it('should reject command injection via pipe', () => {
    const result = DockerTool.checkPermissions!({ command: 'ps | sh', timeout: 60 }, makeCtx());
    expect(result.behavior).toBe('deny');
  });

  it('should reject command injection via backticks', () => {
    const result = DockerTool.checkPermissions!({ command: 'ps `echo injected`', timeout: 60 }, makeCtx());
    expect(result.behavior).toBe('deny');
  });

  it('should reject rm -rf directly', () => {
    const result = DockerTool.checkPermissions!({ command: 'rm -rf mycontainer', timeout: 60 }, makeCtx());
    expect(result.behavior).toBe('deny');
  });

  it('should reject rm -r (recursive remove without force)', () => {
    const result = DockerTool.checkPermissions!({ command: 'rm -r mycontainer', timeout: 60 }, makeCtx());
    expect(result.behavior).toBe('deny');
  });

  it('should reject rm --force', () => {
    const result = DockerTool.checkPermissions!({ command: 'rm --force mycontainer', timeout: 60 }, makeCtx());
    expect(result.behavior).toBe('deny');
  });

  it('should reject image prune (destructive)', () => {
    const result = DockerTool.checkPermissions!({ command: 'image prune -a', timeout: 60 }, makeCtx());
    expect(result.behavior).toBe('deny');
  });

  it('should reject container prune (destructive)', () => {
    const result = DockerTool.checkPermissions!({ command: 'container prune', timeout: 60 }, makeCtx());
    expect(result.behavior).toBe('deny');
  });

  it('should allow legitimate ps command', () => {
    const result = DockerTool.checkPermissions!({ command: 'ps', timeout: 60 }, makeCtx());
    expect(result.behavior).toBe('allow');
  });

  it('should allow legitimate images command', () => {
    const result = DockerTool.checkPermissions!({ command: 'images', timeout: 60 }, makeCtx());
    expect(result.behavior).toBe('allow');
  });

  it('should ask for non-readonly, non-dangerous commands', () => {
    const result = DockerTool.checkPermissions!({ command: 'start mycontainer', timeout: 60 }, makeCtx());
    expect(result.behavior).toBe('ask');
  });

  it('should have correct tool metadata', () => {
    expect(DockerTool.name).toBe('Docker');
    expect(DockerTool.description).toBeDefined();
    expect(DockerTool.inputSchema).toBeDefined();
  });
});

describe('DockerTool execution', () => {
  function childProcess(stdout: string, stderr: string, code: number) {
    const process = Object.assign(new EventEmitter(), {
      stdout: new EventEmitter(),
      stderr: new EventEmitter(),
    });
    spawn.mockImplementationOnce(() => {
      queueMicrotask(() => {
        process.stdout.emit('data', Buffer.from(stdout));
        process.stderr.emit('data', Buffer.from(stderr));
        process.emit('close', code);
      });
      return process;
    });
  }

  it('passes command arguments and timeout to Docker and returns its output', async () => {
    childProcess(' container list\n', '', 0);
    const input = DockerTool.inputSchema.parse({ command: 'ps --all', timeout: 3 });
    expect(DockerTool.isReadOnly?.(input)).toBe(true);
    expect(await DockerTool.call(input, createToolContext())).toMatchObject({
      isError: false,
      output: 'container list',
      metadata: { command: 'ps --all' },
    });
    expect(spawn).toHaveBeenCalledWith('docker', ['ps', '--all'], {
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 3_000,
    });
  });

  it('returns Docker stderr when the command exits unsuccessfully', async () => {
    childProcess('', 'fixture Docker failure\n', 1);
    const input = DockerTool.inputSchema.parse({ command: 'ps' });
    expect(await DockerTool.call(input, createToolContext())).toMatchObject({
      isError: true,
      message: 'Docker failed: fixture Docker failure',
    });
  });

  it('reports a spawn error without inventing command output', async () => {
    spawn.mockImplementationOnce(() => {
      const proc = new EventEmitter();
      queueMicrotask(() => proc.emit('error', new Error('Docker fixture unavailable')));
      return proc;
    });
    const input = DockerTool.inputSchema.parse({ command: 'ps' });
    expect(await DockerTool.call(input, createToolContext())).toMatchObject({
      isError: true,
      message: 'Docker failed: Docker fixture unavailable',
    });
  });
});
