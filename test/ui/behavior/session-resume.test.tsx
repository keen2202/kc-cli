/**
 * Session-resume seeding (kc --continue/--resume): a session restored before
 * the UI started must appear in the transcript, and the seeded messages must
 * SURVIVE subsequent streaming flushes — the useStreamingEvents setMessages
 * wrapper keeps messagesRef in sync, so a delta flush cannot clobber the
 * externally seeded state (this also protects /session load).
 */

import { describe, it, expect, afterEach, vi } from 'vitest';
import { renderApp, FakeQueryEngine, KEYS, type Harness } from './harness';
import { FileMemoryService } from '../../../src/memory/FileMemoryService.js';

let h: Harness | null = null;

afterEach(() => {
  h?.unmount();
  h = null;
  vi.restoreAllMocks();
});

describe('session resume seeding (behavior)', () => {
  it('saves the resumed conversation with counters from the just-finished turn', async () => {
    const engine = new FakeQueryEngine();
    const history = [{ id: 'u1', role: 'user' as const, content: 'old question', timestamp: 1 }];
    vi.spyOn(engine, 'getMessages').mockReturnValue(history);
    vi.spyOn(FileMemoryService.prototype, 'initialize').mockResolvedValue();
    const save = vi.spyOn(FileMemoryService.prototype, 'saveSession').mockResolvedValue();
    h = await renderApp({ engine, resumedSession: {
      sessionId: 'continued', messages: history, turnCount: 3, totalTokensUsed: 10,
      toolsUsed: ['Read'], createdAt: 42,
    } });
    engine.scriptEvents([
      { type: 'agent:tool_started', toolCall: { id: 'new', toolName: 'Glob', input: {}, status: 'running' }, timestamp: 2 },
      { type: 'agent:turn_complete', usage: { totalTokens: 5 }, timestamp: 3 },
    ]);
    await h.waitForText('old question');
    await h.type('follow up');
    await h.press(KEYS.enter);
    await vi.waitFor(() => expect(save).toHaveBeenCalledTimes(1));
    expect(save.mock.calls[0][0]).toMatchObject({
      sessionId: 'continued', messages: history, state: { turnCount: 4, totalTokensUsed: 15 },
      metadata: { toolsUsed: ['Read', 'Glob'], createdAt: 42 },
    });
  });
  it('seeds a restored session into the transcript and keeps it across streaming flushes', async () => {
    const engine = new FakeQueryEngine();
    h = await renderApp({
      width: 100,
      height: 30,
      engine,
      resumedSession: {
        sessionId: 'resumed-session',
        turnCount: 3,
        messages: [
          { id: 'u1', role: 'user', content: 'earlier question', timestamp: 1 },
          { id: 'a1', role: 'assistant', content: 'earlier answer', timestamp: 2 },
        ],
      },
    });

    // The restored conversation is visible right after startup.
    await h.waitForText('earlier question', 5000);
    await h.waitForText('earlier answer', 5000);

    // A new turn streams normally on top of the seeded transcript, and the
    // seeded messages are not wiped by the delta flushes.
    engine.scriptEvents([{ type: 'text_delta', text: 'new reply' }]);
    await h.type('follow-up');
    await h.press(KEYS.enter);
    await h.waitForText('new reply', 5000);

    expect(h.plainFrame()).toContain('earlier answer');
    expect(h.plainFrame()).toContain('earlier question');
    expect(h.plainFrame()).toContain('new reply');
    expect(engine.submittedMessages).toEqual(['follow-up']);
  });

  it('renders an empty transcript when no session was resumed', async () => {
    h = await renderApp({ width: 100, height: 30 });
    await h.waitForText('No messages yet', 5000);
  });
});
