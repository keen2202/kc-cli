import { afterEach, beforeEach, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const script = path.resolve('scripts/coverage-ratchet.mjs');
let dir: string;

beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kc-coverage-')); });
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

function run(summary: Record<string, unknown>) {
  fs.writeFileSync(path.join(dir, 'summary.json'), JSON.stringify(summary));
  return spawnSync(process.execPath, [script, 'summary.json', 'baseline.json'], {
    cwd: dir, encoding: 'utf8',
  });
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
