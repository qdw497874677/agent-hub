# 工作区浏览器：移植 T3，而不是重写预览

状态：选中已登记开发服务的[工作区网页标签](workspace-resource-tabs.md)后，由**拥有服务的 Worker**运行 Chromium。支持原有本机模式，也支持下文的受保护 HTTPS 入口与单独登记的远程 Worker；用户看到同一个查看器。能力不满足时保留来源卡；普通网站仍可外开。基线是 Hub `434f3bca`、[T3 Code `0fbd3262`](https://github.com/pingdotgg/t3code/tree/0fbd32628b41e1de98f14b2ac178b50409cabc91)。不改变文件阅读、已有标签身份、草稿或关闭语义。

## 哪些直接用 T3，哪些必须由 Hub 提供

| 层 | 决定 |
| --- | --- |
| Web/PWA | 移植 T3 的 [`ServerBrowserSurface`](https://github.com/pingdotgg/t3code/blob/0fbd32628b41e1de98f14b2ac178b50409cabc91/apps/web/src/browser/ServerBrowserSurface.tsx) 和 [流客户端、帧绘制器、输入协议](https://github.com/pingdotgg/t3code/blob/0fbd32628b41e1de98f14b2ac178b50409cabc91/packages/client-runtime/src/preview/serverBrowserStream.ts)。桌面 Web 和手机共用；不做 iframe、截图轮询或另一套模拟浏览器。 |
| 浏览器宿主 | 复用上游 [Chromium 上下文、页面、浏览器服务、流和控制权实现](https://github.com/pingdotgg/t3code/tree/0fbd32628b41e1de98f14b2ac178b50409cabc91/apps/server/src/preview)。其中 T3 所称 *server* 是执行环境；对应 Hub 是获准的 Worker，不是把所有用户的页面都放进公网 Hub 进程。普通网址和已登记的开发服务进入同一个浏览器界面。 |
| Hub 接口 | 负责把已登录用户、会话、项目、Worker、工作目录及目标服务映射到浏览器标签、查看权限和操作权限。连接流、领取控制、重连、下载都须验证当前权限；撤权须终止已有访问。不同用户默认不共享 profile、凭据或文件。现有[服务入口约束](development-services.md)保留，不能用用户输入的 `localhost` 代替已获准的服务。 |
| 打包 | 上游不是可直接 `npm install` 的独立浏览器组件。先按上游锁定版本证明预览服务可单独构建，再裁剪，保留原文件、测试与修改清单。Effect、T3 contracts/shared/client-runtime 和浏览器依赖留在适配层；不代理整个 T3 CLI 或其账号、终端等无关接口。复制部分保留 [MIT 版权许可](https://github.com/pingdotgg/t3code/blob/0fbd32628b41e1de98f14b2ac178b50409cabc91/LICENSE)，保留 Hub 自身品牌并遵循[商标说明](https://github.com/pingdotgg/t3code/blob/0fbd32628b41e1de98f14b2ac178b50409cabc91/TRADEMARK.md)，发行前另核实际依赖和浏览器二进制的分发条件。 |

## 第三组能力按平台对齐，不一概延期

| 能力 | 对齐口径 |
| --- | --- |
| 登录状态 | 普通 profile 可持久化；无痕或显式隔离的上下文不持久化。不导入用户个人浏览器资料。 |
| 共享查看 | 多个已获授权的查看者可看同一标签，一次一人控制；这不是跨账号公开分享链接。 |
| 人与 Agent 交接 | 沿用 T3 的查看与操作区分、控制权换代和在途操作排空。人控制时 Agent 可按权限观察，不得抢占写入。 |
| 上传下载 | 沿用当前控制者的文件选择器和有权限的下载通道；文件归属浏览器运行所在机器，不把客户端路径解释为 Worker 文件授权。 |
| 录屏 | [服务端](https://github.com/pingdotgg/t3code/blob/0fbd32628b41e1de98f14b2ac178b50409cabc91/apps/server/src/preview/ServerBrowser.ts#L2475-L2537)有 Agent 开始/停止页面录制的实现。**人工录屏按钮是桌面桥能力**；纯 Web 收到连续画面不等于正在录制。 |
| 调试 | 服务端能提供控制台和网络诊断；[完整 DevTools 菜单](https://github.com/pingdotgg/t3code/blob/0fbd32628b41e1de98f14b2ac178b50409cabc91/apps/web/src/components/preview/PreviewView.tsx#L523-L564)要求 Electron 桥。Hub Web/PWA 不造同名按钮、不暴露 CDP 端口；本范围不新增 Electron 客户端。 |

## 集成顺序与验收

1. **原版基线。** 固定源码、版本和许可证；先跑上游控制权与流路由测试，区分这些测试与 Hub 端到端验收。
2. **第一条完整路径。** 只对隔离测试环境启用：从 Hub 网页标签打开已登记服务，真实 Worker 上非 root、启用沙箱的 Chromium 返回首帧，实际操作本地测试页并看到页面状态改变。390px 触摸和 1280px 键鼠都要成功。第二位获准用户只读、未经授权用户无帧、控制者断线后不回放旧输入；关闭标签不停止开发服务。把服务端 `Manager → ServerBrowser → ServerBrowserStream` 与客户端原绘制器一起纳入验收。未通过前保留外开，不展示假成功。
3. **同一运行时扩大能力。** 加入普通网址、profile、多人查看、Agent 交接、文件和录制。普通网站和开发服务使用不同的网络权限；包括重定向与子资源在内，只有明确放行的目的地可达。无法证明隔离时不启用该入口。分别验收只读/操作、跨账号隔离、撤权、过期选择器、真实录制文件、关闭清理和 Worker 重连；不能用按钮渲染或静态截图代替。

Hub 的项目/Worker 权限、资源配额以及网页的网络隔离是宿主职责，不是另写一套浏览器。纯 Web 和 Electron 的能力差异遵循 T3；不以弱化宿主边界换取表面一致。

## 本机试验的边界

- 未配置远程入口时，只有**绑定 `127.0.0.1` 的 Hub 进程派生的非 root Linux Worker**可通过原 IPC 运行浏览器。`npm run build` 准备随版本提供的运行包和查看器；不需要配置外开预览端口或手填运行包路径。需要系统 Chromium、bwrap、当前用户可用的命名空间和通过自检的沙箱。可用 `HUB_T3_BROWSER=0` 显式关闭。校验失败不提供内嵌；只有原有外开权限和端口均可用时才允许外开。不会改用同名机器，也不会把公网 Hub 上的 root 当作浏览器用户。
- 网页只提交服务 ID。Hub 根据当前登录和工作目录权限重新找到服务，Worker 在连接上核对监听进程。真实 Chromium 只经隔离网络中的单目标连接访问该服务，不接触 Hub 登录 cookie 或控制套接字。每个试验标签使用新的无痕资料，不共享登录或文件。
- 只有创建标签的登录可操作；同一账户的另一有效登录只能查看，其他账户没有隐含查看权。这比上表的最终多人协作范围更窄。断线后以重新收到并绘制画面为准，不补发此前的点击或按键；返回来源只关闭浏览器标签，不停止开发服务。
- 真实浏览器回归在 [`e2e/development-services.spec.ts`](../../e2e/development-services.spec.ts)。正向用例不配置浏览器环境变量、也不配置开发服务外开端口；手机和桌面视口都应在选中服务标签后看到真实画面，服务收到一次操作，原会话草稿保留。「返回来源」后不会自动重开。缺少测试系统依赖的跳过、模拟帧或外开成功均不算内嵌验收。

### 如何复验

默认构建无需访问 T3 源码或下载浏览器。要重建固定版本的上游分发物，可参见[宿主构建说明](../../integrations/t3-browser/host/README.md)和[查看器构建说明](../../integrations/t3-browser/viewer/README.md)。在具备系统依赖的非 root Linux 测试环境中，使用[独立端口和数据目录](../testing/README.md)运行：

```sh
npm run e2e -- e2e/development-services.spec.ts -g 'Worker 真实浏览器'
```

此处测试的是 T3 的 Manager、Chromium 页面和 Web 画布，在 Hub 自己的登录与权限之下交互。流协议沿用 T3，运行在私有套接字上的转接层不是把整个 T3 HTTP 服务搬进 Hub。Chromium 155 的 390px 触摸和 1280px 键鼠用例验证了服务收到点击；桌面用例还验证连续移动后输入的完整字符串只提交一次，期间没有重连。这不是手机真机或 PWA 验收。

为限制负载，每个查看者最多约 2 帧/秒，不适合视频或高帧率操作。输入与视频分开：同一连接内，只合并相邻、修饰键相同且未按键的鼠标悬停移动；鼠标按下／抬起、键盘和文字保持顺序。每批都重新检查权限，撤权或断线时丢弃尚未转发的输入。普通网址、持久资料、Agent 控制、传文件和录屏均未在此范围开放。

## 远程 Worker 与云端 Hub

手机／桌面 → 专用 HTTPS 入口 → Hub → 已登记 Worker → 已核验的本机服务。云端 Hub 只转发画面和输入，不运行目标页面，也不会根据聊天里的 URL 任意连接主机。Worker 发起控制和返回连接，无需对外开放 Chromium、开发服务或调试端口。

1. **入口。** Hub 只监听回环，前置可信 TLS 反向代理。设置 `HUB_DEVELOPMENT_BROWSER_ORIGIN` 为面向用户的完整 HTTPS origin（无路径、无末尾 `/`），并在 `HUB_ALLOWED_HOSTS` 允许该主机名。`HUB_DEVELOPMENT_BROWSER_PROXY_PROOF` 是 Hub 和代理独享的 64 位小写十六进制随机值。代理应丢弃来访的 `Forwarded`、所有 `X-Forwarded-*` 和浏览器代理证明头，再设置准确的 Host、`X-Forwarded-Proto: https` 及 `X-Hub-Browser-Proxy-Proof`。HTTP 和 WebSocket 升级遵循同一规则；不向响应、页面或日志暴露证明。这个 origin 只提供可信 Hub 应用，不托管用户页面，不挂预览路径前缀，也不作为模型中转入口。不能用开放的 `0.0.0.0` HTTP 端口代替它。
2. **授权。** `HUB_DEVELOPMENT_BROWSER_GRANTS` 为 `[{"userId":"<账号 ID>","workerId":"<登记的 Worker ID>"}]`；不支持通配符。没有匹配就没有远程浏览器。修改配置后须重启 Hub，并在专用入口重新用账号密码登录。现有项目／工作区权限、机器使用权、Worker 凭据的 `files.read` 和 `service` 能力仍须满足。此入口不接受仅在普通 HTTP 建立的登录证明。
3. **宿主。** Worker 使用自己的登记凭据，经 `wss://<专用入口>/worker` 连入；需要受信任证书及支持沙箱的非 root Linux、Chromium、bwrap 和版本匹配的运行包。浏览器只在通过自检后提供。生产 Worker 不用明文 `ws://` 跨机器连接；回环仅用于同机或已经在本机终止的可信传输。旧 Worker、共享令牌、无权限或无法证明服务身份时，不改用另一台机器代跑。Hub 不需要安装 Chromium。
4. **生命周期。** 选中服务时重新检查登录、Worker、工作目录和监听进程。每个查看器使用一次性返回票据（走 `/worker/browser-stream`），只属于当前 Worker 控制连接和标签。Worker 的私有控制套接字和凭据不离开 Worker；Hub 登录 cookie 不传给目标页。仅查看器的连接暂时断开可重新连回同一页；Worker 断开或换代则丢弃旧标签运行状态和票据，不向新连接重放输入。
