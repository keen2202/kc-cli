#!/usr/bin/env node
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { copyFile, cp, mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { constants, tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const root = path.resolve(import.meta.dirname, '../..');
const compare = process.env.KC_UI_PROJECTION_COMPARE === '1';
const tsx = import.meta.resolve('tsx');
const legacyRef = '8df64d1fb0c88429b96e8521405589e60ec0ba64';
const hookPath = 'src/ui/hooks/useStreamingEvents.ts';
const reportPath = 'scripts/ui/projection-report.jsonl';

async function prepareComparison(checkout) {
  const { stdout: legacy } = await promisify(execFile)('git', ['show', `${legacyRef}:${hookPath}`], { cwd: root });
  await cp(path.join(root, 'src'), path.join(checkout, 'src'), { recursive: true });
  await Promise.all([
    copyFile(path.join(root, 'package.json'), path.join(checkout, 'package.json')),
    copyFile(path.join(root, 'tsconfig.json'), path.join(checkout, 'tsconfig.json')),
    symlink(path.join(root, 'node_modules'), path.join(checkout, 'node_modules'), 'junction'),
    mkdir(path.join(checkout, 'scripts/ui'), { recursive: true }),
  ]);
  await copyFile(path.join(import.meta.dirname, 'compare-projections.ts'), path.join(checkout, 'scripts/ui/compare-projections.ts'));
  const hook = path.join(checkout, hookPath);
  const hooks = path.dirname(hook);
  await rename(hook, path.join(hooks, 'useCurrentStreamingEvents.ts'));
  await writeFile(path.join(hooks, 'useLegacyStreamingEvents.ts'), legacy);
  await writeFile(hook, `import { appendFileSync } from 'node:fs';
import { createProjectionComparison } from '../../../scripts/ui/compare-projections.js';
import { useStreamingEvents as useCurrent } from './useCurrentStreamingEvents.js';
import { useStreamingEvents as useLegacy } from './useLegacyStreamingEvents.js';
export type { StreamingState, StreamActivity } from '../view-protocol.js';
const report = new URL('../../../${reportPath}', import.meta.url);
export const useStreamingEvents = createProjectionComparison(useCurrent, useLegacy, (checkpoint) => {
  appendFileSync(report, JSON.stringify(checkpoint) + '\\n');
});
`);
}

async function run(checkout) {
  const entry = path.join(checkout, 'src/main.ts');
  const child = spawn(process.execPath, ['--import', tsx, entry, ...process.argv.slice(2)], {
    env: { ...process.env, TSX_TSCONFIG_PATH: path.join(checkout, 'tsconfig.json') },
    stdio: 'inherit',
  });
  const interrupt = () => child.kill('SIGINT');
  const terminate = () => child.kill('SIGTERM');
  process.once('SIGINT', interrupt);
  process.once('SIGTERM', terminate);
  try {
    const [code, signal] = await once(child, 'exit');
    return code ?? 128 + (constants.signals[signal] ?? 1);
  } finally {
    process.off('SIGINT', interrupt);
    process.off('SIGTERM', terminate);
  }
}

async function summarize(checkout) {
  const report = await readFile(path.join(checkout, reportPath), 'utf8').catch((error) => {
    if (error.code === 'ENOENT') return '';
    throw error;
  });
  const records = report.trim().split('\n').filter(Boolean).map((line) => JSON.parse(line));
  const checks = records.filter((record) => 'events' in record);
  const events = checks.reduce((count, check) => count + check.events, 0);
  const unsettled = records.reduce((count, record) => count + (record.unsettledEvents ?? 0), 0);
  const settled = checks.filter((check) => check.settled);
  const corrections = settled.filter((check) => check.expectedCorrection).length;
  const different = settled.filter((check) => check.fields.length);
  const pendingDifferences = checks.filter((check) => !check.settled && check.fields.length);
  const fields = (entries) => [...new Set(entries.flatMap((check) => check.fields))].join(', ');
  const pendingNote = pendingDifferences.length ? ` (${fields(pendingDifferences)})` : '';
  const differentNote = different.length ? ` (${fields(different)})` : '';
  console.error(`[projection comparison] ${checks.length} checkpoints, ${events} events, ${corrections} with the expected tool-status correction, ${different.length} with unexpected differences${differentNote}, ${unsettled} unsettled events, ${pendingDifferences.length} with differences while a frame was pending${pendingNote}`);
  return events > 0 && different.length === 0 && unsettled === 0;
}

const checkout = compare ? await mkdtemp(path.join(tmpdir(), 'kc-projection-comparison-')) : root;
try {
  if (compare) await prepareComparison(checkout);
  const status = await run(checkout);
  const passed = !compare || await summarize(checkout);
  process.exitCode = status || (passed ? 0 : 1);
} catch (error) {
  console.error(`[projection comparison] ${error.message}`);
  process.exitCode = 1;
} finally {
  if (compare) await rm(checkout, { recursive: true, force: true });
}
