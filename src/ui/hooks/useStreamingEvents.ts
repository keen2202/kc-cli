import { useCallback, useEffect, useState } from 'react';
import type { UIEventBus } from '../event-bus.js';
import { normalizeUIEvent } from '../event-normalizer.js';
import { TranscriptProjection } from '../transcript/projection.js';
import type { ChatMessage } from '../view-protocol.js';

export type { StreamingState, StreamActivity } from '../view-protocol.js';

export function useStreamingEvents(eventBus: UIEventBus) {
  const [projection] = useState(() => new TranscriptProjection());
  const [view, setView] = useState(projection.state);

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const flush = () => {
      clearTimeout(timer);
      timer = undefined;
      projection.flush();
      setView(projection.state);
    };
    const unsubscribe = eventBus.on('*', (event) => {
      const previous = projection.state;
      const timing = projection.apply(normalizeUIEvent(event));
      if (timing === 'immediate') {
        flush();
      } else if (timing === 'frame') {
        // Update activity immediately. Buffer transcript and sidebar changes for one paint.
        if (previous !== projection.state) setView(projection.state);
        timer ??= setTimeout(flush, 33);
      }
    });
    return () => { unsubscribe(); clearTimeout(timer); };
  }, [eventBus, projection]);

  const addMessage = useCallback((message: ChatMessage) => {
    projection.addMessage(message);
    setView(projection.state);
  }, [projection]);

  const setMessages = useCallback((value: React.SetStateAction<ChatMessage[]>) => {
    projection.replaceMessages(value);
    setView(projection.state);
  }, [projection]);

  return { ...view, addMessage, setMessages };
}
