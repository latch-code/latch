# @latch-code/relay-edge

edge 中继：运营者自己 Cloudflare 账户上的 Workers 加 Durable Objects，复用 `@latch-code/relay-core` 的状态机，注册令牌登记，开放登记只由运营者显式选择。每个地区节点是一个独立 Worker，每个分片一个支持 WebSocket Hibernation API 自动休眠的节点对象。

- 运行环境 `workerd`：只用 ES 标准库与 `src/platform.ts` 手写的平台接口；只有 `worker.ts`、`work.ts` 两个部署入口读运行时全局变量。不加 Cloudflare 依赖或类型包，不导入 `node:` 模块。
- 身份是中继自己的 Ed25519 密钥（`link-wire` 的 `relay-identity.ts`），不是 TLS 证书或主机名；一个节点可以有多个地址。
- 路由、续期令牌与 DENY 标签存在 SQLite（`storage.ts`）；节点对象启用 Hibernation API（`acceptWebSocket`、`serializeAttachment`、`setWebSocketAutoResponse('latch-ping', 'latch-pong')`、响应头 `X-Latch-Keepalive: text-ping` 及按需 `alarm()`）。DENY 标签每对象内存最多 16,384 个，超预算或读不到时拒绝；无计费配额与公平分摊。
- Worker 入口提供可选无状态 `POST /v1/push` 零知识 APNs 桥（`src/push.ts`）：配置 `PUSH_BRIDGE_TOKEN` 与 `APNS_*` secrets 后校验 Bearer 并以 ES256 转发封闭负载，不经 Durable Object 且无状态。
- 不输出日志（无 `console`）、不存完整 IP：Worker 把 `CF-Connecting-IP` 折成 /24 或 /48 前缀后只把前缀交给节点对象。错误与拒绝不带原因、秘密或标识。
- 签名私钥、管理令牌、可选注册令牌只作为 Workers secret；`wrangler.jsonc` 不写账户、秘密，`observability` 关闭。
- 注册计算挑战的 scrypt 只在无状态的 `latch-relay-work` Worker 里算（服务绑定），节点对象只做有界并发与超时。
- 界限只依赖节点持有和交给 `send()` 的字节（`buffers.ts`）：接收与填充队列字节上限（未接合默认 512 KiB，已认证并已接合的连接放宽至 1 MiB 以容纳 512 KiB 大块突发）；未认证带填充的连接全对象限数、每个限字节，满了关闭最大前缀里最旧的而不是拒绝新来者；连接槽每前缀限数、按时钟保留。每连接发送预算是速率不是内存上限：已认证并已接合的连接用单独的大预算（默认突发 8 MiB、每秒 16 MiB、积压 6 MiB 关闭，全对象积压 32 MiB），其余连接的预算、认证前额度与填充界限不变；持有通行证的不读手机能让平台缓冲按大预算增长，除非平台报告并回落 `bufferedAmount`（它只能提前关闭，不能释放预算）。数值都经部署变量 `LIMITS` 配置。这些不是费用配额或公平算法。
- 组装前的平台内存（任何知道地址的人可反复触发重置）、关闭后的平台队列与慢读积压只能在真实部署上检查：`scripts/accept-core.ts`（`pnpm relay-edge:accept`）先凭管理令牌确认是运营者自己的中继再逐项验收，docs/RELAY.md「Workers 的界限与验收」写明最坏情况。Node 夹具不能替代平台验收。
- 部署与验收命令默认读写 `~/.latch/relays`（本人的中继文件与令牌，两级 0700，助手在 `@latch-code/link-client/relay-files`）：测试只传临时 HOME，不读、不列出真实的 `~/.latch*`。
- 部署模块经同一 Wrangler 调用器写秘密：只走 stdin，固定净化环境、关闭日志与遥测并弃置诊断，不固定 Wrangler 版本号。写秘密时始终丢弃 stdout/stderr；非秘密部署失败时只输出经脱敏截断的原因或常见排查提示。
- 桌面端可通过 `POST /link/api/native/relay-setup-terminal` 在 `RELAY_SETUP_SESSION` 内直接运行登录（`$HOME`）与部署验收（Latch 源码根目录）。发现中继文件不代表验收通过，连接前须等验收通过并核对密钥短哈希。

测试在 test/：Node 里用假平台（真实 WebCrypto 与 node:sqlite）驱动真实 core，并经真实 TLS 驱动 link-client 客户端。
