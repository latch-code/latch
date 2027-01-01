---
description: 流式执行与状态同步总览：请求组成与上下文窗口、三段链路、Host 状态流与 delta-v2 增量协议、尾部分页历史、流量与停顿计数、插件会话面板与专题索引。
sources:
  - packages/core/src/runtime.ts
  - packages/core/src/store.ts
  - packages/core/src/node-kit/blocking.ts
  - packages/sdk/src/bridge.ts
  - packages/protocol/src/types.ts
  - packages/protocol/src/task-delta.ts
  - packages/protocol/src/task-history.ts
  - apps/host/src/server.ts
  - apps/host/src/hub.ts
  - apps/host/src/session-observations.ts
  - apps/host/src/task-delta.ts
  - apps/host/src/task-history.ts
  - apps/host/src/traffic.ts
  - apps/host/src/loop-health.ts
---
# Latch 流式执行与阅读界面

本文定义会话执行状态怎样从执行端经 Host 到达桌面、浏览器与原生手机端并在断线、切换会话、跨设备并发操作时保持一致。架构与持久化见 [ARCHITECTURE.md](./ARCHITECTURE.md)，扩展契约见 [PLUGIN-DEVELOPMENT.md](./PLUGIN-DEVELOPMENT.md)，ACP Agent 事件映射见 [HARNESSES.md](./HARNESSES.md)，界面表现见 [DESIGN.md](./DESIGN.md)。

新会话的常规草稿与创造模式草稿按不同键存放；未确认的首次提交保留 `pluginCreation` 与原 `requestId` 重试同一份输入。创造标记来自 Host 会话元数据，Driver 只负责向执行端投递指南，见 [PLUGIN-DEVELOPMENT.md](./PLUGIN-DEVELOPMENT.md)。

| 专题文档 | 覆盖范围 |
| --- | --- |
| 本文（总览与 Host 状态流） | 请求组成与上下文窗口、三段链路、Host SSE 推送与背压保护、`delta-v1`/`delta-v2` 增量协议、尾部分页历史、流量与事件循环停顿计数、插件会话面板 |
| [客户端与原生流](streaming/clients-and-native.md) | 基于 `fetch` 的事件流与重连、Host 停止与睡眠通告、桌面端 `host.sock` 零拷贝转发与跨电脑目录、`ProjectionGuard` 版本门禁与缓存、草稿落盘、iOS/Android 原生重连、重放游标、`reader-v1` 正文阅读发布与正文验证窗口 |
| [消息、审批与取消](streaming/turns-and-approvals.md) | 流式消息稳定身份、工具串行结算、审批与取消的幂等 `requestId` 回执、会话设置写入门禁、分叉与「从这里编辑」、排队与运行中追加（`steer`）、发送投影与结果未知、确定拒绝清单、子 Agent、提问卡、附件、Host 时钟与运行沉默检测 |
| [阅读位置与渲染安全](streaming/reading-and-rendering.md) | `useReadingPosition` 跟随与锚点锁定、虚拟挂载窗口、会话内查找与阅读标记、`work`/`files`/`all` 文件差异投影、命令外壳还原与分段折叠、逐帧门禁与匀速出字、流式 Markdown 解析、代码着色 Worker 与安全边界 |

## 请求组成、历史与上下文窗口

内置 Agent 在组装好指令、筛完工具和附件后记录每次主模型请求。会话详情的 `contextSteps` 按请求顺序保留最近 32 条，序号跨轮连续，`turnId` 指向发起该轮的用户消息。清空上下文后新请求从新的模型历史开始，图上保留先前的观测并标示分界；旧数据里的 `requestContext` 仍提供它实际保留的最后一次计数。审批判断所用的独立模型请求不进入这份历史。

每条内置观测按 UTF-8 字节计量六类输入：指令、技能、工具定义、用户消息、Agent 消息、工具结果。文本附件计入所属消息；工具名称、说明、参数 schema 及历史调用的名称和参数按紧凑 JSON 计量；图片另计张数；无法序列化的工具定义记为未计量。观测只保存数值、时间、状态与轮次关联，签名、图片字节、协议封装及原始正文不进入观测。服务商回报的输入和输出 tokens 单独展示，未回报的值保持未知。请求耗时从调用模型服务计到模型流结算，剔除观测落盘时间与后续工具执行。Host 异常退出时只恢复到准备标记的请求按中断显示，此时记录的时间是准备时刻，送达情况和耗时保持未知。

每条内置观测另保留最多 5 条最大的工具结果，以及最多 5 条最大的首次纳入结果，均按请求实际组装出的 UTF-8 字节排序。首次纳入与后续重传按结果首次出现在哪条观测区分，旧结果缺少记录时保持未知。来源只保存 Host 生成的工具行 ID 和用户轮次 ID；工具名称、服务商调用 ID、参数、结果正文和图片均不进入这两份列表。清空上下文后的请求从新的工具结果开始计量，先前的观测仍指向各自原有的来源。

外部 Harness 的 `usageReport` 保存窗口用量、容量、采样时间和已知来源；容量取自用户的模型设置时由 `configuredContextSize` 标记。能归属到某轮的窗口报告同时写入该轮的 `turn.contextWindow`；只报告费用或在空闲时到达的读数不归入下一轮。侧栏保留最近 32 轮的位置：前后两轮都有可比较报告时显示已用 tokens 的净变化；缺测、容量或来源改变、手动清空上下文或已确认完成的压缩都会中断比较，旧记录按已有字段展示。

Claude 原生接入沿用现有的用量查询，保存同次返回中的分类数值（已用、可用、预留和延迟加载各自独立，消息内部的工具结果归入消息项），服务商最近一次返回的输入和输出 tokens 单独展示。会话仅保留有明确来源的压缩事件和可核验的状态、时间及数值，能归属时关联到原轮次；窗口数值下降本身只形成一项读数变化，不推断为压缩。

## 三段链路

```text
Provider.stream             Standard Runtime             Host                   客户端
  text/reasoning 增量 ────> 累计 liveText / 固定消息 ID
                             notify(sessionId) ────────> 约 40ms 批次合并
                                                       detail(sessionId)
                                                       完整基线 / 增量帧 ────> 流影子重建与版本门禁
  finish ─────────────────> 持久化最终消息与工具批次
                             notify(sessionId) ────────> task-state / messages ─> 同一消息行原位结算
  工具/审批/取消结算 ──────> 更新真实状态并原子落盘 ────> 同上

  断线重连：客户端 GET snapshot → GET 当前 detail → ProjectionGuard 版本核对 → 标记 connected
```

- **模型流与状态流解耦。** Provider 的 `text` 与 `reasoning` 是新增片段；Host 发给客户端的是合并后的完整 `TaskDetail`，或在协商后发送基于订阅基线的 `task-delta` / `task-messages` 增量帧，从不直接转发 Provider 的原始 token。
- **通知合并（`SessionNotifications`）。** Standard 与外部 Harness 共用同一套通知器：正文与思考先更新内存，首片段立即通知，同一轮事件循环内的后续片段合并为一次尾通知；审批、工具变化及回合结算等即时通知会覆盖该会话尚未发出的尾通知。消息 ID、工具落盘和 SSE 推送节拍彼此独立。工具执行目前只返回一次 `{ text }` 结果，通用 stdout 流与百分比进度尚未实现。
- **写时复制与冻结行。** Standard 更新单会话的模型、工具或审批进度时只浅拷当前会话，复用深度冻结的消息行和批次参数；修改已有消息时只复制目标行，旧快照保持不可变。提交串行执行，每次原子写入完整会话快照，落盘成功后才对外发布。外部 Harness 在一轮开始和结束时从有变化的消息起增量重算展示内容，同时刷新旧轮计划、过期上下文统计与仍在运行的子 Agent；设备只复用对应数据范围内已核实深度冻结的消息，路径权限检查仍随项目和有效期重算。
- **无 WAL 与逐帧重放。** 网页与桌面端没有持久事件队列或 `Last-Event-ID` 逐帧缺口恢复，断线后通过最新快照收敛，不保证看到每个短暂中间状态（原生客户端另有有界重放游标作为传输优化，淘汰后同样退回 checkpoint 快照同步）。SSE 关闭只移除订阅，绝不取消后台运行。会话创建与输入的幂等回执由 Runtime 持久化，审批决定与取消回执由 Host 随 `sessions-meta.json` 持久化。

## Host 的状态流

源码：[server.ts](../apps/host/src/server.ts)、[hub.ts](../apps/host/src/hub.ts)、[session-observations.ts](../apps/host/src/session-observations.ts)、[bridge.ts](../packages/sdk/src/bridge.ts)、[types.ts](../packages/protocol/src/types.ts)。各 Harness 的变化通知经 `HarnessHub` 汇合，Host 读取变化会话后由 `SessionObservations` 对比上次摘要、审批和待处理事项，分别决定是否更新列表、是否核对系统通知；普通运行仅在模型、命令和工具阶段间切换时，Host 跳过通知核对与手机推送调度。

**订阅与合并。** 客户端通过 `GET /link/api/events?sessionId=<当前会话>` 订阅（凭据与其他 API 一致，至少需要 `view` 权限；不传 `sessionId` 只收全局与列表变化）。只推选中会话正文是带宽策略而非会话级访问控制，私有会话另按设备 `dataScope` 严格过滤。流打开后 Host 立即发送一帧 `refresh`。`Bridge.subscribe` 的通知进入待处理集合，自首个待发通知起约 40 ms 后合并读取；上一轮读取未完成时不并发下一轮，期间新增通知排入下一轮。置顶或归档状态实际改变时，同一批次内即使又撤销，Host 也会按原有可见范围通知列表重读，避免其他设备停在两次写入之间读到的状态。重复设置同一值不会额外触发这项通知。

| SSE 事件 | 发送条件 | 客户端动作 |
| --- | --- | --- |
| `task-state` | 某会话变化，且此连接选中它（或作为增量协议首帧基线） | 经版本门禁后替换当前 `detail`，并按修订规则合并列表摘要与审批 |
| `task-delta` | 已协商 `delta-v1`/`delta-v2` 且已发完整基线，仅流式正文或思考前缀变长 | 校验订阅与 `baseSeq` 后在流影子里拼接字符串重建 `detail`，再过版本门禁 |
| `task-messages` | 已协商 `delta-v2` 且已发完整基线，工具、历史、状态或其他顶层字段变化且满足增量阈值 | 校验基线后按行替换或追加消息与变更字段，复用未变消息引用，再过版本门禁 |
| `tasks-invalidated` | 未选中会话的摘要、审批或看板分组（`board`）变化 | 网页在 `activity=1` 下对后台阶段切换原地更新列表行；其余变化重读 `/snapshot` |
| `refresh` | 设备、配置、Harness 版本检测等全局变化，流刚建立，或本轮有会话详情读取失败 | 重新同步 `/snapshot` 与当前选中的会话 `detail` |
| `host-state` | Host 即将停止应答（`stopping`、`sleeping`）或睡眠唤醒（`awake`） | 按 `retryAfter` 推迟重连并展示原因横幅，`awake` 后立即重同步 |
| `app.data`、`app.updated` | 插件页面存储文档或已应用的插件页面更新（仅发有权读取该作用域的连接） | 刷新对应插件页面数据或沙箱资源，见 [APP-PAGES.md](./APP-PAGES.md) |
| `agent-room.live` | 聊天室本机成员启动、流式生成正文、更新工具进度或保存回复（按聊天室 75 ms 节流，仅非原生 `dataScope: 'all'` 流） | 按 `roomId` 原地叠加到已打开聊天室的内存状态。每帧替换 `activeSpeakers` 和正在保存的成员列表 `savingAgentIds`（省略表示空），不触发 `/snapshot` 或聊天室 HTTP 轮询 |

**列表阶段更新与聊天室实时流。** 网页以 `activity=1` 订阅时，普通代码会话的运行阶段变化可携带 `activityUpdate`（涉及私有数据、待办或团队汇总时沿用完整列表同步）；网页仅在连接已同步、完整快照版本不低于 `baseRevision` 且列表仍是同一次 `runId` 时原地更新运行状态、更新时间与用量，不推进原快照版本。聊天室成员流式回应时，Host 向非原生 `all` 连接按 75 ms 合并推送 `agent-room.live`，向原生连接（及 `nativeReplay`）按 260 ms 节流发送附带 `roomLive: { roomId, liveRevision }` 的私有 `tasks-invalidated`（不推进 `listGeneration` 与快照版本，同时屏蔽 `roomOf`/`reviewOf` 支线会话单纯阶段切换的列表失效），原生端仅对当前打开的聊天室拉取 `?after=` 增量并按修订号单调合并；回合进入审批、完成或失败终态时跳过节流立即结算。

Standard 成员在本轮生成时，先核对聊天室的请求号和当前执行轮次，再以新的 `liveMessageId` 识别 `liveText`，沿用同一个聊天室消息 ID 展示脱敏后的正文。预览不包含推理或工具参数。停止成员时保留已显示的片段和停止说明。预览不触发派发、提及或工作树切换，完成时仍读取已写入历史的消息。

**私有会话与外部收件箱。** 私有会话（个人 Agent、通用、接入、定时与 `agentPrivate`）的 `task-state` 与 `tasks-invalidated` 绝不发给 `dataScope !== 'all'` 的设备，连不含 ID 的失效提示也不发送；原生重放同样按读者过滤，`agent-room.live` 在私有定义待确认期间静默。网页侧栏、总览、主页与当前话题共用纯内存私有收件箱，按可见话题、最近入站时间与回复修订刷新；飞书来信在最新一轮正文进入视口后才计已读（本地仅存话题标识与入站时间，不落盘正文预览），设备、权限或 Host 实例变化时立即清空。

**版本、顺序与 `host-state`。**
- 每个 Host 进程持有唯一 `instanceId` 与单调递增的内存 `revision`；合并推送会跳过中间值，同批次多会话共用同一 `revision`，它不是连续日志。SSE 帧的 `id` 在浏览器入口填 `revision`（浏览器忽略，原生入口填重放游标）；`TaskDetail.cursor` 是 Driver 持久状态版本，不区分内存流式片段。
- 每条连接记录 `lastSentRevision` 并丢弃更旧的待发事件，防止慢 Driver 旧状态倒序覆盖；同 `revision` 的不同事件照发。`task-state` 与 `detail.sync` 带 `{ instanceId, revision, hostTime }`，快照也带 `hostTime` 与 `tasksAsOf`（Host 开始读取列表的时刻，供项目阅读标记做含起点比较；列表不全或离线时不推进标记）；`GET /tasks/:id` 省略 `hostTime` 以保证多设备并发读取字节一致。
- `host-state`、`app.data`、`app.updated`、`agent-room.live` 不参与 `revision` 排序，不带 SSE `id`。`host-state` 形状为 `{ type, instanceId, state: 'stopping' | 'sleeping' | 'awake', reason?: 'restart' | 'update' | 'sleep' | 'shutdown', retryAfter?, at }`；Host 停机时先广播 `stopping` 并最多等 500 ms 排空尾帧，`awake` 后补发一次 `refresh`。

**连接健康、分片与背压保护。**
- Host 每 15 秒发送注释心跳，每次推送与心跳前复核打开该流的设备凭据与权限，失效即刻关闭。单会话详情读取失败时本轮改为广播一次 `refresh`。
- 单轮推送对单个会话读取最多等 1.5 秒（仅计 [loop-health.ts](../apps/host/src/loop-health.ts) 测得的事件循环活跃时间），超时先发其他会话，并将该慢会话标为异步不阻塞后续批次，直至有一次按时完成；同一会话同一时刻只允许一次在途读取。迟到读取完成时，若期间其他读者已拿到过该会话的新详情正文（`GET /tasks/:id` 完整/分段/原生响应、更早历史页或带详情的写回执；`304` 无正文不算）或读取期间会话再次变化且本次失败，则丢弃旧结果并重读，防止旧正文回滚客户端状态。`/snapshot` 最多等通知核对 250 ms，超时先返回已有通知并在后台完结后补推。
- 网页选中会话不受原生 1 MiB 单帧上限限制；协商了 `delta-v1`/`delta-v2` 的原生流遇到超限长会话时，Host 先裁成满足原生 JSON 边界的尾窗 `task-state` 基线，再在同一流上继续发增量帧，无法裁剪时节流降级为 `refresh`。
- 单帧超过 256 KiB 时，Web 与桌面端按 64 KiB 分片（原生直连 512 KiB、中继 1 MiB），背压时等待 Node `drain` 并在恢复前重验凭据。设备权限范围变化时清空基线，若队列中仍有旧范围半帧则直接断开订阅重连。同一帧写完前不插入其他事件：排空期间按最新修订合并 `task-state`、`refresh` 与 `tasks-invalidated`，`host-state`/`app.*` 排队等待，心跳与 `agent-room.live` 直接让位。
- 排空进展超时按活跃事件循环时间计量，内核每收下一部分字节即重置计时：原生直连无进展上限 2 秒，中继 10 秒；Web 与桌面端经 `host.sock` 或回环为 8 秒、远程入口为 2 秒，仅在 Node 套接字实际写缓冲达到 2 MiB 时缩短至 400 ms（未入 Node 队列的帧尾不触发短时限）；到时限后先让事件循环再跑一轮 I/O 复核，确无进展才断开。

### 协商后的正文追加

源码：[task-delta.ts](../packages/protocol/src/task-delta.ts)、[task-delta.ts](../apps/host/src/task-delta.ts)、[taskStream.ts](../apps/web/src/core/taskStream.ts)。

- **协商与基线。** 选中会话的事件流请求携带 `x-latch-state: delta-v1` 或 `delta-v2`（仅在带 `sessionId` 且值精确匹配时生效；网页、Electron 与 Swift App 默认发 `delta-v2`，列表流与 Node 原生客户端不发）。首帧必为完整 `task-state`，附带 `stream: { protocol, subscriptionId, stateSeq: 1 }`（`subscriptionId` 每连接随机，`stateSeq` 仅计该连接实际发出的正文帧，独立于 `revision`、`cursor` 与原生重放游标）。客户端绝不能把 HTTP 响应当作追加基线。
- **触发条件与帧结构。** 仅当 `running`、`runId` 与 `liveMessageId` 不变，且正文 `text` 与思考 `reasoning` 均为原字符串前缀变长时发送 `task-delta`；历史、工具、审批、队列、提问、计划、配置、权限、用量、活动阶段或终态变化均不发 `task-delta`。帧只含实例、会话、`runId`、`liveMessageId`、`revision`、`hostTime`、`stream`、`baseSeq`，外加 `text` / `reasoning` 的 `{ offset, append }`（`offset` 为上一份原文 UTF-8 字节长，`reasoning: null` 表无该字段，片段须为合法 Unicode 标量串且不替换孤立代理项；单帧片段合计 ≤ 64 KiB、累计串 ≤ 16 MiB）以及白名单轻量元数据（`cursor`、`summary.updatedAt`、`detail.lastOutputAt`、`summary.live.lastEventAt`/`lastOutputAt`）。客户端拒绝任何未知字段。
- **Host 基线缓存与客户端流影子。** Host 每订阅至多存 1 份基线，全局上限 128 份、32 MiB，单份上限 4 MiB（超出预算时尝试仅留正文基线，仍放不下则回退完整帧；其余字段 JSON > 32,768 UTF-16 单元时存 SHA-256 摘要，同投影读者共享一次序列化计算，权限变化或私有事件省略立即清基线）。客户端每条连接维护独立流影子（HTTP 不写它），校验实例、会话、`subscriptionId`、精确 `baseSeq`、`runId`/`liveMessageId` 与 UTF-8 偏移后重建 `detail` 并交 `ProjectionGuard` 裁决。缺帧、偏移失配或未知操作触发每个逻辑订阅至多一次无感修复：中止当前流并以完整帧协议立即重连（保留对话与草稿、不弹断线横幅，稳定收满 60 秒后至多静默重协商 2 次）。

### 协商后的消息变化

- **`delta-v2` 超集与 `task-messages`。** 除纯正文追加继续发 `task-delta` 外，工具进度、历史行、审批、计划、状态或回合结算等变化在变动消息数不超过 `新消息数 / 2 + 8` 且符合字段长度界限时发送 `task-messages`（原生流另经 `native-json.ts` 结构界限校验，超限回退完整 `task-state` 或尾窗基线；原生重放日志仍只存 canonical 完整事件）。2,000 条历史消息加 1 条工具更新时，单帧从完整 `task-state` 的约 988 KB 降至约 0.7 KB。
- **帧操作与子 Agent 步骤后缀。** `messages: { from, keep, update, append }` 基于长度 `from` 保留前 `keep` 条、按升序索引原地替换同 ID 的 `update` 行并拼接 `append`（中间插入、删除或换序从变更点起整段重发尾部，保证顺序精确）；`set` 携带除 `messages`/`sync` 外变更的顶层字段完整值，`unset` 列出移除字段（客户端拒绝两者冲突或包含 `messages`/`sync`）。非原生 `delta-v2` 请求附加 `steps=1` 时，`update` 项可携带 `steps: { from, keep, lastId }` 仅增量传输 `message.subagent.steps` 的变更后缀（Host 步骤摘要预算每基线 512 KiB，早于尾页的历史行始终整行发送，任何 ID 或条数失配按基线修复处理）。
- **冻结行比较与引用保持。** Standard 与 ACP 存储的消息行深度冻结（修改时换新对象），Host 对尾页网页流与窗口手机流仅投影和比较名字（`rowName`，放回磁盘再载入仍相同）变化的行；所有差异均从该读者对应 `dataScope` 已投影的授权视图上计算，绝不泄露完整帧会省略的字段。客户端应用 `task-messages` 时复用影子里未变消息与顶层字段的同一对象引用，`useTranscriptProjection` 与 `projectTurns` 按引用相等直接跳过历史回合重算。

### 分段读取历史

源码：[task-history.ts](../packages/protocol/src/task-history.ts)、[task-history.ts](../apps/host/src/task-history.ts)、[sessionHistory.ts](../apps/web/src/core/sessionHistory.ts)、[OlderHistory.tsx](../apps/web/src/shell/OlderHistory.tsx)。

- **按整轮切页与选择加入。** 一轮从一条非 `steered` 的用户消息起至下一轮开始前止（首条用户消息前的系统行并入最早一轮），分页从不切开同一轮。网页与桌面端显式选择加入，不带参数的旧读者与导出接口仍获逐字节一致的整份详情：
  - `GET /link/api/tasks/:id?history=tail`（及写入的 `include=detail-tail`）返回最新至多 10 轮、约 1 MiB（单轮超大时至少保留最新一轮），附 `history: { total, start, hasOlder, cursor?, previousId?, earlier, earlierSince? }`，拥有独立 `tail` ETag 与 `304` 重验。
  - `GET /link/api/tasks/:id/history?before=<cursor>` 返回游标前至多 40 轮、约 2 MiB。`cursor` 格式为 `索引.消息ID的SHA256前16位base64url`：格式非法回 `400 history-cursor-invalid`；历史被压缩或回退改写导致索引越界或 ID 不符回 `409 history-cursor-stale`，客户端重读最新页后再用新游标续读。
- **早期事实与 `earlierSince` 校验。** `earlier` 汇总 `[0, start)` 区间的轮数、步数、启动过的子 Agent 数、计时轮数与 `activeMs`、路由用量、首轮原生分叉标记与输出标记，使顶栏与用量条无需拉取全量历史。Host 跟踪至多 256 个会话（非冻结行预算 32 Mi UTF-16 单元）上次读取的行的名字，记录 `start` 之前发生原地改写或删除的最新 `earlierSince` revision；重连或 HTTP 复读时，仅当 `earlierSince` 不晚于本地已持有早期页所在 revision 且 `previousId` 衔接时才拼接旧页，同一 SSE 订阅内的 `task-messages` 则通过 `from === start + 本地尾页条数` 原地把 `< start` 的 `update` 路由给已加载早期页（`keep < start` 触发修复并丢弃旧页）。
- **网页渐进补页与原位重验。** 打开会话只读最新页；首屏不足一屏且 `hasOlder` 时给首次补页最多 120 ms 窗口，超时先渲染已有内容并在上方留白（慢读才出现单转圈，无文字骨架跳动），读者上滚至距顶 1.25 屏内自动预读（连续至多 3 页），插入前经 `holdAnchor` 锁住阅读锚点。会话内查找、打印、导出、交接或展开全部子 Agent 时拉齐所需历史页。当新完整状态要求重读早期页但分页边界与消息顺序仍衔接时，正文与刻度条临时保留已显示的旧页并在后台补读到阅读锚点（核验完成前暂停旧轮编辑、分叉、复制到此与交接，临时行不进缓存或导出）。

### 流量计数

Host 自启动起在内存中统计出站字节与事件循环健康度（[traffic.ts](../apps/host/src/traffic.ts)、[blocking.ts](../packages/core/src/node-kit/blocking.ts)），重启清零，不含任何会话正文、标题、设备名、地址或错误原文，仅向 `admin` 设备或 `host.sock` 本机命令行开放 `GET /link/api/traffic`（`pnpm latch traffic [--json]`）。

- **帧分布、尾页称重与断流诊断。** 按事件类别、`/snapshot` 与 `/tasks/:id` 统计次数、字节数与 9 档大小桶（≤256 B 至 >4 MiB），保留至多 1,000 个会话与最近 100 条已关闭事件流。`history=tail` 响应按裁剪时已知行大小统计 `kinds.detail.tails`（总行数、>64 KiB / >1 MiB 行数、按角色字节分布及最大行/最新轮峰值）。每条流记录 `maxFrameBytes`、`drainWaits`，关闭时记录 `pendingBytesAtClose`、`stallMsAtClose`、`loopLateMsAtClose` 与 `closeReason`（`backpressure`、`evicted`、`authorization-lost`、`host-stopping`、`write-error`、`peer-closed`）。
- **事件循环延迟与停顿归因。** `loop.startup` 与 `loop.serving` 分开统计 50 ms 定时器的延迟分位数（p50、p99、max 及迟到 ≥250 ms / ≥1 s 次数），并附 `gc`、`memory`、`slowReads`、快照/详情响应耗时与磁盘字节最大的前 10 个会话 `largest`。耗时 ≥5 ms 的同步工作通过固定标签登记到 `blockers`（<5 ms 计入 `brief`）；最近 64 次 ≥250 ms 的停顿记入 `stalls`，包含顶层 4 个耗时标签、`unattributedMs`、进程 `cpuMs`、内核 `systemCpuMs`、缺页中断与抢占次数（`cpuMs` 远小于迟到时间表明睡眠或等待磁盘/换页调度；`systemCpuMs` 占比高表明内核 I/O；`cpuMs` 相当且 `unattributedMs` 高表明存在未打标同步热点）。≥1 s 的停顿每 10 秒至多记一行日志。

## 插件的会话面板

页面沙箱与桥见 [APP-PAGES.md](./APP-PAGES.md)，面板作者 API 见 [PLUGIN-DEVELOPMENT.md](./PLUGIN-DEVELOPMENT.md)。状态一致性规则：

- 面板仅在 Host `catalog.uiPanels` 声明时出现；异步 `readData` 响应按包、面板、会话、运行与重试序号严格归属，切换会话、离开页签或停用包时立即卸载按内容摘要加载的 React 组件并取消在途请求，读取租约保留至 Host 回调实际结算。
- 客户端绝不随流式 token 高频轮询面板数据，仅在会话运行状态改变或用户显式刷新时重读。
- 面板触发「写入对话」（`compose`）只向当前有效会话草稿追加文本（卸载后的迟到回调丢弃），不直接发起运行；实际发送统一经 `useSubmission` 持久化待发记录与 `requestId`。Standard 技能指令在每轮开始时随用户输入一起冻结落盘，运行中替换插件不改变本轮指令。

## 客户端与原生传输索引

统筹的独立投影、条件读取、草稿与原生待核对请求见[项目统筹的读取与恢复](streaming/clients-and-native.md#项目统筹的读取与恢复)。

### 桌面端的转发与流

Electron 页面经 `latch://app/link/` 与主进程 `proxy.cjs` 的 `host.sock` 512 KiB 零拷贝流收发请求与附件分片，并通过 `snapshot?part=attention`（`x-latch-directory: v1`）与 `events?directory=1` 维护跨电脑轻量目录及 15 秒后台电脑流休眠。[详见客户端与原生流](streaming/clients-and-native.md#桌面端的转发与流)。

### 原生客户端的流

原生 HTTP/2 客户端以请求开始时的正文验证窗口为准获取快照与增量事件流，依托有界 canonical 重放日志、双游标应用后确认与 `PaddingClock` 掩护节拍同步状态，网络断开绝不自动重放写请求。[详见客户端与原生流](streaming/clients-and-native.md#原生客户端的流)。

### 手机重连

手机端在局域网 Bonjour 直连与签名连接簿中继之间按连接偏好错峰拨号竞速，实施过早掉线阶梯冷却、空闲无感切回直连、自适应 HTTP/2 PING 判活及前后台 `verification/resume` 窗口复核。[详见客户端与原生流](streaming/clients-and-native.md#手机重连)。

### 正文阅读与发布

iOS 与 Android 通过 `reader-v1` 1 MiB 结构整形窗口、`messages-v1` 按需补页、`transcript-v1` 超长字段分段以及 `@MainActor NativeBodyPublication` 应用回执与 `NativeTaskPublicationGate` 版本门禁保证正文单调发布。[详见客户端与原生流](streaming/clients-and-native.md#正文阅读与发布)。

## 回合、审批与运行状态索引

### 输入身份与分叉上下文

Standard 与 ACP 在接纳输入时将客户端 `requestId` 写入用户消息以关联发送气泡与幂等重试，并通过 `forkContext`、`nativeFork`、`importContext` 与 `accountSeed` 区分原生历史分叉与携带折叠前缀文本的重建。[详见消息、审批与取消](streaming/turns-and-approvals.md#输入身份与分叉上下文)。

### 从这里编辑

用户消息的「从这里编辑」始终通过 `POST /tasks` 的 `editOf: { taskId }` 在该条消息之前分叉新会话（绝不原地篡改原会话历史），并在改动记录完整覆盖时提供确认后的项目文件退回与 `POST /attachments/:id/reuse` 附件复用。[详见消息、审批与取消](streaming/turns-and-approvals.md#从这里编辑)。

### 会话设置的写入

权限模式、模型与思考档位共用单会话写入门禁：切换权限后的发送或排队派发必须等待换档确认，写入结果未知时提供不带红色报错的核对、原号重试与本地放弃。[详见消息、审批与取消](streaming/turns-and-approvals.md#会话设置的写入)。

### 排队状态与实际发送

`TaskDetail.queue` 按 Host 派发顺序同步等待、暂停与丢弃状态并按上传设备保留附件占用；上一轮正常结算且无待决审批时由 Host 连续派发，支持按 `runId` 与 `contentRevision` 转为运行中引导。[详见消息、审批与取消](streaming/turns-and-approvals.md#排队状态与实际发送)。

### 追加到运行中的一轮

当本轮声明 `TaskDetail.steer` 时，`steer: true` 将补充消息经 `Bridge.steer` 并入当前回合而不切新轮，并以 `Message.steerDelivery` 跟踪实际消费状态，未答复时返回 `409 steer-unknown` 防止重复创建消息。[详见消息、审批与取消](streaming/turns-and-approvals.md#追加到运行中的一轮)。

### 本设备的发送投影

提交输入后本设备按目标会话独立投影临时气泡，离线时禁发，结果未知时锁定对应输入框并以同一 `requestId` 重试，仅凭 Host 消息列表出现该 `requestId` 的证据或用户显式核对后放弃来结束未知状态。[详见消息、审批与取消](streaming/turns-and-approvals.md#本设备的发送投影)。

### 取消的请求 ID 与回执

`POST /link/api/tasks/:id/cancel` 携带持久 `requestId` 与目标 `runId`，Host 先写审计再交 Driver 核对运行身份，仅在执行端真实结算后返回 `stopped` 或 `ended` 回执并随会话持久化。[详见消息、审批与取消](streaming/turns-and-approvals.md#取消的请求-id-与回执)。

### 清空上下文

`freshContext: true` 在用户消息上写入持久化的 `Message.freshContext` 上下文分界（分叉种子亦以此为界），发送前仅作为本设备内存选择；Driver 已清旧上下文但本轮未启动时以 `TaskDetail.contextCleared` 明示。[详见消息、审批与取消](streaming/turns-and-approvals.md#清空上下文)。

### 再次旁支提问

每个浏览器窗口为单个会话保留一张旁支卡，卡片仍在时再次提问须先确认保留首问还是替换（替换仅绑定确认时刻那张卡的请求 ID，不重发结果未知的首问）。[详见消息、审批与取消](streaming/turns-and-approvals.md#再次旁支提问)。

### 子 Agent

Harness 派出的子 Agent 与 Codex 原生团队委派统一收敛在 `Message.subagent` 工具行，父轮挂起等待后台子 Agent（`RunLive.awaitingSubagents`）时保持已结算段落稳定，子审批经 `Approval.subagentId` 归属。[详见消息、审批与取消](streaming/turns-and-approvals.md#子-agent)。

### Agent 提问与回答

派活确认、工具提问和 Codex 异步问题统一经详情 `questions` 进入输入框上方的 `QuestionDrawer`（区分阻塞式与 `nonBlocking`），提交前持久化 `requestId` 与答案，多设备并发作答只接收一份，异步回答提交时须绑定界面所示的运行轮次或明确开始新一轮。[详见消息、审批与取消](streaming/turns-and-approvals.md#agent-提问与回答)。

### 时间与用量

所有时间戳与运行时钟统一采用 Host 时钟并通过 `hostTime` 消除客户端本地时钟偏差，运行计时扣除审批等待并集 `waitMs`；多步 token 合计绝不把缺测字段当作 `0`。[详见消息、审批与取消](streaming/turns-and-approvals.md#时间与用量)。

### 运行的真实状态

`TaskSummary.live` 记录真实活动阶段与 `lastEventAt`，Host 以单一最小到期定时器检测模型 2 分钟、命令/工具 10 分钟无动静沉默（支持 `keep-waiting` 翻倍推迟，绝不因沉默强停），异常结束统一写入 `TaskSummary.runEnd`。[详见消息、审批与取消](streaming/turns-and-approvals.md#运行的真实状态)。

## 阅读位置与渲染投影索引

### 阅读位置

对话正文的 `scrollTop` 仅由 `useReadingPosition` 写入，严格区分底部跟随（`follow`）与锚定首条可见 `data-message-id` 偏移（`read`），配合 `content-visibility: auto` 与超 40 轮虚拟挂载窗口消除流式跳动。[详见阅读位置与渲染安全](streaming/reading-and-rendering.md#阅读位置)。

### 搜索定位与阅读标记

正文搜索与页内 CSS Highlight 查找均不篡改消息 DOM（查找按 `detail.sync.revision` 增量重扫并自动挂载大折叠），失败会话仅在可见活跃窗口内上报已读打开标记。[详见阅读位置与渲染安全](streaming/reading-and-rendering.md#搜索定位与阅读标记)。

### 工作过程的行

客户端在不改动原始工具载荷的前提下执行单层 `unwrapShell` 命令还原、16 色 ANSI 映射、Codex 已脱敏 `ToolDetail.actions` 归类、连续工作段折叠、每帧合并（`frameGate` / `liveDetail`）与 180 ms 匀速出字。[详见阅读位置与渲染安全](streaming/reading-and-rendering.md#工作过程的行)。

### 文件差异的设备投影

Host 在 HTTP、SSE 与原生重放出口按设备当前 `dataScope`（`all`、`files`、`work`）先投影再做增量编码：`work` 剥离差异正文与未分类编辑载荷、消费并剥离 `outputWithoutFiles`，零字节膨胀且不影响真实审批哈希与执行。[详见阅读位置与渲染安全](streaming/reading-and-rendering.md#文件差异的设备投影)。

## 继续开发时的验证入口

运行命令、按改动选择回归与事件流定向安全用例见 [TESTING.md](./TESTING.md)；补充聚焦用例：

| 改动领域 | 聚焦用例 |
| --- | --- |
| `delta-v2` 消息增量与尾部分页历史 | `apps/host/test/task-messages.test.ts`、`apps/host/test/task-history.test.ts` |
| 版本门禁与来源优先级 | `apps/web/test/projection.test.ts` |
| 工作过程分段、流式渲染与思考收起 | `e2e/stream-render.e2e.ts` |
| Markdown 流式切块、差异投影与危险内容清洗 | `apps/web/test/message-content.test.ts`、`apps/web/test/client-diff.test.ts`、`apps/web/test/client-export.test.ts` |
