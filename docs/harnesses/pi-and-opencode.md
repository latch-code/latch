---
description: pi 与 OpenCode 接入及通知压缩规范：pi --mode rpc 线路、私有 0600 权限扩展、自带命令、扩展自行开始的运行、原生 .jsonl 分叉与历史接入；opencode serve --stdio 直连与 opencode acp 后备、OPENCODE_CONFIG_CONTENT 权限求值、命令与目标、残留 claim 清理、旧定义自动直连迁移，以及跨 Harness 通知、压缩与 token 用量汇总。
sources:
  - packages/harness-acp/src/wires/pi.ts
  - packages/harness-acp/src/wires/pi-commands.ts
  - packages/harness-acp/src/wires/pi-gate.ts
  - packages/harness-acp/src/wires/pi-plugins.ts
  - packages/harness-acp/src/pi-store.ts
  - packages/harness-acp/src/profiles/pi.ts
  - packages/harness-acp/src/profiles/pi-gateway.ts
  - packages/harness-acp/src/wires/opencode.ts
  - packages/harness-acp/src/wires/opencode-events.ts
  - packages/harness-acp/src/wires/opencode-commands.ts
  - packages/harness-acp/src/wires/opencode-goal.ts
  - packages/harness-acp/src/profiles/opencode.ts
  - packages/harness-acp/src/runtime/usage.ts
---
# pi 与 OpenCode 接入及通知压缩规范

本文接续 [HARNESSES.md](../HARNESSES.md)，定义 `pi --mode rpc` 直连线、`opencode serve --stdio` 服务接口与 `opencode acp` 后备、旧适配器定义启动迁移，以及跨外部 Harness 的系统通知、上下文压缩与 token 用量折算规则。

## pi 的 RPC 模式

`wires/pi.ts` 在定义参数后追加 `--mode rpc` 启动 `pi --mode rpc`，将运行时的 ACP 方法双向翻译为 pi RPC 命令与会话更新（依据 pi `rpc-types.ts`、`rpc-mode.ts` 与官方 RPC 规范），完整复用运行时的启动指纹、项目配置、取消与持久化链路。

- **最低版本与乱序命令对齐**：要求 `pi >= 0.84.4`（经网关另需 `>= 1.5.0`）。因 pi RPC 不自报版本号，进程启动执行 `get_state` 后立即发一次 `clear_queue`：若返回 `Unknown command` 即判低于 `0.84.4`，以 409 `harness-version-unsupported` 拒绝。pi 1.5 在首条命令回包前会先推 `queue_update`，且 `new_session` 应答可能晚于后续命令，线严格按请求 `id` 关联回包并忽略未知事件。定义参数含 `--mode`、`--print`、`--session`、`--continue`、`--resume`、`--fork`、`--help` 等 `RESERVED` 项时以 400 `agent-args-reserved` 拒存。
- **会话文件绑定与安全删除**：pi 启动默认建新会话，`get_state` 返回的 `.jsonl` 路径即 Latch 记录的原生会话标识。恢复时由于 `switch_session` 会把 pi 工作目录切往文件头记载的 `cwd` 并加载那里的 `.pi`，线在切换前先以 `O_NOFOLLOW` 只读检查文件头（本人普通文件、≤ 1 MiB），核实 `cwd` 的 `realpath` 精确等于当前进程目录才切换，否则按「该 Harness 已找不到这个会话」拒绝。启用 `cliStore` 时线支持硬删除：先调 `new_session` 脱离该文件（防 pi 按原路径继续追加写回），再在核实文件名形如 `<时间>_<ID>.jsonl`、头 `id` 一致、`cwd` 匹配、位于平铺或单层会话存储真目录下、属本人普通文件且删前 `dev`/`inode` 未变时仅删这一个文件（接入的外部会话不自动删）。
- **MCP 限制与 `.pi` 项目信任提示**：pi 0.99+ 虽内置 `~/.pi/agent/mcp.json` 与 `.pi/mcp.json`，但 Latch 暂不向其注入会话 `mcpServers`（预设 `skillServer: false`，技能与生成式 UI 走 Markdown 围栏回退）。RPC 模式无终端交互可问项目信任，pi 仅按 `trust.json` 最近祖先匹配或全局 `defaultProjectTrust === 'always'` 决定是否加载 `.pi` 扩展/MCP/技能；会话目录含 `.pi` 且启用 `cliStore` 时，Latch 只读这两项并在权限面板提示「`.pi` 已信任：会加载」或「`.pi` 未信任：不加载」（`pi-store.ts` `piProjectTrust`）。
- **私有 0600 权限扩展（`latch-permission.ts`）**：每次启动在私有临时目录写出 0600 扩展并通过 `-e` 加载（`wires/pi-gate.ts`，不受项目 `.pi` 信任开关影响）：
  - `plan`（只看不改）：拦截一切非只读工具；
  - `ask`（默认，先问你）：`read`、`grep`、`find`、`ls` 直接放行，其余先询问；
  - `rule`（按规则放行）：另直接放行 `edit` 与 `write`，其余先询问；
  - `never`（不再询问）：全部放行。
  线通过私有控制命令切换与读回档位（禁止用户提示词伪造调用），每次读/换档必须**同时收到命令 `handled` 应答与匹配完整私有扩展路径的当次进程新状态回报**（超时或断连绝不拿旧缓存充当证明；扩展询问失败则拒跑工具，但其他已加载 pi 扩展仍可在工具钩子外执行本机代码，非 OS 沙箱）。
- **模型、轮次、网关抑重试与扩展提问**：`get_available_models` 列 `provider/model`（空表判未登录），`get_available_thinking_levels` 列思考深度（`resumeResetsOptions` 在恢复后重设并经 `get_state` 读回核对；走网关时由私有扩展注入进程内 provider、透传 `reasoning` 并将 `maxTokens` 钳制在 `contextWindow` 内，同时从子进程继承环境删除凭据）。`prompt` 等 `agent_settled` 结算后读 `get_session_stats`（`error` 判失败、`length` 判长度截断、扩展 `handled` 命令在无压缩/执行时立即收尾）。停止先 `clear_queue` 再 `abort`（防 `abort` 继续消费排队追加，撤回内容写提示行）。运行中追加在 `agent_start`–`agent_end` 间调 `steer`（遇窗口边界竞争时先 `clear_queue` 核对本轮新增用户消息与撤回清单，无确证标结果未知）。经 Latch 模型网关时遇 `auto_retry_start` 立即发 `abort_retry`（`gateway-busy` 除外），避免 pi 重复重试或调会污染用户全局配置的 `set_auto_retry`。回复的重试（`auto_retry_start`）与压缩、分支摘要的重试（`summarization_retry_scheduled`）各显示一行原因与次数；重试结束的事件不另显示：成败由随后的回复、本轮错误或压缩行给出。摘要的重试 `abort_retry` 停不了，经网关时仍由 pi 按自己的次数重试。Latch 不发 pi 的 `bash` 命令，因此没有 `bash_execution_update`；在 pi 会话里直接运行自己的 shell 命令尚未实现。扩展提问中 `confirm` 走审批卡，`select` 限选给定项，`input`/`editor` 限 ≤ 2,000 字符非敏感预填（敏感字段或跳过均回取消），`placeholder`（≤ 200 字符）显示在问题后。带 `timeout` 的对话框在 pi 自行作答前 250 ms 撤下，剩余时间不足 250 ms 的不问；扩展自己取消的对话框要到本轮结束才撤下。
- **每轮后跟随 pi 的状态**：扩展与命令可以换会话文件、模型、思考或名称，线在每轮结束后读 `get_state` 更新显示。新的会话文件只在它是 pi 刚建立的、或本会话以前用过的时才跟随；换到其他已有会话时切回原文件，切不回就停止 pi。扩展重新加载后权限扩展从默认档重新开始：`plan` 档立即重设，其余档位在下一条消息前先按 `ask` 处理。
- **扩展自行开始的运行**：按 [Harness 自己开始的轮次](commands-and-turns.md#harness-自己开始的轮次)以 `other` 上报；不接受就清空排队并 `abort`，10 秒内停不下来则结束进程，触发它的那条消息仍留在 pi 的上下文里。用户的消息恰好赶上扩展刚开始的运行而被 pi 拒收时，会接受这类运行的会话让它先做完（先写审计，内容显示在这条消息的轮次里、回复之前，最多 2 分钟），再把消息发出；其他会话仍停止它。`rule` 与 `never` 档放行的工具可能在 Latch 记录这一轮之前已经运行。扩展写给人的消息（`display`）与通知按原文显示，一条通知最多分成 8 段；两轮之间只显示消息的文字。
- **自带命令、原生 `.jsonl` 分叉、外部会话接入与扩展归组**：
  - **`/compact`、`/name` 与 `/export`**：pi 自己执行却不在 `get_commands` 里的三条，由 `pi-commands.ts` 改发对应的 RPC，各自单独成轮，不接受图片；作为提示发出时它们的文字会交给模型。`/compact [说明]` 传 `customInstructions`；已报压缩事件后的取消/失败不令本轮报错，压缩后上下文占用置未知直至下轮回复。`/export [文件名]` 只写会话文件夹以内的 `.html`/`.htm`（按真实路径核对，已有的同名文件会被覆盖）；JSONL 只能在 pi 的终端里导出。
  - **原生分叉**：同定义同目录分叉仅在首轮发送时执行——新进程 `switch_session` 到源 `.jsonl` 调 `get_entries`，沿当前分支定位分叉轮次之后首条用户消息前执行 `fork`（最新轮则 `clone`），再以 `get_entries` 核实新文件精确停在预期末尾条目（忽略 `fork` 返回的含内部指令块的文本；跨目录、分叉点后清空过上下文、源文件缺失、带入后续压缩或核对失配时先 `new_session` 脱离源文件再退回文字背景种子）。
  - **零写入外部会话接入（`pi-store.ts`）**：因 pi 自带打开操作会改写旧格式或补写文件，列出与预览在启用 `cliStore` 时由 Latch 直接以 `O_NOFOLLOW` 只读解析 `PI_CODING_AGENT_SESSION_DIR`、全局 `sessionDir` 或 `~/.pi/agent/sessions/--<编码>--/` 下本人普通 v3 `.jsonl`（不建目录、不改 `mtime`，上限 2,000 目录 / 5,000 文件，核对头 `cwd` 与 `id`，预览上限 64 MiB 沿 `parentId` 抽取当前分支文字与工具状态，附 `useUnknown`），直到接入后发首轮才调 `switch_session`。
  - **「设置 › 扩展」插件列**：按 `get_commands` 的 `sourceInfo` 聚合扩展包/目录尾段或文件名（剔除 Latch 私有权限扩展与 pi 内置扩展，同名跨源项省略并标不完整，上限 200 项，绝不外泄完整路径）。

## OpenCode 的服务接口

`wires/opencode.ts`（`>= 2.2.6` 直连；`< 2.2.6` 或参数含 `acp` 的定义走后备 `opencode acp` 与版本 7 的 `opencodeAcpProfile`）在定义参数后追加 `serve --stdio --hostname 127.0.0.1 --port 0 --print-logs --log-level warn`，单进程单会话槽位，将 ACP 调用翻译为 OpenCode 本地 HTTP API 与 `/api/event` SSE 事件流（对齐 OpenCode 2.2.6 `/openapi.json` 与官方 ACP 客户端转换逻辑，会话 ID `ses_…`、模式与选项完全互通，可无缝恢复 `opencode acp` 创建的会话）：

- **`--stdio` 口令隔离与子进程环境擦除**：进程随机选回环端口并在 stdout 输出单行 `{"url":"http://127.0.0.1:<port>"}`，线调 `GET /api/info` 核实 `pid` 确为该子进程且版本为 2.x 中的 `>= 2.2.6`（不符回 409 `harness-version-unsupported` 提示升级或改用 `opencode acp`）。每进程生成随机口令注入 `OPENCODE_PASSWORD` 与 `OPENCODE_SERVER_PASSWORD`（剥离定义同名变量，请求走 HTTP Basic `opencode:<口令>`，输出先剥口令再脱敏）。为防 2.2.6 `shell` 工具把服务环境传给命令，线在进程临时目录写出 0600 私有插件 `latch-opencode-server/index.ts` 经 `OPENCODE_CONFIG_CONTENT.plugins` 在 `shell` `create.before` 清空口令变量（网关模式下同步清空 `LMG_TOKEN`），并在向 `PUT /api/experimental/mcp/:name` 注册 MCP 时显式置空口令变量。
- **`OPENCODE_CONFIG_CONTENT` 权限规则、求值顺序与完整性硬门禁**：
  - **四档主 Agent 规则**：全局与 `build`、`plan` 均设为除只读/glob/grep/list 外一律 `ask`、跨目录 `external_directory: 'ask'`（覆盖 2.x 默认放行）、禁读 `.env`/`.env.*`；`plan` 另设 `edit: 'deny'`、`bash: 'deny'`、`subagent: 'deny'`；`auto-edit` 放行 `edit` 其余 `ask`；`yolo` 全放行。子 Agent 先写 `task: 'deny'` 再写 `subagent: 'ask'`（使不答子会话权限的 1.x 保持禁用，而把 `task` 归一化为 `subagent` 的 2.x 按后写生效变为启动前询问）。
  - **最后匹配求值与例外提示**：2.2.6 按「托管策略 → 全局配置 → `OPENCODE_CONFIG` → 向上 `opencode.json*`/`.opencode` → `OPENCODE_CONFIG_CONTENT` → 系统托管设置」顺序以**最后匹配**求值，因此用户全局与项目放行规则均被 Latch 的 `* ask` 盖住；仍能越过询问的仅有系统托管设置、`.opencode` 自定义新 Agent（按更宽模式对待）、插件 `permission.evaluate` 钩子（`.opencode` 启动还会自动装依赖跑代码），以及用户在 OpenCode 界面点过 Always 存入数据库的项目级规则——直连在开/恢复会话时只读 `GET /api/permission/saved` 列出至多 20 条 `SessionPermission.inEffect`（「总是允许 · 动作 资源」），走模型网关时另读 `/api/agent` 提示钉了外部厂商模型的隐藏子 Agent（如 `compaction`/`title`）。
  - **启动前配置自检（`latchConfig`）**：因 2.2.6 遇非法 JSON 配置仅打警告并退回内置全放行 `* allow`，直连在启动前强制校验最终合成的 `OPENCODE_CONFIG_CONTENT` 确为合法 JSON 对象且全局与四档 Agent 的 `permission` 字段与 profile 完全一致，否则拒绝启动。
- **停机前中断与崩溃残留 `claim` 清理**：OpenCode 2.x 因服务关闭而中断的顶层会话会保留 `claim`，导致用户自己启动的 `opencode serve --service` 后台自动续跑该会话。因此线停进程前先对在途会话发 `POST …/interrupt`（等 2 秒）；若因强杀或 Host 崩溃遗留了 `time.busy > time.idle`、收件箱为空且无暂存撤销的 Latch 自建会话，下次 `session/resume` 时自动调无副作用的 `DELETE …/revert`（限 3 秒读回 `idle`）唤醒空跑一次安全释放 `claim`（外部接入与预览会话绝不唤醒）。2.7.0 起该请求不再唤醒空闲会话（0.5 秒内 `time.busy` 不变即不再等），`claim` 随下一轮结束释放；用户自己的后台服务若在 Latch 的一轮运行期间启动或更新重启，会按用户自己的 OpenCode 设置再运行一遍该会话，不经 Latch 审批、Latch 也停不了，轮次结束时凭 `time.busy` 晚于本进程开始 1 秒以上在时间线警告。`/api/event` 意外断开时线立即终止服务进程。
- **轮次、运行中追加核销、子会话保活与外部接入**：
  - 轮次发 `POST /api/session/:id/prompt`（`delivery: steer`，内部上下文先发 `/synthetic`；`/compact`、`/rename` 与清单里的命令各走自己的接口），见匹配消息 ID 的 `session.inbox.delivered` 算开始、`session.execution.*` 算结束；运行中追加先查 `/api/session/active`，在途时以 `delivery: steer, resume: false` 投递，轮末或取消时对未确认条目调 `DELETE …/inbox/:id` 并查 `/api/session/:id/message` 历史——**仅正文与随附上下文双双确认撤回才回 `promptRequired` 交 Host 重排，否则保结果未知**。停止后 2 秒服务端已不认得这一轮（不在 `/api/session/active`）就按已停止收尾，进程保留；对已撤下的审批作答得到 404 时，那次允许从命令行上取下（审计保留）；一步的用量全为零时不当作上下文读数。
  - 直连相对 `opencode acp` 的增强：目录命令（如 `/review`）的完整输出留在本轮展示；跨轮跟踪同进程（及恢复反查）的已核实父链子会话，父轮结束后由 `hasActiveSubagent` 保活继续转发后台子会话正文、工具、权限请求（`permission.asked` → `/permission/:id/reply`，他处已答 `permission.replied` 发 `$/cancel_request` 撤卡；`form.created` 转提问卡）与终态；取消一直等服务真实结束事件而不像适配器 5 秒硬弃；文件编辑仅取补丁片段而不读磁盘全文；shell `metadata.output` 按 80 ms 推送完整行并单独展示 `metadata.exit`。
  - **2.x 历史会话接入**：`HistoryImportRule` 要求 2.x；因 OpenCode 会持久化 `additionalDirectories` 而 Latch 不向其授予附加目录，列表与加载前二次校验均剔除带附加目录授权的会话（仅统计主文件夹内被隐去的数量 `withheld`），预览标注无跨进程写锁 `useUnknown`。

- **命令的定义与询问**：清单（`GET /api/command`）只有名称和说明。线另读 `GET /api/config` 与命令文件夹里的 Markdown，找出命令切换的 Agent、模型与模板里的 shell。含 shell 的命令在提示排队之前就会运行，OpenCode 的任何规则都不询问，所以每次发送都由 Latch 先列出这些命令请人允许，各权限档相同；定义读不到或过大时也先询问。命令换用更宽的 Agent 时这一轮会被取消，需要先在权限菜单里换档。
- **目标与自己开始的轮次**：`/goal` 是 OpenCode 自带的插件，状态取自 `POST /api/rpc/opencode.goal/get` 与 `rpc.opencode.goal.changed`；同一目标的各轮合为一轮运行，停止时一并暂停目标，暂停与清除在运行中立即生效。后台任务的通知也会让它自己开始一轮（`background`、`goal` 或 `other`），不接受就中断。
- **人自己的定时任务**：直连在 `OPENCODE_CONFIG_CONTENT` 里写入 `automations: false`，Latch 启动的服务不会执行人在 OpenCode 里建立的定时任务；`opencode acp` 后备路线没有关闭。
- **步骤、花费与技能**：`todowrite` 投影为步骤清单，花费按会话与全部子会话累计，技能取自 `GET /api/skill`。
- **步骤以外的用量**：`session.usage.updated` 报告会话的累计令牌（步骤、标题、压缩与 `generate` 合计，不分来源；带来源的 `session.usage.recorded` 不在 `/api/event` 里）。线从累计里减去已按步骤计入的部分，余下的并入本轮用量，不计入上下文读数；每次发提示前先读一次会话累计，别的 OpenCode 进程用掉的不算进来。标题在一轮结束后才写完时计入下一轮，之后没有下一轮就不计。子会话步骤以外的令牌尚未计入（尚未实现）。
- **模型目录刷新**：`provider.updated`、`model.updated`、`agent.updated`、`command.updated` 与 `skill.updated` 都让所在目录重读目录并更新会话选项。
- **会话换目录**：`session.moved` 表示同一个会话 ID 换到了另一个目录与项目，与换成另一个会话 ID 的「会话转移」不同。Latch 自己不移动会话；跟随其他客户端的移动尚未实现，移走的会话下次恢复时因目录不符而被拒绝。

## 旧定义改为直连

Claude Agent 与 OpenCode 早期预设保存为适配器命令（`claude-agent-acp`、`opencode acp`）。Host 启动时（获准运行用户程序后、挂载 Harness 前）扫描已启用定义：

- **仅迁移未改动的原样预设**：命令与参数同旧默认完全一致、无环境变量，且本机已安装对应直连程序并满足最低版本（`claude >= 2.1.322`、`opencode >= 2.2.6`）时，先写 `agent.defined` 审计（actor 为 Host），再将定义更新为直连命令并记录 `migratedFrom`（此后用户在设置页主动保存的定义带 `routeKept`，Host 永不再改）。
- **双指纹无缝续聊**：运行时发现旧会话 `launchHash` 与新定义不符时，用 `migratedFrom` 按当前项目配置、附加文件夹、模型路线与模式重算一次旧指纹；若精确吻合则原地升级会话指纹并在直连线上按同一原生会话 ID 恢复（项目配置或其他条件发生过变化的仍照常拒绝）。

## 通知与压缩

时间线内的系统通知、压缩、重试与轮次错误均以**实际上报进程的执行账号**署名（中途换号后新行用新账号名，历史行保留原署名）：

- **通知（`notice`）、重试（`readRetry`）与更新归一化（`normalizeUpdate`）**：`notice` 按 `severity` 生成独立系统提示行且不改轮次状态，正文还在写时等这一段写完再放，错误立即显示；`readRetry` 读出 Harness 对模型服务的重试（OpenCode 的 `_meta["opencode/retry"]`、Claude 直连线路的 `api_retry`），显示为一行原地更新的脱敏（原因 ≤ 300 字）系统行，随下一次输出或本轮结束消失，其后已有别的行时留在原处；无人值守的一轮（定时、另一个 Agent 派来的）连续重试 10 分钟没有输出就带原因停止，用户自己的轮次不设限；`normalizeUpdate` 仅做无损对齐（提取 Qwen `_meta.toolName`、剥离 OpenCode 推理分片独立 ID 使思考归入所属回复、`kind: 'other'` 用标题命名）。
- **压缩行折叠与 32 条窗口分段记录**：`compaction_update` / `compaction_summary_chunk` 按 `compactionId` 原位更新状态与摘要（压缩失败不令轮次失败；Codex 因上下文仍超阈值而在连续多轮开头重复触发的无摘要自动成功压缩经 `collapseCompactions` 折叠为带次数的一行，`TaskDetail` 另保留最近 32 条结构化窗口与压缩分段事件供上下文统计面板计算跨轮 `delta`）。

### 用量

自有登录按本轮实际收到的累计费用减去开轮前的同币种基线，确认从零开始的首轮可以直接使用报告值。明确报告的零增量记为已计价。当轮没有报告、缺少可用基线、币种变化或累计金额回退时，轮次费用留空。历史流水不追补。

各线路上报的 `usage` 按 profile 的 `usageScope`（`turn` 单轮增量 / `session` 会话累计求差 / `none` 不采信）与 `inputExcludesCache`（输入未含缓存读写时加回 `inputTokens`）折算写入用户消息 `TurnStats.usage`，非网关轮次同步记入自有登录用量流水：

| Harness | 令牌与花费来源 | `usageScope` | 缓存输入折算 |
| --- | --- | --- | --- |
| Codex 直连 | `thread/tokenUsage/updated` 的 `total`（经 `_latch_tokens` 实时推送，附纯文本/推理调用的流式输出与耗时） | `session` | `cachedInputTokens` 已含在输入内 |
| pi | 每轮 `agent_settled` 后 `get_session_stats` 的 `tokens` 与花费 | `session` | 输入不含 `cacheRead`/`cacheWrite`，自动加回 |
| Claude Agent、OpenCode、Antigravity | `PromptResponse.usage`（Claude 直连多步轮次先按顶层 `assistant` ID 去重实时推送、轮末以最终结果覆盖；OpenCode 直连含子会话步骤，以及主会话的标题与压缩） | `turn` | 输入不含缓存，自动加回 |
| Grok Build | `PromptResponse._meta.usage`（`turnUsage`） | `turn` | 已含在输入内 |
| Qwen Code | 已发出轮次内每次模型调用（含子 Agent）后空文本 `agent_message_chunk._meta.usage` 累加（历史重放忽略） | `turn` | 已含；任一步缺缓存字段则整轮省略缓存细分 |
| Cursor（SDK 路线） | `RunResult.usage`（或 `run.usage`）；花费由 `agent.getUsage()` `cost.chargedCents` 经 `usage_update` 异步补报 | `turn` | 原样保留，缓存读写另列 |
| DeepSeek Harness | 会话私有的 `latch-activity` 插件逐次报告每次模型调用（含子 Agent），本轮累加；插件没有报到的版本由 Host 只读解析会话日志（[见账号与网关](accounts-and-gateway.md#deepseek-harness-的会话日志)），仅入轮次流水 | `turn` | 输入不含缓存，自动加回 |
| GitHub Copilot | 会话事件 `assistant.usage` 逐次报告每次模型调用（含子 Agent），本轮累加 | `turn` | 已含在输入内 |
| goose | 协议不报本轮 token（`usageScope: 'none'`）；非网关自有登录轮次结束后 1 秒由 Host 只读读取 `sessions.db` `usage_ledger` | 仅入轮次流水 | `Usage` 已含 |
| OMP、Mistral Vibe | `PromptResponse.usage`（按源码核对） | `turn` | OMP 输入不含缓存，自动加回；Vibe 原样 |
| Hermes | `PromptResponse.usage` 的会话累计（按源码核对） | `session` | 输入不含缓存，自动加回 |
| 其余预设 | 报告的含义未核对，或只含最后一次模型调用（`usageScope: 'none'`），不记录 | — | — |
