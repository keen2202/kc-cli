/**
 * JT-10 UI behavior: an isolated sub-agent worktree must be visible for review.
 *
 * Regression target: a writing sub-agent ran in a worktree but the transcript
 * gave no hint that the parent workspace was unchanged; users could believe the
 * job delivered nothing (or that it had already been applied).
 */

import { describe, it, expect, afterEach } from 'vitest';
import { renderApp, FakeQueryEngine, KEYS, type Harness } from './harness';

let h: Harness | null = null;

afterEach(() => {
  h?.unmount();
  h = null;
});

async function runTurn(events: Array<Record<string, unknown>>): Promise<Harness> {
  const engine = new FakeQueryEngine();
  engine.scriptEvents(events);
  const harness = await renderApp({ width: 120, height: 36, engine });
  await harness.type('delegate the edit');
  await harness.press(KEYS.enter);
  await harness.waitFor(() => engine.completedTurns === 1, 5000, 'turn to complete');
  return harness;
}

const completedWithLease = {
  type: 'tool_completed',
  toolCall: { id: 'call-agent', toolName: 'Agent' },
  result: {
    output: 'sub-agent finished',
    metadata: {
      agent_id: 'agent-1',
      workspace_lease: 'lease-abc',
      workspace_worktree: 'D:/tmp/worktrees/agent-1',
    },
  },
};

describe('workspace lease notice (behavior)', () => {
  it('renders the isolated worktree path and lease id', async () => {
    h = await runTurn([
      { type: 'tool_started', toolCall: { id: 'call-agent', toolName: 'Agent' } },
      completedWithLease,
      { type: 'turn_complete' },
    ]);

    await h.waitForText('lease-abc', 5000);
    expect(h.plainFrame()).toContain('worktrees/agent-1');
  });

  it('renders the notice only once per lease', async () => {
    h = await runTurn([
      { type: 'tool_started', toolCall: { id: 'call-agent', toolName: 'Agent' } },
      completedWithLease,
      completedWithLease,
      { type: 'turn_complete' },
    ]);

    await h.waitForText('lease-abc', 5000);
    const occurrences = h.plainFrame().split('lease-abc').length - 1;
    expect(occurrences).toBe(1);
  });

  it('does not add the notice for a normal tool result', async () => {
    h = await runTurn([
      { type: 'tool_started', toolCall: { id: 'call-read', toolName: 'FileRead' } },
      {
        type: 'tool_completed',
        toolCall: { id: 'call-read', toolName: 'FileRead' },
        result: { output: 'file contents' },
      },
      { type: 'turn_complete' },
    ]);

    await h.waitForText('file contents', 5000);
    expect(h.plainFrame()).not.toContain('lease-abc');
  });
});
