import { z } from 'zod';
// T17: provider id set is owned by the PROVIDER_SPECS table (import-free leaf
// module — safe to evaluate this early at boot).
import { PROVIDER_IDS } from '../api/provider-specs.js';

const configObject = z.object({
  // API Configuration
  apiKey: z.string().optional(),
  apiBaseUrl: z.string().optional(),
  model: z.string().default('deepseek-v4-pro'),
  // Derived from PROVIDER_SPECS — adding a provider row there extends this enum.
  provider: z.enum(PROVIDER_IDS).default('deepseek'),

  // JT-12 / JR-08: versioned price profiles used for measured USD cost and
  // strict-dollar reservations. Empty by default: without a profile the engine
  // never claims a measured cost and never creates dollar reservations.
  pricing: z.object({
    profiles: z.array(z.object({
      id: z.string().min(1),
      version: z.string().min(1),
      provider: z.string().min(1),
      /** Exact model id, or `*` for a provider-wide profile. */
      modelPattern: z.string().min(1),
      currency: z.literal('USD').default('USD'),
      inputPer1k: z.number().nonnegative(),
      outputPer1k: z.number().nonnegative(),
      cacheReadPer1k: z.number().nonnegative().optional(),
      cacheCreationPer1k: z.number().nonnegative().optional(),
      /** Where the numbers came from (provider pricing page + date). */
      source: z.string().default('unstated'),
      updatedAt: z.string().default('unknown'),
    })).default([]),
    /** Worst-case bound reserved before each provider request (default 4096). */
    maxOutputTokensPerRequest: z.number().int().positive().optional(),
  }).default({ profiles: [] }),

  // Permission Configuration
  permissionMode: z.enum(['default', 'bypassPermissions', 'dontAsk', 'plan', 'acceptEdits', 'auto']).default('default'),
  permissions: z.object({
    allow: z.array(z.string()).default([]),
    deny: z.array(z.string()).default([]),
    ask: z.array(z.string()).default([]),
  }).default({ allow: [], deny: [], ask: [] }),
  additionalDirectories: z.array(z.string()).default([]),
  // T1 (H1): fail-safe policy for 'ask' decisions in non-interactive contexts
  // (no UI approval handler). 'deny' (default) refuses; 'allow'/'proceed' opt in.
  noninteractiveAskPolicy: z.enum(['deny', 'allow', 'proceed']).default('deny'),

  // Tool Configuration
  toolTimeout: z.number().default(30),
  maxFileReadSize: z.number().default(100000), // 100KB
  maxOutputSize: z.number().default(10000), // 10KB

  // Database Configuration
  databaseConnections: z.record(z.object({
    type: z.enum(['sqlite', 'postgres', 'mysql']),
    path: z.string().optional(),     // for sqlite
    host: z.string().optional(),     // for postgres/mysql
    port: z.number().optional(),
    database: z.string().optional(),
    user: z.string().optional(),
    password: z.string().optional(),
    readonly: z.boolean().optional(),
  })).default({}),

  // SQL Tool Security Configuration (S1 hardening)
  sql: z.object({
    /** Whitelist of allowed database file paths. Ad-hoc paths outside this list are rejected. */
    allowedPaths: z.array(z.string()).default([]),
    /** When false (default), write queries (INSERT/UPDATE/DELETE/CREATE/DROP/ALTER) are rejected. */
    allowWrite: z.boolean().default(false),
  }).default({}),

  // Web Configuration
  searchProvider: z.enum(['tavily', 'google', 'bing', 'brave']).default('tavily'),
  searchApiKey: z.string().optional(),

  // Memory Configuration
  memory: z.object({
    enabled: z.boolean().default(true),
    autoExtract: z.boolean().default(true),
    autoConsolidate: z.boolean().default(true),
    idleThresholdMinutes: z.number().default(5),
    consolidationMinHours: z.number().default(24),
    consolidationMinSessions: z.number().default(5),
    extractionTurnThrottle: z.number().default(3),
    maxMemoriesPerType: z.number().default(50),
    maxSessionSnapshots: z.number().default(100),
    sessionRetentionDays: z.number().default(30),
    sessionArchiveRetentionDays: z.number().default(90),
    relevanceSearchLimit: z.number().default(5),
    // ── LLM semantic extraction (T6) — off by default (zero behaviour change) ──
    llmExtraction: z.object({
      enabled: z.boolean().default(false),
    }).default({}),
    llmExtractionModel: z.string().optional(),
    semanticDedupThreshold: z.number().min(0).max(1).default(0.85),
    llmTriggerOnFeedbackSignal: z.boolean().default(true),
    maxExtractionCostUsdPerSession: z.number().min(0).optional(),
    // ── Failure signature → memory bridging (harness-evolution T8) — off by default ──
  }).default({}),

  // Sandbox Configuration
  sandbox: z.object({
    enabled: z.boolean().default(true),
    backend: z
      .enum(['auto', 'bubblewrap', 'seccomp', 'docker', 'windows-sandbox', 'noop'])
      .default('auto'),
    allowNetwork: z.boolean().default(false),
    maxMemoryMb: z.number().default(512),
    cpuTimeLimitSec: z.number().default(60),
    /** If true, throw an error instead of silently falling back to noop sandbox */
    failIfNoSandbox: z.boolean().default(true),
    /** Default enforcement level for tools not explicitly configured */
    defaultEnforcement: z.enum(['required', 'preferred', 'optional', 'excluded', 'inherit']).default('preferred'),
    /** Per-tool sandbox policy overrides keyed by tool name */
    toolPolicies: z.record(
      z.object({
        allowNetwork: z.boolean().optional(),
        maxMemoryMb: z.number().optional(),
        cpuTimeLimitSec: z.number().optional(),
        enforcement: z.enum(['required', 'preferred', 'optional', 'excluded', 'inherit']).optional(),
      })
    ).default({}),
    /** Pattern-based rules for tool name matching */
    patternRules: z.array(
      z.object({
        pattern: z.string(),
        policy: z.object({
          allowNetwork: z.boolean().optional(),
          maxMemoryMb: z.number().optional(),
          cpuTimeLimitSec: z.number().optional(),
          enforcement: z.enum(['required', 'preferred', 'optional', 'excluded', 'inherit']).optional(),
        }),
      })
    ).default([]),
  }).default({}),

  // Trusted job readiness (JT-20) — static/offline checks only.
  // `strict` blocks unknown model capabilities / missing sandbox / missing
  // runner rather than silently downgrading; `strictDollar` additionally
  // requires a versioned price profile before a job may run. Operator-supplied
  // capability data is accepted but never treated as verified.
  job: z.object({
    strict: z.boolean().default(true),
    strictDollar: z.boolean().default(false),
    operatorCapabilities: z.array(z.object({
      provider: z.string().min(1),
      model: z.string().min(1),
      supportsToolUse: z.boolean(),
      supportsStreamingToolCalls: z.boolean().optional(),
      maxContextWindow: z.number().int().positive().optional(),
      maxOutputTokens: z.number().int().positive().optional(),
    })).default([]),
    // JT-03/JT-05: operator-approved verification commands and the fixed
    // acceptance plan. Required checks may only reference these command ids.
    commands: z.array(z.object({
      commandId: z.string().trim().min(1),
      command: z.string().trim().min(1),
      cwd: z.string().optional(),
      timeoutMs: z.number().int().positive().optional(),
      label: z.string().optional(),
      env: z.record(z.string()).optional(),
    })).default([]),
    checks: z.array(z.object({
      id: z.string().trim().min(1),
      commandId: z.string().trim().min(1),
      required: z.boolean().default(true),
    })).default([]),
  }).default({}),

  // MCP Configuration
  mcp: z.object({
    enabled: z.boolean().default(true),
    /**
     * T23 (P2): per-server connection timeout for background MCP connects.
     * Previously a hardcoded 30s sat on the startup critical path; connections
     * now run off it with a tighter default (10s) that is still generous for
     * slow npx-based servers.
     */
    connectionTimeoutMs: z.number().int().positive().max(120_000).default(10_000),
  }).default({}),

  // ── Prompt instruction surfaces (harness-evolution T1) — off by default ──
  promptSurfaces: z.object({
    /** Enable predicate-triggered conditional prompt injection (bootstrap/failure-recovery surfaces). */
    conditionalInjection: z.boolean().default(false),
  }).default({}),

  // ── Cross-turn runtime control policy (harness-evolution T2) — off by default ──
  runtimeControl: z.object({
    enabled: z.boolean().default(false),
    /** Consecutive failures of the same (tool, input) call before intervention. */
    maxSameCallRetries: z.number().int().min(1).default(2),
    /** 'soft' injects a retry-discipline instruction; 'hard' rejects the repeated call. */
    retryIntervention: z.enum(['soft', 'hard']).default('soft'),
    /** Consecutive read-only turns before the exploration-loop breaker fires. */
    maxReadOnlyStreak: z.number().int().min(1).default(5),
    /** Total tool-message cap before a redirect instruction is injected (0 = disabled). */
    maxTotalToolMessages: z.number().int().min(0).default(0),
    /** Custom redirect instruction injected when the tool-message cap is hit. */
    redirectInstruction: z.string().optional(),
  }).default({}),

  // ── Offline experiment runtime (agp-experiment-runtime) — default OFF ──
  experiments: z.object({
    /** Master switch. false → ExperimentRuntime is a pure no-op (zero disk IO). */
    enabled: z.boolean().default(false),
    /** Catalog path relative to cwd (or absolute). */
    catalogPath: z.string().default('.kc-cli/experiments/catalog.json'),
    /** Run-outcome JSONL directory. */
    runsDir: z.string().default('.kc-cli/experiments/runs'),
  }).default({}),

  // IM Platform Integration
  im: z.object({
    enabled: z.boolean().default(false),
    adapters: z.object({
      feishu: z.object({
        enabled: z.boolean().default(false),
        appId: z.string().optional(),
        appSecret: z.string().optional(),
        options: z.record(z.unknown()).optional(),
      }).default({ enabled: false }),
      wecom: z.object({
        enabled: z.boolean().default(false),
        appId: z.string().optional(),
        appSecret: z.string().optional(),
        options: z.record(z.unknown()).optional(),
      }).default({ enabled: false }),
      dingtalk: z.object({
        enabled: z.boolean().default(false),
        appId: z.string().optional(),
        appSecret: z.string().optional(),
        options: z.record(z.unknown()).optional(),
      }).default({ enabled: false }),
    }).default({}),
    session: z.object({
      timeoutMinutes: z.number().default(30),
      maxSessions: z.number().default(100),
      maxQueueSize: z.number().default(10),
    }).default({}),
  }).default({ enabled: false }),

  // Agent Turn Configuration
  maxTurns: z.number().default(80),
  // Auto-extend the turn budget while the agent is actively making progress
  // (editing files or issuing tool calls). Default ON so long-running tasks
  // are not force-stopped at the initial maxTurns; a stalled agent (no
  // progress in the last 5 turns) still stops at the current budget.
  autoExtendTurns: z.boolean().default(true),
  // Hard ceiling for auto-extended turns. 0 (or negative) = unbounded: an
  // actively-progressing task is never cut off by a turn ceiling.
  maxTurnsCeiling: z.number().default(400),
  // Minimum turns before the agent may exit (0 = disabled). Guards long tasks
  // against premature abandonment during read/exploration-heavy phases.
  minTurns: z.number().default(0),
  // JT-04: deprecated and ignored. Kept at 0 so existing settings files still
  // parse; the engine never mutates the user's index/HEAD implicitly.
  autoCommitInterval: z.number().default(0),

  // General
  verbose: z.boolean().default(false),
  color: z.boolean().default(true),
});

export const ConfigSchema = configObject.default({});
export type Config = z.infer<typeof ConfigSchema>;

const sandboxShape = configObject.shape.sandbox.removeDefault().shape;

export const configEnvSchemas = {
  provider: configObject.shape.provider,
  permissionMode: configObject.shape.permissionMode,
  noninteractiveAskPolicy: configObject.shape.noninteractiveAskPolicy,
  searchProvider: configObject.shape.searchProvider,
  sandboxBackend: sandboxShape.backend,
  sandboxEnforcement: sandboxShape.defaultEnforcement,
};
