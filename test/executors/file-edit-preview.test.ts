import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { initializeState, resetState } from '../../src/bootstrap/state';
import { ToolExecutor } from '../../src/executors/toolExecutor';
import { buildPermissionContext } from '../../src/permissions/engine';
import type { UIPermissionRequest } from '../../src/permissions/protocol';
import { createMockExecutionEnv } from '../../src/services/execution-env-mock';
import { tool as fileEdit } from '../../src/tools/FileEditTool/index';
import type { TextEdit } from '../../src/tools/shared/file-edits';

const cwd = path.join(process.cwd(), 'test');
const file = 'edit-preview.txt';
const original = 'one.one.one';

async function requestEdit(edits: TextEdit[], decision: 'allow' | 'deny' = 'allow') {
  const env = createMockExecutionEnv(cwd);
  const target = path.join(cwd, file);
  await env.fs.writeFile(target, original);
  const executor = new ToolExecutor([fileEdit], process.cwd(), undefined, undefined, { backend: 'noop' });
  const requests: UIPermissionRequest[] = [];
  executor.setPermissionRequestHandler(async (request) => {
    requests.push(request);
    return decision;
  });
  const result = await executor.executeSingle(
    { id: 'edit', toolName: 'FileEdit', input: { file_path: file, edits } },
    { cwd, env, permissions: buildPermissionContext(), abortController: new AbortController() },
  );
  expect(requests).toHaveLength(1);
  return { result, diffs: requests[0]!.diffs, content: await env.fs.readFile(target) };
}

describe('FileEdit authorization preview', () => {
  beforeEach(() => { initializeState({ cwd, permissionMode: 'default' }); });
  afterEach(resetState);

  it('shows the same ordered replacements as the write in the caller workspace', async () => {
    const { result, diffs, content } = await requestEdit([
      { old_string: 'one', new_string: 'first' },
      { old_string: 'one', new_string: 'rest', replace_all: true },
      { old_string: 'absent', new_string: 'ignored', replace_all: true },
    ]);
    expect(result.isError).toBe(false);
    expect(content).toBe('first.rest.rest');
    expect(result.metadata?.newContent).toBe(content);
    expect(diffs).toEqual([{ filePath: file, oldContent: original, newContent: content }]);
    expect(result.output).toContain('Replaced 0 occurrences');
  });

  it('omits a partial diff when a later edit fails and leaves the original intact', async () => {
    const { result, diffs, content } = await requestEdit([
      { old_string: 'one', new_string: 'first' },
      { old_string: 'two', new_string: 'second' },
    ]);
    expect(diffs).toBeUndefined();
    expect(result.isError).toBe(true);
    expect(result.message).toBe('String not found: "two..."');
    expect(content).toBe(original);
  });

  it('leaves the file untouched when a displayed edit is rejected', async () => {
    const { result, diffs, content } = await requestEdit([{ old_string: '.', new_string: '-' }], 'deny');
    expect(diffs?.[0]?.newContent).toBe('one-one.one');
    expect(result.isError).toBe(true);
    expect(content).toBe(original);
  });
});
