// Permission decision constructors.
//
// Every tool hand-wrote the same `{ behavior, updatedInput, decisionReason }`
// literal — ten copies of one contract, with the reason string typed out each
// time (refactor F3). The shape is not free-form: the engine switches on
// `decisionReason.type` (see permissions/engine.ts) and the UI renders
// `message`, so a typo silently changes a security decision.
//
// These constructors are the single place that shape is produced. They are pure
// data builders: policy (when to allow, ask or deny) stays in each tool and in
// the engine.

import type {
  PermissionAllowDecision,
  PermissionAskDecision,
  PermissionDenyDecision,
  PermissionPassthrough,
} from './protocol.js';

export interface DecisionReason {
  type: string;
  reason: string;
}

/** Allow the call, optionally carrying the (possibly rewritten) input. */
function allowDecision(
  input: Record<string, unknown>,
  reason?: DecisionReason,
): PermissionAllowDecision {
  return {
    behavior: 'allow',
    updatedInput: input,
    ...(reason ? { decisionReason: reason } : { decisionReason: { type: 'allow', reason: 'Allowed' } }),
  };
}

/** Allow a provably read-only call, recording why it was auto-approved. */
export function allowReadonly(
  input: Record<string, unknown>,
  reason: string,
): PermissionAllowDecision {
  return allowDecision(input, { type: 'readonly', reason });
}

/** Ask the operator before running. `message` is what the approval UI shows. */
export function askDecision(message: string, reason?: DecisionReason): PermissionAskDecision {
  return {
    behavior: 'ask',
    message,
    ...(reason ? { decisionReason: reason } : {}),
  };
}

/** Refuse the call with an operator-facing reason. */
export function denyDecision(message: string, reason?: DecisionReason): PermissionDenyDecision {
  return {
    behavior: 'deny',
    message,
    ...(reason ? { decisionReason: reason } : {}),
  };
}

/** Defer to the engine's own rules (used by tools with no bespoke policy). */
export function passthroughDecision(message = 'No permission check defined'): PermissionPassthrough {
  return { behavior: 'passthrough', message };
}
