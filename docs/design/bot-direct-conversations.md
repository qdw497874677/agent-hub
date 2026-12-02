# 我与 Bot 的项目会话：HTTP 契约

这里只处理已登录的真人向项目已获授权的 Bot 发言。不创建任务，不借用群、Bot 之间或连接器的会话。每个项目、Bot 和账号至多有一个当前绑定；它不是私聊承诺。项目会话历史仍按现有权限可读，管理员不能在此接口代别人发言。

基础路径：`/api/projects/:projectId/bots/:botId/conversation`。沿用 Web 账号与 CSRF 校验；不收 `accountId`、角色、目录、Worker 或目标会话 ID。

| 请求 | 成功响应与含义 |
|---|---|
| `GET` 基础路径 | `200 {sessionId: string \| null, canSend: boolean, placement: {workspaceId: string, workerId: string} \| null}`。只读，不启动 Worker，不创建会话或队列项。`canSend` 是此刻的权限及落点判断，不保证下一次执行成功。 |
| `GET` 基础路径加 `?requestId=…` | 另有 `receipt: Receipt \| null`。只查当前本人绑定。错误、超时、未获准和旧绑定均不能作为全局“从未发过”的证据。 |
| `POST` 基础路径加 `/messages`，JSON `{requestId, text}` | `202 Receipt`：SQLite 已受理，**不是** Agent 已收到或回复。已有的同键同文返回原始收据，即使已结束；同键异文返回 `409`。 |

`Receipt = {sessionId, requestId, seq, turn, deliveryId, state: 'queued'}`。`requestId` 取 1–128 位 ASCII 字母、数字或 `_.:-`；`text` 非空白，最长 32,000 个 UTF-16 代码单元，不裁剪。客户端对**一次显式发送意图**保存一个稳定键，不因超时或刷新另造键重发。项目/Bot 不可见时报错，不返回别人的绑定。

- **怎样确认结果：** 只读查询原 `requestId`；用收据里的 `sessionId` 和 `seq` 对照 `/api/sessions/:id/events` 的 prompt，`deliveryId` 对照 `/api/sessions/:id/deliveries` 和 journal 的 `ended.deliveryId`。`sending` 或无匹配终态不是完成凭据。未知结果不自动重发，已有事件按普通 session SSE 推送。
- **并发与失效：** 同一事务提交新会话（若需要）、绑定、prompt、FIFO delivery 与收据。策略检查后，到提交前用 SQLite 本连接变更数和外部连接版本检查短读窗口；遇到不相关写入也可能重做，只读最多 3 次、发送最多 4 次。持续变动则 `409`，不推测已提交，恢复后用原键核对。派发前再查当前账号、权限及落点，不能撤回已越过发送边界的帧。
- **重新授权：** 撤项目授权或删除 Bot 会在同一 SQLite 事务中永久停用旧绑定；重新授权、同名重建不会复活旧队列。原始会话仍可按项目权限读，其裸 prompt 不开放。新显式意图才能建立新绑定。针对旧绑定的重复请求键返回冲突，不被当作新发言。重复写入相同 grant 不会中断现有会话。
- **落点限制：** 优先采用项目 grant 指定的工作空间；未指定时才验证项目默认值。仅启用可证实归属的可用长期工作空间，绑定后不会替换目录或机器。不可写时不会退回其他项目或其他渠道。
