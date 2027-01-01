---
description: Host 进程生命周期、数据目录锁与格式修订、桌面与移动应用包签名构建、会话信任级别以及路径解析、多文件夹项目规则与会话文件检索机制。
sources:
  - apps/host/src/host-state.ts
  - apps/host/src/data-format.ts
  - apps/host/src/data-home.ts
  - apps/host/src/data-entries.ts
  - apps/host/src/lifecycle.ts
  - apps/host/src/stop-steps.ts
  - apps/host/src/backup.ts
  - apps/host/src/presence-identity.ts
  - apps/host/src/harness-trust.ts
  - apps/host/src/paths.ts
  - apps/host/src/projects.ts
  - apps/host/src/project-context.ts
  - apps/host/src/session-folders.ts
  - apps/host/src/volume-identity.ts
  - apps/host/src/diagnostics.ts
  - apps/host/src/files
  - apps/host/scripts/start.ts
  - apps/host/scripts/stop.ts
  - apps/host/scripts/latch.ts
  - apps/host/scripts/desktop.ts
  - apps/host/scripts/desktop-release.ts
  - apps/host/scripts/bundled-node.ts
  - apps/host/scripts/source-cli-launcher.ts
  - apps/desktop/src/host.cjs
  - apps/desktop/src/lifecycle.cjs
  - apps/desktop/src/packaged.cjs
  - apps/desktop/src/folders.cjs
  - apps/desktop/src/files.cjs
  - apps/desktop/src/editors.cjs
  - native/macos
  - native/ios/Latch.xcodeproj
  - native/ios/App/PrivacyInfo.xcprivacy
  - native/ios/App/Latch.entitlements
  - native/android/app
  - native/android/core
---
# Host 进程、应用包与路径目录

本篇涵盖 Host 的单写者锁与生命周期、macOS / iOS / Android 应用包与本机确认组件身份、L1 / L3 会话信任级别，以及数据目录、多文件夹项目与会话文件检索的安全边界。

## Host 进程与数据目录

### host.json 与数据目录锁

- **`host.json` 与 `host.sock` 身份核验。** Host 启动就绪后原子写入 `<数据目录>/host.json`（版本 2，`0600`，记录 PID、`hostId`、实例 ID、`host.sock` 路径、回环与 HTTPS 监听地址及启动时间，不含任何凭据）；收到正常停止信号（SIGTERM / SIGINT / SIGHUP）退出时仅在文件仍记录本实例时删除，因未捕获异常或崩溃退出时保留原文件以便检测崩溃。`pnpm stop`、`pnpm latch`、桌面启动器与 Electron 主进程一律经 `host.sock` 请求 `host-info` 核对 PID、`hostId` 与实例 ID，绝不通过 HTTP 端口探测或凭未核验的 PID 发送信号。若遇到无法按版本 2 解析的旧 `host.json`，只要其中 PID 仍存活或读不出 PID，`pnpm start` 与离线命令均拒绝继续。
- **`host.lock` 单写者协作锁。** `<数据目录>/host.lock`（`0600`，记录 PID、实例 ID、角色 `host|cli` 与系统开机时间）保证同用户协作进程间单写者互斥，由 `pnpm start` 及 Host 停机时改写数据的 `pnpm latch` 子命令（`latch.ts` 的 `lockStopped`：离线登记、`provider set-key|confirm`、`presence`、`project`、`customization reset`）持有：
  - **无半写创建**：先写入并 fsync `.host-lock-<随机 ID>.new`，再硬链接至 `host.lock`（不支持硬链接的文件系统降级为 `O_EXCL | O_NOFOLLOW`，读到空文件时短暂重读）。
  - **存活与开机时间判定**：持有进程存活（`EPERM` 亦算存活）且写于本次开机（macOS 读 `kern.boottime`，Linux 读 `/proc/stat` `btime`，允许 30 秒误差）时锁有效，后来者返回 409 `data-dir-locked`；锁文件损坏、非普通文件或为符号链接时绝不猜测或盲删，返回 409 `data-dir-lock-invalid`。
  - **独占接管（`.host-lock-takeover`）**：旧进程已退出或锁写于上次开机前时，接管者先把只含自身标记的临时目录原子改名为 `.host-lock-takeover`，复核原锁仍过期且自身标记未超 10 秒后移开旧锁并建新锁，顺带清理超 30 秒的 `.host-lock-*` 残留。
- **`pnpm stop` 忙时保护。** 仅在经 `host.sock` 核对身份后才发 SIGTERM（失败以退出码 1 说明原因）；存在运行中或待审批会话时默认拒绝停止（须显式传 `--force`），支持 `--reason restart|update|shutdown` 预告停止原因，等 10 秒仍未退出时仅报告而不发 SIGKILL。

### 共享数据与独立开发

- **`--dev` 隔离配置。** 源码 `--dev` 由 `resolveDataDirectory` 在常规优先级前解析：数据、桌面与 Agent 目录切为同级 `dev/{host,desktop,agents}`，默认工作区与工作树切为 `~/Workspaces/Latch Dev/{workspace,worktrees}`（保留显式 `--workspace`），忽略 `HOST_ENV_NAMES` 与旧数据迁移，回环端口默认 `0`；`desktop:dev` 将 `--latch-user-data` 传给 Electron 隔离单实例锁与设备凭据，入口 HTML 响应注入 `data-latch-profile="dev"`。
- **数据写入格式护栏（`host-format.json`）。** `apps/host/src/data-format.ts` 记录最近成功启动的格式 `revision`及审计动作名集合 SHA-256。支持该检查的旧 Host（含离线命令）遇到更高 `revision` 时一律以 409 `host-format-newer` 拒绝打开（传 `--allow-data-upgrade` 也不放行降级）；源码版首次遇到已固定发布身份而无格式记录的旧目录或即将写入新格式时，启动器在停旧进程前提示确认（或单次传 `--allow-data-upgrade`，不记入 `desktop-launch.json`）。
  - 修订 2 增加聊天室远端派发与回复同步。修订 3 为 `agents/mentions.json` 的跨机聊天室投递记录增加 `roomId`。
  - 修订 4 为聊天室与消息的严格记录增加通知模式、`seenNotificationIds` 和 `mentionsUser`。
  - 修订 5 在飞书插件资产中区分 SSH 授权，并在审计中记录开启与关闭自动回复两种操作。
  - 修订 6 增加个人技能版本、使用记录与用户纠正意见。
  - 修订 7 保留项目历史身份，增加统筹交接、回答顺序、协作轮次与验收记录。
  - 修订 8 在会话消息严格 `fileRefs` 记录中支持目录引用标记 `directory: true`。
  - 修订 9 在 `agents/custom.json` 的个人主对话槽中记录换下的会话与待衔接来源。
  - 修订 10 在聊天室记录中保存问题提醒状态与收起范围，并支持忽略和恢复提醒的审计记录。
  - 修订 11 增加项目协作记录、交付证据与治理配置。
  - 修订 12 在聊天室的严格记录中增加「默认谁回应」`replies`。没有此字段的旧记录照常读取。
  - 修订 13 在交接记录中用 `direct` 标识由人直接发起的派活。
  - 修订 14 允许聊天室消息的 `plan.mode` 保存 `answer`，同时记录回答了哪个问题及由谁继续。旧消息无需改写。

### Host 的生命周期

- **首次打开与状态流。** 首次启动无向导：默认优先选用配好模型的内置 `standard`，否则按预设顺序选用首个就绪且自带模型的 Harness；`POST /providers` 保存最多 512 条设备绑定的创建回执供 `GET /providers/additions/:requestId` 幂等核对。事件流广播 `host-state`（`sleeping`、`awake` 后补 `refresh`、关闭前最后一帧 `stopping` 及默认 2–15 秒的 `retryAfter`）。有序停止时并发关闭各 Harness Driver、逐项限时执行，等超时步骤真实结束后补跑一次用量、轮次与待办落盘，确保停止返回后不再写数据目录（`pnpm start` 总时限 20 秒）。
- **桌面端主进程看管（`apps/desktop/src/lifecycle.cjs`）。** `POST /link/api/host/state` 仅在 `host.sock` 接受主进程与启动器上报（页面请求被代理拦为 403 `shell-managed`）：主进程监听 `powerMonitor` 报睡眠/唤醒、在系统注销/关机信号后 30 秒应用退出时停 Host（用户主动 ⌘Q 不停 Host），并上报主进程 `pid` 供「操控这台 Mac」拒绝指向 Latch 自身的操作。桌面启动器写 `0600` `desktop-launch.json`（环境含 `HOST_ENV_NAMES` 时 `launch: null` 不自动重启）：
  - **崩溃退避与无响应保护**：每 5 秒核对 `host.json` + `host.sock`；匹配启动记录的崩溃按 1→30 秒退避重启（10 分钟内第 5 次崩溃停试，启动失败时从 `host.log` 末尾 `O_NOFOLLOW` 读取 16 KiB 脱敏摘取最后 20 行诊断）；连续 3 次无响应仅释放电源锁并标未运行，不强杀可能繁忙的进程。
  - **构建变更平滑重启与复用提示**：代码构建号（`readCodeBuild`）变化且核验同一实例完全空闲（无运行/待批会话、无打开终端、无 `restartBlocked` 在途队列/确认/仓库操作/更新窗口）时，先报 `restart` 再 SIGTERM 重启；复用既有实例时，`--port 0`（自动端口）及与当前回环监听端口一致的 `--port` 视为已满足，其余未生效参数或环境设置按参数名（不含值）打印停止指引（源码版 `pnpm stop`、安装版 `latch stop`）并报 `launch-ignored` 供桌面提示一次。
  - **静态资源缓存与电源锁**：主进程按实例 ID 内存缓存至多 32 MB 无 Cookie 的 `immutable` 带哈希资源（重启期间转发失败静默回 502 `host-unavailable`）；接电源时有运行、待批或后台还有任务的会话即持 `prevent-app-suspension`，只剩后台命令时最多再持 2 小时；用电池时仅在运行中或后台还有任务时持有（单次最长 1 小时）。后台还有任务时拒绝「重新启动 Host」，只剩命令则不拒绝。仅打包后的 `Latch.app` 提供登录自启。
- **时间机器备份排除（`backup.ts`）。** 启动与替换新文件前通过 `/usr/bin/xattr` 直接写入 `com.apple.metadata:com_apple_backup_excludeItem`（不调阻塞守护进程的 `tmutil`），排除 `auth/`、`identity/`、`mcp/`、`native/`、`plugin-settings/`、`plugin-services/`、`providers.json`、`provider.json`、`settings.json`、改动快照目录及桌面端 `latch-devices/`；会话、审计、`policy.json` 与 `host.log` 照常进入备份。

### 应用包与命令行

- **macOS `Latch.app` 与内置/系统 Node 核验。** `pnpm package:desktop` 基于已构建的 `dist/web` 与满足 `MACOS_MINIMUM`（15.0）的 `dist/native` 打包，签名前关闭 Electron 的 `RunAsNode`、`NodeOptions` 与 `NodeCliInspect`，写入 `_latch._tcp` 与 `_ssh._tcp` 本地网络声明与麦克风权限并剔除摄像头/蓝牙权限。原生入口 `Contents/Resources/bin/latch` 优先使用同目录按 `bundled-node.ts` 固定 SHA-256 下载并重签为仅带 JIT 权限的官方 Node；缺失时仅在固定 Homebrew / fnm / nvm 安装根内校验真实路径、属主、写权限与 Mach-O 头后探测安全版本（绝不查工作目录或任意 `PATH`），始终首参带 `--disable-sigusr1`（源码构建的 `dist/bin/latch` 亦固定构建期 `realpath(process.execPath)` 并首参传 `--disable-sigusr1`）。设置页创建 `~/.local/bin/latch` 仅在本机真实手势下于本用户私有非链接目录独占建链，绝不改写 shell 配置文件。`--release` 由内向外以 Developer ID 加固签名、公证装订、编入 `update-source.cjs` 并将 `devMode` 置为不可覆盖的 `false`（该正式发布流水线尚未由所有者实际运行，asar 完整性校验仍待实现）。
- **本机确认组件身份固定与源码复用（`presence-identity.ts`）。**
  - 开发与 ad-hoc 构建使用 `cdhash` 模式；`--release` 构建将 Developer ID 证书类别、Team ID 与 `codes.latch.presence` 编译为不可由环境或 `policy.json` 覆盖的固定 requirement（`mode: 'identity'`）。首次固定及停机运行 `pnpm latch presence repin` 迁移均先写审计并与 `policy.json` 双向核验（单侧缺失或团队不符均拒绝）。
  - macOS 源码版仅在 `policy.json` 的 `identityHash`、审计链最近一条 `presence.helper.identity-pinned` 与源码 `RELEASE_TEAM` 三者完全一致时，可复用 `/Applications/Latch.app`（或 `~/Applications/Latch.app`）同一非链接 `dist/native` 内的启动器与确认组件。
  - 每次确认时，同团队签名的原生启动器（`codes.latch.presence-launch`）以 `POSIX_SPAWN_START_SUSPENDED` 挂起创建子进程，调用 `Security.framework` 对实际子进程完成动态 requirement 校验后才恢复执行（消除 helper 检查后至恢复前的替换竞态；同用户改写 Host 或启动器自身仍不在边界内）。
- **iOS 与 Android 应用包。** iOS（`native/ios/Latch.xcodeproj`，`codes.latch.ios` 及 `codes.latch.ios.questions` WidgetKit 扩展，共享 `group.codes.latch.ios` 仅读额度副本）在 `PrivacyInfo.xcprivacy` 声明零跟踪与 `CA92.1` / `C617.1` 理由。Android（`native/android/` 纯 Kotlin + Compose，分 `:core`、`:testkit` 与 `:app`）的 `product` 变体（`codes.latch.android`）启用 `FLAG_SECURE`、`AndroidKeyStore` 不可导出硬件设备密钥、`BiometricPrompt` 与 Keystore AES-256-GCM 本地 Vault 加密；模拟器验收代码严格隔离在 `screens` 变体目录内。

## 会话级别与审批风险

| Harness 类别 | 信任级别 | 把关方 | 设备权限要求 |
| --- | --- | --- | --- |
| 内置 `standard` | L1：逐项分级 | Host 按 `classifyStandardCall` 对每个工具调用分级（R0/R1/R2），按会话权限档位裁决 | `run` 发起与输入，`approve:standard` 批 R1，`approve:elevated` 批 R2，`view` 拒绝与取消；切更宽档位须持该档代答权限 |
| ACP Agent、插件 Harness | L3：完全访问 | 无 OS 沙箱（Agent 自身询问仅作提示） | `run` 发起、输入、放宽模式与允许询问，`view` 拒绝与取消 |

所有已登记设备与本机桌面端适用同一套 `scope` 规则；Standard 工具风险分级细节见 [风险分级与审批](../plugins/capabilities-and-services.md#风险分级与审批)。

## 路径与项目目录

### 核心路径解析与一次性迁移

| 路径类别 | 解析优先级与安全约束 |
| --- | --- |
| 数据目录 | `--data-dir` → `LATCH_DATA_DIR` → 源码目录已存在的 `.runtime`（安装包忽略）→ macOS `~/.latch/host`（Linux `${XDG_DATA_HOME:-~/.local/share}/latch/host`，Windows `%APPDATA%\Latch\Host`）。须为当前用户真实目录（非链接），自动收紧为 `0700`（否则 500 `data-dir-insecure`）。 |
| 启动目录 | `--workspace` → `LATCH_WORKSPACE` → 数据目录内已有 `workspace` → 自动选择不与 `latchCodeRoot()` 重叠的 `~/Workspaces/Latch/workspace`（冲突时试 `Latch Files/workspace`，仍重叠则报错要求显式 `--workspace`），不存在时以 `0700` 创建。 |
| 工作树与 Agent 目录 | 工作树：`LATCH_WORKTREES_DIR` → 启动目录同级 `worktrees`。Agent 安装目录（仅作重叠保护检查）：`LATCH_AGENTS_DIR` → 平台应用支持目录下的 `Latch/Agents`。 |
| 运行目录 | `DARWIN_USER_TEMP_DIR` / `TMPDIR` / `XDG_RUNTIME_DIR` / `/tmp/latch-<uid>` 下的 `latch-<hostId8>/`（放 `host.sock` 与临时目录）：自身与父目录须为本用户真实目录且无组/他人权限位，`host.sock` 路径 ≤ 103 字节（否则 500 `runtime-dir-insecure` / `runtime-dir-too-long`）。 |

- **macOS 默认数据目录一次性同盘迁移（`data-home.ts`）。** 仅在启动 Host 入口检测旧默认位置 `~/Library/Application Support/Latch/Host`：确认无活跃 Host、持原目录锁且新旧同卷后，原子改名至 `0700` `~/.latch/host` 并在原处留下普通占位文件阻止旧版误建空数据与新身份；两处均有数据（409 `data-dir-both`）、在运行（`data-dir-move-busy`）、跨卷（`data-dir-move-volume`）或为符号链接时拒绝覆盖。路径比较统一剥离 macOS 别名前缀（`/System/Volumes/Data` 等）、做 NFC/小写归一化并同时比对 `dev:ino`。

### 项目与文件夹规则

- **项目 ID 不再分配给新项目。** 移除时，Host 和离线 CLI 通过同一笔 `settings.json` 原子写入把旧 ID 加入 `retiredWorkspaces`。审计失败时也记录。添加、克隆和从会话保存项目时，还排除审计中出现过的添加与移除 ID，兼容已有历史。原项目文件、会话、统筹记录和改动快照保留，项目移除后不再从工作台提供原统筹和记忆。再添加相同目录也分配新 ID，不能沿用旧请求、派发、置顶或定时关联。
- **历史会话打开文件。** 移除时能够核对目录的，另存名称及有序目录身份（实际路径、设备号、inode 与创建时间）的摘要。只有重新登记的名称和全部目录身份仍一致时，原普通会话才可按原根目录重新解析文件，重新核对设备权限和引用范围。文件句柄必须重取，不能从旧会话编辑或恢复执行。更换文件夹、工作树、统筹或私有会话不能用这个途径恢复。

项目（`settings.json` 的 `workspaces`，最多 100 个）含名称与 1–8 个有序文件夹（首项为主文件夹与新会话 `cwd`，镜像存于 `path`，不一致则标 `invalid` 停用；`default` 启动目录单列且不可增改删 409 `workspace-default`）。添加文件夹或克隆建项目等同授权，**仅限本机进行**：桌面端主进程经 `host.sock` + `admin` 取 `POST /folder-grants` nonce 并用设备私钥签名提交；离线 `pnpm latch project` 持 `host.lock` 读 `0600` `project-context.json` 核验。每个候选文件夹按固定规则检查（`paths.ts` 的 `checkFolderCandidate`，实际执行时第 8、9 项排在第 2 项前）：

| 编号 | 检查条件 | 拒绝码或处理结果 |
| --- | --- | --- |
| 1 | 非绝对路径、含 NUL、超 4096 字节、不存在或非目录 | 400 `workspace-invalid`；因权限不可读报 409 `workspace-permission` |
| 2 | 与数据目录、Agent 安装目录、运行目录或新旧绑定的 Harness 账号目录重叠 | 409 `workspace-overlap` |
| 3 | 恰好等于用户主目录 | 409 `workspace-overlap` |
| 4 | 与 `~/.ssh` 等 `DENY_READ_HOME_PATHS`、登录自启动目录重叠，含 TLS 私钥，或触及 macOS 别名根 | 409 `workspace-overlap` |
| 5 | 包含主目录，或与主目录下隐藏条目、`.config`、`.local`、`bin`、（macOS）`Library` 重叠 | 409 `workspace-overlap` |
| 6 | 与 Latch 程序目录（`latchCodeRoot()`）重叠 | 允许加入，标记 `codeRoot: true`（内置写入仍逐次 R2，手动编辑需 `approve:elevated`） |
| 7 | 路径段经 NFKC、去可忽略码点与尾点/空格折叠后命中 `.git`、`.github/workflows` 等 `PROTECTED_COMPONENTS` | 409 `workspace-overlap` |
| 8 | 新加入路径或真实路径含控制字符、行/段分隔符、双向控制符或零宽字符 | 400 `workspace-folder-unprintable` |
| 9 | 新加入真实路径含 `,`、`*` 或 `?`（防外部 CLI 拆分或通配展开） | 400 `workspace-folder-chars` |
| 10 | 加入或新建会话时 Host 无法打开目录（如 macOS TCC 权限拦截） | 409 `workspace-permission` |

- **项目内约束与整体可用性。** 项目内空文件夹报 `workspace-last-folder`、超 8 个报 `workspace-folder-limit`、相互包含报 `workspace-folder-overlap`、主文件夹重复报 `workspace-exists`；已存文件夹若变为需经符号链接到达则按缺失处理。任一文件夹不可用即整项目停用（首次转不可用写 `workspace.disabled`，新建会话拒 409 `workspace-disabled`，恢复原真实路径后自动恢复），避免 L3 会话所见目录集被静默缩水。

### 会话与项目、自有文件夹与禁止路径

- **创建冻结与多文件夹下发。** `POST /tasks` 校验 `HarnessInfo.projectFolders.max`（超限 409 `harness-folder-limit`），将文件夹集合计入 L3 启动审计指纹（仅声明 `projectFolders: 'all'` 的驱动收到全部文件夹与 `projects()` 复核钩子，其余只收主文件夹 `cwd`）。运行或待批会话占用的文件夹禁止移除（409 `workspace-in-use`）；文件夹后续被移出或替换时续聊返回 409 `workspace-changed`。
- **限定工作树范围。** 多文件夹项目可在各仓库当前提交上建立所选工作树。Host 按登记顺序筛选，第一项为默认启动目录，另指定的启动目录也须勾选。文件夹上限按本次选择计。发送时仍复核项目可用性和全部目录的嵌套、同仓关系，仅对所选仓库运行工作树预检的 Git 命令。只有被选中的独立 Git 根目录进入会话、快照与文件监听，单选也保留文件夹 ID 和工作树组标记。原项目文件夹、同仓别名及非 Git 目录不会补入。
- **会话自有文件夹与启动目录分级。** 未指定 `--workspace` 时（`catalog.sessionFolders`），无项目的 Agent 模式新会话在启动目录下按 `(deviceId, requestId)` 幂等创建 `0700` `<yyyymmdd>-<4 位十六进制>` 目录（记入 `session-folders.json`，建成后永不自动删除，桌面端可经 `via: 'session'` 存为新项目）。macOS 因 APFS 重启可能改变 `st_dev`，在 `session-folders.json`、`general-home.json`（含通用旧家经 `latch-home` 同卷按描述符独占迁移记录）与托管账号目录中持久校验 `VolumeUUID` + 三层 inode。`classifyDefaultWorkspace` 将位于数据目录内的启动目录限制为仅内置 Harness 可用（ACP 拒 409 `workspace-inside-data`），命中 `sensitive` 重叠时拒绝启动 Host。
- **工作区工具禁止路径。** 内置文件工具严禁读写或列出 `PRIVATE_ENTRIES`（及 `TRANSIENT_PREFIXES`）、运行目录、Agent 安装目录、TLS 私钥与 `DENY_READ_HOME_PATHS`；写入 `isProtectedWorkspacePath`（`.git`、`.github/workflows`、`.env*`、`.pth`）、程序目录或项目外路径一律升为 R2。

### 会话文件

- **内部文件、外部提及路径与本机编辑器。** 读取需 `view`（`work` 设备仅限打开会话提及路径，目录枚举与搜索需 `files` 或 `all`）。消息中以绝对路径、`~/` 或 `file:` 写出的会话目录外普通文件（上限 2,000 条，满后倒序扫描最多 4,194,304 UTF-16 码元复核）以单文件根 `outside-<hash>` 绑定真实路径与 `dev:ino` 只读打开：末段禁符号链接，严禁触碰数据/运行/程序目录、`CREDENTIAL_HOME_PATHS`、秘密文件、`~/.claude.json` 及 `CLI_FILE_HOMES`（`~/.codex`、`~/.claude` 等）下的登录凭据与数据库文件。访达显示、快速查看与白名单编辑器打开（`apps/desktop/src/editors.cjs`，仅在 `/Applications`、`~/Applications` 与 JetBrains Toolbox 核验 `CFBundleIdentifier`，需 1 秒内真实手势，先写 `file.editor` 审计，拒秘密文件、`.code-workspace` 等工程定义及 Xcode `Package.swift` / JetBrains Gradle 与 POM 文件，处理含 `:` 文件名防行号注入，以 `/usr/bin/open -a` 无 shell 启动）仅限本机 `host.sock`。
- **共享 8ms 时钟的有界搜索（`files/search.ts`、`grep.ts`、`gitignore.ts`、`loop-turn.ts`）。** 输入框文件名搜索采用浅层优先加后台全项目扫描（`@` 显式传 `directories: true` 时同步索引非敏感子目录并支持按目录前缀与多根 `root:dir/` 逐层下钻，默认不带该参数保持纯文件列表；macOS 每根单递归监视器，其他系统每根 ≤ 32 / 全局 ≤ 256 个监视器，分页游标在内存绑定设备与目录身份保留 60 秒）。全文搜索不建索引、不调外部程序，仅做转义字面量线性扫描（上限 3 秒、5 万目录项、5,000 文件、64 MiB、单文件 1 MiB、500 行结果，跳过疑似密钥文件，计入远程设备每分钟读取额度并按 15 分钟窗口合并记 `file.view`）。所有遍历与单遍编译的 `.gitignore` 匹配共用 1ms 心跳时钟，实际同步占用满 8ms 即经定时器让出事件循环，被截断或不完整层的 `.gitignore` 条目一律保守按「已忽略」跳过并提示「N 项未核对」；本机与远程分设独立并发槽，已超时未退出的文件操作达 2 个时拒 429，单次搜索硬超时 10 秒返回 503 `file-grep-timeout` 防挂载点挂死。
- **脱敏诊断导出（`POST /link/api/diagnostics`）。** 仅限 `host.sock`（CLI 新建 `0600` 文件或桌面主进程保存面板，设备需 `admin`），先写 `diagnostics.exported` 审计。输出固定字段的版本、各 Harness 计数器、策略条数、最近 400 个分类诊断事件与 `NativeCloseLog`（最近 200 条手机连接按 `window-expired`、`window-replaced`、`idle-timeout`、`superseded`、`revoked`、`peer-closed` 等固定原因的关闭统计），隐去自定义 Harness ID、设备/项目/会话名、路径与已知秘密，绝不含对话、文件内容、记忆或凭据。
