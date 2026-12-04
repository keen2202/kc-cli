// Token usage contract.
//
// `api/protocol.ts` and `state/events.ts` each declared a byte-identical copy
// of this interface. Two owners for one wire format is how accounting bugs
// start (a new field lands in one copy and silently disappears in the other),
// so the definition moved to the kernel and both modules re-export it.

export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  cacheReadTokens?: number;
  cacheCreationTokens?: number;
  /** Reasoning tokens are a subset of outputTokens, never additive. */
  reasoningTokens?: number;
}
