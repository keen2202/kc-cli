import type { ToolCall, ToolResult } from '../core/conversation.js';
import { getState } from '../bootstrap/state.js';
import { getOperationAuditLog } from '../services/observability/index.js';
import { logger } from '../services/infra/index.js';
import { getErrorMessage } from '../utils/errors.js';
import { redactTruncated } from '../utils/redact.js';

/**
 * T6 (M1): high-risk tools whose executions are recorded to the unified
 * operation audit log (writes/deletes, command and network tools). Read-only
 * tools (FileRead/Grep/Glob/…) are intentionally excluded to avoid noise.
 */
const AUDITED_TOOLS = new Set<string>([
  'FileWrite', 'FileEdit', 'FileRestore', 'Bash', 'Run', 'Sql', 'WebFetch', 'Git',
]);

/**
 * Build a short, content-free summary of a tool's input for the audit log.
 * Only the operation target (path/command/url/args) is surfaced — never file
 * content — and the caller redacts + length-caps the result.
 */
function summarizeToolInput(toolName: string, input: Record<string, unknown>): string {
  switch (toolName) {
    case 'Bash':
    case 'Run':
      return String(input.command ?? '');
    case 'FileWrite':
      return String(input.path ?? '');
    case 'FileEdit':
      return String(input.file_path ?? '');
    case 'FileRestore':
      return `${String(input.action ?? '')} ${String(input.file ?? '')}`.trim();
    case 'Sql':
      return String(input.query ?? '');
    case 'WebFetch':
      return String(input.url ?? '');
    case 'Git':
      return String(input.args ?? '');
    default:
      return '';
  }
}

export class ToolOperationAudit {
  /**
   * T6 (M1): record a high-risk tool operation to the unified audit log.
   * Best-effort and never throws — but failures are counted and logged (O6):
   * a silently missing audit trail cannot be reconstructed after the fact.
   */
  private auditFailureCount = 0;

  /** Number of failed audit writes since executor creation (diagnostics). */
  get failureCount(): number {
    return this.auditFailureCount;
  }

  record(toolCall: ToolCall, result: ToolResult, startTime: number): void {
    if (!AUDITED_TOOLS.has(toolCall.toolName)) return;
    try {
      const metadata = (result.metadata ?? {}) as Record<string, unknown>;
      getOperationAuditLog().record({
        sessionId: this.getSessionIdSafe(),
        tool: toolCall.toolName,
        inputSummary: summarizeToolInput(
          toolCall.toolName,
          toolCall.input as Record<string, unknown>,
        ),
        permissionDecision: this.classifyAuditDecision(result),
        sandboxed: metadata.sandboxed === true,
        isError: result.isError === true,
        durationMs: Date.now() - startTime,
        backupPath: typeof metadata.backupPath === 'string' ? metadata.backupPath : undefined,
        timedOut: result.timedOut === true ? true : undefined,
      });
    } catch (error) {
      // Auditing is best-effort; swallow the error but leave a trace.
      this.auditFailureCount++;
      logger.audit.warn('operation audit record failed', {
        toolName: toolCall.toolName,
        sessionId: this.getSessionIdSafe(),
        failureCount: this.auditFailureCount,
        reason: redactTruncated(getErrorMessage(error)),
      });
    }
  }

  /** Classify the permission-gate outcome from the tool result output. */
  private classifyAuditDecision(result: ToolResult): 'allow' | 'deny' {
    const out = typeof result.output === 'string' ? result.output : '';
    if (
      result.isError &&
      (out.startsWith('Permission denied') ||
        out.includes('requires sandbox but no sandbox backend'))
    ) {
      return 'deny';
    }
    return 'allow';
  }

  /** Read the active session ID, defaulting to 'unknown' when state is absent. */
  private getSessionIdSafe(): string {
    try {
      // @global-state Audit entries follow the active session after a resume.
      return getState().sessionId;
    } catch (error) {
      // O6: the 'unknown' fallback is intentional (state can be absent in narrow
      // harnesses) — but it must not be silent. Warn once, not per audit entry.
      if (!this.sessionIdFallbackWarned) {
        this.sessionIdFallbackWarned = true;
        logger.audit.warn('audit session id unavailable — recording as "unknown"', {
          reason: getErrorMessage(error),
        });
      }
      return 'unknown';
    }
  }
  private sessionIdFallbackWarned = false;
}
