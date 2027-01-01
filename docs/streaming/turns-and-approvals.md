---
description: 消息、审批与取消：流式消息身份、工具串行结算、审批与取消幂等回执、会话设置写入门禁、分叉与从这里编辑、发送投影与确定拒绝、清空上下文、排队与运行中追加、子 Agent、提问卡、附件、时间用量与运行沉默检测。
sources:
  - packages/core/src/runtime.ts
  - packages/core/src/node-kit/timing.ts
  - packages/protocol/src/sessions.ts
  - packages/harness-acp/src/mapping.ts
  - packages/harness-acp/src/runtime.ts
  - apps/host/src/run-silence.ts
  - apps/host/src/session-meta.ts
  - apps/web/src/conversation.ts
  - apps/web/src/conversation/SideQuestion.tsx
  - apps/web/src/hooks/useSubmission.ts
  - apps/web/src/core/approvalDecision.ts
  - apps/web/src/core/cancelRequest.ts
---
# 消息、审批与取消

本文承接 [STREAMING.md](../STREAMING.md)，规定流式消息稳定身份、工具与审批结算顺序、各类写请求的幂等 `requestId` 回执与「结果未知 / 确定拒绝」边界、分叉与编辑、排队与运行中追加、子 Agent、提问卡、附件绑定、Host 时钟计量及运行真实状态。

## 消息、审批与取消

源码：[runtime.ts](../../packages/core/src/runtime.ts)、[Transcript.tsx](../../apps/web/src/components/Transcript.tsx)、[conversation.ts](../../apps/web/src/conversation.ts)、[approvalDecision.ts](../../apps/web/src/core/approvalDecision.ts)、[cancelRequest.ts](../../apps/web/src/core/cancelRequest.ts)。

内置个人聊天按当前权限档位核对发送、追加与排队派发所需审批权（已接收的同号请求仍按原回执核对；因档位变化暂发不出的排队项留在队列中）。自建 Agent 改绑其他电脑后，原 Host 在 `sessions-meta.json` 保留最近 4,096 条接收记录（原会话、设备、`requestId`、请求体 SHA-256 与接收方式，删会话即清），供原设备以相同内容重试核对。客户端经 `api.ts` 发出的请求遇到 `429 rate-limited` 且 `retryAfter <= 5s` 时自动等待并安全重试一次。撤销文件改动后的首条用户消息最前端附带给 Agent 的事实说明，消息文本即为实际发出内容。

- **消息身份稳定。** 每次模型调用在收到首字前分配固定 `liveMessageId`：流式增量只更新内存 `liveText` 与 `liveReasoning`，正常完成或截断保留时最终 assistant 消息沿用同一 ID（`TaskDetail` 绝不同时出现同 ID 的 live 消息与已提交消息；ACP 约每 2 秒落盘在途回复，Host 强退重启后沿用该 ID 固化为中断轮回复）。DOM 按 `message.id` 渲染 `data-message-id`，折叠进 `hidden="until-found"` 容器与尾轮转历史均保持同一节点 key，不破坏展开态、选区与查找锚点。
- **工具串行结算与审批位置。** 收到完整模型 `finish` 事件后先持久化助手正文与工具批次再串行执行（缺少 `finish` 视为失败，Standard 不派发未确认调用；纯 chat 模式隐藏失败的工具尝试）。工具行 ID 固定为 `tool:<callId>`，沿 `queued → awaiting-approval → running → completed/failed/cancelled` 原地演进（拒绝直接结算，不经 `running`）；崩溃中断的工具结果未知，绝不自动重放或回滚。审批卡片固定在输入框上方抽屉（带 `toolCallId` 时复用对应工具行描述与差异），Host 在异步等待前串行认领审批，重复或迟到决定一律拒绝。
- **运行标识与活动阶段。** 每次运行分配 `TaskSummary.runId`（恢复会话尚未落盘新一轮记录时摘要亦投影 `running`/`starting` 与新 `runId`，使此时点击停止能准确终止本轮）。`activity` 取 `tracking`（开始前扫描项目基线，列表摘要暂记为 `starting`/`model`）、`starting`、`model`、`tool`、`approval`、`cancelling`，`since` 仅在阶段切换时更新；携带 `harnessQueue` 时展示排队状态与名次。取消请求必须等待 Provider 与工具真实中止并落盘后才确认，网络失败绝不能显示为已取消。

### 审批决定的请求 ID 与回执

`POST /link/api/approvals/:id` 接收 `{ decision, optionId?, requestId?, note? }`。网页为每个审批的每个动作维护独立 `requestId`（`DecisionRequests`，修改拒绝附言 `note` 视为新动作、分配新 ID），同一审批同时只允许一笔决定在途：

- **项目协作回执。** 新增跟进或处理提醒、按指定计划发言、从发言创建私有待办及项目验收在发出前记下原请求号。对话框保留未经改变的请求，收到不匹配的回执后仍然保留未知状态。同一标签页刷新或离开原界面后，`agent-context/receipt` 只核对发起设备的落盘记录，无法重放原操作。会话存储按电脑、设备及权限分开，仅写入操作种类、请求号、目标标识和回应方式，排除正文、摘录及完整指令。存储不可用时只在页内保留。查不到回执、目标不匹配、失去权限或回执已过期都不能推断写入失败，用户可显式放弃核对。
- **未知重试与回执持久化。** 网络错误、15 秒超时、`408` 或未知 `5xx` 时保留原 `requestId` 原样重试（若当前设备因失权、Harness 断连或选项消失已无法重发，则卡片仅提供「核对」重读会话）；收到明确拒绝或审批已从快照消失时清除。Host 在返回 `{ accepted: true, receipt: { approvalId, decision, optionId?, at } }` 前将记录写入 `sessions-meta.json`（保留 7 天，单设备上限 1 万条、全局上限 10 万条，删会话即清；写盘失败不阻塞决定生效，留内存待下次刷盘）。同设备同 `requestId` 重发返回带 `replay: true` 的原回执，不重复执行或审计。
- **已被处理（`409 approval-settled`）。** 返回 `decidedBy`（`{ kind: 'device', self, deviceName, decision, optionKind, at }` 或会话结束/取消导致的 `{ kind: 'system' }`）：本设备此前已作同一决定（含相同 `optionKind`）视为成功，作过不同决定则提示本次未生效，其他设备处理时展示合法设备名。允许与拒绝均凭设备已有权限范围直接生效，不弹系统本机确认。

### 取消的请求 ID 与回执

`POST /link/api/tasks/:id/cancel` 接收 `{ requestId?, runId?, force? }`。客户端始终携带持久 `requestId` 与当前所见 `runId`（未知时复用同一 `requestId`，运行切换后换新 ID）：

- **指名停止与先审计后核对。** `runId` 与当前运行不符（或当前无运行）时 Host 不停止任何任务，直接返回 `outcome: 'ended'`（若正是刚结束的那一轮则附结束 `status`），页面立即解除「正在停止」并说明是本轮已结束还是新一轮已在运行。指名运行仍在进行时，Host 先写 `task.cancelled` 审计再将 `runId` 交 Driver 原子核对，确保审计间隙刚启动的新一轮绝不会被误停。
- **结算回执与强制停止。** 执行端真实结算后返回 `{ accepted: true, receipt: { sessionId, requestId?, runId?, outcome: 'stopped' | 'ended', status?, at } }` 并随 `sessions-meta.json` 持久化（同设备同 `requestId` 跨重启重发回 `replay: true`，篡改 `runId` 回 `409 request-conflict`，并发同号请求共享同一结算）。若因超时触发 `forced-stop`，回执附 `runEnd` 与 `unknownResultCount`，但不含命令文本（因原生客户端在正文窗口外亦可取消）。人不愿再等时另发一次带 `force: true` 与新 `requestId` 的停止（必须指明 `runId`），Host 原样交给 Driver 并在审计记 `forced`。
- **立即结束。** Host 声明 `forceStop` 时，网页和桌面端在停止满 5 秒后提供「立即结束」。它是另一个请求：带 `force: true`、同一 `runId` 和自己的 `requestId`，原来的停止请求照常等待答复。没有答复时同号重发。`Esc Esc` 只发普通停止。

### 预先启动

Host 声明 `sessionWarm` 时，在空闲的外部 Harness 会话里打下第一个字，网页和桌面端会发一次 `POST /tasks/:id/warm`，同一会话一分钟至多一次。不等答复，失败也不提示；聚焦、恢复草稿、归档或只读的会话都不触发。

### 会话设置的写入

权限模式、模型、思考档位与输入框扩展选项共用单会话写入门禁，结果未知时按会话保留原请求：

- 切换权限后立即发送或重发（含附件上传期间切换权限），必须等待换档确认后才发出消息；换档处理中或结果未知时暂停队列的「发送」与「引导」（仍可编辑或移除排队项）。若换档被确定拒绝，保留草稿与附件由用户决定是否继续。
- 网页和桌面在直连 Codex 的同一会话内逐项保存模型、思考和速度。每项有独立请求号，收到确认后才发下一项。尚未发送的同一设置只保留最后一次选择。改选模型时，撤下旧模型尚未发出的附加设置，已发出的值在新模型仍支持时沿用。立即发送的消息等整组确认。任何一项被拒绝或结果未知，包括在上传附件期间发生的失败，都停止后续写入，保留等候发送的草稿和附件。在它之前已确认的设置继续显示为所选值，直到重新读到会话。结果未知时暂停发送，直到回执或核对确定结果，或用户明确放弃。权限切换和网关切换沿用原有确认流程。
- 结果未知时不出红色报错横幅，仅提供「核对」（请 Host 向空闲 Agent 读回真实配置比对）、「重试同一请求」（仅取回执，不重发修改）与「放弃」（仅当前页面放下该 `requestId`）。项目目录失效的确定拒绝交项目恢复面板承接，结果未知时绝不自动转为新分叉。进程级换档在空闲时重启外部进程并恢复会话（准备期间拒绝发送与其他设置写入），运行或待审批期间记入 `TaskDetail.startChoices` 于下一轮绑定前重启生效。

### 再次旁支提问

浏览器在当前窗口为每个会话至多保留一张旁支卡。卡片仍在时再次发起旁支提问先询问是否替换：选「保留第一问」或取消时原卡、原请求与第二问草稿均保留（切换会话自动取消确认框，草稿随原会话保存；手机端返回对话仅收起卡片，可随时重开或点「关闭并归档」）。「替换并发送」仅绑定确认时刻那张卡的请求 ID：若首问仍在启动，迟到回执到达后只清理首问分叉；确认替换绝不重发首问（若首问已创建但回执丢失，其分叉仍在会话列表中可查），第二问按自身回执独立驱动旁支卡。

### 旁问的回复归属

项目会话概览仅消费已授权会话摘要，切项目与筛标题不逐条读正文；聊天中的项目来源仅依据已完成查询工具结果解析 ID 并按当前 Host 可见范围复核。代码会话内的 `@` 旁问仅在发起设备与原选区旁展示，按原 `requestId` 核对等待、答复与失败（同选区新问答排在后面；「继续问」作为新提问分配新 ID，仅重试未确认提交时复用原 `requestId`）。网页 `@` 旁问借用主输入区但独立保留原 Code 草稿；点「去它的聊天」时将选区或答复作为带来源引用追加到同 Host 主对话草稿，由用户显式发送。

### 输入身份与分叉上下文

- **`Message.requestId` 与组队回执。** Standard 与 ACP 接纳输入时将原始 `requestId` 存入用户消息（`catalog.features.messageIdentity`）。Standard 单次组队将设备与请求摘要随回执落盘，跨重启同内容重试找回原会话（改任务、验收、编辑授权或成员则冲突），分工回合仅向模型提供本条任务。
- **分叉、接入与换号前缀。** 分叉首条消息由 Host 标注 `forkContext.prefixLength`：采用 Harness 原生分叉（`nativeFork`）时不向执行端重发前缀，重试也只发新输入（唯一例外是切回曾用过的 Harness 时需连同离开期间的记录重发）；文本分叉首轮与重试均连同上下文完整发送（界面折叠显示，复制保留全文）。外部接入会话的历史消息标 `imported: true`；按文本重建的首条消息标 `importContext`（前缀已随首次建连送达，重试只发新输入）。切换到不共享原生记录的账号（或带文字记录重开）时，下一条消息标 `accountSeed`（`prefixLength` 与原账号 `from`），重试连同记录重发。助手消息记录 `Message.model` 与 `Message.thinking`，供界面标注轮间变更。

### 从这里编辑

用户消息的「从这里编辑」始终通过**分叉**而非原地回退实现（原会话完整保留，绝不把仍记着后续轮次的外部 Harness 伪称为已回退；运行中禁用，Host 亦以 `fork-running`/`change-running` 拒绝；新会话输入框已有未确认提交时不启动编辑）：

- 从目标消息的前一条分叉；若编辑首条消息，分叉会话从其原分叉点再分叉，普通会话由 Host `POST /tasks` 的 `editOf: { taskId }` 新建（继承私有属性与 `outsideStart` 外部起点标记）。支持 `nativeFork` 的线路（pi、Codex、Claude 直连）走原生记录分叉，其余走背景文本分叉。
- 若目标消息起的各轮改过文件且改动记录完整覆盖每一轮，先提供确认弹窗「同时把文件退回到这一条之前」列出待写回、待删除与不动的文件，退回成功后才把去前缀正文填回输入框（记录不完整时该项停用并悬停说明）。附件经 `POST /attachments/:id/reuse` 由 Host 核验读权与目标 Harness 能力后原地复制字节为新草稿（记 `attachment.add` 审计）；文件引用在设备 `dataScope` 不含会话目录时自动剥离并提示一次。

### 本设备的发送投影

源码：[useSubmission.ts](../../apps/web/src/hooks/useSubmission.ts)、[sendingMessage.ts](../../apps/web/src/core/sendingMessage.ts)。

- **原位临时气泡与无缝首轮。** 提交后立即在原位渲染临时气泡与内存媒体预览（满 500 ms 才显示「发送中…」，工作树请求显示「正在准备工作树…」），待 Host 消息列表出现相同 `requestId` 的消息后无缝接替（排队入队不画临时气泡；看板「新建」带 `stay` 留在看板；待办「开始」带 `itemId` 与 `baseRevision` 发往 `POST /work/items/:id/start`；待办讨论发言在讨论流内独立管理同一 `requestId`）。网页与桌面端非排队创建与发送附带 `x-latch-include: detail`，Host 在回执内联同权限投影的 `detail`，使起始页在不重建容器与编辑器的前提下原地接续会话，并在首轮就绪前按 `TaskDetail.startChoices` 显示所选署名、模型与权限。
- **单目标隔离与结果未知结算。** 每个目标（各现有会话、新会话、创造模式、各 Agent 首聊）独立维护至多 1 条未确认提交，仅锁定自身输入框，互不阻塞；设备 `offline` 时禁发新请求；重连后自动逐条重读目标会话核对，未列出则以原 `requestId` 自动重试一次（多窗口下通过 `latch.pending.<origin>.<deviceId>.sending` 的 20 秒租约互斥，避免并发重发或误删他窗记录，结算后经 `storage` 同步清理）。结果未知仅由两件事终结：
  1. **Host 证据**：会话消息列表出现该 `requestId`（唯一例外是 Host 返回 `503 attachment-publish-unknown` 时客户端静默同号补发一次完成附件绑定）。
  2. **用户放弃**：先重读一次会话，若已列出则按已送达结算；确未列出才删除本地待发记录，将文字退回原输入框并清空已被 `attachment-claimed` 占用的附件提示重加。此后再次发送视为全新消息、分配新 `requestId`。

### 跨电脑交接与建群

聊天室可选择本次让谁回应，正文提及不能扩展已核对的接力计划。没有点名的消息按聊天室的默认规则回应，不打断成员，之前任务还没开始的下一步停在一行「继续」。点名正在回应的本机成员时，网页端展示继续等待、补充或打断，补充仅在该回合支持时提供。打断确认绑定原消息 ID，新的回应不会被旧的确认打断。只记录决定不会批准操作或启动新回合。跨电脑成员仍使用已有的显式投递入口。

桌面主进程按来源会话持久化目标电脑、原始请求与核对状态：交接弹窗重挂载时先订阅再核对，`202`、`408`、不完整回执与权限错误均保留原请求，仅当目标端明确返回 `task-request-missing`、`agent-mention-missing` 或 `canRetry` 时才同号重发，拿到有效会话 ID 才宣告完成；明确基线拒绝退回草稿重验仓库。建群首次提交结果未知时，后续核对遇权限拒绝不推定创建失败，恢复权限后继续按原请求核对。

### 确定的拒绝

写请求失败属于「结果未知」还是「确定的拒绝」由 `@latch-code/protocol` 的 `refusedBeforeAccepting`（与 Swift `NativeHostRefusal.notAccepted5xx` 由 `native-swift.test.ts` 锁定一致）按错误码判定：

- **确定的拒绝（Host 未落盘任何消息、回执或待发队列项）**：除 `408` 与 `409 steer-unknown` 外的全部 `4xx`（如 `409 harness-unavailable`），以及 `NOT_ACCEPTED_5XX` 清单中的 `5xx`（`audit-unavailable`、`presence-unavailable`、`agent-busy`、`agent-start-failed`、`agent-refused`、`agent-paused`、`agent-handshake-timeout`、`model-gateway-unavailable`、`agent-migration-pending`）。其余 `5xx`、超时、`408`、`steer-unknown` 与网络中断一律归为**结果未知**。
- **回滚与重试差异。** 会话空闲时带 `queue: true` 立即派发若遇确定拒绝，Host 先删排队项与回执并补 `action.failed` 审计；若删不掉则改回不在清单内的 `503 queue-send-unknown` 保持单一重发路径。Driver 写稳一轮后 Host 在内存按 `(sessionId, deviceId, requestId)` 缓存内容哈希，同设备同内容重试直接答已接收（篡改内容回 `409 request-conflict`）。确定拒绝后网页立即丢弃 `requestId`、保留草稿并释放附件；iOS 仅对首次提交的确定拒绝或带 `retryAnswered` 标记的重试拒绝结束等待，防止重试阶段的环境变化掩盖首次提交其实已被接收的可能。

### 清空上下文

`TaskDetail.clearContext` 为真时，`POST /tasks/:id/prompt` 接受 `freshContext: true`（与 `queue`/`steer` 同用回 `400 fresh-context-queued`，不支持回 `409 clear-context-unsupported`，只读会话回 `409 session-read-only`）。Driver 将 `Message.freshContext` 持久化在该轮用户消息上（Standard 清空模型历史，ACP 新开底层会话；此后分叉以该边界为起点）。发送前清空上下文仅是本设备内存开关（运行中不可选）；若 Driver 在启动前已清旧上下文而本轮被拒未跑，Host 置 `TaskDetail.contextCleared: true` 告知各端下一条消息必在新上下文开始且不可撤销。

### 排队状态与实际发送

- **附件占用与队列投影。** Host 按上传设备保留排队图片/文件占用，队列摘要仅下发附件计数，编辑时单独拉取引用（本机桌面端可查看手机已排队的非敏感图片；消息发布早于附件索引完成时凭占用记录与 SHA-256 核验读取，暂缺时 250 ms 重试一次）。`TaskDetail.queue` 按派发顺序给出 `id`、`text`、`queuedAt`、`state`（`waiting`/`parked`/`dropped`）、`orderRevision`、`canSteer` 与 `delivery`（`sending`/`uncertain`/`steer-unknown`）。iOS 请求携带 `x-latch-queue: preview-v1`，当队列总文本 >16,384 UTF-16 单元时按项裁剪预览并标 `textClipped`，编辑前拉取全文核对 `contentRevision`（仅在新操作遇 `queue-content-changed` 且操作与目标轮未变时自动刷新修订重试一次）。
- **连续派发与转引导。** 入队不生成用户消息；当前轮正常完成且无待审批时由 Host 复核权限连续派发（手机退后台或关窗不中断），实际派发才生成带 `requestId` 与 `queuedAt` 的用户消息（读不到新轮次时结算已发项并暂停后续项，绝不重发）。运行中声明 `steer`（带附件需 `steerAttachments`）时，客户端携当前 `runId` 与 `contentRevision` 将队列项转为本轮 `steered` 消息，迟到请求不会误入下一轮。
- **打断并发送。** Host 声明 `queueInterrupt` 时，运行中的轮收不下排在最前的等待项，网页和桌面端就在那一行提供它：`POST /tasks/:id/queue/:itemId/interrupt` 带 `runId` 与 `contentRevision`，停止真实结算后只派发这一项才答复（客户端等 60 秒，之后重新读取队列，不自动重发）。`409 queue-run-unsettled` 表示这一轮没有正常结束、该项没有发出，写在那一行里。

### 追加到运行中的一轮

`TaskDetail.steer` 为真时（Standard 默认支持，设 `maxSteps` 时末次请求前关闭；ACP 由 `initialize` 的 `_meta.steering.supported` 声明；点停止后立即关闭），`steer: true` 经 `Bridge.steer` 投递：Agent 接纳后作为带 `steered` 的用户消息并入当前轮，客户端不按它切新轮，并通过 `Message.steerDelivery`（`pending` → `consumed`/`not-delivered`/`unknown`）原位重绘送达状态（文本分叉仅带走 `consumed` 的追加）。`steerWaitsFor: 'command'` 表示它在等一条前台命令，`POST /tasks/:id/background-command` 让那条命令转到后台继续，只由用户触发。轮次已结束或 Agent 答 `promptRequired` 时自动退回排队/新轮；以 Harness 命令开头的文字不作追加而是排队，只有它在运行中就能执行的命令（`steerCommands`，如暂停目标）例外；目标条的按钮发出这类命令时不动输入框里的草稿。明确拒绝回 `409 steer-failed`（确定未发出）；超时或中断回 `409 steer-unknown`（绝不自动重发，因底层 Agent 会另起消息）。若本轮非正常结束且末次追加后无任何输出，结算时插入系统消息提示 Agent 可能未读到。

### Harness 自己开始的轮次

没有新消息时由定时器、后台任务或目标开始的一轮，以 `Message.ownTurn` 系统行开头，有自己的 `runId`，审批、停止与用量和普通轮次相同（[接受条件](../harnesses/commands-and-turns.md#harness-自己开始的轮次)）。ACP Agent 在轮次之间发来的正文与工具直接写入对话，不显示为运行中；它在轮次之间的提问则为此开一轮。等人回答这类提问时，新消息排队。同一目标的连续几轮属于一次运行。

### 子 Agent

- **单行收敛与后台等待。** Harness 派出的子 Agent 记为带 `Message.subagent` 的工具行（含名字、角色、模型、工作区、`streamed`/`envelope` 可观测性、状态、步骤、结论与 `stats`；父轮委派、追问与终止调用并入该行，不重复生行；未确认结算记 `unknown`）。只读子对话页按成员消息 ID 打开（`work` 范围递归剥离步骤内文件差异）。父轮挂起等待异步后台子 Agent 时会话保持 `running`，已验证快照标出 `RunLive.awaitingSubagents`：若父轮无流式思考或运行中普通工具，已结算步骤段保持静止，不翻回「思考中」或另画 `ThinkingLine`。
- **子审批、停止与 Codex 团队。** 子 Agent 审批挂在父会话 `approvals`（`Approval.subagentId` 指向成员行，无 `toolCallId`；父轮结束后仍待决时会话置 `waiting-approval`）。带 `stoppable` 的成员请求停止后标 `stopping` 直至实际回报或回合结算。Codex 原生委派复用 `Message.subagent` 并标 `Subagent.team`（随完整 `task-state` 传输，进程丢失仅凭官方读回补状态，概要中归入「子 Agent」而非 Latch 会话组成的「团队成员」）。

## Agent 提问与回答

派活确认与工具提问（`catalog.features.questions` 及 ACP `askUser`）随选中会话 `detail.questions` 到达，统一渲染在输入框上方的 `QuestionDrawer`：

- 派活确认仅接受显式点击确认或取消（禁用数字键快捷选择），Host 先持久化首份合法回答的设备、`requestId` 与内容哈希再唤醒原轮，重试仅取回执。
- 普通提问先列阻塞式（与审批共用等待状态和暂停计时），再列 `nonBlocking`（执行期间可答，不占等待计时、不发待处理提醒，本轮结束或撤回即关；显式跳过记 `declined: true`）。提交前持久化 `requestId` 与 `answers`（Android 存入对应电脑需正文窗口解锁的加密待发箱），工具结果落盘后才收起卡片；Host 崩溃重启时仅当实际 completed 输出完全匹配才恢复已答回执。多设备并发作答先到生效，后到收 `409 question-answered`（或 `question-closed`/`question-not-found`）时清本地草稿并重读会话。计划审批（`Approval.plan`）在审批抽屉内完整渲染 Markdown 并沿用审批回执。
- Codex 的异步消息题也随 `detail.questions` 下发。卡片的 `asyncReply` 在运行时是当前 `runId`，空闲后是 `new-turn`。提交与重试原样带回该值，跨轮返回 `409 question-target-changed`，刷新后保留已填答案，由用户决定是否重提。投递中同一提交复用回执，另一份提交收到 `409 question-answering` 并保留草稿。送达后原助手消息带 `suggestedAnswer`。这类回答不会从追加自动转为排队或新一轮。

## 附件输入

附件字节独立上传，消息流仅同步 `Message.attachments` 元数据：点发送后先在客户端草稿层等待上传完结（此时取消只停上传，不调会话取消），备齐后才写入绑定 `requestId` 与 `attachmentIds` 的持久待确认提交。iOS 发送时按输入槽位与发送标识锁定文件数与预览，未达提交前被打断则退回新草稿前，下一条新草稿独立保留并在新会话拿到 ID 后自动迁入。移除正文中的文件标记同步移除结构化引用。

## 时间与用量

源码：[timing.ts](../../packages/core/src/node-kit/timing.ts)、[hostClock.ts](../../apps/web/src/core/hostClock.ts)、[conversation.ts](../../apps/web/src/conversation.ts)。

- **统一 Host 时钟与持久计时。** 所有 ISO 时间戳均取自 `ServerOptions.clock`（Standard 与 ACP 共用）：持久化消息 `createdAt`、工具 `startedAt`/`completedAt`、助手步 `completedAt`/`reasoningMs`/`model`，以及用户消息结算时的 `turn`（`endedAt`、`activeMs` 扣除审批等待并集 `waitMs`、当轮 `plan`、网关 `routed` 与外部 `usage`；崩溃中断轮无 `turn`）。客户端根据快照与 `task-state` 的 `hostTime` 计算本地时钟偏差（<1 秒抖动忽略；iOS `NativeHostClock` 取较大样本防在途延迟偏小，连续 30 秒偏小才下调，换机或换实例清空），由全页单一共享定时器驱动活计时（隐藏时停表，等待审批时按 `runWaitingSince` 停表）。
- **令牌汇总铁律。** 单步 `usage` 记录 `inputTokens`、`outputTokens` 及可选 `cacheReadTokens`、`cacheWriteTokens`、`reasoningTokens`。多步合计某分项时，**仅当每一步均报告了该项才保留合计值，绝不把未报告当作 `0`**。外部 `usageReport` 原样展示不当作账单；Claude 与 pi 经模型网关运行时剥离 CLI 对自定义模型推测的容量与费用，仅保留真实已用上下文。

## 运行的真实状态

源码：[run-silence.ts](../../apps/host/src/run-silence.ts)、[hub.ts](../../apps/host/src/hub.ts)、[sessions.ts](../../packages/protocol/src/sessions.ts)。

Host 如实记录每次运行最后一次动静 `lastEventAt`（Driver 事件或审批答复，不含进程全局 stderr；ACP 运行中输出每 125 ms 至多通知一次，单条输出每长 8 KiB 多等 125 ms、至多 1 秒），**绝不因长时间沉默自动终止运行**。

- **`TaskSummary.live` 隐私边界与沉默定时器。** 内存中 `live` 携带 `runId`、`activity`、`since`、`queued`/`queuedFor`、`harnessQueue`、运行总时钟、`lastEventAt`、`lastOutputAt`、`silenceThresholdMs`、`silent` 与 `unrecognized`；其中包含命令或程序原文的 `commandName`、`harnessQueue.message`、`unrecognized.method` 与 `messageId` **仅在会话详情中下发**，列表快照一律剥离（以防原生端在正文窗口外泄露）。沉默阈值：模型（含 `starting`）2 分钟，命令与工具 10 分钟，等审批与停止中无阈值；桌面 App 报告的电脑睡眠时间不计入。Host 仅维护单一最小到期定时器扫描 `Bridge.liveRuns()`（超 `setTimeout` 上限时分段等待，沉默中每 30 秒复查一次；单纯 `lastEventAt` 前进不触发跨设备列表失效）。`POST /link/api/tasks/:id/keep-waiting { runId, thresholdMs }`（需 `view` 权限，幂等免 `requestId`、不写审计）将当前活动类别的内存阈值翻倍（返回 `extended`、`unchanged`、`not-silent` 或 `ended`）。
- **非正常结束（`TaskSummary.runEnd`）与原地失败指引。** 非普通回答结束时持久化 `runEnd.reason`：`process-exited`（`status: 'failed'` 但 `runOutcome: 'interrupted'`，禁止定时任务当作可重试失败重跑）、`forced-stop`（30 秒未结算或本人要求不再等待而强杀进程，状态 `interrupted`）、`host-stopped`（Host 停机或崩溃重启，状态与 `runOutcome` 均为 `interrupted`，未回报的已启动工具标 `TOOL_OUTCOME_UNKNOWN`）、`turn-ended`（有调用未报结果）、`login-required`。含命令原文的 `unknownResults`（上限 32 条）仅随会话详情下发，列表与取消回执只给 `unknownResultCount`；Standard 在同进程运行，无强杀进程，只发 `AbortSignal` 等真实结算。失败系统消息先经 `redactSecrets` 脱敏并附 `Message.errorCode`（外部 Harness 的 `usage-limited`、`context-full`、`service-busy` 由 profile 的 `failureCode` 按其错误里的种类字段读取，不从文字猜；`resetsAt` 只在它给出时才有），前端由 `failureAction.ts` 给出单一下一步动作。
