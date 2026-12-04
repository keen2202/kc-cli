// Task-completion acceptance report contracts.
//
// These types are the payload of `agent:complete` and are persisted/rendered by
// the state and UI layers, while the query layer builds them. They lived in
// query/completion-report.ts, which forced state/events.ts to import the query
// feature module (refactor F1).
//
// The builders and the markdown/disk writers stay in query/completion-report.ts;
// only the data contract lives here.

import type { TokenUsage } from './usage.js';

/** Outcome of a single pre-exit verification gate (type-check or tests). */
export interface VerificationGateReport {
  /** Whether the gate produced a definitive pass/fail/timeout determination. */
  ran: boolean;
  /** The command that was (or would have been) executed, when known. */
  command: string | null;
  /** Normalized gate result. `skipped` means the gate was never invoked. */
  result: 'pass' | 'fail' | 'timeout' | 'infra_error' | 'not_found' | 'skipped';
  /** Optional captured failure/diagnostic detail (truncated by the caller). */
  details?: string;
}

/** A backup snapshot produced during the task (T2 `.bak`, recorded in T3 journal). */
export interface BackupRef {
  filePath: string;
  backupPath: string;
}

/** Structured task-completion acceptance report. */
export interface AcceptanceReport {
  sessionId: string;
  /** Report generation timestamp (ms epoch). */
  ts: number;
  /** Total agent turns consumed. */
  turnCount: number;
  /** Absolute paths of files modified during the task. */
  modifiedFiles: string[];
  /** Backup snapshots captured before overwrites (rollback evidence). */
  backups: BackupRef[];
  /** Pre-exit type-check gate outcome. */
  typeCheck: VerificationGateReport;
  /** Pre-exit test gate outcome. */
  tests: VerificationGateReport;
  /** Count of audited high-risk operations by tool name. */
  operationCounts: Record<string, number>;
  /** Number of audited operations that reported an error. */
  operationErrors: number;
  /** Token usage for the session. */
  tokens: TokenUsage;
  /**
   * T11: experiment overlay assignments locked at session start.
   * Absent when experiments are disabled (default).
   */
  assignments?: Array<{
    artifactId: string;
    variantId: string;
    baseHash: string;
    evidenceRef: string;
  }>;
  /** T11: evidence hashes referenced by the assignments (deduped). */
  evidenceRefs?: string[];
}

/** Minimal shapes consumed by the report builder (kept decoupled). */
export interface AcceptanceReportInput {
  sessionId: string;
  turnCount: number;
  modifiedFiles: string[];
  journalEntries: readonly { filePath: string; backupPath: string | null }[];
  typeCheck: VerificationGateReport;
  tests: VerificationGateReport;
  auditEntries: readonly { tool: string; isError: boolean }[];
  tokens: TokenUsage;
  ts?: number;
  /** T11 optional experiment assignments. */
  assignments?: AcceptanceReport['assignments'];
}
