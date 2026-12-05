import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type {
  JobReadinessProbes, SandboxReadinessProbe, StaticReadinessProbeOptions, TestRunnerReadinessProbe,
} from './protocol.js';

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
