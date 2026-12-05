import { planningCompletionMessage } from '../api/prompts/task-prompts.js';
import { buildSourcePathRegex } from '../constants.js';
import type { AssistantMessage, PlanningFinding } from '../core/conversation.js';
import type { JobIntent } from '../core/job.js';
import type { PlanningPhaseConfig, QueryEngineEvent } from './protocol.js';
import type { ConversationState } from './QueryEngineState.js';

const PLANNING_SYSTEM_PROMPT = `## PLANNING PHASE

You are in a strategic planning phase. DO NOT edit any files. Your tools for writing/editing code are currently locked.

Your job in this phase:
1. **Run the failing tests** — use bash to execute the test suite. Capture exact error messages and stack traces.
2. **Search for relevant code** — use grep/glob to locate code referenced in the error messages. Be specific, not broad.
3. **Read targeted code sections** — read only the functions/classes referenced in errors, not entire files.
4. **Form a hypothesis** — identify the root cause and what changes are needed to fix it.
5. **Signal completion** — when you have a concrete plan, describe it clearly. The system will detect completion and unlock editing tools.

Time is limited — this phase has a strict turn budget. Be efficient.`;

const PLANNING_COMPLETE_PATTERNS = [
  /\bplan complete\b/i,
  /\bhere is my plan\b/i,
  /\bmy hypothesis is\b/i,
  /\bi will (fix|change|modify|update|add|remove)\b/i,
  /\bready to implement\b/i,
  /\bproceed(?:ing)? (?:to|with) (?:implementation|editing|the fix)\b/i,
];

// JTR-SPEC JR-01 / planning-phase guard: match the tool names the runtime
// actually registers (`FileWrite`/`FileEdit`/`Git`), not only the historical
// lowercase aliases. With only `write`/`edit` here, `evaluateComplete()` never
// saw an attempted edit and `isToolAllowed()` never blocked the real tools.
const BLOCKED_TOOLS = new Set([
  'write',
  'edit',
  'git_commit',
  'FileWrite',
  'FileEdit',
  'NotebookEdit',
  'Git',
]);

export class PlanningPhaseHandler {
  private config: PlanningPhaseConfig;
  private turnCount = 0;
  private findings: PlanningFinding[] = [];

  constructor(config?: Partial<PlanningPhaseConfig>) {
    this.config = {
      enabled: config?.enabled ?? true,
      maxTurns: config?.maxTurns ?? 3,
      exemptFromBudget: config?.exemptFromBudget ?? true,
    };
  }

  get isEnabled(): boolean {
    return this.config.enabled;
  }

  get isExemptFromBudget(): boolean {
    return this.config.exemptFromBudget;
  }

  get currentTurn(): number {
    return this.turnCount;
  }

  get maxTurns(): number {
    return this.config.maxTurns;
  }

  /** Get the planning-phase guard system prompt. */
  getSystemPrompt(): string {
    return PLANNING_SYSTEM_PROMPT;
  }

  /** Check if a tool is allowed during planning phase. */
  isToolAllowed(toolName: string): boolean {
    if (BLOCKED_TOOLS.has(toolName)) return false;
    return true;
  }

  /** Get the denial message when a blocked tool is invoked. */
  getBlockedToolMessage(toolName: string): string {
    return `Tool "${toolName}" is locked during the planning phase. Complete your plan first by understanding the problem, locating relevant code, and forming a hypothesis. Use grep/glob/read/bash instead.`;
  }

  /** Record a planning turn. Returns true if planning should continue. */
  recordTurn(): boolean {
    this.turnCount++;
    return this.turnCount < this.config.maxTurns;
  }

  /** Evaluate if the agent has signaled planning is complete. */
  evaluateComplete(lastMessage: AssistantMessage): boolean {
    const content = lastMessage.content || '';
    // Also check tool call intent — if agent tried to use edit/write, they're ready
    const triedEdit = lastMessage.toolCalls?.some(
      tc => BLOCKED_TOOLS.has(tc.toolName)
    );
    if (triedEdit) return true;

    for (const pattern of PLANNING_COMPLETE_PATTERNS) {
      if (pattern.test(content)) return true;
    }
    return false;
  }

  /** Extract structured findings from the planning phase messages. */
  extractFindings(planningMessages: AssistantMessage[]): PlanningFinding[] {
    for (const msg of planningMessages) {
      const content = msg.content || '';
      const hypothesisMatch = content.match(
        /(?:hypothesis|plan|root cause|the (?:bug|issue|problem) is)[:\s]+(.+?)(?:\n|$)/i
      );
      const fileMatches = content.match(buildSourcePathRegex());
      const errorMatch = content.match(
        /(?:Error|AssertionError|FAILED)[:\s]+(.+?)(?:\n|$)/i
      );

      if (hypothesisMatch || (fileMatches && fileMatches.length > 0)) {
        this.findings.push({
          hypothesis: hypothesisMatch?.[1]?.trim() || content.slice(0, 200),
          relevantFiles: [...new Set(fileMatches || [])],
          testErrorSummary: errorMatch?.[1]?.trim(),
          confidence: hypothesisMatch ? 'medium' : 'low',
        });
      }
    }

    return this.findings;
  }

  /** Get all accumulated findings. */
  getFindings(): PlanningFinding[] {
    return this.findings;
  }

  /** Reset for a new session. */
  reset(): void {
    this.turnCount = 0;
    this.findings = [];
  }
}

/** Returns the turns charged on completion, or undefined to keep planning. */
export async function* runPlanningTurn(
  planning: PlanningPhaseHandler,
  conversation: ConversationState,
  stream: () => AsyncGenerator<QueryEngineEvent>,
  getJobIntent: () => JobIntent | undefined,
): AsyncGenerator<QueryEngineEvent, number | undefined> {
  if (planning.currentTurn === 0) {
    conversation.addMessage({
      id: `planning_system_${Date.now()}`,
      role: 'system',
      content: planning.getSystemPrompt(),
      timestamp: Date.now(),
    });
    yield { type: 'agent:planning_started', timestamp: Date.now() };
  }

  yield* stream();

  const lastMessage = conversation.getLastMessage();
  const completed = lastMessage?.role === 'assistant' && planning.evaluateComplete(lastMessage);
  const hasMoreBudget = planning.recordTurn();
  yield { type: 'agent:planning_turn', turn: planning.currentTurn, timestamp: Date.now() };
  if (!completed && hasMoreBudget) return undefined;

  const planningMessages: AssistantMessage[] = [];
  const messages = conversation.getMessages();
  for (let i = messages.length - 1; i >= 0 && planningMessages.length < planning.currentTurn; i--) {
    const message = messages[i];
    if (message.role === 'assistant') planningMessages.unshift(message);
  }
  const findings = planning.extractFindings(planningMessages);
  yield { type: 'agent:planning_complete', findings, timestamp: Date.now() };

  if (findings.length > 0) {
    const summary = findings.map(f =>
      `- Hypothesis: ${f.hypothesis}\n  Files: ${f.relevantFiles.join(', ')}\n  Confidence: ${f.confidence}`
    ).join('\n\n');
    conversation.addMessage({
      id: `planning_findings_${Date.now()}`,
      role: 'system',
      content: `${planningCompletionMessage(getJobIntent() ?? 'inspect')}\n\nKey findings:\n\n${summary}`,
      timestamp: Date.now(),
    });
  }

  return completed && !planning.isExemptFromBudget ? planning.currentTurn : 0;
}

/**
 * Defense-in-depth gate for the tool executor.
 *
 * JTR-SPEC JR-01: write tools are locked ONLY while the engine is actually in
 * the planning phase. Previously the block check ignored the state machine, so
 * enabling planning (the default) locked `FileWrite`/`FileEdit` for the whole
 * session once the real tool names were covered — the main phase could never
 * apply a patch.
 */
export function planningToolBlockMessage(
  isPlanning: boolean,
  handler: PlanningPhaseHandler,
  toolName: string,
): string | null {
  if (!isPlanning || !handler.isEnabled) return null;
  if (handler.isToolAllowed(toolName)) return null;
  return handler.getBlockedToolMessage(toolName);
}
