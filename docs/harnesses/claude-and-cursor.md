---
description: Claude Agent 与 Cursor 接入规范：Claude Agent SDK 直连线、claude-agent-acp 后备与同 ID 恢复、短命存储进程、运行中追加、后台子 Agent、自带命令、目标与自己开始的轮次、无轮次额度与原生分叉；Cursor 官方 TypeScript SDK 独立运行器路线与 cursor-agent acp。
sources:
  - packages/harness-acp/src/wires/claude.ts
  - packages/harness-acp/src/wires/claude-tools.ts
  - packages/harness-acp/src/wires/claude-permissions.ts
  - packages/harness-acp/src/wires/claude-history.ts
  - packages/harness-acp/src/wires/claude-commands.ts
  - packages/harness-acp/src/wires/claude-goal.ts
  - packages/harness-acp/src/claude-store.ts
  - packages/harness-acp/src/claude-store-runner.ts
  - packages/harness-acp/src/profiles/claude-agent.ts
  - packages/harness-acp/src/wires/cursor.ts
  - packages/harness-acp/src/cursor-runner.ts
  - packages/harness-acp/src/profiles/cursor.ts
  - packages/harness-acp/src/profiles/cursor-sdk.ts
---
# Claude Agent 与 Cursor 接入规范

本文接续 [HARNESSES.md](../HARNESSES.md)，汇总 Claude Agent（`@anthropic-ai/claude-agent-sdk` 直连与 `claude-agent-acp` 后备）与 Cursor（`@cursor/sdk` 独立运行器与 `cursor-agent acp`）的协议转换、权限边界与会话存储规则。两者均为专有软件，Latch 绝不读取、保存或代传其原生登录凭据。

## Claude 的 Agent SDK 线

`wires/claude.ts` 经官方 `@anthropic-ai/claude-agent-sdk`（精确版本锁定在 workspace catalog，在 `pnpm-workspace.yaml` 忽略其捆绑的二进制可选包）直接驱动本机安装的 `claude`（单会话单流式 `query()` 与单 `claude` 进程），将运行时 ACP 调用映射为 SDK 消息流。

- **版本门槛与后备同 ID 恢复**：直连要求 `claude >= 2.1.322`（`claude --version`）；过旧时回 409 `harness-version-unsupported`，不静默切往自带另一份 Claude Code 的 `claude-agent-acp`。仅本机无 `claude` 但装了 `claude-agent-acp`（`0.99+` 的 `0.x` 版本规则，内置 CLI `>= 2.1.318` 经 `--cli --version` 核对）时才走适配器 `claudeAgentProfile`。直连 `claudeProfile` 与适配器共享相同的模式名、配置项 ID 与 UUID `sessionId`，因此旧适配器定义经启动自动迁移（见 [旧定义改为直连](pi-and-opencode.md#旧定义改为直连)）后按同一 ID 原地恢复会话；版本与登录状态按 `routeCommand` 分路查询。Claude 直连定义禁止附带任何自定义命令行参数（400 `agent-args-reserved`）。
- **子进程环境与原生预设对齐**：SDK 通过线的 `spawnClaudeCodeProcess` 启动 `AgentProcess`（独立进程组、优雅停机、不传不适用的 `--disable-sigusr1`），仅在运行时算好的白名单环境上叠加 `CLAUDE_CODE_*` / `CLAUDE_AGENT_SDK_*` 标记（随即还原 SDK 写进 Host 环境的 `CLAUDE_AGENT_SDK_VERSION`；网关模型表走不含令牌的 `--settings`，网关令牌仅留子进程环境并启用 `CLAUDE_CODE_SUBPROCESS_ENV_SCRUB`）。配置保持 `settingSources: ['user', 'project', 'local']` 与 `claude_code` 系统提示/工具预设（root 下不传 `allowDangerouslySkipPermissions`），由 Claude 自行加载 `CLAUDE.md`、技能、hooks、插件与 `.mcp.json`，不注入适配器私有 hooks。
- **隔离的短命存储进程（`claude-store.ts` → `claude-store-runner.ts`）**：仅当 Host 开启 `cliStore` 且存在 SDK 时启用（测试 Host 关闭）。每次读写均拉起带 `--disable-sigusr1` 的独立短命 Node 进程组（15 秒超时杀整组、输出 ≤ 16 MiB），环境仅传入该会话绑定的 `HOME`/`USER`/`PATH`/`TMPDIR`/`LANG`/`CLAUDE_CONFIG_DIR`/`CLAUDE_CODE_PROJECT_DIR_NAME`（既匹配多账号目录，又避免大转录撑爆 Host 内存）。UUID 校验通过后才调 SDK 会话函数；设置读取仅回布尔、规则摘要、数字与模型名，**绝不读取登录凭据、注册表 `.key` 文件、环境变量值、`apiKeyHelper` 脚本内容或 hooks 命令**。
- **启动前设置解析与起始档**：开会话前调 `resolveSettings` + `filterEscalatingDefaultMode`（同目录缓存 30 秒，5 秒超时降级）：若托管/用户设置禁用了 `bypassPermissions` 或 `auto`，菜单立即隐藏该档并拒收 `set_config_option`；按 `maxEffortLevel` 裁剪思考档位；将各层自动放行规则、hooks 与托管设置作为内存 `permissionNotes` 展示；人亲手新建会话（`SessionStart.byHand`）支持经 `cliStartMode` 采用安全的 `permissions.defaultMode`（仓库级配置不能借此放宽档位，最终仍以 `setPermissionMode` 读回为准）。首轮开始前若检测到托管 `apiKeyHelper`、模型不在托管 `availableModels`、非网关自设 `ANTHROPIC_BASE_URL` 或配置内覆写 `CLAUDE_CONFIG_DIR`，发出 `notice` 警告。
- **轮次、运行中追加与流式去重**：输入构造带 `uuid`（绑定 Latch 用户消息 ID，重发换新 UUID）、`session_id` 与 `origin: { kind: 'human' }` 的 `SDKUserMessage`。声明 `_meta.steering = { supported: true, attachments: true }`：运行中追加向同一 `inbox` 推入 `priority: 'next'` 的 `SDKUserMessage`，在下一工具结果边界送达而不打断当前思考、前台子 Agent 或待决 `canUseTool`；它的 `uuid` 就是这一行的消息 ID，以路径开头的文字另带 `client_composed: true`，否则会被当作命令留到本轮之后。等在前台命令后面的追加标 `steerWaitsFor: 'command'`，由用户点「命令转到后台」（`backgroundTasks`）后随即读到。重开会话时，送达未知的追加按 ID 在它的记录里查：找到为已读，记录覆盖了那段时间却没有的为未送达，都不重发。线路合并各段 `usage` 并仅以匹配最后提示/追加 `uuid` 的结果（或 `command_lifecycle` 撤回/无 UUID 时的 `idle`）结算本轮。按 `msg_…` 有界 LRU 做前缀去重拼接 `text_delta`/`thinking_delta`；当整轮唯一回复恰为 JSON-RPC 内部错误重复的 `API Error: …` 文本且无思考/工具时，剥离 `Internal error: ` 前缀并仅展示失败状态行；完整处理 `api_retry`、`model_refusal_fallback` 与组织改用的模型（同步模型选项）、`notification`（只取 `high`、`immediate`，同一 `key` 一行）、`local_command_output`、`conversation_reset`、`session_writes_lost`、`worker_shutting_down` 及 `server_tool_use`/`mcp_tool_use`。
- **工具行、计划与前后台子 Agent**：`wires/claude-tools.ts` 对齐 `Read`（含行号）、`Edit`/`Write`（执行后替换为 `structuredPatch` 真实 diff）、`NotebookEdit` 与终端代码块；`TodoWrite` 与 `TaskCreate/Update/List` 投影为 `plan`。`Agent` 调用在 `<会话>/subagent/<callId>` 子会话发 `subagent_update`（`parent_tool_use_id` 路由子步骤与 `canUseTool` `agentID` 审批）：返回 `async_launched`/`remote_launched`/`isAsync: true` 时保持后台运行态与 `stopTask` 单停能力，跟进 `task_started`/`task_updated`/`task_progress`/`task_notification`/`background_tasks_changed`，后台子 Agent 再次开工（新的 `run_id`）时重新打开原来那一行并忽略旧一次的迟到报告；启动时带 `perTaskStopAffordance`，停止一轮不连带结束后台的子 Agent 与命令；期间由 `hasActiveSubagent` 阻止空闲回收，父轮结束后后台步骤按 2 秒节流刷盘（审批与终态立即提交）。
- **审批、换档回答（`modeAnswers`）与提问**：`canUseTool`（`wires/claude-permissions.ts`）过滤全部 `allow_always` 建议后仅暴露一次性 `allow-once` 与 `reject`（支持「拒绝并说明」写入 `deny.message`；SDK `AbortSignal` 取消时发 `$/cancel_request` 撤卡）。`ExitPlanMode` 仅保留白名单 `exit-plan-default`（「按计划执行」，在回传前先把预期模式更新为 `default` 免触发漂移；隐藏清空上下文与各放宽选项）与 `reject`（「继续规划」，以 `interrupt` 按取消结束本轮）；`EnterPlanMode` 经 `switch_mode` 的 `allow-once` 进入 `plan`。Claude 自行拦截的 `permission_denied` 填入 `ToolDetail.blocked`（`classifier` 审阅拦下在 `auto` 档另记 `ToolDetail.judged` 与 `task.tool.judged` 审计；`rule`/`mode` 仅展示被规则/模式拦下）。`AskUserQuestion` 与 MCP `onElicitation` 转为表单提问（支持 `question_<n>_custom` 与单选 `annotations` 补充说明，拒绝 URL 模式）。
- **模式/思考切换、取消、无进程删除与原生分叉**：`mode` 走 `setPermissionMode`，`model` 走 `setModel`，`effort` 走 `applyFlagSettings({ effortLevel })`（新模型不支持旧档位时传 `null` 清残留；恢复会话后按 `resumeResetsOptions` 重设读回）。取消调 `interrupt()`，开启 `CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS=1` 并用 `owedIdles` 过滤旧轮残留 `idle`，同步请求 SDK 撤回排队追加（无法确认撤回时停进程保结果未知）。恢复前先在存储进程查 `getSessionInfo`（因 `cleanupPeriodDays` 过期缺失时回 `-32002` 附 `lostReason`）；`session/delete` 直接在存储进程调 `deleteSession`（先查 `<configDir>/sessions/<pid>.json` 避开活跃进程，无需启动 `claude`、不受项目移除或指纹变更阻拦）；原生分叉在存储进程沿 `parentUuid`/`logicalParentUuid` 定位 `upToMessageId` 调 `forkSession` 并校验末尾 `forkedFrom.messageUuid`（`entrypoint: 'sdk-ts'` 不污染终端 `/resume`，失败回退文字种子）。
- **快速模式（`fast`）**：支持它的模型（`supportsFastMode`）有「速度」选项，值为 `on` / `off`，与适配器相同，选项名写明计费：订阅账号是「快速（额外计费）」，其他登录是「快速（更高单价）」。SDK 会话总以 `sdk_opt_in_required` 开始，打开就是同意，因此只有这个原因时也提供；Claude 报告其他原因、没有报告状态或经模型网关时不提供。
  - 打开与关闭走 `applyFlagSettings({ fastMode })`，只作用于这个进程，不写 Claude 的设置，也不改启动参数，所以不计入 `launchHash`。打开后以 `reinitialize()` 读回，它会重发未答的请求，所以只在空闲时能打开；没有读到已打开就撤回并报错。关闭随时可以，以 `getSettings()` 核对。
  - 之后以每个 `init` 与 `result` 的 `fast_mode_state` 为准，人输入的 `/fast` 也一样。`cooldown` 仍是 `on`，显示为「快速（暂停中）」，到时由 Claude 自己恢复。Claude 报告已关闭，或换到不支持的模型时，Latch 撤回自己的设置，再换回来不会自动打开；此后 `/fast` 能否再打开由 Claude 决定。
  - 只能由人在已经打开的会话里打开。共用的选项目录（`catalogue.ts`）总把它记为关闭且暂不可选，所以一个会话打开后不会带到其他会话或草稿；以它开始的新会话一律拒绝（400），团队、定时与派发也不能用它开始会话，角色的「快速」不对应它（`dispatch-profiles.ts`）。
  - 空闲停止后再发消息时，在同一会话里重设人选过的值。Claude 没有采用或不再提供时，这条消息不发出并报错（409），文字留在输入框；再发送用「标准」。
- **登录变化与工具进度**：`auth_status` 报告登录失败或完成时，按原有的登录推送更新一次，其中的文字不转发。`tool_progress` 只作为前台命令仍在运行的依据，`tool_use_summary` 不显示。
- **自有 MCP、无轮次额度、窗口采样与历史接入**：首轮或手动读取（`persistSession: false` 临时会话）上报 `mcpServerStatus()`。有人看额度或打开会话时调实验接口 `get_usage`（带 `skipBehaviors` 免扫 7 天转录；无会话读取另配 `persistSession: false`、`strictMcpConfig`、`disableAllHooks`，读到即显示，进程可能还在写回换新的登录，所以只关输入、至多等它 25 秒，同一配置目录的下一次读取等它退出；API key / Bedrock / Vertex 回 `rate_limits_available: false` 时标 `afterTurn`「只在对话中报告」30 分钟内免重查），轮次中也接收 `rate_limit_event` 的 `five_hour`/`seven_day*` `unifiedWindows`。非网关轮次按顶层 `assistant` 消息 ID 去重实时汇总 `_latch_tokens`、每 15 秒非阻塞采样 `getContextUsage()`（保留最近 32 轮分类窗口历史）并以 `status: compacting` 开始、`compact_boundary` 结束同一条压缩记录。`historyImport` 在两条路线共享同一 `CLAUDE_CONFIG_DIR` 存储哈希防重导：直连调 `listSessions({ includeProgrammatic: false })`，查 PID 注册表防占锁（409 `history-session-busy`），以 `getSessionMessages` 过滤 `<system-reminder>`/`isMeta`/`<synthetic>` 重放最新压缩后历史再原地 `resume`（勾选同时删原会话走同一 `deleteSession`）。
- **自带命令**：清单取自 `initializationResult().commands` 与 `commands_changed`，再以会话 `init` 报告的名字补全；`init` 的 `skills` 名单里的命令标为 [`inline`](commands-and-turns.md#会话命令)：写在消息任意位置时由模型调用，其余命令（如 `/compact`）在其他文字之后只是文字；MCP 提示词按 `mcp__<服务器>__<名称>` 列出，只在终端里可用的（`terminal_slash_commands`）不列。拒发规则按 2.1.358 的清单核对，写在 `profiles/claude-agent.ts`，两条路线共用。`/model` 与 `/effort` 执行后读回生效的设置再更新显示，`/effort auto` 显示为默认。`/clear` 换到新的原生会话，旧会话仍可恢复，并随会话一起删除。
- **在 Latch 之外继续过的会话**：`claude` 进程读不到别处续写的同一会话。启用 `cliStore` 时，线在进程安静半秒后记下转录文件的大小与时间（不读内容），进程每说一句、Latch 每问一次都重新记；下一轮前两者变了，且进程空闲、没有后台工作，就换一个进程重新恢复会话，并留一行说明。
- **目标（`/goal`）**：SDK 只说目标还没有达成；达成、放弃与清除只写在会话转录里。启用 `cliStore` 时，线从本会话自己的转录增量读取 `goal_status` 记录（只看末尾 32 MiB），未启用时不显示目标。有轮次或后台任务在运行时为进行中，否则显示已暂停，此时只提供 `/goal clear`。
- **自己开始的轮次**：定时器到点与后台任务结束后，Claude 会自行开始一轮，按 [Harness 自己开始的轮次](commands-and-turns.md#harness-自己开始的轮次)以 `timer` 或 `background` 上报；不接受就中断，10 秒内停不下来则结束进程。未到点的定时器由进程内只读的 `Stop` 回调得知，它们使空闲进程不被回收；人按下停止后不再为它们保留进程，直到下一轮正常结束。
- **直连相对适配器尚未实现**：

| 项目 | 原因与现状 |
| --- | --- |
| `ExitPlanMode` 的「清空上下文后执行」 | 选中时直连仅按「继续规划」结束本轮，不自动换新上下文续跑；因该项属 `allow_always` 且不在 `planAnswers` 白名单内，两条路线均不向用户展示 |
| 子 Agent 逐字流式分片、模型与工作目录 | 子 Agent 正文按完整消息发往子会话，且直连未上报适配器专有的子 Agent 模型名与 `cwd` 字段 |
| 提示建议与输入框 `agents` 目录 | 适配器的 `session_info_update._meta.promptSuggestions` 与 SDK `initializationResult().agents` 在两条路线均未接入输入框渲染 |
| 结果未知时反查本地转录 | 每轮 `uuid` 已绑定 Latch 用户消息 ID，但运行时暂未向线路暴露按转录核实送达状态的回查接口 |
| 常驻备用进程预热（`prewarm`） | 单个备用进程固定环境与回调约占 250 MB 内存，尚未实测收益故未开启 |
| 适配器其他私有扩展 | 文件改动摘要、空闲自动压缩与 AIR 私有扩展仅存在于适配器内部 |

## Cursor 的 SDK 路线与 ACP 路线

Cursor 预设按定义是否配置非空 `CURSOR_API_KEY`（且 Host 找得到运行器与 `@cursor/sdk`，打包桌面端不含 `node_modules` 时走 ACP；启动前仍统一核对 `cursor-agent` 命令存在）分走两条固定路线；增删密钥会改变 `launchHash`，会话不跨路线切换：

**1. 默认 `cursor-agent acp` 路线（`profiles/cursor.ts`）**

- 使用 CLI 自有登录（`cursor-agent login`，状态经 `cursor-agent status --format json` 只读 `status`/`isAuthenticated`）。
- 四档模式通过进程启动参数切换：`ask`（`--mode ask`）、`plan`（`--mode plan`）、默认 `agent`（无参）与 `agent-force`（`--force`，因 ACP 不独立回报该标志，标为 `source: 'launch'` 启动设置；空闲换档时重启进程恢复并核对）。
- 扩展请求：`cursor/create_plan` 映射为计划审批（「按计划执行 `accepted` / 继续规划 `rejected`」，取消回 `cancelled`）；`cursor/update_todos` 按 ID 合并步骤清单，以通知或请求发来都接受；`cursor/ask_question` 映射为单选/多选提问卡（混有自由文字时以 `skipped` 的 `reason` 带回所选 ID 与补充说明），Cursor 改用权限请求提出的问题同样显示为提问。
- 命令与技能来自同一份清单，按技能说明末尾的归属标为项目或个人。
- 新版本在人没有信任过的文件夹里拒绝启动：以 503 `agent-start-failed` 说明要在终端里运行一次并选择信任。Latch 不传 `--trust`，它会把信任永久记下。
- 模型可以不询问、也不报告就换掉模式，从人选的 `ask` 或 `plan` 换到更宽的模式时只取消这一轮（[命令改变权限档](commands-and-turns.md#命令改变权限档)）。
- 删除 Latch 自建会话时，在进程退出后校验并清理 `<CURSOR_CONFIG_DIR 或 ~/.cursor>/acp-sessions/<单段会话ID>/`（须非链接且 `meta.json` `cwd` 精确匹配会话目录）。不支持接入已有会话或模型网关。

**2. 官方 TypeScript SDK 路线（`profiles/cursor-sdk.ts`、`wires/cursor.ts`、`src/cursor-runner.ts`）**

受限于 `@cursor/sdk`（按 1.3.1 `.d.ts` 核对）的三项上游特性——**仅认 `apiKey` 认证、agent 循环在本地调用进程内运行（推理在 Cursor 云端）、本机工具调用无程序级逐次审批回调**——Latch 采用独立运行器进程隔离与三档工具集/沙箱边界：

- **独立运行器与密钥闭环**：Host 以 `--disable-sigusr1 <cursor-runner.js>` 启动独立进程组（JSONL 通信，开会话时才动态 `import('@cursor/sdk')`，单测经仅测试可用的 `--sdk` 注入假模块）。`CURSOR_API_KEY` 仅限本机 `host.sock` 经 `harness.command.apply` 确认存入 `0600` `settings.json`，登记进全局 `redactKnownSecrets`；运行器启动读入后**立即从自身 `process.env` 删除**再传给 SDK `apiKey`，使其派生的 shell 命令与 MCP 进程均拿不到密钥。
- **运行期私有存储**：`local.store`（`JsonlLocalAgentStore`）与 `CURSOR_DATA_DIR` 均指向会话 0700 `tmpRoot`（空闲回收后可恢复，删会话或 **Host 重启即清理**；原生会话丢失后在网页/桌面/iOS 提供同账号同模型「带文字记录重新开始 `reseed`」），`settingSources` 仅开 `['project']`（读取并把项目 `.cursor` 计入启动指纹，不读用户 `~/.cursor`）。

| SDK 档位 | 传给 `Agent.create` / `Agent.resume` 的限制 | 边界说明 |
| --- | --- | --- |
| `read-only`（默认，只看不改） | `tools: ['read', 'grep', 'glob', 'ls']` | 无 shell、无写入、无 `task` 子 Agent、无 MCP（技能/生成式 UI 走 Markdown 围栏回退） |
| `sandbox`（按规则放行） | `local.sandboxOptions.enabled: true`、`mcpDisabled: true` | 命令进 Cursor 平台沙箱（限写工作区与临时目录、默认禁网，越界直接拒绝不问人；平台不支持沙箱时直接报错不降级；因 MCP 在沙箱外执行故一并禁用） |
| `full`（不再询问） | 默认全量工具、关闭沙箱 | 直接执行不询问 |

- **无「先问你」档**：声明 `approvals: 'none'`（界面提示「不一定先问你」；草稿或分叉带入 `agent` 等其他档位时回 409 `permission-ask-unavailable`，需逐次询问应改用 `cursor-agent acp`）；空闲换档通过同一 agent ID 重新 `Agent.resume` 重传限制，读回值为运行器实际传给 SDK 的档位。
- **事件映射、压缩与遥测说明**：遇 `AgentBusyError` 时带 `local: { force: true }` 恢复清理旧句柄；`Cursor.models.list` 生成含思考变体的模型项（`id?k=v`），只在 Max Mode 下运行的变体在名称里标明；去重映射文字/思考增量、单活跃 shell 80 ms 完整行流式输出（≤ 64 Ki UTF-16 码元）、`edit` `diffString`、展开的 `mcp` 调用及嵌套入子 Agent 的 `task` 调用；`run.steer` 追加、`run.cancel()` 等 `cancelled` 停止；每轮异步调 `agent.getUsage()` 补报 `chargedCents` 花费（防旧查询覆盖新合计）；SDK 暴露 `agent.summarize` 时提供空闲 `/summarize`（清空上下文更换运行器）。SDK 虽对 `@statsig/js-client` 设了 `preventAllNetworkTraffic`，但仍用该 API key 向 `api2.cursor.sh` 发送运行起止与延迟统计且无官方关闭开关。

### Cursor 尚未实现与限制汇总

| 项目 | 原因 |
| --- | --- |
| 连接真实 Cursor 后端的实机验收 | ACP 档位仅按文档接线，登录状态仅对未登录临时目录与源码核对，文件夹信任与模型换模式只读过程序包，SDK 路线仅通过假 SDK 模块（`test/cursor-sdk.test.ts`）验证 |
| 最低版本、`cursor/list_available_models` 与 SDK 的 `mode: 'plan'` | 没有核对过哪些版本支持，因此不设版本门槛，也不使用 |
| SDK 路线的逐次审批与 Auto-review 档 | SDK 无公开程序级审批回调（未文档化的 `override*Executor` 不用于安全门禁，写 `.cursor/hooks.json` 违反不改原配置原则）；`local.autoReview` 在后端缺分类器时静默退回放行 |
| 无 `cursor-agent` 二进制或打包桌面端运行 SDK 路线 | SDK 路线复用 Cursor 预设入口，启动前仍检查 `cursor-agent` 存在；打包后的桌面 Host 不携带 `node_modules`（专有许可 `@cursor/sdk` 未随包分发），自动走 `cursor-agent acp` |
| SDK 路线跨 Host 重启恢复原生会话 | 原生转录存于运行期 `tmpRoot`，随 Host 停止一并清理，重启后通过同账号同模型 `reseed` 按文字记录继续 |
| SDK 路线附加文件夹、历史接入、原生分叉与只读/沙箱档 MCP | 仅传主文件夹、分叉走文字背景种子、不开放历史接入；只读档与沙箱档因 MCP 不受 Cursor 沙箱约束而统一禁用 `mcpServers` |
