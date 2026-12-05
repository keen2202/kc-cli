import { useCallback, useEffect, useMemo, useRef, useState, type Dispatch, type SetStateAction } from 'react';
import type { ResumedSession } from '../../bootstrap/init-sequence.js';
import { getState, updateState } from '../../bootstrap/state.js';
import type { QueryEngine } from '../../query/QueryEngine.js';
import { SessionPersistence } from '../../services/session/index.js';
import { getErrorMessage } from '../../utils/errors.js';
import type { UIEventBus } from '../event-bus.js';
import { engineMessagesToUiMessages } from '../session-mapper.js';
import type { ChatMessage, InteractionMode } from '../view-protocol.js';
import type { useStreamingEvents } from './useStreamingEvents.js';

interface SessionControllerOptions {
  queryEngine: QueryEngine;
  provider: string;
  initialModel: string;
  eventBus: UIEventBus;
  transcript: Pick<ReturnType<typeof useStreamingEvents>, 'addMessage' | 'setMessages'>;
  resumedSession?: ResumedSession;
  recoveryNotes?: string[];
}

function createSystemMessage(content: string): ChatMessage {
  const timestamp = Date.now();
  return { id: `system-${timestamp}`, role: 'system', content, timestamp };
}

export function useSessionController({
  queryEngine, provider, initialModel, eventBus, transcript, resumedSession, recoveryNotes,
}: SessionControllerOptions) {
  const { addMessage, setMessages } = transcript;
  const sessions = useMemo(() => new SessionPersistence(), []);
  const [model, setModel] = useState(initialModel);
  const [turnCount, setTurnCount] = useState(0);
  const [sessionStartTime] = useState(() => Date.now());
  const [mode, setMode] = useState<InteractionMode>('idle');
  const turnInProgress = useRef(false);
  const isTurnInProgress = useCallback(() => turnInProgress.current, []);

  const addSystemMsg = useCallback((content: string) => {
    addMessage(createSystemMessage(content));
  }, [addMessage]);

  const { sessionId, handleSessionCommand } = useSessionHistory({
    queryEngine, sessions, resumedSession, setMessages, setModel, setTurnCount, addSystemMsg,
  });

  // JT-09: surface crash-recovery findings from startup as transcript notices.
  // Seeded once; these are informational (never synthesized tool results).
  const recoverySeededRef = useRef(false);
  useEffect(() => {
    if (!recoveryNotes || recoveryNotes.length === 0 || recoverySeededRef.current) return;
    recoverySeededRef.current = true;
    recoveryNotes.forEach((note, index) => {
      addMessage({
        id: `job_recovery_${index}_${Date.now()}`,
        role: 'system',
        content: note,
        timestamp: Date.now(),
      });
    });
  }, [recoveryNotes, addMessage]);

  const runEngineTurn = useCallback(async (text: string): Promise<string> => {
    turnInProgress.current = true;
    addMessage({ id: `user-${Date.now()}`, role: 'user', content: text, timestamp: Date.now() });

    const assistantId = `assistant-${Date.now()}`;
    addMessage({
      id: assistantId,
      role: 'assistant',
      content: null,
      timestamp: Date.now(),
      toolCalls: [],
    });

    setMode('streaming');
    sessions.bumpTurn();
    setTurnCount((prev) => prev + 1);

    let assistantText = '';
    try {
      for await (const event of queryEngine.submitMessage(text)) {
        sessions.noteEvent(event);
        eventBus.emit(event);
        const anyEv = event as { type?: string; text?: unknown };
        if (typeof anyEv.text === 'string' && String(anyEv.type).includes('text_delta')) {
          assistantText += anyEv.text;
        }
      }
    } catch (error) {
      const errMsg = `Error: ${getErrorMessage(error)}`;
      // Clear the stream's input guard and surface the error bar.
      eventBus.emit({
        type: 'error',
        error: error instanceof Error ? error : new Error(String(error)),
      });
      setMessages((prev) =>
        prev.map((m) => (m.id === assistantId ? { ...m, content: errMsg } : m)),
      );
    } finally {
      turnInProgress.current = false;
      setMode('idle');
      void sessions.save(queryEngine, { model, provider });
    }
    return assistantText;
  }, [queryEngine, eventBus, addMessage, setMessages, sessions, model, provider]);

  const clearTranscript = useCallback((notice?: string) => {
    setMessages(notice === undefined ? [] : [createSystemMessage(notice)]);
  }, [setMessages]);

  const resetTranscript = useCallback(() => {
    clearTranscript();
    setTurnCount(0);
  }, [clearTranscript]);

  return {
    model, setModel, sessionId, turnCount, sessionStartTime, mode, setMode,
    addSystemMsg, isTurnInProgress, runEngineTurn, clearTranscript, resetTranscript, handleSessionCommand,
  };
}

interface SessionHistoryOptions {
  queryEngine: QueryEngine;
  sessions: SessionPersistence;
  resumedSession?: ResumedSession;
  setMessages: Dispatch<SetStateAction<ChatMessage[]>>;
  setModel(model: string): void;
  setTurnCount(turnCount: number): void;
  addSystemMsg(content: string): void;
}

function useSessionHistory({
  queryEngine, sessions, resumedSession, setMessages, setModel, setTurnCount, addSystemMsg,
}: SessionHistoryOptions) {
  // @global-state Seed the UI from the host session ID before local resume and reset updates.
  const [sessionId, setSessionId] = useState(() => getState().sessionId);

  // kc --continue/--resume: seed the transcript once with the restored
  // conversation. The engine itself was already restored by init-sequence —
  // this only mirrors the engine state into the UI.
  const resumedSeedAppliedRef = useRef(false);
  useEffect(() => {
    if (!resumedSession || resumedSeedAppliedRef.current) return;
    resumedSeedAppliedRef.current = true;
    sessions.resumeCounters(resumedSession.turnCount, resumedSession.totalTokensUsed, resumedSession.toolsUsed, resumedSession.createdAt);
    updateState({ sessionId: resumedSession.sessionId });
    setMessages(engineMessagesToUiMessages(resumedSession.messages));
    setTurnCount(resumedSession.turnCount);
    setSessionId(resumedSession.sessionId);
  }, [resumedSession, setMessages, sessions, setTurnCount]);

  const handleSessionCommand = useCallback(async (sub: string, onSessionChanged: () => void) => {
    if (sub === 'list') {
      const recent = await sessions.list(10);
      if (recent.length === 0) {
        addSystemMsg('No saved sessions yet.');
      } else {
        const lines = recent.map((s) => {
          const when = new Date(s.metadata.lastModified).toLocaleString();
          return `  ${s.sessionId}  \u00b7  ${when}  \u00b7  ${s.messages.length} msg(s)`;
        });
        addSystemMsg(
          `Recent sessions:\n${lines.join('\n')}\n\n` +
          'Use /session <id> to load, or /session new to start fresh.',
        );
      }
    } else if (sub === 'new') {
      const newId = sessions.startNew(queryEngine);
      setMessages(() => []);
      setTurnCount(0);
      onSessionChanged();
      setSessionId(newId);
      addSystemMsg(`Started new session: ${newId}`);
    } else {
      try {
        const loaded = await sessions.load(queryEngine, sub);
        if (!loaded) {
          addSystemMsg(`Session not found: ${sub}`);
          return;
        }
        setMessages(() => engineMessagesToUiMessages(loaded.messages));
        setTurnCount(sessions.getTurnCount());
        if (loaded.state.model) setModel(loaded.state.model);
        setSessionId(loaded.sessionId);
        onSessionChanged();
        addSystemMsg(`Loaded session: ${sub} (${loaded.messages.length} message(s)).`);
      } catch (err) {
        addSystemMsg(`Failed to restore session: ${err instanceof Error ? err.message : err}. Current session unchanged.`);
      }
    }
  }, [queryEngine, sessions, setMessages, addSystemMsg, setModel, setTurnCount]);

  return { sessionId, handleSessionCommand };
}
