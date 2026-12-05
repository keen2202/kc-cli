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

import { loadConfig, type Config, type ConfigLayer } from './config.js';
import { describeSandbox, evaluateEnvironment } from './readiness/environment.js';
import {
  describeToolRoundtrip, evaluateConnectivity, evaluateLocalModel, evaluateModelSelection, evaluatePricing,
} from './readiness/model.js';
import { createStaticReadinessProbes } from './readiness/probes.js';
import type {
  JobReadinessArea, JobReadinessInput, JobReadinessReport, LoadJobReadinessOptions,
  ReadinessArea, ReadinessDiagnostics,
} from './readiness/protocol.js';
import { evaluateTools } from './readiness/tools.js';
import {
  describeVerification, evaluateApprovedChecks, evaluateVerificationRunner,
} from './readiness/verification.js';

export type { OperatorModelCapability } from '../api/capabilities.js';
export { createStaticReadinessProbes } from './readiness/probes.js';
export { JOB_READINESS_SUPPORT_LEVELS } from './readiness/protocol.js';
export type {
  ConnectivityStatus, JobReadinessArea, JobReadinessBlocker, JobReadinessConfig, JobReadinessInput,
  JobReadinessProbes, JobReadinessReport, JobReadinessSupportLevel, JobReadinessWarning,
  LoadJobReadinessOptions, ReadinessArea, SandboxCanaryStatus, SandboxCapability, SandboxReadinessProbe,
  StaticReadinessProbeOptions, TestRunnerReadinessProbe, ToolRoundtripProbe,
} from './readiness/protocol.js';

function evaluateConfig(input: JobReadinessInput, diagnostics: ReadinessDiagnostics): JobReadinessArea {
  if (input.config) return { ok: true, detail: 'configuration parsed' };

  diagnostics.addBlocker(
    'config_parse_failed',
    'provider_error',
    input.configError ?? 'Configuration could not be parsed.',
    'Fix the configuration (provider enum, model, sandbox backend) and re-run `kc readiness`.',
  );
  return { ok: false, detail: input.configError ?? 'configuration did not parse' };
}

function resolveSupportLevel(
  report: JobReadinessReport,
  fixtureTested?: boolean,
): JobReadinessReport['supportLevel'] {
  const { toolRoundtrip, connectivity, sandbox } = report;
  if (toolRoundtrip.authorized && toolRoundtrip.performed && toolRoundtrip.ok === true && connectivity === 'verified') {
    return 'live-task-verified';
  }
  if (sandbox.canary === 'passed') return 'native-smoke-tested';
  return fixtureTested === true ? 'fixture-tested' : 'implemented';
}

/** Evaluate configuration and supplied probes without network or child processes. */
export function evaluateJobReadiness(input: JobReadinessInput): JobReadinessReport {
  const { config, probes } = input;
  const strict = input.strict ?? config?.job.strict ?? true;
  const intent = input.intent ?? 'modify';
  const configuredChecks = config?.job.checks ?? [];
  const blockers: JobReadinessReport['blockers'] = [];
  const warnings: JobReadinessReport['warnings'] = [];
  const diagnosticsFor = (area: ReadinessArea): ReadinessDiagnostics => ({
    addBlocker(code, reason, detail, fix) {
      blockers.push({ code, reason, area, detail, fix });
    },
    addWarning(code, detail) {
      warnings.push({ code, area, detail });
    },
  });

  const report: JobReadinessReport = {
    schemaVersion: 1,
    ready: false,
    strict,
    intent,
    supportLevel: 'implemented',
    provider: input.provider,
    requestedModel: input.model,
    model: input.model,
    modelSource: 'configured',
    areas: {
      config: evaluateConfig(input, diagnosticsFor('config')),
      model: { ok: true, detail: 'model selected' },
      tools: { ok: true, detail: 'tool support checked' },
      environment: { ok: true, detail: 'sandbox checked' },
      verification: { ok: true, detail: 'verification checked' },
    },
    capability: { source: 'unknown', verified: false, supportsToolUse: null },
    sandbox: describeSandbox(probes),
    verification: describeVerification(intent, configuredChecks, probes.testRunner),
    connectivity: 'unverified',
    toolRoundtrip: describeToolRoundtrip(),
    platform: probes.platform ?? { os: process.platform, node: process.version },
    blockers,
    warnings,
  };
  if (!config) return report;

  const { areas, sandbox, verification } = report;
  const modelDiagnostics = diagnosticsFor('model');
  const verificationDiagnostics = diagnosticsFor('verification');

  // Interleave the area checks in the report's diagnostic order.
  evaluateApprovedChecks(
    configuredChecks, config.job.commands ?? [], input.workspaceRoot, verification, areas.verification, verificationDiagnostics,
  );
  const selection = evaluateModelSelection(input, areas.model, modelDiagnostics);
  report.provider = selection.provider;
  report.requestedModel = selection.requestedModel;
  report.model = selection.model;
  report.modelSource = selection.source;
  report.capability = evaluateTools(selection, config.job.operatorCapabilities, strict, areas.tools, diagnosticsFor('tools'));
  evaluateLocalModel(selection, probes.ollamaModels, strict, areas.model, modelDiagnostics);
  evaluateEnvironment(config.sandbox, sandbox, strict, report.platform.os, areas.environment, diagnosticsFor('environment'));
  evaluateVerificationRunner(probes.testRunner, verification, areas.verification, verificationDiagnostics);
  evaluatePricing(selection, input.strictDollar ?? config.job.strictDollar, input.priceProfiles, areas.model, modelDiagnostics);
  report.toolRoundtrip = describeToolRoundtrip(probes.toolRoundtrip);
  report.connectivity = evaluateConnectivity(probes.toolRoundtrip, modelDiagnostics);
  report.supportLevel = resolveSupportLevel(report, probes.fixtureTested);
  report.ready = blockers.length === 0;
  return report;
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

// ── Config/CLI entry point ─────────────────────────────────────────────────

/** True when a config layer (not the defaults) explicitly selected a model. */
export function isModelExplicitlyConfigured(layers: readonly ConfigLayer[]): boolean {
  return layers.some(
    (layer) =>
      layer.source !== 'defaults' &&
      Object.prototype.hasOwnProperty.call(layer.config, 'model'),
  );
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
