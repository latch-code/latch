# @latch-code/desktop

| 路径 | 职责 |
| --- | --- |
| `src/main.cjs`、`src/preload.cjs`、`src/startup-page.cjs` | 窗口前网络加固、协议与分区隔离、`latchShell` 窄桥、无脚本失败页 |
| `src/host.cjs`、`src/proxy.cjs`、`src/credentials.cjs`、`src/lifecycle.cjs` | `host.json` + `host.sock` 核对、凭据加密存储、请求转发、常驻与电源锁 |
| `src/computers.cjs`、`src/remote-proxy.cjs`、`src/local-ui.cjs`、`src/session-handoff.cjs` | 跨机连接池与证书固定、本机 UI 解耦、目录聚合与跨电脑交接 |
| `src/ssh-computers.cjs`、`src/ssh-readiness.cjs`、`src/ssh-discovery.cjs`、`src/ssh-control.cjs`、`src/ssh-plugin-admin.cjs`、`src/ssh-pty.cjs`、`src/linux-host.cjs` | 托管 SSH 隧道、本机 SSH 就绪自检、按需 Bonjour 发现、SSH 控制面、多标签 PTY/端口转发、Linux 无界面安装 |
| `src/folders.cjs`、`src/files.cjs`、`src/editors.cjs`、`src/browser.cjs`、`src/updater.cjs`、`src/notifications.cjs`、`src/tray.cjs` | 目录签名、白名单编辑器、预览浏览器、签名更新与通知/菜单栏 |

## 不可由静态检查替代的不变量

- **零页面直连与分区隔离**：开窗口前必须挂载回环黑洞代理、禁非代理 WebRTC UDP 并注册协议与 IPC。主窗口 `latch://app/` 跨机只放行 `/link/hosts/<id>/api/*` 纯数据（去 Cookie、禁重定向、非数据降为附件）；远端窗口隔离在 `latch://h-<id>/` 分区，预览与插件页隔离在无凭据 `latch-frame:`。
- **密钥不出主进程与真实手势**：设备私钥与凭据仅经 `safeStorage` 加密存 `0600` 文件（无安全存储不落盘），配对码不进页面或日志；`src/preload.cjs` 只向顶层暴露 `latchShell`。跨机增删、信任新证书、选目录签名、开编辑器、SSH 终端、跨电脑交接与听写均须核验主窗口 1 秒内的真实手势。SSH 写操作核验发起窗口 1 秒内的真实手势。
- **Host 核验与生命周期**：只经 `host.json` + `host.sock` 识别 Host（与 `apps/host/src/host-state.ts` 同步），仅按 `desktop-launch.json` 以 `--disable-sigusr1` 首参管理自启的空闲 Host；主进程不展示或代批 `PresenceService` 确认。
- **预览与更新**：`src/browser.cjs` 禁达 Host 与网关，`src/browser-agent.cjs` 只操作本机或已授权外部源并拦截敏感焦点。更新源与公钥只取自 `src/update-source.cjs`，经 `/host/update-window` 确认空闲并验完 SHA-512 后安装；仅附件流式转发。
- **SSH 插件管理。** 仅本机提供的顶层界面可经已核验的 SSH 绑定管理在线且 `host.runtime.headless` 为真的 Host，设备须有 `view`、`run` 与 `all`。主进程绑定真实设备，Host 在排队后和写入前复核。新增来源、暂存和写操作各消费一次真实手势，设置页方法仅 Host 核对为 `view` 方可免手势。普通 `apps/` 请求走设备通道，仅已应用的设置页可走管理桥。飞书自动回复先由真实配对设备核对，再经 SSH 提交。

## 按需参考

- [桌面端、跨电脑连接、更新与通知](../../docs/architecture/desktop-and-computers.md) · [应用包与命令行](../../docs/architecture/host-and-paths.md#应用包与命令行)
- [设备与浏览器](../../docs/architecture/security-rules.md#设备与浏览器) · [STREAMING.md](../../docs/STREAMING.md)
