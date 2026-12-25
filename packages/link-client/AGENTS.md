# @latch-code/link-client

| 路径 | 职责 |
| --- | --- |
| `src/native.ts`、`src/native-helper.ts`、`src/native-helper-build.ts`、`native/` | 原生链路组合、本地 Go TLS 子进程桥接与跨架构编译子入口 |
| `src/tunnel.ts`、`src/websocket.ts`、`src/http2.ts`、`src/padding.ts`、`src/relay-outer-padding.ts` | 外层中继隧道、HTTP/2 复用与 `latch-pad/1` 定频及大块流量填充 |
| `src/paths.ts`、`src/reconnect.ts`、`src/address-book.ts`、`src/revocation.ts`、`src/certificate.ts` | `PathManager` 选路重连、连接簿验签防回滚、Root 撤销证明核验与证书校验 |
| `src/relay-control.ts`、`src/relay-directory.ts`、`src/registration-work.ts`、`src/relay-files.ts`、`src/private-directory.ts` | 中继控制面、后台线程 scrypt、`0700` `~/.latch/relays` 管理与私有目录助手 |
| `src/byte-transport.ts`、`src/message-transport.ts`、`src/transport-descriptor.ts` | 可插拔传输驱动（字节桥与消息桥）及描述摘要绑定 |

## 不可由静态检查替代的不变量

- **TLS 1.3 与双向证明次序**：客户端先验 Host 敲门绑定证明再发设备证书，验过 Host 根证明前绝不交付业务数据；内层服务端只用本地 Go TLS 组件（私有 FD 通信，缺失即拒绝，禁退回发会话票据的 Node TLS）。外层禁会话恢复与 0-RTT：自建中继固定 SPKI，edge 中继先验节点密钥对本连接随机数的签名才发业务帧。
- **出站租约、防重放与后台计算**：出站连接绑定 Host 来源与锁定 IP 租约，撤销即断连；有效敲门防重放表按身份与全局双限封顶（被拒槽位不入表）；注册 scrypt 只在有界后台线程执行，超时取消须等线程真实退出后才归还容量。
- **身份保留、防回滚与游标推进**：唯一 `PathManager` 管理重连并关闭迟到连接；仅在用已固定的 Host 根公钥验过本设备撤销证明后才清除设备身份（断连或仅收中继回执保留身份）。连接簿先验根签名再拒代次退回或同代异容；恢复游标按列表与选中会话分离，只在消费者应用后推进。
- **流量填充与私有目录**：中继 HTTP/2 全走 `latch-pad/1` 网格（仅显式大块连接 3.5 秒后切背压大单元并在静默后补齐至 `1.25×` 档位），每单元前重查正文窗口，失权即弃队关流。`src/relay-files.ts` 非递归校验 `0700` 本用户非链接目录（测试必传临时 `HOME`）；运行时只加载同架构预编译 Go 组件。

## 按需参考

- [RELAY.md](../../docs/RELAY.md) · [TRANSPORT-PLUGINS.md](../../docs/TRANSPORT-PLUGINS.md) · [STREAMING.md](../../docs/STREAMING.md)
