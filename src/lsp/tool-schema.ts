import { z } from 'zod';

export const LSPInputSchema = z.object({
  action: z.enum(['diagnostics', 'hover', 'definition']).describe('LSP action to perform'),
  filePath: z.string().describe('Path to the file'),
  line: z.number().optional().describe('Line number (0-indexed, for hover/definition)'),
  character: z.number().optional().describe('Character position (0-indexed, for hover/definition)'),
  content: z.string().optional().describe('File content (for diagnostics)'),
  severity: z.enum(['all', 'errors', 'warnings']).default('all').describe('Diagnostic severity filter'),
});

export type LSPInput = z.infer<typeof LSPInputSchema>;
