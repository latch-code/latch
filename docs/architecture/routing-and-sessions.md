---
description: HarnessHub 多驱动会话路由、看板分组与本地交付事实、待办与提议及讨论投递、Standard 执行循环、审批与取消、会话搜索与批处理、提示模板、会话分叉与旁问、排队输入、Agent 提问及配置修改回执。
sources:
  - apps/host/src/hub.ts
  - apps/host/src/harness-trust.ts
  - apps/host/src/session-meta.ts
  - apps/host/src/session-lifecycle.ts
  - apps/host/src/session-routes.ts
  - apps/host/src/tool-gateway.ts
  - apps/host/src/mcp-remote.ts
  - apps/host/src/mcp-oauth.ts
  - apps/host/src/harness-updates.ts
  - apps/host/src/acp-registry.ts
  - apps/host/src/board.ts
  - apps/host/src/workbench-delivery.ts
  - apps/host/src/work-items.ts
  - apps/host/src/work-threads.ts
  - apps/host/src/search.ts
  - apps/host/src/prompt-templates.ts
  - apps/host/src/forks.ts
  - apps/host/src/side-questions.ts
  - apps/host/src/prompt-queues.ts
  - apps/host/src/questions.ts
  - apps/host/src/async-questions.ts
  - apps/host/src/agent-dispatch.ts
  - apps/host/src/agent-batches.ts
  - apps/host/src/agent-relay.ts
  - apps/host/src/config-requests.ts
  - apps/host/src/routes/work-items.ts
  - apps/host/src/routes/work-proposals.ts
  - apps/host/src/routes/work-threads.ts
  - packages/core/src/runtime.ts
  - packages/protocol/src/board.ts
  - packages/protocol/src/work-items.ts
  - packages/protocol/src/work-proposals.ts
  - packages/protocol/src/decision.ts
---
# Harness 路由、看板待办与会话交互

本篇描述 `HarnessHub` 如何统一调度内置 `standard` 与外部 ACP / 插件驱动，以及看板分组、待办与提议、审批与取消、分叉、排队输入、Agent 提问与配置修改回执的状态机规则。

## Harness 与会话路由

- **启动挂载与无界面预设自动绑定。** Host 启动时始终挂载内置 `standard` 及所有已启用的 ACP Agent 与 `--plugin` Harness。无界面 Host（`headless: true`）另探测 `PATH` 上的官方 `AGENT_PRESETS`，对未在 `presetBindings` 留有移除墓碑的预设自动绑定并写 `agent.defined`（`stepup: 'preset'`）审计，绝不自动绑定自定义命令。默认 Harness 按 `--harness <id>` → 已保存且就绪的默认项 → `standard` 回退。
- **`HarnessHub` 路由与故障隔离。** `HarnessHub` 对外暴露单一 `Bridge`：
  - **全局唯一 ID**：会话与审批 ID 原样透传（> 256 字符无法写入 `sessions-meta.json`）；新建 ID 冲突返回 502 `session-id-collision`，审批 ID 跨驱动冲突拒绝路由。
  - **后台会话归属**。审查、聊天室和项目协调会话可能在创建回执到达前就发出更新。Host 在广播首次更新前标明所属审查、聊天室或项目，让侧栏、搜索和引用权限从第一条更新起就能识别它们。仅本次创建的驱动首次报出的新 ID 可提前绑定，已有会话、其他驱动和创建结束后的迟到通知不继承这次归属。
  - **按需轻量读取**：无需消息正文的调用走 `detailHead`，只需局部行的走 `detailRows`（搜索、附件核对与资料库均不拉完整详情）。
  - **信任分级与字段隔离**：`trustOf` 将内置受控驱动标为 L1，ACP 与插件驱动固定标 L3（驱动只能往低报）。`harnessId` 由 Hub 消费；自备模型的驱动选用 Latch 模型服务时由 Host 经 `pairRoute` 重算 `modelRoute` 并按进程签发 `lmg1.` 网关凭据。单驱动列表故障不拖垮全局快照。
  - **热卸载保护**：启停插件或修改 Agent 启动命令/参数前先卸载旧 Driver，存在运行中或待审批会话时拒 409 `harness-busy`；仅改显示名称就地更新不中断会话。
- **工具网关、远程 MCP、更新检查与第三方工具信任。**
  - **工具网关与 `lbt1.`**：ACP 驱动获 `0700` `tools/gateway.sock`（`0600`）转发浏览器工具与 `latch-mcp`，每次打开或恢复会话签发读后即删的 `0600` `lbt1.` 令牌文件（非设备凭据，仅限运行中回合调用，L3 中 R2 一律拒绝）。
  - **远程 MCP 与固定源出站**：远程 MCP 仅由 Host 按已确认的源与路径连接、禁重定向、头与令牌不出 Host（[MCP.md](../MCP.md#远程地址)）。Harness 版本检查（仅向 npm、Homebrew、pi 与 Antigravity 四个固定 HTTPS 源发无标识无重定向 GET）、官方 ACP 注册表（`GET /link/api/acp-registry?refresh=1` 仅拉固定 CDN 快照并清洗为裸命令，绝不自动跑 `npx`/`uvx`）与官方插件目录/npm 插件仓库均走注入的出站策略。
  - **第三方插件工具放宽（`pluginToolTrust`）**：第三方插件工具默认兜底 R2；人可在本机经 `policy.change` 确认将单个工具放宽为 `session`（R1）或 `auto`（R0）（先写 `policy.changed`；收紧与重置允许远程 `admin` 免确认执行，卸载插件自动清除），放宽后调用仍保留预览并标记会话已读外部内容。
- **会话元数据与生命周期事件（`session-lifecycle.ts`）。** 标题、置顶、归档、标签、优先级与看板记号统一存于 `sessions-meta.json`（丢弃驱动自报标签/看板字段）；删除接入会话仅在当次显式传 `?original=1` 且先写 `history.original.deleted` 时才连同原 CLI 会话删除。每次运行分配新 `runId`；Hub 向内部模块有序广播 `runStarted`（首条提示发出前等待 `trackFiles`，最多 15s；监听器都收到后 Agent 进程即可先启动）、`runSettled`（运行与审批均结束后触发一次）、`sessionArchived` / `sessionDeleted` 与 `hostStopping`（最多等 3s，监听器异常只记脱敏日志不阻断主流程）。

- **大项目的文件记录。** 在读完可能被改动的文件后即可发送本轮提示。下一轮仍要等上轮的记录结算。小文件先按内容去重，最后一批达到 1,024 个新对象时按哈希目录分给两个线程写入。两个线程共用原截止时间与进程内的两个名额，卡住未退出的线程仍占名额。第二个线程无法启动时沿用原线程，空闲 3 秒即释放。写入失败的文件标记为跳过，不能据此恢复内容。

### 看板的组

每个会话的 `TaskSummary.board`（`group`、`reason`、`settle`、`card`）仅由 `board.ts` 的纯函数 `boardPlace` 在 `hub.present()` 统一推导（与前端 `waitKindOf` 共享测试向量 `packages/testkit/vectors/board-v1.json`），自上而下首条命中：

| 优先级 | 命中条件 | 分组 | `reason` |
| --- | --- | --- | --- |
| 1–3 | 运行中且未在停止：等待审批、等待回答提问，或未识别请求后静默 | `attention` | `approval` / `question` / `unrecognized` |
| 4 | 已停止运行，最近一轮存在结果未知且当前 `settle` 未被核对 | `attention` | `unknown` |
| 5 | 已停止运行，结局为 `failed` 且当前 `settle` 未被打开（已删 Agent 的普通聊天跳过） | `attention` | `failed` |
| 6 | 运行中（含暂时静默或正在停止） | `running` | — |
| 7 | 已绑定 PR 最近一次读取为已合并或已关闭 | `done` | — |
| 8 | 本地交付事实为真且归属本会话，或已绑定 PR 仍开启/未读 | `deliver` | — |
| 9 | 其余空闲会话 | `done` | — |

- **阅读与核对记号（`POST /tasks/:id/attend`）。** 绑定当前结算标识 `settle`（不符报 409 `attend-stale`）：`opened` 仅需 `view` 不写审计；`checked` 需 `run` 并先写 `task.unknown.checked`（仅改变看板位置，不替各写请求结清结果未知）。
- **本地交付事实（`BoardDelivery`）。** 仅驻内存，在回合结算、Git 交付操作、`workbench/delivery` 请求及启动 2s 后（限最近 7 天最多 48 个空闲目录）经受限 Git 只读检查本地工作区与分支（不调 `gh`、不联网）。多会话共用同一目录时，改动只归属 `TurnChanges` 中最近实际改过文件的单个会话（纯手工改动无会话认领；私有会话只与私有会话竞争归属，不泄露至普通视图）。

### 待办

- `roomSource` 指向原聊天室和消息，保存前重新核对项目、发言与访问权限。来源待办只对有对应权限的设备可见。项目记忆、待办和单次执行仍有各自的生命周期。
- 项目工作台的 `POST /work/items/:id/review` 绑定待办及讨论的修订、全部成员、各自最新回复与当前运行版本。有行级反馈时，来源还须携带快照的 `notesRevision`。待发送、已发送和 Agent 称已修的反馈都待人复核。还有排队消息、阻塞提问、待审批，或正在生成结果时不可验收。成员、反馈或结果变化后需重新核对。验收成功同一笔写入关闭时间和 `reviewed`，请求号重试取同一回执。重新打开清掉验收标识。看板手动完成沿用原入口。验收不会执行 Git 操作。
- 关联本期项目决定的待办通过 `GET /work/items/:id/proof?projectId=…` 核对候选补丁。执行会话的当前轮次须在决定生效后带上完整编号和原文（如 `[D-01] 保留草稿`），且独立审查能读到。只有同一待办明确退回、执行人和决定未变、紧接上个退回轮次且当前上下文首轮仍可见决定时，返工才可继承该决定。证据记录 `inheritedFrom` 指向原退回版本。历史中的其他对话不能为本轮作证。Host 以当前决定、目标、轮次与答复摘要计算版本指纹，复用独立审查子会话。只有审查人与执行者不同、证据匹配本次指纹、没有待修复或待回答事项、审查结论明确以 `[PASS]` 附具体验证依据，且记录的文件散列仍一致，才能由人最终核对。该结论来自审查人，不能替代真实测试输出。
- `POST /work/items/:id/rework` 带退回原因与原版本指纹，在同一笔待办事务中封存旧证据。需由人另行发起修改和补证。验收时 `/review` 重新核对当前证据并冻结项目目标、决定、执行轮次、审查来源、验收设备和时间。重新打开保留历史回执，旧版本的核查不再计入新版本。看板手动完成不会生成验收回执。

待办（`work/items.json`，`0700` 目录 / `0600` strict 文件，单设备可读上限 2,000 条 / 全库 4,000 条，每条可挂 0–16 个代码会话）仅由人新建、编辑、开始、关联与关闭；Agent 只能提议。

- **分组推导（`workItemPlace`）。** 按序匹配：① 已标完成（`closedAt`）→ `done`；② 任一成员或讨论投递待处理 → `attention`（讨论命中时附 `postId`）；③ 无关联会话 → `todo`；④ 任一成员 `running` → `running`；⑤ 任一成员 `deliver` → `deliver`；⑥ 所有成员均可读且绑定 PR 均已合并 → `done`；⑦ 其余已结算未关单 → `deliver`（`reason: 'settled'`）。
- **写操作乐观锁、幂等开始与权限收窄（`routes/work-items.ts`）。**
  - `POST /work/items`（及无回包核对接口 `POST /work/items/retry-create`）按 `(deviceId, requestId)` 保存 7 天创建回执（异参 409 `request-conflict`，过期 409 `item-create-unconfirmed`）；`PATCH`、`DELETE` 与 `POST …/start` 均强制校验 `baseRevision`（不符 409 `item-changed`，已挂会话后禁改 `prompt` 409 `item-started`）并受 `classC` 限速保护。
  - `POST /work/items/:id/start` 复用 `startPersonSession`：先写 `work.item.started`（失败 503 不启动），持久化待开始回执（期间锁死待办启动参数与删除 409 `item-starting`），以 `(deviceId, itemId, requestId)` 派生确定性 UUID 启动会话再原子写入成员关系（待办在建出后已满或被删则返回 `outside: 'item-full' | 'item-gone'` 让会话独立成卡）。
  - **跨设备范围污染防护**：`startScope` 与 `titleScope` 单向记录修改过启动参数或标题的最窄设备 `dataScope`（提议转来固定为 `work`）；非 `all` 时启动自动带 `withoutPrivateContext`、讨论投递剥离模拟器输入授权，防止低权限设备写入的提示词诱导出私有上下文。一旦关联任一私有会话，待办永久升级为 `private`（对非 `all` 设备隐藏并答 404 `item-not-found`，后续派生新会话均继承 `privateFrom`）。

### Agent 的提议

支持 `canPropose`（内置 Standard 或接入 `latch-skills` 的 ACP Harness；插件页面会话与旧助手会话禁用）的会话提供 `propose_todo`、`propose_todos`（2–8 条成组）与 `propose_card`（仅改标题、标签、备注，严禁提议优先级）。

- **校验、配额与外部标记。** 记录存于 `work/items.json` 的 `proposals`（最多 512 条，每轮 ≤ 4 条、单会话待处理 ≤ 16 条、全 Host 待处理 ≤ 64 条、单会话累计提议 ≤ 32 次；含控制字符 400 `proposal-invalid`，疑似密钥在审计前拒 422 `proposal-secret`）。ACP 看板工具通过会话目录 `answers.jsonl` 同步等待 Host 裁决（最多 15s）后再回复模型。凡当轮或上下文接触过外部内容、定时运行、含外部资料记忆或源自 `outsideStart` 会话的提议均标 `external`（整组连带标外部，接受成待办后固定 `from.external: true`，「全部开始」自动跳过且启动会话续标 `outsideStart`）。
- **接受与拒绝（`routes/work-proposals.ts`）。** 接受先写 `work.proposal.decided`（`accepted`）与 `work.item.changed`（`created`），按 `baseRevision` 与 7 天请求回执原子生成 `startScope: 'work'` 的未开始待办（或更新目标卡元数据）；「不要」（`dismiss`）容忍审计失败；`POST /tasks/:id/team` 可直接将本会话待办提议接纳并启动为团队。

### 待办的讨论

每条待办拥有独立讨论文件 `work/threads/<itemId>.json`（`0700`/`0600` strict，上限 500 条，随待办删除清理；损坏待办主文件缺失时不误删讨论）。

- **单向人工发起与防冒充双层引用。** 仅人可调用 `POST /work/items/:id/posts` 发言并可选投递给该待办下的一个空闲会话或某位「我的 Agent」的已启动主对话（`@` Agent 前先将该待办永久升为 `private` 并校验 `dataScope: 'all'`，先写 `work.item.posted` 再落盘 `unknown` 状态并调用 `sendPrompt` 投递，回复仅在 `GET …/reply` 读取时按 `turnId` 动态截取而不写回讨论，杜绝 `@` 循环唤醒）。附带的讨论上下文将换行归一化后置于双层引用（标签在 `> `、正文在 `> > `，且不带可能由窄权限设备命名的会话标题/Agent 名；非私有目标自动剥离所有 Agent 发言与私有回复），使模型输出无法伪造顶层「我：」标签，并在目标会话标记 `outsideContent`。

## Standard 的会话与运行

- **`chat` 与 `agent` 双模式。** `chat` 模式不暴露任何工具（模型擅自调工具直接判该轮失败、零副作用）；`agent` 模式执行「模型流式输出（必须以 `finish` 正常收尾，截断流绝不派发调用）→ 风险分级 → 必要审批 → 串行执行 → 结果回填」循环（单次响应最多 128 个调用，可选 `RuntimeOptions.maxSteps` 限制总步数）。
- **模型、文件夹与计时。** 模型须在对应服务启用列表中，失败绝不退回演示模型；运行时以 `projects()` 实时复核登记真实路径，文件工具（`list_files` / `read_file` / `write_file`）仅接相对指定 `folder` ID 的相对路径且不回绝对路径。推理思考不回传历史（签名/加密推理仅在同轮工具循环内原样带回），等待审批耗时不计入运行用时。

## 审批与取消

- **串行裁决与选项约束。** 同一审批多端竞争串行生效（已决返回 409 `approval-settled` 并附 `decidedBy`；同设备同 `requestId` 幂等重放）。Standard R1 支持「允许一次 / 本会话始终允许（`allowedTools`）/ 拒绝」；R2 与 L3 询问严禁「始终允许」（403 `approval-always-unavailable`），L3 持久授权选项亦隐藏（400 `approval-option-hidden`）。裁决前复核设备当前 scope 与项目文件夹未变，先写 `approval.decided`（R2 含 `previewHash`）再交驱动记录 `ToolDetail.decision`（仅记 `this-mac` / `other-device` 或无人的 `expired` / `cancelled`，不含设备名）。
- **拒绝附言（`rejectionNote`）与模型自决（`judged` / `blocked`）。** 仅对声明 `capabilities.permission.rejectionNote` 的驱动（Standard 与 Claude SDK 直连）允许在拒绝时附 ≤ 500 字经 `escapeSecurityText` 校验的 `note`；因附言会进入模型上下文，审计前后均须额外核验 `run` 与私有会话权限（纯 `view` 设备仍可无附言拒绝）。Harness 自身模型代决记 `ToolDetail.judged` 并逐条写 `task.tool.judged` 审计；运行前规则拦截记 `ToolDetail.blocked`。
- **精确取消与 7 天会话回执。** `POST /tasks/:id/cancel { requestId?, runId? }` 沿 `AbortSignal` 通知执行端并**等待真实结算后才确认返回**（指定 `runId` 已结束时答 `ended` 不误停新轮，同 `requestId` 换 `runId` 报 409 `request-conflict`）。审批与取消回执持久化于 `sessions-meta.json`（保留 7 天，单设备 1 万 / 全局 10 万条）。

## 会话搜索与批处理

- **全文检索（`POST /link/api/search`）。** 需 `view`，查询词不进 URL、日志或磁盘索引；仅在 1 秒预算内搜索可见会话（含已归档）的用户与助手正文（不搜工具入参、输出与思考），空闲会话按更新时间在内存有界缓存（≤ 500 会话 / 2,000 万字符），最多返回 30 条片段，超预算标 `truncated`。
- **批量归档与删除（`POST /link/api/tasks/batch`）。** 需 `run`，单批最多 100 个 ID，逐项执行单会话同等守卫（含打开终端拦截）并在每次异步等待后复核设备授权，部分失败不回滚已成功项。

## 提示模板

`prompt-templates.json`（最多 200 条，作用域为全局、指定项目或指定 Agent）写盘成功后才更新内存并以 `promptTemplatesVersion` 通知刷新。`GET /prompts` 需 `view`，`PUT / DELETE /prompts/:id` 需 `admin` 且天然幂等；选中模板仅替换输入框文本，不改权限、不自动发送。

## 会话分叉

- **已结算轮分叉（`forkOf`）与首条重编（`editOf`）。** `POST /tasks` 需同时具备新会话 `run` 与来源会话 `view`：只允许从已结算轮次分叉（若分叉点前清空过上下文则从最近一次清空算起），由 Host 的 `forks.ts` 生成上限 20 万 UTF-16 字符的背景种子（保留用户与助手原文、工具单行状态与头尾截断摘要、改动路径与附件名，不带隐藏推理与工具入参，超长从中间截断保留首条诉求，末尾声明外部输出非指令；来源含工具输出或外部起点时新会话标 `outsideStart`，来源私有时继承私有）。
- **Code 内旁问我的 Agent（`side-questions`）与旁支提问。** `POST /tasks/:id/side-questions`（需 `view` + `run` + `all`，仅发起设备可读）按 UTF-16 偏移与文件/消息修订核对选中片段，借用所选 Standard Agent 的模型与指令作无工具、无记忆、无历史的单轮回答。旁支提问（命令面板，内置 Harness 里也可输入 `/btw`）用 `POST /tasks` 从末轮已结算回复开一个同 Harness 只对话分叉，关闭或采纳后自动取消并归档。
- **原生分叉与跨 Harness 接续（`moved` / `brief` / `instead`）。** 声明 `capabilities.fork: 'native'` 的驱动（pi、Codex、带 `cliStore` 的 Claude 直连）在同驱动同目录分叉时直接派生原生历史（免发文本种子，标 `nativeFork`）。OpenCode 直连与[有分叉方法的 ACP Harness](../harnesses/commands-and-turns.md#各家的命令与私有方法)在开新会话时才知道能否原生分叉：能则同样免发种子，拒绝或做不到时带文字记录开始并写明原因。跨 Harness 切换传 `moved: true`（可选先在原会话生成 ≤ 1500 字无工具六项交接说明并以 `brief: true` 仅带该说明）；若后续切回 `moved` 链（≤ 8 段，逐段核验可见性）上曾用过的支持原生分叉的驱动，Host 以 `instead` 仅补发离开该驱动后的增量对话即可无缝续接原原生会话。

## 排队输入

- **队列编辑、调序、一键恢复与批量清理（`queues.json`）。** 运行中 `POST /tasks/:id/prompt` 带 `queue: true` 返回 202 入队（可见上限 1,000 项，回执上限单设备 1 万 / 全局 10 万项，strict `0600` 存储）。支持按 `contentRevision` 乐观锁编辑正文与附件（本机 `host.sock` 可受控预览同会话可编辑排队项中他端上传的非敏感图片而不转移草稿所有权）、按 `{ baseRevision, baseOrder, order }` 全量核对调序（409 `queue-order`），以及用 `POST …/queue/:itemId/steer { runId, contentRevision }` 将可追加项注入指定运行轮次；`POST …/queue/:itemId/interrupt`（同一请求体）先按普通取消停下指名的当前轮次，真正结算后只发这一项，其余仍暂停：轮次已换拒 `queue-run-changed`，强制结束或留下未知结果拒 `queue-run-unsettled` 且该项留在队列（均 409）。声明 `catalog.features.queueResume` 的 Host 另提供 `POST …/queue/resume`（按 `{ orderRevision, items: [{ id, contentRevision }], mode: 'arm' | 'send', runId? }` 核对队首连续 `parked` 前缀并遇 `dropped`/`uncertain`/`steer-unknown` 止步，先核验全部写作方并写 `task.prompt.resumed` 审计：`arm` 在运行中挂接指定 `runId` 转为 `waiting`（该轮恰好已正常完成则衔接派发），在空闲不传 `runId` 时仅把队列恢复为正常 `waiting` 而不立即发送，待下一轮启动后自动绑定并在其正常完成时按序派发；`send` 保留显式立即派发队首并恢复其余）与 `POST …/queue/clear`（按 `{ scope: 'all' | 'dropped', orderRevision, ids }` 批量移除，写容忍失败的 `task.prompt.cleared` 审计，且不释放 `uncertain` 项的附件占用）。
- **自动续发守卫与跨端窗口豁免。** 仅当驱动明确报告当前 `runId` 的 `runOutcome === 'completed'` 且无挂起审批时才自动派发队首；失败、取消、未知或 Host 重启一律暂停队列。归档会话把等待项暂停为「会话已归档」，发送、追加与入队均拒 `session-archived`（409），取消归档后由人手动续发。[Harness 自己接着开始的轮次](../harnesses/commands-and-turns.md#harness-自己开始的轮次)也要等它完成。入队、编辑与追加前先经 `Bridge.checkPrompt` 核对，Harness 不接受的命令当即拒绝（409 `command-refused`）；命令可以排队，但不作追加（409 `queue-steer-unavailable`）。派发前逐一复核原作者、最后编辑者（`editor`）、合著者（`coauthors`，决定模拟器输入授权）与附件上传者仍有效且持 `run` 及匹配档位权限（失权标 `dropped` 并暂停后续）；派发前先落盘 `sending`（超时或重启归为不可编辑的 `parked` 供原标识核对）。手机在入队与编辑时已核验过正文窗口后，后续自动或手动派发无需原作者维持在线阅读窗口。
- **到点发送（`sendAt`）。** 会话空闲时，`queue: true` 可带八天以内的 `sendAt`，每个会话一条（已有时 409 `queue-timed`，轮次进行中或有待批时 409 `task-running`）。它是 `queues.json` 里单独的状态 `timed`：列在最后，不参与排序，不挡其他项，Host 重启后仍等。时间过后约 30 秒，由 Host 按上面的复核发出，不算无人值守；那时若有别的轮次在进行，就转为等它结束的普通项，前面有暂停项时也暂停；安装更新期间稍后再发。人自己接着发了消息，或把对话改到别的 Harness，这一条就撤掉，改写过的则留下并暂停。停止与归档把它暂停。Host 不为它唤醒电脑：睡眠醒来后 12 小时内补发，再晚就暂停等人确认。

## Agent 提问

### 派活确认

- **三档派活权限与权限复核。** 仅 Host 处理 `start_code_session`、`start_team_preset` 与 `continue_code_session` 时可生成 `AgentQuestion.dispatch`。`DispatchPreferences.mode`（默认 `smart`）：`always` 每次均问；`smart` 在同次 Host 运行期、同设备同 Agent 同项目同配置且无常规编辑/团队/咨询/依赖时复用上次确认；`defaults` 匹配已存默认配置且未选常规编辑时免问。免问直启的交接标 `unasked: true`（`start_team_preset` 始终询问；任何档位均不赋予 Agent 提交、推送或建 PR 权限）。确认时复核发起与答题双端权限（选常规编辑要求双端均持 `approve:standard`）。
- **本人直接派活（`features.agentDirectDispatch`）。** `GET /custom-agents/:id/dispatch?projectId=` 返回当前任务卡 `review` 及其 `basis`（卡片所依据的身份、Agent 修订、目标条件，以及卡上所列选项和每个选项实际启动内容的哈希，不含任务原文），`POST` 带 `requestId`、任务、验收标准、`basis` 与所选配置，一次只派一个任务。按下即决定，只替代模型提议和卡片作答：`callCodeDispatch` 的其余核对照常，另按一条普通消息核对设备对主对话的权限（对话的审批级别、归档、切换与权限漂移、「只看不改」）。还没有主对话时，按 Agent 的设置核对新对话将使用的档位和可用状态，全部通过才[建立主对话](agents-and-teams.md#自查对话项目检索联网github-与派活闭环)，`GET` 与被拒绝的 `POST` 不建立。三档不影响本人直接派活，也不因此记为熟活。条件变化返回 409 `dispatch-stale`，不启动，同名选项换了内容也算。勾选「记住」时，交接落盘后才另写审计并修改 Agent；此前失败则 Agent 不变，原请求可直接重试；此后修改失败只记日志，任务照常。团队、追加、咨询与带待办的派活仍由 Agent 提议。
- **我的 Agent 分工批次（`agentBatches`）。** `agents/agent-batches.json` 管理同一轮提交的多任务 DAG（`additionalTasks` + `after` + `consultations`）：串行启动、按并行度并发执行；前置失败/取消/未知即阻塞下游为 `blocked`；支持批次暂停与停止（仅取消本批新建代码首轮，不碰顾问聊天）；同批自动交回按原设备与来源聊天合并送达。

### 普通提问

内置 `user-questions:ask_user` 为 R0（第三方同名工具仍为 R2），存于 strict `0600` `questions.json`（上限 128 个活跃问题）。`POST /tasks/:id/questions/:questionId/answer` 需 `run`，校验必答项与疑似凭据、绑定 `(deviceId, requestId, payloadHash)` 幂等重放，先落盘 `answering` 再交工具执行，Standard 工具结果落盘后才返回 `answered`；重启不重发未决表单。

### Codex 异步提问

Host 从当前会话原始助手消息中的 `suggestedQuestions` 生成独立答题卡，按会话与消息 ID 定位。阻塞提问和工具表单优先，之后一次展示一组异步问题。未作答不影响运行、看板或通知。一次回答开启的新轮保留同批其他题组的入口，新的普通回合、清空上下文、归档或异常结束后只显示历史记录。

回答沿用提问接口和审计，按题号核对单选与自填互斥，提交时至少答一道。整组跳过只写回执。Host 将已选编号与自填内容保存在原有 `questions.json` 的 `result` 字段，题干与选项从原消息重建；写入前按启动读取上限 128 MiB 校验。投递前落盘 `answering`，确定拒绝才允许改答。重启后须同时对上用户消息的 `requestId`、`questionReplyTo`、投递方式与正文，才能恢复回执。回执未知时不再次投递。详见[提问与回答](../streaming/turns-and-approvals.md#agent-提问与回答)。

## 附件内容与 Agent 领域

会话历史仅存附件元数据引用，私有存储、分片校验与 `0700`/`0600` 按路径交付副本规则见 [附件](security-rules.md#附件)。直接交给 Harness 或模型的图片最长边不超过 2000 像素、base64 后不超过 4.5 MiB：超限的由 `files/thumbnail.ts` 用 `sips` 缩成 JPEG 再送，会话里仍是原图；限内的逐字节原样送。缩不了时（非 macOS 或读不出），最长边 8000 像素以内且不超过 4.5 MiB 的原样送，更大的在发送前拒 413 `attachment-too-large`。我的 Agent 与团队交接见 [我的 Agent、按事件自动开始与团队协作](agents-and-teams.md)。`apps/host/src/agent-relay.ts` 预留了单消息跨多 Agent 顺序转交的纯规则（最多 3 次、中途配置变化即停、等真实结算才确认停止），当前尚未接入任何路由。

## 会话配置修改回执

`POST /tasks/:id/config` 带 `requestId` 时在 `sessions-meta.json` 持久化设备绑定的不可淘汰回执（单设备 1 万 / 全局 10 万条，损坏则 `config-corrupt` 拒绝启动，绝不存配置明文值）：

- **状态流转。** 调用驱动前先原子落盘 `pending`（失败绝不调用）；仅当调用返回且读回实际选项等于目标值并落盘后才标 `applied`；明确无效或驱动报 `configOutcome` 未改标 `failed`；超时、断线或重启遗留 `pending` 一律保持 `unknown`（绝不因当前值看似相同而臆断成功）。
- **空闲只读核对（`POST …/config-requests/:requestId/check`）。** 仅原设备以相同参数在会话空闲且无活跃子 Agent 时触发 `Bridge.readConfig`（绝不重发修改）：读到目标值结为 `applied`，读到修改前 `priorHash` 结为 `failed`，读到第三值、运行中或驱动无读回能力（如 `source: 'launch'` 或 `reseed`）则保持 `unknown` 并返回原因码，结算时写 `task.config.checked`（`refSeq` 指向原修改审计）。`models.textRecovery` 仅限同身份原模型按文本记录重开，禁止借机切换账号或服务。
