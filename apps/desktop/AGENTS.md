# @latch-code/desktop

| 路径 | 职责 |
| --- | --- |
| `src/main.cjs` | 窗口、协议、渲染限制、调试、原分区恢复 |
| `src/proxy.cjs`、`credentials.cjs`、`host.cjs`、`preload.cjs` | host.sock 转发并附凭据；设备密钥；host.json 核对；`latchShell` |
| `src/folders.cjs`、`files.cjs`、`editors.cjs`、`lifecycle.cjs`、`ssh-control.cjs` | 目录、文件、编辑器、Host 生命周期、SSH 控制面 |

electron-main：CommonJS，禁 TS；只依赖 `@latch-code/protocol`。

- 页面无自有网络与凭据：顶层只走本电脑 `latch:`，固定文档用无凭据 `latch-frame:`。仅本来源顶层可 `clipboard-sanitized-write`、`fullscreen`（`h-` 需 5 秒内手势；其余拒绝）；`execCommand` 不经权限。
- 每个 webContents 加载前禁非代理 WebRTC UDP；应用 session 用实际监听的回环黑洞代理并关隐式回环绕过。有这两项限制的壳才可声明 HTML 预览脚本开关。
- [其他电脑](../../docs/ARCHITECTURE.md#桌面端与其他电脑)：页面限 `latch://app/` 或 `latch://h-<hostId>/`；切走藏本机预览并拒输入，右舞台遮挡卸视图不截屏。远程 IPC 限电脑列表（无 `activeHostId`）、舞台/窗口、选中、spaces、设置菜单、全屏、配色、唤醒；SSH 顶层页另给 `remoteControl`（`--latch-ssh-managed`，核 `sshBinding`、stdin JSON 无 shell），写与 `start-ssh-host` 须 1 秒手势；工作电脑限本机手势，菜单回助手 ID；跨机待办确认目标与原文。
- 本机真实点击直开网页、邮件、本地网络与通知设置；远程页与脚本外链只开 https 且先确认。`latch://app/about` 禁脚本。
- preload 只暴露 `latchShell`，IPC 限顶层。配对链接不进页或日志。听写限本机前台点按，本机识别。
- 通知只读 Host，取消或中断不报完成；首次后台开通知，已解即撤；串行写偏好，标题默认藏。
- 窗口前只做加固、Host 核对、凭据、协议与 IPC 注册，其余在窗口后。
- 主进程只按 `desktop-launch.json` 启动 `dist/start.js`，`--disable-sigusr1` 在首位、环境白名单；睡眠与停止只由主进程报（页面 403）。[包内](../../docs/ARCHITECTURE.md#应用包与命令行)重启核对并记录实际 Node，打包关三个 Node 入口，包内 CLI 路径只给本机顶层页。
- 设备密钥与凭据只在主进程，safeStorage 加密存 0600 文件，无安全存储不存。
- `folders.protocolVersion: 1`。主窗口顶层有焦点才弹窗。项目路径取自面板、确认拖入或会话，主进程签 nonce，页面写 403。访达用 `showItemInFolder`；Agent 家凭 ID 核对 owner、可用性和真实路径。选账号目录需本机 admin 与真实手势，只回填表单。
- [文件操作](../../docs/ARCHITECTURE.md#会话文件)只收顶层页会话引用或句柄（v2 含项目/Harness），经 Host 授权与审计；主进程查类型、文件头，仅 `openPath`、`previewFile`、`showItemInFolder` 或白名单编辑器（真实手势、固定模板、无 shell），不开目录。页面文件请求限 resolve/search/grep/list、句柄 GET/meta/PUT，拒 `Origin:null`。
- 只经 `host.json` + `host.sock` 找到并核对 Host，URL 与凭据不经环境变量或参数。`host.cjs` 与 `host-state.ts` 同改。
- 主进程不显示、不批准本机确认（`PresenceService`），页面只读与取消票据。
- [预览标签](../../docs/ARCHITECTURE.md#设备与浏览器)（`browser.cjs`）不可信，禁达 Host 与模型网关，重载隐藏。主进程签登记（页面 403）；`browser-agent.cjs` 用固定白名单，限可见的本机或本会话已授权外部源，输入非手势。
- [更新](../../docs/ARCHITECTURE.md#桌面端更新与通知)只经 `updater.cjs`：源与公钥只来自 `update-source.cjs`，页面只得视图，`update-window` 仅主进程。
- 仅附件流式上传，不缓存。POST 50 MiB，分段 PUT 8 MiB，均限 60 秒。JSON 1 MiB，插件草稿 8 MiB + 64 KiB。

先读 [STREAMING](../../docs/STREAMING.md)。
