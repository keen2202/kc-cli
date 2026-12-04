// Checked by npm run typecheck. This fixture never instantiates a provider.
import type { createAPIClient } from '../src/api/index.js';
import type { LLMProvider } from '../src/api/capabilities.js';
import type {
  ToolResult as ConversationToolResult,
  ToolResultMessage,
} from '../src/core/conversation.js';
import type { ToolResult as ExecutionToolResult } from '../src/tools/protocol.js';

type ClientOptions = Parameters<typeof createAPIClient>[0];
const providers = ['openai', 'qwen', 'glm', 'anthropic', 'ollama'] as const satisfies readonly LLMProvider[];
for (const provider of providers) {
  ({ provider, model: 'test-model', apiKey: 'test' } satisfies ClientOptions);
}
({ provider: 'ollama', model: 'llama3' } satisfies ClientOptions);

({ output: 42, isError: false } satisfies ExecutionToolResult<number>);
({ output: 'ok', isError: false } satisfies ConversationToolResult);
({ toolCallId: 'call_1', output: 'ok', isError: false } satisfies ToolResultMessage);
// @ts-expect-error A persisted tool message must identify its tool call.
({ output: 'ok', isError: false } satisfies ToolResultMessage);
// @ts-expect-error Conversation results carry serialized text.
({ output: 42, isError: false } satisfies ConversationToolResult);
