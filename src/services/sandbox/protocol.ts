export type SandboxBackendName =
  | 'auto'
  | 'bubblewrap'
  | 'seccomp'
  | 'docker'
  | 'windows-sandbox'
  | 'noop';

export interface SandboxOptions {
  /** Whether sandboxing is enabled. When false, commands pass through unchanged. */
  enabled: boolean;
  /** Which backend to use for isolation. */
  backend: SandboxBackendName;
  /** The workspace directory to bind as writable. */
  workDir: string;
  /** Whether to allow network access. Default: false (isolated). */
  allowNetwork: boolean;
  /** Maximum memory in MB. Default: 512. */
  maxMemoryMb: number;
  /** CPU time limit in seconds. Default: 60. */
  cpuTimeLimitSec: number;
  /** If true, throw an error when no real sandbox backend is available instead of falling back to noop. */
  failIfNoSandbox?: boolean;
  /** Per-tool sandbox policy. If not provided, uses DEFAULT_SANDBOX_POLICY. */
  policy?: SandboxPolicy;
  /** Whether to run escape detection probe on startup. Default: true. */
  probeOnStart?: boolean;
  /** Whether to enable runtime resource monitoring. Default: true. */
  enableMonitor?: boolean;
}

export interface SandboxBackend {
  readonly name: string;
  isAvailable(): boolean;
  wrapCommand(command: string, options: SandboxOptions): string;
}

/**
 * Sandbox enforcement level for a specific tool.
 *
 * - 'required': Tool MUST run in the sandbox. If sandbox unavailable, deny execution.
 * - 'preferred': Tool SHOULD run in the sandbox. Falls back to noop with warning.
 * - 'optional': Tool MAY run in the sandbox. No warning if unavailable.
 * - 'excluded': Tool MUST NOT run in the sandbox (e.g., FileReadTool, GlobTool).
 * - 'inherit': Use the default sandbox policy for this tool type.
 */
export type SandboxEnforcementLevel = 'required' | 'preferred' | 'optional' | 'excluded' | 'inherit';

/**
 * Per-tool sandbox policy configuration.
 */
export interface ToolSandboxPolicy {
  /** Override sandbox settings for this specific tool */
  allowNetwork?: boolean;
  maxMemoryMb?: number;
  cpuTimeLimitSec?: number;
  /** Enforcement level: whether sandbox is required/preferred/optional/excluded */
  enforcement?: SandboxEnforcementLevel;
}

/**
 * Complete sandbox policy configuration.
 */
export interface SandboxPolicy {
  /** Global sandbox settings */
  enabled: boolean;
  backend: SandboxBackendName;
  /** Default enforcement level for tools not explicitly configured */
  defaultEnforcement: SandboxEnforcementLevel;
  /** Default allowNetwork setting */
  allowNetwork: boolean;
  /** Default memory limit in MB */
  maxMemoryMb: number;
  /** Default CPU time limit in seconds */
  cpuTimeLimitSec: number;
  /** Per-tool overrides keyed by tool name */
  toolPolicies: Record<string, ToolSandboxPolicy>;
  /** Pattern-based rules (e.g., "File*" applies to all File tools) */
  patternRules: Array<{
    pattern: string;
    policy: ToolSandboxPolicy;
  }>;
}
