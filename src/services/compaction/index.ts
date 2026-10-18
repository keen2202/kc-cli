// Tiered Compaction Engine - Barrel export
// Re-exports all compaction engines and types for convenient importing.
// The functional auto-compaction API (shouldCompact/microcompact/fullCompact/
// forceTruncate) driven by QueryEngineCompaction lives in './functional'.

export type { CompactionEngine, CompactionContext, CompactionResult, CompactionEngineError, CompactionEngineResult } from './types.js';
export { CachedMicroCompactionEngine } from './cached-micro.js';
export { SnipCompactionEngine } from './snip.js';
export { FullCompactionEngine } from './full.js';
export { ForceTruncationEngine } from './force.js';
