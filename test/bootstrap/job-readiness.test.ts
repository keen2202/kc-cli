// JT-20 (JTR-SPEC §5.13 / JR-13): static, offline job readiness.
//
// These tests are the reproduction for the provider-switch / Ollama inheritance
// / unknown-capability / missing-sandbox / missing-runner / strict-dollar bugs.
// The evaluation itself must never probe the network, pull a model, or spawn a
// provider request; every environment fact is injected.

import { describe, it, expect, vi, beforeEach, afterEach, beforeAll, afterAll } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';

import {
  evaluateJobReadiness,
  createStaticReadinessProbes,
  formatJobReadinessReport,
  loadJobReadinessForCwd,
  JOB_READINESS_SUPPORT_LEVELS,
  type JobReadinessConfig,
  type JobReadinessInput,
  type JobReadinessProbes,
} from '../../src/bootstrap/job-readiness.js';
import { Bootstrap } from '../../src/bootstrap/Bootstrap.js';
import { ConfigSchema, loadEnvConfig } from '../../src/bootstrap/config.js';
import { resetState } from '../../src/bootstrap/state.js';
import { resetProfile } from '../../src/bootstrap/profiler.js';
import { JOB_STOP_REASONS, type JobStopReason } from '../../src/core/job.js';
import type { PriceProfile } from '../../src/services/budget/usage-accounting.js';

// Hermetic home directory: the readiness/Bootstrap paths must not read the
// developer's real ~/.kc-cli settings.
const homedirMock = vi.hoisted(() => ({ value: '' }));
vi.mock('os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('os')>();
  return { ...actual, homedir: () => homedirMock.value };
});

let testHome: string;

// Provider/model env overrides must not leak in from the developer shell; keep
// the test-suite sandbox override (test/setup.ts) intact.
const PROVIDER_ENV_KEYS = [
  'KC_PROVIDER',
  'KC_MODEL',
  'KC_JOB_STRICT',
  'KC_JOB_STRICT_DOLLAR',
  'KC_JOB_OPERATOR_CAPABILITIES',
];
const savedProviderEnv = new Map<string, string | undefined>();

beforeAll(() => {
  testHome = fs.mkdtempSync(path.join(os.tmpdir(), 'kc-job-readiness-home-'));
  homedirMock.value = testHome;
  for (const key of PROVIDER_ENV_KEYS) {
    savedProviderEnv.set(key, process.env[key]);
    delete process.env[key];
  }
});

afterAll(() => {
  for (const [key, value] of savedProviderEnv) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  fs.rmSync(testHome, { recursive: true, force: true });
});

afterEach(() => {
  vi.restoreAllMocks();
});

// ── Fixtures ────────────────────────────────────────────────────────────

function cleanConfig(overrides: {
  provider?: string;
  model?: string;
  sandbox?: Partial<JobReadinessConfig['sandbox']>;
  job?: Partial<JobReadinessConfig['job']>;
} = {}): JobReadinessConfig {
  return {
    provider: overrides.provider ?? 'deepseek',
    model: overrides.model ?? 'deepseek-v4-pro',
    sandbox: {
      enabled: true,
      backend: 'auto',
      failIfNoSandbox: true,
      ...overrides.sandbox,
    },
    job: {
      strict: true,
      strictDollar: false,
      operatorCapabilities: [],
      ...overrides.job,
    },
  };
}

function cleanProbes(overrides: Partial<JobReadinessProbes> = {}): JobReadinessProbes {
  return {
    sandbox: {
      present: true,
      backend: 'bubblewrap',
      capability: 'real',
      canary: 'passed',
      ...(overrides.sandbox ?? {}),
    },
    testRunner: {
      available: true,
      command: 'npm test',
      source: 'detected',
      ...(overrides.testRunner ?? {}),
    },
    ollamaModels: overrides.ollamaModels !== undefined ? overrides.ollamaModels : ['llama3.1:latest'],
    platform: overrides.platform ?? { os: 'linux', node: 'v24.18.0' },
    ...(overrides.toolRoundtrip ? { toolRoundtrip: overrides.toolRoundtrip } : {}),
    ...(overrides.fixtureTested !== undefined ? { fixtureTested: overrides.fixtureTested } : { fixtureTested: true }),
    ...(overrides.nativeSmoke ? { nativeSmoke: overrides.nativeSmoke } : { nativeSmoke: { sandboxCanary: 'passed' } }),
  };
}

function evaluate(overrides: Partial<JobReadinessInput> = {}) {
  return evaluateJobReadiness({
    config: cleanConfig(),
    provider: 'deepseek',
    model: 'deepseek-v4-pro',
    modelExplicit: false,
    probes: cleanProbes(),
    ...overrides,
  });
}

function reasonsOf(report: ReturnType<typeof evaluate>): JobStopReason[] {
  return report.blockers.map((blocker) => blocker.reason);
}

function validPriceProfile(): PriceProfile {
  return {
    id: 'deepseek-test',
    version: '2026-10-20',
    provider: 'deepseek',
    modelPattern: 'deepseek-v4-pro',
    currency: 'USD',
    inputPer1k: 0.001,
    outputPer1k: 0.002,
    source: 'unit-test fixture',
    updatedAt: '2026-10-20',
  };
}

it('preserves the readiness report fields and diagnostic ordering', async () => {
  const missingRunner = { available: false, command: null, source: 'missing' } as const;
  const reports = {
    ready: evaluate(),
    parseFailure: evaluate({
      config: null,
      configError: 'Invalid sandbox backend in settings.json',
      probes: cleanProbes({
        testRunner: missingRunner,
        toolRoundtrip: { authorized: true, performed: true, ok: true },
      }),
    }),
    orderedBlockers: evaluate({
      config: cleanConfig({
        job: {
          strictDollar: true,
          checks: [
            { id: 'acceptance', commandId: 'missing', required: true },
            { id: 'acceptance', commandId: 'other', required: false },
          ],
        },
      }),
      provider: 'ollama',
      model: 'gpt-4o',
      modelExplicit: true,
      probes: cleanProbes({
        ollamaModels: null,
        testRunner: missingRunner,
        nativeSmoke: { sandboxCanary: 'failed' },
        toolRoundtrip: { authorized: false, performed: true, ok: true },
      }),
    }),
    modelAndRunnerBlockers: evaluate({
      provider: 'unknown-provider',
      model: 'custom-model',
      modelExplicit: true,
      strictDollar: true,
      priceProfiles: [{ ...validPriceProfile(), provider: 'unknown-provider', modelPattern: '*', inputPer1k: -1 }],
      probes: cleanProbes({
        sandbox: { present: true, backend: 'docker', capability: 'unknown', canary: 'not-run' },
        testRunner: missingRunner,
        nativeSmoke: { sandboxCanary: 'not-run' },
        toolRoundtrip: { authorized: true, performed: true, ok: false, detail: 'Credentials rejected' },
      }),
    }),
    degradedInspect: evaluate({
      config: cleanConfig({ sandbox: { failIfNoSandbox: false }, job: { strict: false } }),
      provider: 'ollama',
      model: 'custom:latest',
      modelExplicit: true,
      intent: 'inspect',
      probes: cleanProbes({
        sandbox: { present: false, backend: null, capability: 'none', canary: 'not-run' },
        testRunner: missingRunner,
        ollamaModels: null,
        fixtureTested: false,
        nativeSmoke: { sandboxCanary: 'not-run' },
      }),
    }),
    approvedChecks: evaluate({
      config: cleanConfig({
        job: {
          strictDollar: true,
          commands: [{ commandId: 'tests', command: 'npm test' }],
          checks: [{ id: 'unit', commandId: 'tests', required: true }],
        },
      }),
      priceProfiles: [validPriceProfile()],
      probes: cleanProbes({
        testRunner: missingRunner,
        toolRoundtrip: { authorized: true, performed: true, ok: true },
      }),
    }),
  };
  await expect(JSON.stringify(reports, null, 2) + '\n')
    .toMatchFileSnapshot('../fixtures/job-readiness/reports.json');
});

// ── Clean configuration ─────────────────────────────────────────────────

describe('job readiness — clean configuration (JT-20)', () => {
  it('marks a clean config ready with every area independently satisfied', () => {
    const report = evaluate();

    expect(report.ready).toBe(true);
    expect(report.blockers).toEqual([]);
    expect(report.schemaVersion).toBe(1);
    expect(report.intent).toBe('modify');
    expect(report.provider).toBe('deepseek');
    expect(report.model).toBe('deepseek-v4-pro');
    expect(report.modelSource).toBe('configured');
    expect(report.areas.config.ok).toBe(true);
    expect(report.areas.model.ok).toBe(true);
    expect(report.areas.tools.ok).toBe(true);
    expect(report.areas.environment.ok).toBe(true);
    expect(report.areas.verification.ok).toBe(true);
    expect(report.capability.source).toBe('registry');
    expect(report.capability.supportsToolUse).toBe(true);
    expect(report.sandbox).toEqual({ backend: 'bubblewrap', capability: 'real', canary: 'passed' });
    expect(report.verification).toEqual({ required: true, runner: 'npm test' });
    // Static readiness never claims provider connectivity.
    expect(report.connectivity).toBe('unverified');
    expect(report.toolRoundtrip).toEqual({ authorized: false, performed: false, ok: null });
  });

  it('uses only job-protocol stop reasons for blockers', () => {
    const report = evaluate({
      config: cleanConfig({ provider: 'openai-compatible', model: 'custom-model' }),
      provider: 'openai-compatible',
      model: 'custom-model',
      modelExplicit: true,
      probes: cleanProbes({ sandbox: { present: false, backend: null, capability: 'none', canary: 'not-run' } }),
    });
    expect(report.ready).toBe(false);
    expect(reasonsOf(report).length).toBeGreaterThan(0);
    for (const reason of reasonsOf(report)) {
      expect(JOB_STOP_REASONS).toContain(reason);
    }
  });

  it('parses a truly clean ConfigSchema and evaluates it as ready', () => {
    const config = ConfigSchema.parse({});
    expect(config.job.strict).toBe(true);
    expect(config.job.strictDollar).toBe(false);
    expect(config.job.operatorCapabilities).toEqual([]);

    const report = evaluateJobReadiness({
      config,
      provider: config.provider,
      model: config.model,
      modelExplicit: false,
      probes: cleanProbes(),
    });
    expect(report.ready).toBe(true);
    expect(report.strict).toBe(true);
    expect(report.model).toBe('deepseek-v4-pro');
    expect(report.blockers).toEqual([]);
  });

  it('keeps the four support levels explicit and ordered', () => {
    expect(JOB_READINESS_SUPPORT_LEVELS).toEqual([
      'implemented',
      'fixture-tested',
      'native-smoke-tested',
      'live-task-verified',
    ]);
    expect(evaluate().supportLevel).toBe('native-smoke-tested');
  });

  it('exposes static job-readiness settings through KC_JOB_* env vars', () => {
    const previous = {
      strict: process.env.KC_JOB_STRICT,
      strictDollar: process.env.KC_JOB_STRICT_DOLLAR,
      capabilities: process.env.KC_JOB_OPERATOR_CAPABILITIES,
    };
    process.env.KC_JOB_STRICT = 'false';
    process.env.KC_JOB_STRICT_DOLLAR = 'true';
    process.env.KC_JOB_OPERATOR_CAPABILITIES = JSON.stringify([{
      provider: 'openai-compatible',
      model: 'custom-model',
      supportsToolUse: true,
    }]);
    try {
      const envConfig = loadEnvConfig();
      expect(envConfig.job?.strict).toBe(false);
      expect(envConfig.job?.strictDollar).toBe(true);
      expect(envConfig.job?.operatorCapabilities).toEqual([
        { provider: 'openai-compatible', model: 'custom-model', supportsToolUse: true },
      ]);
    } finally {
      if (previous.strict === undefined) delete process.env.KC_JOB_STRICT;
      else process.env.KC_JOB_STRICT = previous.strict;
      if (previous.strictDollar === undefined) delete process.env.KC_JOB_STRICT_DOLLAR;
      else process.env.KC_JOB_STRICT_DOLLAR = previous.strictDollar;
      if (previous.capabilities === undefined) delete process.env.KC_JOB_OPERATOR_CAPABILITIES;
      else process.env.KC_JOB_OPERATOR_CAPABILITIES = previous.capabilities;
    }
  });

  it('formats a human-readable report without inventing verification', () => {
    const text = formatJobReadinessReport(evaluate());
    expect(text).toContain('READY');
    expect(text).toContain('deepseek/deepseek-v4-pro');
    expect(text).toContain('unverified');
  });
});

// ── Provider switch / model selection ──────────────────────────────────

describe('job readiness — provider switch (JT-20)', () => {
  it('replaces an inherited cloud model with the provider default', () => {
    const report = evaluate({
      config: cleanConfig({ provider: 'anthropic', model: 'deepseek-v4-pro' }),
      provider: 'anthropic',
      model: 'deepseek-v4-pro',
      modelExplicit: false,
    });

    expect(report.ready).toBe(true);
    expect(report.requestedModel).toBe('deepseek-v4-pro');
    expect(report.model).toBe('claude-sonnet-4-20250514');
    expect(report.modelSource).toBe('provider-default');
    expect(report.warnings.some((warning) => warning.code === 'provider_default_selected')).toBe(true);
  });

  it('blocks an explicitly incompatible model instead of silently rewriting it', () => {
    const report = evaluate({
      config: cleanConfig({ provider: 'anthropic', model: 'deepseek-v4-pro' }),
      provider: 'anthropic',
      model: 'deepseek-v4-pro',
      modelExplicit: true,
    });

    expect(report.ready).toBe(false);
    expect(report.model).toBe('deepseek-v4-pro');
    expect(report.blockers).toContainEqual(expect.objectContaining({
      code: 'model_incompatible_with_provider',
      reason: 'provider_error',
      area: 'model',
    }));
    const blocker = report.blockers.find((entry) => entry.code === 'model_incompatible_with_provider')!;
    expect(blocker.detail).toContain('deepseek');
    expect(blocker.fix).toContain('--model');
  });

  it('requires an explicit model when the provider has no known default', () => {
    const report = evaluate({
      config: cleanConfig({ provider: 'openai-compatible', model: '' }),
      provider: 'openai-compatible',
      model: '',
      modelExplicit: false,
    });

    expect(report.ready).toBe(false);
    expect(report.blockers).toContainEqual(expect.objectContaining({
      code: 'model_requires_explicit_selection',
      reason: 'needs_input',
      area: 'model',
    }));
  });

  it('treats an unknown provider as a config/model blocker', () => {
    const report = evaluate({
      config: cleanConfig({ provider: 'not-a-provider', model: 'x' }),
      provider: 'not-a-provider',
      model: 'x',
      modelExplicit: true,
    });
    expect(report.ready).toBe(false);
    expect(report.blockers).toContainEqual(expect.objectContaining({
      code: 'provider_unknown',
      reason: 'provider_error',
    }));
  });
});

// ── Ollama: no cloud-default inheritance, no auto pull ─────────────────

describe('job readiness — Ollama (JT-20)', () => {
  it('does not inherit a cloud default model into Ollama', () => {
    const report = evaluate({
      config: cleanConfig({ provider: 'ollama', model: 'deepseek-v4-pro' }),
      provider: 'ollama',
      model: 'deepseek-v4-pro',
      modelExplicit: false,
      probes: cleanProbes({ ollamaModels: ['llama3.1:latest'] }),
    });

    expect(report.model).toBe('llama3');
    expect(report.modelSource).toBe('provider-default');
    expect(report.ready).toBe(false);
    expect(report.blockers).toContainEqual(expect.objectContaining({
      code: 'ollama_model_missing',
      reason: 'provider_error',
      area: 'model',
    }));
    const blocker = report.blockers.find((entry) => entry.code === 'ollama_model_missing')!;
    // The fix is an instruction for the operator; readiness must not run it.
    expect(blocker.fix).toContain('ollama pull');
  });

  it('accepts an installed Ollama model and uses its registry capabilities', () => {
    const report = evaluate({
      config: cleanConfig({ provider: 'ollama', model: 'llama3.1' }),
      provider: 'ollama',
      model: 'llama3.1',
      modelExplicit: true,
    });

    expect(report.ready).toBe(true);
    expect(report.model).toBe('llama3.1');
    expect(report.capability.supportsToolUse).toBe(true);
    expect(report.blockers).toEqual([]);
  });

  it('blocks when local model presence could not be inspected offline', () => {
    const report = evaluate({
      config: cleanConfig({ provider: 'ollama', model: 'llama3.1' }),
      provider: 'ollama',
      model: 'llama3.1',
      modelExplicit: true,
      probes: cleanProbes({ ollamaModels: null }),
    });

    expect(report.ready).toBe(false);
    expect(report.blockers).toContainEqual(expect.objectContaining({
      code: 'ollama_models_unverified',
      reason: 'needs_input',
    }));
  });

  it('never performs a network probe or model pull during evaluation', () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const report = evaluate({
      config: cleanConfig({ provider: 'ollama', model: 'llama3.1' }),
      provider: 'ollama',
      model: 'llama3.1',
      modelExplicit: true,
    });
    expect(report.ready).toBe(true);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(report.connectivity).toBe('unverified');
  });
});

// ── Unknown model capabilities / operator declarations ─────────────────

describe('job readiness — unknown capabilities (JT-20)', () => {
  const customConfig = cleanConfig({ provider: 'openai-compatible', model: 'my-custom-model' });

  it('blocks strict jobs when capabilities are unknown', () => {
    const report = evaluate({
      config: customConfig,
      provider: 'openai-compatible',
      model: 'my-custom-model',
      modelExplicit: true,
    });

    expect(report.ready).toBe(false);
    expect(report.capability).toEqual({ source: 'unknown', verified: false, supportsToolUse: null });
    expect(report.blockers).toContainEqual(expect.objectContaining({
      code: 'model_capabilities_unknown',
      reason: 'needs_input',
      area: 'tools',
    }));
  });

  it('allows a non-strict job with a warning when capabilities are unknown', () => {
    const report = evaluate({
      config: cleanConfig({
        provider: 'openai-compatible',
        model: 'my-custom-model',
        job: { strict: false },
      }),
      provider: 'openai-compatible',
      model: 'my-custom-model',
      modelExplicit: true,
    });

    expect(report.ready).toBe(true);
    expect(report.strict).toBe(false);
    expect(report.capability.source).toBe('unknown');
    expect(report.warnings.some((warning) => warning.code === 'model_capabilities_unknown')).toBe(true);
  });

  it('labels operator-supplied capabilities as unverified and never as registry-verified', () => {
    const report = evaluate({
      config: cleanConfig({
        provider: 'openai-compatible',
        model: 'my-custom-model',
        job: {
          operatorCapabilities: [{
            provider: 'openai-compatible',
            model: 'my-custom-model',
            supportsToolUse: true,
            maxContextWindow: 64_000,
          }],
        },
      }),
      provider: 'openai-compatible',
      model: 'my-custom-model',
      modelExplicit: true,
    });

    expect(report.ready).toBe(true);
    expect(report.capability).toEqual({ source: 'operator', verified: false, supportsToolUse: true });
    expect(report.warnings.some((warning) => warning.code === 'operator_capability_unverified')).toBe(true);
    expect(report.warnings.some((warning) => warning.code === 'model_capabilities_unknown')).toBe(false);
  });

  it('blocks a model known not to support tool use', () => {
    const report = evaluate({
      config: cleanConfig({ provider: 'ollama', model: 'llama3' }),
      provider: 'ollama',
      model: 'llama3',
      modelExplicit: true,
      probes: cleanProbes({ ollamaModels: ['llama3:latest'] }),
    });

    expect(report.ready).toBe(false);
    expect(report.blockers).toContainEqual(expect.objectContaining({
      code: 'tool_use_unsupported',
      reason: 'provider_error',
      area: 'tools',
    }));
  });
});

// ── Execution environment / sandbox ────────────────────────────────────

describe('job readiness — sandbox (JT-20)', () => {
  it('blocks a strict job when no sandbox backend exists', () => {
    const report = evaluate({
      probes: cleanProbes({ sandbox: { present: false, backend: null, capability: 'none', canary: 'not-run' } }),
    });

    expect(report.ready).toBe(false);
    expect(report.areas.environment.ok).toBe(false);
    expect(report.blockers).toContainEqual(expect.objectContaining({
      code: 'sandbox_unavailable',
      reason: 'sandbox_unavailable',
      area: 'environment',
    }));
  });

  it('blocks a strict job when sandbox capability is unknown', () => {
    const report = evaluate({
      probes: cleanProbes({ sandbox: { present: true, backend: 'docker', capability: 'unknown', canary: 'not-run' } }),
    });
    expect(report.ready).toBe(false);
    expect(report.blockers).toContainEqual(expect.objectContaining({
      reason: 'sandbox_unavailable',
      area: 'environment',
    }));
  });

  it('blocks when a present backend fails the execution canary', () => {
    const report = evaluate({
      probes: cleanProbes({
        sandbox: { present: true, backend: 'bubblewrap', capability: 'real', canary: 'failed' },
        nativeSmoke: { sandboxCanary: 'failed' },
      }),
    });
    expect(report.ready).toBe(false);
    expect(report.blockers).toContainEqual(expect.objectContaining({
      code: 'sandbox_canary_failed',
      reason: 'sandbox_unavailable',
    }));
  });

  it('allows an explicitly degraded non-strict job with a warning', () => {
    const report = evaluate({
      config: cleanConfig({ sandbox: { failIfNoSandbox: false }, job: { strict: false } }),
      probes: cleanProbes({ sandbox: { present: false, backend: null, capability: 'none', canary: 'not-run' } }),
    });

    expect(report.ready).toBe(true);
    expect(report.warnings.some((warning) => warning.code === 'sandbox_degraded')).toBe(true);
    expect(report.blockers).toEqual([]);
  });

  it('respects an explicitly disabled sandbox as a strict blocker', () => {
    const report = evaluate({
      config: cleanConfig({ sandbox: { enabled: false } }),
    });
    expect(report.ready).toBe(false);
    expect(report.blockers).toContainEqual(expect.objectContaining({
      code: 'sandbox_disabled',
      reason: 'sandbox_unavailable',
    }));
  });
});

// ── Verification readiness ─────────────────────────────────────────────

describe('job readiness — verification (JT-20)', () => {
  it('blocks a modifying job when the test runner is missing', () => {
    const report = evaluate({
      probes: cleanProbes({ testRunner: { available: false, command: null, source: 'missing' } }),
    });

    expect(report.ready).toBe(false);
    expect(report.areas.verification.ok).toBe(false);
    expect(report.blockers).toContainEqual(expect.objectContaining({
      code: 'verification_runner_missing',
      reason: 'verification_missing',
      area: 'verification',
    }));
  });

  it('does not require a test runner for an inspect-only job', () => {
    const report = evaluate({
      intent: 'inspect',
      probes: cleanProbes({ testRunner: { available: false, command: null, source: 'missing' } }),
    });

    expect(report.ready).toBe(true);
    expect(report.verification.required).toBe(false);
    expect(report.warnings.some((warning) => warning.code === 'verification_not_required')).toBe(true);
  });
});

// ── Strict-dollar pricing ──────────────────────────────────────────────

describe('job readiness — strict-dollar pricing (JT-20)', () => {
  it('blocks strict-dollar mode without a matching price profile', () => {
    const report = evaluate({
      config: cleanConfig({ job: { strictDollar: true } }),
      priceProfiles: [],
    });

    expect(report.ready).toBe(false);
    expect(report.blockers).toContainEqual(expect.objectContaining({
      code: 'price_profile_missing',
      reason: 'needs_input',
      area: 'model',
    }));
  });

  it('allows strict-dollar mode with a matching versioned price profile', () => {
    const report = evaluate({
      config: cleanConfig({ job: { strictDollar: true } }),
      priceProfiles: [validPriceProfile()],
    });

    expect(report.ready).toBe(true);
    expect(report.blockers).toEqual([]);
  });

  it('rejects invalid price data in strict-dollar mode', () => {
    const report = evaluate({
      config: cleanConfig({ job: { strictDollar: true } }),
      priceProfiles: [{ ...validPriceProfile(), inputPer1k: Number.NaN }],
    });
    expect(report.ready).toBe(false);
    expect(report.blockers).toContainEqual(expect.objectContaining({
      code: 'price_profile_invalid',
      reason: 'needs_input',
    }));
  });
});

// ── Connectivity separation / authorized roundtrip ────────────────────

describe('job readiness — connectivity and tool roundtrip (JT-20)', () => {
  it('does not claim connectivity without an authorized roundtrip', () => {
    const report = evaluate({
      probes: cleanProbes({ toolRoundtrip: { authorized: false, performed: false, ok: false } }),
    });
    expect(report.ready).toBe(true);
    expect(report.connectivity).toBe('unverified');
    expect(report.supportLevel).toBe('native-smoke-tested');
  });

  it('records an authorized successful roundtrip as live-task-verified', () => {
    const report = evaluate({
      probes: cleanProbes({ toolRoundtrip: { authorized: true, performed: true, ok: true } }),
    });
    expect(report.ready).toBe(true);
    expect(report.connectivity).toBe('verified');
    expect(report.supportLevel).toBe('live-task-verified');
  });

  it('fails closed when a roundtrip ran without authorization', () => {
    const report = evaluate({
      probes: cleanProbes({ toolRoundtrip: { authorized: false, performed: true, ok: true } }),
    });
    expect(report.ready).toBe(false);
    expect(report.blockers).toContainEqual(expect.objectContaining({
      code: 'tool_roundtrip_unauthorized',
      reason: 'permission_denied',
    }));
  });

  it('blocks when an authorized roundtrip fails', () => {
    const report = evaluate({
      probes: cleanProbes({ toolRoundtrip: { authorized: true, performed: true, ok: false } }),
    });
    expect(report.ready).toBe(false);
    expect(report.connectivity).toBe('failed');
    expect(report.blockers).toContainEqual(expect.objectContaining({
      code: 'tool_roundtrip_failed',
      reason: 'provider_error',
    }));
  });
});

// ── Config parsing separation ─────────────────────────────────────────

describe('job readiness — config parsing (JT-20)', () => {
  it('blocks with a config-area reason when configuration did not parse', () => {
    const report = evaluate({
      config: null,
      configError: 'KC_PROVIDER="not-a-provider" is invalid',
    });

    expect(report.ready).toBe(false);
    expect(report.areas.config.ok).toBe(false);
    expect(report.blockers).toContainEqual(expect.objectContaining({
      code: 'config_parse_failed',
      reason: 'provider_error',
      area: 'config',
    }));
    expect(report.supportLevel).toBe('implemented');
  });
});

// ── Static, offline probes ────────────────────────────────────────────

describe('job readiness — static probes (JT-20)', () => {
  let tmpCwd: string;

  beforeEach(() => {
    tmpCwd = fs.mkdtempSync(path.join(os.tmpdir(), 'kc-readiness-probe-'));
    fs.writeFileSync(
      path.join(tmpCwd, 'package.json'),
      JSON.stringify({ name: 'fixture', scripts: { test: 'vitest run' } }),
    );
  });

  afterEach(() => {
    fs.rmSync(tmpCwd, { recursive: true, force: true });
  });

  it('detects the project test runner without spawning a process', () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const probes = createStaticReadinessProbes({
      cwd: tmpCwd,
      platform: 'linux',
      env: { PATH: '' },
      homeDir: path.join(tmpCwd, 'empty-home'),
    });

    expect(probes.testRunner).toEqual({ available: true, command: 'npm test', source: 'detected' });
    expect(probes.sandbox).toMatchObject({ present: false, capability: 'none' });
    expect(probes.ollamaModels).toBeNull();
    expect(probes.platform?.os).toBe('linux');
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

// ── On-disk config entry point (used by `kc readiness`) ────────────────

describe('job readiness — load from disk (JT-20)', () => {
  let tmpCwd: string;

  beforeEach(() => {
    tmpCwd = fs.mkdtempSync(path.join(os.tmpdir(), 'kc-readiness-disk-'));
    fs.mkdirSync(path.join(tmpCwd, '.kc-cli'), { recursive: true });
    fs.writeFileSync(
      path.join(tmpCwd, 'package.json'),
      JSON.stringify({ name: 'fixture', scripts: { test: 'vitest run' } }),
    );
  });

  afterEach(() => {
    fs.rmSync(tmpCwd, { recursive: true, force: true });
  });

  it('loads provider/model from config and treats a config-layer model as explicit', async () => {
    fs.writeFileSync(
      path.join(tmpCwd, '.kc-cli', 'settings.json'),
      JSON.stringify({ provider: 'anthropic', model: 'deepseek-v4-pro' }),
    );

    const report = await loadJobReadinessForCwd(tmpCwd, { probes: cleanProbes() });

    expect(report.requestedModel).toBe('deepseek-v4-pro');
    expect(report.modelSource).toBe('explicit');
    expect(report.model).toBe('deepseek-v4-pro');
    expect(report.ready).toBe(false);
    expect(report.blockers).toContainEqual(expect.objectContaining({
      code: 'model_incompatible_with_provider',
    }));
  });

  it('does not inherit the default cloud model when only the provider is configured', async () => {
    fs.writeFileSync(
      path.join(tmpCwd, '.kc-cli', 'settings.json'),
      JSON.stringify({ provider: 'ollama' }),
    );

    const report = await loadJobReadinessForCwd(tmpCwd, {
      probes: cleanProbes({ ollamaModels: ['llama3.1:latest'] }),
    });

    expect(report.requestedModel).toBe('deepseek-v4-pro');
    expect(report.modelSource).toBe('provider-default');
    expect(report.model).toBe('llama3');
    expect(report.blockers).toContainEqual(expect.objectContaining({
      code: 'ollama_model_missing',
    }));
  });

  it('reports an unparseable on-disk config as a config-area blocker', async () => {
    fs.writeFileSync(
      path.join(tmpCwd, '.kc-cli', 'settings.json'),
      JSON.stringify({ sandbox: { backend: 'not-a-backend' } }),
    );

    const report = await loadJobReadinessForCwd(tmpCwd, { probes: cleanProbes() });

    expect(report.ready).toBe(false);
    expect(report.areas.config.ok).toBe(false);
    expect(report.blockers).toContainEqual(expect.objectContaining({
      code: 'config_parse_failed',
      reason: 'provider_error',
      area: 'config',
    }));
  });
});

// ── Bootstrap wiring ──────────────────────────────────────────────────

describe('job readiness — Bootstrap wiring (JT-20)', () => {
  let tmpCwd: string;

  function bootstrapOptions(overrides: Record<string, unknown> = {}) {
    return {
      cwd: tmpCwd,
      verbose: false,
      printMode: true,
      bareMode: true,
      permissionMode: 'default' as const,
      maxTurns: null,
      maxBudgetUsd: null,
      ...overrides,
    };
  }

  beforeEach(() => {
    resetState();
    resetProfile();
    tmpCwd = fs.mkdtempSync(path.join(os.tmpdir(), 'kc-readiness-bootstrap-'));
    fs.writeFileSync(
      path.join(tmpCwd, 'package.json'),
      JSON.stringify({ name: 'fixture', scripts: { test: 'vitest run' } }),
    );
  });

  afterEach(() => {
    resetState();
    resetProfile();
    fs.rmSync(tmpCwd, { recursive: true, force: true });
  });

  it('performs no readiness/network probe on default startup', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const result = await new Bootstrap(bootstrapOptions({
      provider: 'deepseek',
      model: 'deepseek-v4-pro',
    })).compose();

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(result.jobReadiness).toBeUndefined();
    expect(result.model).toBe('deepseek-v4-pro');
  });

  it('resolves a provider default instead of inheriting an incompatible cloud model', async () => {
    const result = await new Bootstrap(bootstrapOptions({ provider: 'ollama' })).compose();
    expect(result.provider).toBe('ollama');
    expect(result.model).toBe('llama3');
  });

  it('evaluates injected offline probes when explicitly requested', async () => {
    const result = await new Bootstrap(bootstrapOptions({
      provider: 'deepseek',
      model: 'deepseek-v4-pro',
      readinessCheck: true,
      readinessProbes: cleanProbes(),
    })).compose();

    expect(result.jobReadiness).toBeDefined();
    expect(result.jobReadiness?.ready).toBe(true);
    expect(result.jobReadiness?.supportLevel).toBe('native-smoke-tested');
  });
});

// JT-03/JT-05: readiness must validate the operator's fixed acceptance plan
// without executing any command.
describe('configured verification checks', () => {
  const commands = [{ commandId: 'unit', command: 'npm test', label: 'unit' }];

  it('accepts checks referencing approved commands even without a detected runner', () => {
    const report = evaluate({
      config: cleanConfig({
        job: { commands, checks: [{ id: 'c1', commandId: 'unit', required: true }] },
      }),
      probes: cleanProbes({
        testRunner: { available: false, command: null, source: 'missing' },
      }),
      workspaceRoot: process.cwd(),
    });

    expect(report.blockers).toEqual([]);
    expect(report.verification.required).toBe(true);
    expect(report.verification.runner).toBe('job.checks');
    expect(report.verification.checks).toEqual([
      { id: 'c1', commandId: 'unit', required: true, approved: true },
    ]);
    expect(report.verification.commands).toBe(1);
    expect(report.areas.verification.detail).toContain('checks=1');
  });

  it('blocks a check that references an unapproved command', () => {
    const report = evaluate({
      config: cleanConfig({
        job: { commands, checks: [{ id: 'c1', commandId: 'missing', required: true }] },
      }),
      workspaceRoot: process.cwd(),
    });

    expect(report.ready).toBe(false);
    expect(report.blockers.map((blocker) => blocker.code)).toContain('verification_command_missing');
    expect(report.verification.checks?.[0]).toMatchObject({
      id: 'c1',
      commandId: 'missing',
      approved: false,
    });
  });

  it('blocks duplicate check ids', () => {
    const report = evaluate({
      config: cleanConfig({
        job: {
          commands,
          checks: [
            { id: 'dup', commandId: 'unit', required: true },
            { id: 'dup', commandId: 'unit', required: false },
          ],
        },
      }),
      workspaceRoot: process.cwd(),
    });

    expect(report.blockers.map((blocker) => blocker.code)).toContain('verification_check_duplicate');
  });

  it('blocks an invalid command registry (cwd escaping the workspace)', () => {
    const report = evaluate({
      config: cleanConfig({
        job: {
          commands: [{ commandId: 'bad', command: 'npm test', cwd: '../outside' }],
          checks: [{ id: 'c1', commandId: 'bad', required: true }],
        },
      }),
      workspaceRoot: process.cwd(),
    });

    expect(report.blockers.map((blocker) => blocker.code)).toContain('verification_command_invalid');
    expect(report.areas.verification.ok).toBe(false);
  });
});
