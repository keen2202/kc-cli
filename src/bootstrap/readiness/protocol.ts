import type { ModelSelectionSource, OperatorModelCapability } from '../../api/capabilities.js';
import type { JobIntent, JobStopReason } from '../../core/job.js';
import type { PriceProfile } from '../../services/budget/index.js';

// ── Public vocabulary ───────────────────────────────────────────────────────

/** Evidence tiers for a provider/model/OS/backend combination (JT-21 matrix). */
export const JOB_READINESS_SUPPORT_LEVELS = [
  'implemented',
  'fixture-tested',
  'native-smoke-tested',
  'live-task-verified',
] as const;

export type JobReadinessSupportLevel = (typeof JOB_READINESS_SUPPORT_LEVELS)[number];

/** The independent readiness dimensions. */
export type ReadinessArea = 'config' | 'model' | 'tools' | 'environment' | 'verification';

export type SandboxCapability = 'real' | 'noop' | 'none' | 'unknown';
export type SandboxCanaryStatus = 'passed' | 'failed' | 'not-run';
export type ConnectivityStatus = 'unverified' | 'verified' | 'failed';

// ── Config / environment inputs ────────────────────────────────────────────

/** The config slice readiness needs; `Config` is structurally compatible. */
export interface JobReadinessConfig {
  provider: string;
  model: string;
  sandbox: {
    enabled: boolean;
    backend: string;
    failIfNoSandbox: boolean;
  };
  job: {
    strict: boolean;
    strictDollar: boolean;
    operatorCapabilities: readonly OperatorModelCapability[];
    /** JT-03/JT-05: operator-approved verification commands. */
    commands?: readonly {
      commandId: string;
      command: string;
      cwd?: string;
      timeoutMs?: number;
      label?: string;
      env?: Readonly<Record<string, string>>;
    }[];
    /** JT-03/JT-05: the fixed acceptance plan (may only reference commands). */
    checks?: readonly { id: string; commandId: string; required: boolean }[];
  };
}

export interface SandboxReadinessProbe {
  /** A backend binary/feature was detected (not necessarily exercised). */
  present: boolean;
  backend: string | null;
  capability: SandboxCapability;
  /** Set when a canary actually executed on this host. */
  canary?: SandboxCanaryStatus;
}

export interface TestRunnerReadinessProbe {
  available: boolean;
  command: string | null;
  source: 'detected' | 'configured' | 'missing';
}

export interface ToolRoundtripProbe {
  /** `false` means the probe must not execute; readiness never runs it itself. */
  authorized: boolean;
  performed: boolean;
  ok: boolean;
  detail?: string;
}

export interface JobReadinessProbes {
  sandbox: SandboxReadinessProbe;
  testRunner: TestRunnerReadinessProbe;
  /**
   * Locally installed Ollama models (`name` or `name:tag`).
   * `null` = could not inspect offline (never probed over the network).
   */
  ollamaModels?: readonly string[] | null;
  /**
   * Result of an explicitly authorized minimal provider tool roundtrip.
   * Absent = no probe was performed (the default and safest state).
   */
  toolRoundtrip?: ToolRoundtripProbe;
  /** Deterministic fixture coverage exists for this code path. */
  fixtureTested?: boolean;
  /** Native smoke evidence (a real sandbox canary was executed). */
  nativeSmoke?: { sandboxCanary: SandboxCanaryStatus };
  platform?: { os: string; node: string };
}

export interface JobReadinessInput {
  /** `null` means configuration parsing failed before readiness could run. */
  config: JobReadinessConfig | null;
  configError?: string;
  provider: string;
  /** Requested/configured model, before provider-compatibility resolution. */
  model: string;
  /** True only when the operator explicitly selected the model. */
  modelExplicit: boolean;
  intent?: JobIntent;
  /** Overrides config.job.strict when provided. */
  strict?: boolean;
  /** Overrides config.job.strictDollar when provided. */
  strictDollar?: boolean;
  priceProfiles?: readonly PriceProfile[];
  /** Workspace root used to validate approved-command cwd constraints. */
  workspaceRoot?: string;
  probes: JobReadinessProbes;
}

// ── Report ─────────────────────────────────────────────────────────────────

export interface JobReadinessArea {
  ok: boolean;
  detail: string;
}

export interface JobReadinessBlocker {
  code: string;
  /** Job protocol terminal reason a runtime would report for this gap. */
  reason: JobStopReason;
  area: ReadinessArea;
  detail: string;
  /** Concrete operator fix; readiness never applies it automatically. */
  fix: string;
}

export interface JobReadinessWarning {
  code: string;
  area: ReadinessArea;
  detail: string;
}

export interface JobReadinessReport {
  schemaVersion: 1;
  ready: boolean;
  strict: boolean;
  intent: JobIntent;
  supportLevel: JobReadinessSupportLevel;
  provider: string;
  requestedModel: string;
  model: string;
  modelSource: ModelSelectionSource;
  areas: Record<ReadinessArea, JobReadinessArea>;
  capability: {
    source: 'registry' | 'operator' | 'unknown';
    verified: boolean;
    supportsToolUse: boolean | null;
  };
  sandbox: {
    backend: string | null;
    capability: SandboxCapability;
    canary: SandboxCanaryStatus;
  };
  verification: {
    required: boolean;
    runner: string | null;
    /** JT-05: the configured acceptance plan, when the operator supplied one. */
    checks?: Array<{
      id: string;
      commandId: string;
      required: boolean;
      /** True when the commandId is registered under job.commands. */
      approved: boolean;
    }>;
    /** Total approved commands registered for this plan. */
    commands?: number;
  };
  connectivity: ConnectivityStatus;
  toolRoundtrip: {
    authorized: boolean;
    performed: boolean;
    ok: boolean | null;
  };
  platform: { os: string; node: string };
  blockers: JobReadinessBlocker[];
  warnings: JobReadinessWarning[];
}

export interface StaticReadinessProbeOptions {
  cwd: string;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
}

export interface LoadJobReadinessOptions {
  strict?: boolean;
  strictDollar?: boolean;
  priceProfiles?: readonly PriceProfile[];
  probes?: JobReadinessProbes;
}

/** Collects diagnostics for one area in the order its checks run. */
export interface ReadinessDiagnostics {
  addBlocker(code: string, reason: JobStopReason, detail: string, fix: string): void;
  addWarning(code: string, detail: string): void;
}
