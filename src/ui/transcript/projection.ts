import type { JobOutcome } from '../../core/job.js';
import type { NormalizedUIEvent } from '../event-normalizer.js';
import { formatUserFacingError } from '../../utils/errors.js';
import { classifyThinkingSteps, createSidebarData, summarizeToolInput } from '../view-protocol.js';
import type { ChatMessage, SidebarTool, StreamingState, ThinkingChain, ToolCallData } from '../view-protocol.js';

/**
 * JT-06: one-line transcript notice for a terminal job result.
 *
 * The loop ending is not a success claim, so the UI must render the versioned
 * outcome (including unverified/unresolved/blocked) instead of silence.
 */
function formatJobOutcomeNotice(outcome: JobOutcome): string {
  const parts = [`Job ${outcome.status} (${outcome.stopReason})`];
  if (outcome.modifiedFiles.length > 0) {
    parts.push(`${outcome.modifiedFiles.length} file(s) changed`);
  }
  if (outcome.verification.length > 0) {
    parts.push(`${outcome.verification.length} verification record(s)`);
    const sandboxed = outcome.verification.filter((record) => record.sandboxed).length;
    parts.push(
      sandboxed === outcome.verification.length
        ? 'all sandboxed'
        : `${sandboxed}/${outcome.verification.length} sandboxed`,
    );
  }
  if (!outcome.evidenceComplete) parts.push('evidence incomplete');
  if (outcome.reservedCostUsd > 0) {
    parts.push(`$${outcome.reservedCostUsd.toFixed(4)} reserved`);
  }
  return parts.join(' · ');
}

/** Owns the transcript between paints. Only flush() copies dirty collections for React. */
export class TranscriptProjection {
  state: StreamingState = {
    messages: [], liveChain: null, frozenChains: new Map(), sidebarData: createSidebarData(),
    isStreaming: false, activity: 'idle', errors: [], totalTokensUsed: 0,
  };
  private messages: ChatMessage[] = [];
  private tools: SidebarTool[] = [];
  private assistantId: string | null = null;
  private thinking: ThinkingChain | null = null;
  private pendingThinking: string[] = [];
  private messagesDirty = false;
  private toolsDirty = false;
  private readonly seenJobs = new Set<string>();
  private readonly seenLeases = new Set<string>();

  replaceMessages(value: ChatMessage[] | ((previous: ChatMessage[]) => ChatMessage[])): void {
    const next = typeof value === 'function' ? value(this.messages) : value;
    this.messages = [...next];
    this.state = { ...this.state, messages: next };
    this.messagesDirty = false;
  }

  addMessage(message: ChatMessage): void {
    if (message.role === 'assistant') {
      this.assistantId = message.id;
      this.setActivity(this.state.activity, true);
    }
    this.replaceMessages([...this.messages, message]);
  }

  private setActivity(activity: StreamingState['activity'], isStreaming = this.state.isStreaming): void {
    if (this.state.activity !== activity || this.state.isStreaming !== isStreaming) {
      this.state = { ...this.state, activity, isStreaming };
    }
  }

  private updateAssistant(update: (message: ChatMessage) => ChatMessage): void {
    // The active bubble is normally the last message, even in long conversations.
    for (let i = this.messages.length - 1; i >= 0; i--) {
      if (this.messages[i].id === this.assistantId) {
        this.messages[i] = update(this.messages[i]);
        this.messagesDirty = true;
        return;
      }
    }
  }

  private appendText(text: string): void {
    if (this.assistantId === null) {
      this.assistantId = `assistant_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      this.messages.push({ id: this.assistantId, role: 'assistant', content: '', timestamp: Date.now() });
      this.setActivity('streaming', true);
    }
    this.setActivity('streaming');
    this.updateAssistant((message) => ({ ...message, content: (message.content || '') + text }));
  }

  private mergeThinking(): void {
    if (!this.pendingThinking.length) return;
    const chain = this.thinking ?? { folded: true, rawContent: '', startTime: Date.now() };
    const rawContent = chain.rawContent + this.pendingThinking.join('');
    this.pendingThinking = [];
    this.thinking = { ...chain, rawContent, steps: classifyThinkingSteps(rawContent) };
  }

  flush(): void {
    if (this.pendingThinking.length) {
      this.mergeThinking();
      const liveChain = this.assistantId && this.thinking ? { id: this.assistantId, chain: this.thinking } : null;
      this.state = { ...this.state, liveChain };
    }
    if (this.messagesDirty) {
      this.state = { ...this.state, messages: [...this.messages] };
      this.messagesDirty = false;
    }
    if (this.toolsDirty) {
      this.state = { ...this.state, sidebarData: { ...this.state.sidebarData, tools: [...this.tools] } };
      this.toolsDirty = false;
    }
  }

  private finishTurn(failed: boolean): void {
    if (!failed) this.mergeThinking();
    if (this.thinking && this.assistantId) {
      const frozenChains = new Map(this.state.frozenChains);
      frozenChains.set(this.assistantId, failed ? this.thinking : { ...this.thinking, endTime: Date.now() });
      this.state = { ...this.state, frozenChains };
    }
    this.assistantId = null;
    this.thinking = null;
    this.pendingThinking = [];
    this.state = { ...this.state, liveChain: null, isStreaming: false, activity: failed ? 'error' : 'idle' };
  }

  private startTool(call: { id?: string; toolName: string; input: Record<string, unknown> }): void {
    const detail = summarizeToolInput(call.input);
    const startTime = Date.now();
    const tool: ToolCallData = {
      id: call.id, toolName: call.toolName, rawInput: call.input, input: detail, startTime, status: 'running',
    };
    this.updateAssistant((message) => ({ ...message, toolCalls: [...(message.toolCalls ?? []), tool] }));
    this.tools.push({ id: tool.id, name: tool.toolName, status: 'running', detail, startTime });
    this.toolsDirty = true;
    this.setActivity('executing');
  }

  private finishTool(
    call: { id?: string; toolName?: string } | undefined, status: 'completed' | 'failed', output?: string,
  ): void {
    const matches = (id: string | undefined, name: string) =>
      call?.id !== undefined ? id === call.id : call?.toolName === undefined || name === call.toolName;
    const endTime = Date.now();
    this.updateAssistant((message) => {
      const toolCalls = [...(message.toolCalls ?? [])];
      for (let i = toolCalls.length - 1; i >= 0; i--) {
        const tool = toolCalls[i];
        if (tool.status === 'running' && matches(tool.id, tool.toolName)) {
          toolCalls[i] = { ...tool, status, endTime, ...(output !== undefined && { output }) };
          break;
        }
      }
      return { ...message, toolCalls };
    });
    for (let i = this.tools.length - 1; i >= 0; i--) {
      const tool = this.tools[i];
      if (tool.status === 'running' && matches(tool.id, tool.name)) {
        const duration = tool.startTime === undefined ? undefined : `${((endTime - tool.startTime) / 1000).toFixed(1)}s`;
        this.tools[i] = { ...tool, status, duration };
        this.toolsDirty = true;
        break;
      }
    }
    this.setActivity('streaming');
  }

  private notice(id: string, content: string): void {
    this.messages.push({ id, role: 'system', content, timestamp: Date.now() });
    this.messagesDirty = true;
  }

  apply(event: NormalizedUIEvent): 'frame' | 'immediate' | 'none' {
    const { type, raw } = event;
    switch (type) {
      case 'text_delta':
        this.appendText(raw.text);
        return 'frame';
      case 'thinking_delta':
        this.pendingThinking.push(raw.thinking);
        return 'frame';
      case 'tool_started':
      case 'tool_use_start':
        this.startTool(raw.toolCall);
        return 'frame';
      case 'tool_completed':
      case 'tool_use_end': {
        const result = raw.result;
        const output = typeof result?.output === 'string' ? result.output : JSON.stringify(result?.output);
        this.finishTool(raw.toolCall, result?.isError ? 'failed' : 'completed', output);
        const lease = result?.metadata?.workspace_lease;
        const worktree = result?.metadata?.workspace_worktree;
        if (typeof lease === 'string' && lease && typeof worktree === 'string' && worktree && !this.seenLeases.has(lease)) {
          this.seenLeases.add(lease);
          this.notice(`workspace_lease_${lease}`, `Sub-agent workspace: isolated worktree ${worktree} (lease ${lease}). ` +
            'The parent workspace is unchanged; review the diff before merging.');
          return 'immediate';
        }
        return 'frame';
      }
      case 'tool_failed':
        this.finishTool(raw.toolCall, 'failed', formatUserFacingError(raw.error));
        return 'frame';
      case 'tool_permission_denied': {
        const reason = raw.reason?.trim() ? raw.reason : 'Permission denied';
        this.finishTool(raw.toolCall, 'failed', `[tool_permission_denied] ${reason} — Suggestion: adjust permission mode (/mode) or approve the request when prompted.`);
        return 'frame';
      }
      case 'job_outcome': {
        const outcome = raw.outcome;
        if (!outcome || typeof outcome.jobId !== 'string' || typeof outcome.status !== 'string' || this.seenJobs.has(outcome.jobId)) return 'none';
        this.seenJobs.add(outcome.jobId);
        this.notice(`job_outcome_${outcome.jobId}`, formatJobOutcomeNotice(outcome));
        if (outcome.status !== 'succeeded') this.setActivity('error');
        return 'immediate';
      }
      case 'turn_complete':
        if (typeof raw.usage?.totalTokens === 'number') {
          this.state = { ...this.state, totalTokensUsed: this.state.totalTokensUsed + raw.usage.totalTokens };
        }
        this.finishTurn(false);
        return 'immediate';
      case 'error': {
        const error = raw.error === undefined ? 'Unknown error' : formatUserFacingError(raw.error);
        this.state = { ...this.state, errors: [...this.state.errors, error] };
        this.finishTurn(true);
        return 'immediate';
      }
      default:
        return 'none';
    }
  }
}
