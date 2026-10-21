// Job scope upper bound (JT-02).
//
// This lives in `utils/` because it is a pure boundary check shared by the
// query layer and the tool layer; `src/tools` must not import `src/query`
// (architecture boundary). The structural interface keeps the dependency
// direction clean while a full `JobContract` remains assignable to it.
//
// The check can only reject. Returning `allowed: true` is never an approval.

import * as path from 'path';

/** Minimal contract fields needed for an upper-bound decision. */
export interface JobScopeBoundary {
  intent: 'inspect' | 'modify' | 'validate';
  patchExpectation: 'must_not_change' | 'may_change' | 'must_change';
  workspaceRoot: string;
  /** Empty means "the workspace root is the bound", never "allow everything". */
  writablePaths: string[];
}

export interface JobScopeDecision {
  allowed: boolean;
  reason?: string;
}

/**
 * Pure scope check used before an operation is attempted.
 *
 * A `must_not_change` contract rejects every write path. An empty writable
 * list means the whole workspace root is the bound, not the filesystem.
 */
export function isPathWithinJobScope(contract: JobScopeBoundary, candidate: string): boolean {
  if (contract.patchExpectation === 'must_not_change') return false;
  if (candidate.includes('\0')) return false;

  // A path written with a foreign absolute-path syntax must never be treated
  // as a relative child of the workspace. In particular, on POSIX
  // `path.resolve(root, 'C:\\Windows\\system.ini')` joins the drive string as a
  // literal filename, which would incorrectly pass the containment check.
  // Reject Windows drive/UNC forms when not running on Windows. On Windows,
  // native path.resolve/path.relative below still verifies the actual share or
  // drive against the contract root.
  if (process.platform !== 'win32') {
    if (/^[A-Za-z]:/.test(candidate)) return false;
    if (candidate.startsWith('\\\\') || candidate.startsWith('//')) return false;
  }

  // Backslashes are path separators on Windows but ordinary filename bytes on
  // POSIX. The job scope is a security boundary, so reject a `..` segment in
  // either spelling rather than allowing a cross-platform escape to be hidden
  // inside a literal POSIX filename.
  if (candidate.replace(/\\/g, '/').split('/').includes('..')) return false;

  const absolute = path.resolve(contract.workspaceRoot, candidate);
  const relative = path.relative(contract.workspaceRoot, absolute);
  if (relative.length === 0) {
    return contract.writablePaths.length === 0;
  }
  if (path.isAbsolute(relative) || relative === '..' || relative.startsWith(`..${path.sep}`)) {
    return false;
  }
  if (contract.writablePaths.length === 0) return true;

  const normalized = relative.split(path.sep).join('/');
  return contract.writablePaths.some(
    (allowed) => normalized === allowed || normalized.startsWith(`${allowed}/`),
  );
}

const MUTATING_FILE_TOOLS = new Set(['FileWrite', 'FileEdit', 'FileRestore', 'NotebookEdit']);

const PATH_INPUT_KEY: Record<string, string> = {
  FileWrite: 'path',
  FileEdit: 'file_path',
  FileRestore: 'file',
};

const GIT_MUTATION_REGEX =
  /\b(add|commit|checkout|reset|clean|stash|merge|rebase|push|pull|rm|mv|apply|restore|switch|tag)\b/i;

/**
 * Reject out-of-scope paths and mutating tools for a job upper bound.
 *
 * Shell effects stay bound by the permission engine and sandbox until the
 * shared OperationExecutor (JT-03) covers arbitrary commands.
 */
export function evaluateJobToolScope(
  contract: JobScopeBoundary,
  toolName: string,
  input: Record<string, unknown>,
): JobScopeDecision {
  if (contract.patchExpectation === 'must_not_change') {
    if (MUTATING_FILE_TOOLS.has(toolName)) {
      // FileRestore list is read-only history, not a write.
      if (!(toolName === 'FileRestore' && input.action === 'list')) {
        return {
          allowed: false,
          reason:
            `Tool "${toolName}" is blocked by the job contract ` +
            `(intent ${contract.intent}, patchExpectation must_not_change).`,
        };
      }
    }
    if (toolName === 'Git') {
      const args = Array.isArray(input.args) ? input.args.join(' ') : String(input.args ?? '');
      if (GIT_MUTATION_REGEX.test(args)) {
        return {
          allowed: false,
          reason: `Git mutation "${args.slice(0, 120)}" is blocked by a must_not_change job.`,
        };
      }
    }
  }

  // JT-04: direct shell Git mutations bypass the job-owned commit preflight in
  // GitTool. Require explicit delivery to go through GitTool (which checks
  // staged-path ownership) rather than allowing a job to mutate index/HEAD via
  // Bash/Run.
  if (
    (toolName === 'Bash' || toolName === 'Run') &&
    contract.patchExpectation !== 'must_not_change'
  ) {
    const command = typeof input.command === 'string' ? input.command : '';
    if (
      /\bgit\s+(?:add|stage|commit|reset|checkout|switch|restore|clean|stash|merge|rebase|push|pull|rm|mv|apply|tag)\b/i.test(
        command,
      )
    ) {
      return {
        allowed: false,
        reason:
          'Direct Git mutations through shell commands are blocked; use the Git tool ' +
          'so job-owned staging/commit attribution is enforced.',
      };
    }
  }

  const key = PATH_INPUT_KEY[toolName];
  if (key) {
    const candidate = input[key];
    if (typeof candidate === 'string' && candidate.length > 0) {
      if (!isPathWithinJobScope(contract, candidate)) {
        return {
          allowed: false,
          reason:
            `Path "${candidate}" is outside the job write scope ` +
            `(${contract.writablePaths.length > 0 ? contract.writablePaths.join(', ') : 'workspace root'}).`,
        };
      }
    }
  }

  return { allowed: true };
}
