# Testing

Vitest-based test suite with 5600+ tests across 360+ files: a main `test/**` tree mirroring `src/`, a smaller set of co-located `src/**/*.test.ts` files, mock utilities, and a real-AppRoot UI behavior harness.

## Framework

- **Runner**: Vitest 4.1 with globals enabled
- **Coverage**: v8 provider
- **Thresholds**: Lines 60%, Branches 50%, Functions 60%, Statements 60%

## Commands

```bash
npm test               # Run all tests
npm run test:watch     # Watch mode
npm run test:coverage  # With coverage report
npm run test:ci        # CI mode (coverage + verbose)
npm run test:trusted-job  # Contracts, outcome, verification, ledger, recovery, leases, budget
npm run test:package   # Pack tarball → install outside repo → CLI + scripted provider smoke
```

## Test Locations

The main body lives in `test/`, mirroring `src/`; a smaller set of tests is co-located as `*.test.ts` (see `include` in `vitest.config.ts`):

```
test/
  integration/
    full-workflow.test.ts
    multi-agent.test.ts
    sandbox-e2e.test.ts
    trusted-job-acceptance.test.ts
    job-recovery.test.ts
  query/
    QueryEngine.test.ts
```

Co-located unit tests cover module-internal behavior:

```
src/
  query/
    QueryEnginePlanning.test.ts
  permissions/
    readonlyCommands.test.ts
  services/cache/
    FileContentCache.test.ts
```

## Mock Utilities

### MockLLMClient

`test/test-utils.ts`:

```typescript
const mockLLM = new MockLLMClient();

// Preset responses
mockLLM.setResponse('Hello', { text: 'Hi there!' });

// Error injection
mockLLM.setError(new Error('API rate limit'));

// Streaming simulation
mockLLM.setStreamResponse([
  { type: 'text_delta', text: 'Hello ' },
  { type: 'text_delta', text: 'world' },
  { type: 'done' },
]);

// Usage tracking
expect(mockLLM.totalTokensUsed).toBe(150);
```

### MockFileSystem + MockShell

`src/services/execution-env-mock.ts`:

```typescript
const mockFS = new MockFileSystem();
const mockShell = new MockShell();
const mockEnv = new MockExecutionEnv(mockFS, mockShell);

// Preset file contents
mockFS.setFile('/src/index.ts', 'export const x = 1;');

// Track operations
expect(mockFS.writtenFiles.get('/src/index.ts')).toBe('new content');

// Shell responses
mockShell.setResponse('npm test', { stdout: 'All tests passed', exitCode: 0 });
```

### Test Fixtures

`test/fixtures.ts`:

Shared test data:
- Sample chat messages
- Tool call fixtures
- Config snapshots
- Memory entries

## Test Patterns

### Tool Testing

```typescript
describe('BashTool', () => {
  it('executes simple commands', async () => {
    const tool = createBashTool(mockEnv);
    const result = await tool.call(
      { command: 'echo hello' },
      mockContext
    );
    expect(result.output).toContain('hello');
  });

  it('respects timeout', async () => {
    const tool = createBashTool(mockEnv);
    await expect(
      tool.call({ command: 'sleep 10', timeout: 1 }, mockContext)
    ).rejects.toThrow('timeout');
  });
});
```

### State Machine Testing

```typescript
describe('AgentStateMachine', () => {
  it('validates transitions', () => {
    const machine = new AgentStateMachine();
    expect(machine.transition('idle', 'compacting')).toBe(true);
    expect(() => machine.transition('idle', 'streaming')).toThrow();
  });
});
```

### Permission Testing

```typescript
describe('PermissionEngine', () => {
  it('denies first in deny-first flow', async () => {
    const engine = createPermissionEngine({
      alwaysDenyRules: [{ tool: 'Bash', pattern: 'rm *' }],
    });
    const result = await engine.check('Bash', { command: 'rm -rf /' }, 'default');
    expect(result.decision).toBe('deny');
  });
});
```

### Integration Testing

```typescript
describe('Full Workflow', () => {
  it('processes message through complete pipeline', async () => {
    const mockLLM = new MockLLMClient();
    mockLLM.setStreamResponse([
      { type: 'tool_use', id: '1', name: 'Bash', input: '{"command":"ls"}' },
      { type: 'text_delta', text: 'Listed files' },
      { type: 'done' },
    ]);

    const engine = createQueryEngine({ llm: mockLLM, tools: [bashTool] });
    const events = [];
    for await (const event of engine.submitMessage('List files')) {
      events.push(event);
    }

    expect(events.some(e => e.type === 'tool_use')).toBe(true);
    expect(events.some(e => e.type === 'text_delta')).toBe(true);
  });
});
```

## Coverage Report

```
Statements   : 92.3% ( threshold: 60% )
Branches     : 84.8% ( threshold: 50% )
Functions    : 93.6% ( threshold: 60% )
Lines        : 92.9% ( threshold: 60% )
```

## Test Isolation

- Each test file gets a fresh module context
- `beforeEach` resets shared state (stores, registries)
- Mock utilities are per-test, not shared
- No test-to-test dependencies
