// Shared controlled-operation protocol (JT-03).
//
// Tool execution and verification execution share this shape so a timeout,
// cancellation, spawn failure and success are distinguishable without parsing
// display text. The concrete executor owns timeout/abort handling; callers own
// permission/scope/hook policy.

import type { ToolResult } from '../core/tool-result.js';
import type { PermissionEngineConfig } from '../permissions/engine.js';
import type { PluginPermissionRule } from '../plugins/types.js';
import type { Shell } from '../services/execution-env.js';
import type { SandboxManagerLike } from '../tools/protocol.js';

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

/** One operator-approved execution description. */
export interface ApprovedCommandSpec {
  commandId: string;
  /** Exact command line; never assembled from model output at runtime. */
  command: string;
  /** Workspace-relative or absolute directory inside the workspace root. */
  cwd?: string;
  /** Hard ceiling for this command (1s..30min; default 120s). */
  timeoutMs?: number;
  /** Human-readable label for reports; defaults to the command. */
  label?: string;
  /**
   * Explicit environment variables approved alongside the command. Dangerous
   * process-control/secret variables are rejected at registry construction;
   * the values are merged over the sanitized baseline at execution time.
   */
  env?: Readonly<Record<string, string>>;
}

/** Immutable set of approved commands bound to one workspace root. */
export interface CommandRegistry {
  readonly workspaceRoot: string;
  get(commandId: string): ApprovedCommandSpec | undefined;
  has(commandId: string): boolean;
  list(): readonly ApprovedCommandSpec[];
  /** Resolved working directory for a spec (absolute, inside the root). */
  resolveCwd(spec: ApprovedCommandSpec): string;
}

/** Structured result of one controlled command execution. */
export type ControlledCommandStatus =
  | 'completed'
  | 'timed_out'
  | 'cancelled'
  | 'spawn_error'
  | 'sandbox_unavailable'
  | 'denied';

/** Deny-first permission observation made before execution. */
export interface ControlledCommandAuthorization {
  behavior: 'allow' | 'deny' | 'ask' | 'passthrough';
  reason?: string;
  /** Engine provenance (security_critical/plugin_rule/policy_ask/auto_ask/...). */
  decisionReasonType?: string;
}

/** Request for one controlled command execution. */
export interface ControlledCommandRequest {
  operationId?: string;
  commandId: string;
  origin: OperationOrigin;
  /** Can only lower the approved spec's timeout. */
  timeoutMs?: number;
  signal?: AbortSignal;
}

/** Structured outcome; `exitCode` is `null` whenever the command did not complete. */
export interface ControlledCommandOutcome {
  operationId: string;
  commandId: string;
  origin: OperationOrigin;
  /** The exact command string that was (or would have been) executed. */
  command: string;
  cwd: string;
  status: ControlledCommandStatus;
  exitCode: number | null;
  stdout: string;
  stderr: string;
  startedAt: number;
  finishedAt: number;
  sandboxed: boolean;
  sandboxBackend?: string;
  /** Machine-readable detail for denied / unavailable / spawn failures. */
  error?: string;
  /** Deny-first permission decision observed before execution. */
  authorization?: ControlledCommandAuthorization;
}

export interface ExecuteControlledCommandInput {
  request: ControlledCommandRequest;
  registry: CommandRegistry;
  /** Shell from the ExecutionEnv (traced/sandbox-aware). */
  shell: Shell;
  sandbox?: SandboxManagerLike;
  /**
   * Strict jobs must not run a required check without OS isolation. When the
   * backend is missing/unavailable the outcome is `sandbox_unavailable`
   * instead of silently degrading to a host command.
   */
  requireSandbox?: boolean;
  /**
   * Optional deny-first authorization hook. Defaults to the real permission
   * engine (Bash semantics); tests may inject a different implementation, but
   * production always uses the engine.
   */
  authorize?: (spec: ApprovedCommandSpec) => Promise<ControlledCommandAuthorization>;
  /**
   * Approve a permission-engine `ask` decision. Non-interactive callers must
   * leave this unset (fail closed); a caller may set it only when the same
   * command was explicitly confirmed by the operator and the ask has no
   * security/plugin escalation provenance.
   */
  allowAsk?: (authorization: ControlledCommandAuthorization) => boolean;
  /** Permission rules owned by the parent job/session (allow/ask/deny). */
  permissionConfig?: PermissionEngineConfig;
  /** Plugin rules can tighten (but never loosen) the permission decision. */
  pluginManager?: { getPluginPermissionRules(): PluginPermissionRule[] };
  /** Optional sink for the operation audit log. */
  onComplete?: (outcome: ControlledCommandOutcome) => void;
  maxOutputChars?: number;
  now?: () => number;
}
