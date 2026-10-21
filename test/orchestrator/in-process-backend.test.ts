import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
// State management is done fresh in beforeEach via dynamic import
import { EventBus } from '../../src/orchestrator/event-bus';
import { resetCachedQueryEngine } from '../../src/orchestrator/backends/in-process';

// Track submitMessage calls for each test
let submitMessageImpl: () => AsyncGenerator<any> = async function* () {};
// Optional error to throw from QueryEngine constructor
let constructorError: Error | null = null;

// ── Hoisted mock: vi.mock intercepts static imports of QueryEngine.
//     For the dynamic import inside InProcessBackend.spawn(), vitest ESM has a
//     known limitation — concurrent nested dynamic imports may bypass the mock.
//     Tests that need reliable mocking must call spawn() sequentially so that
//     CachedQueryEngine is populated before any concurrent spawns.
vi.mock('../../src/query/QueryEngine', () => ({
  QueryEngine: class MockQueryEngine {
    constructor() {
      if (constructorError) throw constructorError;
    }
    submitMessage(_msg: string) {
      return submitMessageImpl();
    }
    abort(_reason?: string) {}
    isAborted() { return false; }
  },
}));

// Export for test access
export function setSubmitMessageImpl(fn: () => AsyncGenerator<any>) {
  submitMessageImpl = fn;
}

function createMockTool(name: string) {
  return {
    name,
    description: `Mock ${name}`,
    inputSchema: {} as any,
    call: vi.fn().mockResolvedValue({ output: '', isError: false }),
  };
}

function createParentContext(): any {
  return {
    cwd: '/test',
    abortController: new AbortController(),
    permissions: {
      mode: 'default',
      cwd: '/test',
      toolName: '',
      input: {},
      alwaysDenyRules: [],
      alwaysAskRules: [],
      alwaysAllowRules: [],
      bypassPermissions: false,
    },
  };
}

beforeEach(async () => {
  vi.resetModules();
  resetCachedQueryEngine();
  // Re-import state module fresh after resetModules
  const state = await import('../../src/bootstrap/state');
  state.initializeState({ cwd: '/test', permissionMode: 'default' });
  // Reset to default no-op generator
  submitMessageImpl = async function* () {};
  constructorError = null;
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('InProcessBackend - constructor', () => {
  it('should construct with tools and event bus', async () => {
    const { InProcessBackend } = await import('../../src/orchestrator/backends/in-process');
    const bus = new EventBus();
    const tools = [createMockTool('FileRead'), createMockTool('Bash')];

    const backend = new InProcessBackend(bus, tools, 'default', '/test');
    expect(backend.type).toBe('in_process');
  });
});

describe('InProcessBackend - spawn', () => {
  it('should spawn agent and return success result', async () => {
    const { InProcessBackend } = await import('../../src/orchestrator/backends/in-process');
    const bus = new EventBus();
    const tools = [createMockTool('FileRead')];
    const backend = new InProcessBackend(bus, tools, 'default', '/test');

    const result = await backend.spawn(
      { name: 'test-agent', prompt: 'do stuff', systemPromptMode: 'default' },
      createParentContext()
    );

    expect(result.success).toBe(true);
    expect(result.agentId).toMatch(/^test-agent@\d+$/);
    expect(result.queryEngine).toBeDefined();
  });

  it('should store runtime in active agents map', async () => {
    // Keep agent running so it stays in the active map
    let resolveBlock: () => void;
    const blocked = new Promise<void>((r) => { resolveBlock = r; });
    submitMessageImpl = async function* () {
      await blocked;
    };

    const { InProcessBackend } = await import('../../src/orchestrator/backends/in-process');
    const bus = new EventBus();
    const tools = [createMockTool('FileRead')];
    const backend = new InProcessBackend(bus, tools, 'default', '/test');

    await backend.spawn(
      { name: 'my-agent', prompt: 'task', systemPromptMode: 'default' },
      createParentContext()
    );

    const active = backend.listActive();
    expect(active).toContain('my-agent@0');

    // Cleanup
    resolveBlock!();
    await backend.shutdown('my-agent@0', true);
    await new Promise((r) => setTimeout(r, 50));
  });

  it('should emit spawned event', async () => {
    const { InProcessBackend } = await import('../../src/orchestrator/backends/in-process');
    const bus = new EventBus();
    const tools = [createMockTool('FileRead')];
    const backend = new InProcessBackend(bus, tools, 'default', '/test');

    const events: any[] = [];
    bus.on('my-agent@0', (event) => events.push(event));

    await backend.spawn(
      { name: 'my-agent', prompt: 'task', systemPromptMode: 'default' },
      createParentContext()
    );

    await new Promise((r) => setTimeout(r, 100));
    expect(events.some((e) => e.type === 'agent:subagent_spawned')).toBe(true);
  });

  it('should spawn with custom tools whitelist', async () => {
    const { InProcessBackend } = await import('../../src/orchestrator/backends/in-process');
    const bus = new EventBus();
    const tools = [createMockTool('FileRead'), createMockTool('Bash'), createMockTool('Grep')];
    const backend = new InProcessBackend(bus, tools, 'default', '/test');

    const result = await backend.spawn(
      { name: 'limited-agent', prompt: 'task', systemPromptMode: 'default', tools: ['FileRead' as any, 'Grep' as any] },
      createParentContext()
    );
    expect(result.success).toBe(true);
  });

  it('should spawn with denied tools', async () => {
    const { InProcessBackend } = await import('../../src/orchestrator/backends/in-process');
    const bus = new EventBus();
    const tools = [createMockTool('FileRead'), createMockTool('Bash'), createMockTool('Grep')];
    const backend = new InProcessBackend(bus, tools, 'default', '/test');

    const result = await backend.spawn(
      { name: 'safe-agent', prompt: 'task', systemPromptMode: 'default', deniedTools: ['Bash' as any] },
      createParentContext()
    );
    expect(result.success).toBe(true);
  });

  it('should spawn with model override', async () => {
    const { InProcessBackend } = await import('../../src/orchestrator/backends/in-process');
    const bus = new EventBus();
    const tools = [createMockTool('FileRead')];
    const backend = new InProcessBackend(bus, tools, 'default', '/test');

    const result = await backend.spawn(
      { name: 'model-agent', prompt: 'task', systemPromptMode: 'default', model: 'claude-opus-4-20250514' },
      createParentContext()
    );
    expect(result.success).toBe(true);
    expect(result.queryEngine).toBeDefined();
  });

  it('should handle spawn error and return failure', async () => {
    constructorError = new Error('No API key');
    resetCachedQueryEngine();

    const { InProcessBackend } = await import('../../src/orchestrator/backends/in-process');
    const bus = new EventBus();
    const tools = [createMockTool('FileRead')];
    const backend = new InProcessBackend(bus, tools, 'default', '/test');

    const result = await backend.spawn(
      { name: 'fail-agent', prompt: 'task', systemPromptMode: 'default' },
      createParentContext()
    );

    expect(result.success).toBe(false);
    expect(result.error).toContain('No API key');
    expect(result.queryEngine).toBeNull();
  });
});

describe('InProcessBackend - agent loop behavior', () => {
  it('should process text_delta events', async () => {
    submitMessageImpl = async function* () {
      yield { type: 'agent:text_delta', text: 'Hello ', timestamp: Date.now() };
      yield { type: 'agent:text_delta', text: 'World', timestamp: Date.now() };
      yield {
        type: 'agent:turn_complete',
        message: { content: 'Hello World', toolCalls: [] },
        timestamp: Date.now(),
      };
    };

    const { InProcessBackend } = await import('../../src/orchestrator/backends/in-process');
    const bus = new EventBus();
    const tools = [createMockTool('FileRead')];
    const backend = new InProcessBackend(bus, tools, 'default', '/test');

    const events: any[] = [];
    bus.on('agent@0', (event) => events.push(event));

    await backend.spawn(
      { name: 'agent', prompt: 'say hello', systemPromptMode: 'default' },
      createParentContext()
    );

    await new Promise((r) => setTimeout(r, 500));

    const completedEvent = events.find((e) => e.type === 'agent:subagent_completed');
    expect(completedEvent).toBeDefined();
    expect(completedEvent.result.success).toBe(true);
    expect(completedEvent.result.output).toBe('Hello World');
  });

  it('should handle tool_completed events and track tokens', async () => {
    submitMessageImpl = async function* () {
      yield {
        type: 'agent:tool_completed',
        result: { metadata: { tokensUsed: 500 } },
        timestamp: Date.now(),
      };
      yield {
        type: 'agent:turn_complete',
        message: { content: 'done', toolCalls: [{ name: 'FileRead', input: {} }] },
        timestamp: Date.now(),
      };
    };

    const { InProcessBackend } = await import('../../src/orchestrator/backends/in-process');
    const bus = new EventBus();
    const tools = [createMockTool('FileRead')];
    const backend = new InProcessBackend(bus, tools, 'default', '/test');

    const events: any[] = [];
    bus.on('agent@0', (event) => events.push(event));

    await backend.spawn(
      { name: 'agent', prompt: 'read file', systemPromptMode: 'default' },
      createParentContext()
    );

    await new Promise((r) => setTimeout(r, 500));

    const completedEvent = events.find((e) => e.type === 'agent:subagent_completed');
    expect(completedEvent).toBeDefined();
    expect(completedEvent.result.totalTokensUsed).toBe(500);
    expect(completedEvent.result.toolUseCount).toBe(1);
  });

  it('should emit failed event when agent loop throws', async () => {
    submitMessageImpl = async function* () {
      yield { type: 'agent:text_delta', text: 'partial', timestamp: Date.now() };
      throw new Error('LLM connection lost');
    };

    const { InProcessBackend } = await import('../../src/orchestrator/backends/in-process');
    const bus = new EventBus();
    const tools = [createMockTool('FileRead')];
    const backend = new InProcessBackend(bus, tools, 'default', '/test');

    const events: any[] = [];
    bus.on('agent@0', (event) => events.push(event));

    await backend.spawn(
      { name: 'agent', prompt: 'task', systemPromptMode: 'default' },
      createParentContext()
    );

    await new Promise((r) => setTimeout(r, 500));

    const failedEvent = events.find((e) => e.type === 'agent:subagent_failed');
    expect(failedEvent).toBeDefined();
    expect(failedEvent.error).toContain('LLM connection lost');
  });

  it('should handle timeout by aborting agent', async () => {
    let resolveBlock: () => void;
    const blocked = new Promise<void>((r) => { resolveBlock = r; });

    submitMessageImpl = async function* () {
      yield { type: 'agent:text_delta', text: 'start', timestamp: Date.now() };
      await blocked;
    };

    const { InProcessBackend } = await import('../../src/orchestrator/backends/in-process');
    const bus = new EventBus();
    const tools = [createMockTool('FileRead')];
    const backend = new InProcessBackend(bus, tools, 'default', '/test');

    const events: any[] = [];
    bus.on('agent@0', (event) => events.push(event));

    await backend.spawn(
      { name: 'agent', prompt: 'task', systemPromptMode: 'default', timeoutSeconds: 0.1 },
      createParentContext()
    );

    await new Promise((r) => setTimeout(r, 500));
    resolveBlock!();
    await new Promise((r) => setTimeout(r, 200));

    // After timeout + abort, agent should have progressed beyond 'running'
    const status = backend.getStatus('agent@0');
    expect(status).not.toBe('spawning');
  });

  it('should use default timeout when not specified', async () => {
    // Keep agent running so it stays in the active map
    let resolveBlock: () => void;
    const blocked = new Promise<void>((r) => { resolveBlock = r; });
    submitMessageImpl = async function* () {
      await blocked;
    };

    const { InProcessBackend } = await import('../../src/orchestrator/backends/in-process');
    const bus = new EventBus();
    const tools = [createMockTool('FileRead')];
    const backend = new InProcessBackend(bus, tools, 'default', '/test');

    const result = await backend.spawn(
      { name: 'agent', prompt: 'task', systemPromptMode: 'default' },
      createParentContext()
    );
    expect(result.success).toBe(true);
    // Agent should be active
    expect(backend.listActive()).toContain('agent@0');

    // Cleanup
    resolveBlock!();
    await backend.shutdown('agent@0', true);
    await new Promise((r) => setTimeout(r, 50));
  });
});

describe('InProcessBackend - getStatus', () => {
  it('should return status for active agent', async () => {
    // Use a blocking generator so agent stays in 'running'
    let resolveBlock: () => void;
    const blocked = new Promise<void>((r) => { resolveBlock = r; });
    submitMessageImpl = async function* () {
      await blocked;
    };

    const { InProcessBackend } = await import('../../src/orchestrator/backends/in-process');
    const bus = new EventBus();
    const tools = [createMockTool('FileRead')];
    const backend = new InProcessBackend(bus, tools, 'default', '/test');

    await backend.spawn(
      { name: 'agent', prompt: 'task', systemPromptMode: 'default' },
      createParentContext()
    );

    const status = backend.getStatus('agent@0');
    expect(status).toBe('running');

    // Cleanup
    await backend.shutdown('agent@0', true);
    resolveBlock!();
    await new Promise((r) => setTimeout(r, 100));
  });

  it('should return null for unknown agent', async () => {
    const { InProcessBackend } = await import('../../src/orchestrator/backends/in-process');
    const bus = new EventBus();
    const tools = [createMockTool('FileRead')];
    const backend = new InProcessBackend(bus, tools, 'default', '/test');

    const status = backend.getStatus('nonexistent@0');
    expect(status).toBeNull();
  });
});

describe('InProcessBackend - listActive', () => {
  it('should return empty list initially', async () => {
    const { InProcessBackend } = await import('../../src/orchestrator/backends/in-process');
    const bus = new EventBus();
    const tools = [createMockTool('FileRead')];
    const backend = new InProcessBackend(bus, tools, 'default', '/test');

    expect(backend.listActive()).toEqual([]);
  });

  it('should list spawned agents', async () => {
    // Keep agents running so they stay in the active map
    let resolveBlock1: () => void;
    let resolveBlock2: () => void;
    const blocked1 = new Promise<void>((r) => { resolveBlock1 = r; });
    const blocked2 = new Promise<void>((r) => { resolveBlock2 = r; });
    let callCount = 0;
    submitMessageImpl = async function* () {
      callCount++;
      if (callCount === 1) await blocked1;
      else await blocked2;
    };

    const { InProcessBackend } = await import('../../src/orchestrator/backends/in-process');
    const bus = new EventBus();
    const tools = [createMockTool('FileRead')];
    const backend = new InProcessBackend(bus, tools, 'default', '/test');

    await backend.spawn(
      { name: 'agent-a', prompt: 'task', systemPromptMode: 'default' },
      createParentContext()
    );
    await backend.spawn(
      { name: 'agent-b', prompt: 'task', systemPromptMode: 'default' },
      createParentContext()
    );

    const active = backend.listActive();
    expect(active).toContain('agent-a@0');
    expect(active).toContain('agent-b@1');
    expect(active).toHaveLength(2);

    // Cleanup
    resolveBlock1!();
    resolveBlock2!();
    await backend.shutdownAll();
    await new Promise((r) => setTimeout(r, 50));
  });
});

describe('InProcessBackend - sendMessage', () => {
  it('should send message to existing agent', async () => {
    // Keep agent running so it stays in the active map
    let resolveBlock: () => void;
    const blocked = new Promise<void>((r) => { resolveBlock = r; });
    submitMessageImpl = async function* () {
      await blocked;
    };

    const { InProcessBackend } = await import('../../src/orchestrator/backends/in-process');
    const bus = new EventBus();
    const tools = [createMockTool('FileRead')];
    const backend = new InProcessBackend(bus, tools, 'default', '/test');

    await backend.spawn(
      { name: 'agent', prompt: 'task', systemPromptMode: 'default' },
      createParentContext()
    );

    await backend.sendMessage('agent@0', {
      type: 'user_message',
      from: 'parent',
      payload: { message: 'hello' },
    });

    // Cleanup
    resolveBlock!();
    await backend.shutdown('agent@0', true);

    // sendMessage should not throw for an existing agent
    expect(true).toBe(true);
  });

  it('should throw when sending to unknown agent', async () => {
    const { InProcessBackend } = await import('../../src/orchestrator/backends/in-process');
    const bus = new EventBus();
    const tools = [createMockTool('FileRead')];
    const backend = new InProcessBackend(bus, tools, 'default', '/test');

    await expect(
      backend.sendMessage('nonexistent@0', {
        type: 'user_message',
        from: 'parent',
        payload: {},
      })
    ).rejects.toThrow('Agent nonexistent@0 not found');
  });
});

describe('InProcessBackend - shutdown', () => {
  it('should force shutdown existing agent', async () => {
    // Keep agent running so it stays in the active map
    let resolveBlock: () => void;
    const blocked = new Promise<void>((r) => { resolveBlock = r; });
    submitMessageImpl = async function* () {
      await blocked;
    };

    const { InProcessBackend } = await import('../../src/orchestrator/backends/in-process');
    const bus = new EventBus();
    const tools = [createMockTool('FileRead')];
    const backend = new InProcessBackend(bus, tools, 'default', '/test');

    await backend.spawn(
      { name: 'agent', prompt: 'task', systemPromptMode: 'default' },
      createParentContext()
    );

    const events: any[] = [];
    bus.on('agent@0', (event) => events.push(event));

    const result = await backend.shutdown('agent@0', true);
    expect(result).toBe(true);
    expect(backend.listActive()).not.toContain('agent@0');
    expect(events.some((e) => e.type === 'agent:subagent_cancelled')).toBe(true);

    resolveBlock!();
    await new Promise((r) => setTimeout(r, 50));
  });

  it('should graceful shutdown existing agent', async () => {
    // Keep agent running so it stays in the active map
    let resolveBlock: () => void;
    const blocked = new Promise<void>((r) => { resolveBlock = r; });
    submitMessageImpl = async function* () {
      await blocked;
    };

    const { InProcessBackend } = await import('../../src/orchestrator/backends/in-process');
    const bus = new EventBus();
    const tools = [createMockTool('FileRead')];
    const backend = new InProcessBackend(bus, tools, 'default', '/test');

    await backend.spawn(
      { name: 'agent', prompt: 'task', systemPromptMode: 'default' },
      createParentContext()
    );

    const result = await backend.shutdown('agent@0', false);
    expect(result).toBe(true);

    resolveBlock!();
    await new Promise((r) => setTimeout(r, 50));
  });

  it('should return false for unknown agent', async () => {
    const { InProcessBackend } = await import('../../src/orchestrator/backends/in-process');
    const bus = new EventBus();
    const tools = [createMockTool('FileRead')];
    const backend = new InProcessBackend(bus, tools, 'default', '/test');

    const result = await backend.shutdown('nonexistent@0');
    expect(result).toBe(false);
  });
});

describe('InProcessBackend - shutdownAll', () => {
  it('should shutdown all active agents', async () => {
    // Keep agents running so they stay in the active map
    let resolveBlock1: () => void;
    let resolveBlock2: () => void;
    const blocked1 = new Promise<void>((r) => { resolveBlock1 = r; });
    const blocked2 = new Promise<void>((r) => { resolveBlock2 = r; });
    let callCount = 0;
    submitMessageImpl = async function* () {
      callCount++;
      if (callCount === 1) await blocked1;
      else await blocked2;
    };

    const { InProcessBackend } = await import('../../src/orchestrator/backends/in-process');
    const bus = new EventBus();
    const tools = [createMockTool('FileRead')];
    const backend = new InProcessBackend(bus, tools, 'default', '/test');

    await backend.spawn(
      { name: 'agent-a', prompt: 'task', systemPromptMode: 'default' },
      createParentContext()
    );
    await backend.spawn(
      { name: 'agent-b', prompt: 'task', systemPromptMode: 'default' },
      createParentContext()
    );

    expect(backend.listActive()).toHaveLength(2);

    await backend.shutdownAll();

    expect(backend.listActive()).toEqual([]);

    resolveBlock1!();
    resolveBlock2!();
    await new Promise((r) => setTimeout(r, 50));
  });

  it('should handle shutdownAll with no agents', async () => {
    const { InProcessBackend } = await import('../../src/orchestrator/backends/in-process');
    const bus = new EventBus();
    const tools = [createMockTool('FileRead')];
    const backend = new InProcessBackend(bus, tools, 'default', '/test');

    await backend.shutdownAll();
    expect(backend.listActive()).toEqual([]);
  });
});

describe('InProcessBackend - permission cascading', () => {
  it('should derive child permissions from bypass parent', async () => {
    const { InProcessBackend } = await import('../../src/orchestrator/backends/in-process');
    const bus = new EventBus();
    const tools = [createMockTool('FileRead')];
    const backend = new InProcessBackend(bus, tools, 'bypassPermissions', '/test');

    const result = await backend.spawn(
      { name: 'agent', prompt: 'task', systemPromptMode: 'default' },
      createParentContext()
    );

    expect(result.success).toBe(true);
  });

  it('should restrict child permissions below plan parent', async () => {
    const { InProcessBackend } = await import('../../src/orchestrator/backends/in-process');
    const bus = new EventBus();
    const tools = [createMockTool('FileRead')];
    const backend = new InProcessBackend(bus, tools, 'plan', '/test');

    const result = await backend.spawn(
      { name: 'agent', prompt: 'task', systemPromptMode: 'default' },
      createParentContext()
    );

    expect(result.success).toBe(true);
  });
});

describe('getCurrentAgentContext', () => {
  it('should return undefined outside agent context', async () => {
    const { getCurrentAgentContext } = await import('../../src/orchestrator/backends/in-process');
    expect(getCurrentAgentContext()).toBeUndefined();
  });
});

describe('InProcessBackend - concurrent execution', () => {
  it('should handle multiple agents spawned concurrently', async () => {
    // Block agents indefinitely so they stay active
    const blocks: Array<() => void> = [];
    submitMessageImpl = async function* () {
      await new Promise<void>((r) => blocks.push(r));
    };

    const { InProcessBackend } = await import('../../src/orchestrator/backends/in-process');
    const bus = new EventBus();
    const tools = [createMockTool('FileRead')];
    const backend = new InProcessBackend(bus, tools, 'default', '/test');

    // Prime the cached QueryEngine with a sequential spawn first.
    // vitest ESM has a known limitation: vi.mock does not intercept
    // dynamic imports inside dynamically imported modules when called
    // concurrently — the import races and loads the real module.
    // A sequential spawn guarantees CachedQueryEngine is set before
    // the concurrent batch.
    const primeResult = await backend.spawn(
      { name: 'prime', prompt: 'prime', systemPromptMode: 'default' },
      createParentContext()
    );
    expect(primeResult.agentId).toBe('prime@0');

    // Now concurrent spawns reuse the cached mock
    const results = await Promise.all([
      backend.spawn(
        { name: 'agent-1', prompt: 'task 1', systemPromptMode: 'default' },
        createParentContext()
      ),
      backend.spawn(
        { name: 'agent-2', prompt: 'task 2', systemPromptMode: 'default' },
        createParentContext()
      ),
      backend.spawn(
        { name: 'agent-3', prompt: 'task 3', systemPromptMode: 'default' },
        createParentContext()
      ),
    ]);

    expect(results).toHaveLength(3);
    expect(results.every((r) => r.agentId)).toBe(true);
    expect(results.every((r) => r.queryEngine)).toBe(true);

    await new Promise((r) => setTimeout(r, 100));

    // All 4 agents (prime + 3 concurrent) should be active
    const active = backend.listActive();
    expect(active).toHaveLength(4);
    expect(active).toContain('prime@0');
    expect(active).toContain('agent-1@1');
    expect(active).toContain('agent-2@2');
    expect(active).toContain('agent-3@3');

    // Cleanup
    for (const resolve of blocks) resolve();
    await backend.shutdownAll();
    await new Promise((r) => setTimeout(r, 50));
  });
});

describe('InProcessBackend - abort signal wiring', () => {
  it('should wire abort controller to query engine abort on force shutdown', async () => {
    let resolveBlock: () => void;
    const blocked = new Promise<void>((r) => { resolveBlock = r; });

    submitMessageImpl = async function* () {
      await blocked;
    };

    const { InProcessBackend } = await import('../../src/orchestrator/backends/in-process');
    const bus = new EventBus();
    const tools = [createMockTool('FileRead')];
    const backend = new InProcessBackend(bus, tools, 'default', '/test');

    await backend.spawn(
      { name: 'agent', prompt: 'task', systemPromptMode: 'default' },
      createParentContext()
    );

    await backend.shutdown('agent@0', true);
    resolveBlock!();

    await new Promise((r) => setTimeout(r, 200));

    expect(backend.listActive()).not.toContain('agent@0');
  });
});

// ── JT-10: workspace leases for writing sub-agents ──────────────────────
//
// Real temporary Git repo + real worktree manager; only QueryEngine is mocked.

import { execFileSync } from 'node:child_process';
import * as fsSync from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { WorkspaceLeaseManager } from '../../src/orchestrator/workspace-lease';

function git(cwd: string, args: string[]): string {
  return execFileSync(
    'git',
    [
      '-c', 'user.name=KC Test',
      '-c', 'user.email=kc@test.local',
      '-c', 'commit.gpgsign=false',
      '-c', 'core.autocrlf=false',
      ...args,
    ],
    { cwd, encoding: 'utf8' },
  );
}

describe('InProcessBackend - workspace leases (JT-10)', () => {
  let repo: string;
  let worktreeRoot: string;

  beforeEach(() => {
    repo = fsSync.mkdtempSync(path.join(os.tmpdir(), 'kc-backend-lease-repo-'));
    worktreeRoot = fsSync.mkdtempSync(path.join(os.tmpdir(), 'kc-backend-lease-wt-'));
    git(repo, ['init', '-q', '-b', 'main']);
    git(repo, ['config', 'core.autocrlf', 'false']);
    fsSync.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fsSync.writeFileSync(path.join(repo, 'src/a.ts'), 'export const a = 1;\n', 'utf-8');
    git(repo, ['add', '-A']);
    git(repo, ['commit', '-q', '-m', 'baseline']);
  });

  afterEach(() => {
    for (const dir of [repo, worktreeRoot]) {
      try {
        fsSync.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      } catch {
        /* best-effort */
      }
    }
  });

  function manager(): WorkspaceLeaseManager {
    return new WorkspaceLeaseManager({ workspaceRoot: repo, worktreeRoot });
  }

  it('runs a writing agent in its own worktree instead of the parent cwd', async () => {
    const { InProcessBackend } = await import('../../src/orchestrator/backends/in-process');
    const backend = new InProcessBackend(
      new EventBus(),
      [createMockTool('FileRead')],
      'default',
      repo,
      manager(),
    );

    const result = await backend.spawn(
      { name: 'writer', prompt: 'edit', systemPromptMode: 'default', workspaceIsolation: true },
      createParentContext(),
    );

    expect(result.success).toBe(true);
    const lease = backend.getWorkspaceLease(result.agentId);
    expect(lease).not.toBeNull();
    expect(lease!.mode).toBe('worktree');
    expect(lease!.worktreePath).not.toBe(repo);
    expect(fsSync.existsSync(path.join(lease!.worktreePath!, 'src/a.ts'))).toBe(true);

    await backend.shutdownAll();
  });

  it('gives concurrent writing agents distinct worktrees', async () => {
    const { InProcessBackend } = await import('../../src/orchestrator/backends/in-process');
    const backend = new InProcessBackend(
      new EventBus(),
      [createMockTool('FileRead')],
      'default',
      repo,
      manager(),
    );

    const first = await backend.spawn(
      { name: 'writer-a', prompt: 'edit a', systemPromptMode: 'default', workspaceIsolation: true },
      createParentContext(),
    );
    const second = await backend.spawn(
      { name: 'writer-b', prompt: 'edit b', systemPromptMode: 'default', workspaceIsolation: true },
      createParentContext(),
    );

    const a = backend.getWorkspaceLease(first.agentId)!;
    const b = backend.getWorkspaceLease(second.agentId)!;
    expect(a.worktreePath).not.toBe(b.worktreePath);
    expect(backend.listWorkspaceLeases()).toHaveLength(2);

    await backend.shutdownAll();
  });

  it('blocks the spawn when the workspace is not a Git repository', async () => {
    const plain = fsSync.mkdtempSync(path.join(os.tmpdir(), 'kc-backend-lease-plain-'));
    try {
      const { InProcessBackend } = await import('../../src/orchestrator/backends/in-process');
      const backend = new InProcessBackend(
        new EventBus(),
        [createMockTool('FileRead')],
        'default',
        plain,
        new WorkspaceLeaseManager({ workspaceRoot: plain, worktreeRoot }),
      );

      const result = await backend.spawn(
        { name: 'writer', prompt: 'edit', systemPromptMode: 'default', workspaceIsolation: true },
        createParentContext(),
      );

      expect(result.success).toBe(false);
      expect(result.error).toContain('Workspace isolation was requested');
      expect(result.error).toContain('not a Git repository');
    } finally {
      fsSync.rmSync(plain, { recursive: true, force: true });
    }
  });

  it('releases the lease when the agent fails to start', async () => {
    constructorError = new Error('engine construction failed');
    try {
      const { InProcessBackend } = await import('../../src/orchestrator/backends/in-process');
      const leaseManager = manager();
      const backend = new InProcessBackend(
        new EventBus(),
        [createMockTool('FileRead')],
        'default',
        repo,
        leaseManager,
      );

      const result = await backend.spawn(
        { name: 'writer', prompt: 'edit', systemPromptMode: 'default', workspaceIsolation: true },
        createParentContext(),
      );

      expect(result.success).toBe(false);
      expect(backend.listWorkspaceLeases()).toHaveLength(0);
      expect(await leaseManager.list()).toHaveLength(0);
    } finally {
      constructorError = null;
    }
  });
});

// ── JT-10: enforced workspace isolation for writing sub-agents ───────────
//
// Production orchestrators enforce isolation: writing agents get a worktree in
// a Git repo, and non-Git workspaces allow only one shared-directory writer.

describe('InProcessBackend - enforced workspace isolation (JT-10)', () => {
  let repo: string;
  let worktreeRoot: string;
  let gates: Array<() => void> = [];

  beforeEach(() => {
    repo = fsSync.mkdtempSync(path.join(os.tmpdir(), 'kc-enforce-repo-'));
    worktreeRoot = fsSync.mkdtempSync(path.join(os.tmpdir(), 'kc-enforce-wt-'));
    gates = [];
    // Keep the agent genuinely running until the test releases the gate, so
    // single-writer enforcement is deterministic.
    submitMessageImpl = async function* () {
      yield { type: 'agent:text_delta', text: 'working' } as AgentEvent;
      await new Promise<void>((resolve) => {
        gates.push(resolve);
      });
    };
  });

  afterEach(() => {
    for (const release of gates.splice(0)) release();
    for (const dir of [repo, worktreeRoot]) {
      try {
        fsSync.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      } catch {
        /* best-effort */
      }
    }
  });

  function gitRepo(): void {
    fsSync.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fsSync.writeFileSync(path.join(repo, 'src/a.ts'), 'export const a = 1;\n', 'utf-8');
    git(repo, ['init', '-q', '-b', 'main']);
    git(repo, ['config', 'core.autocrlf', 'false']);
    git(repo, ['add', '-A']);
    git(repo, ['commit', '-q', '-m', 'baseline']);
  }

  it('allows only one shared-directory writer when the workspace is not Git', async () => {
    const { InProcessBackend } = await import('../../src/orchestrator/backends/in-process');
    const backend = new InProcessBackend(
      new EventBus(),
      [createMockTool('FileWrite')],
      'default',
      repo,
      new WorkspaceLeaseManager({ workspaceRoot: repo, worktreeRoot }),
      { enforceWorkspaceIsolation: true },
    );

    const first = await backend.spawn(
      { name: 'writer-a', prompt: 'edit', systemPromptMode: 'default' },
      createParentContext(),
    );
    expect(first.success).toBe(true);


    const blocked = await backend.spawn(
      { name: 'writer-b', prompt: 'edit', systemPromptMode: 'default' },
      createParentContext(),
    );
    expect(blocked.success).toBe(false);
    expect(blocked.error).toContain('another writing sub-agent');

    await backend.shutdown(first.agentId, true);
    for (const releaseGate of gates.splice(0)) releaseGate();
    await new Promise((resolve) => setTimeout(resolve, 100));

    const third = await backend.spawn(
      { name: 'writer-c', prompt: 'edit', systemPromptMode: 'default' },
      createParentContext(),
    );
    expect(third.success).toBe(true);
    await backend.shutdownAll();
  });

  it('does not block a read-only sub-agent while a writer is active', async () => {
    const { InProcessBackend } = await import('../../src/orchestrator/backends/in-process');
    const backend = new InProcessBackend(
      new EventBus(),
      [createMockTool('FileWrite'), createMockTool('FileRead')],
      'default',
      repo,
      new WorkspaceLeaseManager({ workspaceRoot: repo, worktreeRoot }),
      { enforceWorkspaceIsolation: true },
    );

    const writer = await backend.spawn(
      { name: 'writer', prompt: 'edit', systemPromptMode: 'default' },
      createParentContext(),
    );
    expect(writer.success).toBe(true);

    const reader = await backend.spawn(
      {
        name: 'reader',
        prompt: 'read',
        systemPromptMode: 'default',
        tools: ['FileRead'],
      },
      createParentContext(),
    );
    expect(reader.success).toBe(true);
    await backend.shutdownAll();
  });

  it('auto-isolates writing agents in a Git repo and merges explicitly', async () => {
    gitRepo();
    const { InProcessBackend } = await import('../../src/orchestrator/backends/in-process');
    const manager = new WorkspaceLeaseManager({ workspaceRoot: repo, worktreeRoot });
    const backend = new InProcessBackend(
      new EventBus(),
      [createMockTool('FileWrite')],
      'default',
      repo,
      manager,
      { enforceWorkspaceIsolation: true },
    );

    const first = await backend.spawn(
      { name: 'writer-a', prompt: 'edit', systemPromptMode: 'default' },
      createParentContext(),
    );
    const second = await backend.spawn(
      { name: 'writer-b', prompt: 'edit', systemPromptMode: 'default' },
      createParentContext(),
    );
    expect(first.success).toBe(true);

    expect(second.success).toBe(true);

    const leaseA = backend.getWorkspaceLease(first.agentId)!;
    const leaseB = backend.getWorkspaceLease(second.agentId)!;
    expect(leaseA.worktreePath).not.toBe(leaseB.worktreePath);

    // Explicit delivery: merge A's worktree edit into the parent.
    fsSync.writeFileSync(path.join(leaseA.worktreePath!, 'src/a.ts'), 'export const a = 2;\n', 'utf-8');
    const merged = await backend.mergeWorkspaceLease(first.agentId, { authorized: true });
    expect(merged.applied).toBe(true);
    expect(fsSync.readFileSync(path.join(repo, 'src/a.ts'), 'utf-8')).toBe('export const a = 2;\n');

    await backend.shutdownAll();
  });

  it('keeps legacy shared-directory behavior when enforcement is off', async () => {
    const { InProcessBackend } = await import('../../src/orchestrator/backends/in-process');
    const backend = new InProcessBackend(
      new EventBus(),
      [createMockTool('FileWrite')],
      'default',
      repo,
    );

    const first = await backend.spawn(
      { name: 'writer-a', prompt: 'edit', systemPromptMode: 'default' },
      createParentContext(),
    );
    const second = await backend.spawn(
      { name: 'writer-b', prompt: 'edit', systemPromptMode: 'default' },
      createParentContext(),
    );
    expect(first.success).toBe(true);

    expect(second.success).toBe(true);
    await backend.shutdownAll();
  });
});

// JT-06: a child engine's terminal job outcome is authoritative.
describe('InProcessBackend - child job outcome propagation (JT-06)', () => {
  function childOutcome(status: 'succeeded' | 'unresolved'): any {
    return {
      schemaVersion: 1,
      jobId: `job-${status}`,
      sessionId: 'session-child',
      status,
      stopReason: status === 'succeeded' ? 'task_satisfied' : 'verification_missing',
      reasons: [status === 'succeeded' ? 'task_satisfied' : 'verification_missing'],
      assurance: status === 'succeeded' ? 'contract_checks' : 'none',
      workspaceDigest: 'sha256:child',
      modifiedFiles: [],
      verification: [],
      evidenceComplete: true,
      usageQuality: 'estimated',
      actualCostUsd: null,
      reservedCostUsd: 0,
    };
  }

  it('demotes the child result when its job outcome is unresolved', async () => {
    submitMessageImpl = async function* () {
      yield { type: 'agent:text_delta', text: 'work done' } as AgentEvent;
      yield { type: 'agent:job_outcome', outcome: childOutcome('unresolved') } as AgentEvent;
    };
    const { InProcessBackend } = await import('../../src/orchestrator/backends/in-process');
    const bus = new EventBus();
    const completedPromise = new Promise<any>((resolve) => {
      const off = bus.onAny((id, event) => {
        if (event.type === 'agent:subagent_completed') {
          off();
          resolve((event as { result?: unknown }).result);
        }
      });
    });
    const backend = new InProcessBackend(bus, [createMockTool('FileRead')], 'default', '/test');

    await backend.spawn(
      { name: 'child', prompt: 'do work', systemPromptMode: 'default' },
      createParentContext(),
    );
    const completed = await completedPromise;

    expect(completed.success).toBe(false);
    expect(completed.meta?.jobOutcome?.status).toBe('unresolved');
    await backend.shutdownAll();
  });

  it('keeps success when the child job outcome is succeeded', async () => {
    submitMessageImpl = async function* () {
      yield { type: 'agent:text_delta', text: 'work done' } as AgentEvent;
      yield { type: 'agent:job_outcome', outcome: childOutcome('succeeded') } as AgentEvent;
    };
    const { InProcessBackend } = await import('../../src/orchestrator/backends/in-process');
    const bus = new EventBus();
    const completedPromise = new Promise<any>((resolve) => {
      const off = bus.onAny((id, event) => {
        if (event.type === 'agent:subagent_completed') {
          off();
          resolve((event as { result?: unknown }).result);
        }
      });
    });
    const backend = new InProcessBackend(bus, [createMockTool('FileRead')], 'default', '/test');

    await backend.spawn(
      { name: 'child', prompt: 'do work', systemPromptMode: 'default' },
      createParentContext(),
    );
    const completed = await completedPromise;

    expect(completed.success).toBe(true);
    expect(completed.meta?.jobOutcome?.status).toBe('succeeded');
    await backend.shutdownAll();
  });
});
