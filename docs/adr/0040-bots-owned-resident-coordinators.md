# ADR 0040：Bot 是有主人的常驻协调者（参照 Orca）

- 状态：已接受（2026-12-04，David 确认；实现在 AGENT_HUB_BOTS_V2 flag 后，分 P1..P6 落地；删除旧代码的 PR 拿掉了 flag，线上用 flag 跑满一周后再合）
- 日期：2026-12-04
- 取代：ADR 0037 中 §1 对 Bot「持久性」的定义、§2 中 Bot 面的位置（消息区），以及 GLOSSARY 中「Bot」「容器会话」两条的部分内容
- 不变：ADR 0037 的三层词汇（Runtime / Agent / Session）、Project / Repo / WorkDir 的定义、Adapter 规则
- 相关：ADR 0018（群）、0019（记忆）、0023（审批卡）、0027（git 工作流）、0032/0036（连接器、投递内核）
- 参考：[stablyai/orca@5126606](https://github.com/stablyai/orca/tree/5126606116128baa346e613a7e6f40de103ba2e7) 的 Bots 设计，[analysis.md](analysis.md)

## 背景

ADR 0037 把 Bot 定义成「团队级、有 @id、运行时、启动选项和长期记忆」的成员，但实现上它只是一份角色配置：description 当系统提示，靠 `reuse` 决定开哪条会话，直接在项目目录里干活。

它没有家，没有待办，派出去的活也不可追踪。记忆只能用工具查，也没有「代表谁、谁能问」。Orca 已经验证了另一种模型：Bot 是协调者，有身份文件和记忆文件、一张待办表，把代码活派给 worker，结果以 PR 交回。

## 决策

1. **Bot = 有主人的常驻协调者。**
   - 团队级，带 `owner`（以主人当前的权限干活）和 `askers`（谁能问，默认只有主人）。
   - `@handle` 建好不可改，显示名可以改。
2. **家**：每个 Bot 住在一台 Worker 的长期工作目录里。
   - `SOUL.md`（身份）和 `MEMORY.md` 加 `memory/`（记忆）**以 hub 数据库为准、带版本，只能通过 bot 工具写**。
   - 家目录里是只读副本。
3. **会话注入顺序固定**：工具 → 规则（带版本）→ 你是谁 → SOUL → MEMORY（标成参考，按行截断）→ 本次来源 → （首次运行）。
4. **对话**：每个提问者一条 Home Chat，可以开新对话。另外每个外部线程一条，每次自动化运行一条（或续在指定对话里），群成员每个房间一条。这些都是 `taskId === null` 的容器会话，跑在家目录里。
5. **待办（Items）是 Bot 的工作状态**，有六种状态。「等你」汇总四类：待办提问、运行时审批、等人回的 ask、提问申请。
6. **代码活默认派给 worker**：在授权项目里建 Task、开临时 worktree、派生会话，以 PR 交回，记进 `bot_work`。SOUL 可以改这条默认。项目授权（BotGrant）的含义收窄为「能在哪些项目派活」。
7. **群是团队级的**，回复方式有三种：指定 Bot / 所有人 / 只回被 @ 的。防失控上限保留。
8. **自动化**收编连接器绑定：定时、事件、一次性，可以指定在哪跑、结果发到哪。迁移来的和模板带的都默认暂停。
9. **「谁能问」在 SessionInbox 入口强制**。名单不为空时，这个 Bot 和它派出去的 worker 一律要审批。
10. **后台例行**（只读巡视、无工具的记忆整理）默认关，只用 hub 托管模型。
11. **界面**：Bot 从「消息区」移到工作台侧栏的「Bot」区，结构是 Bot → 等你 → 对话 → worker。

## 后果

- **删除**：`reuse`（RoleReuse）；`bot_direct_*` 私聊绑定；legacy `/api/projects/:id/agents`；按名字反查 bot 的兼容路径；`description` 字段（迁成 SOUL）；记忆的 `role` 作用域（迁进 MEMORY）；消息区的 Bot 页；旧的触发器页。
- **新增**：`bot_askers`、`bot_docs(+history)`、`bot_chats`、`bot_items(+events, links)`、`bot_work`；`connector_binding` 上补自动化列；bot 专属 MCP 工具 `bot.*`；`/api/v2/bots*`；`/api/v2/needs-you`。
- **GLOSSARY 要改**：
  - 「Bot」：团队级的常驻协调者，有主人、名单、家和文档；通过项目授权派活。
  - 「容器会话」：加上 Bot 的 home/thread/automation 对话。
  - 新词：「家」「SOUL / MEMORY」「待办 / 等你」「派活（worker）」。
- **迁移**：身份、授权、群成员、绑定都迁过来；队列和收据不迁。由 flag `AGENT_HUB_BOTS_V2` 控制，P6 拿掉。
- **风险**：家 Worker 离线；有的运行时不支持审批（这种 Bot 不允许加别的提问者）；agent 直接改文件无效（靠规则和只读文件约束）。

## 没选的方案

- **纯 Orca，文件为准**：Worker 会被替换，也会离线，没法审计，所以不用文件做唯一来源。
- **Bot 继续直接在项目目录里干活**：工作状态分散，没有 PR 闭环，跟 Orca 的核心价值相反。
- **群保持按项目**：Bot 已经是团队级了，群跟着改；需要项目上下文时由成员派活。
