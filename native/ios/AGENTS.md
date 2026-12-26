# Latch iOS（`native/ios`）

iOS 与 iPadOS 原生客户端（`Sources/LatchNativeCore`、`App`、`QuestionWidget`、`NotificationService` 及 `Testkit`/`Screens`）。

## 不可由静态检查替代的不变量

- **身份与 Secure Enclave 密钥。** 网络地址、Bonjour 与中继不授予身份。跨网配对按固定 Root、挑战与双公钥算六位码核对 Mac 系统窗口；先验服务端敲门 HMAC 再发设备证书，仅用 TLS 1.3、固定 SNI/ALPN、禁会话恢复，验妥固定 Root 签名后才发数据；Mac 撤销须验绑定双端的 Root 签名，连接簿验签落盘后采用（换网即清临时直连地址）。真机双密钥在 Secure Enclave 不可导出（模拟器软件密钥与 `-LatchLive 1` 严限 `LATCH_SCREENS`）；连接免认证，正文窗口签名按 Face ID 设置控制（默认关并在前台到期前静默续期）。
- **秘密、后台与媒体沙箱。** 密钥、邀请码、通行证与回执不进日志、URL、通知（实时活动 URL 无 ID，未解封隐去标题）或明文磁盘。窗口与恢复凭据仅驻内存，资料与缓存按固定 Root 与设备 ID 隔离加密（仅 App Group 清洗后不含账号余额与会话的额度副本特许明文供锁屏读取）。退后台盖隐私遮罩并清解密文件，连接与内存正文最多暂留 30 秒进入零空包待机，回前台先查锁屏到期再经 `verification/resume` 复核。复制限本机且设到期，禁拖出与 Writing Tools；窗口内仅重绘四类位图驻内存，PDF 用内存 PDFKit 禁外链，HTML 用无 JS 无网 `WKWebView`。
- **双游标流与单在途幂等写入。** 直连 `h2` 与固定画像中继按代次错峰拨号，单文件流逐块核验窗口版本且 ≤1 MiB，取消经 NIOTS 关流等待。列表与正文分设加密游标，严格在 `@MainActor` 应用后才确认（补页不确认游标，关窗撤下私有正文、待办、团队与查找）。听写、旁问与卡片仅填草稿由人发送；发送、追加、排队、`@` 派活、改配置与审批均带持久 `requestId`（单在途，超时保留原号重试，放弃前先向 Host 复核是否已送达；账号模型与额度按 Harness ID 隔离）。提交 `Package.resolved`，由 Vitest 校验共享向量与互操作。
- **[回复与思考的强调](../../docs/design/agents-and-board.md#原生待办与审阅)。** 流式和定稿按同一规则识别中文括号旁的星号。只有普通文本片段能逐字对应原文时才补样式。文件、审批计划和已送达消息沿用文档解析，不共用回复缓存。

## 按需参考

- [原生客户端的流](../../docs/streaming/clients-and-native.md#原生客户端的流) · [原生待办与审阅](../../docs/design/agents-and-board.md#原生待办与审阅) · [iOS 通知](../../docs/IOS-NOTIFICATIONS.md)
