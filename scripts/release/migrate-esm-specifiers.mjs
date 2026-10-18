#!/usr/bin/env node
// JT-18 migration: make local ESM specifiers explicit.
//
// TypeScript can emit valid Node ESM only when every relative import/export
// points at a real file name (`.js` / `/index.js`). The project was authored
// with bundler resolution, so ~900 specifiers omit the extension. This script
// uses the TypeScript parser (never a regex over source text) to rewrite only
// module specifiers, then verifies the result resolves to a source file.
//
// Usage:
//   node scripts/release/migrate-esm-specifiers.mjs          # rewrite
//   node scripts/release/migrate-esm-specifiers.mjs --check  # report only
//
// It intentionally leaves package specifiers, asset imports and query-suffixed
// imports untouched; those need separate handling.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const srcRoot = path.join(repoRoot, 'src');
const checkOnly = process.argv.includes('--check');

function listSourceFiles(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listSourceFiles(full));
    else if (entry.isFile() && (entry.name.endsWith('.ts') || entry.name.endsWith('.tsx'))) out.push(full);
  }
  return out;
}

function sourceExists(base) {
  return ['.ts', '.tsx', '.d.ts'].some((ext) => fs.existsSync(base + ext));
}

function directoryIndexExists(base) {
  return ['.ts', '.tsx'].some((ext) => fs.existsSync(path.join(base, 'index' + ext)));
}

/**
 * Classify one module specifier.
 * @returns {{kind:'external'|'asset'|'ok'|'rewrite'|'unresolved', spec?:string, detail?:string}}
 */
function classify(fromFile, spec) {
  if (!spec.startsWith('./') && !spec.startsWith('../')) return { kind: 'external' };
  if (spec.includes('?')) return { kind: 'asset', detail: 'query suffix' };

  const absolute = path.resolve(path.dirname(fromFile), spec);
  const ext = path.extname(spec);

  if (ext === '.js') {
    const base = absolute.slice(0, -'.js'.length);
    return sourceExists(base) || directoryIndexExists(base)
      ? { kind: 'ok' }
      : { kind: 'unresolved', detail: 'existing .js specifier has no source target' };
  }
  // .json/.css/.node/etc. are assets, not module specifiers for this migration.
  if (ext.length > 0) return { kind: 'asset', detail: `asset ${ext}` };

  if (sourceExists(absolute)) return { kind: 'rewrite', spec: spec + '.js' };
  if (directoryIndexExists(absolute)) {
    return { kind: 'rewrite', spec: spec.replace(/\/+$/, '') + '/index.js' };
  }
  return { kind: 'unresolved', detail: 'no .ts/.tsx target (file or index)' };
}

function scriptKindFor(file) {
  return file.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
}

function rewriteFile(file) {
  const source = fs.readFileSync(file, 'utf8');
  const sourceFile = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, scriptKindFor(file));
  const edits = [];
  const problems = [];
  let rewritten = 0;

  const maybeRewrite = (literal) => {
    if (!literal || !ts.isStringLiteralLike(literal)) return;
    const result = classify(file, literal.text);
    if (result.kind === 'rewrite') {
      const quote = source[literal.getStart(sourceFile)];
      edits.push({
        start: literal.getStart(sourceFile),
        end: literal.getEnd(),
        text: quote + result.spec + quote,
      });
      rewritten++;
    } else if (result.kind === 'unresolved') {
      problems.push(`${path.relative(repoRoot, file)}: "${literal.text}" — ${result.detail}`);
    }
  };

  const visit = (node) => {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      maybeRewrite(node.moduleSpecifier);
    } else if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword &&
      node.arguments.length > 0
    ) {
      maybeRewrite(node.arguments[0]);
    } else if (ts.isImportTypeNode(node)) {
      if (ts.isLiteralTypeNode(node.argument)) maybeRewrite(node.argument.literal);
    } else if (ts.isExternalModuleReference(node)) {
      maybeRewrite(node.expression);
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);

  if (edits.length > 0 && !checkOnly) {
    edits.sort((a, b) => b.start - a.start);
    let output = source;
    for (const edit of edits) {
      output = output.slice(0, edit.start) + edit.text + output.slice(edit.end);
    }
    fs.writeFileSync(file, output, 'utf8');
  }

  return { rewritten, problems };
}

const files = listSourceFiles(srcRoot);
let totalRewrites = 0;
const allProblems = [];
for (const file of files) {
  const { rewritten, problems } = rewriteFile(file);
  totalRewrites += rewritten;
  allProblems.push(...problems);
}

if (checkOnly) {
  console.log(`checked ${files.length} source files; ${totalRewrites} specifier(s) would be rewritten`);
} else {
  console.log(`rewrote ${totalRewrites} specifier(s) across ${files.length} source files`);
}

if (allProblems.length > 0) {
  console.error(`\n${allProblems.length} unresolved local specifier(s):`);
  for (const problem of allProblems) console.error(`  - ${problem}`);
  process.exitCode = 1;
}
