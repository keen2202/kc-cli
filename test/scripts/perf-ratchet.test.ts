// JT-23: perf-ratchet gate behavior.
//
// Drives the real script in a child Node process against temporary baseline /
// current JSON files: a regression in any tracked section must exit non-zero,
// and the baseline may only move when the operator asks for it explicitly.

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const SCRIPT = path.resolve('scripts/perf-ratchet.mjs');

let dir: string;
let currentPath: string;
let baselinePath: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kc-perf-ratchet-'));
  currentPath = path.join(dir, 'current.json');
  baselinePath = path.join(dir, 'baseline.json');
});

afterEach(() => {
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  } catch {
    /* best-effort */
  }
});

interface RunResult {
  status: number;
  output: string;
}

function run(args: string[] = []): RunResult {
  try {
    const output = execFileSync(
      process.execPath,
      [SCRIPT, currentPath, baselinePath, ...args],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
    );
    return { status: 0, output };
  } catch (error) {
    const err = error as { status?: number; stdout?: string; stderr?: string };
    return {
      status: typeof err.status === 'number' ? err.status : 1,
      output: `${err.stdout ?? ''}${err.stderr ?? ''}`,
    };
  }
}

function writeBoth(current: unknown, baseline: unknown): void {
  fs.writeFileSync(currentPath, JSON.stringify(current), 'utf-8');
  fs.writeFileSync(baselinePath, JSON.stringify(baseline), 'utf-8');
}

const startup = (p50: number) => ({ startup: { metric: 'startup_ms', runs: 30, p50, p95: p50 + 100 } });
const turn = (p95: number) => ({
  turn: {
    results: [
      {
        messages: 63,
        buildApiMessages_p95: p95,
        estimateTokens_p95: 0.2,
      },
    ],
  },
});
const ledger = (fsyncP95: number) => ({
  ledgerFlush: { fsync: { p50: fsyncP95 / 2, p95: fsyncP95 }, noFsync: { p50: 1, p95: 2 } },
});
const longSession = (growth: number) => ({ longSession: { heapGrowthPct: growth } });

describe('perf-ratchet gate', () => {
  it('passes when measurements match the baseline', () => {
    writeBoth({ ...startup(100), ...turn(1) }, { ...startup(100), ...turn(1) });
    const result = run();
    expect(result.status).toBe(0);
    expect(result.output).toContain('OK');
  });

  it('fails when startup p50 regresses beyond the noise band', () => {
    writeBoth(startup(130), startup(100));
    const result = run();
    expect(result.status).toBe(1);
    expect(result.output).toContain('startup p50 regressed');
  });

  it('fails when turn p95 regresses', () => {
    writeBoth({ ...startup(100), ...turn(1.5) }, { ...startup(100), ...turn(1) });
    const result = run();
    expect(result.status).toBe(1);
    expect(result.output).toContain('buildApiMessages_p95');
  });

  it('fails when durable ledger flush cost regresses beyond 50%', () => {
    writeBoth(
      { ...startup(100), ...ledger(16) },
      { ...startup(100), ...ledger(8) },
    );
    const result = run();
    expect(result.status).toBe(1);
    expect(result.output).toContain('ledger fsync p95 regressed');
  });

  it('fails when long-session heap growth exceeds the allowed band', () => {
    writeBoth(
      { ...startup(100), ...longSession(25) },
      { ...startup(100), ...longSession(0) },
    );
    const result = run();
    expect(result.status).toBe(1);
    expect(result.output).toContain('heap growth');
  });

  it('does not fail on a missing current measurement file', () => {
    fs.writeFileSync(baselinePath, JSON.stringify(startup(100)), 'utf-8');
    const result = run();
    expect(result.status).toBe(1);
    expect(result.output).toContain('current measurement not found');
  });

  it('moves turn/longSession/ledgerFlush baselines only with --update-baseline', () => {
    writeBoth(
      { ...startup(100), ...turn(2), ...longSession(3), ...ledger(9) },
      { ...startup(100), ...turn(1), ...longSession(1), ...ledger(4) },
    );

    expect(run().status).toBe(1); // turn regression blocks

    const update = run(['--update-baseline']);
    expect(update.status).toBe(0);
    const baseline = JSON.parse(fs.readFileSync(baselinePath, 'utf8'));
    expect(baseline.turn.results[0].buildApiMessages_p95).toBe(2);
    expect(baseline.longSession.heapGrowthPct).toBe(3);
    expect(baseline.ledgerFlush.fsync.p95).toBe(9);

    expect(run().status).toBe(0); // now equal to the new baseline
  });
});

// JT-23: per-platform baselines avoid comparing a Windows baseline to CI Linux.
describe('perf-ratchet platform baselines', () => {
  const withPlatform = (platformSections: Record<string, unknown>, top: Record<string, unknown>) => ({
    ...top,
    platforms: platformSections,
  });

  it('uses the platform-specific startup baseline over the top-level one', () => {
    writeBoth(startup(130), withPlatform({ linux: startup(100) }, startup(500)));
    expect(run(['--platform', 'linux']).status).toBe(1);
    // Same numbers against the top-level 500 would pass; the platform value won.
    expect(run(['--platform', 'linux']).output).toContain('baseline=100ms');
  });

  it('falls back to the top-level baseline when the platform has none', () => {
    writeBoth(startup(130), withPlatform({ linux: undefined as never }, startup(100)));
    const result = run(['--platform', 'darwin']);
    expect(result.status).toBe(1);
    expect(result.output).toContain('baseline=100ms');
  });

  it('records but does not gate a platform without any startup baseline', () => {
    writeBoth(startup(999), {});
    const result = run();
    expect(result.status).toBe(0);
    expect(result.output).toContain('no startup baseline for platform');
  });

  it('writes platform sections only when --platform is explicit', () => {
    writeBoth(startup(100), { ...startup(90), platforms: {} });
    const update = run(['--platform', 'linux', '--update-baseline']);
    expect(update.status).toBe(0);
    const baseline = JSON.parse(fs.readFileSync(baselinePath, 'utf8'));
    expect(baseline.platforms.linux.startup.p50).toBe(100);
    expect(baseline.startup.p50).toBe(90);
    expect(run(['--platform', 'linux']).status).toBe(0);
  });
});
