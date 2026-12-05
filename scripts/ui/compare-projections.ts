import { isDeepStrictEqual } from 'node:util';
import { useCallback, useEffect, useLayoutEffect, useRef, type Dispatch, type SetStateAction } from 'react';
import type { UIEventBus } from '../../src/ui/event-bus.js';
import { normalizeUIEvent } from '../../src/ui/event-normalizer.js';
import type { ChatMessage, StreamingState, ThinkingChain } from '../../src/ui/view-protocol.js';

type ProjectionHook = (bus: UIEventBus) => StreamingState & {
  addMessage(message: ChatMessage): void;
  setMessages: Dispatch<SetStateAction<ChatMessage[]>>;
};

export interface ProjectionCheckpoint {
  events: number;
  fields: string[];
  settled: boolean;
  expectedCorrection: boolean;
}

export type ProjectionComparisonRecord = ProjectionCheckpoint | { unsettledEvents: number };

const checkIntervalMs = 75;

function comparableChain({ startTime: _start, endTime: _end, ...chain }: ThinkingChain) {
  return chain;
}

function snapshot(view: StreamingState, knownErrors?: ReadonlySet<string>) {
  // Generated message IDs and wall-clock metadata can differ between subscribers.
  const positions = new Map(view.messages.map(({ id }, index) => [id, index]));
  let expectedCorrection = false;
  const toolStatus = (id: string | undefined, status: string) => {
    if (id !== undefined && knownErrors?.has(id) && status === 'completed') {
      expectedCorrection = true;
      return 'failed';
    }
    return status;
  };
  const fields = {
    messages: view.messages.map(({ role, content, toolCalls }) => ({
      role, content,
      toolCalls: toolCalls?.map(({ startTime: _start, endTime: _end, ...tool }) => ({ ...tool, status: toolStatus(tool.id, tool.status) })) ?? [],
    })),
    frozenChains: [...view.frozenChains].map(([id, chain]) => [positions.get(id), comparableChain(chain)]),
    liveChain: view.liveChain && [positions.get(view.liveChain.id), comparableChain(view.liveChain.chain)],
    sidebarData: {
      ...view.sidebarData,
      tools: view.sidebarData.tools.map(({ startTime: _start, duration: _duration, ...tool }) => ({ ...tool, status: toolStatus(tool.id, tool.status) })),
    },
    isStreaming: view.isStreaming,
    activity: view.activity,
    errors: view.errors,
    totalTokensUsed: view.totalTokensUsed,
  };
  return { fields, expectedCorrection };
}

export function createProjectionComparison(
  useCurrent: ProjectionHook,
  useLegacy: ProjectionHook,
  record: (entry: ProjectionComparisonRecord) => void,
): ProjectionHook {
  return function useStreamingEvents(bus) {
    const current = useCurrent(bus);
    const legacy = useLegacy(bus);
    const committed = useRef({ current, legacy });
    const knownErrors = useRef(new Set<string>());
    const events = useRef({ sinceCheck: 0, unsettled: 0 });
    const lastUpdateAt = useRef(0);
    const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

    useLayoutEffect(() => { committed.current = { current, legacy }; });

    const scheduleCheck = useCallback(() => {
      lastUpdateAt.current = performance.now();
      if (timer.current !== undefined) return;

      function check() {
        const settled = performance.now() - lastUpdateAt.current >= checkIntervalMs;
        const oldView = snapshot(committed.current.legacy, knownErrors.current);
        const newView = snapshot(committed.current.current);
        const fields = (Object.keys(newView.fields) as Array<keyof typeof newView.fields>)
          .filter((field) => !isDeepStrictEqual(oldView.fields[field], newView.fields[field]));
        record({ events: events.current.sinceCheck, fields, settled, expectedCorrection: oldView.expectedCorrection });
        events.current.sinceCheck = 0;

        // Keep sampling busy streams and check again once both projections settle.
        if (settled) events.current.unsettled = 0;
        timer.current = settled ? undefined : setTimeout(check, checkIntervalMs);
      }

      timer.current = setTimeout(check, checkIntervalMs);
    }, [record]);

    useEffect(() => {
      const unsubscribe = bus.on('*', (event) => {
        const { type, raw } = normalizeUIEvent(event);
        if ((type === 'tool_completed' || type === 'tool_use_end') && raw.result?.isError && raw.toolCall?.id) {
          knownErrors.current.add(raw.toolCall.id);
        }
        events.current.sinceCheck++;
        events.current.unsettled++;
        scheduleCheck();
      });
      const recordUnsettled = () => {
        if (events.current.unsettled > 0) record({ unsettledEvents: events.current.unsettled });
        events.current = { sinceCheck: 0, unsettled: 0 };
      };
      process.once('exit', recordUnsettled);
      return () => {
        unsubscribe();
        clearTimeout(timer.current);
        timer.current = undefined;
        process.off('exit', recordUnsettled);
        recordUnsettled();
      };
    }, [bus, record, scheduleCheck]);

    const { addMessage: addCurrent, setMessages: setCurrent } = current;
    const { addMessage: addLegacy, setMessages: setLegacy } = legacy;
    const addMessage = useCallback((message: ChatMessage) => {
      addLegacy(structuredClone(message));
      addCurrent(message);
      scheduleCheck();
    }, [addCurrent, addLegacy, scheduleCheck]);
    const setMessages = useCallback((value: SetStateAction<ChatMessage[]>) => {
      setLegacy((previous) => structuredClone(typeof value === 'function' ? value(previous) : value));
      setCurrent(value);
      scheduleCheck();
    }, [setCurrent, setLegacy, scheduleCheck]);

    return { ...current, addMessage, setMessages };
  };
}
