import { buildPermissionContext } from '../../src/permissions/engine.js';
import { createMockExecutionEnv } from '../../src/services/execution-env-mock.js';
import type { ToolUseContext } from '../../src/tools/protocol.js';

export function createToolContext(cwd = process.cwd(), env = createMockExecutionEnv(cwd)): ToolUseContext {
  return {
    cwd,
    env,
    abortController: new AbortController(),
    permissions: buildPermissionContext({ cwd, permissionMode: 'default' }),
  };
}
