// Permission rule matching and management

import type { PermissionRule, PermissionRuleValue, PermissionBehavior } from '../permissions/protocol.js';
import { getCacheManager } from '../services/cache/index.js';

/**
 * Parse rule string into PermissionRuleValue
 * Format: "ToolName" or "ToolName(contentPattern)"
 * "*" (or "*(contentPattern)") matches any tool name
 * Examples: "Bash", "Bash(ls *)", "Bash(git commit:*)", "FileWrite(/src/*)", "*", "*(rm *)"
 */
export function parseRuleString(ruleString: string): PermissionRuleValue {
  const match = ruleString.match(/^(\*|[A-Za-z]+)(?:\((.+)\))?$/);

  if (!match) {
    return {
      toolName: ruleString,
      ruleContent: undefined,
    };
  }

  return {
    toolName: match[1]!,
    ruleContent: match[2],
  };
}

/**
 * Format PermissionRuleValue back to string
 */
export function formatRuleString(ruleValue: PermissionRuleValue): string {
  if (!ruleValue.ruleContent) {
    return ruleValue.toolName;
  }
  return `${ruleValue.toolName}(${ruleValue.ruleContent})`;
}

/**
 * Check if content matches rule pattern
 */
export function matchRuleContent(pattern: string, content: string): boolean {
  // Handle prefix pattern (ends with *)
  if (pattern.endsWith(':*')) {
    const prefix = pattern.slice(0, -2);
    return content.startsWith(prefix);
  }

  // Handle wildcard pattern
  if (pattern.includes('*') || pattern.includes('?')) {
    return matchWildcardPattern(pattern, content);
  }

  // Exact match
  return pattern === content;
}

/**
 * Match wildcard pattern (supports * and ?)
 * Caches compiled regex patterns for repeated use.
 */
const wildcardRegexCache = getCacheManager().getOrCreate<RegExp>(
  'wildcard-regex', 'permission', { maxSize: 500 }
);

function matchWildcardPattern(pattern: string, text: string): boolean {
  const cached = wildcardRegexCache.get(pattern);
  if (cached) return cached.test(text);
  const regexPattern = pattern
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*/g, '.*')
    .replace(/\?/g, '.');
  const regex = new RegExp(`^${regexPattern}$`, 'i');
  wildcardRegexCache.set(pattern, regex);
  return regex.test(text);
}

/**
 * Create permission rules from configuration
 */
export function createRulesFromConfig(
  source: import('../permissions/protocol.js').PermissionRuleSource,
  behavior: PermissionBehavior,
  rules: string[]
): PermissionRule[] {
  return rules.map(ruleString => ({
    source,
    ruleBehavior: behavior,
    ruleValue: parseRuleString(ruleString),
  }));
}

/**
 * Merge rules from multiple sources.
 * Priority: policy > flag > project > user > local > cliArg > session.
 * When multiple rules match the same tool+pattern, the most restrictive
 * behavior wins: deny > ask > allow.
 */
export function mergeRuleSets(ruleSets: PermissionRule[][]): PermissionRule[] {
  const merged: PermissionRule[] = [];
  const seen = new Map<string, { rule: PermissionRule; index: number }>();

  // Behavior strictness: higher = more restrictive
  const BEHAVIOR_RANK: Record<string, number> = { allow: 0, ask: 1, deny: 2 };

  // Higher priority sources processed last (they override)
  for (const rules of [...ruleSets].reverse()) {
    for (const rule of rules) {
      const key = formatRuleString(rule.ruleValue);
      const existing = seen.get(key);
      if (!existing) {
        seen.set(key, { rule, index: merged.length });
        merged.push(rule);
      } else {
        // Keep the most restrictive behavior
        const existingRank = BEHAVIOR_RANK[existing.rule.ruleBehavior] ?? 0;
        const newRank = BEHAVIOR_RANK[rule.ruleBehavior] ?? 0;
        if (newRank > existingRank) {
          merged[existing.index] = rule;
          seen.set(key, { rule, index: existing.index });
        }
      }
    }
  }

  return merged;
}

/**
 * Check if any deny rule matches
 */
export function matchesAnyDenyRule(
  rules: PermissionRule[],
  toolName: string,
  content?: string
): boolean {
  for (const rule of rules) {
    if (rule.ruleValue.toolName !== toolName) {
      continue;
    }

    if (!rule.ruleValue.ruleContent) {
      return true; // Entire tool is denied
    }

    if (content && matchRuleContent(rule.ruleValue.ruleContent, content)) {
      return true;
    }
  }

  return false;
}

/**
 * Check if any allow rule matches
 */
export function matchesAnyAllowRule(
  rules: PermissionRule[],
  toolName: string,
  content?: string
): boolean {
  for (const rule of rules) {
    if (rule.ruleValue.toolName !== toolName) {
      continue;
    }

    if (!rule.ruleValue.ruleContent) {
      return true; // Entire tool is allowed
    }

    if (content && matchRuleContent(rule.ruleValue.ruleContent, content)) {
      return true;
    }
  }

  return false;
}
