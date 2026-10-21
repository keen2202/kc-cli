// Cross-platform launcher for the long-session benchmark with forced GC.
//
// `NODE_OPTIONS=--expose-gc` is inherited by the tsx child process (passing
// `--expose-gc` to the tsx CLI itself does not reach the evaluated script), so
// this wrapper sets it only for the benchmark child and keeps the default
// `npm run bench:long` behavior unchanged.

import { spawnSync } from 'node:child_process';
import path from 'node:path';

const repoRoot = path.resolve(import.meta.dirname, '../..');
const tsxCli = path.join(repoRoot, 'node_modules', 'tsx', 'dist', 'cli.mjs');
const script = path.join(repoRoot, 'scripts', 'bench', 'long-session.ts');

const nodeOptions = [process.env.NODE_OPTIONS ?? '', '--expose-gc']
  .filter(Boolean)
  .join(' ')
  .trim();

const result = spawnSync(process.execPath, [tsxCli, script], {
  cwd: repoRoot,
  stdio: 'inherit',
  env: { ...process.env, NODE_OPTIONS: nodeOptions },
});

process.exit(result.status ?? 1);
