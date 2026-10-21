// JT-21 (JTR-SPEC §5.13 / JR-13): sandbox report gate.
//
// Proves scripts/ci/assert-sandbox-executed.mjs fails closed:
//   - zero tests in the Vitest JSON report
//   - required security cases all skipped/pending
//   - a missing required case
//   - a failed sandbox canary (or no canary evidence when one is required)
// and passes only when every contract-designated security case actually ran and
// passed. No child processes are spawned: the gate is exercised as a pure
// evaluator over fixture reports.

import { describe, it, expect } from 'vitest';
import {
  REQUIRED_SANDBOX_CASES,
  evaluateCanary,
  evaluateSandboxReport,
} from '../../scripts/ci/assert-sandbox-executed.mjs';

type VitestStatus = 'passed' | 'failed' | 'skipped' | 'pending' | 'todo';

interface AssertionFixture {
  ancestorTitles: string[];
  title: string;
  status: VitestStatus;
  fullName?: string;
}

interface ReportFixture {
  numTotalTests: number;
  numPassedTests: number;
  numFailedTests: number;
  numPendingTests: number;
  testResults: Array<{ name: string; assertionResults: AssertionFixture[] }>;
}

function assertion(suite: string, title: string, status: VitestStatus = 'passed'): AssertionFixture {
  return {
    ancestorTitles: ['Sandbox E2E Security Verification', suite],
    title,
    status,
    fullName: `Sandbox E2E Security Verification > ${suite} > ${title}`,
  };
}

function allRequired(status: VitestStatus = 'passed'): AssertionFixture[] {
  return REQUIRED_SANDBOX_CASES.map((entry: { suite: string; title: string }) =>
    assertion(entry.suite, entry.title, status));
}

function reportWith(assertions: AssertionFixture[], overrides: Partial<ReportFixture> = {}): ReportFixture {
  const passed = assertions.filter((entry) => entry.status === 'passed').length;
  const failed = assertions.filter((entry) => entry.status === 'failed').length;
  const pending = assertions.filter((entry) => entry.status !== 'passed' && entry.status !== 'failed').length;
  return {
    numTotalTests: assertions.length,
    numPassedTests: passed,
    numFailedTests: failed,
    numPendingTests: pending,
    testResults: [{ name: 'test/integration/sandbox-e2e.test.ts', assertionResults: assertions }],
    ...overrides,
  };
}

const validCanary = {
  schemaVersion: 1,
  backend: 'bubblewrap',
  executed: true,
  passed: true,
  at: '2026-10-20T00:00:00.000Z',
};

describe('sandbox report gate (JT-21)', () => {
  it('declares a non-empty contract for the security-critical cases', () => {
    expect(REQUIRED_SANDBOX_CASES.length).toBeGreaterThanOrEqual(4);
    for (const entry of REQUIRED_SANDBOX_CASES) {
      expect(typeof entry.suite).toBe('string');
      expect(typeof entry.title).toBe('string');
      expect(entry.title.length).toBeGreaterThan(0);
    }
    // Both isolation dimensions must be represented.
    expect(REQUIRED_SANDBOX_CASES.some((entry: { suite: string }) => entry.suite === 'filesystem isolation')).toBe(true);
    expect(REQUIRED_SANDBOX_CASES.some((entry: { suite: string }) => entry.suite === 'network isolation')).toBe(true);
  });

  it('passes a report where every required case executed and passed', () => {
    const result = evaluateSandboxReport(reportWith(allRequired()), { canary: validCanary });
    expect(result.ok).toBe(true);
    expect(result.failures).toEqual([]);
    expect(result.executed).toBe(REQUIRED_SANDBOX_CASES.length);
  });

  it('fails a zero-test report', () => {
    const result = evaluateSandboxReport({
      numTotalTests: 0,
      numPassedTests: 0,
      numFailedTests: 0,
      numPendingTests: 0,
      testResults: [],
    });
    expect(result.ok).toBe(false);
    expect(result.failures.join('\n')).toMatch(/zero/i);
  });

  it('fails an all-skipped report instead of treating skips as coverage', () => {
    const result = evaluateSandboxReport(reportWith(allRequired('skipped')));
    expect(result.ok).toBe(false);
    expect(result.executed).toBe(0);
    expect(result.failures.length).toBeGreaterThanOrEqual(REQUIRED_SANDBOX_CASES.length);
    expect(result.failures.join('\n')).toMatch(/skipped/i);
  });

  it('fails when required cases are pending', () => {
    const result = evaluateSandboxReport(reportWith(allRequired('pending')));
    expect(result.ok).toBe(false);
    expect(result.failures.join('\n')).toMatch(/pending/i);
  });

  it('fails when a required case is missing from the report', () => {
    const assertions = allRequired().slice(1);
    const result = evaluateSandboxReport(reportWith(assertions));
    expect(result.ok).toBe(false);
    expect(result.failures.join('\n')).toMatch(/not found/i);
  });

  it('fails when a required case failed', () => {
    const assertions = allRequired();
    assertions[0] = { ...assertions[0], status: 'failed' };
    const result = evaluateSandboxReport(reportWith(assertions));
    expect(result.ok).toBe(false);
    expect(result.failures.join('\n')).toMatch(/failed/i);
  });

  it('does not require unrelated skipped cases to pass', () => {
    const extra = assertion('backend fallback chain', 'should fall back gracefully', 'skipped');
    const result = evaluateSandboxReport(reportWith([...allRequired(), extra]));
    // Not required by the contract; the CI step still reports skips to humans.
    expect(result.ok).toBe(true);
  });

  it('fails when the canary did not execute', () => {
    const result = evaluateSandboxReport(reportWith(allRequired()), {
      canary: { ...validCanary, executed: false },
    });
    expect(result.ok).toBe(false);
    expect(result.failures.join('\n')).toMatch(/canary/i);
  });

  it('fails when the canary executed but did not pass', () => {
    const result = evaluateSandboxReport(reportWith(allRequired()), {
      canary: { ...validCanary, passed: false },
    });
    expect(result.ok).toBe(false);
    expect(result.failures.join('\n')).toMatch(/canary/i);
  });

  it('fails when canary evidence is required but absent', () => {
    const result = evaluateSandboxReport(reportWith(allRequired()), { requireCanary: true });
    expect(result.ok).toBe(false);
    expect(result.failures.join('\n')).toMatch(/canary/i);
  });

  it('fails when the report itself embeds a failed canary', () => {
    const result = evaluateSandboxReport({
      ...reportWith(allRequired()),
      canary: { ...validCanary, executed: true, passed: false },
    });
    expect(result.ok).toBe(false);
    expect(result.failures.join('\n')).toMatch(/canary/i);
  });

  it('passes only with both executed cases and a passing canary', () => {
    const result = evaluateSandboxReport(reportWith(allRequired()), {
      requireCanary: true,
      canary: validCanary,
    });
    expect(result.ok).toBe(true);
    expect(result.canary).toEqual(expect.objectContaining({ ok: true, required: true }));
  });

  it('evaluates canary evidence independently', () => {
    expect(evaluateCanary(validCanary).ok).toBe(true);
    expect(evaluateCanary({ ...validCanary, passed: false }).ok).toBe(false);
    expect(evaluateCanary({ ...validCanary, executed: false }).ok).toBe(false);
    expect(evaluateCanary(null).ok).toBe(false);
  });
});
