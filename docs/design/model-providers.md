# Hub 统一配置的模型提供商（Model Providers）

> 状态：已拍板（ADR 0013 accepted），实现中· 2026-10-30 · 关联：ADR 0013（草案）、ADR 0003/0007/0010/0011、`runtime-adapter-contract.md`
> 一句话：**能做，三家（Pi 1.4.0、OpenCode 1.19.4 与 v2.2.2、Grok 1.0.70）都已在本机实测「每进程注入一个 OpenAI 兼容提供商 → 模型清单出现 → 真实回复 HUB-OK」，且全局配置零改动。** Grok 支持自定义提供商，但只能靠「每会话私有 GROK_HOME」注入，代价最大。

## 1. 结论与每个 runtime 的注入机制（实测）

| runtime | 自定义提供商能力 | 选定的每进程注入方式 | 密钥怎么进 | 失败 / 不选的方式 |
|---|---|---|---|---|
| **Pi 1.4.0** | `models.json` 或扩展 `pi.registerProvider()`；api：`openai-completions` / `openai-responses` / `anthropic-messages` / `google-generative-ai`；支持 `refreshModels` 动态发现 | **`-e <会话私有>/hub-providers.ts`**（扩展里 `registerProvider("hub-<slug>", {baseUrl, apiKey:"$HUB_PROVIDER_<N>_KEY", api, models})`）+ `--model hub-<slug>/<id>` | 子进程 env；扩展文件里只有 `$VAR` 引用 | `PI_CODING_AGENT_DIR` 换目录：会连 auth.json/settings/会话一起换掉 ✗；`--api-key`：进 argv，`ps` 可见 ✗；改 `~/.pi/agent/models.json`：全局 ✗ |
| **OpenCode 1.19.4**（现装，v1 方言） | `provider.<id>`：`npm:"@ai-sdk/openai-compatible"`、`options.baseURL`、`options.apiKey:"{env:VAR}"`、`models` | **`OPENCODE_CONFIG_CONTENT`**（已用于资产，深合并即可） | env + `{env:VAR}` 引用 | `OPENCODE_CONFIG`（文件）也可用；issue #34638 说 ACP 忽略 CONTENT——**在 1.19.4 上不复现** |
| **OpenCode v2.2.2**（`opencode-ai@dev`，二进制 `opencode2`） | `providers.<id>`：`package:"@opencode/ai/providers/openai-compatible"`（另有 `anthropic-compatible`、`openai-compatible/responses` 等）、`settings.baseURL`、`env:[VAR]`、`models` | **`OPENCODE_CONFIG_CONTENT`**（ACP 与 `run` 都实测可用），备选 `OPENCODE_CONFIG` / `OPENCODE_CONFIG_DIR` | env（`env:["HUB_PROVIDER_<N>_KEY"]`） | `XDG_CONFIG_HOME` 指向临时目录：**不生效**（Model unavailable）；`acp --standalone`：不支持；issue #36990 称 v2 忽略 CONTENT——在 2.2.2 上不成立，但属于上游声明「兼容待恢复」的区域，需版本门 |
| **Grok 1.0.70** | **支持**：`[model.<id>]` 的 `base_url`、`env_key`、`api_backend = chat_completions / responses / messages`、`[model_providers.<id>]` 共享块 | **每会话私有 `GROK_HOME`**，里面写 `config.toml`（只含 `env_key` 名） | env（`env_key = "HUB_PROVIDER_<N>_KEY"`） | `GROK_CONFIG` / `GROK_CONFIG_PATH` 覆盖层：**白名单只收 `models/features/toolset/…`，`model.*` 表被丢弃**（实测不出现）；改 `~/.grok/config.toml`：全局 ✗ |

Grok 的诚实说明：
- 不需要 `grok login`、也不需要 `XAI_API_KEY`（实测两者都没有时，ACP `grok agent stdio` 照样列出并回复）。
- 代价：`GROK_HOME` 同时装着会话记录、日志、插件、规则、登录态。私有 GROK_HOME ⇒ 这个会话看不到用户的 `~/.grok` 规则/插件/登录模型；**恢复（session/load）必须复用同一个 GROK_HOME**，所以它不能放 tmpfs 随用随删，要跟会话同寿命。
- 另有 `--xai-api-base-url` / `GROK_XAI_API_BASE_URL`：只能把「xAI 线协议」整体改道（比如 hub 自建网关），不是多提供商方案，作为后备记录。

## 2. 领域模型（hub 侧）

```ts
// packages/domain/src/model-provider.ts（新聚合）
interface ModelProvider {
  id: ProviderId;
  teamId: TeamId | null;          // null = 全 hub（只有 hub 管理员能建）
  slug: string;                   // 'cliproxy' → 运行时里的提供商 id 'hub-cliproxy'
  name: string;
  protocol: 'openai-chat' | 'openai-responses' | 'anthropic-messages';
  baseUrl: string;                // https，或管理员显式允许的内网地址
  secretRef: string;              // SecretVault 里的名字，如 'provider/<id>/key'；值从不离开 vault
  headers?: Record<string, string /* 允许 ${secret:NAME} */>;
  models: ProviderModel[];        // {id, name?, contextWindow?, maxTokens?, reasoning?, input?}
  discovery: 'manual' | 'auto';   // auto = 定时/手动拉 GET {baseUrl}/models
  allowedModels?: string[];       // auto 时的白名单（glob）
  enabled: boolean;
  lastCheck?: { at: number; ok: boolean; latencyMs?: number; error?: string /* 已脱敏 */ };
  createdBy: UserId; updatedAt: number; keyRotatedAt: number;
}
interface ProviderAssignment { providerId; scope: 'team' | 'project' | 'worker'; targetId; }
```

- **静态加密**：复用现有 `SecretVault`（`storage-sqlite/secrets.ts`，主密钥 `HUB_SECRET_KEY` 或 `secret.key`，AES-GCM）。provider 表只存 `secretRef`。
- **RBAC（ADR 0011）**新增权限：`provider.read`（看名字/模型，不看密钥）、`provider.use`（会话里能选）、`provider.manage`（增删改、轮换、测试）。默认：team owner/admin = manage；member = read+use；viewer = read；hub 管理员 `hub.*` 可建 hub 级提供商。
- **分配**：provider 先属于 team（或 hub）；可再限制到 project / worker。会话可用集合 = `visible(principal)` ∩ 分配到 (project ∪ team) ∩（若 provider 限定 worker）该会话所在 worker ∩ runtime 支持的 protocol。

## 3. 模型选择器

- worker 上报的原生模型（ADR 0003，`provider/id`）+ hub 提供商模型 `hub-<slug>/<id>`，分组显示：「Hub · cliproxy」「本机 · Pi 原生」。
- `hub-` 前缀是保留命名空间：不会和原生 `openai/…` 撞车，原生配置一个字都不动；hub 渲染时也跳过已存在的同名 id 并告警。
- 不支持该 protocol 的 runtime 置灰并给原因（能力矩阵新增 `hub_providers` 能力：pi/opencode `available`，grok `limited: 私有 GROK_HOME，看不到本机规则/插件`）。
- 选了 Hub 模型，启动命令携带完整模型 ID（如 `hub-cliproxy/grok-3-mini-fast`）和一个 `grant`。默认只配置选中的提供商；支持 `opencode_relay_catalog_v1` 的 OpenCode 可在启动时额外注册有界的 Hub 中转模型目录。目录只含标识、协议和名称，不含上游地址或密钥，也不授权调用未选模型。

### 从会话输入区选择 Agent 与模型

专注对话和画布会话共用一个 Agent 与模型选择器。桌面、平板、手机和 PWA 都用同一个锚定浮层，优先在入口上方；空间不足时翻边或缩短局部滚动列表，不改用底部 Sheet。左栏区分会话 Agent 和正在浏览的 Agent；右栏只按当前浏览范围内的名称、来源或完整 ID 搜索，换 Agent 时清空查询。

选择器区分三件事：会话属于哪个 Agent、你选择了哪个目标模型、此刻能否证实运行时使用哪个模型。持久化的 `optionSpec.current` 是最近报告，不是进程存活证明；没有当前证据时不画绿色勾。浏览、搜索、关闭都不写入。需要另建的选项明确标记「新建会话」，是否带上下文及保留内容在确认层说明，取消回原入口并保留草稿。

目标由 `(agentId, model)` 表示：OpenCode、Codex 是运行时；本机和 Hub 提供商是各运行时下的模型来源，不能用提供商名称推断运行时。候选以当前机器、模型及权限为准；选择另一运行时不自动换机器或工作目录。新建任务与 Bot 设置不使用本入口。

**收藏跟账号走，不跟会话走。** 星标保存 `(agentId, modelId)`，同一账号在桌面、手机和其他模型选择入口共用，最多 100 项。收藏页取个人偏好和当前可见候选的交集；同名但来源不同的模型不会混在一起。点星标只保存偏好，不选择模型、发送消息或授予权限。取消收藏也不改变当前会话。

#### 给下一条真人消息选模型

在普通 OpenCode 会话（包括项目主控）里，点模型只改草稿。发送时才把 `{agentId, model}` 随这条消息交给 Hub；选「沿用会话模型」则不传这个字段。它既不是固定项目默认值，也不是把已入队的每一条消息都改成最后一次选择。消息 A 进行中，可以选另一个模型发送 B：B 先排队，不会打断 A。重复提交同一发送 ID 和相同内容返回原回执；不能用旧 ID 换模型、正文或附件。

投递到队首时，Hub 重新检查提交身份、权限、运行时和工作区，Worker 在真正发 prompt 前核对同一次运行的原生会话和模型。原进程已经证实不存在时，可直接用所选模型加载原生会话，不要求先恢复旧模型或再点一次；可安全热切时不重启。活进程需要破坏性切换、旧 Worker 无法证明目标、权限变化或上条结果未知时，**不改用别的模型、不假装已发送**。需要手动重启的，先处理未送达消息，再明确切换。Bot、群聊、委派及换外层 Agent 不通过这个真人逐条选择入口。

#### 运行时切换与显式管理

下面是执行层或显式管理操作，不是点草稿候选时依次弹出的确认框。

| 选择 | 执行动作 |
|---|---|
| 同 Agent、可原地改模型 | 保留 Hub 会话及原生会话。只有当前运行时对本次请求回报匹配的目标值才叫「已确认」，确认后只更新选择器，不在输入框上方保留成功提示。仅保存的值标注「待生效」，超时或无确切回执标注「未确认」，只读重查不重发。 |
| 同 OpenCode、两个启动时已注册的 Hub 中转提供商 | 仅限会话创建者本人登录。空闲的原进程、当前连接和原模型都有证明，且服务端返回确切热切目标时，可在同一进程内切换。确认携带目标、原模型和 `mode: 'hot'`；中转先暂停授权，匹配本次请求的运行时回执和最新权限后才放行目标。既不重启，也不重发上一条消息；不会因失败自动改走重启。 |
| 同 OpenCode、跨本机与 Hub，或跨不满足热切条件的提供商 | 若原会话可安全续接，界面明确提示要重启 OpenCode、加载同一个原生会话。只有匹配本次启动凭据、原生会话标识和目标模型的回执才更新当前模型；保留 Hub 会话、历史和草稿，不自动发消息。已启动的旧进程不会被追加入新的提供商配置。 |
| 同 OpenCode、重连或原进程已退出 | 浏览只读。原进程仍在不等于允许替换它。若 Worker 明确报告原进程不存在，且保存的原模型可核对，队首消息可直接以**目标模型**加载同一原生会话；不先启动旧模型，也不在没收到匹配回执时发送。旧客户端显式验证或恢复原模型的请求仍可用。 |
| 同 Agent、跨来源但不满足安全续接条件 | 不调用旧客户端的隐式重启分支。能确认原任务、机器和工作空间时，仍可明确「用此模型新开会话」；不带旧对话、不自动发送，也不动原会话及草稿。创建结果未知时先去会话列表核对。 |
| 换 Agent（第二期） | 「换 Agent，带上下文继续」明确新建一条可见的 Hub 会话及**新原生会话**。新会话标明来源，但不创建分叉或通信连线，也不增加访问权限。首版限普通任务的单工作区会话，保持同一台机器、同一工作区，不传来源原生引用、选项或工具授权。 |

OpenCode 跨来源续接要求 Worker 在当前连接上支持 `model_resume_v1`，且能确认原工作区、原生会话标识和当前模型。普通启动将明确回报的当前模型与完整模型清单分开发送；清单超过传输限额，不等于当前模型未确认。对空闲、已核实的进程，同一提供方内热切不会重启；Worker 在该次请求的回执中提供同一次启动、原生会话和目标模型的运行时证明，Hub 确认保存后据此更新续接资格。旧 Worker 不提供这项证据时，不能用保存的值代替它。选择器正在核对资格不等于候选不可用。

重连后只读核对要求 Worker 同时支持 `model_reverify_v2` 和 `model_live_inspect_v1`。核对仍存活的运行时必须匹配本次连接已接管的原生会话及同一运行时代次；冷恢复还要求保存的模型非空并与上次运行时选项快照一致。历史快照不是当前就绪证明，确认时也要检查用户看到的原模型未变。

确认切换或恢复后，在支持预留的 Worker 上先核对原落点、原运行时代次（或确实未运行）和空闲状态，再停止旧进程，最后更新本次运行所需授权；拒绝预留不会停掉现有进程或撤销其授权。缺少证明、Worker 版本过旧、会话繁忙或送达未确认时拒绝切换，选择器内显示原因。重启中或回执未知时禁止发送和冲突操作；未知时只允许用户单独确认恢复原模型。不重放切换、不自动新建会话、不静默改用别的模型。

这与 T3 Code 把选择绑定在 `instanceId + model` 的原则一致：在 Hub 中实例边界是会话的外层 Agent 与机器，不是 `hub-…` 或本机模型提供商名。新建会话时手动模型归属该选择范围；目录刷新不替用户改选。Bot 切换外层 Agent 时不继承旧模型与启动选项。设置页的机器报告和项目可用的 Hub 提供商分别标明来源，都不代表某个会话当前正在用它们。

#### 切换链路的职责边界

| 问题 | 唯一判据 | 不代表什么 |
|---|---|---|
| 两个 ID 是否同来源？ | `domain/model-source` 的纯解析规则；Web 通过 `contract/model-source` 使用同一份实现。 | 跨来源不等于一定要重启；看到候选或收藏也不等于获准使用。 |
| 能做什么、这次写入成功了吗？ | Web 与 Hub 共享 `contract` 的 `modelSwitchRequest`、`ModelSwitchStatus` 与 `ModelSwitchReply`。GET 描述资格或在途状态；POST 承载一次明确意图，最终的 `applied` 不能从 GET 推导。 | 网络断开不是拒绝；重新读到当前模型也不是丢失的写入回执。 |
| 恢复能否取代这次切换？ | 会话协调器用持久记录、操作 ID、Worker 与连接识别活动操作；查询和恢复共用同一判定。 | 等待中的热切不能被当成失联启动；旧超时或回执不能撤销后继授权。 |
| 哪一方能使用哪个上游？ | Hub 中转按身份、项目、Worker 和当前模型发放、复核授权。协商目录模式后只能发受此约束的句柄，否则拒绝。 | 不能因为二次核对失败而改发旧模式的凭据。 |
| 恢复成功后能否再次热切？ | 普通启动和严格续接都可传递 OpenCode 对当前模型的独立原始报告；其值与原生引用、运行时代次及已保存目标匹配才开放热切。 | `modelResume` 证明本次续接，不能替代独立的当前模型报告。 |

普通 `set_option`、跨中转原地切换、重启并加载原生会话保留独立执行路径：后两者分别还涉及授权交接、进程替换；把它们合成“选项写入成功”会丢失这两个边界。新增运行时应先声明能提供哪种证据，再接入相应路径，不在选择器里增加例外。

跨 Agent 候选只支持会报告原生会话标识的适配器（目前是 ACP 和 Codex）及其在当前机器上列出的本机模型；Hub 提供商模型不属于这批。Worker 还须在当前连接上声明 `session_start_native_ref`，旧 Worker 上普通会话照常，交接须先升级 Worker。能力声明只是候选依据，不能代替该次启动回执。

跨 Agent 确认时重新检查机器、目标和权限。原会话存在待提交入队、排队、在途或结果不确定的消息时不给交接，不能用超时或「会话空闲」冒充已结束。核对通过后固定来源游标，保留原会话、草稿和队列；同目录不等于文件隔离，不自动中断、提交或恢复文件。

按游标生成有界的 [交接文档](../adr/0029-context-handoff.md#跨运行时前置抽象交接文档)，只收录已获准且可确认出处的对话。缺少证据的历史明确省略；必要时由用户确认不带历史继续。旧附件、工具状态和审批不迁移。创建目标不自动发消息：用户在新会话发第一条时，历史作为该请求的上下文，用户原话单独保留。重复确认找回同一个目标会话；首条入队与交接凭据应原子记录，跨重启不因超时重发。分别展示「会话已创建」「运行时已就绪」「首条已排队／结果待核对」「回合已结束」，不拿任一前序状态冒充已回复。

桌面与手机共用判断和反馈，分别用 Playwright 验证当前值、候选的执行后果、确认与取消、未确认时无重放。跨 Agent 另用实际 Hub、Worker 和独立运行时验证身份、队列及重启后对账。保留同一可见时间线的跨运行时切换不是这两期的交付条件；它需要持久运行时代际和旧帧隔离。

#### 跨 Agent：三个独立的提交点

1. **确认交接。** 在同一个 SQLite 事务里重验来源游标、任务和工作区绑定、以及来源没有待处理或无法核对的发送，再创建普通派生会话和独立交接记录。同请求键重试只找回这一条目标。历史读取可以截短；来源是否有未决请求不能只查最近若干条。历史出处不明可以省略，但有未决请求时不能用「不带历史」绕过。提交之后来源可继续使用，其新增消息不进入这次交接。
2. **接收首条真人消息。** 首版只由确认人提交非空文本；处理前重验对来源和目标的当前权限。以实际新消息和目标预算计算历史，默认不携带附件、不推测回合归属。若有资格的历史只能全部舍弃，先明确确认无历史继续。把目标 journal 的用户原话、唯一 delivery 及其首发回执同事务落库：历史只装配进这条 delivery，不冒充用户发过的消息。普通发送、连接器、会话消息和 Worker 入站事件不能提前占用这条首发。
3. **认领原生启动。** 创建目标不启动也不发送。首次入队后，在任何启动网络操作之前持久记录该次启动认领；只有当前 Worker 连接上匹配目标与该尝试的就绪回执，且回执里的原生会话标识已原子持久化，才能派发已入队的消息。回执缺少有效原生标识时显示启动失败，不投递。启动或首发结果不明时查回原记录，不自动再次启动、不重复发送、不在来源会话补跑。已落库的确切回合终态只补收尾，完成后普通恢复仍使用目标自己的原生标识。

## 4. 下发协议与密钥生命周期

```ts
interface ProviderGrant {          // server → worker，随 session-start 帧
  slug: string; protocol; baseUrl; headers?; models: ProviderModel[];
  envName: string;                 // 'HUB_PROVIDER_1_KEY'
  secret: string;                  // 明文，只在这一帧、只在内存
}
```
1. server 在 `sessions.start` 用例里按 §2 解析可用集合 → `SecretVault.reveal()` → 组帧，**只走已认证的 worker 长连接（TLS）**；审计记 `provider.use`（谁、哪个会话、哪个 provider、哪台 worker，不记值）。
2. worker：`adapter.providers.render(grants)` → `LaunchPlan`：
   - `env[envName] = secret`（唯一出现明文的地方）；
   - 私有文件（Pi 扩展 / Grok config.toml / 可选 OpenCode 配置文件）只写 `$VAR` / `{env:}` / `env_key` 引用——**conformance 断言文件内容不含密钥**；
   - argv 不含密钥。
3. 进程退出 / `dispose` ⇒ 清理私有目录（Grok 例外：保留到会话删除，因为恢复需要）。
4. **恢复/重启**：worker 不持久化密钥；会话 resume 时 server 重新下发 grant（顺带实现轮换生效）。
5. 日志：`LaunchPlan.redacted()` 只列 env 键名；ACP/RPC 原始流不落日志；错误信息过脱敏器（把已知 secret 值替换为 `***`）。

### 落盘取舍
| 方案 | 优点 | 缺点 |
|---|---|---|
| A. 只进 env（推荐，三家都可行） | 不落盘 | 同 uid 进程可读 `/proc/<pid>/environ`；agent 的 bash 工具子进程会继承 env ⇒ **agent 自己能 `echo $HUB_PROVIDER_1_KEY`** |
| B. 私有目录在 tmpfs（`$XDG_RUNTIME_DIR` 或 `/dev/shm`，0700） | 文件不进磁盘 | 只适合不含密钥的渲染文件；Grok 的 GROK_HOME 要跨重启保留，不能放 tmpfs |
| C. 本机 relay（worker 起 `127.0.0.1:随机端口` 反代，agent 只拿一次性会话 token） | 真密钥从不进 agent 进程；可按会话计量、限速、吊销 | 要实现流式反代（SSE），多一跳；Pi/OpenCode/Grok 都只需把 baseUrl 指向 relay，适配层不变 |

建议 v1 = A + B，并对 agent 工具子进程**剥离** `HUB_PROVIDER_*`：Grok 有 `[shell_environment_policy]` 可配（覆盖层白名单允许），Pi/OpenCode 暂无同等开关 ⇒ 风险明示；v2 = C（与已有 MCP relay 同一模式，见 `mcp-relay.ts`）。待决 D1。

## 5. 各 runtime 的 ProviderRenderer

**Pi**（protocol → api：openai-chat→`openai-completions`，openai-responses→`openai-responses`，anthropic-messages→`anthropic-messages`）
```ts
// <session-dir>/hub-providers.ts（生成，无密钥）
export default function (pi) {
  pi.registerProvider('hub-cliproxy', { name: 'Hub · cliproxy', baseUrl: 'https://…/v1',
    apiKey: '$HUB_PROVIDER_1_KEY', api: 'openai-completions', models: [/* … */] });
}
```
args 追加 `-e <path>`；模型走现有 `--model`。与现有 MCP 注入一样经 `piAssetArgs` 拼装。

**OpenCode**：按 `opencode --version` 选方言，深合并进现有 `OPENCODE_CONFIG_CONTENT`（`mergeConfig`，用户的值优先，所以 `hub-` 命名空间必须不冲突）。
- v1：`{"provider":{"hub-cliproxy":{"npm":"@ai-sdk/openai-compatible","options":{"baseURL":"…","apiKey":"{env:HUB_PROVIDER_1_KEY}"},"models":{"grok-3-mini-fast":{}}}}}`；anthropic → `@ai-sdk/anthropic` + `options.baseURL`。
- v2：`{"providers":{"hub-cliproxy":{"env":["HUB_PROVIDER_1_KEY"],"package":"@opencode/ai/providers/openai-compatible","settings":{"baseURL":"…"},"models":{…}}}}`；anthropic → `anthropic-compatible`，responses → `openai-compatible/responses`。
- 注意 v2 的 `policies`（`provider.use` deny）可被用户/系统配置阻断，渲染后用 ACP `session/new` 的模型清单自检，缺了就报「被本机策略禁用」。

**Grok**：每会话 `GROK_HOME=<worker-state>/grok-homes/<sessionId>`（0700），写
```toml
[cli]
auto_update = false
[model_providers.hub-cliproxy]
base_url = "https://…/v1"
api_backend = "chat_completions"   # responses / messages
[model.hub-cliproxy--grok-3-mini-fast]
model = "grok-3-mini-fast"
model_provider = "hub-cliproxy"
env_key = "HUB_PROVIDER_1_KEY"
```
只在会话选了 hub 模型时才用私有 GROK_HOME（否则沿用用户的，行为不变）。Grok 模型 id 没有 `/` 层级，用 `hub-<slug>--<id>` 编码。Anthropic 需要 `x-api-key`：用 `env_http_headers = {"x-api-key" = "HUB_PROVIDER_1_KEY"}`（不把值写盘）。

## 6. 可用性检查、发现、轮换、审计

- **测试连接**（`POST /api/providers/:id/test`，`provider.manage`）：**由 server 发起**，`GET {baseUrl}/models`（openai）或一次 1-token 的 messages 调用（anthropic），10s 超时，记录 latency 与脱敏错误到 `lastCheck`。可选「从某 worker 测」（worker 出网与 hub 不同，例如 tailnet 地址）——待决 D4。
- **自动发现**：`discovery:'auto'` 时同一接口拉模型，经 `allowedModels` 过滤后写入 `models`；默认手动刷新，不定时（避免费用/限流）。
- **轮换**：`PUT /api/providers/:id/key` 只写 vault，`keyRotatedAt` 更新；已在跑的会话用旧 key 直到结束或 resume（重新下发）；提供「强制重启相关会话」按钮为后续项。
- **审计动作**：`provider.create / update / delete / rotate / test / use`，带 IP 与 team（ADR 0011）；值永不入审计。

## 7. 与 agent 原生配置的共存与优先级

1. hub 只**新增** `hub-*` 命名空间的提供商，不覆盖、不读取 agent 原生凭据（`~/.pi/agent/auth.json`、OpenCode auth、`grok login`）。
2. 优先级：会话显式选择 > 项目默认 hub 模型（可选设置）> `PI_DEFAULT_MODEL` 等 worker 设置 > agent 自己的默认（ADR 0003「空 = agent 默认」不变）。
3. 用户本机配置里若已有同名 `hub-*`：渲染跳过并告警，不覆盖。
4. 团队可选「只允许 hub 提供商」（禁原生模型）——依赖各 runtime 是否能禁用原生：OpenCode v2 有 `policies`、Grok 有 `allowed_models`、Pi 有 `--models` 过滤；作为待决 D5，不进 v1。

## 8. 决定（2026-10-30 David 拍板）

| # | 决定 |
|---|---|
| D1 | **从第一天就走本机中转**：worker 起 loopback 代理，每会话 token，代理注入真 key；agent 只见中转 URL + 会话 token |
| D2 | 支持个人（用户级）自带 key 提供商，另有 team / hub 级 |
| D3 | 默认仅下发选中的提供商授权。已协商的 OpenCode 中转允许注册其他候选，但每次只授权一个模型；其他跨来源切换仍须明确重启或新建。 |
| D4 | 测试连接从 worker 发起 |
| D5 | v1 不做「禁用原生模型」 |
| D6 | Grok 支持（每会话私有 GROK_HOME，接受代价） |
| D7 | OpenCode 以 v2 方言为准；v1 只在零成本时保留 |
| D8 | 先做 runtime-adapter-contract M1–M4（行为不变），再做提供商 |

中转安全要求：只绑 127.0.0.1；每会话随机 token（会话结束即失效）；key 不进 argv / 文件 / 日志；conformance 断言。§4 的方案 C 即为 v1 方案，方案 A 不再采用。

### 原始待决项（存档）

- **D1 密钥形态**：v1 env 注入（agent 的工具子进程能读到 key）还是直接上本机 relay（key 不进 agent）？建议：v1 env + 告知，v2 relay。
- **D2 作用域**：提供商只允许 team 级 + hub 级？是否需要「个人提供商」（用户自带 key）？
- **D3 会话内切换**：开会话时下发该会话可用的**全部** hub 提供商（可中途切），还是只下发选中的那一个（最小暴露，换提供商需重启会话）？建议后者。
- **D4 测试连接从哪发**：server 还是指定 worker（两者网络可能不同，cliproxy 是 tailnet 地址）？
- **D5 是否支持「禁用原生模型」策略**（v1 不做）。
- **D6 Grok**：接受「选 hub 模型时会话看不到本机 Grok 规则/插件、GROK_HOME 跟会话同寿命」这一代价？或者 Grok 先不开放 hub 提供商。
- **D7 OpenCode v2**：现在 worker 装的是 1.19.4；v2 仍是 dev/beta 标签。是否现在就为 v2 方言写渲染（实测可用），还是等 v2 进 latest？
- **D8 是否先做 runtime-adapter-contract 的 M1–M4 重构再做提供商**（建议是：提供商作为契约的第一个新能力落地）。

## 附录 A：实测记录（2026-10-30 10:50–11:10 PDT，本机）

测试提供商：cliproxy（OpenAI 兼容，key 从 `~/.config/agent-hub/cliproxy.env` 读入进程环境，**未打印、未写入任何渲染文件**），模型 `grok-3-mini-fast`，提示 `Reply with exactly: HUB-OK`。
全局配置哨兵：`~/.pi/agent/models.json`、`~/.pi/agent/settings.json`、`~/.config/opencode/opencode.json`、`~/.grok/config.toml` 实验前后 sha256 **全部不变**。

| # | runtime / 方式 | 模型清单 | 回复 |
|---|---|---|---|
| 1 | Pi 1.4.0 `pi -e hub.ts --list-models` | `hub-cliproxy grok-3-mini-fast` ✓ | — |
| 2 | Pi `-e hub.ts -p … --model hub-cliproxy/grok-3-mini-fast` | — | `HUB-OK` ✓ |
| 3 | Pi `--mode rpc -e hub.ts`（hub 实际用的模式） | `get_available_models` 含 hub-cliproxy ✓ | `HUB-OK` ✓ |
| 4 | OpenCode 1.19.4 `opencode acp` + `OPENCODE_CONFIG_CONTENT`（v1 方言） | `session/new` 含 ✓ | `HUB-OK` ✓ |
| 5 | OpenCode 1.19.4 `opencode acp` + `OPENCODE_CONFIG` | ✓ | （未单测回复） |
| 6 | OpenCode v2.2.2 `run --standalone` + CONTENT / CONFIG / CONFIG_DIR / cwd `opencode.json` | ✓ ✓ ✓ ✓ | `HUB-OK` ×4 ✓ |
| 7 | OpenCode v2.2.2 `run --standalone` + 临时 `XDG_CONFIG_HOME` | ✗ | `Model unavailable` ✗ |
| 8 | OpenCode v2.2.2 `opencode2 acp` + CONTENT / CONFIG | ✓ ✓ | `HUB-OK` ×2 ✓ |
| 9 | OpenCode v2.2.2 同 HOME 第二个进程不带配置 | ✗（未泄漏到别的进程）✓ | — |
| 10 | OpenCode v2.2.2 `acp --standalone` | ✗（不支持该用法） | ✗ |
| 11 | Grok 1.0.70 私有 `GROK_HOME` + `grok models` | `hub-cliproxy` ✓ | — |
| 12 | Grok 私有 `GROK_HOME` + `grok -p … -m hub-cliproxy`（无 XAI_API_KEY、无登录） | — | `HUB-OK` ✓ |
| 13 | Grok 私有 `GROK_HOME` + `grok agent stdio`（ACP） | ✓ | `HUB-OK` ✓ |
| 14 | Grok `GROK_CONFIG` / `GROK_CONFIG_PATH` 带 `model.*` | ✗（白名单丢弃） | — |

OpenCode v2 安装在隔离前缀 `/tmp/oc2`（`npm i --prefix`，未动全局 npm），所有 v2 实验都用临时 HOME；v2 会自己拉起后台 `serve --service` 进程，实验后已结束。v2 的 ACP 在默认（非 standalone）模式下仍按调用进程的 env 生效且不串到别的进程（#8/#9），但这是后台服务模型——上线前 conformance 集成档要固定版本复测。
