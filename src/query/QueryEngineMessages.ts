import { v4 as uuidv4 } from 'uuid';
import type { ChatMessage } from '../core/conversation.js';

/**
 * OpenAI requires a response message for every tool call. Insert an error
 * placeholder for any call missing its response.
 */
export function buildApiMessages(messages: ChatMessage[]): ChatMessage[] {
  let systemMsg: ChatMessage | undefined;
  const repaired: ChatMessage[] = [];
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i];
    if (msg.role === 'system') {
      systemMsg ??= msg;
      continue;
    }
    repaired.push(msg);
    if (msg.role !== 'assistant' || !msg.toolCalls?.length) continue;

    const calls = msg.toolCalls;
    const singleCallId = calls.length === 1 ? calls[0].id : undefined;
    const answered = calls.length > 1 ? new Set<string>() : undefined;
    let singleCallAnswered = false;
    let j = i + 1;
    // System messages are hoisted or dropped, so they do not end a tool group.
    for (; j < messages.length; j++) {
      const next = messages[j];
      if (next.role === 'system') {
        systemMsg ??= next;
        continue;
      }
      if (next.role !== 'tool') break;
      repaired.push(next);
      const results = next.toolResults;
      if (results) {
        for (let k = 0; k < results.length; k++) {
          const id = results[k].toolCallId;
          if (!id) continue;
          if (answered) answered.add(id);
          else if (id === singleCallId) singleCallAnswered = true;
        }
      }
    }
    i = j - 1;

    if (singleCallAnswered) continue;
    for (const call of calls) {
      if (answered?.has(call.id)) continue;
      const content = 'Tool execution did not produce a result.';
      repaired.push({
        id: uuidv4(),
        role: 'tool',
        content,
        toolResults: [{ toolCallId: call.id, output: content, isError: true }],
        timestamp: Date.now(),
      });
    }
  }
  if (systemMsg) repaired.unshift(systemMsg);
  return repaired;
}
