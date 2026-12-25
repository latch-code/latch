# @latch-code/link-wire

| 路径 | 职责 |
| --- | --- |
| `src/bytes.ts`、`src/crypto.ts`、`src/messages.ts`、`src/websocket.ts` | 大端二进制编解码、密码学注入接口、帧消息与 WebSocket 线格式 |
| `src/pairing.ts`、`src/registration.ts`、`src/pass.ts`、`src/revocation.ts`、`src/deny.ts` | 配对二维码、中继登记挑战、准入通行证、设备撤销证明与 DENY 批次摘要 |
| `src/address-book.ts`、`src/relay-profile.ts`、`src/relay-identity.ts`、`src/relay-directory.ts`、`src/directory-source.ts` | v1–v4 签名连接簿、外层画像绑定、edge 节点密钥身份与离线根约束目录 |
| `src/padding.ts`、`src/discovery.ts`、`src/resume.ts`、`src/relay-availability.ts` | `latch-pad/1` 流量填充单元、局域网发现名编码与有界连接恢复状态 |

## 不可由静态检查替代的不变量

- **严格无歧义二进制解析**：所有变长输入先检查长度上限再分配缓冲；整数统一采用大端序，保留位必须为零，遇到任何未知标签或尾部多余字节一律拒绝；密码学原语全部由调用方注入。
- **跨平台测试向量锁定**：凡修改二进制编码、域分离标签、挑战/准入签名文本或密钥派生，必须同步更新 `packages/testkit/vectors/link-v1.json` 及 iOS / Android 原生编解码实现。中继地址语法唯一定义在 `@latch-code/protocol/relay-endpoint`，放宽时必须同步更新 iOS `AddressBookCodec.relayURL`。
- **版本演进与身份边界**：网络地址与路由标识均不是身份或凭据；自建中继保持 v1 证明与旧 v1/v2 连接簿字节不变，仅新外层画像使用连接簿 v3，包含 edge 条目或地区信息才用连接簿 v4（edge 挑战签名与 v2 准入证明仅运行在 v2 线格式上）。配对二维码（`src/pairing.ts`）只含根公钥、一次性秘密、到期时间与至多两个局域网入口；官方域名常量确定前保持为空，为空时既不生成也不接受通用链接。
- **目录离线根约束与双回执分离**：在线地址签名不能引入离线根未授权的新观察方，必须同时核对两级代次、有效期与同代摘要；中继已处理 DENY 的回执与设备已收到撤销通知的回执语义严格分离。

## 按需参考

- 原生链路握手、连接簿版本与中继身份协议：[RELAY.md](../../docs/RELAY.md)
- 恢复游标与多端流同步协议：[STREAMING.md](../../docs/STREAMING.md)
