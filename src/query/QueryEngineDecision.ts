// Exit-gate decision phase, extracted from QueryEngine (architecture 4e).
// Owns the per-query retry budgets (zero-patch / verification / type-check)
// and the last pre-exit verification gate outcomes consumed by the completion report.

import { logger } from '../services/infra/index.js';
import type { AgentEvent } from '../state/types.js';
import { KCError } from '../utils/errors.js';
import type {
  AssistantMessage,
  ChatMessage,
} from '../core/conversation.js';
import type {
  JobIntent,
  PatchExpectation,
} from '../core/job.js';
import type {
  PatchGuaranteeConfig,
  QueryEngineConfig,
} from './protocol.js';
import type { JobLifecycle } from './JobLifecycle.js';
import type { ConversationState } from './QueryEngineState.js';
import {
  verifyBeforeExit,
  verifyTypeCheckBeforeExit,
  extractFailToPassTests,
  toTypeCheckGateReport,
  toTestGateReport,
} from './QueryEngineVerification.js';
import type { VerificationGateReport } from './completion-report.js';

interface TurnDecisionDeps {
  config: Pick<QueryEngineConfig, 'minTurns' | 'patchGuarantee'>;
  job: JobLifecycle;
  decision: DecisionGates;
  conversation: ConversationState;
  conversational: boolean;
  modifiedFiles: ReadonlySet<string>;
  cwd: string;
  failToPass?: readonly string[];
  getAbortSignal(): AbortSignal;
  steer(message: string): void;
  drainFollowUps(): ChatMessage[];
}

/** Choose the next state after streaming and emit the exit-gate events in order. */
export async function* decideAfterStreaming(
  deps: TurnDecisionDeps,
  turnCount: number,
  maxTurns: number,
): AsyncGenerator<AgentEvent, 'executing' | 'streaming' | 'completed'> {
  const { config, job, decision, conversation, modifiedFiles } = deps;
  let hasTools = false;
  if (turnCount >= maxTurns) {
    job.terminalStopReason = 'max_turns';
    yield {
      type: 'agent:text_delta',
      text: '\n[Turn limit reached — completing]\n',
      timestamp: Date.now(),
    };
  } else {
    hasTools = await decision.decide({
      turnCount,
      minTurns: config.minTurns || 0,
      conversational: deps.conversational,
      intent: job.contract?.intent,
      patchExpectation: job.contract?.patchExpectation,
      cwd: deps.cwd,
      failToPass: deps.failToPass,
      modifiedFilesCount: modifiedFiles.size,
      patchGuarantee: config.patchGuarantee,
      getLastMessage: () => conversation.getLastMessage(),
      getMessages: () => conversation.getMessages(),
      steer: deps.steer,
      addMessage: (message) => conversation.addMessage(message),
    });
  }
  if (hasTools) return 'executing';

  const zeroPatchError = decision.zeroPatchExhaustedEvent(modifiedFiles.size, config.patchGuarantee);
  if (zeroPatchError) {
    job.terminalStopReason = 'verification_missing';
    yield zeroPatchError;
  }

  const followUps = deps.drainFollowUps();
  if (followUps.length > 0) {
    for (const message of followUps) conversation.addMessage(message);
    return 'streaming';
  }

  if (job.terminalStopReason === null) {
    const retryMessage = await job.verificationRetryMessage(deps.getAbortSignal());
    if (retryMessage) {
      conversation.addMessage({
        id: `required_check_failed_${Date.now()}`,
        role: 'user',
        content: retryMessage,
        timestamp: Date.now(),
      });
      return 'streaming';
    }
  }
  return 'completed';
}

/** Everything the deciding phase needs from the engine, passed per call. */
export interface DecisionContext {
  turnCount: number;
  minTurns: number;
  /** Conversational-query exemption (greetings/small talk skip the gates). */
  conversational: boolean;
  /** JT-02: job intent; defaults preserve pre-contract behavior. */
  intent?: JobIntent;
  /** JT-02: only must_change requires a net patch. Defaults to must_change. */
  patchExpectation?: PatchExpectation;
  cwd: string;
  failToPass?: readonly string[];
  modifiedFilesCount: number;
  patchGuarantee?: PatchGuaranteeConfig;
  getLastMessage(): ChatMessage | undefined;
  getMessages(): ChatMessage[];
  steer(message: string): void;
  addMessage(message: ChatMessage): void;
}

/**
 * Pre-exit gates for the query loop's 'deciding' state: anti-abandonment,
 * zero-patch detection (B1) and pre-exit type-check /
 * test verification (B2/B3). `decide()` returns true when the agent must
 * continue (tool calls pending or a gate forced continuation).
 */
export class DecisionGates {
  /** Zero-patch steer count — read by the loop's exhaustion check. */
  zeroPatchRetries = 0;
  private verificationRetries = 0;
  private typeCheckRetries = 0;

  // T7 (M2): last pre-exit verification gate outcomes, captured so the
  // completion report reflects the final type-check / test result at exit.
  lastTypeCheckGate: VerificationGateReport | null = null;
  lastTestGate: VerificationGateReport | null = null;

  /**
   * Fresh retry budget per user query. Without this, zero-patch / verification
   * retry counters accumulate across queries and a few plain Q&A turns exhaust
   * the budget, poisoning every subsequent query with model_no_patch.
   */
  reset(): void {
    this.zeroPatchRetries = 0;
    this.verificationRetries = 0;
    this.typeCheckRetries = 0;
    this.lastTypeCheckGate = null;
    this.lastTestGate = null;
  }

  zeroPatchExhaustedEvent(modifiedFilesCount: number, config?: PatchGuaranteeConfig): AgentEvent | null {
    if (this.zeroPatchRetries <= 0 || modifiedFilesCount !== 0) return null;
    if (this.zeroPatchRetries < (config?.maxZeroPatchRetries ?? 3)) return null;
    if (config?.failOnZeroPatch) {
      return {
        type: 'agent:error',
        error: new KCError(
          'model_no_patch',
          'Agent exited without modifying any files after exhausting zero-patch retries',
          { zeroPatchRetries: this.zeroPatchRetries },
        ),
        recoverable: false,
        timestamp: Date.now(),
      };
    }
    logger.query.warn(
      `[QueryEngine] Zero-patch retries exhausted (${this.zeroPatchRetries}) — completing without patch (failOnZeroPatch disabled)`
    );
    return null;
  }

  async decide(ctx: DecisionContext): Promise<boolean> {
    // JT-02: only a must_change contract treats an early no-tool exit as an
    // abandonment. Read-only/validate jobs are allowed to finish once they
    // have an answer; minTurns remains a prompt/budget hint, not an edit gate.
    const patchExpectation = ctx.patchExpectation ?? 'must_change';

    const lastMsg = ctx.getLastMessage();
    if (!lastMsg || lastMsg.role !== 'assistant') {
      // P1: If below minTurns, force continuation (must_change task queries only)
      if (ctx.turnCount < ctx.minTurns && !ctx.conversational && patchExpectation === 'must_change') {
        return true; // Force agent to continue
      }
      return false;
    }

    const assistantMsg = lastMsg as AssistantMessage;
    const hasToolCalls = !!(assistantMsg.toolCalls && assistantMsg.toolCalls.length > 0);

    // Conversational queries complete as soon as the model answers without
    // tools: no anti-abandonment, no zero-patch steer, no exit verification.
    if (ctx.conversational && !hasToolCalls) {
      return false;
    }

    // P1: Anti-abandonment — force continuation only when the contract requires
    // a change but the agent has not yet produced one.
    if (!hasToolCalls && ctx.turnCount < ctx.minTurns && patchExpectation === 'must_change') {
      logger.query.info(`[QueryEngine] Anti-abandonment: turn ${ctx.turnCount} < minTurns ${ctx.minTurns}, forcing continuation`);
      return true; // Force agent to continue
    }

    const pgConfig = resolvePatchGuarantee(ctx.patchGuarantee);
    if (patchExpectation === 'must_change' && !hasToolCalls) {
      if (!pgConfig.enabled) return false;
      if (ctx.modifiedFilesCount === 0) return this.requestPatch(ctx, pgConfig.maxZeroPatchRetries);
    }

    if (ctx.modifiedFilesCount > 0 && await this.runExitVerification(ctx, pgConfig, hasToolCalls)) {
      return true;
    }
    return hasToolCalls;
  }

  private requestPatch(ctx: DecisionContext, maxRetries: number): boolean {
    if (this.zeroPatchRetries < maxRetries) {
      this.zeroPatchRetries++;
      const remaining = maxRetries - this.zeroPatchRetries;
      const steerMsg = [
        '## PATCH REQUIRED',
        '',
        `You are about to exit but have modified ZERO files. Retry ${this.zeroPatchRetries}/${maxRetries}.`,
        '',
        'Before giving up, verify:',
        '1. Did you run the FAIL_TO_PASS tests? What exact error do they show?',
        '2. Did you read the source files related to those errors?',
        '3. Form a specific hypothesis and make at least one edit.',
        '',
        `You have ${remaining} more retry attempt(s) before this session is marked as failed.`,
      ].join('\n');

      logger.query.warn(`[QueryEngine] Zero-patch detection: retry ${this.zeroPatchRetries}/${maxRetries}`);
      ctx.steer(steerMsg);

      return true; // Force continuation
    }

    // Retries exhausted — emit structured error
    logger.query.error('[QueryEngine] Zero-patch retries exhausted — model_no_patch');
    return false; // Let the state machine handle the error
  }

  private async runExitVerification(
    ctx: DecisionContext,
    pgConfig: PatchGuaranteeConfig,
    hasToolCalls: boolean,
  ): Promise<boolean> {
    // B3: Pre-exit type-check verification. Gated on exit intent (no pending
    // tool calls) so `tsc`/`mypy` don't run on every mid-task turn. Unlike
    // test verification, this does not require FAIL_TO_PASS test names.
    if (!hasToolCalls && pgConfig.enabled && pgConfig.typeCheck
        && this.typeCheckRetries < pgConfig.maxTypeCheckRetries) {
      const tcResult = await verifyTypeCheckBeforeExit(pgConfig, ctx.cwd);
      // T7 (M2): capture the gate outcome for the completion report.
      this.lastTypeCheckGate = toTypeCheckGateReport(tcResult, pgConfig, ctx.cwd);

      if (!tcResult.canExit &&
          (tcResult.reason === 'typecheck_fail' || tcResult.reason === 'typecheck_infra_error')) {
        this.typeCheckRetries++;
        const isInfra = tcResult.reason === 'typecheck_infra_error';
        const steerMsg = [
          `## ${isInfra ? 'TYPE-CHECK COULD NOT RUN' : 'TYPE-CHECK FAILED'} (${this.typeCheckRetries}/${pgConfig.maxTypeCheckRetries})`,
          '',
          isInfra
            ? 'The type-check command could not be executed:'
            : 'Your changes do not pass type/compile checking:',
          '```',
          tcResult.failures || '(no output captured)',
          '```',
          isInfra
            ? 'Ensure the type-check toolchain is available before exiting.'
            : 'Please fix these type errors before exiting.',
        ].join('\n');

        ctx.steer(steerMsg);
        ctx.addMessage({
          id: `typecheck_failed_${Date.now()}`,
          role: 'user',
          content: steerMsg,
          timestamp: Date.now(),
        });

        return true; // Force continuation
      } else if (tcResult.canExit && tcResult.reason === 'typecheck_pass') {
        logger.query.info('[QueryEngine] Pre-exit type-check: passed');
      }
    }

    // B2: Pre-exit test verification
    const testNames = extractFailToPassTests(ctx.getMessages(), ctx.failToPass);
    if (pgConfig.enabled && testNames.length > 0 && this.verificationRetries < pgConfig.maxVerificationRetries) {
      const result = await verifyBeforeExit(testNames, pgConfig, ctx.cwd);
      // T7 (M2): capture the gate outcome for the completion report.
      this.lastTestGate = toTestGateReport(result, pgConfig);

      if (!result.canExit && result.reason === 'tests_fail') {
        this.verificationRetries++;
        const failures = (result.failures || []).join('\n\n');
        const steerMsg = [
          `## VERIFICATION FAILED (${this.verificationRetries}/${pgConfig.maxVerificationRetries})`,
          '',
          'The following tests still do not pass:',
          '```',
          failures,
          '```',
          'Please fix these issues before exiting.',
        ].join('\n');

        ctx.steer(steerMsg);
        ctx.addMessage({
          id: `verification_failed_${Date.now()}`,
          role: 'user',
          content: steerMsg,
          timestamp: Date.now(),
        });

        return true; // Force continuation
      } else if (result.canExit && result.reason === 'tests_pass') {
        logger.query.info('[QueryEngine] Pre-exit verification: all tests pass');
      }
    }
    return false;
  }
}

function resolvePatchGuarantee(config: PatchGuaranteeConfig | undefined): PatchGuaranteeConfig {
  return {
    enabled: config?.enabled ?? true,
    maxZeroPatchRetries: config?.maxZeroPatchRetries ?? 3,
    maxVerificationRetries: config?.maxVerificationRetries ?? 2,
    verificationTimeout: config?.verificationTimeout ?? 60,
    testCommand: config?.testCommand ?? 'pytest {test_names} -x',
    typeCheck: config?.typeCheck ?? true,
    typeCheckCommand: config?.typeCheckCommand ?? '',
    maxTypeCheckRetries: config?.maxTypeCheckRetries ?? 2,
    typeCheckStrict: config?.typeCheckStrict ?? false,
  };
}
