import type { ControlledCommandOutcome } from '../executors/controlledCommand.js';
import type { VerificationStatus } from '../core/job.js';

/** Parsed structured summary of a test-runner's output. */
export interface RunnerOutputSummary {
  /** True when the output proves at least one test executed. */
  executedTests: boolean;
  /** True when the runner clearly collected/executed nothing. */
  emptyCollection: boolean;
  /** True when tests ran but every one was skipped. */
  allSkipped: boolean;
  passed: number | null;
  failed: number | null;
  skipped: number | null;
}

const EMPTY_COLLECTION_PATTERNS: readonly RegExp[] = [
  /no test files? found/i,
  /no tests? (?:ran|found|executed)/i,
  /no test files/i,
  /0 passing/i,
  /0 passed/i,
  /0 tests? (?:passed|ran|executed)/i,
  /test files?\s+no tests/i,
];

function firstNumber(pattern: RegExp, text: string): number | null {
  const match = pattern.exec(text);
  if (!match) return null;
  const value = Number.parseInt(match[1]!, 10);
  return Number.isFinite(value) ? value : null;
}

/**
 * Parse the common runner summaries (vitest / pytest / jest / mocha / go).
 * Unknown formats return all-null counts and `executedTests: false`; callers
 * must then prove success from the exit code only, never claim a test count.
 */
export function parseRunnerOutput(output: string): RunnerOutputSummary {
  const text = output ?? '';
  const passed =
    firstNumber(/Tests?\s+(\d+) passed/i, text) ??
    firstNumber(/(\d+) passed/i, text) ??
    firstNumber(/Tests:\s+(\d+) passed/i, text) ??
    firstNumber(/(\d+) passing/i, text);
  const failed =
    firstNumber(/Tests?\s+(\d+) failed/i, text) ??
    firstNumber(/(\d+) failed/i, text) ??
    firstNumber(/Tests:\s+(\d+) failed/i, text) ??
    firstNumber(/(\d+) failing/i, text);
  const skipped =
    firstNumber(/Tests?\s+(\d+) skipped/i, text) ??
    firstNumber(/(\d+) skipped/i, text) ??
    firstNumber(/(\d+) pending/i, text);

  const emptyCollection = EMPTY_COLLECTION_PATTERNS.some((pattern) => pattern.test(text));
  const numericPassed = passed ?? 0;
  const numericFailed = failed ?? 0;
  const numericSkipped = skipped ?? 0;

  const executedTests = numericPassed + numericFailed > 0;
  const allSkipped = !emptyCollection && executedTests === false && numericSkipped > 0;

  return {
    executedTests,
    emptyCollection,
    allSkipped,
    passed: passed ?? null,
    failed: failed ?? null,
    skipped: skipped ?? null,
  };
}

/**
 * Classify a controlled-command outcome into a verification status.
 *
 * `exitCode === 0` is necessary but not sufficient: empty/all-skipped runner
 * collections cannot certify a required check.
 */
export function classifyVerificationOutcome(outcome: ControlledCommandOutcome): {
  status: VerificationStatus;
  detail: string;
  reason?: 'permission_denied' | 'sandbox_unavailable' | 'execution_error';
} {
  switch (outcome.status) {
    case 'denied':
      return {
        status: 'infra_error',
        detail: `Required check was not authorized: ${outcome.error ?? 'denied'}`,
        reason: 'permission_denied',
      };
    case 'sandbox_unavailable':
      return {
        status: 'infra_error',
        detail: 'Required check requires OS isolation but no sandbox backend is available',
        reason: 'sandbox_unavailable',
      };
    case 'timed_out':
      return { status: 'timeout', detail: `Required check timed out: ${outcome.command}` };
    case 'cancelled':
      return { status: 'cancelled', detail: 'Required check was cancelled' };
    case 'spawn_error':
      return {
        status: 'infra_error',
        detail: `Required check could not start: ${outcome.error ?? outcome.command}`,
        reason: 'execution_error',
      };
    case 'completed':
    default:
      break;
  }

  const exitCode = outcome.exitCode;
  if (exitCode !== 0) {
    return {
      status: 'fail',
      detail: `Required check exited with code ${exitCode ?? 'unknown'}`,
    };
  }

  const summary = parseRunnerOutput(`${outcome.stdout}\n${outcome.stderr}`);
  if (summary.emptyCollection) {
    return {
      status: 'skipped',
      detail: 'Required check collected no tests; a required check must execute',
    };
  }
  if (summary.allSkipped) {
    return {
      status: 'skipped',
      detail: 'Required check skipped every test; a required check must execute',
    };
  }
  if (!summary.executedTests) {
    // Type-check / build style command: the clean exit is the evidence. We do
    // not invent a test count.
    return {
      status: 'pass',
      detail: 'Required check completed without a parsed test summary (counts unknown)',
    };
  }
  return {
    status: 'pass',
    detail: `Required check passed (${summary.passed ?? 0} passed, ${summary.failed ?? 0} failed)`,
  };
}
