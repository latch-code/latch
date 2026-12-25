# @latch-code/relay

| 路径 | 职责 |
| --- | --- |
| `src/server.ts`、`src/core.ts`、`src/proxy.ts` | WebSocket 接入、复用 `@latch-code/relay-core` 状态机、字节流拼接与 PROXYv2 解析 |
| `src/gateway.ts`、`src/acme.ts`、`src/self-tls.ts` | 公网 Go TLS 网关管理、ACME 自动续期与 `--ip` 自签证书 |
| `src/quota.ts`、`src/fairness.ts`、`src/memory.ts`、`src/registration-work.ts` | 磁盘聚合日流量计量、分层前缀公平、cgroup 内存保护与有界 scrypt 挑战 |
| `src/admin.ts`、`src/supervisor.ts`、`src/cli.ts`、`src/directory-commands.ts`、`src/push-bridge.ts` | 本机管理面、内核锁监督器、CLI、离线目录签名与零知识 APNs 推送桥 |

## 不可由静态检查替代的不变量

- **零身份盲转发与零秘密日志**：自建 Linux 中继不持有用户或 Host 身份，只拼接已获准的一对加密字节流、不解析内层协议；URL、日志与错误信息严禁包含秘密、路由 ID、通行证或完整客户端 IP。
- **默认封闭与管理面隔离**：默认要求注册令牌登记，仅显式配置 `open` 才开放；公开健康检查只返回 `ok` / `503`，只读状态仅绑本机回环，写管理操作仅经 `0700`/`0600` Unix 套接字；目录签名私钥只在独立离线发布命令读取，在线服务只加载公开目录。
- **公网 TLS 边界与资源硬上限**：公网直连只经禁用会话票据的 Go 标准库 TLS 网关（私有 Unix 套接字 + 固定 PROXYv2 头接 Node，`--behind-proxy` 仅绑回环），生产节点须 cgroup 套接字内存计量就绪后才收新连接；scrypt 异步计算槽在作业真实结算前绝不因超时提前复用，计算证明不能突破日预算与前缀硬份额。
- **进程锁与运行安全**：CLI 必须显式指定数据目录，Node 进程带 `--disable-sigusr1`，监督器持有内核锁并向 worker 继承锁描述符；测试在 `test/` 下只用临时目录、端口 `0` 与测试证书，绝不操作真实云服务。

## 按需参考

- 盲中继协议、TLS 部署模式、配额公平与推送桥：[RELAY.md](../../docs/RELAY.md)
- Cloudflare Workers 边缘中继对应实现：[apps/relay-edge/AGENTS.md](../relay-edge/AGENTS.md)
