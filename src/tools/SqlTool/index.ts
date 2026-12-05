// SQL Tool - Lightweight entry: schema + metadata + permission scan + delegating call.
// Heavy runtime (better-sqlite3, worker_threads, connection cache) is deferred to impl.ts
// and loaded on first Sql invocation via dynamic import.

import { buildTool } from '../../Tool.js';
import type { PermissionResult } from '../../permissions/protocol.js';
import { allowReadonly, askDecision } from '../../permissions/decisions.js';
import { SqlInputSchema, type SqlInput } from './protocol.js';
import { isDestructiveQuery, isReadOnlyQuery } from './policy.js';

export type { SqlInput };
export { rejectDangerousSql, resolveAllowed } from './policy.js';

export const tool = buildTool<SqlInput, string>({
  name: 'Sql',
  description: 'Execute SQL database queries (SQLite via better-sqlite3)',

  inputSchema: SqlInputSchema,

  call: async (input, context, onProgress) => {
    const { executeSql } = await import('./impl.js');
    return executeSql(input, context, onProgress);
  },

  checkPermissions: (input): PermissionResult => {
    if (isReadOnlyQuery(input.query)) {
      return allowReadonly(input, 'Read-only SQL query');
    }

    if (isDestructiveQuery(input.query)) {
      return askDecision(`Destructive SQL: ${input.query.slice(0, 100)}...`);
    }

    return askDecision(`Execute SQL: ${input.query.slice(0, 100)}...`);
  },

  isReadOnly: (input) => isReadOnlyQuery(input.query),
  isDestructive: (input) => isDestructiveQuery(input.query),

  prompt: () => 'Execute SQL queries. SELECT/PRAGMA/EXPLAIN are auto-allowed. Uses SQLite via better-sqlite3.',

  getToolUseSummary: (input) => `SQL: ${input.query.slice(0, 80)}...`,
  getActivityDescription: (input) => `Querying database: ${input.database}`,
});
