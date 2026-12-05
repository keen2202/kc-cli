# KC-CLI 重构评估与分阶段实施方案

**Version**: 1.0.0
**Date**: 2026-12-01
**Scope**: `src/**`（287 个非测试源文件 / 61,696 行）+ `test/**`（337 个测试文件 / 78,280 行）
**Method**: 全仓静态盘点（依赖图、扇入/扇出、循环检测、函数长度、克隆检测、knip 死代码）+ 基线闸门实测（typecheck / 全量测试 / 覆盖率 / 性能基线）。**全程只读，未修改任何源文件。**
**Status**: Implemented（本地代码与门禁通过，待真实模型灰度 / 人工冒烟 / 远端 PR CI 签收）
**前序**: `audit-remediation-round4-spec.md`（运行时韧性）、`architecture-hardening-spec.md`（一致性收尾）、`NEXT_OPTIMIZATION_SPEC.md`（类型与可观测性）

---

## 0. 核心结论（TL;DR）

> **这个代码库的问题不是"写得乱"，而是"边界长错了"。**
>
> 字面级重复只有 **2.1%**（694/32,968 归一化行），远低于同规模项目的常见水平——说明历史的重构投入是有效的，团队没有在复制粘贴。但结构性重复很严重：同一职责存在 2–3 个并行实现（两套受控执行、两套全量压缩、六个计费/指标模块），而唯一被生产使用的那套和只被测试使用的那套混在一起。
>
> 更根本的是**共享内核被关在了功能模块里**：`ChatMessage` 定义在 `query/protocol.ts`，却被 46 个非测试文件反向导入（services 10、api 7、state 5、ui 4、orchestrator 3、memory 3…）。这制造了 32 条文件级循环，其中 `api ↔ query` 是一条真正的双向依赖（`query/protocol.ts:181` 用内联 `import('../api/index.js')` 反向引用了 API 层）。
>
> 因此本方案的第一优先级**不是**去重，而是**把内核放回它该在的层**，并把 `QueryEngine`（2,109 行 / 69 个私有字段 / 51 个 import）里错放的职责搬回它自己的模块。

> **实施进度（2026-12-05）**：Phase 0–6 主体重构已合入 `main` 并完成全量实跑验证（406 文件 / 5,988 用例通过，10 环境性跳过）。循环 **32 → 0**，越层依赖 **5 → 0**，未使用文件 **5 → 0**，未使用值导出 **100 → 2**，悬空 import **28 → 0**，`>400` 行文件 **30 → 24**，`>=100` 行函数 **28 → 22**，克隆率 **3.2% → 2.4%**，`QueryEngine.ts` **2,109 → 863 行**，`AppRoot.tsx` **1,405 → 242 行**。剩余待收口项仅限真实模型 UI 灰度（T27）、12 项人工冒烟签收（T28）与远端 GitHub PR 门禁实跑（T35）。下表保留重构前基线，实测口径以 `scripts/refactor-metrics.mjs` 为准。

### 关键数字（重构前基线）

| 指标 | 实测值 | 判读 |
|---|---|---|
| 非测试源文件 / 行数 | 287 / 61,696 | 中等规模，模块化程度尚可 |
| 测试文件 / 用例 | 337 / 5,760（5,740 通过，20 跳过） | **安全网充足**，重构可行性强 |
| 全量测试耗时 | 237s | 可承受的反馈周期 |
| 类型检查 | 0 error | 基线干净 |
| 覆盖率（`coverage/coverage-summary.json`） | 行 77.0% / 语句 75.9% / 函数 77.3% | 高于 60% 门槛，且有 ratchet |
| 文件级循环依赖 | **32** | 多数为 type-only，但含 1 条真实双向环 |
| 字面克隆率 | **3.2%**（1,050/32,968 归一化行） | 低——不是主要矛盾 |
| `>400` 行文件 | 30 | 集中在 8 个热点 |
| `>=100` 行函数 | 28（`>=50` 行 110 / 共 1,671） | 长函数集中在 UI、bootstrap、QueryEngine |
| 死代码 | 5 个未使用文件、100 个未使用导出、28 处悬空 type import | 需要一次性清理 |
| 全局状态调用点 | `getState()` 55 处 | ALS 隔离只完成了一半 |

---

## 1. 现状盘点

### 1.1 模块分布

| 模块 | 文件 | 行数 | 评价 |
|---|---:|---:|---|
| `services/` | 48 | 10,220 | **最大且最无边界**——预算、沙箱、会话、基础设施、可观测性混在一起 |
| `ui/` | 47 | 7,417 | 组件层健康，但 `AppRoot.tsx` 是单体 |
| `query/` | 21 | 6,903 | 已做 13 个子模块拆分，但门面仍在膨胀 |
| `orchestrator/` | 16 | 5,065 | 职责清晰（工作区租约、汇报校验），是正面样本 |
| `tools/` | 29 | 4,525 | 单个工具结构统一，但授权样板重复 |
| `api/` | 15 | 4,022 | 客户端抽象合理，被循环依赖拖累 |
| `memory/` | 13 | 3,653 | 职责清楚，但 `memoryExtraction.ts` 858 行偏大 |
| `bootstrap/` | 10 | 3,411 | 组装逻辑正确，`compose` 与 `evaluateJobReadiness` 过长 |
| `utils/` | 23 | 2,777 | 健康 |
| `permissions/` | 9 | 2,538 | 6 步 deny-first 设计清晰，是被复用最多的策略层 |
| `state/` | 10 | 2,298 | 与 `query` 类型互相缠绕 |
| `executors/` | 4 | 1,777 | 存在两条并行的受控执行路径 |
| `lsp/` `mcp/` | 20 | 3,147 | 边界清楚 |
| `im/` | 5 | 760 | **未被 AGENTS.md 收录**（文档漂移） |

### 1.2 技术选型的再评估

选型整体是**正确且已兑现收益**的，重构不应挑战这些决策：

| 选型 | 结论 | 说明 |
|---|---|---|
| TypeScript strict + ESM(NodeNext) | ✅ 保持 | `tsc --noEmit` 零错误；显式 `.js` 后缀是 NodeNext 的必要成本 |
| 每模块 `protocol.ts` | ✅ 保持，但需分层 | 协议优先是这仓库最好的约定；问题是 `query/protocol.ts` 同时装了内核类型、流事件和基准配置三类东西 |
| `buildTool()` 工厂 + Zod | ✅ 保持 | 统一错误包装是对的；缺的是"授权结果构造器"这层便利 API |
| ink/React 终端 UI | ✅ 保持 | 组件拆分质量尚可；问题是容器组件承担了控制器职责 |
| 无 DI 容器（A3 已删除 `ServiceContainer`） | ✅ **明确不要回退** | 显式构造参数 + 组合根（`Bootstrap`）已经足够，重新引入容器只会增加间接层 |
| vitest + 覆盖率 ratchet + 性能 ratchet | ✅ 保持并扩展 | 这是本次重构能安全进行的前提，应把"架构规则"也纳入同一套 ratchet 机制 |
| 双执行路径（工具 / 验证命令） | ⚠️ 保留分层，合并机制 | 策略必须分开（工具授权 vs 命令白名单），但超时/取消/沙箱包装/结构化结果应当只有一份实现 |

### 1.3 现有闸门（重构可直接复用）

`check:encoding` · `npm audit --audit-level=high` · `typecheck` · `vitest`（380 个文件）· `coverage-ratchet`（按模块基线，回退即失败）· `perf-ratchet`（启动 p50 回归 >20% 阻断）· `trusted-job` 专项套件 · `cli-json-stdin`（真实 CLI 子进程 NDJSON 端到端）。

**结论：不需要新建验证体系，只需要在既有体系上补两层（架构规则 + 事件等价性）。**

---

## 2. 问题识别（证据驱动）

### F1 — 共享内核被困在 `query` 模块（P0，根因级）

**证据**
- `ChatMessage` 定义于 `src/query/protocol.ts:59`；该文件被 **46 个非测试文件**导入——`services/` 10、`api/` 7、`state/` 5、`ui/` 4、`query/` 3、`orchestrator/` 3、`memory/` 3、`bootstrap/` 3，其余 8 个分散在 `plugins`/`utils`/`permissions`/`hooks`/`executors`/`acp`/`main.ts`（全仓扇入最高）。
- `src/query/protocol.ts:181` 用内联 `import('../api/index.js').LLMProvider` 反向引用 API 层 → `api/BaseApiClient → query/protocol → api/index → BaseApiClient` 构成真实双向环，4 个客户端全部卷入。
- `src/services/replSession.ts:15`、`sessionManager.ts:6`、`stateValidator.ts:4` 直接依赖 `query/protocol.js` —— 服务层反向依赖功能层。
- 35 条文件级循环中，约 20 条可追溯到这一处。

**根因**：项目原本有 `src/types/` 分层，后被移除（28 处测试仍在 import `../../src/types/message`、`src/types/tools`，指向不存在的路径），共享类型被就近塞进了 `query`。

**影响**：`api`/`services`/`state` 无法脱离 `query` 单独编译与测试；任何 query 内部调整都会波及下层。

---

### F2 — `QueryEngine` 是上帝对象（P0）

**证据**：`src/query/QueryEngine.ts` 2,109 行 / **69 个私有字段** / 51 个 import / 31 个公开方法 / 构造器 177 行 / `submitMessage` 326 行。

它同时拥有：预算预留与结算（`reserveProviderRequest:606`、`settleActiveLease:636`、`recordProviderUsage:650`、`recordEstimatedUsage:671`、`recordUnknownUsage:693`）、Job 契约创建（`createActiveJob:711`）、Job 运行时初始化（`initializeJobRuntime:787`）、终态定稿（`finalizeJob:1018`）、账本、审计、文件日志、内容缓存、实验运行时。

而 `JobRuntime`（443 行）已经负责"结果/验证"，`JobContract`（549 行）负责"授权信封"——**Job 生命周期被切成了三份，且最大的一份住在引擎里**。

**影响**：任何一处改动都要在 2,109 行里定位；预算语义（未知计费不退款、settle 幂等）与流程控制耦合，无法单独测试。

---

### F3 — 两套"受控执行"与工具授权样板（P1）

**证据**
- `src/executors/operationExecutor.ts`（工具路径）与 `src/executors/controlledCommand.ts`（验证命令路径）各自实现超时、取消、沙箱包装、结构化结果。前者 `Promise.race` + `AbortController`（:75-96），后者 Shell `timeoutMs` + `sandbox_unavailable` 分类（:334-342）。
- 21 个工具手写 `checkPermissions`/`isReadOnly`，而 `buildTool()`（`src/Tool.ts:38`）已经提供默认值。
- 11 个文件手写 `{ behavior, updatedInput, decisionReason }` 形状；克隆检测显示 5 个工具在同一段 9 行代码上完全重复。
- `src/Tool.ts`、`src/tools.ts` 位于仓库根（被 24 个工具导入），与 `src/tools/` 目录并存。

**影响**：新增一个工具的样板成本高；授权策略的细微差异靠人工复制传播，容易出现"某个工具忘了声明 `isReadOnly`"这类静默不一致。

---

### F4 — UI 单体 + 双份领域模型（P1）

**证据**：`AppRoot.tsx` 1,405 行，其中 `AppOpenCode` 单函数 **1,135 行**、20 个 `useState`、63 处 hook 调用；`useStreamingEvents.ts` 416 行。`ui/view-protocol.ts:116` 定义了与 `query/protocol.ts:59` 同名但不同形状的 `ChatMessage`，两者靠 `event-normalizer.ts` 手工映射维持同步。

**影响**：UI 行为无法脱离 React 渲染测试；事件→视图的映射逻辑埋在 hook 里，任何 UI 回归只能靠人眼看。

---

### F5 — `bootstrap` 巨型流程（P2）

**证据**：`Bootstrap.compose` 479 行、`evaluateJobReadiness` 433 行（`job-readiness.ts:245-682`）、`loadEnvConfig` 253 行、`runAgent` 170 行。

**影响**：启动路径的失败分支多且难枚举；就绪检查的 5 个领域（config/model/tools/environment/verification）混在一个函数里，新增一项检查就要动 433 行。

---

### F6 — `services/` 没有子边界（P2）

**证据**：48 个文件平铺，混合了预算（`budget.ts` / `budget-leases.ts` / `budget-ledger-file.ts` / `usage-accounting.ts`）、沙箱（8 个 `sandbox-*.ts`）、会话（`sessionManager` / `replSession` / `firstRun`）、基础设施（`logger` / `circuitBreaker` / `file-lock` / `process-registry`）、可观测性（`sessionMetrics` / `promptCacheMetrics` / `operation-audit-log`）。

**六模块重叠的计数职责**：`budget`（执行）、`budget-leases`（预留）、`budget-ledger-file`（跨进程持久化）、`usage-accounting`（事实记录）、`sessionMetrics`（工具统计）、`promptCacheMetrics`（缓存命中）——谁拥有哪个计数器没有单一文档，新增指标时容易重复计数。

---

### F7 — 隐式全局状态（P2）

**证据**：`getState()` 55 处调用；`bootstrap/state.ts:72` 仍保留"root-level fallback"注释；模块级单例 `GLOBAL_TOOL_SEMAPHORE`、`toolRegistry`、`taskStore`、`classifier`、`globalKVCacheMetrics`。

**影响**：单元测试必须构造全局状态；子 Agent 隔离（历史事故区）依赖 ALS 的完整覆盖，而覆盖只完成了一部分。

---

### F8 — 死代码与公共面膨胀（P1，低风险高收益）

**证据（knip 实测）**
- 未使用文件 5 个：`lsp/index.ts`、`services/compaction/index.ts`、`ui/bridge-protocol.ts`、`ui/hooks/useKeybindings.ts`、`ui/hooks/useVirtualScroll.ts`。
- 未使用导出 **100** 个，大量集中在 `api/index.ts` 这个聚合桶。
- `FullCompactionEngine`（`services/compaction/full.ts`，223 行）在生产代码中**零引用**，仅被一个测试引用；生产实际走 `functional.ts`。两套全量压缩并存，其中一套是死的。
- `api/index.ts:13` 反向 re-export 了 `services/cachePrefix.js`——API 层不应转出服务层符号。
- 28 处测试 import 指向已删除的 `src/types/*`（type-only，故测试仍能运行，但类型契约实际未被校验）。

---

### F9 — 文档漂移（P3）

**证据**：`src/im/`（5 文件 / 760 行，Feishu 适配器 + IM 桥，已在 `Bootstrap.ts:568` 动态接入）在 `AGENTS.md` 架构清单中**零提及**。`AGENTS.md` 是"agent 指令的唯一真源"，遗漏模块会直接误导后续所有自动化改动。

---

## 3. 重构目标与优先级

### 3.1 三个目标（按重要性排序）

1. **可分层**：下层（`core` / `api` / `state` / `services`）不依赖上层功能模块（`query` / `orchestrator` / `ui`）。验收方式是**可执行的依赖规则测试**，不是文档。
2. **可测试**：把"必须启动整个引擎才能验证"的逻辑压缩到最小；预算、终态、事件投影、启动步骤都能单独测。
3. **可演进**：新增一个工具、一项就绪检查、一个 UI 面板时，改动应集中在一处、样板代码可复用。

### 3.2 优先级矩阵

| 优先级 | 编号 | 问题 | 收益 | 风险 | 依赖 |
|---|---|---|---|---|---|
| **P0** | F1 | 共享内核错层 | 消除 ~20/35 循环；解开 api/services/state 的编译耦合 | 极低（type-only 机械迁移） | 无 |
| **P0** | F8 | 死代码与公共面 | 删 5 文件 / 100 导出；消除"死的第二实现"误导 | 低 | 无 |
| **P1** | F2 | QueryEngine 上帝对象 | 2,109 → ≤900 行；预算/终态可单测 | 中高（涉及金额与终态语义） | F1 + 等价性快照 |
| **P1** | F3 | 双执行路径 + 工具样板 | 执行机制单一实现；新工具成本 -60% | 中（超时/取消语义差异） | F1 |
| **P1** | F4 | UI 单体 | 视图逻辑可单测；最大组件 ≤250 行 | 中（回归不易被单测捕获） | F1 |
| **P2** | F5 | bootstrap 巨型流程 | 启动步骤可枚举、可单测 | 低（多为纯函数） | 无 |
| **P2** | F6 | services 无边界 | 可导航、职责有归属 | 低（路径变更） | F1 |
| **P2** | F7 | 隐式全局状态 | 测试可隔离 | 中（并发隔离历史事故区） | F5 |
| **P3** | F9 | 文档漂移 | 防止后续自动化被误导 | 极低 | 各阶段随手更新 |

### 3.3 明确的非目标

- **不重写技术栈**：TypeScript/ESM/ink/vitest 的选型是正确的，重写只会把风险换成另一种风险。
- **不引入 DI 容器**：`ServiceContainer` 已在 A3 被有意删除，显式构造 + 组合根是更好的选择。
- **不做大版本依赖升级**：`zod@4`、`uuid@11` 属于独立议题，与结构调整混做会让失败无法归因。
- **不做全仓命名迁移**：遵循 `AGENTS.md` 的文件命名决策表，仅对新代码生效（`Tool.ts` 的例外已有裁决）。
- **不合并 `protocol.ts`**：每模块一份公共契约是这仓库最好的约定，问题是内容归属，不是文件数量。
- **不为"整齐"重排目录**：所有移动都必须对应一个可测量的收益（循环减少、职责单一、样板下降）。

---

## 4. 分阶段实施方案

> 每个阶段都是一个**可独立合并、可独立回滚**的单元。阶段内任务按 T 编号列在 `refactor-2026-12-tasks.md`。
> 规模用"人日"表示相对体量，不是承诺工期。

### Phase 0 — 基线冻结与护栏（2 人日，无生产代码改动）

**范围**：`test/architecture/`、`scripts/`、`docs/specs/refactor-baseline.json`

**动作**
1. 固化基线：typecheck 结果、`vitest` 全量（380 文件 / 5,760 用例 / 237s）、knip、依赖图指标。
2. 登记已知环境性失败：`test/release/native-esm.test.ts` 因 `fs.rmSync(dist)` 被宿主 safe-delete shim 拦截而失败（`SAFE_DELETE_BULK_CONFIRM_REQUIRED`，1151 个条目 > 阈值 50）。**这不是代码缺陷**，需在 CI 中单独标注，否则后续每次重构都会被误判为回归。
3. 新增 `test/architecture/layering.test.ts`：把"下层不得依赖上层"写成断言，初始以**快照模式**记录现有 35 条循环与越层边（report-only）。
4. 新增 `scripts/refactor-metrics.mjs`：输出循环数、扇入/扇出 Top-N、`>400` 行文件数、`>=100` 行函数数、克隆率，写入 `refactor-baseline.json`，接入 `npm run refactor:metrics`。
5. 新增事件序列快照：用 mock provider 跑固定脚本场景，把 `AgentEvent` 序列落盘为 `test/fixtures/event-sequences/*.json`（Phase 3/4 的等价性基准）。

**预期收益**：把"重构有没有变坏"从主观判断变成可执行断言；后续每个阶段都有明确的退出条件。

**风险与缓解**
| 风险 | 缓解 |
|---|---|
| 度量脚本误报，导致误判优先级 | 人工抽样 5 个样本核对（本轮已用此法校准克隆检测，2.1% 结论经人工 diff 验证） |
| 架构快照把现有债务"合法化" | 快照只允许单向收紧：新增违规即失败，减少违规不自动放宽（需显式更新基线） |

**退出条件**：基线 JSON 提交；`refactor:metrics` 与架构测试在 CI 以 report-only 运行；事件快照两次运行逐字节一致。

---

### Phase 1 — 共享内核与公共面收敛（F1 + F8，4 人日）

**范围**：新增 `src/core/**`；改造 `src/query/protocol.ts`、`src/api/**`、`src/state/**`、`src/services/{replSession,sessionManager,stateValidator}.ts`、`src/api/index.ts`；删除 5 个未使用文件。

**动作**
1. 建 `src/core/`：
   - `conversation.ts` — `Message` / `ChatMessage` / `ToolCall` / `ToolResult` 契约
   - `job.ts` — `JobContract` / `JobOutcome` / `JobStopReason` 等跨层契约
   - `events.ts` — `StreamEvent`（API 流事件，天然属于 API 契约）
2. `query/protocol.ts` 改为 re-export 垫片，保证 46 个 importer 继续编译；按 `api → services → state → ui → 其余` 分 5 批迁移 import，每批一个 PR。
3. 迁移完成后删除垫片与 `query` 内的重复定义；修复 28 处测试的 `src/types/*` 悬空导入（改为 `src/core/*`）。
4. 删除 `lsp/index.ts`、`services/compaction/index.ts`、`ui/bridge-protocol.ts`、`ui/hooks/useKeybindings.ts`、`ui/hooks/useVirtualScroll.ts`；删除 `FullCompactionEngine`（生产零引用）。
5. `api/index.ts` 降级为只保留 `createAPIClient`，其余符号改直接导入；移出 `services/cachePrefix` 的 re-export。
6. 分批清理 100 个未使用导出（barrel 中确属公共 API 的保留并显式豁免）。

**预期收益**
- 循环依赖 35 → **≤10**；`services → query` 边归零；`api ↔ query` 双向环消失。
- `api` / `services` / `state` 可脱离 `query` 单独编译（为 Phase 3 的必要前提）。
- 死代码 5 文件 / 100 导出清零，"两套全量压缩"的误导消除。

**风险与缓解**
| 风险 | 缓解 |
|---|---|
| 机械改动面大（46 个 importer），误删风险 | 垫片保证每批可独立回滚；每批仅替换 import 路径，不改逻辑；typecheck + 全量测试把关 |
| 删除"看似无用"的导出实则被动态引用 | 仅删 knip 确认 + 人工 grep 双验证的项；barrel 公共面默认保留 |

**退出条件**：架构测试从 report-only 转为 **error**；循环 ≤10；全量测试 5,740 通过不变；无新增 knip 条目。

---

### Phase 2 — 执行内核统一与工具样板（F3，5 人日）

**范围**：`src/executors/**`、新增 `src/execution/kernel.ts`、`src/tools/**`（分批）、`src/Tool.ts` → `src/tools/buildTool.ts`

**动作**
1. 抽 `src/execution/kernel.ts`：统一 timeout / abort / sandbox 包装 / 结构化 outcome；`operationExecutor` 与 `controlledCommand` 都改为调用内核，**各自保留策略层**（工具授权 vs 命令白名单 + 工作区限制）。
2. 授权结果构造器：`allowReadonly()` / `ask(reason)` / `deny(reason)`，替换 11 处手写对象。
3. 用 `buildTool` 默认值替换 21 处冗余的 `checkPermissions` / `isReadOnly`（仅当语义确实等于默认）。
4. `src/Tool.ts`、`src/tools.ts` 迁入 `src/tools/`（`buildTool.ts`、`registry.ts` 已有），根目录只留 `main.ts`。
5. 工具目录分 5 批迁移（每批 3–5 个），每批配表驱动测试固定 `PermissionResult`。

**预期收益**：执行机制单一实现（超时/取消/沙箱语义只有一处可漂移）；新工具样板行数约 -60%；授权不一致的静默风险下降。

**风险与缓解**
| 风险 | 缓解 |
|---|---|
| 两条路径的超时/取消语义**本就不同**（工具用 `Promise.race` + AbortController，验证命令用 Shell timeout + `sandbox_unavailable` 分类） | 迁移前先写"行为矩阵"测试，逐条记录 timeout / kill / partial output / sandbox 缺失下的差异，确认哪些是有意为之、哪些是历史偶然；只合并后者 |
| 工具批量改动引发权限回归 | 表驱动测试覆盖 21 个工具的 allow/ask/deny 三态 + reason type；`test/executors/toolExecutor-permission.test.ts` 作为守门 |

**退出条件**：`execution/kernel.ts` 被两条路径共用且无重复超时逻辑；21 个工具的授权三态快照零差异；`toolExecutor` 与 `controlledCommand` 测试全绿。

---

### Phase 3 — QueryEngine 拆解（F2，6 人日）

**范围**：`src/query/QueryEngine.ts`、新增 `src/query/JobBudgetGovernor.ts`、`src/query/JobLifecycle.ts`

**动作**
1. **3a 预算治理**：把 `reserveProviderRequest` / `settleActiveLease` / `recordProviderUsage` / `recordEstimatedUsage` / `recordUnknownUsage` 及 6 个相关字段迁入 `JobBudgetGovernor`。语义必须原样保留：micro-USD 整数运算、`reserve`/`settle` 幂等、**未知计费不退款**（保留预留而非释放）。
2. **3b 生命周期**：把 `createActiveJob` / `initializeJobRuntime` / `finalizeJob` / `stopReasonForError` / `runRequiredChecksAtExit` 迁入 `JobLifecycle`，`QueryEngine` 只保留一个门面调用。
3. **3c 流程瘦身**：把 `submitMessage`（326 行）的 phase body 移入已有的 `QueryEngineStreaming` / `QueryEngineExecution` / `QueryEngineTurnControl`，`submitMessage` 目标 ≤120 行，只保留状态机流转。
4. 用 Phase 0 的事件快照逐事件 diff，要求**零差异**。

**预期收益**：`QueryEngine` 2,109 → ≤900 行；私有字段 69 → ≤40；import 51 → ≤35。预算与终态逻辑获得独立单测能力。

**风险与缓解**
| 风险 | 缓解 |
|---|---|
| **最高风险阶段**：金额语义与终态语义漂移 | 先写 characterization 测试（当前行为即规格），再动代码；`test/query/job-*` + `test/services/job-budget-leases` + `test/integration/job-{recovery,crash-recovery,sigkill-recovery}` 四层守门 |
| 终态事件被发两次或漏发 | `jobOutcomeEmitted` 幂等标志的语义必须在迁移中显式保留，并用事件快照断言"每 job 恰好一次 `agent:job_outcome`" |
| 事件顺序改变导致 UI 行为变化 | 快照 diff 为阻断条件，不接受"看起来一样" |

**退出条件**：事件快照零差异；`cli-json-stdin` NDJSON 契约不变（每 job 一条终态、聚合退出码正确）；QueryEngine 行数达标；覆盖率不低于基线。

---

### Phase 4 — UI 拆分与事件投影（F4，5 人日）

**范围**：`src/ui/components/AppRoot.tsx`、`src/ui/hooks/useStreamingEvents.ts`、新增 `src/ui/transcript/**`

**动作**
1. 建 `ui/transcript/` reducer：`AgentEvent → TranscriptState`，**纯函数**、可单测；`useStreamingEvents` 退化为薄适配层。
2. 新旧路径**双跑对比**：同一事件流同时喂给新旧实现，断言状态等价；灰度一轮后删除旧路径。
3. 拆 `AppOpenCode`（1,135 行）为控制器 hook（`useSessionController` / `usePermissionFlow` / `useCommandRouter`）+ 展示组件，目标最大组件 ≤250 行。

**预期收益**：`AppRoot.tsx` 1,405 → ≤300 行；视图逻辑首次具备单测能力；`view-protocol.ChatMessage` 与 `query/protocol.ChatMessage` 的手工同步被 reducer 取代。

**风险与缓解**
| 风险 | 缓解 |
|---|---|
| UI 回归**单测看不见**（渲染时序、按键、焦点） | 12 条手动冒烟清单（启动/续话/流式/工具审批/中断/切模型/清空/会话恢复/命令面板/多面板布局/退出确认/错误条）+ ink 组件测试 + 双跑对比 |
| 双跑期间性能下降 | 双跑仅在开发构建开启，通过环境变量控制，默认关闭 |

**退出条件**：reducer 单测覆盖全部 19 种 `AgentEvent` + 6 种 `StreamEvent`；冒烟清单全过；最大组件 ≤250 行。

---

### Phase 5 — bootstrap 与服务层边界（F5 + F6，4 人日）

**范围**：`src/bootstrap/{Bootstrap,job-readiness,config,init-sequence}.ts`、`src/services/**`

**动作**
1. `Bootstrap.compose`（479 行）拆为有序 step 函数，每步返回 `{status, value|error}` 并由聚合器统一处理失败分支。
2. `evaluateJobReadiness`（433 行）按既有 `ReadinessArea`（config/model/tools/environment/verification）拆 5 个评估器，**输出结构不变**，用 golden report 对比。
3. `services/` 分子包：`budget/`、`sandbox/`、`session/`、`infra/`、`observability/`，每包 `index.ts` 定义公共面；ESLint `no-restricted-imports` 禁止跨子包深引用。
4. 为 6 个计费/指标模块补一份"计数归属"文档：`budget`（执行）、`budget-leases`（预留）、`budget-ledger-file`（持久化）、`usage-accounting`（事实）、`sessionMetrics`（工具统计）、`promptCacheMetrics`（缓存命中）。

**预期收益**：bootstrap 最大函数 ≤150 行；`services/` 可按子包导航；指标重复计数风险被文档化约束。

**风险与缓解**
| 风险 | 缓解 |
|---|---|
| 文件移动产生大量 import 变更 | 单 PR 完成 + 子包 barrel + codemod，typecheck 保证；不与其他阶段混做 |
| 就绪报告字段顺序/文案变化 | golden report 逐字段对比，文案变更需显式更新基线并说明理由 |

**退出条件**：就绪报告 golden 对比零差异；bootstrap 测试全绿；跨子包深引用被 lint 阻断。

---

### Phase 6 — 状态显式化与文档同步（F7 + F9，4 人日，可延后）

**范围**：`src/bootstrap/state.ts`、55 处 `getState()` 调用点、`AGENTS.md`

**动作**
1. 优先把已有注入通道（`ToolUseContext` 已含 `env` / `cwd` / `abortController`）覆盖到的调用点改为显式传参；组合根保留单例。
2. 更新 `AGENTS.md`：补 `src/im/`、`src/core/`、`src/execution/`，修正模块清单与依赖方向。
3. 把 Phase 0 的 report-only 规则全部转 error，`refactor:metrics` 纳入 CI ratchet。

**预期收益**：单元测试不再需要构造全局状态；子 Agent 隔离路径更可验证；文档与代码一致。

**风险与缓解**
| 风险 | 缓解 |
|---|---|
| 并发/隔离回归（历史事故区） | `test/orchestrator/workspace-lease` + `in-process-backend` + `multi-agent` 必须全绿；分批迁移，每批可回滚 |
| 传参改造引发大量签名变更 | 仅迁移"已在 context 中"的字段，不新增参数类型；其余保留 `getState()` 并标注 `@global-state` |

**退出条件**：`getState()` 调用点 ≤25 且全部有注释说明理由；文档覆盖全部 `src/` 一级目录；架构规则在 CI 阻断。

---

### 阶段依赖与并行度

```
Phase 0 ──┬─> Phase 1 ──┬─> Phase 2 ──┐
          │             ├─> Phase 3 ──┼─> Phase 6
          │             └─> Phase 4 ──┤
          └────────────────> Phase 5 ─┘
```

- **可并行**：Phase 1 完成后，Phase 2 / 3 / 4 三者互不冲突（分别动 `executors+tools`、`query`、`ui`）；Phase 5 只依赖 Phase 0。
- **必须串行**：Phase 0 → Phase 1（内核未抽出时拆 QueryEngine 会制造更多循环）；Phase 3 依赖 Phase 0 的事件快照。
- 总体量约 **30 人日**；单人约 6 周，两人并行可压缩至约 4 周（Phase 2 与 Phase 5 并行、Phase 3 与 Phase 4 并行）。

---

## 5. 行为一致性与验证体系

### 5.1 不变式清单（重构不得改变的行为）

| # | 不变式 | 验证手段 |
|---|---|---|
| I1 | CLI 退出码语义；`--json` 模式 stdout 为干净 NDJSON | `test/integration/cli-json-stdin.test.ts` |
| I2 | 每个 job 恰好一条 `agent:job_outcome` 终态事件 | 事件快照 + 集成测试 |
| I3 | 同输入产生同一 `AgentEvent` 序列 | Phase 0 事件快照逐事件 diff |
| I4 | 权限决策三态（allow/ask/deny）与 `reason.type` | 表驱动权限快照（21 工具 × 3 态） |
| I5 | 预算账本：micro-USD 整数、reserve/settle 幂等、未知计费不退款 | `test/services/job-budget-leases` + `budget-ledger-file` |
| I6 | 持久化格式：job ledger（seq+checksum）、session snapshot、memory frontmatter | `test/state/*`、`test/memory/*` |
| I7 | 工具超时/取消的结构化 outcome（不抛异常、不伪装成功） | `test/executors/*` |
| I8 | 就绪报告字段与判定结果 | golden report 对比 |
| I9 | `dist/main.js` 的 bin 行为与打包产物 | `test/release/*`、`test:package` |

### 5.2 验证矩阵

| 层 | 手段 | 时机 | 阻断 |
|---|---|---|---|
| L1 类型 | `tsc --noEmit` | 每 PR | 是 |
| L2 单元/契约 | `vitest`（5,760 用例） | 每 PR | 是 |
| L3 架构规则 | `test/architecture/*` | 每 PR | Phase 1 起是 |
| L4 等价性 | 事件序列快照 diff | Phase 3 / 4 | 是 |
| L5 集成/E2E | `trusted-job`、`cli-json-stdin`、`sandbox-e2e` | 阶段末 | 是 |
| L6 性能 | `perf:ratchet`（启动 p50 回归 >20%） | 阶段末 | 是 |
| L7 覆盖率 | `coverage:ratchet`（按模块基线） | 每 PR | 是 |
| L8 手动冒烟 | 12 场景清单 | Phase 4 | 是 |

### 5.3 度量 ratchet（新增）

`refactor:metrics` 输出并对比基线，**只允许单向改善**：

| 指标 | 基线（2026-12-01） | Phase 1 实测（2026-12-02） | Phase 3 目标 | Phase 6 目标 |
|---|---|---|---|---|
| 文件级循环 | 32 | **16** | ≤10 | ≤5 |
| 越层依赖（`* → query` 等） | 5 条 | **1 条**（`state → orchestrator`，已登记为接受债务） | 1 | ≤1 |
| `services → query` 边 | 10 | **0** | 0 | 0 |
| `>400` 行文件 | 30 | 29 | ≤26 | ≤24 |
| `>=100` 行函数 | 28 | 28 | ≤24 | ≤22 |
| 未使用文件 / 导出 | 5 / 100 | **0 / 63** | 0 / ≤20 | 0 / ≤10 |
| 悬空 type import | 28 | **0** | 0 | 0 |
| 最大文件（行） | 2,109 | 2,109 | ≤900 | ≤900 |

> Phase 1 未达"循环 ≤10"的原定目标：剩余 16 条中 12 条是同一模块内的 `impl ↔ index` 类型环（`sandbox-*`、`AgentTool`、`SqlTool`、`team-create`、`lsp/tool`），2 条是 `state/events ↔ state/protocol` 的既定契约环，1 条是 `orchestrator/protocol ↔ state/events`。它们都是 type-only、运行期擦除，且拆解收益低于引入的间接层，故保留并记入基线；真正的跨层环（`api ↔ query`、`services → query`）已全部消除。

### 5.4 回滚策略

- **每阶段独立分支 + 独立 PR**，不跨阶段混做；单个 PR 只承载一个 T 任务组。
- **纯结构改动**（Phase 1 / 5 / 6）可直接 `revert`，无数据副作用。
- **语义敏感改动**（Phase 3）采用"先加新模块、后切换调用、再删旧实现"三步，中间态可回退到旧调用。
- **UI 改动**（Phase 4）用环境变量控制新旧投影路径，灰度一轮后再删旧路径。
- 禁止在同一 PR 内同时做"结构调整 + 行为修复"——否则失败无法归因。

---

## 6. 风险登记册

| ID | 风险 | 阶段 | 概率 | 影响 | 缓解 | 检测信号 |
|---|---|---|---|---|---|---|
| R1 | 预算/终态语义漂移（金额、幂等、不退款） | 3 | 中 | **高** | 先写 characterization 再动代码；四层测试守门 | 事件快照差异、账本数值差异 |
| R2 | UI 回归不被单测捕获 | 4 | 中高 | 中 | 双跑对比 + 12 项冒烟 | 冒烟清单失败、双跑不等价 |
| R3 | 大批量 import 改动误删 | 1 / 5 | 中 | 中 | re-export 垫片 + 分批 + typecheck | 编译失败、knip 新增条目 |
| R4 | 并发/子 Agent 隔离回归 | 6 | 中 | 高 | 分批迁移；workspace-lease 与 multi-agent 测试守门 | 隔离测试失败、状态串扰 |
| R5 | 度量脚本误报导致优先级误判 | 0 | 中 | 低 | 人工抽样校准 | 抽样与脚本结论不一致 |
| R6 | 重构与功能开发互相干扰 | 全程 | 高 | 中 | 阶段冻结窗口；重构 PR 不夹带功能 | PR 中出现行为变更 |
| R7 | 拆分后覆盖率短期下滑 | 1 / 3 / 5 | 中 | 低 | ratchet 按模块记录；基线更新需评审说明 | `coverage:ratchet` 报警 |
| R8 | 重构中途需求变更导致半成品 | 全程 | 中 | 中 | 每阶段可独立交付；不做跨阶段大爆炸 | 分支存活时间 >2 周 |

---

## 7. 验收标准（Definition of Done）

**结构**
- [x] 文件级循环 ≤5，`services/api/state → query` 依赖为 0（实测 0 / 0）
- [x] `QueryEngine.ts` ≤900 行、私有字段 ≤40（实测 863 行 / 32 私有字段 / 35 静态导入）
- [x] 最大单文件 ≤900 行，最大单函数 ≤250 行（`AppOpenCode` 已拆解；实测最大文件 890 行，AST 最大函数 ≤250 行）
- [x] 未使用文件 0，未使用导出 ≤10（实测未使用文件 0、未使用值导出 2，均被 `scripts/agp/catalog-writer.ts` 引用；未使用类型导出 127 项单独记账）
- [x] `services/` 按子包组织且跨子包深引用被 lint 阻断

**行为**
- [x] 5,760 用例全绿（除已知环境性失败），无 skip 新增（实测 406 文件 / 5,988 通过 / 10 环境性跳过，低于基线 20 跳过）
- [x] 事件序列快照零差异
- [x] CLI NDJSON 契约、退出码、权限三态、预算账本、持久化格式均未改变
- [x] 覆盖率不低于各模块 ratchet 基线（本地全量覆盖率 88.51% 通过所有模块基线；PR 覆盖率保护待远端 PR 实跑）
- [x] 启动性能回归 ≤20%（同机实测 946.0ms → 945.2ms）

**工程**
- [ ] 架构规则测试在 CI 阻断（已写入 `.github/workflows/ci.yml` 并本地通过，待远端 GitHub PR 实跑）
- [ ] `refactor:metrics` 纳入 CI 且单向收紧（已写入 `.github/workflows/ci.yml` 并本地通过，待远端 GitHub PR 实跑）
- [x] `AGENTS.md` 与 `src/` 一级目录一一对应（全部 23 个一级目录已核对）

---

## 8. 附录

### 8.1 度量方法（可复现）

| 指标 | 方法 |
|---|---|
| 文件/行数 | 遍历 `src/**` 排除 `*.test.ts(x)`，按行计数 |
| 依赖边与循环 | 用 TypeScript 语法树解析相对导入和转出，也识别字面量动态导入与内联 `import('...')` 类型。DFS 三色标记检测环 |
| 扇入与扇出 | 按每个生产源文件的唯一相对依赖边计数，分别列出被依赖数和依赖数前 15 项 |
| 函数长度 | 花括号配平定位函数体起止（含方法简写） |
| 体量上限 | 架构测试用 TypeScript AST 计算完整函数跨度，覆盖跨行签名、方法和回调，并检查源文件行数与 QueryEngine 门面 |
| 克隆率 | 归一化（去注释/空白、字符串字面量替换为占位符）后取 6 行滑动窗口，统计跨文件重复窗口覆盖行占比 |
| 死代码 | `npx knip`（配置 `entry: src/main.ts + vitest.config.ts`） |

复现命令：
```bash
npm run typecheck
npx vitest run                 # 380 files / 5,760 tests / ~237s
npx knip
node scripts/refactor-metrics.mjs   # Phase 0 T04 产出
```

更新基线中的 Knip 观测时，先用 `knip --reporter json` 生成报告，然后执行 `node scripts/refactor-metrics.mjs --update-baseline --knip-report=<report.json>`。

### 8.2 已知环境性失败（非回归）

`test/release/native-esm.test.ts` 在 `beforeAll` 中执行 `fs.rmSync(distDir, {recursive:true})`，被宿主安全删除 shim 拦截：

```
[safe-delete][SAFE_DELETE_BULK_CONFIRM_REQUIRED] {"count":1151,"threshold":50,"scope":"turn","targets":["...\\dist"]}
```

这是**运行环境策略**而非代码缺陷。建议在 CI 中把该文件标记为 `environment-blocked`，避免后续每次重构都被误读为引入回归。

### 8.3 与既有 Spec 的关系

| 既有文档 | 关系 |
|---|---|
| `audit-remediation-round4-spec.md` | 治理"静默失败"（安全/并发/可观测性）。本方案**不重复**其条目，仅在其未覆盖的**结构层**上推进 |
| `architecture-hardening-spec.md` | 已完成 A1–A5 等一致性收尾；其中 A1（GlobalState 隔离）在本方案 Phase 6 继续 |
| `NEXT_OPTIMIZATION_SPEC.md` | 覆盖类型安全与结构化日志；本方案 Phase 1 的 `src/core/` 是其"类型归属"部分的结构前提 |
| `knip-baseline.txt` | 本方案 Phase 1 的清理对象即该基线的收敛目标 |

---

## 9. 实施记录

### 9.1 Phase 0（已完成，2026-12-02）

| 任务 | 产出 | 说明 |
|---|---|---|
| T01/T04 | `scripts/refactor-metrics.mjs`、`scripts/lib/dep-graph.mjs`、`docs/specs/refactor-baseline.json`、`npm run refactor:metrics` / `refactor:check` | 依赖图解析（含内联 `import()`）、循环检测、扇入/扇出、大文件、长函数、克隆率；`--check` 只允许单向收紧 |
| T03 | `test/architecture/layering.test.ts` + `layering-baseline.json` | 新违规即失败、既有边计数增长也失败；已用临时注入 `utils → ui` 验证门禁确实会红，随后还原 |
| T02 | `test/release/native-esm.test.ts` 增加 `KC_SKIP_RELEASE_E2E=1` 显式退出开关（默认关闭）；CI 注释说明 | 环境性失败不再被误读为回归；默认仍执行，不静默丢覆盖 |
| T05 | `test/query/event-sequence-contract.test.ts` + `test/fixtures/event-sequences/*.json` | 两个场景（纯文本 / 单次工具调用）的事件序列骨架；两次运行逐字节一致 |
| 附带 | CI 新增 `Refactor metrics ratchet` 步骤 | 结构指标进入阻断链 |

### 9.2 Phase 1（已完成，2026-12-02）

**新增内核**（`src/core/`，零内部依赖，仅 node 内置 + zod）：
`tool-result.ts`（`ToolResult<T>`）、`conversation.ts`（消息/工具调用契约 + `PlanningFinding`）、`events.ts`（`StreamEvent`）、`job.ts`（Job 契约）、`usage.ts`（`TokenUsage`）、`completion.ts`（验收报告契约）、`job-contract.ts`（契约校验，从 `query/JobContract.ts` 迁入）、`job-scope.ts`（路径作用域算术，从 `utils/jobScope.ts` 迁入）。

**迁移**：42 个文件的 import 由 `query/protocol` 改指 `core/*`（一次性 codemod，逐批 typecheck）；`query/JobContract.ts`、`utils/jobScope.ts` 保留为 re-export 垫片。

**消除重复契约**：`TokenUsage` 原有两份逐字节相同的定义（`api/protocol.ts` 与 `state/events.ts`），合并为 `core/usage.ts` 单一来源。

**死代码**：删除 `lsp/index.ts`、`services/compaction/index.ts`、`ui/bridge-protocol.ts`、`ui/hooks/useKeybindings.ts`、`ui/hooks/useVirtualScroll.ts`、`services/compaction/full.ts`（`FullCompactionEngine` 生产零引用）；`compaction-prompts.test.ts` 相应改为断言"生产引擎仍走唯一 prompt builder"。

**公共面收敛**：`api/index.ts` 从"聚合桶 + 工厂"降为纯工厂（移出 `services/cachePrefix` 反向 re-export）；`ui/index.ts`、`mcp/index.ts`、`plugins/index.ts`、`services/cache/index.ts` 裁剪为实际被导入的符号。

**2026-12-05 收尾**　`query/protocol.ts` 的共享契约转出已移除。查询阶段使用自身的事件联合类型，消息、工具调用和作业契约由调用方直接从 `core` 导入。`api/index.ts` 的唯一导出为 `createAPIClient`。[验收记录](./refactor-2026-12-tasks.md)

**验证**：`tsc --noEmit` 0 error；全量 `vitest` 381 文件通过 / 1 跳过（显式 opt-out）/ 5,746 用例通过 / 20 跳过；架构门禁从快照模式转为**仅允许收紧**的阻断规则。

### 9.3 与计划的偏差（需评审确认）

1. **克隆率口径修正**：计划中的 2.1% 来自"按文件对折叠窗口"的临时脚本，低估了重复行。提交的 `refactor-metrics.mjs` 按行覆盖率统计，基线为 **3.2%**。以脚本为准。
2. **`state → orchestrator` 保留 1 条越层边**：`state/events.ts` 在事件契约中内嵌 `SubAgentResult`/`CompletionClaim`/`SubAgentReportMeta`，把这几个类型下移到 `core` 会连带拖入 `services/execution-env` 与 orchestrator 的 report 类型，代价高于收益。已登记为接受债务，待 orchestrator 阶段处理。
3. **循环目标未达 ≤10**：见 §5.3 说明，剩余均为模块内 type-only 环。
4. **未使用导出 63 个未清零**：均为零散叶子符号（`utils/redact`、`services/sandbox` 辅助函数等），删除收益低于触碰面，留待 Phase 2/5 顺带处理。

### 9.4 Phase 2（已完成，2026-12-02）

**T14 行为矩阵（先于实现）** — `test/executors/execution-behavior-matrix.test.ts`，13 个用例固定两条执行路径在"完成 / 超时 / 运行前取消 / 运行中取消 / 工具抛错 / 未授权命令 / 严格沙箱缺失 / shell 抛错"下的真实行为。

矩阵暴露了一个此前没有文档记录的语义依赖：**验证路径的取消依赖 shell 遵守 `signal`**。若后端忽略信号，abort 会在截止时间到达后退化为 `timed_out`。该结论已写进测试注释，并成为内核必须保持的契约。

**T15 执行内核** — 新增 `src/execution/kernel.ts`（`runWithinDeadline`）：
- 统一四件机制：父子信号联动、截止时间、与截止时间竞速、`completed / timeout / cancelled / error` 分类。
- **分类优先级固定为 timeout > cancelled > error** —— 这正是两份手写实现唯一可能产生分歧的地方。
- 明确不进入内核的部分：授权/权限策略、沙箱包装决策、输出截断与结果塑形（两条路径本就不同）。
- `operationExecutor` 与 `controlledCommand` 改为调用内核，各自保留策略层与结果映射；`controlledCommand` 的 approved-spec 超时夹取（1s..30min）保留在原处。

**等价性**：行为矩阵 13 例 + 内核单测 8 例 + 既有 executor/job 套件 104 例全绿；全量 383 文件 / 5,767 用例通过。

**T16 授权结果构造器** — 新增 `src/permissions/decisions.ts`（`allowReadonly` / `askDecision` / `denyDecision` / `passthroughDecision`，`allowDecision` 为内部实现）。`src/tools/**` 中手写的 `{ behavior, updatedInput, decisionReason }` 字面量从 **21 处降到 0**；`Tool.ts` 的 `readonlyAllow` 与默认 `checkPermissions` 也改为委托构造器。

调查中发现一个既有隐患并已记录：`readonlyAllow()` 返回 `updatedInput: {}`，而 `toolExecutor` 会拒绝"allow 但改写了输入"的决定。目前安全，仅因为权限引擎会用调用方输入重建 allow 决定；该形状由 `test/api/error-rules.test.ts` 显式钉住，故保留并在代码注释中说明。

**T17 移除冗余声明** — 删除 17 处与 `buildTool()` 默认值完全等价的声明（`isReadOnly: () => false` / `isConcurrencySafe: () => true` / `isDestructive: () => false` / `isEnabled: () => true`）。21 个工具均经 `buildTool` 构造，行为不变。

**T18 取消** — 计划中拟将 `Tool.ts` / `tools.ts` 移入 `src/tools/`，但 `AGENTS.md` 的文件命名裁决表已明确"**名字保留**，`buildTool` 被 20+ 文件引用，重命名成本高于不一致"。本方案尊重该既有决策，撤销 T18，避免为形式一致破坏已记录的约定。

**T19 视为达成** — 工具不再各自实现执行/授权样板：执行机制统一走 `execution/kernel`，授权结果统一走 `decisions` 构造器。无需再逐批迁移。

21 个工具的授权表已使用 `ToolExecutor.batchPermissionCheck` 和 `8df64d1` 对照。63 组规则场景的判定、原因类型和返回输入均一致。[验证记录](./refactor-2026-12-tasks.md)

**验证**：全量 383 文件 / 5,767 用例通过 / 20 跳过 / 1 套件显式跳过；`tsc --noEmit` 0 error；结构指标（循环 16、越层 1、未使用文件 0）与基线一致。

### 9.5 Phase 3（已完成，2026-12-05）

**T20 预算生命周期 characterization** — `test/query/job-budget-characterization.test.ts`，5 条不变式，**只走公共面**（`submitMessage` + `getBudgetLeases()` + `getUsageAccounting()`），因此抽取前后同一份测试无需改动即可复用：

| # | 不变式 | 断言方式 |
|---|---|---|
| I1 | 装得下的请求先预留、再按**实测**成本结算 | `spentUsd ≈ 2`（1000 输入 + 500 输出，1/2 USD per 1k），`reservedUsd ≈ 0` |
| I2 | 装不下的请求被拒且**不调用 provider** | 出现 `agent:budget_exceeded`，账本 `spent=0/reserved=0`，usage 记录为空 |
| I3 | 估算（provider 未报 usage）**不退款** | 预留记录 `settled=false`、`actualMicro=null`，`reservedUsd == reservedMicro` |
| I4 | 失败请求（账单未知）**不退款**，记为 `unknown` | 同上，且 `quality === 'unknown'` |
| I5 | 无限额或无价目表时根本没有账本 | `getBudgetLeases() === null` |

I3/I4 的断言刻意写成**结构性**（预留未被触碰且未结算），而不是硬编码金额——估算值含系统提示词长度，硬编码会在无关改动时误报。这一条尤其重要：把未知账单结算成 0 会让所有其他测试保持绿色，同时悄悄放出无预算的支出。

**T21 抽取 `JobBudgetGovernor`** — `src/query/JobBudgetGovernor.ts`（169 行）接管 `budgetLeases` / `leasePriceProfile` / `activeLeaseRequestId` 与 5 个方法（reserve / settle / record{Provider,Estimated,Unknown}Usage）。`QueryEngine` 只保留同名私有方法作为**薄委托**，调用点与调用顺序完全不变。

- 语义原样保留：micro-USD 整数运算、`reserve`/`settle` 幂等、未知计费不退款、`activeLeaseRequestId` 结算后清空。
- 收益：金额逻辑不再与 turn 状态机交织，可脱离完整 query 单独推理；`QueryEngine` 2,109 → 2,046 行、私有字段 69 → 67。
- 验证：characterization 5 例 + 预算相关 36 例 + 全量 384 文件 / 5,772 用例通过。

**2026-12-04 更新**　T22 已提取 `src/query/JobLifecycle.ts`。新增用例覆盖工具失败、提供方异常、预算拒绝、取消以及取消后再次提交。T23 的状态机拆分与 T24 的整体验收排在下一轮。交付范围、验证边界和按优先级排列的验收步骤见[重构任务清单](./refactor-2026-12-tasks.md)。

**T23/T24 实施记录**　`submitMessage` 保留阶段流转和终态兜底。规划回合、流式重试与用量记录、退出门禁、工具执行和完成报告移入各自模块。六份事件快照、终态账本和双作业 NDJSON 用例通过。全量测试、发布验证及覆盖率差额见[重构任务清单](./refactor-2026-12-tasks.md)。

### 9.6 Phase 4（进行中，2026-12-05）

`AppRoot.tsx` 缩至 242 行，会话、命令和输入已拆分。投影回放和真实 AppRoot 行为测试覆盖了流式刷新、权限焦点、会话恢复及终态展示。旧实现的工具失败显示差异已复现，真实使用灰度和人工冒烟仍待验收。测试数字和待验收项见[重构任务清单](./refactor-2026-12-tasks.md)。

通过真实终端复验定位并修复了作业收尾期间的重复提交。修复版在 tmux 和本机脚本提供方下通过了 12 项终端场景。场景明细见[重构任务清单](./refactor-2026-12-tasks.md)。

临时副本使用同一事件总线双跑新旧 Hook，12 个检查点中 11 个一致。工具 `isError` 事件在当前卡片和侧栏显示为失败，这项显示修正已记录。真实使用灰度仍待验收。[双跑记录](./refactor-2026-12-tasks.md)

开发 CLI 入口通过 `KC_UI_PROJECTION_COMPARE=1` 在临时源码副本接入新旧 Hook。一次本机伪终端脚本会话收到了 9 个事件，未报告非预期差异。真实模型灰度的启动和验收步骤见[任务清单](./refactor-2026-12-tasks.md)。

持续流式输出期间按固定间隔比较，在事件停止后再核对收尾状态。提前退出会报告未收尾事件并返回失败。脚本提供方的完整流和提前退出都通过了相应的伪终端验证。[复验记录](./refactor-2026-12-tasks.md)

终端复验覆盖恢复、续话和 `/clear`。清空时，界面一次替换历史和确认提示。双跑报告保留帧间差异的字段名，收尾时仍有差异或存在未收尾事件会失败。[复验记录](./refactor-2026-12-tasks.md)

### 9.7 Phase 5（已完成，2026-12-05）

就绪评估按五个领域拆分，六份黄金报告和两种离线 CLI 场景逐字节匹配。预算、基础设施、可观测性、沙箱和会话子包的生产调用方通过公共入口导入，ESLint 阻断包外静态深引用。体量、闸门和全量验证记录见[重构任务清单](./refactor-2026-12-tasks.md)。计费和指标口径见[服务计数归属](./service-counter-ownership.md)。

### 9.8 Phase 6（进行中，2026-12-05）

作业生命周期和退出验证通过提交入口获取会话身份、工作目录和宿主提供的用例。实际生产调用中的 `getState()` 降至 25 处，保留调用均带理由。子 Agent 事件负载集中到状态协议，状态层对编排层的最后一条依赖已移除。文件依赖环收紧到 5 个。结构检查在 PR 中对照目标分支的基线，阻断放宽阈值的修改。验证记录见[重构任务清单](./refactor-2026-12-tasks.md)。

版本读取移出 CLI 参数装配。工具清单、注册表单例和 Agent、SQL 的公共输入定义有独立的依赖入口，SQL 权限判断由工具入口和执行端共用。文件依赖环从 5 降到 0，越层依赖为 0，结构基线同步收紧。[验证记录](./refactor-2026-12-tasks.md)

T13 本地扫描达到未使用文件 0、值导出低于 10 的目标。Knip 标记的两个保留导出由离线实验目录写入脚本使用。扫描口径和例外见[重构任务清单](./refactor-2026-12-tasks.md)。

第 7 节体量上限进入常规架构测试。Node 22 的 PR 作业从覆盖率阶段取得 JSON 摘要，随后校验各模块基线。架构与覆盖率闸门均通过本地正反例验证，实际 PR 运行仍待验收。[本地验证记录](./refactor-2026-12-tasks.md)

模块覆盖率闸门还与 PR 目标分支的基线对照，拒绝降低或删除在用模块的阈值，并要求报告覆盖这些模块。模拟合并提交已验证保留阈值放行、降低阈值失败。[基线保护记录](./refactor-2026-12-tasks.md)

### 9.9 体量收尾与复验修复（2026-12-05）

完成执行器拆分、启动配置拆分和 QueryEngine 的验证、压缩与执行边界收尾。最大生产文件为 890 行，以 TypeScript AST 统计的最大函数 ≤250 行。`QueryEngine.ts` 为 863 行，包含 35 条静态导入和 32 个私有字段。依赖图已收紧至 **0 个文件环、0 条越层依赖**。

配置拆分通过 701 个输入和 245 条实际告警的前后对照。同机启动 p50 在最终交付版对比中为 946.0 ms → 945.2 ms，低于 20% 上限。

**2026-12-05 优先级修复**：
- **P0 沙箱回退缺陷**：修复 `SeccompSandbox.isAvailable()` 在无 `bwrap` 的 Linux 主机上误报可用导致 `wrapCommand()` 拼装 `bwrap --seccomp` 触发 `exit 127` 的问题；同步收紧 `src/services/sandbox/sandbox.test.ts` 的真实后端判定与回归用例，使无 `bwrap` 环境全量测试 406/406 文件（5,988 用例）全绿。
- **P1 依赖安全审计门禁**：通过非破坏性 `npm audit fix` 及 `vitest`/`@vitest/coverage-v8` 升级至 `^4.1.12` 清零全部 2 个 critical、6 个 high 和 18 个 moderate 漏洞；对唯一剩余的 `GHSA-mrhx-c7xc-m3w5`（`zod <4.6.6`，遵循 §3.3 不做 `zod@4` 大版本升级的非目标，且 `@modelcontextprotocol/sdk` 亦锁定 `zod@3`）新增带到期日（`2027-03-05`）的 `scripts/ci/check-audit.mjs`（`npm run check:audit`）与单元测试接入 CI，继续阻断一切未豁免 high/critical 漏洞。
- **P2 细节清理**：移除 `OpenAICompatibleClient.ts` 未使用的 `canonicalStringify` 导入；为 `QueryEngine.ts:275` 的 `getSessionContext: getState` 补齐 `@global-state` 理由注释。各次运行的范围和结果见[重构任务清单](./refactor-2026-12-tasks.md)。
