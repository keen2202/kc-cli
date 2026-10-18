// LSP Module - Language Server Protocol client integration

export { LSPClientManager, detectLanguage } from './client.js';
export { DiagnosticCollector } from './diagnostics.js';
export { CompletionProvider, CompletionItemKind } from './completion.js';
export { NavigationProvider } from './navigation.js';
export { CodeActionProvider, CodeActionKind } from './code-actions.js';
export { DocumentManager } from './document-manager.js';
export { tool as LSPTool } from './tool.js';
export type { LSPDiagnostic, LSPHover, LSPLocation, LanguageId } from './types.js';
export type { LSPCompletionItem, CompletionResult } from './completion.js';
export type { CodeAction } from './code-actions.js';
