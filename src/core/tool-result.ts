// Generic tool-result envelope — the shared data contract between a tool
// execution and every consumer of its outcome.
//
// Historically declared in tools/protocol.ts. Moved here (refactor F1) because
// conversation messages embed tool results, so the message contract in
// core/conversation.ts would otherwise have to import the tools module and
// core would stop being the most stable layer.
//
// tools/protocol.ts re-exports this type, so existing imports keep working.

export interface ToolResult<T = unknown> {
  toolCallId?: string; // Optional: links result to specific tool call
  output: T;
  isError: boolean;
  message?: string;
  metadata?: Record<string, unknown>;
  timedOut?: boolean; // True if the tool execution timed out
}
