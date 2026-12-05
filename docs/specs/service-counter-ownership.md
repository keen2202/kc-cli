# 服务计数归属

一次提供方请求可以同时产生用量记录、预算消耗和缓存统计。各模块在下表的范围内聚合这些事实。展示消耗、账单或预留时，从相应的所有者读取结果。

| 所有者 | 归属 | 写入和读取 |
|---|---|---|
| `BudgetEnforcer` | 会话和当前轮的 token 消耗、会话预算消耗及工具结果和子 Agent 的阈值判定。 | 使用 `recordUsage()` 记录运行时消耗，通过 `getRemaining()` 和 `getSessionUsage()` 查询。单个工具结果的估算只用于该次阈值判定。[budget.ts](../../src/services/budget/budget.ts) |
| `BudgetLeaseLedger` | 按请求 ID 管理整数 micro-USD 的已结算支出、未结清预留和可用额度。 | 发送请求前调用 `reserve()`，取得实际价格后调用 `settle()`。未知账单保留预留。用 `snapshot()` 查询余额。[budget-leases.ts](../../src/services/budget/budget-leases.ts) |
| `FileBudgetLeaseLedger` | 跨进程共享的租约状态、锁和原子写入。 | 在锁内载入当前租约状态，调用 `BudgetLeaseLedger` 实施变更，再保存同一状态。文件检查器从持久化快照派生汇总。[budget-ledger-file.ts](../../src/services/budget/budget-ledger-file.ts) |
| `UsageAccounting` | 按请求 ID 归一化提供方 token 用量、观测质量和依据版本化价目表计算的实际价格。 | 调用 `record()` 保留实测、估算或未知观测，通过 `getTotals()` 读取汇总。完整的实际成本要求所有记录都有实际价格。[usage-accounting.ts](../../src/services/budget/usage-accounting.ts) |
| `SessionMetricsCollector` | 工具执行次数、成功率、耗时，以及会话的轮次、错误、压缩次数和命令集合。 | 按工具结束事件记录一次。计时接口的 `endToolTimer()` 会调用 `recordToolCall()`。当前仓库由测试构造此收集器。[sessionMetrics.ts](../../src/services/observability/sessionMetrics.ts) |
| `PromptCacheMetrics` | 有界请求窗口内的提示词缓存读取、创建、未命中 token 和派生命中率。 | `record()` 接收一次调用的缓存 token，`getSnapshot()` 汇总当前窗口。当前引擎构造了收集器，运行路径的提供方账单仍由 `UsageAccounting` 记录。[promptCacheMetrics.ts](../../src/services/observability/promptCacheMetrics.ts) |

`JobBudgetGovernor` 用相同的请求 ID 串联用量观测和租约结算，并把成本和 token 镜像给运行时预算守卫。报表的实际成本来自用量汇总，预留金额来自租约快照，运行时限额来自预算守卫。[JobBudgetGovernor.ts](../../src/query/JobBudgetGovernor.ts)
