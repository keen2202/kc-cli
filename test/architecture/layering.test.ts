import { describe, expect, it } from 'vitest';
import { fileURLToPath } from 'node:url';
import { buildDepGraph, FORBIDDEN_DEPENDENCIES } from '../../scripts/lib/dep-graph.mjs';

describe('architecture: dependency direction', () => {
  const srcDir = fileURLToPath(new URL('../../src/', import.meta.url));
  const { moduleEdges } = buildDepGraph(srcDir) as { moduleEdges: Map<string, number> };

  it('keeps capability layers independent of query, orchestrator and UI', () => {
    const forbidden = [...moduleEdges.keys()].filter(edge => {
      const [from, to] = edge.split(' -> ');
      return FORBIDDEN_DEPENDENCIES.some(
        (rule: { from: string[]; to: string[] }) => rule.from.includes(from) && rule.to.includes(to),
      );
    });
    expect(forbidden, 'Move the shared contract to the layer that owns it').toEqual([]);
  });

  it('keeps src/core free of any upward dependency', () => {
    const coreEdges = [...moduleEdges.keys()].filter(edge => edge.startsWith('core -> '));
    expect(coreEdges, 'src/core must not depend on any other src module').toEqual([]);
  });
});
