import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AssistantMessage, ToolCall } from '../../src/core/conversation.js';
import type { JobOutcome, VerificationEvidence } from '../../src/core/job.js';
import type { UIEvent } from '../../src/ui/event-bus.js';
import { normalizeUIEvent } from '../../src/ui/event-normalizer.js';
import { TranscriptProjection } from '../../src/ui/transcript/projection.js';

const assistant = {
  id: 'assistant-1', role: 'assistant', content: null, timestamp: 100,
} satisfies AssistantMessage;
const call: ToolCall = { id: 'first', toolName: 'FileRead', input: { file_path: 'a.ts' }, status: 'running' };
const turnComplete = {
  type: 'agent:turn_complete', message: assistant, timestamp: 100,
  usage: { inputTokens: 2, outputTokens: 3, totalTokens: 5 },
} satisfies UIEvent;

function apply(projection: TranscriptProjection, event: UIEvent) {
  return projection.apply(normalizeUIEvent(event));
}

describe('transcript event replay', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(100);
  });
  afterEach(() => vi.useRealTimers());

  it('batches text and thinking while keeping the restored history stable', () => {
    const projection = new TranscriptProjection();
    const restored = { id: 'old', role: 'user' as const, content: 'Earlier question', timestamp: 1 };
    projection.replaceMessages([restored]);
    projection.addMessage(assistant);
    const previousMessages = projection.state.messages;

    expect(apply(projection, { type: 'text_delta', text: 'The ' })).toBe('frame');
    expect(apply(projection, { type: 'agent:text_delta', text: 'answer.', timestamp: 100 })).toBe('frame');
    expect(apply(projection, { type: 'thinking_delta', thinking: 'Check input. ' })).toBe('frame');
    expect(apply(projection, { type: 'agent:thinking_delta', thinking: 'Plan the output.', timestamp: 100 })).toBe('frame');
    expect(projection.state).toMatchObject({ activity: 'streaming', isStreaming: true, liveChain: null });
    expect(projection.state.messages).toBe(previousMessages);

    projection.flush();
    const live = projection.state;
    expect(live.messages[0]).toBe(restored);
    expect(live.messages[1]).toMatchObject({ id: assistant.id, content: 'The answer.' });
    expect(live.liveChain).toMatchObject({
      id: assistant.id,
      chain: {
        rawContent: 'Check input. Plan the output.',
        folded: true,
        startTime: 100,
        steps: [
          { label: 'analyze', content: 'Check input.' },
          { label: 'plan', content: 'Plan the output.' },
        ],
      },
    });

    vi.setSystemTime(150);
    expect(apply(projection, { type: 'thinking_delta', thinking: ' Run the check.' })).toBe('frame');
    expect(apply(projection, turnComplete)).toBe('immediate');
    projection.flush();
    expect(projection.state).toMatchObject({ activity: 'idle', isStreaming: false, liveChain: null, totalTokensUsed: 5 });
    const frozen = projection.state.frozenChains;
    expect(frozen.get(assistant.id)).toMatchObject({
      rawContent: 'Check input. Plan the output. Run the check.',
      endTime: 150,
    });

    expect(apply(projection, { type: 'text_delta', text: 'Next answer' })).toBe('frame');
    projection.flush();
    expect(projection.state.messages.slice(0, 2)).toEqual(live.messages);
    expect(projection.state.messages[2]).toMatchObject({ role: 'assistant', content: 'Next answer' });
    expect(projection.state.frozenChains).toBe(frozen);
  });

  it('correlates parallel calls by id and publishes their sidebar and card changes on flush', () => {
    const projection = new TranscriptProjection();
    projection.addMessage(assistant);
    const second = { ...call, id: 'second', input: { file_path: 'b.ts' } };
    expect(apply(projection, { type: 'agent:tool_started', toolCall: call, timestamp: 100 })).toBe('frame');
    expect(apply(projection, { type: 'tool_use_start', toolCall: second })).toBe('frame');
    expect(projection.state.activity).toBe('executing');
    expect(projection.state.sidebarData.tools).toEqual([]);
    expect(projection.state.messages[0].toolCalls).toBeUndefined();
    projection.flush();
    expect(projection.state.sidebarData.tools?.map((tool) => tool.status)).toEqual(['running', 'running']);

    vi.setSystemTime(600);
    expect(apply(projection, {
      type: 'agent:tool_completed', toolCall: call, result: { output: 'a contents', isError: false }, timestamp: 600,
    })).toBe('frame');
    expect(apply(projection, {
      type: 'tool_use_end', toolCall: second, result: { output: 'b unavailable', isError: true },
    })).toBe('frame');
    expect(projection.state.sidebarData.tools?.map((tool) => tool.status)).toEqual(['running', 'running']);
    projection.flush();
    expect(projection.state.messages[0].toolCalls).toMatchObject([
      { id: 'first', rawInput: call.input, status: 'completed', output: 'a contents', startTime: 100, endTime: 600 },
      { id: 'second', rawInput: second.input, status: 'failed', output: 'b unavailable', endTime: 600 },
    ]);
    expect(projection.state.sidebarData.tools).toMatchObject([
      { id: 'first', name: 'FileRead', status: 'completed', duration: '0.5s' },
      { id: 'second', name: 'FileRead', status: 'failed', duration: '0.5s' },
    ]);
    expect(projection.state.activity).toBe('streaming');
  });

  it('renders failures, permission refusals and terminal errors on their respective channels', () => {
    const projection = new TranscriptProjection();
    projection.addMessage(assistant);
    expect(apply(projection, { type: 'tool_use_start', toolCall: call })).toBe('frame');
    expect(apply(projection, {
      type: 'agent:tool_failed', toolCall: call, error: new Error('operation failed'), timestamp: 100,
    })).toBe('frame');
    const denied = { ...call, id: 'denied' };
    expect(apply(projection, { type: 'tool_use_start', toolCall: denied })).toBe('frame');
    expect(apply(projection, {
      type: 'agent:tool_permission_denied', toolCall: denied, reason: '  ', timestamp: 100,
    })).toBe('frame');
    expect(apply(projection, { type: 'thinking_delta', thinking: 'Check the error.' })).toBe('frame');
    projection.flush();
    expect(projection.state.messages[0].toolCalls).toMatchObject([
      { status: 'failed', output: expect.stringContaining('operation failed') },
      { status: 'failed', output: expect.stringContaining('[tool_permission_denied] Permission denied') },
    ]);
    expect(projection.state.sidebarData.tools?.map((tool) => tool.status)).toEqual(['failed', 'failed']);

    expect(apply(projection, {
      type: 'agent:error', error: new Error('stream ended unexpectedly'), recoverable: false, timestamp: 100,
    })).toBe('immediate');
    expect(projection.state).toMatchObject({
      activity: 'error', isStreaming: false, liveChain: null,
      errors: [expect.stringContaining('stream ended unexpectedly')],
    });
    expect(projection.state.frozenChains.get(assistant.id)).toMatchObject({ rawContent: 'Check the error.' });
    expect(projection.state.frozenChains.get(assistant.id)?.endTime).toBeUndefined();
    expect(apply(projection, { type: 'error', error: new Error('transport closed') })).toBe('immediate');
    expect(projection.state.errors[1]).toContain('transport closed');
  });

  it('shows one lease notice and one versioned job outcome, flushing buffered content with each', () => {
    const projection = new TranscriptProjection();
    projection.addMessage(assistant);
    const completed = {
      type: 'agent:tool_completed', toolCall: call, timestamp: 100,
      result: { output: 'done', isError: false, metadata: { workspace_lease: 'lease-1', workspace_worktree: '/tmp/agent' } },
    } satisfies UIEvent;
    expect(apply(projection, { type: 'agent:tool_started', toolCall: call, timestamp: 100 })).toBe('frame');
    expect(apply(projection, completed)).toBe('immediate');
    projection.flush();
    expect(projection.state.messages[0].toolCalls?.[0].status).toBe('completed');
    expect(projection.state.messages[1].content).toContain('isolated worktree /tmp/agent (lease lease-1)');
    expect(apply(projection, completed)).toBe('frame');

    const check = {
      checkId: 'test', operationId: 'op-1', commandId: 'tests', status: 'pass', exitCode: 0,
      workspaceDigest: 'sha256:x', contractRevision: 1, environmentDigest: 'sha256:env',
      sandboxed: true, startedAt: 1, finishedAt: 2,
    } satisfies VerificationEvidence;
    const outcome: JobOutcome = {
      schemaVersion: 1, jobId: 'job-1', sessionId: 'session-1',
      status: 'unverified', stopReason: 'evidence_io_error', reasons: ['evidence_io_error'], assurance: 'none',
      workspaceDigest: 'sha256:x', modifiedFiles: ['a.ts'], verification: [check],
      evidenceComplete: false, usageQuality: 'unknown', actualCostUsd: null, reservedCostUsd: 0.25,
    };
    const terminal = { type: 'agent:job_outcome', outcome, timestamp: 100 } satisfies UIEvent;
    expect(apply(projection, { type: 'text_delta', text: 'Checking evidence' })).toBe('frame');
    expect(apply(projection, terminal)).toBe('immediate');
    expect(apply(projection, terminal)).toBe('none');
    projection.flush();
    expect(projection.state.activity).toBe('error');
    expect(projection.state.messages.map((message) => message.id))
      .toEqual([assistant.id, 'workspace_lease_lease-1', 'job_outcome_job-1']);
    expect(projection.state.messages[0].content).toBe('Checking evidence');
    expect(projection.state.messages[2].content).toBe(
      'Job unverified (evidence_io_error) · 1 file(s) changed · 1 verification record(s) · all sandboxed · evidence incomplete · $0.2500 reserved',
    );
  });

  const unconsumed = [
    { type: 'agent:compact_micro', tokensSaved: 10, timestamp: 100 },
    { type: 'agent:compact_full', originalTokens: 20, compactedTokens: 10, timestamp: 100 },
    { type: 'agent:steered', message: assistant, timestamp: 100 },
    { type: 'agent:complete', timestamp: 100 },
    { type: 'agent:tool_hint', toolName: 'FileRead', hint: 'Check the path', timestamp: 100 },
    { type: 'agent:cache_status', hit: true, timestamp: 100 },
    { type: 'agent:planning_started', timestamp: 100 },
    { type: 'agent:planning_turn', turn: 1, timestamp: 100 },
    { type: 'agent:planning_complete', findings: [], timestamp: 100 },
    {
      type: 'agent:budget_exceeded', reason: 'limit', timestamp: 100,
      remaining: { sessionTokensRemaining: 0, turnTokensRemaining: 0, costRemainingUsd: 0 },
    },
    { type: 'agent:subagent_spawned', agentId: 'child', name: 'reader', timestamp: 100 },
    { type: 'agent:subagent_progress', agentId: 'child', event: turnComplete, timestamp: 100 },
    {
      type: 'agent:subagent_completed', agentId: 'child', timestamp: 100,
      result: { agentId: 'child', name: 'reader', success: true, output: 'done', toolUseCount: 1, totalTokensUsed: 5, duration: 100 },
    },
    { type: 'agent:subagent_failed', agentId: 'child', error: 'failed', timestamp: 100 },
    { type: 'agent:subagent_timed_out', agentId: 'child', elapsed: 100, timestamp: 100 },
    { type: 'agent:subagent_cancelled', agentId: 'child', timestamp: 100 },
    { type: 'complete', message: assistant },
  ] satisfies UIEvent[];

  it.each(unconsumed)('preserves the current view when replaying $type', (event) => {
    const projection = new TranscriptProjection();
    projection.addMessage(assistant);
    apply(projection, { type: 'text_delta', text: 'working' });
    projection.flush();
    const previous = projection.state;
    expect(apply(projection, event)).toBe('none');
    projection.flush();
    expect(projection.state).toBe(previous);
  });
});
