<h1 align="center"><img src="apps/web/public/icon.png" width="44" height="44" alt="" valign="middle"> Latch</h1>

<p align="center"><strong>把你所有电脑上的编程 Agent 放进同一个工作台，在任意设备上随时跟进。</strong></p>

<p align="center">在 Mac 与 Linux 服务器上驱动 Codex、Claude Code、OpenCode、pi 等 24+ 本机 Agent——<br>组织多 Agent 聊天室与工作树团队，并通过桌面端、浏览器、iPhone 或 iPad 审阅和批准每一轮工作。</p>

<p align="center">
  <a href="README.md" lang="en">English</a> · 简体中文 · <a href="#快速开始">快速开始</a> · <a href="#核心能力">核心能力</a> · <a href="#安全">安全</a> · <a href="#文档地图">文档</a> · <a href="#参与贡献">参与贡献</a>
</p>

<a href=".github/readme/hero.webp">
  <picture>
    <source media="(max-width: 600px)" srcset=".github/readme/hero-mobile.webp">
    <img src=".github/readme/hero.webp" width="100%" alt="Mac 和手机上的 Latch。Mac 上三个 Agent 组成的团队在审查离线草稿，其中一个成员在等待批准；手机上可以直接拒绝或允许这条测试命令。">
  </picture>
</a>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset=".github/readme/agents-dark.png">
    <img src=".github/readme/agents.png" width="450" alt="支持的 Agent：Codex、Claude Code、OpenCode、pi、DeepSeek Harness、Qwen Code、goose、Cursor、Antigravity、Grok Build、GitHub Copilot、Kimi Code、Kiro、Kilo、Cline、Auggie、Factory Droid、Devin、CodeBuddy、Hermes、MiMo Code、Qoder CLI、OMP、Mistral Vibe">
  </picture>
</p>

<p align="center"><sub>支持 Codex、Claude Code、OpenCode、pi、DeepSeek Harness、Qwen Code、goose、Cursor、Antigravity、Grok Build、GitHub Copilot、Kimi Code、Kiro、Kilo、Cline、Auggie、Factory Droid、Devin、CodeBuddy、Hermes、MiMo Code、Qoder CLI、OMP、Mistral Vibe，以及 <a href="docs/USAGE.md#先装好一个-harness">ACP 官方目录</a>中的任意 Agent。</sub></p>

---

## 为什么做 Latch？

日常同时跑多个编程 Agent 时，上下文散落在不同终端标签页，电脑合盖任务就停，各厂商工具也彼此割裂。Latch 在你的 Mac 或 Linux 服务器上运行一个常驻 **Host**，直接通过各 CLI 的官方协议（`codex app-server`、Claude Agent SDK、`opencode serve`、`pi --mode rpc`）或 ACP 调用你已装好、已订阅的本机工具，统一托管会话、工作树、记忆、定时与插件，让 Mac 桌面端、浏览器和 iPhone/iPad 共享同一份实时状态。

- **适合这些场景**：在 Mac 与多台 Linux 服务器间混用多种 Agent CLI 或多套账号，需要带文件边界的 Git 工作树团队与常驻个人 Agent，并希望离开工位后用手机安全审批，同时不把代码和密钥托管给第三方云平台。
- **不试图充当**：多租户云端项目管理 SaaS，也不是针对不可信代码的操作系统级沙箱（Agent 与插件以当前系统用户运行，工作树仅隔离文件树）。

## 快速开始

> [!IMPORTANT]
> **Mac** 提供签名并公证的 Apple 芯片安装包（支持应用内就地更新）；**Linux** 可从 npm（`@latch-code/cli`）无界面安装或由 Mac 应用经 SSH 自动装好；**iPhone / iPad** 目前从源码构建。详见[平台现状](#现状)。
>
> **让你的 AI Agent 自动配置 CLI / Linux Host**：直接让手头的编程 Agent 阅读并执行 [`docs/CLI-INSTALL.md`](docs/CLI-INSTALL.md)。

**1. 安装任一支持的 Agent CLI 并登录。** 以 Codex 为例（[其他 Agent 安装方式](docs/USAGE.md#先装好一个-harness)）：

```sh
npm i -g @openai/codex && codex login
```

**2. 安装并启动 Latch。**

- **Mac 应用**（Apple 芯片，macOS 15+）：[下载 `Latch-arm64.dmg`](https://github.com/latch-code/latch/releases/latest/download/Latch-arm64.dmg)，拖入「应用程序」打开即可（内置 Node.js 并自动起 Host）。需用命令行时，在「**设置 › 通用 › 命令行**」链接 `latch`。
- **Linux 服务器**（x64 / arm64，Node.js 24.22.1+）：可在 Mac 应用「**设置 › 电脑 › 添加电脑**」经 SSH 一步装好配对，或直接在服务器上安装：

  ```sh
  npm install --global --ignore-scripts @latch-code/cli
  latch host serve --daemon
  latch host doctor
  ```

- **从源码运行**（Mac 或 Linux；需 Node.js 24.22.1、pnpm 11.28.6、Go 1.26.10，macOS 另需 Xcode 命令行工具）：

  ```sh
  pnpm install && pnpm build
  pnpm desktop        # 与正式版并存运行用 `pnpm desktop:dev`；免配体验用 `pnpm desktop -- --demo`；无界面 Linux 服务器用 `pnpm start`
  ```

  将源码版指向日常数据目录前，请先阅读[正式版与源码版一起使用](docs/USAGE.md#正式版与源码版一起使用)。

**3. 开始第一个会话。** 点击「**新会话**」，选择 Agent（或选用**团队编制** / **我的 Agent**），添加项目文件夹并发送问题。

## 核心能力

<table>
  <tr>
    <td width="42%">
      <h3>我的 Agent 与多 Agent 协作聊天室</h3>
      <p>创建带持久记忆、定时、专属技能与点阵伙伴头像的个人 Agent；最多 8 位跨电脑 Agent 可在聊天室经 <code>@提及</code> 自动接力，输出图表/表单等互动视图（支持 MCP Apps）并接入飞书机器人。</p>
      <p><a href="docs/usage/workbench-and-remote.md#我的-agent-工作台团队编制与通知中心">使用说明</a> · <a href="docs/architecture/agents-and-teams.md#我的-agent-与定时">架构设计</a></p>
    </td>
    <td width="58%"><img src=".github/readme/agents-loop.webp" width="100%" alt="个人 Agent 在多 Agent 聊天室通过 @提及接力协作、输出交互式基准测试卡片并并行执行发布检查。"></td>
  </tr>
  <tr>
    <td width="42%">
      <h3>工作树团队与可复用团队编制</h3>
      <p>保存带 <code>@呼号</code> 职责、文件负责范围（Owns）与先后依赖的团队编制。支持为多文件夹项目统一创建与清理工作树，完工后先自动试合并排查冲突与越界修改，再汇总交回带队。</p>
      <p><a href="docs/architecture/agents-and-teams.md#团队与交接">文档</a></p>
    </td>
    <td width="58%"><img src=".github/readme/team.webp" width="100%" alt="三个成员在各自独立工作树按范围与先后依赖并行工作，通过试合并检查后将结果交回带队。"></td>
  </tr>
  <tr>
    <td width="42%">
      <h3>多账号池、同线程中途换号与重置卡</h3>
      <p>为同一 CLI 分别登录工作与个人独立账号目录，统一查看套餐窗口与用量；限流时可一键兑换 Codex 重置卡，在同一条原生线程中途无缝切号，或随时切至本机 Ollama 与自定义模型服务。</p>
      <p><a href="docs/harnesses/accounts-and-gateway.md#同一个-harness-的多个账号">文档</a></p>
    </td>
    <td width="58%"><img src=".github/readme/accounts.webp" width="100%" alt="对比两个 Codex 账号的额度窗口，并在同一会话线程中途切换到另一账号继续工作。"></td>
  </tr>
  <tr>
    <td width="42%">
      <h3>跨 Agent 接力、会话引用与折叠过程</h3>
      <p>让 Codex 定位瓶颈后再带上下文交接给 Claude Code 写修复；支持在输入框引用历史会话供 Agent 按需检索、点开子 Agent 只读详情、自动折叠已结算步骤，并在运行中途实时插话引导。</p>
      <p><a href="docs/architecture/agents-and-teams.md#团队与交接">文档</a></p>
    </td>
    <td width="58%"><img src=".github/readme/switch.webp" width="100%" alt="对话从 Codex 交接给 Claude Agent，沿用上一轮排查结论直接完成缓存修复与测试。"></td>
  </tr>
  <tr>
    <td width="42%">
      <h3>逐轮 Diff 审阅与一键 PR 交付</h3>
      <p>按轮查看代码改动（自动区分源码与生成产物）、在指定行留言或撤销整轮；在交付面板完成暂存、提交、推送与 <code>gh</code> 创建 PR，并把最新评审意见与失败 CI 直接拉回当前会话跟进。</p>
      <p><a href="docs/architecture/security-rules.md#改动与文件编辑">文档</a></p>
    </td>
    <td width="58%"><img src=".github/readme/changes.webp" width="100%" alt="在「改动」面板查看当轮两个文件的 diff 与「撤销本轮」按钮。"></td>
  </tr>
  <tr>
    <td width="42%">
      <h3>先审阅后运行的插件与隔离页面</h3>
      <p>支持从<a href="https://github.com/latch-code/plugin-market">官方插件市场</a>、npm、SSH/HTTPS Git 仓库、本地目录或「创造模式」安装插件。更新时逐行比对源码与权限 diff，一次确认接好托管服务、隔离页面与模型，并按工具粒度控权。</p>
      <p><a href="docs/PLUGIN-DEVELOPMENT.md">插件开发速查</a> · <a href="docs/APP-PAGES.md">插件页面</a></p>
    </td>
    <td width="58%"><img src=".github/readme/plugins.webp" width="100%" alt="从 Git 仓库审阅插件源码与权限 diff，一次确认完成安装与托管服务自动接线。"></td>
  </tr>
</table>

### 工作台配套体验

- **多电脑统一侧栏与合盖交接预检。** 本机 Mac、SSH 配对的 Linux 服务器（自动建立持久 SSH 隧道，免配 HTTPS 证书）与其他 Mac 汇聚在同一侧栏；合盖离开前可一键检查手机审批通路是否畅通。
- **跨端同步看板。** Agent 提议、待办卡片、成员子会话与定时任务汇总于同一看板，Mac、iPhone 与 iPad（「会话 | 看板」）实时对齐。
- **按动作自动展开的侧边面板。** 文件、终端（搜索输出并一键引用最新报错）、上下文请求组成、浏览器元素框选截图与 iOS 模拟器实时操控面板在 Agent 调用时按需呼出。
- **跨设备通知中心与本机语音听写。** 桌面端、网页、macOS 菜单栏与 iOS 灵动岛实时活动 / 锁屏推送共享已读状态，支持多项待审批安全框批量放行与本机离线语音输入。
- **Mac 桌面自动化、ACP 目录与 MCP。** 支持浏览添加 ACP 官方目录 Agent、经[电脑操控工具](docs/mcp/mac-and-xcode.md#操控这台-mac)驱动本机应用、[接入已有 CLI 历史会话](docs/harnesses/sessions-and-mapping.md#接入已有会话)，以及连接 stdio 或远程 [MCP 服务器](docs/MCP.md)。

## 连接手机与 Linux 电脑

- **iPhone / iPad App**：在同一局域网从源码构建 [`native/ios`](native/ios)，打开 Mac 端「**设置 › 设备 › 显示二维码**」扫码并在 Mac 确认。跨网访问可在源码目录一键向 Linux 部署端到端加密盲中继（`pnpm latch relay setup linux`，支持域名或裸 IP）或部署到 Cloudflare Workers（[中继指南](docs/RELAY.md)）。
- **SSH 连接 Linux 服务器**：在 Mac 端「**设置 › 电脑 › 添加电脑**」填入 `user@host[:port]`（或点选 `~/.ssh/config` 主机），核对后自动安装并建立托管隧道。Linux 本机确认在独立交互 SSH 终端运行 `latch confirm`。
- **手机浏览器**：以自有 HTTPS 证书启动 Host，运行 `latch device invite` 扫码并在 Host 端确认（[HTTPS 配置](docs/usage/workbench-and-remote.md#手机接入https)）。

## 安全

- **设备连接时建立一次信任，扩权回本机确认。** 新设备接入、放宽插件能力或绑定自定义命令均须在 Host 本机确认（macOS 经 Touch ID / 登录密码，Linux 经独立终端 `latch confirm`）；存在活跃完全访问（L3）会话时强制升级警告。
- **密钥永不离开 Host。** 模型密钥与插件秘密仅在 Host 本机填写，以 `0600` 权限落盘并经日志全局脱敏，绝不下发给任何客户端；Host 仅存设备公钥与凭据 SHA-256 哈希。
- **按工具控权与哈希链审计。** 第三方插件工具默认每次询问；所有授权与敏感动作均遵循「先写哈希链审计、再执行」，可用 `latch audit verify` 随时核验完整性。
- **诚实的非沙箱边界。** Agent 与插件以你的操作系统用户权限运行；审批、路径与出站策略是 Latch 应用层防呆与控权规则，并非内核级沙箱。详见[安全边界](docs/USAGE.md#安全边界)与[安全模型概览](docs/ARCHITECTURE.md#安全模型概览)。

## 面向长会话的底层工程设计

- **崩溃自愈与细粒度锁域。** 单会话单文件存储并将大文件哈希移出事件循环，配合有序配置锁域、按项目公平读写锁、ACP v1/v2 双栈驱动与跨重启原地正文恢复。
- **`delta-v2` 增量流与尾部分页。** 活跃长会话以百字节级增量帧替代兆字节全量快照，打开历史先取 `history=tail`（~34 KB）并按需向上翻页，结合预压缩缓存与 ETag 304 校验。
- **零跳动的桌面、Web 与原生 Swift iOS 渲染。** 超 40 轮自动开启视口虚拟化、输入框状态外置、侧栏热保活；iOS 端基于纯 SwiftUI + TextKit 2 与 UTF-8 字节级 SSE 切片，群聊与步骤折叠保持零滚动跳动。

## 现状

| 平台 | 当前状态 |
| --- | --- |
| **Mac** | Apple 芯片签名并公证安装包（macOS 15+）已在 [Releases](https://github.com/latch-code/latch/releases) 提供，支持带版本说明对比的已验签应用内更新并跨版本保留兼容插件；也可从源码运行。 |
| **Linux** | 无界面 Host 与 CLI 已发布至 npm（`@latch-code/cli`，x64 / arm64），支持从 Mac 应用经 SSH 自动安装与隧道配对；本机确认经终端 `latch confirm` 完成（暂未提供 polkit 图形弹窗）。 |
| **iPhone 与 iPad** | 从源码构建原生 SwiftUI + TextKit 2 应用：支持看板、聊天室、互动卡片、子 Agent 只读面板、通知中心、语音听写与[锁屏实时活动](docs/IOS-NOTIFICATIONS.md)。App Store 上架与真机投递待验收。 |
| **浏览器** | 任意现代浏览器，经用户自备证书的 HTTPS 接入（不提供明文 HTTP 远端模式）。 |
| **Windows / Android** | Windows Host（每用户运行时套接字目录）与原生 Android App 尚未实现；Android 手机可经 HTTPS 浏览器接入。 |
| **中继** | 无官方托管中继；支持从源码在 Linux（`pnpm latch relay setup linux`）或你自己的 Cloudflare 账户[自建盲中继](docs/RELAY.md)。 |

详见[平台限制与尚未实现](docs/USAGE.md#平台限制与尚未实现)。

## 常见问题

- **Latch 会改写我原有的 Agent CLI 配置吗？** 不会。它直接复用你装好的 CLI 与原有登录（或由 Latch 托管的独立多账号目录），不改全局 CLI 配置文件，也不注册全局 hooks。
- **需要注册云账号吗？** 不需要。会话、权限与设备登记均由你自己的 Host 决定；自建中继只转发端到端加密流量。
- **手机和电脑必须在同一个网络吗？** 仅首次扫码配对建议在同一局域网（或 Tailscale / VPN）；配对后原生 iOS 端在可达时优先直连，出门跨网自动回退至你自建的 Linux 或 Cloudflare Workers 盲中继。
- **关掉窗口后任务会停吗？** 不会，Host 与 Agent 继续在后台运行。运行 `latch stop`（源码模式 `pnpm stop`）才会停止 Host，且有运行中或待审批任务时默认拒绝（加 `--force` 强制停止）。

## 文档地图

全部文档已按「单次读取可完整载入」拆分为领域入口与专题模块：

- **上手与 AI 自举剧本**：[CLI 安装与 Agent 执行剧本](docs/CLI-INSTALL.md) · [使用说明总览](docs/USAGE.md) · [工作台、多电脑与手机接入](docs/usage/workbench-and-remote.md) · [自建中继指南](docs/RELAY.md) · [外观设置](docs/CUSTOMIZATION.md)
- **Agent 接入、多账号与 MCP**：[Harness 驱动总览与扩展食谱](docs/HARNESSES.md)（[Codex](docs/harnesses/codex.md) · [Claude 与 Cursor](docs/harnesses/claude-and-cursor.md) · [pi 与 OpenCode](docs/harnesses/pi-and-opencode.md) · [多账号、额度与模型网关](docs/harnesses/accounts-and-gateway.md)） · [MCP 服务器](docs/MCP.md)
- **插件生态**：[插件开发速查与 SDK](docs/PLUGIN-DEVELOPMENT.md) · [隔离应用与设置页](docs/APP-PAGES.md) · [消息连接插件](docs/TRANSPORT-PLUGINS.md) · [官方插件市场仓库](https://github.com/latch-code/plugin-market)
- **架构与研发规范**：[架构总览与扩展食谱](docs/ARCHITECTURE.md) · [流式同步与重连](docs/STREAMING.md) · [界面设计系统](docs/DESIGN.md) · [测试与验收](docs/TESTING.md) · [AGENTS.md](AGENTS.md)

## 参与贡献

Latch 由独立开发者维护，小而聚焦的改动最容易快速审阅。

- 第一次来？先挑一个 [`good first issue`](https://github.com/latch-code/latch/labels/good%20first%20issue)，再读[贡献指南](CONTRIBUTING.zh-CN.md)：了解环境准备，以及如何通过临时 `--data-dir` 与 `--workspace` 安全调试而不触碰个人数据。
- 阅读 [AGENTS.md](AGENTS.md) 了解核心不变量，提交前运行 `pnpm check -- --plan` 按改动路径执行最小回归检查。
- 安全问题请私信发送至 [nirvanaxiaojie@gmail.com](mailto:nirvanaxiaojie@gmail.com)，不要开启公开 Issue。

## 许可证

源代码采用 [MIT 许可证](LICENSE)。Latch 的名称与图标不在该许可范围内；随产品分发的第三方组件与品牌图标保留各自原有许可证（[第三方许可说明](apps/web/public/licenses/README.txt)）。
