# @latch-code/web

`dist/web` → `/link/`。

| 路径 | 职责 |
| --- | --- |
| `src/core/` | API、流同步、阅读位置、身份权限、确认、桌面桥 |
| `src/shell/` | 路由、共用侧栏、成员会话、只读子 Agent |
| `src/agents/` | 聊天、派发与协作 |
| `src/handoffs/` | 交接 |
| `src/markdown/` | 流式 Markdown |
| `src/` | `main.tsx` → `App.tsx` → `shell/AppShell.tsx` |
| `index.html`、`public/`、`vite.config.ts` | 入口、恢复页、开发代理 |
| `test/`（Node） | `pnpm test --project @latch-code/web` |

浏览器禁 Node。Host、core、testkit 仅测试。

- `src/core/` 仅导入本目录、`react`、`@latch-code/protocol`，禁布局组件。
- 按段收起，留插话，异常单列保留展开。失败命令单行。执行才动。滚动限 `useReadingPosition`，锚 `data-message-id`。刻度独滚，与待办用 `reveal`。换 Harness 分段读历史，撤权即清。
- 预览限授权句柄，媒体原地看，项目不借会话。树懒加载。不透明框与可信插件分开。`src/preview/AGENTS.md`。
- 插件面板随会话清理，可信代码无隔离，`compose` 只追加草稿。创造草稿独立于目录，重试保留模式。
- 市场随插件启停，iOS 不挂载；查源暂存只给本机完整管理设备；安装审阅绑已装与待装两版，成功留原窗，未知写绑 Host、设备。
- `securityCopy.ts` 安全错误按码写，拒收才报未发。
- `permissions.ts` 仅展示，Host 核权。`eventStream.ts` 换流静默，分报断流与同步失败。
- 本机只按 `isLocalListener`，[回环浏览器算远程](../../docs/ARCHITECTURE.md#安全模型概览)。缺邀请或已用完须重邀。
- 回复只链 http(s)、mailto，路径标记无 href。
- 本机确认走 `withConfirmation`，在[发起处](../../docs/DESIGN.md#设备与权限)反馈。未知留原请求，确认后解锁设置；[换权限](../../docs/STREAMING.md#会话设置的写入)成功再发。
- [草稿](../../docs/STREAMING.md#未发送的草稿)只存文字，疑似凭据留内存，摘录要 `all`；删会话、撤权或退出即清。项目失效留稿供显式继续（`composer/WorkspaceRecovery.tsx`）。
- 用 `@latch-code/ui` 令牌、层、原语；对话与看板分列滚动。
- 图标放 `src/assets/brands/`，许可放 `public/licenses/brands/`，用 `?no-inline`。草稿按账号 Harness ID 预取，会话随执行账号。
- 读 `HarnessInfo.capabilities` 与 `level`，不判 Driver；共享编码与 Host、测试向量一致。
- 会话按项目分组，旧会话用主目录；活跃按本轮开始时间排。
- 项目菜单仅新会话、编辑；会话冻结目录；可见时每 30 秒按 Host 的 `checkedOut` 分类（GIT-REVIEW）。
- 桌面文件夹签名需 `folders.protocolVersion === 1`。
- Mac 缺听写桥时提示重开桌面端。
- 电脑按来源识别，经 `computers.switchTo` 切换。
- 头像 URL 末次释放即收。
- 计量同 Host。拖入引用整删不补，输出勾选。首屏补齐，重读留锚，仅新消息淡入。派发按快照索引、目标去重定位，批审限原项。
- 留原文，派发卡确认，偏好不授权。
- 删会话勾选才清临时产物，过期重选。
- 设置留草稿、授权读回/准备原号；终端按需挂载保活，可删摘录。壳层原样重试未知写，接入离页不跳转，自行组队限本条。ProfileLayer 跨断点只移容器，保留实例，失去 `view`/`all` 即卸载。
- [排队](../../docs/DESIGN.md#后续输入托盘)绑原上传；按能力引导，未知写用原号。裸@、/ 不预选，@@ 会话。私聊回执定位原轮；旁问原处写，助手聊天只添草稿。粘贴替换选区。
- [Slash](../../docs/HARNESSES.md#会话命令) 透传，区分未报与空表；技能只补全，pi 限开头。替换 `/btw` 须确认；PR 摘录只追加草稿。
- 安全界面锁色。设置与安全模式同页共享 Host/设备外观未知写（CUSTOMIZATION）。

DESIGN 恢复页、模拟器首帧，HARNESSES 预取，STREAMING 缓存和首轮。
