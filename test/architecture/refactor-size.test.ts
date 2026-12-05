import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { walkSources } from '../../scripts/lib/dep-graph.mjs';

const srcDir = fileURLToPath(new URL('../../src/', import.meta.url));
const queryEnginePath = 'query/QueryEngine.ts';
const appRootPath = 'ui/components/AppRoot.tsx';
const sources = new Map((walkSources(srcDir) as string[]).map((absolutePath) => {
  const file = path.relative(srcDir, absolutePath).split(path.sep).join('/');
  const text = readFileSync(absolutePath, 'utf8');
  return [file, ts.createSourceFile(file, text, ts.ScriptTarget.Latest)];
}));

describe('architecture: refactor size limits', () => {
  it('bounds production files and the AppRoot entry point', () => {
    const oversized: string[] = [];
    expect(sources.has(appRootPath)).toBe(true);
    for (const [file, source] of sources) {
      const limit = file === appRootPath ? 300 : 900;
      const lines = source.getLineStarts().length;
      if (lines > limit) oversized.push(`${file}: ${lines} lines (limit ${limit})`);
    }
    expect(oversized).toEqual([]);
  });

  it('bounds function spans, including multiline signatures and callbacks', () => {
    const oversized: string[] = [];
    let foundSubmitMessage = false;
    for (const [file, source] of sources) {
      const moduleLimit = file.startsWith('bootstrap/') ? 150 : 250;
      const visit = (node: ts.Node): void => {
        if (ts.isFunctionLike(node) && 'body' in node && node.body) {
          const name = node.name?.getText(source);
          const isSubmitMessage = file === queryEnginePath && ts.isMethodDeclaration(node) && name === 'submitMessage';
          foundSubmitMessage ||= isSubmitMessage;
          const limit = isSubmitMessage ? 120 : moduleLimit;
          const start = source.getLineAndCharacterOfPosition(node.getStart(source)).line;
          const end = source.getLineAndCharacterOfPosition(node.end - 1).line;
          const lines = end - start + 1;
          if (lines > limit) oversized.push(`${file}:${start + 1} ${name ?? '(anonymous)'}: ${lines} lines (limit ${limit})`);
        }
        ts.forEachChild(node, visit);
      };
      visit(source);
    }
    expect(foundSubmitMessage, 'expected to measure QueryEngine.submitMessage').toBe(true);
    expect(oversized).toEqual([]);
  });

  it('bounds the QueryEngine facade imports and private fields', () => {
    const source = sources.get(queryEnginePath)!;
    const queryEngine = source.statements.find((statement): statement is ts.ClassDeclaration =>
      ts.isClassDeclaration(statement) && statement.name?.text === 'QueryEngine',
    );
    expect(queryEngine, 'expected to measure the QueryEngine facade').toBeDefined();
    expect(source.statements.filter(ts.isImportDeclaration).length, 'QueryEngine imports').toBeLessThanOrEqual(35);
    let privateFields = 0;
    for (const member of queryEngine!.members) {
      if (ts.isPropertyDeclaration(member) && (ts.isPrivateIdentifier(member.name) || hasPrivateModifier(member))) privateFields++;
      if (ts.isConstructorDeclaration(member)) privateFields += member.parameters.filter(hasPrivateModifier).length;
    }
    expect(privateFields, 'QueryEngine private fields').toBeLessThanOrEqual(40);
  });
});

function hasPrivateModifier(node: ts.PropertyDeclaration | ts.ParameterDeclaration): boolean {
  return node.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.PrivateKeyword) ?? false;
}
