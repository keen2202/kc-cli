// Shared controlled-operation protocol (JT-03).
//
// Tool execution and verification execution share this shape so a timeout,
// cancellation, spawn failure and success are distinguishable without parsing
// display text. The concrete executor owns timeout/abort handling; callers own
// permission/scope/hook policy.

import type { ToolResult } from '../tools/protocol.js';

/** Terminal outcome of one controlled operation. */
export type OperationStatus = 'completed' | 'timed_out' | 'cancelled' | 'spawn_error';

/** Why the operation was requested (audit only; never an allow exemption). */
export type OperationOrigin = 'tool' | 'verification';

export interface OperationRequest {
  operationId: string;
  toolName: string;
  origin: OperationOrigin;
  /** Timeout in milliseconds. */
  timeoutMs: number;
  toolCallId?: string;
}

export interface OperationOutcome {
  operationId: string;
  toolName: string;
  status: OperationStatus;
  toolCallId: string;
  /** Present only for `completed`. */
  result: ToolResult | null;
  /** Present for `spawn_error`; timed-out/cancelled carry a reason in `result`. */
  error: Error | null;
  startedAt: number;
  finishedAt: number;
}
