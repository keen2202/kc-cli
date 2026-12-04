// File Write Tool

import { z } from 'zod';
import { buildTool, toolResult, toolError } from '../../Tool.js';
import type { ToolResult as ToolResultType } from '../protocol.js';
import type { PermissionResult } from '../../permissions/protocol.js';
import { askDecision } from '../../permissions/decisions.js';
import * as path from 'path';
import { assertPathWithinWorkspace } from '../../utils/path.js';
import { evaluateJobToolScope } from '../../utils/jobScope.js';

const FileWriteInputSchema = z.object({
  path: z.string().describe('File path to write'),
  content: z.string().describe('Content to write'),
  append: z.boolean().default(false).describe('Append to file instead of overwrite'),
});

type FileWriteInput = z.infer<typeof FileWriteInputSchema>;

/**
 * The write cycle, extracted so it can run under the per-file lock.
 * (round4 §3-R1 — see the `withFileLock` call in `call`.)
 */
async function writeFileOnce(
  input: FileWriteInput,
  context: import('../protocol.js').ToolUseContext,
  filePath: string,
): Promise<ToolResultType<string>> {
  // Ensure directory exists via ExecutionEnv abstraction
  const dir = path.dirname(filePath);
  await context.env.fs.mkdir(dir, { recursive: true });

  // Capture the real pre-image for both overwrite and append. The previous
  // append path skipped this read, so undo deleted the file instead of
  // restoring the original content (JTR-SPEC §5.5 / JT-07).
  let oldContent: string | null = null;
  const existed = await context.env.fs.exists(filePath);
  if (existed) {
    // A read failure is not "file absent": abort before writing rather than
    // recording a bogus null pre-image (empty string and missing stay distinct).
    try {
      oldContent = await context.env.fs.readFile(filePath, 'utf-8');
    } catch (error) {
      return toolError(
        `Failed to read ${filePath} before writing: ${error instanceof Error ? error.message : String(error)}`,
        { path: filePath, readFailed: true },
      );
    }
  }

  // Write file via ExecutionEnv abstraction. `newContent` below is the full
  // post-write content, never just the append payload.
  const writeContent = input.append && oldContent !== null
    ? oldContent + input.content
    : input.content;
  // T2 (H2): atomic write with a best-effort timestamped backup so a
  // crash mid-write cannot truncate the target and the prior content is
  // recoverable (backupPath feeds T3 undo + UI diff/restore).
  const { backupPath, backupFailed } = await context.env.fs.writeFileAtomic(
    filePath,
    writeContent,
    { cwd: context.cwd },
  );

  return toolResult(
    input.append
      ? `Appended ${input.content.length} bytes to ${filePath}`
      : `Wrote ${input.content.length} bytes to ${filePath}`,
    {
      metadata: {
        path: filePath,
        size: writeContent.length,
        payloadSize: input.content.length,
        appended: input.append,
        existedBefore: existed,
        oldContent,
        newContent: writeContent,
        backupPath,
        backupFailed,
      },
    }
  );
}

export const tool = buildTool<FileWriteInput, string>({
  name: 'FileWrite',
  description: 'Write or create files',

  inputSchema: FileWriteInputSchema,

  call: async (input, context): Promise<ToolResultType<string>> => {
    try {
      const filePath = path.resolve(context.cwd, input.path);
      assertPathWithinWorkspace(input.path, context.cwd);

      // JT-02 defense-in-depth: the executor also checks this, but a direct
      // tool invocation must not escape the job's write scope.
      if (context.jobContract) {
        const scope = evaluateJobToolScope(context.jobContract, 'FileWrite', {
          path: filePath,
        });
        if (!scope.allowed) {
          return toolError(scope.reason ?? `Write outside job scope: ${filePath}`);
        }
      }

      // R1: with `append`, the tool reads the existing content and writes it
      // back, so two concurrent writers lose one payload entirely. Serialise
      // the cycle per path; backends without locking fall back to plain
      // execution so behaviour is unchanged there.
      const runCycle = (): Promise<ToolResultType<string>> =>
        writeFileOnce(input, context, filePath);

      return context.env.withFileLock
        ? await context.env.withFileLock(filePath, runCycle)
        : await runCycle();
    } catch (error) {
      return toolError(`Failed to write file: ${error instanceof Error ? error.message : String(error)}`);
    }
  },

  checkPermissions: (input, context): PermissionResult => {
    return askDecision(`Write to file: ${input.path} (${input.content.length} bytes)`);
  },

  isDestructive: (input) => !input.append,

  prompt: () => 'Write or create files. Supports append mode.',

  getToolUseSummary: (input) =>
    input.append
      ? `Appending to: ${input.path}`
      : `Writing: ${input.path}`,
  getActivityDescription: (input) =>
    input.append
      ? `Appending to file ${input.path}`
      : `Writing file ${input.path}`,
});
