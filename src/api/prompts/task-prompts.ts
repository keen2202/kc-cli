// Task-specific prompt overlays

import type { TaskType } from './types.js';
import type { JobIntent, PatchExpectation } from '../../query/protocol.js';
import { tokenize, containsCjk } from '../../utils/tokenize.js';

// Pre-compiled regex patterns for task type detection (single test instead of multiple includes())
const DEBUGGING_REGEX = /bug|error|fix|debug|not\s+working|fails|crash/;
const REFACTORING_REGEX = /refactor|clean\s+up|improve|restructure|optimize/;
const DOCUMENTATION_REGEX = /document|readme|explain|comment|jsdoc|docstring/;
const CODEGEN_REGEX = /create|implement|add|write|build|new\s+feature/;

// Chinese (CJK) keyword equivalents — additive, so classification is language-robust.
const DEBUGGING_CN_REGEX = /修复|修正|错误|报错|调试|崩溃|故障|异常|不工作|失败|排查/;
const REFACTORING_CN_REGEX = /重构|清理|改进|优化|重组|简化/;
const DOCUMENTATION_CN_REGEX = /文档|说明|注释|解释|文案/;
const CODEGEN_CN_REGEX = /创建|实现|新增|添加|编写|构建|生成|新功能/;

/**
 * Detect the task type from a user message.
 * Simple heuristic-based detection (English + Chinese keyword equivalents).
 */
export function detectTaskType(message: string): TaskType {
  const lower = message.toLowerCase();

  if (DEBUGGING_REGEX.test(lower) || DEBUGGING_CN_REGEX.test(message)) return 'debugging';
  if (REFACTORING_REGEX.test(lower) || REFACTORING_CN_REGEX.test(message)) return 'refactoring';
  if (DOCUMENTATION_REGEX.test(lower) || DOCUMENTATION_CN_REGEX.test(message)) return 'documentation';
  if (CODEGEN_REGEX.test(lower) || CODEGEN_CN_REGEX.test(message)) return 'code-gen';

  return 'general';
}

// ── Task Complexity Estimation ──

export type TaskComplexity = 'simple' | 'medium' | 'complex';

export interface ComplexityEstimate {
  complexity: TaskComplexity;
  suggestedTurns: number;
}

// Pre-compiled patterns for complexity signals
const MULTI_FILE_REGEX = /\b(multiple|several|many|all|every|across|throughout)\s+(files?|directories?|modules?|packages?|components?)/i;
const CROSS_PROJECT_REGEX = /\b(entire|whole|across)\s+(project|codebase|repo|repository)/i;
const TEST_AND_IMPLEMENT_REGEX = /\b(test|spec|specs|tests?)\b.*\b(implement|create|add|build|write)\b|\b(implement|create|add|build|write)\b.*\b(test|spec|specs|tests?)\b/i;
const SINGLE_FILE_REGEX = /\b(single|one|a)\s+(file|function|method|class|module)/i;
const SIMPLE_FIX_REGEX = /\b(typo|rename|add comment|update string|change message|simple fix|quick fix)\b/i;

// Chinese (CJK) complexity signal equivalents.
const MULTI_FILE_CN_REGEX = /(?:多个|若干|许多|全部|所有|各个)\s*(?:文件|目录|模块|包|组件)/;
const CROSS_PROJECT_CN_REGEX = /(?:整个|全部|跨(?:越)?|所有)\s*(?:项目|代码库|仓库|工程)/;
const TEST_AND_IMPLEMENT_CN_REGEX = /(?:测试|单测).*(?:实现|创建|添加|编写|构建)|(?:实现|创建|添加|编写|构建).*(?:测试|单测)/;

// ── Conversational message detection ──

// Patterns that indicate a task-oriented request (code, files, changes).
// If none of these match, the message is likely conversational.
const TASK_ORIENTED_REGEX =
  /(?:fix|debug|implement|create|add|build|write|edit|refactor|optimize|improve|change|update|remove|delete|rename|migrate|upgrade|install|configure|setup|deploy|test|run|check|find|search|read|show|explain|review|analyze|format|lint|compile|commit|push|merge|branch|pr|pull request|docker|kubernetes|ci|cd|pipeline|error|bug|issue|crash|fail|broken|not working|doesn'?t work|function|class|module|file|code|api|endpoint|route|component|database|db|sql|query|schema|migration|config|env|environment|variable|import|export|dependency|package|npm|yarn|pnpm|pip|cargo|gradle|maven|make|dockerfile|docker-compose|yaml|json|xml|html|css|typescript|javascript|python|rust|go|java|c\+\+|ruby|php|swift|kotlin|shell|bash|zsh|terminal|command|cli|tool|src|test|spec|README|\.ts\b|\.js\b|\.py\b)/i;

// Greeting / small-talk patterns — these should never trigger task workflows.
const CONVERSATIONAL_GREETING_REGEX =
  /^(?:hi|hey|hello|yo|sup|good (?:morning|afternoon|evening)|howdy|hola|bonjour|ciao|你好|您好|嗨|哈[啰咯]|早上好|晚上好|下午好|こんにちは|안녕|привет)[\s!！。.]*$/i;

// Simple questions that don't imply a task.
const CONVERSATIONAL_QUESTION_REGEX =
  /^(?:what (?:can|do|are|is) you|who are you|how (?:are|do) you|tell me about yourself|what'?s up|how'?s it going)\b/i;

// CJK task-keyword tokens (2-char verbs) produced by `tokenize()`.
// Used to recognize short Chinese task requests that the ASCII heuristic misses.
const CJK_TASK_TOKENS = new Set([
  '修复', '修正', '调试', '排查', '重构', '优化', '清理', '实现', '新增', '创建',
  '添加', '编写', '构建', '生成', '查找', '搜索', '查看', '阅读', '分析', '检查',
  '部署', '测试', '文档', '修改', '更新', '删除', '移除', '重命名', '配置', '安装',
  '运行', '执行', '提交', '合并', '重组', '重写', '迁移', '升级', '集成',
]);

/**
 * Detect whether a user message is purely conversational (greeting, small talk,
 * simple capability question) rather than a task-oriented request.
 *
 * Conversational messages should bypass the planning phase and not receive
 * inflated turn budgets.
 */
export function isConversationalMessage(message: string): boolean {
  const trimmed = message.trim();
  const len = trimmed.length;

  // Empty or whitespace-only
  if (len === 0) return true;

  // Greetings (any language)
  if (CONVERSATIONAL_GREETING_REGEX.test(trimmed)) return true;

  // Capability / self-intro questions
  if (CONVERSATIONAL_QUESTION_REGEX.test(trimmed)) return true;

  // Short messages (< 40 chars) with no task-oriented keywords.
  // For CJK input the length heuristic is unreliable, so also check whether the
  // tokenized message hits a Chinese task keyword before declaring it chit-chat.
  if (len < 40) {
    const hitsTask =
      TASK_ORIENTED_REGEX.test(trimmed) ||
      (containsCjk(trimmed) && tokenize(trimmed).some((t) => CJK_TASK_TOKENS.has(t)));
    return !hitsTask;
  }

  return false;
}

/**
 * Estimate task complexity based on the user message.
 * Used to adapt the turn budget dynamically.
 */
export function estimateTaskComplexity(message: string): ComplexityEstimate {  const trimmed = message.trim();
  const lower = trimmed.toLowerCase();
  const length = trimmed.length;

  // Conversational / non-task messages need minimal turn budget
  if (isConversationalMessage(trimmed)) {
    return { complexity: 'simple', suggestedTurns: 5 };
  }

  // Simple signals
  if (length < 80 && SIMPLE_FIX_REGEX.test(lower)) {
    return { complexity: 'simple', suggestedTurns: 20 };
  }
  if (length < 100 && SINGLE_FILE_REGEX.test(lower)) {
    return { complexity: 'simple', suggestedTurns: 20 };
  }
  if (DOCUMENTATION_REGEX.test(lower) && length < 200) {
    return { complexity: 'simple', suggestedTurns: 20 };
  }

  // Complex signals
  let complexityScore = 0;
  if (CROSS_PROJECT_REGEX.test(lower) || CROSS_PROJECT_CN_REGEX.test(trimmed)) complexityScore += 2;
  if (MULTI_FILE_REGEX.test(lower) || MULTI_FILE_CN_REGEX.test(trimmed)) complexityScore += 1;
  if (TEST_AND_IMPLEMENT_REGEX.test(lower) || TEST_AND_IMPLEMENT_CN_REGEX.test(trimmed)) complexityScore += 1;
  if (length > 500) complexityScore += 1;
  if (length > 1000) complexityScore += 1;

  if (complexityScore >= 2) {
    return { complexity: 'complex', suggestedTurns: 80 };
  }

  // Default to medium
  return { complexity: 'medium', suggestedTurns: 40 };
}

// ─── Job intent inference (JTR-SPEC §4.2 / JT-02) ────────────────────
//
// Intent is a candidate, not an authorization grant. The trusted host turns
// this candidate into a JobContract; the permission engine still decides what
// may run. Explicit read-only instructions beat modification keywords, and an
// ambiguous message defaults to the safe `inspect` intent.

/** Explicit "do not modify" instructions (stronger than a topic keyword). */
const EXPLICIT_READ_ONLY_REGEX =
  /\b(?:do\s+not|don't|never|without)\s+(?:modif(?:y|ying)|chang(?:e|ing)|edit(?:ing)?|touch(?:ing)?|writ(?:e|ing)|alter(?:ing)?|patch(?:ing)?)\b|\bread[\s-]?only\b|\b(?:review|analy[sz]e|inspect|examine)\s+only\b|\bonly\s+(?:review|analy[sz]e|inspect|read)\b/i;
const EXPLICIT_READ_ONLY_CN_REGEX =
  /只读|只分析|仅分析|只查看|仅查看|不要修改|不要改|不修改|别改|勿改|不要动|无需修改|不需要修改|不要变更|仅做分析/;

/** Topic hints that usually mean inspection when no stronger verb is present. */
const INSPECT_HINT_REGEX =
  /\b(review|analy[sz]e|inspect|examine|investigate|audit|explain|describe|summari[sz]e|understand)\b/i;
const INSPECT_HINT_CN_REGEX = /审查|分析|查看|调研|解释|说明|了解|评估|诊断/;

/** Requests that primarily run an existing validation command. */
const VALIDATE_REGEX =
  /\b(?:run|execute|start)?\s*(?:the\s+)?(?:tests?|test\s+suite|type[\s-]?check|lint|build|validation|verify)\b|\bvalidate\b/i;
const VALIDATE_CN_REGEX =
  /运行测试|跑测试|执行测试|测试一下|验证|类型检查|构建检查|单测|检查构建|检查(?:一下)?(?:构建|测试|类型|编译|单测)|(?:跑|运行|执行)(?:一下)?(?:测试|构建|单测)/;

/** Requests that ask for a workspace change. */
const MODIFY_REGEX =
  /\b(fix(?:ed|es|ing)?|implement(?:ed|s|ing)?|add(?:ed|s|ing)?|create(?:d|s|ing)?|update(?:d|s|ing)?|change(?:d|s|ing)?|modif(?:y|ied|ies|ying)|edit(?:ed|s|ing)?|refactor(?:ed|s|ing)?|remove(?:d|s|ing)?|delete(?:d|s|ing)?|rename(?:d|s|ing)?|migrat(?:e|ed|ing)|upgrad(?:e|ed|ing)|writ(?:e|ten|ing)|patch(?:ed|ing)?|repair(?:ed|ing)?|replac(?:e|ed|ing))\b/i;
const MODIFY_CN_REGEX = /修复|实现|新增|添加|修改|更新|删除|移除|重命名|重构|迁移|升级|编写|补丁|改成|改为|替换/;

/** Explicitly optional changes / already-fixed phrasing. */
const MAY_CHANGE_REGEX =
  /\b(?:if\s+(?:needed|necessary|required)|may\s+change|optional\s+changes?|already\s+fixed|no\s+changes?\s+(?:are\s+)?needed|nothing\s+to\s+change)\b/i;
const MAY_CHANGE_CN_REGEX = /如有必要|按需|可选修改|已经修复|已修复|无需改动|不需要改动|不用改|无需变更/;

/** Result of the intent heuristic. */
export interface JobIntentInference {
  intent: JobIntent;
  patchExpectation: PatchExpectation;
  /** An explicit "do not modify" instruction was present. */
  explicitReadOnly: boolean;
  /** No actionable verb was found; the safe default is inspection. */
  ambiguous: boolean;
}

/**
 * Infer the candidate job intent and patch expectation from a user message.
 *
 * This is intentionally deterministic and local: no LLM call, no keyword list
 * expansion that could grant authorization. The caller must still create a
 * host-owned contract and apply the permission envelope.
 */
export function inferJobIntent(message: string): JobIntentInference {
  const text = message.trim();
  const lower = text.toLowerCase();

  const explicitReadOnly =
    EXPLICIT_READ_ONLY_REGEX.test(lower) || EXPLICIT_READ_ONLY_CN_REGEX.test(text);
  if (explicitReadOnly) {
    return {
      intent: 'inspect',
      patchExpectation: 'must_not_change',
      explicitReadOnly: true,
      ambiguous: false,
    };
  }

  const wantsModify = MODIFY_REGEX.test(lower) || MODIFY_CN_REGEX.test(text);
  const wantsValidate = VALIDATE_REGEX.test(lower) || VALIDATE_CN_REGEX.test(text);

  if (wantsModify) {
    const optional = MAY_CHANGE_REGEX.test(lower) || MAY_CHANGE_CN_REGEX.test(text);
    return {
      intent: 'modify',
      patchExpectation: optional ? 'may_change' : 'must_change',
      explicitReadOnly: false,
      ambiguous: false,
    };
  }

  if (wantsValidate) {
    return {
      intent: 'validate',
      patchExpectation: 'must_not_change',
      explicitReadOnly: false,
      ambiguous: false,
    };
  }

  const hasInspectHint =
    INSPECT_HINT_REGEX.test(lower) || INSPECT_HINT_CN_REGEX.test(text);
  return {
    intent: 'inspect',
    patchExpectation: 'must_not_change',
    explicitReadOnly: false,
    ambiguous: !hasInspectHint,
  };
}

/**
 * Planning-phase completion guidance must match the job intent. The original
 * message unconditionally said "You may now edit files", which pushed
 * read-only jobs toward unauthorized edits.
 */
export function planningCompletionMessage(intent: JobIntent): string {
  switch (intent) {
    case 'modify':
      return '## Planning Phase Complete\n\nYou may now edit files. Proceed with implementation, then verify the change.';
    case 'validate':
      return '## Planning Phase Complete\n\nDo not edit source files. Run the agreed validation checks and report the actual exit status and evidence.';
    case 'inspect':
    default:
      return '## Planning Phase Complete\n\nDo not modify any files. Continue the read-only investigation and report findings with evidence.';
  }
}
