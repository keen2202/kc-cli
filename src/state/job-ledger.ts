// Durable, append-only job ledger (JT-08 / JTR-SPEC §5.5–§5.6).
//
// The ledger is the runtime's own record of what a job did: the contract it ran
// under, the checkpoints taken before side effects, the operations it started,
// and — exactly once — its terminal outcome. It is deliberately small and
// non-secret: raw stdout/stderr stay in memory per RI-SPEC, and only command
// identity, process status, file hashes and budget references are persisted.
//
// Storage layout (per user data dir, never inside the agent-writable tree):
//
//   ~/.kc-cli/jobs/<projectHash>/<jobId>/ledger.jsonl
//
// Each line is a self-describing envelope with a contiguous `seq` and a
// checksum over the canonical payload. Reads validate schema, sequence and
// checksum:
//   * an incomplete *tail* line is safe to ignore (crash during append);
//   * a checksum error or gap in the middle is corruption and is reported,
//     never silently dropped;
//   * an unknown schema version is refused rather than reinterpreted.
//
// The ledger also owns idempotent outcome writes keyed by
// `(jobId, contractRevision)` so a repeated finalizer cannot double-record.

import { createHash } from 'node:crypto';
import * as path from 'node:path';
import * as os from 'node:os';
import type { JobContract, JobOutcome } from '../query/protocol.js';
import { parseJobContract } from '../query/JobContract.js';
import type { CheckpointRecord, OperationRecord } from './protocol.js';
import { logger } from '../services/logger.js';

/** Payload kinds persisted by the ledger. */
export type JobLedgerPayload =
  | { kind: 'job'; contract: JobContract; createdAt: number }
  | { kind: 'checkpoint'; checkpoint: CheckpointRecord }
  | { kind: 'operation'; operation: OperationRecord }
  | { kind: 'outcome'; outcome: JobOutcome }
  | { kind: 'note'; note: string };

/** One durable ledger line. */
export interface LedgerEnvelope {
  schemaVersion: 1;
  jobId: string;
  /** 1-based, contiguous; gaps mean the record set is not authoritative. */
  seq: number;
  recordedAt: number;
  /** `sha256:` over `seq\0canonical(payload)`. */
  checksum: string;
  payload: JobLedgerPayload;
}

/** Raised when the ledger cannot be trusted (corruption/schema/identity). */
export class JobLedgerError extends Error {
  readonly code:
    | 'ledger_schema_unsupported'
    | 'ledger_corrupt'
    | 'ledger_io_error'
    | 'ledger_invalid_job_id'
    | 'ledger_outside_root';

  constructor(code: JobLedgerError['code'], message: string) {
    super(message);
    this.name = 'JobLedgerError';
    this.code = code;
  }
}

/** Minimal write handle used for append+fsync. */
export interface LedgerWriteHandle {
  write(data: string): Promise<void>;
  sync(): Promise<void>;
  close(): Promise<void>;
}

/** Injectable I/O so tests can inject write/flush faults. */
export interface LedgerIo {
  mkdir(dir: string): Promise<void>;
  openAppend(file: string): Promise<LedgerWriteHandle>;
  readFile(file: string): Promise<string>;
  exists(file: string): Promise<boolean>;
  realpath(file: string): Promise<string>;
  /** Cut an incomplete tail record (byte length) before the next append. */
  truncate(file: string, length: number): Promise<void>;
}

/** Node-backed I/O (the production implementation). */
export const nodeLedgerIo: LedgerIo = {
  async mkdir(dir) {
    const { mkdir } = await import('node:fs/promises');
    await mkdir(dir, { recursive: true });
  },
  async openAppend(file) {
    const { open } = await import('node:fs/promises');
    const handle = await open(file, 'a');
    return {
      async write(data) {
        await handle.write(data, null, 'utf-8');
      },
      async sync() {
        await handle.sync();
      },
      async close() {
        await handle.close();
      },
    };
  },
  async readFile(file) {
    const { readFile } = await import('node:fs/promises');
    return readFile(file, 'utf-8');
  },
  async exists(file) {
    const { access } = await import('node:fs/promises');
    try {
      await access(file);
      return true;
    } catch {
      return false;
    }
  },
  async realpath(file) {
    const { realpath } = await import('node:fs/promises');
    return realpath(file);
  },
  async truncate(file, length) {
    const { truncate } = await import('node:fs/promises');
    await truncate(file, length);
  },
};

/** Canonical JSON: sorted object keys, so checksums are order-independent. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const entries = Object.keys(value as Record<string, unknown>)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonicalJson((value as Record<string, unknown>)[key])}`);
  return `{${entries.join(',')}}`;
}

/** Checksum binding the sequence number to the canonical payload. */
export function ledgerChecksum(seq: number, payload: JobLedgerPayload): string {
  return `sha256:${createHash('sha256').update(`${seq}\0${canonicalJson(payload)}`).digest('hex')}`;
}

/** Deterministic, non-reversible project namespace. */
export function projectNamespace(workspaceRoot: string): string {
  return createHash('sha256').update(path.resolve(workspaceRoot)).digest('hex').slice(0, 16);
}

const SAFE_JOB_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/** Result of reading a ledger. */
export interface LedgerReadResult {
  jobId: string;
  contract: JobContract | null;
  outcome: JobOutcome | null;
  checkpoints: CheckpointRecord[];
  operations: OperationRecord[];
  /** Records whose checksum/seq validated. */
  recordCount: number;
  /** True when an incomplete final line was ignored (crash during append). */
  truncatedTail: boolean;
  /** Sequence number of the last valid record (0 for an empty ledger). */
  lastSeq: number;
}

export interface JobLedgerOptions {
  /** Workspace root the job ran in; determines the project namespace. */
  workspaceRoot: string;
  /** Override the ledger root (tests only). Default `~/.kc-cli/jobs`. */
  rootDir?: string;
  io?: LedgerIo;
  /** Fsync after each append (default true; tests may disable). */
  syncOnWrite?: boolean;
}

/**
 * Append-only ledger for one or more jobs of one workspace.
 *
 * Instances are cheap; `open(jobId)` is idempotent and re-reads existing
 * records so a restarted process continues the same sequence.
 */
export class JobLedger {
  private readonly rootDir: string;
  private readonly io: LedgerIo;
  private readonly syncOnWrite: boolean;
  private readonly state = new Map<
    string,
    { seq: number; contract: JobContract | null; outcome: JobOutcome | null }
  >();
  /** Serializes appends so concurrent callers cannot reuse a sequence number. */
  private queue: Promise<unknown> = Promise.resolve();

  /** Run one ledger mutation after every previously queued mutation. */
  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const run = this.queue.then(operation, operation);
    this.queue = run.then(() => undefined, () => undefined);
    return run;
  }

  constructor(options: JobLedgerOptions) {
    const base = options.rootDir ?? path.join(os.homedir(), '.kc-cli', 'jobs');
    this.rootDir = path.join(path.resolve(base), projectNamespace(options.workspaceRoot));
    this.io = options.io ?? nodeLedgerIo;
    this.syncOnWrite = options.syncOnWrite ?? true;
  }

  /** Ledger root for this workspace (runtime-owned, outside the work tree). */
  get directory(): string {
    return this.rootDir;
  }

  /** Directory of one job (validated job id; no traversal). */
  jobDirectory(jobId: string): string {
    if (!SAFE_JOB_ID.test(jobId)) {
      throw new JobLedgerError('ledger_invalid_job_id', `Unsafe job id: ${jobId}`);
    }
    const dir = path.join(this.rootDir, jobId);
    const relative = path.relative(this.rootDir, dir);
    if (relative.startsWith('..') || path.isAbsolute(relative)) {
      throw new JobLedgerError('ledger_outside_root', `Job directory escapes ledger root: ${dir}`);
    }
    return dir;
  }

  private fileFor(jobId: string): string {
    return path.join(this.jobDirectory(jobId), 'ledger.jsonl');
  }

  /**
   * Ensure the job namespace exists and is not a symlink escaping the root.
   * The runtime (not the model) owns this directory; a symlinked job dir would
   * redirect every durable record somewhere else.
   */
  private async ensureJobDir(jobId: string): Promise<void> {
    const dir = this.jobDirectory(jobId);
    await this.io.mkdir(dir);
    let real: string;
    try {
      real = await this.io.realpath(dir);
    } catch (error) {
      throw new JobLedgerError(
        'ledger_io_error',
        `Cannot resolve ledger directory ${dir}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    const realRoot = await this.io.realpath(this.rootDir).catch(() => this.rootDir);
    const relative = path.relative(realRoot, real);
    if (relative.startsWith('..') || path.isAbsolute(relative)) {
      throw new JobLedgerError('ledger_outside_root', `Ledger directory escapes root: ${real}`);
    }
  }

  /**
   * Open (or create) a job ledger: validates and loads existing records, or
   * writes the `job` header with the contract. Returns the loaded state.
   */
  async open(contract: JobContract): Promise<LedgerReadResult> {
    const existing = await this.read(contract.jobId);
    if (existing.contract !== null) {
      if (
        existing.contract.jobId !== contract.jobId ||
        existing.contract.sessionId !== contract.sessionId
      ) {
        throw new JobLedgerError(
          'ledger_corrupt',
          `Ledger identity mismatch for ${contract.jobId}`,
        );
      }
      this.state.set(contract.jobId, {
        seq: existing.lastSeq,
        contract: existing.contract,
        outcome: existing.outcome,
      });
      return existing;
    }
    await this.append(contract.jobId, {
      kind: 'job',
      contract,
      createdAt: Date.now(),
    });
    return this.read(contract.jobId);
  }

  /** Append one payload; returns the persisted envelope. */
  async append(jobId: string, payload: JobLedgerPayload): Promise<LedgerEnvelope> {
    return this.enqueue(() => this.appendUnlocked(jobId, payload));
  }

  private async appendUnlocked(jobId: string, payload: JobLedgerPayload): Promise<LedgerEnvelope> {
    await this.ensureJobDir(jobId);
    let current = this.state.get(jobId);
    if (!current) {
      const loaded = await this.read(jobId);
      current = { seq: loaded.lastSeq, contract: loaded.contract, outcome: loaded.outcome };
      this.state.set(jobId, current);
    }

    const seq = current.seq + 1;
    const envelope: LedgerEnvelope = {
      schemaVersion: 1,
      jobId,
      seq,
      recordedAt: Date.now(),
      checksum: ledgerChecksum(seq, payload),
      payload,
    };

    const line = `${JSON.stringify(envelope)}\n`;
    const file = this.fileFor(jobId);

    // A crash can leave a partial tail record. Cut it before appending so the
    // next write is a complete line instead of a merged corrupt record.
    try {
      if (await this.io.exists(file)) {
        const existing = await this.io.readFile(file);
        if (existing.length > 0 && !existing.endsWith('\n')) {
          const cut = existing.lastIndexOf('\n');
          await this.io.truncate(file, cut + 1);
          logger.services.warn(`[job-ledger] truncated incomplete tail for ${jobId}`);
        }
      }
    } catch (error) {
      throw new JobLedgerError(
        'ledger_io_error',
        `Cannot repair ledger tail ${file}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }

    let handle: LedgerWriteHandle;
    try {
      handle = await this.io.openAppend(file);
    } catch (error) {
      throw new JobLedgerError(
        'ledger_io_error',
        `Cannot open ledger ${file}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    try {
      await handle.write(line);
      if (this.syncOnWrite) await handle.sync();
    } catch (error) {
      throw new JobLedgerError(
        'ledger_io_error',
        `Cannot append ledger record (seq ${seq}): ${error instanceof Error ? error.message : String(error)}`,
      );
    } finally {
      await handle.close().catch(() => undefined);
    }

    current.seq = seq;
    if (payload.kind === 'job') current.contract = payload.contract;
    if (payload.kind === 'outcome') current.outcome = payload.outcome;
    return envelope;
  }

  /**
   * Persist the terminal outcome idempotently. A second call for the same
   * `(jobId, contractRevision)` returns the already-recorded outcome without
   * writing a duplicate record.
   */
  async recordOutcome(jobId: string, outcome: JobOutcome): Promise<{ recorded: boolean; outcome: JobOutcome }> {
    // The read-before-append must be inside the same serialized mutation as
    // the append, otherwise two concurrent finalizers can both observe "no
    // outcome" and write duplicate terminal records.
    return this.enqueue(async () => {
      const loaded = await this.read(jobId);
      if (loaded.outcome) {
        if (loaded.outcome.jobId === outcome.jobId) {
          return { recorded: false, outcome: loaded.outcome };
        }
        throw new JobLedgerError(
          'ledger_corrupt',
          `Outcome for ${jobId} already recorded for a different job id`,
        );
      }
      await this.appendUnlocked(jobId, { kind: 'outcome', outcome });
      return { recorded: true, outcome };
    });
  }

  /** Persist a checkpoint before a side effect. */
  async recordCheckpoint(jobId: string, checkpoint: CheckpointRecord): Promise<LedgerEnvelope> {
    return this.append(jobId, { kind: 'checkpoint', checkpoint });
  }

  /** Persist an operation lifecycle record. */
  async recordOperation(jobId: string, operation: OperationRecord): Promise<LedgerEnvelope> {
    return this.append(jobId, { kind: 'operation', operation });
  }

  /**
   * Read and validate a job ledger.
   *
   * A missing file is an empty ledger. An incomplete tail is reported (not
   * thrown); a checksum error or sequence gap in the middle throws
   * {@link JobLedgerError} and leaves the file untouched for inspection.
   */
  async read(jobId: string): Promise<LedgerReadResult> {
    const file = this.fileFor(jobId);
    const result: LedgerReadResult = {
      jobId,
      contract: null,
      outcome: null,
      checkpoints: [],
      operations: [],
      recordCount: 0,
      truncatedTail: false,
      lastSeq: 0,
    };

    if (!(await this.io.exists(file))) return result;

    let content: string;
    try {
      content = await this.io.readFile(file);
    } catch (error) {
      throw new JobLedgerError(
        'ledger_io_error',
        `Cannot read ledger ${file}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }

    const lines = content.split('\n');
    // The final element is '' for a newline-terminated file; anything else is a
    // partial write that the next append would corrupt.
    const trailing = lines.pop() ?? '';
    if (trailing.length > 0) {
      result.truncatedTail = true;
      logger.services.warn(
        `[job-ledger] ignoring incomplete tail record for ${jobId} (${trailing.length} bytes)`,
      );
    }

    let expectedSeq = 1;
    for (const [index, raw] of lines.entries()) {
      const line = raw.trim();
      if (line.length === 0) continue;
      let envelope: LedgerEnvelope;
      try {
        envelope = JSON.parse(line) as LedgerEnvelope;
      } catch {
        throw new JobLedgerError(
          'ledger_corrupt',
          `Ledger ${file} has a corrupt record at line ${index + 1}`,
        );
      }
      if (envelope.schemaVersion !== 1) {
        throw new JobLedgerError(
          'ledger_schema_unsupported',
          `Ledger ${file} uses unsupported schemaVersion ${String(envelope.schemaVersion)}`,
        );
      }
      if (envelope.jobId !== jobId) {
        throw new JobLedgerError(
          'ledger_corrupt',
          `Ledger ${file} contains a record for ${String(envelope.jobId)}`,
        );
      }
      if (envelope.seq !== expectedSeq) {
        throw new JobLedgerError(
          'ledger_corrupt',
          `Ledger ${file} has a sequence gap at line ${index + 1} (expected ${expectedSeq}, got ${String(envelope.seq)})`,
        );
      }
      const checksum = ledgerChecksum(envelope.seq, envelope.payload);
      if (checksum !== envelope.checksum) {
        throw new JobLedgerError(
          'ledger_corrupt',
          `Ledger ${file} checksum mismatch at line ${index + 1}`,
        );
      }

      expectedSeq += 1;
      result.recordCount += 1;
      result.lastSeq = envelope.seq;

      switch (envelope.payload.kind) {
        case 'job':
          result.contract = parseJobContract(envelope.payload.contract);
          break;
        case 'outcome':
          result.outcome = envelope.payload.outcome;
          break;
        case 'checkpoint':
          result.checkpoints.push(envelope.payload.checkpoint);
          break;
        case 'operation':
          result.operations.push(envelope.payload.operation);
          break;
        case 'note':
          break;
      }
    }

    this.state.set(jobId, {
      seq: result.lastSeq,
      contract: result.contract,
      outcome: result.outcome,
    });
    return result;
  }

  /** Whether a terminal outcome is already recorded for this job. */
  async hasOutcome(jobId: string): Promise<boolean> {
    const loaded = await this.read(jobId);
    return loaded.outcome !== null;
  }
}
