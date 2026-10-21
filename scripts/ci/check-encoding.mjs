#!/usr/bin/env node
// Encoding hygiene gate (JT-24 release hardening).
//
// A UTF-8 BOM at the start of package.json broke `JSON.parse` in the packaged
// release smoke, and a BOM before a shebang makes `node --check` / exec fail.
// This gate keeps source, config and scripts BOM-free without relying on the
// editor that wrote them.

import fs from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2);
const rootFlagIndex = args.indexOf('--root');
const repoRoot = rootFlagIndex >= 0 && typeof args[rootFlagIndex + 1] === 'string'
  ? path.resolve(args[rootFlagIndex + 1])
  : path.resolve(import.meta.dirname, '../..');
const IGNORED_DIRS = new Set(['.git', 'node_modules', 'dist', 'coverage', '.workbuddy', 'tmp']);
const TEXT_EXTENSIONS = new Set([
  '.ts', '.tsx', '.js', '.mjs', '.cjs', '.json', '.md', '.yml', '.yaml',
  '.sh', '.ps1', '.txt', '.env', '.example',
]);

function isTextFile(filePath) {
  const base = path.basename(filePath);
  if (base === 'LICENSE') return true;
  if (base === '.env.example') return true;
  return TEXT_EXTENSIONS.has(path.extname(filePath).toLowerCase());
}

function walk(dir, out) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (IGNORED_DIRS.has(entry.name)) continue;
      walk(path.join(dir, entry.name), out);
    } else if (entry.isFile() && isTextFile(entry.name)) {
      out.push(path.join(dir, entry.name));
    }
  }
}

const files = [];
walk(repoRoot, files);

const problems = [];
for (const file of files) {
  const fd = fs.openSync(file, 'r');
  try {
    const head = Buffer.alloc(4);
    fs.readSync(fd, head, 0, Math.min(4, fs.statSync(file).size), 0);
    if (head[0] === 0xef && head[1] === 0xbb && head[2] === 0xbf) {
      problems.push(`${path.relative(repoRoot, file)}: UTF-8 BOM`);
    } else if (head[0] === 0xff && head[1] === 0xfe) {
      problems.push(`${path.relative(repoRoot, file)}: UTF-16LE BOM`);
    } else if (head[0] === 0xfe && head[1] === 0xff) {
      problems.push(`${path.relative(repoRoot, file)}: UTF-16BE BOM`);
    }
  } finally {
    fs.closeSync(fd);
  }
}

if (problems.length > 0) {
  for (const problem of problems) console.error(`  - ${problem}`);
  console.error(`[check-encoding] FAIL: ${problems.length} file(s) with a byte-order mark`);
  process.exit(1);
}

console.log(`[check-encoding] OK: ${files.length} text files checked, no byte-order marks`);
