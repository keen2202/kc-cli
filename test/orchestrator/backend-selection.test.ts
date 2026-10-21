// JT-10: orchestrator backend selection + subprocess worker resolution.
//
// Process-level isolation is opt-in; constructing the orchestrator must not
// silently change the default. The subprocess backend is never spawned here
// (its own suite is POSIX-only); this test pins the wiring and the ESM-safe
// worker path.

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { initializeState, resetState } from '../../src/bootstrap/state';
import { AgentOrchestrator } from '../../src/orchestrator/agent-orchestrator';
import { resolveWorkerPath } from '../../src/orchestrator/backends/subprocess';

let workspace: string;

beforeEach(() => {
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'kc-orch-backend-'));
  initializeState({ cwd: workspace, permissionMode: 'default' });
});

afterEach(() => {
  resetState();
  try {
    fs.rmSync(workspace, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  } catch {
    /* best-effort */
  }
});

describe('orchestrator backend selection (JT-10)', () => {
  it('defaults to the in-process backend', async () => {
    const orchestrator = new AgentOrchestrator([]);
    expect(orchestrator.getBackendType()).toBe('in_process');
    await orchestrator.shutdownAll();
  });

  it('opts into the subprocess backend without spawning', async () => {
    const orchestrator = new AgentOrchestrator([], 2, { backend: 'subprocess' });
    expect(orchestrator.getBackendType()).toBe('subprocess');
    expect(orchestrator.listWorkspaceLeases()).toEqual([]);
    expect(orchestrator.getWorkspaceLease('nope')).toBeNull();
    await expect(orchestrator.mergeWorkspaceLease('nope')).rejects.toThrow(/No workspace lease/);
    await orchestrator.shutdownAll();
  });

  it('resolves the worker next to the backend module', () => {
    const worker = resolveWorkerPath();
    expect(worker.endsWith(path.join('backends', 'subprocess-worker.js'))).toBe(true);
  });
});
