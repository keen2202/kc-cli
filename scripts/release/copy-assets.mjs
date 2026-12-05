#!/usr/bin/env node
// JT-18: copy the non-TypeScript assets the emitted runtime needs.
//
// The source tree contains exactly one runtime asset today:
//   src/services/sandbox/seccomp-profile.json → dist/services/sandbox/seccomp-profile.json
// `sandbox-profiles.ts` resolves it via `new URL('./seccomp-profile.json',
// import.meta.url)`, so it must sit next to the compiled module.
//
// Keep this list explicit; do not switch to a recursive copy of src (that
// would publish sources, tests and editor files into the package).

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

/** @type {Array<{ from: string; to: string }>} */
const ASSETS = [
  {
    from: 'src/services/sandbox/seccomp-profile.json',
    to: 'dist/services/sandbox/seccomp-profile.json',
  },
];

let copied = 0;
for (const asset of ASSETS) {
  const from = path.join(repoRoot, asset.from);
  const to = path.join(repoRoot, asset.to);
  if (!fs.existsSync(from)) {
    console.error(`copy-assets: missing ${asset.from}`);
    process.exitCode = 1;
    continue;
  }
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.copyFileSync(from, to);
  copied++;
  console.log(`copied ${asset.from} -> ${asset.to}`);
}

if (process.exitCode !== 1) {
  console.log(`copy-assets: ${copied} asset(s) copied`);
}
