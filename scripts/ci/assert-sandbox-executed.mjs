#!/usr/bin/env node
// JT-21 (JTR-SPEC §5.13 / JR-13): assert that the real-sandbox lane actually
// EXECUTED the contract-designated security cases.
//
// A green Vitest run is not evidence when every environment-dependent case was
// skipped: Vitest exits 0 for skips. This gate reads the JSON reporter output
// and fails unless each required case is present with status `passed`. It also
// refuses a report with zero tests and (when required) a sandbox canary that
// did not execute/pass.
//
// Platform honesty: `--canary` only claims a real backend on Linux/bubblewrap.
// On a platform without a real backend it writes executed=false and exits 1
// (blocked/unverified) instead of faking success. It never touches the network
// and never uses credentials.
//
// Usage:
//   node scripts/ci/assert-sandbox-executed.mjs --canary --out sandbox-canary.json
//   node scripts/ci/assert-sandbox-executed.mjs sandbox-report.json --canary-file sandbox-canary.json
//   node scripts/ci/assert-sandbox-executed.mjs sandbox-report.json --require-canary

import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

export const SANDBOX_GATE_SCHEMA_VERSION = 1;

/**
 * The security contract for the real-sandbox lane. Only these cases gate the
 * lane; tests that legitimately skip on a backend-less platform are not
 * required to execute, and no platform is forced to fake support.
 */
export const REQUIRED_SANDBOX_CASES = Object.freeze([
  { suite: 'filesystem isolation', title: 'should allow writing to workspace directory' },
  { suite: 'filesystem isolation', title: 'should prevent writing to system directories' },
  { suite: 'filesystem isolation', title: 'should restrict access outside workspace' },
  { suite: 'network isolation', title: 'should block network access when allowNetwork is false' },
  { suite: 'command injection prevention', title: 'should properly escape single quotes in commands' },
  { suite: 'command injection prevention', title: 'should handle commands with special characters' },
]);

function labelOf(required) {
  return `${required.suite} > ${required.title}`;
}

function assertionResultsOf(report) {
  if (!report || !Array.isArray(report.testResults)) return [];
  return report.testResults.flatMap((file) =>
    Array.isArray(file?.assertionResults) ? file.assertionResults : [],
  );
}

/**
 * Validate canary evidence written by `--canary` (or supplied inline).
 * @param {unknown} canary
 * @returns {{ok: boolean, failures: string[]}}
 */
export function evaluateCanary(canary) {
  const failures = [];
  if (canary === null || canary === undefined || typeof canary !== 'object') {
    failures.push('sandbox canary evidence is missing');
    return { ok: false, failures };
  }
  if (canary.executed !== true) failures.push('sandbox canary did not execute');
  if (canary.passed !== true) failures.push('sandbox canary did not pass');
  return { ok: failures.length === 0, failures };
}

/**
 * Pure evaluator over a Vitest JSON report (+ optional canary evidence).
 * @param {unknown} report
 * @param {{canary?: unknown, requireCanary?: boolean}} [options]
 * @returns {{ok: boolean, failures: string[], executed: number, required: number, executedCases: string[], canary: {required: boolean, ok: boolean} | null}}
 */
export function evaluateSandboxReport(report, options = {}) {
  const failures = [];
  const assertions = assertionResultsOf(report);
  const totalTests = typeof report?.numTotalTests === 'number'
    ? report.numTotalTests
    : assertions.length;

  if (totalTests === 0 || assertions.length === 0) {
    failures.push('Vitest report contains zero test results (nothing was executed)');
  }

  const executedCases = [];
  for (const required of REQUIRED_SANDBOX_CASES) {
    const match = assertions.find(
      (assertion) =>
        assertion?.title === required.title &&
        Array.isArray(assertion?.ancestorTitles) &&
        assertion.ancestorTitles.includes(required.suite),
    );
    if (!match) {
      failures.push(`required sandbox case not found in report: ${labelOf(required)}`);
      continue;
    }
    if (match.status !== 'passed') {
      failures.push(`required sandbox case ${String(match.status)}: ${labelOf(required)}`);
      continue;
    }
    executedCases.push(labelOf(required));
  }

  const inlineCanary = report && typeof report === 'object' ? report.canary : undefined;
  const canaryEvidence = options.canary !== undefined ? options.canary : inlineCanary;
  const canaryRequired = options.requireCanary === true || canaryEvidence !== undefined;
  let canary = null;
  if (canaryRequired) {
    const checked = evaluateCanary(canaryEvidence);
    canary = { required: true, ok: checked.ok };
    failures.push(...checked.failures);
  }

  return {
    ok: failures.length === 0,
    failures,
    executed: executedCases.length,
    required: REQUIRED_SANDBOX_CASES.length,
    executedCases,
    canary,
  };
}

function canaryCommand() {
  const args = [
    '--unshare-pid',
    '--unshare-ipc',
    '--unshare-net',
    '--die-with-parent',
    '--ro-bind', '/', '/',
    '--dev', '/dev',
    '--proc', '/proc',
    '--tmpfs', '/tmp',
    '--',
    '/bin/sh', '-c', 'printf kc-sandbox-canary',
  ];
  return { bin: 'bwrap', args, display: `bwrap ${args.join(' ')}` };
}

/**
 * Execute the real sandbox canary. Only Linux/bubblewrap is supported; other
 * platforms return executed=false with a concrete blocked reason.
 */
export function runCanary() {
  const at = new Date().toISOString();
  const evidence = {
    schemaVersion: SANDBOX_GATE_SCHEMA_VERSION,
    at,
    platform: process.platform,
    backend: null,
    executed: false,
    passed: false,
    command: null,
    error: null,
  };

  if (process.platform !== 'linux') {
    return {
      ...evidence,
      error:
        `no real sandbox backend lane for platform "${process.platform}"; ` +
        'this lane is blocked/unverified rather than faked',
    };
  }

  const invocation = canaryCommand();
  evidence.backend = 'bubblewrap';
  evidence.command = invocation.display;

  const result = spawnSync(invocation.bin, invocation.args, {
    encoding: 'utf8',
    timeout: 20_000,
    maxBuffer: 1024 * 1024,
  });

  if (result.error) {
    return { ...evidence, error: `${result.error.message} (is bubblewrap installed?)` };
  }

  const stdout = result.stdout ?? '';
  const combined = `${stdout}${result.stderr ?? ''}`.trim();
  const passed = result.status === 0 && stdout.includes('kc-sandbox-canary');
  return {
    ...evidence,
    executed: true,
    passed,
    exitCode: result.status,
    output: combined.slice(0, 500),
    error: passed ? null : combined.slice(-500) || `bwrap exited ${String(result.status)}`,
  };
}

function usage() {
  console.log(`Usage:
  node scripts/ci/assert-sandbox-executed.mjs --canary [--out <evidence.json>]
  node scripts/ci/assert-sandbox-executed.mjs <vitest-report.json> [--canary-file <evidence.json>] [--require-canary]

Exit codes: 0 = executed/passed evidence, 1 = missing/skipped/failed evidence, 2 = usage error.`);
}

function runCli(argv) {
  const args = argv.slice(2);
  if (args.includes('--help') || args.includes('-h')) {
    usage();
    return 0;
  }

  if (args.includes('--canary')) {
    const outIndex = args.indexOf('--out');
    const outPath = outIndex >= 0 && args[outIndex + 1]
      ? path.resolve(args[outIndex + 1])
      : path.resolve('sandbox-canary.json');
    const evidence = runCanary();
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, JSON.stringify(evidence, null, 2), 'utf8');
    if (evidence.passed) {
      console.log(`SANDBOX_CANARY_PASSED backend=${evidence.backend} evidence=${outPath}`);
      return 0;
    }
    console.error(`SANDBOX_CANARY_FAILED backend=${evidence.backend ?? 'none'} evidence=${outPath}`);
    console.error(`  ${evidence.error ?? 'canary did not pass'}`);
    return 1;
  }

  let reportPath = null;
  let canaryFile = null;
  let requireCanary = false;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === '--canary-file') {
      canaryFile = args[index + 1];
      index += 1;
    } else if (arg === '--require-canary') {
      requireCanary = true;
    } else if (arg.startsWith('--')) {
      console.error(`Unknown option: ${arg}`);
      usage();
      return 2;
    } else if (!reportPath) {
      reportPath = arg;
    } else {
      console.error(`Unexpected extra argument: ${arg}`);
      usage();
      return 2;
    }
  }

  if (!reportPath) {
    usage();
    return 2;
  }

  let report;
  try {
    report = JSON.parse(fs.readFileSync(path.resolve(reportPath), 'utf8'));
  } catch (error) {
    console.error(`SANDBOX_GATE_FAILED could not read Vitest report "${reportPath}": ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }

  let canary;
  if (canaryFile) {
    requireCanary = true;
    try {
      canary = JSON.parse(fs.readFileSync(path.resolve(canaryFile), 'utf8'));
    } catch (error) {
      console.error(`SANDBOX_GATE_FAILED could not read canary evidence "${canaryFile}": ${error instanceof Error ? error.message : String(error)}`);
      return 1;
    }
  }

  const result = evaluateSandboxReport(report, { canary, requireCanary });
  if (!result.ok) {
    console.error('SANDBOX_GATE_FAILED');
    for (const failure of result.failures) console.error(`  - ${failure}`);
    return 1;
  }

  console.log(
    `SANDBOX_GATE_OK executed=${result.executed}/${result.required} ` +
      `canary=${result.canary ? (result.canary.ok ? 'passed' : 'failed') : 'not-required'}`,
  );
  return 0;
}

const invokedDirectly = process.argv[1]
  && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (invokedDirectly) {
  try {
    process.exitCode = runCli(process.argv);
  } catch (error) {
    console.error(`SANDBOX_GATE_FAILED ${error instanceof Error ? error.stack : String(error)}`);
    process.exitCode = 1;
  }
}
