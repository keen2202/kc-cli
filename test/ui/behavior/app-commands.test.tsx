import { afterEach, describe, expect, it, vi } from 'vitest';
import { renderApp, FakeQueryEngine, KEYS, type Harness } from './harness';
import { getState } from '../../../src/bootstrap/state.js';
import { FileMemoryService } from '../../../src/memory/FileMemoryService.js';
import type { SessionSnapshot } from '../../../src/memory/protocol.js';

let app: Harness | undefined;
afterEach(() => {
  app?.unmount();
  app = undefined;
  vi.restoreAllMocks();
});

async function enter(app: Harness, text: string): Promise<void> {
  await app.type(text);
  await app.press(KEYS.enter);
}

describe('AppRoot commands', () => {
  it('switches the model and clears the transcript through the command palette', async () => {
    const engine = new FakeQueryEngine();
    const setModel = vi.spyOn(engine, 'setModel');
    const clear = vi.spyOn(engine, 'clear');
    app = await renderApp({ engine, width: 120, height: 30 });

    await enter(app, '/model gpt-4o');
    await app.waitForText('Model switched to: gpt-4o');
    expect(setModel).toHaveBeenCalledWith('gpt-4o');
    expect(app.lines()[0]).toContain('gpt-4o');

    await app.press(KEYS.ctrlK);
    await app.waitForText('Command Palette');
    await enter(app, '/clear');
    await app.waitForText('Conversation cleared.');
    expect(clear).toHaveBeenCalledTimes(1);
    expect(app.plainFrame()).not.toContain('Model switched to:');
    expect(app.lines()[0]).toContain('gpt-4o');
    expect(engine.submittedMessages).toEqual([]);
  });

  it('starts a fresh session and submits into it', async () => {
    const engine = new FakeQueryEngine();
    const clear = vi.spyOn(engine, 'clear');
    app = await renderApp({ engine, width: 120, height: 30, resumedSession: {
      sessionId: 'resumed-session', turnCount: 3,
      messages: [{ id: 'first', role: 'user', content: 'previous question', timestamp: 1 }],
    } });
    await app.waitForText('previous question');

    await enter(app, '/session new');
    await app.waitForText('Started new session:');
    expect(clear).toHaveBeenCalledOnce();
    expect(getState().sessionId).toMatch(/^session_/);
    expect(app.plainFrame()).not.toContain('previous question');
    engine.scriptEvents([{ type: 'text_delta', text: 'fresh reply' }]);
    await enter(app, 'first question');
    await app.waitForText('fresh reply');
    expect(engine.submittedMessages).toEqual(['first question']);
  });

  it('loads a saved model and transcript before appending the next reply', async () => {
    const engine = new FakeQueryEngine();
    const snapshot: SessionSnapshot = {
      sessionId: 'saved-session',
      messages: [
        { id: 'system', role: 'system', content: 'system prompt', timestamp: 1 },
        { id: 'question', role: 'user', content: 'saved question', timestamp: 2 },
      ],
      state: { cwd: process.cwd(), model: 'gpt-4o', provider: 'openai', turnCount: 4, totalTokensUsed: 10 },
      metadata: { createdAt: 1, lastModified: 2, toolsUsed: [] },
    };
    vi.spyOn(FileMemoryService.prototype, 'initialize').mockResolvedValue();
    vi.spyOn(FileMemoryService.prototype, 'loadSession').mockResolvedValue(snapshot);
    const restore = vi.spyOn(engine, 'restoreSession').mockReturnValue(snapshot.state.turnCount);
    app = await renderApp({ engine, width: 120, height: 30 });

    await enter(app, '/session saved-session');
    await app.waitForText('Loaded session: saved-session');
    expect(restore).toHaveBeenCalledWith(snapshot);
    expect(getState().sessionId).toBe('saved-session');
    expect(app.lines()[0]).toContain('gpt-4o');

    engine.scriptEvents([{ type: 'text_delta', text: 'continued reply' }]);
    await enter(app, 'follow-up');
    await app.waitForText('continued reply');
    expect(app.plainFrame()).toContain('saved question');
    expect(engine.submittedMessages).toEqual(['follow-up']);
  });

  it('delivers Ctrl+X to the in-flight turn and returns to the editor', async () => {
    const engine = new FakeQueryEngine();
    engine.holdNextTurn();
    const abort = vi.fn(() => engine.releaseGate());
    Object.assign(engine, { abort });
    engine.scriptEvents([{ type: 'text_delta', text: 'partial response' }]);
    app = await renderApp({ engine, width: 120, height: 30 });
    await enter(app, 'first question');
    await app.waitForText('partial response');

    await app.press('\u0018');
    expect(abort).toHaveBeenCalledWith('User cancelled (Ctrl+X)');
    await vi.waitFor(() => expect(engine.completedTurns).toBe(1));
    await app.type('following question');
    await app.waitForText('kc> following question');
  });

  it('keeps a follow-up draft while the current job is still finishing', async () => {
    const engine = new FakeQueryEngine();
    engine.holdNextTurn();
    engine.scriptEvents([
      { type: 'text_delta', text: 'response before verification' },
      { type: 'agent:turn_complete', timestamp: 1 },
    ]);
    const abort = vi.fn();
    Object.assign(engine, { abort });
    app = await renderApp({ engine, width: 120, height: 30 });

    await enter(app, 'first question');
    await app.waitForText('response before verification');
    await enter(app, 'follow-up draft');
    expect(engine.submittedMessages).toEqual(['first question']);
    await app.waitForText('kc> follow-up draft');

    await app.press('\u0018');
    expect(abort).toHaveBeenCalledOnce();
    await app.press(KEYS.enter);
    expect(engine.submittedMessages).toEqual(['first question']);
    await app.waitForText('kc> follow-up draft');

    engine.releaseGate();
    await vi.waitFor(() => expect(engine.completedTurns).toBe(1));
    await app.press(KEYS.enter);
    await vi.waitFor(() => expect(engine.submittedMessages).toEqual(['first question', 'follow-up draft']));
  });

  it('opens exit confirmation and returns focus to the editor on ESC', async () => {
    const engine = new FakeQueryEngine();
    engine.scriptEvents([{ type: 'agent:turn_complete', timestamp: 1 }]);
    app = await renderApp({ engine, width: 120, height: 30 });
    await enter(app, 'hello');
    await vi.waitFor(() => expect(engine.completedTurns).toBe(1));

    await app.press(KEYS.ctrlC);
    await app.waitForText('Exit kc-cli?');
    await app.press(KEYS.escape);
    expect(app.plainFrame()).not.toContain('Exit kc-cli?');
    await app.type('still here');
    await app.waitForText('kc> still here');
  });
});
