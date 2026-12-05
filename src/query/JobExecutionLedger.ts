import { v4 as uuidv4 } from 'uuid';
import type { JobContract } from '../core/job.js';
import {
  executeControlledCommand,
  type ControlledCommandOutcome,
  type ExecuteControlledCommandInput,
} from '../executors/controlledCommand.js';
import type { BudgetLeaseLedger } from '../services/budget/index.js';
import { logger } from '../services/infra/index.js';
import { JobLedger } from '../state/job-ledger.js';
import type { CheckpointRecord, OperationRecord } from '../state/protocol.js';
import type { JobRuntimeDeps } from './JobRuntime.js';

type VerificationOperation = Omit<OperationRecord, 'schemaVersion' | 'jobId' | 'seq' | 'kind' | 'toolName'>;
type ExecutionLedger = Pick<JobRuntimeDeps, 'beforeSideEffect' | 'persistOutcome' | 'evidenceWriteFailure'> & {
  executeVerification(input: ExecuteControlledCommandInput): Promise<ControlledCommandOutcome>;
};

interface JobExecutionLedgerOptions {
  rootDir?: string | null;
  eager?: boolean;
  budgetLedger: BudgetLeaseLedger | null;
  getContract(): JobContract;
  getGitBaseline(): CheckpointRecord['gitBaseline'];
}

/** Persist the checkpoint, verification operations, and terminal outcome for one submit. */
export async function createJobExecutionLedger(
  contract: JobContract,
  options: JobExecutionLedgerOptions,
): Promise<ExecutionLedger> {
  if (options.rootDir === null) return { executeVerification: executeControlledCommand };

  const configuredRoot = options.rootDir ?? process.env.KC_JOB_LEDGER_DIR;
  const ledger = new JobLedger({
    workspaceRoot: contract.workspaceRoot,
    ...(configuredRoot ? { rootDir: configuredRoot } : {}),
  });
  let opening: Promise<void> | undefined;
  const ensureLedgerOpen = (): Promise<void> => {
    opening ??= ledger.open(contract).then(() => undefined).catch((error: unknown) => {
      opening = undefined;
      throw error;
    });
    return opening;
  };

  // The CLI writes the header at submit so recovery also sees early interruptions.
  if (options.eager) {
    try {
      await ensureLedgerOpen();
    } catch (error) {
      logger.query.error(`[QueryEngine] Job ledger unavailable: ${String(error)}`);
    }
  }

  let operationSequence = 0;
  let operationPersistenceFailed = false;
  const recordOperation = async (operation: VerificationOperation): Promise<void> => {
    try {
      await ensureLedgerOpen();
      await ledger.recordOperation(contract.jobId, {
        ...operation,
        schemaVersion: 1,
        jobId: contract.jobId,
        seq: ++operationSequence,
        kind: 'verification',
        toolName: 'Bash',
      });
    } catch (error) {
      operationPersistenceFailed = true;
      throw error;
    }
  };

  return {
    beforeSideEffect: async (facts) => {
      await ensureLedgerOpen();
      const loaded = await ledger.read(facts.jobId);
      const gitBaseline = options.getGitBaseline();
      await ledger.recordCheckpoint(facts.jobId, {
        schemaVersion: 1,
        jobId: facts.jobId,
        seq: loaded.lastSeq + 1,
        createdAt: Date.now(),
        contract: options.getContract(),
        workspaceDigest: facts.workspaceDigest ?? 'unknown',
        pendingOperationIds: [],
        budgetReservationIds: (options.budgetLedger?.serialize().reservations ?? [])
          .filter((reservation) => !reservation.settled)
          .map((reservation) => reservation.requestId),
        ...(gitBaseline ? { gitBaseline } : {}),
      });
    },
    persistOutcome: async (outcome) => {
      await ensureLedgerOpen();
      await ledger.recordOutcome(outcome.jobId, outcome);
    },
    executeVerification: (input) => executeVerification(input, options.getContract().revision, recordOperation),
    evidenceWriteFailure: () => operationPersistenceFailed,
  };
}

async function executeVerification(
  input: ExecuteControlledCommandInput,
  contractRevision: number,
  recordOperation: (operation: VerificationOperation) => Promise<void>,
): Promise<ControlledCommandOutcome> {
  const { request, registry } = input;
  const operationId = request.operationId ?? `op-${uuidv4()}`;
  const operation = {
    operationId,
    commandId: request.commandId,
    contractRevision,
    startedAt: Date.now(),
  };
  try {
    await recordOperation({ ...operation, state: 'running' });
  } catch (error) {
    const spec = registry.get(request.commandId);
    return {
      operationId,
      commandId: request.commandId,
      origin: request.origin,
      command: spec?.command ?? '',
      cwd: spec ? registry.resolveCwd(spec) : registry.workspaceRoot,
      status: 'spawn_error',
      exitCode: null,
      stdout: '',
      stderr: '',
      startedAt: operation.startedAt,
      finishedAt: Date.now(),
      sandboxed: false,
      error: `ledger_io_error:${error instanceof Error ? error.message : String(error)}`,
    };
  }

  const outcome = await executeControlledCommand({ ...input, request: { ...request, operationId } });
  const { status } = outcome;
  const processOutcome = status === 'denied' || status === 'sandbox_unavailable' ? undefined : status;
  try {
    await recordOperation({
      ...operation,
      state: !processOutcome || status === 'spawn_error' ? 'failed' : 'unknown',
      finishedAt: outcome.finishedAt,
      ...(processOutcome ? { processOutcome } : {}),
      observedExitCode: outcome.exitCode,
    });
  } catch (error) {
    logger.query.warn(`[QueryEngine] Verification operation record failed after execution: ${String(error)}`);
  }
  return outcome;
}
