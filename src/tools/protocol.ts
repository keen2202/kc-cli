// Tool types and interfaces

import { z } from 'zod';
import type { PermissionResult, PermissionContext } from '../permissions/protocol.js';
import type { ExecutionEnv } from '../services/execution-env.js';
import type { FileOperationJournalReader } from '../state/file-operation-journal.js';
import type { JobScopeBoundary } from '../utils/jobScope.js';

// Forward reference to avoid circular import
export interface SandboxManagerLike {
  isAvailable(): boolean;
  wrapCommand(command: string, toolName?: string): string;
  getBackendName(): string;
  shouldSandboxTool(toolName: string): 'run-sandboxed' | 'run-unsandboxed' | 'deny';
}

/** A request for interactive clarification from the user (H4). */
export interface UserInteractionRequest {
  /** The question to present to the user. */
  question: string;
  /** Optional list of choices; the resolved answer may be one of these. */
  options?: string[];
  /** Default answer used when the user provides none. */
  default?: string;
}

/**
 * Abstraction for blocking user interaction (H4). Registered by the UI or a
 * CLI stdin implementation. `ask` resolves with the user's answer.
 * Mirrors the `permissionRequestHandler` wiring pattern on the executor.
 */
export interface UserInteractionHandler {
  ask(request: UserInteractionRequest): Promise<string>;
}

export interface ToolUseContext {
  cwd: string;
  abortController: AbortController;
  permissions: PermissionContext;
  /** Sandbox manager for command isolation. May be undefined if sandboxing is disabled. */
  sandbox?: SandboxManagerLike;
  /** Execution environment abstraction for filesystem and shell access. */
  env: ExecutionEnv;
  /**
   * Session-scoped file-operation journal (T3 / H3). Present when the run is
   * driven by a QueryEngine; enables the FileRestore tool to undo edits.
   */
  journal?: FileOperationJournalReader;
  /**
   * JT-02: host-owned job contract for the current submit. Tools use it as an
   * upper bound only (never as an allow decision).
   */
  jobContract?: JobScopeBoundary;
  /**
   * JT-04: workspace-relative paths observed as written by this job. Git
   * commits may only include staged paths attributable to this job.
   */
  jobModifiedFiles?: readonly string[];
  /**
   * JT-04: already-staged paths observed before the job started. Any non-empty
   * baseline blocks an agent commit so user index state cannot be mixed in.
   * `undefined` means ownership provenance is unavailable.
   */
  jobPreexistingStagedFiles?: readonly string[];
  /** JT-04: HEAD at job start (null for unborn/non-Git). */
  jobBaselineCommit?: string | null;
  /**
   * JT-12: parent budget reservation ledger. Sub-agents spawned from this
   * context share the parent's spend instead of each getting a full budget.
   */
  budgetLeaseLedger?: import('../services/budget-leases.js').BudgetLeaseLedger;
  /**
   * JT-12: resolved price profile used to size reservations. Shared with
   * sub-agents so their requests consume the same ledger.
   */
  budgetPriceProfile?: import('../services/usage-accounting.js').PriceProfile;
  /** Optional handler for blocking user clarification (H4). Undefined in non-interactive runs. */
  interaction?: UserInteractionHandler;
  onProgress?: (progress: ToolCallProgress) => void;
  appendSystemMessage?: (message: string) => void;
}

export interface ToolCallProgress {
  toolName: string;
  status: string;
  percentage?: number;
  message?: string;
}

// ToolResult moved to the shared kernel (refactor F1): conversation messages
// embed tool results, so the contract must not live above the layers that use
// it. Re-exported here to keep the tools public surface unchanged.
import type { ToolResult } from '../core/tool-result.js';
export type { ToolResult };

export interface ToolDefinition<Input = Record<string, unknown>, Output = unknown, Progress = unknown> {
  name: string;
  description: string;
  inputSchema: z.ZodType<Input, any, any>;
  outputSchema?: z.ZodType<Output>;

  call: (
    input: Input,
    context: ToolUseContext,
    onProgress?: (progress: Progress) => void
  ) => Promise<ToolResult<Output>>;

  checkPermissions?: (
    input: Input,
    context: ToolUseContext
  ) => PermissionResult;

  isReadOnly?: (input: Input) => boolean;
  isConcurrencySafe?: (input: Input) => boolean;
  isDestructive?: (input: Input) => boolean;
  isEnabled?: () => boolean;

  prompt?: (options: { input: Input }) => string;
  getToolUseSummary?: (input: Input) => string | null;
  getActivityDescription?: (input: Input) => string | null;

  shouldDefer?: boolean;
  alwaysLoad?: boolean;
  searchHint?: string;
  timeout?: number; // Custom timeout in ms for this tool
}

import type { TOOL_MANIFEST } from './registry.js';

export type ToolName = typeof TOOL_MANIFEST[number]['name'];

export interface ToolRegistry {
  tools: Map<ToolName, ToolDefinition>;
  getTool(name: ToolName): ToolDefinition | undefined;
  getAllTools(): ToolDefinition[];
  registerTool(tool: ToolDefinition): void;
  unregisterTool(name: ToolName): void;
}
