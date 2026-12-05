import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { tool } from '../../src/tools/ConfigTool/index.js';
import { createToolContext } from '../helpers/tool-context.js';

describe('Config tool', () => {
  let cwd: string;
  let settings: string;

  beforeEach(async () => {
    cwd = await mkdtemp(path.join(tmpdir(), 'kc-config-tool-'));
    settings = path.join(cwd, '.kc-cli', 'settings.json');
  });

  afterEach(async () => {
    await rm(cwd, { recursive: true, force: true });
  });

  function call(action: 'get' | 'set' | 'list' | 'delete', fields = {}) {
    return tool.call(tool.inputSchema.parse({ action, ...fields }), createToolContext(cwd));
  }

  it('maintains nested project settings and preserves sibling values on deletion', async () => {
    const project = { scope: 'project' };
    expect((await call('list', project)).output).toBe('No project configuration found');
    expect((await call('get', { ...project, key: 'memory.enabled' })).output).toBe('No project configuration file found');
    expect((await call('delete', { ...project, key: 'memory.enabled' })).output).toBe('No project configuration file found');

    expect(await call('set', { ...project, key: 'memory.enabled', value: 'true' })).toMatchObject({
      isError: false,
      metadata: { key: 'memory.enabled', scope: 'project' },
    });
    expect((await call('set', { ...project, key: 'memory.label', value: 'local notes' })).isError).toBe(false);
    expect((await call('get', { ...project, key: 'memory.enabled' })).output).toBe('memory.enabled = true');
    expect((await call('get', { ...project, key: 'memory.label.nested' })).output).toContain('Key not found');
    expect((await call('get', { ...project, key: 'unknown.key' })).output).toContain('Key not found');
    expect((await call('list', project)).output).toContain('"label": "local notes"');
    expect((await call('delete', { ...project, key: 'unknown.key' })).output).toContain('Key not found');
    expect((await call('delete', { ...project, key: 'memory.enabled' })).output).toBe('Deleted memory.enabled from project config');
    expect((await call('delete', { ...project, key: 'memory.enabled' })).output).toContain('Key not found');
    expect(JSON.parse(await readFile(settings, 'utf8'))).toEqual({ memory: { label: 'local notes' } });
  });

  it('reads malformed project settings as missing and reports an unwritable settings path', async () => {
    await mkdir(path.dirname(settings));
    await writeFile(settings, '{ invalid settings');
    expect((await call('get', { scope: 'project', key: 'memory.enabled' })).output).toBe('No project configuration file found');
    await rm(path.dirname(settings), { recursive: true });
    await writeFile(path.dirname(settings), 'file instead of configuration directory');
    expect(await call('set', { scope: 'project', key: 'memory.enabled', value: 'true' })).toMatchObject({
      isError: true,
      message: 'Failed to write project configuration file',
    });
  });

  it('uses session storage by default and enforces per-value and entry limits', async () => {
    const key = 'memory.label';
    expect((await call('get', { key })).output).toBe(`Key not found: ${key}`);
    expect((await call('delete', { key })).output).toBe(`Key not found: ${key}`);
    expect((await call('list')).output).toBe('No session configuration set');
    expect((await call('set', { key, value: 'x'.repeat(10 * 1024 + 1) })).message).toContain('Value too large');

    const keys = Array.from({ length: 100 }, (_, index) => `setting-${index}`);
    try {
      for (const setting of keys) {
        expect((await call('set', { key: setting, value: 'value' })).isError).toBe(false);
      }
      expect((await call('get', { key: keys[0] })).output).toBe(`${keys[0]} = value`);
      expect((await call('list')).output).toContain(`${keys[99]} = value`);
      expect((await call('set', { key, value: 'extra' })).message).toContain('Session config limit reached');
      expect((await call('delete', { key: keys[0] })).output).toBe(`Deleted ${keys[0]} from session config`);
      expect((await call('set', { key, value: 'extra' })).isError).toBe(false);
    } finally {
      for (const setting of [...keys, key]) {
        await call('delete', { key: setting });
      }
    }
  });

  it.each(['get', 'set', 'delete'] as const)('reports missing fields for %s', async action => {
    expect((await call(action)).isError).toBe(true);
  });

  it('allows reads and asks for changes', () => {
    const read = tool.inputSchema.parse({ action: 'list' });
    const write = tool.inputSchema.parse({ action: 'set', key: 'memory.enabled', value: 'true' });
    expect(tool.checkPermissions?.(read, createToolContext(cwd))?.behavior).toBe('allow');
    expect(tool.checkPermissions?.(write, createToolContext(cwd))?.behavior).toBe('ask');
    expect(tool.isReadOnly?.(read)).toBe(true);
    expect(tool.isReadOnly?.(write)).toBe(false);
  });
});
