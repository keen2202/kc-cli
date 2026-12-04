import type { ToolDefinition, ToolUseContext } from '../tools/protocol.js';
import type { ChatMessage } from '../core/conversation.js';
import type { IMAdapter } from '../im/protocol.js';

export interface PluginHooks {
  preToolUse?: (toolName: string, input: Record<string, unknown>, context: ToolUseContext) => Promise<Record<string, unknown> | null>;
  postToolUse?: (toolName: string, input: Record<string, unknown>, result: unknown, context: ToolUseContext) => Promise<unknown | null>;
  postTurn?: (messages: unknown[]) => Promise<void>;
  preTurn?: (messages: ChatMessage[], context: ToolUseContext) => Promise<ChatMessage[] | null>;
  onError?: (error: Error, context: ToolUseContext) => Promise<Error | null>;
}

export interface PluginPermissionRule {
  toolPattern: string;      // e.g., "Bash", "FileWrite", "*"
  contentPattern?: string;  // e.g., "rm -rf *", "*.env"
  behavior: 'allow' | 'deny' | 'ask';
  priority: number;
}

export interface PluginMCPConfig {
  serverId: string;
  command: string;
  args?: string[];
  env?: Record<string, string>;
}

export interface Plugin {
  name: string;
  version: string;
  description?: string;
  tools?: ToolDefinition[];
  hooks?: PluginHooks;
  permissionRules?: PluginPermissionRule[];
  mcpServers?: PluginMCPConfig[];
  imAdapters?: IMAdapter[];
  onInit?(): Promise<void>;
  onShutdown?(): Promise<void>;
}

export interface PluginManifest {
  name: string;
  version: string;
  description?: string;
  main: string;
  kcPlugin?: boolean;
  /** Integrity hash (SHA-256) of the plugin entry file. Required in production mode. */
  integrity?: string;
}

export type PluginStatus = 'loaded' | 'initialized' | 'error' | 'disabled';
