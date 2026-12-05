// Tool registry and assembly

import { logger } from './services/infra/index.js';
import { toolRegistry } from './tools/registry-store.js';

// Import eagerly-loaded tools statically (CRITICAL + HIGH priority)
// These are always needed and benefit from static analysis / tree-shaking.

// Core tools (CRITICAL)
import { tool as BashTool } from './tools/BashTool/index.js';
import { tool as FileReadTool } from './tools/FileReadTool/index.js';
// HIGH priority
import { tool as FileWriteTool } from './tools/FileWriteTool/index.js';
import { tool as WebSearchTool } from './tools/WebSearchTool/index.js';
import { tool as FileEditTool } from './tools/FileEditTool/index.js';
import { tool as FileRestoreTool } from './tools/FileRestoreTool/index.js';
import { tool as GrepTool } from './tools/GrepTool/index.js';
import { tool as GlobTool } from './tools/GlobTool/index.js';
import { tool as WebFetchTool } from './tools/WebFetchTool/index.js';
import { tool as GitTool } from './tools/GitTool/index.js';
import { tool as RunTool } from './tools/RunTool/index.js';
// MEDIUM / LOW / DEFERRED — entries are lightweight after the lazy split;
// heavy runtimes (better-sqlite3, orchestrator, LSP clients) live in impl
// modules loaded on first call.
import { tool as SqlTool } from './tools/SqlTool/index.js';
import { tool as DockerTool } from './tools/DockerTool/index.js';
import { tool as MonitorTool } from './tools/MonitorTool/index.js';
import { tool as ConfigTool } from './tools/ConfigTool/index.js';
import { tool as TodoWriteTool } from './tools/TodoWriteTool/index.js';
import { tool as TaskCreateTool } from './tools/TaskCreateTool/index.js';
import { tool as TaskGetTool } from './tools/TaskGetTool/index.js';
import { tool as AskUserTool } from './tools/AskUserTool/index.js';
import { tool as AgentTool } from './tools/AgentTool/index.js';
import { tool as DeployTool } from './tools/DeployTool/index.js';
import { tool as TeamCreateTool } from './orchestrator/team-create-tool.js';
import { tool as LSPTool } from './lsp/tool.js';

export { toolRegistry };

/**
 * Register all built-in tools.
 * All built-in tools register eagerly; heavy runtimes are split into impl
 * modules loaded on first call.
 */
export async function registerBuiltInTools(): Promise<void> {
  const eagerTools = [
    // CRITICAL
    BashTool, FileReadTool,
    // HIGH
    FileWriteTool, WebSearchTool, FileEditTool, FileRestoreTool, GrepTool, GlobTool,
    WebFetchTool, GitTool, RunTool,
    // MEDIUM
    SqlTool, DockerTool, MonitorTool, ConfigTool,
    // LOW
    TodoWriteTool, TaskCreateTool, TaskGetTool, AskUserTool,
    // DEFERRED
    AgentTool, DeployTool, TeamCreateTool, LSPTool,
  ];

  for (const tool of eagerTools) {
    try {
      toolRegistry.registerTool(tool);
    } catch (error) {
      logger.tools.warn(`Warning: Failed to register tool ${tool.name}: ` + String(error));
    }
  }
}
