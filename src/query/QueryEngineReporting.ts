import * as path from 'node:path';
import { v4 as uuidv4 } from 'uuid';
import type { JobOutcome } from '../core/job.js';
import type { ExperimentRuntime } from '../experiments/protocol.js';
import { executePostTurnHooks } from '../hooks/postTurnHooks.js';
import type { BudgetEnforcer, UsageAccounting } from '../services/budget/index.js';
import { queryOperationAudit } from '../services/observability/index.js';
import type { FileOperationJournal } from '../state/file-operation-journal.js';
import type { ObservableStateStore } from '../state/store.js';
import type { AgentEvent } from '../state/types.js';
import { buildAcceptanceReport, skippedGate, writeAcceptanceReport } from './completion-report.js';
import type { DecisionGates } from './QueryEngineDecision.js';
import type { ConversationState } from './QueryEngineState.js';

interface QueryReportingDeps {
  conversation: ConversationState;
  stateStore: ObservableStateStore;
  modifiedFiles: ReadonlySet<string>;
  fileJournal: FileOperationJournal;
  decision: DecisionGates;
  budgetEnforcer: BudgetEnforcer;
  usageAccounting: UsageAccounting;
  experimentRuntime: ExperimentRuntime | null;
  getSessionContext(): { sessionId: string; cwd: string };
  systemPrompt(): string | undefined;
}

/** Builds completion reports and dispatches best-effort post-turn work. */
export class QueryEngineReporting {
  constructor(private readonly deps: QueryReportingDeps) {}

  /**
   * T11: persist RunOutcome for experiment canary metrics. Never throws.
   * Fields stay summary-only (no messages, tool dumps, or secrets).
   */
  async recordExperimentOutcome(success: boolean): Promise<void> {
    const { experimentRuntime } = this.deps;
    if (!experimentRuntime) return;
    try {
      const usage = this.deps.budgetEnforcer.getSessionUsage();
      const patchFiles = [...this.deps.modifiedFiles].map(p => {
        try {
          return path.relative(this.deps.getSessionContext().cwd, p);
        } catch {
          return p;
        }
      });
      await experimentRuntime.recordRunOutcome({
        runId: uuidv4(),
        sessionId: this.getReportSessionId(),
        taskId: process.env.KC_EXPERIMENT_TASK_ID || this.getReportSessionId(),
        artifactAssignments: [...experimentRuntime.getAssignments()],
        success,
        verified:
          success &&
          this.deps.decision.lastTypeCheckGate?.result === 'pass' &&
          this.deps.decision.lastTestGate?.result !== 'fail',
        patchFiles,
        verificationCommand: this.deps.decision.lastTypeCheckGate?.command ?? undefined,
        verificationExitCode:
          this.deps.decision.lastTypeCheckGate?.result === 'pass'
            ? 0
            : this.deps.decision.lastTypeCheckGate?.ran
              ? 1
              : undefined,
        turns: this.deps.conversation.getMessages().filter(m => m.role === 'assistant').length,
        noPatch: patchFiles.length === 0,
        costUsd: usage.costUsd,
        errorCode: success ? undefined : 'query_error',
        timestamp: Date.now(),
      });
    } catch {
      /* best-effort; never block completion */
    }
  }

  /**
   * Dispatch post-turn hooks (fire-and-forget): plugin postTurn hooks and the
   * T8 failure-signature → memory bridging hook run off this path; hook errors
   * never affect query completion.
   */
  dispatchPostTurnHooks(): void {
    void executePostTurnHooks({
      messages: this.deps.conversation.getMessages(),
      systemPrompt: this.deps.systemPrompt() ?? '',
      state: this.deps.stateStore.get(),
      querySource: 'query-engine',
    });
  }

  /**
   * T7 (M2): build the task-completion acceptance report from already-tracked
   * signals (no extra LLM call) and attach it to the `agent:complete` event.
   * Best-effort disk persistence to `.kc-cli/reports/` is fire-and-forget.
   */
  createCompleteEvent(turnCount: number, outcome?: JobOutcome | null): AgentEvent {
    let report: ReturnType<typeof buildAcceptanceReport> | undefined;
    try {
      const sessionId = this.getReportSessionId();
      const usage = this.deps.budgetEnforcer.getSessionUsage();
      const usageTotals = this.deps.usageAccounting.getTotals();
      report = buildAcceptanceReport({
        sessionId,
        turnCount,
        modifiedFiles: Array.from(this.deps.modifiedFiles),
        journalEntries: this.deps.fileJournal.list(),
        typeCheck: this.deps.decision.lastTypeCheckGate ?? skippedGate(),
        tests: this.deps.decision.lastTestGate ?? skippedGate(),
        auditEntries: queryOperationAudit({ sessionId }),
        tokens: {
          inputTokens: usageTotals.records > 0 ? usageTotals.inputTokens : 0,
          outputTokens: usageTotals.records > 0 ? usageTotals.outputTokens : 0,
          totalTokens: usageTotals.records > 0 ? usageTotals.totalTokens : usage.tokens,
        },
        assignments: this.deps.experimentRuntime
          ? [...this.deps.experimentRuntime.getAssignments()]
          : undefined,
      });
      // Optional persistence — never blocks or fails completion.
      void writeAcceptanceReport(report, this.deps.getSessionContext().cwd);
    } catch {
      report = undefined;
    }
    return {
      type: 'agent:complete',
      timestamp: Date.now(),
      ...(report ? { report } : {}),
      ...(outcome ? { outcome } : {}),
    };
  }

  /** Resolve the session ID for the report, defaulting when state is absent. */
  private getReportSessionId(): string {
    try {
      return this.deps.getSessionContext().sessionId;
    } catch {
      return this.deps.stateStore.get().sessionId ?? 'unknown';
    }
  }
}
