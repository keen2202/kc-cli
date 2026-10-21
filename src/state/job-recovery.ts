// Crash-recovery reconciliation for job ledgers (JT-09 / JTR-SPEC §5.6).
//
// The ledger records what a job *intended* to do and what it observed. After a
// crash the process is gone, so recovery may only compare durable facts:
//
//   checkpoint (contract + baseline digest) → operations (pre/post hashes)
//   → terminal outcome (may be missing)
//
// Rules that make recovery safe:
//   * A file operation is `applied` / `not_executed` only when the current
//     content hash proves it; any other state is `conflict` and is surfaced.
//   * An operation with no file receipts (shell, network, plugin) is `unknown`
//     and is never replayed automatically.
//   * A job with a terminal record is reported as `completed`; the ledger's
//     idempotent outcome is the authority, not the session snapshot.
//   * Workspace identity is checked before reconciliation: a ledger from a
//     different root is never applied to this working tree.
//   * Budget reservation ids survive recovery so a restart cannot turn
//     reserved-but-unsettled spend into free budget (settlement is JT-12).
//
// This module performs no writes. The caller decides what (if anything) to do
// with `needs_attention` jobs; unknown external effects require an operator.

import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import {
  JobLedger,
  type LedgerReadResult,
} from './job-ledger.js';
import { hashContent } from '../services/workspace-snapshot.js';
import { inspectBudgetLedgerFile } from '../services/budget-ledger-file.js';
import type { OperationRecord } from './protocol.js';
import type { JobContract, JobOutcome } from '../query/protocol.js';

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

/** Overall recovery state of one job. */
export type JobRecoveryStatus =
  | 'completed'
  | 'interrupted'
  | 'needs_attention'
  | 'missing'
  | 'corrupt';

/** Full recovery report for one job. */
export interface JobRecoveryReport {
  schemaVersion: 1;
  jobId: string;
  workspaceRoot: string;
  status: JobRecoveryStatus;
  contract: JobContract | null;
  outcome: JobOutcome | null;
  operations: OperationRecovery[];
  /** Operations with unprovable external effects; never auto-replayed. */
  unknownEffects: string[];
  /** Budget reservation ids recorded in the last checkpoint. */
  pendingReservationIds: string[];
  /** Human-readable notes surfaced to the user / JSON envelope. */
  notes: string[];
  /** True when the caller must involve an operator before continuing. */
  requiresOperator: boolean;
  /** True when no ledger exists for the job (e.g. a legacy session). */
  legacy: boolean;
  truncatedTail: boolean;
  /**
   * JT-09: read-only summary of the shared file budget ledger, when one is in
   * use. Outstanding reservations are disclosed, never released here.
   */
  budget?: {
    filePath: string;
    error?: string;
    limitUsd?: number;
    spentUsd?: number;
    reservedUsd?: number;
    unresolvedReservations?: number;
  };
}

export interface RecoverJobOptions {
  ledger: JobLedger;
  jobId: string;
  /** Workspace the caller is about to continue working in. */
  workspaceRoot: string;
  /** JT-09: shared file budget ledger to disclose outstanding reservations from. */
  budgetLedgerPath?: string;
}

function normalizeRoot(value: string): string {
  const resolved = path.resolve(value);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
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
async function reconcileOperation(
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

/**
 * Recover one job from its ledger. Never throws for a missing/legacy job; a
 * corrupt ledger is reported as such (with the file left untouched).
 */
export async function recoverJob(options: RecoverJobOptions): Promise<JobRecoveryReport> {
  const report = await recoverJobCore(options);
  return attachBudgetSummary(report, options.budgetLedgerPath);
}

/**
 * Attach a read-only shared-budget summary. A corrupt/unreadable budget file
 * must not break recovery; the error is surfaced on the report instead.
 */
function attachBudgetSummary(
  report: JobRecoveryReport,
  budgetLedgerPath: string | undefined,
): JobRecoveryReport {
  if (!budgetLedgerPath) return report;
  try {
    const summary = inspectBudgetLedgerFile(budgetLedgerPath);
    if (!summary) return report;
    const notes = [...report.notes];
    if (
      report.status !== 'completed' &&
      summary.unresolvedReservations > 0 &&
      report.outcome === null
    ) {
      notes.push(
        `Shared budget ledger still has ${summary.unresolvedReservations} unresolved reservation(s) ` +
          `totaling ${summary.reservedUsd.toFixed(6)} USD`,
      );
    }
    return {
      ...report,
      budget: {
        filePath: summary.filePath,
        limitUsd: summary.limitUsd,
        spentUsd: summary.spentUsd,
        reservedUsd: summary.reservedUsd,
        unresolvedReservations: summary.unresolvedReservations,
      },
      notes,
    };
  } catch (error) {
    return {
      ...report,
      budget: {
        filePath: path.resolve(budgetLedgerPath),
        error: error instanceof Error ? error.message : String(error),
      },
    };
  }
}

async function recoverJobCore(options: RecoverJobOptions): Promise<JobRecoveryReport> {
  const { ledger, jobId } = options;
  const workspaceRoot = path.resolve(options.workspaceRoot);

  let read: LedgerReadResult;
  try {
    read = await ledger.read(jobId);
  } catch (error) {
    const code = (error as { code?: string }).code;
    return {
      schemaVersion: 1,
      jobId,
      workspaceRoot,
      status: code === 'ledger_schema_unsupported' || code === 'ledger_corrupt' ? 'corrupt' : 'missing',
      contract: null,
      outcome: null,
      operations: [],
      unknownEffects: [],
      pendingReservationIds: [],
      notes: [error instanceof Error ? error.message : String(error)],
      requiresOperator: true,
      legacy: false,
      truncatedTail: false,
    };
  }

  if (read.recordCount === 0) {
    return {
      schemaVersion: 1,
      jobId,
      workspaceRoot,
      status: 'missing',
      contract: null,
      outcome: null,
      operations: [],
      unknownEffects: [],
      pendingReservationIds: [],
      notes: ['no ledger exists for this job (legacy session: messages only, unverified)'],
      requiresOperator: false,
      legacy: true,
      truncatedTail: read.truncatedTail,
    };
  }

  const notes: string[] = [];
  if (read.truncatedTail) {
    notes.push('ledger ended with an incomplete record (crash during append); the partial line was ignored');
  }

  const contract = read.contract;
  if (contract) {
    if (normalizeRoot(contract.workspaceRoot) !== normalizeRoot(workspaceRoot)) {
      return {
        schemaVersion: 1,
        jobId,
        workspaceRoot,
        status: 'needs_attention',
        contract,
        outcome: read.outcome,
        operations: [],
        unknownEffects: [],
        pendingReservationIds: lastCheckpointReservations(read),
        notes: [
          `ledger belongs to ${contract.workspaceRoot}, not ${workspaceRoot}; refusing to reconcile across workspaces`,
        ],
        requiresOperator: true,
        legacy: false,
        truncatedTail: read.truncatedTail,
      };
    }
    notes.push(
      `contract revision ${contract.revision} (intent=${contract.intent}, patchExpectation=${contract.patchExpectation})`,
    );
  } else {
    notes.push('ledger has no job header; treating records as unverified');
  }

  const operations: OperationRecovery[] = [];
  for (const operation of read.operations) {
    operations.push(await reconcileOperation(operation, contract?.workspaceRoot ?? workspaceRoot));
  }

  const unknownEffects = operations
    .filter((operation) => operation.decision === 'unknown' || operation.decision === 'conflict')
    .map((operation) => `${operation.toolName}:${operation.operationId}`);

  const pendingReservationIds = lastCheckpointReservations(read);
  if (pendingReservationIds.length > 0) {
    notes.push(
      `${pendingReservationIds.length} budget reservation(s) were outstanding; they stay reserved (no free reset)`,
    );
  }

  if (read.outcome) {
    return {
      schemaVersion: 1,
      jobId,
      workspaceRoot,
      status: 'completed',
      contract,
      outcome: read.outcome,
      operations,
      unknownEffects,
      pendingReservationIds,
      notes: [...notes, 'terminal outcome was already recorded; the loop is not resumed'],
      requiresOperator: false,
      legacy: false,
      truncatedTail: read.truncatedTail,
    };
  }

  const needsAttention = operations.some(
    (operation) => operation.decision === 'unknown' || operation.decision === 'conflict',
  );
  if (needsAttention) {
    notes.push('an interrupted operation has unknown external effects; review it before continuing');
  }

  return {
    schemaVersion: 1,
    jobId,
    workspaceRoot,
    status: needsAttention ? 'needs_attention' : 'interrupted',
    contract,
    outcome: null,
    operations,
    unknownEffects,
    pendingReservationIds,
    notes,
    requiresOperator: needsAttention,
    legacy: false,
    truncatedTail: read.truncatedTail,
  };
}

function lastCheckpointReservations(read: LedgerReadResult): string[] {
  const last = read.checkpoints[read.checkpoints.length - 1];
  return last ? [...last.budgetReservationIds] : [];
}

/** List job ids that have a ledger in this workspace namespace. */
export async function listLedgerJobIds(ledger: JobLedger): Promise<string[]> {
  const dir = ledger.directory;
  try {
    const entries = await fs.readdir(dir, { withFileTypes: true });
    return entries
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .filter((name) => /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(name))
      .sort();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}

export interface RecoverWorkspaceOptions {
  ledger: JobLedger;
  workspaceRoot: string;
  /** Maximum jobs inspected per call (default 50). */
  limit?: number;
  /** Only jobs whose ledger is newer than this timestamp (ms epoch). */
  since?: number;
  /** JT-09: shared file budget ledger to disclose outstanding reservations from. */
  budgetLedgerPath?: string;
}

/**
 * Recover every job recorded for this workspace. Bounded by `limit` so a large
 * history cannot make startup expensive; jobs are inspected newest-first when
 * the caller supplies `since`.
 */
export async function recoverWorkspaceJobs(
  options: RecoverWorkspaceOptions,
): Promise<JobRecoveryReport[]> {
  const { ledger, workspaceRoot } = options;
  const limit = Math.max(1, options.limit ?? 50);
  const jobIds = await listLedgerJobIds(ledger);
  const reports: JobRecoveryReport[] = [];

  for (const jobId of jobIds.slice(-limit)) {
    const report = await recoverJob({
      ledger,
      jobId,
      workspaceRoot,
      ...(options.budgetLedgerPath ? { budgetLedgerPath: options.budgetLedgerPath } : {}),
    });
    if (options.since !== undefined) {
      const file = path.join(ledger.jobDirectory(jobId), 'ledger.jsonl');
      try {
        const stat = await fs.stat(file);
        if (stat.mtimeMs < options.since) continue;
      } catch {
        continue;
      }
    }
    reports.push(report);
  }
  return reports;
}

/** Jobs that need operator attention (unknown effects, conflicts, corruption). */
export function jobsRequiringAttention(reports: readonly JobRecoveryReport[]): JobRecoveryReport[] {
  return reports.filter((report) => report.requiresOperator);
}

/** Compact human-readable line for one recovery report (stderr diagnostics). */
export function formatRecoveryLine(report: JobRecoveryReport): string {
  const parts = [
    `job ${report.jobId}: ${report.status}`,
  ];
  if (report.outcome) parts.push(`outcome=${report.outcome.status}/${report.outcome.stopReason}`);
  if (report.unknownEffects.length > 0) parts.push(`unknown=${report.unknownEffects.join(',')}`);
  if (report.pendingReservationIds.length > 0) {
    parts.push(`unsettled_reservations=${report.pendingReservationIds.length}`);
  }
  return parts.join(' ');
}
