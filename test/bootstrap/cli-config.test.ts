import { expect, it, vi } from 'vitest';
import { version } from '../../package.json';
import { createProgram } from '../../src/bootstrap/cli-config.js';

it('prints the package version and exits successfully', async () => {
  const output = vi.fn();
  const program = createProgram({
    onRunAgent: vi.fn(),
    onShowConfig: vi.fn(),
    onListTools: vi.fn(),
  }).configureOutput({ writeOut: output }).exitOverride();

  await expect(program.parseAsync(['--version'], { from: 'user' })).rejects.toMatchObject({
    code: 'commander.version',
    exitCode: 0,
  });
  expect(output).toHaveBeenCalledExactlyOnceWith(`${version}\n`);
});

it('falls back to 0.0.0 when the package manifest cannot be read', async () => {
  vi.resetModules();
  vi.doMock('node:fs', async (importOriginal) => ({
    ...await importOriginal<typeof import('node:fs')>(),
    readFileSync: () => { throw new Error('Missing package manifest'); },
  }));

  try {
    const { VERSION } = await import('../../src/utils/version.js');
    expect(VERSION).toBe('0.0.0');
  } finally {
    vi.doUnmock('node:fs');
    vi.resetModules();
  }
});
