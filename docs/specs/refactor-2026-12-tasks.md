# 重构任务清单（refactor-2026-12）

> 配套文档：`docs/specs/refactor-2026-12-spec.md`
> 约定：每个任务是一个可独立合并的 PR 单元；标注 `[P]` 的任务可与同阶段其他任务并行。
> 完成定义：代码合并 + 对应闸门通过 + 该任务涉及的文档同步。

## 2026-12-05 收尾优先级修复与全量复验

- **P0 沙箱回退缺陷**：`SeccompSandbox.isAvailable()` 新增 `which bwrap` 检查，避免无 `bwrap` 的 Linux 主机误选 `seccomp` 导致 `wrapCommand()` 拼装 `bwrap --seccomp` 触发 `exit 127`；同步完善 `src/services/sandbox/sandbox.test.ts` 的无 `bwrap` 回归测试与真实后端跳过条件，修复 `test/query/job-required-checks.test.ts` 在无 `bwrap` 环境下的 2 项失败。
- **P1 依赖安全审计门禁**：执行非破坏性 `npm audit fix` 并将 `vitest`/`@vitest/coverage-v8` 升级至 `^4.1.12`，清除 27 项漏洞中的全部 2 项 critical、6 项 high 和 18 项 moderate；针对唯一剩余需 `zod@4` 破坏性升级的 `GHSA-mrhx-c7xc-m3w5`（遵循方案 §3.3 非目标），新增 `scripts/ci/check-audit.mjs`（`npm run check:audit`，到期日 `2027-03-05`）与 `test/scripts/audit-gate.test.ts` 并接入 `.github/workflows/ci.yml`。
- **P2 细节清理**：删除 `src/api/OpenAICompatibleClient.ts` 未使用的 `canonicalStringify` 导入；为 `src/query/QueryEngine.ts` 的 `getSessionContext: getState` 补齐 `@global-state` 注释。
- **全量验证**：`check:encoding`、`check:audit`、`lint`（0 errors）、`typecheck`、`refactor:check`（0 环 / 0 越层）、`build`、`test:artifact`（1,336 文件）全通过；全量 406 个测试文件全绿，5,988 项通过、10 项环境性跳过。剩余仅需外部/人工签收的 T27（真实模型灰度）、T28（12 项人工冒烟）与 T35（GitHub 远端 PR 实跑）。

## 2026-12-05 T27/T35 终端与门禁复验

- 依赖图改用 TypeScript 语法树识别同行的静态导入、字面量动态导入、内联类型和转出，跳过示例字符串与注释。结构门禁同时比较每条越层路径的依赖数量。同一类别从 1 条增到 2 条时，常规检查、更新基线和 PR 基线比对均拒绝放行。生产依赖环和越层依赖仍为 0。
- 用实际终端复现恢复后 `/clear` 的双跑差异。旧 Hook 批处理清空和确认提示，导致已恢复的历史重新出现。现在一项状态更新完成清空和提示，AppRoot 行为用例覆盖恢复后清空。
- 调试复跑还捕获到旧侧栏先显示运行中的工具、新侧栏等待合帧的短暂差异。双跑在持续流中记录帧间差异及字段，在收尾后的检查中判定差异是否失败。未收尾事件仍使灰度失败。
- 用本机模拟提供方在真实伪终端复跑 12 项场景。初次会话和恢复会话分别比较 56 和 9 个事件，两次均以 0 退出，收尾差异和未收尾事件均为 0。真实模型和人工验收待完成。
- 交付版全量 405 个测试文件通过，5,983 项通过、9 项跳过。行覆盖率 88.51%，各模块通过覆盖率门禁及目标分支比对。发布清单核验 1,340 个文件，包外安装冒烟通过。GitHub 凭据仍无效，远端 PR 门禁待实跑。

## 2026-12-05 T09/T12 契约迁移收尾

- 生产、测试和基准脚本中的共享消息、工具调用、流事件和作业契约已改为从 `core` 导入。删除 `query/protocol.ts` 的临时转出和 `api/index.ts` 的请求类型转出。查询阶段共用 `QueryEngineEvent`，输入消息的 ID 和时间戳由会话状态生成。`QueryEngine` 的静态导入数仍为 35。
- 类型检查、构建和 89 项架构、协议、事件快照及就绪检查用例通过。文件依赖环和越层依赖均为 0。Knip 报告未使用文件 0、未使用值导出 2、无法解析的导入 0，单独统计的未使用类型导出从 135 项减至 127 项。
- 在隔离副本中复跑全部 405 个测试文件，5,977 项通过、9 项跳过。行覆盖率 88.51%，各模块通过覆盖率门禁与目标分支基线比对。发布清单与包外安装冒烟再次通过，包内文件数为 1,340。

## 2026-12-05 T34/T35 依赖与交付验收

- CLI、ACP、MCP 和 WebFetch 共用一个版本读取模块。工具清单与注册表单例各有归属，Agent 和 SQL 的惰性实现从各自的协议读取输入类型。SQL 工具入口和执行端共用原有权限判断。
- 文件依赖环从 5 降至 0，越层依赖为 0。更新结构基线并对照目标分支基线验证通过。Knip 仍报告未使用文件 0、未使用值导出 2、无法解析的导入 0。`AGENTS.md` 已同步作业契约归属与架构门禁。
- Node 22 的 40 个专项文件、510 项用例通过，涵盖构建入口关联的启动模块、ACP 和 MCP 握手、WebFetch 请求头、SQL、注册表以及 63 组权限判定。Agent 用例从注册后的工具入口运行，并核对编排器收到同一工具池。类型检查、Lint、编码检查与构建通过。
- 首次全量运行时，SIGKILL 用例在账本文件创建后立即终止 CLI，遇到了作业头尚未写入的竞态。用例现等脚本提供方收到第一个请求再发送 SIGKILL，并核对实际退出信号。另有两项用例直接验证 CLI `--version` 和清单读取失败时的 `0.0.0` 回退。
- 当前交付版在有本机回环和子进程支持的隔离副本中通过全部 405 个测试文件，5,977 项通过、9 项跳过。行覆盖率为 88.50%，各模块通过覆盖率门禁，含目标分支基线比对。`bootstrap` 为 74.39%，`utils` 为 90.71%，现有模块门槛无需调整。
- 发布清单核验 1,340 个文件，包外安装冒烟验证了 `kc --version` 的 `3.2.0`、JSON 错误退出、工具往返与撤销、只读契约和原生 SQLite。
- 对干净 HEAD 与当前交付版同机各预热 5 次、采样 30 次。两份副本均关闭记忆和实验功能，启动 p50 从 946.0 ms 变为 945.2 ms，低于 20% 的回归上限。真实模型灰度、人工验收以及 GitHub PR 实跑待完成。

## 2026-12-05 权限三态与度量验收

- 使用同一组有效输入，在 `8df64d1` 和当前工作树通过真实 `ToolExecutor.batchPermissionCheck` 比较 `src/tools/` 下的 21 个工具。每个工具各匹配一条 allow、ask 和 deny 规则，63 组结果中的行为、原因类型及返回输入全部相同。新增的表驱动测试锁定工具自身判定与策略规则的优先级。权限、执行器、结构和覆盖率闸门专项共 116 项通过。
- 重构度量的文本和 JSON 输出新增扇出排行，按每个源文件的唯一相对依赖计数。基线记录 Knip 6.32.2 的本次观测值，未使用文件 0、未使用值导出 2、无法解析的导入 0。结构基线更新会保留该观测，提供 `--knip-report` 时可换成新报告。
- 对干净 HEAD 与当前源码同机各预热 5 次、采样 30 次，启动 p50 为 854.8 ms 和 972.8 ms，增幅 13.80%，低于 20% 上限。

## 2026-12-05 持续流灰度与全量复跑

- T27 现在在持续流式输出期间定期比较，流结束后再核对已收尾的投影。退出或卸载时还未收尾的事件会计入报告并使灰度失败。两条 AppRoot 行为测试先在旧实现上复现缺口，再在修复后通过。
- 本机脚本提供方驱动真实伪终端。完整流式会话的 11 个检查点覆盖 34 个事件，非预期差异和未收尾事件均为 0。第二个会话先完成一轮再中途退出，报告了 9 个未收尾事件，进程返回失败。
- 在隔离副本中连续重录六份事件快照，两次结果及交付夹具逐字节一致，七项事件契约通过。
- 通过标准输入直接运行真实 CLI 和进程内提供方夹具。两个成功作业退出 0，一失败一成功的批次退出 1，两批均为每作业输出一条终态 NDJSON 并写入对应账本。离线 `readiness` 对已批准和缺失命令分别输出有效 JSON 并退出 0 和 1。
- 默认沙箱下的全量复跑执行了 403 个测试文件，386 个通过、17 个失败。5,895 项通过、65 项失败、17 项跳过，未产出可用的全量覆盖率摘要。失败日志包含回环监听和子进程启动的 `EPERM`。失败文件及进一步缩小的 CLI 契约复跑都遇到自动权限审批超时。

## 2026-12-05 PR 基线保护与 T27 灰度入口

- PR 覆盖率步骤读取合并提交第一父提交的基线。模块仍在用时，闸门拒绝降低或删除其基线，也拒绝从报告中漏掉该模块。本地以同一个模拟合并提交执行工作流命令，保留 81.86% 的基线通过，降为 81.85% 时失败，即使实测为 90%。
- T27 的开发入口在临时目录装配当前 Hook 和 `8df64d1` 的旧 Hook。两者订阅同一事件总线，界面使用当前投影。比较在事件间歇进行，记录事件数、差异字段和已确认的旧工具失败显示差异，报告仅含计数与字段名。
- 脚本提供方通过进程内测试夹具驱动真实伪终端，单轮 9 个事件的双跑未发现非预期差异。AppRoot 行为测试另外核对已知工具失败差异和可报告的字段漂移。
- UI、转向、架构和覆盖率脚本专项共 596 项通过。全量覆盖率复跑的自动权限审批超时。

在已配置真实模型的开发检出中，使用同一个工作区和原有 CLI 参数开启一次灰度会话。

```bash
KC_UI_PROJECTION_COMPARE=1 node scripts/ui/projection-canary.mjs --cwd /path/to/workspace
```

按 Phase 4 的检查项操作一轮，等作业回到空闲再退出。核对报告中的事件数大于 0、收尾后的非预期差异和未收尾事件均为 0。报告另列持续更新期间的帧间差异。入口默认关闭双跑，启用后若缺少运行事件、收尾后出现非预期差异或存在未收尾事件则返回失败。真实模型灰度、人工验收和 GitHub PR 实跑待完成。

T28 人工冒烟在独立测试工作区逐项核对。退出前记录失败的步骤和终端表现。

| 场景 | 操作和预期表现 |
|---|---|
| 启动 | 打开交互界面，核对模型、模式和输入焦点。 |
| 续话 | 连续提交两轮，首轮消息仍在，第二轮可引用首轮内容。 |
| 流式 | 请求较长回复，正文随增量刷新，结束后仅有一条最终回复。 |
| 工具审批 | 触发需确认的工具，检查详情并用 Esc 返回，分别确认或拒绝。若有并发审批，按出现顺序处理。 |
| 中断 | 在流式输出时按 Ctrl+X，终态后回到输入焦点，已键入的草稿仍可提交。 |
| 切换模型 | 用 `/model <name>` 切换到已配置模型，核对状态栏和下一轮调用。 |
| 清空 | 执行 `/clear`，核对旧对话清除且可继续输入。 |
| 会话恢复 | 完成一轮后退出，在同一目录以 `--continue` 重启，核对历史恢复及续话。 |
| 命令面板 | 用 Ctrl+K 打开，搜索并执行一条命令，重新打开后用 Esc 返回输入框。 |
| 多面板 | 在宽终端用 Ctrl+T 切换侧栏，再缩窄终端，核对正文、状态栏和输入位置。 |
| 退出确认 | 空输入时按 Ctrl+D，分别验证 Esc 返回和确认退出。 |
| 错误条 | 在测试提供方返回错误时核对错误条和后续输入焦点。 |

## 2026-12-05 PR 闸门与 UI 双跑复验

- 新增 `test/architecture/refactor-size.test.ts`。CI 的常规 Vitest 作业按 TypeScript 语法树约束函数长度，并核对生产文件、AppRoot、启动模块和 QueryEngine 门面的体量上限。34 项架构测试通过。临时副本验证了超长文件、跨行函数签名和额外导入会被拦截。
- Node 22 的 CI 覆盖率阶段现在在 PR 中也校验模块基线。覆盖率收集与 `coverage:ratchet` 共用一次 Vitest 产出的 JSON 摘要。本地核对工作流顺序，并用同一份 UI 基线验证 81.86% 放行、81.85% 失败。GitHub 实际 PR 运行待验证。
- 在临时副本中从 `d7b098a^` 载入旧 Hook，使新旧 Hook 订阅同一事件总线并在同一轮 React 提交后比较状态。12 个检查点中有 11 个一致，涵盖 300 条历史恢复、合并刷新、同名并行工具、思考链、错误恢复和终态。唯一差异是已确认的工具 `isError` 显示修正，当前卡片与侧栏均显示失败。真实模型使用和人工验收待完成。
- 全量覆盖率复跑的自动权限审批再次超时，本轮结果来自架构专项、同源 UI 双跑和覆盖率闸门样本。

## 2026-12-05 体量收尾与回归验证

- `ToolExecutor` 将审批详情、操作审计和最终输入授权移至各自的模块或方法。单次与批量权限检查共用权限调用。受控命令按注册、授权和执行拆分，作业恢复的操作核对和验证输出解析各有独立模块。
- 启动配置拆分出 Zod schema 和分领域的环境变量解析，启动入口提取版本信息与会话查找。用同一套输入对照拆分前后的实现，41 个环境变量的 701 个输入在配置层与 Zod 校验结果上全部匹配，实际日志中的 245 条告警也一致。
- `QueryEngine` 把退出验证和补丁重试交给验证模块，压缩结果和工具权限上下文分别归属压缩和执行模块。门面缩至 863 行，直接导入从 37 条降至 35 条。
- 仓库度量中，超过 400 行的文件从 28 个降至 24 个，至少 100 行的函数从 27 个降至 22 个，最大文件从 1,129 行降至 890 行。TypeScript AST 全量扫描显示最长函数从 267 行降至 233 行。依赖环为 5、越层依赖为 0，结构基线已收紧。
- 真实终端复验发现，作业仍在收尾时按 Enter 会重入 `submitMessage`，导致查询状态机冲突。现在等作业退出后才接受下一次提交，等待期间保留编辑器草稿。新增的 AppRoot 行为测试先复现重入，再验证作业收尾及 Ctrl+X 取消期间的草稿和提交顺序。
- 在终端竞态修复前，Node 22.23.5、Vitest 4.1.5 下全量 401 个文件通过，5,958 项通过、9 项跳过。整体行覆盖率为 88.44%，模块覆盖率闸门全过，`bootstrap` 的基线升至 73.81%。修复后，UI 与转向专项的 554 项全部通过，UI 行覆盖率 81.89%，高于 81.86% 的基线。全量复跑的自动审批超时。类型检查、Lint、编码和结构检查均通过。
- 修复后的 `test:artifact` 核验了 1,316 个包内文件。
- `test:package` 使用可写的临时 npm 缓存、离线依赖和本机测试提供方复跑通过。包外安装验证了 bin、JSON 错误退出、工具写入与撤销、只读契约和原生 SQLite。
- 同机对干净 HEAD 与当前源码各预热 5 次、采样 30 次，启动 p50 从 830.5 ms 变为 876.3 ms，增加 5.51%，低于 20% 上限。
- 用 tmux 和本机脚本提供方驱动构建后的 CLI，12 项终端冒烟场景通过。覆盖启动、续话、流式输出、工具审批、中断、切换模型、清空、`--continue` 会话恢复、命令面板、多面板布局、Ctrl+D 退出确认和错误条。另核对忙碌期间保留草稿、权限详情与退出确认的 ESC 返回。真实模型灰度和人工签收待完成。

## 2026-12-05 T13 与工具覆盖率实施记录

- 同一版本的 Knip 6.32.2 前后对照中，未使用的值导出从 62 项降到 2 项。未使用文件和无法解析的导入均为 0。剩下两项是 `CATALOG_MANIFEST_FORMAT` 和 `computeCatalogContentHash`，两者由 `scripts/agp/catalog-writer.ts` 调用。该脚本在 Knip 的 CLI 分析范围之外，因此保留这两个导出。原生传输模式无法分配缓冲区，前后均使用 `KNIP_DISABLE_RAW_TRANSFER=1`。
- 新增工具入口测试覆盖项目与会话配置、前后台任务终态、文件查找、部署预览、系统监测和 Web/Docker 返回值。项目配置和任务使用临时目录，网络与 Docker 响应使用边界夹具。前台进程失败现在将任务记录为 `failed`，`TaskGet` 能查到该终态。
- 补测了 SQLite 参数绑定和只读查询、ACP 工具事件、LSP 断连、记忆评分、隔离租约和作业恢复。Node 22.23.5、Vitest 4.1.5 下全量 401 个文件通过，5,957 项通过、9 项跳过。整体行覆盖率从 85.74% 升至 88.37%。六个模块均越过原覆盖率门槛，`coverage:ratchet` 通过并更新基线。
- 同机对 HEAD 和当前源码各预热 5 次、采样 30 次。启动 p50 从 867.5 ms 升至 877.5 ms，增加 1.15%，低于 20% 上限。
- 本轮构建的发布清单核验了 1,288 个文件，纯 Node 执行 `dist/main.js --version` 返回 `3.2.0`。包外安装烟测的自动审批再次超时。

| 模块 | 本轮前 | 本轮后 | 原门槛 |
|---|---:|---:|---:|
| `acp` | 91.35% | 94.23% | 92.00% |
| `lsp` | 92.89% | 94.40% | 93.23% |
| `memory` | 93.42% | 94.59% | 94.25% |
| `orchestrator` | 91.80% | 93.28% | 93.03% |
| `state` | 94.31% | 96.08% | 95.73% |
| `tools` | 53.61% | 81.44% | 81.06% |

## 2026-12-05 T31、T33 与 T35 实施记录

- 五个服务子包现通过各自的 `index.ts` 提供公共面。架构测试覆盖执行器、工具、同层服务和兄弟子包的静态导入。构建、纯 Node CLI 启动和 `npm pack --dry-run` 清单通过，最终清单包含 1,288 个文件，seccomp 资源逐字节匹配。包外安装冒烟的自动审批超时，默认沙箱重试时 `npm pack` 子进程返回 `EPERM`。
- 作业启动、退出验证、系统提示生成和按目录恢复会话改为显式传参。按 TypeScript AST 统计生产代码对 `bootstrap/state.ts` 的 `getState()` 调用，从本批改动前的 40 处降到 25 处，剩余调用都带 `@global-state` 理由。
- 子 Agent 事件负载由状态协议拥有。提示词上下文和 LSP、TeamCreate 工具的输入模式各有单独定义。依赖环从 12 降到 5，越层依赖清零。架构测试直接阻断越层依赖，结构闸门在 PR 中同时对照目标分支基线。回归用例验证虚增基线和通过副作用导入引入越层依赖都会失败。
- 隔离副本中以 Node 22.23.5、Vitest 4.1.5 验证了 394 个测试文件，5,898 项通过、9 项跳过，包含子 Agent、工作区租约和作业事件快照。整体行覆盖率 85.74%，`acp`、`lsp`、`memory`、`orchestrator`、`state` 和 `tools` 仍低于模块覆盖率门槛。启动基准对 HEAD 和当前源码各预热 5 次、采样 30 次，p50 从 783.6 ms 变为 791.9 ms，增加 1.06%。

## 2026-12-05 T30、T31、T32 与 T34 实施记录

- 就绪评估按配置、模型、工具、环境和验证拆分，`evaluateJobReadiness` 收敛到 68 行。六份重构前录制的报告逐字节匹配，包含阻塞顺序、告警顺序和字段顺序。CLI 的通过和阻塞场景也逐字节匹配，退出码分别为 0 和 1。启动模块测试 180 项通过，覆盖默认启动与显式离线探针。
- 沙箱成为独立服务子包。后端依赖本地协议，外部通过 `services/sandbox/index.ts` 调用。ESLint 阻断深层静态导入，规则用例分别验证执行器、工具和同层服务。seccomp 文件随包迁移，构建后的资源逐字节匹配。`test:artifact` 验证了 1,264 个包内文件。
- 文件依赖环从 16 降至 12，结构闸门同步收紧。Node 22.23.5、Vitest 4.1.5 下全量 393 个文件通过，5,875 项通过、9 项跳过，整体行覆盖率为 85.73%。模块覆盖率闸门仍有六个模块低于基线。
- 计费与指标的六个模块分别记录了所有者和写入入口。已核对 `AGENTS.md` 覆盖 `src/` 的全部 23 个一级目录。[服务计数归属](./service-counter-ownership.md)

## 2026-12-05 T25/T28 实施记录

- `AppRoot.tsx` 从 1,259 行降至 242 行，最大组件 `AppOpenCode` 为 167 行。会话、命令、执行模式和编辑器输入交由各自的 hook。焦点栈继续路由键盘事件，权限队列继续按 FIFO 处理。
- 投影回放覆盖现有 25 种 `AgentEvent` 和 6 种 `StreamEvent`，包括内嵌的多 Agent 事件。21 项投影单测通过，行覆盖率 100%，分支覆盖率 82.07%。用例比较消息、思考链、工具卡、侧栏、终态及未消费事件的视图，分别断言合并刷新和即时刷新。
- 真实 AppRoot 测试覆盖启动、续话、流式刷新、工具审批、中断、模型切换、清空、恢复会话、命令面板、多面板布局、退出确认和错误条。UI 与架构专项 542 项通过。Node 22.23.5、Vitest 4.1.5 下全量 392 个文件通过，5,869 项通过、9 项跳过。整体行覆盖率 85.71%，模块覆盖率闸门仍有同一组 6 个模块低于基线。
- 将同一套工具状态用例跑在提取投影之前和当前的实现上。旧实现 4 项通过，1 项失败。失败用例中，旧工具卡把 `result.isError: true` 显示为成功，当前实现显示失败。真实交互灰度和人工冒烟仍待验收。
- 离线 `npm pack --dry-run` 清单校验通过，共 1,232 项，包含新增 UI 运行时模块。包外安装烟测的两次自动审批均超时，本轮包外运行仍待验证。

## 2026-12-04 T23/T24 实施记录

- `submitMessage` 收敛到 93 行，`QueryEngine.ts` 从 1,709 行降至 873 行，包含 33 个私有字段。规划、流式请求与重试、退出门禁、工具执行和完成报告由各自的模块负责。引擎当前有 39 条静态导入，依赖图仍有 16 个文件环和 1 条已登记的越层边。
- 六份事件快照全部匹配，连续两次重录的文件校验和一致。新增的规划快照由重构前的代码录制，同时验证了规划发现的内容。终态账本用例与 CLI 双作业用例验证每个作业恰好一条终态、干净的 NDJSON 和聚合退出码。
- 在隔离检出中以 Node 22.23.5 和环境现有的 Vitest 4.1.5 运行全量测试与 V8 覆盖率。390 个测试文件通过，5,843 项通过，9 项跳过。构建、包内容检查和包外安装烟测通过。覆盖率行门槛通过，扩展范围的行覆盖率为 85.28%，按旧范围重算为 87.67%。
- 同机以 5 次预热和 30 次采样测量启动耗时。p50 从 701.5 ms 变为 719.4 ms，增加 2.6%，低于 20% 的回归上限。启动项通过 Linux 性能闸门。

对同一版本的测试分别运行重构前后两份源码。下列模块在重构前已低于已提交的覆盖率基线，重构后各模块的实测值一致。工具入口纳入统计后，`tools` 模块在同一份源码上的行覆盖率由 72.69% 降至 53.61%。`query` 从 90.13% 升至 90.41%，`execution` 在新增统计范围内为 100%。覆盖率 ratchet 仍报出下列差额。

| 模块 | 已提交基线 | 旧统计范围 | 扩展统计范围 |
|---|---:|---:|---:|
| `acp` | 92.00% | 91.35% | 91.35% |
| `lsp` | 93.23% | 92.89% | 92.89% |
| `memory` | 94.25% | 93.42% | 93.42% |
| `orchestrator` | 93.03% | 91.87% | 91.87% |
| `state` | 95.73% | 94.31% | 94.31% |
| `tools` | 81.06% | 72.69% | 53.61% |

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
| P1 | 补齐覆盖率验收 | 当前交付版全量测试与模块覆盖率门禁通过。 |
| P1 · T23/T24 | 收尾 QueryEngine 拆分 | 门面 863 行、35 条直接导入。主循环行数、事件快照、终态账本和 `cli-json-stdin` 已通过本地验收。 |
| P2 · T25–T28 | 完成 UI 灰度与人工冒烟 | 投影回放、AppRoot 行为测试和 12 项脚本驱动的真实终端复验通过。真实使用验收需覆盖工具状态差异、ESC、并发权限、会话恢复和长对话刷新。 |
| P2 · T30 | 就绪检查验收 | 五个领域已拆分，黄金报告、离线探针和 CLI 对照通过。 |
| P3 · T13/T31–T35 | 收尾服务边界、导出和文档 | 服务子包、显式状态和未使用导出达到本地验收门槛。依赖环和越层依赖均为 0。待合并验证 PR 基线门禁。 |

---

## Phase 0 — 基线冻结与护栏（无生产代码改动）

- [x] **T01 记录重构基线** `[P]`
  - 范围：`docs/specs/refactor-baseline.json`
  - 动作：记录 typecheck、vitest 全量（380 文件 / 5,760 用例 / 237s）、knip、依赖图指标、覆盖率
  - 验收：JSON 提交，字段含 `cycles`、`fanInTop`、`fanOutTop`、`largeFiles`、`longFunctions`、`clone.ratioPct` 和 `knip`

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
  - 范围：`test/fixtures/event-sequences/*.json`、`test/query/event-sequence-contract.test.ts`
  - 动作：mock provider 跑固定场景，记录 `AgentEvent` 序列。需要更新时在隔离副本执行 `UPDATE_EVENT_SNAPSHOTS=1 npx vitest run test/query/event-sequence-contract.test.ts`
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

- [x] **T13 清理未使用导出**（已合入 `main`；Knip 报告未使用值导出 2 个且均由 `scripts/agp/catalog-writer.ts` 调用，未使用类型导出 127 项单独记账）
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
  - 验收：表驱动测试以 21 个工具分别匹配 allow、ask、deny 规则，行为、原因类型及返回输入均与重构前一致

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

- [x] **T23 `submitMessage` 瘦身**（已合入 `main`；`submitMessage` 95 行、`QueryEngine.ts` 863 行 / 32 私有字段 / 35 静态导入）
  - 范围：`src/query/QueryEngine.ts:1051-1395`
  - 动作：phase body 移入 `QueryEngineStreaming` / `QueryEngineExecution` / `QueryEngineTurnControl`
  - 验收：`submitMessage` ≤120 行；事件快照零差异

- [x] **T24 阶段等价性验证**（已合入 `main`；6 份事件快照与 `cli-json-stdin` 全绿）
  - 范围：Phase 0 快照
  - 动作：逐事件 diff + `cli-json-stdin` 端到端
  - 验收：零差异；每 job 恰好一条终态；聚合退出码正确

---

## Phase 4 — UI 拆分与事件投影（F4）

- [x] **T25 UI 投影专项验收**（已合入 `main`；覆盖 25 种 `AgentEvent` + 6 种 `StreamEvent`，21 项投影回放用例全绿）
  - 范围：`src/ui/transcript/projection.ts` 与事件回放用例
  - 动作：按现有事件协议回放被 UI 消费的分支，区分定时合并与即时呈现
  - 验收：比较对话内容、工具状态、思考链、侧栏和终态；未消费事件保持已有视图，投影单测覆盖率目标 ≥80%

- [x] **T26 `useStreamingEvents` 收敛为订阅和刷新适配层**
  - 范围：`src/ui/hooks/useStreamingEvents.ts`、`src/ui/transcript/projection.ts`
  - 动作：订阅事件总线，交由投影处理状态，按事件安排刷新
  - 验收：适配层 ≤120 行；真实 AppRoot 验证流式刷新、历史消息稳定性和终态展示

- [ ] **T27 双跑对比 + 灰度**（开发入口与本地双跑通过，待真实灰度）
  - 范围：`AppRoot.tsx`
  - 动作：新旧投影同时计算并断言等价，环境变量控制，默认关闭
  - 验收：连续一轮真实使用无不等价；随后删除旧路径

- [ ] **T28 拆分 `AppOpenCode`**（自动行为测试和 12 项终端脚本通过，待人工冒烟）
  - 范围：`AppRoot.tsx:241-1392`（1,135 行）
  - 动作：抽 `useSessionController` / `usePermissionFlow` / `useCommandRouter` + 展示组件
  - 验收：`AppRoot.tsx` ≤300 行；最大组件 ≤250 行；12 项冒烟全过

---

## Phase 5 — bootstrap 与服务层边界（F5 + F6）

- [x] **T29 `Bootstrap.compose` 步骤化**
  - 范围：`src/bootstrap/Bootstrap.ts:267`（479 行）
  - 动作：拆为有序 step 函数 + 失败分支聚合器
  - 验收：最大函数 ≤150 行；bootstrap 测试全绿

- [x] **T30 就绪检查按领域拆分**（已合入 `main`；`evaluateJobReadiness` 68 行，5 领域评估器与 golden 快照全绿）
  - 范围：`src/bootstrap/job-readiness.ts:245`（433 行）
  - 动作：按 `ReadinessArea` 拆 5 个评估器
  - 验收：golden report 逐字段零差异

- [x] **T31 `services/` 分子包**（已合入 `main`；5 个子包公共面 + ESLint 阻断 + 27 条边界测试全绿）
  - 范围：`services/{budget,sandbox,session,infra,observability}/`
  - 动作：移动 + 子包 `index.ts` + ESLint `no-restricted-imports`
  - 验收：跨子包深引用被 lint 阻断；typecheck + 全量测试通过

- [x] **T32 计数归属文档**（已合入 `main`；见 `docs/specs/service-counter-ownership.md`）
  - 范围：`docs/specs/` 或 `src/services/observability/README.md`
  - 动作：明确 6 个计费/指标模块各自拥有哪个计数器
  - 验收：新增指标时有唯一归属

---

## Phase 6 — 状态显式化与文档同步（F7 + F9）

- [x] **T33 `getState()` 分批显式化**（已合入 `main`；25 处直接调用及 `QueryEngineReporting` 引用传递均已标注 `@global-state`）
  - 范围：55 处调用点
  - 动作：优先迁移已在 `ToolUseContext` 中的字段；其余标注 `@global-state`
  - 验收：调用点 ≤25 且均有理由注释；`multi-agent` / `workspace-lease` 测试全绿

- [x] **T34 `AGENTS.md` 同步**（已合入 `main`；已核对全部 23 个 `src/` 一级目录）
  - 范围：`AGENTS.md`
  - 动作：补 `src/im/`、`src/core/`、`src/execution/`；修正依赖方向描述
  - 验收：一级目录与文档一一对应

- [ ] **T35 规则转阻断 + 度量入 CI**（本地结构、体量、覆盖率与审计闸门均已入 CI 并本地通过，待远端 GitHub PR 实跑验证）
  - 范围：`test/architecture/*`、`scripts/refactor-metrics.mjs`、`.github/workflows/ci.yml`
  - 动作：report-only → error；度量 ratchet 接入
  - 验收：新增违规阻断合并；指标只能单向收紧

---

## 完成标志

- [x] 循环 ≤5，`services/api/state → query` 为 0
- [x] `QueryEngine.ts` ≤900 行、字段 ≤40；`AppRoot.tsx` ≤300 行
- [x] 最大单文件 ≤900 行、最大单函数 ≤250 行
- [x] 未使用文件 0、未使用导出 ≤10
- [x] 事件快照零差异；启动性能回归 ≤20%
- [x] 当前交付版全量测试通过，覆盖率不低于基线
- [ ] 架构规则与度量 ratchet 在 CI 阻断
