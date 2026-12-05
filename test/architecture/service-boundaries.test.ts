import { ESLint } from 'eslint';
import { describe, expect, it } from 'vitest';

const eslint = new ESLint();

const serviceModules = [
  ['budget', 'budget-leases.js'],
  ['infra', 'logger.js'],
  ['observability', 'operation-audit-log.js'],
  ['sandbox', 'protocol.js'],
  ['session', 'replSession.js'],
] as const;

describe('service package boundaries', () => {
  describe.each(serviceModules)('%s', (name, privateModule) => {
    const sibling = name === 'infra' ? 'budget' : 'infra';

    it.each([
      ['src/executors/example.ts', `../services/${name}/`],
      ['src/services/example.ts', `./${name}/`],
      [`src/services/${sibling}/example.ts`, `../${name}/`],
      ['src/tools/example.ts', `../services/${name}/`],
    ])('blocks private re-exports and allows the entry point from %s', async (filePath, prefix) => {
      const [restricted, allowed] = await Promise.all([
        eslint.lintText(`export type { Example } from '${prefix}${privateModule}';`, { filePath }),
        eslint.lintText(`import '${prefix}index.js';`, { filePath }),
      ]);

      expect(restricted[0].messages).toContainEqual(expect.objectContaining({
        ruleId: 'no-restricted-imports',
        severity: 2,
      }));
      expect(allowed[0].messages).toEqual([]);
    });

    it('allows references within the package', async () => {
      const filePath = `src/services/${name}/example.ts`;
      const [result] = await eslint.lintText(`import './${privateModule}';`, { filePath });
      expect(result.messages).toEqual([]);
    });
  });

  it.each(['../ui/theme.js', '../query/QueryEngine.js'])('still blocks tools from importing %s', async specifier => {
    const [result] = await eslint.lintText(`import '${specifier}';`, { filePath: 'src/tools/example.ts' });
    expect(result.errorCount).toBe(1);
    expect(result.messages[0].ruleId).toBe('no-restricted-imports');
  });
});
