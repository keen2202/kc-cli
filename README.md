# KC-CLI: Intelligent CLI Agent System

An AI-powered intelligent CLI assistant for software development, inspired by Claude Code's architecture. Architecture patterns derived from comparative analysis of PilotDeck (OpenBMB) and pi (earendil-works) projects.

## v3.2 Highlights

- 🔬 **Offline Experiment Runtime**: default-off catalog overlay for prompt surfaces / runtime policy (`src/experiments/**` + `scripts/agp/**`); SEPL self-evolution loop was removed as dead code — not a product feature
- 🔒 **Sandbox Security**: Shell commands run in isolated sandboxes (Docker/Bubblewrap/seccomp) with network isolation, resource limits, and escape detection. **Hard-fails by default** if no sandbox backend is available — set `KC_SANDBOX_FAIL_IF_NO_SANDBOX=false` to opt out (NOT recommended for production). macOS requires Docker Desktop; Linux needs only `apt install bubblewrap`.
- 🎨 **Redesigned UI**: ink/React terminal UI with sidebar (Tools/Files/Tasks/Memory), diff preview, command palette, focus-stack dialogs, theme system, multi-panel layout
- 🔌 **LSP Integration**: Code completions, diagnostics, go-to-definition, find references, rename, quick fixes for 7 languages
- 🧠 **Smart Model Adaptation**: Provider-specific prompts, dynamic parameter tuning, tiktoken-based token estimation
- 🧪 **5600+ Tests**: Comprehensive test suite across 360+ files
- ✅ **Trusted Job Runtime**: explicit `JobContract` (intent / patch expectation / writable scope / required checks), shared controlled-operation boundary for tools **and** verification, versioned `JobOutcome` (succeeded / unverified / unresolved / blocked / failed / cancelled), durable append-only job ledger, crash-recovery reconciliation and cost reservations with shared parent budgets
- 🛡️ **Runtime Monitoring**: Sandbox resource monitoring (Docker stats, /proc), image management, and probe-based isolation verification
- 🪟 **Windows Sandbox**: Native isolation via Windows Sandbox (WSB)
- 🌳 **Session Tree**: Non-linear conversations with branching, checkout, merge, and branch summaries
- 🎯 **Budget Enforcement**: Proactive token budget limits per session, turn, tool result, and sub-agent
- ⚡ **Tiered Compaction**: Four-engine compaction system (CachedMicro, Snip, Full, Force) with priority-based selection
- 🔀 **Steering System**: Inject messages mid-execution via `steer()` or after completion via `followUp()` (Ctrl+I)
- 🔌 **Contribution Plugins**: Plugin system with 5 contribution types (tools, hooks, permissionRules, prompts, mcpServers)
- 📐 **Protocol-First Design**: Per-module protocol.ts files for clean interface boundaries
- 🧩 **ExecutionEnv Abstraction**: Swappable FileSystem/Shell backends for testable, isolatable tools
- ❌ **Typed Error Handling**: KCError with 20 stable error codes and unified tool error-handling wrappers

## Features

- **Modular Tools**: 23 built-in tools with single-phase execution (`call` + permission check + plugin preToolUse/postToolUse hooks) — Bash, file I/O, file restore, search, Git, SQL, Docker, deployment, task management, sub-agent spawning, team orchestration, and LSP code intelligence
- **Multi-LLM Support**: Anthropic Claude, OpenAI GPT, DeepSeek, Qwen (DashScope), GLM (Zhipu AI), Mimo, Kimi, Step, Google Gemini, OpenAI-compatible, and Ollama (local); 9 stream event types including thinking_delta
- **Permission System**: 6-step deny-first security with bypass-immune safety checks, protected paths, auto-classifier, and plugin-contributed rules (Step 3.5)
- **Sandbox Isolation**: Docker/Bubblewrap/seccomp backends with per-tool policies, seccomp profiles, and resource limits
- **LSP Code Intelligence**: Language server integration for TypeScript, Go, Python, Rust, Java, C++, Ruby
- **Multi-Agent Orchestration**: Spawn sub-agents with isolated QueryEngine instances, permission cascading, event bus coordination, and budget enforcement
- **Memory System**: File-based persistent memory with YAML frontmatter, relevance search, and 4 discrete types (user/feedback/project/reference)
- **Tiered Compaction**: Four-engine system (CachedMicro → Snip → Full → Force) with priority-based selection and result caching
- **Session Tree**: Non-linear conversations with branching (`/branch`), checkout (`/checkout`), merge, and tree visualization (`/history`)
- **Steering**: Inject messages mid-execution via `steer()` or after completion via `followUp()`; Ctrl+I toggle in UI
- **Budget Enforcement**: Proactive token limits per session/turn/tool-result/sub-agent; with a versioned price profile, per-request cost **reservations** settle against real usage and are shared by sub-agents
- **Trusted Job Runtime**: `JobContract` authorization envelope, controlled operation execution (permissions + sandbox + timeout for tools and required checks), versioned verification evidence, one terminal `JobOutcome` per job, durable ledger with crash-recovery reconciliation, and optional Git-worktree isolation for writing sub-agents
- **Plugin Contributions**: Plugins can contribute tools, hooks, permission rules, prompt templates, and MCP server configs
- **Typed Errors**: `KCError` with 20 stable codes (api_rate_limit, tool_timeout, budget_exceeded, etc.); never swallow errors silently
- **ExecutionEnv**: Swappable FileSystem/Shell abstraction; MockExecutionEnv for testing without real I/O
- **Session Management**: Session persistence, archival, pruning, and recovery with configurable retention
- **Interactive REPL**: Terminal UI with sidebar, diff preview, command palette, model selector, and steer mode
- **Node.js Compatible**: Requires Node.js 22+ (no Bun required)

## Quick Start

### Prerequisites

- Node.js 22 or higher (required by ink 7; Node 20 reached end-of-life)
- npm or yarn
- API key for your chosen LLM provider
- **Sandbox backend** (default `auto` — hard-fail if none available):
  - **Linux**: `sudo apt install bubblewrap`
  - **macOS**: Docker Desktop (`brew install --cask docker`)
  - **Windows**: Docker Desktop (`winget install Docker.DockerDesktop`) or enable the Windows Sandbox optional feature
  - Default backend is `auto` (Linux → bubblewrap, macOS/Windows → docker; Windows falls back through `windows-sandbox`)
  - Local unit tests set `KC_SANDBOX_FAIL_IF_NO_SANDBOX=false` via `test/setup.ts` so they run without a backend
  - For a headless Windows dev box without Docker: `KC_SANDBOX_FAIL_IF_NO_SANDBOX=false` (NOT for production)

### Installation

**Prerequisites:** See [Prerequisites](#prerequisites) above — you need Node.js 22+, a sandbox backend, and at least one LLM provider's API key.

```bash
# 1. Clone the repository
git clone <repo-url>
cd kc-cli

# 2. Install dependencies
npm install

# 3. Configure environment (copy the template, then set KC_API_KEY and KC_PROVIDER)
cp .env.example .env

# 4. (Optional) Build TypeScript to dist/ — not required for development
npm run build

# 5. Verify the install
npm run typecheck   # Should finish with no type errors
```

> **Note:** The package declares a `kc` bin (`dist/main.js`). From a checkout you
> normally run it through the npm scripts (`npm run kc`), directly with
> `node dist/main.js` after a build, or — after `npm run test:package` packs and
> installs the tarball outside the repo — as `kc`.

**Run it:**

```bash
npm run kc                               # Interactive REPL
npm run kc -- "List all files here"      # Single-prompt mode
# After `npm run build`:
node dist/main.js -- "List all files here"
```

### Run one unattended job (recommended first path)

A job is one prompt with an explicit authorization envelope and a machine-checkable outcome. The agent loop ending is **not** success — exit `0` means the job's contract checks passed.

```bash
# 1) Pin the provider/model you intend to use (no silent cross-provider default).
export KC_PROVIDER=deepseek
export KC_MODEL=deepseek-v4-pro
export KC_API_KEY=sk-xxx

# 2) Static, offline readiness check: model/config/toolchain/sandbox.
#    No network probe, no model pull, no paid request.
kc readiness --cwd ./my-project            # exit 1 + blocking reasons when not ready
kc readiness --json --cwd ./my-project     # machine-readable

# 3) Run a narrow, budgeted inspect job (contract forbids writes).
kc --print --cwd ./my-project \
   --job-mode inspect --max-turns 12 --max-budget 0.50 \
   "Review the permission system. Do not modify any files."

# 4) Review the outcome before trusting it.
echo $?                                  # 0 only when the job outcome is succeeded
cat .kc-cli/reports/<session>-*.md       # acceptance report (when written)
git diff                                 # edits are never auto-committed
```

`--job-mode inspect|modify|validate` and `--job-contract <path>` can only **tighten** the inferred job; a project config or a contract file can never widen the operator's authorization. Required checks reference operator-approved commands and run through the same permission + sandbox + timeout boundary as tools — see [Trusted Job Runtime](#trusted-job-runtime).

> From a checkout, substitute `npm run kc --` for `kc` in the commands above (e.g. `npm run kc -- readiness --cwd .`). `kc` is the installed bin name from the published/packed package.

### Configuration

```bash
# DeepSeek (default)
export KC_API_KEY=sk-xxx

# Anthropic
export KC_API_KEY=sk-ant-xxx
export KC_PROVIDER=anthropic

# OpenAI
export KC_API_KEY=sk-xxx
export KC_PROVIDER=openai
export KC_API_BASE_URL=https://api.openai.com/v1

# Qwen (DashScope)
export KC_API_KEY=sk-xxx
export KC_PROVIDER=qwen

# GLM (Zhipu AI)
export KC_API_KEY=xxx
export KC_PROVIDER=glm

# Ollama (local)
export KC_PROVIDER=ollama
export KC_API_BASE_URL=http://localhost:11434

# Sandbox (required by default)
export KC_SANDBOX_BACKEND=auto   # auto | bubblewrap | docker | seccomp | windows-sandbox | noop
export KC_SANDBOX_FAIL_IF_NO_SANDBOX=true  # Set false to skip sandbox (dev only)
```

#### Versioned price profiles (measured cost + strict dollar)

Budget enforcement works without prices (token limits), but measured USD cost and
per-request reservations need a **versioned** profile in project/user settings:

```json
{
  "pricing": {
    "maxOutputTokensPerRequest": 4096,
    "profiles": [
      {
        "id": "deepseek-v4-pro-2026-10",
        "version": "2026-10-01",
        "provider": "deepseek",
        "modelPattern": "deepseek-v4-pro",
        "inputPer1k": 0.14,
        "outputPer1k": 0.28,
        "source": "provider pricing page, checked 2026-10-01",
        "updatedAt": "2026-10-01"
      }
    ]
  }
}
```

`modelPattern: "*"` covers a provider-wide price. Without a matching profile,
`actualCostUsd` stays `null` (never fabricated), no dollar reservation is taken,
and `kc readiness --strict-dollar` blocks. Prices are operator-supplied data:
re-check them against the provider before relying on budget numbers.

#### Approved verification checks

A job's required checks may only reference commands the operator registered in
settings — the model (and a `--job-contract` file) can narrow the plan but never
add a command:

```json
{
  "job": {
    "commands": [
      { "commandId": "typecheck", "command": "npm run typecheck", "timeoutMs": 120000, "label": "Type check" }
    ],
    "checks": [
      { "id": "types", "commandId": "typecheck", "required": true }
    ]
  }
}
```

`kc readiness` validates the plan before a job starts: a check that references an\nunregistered command, a duplicate check id, or an invalid command (bad cwd/timeout)\nblocks with a concrete fix. Checks run through the same controlled boundary as tools (permission decision →
sandbox policy → timeout/process-tree kill), and the real exit code plus
workspace/environment digests become versioned evidence.

To share one budget across processes (for example a parent job and a
subprocess tool host), point both at the same lock-backed ledger file:

```bash
export KC_BUDGET_LEDGER_FILE="$HOME/.kc-cli/budget/session.json"
```

Reservations are then serialized through an exclusive lock: a crashed holder's
lock is reclaimed, a live holder is never bypassed, and a corrupt or
limit-mismatched file fails closed instead of resetting spend.

See `.env.example` for all available environment variables.

## Usage

### Interactive Mode

```bash
npm run kc
```

### Single Prompt Mode

```bash
npm run kc -- "Find all TypeScript files"
npm run kc -- "Create a simple HTTP server"
npm run kc -- "Search for 'TODO' in the codebase"
```

### Commands

```bash
npm run kc -- config   # Show configuration
npm run kc -- tools    # List available tools
```

### Options

```
Options:
  -c, --cwd <directory>       Working directory
  -m, --mode <mode>           Permission mode (default/bypassPermissions/dontAsk/acceptEdits/auto/plan)
  --model <model>             LLM model to use (required when the provider has no known default)
  --provider <provider>       LLM provider (anthropic/openai/deepseek/qwen/glm/mimo/kimi/step/gemini/openai-compatible/ollama)
  --max-turns <number>        Maximum number of agent turns
  --max-budget <amount>       Maximum budget in USD
  --job-mode <mode>           Job intent: inspect|modify|validate (may only tighten inference)
  --job-contract <path>       Job contract suggestion (may only narrow the inferred job)
  --auto-extend-turns         Extend the turn budget while progress is detected
  --print                     Print response and exit
  --json / --json-pretty      NDJSON event stream (stdout) / formatted JSON
  --resume [sessionId]        Resume a saved session (defaults to latest for this cwd)
  --continue                  Resume the latest session for this cwd
  --dangerously-skip-permissions  Auto-approve non-interactive 'ask' decisions (accepts risk)
  --bypass-permissions        Bypass permission checks (requires KC_ALLOW_BYPASS=1)
  -v, --verbose               Enable verbose output
  --bare                      Minimal mode
  --profile                   Show startup profile

Commands:
  config                      Show resolved configuration
  tools                       List available tools
  readiness                   Static job readiness check (offline; --no-strict, --strict-dollar, --json)
```

### REPL Slash Commands

- `/help` — Show available commands
- `/clear` — Clear conversation
- `/mode <mode>` — Set permission mode
- `/tools` — List available tools
- `/status` — Show current status
- `/palette` — Command palette with fuzzy search
- `/model` — Interactive model/provider switcher
- `/sidebar [module]` — Toggle sidebar (tools/files/tasks/memory)
- `/diff` — View pending file diffs
- `/accept` / `/reject` — Accept/reject file changes
- `/permission [mode]` — View/switch permission mode
- `/branch` — List or create conversation branches
- `/checkout <id>` — Switch to a different branch
- `/history` — Show conversation tree visualization
- `/exit` — Exit

### Usage Examples

**Explore and understand a codebase**

```bash
npm run kc -- "Explain what the QueryEngine state machine does and list its state transitions"
npm run kc -- "Find everywhere the permission engine is invoked and summarize the decision flow"
```

**Generate and refine code (LSP-aware edits + tests)**

```bash
npm run kc -- "Add a Zod-validated 'retry' option to the BashTool input schema, wire it through, and add a test"
npm run kc -- "Refactor src/services/cache to use TieredCache and update all callers; run typecheck afterward"
```

**Git workflows**

```bash
npm run kc -- "Show the uncommitted changes, then commit them with a conventional-commit message"
```

**Interactive REPL with mid-task steering**

```bash
npm run kc
# Inside the REPL:
> "Set up a vitest test for the memory relevance search"
> /status              # check model, permission mode, and token budget
> Ctrl+I               # toggle steer mode, then type: also cover the recency boost
```

**Multi-agent / team orchestration**

```bash
npm run kc -- "Spawn two sub-agents: one audits the permission engine, one audits the sandbox backend. Merge their findings into a single report."
```

**Non-interactive / CI-friendly**

```bash
npm run kc -- --print "Summarize the open TODOs in src/tools"
npm run kc -- --mode plan "Propose a refactor of the compaction engines"   # read-only plan mode
```

## Trusted Job Runtime

Every `submitMessage` is one **job**: a host-owned authorization contract, controlled operations, versioned verification evidence, and exactly one terminal `JobOutcome`.

### Contract and outcome

- **Contract** — intent (`inspect` / `modify` / `validate`), patch expectation (`must_not_change` / `may_change` / `must_change`), workspace root + baseline, writable scope, required checks, and revision. Identity and `source` are host-owned; prompt text and contract files can only narrow (`--job-mode`, `--job-contract`).
- **Outcome** — `JobOutcome` is computed from observed facts, never from "the loop ended": required checks must actually run and pass against the delivered workspace, at the current contract revision, with an unchanged environment.

| Status | Meaning | Exit code |
|---|---|---|
| `succeeded` | Contract, net change, required checks, evidence all satisfied | 0 |
| `unverified` | Product exists but required evidence is missing/incomplete (skipped, empty collection, timeout, evidence write failed) | 1 |
| `unresolved` | Required check failed, or budget/turns ran out before the task was done | 1 |
| `blocked` | Missing authorization, isolation capability, or required clarification (`needs_input`) | 1 |
| `failed` | Scope violation, evidence tampering, or unrecoverable execution/provider error | 1 |
| `cancelled` | SIGINT / SIGTERM | 130 / 143 |

A net-zero change on a `must_change` job is `unresolved`; zero edits on `inspect` / `must_not_change` is success.

### Verification evidence

Required checks run through the shared controlled-operation boundary (permission decision → sandbox wrap → timeout/cancel → structured process result), not on the host bypassing policy. Each evidence record binds `checkId`, `commandId`, `operationId`, contract revision, workspace digest, environment digest, real exit code and timing. A non-zero exit is a failure even if stdout says "N passed"; empty or all-skipped test collections never pass; a workspace change after verification invalidates the evidence (`unverified`).

### Durable ledger and crash recovery

- Ledger: `~/.kc-cli/jobs/<project-hash>/<jobId>/ledger.jsonl` (runtime-owned user data, outside the working tree). Append-only records with contiguous `seq` and a checksum; the contract, pre-side-effect checkpoints, operation pre/post content hashes and **one** terminal outcome are stored. Raw tool output/transcripts are never persisted there.
- On startup, unfinished jobs are reconciled: file operations are proven `applied` / `not_executed` from content hashes; shell/external effects without receipts are reported as `needs_attention` and are **never replayed**. Findings appear on stderr in `--json` mode and in the interactive UI transcript.
- A ledger record that fails to write demotes the outcome (never silently reports success). Corrupt or unknown-schema ledgers are refused and left on disk for inspection.

### Cost, workspace isolation and Git

- With a versioned price profile and `--max-budget`, each provider request **reserves** its worst-case cost before sending and settles with real usage. Unknown usage keeps the reservation outstanding (an unknown bill is not free budget); `/clear` does not reset spend; sub-agents share the parent's ledger.
- The engine never auto-commits or stages. Explicit delivery goes through the Git tool. Writing sub-agents can request an isolated Git worktree lease (`workspace_isolation` on the Agent tool); leases expose patch/merge review, refuse to merge after the parent workspace changed, and are never merged/committed automatically.
- Session snapshots (`--continue` / `--resume`) restore the **conversation only**; file side effects are not restored (legacy semantics).

### Migration notes (from pre-job-runtime behavior)

- `autoCommitInterval` is deprecated and ignored — no exit commit, no periodic commit, no per-edit `git add`.
- Read-only jobs no longer receive "PATCH REQUIRED" interventions; a `must_change` job that ends with a net-zero change is now `unresolved` (exit 1) instead of success.
- Conversation branches (`/branch`, `/checkout`) change the message history, never files.
- Old experiment evidence without identity binding is readable but not promotable; the lab stays default-off and core never imports `scripts/agp/**`.
- `--json` stdout is a clean NDJSON event protocol (banner/diagnostics go to stderr); stdin EOF waits for queued jobs, then sets the aggregate exit code.

### Support matrix (evidence as of 2026-10-21, Windows 11 / Node 24)

| Area | Status |
|---|---|
| Core job runtime (`JobContract`/`JobOutcome`/ledger/verification/recovery) | implemented + fixture-tested |
| Controlled verification + sandbox boundary | implemented; real sandbox lane **unverified on this host** |
| Subprocess sub-agent backend + workspace leases | native-smoke-tested on Windows (real fork/IPC/timeout/lease/sandbox/provider binding); macOS **unverified** |
| Native ESM package + tarball install smoke | native-smoke-tested (Windows, Node 24); Linux/macOS/Node 22 **unverified** |
| `kc readiness` (static, offline) | implemented + fixture-tested; live provider connectivity intentionally not probed |
| Real-agent evaluation / promotion | real comparison **not run** (requires operator budget authorization); lab remains default-off |

Nothing in this table claims live-provider or cross-platform certification.

## Architecture

```
src/
├── main.ts                         # Entry point, REPL, command handling
├── Tool.ts                         # Tool factory (buildTool) and result helpers
├── tools.ts                        # Tool registry, assembly, deny-rule filtering
│
├── acp/                            # Agent Communication Protocol
│   ├── handlers.ts                 # ACP request handlers
│   ├── server.ts                   # ACP server implementation
│   ├── types.ts                    # ACP type definitions
│   └── index.ts                    # ACP module entry
│
├── api/                            # LLM API clients
│   ├── BaseApiClient.ts            # Abstract base (streamChat, chat, formatMessages, formatTools)
│   ├── AnthropicClient.ts          # Anthropic SSE streaming with stateful content block parser
│   ├── OpenAICompatibleClient.ts   # OpenAI-compatible (OpenAI, Qwen, GLM, DeepSeek, Mimo, Kimi, Step, Gemini)
│   ├── OllamaClient.ts             # Local Ollama client
│   ├── ThinkingTagParser.ts        # Inline <think> tag stream parser
│   ├── capabilities.ts             # Provider capability detection
│   ├── protocol.ts                 # API module public types
│   ├── index.ts                    # Factory function + provider config defaults
│   └── prompts/
│       ├── prompt-builder.ts       # System prompt construction
│       ├── provider-prompts.ts     # Provider-specific prompt templates
│       ├── task-prompts.ts         # Task-specific prompt templates
│       └── types.ts                # Prompt type definitions
│
├── bootstrap/                      # Initialization
│   ├── Bootstrap.ts                # Bootstrap orchestration
│   ├── app.ts                      # Application wiring
│   ├── init-sequence.ts            # Startup init sequence (log level, services)
│   ├── state.ts                    # GlobalState (session, cwd, permission mode)
│   ├── config.ts                   # 5-layer config loading (defaults < user < project < env < CLI)
│   ├── cli-config.ts               # CLI argument parsing into config
│   ├── autoConfig.ts               # Auto-configuration with project type detection
│   └── profiler.ts                 # Startup performance tracking
│
├── commands/                       # CLI command handlers
│   └── branch.ts                   # /branch, /checkout, /history commands
│
├── executors/                      # Tool execution
│   └── toolExecutor.ts             # Single/parallel execution with timeout + permission checks
│
├── hooks/                          # Post-turn hook system
│   └── postTurnHooks.ts           # Fire-and-forget hooks executed after each turn
│
├── im/                             # IM bridge (instant messaging integration)
│   ├── im-bridge.ts                # IM ↔ agent bridge
│   ├── protocol.ts                 # IM protocol types
│   └── adapters/
│       └── feishu.ts               # Feishu (Lark) adapter
│
├── lsp/                            # Language Server Protocol integration
│   ├── client.ts                   # LSP client manager
│   ├── code-actions.ts             # Code action provider (quick fixes)
│   ├── completion.ts               # Completion provider with snippet expansion
│   ├── diagnostics.ts              # Diagnostic collection and publishing
│   ├── document-manager.ts         # Document lifecycle management
│   ├── language-registry.ts        # Language server registry (TS, Go, Python, Rust, Java, C++, Ruby)
│   ├── navigation.ts               # Go-to-definition, references, rename
│   ├── tool.ts                     # LSP tool exposing completions/diagnostics/definitions
│   ├── types.ts                    # LSP type definitions
│   └── index.ts                    # LSP module entry
│
├── mcp/                            # Model Context Protocol
│   ├── client-manager.ts           # MCP client lifecycle management
│   ├── config-loader.ts            # MCP server configuration loading
│   ├── tool-bridge.ts              # MCP tool bridging to internal tool system
│   ├── types.ts                    # MCP type definitions
│   ├── index.ts                    # MCP module entry
│   └── transports/
│       ├── http.ts                 # HTTP/SSE transport
│       └── stdio.ts                # stdio transport
│
├── memory/                         # Persistent memory system
│   ├── types.ts                    # MemoryEntry, MemoryHeader, SessionSnapshot, MemoryConfig
│   ├── FileMemoryService.ts        # File-based CRUD with atomic writes and security validation
│   ├── integration.ts              # Pre-query memory loading into system prompt
│   ├── relevanceSearch.ts          # Keyword-scoring relevance search with recency boost
│   ├── frontmatter.ts             # YAML frontmatter parser and composer
│   ├── paths.ts                   # Safe file paths with directory traversal prevention
│   ├── scanner.ts                 # Directory scanning for memory files
│   ├── promptBuilder.ts           # Memory context formatting for system prompt
│   ├── protocol.ts                # Memory module public types
│   └── telemetry.ts               # Memory usage tracking
│
├── metrics/                        # Metrics collection
│   └── kvCacheMetrics.ts           # KV-cache hit/miss tracking
│
├── orchestrator/                   # Multi-agent coordination
│   ├── types.ts                    # SubAgentIdentity, SpawnConfig, Runtime, Error types
│   ├── agent-orchestrator.ts       # Central coordinator (spawn, batch, wait, cancel, shutdown)
│   ├── agent-definitions.ts        # Pre-defined agent types
│   ├── event-bus.ts               # In-memory pub/sub with async iterators and Agent scoping
│   ├── permission-cascader.ts      # Child permission derivation (child ≤ parent)
│   ├── result-aggregator.ts        # Multi-agent result collection and summary generation
│   ├── report-validator.ts         # Zero-trust sub-agent report validation (RI-SPEC R1–R5)
│   ├── workspace-lease.ts          # Git-worktree leases for writing sub-agents (patch/merge/release)
│   ├── team-create-tool.ts         # Team creation tool
│   └── backends/
│       ├── types.ts               # SubAgentBackend interface
│       └── in-process.ts          # AsyncLocalStorage-based process isolation
│
├── permissions/                    # Security system
│   ├── engine.ts                   # 6-step deny-first decision flow (plugin rules at Step 3.5)
│   ├── rules.ts                    # Rule parsing/matching with wildcard support
│   ├── ruleParser.ts               # Permission rule string parser
│   ├── classifier.ts               # Rule-based auto classifier (quick path + heuristics)
│   ├── commandNormalizer.ts        # Shell command normalization before rule matching
│   ├── readonlyCommands.ts         # Shared read-only command patterns (bash + git)
│   ├── protectedPaths.ts           # Bypass-immune protected path definitions
│   ├── protocol.ts                 # Permission module public types
│   └── interaction.ts              # Interactive user permission handler
│
├── plugins/                        # Plugin system
│   ├── plugin-loader.ts            # Plugin discovery and loading
│   ├── plugin-manager.ts           # Plugin lifecycle management
│   ├── protocol.ts                 # Plugin interface and contribution types
│   ├── types.ts                    # Plugin type definitions (re-export)
│   └── index.ts                    # Plugin module entry
│
├── server/                         # Server components (ACP mode)
│
├── query/                          # Core agent loop
│   ├── QueryEngine.ts              # Facade: idle→compact→stream→decide→execute state machine
│   ├── QueryEngineState.ts         # Conversation state, message storage, SessionTree branching
│   ├── QueryEngineCompaction.ts    # Auto-compaction handler (tiered engine selection)
│   ├── QueryEngineMemory.ts        # Memory integration (pre-query loading, post-turn extraction)
│   ├── QueryEngineError.ts         # Error handling, circuit breaker, retry logic
│   ├── QueryEngineDecision.ts      # Exit gates (zero-patch, type-check, tests)
│   ├── QueryEngineExecution.ts     # Tool execution phase (journal, progress, runtime control)
│   ├── QueryEngineStreaming.ts     # Provider stream consumption + message pairing repair
│   ├── QueryEnginePlanning.ts      # Planning phase handler
│   ├── QueryEngineTurnControl.ts   # Turn progress / anti-abandonment / budget extension
│   ├── QueryEngineVerification.ts  # Host verification gates (legacy FAIL_TO_PASS path)
│   ├── JobContract.ts              # Zod-validated job authorization envelope
│   ├── JobOutcome.ts               # Pure terminal-status decision table
│   ├── JobRuntime.ts               # Per-job facts + single finalizer
│   ├── JobVerification.ts          # Required-check plan, runner classification, evidence
│   ├── jobExit.ts                  # Multi-job exit-code aggregation
│   ├── completion-report.ts        # Acceptance report (gates, backups, operations)
│   └── protocol.ts                 # QueryEngine public types (JobContract/JobOutcome)
│
├── services/                       # System services
│   ├── budget.ts                   # Proactive token/cost budget enforcement
│   ├── budget-leases.ts            # Integer-micro-USD reserve/settle cost leases
│   ├── usage-accounting.ts         # Provider usage normalization + versioned price profiles
│   ├── workspace-snapshot.ts       # Content-hash workspace snapshots and net change
│   ├── execution-env.ts            # ExecutionEnv abstraction (FileSystem + Shell + traces)
│   ├── execution-env-local.ts      # Node-backed ExecutionEnv
│   ├── execution-env-mock.ts       # In-memory test ExecutionEnv
│   ├── compaction/                 # Tiered compaction engines
│   │   ├── cached-micro.ts         # Priority 0: hash-cached tool result stripping
│   │   ├── snip.ts                 # Priority 10: remove middle messages
│   │   ├── full.ts                 # Priority 20: LLM-based summarization
│   │   ├── force.ts                # Priority 30: hard truncation
│   │   ├── index.ts                # CompactionHandler with priority selection
│   │   └── types.ts                # CompactionEngine interface
│   ├── cache/                      # Tiered caching system
│   │   ├── CacheManager.ts         # Cache creation and management
│   │   ├── TieredCache.ts          # Multi-tier cache (memory + disk) with LRU eviction
│   │   ├── compression.ts          # Cache value compression
│   │   ├── consistency.ts          # Cache consistency verification
│   │   └── index.ts                # Cache module entry
│   ├── execution-env.ts            # ExecutionEnv interface (FileSystem + Shell)
│   ├── execution-env-local.ts      # Local filesystem + shell implementation
│   ├── execution-env-mock.ts       # Mock implementation for testing
│   ├── cachePrefix.ts              # Stable/ephemeral prompt prefix for cache hits
│   ├── promptCacheMetrics.ts       # Prompt cache hit/miss tracking
│   ├── sessionManager.ts           # Session lifecycle (save, load, archive, prune, stats)
│   ├── replSession.ts              # Non-UI REPL session persistence
│   ├── idleDetection.ts            # Idle detection for post-turn triggers
│   ├── memoryConsolidation.ts      # Consolidation execution logic
│   ├── memoryExtraction.ts         # Memory extraction from conversations
│   ├── memory-extraction-guard.ts  # Guardrails for LLM memory extraction
│   ├── memoryQuality.ts            # Memory quality assessment
│   ├── extractionPrompts.ts        # LLM prompts for memory extraction
│   ├── operation-audit-log.ts      # High-risk operation audit logging
│   ├── error-classifier.ts         # Error classification for retry decisions
│   ├── behavioralAdapter.ts        # Behavioral adaptation based on patterns
│   ├── sessionMetrics.ts           # Session metrics collection
│   ├── stateValidator.ts           # State validation service
│   ├── userProfile.ts              # User profile management
│   ├── firstRun.ts                 # First-run experience with guided tour
│   ├── healthCheck.ts              # System health monitoring
│   ├── logger.ts                   # Structured logging
│   ├── autoReconnect.ts            # Auto-reconnect for LSP/MCP connections
│   ├── circuitBreaker.ts           # Circuit breaker for external services
│   ├── sandbox.ts                  # Sandbox manager (backend selection + fallback chain)
│   ├── sandbox-docker.ts           # Docker sandbox backend
│   ├── sandbox-probe.ts            # Sandbox escape detection probes
│   ├── sandbox-monitor.ts          # Runtime resource monitoring (Docker stats, /proc)
│   ├── sandbox-images.ts           # Docker image management
│   ├── sandbox-windows.ts          # Windows sandbox backend (Windows Sandbox / WSB)
│   ├── sandbox-policy.ts           # Per-tool sandbox policies
│   └── sandbox-profiles.ts         # Seccomp profiles and shell escaping
│
├── state/                          # Observable state management
│   ├── protocol.ts                 # AgentState, AgentStateName, AgentEvent, ledger records
│   ├── store.ts                    # ObservableStateStore (immutable updates + listeners)
│   ├── machine.ts                  # AgentStateMachine with transition validation
│   ├── session-tree.ts             # Non-linear conversation tree (branch, checkout, merge)
│   ├── file-operation-journal.ts   # Session-scoped undo journal (content hashes + ownership)
│   ├── job-ledger.ts               # Durable append-only job ledger (seq + checksum)
│   ├── job-recovery.ts             # Crash reconciliation from ledger + content hashes
│   ├── job-retention.ts            # Bounded retention/GC for job ledgers
│   ├── events.ts                   # AgentEvent, MultiAgentEvent, TokenUsage types
│   └── types.ts                    # Re-export barrel
│
├── experiments/                 # Offline experiment runtime port (default-off)
│   ├── protocol.ts              # ExperimentRuntime / VariantRef / RunOutcome
│   ├── catalog.ts               # kc.experiments.v1 reader
│   └── runtime.ts               # FileExperimentRuntime + canary bucketing
│
├── tools/                          # 21 built-in tool implementations + registry
│   ├── AgentTool/                  # Sub-agent spawning
│   ├── AskUserTool/                # Interactive user prompts
│   ├── BashTool/                   # Shell execution with dangerous-command detection
│   ├── ConfigTool/                 # Configuration management
│   ├── DeployTool/                 # Application deployment
│   ├── DockerTool/                 # Docker operations
│   ├── FileEditTool/               # Exact string replacement in files
│   ├── FileReadTool/               # File reading with size limits
│   ├── FileRestoreTool/            # Undo session file writes/edits (snapshot rollback)
│   ├── FileWriteTool/              # File writing with path validation
│   ├── GitTool/                    # Git operations
│   ├── GlobTool/                   # File pattern matching
│   ├── GrepTool/                   # Content search in files
│   ├── MonitorTool/                # System monitoring
│   ├── RunTool/                    # Program compilation and execution
│   ├── SqlTool/                    # Database queries
│   ├── TaskCreateTool/             # Task creation
│   ├── TaskGetTool/                # Task retrieval
│   ├── TodoWriteTool/              # Task list management
│   ├── WebFetchTool/               # URL content fetching
│   ├── WebSearchTool/              # Web search via configurable providers
│   ├── TaskStore.ts                # Shared task state storage
│   ├── registry.ts                 # TOOL_MANIFEST (23 tools incl. TeamCreate + LSP) with lazy loading
│   └── protocol.ts                 # Tool module public types
│
├── terminal/                       # Terminal utilities
│
├── ui/                             # Terminal UI (ink/React)
│   ├── components/
│   │   ├── AppRoot.tsx             # Root application component
│   │   ├── ChatPanel.tsx           # Chat panel composition
│   │   ├── ChatMessagesView.tsx    # Chat message list rendering
│   │   ├── CommandPalette.tsx      # Fuzzy-search command palette
│   │   ├── DiffPreview.tsx         # Pending file diff preview
│   │   ├── Editor.tsx              # Input editor
│   │   ├── HeaderBar.tsx           # Header bar
│   │   ├── Layout.tsx              # Yoga (flexbox) layout composition
│   │   ├── PermissionDialog.tsx    # Interactive permission prompts
│   │   ├── SidebarPanel.tsx        # Sidebar with Tools/Files/Tasks/Memory panels
│   │   ├── StatusBarView.tsx       # Status bar rendering
│   │   ├── ToolCallCard.ts         # Tool call display card
│   │   └── slash-commands.ts       # Slash command registry
│   ├── dialogs/
│   │   └── FilePicker.tsx          # File picker dialog
│   ├── hooks/                      # React hooks (keybindings, focus layer, virtual scroll, …)
│   ├── focus-stack.ts              # Single arbiter for ESC/focus semantics
│   ├── keybinding-manager.ts       # Keybinding schema and dispatch
│   ├── keypress.ts                 # Raw keypress decoding
│   ├── event-bus.ts                # UI event bus
│   ├── event-normalizer.ts         # Agent event → view event normalization
│   ├── view-protocol.ts            # UI data contracts (single source of truth)
│   ├── bridge-protocol.ts          # UI ↔ engine bridge types
│   ├── session-mapper.ts           # Session state → view model mapping
│   ├── diff-viewer.ts              # Multi-file diff viewer
│   ├── formatter.ts                # Text formatting utilities
│   ├── layout.ts                   # Layout policy (Yoga owns all measurement)
│   ├── renderer.tsx                # ink renderer entry
│   ├── spinner.ts                  # Loading spinner
│   ├── statusline.ts               # Status line display
│   ├── theme.ts                    # Theme system (8 built-in themes)
│   └── index.ts                    # UI module entry
│
└── utils/                          # Shared utilities
    ├── errors.ts                   # KCError, ErrorCode (20 codes), ExecError, error helpers
    ├── errorHandling.ts            # Unified error handling wrappers for tools
    ├── api-key.ts                  # API key resolution helpers
    ├── async-helpers.ts            # Async utilities
    ├── fs-walk.ts                  # Filesystem walking helpers
    ├── git.ts                      # Git helpers
    ├── project-detect.ts           # Project type detection
    ├── ssrf.ts                     # SSRF guard (private network URL deny for WebFetch)
    ├── tokenEstimation.ts          # tiktoken-based token estimation
    ├── tokenize.ts                 # Tokenizer helpers
    ├── toolResultBoundary.ts       # Tool result boundary marking
    ├── format.ts                   # Date/time formatting (getAgeText)
    ├── path.ts                     # Path validation helpers
    ├── semaphore.ts                # Async semaphore for concurrency control
    ├── timeout.ts                  # Timeout utilities
    └── zodToJsonSchema.ts          # Zod schema to JSON Schema converter
```

## Available Tools

| Tool | Description | Read-Only |
|------|-------------|-----------|
| Agent | Spawn sub-agents for parallel task execution | ✗ |
| AskUser | Interactive user prompts for decisions | ✓ |
| Bash | Execute shell commands with security checks | ✗ |
| Config | Configuration management | ✓ |
| Deploy | Application deployment | ✗ |
| Docker | Docker container and image operations | ✗ |
| FileEdit | Exact string replacement in files | ✗ |
| FileRead | Read files with size limits | ✓ |
| FileRestore | Undo session file writes/edits (snapshot rollback) | ✗ |
| FileWrite | Write files with path validation | ✗ |
| Git | Git operations (status, log, diff, commit, etc.) | ✗ |
| Glob | File pattern matching | ✓ |
| Grep | Content search in files | ✓ |
| Monitor | System resource monitoring | ✓ |
| Run | Compile, test, and run programs | ✗ |
| LSP | Code intelligence (completions, diagnostics, definitions) | ✓ |
| Sql | Database queries | ✗ |
| TaskCreate | Create tasks for progress tracking | ✓ |
| TaskGet | Retrieve task details | ✓ |
| TeamCreate | Create and orchestrate multi-agent teams | ✗ |
| TodoWrite | Manage task lists | ✗ |
| WebFetch | Fetch content from URLs | ✓ |
| WebSearch | Web search via configurable providers | ✓ |

## Permission Modes

- `default` — Standard interactive mode, asks for unknown operations
- `bypassPermissions` — Skip all permission checks (security-critical paths still protected)
- `auto` — Use classifier for automatic decisions
- `plan` — Plan mode, read-only operations only
- `acceptEdits` — Accept all edits, ask for others
- `dontAsk` — Convert asks to denies

## Security

**Bypass gating**: `--bypass-permissions` requires explicit opt-in via `KC_ALLOW_BYPASS=1` environment variable. Without it, bypass requests are denied with a warning — even when `--bypass-permissions` is passed on the CLI.

The permission system implements defense-in-depth:

1. **Deny-first**: Deny rules are checked first and cannot be bypassed
2. **Tool-specific**: Each tool can implement custom permission checks via `checkPermissions()`
3. **Security-critical**: Protected paths (`/etc/passwd`, `.ssh`, `.gnupg`, etc.) always require explicit approval — even in bypass mode
4. **Plugin rules** (Step 3.5): Plugins can contribute permission rules with priority-based evaluation — they can tighten but never loosen bypass-immune decisions
5. **Dangerous commands**: Patterns like `rm -rf /`, `mkfs`, `dd to /dev/` are hard-denied
6. **Read-only commands**: Safe commands (`ls`, `cat`, `grep`, `find`, `git status`, etc.) are auto-allowed
7. **Permission cascading**: Sub-agents inherit permission modes that never exceed the parent's level

## Multi-Agent Orchestration

Sub-agents run with isolated QueryEngine instances using Node.js `AsyncLocalStorage` for context isolation:

- **Permission inheritance**: Child agents cannot exceed parent's permission level
- **Tool filtering**: Allow/deny lists control which tools sub-agents can access
- **Event bus**: In-memory pub/sub routes events between agents with namespace partitioning
- **Lifecycle management**: Spawn, monitor, wait for completion, cancel, or shutdown sub-agents
- **Result aggregation**: Collects and formats results from multiple sub-agents into a summary
- **Budget enforcement**: Per-sub-agent token budgets; with a versioned price profile, children share the parent's cost-reservation ledger
- **Workspace isolation (default-on for writers)**: production orchestrators give a writing sub-agent its own Git worktree lease automatically. Two agents editing the same relative path stay independent; merging checks the parent workspace digest first and never commits or stages; releasing one lease never touches another. In a non-Git workspace only **one** writing sub-agent may use the shared directory at a time (a concurrent writer is blocked, not silently raced); `workspace_isolation: false` opts out of the worktree but still serializes writers. If a requested worktree cannot be created, the spawn is blocked instead of sharing the parent directory

## Session Tree (Branching Conversations)

Non-linear conversation model with full branching support:

```bash
/branch              # List all branches
/branch feature-x    # Create a new branch
/checkout <id>       # Switch to a branch (prefix matching supported)
/history             # Show ASCII tree visualization
```

API:
```typescript
engine.branch();                    // Fork at current point
engine.checkout(nodeId);            // Switch branch
engine.getTree();                   // Get full tree structure
```

## Steering (Mid-Execution Injection)

Inject messages during agent execution without aborting:

```typescript
engine.steer("Wait, also check the tests");      // Inject between tool phases
engine.followUp("Now do the same for module B");  // Queue after turn completes
```

UI: Press `Ctrl+I` to toggle steer mode. The input prompt changes to `steer>` and messages are injected into the running agent.

## Memory System

Persistent file-based memory stored in `~/.kc-cli/memory/<project-hash>/`:

- **4 discrete types**: `user`, `feedback`, `project`, `reference`
- **YAML frontmatter**: Each memory file has structured metadata (name, description, type, timestamps)
- **Relevance search**: Keyword-scored retrieval with recency boost, loaded into system prompt pre-query
- **Atomic writes**: Temp-file + rename pattern prevents corruption
- **Path security**: Directory traversal prevention, symlink validation, Unicode normalization
- **Auto-extraction** (planned): LLM-based memory extraction from conversation turns
- **Consolidation**: Scheduled merging of related memories after idle periods

## Context Window Management

Four-tier compaction engine with priority-based selection:

- **CachedMicrocompact** (priority 0): Hash-cached microcompact results, no LLM required
- **Snip** (priority 10): Targeted removal of large tool outputs (>5000 chars) without touching conversation flow
- **Full-compact** (priority 20): LLM-based conversation summarization with retry logic
- **Force truncate** (priority 30): Last-resort absolute token limit

Engines are tried in priority order; chaining occurs when an engine reduces tokens but not enough.

Additional mechanisms:
- **Token estimation**: tiktoken-based (`js-tiktoken`, cl100k_base / o200k_base / anthropic encodings)
- **Message trimming**: Hard limit of 1000 messages prevents unbounded memory growth
- **Cached estimates**: Token counts are cached and invalidated on change to avoid redundant calculations
- **Budget enforcement**: Optional proactive limits per session/turn/tool-result/sub-agent

## Development

```bash
npm run dev        # Run in development mode
npm run typecheck  # Type check with tsc --noEmit
npm run build      # Build TypeScript
npm test           # Run tests (vitest)
npm run test:watch # Run tests in watch mode
npm run test:coverage # Run tests with coverage report
```

## Documentation

### RepoWiki (Deep Dive)

- [Home](docs/repowiki/Home.md) — Overview, architecture diagram, quick start
- [Architecture](docs/repowiki/Architecture.md) — Layer diagram, init sequence, data flow
- [Query Engine](docs/repowiki/Query-Engine.md) — State machine, streaming, steering
- [Tools System](docs/repowiki/Tools-System.md) — 23 tools, registry, plugin hooks
- [API Clients](docs/repowiki/API-Clients.md) — 11 provider endpoints / 3 client classes, prompt system
- [Permission System](docs/repowiki/Permission-System.md) — 6-step deny-first, rule system
- [Sandbox](docs/repowiki/Sandbox.md) — Isolation backends, HMAC signing, compaction
- [Orchestrator](docs/repowiki/Orchestrator.md) — Multi-agent lifecycle, EventBus
- [Memory System](docs/repowiki/Memory-System.md) — File-based memory, relevance search, auto-extraction
- [Plugin System](docs/repowiki/Plugin-System.md) — 5 contribution types, hooks
- [UI System](docs/repowiki/UI-System.md) — Layout, themes, focus-stack dialogs, event pipeline
- [State Management](docs/repowiki/State-Management.md) — Observable store, SessionTree
- [Configuration](docs/repowiki/Configuration.md) — 5-layer config, env vars
- [Testing](docs/repowiki/Testing.md) — Vitest patterns, mocks, coverage
- [Development Guide](docs/repowiki/Development-Guide.md) — Setup, conventions, debugging

### Guides & Specs

- [Tool Development](docs/guides/tool-development.md) — Guide to building custom tools
- [API Clients](docs/guides/api-clients.md) — LLM provider integration
- [MCP Integration](docs/guides/mcp-integration.md) — Model Context Protocol setup
- [LSP Integration](docs/guides/lsp-integration.md) — Language server integration
- [Plugin Development](docs/guides/plugin-development.md) — Plugin authoring guide
- [SWE-bench Guide](docs/guides/swe-bench-guide.md) — SWE-bench evaluation guide
- [Migration Guide](docs/guides/migration-guide.md) — v1 to v2 migration
- [Architecture Optimization Spec](docs/specs/architecture-optimization-spec.md) — v3.2 design decisions and implementation details
- [Optimization Tasks](docs/specs/optimization-tasks.md) — Task breakdown with dependency tracking
- [Architecture Hardening](docs/specs/architecture-hardening-spec.md) — Architecture consistency and robustness hardening
- [UI Structural Hardening](docs/specs/ui-structural-hardening-spec.md) — UI structural red lines and hardening tasks
- [Trusted Job Runtime Spec](docs/specs/trusted-job-runtime-spec.md) — job contract, controlled execution, evidence, ledger, recovery, budgets (JTR-SPEC v1.0)
- [Trusted Job Runtime Tasks](docs/specs/trusted-job-runtime-tasks.md) — task breakdown, dependencies and evidence log for JTR-SPEC
- [Trusted Job Acceptance Report](docs/specs/trusted-job-acceptance-report.md) — per-AC evidence, verified/unverified lanes and the honest gap register

## Contributing

Contributions are welcome! KC-CLI is a TypeScript / ESM project built around a
protocol-first, tool-based architecture. This section covers setup and what we
expect from a pull request. For an in-depth walkthrough, see
[docs/repowiki/Development-Guide.md](docs/repowiki/Development-Guide.md).

### Getting started

```bash
git clone <repo-url>
cd kc-cli
npm install
cp .env.example .env        # add at least one provider's KC_API_KEY
npm run typecheck && npm test
```

### Development workflow

1. **Branch** off `main` with a descriptive name (`feat/...`, `fix/...`, `docs/...`).
2. **Make your change** following the [conventions](#coding-conventions) below.
3. **Verify locally**:
   ```bash
   npm run typecheck        # tsc --noEmit must pass
   npm test                 # the vitest suite must pass
   npm run test:coverage    # must meet the thresholds below
   ```
4. **Keep docs in sync** — if you add or change a tool, provider, or config option,
   update `README.md` and the relevant `docs/repowiki/*` page.
5. **Open a PR** with a clear description: what changed, why, and how to test it.

### Coding conventions

- **TypeScript strict mode**, target ES2022, ESNext modules.
- **No `any`** in new code; prefer precise types. Prefer editing existing files over creating new ones.
- **Protocol-first**: every module exposes its public types in `protocol.ts`
  (types only — never implementation — to avoid circular imports).
- **NodeNext ESM**: local relative imports/exports use explicit `.js` (or `index.js`)
  specifiers — there is no bundler path alias at runtime.
- **Comments sparingly**: only when the *why* is non-obvious. No multi-line docstrings.
- **Error handling**: use `KCError` with a stable `ErrorCode` and the unified
  error-handling wrappers in `src/utils/errorHandling.ts`. Never swallow errors silently.
- **Tools** use the `ExecutionEnv` abstraction (never direct FS/Shell access) and must
  go through `ToolExecutor` so sandbox and permission checks apply.
- **Job semantics**: a new tool/operation that can change the workspace must respect
  `context.jobContract` (upper bound) and report observed facts, not optimistic ones.

### Testing requirements

- Co-locate unit tests as `*.test.ts` next to source; integration tests live in `test/`.
- Use `MockLLMClient` for LLM-dependent tests and `MockExecutionEnv` for tool tests.
- **Job-runtime suites** (contracts, outcome, verification, ledger, recovery, leases, budget, retention, performance contract):
  ```bash
  npm run test:trusted-job
  ```
- **Release smoke** (packs the tarball, installs it outside the repo, runs the CLI + a scripted provider roundtrip):
  ```bash
  npm run test:package
  ```
- **Artifact contents** (after `npm run build`: required runtime modules present, no source/tests/secrets packed):
  ```bash
  npm run test:artifact
  ```
- **Performance benchmarks** (5 warm-up + 30 measured runs; results in `scripts/perf-current.json`):
  ```bash
  npm run bench:startup    # cold start p50/p95
  npm run bench:turn       # per-turn transcript overhead at 63/250/1000 messages
  npm run bench:long       # 60-turn heap curve
  npm run bench:long:gc    # same with forced GC (NODE_OPTIONS=--expose-gc)
  npm run bench:ledger     # durable ledger append with fsync vs without
  node scripts/perf-ratchet.mjs   # compare against scripts/perf-baseline.json
  ```
- **Coverage thresholds** (v8 provider, enforced in CI):

  | Scope | Statements | Branches | Functions | Lines |
  |-------|-----------|----------|-----------|-------|
  | Global | 60% | 50% | 60% | 60% |
  | `src/permissions/**` | 75% | 65% | 75% | 75% |
  | `src/services/sandbox*.ts` | 65% | 55% | 65% | 65% |

### Extending KC-CLI

- **Add a tool** — `src/tools/<Name>/index.ts`, then register in `src/tools.ts`; see
  [Tool Development](docs/guides/tool-development.md).
- **Add an LLM provider** — extend `BaseApiClient` in `src/api/`; see
  [API Clients](docs/guides/api-clients.md).
- **Add a plugin** — contribute tools / hooks / permissionRules / prompts / mcpServers; see
  [Plugin Development](docs/guides/plugin-development.md).
- **Wire MCP / LSP** — see [MCP Integration](docs/guides/mcp-integration.md) and
  [LSP Integration](docs/guides/lsp-integration.md).

### Questions?

Open an issue or start a discussion. Most "how do I…" answers live in
[docs/repowiki/](docs/repowiki/) and the guides under [docs/guides/](docs/guides/).

## License

MIT
