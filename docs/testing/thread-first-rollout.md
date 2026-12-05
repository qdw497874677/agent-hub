# Thread 工作台：迁移与验收

本说明针对新 **项目内真人对话**，不是把现有任务、Bot 或群聊一律改成 Thread。每条消息按受理时的目标投递。运行中的 OpenCode 不会因为输入框选了 Codex 而被中断；补充当前轮只用于有原生能力且能核实原回合的 Codex。

## 升级前，要不要跑脚本？

- **空库不用回填。**想让旧会话也有新只读入口，先按[测试与发布约定](README.md)备份 SQLite（包括尚在 WAL 的已提交数据），校验备份，并在备份副本上执行下面的命令。不要直接复制一个仍在写入的 `.db` 文件。
- **先检查，不改数据：**`node scripts/migrate-threads.ts --database <备份副本> --check`。检查报告里的候选、跳过和异常；遇到 `missingSchema` 或 `drift` 先调查，不根据目录、标题或相同的 Agent 猜归属。
- **再演练回填：**`node scripts/migrate-threads.ts --database <离线副本> --apply --offline`，然后再次 `--check` 和 `--apply --offline`；核对身份、游标稳定，第二次没有重复记录。`--offline` 是操作者对已停写的声明，不会替你停止 Hub。真正上线回填需要单独安排停写窗口、备份与恢复演练。
- 回填只加影子索引，不重放消息、释放未确认的投递、批准旧请求或迁移 Worker。旧地址和原审批仍保留。只读入口不能绕过原会话授权。

## 新入口与能力门槛

`HUB_THREAD_MULTI_BINDING=1` 只为**新创建**的 Thread 启用跨执行段调度。原回合必须有与原投递匹配的真实终态；未知时后续回合保持排队。关掉开关不把已经有多段历史的 Thread 退回多个独立 Session 写入器。

默认切换收件人只发送新消息。需要带历史时，先配置 `HUB_THREAD_HISTORY_RECIPIENTS` 的精确项目、Worker、来源 Agent/模型、目标 Agent/模型和策略版本，再由用户授权发送有限的历史。浏览选项不会开进程。`WORKER_CODEX_STEER=1` 是另一个独立选项：只在已验证的原生版本和当前在途目标均匹配时提供“补充当前轮”。HTTP 受理、Worker 已转发、真实运行时已处理是三种不同结果。

## 在隔离环境看真实行为

安装当前锁定依赖的独立检出作为 `TEST_REPO`，准备一个**新的空目录**作为 `PROBE_ROOT`。在具备脚本所列 bwrap、Node、OpenCode 2.4.2 和 Codex 0.168.0 二进制的 Linux 机器运行：

```sh
TEST_REPO=/absolute/test-checkout PROBE_ROOT=/absolute/new-empty-directory \
  PROBE_STEER=1 bash e2e/probes/run-thread-native-handoff.sh
```

探针隔离网络、账号、工作目录与数据。两个 Agent 是实际二进制，模型端是本地测试服务。它验证 A 结束前 B 不启动、B 只收到获准的输入、链接和目录不变、没有额外 Task，以及 Codex 对原生补充输入给出回执。不能用它证明公网模型质量、真机键盘体验或生产环境已完成迁移。

## 不应开放的路径

尚未证明按账号隔离的 Worker 不可承载“无项目私人工作区”。普通 Worker 的团队使用权、`WORKER_ROOTS` 和随机目录名不是私人沙箱。也不能用一个隐藏的 Project 模拟转换：共享目录可能连 `.agent-hub` 下的私有附件一同公开。在独立执行边界、历史/文件分离和不同账号的实际验收就绪前，不开放无项目执行或转团队发布。

## 团队协作执行环境

**读对话和运行 Agent 分开验收。** 在同一个已托管的项目 Thread 中，先用三个独立测试账号核对邀请、接受、审批、移交、撤权和原消息署名。没有共享环境时，参与者仍可按授权阅读，但不能发送。登录其他人的账号后，不应该因为浏览器有上一个账号的缓存而看到消息、邀请或收据。

允许共享运行是运维操作，不是邀请按钮的副作用：

1. 使用独立登记的远端 Worker，不用旧共享 Worker 凭据。Hub 的 `HUB_TEAM_THREAD_ENVIRONMENTS` 和 Worker 的 `WORKER_TEAM_THREAD_ENVIRONMENTS` 填写 JSON 数组。每项字段为 `teamId`、`projectId`、`workspaceId`、`workerId`、`workspaceRoot`、`agentId`、`model`、`imageId`、`volumeName`，以真实资源为准；不接受通配符。使用不可变的本地镜像 ID，而不是镜像标签。**不要把令牌、Provider 密钥或个人 HOME 放入配置或镜像。**
2. 专用 Docker 本地卷必须与此项目的已登记工作目录确切对应，并有 `agent-hub.team-id`、`agent-hub.project-id`、`agent-hub.workspace-id`、`agent-hub.worker-id` 四个匹配标签。镜像的固定入口是 `/opt/agent-hub/team-thread-acp`；进程非 root、禁外网、只读根文件系统，只挂载获准的专用卷。这里不支持把任意宿主目录绑进容器，也不表示在线商业模型自动可用。Worker 必须能独立核验目录与卷的真实路径；**不能核验就保持不可发送，不要为通过检查放开 Docker 数据目录权限。**
3. 在专用测试主机用[独立 OCI 探针](../../e2e/probes/team-thread-oci/run.sh)检查隔离运行；用实际外部 Worker 验证一条消息只进入预期的执行段。移除环境授权或更换 Worker 连接后，旧运行凭证不得继续派发；丢失回执不等于执行已结束。验收时分开记录「邀请／阅读」「队列和真实作者」「容器执行」三个结果，不能用直接启动测试容器替代后端正向验收。

同一 Worker 上，同一项目工作区可以配置多个 Agent 或模型，共用同一专用卷与规范路径。每个 Agent/模型组合只能对应一个镜像；卷或根目录不能跨项目工作区复用。对照两端的配置和 Worker 实际报告，不要只看 Hub 显示的候选项。

部署验收时给探针设置 `REQUIRE_TEAM_OCI_READY=1`；跳过后端启动不算通过。团队 OCI 模式必须收到此次启动的实际模型回执。该模式尚不支持把 ACP 权限请求转回原作者交互批准，因此一律取消权限请求，不自动选“允许”。这不会改变普通非团队 ACP 进程的既有设置。
