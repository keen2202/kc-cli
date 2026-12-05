import type { ToolDefinition } from './protocol.js';
import { logger } from '../services/infra/index.js';
import type { ToolManifestEntry } from './manifest.js';

export { TOOL_MANIFEST, ToolPriority, type ToolManifestEntry } from './manifest.js';

/**
 * Tool module convention interface.
 * Tool directories should export either:
 * - A `tool` export (ToolDefinition)
 * - A `register` function
 * - A default export (ToolDefinition)
 */
export interface ToolModule {
  tool?: ToolDefinition;
  register?: () => ToolDefinition;
  default?: ToolDefinition;
}

/**
 * Load a tool module dynamically.
 * Extracts the tool definition from the module using the ToolModule convention.
 */
export async function loadToolModule(entry: ToolManifestEntry): Promise<ToolDefinition | undefined> {
  try {
    const mod = (await import(entry.modulePath)) as ToolModule;

    // Extract tool from module using convention order
    const toolDef = mod.tool ?? mod.default ?? mod.register?.();
    if (!toolDef) {
      logger.tools.warn(`Tool module has no tool/default/register export: ${entry.name}`, {
        modulePath: entry.modulePath,
      });
      return undefined;
    }

    return toolDef;
  } catch (error) {
    logger.tools.warn(`Failed to load tool module: ${entry.name}`, {
      modulePath: entry.modulePath,
      error: String(error),
    });
    return undefined;
  }
}
