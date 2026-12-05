// JT-04: implicit auto-commit removal regression.
//
// `afterStreamingTurn` used to commit periodically and when the turn budget was
// exhausted. It must now never touch the user's index/HEAD, even when a legacy
// `autoCommitInterval` is present in the config object.

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { afterStreamingTurn, type TurnBudget, type TurnControlDeps } from '../../src/query/QueryEngineTurnControl';
import { ConversationState } from '../../src/query/QueryEngineState';
import { FileContentCache } from '../../src/services/cache/FileContentCache';
import { ImportanceTagger } from '../../src/query/QueryEngineImportance';
import type { AgentEvent } from '../../src/state/types';
import type { AssistantMessage } from '../../src/core/conversation.js';

const gitMock = vi.hoisted(() => ({
  autoCommitAll: vi.fn(),
}));

vi.mock('../../src/utils/git', () => ({
  autoCommitAll: gitMock.autoCommitAll,
  parseGitArgs: vi.fn((command: string) => command.split(' ')),
  spawnGit: vi.fn(async () => ({ stdout: '', stderr: '' })),
  isInsideGitRepo: vi.fn(async () => false),
  resetGitWarnDebounce: vi.fn(),
  autoStageFile: vi.fn(async () => undefined),
  getModifiedFiles: vi.fn(async () => []),
}));

let msgCounter = 0;
function assistantMsg(content: string | null): AssistantMessage {
  return {
    id: `assistant_${++msgCounter}`,
    role: 'assistant',
    content,
    timestamp: Date.now(),
  };
}

function makeFixture(spec: { autoCommitInterval?: number; maxTurns?: number } = {}) {
  const conversation = new ConversationState();
  conversation.addMessage(assistantMsg('Done, files changed.'));

  const deps: TurnControlDeps = {
    conversation,
    fileContentCache: new FileContentCache(),
    importanceTagger: new ImportanceTagger(),
    readHistory: new Map<string, number>(),
    editHistory: new Map<string, number>(),
    modifiedFiles: new Set<string>(['src/a.ts']),
    progress: { lastModifiedTurn: 1, lastProgressTurn: 0 },
    conversational: false,
    importanceTagging: false,
    autoCommitInterval: spec.autoCommitInterval ?? 0,
    minTurns: 0,
    cwd: '/mock-project',
    steer: () => {},
  };

  const budget: TurnBudget = {
    maxTurns: spec.maxTurns ?? 20,
    maxTurnsCeiling: 100,
    autoExtend: false,
  };

  async function run(turnCount: number): Promise<AgentEvent[]> {
    const events: AgentEvent[] = [];
    for await (const event of afterStreamingTurn(deps, turnCount, budget)) {
      events.push(event as AgentEvent);
    }
    return events;
  }

  return { run };
}

function deltaTexts(events: AgentEvent[]): string {
  return events
    .filter((event) => event.type === 'agent:text_delta')
    .map((event) => ('text' in event ? (event.text as string) : ''))
    .join('');
}

describe('JT-04: afterStreamingTurn never auto-commits', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    gitMock.autoCommitAll.mockResolvedValue(true);
  });

  it('ignores the deprecated periodic interval', async () => {
    const fx = makeFixture({ autoCommitInterval: 5 });
    const events = await fx.run(10);

    expect(gitMock.autoCommitAll).not.toHaveBeenCalled();
    expect(deltaTexts(events)).not.toContain('Auto-commit');
  });

  it('does not commit when the turn budget is exhausted', async () => {
    const fx = makeFixture({ autoCommitInterval: 5, maxTurns: 3 });
    const events = await fx.run(3);

    expect(gitMock.autoCommitAll).not.toHaveBeenCalled();
    expect(deltaTexts(events)).toContain('[Reached maximum turn limit (3)');
    expect(deltaTexts(events)).not.toContain('Auto-committed');
  });
});
