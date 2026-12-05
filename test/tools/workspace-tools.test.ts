import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { MockFileSystem, MockShell } from '../../src/services/execution-env-mock.js';
import { tool as deploy } from '../../src/tools/DeployTool/index.js';
import { tool as glob } from '../../src/tools/GlobTool/index.js';
import { tool as monitor } from '../../src/tools/MonitorTool/index.js';
import { createToolContext } from '../helpers/tool-context.js';

vi.mock('os', async importOriginal => ({
  ...await importOriginal<typeof import('os')>(),
  networkInterfaces: () => ({ loopback: [
    { address: '127.0.0.1', mac: '00:00:00:00:00:00', family: 'IPv4', internal: true },
  ] }),
}));

describe('Glob tool', () => {
  let cwd: string;

  beforeAll(async () => {
    cwd = await mkdtemp(path.join(await realpath(tmpdir()), 'kc-glob-tool-'));
    await mkdir(path.join(cwd, 'src', 'nested'), { recursive: true });
    await Promise.all([
      writeFile(path.join(cwd, 'src', 'nested', 'main.ts'), 'export const ready = true;'),
      writeFile(path.join(cwd, 'src', 'nested', 'ignored.ts'), 'export const ignored = true;'),
      writeFile(path.join(cwd, 'src', 'nested', 'notes.md'), '# Notes'),
    ]);
  });

  afterAll(async () => {
    await rm(cwd, { recursive: true, force: true });
  });

  it('matches nested files relative to the workspace and omits ignored entries', async () => {
    const input = glob.inputSchema.parse({ pattern: 'src/**/*.ts', path: 'src', ignore: ['**/ignored.ts'] });
    const result = await glob.call(input, createToolContext(cwd));
    expect(result).toMatchObject({ isError: false, metadata: { files_found: 1, search_path: 'src' } });
    expect(result.output).toContain('src/nested/main.ts');
    expect(result.output).not.toContain('ignored.ts');
  });

  it('distinguishes empty results from an invalid search root', async () => {
    const context = createToolContext(cwd);
    expect((await glob.call(glob.inputSchema.parse({ pattern: '**/*.go' }), context)).output)
      .toBe('No files found matching pattern: **/*.go');
    expect((await glob.call(glob.inputSchema.parse({ pattern: '*', path: path.join('..', '..') }), context)).isError).toBe(true);
  });
});

describe('Deploy tool', () => {
  it.each([
    ['local', 'npm run start'],
    ['docker', 'docker compose up -d --build'],
    ['vercel', 'vercel --prod'],
    ['netlify', 'netlify deploy --prod'],
    ['ssh', 'No SSH target configured'],
    ['custom', 'No custom command specified'],
  ])('previews %s without invoking the execution environment', async (target, command) => {
    const cwd = process.cwd();
    const shell = new MockShell();
    const context = createToolContext(cwd, { cwd, fs: new MockFileSystem(), shell });
    const input = deploy.inputSchema.parse({ target, environment: 'staging', dry_run: true });
    expect(deploy.checkPermissions?.(input, context)?.behavior).toBe('allow');
    const result = await deploy.call(input, context);
    expect(result.metadata).toMatchObject({ target, environment: 'staging', dry_run: true });
    expect(result.output).toContain(command);
    expect(shell.executedCommands).toEqual([]);
  });

  it('uses the context workspace for delivery and surfaces execution errors', async () => {
    const cwd = process.cwd();
    const shell = new MockShell();
    const context = createToolContext(cwd, { cwd, fs: new MockFileSystem(), shell });
    const input = deploy.inputSchema.parse({ target: 'custom', command: 'echo fixture', environment: 'development' });
    shell.on(/^echo fixture$/, () => ({ stdout: 'fixture output', stderr: '', exitCode: 0 }));
    expect(deploy.checkPermissions?.(input, context)?.behavior).toBe('ask');
    expect((await deploy.call(input, context)).output).toContain('fixture output');
    expect(shell.executedCommands).toEqual([{ command: 'echo fixture', options: { cwd, timeout: 600_000 } }]);

    shell.on(/^failed command$/, () => { throw new Error('fixture failure'); });
    expect(await deploy.call({ ...input, command: 'failed command' }, context)).toMatchObject({
      isError: true,
      message: 'Deploy failed: fixture failure',
    });
  });
});

describe('Monitor tool', () => {
  it('aggregates CPU, memory, disk and network metrics without requesting an execution shell', async () => {
    const context = createToolContext();
    const input = monitor.inputSchema.parse({});
    expect(monitor.checkPermissions?.(input, context)?.behavior).toBe('allow');
    const result = await monitor.call(input, context);
    expect(result).toMatchObject({ isError: false, metadata: { metric: 'all', platform: process.platform } });
    for (const heading of ['CPU:', 'Memory:', 'Disk:', 'Network Interfaces:', 'loopback: 127.0.0.1']) {
      expect(result.output).toContain(heading);
    }
  });

  it('reports process metrics for the running process', async () => {
    const result = await monitor.call(monitor.inputSchema.parse({ metric: 'processes' }), createToolContext());
    expect(result.output).toContain(`PID: ${process.pid}`);
    expect(result.output).toContain('Uptime:');
  });
});
