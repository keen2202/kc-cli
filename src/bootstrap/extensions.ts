import chalk from 'chalk';
import type { Config } from './config.js';
import { getState, updateState } from './state.js';
import { profileCheckpoint } from './profiler.js';
import { toolRegistry } from '../tools.js';
import { logger } from '../services/infra/index.js';
import { getErrorMessage } from '../utils/errors.js';
import { redactTruncated } from '../utils/redact.js';
import { withTimeout } from '../utils/async-helpers.js';
import type { PluginManager } from '../plugins/plugin-manager.js';
import {
  MCPClientManager,
  convertMCPTool,
  loadMCPConfig,
  evaluateTrust,
  type MCPServerConfig,
  type LoadedMCPConfig,
} from '../mcp/index.js';

function emitMcpServerUnavailable(serverId: string, reason: string): void {
  logger.mcp.warn('MCP server unavailable', { serverId, reason });
  try {
    // @global-state Reconnect callbacks append to the session status shown in the UI.
    const current = getState().unavailableMcpServers ?? [];
    updateState({
      unavailableMcpServers: [...current, { serverId, reason, at: new Date().toISOString() }],
    });
  } catch {
    // State may be absent in narrow test harnesses — a lost status entry must
    // never crash the caller that is already handling a failed connection.
  }
}

function createManager(): MCPClientManager {
  const manager = new MCPClientManager();
  manager.setServerUnavailableHandler(emitMcpServerUnavailable);
  return manager;
}

function registerConnectedTools(manager: MCPClientManager, serverId: string): number {
  const tools = manager.getServerTools(serverId);
  for (const tool of tools) toolRegistry.registerMCPTool(convertMCPTool(tool, serverId, manager));
  return tools.length;
}

function connectConfiguredServers(
  manager: MCPClientManager,
  servers: LoadedMCPConfig['servers'],
  connectionTimeout: number,
  verbose: boolean,
): void {
  const connectionPromises = Object.entries(servers).map(
    async ([serverId, serverConfig]) => {
      try {
        await withTimeout(
          manager.connect(serverId, serverConfig),
          connectionTimeout,
          `Connection timeout after ${connectionTimeout / 1000}s`,
        );
        const toolCount = registerConnectedTools(manager, serverId);
        if (verbose) {
          console.log(chalk.gray(`  MCP: ${serverId} (${toolCount} tools)`));
        }
        return { serverId, success: true, toolCount };
      } catch (error) {
        // M9a: routed through logger (was console.warn), redacted.
        logger.mcp.warn(
          `MCP server "${serverId}" failed to connect`,
          { serverId, reason: redactTruncated(getErrorMessage(error)) },
        );
        return { serverId, success: false, error };
      }
    },
  );

  void Promise.allSettled(connectionPromises).then(results => {
    const succeeded = results.filter(
      r => r.status === 'fulfilled' && r.value.success,
    ).length;
    const failed = results.length - succeeded;
    if (failed > 0) {
      logger.mcp.warn('MCP connection summary', { succeeded, failed });
    }
  });
}

async function loadConfiguredServers(config: Config, cwd: string, verbose: boolean, interactive: boolean) {
  let manager: MCPClientManager | null = null;
  let loaded: LoadedMCPConfig | null = null;
  try {
    loaded = await loadMCPConfig(cwd);
    // Trust gate (round4 §2-S6): a project-scoped `.mcp.json` ships with the
    // repository, so its `command` is an arbitrary process a clone can ask
    // us to run. Those servers need an explicit approval; user-global ones
    // (`~/.kc-cli/mcp.json`) were written by the user and are not gated.
    const projectServerNames = Object.entries(loaded.origins)
      .filter(([, origin]) => origin === 'project')
      .map(([name]) => name);

    if (projectServerNames.length > 0) {
      const decision = evaluateTrust(projectServerNames, cwd, {
        interactive,
      });
      for (const name of decision.pending) {
        delete loaded.servers[name];
        delete loaded.origins[name];
      }
      if (decision.pending.length > 0) {
        logger.mcp.warn('[MCP] project servers held pending approval', {
          pending: decision.pending,
          projectDir: cwd,
        });
        console.warn(
          chalk.yellow(
            `\n⚠ MCP: ${decision.pending.length} project server(s) not started ` +
              `(untrusted .mcp.json): ${decision.pending.join(', ')}\n` +
              `  Approve with: kc mcp trust <name>   (in ${cwd})`,
          ),
        );
      }
    }
    if (Object.keys(loaded.servers).length > 0) {
      manager = createManager();
      connectConfiguredServers(manager, loaded.servers, config.mcp?.connectionTimeoutMs ?? 10_000, verbose);
    }
  } catch (error) {
    logger.mcp.error('Suppressed error during MCP init', { reason: redactTruncated(getErrorMessage(error)) });
  }
  return { manager, loaded };
}

async function loadPlugins(cwd: string, verbose: boolean): Promise<PluginManager | null> {
  let pluginManager: PluginManager | null = null;
  try {
    const { PluginManager } = await import('../plugins/index.js');
    pluginManager = new PluginManager();
    await pluginManager.loadAll(cwd);
    await pluginManager.initAll();
    const pluginTools = pluginManager.getPluginTools();
    for (const tool of pluginTools) {
      toolRegistry.registerPluginTool(tool);
    }
    if (verbose && pluginTools.length > 0) {
      console.log(chalk.gray(`  Plugins: ${pluginTools.length} tool(s) loaded`));
    }
  } catch (_err) {
    logger.plugins.error('Suppressed error during plugin init', { reason: redactTruncated(getErrorMessage(_err)) });
  }
  return pluginManager;
}

async function connectPluginServers(
  plugins: PluginManager,
  existing: MCPClientManager | null,
  loaded: LoadedMCPConfig | null,
  cwd: string,
  verbose: boolean,
): Promise<MCPClientManager | null> {
  const pluginServers = plugins.getPluginMCPServers();
  if (pluginServers.length === 0) return existing;
  const manager = existing ?? createManager();
  const mcpConfig = loaded ?? await loadMCPConfig(cwd);
  for (const server of pluginServers) {
    const serverId = server.serverId;
    if (mcpConfig.servers[serverId]) {
      if (verbose) console.log(chalk.gray(`  MCP: ${serverId} (plugin) skipped — overridden by config`));
      continue;
    }
    const serverConfig: MCPServerConfig = {
      type: 'stdio',
      command: server.command,
      args: server.args,
      env: server.env,
    };
    try {
      await manager.connect(serverId, serverConfig);
      const toolCount = registerConnectedTools(manager, serverId);
      if (verbose) console.log(chalk.gray(`  MCP: ${serverId} (plugin, ${toolCount} tools)`));
    } catch (error) {
      logger.mcp.warn(`Plugin MCP server "${serverId}" failed to connect`, {
        serverId, reason: redactTruncated(getErrorMessage(error)),
      });
    }
  }
  return manager;
}

export async function initializeExtensions(
  config: Config,
  options: { cwd: string; verbose: boolean; bareMode: boolean; interactive: boolean },
) {
  const { cwd, verbose, bareMode, interactive } = options;
  const configured = bareMode
    ? { manager: null, loaded: null }
    : await loadConfiguredServers(config, cwd, verbose, interactive);
  profileCheckpoint('mcp_initialized');
  const pluginManager = bareMode ? null : await loadPlugins(cwd, verbose);
  profileCheckpoint('plugins_initialized');
  const mcpManager = pluginManager
    ? await connectPluginServers(pluginManager, configured.manager, configured.loaded, cwd, verbose)
    : configured.manager;
  profileCheckpoint('plugin_mcp_initialized');
  return { mcpManager, pluginManager };
}
