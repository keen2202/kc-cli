// Shared controlled-command execution for verification (JT-03 / JT-05).
//
// Tool calls are authorized one-by-one by ToolExecutor. Verification commands
// (required checks) are a second execution path and previously ran directly on
// the host with a runner-name allowlist. JTR-SPEC §5.2 requires them to use the
// same boundary: an operator-approved command description, deny-first
// authorization, sandbox wrapping when the platform provides one, a hard
// timeout, cancellation, safe environment and a structured process outcome.
//
// The registry is the authorization object: only the exact command strings an
// operator declared can run, and they are limited to the job's workspace root.
// A required check can never reference a model-authored script.

import { randomUUID } from 'node:crypto';
import * as path from 'node:path';
import type { Shell, ShellResult } from '../services/execution-env.js';
import type { SandboxManagerLike } from '../tools/protocol.js';
import type { OperationOrigin } from './protocol.js';
import { hasPermissionsToUseTool, type PermissionEngineConfig } from '../permissions/engine.js';
import type { PluginPermissionRule } from '../plugins/types.js';
import { isDangerousBashCommand } from '../permissions/readonlyCommands.js';
import { normalizeCommand } from '../permissions/commandNormalizer.js';
import { buildSafeEnv, filterEnvVars } from '../utils/env-sanitize.js';
import { logger } from '../services/logger.js';

/** Stable id shape for approved commands (also blocks path traversal). */
const SAFE_COMMAND_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

const MAX_COMMAND_LENGTH = 4096;
const DEFAULT_TIMEOUT_MS = 120_000;
const MIN_TIMEOUT_MS = 1_000;
const MAX_TIMEOUT_MS = 30 * 60_000;
const DEFAULT_MAX_OUTPUT_CHARS = 8_000;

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

/** Raised when an approved-command registry is malformed. */
export class CommandRegistryError extends Error {
  readonly code = 'command_registry_invalid';
  readonly issues: readonly string[];

  constructor(issues: readonly string[]) {
    super(`Invalid approved-command registry: ${issues.join('; ')}`);
    this.name = 'CommandRegistryError';
    this.issues = Object.freeze([...issues]);
  }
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

function isWithinRoot(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

function normalizeSpec(spec: ApprovedCommandSpec, workspaceRoot: string): ApprovedCommandSpec {
  const issues: string[] = [];
  const commandId = String(spec.commandId ?? '').trim();
  if (!SAFE_COMMAND_ID.test(commandId)) {
    issues.push(`commandId must match [A-Za-z0-9][A-Za-z0-9._-]{0,127}: ${commandId || '(empty)'}`);
  }

  const command = String(spec.command ?? '').trim();
  if (command.length === 0) {
    issues.push(`command "${commandId}" must not be empty`);
  } else if (command.length > MAX_COMMAND_LENGTH) {
    issues.push(`command "${commandId}" exceeds ${MAX_COMMAND_LENGTH} characters`);
  }
  if (command.includes('\0')) {
    issues.push(`command "${commandId}" must not contain NUL bytes`);
  }
  if (/[\r\n]/.test(command)) {
    issues.push(`command "${commandId}" must be a single line`);
  }

  let cwd: string | undefined;
  if (spec.cwd !== undefined) {
    const raw = String(spec.cwd).trim();
    if (raw.length === 0) {
      issues.push(`cwd for "${commandId}" must not be empty`);
    } else if (raw.includes('\0')) {
      issues.push(`cwd for "${commandId}" must not contain NUL bytes`);
    } else {
      const resolved = path.resolve(workspaceRoot, raw);
      if (!isWithinRoot(workspaceRoot, resolved)) {
        issues.push(`cwd for "${commandId}" escapes the workspace root: ${raw}`);
      } else {
        cwd = resolved;
      }
    }
  }

  let timeoutMs: number | undefined;
  if (spec.timeoutMs !== undefined) {
    const value = Number(spec.timeoutMs);
    if (!Number.isFinite(value) || value < MIN_TIMEOUT_MS || value > MAX_TIMEOUT_MS) {
      issues.push(
        `timeoutMs for "${commandId}" must be a finite number in [${MIN_TIMEOUT_MS}, ${MAX_TIMEOUT_MS}]`,
      );
    } else {
      timeoutMs = Math.floor(value);
    }
  }

  let env: Readonly<Record<string, string>> | undefined;
  if (spec.env !== undefined) {
    const raw = spec.env as Record<string, unknown>;
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
      issues.push(`env for "${commandId}" must be an object`);
    } else {
      const entries = Object.entries(raw);
      if (entries.length > 64) issues.push(`env for "${commandId}" exceeds 64 entries`);
      const normalized: Record<string, string> = Object.create(null) as Record<string, string>;
      for (const [key, value] of entries) {
        if (
          !/^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(key) ||
          key === '__proto__' ||
          key === 'constructor' ||
          key === 'prototype'
        ) {
          issues.push(`env key for "${commandId}" is invalid: ${key}`);
          continue;
        }
        if (typeof value !== 'string') {
          issues.push(`env value for "${commandId}" must be a string: ${key}`);
          continue;
        }
        if (value.includes('\0') || value.length > 8192 || /[\r\n]/.test(value)) {
          issues.push(`env value for "${commandId}" is invalid: ${key}`);
          continue;
        }
        normalized[key] = value;
      }
      // The same filter used by the child-process layer decides what may be
      // forwarded. Reject unsupported/dangerous names instead of silently
      // dropping an operator's approved setting and producing a different
      // command environment than the one reported.
      const safe = filterEnvVars(normalized);
      if (Object.keys(safe).length !== Object.keys(normalized).length) {
        issues.push(
          `env for "${commandId}" contains a variable that cannot be safely forwarded`,
        );
      } else {
        env = Object.freeze({ ...normalized });
      }
    }
  }

  if (issues.length > 0) throw new CommandRegistryError(issues);

  return Object.freeze({
    commandId,
    command,
    ...(cwd !== undefined ? { cwd } : {}),
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    ...(spec.label !== undefined ? { label: String(spec.label) } : {}),
    ...(env !== undefined ? { env } : {}),
  });
}

/**
 * Build a command registry from operator-supplied descriptions.
 *
 * The workspace root is also the scope upper bound: a spec may name any
 * directory below it, never a sibling or a system path.
 */
export function createCommandRegistry(
  specs: readonly ApprovedCommandSpec[],
  options: { workspaceRoot: string },
): CommandRegistry {
  if (!path.isAbsolute(options.workspaceRoot)) {
    throw new CommandRegistryError([`workspaceRoot must be absolute: ${options.workspaceRoot}`]);
  }
  const workspaceRoot = path.resolve(options.workspaceRoot);

  const normalized = new Map<string, ApprovedCommandSpec>();
  for (const spec of specs) {
    const entry = normalizeSpec(spec, workspaceRoot);
    if (normalized.has(entry.commandId)) {
      throw new CommandRegistryError([`duplicate commandId: ${entry.commandId}`]);
    }
    normalized.set(entry.commandId, entry);
  }

  const entries = Object.freeze([...normalized.values()]);

  return Object.freeze({
    workspaceRoot,
    get: (commandId: string) => normalized.get(commandId),
    has: (commandId: string) => normalized.has(commandId),
    list: () => entries,
    resolveCwd: (spec: ApprovedCommandSpec) =>
      spec.cwd !== undefined ? path.resolve(workspaceRoot, spec.cwd) : workspaceRoot,
  });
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

async function defaultAuthorize(
  spec: ApprovedCommandSpec,
  options: {
    permissionConfig?: PermissionEngineConfig;
    pluginManager?: { getPluginPermissionRules(): PluginPermissionRule[] };
  } = {},
): Promise<ControlledCommandAuthorization> {
  // Defense in depth: an approved command that is destructive is still refused,
  // matching the Bash tool's bypass-resistant classifier.
  const classified = normalizeCommand(spec.command.trim());
  if (isDangerousBashCommand(classified)) {
    return {
      behavior: 'deny',
      reason: `Dangerous command detected: ${classified}`,
      decisionReasonType: 'dangerous_command',
    };
  }
  const decision = await hasPermissionsToUseTool('Bash', { command: spec.command }, {
    ...(options.permissionConfig ? { config: options.permissionConfig } : {}),
    ...(options.pluginManager ? { pluginManager: options.pluginManager } : {}),
  });
  return {
    behavior: decision.behavior,
    ...('message' in decision ? { reason: decision.message } : {}),
    ...('decisionReason' in decision && decision.decisionReason
      ? { decisionReasonType: decision.decisionReason.type }
      : {}),
  };
}

/**
 * Wait for a promise while honoring an AbortSignal. Used for authorization
 * prompts: cancellation must win even if an interactive permission handler is
 * still awaiting a response.
 */
function raceWithAbort<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(signal.reason ?? new Error('aborted'));
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => {
      signal.removeEventListener('abort', onAbort);
      reject(signal.reason ?? new Error('aborted'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      },
    );
  });
}

function truncateOutput(value: string, maxChars: number): string {
  if (value.length <= maxChars) return value;
  return `${value.slice(0, maxChars)}\n[output truncated at ${maxChars} characters]`;
}

function normalizeExitCode(result: ShellResult): number | null {
  const code = result.exitCode;
  return Number.isInteger(code) ? code : null;
}

/**
 * Execute one approved command under the shared authorization/sandbox/timeout
 * boundary. Never throws for an operation failure: every path returns a
 * structured outcome so the caller cannot mistake "no result" for success.
 */
export async function executeControlledCommand(
  input: ExecuteControlledCommandInput,
): Promise<ControlledCommandOutcome> {
  const { request, registry, shell } = input;
  const now = input.now ?? Date.now;
  const maxOutputChars = Math.max(100, input.maxOutputChars ?? DEFAULT_MAX_OUTPUT_CHARS);
  const operationId = request.operationId ?? `op-${randomUUID()}`;
  const startedAt = now();

  const finish = (
    spec: ApprovedCommandSpec | undefined,
    status: ControlledCommandStatus,
    fields: Partial<ControlledCommandOutcome> = {},
  ): ControlledCommandOutcome => {
    const outcome: ControlledCommandOutcome = {
      operationId,
      commandId: request.commandId,
      origin: request.origin,
      command: spec?.command ?? '',
      cwd: spec ? registry.resolveCwd(spec) : registry.workspaceRoot,
      status,
      exitCode: null,
      stdout: '',
      stderr: '',
      startedAt,
      finishedAt: now(),
      sandboxed: false,
      ...fields,
    };
    try {
      input.onComplete?.(outcome);
    } catch (error) {
      // Audit is best-effort; it must never change the observed result.
      logger.services.warn(`[controlled-command] audit sink failed: ${String(error)}`);
    }
    return outcome;
  };

  const spec = registry.get(request.commandId);
  if (!spec) {
    return finish(undefined, 'denied', { error: `unapproved_command:${request.commandId}` });
  }

  logger.services.info(
    `[controlled-command] ${request.origin} operation ${operationId} → ${spec.commandId}`,
  );

  // ── Deny-first authorization ─────────────────────────────────────────
  if (request.signal?.aborted) {
    return finish(spec, 'cancelled', { error: 'cancelled_before_authorization' });
  }
  const authorize = input.authorize ?? ((approved: ApprovedCommandSpec) =>
    defaultAuthorize(approved, {
      ...(input.permissionConfig ? { permissionConfig: input.permissionConfig } : {}),
      ...(input.pluginManager ? { pluginManager: input.pluginManager } : {}),
    }));
  let authorization: ControlledCommandAuthorization;
  try {
    authorization = await raceWithAbort(authorize(spec), request.signal);
  } catch (error) {
    if (request.signal?.aborted === true) {
      return finish(spec, 'cancelled', { error: 'cancelled_during_authorization' });
    }
    return finish(spec, 'denied', {
      error: `authorization_unavailable:${error instanceof Error ? error.message : String(error)}`,
    });
  }
  if (authorization.behavior === 'deny') {
    return finish(spec, 'denied', {
      error: `permission_denied:${authorization.reason ?? 'denied by policy'}`,
      authorization,
    });
  }
  if (authorization.behavior === 'ask' || authorization.behavior === 'passthrough') {
    const accepted = authorization.behavior === 'ask'
      ? input.allowAsk?.(authorization) === true
      : false;
    if (!accepted) {
      return finish(spec, 'denied', {
        error:
          `permission_ask_not_approved:${authorization.reason ?? 'non-interactive ask defaults to deny'}`,
        authorization,
      });
    }
  }

  // ── Sandbox wrapping ─────────────────────────────────────────────────
  let command = spec.command;
  let sandboxed = false;
  let sandboxBackend: string | undefined;
  const sandbox = input.sandbox;

  if (input.requireSandbox && (!sandbox || !sandbox.isAvailable())) {
    return finish(spec, 'sandbox_unavailable', { authorization });
  }

  if (sandbox) {
    const decision = sandbox.shouldSandboxTool('Bash');
    if (decision === 'deny') {
      // A strict job must refuse rather than silently lose isolation. A
      // non-strict run mirrors the sandbox manager's own degraded mode
      // (backend unavailable, operator did not require it): run unsandboxed
      // and record `sandboxed: false` in the outcome.
      if (input.requireSandbox) {
        return finish(spec, 'sandbox_unavailable', { authorization });
      }
    } else if (decision === 'run-sandboxed') {
      sandboxBackend = sandbox.getBackendName();
      try {
        command = sandbox.wrapCommand(spec.command, 'Bash');
        sandboxed = sandbox.isAvailable();
      } catch {
        return finish(spec, 'sandbox_unavailable', { authorization });
      }
    }
  }

  // ── Timeout + cancellation ───────────────────────────────────────────
  if (request.signal?.aborted) {
    return finish(spec, 'cancelled', { authorization, sandboxed, ...(sandboxBackend ? { sandboxBackend } : {}) });
  }

  const approvedTimeout = spec.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const requestedTimeout =
    request.timeoutMs !== undefined && Number.isFinite(request.timeoutMs)
      ? Math.floor(request.timeoutMs)
      : approvedTimeout;
  const timeoutMs = Math.max(
    MIN_TIMEOUT_MS,
    Math.min(MAX_TIMEOUT_MS, approvedTimeout, Math.max(MIN_TIMEOUT_MS, requestedTimeout)),
  );

  const controller = new AbortController();
  let timedOut = false;
  let cancelled = false;
  let rejectCancellation: ((reason?: unknown) => void) | undefined;
  const cancellationPromise = new Promise<never>((_, reject) => {
    rejectCancellation = reject;
  });

  const onParentAbort = (): void => {
    cancelled = true;
    const reason = request.signal?.reason ?? new Error('cancelled');
    controller.abort(reason);
    rejectCancellation?.(reason);
  };
  request.signal?.addEventListener('abort', onParentAbort, { once: true });

  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      const error = new Error(`command timed out after ${timeoutMs}ms`);
      controller.abort(error);
      reject(error);
    }, timeoutMs);
  });

  let result: ShellResult | null = null;
  let thrown: Error | null = null;
  try {
    if (request.signal?.aborted) onParentAbort();
    const execPromise = shell.exec(command, {
      cwd: registry.resolveCwd(spec),
      timeout: timeoutMs,
      env: buildSafeEnv(spec.env ?? {}),
      signal: controller.signal,
      // JT-09: verification commands must not leave grandchildren running.
      killTree: true,
    });
    // LocalShell honours the signal and performs killTree. The extra
    // cancellation race keeps the boundary responsive even for a shell
    // implementation that ignores the signal; in that case the timeout/abort
    // status is still emitted, and the shell receives a killed process group.
    result = (await Promise.race([execPromise, timeoutPromise, cancellationPromise])) as ShellResult;
  } catch (error) {
    thrown = error instanceof Error ? error : new Error(String(error));
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    request.signal?.removeEventListener('abort', onParentAbort);
  }

  const common = {
    authorization,
    sandboxed,
    ...(sandboxBackend ? { sandboxBackend } : {}),
  };

  if (timedOut) {
    return finish(spec, 'timed_out', {
      ...common,
      error: `timeout:${timeoutMs}ms`,
      stdout: result ? truncateOutput(result.stdout ?? '', maxOutputChars) : '',
      stderr: result ? truncateOutput(result.stderr ?? '', maxOutputChars) : '',
    });
  }
  if (cancelled || request.signal?.aborted === true) {
    return finish(spec, 'cancelled', common);
  }
  if (thrown !== null) {
    return finish(spec, 'spawn_error', { ...common, error: thrown.message });
  }
  if (!result) {
    return finish(spec, 'spawn_error', { ...common, error: 'no_result' });
  }

  const status: ControlledCommandStatus =
    result.status === 'timed_out'
      ? 'timed_out'
      : result.status === 'cancelled'
        ? 'cancelled'
        : result.status === 'spawn_error'
          ? 'spawn_error'
          : 'completed';

  return finish(spec, status, {
    ...common,
    exitCode: status === 'completed' ? normalizeExitCode(result) : null,
    stdout: truncateOutput(result.stdout ?? '', maxOutputChars),
    stderr: truncateOutput(result.stderr ?? '', maxOutputChars),
  });
}
