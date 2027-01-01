---
description: 手机在其他网络连回 Mac：先直连，否则经自己的中继（Linux 服务器或自己的 Cloudflare 账户），部署、验收、在 Mac 上核对与测试、两种类型的身份与谁能看到什么、按状态排查。
sources:
  - apps/relay/gateway/main.go
  - apps/relay/src/acme.ts
  - apps/relay/src/self-tls.ts
  - apps/relay/src/cli.ts
  - apps/relay/src/config.ts
  - apps/relay/deploy/compose.yaml
  - apps/relay/deploy/compose.standalone.yaml
  - apps/relay/deploy/install.sh
  - apps/relay/deploy/upgrade.sh
  - apps/relay/scripts/bundle-linux.ts
  - apps/relay/scripts/accept-linux.ts
  - apps/relay/scripts/setup-linux-core.ts
  - apps/relay/scripts/setup-linux.ts
  - apps/relay-edge/src/node.ts
  - apps/relay-edge/src/buffers.ts
  - apps/relay-edge/src/edge.ts
  - apps/relay-edge/deploy/wrangler.jsonc
  - apps/relay-edge/deploy/README.md
  - apps/relay-edge/scripts/setup-core.ts
  - apps/relay-edge/scripts/wrangler.ts
  - apps/relay-edge/scripts/accept-core.ts
  - apps/relay-edge/scripts/accept.ts
  - packages/link-client/src/relay-files.ts
  - apps/web/src/settings/RelaySettings.tsx
  - apps/web/src/settings/relayCommands.ts
  - packages/protocol/src/relay-endpoint.ts
  - packages/link-wire/src/relay-identity.ts
  - packages/link-wire/src/relay-availability.ts
  - packages/link-wire/src/pass.ts
  - apps/host/src/routes/native.ts
  - apps/host/src/native-settings.ts
  - apps/host/src/native-network.ts
  - apps/host/src/native-network-backend.ts
  - native/macos/LatchNetwork.swift
  - apps/host/src/relay/controller.ts
  - apps/host/src/relay/profiles.ts
  - apps/host/src/relay/official.ts
  - apps/host/scripts/latch-relay.ts
---
# 中继

## 什么时候需要中继

- **首次配对。** 手机通过可互访的局域网或 USB 个人热点连上 Mac。首次扫码来自另一个可达私网子网时，手机和 Mac 系统确认窗口各自显示六位核对码，逐位核对一致后才在 Mac 上批准（不一致或未显示数字时取消）。中继不承办首次配对。
- **配对以后。** 手机尝试当前网络发现的直连入口；配置了中继时两条路径同时尝试（手机从 Mac 签名的连接簿取中继地址，Mac 事先在中继登记路由），先验证成功的路径承载连接，均不可用时手机离线。
- **端到端保密。** 手机与 Mac 之间在内层建立端到端 TLS，Host 身份证明、设备授权与会话正文对中继完全不可见。Latch 没有官方中继，需要时使用你自己的 Linux 服务器或 Cloudflare Workers（当前没有官方中继开关与「优先使用」设置）。「设置 › 连接转发」首行显示这台 Mac 是否开启直连监听（手机是否连通以手机端结果为准），下方列出已接入中继与本机发现的待连接配置，支持测试、启停或从本机移除。
- **谁能看到什么。** 中继运营者（你自己）与基础设施平台（云厂商或 Cloudflare）能看到：两端 IP、时间、填充后的大小与方向、路由标识、哪条路由被接通、通行证字段、路由令牌与准入证明。手机与 Mac 在活跃期及敏感控制 15 秒保护期内按 `40 ms` 一格发送；空闲时默认采用**智能低功耗（`adaptive`）**逐级回落（`250 ms` → 10 秒后 `2 秒` → 30 秒后 `10 秒`），并在握手升级时协商跳过建连前 3 秒外层 `PAD` 掩护（`X-Latch-Cover: adaptive`），手机退入后台 30 秒暂留期时进入零空包 `standby` 待机（有真实事件瞬间唤醒），离开超过 30 秒后断开中继隧道并交由低功耗推送接管；也可在 Mac「设置 › 连接转发」或 iOS「设置 › 连接与省电」切回**恒定流量掩护（`strict`）**保持建连外层 3 秒掩护与始终 `250 ms` 固定节拍。显式传输（打开文件、经中继下载或上传 `≥ 128 KiB` 附件）走独立连接，总量补齐至大小档，外部可见大致大小、结束时刻与链路速率。Latch 中继代码不写日志、不存完整 IP；Cloudflare 自身的边缘日志不在 Latch 控制之内，部署时已关闭 Workers 日志与观测。

### 同一网络怎样判断

首次配对期间或 Mac 认出已证明过的网络时，会在选中接口上通过 Bonjour 发布匿名名称。换到陌生 Wi‑Fi 后若未自动发现，可在 Mac 打开「显示二维码」暂时开启发现（访客隔离网络仍须换到可互访网络）。

同名 Wi‑Fi 也可能分配不同子网：已配对手机收到跨子网 Bonjour 发现时，还要在 Mac 签名的有效连接簿中核对地址与端口；办公网允许互访但不转发 Bonjour 时，在手机电脑设置里点「用 Mac 的局域网地址重连」，或扫描 Mac 当前二维码更新地址（手机核对已保存的 Host 公钥并沿用原设备身份）。直连成功后可在本次前台网络短时复用，最长 10 分钟且不超过地址证据期限，换网、锁屏或退入后台即清除。

初次拨号时，直连候选通常先试 `250 ms`（当前网关上次走直连时先试 `600 ms`）。连接失效后手机立即并试可用直连与中继并保留当前页面与草稿；中继接手后若发现可用直连，会在连接空闲时尝试后台切回（见[手机重连](streaming/clients-and-native.md#手机重连)）。

- **网络组件。** `latch-network`（`native/macos/LatchNetwork.swift`）向 Host 上报最多 16 行地址：先排物理网口（`en*` 的 Wi‑Fi、有线）私网 IPv4，再排其唯一本地与链路本地 IPv6，隧道排最后，保证排在系统列表末尾的 USB 网卡不被挤掉。每个接口的网关取自身服务的 `Router`（`State:/Network/Service/<id>/IPv4|6`），同一接口两个服务给出不同网关时不给网关。
- **配对的邻近证明。** 手机上报所在网络的网关哈希；Host 只用手机连入的 `localAddress` 所在接口网关比对，并核查邻居表中手机与网关的硬件地址，同子网缺少证据即拒绝。另一私网子网的手机经物理接口直连时，两端根据本次登记编号、Host 随机挑战、Host 身份与手机双公钥各自计算六位数核对（跨网配对不会将该网段记为已证明的邻近网络）。
- **自动选址。** 直连入口只绑一个地址，按**数据线热点、Wi‑Fi、有线**的顺序选择（有线口常在手机不可达的另一网段；启动时只有有线、之后 Wi‑Fi 就绪时入口会自动迁往 Wi‑Fi）。固定地址使用 `--native-host`。
- **iPhone 的个人热点经数据线。** iPhone 用 USB 数据线共享网络时，组件按 USB 厂商（Apple）与产品名（iPhone、iPad）认出并标为 `tether`（连接簿中仍为 `ethernet`），选址排在 Wi‑Fi 与有线之前，二维码下方提示插线并开启个人热点（此时同一 Wi‑Fi 的其他手机需经中继连接）。由于 USB 接口是到该 iPhone 的点对点链路，只有它能作为网关，入站源地址等于网关地址即成立邻近证明，配对与日常 `/native/proximity` 均免查邻居表（热点下的其他设备仍按各自地址查邻居表）。证明一次后按子网记入 `knownTetherHash`（不含网关 MAC）以发布匿名 Bonjour，扫码与 Mac 确认要求不变。Wi‑Fi 不放宽，始终核查网关 MAC。**纯数据线不开热点**（需经未公开的 `usbmuxd` 拨号并另立邻近证据）尚未实现。
- **邻居表与启动方式。** macOS 27（实测 27.3，见 [Apple 论坛说明](https://developer.apple.com/forums/thread/822025?page=2)）上，只要运行中的上级进程链含 ad-hoc 签名程序（独立二进制 pnpm、fnm 或本地构建包），进程就读不到 IPv4 邻居表硬件地址。因此 Host 通过一个立即退出的 `/bin/sh` 在后台拉起网络组件交由 `launchd` 接管：请求经 `fd 4` 送达，`fd 3` 交回组件 PID；组件仍持有 `stdout` 时 Host 才按 PID 结束它，Host 退出或崩溃关闭管道后组件读到结尾自行退出。
- **本地网络权限状态。** 缺少本地网络权限导致 Bonjour 注册被拒（`kDNSServiceErr_PolicyDenied`）时，组件报 `denied` 并挂起一个到该接口网关的 TCP 连接，获权后立即报 `ready` 触发重发；另一信号是 Wi‑Fi 或有线口询问网关后仍读不到网关硬件地址。任一成立时 `native/info` 与配对轮询返回 `localNetwork`（`denied` 或 `unreadable`），界面对应显示提示并提供打开「系统设置 › 隐私与安全性 › 本地网络」按钮（桌面端唯一放行的 `x-apple.systempreferences:` 地址；打包应用另由 `local-network-guide.cjs` 在屏幕底部居中浮出免聚焦引导卡，每秒轮询看到 `allowed` 后显示「已允许」约 1.2 秒自动关闭，也在点 `×`、5 分钟到期或回到 Latch 窗口时关闭）。数据线热点读不到邻居表不触发提示。

## 中继协议的身份

| 维度 | 旧版固定证书（v1 配置文件） | 中继独立密钥（v2 配置文件：Linux 新部署与 Cloudflare Workers） |
| --- | --- | --- |
| 外层 TLS | 运营者自己的证书，在自己的机器终止 | WebPKI 证书（内置 ACME 自动签发、同机 Caddy/Nginx 反代或 Cloudflare 终止） |
| 节点身份 | 固定证书公钥（SPKI SHA-256） | 中继自己的 Ed25519 密钥：每条连接先发随机数，节点用私钥签名后才继续 |
| 准入证明 | v1，不绑定这条连接 | v2，绑定节点在这条连接上的随机数，只能用一次 |
| 地址数量 | 1 个 | 1–4 个，手机与 Mac 竞速，先通过签名检查的胜出 |

签名文本、证明文本与消息格式定义在 [relay-identity.ts](../packages/link-wire/src/relay-identity.ts) 与 [pass.ts](../packages/link-wire/src/pass.ts)，共享向量位于 `packages/testkit/vectors/link-v1.json`（`edgeRelay`、`addressBookV4`）。

- v2 节点可配置多个地址（如 `workers.dev` 与自定义域名），外层 TLS 证书自动续期换私钥不会使客户端配置失效；Linux 节点同时保留 `/v1/{h,d,c}` 旧版 v1（固定证书 SPKI）兼容支持。
- iOS 拨中继从外层建连到验完 Mac 根证明最多 24 秒（每个握手步骤上限 8 秒，上一步完成后才给下一步计时）；路径轮次取消或换网时停止拨号并等待上一轮 NIOTS 通道结束。同一节点的多个地址在 iPhone 上同一时刻仅一个发送准入证明，4 秒内未接合即关闭放弃并重拨期间被拒的其他地址，防止卡住的地址拖满整轮超时。
- 中继密钥签名不绑定外层 TLS 会话：能为该域名终止 TLS 的一方可实时转发并观察路由元数据（保证节点密钥参与且准入证明一次性有效；在 WebSocket 内再加一层对节点密钥的加密尚未实现）。

## 自己的中继

### 方式 A：Linux 服务器

需要一台可 SSH 登录的 Linux 服务器（`x86_64` 或 `arm64`，运行 `systemd`）。**不需要购买域名**，服务器也无需拉取 Latch 源码或安装 Node、pnpm、Go。在 Latch 源码目录运行一条命令（「设置 › 连接转发 › 添加转发服务 › 自己的服务器」填表后也会实时生成完整命令）：

0. **交互引导部署（不确定参数时）**：
   ```sh
   pnpm latch relay setup          # 或 pnpm latch relay setup linux
   ```
   按交互终端提示输入 SSH 目标、域名（留空走公网 IP）与端口，自动完成部署、公网验收与 `~/.latch/relays/<名称>.json` 写入。
1. **只有公网 IP、没有域名（最常用，优先使用 443 端口，被占用自动回退 8443）**：
   ```sh
   pnpm latch relay setup linux --server root@203.0.113.10
   ```
   自动识别公网 IP（SSH 别名或云 NAT 后可显式加 `--ip <公网IP>`），在服务器生成含该 IP SAN 的 P-256 证书，并在到期前 30 天**复用同一把私钥**自动重签热加载（`spkiHash` 永久不变），Mac 与 iPhone 凭 256 位公钥哈希强绑定直连，不依赖外部公共 CA。
2. **有域名且 443 端口空闲（自动申请并续期公共 CA 证书）**：
   ```sh
   pnpm latch relay setup linux --server root@203.0.113.10 --domain relay.example.com
   ```
   通过内置 ACME（`TLS-ALPN-01`，无需开放 80 端口）自动申请 Let's Encrypt 证书并在到期前 30 天复用原 TLS 私钥热加载，节点以持久 Ed25519 `relayKey` 证明身份（`--legacy-spki` 导出的旧版 v1 配置跨续期同样有效；若私钥丢失或不匹配会暂停续期，恢复原证书和私钥后自动重试）。
3. **有域名且复用同机已有的 Caddy 或 Nginx 反向代理（443 已占用）**：
   ```sh
   pnpm latch relay setup linux --server root@203.0.113.10 --domain relay.example.com --behind-proxy
   ```
   服务只绑定 `127.0.0.1:18443`（`--port` 可改），由现有反代在 `:443` 终止 TLS 并转发 `/v1/*` 与 `/healthz`，命令会打印反代配置片段（反代重载前可加 `--skip-accept` 先导出连接文件）。
4. **使用服务器上已有的证书文件**（复制到 `root` 控制的 `/etc/latch-relay/tls`，仅向 `latch-relay` 服务组授予 `0640` 只读权限）：
   ```sh
   pnpm latch relay setup linux --server root@203.0.113.10 --domain relay.example.com --port 8443 --cert /etc/ssl/relay/fullchain.pem --key /etc/ssl/relay/key.pem
   ```
5. **添加与日常运维**：打开 Mac「设置 › 连接转发」对刚生成的配置点「核对并连接」。若因安全组未放行导致公网验收失败，配置仍保存在 `~/.latch/relays/`，放行端口后可一键复测；升级、查状态与卸载同样一条命令完成：
   ```sh
   pnpm latch relay verify --name <名称>                                # 端到端公网复测（仅一份配置时可省 --name）
   pnpm latch relay setup linux --server root@203.0.113.10 --upgrade   # 平滑升级，按远端节点 ID 沿用本机原地址端口（多份加 --name/--out）
   pnpm latch relay status linux --server root@203.0.113.10            # 查看就绪状态、路由连接数、证书余量与月度流量
   pnpm latch relay uninstall linux --server root@203.0.113.10         # 停止并卸载系统服务（加 --purge-data 一并删除密钥目录）
   ```

**手动或容器方式部署。** 可用 `pnpm exec tsx apps/relay/scripts/bundle-linux.ts --arch amd64 --out /绝对路径/relay.tar.gz` 打包，或采用个人/小团队 [compose.standalone.yaml](../apps/relay/deploy/compose.standalone.yaml) 及严格生产编排 [Dockerfile](../apps/relay/deploy/Dockerfile)、[compose.yaml](../apps/relay/deploy/compose.yaml)、[install.sh](../apps/relay/deploy/install.sh)、[upgrade.sh](../apps/relay/deploy/upgrade.sh)：

```sh
pnpm relay init --data-dir /srv/latch-relay --domain relay.example.com   # 或加 --behind-proxy，或 --port 8443 --cert … --key …
pnpm relay check --data-dir /srv/latch-relay
pnpm relay start --data-dir /srv/latch-relay
pnpm relay status --data-dir /srv/latch-relay                            # 另有 health、drain、reload-tls、quota set-used <字节>
pnpm relay profile --data-dir /srv/latch-relay --url https://relay.example.com --output /srv/latch-relay/latch-connection.json
```

`init` 生成随机节点 ID、32 字节注册令牌与 32 字节 Ed25519 种子（不打印秘密，默认只允许持注册令牌的 Host 登记，`openRegistration` 仅供显式运营公共中继）；默认仅计量中继自身转发字节（`quotaSource: 'relay'`，同机其他服务不计入；传 `--iface <网卡>` 改计整块网卡字节，需用 `quota set-used` 校准已用值）。`profile` 以 `0600` 写出新配置文件（`--url` 须为规范 https origin，不含路径、查询串、片段或下划线；默认导出 v2 `relayKey`，加 `--legacy-spki` 导出 v1）并只打印 8 位密钥短哈希。字段与约束以 [config.ts](../apps/relay/src/config.ts) 与 [registration-work.ts](../apps/relay/src/registration-work.ts) 为准：

| 设置 | `init` 默认值 |
| --- | --- |
| `quota`、`fairness` | 中继自身每月 `500 GiB`（加 `--iface` 时网卡每月 `100 GiB`），每月 1 日 UTC 重置，收发双计，达 90% 停发新流量，突发 `burstBytes: 64 MiB`；每前缀每日至多用掉一半配额 |
| `maxConnections`、`maxRoutes`、`maxPerPrefix`、`maxStateBytes` | `256`、`64`、`64`、`1 MiB` |
| `gateway` | 握手并发 `64`、每秒 `20`、突发 `64`（每前缀下限 `16`，`setup linux --upgrade` 自动将旧默认 `32` 升至 `64`）、每前缀 `25%`（`--behind-proxy` 不使用） |
| `memory`、`registrationWork` | 缓冲 `16 MiB`、预算 `512 MiB`（`setup linux --upgrade` 自动将旧默认 `256 MiB` 升至 `512 MiB`）；1 个计算槽，难度 `0–16` 位 |

自建中继支持待命 `DATA` 连接预热（`X-Latch-Data-Standby: 1`）：路由池上限最多 2 条全零连接号（`ZERO_8`，一次性随机数防重放）的待命 `DATA` 连接，`adaptive` 模式下 Mac Host 在存在活跃手机中继会话期间自动为当前路由预热并补齐 1 条待命 `DATA` 连接，使附件/文件伴生连接与切换重连原地 0‑RTT 接合（手机中继会话归零、切回 `strict` 或路由下线时即释放，空闲时仅保持 1 条 `CONTROL` 连接）；同一设备持有人再次准入且挂起（≥2）或活跃（≥4）槽满时，若最旧连接已静默或挂起满 `1 秒`，中继以 `4201` 即时淘汰该旧僵尸连接接纳新连接。自建中继接合后，若一次 TCP 读取包含多条 WebSocket 消息，接收队列达到 8 条或字节水位时即在完整帧边界暂停解析（接合前的外层 `PAD` 粘包同样暂停排空而不误判超限）。未解析的字节留在入站流中，排空后按原顺序处理并逐帧计量。接合前非 `PAD` 消息仍执行原有队列上限。计量数据暂时不可用时停止放行并清零可用额度，保留排队帧对应的前缀，恢复后按新额度公平调度。

### 方式 B：自己的 Cloudflare 账户（edge）

适合自己与少数受邀者共用（默认凭注册令牌登记，未实现逐人限额；安装包不带 Workers 部署包，仅在源码目录或桌面端「设置 › 连接转发 › 添加转发服务 › Cloudflare Workers」经 `POST /link/api/native/relay-setup-terminal` 内置终端执行）。直接使用本机 `wrangler`（未装先运行 `npm install -g wrangler`），秘密一律经 `scripts/wrangler.ts` 加固调用器从标准输入写入（净化环境、关闭日志与遥测、丢弃秘密命令输出）：

1. **登录**：首次点「登录 Cloudflare」或终端运行 `wrangler login`（Latch 不代登录，也不读不存 Cloudflare 令牌）。节点使用 Durable Objects WebSocket Hibernation API（`acceptWebSocket` + `setWebSocketAutoResponse('latch-ping', 'latch-pong')` + SQLite 路由持久化 + 按需 `alarm()` + `X-Latch-Keepalive: text-ping` 无唤醒保活），空闲自动休眠、GB-s 消耗趋近于 0，Free 计划（每日 13,000 GB-s 与 100,000 次请求）即可长期稳定托管个人节点，高频使用建议选 Workers Paid（[定价](https://developers.cloudflare.com/durable-objects/platform/pricing/)；注意 Free 计划下陌生人每秒约 1.2 次被拒升级请求仍可耗尽当日请求额度）。
2. **部署并验收**：点「开始部署并验收」或运行 `pnpm latch relay setup cloudflare --name home [--location <位置>]`（名称限 40 字符小写字母/数字/连字符，Worker 名为 `latch-relay-home`；位置提示可选 `apac`、`apac-ne`、`apac-se`、`wnam`、`enam`、`sam`、`weur`、`eeur`、`oc`、`afr`、`me`；也可分步运行 `pnpm relay-edge:setup` 与 `pnpm relay-edge:accept`，兼容旧 `--region ne|se`）。命令部署挑战校验与节点两个 Worker、经 stdin 注入密钥、检查 `/healthz`、以 `0600` 新建 `~/.latch/relays/home.json` 与 `home.json.admin-header`（文件已存在即停下不覆盖，`--out <绝对路径>` 可另指位置），随后运行线上验收（有失败项退出码为 `1`，不要添加）。
3. **添加**：等待验收通过后（验收进行中向导会阻止提前连接），在向导步骤 3 或「设置 › 连接转发」点「核对并连接」，对照配置文件、系统确认窗与部署时的 8 位密钥短哈希（本机发现文件由 Host 直接读取注册令牌，其他位置从「已有配置文件」选择）。

**中继文件位置（默认 `~/.latch/relays/`，`0700`）**：自动发现同时识别旧路径 `~/latch-relay-<名称>.json`（跳过符号链接与管理头，同节点去重优先标准目录）：

| 文件 | 内容 | 添加之后 |
| --- | --- | --- |
| `<名称>.json` | 地址、节点身份与注册令牌 | 可删除（Host 已保存所需部分）；给另一台 Mac 用或重跑验收时保留 |
| `<名称>.json.admin-header` | Workers 管理令牌（`Authorization` 头） | 保留供查看状态与排空；重跑验收还需 `<名称>.json` |
| `<名称>/deploy/` | 生成的 wrangler 配置与 Worker 副本（不含秘密） | 保留供 `wrangler deploy -c`、写入推送密钥或 `wrangler delete` |

旧版 `~/.latch-relay/latch-relay-<地区>` 仍被自动兼容并打印搬移提示，手动归整示例：

```sh
(umask 077 && mkdir -p ~/.latch/relays/ne) && mv -n ~/latch-relay-ne.json ~/.latch/relays/ne.json && mv -n ~/latch-relay-ne.json.admin-header ~/.latch/relays/ne.json.admin-header
mv -n ~/.latch-relay/latch-relay-ne ~/.latch/relays/ne/deploy && rmdir ~/.latch-relay
```

再次运行同名部署命令会轮换中继密钥、注册令牌与节点标识使旧文件失效（先在 Mac 移除旧中继并删旧文件或用 `--out`），可用于收回某人的使用权；手机需经直连或仍可用路径拉取新连接簿。删除节点：先在 Mac 移除，再 `wrangler delete --name latch-relay-<名称>`。自定义域名作为同节点附加地址尚未接入部署命令。

### 几个人共用一个 Workers 中继

需使用支持 Workers 中继的原生 iOS App（当前仓库提供源码，尚无公开安装入口）：

1. 运营者将已验收节点的 `<名称>.json` 经私密渠道发给受邀者，另行核对节点地址与密钥短哈希（`.admin-header` 留在运营者手中，受邀者无需 Cloudflare 账号或管理令牌）。
2. 每位受邀者在各自 Mac「设置 › 连接转发」（或「添加转发服务 › 已有配置文件」）核对地址与短哈希并在系统窗口确认；每台 Host 独立生成路由密钥，注册令牌只授予登记路由资格。
3. 每人的手机先在可用路径连一次自己的 Mac 取得含中继的签名连接簿，再切蜂窝网络读取自己 Mac 上的会话验证异网接入（Mac 上「测试」只证明 Mac 到中继单段；可在 Mac 用 `pnpm latch traffic --json --data-dir <测试目录>` 查看未关闭事件流的 `listener` 为 `native-direct` 或 `native-relay`）。

同节点持有人共用注册令牌，暂无逐人撤销或逐人额度（收回一人需轮换部署并给其余 Mac 更新配置，或按组部署不同名称节点）。Cloudflare 支持配置账户级 Workers 与 Durable Objects [支出限额与账单提醒](https://developers.cloudflare.com/billing/manage/spend-management/)。

### 在 Mac 上添加

选定配置文件后核对卡显示方式、规范化 HTTPS 来源地址（如 `https://relay.example.com/` 或 `https://relay.example.com:8443/`，小写域名、IPv6 方括号并保留末尾 `/`，由 [relay-endpoint.ts](../packages/protocol/src/relay-endpoint.ts) 校验）与 8 位密钥短哈希（v1 为证书公钥 SPKI SHA-256 前 8 位，v2 为 Ed25519 公钥 SHA-256 前 8 位；注册令牌只写「已包含」）。点「确认并连接」并在 Mac 系统确认窗再次对照首地址、地址总数与短哈希后，依次推进「连上 → 密钥相符 → 注册 → 签发连接信息」，签好连接簿后显示「这台 Mac 已签发」。任一步失败或结果未知时均保留原 `requestId` 与原 profile 供幂等重试，展示用短哈希不进入请求体。

- **权限、归档与优先级**：仅本机 `admin` 设备能添加、停用、移除与排序（其他 `admin` 设备只读状态）。手选或旧路径文件在核验登记通过后默认归档一份 `0600` 配置到标准目录（归档与登记分两步写入，若仅归档失败会如实报告已连接及归档失败）。每个节点只能添加一次，最多 4 个自有中继；本机管理员可直接拖动（或经菜单上下移动）调整优先顺序并重签连接簿，已建立的控制连接不断开。「从这台 Mac 移除」仅断开本 Host 并隐藏首页发现项（仍可从「已有配置文件」重新添加），不影响云端与其他 Mac。
- **命令行管理**：Host 停止时可用 `latch relay add [--data-dir <目录>] [--name <名称> | --file <文件>] [--expect-key <短哈希>]`（先记审计存为「待核对」，Host 启动验证密钥并登记成功后才进入连接簿）、`relay list` 与 `relay remove <节点标识>`；Host 运行时可用 `relay test <节点标识>`；公网端到端复测随时运行 `pnpm latch relay verify [--name <名称> | --file <中继文件>]`。
- **Host 执行流程与秒级恢复**：① 先写审计并在出站规则下锁定解析 IP（局域网或内网中继需先在出站白名单放行 `host:port`，撤销许可只关闭失权连接）；② 校验 v1 证书/SPKI 或 v2 WebPKI + Ed25519 挑战签名（多地址竞速）；③ 登记真实持久路由；④ 配置与回执均落盘后才签入连接簿。Host 正常关闭前发送 `depart` 释放路由，并将续期令牌以 `0600` 持久化到 `native/relay-resume.json`，干净重启或短暂崩溃恢复后凭续期令牌秒级接管原路由；无续期令牌遇首次冲突时等待约 20 秒用原路由重试，仍冲突才轮换路由密钥。Linux 中继同时启用 `30s / 90s` WebSocket 保活探针回收僵尸连接。
- **测试路由与异常写保护**：「测试」先记 `native.relay.test` 审计，使用当日专用测试路由并在成功后立即释放，不影响正式路由（同一时刻只跑一项测试；若遇 `503 native-relay-write-unknown` 目录同步未知，先确认上次保存；移除与停用在审计写入失败时仍完成收紧并报告错误，添加与启用在审计失败时直接中止）。
- **手机怎样得到新中继**：Mac 在中继增删、启停或调序后重新签名连接簿，并通过快照与事件流的 `relayEpoch` 通知在线手机后台立即拉取；若手机当前正走次优中继，还会在连接空闲时后台静默切到新的第 1 顺位中继（不断会话）。离线手机下次经同一网络或仍可用的旧中继连上时自动更新；若异网且旧连接簿无可用中继，需先回同一网络连一次。

### 锁屏推送桥

中继可替没有 Apple 密钥的 Mac 向 Apple 代发锁屏提醒（`POST /v1/push`，见 [iPhone 提醒](IOS-NOTIFICATIONS.md)）。Apple `.p8` 密钥只保存在中继上；请求仅含设备令牌、不透明路由与票据、封闭词表类别与细节及加密审批预览。推送桥默认验证由注册令牌对固定标签 `latch-relay-push-bridge-v1` 计算 HMAC-SHA256（小写十六进制）派生的 Bearer，持有该中继文件的 Host 会自动探测使用（列表变化立即重探，之后每 6 小时复查，「设置 › 通用 › 手机推送」显示「经你的中继」；本机有 `identity/apns.json` 时仍用本机密钥；注册令牌本身不出站；若另设 Linux `tokenFile` 或 Workers `PUSH_TOKEN` 则只认该令牌且不自动发现；令牌错误返 404，请求格式错误返 400）。注意按中继密钥添加的 v2 节点在推送 HTTPS 上走系统信任库，被域名级中间人冒充时至多暴露推送桥派生 Bearer（只能发推送提醒，不能登记路由）；`--legacy-spki` v1 节点则先校验固定公钥。

**Linux（`pnpm latch relay setup linux` 部署节点，准备 `codes.latch.ios` 的 `.p8`、Key ID 与 Team ID，以 root 执行）：**

```sh
install -o latch-relay -g latch-relay -m 600 AuthKey_<KEYID>.p8 /srv/latch-relay/apns.p8
```

在 `/srv/latch-relay/relay.json` 顶层加入 `"pushBridge": { "apnsKeyFile": "/srv/latch-relay/apns.p8", "keyId": "<Key ID>", "teamId": "<Team ID>" }`（手动或容器部署同理写进 `--data-dir` 下的 `relay.json`），然后检查并重启：

```sh
sudo -u latch-relay /opt/latch-relay/current/node --disable-sigusr1 /opt/latch-relay/current/latch-relay.mjs check --data-dir /srv/latch-relay
systemctl restart latch-relay
sudo -u latch-relay /opt/latch-relay/current/node --disable-sigusr1 /opt/latch-relay/current/latch-relay.mjs status --data-dir /srv/latch-relay
```

`status` 输出 `"pushBridge": true` 即已启用。

**Workers（`pnpm latch relay setup cloudflare --name <名称>` 部署节点，在已 `wrangler login` 的 Mac 终端经 stdin 写入 secret）：**

```sh
cd ~/.latch/relays/<名称>/deploy
wrangler secret put APNS_KEY_PEM -c wrangler.jsonc < /path/to/AuthKey_<KEYID>.p8
printf %s '<Key ID>' | wrangler secret put APNS_KEY_ID -c wrangler.jsonc
printf %s '<Team ID>' | wrangler secret put APNS_TEAM_ID -c wrangler.jsonc
```

不要设置 `PUSH_TOKEN`（可选设 `APNS_ENVIRONMENT` 为 `sandbox`）；Secret 在重新部署后保留，`wrangler delete` 后需重写。

## Workers 的界限与验收

节点对象只按自身持有内存与交给平台 `send()` 的字节设界限，不依赖平台的关闭或积压信号（见 [buffers.ts](../apps/relay-edge/src/buffers.ts) 与 [node.ts](../apps/relay-edge/src/node.ts) 的 `LIMITS` 变量 `joinedSendBytes`、`joinedSendRate`、`joinedBacklogBytes`、`objectBacklogBytes`、`maxBacklogBytes`）：

- **自持内存上限**：待处理入站数据与前 3 秒填充队列限每连接 `512 KiB`（已认证接合连接 `1 MiB`）/ `512` 条、全对象 `8 MiB` / `8192` 条，超出即关闭连接。
- **未认证填充连接配额**：全对象同时最多 `16` 个（Host 控制连接无填充不占此额），认证前最多交给平台 `512 KiB`；满额时不拒绝新连接，而是淘汰「未认证连接最多的那个前缀」里最旧的一条，防止单前缀占满名额阻塞其他前缀。
- **连接槽与 DENY 标签上限**：全对象 `1024` 槽，每个 `/24` 或 `/48` 前缀最多 `64` 槽（含关闭后按时钟保留 5 秒的槽）；槽满时优先回收占槽最多前缀的保留槽或最旧未认证连接。全对象内存最多持有 `16,384` 个 DENY 标签（每路由 `8192` 个），满额时拒绝新登记或关闭无法完整记录 DENY 的路由。
- **发送速率与 `bufferedAmount` 提前关闭**：已认证并接合的连接（手机与 DATA 腿）`8 MiB` 起、每秒补 `16 MiB`（约 `130 Mbit/s` 以内，发送方须自限速）；其他连接 `1 MiB` 起、每秒补 `768 KiB`（认证前上限 `512 KiB`）。若平台报告合法 `bufferedAmount`，仅用于提前关闭（接合连接积压 `> 6 MiB`、其他连接 `> 1 MiB` 或全对象合计 `> 32 MiB` 时关闭最大者，不释放速率预算）。

平台层无法在本地模拟的行为由验收命令（`pnpm relay-edge:accept`，先凭管理令牌请求 `/admin/status` 获 `200` 才施压，同日复用派生路由，两次运行间隔半分钟；本地适配器测试见 `apps/relay-edge/test/accept.test.ts`）在线上实测或说明最坏情况：

| 平台行为 | 处理方式与验收项 |
| --- | --- |
| 帧经边缘是否完整（不分片不合并）及子协议原样回显 | 已在自有账户实测完整；每次由验收「前三秒填充」复查（`apac-ne` 落东京，`apac-se` 落新加坡） |
| 平台在进入 JS 前组装单条至多 `32 MiB` 消息（[文档](https://developers.cloudflare.com/workers/runtime-apis/websockets/)） | 设计上无法在 JS 前置拦截：知道地址者可在未认证 3–4 秒内送入多条近 32 MiB 消息使对象超 128 MB isolate 上限重置（所有连接断开后 Mac 重登记、手机重连，会话正文无损）。验收「超限消息」发 4 条 8 MiB 消息核对对象未重置（不覆盖 32 MiB 极限） |
| 关闭后平台何时释放发送队列及未认证连接洪泛 | 连接槽按时钟保留、字节按速率计；验收「未认证连接被关闭」确认大量未认证连接被清理、对象未重置且仍可登记（尚未处理：拒绝升级的 503 会让同前缀粗略感知未认证连接数量） |
| 已接合连接实际吞吐速率 | 验收「按线速传输」在填充窗口后双向各发 32 MiB（每秒 8 MiB），要求远高于 768 KiB/s 且双腿不断连（运营者自身上行不足时该项也会失败并打印双向实测速率） |
| 停止读取的手机：平台是否回落积压与 isolate 内存/消息软上限 | 仅平台报告积压时才按 6 MiB 提前关闭，否则持通行证的已配对慢读设备可按 16 MiB/s 撑爆对象触发重置；验收「不读的手机在新预算下被关闭」以 4 MiB/s 发向停读端（上限 64 MiB）检验积压关闭是否成立 |
| 健康检查、管理鉴权与密钥/令牌拒绝 | 验收「健康检查」（`/healthz` 200）、「管理接口只认令牌」（无/错令牌返 404）、「错误密钥与令牌被拒绝」与「用中继文件登记」 |

## 按状态排查

每行右侧显示 Mac 与中继的后台常驻状态，「⋯ › 测试」单独再测一次并保留失败步骤详情。中继拒绝注册或未回执时，先查服务端状态（Linux 运行 `pnpm latch relay status linux --server <SSH目标>`；Workers 运行 `curl -H @"$HOME/.latch/relays/<名称>.json.admin-header" <地址>/admin/status`，公开 `/healthz` 仅说明进程或 Worker 已配置）：

| 状态 | 含义 | 怎么办 |
| --- | --- | --- |
| 直连 可用 / 未开启 | 这台 Mac 当前是否开启等待同网手机的局域网入口 | 无已配对手机或无局域网时不开启 |
| 连接中 | Mac 正在连接或登记 | 等几秒 |
| 已连接 · 延迟 | Mac 已在节点登记，手机可经它连接 | — |
| 密钥不符 | 节点返回的密钥或证书与中继文件不一致 | 确认文件来自该中继；重新生成文件后移除再添加 |
| 等待重连 | 后台连接中断或上次连接失败，Mac 自动重试 | 悬停看下次重试时间，点「测试」查看失败步骤 |
| 注册被拒绝 | 节点拒绝了这台 Mac 的注册 | 核对注册配置，检查服务器是否就绪、路由是否已满 |
| 已停用 | 在 `⋯` 菜单中手动停用 | 需要时启用 |
| 尚未实现 | 当前构建关闭了 Workers 中继 | 可停用或移除已有配置 |
| 需要检查 | 同一天两次报告路由冲突 | 移除后重新添加 |
| 地址无效 | 旧地址含 `?`、`#`、下划线等非法格式，不拨号、不进连接簿 | 移除后用规范的新中继文件添加 |
