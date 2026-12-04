// Subprocess worker — runs inside child_process.fork()
// Hosts a QueryEngine loop for a single sub-agent.
// Communicates with the parent via IPC (process.send / process.on('message')).

import type { AgentEvent } from '../../state/types.js';
import type { StreamEvent } from '../../core/events.js';
import type { JobOutcome } from '../../core/job.js';
import type { SubAgentResult, SubAgentSpawnConfig } from '../protocol.js';

interface ParentMessage {
  type: 'init' | 'shutdown' | 'message';
  config?: SubAgentSpawnConfig;
  permissionMode?: string;
  cwd?: string;
  message?: unknown;
  force?: boolean;
}

let aborted = false;
let queryEngine: { submitMessage(m: string): AsyncGenerator<StreamEvent | AgentEvent>; abort(r?: string): void } | null = null;

async function handleParentMessage(msg: ParentMessage): Promise<void> {
  if (!msg || typeof msg.type !== 'string') return;

  switch (msg.type) {
    case 'init': {
      if (!msg.config) {
        process.send!({ type: 'error', error: { message: 'Missing config in init message' } });
        return;
      }
      try {
        await runAgentLoop(msg.config, msg.cwd || process.cwd());
      } catch (err) {
        process.send!({
          type: 'error',
          error: {
            message: err instanceof Error ? err.message : String(err),
            stack: err instanceof Error ? err.stack : undefined,
          },
        });
      }
      break;
    }

    case 'message': {
      // Inter-agent message — could be forwarded as user input
      if (msg.message && queryEngine && !aborted) {
        try {
          const m = msg.message as { type: string; payload: Record<string, unknown> };
          if (m.type === 'user_message' && m.payload?.text) {
            const iter = queryEngine.submitMessage(m.payload.text as string);
            for await (const event of iter) {
              process.send!({ type: 'event', event });
            }
          }
        } catch (err) {
          process.send!({
            type: 'error',
            error: { message: String(err) },
          });
        }
      }
      break;
    }

    case 'shutdown': {
      aborted = true;
      if (queryEngine) {
        queryEngine.abort(msg.force ? 'Force shutdown' : 'Graceful shutdown');
      }
      setTimeout(() => process.exit(0), 1000);
      break;
    }
  }
}

if (typeof process.send === 'function') {
  // Signal readiness immediately at module load — the parent sends 'init' upon
  // receiving it. Only a forked worker has an IPC channel; importing this module
  // for unit tests must not announce anything.
  process.send({ type: 'ready' });
  // Keep the async return value: the in-process protocol tests await the
  // listener directly to observe init processing.
  process.on('message', handleParentMessage);
}

/** Build the child engine config from the parent's init payload (unit-tested). */
export function buildChildEngineConfig(config: SubAgentSpawnConfig) {
  return {
    model: config.model || 'claude-sonnet-4-20250514',
    provider: config.provider || 'anthropic',
    apiKey: process.env.KC_API_KEY,
    apiBaseUrl: process.env.KC_API_BASE_URL,
    maxTurns: config.maxTurns || 15,
    maxBudgetUsd: config.maxBudgetUsd ?? null,
    systemPrompt: config.systemPrompt,
    // JT-10: inherit the parent's sandbox enforcement instead of falling back
    // to an engine default the child cannot evaluate.
    ...(config.sandboxFailIfNoSandbox !== undefined
      ? { sandboxFailIfNoSandbox: config.sandboxFailIfNoSandbox }
      : {}),
  };
}

async function runAgentLoop(config: SubAgentSpawnConfig, cwd: string): Promise<void> {

  // Dynamically import QueryEngine (isolated in this process)
  const { QueryEngine } = await import('../../query/QueryEngine.js');

  const qe = new QueryEngine(
    buildChildEngineConfig(config),
    [] // Tools are managed by the parent; child runs prompts only
  );

  queryEngine = qe;

  const startedAt = Date.now();
  let toolUseCount = 0;
  let totalTokensUsed = 0;
  let lastOutput = '';
  /** JT-06: the child job outcome is the authority over "loop ended". */
  let childJobOutcome: JobOutcome | undefined;
  /** JT-10: provider-reported usage, summed across turns. */
  const providerUsage = { inputTokens: 0, outputTokens: 0, totalTokens: 0 };

  try {
    const generator = qe.submitMessage(config.prompt);

    for await (const rawEvent of generator) {
      if (aborted) break;

      const event = rawEvent as AgentEvent;
      process.send!({ type: 'event', event });

      if (event.type === 'agent:tool_completed') {
        toolUseCount++;
        totalTokensUsed += Number(event.result?.metadata?.tokensUsed) || 0;
      } else if (event.type === 'agent:turn_complete') {
        if (event.message?.content) {
          lastOutput = event.message.content;
        }
        const usage = (event as { usage?: { inputTokens?: number; outputTokens?: number; totalTokens?: number } }).usage;
        if (usage) {
          providerUsage.inputTokens += Number(usage.inputTokens) || 0;
          providerUsage.outputTokens += Number(usage.outputTokens) || 0;
          providerUsage.totalTokens +=
            Number(usage.totalTokens) ||
            (Number(usage.inputTokens) || 0) + (Number(usage.outputTokens) || 0);
        }
      } else if (event.type === 'agent:job_outcome') {
        childJobOutcome = (event as { outcome?: JobOutcome }).outcome;
      }
    }

    const meta: NonNullable<SubAgentResult['meta']> = {};
    if (childJobOutcome) meta.jobOutcome = childJobOutcome;
    if (providerUsage.totalTokens > 0) meta.usage = { ...providerUsage };

    const result: SubAgentResult = {
      agentId: process.env.KC_AGENT_ID || 'unknown',
      name: config.name,
      success: childJobOutcome ? childJobOutcome.status === 'succeeded' : !aborted,
      output: lastOutput || 'No output generated',
      toolUseCount,
      // Provider usage is authoritative when present; tool-metadata tokens are
      // the fallback for providers that do not report usage.
      totalTokensUsed: providerUsage.totalTokens > 0 ? providerUsage.totalTokens : totalTokensUsed,
      duration: Date.now() - startedAt,
      ...(Object.keys(meta).length > 0 ? { meta } : {}),
    };

    process.send!({ type: 'result', result });
  } catch (err) {
    process.send!({
      type: 'error',
      error: {
        message: err instanceof Error ? err.message : String(err),
        stack: err instanceof Error ? err.stack : undefined,
      },
    });
  }
}

// Handle uncaught errors
process.on('uncaughtException', (err) => {
  process.send!({
    type: 'error',
    error: { message: `Uncaught: ${err.message}`, stack: err.stack },
  });
  setTimeout(() => process.exit(1), 500);
});

process.on('unhandledRejection', (reason) => {
  process.send!({
    type: 'error',
    error: { message: `Unhandled rejection: ${String(reason)}` },
  });
});
