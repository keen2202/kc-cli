import { afterEach, beforeEach, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const script = path.resolve('scripts/coverage-ratchet.mjs');
let dir: string;

beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kc-coverage-')); });
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

function run(summary: Record<string, unknown>, ...args: string[]) {
  fs.writeFileSync(path.join(dir, 'summary.json'), JSON.stringify(summary));
  return spawnSync(process.execPath, [script, 'summary.json', 'baseline.json', ...args], {
    cwd: dir, encoding: 'utf8',
  });
}

function writeBaseline(file: string, modules: Record<string, number>): string {
  const content = JSON.stringify({ modules });
  fs.writeFileSync(path.join(dir, file), content);
  return content;
}

it('aggregates absolute and relative paths with either separator', () => {
  const lines = { lines: { covered: 2, total: 3 } };
  const summary = {
    [path.join(dir, 'src/tools/A/index.ts').replaceAll('/', '\\')]: lines,
    [path.join(dir, 'src/tools/B/index.ts').replaceAll('\\', '/')]: lines,
    'src/execution/kernel.ts': lines,
  };
  expect(run(summary).status).toBe(0);
  const baselinePath = path.join(dir, 'baseline.json');
  const baseline = fs.readFileSync(baselinePath, 'utf8');
  expect(JSON.parse(baseline).modules).toEqual({ tools: 66.67, execution: 66.67 });
  expect(run(summary).status).toBe(0);
  expect(run({ ...summary, 'src/tools/C/index.ts': { lines: { covered: 0, total: 3 } } }).status).toBe(1);
  expect(fs.readFileSync(baselinePath, 'utf8')).toBe(baseline);
});

it('rejects a summary without measurable source modules', () => {
  const result = run({ total: { lines: { covered: 5, total: 10 } } });
  expect(result.status).toBe(1);
  expect(result.stderr).toContain('no src modules');
  expect(fs.existsSync(path.join(dir, 'baseline.json'))).toBe(false);
});

it.each<{ label: string; modules: Record<string, number>; diagnostic: string }>([
  { label: 'lowered', modules: { ui: 81.85 }, diagnostic: 'ui: 81.86% -> 81.85%' },
  { label: 'deleted', modules: {}, diagnostic: 'ui: missing or invalid module baseline' },
])('rejects a $label PR floor before any automatic ratchet', ({ modules, diagnostic }) => {
  writeBaseline('target.json', { ui: 81.86 });
  const candidate = writeBaseline('baseline.json', modules);
  const result = run({ 'src/ui/view.ts': { lines: { covered: 90, total: 100 } } }, '--base-baseline=target.json');

  expect(result.status).toBe(1);
  expect(result.stderr).toContain(diagnostic);
  expect(fs.readFileSync(path.join(dir, 'baseline.json'), 'utf8')).toBe(candidate);
});

it('rejects a coverage report that omits a live module tracked on the target branch', () => {
  fs.mkdirSync(path.join(dir, 'src', 'ui'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'src', 'ui', 'view.ts'), 'export const view = true;\n');
  writeBaseline('target.json', { ui: 81.86, tools: 81.06 });
  writeBaseline('baseline.json', { ui: 81.86, tools: 81.06 });
  const result = run({ 'src/tools/run.ts': { lines: { covered: 90, total: 100 } } }, '--base-baseline=target.json');

  expect(result.status).toBe(1);
  expect(result.stderr).toContain('ui: missing from the coverage summary');
});

it('accepts raised floors and a retired module, then checks the new floor against measurement', () => {
  writeBaseline('target.json', { ui: 81.86, agp: 23.74 });
  const candidate = writeBaseline('baseline.json', { ui: 82 });
  const passes = run({ 'src/ui/view.ts': { lines: { covered: 82, total: 100 } } }, '--base-baseline=target.json');
  expect(passes.status).toBe(0);

  const fails = run({ 'src/ui/view.ts': { lines: { covered: 8199, total: 10000 } } }, '--base-baseline=target.json');
  expect(fails.status).toBe(1);
  expect(fails.stderr).toContain('ui: 81.99% < baseline 82.00%');
  expect(fs.readFileSync(path.join(dir, 'baseline.json'), 'utf8')).toBe(candidate);
});
