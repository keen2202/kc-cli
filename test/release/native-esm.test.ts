// JT-18 (JTR-SPEC §5.12): native Node ESM delivery.
//
// This test builds the real TypeScript project, then executes the emitted
// `dist/main.js` with plain `node` (no tsx, no NODE_OPTIONS loader). It also
// guards the source convention: every local specifier must carry an explicit
// `.js` / `/index.js`, because a future bundler-style import would silently
// reintroduce the ERR_MODULE_NOT_FOUND release failure.

import { describe, it, expect, beforeAll } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const distDir = path.join(repoRoot, 'dist');
const distMain = path.join(distDir, 'main.js');
const tscBin = path.join(repoRoot, 'node_modules', 'typescript', 'bin', 'tsc');
const migrationScript = path.join(repoRoot, 'scripts', 'release', 'migrate-esm-specifiers.mjs');
const copyAssetsScript = path.join(repoRoot, 'scripts', 'release', 'copy-assets.mjs');

/** Environment with every dev loader / path injection removed. */
function cleanEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  delete env.NODE_OPTIONS;
  delete env.NODE_PATH;
  delete env.TSX_TSCONFIG_PATH;
  return env;
}

function runNode(args: string[], cwd = repoRoot): { stdout: string; stderr: string; status: number } {
  const result = spawnSync(process.execPath, args, {
    cwd,
    env: cleanEnv(),
    encoding: 'utf-8',
  });
  return {
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
    status: result.status ?? 1,
  };
}

function walkJs(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkJs(full));
    else if (entry.isFile() && entry.name.endsWith('.js')) out.push(full);
  }
  return out;
}

// Release E2E builds the whole project and bulk-deletes `dist/`. Some sandboxed
// hosts install a safe-delete shim that blocks recursive deletes above a small
// threshold, which fails this suite for environmental reasons rather than a
// code defect (docs/specs/refactor-2026-12-spec.md §8.2). The opt-out is
// explicit and off by default so CI never silently loses this coverage.
const RELEASE_E2E_SKIPPED = process.env.KC_SKIP_RELEASE_E2E === '1';

beforeAll(() => {
  if (RELEASE_E2E_SKIPPED) return;
  fs.rmSync(distDir, { recursive: true, force: true });
  execFileSync(process.execPath, [tscBin, '-p', 'tsconfig.build.json'], {
    cwd: repoRoot,
    env: cleanEnv(),
    stdio: 'pipe',
  });
  execFileSync(process.execPath, [copyAssetsScript], {
    cwd: repoRoot,
    env: cleanEnv(),
    stdio: 'pipe',
  });
}, 300_000);

describe.skipIf(RELEASE_E2E_SKIPPED)('native Node ESM build (JT-18)', () => {
  it('keeps the source tree free of extensionless local specifiers', () => {
    const stdout = execFileSync(process.execPath, [migrationScript, '--check'], {
      cwd: repoRoot,
      env: cleanEnv(),
      encoding: 'utf-8',
    });
    expect(stdout).toContain('0 specifier(s) would be rewritten');
  });

  it('emits only explicit .js relative specifiers', () => {
    const bad: string[] = [];
    for (const file of walkJs(distDir)) {
      const text = fs.readFileSync(file, 'utf-8');
      const specifiers = [
        ...text.matchAll(/\bfrom\s+['"](\.[^'"]+)['"]/g),
        ...text.matchAll(/\bimport\s*\(\s*['"](\.[^'"]+)['"]/g),
        ...text.matchAll(/\bexport\s+\*\s+from\s+['"](\.[^'"]+)['"]/g),
      ];
      for (const match of specifiers) {
        const specifier = match[1]!;
        if (!specifier.endsWith('.js')) {
          bad.push(`${path.relative(repoRoot, file)}: ${specifier}`);
        }
      }
    }
    expect(bad).toEqual([]);
  });

  it('preserves the shebang so the bin entry stays executable', () => {
    const main = fs.readFileSync(distMain, 'utf-8');
    expect(main.startsWith('#!/usr/bin/env node')).toBe(true);
  });

  it('runs --version and --help with plain node', () => {
    const version = runNode([distMain, '--version']);
    expect(version.status, version.stderr).toBe(0);
    expect(version.stdout.trim()).toBe('3.2.0');

    const help = runNode([distMain, '--help']);
    expect(help.status, help.stderr).toBe(0);
    expect(help.stdout).toContain('Usage: kc [options] [command] [prompt]');
  });

  it('resolves from a working directory containing spaces and CJK characters', () => {
    const weirdCwd = fs.mkdtempSync(path.join(os.tmpdir(), 'jtr native 中文-'));
    try {
      const result = runNode([distMain, '--version'], weirdCwd);
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout.trim()).toBe('3.2.0');
    } finally {
      fs.rmSync(weirdCwd, { recursive: true, force: true });
    }
  });

  it('does not publish co-located test modules', () => {
    const testFiles = walkJs(distDir).filter((file) => file.endsWith('.test.js'));
    expect(testFiles).toEqual([]);
  });

  it('loads the native SQLite dependency and a lazily imported tool chunk', async () => {
    // `--help` must not be the only check: better-sqlite3 is a native module
    // loaded by the deferred Sql runtime, and a missing ABI/artifact only
    // shows up here.
    const { createRequire } = await import('node:module');
    const requireFromDist = createRequire(path.join(distDir, 'main.js'));
    const Database = requireFromDist('better-sqlite3') as new (file: string) => {
      exec(sql: string): void;
      prepare(sql: string): { run(value: number): unknown; get(): unknown };
      close(): void;
    };
    const db = new Database(':memory:');
    try {
      db.exec('CREATE TABLE t (x INTEGER)');
      db.prepare('INSERT INTO t VALUES (?)').run(42);
      expect(db.prepare('SELECT x FROM t').get()).toEqual({ x: 42 });
    } finally {
      db.close();
    }

    // Deferred entry point: if its local specifiers were wrong, this rejects.
    const sqlImpl = await import(
      pathToFileURL(path.join(distDir, 'tools', 'SqlTool', 'impl.js')).href
    );
    expect(typeof sqlImpl.executeSql).toBe('function');
  });

  it('copies the runtime asset next to its compiled module', () => {
    const compiled = path.join(distDir, 'services', 'sandbox', 'seccomp-profile.json');
    expect(fs.existsSync(compiled)).toBe(true);
    expect(fs.readFileSync(compiled, 'utf-8')).toBe(
      fs.readFileSync(path.join(repoRoot, 'src', 'services', 'sandbox', 'seccomp-profile.json'), 'utf-8'),
    );
  });
});
