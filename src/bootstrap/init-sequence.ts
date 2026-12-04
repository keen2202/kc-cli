import chalk from 'chalk';

import { profileCheckpoint, getProfileReport } from './profiler.js';
import { QueryEngine } from '../query/QueryEngine.js';
import { formatBanner } from '../ui/index.js';
import { setLogLevel } from '../services/logger.js';
import { updateStatus } from '../ui/statusline.js';
import { runWithScopedState } from './state.js';
import { VERSION } from './cli-config.js';
import { ReplSessionService } from '../services/replSession.js';
import { reportJobRecovery } from './job-recovery-report.js';
import { getErrorMessage } from '../utils/errors.js';
import type { SessionSnapshot } from '../memory/protocol.js';
import type { ChatMessage } from '../core/conversation.js';

// Re-export for backward compatibility (moved to Bootstrap.ts)
export { buildSystemPrompt } from './Bootstrap.js';
import { Bootstrap, buildSystemPrompt } from './Bootstrap.js';

/** Apply LOG_LEVEL env var at startup. */
export function initLogLevel(): void {
  if (process.env.LOG_LEVEL) {
    const validLevels = ['debug', 'info', 'warn', 'error'] as const;
    const level = process.env.LOG_LEVEL.toLowerCase() as typeof validLevels[number];
    if (validLevels.includes(level)) {
      setLogLevel(level);
    }
  }
}

export interface RunAgentOptions {
  prompt: string | undefined;
  opts: Record<string, any>;
  /** Called to enter the interactive UI (Ink). */
  onInteractiveUI: (deps: {
    queryEngine: QueryEngine;
    provider: string;
    model: string;
    maxTurns: number;
    /** Set when kc --continue/--resume restored a session before dispatch. */
    resumedSession?: ResumedSession;
    /** JT-09: interrupted-job notices discovered during startup. */
    recoveryNotes?: string[];
  }) => void;
  /** Called to run the fallback REPL. */
  onRunREPL: (queryEngine: QueryEngine, resumedSessionId?: string) => Promise<void>;
  /** Called for single-prompt mode. */
  onExecutePrompt: (queryEngine: QueryEngine, prompt: string) => Promise<void>;
  /** Called for JSON output mode. */
  onRunJSONMode: (queryEngine: QueryEngine, prompt: string | undefined, pretty: boolean) => Promise<void>;
}

/** A session restored from disk before the UI/REPL took over. */
export interface ResumedSession {
  sessionId: string;
  messages: ChatMessage[];
  turnCount: number;
  totalTokensUsed?: number;
  toolsUsed?: string[];
  createdAt?: number;
}

export async function runAgent(options: RunAgentOptions): Promise<void> {
  const { prompt, opts } = options;

  // JTR-SPEC §5.9 / JR-09: stdout is the machine protocol. In JSON mode the
  // banner is a diagnostic and must not corrupt NDJSON consumers.
  if (opts.json || opts.jsonPretty) {
    console.error(formatBanner(VERSION));
  } else {
    console.log(formatBanner(VERSION));
  }
  profileCheckpoint('banner');

  // ── Phase 1-4: Delegate composition to Bootstrap ──
  const bootstrap = new Bootstrap({
    cwd: opts.cwd || process.cwd(),
    verbose: opts.verbose || false,
    printMode: opts.print || false,
    bareMode: opts.bare || false,
    permissionMode: opts.bypassPermissions ? 'bypassPermissions' : (opts.mode || 'default'),
    maxTurns: opts.maxTurns ? parseInt(opts.maxTurns) : null,
    maxBudgetUsd: opts.maxBudget ? parseFloat(opts.maxBudget) : null,
    model: opts.model,
    provider: opts.provider,
    autoExtendTurns: opts.autoExtendTurns,
    im: opts.im,
    dangerouslySkipPermissions: opts.dangerouslySkipPermissions || false,
    // JT-02: explicit job controls; Bootstrap validates/narrows them.
    jobMode: opts.jobMode,
    jobContractPath: opts.jobContract,
    // Commander inverts --no-experiments → opts.experiments === false when passed.
    noExperiments: opts.experiments === false,
    experimentPin: opts.experiment,
  });

  const result = await bootstrap.compose();

  // Wrap post-compose execution in scoped state so getState() works for all
  // downstream code paths (REPL, interactive UI, single-prompt, JSON mode).
  return runWithScopedState(result.state, async () => {
  const { queryEngine, provider, model, apiKey, apiBaseUrl, config, layers, tools, imBridge, state } = result;
  const maxTurns = state.maxTurns || 80;

  // ── Verbose display (config sources) ──
  if (opts.verbose) {
    console.log(chalk.gray(`\nConfig loaded from ${layers.length} sources:`));
    for (const layer of layers) {
      console.log(chalk.gray(`  - ${layer.source}`));
    }
  }

  // ── Verbose display (tools / provider) ──
  if (opts.verbose) {
    console.log(chalk.gray(`\nLoaded ${tools.length} tools:`));
    for (const tool of tools) {
      // isReadOnly is an input-dependent predicate function, not a boolean.
      // Probe it with empty input and fall back to false if it throws.
      let isReadOnly = false;
      try {
        isReadOnly = tool.isReadOnly?.({} as any) === true;
      } catch {
        isReadOnly = false;
      }
      const readOnly = isReadOnly ? '(read-only)' : '';
      console.log(chalk.gray(`  - ${tool.name} ${readOnly}`));
    }
    console.log(chalk.gray(`\nLLM Provider: ${provider}`));
    console.log(chalk.gray(`Model: ${model}`));
    console.log(chalk.gray(`API Key: ${apiKey ? '✓ Set' : '✗ Not set'}`));
  }

  // ── Update status bar ──
  updateStatus({
    provider,
    model,
    maxTurns,
    sessionStartTime: Date.now(),
  });

  // ── JT-09: report interrupted jobs (crash recovery is never silent) ──
  // A completed/legacy job produces no output. JSON mode writes the report to
  // stderr so stdout stays a clean event protocol.
  const jsonMode = Boolean(opts.json || opts.jsonPretty);
  const recoveryReports = await reportJobRecovery({
    workspaceRoot: state.cwd,
    jsonMode,
    ...(process.env.KC_JOB_LEDGER_DIR ? { ledgerRoot: process.env.KC_JOB_LEDGER_DIR } : {}),
  });
  // The interactive UI gets the same findings as transcript notices (its own
  // screen is cleared after the banner, so stdout alone is not enough).
  const recoveryNotes = recoveryReports.map(
    (report) => `Recovery: job ${report.jobId} — ${report.status} (${report.notes.join('; ')})`,
  );

  // ── Register IM bridge shutdown handlers ──
  if (imBridge) {
    const shutdownIM = async () => {
      await imBridge.shutdownAll();
    };
    process.on('SIGINT', shutdownIM);
    process.on('SIGTERM', shutdownIM);
  }

  // ── Session resume (kc --continue / kc --resume [id]) ──
  // Resolve the target snapshot before dispatch. The REPL restores through its
  // own ReplSessionService (counter re-sync); the UI and non-interactive paths
  // restore at the engine level here.
  let resumeTarget: SessionSnapshot | null = null;
  if (opts.resume || opts.continue) {
    try {
      const replSession = new ReplSessionService();
      const requestedId = typeof opts.resume === 'string' ? opts.resume : undefined;
      if (requestedId) {
        const sessions = await replSession.list(100);
        resumeTarget = sessions.find((s) => s.sessionId === requestedId) ?? null;
        if (!resumeTarget) {
          console.log(chalk.yellow(`No saved session found with id: ${requestedId} — starting fresh.`));
        }
      } else {
        resumeTarget = await replSession.latestForCwd();
        if (!resumeTarget) {
          console.log(chalk.yellow('No saved session found for this directory — starting fresh.'));
        }
      }
    } catch (error) {
      console.log(chalk.yellow(`Session resume failed (${getErrorMessage(error)}) — starting fresh.`));
    }
  }

  // JT-09: a session snapshot restores the conversation, never file effects.
  // Say so explicitly instead of implying full recovery.
  if (resumeTarget) {
    const note =
      'Restored conversation only — file side effects are not recovered (legacy session semantics).';
    if (opts.json || opts.jsonPretty) process.stderr.write(`${note}\n`);
    else console.log(chalk.gray(note));
  }

  // ── Phase 5: Dispatch to REPL / single prompt / JSON mode ──
  if (opts.json || opts.jsonPretty) {
    if (resumeTarget) queryEngine.restoreSession(resumeTarget);
    await options.onRunJSONMode(queryEngine, prompt, opts.jsonPretty);
  } else if (prompt) {
    if (resumeTarget) queryEngine.restoreSession(resumeTarget);
    await options.onExecutePrompt(queryEngine, prompt);
  } else if (!opts.bare && process.stdout.isTTY && process.stdin.isTTY) {
    let resumedSession: ResumedSession | undefined;
    if (resumeTarget) {
      const restoredTurnCount = queryEngine.restoreSession(resumeTarget);
      resumedSession = {
        sessionId: resumeTarget.sessionId,
        messages: resumeTarget.messages,
        turnCount: restoredTurnCount,
        totalTokensUsed: resumeTarget.state.totalTokensUsed,
        toolsUsed: resumeTarget.metadata?.toolsUsed,
        createdAt: resumeTarget.metadata?.createdAt,
      };
    }
    options.onInteractiveUI({
      queryEngine,
      provider,
      model,
      maxTurns,
      resumedSession,
      ...(recoveryNotes.length > 0 ? { recoveryNotes } : {}),
    });
  } else {
    await options.onRunREPL(queryEngine, resumeTarget?.sessionId);
  }

  if (opts.profile) {
    console.log('\n' + getProfileReport());
  }
  }); // runWithScopedState(result.state, ...)
}
