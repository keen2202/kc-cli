# 重构任务清单（refactor-2026-12）

> 配套文档：`docs/specs/refactor-2026-12-spec.md`
> 约定：每个任务是一个可独立合并的 PR 单元；标注 `[P]` 的任务可与同阶段其他任务并行。
> 完成定义：代码合并 + 对应闸门通过 + 该任务涉及的文档同步。

## 2026-12-04 交付与后续顺序

本次提交包含 Phase 0–2 的结构改动、作业生命周期提取，以及 UI、启动和会话持久化的第一批拆分。T13 的未使用导出清理仍有余项。早期全量测试数字保留在配套方案的历史记录中，本次验收单独记录。

| 领域 | 已落地 | 需要保持的行为 |
|---|---|---|
| 作业终态 | `JobLifecycle` 管理契约、验证重试、账本接线和结果发布。`JobRuntime` 计算终态。ACP 携带 `JobOutcome`，IM 持续消费事件到结束。 | 每个作业只发布一次终态。两个连续作业有不同的 `jobId`。已知用量按实结算，未知用量保留预留。 |
| 执行与编排 | 工具调用和验证命令共用执行内核。FileEdit 预览和落盘共用替换计算。子进程正常启动和超时兜底共用一次初始化。 | 审批展示完整可执行的编辑。子进程失败后父级能收到终态并释放并发许可。 |
| 启动和会话 | 扩展装配移入 `bootstrap/extensions.ts`。CLI 与 IM 共用基础引擎配置。Ink 和 REPL 共用快照服务，同一进程内按会话串行写入。 | 配置的 MCP 在后台连接，插件 MCP 保留等待顺序。旧快照仍可读取，恢复后首轮延续计数。 |
| 终端界面 | `TranscriptProjection` 处理事件和展示状态，`useStreamingEvents` 负责订阅与刷新。`usePermissionQueue` 管理等待中的授权请求。 | 增量内容按 33 毫秒合并刷新，终态即时展示。权限请求按 FIFO 处理，由现有焦点栈处理 ESC。 |
| 验证 | `npm run typecheck` 同时编译生产代码、公共类型夹具和共享测试辅助代码。覆盖率纳入执行内核及工具入口，空模块摘要会失败。 | 在同一修订比较覆盖范围，并分别记录通过、失败和环境跳过的检查。 |

按仓库 `refactor:metrics` 的口径，本批改动前后，超过 400 行的文件从 29 个降至 28 个，至少 100 行的函数从 27 个降至 25 个。文件依赖环仍为 16 个，基线中的越层边仍为 `state → orchestrator`。该脚本统计类型导入。

提交前已通过 `npm run typecheck`、`npm run refactor:check`、`npm run check:encoding`。定向 Vitest 验证共 33 个文件、195 项用例，覆盖 `test/ui/behavior`、作业终态和预算、ACP/IM、子进程后端、编辑预览、会话保存、启动流程及结构检查。完整覆盖率和发布包烟测留在下表的 P1 验收项。

可信作业专项 `npm run test:trusted-job` 共 37 个文件、371 项用例全部通过，其中包含多作业 NDJSON、退出码和账本恢复。首次在仓库内的临时目录运行时，CLI 双作业成功场景返回了退出码 1；改用系统临时目录并为该次测试关闭 Git 文件监视器后，重新执行了整个专项。两组套件存在重叠，用例数分别报告。

### 下一轮的实施与验收

| 优先级 | 工作 | 步骤和验收 |
|---|---|---|
| P1 | 完成本修订的全量、发布与覆盖率验收 | 在干净工作区执行 `npm test`，构建后执行 `npm run test:artifact` 和 `npm run test:package`。生成 JSON 覆盖率摘要，用同一源码分别统计旧范围和新范围，区分口径变化与真实回退。核对模块覆盖率、跳过原因和新范围后再更新基线。 |
| P1 · T23/T24 | 缩小 `submitMessage` 的状态机主体 | 先移出单个阶段，保留恢复、取消、重试和收尾的事件顺序。每次运行事件快照、账本终态和 `cli-json-stdin` 测试，检查单作业的唯一终态和多作业退出码。 |
| P2 · T25–T28 | 完成 UI 投影和根组件拆分 | 先用同一事件序列回放消息、工具卡、侧栏和终态，再迁出命令路由及会话交互。用真实 AppRoot 检查 ESC、并发权限、会话恢复和长对话刷新次数。沿用现有投影和焦点栈。 |
| P2 · T30 | 分拆就绪检查 | 按 `ReadinessArea` 逐项迁移，比较前后报告中的阻塞原因、顺序和 CLI JSON 字段，用离线探针验证默认启动及显式就绪检查。 |
| P3 · T13/T31–T35 | 收尾服务边界、导出和文档 | 先列出计数器和共享类型的所有者，再按调用方分批迁移。每批核对类型夹具、分层测试和包内导出；维护 `AGENTS.md` 的模块地图。CI 已接入结构检查，下一步核验相应合并门禁并收紧已消除的债务。 |

---

## Phase 0 — 基线冻结与护栏（无生产代码改动）

- [x] **T01 记录重构基线** `[P]`
  - 范围：`docs/specs/refactor-baseline.json`
  - 动作：记录 typecheck、vitest 全量（380 文件 / 5,760 用例 / 237s）、knip、依赖图指标、覆盖率
  - 验收：JSON 提交；字段含 `cycles / fanInTop / largeFiles / longFunctions / cloneRatio / knip`

- [x] **T02 登记已知环境性失败**
  - 范围：`.github/workflows/ci.yml`、`docs/specs/refactor-2026-12-spec.md §8.2`
  - 动作：把 `test/release/native-esm.test.ts` 标注为 `environment-blocked`（safe-delete shim 拦截 `fs.rmSync(dist)`，1151 > 阈值 50）
  - 验收：CI 报告能区分"环境阻塞"与"代码回归"

- [x] **T03 架构规则测试（快照模式）**
  - 范围：`test/architecture/layering.test.ts`
  - 动作：断言 `services|api|state` 不得依赖 `query|orchestrator|ui`；初始以现有 35 条循环与越层边为快照，report-only
  - 验收：新增违规即失败；减少违规不自动放宽（需显式更新基线）

- [x] **T04 重构度量脚本**
  - 范围：`scripts/refactor-metrics.mjs`、`package.json`（`refactor:metrics`）
  - 动作：输出循环数、扇入/扇出 Top-N、`>400` 行文件、`>=100` 行函数、克隆率
  - 验收：与 `refactor-baseline.json` 数值一致；支持 `--json` 与 `--update-baseline`

- [x] **T05 事件序列快照**
  - 范围：`test/fixtures/event-sequences/*.json`、`scripts/record-events.mjs`
  - 动作：mock provider 跑固定脚本场景，落盘 `AgentEvent` 序列
  - 验收：同场景两次运行逐字节一致；覆盖正常结束 / 工具失败 / 预算拒绝 / 取消 四种路径

---

## Phase 1 — 共享内核与公共面收敛（F1 + F8）

- [x] **T06 建立 `src/core/`**
  - 范围：新增 `src/core/{conversation,job,events}.ts`
  - 动作：迁出 `Message/ChatMessage/ToolCall/ToolResult`、`JobContract/JobOutcome/JobStopReason`、`StreamEvent`
  - 验收：`core` 不依赖任何 `src/` 上层模块；typecheck 通过

- [x] **T07 `query/protocol.ts` 降级为 re-export 垫片**
  - 范围：`src/query/protocol.ts`
  - 动作：保留导出名，改为从 `core/*` 转出；移除 `:181` 的内联 `import('../api/index.js')`
  - 验收：46 个 importer 零改动编译通过；`api ↔ query` 双向环消失

- [x] **T08 分批迁移 importer**（5 个子 PR）`[P]`
  - 范围：`api` → `services` → `state` → `ui` → 其余
  - 动作：仅替换 import 路径，不改逻辑
  - 验收：每批 typecheck + 全量测试通过；架构测试违规数单调下降

- [x] **T09 删除垫片与重复定义**
  - 范围：`src/query/protocol.ts`、`src/core/*`
  - 动作：移除 re-export 垫片；删除 `query` 内与 `core` 重复的类型定义
  - 验收：循环 ≤10；`services → query` 边为 0

- [x] **T10 修复悬空 type import**
  - 范围：28 处测试文件（`test/**` 中 `../../src/types/*`）
  - 动作：改指 `src/core/*`
  - 验收：knip `Unresolved imports` 归零；类型契约重新被校验

- [x] **T11 删除死代码**
  - 范围：`src/lsp/index.ts`、`src/services/compaction/index.ts`、`src/ui/bridge-protocol.ts`、`src/ui/hooks/useKeybindings.ts`、`src/ui/hooks/useVirtualScroll.ts`、`src/services/compaction/full.ts`
  - 动作：删除；同步移除引用它的测试或改用 `functional.ts`
  - 验收：knip `Unused files` 归零；"两套全量压缩"只剩生产使用的一套

- [x] **T12 `api/index.ts` 收敛**
  - 范围：`src/api/index.ts`
  - 动作：只保留 `createAPIClient`；其余符号改直接导入；移出 `services/cachePrefix` 的 re-export
  - 验收：`api → services` 边归零；knip 未使用导出下降

- [x] **T13 清理未使用导出（部分：100 → 63）**
  - 范围：`src/**`（分批）
  - 动作：删除；确属公共 API 的保留并显式豁免
  - 验收：未使用导出 ≤20；无新增 knip 条目

---

## Phase 2 — 执行内核统一与工具样板（F3）

- [x] **T14 行为矩阵测试（先于实现）**
  - 范围：`test/executors/execution-behavior-matrix.test.ts`
  - 动作：记录工具路径与验证命令路径在 timeout / kill / partial output / sandbox 缺失下的实际差异
  - 验收：每条差异标注"有意为之"或"历史偶然"，作为 T15 的输入

- [x] **T15 抽取 `src/execution/kernel.ts`**
  - 范围：新增内核；改造 `operationExecutor.ts`、`controlledCommand.ts`
  - 动作：统一 timeout / abort / sandbox 包装 / 结构化 outcome；策略层保留在各自模块
  - 验收：两条路径共用内核且无重复超时逻辑；`test/executors/*` 全绿

- [x] **T16 授权结果构造器**
  - 范围：`src/permissions/protocol.ts`（或 `src/tools/permission-helpers.ts`）、11 处调用点
  - 动作：`allowReadonly()` / `ask(reason)` / `deny(reason)`
  - 验收：手写 `{behavior, updatedInput, decisionReason}` 归零

- [x] **T17 移除冗余工具声明**
  - 范围：21 个工具目录
  - 动作：语义等于默认值时删除 `checkPermissions` / `isReadOnly`
  - 验收：权限三态快照零差异

- [x] **T18 取消（AGENTS.md 已裁决保留 `Tool.ts` 名称）**
  - 范围：`src/Tool.ts` → `src/tools/buildTool.ts`；`src/tools.ts` → `src/tools/registry-impl.ts`
  - 动作：移动 + 更新 24 处 import
  - 验收：`src/` 根目录只剩 `main.ts`、`constants.ts`

- [x] **T19 工具分批迁移**（5 个子 PR）`[P]`
  - 范围：每批 3–5 个工具
  - 动作：迁移到内核 + 构造器
  - 验收：每批表驱动测试（21 工具 × allow/ask/deny）零差异

---

## Phase 3 — QueryEngine 拆解（F2）

- [x] **T20 Characterization 测试先行**
  - 范围：`test/query/job-budget-characterization.test.ts`、`test/query/event-sequence-contract.test.ts`、`test/query/job-finalization.test.ts`
  - 动作：把当前行为写成规格（reserve/settle 幂等、未知计费不退款、终态只发一次）
  - 验收：测试对**未重构**代码全绿（即描述现状）

- [x] **T21 抽 `JobBudgetGovernor`**
  - 范围：`src/query/QueryEngine.ts:606-704` + 6 个字段 → 新模块
  - 动作：纯迁移，语义不变（micro-USD 整数、幂等、未知不退款）
  - 验收：`test/services/job-budget-leases`、`budget-ledger-file`、`job-budget-reservation` 全绿

- [x] **T22 抽 `JobLifecycle`**
  - 范围：`src/query/JobLifecycle.ts`、`src/query/QueryEngine.ts`；账本持久化时机与终态事件分别由回归测试覆盖
  - 动作：迁出并保留幂等终态标志
  - 验收：`test/query/job-*`、`test/integration/job-*` 全绿；事件快照零差异

- [ ] **T23 `submitMessage` 瘦身**
  - 范围：`src/query/QueryEngine.ts:1051-1395`
  - 动作：phase body 移入 `QueryEngineStreaming` / `QueryEngineExecution` / `QueryEngineTurnControl`
  - 验收：`submitMessage` ≤120 行；事件快照零差异

- [ ] **T24 阶段等价性验证**
  - 范围：Phase 0 快照
  - 动作：逐事件 diff + `cli-json-stdin` 端到端
  - 验收：零差异；每 job 恰好一条终态；聚合退出码正确

---

## Phase 4 — UI 拆分与事件投影（F4）

- [ ] **T25 UI 投影专项验收**（投影已提取）
  - 范围：`src/ui/transcript/projection.ts` 与事件回放用例
  - 动作：按现有事件协议回放被 UI 消费的分支，区分定时合并与即时呈现
  - 验收：比较对话内容、工具状态、思考链、侧栏和终态；未消费事件保持已有视图，投影单测覆盖率目标 ≥80%

- [x] **T26 `useStreamingEvents` 收敛为订阅和刷新适配层**
  - 范围：`src/ui/hooks/useStreamingEvents.ts`、`src/ui/transcript/projection.ts`
  - 动作：订阅事件总线，交由投影处理状态，按事件安排刷新
  - 验收：适配层 ≤120 行；真实 AppRoot 验证流式刷新、历史消息稳定性和终态展示

- [ ] **T27 双跑对比 + 灰度**
  - 范围：`AppRoot.tsx`
  - 动作：新旧投影同时计算并断言等价，环境变量控制，默认关闭
  - 验收：连续一轮真实使用无不等价；随后删除旧路径

- [ ] **T28 拆分 `AppOpenCode`**
  - 范围：`AppRoot.tsx:241-1392`（1,135 行）
  - 动作：抽 `useSessionController` / `usePermissionFlow` / `useCommandRouter` + 展示组件
  - 验收：`AppRoot.tsx` ≤300 行；最大组件 ≤250 行；12 项冒烟全过

---

## Phase 5 — bootstrap 与服务层边界（F5 + F6）

- [x] **T29 `Bootstrap.compose` 步骤化**
  - 范围：`src/bootstrap/Bootstrap.ts:267`（479 行）
  - 动作：拆为有序 step 函数 + 失败分支聚合器
  - 验收：最大函数 ≤150 行；bootstrap 测试全绿

- [ ] **T30 就绪检查按领域拆分**
  - 范围：`src/bootstrap/job-readiness.ts:245`（433 行）
  - 动作：按 `ReadinessArea` 拆 5 个评估器
  - 验收：golden report 逐字段零差异

- [ ] **T31 `services/` 分子包**
  - 范围：`services/{budget,sandbox,session,infra,observability}/`
  - 动作：移动 + 子包 `index.ts` + ESLint `no-restricted-imports`
  - 验收：跨子包深引用被 lint 阻断；typecheck + 全量测试通过

- [ ] **T32 计数归属文档**
  - 范围：`docs/specs/` 或 `src/services/observability/README.md`
  - 动作：明确 6 个计费/指标模块各自拥有哪个计数器
  - 验收：新增指标时有唯一归属

---

## Phase 6 — 状态显式化与文档同步（F7 + F9）

- [ ] **T33 `getState()` 分批显式化**
  - 范围：55 处调用点
  - 动作：优先迁移已在 `ToolUseContext` 中的字段；其余标注 `@global-state`
  - 验收：调用点 ≤25 且均有理由注释；`multi-agent` / `workspace-lease` 测试全绿

- [ ] **T34 `AGENTS.md` 同步**
  - 范围：`AGENTS.md`
  - 动作：补 `src/im/`、`src/core/`、`src/execution/`；修正依赖方向描述
  - 验收：一级目录与文档一一对应

- [ ] **T35 规则转阻断 + 度量入 CI**
  - 范围：`test/architecture/*`、`scripts/refactor-metrics.mjs`、`.github/workflows/ci.yml`
  - 动作：report-only → error；度量 ratchet 接入
  - 验收：新增违规阻断合并；指标只能单向收紧

---

## 完成标志

- [ ] 循环 ≤5，`services/api/state → query` 为 0
- [ ] `QueryEngine.ts` ≤900 行、字段 ≤40；`AppRoot.tsx` ≤300 行
- [ ] 未使用文件 0、未使用导出 ≤10
- [ ] 5,760 用例全绿；事件快照零差异；覆盖率不低于基线；启动性能回归 ≤20%
- [ ] 架构规则与度量 ratchet 在 CI 阻断
