---
description: 客户端与原生流：基于 fetch 的 SSE 重连、Host 停止与睡眠通告、桌面端零拷贝转发与跨机目录、ProjectionGuard 版本门禁与缓存、未发送草稿、iOS/Android 原生重连与重放游标、reader-v1 正文阅读与验证窗口。
sources:
  - apps/host/src/native-replay.ts
  - apps/desktop/src/proxy.cjs
  - apps/web/src/core
  - native/ios/Sources/LatchNativeCore
  - native/ios/App/Conversation/ConversationReader.swift
  - native/android/core
  - native/android/app
---
# 客户端与原生流

本文承接 [STREAMING.md](../STREAMING.md)，规定浏览器、Electron 桌面端以及 iOS / Android 原生客户端的事件流重连、版本门禁、内存缓存、草稿落盘、原生重放游标、`reader-v1` 正文发布与正文验证窗口机制。

## 客户端：事件流、凭据与版本门禁

源码：[useHarness.ts](../../apps/web/src/core/useHarness.ts)、[eventStream.ts](../../apps/web/src/core/eventStream.ts)、[credentials.ts](../../apps/web/src/core/credentials.ts)、[api.ts](../../apps/web/src/core/api.ts)、[projection.ts](../../apps/web/src/core/projection.ts)。

网页恢复上次选中的会话时，先以首份快照核对会话与 Agent 名单：已确认删除的 Agent 名下，普通已结束聊天不再自动拉取正文或订阅会话流，但保留手动查看历史、恢复运行中会话与处理未决事项的能力；名单暂缺时不推断为已删除。

### 基于 fetch 的事件流

客户端不使用浏览器原生 `EventSource`：`eventStream.ts` 用 `fetch` 读取 `text/event-stream` 并自行解析，以便精确读取 HTTP 状态码、将 `401` 交认证层处理而非盲目无限重连。

| 情况 | 客户端行为 |
| --- | --- |
| 响应 `2xx` | 触发 `open`，逐帧解析并派发业务事件 |
| 建连失败、非 `2xx`、流结束、等待响应头超 10 秒，或建连后 35 秒（Host 15 秒心跳两倍加余量）无任何字节 | 已收到过数据的活跃流遇单次干净 EOF（如后台凭据续期宽限期结束）或休眠唤醒时钟跳变（定时器晚到 ≥15 秒）时，先静默重连一次；页面隐藏期间超时均先静默重连，新连接失败才报断线。首次意外断流 50 ms 快速重试一次，仍失败按 1、2、4、8 秒退避，之后每 15 秒重试（远程电脑与非回环 HTTPS 浏览器附加 ±20% 随机抖动；本机 `host.sock` 桌面端与回环浏览器不加抖动）。重新联网（流已断或过旧）或页面重新可见且在线时立即重连 |
| 浏览器 `offline` | 断开事件流、取消在途 HTTP 并停止重连，待重新联网或页面可见且在线时恢复；本机桌面端经 `host.sock` 通信，忽略浏览器 `offline` 及无故障 `online`；浏览器收到 `online` 而当前流仍新鲜已连接时只做轻量快照核对，不闪断状态 |
| `401 renewal-required` | 先调用凭据续期，成功后静默立即重连一次（定时或请求触发续期成功后亦静默轮换活跃流）。续期失败、正在等待下次续期（桌面端页面从不自行续期）或续期后仍返回 `401` 时报告断线并退避重连 |
| 其他 `401` | 按退避重试，由断线后的快照同步裁定进入连接登记页还是显示暂时故障 |
| `deferReconnect(ms)` | 放下当前连接，此后重连前至少等待 `max(ms, 当前退避)`，直至下一条流成功打开 |

- **修复后重新协商。** 增量协议基线失配触发修复后，该连接降级为完整帧模式；完整帧无故障收满 60 秒后静默换流重新协商 `delta-v2`，每个会话视图（事件流对象）至多尝试 2 次，此后固定读完整帧（此时 `repair()` 返回 `false`）。静默轮换不计为断线，不计入重连耗时。
- **桌面端快速探活与唤醒。** 转发请求或流因 `host.sock` 连接失败（不含超时与主动取消）时，主进程至多每秒一次立即检查 Host 进程（发现崩溃立即重启，活着无应答时不计入「没有响应」计数），主进程报告 `running` 时页面立即重连。系统睡眠唤醒信号（`wake.onResume`）同时通知其他电脑页面重连，不附带本机任何信息。
- **Host 实例更换（`retainedDetail`）。** Host 重启或重建后，若新快照与旧快照仅 `instanceId` 不同（同一 Host、设备、监听方式、数据范围与权限）且会话仍在列表内，已显示的正文留在原处标为非实时（`retainedDetail`），不闪骨架、不跳滚动位置；守卫失效重绑，新实例详情到达后整份替换、绝不与旧内容合并。保留期间禁用分叉、编辑、复制到此、交接与发送证据判定，隐藏排队托盘；已读早期页按 [分段读取历史](../STREAMING.md#分段读取历史) 后台核验到阅读锚点。权限或范围变化、会话消失、读取被拒或登出时立即撤下。
- **断流恢复与重连诊断。** 主动换流、暂停或替换等待响应头的请求不报断线；收到数据且持续打开满 5 秒才重置退避并恢复静默轮换与 50 ms 快试额度。意外断流先等 50 ms 快试，满 150 ms 仍未打开才发起快照探测（明确 HTTP 失败立即探测，同状态重复探测至少间隔 10 秒）。每台电脑在页面内存保留最近 10 次重连记录（断流至流打开、同步完成、正文实时的毫秒数，以及建连/响应头超时/HTTP/读流/心跳超时/EOF/事件处理类别与状态码），可在「设置 › 关于 › 实时连接」或本机崩溃横幅复制（不含其他电脑信息）。
- **`open` 不等于 `connected`。** 首次加载或重连须先完成 `/snapshot` 与当前会话 `detail` 的 HTTP 同步，确认选择有效、流仍打开且在线，`.app-shell[data-connection]` 才置为 `connected`（其余为 `connecting`、`reconnecting`、`offline`）。切换列表会话时并行拉取快照与详情，快照确认权限与版本后才采纳并行详情。全局 `refresh` 的 `instanceId` 不同则立即重绑重同步；相同且 `revision` 更新时中止旧详情读取、先读新快照（唯一例外是与切换会话同时发起的并行详情，若同批快照版本已不低于该 `refresh` 则直接采纳并合并冗余同步）。
- **`resyncs` 纪元与 30 秒条件核对。** `useHarness.resyncs` 仅在「重新建立状态」的同步（首屏加载、重连、离线恢复、页面重回可见、凭据续期/失效恢复、手动重试）发布快照时递增，跟随日常事件更新与切换会话不递增，供 UI 控制一次性现场过渡动画。可见且联网页面每 30 秒带 `If-None-Match` 轮询 `/snapshot`：Host 经权限与窗口复核未变时回 `304 Not Modified`（带 `x-latch-instance`、`x-latch-revision`、`x-latch-host-time`、`x-latch-renew-after` 与可选 `x-latch-tasks-as-of`），客户端仅推进修订与时钟并复用列表与目录对象引用，省去未变会话详情读取。

### Host 宣布的停止与睡眠

[hostState.ts](../../apps/web/src/core/hostState.ts) 仅接受 `instanceId` 匹配且结构合法的通告：

- 收到 `stopping` 或 `sleeping` 时连接状态转 `reconnecting`，以 `retryAfter` 调用 `deferReconnect`（期间不按 1 秒退避盲猜，断流时也不立即探测快照；重新联网或页面重回可见时立即重连并解除等待下限）。
- 通告、设备离线、主进程 Host 异常与明确拒绝立即弹出横幅；普通流中断延迟约 1 秒显示（HTTP 快照仍正常应答而仅 SSE 重连中时宽限 2.5 秒），显示后至少驻留 1.5 秒（`useGrace`），但 `data-connection` 与写入门禁不等宽限。快照正常应答而仅选中会话详情返回 `4xx`（`401` 除外）或自身 `5xx`（`502–504` 除外）时归为会话级错误 `refusesOnlySession`：保持 `connected`，仅在会话区展示 `sessionError`。任一快照应答、重连达 `connected`、收到 `awake` 或重连收到 `401`（说明 Host 已恢复应答）即清除通告。

### 失败的说法与旧 Host

`errorMessage`（[api.ts](../../apps/web/src/core/api.ts)）严格区分错误来源：`ClientError` / `MessageError` 与 Host 业务文案按规定展示（`apps/web/src` 内 `new Error` 仅限 ASCII 内部码）；`fetch` 传输未达转为 `NoAnswerError`；前端自身异常写出错误名并向控制台打印一次堆栈，绝不伪装成网络断连且不外发上报。

每次前端构建写入 `dist/web/build.json`，Host 启动时读入快照 `build`。页面构建号新于 Host（或 Host 未报告）时提示重启 Latch（仅本机桌面窗口提供 `restartHost` 按钮）；页面旧于 Host 时不弹窗，由侧栏底部「检查更新」读取 `/link/build.json` 提供「重新载入」。页面不为旧 Host 写降级兼容；复用已有 Host 启动且新参数未生效时按 `host.ignoredLaunch.at` 提示一次。

### 桌面端的转发与流

桌面端页面自 `latch://app/link/` 加载，主进程（[proxy.cjs](../../apps/desktop/src/proxy.cjs)）经 `host.sock` 转发请求与流并注入设备凭据：冷启动从快照 `x-latch-renew-after` 同步续期时刻，到期时合并并发转发统一续期；响应体以 512 KiB 水位零拷贝流回传，避免 `host.sock` 8 KiB 内核缓冲逐块停顿；页面关闭或取消读取时主进程同步断开上游。附件经独立 HTTP 单次或分片 `PUT` 限量转发，大文件按原请求标识断点查询下一分段，关闭页面不留原件副本。

**跨电脑轻量目录。** 主进程对每台已配对电脑以 `x-latch-directory: v1` 请求 `snapshot?part=attention`（携带 ETag，本机 `304` 且 `x-latch-instance` 一致时免重算通知、Dock 与菜单栏；向后翻页用 `x-latch-directory-after`，仅保留当前页与一页历史游标），Host 按设备权限投影最近 60 个 Code 会话、已授权项目、Agent 与聊天室摘要及最小通知状态，绝不含会话正文、预览、项目路径或密钥。主进程另订阅 `events?directory=1`（Host 过滤运行中会话单纯 `model`/`tool`/`command` 阶段切换的失效事件）。主窗口仅对舞台活跃电脑、连接中或设置正查看的电脑及最近 1 台备用电脑保持连接；备用电脑离开舞台 15 秒后暂停详情流（期间若收到权限变更立即重读并撤下收回内容），更早的电脑断开并卸载工作台，草稿与未知写请求按电脑隔离保存在本地存储。

### 版本门禁

`ProjectionGuard` 强制执行三项单调检查：
1. **选择代次（generation）**：切换会话、重绑 Host 实例或使旧请求失效时递增，淘汰旧 HTTP 与旧 SSE。
2. **实例匹配（`sync.instanceId`）**：必须等于当前 HTTP 快照确认的 Host 实例，杜绝重启前后状态混杂。
3. **修订与来源优先级**：丢弃低于已接受 `revision` 的详情；同 `revision` 时 `stream` 优先于 `HTTP`（流可覆盖同版 HTTP，迟到 HTTP 与重复流不能覆盖已接受的流）；一旦接受带版本状态，不再接受无版本详情。

**有界内存缓存与预读预算。**
- 页面内存按 LRU 保留最近 24 个会话详情（总预算 64 MiB，单会话上限 32 MiB、50 万槽位；离开会话时若补页超单会话预算，按分页边界优先裁留最新两页或最新一页及对应游标与 `earlier` 事实）。ETag 严格绑定当前内存正文，一旦被 SSE 或写回执替换、淘汰或失权即刻删除。
- 桌面与平板在指针悬停/键盘聚焦列表行满 100 ms 或桌面主键 `pointerdown` 时发起单并发预读（待用槽至多 12 份，仅离开正在读的那一行才取消），并在空闲无活跃流式发言时低优先级预热当前空间顶部少数活跃会话与聊天室（遵守私有门禁，绝不抢占悬停预读）。预读详情返回后才排队预取末尾附件与最近 1 轮（正式打开为 3 轮）文件改动，受客户端 `readAheadBudget.ts`（突发 20、每秒补 10，每预读会话占 4）节流以免触碰 Host `RATE_LIMITS.files`。
- 决定卡共用单次 `history=tail` 条件读取（作答后必重读）；`/btw` 旁支卡回答期间每秒带 ETag 轮询分叉详情。刚打开会话的首帧最多多留 120 ms（`OPENING_HOLD_MS`）等待 Host 返回首屏行内文件引用识别（仅按下或打开时查询，悬停不查以免触发远程 `file.view` 审计），已画首帧后不再遮挡。
- 切换会话不销毁正文容器与编辑器实例（不加会话级 React `key`，侧边视图以 `GenerativeUiStageProvider` 的 `scope` 隔离）。文件改动、交付/PR、文件树、聊天室详情（至多 24 间）、Agent 视图与用量均仅在同权限域内存做有界 SWR 缓存（本机暂存/撤销写入后的读取绝不并入写前在途请求）；实例、设备、权限变化或登出同步清空全部缓存，完整列表确认会话已删除时立即撤下正文与事件流。快照与 `task-state` 交错时，仅当 `detail.sync.revision >= snapshot.revision` 且列表行 `updatedAt` 不晚于详情摘要时才用详情更新列表摘要。设备被撤销、满 30 天未验或地址不符时清空全部内容退回连接页。

### 未发送的草稿

草稿按设备与会话存于 `latch.drafts.<origin>.<deviceId>`（14 天未改过期丢弃；打开时防抖写入、离页立即写入，多窗口仅写各自改动过的草稿；卸载或撤权标记写入后禁止旧实例落盘）：
- **仅驻内存的内容**：附件与文件引用；符合 `@latch-code/protocol` `looksSecret`（同 Host 日志脱敏规则）的文本；聊天室草稿（按 `storageScope`、设备与房间隔离，失权或删房即清）；`dataScope !== 'all'` 设备上的私有会话草稿与含项目文件摘录草稿（带私有标记，收窄范围立即移除）。
- **听写、会话引用与提交结算**：听写音频与临时转写仅留输入设备本地，取消或切会话丢弃迟到结果；快捷会话引用临时块不落盘，新会话草稿仅存有效引用 ID（不含来源正文，排除引用段与代码围栏）。普通发送接纳后消费原会话草稿（`resent` 重发旧消息不动当前草稿；切走会话后收到回执仅结算原请求而不强跳会话）。会话被确认删除（完整列表 `tasksComplete` 不再含它或同批 `404 task-not-found`）、设备撤权或退出时立即清除草稿。创建 Agent 的未知写请求独立于草稿，跨窗口通过 Web Lock 互斥核对同一 `requestId`。

## 原生客户端的流

源码：[native-replay.ts](../../apps/host/src/native-replay.ts)、`native/ios/Sources/LatchNativeCore/`（`Workspace.swift`、`BodyReading.swift`、`BodyPublication.swift`、`TaskStreamProjection.swift`、`Events.swift`、`Paths.swift`、`Reconnect.swift`）、`native/android/core/`。

Host 以请求开始时刻的正文验证窗口为准：已锁定的快照请求仅返回摘要；读取或压缩途中若权限收窄、原窗口失效或被替换，Host 在写出响应前直接拒绝（原窗口正常原地续期不影响读取）。原生 HTTP/2 客户端断线重连仅恢复读取通道，绝不自动重发任何写请求。

### 手机重连

- **渐进列表补读与预水合。** 启动时先从目标电脑的加密资料库预水合缓存快照再展示主标签页（冷启动最多等 150 ms 获取首份 `NWPathMonitor` 路径基线，其他电脑只读列表延后至主连接就绪后建连）。刚连上或回前台时若 Host `tasksComplete` 尚未为真，先渲染已有行并限次补读直至 `tasksComplete: true`。
- **路径偏好、错峰竞速与阶梯冷却。** 每台电脑支持 `自动（直连优先）`、`优先中继`、`仅经中继` 三档连接偏好。Bonjour 浏览随存储打开启动，尚无浏览结果时直连最多等 500 ms；自动模式首次拨号在局域网有直连候选时中继让行 250 ms（当前网关上次直连胜出时让行 600 ms），蜂窝网、断线恢复或手动重试时直连与最多 2 条错峰中继（备选等 1.5 s）同时竞速；`优先中继` 给直连加 1.5 s 延迟，`仅经中继` 跳过局域网发现（手动点选已签名直连地址仍允许单次拨号）。并发 DNS 预热按域名合并至多 6 个。普通失败直连冷却 60 s、中继冷却 15 s；新装路径短时异常掉线（直连 <60 s、中继 <20 s，主动驻留 >30 s 断开不算）计入过早掉线阶梯冷却（直连 `30s → 120s → 300s`，中继 `15s → 45s → 120s`）并将网关记忆切向中继，防止弱 Wi‑Fi 反复震荡；手动重试或显式切路立即清空冷却。
- **空闲路径升级与并发核验。** 自动模式下经中继在线满稳定期（新连 10 s、恢复 30 s）后若发现可用直连或首选中继变更，等待连接无活跃非流请求时在后台拨新连接，通过撤销与 `verification/resume` 窗口核验后无感接替旧连接，保留当前会话与草稿。新连接同时发出撤销核查与快照（先判撤销；持有窗口或恢复凭据时以 6 s 超时先跑 `verification/resume`，尽快淘汰被 NAT 静默黑洞的中继连接；Face ID 关闭且无窗口时才预取新验证质询，以免作废已有窗口）。
- **HTTP/2 判活与中继超时。** 直连每 2 秒发 HTTP/2 PING（连续 2 次无应答且期间无新鲜入站帧则关闭）；中继恒定掩护模式每 10 秒 PING，智能低功耗（`adaptive`）模式放宽至 35 秒且近期有入站帧时跳过，但满 55 秒无双向 PING ACK 必补一次保活 PING（后台 `standby` 暂停主动 PING，唤醒满 55 秒立即补发）。收到 `ViabilityUpdate(false)` 立即按直连 2 s / 普通中继 5 s / 自适应中继 8 s 探活，恢复 `true` 时立即重发新鲜 PING 重置截止时间。Host 端按直连 90 s / 中继 135 s 设 HTTP/2 空闲超时，直连 10 s / 中继 140 s 设半开驱逐，中继 SSE 心跳放宽至 30 s、背压排空宽限 25 s（覆盖 15 s 保护期）、中继只读请求超时 30 s、knock 唤醒超时 7 s（直连 3 s），iOS 事件流空闲超时 75 s。每轮重连各阶段耗时仅记入内存环形缓冲，不含地址、ID 或秘密。

### 重放与游标

- **独立序号与有界重放日志。** Host 在运行代次内为原生 SSE 维护连续序号与数量/字节双有界的 canonical 完整事件日志（SSE `id` 始终为重放游标，含心跳与 `resumed` 注释帧）。日志仅保留当前有原生流打开或关闭后 90 秒内的会话正文（至多 64 个会话，淘汰或首次略过时记一条该会话的 `refresh`）。
- **续接、压缩与先应用后确认。** 续接请求携带 `resumeEpoch` 与 `resumeAfter`（非法回 `400 invalid-resume`），按当前设备权限与正文窗口过滤后合并相邻列表提示；单会话正文 >256 KiB 或合并后业务事件 >7 条时裁留最新完整 `task-state`，仍 >7 条或游标已淘汰时改发带 `resumeRequired` 的 `checkpoint`（超 400 KiB 的增量原生流直接发整形尾窗）。非敏感路由 ≥1 KiB 响应支持 `br`/`gzip` 流式限额解压。Swift `NativeWorkspace` 加密保存至多 16 条流的已应用 `(epoch, sequence, revision)`，列表与正文分设游标：仅在页面实际消费事件后才 `acknowledge`（内存 1.5 s 合并写盘，进后台/锁定/关闭前立即刷盘），列表快照绝不确认尚未应用的会话正文。
- **掩护节拍（`PaddingClock` / `NativePaddingPacer`）。** 手机与 Host 对齐节拍：有待发数据、2 秒内发过数据，或处于批准/拒绝/取消后的 15 秒保护期内走 40 ms 网格，空闲走 250 ms；大尺寸单元仅在 1 秒整界、待发积压 >4 KiB 且不在保护期及建连前 3.5 秒外层掩护期内开启，开启后活跃期顺延至大档结束后 2 秒；显式大块文件传输流在建连 3.5 秒后停发定时哑单元，静默 1 秒后补齐档位大小。

### 正文阅读与发布

- **`reader-v1` 窗口整形与分段读取。** iOS 与 Android 对当前会话详情请求 `reader-v1`：投影后详情按原生重编码大小（计入 `nativeJsonGrowth`）≤1 MiB、≤10,000 条消息且通过 `native-json.ts` 结构边界（深度 ≤48、对象 ≤512 键、键 ≤256 B、字符串 ≤1 MiB、安全整数 ≤2^53−1、无孤立代理项）时完整返回；否则整形为最新尾窗并附 `messageWindow: { start, total, clipped? }`：
  - 非消息字段以 128 KiB 为目标（审批与提问一字节不改，超限直接回 `413 task-state-too-large`），超预算时依次剥离 `contextSteps`、`contextEvents`、`requestContext`、`usageReport`、`results`、`fileChanges`、`plan`、`liveReasoning`、`liveText` 及 >4 KiB 可选字段并记入 `clipped`。
  - 消息从最新往前取（单条 ≤128 KiB、总量 ≤384 KiB，至少留最新 1 条），超限消息替换为保留同 ID/角色/时间/状态与首尾摘要的替身并标注 `clipped`。
  - 更早消息按 `?format=reader-v1&before=<index>` 读取 `messages-v1`（至多 256 条、384 KiB，带 `following` 消息 ID 校验衔接，`0` 回 `400 transcript-page-invalid`、越界回 `409 transcript-page-changed`）；iOS 首屏折叠后不足 1.5 屏时自动向前补至多 4 页，并按新增高度与实测挂载位置补偿滚动。超长单字段按 `row=<index>&fields=<text|reasoning|input|output|details>&part=<n>`（Unicode 标量边界切页）连续读完 `transcript-v1`。
- **条件重验、预热与加密媒体缓存。** `reader-v1` 详情支持 ETag 与 `304 Not Modified`；`NativeWorkspace` 仅在有效 `BodyLease` 内保留至多 12 个会话内存缓存并单并发预热可见列表首项（绝不自开窗口或触发 Face ID）。项目与附件图片支持 `?variant=thumb&max=360|960|1600`（Host 在空环境 `0700` 临时目录调 `/usr/bin/sips` 生成 ≤1 MiB JPEG，源文件上限 20 MiB，缓存命中前复核 fd、权限与 `If-Match`）及 `POST /link/api/attachments/resolve`（单批 ≤64 项）；iOS 仅在有效 `BodyLease` 内以独立 64 MiB / 512 项加密 LRU 缓存已验证缩略图与大图（关窗/锁定立即不可读），>8 MiB 附件仅取缩略图。
- **投影门与 `@MainActor` 应用回执。** `NativeTaskStreamProjection` 维护纯值流影子，`NativeTaskPublicationGate` 执行与网页一致的实例、会话、连接票据、修订与流优先门禁（Android 另通过 `StreamingMarkdownSession` 闭合前缀缓存仅重绘尾部流式叶节点）。`beginBody` 绑定已有窗口与不可伪造的 reader 序号；消费者须在 `@MainActor NativeBodyPublication.apply` 同步回调中核对当前选择并赋值返回 `true`，取得 `NativeBodyApplied` 后交 `Workspace.applied` 才推进修订地板与原生游标（仅运行中工具输出变化时会话视图按 150 ms 节流刷新；`refresh` 与 `tasks-invalidated` 作为元数据屏障，后续正文与心跳不得越过未结算屏障；每阅读对象至多 1 次完整帧修复，显示层对首个正文立即发布并在 24 ms 内合并后续候选）。

### 正文窗口

- **租约生命周期与原地续期。** 正文窗口绑定已认证连接与 App 打开回执，到期仅撤下正文、预览与待办详情（报 `expired`），不将底层 HTTP/2 连接判为离线；取消与无附言拒绝在窗口外仍可送达。持有有效窗口的连接可在到期前 5 分钟内请求 `verification/renew/challenge` 并用设备验证密钥签名提交 `verification/renew`（早于 5 分钟回 `409 native-renewal-early`，已过期或被新质询取代回 `403`），将同一租约顺延至签名起 10 分钟并记 `device.native.verified` 审计；iOS 在 Face ID 关闭且前台活跃时于到期前约 150 秒带 `LAContext.interactionNotAllowed` 静默原地续期。同实例 checkpoint 权限范围变化报 `bodyAccessChanged`，仅重建阅读对象而不重签窗口。

### 原生私有页面的到期恢复

Face ID 关闭时，前台原阅读意图（固定 Host 代次、页面、Agent 路径与会话代次）在窗口到期后自动走原验证入口恢复（我的 Agent 须先验证刷新 `PhonePrivateSnapshot.confirmed` 再读选中话题）；开启时保留显式「查看」按钮。退入后台时立即盖上隐私遮罩、刷盘游标并清空解密预览文件；窗口仍有效且系统保护数据可读时，内存正文与连接暂留至多 30 秒（进入零空包 `standby`，仅在未启用 APNs 或存在活跃灵动岛时保留剥离私有字段的只读状态监听），满 30 秒关连接（Face ID 开启时同步锁窗撤正文）。回前台撤遮罩前先本机复核到期与锁屏状态，再以直连 300 ms / 中继 2500 ms 超时并发竞速 `verification/resume`，被拒即刻撤下正文。

### 原生待办

Host 同时声明 `workItems` 与 `workItemTurns` 时启用「会话 | 看板」。待办要求、讨论发言、回复、证据与检查日志均受原生正文窗口与当前连接代次双重约束（即使在线换路恢复同一租约，旧连接读取的待办正文亦先撤下按新代次重读）。离线磁盘快照仅按采纳顺序写入非私有待办列表摘要，剥离私有待办、提议、正文与发言派生状态；App 锁定时立即撤下界面并锁定资料库。从讨论跳回原回合处理审批或提问时，必须同时匹配当前 `runId` 与 Host 指定的决定 ID。

### iPhone 与 iPad 的连接和写入

- **单流探测与离线阈值。** 单条 SSE 中断时先在原 HTTP/2 连接上探测快照，成功则就地退避（0.5 s 至 30 s）重开 SSE，失败才进入传输层重拨。无可拨中继时断链满 6 秒显示离线；有可拨中继时满两轮失败或满 24 秒才标离线并后台续拨。
- **单在途幂等写入。** 已打开会话的草稿仅驻内存（关窗隐藏、锁定/换机/失权清空）。发送、追加（`steer`）、排队、`@` 成员派活、改配置、分叉、重试与审批均携带持久 `requestId`，一次仅允许一笔待确认写入（会话列表与会话内均可重试以免阻塞后续操作；停止最长等 Host 结算 45 秒；放弃提交前先重读会话核对是否已列出该 `requestId`，未送达才退回 `PhonePending` 输入框）。重命名、置顶、归档与删除不留待确认队列，失败时提示一次并重读列表。正文搜索仅在有效窗口内发起且结果不落盘；回合文件汇总按 UTF-8 字节精确比对 `folders` 与 `cwd` 路径身份。
