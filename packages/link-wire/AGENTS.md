# @latch-code/link-wire

原生链路与中继的纯线格式、严格校验、密码学注入接口与有界恢复状态。环境 isomorphic；只用 ES 标准库，不使用 Node、DOM、WebCrypto 全局或 I/O。密码学由调用方注入。中继地址语法只在 `@latch-code/protocol/relay-endpoint`，连接簿、Host、设置页与 CLI 共用；放宽它要同时改 iOS `AddressBookCodec.relayURL`。

- 所有变长输入先限长；整数大端，保留位为零；未知标签与尾部字节拒绝。
- 更改编码、域分离或密钥派生时同步 `packages/testkit/vectors/link-v1.json`。
- 配对二维码（`pairing.ts`）只含根公钥、秘密、到期时间与至多两个局域网入口；通用链接前缀是一个常量，官方域名确定前为空，空时不生成也不接受。
- 地址与路由均不是身份或凭据；v2外层画像独立绑定，旧v1/v2簿字节不改，新画像才用簿v3，edge 条目或地区才用簿v4。
- edge 的挑战签名与 v2 准入证明文本在 relay-identity.ts、pass.ts，只在 v2 线格式上；self 的 v1 证明不变。
- 目录离线根约束节点、固定值与在线密钥；在线地址签名不能新增观察方，两级代次/期限/同代摘要都核对，本机同意由Host另外处理。
- 发现名、稳定缓存提示、网关核对与 DENY 批次摘要的编码必须固定边界。中继回执确认中继已处理 DENY，设备回执确认设备已收到撤销通知。

测试在 test/，用 Vitest。
