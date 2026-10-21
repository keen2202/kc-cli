import { Command } from 'commander';
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

function readVersion(): string {
  try {
    const pkg = JSON.parse(readFileSync(join(__dirname, '../../package.json'), 'utf-8'));
    return pkg.version;
  } catch {
    return '0.0.0';
  }
}

export const VERSION = readVersion();

export interface CLIDelegates {
  onRunAgent: (prompt: string | undefined, opts: Record<string, any>) => Promise<void>;
  onShowConfig: () => Promise<void>;
  onListTools: () => Promise<void>;
}

export function createProgram(delegates: CLIDelegates): Command {
  const program = new Command();

  program
    .name('kc')
    .description('KC-CLI - Intelligent CLI Agent System')
    .version(VERSION)
    .argument('[prompt]', 'What would you like me to do?')
    .option('-c, --cwd <directory>', 'Working directory', process.cwd())
    .option('-m, --mode <mode>', 'Permission mode', 'default')
    .option('--model <model>', 'LLM model to use (required when the provider has no known default model)')
    .option('--provider <provider>', 'LLM provider (anthropic/openai/deepseek/qwen/glm/mimo/kimi/step/gemini/openai-compatible/ollama)')
    .option('--max-turns <number>', 'Maximum number of agent turns')
    .option('--max-budget <amount>', 'Maximum budget in USD')
    .option('--job-mode <mode>', 'Job intent: inspect|modify|validate (may only tighten inference)')
    .option('--job-contract <path>', 'Job contract suggestion (may only narrow the inferred job)')
    .option('--auto-extend-turns', 'Automatically extend turn budget when progress is detected')
    .option('-v, --verbose', 'Enable verbose output')
    .option('--print', 'Print response and exit (non-interactive)')
    .option('--bare', 'Minimal mode: skip hooks and heavy initialization')
    .option('--bypass-permissions', 'Bypass all permission checks (requires KC_ALLOW_BYPASS=1)')
    .option('--dangerously-skip-permissions', 'Non-interactive: auto-approve \'ask\' decisions instead of the default fail-safe deny (accepts risk)')
    .option('--profile', 'Show startup profile')
    .option('--json', 'Output events as NDJSON (for IDE integration)')
    .option('--json-pretty', 'Output events as formatted JSON (for debugging)')
    .option('--resume [sessionId]', 'Resume a saved session by id (defaults to the latest for this directory)')
    .option('--continue', 'Resume the latest saved session for this directory')
    .option('--acp', 'Run as ACP server (JSON-RPC over stdio)')
    .option('--im', 'Run in IM bridge mode (connect to configured IM platforms)')
    .option('--no-experiments', 'Force baseline surfaces (ignore experiment catalog)')
    .option(
      '--experiment <artifact=variant>',
      'Pin one experiment variant for this run (e.g. prompt-surface:failure-recovery=cand-001)'
    )
    .action(async (prompt: string | undefined, opts: Record<string, any>) => {
      if (opts.acp) {
        const { ACPServer } = await import('../acp/index.js');
        const server = new ACPServer();
        await server.start();
        return;
      }
      await delegates.onRunAgent(prompt, opts);
    });

  program
    .command('config')
    .description('Show current configuration')
    .action(async () => {
      await delegates.onShowConfig();
    });

  program
    .command('tools')
    .description('List available tools')
    .action(async () => {
      await delegates.onListTools();
    });

  // JT-20 / JR-13: static, offline readiness check. Never probes the network,
  // never pulls a model, and never sends a provider request. The root command's
  // global --cwd/--json flags apply here too.
  program
    .command('readiness')
    .description('Check job readiness from config + local environment (offline; no network/model pull)')
    .option('--no-strict', 'Report warnings instead of blocking a strict job')
    .option('--strict-dollar', 'Require a versioned price profile for measured USD cost')
    .action(async (opts: Record<string, any>, command: Command) => {
      const { formatJobReadinessReport, loadJobReadinessForCwd } = await import('./job-readiness.js');
      const rootOptions: Record<string, any> = command.parent?.opts?.() ?? {};
      const wantsJson = rootOptions.json === true;
      const cwd = rootOptions.cwd || process.cwd();
      try {
        const report = await loadJobReadinessForCwd(cwd, {
          ...(opts.strict === false ? { strict: false } : {}),
          ...(opts.strictDollar ? { strictDollar: true } : {}),
        });
        if (wantsJson) {
          console.log(JSON.stringify(report, null, 2));
        } else {
          console.log(formatJobReadinessReport(report));
        }
        // Fail closed so CI/scripts can gate on the check.
        process.exitCode = report.ready ? 0 : 1;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (wantsJson) {
          console.log(JSON.stringify({ ready: false, error: message }, null, 2));
        } else {
          console.error(`Job readiness: BLOCKED (configuration error)\n  ${message}`);
        }
        process.exitCode = 1;
      }
    });

  return program;
}
