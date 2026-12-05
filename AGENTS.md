# KC-CLI

AI-powered intelligent CLI agent system for software development. v3.2.0, TypeScript, ESM.

> This file is the single source of truth for agent instructions. `CLAUDE.md` references this file — edit here, never duplicate content there.

## Quick Commands

```bash
npm run dev            # Development mode
npm run typecheck      # Type check (tsc --noEmit)
npm test               # Run tests (vitest)
npm run test:coverage  # Tests with coverage report
npm run build          # Build TypeScript
npm run kc             # Start interactive REPL
```

## Architecture

- **Entry**: `src/main.ts` → REPL + CLI command handling
- **Bootstrap**: `src/bootstrap/` loads configuration, assembles the runtime and evaluates offline job readiness.
- **Shared contracts**: `src/core/` owns conversation, provider-stream, job, usage and completion contracts. The API, state, services and feature layers consume these contracts through direct imports.
- **Core loop**: `src/query/QueryEngine.ts` coordinates planning, compaction, streaming, decisions and tool execution. `JobLifecycle` and `JobBudgetGovernor` handle the active job and its budget. Query-specific types live in `query/protocol.ts`.
- **Tools**: `src/tools/` — 23 registered tools (21 under `src/tools/` + TeamCreate + LSP in `TOOL_MANIFEST`) using `buildTool()` factory with Zod schemas, single-phase execution (`call` + permission check + plugin preToolUse/postToolUse hooks)
- **API clients**: `src/api/` — 11 provider endpoints served by 3 client classes (`AnthropicClient`, `OpenAICompatibleClient`, `OllamaClient`); the other 8 providers (OpenAI, DeepSeek, Qwen, GLM, Mimo, Kimi, Step, Gemini) are OpenAI-compatible configuration endpoints; extend `BaseApiClient`; protocol types in `api/protocol.ts`
- **Permissions**: `src/permissions/` — 6-step deny-first with bypass-immune protected paths + plugin-contributed rules (Step 3.5)
- **Sandbox**: `src/services/sandbox/index.ts` exposes the platform `auto` backend and fallback chain. Linux uses bubblewrap → seccomp → docker. macOS and Windows use docker → windows-sandbox. The default is `failIfNoSandbox=true` (tests opt out via `test/setup.ts`).
- **Service packages**: Production callers use `index.js` for the public API of `services/budget`, `services/infra`, `services/observability`, `services/sandbox` and `services/session`. ESLint enforces static import boundaries.
- **Experiments**: `src/experiments/` — offline experiment runtime port (default-off catalog overlay for prompt surfaces / runtime policy); offline lab lives in `scripts/agp/**` (see `docs/specs/agp-experiment-runtime-spec.md`); core never imports the lab. Legacy `src/agp/**` was removed in T13.
- **Orchestrator**: `src/orchestrator/` — Multi-agent with `AsyncLocalStorage` isolation; protocol types in `orchestrator/protocol.ts`. Zero-trust reporting layer: `report-validator.ts` (deterministic R1–R5 findings), optional `reportPolicy`/`checkpoints` gate with bounded resume follow-ups in `agent-orchestrator.ts`, and a bounded in-memory ExecutionEnv trace attached to `SubAgentResult.meta`. `workspace-lease.ts` + `InProcessBackend` enforce workspace isolation for writing sub-agents in the production orchestrator: auto worktree in a Git repo, exactly one shared-directory writer in a non-Git workspace (concurrent writer blocked), explicit opt-out still serialized, patch/merge review (`mergeWorkspaceLease`), parent-digest conflict check, owner-only release, crash reconcile. Direct backend constructions default to legacy shared cwd unless `enforceWorkspaceIsolation` is passed.
- **Trusted job runtime**: `core/job-contract.ts` (Zod authorization envelope that only narrows, re-exported by `query/JobContract.ts`), `query/JobOutcome.ts` (pure terminal-status table), `query/JobRuntime.ts` (per-job facts + single idempotent finalizer), `query/JobVerification.ts` (required-check plan, runner classification, versioned evidence), `query/jobExit.ts` (multi-job exit codes), `executors/controlledCommand.ts` (approved commands through permission+sandbox+timeout), `services/workspace-snapshot.ts` (content-hash snapshots), `services/budget/budget-leases.ts` (micro-USD reserve/settle), `state/job-ledger.ts` (append-only seq+checksum), `state/job-recovery.ts`/`job-retention.ts` (crash reconciliation, bounded GC), `bootstrap/job-readiness.ts`/`job-recovery-report.ts`.
- **Memory**: `src/memory/` — File-based persistent memory with YAML frontmatter, 4 types (user/feedback/project/reference), relevance search, LLM auto-extraction (consolidation parked — see `docs/specs/memory-consolidation-pending.md`)
- **UI**: `src/ui/` — ink/React terminal UI with theme system, focus-stack dialogs, multi-panel layout, steer mode (Ctrl+I)
- **IM**: `src/im/` hosts the messaging bridge and Feishu adapter. The bridge runs conversations through a host-provided engine factory.
- **LSP**: `src/lsp/` — Language server integration (TS, Go, Python, Rust, Java, C++, Ruby)
- **MCP**: `src/mcp/` — Model Context Protocol client with stdio/HTTP transports
- **State**: `src/state/` — Observable state store (`store.ts`), state machine validation (`machine.ts`), session tree for branching conversations (`session-tree.ts`), file-operation journal (`file-operation-journal.ts`), durable job ledger/recovery/retention (`job-ledger.ts`, `job-recovery.ts`, `job-retention.ts`), event types (`events.ts`); protocol types in `state/protocol.ts`
- **Plugins**: `src/plugins/` — Contribution-based plugin system (tools, hooks, permissionRules, prompts, mcpServers)
- **Compaction**: `src/services/compaction/` — Tiered engine (CachedMicro→Snip→Full→Force) with priority-based selection
- **Cache**: `src/services/cache/` — TieredCache (memory + disk), LRU eviction, compression, consistency
- **Budget**: `src/services/budget/budget.ts` — Proactive token/cost budget enforcement per session/turn/tool-result/sub-agent; `budget-leases.ts` adds integer-micro-USD per-request reservations that settle with real usage and are shared by sub-agents; `budget-ledger-file.ts` shares one ledger across processes via an exclusive lock + atomic replace (`KC_BUDGET_LEDGER_FILE` / `QueryEngineConfig.budgetLedgerPath`).
- **ExecutionEnv**: `src/services/execution-env.ts` — Swappable FileSystem/Shell abstraction for tools (traced variant included)
- **Commands**: `src/commands/` — CLI command handlers (/branch, /checkout, /history)
- **Metrics**: `src/metrics/` — Cache hit/miss tracking
- **Execution kernel**: `src/execution/` supplies deadline, cancellation and process outcome mechanics shared by controlled verification commands and tool execution.
- **Executors**: `src/executors/` — Tool execution orchestration (`toolExecutor.ts`)
- **Hooks**: `src/hooks/` — Post-turn hook processing (`postTurnHooks.ts`)
- **Utils**: `src/utils/` — Shared utilities (error handling, path security, semaphore, token estimation, format)
- **ACP**: `src/acp/` — Agent Communication Protocol server and handlers

The architecture test enforces dependency direction from `core/`, `api/`, `state/` and `services/` to feature modules. The structural baseline allows zero layering violations and zero file dependency cycles. [layering.test.ts](test/architecture/layering.test.ts) · [refactor-baseline.json](docs/specs/refactor-baseline.json)

## Conventions

- TypeScript strict mode, ES2022 target, ESNext modules (NodeNext at runtime: local relative imports use explicit `.js`/`index.js` specifiers)
- Tool inputs use Zod schemas for validation
- Tests live primarily in the `test/` tree mirroring `src/` structure (`test/**/*.test.{ts,tsx}`); a smaller set of co-located `src/**/*.test.ts` files also runs (see `include` in `vitest.config.ts`)
- Coverage thresholds: lines 60%, branches 50%, functions 60%, statements 60%
- Config priority: defaults < user (`~/.kc-cli/settings.json`) < project (`.kc-cli/settings.json`) < env (`KC_*`) < CLI args
- Protocol-first: each module defines public types in `protocol.ts`
- **File naming decision table** (audit round3 T26/L3 — applies to NEW code only; no bulk renames):
  | File content | Name | Examples |
  |---|---|---|
  | Default class export / framework-style module | PascalCase matching the export | `QueryEngineDecision.ts` |
  | Pure functions / helpers / factories | camelCase or kebab-case, ONE style per directory | `query/` is all-PascalCase → stay there; `utils/`, `services/` are camel/kebab |
  | Public type contracts of a module | always `protocol.ts` | `state/protocol.ts`, `api/protocol.ts` |
  - `src/Tool.ts` adjudication (T26): **name kept** despite mixed conventions — `buildTool` is imported by 20+ tool files; renaming costs more than the inconsistency. Do not add sibling factories under conflicting names.
  - Manager/Service/Handler suffixes overlap historically; for new classes pick the suffix matching the dominant verb of its API (`XxxStore`, `XxxTracker`, `XxxGate`) rather than defaulting to Manager.

## Risk Boundaries

What the permission system (`src/permissions/`) actually enforces on agent behavior:

- **Protected paths are bypass-immune** (`protectedPaths.ts`): credential/secret files (`.env`, `.credentials`, `.secrets`, `.ssh/`, `.gnupg/`, `.aws/credentials`, `.kube/config`, `.docker/config.json`), system files (`/etc/passwd|shadow|ssh`, `/proc/`, `/sys/`), shell profiles, `.git/objects|refs`, and Windows equivalents (SAM hives, `drivers/etc/hosts`). Access always escalates to `ask` — even in bypass mode. Symlinks are resolved before matching; compound commands (`&&`, `;`, `|`) are split and each part checked.
- **System write directories are denied** for write-capable tools (FileWrite/FileEdit/Bash/Run/NotebookEdit): `/etc/`, `/usr/`, `/bin/`, `/sbin/`, `C:\Windows\`, `C:\Program Files*\`, `C:\ProgramData\`.
- **Destructive command categories are auto-denied** (`classifier.ts` `DESTRUCTIVE_PATTERNS`): recursive/force delete (`rm -rf`), filesystem format (`mkfs`), raw disk write (`dd of=`), partitioning (`fdisk`/`parted`), recursive `chmod`/`chown`, firewall (`iptables`), service control (`systemctl stop|disable|mask`), bootloader changes, LVM creation, shutdown/reboot.
- **Engine order** (`engine.ts`, deny-first): deny rules → tool check → security-critical (bypass-immune) → plugin rules (Step 3.5, can tighten but never loosen) → bypass → allow rules → ask rules → mode default. Bypass mode requires explicit `KC_ALLOW_BYPASS=1` and never overrides security-critical checks. `WebFetch` to internal/private network URLs is denied (SSRF guard).

### Zero-trust reporting (RI-SPEC v1.0)

- Sub-agent completion reports are not trusted by default. When a spawn sets `reportPolicy` and/or `checkpoints`, `validateReport()` runs R1–R5 deterministically: required sections, numeric-claim→`evidenceLine` binding, obligation citations, declared files vs ExecutionEnv writes, and environment-claim cross-checks.
- Blocker findings trigger at most one resume follow-up by default (hard cap 2). Warning findings never trigger follow-up; they are attached to `SubAgentResult.meta.reportFindings`.
- If blockers survive the follow-up budget, the result is marked `meta.unresolved`, `success` is forced to `false`, and `AggregatedResult` must expose the findings/unresolved agent. It is never rendered as completed.
- Execution traces are memory-only: command + exit code + stdout/stderr truncated to 4 KB, plus an observed file-write list. They are attached to `SubAgentResult.meta.executionTrace` and never persisted to disk.
- Main-agent post-turn output gets the same R1/R2-style audit via the registered reporting-integrity hook in `src/hooks/postTurnHooks.ts`; findings are attached as message metadata for controller display.

### Job runtime boundary (JTR-SPEC v1.0)

- A `submitMessage` is one job with a host-owned `JobContract`; identity/source/jobId are host-assigned, and `--job-mode`/`--job-contract` may only narrow scope/acceptance.
- The loop ending is not success: consumers must render the terminal `JobOutcome` (`succeeded` exit 0; `unverified`/`unresolved`/`blocked`/`failed` exit 1; `cancelled` 130/143). Required checks must run against the delivered workspace at the current contract revision; non-zero exit, empty/all-skipped collections, timeouts and missing evidence never count as success.
- Never auto-commit or stage user work; explicit delivery goes through the Git tool. Session snapshots restore messages only, never file effects.
- Durable state lives in `~/.kc-cli/jobs/<project-hash>/<jobId>/ledger.jsonl` (append-only, seq+checksum; no raw output). Interrupted jobs are reconciled from content hashes; unknown shell/external effects are surfaced to the operator and never replayed.
- With a versioned price profile and `--max-budget`, provider requests reserve worst-case cost before sending and settle with real usage; unknown usage keeps the reservation outstanding and sub-agents share the parent ledger.

## Key Types

- `ToolDefinition` — Tool interface (`call` + optional `checkPermissions`; no per-tool prepare/finalize hooks)
- `AgentEvent` — Discriminated union for state machine events (includes thinking_delta, cache_status, steered)
- `ChatMessage` / `ToolCall` — Message types for LLM conversation
- `PermissionResult` — Permission decision (allow/deny/ask)
- `MemoryEntry` — Persistent memory with YAML frontmatter
- `KCError` — Typed error with stable ErrorCode (20 codes: api_rate_limit, tool_timeout, budget_exceeded, etc.)
- `ExecutionEnv` — Swappable FileSystem + Shell abstraction for tool backends
- `SessionTree` — Non-linear conversation tree with branching, checkout, merge
- `JobContract` / `JobOutcome` — Host-owned job authorization envelope and the only machine-readable terminal result (status/stopReason/reasons/evidence)
- `JobRecoveryReport` — Crash-reconciliation result (applied/not_executed/conflict/unknown, operator attention, outstanding reservations)

## Testing

- Framework: vitest
- Test locations: `test/**/*.test.{ts,tsx}` (main body, mirrors `src/`) plus co-located `src/**/*.test.ts`
- Mock LLM: `MockLLMClient` for preset responses and error injection
- Mock ExecutionEnv: `MockFileSystem` + `MockShell` for tool testing without real I/O
- Sandbox tests: `sandbox-e2e.test.ts` for isolation verification
- Multi-agent tests: `multi-agent.test.ts` for orchestrator coverage
- Job-runtime suites: `npm run test:trusted-job` (contracts, outcome, verification, ledger, recovery/crash, leases, budget reservations, retention, performance contract)
- Release/package smoke: `npm run test:package` (packs the tarball, installs outside the repo, runs CLI + scripted provider)
- Artifact contents: `npm run test:artifact` after `npm run build` (required runtime modules, no source/test/secret leakage)
- Reproduce a single failing test: `npx vitest run <file-path>` (add `-t "<test name>"` to narrow to one case)
- **Soft-skip ban** (audit round3 T03): environment-dependent tests must skip via `it.skipIf`/`describe.skipIf` so they appear in the reporter's skipped count — silent early-`return` inside a test body, or runtime-conditional `try { await import() }` + `describe.skip` downgrades, are forbidden; a green CI run with hidden skips is treated as unverified. CI runs a dedicated `sandbox-e2e` job (ubuntu + bubblewrap) where the backend exists and skips indicate regressions.
- **Mock ban for security-critical modules** (audit round3 C4): do not `vi.mock` permissions/sandbox/protectedPaths and then assert call counts on the mocks — such mock-asserts-mock cases are invalid coverage; drive the real implementation with `MockFileSystem`/`MockShell` instead.

### UI red lines (ui-structural-hardening, non-negotiable)

- **Any UI behavior change MUST ship with a behavior-level test** in `test/ui/behavior/**` (real AppRoot rendered via the harness). Arithmetic-only test edits (tweaking layout math assertions) do NOT count as coverage.
- **ESC semantics**: the focus stack (`src/ui/focus-stack.ts`) is the single arbiter — never add a second `useInput` for keys, never bind `escape` in the keybinding schema; changes to ESC behavior must update `esc-matrix.test.tsx`.
- **Layout truth**: Yoga (ink flexbox) owns all measurement; `src/ui/layout.ts` is policy-only — never reintroduce reserved-height constants or parent-computed child heights (guarded by `layout.test.ts` and `layout-anchor.test.tsx`).
- **Data contracts** live in `src/ui/view-protocol.ts` only; never import contracts from component files (enforced by `dead-path-guard.test.ts` — its deny/exemption lists are the reviewed source of truth).

## AI Debugging

- **Structured logger**: `src/services/infra/logger.ts` — JSON lines written to **stderr** (`console.error`) by default; fields: `timestamp`, `level`, `module`, `message`, optional `correlationId` and `data`. Pre-built module loggers (`logger.api`, `logger.permissions`, `logger.query`, …) stamp the `module` field for per-subsystem filtering; `devFormatter` gives human-readable output.
- **Log level**: default `info`; override via env `LOG_LEVEL=debug|info|warn|error` (read at startup in `src/bootstrap/init-sequence.ts`).
- **correlationId**: opt-in — set via `setCorrelationId(id)` or `configureLogger({ correlationId })`; once set, every entry carries it, so one session's logs can be isolated by filtering stderr for that id (`Select-String <id>` / `grep <id>`).

## Documentation

- **Reference**: `docs/repowiki/` — 15 deep-dive documents covering all subsystems (Home, Architecture, Query-Engine, Tools-System, API-Clients, Permission-System, Sandbox, Orchestrator, Memory-System, Plugin-System, UI-System, State-Management, Configuration, Testing, Development-Guide)
- **Guides**: `docs/guides/` — Tool development, API clients, MCP, LSP, plugins, migration, SWE-bench
- **Specs**: `docs/specs/` — Hardening/optimization specs and task breakdowns (architecture, UI structural, intent-context, memory LLM extraction, safety verification)
