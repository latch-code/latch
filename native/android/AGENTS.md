# Latch Android（`native/android`）

Android 原生客户端（`:core` 传输与协议、`:app` 界面与加密存储、`:testkit` 向量与互操作夹具）。

## 不可由静态检查替代的不变量

- **身份与 Keystore 硬件密钥。** 地址、mDNS（`NsdManager`）与中继不授身份。跨网配对按固定 Root、挑战与双公钥算六位码核对电脑系统窗口；先验服务端敲门 HMAC 再发设备证书，仅用 TLS 1.3、固定 SNI/ALPN、禁会话恢复，验妥固定 Root 签名后才发数据；电脑撤销须验绑定双端的 Root 签名，本机移除同步销毁资料、密钥与缓存。`product` 变体使用不可导出的 Android Keystore 双硬件密钥（优先 StrongBox），连接免认证，正文窗口按 `BiometricPrompt` 设置签名（默认关）。
- **秘密、`FLAG_SECURE` 与前后台门禁。** 密钥、邀请码、通行证与回执不进日志、URL、通知、`Intent` 参数或明文磁盘；窗口与恢复凭据仅驻内存，资料与待发箱经 Keystore 主密钥与 AES-256-GCM（`EncryptedVault`）加密。主窗口开启 `FLAG_SECURE` 防快照泄密；退后台、锁屏、重开、撤权或到期即撤下私有正文、预览与排队列表，后台最多暂留连接与窗口令牌 30 秒，回前台经 `verification/resume` 复核。
- **拨号、双游标与单叶重绘。** `NativePathDialer` 按代次竞速直连 `h2`（2 秒 PING）与固定画像中继（`outer-pad-v2` 与 `latch-pad/1`，10 秒 PING），中继空闲时验妥撤销与恢复窗口后无感切回直连；文件流逐块核验窗口与 ETag 且 ≤1 MiB。列表与正文分设游标并在应用后才确认落盘；`delta-v2` 流影子与 `NativeTaskPublicationGate` 保证单调版本与同版流优先，流式增量仅更新尾部 `liveStreamState` 与 `StreamingMarkdownSession` 闭合前缀缓存，不重绘历史轮次。
- **幂等写入与变体边界。** 写超时保留原 `requestId` 记入加密待发箱（放弃前先向 Host 复核是否送达；`cancel` 与无附言 `reject` 免窗口送达；缓存态禁用审批与提问；互动卡片仅发已确认文字且不消费草稿附件）。附件只显元数据（拉取尚未实现，实现时须点击才取且只驻内存）；排队默认收起，展开支持转引导/发送、调序、编辑与移除；审批、提问与派发确认锁安全表面并转义控制字符，应用页标明原生框尚未实现。软件密钥与 `StreamBench`/`ScrollBench` 严限 `screens` 变体（`src/screens/`），禁入 `product` 或 `:core`，由 Vitest 经 `:testkit` 核对共享向量与互操作。

## 按需参考

- [原生客户端的流](../../docs/streaming/clients-and-native.md#原生客户端的流) · [中继](../../docs/RELAY.md) · [界面设计](../../docs/DESIGN.md)
