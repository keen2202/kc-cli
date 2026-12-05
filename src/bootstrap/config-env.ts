import { logger } from '../services/infra/index.js';
import { configEnvSchemas, type Config } from './config-schema.js';

const {
  provider: providerSchema,
  permissionMode: permissionModeSchema,
  noninteractiveAskPolicy: noninteractiveAskPolicySchema,
  searchProvider: searchProviderSchema,
  sandboxBackend: sandboxBackendSchema,
  sandboxEnforcement: sandboxEnforcementSchema,
} = configEnvSchemas;

function readApiAndPermissionEnv(config: Partial<Config>): void {
  if (process.env.KC_API_KEY) {
    config.apiKey = process.env.KC_API_KEY;
  }
  if (process.env.KC_API_BASE_URL) {
    config.apiBaseUrl = process.env.KC_API_BASE_URL;
  }
  if (process.env.KC_MODEL) {
    config.model = process.env.KC_MODEL;
  }
  if (process.env.KC_PROVIDER) {
    const result = providerSchema.safeParse(process.env.KC_PROVIDER);
    if (result.success) {
      config.provider = result.data;
    } else {
      logger.services.warn(`Invalid KC_PROVIDER value: "${process.env.KC_PROVIDER}" -- discarding`);
    }
  }
  if (process.env.KC_PERMISSION_MODE) {
    const result = permissionModeSchema.safeParse(process.env.KC_PERMISSION_MODE);
    if (result.success) {
      config.permissionMode = result.data;
    } else {
      logger.services.warn(`Invalid KC_PERMISSION_MODE value: "${process.env.KC_PERMISSION_MODE}" -- discarding`);
    }
  }
  if (process.env.KC_NONINTERACTIVE_ASK_POLICY) {
    const result = noninteractiveAskPolicySchema.safeParse(process.env.KC_NONINTERACTIVE_ASK_POLICY);
    if (result.success) {
      config.noninteractiveAskPolicy = result.data;
    } else {
      logger.services.warn(`Invalid KC_NONINTERACTIVE_ASK_POLICY value: "${process.env.KC_NONINTERACTIVE_ASK_POLICY}" -- discarding`);
    }
  }
  if (process.env.KC_SEARCH_PROVIDER) {
    const result = searchProviderSchema.safeParse(process.env.KC_SEARCH_PROVIDER);
    if (result.success) {
      config.searchProvider = result.data;
    } else {
      logger.services.warn(`Invalid KC_SEARCH_PROVIDER value: "${process.env.KC_SEARCH_PROVIDER}" -- discarding`);
    }
  }
  if (process.env.KC_SEARCH_API_KEY) {
    config.searchApiKey = process.env.KC_SEARCH_API_KEY;
  }
  if (process.env.KC_VERBOSE) {
    config.verbose = process.env.KC_VERBOSE === 'true' || process.env.KC_VERBOSE === '1';
  }
}

function readTurnEnv(config: Partial<Config>): void {
  if (process.env.KC_MAX_TURNS) {
    const parsed = parseInt(process.env.KC_MAX_TURNS, 10);
    if (Number.isFinite(parsed)) {
      config.maxTurns = parsed;
    } else {
      logger.services.warn(`Invalid KC_MAX_TURNS value: "${process.env.KC_MAX_TURNS}" -- using default`);
    }
  }
  if (process.env.KC_AUTO_EXTEND_TURNS) {
    config.autoExtendTurns = process.env.KC_AUTO_EXTEND_TURNS === 'true' || process.env.KC_AUTO_EXTEND_TURNS === '1';
  }
  if (process.env.KC_MAX_TURNS_CEILING) {
    const parsed = parseInt(process.env.KC_MAX_TURNS_CEILING, 10);
    if (Number.isFinite(parsed)) {
      config.maxTurnsCeiling = parsed;
    } else {
      logger.services.warn(`Invalid KC_MAX_TURNS_CEILING value: "${process.env.KC_MAX_TURNS_CEILING}" -- using default`);
    }
  }
  if (process.env.KC_MIN_TURNS) {
    const parsed = parseInt(process.env.KC_MIN_TURNS, 10);
    if (Number.isFinite(parsed) && parsed >= 0) {
      config.minTurns = parsed;
    } else {
      logger.services.warn(`Invalid KC_MIN_TURNS value: "${process.env.KC_MIN_TURNS}" -- using default`);
    }
  }
  if (process.env.KC_AUTO_COMMIT_INTERVAL) {
    const parsed = parseInt(process.env.KC_AUTO_COMMIT_INTERVAL, 10);
    if (Number.isFinite(parsed) && parsed >= 0) {
      config.autoCommitInterval = parsed;
    } else {
      logger.services.warn(`Invalid KC_AUTO_COMMIT_INTERVAL value: "${process.env.KC_AUTO_COMMIT_INTERVAL}" -- using default`);
    }
  }
}

function readSandboxEnv(config: Partial<Config>): void {
  if (!config.sandbox) config.sandbox = {} as Partial<Config['sandbox']> as Config['sandbox'];
  const sb = config.sandbox;
  if (process.env.KC_SANDBOX_ENABLED) {
    sb.enabled = process.env.KC_SANDBOX_ENABLED === 'true' || process.env.KC_SANDBOX_ENABLED === '1';
  }
  if (process.env.KC_SANDBOX_BACKEND) {
    const result = sandboxBackendSchema.safeParse(process.env.KC_SANDBOX_BACKEND);
    if (result.success) {
      sb.backend = result.data;
    } else {
      logger.services.warn(`Invalid KC_SANDBOX_BACKEND value: "${process.env.KC_SANDBOX_BACKEND}" -- discarding`);
    }
  }
  if (process.env.KC_SANDBOX_ALLOW_NETWORK) {
    sb.allowNetwork = process.env.KC_SANDBOX_ALLOW_NETWORK === 'true' || process.env.KC_SANDBOX_ALLOW_NETWORK === '1';
  }
  if (process.env.KC_SANDBOX_MAX_MEMORY_MB) {
    const parsed = parseInt(process.env.KC_SANDBOX_MAX_MEMORY_MB, 10);
    if (Number.isFinite(parsed)) {
      sb.maxMemoryMb = parsed;
    } else {
      logger.services.warn(`Invalid KC_SANDBOX_MAX_MEMORY_MB value: "${process.env.KC_SANDBOX_MAX_MEMORY_MB}" -- using default`);
    }
  }
  if (process.env.KC_SANDBOX_CPU_TIME_LIMIT_SEC) {
    const parsed = parseInt(process.env.KC_SANDBOX_CPU_TIME_LIMIT_SEC, 10);
    if (Number.isFinite(parsed)) {
      sb.cpuTimeLimitSec = parsed;
    } else {
      logger.services.warn(`Invalid KC_SANDBOX_CPU_TIME_LIMIT_SEC value: "${process.env.KC_SANDBOX_CPU_TIME_LIMIT_SEC}" -- using default`);
    }
  }
  if (process.env.KC_SANDBOX_FAIL_IF_NO_SANDBOX) {
    sb.failIfNoSandbox = process.env.KC_SANDBOX_FAIL_IF_NO_SANDBOX === 'true' || process.env.KC_SANDBOX_FAIL_IF_NO_SANDBOX === '1';
  }
  if (process.env.KC_SANDBOX_DEFAULT_ENFORCEMENT) {
    const result = sandboxEnforcementSchema.safeParse(process.env.KC_SANDBOX_DEFAULT_ENFORCEMENT);
    if (result.success) {
      sb.defaultEnforcement = result.data;
    } else {
      logger.services.warn(`Invalid KC_SANDBOX_DEFAULT_ENFORCEMENT value: "${process.env.KC_SANDBOX_DEFAULT_ENFORCEMENT}" -- discarding`);
    }
  }
  if (process.env.KC_SANDBOX_TOOL_POLICIES) {
    try {
      sb.toolPolicies = JSON.parse(process.env.KC_SANDBOX_TOOL_POLICIES);
    } catch {
      logger.services.warn('Failed to parse KC_SANDBOX_TOOL_POLICIES environment variable');
    }
  }
}

function readJobEnv(config: Partial<Config>): void {
  // Trusted job readiness (JT-20). These are static inputs only: no provider
  // probe is triggered by enabling them.
  if (!config.job) config.job = {} as Partial<Config['job']> as Config['job'];
  const job = config.job;
  if (process.env.KC_JOB_STRICT) {
    job.strict = process.env.KC_JOB_STRICT === 'true' || process.env.KC_JOB_STRICT === '1';
  }
  if (process.env.KC_JOB_STRICT_DOLLAR) {
    job.strictDollar = process.env.KC_JOB_STRICT_DOLLAR === 'true' || process.env.KC_JOB_STRICT_DOLLAR === '1';
  }
  if (process.env.KC_JOB_OPERATOR_CAPABILITIES) {
    try {
      const parsed = JSON.parse(process.env.KC_JOB_OPERATOR_CAPABILITIES);
      if (Array.isArray(parsed)) {
        job.operatorCapabilities = parsed;
      } else {
        logger.services.warn('KC_JOB_OPERATOR_CAPABILITIES must be a JSON array -- discarding');
      }
    } catch {
      logger.services.warn('Failed to parse KC_JOB_OPERATOR_CAPABILITIES environment variable');
    }
  }
}

function readMemoryEnv(config: Partial<Config>): void {
  if (!config.memory) config.memory = {} as Partial<Config['memory']> as Config['memory'];
  const mem = config.memory;
  if (process.env.KC_MEMORY_ENABLED) {
    mem.enabled = process.env.KC_MEMORY_ENABLED === 'true' || process.env.KC_MEMORY_ENABLED === '1';
  }
  if (process.env.KC_MEMORY_AUTO_EXTRACT) {
    mem.autoExtract = process.env.KC_MEMORY_AUTO_EXTRACT === 'true' || process.env.KC_MEMORY_AUTO_EXTRACT === '1';
  }
  if (process.env.KC_MEMORY_LLM_EXTRACTION) {
    if (!mem.llmExtraction) mem.llmExtraction = {} as Config['memory']['llmExtraction'];
    mem.llmExtraction.enabled =
      process.env.KC_MEMORY_LLM_EXTRACTION === 'true' || process.env.KC_MEMORY_LLM_EXTRACTION === '1';
  }
  if (process.env.KC_MEMORY_LLM_EXTRACTION_MODEL) {
    mem.llmExtractionModel = process.env.KC_MEMORY_LLM_EXTRACTION_MODEL;
  }
  if (process.env.KC_MEMORY_SEMANTIC_DEDUP_THRESHOLD) {
    const raw = Number(process.env.KC_MEMORY_SEMANTIC_DEDUP_THRESHOLD);
    if (Number.isFinite(raw) && raw >= 0 && raw <= 1) {
      mem.semanticDedupThreshold = raw;
    } else {
      logger.services.warn(`Invalid KC_MEMORY_SEMANTIC_DEDUP_THRESHOLD value: "${process.env.KC_MEMORY_SEMANTIC_DEDUP_THRESHOLD}" -- discarding`);
    }
  }
  if (process.env.KC_MEMORY_LLM_TRIGGER_ON_FEEDBACK) {
    mem.llmTriggerOnFeedbackSignal =
      process.env.KC_MEMORY_LLM_TRIGGER_ON_FEEDBACK === 'true' || process.env.KC_MEMORY_LLM_TRIGGER_ON_FEEDBACK === '1';
  }
  if (process.env.KC_MEMORY_MAX_EXTRACTION_COST_USD) {
    const raw = Number(process.env.KC_MEMORY_MAX_EXTRACTION_COST_USD);
    if (Number.isFinite(raw) && raw >= 0) {
      mem.maxExtractionCostUsdPerSession = raw;
    } else {
      logger.services.warn(`Invalid KC_MEMORY_MAX_EXTRACTION_COST_USD value: "${process.env.KC_MEMORY_MAX_EXTRACTION_COST_USD}" -- discarding`);
    }
  }
}

function readRuntimeEnv(config: Partial<Config>): void {
  if (process.env.KC_PROMPT_SURFACES_CONDITIONAL_INJECTION) {
    if (!config.promptSurfaces) config.promptSurfaces = {} as Config['promptSurfaces'];
    config.promptSurfaces.conditionalInjection =
      process.env.KC_PROMPT_SURFACES_CONDITIONAL_INJECTION === 'true' || process.env.KC_PROMPT_SURFACES_CONDITIONAL_INJECTION === '1';
  }

  // Runtime control policy (harness-evolution T2)
  if (process.env.KC_RUNTIME_CONTROL_ENABLED) {
    if (!config.runtimeControl) config.runtimeControl = {} as Config['runtimeControl'];
    config.runtimeControl.enabled =
      process.env.KC_RUNTIME_CONTROL_ENABLED === 'true' || process.env.KC_RUNTIME_CONTROL_ENABLED === '1';
  }
  if (process.env.KC_RUNTIME_CONTROL_RETRY_INTERVENTION) {
    const raw = process.env.KC_RUNTIME_CONTROL_RETRY_INTERVENTION;
    if (raw === 'soft' || raw === 'hard') {
      if (!config.runtimeControl) config.runtimeControl = {} as Config['runtimeControl'];
      config.runtimeControl.retryIntervention = raw;
    } else {
      logger.services.warn(`Invalid KC_RUNTIME_CONTROL_RETRY_INTERVENTION value: "${raw}" -- discarding`);
    }
  }

  // Offline experiment runtime (agp-experiment-runtime T2)
  if (process.env.KC_EXPERIMENTS_ENABLED) {
    if (!config.experiments) config.experiments = {} as Config['experiments'];
    config.experiments.enabled =
      process.env.KC_EXPERIMENTS_ENABLED === 'true' || process.env.KC_EXPERIMENTS_ENABLED === '1';
  }
  if (process.env.KC_EXPERIMENTS_CATALOG_PATH) {
    if (!config.experiments) config.experiments = {} as Config['experiments'];
    config.experiments.catalogPath = process.env.KC_EXPERIMENTS_CATALOG_PATH;
  }
}

function readImEnv(config: Partial<Config>): void {
  if (!config.im) config.im = {} as Partial<Config['im']> as Config['im'];
  const im = config.im;
  if (process.env.KC_IM_ENABLED) {
    im.enabled = process.env.KC_IM_ENABLED === 'true' || process.env.KC_IM_ENABLED === '1';
  }
  if (!im.adapters) im.adapters = {} as any;
  if (!im.adapters.feishu) im.adapters.feishu = {} as any;
  if (process.env.KC_IM_FEISHU_ENABLED) {
    im.adapters.feishu.enabled = process.env.KC_IM_FEISHU_ENABLED === 'true' || process.env.KC_IM_FEISHU_ENABLED === '1';
  }
  if (process.env.KC_IM_FEISHU_APP_ID) {
    im.adapters.feishu.appId = process.env.KC_IM_FEISHU_APP_ID;
  }
  if (process.env.KC_IM_FEISHU_APP_SECRET) {
    im.adapters.feishu.appSecret = process.env.KC_IM_FEISHU_APP_SECRET;
  }
}

export function loadEnvConfig(): Partial<Config> {
  const config: Partial<Config> = {};
  readApiAndPermissionEnv(config);
  readTurnEnv(config);
  readSandboxEnv(config);
  readJobEnv(config);
  readMemoryEnv(config);
  readRuntimeEnv(config);
  readImEnv(config);
  return config;
}
