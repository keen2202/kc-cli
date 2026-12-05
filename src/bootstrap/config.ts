// Configuration loading system

import * as path from 'path';
import * as os from 'os';
import * as fs from 'fs';
import { logger } from '../services/infra/index.js';
import { ConfigSchema, type Config } from './config-schema.js';
import { loadEnvConfig } from './config-env.js';

export { ConfigSchema, type Config } from './config-schema.js';
export { loadEnvConfig } from './config-env.js';

export interface ConfigLayer {
  source: string;
  config: Partial<Config>;
}

let dotEnvLoaded = false;

/** Test-only: clear the single-load guard. */
export function resetDotEnvForTesting(): void {
  dotEnvLoaded = false;
}

/**
 * Load environment variables from `<cwd>/.env` into process.env.
 *
 * Lightweight parser (no dotenv dependency):
 * - Skips blank lines and comment lines
 * - Supports `KEY=VALUE` (optional `export ` prefix)
 * - Strips inline `# comment` from unquoted values (.env.example style)
 * - Strips matching single/double quotes around values
 * - Never overwrites variables already present in process.env,
 *   preserving the env > .env precedence
 *
 * Reads `.env` once per process, from the first `cwd` passed; subsequent
 * calls (with any cwd) are no-ops. A missing .env file is a no-op.
 */
export function loadDotEnv(cwd: string): void {
  if (dotEnvLoaded) return;
  dotEnvLoaded = true;

  const envPath = path.join(cwd, '.env');
  let content: string;
  try {
    content = fs.readFileSync(envPath, 'utf-8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') {
      logger.services.warn(`Failed to read .env from ${envPath}: ` + String(error));
    }
    return;
  }

  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;

    const eqIndex = line.indexOf('=');
    if (eqIndex <= 0) continue;

    let key = line.slice(0, eqIndex).trim();
    if (key.startsWith('export ')) key = key.slice('export '.length).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;

    let value = line.slice(eqIndex + 1).trim();
    const isQuoted =
      value.length >= 2 &&
      ((value.startsWith('"') && value.endsWith('"')) ||
        (value.startsWith("'") && value.endsWith("'")));
    if (isQuoted) {
      value = value.slice(1, -1);
    } else {
      // Strip inline comments from unquoted values (e.g. `KC_PROVIDER=anthropic  # note`)
      const hashIndex = value.indexOf('#');
      if (hashIndex !== -1) {
        value = value.slice(0, hashIndex).trim();
      }
    }

    // Real environment always wins over .env
    if (process.env[key] === undefined) {
      process.env[key] = value;
    }
  }
}

/**
 * Load configuration from multiple layers (priority ascending):
 * 1. System defaults
 * 2. User config (~/.kc-cli/settings.json)
 * 3. Project config (.kc-cli/settings.json)
 * 4. Environment variables (KC_*)
 * 5. CLI arguments (passed separately)
 *
 * Optimization: User and project config files are read in parallel
 * to reduce startup latency.
 */
export async function loadConfig(cwd: string): Promise<{ config: Config; layers: ConfigLayer[] }> {
  const layers: ConfigLayer[] = [];

  // Load .env into process.env before reading KC_* env vars, so values in a
  // project .env file (e.g. KC_API_KEY) are picked up by loadEnvConfig().
  loadDotEnv(cwd);

  // Layer 1: System defaults
  layers.push({
    source: 'defaults',
    config: ConfigSchema.parse({}),
  });

  // Layer 2 & 3: Read user and project config in parallel
  const userConfigPath = path.join(os.homedir(), '.kc-cli', 'settings.json');
  const projectConfigPath = path.join(cwd, '.kc-cli', 'settings.json');

  const [userConfig, projectConfig] = await Promise.all([
    loadConfigFile(userConfigPath),
    loadConfigFile(projectConfigPath),
  ]);

  if (userConfig) {
    layers.push({
      source: 'user',
      config: userConfig,
    });
  }

  if (projectConfig) {
    layers.push({
      source: 'project',
      config: projectConfig,
    });
  }

  // Layer 4: Environment variables
  const envConfig = loadEnvConfig();
  layers.push({
    source: 'env',
    config: envConfig,
  });

  // Merge all layers
  const merged = mergeConfigLayers(layers);
  const config = ConfigSchema.parse(merged);

  return { config, layers };
}

export async function loadConfigFile(filePath: string): Promise<Partial<Config> | null> {
  try {
    // Direct async read instead of sync existsSync + async readFile (eliminates TOCTOU race and extra syscall)
    const content = await fs.promises.readFile(filePath, 'utf-8');
    const parsed = JSON.parse(content);
    return parsed;
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return null;
    logger.services.warn(`Failed to load config from ${filePath}: ` + String(error));
    return null;
  }
}

export function mergeConfigLayers(layers: ConfigLayer[]): Partial<Config> {
  return layers.reduce((merged, layer) => {
    return deepMerge(merged, layer.config);
  }, {} as Partial<Config>);
}

export function deepMerge<T extends Record<string, unknown>>(target: T, source: Partial<T>): T {
  const result = { ...target };

  for (const key in source) {
    if (source[key] === undefined) continue;

    if (
      typeof source[key] === 'object' &&
      source[key] !== null &&
      !Array.isArray(source[key]) &&
      typeof target[key] === 'object' &&
      target[key] !== null &&
      !Array.isArray(target[key])
    ) {
      // Recursive merge for nested objects — cast needed because TypeScript
      // cannot track that both sides are Record<string, unknown>
      const nestedTarget = target[key] as Record<string, unknown>;
      const nestedSource = source[key] as Record<string, unknown>;
      (result as Record<string, unknown>)[key] = deepMerge(nestedTarget, nestedSource);
    } else if (Array.isArray(source[key]) && Array.isArray(target[key])) {
      // QUAL-02: Concatenate arrays instead of replacing
      (result as Record<string, unknown>)[key] = [...(target[key] as unknown[]), ...(source[key] as unknown[])];
    } else {
      (result as Record<string, unknown>)[key] = source[key];
    }
  }

  return result;
}
