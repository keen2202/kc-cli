import { execFile } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const exec = promisify(execFile);
const typescriptDir = path.dirname(createRequire(import.meta.url).resolve('typescript/package.json'));

describe('refactor metrics ratchet', () => {
  let checkout: string;
  let baselineFile: string;

  async function run(...args: string[]) {
    try {
      const output = await exec(process.execPath, [path.join(checkout, 'scripts/refactor-metrics.mjs'), ...args], { cwd: checkout });
      return { status: 0, ...output };
    } catch (error) {
      const result = error as { code?: number | string; stdout: string; stderr: string };
      if (typeof result.code !== 'number') throw error;
      return { status: result.code, stdout: result.stdout, stderr: result.stderr };
    }
  }

  beforeEach(async () => {
    checkout = mkdtempSync(path.join(tmpdir(), 'kc-refactor-ratchet-'));
    baselineFile = path.join(checkout, 'docs/specs/refactor-baseline.json');
    mkdirSync(path.join(checkout, 'scripts/lib'), { recursive: true });
    mkdirSync(path.join(checkout, 'src/query'), { recursive: true });
    mkdirSync(path.join(checkout, 'node_modules'));
    symlinkSync(typescriptDir, path.join(checkout, 'node_modules/typescript'), 'junction');
    copyFileSync(new URL('../../scripts/refactor-metrics.mjs', import.meta.url), path.join(checkout, 'scripts/refactor-metrics.mjs'));
    copyFileSync(new URL('../../scripts/lib/dep-graph.mjs', import.meta.url), path.join(checkout, 'scripts/lib/dep-graph.mjs'));
    writeFileSync(path.join(checkout, 'src/query/example.ts'), 'export const ready = true;\n');
    expect((await run('--update-baseline')).status).toBe(0);
  });

  afterEach(() => {
    rmSync(checkout, { recursive: true, force: true });
  });

  it('blocks a raised working baseline even when the source passes its checks', async () => {
    const baseFile = path.join(checkout, 'base-baseline.json');
    copyFileSync(baselineFile, baseFile);
    const checkBase = `--base-baseline=${baseFile}`;
    expect((await run('--check', checkBase)).status).toBe(0);

    const raised = JSON.parse(readFileSync(baselineFile, 'utf8'));
    raised.cycles.count = 1;
    writeFileSync(baselineFile, JSON.stringify(raised));
    expect((await run('--check')).status).toBe(0);
    const result = await run('--check', checkBase);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('cycles: 0 -> 1');
  });

  it('blocks a new forbidden side-effect dependency and preserves the existing baseline', async () => {
    const original = readFileSync(baselineFile, 'utf8');
    mkdirSync(path.join(checkout, 'src/utils'));
    writeFileSync(path.join(checkout, 'src/utils/example.ts'), "import '../query/example.js';\n");

    for (const option of ['--check', '--update-baseline']) {
      const result = await run(option);
      expect(result.status).toBe(1);
      expect(result.stderr).toContain('layering violations: 0 -> 1');
    }
    expect(readFileSync(baselineFile, 'utf8')).toBe(original);
  });

  it.each([
    ['a static import following a statement', "export const value = 1; import '../query/example.js';\n"],
    ['a dynamic import with a literal template', 'export const load = () => import(`../query/example.js`);\n'],
    ['an inline type import', "export type Ready = typeof import('../query/example.js').ready;\n"],
  ])('blocks %s across layers', async (_name, source) => {
    mkdirSync(path.join(checkout, 'src/utils'));
    writeFileSync(path.join(checkout, 'src/utils/example.ts'), source);

    const result = await run('--check');
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('layering violations: 0 -> 1');
  });

  it('ignores import examples in comments and strings', async () => {
    mkdirSync(path.join(checkout, 'src/utils'));
    writeFileSync(path.join(checkout, 'src/utils/example.ts'), [
      '// Example: import("../query/example.js")',
      'export const example = `',
      "import '../query/example.js';",
      '`;',
    ].join('\n'));

    const result = await run('--check');
    expect(result.status).toBe(0);
  });

  it('blocks growth in an existing forbidden dependency category', async () => {
    const baseline = JSON.parse(readFileSync(baselineFile, 'utf8'));
    baseline.layeringViolations = [{ edge: 'utils -> query', count: 1 }];
    writeFileSync(baselineFile, JSON.stringify(baseline));
    const baseFile = path.join(checkout, 'base-baseline.json');
    copyFileSync(baselineFile, baseFile);

    mkdirSync(path.join(checkout, 'src/utils'));
    writeFileSync(path.join(checkout, 'src/utils/first.ts'), "import '../query/example.js';\n");
    expect((await run('--check')).status).toBe(0);

    writeFileSync(path.join(checkout, 'src/utils/second.ts'), "import '../query/example.js';\n");
    for (const option of ['--check', '--update-baseline']) {
      const result = await run(option);
      expect(result.status).toBe(1);
      expect(result.stderr).toContain('layering utils -> query: 1 -> 2');
    }

    baseline.layeringViolations[0].count = 2;
    writeFileSync(baselineFile, JSON.stringify(baseline));
    const result = await run('--check', `--base-baseline=${baseFile}`);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('refactor baseline cannot be relaxed');
    expect(result.stderr).toContain('layering utils -> query: 1 -> 2');
  });

  it('reports distinct outgoing dependencies and preserves the recorded Knip observation', async () => {
    writeFileSync(path.join(checkout, 'src/query/reader.ts'), "import './example.js';\nexport { ready } from './example.js';\n");
    const knipFile = path.join(checkout, 'knip-report.json');
    writeFileSync(knipFile, JSON.stringify({
      issues: [
        { file: 'src/query/unused.ts', files: [{ name: 'src/query/unused.ts' }] },
        { file: 'src/query/example.ts', exports: [{ name: 'ready' }], unresolved: [{ name: './missing.js' }] },
      ],
    }));
    const observed = { unusedFiles: 1, unusedValueExports: 1, unresolvedImports: 1 };
    const report = await run('--json', `--knip-report=${knipFile}`);
    expect(report.status).toBe(0);
    expect(JSON.parse(report.stdout)).toMatchObject({
      fanInTop: [{ file: 'query/example.ts', importers: 1 }],
      fanOutTop: [{ file: 'query/reader.ts', dependencies: 1 }],
      knip: observed,
    });

    expect((await run('--update-baseline', `--knip-report=${knipFile}`)).status).toBe(0);
    expect((await run('--update-baseline')).status).toBe(0);
    expect(JSON.parse(readFileSync(baselineFile, 'utf8')).knip).toEqual(observed);
  });
});
