#!/usr/bin/env node
// Performance ratchet: compares scripts/perf-current.json against the
// committed scripts/perf-baseline.json.
//
//   - startup p50 regresses more than REGRESSION_PCT above baseline -> exit 1
//   - startup p50 improves by >= RATCHET_PCT -> baseline lowered (commit it)
//   - optional turn-overhead p95 (per transcript size/operation) regression
//     above REGRESSION_PCT -> exit 1
//   - optional ledger fsync p95 above 50% -> exit 1
//   - optional long-session heap growth above max(15%, baseline+10pp) -> exit 1
//
// Baselines are per-platform (`baseline.platforms[process.platform]`) with the
// legacy top-level sections as the fallback. A platform with no startup
// baseline is measured but not gated (CI records the artifact instead of
// pretending a Windows baseline gates Linux).
//
// Usage:
//   npm run bench:startup && npm run bench:turn && npm run bench:long
//   node scripts/perf-ratchet.mjs [--platform <id>]
//   node scripts/perf-ratchet.mjs --update-baseline [--platform <id>]
//
// The baseline is never raised implicitly: turn/longSession/ledgerFlush
// sections only move with --update-baseline, and only after a human reviewed
// the samples.

import fs from 'node:fs';
import path from 'node:path';

const REGRESSION_PCT = 20; // CI machine noise margin
const RATCHET_PCT = 10;
const LEDGER_REGRESSION_PCT = 50;

const repoRoot = path.resolve(import.meta.dirname, '..');
const args = process.argv.slice(2);
const platformFlagIndex = args.indexOf('--platform');
const platform =
  platformFlagIndex >= 0 && typeof args[platformFlagIndex + 1] === 'string'
    ? args[platformFlagIndex + 1]
    : process.platform;
const positional = args.filter((arg, index) => {
  if (arg.startsWith('--')) return false;
  if (platformFlagIndex >= 0 && index === platformFlagIndex + 1) return false;
  return true;
});
const currentPath = positional[0] ?? path.join(repoRoot, 'scripts', 'perf-current.json');
const baselinePath = positional[1] ?? path.join(repoRoot, 'scripts', 'perf-baseline.json');

function fail(msg) {
  console.error(`[perf-ratchet] FAIL: ${msg}`);
  process.exit(1);
}

let current, baseline;
try { current = JSON.parse(fs.readFileSync(currentPath, 'utf8')); }
catch { fail(`current measurement not found at ${currentPath}. Run \`npm run bench:startup\` first.`); }
try { baseline = JSON.parse(fs.readFileSync(baselinePath, 'utf8')); }
catch { fail(`baseline not found at ${baselinePath}. Run \`npm run bench:startup -- --update\` first.`); }

/** Resolve a section for this platform, falling back to the legacy top level. */
function baseSection(name) {
  const platformSections = baseline.platforms?.[platform];
  if (platformSections && platformSections[name] !== undefined) return platformSections[name];
  return baseline[name];
}

if (process.argv.includes('--update-baseline')) {
  const updatePlatform = platformFlagIndex >= 0;
  if (updatePlatform) {
    baseline.platforms ??= {};
    baseline.platforms[platform] ??= {};
    for (const section of ['startup', 'turn', 'longSession', 'ledgerFlush']) {
      if (current[section]) baseline.platforms[platform][section] = current[section];
    }
  } else {
    for (const section of ['startup', 'turn', 'longSession', 'ledgerFlush']) {
      if (current[section]) baseline[section] = current[section];
    }
  }
  fs.writeFileSync(baselinePath, JSON.stringify(baseline, null, 2) + '\n');
  console.log(
    `[perf-ratchet] baseline updated (${updatePlatform ? `platform ${platform}` : 'top level'}) for: ` +
      Object.keys(current).join(', '),
  );
  process.exit(0);
}

if (!current.startup) {
  fail('current measurements must contain a `startup` section');
}

const baselineStartup = baseSection('startup');
if (!baselineStartup) {
  // Measured but un-gated: never turn a missing baseline into a fake pass/fail.
  console.log(
    `[perf-ratchet] no startup baseline for platform "${platform}" — measurements recorded, comparisons skipped`,
  );
  process.exit(0);
}

const base = baselineStartup.p50;
const cur = current.startup.p50;
const deltaPct = ((cur - base) / base) * 100;

console.log(
  `[perf-ratchet] startup p50 (${platform}): current=${cur}ms baseline=${base}ms delta=${deltaPct.toFixed(1)}%`,
);

let failed = false;
if (deltaPct > REGRESSION_PCT) {
  failed = true;
  console.error(`[perf-ratchet] FAIL: startup p50 regressed ${deltaPct.toFixed(1)}% (> ${REGRESSION_PCT}% allowed)`);
}

// Optional turn-overhead sections (present after `npm run bench:turn`).
const baselineTurn = baseSection('turn');
if (current.turn?.results && baselineTurn?.results) {
  const baselineBySize = new Map(baselineTurn.results.map((entry) => [entry.messages, entry]));
  for (const entry of current.turn.results) {
    const baseEntry = baselineBySize.get(entry.messages);
    if (!baseEntry) continue;
    for (const key of ['buildApiMessages_p95', 'estimateTokens_p95']) {
      const curValue = entry[key];
      const baseValue = baseEntry[key];
      if (typeof curValue !== 'number' || typeof baseValue !== 'number' || baseValue <= 0) continue;
      const delta = ((curValue - baseValue) / baseValue) * 100;
      console.log(
        `[perf-ratchet] turn ${key} @${entry.messages}: current=${curValue}ms baseline=${baseValue}ms delta=${delta.toFixed(1)}%`,
      );
      if (delta > REGRESSION_PCT) {
        failed = true;
        console.error(`[perf-ratchet] FAIL: ${key} @${entry.messages} regressed ${delta.toFixed(1)}%`);
      }
    }
  }
}

// Optional durable-ledger flush cost (reported separately; generous 50% band
// because fsync latency is host/IO dependent — never folded into async metrics).
const baselineLedger = baseSection('ledgerFlush');
if (current.ledgerFlush && baselineLedger) {
  const curFlush = current.ledgerFlush.fsync?.p95;
  const baseFlush = baselineLedger.fsync?.p95;
  if (typeof curFlush === 'number' && typeof baseFlush === 'number' && baseFlush > 0) {
    const delta = ((curFlush - baseFlush) / baseFlush) * 100;
    console.log(
      `[perf-ratchet] ledger fsync p95: current=${curFlush}ms baseline=${baseFlush}ms delta=${delta.toFixed(1)}%`,
    );
    if (delta > LEDGER_REGRESSION_PCT) {
      failed = true;
      console.error(`[perf-ratchet] FAIL: ledger fsync p95 regressed ${delta.toFixed(1)}% (> ${LEDGER_REGRESSION_PCT}% allowed)`);
    }
  }
  const curNoFsync = current.ledgerFlush.noFsync?.p95;
  const baseNoFsync = baselineLedger.noFsync?.p95;
  if (typeof curNoFsync === 'number' && typeof baseNoFsync === 'number' && baseNoFsync > 0) {
    console.log(
      `[perf-ratchet] ledger no-fsync p95: current=${curNoFsync}ms baseline=${baseNoFsync}ms ` +
        `(separate baseline; not used to mask fsync cost)`,
    );
  }
}

// Optional long-session heap growth section.
const baselineLong = baseSection('longSession');
if (current.longSession && baselineLong) {
  const curGrowth = current.longSession.heapGrowthPct;
  const baseGrowth = baselineLong.heapGrowthPct;
  if (typeof curGrowth === 'number') {
    const allowed = Math.max(15, (typeof baseGrowth === 'number' ? baseGrowth : 0) + 10);
    console.log(
      `[perf-ratchet] long-session heap growth: current=${curGrowth}% baseline=${baseGrowth}% allowed<=${allowed}%`,
    );
    if (curGrowth > allowed) {
      failed = true;
      console.error(`[perf-ratchet] FAIL: heap growth ${curGrowth}% exceeds ${allowed}%`);
    }
  }
}

if (failed) process.exit(1);

if (deltaPct <= -RATCHET_PCT) {
  const platformSections = baseline.platforms?.[platform];
  if (platformSections && platformSections.startup !== undefined) {
    baseline.platforms[platform].startup = current.startup;
  } else {
    baseline.startup = current.startup;
  }
  fs.writeFileSync(baselinePath, JSON.stringify(baseline, null, 2) + '\n');
  console.log(`[perf-ratchet] RATCHETED DOWN (faster): baseline p50 ${base}ms -> ${cur}ms. Commit scripts/perf-baseline.json.`);
} else {
  console.log('[perf-ratchet] OK');
}
