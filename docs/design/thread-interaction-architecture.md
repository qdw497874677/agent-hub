# Thread 交互与 Agent 开对话：架构设计

**状态：供实施评审的设计，不是已发布接口。** 基线为 Hub `cfc4db29`、T3 Code `0fbd3262`。[交互行为表](thread-interaction-contract.md)定义用户看到什么；本文定义谁有权决定、哪些事实要保存、失败后从哪里继续。继续遵守 [ADR 0041](../adr/0041-human-thread-and-execution.md)：Thread 是对话，Turn 是一次发送，Session 是一段具体执行。

## 1. 一个意图，三个独立选择

“Agent 明确委派”不是 Agent 一开 Thread 就自动运行，而是**调用方同时指定了子对话和要执行的首条任务**。以下三项不能互相推导：

| 选择 | 值 | 只决定 |
| --- | --- | --- |
| 位置 | `topLevel` / `child` | 主列表中的独立对话，或父 Thread 下可打开的子对话。不是授权，也不决定是否复制历史。 |
| 上下文 | `fresh` / `fork(source, point)` | 默认仅有新任务；fork 未指定位置时取最近一次稳定完成的回合。不是复制目录或开 Git worktree。 |
| 首次执行 | `none` / `send(task)` | 只打开，或将明确的、非空的首条任务受理一次。标题、引用的历史和自动生成的摘要都不算首条任务。 |

三个例子足以检验设计：**「从这里分出来，稍后聊」**是 `topLevel + fork + none`，无模型调用；**「找个子 Agent 审查改动」**是 `child + fresh + send(审查任务)`，不自动搬父历史；**「让子 Agent 沿用刚才的讨论做审查」**是 `child + fork + send(审查任务)`。同理可以只开空子对话，也可以启动带任务的独立顶层对话。模型默认继承调用方已确定的 Agent/模型；若显式换 Agent，只从获准目标实际可用的模型和配置中解析，不能带走旧凭据或把不兼容选项原样复制。无可验证默认值时要求选择。

## 2. T3 怎么做，Hub 借什么

| T3 源码事实（固定版本） | Hub 的决定 |
| --- | --- |
| [`createThreads`](https://github.com/pingdotgg/t3code/blob/0fbd32628b41e1de98f14b2ac178b50409cabc91/apps/server/src/mcp/OrchestratorMcpService.ts#L3376-L3515) 区分创建和可选首条消息；[`delegate_task`](https://github.com/pingdotgg/t3code/blob/0fbd32628b41e1de98f14b2ac178b50409cabc91/apps/server/src/mcp/toolkits/orchestrator/tools.ts#L89-L101) 是“只带任务、启动子代理”。 | 给人和 Agent 清楚的入口，内部归一为同一条创建用例；三维组合是 Hub 的设计，不声称 T3 已有同名万能 API。 |
| [目标选择](https://github.com/pingdotgg/t3code/blob/0fbd32628b41e1de98f14b2ac178b50409cabc91/apps/server/src/mcp/OrchestratorMcpService.ts#L1819-L1869) 默认跟随父对话；同一提供方实例、同一模型才继承匹配选项。[Thread/Turn 能力契约](https://github.com/pingdotgg/t3code/blob/0fbd32628b41e1de98f14b2ac178b50409cabc91/packages/contracts/src/orchestrationV2.ts#L312-L344)分别声明 fork、开始事件、追加、中断等能力。 | Hub 复用能力的粒度，不把某个品牌名当能力，不让适配器各自实现一套 Thread 或页面。权限和当前可执行性仍在 Hub 核验。 |
| [transfer-fork](https://github.com/pingdotgg/t3code/blob/0fbd32628b41e1de98f14b2ac178b50409cabc91/apps/server/src/mcp/toolkits/thread/tools.ts#L169-L179) 默认稳定回合、创建时不运行；[原生失败后的交接](https://github.com/pingdotgg/t3code/blob/0fbd32628b41e1de98f14b2ac178b50409cabc91/apps/server/src/orchestration-v2/ProviderTurnStartService.ts#L1852-L1888) 与[可携带历史的限制](https://github.com/pingdotgg/t3code/blob/0fbd32628b41e1de98f14b2ac178b50409cabc91/docs/user/portable-handoffs.md#L3-L12)是明示语义。 | Hub 分开记录**委派关系**和**上下文来源**。前者用于导航、任务结果通知；后者用于证明继承了什么。历史交接不是原生完整分叉，也不是把父子加入同一个执行。 |

## 3. 分层与代码落点

```text
桌面 / 手机 / 画布        Hub 内置 MCP 工具
斜杠菜单、消息和详情       绑定当前执行的调用凭证
           \             /
            明确意图 + 各自真实的主体
                       |
       Hub 应用用例：校验 → 冻结目标 → 原子受理
           | 读：按权限返回视图     | 写：唯一的 Thread 写入口
           |                       v
     详情、队列、时间线       SQLite 意图/关系/回执 → 现有投递队列
                                              |
                                     Worker → 原生适配器
                                              |
                               带执行身份的结果 → 更新读视图
```

- **Web**：普通、协作及旧 Session 页面共享命令菜单、消息操作行、详情分组、模型和回合状态的呈现规则；各宿主只提供自己有权使用的动作。客户端能解释，不负责最终授权或派发。详情快数据和 Worker 慢查询分开，以账号、对话、绑定及资源为读取范围；撤权、换人或换绑定时清掉旧数据，迟到结果不能盖回来。不建一个会阻塞聊天首屏的“完整 Thread 对象”。
- **领域与应用**：`packages/domain` 放纯值和判定（位置、稳定历史边界、能力、回执含义），不访问数据库或进程。`apps/server` 编排创建和核权；[首发](../../apps/server/src/thread-launch.ts)、[已有 Thread 发送](../../apps/server/src/thread-turns-routes.ts)、[历史披露规则](../../apps/server/src/thread-history-policy.ts)各自保留所有权。菜单、HTTP 和 MCP 是入口，不是三套实现。一个按钮可用与否取决于**功能设置 ∩ 当前主体授权 ∩ 当前绑定和能力**；展示许可不是执行许可。
- **存储与 Worker**：`packages/storage-sqlite` 管事务、唯一约束和按权限投影；远端工作绝不放进 SQLite 事务。Worker 对特定执行报告原生身份、能力和回执，[运行时端口](../../packages/domain/src/ports/agent-runtime.ts)只增加有真实语义的可选能力。新适配器不需要知道“顶层还是子 Thread”，也不选择历史披露对象。没有能力回执就是未知，不是成功。

### 同一套规则怎样解决当前页面问题

| 问题 | 数据与决策归属 | 可观察的结果 |
| --- | --- | --- |
| 详情慢、像侧栏开关 | Web 先画已获授权的对话信息；Hub 把仓库、服务等按节读取，同一工作区上下文不逐仓重复取。高成本可选项只在启用时请求。 | 用紧凑列表图标；人为卡住一个 Git 请求，标题、关系和其他已就绪行仍可用，未授权的行不先闪一下。 |
| 一发送就显得在排队 | Hub 的持久投递负责不丢消息；展示规则按**哪个前序仍在阻塞**判断。只以同一投递的确切结束事件消除过时快照，不在前端解锁队列。 | 首发在时间线，不先跳进队列。支持且获准的运行中追加与“下一轮排队”区分；结果不明不双发。 |
| 模型的「上次」、没有工作时长 | 模型名、选择意图和来源分开。回合计时消费原生开始/已知终态，不用消息创建或首个 token 伪造时钟。 | 收起只见模型名，展开可核对来源；Codex/Pi 有准确回执时显示秒数，OpenCode/ACP 没有准确起点时只写正在工作。刷新或排队 B 不重置 A。 |
| `/` 与消息下的 `…` 不统一 | 菜单和操作行消费动作标识、适用条件和授权，不按宿主复制逻辑；Hub 指令与原生指令保留来源。 | `/new`、`/fork` 和按钮语义相同，IME 确认文字不执行命令。复制、引用、可用时从此重来直接可点；手机常显、桌面悬停或聚焦显示。 |

## 4. 创建用例：稳定目标不等于已经开工

**建议的类型边界**（不是已经提供的 API）：`OpenThread(requestKey, position, context, firstTurn, target?)`。授权主体由 HTTP 登录态或当前执行的工具授权注入，不接受模型自报 `ownerId`、权限级别、磁盘路径。返回 `threadId`、创建状态、上下文状态以及**可选**的 `turnId` / 投递回执。`ReadOpenReceipt(requestKey)` 只读、不触发恢复。Agent 入口可以是一个有明确参数的工具；普通人仍用熟悉的按钮或 `/`，不需要填写这套参数。

**先解决与现有首发契约的冲突。** [当前首发事务](../../packages/storage-sqlite/src/thread-launch.ts)把 Thread、绑定、首条 prompt、投递和收据一起提交；[普通新对话草稿](thread-first-workbench.md)首发前不是 Thread。不能为得到一个链接而伪造空 prompt，也不能假装 Agent 刚刚同步了真人草稿。设计作如下区分：

1. 普通人手动 `/new` 仍打开自己的空草稿；没有可分享 Thread 的承诺，不动 Worker。**显式要求创建可寻址对象**（如 Agent 开空子对话或手动 `/fork`）则需要已有稳定 ID：新增“已创建、尚无首轮”的 Thread 形态，持久化归属、受众、关系、来源边界和创建收据，不建执行 Session，不调用模型。列表、详情、权限查询须能识别它，不能靠放宽所有旧数据查询的绑定检查来实现。
2. `firstTurn=send` 在一次短事务里登记目标、关系、首轮意图和唯一待派发记录；`none` 后的第一次真人或获准 Agent 发送，也须原子占用**同一**首轮位置。两者最终走同一首发受理逻辑，普通/managed 的原有权限、团队执行隔离和之后的单写入口不变。如果 fork 尚待准备，首轮可“已受理、等待上下文”，不得抢先调用 `prompt`。后续真正执行才由 Worker 回报。保留原草稿首发的跨设备去重，不用新工具键取代 `(账号, draftId)`。
3. 为上述形态补一份明确的来源记录并演进既有读模型，尤其是依赖首发收据的[Thread 列表](../../packages/storage-sqlite/src/thread-turns.ts)和[事件投影](../../packages/storage-sqlite/src/thread-events.ts)。旧真人首发、历史只读别名、供应商原生子代理不自动转换；保留旧深链。`agent.spawn`、`session.derive` 和须真人确认的 [`workspace.delegate`](../../apps/server/src/workspace-delegation-tool.ts) 继续按各自语义工作，不能被新工具用来绕过授权或工作树确认。

**最少需持久保存的事实**：创建请求的来源域、请求键和语义摘要 → 唯一目标 Thread；子关系的父 Thread（仅 `child`）；fork 的源 Thread、源执行及稳定回合（仅 `fork`）；可选首轮意图及其投递身份、实际作者与授权来源；实际上下文结果 `native | portable | pending | unavailable | unknown`（`fresh` 为不适用）。不从标题、嵌套 UI 或两个相同路径反推关系，不把正文、凭据或整段历史复制到操作日志。

## 5. Fork、授权与不确定结果

- **冻结边界，不冻结权限。** 首次受理将“最近稳定回合”解析为确切回合及执行身份；同请求重放仍用原边界，不因源 Thread 又聊了三轮而移动。没有稳定回合则说明不能分叉，可另选 fresh。只开不跑可记录来源、展示获准的来源视图；真正准备上下文前不得宣称原生分叉成功。打开来源链接不得偷偷调用模型。
- **原生优先，授权内自动交接。** 同一受信原生来源、能精确定位边界、目标受众有权接收原生上下文且能证明新原生会话独立时，才记 `native`。受众只能读部分内容时，不能用原生 fork 绕过裁剪。明确不支持或证明未产生副作用，才走预算内的 `portable`：携带获准的消息及必要活动摘要，不带隐藏推理、凭据、原始工具状态或附件正文。UI 标明交接和省略；若接收方所需同意尚未授予，则停在待授权，而不是把“自动”解释成默认同意。不能原生也不能安全交接就停止，不偷换为 fresh。
- **Agent 不是授予它工具的真人。** 记录实际调用执行与获准代表的主体；核验发起调用的有效运行、来源项目/Thread、目标受众、Worker/模型和工具授权。不能从旧启动账号推断协作者、Bot 或自动化的权限。[现有工具 scope 和受限子执行规则](../../packages/domain/src/tool.ts)继续作为上限。全局工具默认开、实例管理员可硬关；账号未设置时继承、可收紧。既检查“列工具”，也在真正创建、准备披露、派发时复核。超深递归、并发子任务或预算无余量应明确拒绝，不部分启动；阈值属运行策略，不写死在各适配器。
- **工作区与上下文独立。** 默认建议同项目、同一已授权工作区；创建子 Thread 不是开 worktree，也不是共享写权限。首期不默认跨项目、跨机器或串用个人运行环境。关系可见性按两端权限检查，不用不可读子项的标题、ID 或数量泄漏其存在。允许的话，真实子任务终态可向父 Thread 投递一次最小结果通知；建了空子 Thread 不唤醒父级，也不自动开启父级新的模型回合。

| 失效点 | 应发生什么 |
| --- | --- |
| 两次点击、工具重试、Hub 已提交但响应丢失 | 请求键绑定真实主体、调用来源和操作；相同语义读回同一目标/首轮，不相同则冲突。第一次选择的默认模型、来源边界不在重放时重新选择。回执查询仍须当前可读权限。 |
| 创建后 Worker 离线，或派发前撤权 | 已创建≠已开工。尚未交给运行时的任务按准确原因等待或记未发；不可回退到本机、别的账号或另一个写入口。 |
| 原生 fork 或首条消息已发出，回执丢失 | 保存该次尝试和目标，标为结果待确认；只用原尝试身份核对。不重建子对话、不重送首条、不再启动 portable 副本。参考已有[副作用回执](../../packages/domain/src/ports/operation-receipt-store.ts)与[分叉尝试](../../packages/domain/src/ports/branch-attempt.ts)，不加第二个后台发送器。 |
| 多端同时给已打开的空 Thread 发第一条 | 原子首轮约束只产生一条首发；相同意图返回原收据，不同意图保留，提示重新核对后作为后续轮次提交。不能挂多个“首个执行”。 |

## 6. 分批实施与验收

| 批次 | 改动与通过条件 |
| --- | --- |
| A：先收敛当前交互 | 不动创建协议。普通 Thread、协作 Thread、直接 Session 各走原写入口；桌面、390 px 触屏与窄画布测详情慢行、模型来源、消息操作、`/` 键盘与 IME。用可控事件顺序验证不假排队、未知不重发、刷新不丢草稿或误算时长。 |
| B：显式创建，不运行 | 先迁移空 Thread 的读授权、列表、关系和首轮竞争；再接 Agent 工具、全局/个人设置与来源审计。测 `topLevel/child × fresh/fork × none/send` 八格。对 `none` 检查零 prompt、零运行；对 `send` 检查一个目标、一个首轮和一次实际调用。默认开启是通过能力验收后的产品设置，不代表未完成或旧 Worker 可越权执行。 |
| C：原生与可携带交接 | 使用可控 Worker 验证：原生新身份且边界精确；不支持时自动交接且明确标注；未知回执绝不双建；源历史比目标权限宽时无泄漏；Hub/Worker 重启、父子同时操作、撤权后重放均不突破原上限。每个宣称支持原生 fork 的适配器再做真实运行时契约测试，不把假适配器通过算作原生支持。 |

发布可分开关闭新工具入口和新增可选能力；关闭后保留已有 Thread、历史、回执与只读核对。**不以删除数据、伪造首轮或退回旧 Session 写接口作为回滚。** 本文不涉及生产配置修改、数据迁移执行或部署。
