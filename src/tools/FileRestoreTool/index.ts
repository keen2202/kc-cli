// File Restore Tool (T3 / H3, hardened by JT-07) — undo file writes/edits
// recorded in the session-scoped FileOperationJournal.
//
// Actions:
//   - list       : show the undo history (read-only)
//   - undo-last  : revert the most recent FileWrite/FileEdit/FileRestore
//   - restore    : roll a specific file back to its session-start content
//
// Safety invariants added by JT-07 (JTR-SPEC §5.5):
//   * the target path derived from the journal is re-validated (workspace
//     range, symlink resolution) before anything is touched;
//   * undo only runs when the current content equals the recorded post-image,
//     so a later user/sibling edit is a conflict instead of a silent overwrite;
//   * verification and rollback happen under the same per-path lock;
//   * restores go through `writeFileAtomic` and are journaled, so an undo can
//     be undone.

import { z } from 'zod';
import * as path from 'path';
import * as fs from 'fs';
import { buildTool, toolResult, toolError } from '../../Tool.js';
import type { ToolResult as ToolResultType, ToolUseContext } from '../protocol.js';
import type { PermissionResult } from '../../permissions/protocol.js';
import {
  hashFileContent,
  type FileOperationEntry,
} from '../../state/file-operation-journal.js';
import { assertPathWithinWorkspace } from '../../utils/path.js';
import { isProtectedPath } from '../../permissions/protectedPaths.js';
import { isPathWithinJobScope } from '../../utils/jobScope.js';
import { getErrorMessage } from '../../utils/errors.js';

const FileRestoreInputSchema = z.object({
  action: z
    .enum(['undo-last', 'restore', 'list'])
    .describe(
      "Restore action: 'undo-last' reverts the most recent edit, 'restore' rolls a file back to its session-start state, 'list' shows the undo history",
    ),
  file: z
    .string()
    .optional()
    .describe("Target file path, relative to the workspace. Required when action is 'restore'"),
});

type FileRestoreInput = z.infer<typeof FileRestoreInputSchema>;

/** Current filesystem state relevant to undo verification. */
interface CurrentFileState {
  exists: boolean;
  content: string | null;
  isDirectory: boolean;
}

/** Render a journal entry as a single human-readable history line. */
function formatEntry(entry: FileOperationEntry): string {
  const when = new Date(entry.ts).toISOString();
  const size = entry.newContent === null ? 'deleted' : `${entry.newContent.length}B`;
  const owner = entry.jobId ? `, job ${entry.jobId}` : '';
  return `#${entry.seq} [${entry.operation}] ${entry.filePath} (${size}, turn ${entry.turn}${owner}, ${when})`;
}

/** Read the current state without conflating a read error with "absent". */
async function inspectCurrent(context: ToolUseContext, filePath: string): Promise<CurrentFileState> {
  const exists = await context.env.fs.exists(filePath);
  if (!exists) return { exists: false, content: null, isDirectory: false };

  const stats = await context.env.fs.stat(filePath);
  if (stats.isDirectory) return { exists: true, content: null, isDirectory: true };

  const content = await context.env.fs.readFile(filePath, 'utf-8');
  return { exists: true, content, isDirectory: false };
}

function assertWithinWorkspace(absolutePath: string, workspaceRoot: string): void {
  const relative = path.relative(workspaceRoot, absolutePath);
  if (
    relative.length === 0 ||
    relative === '..' ||
    relative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relative)
  ) {
    throw new Error(
      `target "${absolutePath}" is outside the job workspace "${workspaceRoot}"`,
    );
  }
}

/**
 * Resolve a journal-derived / user-supplied target, then re-run the workspace
 * and symlink checks. The journal path is trusted only as *data*: it is a
 * filesystem target and gets the same checks as an explicit tool input.
 */
function resolveRestoreTarget(rawPath: string, context: ToolUseContext): string {
  const workspaceRoot = path.resolve(context.cwd);
  const absolute = path.resolve(context.cwd, rawPath);
  assertWithinWorkspace(absolute, workspaceRoot);
  // Existing generic check: protected paths stay guarded by the engine, and
  // symlink/junction escapes are resolved here.
  assertPathWithinWorkspace(rawPath, context.cwd);

  let realTarget: string;
  try {
    realTarget = fs.realpathSync.native(absolute);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    // The file is absent (a legitimate undo-of-create target): validate the
    // nearest existing parent instead.
    const realParent = fs.realpathSync.native(path.dirname(absolute));
    assertWithinWorkspace(path.join(realParent, path.basename(absolute)), workspaceRoot);
    return path.join(realParent, path.basename(absolute));
  }
  assertWithinWorkspace(realTarget, workspaceRoot);
  return realTarget;
}

/** True only when the current state is exactly the recorded post-image. */
function isPostImage(entry: FileOperationEntry, current: CurrentFileState): boolean {
  if (entry.newContent === null) return !current.exists;
  if (!current.exists || current.isDirectory) return false;
  return current.content === entry.newContent;
}

function describeState(state: CurrentFileState): string {
  if (!state.exists) return 'missing';
  if (state.isDirectory) return 'a directory';
  return `sha256:${hashFileContent(state.content)}`;
}

function assertPostImage(entry: FileOperationEntry, current: CurrentFileState, label: string): void {
  if (current.isDirectory) {
    throw new Error(`${label}: target is a directory, not a regular file`);
  }
  if (isPostImage(entry, current)) return;
  const expected = entry.newHash ? `sha256:${entry.newHash}` : 'absent';
  throw new Error(
    `${label}: file changed after the recorded operation ` +
      `(recorded post-image ${expected}, current ${describeState(current)}); refusing to overwrite. ` +
      `Re-read the file and decide explicitly.`,
  );
}

/**
 * Apply a rollback to `targetContent` for `filePath`, going through the atomic
 * writer (or removing the file when the pre-op state was "did not exist").
 * Returns the content that existed immediately before the rollback plus the
 * backup produced, so the caller can journal a re-undoable entry.
 */
async function applyRollback(
  filePath: string,
  targetContent: string | null,
  context: ToolUseContext,
): Promise<{ before: string | null; backupPath: string | null }> {
  const current = await inspectCurrent(context, filePath);

  if (targetContent === null) {
    // The file did not exist at the baseline → undo means removing it again.
    if (current.exists) {
      await context.env.fs.rm(filePath);
    }
    return { before: current.content, backupPath: null };
  }

  const { backupPath } = await context.env.fs.writeFileAtomic(filePath, targetContent, {
    cwd: context.cwd,
  });
  return { before: current.content, backupPath };
}

/** Run the verified rollback under the per-path lock when the backend has one. */
async function withPathLock<T>(
  context: ToolUseContext,
  filePath: string,
  fn: () => Promise<T>,
): Promise<T> {
  return context.env.withFileLock
    ? context.env.withFileLock(filePath, fn)
    : fn();
}

export const tool = buildTool<FileRestoreInput, string>({
  name: 'FileRestore',
  description: 'Undo file writes/edits from this session or roll a file back to its session-start state',

  inputSchema: FileRestoreInputSchema,

  call: async (input, context): Promise<ToolResultType<string>> => {
    const journal = context.journal;
    if (!journal) {
      return toolError('FileRestore is unavailable: no session file-operation journal in this context.');
    }

    try {
      // ── list ──────────────────────────────────────────────────────────
      if (input.action === 'list') {
        const entries = journal.list();
        if (entries.length === 0) {
          return toolResult('No file operations have been recorded this session.', {
            metadata: { entries: [] },
          });
        }
        const lines = entries.map(formatEntry).join('\n');
        return toolResult(`Undo history (${entries.length} operation(s), most recent last):\n${lines}`, {
          metadata: { entries: entries.map(e => ({ seq: e.seq, filePath: e.filePath, operation: e.operation })) },
        });
      }

      // ── undo-last ─────────────────────────────────────────────────────
      if (input.action === 'undo-last') {
        const entry = journal.last();
        if (!entry) {
          return toolError('Nothing to undo: the session file-operation journal is empty.');
        }

        const filePath = resolveRestoreTarget(entry.filePath, context);
        // JT-02: the derived journal target is a write; it must stay inside the
        // job's write scope (a must_not_change job cannot undo/write at all).
        if (context.jobContract && !isPathWithinJobScope(context.jobContract, filePath)) {
          return toolError(
            `Refusing to undo ${entry.filePath}: target is outside the job write scope ` +
              `(intent ${context.jobContract.intent}, patchExpectation ${context.jobContract.patchExpectation}).`,
          );
        }
        // The derived target is not visible to the permission engine's protected
        // path check (the input has no `file`). Refuse to auto-undo a protected
        // path; the explicit `restore <file>` action carries the path so it goes
        // through the normal approval flow.
        if (isProtectedPath(filePath)) {
          return toolError(
            `Refusing to auto-undo protected path ${entry.filePath}; ` +
              `use action='restore' with an explicit file target so the path can be authorized.`,
          );
        }

        const outcome = await withPathLock(context, filePath, async () => {
          const current = await inspectCurrent(context, filePath);
          assertPostImage(entry, current, `undo #${entry.seq}`);
          const { before, backupPath } = await applyRollback(filePath, entry.oldContent, context);
          journal.record({
            filePath,
            operation: 'restore',
            oldContent: before,
            newContent: entry.oldContent,
            backupPath,
            turn: entry.turn,
            ...(entry.agentId ? { agentId: entry.agentId } : {}),
            ...(entry.jobId ? { jobId: entry.jobId } : {}),
          });
          return { before, backupPath };
        });

        const verb = entry.oldContent === null ? 'Removed (undid create of)' : 'Reverted';
        return toolResult(`${verb} ${entry.filePath} (undid operation #${entry.seq} [${entry.operation}]).`, {
          metadata: {
            path: entry.filePath,
            undidSeq: entry.seq,
            backupPath: outcome.backupPath,
            verifiedPostImage: true,
          },
        });
      }

      // ── restore <file> ────────────────────────────────────────────────
      if (!input.file) {
        return toolError("action 'restore' requires a 'file' argument.");
      }
      assertPathWithinWorkspace(input.file, context.cwd);
      const filePath = resolveRestoreTarget(input.file, context);
      if (context.jobContract && !isPathWithinJobScope(context.jobContract, filePath)) {
        return toolError(
          `Refusing to restore ${input.file}: target is outside the job write scope ` +
            `(intent ${context.jobContract.intent}, patchExpectation ${context.jobContract.patchExpectation}).`,
        );
      }
      const baseline = journal.firstForFile(filePath);
      if (!baseline) {
        return toolError(`No recorded operations for ${input.file} this session; cannot restore.`);
      }
      const latest = journal.lastForFile(filePath);
      if (!latest) {
        return toolError(`No recorded operations for ${input.file} this session; cannot restore.`);
      }

      const outcome = await withPathLock(context, filePath, async () => {
        const current = await inspectCurrent(context, filePath);
        // Only the current post-image of the latest recorded operation may be
        // rolled back; anything else is an external edit.
        assertPostImage(latest, current, `restore of ${input.file}`);
        const { before, backupPath } = await applyRollback(filePath, baseline.oldContent, context);
        journal.record({
          filePath,
          operation: 'restore',
          oldContent: before,
          newContent: baseline.oldContent,
          backupPath,
          ...(latest.jobId ? { jobId: latest.jobId } : {}),
        });
        return { before, backupPath };
      });

      const verb = baseline.oldContent === null ? 'Removed (restored to pre-session absence)' : 'Restored';
      return toolResult(`${verb} ${input.file} to its session-start state.`, {
        metadata: {
          path: filePath,
          restoredFromSeq: baseline.seq,
          backupPath: outcome.backupPath,
          verifiedPostImage: true,
        },
      });
    } catch (error) {
      return toolError(`File restore failed: ${getErrorMessage(error)}`);
    }
  },

  checkPermissions: (input): PermissionResult => {
    if (input.action === 'list') {
      return {
        behavior: 'allow',
        updatedInput: input,
        decisionReason: { type: 'readonly', reason: 'Listing undo history is read-only' },
      };
    }
    const target = input.file ? `: ${input.file}` : '';
    return {
      behavior: 'ask',
      message: `Restore files (${input.action}${target})`,
    };
  },

  isReadOnly: (input) => input.action === 'list',
  isConcurrencySafe: () => false,
  isDestructive: (input) => input.action !== 'list',

  prompt: () =>
    'Undo file changes made this session. Use action=list to review history, action=undo-last to revert the most recent write/edit, or action=restore with a file path to roll that file back to its session-start state. Undo refuses to overwrite a file that changed after the recorded operation.',

  getToolUseSummary: (input) =>
    input.action === 'restore' ? `Restoring: ${input.file ?? '(missing file)'}` : `File restore: ${input.action}`,
  getActivityDescription: (input) =>
    input.action === 'restore'
      ? `Restoring ${input.file ?? 'file'} to session-start state`
      : input.action === 'undo-last'
        ? 'Undoing the most recent file change'
        : 'Listing file undo history',
});
