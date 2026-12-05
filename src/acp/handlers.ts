// ACP Request Handlers - extracted from server.ts for separation of concerns

import type { ACPRequest, ACPResponse, ACPNotification, ACPSessionInfo } from './types.js';
import { QueryEngine } from '../query/QueryEngine.js';
import { toolRegistry, registerBuiltInTools } from '../tools.js';
import { initializeState, getState } from '../bootstrap/state.js';
import type { GlobalState } from '../bootstrap/state.js';
import { loadConfig } from '../bootstrap/config.js';
import { VERSION } from '../utils/version.js';
import type { AgentEvent } from '../state/types.js';
import type { StreamEvent } from '../core/events.js';
import type { LLMProvider } from '../api/capabilities.js';
import { getErrorMessage } from '../utils/errors.js';
import { v4 as uuidv4 } from 'uuid';

export interface ACPHandlerState {
  /** Per-connection state, created during handleInitialize */
  connectionState?: GlobalState;
  sessions: Map<string, { engine: QueryEngine; info: ACPSessionInfo }>;
  sendResult: (id: number | string, result: unknown) => void;
  sendError: (id: number | string | null, code: number, message: string) => void;
  sendNotification: (method: string, params?: Record<string, unknown>) => void;
}

export async function handleInitialize(request: ACPRequest, state: ACPHandlerState): Promise<void> {
  const cwd = (request.params?.cwd as string) || process.cwd();
  const model = (request.params?.model as string) || 'deepseek-v4-pro';
  const provider = (request.params?.provider as string) || 'deepseek';

  // Create per-connection scoped state
  const connectionState: GlobalState = {
    cwd,
    projectRoot: null,
    sessionId: `acp_${Date.now()}_${Math.random().toString(36).slice(2, 9)}`,
    permissionMode: 'default',
    verbose: false,
    printMode: false,
    bareMode: false,
    maxTurns: null,
    maxBudgetUsd: null,
    config: null,
  };

  // Store the connection state in the handler state for downstream use
  state.connectionState = connectionState;

  // Also set global state for backward-compatible downstream code
  initializeState({ cwd, verbose: false, printMode: false, bareMode: false, permissionMode: 'default' });
  await registerBuiltInTools();

  state.sendResult(request.id, {
    protocolVersion: '1.0',
    serverInfo: { name: 'kc-cli', version: VERSION },
    capabilities: { tools: true, streaming: true },
  });
}

export async function handleAgentRun(request: ACPRequest, state: ACPHandlerState): Promise<void> {
  const prompt = request.params?.prompt as string;
  const sessionId = (request.params?.sessionId as string) || uuidv4();

  if (!prompt) {
    state.sendError(request.id, -32602, 'Missing required parameter: prompt');
    return;
  }

  // Use connection-scoped state when available,
  // @global-state Older ACP callers omit a connection scope and use the active CLI session.
  const currentState = state.connectionState ?? getState();

  const { config } = await loadConfig(currentState.cwd);
  const tools = toolRegistry.getAllTools();
  const systemPrompt = 'You are KC-CLI, an intelligent CLI agent.';

  const engine = new QueryEngine({
    model: config.model,
    provider: config.provider as LLMProvider,
    apiKey: config.apiKey,
    apiBaseUrl: config.apiBaseUrl,
    maxTurns: config.maxTurns || 80,
    maxBudgetUsd: null,
    systemPrompt,
    // T1 (H1): headless ACP entry inherits the fail-safe 'ask' policy (default 'deny').
    noninteractiveAskPolicy: config.noninteractiveAskPolicy,
    // Flow the configured memory section (incl. llmExtraction toggle) into
    // the engine's memory integration, consistent with the CLI bootstrap.
    memory: { config: config.memory },
  }, tools);

  const sessionInfo: ACPSessionInfo = {
    sessionId,
    model: config.model,
    provider: config.provider,
    status: 'running',
    createdAt: Date.now(),
  };

  state.sessions.set(sessionId, { engine, info: sessionInfo });

  state.sendResult(request.id, { sessionId, status: 'started' });

  // Run in background
  runAgent(sessionId, engine, prompt, state).catch(err => {
    console.error('[ACP] Failed to run agent', err);
    state.sendNotification('agent/error', { sessionId, error: getErrorMessage(err) });
  });
}

async function runAgent(
  sessionId: string,
  engine: QueryEngine,
  prompt: string,
  state: ACPHandlerState
): Promise<void> {
  const session = state.sessions.get(sessionId);
  if (!session) return;

  try {
    for await (const event of engine.submitMessage(prompt)) {
      if (event.type === 'agent:job_outcome') session.info.outcome = event.outcome;
      if (event.type === 'agent:complete' && !session.info.outcome && event.outcome) {
        session.info.outcome = event.outcome;
      }
      state.sendNotification('agent/event', {
        sessionId,
        event: serializeEvent(event),
      });
    }
    session.info.outcome ??= null;
    session.info.status = session.info.outcome ? 'completed' : 'error';
    state.sendNotification('agent/done', { sessionId, outcome: session.info.outcome });
  } catch (error) {
    session.info.status = 'error';
    state.sendNotification('agent/error', {
      sessionId,
      error: getErrorMessage(error),
    });
  }
}

export function handleAgentCancel(request: ACPRequest, state: ACPHandlerState): void {
  const sessionId = request.params?.sessionId as string;
  const session = state.sessions.get(sessionId);

  if (!session) {
    state.sendError(request.id, -32602, `Session not found: ${sessionId}`);
    return;
  }

  session.engine.abort('User cancelled');
  session.info.status = 'completed';
  state.sendResult(request.id, { sessionId, status: 'cancelled' });
}

export function handleSessionList(request: ACPRequest, state: ACPHandlerState): void {
  const sessions = Array.from(state.sessions.values()).map(s => s.info);
  state.sendResult(request.id, { sessions });
}

function serializeEvent(event: AgentEvent | StreamEvent): Record<string, unknown> {
  const eventType = 'type' in event ? event.type : '';
  if (eventType.startsWith('agent:')) {
    const ae = event as AgentEvent;
    switch (ae.type) {
      case 'agent:text_delta':
        return { type: 'text', text: ae.text };
      case 'agent:tool_started':
        return { type: 'tool_start', tool: ae.toolCall?.toolName };
      case 'agent:tool_completed':
        return { type: 'tool_end', tool: ae.toolCall?.toolName, success: true };
      case 'agent:tool_failed':
        return { type: 'tool_end', tool: ae.toolCall?.toolName, success: false, error: ae.error?.message };
      case 'agent:error':
        return { type: 'error', message: ae.error?.message };
      case 'agent:complete':
        return { type: 'complete', ...(ae.outcome && { outcome: ae.outcome }) };
      case 'agent:job_outcome':
        return { type: ae.type, outcome: ae.outcome };
      default:
        return { type: ae.type };
    }
  }
  return { type: eventType };
}
