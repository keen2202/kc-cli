// Job ledger retention and GC (JT-23 / JTR-SPEC §5.14).
//
// Runtime-owned job data must stay bounded without ever deleting work that is
// still needed:
//
//   * only *terminal* jobs (an outcome is recorded) are eligible;
//   * unresolved/interrupted jobs and explicitly protected ids are always kept;
//   * corrupt ledgers are kept for inspection (never silently removed);
//   * cleanup is limited to the ledger's own runtime namespace.
//
// Two triggers, whichever comes first (the Spec's initial limits): an age
// bound (default 30 days) and a project byte budget (default 1 GiB). When the
// budget is hit, the oldest terminal jobs are removed first; if there is
// nothing left to remove the caller must report "no space" instead of deleting
// active evidence.

import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { JobLedger } from './job-ledger.js';
import { listLedgerJobIds } from './job-recovery.js';
import { logger } from '../services/infra/index.js';

/** Retention limits for one workspace's job ledgers. */
export interface JobRetentionPolicy {
  /** Delete terminal jobs whose ledger is older than this (default 30). */
  maxAgeDays: number;
  /** Delete oldest terminal jobs until total bytes are under this (default 1 GiB). */
  maxBytes: number;
}

export const DEFAULT_JOB_RETENTION: JobRetentionPolicy = {
  maxAgeDays: 30,
  maxBytes: 1024 * 1024 * 1024,
};

/** Outcome of one retention pass. */
export interface JobRetentionResult {
  /** Job ids whose ledger directory was removed. */
  deleted: string[];
  /** Job ids kept because they are terminal and within the limits. */
  kept: string[];
  /** Job ids kept because they are not terminal (interrupted/unresolved). */
  keptUnresolved: string[];
  /** Job ids kept because the caller protected them. */
  keptProtected: string[];
  /** Job ids kept because their ledger could not be read. */
  keptCorrupt: string[];
  bytesBefore: number;
  bytesAfter: number;
  /** True when even removing every eligible job would not fit the budget. */
  overBudget: boolean;
}

async function directorySize(dir: string): Promise<number> {
  let total = 0;
  const visit = async (current: string): Promise<void> => {
    let entries: import('node:fs').Dirent[];
    try {
      entries = await fs.readdir(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        await visit(full);
      } else if (entry.isFile()) {
        try {
          total += (await fs.stat(full)).size;
        } catch {
          /* vanished */
        }
      }
    }
  };
  await visit(dir);
  return total;
}

async function newestMtime(dir: string): Promise<number> {
  let newest = 0;
  let entries: import('node:fs').Dirent[];
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return newest;
  }
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    try {
      newest = Math.max(newest, (await fs.stat(path.join(dir, entry.name))).mtimeMs);
    } catch {
      /* vanished */
    }
  }
  return newest;
}

function isWithinRoot(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

export interface PruneJobLedgersOptions {
  ledger: JobLedger;
  policy?: Partial<JobRetentionPolicy>;
  /** Job ids that must be kept regardless of age/size (active work). */
  protectedJobIds?: readonly string[];
  now?: () => number;
}

/**
 * Apply retention limits to one workspace's ledger namespace.
 * Never throws for a missing namespace; returns what was kept and why.
 */
export async function pruneJobLedgers(
  options: PruneJobLedgersOptions,
): Promise<JobRetentionResult> {
  const { ledger } = options;
  const policy: JobRetentionPolicy = {
    ...DEFAULT_JOB_RETENTION,
    ...options.policy,
  };
  const now = options.now ?? Date.now;
  const protectedIds = new Set(options.protectedJobIds ?? []);
  const root = ledger.directory;

  const result: JobRetentionResult = {
    deleted: [],
    kept: [],
    keptUnresolved: [],
    keptProtected: [],
    keptCorrupt: [],
    bytesBefore: 0,
    bytesAfter: 0,
    overBudget: false,
  };

  const jobIds = await listLedgerJobIds(ledger);
  result.bytesBefore = await directorySize(root);

  interface Candidate {
    jobId: string;
    lastTouched: number;
    bytes: number;
  }
  const candidates: Candidate[] = [];
  const keep = (jobId: string, bucket: keyof Pick<JobRetentionResult, 'kept' | 'keptUnresolved' | 'keptProtected' | 'keptCorrupt'>) => {
    result[bucket].push(jobId);
  };

  for (const jobId of jobIds) {
    if (protectedIds.has(jobId)) {
      keep(jobId, 'keptProtected');
      continue;
    }
    let outcomeRecorded = false;
    try {
      const read = await ledger.read(jobId);
      outcomeRecorded = read.outcome !== null;
    } catch {
      // Corrupt / unreadable ledgers are kept for inspection, never deleted.
      keep(jobId, 'keptCorrupt');
      continue;
    }
    if (!outcomeRecorded) {
      // Active / interrupted / unknown effects: never garbage-collected.
      keep(jobId, 'keptUnresolved');
      continue;
    }
    const dir = ledger.jobDirectory(jobId);
    candidates.push({
      jobId,
      lastTouched: await newestMtime(dir),
      bytes: await directorySize(dir),
    });
  }

  // Oldest first: age-based deletion, then size-driven deletion.
  candidates.sort((a, b) => a.lastTouched - b.lastTouched);
  const maxAgeMs = Math.max(0, policy.maxAgeDays) * 24 * 60 * 60 * 1000;
  const cutoff = now() - maxAgeMs;

  const deleteJob = async (candidate: Candidate): Promise<void> => {
    const dir = ledger.jobDirectory(candidate.jobId);
    if (!isWithinRoot(root, dir)) {
      // Defensive: never delete outside the runtime-owned namespace.
      keep(candidate.jobId, 'keptCorrupt');
      return;
    }
    try {
      await fs.rm(dir, { recursive: true, force: true });
      result.deleted.push(candidate.jobId);
    } catch (error) {
      logger.services.warn(
        `[job-retention] failed to delete ${candidate.jobId}: ${error instanceof Error ? error.message : String(error)}`,
      );
      keep(candidate.jobId, 'kept');
    }
  };

  let remainingBytes = result.bytesBefore;
  for (const candidate of candidates) {
    const expired = candidate.lastTouched > 0 && candidate.lastTouched <= cutoff;
    const overBudget = policy.maxBytes > 0 && remainingBytes > policy.maxBytes;
    if (!expired && !overBudget) {
      keep(candidate.jobId, 'kept');
      continue;
    }
    await deleteJob(candidate);
    if (result.deleted.includes(candidate.jobId)) {
      remainingBytes -= candidate.bytes;
    }
  }

  result.bytesAfter = await directorySize(root);
  result.overBudget = policy.maxBytes > 0 && result.bytesAfter > policy.maxBytes;

  if (result.overBudget) {
    logger.services.warn(
      `[job-retention] ledger namespace still exceeds ${policy.maxBytes} bytes after GC ` +
        `(${result.bytesAfter}); unresolved/active jobs are kept`,
    );
  }

  return result;
}
