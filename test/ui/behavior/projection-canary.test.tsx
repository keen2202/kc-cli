import { useLayoutEffect, useRef, useState } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import type { ProjectionComparisonRecord } from '../../../scripts/ui/compare-projections.js';
import type { ChatMessage } from '../../../src/ui/view-protocol.js';
import { FakeQueryEngine, KEYS, renderApp, type Harness } from './harness.js';

const comparison = vi.hoisted(() => ({
  records: [] as ProjectionComparisonRecord[], legacyTokens: 0, deferLegacyReplacement: false,
}));

vi.mock(import('../../../src/ui/hooks/useStreamingEvents.js'), async (importOriginal) => {
  const { useStreamingEvents: useCurrent } = await importOriginal();
  const { createProjectionComparison } = await import('../../../scripts/ui/compare-projections.js');
  const useLegacy: typeof useCurrent = (bus) => {
    const view = useCurrent(bus);
    const [messages, setMessages] = useState<ChatMessage[]>([]);
    const messageRef = useRef(messages);
    useLayoutEffect(() => { messageRef.current = messages; }, [messages]);
    if (comparison.deferLegacyReplacement) {
      return {
        ...view,
        messages,
        setMessages,
        addMessage(message: ChatMessage) {
          messageRef.current = [...messageRef.current, message];
          setMessages(messageRef.current);
        },
      };
    }
    const legacyStatus = <T extends { id?: string; status: string }>(tool: T): T =>
      tool.id === 'failed-edit' && tool.status === 'failed' ? { ...tool, status: 'completed' } : tool;
    return {
      ...view,
      totalTokensUsed: view.totalTokensUsed + comparison.legacyTokens,
      messages: view.messages.map((message) => ({ ...message, toolCalls: message.toolCalls?.map(legacyStatus) })),
      sidebarData: { ...view.sidebarData, tools: view.sidebarData.tools.map(legacyStatus) },
    };
  };
  return {
    useStreamingEvents: createProjectionComparison(useCurrent, useLegacy, (record) => comparison.records.push(record)),
  };
});

let app: Harness | undefined;
afterEach(() => {
  app?.unmount();
  app = undefined;
  comparison.records.length = 0;
  comparison.legacyTokens = 0;
  comparison.deferLegacyReplacement = false;
});

async function showToolFailure() {
  const engine = new FakeQueryEngine();
  const toolCall = { id: 'failed-edit', toolName: 'FileEdit', input: { file_path: 'note.txt' } };
  engine.scriptEvents([
    { type: 'agent:tool_started', toolCall },
    { type: 'agent:tool_completed', toolCall, result: { isError: true, output: 'String not found' } },
    { type: 'turn_complete' },
  ]);
  app = await renderApp({ engine, width: 120, height: 35 });
  await app.type('Edit the note');
  await app.press(KEYS.enter);
  await app.waitForText('✗ FileEdit · note.txt');
  const settled = (record: ProjectionComparisonRecord) => 'events' in record && record.settled;
  await vi.waitFor(() => expect(comparison.records.some(settled)).toBe(true));
  return comparison.records.find(settled)!;
}

it('keeps the current tool failure visible and recognizes the recorded legacy display difference', async () => {
  expect(await showToolFailure()).toMatchObject({ fields: [], settled: true, expectedCorrection: true });
});

it('reports unexpected drift using field names while AppRoot holds the current projection', async () => {
  comparison.legacyTokens = 1;
  expect(await showToolFailure()).toMatchObject({ fields: ['totalTokensUsed'], settled: true, expectedCorrection: true });
});

it('replaces restored messages and displays the clear notice in both projections', async () => {
  comparison.deferLegacyReplacement = true;
  app = await renderApp({ engine: new FakeQueryEngine(), width: 120, height: 35, resumedSession: {
    sessionId: 'resumed-session', turnCount: 1,
    messages: [{ id: 'previous', role: 'user', content: 'Restored history', timestamp: 1 }],
  } });
  const unchanged = { events: 0, fields: [], settled: true, expectedCorrection: false };
  await app.waitForText('Restored history');
  await vi.waitFor(() => expect(comparison.records).toContainEqual(unchanged));
  comparison.records.length = 0;

  await app.type('/clear');
  await app.press(KEYS.enter);
  await app.waitForText('Conversation cleared.');
  expect(app.plainFrame()).not.toContain('Restored history');
  await vi.waitFor(() => expect(comparison.records).toContainEqual(unchanged));
});

it('compares views before a continuous stream has finished', async () => {
  comparison.legacyTokens = 1;
  const engine = new FakeQueryEngine();
  const eventCount = 30;
  engine.scriptEvents(Array.from({ length: eventCount }, () => ({
    type: 'text_delta', text: 'streaming ', delayBeforeMs: 18,
  })));
  app = await renderApp({ engine, width: 120, height: 35 });
  await app.type('Stream text');
  await app.press(KEYS.enter);
  await app.waitFor(() => comparison.records.some((record) =>
    'events' in record && record.events > 0 && !record.settled && record.fields.includes('totalTokensUsed'),
  ));

  expect(engine.completedTurns).toBe(0);
  comparison.legacyTokens = 0;
  await app.waitFor(() => engine.completedTurns === 1);
  const comparedEvents = () => comparison.records.reduce((sum, record) => sum + ('events' in record ? record.events : 0), 0);
  await vi.waitFor(() => expect(comparedEvents()).toBe(eventCount));
  await vi.waitFor(() => expect(comparison.records).toContainEqual(expect.objectContaining({ settled: true, fields: [] })));
});

it('records unsettled events when the app closes during a turn', async () => {
  const engine = new FakeQueryEngine();
  vi.spyOn(engine, 'submitMessage').mockImplementation(async function* () {
    yield { type: 'text_delta', text: 'partial' };
    app?.unmount();
  });
  app = await renderApp({ engine, width: 120, height: 35 });
  await app.type('Start a turn');
  await app.press(KEYS.enter);

  await vi.waitFor(() => expect(comparison.records).toContainEqual({ unsettledEvents: 1 }));
});
