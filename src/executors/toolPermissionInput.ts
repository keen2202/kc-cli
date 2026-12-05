import * as path from 'node:path';
import type { FilePatchPreview } from '../permissions/protocol.js';
import type { ExecutionEnv } from '../services/execution-env.js';
import type { ToolUseContext } from '../tools/protocol.js';
import { applyTextEdits, type TextEdit } from '../tools/shared/file-edits.js';

/** Longest operation detail surfaced to the confirmation dialog. */
const PERMISSION_DETAILS_MAX = 4000;

/**
 * Describe the command, query, or scalar arguments in an approval request.
 * The dialog caps this detail and shows file content in the diff preview.
 */
export function describeToolInputDetails(toolName: string, input: Record<string, unknown>): string | undefined {
  const lines: string[] = [];
  const add = (label: string, value: unknown): void => {
    if (value === undefined || value === null) return;
    const text = typeof value === 'string' ? value : JSON.stringify(value);
    if (text.trim() === '') return;
    lines.push(`${label}: ${text}`);
  };

  switch (toolName) {
    case 'Bash':
    case 'Run':
      if (String(input.command ?? '').trim()) lines.push(`Command:\n${String(input.command)}`);
      add('Working dir', input.cwd);
      add('Timeout (ms)', input.timeout);
      break;
    case 'FileWrite':
      add('File', input.path);
      add('Append', input.append);
      break;
    case 'FileEdit':
      add('File', input.file_path);
      if (Array.isArray(input.edits)) add('Edits', input.edits.length);
      break;
    case 'FileRestore':
      add('Action', input.action);
      add('File', input.file);
      break;
    case 'Sql':
      if (String(input.query ?? '').trim()) lines.push(`Query:\n${String(input.query)}`);
      break;
    case 'WebFetch':
      add('URL', input.url);
      break;
    case 'Git':
      add('Args', input.args);
      break;
    default: {
      // Unknown tool: surface every scalar argument so nothing is hidden.
      for (const [key, value] of Object.entries(input)) {
        if (typeof value !== 'object' || value === null) add(key, value);
      }
    }
  }

  if (lines.length === 0) return undefined;
  const text = lines.join('\n');
  return text.length > PERMISSION_DETAILS_MAX
    ? text.slice(0, PERMISSION_DETAILS_MAX) + '\n… (truncated)'
    : text;
}

/**
 * Extract content string from tool input for permission matching
 */
export function extractContentForPermission(toolName: string, input: Record<string, unknown>): string | undefined {
  // Extract the most relevant string for content-based permission rules
  switch (toolName) {
    case 'Bash':
      return input.command as string;
    case 'FileRead':
    case 'FileWrite':
    case 'Glob':
    case 'Grep':
      return input.path as string;
    case 'Git':
      return input.args as string;
    default:
      return undefined;
  }
}

/**
 * Build a diff preview for write-capable tools (FileWrite/FileEdit) so the
 * authorization dialog can show the user exactly what will change. Returns
 * undefined for tools that do not produce a file diff, or on read failure.
 */
export async function buildDiffPreview(
  toolName: string,
  input: Record<string, unknown>,
  context: ToolUseContext,
  fallbackEnv: ExecutionEnv,
): Promise<FilePatchPreview[] | undefined> {
  try {
    const fs = (context.env ?? fallbackEnv).fs;
    if (toolName === 'FileWrite') {
      const rel = input.path as string;
      if (!rel) return undefined;
      const filePath = path.resolve(context.cwd, rel);
      const exists = await fs.exists(filePath);
      const existing = exists ? await fs.readFile(filePath, 'utf-8') : null;
      const append = input.append === true;
      const content = String(input.content ?? '');
      return [{
        filePath: rel,
        oldContent: existing,
        newContent: append ? (existing ?? '') + content : content,
      }];
    }
    if (toolName === 'FileEdit') {
      const rel = input.file_path as string;
      if (!rel) return undefined;
      const filePath = path.resolve(context.cwd, rel);
      if (!(await fs.exists(filePath))) return undefined;
      const oldContent = await fs.readFile(filePath, 'utf-8');
      const edited = applyTextEdits(oldContent, input.edits as TextEdit[]);
      if ('error' in edited) return undefined;
      return [{ filePath: rel, oldContent, newContent: edited.content }];
    }
    return undefined;
  } catch {
    // Best-effort preview: never block authorization on a read error.
    return undefined;
  }
}
