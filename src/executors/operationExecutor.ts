// Shared controlled-operation executor (JT-03).
//
// This module owns the timeout / cancellation / process-outcome mechanics for
// one tool operation. Policy (permissions, job scope, hooks) stays in
// ToolExecutor; the point of the split is that every caller gets the same
// structured outcome instead of inferring status from display text.

import { randomUUID } from 'node:crypto';
import type { ExecutionEnv } from '../services/execution-env.js';
import type {
  SandboxManagerLike,
  ToolDefinition,
  ToolResult,
  ToolUseContext,
  UserInteractionHandler,
} from '../tools/protocol.js';
import type { OperationOutcome, OperationRequest } from './protocol.js';

export interface ExecuteOperationInput {
  tool: ToolDefinition;
  input: Record<string, unknown>;
  context: ToolUseContext;
  request: OperationRequest;
  sandbox?: SandboxManagerLike;
  env?: ExecutionEnv;
  interaction?: UserInteractionHandler;
}

/**
 * Execute one tool operation under a timeout and the caller's abort signal.
 * Never throws for timeout/cancellation: those are structured outcomes.
 * A thrown tool error is returned as `spawn_error` for the caller to map to
 * the legacy error path.
 */
export async function executeOperation(input: ExecuteOperationInput): Promise<OperationOutcome> {
  const { tool, context, request } = input;
  const toolCallId = request.toolCallId ?? '';
  const operationId = request.operationId || `op-${randomUUID()}`;
  const startedAt = Date.now();

  const finish = (
    status: OperationOutcome['status'],
    result: ToolResult | null,
    error: Error | null = null,
  ): OperationOutcome => ({
    operationId,
    toolName: request.toolName,
    status,
    toolCallId,
    result,
    error,
    startedAt,
    finishedAt: Date.now(),
  });

  const toolAbortController = new AbortController();
  let timedOut = false;
  let cancelled = context.abortController?.signal.aborted === true;
  let rejectCancellation: ((reason?: unknown) => void) | undefined;
  const cancellationPromise = new Promise<never>((_, reject) => {
    rejectCancellation = reject;
  });

  const onParentAbort = (): void => {
    cancelled = true;
    const reason = context.abortController?.signal.reason;
    toolAbortController.abort(reason);
    rejectCancellation?.(reason);
  };
  context.abortController?.signal.addEventListener('abort', onParentAbort, { once: true });

  if (cancelled) {
    context.abortController?.signal.removeEventListener('abort', onParentAbort);
    return finish('cancelled', {
      toolCallId,
      output: `Tool '${request.toolName}' was cancelled before it started`,
      isError: true,
    });
  }

  const timeoutError = new Error(
    `Tool '${request.toolName}' timed out after ${request.timeoutMs / 1000}s`,
  );
  let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<never>((_, reject) => {
    timeoutHandle = setTimeout(() => {
      timedOut = true;
      toolAbortController.abort(timeoutError);
      reject(timeoutError);
    }, request.timeoutMs);
  });

  try {
    const execPromise = tool.call(input.input, {
      ...context,
      abortController: toolAbortController,
      ...(input.sandbox ? { sandbox: input.sandbox } : {}),
      env: input.env ?? context.env,
      ...(input.interaction ? { interaction: input.interaction } : {}),
    });

    // Tools that ignore their abort signal must not keep the operation boundary
    // waiting forever. The status is still `cancelled`; the tool receives the
    // aborted controller so a well-behaved implementation can stop its work.
    const result = (await Promise.race([
      execPromise,
      timeoutPromise,
      cancellationPromise,
    ])) as ToolResult;

    if (timedOut) {
      return finish('timed_out', {
        toolCallId,
        output: timeoutError.message,
        isError: true,
        timedOut: true,
      });
    }
    if (cancelled) {
      return finish('cancelled', {
        toolCallId,
        output: `Tool '${request.toolName}' was cancelled`,
        isError: true,
      });
    }

    return finish('completed', {
      toolCallId,
      output: result.output ?? '',
      isError: result.isError || false,
      // Preserve the tool's own metadata/message so the journal, audit log and
      // final report consume the same observed facts.
      ...(result.metadata !== undefined ? { metadata: result.metadata } : {}),
      ...(result.message !== undefined ? { message: result.message } : {}),
      ...(result.timedOut !== undefined ? { timedOut: result.timedOut } : {}),
    });
  } catch (error) {
    const err = error instanceof Error ? error : new Error(String(error));
    if (timedOut) {
      return finish('timed_out', {
        toolCallId,
        output: timeoutError.message,
        isError: true,
        timedOut: true,
      });
    }
    if (cancelled) {
      return finish('cancelled', {
        toolCallId,
        output: `Tool '${request.toolName}' was cancelled`,
        isError: true,
      });
    }
    return finish('spawn_error', null, err);
  } finally {
    if (timeoutHandle !== undefined) clearTimeout(timeoutHandle);
    context.abortController?.signal.removeEventListener('abort', onParentAbort);
  }
}
