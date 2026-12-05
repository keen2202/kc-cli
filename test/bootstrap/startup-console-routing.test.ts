import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Bootstrap } from '../../src/bootstrap/Bootstrap';
import { ConfigSchema, loadConfig } from '../../src/bootstrap/config';
import { resetState } from '../../src/bootstrap/state';
import { logger } from '../../src/services/infra/logger';
import type { QueryEngineConfig } from '../../src/query/protocol';

const mocks = vi.hoisted(() => ({
  loadMCPConfig: vi.fn(),
  connect: vi.fn(),
  tools: vi.fn(() => []),
  registerMCPTool: vi.fn(),
  pluginServers: vi.fn(),
  loadPlugins: vi.fn(),
  startIM: vi.fn(),
  engines: vi.fn(),
}));

vi.mock('../../src/bootstrap/config', async (original) => ({
  ...await original<typeof import('../../src/bootstrap/config')>(), loadConfig: vi.fn(),
}));
vi.mock('../../src/mcp/index', async (original) => ({
  ...await original<typeof import('../../src/mcp/index')>(),
  loadMCPConfig: mocks.loadMCPConfig,
  MCPClientManager: class {
    connect = mocks.connect;
    getServerTools = mocks.tools;
    setServerUnavailableHandler() {}
  },
}));
vi.mock('../../src/tools', () => ({
  registerBuiltInTools: vi.fn(),
  toolRegistry: { getAllTools: () => [], getTool: vi.fn(), registerMCPTool: mocks.registerMCPTool },
}));
vi.mock('../../src/plugins/index', () => ({
  PluginManager: class {
    loadAll = mocks.loadPlugins;
    initAll() {}
    getPluginTools() { return []; }
    getPluginMCPServers = mocks.pluginServers;
    getPluginIMAdapters() { return []; }
  },
}));
vi.mock('../../src/query/QueryEngine', () => ({
  QueryEngine: class {
    constructor(config: QueryEngineConfig) { mocks.engines(config); }
  },
}));
vi.mock('../../src/im/im-bridge', () => ({
  IMBridge: class {
    constructor(_config: unknown, private engine: () => Promise<unknown>) {}
    async startAll() { await this.engine(); await mocks.startIM(); }
  },
}));

function compose(im = false, verbose = false) {
  return new Bootstrap({
    cwd: process.cwd(), verbose, bareMode: false, printMode: true,
    maxTurns: 9, maxBudgetUsd: 1, permissionMode: 'default', im,
  }).compose();
}

describe('extension and engine startup', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.mocked(loadConfig).mockResolvedValue({ config: ConfigSchema.parse({}), layers: [] });
    mocks.loadMCPConfig.mockResolvedValue({ servers: {}, origins: {} });
    mocks.tools.mockReturnValue([]);
    mocks.pluginServers.mockReturnValue([]);
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });
  afterEach(() => { vi.restoreAllMocks(); resetState(); });

  it('returns before configured connections finish and waits for plugin connections', async () => {
    const configured = Promise.withResolvers<void>();
    const plugin = Promise.withResolvers<void>();
    mocks.loadMCPConfig.mockResolvedValue({
      servers: { shared: { type: 'stdio', command: 'configured' } }, origins: { shared: 'user' },
    });
    mocks.pluginServers.mockReturnValue([
      { serverId: 'shared', command: 'overridden' }, { serverId: 'extension', command: 'extension' },
    ]);
    mocks.connect.mockImplementation((id) => id === 'shared' ? configured.promise : plugin.promise);
    const result = compose(false, true);
    await vi.waitFor(() => expect(mocks.connect).toHaveBeenCalledTimes(2));
    expect(mocks.engines).not.toHaveBeenCalled();
    plugin.resolve();
    try {
      await result;
      expect(mocks.connect.mock.calls.map(([id, config]) => [id, config.command]))
        .toEqual([['shared', 'configured'], ['extension', 'extension']]);
      expect(mocks.tools.mock.calls).toEqual([['extension']]);
    } finally {
      configured.resolve();
    }
    await vi.waitFor(() => expect(mocks.tools.mock.calls).toContainEqual(['shared']));
    expect(console.log).toHaveBeenCalledWith(expect.stringContaining('shared (0 tools)'));
  });

  it('logs startup failures while continuing normal non-verbose startup', async () => {
    const warn = vi.spyOn(logger.mcp, 'warn');
    const pluginError = vi.spyOn(logger.plugins, 'error');
    mocks.loadMCPConfig.mockResolvedValue({
      servers: { broken: { command: 'fixture' } }, origins: { broken: 'user' },
    });
    mocks.connect.mockRejectedValue(new Error('offline token=fixture'));
    mocks.loadPlugins.mockRejectedValue(new Error('plugin unavailable'));
    await compose();
    expect(warn).toHaveBeenCalledWith('MCP server "broken" failed to connect', {
      serverId: 'broken', reason: 'offline [REDACTED]',
    });
    expect(pluginError).toHaveBeenCalledWith('Suppressed error during plugin init', { reason: 'plugin unavailable' });
    expect(console.log).not.toHaveBeenCalled();
    expect(mocks.engines).toHaveBeenCalledOnce();
  });

  it('retains logging and CLI startup when the configuration load, plugin connection or IM startup fails', async () => {
    const mcpError = vi.spyOn(logger.mcp, 'error');
    const mcpWarn = vi.spyOn(logger.mcp, 'warn');
    const imError = vi.spyOn(logger.services, 'error');
    mocks.loadMCPConfig.mockRejectedValueOnce(new Error('cannot read file'));
    mocks.pluginServers.mockReturnValue([{ serverId: 'extension', command: 'extension' }]);
    mocks.connect.mockRejectedValue(new Error('offline'));
    mocks.startIM.mockRejectedValue(new Error('adapter failed'));
    await compose(true);
    expect(mcpError).toHaveBeenCalledWith('Suppressed error during MCP init', { reason: 'cannot read file' });
    expect(mcpWarn).toHaveBeenCalledWith('Plugin MCP server "extension" failed to connect', {
      serverId: 'extension', reason: 'offline',
    });
    expect(imError).toHaveBeenCalledWith('IM bridge failed to start: adapter failed');
    expect(console.log).not.toHaveBeenCalled();
    expect(mocks.engines).toHaveBeenCalledTimes(2);
  });

  it('keeps shared engine options consistent and the eager job ledger specific to the CLI', async () => {
    await compose(true);
    const [im, cli] = mocks.engines.mock.calls.map(([options]) => options);
    expect(im).toMatchObject({ maxTurns: 9, maxBudgetUsd: 1 });
    expect(cli).toMatchObject({ ...im, eagerJobLedger: true });
    expect(im).not.toHaveProperty('eagerJobLedger');
  });
});
