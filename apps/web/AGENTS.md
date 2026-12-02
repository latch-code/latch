# @latch-code/web

`dist/web` → `/link/`。

| 路径 | 职责 |
| --- | --- |
| `src/core/` | API、流同步、阅读位置、身份权限、确认、桌面桥 |
| `src/shell/` | 壳层、路由、会话控制；概要分列团队成员与子 Agent |
| `src/agents/` | 我的 Agent：总览按 Host 记录开原聊天、运行或工作电脑 |
| `src/handoffs/` | 交接 |
| `src/markdown/` | 流式 Markdown |
| `src/` | `main.tsx` → `App.tsx` → `shell/AppShell.tsx` |
| `index.html`、`public/`、`vite.config.ts` | 入口、恢复页、开发代理 |
| `test/` | `pnpm test --project @latch-code/web` |

browser 禁 Node 全局与模块。Host、core、testkit 仅测试。

- `src/core/` 仅导入本目录、`react` 与 `@latch-code/protocol`；禁用布局组件（lint）。
- 正文滚动只由 `useReadingPosition` 写，以 `data-message-id` 为锚；刻度列独立滚动，定位（含待办回合）走 [`reveal`](../../docs/STREAMING.md#阅读位置)。
- 预览只凭授权句柄，项目预览不伪造会话；文件树懒加载。不透明框与可信插件分开：`src/preview/AGENTS.md`。
- 插件面板随会话清理，可信代码无隔离，`compose` 只追加草稿。创造草稿独立于目录，重试保留模式。
- 市场随插件启停，iOS 不挂载；查源暂存只给本机完整管理设备；安装审阅绑已装与待装两版，成功留原窗，未知写绑 Host、设备。
- 安全错误文案按码取自 `src/core/securityCopy.ts`。
- `permissions.ts` 只是展示，Host 再查；事件流用 `eventStream.ts`（fetch），不用 `EventSource`。
- 本机只按 `isLocalListener`，[回环浏览器算远程](../../docs/ARCHITECTURE.md#安全模型概览)。登记缺邀请或已用掉时要新邀请。
- 回复只链 http(s)、mailto，路径标记无 href。
- 本机确认走 `withConfirmation`，在[发起处](../../docs/DESIGN.md#设备与权限)反馈。未知留原请求，确认后解锁设置；[换权限](../../docs/STREAMING.md#会话设置的写入)成功再发。
- [草稿](../../docs/STREAMING.md#未发送的草稿)只存文字，像凭据的只存内存，含摘录的要 `all`；删会话、撤权或退出即清。项目失效留草稿供显式继续（`composer/WorkspaceRecovery.tsx`）。
- 用 `@latch-code/ui` 令牌、层、原语；对话与看板分列滚动。
- 图标放 `src/assets/brands/`，许可放 `public/licenses/brands/`，用 `?no-inline`。草稿按账号 Harness ID 预取，会话随执行账号。
- 读 `HarnessInfo.capabilities` 与 `level`，不判 Driver；共享编码与 Host、测试向量一致。
- 会话按项目分组，仅旧会话回退主目录（`test/client-sessions.test.ts`）。
- 项目菜单仅新会话、编辑；会话冻结目录；可见时每 30 秒按 Host 的 `checkedOut` 分类（GIT-REVIEW）。
- 桌面文件夹签名操作需 `folders.protocolVersion === 1`（`test/shell-folders.test.ts`）。
- 电脑菜单按来源识别当前电脑，经 `computers.switchTo` 切换。
- 头像 URL 在最后一个使用者释放时回收。
- Host 计量，窗口同口径。本会话引用整删不补全。仅消息用 `motionAllowed` 淡入。
- 删会话勾选才清临时产物，过期重选。
- 设置留草稿、授权读回与准备原号；终端按需挂载保活，可删摘录；暂存未答写由壳层留，原样重试。ProfileLayer 跨断点只移容器、留同一实例（草稿、焦点、未知写），失去 `view`/`all` 即卸载。
- [排队](../../docs/DESIGN.md#后续输入托盘)附件绑原上传，「引导」按本轮能力追加，未知写用原号。裸 @ 无预选。私聊选一人发文字，回执定位原轮。粘贴纯文本替换选区。
- [Slash](../../docs/HARNESSES.md#会话命令) 透传，区分未报与空表；技能只补全，pi 限开头。替换 `/btw` 须确认；PR 摘录只追加草稿。
- 安全界面锁色。设置与安全模式共用同页保留的 Host/设备外观未知写（CUSTOMIZATION）。

恢复页、闭合围栏见 DESIGN；草稿预取见 HARNESSES；缓存见 STREAMING。
