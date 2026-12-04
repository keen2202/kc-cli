// Event type normalization for UI consumption.
// Handles the AgentEvent / StreamEvent discriminated union correctly
// by mapping agent:-prefixed event types to their canonical UI event type.
// This avoids the inline regex hack previously used in App.ts handleEvent.

import type { AgentEvent } from '../state/types.js';
import type { StreamEvent } from '../core/events.js';

const AGENT_PREFIX_MAP = {
  'agent:text_delta': 'text_delta',
  'agent:thinking_delta': 'thinking_delta',
  'agent:turn_complete': 'turn_complete',
  'agent:tool_started': 'tool_started',
  'agent:tool_completed': 'tool_completed',
  'agent:tool_failed': 'tool_failed',
  'agent:tool_permission_denied': 'tool_permission_denied',
  'agent:subagent_spawned': 'subagent_spawned',
  'agent:subagent_completed': 'subagent_completed',
  'agent:subagent_failed': 'subagent_failed',
  'agent:subagent_cancelled': 'subagent_cancelled',
  'agent:subagent_timed_out': 'subagent_timed_out',
  'agent:cache_status': 'cache_status',
  'agent:steered': 'steered',
  'agent:token_usage': 'token_usage',
  'agent:error': 'error',
  'agent:summary_requested': 'summary_requested',
  'agent:summary_response': 'summary_response',
  'agent:planning_decision': 'planning_decision',
  'agent:patch_guarantee': 'patch_guarantee',
  // JT-06: terminal, versioned job result (succeeded/unverified/unresolved/…).
  'agent:job_outcome': 'job_outcome',
  'agent:inter_agent_message': 'inter_agent_message',
} as const;

type UIEvent = AgentEvent | StreamEvent;
type EventName<T extends UIEvent['type']> =
  T extends keyof typeof AGENT_PREFIX_MAP ? typeof AGENT_PREFIX_MAP[T] : T;
export type CanonicalEventType = EventName<UIEvent['type']>;
type Normalized<E extends UIEvent> = E extends UIEvent ? { type: EventName<E['type']>; raw: E } : never;
export type NormalizedUIEvent = Normalized<UIEvent>;

/** Keep the discriminant and its payload paired, including provider events with no alias. */
export function normalizeUIEvent(event: UIEvent): NormalizedUIEvent {
  const aliases: Partial<Record<UIEvent['type'], CanonicalEventType>> = AGENT_PREFIX_MAP;
  return { type: aliases[event.type] ?? event.type, raw: event } as NormalizedUIEvent;
}

/**
 * Check if an event type is agent:-prefixed.
 */
export function isAgentPrefixed(type: string): boolean {
  return type.startsWith('agent:');
}
