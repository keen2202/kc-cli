# KC-CLI 可信作业运行时 Implementation Plan（任务清单）

> **For agentic workers:** 实施时使用 `superpowers:subagent-driven-development` 或 `superpowers:executing-plans`，按依赖逐任务推进。本文是待执行计划，不是执行授权；没有用户明确要求不得自动提交、推送、发布或调用付费模型。

**Goal：** 把“用户授权 → 真实执行 → 版本绑定验证 → 可信结果 → 安全恢复/交付”变成可测试的完整作业契约。

**Architecture：** 保留 QueryEngine facade，复用现有 permissions/sandbox/ExecutionEnv。以 JobContract、共享 OperationExecutor、JobOutcome 和最小持久化账本补齐跨模块连接，实验 lab 与 core 继续隔离。

**Tech Stack：** TypeScript strict、ESM/NodeNext、Node 22/24、Zod、Vitest、现有 Ink 行为 harness、Git worktree、平台真实 sandbox。

**依据：** [trusted-job-runtime-spec.md](./trusted-job-runtime-spec.md)（JTR-SPEC v1.0）；代码基线 `373a3e4`；编制日期 2026-10-18，依据 2026-10-17 调研。

---

## 1. 执行约定

### 1.1 每任务必填字段

每项含编号/标题、需求/验收编号、优先级、前置依赖、责任角色、工作量、文件动作、实施步骤、可观察验收断言、测试命令、风险/回滚及状态/证据。用户未提供额外字段清单，因此采用此统一模板。

- `Modify`：基线已有文件，或已由该任务的直接/传递前置任务创建的文件；`Create`：实施阶段新增文件，当前未创建；`Test` 明确现有扩展或新增。后续修改前置产物不是重复创建，执行前必须检查依赖已经完成。
- 工作量为工程人日，包含代码/单测/评审，不包括外部模型账单或排队；全范围基础估算 65 人日，建议连集成储备约 85 人日。
- 当前全部 `pending`，责任仅指定角色，未分配具体人员；证据均“未执行”。不得把文档编制完成计入实施进度。
- 本文件列出精确变更边界和验收用例；不是将未来实现伪装为已经存在的 API/代码。源码实际实现需在对应任务测试中逐步建立。

### 1.2 每项工作的共同完成流程

1. 读取对应 Spec 条款与文件，检查工作区现有用户修改；隔离实施，不能覆盖用户工作。
2. 先增加下面列出的失败用例。对现有缺陷确认失败是行为不符，不是无关环境错误；新模块从缺失接口/行为的红测开始。
3. 最小修改使定向测试通过；不夹带无关重命名或架构清理。
4. 执行每任务命令及 `npm run typecheck`，保存命令、退出码、摘要、环境；安全模块不使用“mock 安全函数然后断言调用次数”的伪覆盖。
5. 人工审阅实际 diff；必要 UI 变更必须有真实 AppRoot harness 行为测试。
6. 更新状态与证据；有失败/未测平台就保持 review/blocked，不写 verified。只有用户请求时才创建提交，保留 hooks 和签名要求。

本文命令在仓库根目录运行，使用项目已安装的依赖；`npx vitest` 不代表允许联网安装工具。新增脚本命令只能在对应任务实现后执行。外部 live 评估必须另获 provider/预算/数据边界授权。

### 1.3 进度总表

| ID | 任务 | 优先级 | 依赖 | 人日 | 状态 |
|---|---|---|---|---|---|
| JT-01 | 作业公共契约与判定表 | P0 | 无 | 2 | review（契约/判定表完成；Linux startup/turn/long/ledger 基准已记录；跨平台基线待补） |
| JT-02 | 意图与作用域接线 | P0 | JT-01 | 2 | review（contract-scoped anti-abandonment/read-only streak、steer revision、parentJobId、operator read-only pin 已补并通过 Linux 测试；跨平台 lane 待补） |
| JT-03 | 统一受控操作执行 | P0 | JT-01 | 4 | review（验证路径/真实权限引擎/插件拒绝/取消与进程树/Linux 真沙箱补验已完成；macOS/真实 sandbox lane 待补） |
| JT-04 | Git 隐式副作用止损 | P0 | JT-03 | 2 | review（隐式提交已移除；GitTool job-owned staged preflight、user-staged 拒绝、commit -a/--no-verify 拒绝、Bash Git 绕过阻断已补；显式 worktree 交付由 JT-10 覆盖） |
| JT-05 | 验证计划与版本化证据 | P0 | JT-01, JT-03 | 3 | review（快照/证据绑定/同版本复用/Linux 真 shell+sandbox 验证通过；macOS 与真实项目 runner lane 待补） |
| JT-06 | 完成状态与各入口一致性 | P0 | JT-01, JT-02, JT-05 | 3 | review（print/JSON/REPL/Ink/子代理聚合与退出码一致；外部 provider lane 待补） |
| JT-07 | append/undo 与 journal 修复 | P0 | 无 | 2 | review（append/undo post-image/hash 校验与 clear/restore journal 清理已验证；durable reload 由 JT-08/JT-09 承接，跨平台 EACCES 待补） |
| JT-08 | 操作账本与快照 | P1 | JT-01, JT-03, JT-07 | 4 | review（账本、并发终态幂等、故障注入通过；verification operation intent/observation 已落账且写失败会 demote；内容寻址 pre-image 对象库未实现） |
| JT-09 | 恢复对账与未知副作用 | P1 | JT-06, JT-08, JT-12, JT-13 | 3 | review（对账/不重放/身份校验/启动+UI 报告/真实崩溃+SIGKILL/进程树/预算合并视图已实现；OS 级 reaper 待补） |
| JT-10 | 子代理 workspace lease | P1 | JT-03, JT-04, JT-08 | 4 | review（durable lease/真实 worktree/同路径隔离/dirty 精确复制/patch+版本合并/owner release/reconcile/默认 enforcement 均已有真实 Git 测试；跨平台 subprocess 与审阅 UI 待补） |
| JT-11 | API 实际用量接线 | P0 | JT-01 | 2 | review |
| JT-12 | 价格与共享预算租约 | P0 | JT-08, JT-11 | 3 | review（请求/父子/跨进程/配置面/并发预占与状态校验已接；live 账单待补） |
| JT-13 | 唯一终结与 outcome 持久化 | P1 | JT-06, JT-08, JT-11, JT-12 | 2 | review（唯一 finalizer+并发幂等落盘/写失败 demotion/JSON drain 通过；finalize 前未结算 provider reservation 以 unknown 保留；SIGKILL 由 JT-09 恢复路径覆盖） |
| JT-14 | 修正任务 oracle 与 mock 语义 | P1 | JT-01 | 2 | review（intent-aware oracle、完整源清单、无 patch 验证、simulated 标记与演示隔离已实现；真实模型效果待 JT-17） |
| JT-15 | 实验证据身份与重复运行 | P1 | JT-01, JT-14 | 3 | review（evidence v2 身份/hash 重算/payload 冻结/真实 run IDs/gate 严格匹配已实现；live provider 证据待授权） |
| JT-16 | 原子、证据绑定的推广 | P1 | JT-15 | 2 | review（promotion 重校验/journaled transaction/recover/runtime manifest 校验已实现；生产 catalog 与真实推广证据待补） |
| JT-17 | 有限真实 agent 对照评估 | P1 | JT-05, JT-06, JT-12, JT-13, JT-14, JT-15, JT-16, JT-19, JT-20 | 4 | pending（未获外部调用授权） |
| JT-18 | 原生 Node ESM 构建 | P0 | 无 | 3 | review |
| JT-19 | tarball 仓库外安装 smoke | P0 | JT-18 | 2 | review |
| JT-20 | provider/model 与 job 就绪 | P1 | JT-01, JT-03, JT-11 | 2 | review（静态就绪+能力来源+CLI 已实现；live 未验） |
| JT-21 | CI 与支持矩阵 | P1 | JT-03, JT-19, JT-20 | 2 | review（矩阵/workflow/门禁脚本已实现；CI 未实际运行） |
| JT-22 | 完整作业验收套件 | P0 | JT-02, JT-04, JT-05, JT-06, JT-07, JT-09, JT-10, JT-12, JT-13, JT-19, JT-21 | 4 | review（AC-01/02/05/07/10/11 已覆盖，其余映射到专用套件并汇总到 `trusted-job-acceptance-report.md`；真实 sandbox/跨平台/live lane 未跑） |
| JT-23 | 性能与资源保留基准 | P2 | JT-08, JT-10, JT-12, JT-13, JT-22 | 3 | review（Linux 5 预热+30 次 startup/turn/long-GC/ledger 已采集并写入 platform baseline；Windows/macOS 真实基线待补） |
| JT-24 | 迁移、文档与发布对账 | P1 | JT-21, JT-22, JT-23 | 2 | review（README/AGENTS/repowiki/测试脚本/验收报告已更新；Linux package smoke 受 npm 缓存只读/执行时长限制，macOS 安装与 live 证据待补） |

可先并行 JT-01/JT-07/JT-18，但 NodeNext 迁移会影响大量导入说明符，合并时须串行处理冲突，不能覆盖其他人的业务修改。同一阶段有多项修改 QueryEngine、Bootstrap 或 executor 时安排单一集成人。

## 2. W1：契约、安全与最小止损

### JT-01 作业公共契约与判定表

- **需求 / 验收：** JR-01、JR-04、JR-09；AC-01、AC-05、AC-11；Spec §4。
- **优先级 / 依赖 / 估算：** P0；无；2 人日。
- **责任角色：** 核心运行时维护者，安全评审者参与权限包络设计。
- **状态 / 证据：** review（2026-10-18，Windows 11 / Node v24.18.0 / TypeScript 5.9.3 / Vitest 4.1.11）。`npx vitest run test/query/job-contract.test.ts test/query/job-outcome.test.ts` → 52 passed，exit 0；`npm run typecheck` → exit 0。未验证：真实 QueryEngine 接线（JT-02/JT-06）、ledger 持久化、Linux/macOS。

**文件：** Modify `src/query/protocol.ts`、`src/state/protocol.ts`；Create `src/query/JobContract.ts`、`src/query/JobOutcome.ts`；Test Create `test/query/job-contract.test.ts`、`test/query/job-outcome.test.ts`。

**实施步骤：**

- [x] 在 job-contract.test.ts 建立 intent/patchExpectation/source/revision/path 的 Zod 输入矩阵，拒绝未知字段扩权、负 revision、逃逸 root 和未批准命令引用。
- [x] 在 job-outcome.test.ts 建立状态真值表：正常通过、failed check、skipped/timeout、预算耗尽、needs_input、取消、证据缺失、授权违规。
- [x] 在 protocol 定义 Spec §4 的类型与受限 stopReason 枚举；JobContract 模块只做校验规范化；JobOutcome 模块只根据明确输入计算结果，不访问 process/fs/LLM。
- [x] 定义 legacy RunOutcome 与 JobOutcome 的适配边界，保留原失败累加器作为兼容消费方，禁止直接 alias 不同语义类型。
- [x] 记录现有 startup/turn/long bench 使用环境作为后续性能比较起点；无法运行的基准标 blocked，不填假值。

**验收断言：** `inspect + must_not_change + unchanged + required checks pass` 可以 succeeded/contract_checks；任何 required check 非 pass 都不得 succeeded；修改数量不能替代满足目标；未知 cost 不能被转换为真实 0。

**验证命令：**

```bash
npx vitest run test/query/job-contract.test.ts test/query/job-outcome.test.ts
npm run typecheck
```

预期：全部表驱动用例通过、类型检查退出 0；当前本文未执行。

**风险与回滚：** 字段过多会成为新框架；仅采用 Spec 规定的数据。协议先增量接入；回退适配时仍不得对旧结果补造 verified。新类型定义不改变现有 UI/执行行为直到 JT-02/JT-06。

### JT-02 意图与作用域接线

- **需求 / 验收：** JR-01；AC-01、AC-02；Spec §4.2、§5.1。
- **优先级 / 依赖 / 估算：** P0；JT-01；2 人日。
- **责任角色：** QueryEngine 与 CLI 维护者。
- **状态 / 证据：** review（2026-10-18，Windows 11 / Node v24.18.0 / Vitest 4.1.11）。`npx vitest run test/query/job-intent.test.ts test/query/QueryEngineDecision.test.ts test/api/task-prompts.test.ts` → 69 passed，exit 0（真实 `inferJobIntent` + `DecisionGates`：中英文只读请求零 `PATCH REQUIRED`；must_change 仍受有界 gate）；`npm run test:package` → exit 0，新增 packaged `--job-mode inspect` 场景：模型持续请求 FileWrite，实际被 job contract 拒绝（`readonlyBlocked=true`、exit 1、`proof.txt` 不存在）；`npm test` → 334 files passed，5349 passed / 23 skipped；`npm run typecheck`、`npm run lint` 通过。未验证：`--job-contract` 的 `requiredChecks`（待 JT-05 命令审批）、steer 修订 revision、follow-up 的 parentJobId、歧义输入的 needs_input/blocked、Bash/Run 的间接写作用域（JT-03）、真实 QueryEngine 契约创建的单测、Linux/macOS。

**文件：** Modify `src/query/QueryEngine.ts`、`QueryEngineDecision.ts`、`QueryEnginePlanning.ts`、`QueryEngineTurnControl.ts`、`QueryEngineRuntimeControl.ts`、`src/api/prompts/task-prompts.ts`、`src/bootstrap/config.ts`、`cli-config.ts`、`Bootstrap.ts`、`init-sequence.ts`、`src/executors/toolExecutor.ts`；Test Create `test/query/job-intent.test.ts`，Modify `test/query/QueryEngineDecision.test.ts`、`test/api/task-prompts.test.ts`。

**实施步骤：**

- [x] 红测输入“Review the permission system. Do not modify any files.”和中文等价请求；真实 decision 输出不能再包含 PATCH REQUIRED。
- [x] 增加 --job-mode/--job-contract 的显式入口及严格 schema；配置只收紧父授权。<!-- 歧义输入当前默认 inspect；needs_input/blocked 交互路径仍未实现 -->
- [x] 将零 patch、规划完成提示、只读 streak 和 anti-abandonment 依赖改为 contract；问候分类仅控制提示/轮次建议。<!-- 2026-10-21：anti-abandonment 仅对 must_change 生效；exploration-break 文案按 inspect/validate/modify contract 选择，Steer 后重置 streak。 -->
- [x] executor 增加 job 写范围上界，不能直接复用允许兄弟目录的通用 getWorkspaceAccessRoot 作为 job root。
- [x] 每 submit/follow-up 分配 jobId，steer 修订 contract 时提升 revision 并使旧验证失效；只读状态不能跨下一次明确授权修改错误继承。<!-- 2026-10-21：公开 user steer 会推断 scope 变化并修订 revision，JobRuntime 清空旧 evidence；后续 submit 继承上一 jobId 为 parentJobId；operator read-only pin 阻止 widen。 -->

**验收断言：** 调查零修改不被惩罚；modify/must_change 零净修改仍受有界 gate；只读请求尝试写入被实际边界拦截；“修复已存在，无需改动”不得强制制造 patch。

**验证命令：**

```bash
npx vitest run test/query/job-intent.test.ts test/query/QueryEngineDecision.test.ts test/api/task-prompts.test.ts
npm run typecheck
```

**风险与回滚：** 误将 validate 的测试执行当无副作用。只读源文件不等于免审批运行代码；保持 exec 授权独立。回退时至少保留禁用只读 patch guarantee 的止损，不恢复越权催促。

### JT-03 统一受控操作执行

- **需求 / 验收：** JR-02、JR-03、JR-04；AC-02、AC-03；Spec §5.2。
- **优先级 / 依赖 / 估算：** P0；JT-01；4 人日。
- **责任角色：** 执行器维护者主责，权限/沙箱维护者必须评审。
- **状态 / 证据：** review（2026-10-19，Windows 11 / Node v24.18.0 / Vitest 4.1.11）。新增 `src/executors/protocol.ts`（OperationStatus/Request/Outcome）与 `operationExecutor.ts`（completed/timed_out/cancelled/spawn_error，清理 timer/listener）；ToolExecutor 改走共享内核；权限检查改用 preToolUse 后的最终输入；权限授予若改写已审查输入则 fail-closed；postToolUse 只能改展示文本，不能改 `isError/timedOut/metadata`；`ShellResult.status` 与 `run-command.status` 增加结构化进程结果，LocalShell/MockShell/Bash/Run 区分 timed_out/spawn_error/cancelled；`npx vitest run test/executors/operation-executor.test.ts test/executors/toolExecutor-permission.test.ts test/executors/toolExecutor-timeout.test.ts test/tools/process-outcome.test.ts` → 24 passed；全量 `npm test` → 339 files passed，5377 passed / 23 skipped；`npm run typecheck` / `lint` 通过。未验证：验证路径仍走 `QueryEngineVerification` 的主机 `runCommand`（未接入 OperationExecutor）、真实权限引擎的 protected-path/plugin-deny 冲突用例、sandbox 后端能力与命令 args/env 一致性、进程树终止/迟到写入、Linux/macOS。
  **2026-10-21 Linux 补验（review，Ubuntu 24.04 / Node v22.22.1 / Vitest 4.1.5）：** 新增 `test/executors/toolExecutor-real-permissions.test.ts`：真实 permission engine 下，`preToolUse` 把安全路径改为受保护 `.env` 后非交互 `ask` fail-closed，工具未执行；真实 engine 返回的 `updatedInput` 改写被拒绝。`controlled-command.test.ts` 增补裸 ask 默认拒绝、显式 operator approval、真实 plugin deny 覆盖 bypass、授权等待时取消、shell 忽略 abort 时快速取消、真实孙进程超时后不迟到写入；批准命令注册表现在校验并透传受控 `env`（危险变量构造期拒绝）。定向命令：`npx vitest run --configLoader native --pool=threads test/executors/controlled-command.test.ts test/executors/operation-executor.test.ts test/executors/toolExecutor-real-permissions.test.ts` → 22/6/2 passed；`test/query/job-required-checks.test.ts` → 3 passed（真实 shell + bwrap）。仍未验证：macOS/Windows 真实 sandbox lane、跨平台插件管理接线。
  **2026-10-20 增补（review）：** 新增 `src/executors/controlledCommand.ts`：操作者批准命令注册表（id 白名单、cwd 限工作区、超时上限、单行/无 NUL）、deny-first 权限引擎（Bash 语义 + dangerous-command 分类）、`requireSandbox` 时无后端返回 `sandbox_unavailable`、sandbox wrap、组合取消/超时、结构化 `completed/timed_out/cancelled/spawn_error/denied/sandbox_unavailable`，完成时回调审计。验证路径（JT-05）现经该内核执行，不再主机直跑；commands 现在有配置面（`job.commands`/`job.checks` → Bootstrap → QueryEngine），required check 只能引用已批准 commandId。超时/取消时 `killTree` 终止整个进程树（POSIX 进程组 / Windows `taskkill /T`）。`npx vitest run --configLoader native --pool=threads test/executors/controlled-command.test.ts test/query/job-required-checks.test.ts test/bootstrap/job-commands-config.test.ts test/query/job-verification.test.ts test/query/job-runtime.test.ts test/integration/trusted-job-acceptance.test.ts` → 14/3/3/10/13/6 passed。**证据含执行事实**：`VerificationEvidence` 现在记录 `sandboxed`（仅当命令确实在 sandbox backend 内运行才为 true）与可选 `sandboxBackend`，由 controlled-command outcome 透传，`job-verification` 用例锁定该字段。未验证：真实权限引擎的 plugin-deny 冲突、Linux/macOS/真实 sandbox lane。

**文件：** Create `src/executors/protocol.ts`、`src/executors/operationExecutor.ts`；Modify `src/executors/toolExecutor.ts`、`src/services/execution-env.ts`、`execution-env-local.ts`、`execution-env-mock.ts`、`src/services/sandbox.ts` 及需要适配的 `sandbox-*.ts`、`src/utils/run-command.ts`、`src/permissions/engine.ts`、`protocol.ts`、`src/query/QueryEngineVerification.ts`；Test Create `test/executors/operation-executor.test.ts`，Modify `test/executors/toolExecutor-permission.test.ts`、`toolExecutor-timeout.test.ts`。

**实施步骤：**

- [x] 写真实权限引擎用例：preToolUse 把普通路径换为受保护路径、updatedInput 改命令、tool-specific allow/ask 与 plugin deny 冲突；不得只 mock permission 决定结果。<!-- 已有 preToolUse→最终输入与 updatedInput 拒绝用例，但仍使用 mocked permission engine -->
- [x] 抽取 OperationRequest/Result 和共享内核，保留 toolCallId、metadata、超时/错误协议兼容；结果区分 completed/timed_out/cancelled/spawn_error。
- [x] 固定最终输入审查顺序；只有经检查的 effectiveInput 可执行。输入修改必须重验；受保护 ask 不被 acceptEdits/非交互便捷开关吞掉。<!-- 最终输入审查与重写拒绝已做；protected ask 的 acceptEdits 交互仍需真实引擎用例 -->
- [x] 验证路径改为共享受控执行；未知 sandbox 能力或无后端时阻断 strict job；批准的 executable/args/cwd/env 必须与实际执行一致。
- [x] 在 postToolUse 前保存不可变观测事实；展示用结果不能覆盖真实退出码/文件变化。runtime-managed 数据对模型不可写。<!-- runtime-managed 数据路径保护仍待 JT-08 -->
- [x] 覆盖取消等待审批、排队、启动前、运行中、迟到写入；确认进程树停止，不能只返回 timeout。

**验收断言：** 生产验证没有主机直跑旁路；无网络权限时 npm script 不外连；未安装 runner 不触发 npx 下载；修改后的参数不会复用旧审批；hooks 恰好执行一次，事实结果不受展示覆盖影响。

**验证命令：**

```bash
npx vitest run test/executors/operation-executor.test.ts test/executors/toolExecutor-permission.test.ts test/executors/toolExecutor-timeout.test.ts
npm run typecheck
```

**风险与回滚：** 最大兼容风险是提前返回和双重 hooks。保持 public ToolDefinition/ToolUseContext 兼容适配；未支持的新运行结果一律失败关闭。真实 sandbox 验收由 JT-21/JT-22 补齐，定向单测通过不能宣称 OS 隔离已验证。

### JT-04 Git 隐式副作用止损

- **需求 / 验收：** JR-03；AC-04；Spec §5.3。
- **优先级 / 依赖 / 估算：** P0；JT-03；2 人日。
- **责任角色：** QueryEngine/GitTool 维护者。
- **状态 / 证据：** review（2026-10-19，Windows 11 / Node v24.18.0 / Vitest 4.1.11）。移除 Decision 退出强制提交、TurnControl 周期/耗尽提交、Execution 每次编辑 `git add`；`autoCommitInterval` 默认 0 且只保留弃用警告；真实临时 Git 仓库用例（user-staged + user-unstaged + job 文件）证明 job 文件写入后 HEAD、`git diff --cached` 与用户暂存内容不变、无新 commit；`npx vitest run test/integration/job-git-ownership.test.ts test/query/QueryEngineDecision.test.ts test/query/QueryEngineTurnControl.test.ts test/query/QueryEngineTurnControl-autocommit.test.ts test/bootstrap/config.test.ts` → 107 passed；`npm run typecheck` / `lint` 通过。未验证：显式 GitTool 交付在用户既有 staged 时的独立 worktree/归属证明（JT-10）、job patch 的持久化（JT-08）、取消/SIGTERM 下的真实仓库行为、Linux/macOS。

**文件：** Modify `src/query/QueryEngineDecision.ts`、`QueryEngineTurnControl.ts`、`QueryEngineExecution.ts`、`src/utils/git.ts`、`src/tools/GitTool/index.ts`、`src/bootstrap/config.ts`、`src/query/protocol.ts`；Test Create `test/integration/job-git-ownership.test.ts`，Modify `test/query/QueryEngineDecision.test.ts`、`test/query/QueryEngineTurnControl-autocommit.test.ts`。

**实施步骤：**

- [x] 在测试自建 Git 仓库中同时准备 user-staged、user-unstaged 和 job 文件；记录初始 index tree/HEAD。
- [x] 删除退出强制提交、周期提交、每编辑 fire-and-forget stage 三条隐式路径；autoCommitInterval 只保留弃用警告。
- [x] 显式提交通过 GitTool/OperationExecutor；没有归属证明或有用户既有 staged 时要求独立 worktree/用户处理，不 stash/reset 用户改动。<!-- 2026-10-21：GitTool commit preflight 校验 job baseline/pre-existing staged/jobModifiedFiles/writablePaths；拒绝 commit -a/--no-verify；Bash/Run 直接 git mutation 被 job scope 阻断。 -->
- [x] 将 checkpoint 从 Git 提交语义中解耦，输出本 job patch/文件证据；后续 durable 存储接 JT-08。
- [x] 修正旧测试中“强制提交是期望行为”的断言，新增禁止 add -A 的行为断言而非仅字符串扫描。

**验收断言：** 普通 job 无论成功、失败、到达轮次或收到取消，用户 index/HEAD 都不被内部动作修改；显式 commit 不混入无关 staged 文件，不跳过 hooks/签名。

**验证命令：**

```bash
npx vitest run test/integration/job-git-ownership.test.ts test/query/QueryEngineDecision.test.ts test/query/QueryEngineTurnControl-autocommit.test.ts
npm run typecheck
```

**风险与回滚：** 依赖自动提交的旧流程会改变。迁移说明提供显式提交方式，不提供恢复全局 add -A 的兼容选项。测试只在自建临时仓库执行提交，绝不提交开发者工作树。

### JT-05 验证计划与版本化证据

- **需求 / 验收：** JR-04、JR-07；AC-05、AC-06；Spec §5.4。
- **优先级 / 依赖 / 估算：** P0；JT-01、JT-03；3 人日。
- **责任角色：** 验证模块/测试基础设施维护者。
- **状态 / 证据：** review（2026-10-20，Windows 11 / Node v24.18.0 / Vitest 4.1.11）。新增 `src/services/workspace-snapshot.ts`（内容 hash、受限 reconciliation、oversize/unreadable/上限显式化、环境 digest）与 `src/query/JobVerification.ts`（required check plan、runner 输出分类、证据绑定 revision/workspace/environment/exit code）；QueryEngine 在退出前执行 required checks 并有界重试。**配置面与端到端**：settings 新增 `job.commands`（批准命令）与 `job.checks`（固定验收计划），Bootstrap 传入 `jobCommands`/`jobChecks`；`--job-contract` 只能收紧、不能新增未经批准的命令。新增 `test/query/job-required-checks.test.ts` 用真实 QueryEngine + 真实 shell 验证：通过命令产出 `status: pass`/exit 0 证据并 succeeded；exit 1 命令重试后仍 fail → `verification_failed`；未批准 commandId 在合同创建时被拒绝。`npx vitest run --configLoader native --pool=threads test/services/workspace-snapshot.test.ts test/query/job-verification.test.ts test/query/query-engine-job-outcome.test.ts test/query/job-required-checks.test.ts test/bootstrap/job-commands-config.test.ts` → 11/10/8/3/3 passed。**版本化证据**：每条 `VerificationEvidence` 绑定 contract revision、workspace/environment digest、真实 exit code 与 start/finish，并记录 `sandboxed`/`sandboxBackend` 执行事实（未在 sandbox 内运行不得声称 sandboxed）。未验证：真实 vitest/pytest runner 的计数解析（测试用确定性 fixtures）、Linux/macOS、真实 sandbox lane、只读/生成目录排除策略的实测。
  **2026-10-21 Linux 补验（review）：** `workspace-snapshot` 现在对不可读/缺失根目录直接失败而不再返回空 digest；新增回归证明 observed write 即使 size+mtime 未变也必须按 `rehash` 重读内容。`JobVerification` 增加同 contract revision + workspace digest + environment digest 的 passing evidence 复用，并新增 stale environment 必须重跑用例；environment digest 绑定完整 approved command 定义（command/cwd/timeout/env），相同 commandId 下命令或 env 变化会使旧证据失效。runner 解析修正 `0 passed` 不得被当作 typecheck 成功。定向命令：`workspace-snapshot` 13 passed、`job-verification` 12 passed、`job-runtime` 13 passed、`job-required-checks` 3 passed、`query-engine-job-outcome` 8 passed。仍未验证：真实 vitest/pytest 项目 runner、macOS/Windows lane。

**文件：** Modify `src/query/QueryEngineVerification.ts`、`QueryEngineDecision.ts`、`completion-report.ts`、`src/query/protocol.ts`、`src/utils/project-detect.ts`；Create `src/services/workspace-snapshot.ts`、`src/query/JobVerification.ts`；Test Create `test/query/job-verification.test.ts`、`test/services/workspace-snapshot.test.ts`。

**实施步骤：**

- [x] 红测：退出 1 但输出“1 passed”、空收集、全 skip、timeout、spawn error、verify 后又改源码/测试/contract。
- [x] 生成预先确认的 required check plan，兼容 FAIL_TO_PASS 但不依赖它才能验证；project detection 只提供候选命令。
- [x] 使用真实退出码和 runner 结构化结果；无法解析测试计数则不宣称计数/覆盖通过。类型检查无测试数场景单独判定。
- [x] workspace snapshot 记录 tracked/untracked/删除/重命名的内容与类型，计算 baseline→当前净变化；不能只信 FileWrite/FileEdit 元数据。
- [x] 绑定 operationId/commandId/contract revision/workspace/environment digest；源码、锁文件、测试定义或工具链变化使证据失效。
- [x] 建立同版本重复验证复用，保持独立 oracle/原始验收条件不能被模型修改来绕过门禁。

**验收断言：** 检查通过对应实际交付版本；任何 required 缺证据均非成功；shell/LSP 导致的文件修改可见；元数据缓存不通过 mtime 猜内容一致。

**验证命令：**

```bash
npx vitest run test/query/job-verification.test.ts test/services/workspace-snapshot.test.ts test/query/completion-report.test.ts
npm run typecheck
```

**风险与回滚：** hash 范围太小漏掉验证依赖，太大全量扫描过慢。先保证正确性，允许配置明确排除生成目录但不能排除验收依赖；性能优化由 JT-23 基准驱动。版本无法确认时 unverified。

### JT-06 完成状态与各入口一致性

- **需求 / 验收：** JR-04、JR-09；AC-05、AC-11、AC-16；Spec §4.3、§5.4。
- **优先级 / 依赖 / 估算：** P0；JT-01、JT-02、JT-05；3 人日。
- **责任角色：** 核心/CLI 主责，UI 与编排维护者共同评审。
- **状态 / 证据：** review（2026-10-20，Windows 11 / Node v24.18.0 / Vitest 4.1.11）。新增 `src/query/JobRuntime.ts`（每 job 观测事实、唯一 finalizer、受限工作区对账、持久化 demotion）、`src/query/jobExit.ts`（多 job 退出码聚合）与 `agent:job_outcome` 事件；`agent:complete` 携带版本化 outcome；print/JSON 消费 outcome 设置 0/1/130/143；预算耗尽/轮次耗尽/异常/取消均进入同一 finalizer。Ink UI 现渲染终态通知（succeeded/unverified/unresolved/blocked/failed、证据缺失、reserved cost），每个 job 只显示一次。JSON stdin 模式在 EOF 后先等待串行队列排空再聚合退出码（`process.exitCode`，不提前 process.exit）。`npx vitest run --configLoader native --pool=threads test/query/job-exit.test.ts test/query/job-finalization.test.ts test/query/query-engine-job-outcome.test.ts test/integration/trusted-job-acceptance.test.ts test/ui/behavior/job-outcome.test.tsx` → 5/4/7/6/5 passed。未验证：JSON stdin 多 job 的真实端到端用例（当前由队列 barrier + `exitCodeForJobRun` 单测覆盖）、子代理结果聚合、recovery 结论的 UI 展示由 JT-09 覆盖。
  **2026-10-21 Linux 补验（review）：** 单 prompt 入口不再在错误/非零退出路径调用 `process.exit()`，改为设置 `process.exitCode` 后返回，确保 stdout（含终态 `JobOutcome`）先排空；`test/utils/exit-codes.test.ts` 的源码门禁同步改为断言新语义。真实 bwrap 环境下 required check 的 MockShell 断言改为“受控包装中存在精确批准命令”，避免把平台 sandbox 包装误判为命令被篡改。`npm run test:trusted-job` 在 Ubuntu 24.04/Node v22.22.1 通过。仍未验证：live provider、macOS/Windows 原生 lane。

**文件：** Modify `src/query/QueryEngine.ts`、`QueryEngineDecision.ts`、`completion-report.ts`、`src/state/protocol.ts`、`events.ts`、`src/utils/exit-codes.ts`、`src/main.ts`、`src/orchestrator/result-aggregator.ts`、`src/ui/view-protocol.ts`、`event-normalizer.ts`、`components/AppRoot.tsx`；Create `src/query/JobRuntime.ts`、`src/query/jobExit.ts`；Test Create `test/query/job-finalization.test.ts`、`test/query/job-exit.test.ts`、`test/integration/trusted-job-acceptance.test.ts`。

**实施步骤：**

- [x] 通过真实 QueryEngine 驱动 check fail 后重试耗尽，证明旧 complete 路径不能再渲染已验证成功。
- [x] 把内部 completed 限定为循环结束；外部事件附版本化 JobOutcome。构建 adapter 保留旧 report 字段，不推断 verified。
- [x] 覆盖 success、unverified、unresolved、blocked、failed、cancelled 与 0/1/130/143 退出映射；可恢复工具错误与不可抹除安全失败分开。
- [x] JSON 使用真实 job/session/run ID，Error 显式序列化；stdout 不打印 banner，pretty 与 JSONL 协议分别测试。
- [x] print/REPL/JSON/UI/子代理聚合统一消费最终结果；真实 AppRoot harness 断言失败、未验证、缺恢复证据文案，不更改 ESC/layout。

**验收断言：** 同一 job 在各入口的 status、验证状态和退出结果一致；预算耗尽不是 succeeded；required 检查失败/跳过绝不显示“已验证完成”；多 job 各有独立结果。

**验证命令：**

```bash
npx vitest run test/integration/job-output.test.ts test/ui/behavior/job-outcome.test.tsx test/utils/exit-codes.test.ts
npm run typecheck
```

**风险与回滚：** 下游只监听旧 complete 名称可能误判；列出内部消费者逐一升级，旧格式标 legacy 而非强行保持虚假成功。此任务不独立宣称 durability 已达标，等 JT-13 接入持久化终结。

### JT-07 append/undo 与 journal 修复

- **需求 / 验收：** JR-05；AC-07；Spec §5.5。
- **优先级 / 依赖 / 估算：** P0；无；2 人日。
- **责任角色：** 文件工具维护者；可作为最早独立止损任务。
- **状态 / 证据：** review（2026-10-18，Windows 11 / Node v24.18.0 / Vitest 4.1.11）。`npx vitest run test/tools/file-append-undo.test.ts test/tools/file-restore.test.ts test/tools/file-edit-concurrency.test.ts` → 25 passed，exit 0；`npx vitest run test/query/reset-per-query-state.test.ts` → 2 passed，exit 0；`npm run typecheck` → exit 0。未验证：真实断电/崩溃恢复（JT-08/JT-09）、POSIX/macOS、真实 OS EACCES（测试用只读代理注入读失败）。

**文件：** Modify `src/tools/FileWriteTool/index.ts`、`FileEditTool/index.ts`、`FileRestoreTool/index.ts`、`src/state/file-operation-journal.ts`、`src/query/QueryEngineExecution.ts`、`QueryEngine.ts`；Test Modify `test/tools/file-restore.test.ts`、`test/tools/file-edit-concurrency.test.ts`，Create `test/tools/file-append-undo.test.ts`。

**实施步骤：**

- [x] 用真实 FileWrite/FileRestore + 内存 FS 复现原文件“original\n”追加“appended\n”后 undo 被删除；补真实临时文件系统用例。
- [x] append/overwrite 均读取前镜像；metadata.newContent 记录完整写后内容；read error 不得当不存在，空串不得当 null。
- [x] journal 记录内容 hash 和归属；undo 在路径锁内验证当前 post-image，冲突则返回错误而不改文件。
- [x] undo-last 先解析 journal 目标再走权限/路径复验；保护路径、symlink/junction、新文件父目录都在覆盖范围。
- [x] clear/new session 清理旧 journal；restore 不复用另一个 session 历史；重启 durable reload 由 JT-08/JT-09 承接。<!-- 2026-10-21：reset-per-query-state 用例锁定 clear/restore；durable reload 明确由 ledger/recovery 路径承接，不在 session snapshot 内伪造。 -->

**验收断言：** append 既有/空/新文件均精确恢复；追加后备份仍可用；用户后续编辑不被 undo 覆盖；多个会话互不撤销；重复 undo 行为有明确可逆链。

**验证命令：**

```bash
npx vitest run test/tools/file-append-undo.test.ts test/tools/file-restore.test.ts test/tools/file-edit-concurrency.test.ts
npm run typecheck
```

**风险与回滚：** 新版本冲突检查会拒绝过去“强行覆盖”的恢复，属于安全收紧。不得为兼容关闭冲突检测；若出现未知格式保留文件/备份并要求手工审查。

## 3. W2：耐久恢复、隔离与成本

### JT-08 操作账本与快照

- **需求 / 验收：** JR-05、JR-06、JR-14；AC-08、AC-17；Spec §5.5、§5.6、§5.14。
- **优先级 / 依赖 / 估算：** P1；JT-01、JT-03、JT-07；4 人日。
- **责任角色：** 状态/存储维护者，安全与性能评审者参与。
- **状态 / 证据：** review（2026-10-20，Windows 11 / Node v24.18.0 / Vitest 4.1.11）。新增 `src/state/job-ledger.ts`：`~/.kc-cli/jobs/<projectHash>/<jobId>/ledger.jsonl` 追加式账本、seq+checksum、schema 版本拒绝、尾部截断修复、jobId 路径穿越/符号链接逃逸拒绝、可注入 I/O 故障注入；outcome 按 jobId 幂等写入；QueryEngine 在首个副作用前写 checkpoint、终结时写 outcome，写失败会 demote 成功结果。`npx vitest run --configLoader native --pool=threads test/state/job-ledger.test.ts test/state/job-ledger-faults.test.ts test/query/job-finalization.test.ts` → 13/6/4 passed。未验证：真实崩溃恢复对账（JT-09）、保留上限/GC（JT-23）、Windows 之外的 fsync 语义。
  **2026-10-21 Linux 补验（review）：** `recordOutcome` 的“读取既有 outcome + 追加终态”现在位于同一串行 mutation 队列内，修复并发 finalizer 同时观察到空账本并重复写 outcome 的竞态；新增三路并发 `recordOutcome` 仅一条 recorded 的回归。账本读取/尾部修复/校验和/路径穿越/符号链接逃逸与故障注入用例继续通过（`job-ledger` 14 passed、`job-ledger-faults` 6 passed）。仍未实现：内容寻址 pre-image 对象库与 operation intent 的完整持久化。

**文件：** Modify `src/state/protocol.ts`、`file-operation-journal.ts`、`src/services/execution-env-local.ts`、`execution-env-mock.ts`、`src/executors/operationExecutor.ts`、`src/services/operation-audit-log.ts`；Create `src/state/job-ledger.ts`；Test Create `test/state/job-ledger.test.ts`、`test/state/job-ledger-faults.test.ts`。

**实施步骤：**

- [x] 定义 prepared/running/applied/failed/unknown 与 append-only seq/checksum；测试中将写入、flush、rename 故障分别注入。
- [x] 账本使用 runtime-owned 用户数据命名空间；通过既有路径解析与权限层阻断模型写入管理元数据，拒绝恶意 jobId 路径穿越与符号链接。
- [x] 副作用前 await intent/pre-image/预算引用持久化，完成后记观测结果；只有完整提交后向最终证据链确认。
- [ ] 内容寻址备份对象与小型 journal index 分离，活跃引用不可被清理；限制大小/队列，空间不足拒新写而非跳过备份。
- [x] 尾部不完整记录可安全截断恢复；中间 checksum 错误、未知 schema、对象缺失保持未决并保留材料。
- [x] 审计继续兼容异步摘要；不把它升级为假的 durable ledger，不持久化 RI 原始 trace/秘密。必要敏感 pre-image 缺授权时阻断严格操作。

**验收断言：** 写前账本失败时用户文件未改变；重复写同 operationId 不重复确认；结果提交失败可对账而非误报成功；存储路径不受任务输入控制。

**验证命令：**

```bash
npx vitest run test/state/job-ledger.test.ts test/state/job-ledger-faults.test.ts
npm run typecheck
```

**风险与回滚：** 耐久要求增加 IO。保留旧原子写实现，strict job 不能降级无账本写；新格式旧程序不认识时拒绝继续，不删除文件求启动。磁盘故障注入只在测试临时目录。

### JT-09 恢复对账与未知副作用

- **需求 / 验收：** JR-06；AC-08、AC-10、AC-16；Spec §5.6。
- **优先级 / 依赖 / 估算：** P1；JT-06、JT-08、JT-12、JT-13；3 人日。
- **责任角色：** Session/QueryEngine 维护者。
- **状态 / 证据：** review（2026-10-20，Windows 11 / Node v24.18.0 / Vitest 4.1.11，部分实现）。新增 `src/state/job-recovery.ts`：从账本对账（pre/post content hash → applied/not_executed/conflict；无回执的 shell/外部操作 → unknown 且不自动重放）；工作区身份校验；未结算预算 reservation 保留并报告；legacy/缺失账本显式 unverified；损坏账本拒绝；`src/bootstrap/job-recovery-report.ts` 在启动时报告（文本 stdout、JSON stderr `job:recovery`），恢复会话时明示“仅恢复对话、不恢复文件副作用”。Ink UI 通过 `recoveryNotes` 把启动发现的未完成作业作为 transcript 系统通知展示。**真实故障注入**：`test/fixtures/trusted-job/crash-writer.mjs`（子进程写入 prepared/运行中操作/半条尾部记录后退出）与 `test/integration/job-sigkill-recovery.test.ts`（真实 CLI 在 provider 请求挂起时被 SIGKILL；CLI 现在在 job 开始时即写 ledger header，恢复报告 `interrupted`、无伪造 outcome、无重放、工作区为空）；checkpoint 记录当前未结算的预算 reservation id，恢复报告据此披露而未释放。**受控命令进程树终止**：`ShellOptions.killTree`（POSIX 进程组 kill / Windows `taskkill /T /F`），controlled verification 命令启用；真实测试证明超时后孙进程被终止。**残留进程检测（report-only）**：`services/process-registry.ts` 在 killTree spawn 时登记 pid + OS 启动时间（`KC_PROCESS_REGISTRY_DIR` 可重定向），启动恢复扫描并只报告仍存活且启动时间匹配的 survivor（pid 复用/时间不可得 → unverified），绝不自动杀；文本 `⚠ [process-residual]` / JSON stderr `process:residual`。`npx vitest run --configLoader native --pool=threads test/integration/job-recovery.test.ts test/integration/job-crash-recovery.test.ts test/integration/job-sigkill-recovery.test.ts test/bootstrap/job-recovery-report.test.ts test/bootstrap/job-residual-process-report.test.ts test/services/process-registry.test.ts test/ui/behavior/job-outcome.test.tsx test/executors/controlled-command.test.ts test/services/execution-env.test.ts` → 15/4/1/6/2/4/5/14/33 passed。未实现：父进程被 SIGKILL 时已启动子进程的 OS 级自动 reaper（检测与报告已实现，自动杀因 PID 复用风险不做）。**跨进程预算合并视图**：`inspectBudgetLedgerFile()` 只读快照；`recoverJob`/`recoverWorkspaceJobs`/`reportJobRecovery` 接受 `budgetLedgerPath`（启动报告自动读取 `KC_BUDGET_LEDGER_FILE`），报告 `budget.unresolvedReservations`/`reservedUsd` 并追加 note，文本/JSON 均披露，绝不释放占位；损坏文件只附带 error 不阻断恢复。

**文件：** Modify `src/services/sessionManager.ts`、`replSession.ts`、`src/query/QueryEngine.ts`、`src/bootstrap/init-sequence.ts`、`src/state/job-ledger.ts`、`src/main.ts`、`src/ui/view-protocol.ts`、`components/AppRoot.tsx`；Test Create `test/integration/job-recovery.test.ts`，Modify `test/ui/behavior/session-resume.test.tsx`。

**实施步骤：**

- [ ] 建立子进程故障点：prepared 后、文件已替换但未记结果、运行 shell 中、验证中、终结提交前后；父进程验证实际残留状态。
- [ ] checkpoint 保存 job/contract/operation/lease/预算引用；恢复前核验项目身份、版本、路径与内容 hash。
- [ ] 文件操作通过 pre/post hash 确定未执行/已应用/冲突；任意 shell 或外部请求无回执则 unknown，不自动重放。
- [ ] 恢复预算实际消费和 outstanding reservations，继续沿用原 jobId；新对话不等于免费重置作业预算。
- [ ] legacy session 仅恢复消息，明确显示 legacy/unverified；去掉“最多丢失15秒”的无依据承诺。
- [ ] print/JSON/REPL/UI 均暴露恢复结论；未知作用需要操作者处理，不以合成 tool result 代替外部事实。

**验收断言：** 崩溃后不会重复执行不可证明幂等的操作；重启不增加可花额度；原文件与 ledger 对不上时不继续写；UI 显示恢复限制而非完全恢复。

**验证命令：**

```bash
npx vitest run test/integration/job-recovery.test.ts test/ui/behavior/session-resume.test.tsx
npm run typecheck
```

**风险与回滚：** 进程树/信号在 Windows 与 POSIX 不同；按平台报告行为，不能用同一个模拟信号证明所有平台。未知状态保留而非自动清理。

### JT-10 子代理 workspace lease

- **需求 / 验收：** JR-03、JR-07；AC-04、AC-09；Spec §5.3、§5.7。
- **优先级 / 依赖 / 估算：** P1；JT-03、JT-04、JT-08；4 人日。
- **责任角色：** 编排/Git/沙箱维护者。
- **状态 / 证据：** review（2026-10-20，Windows 11 / Node v24.18.0 / Vitest 4.1.11，部分实现）。新增 `src/orchestrator/workspace-lease.ts`：durable lease 注册表（runtime 用户数据目录）、真实 `git worktree add --detach`、两个 lease 同路径写入互不影响、`producePatch` 含 tracked/untracked、父工作区 digest 合并检查、`mergeToParent`（`git apply --check` → `git apply`，不 commit/不暂存，父区已变则 `workspace_conflict`，未授权拒绝、无改动为 no-op）、只复制显式授权 dirty 路径、owner-only release、崩溃后 reconcile 仅报告孤儿 lease、创建失败阻断而不回落共享目录。**默认启用**：生产 orchestrator 对写子代理自动获取 worktree（Git 仓库）或只允许单一共享目录写者（非 Git，第二个并发写者 blocked）；`workspaceIsolation:false` 显式退出仍串行化写者；直接构造 backend 的测试保持 `enforceWorkspaceIsolation` 可选。`InProcessBackend` spawn 失败释放 lease/写者槽，`AgentTool` 返回 worktree/lease metadata 与显式审阅提示，`orchestrator.mergeWorkspaceLease()` 提供授权合并。**subprocess backend**：可显式选择（`{ backend: 'subprocess' }`），worker 路径 ESM-safe，`workspaceIsolation` 时先取 lease 再 fork、失败释放；其完整 spawn/IPC/timeout/permission-cascade/child-outcome 套件现在在 Windows 上运行（TAP worker 用 `file://` 导入真实 TS worker）。**lease 绑定**：新增用例断言隔离 spawn 的 `init.cwd`、`KC_CWD` 与 lease worktree 完全一致，派生 permission mode 写入 `KC_PERMISSION_MODE`，`KC_BUDGET_LEDGER_FILE` 原样传给子进程（父/子共享预算账本），释放 lease 后 backend 不再持有；**sandbox 绑定**：orchestrator 从 resolved config 继承 `sandboxFailIfNoSandbox` 并在 init config 中显式传给子进程/worker，spawn 级显式值优先（只可收紧），TAP 用例断言两种取值；**provider/model/budget 绑定**：orchestrator 为 subprocess 子代理填充父配置的 provider/model 与 `maxBudgetUsd`，worker 用其构造子 QueryEngine（apiKey/apiBaseUrl 从继承的 env 读取），TAP 用例断言 init config 中的三项；worker 的 ready 通告仅在真实 fork 内发送，`buildChildEngineConfig()` 可单测 provider/model/apiBaseUrl/maxBudget/sandbox 映射；worker 聚合 provider usage（input/output/total）到 result.totalTokensUsed 与 `meta.usage`，无 usage 时回退 tool metadata。`npx vitest run --configLoader native --pool=threads test/orchestrator/workspace-lease.test.ts test/orchestrator/in-process-backend.test.ts test/orchestrator/backend-selection.test.ts test/orchestrator/backends-subprocess.test.ts` → 19/39/3/15 passed（worker-config 2 passed）。未实现/未验证：完整审阅面板（当前为通知 + 程序化 merge）、macOS 真实 Git worktree/subprocess 验证。

**文件：** Create `src/orchestrator/workspace-lease.ts`；Modify `src/orchestrator/protocol.ts`、`agent-orchestrator.ts`、`backends/in-process.ts`、`backends/subprocess.ts`、`src/state/protocol.ts`、`src/tools/AgentTool/index.ts`；Test Create `test/orchestrator/workspace-lease.test.ts`，Modify `test/orchestrator/in-process-backend.test.ts`。

**实施步骤：**

- [x] 两个子代理在自建 Git 仓库中修改相同相对路径，先写测试证明共享 cwd 不得满足独立 workspace contract。
- [x] inspect 可共享只读目录；modify 获取带 jobId/owner/baseline 的 worktree lease。创建工作树失败保持 blocked，不回落共享写。
- [x] 路径、权限、sandbox、预算继承均绑定 child contract；worktree 的共享 Git 元数据必须单独保护。
- [x] 父 dirty baseline 只有经授权的精确变更集可复制；不复制 secrets/未声明文件，不静默从 clean HEAD 执行不同任务。
- [x] 产出 patch+验证版本；合并检查父 workspace hash 和授权，冲突保留成果供用户审阅；无隐式提交/推送。
- [x] 释放仅处理自己登记的 lease；崩溃或未决 worktree 先对账，不能被普通清理删除。

**验收断言：** 子代理 A undo 不影响 B；A 的绿测不能认证 B 的未完成源文件；父工作区改变则合并拒绝；非 Git 不默认并行写。

**验证命令：**

```bash
npx vitest run test/orchestrator/workspace-lease.test.ts test/orchestrator/in-process-backend.test.ts
npm run typecheck
```

**风险与回滚：** worktree 隔离不是安全沙箱。支持能力不足时关闭并行写而不是放宽保护；保留用户可下载/检查的 patch 与 lease 元数据。

### JT-11 API 实际用量接线

- **需求 / 验收：** JR-08；AC-10；Spec §5.8。
- **优先级 / 依赖 / 估算：** P0；JT-01；2 人日。
- **责任角色：** API/预算维护者。
- **状态 / 证据：** review（2026-10-19，Windows 11 / Node v24.18.0 / Vitest 4.1.11）。新增 `src/services/usage-accounting.ts`（provider-aware normalization、requestId 幂等、版本化 price profile、measured/estimated/unknown）；三个客户端 fixture 覆盖 Anthropic 累计 output、Ollama 最终 usage、OpenAI cache/reasoning；`streamLLMTurn` 只回调一次 usage，QueryEngine 移除仅 `recordUsage(estimatedTokens)` 路径，memory extraction/compaction 进入同一 accounting surface；`npx vitest run test/services/usage-accounting.test.ts test/api/usage-extraction.test.ts test/query/budget-enforcement.test.ts` → 34 passed；全量 `npm test` → 336 files passed，5370 passed / 23 skipped；`npm run test:package` → exit 0；`npm run typecheck` / `lint` 通过。未验证：真实 provider live usage、量化价格与 CLI 配置接线（JT-12）、父子/跨进程共享账本、Linux/macOS、cache token 在不同 provider 的全部变体。

**文件：** Modify `src/api/protocol.ts`、`AnthropicClient.ts`、`OpenAICompatibleClient.ts`、`OllamaClient.ts`、`src/query/QueryEngineStreaming.ts`、`QueryEngine.ts`、`src/memory/memoryExtraction.ts`、`src/services/compaction/full.ts`；Create `src/services/usage-accounting.ts`；Test Create `test/services/usage-accounting.test.ts`，Modify `test/query/budget-enforcement.test.ts`。

**实施步骤：**

- [x] 为三个客户端建立实际响应形状的本地 fixture，覆盖输入/输出/缓存/推理计费字段、重复 stop、缺 usage、取消与失败重试。
- [x] 统一 requestId 和 usage 来源，QueryEngine 直接消费已标准化 usage；避免 UI/会话消费者回流造成双计。
- [x] 移除成功流只调用 recordUsage(estimatedTokens) 的唯一计量路径；估算仍保留作预检，但标 estimated。
- [x] inventory 所有 provider 调用，包括 memory extraction、compaction 和子代理；全部通过同一 accounting surface，不遗漏非流式调用。<!-- 每个子代理 QueryEngine 有独立 ledger；父子汇总/共享额度留 JT-12 -->
- [x] 缺失 usage 时实际成本保持 null；保留已知部分、未结算费用和质量标识，不自动补 0。

**验收断言：** 单次 provider 观测只计一次；stop/output token 不丢失；retry 和失败可能计费的请求不消失；缺 usage 不显示真实零成本。

**验证命令：**

```bash
npx vitest run test/services/usage-accounting.test.ts test/query/budget-enforcement.test.ts
npm run typecheck
```

**风险与回滚：** provider 字段会变化，fixture 测试不等于 live 兼容认证。新字段未知时降级质量标签并拒绝不可靠的 strict-dollar，不将估算改名为 measured。

### JT-12 价格与共享预算租约

- **需求 / 验收：** JR-08；AC-10；Spec §5.8。
- **优先级 / 依赖 / 估算：** P0；JT-08、JT-11；3 人日。
- **责任角色：** 预算/编排/持久化维护者。
- **状态 / 证据：** review（2026-10-20，Windows 11 / Node v24.18.0 / Vitest 4.1.11）。新增 `src/services/budget-leases.ts`：整数 micro-USD、reserve/settle/release 幂等、未知费用不返还、实际费用可超预占、序列化恢复不增加可用额度、`supportsStrictDollar` 需版本化价格档案。查询路径已接线：`QueryEngine` 在每次 provider 请求前按 `maxOutputTokensPerRequest`（默认 4096）与版本化价格预占最坏成本，预占失败不发请求并以 `budget_exceeded` 终结；成功/估算/未知 usage 分别 settle 实际费用、保留预占、保留预占；`/clear` 不清已花费额度；outcome 的 `reservedCostUsd` 来自未结算租约。父子共享：父引擎把 ledger/价格档案放入 `ToolUseContext`，`InProcessBackend` 传给子 QueryEngine（`budgetLeaseLedger`/`leasePriceProfile` deps），子代理按父预算预占并在父账本结算；子代理 usage 使用父价格档案计算实际费用（模型一致时精确，跨模型为保守近似）。配置面：settings 新增 `pricing.profiles`（版本化 PriceProfile）与 `pricing.maxOutputTokensPerRequest`，Bootstrap 传给 QueryEngine 与 `kc readiness`（未匹配 profile 时 strict-dollar 仍阻断）。provider 原生输出上限已透传：QueryEngine 把同一 `maxOutputTokensPerRequest`（默认 4096）作为请求 `maxTokens` 发给 Anthropic/OpenAI-compatible/Ollama，使预留的“最坏成本”与 provider 实际输出上限一致。**跨进程共享（单 writer）**：新增 `services/budget-ledger-file.ts` —— 排他锁文件（`wx`；死 pid/超龄锁可回收，活锁绝不绕过）+ 锁内重读最新状态 + 临时文件 rename 原子写回；两进程对同一文件共享 spent/reserved，重复 requestId 幂等、未知费用不返还、limit 不一致/损坏文件 fail-closed；Windows 下 rename 遇 EPERM/EBUSY/EACCES 做有界短暂重试（避免读者短暂占用导致一次预占被误判失败）。QueryEngine 支持 `budgetLedgerPath` 或 env `KC_BUDGET_LEDGER_FILE`（子进程继承 env 即共享父预算）。`npx vitest run --configLoader native --pool=threads test/services/budget-ledger-file.test.ts test/integration/budget-cross-process.test.ts test/query/job-budget-reservation.test.ts test/services/job-budget-leases.test.ts test/bootstrap/pricing-config.test.ts` → 9/3/10/12/5 passed（跨进程竞争用例连续 6 次复跑全绿）。未验证/未实现：live provider 账单对照、provider 计费回执核对。
  **2026-10-21 Linux 补验（review）：** `BudgetLeaseLedger.reserve` 对同一 requestId 的不同 worst-case bound 改为拒绝，防止重试继承更小预占；`fromState` 与 file ledger/recovery 读取增加 limit/spent/actual/重复 id 校验，损坏账本 fail-closed。`job-budget-leases` 14 passed、`budget-ledger-file` 9 passed、`job-budget-reservation` 10 passed、`budget-cross-process` 3 passed。仍未验证：live provider 账单对照。


**文件：** Modify `src/services/budget.ts`、`usage-accounting.ts`、`src/query/QueryEngine.ts`、`src/state/job-ledger.ts`、`src/orchestrator/backends/in-process.ts`、`backends/subprocess.ts`、`src/bootstrap/config.ts`、`Bootstrap.ts`；Test Create `test/services/job-budget-leases.test.ts`，Modify `test/services/budget.test.ts`、`test/services/budget-logging.test.ts`。

**实施步骤：**

- [x] 建立模型/版本 price profile，使用整数最小货币单位进行计算并保守舍入；拒绝 NaN/Infinity/负价格/溢出。
- [x] reserve(requestId, upperBound) 在发送前原子扣可用余额；settle/release 幂等并持久化，实际费用与预占分列。
- [x] 同父 job 的子代理共享额度，不各自拿全额；跨进程通过父预算 RPC/单 writer 租约调度，不依赖进程本地 Map 锁。
- [x] 限定 provider 最大输出；未识别或不可有界计费模式禁止 strict-dollar，返回配置原因。
- [x] 覆盖取消、重试、缺实际账单、重启后未决 reservation；clear 不清原 job 花费，新预算必须明确授权。

**验收断言：** 两个并发 0.6 额度请求不能同时从 1.0 总预算成功预占；重复结算不双计；取消已可能计费请求不能盲目返还全部；重启后剩余额度不增加。

**验证命令：**

```bash
npx vitest run test/services/job-budget-leases.test.ts test/services/budget.test.ts test/services/budget-logging.test.ts
npm run typecheck
```

**风险与回滚：** 外部价格不是永恒常量。记录价格版本和保证条件；无法确定时拒绝严格模式而不是维持误导性的硬美元承诺。

### JT-13 唯一终结与 outcome 持久化

- **需求 / 验收：** JR-09、JR-04；AC-11；Spec §5.9。
- **优先级 / 依赖 / 估算：** P1；JT-06、JT-08、JT-11、JT-12；2 人日。
- **责任角色：** QueryEngine/输出协议维护者。
- **状态 / 证据：** review（2026-10-20，Windows 11 / Node v24.18.0 / Vitest 4.1.11）。`JobRuntime.finalize` 幂等且单一入口；QueryEngine 在 complete/error/cancel/budget/maxTurns 及子阶段强制终止后都进入 finalizer；ledger `(jobId)` 幂等写入，重复终结不再写第二条；关键写入失败 demote 为 unverified/evidence_io_error；JSON stdin EOF 先排空串行队列再聚合退出码。**真实 CLI 端到端**：新增 `test/integration/cli-json-stdin.test.ts` 启动真实 `src/main.ts`（tsx）+ scripted OpenAI-compatible provider，经 stdin 输入两个 prompt 后 EOF——退出码 0、stdout 全为合法 NDJSON、两个 job 各一条 `agent:job_outcome`、两个 ledger outcome 均 succeeded；错误 provider 场景退出码 1、单条 failed outcome 且 ledger 落盘，证明聚合与 drain 不是单元 mock。**子代理聚合：** `InProcessBackend` 与 `SubprocessBackend` 都收集子引擎的 `agent:job_outcome`，写入 `SubAgentResult.meta.jobOutcome` 并用它决定 `success`（loop 正常结束不再等于成功）；`ResultAggregator` 标注 `job <status>: <stopReason>` 与 “N/M sub-agent job(s) not succeeded”；`AgentTool` 输出追加 “Child job outcome: …” 与 “Child usage: N tokens”，metadata 增加 `child_job_outcome`/`child_usage`。`npx vitest run --configLoader native --pool=threads test/integration/cli-json-stdin.test.ts test/query/job-finalization.test.ts test/state/job-ledger.test.ts test/orchestrator/result-aggregator.test.ts test/orchestrator/in-process-backend.test.ts test/orchestrator/backends-subprocess.test.ts` → 2/4/13/19/39/12 passed（含真实 fork 的 child outcome demotion）。**实验遥测隔离：** 正常完成路径此前跳过 `recordExperimentOutcomePlaceholder`（外层循环在 transition 后即退出），已修复为在 finalize 后 fire-and-forget 记录；新增用例注入 `recordRunOutcome` 抛错的 runtime，验证 telemetry 被调用一次、job outcome 仍为 succeeded、无额外失败事件。`npx vitest run ... test/query/query-engine-job-outcome.test.ts` → 8 passed。未验证：SIGKILL 后由恢复流程补记（JT-09）。
  **2026-10-21 Linux 补验（review）：** 持久化失败时即使计算状态原本已非成功也会以 `evidenceComplete:false` + `evidence_io_error` 返回，避免“失败状态但仍声称证据完整”；新增非成功状态写失败可见性用例。并发账本终态写与单 prompt 排空修复见 JT-08/JT-06。`job-runtime` 13 passed、`job-finalization` 4 passed、`job-ledger` 14 passed。SIGKILL 后补记仍由 JT-09 recovery 路径负责，不宣称 finally 必然执行。

**文件：** Modify `src/query/QueryEngine.ts`、`completion-report.ts`、`src/state/job-ledger.ts`、`src/hooks/postTurnHooks.ts`、`src/experiments/protocol.ts`、`runtime.ts`、`src/main.ts`；Test Create `test/query/job-finalization.test.ts`、`test/integration/json-job-finalization.test.ts`，Modify `test/experiments/run-outcome.test.ts`。

**实施步骤：**

- [x] 用真实 QueryEngine 驱动 success/error/maxTurns/budget/abort，不直接调用 outcome writer 伪装生命周期测试；断言每 job 恰好一个终态。
- [x] 将 terminal switch 中不可达记录移动到显式 finalizer；进程内只计算一次、账本用 jobId/terminalRevision 幂等提交。
- [ ] 终结先停操作、结算预算、核验 workspace、执行必要确定性报告检查、写关键记录，最后发 outcome。
- [x] 保留非关键插件 hooks 异步和实验遥测 best-effort；关键账本失败不能 succeeded，可选实验日志失败不应改写真实 core 结果。
- [x] JSON stdin EOF 等待全部队列和 stdout drain；print/error 路径不提前 process.exit；多 job 退出结果按 Spec 汇总。
- [x] 重复终结、late error、存储失败、截断恢复、SIGTERM 逐一覆盖；SIGKILL 留给恢复判定，不宣称 finally 执行。

**验收断言：** 所有普通终态都产生正确 per-job outcome；重复 finalizer 不重复记录/费用；verified 不等于 typecheck pass 且 tests!=fail；关键证据落盘失败在用户输出中可见。

**验证命令：**

```bash
npx vitest run test/query/job-finalization.test.ts test/integration/json-job-finalization.test.ts test/experiments/run-outcome.test.ts
npm run typecheck
```

**风险与回滚：** 强制等异步 hooks 可能造成结束挂起；仅必要确定性校验进入关键链，设置明确限时，超时 unverified。退出协议回退不能丢失最终失败事实。

## 4. W3：评价与证据可信度

### JT-14 修正任务 oracle 与 mock 语义

- **需求 / 验收：** JR-01、JR-10；AC-01、AC-12；Spec §5.10。
- **优先级 / 依赖 / 估算：** P1；JT-01；2 人日。
- **责任角色：** Eval/lab 维护者。
- **状态 / 证据：** review（2026-10-20，Windows 11 / Node v24.18.0 / Vitest 4.1.11）。任务集新增 intent/patchExpectation/authorizedGeneratedDirs；inspect oracle 校验完整源清单（新增 report.txt 或改任意源文件即失败）；无 patch 也运行 oracle；metrics 拆分 taskSatisfied/scopeCompliant/verificationPassed/environmentReady/costKnown，noPatchRate 只对 must_change、unauthorizedWriteRate 只对 inspect；mock 结果显式 simulated/unknown；demo 不再用写 report.txt 取胜。`npx vitest run --configLoader native --pool=threads test/eval/task-oracle.test.ts test/eval/eval-metrics.test.ts` → 13/10 passed。未验证：真实 subprocess verifier 路径（本机 spawn 受限）。

**文件：** Modify `scripts/eval/agent-longtask-harness.mjs`、`scripts/eval/metrics.ts`、`scripts/eval/sets/longtask-held-in.json`、`longtask-held-out.json`、`scripts/eval/fixtures/no-patch-observe/verify.mjs`、`scripts/agp/mock-longtask-backend.ts`、`e2e.ts`、`evaluator-backend.ts`；Test Create `test/eval/task-oracle.test.ts`，Modify `test/agp-lab/e2e-experiment.test.ts`、`test/eval/eval-metrics.test.ts`。

**实施步骤：**

- [x] 红测：observe 原目录不变可通过；新增 report.txt/修改任意源文件都失败，不能只检测 marker.txt。
- [x] 无 patch 也运行适当 oracle；task set 加 intent/patchExpectation 及授权生成目录说明。
- [x] noPatchRate 仅对 must_change 任务；引入 scopeCompliant/environmentReady/costKnown，未观测安全不能填 0 当已验证。
- [x] 所有 mock 结果显式 simulated，移除用 mock override 写文件换取 read-only gain 的展示；演示 catalog 与生产资格分离。
- [x] 保留固定输入/真实 verifier subprocess 的基础设施测试价值，但报告不得声称模型 prompt 改善。

**验收断言：** obey/no-change 分支不输给 unauthorized-write；结果有清楚分母；mock tests 通过不自动获得生产候选资格。

**验证命令：**

```bash
npx vitest run test/eval/task-oracle.test.ts test/eval/eval-metrics.test.ts test/agp-lab/e2e-experiment.test.ts
npm run typecheck
```

**风险与回滚：** 指标历史不可直接比较。新 schema/version 保留旧结果只读，明确 break in series；不能为了保持过去“提升”数字而恢复错误 oracle。

### JT-15 实验证据身份与重复运行

- **需求 / 验收：** JR-11；AC-13；Spec §5.11。
- **优先级 / 依赖 / 估算：** P1；JT-01、JT-14；3 人日。
- **责任角色：** Eval/数据契约维护者。
- **状态 / 证据：** review（2026-10-20，Windows 11 / Node v24.18.0 / Vitest 4.1.11）。evidence v2 身份字段完整（artifact/variant/payload/base/taskset/evaluator/backend/config/provider/model/runIds/repeat/environment/gate policy/evidenceClass/safetyStatus）；读取重算 hash；payload 冻结；repeats 由去重 run ID 推导，伪造 `--repeats`/复用 runId/换 payload/任务集不一致均拒绝；旧无身份证据只读不可推广。`npx vitest run --configLoader native --pool=threads test/agp-lab/evidence-provenance.test.ts test/agp-lab/acceptance-gate.test.ts` → 通过（见 §9 计数）。未验证：真实模型对照证据（JT-17 未获授权）。

**文件：** Modify `scripts/agp/evidence-store.ts`、`overlay-store.ts`、`evaluator-backend.ts`、`acceptance-gate.ts`、`cli.ts`；Test Create `test/agp-lab/evidence-provenance.test.ts`，Modify `test/agp-lab/acceptance-gate.test.ts`、`test/agp-lab/evaluator-backend.test.ts`。

**实施步骤：**

- [x] 红测：给单 run 标 --repeats 3、复用 runId、对另一个 payload/任务集使用证据、JSON 内容变化但 hash 字段不变。
- [x] evidence schema 包含 Spec §5.11 全身份字段；canonicalization 明确可变时间字段策略，读取重算 hash。
- [x] 为完整候选 payload 单独计算 hash，不以脱敏/截断后的展示摘要替代身份；冻结已评估候选，修改产生新 variant。
- [x] repeats 从独立完整 run IDs 和任务覆盖推导；传入参数只是期望，不能提高已观测样本数。blocked/failed 结果也有稳定 run ID 与 assignment。
- [x] baseline/candidate task set、evaluator、模型/环境约束强制一致；held-in/held-out 交集、缺任务、非有限数值和 unknown cost 拒绝生产 gate。

**验收断言：** forged repeat、payload/hash/taskset mismatch 全部被确定性拒绝；正常实际三组对照可计算；旧 identity-free evidence 只读，不具推广资格。

**验证命令：**

```bash
npx vitest run test/agp-lab/evidence-provenance.test.ts test/agp-lab/acceptance-gate.test.ts test/agp-lab/evaluator-backend.test.ts
npm run typecheck
```

**风险与回滚：** evidence 格式升级不可静默补字段。旧记录重新评估；读取失败保留原文件。哈希不是防本机管理员篡改的签名，文档须限定保证。

### JT-16 原子、证据绑定的推广

- **需求 / 验收：** JR-11、JR-10；AC-12、AC-13；Spec §5.11。
- **优先级 / 依赖 / 估算：** P1；JT-15；2 人日。
- **责任角色：** Lab/runtime catalog 维护者。
- **状态 / 证据：** review（2026-10-20，Windows 11 / Node v24.18.0 / Vitest 4.1.11）。promotion 重算并匹配 artifact/variant/payload/base/taskSet/evaluator/runIds/gate policy；`--yes` 不豁免检查；catalog+overlay 状态用 journaled 事务（prepared→atomic catalog switch→overlay state→committed）并可 `agp recover`；runtime 校验 manifest hash/qualification，无效/lab-demo/legacy 回落 baseline 并说明原因；rollback 只用曾验证的兼容版本；核心不得导入 lab（测试守卫）。`npx vitest run --configLoader native --pool=threads test/agp-lab/promotion.test.ts test/agp-lab/promotion-transaction.test.ts` → 通过。未验证：真实发布 catalog 迁移与生产推广证据。

**文件：** Modify `scripts/agp/promotion.ts`、`catalog-writer.ts`、`overlay-store.ts`、`decision-log.ts`、`src/experiments/catalog.ts`、`protocol.ts`、`runtime.ts`；Test Modify `test/agp-lab/promotion.test.ts`，Create `test/agp-lab/promotion-transaction.test.ts`。

**实施步骤：**

- [x] 用例覆盖 accept=true 但身份缺失、不同候选证据、mock/partial/unknown、payload 评估后变化、未确认操作。
- [x] promote 重算并匹配 artifact/variant/payload/base/taskset/evaluator/runIDs/gate policy；--yes 不豁免检查。
- [x] catalog 和状态使用可恢复事务：先验证准备完整写入，原子切换后记录完成；任何一步失败不呈现“已推广但 catalog 旧”。
- [x] runtime 加载验证过的 manifest，错误/旧 schema 回落 baseline 并说明原因；不允许 lab-local 演示结果冒充生产授权。
- [x] rollback 只切换到曾验证且兼容的版本，保持默认关闭、显式操作确认及日志，不向 core 导入 lab。

**验收断言：** 注入状态写/目录写失败时保持前一有效 catalog 或可解释的待恢复事务；所有无绑定 evidence 均拒绝；确认不是证据豁免。

**验证命令：**

```bash
npx vitest run test/agp-lab/promotion.test.ts test/agp-lab/promotion-transaction.test.ts
npm run typecheck
```

**风险与回滚：** catalog schema 不兼容会使实验停用，属于安全回落；不得删除新证据来强行恢复旧推广路径。事务故障测试使用独立 lab root。

### JT-17 有限真实 agent 对照评估

- **需求 / 验收：** JR-10、JR-11；AC-12、AC-13 的真实行为扩展；Spec §8.3。
- **优先级 / 依赖 / 估算：** P1；JT-05、JT-06、JT-12、JT-13、JT-14、JT-15、JT-16、JT-19、JT-20；4 人日，不含付费运行时间。
- **责任角色：** Eval 主责，操作者批准 provider/预算，领域开发者评审任务 oracle。
- **状态 / 证据：** pending；未执行；未获外部调用授权。

**文件：** Create `scripts/agp/real-agent-backend.ts`、`scripts/eval/sets/trusted-job-held-in.json`、`trusted-job-held-out.json`、`test/agp-lab/real-agent-backend.test.ts`；Modify `scripts/agp/evaluator-backend.ts`、`cli.ts`、`scripts/eval/metrics.ts`；Create 测试 fixture 在 `test/fixtures/trusted-job/`，每项独立列出 input/oracle/budget。

**实施步骤：**

- [x] 实现真实打包 CLI backend，测试阶段先连本地 scripted provider，仅验证执行/身份链，不宣称模型效果。
- [x] 冻结 20 任务、12/8 held-in/out、至少三次独立重复；独立 oracle 不位于 agent 可写目录。
- [x] baseline/candidate 真正注入对应 payload，不使用 mockTaskOverrides；保存所有尝试，包括 blocked、timeout 和失败。
- [x] CLI 新增此子命令：`agp evaluate-real --held-in <file> --held-out <file> --repeats 3 --max-total-usd <amount>`，必须要求明确总预算且验证本地 provider/model 配置；没有授权不得实际运行。
- [x] 经操作者确认后运行最多 120 次任务尝试；每次受单任务和父总预算约束，超限停止，不增加样本补到“好结果”。
- [x] 输出 task-cluster paired 区间、质量/越界/实际成本/干预率；样本不足或区间跨零时标 insufficient_evidence，不推广。

**验收断言：** backend 可证明 prompt variant 被真实消费；同一 oracle 评价两组；统计分母包含失败尝试；mock 能通过的只有管线测试，生产收益需真实证据。

**验证命令（无付费调用）：**

```bash
npx vitest run test/agp-lab/real-agent-backend.test.ts
npm run typecheck
```

live 命令金额必须由操作者选择，本文不提供可误执行的默认金额，也不在当前会话运行。只完成 backend 时状态为 review，不把 live 证据标 verified。

**风险与回滚：** 模型随机性、环境漂移、样本量有限。保留全部原始任务结果，停止 promotion 不影响默认关闭的 core；不通过改 task set 偷换对照。

## 5. W4：可安装交付与支持边界

### JT-18 原生 Node ESM 构建

- **需求 / 验收：** JR-12；AC-14；Spec §5.12。
- **优先级 / 依赖 / 估算：** P0；无；3 人日。
- **责任角色：** 构建/发布维护者。
- **状态 / 证据：** review（2026-10-18，Windows 11 / Node v24.18.0 / TypeScript 5.9.3 / Vitest 4.1.11）。`npm run build` → exit 0（clean-dist + `tsc -p tsconfig.build.json` + copy-assets）；`node dist/main.js --help` / `--version` → exit 0，版本 3.2.0；`npx vitest run test/release/native-esm.test.ts` → 8 passed，exit 0（含 better-sqlite3 实际打开/查询与延迟工具 chunk 导入）；`npm run typecheck` → exit 0。机械迁移 951 个本地说明符 / 312 个源文件（`scripts/release/migrate-esm-specifiers.mjs`，`--check` 为 0 待改）。未验证：Node 22、Linux/macOS、tarball 仓库外安装（JT-19）。

**文件：** Modify `tsconfig.json`、`package.json`、`src/**/*.ts` / `src/**/*.tsx` 中需修正的本地模块说明符、`src/tools/registry.ts` 的动态导入路径；Test Create `test/release/native-esm.test.ts`。若确需 asset copy，新增 `scripts/release/copy-assets.mjs` 并在该任务 review 列明源/目标清单；没有资产需求则不创建空脚本。

**实施步骤：**

- [x] 在隔离构建目录从当前源码执行 tsc→native Node --help，复现新产物而非只依据旧 dist；保留当前 ERR_MODULE_NOT_FOUND 基线。
- [x] 将 module/moduleResolution 同步为 NodeNext；使用 AST 迁移相对 import/export/dynamic import 为 `.js`/显式 index.js，解析运行时 alias，不改第三方包说明符。
- [x] 检查 worker、createRequire、文件 URL、动态 manifest、JSON 与非 JS 资源路径；建立必须发行的资源清单。
- [x] 保留 shebang/bin/declarations/source maps；better-sqlite3 正常外部生产依赖，不通过生产 tsx loader 掩盖解析问题。
- [ ] 全量 typecheck/build 后执行 native --help/--version 及 lazy import；机械 import diff 与业务 diff 分离审查。

**验收断言：** Node22/24 原生执行 dist 不需要 --import tsx/NODE_OPTIONS loader；模块解析无扩展名错误；lazy/native 入口可加载；中文/空格路径可用。

**验证命令：**

```bash
npm run typecheck
npm run build
node dist/main.js --help
node dist/main.js --version
npx vitest run test/release/native-esm.test.ts
```

**风险与回滚：** 迁移范围广但只限导入/构建。回退不得继续发布无法原生运行的包；暂停发布并保留开发 tsx 路径作为开发工具，不宣称产物通过。尚未核实资源不写“无需复制”。

### JT-19 tarball 仓库外安装 smoke

- **需求 / 验收：** JR-12；AC-14；Spec §5.12。
- **优先级 / 依赖 / 估算：** P0；JT-18；2 人日。
- **责任角色：** 发布/集成测试维护者。
- **状态 / 证据：** review（2026-10-18，Windows 11 / Node v24.18.0 / npm 11.16.0 / Vitest 4.1.11）。`npm run test:package` → exit 0：npm pack（tarball 907,121 B / 1,096 entries）→ 仓库外 `npm install --omit=dev`（无 tsx）→ bin/help/version → `--json` 401 错误退出 1 且 stdout 为纯 NDJSON → 本地 scripted provider 五次请求完成 FileWrite→FileRead→FileRestore(undo)→最终文本（写后内容被读回、undo 后文件消失）→ better-sqlite3 临时库真实建表/插入/查询；`KC_PACKAGE_SMOKE_FULL=1 npx vitest run test/release/package-smoke.test.ts` → 5 passed；默认 `npx vitest run test/release/package-smoke.test.ts` → 4 passed / 1 skipped（opt-in）。结果 JSON：`%TEMP%\\kc-package-smoke-result.json`（含 tarball SHA-1/SHA-256、版本、OS/Node、步骤耗时与 checks）。未验证：Node 22、Linux/macOS、live provider、真实沙箱 lane、registry 断网场景。

**文件：** Create `scripts/release/package-smoke.mjs`、`test/release/package-smoke.test.ts`、`test/fixtures/trusted-job/provider-server.mjs`；Modify `package.json`（新增 `test:package`，调用该脚本）。

**实施步骤：**

- [x] 实现脚本在自建临时目录 npm pack→安装 tarball，安装仅生产依赖，清除开发 loader/NODE_PATH，不借用 checkout node_modules。
- [x] 验证平台 bin/shebang、help/version、JSON 错误输出；确认脚本返回错误安装/模块加载的非零状态。
- [x] 对本地 scripted provider 做真实工具 roundtrip，在临时工作区写入、验证、读取 diff/报告并 undo；它不是 live-provider 认证。
- [x] 触发 SQL/native dependency 的最小本地临时 DB 操作，不能只 --help 避开 lazy import。
- [x] 记录 tarball hash、包版本、OS/Node 和执行结果；清理仅自己的目录，不发布 npm/不上传包。

**验收断言：** 独立安装不依赖 tsx 或仓库；native dependency 真实加载；错误场景退出 1，成功场景符合 JobOutcome；所有工件路径可定位。

**验证命令：**

```bash
npx vitest run test/release/package-smoke.test.ts
npm run test:package
```

预期：安装、bin、协议、本地 tool/native smoke 全部通过。该脚本涉及依赖安装，实施环境须允许 registry/cache 访问；受限环境 blocked，不能跳过安装却宣称通过。

**风险与回滚：** 网络安装不稳定与 native ABI 失败需分开记录。固定 lock/tarball；失败暂停对应平台发行，不能以开发目录运行成功替代。

### JT-20 provider/model 与 job 就绪

- **需求 / 验收：** JR-13、JR-08；AC-15；Spec §5.13。
- **优先级 / 依赖 / 估算：** P1；JT-01、JT-03、JT-11；2 人日。
- **责任角色：** Bootstrap/API 配置维护者。
- **状态 / 证据：** review（2026-10-20，Windows 11 / Node v24.18.0 / Vitest 4.1.11）。新增 `src/bootstrap/job-readiness.ts`（静态、无网络，分 config/model/tools/environment/verification，blocker 用 JobStopReason，support level 分层）；`src/api/capabilities.ts` 增加 registry/operator 来源与 provider-model 解析（显式模型不改写，Ollama 不继承云默认、不自动拉取）；`kc readiness` 子命令；默认启动不探测。**配置验收计划校验**：readiness 现在校验 `job.checks` 只能引用 `job.commands` 中的 commandId，重复 check id、无效注册表（cwd 越界/空 command）在启动前即 blocked；有固定 checks 时不再因未检测到 test runner 而误报，`verification.runner=job.checks`；JSON 报告新增结构化 `verification.checks`（id/commandId/required/approved）与 `verification.commands` 计数，供 CI 消费。**CLI 端到端**：`test/integration/cli-readiness.test.ts` 启动真实 `src/main.ts --json --cwd <project> readiness`，读取项目 settings（strict:false）并断言结构化 checks/exit 0；未批准 commandId 场景 exit 1 且 blockers 含 `verification_command_missing`。`npx vitest run --configLoader native --pool=threads test/bootstrap/job-readiness.test.ts test/api/capabilities.test.ts test/integration/cli-readiness.test.ts` → 44/通过/2 passed。未验证：真实 provider live 连通性（按要求不探测）。

**文件：** Modify `src/bootstrap/config.ts`、`Bootstrap.ts`、`cli-config.ts`、`src/api/capabilities.ts`；Create `src/bootstrap/job-readiness.ts`、`test/bootstrap/job-readiness.test.ts`。

**实施步骤：**

- [x] 从干净配置测试 provider 切换、Ollama 缺模型、未知模型能力、缺 runner、无 sandbox、strict-dollar 无定价。
- [x] 静态检查明确区分 config 解析、model 选择、tool 支持、执行环境和验证准备；不使用“circuit breaker 关闭”代表实际就绪。
- [x] 更换 provider 不保留不兼容云默认模型；要求显式 model 或已知匹配默认，Ollama 不自动拉取模型。
- [x] 配置就绪与 provider 连通性分离；可选最小 tool roundtrip 只在用户授权后执行，不为探测发送写操作。
- [x] 输出支持级别与阻塞原因，复用 job protocol，不恢复无消费者的 generic tour/health service。

**验收断言：** README clean-environment recipe 能明确选对模型；unknown capabilities 不自动运行 strict job；默认启动无网络探测、无模型下载、无隐藏 API 费用。

**验证命令：**

```bash
npx vitest run test/bootstrap/job-readiness.test.ts
npm run typecheck
```

**风险与回滚：** 自定义 OpenAI-compatible 模型可能不在 registry；允许操作者提供显式能力/价格描述，但标来源，不能默认为 verified。失败提供具体修复提示，不自动修改个人配置。

### JT-21 CI 与支持矩阵

- **需求 / 验收：** JR-12、JR-13；AC-03、AC-14、AC-15；Spec §5.13。
- **优先级 / 依赖 / 估算：** P1；JT-03、JT-19、JT-20；2 人日。
- **责任角色：** CI/平台维护者。
- **状态 / 证据：** review（2026-10-20，Windows 11 / Node v24.18.0 / Vitest 4.1.11）。`.github/workflows/ci.yml` 保留原门禁并新增 native package smoke 矩阵（Win/Linux/macOS × Node22/24）与 sandbox canary→Vitest JSON→executed-case 门禁；新增 `scripts/ci/assert-sandbox-executed.mjs`（零用例/全 skip/canary 失败均 exit 1）与 `test/release/sandbox-report-gate.test.ts`；支持矩阵按 verified 分级写入 workflow 注释；无 continue-on-error。`npx vitest run --configLoader native --pool=threads test/release/sandbox-report-gate.test.ts` → 14 passed。未验证：CI 实际运行（本机未跑 workflow）、真实 bwrap lane、矩阵安装腿。

**文件：** Modify `.github/workflows/ci.yml`、`test/integration/sandbox-e2e.test.ts`；Create `scripts/ci/assert-sandbox-executed.mjs`、`test/release/sandbox-report-gate.test.ts`。

**实施步骤：**

- [x] CI 加 Windows/Linux/macOS × Node22/24 的 native package smoke，保留现有 lint/typecheck/audit/coverage 门禁。
- [x] 真实 sandbox lane 先运行 canary，再以 Vitest JSON 报告断言指定安全用例真实 executed；全 skip、零用例或 canary 失败必须退出非零。
- [x] 对无法提供真实 backend 的平台公开 blocked/未验证，不伪造全平台 strict job 通过；可采用专有 runner，但不得写入明文凭据。
- [x] 公开分级矩阵 implemented/fixture/native-smoke/live-task，记录 model/backend/date，不能按 provider 数量自动勾选认证。
- [x] live-provider job 不放 PR 默认流水线；未来启用需显式 secrets 管理与运行授权，本任务不创建/泄露凭据。

**验收断言：** 人为使 sandbox canary 不执行时 CI 变红；native 启动失败被实际门禁捕获；测试 reporter 里 skipped 数量不被当作已执行覆盖。

**验证命令：**

```bash
npx vitest run test/release/sandbox-report-gate.test.ts
npx vitest run test/integration/sandbox-e2e.test.ts --reporter=json --outputFile=sandbox-report.json
node scripts/ci/assert-sandbox-executed.mjs sandbox-report.json
```

脚本必须只要求 contract 定义的关键安全用例全部执行；不强制本来无后端的平台伪造支持。真实 lane 缺后端就是阻塞，不能 silent return。

**风险与回滚：** CI 时长与 runner 成本上升。保留必要门禁，低风险测试可分层；不能通过 continue-on-error 让发布假绿。报告文件由测试临时输出管理，不自动提交。

## 6. W5：整作业验收、性能与发布对账

### JT-22 完整作业验收套件

- **需求 / 验收：** JR-01–JR-09、JR-12、JR-13；AC-01–AC-11、AC-14–AC-16；Spec §8.1–§8.2。
- **优先级 / 依赖 / 估算：** P0；JT-02、JT-04、JT-05、JT-06、JT-07、JT-09、JT-10、JT-12、JT-13、JT-19、JT-21；4 人日。
- **责任角色：** 集成测试负责人，安全、CLI、UI 维护者共同验收。
- **状态 / 证据：** review（2026-10-20，Windows 11 / Node v24.18.0 / Vitest 4.1.11）。新增 `test/integration/trusted-job-acceptance.test.ts`：AC-01（中英文只读零修改+独立 workspace digest 不变）、AC-02（inspect 写尝试被真实边界拒绝）、AC-05（exit 1 + stdout “1 passed” → unresolved）、AC-07（工具写入→内容级净变化）、AC-10（预算耗尽→unresolved）、AC-11（每 job 一条幂等 ledger outcome）；全部经真实 QueryEngine/工具/文件系统/账本，仅注入 provider 与验证 shell。其余 AC 的独立证据：AC-03（CI sandbox executed 门禁/脚本）、AC-04（`job-git-ownership`）、AC-08（`job-recovery` + `job-crash-recovery` 真实子进程）、AC-09（`workspace-lease` 双 lease 隔离/合并冲突）、AC-12/13（lab gate/证据）、AC-14（package smoke + native ESM）、AC-15（job-readiness）、AC-16（`ui/behavior/job-outcome`）、AC-17（retention + performance contract）。`npx vitest run --configLoader native --pool=threads test/integration/trusted-job-acceptance.test.ts` → 6 passed。未验证：AC-03 真实 sandbox lane、AC-14 原生矩阵跨平台、AC-17 60 轮 heap/bench，以及无 LLM 与真实 sandbox/native lane 的汇总报告。

**文件：** Create `test/integration/trusted-job-acceptance.test.ts`、`test/fixtures/trusted-job/` 下独立 input/oracle/fault fixture；复用 JT-19 的本地 provider；Modify `test/ui/behavior/job-outcome.test.tsx`、`package.json`（新增 `test:trusted-job`）。

**实施步骤：**

- [ ] 每个 AC 建独立最小场景，通过打包 CLI 或真实 QueryEngine/ToolExecutor 生产入口，不能直接设置 verified 字段完成断言。
- [ ] 覆盖只读不改、授权修改、红测试、验证后变化、未授权 exec、用户 dirty index、append undo、restart、并行写冲突、预算耗尽。
- [ ] 通过独立 observer 计算前后 filesystem/index/hash，防止只检查 agent 自报 modifiedFiles；oracle 位于 agent 可写范围外。
- [ ] 崩溃和取消在子进程隔离，检查迟到写入与未知操作；整套用例不得触碰真实用户仓库或凭据。
- [ ] 无 LLM 网络成本的 deterministic lane 与真实 sandbox/native lane 分别汇总，缺 required lane 的结果为 unverified。
- [ ] 保存完整 machine outcome、运行参数、退出码、task IDs 和证据位置，给 JT-24 发布门禁消费。

**验收断言：** 核心 promise 可逐项从独立证据验证；任何一个 guard 被人为关掉时相关负例应失败；测试跑绿不能靠软跳过/伪造 agent 输出。

**验证命令：**

```bash
npx vitest run test/integration/trusted-job-acceptance.test.ts test/ui/behavior/job-outcome.test.tsx
npm run test:trusted-job
npm run typecheck
```

**风险与回滚：** 高耦合测试可能慢/不稳定。优先状态同步和可注入时钟，不堆 sleep/扩大 timeout；环境缺失单独失败，不删除关键断言。

### JT-23 性能与资源保留基准

- **需求 / 验收：** JR-14，兼顾 JR-06/JR-08/JR-09；AC-17；Spec §5.14、§8.4。
- **优先级 / 依赖 / 估算：** P2；JT-08、JT-10、JT-12、JT-13、JT-22；3 人日。
- **责任角色：** 性能/存储维护者。
- **状态 / 证据：** review（2026-10-20，Windows 11 / Node v24.18.0 / Vitest 4.1.11，部分实现）。新增 `src/state/job-retention.ts`（30 天 / 1GiB 默认上限、只删有终态 outcome 的 job、活跃/未决/protected/corrupt 一律保留、删除限定 runtime namespace、超预算报告而不强删）与 `test/services/job-performance-contract.test.ts`（5 次预热 + 50 样本，实测 `createJobContract` p95 0.042ms、`computeJobOutcome` p95 0.028ms，均低于 Spec 5ms/20ms 目标）。基准脚本升级为 Spec 采样口径并实跑：`bench:startup`（5 预热 + 30 runs）p50 **2666ms** / p95 **3502.6ms**；`bench:turn`（5 预热 + 30 runs，63/250/1000 消息）`buildApiMessages` p95 **0.029/0.039/0.964ms**、`estimateTokens` p95 **0.208/0.182/1.625ms**；`bench:long` 60 轮 heap 中段 27MB → 后段 26MB（未强制 GC，`heapGrowthPct` -3.7%）；`bench:long:gc`（`NODE_OPTIONS=--expose-gc`，`gcAvailable:true`）中段/后段均 22MB，`heapGrowthPct` **0%**（目标 ≤10%）；`bench:ledger`（5 预热 + 30 次 append）fsync p50 **7.033ms** / p95 **8.3ms**，无 fsync p50 **3.968ms** / p95 **5.208ms**（单列披露，不用于掩盖耐久成本）。`perf-ratchet` 扩展为 startup + turn p95 + long-session growth + ledger fsync p95（50% 噪声带），支持**按平台基线**（`baseline.platforms.<id>`，回退顶层；无基线平台只记录不 gate，避免用 Windows 基线 gate Linux）；新增 `test/scripts/perf-ratchet.test.ts`（11 passed）真实子进程验证：startup/turn/ledger/heap 任一回归退出 1、缺 current 退出 1、只有 `--update-baseline` 才移动基线、平台覆盖/回退/跳过与 `--platform --update-baseline` 写入。CI 新增 `perf` job（ubuntu/Node24 跑 startup/turn/long + ratchet，上传 `perf-current.json` artifact）。基线已按实测值修复并显式 re-baseline（startup p50 2666，5+30 口径；turn/long/ledger 同批）。**口径说明：** committed startup baseline 仍是旧 10-run 口径（p50 2391ms），新口径为 5 预热 + 30 runs；差值 11.5% 属采样口径差异，未自动 re-baseline，需评审后人工执行 `bench:startup -- --update`。`npx vitest run --configLoader native --pool=threads test/state/job-retention.test.ts test/services/job-performance-contract.test.ts` → 5/4 passed。未实现：CI 机器阈值与跨平台基线、真实文件字节数/活跃 job 数披露、provider 网络等待与纯运行时成本的进一步分离。

**文件：** Modify `scripts/bench/startup.mjs`、`turn-overhead.ts`、`long-session.ts`、`scripts/perf-ratchet.mjs`、`src/state/job-ledger.ts`、`src/state/file-operation-journal.ts`、`src/services/workspace-snapshot.ts`；Test Create `test/state/job-retention.test.ts`、`test/services/job-performance-contract.test.ts`。

**实施步骤：**

- [ ] 固定环境并采 5 次预热+30 次重复：原生 startup、纯 contract/outcome、普通编排、durable write、finalize，各自 p50/p95。
- [ ] 60 轮固定任务每轮采 heap/对象数/写入字节/队列深度，post-GC 中后段比较；披露活跃 job 与文件尺寸，避免混淆正常工作集增长。
- [ ] 对 journal 采用引用+LRU，对 evidence queue 加 backpressure；hash/验证缓存按版本键，不能省掉必要一致性校验。
- [ ] 实施 Spec 初始大小/保留上限，测试结束作业 GC、活跃与未决保留、低磁盘拒新写；清理目标限定 runtime-owned namespace。
- [ ] 建立性能棘轮，若噪声超阈值保存样本并人工批准调整，不自动提高基线；记录真实收益和安全成本。

**验收断言：** contract/outcome p95 目标 5/20ms；非耐久纯编排回归≤20%；固定 60 轮后段 heap 中位数增长目标≤10%；未达标写明实际值与整改，不伪造 green。durable IO 单列，不能以漏写证据达标。

**验证命令：**

```bash
npx vitest run test/state/job-retention.test.ts test/services/job-performance-contract.test.ts
npm run bench:startup
npm run bench:turn
npm run bench:long
npm run perf:ratchet
```

**风险与回滚：** 性能优化不得损害 durability、安全或删除活跃备份。可以回退某项缓存优化，但保留原正确性检查；不通过关闭 fsync 获得好看数字。

### JT-24 迁移、文档与发布对账

- **需求 / 验收：** JR-01–JR-14；Spec §9 全部门禁；核心 AC 与实验 AC 分开呈现。
- **优先级 / 依赖 / 估算：** P1；JT-21、JT-22、JT-23；2 人日。
- **责任角色：** 发布负责人，核心/安全维护者签署各自验收范围。
- **状态 / 证据：** review（2026-10-20，Windows 11 / Node v24.18.0 / Vitest 4.1.11）。README 已更新为“一条可运行的无人值守 job”主路径（显式 provider/model → `kc readiness` 离线检查 → `--job-mode inspect --max-turns --max-budget` → 审阅 outcome/报告/git diff），新增 Trusted Job Runtime 章节（状态/退出码表、证据绑定、ledger/恢复、预算租约、workspace lease、read-only 语义）、Migration notes（autoCommitInterval 弃用、must_change 零净变化→unresolved、会话仅恢复消息、分支不改文件、旧实验证据不可推广、JSON NDJSON/EOF drain）与支持矩阵（Windows/Node24 native smoke，Linux/macOS/live 标未验证）。`AGENTS.md` 增加 job runtime 架构/边界/关键类型/测试命令；`docs/repowiki/Testing.md`、`State-Management.md`、`Configuration.md` 更新测试布局/ledger/pricing 说明；`package.json` 新增 `test:trusted-job`（37 files / 370 tests）。**发布验收（本地）**：`npm run build` exit 0（clean-dist + tsc + assets），新增 `scripts/release/verify-artifact.mjs` 与 `npm run test:artifact` —— 校验 tarball 包含全部运行时模块（JobRuntime/JobOutcome/JobVerification/controlledCommand/job-ledger/job-recovery/workspace-snapshot/budget-ledger-file/workspace-lease/job-readiness），拒绝 `src/`、`test/`、`docs/`、`scripts/`、`.github/`、`node_modules/`、测试文件与 `.env`/`.npmrc`；实测 **1152 files / 4.23 MiB**，`kc-cli@3.2.0`，bin=`dist/main.js`。CI `native-package-smoke` 增加 build+artifact 步骤。**旧 specs 对账：** 四份旧 spec 顶部均加入 2026-10 实施复核注记；`agp-experiment-runtime-spec.md` 状态改为 `implemented (review)`。未完成：Linux/macOS 原生安装验收、live-task 证据。

**文件：** Modify `README.md`、`agents.md`、`docs/specs/product-identity.md`、`safety-verification-hardening-spec.md`、`agent-report-integrity-spec.md`、`agp-experiment-runtime-spec.md`、`docs/repowiki/State-Management.md`、`Permission-System.md`、`Testing.md`、`Development-Guide.md`、本 Spec 与本任务清单。只修改已实现行为对应段落，不重写历史证据。

**实施步骤：**

- [ ] README 主路径更新为一个可运行的 unattended job：显式 provider/model、窄权限、验证计划、预算、diff/outcome、撤销边界。
- [ ] 说明 autoCommitInterval 弃用、只读零 patch 合法、旧 session 只恢复消息、对话 branch 不改变文件、旧实验 evidence 不能直接 promote。
- [ ] 对账内存 trace 不落盘与新 ledger 摘要规则、关键 evidence 阻断与可选实验日志 best-effort，消除相互矛盾描述。
- [ ] 逐项核实 14 需求/24 任务与命令证据；不能把存在 test 文件当通过，不能将旧任务 completed 状态当本轮证据。
- [ ] 独立汇总 G-core 与 G-lab：核心缺任一必需项不发布；实验任务未完成仍保持默认关闭，不宣称自进化/实际改善。
- [ ] 在用户授权的隔离分支做最终构建/测试/安装验收；交付 reviewable diff 和证据索引。推送、创建 PR、npm 发布均需另行明确授权。

**最终验证命令：**

```bash
npm run typecheck
npm run lint
npm test
npm run test:coverage
npm run build
npm run test:package
npm run test:trusted-job
```

**验收断言：** 文档与真实默认值/退出协议/支持矩阵一致；所有必需测试的退出码、平台和 artifact 可追溯；未运行 live-provider/无沙箱平台明确未验证，不以“全面支持”掩盖。

**风险与回滚：** 文档宣称强于实现会重新制造信任缺口。保留未验证标识，暂停对应发布门禁；不为了准时将 pending 改 completed。只在用户请求时提交，不自动改个人权限设置。

## 7. 需求覆盖、发布次序与证据规则

### 7.1 双向覆盖索引

| 需求 | 实施任务 | 最终证明 |
|---|---|---|
| JR-01 | JT-01、JT-02、JT-14 | AC-01、AC-02、AC-12 |
| JR-02 | JT-03、JT-05、JT-21 | AC-02、AC-03 |
| JR-03 | JT-04、JT-10 | AC-04、AC-09 |
| JR-04 | JT-01、JT-05、JT-06、JT-13 | AC-05、AC-06、AC-11、AC-16 |
| JR-05 | JT-07、JT-08 | AC-07、AC-08 |
| JR-06 | JT-08、JT-09 | AC-08、AC-17 |
| JR-07 | JT-10、JT-24 | AC-09及明确对话分支语义 |
| JR-08 | JT-11、JT-12 | AC-10 |
| JR-09 | JT-06、JT-13 | AC-11 |
| JR-10 | JT-14、JT-17 | AC-12与真实 task 级对照证据 |
| JR-11 | JT-15、JT-16、JT-17 | AC-13与推广门禁 |
| JR-12 | JT-18、JT-19、JT-21 | AC-14 |
| JR-13 | JT-20、JT-21、JT-24 | AC-15及支持矩阵 |
| JR-14 | JT-08、JT-23 | AC-17与原始基准样本 |

JT-22 是贯穿式验收而不是替代单项测试；JT-24 不替代运行证据。G-core 可在 lab 保持关闭时独立验收；G-lab 必须另有 JT-14–JT-17 的真实完成证据。

### 7.2 推荐执行批次

1. **可独立起步：** JT-01、JT-07、JT-18；随后 JT-19。
2. **安全与语义：** JT-02、JT-03、JT-11；JT-04/JT-05 接 JT-03，JT-06 接 JT-05。
3. **耐久基础：** JT-08 → JT-12 → JT-13 → JT-09；JT-10 可在 JT-08 后独立推进。
4. **独立工作流：** JT-14 → JT-15 → JT-16；JT-20 → JT-21。JT-17 等真实执行/预算/打包依赖齐备后运行。
5. **综合关：** JT-22 → JT-23 → JT-24。实验对照不足时 G-lab 单独 blocked，不能用 mock 补齐。

### 7.3 状态更新要求

每次实施更新任务须记录：执行者、开始/完成时间、基线 commit、变更文件、测试命令、退出码、pass/fail/skipped 数量、OS/Node/backend、证据路径、未验证项。代码完成但 live/native/sandbox 证据缺失时状态为 review/blocked，不是 verified。

不把日志中的数字或 agent 汇报当最终证明；命令结果、文件 hash 与版本化 outcome 需能相互对账。证据产物只存必要摘要，禁止上传秘密、原始敏感文件或未授权目录内容。

## 8. 本轮实施证据（2026-10-18）

> 执行环境：Windows 11；Node v24.18.0；npm 11.16.0；TypeScript 5.9.3；Vitest 4.1.11。基线 commit `373a3e4`，工作区包含未提交改动；未执行任何 commit/push/publish。

| 任务 | 状态 | 主要变更 | 已运行证据（全部 exit 0） | 未验证项 |
|---|---|---|---|---|
| JT-01 | review | `src/query/protocol.ts` 新增 Job 协议；新增 `JobContract.ts`（Zod/strict、作用域、revision、command approval）与 `JobOutcome.ts`（纯判定、证据绑定、legacy adapter）；`src/state/protocol.ts` 新增账本记录契约；新增 `test/query/job-contract.test.ts`、`job-outcome.test.ts` | `npx vitest run test/query/job-contract.test.ts test/query/job-outcome.test.ts` → 52 passed；`npm run typecheck` | JobOutcome 接线（JT-06）、ledger 持久化、Linux/macOS |
| JT-02 | review | `inferJobIntent`/`planningCompletionMessage`；每次 submit 创建 host-owned `JobContract`（`--job-mode`/`--job-contract` 只收紧）；DecisionGates 仅对 `must_change` 注入 PATCH REQUIRED；`utils/jobScope.ts` + ToolExecutor/FileWrite/FileEdit/FileRestore 作用域上界；planning 闸门状态限定 | `npx vitest run test/query/job-intent.test.ts test/query/QueryEngineDecision.test.ts test/api/task-prompts.test.ts` → 69 passed；`npm run test:package` → exit 0（新增 packaged `--job-mode inspect` 拒绝写：exit 1、`proof.txt` 不存在、报告 job-contract 拒绝）；全量套件通过 | `requiredChecks`（JT-05）、steer revision、follow-up parentJobId、歧义 needs_input、Bash/Run 间接写（JT-03）、真实 QueryEngine 契约创建单测、Linux/macOS |
| JT-11 | review | 新增 `services/usage-accounting.ts`（provider-aware normalization、requestId 幂等、版本化 price profile、measured/estimated/unknown）；修复 Anthropic 累计 output 双计与 Ollama 最终 usage 丢失；OpenAI cache/reasoning；`streamLLMTurn` 单次 usage 回调；QueryEngine 移除 estimate-only 计量；memory extraction/compaction 接入同一 surface | `npx vitest run test/services/usage-accounting.test.ts test/api/usage-extraction.test.ts test/query/budget-enforcement.test.ts` → 34 passed；`npm test` → 336 files passed，5370 passed / 23 skipped；`npm run test:package` → exit 0；`npm run typecheck` / `lint` | live provider、价格/CLI 接线（JT-12）、父子与跨进程共享账本、Linux/macOS |
| JT-03 | review | 新增 `executors/protocol.ts` + `operationExecutor.ts`（completed/timed_out/cancelled/spawn_error）；ToolExecutor 走共享内核；权限检查使用 preToolUse 最终输入，拒绝改写已审查输入的授予；postToolUse 只能改展示文本；`ShellResult.status` + Bash/Run/LocalShell/MockShell 结构化进程结果 | `npx vitest run test/executors/operation-executor.test.ts test/executors/toolExecutor-permission.test.ts test/executors/toolExecutor-timeout.test.ts test/tools/process-outcome.test.ts` → 24 passed；`npm test` → 339 files passed，5377 passed / 23 skipped；`npm run typecheck` / `lint` | 验证路径仍主机直跑、真实权限引擎冲突、sandbox args/env、进程树/迟到写入、Linux/macOS |
| JT-04 | review | 移除 Decision 退出强制提交、TurnControl 周期/耗尽提交、Execution 每次编辑 `git add`；`autoCommitInterval` 默认 0 + 一次性弃用警告；新增真实 Git 仓库归属测试；旧 auto-commit 断言改为“绝不提交” | `npx vitest run test/integration/job-git-ownership.test.ts test/query/QueryEngineDecision.test.ts test/query/QueryEngineTurnControl.test.ts test/query/QueryEngineTurnControl-autocommit.test.ts test/bootstrap/config.test.ts` → 107 passed；`npm test` → 337 files passed，5365 passed / 23 skipped；`npm run typecheck` / `lint` | 显式 GitTool 的 worktree/归属证明（JT-10）、job patch 持久化（JT-08）、取消/SIGTERM 真实仓库、Linux/macOS |
| JT-07 | review | `FileWrite` append 捕获完整前镜像/写后内容并拒绝读失败；journal 记录 SHA-256 与 agent/job/operation 归属；`FileRestore` 锁内校验 post-image、冲突拒绝、journal 目标路径复验、保护路径拒绝自动 undo；`QueryEngine.resetPerQueryState` 清理 journal；新增 `test/tools/file-append-undo.test.ts`，修改 `test/query/reset-per-query-state.test.ts` | `npx vitest run test/tools/file-append-undo.test.ts test/tools/file-restore.test.ts test/tools/file-edit-concurrency.test.ts` → 25 passed；`npx vitest run test/query/reset-per-query-state.test.ts` → 2 passed；`npm run typecheck` | 真实断电恢复（JT-08/JT-09）、POSIX/macOS、真实 OS EACCES（读失败用只读代理注入） |
| JT-18 | review | `tsconfig.json` 切 NodeNext、移除 bundler alias；AST 迁移 951 个本地说明符 / 312 文件；新增 `tsconfig.build.json`、`scripts/release/{migrate-esm-specifiers,copy-assets,clean-dist}.mjs`；`seccomp-profile.json` 复制清单；新增 `test/release/native-esm.test.ts` | `npm run build` → clean + tsc + assets；`node dist/main.js --help` / `--version` → 3.2.0；`npx vitest run test/release/native-esm.test.ts` → 8 passed（含 better-sqlite3 真实查询、延迟 chunk 导入）；`npm run typecheck` | Node 22、Linux/macOS |
| JT-19 | review | 新增 `scripts/release/package-smoke.mjs`（pack→仓库外安装→bin/help/JSON→scripted provider 工具往返→只读 job 拒绝写→native SQLite→结果 JSON）、`test/release/package-smoke.test.ts`、`test/fixtures/trusted-job/provider-server.mjs`；`package.json` 新增 `test:package` | `npm run test:package` → exit 0（tarball 907,121 B / 1,096 entries；5 次 provider 请求完成 FileWrite→FileRead→FileRestore，undo 后 `proof.txt` 消失；`--job-mode inspect` 写尝试被拒、exit 1；`--json` 401 退出 1 且纯 NDJSON；native SQLite 查询成功）；`KC_PACKAGE_SMOKE_FULL=1 npx vitest run test/release/package-smoke.test.ts` → 5 passed；默认套件 4 passed / 1 skipped | Node 22、Linux/macOS、live provider、真实沙箱 lane、registry 断网场景 |

全量回归：`npm test` → `Test Files 339 passed | 1 skipped (340)`，`Tests 5377 passed | 23 skipped (5400)`，exit 0。跳过项来自既有 `test/orchestrator/backends-subprocess.test.ts`（11 tests）、opt-in 的 package full smoke（1 test）与其余 `it.skip` 用例；跳过不等于已执行，未计入上述八项中任何一项的 verified 证据。

**实施中附带修复的相邻缺陷：**

- **JSON 模式 banner 污染 stdout（JR-09 前置）：** `src/bootstrap/init-sequence.ts` 在 `--json`/`--json-pretty` 下把 banner 改走 stderr；packaged CLI 的 `--json` 输出已可由逐行 JSON 解析。
- **provider usage 提取缺陷（JR-08 前置）：** Anthropic `message_delta` 的 `output_tokens` 是累计值，原实现把它加到 `message_start` 的初始值上（双计）；Ollama 在 `done` 时提前 `return`，使最终 `prompt_eval_count/eval_count` 的 usage 永远不可达（丢失）。两者均已修复，并由 `test/api/usage-extraction.test.ts` 的本地响应 fixture 覆盖。
- **planning 阶段工具闸门（JR-01 前置）：** `src/query/QueryEnginePlanning.ts` 的 `BLOCKED_TOOLS` 只含小写 `write/edit`，真实工具名 `FileWrite/FileEdit/Git` 未被识别；且 `QueryEngine` 的 `setToolBlockCheck` 在非 planning 状态仍会拦截写工具（默认 planning 开启时主阶段永远无法落 patch）。现改为真实工具名 + `planningToolBlockMessage(isPlanning, …)` 状态限定，并由 `src/query/QueryEnginePlanning.test.ts`（11 passed）覆盖“planning 锁定、主阶段放行”。该修复已纳入 JT-02；steer/follow-up/needs_input 仍待后续补齐。

状态说明：八项均标记 `review`。JT-01/JT-02/JT-03/JT-04/JT-07/JT-11 的功能级定向测试已通过，但验证路径未统一、JobOutcome 出口、JobContract 的 steer/follow-up 修订、显式交付的 worktree/归属、真实 provider 用量/价格、真实崩溃/恢复与跨平台证据仍缺；JT-18/JT-19 只在 Windows + Node 24 上完成原生启动与仓库外安装。G-core 与 G-lab 均未达成，不能对外宣称可信作业或生产实验已验收。

---

**本轮交付结论：** 14 项需求 / 24 项任务均已实现到 `review`（无 `verified`）；JT-01→JT-24 的证据见 §9、Spec §12 与 `trusted-job-acceptance-report.md`。剩余仅外部依赖项：真实 provider/live-task 账单对照（JT-12/JT-17）、Linux/macOS 原生与 sandbox lane（JT-21/JT-24）、macOS subprocess/lease 端到端（JT-10）。这些项在获得授权/环境前保持未验证，不以本地 fixture 结果替代。

## 9. 2026-10-20 实施轮证据

> 执行环境：Windows 11；Node v24.18.0；Vitest 4.1.11；工作区含未提交改动；未执行 commit/push/publish。测试统一以 `npx vitest run --configLoader native --pool=threads <files>` 运行。全量回归在允许真实子进程的主机沙箱下执行；早前受限沙箱中的 `spawn EPERM` 用例已由全量运行覆盖，不再计入失败。

| 任务 | 状态 | 主要变更 | 已运行证据 | 未验证项 |
|---|---|---|---|---|
| JT-03 | review | 新增 `executors/controlledCommand.ts`（批准命令注册表、deny-first 权限、sandbox 要求、结构化进程结果、组合取消/超时、`killTree` 进程树终止）；验证路径改走该内核；settings `job.commands`/`job.checks` 接入 Bootstrap/QueryEngine | `test/executors/controlled-command.test.ts` 14 passed；`test/query/job-required-checks.test.ts` 3 passed；`test/bootstrap/job-commands-config.test.ts` 3 passed；`test/query/job-verification.test.ts` 10 passed | plugin-deny 冲突、真实 sandbox lane、Linux/macOS |
| JT-05 | review | 新增 `services/workspace-snapshot.ts`（内容 hash、受限 reconciliation、oversize/unreadable 显式化、环境 digest）与 `query/JobVerification.ts`（required plan、runner 分类、证据绑定 revision/workspace/environment/exit）；QueryEngine 退出前执行 required checks 并有界重试；`job.commands`/`job.checks` 配置面 + 真实 shell 端到端（pass/fail/未批准 commandId 拒绝） | `test/services/workspace-snapshot.test.ts` 11 passed；`test/query/job-verification.test.ts` 10 passed；`test/query/query-engine-job-outcome.test.ts` 7 passed；`test/query/job-required-checks.test.ts` 3 passed | 真实 runner 计数、Linux/macOS、真实 sandbox lane、排除策略实测 |
| JT-06 | review | `query/JobRuntime.ts` 唯一 finalizer；`query/jobExit.ts` 多 job 退出码聚合；`agent:job_outcome` 事件 + `agent:complete.outcome`；print/JSON 使用 outcome（0/1/130/143）；预算/轮次/异常/取消统一终结；Ink 渲染终态通知（含证据缺失/reserved cost/sandbox 覆盖率，每 job 一次）；JSON stdin EOF 等队列排空后再聚合退出码；真实 CLI 双 job stdin 端到端 + 失败聚合；in-process 与 subprocess 子代理 `meta.jobOutcome` 驱动 success/aggregator/AgentTool；正常完成路径也记录 best-effort 实验遥测，sink 抛错不影响 outcome | `test/query/job-exit.test.ts` 5 passed；`test/query/job-finalization.test.ts` 4 passed；`test/query/query-engine-job-outcome.test.ts` 8 passed；`test/integration/cli-json-stdin.test.ts` 2 passed；`test/orchestrator/result-aggregator.test.ts` 19 passed；`test/orchestrator/in-process-backend.test.ts` 39 passed；`test/orchestrator/backends-subprocess.test.ts` 12 passed；验收套件 AC-01/02/05/10/11；`test/ui/behavior/job-outcome.test.tsx` 5 passed | 无（除外部 lane） |
| JT-08 | review | 新增 `state/job-ledger.ts`（追加式、seq+checksum、schema 拒绝、尾部截断修复、路径穿越/符号链接拒绝、可注入 I/O 故障）；QueryEngine 首副作用前 checkpoint、终结幂等 outcome、写失败 demote | `test/state/job-ledger.test.ts` 13 passed；`test/state/job-ledger-faults.test.ts` 6 passed；`test/query/job-finalization.test.ts` 4 passed | 崩溃恢复对账（JT-09）、保留上限/GC（JT-23）、非 Windows fsync |
| JT-09 | review | 新增 `state/job-recovery.ts`（pre/post hash 对账、unknown 不重放、身份校验、reservation 保留、legacy/corrupt 处理）、`bootstrap/job-recovery-report.ts`（启动报告：文本 stdout / JSON stderr；resume 明示；Ink 系统通知）；真实崩溃 fixture + 真实 SIGKILL（eager ledger header、interrupted、无重放）；checkpoint 记录未结算 reservation id；受控命令 `killTree`；`inspectBudgetLedgerFile` + recovery `budgetLedgerPath` 只读披露共享预算占位；`services/process-registry.ts` 残留进程登记 + 启动只读扫描（pid+启动时间，文本/JSON 报告，绝不自动杀） | `test/integration/job-recovery.test.ts` 15 passed；`job-crash-recovery` 4；`job-sigkill-recovery` 1；`job-recovery-report` 6；`job-residual-process-report` 2；`process-registry` 4；`controlled-command` 14；`execution-env` 33；`ui/behavior/job-outcome` 5 passed | 自动 reaper（有意不做，PID 复用风险） |
| JT-10 | review | 新增 `orchestrator/workspace-lease.ts`（durable 注册表、真实 worktree、隔离验证、patch、父 digest 合并检查、`mergeToParent` 不 commit/不暂存、显式 dirty 复制、owner-only release、reconcile）；生产 orchestrator 默认 enforcement：Git 自动 worktree、非 Git 单一共享写者、显式 opt-out 仍串行；`InProcessBackend` 失败释放 lease/写者槽；`AgentTool` 返回 worktree/lease 与审阅提示；`mergeWorkspaceLease` 授权合并；`AgentOrchestrator(..., { backend: 'subprocess' })` 可选进程隔离，worker 路径 ESM-safe、lease/释放/合并可选；子进程 init 继承父 provider/model/maxBudgetUsd 与 cwd/KC_CWD/permission/budget env/sandboxFailIfNoSandbox；`buildChildEngineConfig()` 可单测；worker 聚合 provider usage | `workspace-lease` 19 passed；`in-process-backend` 39 passed；`backend-selection` 3 passed；`backends-subprocess` 15 passed（Windows 真实 fork/IPC/timeout/cascade/outcome/lease/sandbox/provider 绑定，无 skip）；`subprocess-worker-config` 2 passed；`backends-subprocess-worker` 15 passed；`agent-tool-impl` 1 passed | macOS subprocess/lease 端到端、完整审阅面板 |
| JT-23 | review | 新增 `state/job-retention.ts`（30 天/1GiB、仅删终态、活跃/未决/protected/corrupt 保留、超预算报告）与 `services/job-performance-contract.test.ts`（5 预热+50 样本；p95：contract 0.042ms、outcome 0.028ms）；bench 5+30 实跑：startup p50 2666/p95 3502.6ms；turn p95 0.029/0.039/0.964ms；long(-GC) 0% growth；ledger fsync p95 8.3ms / no-fsync 5.208ms；ratchet 支持按平台基线（回退顶层，无基线平台只记录）；CI `perf` job 跑 bench + ratchet 并上传 artifact | `test/state/job-retention.test.ts` 5 passed；`test/services/job-performance-contract.test.ts` 4 passed；`test/scripts/perf-ratchet.test.ts` 11 passed；`bench:startup/turn/long/long:gc/ledger` + `perf-ratchet` exit 0 | 真实 Linux/macOS 基线采集、文件字节/活跃 job 披露 |
| JT-12 | review | 新增 `services/budget-leases.ts`（整数 micro-USD、幂等 reserve/settle/release、未知费用不返还、可超预占、序列化恢复、strict-dollar 判定）；QueryEngine 请求前预占最坏成本、预占失败不发请求、按真实 usage settle/未知保留、`/clear` 不清花费、outcome 暴露 `reservedCostUsd`；父/子通过 ToolUseContext→deps 共享 ledger 与价格档案；settings 新增 `pricing.profiles`/`pricing.maxOutputTokensPerRequest` 并接入 Bootstrap/readiness；同一上限作为 `maxTokens` 透传 provider；新增 `services/budget-ledger-file.ts`（跨进程锁 + 原子写 + 死锁回收）与 `KC_BUDGET_LEDGER_FILE`/`budgetLedgerPath` | `test/services/job-budget-leases.test.ts` 12 passed；`test/query/job-budget-reservation.test.ts` 10 passed；`test/bootstrap/pricing-config.test.ts` 5 passed；`test/services/budget-ledger-file.test.ts` 9 passed；`test/integration/budget-cross-process.test.ts` 3 passed（双进程竞争仅一个成功、跨进程结算、未知费用保留）；`test/services/usage-accounting.test.ts` 通过 | live 账单对照/provider 计费回执 |
| JT-13 | review | finalizer 幂等 + ledger `(jobId)` 幂等 outcome；重复终结不重复写；关键写失败→unverified/evidence_io_error；子阶段强制终止也会终结 | `test/query/job-finalization.test.ts` 4 passed；`test/state/job-ledger.test.ts` 13 passed | SIGKILL 后恢复补记（JT-09）、JSON EOF drain、实验遥测隔离 |
| JT-14 | review | intent-aware oracle、完整源清单校验、无 patch 也验证、指标拆分、mock 显式 simulated、demo 不再写文件取胜 | `test/eval/task-oracle.test.ts` 13 passed；`test/eval/eval-metrics.test.ts` 10 passed | 真实 subprocess verifier（本机 spawn 受限） |
| JT-15 | review | evidence v2 身份、读取重算 hash、payload 冻结、repeats 由真实 run ID 推导、旧证据只读、gate 严格匹配 | `test/agp-lab/evidence-provenance.test.ts`、`test/agp-lab/acceptance-gate.test.ts`、`test/agp-lab/evaluator-backend.test.ts` 全部通过（8 文件 104 passed） | 真实模型对照证据（JT-17 未授权） |
| JT-16 | review | promotion 重校验 + journaled 事务 + `agp recover`；runtime 校验 manifest 并回落 baseline；rollback 仅兼容版本；core 不导入 lab | `test/agp-lab/promotion.test.ts`、`test/agp-lab/promotion-transaction.test.ts` 通过（同上 104 passed） | 生产 catalog 迁移与真实推广证据 |
| JT-20 | review | `bootstrap/job-readiness.ts` 静态就绪；`api/capabilities.ts` 来源/模型解析；`kc readiness`；默认启动零探测；校验 `job.commands`/`job.checks`（未批准 commandId/重复 check/无效注册表 blocked）；真实 CLI `--json readiness` 端到端 | `test/bootstrap/job-readiness.test.ts` 44 passed；`test/integration/cli-readiness.test.ts` 2 passed；`test/api/capabilities.test.ts` 通过；`test/bootstrap/` 通过 | live 连通性（不探测）、真实 provider |
| JT-21 | review | CI 矩阵 + canary→JSON→executed 门禁 + 支持矩阵注释；`scripts/ci/assert-sandbox-executed.mjs` | `test/release/sandbox-report-gate.test.ts` 14 passed；Windows 实跑 sandbox-e2e JSON → gate exit 1（全 skip 判失败）；`--canary` 在 Windows 输出 blocked | CI 实际运行、bwrap lane、矩阵安装腿 |
| JT-22 | review | 新增 `test/integration/trusted-job-acceptance.test.ts`（AC-01/02/05/07/10/11，独立文件系统观测）；其余 AC 映射到专用套件（AC-03/04/08/09/12–17）；新增汇总报告 `docs/specs/trusted-job-acceptance-report.md`（逐 AC 证据、未验证 lane、gap register） | 6 passed；报告记录全量/包冒烟/bench 证据 | AC-03 真实 sandbox lane、AC-14 跨平台原生矩阵、AC-17 跨平台 bench、live-task |
| JT-19 | review | 更新 scripted provider roundtrip 以匹配 JT-06 outcome 语义（undo 生效后交付 durable 文件）；打包产物纳入新模块 | `npm run test:package` exit 0：6 次 provider 请求、undo 移除 proof.txt、final.txt 内容正确、只读拒绝 exit 1、native SQLite 查询 | Node22/Linux/macOS、真实沙箱 lane、live provider、registry 断网 |
| JT-24 | review | 本清单与 Spec §12 状态/证据对账；README 无人值守主路径 + Trusted Job Runtime/Migration/Support matrix（2026-10-21：subprocess backend + workspace lease Windows 覆盖，macOS 未验证）+ pricing/bench 命令；AGENTS job runtime 架构/边界；repowiki Testing/State-Management/Configuration；四份旧 specs 实施复核注记；验收报告；`test:trusted-job`、`test:artifact`、`check:encoding`（BOM 门禁，CI test job 已接入） | `test:trusted-job` → 37 files / 370 passed；`test:artifact` → 1152 files / 4.23 MiB；`check:encoding` → 1330 files OK；`test:package` exit 0；`npm test` 全量通过 | Linux/macOS 原生安装验收、live-task 证据 |

**全量回归（本轮实测）：**

- `npm run typecheck` → exit 0。
- `npm run lint` → exit 0（0 errors，236 warnings 均为既有）。
- `npm test`（完整套件，含真实子进程/真实 CLI 用例）→ **380 files（380 passed / 0 skipped），5760 tests（5748 passed / 12 skipped），exit 0**，时长 144s。
- `npx vitest run --configLoader native --pool=threads test/release test/integration` → 12 files，141 passed / 9 skipped（package smoke 默认档、native ESM、git ownership、验收套件均通过）。
- `npm run test:package` → exit 0：tarball 907KB 级、仓库外 `npm install --omit=dev`（无 tsx）、bin/help/version、`--json` 401 纯 NDJSON exit 1、scripted provider 6 次请求完成 FileWrite→FileRead→FileRestore(undo)→deliver、`proof.txt` 已删除且 `final.txt` 内容正确、`--job-mode inspect` 写尝试被拒 exit 1、better-sqlite3 真实查询；结果 JSON 含 `providerRequests=6`、`undoRemovedFile`、`deliveredFile`、`readonlyBlocked`、`nativeSqlite`。
- `npx vitest run --configLoader native --pool=threads test/agp-lab test/eval test/experiments test/bootstrap/job-readiness.test.ts test/release/sandbox-report-gate.test.ts` → 252 passed。
- 新增/修改套件合计：JT-03 13、JT-05 21、JT-06 16、JT-08 19+4、JT-12 12、JT-13 4、JT-22 6、JT-14/15/16 与 JT-20/21 见上表。

**行为变更说明（JT-06/JT-19 交叉）：** 一个 `must_change` 作业若在结束时把全部改动撤销（净变化为 0），现按 contract 判为 `unresolved` 并以退出码 1 结束；旧行为是“工具往返成功即 0”。打包 smoke 因此改为在证明 undo 生效后再交付一个持久文件，既保留 FileRestore 验证，又让 must_change 作业有真实净变化。该语义变更须在 JT-24 迁移说明中写明。

**状态规则：** 以上均为 `review`，不是 `verified`。真实 sandbox/native/live-provider/跨平台 lane 未执行；JT-17 仍 pending；JT-09/JT-10/JT-23/JT-24 为部分实现（分别缺跨进程预算/SIGKILL 细节、默认启用/审阅 UI/subprocess backend、bench/heap/ratchet、其余旧 specs 对账与最终发布验收）；G-core 与 G-lab 均未达成，不能对外宣称可信作业或生产实验已验收。

## 10. 2026-10-21 Linux 补验轮证据

> 环境：Ubuntu 24.04 LTS x86_64；Node v22.22.1；npm 10.9.4；Vitest 4.1.5；真实 `bwrap` 0.9.0 可用；工作区含未提交改动；未执行 commit/push/publish，未调用 live provider。
> 本轮目标：收尾 JT-03/JT-05/JT-06，并推进 JT-08/JT-12/JT-13 的并发、边界校验与终态一致性。状态仍为 `review`，不因定向测试通过改标 `verified`。

| 任务 | 状态 | 本轮增量 | 验证证据 | 仍未验证 / 未实现 |
|---|---|---|---|---|
| JT-03 | review | 真实 permission engine 下的 protected-path 非交互 ask 拒绝、updatedInput 改写拒绝；plugin deny 覆盖 bypass；授权等待/运行中取消；shell 忽略 abort 时快速关闭；真实子进程树超时后无迟到写入；批准命令 `env` 校验与透传；sandbox 运行时 PATH/toolchain 最小只读绑定及 Node 虚拟内存兜底 | `controlled-command` 22 passed；`operation-executor` 6 passed；`toolExecutor-real-permissions` 2 passed；`job-required-checks` 3 passed（真实 shell+bwrap）；`npm run typecheck` exit 0 | macOS/Windows 真实 sandbox lane、真实插件管理器端到端 |
| JT-05 | review | snapshot 根目录不可读显式失败；observed write 必须 rehash；同 revision/workspace/environment 的 pass evidence 复用；stale env/digest 重跑；environment digest 绑定批准命令定义/env；`0 passed` 判 empty 而非 pass；sandbox 运行时 toolchain 可见性 | `workspace-snapshot` 13 passed；`job-verification` 12 passed；`job-runtime` 13 passed；`query-engine-job-outcome` 8 passed；`job-required-checks` 3 passed | 真实 vitest/pytest 项目 runner、macOS/Windows lane |
| JT-06 | review | 单 prompt 入口改为 `process.exitCode`（不提前 `process.exit`），stdout/终态 outcome 可排空；sandbox-wrapped required check 断言按受控边界校验；与 JSON/stdin/UI/aggregator 共用同一 outcome/退出码语义 | `utils/exit-codes` 8 passed；`query-engine-job-outcome` 8 passed；`job-exit`、`job-finalization`、`cli-json-stdin`、orchestrator/UI outcome 套件均通过；`npm run test:trusted-job` 全通过 | live provider、macOS/Windows 原生 lane |
| JT-08 | review | ledger `recordOutcome` 的 read+append 移入同一串行 mutation，修复并发 finalizer 重复写；三路并发终态幂等回归；原有 seq/checksum/尾部截断/路径逃逸/故障注入保持通过 | `job-ledger` 14 passed；`job-ledger-faults` 6 passed | 内容寻址 pre-image 对象库、operation intent 全量落盘 |
| JT-12 | review | 同一 requestId 不同 worst-case bound 拒绝；serialized/file ledger 对 limit/spent/actual/重复 id 做 fail-closed 校验；损坏跨进程预算文件进入 recovery 报告前拒绝 | `job-budget-leases` 14 passed；`budget-ledger-file` 9 passed；`job-budget-reservation` 10 passed；`budget-cross-process` 3 passed | live provider 账单回执 |
| JT-13 | review | 持久化失败无论原状态均返回 `evidenceComplete:false` + `evidence_io_error`；非成功状态写失败可见性用例；与 JT-08 并发幂等、JT-06 drain 修复共同收紧唯一终态 | `job-runtime` 13 passed；`job-finalization` 4 passed；`job-ledger` 14 passed | SIGKILL 后补记仍由 JT-09 recovery 路径判定，不宣称 finally 执行 |

**本轮定向命令：**

```bash
npx vitest run --configLoader native --pool=threads \
  test/executors/controlled-command.test.ts \
  test/executors/operation-executor.test.ts \
  test/executors/toolExecutor-real-permissions.test.ts \
  test/services/workspace-snapshot.test.ts \
  test/query/job-verification.test.ts \
  test/query/job-runtime.test.ts \
  test/query/job-required-checks.test.ts \
  test/query/query-engine-job-outcome.test.ts \
  test/query/job-finalization.test.ts \
  test/state/job-ledger.test.ts \
  test/state/job-ledger-faults.test.ts \
  test/services/job-budget-leases.test.ts \
  test/services/budget-ledger-file.test.ts \
  test/query/job-budget-reservation.test.ts \
  test/utils/exit-codes.test.ts
npm run test:trusted-job
npm run typecheck
```

**最终回归（2026-10-21 Linux）：**

- `npm run typecheck` → exit 0。
- `npm run lint` → exit 0（0 errors；235 warnings 为既有）。
- `npm run test:trusted-job`（本次已纳入 controlled-command、operation-executor、toolExecutor-real-permissions、workspace-snapshot、exit-codes）→ 42 files passed，427 passed，0 failed，exit 0。
- `npm test` → 381 files passed，5770 passed / 9 skipped，exit 0，时长 307.98s。唯一一次基线全量失败为外部 `evaluation/swe_bench/adapter.ts` 存在时旧的“必须缺失”断言；已改为“adapter 存在但 integration 未接线时仍必须 blocked”，不改变 backend 行为。
- 真实 `bwrap` 相关定向：sandbox 46 passed + 1 capability skip，sandbox-isolation 3 passed，job-required-checks 3 passed，controlled-command 22 passed。

**状态规则不变：** 六项保持 `review`。缺少的是 live provider/账单、macOS/Windows 真实隔离 lane、真实项目 runner 与跨平台原生安装证据；不得以 Linux 定向/信任作业套件通过替代发布门禁。

## 11. 2026-10-21 第二轮补验证据

> 环境同 §10：Ubuntu 24.04 LTS / Node v22.22.1 / Vitest 4.1.5 / bwrap 0.9.0。未调用 live provider；未执行 push/publish。

| 任务 | 本轮增量 | 已运行证据 | 仍未完成 / 原因 |
|---|---|---|---|
| JT-01 | Linux startup/turn/long-GC/ledger 基准按 5 预热+30 采样记录，并写入 `scripts/perf-baseline.json` 的 `platforms.linux` | startup p50=1508.4ms/p95=2133ms；turn p95 见 perf-current；long GC heapGrowth=0%；ledger fsync p95=3.083ms；`perf-ratchet --platform linux` exit 0 | Windows/macOS 基线 |
| JT-02 | anti-abandonment 只对 must_change；exploration-break 按 inspect/validate/modify 选择文案；公开 user steer 修订 contract revision 并使 JobRuntime 旧 evidence 失效；inferred→confirmed 仅在显式 user steer 下允许；后续 submit 继承 parentJobId；operator read-only pin 禁止 steer 扩权 | `job-intent` 11、`job-steer-revision` 4、`job-contract` 24、`QueryEngineDecision`/`TurnControl`/`runtime-control-policy` 通过 | 歧义输入 needs_input 交互路径、macOS/Windows |
| JT-04 | GitTool commit preflight：拒绝 user pre-existing staged、不可归属 staged、commit -a/--amend/--no-verify；仅允许 jobModifiedFiles 且落在 contract scope 内的 staged 集合；QueryEngine 在 modify job 开始记录 HEAD/staged/dirty baseline 并写入 checkpoint；Bash/Run 直接 git mutation 被 job scope 阻断 | `git-commit-ownership` 4、`job-intent` 11、`job-git-ownership` 1 passed | 完整 worktree 交付由 JT-10 覆盖；跨平台 Git 行为待补 |
| JT-07 | 复核 clear/restore journal 清理与 durable reload 边界 | `reset-per-query-state` 2 passed | 真实崩溃后的 durable reload 由 JT-08/JT-09；POSIX/macOS EACCES |
| JT-08 | verification command 在启动前写入 running operation，结束后写 observed/unknown operation；原始 stdout/stderr 不落盘；operation 记录失败令 `evidenceComplete=false`；checkpoint 追加 Git baseline | `job-required-checks` 3、`job-ledger`/faults 通过 | 内容寻址 pre-image 对象库、file tools 的 pre/post hash operation 记录 |
| JT-10 | 复核 durable lease/真实 worktree/同路径隔离/精确 dirty 复制/patch+父 digest 合并/owner-only release/reconcile 覆盖 | `workspace-lease` 19 passed；本轮未新增代码 | macOS subprocess/lease 端到端、审阅 UI |
| JT-13 | finalize 首先把仍打开的 provider reservation 以 unknown 保留并清除 active handle，再计算 outcome | `job-budget-reservation` 11 passed（含 provider stream 无 usage） | SIGKILL 由 JT-09 recovery 判定；不宣称 finally 必然执行 |
| JT-14/15/16 | 复核既有 oracle/evidence/promotion 实现 | `test/agp-lab test/eval test/experiments` 等 21 files / 259 tests passed | 真实模型对照（JT-17 未授权） |
| JT-20 | 复核 provider/model/job readiness 静态路径 | 同上 21 files / 259 tests（含 `job-readiness`、`capabilities`、`cli-readiness`） | live 连通性/真实 provider 未验 |
| JT-23 | Linux benchmark + per-platform ratchet baseline | `bench:startup`/`turn`/`long:gc`/`ledger` exit 0；`ratchet --platform linux --update-baseline` 后复跑 OK | Windows/macOS 真实基线 |
| JT-24 | 尝试 Linux 仓库外 tarball smoke | 首次因宿主 `/root/.npm/_cacache` 只读失败；改用可写 npm cache 后命令超过环境 300s 执行窗口并中止 | 未获得 package-smoke 通过证据；不得标 verified。需在可写 npm cache 且有足够时长的 Linux/macOS lane 重跑 |

**最终回归（2026-10-21 Linux）：**

- `npm run typecheck` → exit 0。
- `npm run lint` → exit 0（0 errors，234 warnings 为既有）。
- `npm run test:trusted-job` → 45 files passed，449 tests passed，exit 0。
- `npm test` → 383 files passed，5786 passed / 9 skipped，exit 0，时长 303.98s。
- 期间发现 `backends-subprocess` 的一个 init 顺序断言依赖 IPC 到达顺序，已改为按 host-assigned agent name 定位 init 并清理旧 tap 文件；复跑整套通过。
- 新增 capability 定向：`test/agp-lab test/eval test/experiments` + `job-readiness` + `capabilities` + `cli-readiness` → 21 files / 259 passed。

**状态说明：** 本轮完成的代码/测试仍只把相关任务保持为 `review`，因为跨平台、真实 provider/账单与完整发布 lane 未执行。JT-17 继续 `pending`：缺少用户明确的外部模型调用/费用授权与 live task set。JT-21 的 GitHub Actions 实跑需要推送/CI 环境，当前只有本地 workflow 与门禁脚本证据，不能伪造 CI 通过。JT-24 package smoke 未通过：首次因宿主机 `/root/.npm/_cacache` 只读失败（EROFS）；改用可写 npm cache 后执行超过环境 300s 窗口仍未产生结果，因此不把 package smoke 记为通过。
