# 对话详情：入口、事实来源与执行边界

状态：工程规格，基线 `f07dcd8e`；下文把现有证据与**需要新增的能力**分开，不是实现或验收记录。术语依 [GLOSSARY](../../GLOSSARY.md) 和 [ADR 0041](../adr/0041-human-thread-and-execution.md)。要回答的是「**这条对话**在哪里工作、还有哪些相关工作、我现在能做什么」，不是再造项目控制台。

## 一处入口，两种宽度

```text
现状（宽）                               改后（宽）
标题  文件 改动 详情 开发服务 更多       标题                 [对话详情] [更多]
聊天记录       │会话详情/其它工具         聊天记录             │对话详情    [关闭]
               │                         本轮活动 / 真正的队列 │工作环境 / 脚本
输入框         │                         输入框               │代码 / 服务 / 关系…

现状（窄 / 窄画布窗口）                   改后（窄 / 窄画布窗口）
标题 [更多›工具/会话与显示›详情]          标题         [ⓘ] [⋯]    ⓘ 名称：对话详情
详情占走聊天                             聊天记录       ┌对话详情 ×┐
                                       消息仍在原位   │分组滚动  │ ← 锚在入口下方
                                       真正的队列     └──────────┘
                                       输入框
```

- 按**本聊天宿主的可用宽度**而非浏览器宽度判断。建议复用 `FocusView.viewRef` 的 `ResizeObserver`：≥900 CSS px（已有 split 门槛）且仍能留约 540 px 给聊天时，右栏约 320–360 px；不足时改锚定浮层。移动端留两侧安全边距，高度服从可见视口、内部滚动，不另开全屏页面。已有文件/改动分栏不能再被挤成三栏：保留源文档，打开详情时改用锚定层。首次宽度未知按紧凑层处理。
- 触发按钮有 `aria-label="对话详情"`、展开态与面板关联；窄屏可只留图标但有 44 px 触区。面板有标题和关闭按钮；Esc 先关最上层，紧凑层外点可关，键盘可遍历且关闭后焦点回入口。宽栏不锁聊天焦点。调整窗口、切换尺寸不能丢草稿、滚动位置或排队动作；换账号/对话则清面板状态。
- 工作区文件、改动、开发服务、详情不在「更多」里重复列；重命名、分叉、显示设置、会话操作等不相关命令保留。文件、改动仍是可独立打开的**目的地**。已打开的文档标签不是另一个详情按钮。保留[旧深链](../../apps/web/src/surfaces/workbench/manifest.ts) `#/p/:project/focus/:session/messages`（会话消息，不是详情首页）和 `…/timeline`（时间线）。宽屏可恢复旧存储 `details`；手机无明确深链时重进仍先回聊天，不因上次开详情自动弹出。保留返回聊天/原会话、同窗口导航和现有消息/活动等深层能力。
- 局部字段缺证据就不写；未授权的整组不挂载也不请求。有权限且正在读才显示局部加载；失败可在原地重试，不显示过期的另一仓/另一账号数据。确实没有可展示的组时只给一句「暂无可显示的对话详情」或已知身份/只读状态，不堆空卡、灰掉的管理入口或 `0`。

## 宿主与身份：先分流，再取数

| 实际宿主（基线源码） | 入口和数据所有权 |
| --- | --- |
| 默认 Session：项目专注页和画布窗口共同调用 [FocusView](../../apps/web/src/surfaces/workbench/focus.tsx) 与 [CanvasWindowLayer](../../apps/web/src/surfaces/workbench/canvas-window-layer.tsx) | 在 `FocusView` header（1038–1106）放唯一入口，在同一 host body（1368、1656–1667）放栏/浮层。未证实绑定就始终 `kind: session, sessionId`；首发/邀请/Thread 自动化不能靠造一个同名 `threadId` 出现。保留原 Session 发送、队列、审批、终端/文件、详情里的消息等能力。 |
| 普通真人 Thread 与项目内 managed Thread：[ThreadPage / Workspace](../../apps/web/src/shell/app.tsx) 159–183、581–598 | 前者由服务端确证 `threadId → sessionId`；后者为了文档连续性固定 **anchorSession**，当前 `thread.bindingId/sessionId` 可以已换。详情属于 Thread；「当前执行」取已授权**当前绑定**，不能拿锚会话老目录/模型当当前执行。打开历史文件则维持其明确来源。`FocusView` 已嵌入 `ManagedThreadChat`，子组件不要再画一次入口；普通 Thread 仍只走其既有 Thread 写入口。 |
| 协作 Thread（含受邀只读、可发言成员）：[ThreadPage](../../apps/web/src/shell/app.tsx) 180 独立 header → [ManagedThreadChat](../../apps/web/src/surfaces/workbench/managed-thread-chat.tsx) | 在这条分支用同一面板宿主，不挂 `Workspace/FocusView`、不拉 canvas/机器/项目。只有 Thread 阅读权时仅用 Thread 授权投影；若拥有额外权限也以投影明确返回的字段和动作判断，不以 `canSend` 替代资源权限。团队归档仍可读并不代表可执行。 |
| 历史别名：[LegacyThreadPage](../../apps/web/src/surfaces/workbench/legacy-thread.tsx) 21–66 | 保持独立 `/api/legacy-threads/:threadId`、`readOnly=true`、原会话链接；详情可复用只读壳，仅消费历史视图已许可的来源说明。禁止因同名 Session 或不可读 managed Thread 而开写入口/追读项目资源。草稿不展示执行详情。 |

实现接口建议用显式联合身份 `session / thread / legacy-history`；查询键至少含账号、身份种类与精确 ID；选仓/执行读再含 binding、worker、workspace/member。不要把路由里的字符串先试 Thread 再试 Session 来绑定。投影由服务端验证主体、绑定、项目归属、资源权限；客户端只处理已裁剪字段。重新取得授权/换绑定后才展示新数据；403/404、撤邀、变更、离开对话时中止旧请求、丢弃旧数据和动作，迟到响应不能重新显示。凭证、令牌、绝对目录不能进导航参数/偏好。参照 [现有 Thread 事件授权与重新核验](../../apps/server/src/thread-events.ts)，**读到历史执行标识不是读取执行资源的许可**。

## 分组与证据契约

| 用户看见什么 | 可用证据、授权和缺口 |
| --- | --- |
| **工作环境**：本次执行的机器、实际目录、工作树、当前浏览仓；「在 Hub 中查看文件」 | [filesApi.context/list](../../apps/web/src/shell/api/files.ts) 有实际 root、worker、group、member；[workspace-files](../../packages/domain/src/use-cases/workspace-files.ts) 先核 `session.read` 和项目 `workspace.files.read`。机器详情另须允许读该 worker。不以项目默认 repo、浏览器所在主机或上次连接补缺。无经证实的本地/远端编辑器打开协议时只给 Hub 文件入口，不能用 `file://`/`vscode://` 猜。 |
| **仓库与代码**：逐仓列分支、比较基准、PR、改动；点仓只切浏览范围 | 用 [useSessionRepo / RepoSwitcher](../../apps/web/src/surfaces/workbench/repo-switcher.tsx) 的 group.members / workspaceId 以及 [gitApi.state](../../apps/web/src/shell/api/git.ts)、`filesApi.changes(session, base, member)`。HEAD 工作树 `files` 是**未提交**；分支/PR 或 session/turn 基准的差异单独标明基准名/SHA 与文件数，不叠加。PR 要匹配该仓和分支/归属；PR.base、明确比较基准、defaultBranch、upstream 含义不同。`ahead` 不是改动数；detached/non-git/offline/未知分别处理，不把 hook 的 `?? 0` 当已检查无改动。切仓不更新 Thread 绑定、Session 主目录、排队目标或下次执行；「全部仓库」不是动作目标。 |
| **项目脚本**：已配置的脚本、目标仓/机器、「运行」，按权显示「配置」和真实结果 | [Project.checks / run.checks](../../packages/domain/src/tools/project-tools.ts) 是**项目**命令，现有工具的配置与运行均检查 `project.update`，执行取会话目录；不等于已有可授权的逐仓 UI 执行接口。需新增准确定位、可区分的服务端能力：配置需可修改该项目/仓脚本；运行需明确运行授权、可用该 Worker (`worker.use`) 与该项目/仓执行权；读/改/运行不能互推。页面只提交已登记脚本标识及明确目标，不替用户执行任意 shell、不在选仓时自动运行。服务端重验当前绑定、成员、Worker、脚本版本；失配则拒绝，绝不退回主仓或本机。展示确认目标、实际退出/超时结果；没有脚本时只对配置者给「添加脚本」，不列空命令。 |
| **开发服务**：本执行工作区发现的服务、可用状态、打开 | 既有 [开发服务 API](../../apps/web/src/shell/api/development-services.ts) 的 worker detail 会返回多组；[服务可见性和目的地复核](../../apps/server/src/development-services.ts) 区分 worker 读取、workspace 文件读、打开需要的 worker 使用权。详情仅接收 `(worker, workspace)` 精确命中的已授权服务；不要对 Thread-only 页面拉整机服务再过滤。打开复用 [SessionDocumentTabs 的 DevelopmentServicesHost](../../apps/web/src/surfaces/workbench/session-document-tabs.tsx) / 安全代理，保留来源；不要合成 localhost 链接。 |
| **自动化**：仅列显式绑定本 Thread 的任务、计划与时区/暂停状态、最近执行结果及时间；必要时显示运行中/从未运行 | [已有 Bot API](../../apps/web/src/shell/api/bots-v2.ts) 的 `automations/patchAutomation/runAutomation` 是 Bot 所有权，不是普通 Thread 的数据源。需独立 Thread 绑定投影与写目标，普通 Thread 不用先变 Bot；不按提示词/标题/同目录找任务。列表、最近结果、暂停/恢复、立即运行分别按授权；只读无写按钮；每次写重新验证账号/Thread/任务归属、权限、归档/撤权，不能代表创建者执行。仅接受队列回执时写「已受理」而非「成功」。无权不传任务计数/历史，不展示管理全部 Bot、token 或 webhook。 |
| **关系**：直接上级与子项、活动中的子代理、折叠「曾用子代理 (N)」、独立「侧聊」 | 区分 [fork、derive、link 与 side 的 kind/parentSessionId](../../packages/contract/src/wire/entities.ts)（368–377、322–325）、[派生 SpawnRecord.spawnerSessionId → sessionId](../../packages/domain/src/messaging.ts)（466）和[派工 coordinatorSessionId → executionSessionId](../../packages/domain/src/workspace-delegation.ts)。仅纳入与当前主体可证的直接关系；Task→Session 的 derive 不是父代理，通用 link 不是侧聊，fork 不等于派工。Previous agents 的 N 是**可见、去重、已结束/空闲的直接子代理实体数**；同一 Thread 内历史执行绑定/切模型不计，孙代理不计；身份或终态未知不报「已完成」。运行中/待处理在活动区明确标示；侧聊不计子代理，在侧聊可返回可读父项。原生 subagent 块只有运行时轨迹时可留原轨道，不伪造可导航 Hub 实体。导航目标逐项授权；不返回不可见亲属的 ID、名称或计数。 |
| **可选**：任务、用量限制、上下文窗口、Worker 负载均默认关闭 | 仅显式开启才读取；设置是设备/账号显示偏好而非授权。任务需 `task.read` 和真实关联；限额需可见的实际提供方额度/周期/重置时间，不把用量统计当配额。上下文需该执行的 `context_usage` 和已知上限；Worker 负载取该机有时间戳且有权看的采样（见[资源设计](worker-resources.md)），不拿整个团队或 Hub 主机数据代替。未知、过期按来源标注或不列，无数据不制造卡片。 |

面板 API 宜返回安全的分节读模型与可执行动作，不传整个 Project/Canvas/Worker 后靠 CSS 隐藏；字段应可缺、省略与确实为零不同。环境/脚本/自动化的新权能由服务端所有者落合同，不在 Web 假设已有权限名。纯 Thread-only 读者仍可用详情看授权的对话事实；默认资料栏不能成为第二个写入口。

## 三项聊天状态修正（不塞进详情卡）

1. **模型名是事实，不是推测。** [pickerModelDisplay](../../apps/web/src/atoms/model-choice.ts) 目前 `draftModel === ''` 覆盖了 `currentModel`；[Options](../../apps/web/src/atoms/options.tsx) 已有 `optionSpec.current`、新鲜度与保存值之分。「沿用」且知道具体名称时显示该名称，保留来源修饰；有本次选择写「已选 · X」，有本轮运行时确认才写「当前 · X」，否则「最近报告 · X」或「启动设置 · X，未确认」。全部未知才用中性占位。两个值不同时不要吞掉区别。[ManagedComposer/Timeline](../../apps/web/src/surfaces/workbench/managed-thread-view.tsx) 的下一轮选择、历史事件来源和当前执行也分开。
2. **没有阻塞证据就不是“排队”。** [FocusView](../../apps/web/src/surfaces/workbench/focus.tsx) 532、755、850、1478、1612 和 [QueuedStack](../../apps/web/src/atoms/queued-stack.tsx) 目前可能只凭 `state=queued,attempt=0` 就将首条问话移出对话。区分本地发送/Hub 受理/有前序或其它明确阻塞/已获执行/结果未知。以同 Session 或 Thread 的已证前序执行、前序未结束投递或明确不可用（机器离线、运行时未就绪）证明阻塞；毫秒级过渡 queued、loading 或重连本身不构成原因。首条无阻塞放原消息「发送中」/「已受理」；确有阻塞才收进唯一队列。桌面在**时间线滚动区末尾**，手机在**输入框上方**折叠；改/撤回/提升与重试按各通道原有权限，不复制消息或偷开 Session 写口。managed 收据不得只凭 `state=queued` 宣称具体原因；保留不确定回执的核对流程。
3. **用该轮真正开工的时间。** [useTurnProgress](../../apps/web/src/atoms/use-turn-progress.ts) 目前在渲染中以 `Date.now()` 初始化，[advanceTurnClock](../../apps/web/src/atoms/turn-progress.ts) 随最新可见 prompt 重置，不是运行时证据。服务端需提供或重建归属明确的 `turn/delivery + execution` 开始/结束证据及时间；持久化、重打开、SSE 重连、切窗口均返回同一事实。时间线/活动行显示该轮的开始/经过，结束时冻结；客户端时钟仅推进**已有真实起点**的秒数，不作开始证据。下一条仅受理/排队不重置前一轮、不开新钟；真正开始才以新身份起算。没有证据仍显示有据可查的活动文字，不显示时长；不得借 prompt 到达时间、组件挂载、会话创建时间、检查点采集或首个 token 冒充开工。

## 落点与验收边界

- **面板/UI owner**：新建 `apps/web/src/surfaces/workbench/thread-details.tsx`（共享 trigger/host/body、分组、导航、展开与可选设置）；同目录 `thread-details-data.ts` 或 `apps/web/src/shell/api/thread-details.ts` 对接已裁剪合同。集成 [focus.tsx](../../apps/web/src/surfaces/workbench/focus.tsx) header/More、body、旧 details/messages 落点与 [app.tsx](../../apps/web/src/shell/app.tsx) `ThreadPage` 协作独立 header；[legacy-thread.tsx](../../apps/web/src/surfaces/workbench/legacy-thread.tsx) 仅历史适配。`SessionDetails`（[inspector.tsx](../../apps/web/src/surfaces/workbench/inspector.tsx) 102–300）含 `useWorkers`、activity、journal、SessionMessages 等；只保留在获准的 Session 详细目的地，**不能**作为协作 Reader 的复用组件。`SessionDocumentTabs` 仍是资源文档/预览所有者。
- **聊天状态 owner**：`atoms/model-choice.ts`/`session-model-picker.tsx`、`turn-hint.ts`/`turn-progress.ts`/`use-turn-progress.ts`、`queued-stack.tsx`、`surfaces/workbench/managed-thread-{chat,view}.tsx`；`focus.tsx` 的 queue/hint 计算与两个插槽（1477–1500、1587–1622）要与 UI owner 单写者交接，不能两个 checkout 同改整文件。**服务/Worker/合同 owner** 负责类型化身份、权限裁剪、执行和时间证据、脚本目标、Thread 自动化、关系/服务投影；不可由前端补猜。集成与发布门禁归父会话。
- **下一阶段先红后绿**：在用户可触达的边界先写失败断言，记录预期失败，再做最小实现。浏览器覆盖项目默认 Session、普通/managed Thread 与邀请只读，分别验证唯一入口、真实组与旧深链、同一窄画布/手机弹层、宽栏仍可输入/关后焦点、慢网络和切换目标不串数据。网络断言邀请读者不发项目/机器级查询，HTTP 另证伪造/撤权请求不读不写。两仓 A/B 点击 B，检查文件看 B、消息执行仍 A、脚本明确选 B 才在 B 跑；权限允许配置但不允运行与反向组合；普通 Thread 有绑定自动化时能看计划/结果，另一 Thread 不能读/改；一个已结束子代理 + 切过两次模型 + 一个侧聊时折叠数仍为 1。
- 三个状态测试通过真实呈现及 API/重开观察，不以私有 hook 或样式快照代替：沿用已知模型与新选择未确认、首条短暂受理不进队列而第二条确被前序阻塞、在相同运行中 turn 重开/刷新时钟不归零且后继排队不抢钟。可在 [queue-stack](../../e2e/queue-stack.spec.ts)、[session-model-observation](../../e2e/session-model-observation.spec.ts)、[turn-activity](../../e2e/turn-activity.spec.ts)、[thread-managed-ui](../../e2e/thread-managed-ui.spec.ts)、[thread-collaboration-ui](../../e2e/thread-collaboration-ui.spec.ts) 邻近添加；旧用例若要求「无阻塞也排队」，须以新用户语义替换而不是删断言。按[验收规范](../testing/README.md) 使用隔离数据，本规格不声称已跑任何产品测试。

### 参照物

本地 T3 `0fbd32628b41e1de98f14b2ac178b50409cabc91`，目录 `apps/web/src/components/chat/`：`ThreadDetailsCard.tsx`（41–67，按内容宽度决定栏或锚定层）；`ThreadDetailsPanel.tsx`（157–386，按工作内容分组）；`ThreadRelationshipsControl.tsx`（590–676，直属关系、旧子代理和侧聊分组）；`ThreadAutomationsPanel.tsx`（76–147，绑定范围与操作权限）；`threadDetailsItems.ts`（5–36，四个可选项默认关）。借布局和区分事实的方法；不照搬其本机编辑器、全局列表或假定本地桌面有权执行命令。Hub 的多机、成员权限与 Thread/Session 边界优先。
