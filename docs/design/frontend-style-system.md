# 前端样式与组件约定

适用于 Hub 的桌面、平板和手机 Web／PWA。以 [T3 Code 的 `base-mira` 组件源码](https://github.com/pingdotgg/t3code/tree/0fbd32628b41e1de98f14b2ac178b50409cabc91/apps/web/src/components/ui)为参考，采用同一套信息层级、紧凑控件和焦点反馈，不移植 T3 的业务、主题配置或构建系统。

## 组件与浮层

| 职责 | Hub 实现 |
| --- | --- |
| 选择器输入、列表、分组及键盘操作 | [`ui/combobox.tsx`](../../apps/web/src/ui/combobox.tsx)，基于 Base UI。会话和通用选择器共享这层，搜索规则、当前模型和选择后果由调用场景分别决定。 |
| 会话 Agent／模型 | [`session-model-picker.tsx`](../../apps/web/src/atoms/session-model-picker.tsx)，专注页和画布共用；所有端锚定输入栏。Base UI 面板按需加载，触屏首次打开不抢输入焦点。运行时回执和新会话确认遵循[模型提供商约定](model-providers.md)。 |
| 通用模型选择 | [`model-picker.tsx`](../../apps/web/src/atoms/model-picker.tsx)，桌面保留居中对话框、手机保留 Sheet；通用选择器只向调用方返回值，和会话运行时切换不是同一操作。 |
| 中性操作和管理页面 | [`ui/button.tsx`](../../apps/web/src/ui/button.tsx)、[`ui/management.tsx`](../../apps/web/src/ui/management.tsx)，用于导航、表单、列表、面板及加载／失败／空态，不代替业务判断。 |

保留 Hub 的对话框、Sheet、全局菜单和设置导航作为各自的浮层宿主。共享 Combobox 内联渲染，不再创建第二层弹窗。Esc 只关最上层；嵌套确认打开前先收起选择器；恢复原触发点或仍有效的输入框。触屏外点关闭不能顺带触发下方的发送键；输入法组合中的确认键不能提交模型或消息。

新增组件先检查共享层是否已有同职责控件。只引入有生产调用方的实现，不复制 T3 专属的设置、通知、路由、日历等依赖。已从 Web 依赖中移除 `cmdk`。适配的 Pi 与 OpenAI SVG 路径保留[来源及 MIT 声明](../../apps/web/public/licenses/session-agent-marks.txt)。

## 主题与状态

- 色值和阴影由 [`shell/styles.css`](../../apps/web/src/shell/styles.css) 负责。表面按 `bg`、`surface-*`、`overlay` 分层；文字用 `fg` 系列，主操作用 `action`，焦点用 `ring`。选中／悬停用中性底色，`live` 只用于流式或运行信号。旧的 `primary` 是前景色别名，不是操作强调色。
- 深色、浅色、跟随系统和高对比共用语义令牌；终端与代码块保有各自色板。普通卡片不靠阴影分组，浮层可用主题阴影。关系线型和运行、失败、停止、离线、结果未知继续有文字、图标或线型区分，不只靠颜色。
- 触控关键入口用真实的 44 CSS px，不使用可能受根字号影响的 rem 等效值；宽屏带触控仍要验收。键盘焦点、悬停和当前选择是不同状态。预留窄屏滚动空间，不让弹层或键盘遮住关键操作。

## 验收与发布

按[测试入口](../testing/README.md#web-提交门禁)检查桌面、320／390 手机和 768 平板视口，以及深浅色、高对比和减少动态效果。带运行时回执的流程使用隔离 Hub／Worker 与假 ACP，覆盖加载、权限、失败和缺回执，不用模拟成功掩盖状态差异。

发布仍须在真实 iOS Safari、Android Chrome、支持的移动端独立 PWA、触屏平板和桌面浏览器／PWA 验证软键盘、输入法、旋转和安全区；Playwright 模拟不能替代此门禁。按[发布验收清单](../testing/README.md#发布验收与检验记录)复核最终 Git 树。

[旧版「深色控制室」](visual-direction.md)保留为历史稿，可查画布关系线型和状态设计缘由；它不再规定当前主题、浮层阴影或字号。
