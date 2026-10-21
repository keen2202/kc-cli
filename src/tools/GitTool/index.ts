// Git Tool - Execute Git operations

import { z } from 'zod';
import { buildTool, toolResult, toolError } from '../../Tool.js';
import type { ToolResult as ToolResultType } from '../protocol.js';
import type { PermissionResult } from '../../permissions/protocol.js';
import { DANGEROUS_GIT_PATTERNS, isReadOnlyGitCommand } from '../../permissions/readonlyCommands.js';
import { isExecError, getErrorMessage } from '../../utils/errors.js';
import { spawnGit, parseGitArgs, getStagedFiles } from '../../utils/git.js';
import { isPathWithinJobScope } from '../../utils/jobScope.js';
import * as path from 'node:path';
import type { ToolUseContext } from '../protocol.js';

const GitInputSchema = z.object({
  command: z.string().describe('Git command to execute (without "git" prefix)'),
  cwd: z.string().optional().describe('Working directory (defaults to project root)'),
  timeout: z.number().default(60).describe('Timeout in seconds'),
});

type GitInput = z.infer<typeof GitInputSchema>;

/**
 * JT-04: explicit commits are allowed only when the staged set is provably
 * owned by this job. The preflight runs before `git commit`, so a refusal
 * leaves the user's index and HEAD untouched.
 */
async function preflightJobCommit(
  input: GitInput,
  context: ToolUseContext,
  workingDir: string,
): Promise<string | null> {
  let args: string[];
  try {
    args = parseGitArgs(input.command);
  } catch {
    return null; // normal GitTool error path handles malformed commands
  }
  if (args[0] !== 'commit') return null;

  // Never skip user hooks/signatures and never stage unrelated modifications
  // implicitly through `commit -a`.
  const unsafeFlags = args.slice(1).filter(
    (arg) =>
      ['-a', '--all', '--amend', '--no-verify', '-n'].includes(arg) ||
      /^-[^-]*a/.test(arg),
  );
  if (unsafeFlags.length > 0) {
    return `Refusing job commit with unsafe flag(s): ${unsafeFlags.join(', ')}. Stage only job-owned paths explicitly and keep hooks/signatures enabled.`;
  }

  // Direct tool use outside a host-owned job keeps the legacy explicit path.
  // A job context must carry provenance from the runtime baseline.
  if (!context.jobContract) return null;
  if (context.jobPreexistingStagedFiles === undefined || context.jobModifiedFiles === undefined) {
    return 'Cannot commit: job Git ownership provenance is unavailable. Ask the operator to commit or use an isolated worktree.';
  }
  if (context.jobPreexistingStagedFiles.length > 0) {
    return 'Cannot commit: the user already had staged changes before this job. Refusing to mix user index state with job changes.';
  }

  const staged = await getStagedFiles(workingDir);
  if (staged.length === 0) {
    return 'Cannot commit: no job-owned staged changes were found.';
  }

  const owned = new Set(
    context.jobModifiedFiles.map((file) =>
      path.isAbsolute(file) ? path.normalize(file) : path.resolve(workingDir, file),
    ),
  );
  const unowned = staged.filter((file) => {
    const absolute = path.resolve(workingDir, file);
    if (!owned.has(absolute)) return true;
    if (!isPathWithinJobScope(context.jobContract!, file)) return true;
    return false;
  });
  if (unowned.length > 0) {
    return `Cannot commit: staged path(s) are not attributable to this job: ${unowned.slice(0, 20).join(', ')}. Use a separate worktree or ask the operator to commit.`;
  }

  return null;
}

export const tool = buildTool<GitInput, string>({
  name: 'Git',
  description: 'Execute Git operations',

  inputSchema: GitInputSchema,

  call: async (input, context): Promise<ToolResultType<string>> => {
    try {
      const workingDir = input.cwd || context.cwd;
      const timeout = (Number.isFinite(input.timeout) ? input.timeout : 60) * 1000;

      const commitRefusal = await preflightJobCommit(
        input,
        context as unknown as ToolUseContext,
        workingDir,
      );
      if (commitRefusal) {
        return toolError(commitRefusal, { command: input.command, cwd: workingDir });
      }

      const { stdout, stderr } = await spawnGit(input.command, workingDir, timeout);

      let output = (stdout || stderr || '').trim();
      if (output.length > 100_000) {
        output = output.slice(0, 100_000) + '\n\n[Output truncated — too large]';
      }

      return toolResult(output, {
        metadata: { command: input.command, cwd: workingDir },
      });
    } catch (error) {
      if (isExecError(error)) {
        const output = String(error.stdout || error.stderr || error.message || '').trim();
        return toolError(`Git command failed: ${output.slice(0, 2000)}`, {
          command: input.command,
        });
      }
      return toolError(`Git command failed: ${getErrorMessage(error).slice(0, 2000)}`, {
        command: input.command,
      });
    }
  },

  checkPermissions: (input, context): PermissionResult => {
    const command = input.command.trim();

    for (const pattern of DANGEROUS_GIT_PATTERNS) {
      if (pattern.test(command)) {
        return {
          behavior: 'deny',
          message: `Dangerous Git command: ${command}`,
        };
      }
    }

    if (isReadOnlyGitCommand(command)) {
      return {
        behavior: 'allow',
        updatedInput: input,
        decisionReason: { type: 'readonly', reason: 'Read-only Git operation' },
      };
    }

    return {
      behavior: 'ask',
      message: `Execute Git: ${command}`,
    };
  },

  isReadOnly: (input) => {
    return isReadOnlyGitCommand(input.command);
  },
  isConcurrencySafe: () => false,
  isDestructive: (input) => {
    return DANGEROUS_GIT_PATTERNS.some(pattern => pattern.test(input.command));
  },

  prompt: () => 'Execute Git commands. Read-only operations are auto-allowed.',

  getToolUseSummary: (input) => `git ${input.command}`,
  getActivityDescription: (input) => `Running git ${input.command}`,
});
