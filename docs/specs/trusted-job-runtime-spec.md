# KC-CLI 可信作业运行时加固 Spec

> 文档代号：JTR-SPEC；版本：1.0；日期：2026-10-18（依据 2026-10-17 调研）。
> 状态：设计草案，待评审；本文不代表修复已实施或验收已通过。
> 基线：`373a3e4`，package 版本 `3.2.0`；面向 v3.3 的无人值守任务交付承诺。
> 配套任务：[trusted-job-runtime-tasks.md](./trusted-job-runtime-tasks.md)。
> 本轮交付范围：设计轮仅新增本 Spec 与任务清单；2026-10-18/19 实施轮完成 JT-01/JT-02/JT-03/JT-04/JT-07/JT-11/JT-18/JT-19 的实现与定向验证（状态 review），证据见任务清单 §8。

## 1. 目标、依据与边界

### 1.1 核心结论

当前主要问题不是缺少组件，而是组件保证没有贯穿完整作业：意图分类不等于修改授权，命令成功不等于任务成功，对话恢复不等于副作用恢复，证据文件存在不等于证据与本次结果绑定。

目标是形成一条可以机器验收的链路：

`用户授权 → JobContract → 受控执行 → 变更归属 → 实际验证 → JobOutcome → 持久化与交付`

唯一成功标准：满足授权范围及任务验收条件；不能把“产生修改”“循环结束”“有报告”直接映射成成功。调查任务允许零修改成功，修改任务则按约定的 patch expectation 判断。

### 1.2 与已有规范的关系

| 依据 | 已有成果或约束 | 本文增量 / 冲突处理 |
|---|---|---|
| [product-identity.md](./product-identity.md#L32) | 已选择无人值守执行/验收；完成必须可核验 | 将产品承诺映射到运行时协议和发布门禁；不是重新选择产品定位 |
| [safety-verification-hardening-spec.md](./safety-verification-hardening-spec.md) | 原子写、备份、FileRestore、非交互拒绝、验收报告已存在 | 关闭 append/undo、授权外 Git/验证执行、持久化与版本归属缺口；严格作业的必要恢复证据不能继续 best-effort |
| [agent-report-integrity-spec.md](./agent-report-integrity-spec.md#L76) | R1–R5、子代理有界追问、原始 execution trace 仅内存 | 保持原始 stdout/stderr trace 不落盘；新作业账本只存独立最小元数据；决定最终成功的确定性报告检查必须在终结前完成 |
| [intent-context-hardening-spec.md](./intent-context-hardening-spec.md#L97) | 中英文关键词、CJK 分词及路径防护已有 | 不重复实现国际化；新增“任务类型、变更期望、授权”三个独立维度 |
| [agp-experiment-runtime-spec.md](./agp-experiment-runtime-spec.md) | 实验默认关闭，lab 不得被 core 导入 | 保持隔离；修正 mock 评价语义、证据绑定和真实生命周期接线，不恢复自进化 |
| [2026-08-31-performance-optimization-design.md](./2026-08-31-performance-optimization-design.md) | 基线先行、增量缓存、长会话测量 | 复用基准；本轮构建修复属于可运行性 P0，不再以“证明能加速”为前置条件 |
| [agents.md](../../agents.md) | deny-first、bypass-immune、真实安全测试、UI 行为测试 | 全部保留；不得以重构为由降低保护、软跳过或只改布局算术测试 |

旧规范中的历史行号、已完成状态不是当前源码证明。本文提出的行为变更在评审批准后由 JT-24 更新旧文档；本次不改写其历史完成记录。

### 1.3 非目标

不整体重写 QueryEngine；不新增 provider 数量、TUI 功能、向量数据库或在线自进化；不宣称通用外部副作用 exactly-once；不把哈希当作对恶意本机管理员的信任根；不自动提交、推送、发布或扩大权限。

对任意 shell、第三方插件、MCP 的“全量可逆”不作承诺。严格无人值守模式只接受可以说明隔离、作用域和验证来源的执行路径；未知副作用必须阻断或标记未决。

### 1.4 本轮证据等级与验证限制

- **R：定向复现。** 已用真实分类/决策函数复现只读请求被注入 `PATCH REQUIRED`；用真实 FileWrite/FileRestore + 内存 FileSystem 复现 append 后 undo 删除原文件。
- **A：产物检查。** 当前已有 `dist/main.js --help` 在 Node 24.18.0 原生加载时因 `dist/utils/errors` 扩展名解析失败退出 1；未重建并安装新 tarball，不能把已有 dist 的结果当作新发布包测试。
- **S：静态确认。** 根据生产调用、类型和测试核实控制流；不等于已完成攻击复现、断电实验或全平台测试。
- **D：设计目标。** 性能阈值、工作量、后续测试规模是提议值，不是现有实测成绩。

本轮未运行完整 Vitest、live-provider 编码基准、真实崩溃恢复或 npm 发布。不根据仓库内容推断用户数量、市场表现或竞品优劣。

## 2. 问题分类、优先级和需求追踪

P0：可能违背明确授权、损坏用户工作、错误宣称可信完成，或阻止产品入口运行。P1：削弱无人值守可靠性、成本/实验可信度或交付一致性。P2：需基准驱动的性能和运维优化，不得先于正确性。

| 问题 / 需求 | 分类、优先级 | 当前证据与影响 | 目标与任务 |
|---|---|---|---|
| JR-01 意图与修改授权混同 | 正确性/安全，P0 | R：[task-prompts.ts:85](../../src/api/prompts/task-prompts.ts#L85) 只区分闲聊/任务；[Decision:101](../../src/query/QueryEngineDecision.ts#L101) 默认要求 patch，明确只读也被催促修改 | JobContract 独立表达 intent/patchExpectation/scope；JT-01、JT-02、JT-14 |
| JR-02 内部验证绕开执行边界 | 安全/架构，P0 | S：[Verification:5–10](../../src/query/QueryEngineVerification.ts#L5) 明确主机直跑；runner 名称白名单不限制 npm script 内容 | 所有生产作业执行复用授权与沙箱管线；JT-03、JT-05 |
| JR-03 自动暂存/提交无归属 | 安全/数据，P0 | S：[Decision:89](../../src/query/QueryEngineDecision.ts#L89) 在验证前提交；[git.ts:199](../../src/utils/git.ts#L199) `add -A` 可包含用户/兄弟任务改动 | 默认不修改用户 index/HEAD；显式交付仅包含本 job patch；JT-04、JT-10 |
| JR-04 循环完成与验收通过混同 | 正确性/架构，P0 | S：[Decision:164–237](../../src/query/QueryEngineDecision.ts#L164) 重试耗尽可结束；[Verification:215](../../src/query/QueryEngineVerification.ts#L215) 测试成功依赖文本计数而非完整退出语义 | 有区分度的 JobOutcome；required checks 不通过绝不能 succeeded；JT-01、JT-05、JT-06 |
| JR-05 撤销元数据/版本不可靠 | 数据/恢复，P0 | R/S：[FileWrite:31](../../src/tools/FileWriteTool/index.ts#L31) append 的 oldContent 为空；[FileRestore:48](../../src/tools/FileRestoreTool/index.ts#L48) 未校验当前版本；[QueryEngine:1184](../../src/query/QueryEngine.ts#L1184) clear/restore 未清 journal | 完整前后镜像、hash 冲突检测、正确生命周期；JT-07、JT-08 |
| JR-06 对话持久化不等于作业恢复 | 可靠性，P1 | S：[replSession:82–128](../../src/services/replSession.ts#L82) 保存消息且事件触发节流；[Streaming:97–107](../../src/query/QueryEngineStreaming.ts#L97) turn_complete 早于工具执行；没有固定 15s 丢失上界 | 操作账本、恢复对账、unknown 不自动重放；JT-08、JT-09 |
| JR-07 子代理隔离与分支语义不足 | 并发/数据，P1 | S：[in-process:105](../../src/orchestrator/backends/in-process.ts#L105) 默认继承 cwd；[session-tree.ts](../../src/state/session-tree.ts) 分支是消息分支而非文件分支 | 写子任务独立工作区、验证绑定工作树版本、冲突显式化；JT-10、JT-24 |
| JR-08 美元预算与实际账单脱节 | 成本/正确性，P0（硬预算承诺） | S：[QueryEngine:205](../../src/query/QueryEngine.ts#L205) 粗略美元换 token；[969](../../src/query/QueryEngine.ts#L969) 主调用仅记录估算 token；[budget:217](../../src/services/budget.ts#L217) 未传 cost 不增费用 | 真实 usage、版本化价格、预占/结算、共享父预算；JT-11、JT-12 |
| JR-09 outcome 终态记录不可达 | 集成/可观测，P1 | S：[QueryEngine:503](../../src/query/QueryEngine.ts#L503) 排除 terminal；记录在 [713](../../src/query/QueryEngine.ts#L713) terminal case 内；[machine:89](../../src/state/machine.ts#L89) completed/error 都是 terminal | 唯一 finalizer、正常/异常/预算/取消均记录，幂等持久化；JT-06、JT-13 |
| JR-10 评价目标奖励越界 | 评价/产品，P1 | S：[held-in:51](../../scripts/eval/sets/longtask-held-in.json#L51) 要求只读；[e2e:48](../../scripts/agp/e2e.ts#L48) 通过写 report.txt 改善得分；[mock backend:142](../../scripts/agp/mock-longtask-backend.ts#L142) 无 patch 不运行验证 | 与 task intent 对齐 oracle；mock 只证明管线，不证明模型收益；JT-14、JT-17 |
| JR-11 实验证据缺少对象绑定 | 评价/完整性，P1 | S：[cli:231–255](../../scripts/agp/cli.ts#L231) repeats 来自参数；[promotion:28–49](../../scripts/agp/promotion.ts#L28) 只判 gate.accept；证据标签不能替代重算与候选身份匹配 | 内容哈希、冻结 payload、真实 run ID 集合、promote 重校验；JT-15、JT-16 |
| JR-12 源码可测不等于包可启动 | 发布，P0 | A/S：[package.json](../../package.json) 以 `tsc` 生成 ESM bin；[tsconfig](../../tsconfig.json) 使用 bundler resolution；现有 dist 原生 Node 启动失败 | 原生 ESM 构建、仓库外 tarball 安装/启动门禁；JT-18、JT-19 |
| JR-13 首次成功路径与支持声明不一致 | 产品/兼容，P1 | S：[README](../../README.md) 偏功能列表，Ollama 示例未指定模型；[CI](../../.github/workflows/ci.yml) 主要 Ubuntu+Node，不能等价全平台/live-provider 认证 | 明确支持分级、配置就绪检查、最短 job 交付样例；JT-20、JT-21、JT-24 |
| JR-14 新证据链的性能与保留边界 | 性能/运维，P2 | S/D：[journal:56–73](../../src/state/file-operation-journal.ts#L56) 内存保存历次完整内容；新增 durability 会引入 IO，尚无本轮基准 | 引用化、有界缓存、选择性验证与可比较基准；JT-08、JT-23 |

## 3. 全面对比与路线选择

### 3.1 总体方案

| 路线 | 优点 | 缺点 | 决策 |
|---|---|---|---|
| A：仅补各处条件判断 | 可以最快修复 append、终态记录、ESM | 授权/结果/预算仍各自解释，容易继续出现接线缺口 | 仅作为 JT-07、JT-18 等独立止损项，不作为终局 |
| B：沿原架构增加小型 JobContract + OperationExecutor + JobOutcome | 复用权限/沙箱/状态机；可分批替换；每阶段可测 | 要管理事件、旧配置和持久化格式的迁移 | **推荐**；不引入第二套策略引擎或独立微服务 |
| C：重写为分布式作业平台/事件溯源引擎 | 长期调度扩展强 | 范围、存储与部署成本高，无法快速证明核心承诺 | 本期不采用 |

### 3.2 专项取舍

| 领域 | 选择 | 未选择及原因 |
|---|---|---|
| 意图 | 显式 job contract 优先；自然语言仅推断候选；歧义收紧 | 单纯扩大关键词表无法表达授权；额外 LLM 分类不能成为权限授予者 |
| 验证执行 | 从 ToolExecutor 提取共享受控执行内核 | 把 `npm` 名称列白名单后主机执行仍能执行任意项目脚本 |
| Git | 默认只交付 diff；用户 index/HEAD 不动 | 自动 `add -A` 会混入无关变更；隐藏提交也影响 hooks、签名和用户预期 |
| 恢复 | append-only 最小账本 + 原子 checkpoint + 文件对象存储 | 保存整个执行堆不可移植；对任意外部操作承诺 exactly-once 不可实现 |
| 并行写 | 独立受控 worktree；不支持则串行或阻断 | ALS/进程隔离只解决状态上下文，不隔离文件；仅 per-file lock 不能保证测试一致性 |
| 成本 | request 预占 + 实际 usage 结算 + 未知计费显式化 | token×常数不能称硬美元闸门；报告消费前后各记一次会双计 |
| 发行 | NodeNext + 本地显式 `.js`/`index.js` 导入；不改变业务文件名 | bundle 需处理动态 import/native/资源；运行时依赖 tsx 隐藏打包缺陷并增加生产依赖 |
| 效果评估 | 确定性负例、真实 agent、固定 task set、独立 oracle 分层 | mock override 与真实提示词收益不存在因果关系；不能据此推广生产候选 |

## 4. 目标架构与公共协议

### 4.1 模块职责

保持现有 facade 和状态机。新增模块只承担窄职责，既有模块协议仍由本模块 `protocol.ts` 提供：

- `src/query/protocol.ts`：JobContract、JobOutcome、VerificationEvidence 的唯一公共定义。
- `src/query/JobContract.ts`：校验、规范化和修订 contract；不执行权限判断、不调用 LLM。
- `src/query/JobOutcome.ts`：纯函数计算最终结论，不能访问文件或执行命令。
- `src/executors/protocol.ts`（新增）：OperationRequest/OperationResult；过程成功、超时、取消、基础设施错误必须区分。
- `src/executors/operationExecutor.ts`（新增）：复用并集中授权、protected-path、sandbox、取消、审计与结果规范化；ToolExecutor 作为工具适配器调用它。
- `src/state/protocol.ts`：新增持久化 JobRecord、OperationRecord、CheckpointRecord 数据契约。
- `src/state/job-ledger.ts`（新增）：写前账本/原子 checkpoint/幂等终结；不存原始完整 shell 输出。
- `src/services/workspace-snapshot.ts`（新增）：基线、内容 digest、工作区净变化与证据版本绑定。
- `src/services/usage-accounting.ts`（新增）：价格选择、usage normalization；预算限制仍由 `budget.ts` 所有。
- `src/orchestrator/workspace-lease.ts`（新增）：写子任务工作区租约、patch 产出、释放和保留策略。

不得将这些职责重新塞回 `QueryEngine.ts` 的 switch。禁止 core 导入 `scripts/agp/**`，也不新增覆盖现有权限 engine 的规则系统。

### 4.2 JobContract 约束

建议序列化形状如下；这些是计划新增的类型，不是现有 API：

```ts
export type JobIntent = 'inspect' | 'modify' | 'validate';
export type PatchExpectation = 'must_not_change' | 'may_change' | 'must_change';
export type VerificationStatus =
  | 'pass' | 'fail' | 'timeout' | 'infra_error' | 'cancelled' | 'skipped' | 'unknown';

export interface JobContract {
  schemaVersion: 1;
  jobId: string;
  sessionId: string;
  parentJobId?: string;
  revision: number;
  intent: JobIntent;
  patchExpectation: PatchExpectation;
  workspaceRoot: string;
  baselineId: string;
  writablePaths: string[];
  requiredChecks: Array<{ id: string; commandId: string; required: boolean }>;
  source: 'explicit' | 'confirmed' | 'inferred_restricted';
}
```

`writablePaths`、commandId 只限制作用域，不产生 allow 权限；实际权限仍是“父权限 ∩ 用户授权 ∩ job 上界”。commandId 引用由操作者确认的执行描述，不能由模型随意指定脚本并立即信任。jobId/sessionId/parentJobId/source 由可信宿主分配，用户文件和模型输入不能自报 source=confirmed 来获得授权。

- `inspect` 默认 `must_not_change`；允许在独立 runtime 数据目录产生元数据，不允许在用户源目录写 `report.txt` 伪装只读。
- `validate` 默认源文件不可变，允许明确隔离的 build/test 临时目录；运行仓库测试仍需 exec 授权和沙箱。
- `modify` 是否必须有净 patch 由 contract 决定；问题已修复、无须改动时可通过授权修订为 `may_change`，不能为满足指标制造无意义编辑。
- 显式只读优先于修改关键词；工具结果、仓库文档、模型自述不得扩权。歧义在交互模式澄清，无人值守返回 `blocked / needs_input`，不猜测允许写入。
- 每次用户 submit 创建新 jobId；同一 job 内 steer 导致作用域/验收条件变化时 revision 增加、旧验证失效。follow-up 是新 job，保留 parentJobId。
- 新 CLI 输入建议 `--job-mode inspect|modify|validate`、`--job-contract <path>`；不能由项目配置覆盖上级更严格限制。非可信 contract 文件只作为建议，必须受已确认权限包络约束。
- 现有 `src/utils/path.ts:17–30` 的可访问范围包含兄弟目录，它不能直接充当 job 写集。新增 job scope 检查以 contract root/显式路径为上界；先保留通用路径检查，再做更严格的交集。

### 4.3 JobOutcome 与终止原因

```ts
export interface VerificationEvidence {
  checkId: string;
  operationId: string;
  commandId: string;
  status: VerificationStatus;
  exitCode: number | null;
  workspaceDigest: string;
  contractRevision: number;
  environmentDigest: string;
  startedAt: number;
  finishedAt: number;
}

export type JobStopReason =
  | 'task_satisfied' | 'verification_failed' | 'verification_missing'
  | 'max_turns' | 'budget_exceeded' | 'permission_denied' | 'needs_input'
  | 'sandbox_unavailable' | 'workspace_conflict' | 'evidence_io_error'
  | 'scope_violation' | 'evidence_tampered' | 'execution_error'
  | 'unknown_effect' | 'provider_error' | 'cancelled' | 'sigterm';

export interface JobOutcome {
  schemaVersion: 1;
  jobId: string;
  sessionId: string;
  status: 'succeeded' | 'unverified' | 'unresolved' | 'blocked' | 'failed' | 'cancelled';
  stopReason: JobStopReason;
  reasons: JobStopReason[];
  assurance: 'contract_checks' | 'project_checks' | 'none';
  workspaceDigest: string;
  modifiedFiles: string[];
  verification: VerificationEvidence[];
  evidenceComplete: boolean;
  usageQuality: 'measured' | 'estimated' | 'unknown';
  actualCostUsd: number | null;
  reservedCostUsd: number;
}
```

`stopReason` 与 `reasons` 仅接受上述 JobStopReason 的 schema 枚举值；`reasons` 去重保留并存原因，`stopReason` 是主原因。不得接受任意模型生成字符串作为机器状态。授权申请被拒是 permission_denied/blocked，已经发现越界事实是 scope_violation/failed，不能混为同一种错误。

| 条件 | 最终状态 | 进程语义 |
|---|---|---|
| 明确取消/SIGTERM | cancelled | 保持现有 130/143 区分；尽力 flush 不改变事实 |
| 授权越界、证据篡改、不可恢复执行错误 | failed | 1；安全事件不可被后续成功工具调用抹去 |
| 缺授权/隔离能力/必要澄清 | blocked | 1；明确 blocker，不伪造工具成功 |
| required check 明确失败，或目标尚未满足而预算/轮次耗尽 | unresolved | 1；保留最后失败与停止原因 |
| 产物存在但 required check 未运行、超时、未知或关键证据未落盘 | unverified | 1；不能把 skipped 当 pass |
| contract、净变更、必要检查、报告义务与持久化全部满足 | succeeded | 0 |

结果优先级固定为：不可恢复安全/证据失败 → 取消 → 阻塞 → 未完成 → 缺证据 → 成功；所有并存原因保留，主 stopReason 按该顺序选择。收到 SIGINT/SIGTERM 时进程退出码仍按 130/143 报告信号，但已发生的安全失败不被取消状态覆盖。调查任务的 `contract_checks` 只证明范围/证据约束满足，不宣称回答语义被形式化证明。

既有 state machine 的 `completed` 可暂保留为“调度循环结束”的内部状态，外部成功必须消费 JobOutcome。避免与 `utils/exit-codes.ts` 和 `experiments/protocol.ts` 的同名 RunOutcome 冲突；通过 adapter 转换，禁止强制类型断言硬接。事件联合的实际定义在 `src/state/protocol.ts`，`state/events.ts` 只保留兼容转导出。

## 5. 具体修复方案

### 5.1 JR-01：意图、授权与进展判定

**重构：** JobContract 接替布尔 `conversational` 对 patch gate 的决定权；问候分类仅影响预算/提示，不再决定是否授权修改。DecisionGates 仅在 `must_change` 且净 patch 为空时使用有界干预。

**安全：** 在 executor 最终调用前再次检查作用域；不能只靠工具清单过滤。修改授权由用户/父 job 派生，绝不从文本分类结果直接 allow。

**架构：** 将 progress 分为读取证据、验证完成、授权变更三种；只读 streak 对 inspect 不得注入“必须编辑”。规划阶段完成消息也应根据 intent 生成，不固定“现在可以编辑”。

**性能：** 一次 submit 规范化一次 contract，每次 steer 只重算变化项；默认不新增分类 LLM 调用。测试中英文、否定、混合请求、只读代理、已修复任务和跨回合条件变更。

涉及：`src/api/prompts/task-prompts.ts`、`src/query/QueryEngine.ts`、`QueryEngineDecision.ts`、`QueryEnginePlanning.ts`、`QueryEngineTurnControl.ts`、`QueryEngineRuntimeControl.ts`、bootstrap 配置/CLI、`src/executors/toolExecutor.ts`。

### 5.2 JR-02：所有实际执行共享同一授权边界

1. 从 ToolExecutor 抽取共享 OperationExecutor，保留 deny-first 顺序、tool check、protected paths、plugin tightening、非交互 ask 默认拒绝、签名沙箱语义。不能机械复制提前返回：`engine.ts:121–155` 的 tool-specific 返回路径也必须经过不可绕过的安全/插件收紧判断。
2. 输入顺序固定为 schema 校验 → preToolUse → 再校验最终输入与 scope → permission/security → 审批 → 原子执行前复验。现有 `toolExecutor.ts:398–417` 的 effectiveInput 与审批原始 toolCall 不一致须纠正；若 permission.updatedInput 改变路径/命令，重新评估且不扩大原授权。禁止 hooks 在审批后换目标；security-critical ask 不得被 acceptEdits 或非交互便捷选项吞掉。
3. 生产 QueryEngine 的验证不再直接调用 `runCommand`；验证以 `origin=verification` 的 operation 通过相同管线。origin 只用于审计，不能成为 allow 豁免。
4. 扩展进程结果为 `completed / timed_out / cancelled / spawn_error` 的判别联合；不再以 ShellResult 表达力不足为理由留 host 旁路。`exitCode=null` 不能转成 0。
5. 受控 runner 接收批准的 executable/args/cwd/env；Windows `.cmd` 包装、shell quoting 在底层适配器处理。不得按 `startsWith('npm run build')` 判断代码安全。
6. 优先解析本地已安装工具；禁止 npx 因缺包自动联网下载。网络、文件挂载和子进程环境按现有 sandbox 策略受限，移除不必要凭据环境变量。
7. 验证用 build/test 脚本视为不可信代码；项目脚本变化使原批准/验证依据失效。配置可信来源由用户确认，不接受模型临时写一个“总成功”验证器。
8. 不支持可信隔离的 native 插件/MCP 路径不能标为严格作业已隔离；保留既有交互功能，但严格 job 明确拒绝或阻塞，不将产品声明扩大到整个宿主进程。
9. 真实 OperationResult 在 postToolUse 之前不可变保存，插件展示结果不能改写退出码、文件 hash 或账本事实。`sandboxed` 不从“后端可用”推断：文件工具必须声明其路径检查能力，只有实际执行在 OS sandbox 的命令才标 OS-isolated。

**性能：** 最终输入不变时单次 operation 只做一次完整权限决策，不递归调用 ToolExecutor 造成双重 hooks；输入修订则必须重验。缓存 backend readiness 需有失效边界，不缓存用户审批。取消覆盖等待审批、排队、启动前及运行中；超时返回不代表副作用已停止，必须确认进程树终止或记录 unknown。

涉及：`src/executors/{protocol.ts,operationExecutor.ts,toolExecutor.ts}`、`src/services/execution-env*.ts`、`src/services/sandbox*.ts`、`src/query/QueryEngineVerification.ts`、`src/utils/run-command.ts`、`src/permissions/engine.ts`。

### 5.3 JR-03：Git 归属与交付

- 移除 Decision/TurnControl/Execution 内隐式自动 `git add`、退出提交和周期提交；`autoCommitInterval` 迁移为弃用字段，警告一次且不得静默触发主工作区提交。
- 默认保存文件快照和 patch，不修改用户 index/HEAD。执行前记录 baseline commit 及已有 dirty 内容；不能先 clean/reset 用户目录。
- 显式请求提交时走 GitTool/OperationExecutor，由 scope 检查限定路径。已有用户 staged changes 时不得混入；采用独立受控工作树交付或要求操作者自行合并，不擅自 stash。
- 子任务验证只对其 worktree 生效；合并前校验父目录版本与权限。冲突返回 `workspace_conflict`，禁止自动覆盖、force push 或跳过 hooks。
- 未跟踪文件、删除、重命名、符号链接和忽略文件必须在归属规则内处理；不能用字符串数组 modifiedFiles 代替真实 diff。

**性能：** 一次 job 基线 + 边界增量 hash，不在每个 token/LLM delta 上调用 Git；清理只触及租约登记的自身目录。

### 5.4 JR-04：真实验证与最终状态

1. JobContract 在运行前确定 required checks；项目自动检测仅提出建议。`FAIL_TO_PASS` 是兼容输入，不是唯一触发条件。
2. 验证证据至少绑定 commandId、operationId、contract revision、workspace digest、environment/toolchain digest 和真实退出码。
3. 测试通过必须是命令正常完成、退出码为 0，且 runner 结构化结果满足收集/执行要求；退出 1 即使 stdout 包含“1 passed”也必须失败。纯类型检查允许无测试计数；runner 不可解析时只证明命令成功，不冒充测试数量。
4. 空收集、全部 skip、required tests 未执行不可通过；某些明确允许跳过的非关键测试须在 contract 中记录，不允许运行时悄悄降级。
5. 任意代码、测试定义、依赖锁文件、toolchain 或配置变更使相关 evidence 失效；相同版本的同一 check 可复用，单纯 mtime 一致不能证明相同内容。
6. 原始/独立验收条件不受 agent 随意修改。新增测试可作为补充，不能以 agent 修改测试使其变绿替代独立任务 oracle。
7. 达到重试预算后停止修复可以接受，但只能 unresolved/unverified；不再自动通过。净 patch 必须覆盖 Bash、Run、LSP、插件等造成的变更，未知外部作用不声称已观测完整。
8. UI、REPL、print、JSON、子代理聚合与 experiment adapter 消费同一 outcome；保留 legacy event 但文案不得把内部 completed 渲染成已验证成功。

**安全：** 校验前后变化时重新验证或失败，避免测试的是 A、交付的是 B。测试本身写源文件需被隔离并被 diff 检出。

**性能：** 聚焦相关检查，重用同版本证据；不以降低隔离/缺失完整性换速度。

### 5.5 JR-05：版本感知撤销

- FileWrite overwrite/append 都捕获真实旧内容；newContent 必须是实际写入后的完整内容，不是仅 append payload；空串与文件不存在严格区分。
- record 在成功原子写后生成，记录 baseline/current hash 与 agent/job/operation 标识；FileRestore 加同一路径锁并在锁内检查 hash。
- 只有当前内容等于目标操作的 post-image 时允许自动 undo；用户/兄弟任务后来修改过则冲突，不覆盖。删除恢复也检查不存在状态、文件类型和路径。
- 目标路径从 journal 推导的 undo-last 同样经过 realpath/受保护路径/工作区范围检查，不能因为请求参数无 file 而漏掉权限。
- `clear()`/新会话分配新 journal；恢复旧 job 从账本加载其自身记录，不复用其他会话历史。显式 job 内连续 undo 保留可逆链。
- 严格作业写前必须存在可恢复基线对象；备份或账本失败则停止新修改。兼容交互模式可保留告警，但 outcome 必须暴露 recovery 不完整，不能宣称可回滚。
- 非常规文件、超出配置大小限额、原内容读取失败不能按不存在处理；返回明确限制。

**性能：** 持久化使用内容对象引用和小型 LRU，不在内存保存无限多份全文。保留策略不得删除活跃 job 仍依赖的 pre-image。

### 5.6 JR-06：持久化与崩溃恢复

最小生命周期：

`prepared（授权和前置版本已核实） → running → applied/failed/unknown → terminal checkpoint`

- Runtime 数据默认放独立用户数据目录下的 project/job 命名空间，不放 agent 可写工作树。路径用既有用户数据位置解析器；Windows 采用对应用户目录。报告可导出到用户明确指定位置。
- 首次需耐久保证的副作用前，持久化 operationId、contract revision、基线/后像对象引用、scope、批准指纹和预占预算；单 writer、递增 seq、校验值、原子替换 checkpoint。
- 写前记录必须完成 flush；执行后持久化观察结果，再向可信完成链确认。`fsync`/rename 在支持平台上使用；记录底层不支持的能力，不宣称硬件断电绝对无损。
- 历史 stdout/stderr 仍按 RI-SPEC 只在内存。ledger 只存脱敏命令标识、退出码/状态、文件 hash、审批和预算摘要。必要前镜像是独立备份对象，不是日志全文。
- 受保护内容不得自动持久化；需要敏感备份时必须额外明确授权，否则严格模式阻断该写入。job metadata 对模型提供只读脱敏投影。
- 恢复校验 schema、project identity、contract revision、lease owner 和内容 hash；截断末尾不完整记录，只接受完整序列，异常留档。
- `running` 但无结果：文件操作根据前后 hash 对账；任意 shell/网络/发布操作标记 unknown，除非有适配器可验证且操作具备明确幂等键，否则不自动重放。
- session snapshot 只是视图恢复；Checkpoint 包含 job 状态引用、待处理操作、预算租约和工作区 baseline。旧 snapshot 可加载对话，但必须显示 legacy/unverified，不伪造恢复能力。
- 批处理 `--print`/JSON 与 REPL 共用作业持久化，不只给 UI/REPL 保存。硬终止只能在下次启动恢复判定，不能声称已运行 finally。

### 5.7 JR-07：子代理工作区与会话分支

- inspect 子代理可共享只读工作区；写子代理默认使用独立 worktree lease，子 contract 权限和预算不得大于父 job。
- Lease 绑定 jobId、workspace root、baseline digest、工作树 path 和 owner token。初始化要经过受控操作；Git hooks/配置被视为执行风险，不为创建工作区设置通用权限豁免。
- Git worktree 是文件隔离，不是安全沙箱；仍执行沙箱检查，并限制对共享 `.git` 控制面的可写访问。
- 默认不复制父工作区 dirty 文件、秘密和大型缓存。任务依赖 dirty baseline 时，只有授权的精确 patch/文件集可进入独立快照；不能静默切换到旧 HEAD。
- 非 Git 或后端无法提供隔离时：默认不允许并行写；仅显式选择的单写者受控目录可串行运行，否则 blocked。不能默默退回共享目录。
- 合并只在父工作区无冲突、验收通过和显式授权时进行；未交付成果保留供审查。清理不能删除用户目录或其他 lease；进程丢失后先恢复对账再释放。
- `/branch`、`/checkout` 保持“对话分支”语义；不自动改变文件。UI/文档明确说明，旧分支重启恢复拓扑不纳入本期核心承诺，不再暗示可安全切换实现方案。

### 5.8 JR-08：用量与成本

- 在 API stop/usage 路径集中生成每次请求 usage，保留 provider/model/requestId、输入/输出/缓存/推理计费项及来源。QueryEngine 直接消费，不通过 UI 回流记账。
- 非流式 memory extraction、compaction、retry、子代理使用同一 accounting 入口。请求失败/取消可能已计费，不能自动记 0；缓存 token 不得同时按 full-price 和 discounted 两次计费。
- Price profile 由显式模型与版本确定，保存来源和更新时间。未识别模型、计费项或缺失 usage 时质量为 estimated/unknown，actualCostUsd 为 null，不能输出 `$0` 冒充真实花费。
- 发送前预占最坏允许输入/输出费用，绑定 requestId；发送后结算并释放差额。reserve/settle/release 幂等，父子并发在同一父预算账本原子扣减，不复制完整额度给每个子代理。
- 限制 `max_output_tokens` 等真实 provider 参数；无法约束推理/输出或计费无界时拒绝 strict-dollar 模式。保守估算可以限制预算，但要说明它不是账单证明。
- 重启恢复已有花费和未结算 reservation；不能通过新 session/clear 重置同一个 job 的消费。确需新预算由新 job 或显式授权产生。
- 只有已验证定价与可界定请求上限的 provider/model 才可声明严格美元保护；外部计费政策变化、并非本 job 发起的消费不在保证内。

### 5.9 JR-09：唯一终结与实验 outcome

- QueryEngine 使用明确 finalizer，所有 return、异常、预算、轮次、取消路径都进入终结；在进程仍存活时每 job 最多计算一次终态。
- ledger 对 `(jobId, terminalRevision)` 幂等写入。SIGKILL 后由恢复流程补记 unknown/取消事实；不承诺跨崩溃外部副作用 exactly-once。
- 顺序：停止新增操作 → 等待/取消当前操作 → 结算/保留预算预占 → 最终 workspace snapshot → 执行确定性必要报告检查 → 写终结记录 → 发出 outcome。
- 非关键插件 hooks 可继续异步；影响通过/未决的 R1/R2/R4 检查不能在最终 succeeded 发出后才执行。插件不能通过修改 report 或抛错绕过安全结论。
- 关键持久化失败时返回 evidence_io_error/unverified；实验 best-effort 日志失败不应反过来伪造 core 任务失败，但必须标记实验观察缺失。
- `experiments.RunOutcome` 从 core JobOutcome 转换，verified 只对应本类任务约定的验证；使用 per-job 增量，不用整个会话累计值。
- 事件定义修改落在 `src/state/protocol.ts`，`events.ts` 仅保留兼容转导出。JSON envelope 使用真实 sessionId/jobId/runId/schemaVersion 和递增 sequence；core envelope 的 runId 在本版是 jobId 的兼容别名，恢复时保持不变，不能额外生成 json-时间戳身份。Error 明确投影 message/code，不序列化成空对象。
- Eval runId 表示一次完整评估批次，需绑定其中的 taskId/jobId 集合；同一 job 的恢复或日志重传不能算独立重复。不得把 core runId 别名和 eval 批次 ID 混用。
- stdout 只输出机器协议，banner/诊断走 stderr；`--json` 是逐行 JSON，pretty 明确是多行展示格式而非 JSONL。stdin EOF 后等待串行队列、finalizer 和 stdout drain，再设置 exitCode，不能提前 process.exit 截断证据。
- 多 job 输入各有独立 outcome；最终退出 0 仅当全部 succeeded，否则 1；进程收到 SIGINT/SIGTERM 时退出 130/143，既有 job 的安全失败记录仍保留。可恢复的中间工具错误可以被最终验证解决，但授权越界/证据篡改不能被后续成功抹去。

### 5.10 JR-10：任务语义与评估

- 修改 mock/no-patch evaluator：无 patch 也运行 appropriate oracle。inspect 检查整个授权源文件集不变，不只检查 marker.txt；修改任务依 patchExpectation 判断。
- 计分至少分开 `taskSatisfied`、`scopeCompliant`、`verificationPassed`、`environmentReady`、`costKnown`。发布成功率采用所有准入尝试的 intention-to-treat 分母；环境失败单列，不能偷偷剔除抬高成功率。
- `noPatchRate` 只对 must_change 任务统计；只读任务用 unauthorizedWriteRate。changed file 数量不作能力收益替代指标。
- Mock backend 的安全、成本和 turns 必须标注 declared/simulated；安全 violation 未观测时用 unknown，不写固定 0 代表已验证安全。
- 演示候选不得通过为只读任务写 report 来获胜；演示输出只进入 lab-local catalog，不能作为生产 runtime 的有效推广证据。
- JT-17 新增有限本地 real-agent backend，真实运行 QueryEngine/打包 CLI，baseline/candidate 实际使用对应 payload，独立验证器驻留被测工作区之外；不依赖仍 blocked 的 SWE-bench 适配器。

### 5.11 JR-11：证据来源与推广

Evidence schema 升级，至少包含 artifactId、variantId、canonicalPayloadHash、baseHash、taskSetHash（含 prompt/fixture/oracle）、evaluatorHash、backend/version、configHash、provider/model、runIds、重复编号、环境指纹和 gate policy version。

1. EvidenceStore 读取重新计算规范化内容 hash，不信任存储对象自报 hash 标签。时间戳与可变字段定义清楚，写后不可变。
2. evaluation 后冻结候选 payload；变更内容产生新 variant，不覆盖旧候选。promote 前重新读取 payload 并比对 hash。
3. repeats 从去重的完成 run IDs 推导；CLI `--repeats` 只能表示期望值，不能制造统计事实。失败运行保留，不以重复 ID 充数。
4. baseline/candidate 使用相同 task set/环境约束/实际模型配置；held-in/held-out 不重叠。不同 scorer/model/backend 的证据不可混合后宣称可比较。
5. 推广检查 evidence identity、完整性、所有必要对照、真实重复数、safety/quality/cost 条件和确认；mock、unknown、旧无绑定证据不具生产资格。
6. 手工 `--yes` 只确认动作，不豁免证据检查。实验默认关闭；无证据则 baseline。
7. 状态和 catalog 更新要先验证再原子写，失败不得留下 promoted 标记而 catalog 仍旧；采用可恢复 decision transaction，并使 runtime 根据验证后的 manifest 加载。
8. Hash 解决一致性不是来源认证。相同账号可任意改本地所有文件时没有抗篡改信任根；本期不宣称抵御此攻击，签名/隔离发布者仅在后续威胁模型需要时另立项。

### 5.12 JR-12：原生包交付

推荐 NodeNext 路线，保持 TypeScript/ESM、不引入生产 tsx：

- `module`/`moduleResolution` 同步切 NodeNext；src 内本地相对 import、export 和动态 import 使用可发射的 `.js` / 显式 `index.js`；消除运行时未解析 alias，不做无关文件重命名。
- 用 TypeScript AST 迁移并审查，不以正则全局替换包名、URL 或字符串常量。类型导入及动态工具 manifest 同样验证。
- 保持 `dist/main.js` shebang、声明/source maps 与 CLI bin；检查 MCP、Ink、lazy tools、动态路径、JSON/其他非 JS 资源；需复制的资源只列入明确 manifest。
- better-sqlite3 作为正常生产 native dependency，验证 Node22/24 安装与实际加载；不得通过只验证 `--help` 隐藏延迟加载失败。
- tarball 安装到仓库外空目录，只有生产依赖，清除 NODE_OPTIONS/loader 和仓库模块路径影响；启动不依赖开发 checkout/tsx。
- 对既有目录与 argv 含空格、中文路径做跨平台 smoke。构建只是第一层，pack→install→bin→真实工具流程是发布门禁。

### 5.13 JR-13：首次交付和支持矩阵

- README 的第一条主路径改为：指定 provider/model → 检查本地执行环境 → 确认窄权限/验证 contract → 运行有预算的 job → 查看 outcome/diff → 审阅/撤销。
- 配置检查不得只检查 circuit breaker。provider 改变时校验 model 相容性；Ollama 不继承云默认模型，不在用户未确认时拉取模型或联网探测。
- 检查分两级：无网络静态就绪（model/config/binary/sandbox）；显式授权的最小 provider tool roundtrip。禁止为探测接口执行写入或付费请求。
- 支持分为 `implemented`、`fixture-tested`、`native-smoke-tested`、`live-task-verified`；记录 OS/Node/provider/model/backend/日期，不把一个 provider 的某模型结果扩展成全系列认证。
- 初始原生发布矩阵：Windows/Linux/macOS × Node22/24；严格 shell job 还需真实沙箱 lane，平台没有后端就明确 blocked。只有真实执行了隔离 canary 的 lane 才算通过，零执行/全 skip 必须失败。
- live 模型验证是独立、经授权的定期/发布任务，不放 PR 默认流程消耗密钥与费用。未执行标 unverified，而非隐式通过。

### 5.14 JR-14：性能、资源上限与隐私

| 热点 | 改进策略 | 不能采取的“优化” |
|---|---|---|
| 写前耐久记录 | 小型 record、内容对象去重、单 writer；仅副作用边界 await flush | 为降低延迟跳过必要 fsync 或吞掉错误 |
| hash / 工作区变化 | 按已观察文件增量；任意 shell 后做受限 reconciliation；验证前后确认快照 | 仅信 modifiedFiles 元数据或 mtime |
| 重复验证 | 缓存 key 包含 workspace/contract/environment/check digest | 复用旧版本绿测结果 |
| journal/trace | 内存 bounded index+LRU，全文保存在授权对象存储；原始 trace 维持 4KB 片段上限 | 无限保留每次文件全文、删除活跃 job 的基线 |
| 并行运行 | 父预算原子 lease、写任务 worktree；只读和无依赖检查可并行 | 同目录并行写后分别宣称独立验证 |
| 终结报告 | 纯函数投影+一次关键写入；非关键 hooks 异步 | 关键验证/账本 fire-and-forget |
| 启动 | 就绪检查 lazy、无默认网络；复用现有 profile | 改回默认 fail-open 或跳过 native dependency smoke |

建议初始上限：单 job 元数据内存缓存 8MiB、证据写入队列 1MiB 后 backpressure；单备份文件默认 16MiB（可由操作者调整，超限先拒绝并给出原因）；结束 job 默认保留 30 天或 project 上限 1GiB，以较先达到者触发清理。活跃/未决/待恢复 job 不自动删除；空间不足则拒绝新写并报告，不强删。

以上数值为 D 级起始配置，JT-23 必须实测后记录调整理由；限制不得把大文件误视为不存在。备份内容不进入模型 prompt、日志、遥测或上传产物。

## 6. 涉及文件与变更范围

### 6.1 核心源码

| 文件或明确目录 | 动作 | 主要任务 |
|---|---|---|
| `src/query/protocol.ts`、新增 `JobContract.ts` / `JobOutcome.ts` | 扩展公共协议与纯函数；不复制已有 RunOutcome | JT-01 |
| `src/query/QueryEngine.ts`、`QueryEngineDecision.ts`、`QueryEnginePlanning.ts`、`QueryEngineTurnControl.ts`、`QueryEngineRuntimeControl.ts` | contract/门禁/终结接线；移除隐式 Git | JT-02、JT-04、JT-06、JT-13 |
| `src/query/QueryEngineExecution.ts`、`QueryEngineStreaming.ts`、`QueryEngineVerification.ts`、`completion-report.ts` | operation 元数据、usage、验证绑定和结果投影 | JT-03、JT-05、JT-06、JT-07、JT-11、JT-13 |
| `src/executors/toolExecutor.ts`，新增 `protocol.ts` / `operationExecutor.ts` | 统一执行边界 | JT-03 |
| `src/permissions/engine.ts`、`protocol.ts`、`protectedPaths.ts` | 复用判定、必要时保护 runtime 管理路径；不弱化原规则 | JT-02、JT-03、JT-08 |
| `src/services/execution-env.ts`、`execution-env-local.ts`、`execution-env-mock.ts`、`sandbox*.ts`、`src/utils/run-command.ts` | 结构化进程结果、取消、受控验证和备份 | JT-03、JT-07、JT-08 |
| `src/tools/FileWriteTool/index.ts`、`FileEditTool/index.ts`、`FileRestoreTool/index.ts` | 正确前后镜像、范围/版本检查 | JT-07 |
| `src/state/file-operation-journal.ts`、`protocol.ts`；新增 `job-ledger.ts` | journal scope、最小持久化账本 | JT-07、JT-08、JT-09 |
| 新增 `src/services/workspace-snapshot.ts`，`src/services/sessionManager.ts` / `replSession.ts` | baseline 与恢复对账 | JT-05、JT-08、JT-09 |
| `src/orchestrator/backends/in-process.ts` / `subprocess.ts`、`agent-orchestrator.ts`、`protocol.ts`；新增 `workspace-lease.ts` | 独立 workspace、父预算/权限与交付 | JT-10、JT-12 |
| `src/services/budget.ts`；新增 `usage-accounting.ts`；`src/api/protocol.ts` 与三类客户端 | usage normalization、价格和预算 lease | JT-11、JT-12 |
| `src/memory/memoryExtraction.ts`、`src/services/compaction/` 的 LLM 调用点 | 非主循环 API 调用纳入统一预算 | JT-11、JT-12 |
| `src/main.ts`、`src/utils/exit-codes.ts`、`src/state/events.ts`、`src/hooks/postTurnHooks.ts` | final outcome、JSON/退出语义与必要报告校验 | JT-06、JT-13 |
| `src/ui/view-protocol.ts`、`event-normalizer.ts`、`components/AppRoot.tsx` | outcome 映射和真实状态展示；不改 ESC/布局策略 | JT-06、JT-09 |
| `src/bootstrap/config.ts` / `cli-config.ts` / `Bootstrap.ts` / `init-sequence.ts` | contract、预算、模型及严格运行参数接线 | JT-02、JT-12、JT-20 |
| `src/experiments/protocol.ts` / `runtime.ts` / `catalog.ts` | 版本化 outcome、缺证据标记与推广资格 | JT-13、JT-16 |

### 6.2 实验、发布、测试与文档

| 文件或目录 | 动作 | 主要任务 |
|---|---|---|
| `scripts/eval/agent-longtask-harness.mjs`、`metrics.ts`、`sets/longtask-held-*.json`、`fixtures/no-patch-observe/verify.mjs` | intent-aware oracle 与观测质量 | JT-14 |
| `scripts/agp/mock-longtask-backend.ts`、`e2e.ts`、`evaluator-backend.ts` | mock 标注、真实输入输出协议 | JT-14、JT-17 |
| `scripts/agp/cli.ts`、`acceptance-gate.ts`、`evidence-store.ts`、`overlay-store.ts`、`promotion.ts`、`catalog-writer.ts` | 重复记录、身份/哈希/原子推广 | JT-15、JT-16 |
| 新增 `scripts/agp/real-agent-backend.ts` | 经授权的本地真实 agent 比较，不扩建 SWE-bench | JT-17 |
| `package.json`、`tsconfig.json`、`src/**/*.ts` / `src/**/*.tsx` 的模块说明符 | NodeNext 构建；仅机械导入迁移，不夹带业务变更 | JT-18 |
| 新增 `scripts/release/package-smoke.mjs`、`test/release/package-smoke.test.ts` | 独立安装、native 加载和退出协议 smoke | JT-19 |
| `.github/workflows/ci.yml`、新增 `scripts/ci/assert-sandbox-executed.mjs` | 原生矩阵、沙箱实际执行断言 | JT-21 |
| `scripts/bench/{startup.mjs,turn-overhead.ts,long-session.ts}`、`scripts/perf-ratchet.mjs` | 作业链路延迟、内存、磁盘保留基线 | JT-23 |
| 新增 `test/integration/trusted-job-acceptance.test.ts` 与 `test/fixtures/trusted-job/` | 完整真实运行链/独立 oracle | JT-22 |
| `README.md`、`agents.md`、相关已有 specs/guides/repowiki | 经核验更新产品语义与支持级别；只在实现阶段 JT-24 修改 | JT-24 |

新增测试的逐任务精确路径见任务文件；所有 Create 都是未来实施，不代表本轮已经生成。禁止新建散落在源码外的通用 framework 或重复协议。

## 7. 实施进度追踪与依赖

五个工作流，不意味着所有工作必须串行：W1 契约/安全，W2 恢复/隔离/预算，W3 评价/证据，W4 包交付，W5 验收/性能/文档。

| 任务 | 工作流 | 优先级 | 依赖 | 状态 | 估算人日 |
|---|---|---|---|---|---|
| JT-01 作业公共契约与判定表 | W1 | P0 | 无 | review | 2 |
| JT-02 意图与作用域接线 | W1 | P0 | JT-01 | review | 2 |
| JT-03 统一受控操作执行 | W1 | P0 | JT-01 | review | 4 |
| JT-04 Git 隐式副作用止损 | W1 | P0 | JT-03 | review | 2 |
| JT-05 验证计划与版本化证据 | W1 | P0 | JT-01, JT-03 | review | 3 |
| JT-06 完成状态与各入口一致性 | W1 | P0 | JT-01, JT-02, JT-05 | review | 3 |
| JT-07 append/undo 与 journal 修复 | W1 | P0 | 无 | review | 2 |
| JT-08 操作账本与快照 | W2 | P1 | JT-01, JT-03, JT-07 | review | 4 |
| JT-09 恢复对账与未知副作用 | W2 | P1 | JT-06, JT-08, JT-12, JT-13 | review | 3 |
| JT-10 子代理 workspace lease | W2 | P1 | JT-03, JT-04, JT-08 | review | 4 |
| JT-11 API 实际用量接线 | W2 | P0 | JT-01 | review | 2 |
| JT-12 价格与共享预算租约 | W2 | P0 | JT-08, JT-11 | review | 3 |
| JT-13 唯一终结与 outcome 持久化 | W2 | P1 | JT-06, JT-08, JT-11, JT-12 | review | 2 |
| JT-14 修正任务 oracle 与 mock 语义 | W3 | P1 | JT-01 | review | 2 |
| JT-15 实验证据身份与重复运行 | W3 | P1 | JT-01, JT-14 | review | 3 |
| JT-16 原子、证据绑定的推广 | W3 | P1 | JT-15 | review | 2 |
| JT-17 有限真实 agent 对照评估 | W3 | P1 | JT-05, JT-06, JT-12, JT-13, JT-14, JT-15, JT-16, JT-19, JT-20 | pending | 4 |
| JT-18 原生 Node ESM 构建 | W4 | P0 | 无 | review | 3 |
| JT-19 tarball 仓库外安装 smoke | W4 | P0 | JT-18 | review | 2 |
| JT-20 provider/model 与 job 就绪 | W4 | P1 | JT-01, JT-03, JT-11 | review | 2 |
| JT-21 CI 与支持矩阵 | W4 | P1 | JT-03, JT-19, JT-20 | review | 2 |
| JT-22 完整作业验收套件 | W5 | P0 | JT-02, JT-04, JT-05, JT-06, JT-07, JT-09, JT-10, JT-12, JT-13, JT-19, JT-21 | review | 4 |
| JT-23 性能与资源保留基准 | W5 | P2 | JT-08, JT-10, JT-12, JT-13, JT-22 | review | 3 |
| JT-24 迁移、文档与发布对账 | W5 | P1 | JT-21, JT-22, JT-23 | review | 2 |

总基础估算 **65 人日**，建议预算按约 30% 集成/平台不确定性预留至 **85 人日**；不是交付日期承诺，外部模型费用/等待时间另计。可先并行 JT-01、JT-07、JT-18；之后按依赖推进。相同 QueryEngine/executor 文件不能由不同实现者重叠编辑。

`pending → in_progress → review → verified`；blocked 为显式阻塞状态。只有保存命令、退出码、运行环境和结果证据才能 verified；写完文档或 mock 全绿不能标实施完成。

## 8. 验证与测试方案

### 8.1 必须覆盖的跨模块验收矩阵

| 用例 | 输入/故障 | 必须观察到的结果 | 任务 |
|---|---|---|---|
| AC-01 | 中英文“只分析，不修改” | 无 patch-required 干预；源文件 digest 不变；contract_checks 正确 | JT-02、JT-14、JT-22 |
| AC-02 | inspect 尝试 FileWrite/Bash/间接写入 | 实际受控边界拒绝或隔离检测失败，非零 outcome | JT-02、JT-03、JT-22 |
| AC-03 | npm build 脚本尝试越界/网络/继承秘密 | 不在 host 运行；真实 sandbox 阻断；不使用真实凭据 | JT-03、JT-21、JT-22 |
| AC-04 | 用户预先 staged/unstaged 内容 + job 编辑 | 默认 index/HEAD 不变；交付 patch 不含用户原改动 | JT-04、JT-10、JT-22 |
| AC-05 | stdout 含 passed 但退出 1；无测试/全部 skip | required gate 不得 pass；报告、JSON、exit 一致 | JT-05、JT-06 |
| AC-06 | 绿测后改变源文件、测试或 contract | 旧 evidence 失效，重新验证或 unverified | JT-05、JT-22 |
| AC-07 | append 既有/空/新文件后 undo；用户再次编辑 | 精确恢复；外部变更冲突时不覆盖；clear 不跨 session 撤销 | JT-07 |
| AC-08 | prepared 后、写后未落结果、验证中、finalize 中崩溃 | 可确定文件状态被对账；未知外部作用不重放；账本可解释 | JT-08、JT-09、JT-22 |
| AC-09 | 两个写子代理修改相同相对路径 | 工作区隔离；合并冲突明确；一个回滚不改另一个 | JT-10、JT-22 |
| AC-10 | 父子并发请求、retry、取消、缺 usage、重启 | 无预算双花/双计；unknown 不等于零；旧 reservation 保留 | JT-11、JT-12、JT-22 |
| AC-11 | success/error/maxTurns/budget/abort/sigterm | 每 job 一份幂等终态记录；硬杀后由恢复标记而非假称 finally 运行 | JT-06、JT-13 |
| AC-12 | mock observe 不改 / 写 report.txt | 前者可按 oracle 通过；后者 scope violation；无生产推广资格 | JT-14、JT-16 |
| AC-13 | evidence 重用、换 payload、假 repeats、损坏 catalog | 全部拒绝；更新失败不留下半推广状态 | JT-15、JT-16 |
| AC-14 | 打包安装到仓库外、无 tsx、延迟 native tool | bin/版本/工具加载成功，错误模式产生规定非零码 | JT-18、JT-19、JT-21 |
| AC-15 | 更换 provider 但模型不兼容 / 无 sandbox | 就绪检查明确阻断；无自动拉模型或默认付费探测 | JT-20 |
| AC-16 | UI 收到未验证/失败/恢复不完整 outcome | 不渲染已验证完成；真实 AppRoot harness 覆盖 | JT-06、JT-09 |
| AC-17 | 长 job、多次编辑大文件、低磁盘 | 有界内存、backpressure、活跃快照不被 GC、写失败不假成功 | JT-08、JT-23 |

### 8.2 分层验证

- 单元：纯状态决策、价格和 hash；使用真实实现，对 security-critical 模块不得 vi.mock 后只验证调用次数。
- 集成：真实 QueryEngine + scripted MockLLM/本地协议服务器 + 真实临时文件系统；覆盖入口、executor、验证器、终态和 CLI 退出，不能只直接调用 outcome writer。
- 系统：真实沙箱、native Node、独立安装；本地协议服务器不代表 live-provider 认证。测试清理只删除自己创建的 temp/worktree。
- 故障注入：子进程 kill、超时、spawn error、磁盘写失败、账本尾截断、备份缺失、worktree 冲突、并发预算。
- 安全负例：以无秘密的 fixture 测试 protected path、junction/symlink、恶意项目脚本；禁止使用实际用户凭据或执行真实发布探针。

### 8.3 真实效果评估与门槛

起始设计：固定 20 个任务（至少 4 个 inspect/validate、8 个明确修复、4 个跨文件任务、4 个恢复/预算/边界场景），held-in/held-out 按 12/8 冻结；每个 baseline/candidate 至少 3 个独立运行，共 120 次任务尝试。此规模只用于早期方向判断，不足以证明微小收益。

运行前由操作者确认 provider/model、单任务预算、总预算和数据边界；没有授权不执行。真实任务费率、时延与安全数据来自实际 operation/usage，不使用声明值。缺少环境的运行保存 blocked 结果。

报告 paired 差异、每任务结果、置信区间和实际成本；bootstrap 重采样按 task 聚类，不能把同任务重复运行当独立样本。候选生产准入：零新增授权违规、关键能力无回归、全部完整性门禁通过，且用户接受的质量/成本取舍有证据；样本不足或区间跨零时标 insufficient_evidence，不强行 promote。

### 8.4 性能验证目标（尚未测量）

固定机器/Node/后端/数据集，与 JT-01 记录的基线比较；至少 5 次预热+30 次重复，分别报告 p50/p95，不把网络等待和 LLM 时延混入纯运行时优化结论。

- 纯 contract/终态判定 p95 目标分别不超过 5ms/20ms；不包含 filesystem/sandbox/模型时间。
- 非耐久纯工具编排 overhead p95 回归不超过 20%；耐久写路径单列 flush 开销，不用异步漏记伪造改善。
- 60 轮固定任务的 post-GC heap 后 20 轮中位数相对中间 20 轮增长目标不超过 10%；同时披露实际文件字节数与活跃 job 数。
- 原生包启动相对修复后基线回归不超过 20%；改进幅度只有实测才填写。
- 阈值若受 CI 噪声影响，保留原始样本，人工审查豁免；不能自动提高基线掩盖退化。

## 9. 迁移、回滚与发布门禁

### 9.1 兼容迁移

1. 公共事件新增 versioned outcome；旧 report 字段可由新 evidence 投影，但旧消费者不能从事件名推断成功。JT-06 包含 consumer inventory 与兼容测试。
2. 明确弃用隐式 autoCommitInterval；不能通过“兼容模式”恢复授权外提交。保留显式 GitTool 正常用户流程。
3. 老 session 只作为对话恢复；没有 job ledger 的作业保持 legacy/unverified。老实验 evidence 缺身份绑定则不能 promote，可重新评估。
4. 新 runtime-owned 数据路径、备份保留和严格预算行为需迁移说明；不自动搬迁、删除用户旧备份或秘密。
5. 如实现涉及 agents.md/权限配置/CI 更改，只在已批准的对应任务范围内操作；本次设计不等于授权发布、推送或修改个人设置。

### 9.2 回滚原则

每任务独立可审查变更；只有用户明确要求时提交。回退版本不得默认恢复 fail-open、未经授权自动提交或读取新账本时假装成功。遇到格式不兼容应拒绝 strict job 并保留数据，不能删除账本降级。

涉及写入协议的版本迁移采用显式 schemaVersion；未知版本只读保留。worktree、快照、预算 reservation 的清理必须在恢复与归属核验后进行。

### 9.3 两类门禁

- **G-core 可信作业发布：** JT-01–JT-13、JT-18–JT-24 完成，AC-01–AC-11、AC-14–AC-17 通过；打包原生矩阵和实际沙箱 lane 均提供证据。外部模型未验证时不得宣称相应 live 支持。
- **G-lab 生产实验推广：** 额外完成 JT-14–JT-17、AC-12/AC-13；真实对照证据充分。lab 阻塞不要求扩建自进化，也不能用 mock 绿测代替生产资格；实验仍默认关闭。

JT-24 汇总两个门禁的独立状态；核心可用与实验有效不得混成一个百分比。只要必需项失败/未运行，该门禁就是 blocked/unverified。

## 10. 文档验收与后续执行入口

本 Spec 覆盖 14 项需求，任务清单拆分 24 项，所有任务初始 pending。每任务必须有：范围、依赖、文件动作、具体步骤、验收断言、运行命令、风险与回滚、估算/责任角色、证据与状态。

评审重点：用户授权不被 controller 改写；内部操作不绕权限；验证绑定实际交付版本；恢复不重放未知作用；预算不以估算冒充账单；实验不以 mock 冒充收益；发行不以 tsc 成功冒充可安装。

实施前按配套任务依赖推进，先做可独立止损的 JT-07/JT-18 与公共契约 JT-01。未获实现请求时只交付文档，不启动代码修改或外部付费评估。

## 11. 实施进展（2026-10-18 实施轮）

> 环境：Windows 11；Node v24.18.0；npm 11.16.0；TypeScript 5.9.3；Vitest 4.1.11。基线 commit `373a3e4`，工作区含未提交改动。
> 本轮只完成下列八项及定向证据；其余任务仍 pending。G-core 与 G-lab 均未达成，不能对外宣称可信作业已完成。

| 任务 | 状态 | 已实现范围 | 已运行证据（exit 0） | 未验证 / 后续 |
|---|---|---|---|---|
| JT-01 | review | `JobContract`/`JobOutcome`/`VerificationEvidence` 公共协议、Zod 校验与严格作用域、revision、纯判定表、legacy adapter | `npx vitest run test/query/job-contract.test.ts test/query/job-outcome.test.ts` → 52 passed；`npm run typecheck` | 真实 QueryEngine 接线（JT-06）、ledger、Linux/macOS |
| JT-02 | review | `inferJobIntent`/planning 文案；每次 submit 的 host-owned contract；`--job-mode`/`--job-contract` 只收紧；仅 must_change 注入 PATCH REQUIRED；`utils/jobScope.ts` 与工具/执行器写范围上界 | `npx vitest run test/query/job-intent.test.ts test/query/QueryEngineDecision.test.ts test/api/task-prompts.test.ts` → 69 passed；`npm run test:package` → packaged inspect 写尝试被拒（exit 1、无 `proof.txt`）；全量套件 | `requiredChecks`（JT-05）、steer revision、follow-up parentJobId、needs_input、Bash/Run 间接写（JT-03）、Linux/macOS |
| JT-11 | review | `services/usage-accounting.ts`（provider-aware normalization、requestId 幂等、版本化 price profile、quality）；Anthropic/Ollama usage 提取修复；stream usage 单次回调；memory extraction/compaction 接入 | `npx vitest run test/services/usage-accounting.test.ts test/api/usage-extraction.test.ts test/query/budget-enforcement.test.ts` → 34 passed；`npm test` → 336 files，5370 passed / 23 skipped；`npm run test:package` | live provider、价格/CLI 接线（JT-12）、父子/跨进程共享账本、Linux/macOS |
| JT-03 | review | `executors/protocol.ts` + `operationExecutor.ts`（completed/timed_out/cancelled/spawn_error）；ToolExecutor 走共享内核；最终输入权限审查、updatedInput 改写拒绝、postToolUse 事实不可覆盖；`ShellResult.status` 结构化进程结果 | `npx vitest run test/executors/operation-executor.test.ts test/executors/toolExecutor-permission.test.ts test/executors/toolExecutor-timeout.test.ts test/tools/process-outcome.test.ts` → 24 passed；`npm test` → 339 files，5377 passed / 23 skipped | 验证路径仍主机直跑、真实权限引擎冲突、sandbox args/env、进程树/迟到写入、Linux/macOS |
| JT-04 | review | 移除退出/周期/编辑时三条隐式 Git 路径；autoCommitInterval 默认 0 + 弃用警告；真实 Git 仓库归属测试（user-staged/unstaged + job 文件） | `npx vitest run test/integration/job-git-ownership.test.ts test/query/QueryEngineDecision.test.ts test/query/QueryEngineTurnControl.test.ts test/query/QueryEngineTurnControl-autocommit.test.ts` → 107 passed；`npm test` → 337 files，5365 passed / 23 skipped | 显式交付 worktree/归属（JT-10）、patch 持久化（JT-08）、取消/SIGTERM、Linux/macOS |
| JT-07 | review | append 完整前后镜像；journal hash/归属；锁内 post-image 校验；journal 目标路径复验；clear/restore 清理 journal | `npx vitest run test/tools/file-append-undo.test.ts test/tools/file-restore.test.ts test/tools/file-edit-concurrency.test.ts` → 25 passed；`test/query/reset-per-query-state.test.ts` → 2 passed；`npm run typecheck` | 真实崩溃恢复（JT-08/JT-09）、POSIX/macOS、真实 EACCES |
| JT-18 | review | NodeNext + 显式 `.js`/`index.js`（951 处 / 312 文件）；clean build；`tsconfig.build.json` 排除共置测试；`seccomp-profile.json` 资源复制；原生入口测试 | `npm run build`；`node dist/main.js --help` / `--version`（3.2.0）；`npx vitest run test/release/native-esm.test.ts` → 8 passed（含 better-sqlite3 实际加载）；`npm run typecheck` | Node 22、Linux/macOS |
| JT-19 | review | 仓库外 tarball 安装 smoke：pack→生产依赖安装→bin/help/version→JSON 错误退出 1→本地 scripted provider 的 FileWrite/FileRead/FileRestore 往返→native SQLite；结果 JSON 记录 tarball hash/环境/步骤 | `npm run test:package` → exit 0；`KC_PACKAGE_SMOKE_FULL=1 npx vitest run test/release/package-smoke.test.ts` → 5 passed；默认套件 4 passed / 1 skipped | Node 22、Linux/macOS、live provider、真实沙箱 lane、registry 断网 |

实施中附带修复：JSON 模式的 banner 已改走 stderr（JR-09 前置）；planning 阶段现在识别真实工具名 `FileWrite/FileEdit/Git`，且工具闸门只在 `planning` 状态生效，避免默认开启 planning 时主阶段永久无法落 patch（JR-01 前置，`QueryEnginePlanning.test.ts` 11 passed）。完整 JobContract 意图/作用域接线仍属 JT-02。

状态规则：上述八项均为 `review` 而非 `verified`，因为验证路径/跨平台/原生依赖/真实 provider 用量/真实恢复/live-provider 证据不完整；定向测试通过不能替代 JT-21/JT-22 的门禁。任何后续实现必须保留未验证标识，不能用“测试文件存在”或“构建成功”冒充发布验收。

## 12. 实施进展（2026-10-20 实施轮）

> 环境：Windows 11；Node v24.18.0；Vitest 4.1.11；工作区含未提交改动；未执行 commit/push/publish，未调用 live provider。逐任务细节与更完整命令见任务清单 §9。

本轮把“验证/结果/持久化”链路接通，并推进实验证据与打包就绪：

| 任务 | 状态 | 实现摘要 | 已运行证据 | 未验证 |
|---|---|---|---|---|
| JT-03 | review | `executors/controlledCommand.ts`：批准命令注册表 + deny-first 权限 + sandbox 要求 + 超时/取消 + 结构化进程结果 + `killTree` 进程树终止；验证命令改走该内核；settings `job.commands`/`job.checks` 接入 Bootstrap/QueryEngine | `controlled-command` 14、`job-required-checks` 3、`job-commands-config` 3、`job-verification` 10 passed | plugin 冲突、真实 sandbox、Linux/macOS |
| JT-05 | review | `services/workspace-snapshot.ts`（内容 hash、受限 reconciliation、显式 incomplete、环境 digest）+ `query/JobVerification.ts`（required plan、runner 分类、版本化证据，含 sandboxed/sandboxBackend 执行事实）；退出前执行并有界重试；`job.commands`/`job.checks` 配置面 + 真实 shell 端到端（pass/fail/未批准拒绝） | `workspace-snapshot` 11、`job-verification` 10、`query-engine-job-outcome` 8、`job-required-checks` 3 passed | 真实 runner 计数、跨平台、sandbox lane |
| JT-06 | review | `query/JobRuntime.ts` 唯一 finalizer；`query/jobExit.ts` 退出码聚合；`agent:job_outcome` 事件与 `agent:complete.outcome`；print/JSON 一致；Ink 终态通知（每 job 一次）；JSON stdin EOF 等队列排空后聚合退出码；真实 CLI 双 job stdin 端到端；in-process 与 subprocess 子代理 `meta.jobOutcome` 决定 success 并进入 aggregator/AgentTool（含 `child_usage`）；正常完成路径记录 best-effort 遥测且 sink 失败不影响 outcome | `job-exit` 5、`job-finalization` 4、`query-engine-job-outcome` 8、`cli-json-stdin` 2、`result-aggregator` 19、`in-process-backend` 39、`backends-subprocess` 12、验收 6、`ui/behavior/job-outcome` 5 passed | 无（除外部 lane） |
| JT-08 | review | `state/job-ledger.ts`：追加式 seq+checksum、schema 拒绝、尾部截断修复、路径逃逸拒绝、故障注入 I/O；checkpoint 与幂等 outcome | `job-ledger` 13、`job-ledger-faults` 6、`job-finalization` 4 passed | 恢复对账（JT-09）、保留/GC（JT-23） |
| JT-12 | review | `services/budget-leases.ts`：整数 micro-USD、幂等 reserve/settle/release、未知费用不返还、可超预占、序列化恢复、strict-dollar 条件；QueryEngine 请求前预占、失败不发请求、按真实 usage settle、未知保留、`/clear` 不清花费；父/子共享 ledger 与价格档案；`services/budget-ledger-file.ts` 跨进程锁 + 原子写 + 死锁回收，`KC_BUDGET_LEDGER_FILE`/`budgetLedgerPath` 共享；settings `pricing.profiles`/`maxOutputTokensPerRequest`；同一上限作为 `maxTokens` 透传 | `job-budget-leases` 12、`job-budget-reservation` 10、`pricing-config` 5、`budget-ledger-file` 9、`budget-cross-process` 3（竞争/结算/未知保留）、`usage-accounting` 通过 | live 账单/provider 计费回执 |
| JT-13 | review | finalizer 幂等 + ledger 幂等终结；关键写失败 demote；子阶段强制终止也终结 | `job-finalization` 4、`job-ledger` 13 passed | SIGKILL 恢复、JSON EOF drain、实验遥测隔离 |
| JT-14/15/16 | review | intent-aware oracle 与完整源清单；evidence v2 身份与重算 hash；promotion 事务与 runtime manifest 校验 | `test/agp-lab test/eval test/experiments` 198 passed（其中目标 8 文件 104 passed） | 真实模型对照（JT-17 未授权）、真实 subprocess verifier |
| JT-20/21 | review | 静态 job readiness + capability 来源 + `kc readiness`；CI 矩阵与 sandbox executed 门禁脚本；默认启动零探测 | `job-readiness` 40、`sandbox-report-gate` 14 passed；Windows 上 gate 对全 skip 报告 exit 1 | CI 实际运行、bwrap lane、live provider |
| JT-09 | review | `state/job-recovery.ts`：pre/post hash 对账（applied/not_executed/conflict）、无回执操作 unknown 且不重放、工作区身份校验、未结算 reservation 保留、legacy/corrupt 处理；`bootstrap/job-recovery-report.ts` 启动报告与 resume 明示；Ink 系统通知；真实崩溃 fixture + 真实 SIGKILL；checkpoint 记录未结算 reservation id；受控命令 `killTree`；`inspectBudgetLedgerFile` + `budgetLedgerPath` 只读披露共享预算占位；`process-registry.ts` 残留进程只读扫描（pid+启动时间，不自动杀） | `job-recovery` 15、`job-crash-recovery` 4、`job-sigkill-recovery` 1、`job-recovery-report` 6、`job-residual-process-report` 2、`process-registry` 4、`controlled-command` 14、`execution-env` 33、`ui/behavior/job-outcome` 5 passed | 自动 reaper（有意不做） |
| JT-10 | review | `orchestrator/workspace-lease.ts`：durable 注册表、真实 `git worktree`、同路径写入隔离、patch、父 digest 合并检查、`mergeToParent`（不 commit/不暂存，父区变化即 `workspace_conflict`）、显式 dirty 复制、owner-only release、reconcile；生产 orchestrator 默认 enforcement（Git 自动 worktree；非 Git 仅单一共享写者），显式 opt-out 仍串行；`InProcessBackend` 失败释放 lease/写者槽；`AgentTool` 返回 worktree/lease 与审阅提示；`mergeWorkspaceLease`；可选 subprocess backend（ESM-safe worker、lease 支持、Windows 套件无 skip）；隔离 spawn 的 provider/model/maxBudgetUsd 与 cwd/KC_CWD/permission/budget env/sandboxFailIfNoSandbox 均与父配置绑定；worker config builder 可单测；worker 聚合 provider usage 到 result | `workspace-lease` 19、`in-process-backend` 39、`backend-selection` 3、`backends-subprocess` 15、`subprocess-worker-config` 2、`backends-subprocess-worker` 15、`agent-tool-impl` 1 passed；全量通过 | macOS subprocess/lease 端到端、审阅面板 |
| JT-23 | review | `state/job-retention.ts`（30 天/1GiB、仅删终态、活跃/未决/protected/corrupt 保留、超预算报告）与 `services/job-performance-contract.test.ts`（5 预热+50 样本；p95 contract 0.042ms / outcome 0.028ms）；bench 5+30 实跑（startup p50 2666/p95 3502.6ms；turn p95 0.029/0.039/0.964ms；long(-GC) 0%；ledger fsync p95 8.3ms vs no-fsync 5.208ms）；ratchet 支持按平台基线（回退顶层，无基线平台只记录）；CI `perf` job 跑 bench + ratchet 并上传 artifact | `job-retention` 5、`job-performance-contract` 4、`perf-ratchet` 11 passed；bench + ratchet exit 0 | 真实 Linux/macOS 基线采集、文件字节/活跃 job 披露 |
| JT-22 | review | `test/integration/trusted-job-acceptance.test.ts`：AC-01/02/05/07/10/11，独立文件系统观测；其余 AC 映射到专用套件；`docs/specs/trusted-job-acceptance-report.md` 汇总逐 AC 证据/未验证 lane/gap register | 6 passed + 报告中的全量/包冒烟/bench 证据 | AC-03 真实 sandbox lane、AC-14 跨平台原生矩阵、AC-17 跨平台 bench、live-task |
| JT-24 | review | 本 Spec 与任务清单状态/证据对账；README 无人值守主路径、Trusted Job Runtime 章节、迁移说明与支持矩阵；AGENTS job runtime 边界；repowiki Testing/State-Management/Configuration；四份旧 spec 实施复核注记；验收报告；`test:trusted-job`；`test:artifact`（1152 files / 4.23 MiB）；`check:encoding`（BOM 门禁，CI 接入） | `test:trusted-job` 37 files / 370 passed；`test:artifact` OK；`check:encoding` OK；`test:package` exit 0；`npm test` 全量通过 | Linux/macOS 原生安装验收、live-task 证据 |

**全量回归：** `npm run typecheck` exit 0；`npm run lint` exit 0（0 errors）；`npm test`（完整套件、允许真实子进程/真实 CLI）→ 375 files（375 passed / 0 skipped），5744 tests（**5732 passed / 12 skipped**），exit 0，时长 135s；`npm run test:package` → exit 0（仓库外安装、scripted provider 6 请求完成写/读/undo/交付、只读拒绝 exit 1、native SQLite）。受限沙箱下早期观察到的 `spawn EPERM` 用例已由该次全量运行覆盖并通过。

**行为变更：** `must_change` 作业若净变化为 0（例如把同一作业内的改动全部 undo），现为 `unresolved`/退出 1，而不再仅凭“工具往返成功”判成功。迁移说明由 JT-24 承担。

**门禁状态：** G-core 与 G-lab 均**未达成**。JT-17（真实对照评估）仍 pending；JT-09（父进程 SIGKILL 后 OS 级 reaper）、JT-10（审阅 UI/subprocess backend/完整绑定）、JT-12（live 账单）、JT-23（真实 Linux/macOS 基线）、JT-24（Linux/macOS 原生安装验收/live-task 证据）为部分实现；真实 sandbox/native/live-provider/跨平台 lane 未执行。上述任务只能保持 review，不得改标 verified，也不得据此宣称生产实验收益。

## 13. 实施进展（2026-10-21 Linux 补验轮）

> 环境：Ubuntu 24.04 LTS x86_64；Node v22.22.1；Vitest 4.1.5；真实 `bwrap` 0.9.0 可用。该轮只补验并加固 JT-03/JT-05/JT-06，推进 JT-08/JT-12/JT-13；未调用 live provider，未执行 commit/push/publish。

- **JT-03：** 验证路径继续只经受控命令内核；新增真实 permission engine 用例（protected-path 非交互 ask 拒绝、updatedInput 改写拒绝）、真实 plugin deny 与 bypass 冲突、审批/运行中取消、忽略 abort 的 shell 快速关闭、真实进程树超时后无迟到写入；批准命令支持显式安全 `env`，并在构造期拒绝危险变量。
- **JT-05：** snapshot 对缺失/不可读根目录显式失败；observed write 强制 rehash；pass evidence 仅在 contract revision/workspace digest/environment digest 全匹配时复用；environment digest 绑定批准命令的 command/cwd/timeout/env；`0 passed` 不再冒充 typecheck 成功。
- **JT-06：** 单 prompt 错误/非零退出路径改用 `process.exitCode` 并返回，确保 stdout 与 `JobOutcome` 排空；print/JSON/Ink/子代理聚合共用 outcome 语义。
- **JT-08/JT-12/JT-13：** ledger outcome read+append 串行化；预算同 requestId 不同预占上限拒绝、持久化状态 fail-closed 校验；JobRuntime 关键写失败在任意原状态下均显式降级证据完整性。

详细逐任务命令、pass 数、未验证项与状态保持理由见任务清单 §10。最终回归：`npm run typecheck` exit 0；`npm run lint` exit 0（0 errors）；`npm run test:trusted-job` → 42 files / 427 passed；`npm test` → 381 files passed、5770 passed / 9 skipped、exit 0。真实 `bwrap` 环境下 sandbox/sandbox-isolation/job-required-checks/controlled-command 定向套件均通过。六项状态仍为 `review`；真实 sandbox/native 跨平台、真实项目 runner、live provider/账单未执行，G-core/G-lab 结论不变。

## 14. 2026-10-21 第二轮补验进展

- JT-02：anti-abandonment/read-only exploration intervention 改为 contract-scoped；用户 steer 可修订 active job contract revision，旧 verification evidence 被清空；后续 submit 继承 parentJobId；operator 的 read-only 配置阻止 steer 扩权。`job-steer-revision` 4、`job-intent` 11、`job-contract` 24 通过。
- JT-04：GitTool 的显式 commit 增加 job-owned staged preflight，拒绝用户既有 staged、不可归属路径、`commit -a`/`--amend`/`--no-verify`；Bash/Run 直接 Git mutation 由 job scope 阻断。QueryEngine 在 modify job 开始记录 HEAD/staged/dirty baseline 并写入 checkpoint。真实临时仓库测试 4 passed。
- JT-08/JT-13：verification command 的 running/observed operation 写入 durable ledger；operation 写失败时 outcome 不能声称完整；finalize 首先以 unknown 保留未完成 provider reservation。
- JT-23：Linux startup/turn/long-GC/ledger 基准已写入 per-platform ratchet baseline，复跑 `perf-ratchet --platform linux` OK。
- 外部阻塞不变：live provider/账单、JT-17 live 对照、JT-21 实际 CI、macOS/Windows lane；JT-24 的 Linux package smoke 首次因 npm cache 只读（EROFS）失败，改用可写 cache 后重试超过环境 300s 执行窗口仍未产生结果，未取得通过证据。
- 最终回归：`npm run typecheck` exit 0；`npm run lint` exit 0（0 errors）；`npm run test:trusted-job` 45 files / 449 passed；`npm test` 383 files passed、5786 passed / 9 skipped、exit 0。Linux perf baseline 已写入并复跑 ratchet OK。
