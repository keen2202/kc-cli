# Linux 无头作业内核 Rust 迁移评审

首批迁移从纯 `JobOutcome` 判定开始。文本 `inspect` 原型已经通过独立分发与性能门槛，且 TypeScript 能读取它的持久化记录。作业授权、受控执行、预算和恢复共同决定生产终态，按以下顺序迁移可以逐项验证这些行为。[原型结果](../../prototypes/kc-rust/README.md#linux-feasibility-result) · [可信作业运行时规范](trusted-job-runtime-spec.md)

## 已验证的边界

- 对同一已校验合同和已观察事实，原型的成功、provider 失败、工具拒绝、取消及工作区变更终态与 `computeJobOutcome` 的完整输出一致。`reasons` 按首次观察顺序去重，`stopReason` 单独按优先级选择。取消与工作区变更同时发生时，输出 `reasons = ["sigterm", "scope_violation"]`、`stopReason = "scope_violation"` 和退出码 `1`。[判定实现](../../src/query/JobOutcome.ts) · [对照测试](../../prototypes/kc-rust/verify.mjs)
- 流式 Rust 作业收到真实 `SIGKILL` 后，TypeScript 从已落盘的 v1 合同恢复出 `interrupted`，终态为空。恢复前后账本内容及工作区一致，此用例只覆盖首个副作用之前的中断。[恢复实现](../../src/state/job-recovery.ts) · [对照测试](../../prototypes/kc-rust/verify.mjs)
- 性能对照限定于 Linux 上脚本 provider 的纯文本 `inspect`。原型每个作业抓取两次工作区快照，TypeScript 在作业未执行写操作且没有必选检查时允许输出 `unobserved`。后续差分测试按实际是否需要快照传入对应事实，并用等价工作负载重测吞吐和内存。[快照选择](../../src/query/JobRuntime.ts) · [基准驱动](../../prototypes/kc-rust/benchmark.mjs)

## 实施顺序

| 阶段 | 交付与验收 |
| --- | --- |
| 1. 终态判定 | 在 Rust 原型 crate 中提取纯判定模块，使用 `JobOutcomeInput` 对应的事实和现有 v1 输出。用同一组事实分别运行 TypeScript 和 Rust，逐字段比较六种状态、原因顺序与优先级、退出码、成本质量和产物变更。覆盖必选检查的命令 ID、合同版本、工作区摘要、时间与退出码，验证旧证据、全跳过和空集合的处理。测试驱动使用 TypeScript 作为对照。 |
| 2. 合同和持久化 | 迁移 v1 合同校验与修订，以及账本读取、恢复报告和写入。保持 host 分配身份、建议仅可收窄、修订后重新绑定证据。用已经存在的 TypeScript 账本和 Rust 账本双向验收校验和、序号、残尾和损坏处理。每个作业设一个写入者，持久化检查点后才执行可能产生副作用的操作，持久化终态后再发送事件。以内容哈希解释已知操作，向操作者报告未知外部影响和未结算预占。 |
| 3. 执行、验证和预算 | 先在 Linux 验证受控执行，再接 provider 和子代理。复现现有权限判定顺序、保护路径、工作区租约、沙箱、超时和取消。由宿主管理必选检查的批准命令 ID，按交付内容生成证据。以整数 micro-USD 在请求前预占并按真实用量结算，结果未知时保留预占。使用真实 bubblewrap 完成隔离测试，并验收进程中断、写入失败、子代理争用和跨进程预算状态。 |
| 4. 无头预览 | 单独分发 Linux 预览二进制，按进程选择运行时。使用现有版本化 NDJSON、`JobOutcome` 与退出码，给每个新作业分配唯一账本写入者。先比对同样的完整作业负载，再评审兼容性和性能。生产启动切换前，在同一试验中验证 TypeScript 回退读取 Rust 留下的作业和预算状态，以及人工处理未知影响。 |

可直接用于设计和验收的现有实现包括[合同校验](../../src/core/job-contract.ts)、[作业账本接线](../../src/query/JobExecutionLedger.ts)、[受控命令运行](../../src/executors/controlledCommand.ts)、[跨进程预算账本](../../src/services/budget-ledger-file.ts)和[可信作业测试命令](../../package.json)。生产切换评审需要已通过的差分矩阵和真实隔离证据，以及等价工作负载上的首文本延迟、长会话 RSS 和逐作业延迟。Ink、JavaScript 插件和其他平台有各自的互操作与发布验证周期。
