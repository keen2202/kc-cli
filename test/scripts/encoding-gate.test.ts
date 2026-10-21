// JT-24: encoding hygiene gate (BOM-free source/config/scripts).

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const SCRIPT = path.resolve('scripts/ci/check-encoding.mjs');

let root: string;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'kc-encoding-'));
});

afterEach(() => {
  try {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  } catch {
    /* best-effort */
  }
});

function run(): { status: number; output: string } {
  try {
    const output = execFileSync(process.execPath, [SCRIPT, '--root', root], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { status: 0, output };
  } catch (error) {
    const err = error as { status?: number; stdout?: string; stderr?: string };
    return {
      status: typeof err.status === 'number' ? err.status : 1,
      output: `${err.stdout ?? ''}${err.stderr ?? ''}`,
    };
  }
}

describe('encoding gate', () => {
  it('passes a clean tree and ignores non-text files', () => {
    fs.mkdirSync(path.join(root, 'src'), { recursive: true });
    fs.writeFileSync(path.join(root, 'src', 'a.ts'), 'export const a = 1;\n');
    fs.writeFileSync(path.join(root, 'package.json'), '{"name":"x"}\n');
    fs.writeFileSync(path.join(root, 'logo.png'), Buffer.from([0xef, 0xbb, 0xbf, 0x00]));

    const result = run();
    expect(result.status).toBe(0);
    expect(result.output).toContain('no byte-order marks');
  });

  it('fails on a UTF-8 BOM in a JSON file', () => {
    fs.writeFileSync(path.join(root, 'package.json'), '\uFEFF{"name":"x"}\n');

    const result = run();
    expect(result.status).toBe(1);
    expect(result.output).toContain('package.json: UTF-8 BOM');
  });

  it('fails on a BOM before a script shebang', () => {
    fs.mkdirSync(path.join(root, 'scripts'), { recursive: true });
    fs.writeFileSync(path.join(root, 'scripts', 'run.mjs'), '\uFEFF#!/usr/bin/env node\n');

    const result = run();
    expect(result.status).toBe(1);
    expect(result.output).toContain('run.mjs: UTF-8 BOM');
  });
});
