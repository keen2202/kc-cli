import * as path from 'node:path';
import { filterEnvVars } from '../utils/env-sanitize.js';
import type { ApprovedCommandSpec, CommandRegistry } from './protocol.js';

/** Stable id shape for approved commands (also blocks path traversal). */
const SAFE_COMMAND_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

const MAX_COMMAND_LENGTH = 4096;
export const MIN_TIMEOUT_MS = 1_000;
export const MAX_TIMEOUT_MS = 30 * 60_000;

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
