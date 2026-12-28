---
description: 使用 Latch：系统要求、安装 Harness、安装与首次运行、正式版与源码版并存、模型服务、启动参数与环境变量、pnpm latch 命令概览、数据与工作区、停止 Host、平台限制与安全边界。
sources:
  - package.json
  - apps/host/scripts/start.ts
  - apps/host/scripts/desktop.ts
  - apps/host/scripts/stop.ts
  - apps/host/scripts/latch.ts
  - apps/host/scripts/latch-help.ts
  - apps/host/scripts/latch-plugin-admin.ts
  - apps/host/scripts/latch-plugin-source.ts
  - apps/host/scripts/latch-plugin-retry.ts
  - apps/host/src/config.ts
  - apps/host/src/paths.ts
  - packages/protocol/src/agent-presets.ts
  - .env.example
---
# 使用说明

Latch 在你的电脑上运行一个本地 Host，统一持有会话、执行权限、密钥、设备登记与审计记录；Latch 桌面端、本机浏览器与手机连接同一个 Host，查看同一份进度、批准同一个操作或取消同一个任务。关闭页面不会中断任务，重连后直接从 Host 状态恢复。

每个会话组合三项要素：

- **Harness**：本机已安装的外部 Agent（见[先装好一个 Harness](#先装好一个-harness)），或 Latch 内置执行循环（ID `standard`）。
- **模型**：Harness 自带登录的模型，或在 Latch 中添加的模型服务（Chat Completions、Responses 或 Anthropic Messages 协议）。
- **项目**：一个或多个本地文件夹，第一个为主文件夹。

| 进阶指南 | 范围 |
| --- | --- |
| [桌面工作台、Agent 协作与远程接入](usage/workbench-and-remote.md) | 桌面端操作与大附件、语音输入、「我的 Agent」工作台与聊天室/团队编制、按 GitHub 事件自动开始、派活权限、插件市场、正式签名与公证、手机 HTTPS 与原生接入、连接 Linux 工作区 |
| [CLI 安装与排障](CLI-INSTALL.md) | `latch` 命令行链接、各平台 PATH 自检与常见安装排障 |

## 要求

下载的 Mac 应用仅要求 Apple 芯片与 macOS 15 及以上（自带 Node.js 与原生组件）；下表中的 Node.js、pnpm、Xcode 与 Go 仅在从源码构建运行时需要：

| 项目 | 要求 |
| --- | --- |
| 操作系统 | macOS（完整功能）；Linux 可完整运行无界面 Host、经 SSH 接入桌面端并用 `latch confirm` 完成本机确认；Windows 暂不支持运行 Host（见[平台限制与尚未实现](#平台限制与尚未实现)） |
| Node.js | `24.22.1`（`.node-version`）；同时接受 `22.x ≥ 22.23.4` 与 `≥ 26.12.1`，其余版本由 `engines` 拒绝 |
| pnpm | `11.28.6`（`packageManager` 固定） |
| 本机确认组件 | macOS 需 Xcode 命令行工具（`xcode-select --install`，`swiftc` 编译）；Linux 默认使用 `latch confirm` 命令行确认 |
| 原生连接组件 | Go `1.26.10`（`.go-version`，仅构建时使用，`LATCH_RELAY_GO` 可指定编译器，版本范围见 [TESTING.md](TESTING.md#命令)） |
| 跨设备接入 | 桌面端经 SSH 添加 Linux/macOS 电脑无需证书（自动建立托管 SSH 隧道）；手机浏览器与非 SSH 桌面链接需自备 HTTPS 证书（如 `tailscale cert`） |

## 先装好一个 Harness

Latch 不自动下载或安装第三方 Agent，也不代为登录。在运行 Host 的电脑上按官方方式安装并登录任一 Agent 后，新建会话即可选用：

| Harness | 安装命令 | Latch 运行命令 | 许可证 |
| --- | --- | --- | --- |
| [Codex](https://github.com/openai/codex) | `npm i -g @openai/codex` | `codex app-server`（仅装 `codex-acp` 时走适配器） | Apache-2.0 |
| [Claude Agent](https://code.claude.com/docs/en/setup) | `curl -fsSL https://claude.ai/install.sh \| bash`（或 `brew install --cask claude-code`） | `claude`，经官方 Claude Agent SDK 复用已有登录（`2.1.322` 起；仅装 `claude-agent-acp` 时走适配器） | Claude Code 专有；SDK 按 Anthropic 商业条款 |
| [pi](https://github.com/earendil-works/pi) | `npm i -g @earendil-works/pi-coding-agent` | `pi --mode rpc`（官方安装器用 `pi update --self` 更新后点「重新检测」） | MIT |
| [OpenCode](https://github.com/anomalyco/opencode) | `npm i -g @opencode/cli` | `opencode serve`（`2.2.6` 起仅监听回环；旧版走 `opencode acp`） | MIT |
| [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) | `npm i -g @deepseek-ai/dsh` | `dsh --profile acp` | MIT |
| [Qwen Code](https://github.com/QwenLM/qwen-code) | `npm i -g @qwen-code/qwen-code` | `qwen --acp` | Apache-2.0 |
| [goose](https://github.com/block/goose) | `brew install block-goose-cli` | `goose acp` | Apache-2.0 |
| [Cursor](https://cursor.com/docs/cli/acp) | 见官方文档 | `cursor-agent acp`；定义含 `CURSOR_API_KEY` 时改走官方 `@cursor/sdk`（免逐次询问） | 专有（Cursor 服务条款） |
| [Antigravity](https://antigravity.google/download) | `curl -fsSL https://antigravity.google/cli/install.sh \| bash` | `agy acp …` | 专有（Google Antigravity 条款） |
| [Grok Build](https://docs.x.ai/build) | `npm i -g @xai-official/grok` | `grok … agent stdio` | 发布版条款；开源部分 Apache-2.0 |
| [GitHub Copilot](https://docs.github.com/en/copilot/how-tos/set-up/install-copilot-cli) | `npm install -g @github/copilot` | `copilot … --acp --stdio`（公开预览） | 专有（GitHub Copilot CLI License） |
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

- 各预设的最低版本、登录方式、权限模式与已知限制见 [HARNESSES.md](HARNESSES.md)（预设位于 `packages/protocol/src/agent-presets.ts`），命令行环境自检见 [CLI-INSTALL.md](CLI-INSTALL.md)。在「设置 › Harness」还可从 ACP 官方目录（`packages/protocol/src/acp-registry.ts`，带离线快照与出站刷新）浏览添加其他 ACP Agent，或填写自定义命令（新增或修改命令、参数、环境变量均须经本机确认）。
- **多账号与额度管理**：在「设置 › Harness › 账号」可添加工作与个人账号（手机端同步可选），「额度与用量」实时展示余量并在限流且持有可用重置卡（如 Codex）时支持一键「使用重置卡」。添加 Codex 或 Claude 账号时可选「共用会话记录」（与默认 CLI 共享会话、支持对话中途无缝换号）或「完全独立」，也可点「使用已有目录…」绑定现有配置目录（Claude 在新建目录后复制路径并用官方 CLI 登录；Cursor 按 API 密钥区分；Antigravity 额外实例使用 Gemini Enterprise ADC，见[多账号设置](harnesses/accounts-and-gateway.md#同一个-harness-的多个账号)）。移除账号默认保留目录；勾选删除 Latch 新建目录时，共用记录账号仅删登录文件，人手选的已有目录永不删除。
- 外部 Agent 是与 Host 同权限运行的本机代码，无 OS 沙箱（见[安全边界](#安全边界)）；内置 `standard` Harness 需先配置[模型服务](#模型服务)。

## 安装与首次运行

**下载的 Mac 应用**：获取 [`Latch-arm64.dmg`](https://github.com/latch-code/latch/releases/latest/download/Latch-arm64.dmg)（或从 [Releases](https://github.com/latch-code/latch/releases) 选择版本），拖入「应用程序」打开，应用自动启动内置 Host（数据存 `~/.latch/host`），侧栏支持一键就地更新并保留兼容插件。

- 在「设置 › 通用」（底部「这台 Mac」分组）点「链接 latch」可在 `~/.local/bin` 创建 `latch` 链接（不改 shell 配置；`pnpm build` 后的源码版 `pnpm desktop` 同样支持一键链接至 `dist/bin/latch`），本文的 `pnpm latch <命令>` 与 `pnpm stop` 即对应 `latch <命令>` 与 `latch stop`（详见 [CLI-INSTALL.md](CLI-INSTALL.md)）。
- 若此前从源码运行过并共用 `~/.latch/host`，先在源码仓库运行 `pnpm stop`，执行 `/Applications/Latch.app/Contents/Resources/bin/latch presence repin` 迁移一次本机确认身份，再打开正式版应用。

**从源码运行**：

```sh
pnpm install
pnpm build
pnpm desktop
```

- **连接与信任规则**：只有桌面端（经 `host.sock`）算这台电脑，首次无设备时免确认自动登记，此后每台新设备连接均弹出 Touch ID（或系统密码）确认窗；本机浏览器与手机同属远程设备，仅用浏览器时运行 `pnpm start`（监听 `http://h-<hostId>.localhost:4317/link/`，按 Host 隔离 Cookie），再运行 `pnpm latch device invite --loopback` 获取 10 分钟一次性配对链接。iPhone/iPad 在桌面端「设置 › 设备 › 显示二维码」扫码配对（见 [RELAY.md](RELAY.md#同一网络怎样判断)）。设备凭据每 24 小时自动续期、30 天到期。演示模式用 `pnpm start:demo` 或 `pnpm desktop -- --demo`（界面显式标注，真实模型失败绝不静默回退演示模型）。
- **本机确认组件（`dist/native/latch-presence`）**：源码版默认按 CDHash 固定 ad-hoc 签名的开发组件，重编变化后先停 Host 再运行 `pnpm latch presence repin`（独立开发环境加 `--dev`）；发布构建通过 `--presence-team <Team ID>` 绑定 Developer ID 与 `codes.latch.presence` 身份（不可回退为开发组件）。可用 `presence status` 查看状态、`presence test` 预览登记确认弹窗。
- **无图形确认组件时**：macOS 未编译组件或策略停用确认时，先停 Host 运行 `pnpm latch device enroll --offline` 生成 15 分钟一次性离线码供本机桌面端填入；Linux 默认启用命令行确认，等待确认时在独立系统或 SSH 交互终端运行 `pnpm latch confirm`（旧目录停机后用 `presence enable` 开启）。
- **连接后的确认边界**：设备连接后凭自身 scope 直接发起会话、切换权限档位和批准常规操作（均记审计，不再弹 Touch ID）；仅在**新设备连接或扩权、首次确认自定义/本机模型地址或插件 Git/npm 源与出站地址、应用含代码插件或放宽页面能力/第三方工具信任、新增或放宽 MCP/Harness 本机命令**时再次弹出本机确认（若有完全访问 L3 会话活跃，桌面端确认单会附带 L3 警告并升级确认）。

## 正式版与源码版一起使用

| 目标场景 | 在已构建的源码目录运行 |
| --- | --- |
| 保留正式版，并排打开隔离开发版 | `pnpm desktop:dev`（仅起服务用 `pnpm start -- --dev`） |
| 查看或停止隔离开发服务 | `pnpm latch --dev status`、`pnpm latch --dev presence status`、`pnpm stop -- --dev` |
| 让源码版直接读写日常数据 | `pnpm desktop`（同一数据目录同时只能运行一个 Host） |

- **独立开发环境（`--dev`）**：窗口标 `[Dev]`，会话/配置、桌面凭据、Agent 目录与工作区分别隔离在 `~/.latch/dev/{host,desktop,agents}` 与 `~/Workspaces/Latch Dev/`，忽略外部 `LATCH_DATA_DIR` 与 `.runtime`，使用随机回环端口且不读默认 SSH 主机列表（自定义 `--data-dir` 时勿加 `--dev`）。注意 Agent 进程仍以当前系统用户运行，显式打开同一项目仍改动同一份文件。
- **共用日常数据与版本迁移**：切换前先结清活跃会话與终端、⌘Q 退出原桌面端并停止原 Host，建议先完整备份 `~/.latch/host`。源码版首次写入更高存储格式修订时会交互询问（非交互仅在明确接受回退风险时传 `--allow-data-upgrade`），升级后旧版可能无法启动（切勿删改审计文件）。若日常目录已固定官方发布身份，源码版会自动核验并复用 `/Applications`（或 `~/Applications`）中正式版 `Latch.app` 的确认组件，无需重签或 `repin`。

## 桌面工作台、Agent 协作与远程接入

从[在项目里工作](usage/workbench-and-remote.md#在项目里工作)了解如何指定统筹、查看任务和恢复草稿。[从会话请人评审](usage/workbench-and-remote.md#从会话请人评审)介绍让 Agent 跟进会话、交给聊天室和验收。

桌面端日常操作（>50 MB 附件断点续传、运行中排队与引导快捷键、本机离线/Apple 语音听写、插件市场审阅更新、正式版 Developer ID 签名公证与 `pnpm release` 发布流、以及一键 SSH 连接 Linux 工作区与跨电脑合盖交接）[详见桌面工作台与远程接入](usage/workbench-and-remote.md)。以下保留高频入口索引：

### 我的 Agent 工作台、团队编制与通知中心

「我的 Agent」提供 9 个角色模板、派活与 `draft_delivery` 一键起草提交/PR、多 Agent 聊天室（支持共享目录或独立工作树、`@` 接力与聊天室文件）、最多 32 套可复用团队编制及跨端同步的通知中心与批量审批。[详见桌面工作台与远程接入](usage/workbench-and-remote.md#我的-agent-工作台团队编制与通知中心)（含按 GitHub 事件自动开始与飞书/Lark 机器人对话接入）。

#### 设置派活权限

在 Agent 的「设置 › 协作与外部能力」开启派活后，可选择「先给我看」「熟活直接做」（默认，同设备同项目同配置复派免问）或「放手做」三档派活权限；无论哪一档，提交、推送、开 PR 与合并均须由你本人确认。完整档位矩阵与默认工作树配置[详见桌面工作台与远程接入](usage/workbench-and-remote.md#设置派活权限)。

### 手机接入（HTTPS）

手机浏览器须通过你自备的 TLS 1.3 证书（`--tls-cert`、`--tls-key`、`--public-origin`，如 Tailscale 证书）配合 `pnpm latch device invite` 扫码接入；iPhone 与 iPad 原生 App 则在局域网或 USB 热点首次扫码配对（跨私网子网核对六位数字），之后自动直连或经自建 Linux / Cloudflare Workers 中继远程连回。配置步骤与多电脑 SSH/HTTPS 互联[详见桌面工作台与远程接入](usage/workbench-and-remote.md#手机接入https)与 [RELAY.md](RELAY.md)。

## 模型服务

在「设置 → 模型」管理模型服务、拉取模型列表并设置默认模型：

- **密钥仅限本机写入**：在桌面端填写，或运行 `pnpm latch provider set-key <服务 ID>`（从不回显终端、管道标准输入或 `--stdin-json` 读取），以 `0600` 保存在数据目录，永不返回设备或写入日志，且仅发往保存时绑定的服务地址。
- **自定义与本机地址确认**：预置服务商以外的网关（如 Ollama、LM Studio、自建代理）首次使用前须在桌面端确认，或在 Host 停止时运行 `pnpm latch provider confirm <服务 ID>`。
- **出站保护与撤销**：Host 模型请求默认拒绝回环、私网、链路本地（含透明代理 `198.18.0.0/15` fake-IP，需将目标 `host:port` 加入白名单或关闭 fake-IP）及云元数据地址，拒绝跨源重定向；确认本机/局域网服务时自动将 `host:port` 记入白名单（仅约束 Host 自身模型请求，不约束插件与外部 Agent）。移除已确认地址可在桌面端操作，或停机编辑 `<数据目录>/policy.json` 的 `confirmedAddresses` 与 `hostEgressAllow`。
- **单次临时服务与 Harness 网关**：环境变量 `LATCH_BASE_URL`（禁含凭据、查询串或片段，自动放行本进程出站）、`LATCH_MODEL`、`LATCH_API_KEY` 仅在当次进程内存生效（见 [.env.example](../.env.example)）。支持的外部 Harness 可经 Latch 网关借用这些模型，进程仅拿到短期网关令牌而非原始密钥（见 [经 Latch 使用模型服务](harnesses/accounts-and-gateway.md#经-latch-使用模型服务)）。

## 启动参数与环境变量

`pnpm start`、`pnpm start:demo` 与 `pnpm desktop` 共用以下参数（桌面端写作 `pnpm desktop -- <参数>`）：

| 启动参数 | 环境变量 | 默认值与说明 |
| --- | --- | --- |
| `--data-dir <目录>` | `LATCH_DATA_DIR` | 数据目录（解析顺序见「数据与工作区」；多 Host 并行须各用不同目录与端口） |
| `--dev` | — | 仅源码运行：启用 `~/.latch/dev/*` 独立开发环境 |
| `--allow-data-upgrade` | — | 非交互启动时显式接受升级正式版数据格式的回退风险 |
| `--workspace <目录>` | `LATCH_WORKSPACE` | 默认 `~/Workspaces/Latch/workspace` |
| — | `LATCH_WORKTREES_DIR`、`LATCH_AGENTS_DIR` | Git 工作树目录（默认 `~/Workspaces/Latch/worktrees`）与 Agent 专属目录 |
| `--port <端口>` | `LATCH_PORT` | 回环 HTTP 端口，默认 `4317` |
| `--tls-cert`、`--tls-key`、`--public-origin` | `LATCH_TLS_CERT`、`LATCH_TLS_KEY`、`LATCH_PUBLIC_ORIGIN` | 启用 HTTPS 监听（三项须同时提供） |
| `--tls-host <IP>`、`--lan`、`--tailnet`、`--tls-port <端口>` | `LATCH_TLS_HOST`、`LATCH_TLS_PORT` | HTTPS 绑定具体 IP（禁 `0.0.0.0`/`::`）与端口（默认 `4318`） |
| `--native-host <IP>`、`--native-port <端口>` | — | 原生手机直连地址（默认自动选址；指定 IP 后默认端口 `4319`） |
| `--plugin <目录或模块>`、`--plugin-watch` | — | 加载本机插件（可重复，具 Host 权限）；`--plugin-watch` 热重载（打包版拒绝，见 [PLUGIN-DEVELOPMENT.md](PLUGIN-DEVELOPMENT.md)） |
| `--harness <id>`、`--provider <id>`、`--demo` | — | 指定默认 Harness/模型服务，或显式开启演示模式 |
| `--headless` | `LATCH_HEADLESS` | Linux 默认开、macOS 默认关；开启时启动自动绑定 `PATH` 上的官方 Harness 预设 |
| — | `LATCH_BASE_URL`、`LATCH_MODEL`、`LATCH_API_KEY` | 当次进程内存临时模型服务 |
| — | `LATCH_HARNESS_TRACE` | 设为 `1` 时记录脱敏的外部 Agent 协议轨迹（见 [HARNESSES.md](HARNESSES.md#运行日志计数与协议跟踪)） |

注意：通过环境变量配置模型、HTTPS 或路径启动的 Host 若意外退出，桌面端不会自动拉起（桌面端不持有该终端环境变量）。

## 命令行 `pnpm latch`

正式版链接命令行后直接运行 `latch <分组> …`（安装与 PATH 自检见 [CLI-INSTALL.md](CLI-INSTALL.md)），源码版运行 `pnpm latch [--dev] <分组> …`，全部命令均支持 `--data-dir <目录>`。完整参数以 `latch --help` 与 `latch <分组> --help` 为准：

| 命令分组 | Host 状态 | 核心子命令与用途 |
| --- | --- | --- |
| `device` | 运行中（`--offline` 为已停止） | `list [--json]`、`revoke <ID>`、`invite [--loopback \| --ssh --public-key <SPKI>] [--scopes …] [--code-file <路径>]`、`enroll --offline` |
| `relay` | 按子命令区分 | 离线：`list`、`add --file <文件>`、`remove <节点>`；在线：`test <节点>`；源码/运维：`setup linux\|cloudflare`、`verify`、`status\|uninstall linux`（见 [RELAY.md](RELAY.md)） |
| `provider` | 运行中或已停止 | 在线：`list`、`add`、`remove`；在线或离线：`set-key <ID>`；离线：`confirm <ID> [--expect-url …]` |
| `fs`、`project` | 运行中（部分支持离线） | `fs browse [--path <目录>] [--limit <N>] [--show-hidden]`、`project list`、`path <ID>`、`add <路径…>`、`add-folder`、`clone --url <地址> --parent <目录>`、`remove`、`remove-folder` |
| `harness` | 运行中 | `list [--json]`、`enable <预设 ID>`、`disable <ID>` |
| `plugin` | 运行中的无界面 Host | [安装、审阅、更新、启停、卸载与配置插件](#在无界面-host-上管理插件) |
| `host` | 已停止 / 运行中 | `start` / `serve`（`--daemon` 或 `--foreground`，自动带 `--disable-sigusr1`）、`stop`、`restart [--force]`、`doctor`、`logs --lines <N>` |
| `confirm`、`presence` | 运行中 / 任意 | Linux 交互终端 `confirm [--wait] [--deny]`；`presence status`、`repin`（已停止）、`enable`（已停止）、`test` |
| `customization`、`audit`、`traffic`、`diagnostics` | 任意 / 运行中 | `customization reset`（见 [CUSTOMIZATION.md](CUSTOMIZATION.md)）、`audit verify`（校验审计哈希链）；在线：`traffic [--json]`（见 [STREAMING.md](STREAMING.md#流量计数)）、`diagnostics --out <新 0600 文件>` |

- 在线时 `project`、`harness` 与 `provider` 优先经 `host.sock` 生效（L3 会话活跃时拒绝扩权写入并返回 409）；Host 停止时 `project` 与 `provider set-key` 自动回退离线直写并先记审计（非交互传 `--yes`）。
- 邀请与离线连接码默认仅打印在交互终端；非交互环境必须用 `--code-file <新路径>` 写入新建 `0600` 文件（父目录须属当前用户或带粘滞位的 root，且 macOS 上父目录不含 ACL，建议用 `mktemp -d` 创建临时父目录）。

### 在无界面 Host 上管理插件

在运行 Host 的电脑上，以该账户运行 `latch plugin …`。命令通过 `host.sock` 生效，所有子命令都可加 `--json`。也可在 Mac 桌面端[通过 SSH 管理](usage/workbench-and-remote.md#插件市场)。插件是可信本机代码，安装前请核对来源、修订与权限。活跃的完全访问会话会阻止安装和扩权，仍可停用、卸载或收紧权限。

| 命令 | 用途 |
| --- | --- |
| `plugin list`、`plugin catalog [--refresh]` | 列出已安装的自定义插件与内置或启动插件，或查看、刷新官方精选目录 |
| `plugin inspect <来源或 ID> [--npm] [--registry <地址>] [--plugin-id <ID>]`、`plugin inspect --update <ID>` | 核对来源、修订、代码入口、页面权限和将要接入的模型服务与 Harness，不安装。只给已安装的 ID 时查看当前草稿，加 `--update` 则查看原来源的候选版本 |
| `plugin add <来源> [--npm] [--registry <地址>] [--plugin-id <ID>] [--yes] [--expect-revision <sha256>] [--expect-wiring <sha256>]`（也可用 `plugin install`） | 审阅、构建并启用插件，支持格式 2 的 `.ts` / `.tsx` 页面。下载后中断可重跑原命令，来源和修订一致且草稿未修改时继续构建和应用 |
| `plugin update [<ID>] [--replace-local-draft] [--yes] [--expect-revision <sha256>] [--expect-wiring <sha256>]` | 从原来源更新并保留启停状态。检查官方插件时主动刷新目录，无法刷新会报错。批量更新跳过待应用和本地修改的草稿。仅点名已应用的 npm 插件时可加 `--replace-local-draft` 覆盖本地修改，请先导出备份 |
| `plugin retry [请求 ID]` | 用原请求核对结果未知的下载、应用、启停或卸载。多条记录时指定请求 ID。确认原下载后，可重新运行 `plugin add` 继续构建和应用 |
| `plugin enable <ID>`、`plugin disable <ID>`、`plugin remove <ID> [--delete-data] [--yes]`（也可用 `plugin uninstall`） | 启用、停用或卸载自定义插件包。默认保留页面数据，`--delete-data` 会一并删除 |
| `plugin settings <ID>`、`plugin set <ID> [键=值…] [--secret-stdin <键>] [--clear <键>]` | 查看、设置或清除插件选项。秘密字段只显示是否已设置，用 `--secret-stdin` 从标准输入读取，勿将值写在命令行中 |
| `plugin trust <ID> [<工具> <ask\|session\|auto> \| --reset]` | 查看、修改或重置工具默认审批级别 |
| `plugin service <ID> [<服务> [logs\|restart\|port]]` | 查看服务状态与脱敏日志，重启服务或更换回环端口 |

来源可填官方插件 ID（如 `lark`）、npm 包（`@scope/pkg`、`pkg@1.2.3` 或 `npm:pkg`）、GitHub 简写（`owner/repo[#分支]` 或 `github:owner/repo`）、Git HTTPS/SSH 地址、本机插件目录（`.` 或 `./dir`）或 `.latch-plugin.json` 文件。当前目录有同名文件夹时，`lark` 仍指官方插件，`owner/repo` 仍指 GitHub。使用本机文件夹请写 `./lark` 或 `./owner/repo`。本机 CLI 仍接受以普通 `.json` 结尾的旧导出包。所有本机导出包和目录都要通过 Host 的路径、链接和密钥检查。安装、更新和启停的 JSON 结果只含摘要，预审也不输出源码差异正文。

非交互安装或更新须传 `--yes`。需要确认代码或新增权限时，先核对 `plugin inspect <来源> --json` 的 `revision`，再传 `--expect-revision`。如 `review.wiring.widens` 为真，还要核对 `review.wiring.lines` 中的地址或命令，再把 `review.wiring.hash` 传给 `--expect-wiring`。两项摘要均为 64 位小写 SHA-256。使用摘要更新时，逐个指定插件 ID。

```sh
latch plugin inspect --update <ID> --json
# 核对上述输出后，替换为已审阅的摘要。没有新增或变更接线时省略 --expect-wiring。
latch plugin update <ID> --yes --expect-revision <revision> --expect-wiring <review.wiring.hash>
```

插件包写入超时或结果未知时，命令行先用原请求 ID 重试一次。仍无法确认时，按提示运行 `plugin retry`。重试记录保存在该 Host 数据目录的 `0600` 文件中，不含插件源码或设置值。核对过实际状态后，才可用 `plugin retry <请求 ID> --discard` 放弃本机记录。放弃不会撤回已生效的操作，Host 尚有写入待确认时不能放弃。

## 数据与工作区

- **数据目录解析顺序**：① `--data-dir` 或 `LATCH_DATA_DIR`；② 当前工作目录已有的旧 `.runtime`（打印迁移提示）；③ 平台默认目录——macOS 为 `~/.latch/host`（旧 `~/Library/Application Support/Latch/Host` 在启动时自动原子改名迁移），Linux 为 `${XDG_DATA_HOME:-~/.local/share}/latch/host`。旧版「通用」Agent 保留在 `~/.latch/agent-homes/general`。
- **启动目录（Workspace）**：优先取 `--workspace` 或 `LATCH_WORKSPACE`，否则依次取数据目录内旧 `workspace`、`~/Workspaces/Latch/workspace`（若与 Latch 程序目录重叠则换用 `~/Workspaces/Latch Files/workspace`）。未显式指定启动目录时，非项目会话各自在启动目录下新建 `0700` 子目录（删除会话不删目录）。
- **项目与目录保护**：在「设置 → 项目」或 `pnpm latch project` 添加（每项目最多 8 个文件夹，首个为主文件夹，仅限本机添加）。会话右上角「项目摘要」显示各目录与当前 Git 分支：

  <img src="../.github/readme/project-summary.png" width="400" alt="Studio 项目的三个文件夹。主文件夹 web 的分支是 feature/navigation，docs 的分支是 main。">

  主目录根、`~/.ssh` / `~/.aws` / `~/.gnupg` / 各 CLI 配置目录、主目录隐藏文件夹与 Host 数据目录受路径规则保护（详见 [ARCHITECTURE.md](ARCHITECTURE.md)）。
- **用 Latch 开发 Latch 与 Git 工作树**：可将 Latch 源码仓库加入项目（不含 Host 数据目录），界面会标注程序目录；注意 `pnpm build` 会直接更新运行中源码 Host 的前端资源，验证改动请使用独立 worktree 与临时 `--data-dir` / `--workspace`。会话工作树存于 `LATCH_WORKTREES_DIR`（仅隔离文件，共享本机端口、进程与账户权限）。

## 停止 Host

```sh
pnpm stop                               # 停止默认数据目录的 Host
pnpm stop -- --data-dir <目录>          # 停止指定数据目录的 Host
pnpm stop -- --force                    # 仍有运行中或待审批会话时强制停止
pnpm stop -- --reason restart           # 向客户端广播原因：restart、update 或 shutdown
```

`pnpm stop` 必须经 `host.sock` 核对目标 PID、`hostId` 与实例一致后才发送 `SIGTERM`，绝不仅凭 `<数据目录>/host.lock` 或无法识别的 `host.json` 盲发信号（核对失败时说明原因并退出 `1`，确认无活跃进程后方可手动清理残留锁文件）。

## 平台限制与尚未实现

- **Linux 与 Windows**：Linux 默认无界面运行，插件由登录账户通过 `latch plugin` 或 Mac 桌面端 SSH 管理。其他需要本机确认的操作用 `latch confirm` 终端确认（尚无 polkit 图形确认窗），Mac 桌面端可经 SSH 免证书连接。Windows 因每用户 `host.sock` 运行目录尚未实现，暂不能启动 Host。
- **安装包、中继与插件**：官方安装包仅提供 macOS 15+ Apple 芯片版（支持应用内自动更新）；无官方中继，远程接入使用[自建 Linux 或 Cloudflare Workers 中继](RELAY.md)；官方插件目录首次从 `latch-code/plugin-market` 拉取并缓存本机，支持离线浏览与 npm / Git / 本地目录第三方安装。
- **iPhone / iPad 与推送**：从源码签名安装；配置本机 APNs `.p8` 密钥或启用中继推送桥后支持待处理/完成提醒与灵动岛实时活动（签名真机锁屏与灵动岛交互待实机验收，见 [IOS-NOTIFICATIONS.md](IOS-NOTIFICATIONS.md)）。
- **桌面专属能力与协议转换**：模拟器设备预览（需自行安装 `idb_companion`，仅限人发起的 L3 Code 会话操作本机启动的 iOS/iPadOS 模拟器，不支持 Android、真机、非 ASCII 键入与双指手势）及内置终端仅在 Mac 桌面端提供；内置模型网关从 Chat Completions 入口向其他上游协议的转换尚未实现（见 [经 Latch 使用模型服务](harnesses/accounts-and-gateway.md#经-latch-使用模型服务)）。

## 安全边界

- **可信本机代码而非 OS 沙箱**：Latch 管控「哪台设备能让 Host 做什么」，不隔离被执行的代码。插件、ACP Agent 与第三方 Harness 以当前系统用户权限运行；工具审批、路径规则与 Host 出站策略均为应用层护栏，L3 完全访问会话可读写 Latch 数据与 Host 身份密钥。
- **同用户与审计边界**：同一系统用户下的进程可访问 `0700` 运行目录与 `host.sock`；设备仅在本地持有私钥（Host 只存公钥与凭据 SHA-256 哈希），所有授权与高权限动作均先写入哈希链审计日志（`pnpm latch audit verify` 校验）。
- **网络暴露禁忌**：切勿将回环或内部端口直接暴露到公网；即便回环端口被隧道转发，无一次性邀请无法登记，且非 `host.sock` 连接无法触发本机确认。详见 [ARCHITECTURE.md](ARCHITECTURE.md)。
