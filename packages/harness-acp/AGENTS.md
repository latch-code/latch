# @latch-code/harness-acp

`createAcpAgentPlugin` 注册 Driver。`src/runtime.ts` 管会话、启动指纹与权限，`wires/` 管进程，`protocol.ts` 定义 ACP v1，`profiles/` 管权限预设。预设见 `protocol/src/agent-presets.ts`。

环境 node；依赖 `@latch-code/{protocol,sdk,core}`（core 只用 `./node-kit`、`./file-tracking` 与 `./run-end`）、`zod`；`@cursor/sdk` 只在运行器进程。仅 Host 经 `src/index.ts` 依赖本包。

不变量：

- 子进程环境只来自 `agentEnvironment`：白名单加代理、CA 文件和 profile 的 `inheritEnv`，移除 `NODE_OPTIONS`、`LATCH_*`、`npm_*`、`DYLD_*`、`LD_*`（不区分大小写，`test/acp.test.ts`）；opencode 线另加口令。`inheritEnv` 不点名秘密（`test/login.test.ts`）。
- 账号绑定目录供启动、登录、探测、模型、额度与历史共用，计入指纹；目录失效（缺失、被链接改向）即拒，不回退默认目录。会话进程、存储与推送随执行账号。Qwen ≥0.27.4 用作 HOME。重启只清 agy 旧额度。
- 登录 shell 只读点名变量。`loginPrograms` 启用登录与版本命令，状态输出留在 `read`。
- 启动须匹配会话的 `launchHash`，覆盖命令、参数、环境定义、预设、profile 版本及项目配置、`inheritEnv` 名称和 `programEnv` 路径。
- 只有 profile 声明 `folders` 的预设收到其他文件夹（Codex 经 ACP `additionalDirectories`，须 Agent 声明；Qwen Code 经 `--include-directories`），计入 `launchHash`，没有时指纹不变（`test/acp.test.ts`）。
- 权限行为只写在 `src/profiles/`，改行为须提高 `launchHash` 中的 `version`。Agent 自行放宽权限即停该轮。
- 取消等执行结算，`runId` 只取消本轮，恢复时显示本轮 ID。Codex 中断后仍核对命令。强停只清理父进程仍在时查明的后代，归属或结算不明即结果未知。子 Agent 请求不宽于会话模式，一轮后仍给人答，只单独停止宣告 `cancel` 的。MCP 审批只关联同轮唯一调用。
- 探测只做 initialize（`loginStatus`、`programVersion` 另跑，`loginRequest` 不开会话），同一命令、环境与指纹，20 秒内结束并等进程停止；不发提示词，authMethods 不算未登录证据（`test/probe.test.ts`）。
- 终端登录只跑会话的程序；登录推送只读 `kind`、`label`（`test/auth.test.ts`）。
- 新持久字段可选并入 `src/store.ts`。技能和扩展路径不存不发。Team 核父轮、父关系。
- 绑定时只采用本次请求中匹配 ACP 会话的最新有效命令报告；空列表撤下旧命令。
- 上下文仅存白名单计数。
- DSH 文字委托独占一轮进程，投递前核对模式、guard 版本与本次执行，先审计再投递。
- 提议保留首轮材料和本机 MCP 来源（MCP）。
- 审批 `since` 沿用 RunClock 等待起点（`test/acp.test.ts`）。
- 不支持的请求共用事件时间，不早于已知输出（HARNESSES）。
- 测试只用假 Agent、回放与假 SDK，不提示真实 Agent。
- Cursor SDK 只用运行器环境的密钥登录（`test/cursor-sdk.test.ts`）。
- 追加撤回未确认不重发。附件按协商发内容或路径；追加附件须有 `_meta.steering.attachments` 或 `promptSteer`。Agent 图片存 Host 私有目录，只传引用，字节不进消息、快照或 stderr。
- 文件产物只是运行期间的观察（[文档](../../docs/ARCHITECTURE.md#改动与文件编辑)）。
- 改配置在准备前和发 RPC 前调用 Host `authorize`。超时结果未知，核对时拒写。换档从准备到结算拒绝新输入。
- 不改 CLI 配置、全局 hooks 或 shell；适配随进程加载，私有文件 0600；检查 setter 是否改配置。模式绑定进程/session，核对不用 setter。agy 进出 turbo 换进程，启动参数不算读回。pi 只认私有扩展全路径。逐次查版本，未知拒绝；Claude 只认 `--cli --version`。

`pnpm test --project @latch-code/harness-acp`、`e2e/permissions-ui.e2e.ts`。先读[文档](../../docs/HARNESSES.md)。
