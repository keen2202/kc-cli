import { createProgram, type CLIDelegates } from './cli-config.js';
import { initLogLevel, runAgent, type RunAgentOptions } from './init-sequence.js';
import { loadDotEnv } from './config.js';

export { VERSION } from './cli-config.js';
export { initLogLevel, runAgent, buildSystemPrompt } from './init-sequence.js';

export async function main(
  modeHandlers: Pick<RunAgentOptions, 'onInteractiveUI' | 'onRunREPL' | 'onExecutePrompt' | 'onRunJSONMode'> & {
    onShowConfig: () => Promise<void>;
    onListTools: () => Promise<void>;
  },
): Promise<void> {
  // Load .env before anything reads process.env (e.g. LOG_LEVEL below).
  loadDotEnv(process.cwd());
  initLogLevel();

  const delegates: CLIDelegates = {
    onRunAgent: (prompt, opts) => runAgent({ ...modeHandlers, prompt, opts }),
    onShowConfig: modeHandlers.onShowConfig,
    onListTools: modeHandlers.onListTools,
  };

  const program = createProgram(delegates);
  await program.parseAsync(process.argv);
}
