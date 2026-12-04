#!/usr/bin/env node
// Structural refactor metrics for src/.
//
// Purpose: give every refactor phase a measurable, reproducible yardstick so
// "did this get better?" is an assertion instead of an opinion.
//
//   node scripts/refactor-metrics.mjs                 # print report
//   node scripts/refactor-metrics.mjs --json          # machine readable
//   node scripts/refactor-metrics.mjs --check         # compare to baseline, exit 1 on regression
//   node scripts/refactor-metrics.mjs --update-baseline
//
// Metrics are intentionally structural (dependency shape, size, duplication).
// They never judge behaviour; behaviour is guarded by vitest + event snapshots.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildDepGraph, FORBIDDEN_DEPENDENCIES } from './lib/dep-graph.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SRC = path.join(ROOT, 'src');
const BASELINE_PATH = path.join(ROOT, 'docs', 'specs', 'refactor-baseline.json');

const LARGE_FILE_LINES = 400;
const LONG_FUNCTION_LINES = 100;
const CLONE_WINDOW_LINES = 6;

const graph = buildDepGraph(SRC);
const { files, sources, rel, moduleEdges, cycles, fanIn } = graph;

// ── size ───────────────────────────────────────────────────────────────────
const lineCounts = new Map([...sources].map(([f, t]) => [f, t.split('\n').length]));
const largeFiles = [...lineCounts]
  .filter(([, n]) => n > LARGE_FILE_LINES)
  .sort((a, b) => b[1] - a[1])
  .map(([f, n]) => ({ file: rel(f), lines: n }));

function functionLengths(file, text) {
  const lines = text.split('\n');
  const startRe = /^\s{0,4}(?:export\s+)?(?:async\s+)?(?:function\s*\*?\s*([A-Za-z0-9_$]+)|(?:private|public|protected|static|readonly|\s)*\*?\s*([A-Za-z0-9_$]+)\s*\([^;]*\)\s*(?::[^{]+)?\{\s*$)/;
  const out = [];
  let cur = null;
  let depth = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!cur) {
      const m = line.match(startRe);
      const isControl = /^\s*(if|for|while|switch|catch|return)\b/.test(line);
      if (m && !isControl && !/^\s*(\/\/|\*)/.test(line)) {
        cur = { name: m[1] ?? m[2] ?? '?', start: i + 1 };
        depth = 0;
      }
    }
    if (cur) {
      for (const ch of line) {
        if (ch === '{') depth++;
        else if (ch === '}') depth--;
      }
      if (depth <= 0 && line.includes('}') && i >= cur.start - 1) {
        out.push({ file: rel(file), name: cur.name, start: cur.start, lines: i + 1 - cur.start });
        cur = null;
      }
    }
  }
  return out;
}

const allFunctions = [];
for (const [f, t] of sources) allFunctions.push(...functionLengths(f, t));
const longFunctions = allFunctions
  .filter((fn) => fn.lines >= LONG_FUNCTION_LINES)
  .sort((a, b) => b.lines - a.lines);

// ── clone ratio ────────────────────────────────────────────────────────────
function normalise(line) {
  let s = line.trim();
  if (!s || s.startsWith('//') || s.startsWith('*') || s.startsWith('/*')) return null;
  s = s.replace(/\/\/.*$/, '');
  s = s.replace(/'[^']*'/g, "''").replace(/`[^`]*`/g, '``').replace(/"[^"]*"/g, '""');
  s = s.replace(/\s+/g, ' ');
  return s.length < 8 ? null : s;
}

const normalised = new Map();
for (const [f, t] of sources) {
  normalised.set(f, t.split('\n').map((l, i) => ({ n: normalise(l), i: i + 1 })).filter((x) => x.n));
}

const windows = new Map();
for (const [f, lines] of normalised) {
  for (let i = 0; i + CLONE_WINDOW_LINES <= lines.length; i++) {
    const key = lines.slice(i, i + CLONE_WINDOW_LINES).map((x) => x.n).join('\n');
    if (!windows.has(key)) windows.set(key, []);
    windows.get(key).push({ file: f, start: lines[i].i, end: lines[i + CLONE_WINDOW_LINES - 1].i });
  }
}

const cloneCovered = new Set();
let cloneGroups = 0;
for (const locs of windows.values()) {
  if (new Set(locs.map((l) => l.file)).size < 2) continue;
  cloneGroups++;
  for (const l of locs) for (let i = l.start; i <= l.end; i++) cloneCovered.add(`${l.file}:${i}`);
}
let normalisedTotal = 0;
for (const lines of normalised.values()) normalisedTotal += lines.length;

// ── layering ───────────────────────────────────────────────────────────────
const isForbidden = (edge) => {
  const [from, to] = edge.split(' -> ');
  return FORBIDDEN_DEPENDENCIES.some((rule) => rule.from.includes(from) && rule.to.includes(to));
};

const violations = [...moduleEdges.entries()]
  .filter(([edge]) => isForbidden(edge))
  .sort((a, b) => b[1] - a[1])
  .map(([edge, count]) => ({ edge, count }));

const metrics = {
  generatedAt: new Date().toISOString(),
  sourceFiles: files.length,
  sourceLines: [...lineCounts.values()].reduce((a, b) => a + b, 0),
  cycles: { count: cycles.size, list: [...cycles].sort() },
  layeringViolations: violations,
  fanInTop: [...fanIn.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 15)
    .map(([f, n]) => ({ file: rel(f), importers: n })),
  largeFiles: { count: largeFiles.length, top: largeFiles.slice(0, 12) },
  longFunctions: { count: longFunctions.length, top: longFunctions.slice(0, 12) },
  clone: {
    windowLines: CLONE_WINDOW_LINES,
    groups: cloneGroups,
    coveredLines: cloneCovered.size,
    totalNormalisedLines: normalisedTotal,
    ratioPct: Number(((cloneCovered.size / normalisedTotal) * 100).toFixed(1)),
  },
};

const args = new Set(process.argv.slice(2));

if (args.has('--update-baseline')) {
  fs.mkdirSync(path.dirname(BASELINE_PATH), { recursive: true });
  fs.writeFileSync(BASELINE_PATH, JSON.stringify(metrics, null, 2) + '\n', 'utf8');
  console.log(`baseline written: ${path.relative(ROOT, BASELINE_PATH)}`);
  process.exit(0);
}

if (args.has('--json')) {
  console.log(JSON.stringify(metrics, null, 2));
  process.exit(0);
}

if (args.has('--check')) {
  if (!fs.existsSync(BASELINE_PATH)) {
    console.error('no baseline found; run with --update-baseline first');
    process.exit(2);
  }
  const baseline = JSON.parse(fs.readFileSync(BASELINE_PATH, 'utf8'));
  const regressions = [];
  const higher = (label, now, before) => {
    if (now > before) regressions.push(`${label}: ${before} -> ${now}`);
  };
  higher('cycles', metrics.cycles.count, baseline.cycles.count);
  higher('layering violations', metrics.layeringViolations.length, baseline.layeringViolations.length);
  higher('large files', metrics.largeFiles.count, baseline.largeFiles.count);
  higher('long functions', metrics.longFunctions.count, baseline.longFunctions.count);
  higher('clone ratio %', metrics.clone.ratioPct, baseline.clone.ratioPct);
  if (regressions.length > 0) {
    console.error('refactor metrics regressed:\n  ' + regressions.join('\n  '));
    process.exit(1);
  }
  const stale = baseline.layeringViolations
    .map((v) => v.edge)
    .filter((edge) => !metrics.layeringViolations.some((v) => v.edge === edge));
  if (stale.length > 0) {
    console.log(`baseline can be tightened (no longer present): ${stale.join(', ')}`);
    console.log('run `npm run refactor:metrics -- --update-baseline` after confirming.');
  }
  console.log('refactor metrics within baseline');
  process.exit(0);
}

const line = (s = '') => console.log(s);
line('KC-CLI structural metrics');
line('='.repeat(60));
line(`source files        ${metrics.sourceFiles}`);
line(`source lines        ${metrics.sourceLines}`);
line(`cycles              ${metrics.cycles.count}`);
line(`layering violations ${metrics.layeringViolations.length}`);
for (const v of metrics.layeringViolations) line(`  - ${v.edge} (${v.count})`);
line(`large files (${LARGE_FILE_LINES}+)   ${metrics.largeFiles.count}`);
for (const f of metrics.largeFiles.top.slice(0, 5)) line(`  - ${f.lines}\t${f.file}`);
line(`long functions (${LONG_FUNCTION_LINES}+) ${metrics.longFunctions.count}`);
for (const fn of metrics.longFunctions.top.slice(0, 5)) line(`  - ${fn.lines}\t${fn.file}:${fn.start} ${fn.name}`);
line(`clone ratio         ${metrics.clone.ratioPct}% (${metrics.clone.coveredLines}/${metrics.clone.totalNormalisedLines} lines, ${metrics.clone.groups} windows)`);
line();
line('top fan-in');
for (const f of metrics.fanInTop.slice(0, 8)) line(`  ${String(f.importers).padStart(3)}  ${f.file}`);
