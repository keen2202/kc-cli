// JT-19 (JTR-SPEC §5.12): tarball install smoke.
//
// The deterministic cases here exercise the script's parsing/environment
// helpers and verify the npm script wiring. The real install + packaged tool
// roundtrip is opt-in via KC_PACKAGE_SMOKE_FULL=1 (it needs registry access and
// takes minutes); `npm run test:package` always runs it and is the release gate.

import { describe, it, expect } from 'vitest';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { cleanEnv, parsePackResult } from '../../scripts/release/package-smoke.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const scriptPath = path.join(repoRoot, 'scripts', 'release', 'package-smoke.mjs');
const full = process.env.KC_PACKAGE_SMOKE_FULL === '1';

describe('package smoke helpers (JT-19)', () => {
  it('parses npm pack --json even when prepack output precedes it', () => {
    const stdout = [
      '> kc-cli@3.2.0 prepack',
      '> npm run build && npm run typecheck',
      '',
      '[',
      '  {',
      '    "id": "kc-cli@3.2.0",',
      '    "name": "kc-cli",',
      '    "version": "3.2.0",',
      '    "size": 123456,',
      '    "unpackedSize": 789012,',
      '    "shasum": "0123456789abcdef0123456789abcdef01234567",',
      '    "integrity": "sha512-abc",',
      '    "filename": "kc-cli-3.2.0.tgz",',
      '    "entryCount": 1080',
      '  }',
      ']',
    ].join('\n');

    expect(parsePackResult(stdout)).toEqual({
      filename: 'kc-cli-3.2.0.tgz',
      size: 123456,
      unpackedSize: 789012,
      entryCount: 1080,
      shasum: '0123456789abcdef0123456789abcdef01234567',
      integrity: 'sha512-abc',
    });
  });

  it('rejects malformed or missing pack output', () => {
    expect(() => parsePackResult('not json')).toThrow();
    expect(() => parsePackResult('[]')).toThrow(/filename/);
    expect(() => parsePackResult('[{"filename":""}]')).toThrow(/filename/);
  });

  it('strips dev loaders and parent KC configuration from child environments', () => {
    const env = cleanEnv({
      KC_API_BASE_URL: 'http://127.0.0.1:1',
      KC_API_KEY: 'k',
      EXTRA: 'kept',
    });
    expect(env.NODE_OPTIONS).toBeUndefined();
    expect(env.NODE_PATH).toBeUndefined();
    expect(env.KC_SANDBOX_BACKEND).toBeUndefined();
    expect(env.KC_MEMORY_ENABLED).toBeUndefined();
    expect(env.KC_API_BASE_URL).toBe('http://127.0.0.1:1');
    expect(env.KC_API_KEY).toBe('k');
    expect(env.EXTRA).toBe('kept');
  });

  it('exposes test:package in package.json and a runnable script', () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));
    expect(pkg.scripts['test:package']).toBe('node scripts/release/package-smoke.mjs');
    expect(fs.existsSync(scriptPath)).toBe(true);

    const help = spawnSync(process.execPath, [scriptPath, '--help'], {
      cwd: repoRoot,
      encoding: 'utf8',
    });
    expect(help.status).toBe(0);
    expect(help.stdout).toContain('Usage: node scripts/release/package-smoke.mjs');
  });
});

describe.skipIf(!full)('real tarball install (JT-19, opt-in)', () => {
  it('packs, installs outside the checkout, and runs a packaged tool roundtrip', () => {
    const resultPath = path.join(os.tmpdir(), `kc-package-smoke-test-${process.pid}.json`);
    const res = spawnSync(process.execPath, [scriptPath, '--result', resultPath], {
      cwd: repoRoot,
      encoding: 'utf8',
      timeout: 1_500_000,
      env: cleanEnv(),
    });

    const result = fs.existsSync(resultPath)
      ? JSON.parse(fs.readFileSync(resultPath, 'utf8'))
      : null;
    try {
      expect(res.status, `${res.stderr}\n${res.stdout}`).toBe(0);
      expect(result?.ok).toBe(true);
      expect(result?.checks?.noTsx).toBe(true);
      expect(result?.checks?.toolRoundtrip).toBe(true);
      expect(result?.checks?.readonlyBlocked).toBe(true);
      expect(result?.checks?.readonlyExitCode).toBe(1);
      expect(result?.checks?.nativeSqlite).toBe(true);
      expect(result?.checks?.jsonErrorExitCode).toBe(1);
      expect(result?.package?.sha256).toMatch(/^[0-9a-f]{64}$/);
    } finally {
      fs.rmSync(resultPath, { force: true });
    }
  }, 1_800_000);
});
