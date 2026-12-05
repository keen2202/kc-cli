import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { tool as taskCreate } from '../../src/tools/TaskCreateTool/index.js';
import { tool as taskGet } from '../../src/tools/TaskGetTool/index.js';
import { createToolContext } from '../helpers/tool-context.js';

describe('TaskCreate and TaskGet', () => {
  let workspace: string;

  beforeAll(async () => {
    workspace = await mkdtemp(path.join(tmpdir(), 'kc-task-tools-'));
    await Promise.all([
      writeFile(path.join(workspace, 'fail.cjs'), 'console.error("oops"); process.exitCode = 7;'),
      writeFile(path.join(workspace, 'background-success.cjs'), 'console.log("background-output");'),
      writeFile(path.join(workspace, 'background-fail.cjs'), 'process.exitCode = 8;'),
    ]);
  });

  afterAll(async () => {
    await rm(workspace, { recursive: true, force: true });
  });

  function create(command: string, options = {}) {
    return taskCreate.call(taskCreate.inputSchema.parse({ command, ...options }), createToolContext(workspace));
  }

  function lookup(filters = {}) {
    return taskGet.call(taskGet.inputSchema.parse(filters), createToolContext(workspace));
  }

  it('reports missing ids and empty filters', async () => {
    expect(await lookup({ task_id: 'missing-task' })).toMatchObject({ isError: true, message: 'Task not found: missing-task' });
    expect((await lookup({ status_filter: 'pending' })).output).toBe('No tasks found');
  });

  it('stores a foreground command output in the selected working directory', async () => {
    const child = path.join(workspace, 'nested');
    await mkdir(child);
    const directory = await realpath(child);
    await writeFile(path.join(directory, 'cwd.cjs'), 'process.stdout.write(process.cwd());');
    const result = await create('node cwd.cjs', { cwd: directory });
    expect(result.isError).toBe(false);
    expect(result.output).toContain(directory);
    const taskId = result.metadata?.task_id;
    expect(await lookup({ task_id: taskId })).toMatchObject({
      isError: false,
      metadata: { task_id: taskId, status: 'completed' },
    });
    expect((await lookup({ task_id: taskId })).output).toContain(`Output:\n${directory}`);
  });

  it('stores stderr from a foreground failure and clears running status', async () => {
    const command = 'node fail.cjs';
    const result = await create(command);
    expect(result.isError).toBe(true);
    expect(result.message).toContain('oops');
    const failed = await lookup({ status_filter: 'failed' });
    expect(failed.output).toContain(command);
    expect(failed.metadata).toMatchObject({ statuses: { failed: 1, running: 0 } });
  });

  it.each([
    ['node background-success.cjs', 'completed', 'background-output'],
    ['node background-fail.cjs', 'failed', 'Command exited 8'],
  ])('publishes the background command result for %s', async (command, status, output) => {
    const started = await create(command, { background: true });
    const taskId = started.metadata?.task_id;
    expect(started).toMatchObject({ isError: false, metadata: { background: true } });
    expect(started.output).toContain('Status: Running');
    await vi.waitFor(async () => {
      const finished = await lookup({ task_id: taskId });
      expect(finished.metadata).toMatchObject({ status });
      expect(finished.output).toContain(`Output:\n${output}`);
    });
  });
});
