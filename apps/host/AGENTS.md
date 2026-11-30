# @latch-code/host

| 路径 | 职责 |
| --- | --- |
| `src/{server,task-delta,task-content}.ts`、`routes/` | HTTP/SSE、认证、投影、限速 |
| `src/native*.ts`、`relay/` | 原生连接与发现（跨网配对见 RELAY.md）、墓碑、目录 |
| `src/auth.ts`、`presence*.ts`、`agent-probes.ts`、`audit.ts`、`policy.ts`、`egress.ts`、`model-*.ts`、`model-gateway/`、`risk.ts`、`paths.ts` | 登记、设备与本机确认；审计；`policy.json`；出站与模型网关；风险分级；路径 |
| `src/{host-state,crypto,identity,hub,session-meta,prompt-queues,questions,config,providers}.ts`、`src/agent-*.ts` | 状态、锁、加密与回执 |
| `src/plugins/<种类>/<id>/` | `providers/`、`tools/`、`standard`、`workspace/marketplace` |
| `scripts/` | 启停、CLI、桌面启动与构建 |
| `test/` | 夹具：`test/helpers/host.ts` |

不变量：
- [账号目录](../../docs/HARNESSES.md#同一个-harness-的多个账号)仅 Host 可见，本机确认，解绑仍私有。
- 请求来源只信 `ListenerContext`，不信请求头。
- 授权与执行先审计，写不进即拒绝；撤销、拒绝、取消、删除与收紧照常（永久删 Agent 家除外），响应带 `x-latch-audit: failed`。审计 detail 只含 ID、哈希、枚举、布尔、计数。
- 拒绝附言在审计前后复核 `run` 与私有权限。
- 出站经注入的 `fetch` 和策略，限预置、已确认（含插件接线）或固定地址，插件 SSH 源除外；密钥限绑定的源和路径，更新前与锁内复核目标（`test/providers.test.ts`）。
- Standard 由 `classifyStandardCall` 分级；`requiresApproval` 不能降级，未列工具（含插件工具）、异常或未知值均按 R2（`test/risk.test.ts`）。
- 插件目录只用 `@latch-code/sdk`、`@latch-code/protocol`、本目录与种类目录下的共用文件，不导入 Host 或其他插件目录；只有 `standard` 用 `@latch-code/core`（`.oxlintrc.json`）。
- 数据面板调用与返回前核对会话当前读取权限（`test/ui-panels.test.ts`）。
- `latchCodeRoot()` 固定；启动目录自动避开它，显式可选，写入仍 R2。
- 项目内变更与启动串行，跨项目及撤销收紧可并行。会话冻结目录；项目摘要复核当前成员与文件权限。
- 确认只经 `PresenceService`，无设备签名批准；确认组件按[固定身份](../../docs/ARCHITECTURE.md#应用包与命令行)核验后才运行。
- 终端、工作电脑限 `host.sock`、`run`、`all`；终端复核目录身份，环境用 `terminalEnvironment`。
- 我的 Agent：@ 投唯一聊天；家验身份，缺失可重建，删经 `latch-home`；后台核实际等级，手动不授后台权。默认项走 startConfig。
- 改绑核设备、请求 ID、体哈希；互询回执核权限、原轮，忙闲供参考。
- 本机 MCP [提示](../../docs/MCP.md#提示)先审计、持久化来源再转发；远程拒绝。
- 构建禁测试代码；组件自检；私有框架只读画面，输入走 idb socket。
- `work` 不见文件差异；扩展报告限 `admin`、普通来源；投影不改执行参数、回执、终态。
- `src/paths.ts`、`host-state.ts`、`env.ts` 只用可擦除语法（`tsconfig.strip.json`，Vite、Vitest 直读）。
- [附件](../../docs/ARCHITECTURE.md#附件)字节仅入私有存储，上传逐块核权，下载绑定设备，排队附件保留各上传者，派发复核授权。
- 文件树/搜索限 `files`、`all`；macOS 仅用 `latch-files` 描述符。快照跳过构建缓存。索引无权限，逐页复核，预览绑 Harness/根身份/版本，晚回复核设备与正文窗口。
- 创作绑 Host 目录。查源、暂存限本机 `admin`、`all`，Git 暂存绑提交。市场随插件启停。
- [外观](../../docs/CUSTOMIZATION.md#host)写入需基版与回执，替换前复核权限。
- 插件连接仅随原生入口启用。

配置回执、通用旧根缺失、权限、基线、推送见 ARCHITECTURE、GIT-REVIEW、IOS-NOTIFICATIONS；投影、远程 review、正文窗口与真实关闭见 STREAMING。
