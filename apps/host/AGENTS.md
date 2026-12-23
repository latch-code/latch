# @latch-code/host

| 路径 | 用途 |
| --- | --- |
| `src/{server,task-*,computer-directory}.ts`、`routes/` | HTTP/SSE、认证、按设备投影、限速 |
| `src/native*.ts`、`relay/` | 连接/发现/目录/撤销 (RELAY) |
| `src/{auth,presence*,agent-probes,audit,policy,egress,model-*,risk,paths}.ts`、`model-gateway/` | 登记、确认、审计、策略、网关、风险、路径 |
| `src/{host-state,crypto,identity,hub,session-*,history-import,prompt-queues,questions,config,providers,agent-*}.ts` | 状态/锁/回执/审查 |
| `src/plugins/` | `providers/`、`tools/`、`standard`、`workspace/marketplace` |
| `scripts/` | 启停/CLI/桌面/Linux npm 包 |

不变量：
- [账号目录](../../docs/HARNESSES.md#同一个-harness-的多个账号)仅 Host 可见，本机确认，解绑仍私有。
- 来源只信 `ListenerContext`。调序核全表。续写前核权。
- 接入按存储/ID 串行，重建后原会话只读。
- 授权和执行先审计，失败拒绝；撤销、拒绝、取消、删除与收紧照常（删 Agent 家除外），带 `x-latch-audit: failed`。detail 只含 ID、哈希、枚举、布尔、计数。
- 拒绝附言审计前后复核 `run` 与私有权。只计阻塞提问。
- 出站经注入 `fetch`，限预置、已确认或固定地址（插件 SSH 除外）。密钥绑源及路径，更新前、锁内复核；搜页/重定向拒含凭据。撤权换机弃在途结果。
- Standard 经 `classifyStandardCall` 分级；`requiresApproval` 不降级，未列工具默认 R2，插件工具仅经 `pluginToolTrust` 放宽并标外部（`test/risk.test.ts`）。
- 插件只用 `@latch-code/sdk`、`@latch-code/protocol`、本目录与同类共用文件，禁 Host 及他插件；仅 `standard` 用 `@latch-code/core`。
- 引用绑 ID/内容，首轮前绑定。输出勾选，旧端 128。逐批核权，目录合并同步。
- 数据面板前后核读权。
- `latchCodeRoot()` 固定；启动目录自动避开它，显式可选，写入仍 R2。
- 变更分域串行，项目读写锁，撤权并行。会话冻结目录，摘要复核成员与权限。
- 确认限 `PresenceService`，禁设备代批；复用须[三方一致](../../docs/ARCHITECTURE.md#应用包与命令行)。
- 终端、工作电脑限 `host.sock`、`run`、`all`。终端核目录身份，用 `terminalEnvironment`。跨机回执绑设备。
- 我的 Agent：@ 投固定聊，搜核设备与本人已结算轮。派发/互询/查项目核本人轮或聊天室 view/run/all，外源开关降级摘要；分工绑原轮，查普通 Code。家验身份可重建，`latch-home` 删。Standard 用默认 startConfig，写档/输入核 scope；定时核等级，仅等权迁移。组队绑人、轮、项目。
- 改绑核设备、请求 ID 和体哈希；忙闲仅供参考。旁问核选区/原设备/all，无工具；固定聊引用标外部。
- 本机 MCP [提示](../../docs/MCP.md#提示)先审计存来源再转发；远程拒。禁打包测试代码，组件自检。私有框架只取帧，转屏停 idb 输入。
- `work` 隐藏差异，重放先判限，核权再合并。扩展报告限普通来源 `admin`。投影保参数/回执/终态。
- `src/paths.ts`、`host-state.ts`、`env.ts` 只用可擦除语法（`tsconfig.strip.json`，Vite、Vitest 直读）。
- [附件](../../docs/ARCHITECTURE.md#附件)逐块核权，下载绑设备，排队绑上传者，本机看图。群只列原件。已入队按修订派发，核权免旧窗。
- 树/搜索限 files/all，Mac 限 `latch-files`。快照跳过构建缓存。索引无权，逐页核权。外部引用满查原文。预览绑 Harness/根身份/版本，晚回复核设备/正文窗口。
- 创作绑 Host 目录。查源、暂存限本机 `admin`、`all`，Git 暂存绑提交。市场随插件启停。[外观](../../docs/CUSTOMIZATION.md#host)写入需基版与回执，替换前复核权限。
- 插件随原生启用。`cli-admin` 限 `host.sock`，扩权写 L3 拒 409；`headless` 绑 `PATH` 预设；`host serve|stop|doctor|logs` 无秘密。停机留待办，按原消息判历史。
