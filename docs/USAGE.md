---
description: 使用 Latch：要求、安装 Harness、安装与首次运行、桌面端、模型服务、手机与其他电脑接入、启动参数与环境变量、pnpm latch 命令、数据与工作区、停止 Host、平台限制与安全边界。
sources:
  - package.json
  - apps/host/scripts/start.ts
  - apps/host/scripts/desktop.ts
  - apps/host/scripts/stop.ts
  - apps/host/scripts/latch.ts
  - apps/host/scripts/package-desktop.ts
  - apps/host/src/config.ts
  - apps/host/src/paths.ts
  - apps/web/src/plugin-marketplace
  - packages/protocol/src/agent-presets.ts
  - .env.example
---
# 使用说明

Latch 在你的电脑上运行一个 Host。Host 持有会话、执行权限、密钥、设备登记与审计；Latch 桌面端、这台电脑上的浏览器和手机连接同一个 Host，看同一份进度、批准同一个操作、取消同一个任务。关闭页面不会取消任务，断线后从 Host 的状态恢复。

每个会话组合三样东西：

- **Harness**：你本机已安装的 Agent（见「先装好一个 Harness」），或 Latch 内置的执行循环（ID `standard`）。
- **模型**：Harness 自己登录的模型，或你在 Latch 里添加的模型服务（Chat Completions、Responses 或 Anthropic Messages 协议）。
- **项目**：一个或多个文件夹，第一个是主文件夹。

## 要求

下载的 Mac 应用只要求 Apple 芯片与 macOS 15 及以上，自带 Node.js 与原生组件；下表的 Node.js、pnpm、Xcode 与 Go 只在从源码运行时需要。

| 项目 | 要求 |
| --- | --- |
| 系统 | macOS（完整功能）；Linux 可完整运行 Host、经 SSH 接入桌面端并用 `latch confirm` 完成本机确认；Windows 不能运行 Host（见「平台限制与尚未实现」） |
| Node.js | 24.22.1（`.node-version`）；也接受 22.x ≥ 22.23.4 与 ≥ 26.12.1，其他版本被 `engines` 拒绝 |
| pnpm | 11.28.6（`packageManager` 固定） |
| 本机确认组件 | macOS 上需要 Xcode 命令行工具（`xcode-select --install`），用 `swiftc` 构建；Linux 默认使用 `latch confirm` 命令行本机确认 |
| 原生连接组件 | Go 1.26.10（`.go-version`），只在构建时使用；`LATCH_RELAY_GO` 指定编译器。接受的版本见 [TESTING.md](TESTING.md) |
| 其他设备（手机、另一台电脑）接入 | 桌面端经 SSH 添加 Linux/macOS 电脑无需 HTTPS 证书（未配置或不可达时自动走托管 SSH 隧道）；网页与非 SSH 桌面链接需要你自己提供的 HTTPS 证书（例如 Tailscale 的 `tailscale cert`） |

## 先装好一个 Harness

Latch 不下载、不安装 Agent，也不代为登录。在运行 Host 的电脑上装好并按它自己的方式登录其中一个，新会话就能选它：

| Harness | 安装 | Latch 运行的命令 | 许可证 |
| --- | --- | --- | --- |
| [Codex](https://github.com/openai/codex) | `npm i -g @openai/codex` | `codex app-server`（只装了 `codex-acp` 时经它） | Apache-2.0 |
| [Claude Agent](https://code.claude.com/docs/en/setup) | `curl -fsSL https://claude.ai/install.sh \| bash`（或 `brew install --cask claude-code`） | `claude`，经官方 Claude Agent SDK，用它已有的登录（2.1.322 起；只装了 `claude-agent-acp` 时经它） | Claude Code 专有；SDK 按 Anthropic 商业条款 |
| [pi](https://github.com/earendil-works/pi) | `npm i -g @earendil-works/pi-coding-agent` | `pi --mode rpc` | MIT |
| [OpenCode](https://github.com/anomalyco/opencode) | `npm i -g @opencode/cli` | `opencode serve`（2.2.6 起，只听本机回环；更早的版本经 `opencode acp`） | MIT |
| [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) | `npm i -g @deepseek-ai/dsh` | `dsh --profile acp` | MIT |
| [Qwen Code](https://github.com/QwenLM/qwen-code) | `npm i -g @qwen-code/qwen-code` | `qwen --acp` | Apache-2.0 |
| [goose](https://github.com/block/goose) | `brew install block-goose-cli` | `goose acp` | Apache-2.0 |
| [Cursor](https://cursor.com/docs/cli/acp) | 见链接 | `cursor-agent acp`；定义在这台 Mac 上带 `CURSOR_API_KEY` 时改用官方 SDK `@cursor/sdk`，不逐次询问 | 专有（Cursor 服务条款） |
| [Antigravity](https://antigravity.google/download) | `curl -fsSL https://antigravity.google/cli/install.sh \| bash` | `agy acp …` | 专有（Google Antigravity 条款） |
| [Grok Build](https://docs.x.ai/build) | `npm i -g @xai-official/grok` | `grok … agent stdio` | Grok Build 发布版条款；开源源码 Apache-2.0 |
| [GitHub Copilot](https://docs.github.com/en/copilot/how-tos/set-up/install-copilot-cli) | `npm install -g @github/copilot` | `copilot … --acp --stdio`（ACP 是公开预览） | 专有（GitHub Copilot CLI License） |
| [Kimi Code](https://github.com/MoonshotAI/kimi-code) | `curl -fsSL https://code.kimi.com/kimi-code/install.sh \| bash` | `kimi acp` | MIT |
| [Kiro](https://kiro.dev/docs/cli/acp/) | `curl -fsSL https://cli.kiro.dev/install \| bash` | `kiro-cli acp` | 专有（Kiro 服务条款） |
| [Kilo](https://github.com/Kilo-Org/kilocode) | `curl -fsSL https://kilo.ai/cli/install \| bash` | `kilo acp` | MIT |
| [Cline](https://cline.bot/cli) | `npm install -g cline` | `cline --acp` | Apache-2.0 |
| [Auggie](https://github.com/augmentcode/auggie) | `npm install -g @augmentcode/auggie` | `auggie --acp` | 专有（Augment Code 服务条款） |
| [Factory Droid](https://factory.ai/product/cli) | `curl -fsSL https://app.factory.ai/cli \| sh` | `droid exec --output-format acp` | 专有（Factory AI 服务条款） |
| [Devin](https://docs.devin.ai/cli) | `curl -fsSL https://cli.devin.ai/install.sh \| bash` | `devin acp` | 专有（Cognition 平台服务条款） |
| [CodeBuddy](https://www.codebuddy.cn/cli/) | `npm install -g @tencent-ai/codebuddy-code` | `codebuddy --acp` | 专有（腾讯云 CodeBuddy 协议） |
| [Hermes](https://github.com/NousResearch/hermes-agent) | `curl -fsSL https://hermes-agent.nousresearch.com/install.sh \| bash` | `hermes acp` | MIT |
| [MiMo Code](https://github.com/XiaomiMiMo/MiMo-Code) | `curl -fsSL https://mimo.xiaomi.com/install \| bash` | `mimo acp` | MIT |
| [Qoder CLI](https://qoder.com) | `npm install -g @qoder-ai/qodercli` | `qodercli --acp` | 专有（Qoder 服务协议） |
| [OMP](https://github.com/can1357/oh-my-pi) | `curl -fsSL https://omp.sh/install \| sh` | `omp acp` | MIT |
| [Mistral Vibe](https://github.com/mistralai/mistral-vibe) | `curl -LsSf https://mistral.ai/vibe/install.sh \| bash` | `vibe-acp` | Apache-2.0 |

- 每个预设的最低版本、登录命令、权限模式与已知限制见 [HARNESSES.md](HARNESSES.md)。预设定义在 `packages/protocol/src/agent-presets.ts`。
- 若用 pi 官方安装器安装，运行 `pi update --self` 更新这份安装，然后在「设置 › Harness › pi」按「重新检测」。[Pi 命令行文档](https://docs.pi.dev/latest/cli#update-pi-or-packages)
- 在这台 Mac 的「设置 › Harness › 账号」添加工作和个人账号。新对话可按账号选模型，iPhone 和 iPad 也能使用。每条对话保留自己的账号，「额度与用量」显示各账号报告的额度；账号在限流且持有可用重置卡时（如 Codex），可直接从「额度与用量」或输入框限流提示中使用「使用重置卡」重置窗口。Cursor 使用各自的 API 密钥，Antigravity 的额外实例使用 Gemini Enterprise ADC。见[各 Harness 的账号设置](HARNESSES.md#同一个-harness-的多个账号)。

  添加 Codex 账号时起名，并选「共用会话记录」（与默认 Codex 看到同一批会话，对话中途可直接换号）或「完全独立」。点「添加并登录」，Latch 在数据目录旁新建这个账号的文件夹，在本机确认后打开 Codex 的登录。已经给账号单独配置过文件夹的人，点「使用已有目录…」，再点「选择文件夹…」选原来的文件夹。Claude 账号同样起名并选择；Latch 新建文件夹后，在账号详情复制它的路径，用官方 Claude CLI 在那里登录。若还没安装 Codex，先在 Harness 设置的「可以安装」里查看安装方式，安装后点「重新检测」。

  平时在终端直接使用 Codex 的人，可以继续用默认 Codex。

  从 Latch 移除账号时默认保留它的文件夹。Latch 新建的文件夹可勾选一并删除；共用会话记录的账号只删它自己的登录，会话历史和配置留在默认 Codex 中。人自己选的文件夹从不删除。

- 自定义命令在「设置 → Harness」填写。新增 Harness 或改它的命令、参数、环境变量要在这台 Mac 上确认一次，因为它决定运行哪个程序。
- 这些 Agent 是与 Host 同权限运行的本机代码，Latch 不给它们加操作系统沙箱（见「安全边界」）。
- Latch 内置的 Harness 没有自己的登录，要先添加一个模型服务（见「模型服务」）。

## 安装与首次运行

**下载的 Mac 应用**：[下载 `Latch-arm64.dmg`](https://github.com/latch-code/latch/releases/latest/download/Latch-arm64.dmg)（或从 [Releases](https://github.com/latch-code/latch/releases) 选版本），把 Latch 拖入「应用程序」后打开。应用自动启动自带的 Host，数据在 `~/.latch/host`。

- 本文的 `pnpm latch <命令>` 与 `pnpm stop` 在应用里是 `latch <命令>` 与 `latch stop`：先在「设置 › 通用 › 命令行」点「链接 latch」，它在 `~/.local/bin` 创建链接，不修改 shell 配置。
- 这台 Mac 之前从源码运行过 Latch 时，两者共用 `~/.latch/host`，本机确认要迁移一次：在仓库里 `pnpm stop`，运行 `/Applications/Latch.app/Contents/Resources/bin/latch presence repin`，再打开应用。

**从源码**：在仓库根目录安装、构建，然后从终端启动桌面端。

```sh
pnpm install
pnpm build
pnpm desktop
```

- **用 iPhone 或 iPad 连这台 Mac**：在桌面端的「设置 › 设备」点「显示二维码」，用手机上的 Latch 扫码，再在 Mac 上确认。[同一网络怎样判断](RELAY.md#同一网络怎样判断)
- 只使用浏览器时，运行 `pnpm start`，再运行 `pnpm latch device invite --loopback` 并打开给出的链接。
- `pnpm start` 打印 `http://h-<hostId>.localhost:4317/link/` 形式的地址。每台 Host 用自己的 `h-<hostId>.localhost`，不同 Host 的 Cookie 因此互不混用。
- **只有桌面端算这台电脑。** 回环端口可能被隧道或端口转发连到别处，所以这台电脑上的浏览器与手机一样是远程设备，连接前要一次性邀请：`pnpm latch device invite --loopback`（10 分钟内有效、只能用一次）。
- **连接要在电脑上确认。** 这台 Host 还没有任何设备时，桌面端的第一次连接不需要确认；之后每台设备连接，电脑上都弹出 Touch ID 表单（或登录密码），写着设备的名称。只在你正在连接这台设备时确认。
- 设备凭据每 24 小时自动续期，从连接起 30 天后失效，届时重新连接。
- **不配置模型体验流程：** `pnpm start:demo` 或 `pnpm desktop -- --demo` 使用显式启用的演示模型，界面会标注；文件工具真实执行。真实模型服务失败时报错，不会回退到演示模型。

**本机确认组件**（`dist/native/latch-presence`）：

- 源码版在新目录使用开发确认组件。`pnpm build` 构建它并做 ad-hoc 签名，也可单独运行 `pnpm build:presence`。`pnpm start` 发现它缺失时会尝试构建，需要 Xcode 命令行工具。
- 开发组件按 CDHash 固定。重建使签名变化后，停止对应的 Host，运行 `pnpm latch presence repin`，再启动。独立开发环境使用 `pnpm latch --dev presence repin`。已固定发布身份的目录见下文。
- 本机 ad-hoc 签名应用沿用上述 CDHash 固定。发布身份构建通过 `--presence-team <公开 Apple Team ID>` 将 Developer ID、团队与 `codes.latch.presence` 要求编入 Host 与启动器；它不会调用钥匙串或代签名，所有者签名完成前确认功能拒绝运行。已有 CDHash 数据目录须在 Host 停止后显式运行 `latch presence repin` 迁移，先写审计；同身份的后续更新不需要重新固定。身份模式不会回退到开发组件。
- `pnpm latch presence status` 查看当前 Host 的状态。`pnpm latch presence test` 用本次命令所属的构建显示一个设备登记示例，不会真的登记设备。Host 正在运行时，这两条命令检查的构建可能不同。

**本机确认不可用时**（macOS 未构建确认组件，或策略中显式停用了本机确认）用离线连接码连接桌面端：停止 Host，运行 `pnpm latch device enroll --offline`，再运行 `pnpm desktop`，在桌面端的连接页填写这个码。码 15 分钟内有效、只能用一次，只有桌面端接受；它依赖此刻本机没有恶意的同用户进程。Linux 默认启用命令行本机确认：当页面或新设备等待确认时，在独立的系统或 SSH 交互终端运行 `pnpm latch confirm`（旧数据目录可在 Host 停止后运行 `pnpm latch presence enable` 开启）。

**连上之后哪些事还要确认。** 信任在连接设备时建立一次：连上的设备凭自己的权限范围工作，开始会话、放宽权限模式、批准操作都不再确认，只留审计记录。仍要在这台电脑上确认的只有：连接新设备与为设备增加权限，第一次使用一个自定义或本机模型服务地址、按自填的地址查找插件 Git 仓库、配置自定义插件 npm 源与放行出站地址，应用含代码的插件、更宽的页面能力或放宽第三方插件工具的信任级别（「设置 › 插件 › 工具权限」），以及新增或放宽本机程序（MCP 服务器、Harness 命令）。完全访问（L3）会话活跃时，桌面端本机确认会附带警告并升级确认。代价是：拿着已解锁手机的人可以操作这台电脑上的 Agent，直到你移除这台设备。

## 语音输入

在聊天输入框旁点麦克风，首次使用时按系统提示允许麦克风；部分系统还会请求语音识别权限。在 Mac 上拒绝过的话，输入框下方的提示带「打开系统设置」，直接打开被拒绝的那一项，在列表里打开 Latch 后再点麦克风。点一下开始，再点「完成」把文字放进草稿，也可以按住说话，松开完成。收音时，输入框下方显示「听写中」和时间。点「取消」会丢弃这次听写，保留原稿。Agent 仍在工作时，「停止运行」只控制 Agent。完成后可以先改正文件名、分支名或命令，再按平时的方式发送。

Mac 桌面端的主窗口和 iPhone、iPad 使用 Apple 的本机识别和系统输入设备。主窗口切到其他电脑后同样可用，录音不离开这台 Mac；另一台电脑的单独窗口里使用系统键盘听写。可以选跟随系统、普通话或英语。Mac 用其他麦克风时，在系统设置的「声音 › 输入」选择。桌面端在麦克风上右击可以改听写语言，iPhone 和 iPad 可在输入框的「＋」或设置中选择。网页版需要浏览器支持所选语言的离线识别。首次使用可按提示下载语言包，完成后再点麦克风。没有离线识别能力时，仍可在输入框里用系统键盘听写。

源码版 Latch 在桌面窗口开着时更新，输入框可能已经显示麦克风，桌面进程却仍在运行旧版。看到提示后，用 ⌘Q 完全退出 Latch，再从仓库运行 `pnpm desktop`，让桌面进程载入听写功能。

## 正式版与源码版一起使用

| 要做的事 | 在构建过的源码目录里运行 |
| --- | --- |
| 保留正式版，另开开发窗口 | `pnpm desktop:dev` |
| 只启动独立的开发服务 | `pnpm start -- --dev` |
| 查看开发服务、检查它的本机确认 | `pnpm latch --dev status`、`pnpm latch --dev presence status` |
| 停止独立开发服务 | `pnpm stop -- --dev` |
| 使用日常数据 | `pnpm desktop`。同一数据目录同时只能运行一个 Host |

**独立开发。** 窗口标题带 `[Dev]`，设置 › 关于显示「独立开发环境」。macOS 上会话和配置在 `~/.latch/dev/host`，桌面偏好和设备凭据在 `~/.latch/dev/desktop`，Agent 安装目录在 `~/.latch/dev/agents`，工作区和工作树在 `~/Workspaces/Latch Dev/` 下。再次打开会保留这些数据。没有从日常环境复制或同步密钥、设备和会话。独立桌面配置不读取默认 SSH 主机列表。

开发环境忽略 `LATCH_DATA_DIR` 等 Host 环境配置和旧的 `.runtime`，默认使用随机回环端口。需要自选项目时可以用 `pnpm desktop:dev -- --workspace <目录>`。用 `--data-dir` 自选其他数据目录时去掉 `--dev`。Agent 和插件仍以你的账户运行，外部 CLI 配置和可导入的中继文件仍可能共用。显式打开同一项目时改动的是同一份文件。两个源码进程也会共用当前仓库的构建产物。

**使用日常数据。** 已有 Host 时，启动器复用它。终端提示「正式版 Host」或「另一构建」表示当前仓库的 Host 没有启动。要切换，先完成会话、排队消息、终端和待确认的操作，用 ⌘Q 退出原桌面进程，核对 `pnpm latch status` 显示的目录，停止对应 Host。关闭窗口不会停止 Host。建议先备份完整数据目录，再运行 `pnpm desktop`。切回应用前也要退出源码窗口并停止同一目录的 Host。

源码版在发布目录首次遇到未知或不同的写入格式时会询问一次。拒绝会保留现有数据，可以另开独立开发窗口。同一格式日常重建不会重复询问。非交互启动只在明确接受回退风险后使用 `pnpm desktop -- --allow-data-upgrade` 或 `pnpm start -- --allow-data-upgrade`。旧版可能不认识新审计记录或存储格式，即使应用版本号相同也可能无法启动。此时请使用能读取这些数据的版本，或恢复升级前的完整备份。不要移走或删除审计文件。

**本机确认。** 已固定官方发布身份时，源码版自动核验并使用「应用程序」中的正式版 Latch.app，无需本地签名证书或重新固定。设置 › 关于和 `pnpm latch presence status` 会标明复用。找不到应用时安装到 `/Applications` 或 `~/Applications` 后重试。服务重新核验通过后会通知页面恢复可用的操作。如果正式版无法核对新表单，更新应用或用独立开发环境测试。开发构建不能把发布身份改回 CDHash。只有身份记录确实需要修复时，才在停止 Host 后用原发布者的已签名命令 `latch presence repin` 核对并修复。

## 桌面端

在网页或桌面端用「＋」选附件，也可以把文件拖入输入框。支持文件的 Agent 每条消息可收 8 个附件。电脑端不设固定的单文件大小上限。超过 50 MB 会分片上传，中断后保留当前草稿并点「重试上传」即可续传。移除附件或关闭页面后需要重新选择文件。

录屏等大文件会保存在运行 Agent 的电脑上，需给附件和 Agent 副本留出磁盘空间。Agent 会拿到副本路径，能否读取视频取决于它的权限和工具。iPhone 和 iPad 发送时每个附件最多 50 MB，查看更大的附件时只显示名称、类型和大小。

会话运行中，输入框按钮显示当前默认动作。要让回车把消息留到下一轮，在「设置 › 通用 › 运行中默认发送方式」选「排队」。选「立即发送」会将消息追加到支持它的当前轮次。两种动作都可用时，悬停在按钮上可看到各自的快捷键，也可以只为这条消息改选。在「设置 › 快捷键」可分别改绑「立即发送」和「排队发送」。已排队的消息也可以改为引导。在「接下来」点那条消息旁的「引导」，当前 Agent 就会收到补充，其他消息继续排队。内置 Harness 会在下一步读这段文字，已经开始的工具调用会先完成。当前轮次无法接收的消息留在队列。iPhone 和 iPad 外接键盘用 ⌘Enter 执行本机默认动作，两种方式都可用时也可按 ⌘⇧Enter 改选。

要给排队的消息补附件，在网页或桌面端点「接下来」里那条消息的「编辑」，在输入框里点「＋」选文件，再点「保存」。

在仓库根目录完成构建后，用 `pnpm desktop` 打开源码版桌面端。

- 为解析出的数据目录在后台启动 Host（日志在 `<数据目录>/host.log`），或复用已在运行的 Host。复用时本次的启动参数与模型环境变量不生效；参数与启动这个 Host 时不同，或环境里有 Host 设置时，终端打印一行，按名称列出没有应用的参数，窗口里也提示一次：要改启动配置，先 `pnpm stop`。
- 还没有构建（缺 `dist/start.js` 或 `dist/web`）时提示先运行 `pnpm build`。等待 Host 启动时每 5 秒打印一行；启动失败时列出这次 `host.log` 的最后 20 行（已遮盖秘密）。
- 重新 `pnpm build` 后，启动器只重启能核对为本仓库启动且空闲的 Host。会话、审批、终端、排队消息或在途操作未结束时，先保留原服务。结束后在窗口里点「重启 Latch」。
- 只经 `<数据目录>/host.json` 与 `host.sock` 找到并核对 Host，不做网络探测。页面的请求由 Electron 主进程经 `host.sock` 转发，页面接触不到设备密钥与凭据。
- 设备密钥与凭据用系统安全存储加密，保存在桌面端数据目录（macOS 为 `~/Library/Application Support/Latch/Desktop/`）的 `latch-devices/<hostId>.json`。没有可用的安全存储时桌面端拒绝启动，并说明这台电脑上的做法。启动失败页可「重试」「打开日志」或「复制诊断」（只含原因码、版本与系统）。
- 上面列出的本机确认只能从这台电脑的桌面端发起。模型密钥、模型服务地址的确认与添加项目另可在 Host 停止时用 `pnpm latch` 完成。
- 关闭窗口不会停止 Host，用 `pnpm stop` 停止。
- 自动更新只在已打包且已签名的应用里工作，源码运行时不提供。

**把手动委托交给另一台工作电脑。** 在桌面端的「设置 › 电脑」添加 Linux 服务器或已运行 Latch 的另一台 Mac（经 SSH 免证书一键配对，或经 HTTPS 链接完成登记）。创建助手时，或在已有助手的「资料 › 设置 › 电脑、通知与导出」里，点「工作电脑」，先选电脑，再在系统菜单中选那台电脑上的助手。菜单也能在目标电脑上新建助手；创建后回原窗口选中它。之后在原助手的聊天里点「在 … 上打开 Agent」，就能在目标窗口发出委托。目标助手用自己的模型和权限，原有聊天、记忆留在原电脑，原定时任务暂停。要切回本机，在助手的「资料 › 设置 › 电脑、通知与导出」里选择「这台 Mac」并按需重新启用定时。

也可以在 Mac 的「看板」打开待办，在发言框输入 `@`，选择带工作电脑名称的助手，写下要它做的事并发送。在系统对话框核对目标和全文后，这条待办会变为私有。目标助手只收到你刚写的那段话。在原待办点「刷新状态」可核对进展；需要审批或已经有结果时，点对应按钮去目标电脑查看。遇到「未确认送达」先刷新，仍需重试时使用原发言上的「重试」。

工作电脑必须能在目标 Host 上完成新设备登记。通过「设置 › 电脑 › 添加电脑」的 SSH 方式连接 Linux 或 macOS 机器时，无需配置 HTTPS 证书即可一步完成配对并直接作为「我的 Agent」与待办委托的工作电脑；经普通 HTTPS 链接配对 Linux Host 时，在目标机器的 SSH 终端运行 `pnpm latch confirm` 确认。离线连接码只在目标电脑本机的桌面端使用。

机制见 [ARCHITECTURE.md](ARCHITECTURE.md#桌面端与其他电脑)，崩溃后重启与休眠见[同一文档](ARCHITECTURE.md#host-的生命周期)。

### 我的 Agent 工作台、团队编制与通知中心

选择一位 Agent，点「主页」可在「总览」「代码会话」「协作」之间切换。在电脑上也可以直接点侧栏里当前 Agent 名字下方的「代码会话」或「协作」。

- 在「代码会话」点 **派发任务**，选项目和执行方式，写下目标和验收要求。选已有的团队编制时先核对每个角色的职责、谁要等谁和成员间是否互通说明。点「去对话确认」会在输入框追加一张任务卡。点铅笔可以修改目标和验收要求，展开「查看完整指令」可核对标识。点 × 移除卡片，保留前后文字。检查后再发送，实际派发以对话中的回执为准。
- 看到 **确认派发** 时，先核对项目和目标。可以为每个任务或角色调整 Harness、模型、思考强度与权限档位，也可以改团队成员的任务。点「确认派发」提交选择。项目或编制已经变化时，点「取消派发」后让 Agent 重新准备。提交结果未知时，直接在原卡片重试。
- 在另一台连接同一 Host 的设备上打开原聊天，也可以用桌面端或浏览器确认，包括手机浏览器。发起和确认的设备都需有完整数据范围和查看、运行权限。选择「允许常规编辑」时，两端还需能批准常规操作。未提交的选择只留在当前设备。
- **活跃任务**在电脑和平板侧栏里，选中正在派发工作的 Agent 就能看到。最多显示三条，优先显示需要你处理的任务。点标题直接进入原会话，返回可继续原来的聊天。点「活跃任务」可以收起，再次打开时沿用你的选择。聊天里有多条待处理提醒时，点「查看任务」展开。
- **代码会话**只列这位 Agent 派出且你能查看的会话。超过五条后，可按标题、项目名或分支搜索，也可筛选「需要你」「进行中」「已结束」。待处理的排在前面，审批和问题可在列表内处理。「查看结果」展开最近一次派发的交回摘要和证据，点消息证据可回到原文。多次追问同一会话合为一行。点「追问」可请 Agent 继续跟进原会话，补上问题后再发送。手动进入 Code 聊天发消息不会自动把新回答交回个人 Agent。
- **协作**列出团队进度。成员卡住时可以看到等待原因，点成员进入原会话，返回时仍停在原团队。需要你审批或回答的成员也会出现在 Agent 总览和发起对话里。已结束的团队可展开看各自的结果。点另一位本机 Agent 会在当前对话里选好收件人，由你检查草稿并发送。展开协作记录能区分你和 Agent 各自发出的请求。
- 在 Agent 页批量审批时，只会提交打开确认框时已列出、仍在等待且你勾选的请求。新到或内容变化的请求要另行确认。
- 只想查看已有项目和普通 Code 会话的进度，可以在主对话空闲时直接发文字询问，无需开启代码派发。
- **遇到权限提示。** 让助手自己派发或找其他助手时，分别检查「设置 › 协作与外部能力」里的「允许派出代码会话」和「允许主动联系其他 Agent」。保存后等主对话空闲，直接发一条新消息。排队消息、带「来自 Code 的引用」的专用摘录、定时和自动交回的结果均不会获得这次授权。

- **我的 Agent 工作台。** 「我的 Agent」采用单屏创建表单，顶部内置 9 个场景模板，分三类：写代码（研发统筹、PR 审阅、依赖升级）、盯流程（CI 值班、Issue 分拣、发版跟进）、信息（每日简报、资料调研、值班交接），预选当前就绪的主 Harness，并默认开启人工轮能力（代码派发与组队、联系其他 Agent、联网与网页、GitHub 只读），外部委派保持按需开启。派出的 Code 会话与团队默认将结果交回原聊天。Agent 可通过 `draft_delivery` 在交回卡片上起草提交说明与 PR 正文，由你核对后一键完成暂存、提交、推送并开 PR。个人 Agent 聊天输入框直接提供权限与模型切换，并可与保存后的设置保持同步。
- **群文件。** 进入聊天室，展开右侧面板（iPhone 上点「群文件」），可查看群里发过的附件和本机成员生成的文件。点文件预览，点定位按钮回到原消息。多人收到同一附件时只列一份原件。旧文件无法确定来自哪条消息时不显示定位按钮。
- **Agent 聊天室。** 在「我的 Agent」侧栏或总览点「新建聊天室」，选择多位本机或已配对工作电脑 Agent 即可像群聊一样一起对话协作（可选关联单仓或多仓项目；默认「共享项目目录」零开销启动，需要并行改代码时可显式切换「每位成员独立工作树」，多仓项目会自动为每个 Git 仓库并置建立独立工作树）。输入框支持 `@` 点名（提及未在房内的本机 Agent 会自动加入）与 `#` / `@#` 引用活跃代码会话；Agent 回复中 `@` 同伴时会自动接力回应，发消息可随时插话。每条回复下方提供安静的「查看过程」入口，展开后可查看该成员的执行步骤、代码改动或日志、释放该成员的工作树、只对该成员补充一句或中途更换引擎；输入时输入框上方会写明这条消息由谁回应、几位成员是同时回应还是先后接手；由同伴 `@` 唤起的回复在名字旁写「接 某某 的交接」，点一下跳到那条消息；聊天室只保留最近 400 条消息，到上限后列表顶部会写明；被 `@` 的成员引擎不可用时，消息不会发出，提示里会点出是哪位成员；发给正在回应的成员会打断它并让它重新回应，已写出的内容保留，只想补充时点「补充，不打断」。成员没有要补充的内容时显示「（没有要补充的）」。成员 `@` 一位还在回应的同伴时，交接会等对方这一轮结束后送达。你暂停的自动回应会一直保持到你恢复。切换关联项目、切换目录隔离方式或移出成员会停止相关成员并让它们在新会话里继续，操作前先确认。连续自动回应达上限、高风险 R2 审批及提问会原地提示，代码提交与合并仍由你亲自确认；删除聊天室或代码会话时可自主选择清理空白/已合并工作树、保留或逐项选择，项目设置与「设置 › 数据」提供残留治理与保守自动回收策略。
- **团队编制（设置 › 团队编制）。** 可保存最多 32 套可复用的团队编制，每套包含 1–8 个角色，为每个角色绑定 `@呼号`、常驻职责、个人 Agent 或 Harness、思考强度、速率档位、权限档位、负责的文件范围与「在…之后」先后依赖；支持「带队按角色派活」与「按角色直派」，可在新建团队会话、对话中途分工及个人 Agent 派发中直接选用。会话中派出的子 Agent 可点击打开独立的只读会话面板，已完成的工作步骤自动原地折叠以减少长会话跳动。
- **侧栏整理与通知中心。** 宽窗口下侧栏按项目或电脑分组，每组默认展示前 5 条会话（置顶与当前会话优先，其余收在「展开显示」中），项目标题旁提供「整理侧边栏」（按项目 / 按电脑 / 合并显示）与「会话排序方式」（最近更新 / 创建时间）。项目默认按添加顺序排列，新会话只改变组内顺序。拖动项目名换位，触屏从项目图标拖动，也可以聚焦项目名后按 Alt + ↑ / ↓。顺序保存在这台设备上。右上角铃铛打开统一通知中心（支持全部 / 待处理 / 异常 / 已完成筛选与 5 项独立通知开关，macOS 同步提供菜单栏托盘）；待审批达到 2 项及以上时，支持点「一键允许全部」并在确认框中逐项取消或批量批准（逐项记录审计）。

#### 让 GitHub 上的事叫醒 Agent

不想等定时的时候，可以让 Agent 在 GitHub 上发生某件事时马上开始。先在这位 Agent 的「设置 › 协作与外部能力」打开「GitHub」并添加至少一个仓库，再到下面的「什么时候叫醒它」打开需要的事件，点「保存」。三项都默认关闭，只对你列出的仓库生效。

| 事件 | 什么时候叫醒 |
| --- | --- |
| 有人请你审 PR | 有人在 GitHub 上把 `gh` 登录的账号加为 reviewer。你自己写的 PR 不算；请求撤回后再次发起，会再叫醒一次。 |
| 默认分支 CI 失败 | 默认分支最新提交有检查失败或超时。同一个提交只叫醒一次，不论失败几项。 |
| Issue 打上标签 | 打开着的 issue 带上你填的标签（默认 `agent`）。同一个 issue 只叫醒一次。 |

- Latch 用这台 Mac 上你自己的 `gh` 查看，每个仓库每分钟最多一次；没有打开任何事件时不查看。Latch 不接收 webhook，也不读取 `gh` 的 token。
- 打开事件时已经存在的请求、失败和标签不会叫醒它，之后新出现的才算。
- 被叫醒后它在自己的一个话题里查看并汇报：读这一个 PR 或 issue 不用再问你，读别的仍先问你。它不能在 GitHub 上评论、打标签或合并，不提交代码，也不派出代码会话。想让它动手时，在这个话题里直接回复它。
- 同一个 PR 或 issue 的后续事件接着同一个话题；你在话题里说过话之后，下一个事件会另开话题。一个仓库的 CI 失败共用一个话题。
- 每位 Agent 每小时最多被叫醒 6 次，每天 30 次，超出的事件不补。它不可用，或「我的 Agent › 定时」里无人值守允许的等级低于它时，事件同样不叫醒它。
- 主页的话题行和话题页头会标出「被 GitHub 叫醒」和对应的仓库与编号，页头的链接打开 GitHub 上的原页面。
- `gh` 没装、没登录或连不上时，这一节会显示「GitHub 读不到，稍后再试」，把鼠标放上去看原因；Latch 会自己隔一段时间再试，最长 15 分钟一次。
- 关掉 GitHub 或删掉最后一个仓库会同时关掉这些事件，重新打开 GitHub 后需要再选一次。

#### 设置派发偏好

在这位 Agent 的「设置 › 协作与外部能力」打开「允许派出代码会话」，选一档「放手程度」后保存。

| 放手程度 | Agent 什么时候先问你 |
| --- | --- |
| 先给我看 | 每次都先出任务卡，包括追问原会话。你点确认才开始。 |
| 熟活直接做（默认） | 第一次新建代码会话时先问你。之后用同一设备让同一 Agent 在同一项目沿用刚核对过的执行配置时直接派出。换发起设备、项目、配置或重启 Host 后重新确认。 |
| 放手做 | 符合默认配置的任务直接派出，不先出任务卡。 |

各档位下各类操作的结果如下（设置里悬停「这一档的细则」可查看当前档位的完整边界）：

| 操作 | 先给我看 | 熟活直接做 | 放手做 |
| --- | --- | --- | --- |
| 读代码、PR 和评论 | 按它自己的权限 | 按它自己的权限 | 按它自己的权限 |
| 在你确认过的项目里，用同一套配置再派活 | 先问你 | 直接做 | 直接做 |
| 第一次在一个项目里派活（默认配置） | 先问你 | 先问你 | 直接做 |
| 团队分工、换配置、放宽编辑权限 | 先问你 | 先问你 | 先问你 |
| 提交、推送、开 PR | 要你按一下 | 要你按一下 | 要你按一下 |
| 合并 PR | 永远要你来 | 永远要你来 | 永远要你来 |

不管哪一档，交回的活都先经 Latch 核对。Agent 不会自己提交、推送或开 PR，这一步由你在交回卡片上按下；合并 PR 不提供给 Agent。保存的执行配置选了「允许常规编辑」时，每次新派发都先问你。

这位 Agent 的聊天顶部会标出它现在的档位：「熟活直接做」显示「熟活直接派」（手机上只留图标），「放手做」显示琥珀色的「派活不先问你」，「先给我看」不显示。点开可看这一档的说明并前往设置。

没有先出任务卡就开始的代码会话带「没先问你」字样，在 Agent 主页的任务行、侧栏的进行中任务、批次卡片和这个代码会话的交回栏里都能看到。它还在进行时字样为琥珀色，Agent 主页任务行上的「停止」可以直接停下它；结束后字样保留为普通文字。停止只中断这个会话，已经写入的改动会保留。

派发和追问没有每轮次数上限。同项目、相同配置、各用独立工作树且互不依赖的任务按上表执行。混合咨询、跨项目、共享目录的多项任务、有前置依赖、按团队编制派发和「允许常规编辑」仍要确认。 确认常规编辑后，项目内的常规改动可直接执行。配置不可用时需重新选择。

**确认本次分工**时可以取消不需要的任务。取消前置任务也会取消依赖它的后续任务。前置成功后才会启动后续任务。独立工作树之间不会自动合并文件。如果需要检验另一个工作树的修改，请明确要验证的分支或提交。

「仅本轮允许追加代码会话」默认关闭。开启后，同一轮内可按原配置在同一项目的新工作树追加任务，可能持续产生模型用量。在原对话或「主页 › 协作」可看各项进度、查交回内容或收回追加授权。暂停只拦住尚未开始的工作。停止会取消未开始的项，并请求停止本批新建代码会话仍在运行的首轮。已经发给顾问的咨询、后续轮次和已完成的改动会保留。

在「放手程度」下方展开「派发默认配置」可调整执行配置、工作树与自动交回：单个新会话可以跟随 Code 默认配置，也可自定义 Harness、模型、思考强度和权限。工作树选「自动」时，会为支持工作树的已保存项目新建工作树。选「当前文件夹」可能直接改动其中的文件。自动交回可选「摘要与证据」（默认）、「仅摘要」或「不交回」。团队从编制读取各角色配置。追问沿用原会话的配置和目录。如果原会话可以直接执行改动，追问前也会请你确认。

单个新会话的确认卡上可以勾选「记住这套执行配置」。确认后，这位 Agent 会保存执行配置、工作树和交回选项，重启后仍有效。「放手程度」保持不变。

### 给助手选工作电脑

「我的 Agent」一开始是空的：点「新建 Agent」创建第一个，选用场景模板或自定义名字与职责。用模板时点「选择模板」，按类别筛选，点一个模板先看预览（职责、能做什么、建议什么时候跑、放手程度），再点「用这个模板」把内容填进表单；填好的每一项都还能改，建议的定时不会自动排上。模板只打开预览里「能做」列出的能力，没列的（比如「资料调研」的代码派发和 GitHub）创建时是关的，要用可以在表单里打开。用惯聊天机器人的话，新建页标题下方和还没聊过的「我的 Agent」总览里有一张「从 Bot 过来？这几个词对一下」小卡，把 Bot、Trigger、Run 这些词对到这里的说法；点「知道了」后这台设备不再显示。带点状下划线的词（代码会话、工作树、交回）悬停、聚焦或长按可看一句解释。新建的 Agent 还没聊过时，开场例句下方会说明它之后怎么来找你（主页的「需要你」、通知中心、「最近完成与交回」），并列出「上手三步」：连上飞书或别的聊天工具、选好它什么时候自己开始、交给它第一件事。点例句只把文字填进输入框，点步骤只带你去对应的地方，都不会替你发送消息。再按所选 Harness 的实际能力配置技能、工具插件和项目。首次聊天用助手自己的文件夹。后续从助手名字打开资料，内设「记忆」与「资料库」两个标签页以及统一的「设置」视图（电脑状态、保持唤醒、通知、导出与最近记录收在「设置 › 电脑、通知与导出」中，页面按设备权限和助手类型显示可用选项）。

要把一个工作方法留给某位助手，到它的「资料 › 设置 › 技能」添加专属技能，填写名称、适用时机和工作步骤，再点击「保存」。可以从 Markdown 文件导入正文，也可以从这位助手自己的固定聊天中选取已完成的答复，编辑后保存。新会话会收到该 Agent 的技能，其他助手不会自动继承。

要让一个 Agent 主动询问其他人，在这个 Agent 上打开「允许主动联系其他 Agent」。你直接发消息时，它可以连续或一次联系多位本机 Agent。短时没有收到回复时，可在协作记录中继续查看。对方用自己的模型，默认只回复文字。要让某一位接收方使用聊天中的工具，在它的设置里打开「允许按自身权限接单」。无法保证只回复文字的 Harness 在你开启这项权限后才可接单。

助手默认在创建它的 Host 上工作。如果已有另一台运行 Latch Host 并完成 SSH 或 HTTPS 配对的电脑，可从原电脑桌面端的新建页或助手的「资料 › 设置 › 电脑、通知与导出」选择「工作电脑」。选定电脑后，在原生菜单选目标助手。新建时只需给这个入口起名，不用再配置一个本地 Harness；这类入口切回本机时默认使用 Latch 内置。若那里还没有助手，可先在目标电脑创建。以后点「在 … 上打开 Agent」交代任务。目标使用自己的配置、文件和记忆。iPhone/iPad 也可用相同的已登记电脑打开它。

原电脑上的历史和文件仍可查看，已启用的原定时会暂停。切回本机后可逐个重新启用。未配对、目标离线、助手被删或权限变化时先恢复相应连接或重新选择目标。添加其他电脑、证书和配对依照下文的接入条件。[手机与 HTTPS 接入](#手机接入https)

**用飞书和我的 Agent 聊天。** 先更新执行电脑的 Latch Host，再安装或更新官方飞书 / Lark 插件至 1.3.1，连接机器人并选择接待消息的 Agent。若插件先装在旧版 Host 上，升级 Host 后在执行电脑重新应用一次插件。给机器人发私聊，或在群里明确 @ 它，助手会回复到原消息。机器人和 Agent 都只有一个时可直接使用建议的配对。对方会看到这次答复中引用的内容。

在「我的 Agent」总览或收件 Agent 的主页点击飞书群或私聊，查看助手收到的来信、实际回复和发送状态。网页宽屏也可在 Agent 名下展开「飞书对话」。同一群里有多个话题时，在对话内切换。这里仅显示助手收到和处理的消息。网页的「私下聊」打开你和助手的固定聊天，不会向飞书发消息。插件 1.3.1 会把编号列表、加粗或代码等内容作为飞书富文本发回原消息。普通问候和历史纯文本按原样显示。含飞书原生提及标记或内嵌图片标记的回复按字面显示。编辑草稿后，聊天里显示实际发出的版本。「发送详情」里可以核对账号和回执，或为这个对话改选「先审后发」。已有待审草稿由你决定，显式关闭的路由继续关闭。结果未知时可核对原会话，刷新只查询同一次发送。Agent 这一轮有回答、却没有自动成为草稿时（没有把整段回答写成回复、超过 4,000 字或含有像密钥的内容），回复面板会写明原因，并可选用它的一条回答或自己写。

**让对话里的人替你回答 Agent 的提问。** Agent 在处理一条飞书消息时可能会停下来问一道选择题，默认只能在 Latch 里回答。如果想让发消息的那个人直接在飞书里选，打开这条消息的「发送详情」，展开「替你回答提问」，在执行电脑上点「允许…在这里替你回答」并确认。需要先把这个对话设为直接回复，连接器也要支持在对话里展示提问（官方飞书插件的支持版本见插件说明）；不满足时这一项不会出现或会说明原因。开启后，这个人之后发来的消息如果让 Agent 提出单选题，题目会出现在原对话里，对方选了就算你的回答，你也可以照常在 Latch 里答，先到的那个生效。这项许可只对这个话题里的这个对话和这一个人有效，只包括 Agent 的提问：工具审批、放宽权限、派发代码任务、提交与合并仍然只能由你在 Latch 里确认。想收回时回到同一处点「收回」，任何管理员设备都可以收回，立即生效；连接器更新、它的设置改动，或你在 Latch 里接着这个话题聊之后，需要在新的消息上重新开启。在对话里作出的选择会显示在那一轮下面（「…在飞书里选了…」），并记入活动记录。

**决定谁能从聊天工具里找它。** 默认情况下，连接器放进来的消息 Agent 都会接。想收紧时，打开这位 Agent 的「设置」，在「谁能找它」里选「只有名单里的人」并保存。名单一开始是空的：之后有人从聊天工具里找它，Agent 不会开始工作，也不会在原对话里回任何话，这条消息会出现在它主页的「需要你」里，写着「某某 想找它」、来自哪个对话和消息的第一行。这一行是对方写的外部内容，只供你判断。你有三个选择：

- 「接这一次」：只处理这一条，这个人下次再来还会先问你；
- 「接并加入名单」：处理这一条，并把这个人加入名单，以后他的消息直接接。连接器没能确认是谁发的消息没有这个选项；
- 「不接」：丢掉这一条，对方不会收到任何提示。Latch 不会因此自动拦住这个人，下次他再来仍然先问你。

只想让自己能找它时，从你自己的账号发一条消息，再选「接并加入名单」，名单里就只有你一个人。要把人移出名单，回到「设置 › 谁能找它」点「移除」并保存；改回「插件放进来的人都能找」会清空名单。等你决定的消息最多留 20 条（同一个人 5 条），超出的不会留下，主页上会写「还有 N 条没留下」；每条最多留 24 小时，过了这条消息还能回复的时限会更早消失。接下来的一轮和平时一样受后台运行的限制，回复方式也照这个对话原来的设置。重装连接器或更换机器人账号后，名单里的人需要重新加入。

### 插件市场

在电脑侧栏的「定时任务」下方点「插件市场」，右侧工作区会列出 Latch 官方仓库里的技能、工具和页面。可以输入任务关键词，并按技能、会话面板、应用页面或工具筛选。一个插件可以提供多种能力。点卡片打开对话框，可看预览、使用位置、运行权限和文件。在这台 Mac 的桌面端点「审阅并安装」，查看来源和运行权限，也可展开「文件与源码」。点「确认安装」后，如需系统确认，按窗口提示操作。确认前退出，文件会留在「设置 › 插件」，显示为「待安装」，可随时继续。含应用页面的插件需要先在设置里构建、预览。市场随 Latch 提供，可在「设置 › 插件」启停。iPhone 与 iPad 的工作台用于接续会话，不显示插件市场。

在这台 Mac 的桌面端打开「Latch 官方」，市场会从官方 GitHub 仓库 `latch-code/plugin-market` 的 `main` 分支读取全部官方精选插件。安装包不附带插件：第一次打开需要能访问 GitHub，读到的目录保存在这台 Mac 上，之后离线或重启也能浏览和安装，其他设备看到的也是这份目录。检查使用公开 Git HTTPS，无需登录 GitHub 或提供 token，在后台进行，不影响浏览和安装。卡片出现「可更新到 v…」时，点开卡片，选「审阅更新」，核对旧版和新版的差异，再点「确认更新」。以前从「随 Latch 附带」安装的插件也可以这样更新。如果 GitHub 未连通或暂时限流，仍可查看这台 Mac 已取得的版本；稍后在精选列表或插件详情点「检查更新」重新查询。

要检查已经装好的插件，打开「插件市场 › 已安装」，在插件卡片上点「检查更新」。有新版时点「审阅更新」，可以核对版本和权限变化，展开插件声明或改动的文件，逐行看新版删了什么、加了什么。点「确认更新」并完成所需确认后才切换版本。卡片上的开关控制已安装版本。更新成功后会启用新版，即使旧版已停用。

要管理本机的插件，打开「设置 › 插件」。同一插件即使提供多种能力，也只列一次。每项显示名称、简介和状态，有启停开关的可以直接切换。点「查看详情」可查看已安装版本、审阅待安装版本或本地修改；在「工具权限」中可按工具粒度将第三方插件工具的默认「每次确认」放宽为「按会话」或「不再询问」（放宽需在 Mac 上经本机确认，收紧或「全部恢复每次确认」可立即生效，卸载插件时同步清除）。操作生效后，原窗口会显示结果与版本；点「完成」回到详情。要从模板新建工具，在列表顶部点「新建工具」。

要自己制作，在精选目录标题旁点「创建插件」，也可以在「设置 › 插件」点「创建插件…」。在创造模式里选 Harness、模型和可用的思考深度，写下需求后发送。通过市场进入时，搜索词会填入空白的创作草稿。

在这台 Mac 的 Latch 桌面端，点市场的「添加插件」，或点「设置 › 插件 › 添加插件…」。输入 npm 包名（例如 `@team/notes@1.2.3`）、HTTPS 或 SSH Git 仓库地址（SSH 如 `git@主机:路径` 或 `ssh://…`，经本机 `/usr/bin/ssh` 读取），或这台 Mac 上的绝对路径（也可用 `~/` 开头）。查 npm 包时，源地址留空就用 npm 官方源，也可以填写自己的镜像地址。Git 仓库可以托管在 GitHub、GitLab 或自己的服务器上；私有仓库可用 SSH 地址或选择已经检出的本机目录。来源提供多个插件时先选一个，预览来源和版本，再点「审阅并安装」。文件准备好后会自动打开确认窗，核对权限并确认即可安装。已添加的插件可从原来源检查更新。已启用的旧版本会继续运行，直到更新成功。包的格式和来源核对见[插件开发文档](PLUGIN-DEVELOPMENT.md#创造模式与插件市场)。

### 正式签名与公证

`pnpm package:desktop -- --out /绝对路径/Latch.app --artifacts /绝对路径/新目录` 生成 ad-hoc 签名的应用，并在新目录写出 `Latch-<架构>.dmg`、`Latch-<架构>.zip` 与 `SHA256SUMS`。首次打包会从 nodejs.org 下载固定版本的 Node.js 并核对 SHA-256。这样的包只供本机验收，不能自动更新，也不放到发布页。

发布的文件只在所有者的 Mac 上生成，证书、公证凭据与更新私钥不进 CI。`pnpm package:desktop` 加上 `--release --presence-team <Team ID>` 后，用你的 Developer ID 签名 Latch.app 与包内每个原生组件（加固运行时、安全时间戳，由内向外），经 `notarytool` 公证并装订票据，再对磁盘映像签名、公证、装订一次，并把更新源地址与更新公钥写进应用。命令只读两个名字，证书与公证密码都留在你的钥匙串里；缺证书名、公证配置名或仓库里的更新公钥时，在复制任何文件之前退出。

只做一次的准备：

1. 在 Xcode 的「Settings › Accounts › Manage Certificates」里添加「Developer ID Application」证书。`security find-identity -v -p codesigning` 列出它的全名。
2. 保存公证凭据（App 专用密码）：`xcrun notarytool store-credentials latch-notary --apple-id <Apple ID> --team-id <Team ID>`。
3. 生成更新私钥：`pnpm release:feed -- key --out <仓库外的新文件>`。私钥写成 0600 文件，命令只打印公钥；把公钥写入 `apps/host/scripts/update-feed.ts` 的 `UPDATE_PUBLIC_KEY` 并提交。离线备份私钥：丢失或更换后，已安装的版本收不到更新。

每次发布用一条命令 `pnpm release`。它读三个环境变量，都是名字或路径，不是秘密：`LATCH_SIGN_IDENTITY`（证书全名）、`LATCH_NOTARY_PROFILE`（公证配置名）、`LATCH_UPDATE_KEY_FILE`（更新私钥文件的路径）。

1. `pnpm release -- version <x.y.z>` 把根、`apps/desktop` 与 `apps/host` 的 `package.json` 一起改成新版本，提交并合入 `main`。应用内更新只认稳定的 `x.y.z`，不发带后缀的版本；新版本必须高于所有已发布的版本，应用不会降级。
2. 写两份更新说明（中文、英文，各不超过 4000 字符），在 `main` 上某个提交的干净检出里运行 `pnpm release -- build --out <新目录> --notes-zh <文件> --notes-en <文件>`。它先核对版本、提交、标签、证书、公证凭据、更新私钥与说明，都通过后才开始：`pnpm build`、签名并公证应用、生成并公证磁盘映像、签出 `latch-update.json`，最后校验产物。四个文件在 `<新目录>/artifacts`。中途失败（例如公证时断网）后用同一个 `--out` 重跑，已完成的步骤不再做。
3. 在另一台 Mac 上用浏览器下载 DMG 并打开一次，确认系统不拦。
4. 先在这个提交上手动跑一次 `release` 工作流并等它通过：`gh workflow run release.yml --ref main`。`pnpm release -- draft --out <同一目录>` 没看到通过的运行时不打标签；通过后它再校验一次，给构建的提交打标签 `v<x.y.z>` 并推送，然后用 `gh` 建一个带四个文件的发布草稿。`--dry-run` 只打印要运行的命令。中途失败后重跑会接着做；标签一旦推送，这个版本号就用掉了，要改内容只能换更高的版本。标签触发 `release` 工作流，它只核对这个提交能构建、打包并运行，不发布任何文件。
5. 工作流通过后发布草稿：`gh release edit v<x.y.z> --draft=false --latest`。四个文件随草稿一起公开，应用从这一刻起在 `releases/latest/download/latch-update.json` 读到新版本。`release-check` 工作流随即从外部下载这四个文件，核对签名、公证与更新源。

`pnpm release -- build --rehearsal` 在任意提交上走完同样的步骤，用来演练；它的产物不能进草稿。`pnpm release -- verify --out <目录>` 单独再校验一次。

校验（`apps/desktop/test/published-release.test.ts`）用应用自己的更新器读 `latch-update.json`，核对归档的大小与 SHA-512、`SHA256SUMS`、归档内应用的版本、更新源配置、麦克风权限与权限说明，并用系统工具核对应用与磁盘映像由本项目的 Team ID 签名、已公证且票据已装订。

发布出了问题时发一个更高的版本修复。删除有问题的 Release 只让还没更新的应用不再看到它，已经更新的应用不会回退。本仓库里其他不带 `latch-update.json` 的 Release 要用 `--latest=false` 发布，否则应用读不到更新源。

`latch-update.json` 签出后 90 天到期，过期的更新源会被应用拒绝。`release-check` 工作流每天读一次线上的更新源，离到期不足 21 天时失败并通知。期间没有新版本时，运行 `pnpm release:feed -- renew --feed <已发布的 latch-update.json> --out <新文件>`，再用 `gh release upload v<x.y.z> <新文件> --clobber` 换掉最新 Release 里的那一份。

Info.plist 带「本地网络」用途说明与 `NSBonjourServices`（`_latch._tcp`）。签名后的应用第一次让手机直连时，macOS 询问是否允许 Latch 访问本地网络。

## 模型服务

在「设置 → 模型」添加模型服务、取模型列表、设默认模型。

- **密钥只在这台 Mac 上填写**：在桌面端，或 Host 停止时运行 `pnpm latch provider set-key <服务 ID>`（从不回显的终端或标准输入读取）。密钥保存在数据目录的 0600 文件中，不返回任何设备，不写入日志，并且只发往保存时的服务地址。
- **自定义与本机地址要确认一次**：预置服务商以外的地址（自定义网关、Ollama、LM Studio 等）第一次使用前在桌面端确认，或在 Host 停止时运行 `pnpm latch provider confirm <服务 ID>`。确认之前 Latch 不向它发送请求。
- **出站策略**：Host 发出的模型请求默认拒绝本机回环、私网、链路本地与云元数据地址，拒绝跨源重定向；确认本机或局域网地址时把它的 `host:port` 加入出站白名单。它只约束 Host 自己的模型请求，不约束插件与 Agent 自己的网络访问。
- **撤销确认**：在桌面端的模型设置里移除已确认的地址，使用它的服务随即停止。没有桌面端时先停止 Host，再从 `<数据目录>/policy.json` 的 `confirmedAddresses` 移除这个地址，本机或局域网地址另从 `hostEgressAllow` 移除它的 `host:port`；Host 运行时的修改不生效。
- **fake-IP 透明代理**（系统 DNS 返回 `198.18.0.0/15`）下，模型服务会被当作特殊用途地址拒绝：把它的 `host:port` 加入出站白名单，或在代理中为它关闭 fake-IP。
- **临时服务**：`LATCH_BASE_URL`、`LATCH_MODEL`、`LATCH_API_KEY` 为本次运行提供一个服务，不写入数据目录（见 [.env.example](../.env.example)）。`LATCH_BASE_URL` 不能包含用户名、密码、查询参数或片段，它的 `host:port` 自动加入本进程的出站白名单。
- **给 Harness 用**：部分 Harness 可以经 Latch 使用这里保存的服务，Harness 拿到的是随进程失效的凭据，不是密钥。哪些 Harness、哪些协议见 [HARNESSES.md](HARNESSES.md#经-latch-使用模型服务)。

## 手机接入（HTTPS）

其他设备上的浏览器（例如手机）只通过 HTTPS 接入，证书由你提供，Latch 不生成自签名证书，也没有明文局域网接入。这台电脑上的浏览器走回环地址，见「安装与首次运行」。以 Tailscale 为例（需启用 MagicDNS 与 HTTPS 证书）：

```sh
mkdir -p ~/latch-tls
(cd ~/latch-tls && tailscale cert my-mac.example.ts.net && chmod 600 my-mac.example.ts.net.key)
pnpm desktop -- --tailnet \
  --tls-cert ~/latch-tls/my-mac.example.ts.net.crt \
  --tls-key  ~/latch-tls/my-mac.example.ts.net.key \
  --public-origin https://my-mac.example.ts.net:4318
```

- `--tls-cert`、`--tls-key`、`--public-origin` 必须同时提供。给了 `--lan`、`--tailnet`、`--tls-host` 或非回环的 `--host` 却缺其中任何一项时，Host 拒绝启动。
- 监听地址必须是具体的 IP：`--tailnet` 取本机的 Tailscale 地址，`--lan` 取第一个私网 IPv4，`--tls-host <IP>` 指定；公开地址的主机本身是 IP 时可省略。不接受主机名与 `0.0.0.0`、`::`。
- 私钥必须是你拥有的 0600 普通文件，且不在数据目录或项目目录内；证书要与公开地址的主机名匹配。证书剩余不足 14 天时 Host 写日志提醒，Latch 不续签；续签后直接覆盖文件，Host 自动重新加载，不需要重启。
- HTTPS 入口只接受 TLS 1.3，并断开来自本机网卡地址的连接：请用另一台设备测试（手机也要加入同一 tailnet）。
- 该数据目录的 Host 已在运行时，`pnpm desktop` 复用它而忽略这些参数，请先 `pnpm stop`。

**配对手机上的浏览器：**

1. Host 运行时执行 `pnpm latch device invite`，终端显示二维码。邀请 10 分钟内有效、只能用一次，Host 重启后失效。
2. 手机扫码打开页面并提交连接。
3. 电脑上弹出确认表单，写出设备自报的名称；确认是你正在连接的设备后允许。

邀请默认不含管理权限；`--scopes view,run,approve:standard,approve:elevated,admin` 可以加入。撤销一台设备时（`pnpm latch device revoke <设备 ID>`），由它邀请配对的设备降为仅查看，等待复核。

**iPhone 与 iPad 上的 Latch App** 有独立的配对入口。在 Mac 的 Latch 桌面端打开「设置 › 设备」，点「显示二维码」，用 App 扫码，再在这台 Mac 上确认。手机提示相机权限不足时，点「打开设置」授权后返回。如果设备无法扫码，但手头已有这个二维码的原生配对内容，也可以在扫码页点「粘贴」。

- 首次配对时，两台设备要在可互访的局域网。手机和 Mac 在不同私网子网时，核对手机和 Mac 系统窗口的六位数字，完全一致才在 Mac 上确认。如果办公网禁止设备互访，可用数据线连接 Mac 并打开 iPhone 的个人热点。只插线、不开热点的连接尚未实现。配对后优先尝试直连。办公网不转发设备发现时，可在手机的电脑设置或「不在线」提示行点「用 Mac 的局域网地址重连」，或扫这台 Mac 的新二维码以更新地址。直连不可用或发现较慢时可经已配置的中继接入。[直连条件与选路](RELAY.md#同一网络怎样判断)
- 远程接入可用自己的 Linux 中继，也可让少数人共用同一个私有 Workers 中继。在每台 Mac 的「设置 › 连接转发」里，已有本机连接配置的服务会标为「未添加」，点「核对并连接」即可接入。别人私下发来的文件从「添加转发服务 › 已有配置文件」选择，确认后默认保存到 `~/.latch/relays/`。添加后让已配对的手机连一次自己的 Mac，取得新中继地址。已接入的服务可测试、启停或从这台 Mac 移除。移除后云端 Worker 和其他使用者继续工作。[部署与共享](RELAY.md#几个人共用一个-workers-中继)
- 手机的 Code「会话 | 看板」提供与桌面一致的统一原生看板（同屏汇总 Agent 提议、待办及其关联会话、以及标记上板的独立 Code/定时会话，iPhone 支持状态胶囊列表与横向多列一键切换，iPad 支持完整五列看板与分栏切换），并支持只读打开子 Agent 会话与统一通知中心。会话里点文件夹可浏览项目。在支持文件引用的项目里，输入 `@` 后可按文件名或路径搜索，点选后随消息发给 Agent。在带队会话里，`@` 还可选一个或多个团队成员，写下任务后点「派给成员」。待办讨论中的 `@` 可把一条发言交给一个关联会话或「我的 Agent」。长对话上翻后可定位提问或回到最新。文件和看板操作按这台设备的权限提供。[手机界面与权限](DESIGN.md#原生待办与审阅)
- 没有账号和云端用户库，不使用 P2P 或 NAT 穿透。设备、权限与会话都由 Mac 上的 Host 决定。
- 中继只转发 Host 与已获准设备之间的连接，读不到端到端正文，也不能签发设备权限或替换 Host 身份；它的运营方仍能看到 IP、时间、填充后的大小与连接关系。
- 局域网入口默认自动选择；`--native-host <具体 IP>` 与 `--native-port <端口>` 把它固定在一个地址。
- 会话运行时，用「＋ → 照片」或相机选择图片与视频，或在输入框粘贴截屏与视频（视频自动去除共享敏感元数据，不重新编码），可只发媒体，也可配上说明。「接下来」显示排队的消息和附件数。当前轮次支持附件时，点该条消息上的「引导」就会把附件交给正在工作的 Agent。

**添加另一台电脑（桌面端）：** 一台 Mac 的桌面端可以连接另一台 Linux 服务器或 Mac 的 Host。

1. **经 SSH 一键连接（推荐，无需配置 HTTPS 证书）**：打开「设置 → 电脑 → 添加电脑」下的「SSH 主机」，可直接输入 `user@host[:端口]` 点「连接」，或从自动列出的 `~/.ssh/config` 主机旁点「添加」（代码托管服务收在「显示全部」里）。支持已有 SSH 密钥免密登录，也支持经本机 `0600` POSIX FIFO 桥接交互完成首次主机指纹核对、SSH 密码、私钥口令与动态验证码（OTP），并可勾选「同时配置免密公钥，用于后台隧道与断线自动重连（不保存密码）」在系统安全存储中托管专用 Ed25519 密钥。Latch 用系统的 `ssh` 在远端自动探测常见 CLI 路径（`~/.local/bin`、`nvm`、`fnm`、`volta`、`mise`、`asdf`、`pnpm`、`linuxbrew`、`homebrew` 等），签发绑定本次设备密钥的一次性配对邀请（若那台电脑有完全访问会话正在运行则先拒绝）。远端已配置受信任 HTTPS 且可达时走证书固定的 HTTPS；未配置 HTTPS 或处于跳板机/内网后时自动建立基于本机私有 Unix 套接字的托管持久 SSH 隧道，完成配对。实际能力由这台设备的操作权限和数据范围决定，具体步骤见[连接 Linux 工作区](#连接-linux-工作区)。
2. **经 HTTPS 配对链接连接**：在已配置 HTTPS 的被连接电脑上运行 `pnpm latch device invite --code-file <新文件>`（或在它的桌面端「设置 → 设备」点「复制链接」），在这台 Mac 的「设置 → 电脑 → 添加电脑」点「粘贴链接」或「选择文件…」，再在被连接的电脑上通过系统确认窗（macOS）或 `pnpm latch confirm`（Linux）核对校验码后允许。

- ssh 不转发 ssh-agent；密码与口令只经本机 `0600` FIFO 临时传递，不写盘、不进环境变量与日志。遇到「主机密钥变了」时先查明原因；若远端 `sshd` 禁用了端口转发（`AllowTcpForwarding no`），会提示开启本地转发。

配对后，侧栏按电脑列出全部会话，点哪台的会话就在哪台继续。会话标题左边和左下角状态栏里的电脑名都能切换电脑，选「这台 Mac」回来，刚才的页面和草稿会保留。需要并排看两台电脑时，在同一个菜单里选「在单独窗口打开」。

每台电脑有独立的设备凭据，连接各自的 Host。证书需要受这台 Mac 信任；证书更换后，在「设置 → 电脑」里选择「信任新证书」。

### 连接 Linux 工作区

在 Mac 的 Code 或「我的 Agent」侧栏点「添加电脑」，也可以从「设置 → 电脑」进入。填 SSH 别名或 `user@host:端口`（22 可省略），按回车或点「连接」。首次连接先通过可信渠道核对服务器指纹。密码、私钥口令和动态验证码只供这次登录。要让桌面端在后台独立连接，可显式允许把专用公钥加入这个 Linux 用户的 `~/.ssh/authorized_keys`。如果服务器仍要求交互验证，界面会提示断开后需重新登录。

1. **准备 Host**。缺少 `latch` 时，核对架构、版本、包大小和安装位置，再点「安装并连接」。Linux 端作为纯无界面 Host 服务在后台运行（不依赖打开 SSH 终端，不携带前端界面包，Mac 桌面端直接本地提供完整工作区 GUI）；只在 Linux 用户目录创建文件，无需管理员权限、克隆仓库或在 Linux 上安装桌面端。已有可用的 Node.js 时直接使用。缺少时，Mac 会经独立下载会话（支持系统代理）从 nodejs.org（或显式指定的 `https://` `LATCH_NODE_MIRROR`）下载并严格校验固定 SHA-256 的 Linux 运行时，在远端缓存复用，连同 npm 和 npx 放在 Latch 的私有目录。若目标 Linux 支持 `systemd --user`，可在安装确认中按需勾选配置用户级后台服务与 linger（不会覆盖已有非 Latch 服务）。如果已安装但服务停止，确认后直接启动。
2. **选项目**。连接成功后，点侧栏该电脑旁的「＋ 添加项目」，或在「设置 → 电脑」管理区点「添加项目」就地弹出远端目录浏览/克隆框，不切换当前界面。已有项目可直接点项目旁的「＋」在右侧原地开启新会话。读取较慢时可在原处重新读取。电脑离线时保留输入，恢复后只重新读取目录，不自动重复添加或克隆。项目目录不可用时先修复或重选，避免在错误的目录执行命令。
3. **选执行方式与诊断**。在统一「设置」的「项目 / Harness / 模型服务」等分区顶部切换目标电脑，或从「设置 → 电脑」直接跳转；同一处另提供「诊断」（`latch host doctor`）与脱敏「日志」（`latch host logs`）查看。第三方 Agent CLI 需要在 Linux 上另行安装和登录，涉及 Linux 本机确认的操作在该用户的独立终端运行 `latch confirm`。密钥写入所选 Host，界面不读回。
4. **继续工作**。在 Code 或「我的 Agent」侧栏直接点该电脑下的会话、助手或群聊，只在右侧切换内容，侧栏保持不动；开始页切换「电脑」时文字草稿一起过去，新建 Agent 表单顶部可直接选择在哪台电脑上创建。看板、通知中心、总览、定时任务与全部聊天均汇总本机与在线的其他电脑；⌘K 在当前窗口直接筛选全部已获准电脑的会话、项目、助手与群聊，不向任何 Host 发搜索词。需要单独窗口时，⌘ 点按会话。
5. **终端、预览与云端交接**。有运行与全部数据权限时，在 SSH 电脑菜单选「SSH 终端与端口…」，或在远端工作区按 ⌘J（默认）。宽屏下停靠在右侧工作区底部并可拖拽调高、开多标签终端，不遮挡上方对话；核对电脑和启动目录再打开终端，收起后点侧栏的 SSH 按钮恢复。转发时只填远端服务端口，经已有 SSH 主连接转发到本机回环并可复制或打开地址；本机的其他进程也能访问它，用完点「停止转发」。终端结束不影响转发，离线、移除电脑或退出应用会关闭转发。需要在离开本机前把进行中的任务交给云电脑继续做时，在本机主窗口会话或 Agent 顶栏点「交给云电脑」，选择在线云电脑、自动匹配的项目与远端 Harness（或云端 Agent），确认交接摘要后即可在云端接续执行。

**合盖检查**。选好云电脑后，弹窗先告诉你合上这台 Mac 后手机还能不能收到审批。它检查的是那台电脑自己的四件事：后台常驻（经 SSH 添加的 Linux 电脑）、中继、有没有能审批的手机和它配对、手机提醒。手机要和每台电脑各配对一次，中继和提醒也是每台电脑各配各的。缺哪一项，弹窗写明去哪里补，补完点「重新检查」；只配了 Bark、ntfy 或 Webhook 通道时，它推不推审批要看那条通道的设置。不补也可以交接，只是任务遇到审批或提问会停住，等你回到电脑前。那台电脑的 Latch 较旧时只能写「无法确认」。

**核对结果**。交接只发送确认框中的说明，不会同步本机未提交的文件，也不会停止本机会话。本机有未提交或未推送的内容时，弹窗会写明数量；要带上它们，先在本会话的「交付」里提交并推送，再让那台电脑拉取。交接成功后，结果页可以直接停止本机这一轮，免得两边同时做同一件事。目标仓库有新提交时，先核对新基线，再确认发送。若交接或建群时断线，可选「稍后核对」，在同一入口重开后按原请求核对。进行中与待核对的交接随桌面应用进程保留，建群记录在当前标签页刷新后仍可恢复，疑似凭据只留在内存。交接成功后，这台 Mac 记下每个会话最近一次交给了哪台电脑的哪个会话或 Agent（不含交接说明），重启后顶栏按钮和弹窗仍会显示，可在弹窗里点「不再显示」清除。放弃记录不会撤销已经开始的任务或删除已建聊天室。

**开机自启**。对桌面端安装的 Linux 服务，在「设置 → 电脑 → 管理」中点「后台常驻」或「重新配置常驻」。确认后会启用 `~/.config/systemd/user/latch-host.service`，并尝试为当前 SSH 用户开启 `linger`。这会允许该账号的用户服务在退出登录后继续运行。设置本身不会重启当前任务。若只启用了登录自启，重新登录后会启动。检测到其他程序管理的同名文件时会保留原文件。缺少 Node.js 时检查安装时使用的目录，版本不兼容时先切换到兼容版本，再重新连接。

**恢复连接和更新**。在「设置 → 电脑」里点「重新登录」。已配对的 Host 重启沿用原端口，若你手动改了端口，请在工作结束后执行 `latch stop`，再通过桌面端重新登录。桌面端安装的版本支持「检查更新」，对照这台 Mac 随附的安装包，确认后短暂重启。请先处理任务与审批，关闭终端和转发。出现身份或证书不符时先核实目标。删除电脑只移除连接，保留 Linux 项目和 Host 数据。

**手动安装**。Linux x64 或 arm64 需要满足本页 Node.js 版本要求，自动安装还需要可写的用户目录、GNU tar、gzip 和 sha256sum。没有 npm 仓库访问权限时也能用安装包。构建机在仓库根目录运行 `pnpm build:linux-cli`（默认生成纯无界面 Host 服务包，需在浏览器直连 Linux `/link/` 时再加 `--with-web` 并先运行 `pnpm build:web`），把 `dist/npm/latch-code-cli-<版本>.tgz` 交给 Linux 用户。用你拿到的文件路径替换下面的示例。

```sh
npm install --global --ignore-scripts --offline --prefix "$HOME/.local" ./latch-code-cli-0.1.1.tgz
export PATH="$HOME/.local/bin:$PATH"
latch --version
latch host serve --daemon   # 或前台运行：latch host serve --foreground
latch host doctor           # 自检 Node、数据目录、systemd/linger 与已配置项目/Harness 数量
latch host logs --lines 100 # 查看已脱敏的最近 Host 日志
latch status
```

包名为 `@latch-code/cli`。`latch host serve`、`latch host stop`、`latch host doctor`、`latch host logs` 提供完整的无界面服务运维入口（`--json` 输出机器可读结构，不含秘密；`host logs` 使用 `O_NOFOLLOW` 并对已知凭据模式脱敏）。`latch --version` 显示已安装的版本，`latch status --json` 的 `version` 显示当前运行的 Host 启动时读到的版本（运行中另含 `apiVersion`、`uiMode` 与 `timezone`）。安装更新后尚未重启时，两者可能不同。发布到可访问的 npm 仓库后，可把上面的本地文件路径替换为带版本号的包名并去掉 `--offline`。手动安装由用户管理，桌面端不会覆盖。更新前先让工作结束，装好新版本后执行 `latch host restart`。使用非默认数据目录时，确保 SSH 非交互环境与手动命令使用同一 `LATCH_DATA_DIR`。桌面自动安装的命令入口是 `~/.local/bin/latch`，程序在 `~/.local/share/latch/ssh/`。SSH 使用系统客户端，Agent 与项目仍按登录账号的权限执行。

## 启动参数与环境变量

`pnpm start`、`pnpm start:demo` 与 `pnpm desktop` 接受同一组参数（`pnpm desktop -- <参数>`）：

| 参数 | 环境变量 | 默认值 |
| --- | --- | --- |
| `--data-dir <目录>` | `LATCH_DATA_DIR` | 见「数据与工作区」 |
| `--dev` | — | 只在源码运行时使用。选用独立开发环境，见「正式版与源码版一起使用」 |
| `--allow-data-upgrade` | — | 显式接受本次写入正式版数据的回退风险，不会写入桌面重启参数 |
| `--workspace <目录>` | `LATCH_WORKSPACE` | `~/Workspaces/Latch/workspace` |
| — | `LATCH_WORKTREES_DIR` | 启动目录旁边的 `worktrees`（默认 `~/Workspaces/Latch/worktrees`） |
| — | `LATCH_AGENTS_DIR` | 平台数据目录下的 `Agents`（macOS 为 `~/Library/Application Support/Latch/Agents`） |
| `--port <端口>` | `LATCH_PORT` | `4317`，回环 |
| `--tls-cert`、`--tls-key`、`--public-origin` | `LATCH_TLS_CERT`、`LATCH_TLS_KEY`、`LATCH_PUBLIC_ORIGIN` | 不启用 HTTPS |
| `--tls-host <IP>`、`--lan`、`--tailnet` | `LATCH_TLS_HOST` | 见「手机接入（HTTPS）」 |
| `--tls-port <端口>` | `LATCH_TLS_PORT` | `4318` |
| `--native-host <IP>`、`--native-port <端口>` | — | 自动选择；指定地址后端口默认 `4319` |
| `--plugin <目录或模块>`（可重复） | — | 不加载 |
| `--plugin-watch` | — | 关；需要 `--plugin` 目录，打包的应用拒绝 |
| `--harness <id>`、`--provider <id>` | — | 默认 Harness 与模型服务 |
| `--demo` | — | 关 |
| `--headless` | `LATCH_HEADLESS` | Linux 默认开，macOS 默认关；开启时启动自动绑定 `PATH` 上已安装的官方 Harness 预设 |
| — | `LATCH_BASE_URL`、`LATCH_MODEL`、`LATCH_API_KEY` | 见「模型服务」 |

- 同时运行多个 Host 时，为每个 Host 使用不同的 `--data-dir` 与 `--port`。
- `--plugin` 加载含 `latch-plugin.json` 的插件包目录或单个模块（如 `./examples/release-review`、`./examples/text-statistics.mjs`）。该参数只读取本机文件。Host 模块具有 Host 权限，请先核实代码来源。编写方式见 [PLUGIN-DEVELOPMENT.md](PLUGIN-DEVELOPMENT.md)。`--plugin-watch` 在插件包目录改动后重新检查并加载，失败时保留正在运行的版本（[插件工程](PLUGIN-DEVELOPMENT.md#插件工程)）。
- 用环境变量配置的 Host（模型、HTTPS、端口、路径）在意外退出后不会被桌面端自动重启，因为桌面端没有这些变量。

## 命令行 `pnpm latch`

每个命令都接受 `--data-dir <目录>`，未指定时按「数据与工作区」中的顺序解析。源码版可用 `pnpm latch --dev <命令>` 指向独立开发环境。`pnpm latch --help` 列出全部命令。

| 命令 | Host 状态 | 作用 |
| --- | --- | --- |
| `device list [--json]` | 运行中 | 列出已连接的设备 |
| `device revoke <设备 ID>` | 运行中 | 撤销设备；由它邀请的设备降为仅查看，等待复核 |
| `device invite [--scopes …] [--code-file <路径>]` | 运行中，已配置 HTTPS | 生成其他设备上的浏览器或桌面端使用的 HTTPS 邀请 |
| `device invite --ssh [--public-key <SPKI>] [--scopes …] --code-file <路径>` | 运行中 | 为桌面端 SSH 连接生成回环隧道邀请（若已配置 HTTPS 同时生成 HTTPS 邀请）；指定 `--public-key` 时预批准该设备密钥（活跃完全访问会话期间拒绝） |
| `device invite --loopback [--scopes …] [--code-file <路径>]` | 运行中 | 生成这台电脑上浏览器用的一次性链接；不给 `--scopes` 时可以申请「管理此 Host」 |
| `device enroll --offline [--code-file <路径>]` | 已停止 | 生成桌面端用的一次性离线连接码（15 分钟） |
| `relay list [--json]`、`relay add --file <中继文件>`、`relay remove <节点标识>` | 已停止 | 查看或修改保存的中继配置。Host 运行时在桌面端操作 |
| `relay setup linux --server <user@host> [--domain <域名> \| --ip <IP>] [--upgrade] …`、`relay status\|uninstall linux --server <user@host>`、`relay setup cloudflare --name <名称> …` | 任意（源码目录） | 在自己的 Linux 服务器（支持无域名裸 IP 直连、自动证书与反向代理）或 Cloudflare 账户一键部署、查询状态、平滑升级或卸载中继，写出 `~/.latch/relays/<名称>.json`，等验收通过后再连接；桌面端设置里也可直接内置运行 Cloudflare 登录与部署（[RELAY.md](RELAY.md#方式-b自己的-cloudflare-账户edge)） |
| `relay test <节点标识>` | 运行中 | 从 Mac 核对节点密钥、测试登记，并显示连接簿签发情况 |
| `provider list [--json]`、`provider add --id <ID> --kind <协议> --url <地址> [--model <模型>] [--key-stdin]`、`provider remove <服务 ID>` | 运行中 | 列出、添加（密钥从 stdin 读取，可选 `--expect-origin`）或移除模型服务；不输出密钥 |
| `provider set-key <服务 ID> [--expect-url <服务地址>]` | 运行中或已停止 | 保存模型服务密钥；在线时经 `host.sock` 写入（支持 `--stdin`），离线时地址未确认会一并确认 |
| `provider confirm <服务 ID> [--expect-url <服务地址>]` | 已停止 | 列出并确认模型服务的地址，本机或局域网地址同时加入出站白名单。在终端输入 `y`；非交互环境用 `--expect-url` 写出要确认的地址，不一致就不修改 |
| `fs browse [路径] [--json]` | 运行中 | 经 `host.sock` 浏览目录、Git 仓库标记、已有项目归属及目录规则拒收原因 |
| `project list [--json]` | 运行中或已停止 | 列出项目与其中的文件夹 |
| `project path <项目 ID>` | 运行中 | 输出已核对、可用的项目主目录。用于在 SSH 终端定位项目 |
| `project add <路径…> [--name <名称>] [--yes]` | 运行中或已停止 | 用这些文件夹新建项目，第一个是主文件夹 |
| `project add-folder <项目 ID> <路径…> [--yes]` | 运行中或已停止 | 把文件夹加入项目 |
| `project clone <仓库地址> <父目录> [--name <名称>] [--yes]` | 运行中 | 经 `host.sock` 克隆 Git 仓库并注册为新项目 |
| `project remove <项目 ID> [--yes]`、`project remove-folder <项目 ID> <文件夹 ID> [--yes]` | 运行中或已停止 | 移除项目或其中一个文件夹，文件不删除 |
| `harness list [--json]`、`harness enable <预设 ID>`、`harness disable <ID>` | 运行中 | 列出官方预设与已绑定 Harness，启用 `PATH` 上可找到的官方预设或禁用已有 Harness |
| `host start [--daemon\|--foreground] [--port <端口>] [--workspace <目录>]`、`host restart [--force] [--port <端口>]` | 已停止 / 运行中 | 启动 Host（带 `--disable-sigusr1`，`--daemon` 后台运行并等待 `host.sock` 就绪，`--foreground` 前台运行供 `systemd --user` 直接托管）或安全停止并原地重启运行中的 Host（有活跃会话时需 `--force`） |
| `confirm [--wait] [--deny]` | 运行中（Linux CLI 确认） | 在独立的系统或 SSH 交互终端核对并批准（或用 `--deny` 拒绝）当前待确认的本机操作；`--wait` 最多等待 60 秒 |
| `presence enable` | 已停止（Linux） | 为旧版 `presence.backend: 'none'` 的 Linux 数据目录启用命令行本机确认 |
| `presence status` | 任意 | 本机确认是否可用 |
| `presence repin` | 已停止 | 重新记录本机确认组件的签名 |
| `presence test` | 任意 | 显示一次示例本机确认 |
| `customization reset` | 任意 | 把外观恢复默认，历史保留；页面因自定义无法使用时的出路（[CUSTOMIZATION.md](CUSTOMIZATION.md)） |
| `audit verify` | 任意 | 只读校验审计记录的哈希链 |
| `traffic [--json]` | 运行中 | 本次启动以来的流量与帧大小分布、事件循环延迟与占用它的工作、最近的停顿、响应用时、最大的会话和内存占用。`--json` 另列每条流的最大帧、排空等待次数和[断流原因](STREAMING.md#流量计数)，不含会话正文 |
| `diagnostics --out <文件>` | 运行中 | 导出诊断文件：版本、Harness 与插件状态、近期事件，不含日志原文、对话、文件内容与密钥。写入新建的 0600 文件，已存在时拒绝 |

- **项目、Harness 与模型服务命令**在 Host 运行中优先经 `host.sock` 生效（活跃完全访问会话期间拒绝扩权写入，返回 409），Host 停止时 `project` 与 `provider set-key` 自动回退到离线直写（逐个检查文件夹并先写审计；首次启动之前加 `--workspace <启动目录>`）。非交互环境用 `--yes` 确认。
- **邀请与连接码**默认只打印到交互终端。非交互环境必须用 `--code-file <路径>`，内容写入本次新建的 0600 文件：目标已存在（包括符号链接）时拒绝；所在目录必须属于当前用户，或属于 root 且带粘滞位；macOS 上目录不能带访问控制列表，主目录下的常用文件夹通常带有，改用 `mktemp -d` 新建的目录。

## 数据与工作区

旧版本用过的「通用」会留在「我的 Agent」里，和别的 Agent 一样聊天、修改和删除，只是不能更换 Harness。macOS 上，它的默认工作文件夹是 `~/.latch/agent-homes/general`。以后更换启动目录，通用仍用这个文件夹。运行新版 Host 时，通用已核验的旧工作文件会随目录一起迁移，原会话继续使用新路径。路径、权限或归属无法核实时，原目录会保留，「通用 → 设置 → 家」会显示不可用。

**数据目录**（已连接的设备、审计、安全策略、模型服务与密钥、会话）按以下顺序确定：

1. `--data-dir` 或 `LATCH_DATA_DIR`；
2. 当前目录下已存在的 `.runtime`（旧位置，继续使用并打印迁移提示）；
3. 平台默认：macOS `~/.latch/host`，Linux `${XDG_DATA_HOME:-~/.local/share}/latch/host`。macOS 上原先在 `~/Library/Application Support/Latch/Host` 的数据，由 Host 在下一次启动时整体移到新位置（一次改名，不复制），原位置留下一个说明文件。

**启动目录**优先用 `--workspace` 或 `LATCH_WORKSPACE` 指定的位置。自动选择时，先用数据目录内已有的 `workspace`（旧布局），再用 `~/Workspaces/Latch/workspace`。与 Latch 程序目录重叠的位置会跳过。如果 `~/Workspaces/Latch/workspace` 也与程序目录重叠，Host 会尝试 `~/Workspaces/Latch Files/workspace`。仍在使用的普通会话文件夹和 Git 工作树留在旧位置，新建使用新默认路径。启动时会显示选中的目录。原有文件留在原处。

- 没有用 `--workspace` 或 `LATCH_WORKSPACE` 指定时，每个不在项目中的新 Agent 会话在启动目录中得到一个自己的新文件夹（权限 0700）；删除会话不删除它的文件夹。指定了启动目录时，会话直接在其中工作。
- **项目**在桌面端「设置 → 项目」或用 `pnpm latch project` 添加，每个项目最多 8 个文件夹。项目与文件夹只能在 Host 所在的电脑上添加。
- **查看项目摘要。** 在项目中新建或打开会话后，点右上角显示文件夹数量的「项目摘要」。第一项是主文件夹。有项目文件读取权限的设备可以看到各目录当前的 Git 分支。要看完整路径或分支名，可将鼠标停在对应名称上，用 Tab 键移到它，或在触屏上长按。

  <img src="../.github/readme/project-summary.png" width="400" alt="Studio 项目的三个文件夹。主文件夹 web 的分支是 feature/navigation，docs 的分支是 main。">

- **编辑项目。** 管理员可以点摘要中的「编辑项目」，也可以从侧栏项目旁的「…」进入。名称和图标在点「保存」后生效，添加或移除文件夹会立即生效。移除时会先说明对已有会话的影响。
- 主目录本身、含凭据的目录（`~/.ssh`、`~/.aws`、`~/.gnupg`、各 Agent 的配置目录等）、主目录下的隐藏目录、数据目录等位置仍受目录规则限制。完整规则见 [ARCHITECTURE.md](ARCHITECTURE.md)。
- **用 Latch 开发 Latch。** 可以主动把正在运行的 Latch 源码加入项目，也可以用 `--workspace` 或 `LATCH_WORKSPACE` 指定它。界面会标出程序目录，并提示构建或重启可能影响当前使用。Latch 内置修改程序代码仍逐次询问，其他 Agent 按所选权限工作；文件面板编辑需要能批准高风险操作的设备。如果源码目录里还存着 Host 数据，仍不能把包含数据的整个目录加入项目，应先按数据迁移说明分开存放。
- 源码项目不自动隔离运行版本。`pnpm build` 更新的网页会被运行中的源码 Host 使用，Host 代码改动需要重启后生效。修改开发确认组件后，仅在 CDHash 变化的开发目录里重新固定。验证改动时用独立工作树、临时数据目录与临时工作区。只有明确要应用改动时才构建或重启正在使用的那份 Latch。
- 会话可以在新的 Git 工作树里开始，工作树放在 `LATCH_WORKTREES_DIR`。工作树只分开文件，端口、进程和这台电脑上的权限仍然共用。
- 数据目录的内容、锁与恢复见 [ARCHITECTURE.md](ARCHITECTURE.md)。

## 停止 Host

```sh
pnpm stop                               # 默认数据目录
pnpm stop -- --data-dir <目录>
pnpm stop -- --force                    # 仍有会话在运行或等待审批时
pnpm stop -- --reason restart           # 告诉手机与浏览器原因：restart、update 或 shutdown
```

- `pnpm stop` 只在经 `host.sock` 核对进程、hostId 与实例之后才发停止信号。有会话在运行或等待审批时拒绝，加 `--force` 继续。在启动 Host 的终端里按 Ctrl+C 也可以停止。
- `<数据目录>/host.lock` 保证同一数据目录同一时间只有一个 Host 或离线 `pnpm latch` 命令在写入。
- `pnpm stop` 从不凭 `host.lock` 或无法识别的 `host.json` 发信号；遇到这些情况它说明原因并以状态 1 退出。只有确认没有 Host 或 `latch` 命令在使用该目录时，才手动删除它提到的文件。

## 平台限制与尚未实现

- **Linux**：默认以无界面模式运行（启动时自动绑定 `PATH` 上的官方 Harness 预设），使用命令行本机确认（`pnpm latch confirm`，旧数据目录可在停止 Host 后运行 `pnpm latch presence enable` 启用），尚未提供 polkit 图形确认弹窗；Mac 桌面端可直接经 SSH 免证书连接 Linux Host，并在界面内经 SSH 控制面浏览/克隆远端项目、启用官方 CLI、添加只写模型服务与启停远端 Host，也可部署和使用「我的 Agent」、安装飞书等插件（涉及本机确认的操作在 Linux 的独立 SSH 终端运行 `latch confirm` 批准）。
- **Windows**：Host 依赖的每用户运行目录（`host.sock`）尚未实现，Host 无法启动。
- **安装包与自动更新**：安装包只有 Apple 芯片版本，需要 macOS 15 或更新版本，自带 Node.js。Developer ID 签名、公证与应用内更新的代码和发布步骤已有（见「正式签名与公证」），签名版本已发布在 GitHub Releases；从一个签名版本更新到下一个尚未验证。
- **中继**：没有官方中继，用[自己的中继](RELAY.md)（Linux 服务器或自己的 Cloudflare 账户）。
- **插件**：市场默认从官方仓库 `latch-code/plugin-market` 动态获取全部官方插件（当前含 5 个，包括飞书 / Lark），读到的目录保存在这台 Mac 上，离线时照常可用；从未读到时市场为空。添加第三方插件支持 npm 包名、HTTPS 或 SSH Git 仓库地址、本机目录或 `.latch-plugin.json` 插件包（见「插件市场」）。
- **iPhone 与 iPad**：从源码签名安装。Host 能发 Apple 推送后（在这台 Mac 的「设置 › 通用 › 手机推送」填 Apple 密钥，或在自己的中继上启用推送桥，Host 自动发现），可在已配对设备上开启待处理、完成与异常提醒及灵动岛实时活动。签名真机的投递、撤回、锁屏与灵动岛交互待验收。[配置和验收步骤](IOS-NOTIFICATIONS.md)
- **设备预览**只在这台 Mac 的桌面端提供。iPhone 和 iPad 模拟器可切换外壳，放大后按住 ⌥ 滚动可平移。实时画面断开时，点「截图预览」重新连接。Agent 操作时面板会跟随设备，正在录屏或标注时保留当前选择。点按、键入与读取界面元素树（`device_ui_tree`）需要自行安装 `idb_companion`。Agent 输入与启停（`device_boot`、`device_shutdown`）只给人发起的完全访问 Code 会话，只能关闭 Latch 启动的设备。不支持 Android、真机、非 ASCII 键入和双指手势。
- **终端**：只在这台 Mac 的桌面端；用 `setsid`、`nohup` 或 `disown` 留在后台的程序在关闭终端后继续运行。
- **经 Latch 使用模型服务**：从 Chat Completions 入口到其他协议的转换尚未实现；各 Harness 能用哪些协议见 [HARNESSES](HARNESSES.md#经-latch-使用模型服务)。

各机制的「尚未实现」写在对应的文档里，从 [ARCHITECTURE.md](ARCHITECTURE.md) 查起。

## 安全边界

- Latch 约束的是「谁能让 Host 做什么」，不隔离执行的代码。插件、ACP Agent 与第三方 Harness 是可信的本机代码；工具审批、路径检查与出站策略是应用层约束，不是操作系统沙箱。完全访问的会话可以读写 Latch 的数据与 Host 身份私钥。
- 同一系统用户下的其他进程可以连接 `host.sock`、读取数据目录；Latch 的保护来自 0700 的运行目录。
- 每台设备持有自己的密钥，Host 只保存公钥与凭据哈希；授予或执行权限的操作先写入哈希链审计记录（`pnpm latch audit verify` 校验）。
- 不要把端口直接暴露到公网。即使回环端口被隧道转发出去，没有邀请也无法连接，转发进来的连接也不能发起本机确认。

安全模型与不防御的情况见 [ARCHITECTURE.md](ARCHITECTURE.md)。
