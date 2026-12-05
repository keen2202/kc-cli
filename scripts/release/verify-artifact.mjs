#!/usr/bin/env node
// JT-24: release artifact verification.
//
// Fails closed when the packed tarball is missing runtime modules the CLI
// needs (e.g. a new file that only existed in the working tree) or when source
// code, tests, docs, scripts or secrets leak into the published package.
//
// `npm pack --dry-run --json --ignore-scripts` lists exactly what would ship
// (prepack is skipped; run `npm run build` first). `test:package` then installs
// the real tarball outside the checkout and exercises the CLI.

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const repoRoot = path.resolve(import.meta.dirname, '../..');
const packageJson = JSON.parse(
  fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf-8').replace(/^\uFEFF/, ''),
);

const REQUIRED_FILES = [
  'package.json',
  'dist/main.js',
  'dist/utils/version.js',
  'dist/tools/manifest.js',
  'dist/tools/registry-store.js',
  'dist/tools/AgentTool/protocol.js',
  'dist/tools/SqlTool/protocol.js',
  'dist/tools/SqlTool/policy.js',
  'dist/query/JobContract.js',
  'dist/query/JobOutcome.js',
  'dist/query/JobRuntime.js',
  'dist/query/JobVerification.js',
  'dist/executors/controlledCommand.js',
  'dist/state/job-ledger.js',
  'dist/state/job-recovery.js',
  'dist/services/workspace-snapshot.js',
  'dist/services/sandbox/index.js',
  'dist/services/sandbox/seccomp-profile.json',
  'dist/services/budget/index.js',
  'dist/services/budget/budget-leases.js',
  'dist/services/budget/budget-ledger-file.js',
  'dist/services/infra/index.js',
  'dist/services/observability/index.js',
  'dist/services/session/index.js',
  'dist/orchestrator/workspace-lease.js',
  'dist/bootstrap/job-readiness.js',
];

const FORBIDDEN_PREFIXES = ['src/', 'test/', 'tests/', 'docs/', 'scripts/', '.github/', 'node_modules/', 'coverage/'];
const FORBIDDEN_BASENAMES = ['.env', '.env.local', '.npmrc'];
const FORBIDDEN_PATTERNS = [/\.test\.(?:ts|tsx|js|mjs|cjs)$/, /\.spec\.(?:ts|tsx|js)$/];

function fail(message) {
  console.error(`[verify-artifact] FAIL: ${message}`);
  process.exit(1);
}

let packOutput;
try {
  // `npm` is a .cmd shim on Windows; when invoked from an npm script the real
  // JS entry is exposed via npm_execpath, which also avoids shell quoting.
  const npmCli = process.env.npm_execpath;
  const command = npmCli ? process.execPath : process.platform === 'win32' ? 'npm.cmd' : 'npm';
  const baseArgs = ['pack', '--dry-run', '--json', '--ignore-scripts'];
  const args = npmCli ? [npmCli, ...baseArgs] : baseArgs;
  packOutput = execFileSync(command, args, {
    cwd: repoRoot,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 120_000,
  });
} catch (error) {
  fail(`npm pack --dry-run failed: ${error instanceof Error ? error.message : String(error)}`);
}

let packed;
try {
  packed = JSON.parse(packOutput);
} catch {
  fail(`npm pack did not return JSON: ${String(packOutput).slice(0, 500)}`);
}
const entry = Array.isArray(packed) ? packed[0] : packed;
const files = (entry?.files ?? []).map((file) => file.path).filter((value) => typeof value === 'string');
if (files.length === 0) fail('npm pack reported no files');

const fileSet = new Set(files);
const problems = [];

for (const required of REQUIRED_FILES) {
  if (!fileSet.has(required)) problems.push(`missing required runtime file: ${required}`);
}

const binTarget = packageJson.bin?.kc;
if (typeof binTarget !== 'string' || !fileSet.has(binTarget)) {
  problems.push(`bin target is not in the package: ${String(binTarget)}`);
}

for (const packedPath of files) {
  if (FORBIDDEN_PREFIXES.some((prefix) => packedPath.startsWith(prefix))) {
    problems.push(`forbidden path in package: ${packedPath}`);
  }
  if (FORBIDDEN_BASENAMES.includes(path.basename(packedPath))) {
    problems.push(`secret/config file in package: ${packedPath}`);
  }
  if (FORBIDDEN_PATTERNS.some((pattern) => pattern.test(packedPath))) {
    problems.push(`test file in package: ${packedPath}`);
  }
}

const totalBytes = (entry?.files ?? []).reduce((sum, file) => sum + (Number(file.size) || 0), 0);
if (problems.length > 0) {
  for (const problem of problems) console.error(`  - ${problem}`);
  fail(`${problems.length} packaging problem(s)`);
}

console.log(
  `[verify-artifact] OK: ${files.length} files, ${(totalBytes / 1024 / 1024).toFixed(2)} MiB packed, ` +
    `${packageJson.name}@${packageJson.version}, bin=${binTarget}`,
);
