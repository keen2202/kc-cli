// MCP module public API

export { MCPClientManager } from './client-manager.js';
export { convertMCPTool } from './tool-bridge.js';
export { loadMCPConfig } from './config-loader.js';
export type { LoadedMCPConfig, MCPServerOrigin } from './config-loader.js';
export { MCPServerConfigSchema, MCPConfigSchema } from './schema.js';
export { evaluateTrust, trustServer, isTrusted } from './trust-store.js';
export type { TrustDecision, TrustRecord } from './trust-store.js';
export type {
  MCPServerConfig,
  MCPConfig,
  MCPTool,
  MCPToolResult,
  MCPInitializeResult,
  MCPConnectionStatus,
  TransportType,
} from './types.js';
