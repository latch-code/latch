# @latch-code/relay-edge

| 路径 | 职责 |
| --- | --- |
| `src/worker.ts`、`src/work.ts`、`src/work-handler.ts`、`src/platform.ts` | 部署入口（唯一读取运行时全局变量处）、无状态 scrypt 服务绑定 Worker 与手写平台接口 |
| `src/node.ts`、`src/edge.ts`、`src/storage.ts`、`src/buffers.ts` | Hibernation Durable Object 节点、核心状态机桥接、SQLite 持久化与收发队列上限 |
| `src/prefix.ts`、`src/crypto.ts`、`src/scrypt.ts`、`src/push.ts` | IP 前缀折叠（`/24`、`/48`）、Ed25519 节点身份签名、挑战核验与无状态零知识 APNs 桥 |
| `scripts/` | Wrangler 净化调用器、部署配置与 `pnpm relay-edge:accept` 真实平台验收脚本 |

## 不可由静态检查替代的不变量

- **密钥即身份与零日志隐私**：节点身份仅由中继自身的 Ed25519 密钥证明（不依赖 TLS 证书或主机名，单节点可绑定多个入口地址）；全项目不调用 `console` 输出日志，`wrangler.jsonc` 保持关闭 `observability` 且不写账户与秘密；入口 Worker 将 `CF-Connecting-IP` 折为 `/24` 或 `/48` 前缀后才传入节点对象，拒绝与错误响应不带原因、秘密或标识。
- **休眠状态机与无状态计算分离**：路由、续期令牌与最多 16,384 条内存 DENY 标签存于 Durable Object SQLite，启用 WebSocket Hibernation（`latch-ping` / `latch-pong` 自动应答与按需 `alarm()`）；注册 scrypt 挑战只经服务绑定交无状态 `latch-relay-work` 计算，可选 `POST /v1/push` 同样在入口 Worker 无状态完成 ES256 转发。
- **应用层队列上限与真实平台验收**：接收与填充队列按连接状态严格封顶（未认证填充连接满额时驱逐最大前缀中最旧连接而非拒新），发送速率预算对已认证接合连接使用独立大档并在超积压阈值时主动断开；平台侧组装前缓冲与慢读积压无法由 Node 夹具模拟，部署后必须运行 `pnpm relay-edge:accept` 在真实环境逐项验收。
- **本机秘密与目录隔离**：Wrangler 写秘密一律经净化环境走 `stdin` 并丢弃标准输出/错误；测试必须传入临时 `HOME`，严禁读取或列出真实的 `~/.latch/relays`。

## 按需参考

- 边缘中继协议、Workers 内存边界与真实平台验收：[RELAY.md](../../docs/RELAY.md)
- 桌面端中继设置终端入口：[各功能的安全规则](../../docs/architecture/security-rules.md#终端)
