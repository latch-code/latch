<h1 align="center"><img src="apps/web/public/icon.png" width="44" height="44" alt="" valign="middle"> Latch</h1>

<p align="center"><strong>把电脑上的 Agent 放进同一个工作台，连接你的所有设备。</strong></p>

<p align="center">在你的所有 Mac 与 Linux 电脑上运行个人 Agent、多 Agent 协作聊天室、可复用团队编制与 24+ 编程 Agent——<br>用互动视图回复、先审阅后运行的插件与连接器扩展工作台，并在 iPhone 与 iPad 上随时跟进。</p>

<p align="center">
  <a href="README.md" lang="en">English</a> · 简体中文 · <a href="#快速开始">快速开始</a> · <a href="#文档">文档</a> · <a href="#参与贡献">参与贡献</a>
</p>

<a href=".github/readme/hero.webp">
  <picture>
    <source media="(max-width: 600px)" srcset=".github/readme/hero-mobile.webp">
    <img src=".github/readme/hero.webp" width="100%" alt="Mac 和手机上的 Latch。Mac 上三个 Agent 组成的团队在审查离线草稿，其中一个成员在等待批准；手机上是同一个成员请求运行测试命令，下面有拒绝和允许按钮。">
  </picture>
</a>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset=".github/readme/agents-dark.png">
    <img src=".github/readme/agents.png" width="450" alt="支持的 Agent 的图标：Codex、Claude Code、OpenCode、pi、DeepSeek Harness、Qwen Code、goose、Cursor、Antigravity、Grok Build、GitHub Copilot、Kimi Code、Kiro、Kilo、Cline、Auggie、Factory Droid、Devin、CodeBuddy、Hermes、MiMo Code、Qoder CLI、OMP、Mistral Vibe">
  </picture>
</p>

<p align="center"><sub>支持 Codex、Claude Code、OpenCode、pi、DeepSeek Harness、Qwen Code、goose、Cursor、Antigravity、Grok Build、GitHub Copilot、Kimi Code、Kiro、Kilo、Cline、Auggie、Factory Droid、Devin、CodeBuddy、Hermes、MiMo Code、Qoder CLI、OMP、Mistral Vibe，以及 <a href="docs/USAGE.md#先装好一个-harness">ACP 官方目录</a>中的任意 Agent。</sub></p>

Latch 在你的 Mac 或 Linux 电脑上运行一个 Host。Host 通过各 CLI 原生协议（`codex app-server`、Claude Agent SDK、`opencode serve`、`pi --mode rpc`）或 ACP 启动你已经装好、登录好的 Agent，并统一保存所有会话、记忆、定时与插件，因此 Mac 桌面端、浏览器与 iPhone/iPad 看到的是同一份实时状态。关掉窗口，Agent 会继续运行。

上图里，Codex 查完了草稿存储，Latch 内置 Agent 查完了断线重连，Claude Agent 要运行恢复测试，这条命令正在手机上等你批准。

## 能做什么

<table>
  <tr>
    <td width="42%">
      <h3>我的 Agent：点阵伙伴、协作聊天室与互动视图交付</h3>
      <p>从 9 个内置场景模板（如<strong>研发统筹</strong>、<strong>PR 审阅</strong>、<strong>CI 值班</strong>、<strong>Issue 分拣</strong>、<strong>发版跟进</strong>、<strong>依赖升级</strong>、<strong>每日简报</strong>）与 32 款会眨眼歪头的 11×11 点阵伙伴头像（13 种配色）创建个人 Agent，自带记忆、资料库、定时任务与<strong>专属技能</strong>。最多 8 位跨电脑 Agent 可在<strong>协作聊天室</strong>通过 <code>@提及</code> 自动接力、按需零开销创建工作树，并输出<strong>互动视图回复</strong>（图表、表单、分栏小页面与 <strong>MCP Apps</strong>）。支持派出工作树 Code 会话或团队编制（<code>start_code_session</code> / <code>start_team_preset</code>），完工自动回流并在卡片起草提交与 PR 一键交付，也可通过官方<strong>飞书 / Lark</strong> 等审阅连接器接入外部聊天。</p>
      <p><a href="docs/USAGE.md#我的-agent-工作台团队编制与通知中心">使用说明</a> · <a href="docs/ARCHITECTURE.md#我的-agent-与定时">架构文档</a></p>
    </td>
    <td width="58%"><img src=".github/readme/agents-loop.webp" width="100%" alt="从 9 个内置模板与 32 款点阵伙伴头像创建个人 Agent，在多 Agent 聊天室通过 @提及自动接力审查代码、展示 delta-v2 交互式压测卡片，并并行确认发版就绪状态。"></td>
  </tr>
  <tr>
    <td width="42%">
      <h3>可复用团队编制、多文件夹工作树与范围隔离</h3>
      <p>在「<strong>设置 › 团队编制</strong>」保存最多 32 套可复用的团队编制，每套包含 1–8 个带 <code>@呼号</code> 的角色，预设常驻职责、个人 Agent 或 Harness、思考强度、速率档位、权限档位、负责文件范围与「<strong>在…之后</strong>」先后依赖。支持<strong>一次为多文件夹项目里的每个仓库建好工作树并用完统一清理</strong>，支持「<strong>带队按角色派活</strong>」与「<strong>按角色直派</strong>」，嵌套子 Agent 可在只读面板查看完整对话，全部完成后先试合并检查冲突与越界改动再交回带队。</p>
      <p><a href="docs/ARCHITECTURE.md#团队与交接">文档</a></p>
    </td>
    <td width="58%"><img src=".github/readme/team.webp" width="100%" alt="在新建会话开启团队模式，选择 Codex 带队并填写验收要求，为三个成员分别指定 src/drafts、src/sync 与 test 范围及「在 1 之后」依赖；各成员在独立工作树完成后通过试合并检查并把结果交回带队。"></td>
  </tr>
  <tr>
    <td width="42%">
      <h3>多账号订阅、同一线程中途换号与额度重置卡</h3>
      <p>在「<strong>设置 → Harness</strong>」为 Codex、Claude Code、Qwen Code、OpenCode、pi、goose、Grok Build、DeepSeek Harness、Cursor 或 Antigravity 添加工作与个人账号，每个账号使用独立目录并走原生登录。在「<strong>额度与用量</strong>」查看各账号的套餐窗口与 token 用量：遇到限流且持有重置卡时，可直接点「<strong>使用重置卡</strong>」重置 Codex 窗口；共用会话记录的 Codex 或 Claude Code 账号可在同一条原生线程中途直接换号，也可随时切到 Ollama 等本机或远端模型服务。</p>
      <p><a href="docs/HARNESSES.md#同一个-harness-的多个账号">文档</a></p>
    </td>
    <td width="58%"><img src=".github/readme/accounts.webp" width="100%" alt="在额度与用量里对比两个 Codex 订阅账号（已用 96% 与已用 14%），打开输入框模型面板查看共用会话记录与 Ollama 服务，并在同一会话线程中途切换到 Codex · 工作账号继续执行。"></td>
  </tr>
  <tr>
    <td width="42%">
      <h3>换一个 Agent 接着做，查看折叠过程或引用过往会话</h3>
      <p>先让 Codex 查笔记为什么打开慢，再带着记录或交接摘要换给 Claude Code 写修复；也可以在输入框直接引用另一条过往会话让 Agent 自动查阅，已完成的工作步骤原地自动折叠、子 Agent 支持点开只读详情面板，并在运行中途实时引导或编辑已排队的消息与附件。</p>
      <p><a href="docs/ARCHITECTURE.md#团队与交接">文档</a></p>
    </td>
    <td width="58%"><img src=".github/readme/switch.webp" width="100%" alt="Codex 解释了打开笔记慢的原因。一个标记显示对话从 Codex 交给 Claude Agent，带上一轮的记录；Claude Agent 加上缓存，并报告测试全部通过。"></td>
  </tr>
  <tr>
    <td width="42%">
      <h3>按轮审阅，再交付</h3>
      <p>逐轮查看代码 diff（源码改动与生成产物分开展示），在某一行给 Agent 留言，或撤销整轮。准备好后，在「交付」面板暂存、提交、推送，用你的 <code>gh</code> 登录创建 GitHub PR，并把新的评审意见和失败 CI 检查带回当前会话继续跟进。</p>
      <p><a href="docs/ARCHITECTURE.md#改动与文件编辑">文档</a></p>
    </td>
    <td width="58%"><img src=".github/readme/changes.webp" width="100%" alt="Codex 的一轮把重连等待时间限制在 30 秒以内，旁边的「改动」面板显示这一轮两个文件的 diff 和「撤销本轮」按钮。"></td>
  </tr>
  <tr>
    <td width="42%">
      <h3>用先审阅后运行的插件扩展工作台</h3>
      <p>「<strong>Latch 官方</strong>」目录实时同步自 <a href="https://github.com/latch-code/plugin-market">latch-code/plugin-market</a>（含<strong>飞书 / Lark</strong>、<strong>上下文</strong>、<strong>发布检查记录</strong>、<strong>发布清单面板</strong>与<strong>交接清单</strong>），也支持从任意 npm 源、HTTPS 或 SSH Git 仓库（经本机 <code>ssh</code> 读取）、本地目录、插件包或「<strong>创造模式</strong>」安装。更新时逐行比对 diff，一次确认自动接好托管回环服务、隔离应用/设置页、模型提供与 Harness，并可按工具粒度管理第三方插件权限（每次确认 / 按会话 / 不再询问）。提供 <code>@latch-code/plugin-sdk</code>、<code>@latch-code/plugin-cli</code> 与 <code>--plugin-watch</code> 热重载。</p>
      <p><a href="docs/PLUGIN-DEVELOPMENT.md">插件开发</a> · <a href="docs/APP-PAGES.md">插件页面</a></p>
    </td>
    <td width="58%"><img src=".github/readme/plugins.webp" width="100%" alt="在插件市场从 Git 仓库查找本地模型路由插件，审阅高亮的服务源码与权限，一次确认完成安装与自动接线，并在设置页查看插件选项、运行中的托管服务和已接好的模型。"></td>
  </tr>
</table>

### 对话旁边

- **所有电脑在一个窗口与合盖交接预检。** 本机 Mac、Linux 服务器（npm `@latch-code/cli` 或经 SSH 确认后自动安装，托管持久隧道无需 HTTPS 证书）与另一台 Mac 的会话、个人 Agent、聊天室和看板共享**同一个侧栏**。把会话或任务交给云端电脑继续跑之前，支持**合盖前检查手机能否收到审批**，离开工位也能随时跟进。
- **统一看板与侧栏整理。** Agent 提议、待办及其关联会话、独立 Code/定时会话统一汇总在同一块看板，Mac、iPhone 与 iPad（「会话 | 看板」）体验对齐。宽窗口侧栏每组展示前 5 条会话，并提供「整理侧边栏」（按项目 / 按电脑 / 合并显示，按最近更新或创建时间排序）。
- **互动视图回复与自动显隐的侧边面板。** Agent 可直接给出图表、表单与小页面并在旁边分栏查看（支持 **MCP Apps**）。文件、终端（搜索输出并一键引用报错）、上下文（逐轮请求组成），以及浏览器（元素框选截图）和 iOS 模拟器面板（实时画面、点按/滑动叠加反馈、`device_boot` / `device_shutdown`、`device_ui_tree`）——Agent 调用工具时自动展开。
- **通知中心、跨设备已读同步与本机语音输入。** 桌面、网页与 iOS 统一提供通知中心（显示最新消息摘要，**一台设备读过其他设备同步已读**）与 5 项独立提醒开关，macOS 带菜单栏托盘，iOS 带灵动岛实时活动与锁屏推送（可走你自己的中继）；支持多项待审批安全确认框「一键允许全部」与本机语音听写。
- **操控这台 Mac、ACP 官方目录、接入旧会话与 MCP。** 支持从 ACP 官方目录浏览添加 Agent（附带离线快照），经 [Cua Driver](docs/MCP.md#操控这台-mac) 操作 Mac 应用，[接入](docs/HARNESSES.md#接入已有会话)历史会话，并直连 stdio 或远程 [MCP 服务器](docs/MCP.md)。

## 为长会话与零卡顿重写的底层性能

- **独立存储、细粒度并发与断线/重启自愈。** ACP 与内置存储全面改为单会话单文件并把大文件哈希移出事件循环；Host 拆分为 10 个有序锁域与按项目公平读写锁，升级 **ACP v2 双栈驱动**、**通用原地正文恢复与有界自动续写**，Host 重启或断线时保留当前对话并自动接上。
- **`delta-v2` 增量流与尾部分页加载。** 选中会话自动协商 `x-latch-state: delta-v2`（2,001 条消息的会话单次工具更新传输从 ~988 KB 降至 ~713 B），打开长会话先取 `history=tail`（~34 KB 对比 ~1.8 MB）并按需向上翻页，配合行字节编码缓存复用、Brotli/Gzip 预压缩与 ETag 304。
- **零跳动的 Web 与桌面端渲染。** 超过 40 轮自动启用视口虚拟化，工作台与「我的 Agent」侧栏抽屉热保活，150 ms 悬停预读，单调度器驱动 32 款点阵伙伴头像零 React 重绘，桌面端先开窗再续期。
- **纯原生 Swift iOS 流畅度与稳态交互。** 纯 SwiftUI 与 TextKit 2 结合单遍 `NativeJSONReader`、UTF-8 字节级 SSE 切片、0 ms 首发 / 24 ms 尾随渲染节拍；**展开折叠步骤与群聊持续回复零滚动跳动**，支持 5 秒撤销、标为未读、iPad 外接键盘快捷键、0 ms 看板与 12 会话加密资料库缓存及 30 秒内切后台瞬间恢复。

## 快速开始

> [!IMPORTANT]
> Mac 应用提供签名并公证的安装包（Apple 芯片，支持已验证的应用内就地更新）；无界面 Linux Host 可从 npm（`@latch-code/cli`）安装或经 SSH 自动装好。iPhone 与 iPad App 从源码构建（尚未上架 App Store）。见[现状](#现状)。

**1. 装好一个 Agent 并登录。** 任选一个支持的 Agent，以 Codex 为例：

```sh
npm i -g @openai/codex
codex login
```

其他 Agent 的命令见[各 Agent 的安装方式](docs/USAGE.md#先装好一个-harness)。

**2. 获取 Latch。**

- **Mac 应用**（Apple 芯片，macOS 15 及以上）。[下载 `Latch-arm64.dmg`](https://github.com/latch-code/latch/releases/latest/download/Latch-arm64.dmg)，把 Latch 拖入「应用程序」后打开。应用自带 Node.js，并自动启动 Host，不需要另外安装任何东西。要运行本文的 `pnpm latch …` 与 `pnpm stop`，先在「设置 › 通用 › 命令行」链接命令，再改用 `latch …` 与 `latch stop`。
- **Linux 服务器**（x64 或 arm64，Node.js 24.22.1 或更新的 24.x）。在 Mac 上经 SSH 添加这台服务器，确认后 Latch 会自动装好；也可以自己从 npm 安装。它在后台运行、没有窗口，在 Mac 应用里使用。

  ```sh
  npm install --global --ignore-scripts @latch-code/cli
  latch host serve --daemon
  latch host doctor
  ```

- **从源码**（Mac 或 Linux）。需要 Node.js 24.22.1、pnpm（已装较新版本即可，在仓库里会自动切换到固定的 11.28.6）、Go 1.26.10，macOS 上还需 Xcode 命令行工具。在本仓库根目录运行：

  ```sh
  pnpm install
  pnpm build
  pnpm desktop    # macOS 桌面端（Linux 服务器可运行 `pnpm start`）
  ```

  已经在用正式版？`pnpm desktop:dev` 可同时打开独立开发窗口，单独保存会话、设备登记和默认工作区。要让源码版使用日常数据，先看[版本切换与本机确认](docs/USAGE.md#正式版与源码版一起使用)，确认旧版能否读回新数据。

**3. 开始一个会话。** 打开「新会话」，选择 Agent（或直接选用保存好的**团队编制** / 切换到「**我的 Agent**」），添加项目文件夹。可以先问一句：「这个项目在哪里处理错误？举一个例子。」

想先看看界面，可以跳过第 1 步，从源码启动演示模式。它使用模拟模型，文件工具仍会读写你选择的文件夹。

```sh
pnpm desktop -- --demo
```

## 连接手机与 Linux 电脑

- **iPhone 或 iPad App。** 从源码构建 App，让两台设备连入同一局域网。在 Mac 的 Latch 里打开「设置 → 设备 → 显示二维码」，用 App 扫码，在 Mac 上确认。配对后可通过自建中继从其他网络连回这台 Mac（Linux 服务器运行 `pnpm latch relay setup linux`，支持域名或裸 IP 自动证书，也可部署到 Cloudflare）。[iOS 源码](native/ios) · [中继配置](docs/RELAY.md)
- **经 SSH 连接 Linux 服务器。** 在 Mac 桌面端打开「设置 → 电脑 → 添加电脑」，输入 `user@host[:port]`（或直接点选 `~/.ssh/config` 主机）即可一步配对；Linux 上还没有 Latch 时，先让你核对再安装，不用克隆仓库，也不用先手动启动。未配置 HTTPS 时自动建立托管 SSH 隧道。Linux 端涉及本机确认的操作可在独立 SSH 终端运行 `pnpm latch confirm` 批准。
- **手机浏览器。** 用自己的 HTTPS 证书启动 Host，运行 `pnpm latch device invite`，用手机扫码，再在 Mac（Touch ID）或 Linux（`pnpm latch confirm`）确认连接。[配置 HTTPS](docs/USAGE.md#手机接入https)

## 安全

- **信任在连接时建立一次。** 新 Host 上第一个桌面端连接时不需要确认；之后每台新设备连接或扩权，macOS 经 Touch ID 或登录密码确认，Linux 在独立交互终端经 `pnpm latch confirm` 确认。存在活跃完全访问（L3）会话时附带警告并升级确认。
- **密钥留在 Host 电脑上。** 模型密钥与插件秘密设置只在 Host 所在电脑填写，保存在 `0600` 文件里，从不发给页面或其他设备。每台设备持有自己的密钥，Host 只保存公钥和凭据哈希。
- **按工具粒度的插件信任与哈希链审计。** 第三方插件工具默认每次确认，放宽到「按会话」或「不再询问」需经本机确认；所有授予或使用权限的操作先写进哈希链审计记录（「设置 → 数据 → 安全记录」，可用 `pnpm latch audit verify` 校验）。
- **Latch 不是沙箱。** Agent 与插件以你的系统用户权限运行。审批、路径检查与出站策略是 Latch 内部的规则，工作树也只分开文件。

详见[安全边界](docs/USAGE.md#安全边界)与[安全模型](docs/ARCHITECTURE.md#安全模型概览)。

## 现状

| | 现状 |
| --- | --- |
| Mac | 签名并公证的应用（Apple 芯片，macOS 15 及以上）在 [Releases](https://github.com/latch-code/latch/releases) 下载，点侧栏更新提示即可就地下载安装并查看更新日志，兼容插件在更新后保持启用。也可从源码运行。 |
| Linux | 无界面 Host 与 CLI 在 npm 上提供（`@latch-code/cli`，x64 与 arm64），从 Mac 应用添加服务器时也会自动安装。Mac 应用经 SSH 配对并自动建立托管隧道（无需 HTTPS 证书），浏览器与手机经 HTTPS 接入；本机确认在终端运行 `latch confirm`。也可从源码运行。暂未提供 polkit 图形确认弹窗。 |
| iPhone 与 iPad | 从源码构建并与 Mac 配对。纯 SwiftUI 与 TextKit 2 原生构建，已支持统一原生看板（「会话 \| 看板」）、多 Agent 聊天室与互动卡片、展开步骤零跳动、5 秒撤销与 iPad 快捷键、子 Agent 只读会话、视频附件（自动去除共享元数据）、通知中心（跨设备已读同步）、本机语音听写，以及[锁屏提醒和实时活动](docs/IOS-NOTIFICATIONS.md)（可走自建中继）。尚未上架，真机投递与交互待验收。 |
| 其他设备 | 任何浏览器，经你自己提供证书的 HTTPS。Latch 不生成证书，也没有明文 HTTP 接入。 |
| Windows | 尚未实现：Host 需要放 `host.sock` 的每用户运行目录，Windows 上还没有实现。 |
| Android | 还没有 Android App，目前先做 iPhone 与 iPad；Android 手机可以经浏览器用 HTTPS 连接。 |
| 中继 | 没有官方中继，用 Linux 服务器（`pnpm latch relay setup linux`，支持域名或裸 IP）或你自己的 Cloudflare 账户[自建](docs/RELAY.md)。 |

详见[平台限制与尚未实现](docs/USAGE.md#平台限制与尚未实现)。

## 常见问题

**Latch 会改我的 Agent 配置吗？** 不会。它使用你安装的 CLI 和它自己的登录（或你在 Latch 里为额外账号创建的独立目录），配置单独保存，不修改 CLI 的全局配置，也不注册全局 hooks。

**需要账号或云服务吗？** 不需要。设备、权限和会话都由 Mac 或 Linux 上的 Host 决定。中继只转发端到端加密的连接，运营方仍能看到 IP、时间和填充后的大小。

**关掉窗口会怎样？** Host 和 Agent 继续运行。`pnpm stop`（Mac 应用用 `latch stop`）停止 Host；有会话正在运行或等待审批时它会拒绝，加 `--force` 才继续。

**手机要和 Mac 在同一网络吗？** 只有 App 第一次配对时需要，或者用数据线连接 Mac 并打开个人热点。之后能直连就直连，否则经你的中继。

## 文档

- [使用说明](docs/USAGE.md) · [Agent 接入、多账号、模型、重置卡与权限](docs/HARNESSES.md)
- [接入自定义 ACP Agent](docs/USAGE.md#先装好一个-harness) · [使用自己的模型服务](docs/USAGE.md#模型服务)
- [MCP 服务器](docs/MCP.md) · [插件开发](docs/PLUGIN-DEVELOPMENT.md) · [插件页面](docs/APP-PAGES.md) · [传输插件](docs/TRANSPORT-PLUGINS.md) · [官方插件市场仓库](https://github.com/latch-code/plugin-market)
- [我的 Agent、记忆、专属技能与定时任务](docs/ARCHITECTURE.md#我的-agent-与定时) · [外观设置](docs/CUSTOMIZATION.md)
- [架构](docs/ARCHITECTURE.md) · [流式消息与重连](docs/STREAMING.md) · [界面设计](docs/DESIGN.md) · [测试](docs/TESTING.md)

## 参与贡献

Latch 由一个人维护，小而聚焦的改动最容易审阅。

- 先读[贡献指南](CONTRIBUTING.zh-CN.md)：环境准备、怎样不碰自己的数据运行 Latch、要跑的检查与 PR 流程都在里面。
- [AGENTS.md](AGENTS.md) 有代码地图、命令，以及改动必须守住的规则。[测试](docs/TESTING.md)说明了每类改动要跑哪些用例。
- [架构](docs/ARCHITECTURE.md)说明 Host、各客户端和 Agent 怎样配合。

> [!NOTE]
> 我是独立维护者，不一定每天都能处理 GitHub Issues。如果问题很紧急或阻塞了你，可以直接发邮件到 [nirvanaxiaojie@gmail.com](mailto:nirvanaxiaojie@gmail.com)。安全问题请发邮件，不要开公开 Issue。

## 许可证

源代码采用 MIT 许可证。Latch 的名称与图标不在该许可范围内。随产品分发的第三方组件与品牌图标保留各自的许可证。[MIT 许可证](LICENSE) · [第三方许可说明](apps/web/public/licenses/README.txt)
