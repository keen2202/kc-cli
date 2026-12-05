#!/usr/bin/env node
// Structural refactor metrics for src/.
//
// Purpose: give every refactor phase a measurable, reproducible yardstick so
// "did this get better?" is an assertion instead of an opinion.
//
//   node scripts/refactor-metrics.mjs                 # print report
//   node scripts/refactor-metrics.mjs --json          # machine readable
//   node scripts/refactor-metrics.mjs --check         # compare to baseline, exit 1 on regression
//   node scripts/refactor-metrics.mjs --check --base-baseline=<path> # also check the baseline change
//   node scripts/refactor-metrics.mjs --update-baseline
//   node scripts/refactor-metrics.mjs --update-baseline --knip-report=<json> # record a Knip JSON report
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
const { files, sources, rel, moduleEdges, cycles, fanIn, edges } = graph;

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
  fanOutTop: [...edges.entries()]
    .map(([file, dependencies]) => ({ file: rel(file), dependencies: dependencies.size }))
    .filter((entry) => entry.dependencies > 0)
    .sort((a, b) => b.dependencies - a.dependencies || a.file.localeCompare(b.file))
    .slice(0, 15),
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
const knipOption = [...args].find((arg) => arg.startsWith('--knip-report='));
if (knipOption !== undefined) {
  const reportPath = knipOption.slice('--knip-report='.length);
  const { issues } = JSON.parse(fs.readFileSync(reportPath, 'utf8'));
  if (!Array.isArray(issues)) throw new Error(`Invalid Knip JSON report: ${reportPath}`);
  const count = (category) => issues.reduce((total, entry) => total + (entry[category]?.length ?? 0), 0);
  metrics.knip = {
    unusedFiles: count('files'),
    unusedValueExports: count('exports'),
    unresolvedImports: count('unresolved'),
  };
}

function checkWithinBaseline(snapshot, baseline, message) {
  const regressions = [];
  const higher = (label, now, before) => {
    if (!Number.isFinite(now) || !Number.isFinite(before)) {
      regressions.push(`${label}: missing or invalid metric`);
    } else if (now > before) {
      regressions.push(`${label}: ${before} -> ${now}`);
    }
  };
  higher('cycles', snapshot.cycles.count, baseline.cycles.count);
  higher('layering violations', snapshot.layeringViolations.length, baseline.layeringViolations.length);
  const baselineEdgeCounts = new Map(baseline.layeringViolations.map(({ edge, count }) => [edge, count]));
  for (const { edge, count } of snapshot.layeringViolations) {
    higher(`layering ${edge}`, count, baselineEdgeCounts.get(edge) ?? 0);
  }
  higher('large files', snapshot.largeFiles.count, baseline.largeFiles.count);
  higher('long functions', snapshot.longFunctions.count, baseline.longFunctions.count);
  higher('clone ratio %', snapshot.clone.ratioPct, baseline.clone.ratioPct);
  if (regressions.length > 0) {
    fs.writeSync(process.stderr.fd, `${message}:\n  ${regressions.join('\n  ')}\n`);
    process.exit(1);
  }
}

if (args.has('--update-baseline')) {
  if (fs.existsSync(BASELINE_PATH)) {
    const baseline = JSON.parse(fs.readFileSync(BASELINE_PATH, 'utf8'));
    checkWithinBaseline(metrics, baseline, 'refactor baseline cannot be relaxed');
    if (metrics.knip === undefined && baseline.knip !== undefined) metrics.knip = baseline.knip;
  }
  fs.mkdirSync(path.dirname(BASELINE_PATH), { recursive: true });
  fs.writeFileSync(BASELINE_PATH, JSON.stringify(metrics, null, 2) + '\n', 'utf8');
  console.log(`baseline written: ${path.relative(ROOT, BASELINE_PATH)}`);
  process.exit(0);
}

if (args.has('--json')) {
  fs.writeSync(process.stdout.fd, JSON.stringify(metrics, null, 2) + '\n');
  process.exit(0);
}

if (args.has('--check')) {
  if (!fs.existsSync(BASELINE_PATH)) {
    console.error('no baseline found; run with --update-baseline first');
    process.exit(2);
  }
  const baseline = JSON.parse(fs.readFileSync(BASELINE_PATH, 'utf8'));
  const baseOption = [...args].find(arg => arg.startsWith('--base-baseline='));
  if (baseOption !== undefined) {
    const basePath = baseOption.slice('--base-baseline='.length);
    const baseBaseline = JSON.parse(fs.readFileSync(basePath, 'utf8'));
    checkWithinBaseline(baseline, baseBaseline, 'refactor baseline cannot be relaxed');
  }
  checkWithinBaseline(metrics, baseline, 'refactor metrics regressed');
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
line();
line('top fan-out');
for (const f of metrics.fanOutTop.slice(0, 8)) line(`  ${String(f.dependencies).padStart(3)}  ${f.file}`);
