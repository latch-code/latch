---
description: Codex 接入规范：codex app-server 直连与 codex-acp 后备、线程与规划模式、图片生成附件落盘、Fast 速度档、原生分叉、四档权限与管理策略置灰、审批与模型审阅、5 步进程树停止、自有 MCP 与钩子报告、子线程 Agent 团队、自带命令与目标、原生技能与历史接入。
sources:
  - packages/harness-acp/src/wires/codex.ts
  - packages/harness-acp/src/wires/codex-images.ts
  - packages/harness-acp/src/wires/codex-hooks.ts
  - packages/harness-acp/src/wires/codex-commands.ts
  - packages/harness-acp/src/wires/codex-goal.ts
  - packages/harness-acp/src/wires/codex-notices.ts
  - packages/harness-acp/src/wires/codex-output.ts
  - packages/harness-acp/src/wires/codex-team.ts
  - packages/harness-acp/src/profiles/codex.ts
  - packages/harness-acp/src/profiles/codex-acp.ts
  - packages/harness-acp/src/profiles/codex-policy.ts
  - packages/harness-acp/src/profiles/codex-catalog.ts
  - packages/harness-acp/src/profiles/codex-environment.ts
  - packages/harness-acp/src/profiles/codex-fallback.ts
  - packages/harness-acp/src/codex-models.ts
---
# Codex 接入规范（`app-server` 与 Agent 团队）

本文接续 [HARNESSES.md](../HARNESSES.md)，汇总 Codex 直连线路（`codex app-server`）、`codex-acp` 后备适配器、企业管理策略、进程树停止及原生子线程团队的全部协议与安全不变量。

## Codex 的 app-server

`wires/codex.ts` 在定义参数后追加 `app-server` 启动 `codex app-server`（单进程单 thread），在内部将运行时的 ACP 调用双向翻译为 Codex JSON-RPC 请求与会话更新（协议结构按 Codex 0.167+ `codex app-server generate-ts` 核对），完整复用运行时的启动指纹、模式读回、审批、取消与项目配置检查。

- **最低版本与后备规则**：直连要求 `codex >= 0.156.0`（此版本起中断或失败轮次保留已流出正文与计划；经 Latch 模型网关另需 `>= 0.167.0`）。本机 `codex` 过旧时直接回 409 `harness-version-unsupported` 并提示升级，**绝不退回 `codex-acp`**（适配器会经 `CODEX_PATH` 调同一个旧 `codex`）；仅当本机未装 `codex` 但装了 `codex-acp` 时草稿才保存为后备 `codex-acp`（走 `profiles/codex-acp.ts`，设置页标「经 codex-acp」，探测时另核对 `programVersion` 是否在 `checked` 兼容矩阵内）。保存定义时若含 `app-server`、`exec`、`login`、`resume`、`--help` 等改变程序形态的 `RESERVED` 参数，直接以 400 `agent-args-reserved` 拒绝。
- **握手、登录与线程建立**：`initialize` → `initialized`（从 `userAgent` 取版本）；非网关会话建线程前先调 `account/read`，缺账号且需 OpenAI 登录时回 409 `agent-auth-required` 不开 thread。新建调 `thread/start`，恢复调 `thread/resume`（`excludeTurns`）：Codex 明确报找不到 thread 时映射为「该 Harness 已找不到这个会话」，报另一个进程正在写它时说明会话正在别处打开，其余错误脱敏后原样保留。MCP 服务器逐个以 `mcp_servers.<名称>` 传入，不覆盖人写在启动参数里的；先读 `config/read`，Codex 自己的配置里有同名但按地址连接的就不传，并说一行用的是哪个。不做后台进程空转预热（实测新进程握手仅 ~150 ms，大头在绑定项目目录开 thread 的 0.5–1.3 s，无法跨目录提前复用）。
- **单轮执行、原消息回复与规划协作模式**：`turn/start` 携带输入（文字、`data:` 图片、官方清单匹配的显式技能 `name`+`path`）及当轮模型、思考与权限设置（避免开可写新线程触发 Codex 隐式项目授信保存），直至 `turn/completed` 结算（`completed`、`interrupted` → 取消、`failed`）；运行中追加调 `turn/steer`（带当前 `turnId`）；带技能的追加，以及人已为会话换了模型、强度、权限或协作模式之后的追加，答 `promptRequired` 留给下一轮。`0.169+` 的追加以消息行 ID 作 `clientUserMessageId`，Codex 报出同 ID 的 `userMessage` 前为 `pending`，之后为 `consumed`；轮次被停止时没报出的追加与开轮消息都记 `not-delivered`。连接器原消息自动回发仅认与本轮整段已收正文一致且符合围栏的已完成 `final_answer`（`commentary` 与 `partial_answer` 留作内部过程，无阶段标记的完成回答进草稿）。启动读取并发调 `collaborationMode/list`：同时报 `plan`、`default` 且已知模型时暴露独立「协作模式」（经 `turn/start.collaborationMode` 传入，不改审批或文件权限；恢复时无法核实已选规划则拒收输入；`item/plan/delta` 流式草稿由最终 Markdown 原位替换）。
- **流式事件、命令解析与 `systemError` 兜底**：流式拼接正文与分段推理摘要（换段自动补空行）；`commandExecution`（优先用结算完整输出，空则保留流式累计，退出码单独记录，全部动作为只读/列目录/搜索时向前端透传 `commandActions`）、`fileChange`、`mcpToolCall`、`webSearch` 映射为工具行，按 thread 区分主/子 Agent 同名调用；`thread/tokenUsage/updated` 仅在原生 `turnId` 匹配本轮（或旧版省略 `turnId`）时计入本轮上下文窗口样本（迟到样本可补下一轮计量起点）。若 Codex 将 thread 标为 `systemError` 且发出无 `willRetry` 的 `error`，3 秒内无终态也无新条目时，线主动发 `turn/interrupt`（等 2 秒）并以最后一条 `error` 将本轮结算为 `failed`（非取消，thread 仍可续聊）。`willRetry` 的断线使没写完的答复、规划与推理作废：同类的下一条开始写时撤回旧的一条（`_latch/message_replaced`），一直没有新的就留着并提示「有一段回复没有写完」。thread 已报 `idle` 而本轮没有终态时，5 秒后读一次 `thread/read`，按记录中该轮的状态结算，记录未写结束则继续等。
- **提示与 MCP 进度**：警告、换用别的模型、钩子失败、拦下一步或让 Codex 继续等提示各成一行，同一轮只说一次；Codex 主动等待（`sleep`）是一行写明时长的工具；开会话时的提示留到第一轮（`wires/codex-notices.ts`）。正文因安全检查延后（`showBufferingUi` 为真，附 Codex 给出的更快模型）、自动审阅改为严格审阅，以及对话被标记为可能涉及网络安全风险而变慢（`model/verification` 的 `trustedAccessForCyber`，其他种类不显示）只对当前一轮说，每轮各一次。模型向运行中命令输入的文字（`item/commandExecution/terminalInteraction`）以「输入：…」列在该命令行的输出之后，留最近 10 次，命令结束后只显示结算输出；空输入只是等待，不显示。MCP 调用报告的进度写在它自己的工具行上。
- **读取引用的会话。** `latch-browser.read_conversation_reference` 返回 `status: 'failed'` 或 `result.isError: true` 时，工具行标为失败，优先显示 Codex 报告的 `error`。没有这段文字时，只从 `result.content` 接受与 Host 固定错误提示完全相符的单个文本块，其他情况显示通用的引用读取失败提示。读取成功的会话正文不写入工具行。
- **生成的图片（`imageGeneration`）**：开始时建带 `_meta["latch/imageGeneration"]`（仅认 Codex 直连线）与 `ToolDetail.imageGeneration` 的工具行；失败标「图片生成失败」。字节优先取条目 `result` base64，为空时按绝对路径 `savedPath`（限 `png/jpg/jpeg/gif/webp`）调 Codex 自身的 `fs/readFile { path }`（限时 30 秒，兼容自定义 `CODEX_HOME`），校验规范 base64、文件魔数（含 GIF）且解码 ≤ 5 MiB；通过后经 `saveAttachment` 串行落盘为该工具行专属附件（内存待写队列上限 8 张 × 5 MiB，落盘完成后工具行才结算，确保前端绝不看到无图完成行；中途取消或重启恢复标为 `cancelled`「图片未生成」；子 Agent 与 `thread/read` 历史重放不交图片；正文中指向同一 `savedPath` 的链接不重复渲染第二遍）。
- **模型目录与 Fast 速度档（`serviceTiers`）**：无会话读取调 `model/list`（最多 5 页）与 `config/read`（取默认模型、思考、速度及配置中的 MCP 名称与 `hooks/list`，**绝不调无 thread 的 `mcpServerStatus/list` 以免唤醒用户配置的全部 MCP 进程**）。在自有登录（非网关、非 `codex-acp`）下，仅对 `serviceTiers` 声明了 `id: 'priority'` 的模型暴露 `service_tier`（「标准 `default`」与悬停提示更费额度的「快速 `priority`」；兼容读取旧值 `fast` 与线程已处的其他档位；人显式选过才随 `turn/start` 发送，切到无 Fast 档的模型时自动收起）。
  - 未命中目录缓存时，先等 `model/list` 和 `config/read`，即可按配置中的默认值显示模型、思考和速度。`collaborationMode/list` 与 `hooks/list` 可以稍后完成。已有该定义的 MCP 报告时，读取目录不重复查询钩子。迟到的报告不会覆盖新会话给出的目录，程序或配置摘要变化后也不沿用旧结果。
- **硬删除与原生分叉**：`session/delete` 先调 `thread/list { parentThreadId }` 记下子 thread，执行 `thread/delete` 硬删除记录、历史与子 thread，再经 `fs/readDirectory` 精确清理 `<codexHome>/generated_images/<thread>/` 下形如 `<callId>.png|gif|jpg|webp` 的单文件与空目录，最后以 `thread/read` 确认消失（他进程占用或被其他分叉引用时 Codex 拒删，Latch 不抢锁；进程已退出时也在临时空目录起进程完成删除）。`0.169+` 每轮 `turn/start` 传 `clientUserMessageId`：同定义同目录分叉（及网关与自有登录间切换路线 `CARRY_METHOD`）时，新进程经 `thread/read` 定位该消息所属轮次，调 `thread/fork { lastTurnId }` 并复核新线程精确停在该轮；失败则调 `thread/delete`（或归档）清理半成品并回退至 Host 文字背景种子（[会话分叉](../architecture/routing-and-sessions.md#会话分叉)）。

### 权限模式与管理策略

四档权限与 `codex-acp` 同名同序（`profiles/codex.ts`），由线持久化并在 `thread/start`、`resume` 与每轮 `turn/start` 显式携带：

| 模式 | `approvalPolicy` | 沙箱（`sandboxPolicy`） | 审阅方 |
| --- | --- | --- | --- |
| `read-only`（默认预期模式） | `untrusted` | `readOnly`（禁网） | 人 |
| `workspace-write` | `on-request` | `workspaceWrite`（项目附加文件夹并入 `writableRoots`，禁网） | 人 |
| `agent` | `on-request` | `workspaceWrite` | Codex 审阅模型（`auto_review`） |
| `agent-full-access` | `never` | `dangerFullAccess` | 不询问 |

开 thread 前调 `configRequirements/read`（`profiles/codex-policy.ts`）读取企业/本机管理策略 `allowedApprovalPolicies`、`allowedSandboxModes`、`allowedApprovalsReviewers` 与 `autoReview.requiredOnModels`（要求模型审阅的模型仅 `agent` 一档合法）：被策略禁止的档位通过仅限直连线有效的 `_meta["latch/unavailable"]` 在菜单置灰并附说明（「这台电脑的 Codex 管理策略不允许…」），拒绝手动切换，若当前档位在当前模型上被禁则拦截发送请人换档（**Latch 绝不自动替人切往更宽或别的档位**）。

### 审批与模型审阅

- **一次性审批卡片**：`item/commandExecution/requestApproval`、`item/fileChange/requestApproval` 与带 `codex_approval_kind: mcp_tool_call` 的 elicitation 仅向人提供一次性的「允许（`accept`）」「拒绝（`decline`）」（未答/停止回 `cancel`，剥离 `acceptForSession` 与策略修改项），卡片经 `escapeSecurityText` 展示联网目标 `networkApprovalContext`、沙箱外标记与写入根 `grantRoot`（MCP 审批仅在同 threadId/turnId 下存在唯一同参未结调用时合并到该工具行）。
- **当场自动拒绝**：索要额外权限（`item/permissions/requestApproval` 回空权限）、MCP 服务器反向 elicitation（回 `decline`）及旧式 `execCommandApproval`/`applyPatchApproval`（回 `abort`）一律不交给人，会话写「已自动拒绝」并记 `task.approval-auto-rejected`（`harness-declined`）。
- **模型审阅与运行证据**：`agent` 模式下 `item/autoApprovalReview/*` 映射为 `guardian_assessment:` 行写入 `ToolDetail.judged` / `blocked` 并记 `task.tool.judged` 审计（不可在 Latch 内改判为允许）；工具调用仅在见输出、见完成或经人允许后才标为已运行，未经人答而被 Codex 拒掉的标「拦下」而非「未问即运行」。子 thread 审批仅在核实父子关系后按父会话模式上限过滤转发。

### 进程树停止

Codex `turn/interrupt` 中断轮次后不会自动杀掉该轮已派出的后台命令进程，因此 `wires/codex.ts` 按五步严格收敛：

1. 发送单次 `turn/interrupt`（若 `turn/start` 尚在途则一拿到 `turnId` 立即补发）。
2. 等待 `turn/completed` **且**本轮已开始的全部命令均报 `item/completed`（被拒或未运行的命令不等）。
3. 对主 thread 及本轮活跃子 thread 依次调 `thread/backgroundTerminals/list` 与 `terminate`。
4. 若 2 秒内仍有未结命令，以固定的 `LC_ALL=C`、`TZ=UTC` 且不继承其他变量调用 `/bin/ps` 读取进程表（首读失败且 `app-server` 仍存活并在 2 秒预算内时重读一次），按命令上报的 `osPid` 核实其确为当前 `app-server` 的子孙进程且自成独立进程组后终止整组并确认进程组消失；无法确认终态的命令记为结果未知。只有命令未出现在连续两次列表里、`app-server` 下也没有可能属于本轮的新进程组，才按未运行处理，记为结果未知并保留进程。启动时间以秒显示，距本轮开始不足两秒或无法解析时仍等它结算。
5. 满 30 秒取消时限仍未确认时，先清理已核实归属的子孙进程组，再强杀 `app-server`（强杀启动后忽略后续通知，整轮标 `interrupted`、未结命令标结果未知；Codex 自行中断的轮次同受 30 秒兜底约束）。

轮次自行结束时不杀命令：线在结算前读一次 `thread/backgroundTerminals/list`（2 秒内读完所有分页），仍在列的命令继续占用原来的工具行，之后的输出与结束写回同一行，以后的轮次停止时也不动它们。不支持该请求、超时未答或已不在列的命令照旧记为结果未知；空闲计时到点时重读一次列表，进程退出或 Host 重启后剩下的也记为结果未知，并由人的下一条普通消息附带一段说明（`acp.note`，至多点名 10 条）告诉模型它们已经结束；不自动发送。

### Codex 自己的 MCP 与钩子

仅经 `app-server` 协议只读采集，绝不写 `~/.codex/config.toml` 或调 `mcpServer/oauth/login`：thread 打开/恢复后调 `mcpServerStatus/list`（带 `threadId`、`detail: toolsAndAuthOnly`，≤ 4 页 / 200 项）并订阅 `mcpServer/startupStatus/updated`，排除 Latch 注入桥后写入内存态 `HarnessInfo.ownMcp`（仅留名称、状态、工具数与远程 `httpOrigin`）；同时经 `hooks/list` 汇总最多 100 条钩子的触发事件、来源、受管强制标记、启用与信任状态（不取命令与路径）展示于「设置 › 扩展」（[MCP.md](../MCP.md#harness-自己的-mcp)）。手动点「读取」（`POST /link/api/agents/:id/mcp`）在临时空目录起无 thread 的 `codex app-server`（60 秒上限，写 `agent.mcp.requested`/`read` 审计；无 thread 仅得名字时标 `namesOnly` 不覆盖已有会话状态）。

### 异步提问

直连 `request_user_input_async` 会产生一条带 `questions` 的 `agentMessage`，工具立即返回。驱动将题面和经过格式及脱敏检查的原生条目 ID 保存在同一助手行。Host 按消息与题序确认答复，只把人能读的题干和答案写进用户消息，另存 `questionReplyTo` 关联原行。发送给 Codex 时按原生格式生成 `<send_user_message_question_reply>`，每题的 `questionItemId` 由工具名、原生条目 ID 和从零开始的题号组成。题干在原生报文内最多 512 字节。旧记录没有安全的 ID 时发送引用题干和回答的文本，不猜 ID。

只允许 Host 校验后的 `questionReply` 生成关联。回答中引用的题面和选项不能触发技能、授予会话引用或夹带输入框里的附件。回答开启的新轮按混合来源记录，不能从题面取得本人直发回合专属的项目、聊天历史或 GitHub 读取授权。运行中按指定轮次走 `turn/steer`，确认已空闲后才走 `turn/start`。有原请求的 `item/tool/requestUserInput`（包括 `isBlocking: false`）继续按问题 ID 返回原请求。

## Codex 的 Agent 团队

直连 Codex 开启原生 `multi_agent` 时，在对话内自行派生、通信与汇总子 Agent（概要中一律归入「子 Agent」而非 Latch「团队成员」，无单成员停止按钮；旧版团队面板留下的 `teamRequest: true` 仅在重试时保留去重）：

- **有界并发父链核对**：未确认子 thread 按 ID 合并查询，最多 8 路并发 `thread/read`（其余排队），结合 `collabAgentToolCall` / `subAgentActivity` 核实直接父关系后才回放进度与转发审批（核对前暂存有界进度并优先保终态与末次回复，核对期间父轮不提前结束；支持嵌套孙成员展示）。
- **统一结算、中断与网关继承**：根 thread 答复可先展示，整轮须等全部已核实活跃子成员及其命令真正结算；点击停止时向根、已核实成员及后代统发 `turn/interrupt` 并等终态（进程退出缺证据标「未回报结果」，重启恢复后仅补入匹配曾观测子轮的结果，不把读回的 `interrupted` 当停止回执）。主会话走 Latch 模型网关时，子成员共享同一网关凭据与预算（点名服务名单外模型时由网关拒绝）。

## 会话命令、原生技能与历史接入

- **自带命令**：app-server 没有命令清单。`wires/codex-commands.ts` 列出 Latch 用 Codex 自己的请求执行的八条，终端里的其余命令由 `profiles/codex.ts` 拒发：
  - `/compact`（`thread/compact/start`）、`/review`（`review/start`，默认审阅未提交的改动，也可以写明审阅什么）、`/init`（Latch 自己的提示词）与 `/plan`（换到规划协作模式，再发出后面的文字）各成一轮，运行中只能排队。
  - `/goal`、`/rename`、`/ps`、`/stop`（别名 `/clean`）立即执行，运行中也可以发；设定或继续目标除外，它们开始新的一轮。
  - `/compact`、`/review` 与 `/goal` 的请求不能附带设置。后两条先用 `thread/settings/update` 写入所选设置，三条都以 `thread/resume` 读回，目录、模型、思考、审批策略、审阅方、完整沙箱与空的 `activePermissionProfile` 相符才执行；`/compact` 不改设置，刚换过而未经普通轮次落地时拒跑。
  - Codex 审阅期间从不询问，所以 `/review` 只在 `read-only` 档运行，其他档位直接拒绝并说明原因。
- **目标（`/goal`）**：目标由 Codex 保存在 thread 上（`thread/goal/*`，0.180），进行中时它在每轮结束后自己开始下一轮。
  - 两轮之间最多等 2 秒，连续的各轮合为一轮运行；本轮没有 Latch 的提示时，按 [Harness 自己开始的轮次](commands-and-turns.md#harness-自己开始的轮次)以 `goal` 上报，不接受就先暂停目标再中断，30 秒内停不下来则结束进程。
  - 停止时先暂停目标再中断。恢复 thread 前先暂停进行中的目标，因为 `thread/resume` 会让它立即开始一轮；分叉与换路线一律带 `deferGoalContinuation`，由人继续后才推进。
  - 规划模式下不能设定或继续目标，目标最多 4,000 字。目标进行中改了模型、思考或权限时立即写入 thread，写不进去就暂停目标。
  - 从某轮之后紧接着几轮目标推进的位置分叉时，改用文字记录。
- **原生 `$name` 技能**：thread 打开/恢复时调 `skills/list { cwds: [cwd], forceReload: true }`（监听 `skills/changed` 刷新代次；原生路径仅留线内 `enabled` 映射，绝不外发或从客户端接收路径）。Host 将未拼入 brief/引用/历史的**本轮用户原文**经内部上下文传给线，线仅匹配空白分隔的完整 `$name`（拒收转义、引号包裹或重名冲突项）补充 `{ type: 'skill', name, path }`，前端按同一词法将已注册技能渲染为令牌块。
- **双路历史会话接入**：`historyImport` 在直连下并行拉取两路 `thread/list`（一路不带 `sourceKinds` 覆盖终端/编辑器/`atlas`/`chatgpt`，另一路带 `sourceKinds: ["exec"]` 覆盖 `codex exec`，均按 `updated_at` 倒序分页归并去重；`codex-acp` 走 `session/list` + `session/load`），重放时每条用户输入独立编号。接入的会话里若有 `/review`，Codex 记下的审阅提示词会显示为人的消息。
- **尚未实现**：纯只读的 Codex 已装插件列表（0.169 `plugin/installed` 会触发账号插件网络同步下载）、在会询问的权限档运行 `/review`、按模型细分的额度桶、单主文件夹会话将 `.agents/skills/` 纳入启动指纹、iOS 原生技能菜单，以及用 `thread/revert` 原地回退上下文（「从这里编辑」统一走分叉以保持 Latch 历史权威）。

### 模型网关与适配器兼容细节

- **经 Latch 模型网关时的目录扩展与污染拦截**：对于服务模型列表中不在 `codex debug models --bundled` 内的第三方模型，Latch 使用 Codex 后备模板写入私有 `model_catalog_json`，将服务声明的思考深度与当前 `codex` 二进制认识的档位求交填入 `supported_reasoning_levels`，并开启 `supports_search_tool`（使 MCP 与多 Agent 等延迟工具按需由客户端搜索载入，避免单次请求携带数百个函数声明被上游拒绝）。开线程前调 `config/read` 检查 `origins`：若用户配置中已存在 `model_providers.latch.*` 的任何键、`model_provider` 来源不是本次启动参数 `sessionFlags`，或管理策略锁定了其他 provider，或线程环境过滤规则畸形/读取失败，一律拒绝开线程，防止用户的自定义请求头或凭据混入回环网关。
- **`codex-acp` 后备适配器兼容核对**：探测保存在 `codex-acp` 上的定义时，额外读取其实际驱动的 `codex` 二进制版本（优先取定义的 `CODEX_PATH`，否则取 Host 解析到的 `codex`）；当两者版本组合不在 `profiles/codex-acp.ts` 记录的 `checked` 依赖范围（如 `codex-acp` 2.3.0 配 `codex` 0.164.x，2.4.0/2.5.0 配 0.165.x）内时，标记 `program.unchecked: true` 在设置页提示未核对组合（不阻断启动）。经 `codex-acp` 走模型网关属于实验性支持，仅当适配器显式声明对应 `providers/set` 与 API 类型时可用，且受限于适配器已知模型表（`knownOnly`）。
- **实机与离线测试覆盖**：默认单测由 `packages/testkit/fixtures/fake-codex-app-server.mjs` 驱动（`codex.test.ts`、`codex-wire-hardening.test.ts`、`codex-environment.test.ts`）；需显式环境变量开启的真实二进制用例包括 `codex-speed.live.test.ts`（速度档跨恢复读回）、`codex-no-turn.live.test.ts` 与 `apps/host/test/codex-delete.live.test.ts`（空线程与有轮次线程的硬删除及生图清理）、`codex-skills.live.test.ts` 与 `codex-commands.live.test.ts`。
