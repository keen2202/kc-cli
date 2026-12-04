// Shared controlled-operation executor (JT-03).
//
// This module owns the timeout / cancellation / process-outcome mechanics for
// one tool operation. Policy (permissions, job scope, hooks) stays in
// ToolExecutor; the point of the split is that every caller gets the same
// structured outcome instead of inferring status from display text.
//
// Deadline/abort mechanics come from execution/kernel.ts (refactor P2/T15),
// which is shared with the verification-command path. What remains here is the
// tool-specific part: building the ToolUseContext for the call and shaping the
// ToolResult.

import { randomUUID } from 'node:crypto';
import type { ExecutionEnv } from '../services/execution-env.js';
import type {
  SandboxManagerLike,
  ToolDefinition,
  ToolResult,
  ToolUseContext,
  UserInteractionHandler,
} from '../tools/protocol.js';
import { runWithinDeadline } from '../execution/kernel.js';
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

  const parentSignal = context.abortController?.signal;

  // Pre-abort is distinct from mid-flight cancellation: the tool never ran, and
  // callers/logs rely on that wording.
  if (parentSignal?.aborted === true) {
    return finish('cancelled', {
      toolCallId,
      output: `Tool '${request.toolName}' was cancelled before it started`,
      isError: true,
    });
  }

  const timeoutMessage = `Tool '${request.toolName}' timed out after ${request.timeoutMs / 1000}s`;

  const settled = await runWithinDeadline(
    { timeoutMs: request.timeoutMs, parentSignal, timeoutMessage },
    (controller) =>
      tool.call(input.input, {
        ...context,
        abortController: controller,
        ...(input.sandbox ? { sandbox: input.sandbox } : {}),
        env: input.env ?? context.env,
        ...(input.interaction ? { interaction: input.interaction } : {}),
      }),
  );

  switch (settled.kind) {
    case 'timeout':
      return finish('timed_out', {
        toolCallId,
        output: timeoutMessage,
        isError: true,
        timedOut: true,
      });

    case 'cancelled':
      return finish('cancelled', {
        toolCallId,
        output: `Tool '${request.toolName}' was cancelled`,
        isError: true,
      });

    case 'error':
      return finish('spawn_error', null, settled.error);

    case 'completed': {
      const result = settled.value as ToolResult;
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
    }
  }
}
