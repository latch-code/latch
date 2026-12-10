---
description: 流式执行与阅读界面：三段链路、Host 的状态流、客户端的事件流与版本门禁、原生客户端的流、消息身份、审批与取消、写入的结果未知、时间与用量、运行的真实状态、阅读位置、Markdown 与代码渲染。
sources:
  - packages/core/src/runtime.ts
  - packages/core/src/store.ts
  - packages/sdk/src/bridge.ts
  - packages/protocol/src/types.ts
  - packages/protocol/src/sessions.ts
  - packages/protocol/src/task-delta.ts
  - packages/protocol/src/task-history.ts
  - packages/harness-acp/src/mapping.ts
  - packages/harness-acp/src/runtime.ts
  - packages/core/src/node-kit/timing.ts
  - apps/host/src/server.ts
  - apps/host/src/hub.ts
  - apps/host/src/run-silence.ts
  - apps/host/src/session-meta.ts
  - apps/host/src/traffic.ts
  - apps/host/src/task-delta.ts
  - apps/host/src/task-history.ts
  - apps/host/src/native-replay.ts
  - apps/web/src/core
  - apps/web/src/components
  - apps/web/src/conversation.ts
  - apps/web/src/conversation/SideQuestion.tsx
  - apps/web/src/conversation/useTranscriptProjection.ts
  - apps/web/src/hooks/useSubmission.ts
  - apps/web/src/MessageContent.tsx
  - apps/desktop/src/proxy.cjs
  - native/ios/Sources/LatchNativeCore/TaskStreamProjection.swift
  - native/ios/Sources/LatchNativeCore/BodyPublication.swift
  - native/ios/Sources/LatchNativeCore/BodyReading.swift
  - native/ios/Sources/LatchNativeCore/Workspace.swift
  - native/ios/Sources/LatchNativeCore/Events.swift
  - native/ios/Sources/LatchNativeCore/HTTP2.swift
---
# Latch 流式执行与阅读界面

新会话的常规草稿与创造草稿按不同键存放；未确认的首次提交保留 `pluginCreation` 和原请求 ID，重试同一份输入。创造标记来自 Host 的会话元数据，Driver 只负责向执行端投递指南。见[创造模式](PLUGIN-DEVELOPMENT.md#创造模式与插件市场)。

状态怎样从执行端到达每台设备并保持一致：传输、消息投影、重连、审批与取消的回执、写入的结果未知、阅读位置。架构与持久化见 [ARCHITECTURE.md](./ARCHITECTURE.md)，扩展契约见 [PLUGIN-DEVELOPMENT.md](./PLUGIN-DEVELOPMENT.md)，ACP Agent 的事件映射见 [HARNESSES.md](./HARNESSES.md)，界面表现见 [DESIGN.md](./DESIGN.md)。

## 请求组成、历史与上下文窗口

内置 Agent 会在组装好指令、筛完工具和附件之后，记录每次主模型请求。会话详情的 `contextSteps` 按请求顺序保留最近 32 条。序号跨轮连续，`turnId` 指向发起该轮的用户消息。清空上下文后，新请求从新的模型历史开始，图上保留先前的观测并标示分界。旧数据里的 `requestContext` 仍提供它实际保留的最后一次计数。

每条观测按 UTF-8 字节计量六类输入：指令、技能、工具定义、用户消息、Agent 消息、工具结果。文本附件计入所属消息。工具名称、说明、参数 schema 及历史调用的名称和参数按紧凑 JSON 计量。图片另计张数。无法序列化的工具定义记为未计量。观测只保存数值、时间、状态与轮次关联，签名、图片数据、协议封装及原始正文不进入观测。服务商回报的输入和输出 token 单独展示。未回报的值保持未知。请求耗时从调用模型服务到模型流结算，剔除观测落盘时间与后续工具执行。Host 异常退出时只恢复到准备标记的请求按中断显示，此时记录的时间是准备时刻，送达情况和耗时未知。审批判断所用的独立模型请求不进入这份历史。

每条内置观测另保留最多 5 条最大的工具结果，以及最多 5 条最大的首次纳入结果，均按请求实际组装出的 UTF-8 字节排序。首次纳入与后续重传按结果首次出现在哪条观测区分，旧结果缺少这项记录时保持未知。来源只保存 Host 生成的工具行和用户轮次标识。工具名称、服务商调用 ID、参数、结果正文和图片均不进入这两份列表。清空上下文后的请求从新的工具结果开始计量，先前的观测仍指向各自原有的来源。

外部 Harness 的 `usageReport` 保存窗口用量、容量、采样时间和已知来源。容量取自用户的模型设置时，由 `configuredContextSize` 标记。能归属到某轮的窗口报告还会写入该轮的 `turn.contextWindow`。只报告费用或在空闲时到达的读数不会归入下一轮。侧栏保留最近 32 轮的位置。前后两轮都有可比较的报告时，显示已用 tokens 的净变化。缺测、容量或来源改变、手动重新开始上下文、已确认完成的压缩都会中断比较。旧记录按已有字段展示。

Claude 原生接入沿用现有的用量查询，保存同次返回中的分类数值。已用、可用、预留和延迟加载各自有明确含义。消息内部的工具结果等明细属于消息这一项。服务商最近一次返回的输入和输出 tokens 单独展示。会话仅保留有明确来源的压缩事件和可核验的状态、时间及数值，能归属时关联到原轮次。窗口数值下降本身只形成一项读数变化。

## 三段链路

```text
Provider.stream             Standard Runtime             Host                   浏览器
  text 增量 ──────────────> 累计 liveText / 固定消息 ID
                             notify(sessionId) ────────> 约 40ms 合并
                                                       detail(sessionId)
                                                       完整基线 / 正文追加 ─> 流基线与版本检查
  finish ─────────────────> 持久化最终消息、工具队列
                             notify(sessionId) ────────> task-state 全状态 ───> 同一消息行结算
  工具/审批/取消结算 ──────> 更新真实状态 ──────────────> 同上

  连接重新打开：浏览器 GET snapshot → GET 当前 detail → 版本检查 → 标记已连接
```

- 模型流与状态流是两种协议。Provider 的 `text` 与 `reasoning` 是新增片段；Host 给客户端的是合并后的完整 `TaskDetail`，或在协商后、其余状态未变时的正文追加帧。追加帧属于 Host 的订阅基线，不转发 Provider 的 token。
- 工具执行只返回一次 `{ text }` 结果；通用的 stdout 流与百分比进度尚未实现。
- Standard 写入单个会话的模型、工具或审批进度时，只复制当前会话，其他会话复用最近一次提交的历史。提交仍然串行，每次原子写入完整快照，成功后才对外发布。
- **没有 WAL、持久事件队列、Last-Event-ID 历史重放或逐事件缺口恢复。** 浏览器断线后通过当前快照收敛，不保证看过每个短暂的中间状态。SSE 关闭只移除订阅，不取消运行。创建与输入的幂等回执由 Runtime 持久化，审批决定与取消的回执由 Host 随会话保存。

## Host 的状态流

源码：[server.ts](../apps/host/src/server.ts)、[hub.ts](../apps/host/src/hub.ts)、[bridge.ts](../packages/sdk/src/bridge.ts)、[types.ts](../packages/protocol/src/types.ts)。各 Harness 的变化通知先经 HarnessHub 汇合。Host 读取变化会话后，由 [SessionObservations](../apps/host/src/session-observations.ts) 对比上次的摘要、审批和待处理事项，分别决定是否更新列表、是否核对通知。普通运行只在模型、命令和工具间切换时，Host 跳过这次通知核对与手机推送调度。

**订阅。** `GET /link/api/events?sessionId=<当前会话>`，凭据与其他 API 相同，需要 `view`。不传 `sessionId` 时只收整体与列表变化。只推选中会话的正文是带宽策略，不是会话级权限；私有会话另按设备的数据范围过滤。流打开后 Host 先发一个 `refresh`。

**合并。** `Bridge.subscribe` 的通知进入待处理集合，自第一个待发通知起约 40ms 后一起读取。一轮读取未完成时不并发下一轮，期间的通知排到下一轮。这不是帧率，也不保证每个中间状态都发出。

| SSE 事件 | 发送条件 | 客户端动作 |
| --- | --- | --- |
| `task-state` | 某会话变化，且此连接选中它 | 经版本门禁后替换当前 detail，并合并该会话的摘要与审批 |
| `task-delta` | 已协商且已发过完整基线，只有正文或思考变长（见[协商后的正文追加](#协商后的正文追加)） | 校验基线后重建 detail，再过同一道版本门禁 |
| `task-messages` | 协商了 `delta-v2` 且已发过完整基线，其他内容变了（见[协商后的消息变化](#协商后的消息变化)） | 校验基线后只替换变了的消息与字段，再过同一道版本门禁 |
| `tasks-invalidated` | 未选中的会话的摘要或审批变了 | 后台运行只切换模型、工具或命令时，网页可原地更新已有行；其他变化重读 snapshot |
| `refresh` | 设备、配置等整体变化（含 Harness 版本检测结果），流刚打开，或本轮有会话读取失败 | 同步 snapshot 与选中的 detail |
| `host-state` | Host 即将不再应答（`stopping`、`sleeping`）或电脑醒来（`awake`） | 见 [Host 宣布的停止与睡眠](#host-宣布的停止与睡眠) |
| `app.data`、`app.updated` | 插件页面的文档或已应用页面变了 | 见 [APP-PAGES.md](./APP-PAGES.md#存储) 与[桥](./APP-PAGES.md#桥) |

网页以 `activity=1` 订阅。普通 Code 会话的阶段变化可以带 `activityUpdate`；涉及私有数据、待办或团队等汇总视图时沿用完整列表同步。网页收到阶段更新时，只在连接已同步、完整快照的版本至少为 `baseRevision`、列表里仍是同一次运行时应用。行只接收列表可见的运行状态、更新时间和用量。正在重读快照、缺少对应行或基线过旧时，按普通列表提示同步。更新一行沿用原快照的版本，同批其他会话的提示仍会处理。原生重放保留普通列表提示。

摘要里的看板组（`board`）随会话元数据、记号与 Host 的交付事实变化，也经 `tasks-invalidated` 与 `task-state` 送达，事件种类不变。

**私有会话不泄露动静。** 私有会话（Agent、通用、接入、定时与 `agentPrivate`）的 `task-state` 与 `tasks-invalidated` 不发给数据范围不是 `all` 的设备，连不带 ID 的提示也不发；原生重放同样按读者略过。`app.data` 只发给能读那个作用域的连接。

**版本与顺序。**

- 每个 Host 进程有一个 `instanceId`，每次通知递增内存里的 `revision`。合并会跳过中间 revision，同一轮的不同会话共用一个 revision；它不是连续的增量日志。
- 浏览器入口每帧的 SSE `id` 是 revision，浏览器不使用它。`TaskDetail.cursor` 是 Driver 的状态版本（Standard 中随持久提交增加），区分不了内存里的每个文本片段。
- 每条连接记住 `lastSentRevision` 并丢弃更旧的待发事件，所以慢 Bridge 的旧一轮不会在新订阅之后倒序到达；同 revision 的不同事件照发。
- `task-state` 与它的 `detail.sync` 带 `{ instanceId, revision, hostTime }`，快照也带 `hostTime`。`GET` 单个会话的 detail 不带 `hostTime`，所以两台设备同时读到的 detail 完全相同。
- 完整会话快照还带 `tasksAsOf`，取 Host 开始读会话列表时的时间。项目阅读标记用这个时间，比较更新时间时含起点。读取期间发生的更新仍有机会在标记后看到。列表不全或离线时不能更新标记。
- `host-state`、`app.data`、`app.updated` 不参与 revision 顺序，不带 SSE `id`。

**`host-state`。** 形状为 `{ type, instanceId, state: 'stopping' | 'sleeping' | 'awake', reason?: 'restart' | 'update' | 'sleep' | 'shutdown', retryAfter?: 秒, at }`；`stopping` 与 `sleeping` 必带 `reason` 与 `retryAfter`。Host 关闭时先向每条仍被接受的流写出 `stopping` 再结束它们，最多等 0.5 秒让最后一帧发出；`awake` 之后另发一次 `refresh`。谁报告、各原因的默认 `retryAfter` 见 [ARCHITECTURE.md](./ARCHITECTURE.md#host-的生命周期)。

**连接的保护。**

- Host 每 15 秒发注释心跳。每次推送与心跳前检查打开这条流的凭据是否仍被接受，不被接受就结束这条流。
- 某个会话的 detail 读取失败时，本轮只向各连接发一次 `refresh`。
- 网页选中会话的正文独立于原生重放的单帧容量。即使历史超过 1 MiB，网页仍接收当前设备有权查看的完整状态，之后可以协商正文追加。协商了 `delta-v1` 的原生流遇到超限长会话时，Host 按尾窗裁剪为符合原生 JSON 界限的 `task-state` 基线，随后在同一流上继续发送增量 `task-delta`；无法裁剪的降级 `refresh` 按流节流合并。
- 网页事件流的待写数据超过 256 KiB、原生流超过 512 KiB 时，Host 会断开持续积压的连接，让客户端重新同步。单个合法帧可以超过这个大小。同一批写入中，如果一个大帧刚入队，紧随的小通知有合计 16 KiB 的余量，让正常读者能按顺序收到两者。下一批写入继续检查积压。协商了 `delta-v2` 的网页在基线之后只收变化。

### 协商后的正文追加

源码：[task-delta.ts](../packages/protocol/src/task-delta.ts)、[task-delta.ts](../apps/host/src/task-delta.ts)、[taskStream.ts](../apps/web/src/core/taskStream.ts)。

**协商。** 选中会话的请求带固定头 `x-latch-state`，值为 `delta-v1` 或 `delta-v2`；Host 只在有 `sessionId` 且值精确匹配时接受，`delta-v2` 另限非原生入口。Swift App 的选中会话发 `delta-v1`；浏览器与本机 Electron 的页面发 `delta-v2`（见[协商后的消息变化](#协商后的消息变化)），它包含这里的全部规则；列表流、Node 原生客户端与其他电脑的 Electron 页面不发，只收完整帧。未识别的值按未协商处理，回执的 `protocol` 是协商到的值。

**基线。** 新连接的第一个正文帧是完整 `task-state`，带 `stream: { protocol: 'delta-v1', subscriptionId, stateSeq }`。`subscriptionId` 每个网络连接随机生成；`stateSeq` 从 1 开始，只数这条连接实际发出的正文帧，与 revision、cursor、原生重放序号互相独立。不带这个回执的完整帧按原协议显示，客户端不能用 HTTP 响应当追加基线。

**何时追加。** 只在 `running`、`runId` 与 `liveMessageId` 不变、正文与思考都只是前缀变长时。历史、工具、审批、队列、问题、计划、配置、权限、用量、活动阶段、终态或任何未知字段变化，都发完整状态。

**帧。** `task-delta` 只含实例、会话、`runId`、`liveMessageId`、revision、`hostTime`、`stream`、`baseSeq`，以及：

- 正文 `text` 与思考 `reasoning` 各为 `{ offset, append }`，`offset` 是上一份原文的 UTF-8 字节数。`reasoning` 为 null 表示前后都没有该字段，空字符串表示字段存在。
- 片段必须是 Unicode 标量串，未配对的 surrogate 不替换成别的字符后继续追加。
- 每帧正文与思考片段合计至多 64 KiB，每个累计串至多 16 MiB；越界或无法验证时发完整状态。
- 可带的元数据只有 `cursor`、`summary.updatedAt`、`detail.lastOutputAt`，以及已存在的 `summary.live` 的 `lastEventAt`、`lastOutputAt`；可选时间用 null 表示缺省。
- 客户端拒绝追加帧里的未知字段。

**Host 的基线缓存。**

- 每个订阅至多一份，Host 合计至多 128 份、32 MiB，单份至多 4 MiB（按 UTF-16 字符串占用估算并计固定开销）。行表超过预算时，可在剩余预算内只保留正文基线，继续发送同一段的文字追加。旧行或其他非追加字段变化时发送完整帧。连正文基线也放不下时只发完整帧。
- 基线保存当前追加的字符串与其余字段的签名。其余字段的 JSON 超过 32,768 个 UTF-16 单元时保存完整序列化内容的 SHA-256；任何历史编辑都会使下一帧重新发送完整状态。一次广播里看到同一投影的读者共用这次计算，各订阅独立记录已经收到的版本。
- 每次编码前先按当前设备、凭据与数据范围过滤。scopes 或数据范围改变、失去授权、私有事件被省略或连接关闭时立即清掉基线；被省略的事件不推进序号也不发提示，恢复可见后先发完整基线。
- 未协商的完整帧共用一份序列化；带订阅回执的完整帧与追加帧按连接编码，不改共享事件与原生重放。

**客户端的流影子。**

- 每条连接一份，HTTP 不写它。每次追加校验实例、会话、订阅、精确的 `baseSeq`、run 与消息身份和 UTF-8 偏移，再重建 detail。
- 重建出的 detail 仍由 `ProjectionGuard` 决定能否发布；HTTP 已发布更高 revision 时，较旧的流只推进影子。
- 重复帧忽略；其他实例或会话的帧忽略；缺帧、身份或偏移不符、无法识别的操作触发修复。
- 一个逻辑订阅只修复一次：abort 请求并取消 reader，丢弃旧连接的缓冲，立即以完整帧协议重连，之后的重连都不再协商追加。替换旧 reader 时保留对话和草稿，等新流完成状态核对。主动取消旧连接时不显示中断横幅。新连接真的失败时照常提示并检查 Host。换会话是新的逻辑订阅。
- 换设备或权限代次时清掉影子、关闭旧流并使旧的投影票据失效。阅读位置、草稿与写请求的 `requestId` 不参与这项传输优化。

### 协商后的消息变化

源码同上，另有 [taskStream.ts](../apps/web/src/core/taskStream.ts) 的 `task-messages` 应用。

**协商与兼容。** 只有网页（浏览器与本机 Electron）在选中会话的非原生流上发 `x-latch-state: delta-v2`。它是 `delta-v1` 的超集：基线、`stateSeq`、`baseSeq`、正文追加与修复都相同，回执的 `protocol` 为 `delta-v2`。原生入口收到 `delta-v2` 时按未协商处理（原生重放日志只保存完整事件）。发 `delta-v1` 或不发的读者（Swift App、旧网页与旧桌面端）收到的帧与以前逐字节相同。

**何时发。** 只有正文与思考变长时仍发 `task-delta`。其他变化（工具、历史、审批、计划、状态、终态等）可以用 `task-messages` 发送，前提是能用下面的操作表达，变动的消息不超过新列表的一半加 8 条，且符合增量协议的字段和长度限制。否则 Host 在同一订阅发送带回执的完整 `task-state`。例如，工具行 ID 加上回合前缀后超长时，该行的新增或修改随完整帧送达，之后符合条件的变化仍可增量发送。

**帧。** `task-messages` 含实例、会话、revision、`hostTime`、`stream`、`baseSeq`，以及：

- `messages: { from, keep, update, append }`：`from` 是基线的消息数；保留基线前 `keep` 条，`update` 按索引升序替换其中 ID 相同的消息，再接上 `append`。末尾删除只减小 `keep`；中间的删除、插入或换序从该处起整段重发尾部，顺序因此始终精确。
- `set` 是 detail 中除 `messages` 与 `sync` 外变了或新增的顶层字段的完整值，`unset` 是去掉的字段名；`sync` 由帧的实例、revision 与 `hostTime` 生成，与完整帧相同。
- 客户端拒绝未知字段、`set` 或 `unset` 中的 `messages` 与 `sync`、同时出现在两者中的字段，以及非 `delta-v2` 的回执。

**Host 的比较。** 每份消息基线存储行 ID、摘要、深度冻结行的身份标记，以及其他顶层字段的指纹（JSON 不超过 1024 个 UTF-16 单元时用原文，否则用 SHA-256）。纯文字追加时，若每行仍是原位置的同一份深度冻结数据，沿用已算好的行表和历史摘要。嵌套对象仍可修改或带有 getter 的行按现有内容重新比较。同一广播中读到同一权限投影的连接可以共用计算结果，各自的基线仍受订阅预算限制。

**投影。** 变化只从该读者已投影（`work`、`files`、`all`）、已授权的事件计算，`set` 与消息都取自它；客户端据此重建的 detail 与该读者此刻的完整帧相同，不会多出完整帧会隐藏的内容。范围变化、私有事件省略、失去授权与读取失败照旧清掉基线，下一帧完整发送。

**客户端。** 校验 `baseSeq`、revision、`from`、每条 `update` 的 ID 后，未变的消息与未提及的字段沿用影子里的同一对象（什么都没变时连 `messages` 数组也沿用），`useTranscriptProjection` 与 `projectTurns` 因而按引用跳过未变的消息与回合。帧按非正文变化立即发布。缺帧（`baseSeq` 不符）、基线不符或无法识别时走与追加帧相同的一次修复：以完整帧协议重连，之后经 HTTP 同步；重连或换会话是新订阅，第一帧是完整基线。

**流量。** 2000 条约 480 字节的历史消息加一个工具行时，一次工具更新的完整 `task-state` 约 988 KB，`task-messages` 约 0.7 KB（`apps/host/test/task-messages.test.ts`）。`GET /link/api/traffic` 单列 `task-messages`。

### 分段读取历史

源码：[task-history.ts](../packages/protocol/src/task-history.ts)（常量、描述与早期事实）、Host 的 [task-history.ts](../apps/host/src/task-history.ts)，网页的 [sessionHistory.ts](../apps/web/src/core/sessionHistory.ts)、[projection.ts](../apps/web/src/core/projection.ts) 与 [OlderHistory.tsx](../apps/web/src/shell/OlderHistory.tsx)。

打开或切换到长会话只读最新几轮，费用随这一页而不是整段历史增长。

**回合。** 一轮从一条非 `steered` 的用户消息开始，到下一轮开始前结束；第一条用户消息之前的行与最早一轮同页。分页只按整轮切，从不切开一轮。

**选择加入。** 不选择加入的读者（桌面端、Swift App、旧网页、导出与其他整份读取）得到的响应与以前逐字节相同，没有 `history` 字段。

- `GET /link/api/tasks/:id?history=tail` 返回最新的整轮：至多 10 轮，序列化后至多约 1 MiB（超出时从最旧的一轮起丢弃，至少保留最新一轮，哪怕它本身更大）。其余字段与整份详情相同，另带 `history: { total, start, hasOlder, cursor?, previousId?, earlier }`。
- `GET /link/api/tasks/:id/history?before=<cursor>` 返回 `cursor` 之前的整轮：至多 40 轮、约 2 MiB，形如 `{ sessionId, messages, history, sync }`。`history.start` 是这一页首条消息的会话索引，`hasOlder` 为真时其 `cursor` 指向更早一页。
- `POST /tasks` 与回合写入的 `include=detail-tail` 内联同样的最新页。
- `cursor` 是 `索引.该索引消息 ID 的 SHA-256 前 16 个 base64url 字符`。格式不对回 400 `history-cursor-invalid`；索引越界或该处已是别的消息（回退、压缩改写了历史）回 409 `history-cursor-stale`，客户端此时重新读取最新页，等待结果后才使用替换的游标。游标仍旧时保留已到达的消息，并提供重试。
- 两者走与整份详情相同的权限、私有会话检查与数据范围投影（`work`、`files`、`all`），只投影被返回的那一段；压缩不变。最新页有自己的 ETag（缓存键带 `tail`），304 照常。

**早期行是否仍有效。** `history.earlierSince` 是 `start` 之前的行最近一次可能被原地改写或删除的 Host revision。Host 记住每个会话（至多 256 个）上次读到的行：行冻结且未变时共享同一对象，所以逐行比对象就知道从哪一行起变了，按读到时的 revision 记下（没看到的改动在下一次读到时记，只会偏晚，不会偏早）；只追加不算改写。网页在重连或断开一段时间后的完整状态、HTTP 读取里，只有 `earlierSince` 不晚于已持有行所在的 revision 时才把旧页接上，否则新页单独显示，旧页按需重读；同一订阅里接在基线上的 `task-messages`、`task-delta` 帧本身就让旧行保持最新，不做这项检查。读取中的旧页若在读取后被流里的改动或更新的 `earlierSince` 覆盖，就丢弃并重读（至多两次）。

**早期事实。** `earlier` 汇总 `[0, start)` 中客户端原本从整份消息算出的事实：轮数、步数、计时轮数与 `activeMs`、所有用户消息上记录的路由用量、首条用户消息是否原生分叉、是否产生过输出。会话用量、计时与概览因此不必读完全部历史。

**流。** 选中会话的事件流带 `history=tail` 时，完整的 `task-state` 与 HTTP 最新页同形；`task-delta` 不变。`task-messages` 的基线仍是整份消息，所以 `from`、`keep` 与 `update[].index` 都是会话自己的索引。客户端把 `history.start` 当作偏移：要求 `from === start + 已持有条数`；索引在 `start` 之前的 `update` 不改它持有的行，交给已读到的早期页替换同 ID 的行；`keep < start`（或丢掉全部已持有行）表示偏移之前的历史变了，走一次修复并让下一份分页详情单独成立，不与旧行拼接。revision 从不回退，这些检查与整份帧相同。

**网页。** 打开会话（含预热缓存的再次打开）只读最新页。新的流帧或 HTTP 读取若比已持有的起点更晚，且 `previousId` 与已持有的对应行相同，就接在已读到的早期行之后（拼接结果按引用缓存，只改正文的帧沿用同一数组）；对不上时单独显示新页。视口填满后，读者滚到距顶部 1.25 屏内会预读更早的消息，连续至多 3 页，读者再次操作后继续。打开会话时先按正文区的实际高度排版。最新页已铺满窗口或已到历史开头就直接显示；不够一屏且还有历史时，沿用本次读取的加载提示，连续补页后一次显示。完整的短对话从顶部排列。窗口变高或折叠内容后仍有空间时自动继续补页，首次补页失败则显示已有消息和重试入口。正文顶部显示「正在载入更早的消息…」一行，失败时保留已显示的行，显示重试，下次滚动再读。插入前阅读位置控制器重新记录锚点（`holdAnchor`）。提交新行时补偿一次上方增加的高度，读者此后的滚动立即生效。会话内查找、打印（Cmd/Ctrl+P 与 `beforeprint`）先读完全部；`reveal`、深链接、提及、待办来源、项目恢复与回到原位先读到目标所在页再定位。复制、导出、从这里复制、工作区恢复、交接、概览与改动面板需要整段时读完全部或另取整份详情。

**度量。** 2,001 条消息（约 1.8 MB JSON）的会话，打开时的详情从约 1.84 MB、本机中位约 21 ms 降到约 35 KB、约 1.5 ms（`apps/host/test/task-history.test.ts` 覆盖形状与一致性）。

### 文件差异的设备投影

Host 按发送时设备的数据范围生成详情与审批的展示投影：`all` 保留原内容，`files` 只保留路径都在会话文件夹内的文件正文，`work` 收不到文件正文。总规则见 [ARCHITECTURE.md](./ARCHITECTURE.md)；这里是协议与旧历史的规则。

- **`work` 省略什么。** `ToolDetail.diffs` 的正文省略，路径并入 `locations`；文件编辑的参数只留路径与有限的控制元数据，其他字符串与不明结构省略。`Message.text` 里的工具载荷副本同样投影，子 Agent 的步骤递归应用。
- **保留什么。** 消息、工具、审批与运行的身份，`requestId`、时间、`decision`、`judged`、`blocked`，以及失败、取消、结果未知的事实。
- **不膨胀、不改值。** 不为省略的字段插入占位文案；JSON 数字词元不重编码（大整数与 `-0` 不变）；生产者摘要的 JSON 编码字节数不得大于原输出，受限投影不会把合法的原生帧推过既有上限。
- **安全摘要。** 可信生产者可给 `ToolDetail.outputWithoutFiles`（原结果中不含文件正文的说明，空字符串表示原输出全是文件内容）。Standard 的 `ToolResult.textWithoutFiles` 进入它；Codex fileChange 与 pi 明确的 `details.diff` 标为文件输出，不拿未分类的另一段文字当摘要。ACP 每次替换 rawOutput 或 content 而没有新标记时清掉旧摘要。执行端追加的结果未知、未开始说明同时进入摘要。
- **来源字段不下发。** 两套会话 schema 都保存 `outputWithoutFiles`，但任何设备的响应都剥离它，`all` 也不收到。
- **没有摘要时保守。** 旧历史与没有摘要的编辑结果，省略分不清的内容段，保留路径、已知结果码与状态，不猜工具是否执行成功；普通命令、MCP 与聊天正文不按关键词改写。
- **不影响执行。** Host 仍用原参数分级、计算预览哈希并处理原审批 ID 与原 `requestId`；发给模型的完整结果不变。Markdown 导出消费同一份已授权的详情，没有另一个未过滤的出口。
- **编码顺序。** SSE 逐读者先投影再做追加编码，原事件与 Driver 对象不被修改，两种数据范围的帧缓存不共用。原生重放保存 canonical 事件，`work` 投影按该事件的身份另留内存、沿用原游标，重放时按当前范围重新选择。范围变化清掉追加基线，下一帧完整发送。

### 流量计数

Host 从启动起在内存里计数自己发出的字节（[traffic.ts](../apps/host/src/traffic.ts)），重启清零。

- **计什么。** 事件流每一帧写出的文本（含心跳），以及快照（`GET /snapshot`）与会话详情（`GET /tasks/:id`）的响应体。HTTP 头、分块编码与 TLS 记录不计入。
- **怎么分。** 每一类有次数、字节数与 9 档大小分布（≤256 B、1、4、16、64、256 KiB、1、4 MiB 与更大）；每个会话有点名它的帧与它的详情响应；每条事件流有入口类别、开关时间、帧数、字节数与心跳数。会话至多保留 1000 个，已关闭的事件流保留最近 100 条。
- **只有数字。** 只含次数、字节、时间、入口类别、Host 内的连接序号与会话 ID，不含正文、标题、设备 ID 或设备名。
- **谁能看。** `GET /link/api/traffic` 需要 `admin`，或 `host.sock` 上的匿名命令行；`pnpm latch traffic` 打印摘要，`--json` 打印原样。

## 客户端：事件流、凭据与版本门禁

源码：[useHarness.ts](../apps/web/src/core/useHarness.ts)、[eventStream.ts](../apps/web/src/core/eventStream.ts)、[credentials.ts](../apps/web/src/core/credentials.ts)、[api.ts](../apps/web/src/core/api.ts)、[projection.ts](../apps/web/src/core/projection.ts)。

### 基于 fetch 的事件流

客户端不用 `EventSource`：`eventStream.ts` 用 `fetch` 读同一个 `text/event-stream` 响应并自己解析，所以能看到 HTTP 状态，`401` 交给认证处理而不是无限重试。

| 情况 | 行为 |
| --- | --- |
| 响应 2xx | 触发 open，之后逐帧派发事件 |
| 连接失败、非 2xx、流结束，等待响应头超过 10 秒，或建立后 45 秒没有收到任何字节 | 视为断线，按 1、2、4、8 秒退避，之后每 15 秒重连（远程 HTTPS 加随机抖动）；浏览器重新联网，或页面重新可见且在线时，立即重连 |
| 浏览器 offline | 断开事件流、取消在途 HTTP 并停止重连，直到重新联网或页面重新可见且在线；本机桌面端经 `host.sock` 通信，不受浏览器的 `offline` 事件影响 |
| `401 renewal-required` | 先续期凭据，成功后立即重连一次。续期失败、正在等下一次续期（桌面端页面从不自己续期），或续期后 Host 仍要求续期，都按退避重连 |
| 其他 `401` | 按退避重试；每次断线后的快照同步决定进入连接页还是只是暂时失败 |
| `deferReconnect(ms)` | 放下当前连接，此后每次重连前至少等 `ms`（与退避取较大者），直到下一条流打开 |

**open 不等于已连接。** 首次打开或重连先完成 snapshot 与 detail 的 HTTP 同步，确认选择仍有效、流仍打开且浏览器在线，`.app-shell` 的 `data-connection` 才变为 `connected`；其他取值是 `connecting`、`reconnecting`、`offline`。离线时保留已读内容。切换到列表中的会话时，并行读快照与详情；快照确认权限、会话和版本后才能采用并行读到的详情。正常切换订阅复用这次同步并保持 `connected` 状态，Host 打开订阅时的 `refresh` 会核对空档期间的版本。

重新联网或回到页面时立即同步。若事件流在这次同步完成前打开，两个入口共用同一次快照与详情读取。若同步已在断线期间结束，流打开时再查一次，补上中间的变化。

状态读取失败后点「重试」，页面重读快照及选中的会话。若当前事件流在最近 20 秒内收到过响应头、数据或心跳，就沿用它；流已断开或过久没有动静时，同时重开事件流。旧连接上的读取完成后，仍须由新连接完成自己的同步。

**`refresh` 与 `tasks-invalidated`** 在 `instanceId` 与当前 Host 相同且 revision 新于当前 snapshot 时处理；`instanceId` 不同则立即重新同步并重新绑定。收到更新的全局 `refresh` 时，浏览器中断还在等待的旧详情，先检查新快照，再读取仍可见的会话。

**重新建立与跟随。** `useHarness` 的 `resyncs` 只在重新建立状态的同步发布快照时加一：首次加载与连接页的重试、事件流首次打开或断开后重连、重新联网或页面重新可见、续期之后、任一请求发现凭据失效之后、断线时的同步，以及人按下的同步或重试。跟随变化的同步（`refresh`、`tasks-invalidated`、`task-state`、用户操作之后的刷新、选择会话）不加；排在一起的请求有一个是重新建立就算重新建立。界面用它作一次性过渡的纪元，见 [DESIGN.md](./DESIGN.md)「界面原语」。

**定时核对。** 可见且联网的页面每 30 秒读快照。只有事件流已同步、实例和设备权限未变、前后完整列表版本相同且仍列出选中会话、正文已接受该版本时，才省掉这次详情读取。重新连接、切换会话、手动同步和权威不明的轮询照常核对详情。每次发布的快照仍是新对象，其中与上一份相等的会话、审批与目录沿用原对象（会话与审批按 ID 对应），没变的行不重画。

### Host 宣布的停止与睡眠

[hostState.ts](../apps/web/src/core/hostState.ts) 只接受实例与当前 Host 相同、形状正确的通告。

- 收到 `stopping` 或 `sleeping`：记下通告，连接状态变为 `reconnecting`，以 `retryAfter` 调用 `deferReconnect`。Host 已说明暂时不应答，所以页面不按 1 秒起的退避猜测，也不在断线时立即请求快照；重新联网或页面重新可见时仍立即重连一次。
- 横幅按通告写原因与开始时间。事件流中断时，页面提示实时更新中断，并读取快照核对。若状态读取失败，但当前流最近仍收到数据或本轮列表已经应答，提示「会话状态同步失败，正在重试…」。读取没有得到应答、也没有当前连接的存活证据时，才提示「连不上」这台电脑。设备离线、Host 返回的错误或拒绝照常显示具体原因。
- 同一次同步里快照已应答、随后的会话详情得到 Host 的 4xx（401 除外）或它自己的 5xx（502–504 除外）时，这是那个会话的事（`refusesOnlySession`）：不记连接失败、不改连接状态，流已打开就标为 `connected`；`useHarness` 的 `sessionError` 只对选中会话给出原因，读到该会话后清除。无应答、401 与 502–504 照旧归连接。
- 清除通告：重连后的快照同步成功并标为 `connected`，或收到 `awake`（并立即同步）。
- 只有连接失败才按通告等待。重连得到 `401` 说明 Host 已在应答：续期解决不了时清除通告并照常请求快照，由快照决定进入连接页还是显示暂时故障。
- 桌面端页面另外显示主进程对 Host 的判断（正在重启、反复崩溃后停止自动重启、已停止、没有响应）。

### 失败的说法与旧 Host

页面上的失败只按页面知道的说（`errorMessage`，[api.ts](../apps/web/src/core/api.ts)），不把页面的错误说成网络问题：

- Host 的错误与页面写给人的文字（`ClientError`、`MessageError`）照原文。`pnpm lint` 让 `apps/web/src` 里的 `new Error` 只带 ASCII 字面量的内部代码。
- fetch 本身失败（请求或答复没有到达）在 `api()` 里变成 `NoAnswerError`。页面自己在发出前抛出的错误不算。
- 其余是页面自己的错误：写出错误名，并把错误与调用栈打印到控制台一次，不上报。

**构建号。** 每次构建页面生成构建号，`dist/web/build.json` 记下它；Host 启动时读一次，在快照的 `build` 里报告。页面的构建号比 Host 报告的新，或 Host 没有报告时，页面提示重启 Latch；只有桌面端那台 Mac 的窗口给出重启（主进程的 `restartHost`）。比 Host 旧的页面不弹提示，只由「检查更新」（[DESIGN.md](./DESIGN.md#布局)「侧栏底部」）点开时再读 `/link/build.json`，比本页新就带点并给「重新载入」；开发服务器与测试里的页面没有构建号。页面不为旧 Host 写降级。iOS 尚未比较构建号。`pnpm desktop` 在打开窗口前比较另一个构建号（`host-info` 的 `build`，见 [ARCHITECTURE.md](./ARCHITECTURE.md#host-的生命周期)「重建后启动」），空闲的旧 Host 先被重启，这条提示就不出现。

### 桌面端的转发与流

桌面端页面加载自 `latch://app/link/`。`latch` 协议注册为支持 fetch 与流式响应，主进程（[proxy.cjs](../apps/desktop/src/proxy.cjs)）经 `host.sock` 转发请求并附加设备凭据，响应体以流回传；页面关闭或取消读取时主进程断开上游。所以桌面端与浏览器用同一份事件流代码。

### 版本门禁

`ProjectionGuard` 检查三件事：

1. **选择代次。** 切换会话、绑定新的 Host 实例或使旧请求失效时更新 generation；旧的 HTTP 请求与旧事件流不能覆盖新选择。
2. **实例。** SSE 与 detail 的 `sync.instanceId` 必须等于当前 HTTP 确认的 Host；重启后的状态不与旧实例混合。
3. **版本与来源。** 同一选择中，低于已接受 revision 的 detail 丢弃。相同 revision 时 stream 优先于 HTTP：流可以更新此前的 HTTP 正文，迟到的 HTTP 与重复的 stream 都不能覆盖已接受的流正文。接受过带版本的状态后，不再接受无版本的 detail。

其他规则：

- 切换会话会复用目标会话在同权限域内进行中的预读，取消上一选择的 HTTP 请求（含已接手的预读），并重建带新 `sessionId` 的事件流。连续切换时延续已确认的连接状态，实际断线仍走重连流程。最近最多 24 个已读详情（总预算 64 MiB，单会话上限 32 MiB、50 万个槽位）按访问顺序保留在本页内存；离开会话时估算正文、工具数据和其他字段大小（已完成消息的估算按引用缓存），超出预算的详情下次直接向 Host 读取。当前会话可显示完整详情。列表仍可见且已有缓存的旧会话立即画上次已接收的正文，以该详情的 revision 和来源为起点，只接受通过版本门禁的新详情；并行预读若早于本次快照返回但经本次快照确认同权限域且仍在列表内，也立即作为暖态展示并以它的 ETag 走 `304` 核对。重读前的摘要与审批从最新快照取。
- **悬停与按下预读。** 桌面与平板上指针在侧栏会话行或「我的 Agent」列表行停留 100ms、键盘焦点到行上，或桌面主键 `pointerdown` 时，页面读这个会话的详情放进同一预读槽（至多 1 份在途、8 份待用，离开行即取消在途读取），触摸、标签页隐藏、未连接、当前会话与这台设备不能读的私有会话都不读。预读的详情只在打开时计入最近 24 个；Host 实例、权限投影变化或超出预算时丢弃。
- 每轮文件改动、变更列表、交付状态与 PR、审阅批注、生成文件、文件树、多文件夹分支、附件能力、已解析文件引用、「我的 Agent」只读视图与月度预算同样只在同权限域内存保留有界 SWR 缓存（并合并同会话并发的改动列表与轮次读取；本机撤销、暂存等写入之后的读取不并入写入之前的在途读取，后者也不回填缓存），切回会话或 Agent 时首帧立即可用；与详情缓存一样，Host 实例、设备或权限投影改变及退出时同步清空全部缓存，确认删除会话时丢弃该会话条目。当前设备收到完整列表，且列表版本不低于已读详情时，即清除其中已缺失的会话。当前会话也缺失时，立即撤下正文与审批并关闭它的流，旧流和在途详情随选择代次失效。部分列表或版本较旧时保留已读正文，等待 Host 的进一步证据。所有缓存不进浏览器存储。
- snapshot 与 `task-state` 可能交错：选中 detail 只在它的 revision 不低于 snapshot 的 revision 时覆盖列表里的摘要与审批。这条列表合并规则与正文的来源优先级分开，也不会把一个会话的 detail 写到另一个会话上。
- 事件 JSON 至少校验事件类型、版本、会话 ID 与正文的基本形状；它不是通用的不可信 JSON 导入器。消息内容按不可信文本显示。
- 设备被撤销、登记满 30 天或凭据属于别的访问地址时，页面清除会话内容并进入连接页。

### 未发送的草稿

未发送的文字按设备与会话（新会话也算一份）存在浏览器存储 `latch.drafts.<origin>.<deviceId>`，桌面端用同一页面。

- **听写。** 音频和临时转写只在输入设备上处理。识别器修订文字时，桌面和网页复用编辑器内的同一个预览文字节点，iOS 由预览视图单独订阅临时文字。完成时，最终文字作为一次编辑进入草稿。取消、切换会话或关闭输入页面后，会丢弃这次听写的迟到结果。
- **只存文字。** 附件与文件引用只在内存。存储不可用时草稿也只在内存。
- **不落盘的草稿。** 含 Host 日志会遮去的内容（`@latch-code/protocol` 的 `looksSecret`，与 `redactSecrets` 同一组规则）的草稿只在内存，不提示。私有会话的草稿与含项目文件摘录的草稿带私有标记：设备不再能读私有内容时移除，数据范围不是 `all` 时每次写入都不存。
- **写入时机。** 打开中的输入框稍后写入，离开页面时立即写入；同一设备的多个窗口只写自己改过的草稿。14 天没有改动的草稿在下次加载时丢弃。
- **删除会话时清除。** 在这里删除；打开中的会话被 Host 报告已删除；或一次完整的列表（快照的 `tasksComplete`）在能看见全部会话的设备上不再有它。打开中的会话答 404 `task-not-found` 时，也只在同一次快照完整时才算删除。列出失败、只列出一部分、已归档、因范围或私有被隐藏，都不算删除；Harness 停用或重新挂载期间保持选中。
- **撤权与退出时立即清除。** 页面一收到不再被接受的回答，就删掉这个来源下所有设备的草稿并写下共享的退出标记，所有窗口之后都不再写入；页面加载时只留当前设备的。
- **归属。** 草稿、创建 Agent 的请求与 Slash 最近项共用当前设备的归属，换设备后旧句柄不能再落盘。提交捕获当时的会话（或新会话）选择代次；同一页面里的重试按原 `requestId` 保留首次来源，卸载后失效。
- **提交与草稿。** 普通发送消费原会话的草稿，待确认提交中的文字不再重复写入未发送草稿；不来自输入框的消息（`resent`：重新发送旧消息，运行中时排队）不动输入框里的文字、附件与文件引用。回执到达前切换过会话时只结算原请求，不自动选回原会话，不清空当前输入；切走又回到原目标时，原提交被接纳或由另一窗口结算后一并清空对应输入。
- **刷新后的未知结果。** 只有原目标匹配当前输入才恢复文字，其余只恢复原请求卡片与 `requestId`。

创建 Agent 的未知请求独立于消息草稿，沿用原 `requestId`，跨窗口先取得 Web Lock 再核对同一记录。

### 再次旁支提问

浏览器在当前窗口为每个会话保留一张 `/btw` 旁支卡。卡还在时再次发送，先询问是否替换。选择「保留第一问」或退出确认，原卡、原请求和第二问草稿都保留。切换会话取消这次确认，草稿跟随原会话。手机从旁支卡返回对话只收起卡，仍可重开或用「关闭并归档」结束。

「替换并发送」只对确认时那张卡的请求 ID 生效。若首问仍在启动，收到迟到的回执后只清理首问的分叉。首问结果未知时，可保留它并用原请求重试。确认替换时不会重发首问，若它已开始但回执丢失，其分叉仍可在会话列表里找到。第二问按自身的回执或失败状态更新旁支卡。

## 原生客户端的流

源码：[native-replay.ts](../apps/host/src/native-replay.ts)、`native/ios/Sources/LatchNativeCore/` 的 `Workspace.swift`、`BodyReading.swift`、`BodyPublication.swift`、`TaskStreamProjection.swift`、`Events.swift`。

原生 HTTP/2 客户端（Swift 核心与 Node `NativeWorkspace`）用同一组 Host API 与 SSE 内容格式。网络连接不决定执行结果；后台重连在连接关闭或网络变化时重新取候选路径，从不自动重发写入。

### 手机重连

源码：`Paths.swift`、`Reconnect.swift`、`Discovery.swift`，App 侧 `PhoneModel.swift`。

刚连上、重连或回到前台时，Host 可能还没列齐会话。App 先显示 Host 已给出的行，再限次补读列表。Host 给出 `tasksComplete: true` 后即停止补读，已确认的空列表也一样。同一实例、同一修订的快照按发起读取的先后取舍，离线缓存保留较新的结果。App 用同一份发布顺序处理列表刷新、事件恢复和聊天正文附带的快照。旧正文通知晚到时，已显示的列表得以保留，通知仍按实际应用回执确认。短暂切后台回来后先更新列表。原会话暂未列出时等待补齐，列出后用仍有效的窗口读一次正文；完整列表确认它已不可见时退回列表。用户已切页、换电脑或窗口失效时取消这次恢复。后续由事件流或轮询更新，离线时可在列表里立即重试连接。

- **先浏览再拨。** 存储打开时就开始 Bonjour 浏览；发现密钥与网络不变时不重建。还没有浏览结果时，直连候选最多等 500 ms，同时中继照常竞速；到时没有结果不记失败。
- **中继何时等。** 首次拨号有已知直连候选时中继等 250 ms，当前网关上次赢的是直连时等 600 ms；否则立即拨。用户主动选了连接簿中的局域网地址或扫描该 Mac 的新二维码时，已配对手机也尝试这些地址。通过身份和权限核验后，可在当前网络内复用已连通的地址；换网时清除。正在使用的连接失效后，直连与签名连接簿里可用的中继同时尝试。若所有可用中继都在冷却，按 App 退避重拨最早结束冷却的一条。只有通过 Host 身份和设备核验的连接可以接手。
- **网络变化。** 首个路径回调作为基准。网络变化时刷新发现结果，保留仍然健康的连接；正在恢复的工作台可以提前结束退避。前台只响应当前连接的关闭，旧连接晚到的关闭通知不影响已经接手的连接。
- **从中继切换路径。** 发现当前电脑的直连地址，或签名连接簿调整首选中继后，手机等待当前连接空闲。直连先拨，首选中继也能接手。新连接通过撤销与窗口核验（`verification/resume`）后才关闭旧连接。切换失败时继续使用原中继。当前连接被替换或目标改变时结束旧的等待。未知写入保留原 `requestId`。
- **核验并发。** 新连接上撤销与快照同时发出，先判撤销，被撤销时不解析快照；持有窗口或恢复证明时，先复核窗口再读快照。Face ID 关闭且没有窗口时，路径装上后就取验证质询，验证用掉它；质询会让本设备旧窗口失效，所以有窗口、恢复证明或验证在途时不取。
- **判活。** 已配对工作台的直连每 2 秒发 HTTP/2 PING，连续两次未收到应答后关闭。该连接收到系统路径变化或不可用的通知时，立即发 PING 核实。中继保持 10 秒间隔。
- **计时。** 每轮的阶段（回前台、存储、首个浏览结果、候选、各候选连接与核验、安装、验证、首个事件）只记阶段、路径种类与毫秒，存在内存环形缓冲里，不记地址、ID 或秘密。

### 重放与游标

- **独立序号。** 原生业务 SSE 在 Host 运行代次内有自己的连续序号与有界的重放日志（数量与字节分别封顶），保存不可变的 canonical 完整事件。它与 revision 分开：一个批次可以有多个事件。
- **SSE `id`。** 完整帧与追加帧的 `id` 都是该事件的 canonical 游标，不用 revision 或订阅序号代替；心跳与 `resumed` 注释帧也带游标。
- **续接。** 请求带 `resumeEpoch` 与 `resumeAfter`（不合法时 400 `invalid-resume`），在同样的设备与正文窗口校验下接续；单会话积压超过 8 帧或 256 KiB 时合并只发最新一条 `task-state`，超过 400 KiB 且协商 `delta-v1` 的原生流直接发整形后的尾窗，避免触发流控断链循环。日志已淘汰或 Host 重启时要求重新同步快照与详情。
- **只为可能续接的会话留正文。** 日志只保存有原生流正在读、或最后一条原生流关闭后 90 秒内（App 后台保留加重连退避）的会话的 `task-state`；其他会话的正文不序列化也不入日志。过了这段时间第一次略过的正文在日志里记一条该会话的 `refresh`，从更早游标续接的手机重放它后重读该会话。游标早于该会话这次记录的开始、不早于那条 `refresh`（之后该会话没有开过流，这个游标来自别处，之后略过的正文不在日志里），或会话没有记录时，返回 checkpoint。至多同时为 64 个会话留正文，最久没有原生流的先让出，让出前同样记一条 `refresh`。
- **响应压缩与中继帧。** 非鉴权、非凭据/配对/设备/模型/MCP 路由且 ≥ 1 KiB 的 JSON 与文本文件响应按 `accept-encoding` 协商 `br` 或 `gzip`；Swift 客户端按单响应预算逐块流式解压并校验 gzip 尾部，超限即拒。外层中继 3 s cover 结束后不再拆分 12 KiB 帧。
- **未入日志的事件。** 即时 checkpoint 带 `resumeRequired`，并清掉追加基线。超过单帧上限的正文在原生日志中记作 `refresh`，只送给选中该会话且仍有权限的读者。通用刷新仍发给所有可见范围内的读者。
- **先应用再确认。** 客户端只在应用事件之后推进游标；列表快照的更新不能确认尚未应用的会话正文。
- **Swift 的游标。** `NativeWorkspace` 加密保存至多 16 个流的已应用 epoch、sequence 与 revision，列表与各会话分别确认。`accepts` 不推进进度，应用后才 `acknowledge`，确认前复核流的连接代次与正文 lease。窗口过期、旧连接迟到或其他选中会话的事件不确认。缓冲溢出只清除该流的恢复游标并要求 checkpoint，不撤销登记身份。确认先记在内存，约 1.5 秒合并写一次；退到后台、保持期开始、锁定与关闭前立即写入。丢掉的一次写入只让下次从更早的游标续接，Host 按日志或 checkpoint 补齐，不会跳过事件。列表流的心跳只记存活时间，没有待应用事件时确认游标，不重读列表。
- **Node 的路径切换。** `NativeWorkspace` 在安装新路径前恢复正文回执并读取 checkpoint；同一 Host 实例的 revision 只能前进，新路径失败时保留旧连接，迟到的快照不覆盖当前路径。
- **检查先于编码。** 正文窗口、scope、积压与原生 padding 的活跃状态先于追加编码检查；连接关闭时清掉活跃标记。活跃状态只决定控制连接的网格；显式传输的大块连接开连接 3.5 s 后不按时钟发，传输中不发哑单元，静默一秒后把总量补到大小档。
- **手机的节拍。** 手机按 Host 的同一规则（`PaddingClock`，Swift `NativePaddingPacer`）：有待发数据、2 s 内有过，或在 approve、deny、cancel 后的 15 s 保护期内，走 40 ms 网格，否则 250 ms；写入或保护把定时器提前到下一个 40 ms 格。单元平时是小档，大档仍只在 5 s 边界、待发超过 4 KiB 且不在保护期时开启；开连接 3.5 s 内大档仍走 250 ms 格，因为手机的外层 cover 没有写出回执，每 40 ms 只排得出一个大单元。漏过的格子跳过，不补发。旁观者因此看得出手机何时在用（Mac 一侧本来就看得出），看不出格子里单个请求的大小与时刻。Node 的 `client` 角色（link-client 的 `NativeWorkspace`、传输插件与测试里代表手机的客户端）仍按 250 ms。
- **连接设置。** 原生连接设置的写入用持久的请求编号与配置哈希确认结果，重试发原始内容，超时不生成新编号。设备的原生访问状态由 Host 判定；手机当前快照的正文期限只属于当前连接。

### 正文阅读与发布

Swift 的选中会话经独立的正文阅读接口接收追加帧；列表流保持完整模式，`events(for:incremental:)` 只在显式传 `true` 时协商。

iPhone 和 iPad 对当前会话的详情读取协商 `reader-v1`。不带 `row` 的读取总是回普通详情，手机总是按对话显示、可回复；Host 不再为它回 `transcript-v1`，旧 Host 回 `transcript-v1` 时手机显示普通的读取失败与重试。完整详情（投影后）按手机重新编码的大小（Swift 把 `1e-7` 写成 `1e-07`，`nativeJsonGrowth`）不超过 1 MiB、10,000 条消息，且通过原生 JSON 的结构检查（`native-json.ts`：深度 48、对象 512 键、键 256 字节、字符串 1 MiB、整数绝对值 2^53−1、无孤立代理项）时原样返回。否则 Host 整形后回最新的一段，带 `messageWindow: { start, total, clipped? }`；`start` 为 0 时也带，复制为 Markdown、「复制到这里为止」、查找标轮次与每秒一次的重读节流都以它为准。大小只按投影后的内容计。客户端按 Host 的拼写计大小与缓存（`/` 不转义）。旧手机的 `window=tail`（以及 `row=state`、`row=latest`）仍收；`window=tail` 总是回整形后带 `messageWindow` 的一段。

- **非消息字段**先修结构：摘要与排队只把孤立代理项换成 U+FFFD，审批与提问不改一字节，违反即整次读取报 413 `task-state-too-large`；`liveText`、`liveReasoning` 保留末尾；其余违反结构的字段去掉。再控制在 128 KiB 内，按固定顺序让出：`contextSteps`、`contextEvents`、`requestContext`、`usageReport`、`results`、`fileChanges`（保留放得下的前几项并标 `truncated`）、`plan`、`liveReasoning`、`liveText`（两者保留末尾），然后是其余 4 KiB 以上、不必保留的字段，大的先去。让出的字段名写进 `messageWindow.clipped`。仍超出时，必须保留的部分最多把窗口撑到 1 MiB 减去一条消息与余量，再超才报 413。
- **消息**从最新往前取，单条至多 128 KiB，总量至多 384 KiB（必需字段撑大时随之放宽），至少取最新一条。放不下或结构不合的消息换成替身：同一 `id`、`role`、时间与状态，正文、思考、工具输入与输出保留开头和结尾（中间为 `…`），结构超限的字段去掉，`clipped` 列出缩短的部分（`text`、`reasoning`、`input`、`output`、`details`）。`clipped` 只在响应里出现，不写入存储。
- **更早的消息**按需读：`?format=reader-v1&before=<index>` 回 `{ bodyFormat: 'messages-v1', sessionId, messages, messageWindow: { start, total }, following?, sync }`，即 `before` 之前至多 256 条中放得进 384 KiB 的最新一段，消息同样可为替身；`following` 是 `before` 处消息的 ID，手机据此确认这一段与手上的内容相接。读取经同一详情权限、私有会话检查与数据范围投影，取自 Host 的完整详情。`before` 不能与 `row`、`window` 同用，为 0 或格式不对回 400 `transcript-page-invalid`，大于消息总数回 409 `transcript-page-changed`。
- **全文**按 `row=<index>&fields=<text|reasoning|input|output|details>&part=<n>`（可选 `pageUnits=12000..96000`，默认 12,000）读一条消息的一个字段，回 `transcript-v1` 页（带 `messageId`），相邻页在同一个 Unicode 标量边界切开；续读须匹配同一记录与投影内容的版本，变化后回 409。普通 Standard 和 ACP 会话按索引只读这一条消息。
- **条件重验与预取。** 网页与不带 `row` 与 `before` 的 `reader-v1` 详情响应均附带基于 `instanceId` 与去掉易变 `sync.revision` 的投影内容计算的 `ETag`；客户端同实例同 `dataScope` 复读时携带 `If-None-Match`，内容未变经权限复核后返回 `304 Not Modified`（带 `etag`、`x-latch-instance`、`x-latch-revision`），客户端只推进修订号并保留内存消息对象与已稳定回合。`NativeWorkspace` 仅在持有有效 `BodyLease` 时维护有界内存会话缓存（至多 12 个）并提供只读 `prefetchDetail`（不改游标、阅读代次或已读回执）；App 仅在已确认实时列表且窗口有效时对可见列表顶部会话做单并发预热，绝不自开窗口或触发 Face ID。
- **图片缩略图、预览与图表缓存。** 项目图片与附件支持 `?variant=thumb&max=360|960|1600`，由 Host 在空环境与 0700 临时目录中调用 `/usr/bin/sips` 生成 ≤ 512 KiB 的 JPEG 缩略图并做有界内存 LRU 缓存（命中缓存前仍复核文件描述符身份、权限、密钥策略与 `If-Match`）；附件另提供 `POST /link/api/attachments/resolve`（至多 64 项）批量签发句柄，权限或不存在均归为 `missing`。网页与桌面端按当前 `snapshotAuthority` 维护纯内存有界 LRU（不进浏览器存储，权限变化、登出或会话移除时立即清空）：合并 12ms 窗口内的文件与附件 `resolve`、打开或悬停预取会话尾部媒体、未缓存的图片进入滚动视口上下 800px 后才排队，取得名额就开始读取（至多 6 个名额，Host 每设备上限为 8），并缓存已渲染的 Mermaid/SVG 图表与尺寸。iOS 仅在持有有效 `BodyLease` 时按有界 LRU 加密缓存已验证缩略图、大图预览与会话内嵌图片元数据索引（独立 64 MiB / 512 项配额，锁定/过期不可读，`purge` 清空）：附件优先按 `(id, sha256)` 命中加密缓存跳过 `resolve`，Markdown 内嵌图片按批次 `resolve` 并按已知尺寸预留占位盒、ETag 变化或降权立即失效；Mermaid 图表与大图预览按当前窗口做内存 LRU 缓存，不再落盘解密临时文件。

手机把读到的更早消息只放在内存里，接在尾窗之上，按绝对索引对齐；向上滚动时可提前预取下一页并预热解析，到达顶部前无缝衔接；尾窗每次重读时保留，重叠部分去掉，衔接不上（缺口、回退、ID 不符或已是完整详情）就丢弃。换会话、正文窗口关闭、失去读取权限、总数变少或 409 时也丢弃。它们不进缓存、不确认正文游标。窗口会话的流帧照旧是 `refresh`，手机重读正文至多每秒一次；Host 发布流帧前同样检查原生 JSON 结构，不合格的状态帧降为 `refresh`。

**投影与发布门。**

- `NativeTaskStreamProjection` 是与网页流影子同一契约的纯值投影，不接受 HTTP 更新。
- `NativeTaskPublicationGate` 按实例、会话、选择与连接票据、revision 与来源优先级筛选 HTTP 与流的候选。替换连接使旧票据失效，但不降低版本地板。
- 候选与票据都不是正文 lease，不能用来确认原生游标。

**阅读对象。**

- `beginBody` 绑定当前实例、会话、Workspace 与已有的正文窗口，不签名也不开新窗口。
- 网络 collector 给每帧附上公开解析器构造不出的 reader 身份与连续序号；跨 reader、旧连接或旧选择的事件进不了影子。
- 新的打开意图先取消并等旧的打开过程关闭。收到响应头之前的取消也关闭实际的 HTTP/2 子流。Swift 客户端创建子流失败时，同时结束等待该子流响应的请求。响应处理器提前移除时也结束等待，发出的写入仍按原请求核对结果。

**发布回执。**

- `readBody` 与 `receive` 只给出外部构造不了的 `NativeBodyUpdate`。消费者在 `@MainActor NativeBodyPublication.apply` 的同步回调里核对自己的活动选择并赋值，返回 `true` 才得到 `NativeBodyApplied`；返回 `false`、重入、失去窗口或旧选择都不推进发布门。
- 回执只证明回调接受了值，不证明屏幕已绘制；App 仍负责关闭窗口、退到后台与切换页面后的撤下。
- 只有 `Workspace.applied` 接受发布回执后，才推进 `detailRevisions`、已应用来源与原生游标。新的正文 reader 拒绝旧的数字版 `acknowledge`。
- 正文与列表快照分别确认：较旧的 HTTP 正文可以被拒绝，同时应用更新的快照。`refresh` 与 `tasks-invalidated` 是元数据屏障，之后的正文或心跳不能越过尚未应用的屏障。
- 待处理记录与待确认候选各至多 8 条，只存证明元数据。槽位满时，已被应用回执覆盖的相邻正文与心跳证明可以合成一条；尚未应用的正文与所有快照屏障不合并，不跳过网络帧。
- 持久化在写盘与身份复核完成后，只清除本次写入捕获的序号前缀，不清等待期间形成的新证明。尚未应用的新候选不当成旧回执的缓存。

**修复。**

- 解析失败、缺帧或待应用记录耗尽时关闭旧流，至多做一次完整帧修复，此后这个阅读对象不再协商追加；第二次失败交还调用方。
- 同一阅读代次重开网络流时保留修复次数与发布地板，新建阅读对象绕不过限额。App 也记下 collector 在 `receive` 之前报告的坏帧与队列溢出。
- 元数据 notice 与恢复用的 HTTP 读取遇到网络不可用或明确的 408、5xx 时，在同一阅读内只重试一次；仍失败就关闭它所属的那条流，把错误交给 SSE 恢复，不能丢下元数据屏障等下一帧。过期不重试；旧读取的失败不关闭新 reader。
- 修复结果带固定的来源类别与有界计数，只供 `LatchScreens` 诊断；正常 App 不输出正文或修复日志。

**App 的使用。**

- `openSession` 与 `refresh` 走同一条 `readBody` 与发布路径，HTTP 详情不直接覆盖已发布的较新的流。
- 每帧先 `receive`，100ms 内只合并已校验的候选；元数据 notice 独立读取与发布。真正赋值后才提交 `applied` 回执；范围变化使 `adoptSnapshot` 撤下内容时，本次赋值停止且不出回执。
- 摘要取哪一份：同实例、同会话、非缓存且正文的 `sync.revision` 不低于快照的 `revision` 时用正文，否则用列表。两个版本都来自 Host 的全局计数，不用 Driver 的 `cursor`。已接受的正文摘要只替换快照里已有的同 ID 行。
- 切会话、换 Host、窗口与权限撤下时同步清掉待发布状态；替换连接保留发布地板，旧的网络证据失效。离线缓存的展示没有应用回执。

**编码边界。**

- 身份按 UTF-8 字节精确比较，长度按 UTF-16 单元与网页对齐。`JSONDecoder` 拒绝非法 UTF-8 与未配对的 surrogate。
- 原生输入与重建出的候选都受 `NativeJSON` 的 1 MiB、深度、数组与对象宽度限制；候选编码后再读回以确认，成本随历史增长。
- 原生时钟只接受完整的 ISO 时间，网页的 `Date.parse` 还接受只有日期的写法；共享向量 `packages/testkit/vectors/task-delta-v1.json` 写明这一区别，以及原生表示不了含非法 surrogate 的完整正文。
- 完整帧里的未知事实保留，追加帧里的未知字段拒绝。

SDK 编译与互操作用例不证明真机上的收益、键盘交互与 CPU 预算。

### 正文窗口

原生正文窗口绑定已认证的连接与 App 的打开回执，到期后正文流停止，列表仍可读。

- **到期只撤正文。** 到期撤下该窗口的正文与预览，不把仍有效的 HTTP/2 连接标为离线。事件流在响应头之前或之后遇到同一租约到期都报 `expired`；断流、超时或普通 5xx 不冒充到期。
- **按租约失效。** 事件打开与失效绑定同一个不透明租约，按租约身份原子失效；旧窗口与没有窗口的迟到应答关不掉新窗口。
- **新窗口。** 绑定新窗口不改会话选择、草稿或附件，但先撤旧正文、预览与本地文件编辑的显示；晚回的缓存仍核对原租约。文件编辑的未知请求留在待确认存储里，撤下编辑页不等于放弃写入。
- **范围变化不是到期。** 已验证的同实例 checkpoint 的权限范围变化只使阅读对象失效（`bodyAccessChanged`），真正过期的 lease 优先。App 先撤下内容再读一次元数据；只有窗口仍有效、设备仍有 `view` 且会话仍在可见列表时才重建阅读，沿用已用掉的修复次数，不签新窗口。
- **窗口外仍可用。** 取消与不带附言的拒绝只返回回执，写入结果未知时保留原 `requestId`。
- **待办正文。** 要求、发言、回复、PR 评论与检查日志走各自的正文路由，继续验证原生窗口。无窗口时快照不给私有待办或其成员关系，只列非私有待办的摘要，省去备注与提议。客户端切换窗口、进后台、锁屏或失去访问时撤下已读内容。

### 原生私有页面的到期恢复

Face ID 关闭时，前台原阅读意图的正文窗口到期后沿原验证入口自动恢复；开启时保留明确的「查看」入口，由人打开。关闭 Face ID 不绕过 Host 的正文验证。

- 我的 Agent 列表与人物话题都先验证并刷新私有快照，再沿 `refresh` 读仍选中的话题。单个话题的 detail 不能把 `PhonePrivateSnapshot.confirmed` 置为真，也不靠恢复流下一次碰巧的通知补齐快照。
- 恢复开始时固定 Host 代次、页面、Agent 路径、会话与阅读代次；验证晚回后不为已切换的意图读私有内容。
- 恢复频率限制、后台撤下与未知写入的回执不变。
- **短暂后台。** 进后台立即撤下正文与预览，但连接、工作区与内存里的窗口令牌最多留 30 s（`beginBackgroundTask`），期间不拨号、不开流、不轮询。回到前台时由 Host 经 `verification/resume` 在原连接上复核窗口，不延长到期时间；复核不过则只剩列表。锁屏、保护数据不可用、撤销、连接断开、网络变化、切换电脑或到时立即全部拆除。

### 原生待办

「会话 | 待办」切换要求 Host 同时声明 `workItems` 与 `workItemTurns`。任务状态读快照的 `items[].board`，发言和回复走同一条待办的详情接口。逐页读取讨论，较早的待处理发言按 `board.postId` 单取。完整回复始终沿同一个消息 ID 与 Unicode 码点偏移读，逐页核对会话和输入消息的来源。

待办正文、发言、回复、证据与日志使用已有的原生正文窗口。待办详情仅为当前待处理来源读取会话正文，按会话、原轮和决定 ID 核实，临时显示问题或审批摘要。离开详情、关闭窗口或来源失效时取消读取，迟到的结果不能替换当前卡片。进入原回合后再次核实当前决定，点导航不会提交答案或审批。读取按 Host 实例、连接、选择与正文租约复核。断线、切换或到期时撤下正文与证据。断线后保留选中的待办 ID，重连按新连接读回。正文租约有效与网络接口未变都不能恢复上一条连接的待办内容。安装新传输时，Workspace 同时交付新连接代次、通过验证的快照和正文租约。即使在线换路恢复同一租约，旧连接读取的待办内容也会撤下。一次由多个 HTTP 请求组成的读取与最后一次发布都核对这个代次。

iOS 在团队关系到达前展示可读的会话摘要。点选缓存行时，手机只记录本次选择。当前连接的列表确认会话可读后，才走原有正文验证与读取流程。部分列表缺少该会话时继续等待；完整列表确认它已不可见时返回列表。

离线缓存只写已采纳的列表快照。并发写入按采纳顺序比较，同实例的磁盘修订不回退。新实例须随实际连接安装。离线快照仅保留非私有待办的列表信息，移除私有待办、提议、正文、归属引用和从发言得到的待处理状态。App 锁定时立刻撤下界面，并排队收尾最后一份投影、锁定旧资料库。前台重开等收尾后再复核打开代次和系统保护数据。若收尾既不能写入也不能清除旧快照，本进程要等该电脑的新连接保存已验证快照后才允许使用其离线缓存。设备撤销时撤下页面内容。Face ID 关闭时，前台的待办读取意图沿既有入口恢复。

从投递打开的原回合以会话与用户消息定位。来源离开可读会话列表后撤下原回复、行级证据和来源页面。列表不完整时只说明来源暂未确认。人的讨论发言仍按待办的权限显示，来源恢复后要重读回复。 如果已读过的早期分页含被撤下的回复，来源恢复时从最新页的游标重新开放读取。要处理待回答或审批的请求，还须匹配当前运行 ID 与 Host 指定的决定 ID。历史消息可读，决定结算后原回合仍可打开。问答、审批与停止沿用原生会话提交与回执，未知时复用原请求。打开普通会话仍可按现有会话流程继续。回退在同一个待办的详情栈内保留位置。

### iPhone 与 iPad 的连接和写入

- **SSE 失败只说明这条流失败。** App 在原连接上读一次经过校验的快照：成功才保持在线并退避重开事件流，失败才进入连接恢复。重试间隔从 0.5 秒增到 30 秒，收到心跳或持续有效的事件后复位。重开用真实的正文租约，不续期、不重放写入；迟到的成功不能覆盖新选择或新窗口。
- **短暂断链。** 工作台保留当前会话和未发送的草稿，后台尝试恢复，发送键在连接可用后恢复。只有当前连接的关闭或列表、事件流探测失败才启动恢复。没有可拨中继时，首轮失败或断链达到 6 秒即显示离线。有可拨中继时给握手留出时间，首轮失败可自动再试一次。两轮均失败或从确认断链起达到 24 秒，页面显示离线并继续重试。正文只在有效授权窗口内可读。
- **已打开会话的草稿。** 输入时按会话保存在本机内存。普通 Code 会话已打开正文且窗口仍有效时，断链期间可继续输入，恢复连接后可发送。正文窗口关闭时隐藏文字，重新核验后回到同一会话可继续编辑。输入框离开页面时不回写。App 锁定、换电脑、设备撤销或 Host 实例及权限范围变化时清空。
- **成员派活。** 带队会话通过 `@` 派给成员时，一次请求提交一轮，成员各收到一份去掉提及标记的任务。成功回执只清除同一会话中仍与提交内容一致的草稿。回执丢失时保留未知，可查看带队会话后手动结束等待。Host 只保留最近 32 轮历史，手机不会再次提交这轮派活。
- **写入一次一个。** 发送、追加（`steer: true`）、排队、改权限、模型或思考、分叉、重试与审批选项都带持久的 `requestId`，结果未知时原样重试，一次只有一个待确认。结果未知的写入在会话列表与会话里都能重试，否则看不见的那一个会挡住之后的所有写入。
- **停止**等到 Host 结算（至多 45 秒），上一个未确认前不发下一个。
- **放弃这次提交**（新会话的第一条与会话的下一条）：先重新读该会话，已列出带这个 `requestId` 的用户消息就按已送达结算并撤掉这个会话的清空上下文选择；否则在本设备放下它，文字接回输入框（`PhonePending`）。
- **普通请求。** 重命名、置顶、归档与删除不带 `requestId`、不留待确认；失败或没有答复时说明一次并重读列表，以 Host 列出的为准。
- **搜索。** 正文搜索（`POST /search`）只在有效窗口内发，结果只在内存、不进离线缓存；Host 一次只做一个搜索，429 时保留上次的结果。
- **文件汇总。** 回合的文件汇总按 Host 固定的 `folders` 与 `cwd` 区分完整的文件身份，合并同一文件的绝对与相对引用，不合并不同目录的同名文件；路径按 UTF-8 字节比较，不把 Unicode 规范等价的字符串当作同一文件。这只影响显示与计数，打开文件仍由 Host 按根权限核对。

## 消息、审批与取消

内置个人聊天用当前档位核对发送、追加和排队派发所需的审批权限。已接收的相同请求仍能核对原回执。排队文字因档位变化暂时发不出时保留在队列里。

自建助手改绑工作电脑后，原 Host 仍能核对已经接收的发送和追加。Host 在 `sessions-meta.json` 保存原会话、设备、请求 ID、请求体的 SHA-256 和接收方式，保留最近 4096 条，删除会话时一并清除。重试需来自原设备且请求内容一致。仅有旧消息或尚未结算的请求时，Host 保留「发送结果尚未确认」。排队请求继续沿用原有的队列回执。

源码：[runtime.ts](../packages/core/src/runtime.ts)、[Transcript.tsx](../apps/web/src/components/Transcript.tsx)、[ToolCard.tsx](../apps/web/src/components/ToolCard.tsx)、[conversation.ts](../apps/web/src/conversation.ts)、[approvalDecision.ts](../apps/web/src/core/approvalDecision.ts)、[cancelRequest.ts](../apps/web/src/core/cancelRequest.ts)。

**消息身份。**

- 每次模型调用在收到文字前创建 `liveMessageId`。文字只更新内存里的累计 `liveText`，思考更新 `liveReasoning`。正常完成或异常保留部分内容时，最终的 assistant 消息沿用这个 ID，思考存在它的 `reasoning` 里。
- detail 不同时给出同 ID 的 live 消息与已提交消息。
- Harness 说这条回复中途断开、从头重新生成时（profile 的 `readRetry`，见 [HARNESSES.md](HARNESSES.md#通知与压缩)），`liveText` 清空后重新累计，ID 不变。
- 页面按 `message.id` 渲染并给每行 `data-message-id`。按回合分组、把过程折叠成一行都只是排列方式：被折叠的行仍挂在 `hidden="until-found"` 的容器里，文档里行的顺序与身份不变。
- 流式帧不重绘历史行；尾轮转为历史或完整快照补入较早的轮次时，原轮次沿用原来的 key，保留展开、选择、复制与查找锚点。

**工具与结算的顺序。**

- 收到完整的模型终止事件后，先持久化助手文字与工具批次，再串行执行工具。Provider 不能在 finish 之后继续发内容，缺少 finish 视为失败；Standard 不派发那次未确认的工具调用。普通 chat 模式遇到工具调用明确失败，不执行后隐藏记录。
- 工具消息的 ID 是 `tool:<callId>`，按 `queued → awaiting-approval（需要时）→ running → completed/failed/cancelled` 更新同一行。拒绝不经过 `running`。
- 模型流截断或取消时尽量保留已收到的正文，并标为失败或已停止；崩溃前尚未结算的内存文字可能丢失。被中断的工具结果可能未知，不自动重放也不回滚。

**审批的位置与顺序。**

- 审批显示在输入框上方的抽屉里，不进入对话；带 `toolCallId` 时用 `tool:<toolCallId>` 那一行的文字与差异。按钮来自 `Approval.options`，缺省为允许与拒绝；当前设备能看到哪些由风险等级与设备权限决定（[DESIGN.md](./DESIGN.md)）。
- 审批的认领在异步等待之前完成，重复或迟到的决定失败；同一审批的决定在 Host 上串行处理。

**运行与活动。**

- 每次运行（创建或一次输入触发）有自己的 `TaskSummary.runId`，由 Driver 在运行开始时写入会话并持久化；不记录运行的外部 Driver 不提供它。
- `activity` 是 `tracking / starting / model / tool / approval / cancelling`，`since` 只在阶段变化时更新；它不是百分比进度。`tracking` 是一轮开始前记录项目目录的现状（用来列出这一轮改了哪些文件），大项目里可能要一会儿；摘要的 `live.activity` 没有对应的值，这时 ACP 仍是 `starting`，内置 Harness 仍是 `model`。`plan` 是 Harness 报告的最新计划（整体替换），`config` 是 Harness 允许修改的会话选项。
- 已有会话的下一条在恢复会话期间还没有记录时，摘要也投影为 `running` 与 `starting`，带这一轮新的 `runId`，不带上一轮的 `runOutcome` 与 `runEnd`。所以这时停止能停到这一轮，记为已发送、在送到 Agent 之前停止的一轮。
- 网页与桌面端在本轮回复位置显示等待提示。新提问尚未到达时，上一轮保留原来的回复和结束信息。流式推理或回答会接替占位。有活动工具摘要时，本轮计时并入该行；工具完成后仍在等回复时，等待提示回到工具记录之后。带 `harnessQueue` 时提示写「排队中」，有位置时写「排队中 · 第 N 位」，悬停看程序原话；列表行写「排队」。
- **取消等真实结算。** 取消请求 Provider 与工具中止，等实际结束与状态提交后才确认；只是网络请求失败时，界面不能说已取消。

经 `api.ts` 发出的请求在 `429 rate-limited` 且 `retryAfter` 不超过 5 秒时自动等待并重试一次：被限速的请求没有执行，重试是安全的。

撤销之后的第一条用户消息，文字最前面带一段给 Agent 的说明，消息文字就是实际发出的内容。

### 审批决定的请求 ID 与回执

`POST /link/api/approvals/:id` 的请求体为 `{ decision, optionId?, requestId?, note? }`。`note` 是拒绝时给 Harness 的说明；同一说明的重试用同一个 `requestId`，换一句说明算换一个选择。浏览器总是带 `requestId`：每个审批上的每个选择一个（`DecisionRequests`），同一页面同一审批同时只发出一个决定。

- **结果未知时重用。** 网络错误、超时（15 秒）、408 或 5xx 时结果未知，`requestId` 保留，重试或再按同一个按钮都重发同一请求。审批从快照里消失（已由某台设备结算）时提示随之去掉。这台设备此刻不能重发（Harness 未连接、权限变了、原选项已不在）时，卡片仍写结果未知，只给「核对」：重新读取会话，审批已结算就随之消失，否则保持未知。[确定的拒绝](#确定的拒绝)与其他明确回答之后丢弃 `requestId`。换一个选择总是用新的 `requestId`。
- **回执。** Host 接受后返回 `{ accepted: true, receipt: { approvalId, decision, optionId?, at } }`。同一设备用同一 `requestId` 重发时返回原回执并带 `replay: true`，不再决定也不再审计。
- **已被处理。** 其他情况下，已处理或已失效的审批返回 `409 approval-settled`，`decidedBy` 为 `{ kind: 'device', self, deviceName, decision, optionKind, at }`，或 `{ kind: 'system' }`（会话结束或取消使其失效）。`deviceName` 是作出决定的设备当前的名称，Host 已不认识它时为空。
- **客户端的判断。** 本设备此前作了同一决定（有 `optionKind` 时还要求选项类别相同）视为已生效；作了不同的选择时提示本次选择未生效；由其他设备处理时写出设备名，设备名为空或不合设备名称规则时、以及 `system`，只说该审批已结束。
- **随会话保存。** 决定记录（审批 ID、`requestId`、设备 ID、决定与选项、时间）在回答之前写入数据目录的 `sessions-meta.json`，所以 Host 重启后同一 `requestId` 仍得到原回执，其他设备仍得到 `decidedBy`。记录保留 7 天，每台设备至多 1 万条、合计至多 10 万条，最旧的先删；删除会话时一并删除。
- **写入失败不挡决定。** 决定照常生效，记录留在内存并进入下一次写入，日志记下失败。
- **决定不弹确认。** 允许与拒绝都由设备的权限范围决定。

### 取消的请求 ID 与回执

`POST /link/api/tasks/:id/cancel` 的请求体为 `{ requestId?, runId? }`，两项都可选。页面总是带 `requestId`，并带它显示的那次运行的 `runId`（摘要里有时）。同一会话同一次运行的停止在结果未知时重用同一个 `requestId`，明确回答之后丢弃；运行变了就用新的。旧运行的迟到回执只结算对应请求。

- **只停止指名的运行。** `runId` 与会话当前的运行不同时，Host 不停止任何东西，回答 `ended` 且不带 `status`；相同但已结束时回答 `ended` 与它结束时的状态。不带 `runId` 的请求停止正在进行的运行，没有时回答 `ended`。
- **先审计，再核对，再停止。** 指名的运行仍在进行时（Driver 列不出该会话、Host 无从判断时也一样），Host 先审计 `task.cancelled`（detail 含 `runId`），再把 `runId` 交给 Driver。Driver 在开始取消的同一步核对它，所以审计期间结束、又开始的新一轮不会被停止。
- **结算后才回答。** 运行真正结算后回答 `stopped` 与结算后的状态（通常是 `cancelled`；结算前刚好完成时是 `idle`）。
- **回执。** `{ accepted: true, receipt: { sessionId, requestId?, runId?, outcome: 'stopped' | 'ended', status?, at } }`。带 `requestId` 的回执与审批决定一样随会话保存（同样的期限与上限，按会话、设备与 `requestId` 区分）。
- **重试。** 同一设备在同一会话用同一 `requestId` 重试，包括 Host 重启之后与该会话的 Driver 未能挂载时，都得到原回执并带 `replay: true`，不再审计或取消。同一 `requestId` 换了 `runId` 返回 409 `request-conflict`。同一请求的两个副本同时到达时，后到的等前一个结算，得到同一份回执。
- **强制停止。** 回执带这次运行的 `runEnd`（见[运行的真实状态](#运行的真实状态)）：`reason` 为 `forced-stop` 时，`unknownResultCount` 说明有几条命令结果未知。回执不带它们的名称，因为原生客户端在正文窗口之外也能取消。
- **页面。** 回答 `ended` 时立即结束「正在停止」，并说明是这一轮已结束，还是要停的那一轮已结束而新的一轮仍在运行。不带回执的回答（旧 Host）让页面照旧等会话状态变化。

### 会话设置的写入

权限、模型、思考与输入框的「⋯」共用一道写入门禁，未知结果按会话保留原始请求。

- 切换权限后立即发送或重发，页面先等这次换档成功。点击发送后还在上传附件时切换权限，同样在上传完成后核对。若换档被拒绝，保留草稿和附件供人决定是否再次发送。若结果未知，先核对或放弃这次换档，再发送消息。
- 换档处理中或结果未知时，队列里的「发送」和「引导」暂停，排队消息仍可编辑或移除。
- 未知时不出红色横幅，给出核对、重试同一请求与放弃。核对请 Host 向 Agent 读取当前设置后结算；Agent 忙、读不到或读到第三个值时仍未知。重试同一请求只得到回执。两者都不再发送修改。结算后再选才用新的 `requestId`。
- 放弃只在这个页面上放下，Host 的回执不变，原 `requestId` 不再发送。
- 没有配置回执的 Host：只有真实配置已读回目标值才解除未知，不能把一个仍旧的值当成失败。
- 项目目录失效的确定拒绝由项目恢复面板承接，保留可编辑的草稿；结果未知时不能转成一次新的分叉。

Harness 的进程级换档在空闲时结束旧进程并恢复同一外部会话，准备与恢复期间拒绝发送、追加与其他配置写入（[HARNESSES.md](./HARNESSES.md)）。

### 旁问的回复归属

项目会话概览复用设备已获准读取的会话摘要；切项目、筛标题和查看项目计数都不逐条读取会话正文。聊天里的项目来源只根据已完成的项目查询工具结果解析 ID，显示和打开时重新按当前 Host 的项目、可见范围及会话归属核对。撤权或失去原聊天时撤下返回入口；断线时缓存状态不代表最新结果。

Code 中的旁问只在发起设备和来源处展示。客户端按原请求 ID 核对结果，等待、答复与失败留在来源旁。同一选区的新问答排在已接受的问答之后。「继续问」是新提问，固定原收件人和来源，用户可显式引用并编辑上一条回答的一段文字。只有重试同一笔未确认提交时才复用原请求 ID。切换会话、Host 或读取权限会使迟到的读取失效。重新打开来源时从 Host 读回可见记录。

网页 `@` 的旁问输入占用原输入区，Code 草稿独立保留；从选区发起时，提问框在来源旁。提交后可继续写 Code，「查看问题」在提问记录内打开未确认请求，原问题可读，可用原请求 ID 重试或放弃等待。明确进入助手聊天时，选区和答复以标明来源的引用追加到同一 Host 上的固定聊天草稿，保留聊天原有草稿和 Code 草稿，等待用户显式发送。

### 输入身份与分叉上下文

Standard 的单次组队将发起设备和请求体摘要与开始会话或接受输入的回执一起落盘。原设备在重连或 Host 重启后以相同内容重试，按回执找回原会话；改变任务、验收要求、编辑授权或助手选择会冲突。读回前重新核对访问权限，读回不产生新的组队授权。分工回合只向模型提供本条任务，之前的正常聊天仍可在下一次普通输入使用。

- **`requestId` 写在用户消息上。** Standard 与 ACP 在接纳用户输入时把原始 `requestId` 写到用户消息，两种消息存储的 schema 都保留它；`catalog.features.messageIdentity` 声明这一点。客户端据此关联重试与发送中的气泡。
- **分叉。** Host 为分叉的首条消息补 `forkContext`，`prefixLength` 是正文开头的上下文字符数，其余是新输入。正文完整发给 Harness；消息带 `nativeFork` 时例外：Harness 用自己的记录分叉了，开头的上下文没有发给它（[ARCHITECTURE.md](./ARCHITECTURE.md#会话分叉)）。
- **重试分叉的一轮。** 带 `nativeFork` 的只重发新输入（换回用过的 Harness 的那一条例外：它分叉的记录里没有离开之后的内容，重试连同记录一起重发）；其余连同上下文一起重发，因为第一轮失败时上下文可能还没到 Harness。折叠只是显示方式，复制消息保留完整正文。
- **接入的会话。** `TaskSummary.imported` 的会话里，从 Harness 重放来的消息带 `imported: true`，不属于任何一轮。按文字重建的会话首条消息开头 `imported.prefixLength` 个字符是带上的对话文字，Host 补 `importContext`；页面据此折叠，重试只重发新输入，因为这段文字已随第一次发送交给会话（[HARNESSES.md](./HARNESSES.md#接入已有会话)）。
- **换账号带的记录。** 会话换到不能接续原生会话的账号（或按「带文字记录重新开始」）后，下一条用户消息开头 `accountSeed.prefixLength` 个字符是 Host 的文字记录，`from` 是原账号名；页面据此折叠，确认发送按其后的文字比对。重试保留记录，与文字分叉相同：新的原生会话未必收到过它。
- `Message.thinking` 是助手消息那一步的思考深度，与 `Message.model` 一起让客户端标出两轮之间换了什么；没有记录的消息不标。

### 从这里编辑

人自己的一条消息上的「从这里编辑」把它的文字（去掉分叉的背景与撤销的说明）、文件引用与附件放回新会话的输入框；发送后会话从这一条之前接着走。

- **机制：分叉，不原地回退。** 从这一条之前的那条消息分叉。第一条没有之前：分叉出来的会话从它的分叉点再分叉；其他会话由 Host 开新会话（`POST /tasks` 的 `editOf: { taskId }`，需要能读那个会话）：来源私有时新会话同样私有，来源从外部内容开始（交接、分叉、接入、定时或无人值守的运行）时新会话标为 `outsideStart`，它之后的提议照样标为外部。页面从不自己拼这个会话。原会话一条也不删，仍可打开；新会话带 `forkOf`。Harness 能用自己的记录分叉时用它（`nativeFork`：pi、Codex 与 Claude 的直连线，见 [HARNESSES.md](./HARNESSES.md)），其余（Claude 的适配器路线、其他 ACP、内置）用背景文本。从不把一个记着后来几轮的 Harness 说成已回退。
- **文件。** 这一条起的轮次改过文件、而且改动记录覆盖每一轮时，先给出「同时把文件退回到这一条之前」，列出要写回与删除的文件和不会改动的文件，确认后才写。覆盖不到时这一项不可选，悬停说明原因；没有改过文件时直接回到输入框。退回成功后才放回输入框，失败就留在对话框里说明。
- **运行中**按钮不可用，悬停写「这一轮结束后才能编辑」；Host 同样拒绝（`fork-running`、`change-running`）。
- **附件**经 `POST /attachments/:id/reuse { requestId, selection, sessionId? }`：Host 按读附件的同一条规则核对这台设备此刻能读那条消息（`view`，会话在它能看的范围里），按当前所选 Harness 核对能力，把存好的字节复制成这台设备的新草稿（审计 `attachment.add`），不从设备或项目重读。页面再读回草稿的字节作预览。读不到或不再允许时那一行只能移除。
- **文件引用**照原样放回；这台设备的数据范围不含会话文件夹时不带上，并提示一次。
- 需要 `run`；私有会话照旧只在能看到它的设备上出现。这台设备的新会话输入框有一条还没确认送达的消息时不开始编辑（先于退回文件判断）。

### 本设备的发送投影

源码：[useSubmission.ts](../apps/web/src/hooks/useSubmission.ts)、[sendingMessage.ts](../apps/web/src/core/sendingMessage.ts)。

**临时气泡。** 提交后立即显示临时文字，500ms 后才显示「发送中…」；按相同的 `requestId`、文字与附件或文件引用匹配到 Host 的消息后，移除这条临时气泡。之后翻页或切回会话都沿用 Host 的记录。临时状态不写入 `TaskDetail`、快照或 Host 的存储；会话仍由 Host 维护。队列接收不生成临时气泡。看板「新建」发起的新会话在 Host 接下后不打开：草稿照常用掉，页面留在看板，结果未知时同样以原请求重试（`setStay`）。这个选择随待发送的提交一起存下（`stay`，不发给 Host），刷新后重试仍留在看板。待办卡的「开始」走同一个提交：待发送的提交多带 `itemId` 与读出要求时的修订，发往 `POST /work/items/:id/start`（`baseRevision`），重试与放弃不变（`setItem`）。待办讨论的发言不走这个提交：它在讨论里自己显示发送中与结果未知，重试用同一个 `requestId`；讨论的变化不新增事件种类，快照里待办的 `threadRevision` 变了、或某条回复所在的会话变了，页面重读讨论。

从对话起始页发送第一条时，在同一对话容器与编辑器实例中以 `requestId` 投影气泡、所选 Harness、项目和顶栏元信息；发送中底部输入框保持可见并清空，结果未知时保留原草稿和提交。网页与桌面端的非排队 `POST /tasks` 与 `POST /tasks/:id/prompt` 可带请求头 `x-latch-include: detail`，Host 按与 `GET /tasks/:id` 相同的读权、私有会话检查与数据范围投影在回执中附带 `detail`（出错或原生连接省略），客户端据此在原位置无缝接续并在单次快照修订未前进且未收到全局 `refresh` 时省去重复的详情读取；若人已打开别的会话则保留当前选择。临时投影不驻留详情缓存。本页新开的 L3 会话在首轮准备期间，回复署名、模型与思考、权限图标沿用发送时的选择。菜单仍按 Host 报告的选项操作。Harness 完成设置核对、启动失败，或人在会话中重新选择设置时，页面随会话显示实际值。首轮在设好之前停止，或换设备、刷新后，页面按 Host 下发的还没设好的选择（`TaskDetail.startChoices`，见 [HARNESSES.md](./HARNESSES.md#开始前的选项)）显示，不回落到默认值。

**结果未知。**

- 保留原提交，以同一请求体与同一 `requestId` 重试；重试从不更换 `requestId`。
- 按目标会话（现有会话、新会话、创造模式与各 Agent 首次聊天）独立跟踪未确认的消息：每个目标至多保留一条未确认提交，只锁定它自己的输入框与发送键，不影响其他会话或新会话的输入、发送与附件。它不是离线任务队列：离线时不发新的写入。未确认卡片只在它所属的目标上显示重试与放弃。
- 卡片写出最近一次重试为什么仍未确认；原因按 `requestId` 存在 `latch.pending.<origin>.<deviceId>.reason`，像凭据的原因只在内存。
- 这台设备离线（`offline`）时不发送：发送键与回车同样不可用，文字留作可编辑的草稿；未确认的卡片写「这台设备没有联网」，不说连不上电脑。
- 连接断开（`offline` 或 `reconnecting`）后重新连上时，逐条自动核对所有未确认提交：先重新读各自会话，已列出就按已送达结算；否则（含新会话的第一条与我的 Agent 的第一条）各自以原 `requestId` 重试一次，由 Host 的回执或答复结算（另一个窗口正在重试的那一条跳过）；仍无答复就留着各自卡片。

**未知只由两件事结束：Host 的证据，或人放弃。**

- **证据**是会话列出带这个 `requestId` 的用户消息（只比 `requestId`，不比文字）：打开的会话出现它时按已送达结算，原会话存着的同一段草稿一并删除。新会话的提交在答复前没有会话 ID，无从核对。
- **带附件的例外。** Host 可能先列出消息，再以 503 `attachment-publish-unknown` 要求同一请求；页面因此用同一 `requestId` 静默再发一次，以它的答复结算，人放弃时才按已送达结算。
- **放弃**先重新读一次该会话（读不到才用屏幕上的副本），已列出就按已送达结算。否则只在本设备放下：存储里仍是这条记录时才删除，文字回到原输入框（原会话不在屏幕上时存为它的草稿），附件与文件引用清空并提示重新添加，因为附件已保留给被放弃的请求（`attachment-claimed`）。
- **放弃之后再发送**是一条新消息、新的 `requestId`；Host 如果其实收到过，就多出一条。
- **排队或追加的提交。** 会话的队列里有同样文字的一项时，卡片说明队列里有一条在等待或已暂停。队列不下发 `requestId` 与设备，那一项可能是别的设备的，所以只比文字、只作说明，从不挡住放弃。

**同一设备的多个窗口。**

- 发送前再读一次存储：另一个窗口已为同一目标存下未确认消息时不发送，改为显示该目标的卡片（其他会话互不阻塞）；权限收窄且存在隐藏的创造模式未确认提交时，新会话入口同样拒绝发送。
- 发送或重试中的窗口按 `requestId` 在 `latch.pending.<origin>.<deviceId>.sending` 记下有效截止时间（20 秒，长于请求的 15 秒超时）；其他窗口在对应 `requestId` 到期或被清除前不对该条提供放弃。
- 每个窗口结算时只删除仍是自己这条 `requestId` 的记录；另一个窗口结算后，经 `storage` 事件同步清除对应的这一条。

### 确定的拒绝

一次写入是否「结果未知」按 Host 的错误码判断，不只看状态（`@latch-code/protocol` 的 `refusedBeforeAccepting`）：

- **结果未知：** 网络错误、超时、408、追加回执未确认（409 `steer-unknown`）与下列明确拒绝以外的 5xx。
- **确定的拒绝：** 4xx（408 与 `steer-unknown` 除外），以及错误码在 `NOT_ACCEPTED_5XX` 里的 5xx：`audit-unavailable`、`presence-unavailable`、`agent-busy`、`agent-start-failed`、`agent-refused`、`agent-paused`、`agent-handshake-timeout`、`model-gateway-unavailable`、`agent-migration-pending`。4xx 的例子：409 `harness-unavailable`、`harness-version-unsupported`。

规则：

- **清单里的码只在 Host 什么都没记下时出现**：没有用户消息、没有回执，也没有之后还可能把它发出去的排队项。新增一个在接收前拒绝的 5xx 时，同时加入 `NOT_ACCEPTED_5XX` 与 Swift 的 `NativeHostRefusal.notAccepted5xx`（`native-swift.test.ts` 核对两份一致）；接收之后才可能出现的码不能加入。
- **ACP 重新接上 Agent 时**（这一轮还没有记录）进程退出或不再应答，Host 答 503 `agent-start-failed`；Agent 回答错误（会话被别的客户端占用、回答无效）时答 502 `agent-refused`，带它自己的原因。
- **页面。** 确定的拒绝之后丢弃 `requestId`，文字留在输入框，原因就地显示，并按错误码给出下一步。Host 同时放下为这个请求保留的附件。
- **立即发送的排队消息**（会话空闲时 `queue: true`）先写下排队回执再发送。发送被这样拒绝时，Host 先删掉这一项与它的回执再回答，并为已写下的 `task.prompt.queued`、`task.prompt.sent` 审计各补一条 `action.failed`。删不掉就把这一项留作发送结果未确认，改答不在清单里的 503 `queue-send-unknown`。所以同一段文字只有一条重发的路。
- **重试被拒绝。** 网页上，同一 `requestId` 的重试得到确定的拒绝也结束等待。iPhone 与 iPad 上，第一次提交的确定拒绝不留作结果未知；重试的拒绝只有 Host 按第一次提交的回执作答时（`retryAnswered`，例如 `attachment-released`）才结束等待，其他拒绝仍留作结果未知，因为重试被拒绝说明不了第一次是否已被接收。
- **Host 先认回执。** Driver 把这一轮写稳之后，Host 在内存里按会话、设备与 `requestId` 记下所发内容的哈希。同一设备带同样内容的重试不再做提交前的检查，直接答已接收（带附件的再补一次绑定）；所以项目、Harness 版本、模型、文件引用或数据范围的变化不会把已送达的消息说成被拒绝。
- **仍照常检查的重试：** 别的设备、还在写稳中的一轮与 Host 重启之后（重启后 Driver 自己的回执仍按 `requestId` 防止重复）。同一 `requestId` 换了内容是 409 `request-conflict`。

### 清空上下文

`TaskDetail.clearContext` 为真时，`POST /tasks/:id/prompt` 接受 `freshContext: true`：这一轮在新的上下文里开始，Harness 看不到之前的消息，消息仍留在会话记录里。

- **边界持久。** Driver 把它记在这一轮的用户消息上（`Message.freshContext`，两种消息存储的 zod schema 都保留），重连、切换会话与刷新都不会丢掉或移动这条边界。从边界之后某一轮分叉时，种子从这条边界开始。
- **拒绝。** 与 `queue`、`steer` 一起用是 400 `fresh-context-queued`；不声明的 Driver 答 409 `clear-context-unsupported`；来自已移除 Agent 的只读会话答 409 `session-read-only`。
- **重试**沿用原 `requestId`；带不带 `freshContext` 是不同的请求（`request-conflict`）。
- **实现。** Latch 内置清空发给模型的历史；ACP 开新的 Agent 会话（[HARNESSES.md](./HARNESSES.md#清空上下文)）。
- **发送前只是本设备的选择。** 网页与桌面端是 `/clear` 或会话菜单，iPhone 与 iPad 是页头会话菜单（只在 App 内存里）；不写 Host，运行中不能选，一轮开始时选择撤掉。选定后重试最新一轮，重发的这一轮也带 `freshContext`。它随待发送的提交一起保存，结果未知时原样重试。
- **`TaskDetail.contextCleared`。** Driver 在这一轮开始前已放下旧上下文、这一轮却被拒绝或没有开始时，下一条消息不论是否要求都在新的上下文里；各端写出这一点，不再提供撤销。

### 排队状态与实际发送

支持附件排队的 Host 按上传设备保留图片或文件的占用。队列摘要只给出附件数量，网页与桌面端打开编辑时单独读取附件引用。尚未绑定到会话的附件仍只有上传设备能读其内容。原生端使用同一条队列请求，可将空的说明和图片 ID 一起提交。暂停或只编辑文字时保留原附件。实际派发时再校验模型能力、设备和会话，按保存后的顺序交付附件。移除排队项时释放占用，派发结果未知时保留原派发标识。

- 详情与 SSE 的 `TaskDetail.queue` 按 Host 的派发顺序给出每项的 `id`、`text`、`queuedAt`、`state` 和可选原因。`state` 为 `waiting`、`parked` 或 `dropped`。支持队列操作时，`orderRevision` 表示所见顺序的修订（省略时为 0），`canSteer` 标出具备追加条件的项。`delivery` 在派发中、普通发送结果未知或追加结果未知时分别为 `sending`、`uncertain`、`steer-unknown`。设备身份与请求回执留在 Host。
- 入队回执不生成用户消息；实际派发才生成带 `requestId` 与 `queuedAt` 的正常消息。编辑会换派发标识，原提交的重试仍命中同一项。
- 从队列追加还需本轮有 `TaskDetail.steer`，发送带附件的项还需要 `TaskDetail.steerAttachments`。客户端带上所见 `runId` 与该项的 `contentRevision`（未编辑时为 0），Host 确认后，在这一轮保存一条带 `steered` 和原 `queuedAt` 的用户消息。迟到的操作不能追加到随后的轮次。
- 两种 Driver 的 zod 快照保留 `queuedAt` 与 `TaskSummary.runOutcome`。新运行清除旧 outcome，真实结算后才写完成、失败、取消或中断。队列不从网络状态、`idle` 或文字猜测完成。

### 追加到运行中的一轮

`TaskDetail.steer` 为真时，正在运行的这一轮还能接收文字，提交带 `steer: true`。能力由本轮 Harness 报告，要求停止后即消失。内置 Harness 按执行循环剩余的模型步数接受文字，ACP Agent 在 `initialize` 的 `_meta.steering.supported` 声明能力。

- **接收。** Host 经 `Bridge.steer` 转给 Harness；Agent 接收则回答 `{ steered: true }`，消息作为带 `steered` 的用户消息进入这一轮，不开新的一轮，客户端也不按它分轮。
- **退回排队。** Harness 不支持、轮次已结束或 Agent 回答 `promptRequired` 时，同一请求按排队处理：有轮次在跑就排队，没有就直接作为新一轮发送。
- **拒绝是确定的。** Agent 拒绝时返回 409 `steer-failed`：内容没有发出，不是结果未知。
- **重试用原 `requestId`**，得到第一次的结果。第一次已按排队处理时，重试只命中那一轮或那一项，即使这时的轮次能接收追加。
- **没有回答就不重发。** Agent 超时、进程中断、回答 `unknown` 或返回无法识别的回执时，Host 保留未知结果；之后用原请求重试返回 409 `steer-unknown`，因为 Agent 给每次请求另起消息，分不出重发。
- **`steered` 只表示 Agent 接收了**，不表示它在本轮结束前读到。本轮没有正常完成、期间有过追加、而最后一次追加之后 Agent 再没有任何输出时，结束时写一条系统消息说明它可能没有读到。ACP 运行器按收到输出的先后判断，同一毫秒内到达的后续输出也算。
- 本轮声明 `steerAttachments` 时，Host 按原上传设备保留附件，Driver 将说明与附件一同交给 Agent。发送结果未知时继续保留原请求和附件，可核对会话或手动释放保留的附件。项目文件引用留到新一轮，等待中的审批仍需人决定。

### 子 Agent

- Harness 启动的子 Agent 是会话记录里的一行工具消息，带 `Message.subagent`（名字、角色、模型、工作区模式、委托指令、可观测性 `streamed` / `envelope`、状态、步骤、结论与统计 `stats`）。父轮的委派、追问与终止调用并入对应的 `Message.subagent` 行，不重复生成普通工具行。它的状态只来自它自己的报告或已核实的本地子会话日志；所在的一轮结束或取消时仍未确认结算的记为 `unknown`。
- 子 Agent 的对话页读取所属父会话的这条消息，以成员消息 ID 区分重名成员。子步骤里的 `role: user` 是主 Agent 追加的指令。只有信封的记录显示已知的委派与回报。成员没有独立输入框，回主对话追问时继续使用原会话草稿。
- 后台异步子 Agent 仍在运行、父轮先行挂起等待唤醒时，会话保持 `running`，已验证快照的 `RunLive.awaitingSubagents` 标出等待中的后台子 Agent 数量（未验证列表省略该字段）。`work` 范围设备同样递归省略子 Agent 步骤中的文件差异正文。
- 它请求的审批在会话的 `approvals` 里，`Approval.subagent` 是它的名字，`Approval.subagentId` 指向已记录的成员行（含嵌套成员），没有 `toolCallId`。一轮结束后才到或仍在等的这类审批让会话处于 `waiting-approval`，详情里没有 `activity`；答复后会话回到这一轮结束时的状态。
- 能单独停止的子 Agent 带 `Subagent.stoppable`；停止之后带 `stopping`，直到它报告结果或这一轮结束，页面在此之前不说已停止。

机制见 [HARNESSES.md](./HARNESSES.md#子-agent)。

### Codex Agent 团队

Codex 的原生委派在同一会话的详情里沿用 `Message.subagent`。

- 有父轮与直接父关系证据的行带 `Subagent.team`；待处理的 `Approval.subagentId` 指向发起审批的 Latch 消息。客户端只提交原有会话与审批的标识。
- 较早从团队面板发给 Codex 的一轮在用户消息上留有 `teamRequest: true`，重试沿用标记。概要不再按它归组：Codex 派出的成员都在「子 Agent」，「团队成员」只有 Latch 的会话。
- Team 的变化随完整的 `task-state` 传输，正文追加帧不承载它。
- Host 丢失进程时保存的成员留在原行；只有验证过的官方读回能补上缺失的状态，正文重连不自动派发工作。

## Agent 提问与回答

`catalog.features.questions` 表示 Host 支持内置问答接口。ACP Agent 的提问经 `HarnessHostOptions.askUser` 进入同一张提问卡（[HARNESSES.md](./HARNESSES.md#agent-的提问)）。

- 题包只出现在所选会话的 detail 与事件里，页面把它画在输入框上方的提问卡里（`QuestionDrawer`），不画在工具行上。草稿与当前题号只存在本设备，切换会话或重载后恢复。
- 提交前保存完整的 `requestId` 与 answers；结果未知时以相同内容重试，卡片卸载不取消已被接纳的写请求。工具结果落盘后才替换为已回答的记录，随后模型继续。
- 问答沿用审批等待的传输状态，详情里的 `questions` 决定界面显示提问卡；工作计时与审批等待共用同一暂停区间。
- Host 重启结束未答的题。回答被接收与工具结果落盘之间崩溃时，只有实际会话的 completed 输出完全匹配才恢复已回答的回执，不凭客户端声称的成功继续执行。
- **另一台设备先答了。** 题在每台设备上都显示；先被接收的回答生效。还显示着旧卡片的设备再提交时，Host 答 409 `question-answered`（题已结束是 `question-closed`，已不在是 `question-not-found`）：页面不把它当失败，丢掉本设备保存的草稿与待提交，提示「这个问题已在另一台设备回答」，重新读会话，卡片随之消失。
- **计划。** Harness 请人同意计划时（`Approval.plan`），审批卡把计划按 Markdown 显示全文，按钮是 Harness 自己的选项（「按计划执行」「继续规划」）；决定照审批记录与回执。见 [HARNESSES.md](./HARNESSES.md#计划审批)。

## 附件输入

附件字节独立上传，消息流只同步 `Message.attachments` 的元数据。与本文有关的规则：

- 发送引用前保存原 `requestId` 与 `attachmentIds`；响应丢失后重试相同请求，绑定后的附件也能认出原创建请求。上传中断或失败不等于消息已发送。
- 附件队列是客户端的草稿状态：点发送后先等上传，再建立持久的待确认提交。取消等待只终止上传，不调用会话取消。
- 文件选择的结构化引用与原请求一起保存；文字编辑移除标记也移除它的选择。

## 时间与用量

源码：[timing.ts](../packages/core/src/node-kit/timing.ts)、[hostClock.ts](../apps/web/src/core/hostClock.ts)、[conversation.ts](../apps/web/src/conversation.ts)。

界面上的每个时间与计数都来自 Host 的记录，客户端不估算。字段都可选（旧 Host、插件 Driver 与更早的历史没有），缺少时对应的部分不显示。时间是 Host 时钟的 ISO 字符串，来自 `ServerOptions.clock`；内置 Harness 与 ACP Driver 经 `HarnessHostOptions.clock` 用同一个时钟。

**持久的字段**（都在各自存储的 zod schema 里）：

| 字段 | 含义 |
| --- | --- |
| 摘要与消息的 `createdAt` | 用户消息被接受、助手一步开始、工具调用被记录、说明写入的时刻 |
| 工具的 `startedAt`、`completedAt` | 审批之后真正开始运行；结算 |
| 助手一步的 `completedAt`、`reasoningMs`、`model` | `reasoningMs` 从第一段推理到第一段正文或这一步结束；内置 Harness 另有 `providerId` |
| 用户消息的 `turn` | 这一轮结算时写入：`endedAt`、`activeMs`（提示到结束，减去等审批的时间）、`waitMs`（至少有一个审批在等人的时间，重叠时按并集）。内置 `update_plan`、ACP 的 `plan` 或各 Harness 的步骤/待办工具在这一轮报告清单时另记 `plan`（运行中随报告更新，结算后保留在该轮）。经 Latch 转发到模型服务时另有 `routed`（[HARNESSES.md](./HARNESSES.md)「每轮的模型与用量」）；外部 Harness 报告了 tokens 时另有 `usage`，报告一次更新一次，所以运行中就有。Host 重启中断的一轮没有 `turn` |

**运行中的投影。** detail 带 `runStartedAt`、`runWaitMs`（已结束的审批等待）与 `runWaitingSince`（有审批正在等时），客户端据此算出不含等待的已运行时间，等待时停住。`lastOutputAt` 是可见输出（正文、推理、工具、计划、新消息）最后一次变化。`liveReasoningStartedAt` 与正文开始后的 `liveReasoningMs` 给出正在流出的思考用时。

**Host 时钟。** 客户端从快照与每个 `task-state` 的 `hostTime` 得到 Host 时钟与本机时钟的差；变化小于一秒视为网络抖动，不更新。所有活的计时都按 Host 时钟算，手机时钟不准时各设备读到的仍一样。Host 不发 `hostTime` 时差为零。走秒由页面共享的一个计时器驱动，页面隐藏时停止。

**用量。**

- 每一步的 `usage` 是 `inputTokens`（含缓存）与 `outputTokens`（含推理），模型服务报告时另有 `cacheReadTokens`、`cacheWriteTokens`、`reasoningTokens`。
- 合计多步时，某一部分只有每一步都报告了才保留：合计从不把没报告当成 0。
- ACP Agent 的 `usage_update`（上下文已用、窗口大小与费用）存为会话的 `usageReport`，只作为 Agent 的报告显示，不当作账单，也不从 tokens 推算。
- Claude 经模型网关时丢弃 CLI 对自定义模型推测的窗口与费用，只留已用上下文；pi 的网关同样不把运行预算与占位价格当成容量或费用。

## 运行的真实状态

源码：[run-silence.ts](../apps/host/src/run-silence.ts)、[hub.ts](../apps/host/src/hub.ts)、[sessions.ts](../packages/protocol/src/sessions.ts)。

已运行时间不代表进展。Host 记录每次运行最后一次有动静的时间，只说事实，**从不因为沉默而停止运行**。`catalog.features.runLiveness` 声明这些字段可用。

**`TaskSummary.live`**（运行期间才有，只在内存）：

| 字段 | 含义 |
| --- | --- |
| `runId` | 这次运行 |
| `activity` | `starting`（进程与会话在准备）、`model`（等模型）、`command`（命令在运行）、`tool`（其他工具在运行）、`approval`（等人）、`cancelling`（停止中，等执行端结算） |
| `commandName` | `command` 与 `tool` 时运行的是什么，一行、已脱敏；**只在会话详情里** |
| `since` | 这项活动开始的时间 |
| `queued`、`queuedFor` | 这次运行的模型请求在等空位；等某个服务的空位时 `queuedFor` 是它的名称。只由 Host 设置 |
| `harnessQueue` | Harness 说它的服务把这一轮排在队里：`position`（从 0 起，说了才有）与 `message`（程序原话，一行纯文本，去掉控制字符，至多 200 字，已脱敏；**只在会话详情里**）。只读插件 Harness 提供声明的 `queue.meta` 路径（[PLUGIN-DEVELOPMENT](PLUGIN-DEVELOPMENT.md#提供-harness)）。这一轮有任何输出（回答、推理、工具调用、计划）、结束或停止时消失 |
| `runStartedAt`、`runWaitMs`、`runWaitingSince` | 整次运行的时钟，与详情里的同名字段一致；`since` 随活动重新开始，所以整次运行读这三项 |
| `lastEventAt` | 最后的动静：Harness 为这个会话发来的任何东西，或一项活动的开始（如审批刚被答复）。Agent 的 stderr 不算：它不属于任何一次运行 |
| `lastOutputAt` | 可见输出最后一次变化 |
| `silenceThresholdMs`、`silent` | Host 的判断，见下 |
| `unrecognized` | Harness 发来过 Latch 不认识的请求：`count` 与最新的 `at`。`lastEventAt` 尚未晚于 `at` 表示之后再无动静。详情里另有 `method` 与记录它的系统消息 `messageId` |

- **谁写。** Driver 报告除 `silenceThresholdMs`、`silent` 以外的各项；这两项只由 Host 计算，Driver 写了会被丢弃。
- **Standard。** `lastEventAt` 随 Provider 的每个事件前进；工具的 `kind: 'execute'` 算命令，名称是工具的标题。
- **ACP。** `lastEventAt` 随该会话的每个 `session/update` 与请求前进；`kind: 'execute'` 算命令，名称优先取 `rawInput.command`。同时运行几个调用时，一个结束后活动仍是还在运行的那个。运行中调用的输出（含不改内容的进度）与子 Agent 接着写的回复每 125 ms 至多通知一次，所以 Host 读到的 `lastEventAt` 至多晚这么久。
- **列表不带正文。** 快照的 `live` 不含 `commandName`、`unrecognized.method` 与 `messageId`，`harnessQueue` 只是 `{}`，因为原生客户端在正文窗口之外也能读列表。

**阈值与沉默。** 模型（含 `starting`）2 分钟，命令与工具 10 分钟；等人与停止中没有阈值。`silent` 表示 `lastEventAt` 距今超过阈值，每次读取时计算，所以读不到过期的答案。电脑睡眠的时间也算沉默。

**没有周期开销。**

- Host 只有一个定时器，等最早到期的阈值；只在有运行可能越过阈值或正在沉默时存在，读的是 `Bridge.liveRuns()`（内存里的运行）。
- 越过时只发一次普通的会话变化。沉默中的运行每 30 秒复查一次（Driver 不必为每个动静都通知），发现恢复时同样发一次变化。
- 没有 `liveRuns` 的 Driver 在读取会话时同样会得到沉默状态，Host 只对支持此方法的 Driver 主动通报越过阈值。
- 客户端用 `lastEventAt` 与 Host 时钟自己算分钟数，不需要 Host 持续推送。
- `lastEventAt` 的变化本身不让其他设备重读列表，只有活动、阈值、沉默或 `unrecognized` 计数的变化才会。所以列表里的 `lastEventAt` 可以落后于详情：判断沉默以 `silent` 为准，比较 `unrecognized.at` 与 `lastEventAt` 只在详情里做。

新客户端自动等待。仅仅没有输出的会话留在「运行中」，详情显示已等待的时间。人可以从输入框主动停止，等待本身不产生写请求。

**兼容旧客户端的「继续等」。** `POST /link/api/tasks/:id/keep-waiting`，权限 `view`，请求体 `{ runId, thresholdMs }`，`thresholdMs` 是页面看到的阈值。回答 `{ accepted: true, outcome, thresholdMs? }`：

| `outcome` | 含义 |
| --- | --- |
| `extended` | 阈值翻倍，只对这次运行的这类活动（模型与命令各算各的）；下一次询问会在半个原阈值之内到来时再翻一倍 |
| `unchanged` | 阈值已不是请求看到的那个：一次重试或另一台设备已点过。所以它不需要 `requestId`，重试总是安全的 |
| `not-silent` | 现在并不沉默，或正在等人、停止中 |
| `ended` | 这次运行已不是活动的 |

延长的阈值只在内存，运行结束时丢弃。这个操作不授予任何权限，不写审计。

**`TaskSummary.runEnd`**（随会话持久化，新运行开始时清除）说明一次运行不是以普通回答结束的：

| `reason` | 含义 | 会话状态 |
| --- | --- | --- |
| `process-exited` | Harness 进程自己退出，或超出协议限制被结束 | `failed`（停止途中退出时为 `interrupted`） |
| `forced-stop` | 停止在 30 秒内没有结算，Latch 结束了进程 | `interrupted` |
| `host-stopped` | Host 在运行期间停止或重启（正常停止与崩溃后重启都算，不当作谁的取消） | `interrupted`，`runOutcome` 也是 `interrupted` |
| `turn-ended` | Harness 结束了这一轮，但有调用没有报告结果 | 按这一轮的结果 |
| `login-required` | Agent 以要求登录拒绝了这一轮 | `failed` |

- **结果未知的调用。** `unknownResults` 列出当时在运行的调用（`messageId` 是工具行，`name` 是命令文本），至多 32 条，更多时带 `unknownResultsTruncated`。因为含命令文本，它**只在会话详情里**；列表与取消回执只带 `unknownResultCount`。
- **进程退出不是可重试的失败。** 进程退出的运行 `status` 是 `failed`，但 `runOutcome` 仍是 `interrupted`：那条命令是否生效没人知道，定时任务不能把它当作可重试的失败。
- **`host-stopped` 的记录。** 这一轮留下一条系统消息（`state: 'cancelled'`、`Message.interrupted`），不是失败。当时没有报告结果的工具行带 `interrupted`：开始过的是 `failed` 且输出含 `TOOL_OUTCOME_UNKNOWN`，没开始的是 `cancelled`；中断前已报告完成的调用照旧是完成。
- **客户端不把中断写成失败。** 最新一轮给出重试；ACP 会话重试时先 `session/resume`、`session/load`，都不支持则 `harness-session-lost`，改在新会话中继续。重试前的确认说明有几个操作结果未知。
- **Standard 没有强制停止。** 工具与模型在进程内运行，停止只发中止信号并等它们真实结算；不理会中止的插件工具会让运行一直停在 `cancelling`。

**失败在原地说明。** 一轮失败时的系统消息就是原因：Host 或模型服务的 `AppError` 文字、Harness 的错误，都先经 `redactSecrets`。它带 `Message.errorCode`（AppError 的 code；模型服务的 HTTP 状态记为 `http-401` 这样的码），客户端据此给出一个下一步（`apps/web/src/conversation/failureAction.ts`）；通向设置的下一步只对所有者设备出现，项目目录失效不给按钮（由项目恢复面板说明）。输入框里被 Host 确定拒绝的发送按同一个 code 给出同样的下一步。

## 阅读位置

源码：[useReadingPosition.ts](../apps/web/src/core/useReadingPosition.ts)。正文的 `scrollTop` 只由这个 hook 写入。`ready` 必须表示 detail 已加载且属于当前会话，在此之前不写滚动位置。

| 模式 | 行为 |
| --- | --- |
| `follow` | 流式正文或容器尺寸变化后保持在当前底部 |
| `read` | 记录首个可见 `data-message-id` 与它相对视口的 offset；布局变化后保持这条消息的位置，不跟随新增正文 |

- **谁能离开 follow。** 上翻的 wheel、键盘、触摸与滚动条拖动是用户意图；在可滚动的正文里展开折叠项也会锁住当前触发处并切到 `read`，避免展开内容把刚点的标题顶出视口（贴近正文底部的折叠项保持 `follow` 直到再滚到底会把标题推出顶边才切到 `read`）。嵌套可滚动区能消费的滚动不释放外层的 follow；程序自己的滚动与视口变大引起的 clamp 不算上翻。
- **手势期间不补偿。** 用户手势或惯性期间不做锚点补偿，避免与拖动竞争。锚点只在读者滚动或切换折叠项时更新，程序写入不替换它。
- **从输入框翻页。** PageUp/PageDown 从输入框翻动约一屏的 7/8（`page`）：上翻切到 `read`，下翻到底回到 `follow`；焦点不离开输入框。
- **回到 follow。** 「回到最新」、成功提交输入、用户向下滚到接近底部，或将从 `follow` 展开的折叠项重新收起并回到接近底部。
- **对齐时机。** 同一会话里，`follow` 与 `read` 都随正文或视口的 ResizeObserver 尺寸变化在绘制前对齐，仅在需要展开未绘制轮次（`data-drawn`）时推到下一帧；切换会话、收到首份详情与显式跳转立即对齐。阅读模式在提交时核对锚点，覆盖总高度不变但锚点已移动的重排。
- **`reveal(messageId)`** 把指定消息行滚入视野，目标已在底部附近时等同于回到最新。目标在收起的折叠里时，若所在大折叠（超过 24 步的过程折叠或超过 16 步的「其余步数」）尚未挂载内部卡片，页面先挂载该折叠，再向它外层每个 `hidden="until-found"` 的容器派发 `beforematch`（与浏览器页内查找同一条路径），下一帧再 `reveal`。
- **嵌套滚动框。** 思考和运行中的工具输出用 `flex-direction: column-reverse` 从末尾排布，自然跟随最新内容，不写 `scrollTop`。底部的 `scrollTop` 为 0，向上滚动时为负。阅读位置控制器按这个范围判断框内还能否沿手势方向滚动。
- **每个会话各自的位置。** 切换会话保存各自的模式与锚点，至多 100 个会话，只在内存：不写磁盘或浏览器存储，刷新整页不保证恢复。锚点消息消失时用限制在有效范围内的旧 offset。
- **个人 Agent 协作。** 原聊天按 Host 记录里的目标和投递标识读取这一轮的答复和状态；目标会话后续的回复各自归属新的回合。工具把对方的回复交还给模型前，将发起回合记为 `origin: 'agent-mention'`。回执丢失后沿用原请求重试。
- **待办的来源跳转。** 从讨论按源消息定位，用该轮用户输入作为同轮内的备用位置。源回合不可用时回到待办。阅读同轮回复时保留锚点，返回后恢复待办滚动位置与焦点。
- **未绘制的轮次。** 视野外的已结算轮次用 `content-visibility: auto` 推迟绘制（打印时恢复）。它只占估计高度，行却按完整高度测量，所以定位锚点时先让锚点所在轮次与视野内其下的轮次真正绘制（`data-drawn`），且只在与视口相交的轮次里测量。切回会话、页内查找与 `reveal` 因此落在同一行。
- **挂载窗口。** 已结算轮次超过 40 个时，只挂载视口上下约 1.5 屏内的轮次（至多 64 个）、最新 4 个已结算轮次与流式尾部；其余轮次是同高的空槽（`data-turn-slot`，`aria-hidden`），高度取该轮次上次在 ResizeObserver 里测得的高度，从未测量的轮次取会话均值或 400px，且估计在测量前不变。挂载的轮次按缓存的内容高度设 `contain-intrinsic-block-size`，在视野外挂载时仍占空槽的高度，所以窗口移动不改变布局，`scrollTop` 仍只由阅读位置控制器写入。窗口在滚动事件里按轮次的实际位置同步计算，挂载在绘制前提交；滚动不越出必须挂载的范围（上下各 0.75 屏）时窗口不变。持有焦点的轮次、选区覆盖的轮次、`reveal` 或其他跳转请求的行（`requestTranscriptRow`）、`revealMessageId`、审批与提问所在轮次保持挂载。页内查找打开期间与打印前挂载全部轮次。切回会话时，已保存的阅读锚点在当前历史中可用就先挂载它周围的轮次；跟随最新或找不到锚点时先挂载末尾。窗口外轮次里的本地展开状态在卸载后不保留。
- **会话定位条**与消息列表共用已提交轮次的投影，跳转用 `reveal`；只让正文变长的帧沿用同一份投影。

消息列表按[整轮分段读取](#分段读取历史)：打开时只有最新页，读者接近顶部时向前补页，挂载窗口仍只限制渲染。浏览器自带的页内查找（非 Cmd+F 打开的会话内查找）找不到未挂载的轮次。手机视口变化经 ResizeObserver 参与布局，但浏览器尺寸的验收不等于真机软键盘与惯性滚动。

### 搜索定位与阅读标记

- 正文搜索的响应不是会话状态更新。点击结果先切到原会话，等对应 detail 后再经 `useReadingPosition` 定位；迟到的搜索响应不改当前会话的正文。
- 会话内查找只创建 DOM Range 与 CSS Highlight；打开查找时会先将延后挂载的大型收起折叠补全到文档中，再经 `beforematch` 展开折叠行，不改写消息节点。
- 查找打开时按 `detail.sync.revision` 重扫流式追加，没有同步版本时才退回 `detail.cursor`：正文追加可能让 `cursor` 与已提交的 `messages` 引用都不变，不能据此跳过新文字。重新计数按消息与匹配身份保留当前选择。
- 手动「标为未读」是每台设备的本地阅读偏好，存在已有的阅读标记里；重新打开或收到该会话的更新时清除，删除会话后清理。
- 打开失败会话时，客户端只在会话在视野内且文档可见时发送「打开过」标记。支持主窗口切换电脑的桌面端还要等主进程报告当前工作区已选中，切回时才标记此前在后台失败的回合。
- 文件标签是客户端的阅读状态，不改 Host 的会话状态；文件列按会话与项目分开保留引用，切换上下文取消旧的读取，迟到的结果不更新新上下文。

## 工作过程的行

源码：[ToolCard.tsx](../apps/web/src/components/ToolCard.tsx)、[shellUnwrap.ts](../apps/web/src/core/shellUnwrap.ts)、[conversation.ts](../apps/web/src/conversation.ts)。这一节只是画法：Host 给的消息、ID、状态与工具输入不变，报告的原文始终在行的提示与展开后的参数里。

**命令外壳的还原**（`unwrapShell`，共享向量 `packages/testkit/vectors/shell-unwrap-v1.json`）。

- 只在命令行是 `sh`、`bash` 或 `zsh`（裸名字，或正好在 `/bin`、`/usr/bin`、`/usr/local/bin`、`/opt/homebrew/bin` 下）加 `-c` 或 `-lc` 再加**恰好一个** shell 词时，显示这个词去掉引号后的内容。只还原一层。
- 别处的 shell、多出的参数、别的开关、词里有会被外层 shell 展开的 `$` 或反引号、未闭合的引号、空命令，都按报告的原样显示。
- 命令里的路径按报告的写，不改写成 `~`。

**审批卡不改写。** 调用的标题就是这条命令时，卡片显示还原后的整条命令，保留换行、不截断，并另写外壳报告的原样；标题是 Agent 另写的说明时显示说明。很长的命令在自己的框里滚动，框下写出还有几行，最后一行不会不声不响地藏在下面。

**行与块。** 成功或失败的命令默认收成一行，展开后显示输出。失败命令的行尾显示红色 × 和「失败」，展开可查看失败原因。运行中、被打断或结果未知的命令直接显示输出的最后 5 行，每行不换行、至多 400 字符。失败的命令没有错误文字时，展开可查看工具上报的非零退出码。旧记录可能只知道命令失败。

**终端颜色。** 输出里的 SGR 颜色（16 色、粗体、暗）映射到内容色板，其余转义序列（光标、标题、链接、256 色与真彩色）丢弃；回车覆盖的行只显示最后写的内容。复制、查找、折叠的尾行与失败原因都用去掉转义后的文字。失败原因取第一行写着 error（含 `AssertionError` 这类）、exception、fatal、panic 或「错误」的，没有时取第一行。

**Harness 自己分好类的命令。** `ToolDetail.actions`（可选，至多 16 项，`kind` 为 `read`、`list` 或 `search`，带 `path` 与 `query`）是 Harness 对一条命令的解析。

- 目前只有 Codex 报告（[HARNESSES.md](HARNESSES.md)），且只在它把命令的每一部分都认成读取、列出或搜索时才有。
- Host 只接受自己的 Codex 线路给出的 `actions`：其他 ACP Agent 发来的在读取处丢弃（`ownFields`），接入历史时同样丢弃。保留下来的 `path` 与 `query` 和标题、输入一样经过脱敏。
- 它只能把一条简单命令画得更安静，不能反过来：还原后的命令里有 `|`、`;`、`&`、`>`、`<`、反引号、`$(` 或换行（或命令行读不出来）时不用这个字段，命令照旧是命令行，在分组里也按命令计数。
- 等待批准或排队的调用始终按命令显示；审批卡不用这个字段。
- Latch 不从命令文字推断读取、列出或搜索：没有这个字段的 `cat`、`rg` 仍是命令行。

**网页与桌面按段收起工作。** 连续的思考与常规工具步骤在原位共用一行摘要。从 Host 首次报告调用（`queued`）到回合结束，步骤一直归在这一段。可见正文、用户追加、提问、图片和需要注意的操作会截断段。旧设备保存的 `workDisplay` 在读取偏好时丢弃，其他偏好照常读取。

- 待审批、失败、被拒、已取消、被打断、结果未知或与批准记录矛盾的操作直接可见。子 Agent 有自己的状态行。Harness 生成的图片在回复里自成一块。
- 摘要在工具运行时写当前动作。结束后单次文件操作写动作和文件名，多项操作按数量列出最多两类，其余写「另 N 项」。带 `actions` 的命令按报告的动作计数，其余工具按自己的种类计数。
- 每段可独立点开，按发生顺序列出步骤。新增步骤和回合结算保留已打开的段与阅读位置。组内工具失败并单独列出时，其余已展开的步骤仍然可见。先列 8 步，仅余 1 步时直接列出；更多步骤可在同一按钮上展开、收起，键盘焦点留在按钮上。超过 24 项且未打开过的段按需挂载；已打开的段保留看过的工具详情。查找与按消息定位可以打开段和其中的步骤。
- 只在连接正常、Host 报告本轮正在执行时，摘要才显示执行动效：段内有当前思考、已报告或运行中的工具，或它是本轮末尾的一段而下一步还没到。两步之间本轮的转圈与计时留在末尾这一段上，不移到下方的「思考中」行再移回来；这一行只在本轮末尾不是工作段时出现。这一行悬在回复下方、操作行所在的留白里，不占高度：它在两步之间出现或撤下都不改变正文高度，跟随末尾的读者不会被顶起再放下；它显示时操作行让位。等待审批、断连和已结算的记录使用静态图标。
- 提问、失败说明与回复正文始终可见，审批卡在输入框上方。

**子 Agent 的步骤。** 只读对话按发生顺序展示正文与工具。连续的普通工具合成可展开的一行（`joinSubagentSteps`），运行中可见最近的活动。修改文件、人作过决定的步骤、失败、审批、图片与嵌套子 Agent 各自单列。摘要与主对话共用操作计数规则。

**思考。**

- 思考按标题分节（`reasoningSections`）：空行之后整行只有一个加粗短语的是标题；没有这种行的思考是一节。
- 正文走回复的 Markdown 管线（同一个解析器、深度上限与 URL 规则），但只画段落、列表、强调、行内代码与 shell 代码块（`ReasoningContent`；代码块可复制或填入终端，不执行）。链接、图片、标题、引用、其他代码块与 HTML 都显示成写下的原文，不启用 GFM 与数学：思考里没有能点、能加载、能执行的东西。
- 含不可见字符或嵌套过深的思考整段按纯文本显示并标出每个字符。本页没有展开过的历史思考保持纯文本，展开时才解析一次。

**一帧最多画一次**（`core/frameGate.ts`）。只让正文或思考变长的帧立即通过版本门禁并更新最新状态，但每个动画帧最多渲染一次：一帧里到了几份只画最后一份，页面在后台时不画，回到前台画一次。画的永远是已接受的最新状态。其余的帧（状态、工具、审批、结算）立刻发布。

**只有正文跟着帧画**（`core/liveDetail.ts`）。同一轮的回复继续流入时，对话页复用已记录步骤的分段，只把尚未结算的回复接在末尾。这样的帧只改变正文、思考和几处时间（`bodyOnlyChange`），每帧只由当前会话的 `Transcript` 从 `LiveDetail` 读最新详情重画；页面根状态（列表、标题行、面板、输入框）至多每秒取一次最新状态。回复或思考开始、根状态还有没画完的更新时，这一帧交给根状态。其余发布先静默写入 `LiveDetail`，随根状态的同一次渲染到达正文，所以正文不会把新的正文配上旧的历史，也不会退回旧状态；消息 ID 不变。阅读位置靠内容尺寸的观察跟随正文；导出与复制当前会话取 `LiveDetail.freshest` 的最新正文。

**匀速显现**（`core/pacedText.ts`）。正在生成的回复，新到的文字约 180ms 内匀速露出。

- 落后超过 1,200 字、页面在后台、减弱动效或连接断开时直接显示全部；未闭合的代码围栏里按整行露出；不切开代理对。页面打开时已在途的回复不重放。
- 只影响画出来的时刻：消息文字、消息 ID、复制的内容与阅读位置的计算都用原文，回复结束后画的就是原文。

## Markdown、代码与安全边界

源码：[MessageContent.tsx](../apps/web/src/MessageContent.tsx)、[DiffView.tsx](../apps/web/src/components/DiffView.tsx)、[highlightScheduler.ts](../apps/web/src/preview/highlightScheduler.ts)。显示规则见 [DESIGN.md](./DESIGN.md#流式与阅读)。

**安全边界。**

- 消息里的 Markdown 不执行原始 HTML：`literalHtml` 把它换成文字（句中）或 HTML 代码块（成块），`<br>` 换成换行，注释省略，`<details>` 与 `<summary>` 只留其中的文字。文字不丢失。
- URL 只允许安全协议，图片不加载。
- Mermaid、svg 围栏与块数学必须实际闭合才交给各自的安全渲染器；取消或失败不替未闭合的内容补围栏，未闭合时保留代码。
- 脚注 ID 按消息隔离。

**流式解析。**

- 回复到达时，只在空行之后已出现独立新块的位置切分，缓存前面没有改变的解析结果与元素；不凭结尾的空行认定前一块结束。引用块在空行处结束，和其他块一样切分。
- 顶层的引用定义可以切分：含定义的块单独绘制，必须什么也不画（定义后同块还有文字时这一帧整段解析）；其他含 `[` 的块绘制时前面附上全部定义块，定义变了就重画这些块。脚注定义（编号与脚注区跨全文）、容器里（引用、列表、列表的围栏）的定义、HTML 块（容器前缀之后行首的 `<`），以及列表或引用里的块数学，仍让整段解析。顶层的块数学（`$$` 起、同样多或更多的 `$` 止，起始行其后不含 `$`）与代码围栏一样只看结束；`:::` 是普通文字。段落里的原始 HTML（`<br>`、`<b>`）随段落结束，照常切分。围栏里只看围栏的结束，列表项里的围栏中的定义仍算。
- 只能整段解析且回复超过 2,000 字符时，至多每 60 ms 解析一次，其间到达的文字在时间到时补画。
- 只补当前尾块的行内强调、代码与未完成链接的显示；尚未收到有效分隔行的管道表头暂时显示文字。补全不改消息原文，复制与保存用原文。
- 中文正文里，`的**“重点”**是` 会将引号和其中的文字加粗。流式输出和结束后的加粗范围一致，复制保留原始 Markdown。
- 结束时对原文完整解析一次，保持相同的节点位置，保留代码的展开、焦点与已有的表格行。
- 已结束的回复与思考的解析结果按原文与绘制方式留在页面内存里（按每个原文字符约 100 字节估算占用，合计至多 8 MB，最久未用的先丢；单条超过 4 MB 的不留），再打开同一会话不重新解析；带脚注的回复和自带打开文件方式的文档不留。
- 回复先把代码外成对的 TeX 转义定界符换成美元符号。传给 Markdown 的字符串没有字面美元符号时不登记数学语法；深度限制、原始 HTML 与链接检查照常执行。
- 回复还在生成时回合脚部已可复制当前收到的原始 Markdown；结算用量、重试与分叉在结束后才出现，复制控件与消息节点保持不变。

**复制。** 都经 `@latch-code/ui` 的 `writeClipboard`：先用 Clipboard API，没有它（HTTP 局域网）或被拒时用隐藏文本框与 `execCommand('copy')`，两种都失败才说复制不可用，不显示虚假的成功。桌面端的权限处理只管异步 Clipboard API：`clipboard-sanitized-write` 只准本窗口来源的顶层页，另一台电脑的页还要 5 秒内的真实点按或按键；读剪贴板一律拒绝。`execCommand('copy')` 不经这些处理。

**代码着色的上限。**

- 代码块在共享 worker 里着色。整块超过 200 KB 时保留纯文本，超过 1,000 字符的单行只有这一行保留纯文本。超过 18 行的块可展开与收起；收起的已闭合块只把前 19 行渲染成 token，其余仍是文本，可以查找和选择。
- 工具声明为读取且已完成的调用，输出按读取的文件名着色：可能含密钥的文件名不着色，Agent 加的行号与外层标记留在语法之外，至多着色 1,000 行或 20,000 个片段。运行中、失败的调用与命令输出保持纯文本。
- 着色不改字重，所以不改变换行与阅读位置。

**调度。**

- worker 串行：只有一项在途，其余在栈里等，最新的先出，取消的直接出栈。
- 已结算的块接近视口（滚动容器上下 800 px，[viewportGate.ts](../apps/web/src/preview/viewportGate.ts)）时才请求，且不等待；只有文本还在变时才防抖 300 ms。缓存命中在同一次渲染显示。
- 看门狗只针对在途项（新 worker 的第一项给 30 秒）：超时时销毁 worker，其余任务留在栈里，超时项放到栈底再试一次并给四倍时限，再超时才记入负缓存。
- 没有在途或排队任务、也没有流式代码块占用文法状态时，空闲 60 秒后关闭 worker，释放已加载的语言文法。已着色的块仍可命中有上限的缓存。
- worker 连续崩溃三次时放弃等待中的任务，下一次请求重新开始。

**未闭合的围栏逐行着色。**

- worker 按块保留 `grammarState`，只分词新完成的行；每块只有一个请求在途。最后一行可能还会变，保持纯文本。
- 文本不再是已分词内容的延长时从头开始；worker 已不持有该块时回答 `restart`。已完成的行有稳定的 DOM 节点。
- 超过 18 行的未闭合块只渲染最新 17 行，总高度与闭合后相同，不写滚动位置。被收起的行不在 DOM 里，也就不在会话内查找的范围内，展开或闭合后恢复；复制取原文。
- 会话内查找把代码块当成一段文本，匹配可以跨 token；着色替换文本节点后重新定位，不移动阅读位置。

**不重绘其他轮次。** `stableTurns` 把数据相同的轮次保留为同一个对象（逐字段比较，不漏掉新字段），只有最新一轮看到 detail。运行开始或结算时，历史消息的编辑入口读会话的运行状态，正文继续复用。

## 插件的会话面板

页面与桥见 [APP-PAGES.md](./APP-PAGES.md)，面板的作者面见 [PLUGIN-DEVELOPMENT.md](./PLUGIN-DEVELOPMENT.md)。与状态一致性有关的规则：

- 面板来自 Host 的 `catalog.uiPanels`，没有这个字段时不显示插件标签。
- 数据面板的异步响应按包、面板、会话、运行与重试序号归属；切换会话或卸载时中止读取，迟到的响应不能替换新内容。读取租约保留到 Host 的回调实际结算。
- 客户端不按流式 token 请求面板数据，只在会话运行状态改变或明确刷新时重读。
- React 模块按内容摘要加载，组件在切换会话、离开页签与停用包时卸载；`readData` 的请求随组件寿命取消，卸载后的 `compose` 回调不改新会话的草稿。
- 「写入对话」只追加草稿，不发起运行；发送仍经 `useSubmission`，由它持久化待发送内容、保留结果未知并复用原 `requestId`。
- Standard 的技能指令在每轮开始时与输入一起持久化，同轮的流式步骤固定用这份正文。插件替换不改已开始的一轮，下一轮从当前启用的集合重新组装。

## 继续开发时的验证入口

命令、按改动选择回归与事件流的定向用例见 [TESTING.md](TESTING.md#按改动选择回归)，共享向量见 [TESTING.md](TESTING.md#共享向量)。那里没有列出的：

| 改动 | 用例 |
| --- | --- |
| 版本门禁与来源优先级 | `apps/web/test/projection.test.ts` |
| 工作过程的行、流式渲染与思考的收起 | `e2e/stream-render.e2e.ts` |
| Markdown、差异与危险内容 | `apps/web/test/message-content.test.ts`、`client-diff.test.ts`、`client-export.test.ts` |

流式性能的测量默认跳过，见 [TESTING.md](TESTING.md#性能测量)。
