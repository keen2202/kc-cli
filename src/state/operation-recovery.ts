import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { hashContent } from '../services/workspace-snapshot.js';
import type { OperationRecord } from './protocol.js';

/** What recovery can prove about one operation. */
export type OperationRecoveryDecision =
  | 'applied'
  | 'not_executed'
  | 'conflict'
  | 'recorded'
  | 'unknown';

/** Reconciliation result for a single recorded operation. */
export interface OperationRecovery {
  operationId: string;
  toolName: string;
  kind: OperationRecord['kind'];
  decision: OperationRecoveryDecision;
  /** Paths whose current hash matched the recorded post-image. */
  matchedAfter: string[];
  /** Paths whose current hash matched the recorded pre-image. */
  matchedBefore: string[];
  /** Paths that matched neither image (or could not be read). */
  conflicting: string[];
  detail: string;
}

async function currentHash(filePath: string): Promise<string | null> {
  try {
    const content = await fs.readFile(filePath);
    return hashContent(content);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

/**
 * Reconcile file receipts for one operation against the current workspace.
 *
 * `fileHashes` keys are expected to be absolute or workspace-relative paths;
 * both are resolved against `workspaceRoot`.
 */
export async function reconcileOperation(
  operation: OperationRecord,
  workspaceRoot: string,
): Promise<OperationRecovery> {
  const base: OperationRecovery = {
    operationId: operation.operationId,
    toolName: operation.toolName,
    kind: operation.kind,
    decision: 'unknown',
    matchedAfter: [],
    matchedBefore: [],
    conflicting: [],
    detail: '',
  };

  if (operation.state === 'applied' || operation.state === 'failed') {
    return {
      ...base,
      decision: 'recorded',
      detail: `operation already recorded as ${operation.state}; no reconciliation needed`,
    };
  }

  const hashes = operation.fileHashes ?? {};
  const entries = Object.entries(hashes);
  if (entries.length === 0) {
    return {
      ...base,
      decision: 'unknown',
      detail:
        'operation has no file receipts (shell/external effect): the outcome cannot be proven and must not be replayed',
    };
  }

  for (const [rawPath, pair] of entries) {
    const absolute = path.isAbsolute(rawPath) ? rawPath : path.resolve(workspaceRoot, rawPath);
    const display = path.isAbsolute(rawPath)
      ? path.relative(workspaceRoot, rawPath).split(path.sep).join('/')
      : rawPath.split(path.sep).join('/');
    let observed: string | null;
    try {
      observed = await currentHash(absolute);
    } catch {
      base.conflicting.push(display);
      continue;
    }
    if (pair.after !== null && observed === pair.after) {
      base.matchedAfter.push(display);
    } else if (pair.before !== null && observed === pair.before) {
      base.matchedBefore.push(display);
    } else if (pair.after === null && observed === null) {
      // Expected deletion completed.
      base.matchedAfter.push(display);
    } else if (pair.before === null && observed === null) {
      // Creation never happened.
      base.matchedBefore.push(display);
    } else {
      base.conflicting.push(display);
    }
  }

  if (base.conflicting.length > 0) {
    return {
      ...base,
      decision: 'conflict',
      detail: `workspace content matches neither the recorded pre- nor post-image: ${base.conflicting.join(', ')}`,
    };
  }
  // Mixed before/after across files means the operation is partially applied.
  if (base.matchedAfter.length > 0 && base.matchedBefore.length > 0) {
    return {
      ...base,
      decision: 'conflict',
      detail:
        `operation is partially applied (applied: ${base.matchedAfter.join(', ')}; ` +
        `not applied: ${base.matchedBefore.join(', ')})`,
    };
  }
  if (base.matchedAfter.length > 0) {
    return { ...base, decision: 'applied', detail: 'workspace matches the recorded post-image' };
  }
  return { ...base, decision: 'not_executed', detail: 'workspace matches the recorded pre-image' };
}
