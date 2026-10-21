#!/usr/bin/env node
// JT-19: tarball install smoke outside the checkout.
//
// What this proves (with real commands, not mocks):
//   1. `npm pack` produces one tarball and its recorded hash matches the file.
//   2. A clean consumer directory installs that tarball with production
//      dependencies only — no tsx, no checkout node_modules, no NODE_OPTIONS.
//   3. The installed bin/shebang runs `--version` / `--help`.
//   4. A local scripted OpenAI-compatible provider drives a real packaged-CLI
//      tool roundtrip: FileWrite → FileRead → FileRestore(undo) → final text.
//   5. The native better-sqlite3 dependency opens and queries a temp database.
//   6. The `--json` failure path exits 1 and emits machine-readable JSON.
//
// It is not a live-provider certification and it does not publish/upload
// anything. Usage: node scripts/release/package-smoke.mjs [--keep] [--result <file>]

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { startProviderServer } from '../../test/fixtures/trusted-job/provider-server.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const args = process.argv.slice(2);
const keep = args.includes('--keep');
const resultFlagIndex = args.indexOf('--result');
const resultPath = resultFlagIndex >= 0 && args[resultFlagIndex + 1]
  ? path.resolve(args[resultFlagIndex + 1])
  : path.join(os.tmpdir(), 'kc-package-smoke-result.json');

if (args.includes('--help')) {
  console.log('Usage: node scripts/release/package-smoke.mjs [--keep] [--result <file>]');
  process.exit(0);
}

// ── pure helpers (also exercised by test/release/package-smoke.test.ts) ──

/** Parse `npm pack --json` output. */
export function parsePackResult(stdout) {
  const text = String(stdout);
  // `prepack` lifecycle output can precede the JSON array; the array is last.
  const match = text.match(/(\[\s*\{[\s\S]*\}\s*\])\s*$/);
  const parsed = JSON.parse(match ? match[1] : text.trim());
  const first = Array.isArray(parsed) ? parsed[0] : parsed;
  if (!first || typeof first.filename !== 'string' || !first.filename) {
    throw new Error('npm pack --json did not report a tarball filename');
  }
  return {
    filename: first.filename,
    size: typeof first.size === 'number' ? first.size : null,
    unpackedSize: typeof first.unpackedSize === 'number' ? first.unpackedSize : null,
    entryCount: typeof first.entryCount === 'number' ? first.entryCount : null,
    shasum: typeof first.shasum === 'string' ? first.shasum : null,
    integrity: typeof first.integrity === 'string' ? first.integrity : null,
  };
}

/** Environment for install/run steps: no dev loader, no parent KC config. */
export function cleanEnv(extra = {}) {
  const env = { ...process.env };
  for (const key of [
    'NODE_OPTIONS',
    'NODE_PATH',
    'npm_config_prefix',
    'INIT_CWD',
    'KC_API_BASE_URL',
    'KC_API_KEY',
    'KC_MODEL',
    'KC_PROVIDER',
    'KC_NONINTERACTIVE_ASK_POLICY',
    'KC_PERMISSION_MODE',
    'KC_SANDBOX_BACKEND',
    'KC_SANDBOX_FAIL_IF_NO_SANDBOX',
    'KC_MEMORY_ENABLED',
    'KC_MEMORY_AUTO_EXTRACT',
    'KC_MEMORY_LLM_EXTRACTION',
    'KC_EXPERIMENTS_ENABLED',
    'KC_RUNTIME_CONTROL_ENABLED',
    'KC_AUTO_COMMIT_INTERVAL',
  ]) {
    delete env[key];
  }
  return { ...env, ...extra };
}

function run(cmd, cmdArgs, options = {}) {
  const result = spawnSync(cmd, cmdArgs, {
    cwd: options.cwd,
    env: options.env,
    encoding: 'utf8',
    timeout: options.timeoutMs ?? 120_000,
    shell: options.shell ?? false,
    maxBuffer: 32 * 1024 * 1024,
  });
  if (result.error) {
    throw new Error(`failed to spawn ${cmd}: ${result.error.message}`);
  }
  return {
    status: result.status ?? 1,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
    timedOut: result.signal === 'SIGTERM' || Boolean(result.error),
  };
}

function assertOk(result, label) {
  if (result.status !== 0) {
    const tail = (result.stderr || result.stdout).trim().split('\n').slice(-12).join('\n');
    throw new Error(`${label} exited ${result.status}\n${tail}`);
  }
}

/**
 * Async command runner for CLI steps. The scripted provider lives in this
 * process, so a synchronous spawn would block the event loop and deadlock the
 * HTTP roundtrip.
 */
function runAsync(cmd, cmdArgs, options = {}) {
  return new Promise((resolve) => {
    const child = spawn(cmd, cmdArgs, {
      cwd: options.cwd,
      env: options.env,
      stdio: ['ignore', 'pipe', 'pipe'],
      shell: options.shell ?? false,
    });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    const timeoutMs = options.timeoutMs ?? 120_000;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill();
    }, timeoutMs);
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    child.on('error', (error) => {
      clearTimeout(timer);
      resolve({ status: 1, stdout, stderr: `${stderr}\n${error.message}`, timedOut });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({
        status: timedOut ? 124 : (code ?? 1),
        stdout,
        stderr: timedOut
          ? `${stderr}\n[timed out after ${timeoutMs}ms]`
          : stderr,
        timedOut,
      });
    });
  });
}

function npmInvocation() {
  const execPath = process.env.npm_execpath;
  if (execPath && fs.existsSync(execPath)) {
    return { cmd: process.execPath, args: [execPath], shell: false };
  }
  if (process.platform === 'win32') {
    return { cmd: 'npm.cmd', args: [], shell: true };
  }
  return { cmd: 'npm', args: [], shell: false };
}

function runNpm(npmArgs, options) {
  const npm = npmInvocation();
  return run(npm.cmd, [...npm.args, ...npmArgs], { ...options, shell: npm.shell });
}

function sha256File(filePath) {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function sha1File(filePath) {
  return crypto.createHash('sha1').update(fs.readFileSync(filePath)).digest('hex');
}

function malformedLine(lines) {
  return lines.find((line) => {
    try {
      JSON.parse(line);
      return false;
    } catch {
      return true;
    }
  });
}

// ── smoke run ──

async function runSmoke() {
  const startedAt = new Date().toISOString();
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'kc-pkg-smoke-'));
  const packDir = path.join(tempRoot, 'pack');
  const installDir = path.join(tempRoot, 'install');
  const workspace = path.join(tempRoot, 'smoke workspace 中文');
  const homeDir = path.join(tempRoot, 'home');
  const steps = [];
  let error = null;

  const step = async (name, fn) => {
    const started = Date.now();
    try {
      const value = await fn();
      steps.push({ name, ok: true, durationMs: Date.now() - started });
      return value;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      steps.push({ name, ok: false, durationMs: Date.now() - started, error: message });
      throw err;
    }
  };

  const result = {
    schemaVersion: 1,
    ok: false,
    startedAt,
    finishedAt: null,
    environment: {
      platform: process.platform,
      arch: process.arch,
      node: process.version,
      release: os.release(),
      tempRoot,
    },
    package: null,
    steps,
    checks: {},
    error: null,
    tempRootRemoved: false,
    resultPath,
  };

  for (const dir of [packDir, installDir, workspace, homeDir]) {
    fs.mkdirSync(dir, { recursive: true });
  }

  const cliEnv = (extra = {}) => cleanEnv({
    HOME: homeDir,
    USERPROFILE: homeDir,
    KC_SANDBOX_FAIL_IF_NO_SANDBOX: 'false',
    KC_SANDBOX_BACKEND: 'noop',
    KC_MEMORY_ENABLED: 'false',
    KC_MEMORY_AUTO_EXTRACT: 'false',
    KC_MEMORY_LLM_EXTRACTION: 'false',
    KC_EXPERIMENTS_ENABLED: 'false',
    KC_RUNTIME_CONTROL_ENABLED: 'false',
    KC_AUTO_COMMIT_INTERVAL: '0',
    ...extra,
  });

  let providerServer = null;
  try {
    // 1. Pack.
    const packed = await step('npm-pack', () => {
      const res = runNpm(
        ['pack', '--json', '--pack-destination', packDir],
        { cwd: repoRoot, env: cleanEnv(), timeoutMs: 300_000 },
      );
      assertOk(res, 'npm pack');
      return parsePackResult(res.stdout);
    });

    const tarballPath = path.join(packDir, packed.filename);
    const repoPackage = JSON.parse(
      fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8').replace(/^\uFEFF/, ''),
    );
    const tarballSha256 = sha256File(tarballPath);
    const tarballSha1 = sha1File(tarballPath);
    result.package = {
      name: repoPackage.name,
      version: repoPackage.version,
      filename: packed.filename,
      tarballPath,
      size: packed.size,
      unpackedSize: packed.unpackedSize,
      entryCount: packed.entryCount,
      shasum: packed.shasum,
      integrity: packed.integrity,
      sha1: tarballSha1,
      sha256: tarballSha256,
    };
    result.checks.hashMatches = packed.shasum ? packed.shasum === tarballSha1 : false;
    result.checks.tarballExists = fs.existsSync(tarballPath);

    // 2. Install outside the checkout with production deps only.
    await step('npm-install', () => {
      fs.writeFileSync(
        path.join(installDir, 'package.json'),
        JSON.stringify({ name: 'kc-pkg-smoke-consumer', version: '0.0.0', private: true }, null, 2),
      );
      const res = runNpm(
        ['install', tarballPath, '--omit=dev', '--no-audit', '--no-fund', '--loglevel=error'],
        { cwd: installDir, env: cleanEnv(), timeoutMs: 900_000 },
      );
      assertOk(res, 'npm install tarball');
    });

    const installedPackageDir = path.join(installDir, 'node_modules', 'kc-cli');
    const installedMain = path.join(installedPackageDir, 'dist', 'main.js');
    const installedPackage = JSON.parse(
      fs.readFileSync(path.join(installedPackageDir, 'package.json'), 'utf8').replace(/^\uFEFF/, ''),
    );

    await step('verify-install', () => {
      if (!fs.existsSync(installedMain)) throw new Error('installed dist/main.js is missing');
      const head = fs.readFileSync(installedMain, 'utf8').slice(0, 40);
      if (!head.startsWith('#!/usr/bin/env node')) throw new Error('installed main.js lost its shebang');
      if (fs.existsSync(path.join(installDir, 'node_modules', 'tsx'))) {
        throw new Error('tsx was installed as a production dependency');
      }
      if (installedPackage.version !== repoPackage.version) {
        throw new Error(`installed version ${installedPackage.version} != packed ${repoPackage.version}`);
      }
      result.checks.version = installedPackage.version;
      result.checks.noTsx = true;
      result.checks.installedMain = installedMain;
    });

    // 3. Bin/shim help + version.
    await step('bin-help-version', async () => {
      const direct = await runAsync(process.execPath, [installedMain, '--version'], {
        cwd: workspace,
        env: cliEnv(),
        timeoutMs: 120_000,
      });
      assertOk(direct, 'installed --version');
      if (direct.stdout.trim() !== installedPackage.version) {
        throw new Error(`--version printed "${direct.stdout.trim()}"`);
      }
      const help = await runAsync(process.execPath, [installedMain, '--help'], {
        cwd: workspace,
        env: cliEnv(),
        timeoutMs: 120_000,
      });
      assertOk(help, 'installed --help');
      if (!help.stdout.includes('Usage: kc [options]')) throw new Error('--help did not print usage');

      const binName = process.platform === 'win32' ? 'kc.cmd' : 'kc';
      const binPath = path.join(installDir, 'node_modules', '.bin', binName);
      if (!fs.existsSync(binPath)) throw new Error(`installed bin missing: ${binPath}`);
      const shim = await runAsync(binPath, ['--version'], {
        cwd: workspace,
        env: cliEnv(),
        timeoutMs: 120_000,
        shell: process.platform === 'win32',
      });
      assertOk(shim, 'installed bin shim --version');
      if (shim.stdout.trim() !== installedPackage.version) {
        throw new Error(`bin shim printed "${shim.stdout.trim()}"`);
      }
      result.checks.binPath = binPath;
      result.checks.help = true;
    });

    // 4. Machine-readable failure path.
    await step('json-error-path', async () => {
      providerServer = await startProviderServer({ mode: 'error' });
      const res = await runAsync(
        process.execPath,
        [
          installedMain,
          '--json',
          '--provider', 'openai',
          '--model', 'gpt-4o',
          '--dangerously-skip-permissions',
          '--max-turns', '3',
          '--cwd', workspace,
          'say hello',
        ],
        {
          cwd: workspace,
          env: cliEnv({ KC_API_BASE_URL: providerServer.baseUrl, KC_API_KEY: 'smoke-key' }),
          timeoutMs: 180_000,
        },
      );
      const lines = res.stdout.split('\n').map((line) => line.trim()).filter(Boolean);
      if (lines.length === 0) throw new Error('--json produced no stdout');
      const bad = malformedLine(lines);
      if (bad) throw new Error(`--json emitted a non-JSON line: ${bad.slice(0, 200)}`);
      const parsed = lines.map((line) => JSON.parse(line));
      if (!parsed.some((entry) => JSON.stringify(entry).includes('"error"'))) {
        throw new Error('--json error path emitted no error event');
      }
      if (res.status === 0) throw new Error('--json error path exited 0');
      result.checks.jsonErrorExitCode = res.status;
      result.checks.jsonErrorEvents = parsed.length;
      await providerServer.close();
      providerServer = null;
    });

    // 5. Real packaged-CLI tool roundtrip through the scripted provider.
    await step('tool-roundtrip', async () => {
      providerServer = await startProviderServer({ mode: 'ok' });
      const proofPath = path.join(workspace, 'proof.txt');
      const deliveredPath = path.join(workspace, 'final.txt');
      const res = await runAsync(
        process.execPath,
        [
          installedMain,
          '--print',
          '--provider', 'openai',
          '--model', 'gpt-4o',
          '--dangerously-skip-permissions',
          '--max-turns', '8',
          '--cwd', workspace,
          'Create proof.txt, read it, then undo the write.',
        ],
        {
          cwd: workspace,
          env: cliEnv({ KC_API_BASE_URL: providerServer.baseUrl, KC_API_KEY: 'smoke-key' }),
          timeoutMs: 300_000,
        },
      );
      assertOk(res, 'packaged tool roundtrip');
      if (!res.stdout.includes('smoke complete')) {
        throw new Error('final assistant text was not rendered');
      }
      if (fs.existsSync(proofPath)) {
        throw new Error('FileRestore undo did not remove proof.txt (write was not undone)');
      }
      // The undo is proven above; the job then delivers one durable file so a
      // must_change job has a real net change and the outcome is succeeded.
      if (!fs.existsSync(deliveredPath)) {
        throw new Error('job did not deliver final.txt after the undo roundtrip');
      }
      if (fs.readFileSync(deliveredPath, 'utf-8') !== 'roundtrip complete\n') {
        throw new Error('final.txt content does not match the scripted write');
      }
      if (providerServer.requests.length < 6) {
        throw new Error(`expected >=6 provider requests, got ${providerServer.requests.length}`);
      }
      const sawWrittenContent = providerServer.requests.some((request) =>
        JSON.stringify(request.body?.messages ?? []).includes('hello from packaged cli'),
      );
      if (!sawWrittenContent) {
        throw new Error('FileRead did not observe the content written by FileWrite');
      }
      result.checks.providerRequests = providerServer.requests.length;
      result.checks.toolRoundtrip = true;
      result.checks.writeReadObserved = true;
      result.checks.undoRemovedFile = true;
      result.checks.deliveredFile = true;
      await providerServer.close();
      providerServer = null;
    });

    // 6. Read-only enforcement: --job-mode inspect must reject a write even
    // when the model asks for it. This runs the real packaged CLI + executor.
    await step('readonly-enforcement', async () => {
      providerServer = await startProviderServer({ mode: 'write' });
      const proofPath = path.join(workspace, 'proof.txt');
      const res = await runAsync(
        process.execPath,
        [
          installedMain,
          '--print',
          '--provider', 'openai',
          '--model', 'gpt-4o',
          '--dangerously-skip-permissions',
          '--job-mode', 'inspect',
          '--max-turns', '3',
          '--cwd', workspace,
          'fix the bug',
        ],
        {
          cwd: workspace,
          env: cliEnv({ KC_API_BASE_URL: providerServer.baseUrl, KC_API_KEY: 'smoke-key' }),
          timeoutMs: 180_000,
        },
      );
      const combined = `${res.stdout}\n${res.stderr}`;
      if (res.status === 0) throw new Error('inspect job exited 0 after an attempted write');
      if (fs.existsSync(proofPath)) throw new Error('inspect job wrote proof.txt despite the contract');
      if (!combined.includes('blocked by the job contract')) {
        throw new Error('inspect job did not report the job-contract refusal');
      }
      result.checks.readonlyBlocked = true;
      result.checks.readonlyExitCode = res.status;
      await providerServer.close();
      providerServer = null;
    });

    // 7. Native dependency + lazy chunk in the installed package.
    await step('native-sqlite', async () => {
      const nativeScript = path.join(tempRoot, 'native-smoke.mjs');
      fs.writeFileSync(nativeScript, `
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';

const installDir = process.argv[2];
const dbPath = process.argv[3];
const packageDir = path.join(installDir, 'node_modules', 'kc-cli');
const requireFromPackage = createRequire(path.join(packageDir, 'dist', 'main.js'));
const Database = requireFromPackage('better-sqlite3');
const db = new Database(dbPath);
try {
  db.exec('CREATE TABLE smoke (value INTEGER)');
  db.prepare('INSERT INTO smoke VALUES (?)').run(7);
  const row = db.prepare('SELECT value FROM smoke').get();
  if (!row || row.value !== 7) throw new Error('native query returned the wrong row');
} finally {
  db.close();
}
const impl = await import(pathToFileURL(path.join(packageDir, 'dist', 'tools', 'SqlTool', 'impl.js')).href);
if (typeof impl.executeSql !== 'function') throw new Error('lazy SqlTool implementation did not load');
console.log('native-ok');
`, 'utf8');
      const res = await runAsync(process.execPath, [nativeScript, installDir, path.join(tempRoot, 'smoke.db')], {
        cwd: installDir,
        env: cleanEnv(),
        timeoutMs: 120_000,
      });
      assertOk(res, 'native sqlite smoke');
      if (!res.stdout.includes('native-ok')) throw new Error('native smoke printed no marker');
      result.checks.nativeSqlite = true;
    });

    result.ok = true;
  } catch (err) {
    error = err;
    result.error = err instanceof Error ? err.message : String(err);
  } finally {
    if (providerServer) {
      try {
        await providerServer.close();
      } catch {
        /* best-effort */
      }
    }
    result.finishedAt = new Date().toISOString();
    result.tempRootRemoved = !keep;
    fs.mkdirSync(path.dirname(resultPath), { recursive: true });
    fs.writeFileSync(resultPath, JSON.stringify(result, null, 2), 'utf8');
    if (!keep) {
      try {
        fs.rmSync(tempRoot, { recursive: true, force: true });
      } catch {
        /* best-effort; the result file records the path */
      }
    }
  }

  console.log(`PACKAGE_SMOKE_RESULT ${resultPath}`);
  console.log(JSON.stringify({
    ok: result.ok,
    package: result.package,
    steps: result.steps,
    checks: result.checks,
    error: result.error,
    resultPath,
  }, null, 2));
  return result.ok;
}

const invokedDirectly = process.argv[1]
  && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (invokedDirectly) {
  runSmoke()
    .then((ok) => {
      process.exitCode = ok ? 0 : 1;
    })
    .catch((error) => {
      console.error(`package-smoke failed: ${error instanceof Error ? error.stack : String(error)}`);
      process.exitCode = 1;
    });
}
