---
description: Electron 桌面端隔离协议与渲染限制、跨电脑 HTTPS 与托管 SSH 隧道连接、Linux 无界面 Host 远程安装与常驻、单页多机切换与跨电脑交接、Ed25519 签名更新与安装窗口以及系统与菜单栏未读通知聚合。
sources:
  - apps/desktop/src/main.cjs
  - apps/desktop/src/proxy.cjs
  - apps/desktop/src/preload.cjs
  - apps/desktop/src/credentials.cjs
  - apps/desktop/src/computers.cjs
  - apps/desktop/src/computer-directory.cjs
  - apps/desktop/src/computer-navigation.cjs
  - apps/desktop/src/coalesce-changes.cjs
  - apps/desktop/src/workbench-recovery.cjs
  - apps/desktop/src/remote-proxy.cjs
  - apps/desktop/src/local-ui.cjs
  - apps/desktop/src/ssh-computers.cjs
  - apps/desktop/src/ssh-discovery.cjs
  - apps/desktop/src/ssh-readiness.cjs
  - apps/desktop/src/ssh-control.cjs
  - apps/desktop/src/ssh-plugin-admin.cjs
  - apps/desktop/src/ssh-pty.cjs
  - apps/desktop/src/ssh-tools.cjs
  - apps/desktop/src/linux-host.cjs
  - apps/desktop/src/session-handoff.cjs
  - apps/desktop/src/handoff-trail.cjs
  - apps/desktop/src/work-delegations.cjs
  - apps/desktop/src/room-delegations.cjs
  - apps/desktop/src/dictation.cjs
  - apps/desktop/src/startup-page.cjs
  - apps/desktop/src/onboarding.cjs
  - apps/desktop/src/updater.cjs
  - apps/desktop/src/update-source.cjs
  - apps/desktop/src/notifications.cjs
  - apps/desktop/src/tray.cjs
  - apps/desktop/src/tile-budget.cjs
  - apps/host/src/notifications.ts
  - apps/host/src/update-window.ts
  - apps/host/src/task-create-receipts.ts
  - apps/host/src/repo-keys.ts
  - apps/host/scripts/update-feed.ts
  - apps/web/src/core/hostRegistry.tsx
  - packages/protocol/src/computers.ts
  - packages/protocol/src/own-window.ts
---
# 桌面端、跨电脑连接、更新与通知

本篇说明 Electron 桌面端的自定义协议隔离、跨电脑 HTTPS 固定证书与托管 SSH 隧道、Linux 无界面 Host 远程部署、主窗口多机聚合与跨电脑交接，以及签名自动更新与通知中心计数规则。

## 桌面端与其他电脑

每台电脑的 Host 始终是自身会话与权限的唯一权威；Host 之间互不登记、互不持有凭据，也不存在跨电脑共享的会话。跨机视图聚合、跨电脑交接与派活投递均由桌面端主进程按每台电脑独立密封的凭据转发完成。

### 隔离协议、会话分区与本机界面解耦

- **零渲染器直连网络与双协议边界。** 应用 session 挂载实际监听的回环黑洞代理、关闭隐式回环绕过并在每个 `webContents` 加载前禁用非代理 WebRTC UDP；仅具备这两项限制的外壳才声明 HTML 脚本预览开关。页面自身不持有任何 Cookie 或设备私钥：
  - **主窗口（`latch://app/`）**：顶层页面代码全部来自这台 Mac，仅通过 `latch://app/link/hosts/<hostId>/api/*` 请求其他电脑的**纯数据**（只放行 XHR/图片/媒体，拒绝脚本/样式/Worker 与一切重定向，丢弃页面请求中的 Cookie/`Authorization`/`Origin`/`sec-*` 并剥离响应 `Set-Cookie`、强制 `X-Content-Type-Options: nosniff`；非 JSON/SSE/纯文本/位图/音视频一律改为 `application/octet-stream` 附件；地址越出前缀或快照 `hostId` 不符即按 `wrong-host` 拒绝，其他电脑的客户端插件模块绝不导入主上下文）。
  - **独立电脑窗口（`latch://h-<hostId>/`）**：运行在独立会话分区 `persist:latch-host-<hostId>`，页面存储、V8 脚本缓存与协议处理器和主窗口及其他电脑互不相通（`access.local` 为 `false`；凭据、配对、生命周期、更新、会话本机文件动作与添加文件夹路由一律 403 `shell-managed`；`latchShell` 仅暴露 `remote: true` 的受限能力，其中 `remoteControl` 仅注入带 `--latch-ssh-managed` 绑定的 SSH 托管顶层页）。`HOST_API_VERSION` 与本机不同的电脑强制在独立窗口用其自带页面打开（`needsOwnWindow` 与代理层 `sameApiOnly` 双重校验）。
  - **无凭据隔离框（`latch-frame://h-<hostId>/…`）**：运行文件预览与插件页面，`frame-ancestors` 严格限定发起它的单一窗口来源；`html-script` 脚本预览仅开放给这台 Mac 自己的文档。
- **项目网页与工作台分离。** 浏览器桥第 5 版沿用主进程持有的 `WebContentsView`。主面板与会话小窗只报告位置和遮挡，切换沿用同一份页面。只对正在执行的页面解除后台节流，工作台切到别的电脑时停止执行。开发者工具打开前暂停该页的外观模拟，关闭后恢复最后一次选择。主进程串行发送固定外观指令和后台截图所需的视口指令。隐藏视图可能保留上一帧，取图时先按预设刷新合成尺寸，完成后恢复原模拟设置。不接管已打开的开发者工具，不共享调试端口。
- **页面瓦片显存上限（`tile-budget.cjs`）。** Chromium 在页面进程启动时按所在显示器的像素面积算一次瓦片显存上限，窗口移到更大的显示器后不再更新；超出时可见区域的瓦片排不进，拖动侧栏或面板会出现空白块。桌面端在应用就绪后、建第一个窗口之前，按已连接显示器中像素最多的一块（不低于一块 5K 显示器）用同一公式算出上限，经 `force-gpu-mem-available-mb` 传给页面进程，上限仍不超过内存的四分之一、不低于 512 MB；启动参数里已带该开关时不改。浏览器里的工作台不受这一项影响。
- **标签回收。** 每窗口最多 64 个逻辑标签，超过 8 个活跃页面时按最近使用时间检查闲置满 15 分钟的后台文档。含输入、音视频、非 GET 导航、活动预览样式、未确认对话框、不可检查帧或未结束操作的页面保留。符合条件时只在内存保留地址、标题和历史位置，跳过带查询或片段的历史，不保留可能含表单值的 Chromium `pageState`。重新显示或执行工具时在原分区恢复 GET 导航，沿用原标签 ID。动态内存状态、精确滚动位置不保证恢复。分区与登录边界见[预览浏览器](security-rules.md#预览浏览器与-latch-browser)。
- **本机界面解耦（`local-ui.cjs`）与页面崩溃恢复（`workbench-recovery.cjs`）。**
  - 当远端 Host（如 Linux `uiMode: 'headless'`）的 `apiVersion` 与本机 `LOCAL_API_VERSION` 匹配时，桌面端在校验凭据、固定证书与 `hostId` 后按文档锁定 `activeUiSource`，直接从本机 `dist/web`（`O_NOFOLLOW` + `realpath` 核验）提供静态资源及经 SHA-256 脚本哈希核验的 `preview-frame` / `app-frame`（预生成 `.br` / `.gz` 静态压缩副本按 `accept-encoding` 下发）；若远端在已开旧页期间从完整包升为无界面包，对不匹配分片回 `410` + `x-latch-ui-reload-required` 引导整页重载。
  - 渲染进程退出或顶层文档加载失败时，主进程在原分区每分钟至多自动重试一次 `/link/`；再败则弹原生框供选择「重新载入」或「回到起始页」（仅清当前窗口会话选择，保留未确认回执与草稿）。
- **本机听写（`dictation.cjs`）。** 仅前台本机顶层页经真实手势可启动 `latch-dictation`（macOS 26+ 支持 `SpeechTranscriber`，其余走系统离线识别；应用主包带 `audio-input` 权限而辅助进程不带；隐藏窗口或失焦即停，音频不离本机，识别文字填入输入框，可给远端会话写草稿）。

### 配对添加、证书固定与托管 SSH 隧道

桌面端在 `<userData>/computers.json`（`0600` strict，不含凭据，损坏时移至 `.damaged`；某台凭据打不开时整表只读至下次启动；最多添加 15 台其他电脑）保存列表，为每台电脑独立生成 P-256 设备密钥并将凭据密封在 `latch-devices/<hostId>.json`（`safeStorage` 加密，`0600`）。

- **HTTPS 配对、连接池与 `POST /host-proof` 证书轮换。** 添加与移除须核验本机页 1 秒内真实手势，主进程从剪贴板或 `--code-file` 读 `https://<地址>/link/#pair=<码>`（页面不可见，配对成功后自动清空仍留着该链接的剪贴板；错误细分为 `invalid-link`、`invalid-file`、`file-unreadable`、`computer-self`、`computer-added`）。每次新 TLS 连接在写出任何请求或 `__Host-latch_<hostId8>` 前先核对 HMAC 密封的固定证书 SHA-256（无系统信任时不提供「仍然信任」；Keep-Alive 池每机最多 8 条、空闲 30s 关闭，复用连接遇对端关闭仅对 GET/HEAD/OPTIONS 换连接重试一次，写请求仅在收到 `renewal-required` 续期后重发一次，绝不盲目重放）。证书续期变更时，经用户确认后在新证书连接请求无凭据 `POST /host-proof { nonce }`，校验返回的 P-256 身份公钥哈希等于添加时的 `hostId` 且签名覆盖 `latch-cert-proof-v1\n<hostId>\n<nonce>\n<新证书 fingerprint256>`（共享向量 `security-v1.json`）后才固定新证书。
- **经 SSH 添加、托管持久隧道与 SSH 控制面（`ssh-computers.cjs`、`ssh-control.cjs`）。**
  - **配置解析与免泄密认证**：读取 `~/.ssh/config` 及一层 `Include`（按 `(path, size, mtimeMs)` 缓存 `ssh -G` 结果，自动折叠 `git@` 与代码托管站别名；`--latch-user-data` 测试不读 `~/.ssh`）。调用 `/usr/bin/ssh` 时清空所有转发与 `PermitLocalCommand`、关闭 stdin，仅保留基础环境与指向本机 `0700` 临时目录内 POSIX 命名管道脚本的 `SSH_ASKPASS`（口令不进参数、环境、日志或磁盘；未知主机密钥提取指纹交本机手势确认，密钥变更直拒 `ssh-host-key-changed`；勾选配置免密时在 `<userData>/latch-ssh/` 生成随机 256 位口令加 `safeStorage` 保护的 `id_ed25519` 幂等写入远端 `authorized_keys` 并独立试登；移除该电脑时不改远端 `authorized_keys`，返回 `keyLeftThere` 提示用户）。
  - **预批邀请与错误分类**：远端在 `mktemp -d` 目录调 `latch device invite --ssh --public-key <SPKI>`（`PATH_PROBE` 自动覆盖 `~/.local/bin`、`~/Applications/Latch.app`、`/Applications/Latch.app` 与常见 Node 版本管理器；源码版由 `build:host` 产出固定构建 Node 路径的 `dist/bin/latch` 供默认数据目录桌面端链接；打开「添加电脑」面板期间按需由 `ssh-discovery.cjs` 浏览局域网 `_ssh._tcp` 并在关闭面板时立即终止 `dns-sd`）经远端 `host.sock` 签发 2 分钟公钥绑定一次性邀请（活跃 L3 期间拒 409 `presence-blocked`）。SSH 退出码与远端退出码严格映射为主进程固定码（255 细分主机密钥/登录/转发/`ssh-refused` 端口拒绝/不可达；远端 3 `ssh-latch-missing` 在 macOS 上保留已认证 `ControlMaster` 展开行内准备与只读重检面板，若发现远端服务未运行则进入显式启动确认，5 `ssh-host-unavailable` 在 Linux/macOS 均可经确认后台启动，6 `ssh-no-https`、7 `ssh-invite-failed`、8 `presence-blocked`），原始输出不透传页面。本机「这台 Mac › 经 SSH 被连」（`ssh-readiness.cjs`）按需在主进程只读探测回环 `:22`、在精简 SSH 环境下核对 CLI 对应的 Host 身份与 Node 兼容性（自定义 `--data-dir` 时显式提示 `host-mismatch`）以及经校验的 `user@host` 地址，支持真实手势打开 `Sharing-Settings.extension`。
  - **托管 SSH 隧道（`kind: 'ssh'`）**：无可用 HTTPS 时自动以 `-L /tmp/latch-ssh-XXXXXX/t.sock:127.0.0.1:<远端回环端口>` 将本机 `0600` Unix 套接字转发至远端 `loopback-tcp`（这条数据隧道不接入远端 `host.sock`、不开本机 TCP 端口，附加 `latch_<hostId8>` Cookie，共用隧道直到最后一个等待者离开才停启）。
  - **SSH 控制面**只信加密凭据里的 `sshBinding`。通过 SSH 同时取得指向同一 Host 的两个邀请时，HTTPS 数据连接也可保留独立的 SSH 管理目标。普通 HTTPS 配对、相同机器名或手改列表都不能赋予管理能力。主进程核对顶层来源与目标后，经每台电脑独立的 `0700` OpenSSH `ControlMaster` 调用远端 `latch` 固定子命令，完成目录浏览、项目增删与克隆、官方 Harness 预设启停、只写模型服务配置与 Host 启停。写入和启停须有 1 秒内的真实手势。可变配置和只写密钥只经标准输入或 `host.sock` 请求体传入，HTTP 数据面保持原有设备权限。

**SSH 插件管理。** 主进程只接受使用本机界面的已绑定电脑。经 `latch status --json --expect-host` 核对目标，再按需把远端 `host.sock` 转发到私有 Unix 套接字。无法转发时改用带 `--disable-sigusr1` 的 Node 标准输入输出桥接。每条新连接先在同一套接字上核对 `/link/api/health` 的 Host 身份、API 版本与 `x-latch-ssh-plugins: 1`。旧 Host 缺少设备绑定能力时提示升级，写入内容留在主进程。

主进程从这台电脑的配对记录取设备 ID，随 `/link/api/cli/ssh/` 请求传给无界面 Host。Host 只在匿名 `host.sock` 接受这些请求，按设备 ID 复核邀请配对、活跃状态、`view`、`run` 和全部数据权限。请求排队和审计期间若发生缩权，即使随后恢复也会拒绝提交。权限来自 SSH 已验证的本机账户，设备 ID 只限定可用范围、审计归属和重试回执。安装、应用、改设置、启停、删除、读取新 Git 来源与自动回复授权等操作各自消费一次 1 秒内的真实手势。发送写入后若连接或授权失效，主进程丢弃响应，保留结果未知状态以便原设备用同一请求号重试。

普通插件页面沿用设备权限，只有已应用的设置页可使用管理入口。调用插件方法时，由 Host 按实际注册信息判断权限。`view` 方法直接读取，`run` 和 `admin` 方法先返回带专用标记的未执行答复，主进程消费发起时的手势后才可重新提交一次。插件执行失败、超时或连接中断均不自动重放。无界面电脑的第三方登录在执行电脑的终端完成。

远端无法取官方目录且没有可用目录时，Mac 主进程从本机 Host 已核验的官方归档读取清单和原包。远端先对比清单，预览和暂存时再核对完整的 40 位提交 ID、插件 ID、版本与内容摘要。五分钟内只保留最近一份转交的清单，过期或不一致需重新检查。安装身份、版本先后、本地修改、权限变化和暂存回执都由目标 Host 判断。普通设备和渲染器不能提交 `offlineCatalog`。该机制信任控制 `host.sock` 的本机账户，不提供独立的发行签名。

### Linux 无界面安装、SSH 终端与端口转发

- **Linux 无界面部署与 `systemd --user` 常驻（`linux-host.cjs`）。** `pnpm build:linux-cli` 默认构建 `headless` 包，包含 Host、管理 CLI、插件 SDK 入口、Linux x64/arm64 原生 TLS 组件、[离线页面编译工具](../APP-PAGES.md)与许可证。只有显式传 `--with-web` 才附带 `dist/web`。远端缺兼容 Node 时由 Mac 主进程隔离下载会话按固定 SHA-256 取官方 Linux Node 分阶段上传至远端 `~/.local/share/latch/ssh/.runtime-cache` 复用，在私有暂存目录校验解包并记录 `.latch-node-bin`（不跑 npm 生命周期脚本、不覆盖非 Latch 命令，升级保留 `previous` 回退链接）。仅当服务文件不存在或带 `# Managed-By: latch-ssh` 标记时写入 `Type=simple` 的 `systemd --user` 单元并尝试开 `linger`（如实回报 `enabled`、`enabled-no-linger`、`skipped-external`、`unavailable`、`failed`）；更新切换 `current` 后核验同一 Host 身份与忙闲再重启，遇忙或失败自动回退 `current` 链接。
- **SSH 多标签终端与回环端口转发（`ssh-pty.cjs`、`ssh-tools.cjs`）。** 由 Mac 主窗口统一持有并并入同一底部终端停靠区与标签栏（每机 ≤ 4、全局 ≤ 8 个终端，64 KiB 帧流控与后台定时器确认，桌面与平板底部停靠 / 手机同树弹窗不卸载运行中 PTY；新建前复核本机与远端 `run` + `all`、`sshBinding`、Host 身份与手势，经 `latch project path` 取远端路径）。端口转发在非遮挡行内栏及标签动作栏管理，仅在本机 `127.0.0.1` 随机端口监听并经 `-O forward -L` 指向远端非 Host 回环端口（上限 8 个，超限报 `ssh-port-limit`），停止、重载或撤权时等待 `-O cancel` 确认后才销账（回收失败解除页面归属并保留孤儿记录退避重试）。

### 单页多机切换、聚合视图、跨电脑交接与跨机派活

主窗口按来源电脑与项目 ID 组织已授权目录。项目活动只收当前目录里能找到的项目，数量限正整数，只有 `files` 与 `all` 可显示是否设有统筹。选择列表筛选只改变侧栏，项目入口保持原电脑归属。统筹、聊天室与审查的内部会话不作为普通代码会话重复列出，项目中的后台任务保留后台标志。跨机待处理只让用户回到来源电脑，审批与原文由有权的连接重新核对。

- **`HostScope` 隔离、微任务合并与 ETag 轮询。** 主窗口每个工作台图层挂载时绑定唯一 `HostScope`（请求、缓存与草稿存储键均由此推出，无全局「当前电脑」；`registry.show` 切换在目标会话或新会话页确实打开前保持原舞台，全局仅保留一次在途切换，后次点击令前次以 `superseded` 静默让出，切换成功后通过 `computers.setActiveHost` 告知主进程当前前台电脑以抑制重复通知；菜单栏、系统通知与独立窗口跳转统一发 `latch:computers:shell-navigate` 驱动主窗口同一入口；后台图层用 React `Activity` 收起并由 `useLasting` 维持在途写入与上传）。主进程通过 `coalesce-changes.cjs` 微任务合并高频状态通知，轮询携带按凭据摘要隔离的 `ETag`（304 零重解析，配合前端 `shareComputersView` 引用复用）；单次 `host-timeout`（504）仅淘汰空闲连接而不判电脑离线，防止误关活跃 SSH 终端。
- **跨电脑聚合与缩权清理。** 主进程对每台配对电脑拉取 `GET /snapshot?part=attention`，提取脱敏截断的 `waiting`（≤ 50 条）与未归档 Code `sessions`（≤ 60 条，不含正文、路径或模型参数；NFKC 同形或混写电脑名自动补 `hostId` 前 4 位），仅下发这台 Mac 主窗口供侧栏、看板（仅合并远端会话，不含远端待办）、通知中心、⌘K、我的 Agent 总览与定时聚合。远端缩权或撤权时立即关闭舞台上已打开的私有会话或 Agent 页并清空缓存。
- **跨电脑交接（`session-handoff.cjs`、`handoff-trail.cjs`）。** 仅限本机主窗口顶层页经 1 秒手势发起：按需调目标 `GET /link/api/handoff-target`（需 `run`）核验 Harness、多仓 `repoKeys` + 实时 40 位 `fullCommit`（`repo-keys.ts` 不缓存 `HEAD`）及手机锁屏提醒可达态（`phonePaired` / `phoneAlerts`）；多 Git 目录强制显式选目录、缺 `fullCommit` 拒建工作树（绝不降级为无基线 `worktree: true`），经主进程原生对话框完整确认目标、基线（`verified-head` + `expectedCommit`）与未截断正文后，调用目标 `POST /tasks`（目标 `TaskCreateReceipts` 以 `0600` 追加日志持久保留最近 4,096 条创建回执）或 `POST /agent-deliveries?receipt=reference`。确认开始后在 `<userData>/handoff-trail.json`（`0600`，不含交接正文）记录去向；超时未获答复的请求记入 `unconfirmed`（主进程最多留 32 条在途记录，满额拒绝挤占），重启后提示先经只读 `verify` 查目标回执（凡回执已含 `sessionId` 无论终态如何均算已接手，防止重复执行）。
- **绑定其他电脑、待办跨机派活与聊天室跨机幂等。** 绑定 `workComputer` 的助手点击后直接在目标机对话打开，原机暂停本地定时。待办讨论 `@` 该助手时经系统框确认后由主进程发往目标机 `/agent-deliveries?receipt=reference`，后台 `followDelegations`（`work-delegations.cjs`）每 30 秒查本机 `GET /work/remote-posts` 并只读同步目标回执，驱动本机发出 `rwa:` / `rwd:` / `rwf:` 待办通知。跨机建聊天室（`roomCreateStore.ts`）固定 `requestId` 直至明确被拒；远端成员移出或切项目用 `!revoked` 永久吊销旧消息接力资格，终态拉取 `?includeReply=1` 失败时标 `replySyncPending: true` 由后台只读补拉而不重放 POST。
- **iPhone / iPad 多电脑观察（`NativeListWatcher`）。** 未选中电脑在前台最多并发 3 条只读连接（串行试直连与中继，仅请求 `/native/revocation` 与 `/snapshot`，不开正文窗口、不订 SSE、不发写入；验过 Root 签名的本设备撤销证明后才清除本地身份）。

## 桌面端更新与通知

### 启动加固、Ed25519 签名更新与安装窗口

- **窗口前加固与无脚本失败页。** 主进程在打开主窗口前完成会话网络加固、Host 核验、凭据打开、`latch:` 协议与全部 IPC 注册；后续步骤失败时关闭其他窗口并展示纯静态 `startup-page.cjs`（无脚本、无 preload，仅允许内联样式；「重试」「打开日志」「复制诊断」在主进程 `will-navigate` 中核对 1 秒真实手势拦截执行，诊断仅含原因码与版本号，不含路径或凭据）。首次引导标记保存在 `0600` `<userData>/onboarding.json`（仅在 `tasksComplete` 且无会话时展示）。
- **Ed25519 签名更新源（`updater.cjs`、`update-source.cjs`）。** 更新源地址、Ed25519 公钥、允许最多 3 跳 HTTPS 重定向的主机白名单与下载地址前缀只来自 `--release` 打包签入的 `update-source.cjs`（页面与插件不能提供或读取下载地址与公钥）。强制校验 Ed25519 签名、未过 `expiresAt`（否则 `feed-expired`）、严格递增稳定版 `x.y.z`（禁降级）、同源无凭据 `<前缀>v<版本>/<文件名>` 地址，以及 `0600` 非链接下载文件的精确大小与流式 SHA-512（不符即删）。
- **互斥安装窗口（`/host/update-window…`）。** 仅在已打包签名应用且 Host 由桌面端自己启动时执行安装（否则 `host-external`）：经 `host.sock` 申请并提交安装窗口（有在忙工作时拒 409 `host-busy`，桌面端也先等它归零；轮次结束后仍在跑的子 Agent 与任务也算，留着的后台命令只计数不阻止；提交后一切新建会话、新回合、入队、终端与交付 Git 写入均拒 409 `host-updating`，已有工作照常结算、已记回执照原样重放），两边确认后才停 Host 并安装。

### 桌面通知

通知文案完全由桌面端主进程自拉已认证快照生成（页面只上报未读会话 ID、其中已在「需要你」里的、「需要你」的两个数和工作台已离开，只获 `approval`、`completion`、`failure`、`sound`、`title` 五项偏好与 `supported`/`consent` 状态，不提交系统通知文字；首个后台事件默认开启三类提醒）：

- **`HostNotificationHub` 三分类与隐私裁剪（`apps/host/src/notifications.ts`）。** 统一计算「待我决策」（审批、计划确认、提问、待办提案、聊天室有步骤停住、等你继续 `room-limit`、卡住）、「会话就绪」（完成、聊天室整条任务结束 `room-ready`、团队汇总、开启通知的定时、PR 反馈）与「异常」（失败、聊天室成员失败、意外中断、结果未知、定时暂停）：屏蔽仍有后续排队的中间轮、主动取消、团队子成员结算、聊天室/审查支线孤立完成、旧只读 `personal` 会话与已删 Agent 的普通完成提醒，遵守 Agent、聊天室 `notifications`（`all` / `mentions` / `mute`）与定时的通知开关（关闭即撤回活跃条目），并按调用方 `dataScope` 与原生正文窗口裁剪。
- **默认隐藏标题、防刷屏合并与跨端消退。** 系统通知默认关闭 `title`（仅显示通用状态与分类文案，不透露会话标题、项目名或 Agent 名）；显式开启 `title` 且本机 `host.sock` 快照带有单行脱敏去 Markdown 的当前轮 `excerpt` 时，以两行「会话标题 → 最新摘要」展示（macOS 审批与聊天室通知带快捷跳转 `targetId` 及 `latch:notifications:open-room` 直达聊天室与目标消息）。单次快照到达超过 2 条后台新事件时自动合并为一条摘要通知；任一端经 `POST /tasks/:id/attend` 或 `POST /agent-rooms/:id/attend` 标为 `opened: true`（前台自动已读须同时满足页面可见与窗口聚焦 `appFocused`）或事项在他端解决后，桌面端与浏览器通知横幅自动收起。
- **Dock 徽标与指纹记忆化菜单栏（`tray.cjs`）。** `dockBadgeCount` 与顶部菜单栏模板图标（`markGlyph` 提取纯标记轮廓避免深色底板成实心块，仅在计数或列表指纹变化时重建菜单，零轮询开销，私有会话仅写「私有会话」）保持同一口径：窗口开着时，待处理数取本机页面「需要你」清单的大小，由页面经 `latch:notifications:needs-you` 上报两个整数（本机、其他电脑），主进程只收受信任页面的 0–9999 整数；没有已登录的页面时才由主进程自己汇总本机与在线其他电脑的实时待处理会话。页面报来的数只在它的工作台还在时算数：退出登录、凭据被撤销或锁定时页面经不带参数的 `latch:notifications:leave` 告知，主框架换了文档（`did-navigate`）、渲染进程结束或窗口关闭由主进程自己发现，两种情况都立即作废，下次上报再重新跟随。菜单只为会话和聊天室列行，提议、跟进提醒、项目待办步骤等没有对应的行，超出条数的也会被截掉，所以只要有事等人，行后就有一项「打开「需要你」」，经 `shell-navigate`（目的地 `inbox`，不带选中项）在主窗口打开那一页。摘要里的「N 项需要你」就是那一页的条数，失败也在内，由各行的「[异常]」标记区分。离线/移除立即清退，本机 Host 停止或连败时本机部分立即清零防幽灵角标。另加本机主窗口经 `latch:notifications:unread` 上报的未读已完成会话 ID（≤ 500 条；页面同时标出清单里已经有的，如跟进结果，窗口开着时不重复计；无窗口期间新完成的暂计未读，启动前已完成的旧会话不误计）。
