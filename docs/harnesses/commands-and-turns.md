---
description: 外部 Harness 的会话命令、自己开始的轮次与目标：命令清单与来源、发送与拒发规则、命令改变权限档后的处理、名称同步与草稿缓存、定时器与后台任务开始的轮次、轮次之间的提问与报告、Harness 保存的目标，以及各家私有方法对照。
sources:
  - packages/harness-acp/src/runtime/commands.ts
  - packages/harness-acp/src/runtime/command-policy.ts
  - packages/harness-acp/src/runtime/own-turns.ts
  - packages/harness-acp/src/runtime/goals.ts
  - packages/harness-acp/src/command-cache.ts
  - packages/harness-acp/src/wires/dialect.ts
  - packages/harness-acp/src/wires/own-work.ts
  - packages/harness-acp/src/wires/dialects
  - packages/protocol/src/session-commands.ts
---
# 会话命令、自己开始的轮次与目标

本文接续 [Harness 会话协议、权限阶梯与持久化映射](sessions-and-mapping.md)，说明外部 Harness 自己的命令怎样列出与发送，它在没有新消息时开始的轮次怎样显示与停止，以及各家在标准 ACP 之外的方法。

## 会话命令

外部 Harness 的会话里，`/` 只属于这个 Harness：菜单只列它报告的命令与技能，命令也由它执行。Latch 自己的动作（清空、旁支提问、分叉、选模型、审查等）只在内置 Harness 里以 `/` 出现（网页 `hasLatchSlash`，iPhone `PhoneSlash.hasActions`，Android `SlashHarnesses.builtIn`），外部会话用按钮、会话菜单与命令面板。

- **清单**：校验 `available_commands_update` / `availableCommands`（最多读 5,000 项，空表撤旧，全部不合格时保留旧表），由 `boundSessionCommands` 收成 ≤ 500 条、≤ 64 KiB：Harness 自带的在前，其次是项目与个人的，最后是插件与 MCP 的；放不下时先一起缩短说明，再舍去末尾。别名 `aliases` 与来源 `scope`（`project`、`user`、`plugin`、`mcp`，缺省为 Harness 自带）只取自 Latch 自己的线路或预设的 `readCommand`，其他 Agent 自述的不采信。清单没说的参数提示与「仅空闲可用」由预设的 `commandInputHints`、`idleCommands` 补上。
- **位置**：各端在草稿任意位置的 `/` 之后都列出同一份清单，选中后放在哪里取决于 Harness 怎样读它。
  - `SessionCommand.inline` 标出 Harness 在消息任意位置都会执行的命令，选中后留在原处，网页输入框里也画成命令块。目前只有 Claude 报告：取自会话 `init` 的 `skills` 名单，写在句中时由模型调用，带 `disable-model-invocation` 的也照常执行（已在 2.1.358 上核对）。`idleOnly` 的命令，以及拒发规则按参数细分的命令（如 `/code-review --comment`，`refusedByWords`）不标：拒发只检查消息开头的命令。其他 Agent 自述的 `inline` 不采信；Antigravity 在消息任意位置执行它列出的命令（`commandsAnywhere`），但 Latch 只把消息开头的命令当命令处理，所以不标（见下文 Antigravity 一条）。`$name` 技能同样留在原处。
  - 其余命令与 `/name` 技能只在消息开头才被读作命令：在其他文字之后选中时，它被放到草稿开头，已写的文字接在后面，光标留在原来书写的位置。Latch 不改写已发出的消息，手打在句中而没有选中的这类名字仍按普通文字发送。Antigravity 例外：它列出的命令手打在句中也会被它执行，Latch 仍把这条消息当普通消息处理。
  - 内置 Harness 里 Latch 自己的动作：网页与桌面在任意位置选中即执行，已写的文字是它的参数，不收文字的动作（含选模型）把它们留在输入框。手机上选中只把动作写到草稿开头，发送时执行（iOS 外接键盘的回车直接执行，`/model` 除外）；手机上 `/model` 之后的文字仍按筛选词处理，尚未像网页那样留在输入框。
  - 在其他文字之后，回车只选中名字、前缀、词首或拼音首字母对得上的一行，否则照常发送（`cd /tmp`）。Android 不预选。
- **发送**：以 Harness 已知的命令、别名或 `/name` 技能开头的消息单独发出，不附人物 brief、交接说明、换号记录或带队首条任务，这些留给下一条普通消息；只从首块文字认命令的 Harness（`keepLeadingSlashCommand`）则把这些附在命令之后，`commandsWithoutContext` 里的除外。路径或它不认识的词按普通文字发送。命令正常结束却没有任何内容时写一行「命令已执行，没有返回内容。」，压缩命令（`silentCompactCommand`）则补记一行压缩；普通消息之后一行内容也没有、计划、目标与模式也没变时写「没有返回内容」，结果仍是完成。运行中发出的命令排队，本轮结束后单独成轮；线路标明能在运行中执行的（`steerCommands`，如 `/goal`）立即交给 Harness。`idleOnly` 命令走 Harness 的原生请求。
- **发送前停止。** 初始化期间取消会撤回尚未发送的提示。若因此停止独占的启动进程，等待它退出后才确认取消并允许重试。共享预热不受影响。恢复已有会话时若要替换卡住的进程，也先等它退出。
- **没人停止却结束**：Harness 自己以 `cancelled` 结束一轮时结果不变，另写一行「… 自己取消了这一轮」，`cancelReason` 读得到原因（Grok 的 hook）就附上；用户在这一轮拒绝过审批，或让它执行过清除目标一类命令时不写。
- **发送时正忙**：`promptBusy` 按错误码认出「它自己的一轮还没结束」（Kimi、OMP），这一轮还没有任何输出时约 10 秒内最多再发四次，点停止立即结束等待；消息在记录里仍只有一条。
- **拒发（409 `command-refused`）**：规则写在 `HarnessProfile.commands.refused`，菜单、首条消息、后续消息、排队、编辑排队项与追加都经 `runtime/command-policy.ts` 判断。理由 `why` 有三组：
  - `mode`、`folders`、`login`、`extensions`、`publish`、`secrets`：会放宽权限、加入会话以外的文件夹、改登录、安装或信任扩展、把内容发出去、把会话和凭据写进普通文件。项目里的同名命令同样拒发。
  - `settings`、`session`、`program`、`cloud`：会改写 Harness 自己的设置、换掉 Latch 跟随的会话、停止或更新程序、在云端另行计费。项目、个人或插件定义的同名命令照常发送。
  - `terminal`：机器接口没有这条命令，发出去只会变成给模型的文字。仅在 Harness 的清单里确实没有这个名字时拒发（`builtinOnly` 的预设在收到清单前也算没有）。
  - `instead` 只指出 Latch 里做同一件事的控件，不代为执行。`only` / `except` 按命令后的第一个词细分，`anywhere` 看任意位置的参数。`hidden` 只从菜单隐去，手打仍发送。
  - 要到运行时才能判断的（例如 Codex 只在 Read Only 里审阅），由线路抛 `LatchError`，本轮失败并原样写出理由，不说成 Harness 返回的错误。
- **状态跟随**：命令改变了模型、思考、模式、标题、会话或目标时，Latch 以 Harness 随后的报告为准更新显示，不按命令文字推测。
- **名称同步**：在 Latch 里改名后，若线路支持（`AgentWire.renames`，ACP 需声明 `sessionCapabilities.title`），在会话已打开时立即、否则在下一轮结束后把名字交给 Harness；对方不接受只记日志。Harness 报告的标题不覆盖手动起的名字；人用 Harness 自己的命令改名（`CommandPolicy.renames`）时，则以新名字为准。
- **草稿的双层缓存**：`POST /agents/:id/commands`（`view`，**纯读缓存绝不起 CLI**）优先取同项目、同真实目录 `dev`/`inode`、同完整 `launchHash` 的最新公开普通会话缓存 `harness-commands.json`（0600，≤ 64 份 / 2 MiB，`source=previous-session`），未命中或来源转私有时回退 `acp-store/` 定义级 `ownCommands`（`source=harness`）。
- **原生技能目录**：`TaskDetail.skills` 与草稿目录仅下发公开的 `name`、`invocation`、`description` 与 `scope`（≤ 200 项 / 64 KiB，绝不含本地路径或正文），Web、iOS 与 Android 均按原始调用名补全（Codex `$name`、pi `/skill:name` 与 `/name`）。`$name` 技能与提示模板写在光标处，`/` 开头的技能按上文「位置」处理。技能与命令调用名相同时合成一行，保留别名、参数提示与 `inline`，选中只更新草稿。Web 另按 `prompt-tokens.ts` 渲染令牌块。

## 命令改变权限档

权限档可以由 Harness 自己的命令或它对计划的回答改变，Latch 按报告的结果处理：

- **人输入的命令换了档**：同级或更严的档位，跟随并在之后的消息里保持，但不宽于人在 Latch 里选的档位。更宽的档位只取消这一轮（审计 `task.permission-drift`），下一条消息先设回所选档位并读回。
- **没有命令而自行放宽**：按[漂移](sessions-and-mapping.md#起始档)锁死会话。pi 的档位由 Latch 自己的扩展执行（`latchModes`），任何命令都不能放宽，同样锁死。
- **自行退到更严的档位**：没有在 Latch 里选过档位时跟随，之后只能回到退出前的那一档。
- **计划的回答**：`modeAnswers` 写明哪个允许选项会换到哪一档，`planForm` 对应用表单提出的计划；换档在回答发出之前记为预期，因此不算漂移。没有逐项写明的，由 `planAsk` 认出离开计划的请求：人允许后跟随 Harness 报告的下一档，但不宽于进入计划前的档位（或 `planAsk.upTo`）；更宽时只取消这一轮，没有报告时下一条消息重设所选档位。拒绝类选项不能放宽档位。
- **模型自己离开计划**：Cursor 的模型可以不询问、也不报告就换掉模式。`readModeSwitch` 从它的工具调用里读出这次切换，只取消这一轮，下一条消息重设所选档位。

## Harness 自己开始的轮次

定时器到点、后台任务结束或目标继续推进时，Harness 会在没有新消息的情况下开始一轮。线路在报告该轮任何内容之前调用 `WireHandlers.ownTurn`，ACP 方言经 `DialectIo.beginTurn` / `endTurn` 做同一件事，由 `runtime/own-turns.ts` 决定是否接受：

- **只在本人的普通会话里接受**：这个进程处理的上一条消息须由人在会话输入框亲手发送（`ownTurns`，Host 端 `takesOwnTurns`）。我的 Agent、聊天室、团队、审查、项目协调、插件页面与无人值守的会话都不接受。人按下停止后，到下一条消息之前也不接受。不接受的轮次由线路停掉，不写入对话；限时内停不下来的（多数 10 秒，Codex 30 秒）连同进程一起结束。
- **接受后与普通轮次相同**：以 `Message.ownTurn`（`cause` 为 `timer`、`background`、`goal` 或 `other`）的系统行开头，有自己的 `runId`、审批、停止、用量与改动记录。先写审计 `task.turn.self-started`，写失败即停止该轮；写好之前 Agent 的请求一律等待，已经报告的内容按原来的次序留住，随这一轮一起显示或丢弃。各端用 `opensTurn` 判断一轮从哪里开始，不把这一行当作人说的话。
- **轮次之间的提问**：ACP v1 的 Agent 在没有轮次时发来权限请求或表单时，线路为它开一轮 `other`，交给人回答。全部答复、放行的调用也结束后这一轮结束；调用满 2 分钟没有新消息也算结束。不接受自发轮次的会话里仍答复 `cancelled`。能认出是子 Agent 的提问（`readProjectedChild`）不另开一轮，直接交给人；在 Latch 不接受的轮次里则谁都不问。
- **轮次之间的报告**：没有轮次时发来的正文与工具更新直接写入对话，不显示为运行中。
- **与排队的关系**：`ownTurn.after` 记下它接在哪一轮之后。已排队的消息等这串轮次都正常完成再发；发送时恰好撞上新开始的一轮，则改为等那一轮。

## 后台工作

`TaskDetail.background` 列出一轮结束后还在进行的工作（最多 64 项，只在内存里），`DriverTaskSummary.background` 是其中任务与命令的数目，定时器不计。`activityCounts` 把已结束一轮的会话按此归入 `backgroundTasks` 或（只剩命令时）`backgroundCommands`；线路只知道还有工作、说不出是什么时算作任务。来源有三处：线路每次变化时以 `_latch/background_update` 报告的完整清单（ACP 线以同名通知转交自己从 Agent 的报告里读出的内容，Agent 直接发来的一律丢弃），还在后台工作的子 Agent 行，以及 Antigravity 的常驻任务。这份清单不属于任何一轮，不会开始新的一轮。

`Bridge.stopBackground` 单独停止其中一项：子 Agent 与 `cancelSubagent` 相同，其余交给线路；Harness 拒绝时答 `false`，接受后仍标为 `stopping`，直到 Harness 不再报告它。`Bridge.moveToBackground` 反过来把追加在等的前台命令转到后台，只由用户触发；这一轮正在停止时答 `false`。

| Harness | 列出什么 | 单独停止 |
| --- | --- | --- |
| Codex | 后台命令 | `thread/backgroundTerminals/terminate` |
| Claude | 后台命令与任务、定时器 | SDK 的 `stopTask`；定时器不能 |
| ACP v2 | `state_update.background` | Agent 声明 `capabilities.cancel` 时用 `terminal/cancel`、`tool_call/cancel` |
| Grok | 后台命令、定时器 | `_x.ai/task/kill`、`_x.ai/scheduler/delete` |
| DeepSeek Harness | 只说有没有，显示为一项「后台任务」 | 不能 |
| Antigravity | 常驻命令与定时任务 | 不能，只有模型能结束 |

## 目标

`TaskDetail.goal`（`objective`、`status`、`reason`、`commands`）是 Harness 自己保存并持续推进的目标，由线路以 `_latch/goal_update` 或开会话回答里的 `_meta['latch/goal']` 上报，Latch 不另设目标。同一目标的连续轮次合为一轮运行，停止时先让 Harness 暂停目标再中断。`commands` 是 Harness 自己的暂停、继续与清除命令，点击按钮等于由人发出这条命令。进程退出或换账号后，进行中的目标显示为已暂停，直到 Harness 再次报告；清空上下文后不再显示。

## 各家的命令与私有方法

直连的四家见 [Codex](codex.md#会话命令原生技能与历史接入)、[Claude](claude-and-cursor.md#claude-的-agent-sdk-线)、[pi 与 OpenCode](pi-and-opencode.md)。其余各家的私有方法写在 `wires/dialects/`，只有握手里的版本或能力对得上时才使用，否则按标准 ACP 处理：分叉退回文字记录，运行中的消息排队。

- **Qwen Code**（≥ 0.26.8）：追加的文字与附件由它自己来取（`craft/drainMidTurnQueue`），取走才算送达；目标推进中一时没取的先显示为待读。分叉按它在每轮结束时留下的检查点切；来源的目标还在推进、那一轮被停下或是一条命令时，改用文字记录。分叉会短暂打开来源会话，它自己配置的 MCP 与 hooks 因此再启动一次。支持改名；`/clear`、`/reset`、`/new` 清空上下文；带参数的 `/model`、`/effort` 会改写默认设置，拒发。
  - 目标的连续轮次、定时器（`cron_create`、`loop_wakeup`）与后台任务的结果都是上文的自发轮次。它检查目标是否达成时不理会 `session/cancel`，所以停止会同时经 `qwen/control/session/goal/control` 暂停目标。运行中 `/goal pause` 与 `/goal clear` 立即生效，设定或继续目标等本轮结束；更旧的版本不能设定或继续目标。
  - 前台子 Agent 的步骤与审批都归到它自己的行，拒绝它的审批会结束 Qwen 的整轮。后台子 Agent 只报告开始与结束，需要审批时由 Qwen 自己拒绝，不会问到人。两种都能单独停止，写给后台子 Agent 的消息显示在它的行里。
  - 设有定时器时进程最多保留 7 天。
- **goose**（≥ 1.57.0）：追加走 `_goose/unstable/session/steer`，可带附件，它把文字写回对话才算送达。分叉按时间截断它的记录，前后两轮落在同一秒时无法区分，改用文字记录。支持改名。`/clear` 清空上下文；`/doctor` 可能改写默认服务，拒发。技能与配方标为个人来源。
  - 子 Agent（`delegate`）在自己的会话里工作，主会话只转来它的审批与提问。Latch 在它运行时约每 2 秒读一次该会话的导出（`_goose/unstable/session/export`，记录超过 8 MiB 后不再读），补齐步骤，并据此认出审批来自谁；认不出的归主会话，它的提问一律显示为主会话的。
  - 握手声明 `customNotifications`，由此得到子 Agent 的结束、上下文压缩与它自己的提示。
- **DeepSeek Harness**：它的 ACP 服务不报告子 Agent、目标、自己开始的轮次与用量，并把自带命令当作给模型的文字。会话私有补丁里的 `latch-activity` 插件从进程内的事件补上这些，以 `_latch/*` 通知报告；Latch 的停止、追加与改名也以 `_latch/*` 通知写进同一条标准输入，ACP 服务会略过它们。已在 0.4.0-rc.2 上核对；插件没有报到的版本里，停止改为关闭会话并结束进程。
  - `/goal` 与 `/compact` 由插件执行，运行中发出的 `/goal` 立即生效。`/plan`、`/export`、`/feedback`、`/permission` 依赖它自己的网页，拒发。人的技能由 `latch-skills` 插件列出，以 `/名称` 调用。
  - 子 Agent 都在后台运行，一轮等它们全部结束才结束；可以单独停止。它们不询问人，需要批准的调用由 DSH 直接拒绝。
  - 停止会暂停目标并结束子 Agent，后台命令继续运行；停止之后到达的结果随下一条消息交给模型，不另开一轮。有后台命令时进程最多保留 7 天。
  - 追加只接受文字，分叉沿用文字记录。
- **Grok Build**（≥ 1.0.100）：追加的文字与图片走 `_x.ai/interject`；来得太晚的追加由它在同一轮运行里另答一次，不重发。分叉先用 `_x.ai/session/updates` 找到位置，再经 `_x.ai/session/fork` 与 `session/resume` 打开；这一轮之后压缩过上下文，或分不开之后的命令时，改用文字记录。支持改名。会打开 always-approve 的命令拒发。
  - Latch 的每条消息自带 `_meta.promptId`，`_x.ai/queue/changed` 里其他编号的轮次都是它自己开始的：目标、定时器、后台命令与子 Agent 的结果。目标的各轮合为一轮运行，定时器的子 Agent 与读结果的那一轮也合为一轮。
  - 目标按状态提供命令：进行中可暂停或清除，已暂停或需要你时可继续或清除，其余只能清除。运行中发出的 `/goal pause`、`/goal clear` 立即生效。停止会暂停目标、结束后台子 Agent，到下一条消息之前也不再有新的一轮。
  - 设有定时器、后台命令或子 Agent 时进程一直保留，直到它们结束或人按下停止。后台命令在之后的一轮里才印出的内容不显示，读结果的那一轮仍会说明。
- **GitHub Copilot**（≥ 1.0.120）：只提供 Plan 与 Agent 两档，读回以 ACP 模式为准；`autopilot` 与 `allow_all` 不提供，会打开它们的命令拒发。运行中的消息排队，分叉沿用文字记录。
  - 握手时请求它的会话事件（`github.com/copilot/sessionEvent`），由此得知子 Agent 各做了什么、它自己开始的轮次、每次模型调用的用量与错误。模型服务出错的轮次记为失败。
  - 停止时若主 Agent 正在等一个子 Agent，只有关闭会话才能停下它：进程随之结束，定时器与后台命令一起结束，下一条消息重新打开会话。其他情况下停止不影响定时器与后台命令。
  - 设有定时器（`/after`、`/every`）或后台命令时进程最多保留 7 天，停止之后、到下一条消息之前不再为定时器保留。机器接口没有列出或取消定时器的命令。
- **Antigravity**：命令清单由它报告，名字区分大小写；`/compact` 与 `/usage` 只在空闲时单独发送，其余命令之后附上人物 brief 等内容。它在提示词任何位置找单独出现的命令（`commandsAnywhere`），所以 Latch 附加的内容里，命令名的斜杠后插入零宽空格；人写的文字不变。在 1.6.7 上核对：句中同一行、单独一行与引用行里的 `/goal` 都会开始目标；句中的 `/usage` 得到的是模型的回答，不是用量；拒发表里涉及登录、文件夹、扩展、外发与设置的名字它都不列出，写在句中单独一行的 `/add-dir` 没有加入文件夹。Latch 只把消息开头的命令当命令处理：手打在句中的命令不单独发送，运行中按追加送出，随后的换档也不按人输入的命令处理；拒发同样只检查开头，项目或插件定义并被它列出的同名命令写在句中不会被拒发（已知限制）。只能从会话末尾分叉。子 Agent 见[归属与转录](sessions-and-mapping.md#子-agent)。
- **Cursor**：见 [Cursor 的两条路线](claude-and-cursor.md#cursor-的-sdk-路线与-acp-路线)。

以下各家没有在真实程序上核对，规则来自它们的源码或文档，档位都不能独立读回。它们的委派调用显示为子 Agent 行（`profiles/long-tail-subagents.ts`）；Hermes 的 `delegate_task`、Kimi 的 `AgentSwarm` 与 OMP 一次派出多个的调用仍是一行工具，Kiro 与 Auggie 怎样报告子 Agent 没有资料。

- **Kimi**：阶梯 `plan → default → yolo → auto`。批准计划后回到进入计划前的档位；「Reject and Exit」会以拒绝的方式退出计划，不提供，需要退出时先拒绝，再在权限菜单里换档。项目的其他文件夹经 ACP `additionalDirectories` 交付，它只从中读取技能。
- **OMP**：阶梯 `plan → default`，计划以表单提出，「Approve and execute」后回到 `default`。
- **Mistral Vibe**：阶梯 `ask → accept-edits → smart-approve → auto-approve`；个人自定义的策略按更宽处理。
- **Hermes**：阶梯 `ask → workspace_session → session`，它在模式报告里用的另一套名字会先换算。`/reset`、`/new`、`/clear` 清空上下文。
- **Kilo、MiMo Code**：没有 `session/delete`，删除会话时另起进程执行 `session delete <ses_…>`（限时 15 秒）。Kilo 能执行 `/compact` 却不列出，由 `CommandPolicy.adds` 补进菜单；它的 ACP 服务会丢掉子 Agent 的权限请求，Latch 收不到。MiMo 的 `actor` 默认在后台运行子 Agent，它的 `send` 与 `cancel` 归到对应的行。
- **CodeBuddy**：后台任务完成后自己开始的轮次以 `unsolicitedTurn` 标记，`session_end` 结束；30 分钟没有新消息则取消并记为失败，等人回答期间不计时。团队成员显示为子 Agent 行，它们的话不进入主对话，仍在工作的成员使进程不被回收。`/clear`、`/new` 清空上下文。运行中追加（`session/steer`，仅文字）只在它认得这个方法时提供。它的 Artifact 工具可以把文件发布成公开链接，权限面板会提示。
- **Kiro**：`/compact`（`_kiro/session/compact`，不接受说明与附件）与运行中追加（`_session/steer`，仅文字）只在它声明这两个方法时提供，需要它的第三版引擎；该引擎启动时会升级旧的 Agent 配置，权限面板会提示。它报告的「模式」选的是 Agent，不是权限档位。
- **Cline**：没有命令清单，不接受图片，也不接收 Latch 的 MCP 服务器；会改计费组织或关掉全部询问的两个选项不显示。模式与 provider 只在它建立会话时生效，所以只能在两轮之间更换（`betweenTurns`），一轮进行中选的留到下一条消息发出前：方言重新选择一次 provider，使它带着原对话重建会话。
- **Devin**：`plan_bypass` 会放行之后的全部操作，不提供；换档命令一律拒发。提问可以填写自己的答案；云端配置的表单会索要项目的秘密，一律不代收。
- **Auggie、Droid、Qoder**：命令规则来自文档。Auggie 可能不加载 Latch 交给它的 MCP 服务器，Droid 默认把会话同步到 Factory 网页，权限面板都会提示。
