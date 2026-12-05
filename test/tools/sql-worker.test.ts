import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

interface QueryMessage {
  query: string;
  path: string;
  readonly: boolean;
  params?: unknown[];
}

const port = vi.hoisted(() => ({
  on: vi.fn<(event: string, receive: (message: QueryMessage) => void) => void>(),
  postMessage: vi.fn(),
}));
vi.mock('node:worker_threads', () => ({ parentPort: port }));
import '../../src/tools/SqlTool/worker.js';

describe('SQLite worker message handling', () => {
  let workspace: string;
  let database: string;

  beforeEach(async () => {
    workspace = await mkdtemp(path.join(tmpdir(), 'kc-sql-worker-'));
    database = path.join(workspace, 'notes.sqlite');
    port.postMessage.mockClear();
  });

  afterEach(async () => {
    await rm(workspace, { recursive: true, force: true });
  });

  function execute(message: Omit<QueryMessage, 'path'>) {
    const receive = port.on.mock.calls.find(([event]) => event === 'message')?.[1];
    if (!receive) throw new Error('SQLite worker did not register a message handler');
    receive({ path: database, ...message });
    return port.postMessage.mock.lastCall?.[0];
  }

  it('round-trips a parameterized write and a readonly query against real SQLite', () => {
    expect(execute({ query: 'CREATE TABLE notes (title TEXT)', readonly: false })).toMatchObject({ type: 'result' });
    expect(execute({ query: 'INSERT INTO notes VALUES (?)', params: ['fixture note'], readonly: false })).toEqual({
      type: 'result', data: { changes: 1, lastInsertRowid: 1 },
    });
    expect(execute({ query: 'SELECT title FROM notes WHERE title = ?', params: ['fixture note'], readonly: true })).toEqual({
      type: 'result', data: { rows: [{ title: 'fixture note' }] },
    });
  });

  it('reports a query failure and accepts a later query against the same file', () => {
    expect(execute({ query: 'CREATE TABLE notes (title TEXT)', readonly: false })).toMatchObject({ type: 'result' });
    expect(execute({ query: 'SELECT missing FROM notes', readonly: true })).toEqual({
      type: 'error', error: expect.stringContaining('no such column: missing'),
    });
    expect(execute({ query: 'SELECT title FROM notes', readonly: true })).toEqual({ type: 'result', data: { rows: [] } });
  });
});
