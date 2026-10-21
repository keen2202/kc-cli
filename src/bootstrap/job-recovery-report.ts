// Startup recovery report (JT-09 / JTR-SPEC §5.6, §5.9).
//
// Before a new query starts, any job ledger for this workspace that did not
// reach a terminal record represents a crash. Recovery must be *visible*: the
// user (text mode) and machine consumers (JSON mode) need to know that an
// interrupted job exists and whether its external effects are unknown.
//
// Rules:
//   * completed / legacy-missing jobs produce no output (nothing to reconcile);
//   * JSON mode writes diagnostics to stderr so stdout stays a clean event
//     protocol; text mode prints one line per interrupted job;
//   * a failure to read the ledger never blocks startup — it is logged and the
//     run continues without claiming recovery.

import { JobLedger } from '../state/job-ledger.js';
import {
  formatRecoveryLine,
  recoverWorkspaceJobs,
  type JobRecoveryReport,
} from '../state/job-recovery.js';
import { scanChildProcessRegistry } from '../services/process-registry.js';
import { logger } from '../services/logger.js';

/** Sink used by tests; production writes to process stdout/stderr. */
export type RecoveryWrite = (line: string, stream: 'stdout' | 'stderr') => void;

export interface ReportJobRecoveryOptions {
  workspaceRoot: string;
  /** True for `--json` / `--json-pretty`: diagnostics go to stderr. */
  jsonMode: boolean;
  /** Ledger root override (env/config); defaults to ~/.kc-cli/jobs. */
  ledgerRoot?: string;
  /** JT-09: shared budget ledger to disclose outstanding reservations from. */
  budgetLedgerPath?: string;
  /** Maximum jobs inspected (default 20 at startup). */
  limit?: number;
  /** Injected ledger (tests) — otherwise constructed from the root. */
  ledger?: JobLedger;
  /** JT-09: child-process registry to scan for crash survivors (report-only). */
  processRegistryDir?: string;
  write?: RecoveryWrite;
}

const defaultWrite: RecoveryWrite = (line, stream) => {
  if (stream === 'stderr') process.stderr.write(`${line}\n`);
  else process.stdout.write(`${line}\n`);
};

/**
 * Inspect the workspace's job ledgers and report interrupted work.
 * Returns the reported (non-terminal) jobs; never throws.
 */
export async function reportJobRecovery(
  options: ReportJobRecoveryOptions,
): Promise<JobRecoveryReport[]> {
  const write = options.write ?? defaultWrite;
  const workspaceRoot = options.workspaceRoot;
  const ledger =
    options.ledger ??
    new JobLedger({
      workspaceRoot,
      ...(options.ledgerRoot ? { rootDir: options.ledgerRoot } : {}),
    });

  let reports: JobRecoveryReport[];
  try {
    reports = await recoverWorkspaceJobs({
      ledger,
      workspaceRoot,
      limit: options.limit ?? 20,
      ...(options.budgetLedgerPath ?? process.env.KC_BUDGET_LEDGER_FILE
        ? { budgetLedgerPath: options.budgetLedgerPath ?? process.env.KC_BUDGET_LEDGER_FILE! }
        : {}),
    });
  } catch (error) {
    logger.services.warn(
      `[job-recovery] ledger scan failed: ${error instanceof Error ? error.message : String(error)}`,
    );
    return [];
  }

  const reported = reports.filter(
    (report) => report.status !== 'completed' && report.status !== 'missing',
  );

  for (const report of reported) {
    if (options.jsonMode) {
      // Machine-readable, but on stderr: stdout is reserved for job events.
      write(JSON.stringify({ type: 'job:recovery', ...report }), 'stderr');
    } else {
      const flag = report.requiresOperator ? '⚠' : '•';
      write(`${flag} [job-recovery] ${formatRecoveryLine(report)}`, 'stdout');
      if (report.requiresOperator) {
        write(
          `  requires operator review: ${report.unknownEffects.join(', ') || report.notes.join('; ')}`,
          'stdout',
        );
      }
      if (report.budget?.unresolvedReservations) {
        write(
          `  shared budget: ${report.budget.unresolvedReservations} unresolved reservation(s), ` +
            `${report.budget.reservedUsd?.toFixed(6) ?? '?'} USD still held`,
          'stdout',
        );
      }
      if (report.budget?.error) {
        write(`  shared budget unreadable: ${report.budget.error}`, 'stdout');
      }
    }
  }

  // JT-09: child processes left behind by a killed runtime are reported, never
  // killed (pid reuse makes automatic termination unsafe).
  try {
    const scan = scanChildProcessRegistry(
      options.processRegistryDir ? { dir: options.processRegistryDir } : {},
    );
    for (const record of scan.residual) {
      if (options.jsonMode) {
        write(
          JSON.stringify({
            type: 'process:residual',
            pid: record.pid,
            startTime: record.startTime,
            commandPreview: record.commandPreview,
            recordedAt: record.recordedAt,
          }),
          'stderr',
        );
      } else {
        write(
          `⚠ [process-residual] pid ${record.pid}: ${record.commandPreview} ` +
            '(left by a killed job; not terminated automatically)',
          'stdout',
        );
      }
    }
  } catch (error) {
    logger.services.warn(
      `[job-recovery] child-process registry scan failed: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  return reported;
}
