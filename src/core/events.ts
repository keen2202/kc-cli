// Provider streaming events.
//
// The wire-level shape the API clients emit and the query loop consumes. It is
// a contract between api/, query/ and ui/, so it lives in the shared kernel
// rather than inside the query feature module (refactor F1).

import type { AssistantMessage, ToolCall, ToolResult } from './conversation.js';

export type StreamEvent =
  | { type: 'text_delta'; text: string }
  | { type: 'thinking_delta'; thinking: string }
  | { type: 'tool_use_start'; toolCall: ToolCall }
  | { type: 'tool_use_end'; toolCall: ToolCall; result: ToolResult }
  | { type: 'error'; error: Error }
  | { type: 'complete'; message: AssistantMessage };
