import { logger } from '../services/infra/index.js';
// Ollama API Client (Local LLM Server)

import { BaseApiClient } from './BaseApiClient.js';
import type { LLMStreamEvent, LLMRequestConfig, LLMResponse, TokenUsage } from './BaseApiClient.js';
import type { ChatMessage, ToolCall } from '../core/conversation.js';
import type { ToolDefinition } from '../tools/protocol.js';
import { getCapabilities } from './capabilities.js';

export interface OllamaConfig {
  baseUrl?: string;
  model: string;
}

export class OllamaClient extends BaseApiClient {
  constructor(config: OllamaConfig) {
    super({
      apiKey: '', // Ollama doesn't require API key
      baseUrl: config.baseUrl || 'http://localhost:11434',
      model: config.model,
    });
  }

  /**
   * Send a chat completion request.
   * Transport + error pipeline delegated to BaseApiClient.withChatErrorHandling;
   * Ollama needs no API-key guard, bare headers and a custom catch-path
   * context (the "is Ollama running?" hint), so those are passed explicitly.
   */
  async chat(config: LLMRequestConfig): Promise<LLMResponse> {
    return this.withChatErrorHandling(
      'Ollama',
      {
        url: `${this.baseUrl}/api/chat`,
        headers: { 'Content-Type': 'application/json' },
        body: this.buildRequestBody({ ...config, stream: false }),
        signal: config.abortSignal,
      },
      data => this.parseResponse(data),
      'Failed to call Ollama API. Make sure Ollama is running',
    );
  }

  /**
   * Stream chat completion response.
   * Transport + catch-yield-error-finally-cancel pipeline delegated to
   * BaseApiClient.withStreamErrorHandling; the NDJSON line parser remains
   * provider-specific.
   */
  async *streamChat(config: LLMRequestConfig): AsyncGenerator<LLMStreamEvent> {
    yield* this.withStreamErrorHandling(
      'Ollama',
      {
        url: `${this.baseUrl}/api/chat`,
        headers: { 'Content-Type': 'application/json' },
        body: this.buildRequestBody({ ...config, stream: true }),
        signal: config.abortSignal,
      },
      body => this.parseStreamResponse(body),
    );
  }

  /**
   * Validate API key (Ollama doesn't require one)
   */
  validateApiKey(): boolean {
    return true;
  }

  /**
   * Get model information
   */
  getModelInfo() {
    // Query capabilities.ts for model-specific tool support instead of hardcoding.
    // Ollama tool support is model-dependent (e.g., qwen2 supports tools, llama3 does not).
    const caps = getCapabilities('ollama', this.model);

    return {
      provider: 'ollama',
      model: this.model,
      maxTokens: caps.maxContextWindow,
      supportsStreaming: caps.supportsStreaming,
      supportsTools: caps.supportsToolUse,
    };
  }

  /**
   * Build request body for Ollama API
   */
  protected buildRequestBody(config: LLMRequestConfig): Record<string, unknown> {
    const body: Record<string, unknown> = {
      model: this.model,
      stream: config.stream ?? true,
    };

    // Format messages
    const messages: Array<Record<string, unknown>> = [];

    if (config.systemPrompt) {
      messages.push({
        role: 'system',
        content: config.systemPrompt,
      });
    }

    // T18/M4 boundary: reclaim the concrete shapes (see protocol-decoupling test).
    messages.push(...this.formatMessages(config.messages as ChatMessage[]));
    body.messages = messages;

    // Ollama options
    body.options = {
      temperature: config.temperature ?? 0.7,
      num_predict: config.maxTokens ?? 4096,
    };

    // Tools (Ollama 0.1.30+ supports function calling)
    if (config.tools && config.tools.length > 0) {
      body.tools = this.formatTools(config.tools as ToolDefinition[]);
    }

    return body;
  }

  /**
   * Parse non-streaming Response
   */
  private parseResponse(data: Record<string, unknown>): LLMResponse {
    const message = data.message as Record<string, unknown> | undefined;
    if (!message) {
      throw new Error('No message in response');
    }

    const content = (message.content as string) || '';
    const toolCalls: ToolCall[] = [];

    // Parse tool calls (Ollama format)
    const rawToolCalls = message.tool_calls as Array<Record<string, unknown>> | undefined;
    if (rawToolCalls && Array.isArray(rawToolCalls)) {
      for (const tc of rawToolCalls) {
        const fn = tc.function as Record<string, unknown> | undefined;
        const name = (fn?.name as string) || '';
        if (!name) {
          logger.api.warn('Skipping Ollama tool call with missing function name');
          continue;
        }
        toolCalls.push({
          id: (tc.id as string) || `tool_call_${Date.now()}`,
          toolName: name,
          input: (fn?.arguments as Record<string, unknown>) || {},
          status: 'completed',
        });
      }
    }

    // Parse usage
    const usage: TokenUsage = {
      inputTokens: (data.prompt_eval_count as number) || 0,
      outputTokens: (data.eval_count as number) || 0,
      totalTokens: ((data.prompt_eval_count as number) || 0) + ((data.eval_count as number) || 0),
    };

    return {
      content,
      toolCalls: toolCalls.length > 0 ? toolCalls : undefined,
      usage,
    };
  }

  /**
   * Parse streaming response (NDJSON: one JSON object per line)
   */
  private async *parseStreamResponse(body: ReadableStream): AsyncGenerator<LLMStreamEvent> {
    // Shared newline framing lives in BaseApiClient.readStreamFrames;
    // this parser only maps NDJSON lines to LLM stream events.
    for await (const line of this.readStreamFrames(body, '\n')) {
      try {
        const data = JSON.parse(line);
        yield* this.parseStreamChunk(data);
        if (data.done) {
          // The final chunk carries prompt_eval_count/eval_count; when the
          // provider omitted them, still emit exactly one plain stop.
          if (data.prompt_eval_count === undefined) {
            yield { type: 'stop' };
          }
          return;
        }
      } catch (error) {
        logger.api.warn('Failed to parse Ollama chunk: ' + String(error));
      }
    }
  }

  /**
   * Parse single stream chunk
   */
  private *parseStreamChunk(data: Record<string, unknown>): Generator<LLMStreamEvent> {
    const message = data.message as Record<string, unknown> | undefined;

    // Text delta
    if (message?.content) {
      yield {
        type: 'text_delta',
        text: message.content as string,
      };
    }

    // Tool calls
    const rawToolCalls = message?.tool_calls as Array<Record<string, unknown>> | undefined;
    if (rawToolCalls && Array.isArray(rawToolCalls)) {
      for (const tc of rawToolCalls) {
        try {
          const fn = tc.function as Record<string, unknown> | undefined;
          const name = (fn?.name as string) || '';
          if (!name) {
            logger.api.warn('Skipping Ollama streamed tool call with missing function name');
            continue;
          }
          const toolCall: ToolCall = {
            id: (tc.id as string) || `tool_call_${Date.now()}`,
            toolName: name,
            input: (fn?.arguments as Record<string, unknown>) || {},
            status: 'completed',
          };

          yield {
            type: 'tool_use',
            toolCall,
          };
        } catch (error) {
          logger.api.warn('Failed to parse Ollama tool call: ' + String(error));
        }
      }
    }

    // Usage (only in final chunk)
    if (data.done && data.prompt_eval_count !== undefined) {
      yield {
        type: 'stop',
        usage: {
          inputTokens: (data.prompt_eval_count as number) || 0,
          outputTokens: (data.eval_count as number) || 0,
          totalTokens: ((data.prompt_eval_count as number) || 0) + ((data.eval_count as number) || 0),
        },
      };
    }
  }

  /**
   * M8: Ollama-specific classification ahead of the shared rules. The string
   * array expresses the AND-semantics of the original model-not-found check.
   */
  protected errorRules(): Array<{ match: RegExp | string[]; status?: number; message: string }> {
    return [
      {
        match: /ECONNREFUSED|fetch failed/,
        message: `Cannot connect to Ollama at ${this.baseUrl}. Is Ollama running?`,
      },
      {
        match: ['model', 'not found'],
        status: 404,
        message: `Model '${this.model}' not found. Run 'ollama pull ${this.model}' first`,
      },
      ...super.errorRules(),
    ];
  }
}
