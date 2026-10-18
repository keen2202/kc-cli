#!/usr/bin/env node
// JT-18: remove the previous `dist/` before a release build.
//
// `tsc` never deletes outputs for sources that were renamed or excluded, so a
// stale `dist/*.test.js` (or any removed module) would otherwise be published
// by `npm pack`. Scope is fixed to `<repo>/dist`; nothing else is touched.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const distDir = path.join(repoRoot, 'dist');

// Guard: never remove a path outside this checkout.
if (path.dirname(distDir) !== repoRoot || path.basename(distDir) !== 'dist') {
  console.error(`clean-dist: refusing to remove unexpected path ${distDir}`);
  process.exit(1);
}

fs.rmSync(distDir, { recursive: true, force: true });
console.log(`cleaned ${path.relative(repoRoot, distDir)}`);
