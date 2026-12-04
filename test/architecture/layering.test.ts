// Dependency-direction gate.
//
// The refactor spec (docs/specs/refactor-2026-12-spec.md, finding F1) is built on
// one claim: the capability layers (api / services / state / utils / core) must
// never depend on the feature layers (query / orchestrator / ui). That claim is
// only worth something if it fails CI when violated.
//
// Ratchet semantics — the baseline may only shrink:
//   * a forbidden edge that is not in the baseline fails (new coupling)
//   * an edge whose import count exceeds the baseline fails (growing coupling)
//   * an edge that disappeared does not fail, but is reported so the baseline
//     can be tightened in the same PR that removed it.

import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildDepGraph, FORBIDDEN_DEPENDENCIES } from '../../scripts/lib/dep-graph.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '../..');
const srcDir = path.join(repoRoot, 'src');
const baselinePath = path.join(here, 'layering-baseline.json');

interface BaselineEdge {
  edge: string;
  max: number;
}

function isForbidden(edge: string): boolean {
  const [from, to] = edge.split(' -> ');
  return FORBIDDEN_DEPENDENCIES.some(
    (rule: { from: string[]; to: string[] }) => rule.from.includes(from) && rule.to.includes(to),
  );
}

describe('architecture: dependency direction', () => {
  const graph = buildDepGraph(srcDir) as {
    moduleEdges: Map<string, number>;
    cycles: Set<string>;
  };
  const baseline = JSON.parse(fs.readFileSync(baselinePath, 'utf8')) as { edges: BaselineEdge[] };
  const baselineByEdge = new Map(baseline.edges.map((e) => [e.edge, e.max]));

  const current = [...graph.moduleEdges.entries()]
    .filter(([edge]) => isForbidden(edge))
    .sort((a, b) => a[0].localeCompare(b[0]));

  it('introduces no new lower-layer -> feature-layer dependency', () => {
    const added = current.filter(([edge]) => !baselineByEdge.has(edge));
    expect(
      added,
      added.length > 0
        ? `new forbidden dependency: ${added.map(([e, n]) => `${e} (${n})`).join(', ')}. ` +
          'Move the shared type/contract down to src/core instead of importing the feature layer.'
        : undefined,
    ).toEqual([]);
  });

  it('does not grow an existing forbidden dependency', () => {
    const grown = current
      .filter(([edge, count]) => baselineByEdge.has(edge) && count > (baselineByEdge.get(edge) ?? 0))
      .map(([edge, count]) => `${edge}: ${baselineByEdge.get(edge)} -> ${count}`);
    expect(
      grown,
      grown.length > 0 ? `dependency grew: ${grown.join(', ')}` : undefined,
    ).toEqual([]);
  });

  it('reports edges that can be removed from the baseline', () => {
    const currentEdges = new Set(current.map(([edge]) => edge));
    const stale = baseline.edges.map((e) => e.edge).filter((edge) => !currentEdges.has(edge));
    if (stale.length > 0) {
      // Not a failure: the ratchet only tightens on purpose, in the PR that
      // removes the coupling. This message is the reminder to do it.
      console.info(`[layering] baseline can be tightened: ${stale.join(', ')}`);
    }
    expect(true).toBe(true);
  });

  it('keeps src/core free of any upward dependency', () => {
    const coreFiles = [...graph.moduleEdges.keys()].filter((edge) => edge.startsWith('core -> '));
    expect(coreFiles, 'src/core must not depend on any other src module').toEqual([]);
  });
});
