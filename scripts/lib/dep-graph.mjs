// Shared dependency-graph primitives for src/.
//
// Used by scripts/refactor-metrics.mjs (structural report) and
// test/architecture/layering.test.ts (dependency rules). Keeping one
// definition of "an import edge" means the report and the gate can never
// disagree about what they are measuring.

import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';

export function walkSources(srcDir, out = []) {
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    const p = path.join(srcDir, entry.name);
    if (entry.isDirectory()) walkSources(p, out);
    else if (/\.(ts|tsx)$/.test(entry.name) && !/\.test\.(ts|tsx)$/.test(entry.name)) out.push(p);
  }
  return out;
}

function resolveSpecifier(fromFile, spec) {
  if (!spec.startsWith('.')) return null;
  const base = path.resolve(path.dirname(fromFile), spec.replace(/\.js$/, ''));
  const candidates = [
    base + '.ts',
    base + '.tsx',
    path.join(base, 'index.ts'),
    path.join(base, 'index.tsx'),
  ];
  for (const c of candidates) if (fs.existsSync(c)) return c;
  return null;
}

function importSpecifier(node) {
  if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) return node.moduleSpecifier;
  if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) {
    return node.moduleReference.expression;
  }
  if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) return node.argument.literal;
  if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) return node.arguments[0];
}

export function buildDepGraph(srcDir) {
  const files = walkSources(srcDir);
  const sources = new Map();
  for (const f of files) sources.set(f, fs.readFileSync(f, 'utf8'));

  const rel = (p) => path.relative(srcDir, p).split(path.sep).join('/');
  const topModule = (p) => {
    const parts = rel(p).split('/');
    return parts.length === 1 ? '(root)' : parts[0];
  };

  const edges = new Map();
  for (const [file, text] of sources) {
    const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest);
    const deps = new Set();
    const visit = (node) => {
      const specifier = importSpecifier(node);
      if (specifier && ts.isStringLiteralLike(specifier)) {
        const target = resolveSpecifier(file, specifier.text);
        if (target && sources.has(target)) deps.add(target);
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
    edges.set(file, deps);
  }

  const cycles = new Set();
  const colour = new Map();
  const dfs = (u, stack) => {
    colour.set(u, 1);
    stack.push(u);
    for (const v of edges.get(u) ?? []) {
      const c = colour.get(v) ?? 0;
      if (c === 1) {
        const loop = stack.slice(stack.indexOf(v)).map(rel);
        const min = loop.reduce((a, b) => (a < b ? a : b), loop[0]);
        const i = loop.indexOf(min);
        cycles.add([...loop.slice(i), ...loop.slice(0, i)].join(' -> '));
      } else if (c === 0) dfs(v, stack);
    }
    stack.pop();
    colour.set(u, 2);
  };
  for (const f of edges.keys()) if (!colour.get(f)) dfs(f, []);

  const fanIn = new Map();
  for (const deps of edges.values()) for (const d of deps) fanIn.set(d, (fanIn.get(d) ?? 0) + 1);

  const moduleEdges = new Map();
  for (const [file, deps] of edges) {
    for (const d of deps) {
      const a = topModule(file);
      const b = topModule(d);
      if (a === b) continue;
      const key = `${a} -> ${b}`;
      moduleEdges.set(key, (moduleEdges.get(key) ?? 0) + 1);
    }
  }

  return { srcDir, files, sources, edges, rel, topModule, cycles, fanIn, moduleEdges };
}

// Lower layers must never import feature/UI layers.
export const FORBIDDEN_DEPENDENCIES = [
  { from: ['api', 'services', 'state', 'utils', 'core'], to: ['query', 'orchestrator', 'ui'] },
];
