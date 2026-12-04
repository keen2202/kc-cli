// Conversation data contracts.
//
// These types are the shared kernel: a message produced by the query loop is
// stored by the state layer, persisted by the memory layer, streamed through
// the API layer and rendered by the UI. They used to live in
// query/protocol.ts, which made every one of those layers import the feature
// module and produced ~20 of the repository's import cycles
// (docs/specs/refactor-2026-12-spec.md, finding F1).
//
// Rule: this module imports nothing from src/ except core/tool-result.ts.

import type { ToolResult as ToolResultGeneric } from './tool-result.js';

/**
 * Tool result as carried inside a conversation message: string output, because
 * messages are serialized, logged and replayed.
 */
export type ToolResult = ToolResultGeneric<string>;

export type Role = 'user' | 'assistant' | 'system' | 'tool';

export interface Message {
  id: string;
  role: Role;
  content: string | null;
  toolCalls?: ToolCall[];
  toolResults?: ToolResult[];
  timestamp: number;
  metadata?: Record<string, unknown>;
}

export interface ToolCall {
  id: string;
  toolName: string;
  input: Record<string, unknown>;
  status: 'pending' | 'running' | 'completed' | 'failed';
}

/**
 * ToolResult for message passing (string output)
 * Re-exports the unified ToolResult from core/tool-result.ts
 * toolCallId is required for message context, output is string for serialization
 */
export type ToolResultMessage = Omit<ToolResult, 'toolCallId' | 'output'> & {
  toolCallId: string;
  output: string;
};

export interface UserMessage extends Message {
  role: 'user';
  content: string;
}

export interface AssistantMessage extends Message {
  role: 'assistant';
  content: string | null;
  toolCalls?: ToolCall[];
}

export interface SystemMessage extends Message {
  role: 'system';
  content: string;
}

export interface ToolMessage extends Message {
  role: 'tool';
  toolResults: ToolResult[];
}

export type ChatMessage = UserMessage | AssistantMessage | SystemMessage | ToolMessage;

/** Structured finding from the planning phase (part of the event contract). */
export interface PlanningFinding {
  hypothesis: string;
  relevantFiles: string[];
  testErrorSummary?: string;
  confidence: 'low' | 'medium' | 'high';
}
