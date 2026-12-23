# Latch Android

- 地址、mDNS（`NsdManager`）、中继不授身份。
- 跨网配对：手机用固定 Root、挑战和两把公钥算六位码，与电脑系统确认窗口逐位核对。
- 先验服务端敲门 HMAC 再发设备证书。仅 TLS 1.3、固定 SNI/ALPN、禁会话恢复；验过固定 Root 签名才发数据。
- 真机（`product` 变体）用两把不可导出的 Android Keystore 硬件密钥（优先 StrongBox）。连接免认证；正文窗口签名按生物识别设置（`BiometricPrompt`，默认关）。
- 密钥、邀请码、通行证、正文回执不进日志、URL、通知、Intent 参数或明文磁盘。窗口和恢复回执仅存内存；资料与缓存用 Keystore 主密钥及 AES-256-GCM 认证加密（`EncryptedVault`）。
- 进后台、重开、锁屏、撤销或窗口到期即撤正文与预览；主窗口开启 `FLAG_SECURE` 防系统最近任务快照泄露私有正文。后台至多留连接和窗口令牌 30 s，回来经 `verification/resume` 由 Host 复核。
- 断链按代并发竞速直连与交错中继（`NativePathDialer`，支持 `auto` / `relay_preferred` / `relay_only`）；中继在线且无活跃非流请求时，后台验过撤销与恢复窗口后无感切回局域网直连。写超时保留原 `requestId` 记入加密待发箱（放弃前先与 Host 核对是否已送达），`cancel` 与无附加说明的 `reject` 免正文窗口即可送达。
- 中继画像固定（`outer-pad-v2` 前 3 s 掩护与 `latch-pad/1` 单元节拍），直连 `h2`（每 2 s PING 判活，中继每 10 s）。文件逐块核窗口与 ETag，单流至多 1 MiB。
- 列表与正文各认游标，应用后才确认并持久化恢复游标；`delta-v2` 流影子与 `NativeTaskPublicationGate` 保证单调版本与同版本流优先于 HTTP。正文流式增量仅更新叶节点 `liveStreamState` 与 `StreamingMarkdownSession` 闭合前缀缓存，不触发顶层与已结算轮次重绘。
- 追加回执和提问按内容更新。订阅和决定跟随当前可见的代码会话或个人 Agent。异步结果核对电脑、会话与正文窗口。缓存不启用审批和提问。回答或跳过重试沿用原请求与内容。
- 会话里的附件只显示类型、名称与大小，纯附件消息也要保留。不自动读取内容；图片与文件预览仅在用户显式点击时拉取并留存内存。
- 交互视图的填入动作追加到草稿；发送只提交确认过的卡片文字，重试沿用原请求与来源。发送和放弃都保留输入框的草稿与附件，Host 确认后才报已发送。
- 排队内容按电脑、会话和正文窗口隔离。默认收起，保留总数、暂停和异常状态；展开按 Host 顺序显示文字、附件数和原因，支持转为引导/立即发送、上下调整顺序、拉取全文编辑与移除。后台或窗口失效时清除。模拟器场景用 `prompt-queue`、`prompt-queue-paused`。
- 电脑撤销须 Root 签名绑定电脑和本设备；本机移除清理连接资料、密钥与缓存。
- 看板须 `workItems`；子 Agent 对话只读；审批、提问与个人 Agent 分工确认（`dispatch`）带安全表面锁定，优先展示结构化标题并转义不可见字符；应用页如实标明原生页面框尚未实现，不暗示 OS 沙箱。
- 问答按题型校验，未确认回答按原请求和正文重试。正文锁定时不可重发。追加回执变更须更新对应轮次。
- 场景、流式与滚动渲染探针（`StreamBench`、`ScrollBench`）及模拟器免硬件的软件密钥仅限 `screens` 变体（`src/screens/`），严禁进入 `product` 变体与 `:core`（由 `pnpm check:boundaries` 与构建产物检查守住）。
- Vitest 经 `:testkit` 核对 `security-v1`、`link-v1`、`task-delta-v1`、`slash-match-v1`、`shell-unwrap-v1`、`board-v1` 共享向量及真实 Host / 中继互操作。

见 [原生流](../../docs/STREAMING.md#原生客户端的流)、[中继](../../docs/RELAY.md)、[界面设计](../../docs/DESIGN.md)。
