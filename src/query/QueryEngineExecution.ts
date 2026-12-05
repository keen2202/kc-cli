// Tool-call execution phase, extracted from QueryEngine (architecture 4e):
// parallel tool execution, file-modification tracking + undo journal (T3/H3)
// and runtime-control bookkeeping (harness-evolution T2/H2). JT-04 removed the
// implicit git auto-stage path.

import { v4 as uuidv4 } from 'uuid';
import type { AgentEvent } from '../state/types.js';
import type { AssistantMessage, ChatMessage, ToolResult } from '../core/conversation.js';
import type { QueryEngineEvent } from './protocol.js';
import type { ToolExecutor } from '../executors/toolExecutor.js';
import type { ToolUseContext } from '../tools/protocol.js';
import { buildPermissionContext } from '../permissions/engine.js';
import type { PermissionMode } from '../permissions/protocol.js';
import type { ConversationState } from './QueryEngineState.js';
import type { RuntimeControlHandler } from './QueryEngineRuntimeControl.js';
import type { FileOperationJournal } from '../state/file-operation-journal.js';
import type { ProgressTracker } from './QueryEngineTurnControl.js';
import type { JobLifecycle } from './JobLifecycle.js';
import type { JobBudgetGovernor } from './JobBudgetGovernor.js';
import { toolStartedEvent, toolCompletedEvent, toolFailedEvent } from './QueryEngineEvents.js';

/** Everything the execution phase needs from the engine, passed per call. */
export interface ExecutionDeps {
  conversation: ConversationState;
  toolExecutor: ToolExecutor;
  runtimeControl: RuntimeControlHandler;
  fileJournal: FileOperationJournal;
  modifiedFiles: Set<string>;
  progress: ProgressTracker;
  getTurnCount(): number;
  toolContext: ToolUseContext;
}

export async function* executeTurn(
  deps: Omit<ExecutionDeps, 'toolContext'>,
  job: JobLifecycle,
  budget: JobBudgetGovernor,
  getContext: () => Pick<ToolUseContext, 'cwd' | 'abortController'> & { permissionMode: PermissionMode },
): AsyncGenerator<QueryEngineEvent> {
  const { conversation, toolExecutor, fileJournal, modifiedFiles } = deps;
  const last = conversation.getLastMessage();
  const calls = last?.role === 'assistant' ? last.toolCalls ?? [] : [];
  // Capture baselines immediately before the first operation that might write.
  const mayMutate = calls.some(call => {
    const tool = toolExecutor.getTool(call.toolName);
    return !tool?.isReadOnly?.(call.input as never);
  });
  if (mayMutate) {
    await job.ensureGitBaseline();
    if (job.needsBaseline) await job.ensureBaseline();
  }

  const gitBaseline = job.deliveryBaseline;
  const { cwd, abortController, permissionMode } = getContext();
  yield* executeToolCalls({
    ...deps,
    toolContext: {
      cwd,
      abortController,
      permissions: buildPermissionContext({ cwd, permissionMode }),
      sandbox: toolExecutor.getSandboxManager(),
      env: toolExecutor.getExecutionEnv(),
      journal: fileJournal,
      ...(job.contract ? { jobContract: job.contract } : {}),
      jobModifiedFiles: [...modifiedFiles],
      ...(gitBaseline ? {
        jobPreexistingStagedFiles: [...gitBaseline.stagedFiles],
        jobBaselineCommit: gitBaseline.head,
      } : {}),
      ...(budget.ledger ? { budgetLeaseLedger: budget.ledger } : {}),
      ...(budget.priceProfile ? { budgetPriceProfile: budget.priceProfile } : {}),
    },
  });
}

/**
 * Execute the tool calls of the latest assistant message: hard-mode retry
 * rejection, parallel execution, modification/journal/auto-stage tracking,
 * and tool-result message appending.
 */
export async function* executeToolCalls(deps: ExecutionDeps): AsyncGenerator<QueryEngineEvent> {
  const lastMsg = deps.conversation.getLastMessage();
  if (!lastMsg || lastMsg.role !== 'assistant') return;

  const assistantMsg = lastMsg as AssistantMessage;
  const toolCalls = assistantMsg.toolCalls || [];

  for (const tc of toolCalls) {
    yield toolStartedEvent(tc);
  }

  // harness-evolution T2 (H2): hard-mode retry-discipline gate — identical
  // calls that already exhausted their failure budget are rejected without
  // executing (synthetic error result). No-op unless the policy enables it.
  const rejectedResults = new Map<string, ToolResult>();
  const executableCalls = toolCalls.filter(tc => {
    const rejection = deps.runtimeControl.checkHardReject(tc.toolName, tc.input);
    if (rejection) {
      rejectedResults.set(tc.id, { toolCallId: tc.id, output: rejection, isError: true });
      return false;
    }
    return true;
  });

  // Stream per-tool completion events as each tool settles (UI shows the
  // individual card finishing while the rest of the batch still runs). The
  // callback cannot yield, so events queue up and the generator drains them;
  // conversation/journal bookkeeping below still runs afterwards in the
  // original call order.
  const streamedEvents = new Set<string>();
  const pendingEvents: AgentEvent[] = [];
  let notify: (() => void) | null = null;
  const onSettled = (toolCallId: string, result: ToolResult | Error): void => {
    const toolCall = toolCalls.find(tc => tc.id === toolCallId);
    if (!toolCall) return;
    streamedEvents.add(toolCallId);
    pendingEvents.push(
      result instanceof Error
        ? toolFailedEvent(toolCall, result)
        : result.isError
          ? toolFailedEvent(toolCall, new Error(result.output))
          : toolCompletedEvent(toolCall, result as ToolResult),
    );
    notify?.();
  };

  const resultsPromise = deps.toolExecutor.executeParallel(
    executableCalls,
    deps.toolContext,
    onSettled,
  );
  let executionDone = false;
  resultsPromise.then(() => { executionDone = true; notify?.(); })
    .catch(() => { executionDone = true; notify?.(); });
  while (!executionDone || pendingEvents.length > 0) {
    if (pendingEvents.length > 0) {
      yield pendingEvents.shift()!;
      continue;
    }
    await new Promise<void>((resolve) => { notify = resolve; });
  }
  notify = null;

  const results = await resultsPromise;
  for (const [toolCallId, rejected] of rejectedResults) {
    results.set(toolCallId, rejected);
  }

  for (const [toolCallId, result] of results) {
    const toolCall = toolCalls.find(tc => tc.id === toolCallId);
    if (!toolCall) continue;

    // Track file modifications for incremental memory and patch guarantee
    if (!(result instanceof Error) && !result.isError) {
      const toolName = toolCall.toolName;
      if (toolName === 'FileWrite' || toolName === 'FileEdit') {
        const metadata = (result as ToolResult).metadata as Record<string, unknown> | undefined;
        const filePath = (metadata?.path || metadata?.file_path) as string | undefined;
        if (filePath) {
          deps.modifiedFiles.add(filePath);
          deps.progress.lastModifiedTurn = deps.getTurnCount();
          // T3 (H3): record the mutation in the session undo journal so the
          // FileRestore tool can revert it. old/new content + backupPath are
          // supplied by the T2 atomic-write metadata.
          deps.fileJournal.record({
            filePath,
            operation: toolName === 'FileWrite' ? 'write' : 'edit',
            oldContent: (metadata?.oldContent ?? null) as string | null,
            newContent: (metadata?.newContent ?? null) as string | null,
            backupPath: (metadata?.backupPath ?? null) as string | null,
            turn: deps.getTurnCount(),
          });
          // JT-04: no implicit `git add` / commit. The user's index/HEAD stay
          // untouched; explicit delivery goes through the Git tool.
        }
      }
    }

    // Completion/failure events were already streamed per tool as they
    // settled; only leftovers (hard-rejected synthetic errors) emit here.
    if (!streamedEvents.has(toolCallId)) {
      if (result instanceof Error) {
        yield toolFailedEvent(toolCall, result);
      } else if (result.isError) {
        yield toolFailedEvent(toolCall, new Error(result.output));
      } else {
        yield toolCompletedEvent(toolCall, result as ToolResult);
      }
    }

    // harness-evolution T2 (H2): repeated-failure context is appended to the
    // error output text (active regardless of the policy switch), then the
    // outcome is recorded for retry-discipline / cap tracking.
    const isErrorResult = result instanceof Error || result.isError === true;
    const repeatContext = isErrorResult
      ? deps.runtimeControl.getRepeatedFailureContext(toolCall.toolName, toolCall.input)
      : null;
    deps.runtimeControl.recordToolResult(toolCall.toolName, toolCall.input, isErrorResult);
    const errorSuffix = repeatContext ? `\n\n${repeatContext}` : '';

    // Add tool result as message. Always preserve toolCallId so the tool
    // message can be paired with the originating assistant tool_call — an
    // Error result would otherwise drop it and break the OpenAI contract.
    const toolResultMsg: ChatMessage = {
      id: uuidv4(),
      role: 'tool',
      content: (result instanceof Error ? result.message : (result as ToolResult).output) + errorSuffix,
      toolResults: [
        result instanceof Error
          ? { toolCallId, output: result.message + errorSuffix, isError: true }
          : errorSuffix
            ? { ...(result as ToolResult), output: (result as ToolResult).output + errorSuffix }
            : (result as ToolResult),
      ],
      timestamp: Date.now(),
    };
    deps.conversation.addMessage(toolResultMsg);
  }

  // harness-evolution T2 (H2): turn composition feeds the exploration-loop breaker.
  deps.runtimeControl.recordTurn(toolCalls.map(tc => tc.toolName));
}
