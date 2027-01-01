---
description: Harness 会话协议、权限阶梯与持久化映射：预设权限配置与起始档、五档权限菜单与模型判断审计、ACP v1/v2 映射与目录预取、审批与计划审批、按轮取消、步骤清单、运行中追加、清空上下文、团队带队、子 Agent、提问、存储锁与恢复、CLI 自有存储、接入已有会话、扩展、错误码与测试。
sources:
  - packages/harness-acp/src/runtime.ts
  - packages/harness-acp/src/runtime
  - packages/harness-acp/src/permission.ts
  - packages/harness-acp/src/start-mode.ts
  - packages/harness-acp/src/mapping.ts
  - packages/harness-acp/src/catalogue.ts
  - packages/harness-acp/src/subagents.ts
  - packages/harness-acp/src/questions.ts
  - packages/harness-acp/src/store.ts
  - packages/harness-acp/src/rows.ts
  - packages/core/src/node-kit/session-log.ts
  - packages/harness-acp/src/runtime/write-pump.ts
  - packages/harness-acp/src/history.ts
  - packages/harness-acp/src/antigravity-store.ts
  - packages/harness-acp/src/ui-validator.ts
  - apps/host/src/cli-stores.ts
---
# Harness 会话协议、权限阶梯与持久化映射

本文接续 [HARNESSES.md](../HARNESSES.md)，定义所有外部 Harness 共用的权限配置与读回、ACP v1/v2 事件映射、审批与取消、运行中追加、子 Agent、提问、存储锁与恢复、CLI 自有存储安全访问、历史会话接入与扩展报告。会话命令、Harness 自己开始的轮次、目标与各家私有方法见 [`commands-and-turns.md`](commands-and-turns.md)。Codex、Claude/Cursor、pi/OpenCode 的专有线路细节分别见 [`codex.md`](codex.md)、[`claude-and-cursor.md`](claude-and-cursor.md) 与 [`pi-and-opencode.md`](pi-and-opencode.md)。

## 预设的权限配置

每个预设的 `HarnessProfile` 仅驻 Host（`profile.version` 纳入 `launchHash`，修改权限行为必递增；DSH 前台文字委托另绑独立限制版本），向客户端投影 `HarnessInfo.permission` 与 `TaskDetail.permission`。仅当 `presetId`、命令真实路径及参数均与预设原样一致且未设置会改配置位置的 `configEnv`（如 `OPENCODE_*`/`XDG_*`、`GROK_*`、`COPILOT_*`［禁设 `COPILOT_ALLOW_ALL`］、`GOOSE_*`、`QWEN_*`、`DSH_*`、`CURSOR_*`）时才标为「已验证的预设」。**所有预设一律剥离 `allow_always` 与 `reject_always` 持久化授权选项**；无匹配预设的定义不主动设模式，但 Agent 自行换模式仍按权限漂移中止。`approvals` 如实写明这个 Harness 默认会不会先问：`prompts` 只用于改文件与普通命令默认都会先问的，其余为 `none`，界面写「由 X 决定是否询问」。`versionRule` 在握手时校验 `agentInfo.version`（OpenCode ACP 限 `^[12]\.`，Claude 适配器限 `0.99+` 的 `0.x`，失配回 409 `harness-version-unsupported`）。

| 预设 | 注入方式 / 启动设置 | 默认预期模式 | 模式阶梯（严 → 宽）与读回规则 |
| --- | --- | --- | --- |
| Codex（直连 / `codex-acp`） | 每轮 `turn/start` / `INITIAL_AGENT_MODE=read-only` + `CODEX_PATH` | `read-only` | `read-only → workspace-write → agent → agent-full-access`；线报告 / ACP 读回（[详见 codex.md](codex.md#权限模式与管理策略)） |
| Claude Agent | SDK `setPermissionMode` / ACP 模式 | `default` | `plan → default → acceptEdits → auto → bypassPermissions`；可读回（适配器默认进 `auto`，每轮前设回；[详见 claude-and-cursor.md](claude-and-cursor.md#claude-的-agent-sdk-线)） |
| OpenCode / pi | `OPENCODE_CONFIG_CONTENT` / 私有 `-e` `latch-permission.ts` | `build` / `ask` | OpenCode `plan → build → auto-edit → yolo`；pi `plan → ask → rule → never`；均可读回（[详见 pi-and-opencode.md](pi-and-opencode.md)） |
| Cursor（ACP / SDK） | `--mode`/`--force` / SDK 工具集与沙箱 | `agent` / `read-only` | ACP `ask → plan → agent → agent-force`（`force` 为启动设置）；SDK `read-only → sandbox → full`（不询问；[详见 claude-and-cursor.md](claude-and-cursor.md#cursor-的-sdk-路线与-acp-路线)） |
| DeepSeek Harness | 会话私有 0600 `--patch` 插件、`DSH_PERMISSION_MODE`、`DSH_TELEMETRY_DISABLED=1` | `read-only` | `read-only → workspace-write → danger-full-access`；经公开 `permissionPresets.set/current` 绑定当次进程与 session ID 报告（子 Agent 漂移同停；空闲无子 Agent 时重启换档并真实读回，失败回滚） |
| Qwen Code / goose | — / `GOOSE_MODE=approve` | `default` / `approve` | Qwen `plan → default → auto-edit → auto → yolo`（恢复会话会还原旧模式，每轮前重设）；goose `chat → approve → smart_approve → auto`；均可读回 |
| Antigravity | `turbo` 档追加 `--dangerously-skip-permissions` | `default` | `default → accept-edits → auto → turbo`（原生 `plan` 仅追加提示不保只读，不入阶梯；进出 `turbo` 在空闲时立即换进程、运行中记入 `startChoices` 于下一轮绑定前自动重启进程生效，标为「启动设置 · 未独立读回」；只读检查 `settings.json` 规则条数与各级 `.agents/hooks.json` 展示 `savedRules`；回复末段整段是它自己的报错时按 `terminatedReply` 判失败并给出类别，列表类错误同时结束进程；恢复后按 `resumeResetsOptions` 重设模型与思考） |
| Grok Build | `--permission-mode default` | 无（`readback: 'none'`） | 不报权限档位，报告里的 `default`、`plan`、`ask` 是工作方式而非权限；不发送 `/always-approve` 等放宽命令，只读检测 `$GROK_HOME/sessions/…/permission*.toml` 是否非空 |
| GitHub Copilot | `hiddenConfig` 剥离 `allow_all`，`hiddenModes` 剥离 `autopilot` | `agent` | `plan → agent`，以 ACP 模式读回；另有的 allow-all 开关既不提供也不读回，会打开它的命令拒发 |
| Kimi、Kiro、Kilo、Cline、Auggie、Droid、Devin、CodeBuddy、Hermes、MiMo、Qoder、OMP、Mistral Vibe | Kimi/Auggie/Droid 注入禁自动更新环境变量 | 无（`readback: 'none'`） | 尚未在真实程序上核对（`catalogueRead.when: 'request'`），不主动设模式。Kimi、OMP、Mistral Vibe、Hermes 的模式按源码、CodeBuddy、Devin、Droid、Qoder 的按文档排出阶梯并跟随，其余家报告的模式一律未归类；各家细则见[各家的命令与私有方法](commands-and-turns.md#各家的命令与私有方法) |

## 权限菜单

各预设模式按五档语义图标与排序投影：`plan`（只看不改）→ `ask`（先问你）→ `rule`（按规则放行）→ `model`（由模型判断：Codex `agent`、Qwen `auto`、goose `smart_approve`、Claude `auto`、内置 `model`）→ `never`（不再询问，琥珀色）；菜单行标题显示该模式在 Harness 内的原生名（Latch 自建档位在 `ModeTier.sets` 注明所传参数或规则；`modeGlyphs` 仅补只读问答/计划图标）。模式超 3 项时折叠进「更多」。Agent 上报不在 `knownModes` 阶梯内的未知模式标琥珀色「未归类」置底，双向切换与审计一律按最宽处理。`run` 设备可直接选任意档（放宽写 `task.mode.widened`；内置档位另需对应 `approve:*` scope）。分叉草稿继承来源会话的 `permission.expectedMode`（跨 Harness 找同档或更严一档，绝不自动放宽）。

**模型的判断与审计（`task.tool.judged`）**：Codex 的 `guardian_assessment:` 审阅行、Claude `classifier` 拦下（记入 `ToolDetail.blocked` / `judged`；`rule`/`mode` 拦下不计模型判断）以及处于「由模型判断」档而未问人直接运行的调用（标「没有问你」，`ran-unasked`），均写入只含哈希与枚举的事后审计 `task.tool.judged`（审计写失败立即取消本轮）。

## 权限模式

### 起始档

新会话起始模式优先级为：**草稿显式选择（含设备按 Harness 记忆项） > 人亲手建会话时的 CLI 配置默认档（`Bridge.cliStartMode(cwd)`） > profile 最严询问档（`expectedMode`）**。

- **`cliStartMode` 严格限缩**：目前仅 Claude Agent SDK 直连线在启用 `cliStore` 时只读 `resolveSettings` + `filterEscalatingDefaultMode` 提取 `permissions.defaultMode`（排除仓库配置放宽、root 或托管禁用的 `bypassPermissions`/`auto`；其余预设均因无法无歧义区分人为配置与程序默认而保持未实现，一律取最严询问档）。且**仅限 `POST /tasks` 标记为 `SessionStart.byHand` 的普通新建会话**（插件页面 `via`、待办、团队主/成员、我的 Agent、导入、定时派活、分叉、从这里编辑、创造模式、`autoTeam` 与 `chat` 一律禁用），Host 按真实工作目录重读一致才采用，宽于 `expectedMode` 时在建会话前经 `modeWidened` 写 `task.mode.widened`（`source: 'cli-default'`，写失败不开会话）。
- **逐轮读回与漂移熔断**：换档期间拒收并发新输入；每轮发输入前设到预期模式并读回，读不回时以 409 `permission-unverified` 拦截本轮（未发出任何提示，供重试或带草稿开新会话）；运行中检测到 Agent 自行将模式放宽（或子 Agent 报更宽模式）时立即触发 409 `permission-drift` 取消本轮、拒掉挂起询问并永久拒收该会话后续输入。人自己输入的 Harness 命令换档另行处理，见[命令改变权限档](commands-and-turns.md#命令改变权限档)。

## 映射

| ACP v1 / v2 消息或字段 | Latch 会话投影与约束 |
| --- | --- |
| `agent_message_chunk` / `agent_thought_chunk` | 流式正文 `liveMessageId`（`msg:<id>` 或首片生成 UUID，结算不变）与 `liveReasoning`（结算入 `reasoning`，记录当步 `model` 与 `thinking`）；音频块仅留安全 MIME 占位 `[音频 …]` 不落字节 |
| `tool_call` / `tool_call_update` | `tool:<轮次>:<toolCallId>`（单条文本 ≤ 64 KiB，输出超出时留开头 16 KiB 与结尾 48 KiB，中间一行写明省略多少，运行中每 4 KiB 才重切一次；≤ 32 个 diff、单侧 ≤ 128 KiB，超出时先省去两侧相同的首尾、行号不变；`oldText: null` 标新文件 `'none'`）。收到 `tool_call` 或新建行的 `tool_call_update` 时先将此前流式正文结算成行；仅更新已有行或归并入子 Agent 行的输出按 125 ms 节流推送而不打断正文；紧邻上一轮未完调用的迟到更新写回原行。结果里的图片存为该行的附件（每次调用 ≤ 4 张），存不下的写「[图片]」；`cancelled` 状态的调用按取消结束；已报告结束的调用再收到进行中的更新时只补缺失的输出；Copilot、Cline、Kimi、Droid、Auggie 由预设从原始结果读出失败与文字 |
| `session/request_permission` | 提示性审批（`advisory: true`、`risk: 'R2'`），剥离持久化选项 |
| `plan` / `configOptions`（及旧 `models`/`modes`） | `TaskDetail.plan`；`TaskDetail.config`（下拉项与通过 `isSafeBooleanOption` 剔除一切含权限/免询问/沙箱/持久化字样后的安全布尔项；兼容新旧选择器按实际来源调 `set_config_option`［v1 字符串 / v2 `id \| boolean`］、`set_model` 或 `set_mode`，模型上限 500、模式 100） |
| `quota/status*` / `usage_update` / `_latch_context_step` / `PromptResponse.usage` | ACP 原生额度池 `acpQuota`；上下文窗口报告 `TaskDetail.usageReport`、逐轮 `turn.contextWindow` 与自有直连线最近 96 步 `TaskDetail.windowSteps`（网关未报窗口时取服务声明长度）；轮次用量按 `usageScope` 折算 |
| `session_info_update` / `session/set_title` | 会话标题（在 Latch 里起的名字优先，见[名称同步](commands-and-turns.md#会话命令)）；插件 Harness 声明 `queue.meta` 时更新内存态 `live.harnessQueue` |

带 `id` 的 JSON-RPC 回包若既无 `result` 也无 `error`，当即按内部错误失败并计入非协议噪声行；单行 stdout 超 64 MiB（`overflow`，计入崩溃退避）或 stdin 写队列积压满 64 MiB（`stalled`，当即清空写队列且不计崩溃暂停）时立即终止进程。进程关闭 stdout 却不退出时，250 ms 后结束它，按它自己退出处理。写出的每行保证没有落单的代理项（换成 U+FFFD）；一行 JSON-RPC 批量消息逐条处理。时钟统一取 `HarnessHostOptions.clock()`。

**ACP v2（`wires/acp-v2.ts`）** 在线路内译成 v1 的形状：整段重发的消息按已显示的文字只补差额，`state_update` 结束一轮并带出错误码，工具里的 Git 补丁与终端输出转为 diff 与正文，分叉、标题、附加文件夹与删除按声明的能力启用。自行开始的前台工作按[自己开始的轮次](commands-and-turns.md#harness-自己开始的轮次)处理。

### 开始前的选项

- **目录缓存与网关 `serviceOptions`**：每次新会话 `session/new` 回答按 `definitionHash` 与 CLI 用户配置元数据摘要 `configHash`（`CliStoreAccess.configDigest`，对 Claude Agent、Codex、pi、OpenCode、Qwen Code、Grok Build、goose、DeepSeek Harness、Antigravity、Kimi Code、OMP、Kilo、MiMo Code、Hermes 的用户配置文件只做 `lstat`/`stat` 元数据哈希，不读取文件内容或凭据、排除运行期自改文件）存入 `acp-store/`（`HarnessInfo.catalogue`，≤ 64 KiB，模式默认值强制覆写为预设预期模式）；外部改配置后 `catalogue`、`catalogueRead` 与 `ownCommands` 即自动失效而不改变 `definitionHash` / `launchHash`，执行中修改会话设置沿用当前进程，不中断本轮；若单次 `session/new` 或恢复偶发漏报 `model` 选项，保留同定义已缓存的模型目录、回收缺失模型的空闲进程（未发过提示词且原 `sessionId` 未落盘回 `-32002` 时自动改走 `session/new`），向会话投影缓存模型列表并在仍无目录时于会话模型面板开放读取。空闲可恢复原生进程在下次使用前有序回收重启，未绑定（或旧配置空闲进程上）的原生会话自动投影新模型列表并将已消失的原选模型标为 `unavailable`（未重选直发在发提示前拒 409 `model-unavailable`）。网关会话另走实时计算的 `HarnessInfo.serviceOptions`（Codex Responses 按服务声明生成 `~default` + 思考档位 `declared`；Claude 转换或声明档位时给 `Default` + 声明档位；其余按定义×服务×模型×声明哈希缓存最多 32 对 `session` 记录）。支持 `PUT /link/api/agents/:id/models`（`run`，≤ 32 个自填模型 ID，写 `agent.models.changed` 审计）。
- **无提示词空目录预取（`POST /link/api/agents/:id/catalogue`）**：草稿展示、切换 Harness、窗口重新聚焦或点开草稿模型面板时核对目录摘要，缺目录或因 `configHash` 变更失效时自动补读；需 `run`（写 `agent.catalogue.requested`/`read` 审计，`-32000` 标 `loginRequired: true`；未确认或移位命令在自动预取回 `ran: false`、显式请求回 409）。Codex（无 thread 调 `model/list` + `config/read` + `collaborationMode/list`）与 Grok（读 `initialize._meta.modelState` 与 `availableCommands`）不开会话；其余在临时空目录发空 `mcpServers` 的 `session/new`（等 250 ms 收齐 `available_commands_update` 一并存入 `ownCommands` 供草稿 `/` 菜单使用，再删除或关闭空会话，默认限时 20 秒、可按 `catalogueRead.timeoutMs` 放宽至 60 秒以兼容 Antigravity 自装本地 MCP 启动；Copilot 等 `when: 'request'` 等点开菜单才读，注意空会话仍可能触发用户全局 CLI hooks 或自装 MCP）。
  - 网页与桌面打开多账号模型面板时，至多为两个缺目录的其他 Codex 账号预读模型。仅限面板中已保存、可运行、允许自动读取且仅读模型的账号，跳过失败记录。主动切到其余账号时优先读该账号。已有会话在目标账号首次读取期间禁用占位行。这些读取沿用原权限检查和审计。同一页面按 Host 和账号复用请求直到快照更新。设备、权限或 Host 身份变化会清除读取记录，迟到结果不影响新身份。
- **启动应用、会话内修改与截断续写**：首轮提示前及后续需要重启进程的轮次绑定前依次应用 `TaskDetail.startChoices` 中的模型、启动思考、附加项与模式（未生效项保留在 `TaskDetail.startChoices`；Agent 拒绝或不再提供所选项时本轮直接报错不发提示）。会话内 `setConfig` 限时 30 秒（超时或断连记结果未知，绝不自动重发；调前与发 RPC 前双重调 `authorize`；运行中切换需重启进程的权限档位、启动思考或不支持运行中热改的配置不中断本轮，记入 `TaskDetail.startChoices` 并在下一轮绑定前自动重启生效）；`Bridge.readConfig` 优先核对 Host 已持久化的延迟 `startChoices`，其余在空闲时通过停旧进程、起新进程恢复会话只读核实真实生效值（期间锁死会话回 409 `config-check-running`）。所有 ACP 会话声明 `models.textRecovery`（`~reseed` 原地文字重开）；命中 `max_tokens`/`max_turn_requests` 标 `errorCode: 'model-incomplete'` 提供手动续写，开启 `~auto_continue` 后遇 `max_tokens` 且无取消/审批/漂移时每轮最多自动续写 3 次。
- **下一轮换新进程**：空闲进程接下一轮前，与它启动时相比，CLI 配置摘要、本机网络地址（不含环回与链路本地；IPv6 只看 /64 前缀，临时地址轮换不算）或程序文件任一变了，且会话能恢复、没有后台工作，就先正常停止再起新进程恢复会话。只在这时比较，不轮询。
- **重放历史的时限（ACP）**：`session/load` 的 60 秒只算静默，该会话的每条 `session/update` 都重新计时，总共不超过 10 分钟；停止随时立即生效。

## 审批

剥离 `allow_always`、`reject_always`、预设隐藏项与未知类型后只展示一次性允许与拒绝（若过滤后无一次性允许选项则当场自动拒绝、写系统行并上报 `approval-auto-rejected`；提交隐藏项回 400 `approval-option-hidden`）。允许需 `run`、拒绝需 `view`，多设备竞争仅首个生效；人的选择在 `ToolDetail.decision` 记 `allowed`/`rejected` 与 `via`，超时/取消/重启/漂移关闭记 `cancelled` 无 `via`（同一调用曾获允许后不被后续取消覆盖）；调用自己先结束时，它未答的审批当场撤回，不记决定；Claude 直连与内置支持带 `run` 权限的拒绝说明；文件 diff 按设备数据范围脱敏投影（[文件差异的设备投影](../streaming/reading-and-rendering.md#文件差异的设备投影)）。

### 计划审批

`readPlan` 识别 Claude `ExitPlanMode` 与 Cursor `cursor/create_plan`，Harness 用自己的请求询问计划时由 `ExtensionAsk.plan` 给出正文（不影响握手声明的 ACP `plan` 能力），都以纯文本 Markdown（禁渲染链接/图片/HTML）展示「按计划执行 / 继续规划」卡片：「按计划执行」严格限取 `planAnswers` 白名单且切换后的模式不得宽于默认模式（Claude 仅留回到 `default` 的 `exit-plan-default`，拒绝则中断本轮按取消结束；Cursor 为 `accepted`/`rejected`；Codex 协作模式与 Qwen/OpenCode/pi 计划模式无 ACP 计划审批卡）。

## 取消

任意 `view` 设备可发起取消（携带 `runId` 时仅在同步核对仍为当前轮次时执行，否则Host回 `ended`）：① 发 `session/cancel` 并将全部未决审批答复为 `cancelled`；② 持续消费更新直至 `session/prompt` 真实返回，状态统一记 `cancelled`；③ 满 30 秒仍未结算则强杀进程组，会话转 `interrupted`、在途工具标结果未知并在 `TaskSummary.runEnd`（`forced-stop`）列出；要求停止满 2 秒后，带 `force` 的取消立即走这一步，更早或本轮没人要求过停止时只是普通取消（[运行的真实状态](../streaming/turns-and-approvals.md#运行的真实状态)）。

## 步骤清单

汇总内置 `update_plan`、ACP 整份 `plan`、按 ID 增删的 `plan_update`/`plan_removed`（单轮按首次出现顺序拼接最多 16 个计划；Markdown 计划仅提取任务复选框行或列表行，纯说明文字不覆盖既有清单）、Antigravity `update_steps`、Codex 计划与 Cursor 待办，保存在所属回合且不按固定条数截断。

## 运行中追加

ACP Agent 声明 `_meta.steering = { supported: true }` 时，运行中经 `_session/steering` 携带 `idleBehavior: "promptRequired"` 投递：`injected` 先将此前流式正文结算成行再记本轮追加用户消息；`promptRequired` 退回 Host 排队；`failed` 报错；30 秒超时或队列未知回包保结果未知不重发。Codex/pi/Claude/OpenCode 直连同时支持追加附件（`_meta.steering.attachments: true`）并按原生证据维护 `steerDelivery`（`pending | consumed | not-delivered | unknown`）；Antigravity 走并发 `session/prompt`（`promptSteer`，待答审批/提问期间暂停，接管各段 `usage` 累加）。发出较窄设备范围的追加前先暂停并撤回本轮模拟器等设备工具授权。以 Harness 命令开头的文字不追加，由 Host 排队后单独成轮；线路在 `steerCommands` 列出的命令除外。

**各家私有方法（`wires/dialect.ts`）**：某个 Harness 用自己的方法做追加、分叉、改名或自己开始的轮次时，由 `HarnessProfile.dialect` 接到同一套 `AgentWire` 接口，能力以它对 `initialize` 的回答为准（[逐家对照](commands-and-turns.md#各家的命令与私有方法)）。Agent 声明了 ACP 标准的 `session/fork`（只能从会话末尾分叉，别处仍带文字记录）或 `session/set_title` 时直接使用，不需要方言。

## 清空上下文

`freshContext: true` 在同一进程上关闭旧 Agent 会话并调 `session/new`（pi 为 `new_session`）开启全新上下文，重设已选模型、思考与权限模式并重发首轮 `agentBrief`（抹去旧窗口占用与计划展示）；在首条新用户消息成功落盘前持久化 `contextCleared: true` 标记，确保本轮若被拒或崩溃，下条消息仍强制落入新上下文且幂等重试不重复开会话。

Harness 自己的清空命令按结果跟随：线路报告 `_latch/session_moved`（`next`、`cleared`）时，会话改跟新的原生会话，旧会话记入 `earlierSessionIds`，并在发出命令的那条消息上标 `freshContext`；没有报告的由 `CommandPolicy.clears` 列出，该轮正常结束后标 `contextCleared`，下一条消息开新的原生会话。

## 团队的带队会话

ACP 与内置驱动均声明 `teamLeadWait`（[团队与交接](../architecture/agents-and-teams.md#团队与交接)）：带队会话首条消息可仅落盘并保持空闲等待，待成员结果交回首次真正起轮时才把首条总任务与附件冠于提示开头（清空上下文轮次除外）；我的 Agent 由派活建立的主对话同样如此，冠上的说明当时向 Host 询问（`PromptOptions.waitingTask`），不落盘；名单起草与成员首轮分工说明仅通过执行侧 `turnGuide` 注入模型，不写入公开用户消息（原生斜杠命令轮次不附）。

## 子 Agent

握手声明 `clientCapabilities.subagents: {}`：收到 `subagent_update` 或经 `readSubagentCall` 识别父轮委派/追问/终止调用（`Agent`/`Task`/`subagent`/`delegate`/`invoke_subagent`/`send_message`/`manage_subagents`，以及各长尾预设自己的调用名）时原位建立或归并入 `Message.subagent` 行（非独立 Latch 会话，最多嵌套展示 4 层，单段输出保留约 64 KiB；处理 `session_message*` 区分父会话委托/追问、自身回复与第三方「来自…的消息」，进程记忆最近 200 条消息归属；工具内容中的 `session` 引用仅渲染提示行）。

- **父会话权限上限与单独停止**：父会话处「只看不改」时子 Agent 仅只读类（`read/search/think/fetch`）请求可交给人，其余或换往更宽模式的选项直接自动拒绝并记 `task.approval-auto-rejected`（`subagent-wider`）；子 Agent 上报自身模式宽于父会话预期模式时按整会话权限漂移中止。宣告 `capabilities.cancel` 的活跃子 Agent 暴露 `Subagent.stoppable`，`view` 设备调 `POST /tasks/:id/stop-subagent { subagentId }`（写 `task.subagent.stopped` 审计）对子会话发 `session/cancel`、取消其挂起询问并置 `stopping` 直至报 `idle`/`unknown`。父轮自然结束时若有待答子 Agent 审批则保持会话「需要你」且不回收进程；直连线明确报告后台仍在运行的子 Agent（Codex 成员、Claude 后台任务、OpenCode 直连子会话）在父轮正常结束、被停止或失败后都继续保留运行态，直至终态、强停或进程退出（OpenCode ACP 2.x 的 `_meta["opencode/child-session"]` 投影见 [`pi-and-opencode.md`](pi-and-opencode.md#opencode-的服务接口)）。
- **归属与结束**：调用的名字与参数还没报全时，`readSubagentCall` 答 `undecided`，先不建行。`readProjectedChild` 把父会话上的一条更新或审批归到它所属的子 Agent；只凭调用 ID 认出的（`ProjectedChild.callId`），在该子 Agent 已知之前仍归主会话。`readChildEnd` 读出后台子 Agent 后来的结束与答复。再次委派给同一个子 Agent 时另建一行并注明接续。父轮结束或被停止时既没有报告结束、线路也不报告仍在运行的标为 `unknown`，之后的报告照常更正。
- **Antigravity 子 Agent 与转录增量读取**：`1.5.20+` 在单次 `session/prompt` 内等全部后台子 Agent 与一次性后台任务（`run_command`、`run_workflow`、一次性 `schedule`）完成后才回 `end_turn`（父分段静默后切 `RunLive.awaitingSubagents` 防闪烁，收 `end_turn` 做末次短轮询同步后落回 `idle`；运行中的长驻周期 `schedule` cron 与守护 `run_command` 在 `manage_task` `kill` 或清空上下文前阻止空闲回收杀停进程）；`< 1.5.20` 在首个 `end_turn` 后保持轮次 `running` 等待后台唤醒续写；全版本在 `idle` 后若进程推来延迟唤醒新输出自动重入 `running`。当启用 `cliStores` 且非网关路由时，以 `O_RDONLY | O_NOFOLLOW | O_NONBLOCK`（逐段核对本人目录属主、拒符号链接、过滤 `thinking`/`update_steps` 并经 `redactKnownSecrets` 脱敏）按尾窗（512 KiB / 4 MiB）解析父会话 `transcript.jsonl` 精确绑定当轮子会话 UUID，并以 16 MiB / 2 万行上限与按子树 `stat` 修订缓存递归轮询活跃多层子会话（如 `/boost` 与 `/teamwork`）：任一嵌套子 Agent 或其非守护后台任务仍在运行、收到新 `send_message` 追问或处空思考 `DONE` / 可重试 `ERROR_MESSAGE` 期间，上层协调子 Agent 保持 `running` 而不提前标完成（`PLANNER_RESPONSE` `CANCELED` 与 `manage_subagents` `kill*` 记 `cancelled`），深层子会话发来的 `session/request_permission` 与父轮发往深层子会话的 `send_message` 统一归并回顶层 `Subagent` 行（`observability: 'streamed'`；关闭 `cliStores` 时退回 `envelope`）。子 Agent 的命令需要批准时，调用 ID 以子会话 UUID 开头：转录已绑定该子会话或它上层的，审批注明是谁在问，命令只显示在它的行里；否则归主会话。停止后转录里没有结果的步骤标为结果未知。父转录里 `sender=system` 的启动失败通知把该子 Agent 记为失败并附原因。

## Agent 自己的请求

除 Codex 直连当场拒绝的私有请求外，`extensions` 仅处理 Cursor ACP 的无会话 ID 扩展请求 `cursor/create_plan` 与 `cursor/update_todos`（单进程单会话归属，见 [`claude-and-cursor.md`](claude-and-cursor.md#cursor-的-sdk-路线与-acp-路线)）；其他 Harness 发来同名请求一律按不支持的请求拒绝。

## Agent 的提问

`src/questions.ts` 将外部提问统一接入 `askUser` / `questionSettled` 卡片（`POST /tasks/:id/questions/:qid/answer`，`run`，落盘后回执；提问协议均不支持附带文件）：

- **ACP `elicitation/create`**：仅支持表单模式（URL 模式、> 10 字段或超长说明/题目/选项直接回 `-32602` 且 URL 内容不入会话）；支持单选/多选/布尔/字符串/上下界数值与 `required` 选填；相邻非必填 `<key>_custom` 或 `<key>_other` 自动合并为该选项题的「其他…」输入框；`default` 作为卡片打开时已填的答案，长度、个数、上下界与 `email`/`uri`/`date`/`date-time` 格式随题下发，各端与 Host 用同一个 `questionProblem` 检查（不合格回 400 `question-invalid`），`pattern` 不执行；没有任何答案能满足的表单整份拒绝；**检测到密码、敏感或只写标记（含 Codex `isSecret`）时在入库前整组跳过/回空答案，绝不收集或落盘秘密**。
- **各 CLI 适配**：Claude `AskUserQuestion` 与 MCP `onElicitation`（支持单选附加 `annotations` 说明）；Codex `item/tool/requestUserInput`（支持 `isBlocking: false` 非阻塞提问不改运行态与计时，`isOther: false` 禁填自由文字）；Cursor `cursor/ask_question`；pi 扩展 `select`/`input`/`editor`/`confirm`（带 `timeout` 的到时自动按未作答结束）。
- **其他途径的提问**：`HarnessProfile.readQuestion` 从权限请求里读出提问，只用于除了提问什么也不做的调用（带执行类 `kind`、文件、差异、终端或 `questions` 以外的参数时一律按审批处理）；`extensions.requests` 的 `question` 读 Harness 自己的提问请求。两者都按该 Harness 的格式回答，没有作答时回它所理解的「没有回答」。

Codex 直连的 `agentMessage.questions` 来自异步消息。它与上述表单共用答题界面，通过普通发送或运行中追加交付答案，详见 [Codex 异步提问](codex.md#异步提问)。

## 不支持的请求

除 `session/request_permission` 与上述提问外的一切反向请求（含未声明的 `fs/*`、`terminal/*` 及畸形询问）立即回 `-32601` 或 `-32602` 防死锁，每轮每种方法记一次脱敏系统消息（最多 8 种，带附件轮次不写正文）并更新 `TaskSummary.live.unrecognized`（时间不早于已知输出，触发「需要你」提醒）。不认识的通知只在 Host 日志记名称，每个 Harness 版本每种一次（最多 50 种），不记内容。

## 持久化与恢复

- **单会话存储与跨重启锁（`acp-store/`）**：位于 `<数据目录>/harnesses/<agent-id>/acp-store/`（`index.json` + `sessions/<id>.jsonl`，文件格式见 [持久化](../architecture/persistence-and-api.md#启动次序单会话增量落盘与崩溃恢复)，由 `src/store.ts` 逐行 zod 校验；旧单文件 `acp.json` 首次启动校验迁移后删除；用户消息与 `requestId` 回执在发 `session/prompt` 前于同一次提交落盘）。互斥锁 `acp.lock`（0600）记录 PID、打开令牌、开机标识（Linux `boot_id` / macOS `kern.bootsessionuuid`，不受改系统时钟影响）与 Linux PID 命名空间：存活进程持锁回 409 `store-in-use`；仅在「原进程已退出」「开机标识不同」或「同 PID 非本进程令牌且开机标识与 PID 命名空间均相同」三种确证条件下自动接管（跨容器同 PID 1 等无法确认命名空间时拒接管并在 409 指明待手动核删的锁路径；损坏锁回 409 `store-lock-invalid`）。
- **批写入、流式草稿与变更识别**：每个会话与索引各有一条写入通道（`src/runtime/write-pump.ts`），最多四条同时写，有人等待的先写，改写旧文件与清理排在最后。常规状态按 150 ms 合并写盘；只有工具/子 Agent 输出或流式回复变化时，间隔取 2 秒与「该会话上一次这类提交的字节数 ÷ 1 MB/s」中较大者，最长 30 秒。尚未成行的流式回复存入 `acp.liveDraft`（成行同次删草稿；Host 强退重启后沿用同一消息 ID 恢复为 `failed` 尾行，未结工具标结果未知；已 `idle` 会话残留的后台子 Agent 行静默结算为 `unknown` 不改会话状态）。消息行写盘即冻结，修改经 `rows.ts` `editableRow`/`editableChildRow` 写时复制，存储按对象引用找出变更的行与子 Agent 步骤，只序列化这些；`config`、`commands`、`plan`、`seed` 等大字段与每条提示、追加回执各为一条记录，内容变化才写。写入失败的重试与恢复见[存储提交失败](../architecture/persistence-and-api.md#启动次序单会话增量落盘与崩溃恢复)；没有写入的输入在会话中留下一行「这条消息没有发出」，随它携带的交接记录退回给下一条输入；换模型或换账号没有写入时退回原来的模型与账号。
- **会话按需载入**：没有轮次、进程与未写入变更，且 5 分钟内没人用到的会话，在已载入的合计超过 192 MB 时从最久未用的起放回磁盘（`src/runtime/loaded-rows.ts`）。需要消息行的异步入口先经 `rows.using` 载入；未载入时直接读 `task.messages` 会同步读文件，只作兜底。放回后再载入的行沿用原来的名字（`rowName`），客户端不会因此重收历史。
- **恢复、原生会话清理与附件**：进程退出后续聊先核 `launchHash`，依次试 `session/resume`、`session/load`（丢弃重放历史）并重读权限模式（均不支持回 409 `harness-session-lost`，缺指纹回 409 `l3-confirmation-missing`）。进程还在却答已找不到它打开过的会话、且本轮尚无输出时，在同一进程重新打开一次并重发这条提示，仍找不到才算丢失。打不开时查一次它的 `session/list`：会话在别的文件夹里就说明在哪里，不去打开。删除会话从新到旧清理 `earlierSessionIds`（Agent 声明 `session/delete`、Grok `_x.ai/session/delete`、Qwen `deleteSession`、Antigravity 1.5.19+ `agy conversations clean --yes <标准UUID>`、Cursor ACP 目录、Claude 存储进程、Codex 空目录临时进程、Kilo/MiMo 的 `session delete` 及下节 goose/DSH 存储；Agent 回答已找不到该会话时算作已删除；项目已移出列表时不为需进工作目录的 CLI 起删除进程）。仅 `HistoryImportRule.deletes`（Claude 与 Antigravity）支持删除对话框单次勾选 `DELETE /tasks/:id?original=1`（先写 `history.original.deleted` 审计）连删接入原会话。Host 队列仅在 `end_turn`（`runOutcome=completed`）后自动派发。附件按当次进程握手 `promptCapabilities`（图片 base64 / ≤ 256 KiB 文本 `embeddedContext`）或落入会话私有附件目录以末尾路径块交付（带附件会话不记 stderr 与 RPC 回显）。

## CLI 自己的存储

仅在启动脚本传入 `cliStores: { home }` 时由 `apps/host/src/cli-stores.ts` 按预设精确执行（测试 Host 关闭）：

- **goose 未决工具恢复拦截、MCP 扩展清理与 token 账本**：因 goose 无 `session/resume` 且 `session/load` 遇末轮存在无结果的确认请求/答复时会自动继续执行模型轮次，Host 每次 `session/load` 前以只读（无 `-wal` 时加 `immutable` 防建文件、拒链接、≤ 64 MiB / 2 万行）查 `sessions.db`，命中未决工具即以 409 `harness-resume-pending-tool` 拦截（引导清空上下文开新会话或在 goose 内收尾；缺 `cliStores` 回 `harness-resume-unchecked`）。正常停进程前对注入过的桥逐个发 `_goose/unstable/session/extensions/remove`（限 3 秒）防止污染用户原生会话扩展表；轮后 1 秒只读汇总该会话本轮时间窗的 `usage_ledger` 记入轮次流水；删除会话前先从 `sessions.db` 找出至多 1,000 个 `parent_session_id` 后代逐一删除。
- **DeepSeek Harness 会话目录删除与 Qwen 自更新指纹**：DSH 停进程后在核实官方配置与本人真目录前提下清理 `~/.dsh/sessions/<projectKey>/<ID>/`、`session_projcache` 及同目录子会话（含预取目录产生的空会话）。Qwen Code 只读 `<QWEN_HOME>/updates/npm/<hash>/active.json` 与对应 `package.json` 将自更新后的实际运行版本纳入 `definitionHash`（`selfUpdates`）。

## 接入已有会话

开放给声明 `historyImport` 的预设：Codex、OpenCode 2.x、Claude Agent、pi（需 `cliStore`）（以上四家专有细则见各自厂商子文档），以及 Grok Build `1.0.89+`（读 `initialize._meta.agentVersion`，`session/list` + `updates.jsonl` 重放，无跨进程锁标 `useUnknown`）与 Antigravity `1.5.20+`（`session/list` 隐藏非 CLI 会话，无跨进程锁标 `useUnknown`，支持勾选连删原会话）。全流程需 `run` + 数据范围 `all`（免本机确认，步前必写 `history.list | preview | import` 审计），**接入后的会话及分叉一律标记为私有（`imported`）**：

1. **列出（`POST /history/list { projectId, harnessId }`）**：在 `0700` 空目录起进程发无 `cwd` 的 `session/list`（≤ 500 条 / 20 秒，未同时声明 `list` 与 `loadSession` 回 409 `history-not-supported`），按 `realpath` 过滤出项目主文件夹及其子目录最近 50 条（排除 Latch 自建会话，标注已接入 `importedTaskId` 与其他文件夹计数 `otherFolders`，标题经 `redactSecrets` 截 200 字，每设备缓存 8 份句柄 10 分钟）。
2. **预览（`POST /history/previews { handle }`）**：在原会话真实目录核对指纹后以空 `mcpServers` 跑 `session/load`（60 秒上限，他处占锁回 409 `history-session-busy`；内存暂存 5,000 条 / 8 MiB，向客户端返回最后 40 条脱敏消息与无输出工具标题）。
3. **幂等接入或按文字重建（`POST /history/imports` / `GET …/:requestId`）**：先写 `history-imports.json` 回执与私有元数据，按 `(historyStore, 外部会话ID)` 串行防重导（重复回 409 `history-already-imported`；已删副本重试回 410 `task-deleted`）。同源**原样接入**保存最近 500 条 / 4 MiB 历史并在首轮前重设回 Latch 预期模式；跨 Harness 或遇 `harness-session-lost` 时走**按文字重建**（`seededStart`，截取最近一次清空上下文以来 ≤ 20 万字符脱敏对话种子，待用户发首条消息时作为折叠 `importContext` 一并送出，仅支持重建至外部 ACP Harness）。

## 扩展

「设置 › 扩展」（`admin`）区分「Harness 自带」与「Latch 提供」：

- `GET /extensions` 仅从 `harness-extensions.json`（0600，≤ 64 份 / 2 MiB）读取升级后已登记的**公开普通会话**最新报告（排除我的 Agent、导入、定时会话，发送前同步复核 Driver 代次、项目与真实目录 `dev`/`inode`，绝不后台起 CLI）：Codex 直连报命令/技能/MCP/钩子，pi 报命令/技能与归组扩展名，Antigravity 报命令/`agy mcp list`（远程仅留 origin）/`agy plugin list --json`，其余报已收命令；安装/卸载命令取自 `HARNESS_EXTENSIONS` 仅填入内置终端由人补参执行。
- 「Latch 提供」明确区分纯数据注入（`latch-skills`、`latch-browser`、会话 `mcpServers`、提示词模板、数据插件与隔离页面）与折叠在「这台 Mac 上的开发者」下标注为**可信的本地代码（非隔离）**的代码插件。

## 错误

| 状态与错误码 | 触发条件 |
| --- | --- |
| 409 `command-refused` | Harness 自己的命令不由 Latch 发送（见[会话命令](commands-and-turns.md#会话命令)），附 `command`、`why` 与可选的 `instead` |
| 400 `mode-unsupported` / `agent-env-reserved` / `agent-args-reserved` / `approval-option-hidden` / `workspace-unavailable` | 非 Agent 模式；定义占用受管环境变量或线路保留参数；提交已隐藏的持久化批准项；工作目录不在已登记项目内 |
| 404 `harness-no-login` | 该 Harness 无可执行登录命令 |
| 409 `l3-confirmation-missing` / `agent-definition-changed` / `project-config-changed` / `workspace-changed` | 缺启动指纹；命令/定义已变更；新建启动前项目配置与预览不一致（已有会话运行期不因项目配置改动阻断）；会话文件夹路径已变更 |
| 409 `permission-unverified` / `permission-drift` | 发输入前无法读回确认预期模式（本轮未发）；运行中检测到模式被自行放宽（中止并锁死会话） |
| 409 `harness-version-unsupported` / `agent-auth-required` / `harness-session-lost` | 版本低于门槛或不符 `versionRule`；要求先登录；Agent 无法恢复原生会话 |
| 501 `not-supported` / 502 `terminal-open-failed` | Agent 不支持修改该配置项；打开终端失败 |
| 503 `agent-not-found` / `agent-start-failed` / `agent-paused` / `agent-busy` / `agent-exited` | 二进制缺失、启动失败、1 分钟内连崩 3 次暂停重启 1 分钟（单一会话出错只暂停该会话，涉及多个会话才暂停整个 Harness）、达显式进程上限、进程已退出 |
| 504 `agent-handshake-timeout` / `agent-timeout` | 握手（30s，pi 60s）、建会话（60s）或启动设置（30s，单次绑定总预算 ≤ 120s）超时停进程组；其他请求满 120s 超时 |

## 尚未实现

- **边界与平台**：OS 级进程/网络沙箱（故外部 Harness 固定 L3）、启动前屏蔽项目内插件配置、一键托管下载安装 CLI、非 macOS Host 弹出系统登录终端。
- **跨 Harness 协议**：没有私有方法的 ACP 会话从中途原生分叉（协议只能从末尾分叉）、ACP v2 的历史接入、子 Agent 步骤里的图片、`session/options`（缺命令与按模型切换能力，故仍用空目录空会话预取）、原地回退上下文、在 Latch 内编辑计划文本、对 Claude/Cursor 声明 ACP `plan` 能力、提问回答附带文件、代答子 Agent 权限给父 Agent、未宣告 `cancel` 的子 Agent 单停。
- **各 CLI 缺口**：Grok 权限档位合成与 `grok inspect` 扩展页、goose 锁死 `delegate` 子 Agent 网关服务、Copilot `allow_all` 的读回与订阅额度、Qwen/goose/Grok 网关去实验性标记与子进程凭据擦除、Antigravity Gemini 网关协议与非交互额度重置卡、pi 注入 Latch MCP、Qwen/DSH/goose/Copilot/OMP/Mistral Vibe 外部历史会话接入与无会话登录查询、Claude 的文件回退与 MCP 重连、OpenCode 的 `/undo` 与 `/redo`、一次调用派出多个子 Agent 时逐个显示（OMP、Kimi、Hermes、Antigravity 的 `swarm` 与 `run_workflow`）、Kiro 第三版引擎的启动开关、Kiro 与 Auggie 的子 Agent、长尾预设在真实程序上的核对（厂商专有未实现项并见各厂商子文档）。

## 测试

默认测试运行 `pnpm test --project @latch-code/harness-acp`（详见 [TESTING.md](../TESTING.md)）：全部通过离线假 Agent（`fake-acp-agent.mjs`、`fake-codex-app-server.mjs`、`fake-pi-agent.mjs`）、回放与假 SDK 驱动，验证不修改原 CLI 配置哨兵、`acp-faults.test.ts` 协议畸形/断流/洪泛容错及 `lifeline.test.ts` 替身 Host 强杀陪停，不启动本机真实 CLI（假网关与手写回放不替代真实二进制实测证据）。

### Agent 专属技能

支持技能服务的 ACP 会话在下一轮发送前同步专属技能。驱动核对 Agent 归属并取得本轮执行权后，按 `agent/<owner>/<skillId>` 更新会话私有的 `skills.json`，保留插件技能。只在内容变化时原子替换，删除最后一项也会同步。重放、追加、被拒的并发输入和咨询不改这份清单。更新失败则本轮报错。长驻的 `latch-skills` 每次列出或读取时重读清单，读失败不返回旧副本。同步不写 CLI 的技能目录，也不改 `guides.json`。

`latch-skills` 的 `propose_skill` 只提交待审阅的步骤，经人保存后才生效。`list_skills`、`read_skill` 和同步本身均不生成采用记录。采用和查历史走 `latch-browser` 的 `use_personal_skill`。即使 Harness 缓存了工具清单，Host 仍逐次核对本人直接发起的主对话回合和技能版本。只有 `history` 可返回本聊天当前版最近保存的纠正原因，`apply` 不带原因。纠正意见只供提议改进时参考，不随技能清单同步。工具不能代用户评分或批准新版。详见[专属技能与学习记录](../architecture/agents-and-teams.md#专属技能与学习记录)。

会话私有的 `latch-skills` 将 `list_skills`、`read_skill` 与 `render_ui` 标为只读无外联（Codex 完成后从同次 MCP 调用取完整参数渲染卡片；Antigravity 在挂载 `latch-skills` 时附 `_meta.antigravity.eagerMcpServers: ['latch-skills']` 并兼容经惰性 `call_mcp_tool` 转发的 `render_ui` 与模拟器输入脱敏）；普通会话通过 `guides.json` 注入 `latch-generative-ui` 与示例指南（不接收 MCP 的 pi、只读 Cursor 等自动回退单轮 Markdown 围栏提示）；`render_ui` 经独立构建入口 `src/ui-validator.ts`（`dist/harness/ui-validator.js`）复用与内置 Standard 同源的 schema 校验并将具体字段错误交还模型修正。
