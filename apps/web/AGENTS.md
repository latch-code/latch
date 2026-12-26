# @latch-code/web

浏览器与桌面端共用页面，构建到 `dist/web` 并挂载于 `/link/`。界面见 [DESIGN.md](../../docs/DESIGN.md)，流同步见 [STREAMING.md](../../docs/STREAMING.md)。

| 路径 | 职责 |
| --- | --- |
| `src/core/` | API、事件流、版本门禁、阅读位置、权限展示与桌面桥（不含布局） |
| `src/shell/`、`src/handoffs/` | 路由、顶栏、通知中心、跨机侧栏树与云电脑交接 |
| `src/composer/`、`src/conversation/` | 输入框、模型与权限面板、审批提问抽屉、对话回合 |
| `src/agents/`、`src/teams/`、`src/board/` | 我的 Agent 与聊天室、团队分工图、五列看板 |
| `src/markdown/`、`src/preview/` | 流式 Markdown 与隔离文件预览（见 `src/preview/AGENTS.md`） |
| `index.html`、`public/`、`test/` | 入口、`public/recovery.js` 首帧恢复、品牌许可与单测 |

## 不可由静态检查替代的不变量

- **权限门控与多机隔离。** `src/core/permissions.ts` 仅控制显隐，授权全由 Host 裁决；本机只认 `isLocalListener`（回环浏览器算远程设备，见 [安全模型概览](../../docs/ARCHITECTURE.md#安全模型概览)）。跨电脑请求绑定 `HostScope` 与 `useApi()`，离线不回落读本机，远端插件不进主上下文。错误经 `src/core/securityCopy.ts` 分流，安全错误码绝不拼接 Host 原文。
- **[回复与思考的强调](../../docs/streaming/reading-and-rendering.md#markdown代码与安全边界)。** 流式补全与定稿解析共用标点表。只补当前尾块的显示，保留疑似算式的星号，复制与保存取原文。旧引用的重复文字有歧义时只跳转到原消息。
- **流收敛与阅读位置。** 对话 `scrollTop` 只由 `useReadingPosition` 写入并以 `data-message-id` 锚定；切会话复用容器与编辑器，长会话走[分段读取历史](../../docs/STREAMING.md#分段读取历史)补页；工作过程按段折叠，待审批、失败、结果未知与子 Agent 单列。内存缓存与草稿（疑似凭据与非 `all` 设备的私有草稿仅驻内存）在实例、设备、权限变化或退出时即刻清空。
- **幂等写入与输入。** 发送、审批、取消、[排队](../../docs/design/conversation-and-composer.md#后续输入托盘)与交接均带持久 `requestId`，结果未知保留原请求核对、重试或放弃；[切换权限](../../docs/streaming/turns-and-approvals.md#会话设置的写入)须等换档确认后再发；本机确认经 `withConfirmation` 在[原处反馈](../../docs/design/devices-and-search.md#设备与权限)。输入 `@` 或 `/` 不预选候选，`@@` 专搜会话；插件面板无沙箱隔离，`compose` 只追加草稿不自动发送。
- **安全渲染与图标。** 回复不执行原始 HTML，仅放行 `http(s)` 与 `mailto` 外链，路径渲染为无 `href` 标记；安全面标 `data-secure`。品牌图标置于 `src/assets/brands/` 并以 `?no-inline` 导入，许可存于 `public/licenses/brands/`。
- **插件管理。** 市场跟随插件启停，iOS 不挂载。查找来源和暂存限本机完整管理设备，或经本机界面管理的无界面 SSH 目标（`view`、`run` 与 `all`）。仅已应用的插件设置页可用管理桥，飞书自动回复须单独授权。安装审阅绑定草稿与已应用版本，完成后保留原窗，未知写按 Host 与设备保留原请求。

## 按需参考

- [布局与壳层](../../docs/design/layout-and-shell.md) · [对话与输入框](../../docs/design/conversation-and-composer.md) · [客户端与原生流](../../docs/streaming/clients-and-native.md) · [阅读位置与渲染安全](../../docs/streaming/reading-and-rendering.md)
