// JT-02 (JTR-SPEC §4.2 / §5.1): contract scope narrowing and executor bounds.
//
// The pure helpers are driven directly; the FileWrite case uses a real temp
// workspace so the refusal is observed as "file absent", not just a string.

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  applyJobContractSuggestion,
  createJobContract,
  evaluateJobToolScope,
  JobContractValidationError,
  parseJobContractSuggestion,
  type JobScopeDraft,
} from '../../src/query/JobContract';
import type { JobContract } from '../../src/core/job.js';
import { inferJobIntent } from '../../src/api/prompts/task-prompts';
import { DecisionGates, type DecisionContext } from '../../src/query/QueryEngineDecision';
import type { AssistantMessage } from '../../src/core/conversation.js';
import { createLocalExecutionEnv } from '../../src/services/execution-env-local';
import { tool as FileWriteTool } from '../../src/tools/FileWriteTool/index';

const ROOT = path.resolve(os.tmpdir(), 'jtr-job-intent-root');

function makeContract(overrides: {
  intent?: JobContract['intent'];
  patchExpectation?: JobContract['patchExpectation'];
  writablePaths?: string[];
  source?: JobContract['source'];
} = {}): JobContract {
  const intent = overrides.intent ?? 'inspect';
  const source = overrides.source ?? (intent === 'modify' ? 'explicit' : 'inferred_restricted');
  return createJobContract(
    {
      intent,
      patchExpectation: overrides.patchExpectation ?? (intent === 'modify' ? 'may_change' : 'must_not_change'),
      workspaceRoot: ROOT,
      baselineId: 'baseline-1',
      writablePaths: overrides.writablePaths ?? [],
      requiredChecks: [],
    },
    {
      identity: { jobId: 'job-1', sessionId: 'session-1' },
      source,
      approvedCommandIds: new Set(),
    },
  );
}

function baseDraft(overrides: Partial<JobScopeDraft> = {}): JobScopeDraft {
  return {
    intent: 'modify',
    patchExpectation: 'must_change',
    writablePaths: [],
    requiredChecks: [],
    ...overrides,
  };
}

describe('read-only prompt → real decision gate (JT-02 AC-01)', () => {
  function decisionContext(message: string): { ctx: DecisionContext; steers: string[] } {
    const inference = inferJobIntent(message);
    const steers: string[] = [];
    const assistant: AssistantMessage = {
      id: 'assistant-readonly',
      role: 'assistant',
      content: 'I reviewed the permission system. No files were changed.',
      timestamp: Date.now(),
    };
    return {
      steers,
      ctx: {
        turnCount: 1,
        minTurns: 0,
        conversational: false,
        intent: inference.intent,
        patchExpectation: inference.patchExpectation,
        cwd: process.cwd(),
        modifiedFilesCount: 0,
        getLastMessage: () => assistant,
        getMessages: () => [assistant],
        steer: (text) => steers.push(text),
        addMessage: () => undefined,
      },
    };
  }

  it('does not emit PATCH REQUIRED for English read-only requests', async () => {
    const { ctx, steers } = decisionContext('Review the permission system. Do not modify any files.');
    const gates = new DecisionGates();
    await expect(gates.decide(ctx)).resolves.toBe(false);
    expect(steers).toHaveLength(0);
  });

  it('does not emit PATCH REQUIRED for Chinese read-only requests', async () => {
    const { ctx, steers } = decisionContext('只分析权限系统，不修改任何文件');
    const gates = new DecisionGates();
    await expect(gates.decide(ctx)).resolves.toBe(false);
    expect(steers).toHaveLength(0);
  });
});

describe('job contract suggestion (JT-02)', () => {
  it('parses only the allowed suggestion fields', () => {
    expect(parseJobContractSuggestion({ intent: 'inspect', writablePaths: ['src\\a'] })).toEqual({
      intent: 'inspect',
      writablePaths: ['src/a'],
    });
    expect(() => parseJobContractSuggestion({ intent: 'modify', extra: true })).toThrow(
      JobContractValidationError,
    );
    expect(() => parseJobContractSuggestion({ intent: 'root' })).toThrow(JobContractValidationError);
  });

  it('allows a suggestion to narrow intent and patch expectation', () => {
    const narrowed = applyJobContractSuggestion(baseDraft(), {
      intent: 'inspect',
      patchExpectation: 'must_not_change',
    });
    expect(narrowed.intent).toBe('inspect');
    expect(narrowed.patchExpectation).toBe('must_not_change');

    const optional = applyJobContractSuggestion(baseDraft(), { patchExpectation: 'may_change' });
    expect(optional.intent).toBe('modify');
    expect(optional.patchExpectation).toBe('may_change');

    const noWrite = applyJobContractSuggestion(baseDraft(), {
      patchExpectation: 'must_not_change',
    });
    expect(noWrite.intent).toBe('inspect');
    expect(noWrite.patchExpectation).toBe('must_not_change');
  });

  it('rejects a suggestion that broadens intent or patch expectation', () => {
    expect(() =>
      applyJobContractSuggestion(baseDraft({ intent: 'inspect', patchExpectation: 'must_not_change' }), {
        intent: 'modify',
        patchExpectation: 'must_change',
      }),
    ).toThrow(/broadens/);

    expect(() =>
      applyJobContractSuggestion(baseDraft({ patchExpectation: 'may_change' }), {
        patchExpectation: 'must_change',
      }),
    ).toThrow(/broadens/);
  });

  it('narrows writable paths and rejects disjoint scopes', () => {
    const fromRoot = applyJobContractSuggestion(baseDraft(), { writablePaths: ['src', 'docs'] });
    expect(fromRoot.writablePaths).toEqual(['docs', 'src']);

    const withinParent = applyJobContractSuggestion(
      baseDraft({ writablePaths: ['src'] }),
      { writablePaths: ['src/lib'] },
    );
    expect(withinParent.writablePaths).toEqual(['src/lib']);

    expect(() =>
      applyJobContractSuggestion(baseDraft({ writablePaths: ['src'] }), {
        writablePaths: ['docs'],
      }),
    ).toThrow(/do not intersect/);
  });

  it('rejects unapproved acceptance checks from a suggestion', () => {
    expect(() =>
      applyJobContractSuggestion(baseDraft(), {
        requiredChecks: [{ id: 'unit', commandId: 'test:unit', required: true }],
      }),
    ).toThrow(/without an approved command reference/);
  });
});

describe('evaluateJobToolScope (JT-02)', () => {
  it('blocks file mutations and git mutations for must_not_change', () => {
    const contract = makeContract({ intent: 'inspect', patchExpectation: 'must_not_change' });
    expect(evaluateJobToolScope(contract, 'FileWrite', { path: 'src/a.ts' })).toMatchObject({
      allowed: false,
    });
    expect(evaluateJobToolScope(contract, 'FileEdit', { file_path: 'src/a.ts' }).allowed).toBe(false);
    expect(evaluateJobToolScope(contract, 'FileRestore', { action: 'undo-last' }).allowed).toBe(false);
    expect(evaluateJobToolScope(contract, 'Git', { args: ['commit', '-m', 'x'] }).allowed).toBe(false);
    expect(evaluateJobToolScope(contract, 'Git', { args: ['status'] }).allowed).toBe(true);
  });

  it('bounds path tools to the declared writable paths', () => {
    const contract = makeContract({
      intent: 'modify',
      patchExpectation: 'may_change',
      writablePaths: ['src'],
    });

    expect(evaluateJobToolScope(contract, 'FileWrite', { path: 'src/a.ts' }).allowed).toBe(true);
    expect(evaluateJobToolScope(contract, 'FileWrite', { path: 'docs/a.md' }).allowed).toBe(false);
    expect(evaluateJobToolScope(contract, 'FileEdit', { file_path: '../outside.ts' }).allowed).toBe(false);
    expect(evaluateJobToolScope(contract, 'FileRestore', { file: 'src/a.ts' }).allowed).toBe(true);
    // undo-last has no file input; the tool checks the journal-derived target.
    expect(evaluateJobToolScope(contract, 'FileRestore', { action: 'undo-last' }).allowed).toBe(true);

    // Shell Git mutations would bypass the GitTool ownership preflight.
    expect(
      evaluateJobToolScope(contract, 'Bash', { command: 'git commit -m "shift right"' }),
    ).toMatchObject({ allowed: false });
    expect(evaluateJobToolScope(contract, 'Bash', { command: 'git status' }).allowed).toBe(true);
  });
});

describe('FileWrite obeys the job contract directly (JT-02)', () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'jtr-job-scope-'));
  });

  afterEach(async () => {
    await fs.promises.rm(tmpDir, { recursive: true, force: true });
  });

  function context(contract: JobContract): any {
    return {
      cwd: tmpDir,
      abortController: new AbortController(),
      permissions: { mode: 'auto', rules: [], bypassEnabled: false },
      env: createLocalExecutionEnv(tmpDir),
      jobContract: contract,
    };
  }

  it('refuses to write at all for a must_not_change contract', async () => {
    const contract = createJobContract(
      {
        intent: 'inspect',
        patchExpectation: 'must_not_change',
        workspaceRoot: tmpDir,
        baselineId: 'baseline-1',
        writablePaths: [],
        requiredChecks: [],
      },
      {
        identity: { jobId: 'job-2', sessionId: 'session-1' },
        source: 'inferred_restricted',
        approvedCommandIds: new Set(),
      },
    );

    const result: any = await FileWriteTool.call(
      { path: 'proof.txt', content: 'nope', append: false },
      context(contract),
    );

    expect(result.isError).toBe(true);
    expect(result.message).toContain('blocked by the job contract');
    expect(fs.existsSync(path.join(tmpDir, 'proof.txt'))).toBe(false);
  });

  it('refuses a path outside the declared writable scope', async () => {
    const contract = createJobContract(
      {
        intent: 'modify',
        patchExpectation: 'may_change',
        workspaceRoot: tmpDir,
        baselineId: 'baseline-1',
        writablePaths: ['src'],
        requiredChecks: [],
      },
      {
        identity: { jobId: 'job-3', sessionId: 'session-1' },
        source: 'explicit',
        approvedCommandIds: new Set(),
      },
    );

    const denied: any = await FileWriteTool.call(
      { path: 'docs/a.md', content: 'nope', append: false },
      context(contract),
    );
    expect(denied.isError).toBe(true);
    expect(denied.message).toContain('outside the job write scope');
    expect(fs.existsSync(path.join(tmpDir, 'docs/a.md'))).toBe(false);

    const allowed: any = await FileWriteTool.call(
      { path: 'src/a.ts', content: 'ok', append: false },
      context(contract),
    );
    expect(allowed.isError).toBeFalsy();
    expect(await fs.promises.readFile(path.join(tmpDir, 'src/a.ts'), 'utf-8')).toBe('ok');
  });
});
