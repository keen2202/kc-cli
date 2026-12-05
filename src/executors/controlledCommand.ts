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
import type { ShellResult } from '../services/execution-env.js';
import { hasPermissionsToUseTool, type PermissionEngineConfig } from '../permissions/engine.js';
import type { PluginPermissionRule } from '../plugins/types.js';
import { isDangerousBashCommand } from '../permissions/readonlyCommands.js';
import { normalizeCommand } from '../permissions/commandNormalizer.js';
import { buildSafeEnv } from '../utils/env-sanitize.js';
import { runWithinDeadline } from '../execution/kernel.js';
import { logger } from '../services/infra/index.js';
import { MIN_TIMEOUT_MS, MAX_TIMEOUT_MS } from './commandRegistry.js';
import type {
  ApprovedCommandSpec,
  ControlledCommandAuthorization,
  ControlledCommandOutcome,
  ControlledCommandStatus,
  ExecuteControlledCommandInput,
} from './protocol.js';

export { CommandRegistryError, createCommandRegistry } from './commandRegistry.js';
export type {
  ApprovedCommandSpec,
  CommandRegistry,
  ControlledCommandAuthorization,
  ControlledCommandOutcome,
  ControlledCommandRequest,
  ControlledCommandStatus,
  ExecuteControlledCommandInput,
} from './protocol.js';

const DEFAULT_TIMEOUT_MS = 120_000;
const DEFAULT_MAX_OUTPUT_CHARS = 8_000;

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

type FinishApprovedCommand = (
  status: ControlledCommandStatus,
  fields?: Partial<ControlledCommandOutcome>,
) => ControlledCommandOutcome;

async function authorizeCommand(
  input: ExecuteControlledCommandInput,
  spec: ApprovedCommandSpec,
  finish: FinishApprovedCommand,
): Promise<{ authorization: ControlledCommandAuthorization } | { outcome: ControlledCommandOutcome }> {
  const { request } = input;
  if (request.signal?.aborted) {
    return { outcome: finish('cancelled', { error: 'cancelled_before_authorization' }) };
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
      return { outcome: finish('cancelled', { error: 'cancelled_during_authorization' }) };
    }
    return { outcome: finish('denied', {
      error: `authorization_unavailable:${error instanceof Error ? error.message : String(error)}`,
    }) };
  }
  if (authorization.behavior === 'deny') {
    return { outcome: finish('denied', {
      error: `permission_denied:${authorization.reason ?? 'denied by policy'}`,
      authorization,
    }) };
  }
  if (authorization.behavior === 'ask' || authorization.behavior === 'passthrough') {
    const accepted = authorization.behavior === 'ask'
      ? input.allowAsk?.(authorization) === true
      : false;
    if (!accepted) {
      return { outcome: finish('denied', {
        error:
          `permission_ask_not_approved:${authorization.reason ?? 'non-interactive ask defaults to deny'}`,
        authorization,
      }) };
    }
  }
  return { authorization };
}

async function runApprovedCommand(
  host: Pick<ExecuteControlledCommandInput, 'request' | 'registry' | 'shell'> & { maxOutputChars: number },
  spec: ApprovedCommandSpec,
  command: string,
  common: Pick<ControlledCommandOutcome, 'authorization' | 'sandboxed' | 'sandboxBackend'>,
  finish: FinishApprovedCommand,
): Promise<ControlledCommandOutcome> {
  const { request, registry, shell, maxOutputChars } = host;
  // Mechanics come from execution/kernel.ts (refactor P2/T15), shared with the
  // tool path. What stays here: the approved-spec timeout clamp, the shell
  // invocation (killTree + safe env), and the status mapping.
  if (request.signal?.aborted) {
    return finish('cancelled', common);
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

  const settled = await runWithinDeadline(
    { timeoutMs, parentSignal: request.signal, timeoutMessage: `command timed out after ${timeoutMs}ms` },
    (controller) =>
      shell.exec(command, {
        cwd: registry.resolveCwd(spec),
        timeout: timeoutMs,
        env: buildSafeEnv(spec.env ?? {}),
        signal: controller.signal,
        // JT-09: verification commands must not leave grandchildren running.
        killTree: true,
      }),
  );

  if (settled.kind === 'timeout') {
    return finish('timed_out', {
      ...common,
      error: `timeout:${timeoutMs}ms`,
      stdout: '',
      stderr: '',
    });
  }
  if (settled.kind === 'cancelled') {
    return finish('cancelled', common);
  }
  if (settled.kind === 'error') {
    return finish('spawn_error', { ...common, error: settled.error.message });
  }

  const result = settled.value as ShellResult | undefined;
  if (!result) {
    return finish('spawn_error', { ...common, error: 'no_result' });
  }

  const status: ControlledCommandStatus =
    result.status === 'timed_out'
      ? 'timed_out'
      : result.status === 'cancelled'
        ? 'cancelled'
        : result.status === 'spawn_error'
          ? 'spawn_error'
          : 'completed';

  return finish(status, {
    ...common,
    exitCode: status === 'completed' ? normalizeExitCode(result) : null,
    stdout: truncateOutput(result.stdout ?? '', maxOutputChars),
    stderr: truncateOutput(result.stderr ?? '', maxOutputChars),
  });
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

  const finishApproved: FinishApprovedCommand = (status, fields) => finish(spec, status, fields);
  const permission = await authorizeCommand(input, spec, finishApproved);
  if ('outcome' in permission) return permission.outcome;
  const { authorization } = permission;

  // ── Sandbox wrapping ─────────────────────────────────────────────────
  let command = spec.command;
  let sandboxed = false;
  let sandboxBackend: string | undefined;
  const sandbox = input.sandbox;

  if (input.requireSandbox && (!sandbox || !sandbox.isAvailable())) {
    return finishApproved('sandbox_unavailable', { authorization });
  }

  if (sandbox) {
    const decision = sandbox.shouldSandboxTool('Bash');
    if (decision === 'deny') {
      // A strict job must refuse rather than silently lose isolation. A
      // non-strict run mirrors the sandbox manager's own degraded mode
      // (backend unavailable, operator did not require it): run unsandboxed
      // and record `sandboxed: false` in the outcome.
      if (input.requireSandbox) {
        return finishApproved('sandbox_unavailable', { authorization });
      }
    } else if (decision === 'run-sandboxed') {
      sandboxBackend = sandbox.getBackendName();
      try {
        command = sandbox.wrapCommand(spec.command, 'Bash');
        sandboxed = sandbox.isAvailable();
      } catch {
        return finishApproved('sandbox_unavailable', { authorization });
      }
    }
  }

  return runApprovedCommand(
    { request, registry, shell, maxOutputChars }, spec, command,
    { authorization, sandboxed, ...(sandboxBackend ? { sandboxBackend } : {}) },
    finishApproved,
  );
}
