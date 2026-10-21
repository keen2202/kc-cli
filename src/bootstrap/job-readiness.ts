// JT-20 (JTR-SPEC §5.13 / JR-13): static, offline job readiness.
//
// The readiness check answers one question — "can this configuration start a
// trusted job?" — without touching the network, pulling a model, or spending
// provider budget. It distinguishes config parsing, model selection, tool
// support, execution environment (sandbox backend presence/capability) and
// verification readiness, and reports blockers using the job protocol's
// `JobStopReason` vocabulary instead of a generic health/tour status.
//
// Provider connectivity is deliberately a separate axis: it stays
// `unverified` until the operator authorizes a minimal tool roundtrip. This
// module never performs that roundtrip itself; it only records evidence the
// caller supplies.

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import {
  getModelCapabilityRecord,
  resolveProviderModelSelection,
  type ModelCapabilityRecord,
  type ModelSelectionSource,
  type OperatorModelCapability,
} from '../api/capabilities.js';
import type { JobIntent, JobStopReason } from '../query/protocol.js';
import { createCommandRegistry } from '../executors/controlledCommand.js';
import { resolvePriceProfile, type PriceProfile } from '../services/usage-accounting.js';
import { loadConfig, type Config, type ConfigLayer } from './config.js';

export type { OperatorModelCapability } from '../api/capabilities.js';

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

// ── Evaluation ─────────────────────────────────────────────────────────────

function isValidPriceProfile(profile: PriceProfile): boolean {
  const numbers = [
    profile.inputPer1k,
    profile.outputPer1k,
    profile.cacheReadPer1k ?? 0,
    profile.cacheCreationPer1k ?? 0,
  ];
  return profile.currency === 'USD' && numbers.every((value) => Number.isFinite(value) && value >= 0);
}

function sandboxFix(osName: string): string {
  if (osName === 'win32') {
    return 'Install/start Docker Desktop or enable Windows Sandbox, then re-run readiness.';
  }
  if (osName === 'darwin') {
    return 'Install/start Docker Desktop (the macOS real backend), then re-run readiness.';
  }
  return 'Install bubblewrap (bwrap) or Docker, or configure sandbox.backend with a real backend, then re-run readiness.';
}

function normalizeOllamaModel(model: string): string {
  const trimmed = model.trim();
  return trimmed.includes(':') ? trimmed : `${trimmed}:latest`;
}

/**
 * Evaluate a clean config plus injected environment probes.
 *
 * Pure and synchronous: no network, no child process, no model pull. A blocked
 * report is a deterministic yes/no answer, not a warning-only health check.
 */
export function evaluateJobReadiness(input: JobReadinessInput): JobReadinessReport {
  const probes = input.probes;
  const strict = input.strict ?? input.config?.job.strict ?? true;
  const intent = input.intent ?? 'modify';
  const platform = probes.platform ?? { os: process.platform, node: process.version };
  const blockers: JobReadinessBlocker[] = [];
  const warnings: JobReadinessWarning[] = [];

  const toolRoundtrip = {
    authorized: probes.toolRoundtrip?.authorized ?? false,
    performed: probes.toolRoundtrip?.performed ?? false,
    ok: probes.toolRoundtrip?.performed ? (probes.toolRoundtrip?.ok ?? false) : null,
  };
  const sandbox = {
    backend: probes.sandbox.backend,
    capability: probes.sandbox.capability,
    canary: (probes.nativeSmoke?.sandboxCanary
      ?? probes.sandbox.canary
      ?? 'not-run') as SandboxCanaryStatus,
  };
  const configuredChecks = input.config?.job.checks ?? [];
  const verificationRequired = intent !== 'inspect' || configuredChecks.length > 0;
  const verification: JobReadinessReport['verification'] = {
    required: verificationRequired,
    runner: probes.testRunner.command ?? (configuredChecks.length > 0 ? 'job.checks' : null),
  };

  const addBlocker = (
    code: string,
    reason: JobStopReason,
    area: ReadinessArea,
    detail: string,
    fix: string,
  ): void => {
    blockers.push({ code, reason, area, detail, fix });
  };
  const addWarning = (code: string, area: ReadinessArea, detail: string): void => {
    warnings.push({ code, area, detail });
  };

  const baseAreas: Record<ReadinessArea, JobReadinessArea> = {
    config: { ok: true, detail: 'configuration parsed' },
    model: { ok: true, detail: 'model selected' },
    tools: { ok: true, detail: 'tool support checked' },
    environment: { ok: true, detail: 'sandbox checked' },
    verification: { ok: true, detail: 'verification checked' },
  };

  // Config parsing is a distinct failure: do not pretend the remaining areas
  // were evaluated against a valid config.
  if (!input.config) {
    baseAreas.config = {
      ok: false,
      detail: input.configError ?? 'configuration did not parse',
    };
    addBlocker(
      'config_parse_failed',
      'provider_error',
      'config',
      input.configError ?? 'Configuration could not be parsed.',
      'Fix the configuration (provider enum, model, sandbox backend) and re-run `kc readiness`.',
    );
    return {
      schemaVersion: 1,
      ready: false,
      strict,
      intent,
      supportLevel: 'implemented',
      provider: input.provider,
      requestedModel: input.model,
      model: input.model,
      modelSource: 'configured',
      areas: baseAreas,
      capability: { source: 'unknown', verified: false, supportsToolUse: null },
      sandbox,
      verification,
      connectivity: 'unverified',
      toolRoundtrip: { authorized: false, performed: false, ok: null },
      platform,
      blockers,
      warnings,
    };
  }

  const config = input.config;

  // ── Verification readiness (operator-approved checks) ──────────────────
  const configuredCommands = config.job.commands ?? [];
  if (configuredChecks.length > 0) {
    const commandIds = new Set(configuredCommands.map((spec) => spec.commandId));
    const missing = [
      ...new Set(
        configuredChecks
          .filter((check) => !commandIds.has(check.commandId))
          .map((check) => check.commandId),
      ),
    ];
    const checkIds = configuredChecks.map((check) => check.id);
    const duplicateChecks = [...new Set(checkIds.filter((id, index) => checkIds.indexOf(id) !== index))];

    if (missing.length > 0) {
      addBlocker(
        'verification_command_missing',
        'needs_input',
        'verification',
        `Required checks reference unapproved command id(s): ${missing.join(', ')}.`,
        'Register each command under job.commands or remove the check; a contract can never add one.',
      );
      baseAreas.verification.ok = false;
    }
    if (duplicateChecks.length > 0) {
      addBlocker(
        'verification_check_duplicate',
        'needs_input',
        'verification',
        `Duplicate required-check id(s): ${duplicateChecks.join(', ')}.`,
        'Give every check a unique id.',
      );
      baseAreas.verification.ok = false;
    }

    verification.checks = configuredChecks.map((check) => ({
      id: check.id,
      commandId: check.commandId,
      required: check.required,
      approved: commandIds.has(check.commandId),
    }));
    verification.commands = configuredCommands.length;

    try {
      createCommandRegistry(configuredCommands, {
        workspaceRoot: input.workspaceRoot ?? process.cwd(),
      });
      if (baseAreas.verification.ok) {
        baseAreas.verification.detail =
          `configured checks=${configuredChecks.length} commands=${configuredCommands.length}`;
      }
    } catch (error) {      const message = error instanceof Error ? error.message : String(error);
      if (missing.length === 0) {
        addBlocker(
          'verification_command_invalid',
          'needs_input',
          'verification',
          message,
          'Fix job.commands: unique ids, single-line commands, cwd inside the workspace, timeout within 1s..30min.',
        );
      }
      baseAreas.verification.ok = false;
    }
  }

  const selection = resolveProviderModelSelection({
    provider: input.provider,
    requestedModel: input.model,
    modelExplicit: input.modelExplicit,
  });

  let capability: JobReadinessReport['capability'] = {
    source: 'unknown',
    verified: false,
    supportsToolUse: null,
  };
  let connectivity: ConnectivityStatus = 'unverified';

  // ── Model selection (provider compatibility, no silent rewrite) ────────
  baseAreas.model.detail = `${selection.provider}/${selection.model} (${selection.source})`;
  if (selection.issue) {
    const codeByIssue = {
      'unknown-provider': 'provider_unknown',
      'provider-requires-explicit-model': 'model_requires_explicit_selection',
      'incompatible-explicit-model': 'model_incompatible_with_provider',
    } as const;
    const reason: JobStopReason =
      selection.issue.code === 'provider-requires-explicit-model' ? 'needs_input' : 'provider_error';
    addBlocker(
      codeByIssue[selection.issue.code],
      reason,
      'model',
      selection.issue.detail,
      selection.issue.fix,
    );
    baseAreas.model.ok = false;
  }
  if (selection.replacedModel) {
    addWarning(
      'provider_default_selected',
      'model',
      `Requested model "${selection.replacedModel}" was not inherited by provider ` +
        `"${selection.provider}"; using the provider default "${selection.model}".`,
    );
  }

  // ── Capability/tool support ────────────────────────────────────────────
  const operatorCapability = config.job.operatorCapabilities.find(
    (entry) => entry.provider === selection.provider && entry.model === selection.model,
  );
  const record: ModelCapabilityRecord | undefined = getModelCapabilityRecord(
    selection.provider,
    selection.model,
    operatorCapability,
  );

  if (!record) {
    const detail =
      `Tool support for "${selection.provider}/${selection.model}" is not declared in the ` +
      'shipped model registry.';
    if (strict) {
      addBlocker(
        'model_capabilities_unknown',
        'needs_input',
        'tools',
        detail,
        'Choose a registry model or add an explicit job.operatorCapabilities declaration for this model.',
      );
      baseAreas.tools.ok = false;
    } else {
      addWarning('model_capabilities_unknown', 'tools', `${detail} A strict job will not start until declared.`);
    }
  } else {
    capability = {
      source: record.source,
      verified: record.verified,
      supportsToolUse: record.supportsToolUse,
    };
    baseAreas.tools.detail =
      `${record.source}${record.verified ? '' : ' (unverified)'} · ` +
      `tool use ${record.supportsToolUse ? 'supported' : 'unsupported'}`;
    if (record.source === 'operator') {
      addWarning(
        'operator_capability_unverified',
        'tools',
        'Operator-supplied capability data is declared but never verified; live-task support cannot be claimed from it.',
      );
    }
    if (!record.supportsToolUse) {
      addBlocker(
        'tool_use_unsupported',
        'provider_error',
        'tools',
        `Model "${selection.provider}/${selection.model}" is known not to support tool use.`,
        'Choose a tool-capable model (for Ollama, e.g. llama3.1 or newer) before starting a job.',
      );
      baseAreas.tools.ok = false;
    }
  }

  // ── Ollama local model presence (never auto-pull) ──────────────────────
  if (selection.provider === 'ollama' && selection.model) {
    if (probes.ollamaModels === undefined || probes.ollamaModels === null) {
      const detail =
        `Local Ollama model presence could not be inspected offline for "${selection.model}". ` +
        'Readiness never runs `ollama list`/`ollama pull` on its own.';
      if (strict) {
        addBlocker(
          'ollama_models_unverified',
          'needs_input',
          'model',
          detail,
          'Run `ollama list` yourself and pass the installed model with --model; readiness will not pull it.',
        );
        baseAreas.model.ok = false;
      } else {
        addWarning('ollama_models_unverified', 'model', detail);
      }
    } else {
      const installed = probes.ollamaModels.map(normalizeOllamaModel);
      if (!installed.includes(normalizeOllamaModel(selection.model))) {
        addBlocker(
          'ollama_model_missing',
          'provider_error',
          'model',
          `Ollama model "${selection.model}" is not installed locally` +
            `${installed.length > 0 ? ` (installed: ${installed.join(', ')})` : ' (no models installed)'}.`,
          `Run "ollama pull ${selection.model}" yourself, or pass --model with an installed model; ` +
            'readiness never pulls models automatically.',
        );
        baseAreas.model.ok = false;
      }
    }
  }

  // ── Execution environment: sandbox backend presence/capability ─────────
  baseAreas.environment.detail =
    `backend=${sandbox.backend ?? 'none'} capability=${sandbox.capability} canary=${sandbox.canary}`;
  if (!config.sandbox.enabled) {
    if (strict) {
      addBlocker(
        'sandbox_disabled',
        'sandbox_unavailable',
        'environment',
        'Sandboxing is explicitly disabled, but a strict job requires a real execution boundary.',
        'Enable sandbox.enabled (or run a non-strict exploratory job knowingly).',
      );
      baseAreas.environment.ok = false;
    } else {
      addWarning('sandbox_disabled', 'environment', 'Sandboxing is disabled; commands would run unisolated.');
    }
  } else if (sandbox.canary === 'failed') {
    addBlocker(
      'sandbox_canary_failed',
      'sandbox_unavailable',
      'environment',
      `Sandbox backend "${sandbox.backend ?? 'unknown'}" is present but failed its execution canary.`,
      `Repair or replace the sandbox backend, then re-run readiness. ${sandboxFix(platform.os)}`,
    );
    baseAreas.environment.ok = false;
  } else if (sandbox.capability !== 'real') {
    const requiresReal = strict || config.sandbox.failIfNoSandbox;
    const detail =
      `No verified real sandbox backend is available ` +
      `(backend=${sandbox.backend ?? 'none'}, capability=${sandbox.capability}).`;
    if (requiresReal) {
      addBlocker(
        'sandbox_unavailable',
        'sandbox_unavailable',
        'environment',
        detail,
        sandboxFix(platform.os),
      );
      baseAreas.environment.ok = false;
    } else {
      addWarning(
        'sandbox_degraded',
        'environment',
        `${detail} Non-strict mode continues without isolation.`,
      );
    }
  }

  // ── Verification readiness (test runner) ───────────────────────────────
  if (configuredChecks.length === 0 && !probes.testRunner.available) {
    const detail = 'No project test runner was detected, so required checks cannot be executed.';
    if (verificationRequired) {
      addBlocker(
        'verification_runner_missing',
        'verification_missing',
        'verification',
        detail,
        'Add a test script/config (e.g. package.json "test") or configure an approved verification command.',
      );
      baseAreas.verification.ok = false;
    } else {
      addWarning('verification_not_required', 'verification', `${detail} This inspect-only job does not require one.`);
    }
  } else if (configuredChecks.length === 0) {
    baseAreas.verification.detail = `runner=${probes.testRunner.command ?? 'detected'}`;
  }

  // ── Strict-dollar pricing ──────────────────────────────────────────────
  const strictDollar = input.strictDollar ?? config.job.strictDollar;
  const profile =
    input.priceProfiles && input.priceProfiles.length > 0
      ? resolvePriceProfile(input.priceProfiles, selection.provider, selection.model)
      : undefined;
  if (strictDollar) {
    if (!profile) {
      addBlocker(
        'price_profile_missing',
        'needs_input',
        'model',
        `Strict-dollar mode has no versioned price profile for "${selection.provider}/${selection.model}".`,
        'Add a versioned price profile for this provider/model or disable strict-dollar mode.',
      );
      baseAreas.model.ok = false;
    } else if (!isValidPriceProfile(profile)) {
      addBlocker(
        'price_profile_invalid',
        'needs_input',
        'model',
        `Price profile "${profile.id}" is invalid (currency/rates must be finite, non-negative USD).`,
        'Fix the profile rates/currency; readiness will not invent a price.',
      );
      baseAreas.model.ok = false;
    }
  }

  // ── Connectivity: separate from static readiness ───────────────────────
  if (probes.toolRoundtrip) {
    const roundtrip = probes.toolRoundtrip;
    if (roundtrip.performed && !roundtrip.authorized) {
      connectivity = 'failed';
      addBlocker(
        'tool_roundtrip_unauthorized',
        'permission_denied',
        'model',
        'A provider tool roundtrip was performed without explicit operator authorization.',
        'Remove the probe or obtain explicit authorization before any provider tool request.',
      );
    } else if (roundtrip.authorized && roundtrip.performed) {
      if (roundtrip.ok) {
        connectivity = 'verified';
      } else {
        connectivity = 'failed';
        addBlocker(
          'tool_roundtrip_failed',
          'provider_error',
          'model',
          `The authorized provider tool roundtrip failed${roundtrip.detail ? `: ${roundtrip.detail}` : '.'}`,
          'Check credentials/connectivity for this provider, then re-run the authorized probe.',
        );
      }
    }
  }

  const supportLevel: JobReadinessSupportLevel =
    toolRoundtrip.authorized && toolRoundtrip.performed && toolRoundtrip.ok === true && connectivity === 'verified'
      ? 'live-task-verified'
      : sandbox.canary === 'passed'
        ? 'native-smoke-tested'
        : probes.fixtureTested === true
          ? 'fixture-tested'
          : 'implemented';

  return {
    schemaVersion: 1,
    ready: blockers.length === 0,
    strict,
    intent,
    supportLevel,
    provider: selection.provider,
    requestedModel: selection.requestedModel,
    model: selection.model,
    modelSource: selection.source,
    areas: baseAreas,
    capability,
    sandbox,
    verification,
    connectivity,
    toolRoundtrip,
    platform,
    blockers,
    warnings,
  };
}

// ── Human-readable formatting (CLI) ────────────────────────────────────────

export function formatJobReadinessReport(report: JobReadinessReport): string {
  const lines: string[] = [];
  lines.push(`Job readiness: ${report.ready ? 'READY' : 'BLOCKED'}${report.strict ? ' (strict)' : ''}`);
  lines.push(`Support level: ${report.supportLevel}`);
  lines.push(`Provider/model: ${report.provider}/${report.model} (${report.modelSource})`);
  if (report.requestedModel && report.requestedModel !== report.model) {
    lines.push(`Requested model: ${report.requestedModel} (replaced for provider compatibility)`);
  }
  lines.push(
    `Model capabilities: ${report.capability.source}` +
      (report.capability.source === 'unknown'
        ? ''
        : report.capability.verified
          ? ' (verified registry data)'
          : ' (UNVERIFIED operator data)'),
  );
  lines.push(
    `Sandbox: ${report.sandbox.backend ?? 'none'} / ${report.sandbox.capability} / canary ${report.sandbox.canary}`,
  );
  lines.push(
    `Verification: ${report.verification.required ? report.verification.runner ?? 'required (no runner detected)' : 'not required for inspect'}`,
  );
  lines.push(
    report.connectivity === 'verified'
      ? 'Provider connectivity: verified by an authorized tool roundtrip'
      : report.connectivity === 'failed'
        ? 'Provider connectivity: FAILED (authorized probe)'
        : 'Provider connectivity: unverified (static check only; no probe, network request or model pull)',
  );

  if (report.blockers.length > 0) {
    lines.push('', 'Blockers:');
    for (const blocker of report.blockers) {
      lines.push(`  - [${blocker.reason}] ${blocker.area}/${blocker.code}: ${blocker.detail}`);
      lines.push(`    fix: ${blocker.fix}`);
    }
  }
  if (report.warnings.length > 0) {
    lines.push('', 'Warnings:');
    for (const warning of report.warnings) {
      lines.push(`  - ${warning.area}/${warning.code}: ${warning.detail}`);
    }
  }
  return lines.join('\n');
}

// ── Static (offline) probes ────────────────────────────────────────────────

export interface StaticReadinessProbeOptions {
  cwd: string;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
}

function findExecutable(
  name: string,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): string | null {
  const pathValue = env.PATH ?? env.Path ?? '';
  const dirs = pathValue.split(path.delimiter).filter(Boolean);
  if (dirs.length === 0) return null;

  const extensions = platform === 'win32'
    ? (env.PATHEXT ?? '.EXE;.CMD;.BAT').split(';').filter(Boolean)
    : [''];
  const accessMode = platform === 'win32' ? fs.constants.F_OK : fs.constants.X_OK;

  for (const dir of dirs) {
    for (const extension of extensions) {
      const candidates = platform === 'win32'
        ? [path.join(dir, `${name}${extension}`), path.join(dir, `${name}${extension.toLowerCase()}`)]
        : [path.join(dir, name)];
      for (const candidate of candidates) {
        try {
          fs.accessSync(candidate, accessMode);
          return candidate;
        } catch {
          // keep looking
        }
      }
    }
  }
  return null;
}

function detectStaticSandbox(
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
): SandboxReadinessProbe {
  const notRun = 'not-run' as const;

  if (platform === 'win32') {
    const systemRoot = env.SystemRoot ?? env.SYSTEMROOT ?? env.windir ?? 'C:\\Windows';
    if (fs.existsSync(path.join(systemRoot, 'System32', 'WindowsSandbox.exe'))) {
      return { present: true, backend: 'windows-sandbox', capability: 'real', canary: notRun };
    }
    if (findExecutable('docker', env, platform)) {
      // Binary presence is not daemon capability; strict jobs stay blocked.
      return { present: true, backend: 'docker', capability: 'unknown', canary: notRun };
    }
    return { present: false, backend: null, capability: 'none', canary: notRun };
  }

  if (platform === 'darwin') {
    if (findExecutable('docker', env, platform)) {
      return { present: true, backend: 'docker', capability: 'unknown', canary: notRun };
    }
    return { present: false, backend: null, capability: 'none', canary: notRun };
  }

  if (findExecutable('bwrap', env, platform)) {
    return { present: true, backend: 'bubblewrap', capability: 'real', canary: notRun };
  }
  if (findExecutable('docker', env, platform)) {
    return { present: true, backend: 'docker', capability: 'unknown', canary: notRun };
  }

  // seccomp is a syscall filter without a single daemon; still not exercised.
  try {
    const actions = fs.readFileSync('/proc/sys/kernel/seccomp/actions_avail', 'utf-8');
    if (actions.includes('errno') && findExecutable('timeout', env, platform)) {
      return { present: true, backend: 'seccomp', capability: 'unknown', canary: notRun };
    }
  } catch {
    // not available
  }

  return { present: false, backend: null, capability: 'none', canary: notRun };
}

function detectStaticTestRunner(cwd: string): TestRunnerReadinessProbe {
  try {
    const raw = fs.readFileSync(path.join(cwd, 'package.json'), 'utf-8');
    const pkg = JSON.parse(raw) as { scripts?: Record<string, unknown> };
    const testScript = pkg.scripts?.test;
    if (typeof testScript === 'string' && testScript.trim().length > 0) {
      return { available: true, command: 'npm test', source: 'detected' };
    }
  } catch {
    // no package.json / invalid JSON: keep checking other project types
  }

  const knownProjects: ReadonlyArray<[string, string]> = [
    ['vitest.config.ts', 'npx vitest run'],
    ['vitest.config.js', 'npx vitest run'],
    ['vitest.config.mts', 'npx vitest run'],
    ['jest.config.js', 'npx jest'],
    ['jest.config.ts', 'npx jest'],
    ['pytest.ini', 'pytest'],
    ['tox.ini', 'pytest'],
    ['Cargo.toml', 'cargo test'],
    ['go.mod', 'go test ./...'],
  ];
  for (const [file, command] of knownProjects) {
    if (fs.existsSync(path.join(cwd, file))) {
      return { available: true, command, source: 'detected' };
    }
  }
  return { available: false, command: null, source: 'missing' };
}

/**
 * Read locally installed Ollama models from the manifest store.
 * Returns `null` when the store cannot be inspected — never network-probes.
 */
function listOllamaModels(homeDir: string): string[] | null {
  const libraryDir = path.join(
    homeDir,
    '.ollama',
    'models',
    'manifests',
    'registry.ollama.ai',
    'library',
  );
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(libraryDir, { withFileTypes: true });
  } catch {
    return null;
  }

  const models: string[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    try {
      const tags = fs.readdirSync(path.join(libraryDir, entry.name), { withFileTypes: true });
      for (const tag of tags) {
        if (tag.isDirectory()) models.push(`${entry.name}:${tag.name}`);
      }
    } catch {
      // unreadable tag directory: ignore this model, do not guess
    }
  }
  return models.sort();
}

/**
 * Build the default static probes. This is filesystem-only: no child process,
 * no network, no model download. Callers may inject their own probes instead.
 */
export function createStaticReadinessProbes(options: StaticReadinessProbeOptions): JobReadinessProbes {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const homeDir = options.homeDir ?? os.homedir();
  return {
    sandbox: detectStaticSandbox(platform, env),
    testRunner: detectStaticTestRunner(options.cwd),
    ollamaModels: listOllamaModels(homeDir),
    platform: { os: platform, node: process.version },
  };
}

// ── Config/CLI entry point ─────────────────────────────────────────────────

/** True when a config layer (not the defaults) explicitly selected a model. */
export function isModelExplicitlyConfigured(layers: readonly ConfigLayer[]): boolean {
  return layers.some(
    (layer) =>
      layer.source !== 'defaults' &&
      Object.prototype.hasOwnProperty.call(layer.config, 'model'),
  );
}

export interface LoadJobReadinessOptions {
  strict?: boolean;
  strictDollar?: boolean;
  priceProfiles?: readonly PriceProfile[];
  probes?: JobReadinessProbes;
}

/**
 * Load the on-disk config and evaluate static readiness for `cwd`.
 * Used by `kc readiness`; Bootstrap passes its already-loaded config instead.
 */
export async function loadJobReadinessForCwd(
  cwd: string,
  options: LoadJobReadinessOptions = {},
): Promise<JobReadinessReport> {
  let loaded: { config: Config; layers: ConfigLayer[] };
  try {
    loaded = await loadConfig(cwd);
  } catch (error) {
    // Config parsing is its own readiness area: return a deterministic blocked
    // report instead of throwing an unformatted CLI error.
    return evaluateJobReadiness({
      config: null,
      configError: error instanceof Error ? error.message : String(error),
      provider: process.env.KC_PROVIDER?.trim() || 'unknown',
      model: process.env.KC_MODEL?.trim() || '',
      modelExplicit: Boolean(process.env.KC_MODEL?.trim()),
      ...(options.strict !== undefined ? { strict: options.strict } : {}),
      ...(options.strictDollar !== undefined ? { strictDollar: options.strictDollar } : {}),
      probes: {
        sandbox: { present: false, backend: null, capability: 'unknown', canary: 'not-run' },
        testRunner: { available: false, command: null, source: 'missing' },
      },
    });
  }

  // JT-12: price profiles may come from project/user settings; an injected
  // list (tests/readiness CLI override) wins. Never invent prices.
  const priceProfiles =
    options.priceProfiles ??
    ((loaded.config.pricing?.profiles?.length ?? 0) > 0
      ? loaded.config.pricing.profiles
      : undefined);

  return evaluateJobReadiness({
    config: loaded.config,
    provider: loaded.config.provider,
    model: loaded.config.model,
    modelExplicit: isModelExplicitlyConfigured(loaded.layers),
    workspaceRoot: cwd,
    probes: options.probes ?? createStaticReadinessProbes({ cwd }),
    ...(options.strict !== undefined ? { strict: options.strict } : {}),
    ...(options.strictDollar !== undefined ? { strictDollar: options.strictDollar } : {}),
    ...(priceProfiles !== undefined ? { priceProfiles } : {}),
  });
}
