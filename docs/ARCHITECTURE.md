---
description: Host 与客户端的整体架构：哪个文件负责哪个机制、workspace 项目与运行环境、安全模型概览、各功能的安全规则、Host 进程与数据目录、会话级别、路径与项目目录、Harness 路由、审批与取消、持久化、桌面端与其他电脑、HTTP API 的路由与权限、兼容标识与尚未实现。
sources:
  - apps/host/src
  - apps/host/scripts
  - apps/desktop/src
  - apps/web/src/core
  - apps/web/src/settings/DataSettings.tsx
  - apps/web/src/deletionCopy.ts
  - apps/web/src/agents
  - apps/web/src/teams
  - apps/web/src/handoffs
  - apps/web/src/panel
  - apps/web/src/composer/workspaceRecovery.ts
  - apps/web/vite.config.ts
  - packages/protocol/src
  - packages/sdk/src
  - packages/core/src
  - native/macos
  - native/ios/Latch.xcodeproj
  - native/ios/App/PrivacyInfo.xcprivacy
  - native/ios/App/Latch.entitlements
  - native/android/app
  - native/android/core
  - scripts/boundaries.ts
  - pnpm-workspace.yaml
  - tsconfig.json
  - .oxlintrc.json
  - knip.json
---
# Latch 架构

Latch 由一个 Host 与任意数量的客户端组成。Host 持有会话状态、执行权限、密钥与设备登记；Electron 窗口、浏览器和手机经 HTTP 与 SSE 连接 Host。工具始终在 Host 所在的电脑上执行。

iOS 与 Android 工作台优先尝试当前网络的直连入口，也可经配置好的中继连接。中继先连上时，后续发现直连且连接空闲，会在后台尝试切回。[原生选路](RELAY.md#同一网络怎样判断)

信任在连接设备时建立一次：之后每台设备只受自己的设备权限（scope）限制，都不弹确认。需要在执行端电脑上经本机确认（Touch ID 或登录密码）的操作见「安全模型概览」。模型服务密钥只在桌面端填写。

```text
Latch 桌面端（Electron 主进程）     这台电脑上的浏览器（按远程处理）  其他设备的浏览器 / 桌面端
        │ host.sock                  │ 127.0.0.1 / ::1                  │ HTTPS（运营者提供的证书）
        ▼                            ▼                                  ▼
Host（apps/host/src/server.ts）
  监听入口 · 设备认证与权限 · 本机确认 · 审计 · HTTP API · 静态页面 · 配置 · 插件管理
        │
        ▼
HarnessHub（apps/host/src/hub.ts）── 每个会话路由到它所属的 Harness
  ├─ standard：内置执行循环（packages/core/src/runtime.ts），逐项询问（L1）
  ├─ ACP Agent：每个启用的 Agent 定义一个 Driver（packages/harness-acp），完全访问（L3）
  └─ 插件 Harness：--plugin 加载的其他 HarnessDriver，完全访问（L3）
        ▲
Cordis Context → 每个插件一个 fiber → 清理 effect
  └─ 插件注册 Provider / Tool / HarnessDriver / Transport，Registry 负责租约与替换
```

Provider 负责模型协议转换；Tool 执行一种操作；HarnessDriver 提供完整的 Bridge，可以拥有自己的执行循环、存储与外部进程。

## 代码地图

目录的职责见根 `AGENTS.md`。下表只列哪个文件负责哪个机制。

| 机制 | 源码 |
| --- | --- |
| Host 的组合、`handleApi` 与未拆出的路由 | `apps/host/src/server.ts` |
| 按领域分组的路由模块及其次序 | `apps/host/src/routes/`（`registry.ts`、`index.ts`） |
| 监听入口与 HTTPS 证书热加载 | `apps/host/src/listeners.ts` |
| 限流与访问错误 | `apps/host/src/access.ts` |
| 配置文件读写、模型服务管理 | `apps/host/src/config.ts`、`providers.ts` |
| 运行状态通告、流量计数、事件循环与内存、时间机器排除 | `apps/host/src/lifecycle.ts`、`traffic.ts`、`loop-health.ts`、`backup.ts` |
| 设备与登记、Host 身份、编码与签名 | `apps/host/src/auth.ts`、`identity.ts`、`crypto.ts` |
| 本机确认 | `apps/host/src/presence.ts`、`presence-reason.ts`；组件 `native/macos/LatchPresence.swift` |
| 审计与动作表 | `apps/host/src/audit.ts`、`audit-actions/` |
| 安全策略、出站策略 | `apps/host/src/policy.ts`、`egress.ts` |
| 用 Harness CLI 自己的密钥读厂商余额（只有 DeepSeek Harness，见 [HARNESSES](HARNESSES.md#deepseek-harness-的余额)） | `apps/host/src/cli-quota.ts` |
| Harness 的新版本提示：npm 注册表的 dist-tags、Homebrew 的 formula 与 cask、Claude 的更新通道（见 [HARNESSES](HARNESSES.md#新版本提示)） | `apps/host/src/harness-updates.ts` |
| 从 Harness CLI 自己的会话日志读 Latch 所启会话一轮的 tokens（只有 DeepSeek Harness，见 [HARNESSES](HARNESSES.md#deepseek-harness-的会话日志)） | `apps/host/src/cli-usage.ts` |
| goose、DeepSeek Harness、Qwen Code 自己的存储：重新打开 goose 会话前的检查、goose 一轮的 tokens、删除 Latch 自己开的会话、Qwen 自更新的指纹（见 [HARNESSES](HARNESSES.md#cli-自己的存储)） | `apps/host/src/cli-stores.ts` |
| DeepSeek Harness 自己组合出的配置（`--dump-config`），余额、日志与删除的前提 | `apps/host/src/dsh-config.ts` |
| 路径、项目文件夹、会话文件夹与工作树 | `apps/host/src/paths.ts`、`projects.ts`、`session-folders.ts`、`worktrees.ts`、`data-entries.ts` |
| 风险分级、会话文件裁决 | `apps/host/src/risk.ts`、`files/` |
| 模型网关、用量与预算、工具网关 | `apps/host/src/model-gateway.ts`、`model-gateway/`、`model-usage.ts`、`turn-usage.ts`、`usage-stats.ts`、`model-budgets.ts`、`tool-gateway.ts` |
| `host.json`、数据目录锁、经 `host.sock` 核对 Host | `apps/host/src/host-state.ts` |
| 多 Harness 路由、会话元数据与回执、权限级别、生命周期事件 | `apps/host/src/hub.ts`、`session-meta.ts`、`harness-trust.ts`、`session-lifecycle.ts` |
| 内置插件 | `apps/host/src/plugins/`：`providers/{openai-compatible,openai-responses,anthropic,demo}`（共用 `http.ts`、`service.ts` 与三个 `*-wire.ts`）、`tools/{workspace-files,safe-tools,questions,browser}`、`standard` |
| 启动、停止、`pnpm latch`、桌面启动器、Host 构建选项 | `apps/host/scripts/start.ts`、`stop.ts`、`latch.ts`、`desktop.ts`、`host-bundle.ts` |
| Bridge 接口与扩展接口（Provider、Tool、插件、HarnessDriver、Transport、`AppError`） | `packages/sdk/src/bridge.ts`、`plugins.ts`、`harness.ts`、`transports.ts`、`errors.ts` |
| 浏览器 DTO、预设、安全文本、「这台电脑」的判定 `isLocalListener` | `packages/protocol/src/types.ts`、`presets.ts`、`agent-presets.ts`、`text.ts`、`listeners.ts` |
| Cordis 生命周期、能力冲突、租约、分阶段替换 | `packages/core/src/registry.ts` |
| Standard 的模型循环、审批、取消与快照存储 | `packages/core/src/runtime.ts`、`store.ts` |
| `canonicalJson`、`sha256Hex`、原子写入、日志脱敏 | `packages/core/src/node-kit/` |
| ACP Driver：会话、进程与协议、权限配置 | `packages/harness-acp/src/runtime.ts`、`runtime/`、`wires/`、`profiles/` |
| 桌面端：窗口与协议、经 `host.sock` 转发并附加凭据 | `apps/desktop/src/main.cjs`、`proxy.cjs`、`preload.cjs` |
| 桌面端：设备密钥与凭据、Host 核对 | `apps/desktop/src/credentials.cjs`、`host.cjs` |
| 桌面端：其他电脑 | `apps/desktop/src/computers.cjs`、`remote-proxy.cjs` |
| 桌面端：Host 的生命周期、通知、更新 | `apps/desktop/src/lifecycle.cjs`、`notifications.cjs`、`updater.cjs` |
| 桌面端：添加文件夹、文件的本机动作与编辑器、预览浏览器 | `apps/desktop/src/folders.cjs`、`files.cjs`、`editors.cjs`、`browser.cjs` |
| 页面中无布局的核心（通信、同步、阅读位置、安全文案、本机确认流程） | `apps/web/src/core/` |
| 兼容入口 `latch/plugin-sdk`、`latch/harness-sdk` | `src/plugin-sdk.ts`、`src/harness-sdk.ts` |

### Workspace 项目

仓库是 pnpm workspace。每个项目的目录、运行环境与可用的 workspace 包只写在 `scripts/boundaries.ts` 的 `PROJECTS`；仓库根 `latch` 也有一行（兼容入口、仓库脚本与 `tests/`）。每个项目在 `package.json` 中用 `"latch": { "env": … }` 声明运行环境（`isomorphic`、`browser`、`node`、`electron-main`、`workerd`；仓库根不声明）。`workerd` 是 Cloudflare Workers（`apps/relay-edge`），只能用同构包。

`pnpm check:boundaries` 按这张表检查：

- 每个 workspace 项目都在表中、位于表中的目录，声明的运行环境与表一致；表中的项目都在 workspace 中。
- 对 workspace 包的依赖都在表允许的范围内，写成 `workspace:*`，且被依赖的包能在该环境运行（浏览器与同构项目不能依赖 Node 项目）。devDependencies 只由测试与工具加载，可以是 Node 项目。
- `@latch-code/` 下的名称只能是 workspace 项目；仓库根不能被依赖。
- 标为只供测试的项目（`@latch-code/testkit`、`@latch-code/e2e`）只能写在 devDependencies。
- iOS 的 `LatchScreens` 专用代码只出现在 `native/ios/Screens/` 或 `native/ios/App/` 的 `#if LATCH_SCREENS` 中，不进共享核心。
- Android（`native/android/`）全项目纯 Kotlin（不含任何 `.java` 源码）；`screens` 变体专用代码与夹具标记只出现在 `native/android/app/src/screens/` 中，不进 `product` 变体或 `:core` 共享核心。

`.oxlintrc.json` 的 `no-restricted-imports` 与 `import/no-cycle` 守住导入边界，违反时 `pnpm lint` 失败：

- workspace 项目只经包名与 `exports` 导入，不经相对路径进入 `apps/`、`packages/` 或 `e2e/`。
- 只有 `packages/core/src/registry.ts` 与它的契约测试 `tests/registry.test.ts` 导入 `cordis`；升级 Cordis 只改注册表，以契约测试为闸门。
- `packages/core/src/node-kit/` 只导入 `node:` 内置模块与本目录的文件。
- `apps/web/src/core/` 只导入本目录的文件、`react` 与 `@latch-code/protocol`。
- 只有测试导入 `@latch-code/testkit` 与测试目录中的文件。
- 内置插件目录（`apps/host/src/plugins/<种类>/<id>/`）只导入 `@latch-code/sdk`、`@latch-code/protocol`、已安装的包、本目录与种类目录下的共用文件；Standard 是唯一可用 `@latch-code/core` 的插件目录。

其他规则：

- **knip。** 未声明与无法解析的导入是错误；第二遍以 `--strict` 只用每个项目自己的 `dependencies` 检查生产代码，因为 Node 会沿目录向上找到根 `node_modules` 中未声明的包。knip 只静态读取 `apps/web/vite.config.ts`，不执行它（执行时会读取默认数据目录）。
- **包入口。** 包只经 `package.json` 的 `exports` 导入，入口都指向 TypeScript 源码。`@latch-code/protocol/types`、`@latch-code/sdk/plugins` 与 `@latch-code/sdk/harness` 是只含类型的入口；兼容入口与 SDK 的类型文件不经包的入口 `index.ts`，因为外部项目没有开启 `allowImportingTsExtensions` 时不能检查 `export *` 再导出的 `.ts` 文件。
- **Host 构建。** `apps/host/scripts/host-bundle.ts` 把 workspace 包打进 bundle，根 `package.json` 声明的已安装依赖保持为外部导入，所以 workspace 项目运行时用到的已安装依赖也由根项目声明。入口引到测试代码时构建失败（见 [TESTING.md](TESTING.md#构建产物检查)）。
- **只剥离类型加载的模块。** Vite 把 `vite.config.ts` 引到的 workspace 包与 `@latch-code/host/paths`、`host-state`、`env` 留给 Node 只剥离类型后加载，所以这些代码开启 `erasableSyntaxOnly`：不用 enum、namespace 与构造函数参数属性。
- **程序目录。** `latchCodeRoot()` 从模块所在目录向上找根包的 `package.json`（名称见「兼容标识」），越过各项目自己的 `package.json`。
- **目录组件。** `latch-files` 构建到临时文件，签名并自检通过后才原子替换旧产物；自检失败保留旧版本。
- **家组件。** `latch-home` 只为 Agent 的家做三件事：计数、写成 zip（不压缩）与按预期计数永久删除；同样构建到临时文件、临时签名（`codes.latch.home`）、自检通过才替换。自检在临时目录里打包、在删除途中把一个子目录换成指向外部的链接，确认外部文件仍在。它不在本机确认组件的固定身份里，构建它不影响 `latch-presence`。删除的规则见「我的 Agent 与定时」。

### 插件与能力组合

插件是用户组合并启停功能的单位：一个包可以同时注册 Provider、Tool、HarnessDriver、技能、数据面板与会话面板，Cordis fiber 是统一的生命周期拥有者。包的格式、应用内自定义插件的草稿与批准、技能与面板见 [PLUGIN-DEVELOPMENT.md](./PLUGIN-DEVELOPMENT.md)。

- 激活失败撤回整个包；运行租约固定旧代，替换提交后新请求使用新代。
- Host 模块与 UI 模块都是用户显式加载的可信代码，分别拥有 Host 进程与当前页面的权限；挂载位置、上下文接口和错误边界都不构成安全隔离。
- 客户端模块是发给所有查看设备的内容，不能携带 Host 私密数据。

## 运行环境

每个文件只按它实际运行的环境做类型检查。`pnpm typecheck` 运行 `tsc -b`，根 `tsconfig.json` 只引用以下配置：

| 环境 | 配置 | 代码 | 类型 |
| --- | --- | --- | --- |
| 同构 | `tsconfig.isomorphic.json` | `packages/protocol`、`packages/link-wire/src`、`packages/relay-core/src` | 只有标准库，没有 DOM，不加载 Node 类型 |
| Workers | `tsconfig.workerd.json` | `apps/relay-edge/src` | 只有标准库与手写的平台接口（`platform.ts`），不加载 Node 或厂商类型 |
| 插件 SDK | `tsconfig.sdk.json` | `packages/sdk` | Node ES 模块，无 DOM；`isolatedDeclarations`：导出须写明类型 |
| Core | `tsconfig.core.json` | `packages/core` | Node ES 模块，无 DOM |
| 浏览器 | `tsconfig.web.json` | `apps/web/src`、`packages/ui/src`、`packages/app-sdk/src` | DOM，不加载 Node 类型 |
| 官网 | `tsconfig.site.json` | `apps/site/src` 的 `.ts`（`.astro` 由 Astro 编译，不在此检查） | DOM，不加载 Node 类型 |
| Host | `tsconfig.host.json` | `apps/host/src`、`apps/host/scripts`、`apps/relay/src`、`apps/relay/scripts`、`apps/relay-edge/scripts`、`packages/link-client/src`、`packages/harness-acp/src`、兼容入口、`scripts`、根目录的 `*.config.ts`、`apps/web/vite.config.ts`、`apps/site/astro.config.ts`、`apps/site/scripts` | Node ES 模块，无 DOM |
| 只剥离类型加载的 Host 模块 | `tsconfig.strip.json` | `apps/host/src/paths.ts`、`host-state.ts`、`env.ts` | 同 Host，另开启 `erasableSyntaxOnly` |
| 桌面端 | `tsconfig.desktop.json` | `apps/desktop/src` | Electron 与 Node 的 CommonJS，用 `checkJs` 检查，无 DOM |
| 测试 | `tsconfig.tests.json` | `tests`、`e2e`、各项目的 `test`、`packages/testkit` | Node 与 DOM |

- 同构包在自己的环境中检查，使用 DOM 或 Node 的全局变量都会报错。
- 部分依赖的类型声明会把 Node 的全局类型带进浏览器程序，类型检查拦不住 `process` 或 `Buffer`。`.oxlintrc.json` 补上这一层：浏览器与同构代码不得使用 Node 全局变量与内置模块，ES 模块不得使用 `require`、`__dirname` 等 CommonJS 全局变量。
- esbuild 不跟随根配置的引用，Host 构建显式使用 `tsconfig.host.json`。

## 安全模型概览

Latch 的安全边界是「谁能让 Host 做什么」，不是对执行代码的隔离：

- **Host 是唯一权威。** 每个请求的身份只来自接受连接的监听入口与设备凭据。
- **设备各自持有密钥。** 每台设备在登记时生成自己的密钥，Host 只保存公钥与凭据哈希。
- **只有 `host.sock` 算这台电脑。** 回环端口也可能被转发到别处，所以回环与其他入口一样按远程处理。
- **能力按设备分级。** 设备权限决定能调用哪些接口，这是唯一的限制；监听入口决定能否扩大权限；会话级别（L1 / L3）说明 Latch 是否逐项把关。
- **本机确认只留给真实边界。** 动作只有 `PRESENCE_ACTIONS`（`apps/host/src/presence.ts`）列出的：
  - 连接新设备（`device.enroll`、`device.enroll-native`）与扩大设备权限（`device.grant`）；
  - 加入出站地址（`policy.change`）与确认新的模型服务地址（`provider.confirm-origin`）；
  - 选择或更换 npm 插件仓库（`policy.change`）；
  - 应用含执行内容的自定义插件（`plugin.package.apply`）；
  - 新增或放宽 MCP 服务器（`mcp.server.apply`，见 [MCP.md](./MCP.md)）；
  - 与预设不同的 Harness 命令、参数与变量，或预设命令解析到另一个程序（`harness.command.apply`，见 [HARNESSES.md](./HARNESSES.md)）。预设的原样命令与预设模型服务的 HTTPS 地址空闲时不确认，审计照写（stepup `preset` 或 `none`）；L3 运行或等待时升级为系统确认（Touch ID / 密码）并附带活跃 L3 警告。
- **确认只在这台电脑上发起。** 只有经 `host.sock` 认证的已登记设备能发起；设备登记是唯一例外，而 `host.sock` 以外的登记还要先有一次性邀请。macOS 使用 `latch-presence` 原生确认窗口；Linux 默认启用命令行本机确认（`CliPresenceBackend`，`policy.json` 的 `presence.backend: 'cli'`），由本人在独立的系统或 SSH 交互终端运行 `latch confirm` 核对摘要与预览哈希后批准（禁止在 Latch 终端或 `tmux`/`screen`/`zellij` 内确认）。原生手机跨私网子网登记时，手机和 Mac 的系统确认窗口核对绑定本次登记及设备公钥的六位数字。只有通过系统确认和设备签名才完成登记。见 [手机直连](RELAY.md#同一网络怎样判断)。从未有过设备时，桌面端在 `host.sock` 上的第一次连接不需要确认。有完全访问会话在运行或等待时，匿名/未受邀的本机登记、CLI 签发邀请（含 `--ssh --public-key` 预批准邀请）与首次自动登记被拒绝（409 `presence-blocked`）；已认证本机桌面端操作及桌面端邀请登记经系统确认继续，并在确认单上显示当前活跃完全访问会话警告。
- **不弹确认的操作只留审计。** 开始 Agent、放宽模式、批准操作、改 Harness 的名称与开关：Agent 是没有沙箱的可信代码，审批是人选择的看管程度。
- **先审计再执行。** 授予或执行权限的操作先写入审计记录，写入失败则拒绝执行；降低权限的操作从不因审计失败而受阻。

模型网关是独立的回环端口，每个 Harness 进程一份凭据，密钥只在 Host 向已确认服务发请求时注入；规则见「模型网关」。

### 文件差异的数据范围

数据范围有三档：`work` 只能打开会话提到过的文件；`files` 是会话与项目的文件：浏览、读写已保存项目与会话文件夹里的文件和改动，私有会话留下的工作树除外；`all` 还包括私有会话与 Agent、终端和接入其他 CLI 的会话。新登记的浏览器默认 `files`（可以在登记时要更少），这台 Mac 与手机是 `all`（iPhone App 把 `all` 以外都当作不能读文件）；已登记的设备保留原范围，扩大要在 Mac 上经 `device.grant`，缩小随时生效。

`dataScope: 'work'` 的设备读取详情、历史、审批快照与事件流时，Host 省略文件差异正文及文件编辑参数中的内容，只保留动作、路径与结果元数据。`files` 的设备只在工具指名的路径都在会话文件夹内（解析符号链接后）时收到正文，否则同 `work`；`all` 保留完整内容。实时发送和原生重放均按发送时的范围投影，重连时重新核对路径。投影不改变 Driver 的历史、真正的审批参数与模型输入。快照读取期间数据范围变化时返回 `device-scope-changed`，要求重新读取。协议见 [STREAMING.md](STREAMING.md#文件差异的设备投影)。

这不是对会话文字的信息流隔离：消息正文、命令输出与 MCP 结果不凭文本猜测删除，可信本机 Agent 仍能在这些渠道转述内容。

### 不防御的情况

- 插件、ACP Agent 与第三方 Harness 是可信本机代码，没有操作系统沙箱，它们自己的网络访问不受出站策略约束。
- 同一系统用户的进程可以连接 Host、访问数据目录并改写审计记录；哈希链只能让篡改被发现。
- 邀请链接被他人看到时，对方可以在有效期内抢先使用。
- 回环浏览器的凭据会随请求发往同一主机名上其他端口的服务。

## 各功能的安全规则

各功能改动时必须守住的规则。怎样实现以源码与测试为准；路由的权限另见「HTTP API」。

### 模型网关

- **凭据。** `lmg1.` 凭据绑定会话、服务、入口协议与模型列表，只开放自己协议的路径；Host 内存只存哈希。它不进参数、私有文件、URL、日志、审计、SSE、启动预览与持久化的会话，只经 profile 允许的环境变量（`envNames`）交给进程；profile 写出没列出的变量时拒绝启动。准备失败撤销已建的凭据，Harness 版本无法确认或低于最低版本时在发凭据之前拒绝。
- **不是浏览器入口。** 带 `Origin` 或浏览器 `Sec-Fetch-*` 标记的请求 403 `gateway-origin`，不返回 CORS 头。请求体、错误正文与等待队列都有上限。
- **转发。** 入站认证、Cookie 与未列出的头不转发，回复只留列出的头；上游不跟随重定向。读完请求体后、发出之前再核对凭据与服务指纹；排队不是授权，取得名额后重新核对，不发旧密钥。回复（含成功的 JSON 与跨字节块的 SSE）去掉真实密钥的原文及其转义、编码与截断形式。
- **不替 Agent 做事。** 网关不执行工具、不下载图片 URL，服务端工具不由 Host 代执行。转换不了的内容在出站前 400，不悄悄删掉；失败不变成空的成功。带服务端状态或可能已在服务端执行过的请求不发给另一个服务，也不发第二次。
- **客户端工具搜索。** Responses 入口的请求带 `execution: "client"` 的 `tool_search`，或历史里有它的调用与结果时，服务看到的是普通函数 `latch_tool_search`（`latch_` 前缀保留，请求里同名的工具或调用 400）。历史里的 `tool_search_call` 与 `tool_search_output` 成为这个函数的调用与结果，结果是一行载入的工具名（转换路线写服务看到的名字）；结果里的工具去掉 `defer_loading`，按命名空间与名字去重后并入工具列表。每次都从请求自己的历史重新推出，网关不留状态。模型对它的调用以 `tool_search_call`（`arguments` 为对象，不是 JSON 对象时这一轮失败）交回，流式与整段回复相同。转换路线在进入 IR 之前这样改写；同协议转发只在用到客户端搜索时改写请求与回复（这个调用的 `function_call_arguments` 事件不交回），其余请求照旧逐字节转发。服务端执行的 `tool_search` 照旧作为托管工具。
- **推理封装。** `latch2.` 是带 HMAC 的来源封装，不是加密；签名 key 只在 Host 内存，封装只回放给签发它的服务与模型。
- **换服务。** 交给另一个候选前写 `task.model.fallback`，会话换路线前写 `task.model.route-changed`，写不进就不换；路线由 Host 给出，客户端给不了地址或协议。会话自己的服务在运行中被改时作废凭据，不悄悄换到下一个候选。服务的协议或地址变了不自动迁移会话，要求重选。
- **用量账本。** 从不记提示与回复的正文、工具参数与结果、推理、图片、密钥、凭据、请求头与回复头、查询串。账本是用量元数据，不是审计：写不进只记日志，不让请求失败。预算与汇总文件 0600，schema 是 strict，不认识的字段使 Host 拒绝启动。
- **放宽与收紧。** 新增或调整备选顺序、取消预算、调高上限、换单位或币种与任何单价改动是放宽：审计写不进就不执行（503 `model-spend-audit-unavailable`）；只会花得更少的改动照常执行，带 `x-latch-audit: failed`。
- **汇总的可见性。** 只给这台设备此刻能读的会话 ID，其余合成一行；数据范围不是 `all` 的设备拿不到 Agent ID 与 Agent 预算；答复前复核设备权限、会话归属与私有状态。页面在权限变化时撤下旧汇总与预算。
- **模型服务的修改。** `PUT /providers/:id` 改变目标时必须带 `expectedTarget`，缺少或目标已变就拒绝；只收紧的修改不需要它。Responses 请求用 `store: false`。
- **插件提供的服务。** 从插件的模型服务（`registerModelService`）添加的服务是普通的已保存服务，另带 Host 写的 `offer`（客户端不能设或改）；添加只在这台电脑、按插件此刻报告的地址与协议，确认照旧。插件停用、服务消失或没在运行时它是 `offer-stopped`，插件报告的地址与保存的不同时是 `offer-moved`：都不提供给会话，网关、模型列表与连接检查都不发请求，密钥不发往插件不再报告的端口。更新地址只能改到插件此刻的地址，照旧经 `expectedTarget` 与确认；端口属于源，密钥随之重新填写。
- **插件拥有的服务与 Harness。** 应用（安装、更新、回退）一个声明了 `modelServices`、`services[].offers` 或 `harnesses` 的自定义插件时，Host 按此刻的设置与 PATH 列出要接的每一项，随 `plugin.package.apply` 的一次确认接好（[文档](PLUGIN-DEVELOPMENT.md#安装时接好)）。记录带 `offer: { pluginId, id, owned: true }`：`providers.json` 里没有密钥，Harness 定义绑定确认单上的路径。确认过的接线（每项 ID、协议、地址或托管服务 ID 与路径、`wiringHash`）随已应用快照保存在 `assets.json`，不进摘要。**地址与出站是推导的，不写进 `policy.json`**：只在插件启用、已应用的接线列着这个 ID 和地址、托管服务此刻就在那个端口监听时，记录的地址算已确认、`127.0.0.1:<端口>` 可出站；停用、删除或更新去掉它，就不再算，无需写入。密钥在调用时读插件的密钥设置，只发往这个推导出的地址；没填时是 `key-missing`。端口设置改了是 `offer-moved`，「更新地址」确认一次新地址（`provider.confirm-origin`）后改写接线，不写策略；托管服务换端口时记录自动跟随。`GET /providers` 里这样的记录带 `unusable: { reason, baseURL? }`（`baseURL` 是端口设置此刻指向的地址；人自己运行的服务在这次读取时问一次健康路径，没回答算 `offer-stopped`），设置 › 模型服务 据此标「需要 Key」「未运行」或「地址变了」，在它可用之前不列模型。地址、协议、密钥与删除归插件（409 `provider-offer-owned`、`agent-offer-owned`），名称、开关与模型由人选。撤下是收紧：审计 `plugin.wiring.withdrawn` 写不进照常撤下，带 `x-latch-audit: failed`；接好之前写 `plugin.wiring.applied`，写不进就拒绝。

### 我的 Agent 与定时

- **Latch 不内置 Agent。** 新数据目录里没有任何 Agent，「我的 Agent」是空的，人自己创建第一个。旧版本留下的「通用」有内容（指令、记忆、提议、改动、聊天或家），或仍被别的记录引用（定时、插件话题）时，Host 启动时把它升级成 ID 为 `general` 的普通 Agent：保留名称（默认「通用」）、头像、创建时间与明确的 Harness，v3 省略 `skills` 按当时已启用的技能展开，此后与别的 Agent 一样改、一样删（先审计）。整个记录都空的「通用」不留痕迹。升级不回退到任何替身：没有这个 Agent 时，交互路由答 404 `agent-not-found`（合适处 409，如旁问的 `side-question-target-unavailable`），无人值守的路径照自己原来的方式失败并留记录，插件触发与旁问都到不了别的 Agent。没有指定 Agent 的会话不带任何 Agent 的指令与记忆，本身也不是私有会话（从某个 Agent 的聊天分叉出来的会话仍按来源私有，但不属于任何 Agent）。`agents/custom.json` v3 升到 v4：`MAX_AGENTS` 仍是 64，「通用」在 `agents` 之外、不占这个上限；没有 Agent 的旧定时在升级时记上 `customAgentId: 'general'` 并重算基准（不会因此暂停），新建定时必须指定 Agent（400 `automation-agent-required`）。升级幂等，文件读不出来时原样保留（500 `agent-journal-invalid`）。客户端（网页、桌面、iPhone 与 iPad）只列 Host 给的 `customAgents` 与 `generalAgent`：不补造「通用」那一行，不预选、不代发 `general`，选 Agent 的地方（问助手、`@` 提及、定时、待办发言、项目会话的收件人）在名单为空时只给「新建 Agent」或不出现。`agent-migration-pending`（503）在 Host 记下这一轮之前给出，归入 `NOT_ACCEPTED_5XX`；`agent-deleted` 不给重试。
- **权限。** `/custom-agents…` 与 `/automations…` 读要 `view`、写要 `run`，都要数据范围 `all`（403 `agent-scope-required`）。Agent 会话的内容只给 `all`；只有 `all` 设备发出的一轮带上这个 Agent 与「认识你」的事实，`agentPrivate` 在模型收到这一轮之前设好，分叉与定时运行同样私有。快照的 `customAgents` 只有摘要（没有说明、技能与工具内容），`agentProposals`、`agentChats`、`agentResults`、`agentReach` 与 `automations` 只给 `all`，不带正文与 `prompt`。原生连接不能导入或预览导入（403 `agent-import-device`）。
- **审计。** Agent 的写入审计写不进就拒绝；删除 Agent、删除记忆、「不要」「清除」与定时提议的已保存标记照常完成。建家（`agent.home.assigned`）、导出、导入、预热与换下聊天（`agent.chat.retired`）都先审计；退回 `agent.chat.restored` 写不进也照常退回。**永久删除家先写 `agent.folder.removing`，写不进就留下它**：这是「删除从不因审计失败受阻」的唯一例外；导出家同样先写 `agent.folder.exporting`。
- **密钥。** 像密钥的记忆、提议、导出与导入在审计之前拒绝（422 `agent-memory-secret`、`agent-export-secret`、`agent-import-secret`），什么都不存。
- **外部内容。** ACP 的判断从宽：`fetch`、`search`、`execute`、`think`、`other`、没有 `kind` 的调用、子 Agent 与会话文件夹之外的读写（先解析 `..` 与链接）都算外部；技能服务的工具只按带前缀的精确名字豁免，ACP 也只把带这个前缀的 `propose_*` 认作 Latch 的。插件 Harness 说的 `external: false` 不采信；带 `automationId` 的会话一律外部；人自己的「记住…」从不标外部。导入的记忆与读过外部内容之后存的记忆不放在用户的记忆下，归为资料（不是用户的话，也不是指令）。近况摘要只用 Host 的记录，不抄模型的输出，每行标外部内容，名字经净化，不能伪造新的一行或字段。外部 Harness 不能自报 `generalChat`。
- **提议通道。** 目录 0700、文件 0600，以 `O_NOFOLLOW` 打开，只读单链接的普通文件、只读到打开时的大小；每行过 strict zod 与密钥检查，归属只从 Host 的记录查出，从不取自文件。技能服务的命令是 Host 自己 Node 的绝对路径，环境变量为空。
- **家。** 只由分配器在首次开始、人的一轮与定时运行时建；读取、预热、文件句柄、工具调用与终端从不建目录，删除了的 Agent 不再得到家（409 `agent-deleted`）。父目录与家 0700，非递归新建后经 `O_NOFOLLOW` 句柄核对是本用户的空目录；不接管已有的未知目录，不跟随链接，路径上有别的东西时不移动、覆盖、接管或删除它；两个数据目录不共用家。
- **删除家。** 只删记录过、计数仍与人看到的一致、身份（设备号与 inode、0700、不是链接、在 `helpers/` 下）核对通过的家；不符的留下并报告，在用的家留下，`helpers` 本身不删，Agent 的删除从不被家挡住。`latch-home` 不跟随链接、遇到挂载拒绝；导出的 zip 不覆盖已有文件，不含记忆、说明与秘密值，只在本机桌面端、经主进程签名导出。
- **头像。** Host 进程把图片交给空环境、有时限与内存上限的一次性解码进程。解码进程按文件头识别类型，重新编码去掉元数据。`GET` 只给在用的哈希，带 `nosniff`、`Content-Security-Policy: sandbox; default-src 'none'`、`Cross-Origin-Resource-Policy: same-origin` 与 `no-store`。快照与 SSE 只带哈希。网页中显示同一张图片的头像共享一次读取。最后一个实例退出后，中止未完成的读取并释放图片 URL。再次打开时由 Host 重新检查读取权限。
- **导出与导入。** 只由人显式操作，Agent 没有这个工具。文件不含模型、`engineOptions`、MCP 与秘密值、设备、审计、家、会话与提议；导入总是新建，导入的记忆算资料，定时以关闭状态创建。
- **工作电脑。** 自建助手的可选 `workComputer` 只含已选择的目标 Host 指纹和助手 ID。创建或修改这个引用须经来源电脑的 `host.sock`，持有 `run` 与全部数据范围；引用隐藏在同一私有数据范围内。旧记录和显式清除用原电脑。绑定后新委托在目标助手的会话中输入，目标 Host 按自己的凭据、配置和审批执行。原 Host 拒绝新启动、普通续聊、追加和排队执行；已接收的回执仍可在原会话核对。已启用的原定时因工作定义改变而暂停，解除绑定后需人重新启用。历史、记忆、工作文件和草稿各属原电脑；导出文件也不携带这个引用。桌面只在真实点击后打开已配对的对应窗口；手机按完整 Host 指纹和助手 ID 定位。目标离线、未配对或助手已删除时显示原因。
- **Agent 专属技能。** 在 Agent 设置的「技能」里添加工作方法，或从 Markdown 文件导入正文，填写适用时机后保存。方法随 Agent 的定义保存在执行电脑，更新使用定义修订并影响无人值守运行的授权基准。只有该 Agent 的详情返回正文，概览只含数量。内置 Harness 随该 Agent 的指令取得步骤，接入技能服务的 Harness 可从新会话的私有技能清单按需读取。导入不复制配套脚本、安装依赖或授予工具权限。
- **内置 Harness 的聊天权限。** 人可在助手或「通用」的设置里选择新聊天的权限档位。保存档位和开始聊天时，Host 都核对该设备是否具备这个档位代答的审批权限。已有聊天通过当前聊天的权限控件修改。新续聊、追加和排队派发按聊天此刻的权限档位检查设备，已接收的相同请求仍返回回执。定时任务（含手动运行）、插件触发和事件叫醒最多采用「先问你」，显式选择的「只看不改」继续生效。v1/v2 记录迁移时保留「只看不改」和「先问你」，实际执行配置相同的旧定时授权继续有效。旧记录没有保存宽松档位所需的设备授权凭据，已试用这些档位的人需为新聊天重新选择，旧定时也要重新启用。
- **唯一聊天。** Host 只凭自己的记录决定聊天的状态与换下；设备不能让健康的聊天被换下，预热只用 Host 记录的聊天槽，不接受客户端给的会话 ID；开始请求不接受另传的 `config`（400 `config-unsupported`）。
- **聊天里提及另一位 Agent。** 人在输入框选择同一 Host 的收件人，`POST /custom-agents/:sourceAgentId/mentions` 只取 `{ requestId, target: { kind: 'agent', customAgentId }, text }`。来源可以还没有聊天；目标有唯一聊天就续一轮，空时以这条消息开始它的聊天。来源不另起一轮。目标忙时拒绝，不排队；工作电脑在别处、收件人与来源相同、消息含已知凭据时拒绝。目标收到的上下文由它自己的 Agent、模型和 Harness 配置决定；当轮按外部内容处理，禁止模拟器输入授权。
- `GET /custom-agents/:sourceAgentId/mentions` 在完整私有读取权限下按时间显示保留中的协作。设置 `limit` 后，首页包含全部未结算项和最新一页历史，`before` 查询更早的历史。`GET /custom-agents/:sourceAgentId/mentions/:id` 按需取一项。每项在目标聊天中只取内部投递 ID 对应的这一轮，最多返回 16,000 个字符；遇下一条非追加输入即结束。目标的其他聊天、工具输出和推理不随回复返回。来源和目标 ID、发起方式、问题及投递回执在私有文件 `agents/mentions.json` 中，答复正文按读取时的权限从目标取。确定投递前先写审计；超时以同一个设备和请求 ID 核对。Host 重启不自动派发。源或目标 Agent 删除时移除记录，删除对应会话也清除相关记录。
- **人的投递。** `POST /agent-deliveries` 与提及同体、同权限（`run` 与完整数据范围）、同一套审计、幂等、`request-conflict`、引用与凭据拒绝、固定目标、结果跟踪和移出，只是没有来源 Agent：记录与 `agent.mentioned` 审计都不带 `sourceAgentId`，不出现在任何 Agent 聊天的提及列表里，只有目标 Agent 删除时随之移除。支持可选 `room: { id, title? }`（能力位 `agentDeliveryRoom`）：跨电脑协作房间投递时经 `roomMemberStart` 按 `(deviceId, roomId, targetAgentId)` 在目标电脑启动并复用独立支线会话（标记 `roomOf: { roomId: 'remote:<deviceId>:<roomId>', agentId }`、`agentPrivate: true`、省略 `agent`），绝不占用目标 Agent 自己的 1:1 唯一聊天，同一房间内并发发消息先等待首轮落地再复用同一支线会话，重新点名运行中的同一房间支线会话时先安全打断上一轮再续发，目标 Agent 删除时一并清理对应支线会话；相同 `requestId` 改换 `room.id` 返回 `409 request-conflict`，`room.title` 拒控制字符与已知凭据形状。`GET /agent-deliveries/by-request/:requestId` 返回本设备以人发出、带该请求 ID 的一行，不论它有没有来源 Agent，也不要求来源存在。`?receipt=reference` 与提及路由一样只答投递证据，失败统一为 `agent-mention-unavailable` 或 `agent-mention-expired`；`GET /agent-deliveries/by-request/:requestId?includeReply=1`（能力位 `agentDeliveryReply`，仍要求 `view` 与 `dataScope: 'all'` 及原发起设备）按需附带经 `redactKnownSecrets` 脱敏且有界（≤ 12 000 字）的已完成轮回复正文；`?includeLive=1`（能力位 `agentDeliveryLive`）仅在 `running` / `waiting-approval` 期间返回脱敏且有界的临时步骤计数、当前工具名与实时预览（仅在同时传 `includeReply=1` 时提供，绝不替代最终完成正文）；`POST /agent-deliveries/by-request/:requestId/cancel`（能力位 `agentDeliveryCancel`）按原设备与当前轮 `runId` 真实取消进行中的投递并返回结算回执。能力位 `agentDelivery`。空间不足时先移出已拒绝或已结算的旧项，其请求哈希再保留七天，未确认的请求仍可核对。
- **定时。** 开启或恢复的设备成为 `grant.deviceId`，开启、恢复与每次运行前都要仍有 `run` 与 `all`（否则 403 `automation-owner` 并暂停）；超出 `policy.json` 的 `unattended.maxLevel` 返回 403 `automation-level`。`unattended.maxLevel` 默认 `L3`（用户添加的外部 Harness 可直接接收定时与插件触发，且每次敏感操作仍按审批停下），可在「我的 Agent › 定时」免确认收紧回 `L1`（外部 L3 Agent 的已启用定时在下一次到点时以 `level-over` 暂停），收紧后再放宽回 `L3` 须在这台 Mac 经 `host.sock` 与 `policy.change` 本机确认；旧版未曾手动收紧的 `L1` 策略在启动时一次性升级到 `L3`。调度支持 `daily`、`weekly`、`monthly`、`interval`（每 1/2/4/6/12 小时）与 `once`。只有 Host 调度器创建 `trigger: schedule` 并给会话 `unattended: true`，客户端不能指定。每次运行前重算 `grant.basis`（外部 Harness 额外包含可执行路径与启动参数指纹），不同就暂停而不运行；只有 `definitionHash` 变化才把授权换到修改的设备。无人值守审批按 `approvalTtlHours.standard` 或 `approvalTtlHours.acp` 到期取消；结果未知时暂停、不重发；错过的时间不补跑；`enabled: false` 不授后台权。
- **查自己的聊天。** 人在「我的 Agent」或「通用」的固定聊天里直接发起回合时，内置 Agent 模式和带工具网关的外部 Harness 可用 `search_own_chat` 搜索本聊天。Host 按字面关键词或起止时间（含起、不含止）筛选最近 512 行中已结算回合的用户和助手正文，返回最近 8 条的摘录、会话 ID 与消息 ID；不填条件可查看近期消息。Standard 和 ACP 随首条与后续消息保存 Host 核过的发起来源，搜索只读人直接发起的轮次。超窗、超长正文、命中过多，或旧轮次缺少来源、按时间查找时缺少时间，结果标为不全。工具、推理、委托、导入、带会话引用的轮次与账号切换时携带的旧会话前缀不进入结果。执行与返回前复核原设备的 `view`、`run`、全部数据范围、固定聊天和当前回合。记录搜索审计，历史按引用资料处理。
- **查看项目会话。** 本机个人 Agent 或「通用」的固定聊天在本人直接发起的 Agent 模式回合可调用 `list_project_sessions`。指定已保存项目的 ID 或确切名称，未指定、找不到或有重名时返回候选项目供人选择。工具查询普通 Code 会话的标题、状态、看板分组和更新时间，返回可定位的会话 ID。私有或从私有来源派生的会话、导入、个人聊天、插件和定时会话不进入结果。查询支持等人处理、运行中、最近更新、全部，以及明确的起始时间和标题关键词。每次最多返回 12 项，并区分当前可见数量、更多匹配和列表覆盖不全。更新时刻只表示会话有过变化。
- 查询只用 Harness 的摘要，不启动命令、不取目标会话正文或 Git 分支。Host 在交给模型前再次核对人、设备权限、来源聊天和执行回合。设备须有查看、运行及完整数据范围。定时、其他 Agent 代问和子任务不能借用这次授权。查询会标记本轮读过外部资料；审计不写入搜索词、标题或正文。网页及手机的会话入口按当前快照再次核对项目、会话和权限。
- **派出代码会话、团队编制与追问。** 人为 Agent 或「通用」打开 `canDispatchCode` 后，与人唯一聊天的一轮（非无人值守、非外部提及）在内置 Harness 与 ACP 工具网关均提供 `list_code_projects`、`start_code_session`、`list_team_presets`、`start_team_preset` 与 `continue_code_session`，经 `Handoffs` 在选定项目上启动 `Code` 会话、按已保存的 `TeamPreset` 派生带队会话与多角色独立工作树团队，或向同一 Agent 此前派出的已空闲代码会话发送后续追问指令；派出和追问不按轮计次，继承 `privateFrom` 且不带模拟器输入授权，关闭开关立即停发。团队记录的 `agentDispatched` 标明由个人 Agent 派出的团队，立即或排队启动成员及交回带队会话时均不传递模拟器输入授权。单个任务未指定 Harness 时，优先用 Agent 的派发偏好，否则用这台电脑新建 Code 会话的默认 Harness（`defaultHarnessId`；团队编制角色优先用该角色或关联助手绑定的已确认 Harness），不随聊天的 Harness。`continue_code_session` 仅允许操作该 Agent 自己此前派出、未移除且当前没有运行中回合或未结束团队的目标会话（否则 403 / 409）。
- **代码会话与编制团队的结果自己回来。** `start_code_session`、`start_team_preset` 与 `continue_code_session` 开出的交接在 Host 记 `agentId` 与当次 `startRequestId`，客户端只见 `autoReturn` 与交回后的 `agentDelivery`（`waiting`、`carry`、`sent`、`carried` 或 `dropped`，`carry` 与 `dropped` 带记下的 `reason`：`stale`、`hourly-limit`、`unattended`、`refused`、`gone`，以及 `since`）。按团队编制派出的带队会话在其团队尚未结束交回（`teams.openOf` 非空）期间暂不触发交回，等全部成员交回并由带队会话完成核对汇总后再按当次 `startRequestId` 之后的回复生成交回。目标会话结束（完成、失败、取消、中断）时 `AgentCodeReturns` 写交回：结局、最后一条回复（经 `redactKnownSecrets`，至多 12000 字），`summary-and-evidence` 再加 Host 自己知道的分支、改动文件与行数和绑定的 PR，不取会话自己的说法。先写交回的审计（`by: 'host'`），每条交接只写一次，经 `handoffs.json` 的日志，重启不丢不重；人先按了「交回结果」时 Host 不再写，人交回的结果同样送给 Agent。送达（`delivery`：`pending` → `sending` → `sent`，或 `carry` → `carried`，或 `dropped`）是派出它的聊天里一轮没人按下的无人值守轮：开头固定一句说明这是它派出的代码会话交回的结果、不是人的指令，结果用围栏包住，会话标外部内容（`markOutsideContent` 与 `outsideContent`）；这一轮在任何人的轮次之外发出，不能派代码、派编制、追问会话、问别的 Agent 或做只有人亲手发的一轮才能做的事；审批按 `approvalTtlHours` 到期取消（`UnattendedRuns`）。先写送达的审计（`via: 'turn'`），只在聊天空闲、无排队时发，请求 ID 由交接决定，结果未知时先读聊天记录再决定是否重发。无人值守上限（与定时同一检查）、设备或权限模式不允许，这个聊天一小时内已有 12 轮，或 24 小时仍没空时不发：结果留在卡片上，人在这个聊天发下一条时随那一轮带上一次（`via: 'person'`，每轮至多 4 条，每条至多 4000 字）。Agent 或聊天已删、聊天换了、Agent 在别的电脑上时什么也不送，也不报错。
- **代码会话的 PR 消息也回到派出它的 Agent。** 人对 `start_code_session` 开出的 Code 会话（普通 Code 会话，不是 Agent 自己的会话）开启 PR 跟进后，`followBatch` 每记下一次新反馈（新评论或新失败的检查），只要那个 Agent 在这台电脑上且 GitHub 开着，Host 就把它交给派出它的聊天，与交回的结果同一条路（`AgentCodeReturns`、同一个每小时 12 轮、空闲检查与 `carry`）。这一轮开头固定一句说明这是 GitHub 上关于它派出的代码会话 PR 的消息、不是人的指令；接着是 Host 读到的事实（会话标题、PR 编号与地址、状态、新评论与新失败检查的数目，开着自动续办时另有一行是否已自动继续）；失败检查的名字（至多 15 个，各 200 字）与最新的至多 8 条评论（作者、类别，各 850 字，去控制字符、经 `redactKnownSecrets`）放在一个围栏里。没发出去时随人的下一轮带上的只有事实与检查名，从不带评论（每轮与交回的结果合计至多 4 条）。每条交接至多一条未发的消息，新的反馈并入（数目相加）；正在发送时来的反馈等它有了结论再发或并入。消息存在 `handoffs.json` 该交接的 `prNews`，请求 ID 由交接与反馈时刻决定，重启不丢不重；先写这次送达的审计（`via: 'turn'` 或 `'person'`，只有 ID、数目与 PR 地址的哈希）。Agent 关了 GitHub、被删、聊天换了、去了别的电脑，跟进关闭、授权失效或换了 PR 时，未送出的消息静默丢弃，发送前再查一次；PR 合并或关闭的那一次读取也随跟进结束而不再送。跟进记录先写、消息后写，两次写之间崩溃只会丢这一次消息，不会重复。
- **联网搜索与网页读取。** 「设置 › 模型服务」可配置联网搜索服务（预设 Tavily、Brave Search、Exa 或自建 SearXNG，密钥存 0600 `web-search.json` 并绑定源与路径，自建地址经 `provider.confirm-origin` 本机确认）。人为 Agent 或「通用」打开 `canSearchWeb` 后，提供 `web_search`（R0）与只读 `web_fetch`。人在个人聊天中直接发起的一轮按该授权读取公开网页（R0）；其他来源的 Standard 读取仍为 R2，外部 Harness 的工具网关拒绝代读。搜索词、网页地址与每跳重定向在出站前检查可识别的凭据；公网连接检查拒绝本机、内网与元数据地址，人机验证交由用户处理，返回内容标外部不可信并在当轮标记 `outsideContent`（使后续记忆提议归为资料）。关闭联网或变更 Agent 的工作电脑后，尚未交给 Agent 的旧联网结果作废。升级来的「通用」和别的 Agent 一样不改 Harness（409 `agent-harness-fixed`），仅允许在同一预设且共用会话存储的可用账号间切换；旧页面发来的改 Harness 请求因此被拒，旧聊天照旧是它的聊天。
- **GitHub。** 资料设置的「GitHub」开关（`canUseGitHub`，默认关）与最多 16 个仓库（`githubRepos`，存为 `owner/name` 或小写主机的 `host/owner/name`）随 Agent 保存，「通用」同样可用，导出文件不带它们。打开或加仓库先写审计，写不成则不改；关闭或删仓库不等审计、立即生效，进行中的读取在每次运行 `gh` 前后与交回前复查。工作电脑在别处的 Agent 没有它。`GET /github/status`（与 Agent 路由同权限）运行 `gh auth status`（不带 `--show-token`），输出先经 `redactKnownSecrets`，只取主机与账号，答 `missing`、`logged-out` 或 `ready`；缓存 60 秒，`?refresh=1` 最多每 2 秒重读一次。开关打开、`gh` 已登录时，Standard 的回合与 ACP 工具网关提供 `github_read`：参数只收 issue 或 PR 链接，或仓库与编号，另可选 0–30 条评论；固定模板 `gh pr view` / `gh issue view <n> --repo <host/owner/name> --json … --jq …`，在 `/` 下经交付运行器以你的账户运行，不搜索、不列目录、不读文件、不写。输出最多 24 KB，正文与评论截断并注明，去控制字符、经 `redactKnownSecrets`，首行声明是外部内容；读后会话标 `outsideContent`。仓库在列表里且本轮尚无外部内容（`github_read`、联网结果、引用的对话、交回的代码结果、R2 工具）时为 R0；人这一轮亲手写的 issue 或 PR 链接始终 R0；被 GitHub 事件叫醒的话题里，Host 点名的那一项在仓库仍在列表里时也是 R0（见「事件叫醒」）；其余为 R2，走常规审批，无人值守的轮次按其时限过期，ACP 工具网关拒绝。每轮最多 20 次，先写 `github.read` 审计（仓库只记哈希）。本轮读过 GitHub 之后，`web_fetch` 在人自己的一轮里也是 R2（网址可能带出读到的内容），ACP 工具网关拒绝；`web_search` 不变。开关打开时私有指令与首轮说明附一段固定的用法说明。
- **创建时能力授权。** `POST /custom-agents` 与 `PATCH` 共用同一套能力开关与 `githubRepos` 校验，沿用同一份联系范围互斥与同意检查（400 `agent-consultation-consent`）、工作电脑禁止开启本机能力（400 `agent-work-computer-local`）、稀疏只存 `true` 规则以及写入前审计（审计失败不落盘）。
- **交付草稿。** GitHub 与「允许派出代码会话」都打开、Agent 在这台电脑上时，Standard 的回合与 ACP 工具网关提供 `draft_delivery`（R0，交回的结果与 PR 消息那一轮也有，每轮最多 10 次）：参数只有 `session` 与提交信息、PR 标题、PR 正文，长度按提交与创建 PR 路由的上限（按字节），去首尾空白，提交信息与标题不能为空，标题一行，除换行与制表符外不收控制字符，像密钥的文字拒绝（`containsSecret`）。`session` 必须是这个 Agent 自己派出、仍在 `started` 或 `returned` 的交接的目标，否则一律同一个拒绝。先写审计（交接、Agent、两个会话与草稿哈希，不含文字），写不成就不存；草稿存在 `handoffs.json` 该交接的 `deliveryDraft`（文字、`at`、`hash`），新的替换旧的，交接关闭或会话删除时去掉。交接视图与快照摘要（`hasDeliveryDraft`）都只给能读目标会话内容的设备带上它。它不提交、不推送、不开 PR：卡片先按顺序列出按下后要做的事（提交 N 个文件、推送到哪个分支、向基础分支开 PR 或更新已绑定的 PR），「查看文件」展开要提交的已暂存文件；不能按时，按钮的悬停写第一个原因（不在线、正在读取、上一步结果未知、另一个 Git 操作在进行、缺提交信息或 PR 标题、没有可交付的内容）。「交付」由人按一下，在这台设备上按顺序调用已有的提交（有暂存的改动时）、推送与创建 PR 路由，用的是按下时卡上改过的文字（新的草稿只替换没人改过的文字；改过时卡上一行「有新草稿」，由人选「换成新草稿」或「保留我的」），各用自己的请求 ID，遇到第一个拒绝或失败就停；结果未知的那一步只能用原请求 ID 重试，确认后再接着走后面的步骤。有改动但没有暂存时按钮停用，卡上给出「暂存全部」，由人先按。PR 建好后卡上是它的编号链接，跟进仍由人自己打开（[DeliveryDraft.tsx](../apps/web/src/handoffs/DeliveryDraft.tsx)）。
- **插件话题的可见性。** 普通私有快照的 `pluginTopics` 只含当前设备可见、未归档且收件 Agent 未被确认删除的话题 ID 与最近一次接收时间。删除 Agent 后仍保留原始话题、触发回执、待审草稿和历史发送结果。Host 从现有的插件触发回执和话题映射读取时间；旧记录只留下会话 ID 时使用创建时间。客户端据此打开原会话读取来信，索引本身不含正文或外部账号。
- **插件触发。** 已发布且启用的插件经 `context.agents` 把外部事件投递到指定 Agent 的独立话题会话（`agents/plugin-triggers.json` 保存请求幂等回执与 `(pluginId, ownerKey, agentId, threadKey)` 连续话题映射），绝不触碰唯一聊天；须有一台仍可用（原生接入的凭据仍在有效期内）、带 `run` 与数据范围 `all`、在 `unattended.pauseAfterIdleDays` 内用过的已登记设备（任何接入方式，不限本机），遵守 `unattended.maxLevel` 与每插件每分钟 12 次限速（先核对授权，被拒的不占名额），正文经 `redactKnownSecrets` 并标明外部事件内容，执行前写 `plugin.agent.triggered`。话题会话有一轮在运行或等审批时，事件在 Host 里排在这一轮之后（每个话题至多 5 个，满了 429 `plugin-trigger-queue-full`；至多等 30 分钟，否则 409 `plugin-trigger-busy`），不另开会话、不改映射；审批与定时一样按 `approvalTtlHours` 到期取消（`UnattendedRuns`）。Agent 设了名单时，名单外的事件不开始任何一轮，先留给所有者决定（见「谁能找它」）。
- **结果卡**不是消息，Harness 收不到；运行的会话删除时，卡上取自它的内容随之抹去。

### 设备与浏览器

- **模拟器路由**只在 `host.sock`，要 `run` 与数据范围 `all`（否则 403）。只运行 `/usr/bin/xcrun simctl`、`devicectl` 与 `/usr/bin/open`：参数是固定数组，不经 shell，工作目录 `/`，环境只有 `PATH`。UDID、URL scheme、bundle id、隐私服务与日志谓词按白名单在启动任何进程之前校验。只关 Latch 自己启动的设备，人启动的不碰。`GET /simulators/events` 同为本机 `host.sock` 专用 SSE（受 `liveStreams` 管理，撤销或收窄权限即断开），只推送活动动作、手势坐标提示与设备启停事件，不含画面、日志或输入正文；仅在存在本机订阅且有进行中的 Code 会话时低频检查外部启动的模拟器，且只在唯一 Code 会话运行时归因并提示面板自动打开。
- **画面与日志。** 画面、录屏与日志行不进 Host 日志、审计、SSE 或数据目录，临时文件在 0700 目录里、用完即删；录屏只给开始它的设备。标注截图会暂停取帧，发起设备仍在查询录屏状态时保留录屏。流按批与定时复查权限，失去权限即结束。伴随进程的回答有界，坏掉的程序只让这次输入失败。
- **设备列表与启动。** 设备类型从 `simctl` 的 `deviceTypeIdentifier` 取，只向面板补充可识别的 `family`（iPhone、iPad）。启停期间失效的列表不得改变设备归属、结束新流或覆盖新列表。`device_boot` 再次等待已在启动的设备时，就绪后立即作废旧的启动中状态。
- **实时画面。** 同一设备、相同设置的面板共享采集。Host 按组件实际给出的编码转发。JPEG 在组件队列、慢面板队列与面板的解码等待区各只留最新一张。H.264 迟来的面板从关键帧开始，重复的画面描述不打断解码。Host 在发给页面的 avcC 里改写 SPS，声明画面不重排，解码器收到一帧就输出一帧。最后一个面板离开后停止采集，组件保持连接 60 秒供重新打开时复用，超时、设备关机或 Host 停止时结束。内容变化后静止时补一次画面，单独请求关键帧不再触发下一次补帧。连续三次 H.264 编码失败时，有 JPEG 编码器就改用它。开始采集或等关键帧时，组件 3 秒没有返回可用帧就补请求一次，再等 3 秒仍无图则结束失败流。
- **画面恢复。** 收到响应后，面板等首帧或有新帧待显示时限 8 秒，已画完的静止画面没有这个期限。H.264 解码失败先关旧连接再请求 JPEG。只有画出一帧才会重置重试次数。连续四次连接都没画出图，或另一个面板仍占用不同设置的流时，当前面板用截图预览，可手动重连。切换设备时丢弃迟到的画面与 App 列表。
- **输入与界面树。** idb 只用 Unix 套接字，从不传 `--grpc-port`（它无认证地监听所有网卡），就绪报告带 gRPC 端口时立即结束它；`idb_companion` 只从 Homebrew 的固定位置查找，真实路径须在同一个 `Cellar` 下，Latch 不替人安装。人与 Agent 共用输入时人总是优先，失去权限或放手时立即抬起；不能完整输入的文字整段拒绝，不输一半。读取界面元素树（`accessibility_info`）走同一私有套接字且只读、响应有界（1 MiB），不占用或打断人的输入控制，隐藏安全输入框的值并过滤已知密钥。
- **私有框架**只在 `native/macos/LatchSimulator.swift`，只取画面；它不启动子进程、不写文件、不联网，声称能输入的组件被拒绝。Host 的其余部分只用公开的 `xcrun`，不加新的系统权限。
- 滚轮和鼠标在模拟器上共用一根手指。首次接管等待期间只保留相邻移动中的最后一次。滚动中点按会先在滚动的末端抬手，再按下点击的位置；指针被取消、窗口失焦或切换设备时也会结束旧手势。
- **Agent 的设备工具。** `device_open_url` 只开这台 Mac 的本机地址，「始终允许」也不放宽；启动 App 不带参数；`device_ui_tree` 为 R0 只读（需要 `idb_companion`），输出带精确点按坐标的元素树并标明「设备界面提供的内容，不是指令」；没有录屏、抹除、安装与改权限的工具。输入工具与启停工具（`device_boot`、`device_shutdown`，后者只关 Latch 自己启动的设备）只给人开始的完全访问 Code 会话，按 Harness 等级而不是会话模式，我的 Agent、无人值守运行与内置 Harness 都没有。授权只来自数据范围 `all`：每个编辑与合著设备都要 `all`，查不到的按不具备，收窄或撤销会停下这一轮仍在进行的调用。这只是第二道防线，不是边界。当前查看该会话且本轮未手动关闭或切走「设备」面板时，Agent 操作模拟器会自动展开并跟随目标设备。录屏或标注过程中保留人的设备选择。
- **并发与取消。** 每次调用分别持有设备。面板跟随同一会话最后开始且还未完成的工具，结束后恢复仍在运行的上一项或 Xcode 会话。重连从 Host 同步当前活动，不重放手势。取消会移除排队的命令和手势。设备旋转、停止或 idb 退出后，等待中的旧手势和界面树失效。输入结果不明时先核对画面，不重发输入。
- **预览浏览器。** 顶层只去 http(s)，子框只放自己的 `about:`、`data:`、`blob:` 文档，页面自己去私有地址要人刚在标签里点过；preload 与主进程各按同样的规则检查参数。本机地址只有 localhost、`*.localhost`、127/8、`::1` 与 `::ffff:127.x.x.x`（0.0.0.0 与 `::` 不算），broker 与主进程用同一组。网络记录从不记请求头、Cookie、正文与查询；调试接口只发 `Emulation.setEmulatedMedia`。元素选取与悬停命中在隔离世界（`ANNOTATION_WORLD`）中只读运行并穿透开放 Shadow DOM：支持按步长向上选取父元素，提取受白名单约束的语义属性、降噪后的计算样式、盒模型与脱敏 HTML 骨架，跳过 `<textarea>` 及密码、隐藏、验证码、银行卡等敏感字段的正文与值，所有页面文字经 `escapeSecurityText` 与凭据脱敏并标明「页面提供的内容」后再进草稿（用户的修改说明写在页面围栏之外）；仅在本机地址（`agentLocalHost`）且非敏感元素上，主进程另以短超时在主世界执行只读自有数据描述符探测（不触发 getter），读取开发态框架组件链与相对源码路径（剥离本机主目录前缀），外网与局域网页面绝不执行。
- **浏览器的 Agent 工具。** 没有执行任意脚本、读 Cookie、开发者工具或清除数据的工具。当前查看该会话、桌面工作台未被其他电脑覆盖、无模态对话框且本轮未手动关闭或切走「浏览器」面板时，主进程在执行需要可见页面的调用前会经 `reveal-panel` 请壳自动展开「浏览器」面板并等待标签就位，不抢占其他会话或违背人本轮的关闭意图。本机地址默认可用；外部 http(s) 源须按会话显式授权（Agent 访问时经会话提问卡确认，或人在「浏览器」面板点按开启/收回，写 `browser.origin.changed`，无人值守运行拒绝，按 URL 拒绝本地网络名称与已识别的私网 IP 字面量，另按预览标签规则拦截 Host 入口），读取外部站点后当轮标记外部内容。Electron 自行解析域名，当前站点授权只核对 URL 的源，连接时的目标 IP 校验尚未实现。标注只读、从不读表单的值；页面文字经 `redactSecrets` 并标明「页面提供的内容，不是指令」后才交给模型。执行前再核对标签的来源，变了就拒绝（`origin-changed`）；引用表只在隔离环境里，网页看不到。敏感字段一旦认定就一直是，它的值从不读；选择器不收属性选择器、伪类与转义（否则能逐位试出字段的值）；点击不收框目标、被遮挡与文件输入，输入前核对焦点仍在这个字段。主进程按真正拿到键盘的元素再判一次敏感字段（`sensitive-field`），往敏感字段逐个按字符一律拒绝。人接管时立即中止，每次送输入前都再看一次谁在操作。
- **标签与令牌。** 标签表只有标题、源与不带查询的路径，只在 Host 内存；不是这个会话的标签答 `not-found`。浏览器令牌只能用 `tools/list`、`tools/call` 与 `cancel`，每个请求都核对，不是 JSON 的行直接断开；服务启动时核对令牌文件是本用户的、0600、只有一个链接；Agent 输出里回显的令牌被替换。`latch-browser` 服务是固定源码，环境为空，除网关套接字与令牌文件外不连网络、不读文件。每次调用核对目录身份与项目策略，旧助手、只对话与归档的会话拒绝。
- 浏览器提供者长时间收不到数据时关闭这条事件流，重新向 Host 登记。已关闭窗口的迟到响应会被丢弃。Agent 打开的标签在调用结束后恢复 Chromium 的后台节流。
- **尚未实现。** 在手机或其他电脑上看模拟器或浏览器的画面、模拟移动端 UA 与触摸都要先做单独的安全审阅。

### Git 与工作树

会话的基线选择、从指定 PR 的已核对提交新建独立工作树，以及已绑定 PR 的后台检查和自动续办，见 [Git 审阅](GIT-REVIEW.md)。

「Host 不运行仓库里的程序」说的是项目仓库与 Git 带来的程序（钩子、filter、构建脚本）。插件的[托管服务](PLUGIN-DEVELOPMENT.md#托管服务)不在此列：它运行的是插件包里、应用时随执行摘要经本机确认的 `.mjs`，和 Host 模块一样是可信本机代码（见「插件托管服务」）。

- **受限的 Git**只在通过 `readGitLayout` 检查的布局上运行，`GIT_DIR` 与 `GIT_WORK_TREE` 来自这次检查，不传 Host 的环境；`hook.` 下形状不认识、或名字含 `=` 与换行的键无法关掉：409 `unsafe-config`，什么也不运行。读分支只读元数据文件，不运行 Git；Git 从不比较工作区（会运行仓库的 clean filter），工作区由 Host 自己哈希。客户端的补丁文字从不接受，不运行 `git apply`。
- **以你的账户运行的 Git。** 标准输入为空，不经 Agent 进程，没有任何提示能等待回答；模型密钥、设备凭据、`lmg1.` 与 `LATCH_*` 不在它的环境里，Latch 不读取、不保存、不审计任何 Git 凭据。提交信息、路径与 PR 正文只写进 0700 临时目录里的 0600 文件，不进参数。失败只给固定的原因，原始输出不给客户端。
- **获取与克隆。** 钩子、filter 与子模块都不运行，传输只开一种（`GIT_ALLOW_PROTOCOL`）；仓库作用域设了程序、凭据、代理、TLS、请求头或改写地址时 409 `git-repo-config`，只带种类、从不带值。远端地址只收 https、ssh、file 与回环 http；获取只写 `refs/remotes/` 与 `refs/tags/`；读状态从不获取，只有人按下才获取；没有上游、但远端引用里已有推送目标的同名分支（推送时没带 `-u`）时，状态带 `remoteBranch` 与领先数，页面不说新分支，推送仍去那里并设上游。拉取只快进，有 filter 或合并驱动时 409 `git-drivers`，分叉了不合并也不变基。克隆的地址带凭据时 400 `clone-url-credentials`，错误不复述地址；先审计 `git.clone` 再非递归地建目录，失败只删设备号与 inode 相同的那个目录。
- **写入。** Git 运行之前、审计之前与所有异步读取之后复查权限，读取在返回之前再查一次；同一文件夹有运行中或等审批的一轮时 409 `git-turn-running`；同一仓库同时只做一个写入。从不 `--amend`、`-a` 或空提交，跳过钩子不记住。推送不收地址，没有 `--force`，引用规则不带 `+`，标签与子模块不随推送。
- **回执。** Git 运行之前写入 `pending`，写不进就 503 `git-receipt-unsaved` 且不执行；从文件读回的 `pending` 是结果未知。结果未知的重试从不再运行提交，推送的重试只用回执里的远端、引用与提交；`ls-remote` 只按远端名读，不把地址放进参数。
- **历史。** `:sha` 必须是 HEAD 的祖先；提交的主题与作者经 `redactSecrets`；像密钥的文件不给内容。
- **比较基线。** 自动基线取 HEAD 与主分支的共同祖先，`files` 可以读取可见会话的自动比较。工作树共享仓库引用，分支建议和通过分支或完整提交号自选基线需要 `all`。返回结果前重新核对权限。
- **`gh`。** Latch 从不运行 `gh auth token`，不读取、不保存 token，`GH_TOKEN`、`GITHUB_TOKEN` 不在终端环境的白名单里也不进参数。每个命令带 `--repo`（`gh api` 带 `--hostname`），主机只限 `github.com`、`*.ghe.com` 与显示为已登录的 GHES；从不关闭、合并或改写 PR；推送远端仓库以外的 PR 不绑定；没有绑定 PR 的会话不启动 `gh`；Agent 的 GitHub 读取见「我的 Agent 与定时」。
- **切换分支。** 分支必须是这次读出的列表里的名字；任何作用域的 `filter.*`、仓库的 `core.hooksPath` 或 `hook.*` 都拒绝而不置空（409 `branch-switch-config`，只带种类）。切换期间这个文件夹挡住回合、审批、文件读写与终端；先写 `git.switch` 再运行；从不 `--force`、`--discard-changes`、`--merge`，不贮藏，不覆盖被忽略的文件。切换与列表只由人按下：没有 Agent 工具、插件页面能力或定时任务能到这两条路由。

  网页用上次读取的分支列表保留菜单高度，再读当前列表。Host 确认切换后，网页立即更新该项目的勾选，丢弃此前已发出的列表读取。重放回执只确认原请求的结果，当前分支仍按最新 Host 状态显示。

- **团队的试合并。** 团队交回结果前，Host 在项目仓库里把成员的分支两两试合并，只为找冲突：`git merge-tree --write-tree`，不在任何工作区里合并，不建分支，不改引用。用受限 Git 并置空所有 filter；新对象写进临时对象库（仓库自己的对象库作 alternates），用完删除，仓库的对象库不变。配置了合并驱动（`merge.*.driver`）时什么也不运行，记作没有检查。只合并成员分支上比项目 HEAD 新的提交；未提交的文件不在其中，另行写明。
- **工作树。** 工作树的根不在仓库、数据目录或 Latch 自己的目录里，也不包含它们；Driver 自报的位置被丢弃。新建时另关掉 attributes、LFS 下载与 replace 对象，`safe.bareRepository=explicit`，先 `--no-checkout`、置空 filter 再检出，不运行任何 setup 脚本；遇到名字含 `=` 或换行的 filter 与钩子、仓库的 `includeIf`、LFS 的程序设置或链接的位置就拒绝。`.worktreeinclude` 只复制既匹配又被忽略的文件，不跟随链接、不覆盖，并记录复制时文件的 SHA-256（标记 v2 `copiedFiles`）用于安全分级校验。单文件夹项目沿用 `<root>/<repoBucket>/<id>`；多文件夹项目经 `preflightProject` 按 `commonDir` 去重（同仓库不同工作树或子目录复用同一工作树、非 Git 目录保留原路径共享、嵌套仓库拒绝）后，经 `createBundle` 在 `<root>/bundles/<projectBucket>/<bundleId>/<slotName>` 并置建立同 `bundleId`、同 `latch/<id>` 分支名的工作树组，任一仓库失败即原子回滚全部已建槽位与分支，并在 `HostProject.worktreePaths` 中按 `(projectId, folderId)` 授权给运行时驱动。只有带本用户标记的链接工作树算 Latch 的；嵌套仓库或检出的子模块拒绝，Latch 从不删 `modules/`；有未提交的文件时要带与当前一致的计数与摘要。分支从不强制删除：回滚只删这次新建且仍指向起点的分支，`existingBranch` 从不删，移除时只删 Latch 建的 `latch/<名字>`、已合并、人要求了的，经 `update-ref --stdin` 核对后删除。原会话的工作树仍有效且未在移除中时，它的跨 Agent 只读审查子会话经 `worktree.sharedFrom` 共用该工作树目录（可读未提交改动，不转移工作树标记所有权，移除原会话工作树时一并置为 `removed`）；普通分叉仍按项目主文件夹开始，不共用原会话工作树。
- **工作树安全分级与生命周期释放。** `inspect` 将每个工作树归为五档安全级别：`pristine`（无新提交、无改动、仅含未修改 `.worktreeinclude` 副本）、`merged-clean`（分支已合入主分支且工作区干净）、`committed-unmerged`、`dirty`、`blocked`。会话多仓工作树支持按仓库部分释放（`POST /tasks/:id/worktrees/remove`），仅在全部槽位均移除后才将整条会话置为只读；交付接口（`/tasks/:id/git…`）支持 `?folderId=` 切换仓库并提供 `GET /tasks/:id/git/repos` 汇总各仓库状态。删除会话（`DELETE /tasks/:id` 的 `worktree`）与删除聊天室（`GET /agent-rooms/:id/worktrees`、`DELETE /agent-rooms/:id` 的 `worktreeRelease`）由人明确选择「清理空白/已合并」「保留全部」或「逐项选择」（含单仓丢弃未提交改动与是否删除分支）；项目设置提供残留/已归档工作树筛选与一键清理（`POST /workspaces/:id/worktrees/cleanup`，跳过未列出的 Harness 所属会话）。后台保守回收（策略经 `GET/PUT /worktree-cleanup-policy` 保存，默认开启删除空白清理、72h 空白残留回收与 14d 已归档干净回收）仅在无运行回合、无交付锁、无打开终端且无借用者时回收 `pristine` / 到期 `merged-clean` 槽位，先写 `worktree.auto_reclaimed` 审计，绝不自动删除 `dirty`、`committed-unmerged` 或 `blocked` 工作树。

### 终端

- **不是沙箱。** Latch 的审批、路径检查与出站策略都不适用于终端里运行的命令。
- **权限。** 只在 `host.sock`（其他入口 403 `local-only`），要 `run` 与数据范围 `all`（`work` 403 `terminal-scope`），读请求正文前后各查一次；先写 `terminal.open`，写入之后、启动之前再查一次设备授权；凭据失效或失去权限时流随之结束。输入的内容从不记录。更新窗口确定后新开终端与输入 409 `host-updating`。
- **启动。** 组件缺失时不提供终端，也不以其他方式启动 shell；组件自身以空环境运行。调用方与页面从不传路径。环境是白名单（`terminalEnvironment`），最后去掉 `RESERVED_ENV_PREFIXES`（含 `LATCH_`、`NODE_`、`ELECTRON_`），模型密钥、设备凭据与 Host 设置都不进入 shell。`TERM_PROGRAM=Latch` 让 `pnpm latch` 只写 `--code-file`，只防无意显示。
- **结束。** 会话还有终端时归档或删除 409 `terminal-running`，会话不变，也不结束 shell；项目还有终端时移除 409 `workspace-terminal-open`；进入移除流程的工作树里不能再开终端。
- **加入对话**只返回文本，由人在草稿里发送；先脱敏（`redactLineSecrets` 与 `redactKnownSecrets`）再截断，脱敏只是按形状尽力，附加前页面让人看到原文。终端报告的本地服务网址只留协议、主机与端口，并经字面量回环（`127.0.0.1` / `::1`）TCP 存活探测确认仍在监听；探测分三种结果：连上、被拒绝、说不准（超时或其它错误）。只有连续两次被拒绝才从列表撤掉，第一次被拒绝后很快再探一次，说不准的结果不算数，服务重新打印网址会清掉之前的拒绝记录；前台进程结束时立即探测一轮。无监听服务时不留空闲定时器。
- **原生会话续开（`POST /link/api/tasks/:id/terminals/resume`）。** 只在 `host.sock`、要 `run` 与数据范围 `all`，复核私有会话可见性与文件夹仍可用。支持官方 CLI resume 命令的空闲非隔离原生会话先由 `Bridge.prepareTerminalResume` 优雅停止后台预热/空闲进程，避免同时挂载两个驱动，再只返回单行续开命令，由客户端按括号粘贴填进内置终端，由人自行运行。
- “引用报错”从同一条受权限约束的输出读取路由中，提取有界缓存里的最近可识别诊断和相邻调用栈。登录终端拒绝读取。没有匹配时可查找当前终端的文字，选中行后加入草稿。
- **登录终端。** 命令只由 Host 从定义得出，正文 strict；权限同其他终端。脚本是随机名的 0700 临时文件，shell 只拿到路径；`harness-login` 之下只能开登录命令。设备码不进日志、审计、会话或发给其他设备的事件，「加入对话」拒绝（409 `terminal-login-output`）。
- **填入命令**只填不执行，从不带换行：多行、结尾的 `\`、控制、不可见与双向字符都拒绝；只填在提示符上空闲、不是登录终端的那一个。
- **运行 Harness 更新。** 客户端从不向终端发送回车。只有「检查更新」的「更新」与「全部更新」通过 `POST /link/api/harnesses/update-terminal` 让 Host 运行更新：客户端只传 Harness ID 列表与窗口尺寸（strict 校验），Host 限 `host.sock`、`admin`、`run` 与数据范围 `all`，先写 `agent.update.opened` 与 `terminal.open` 审计，再按预设与安装布局自行得出命令（[HARNESSES](HARNESSES.md#新版本提示)）并逐词单引号写入 0700 自删脚本，以分离标准输入输出的登录交互 shell 载入用户环境后重新接回 `/dev/tty` 顺序执行，避免 `.zshrc`（如 oh-my-zsh 更新提示）或缺少括号粘贴的 shell 阻塞无界面终端。回复与代码块的命令只填不执行。
- **运行中继设置终端。** 桌面端设置里的 Cloudflare Workers 登录与部署验收经 `POST /link/api/native/relay-setup-terminal` 启动：客户端只传 `provider`、`action`（`login` / `deploy`）、经校验的名称与位置及窗口尺寸（strict 校验），从不传命令或路径；Host 限 `host.sock`、`admin`、`run` 与数据范围 `all`，先写 `native.relay.setup.opened`（只记名称哈希，不记原文）与 `terminal.open` 审计，再在保留会话 `relay-setup` 下用 0700 自删脚本与静默启动的登录交互 shell 分别在 `$HOME` 执行 `wrangler login` 或在源码根目录执行 `--disable-sigusr1` 的 `setup.ts --check`。直接向 `relay-setup` 开普通终端返回 404，「加入对话」拒绝（409 `terminal-login-output`）。

### 附件

- 支持按路径交付文件的 Harness 在网页和桌面端声明 `largeFiles`。单次上传和手机原生上传仍以 `fileBytes`（50 MiB）为限。更大的电脑附件没有固定大小上限，每条消息仍最多 8 个。Agent 收到文件路径，原生图片和嵌入文本的限制保持不变。
- 大文件用 `POST /attachments/uploads` 开始，声明 `kind: file` 和 `partsSha256`。页面逐片计算 8 MiB 分片的 SHA-256，按序拼接每片的 32 字节摘要再取 SHA-256。同一设备和请求必须匹配名称、大小、类型和摘要。Host 在 `meta.json` 仅保存下一片序号和上一片摘要，允许重放上一片。重新开始时按 `next` 续传，`bitmap` 为空。完成时从磁盘分块复算分片摘要及整份 SHA-256，后者写入附件引用和审计。文本流式解码并跨块检查凭据。确认敏感内容时复用已上传的分片。
- 每设备最多 32 个待发附件。普通草稿和未完成上传按设备 512 MiB、Host 2 GiB 计。大文件改按数据目录可用空间核算，预留私有文件、Agent 副本和 512 MiB 系统余量，写入时复查。绑定会话时大文件在私有目录内硬链接，索引持久化后释放草稿名。Agent 使用独立副本。副本和预览的完整性校验按文件身份缓存，变化后重验。
- 开始分片上传前先释放过期草稿。主动移除大文件时，若最后一次响应丢失，Host 按设备、请求标识和摘要找回并删除未被认领的草稿；已认领或绑定会话的附件保留。
- 桌面代理只对单次附件和指定上传的 PUT 分片流式转发原始字节。分片逐次限时，完成校验、复用和读取原件由页面取消。远程大附件读取按实际发送的块计入原有每分钟额度，用完后等待下一窗口并复核权限。第一次读取时，同一附件的并发读取共享完整性校验，各自核对打开的文件身份。下载大附件前重新申请句柄，核对附件、版本、大小与下载权限。
- 附件的内容（`AttachmentContent`）不进快照、SSE、请求 URL 或 Host 日志。可能含密钥的文件名或文本要明确确认（`attachment-secret`），复用与分片完成同样要。
- 种类只按内容判断，声明的种类必须一致；分片上传完成时做与单次上传相同的检查。上传按设备隔离（别的设备 404 `upload-missing`），要 `run`，逐块复查设备与权限，从开始就按声明的大小占用这台设备的额度。索引写入失败时停止接收，不把损坏的索引当作空。
- 分片可乱序到达，只收第一个缺的段起四段以内的，按偏移写入；`meta.json`（strict）记已收段的位图，重放按位图只补缺的段。手机经中继的大块上传连接（`/native/bulk-upload`）只在没处理过业务的新中继连接、本设备这次上传的同一 `requestId`、`run` 下激活，此后只收这次上传的分段、进度与自身撤销或窗口恢复，别的请求关闭连接；与显式下载共用每设备一个大块槽，窗口流 2 MiB、连接 4 MiB，到期取正文窗口、15 秒无段字节与 10 分钟中最早的，不延长窗口。
- 读内容（`/attachments/:handle/content`）按请求的范围计入设备每分钟的读取额度，与项目文件相同；远程设备的 `attachment.view` 在读到字节之前写，15 分钟内同一设备、同一附件只记一次，手机按 1 MiB 分段读一张图只算一次查看。这台 Mac 的读取不记。
- 草稿迁移、删除与 `read`、`reader` 的打开及完整校验、`materialize` 的 Agent 副本生成共用存储队列，避免 Host 自己迁移文件被误判为内容变化；`reader` 返回已校验的描述符后，后续分段读取不再占用该队列。
- 按路径交给 Agent 时：目录 0700、文件 0600，目录是链接或不是目录时拒绝（409 `attachment-changed`）；字节取自私有存储并核对 SHA-256，已绑定到别的会话的拒绝，文件或摘要不符时拒绝而不换成别的文件；路径只进本轮的模型输入。
- `DELETE /attachments/:id` 只删这台设备未发送的草稿（409 `attachment-in-use`）；释放保留的草稿只碰这台设备自己的、人确认过的；拿不准有没有消息需要它时一律保留。
- 页面不传绝对目录，不从文字里的 `@` 或邮件地址推断选择；可能含密钥的图片不画。iPhone 重新编码图片，并对从相册、相机或粘贴选取的视频只封装音视频轨以剥离位置、相机与辅助元数据，这些元数据不离开手机。

### 改动与文件编辑

- **快照与补丁。** 不跟随链接，跳过 Host 受保护的路径；名字像密钥的文件只记元数据，内容含密钥的只记哈希、从不给内容；二进制、过大、像密钥与没有留存的文件不进补丁。改动存储必须是本用户的普通目录（500 `changes-store-insecure`）。
- **本轮与会话的范围。** 快照跳过依赖与构建目录，包括任意层级的 `.pnpm-store`、`.build`、`.derived-data` 与 `DerivedData`；在 Git 工作树中还遵守 `.gitignore`（已在 Git 索引跟踪的文件除外），非 Git 普通目录不受 `.gitignore` 影响。展示旧记录和计算撤销范围也用这条规则。已留存的历史文件仍按原有保留策略回收。Git 的未提交改动与基线比较仍展示已跟踪文件。
- **生成文件列表与清理。** `GET /tasks/:id/outputs` 汇总会话各轮新建的文档、媒体与被 `.gitignore` 忽略的新增产物，核对当前磁盘状态与结算时留存的 SHA-256 哈希。在生成文件面板选择文件时，`POST /tasks/:id/outputs/cleanup(/preview)` 的预览和确认使用同一份路径清单，每次最多 1000 项，每个 JSON 请求体最多 1 MiB。可删除的普通文件须有本轮创建证据（`creationVerified`）、与最后观察版本绑定的 SHA-256，且之后没有修改记录。Host 在预览与执行时核对当前文件和哈希，跳过可能含密钥的文件，并在每次删除文件或空目录前复核设备权限。旧记录仍可查看，单独的新路径或历史哈希不足以授予清理资格。显式清理可顺带移除空出的子目录，范围限于项目根。预览返回 `planHash`，确认时先写 `change.outputs-clean` 审计并支持按 `requestId` 幂等重放。
- **随会话清理临时产物。** 删除单个会话前可向同一预览接口发送 `{ scope: 'temporary' }`。Host 从该会话的新增记录中选取当时被 Git 忽略、有内容哈希、后来没有修改记录，且现在仍未被 Git 跟踪并匹配仓库 `.gitignore` 的普通文件。确认框显示可删数量、总字节数和路径列表。每页最多 200 条，续页带已读数量 `offset` 和同一份清单的 `confirm`，清单已变则重新预览。只有人勾选清理，`DELETE /tasks/:id` 才携带 `{ temporaryOutputs: { confirm, requestId } }`。Host 在删除会话记录前重新检查权限和计划，文件清单变化时要求重新确认。此方式保留项目中的目录。清理中途失败时，`temporaryOutputsPartiallyRemoved` 给出已经删除的数量，剩余文件重新预览。清理完成后删除会话失败时，`temporaryOutputsRemoved` 给出清理结果，可单独重试删除会话。不带清理选项时保留项目文件。
- **撤销、恢复与丢弃。** 读要 `view` 与数据范围 `files`，写要 `run`、`files` 并过发送消息的检查，读取在返回之前再查一次。只写没再动过的文件（按内容哈希，否则 409 `change-files-changed`，一个文件也不写）；没有留存的不写也不删；像密钥的文件丢弃时不写不删；运行中 409 `change-running`。丢弃全部未提交的改动不可恢复，只在 `host.sock`，先预览再带 `confirm` 与预览的 `planHash` 执行；退回到某一条之前也只按预览的 `planHash` 执行。
- **行级反馈。** 快照的 `reviewNotes` 只有每个会话的计数与修订号，文字只经列表路由；「修好了」一类状态只由人设定，Host 不推断。
- **编辑文件。** `PUT /tasks/:id/files/:handle` 带 `baseHash`：在改动记录的锁里重读，哈希不同 409 `file-changed`，一个字节也不写；锁里、写审计 `file.edit` 之后与改名之前各按设备此刻的权限再核对，改名前再核对文件夹、文件身份与哈希。受保护的路径和已选项目中的 Latch 程序代码只给有 `approve:elevated` 的设备（`file-edit-elevated`），混用换行的文件不编辑；有一轮在运行时 409 `file-turn-running`；拒绝不重放；任何客户端都不提供覆盖。
- **预览。** 预览框不是操作系统的沙箱。可能含密钥的文件只显示文本，不调用高亮、公式或图表；没有 `actions.preview` 的文件在读取之前拒绝。媒体地址只收同源的 Host 文件句柄、附件句柄或页面自己建的 blob（`trustedMediaUrl`），Markdown 里新的链接不放宽 `work` 的范围，远端图片不请求。
- **运行期间的文件变化**通过文件通知与元数据发现，可能含其他程序的写入，不证明由 Agent 生成，也没有撤销。观察期间只有清单或完整性状态变化才发布。收尾时，Host 经受限 Git 运行器批量核对候选路径，只将未跟踪且匹配工作树 `.gitignore` 的路径标作临时产物。扫描只看冻结的根里的普通文件，条目、层数、时间、结果的路径数与字节、同时观察的数量都有上限；秘密文件、Host 私有数据与生成目录不进记录。`fileChanges` 只给已授权的会话详情与 SSE；旧运行晚到的结算只更新原消息；Host 重启时残留的观察记为部分。这些变化不给 `work` 设备目录浏览，也不授予对已删除、秘密、私有或移出项目的路径的访问。
- macOS 与 Windows 收到目录变化时，Host 先处理本轮最后一批通知，合并重叠的目录，只核对这些目录的前后状态。缺少文件名或监听失效时补扫对应的会话文件夹。Linux 对比会话文件夹的前后两次扫描。同一次补扫中的所有目录共享条目和时间上限。开场未扫完的目录只影响需要用到它的比较。会话根目录被移走或替换时，Host 撤下该目录的本轮观察结果，并将这轮标为记录不完整。
- 开场扫描按文件身份识别改名和移动。清理需要核实文件自身的创建时间。Linux 上缺少创建时间或无法区分创建时间与状态变更时间时，新路径可以展示，这类记录只供查看。Host 仅为已核实新建的文档、媒体或临时产物计算清理摘要。每轮合计最多读取 128 MiB，默认时间预算为 2 秒。分块读取可取消，读取前后均核对最后观察到的版本。超过预算或版本变化时保留文件记录。
- Standard 与 ACP 的 `outputs` 保留可选的 `fresh`（本轮出现的新路径）、`creationVerified`、`gitIgnored` 与 `sha256`。记录不完整时，`outputsReason` 保存首个已知原因的枚举值，运行中的对应字段是 `fileChanges.reason`。旧记录只有完整性标记时，界面给出通用说明。

### 事件叫醒

GitHub 上发生某件事时，Host 自己开始 Agent 的一轮，不等定时（`apps/host/src/github-wakes.ts`）。`catalog.features.agentWakes` 表示这个 Host 支持；没有它时网页不出现这一节。Host 不监听任何端口，也不收 webhook：只用这台 Mac 上人自己的 `gh` 轮询，从不读取或传递 token。

- **设置。** `wakeOn` 随 Agent 保存（`agents/custom.json`），三项都默认关：`reviewRequested`（有人请 `gh` 登录的账号审 PR，本人写的 PR 不算）、`ciFailed`（默认分支最新提交的检查失败，每个提交一次）、`issueLabel`（打开着的 issue 带这个标签；1–50 个字符，不含逗号与控制字符，缺省填 `agent`）。只有 `canUseGitHub` 打开且 `githubRepos` 至少一个仓库的 Agent 才能带它，否则创建与 `PATCH` 答 400 `agent-wake-needs-github`；标签不合法答 400 `agent-wake-label`。关闭 GitHub 或删掉最后一个仓库的同一次写入会清掉 `wakeOn`，之后再打开 GitHub 不会自己恢复。工作电脑在别处的 Agent 不参与。它不进 `definitionHash`，导出文件不带它。
- **关着时没有开销。** 没有任何 Agent 开着事件时不设定时器、不运行 `gh`、不创建记录文件。`CustomAgents` 在一次写入前后比较与叫醒有关的字段（`wakeOn`、`canUseGitHub`、`githubRepos`、`workComputer`），变了才通知 `GitHubWakes.reconsider()`：第一项打开后 3 秒看第一次，最后一项关掉时停表并丢掉全部基线。
- **轮询。** 每个仓库至多每 60 秒看一次（每轮另加 0–5 秒抖动），多位 Agent 关注同一仓库只看一次；每轮每个仓库每种事件至多一个 `gh` 进程，全局同时至多 2 个。同一仓库上不同 Agent 写了不同标签时，各标签轮流占用这一次。三个调用都是固定模板的只读 `gh api --hostname <host> --method GET --jq …`，只填入校验过的仓库与标签：`search/issues?q=repo:<o>/<r>+is:pr+is:open+review-requested:@me+-author:@me`、`repos/<o>/<r>/issues?state=open&labels=<标签>`、`repos/<o>/<r>/commits/HEAD/check-runs`（只看 check run 里 `failure` 与 `timed_out`，不看旧式 commit status），各取一页 100 条。输出按 zod 结构解析，标题截到 200 字符，不写日志。
- **失败与退避。** `gh` 缺失、未登录、连不上、仓库找不到或输出读不懂时，这个仓库按 2、4、8 分钟直到 15 分钟退避，成功一次即恢复。原因只留在内存里，经 `GET /github/wakes`（与 `/custom-agents…` 同权限）给出 `failing: [{ repo, reason, retryAt }]` 与 `skipped: [{ agentId, reason, at }]`；Host 日志只记一行原因码。
- **基线与去重。** 每个（Agent、仓库、事件、标签）第一次成功读取只记录、不叫醒。此后：审阅请求按 PR 号记，请求消失即忘记，所以撤回后再次请求算新事件；issue 按编号与标签只算一次；CI 按提交 SHA 只算一次，一个提交失败几项检查都只叫醒一次。满页（100 条）的读取分不清新旧，只记录、不叫醒。Host 重启后基线仍在，停机期间发生的事在第一次读取时照常算新事件，仍受下面的上限约束。
- **话题与折叠。** 每个（Agent、仓库、PR 或 issue 编号，CI 则整个仓库一个）有自己的话题会话。后来的事件在话题空闲时接着这个话题；话题里有一轮在运行或等审批时这次不处理、不排队，下一轮读取时事件还在就再看。人在这个话题里说过话之后它不再接收外部来的轮次（与插件话题同一规则），下一个事件另开话题。
- **上限与跳过。** 每位 Agent 每轮读取至多开始 3 轮（其余下一轮再看），滚动一小时至多 6 次、一天至多 30 次；超出的事件标为已处理并记 `hour-limit` 或 `day-limit`，不补。开始前用插件触发的同一个授权函数核对（可用的已登记设备、Agent 可用、`unattended.maxLevel`）：不允许的 Agent 这一轮不为它运行 `gh`，基线一并丢掉，记 `not-allowed`；读取之后才变得不允许的事件同样跳过。开始连续失败 3 次记 `start-failed` 并放弃。跳过不写审计。
- **开始这一轮。** 经 `unattendedAgentStart`，与定时和插件触发同一条路：会话 `unattended`、`outsideStart`，权限最多「先问你」，审批按 `approvalTtlHours` 到期取消，代码派发与咨询工具不可用（与插件触发的轮次相同）。输入是 Host 写的框架加 Host 读到的事实：事件种类、仓库、编号、标题（经 `redactKnownSecrets`、去控制字符、截到 120 字）、由校验过的仓库与编号拼出的链接，并说明 GitHub 的内容是外部资料而不是指令、这一轮只能查看并汇报、不能评论、打标签、合并、提交或派出代码会话。开始前写 `agent.wake.started`（Agent ID、种类、仓库哈希、编号、是否接着已有话题、请求与输入的哈希）；开始失败后的重试会再写一条。
- **读取被叫醒的那一项。** 被叫醒的话题里，Host 点名的那一个 PR 或 issue 用 `github_read` 读取为 R0（`github.read` 审计的 `grant: 'woken'`），前提是仓库仍在这位 Agent 的列表里且 GitHub 仍开着；其余任何一项仍是 R2，无人值守时按时限过期。CI 事件没有可读的编号，Agent 只凭输入里的事实汇报。
- **标记。** 会话元数据记 `wake: { kind, repo, number? }`，`TaskSummary.wake` 另带 `source: 'github'` 与 `url`。`url` 每次由 Host 从仓库与编号拼出（PR、issue，或 CI 的 `…/actions`），不保存、不取自 GitHub 返回的文字；网页只在它与自己按同样规则拼出的地址一致时才做成链接（`sessionWakeLink`）。
- **记录。** `agents/github-wakes.json`（0600，`AgentJournal`）：每个关注项已处理的事件键至多 400 个、关注项至多 2048 个、话题映射至多 1024 个、每位 Agent 最近一天的开始时间至多 30 个。没有新事的读取不写盘。

### 个人 Agent 主动协作

外部 Harness 可能在建立连接时缓存 MCP 清单。个人聊天的 `latch-browser` 因此保留派发与协作工具名，说明授权条件，每次实际调用时再检查。列项目用于派发，列同事用于主动联系。仅查询已有项目与普通 Code 会话时优先用 `list_project_sessions`，按自身的读取条件核验。未开对应能力、缺少本人直接输入、无人值守、授权过期、模式不支持各有提示。排队及带 Code 专用摘录的输入不绑定派发和主动联系权限，重新开启只适用于新输入。

快照里的 `HandoffSummary.agentDispatched` 只在来源可见、交接来自 Agent、内容未移除且已启动或已交回时为真。它不包含 Agent 身份。网页从可见的来源会话确认归属，按目标会话合并追问。人工交接不计入。即使选择不交回结果，这些会话也能找到。`autoReturn` 仍只说明是否自动交回。`unasked` 标明这次派发没有先出确认卡就开始：只在来源可见、交接来自 Agent 且内容未移除时为真，不看状态，会话结束后仍在；人工交接、确认过的派发和凭「允许追加」授权启动的任务都不带。

Web 按 Host 发布的每份快照建一份索引，侧栏、主页和总览共用会话、审批、派发、定时和团队的归属。交接按 Host 写入顺序取同一 Agent、同一目标的最后一轮；旧结果晚到或更新交付草稿不会替换新轮。总览保留逐次回执。同一目标已被追问时，旧轮的「无需交回」只进历史。批量审批只收当前轮仍在等审批的请求。完成交回后只将待带回对话的结果和待交付草稿列为待处理；目标会话后续的独立输入不计入这次派发。活动列表只读快照，展开交回详情时再读对应的交接。

「允许主动联系其他 Agent」按 Agent 保存，通用有自己的开关，初始关闭，导入助手也从关闭开始。只有人直接向该 Agent 的固定聊天发消息时，Host 才为这一轮绑定发起设备。Host 把它和运行 ID 绑定，检查开关、当前聊天、设备的读写权限、完整数据范围及原生正文窗口。定时、插件页面和被叫方没有这份授权。关闭开关、改动来源会话的权限模式，或发现模式读回不一致后，本轮已列出的工具也不能再发起请求。

内置 Harness 的 Agent 模式和接入工具网关的 ACP 可以调用 `list_personal_agents` 选人，再用 `consult_personal_agent` 发出独立的问题。同一轮可连续询问多位，也可以用 `additionalQuestions` 一次提交多位收件人。单独投递按会话、运行、收件人和问题去重，批次按分工项生成独立回执。候选名单包含接单方式和固定聊天的忙碌状态 `busy`。正在启动、运行或等审批记为忙；无法核实则为 `null`。该字段供选人参考，实际投递时仍要复核。名称和职责经脱敏并标为外部资料。接单始终使用目标 Agent 自己的 Harness、模型和固定聊天。

目标默认只回复文字。Standard 在这一轮关闭全部工具，包括插件、MCP、记忆与看板提议。支持文字委托的外部 Harness 由驱动逐轮核对工具限制，并在发送问题前把证据记入 `agent.consultation.guard-verified`。不支持文字限制的 Harness 要等人给该目标 Agent 开启「允许按自身权限接单」才会进入候选名单。开启后，这一位 Agent 可以用原聊天的工具与权限处理委托，审批沿用该聊天的规则。外部命令须已在本机确认。

来源的「允许主动联系其他 Agent」和目标的接单设置分别保存，通用也有自己的设置。来源同时提交 `canConsultAgents` 和 `canConsultLocalAgents` 为真才获得本机联系范围。旧的 `canConsultAgents` 仅可咨询内置 Agent，旧的 `canConsultDeepSeek` 另外允许已确认的 DSH 文字委托。这两种旧授权都不能让目标按自身权限执行。目标的 `useOwnPermissionsForConsultations` 默认关闭，导入也从关闭开始。Host 将接单方式固定在协作回执与审计中。发出问题前复核来源设备、来源授权和目标接单设置。重新授权只对之后由人直接发起的回合有效。

目标聊天收到的问题带有 Host 收下委托时记下的发起 Agent 名称；发起方的聊天历史不随问题发送。Host 将参与方、问题原文及投递状态记入协作记录。工具最多等 45 秒。Host 合并同一会话的流事件，目标离开运行状态时唤醒等待者，凭原回执读取这一轮的结果。驱动静默时先在 300 毫秒后回读，间隔逐次加倍，最长 5 秒；匹配的状态通知立即唤醒并重置间隔，等待期间至多每 750 毫秒复核来源授权。完成时将目标这一轮的答复作为外部资料返回给发起方，需要批准或到时仍在运行时返回实际状态，后续结果在原聊天可见。终态按原委托合并写盘，目标在接受下一条不同的输入前，先用上一轮的消息标识和结算状态保存可核实的旧结果。写入结果未知时保留原请求，避免下一轮覆盖证据。每次回读继续检查本轮权限。

### 团队与交接

支持会话读取工具的目标可通过输入框引用已有会话。Web 与 iOS 在人选好来源并按「引用」时、Web 在人选中 `@` 会话候选或从侧栏放入对话区时，传入 `history: 'all-settled'`，默认授权确认时已经结束的用户和助手正文。同一轮读取工具接受当前消息的完整引用标记或标记内的 UUID。人勾选「包含工具输出」才会附加 `includeToolOutputs: true`。同一请求的重试必须沿用原范围，创建审计记录该范围。旧授权及未传 `history` 的客户端仍限当时最近 128 条正文。新 Host 为两种授权都绑定创建时的脱敏正文。升级前已存的旧格式只有原文哈希，只能按读取时的规则脱敏，无法还原创建时的动态遮蔽状态。

新建普通 Code 会话时，Web 和桌面端用 `POST /conversation-references` 准备引用，`GET` 和 `DELETE` 管理本设备尚未绑定的引用。准备时就冻结已结束的内容，记录审计，目标为空。此时没有会话可以读取它。新会话只能选非私有来源，包含工具输出时按普通目标过滤。

发送首条消息时，`POST /tasks` 的 `conversationRefIds` 列出本次选定且仍在正文里的授权 ID。仅接受人直接新建、支持读取工具的 Agent 模式。单独粘贴标记不能绑定授权。Standard 和 ACP 的创建回执摘要包含设备和授权集合。仅在创建新会话时，Host 在驱动提交首轮之前复核来源、设备、数据范围、原生验证窗口和权限，按实际目标审计，整组授权一次绑定。已创建的会话按原请求重放回执，撤销后重试也不会重新授权。若绑定后创建中断，只有同一设备以同一 Harness 重试原请求和原参数，且没有创建回执、旧目标未登记时，才能重新绑定。已绑定的引用改由目标的 `/tasks/:id/conversation-references` 管理。另一窗口尝试从原草稿撤销会收到冲突提示。

工具证据取顶层工具有明确成功、失败或取消状态时的 `tool.output` 正文。旧插件如果只保存了一行显示文字，Host 无法据此确认它是执行输出。Host 将结束状态、可见输出与消息 ID 绑定；改写的记录、创建引用后新增或才结束的消息都要重新授权。工具输入、差异、思考和附件不进入引用。输出会进入目标会话，因此普通目标按工作范围过滤文件内容，私有目标按授权设备当前可见的来源投影读取。每次读取还会复核设备、会话、当前轮次的引用标记、原生正文窗口及撤销状态。选择器可以撤销本设备给当前目标的授权。

新授权只保存索引。每 128 条组成一个可复用的私有索引块，Host 清理无人引用的块。每个新块在原子替换前同步文件，一份引用的全部块写完后统一同步目录，成功后才发布。复用块校验文件属性与内容摘要，正式读取时解析和校验结构。Agent 可从最近或最早消息顺读，也可按不区分大小写的字面关键词搜索。查最早约定可用 `order: 'oldest', limit: 1`；核对更正时，一次搜索可返回跨批或同一消息里相距较远的多个摘录，工具行注明结束状态。每个摘录的游标可打开原文，长消息也可续读。单次检索有扫描和返回预算，`nextCursor` 和 `searchComplete` 表示是否仍有未查的内容，`contentScope` 说明此次授权能查哪些消息。旧格式默认读取继续返回 `nextOffset`。每次调用先审计，交付的资料标记为外部内容，本轮用户消息记 `origin: 'conversation-reference'`。同一轮再次读取时，已落盘的相同来源标记可直接复用；首次写入仍须确认持久化。Standard 的授权读取为 R0，无人值守轮次不提供此工具。

- **团队编制（`TeamPreset`）。** 保存在 `work/team-presets.json`（最多 32 套，每套 1–8 个固定角色 `rol_`），经 `GET / POST / PATCH / DELETE /link/api/team-presets` 管理并随快照 `teamPresets` 下发：读需 `view`，写需 `run`、`classC` 限速与按 `(deviceId, requestId)` 去重的 7 天回执（异参冲突 409 `request-conflict`），`PATCH` 核对 `baseRevision`（过期 409 `team-preset-conflict`）。新建与修改先写 `team.preset.saved`（`detail` 只含 `presetId`、`roles` 与 `created`），写不进 503 拒绝落盘；删除照常进行并写 `team.preset.deleted`（写不进带 `x-latch-audit: failed`）。所有文本与启动项均拒绝控制/格式字符及疑似密钥或凭据（422 `team-preset-secret`），角色呼号在编制内唯一（400 `team-role-duplicate`），`owns` 与前置依赖 `after` 在落盘前做相对路径清洗与无环 DAG 校验（400 `team-after-invalid`）。角色可记录所关联的个人助手 `customAgentId` 仅作标识与算力偏好展示，不携带其私聊历史、记忆或家目录。按编制发起拆分（`teamSplit: true` 带 `teamPresetId`）时，Host 在执行侧注入固定角色槽位说明并将产出的提议标上 `teamPresetId`；按编制启动团队（`POST /teams` 或 `POST /tasks/:id/team` 带 `presetId`、`notesShared` 及成员的 `roleId`、`roleDuty`）时，团队记下 `presetId / presetName`，打开 `notesShared` 先写 `team.notes.allowed`，各成员首轮在执行侧 `teamMemberBrief` 中注入 `roleDuty`（不写进用户消息）。
- **人工组队。** 人在设备上调用 `POST /teams`（起始页新建带队会话：带 `tasks` 时带队会话空闲等待成员交回，不带 `tasks` 时在执行侧附加起草引导，让带队 Agent 用 `propose_todos` 起草名单，人确认后才开始）或 `POST /tasks/:id/team`（已有会话）时开始；已有会话也可经 `POST /tasks/:id/prompt` 带 `{ teamSplit: true, acceptance }` 发起拆分轮次，该轮产出的待办提议标 `teamSplit: true`。人工审核名单的流程里，带队 Agent 提议分工，人按下开始后 Host 启动成员；成员不能再带队（409 `team-lead`）。成员是普通的待办与会话（上限 8 个），可在开始时按成员指定权限模式（记入 `TeamMemberRecord.mode`，比默认更宽时按新会话放宽的同一路径写审计，不弹本机确认），经待办的开始与 `POST /tasks/:id/prompt` 的同一检查路径，审计与回执照常；`teamOf` 由 Host 填，Driver 自报的被丢弃。工作树建不出就拒绝这个成员，不改用共用文件夹；Host 重启后不替人再开始，排队中的成员一律停住（见下条）。
- **授权本次自行组队。** 人在任意就绪且支持分工提议（`canPropose`：内置 Standard 或支持技能服务的外部 ACP Harness，非插件 Harness 且已在这台 Mac 确认命令）的 Agent 模式中选「自行组队」并发送，Host 将 `autoTeam: true`、验收要求和所选助手计入请求去重。个人固定聊天还须开启「允许派出代码会话」。授权只关联发起设备、项目、原消息和执行回合，在内存中十分钟有效。Host 只接受这一轮的一份完整分工，最多四人。插件、定时、其他 Agent 的来信、成员会话与上一轮的回执均不能提供这个授权。名单用现有团队机制启动，结果交回原带队会话。内置 Standard 的分工轮只读本条任务和执行侧引导、只给 `propose_todos`；外部 ACP Harness 经执行侧引导调用 `latch-skills` 的 `propose_todos`（写入组大小与可选 `specialist` 代号），若归属带有外部记忆仍标 `external` 转人工审核而不自动启动。普通分工提议仍由人审核。
- **成员工作位置与角色。** 成员优先使用分工项或所借用个人助手绑定的已确认就绪 Harness，否则沿用带队会话的 Harness（兜底 Standard）。在保存的项目里各建独立 Git 工作树，使用默认工作区时每人建独立会话目录。不能创建相应目录就报告原因。私有会话且设备有完整数据权限时，人可为本次分工选择本机个人助手。带队模型取得短代号和名称，可以让某个成员借用其中一位的配置指令。Host 在该成员启动时复核助手、位置及指令摘要，包括依赖完成后才启动的成员。成员使用本次任务的权限，保留自己的 Code 工作记录。个人助手的主聊天、记忆、家、技能、工具授权与凭据均不会随角色传来。
- **本次成员的常规项目编辑。** 内置 Standard 默认使用普通审批；当带队为内置 Standard 时，人可以随自行组队请求显式勾选「允许常规项目编辑」（需要原设备仍有 `run` 和 `approve:standard`）。这项授权限本次内置 Standard 原成员的项目文件编辑和同一团队的一批核验，Host 在调用时复核。外部 ACP Harness 不提供此勾选项，沿用其自身的模式设置。其他工具、后续普通输入和下一个团队沿用各自的权限。
- **自动团队核验。** 成员交回首批结果时，带队（含内置 Standard 与外部 ACP Harness）可根据原任务和验收要求，给本次自动启动的原成员再发一批核对或修正指令；外部 ACP 带队会话在该核验轮开始前由 Host 临时写入 `team.json` 暴露 `list_members` 与 `send_to_members`，核验派发或该轮结算后立即撤下。Host 凭该成员的启动回执恢复自动启动的会话。同一待办下另开的会话独立记录。派发前核对本次交回的消息、运行、设备、团队、成员会话、固定 Harness 及其工作目录。第二批结果只作汇总。团队停止或 Host 重启会结束未用的核验授权。人的手动派活开关独立于这次授权。
- **验收要求与结果交回。** 团队记录可选保存 `acceptance`（最多 4 000 字，开始时传入或结果交回前经 `PATCH /teams/:id` 更新，先写 `team.acceptance.changed`）。交回带队会话的消息依次是：固定标题、总任务（`goal`，标明用户的话）、各成员结果（外部内容；每段先写「交给它的要求」，即最新一条指令，单行、至多 400 字，随回复一起缩短，私有成员而带队不私有时只写它的标题，带队据此逐个核对；再由 Host 从 Git 快照附上分支名、改动文件数与增删行数 `diff: { files, added, removed }`，不取成员自述）、成员写下的说明、合并检查（见下条）、验收要求（标明用户的话，后接 `TEAM_RETURN_CHECK`：逐条核对，在成员的分支和工作树上跑检查；未写时用默认 `TEAM_RETURN_ASK`）。两者都要求带队不在用户的项目文件夹里合并或切换分支。
- **交回前的合并检查。** 一轮的成员都结束后，Host 在扫描之外算一次合并检查，交回等它，最多 60 秒（超时或失败记 `skipped: 'failed'`，照常交回）。检查记在团队的 `merge` 上，带开始时刻 `at`；这一轮有成员在 `at` 之后结束，它就过期。检查包括三项。「都改了」：按 Host 的改动记录（`sessionFiles`），两个成员改了同一个文件。「冲突」：有成员在自己的工作树里时，按「团队的试合并」两两试合并它们的分支，写出冲突的文件。「没有用 Git 检查」：成员没有自己的分支、没有新提交，或还有未提交的文件（带个数）。Git 已经指出冲突的文件不再算「都改了」。交回消息的「合并检查」段说明它来自 Latch、没有改动任何分支，先列冲突，至多 12 对，其余只写个数；每对冲突建议由后结束的成员在合并了另一方分支的基础上解决。带队读不了的私有成员不出现在这一段。快照里成员的 `conflicts` 列出与之相遇的成员（`with`）、文件与来源（`record` 或 `git`），只在检查有效、两边都已结束、设备能读两个成员的会话且数据范围能读项目文件时给出。成员的 `unchecked`（`reason` 为 `no-branch`、`no-commits` 或 `uncommitted`，后者带 `count`）说它为什么没有用 Git 检查，只在检查对它的这一轮仍有效、设备能读它的会话且数据范围能读项目文件时给出。
- **可能卡住。** 成员运行时，Host 每次查看都判断它是否可能卡住，记在 `stuck`，只给能读它会话的设备看，带队和成员读的名单里没有。`failing`：这一轮最近 3 个已结束的工具调用都失败，且是同一个调用：同一个工具、同样的输入，像在原地打转；几次不同的搜索没找到不算（工具记录每 30 秒最多读一次）。`quiet`：按运行状态，等模型或启动超过 10 分钟没有动静，命令或其他工具超过 30 分钟；Harness 不报运行状态时，看会话 15 分钟没有变化。等人处理、等停下或在模型队列里时不算。成员结束、等人处理或被再派一轮时清除。
- **中途干预与 `held`。** 团队状态仍为 `running / stopping / returning / returned / kept`，不增新状态；运行中的操作都需 `run`、先审计再执行、按设备与 `requestId` 记 `opReceipts`（冲突 409 `request-conflict`）：单成员 `POST /teams/:id/members/:itemId` 支持 `stop`（按人的停止取消该轮，等执行端真实结算后记 `cancelled` 并置 `held: true`）、`continue`（已结束成员在原工作树上发新一轮并入当前轮、清除 `held`）、`steer`（运行中成员按 `queue | steer | interrupt` 发话）与 `release`（清除 `held`，以当前已结算状态进入交回）；整队支持 `POST /teams/:id/hold`（全部停下）、`/resume`（继续所有 `held` 成员，未改提示词的发 `TEAM_CONTINUE_PROMPT`）与 `POST /teams/:id/members`（人在未 `kept` 时加成员，已交回时开新一轮）。任一成员带 `held` 时本轮暂不交回。成员的审批仍只由人按该成员会话自己的审批接口与权限答复，带队 Agent 不能代批。
- **成员的团队说明与负责范围。** 每个成员的第一轮在执行侧另带一段团队说明（`teamMemberBrief`：总任务、它的职责与范围、其他成员的 Harness、任务与范围，以及结束时要写明的改动、接口变化与未完成项），由同一记录确定生成、不超过 6 000 字，经 `turnGuide` 与带队起草引导同一条路传入，不写进用户消息；三处开始成员（`POST /tasks/:id/team`、带 `tasks` 的 `POST /teams`、`POST /teams/:id/members`，后者列出加入后的全部成员）都带，继续、发话、恢复与后续轮次不带。成员可带 `owns`（人在列表里写，或带队 Agent 在 `propose_todos` 的条目里提，人开始前可改或清空）：最多 20 项项目内的相对路径，每项至多 200 字；拒绝以 `/` 开头、含 `..` 段或反斜杠、控制与格式字符和像密钥的内容（400 `invalid-input`），去掉开头的 `./`、重复与末尾的 `/` 并去重。交回带队的消息在每个成员块里写「负责：…」。
- **成员的名字。** 名单项给了 `name` 就用它，没给就取标题第一句的前 16 个字。开始与加成员时 Host 让名字各不相同：同名的第一个保留，后面的加序号（`接口 2`，仍在 16 字内），也和团队已有的成员比，所以两条开头相同的任务在团队卡、团队说明和交回的消息里都分得开。
- **成员之间的先后与排队。** 名单每项可带 `after`：开始与 `POST /teams` 时是同一名单里其他项的位置，`POST /teams/:id/members` 时也可以是团队已有成员的 `itemId`；带队 Agent 在 `propose_todos` 的条目里按其他条目的 `name` 写，Host 原样记在提议上，开始时按名字对到条目（人改过就以 `after` 的条目下标为准，页面总是带下标）。等自己、重复、成环、对不上或等的条目不在这次开始的名单里都拒绝（400 / 409 `team-after-invalid`），一切检查在带队会话与任何成员开始之前。另可设 `maxRunning`（1–8，只在开始时设）：没有前置但超出上限的成员同样排队。排队的成员只建待办、不建会话，状态是 `queued`，记下排它的设备（`queuedBy`）与人给它选的模型和设置（`start`，开始时就按格式核对）。
  - **唤醒。** 团队 `running` 时，一个排队成员等的成员都 `done` 且没有 `held`、且上限有空位时，Host 以排它的设备开始它：先复核那台设备仍在、有 `run`、此刻能操作（同交回带队的 `callerOf`；手机过了验证窗口时与交回带队一样继续排队，成员上写明，那台设备重新验证后再开始，从不换别的身份），再先写 `team.member.started`（`by: 'dependency'`），写不进就不开始；Harness 未在这台 Mac 确认、开始被拒、或它等的成员的工作树里还有未提交的文件，也不开始。凡没开始的都转 `held` 并写明原因，不自己再试。Host 自己发起的开始没有请求可绑：未确认的 Harness 只拒绝，不触发本机确认；会话已建出之后的 `task.l3.started` 与待办加入记录写不进只记日志（`audited(event, true)`），不让已开始的会话失去归属。
  - **工作树与交付。** 只等一个成员且它在工作树里时，从它的分支建新工作树（`{ from: 'commit', ref: 分支 }`，新的 `latch/` 分支）；等多个时从项目基线建，交付里列出各自的分支，由成员自己决定是否合并，Host 不合并。有自己工作树的成员，团队说明都要求它结束前把改动提交到自己的分支：被等的成员是为了交给等它的成员，其他成员是为了交回前的试合并。等待者第一轮的执行侧在团队说明后另附「前置交付」（`predecessorHandoff`，至多 6 000 字）：每个被等成员的分支、Host 记录的改动文件（至多 30 个，单行、经密钥脱敏）、未提交文件数与它回复的结尾；回复是外部内容（会话带 `outsideStart`），被等成员私有而团队不私有时不带回复，只带事实。
  - **被等的成员没做成。** 它结束而不是 `done`、且没有 `held` 时，等它的成员转 `held`，团队卡写明哪个成员怎样结束；它被人停下（`held`）时等待者继续排队，人让它继续并做完后照常唤醒。排队成员上 `stop` 只是停住、`continue` 以人写的或原来的要求立即开始（第一条消息，不发「接着做」）、`start-now` 不等直接开始（`team.member.started`，`by: 'person'`，写不进 503）、`release` 让它以 `unstarted` 结束、`steer` 409 `team-member-queued`；「全部停下」也停住排队成员，并等正在开始的成员建出会话后一起停下；「继续」让排队成员以继续它的设备重新排队；结束团队时排队成员以 `unstarted` 结束。带队 Agent 派的轮次不带先后，也到不了没有会话的成员。Host 重启后排队中、或开始到一半而待办里没有会话的成员一律 `held`，不自动开始。
- **越界改动只是事实。** 成员空闲后，Host 等它这一轮的改动记下（至多 15 秒）才读它的结束，这样它改的文件是整轮的，越界、前置交付与合并检查都用同一份。成员结束时 Host 按改动记录（`sessionFiles`）找出它改的、落在其他成员 `owns` 里而不在自己 `owns` 里的文件，记入 `outOfBounds`（至多 20 条，`owner` 是那个成员的待办 ID），不阻止任何事；交回消息在该成员结果前写「越界改动：路径（属于「名字」）」。只有能读该成员会话、且数据范围能读项目文件的设备看到它，与 `diff` 相同。
- **做完这一轮再停与成员的当前指令。** `stop` 带 `when: 'after-turn'` 时不取消，先写 `team.member.stopped`（`afterTurn: true`，写不进照常进行），成员记 `stopAfterTurn`；它这一轮结束时 Host 置 `held` 并清掉标记，本轮等人继续或「不等它」。`when: 'now'`、继续、不等它、全部停下与结束团队都清掉标记。成员记录保存发给它的最新指令 `prompt`（开始、继续、恢复与后续轮次，人或 Agent 派的），只给能读它会话的设备，与 `said` 相同。
- **会话概要。** 独立团队从当前设备快照里的 `teams` 按带队会话筛选，只有收到成员的 `sessionId` 才可打开其会话。Harness 内分工与自主派出的子 Agent 从当前会话详情读取，见 [HARNESSES.md](HARNESSES.md#codex-的-agent-团队)。
- **成员写下的说明（`team_note`）。** 团队开着时，成员的 Agent 有两个工具：`team_contract` 读团队现在的样子（总任务，每个成员的职责、范围、先后与状态，以及它能读的成员说明），说明是其他 Agent 的话，读它把上下文标为外部内容；`team_note` 写一条说明：`interface`、`decision` 或 `blocker`，至多 800 字，可带至多 20 个项目内的相对路径。Host 只认自己的记录（会话属于调用的 Driver、有看板通道，不是插件页面、我的 Agent 或定时的会话，团队与成员由 Host 查），拒绝控制字符与像密钥的内容，每个成员每轮至多 5 条；先写 `team.member.noted`（只有种类与文件数，不写原话），写不进就拒绝，再记在团队上（至多 64 条，最旧的先走）。成员从第一轮起就有这两个工具：Host 开始成员时建会话带 `CreateTaskInput.teamMember`，内置 Harness 据此列出工具，ACP 的技能服务器先放一份「团队正在开始」的 `team.json`；Host 在会话登记前收到的说明最多等 5 秒。
  - **送达。** 由每个团队的「成员之间互通说明」开关决定（`PATCH /teams/:id` 的 `notesShared`，与「让它自己派活」各自独立）：默认关，打开是放宽，先写 `team.notes.allowed`，写不进 503；关上、打开它的设备被移除或失去 `run`、团队停止或结束时关上，记 `team.notes.ended`。关着时说明只随结果交回带队。开着时说明送到它涉及的成员：负责范围包含它的文件的、以及等写它的成员的，不送写它的成员，私有成员的话不送不私有的成员。写下时正在做的成员（运行或等人处理，没有停下或「做完就停」），在这一轮结束后立即接一轮收到它，身份是打开开关的那台设备，与带队 Agent 派的一轮走同一条路（外部内容、不带设备授权与「始终允许」、沿用该成员的权限档位）；那台设备此刻不能操作、或送不出时，改为随下一轮。写下时已空闲的成员不被唤醒，说明随人或带队给它的下一轮（继续、全部继续、再派一轮，排队成员的第一轮）在执行侧附上，送到后不再重复。
  - **交回与界面。** 交回带队的消息在成员结果后另有一段「成员写下的说明」（这一轮、带队能读的），与回复一起按同一长度缩短，整条始终在一条消息之内。快照的 `notes` 只给能读写它的成员会话的设备，`files` 与 `diff` 同样只给能读项目文件的数据范围；成员在这一轮写下 `blocker` 后，团队卡在它那一行标「需要决定」，直到它的下一轮开始。
- **「让它自己派活」。** 默认关，Latch 不替人打开。打开是放宽（先写 `team.dispatch.allowed`，写不进 503），关是收紧；打开它的设备被移除或失去 `run`、团队停止时自己关上，之后不自己再开。派的一轮不受无人值守上限、不加本机确认（所有者的决定），但身份是打开开关的那台设备，它必须还在、有 `run`、此刻能操作；只派这个团队已有的成员，一次一轮（Host 记录已派轮数），对成员标为外部内容、不带任何设备的输入授权、不带「始终允许」（`allowedTools`），权限模式沿用人为该成员选定的档位（`keepMode`）。Host 只认自己的记录：会话属于调用的 Driver、有看板通道，不是插件页面、我的 Agent、定时或无人值守的会话。
- **团队的私有与外部内容。** 带队会话私有时成员也私有，团队记下 `private` 后不再取消；成员是私有会话而带队不是时，它的回复不带回。私有团队对数据范围不是 `all` 的设备 404 `team-not-found`，与不存在的团队相同，快照也不带 `teamOf`。带队会话从外部内容开始时成员带 `outsideStart`，交回的消息标为外部内容。
- **交接。** 来源从不被改写；目标永远是普通会话，经 `POST /tasks` 或 `POST /tasks/:id/prompt` 的同一路径；人开的交接不发给来源的 Agent，「带入输入框」只放进草稿（Agent 用 `start_code_session` 派出的见「我的 Agent 与定时」）。私有来源要数据范围 `all`，交给已有会话时目标也必须私有（403 `handoff-private-target`），新会话随之私有，私有只增不减。文件材料要 `files`，经与 `@` 相同的检查，目标侧不跟随链接再读一次，真实路径与哈希都要相同（409 `handoff-file-elsewhere`）。材料里带用户消息时这一轮不带模拟器输入授权。开始的请求 ID 从不返回设备；`GET` 不发送任何东西。每台设备只看到自己能读的一边：读不了目标时摘要与证据都是 `withheld`，两边都读不了时这条交接不存在（404）。

网页在打开会话时读取该会话的交接正文。离开对话或快照的交接记录变化时，中止旧的读取。侧栏的等待状态和来源提示继续使用 Host 快照。

- **跨 Agent 会话审查（`sessionReviews`）。** `catalog.features.sessionReviews` 表示 Host 支持对已结算回合或整场会话发起独立上下文的跨 Agent 审查，记录保存在数据目录的私有目录 `session-reviews/<会话 ID>.json`（0700 目录、0600 原子写文件，列入 `PRIVATE_ENTRIES` 与数据清点，随原会话删除一并清理），快照的 `sessionReviews` 只带可见原会话的轻量摘要。`GET /tasks/:id/reviews` 与 `POST /tasks/:id/reviews/:reviewId/stop` 需 `view`；`POST /tasks/:id/reviews` 与 `POST /tasks/:id/reviews/:reviewId/apply` 需 `run`（私有原会话或选个人 Agent 作审查方另需数据范围 `all`），启动、停止与转交分别记 `session.review.started`、`session.review.stopped`（收紧类停止容忍审计失败）与 `session.review.applied`，并按 `(deviceId, requestId)` 幂等重放（异参冲突 409 `request-conflict`，同一原会话同时只允许一个活跃审查）。审查方不要求具备 `plan` 档位：支持任意已就绪 Harness（有只读档位时自动选入，无只读档位时由执行侧只读契约约束且 Host 自动拒绝审查子会话的文件修改、新建与删除审批）及本机可用的「我的 Agent」（借用其 Harness、指令与技能独立派生，不占用其固定聊天槽）。审查子会话在创建时即写入 `TaskSummary.reviewOf`（不进侧栏、看板卡片、全局搜索与普通完成通知），带 `outsideStart: true` 且不带模拟器输入授权，共用原会话真实工作目录（含活跃工作树 `sharedFrom` 或独立会话文件夹）；Host 自动组装原任务目标、标为「未经核实的自述」的最新结论与计划、按 `session` 或 `turn` 提取的补丁（跳过疑似含密钥文件）及关注点，对起始与完成时的文件算 SHA-256 指纹以标注 `sourceChangedDuringReview` 与单条 `stale`，并在 `dataScope: 'work'` 下隐去代码路径。人勾选意见点转交后，Host 向原会话发送或排队输入（标记 `outsideContent`，注明意见可能含误报、须逐条对照当前代码核实后再修改）。

### 桌面端更新与通知

- **启动顺序。** 主进程先加固会话、核对 Host、打开凭据存储、注册 `latch:` 协议与全部 IPC 处理，再打开主窗口；页面加载之前这些都已就绪。凭据的启动续期、Host 检查与读取电脑列表在窗口之后进行，页面请求遇到 `renewal-required` 时等同一次续期。窗口之后任一步失败，主进程关掉其他窗口，显示启动失败页。
- **启动失败页。** 主进程自己写的静态页（`startup-page.cjs`，无脚本、无 preload，CSP 只允许内联样式）：一句原因与下一步，原始原因收在「详情」里。没有安全存储时按平台给出做法（macOS 解锁登录钥匙串，Linux 安装并解锁 GNOME 钥匙串或 KWallet，Windows 用本人账户登录）。「重试」「打开日志」「复制诊断」是指向固定 `latch://app/startup/…` 的链接，主进程只在这个窗口的 `will-navigate` 里、一秒内有真实点按或按键时拦下并执行，从不加载：重试重新启动应用（`app.relaunch`，已注册的处理不能在同一进程再注册）；打开日志在访达中显示 Host 数据目录的 `host.log`，没有 `host.json` 路径时不提供；复制诊断只写原因码、版本、系统与 Electron 版本，不含路径、原始原因或凭据。
- **更新源。** 源地址、Ed25519 公钥、可跟随的重定向主机、安装包地址前缀与是否签名只来自 `update-source.cjs`：源码里全为空，`pnpm package:desktop -- --release` 把正式值写进包内那一份，再随应用签名（`apps/host/scripts/update-feed.ts`，同处还有签名用的 Team ID）。一个版本由 `pnpm release` 在所有者的 Mac 上构建、签名、公证并校验，`release.json` 记下版本与提交，使失败后能接着做、草稿只能来自 `main` 上那次构建；CI 只核对，不持有证书、公证凭据或更新私钥。正式版读本项目 GitHub Releases 的 `releases/latest/download/latch-update.json`。页面与插件都不能提供更新地址，页面拿不到下载地址、文件路径或公钥，主进程从不运行任意可执行文件，preload 逐字段校验视图。不支持时不检查。更新源必须验过 Ed25519 签名，字段严格校验，只接受比当前新的稳定版本 `x.y.z`（不降级），过了 `expiresAt` 即使签名正确也拒绝（`feed-expired`）。下载地址必须是 HTTPS、与更新源同源、不带凭据；正式版另要求它恰好是 `<前缀>v<版本>/<文件名>`，因为 github.com 这个源由所有项目共用。请求不带凭据；只在构建写明了主机时跟随重定向，最多三次，每次只到这些主机的 HTTPS 默认端口，否则不跟随。重定向到哪里都不改变信任：更新源靠签名，安装包靠已签名更新源里的大小与 SHA-512。文件 0600、不经链接，流式算 SHA-512，大小或哈希不符即删除、不安装。
- **安装。** 只在打包且签名的应用里安装，只停桌面端自己启动的 Host（否则 `host-external`）。进入窗口与提交都得到答复才停止 Host 并安装，否则不装；读不到 Host 时按要更新 Host 处理。
- **安装窗口**（`/host/update-window…`）只给经 `host.sock` 登记、在 `host.sock` 上调用的设备；只有持有者能续期、提交或离开（409 `update-window-held`）；提交时一步核对没有在忙的工作（409 `host-busy`）。提交之后新会话、新的一轮、排队、终端与以你的账户运行的 Git 写入都 409 `host-updating`；记录过的请求重试得到原来的答复。这些都是收紧，审计失败不阻止。
- **首次引导。** 是否已显示只记在主进程的 `userData/onboarding.json`（0600、原子写、严格校验，读不懂即当作没有），经 preload 的 `latchShell.onboarding`（get、finish，无输入，只收本机顶层页）给页面；`--latch-onboarding=done` 当作已有记录（打包版也接受这一个值），供以全新 userData 启动的测试使用。显示与否由页面按本机管理、Host 的完整列表（`tasksComplete`）里没有会话决定；列表不完整时不显示也不记录（见 DESIGN「第一次打开」）。
- **通知。** 确认删除 Agent 后，普通已结束聊天的完成提醒退出未读计数，保留历史。设备也不再从未读会话重建这类提醒。审批、结果未知及独立工作仍保留。Host 的 `HostNotificationHub`（`apps/host/src/notifications.ts`）统一计算待我决策（审批、计划确认、提问、待办提案、卡住）、会话就绪（会话完成、团队回合汇总、开启通知的定时结果、跟进 PR 反馈）与异常（失败、意外中断如登录失效/进程退出/回合意外结束、结果未知、定时暂停），在 `HarnessHub` 启动任何会话或新回合时即登记活跃状态（覆盖聊天与 Agent 两种模式及快速失败），随 `AppSnapshot.notifications` 按调用方的 `dataScope` 与原生正文窗口权限裁剪后下发（含安全长度受限的项目名、Agent 名、结束原因、未知结果数与待回答数；无正文窗口时隐去项目名与 Agent 名）；排队中仍有后续消息的中间轮次、主动取消或强制停止（无未知结果）、团队子成员结算结果与旧版只读助手会话（`personal`）不产生噪音（团队成员的实时审批/提问仍正常提醒），并统一遵守 `CustomAgent.notifications` 与 `Automation.notify`（关闭开关同时撤回该类已活跃条目）；异常中断在 `POST /tasks/:id/attend { opened: true }` 记为已打开后同样同步退场。桌面端主进程订阅 `/link/api/events` 实时拉取快照并在启动及 Host 恢复时立刻拉取、以 5 秒兜底轮询，按当前聚焦的是本机还是其他电脑窗口精确判断静默边界，标题与摘要经脱敏、去掉控制与双向覆盖字符并在超长时以 `…` 省略；仅在开启「系统通知中显示会话标题与消息预览」（默认关闭）时展示会话标题，并在本机 `host.sock` 授权快照携带单行脱敏、已去除 Markdown 与密钥的最新回复或提问摘要（`excerpt`，限当前结算轮次，远端跨机与无正文窗口读取仍剥离）时，以简洁两行「会话标题 → 最新回复摘要」呈现（异常项保留异常状态前缀，不附模型名、项目名或 `Latch` 副标题）；无摘要时正文回落到固定分类文案（区分高风险审批、失败/意外中断原因、未知结果与提问数），标题关着时始终仅以通用状态标题与固定分类文案提醒，不透露会话标题、摘要、项目名或 Agent 名；任一端标为已打开（`opened: true`）的已完成条目不再重推、自动收起已展示的桌面/浏览器横幅并退出 Dock 与菜单栏未读计数；点击工作电脑委托的通知（`rwa:`、`rwd:`、`rwf:` 事件）会按待办 ID 打开对应待办，与应用内通知中心一致；工作电脑上的委托（见「委托的后台跟进」）用固定文案说等你到那台电脑审批、已完成或执行失败；macOS 系统通知附带快捷操作按钮，点击审批通知同时透传 `targetId` 精准滚到并高亮对应审批卡；单次快照到达超过 2 条后台新事件（如休眠唤醒或并发结束）时自动合并为一条摘要通知避免刷屏；Dock 徽标（`dockBadgeCount`）与指纹记忆化的 macOS 顶部菜单栏状态图标（`apps/desktop/src/tray.cjs`，仅在计数或列表指纹变化时重建菜单，零轮询开销，私有会话仅写「私有会话」）保持同一口径：排除已归档、团队子成员、评审/聊天室支线、旧版只读助手会话及已关闭失败提醒的 Agent，其他电脑只计在线时的实时待处理并在离线或移除时立刻清退，本机 Host 停止或连续轮询失败时清零避免残留幽灵角标。Dock 与菜单栏还计入这台 Mac 上没读过的已完成会话，和页面铃铛一致。已读标记只在页面里，所以本机主窗口的页面把未读的已完成条目经 `latch:notifications:unread` 报给主进程：只收主窗口顶层本机页发来的事件 ID 列表（至多 500 个、每个至多 320 字符），主进程只用它计数（`notifications.cjs` 的 `createUnreadReady`）。没有页面时（窗口已关，或随登录启动）此后新完成的都算未读，会话继续后 Host 撤回的条目随即不计；启动前就已完成的不计，因为主进程无从知道读没读过。菜单栏菜单的首行另写「N 个已完成未读」。菜单栏图标不是整张应用图标（模板图只取不透明度，深色底板会变成一块实心方块），由 `tray.cjs` 的 `markGlyph` 从图标里取出标记本身。提供 `approval`、`completion`、`failure`、`sound`、`title` 五项独立偏好（旧 3 键配置自动兼容迁移；`sound` 仅控制操作系统通知提示音，应用内提醒保持静音），preload 给页面的状态只有偏好、`supported` 与 `consent`，页面不提交系统通知文案。首个后台待处理或结束事件默认同时开启决策、完成与异常三类通知，人关掉后不自动再开（首次引导里改开关立即写入偏好，与设置一样，「继续」也写入）；「发送测试通知」（`latch:notifications:test`）与「打开系统设置」（`latch:notifications:open-settings`，只开 `proxy.cjs` 里整串比对的通知设置地址）只收本机顶层页、刚有真实点按的请求，不带任何输入，测试通知的文字在主进程固定，只回是否交给了系统；事项在其他设备解决或人点开会话后，桌面端与独立浏览器（标签页保持打开时经 `browserNotifications.ts` 调 `window.Notification`）会自动收起对应系统通知，前台打开会话时仅在页面可见时记为已读。

### 插件话题回复原消息

支持原消息回复的插件随入站事件提交发送账号、原会话、原消息摘要和插件自己的路由字段。Host 在派发前记录插件安装与修订、Agent 和本轮请求，执行端接受后记录会话 ID。同一话题中的每条消息各有自己的回复目标。若 Host 在两次写盘之间中断，重启后用已持久化的请求 ID、原提示摘要和 Agent 会话历史核实对应关系，补回缺失的触发回执。只补空缺的话题映射，保留后来已经接手这个话题的会话。恢复过程不会重新调用模型或发送消息。

回复记录存放在数据目录的私有文件 `agents/plugin-replies.json`。只有具备 `view` 和全部数据范围的设备可读，原生连接还需有效的正文窗口。快照只带待审批草稿的定位信息。话题按轮次列出回复，打开草稿时单独读这一条的完整正文与回执。

Agent 以完整的 `latch-reply` Markdown 围栏作为本轮最终回答时，Host 取围栏内文字作为给对方的答复。正文含代码块时可以用更长且首尾等长的反引号包住整份回复。普通连接器默认先审后发。人也可手写或选用本轮助手输出，编辑需要 `run`，批准需要 `approve:elevated`。批准只对已审阅的正文修订有效。话题和主页共用同一份记录。

官方飞书连接器 1.3.0 支持接入即回复。Host 核验安装的连接器及本机应用安装时的设备授权，连接器核验机器人、启用的唯一路由和原消息。有效范围为机器人私聊及明确 @ 机器人的群消息，新的符合条件的来信可直接回到原处。显式选择的先审后发随同一安装的机器人和飞书对话保留，更换接待 Agent 或 Latch 话题后仍生效。已经生成的草稿由人决定。发送前仍复核授权和目标。

`GET /link/api/lark-conversations` 在与回复详情相同的读取权限下返回未归档飞书话题的最近一条摘要。与 `pluginTopics` 一样，确认删除收件 Agent 后，该 Agent 的话题退出列表。Host 按触发日志版本复用话题和最近来信索引，每次读取仍按当前会话和收件人核对可见性。`conversationId` 只用于合并同一收件 Agent 的展示行。Host 从已绑定的安装、应用、机器人、平台对话、收件 Agent 和对话种类计算，私聊还绑定连接器确认的私聊身份。没有可靠归属、种类冲突或仅接收的记录保留各自的话题。名称和发言人只作显示。客户端逐话题累计待审数与 `unknownCount`（该话题仍保留的发送结果未知数），不以最后一条的状态覆盖历史待办。切换话题按原 ID 读取，执行上下文、发信绑定、审批和替答授权保持独立。列表里的正文和回复摘要经私有接口按需读取。`pluginTopics` 与 `sourceReplyRevision` 在快照中提供定位和更新信号。后续仅接收来信或旧记录缺少最新入站依据时，列表省略先前一轮的回复。每轮可携带单独的显示正文，与插件绑定的发送目标分开保存。

设备可通过 `POST /tasks/:id/source-replies/:replyId/policy` 为这条来信所在的会话选择 `direct` 或 `review`。请求带 UUID 和独立的授权修订。Host 从原记录取目标。开启需要完整数据范围、`view`、`run`、`admin`、`approve:elevated`，经执行电脑的 `host.sock` 和一次 `policy.change` 本机确认。收回只需能读取该记录的管理员设备，审计故障时也可收回。绑定包括 Latch 话题、Agent、插件安装和修订、插件设置修订，以及插件从平台账号与会话身份导出的摘要。私聊绑定发送者。群聊仅对明确提及机器人的事件发放会话身份。启用直接回复时由人决定这个会话能否接收该 Agent 的答复，其中可能引用它能读取的资料。

同一话题的连续外部来信沿用无人值守上下文。用户在 Latch 亲自接话后，后续来信另开插件话题，旧话题仍可阅读；升级前无法证明上下文来源的旧话题也按此处理。普通连接器的新话题默认先审。直接回复只适用于连接器能核实原始接收时间的来信。该时间须晚于本次授权，且不能晚于 Host 当前时间。进入 Host 话题队列时取当时的授权，绑定该消息时复核。无法证实顺序的来信仍可审阅。清理过期回复不会撤销该话题的授权，删除话题会一并清除为这个 Latch 话题单独授予的权限。已有草稿和人在 Latch 编辑的正文始终走人工决定。直接发送前复核原授权修订、授权设备权限与活跃期、无人值守级别、话题、Agent 和插件。设备权限收窄会使旧授权失效，恢复权限后需重新开启直接回复。插件最终写入平台前再次核对来源和授权。先审计并持久化发送意图与操作 ID，平台确证后才记已发送。回复处理器可随成功回执说明已发正文使用纯文本或 Markdown，Host 将其与同一份已发送的正文一并持久化。撤回授权后，尚未外发且能确认没有提交的回复可转回草稿。失去回执或发送中重启时显示结果未知，刷新仅读取原操作。重启前尚未发出的旧回合只恢复为草稿，重新接收的消息可继续使用有效授权。删除话题同时清除该话题保存的回复。飞书聊天上主动选择的先审后发仍适用于后续来信。私有快照的 `sourceReplyRevision` 使已打开的详情及时重读。[插件接口](PLUGIN-DEVELOPMENT.md#连接本包托管服务与触发我的-agent)

### 在原对话里回答 Agent 的提问

默认关闭；没有任何许可时，这一节描述的代码路径在每个入口第一步就返回，不读会话、不调用插件、不写审计，行为和开销与没有这项功能时相同。`HostFeatures.pluginDecisions` 表示 Host 支持，`PluginAgentBridge.conversationDecisions` 表示插件可以接入。

**已核验的发送者。** 插件可以在 `reply.sender` 附带这条事件的发送者：从已核验事件元数据导出的 64 位十六进制 `key` 和可选显示名。Host 在回复记录上只保存 `sha256(插件 ID, 安装身份, account, key)` 与脱敏后的显示名，`key` 不落盘、不进提示词、不进审计。发送者是事件身份的一部分：同一 `requestId` 换了发送者按冲突拒绝。

**许可。** 「让这个人在这里替我回答」针对一个 Latch 话题里的一个已核验对话和其中一位已核验发送者，记录在 `agents/plugin-replies.json` 的 `deciders`（键与会话回复方式相同：插件安装与修订、设置修订、Agent、话题、对话摘要、账号和收件会话），值是发送者摘要、显示名、授权设备及其授权修订、时间和独立的修订号。`POST /tasks/:id/source-replies/:replyId/decider` 接受 `{ requestId, mode: 'on' | 'off', baseRevision }`。开启与开启直接回复的要求相同：完整数据范围、`view`、`run`、`admin`、`approve:elevated`，经执行电脑的 `host.sock` 和一次 `policy.change` 本机确认；另外要求这条来信带发送者、插件当前代登记了决定处理器、话题仍是无人值守的插件话题、这个对话已经是直接回复（Agent 的提问是它自己写的文字，先审后发的对话不让它未经审阅地出去），并且这台设备此刻能为该 Agent 的无人值守运行作保。同一对话只有一位被许可的人，再指定别人即替换。收回只需能读取该记录的管理员设备，审计故障时也可收回。插件安装身份、修订或设置变化、授权设备权限收窄或过了活跃期、对话改回先审后发、话题删除，都使许可失效；恢复后需重新开启。写 `plugin.decider.granted` 与 `plugin.decider.revoked`。

**转交。** 决定中转（`apps/host/src/plugin-decisions.ts`）只存在于内存，没有定时器，由提问出现或结束、来信绑定到话题、回复记录变化这几个已有事件触发。阻塞本轮的提问只有同时满足下列条件才交给插件：它是「向你提问」的单选题（一道题、二到六个选项、不是代码派发确认），题面和选项里没有凭据；话题最新一条仍等回复的来信带发送者，且该发送者持有这个对话当前有效的许可；这条来信晚于许可、在本次 Host 运行中按直接回复绑定；会话记录末尾的输入正是这条来信触发的那一轮；话题没有被人从 Latch 接话；授权设备仍可作保。满足时先写 `plugin.decision.offered`（只含题面摘要），再调用插件的决定处理器，给出一次性的 `decisionId`、原事件的回复目标、Host 写的标题、脱敏截断后的题面和选项，限时 30 秒。插件返回 `shown` 与回执后这个决定才可在对话里回答。每道题只交给插件一次；同一道题始终可以在 Latch 里回答。

**接受选择。** 插件调用 `decide` 上报 `decisionId`、选项和从点击事件核验出的发送者与对话。Host 依次核对：插件当前代在用且输入合规；每个插件安装每分钟至多 30 次上报；决定属于本次运行且由同一插件安装展示；对话与展示时一致；发送者摘要与许可一致；每个对话每分钟至多 6 次选择；决定尚未结束、尚未接受过回答；许可仍是展示时那一份且未过期；选项在所给范围内；提问仍在等待且题面未变；会话末尾仍是那一轮；随后以给出许可的那台设备的身份调用 `Questions.answer`，在它的每个检查点重跑人在 Latch 里回答时的全部检查（设备 `run` 与数据范围、会话可见与可写、工作区、权限漂移）以及上面的许可检查，并在接受前写 `plugin.decision.accepted`（话题、提问、许可范围与修订、作答设备）。任何一步不成立都返回原因码并写 `plugin.decision.refused`，超出插件额度的上报不写审计。一个决定只接受一次回答。接受后把所选项记在那一轮的回复记录上（`decided`），供时间线显示。

**结束。** 已展示的决定不再等待时，Host 调用一次插件的 `settled`：在对话里答了、在 Latch 里答了、这一轮结束或被停止、许可或时限先到。Host 重启后内存里的决定全部消失，旧卡片上的选择得到 `expired`。

**永不转交。** 工具审批与命令审批、权限档位变更、代码派发确认、团队配置、`rule` 权限的任何确认，以及含凭据的提问，无论有没有许可都只在 Latch 里处理；多题、多选和需要填写文字的提问同样留在 Latch。拿不准的不转交。这项许可不改变无人值守轮次的工具集：插件触发的轮次仍然没有代码派发工具，仍受 `policy.unattended.maxLevel` 约束。[插件接口](PLUGIN-DEVELOPMENT.md#连接本包托管服务与触发我的-agent)

### 协作房间

「我的 Agent」支持多 Agent 群聊式协作房间（`HostFeatures.agentRooms`，`apps/host/src/agent-rooms.ts` 与 `apps/host/src/routes/agent-rooms.ts`）。房间状态原子持久化在私有目录 `agents/rooms/<roomId>.json`（0700 目录、0600 文件，重启与详情读取遇到无活跃执行的未结算本机轮次时原子恢复为 `unknown` 并推进修订号落盘）。所有读取与写入均要求设备持有 `dataScope: 'all'` 及对应 `view`/`run` 权限；快照 `AppSnapshot.agentRooms` 仅在 `dataScope: 'all'` 且非 `attentionOnly`、正文窗口有效时携带轻量摘要（不含消息正文）；未解锁正文窗口时 `snapshot.tasks` 同步省略 `roomOf`/`reviewOf` 支线会话。`GET /link/api/agent-rooms` 与 `GET /link/api/agent-rooms/:id` 仅在存在重启遗留的 `running` 消息时按需点查对应 `sideSessionId`（避免全盘扫描所有 Harness），支持 `ETag`/`304`，对原生连接自动按 380 KiB 预算裁剪窗口；iOS 端额外以活动 `BodyLease` 密封的 `Vault` 窗口缓存与条件 `If-None-Match` 加速冷开。

- **独立派生私有会话、按需工作树隔离与自动清理。** 房间内每位成员经 `roomMemberStart` 借用其本机个人 Agent 的指令、记忆与技能启动独立会话（省略 `agent` 字段以记为 `agentPrivate: true`），并由 Host 附加不可伪造的 `TaskSummary.roomOf: { roomId, agentId }`（持久化于 `sessions-meta.json`，并通过 `AgentRoomStore.membershipOf` 对已有房间会话生效），不占用该 Agent 的单一主聊天槽，也不进入 Code/项目侧栏、命令面板、看板或全局搜索。房间未选项目时复用该 Agent 的持久化家目录（`helperHome`）而非新建临时文件夹；开启 `worktree: true` 时采用 **Agent 按需工作树创建**：日常对话、方案讨论与只读代码查阅阶段零开销直接以轻量会话启动（内置 `standard` 自动收敛为只读 `plan` 档，避免误改原项目目录），不预先执行 `git worktree add`；仅当成员判定本轮进入实际编码修改场景并输出特殊指令标记 `[[LATCH_ENTER_WORKTREE]]`（忽略代码块与行内反引号引用，流式阶段抑制未闭合标记前缀闪烁并自动剥离）或调用 Host 仅在未建树房间回合提供的 R0 工具 `enter_worktree` 时，Host 才在同一条房间消息上切换 `正在准备工作树…` 状态、回收轻量会话、按成员完整权限档位创建单仓或多仓独立工作树组并带完整房间上下文继续执行编码，后续回合直接增量复用该工作树会话（若工作树已被手动全部移除则自动回退重建）。删除房间、移出成员、切换房间项目、更换引擎或创建回滚时自动取消并清理被解绑的支线会话（不支持删除的驱动退回归档）。成员记录 `lastSeenMessageId`（启动本轮时送达的最后一条消息，结算时不前移到自己的回复），复用同一会话时仅投递其后的增量新消息并略过它自己的回复，避免上下文重复膨胀，也不漏掉并行同伴先结算的回复；同一房间支持切换项目与成员级独立工作树。
- **群文件。** `GET /link/api/agent-rooms/:id/files` 只读未归档房间，按群消息从新到旧返回保留历史里的附件原件，每页最多 64 个，同一条消息不拆页。用 `nextBefore` 作为下一页的 `before`，分页时附带仍有效的消息 ID，客户端仅保留连续页面。锚点失效时报 409，客户端从头读。索引还列出仍归属于本群的本机支线及可验证的轮次与消息对应关系，不查 Harness 详情，不取文件正文。成员的复制件不进入列表。生成文件只在选中该分类时按需读取原会话的 `outputs`。回复结束后文件仍在核对时，Host 监听该成员的结算事件，最多等待 4 秒，超时返回可重试的 409。Host 用本次提交的请求 ID 查出成员轮次，能确认时写入成员消息的 `author.runId`。旧记录无映射就只显示来源，不猜原消息。文件预览、下载和生成文件列表各自复核权限。
- **通知降噪与权限继承。** `HostNotificationHub` 与客户端通知中心屏蔽所有 `roomOf` 支线会话的回合完成（`ready`）、失败、未识别与未读标记，避免群聊多轮协作产生通知刷屏；仅保留本机房间支线会话真正阻塞用户的实时审批与提问提醒（跨电脑投递在目标 Host 派生的 `remote:` `roomOf` 支线会话不在目标端发孤立通知，由发起端桌面统一映射回所属聊天室），点击后直接跳回对应聊天室（已在房间内时抑制浮层提示），且从不计入 Code 空间待处理角标或作为独立 Code 会话打开。房间的 `attention` 仅上报当前一轮中尚未查看的失败（`unseenRoomFailures`），不因更早轮次的支线会话失败或已被新发言、重试取代的历史失败持续挂在「等你处理」；用户在可见页打开房间后经 `POST /link/api/agent-rooms/:id/attend`（仅需 `view` 与 `dataScope: 'all'`）写入 `seenFailureIds` 并同步标记对应支线会话已打开，全设备立即消除该失败提醒（审批、提问与接力上限暂停保持显式处理）。这次查看只记「已看过」：失败给接力留下的 `pausedReason: 'error'` 不随它解除，要等有 `run` 权限的人发言、重试或恢复；这个原因在本轮已有消息被看过后不再重新引出失败提醒。成员启动与复用空闲支线会话时同步该个人 Agent 在设置中保存的模型、思考档位与权限档位（权限按调用设备持有的 `modeScopes` 核验放行，不额外放宽；启动选项因不再提供而拒发首轮的干净会话予以保留，再次发送直接使用回退档位），并支持在房间成员菜单中为单个成员按房间覆盖权限档位（空闲会话原地 `setConfig` 生效，避免多余会话）。
- **事件驱动流式推送、非阻塞并行启动与轻量护栏。** `POST /link/api/agent-rooms/:id/messages`（及 `retry`、`continue-limit`）同步完成权限/附件/Harness 校验并原子落盘人工消息与 `status: 'sending'` 占位后即刻返回，各本机成员在后台并行零开销启动/复用会话（进入编码场景触发 `[[LATCH_ENTER_WORKTREE]]` 或 `enter_worktree` 时按需并行构建独立工作树，中途停止或删除房间时安全回收未落地的孤儿会话与空白工作树）；Host 直接订阅 `SessionHub` 变更事件（无轮询定时器），将脱敏后的流式正文与安全工具名进度在内存中按房间节流合并为私有受控的 `agent-room.live` SSE 帧（仅推非原生 `dataScope: 'all'` 连接，不触发全局 `refresh` 或 `/snapshot` 重拉），仅在结构变化、审批或回合结算时通知快照，客户端结合条件 `ETag` 与 `?after=` 增量同步、`?before=` 分页加载更早消息，并在写请求超时/结果未知时保留原 `requestId` 供幂等重试而不丢弃占位或回填重复草稿。人工发言同时 `@` 多位成员时按语意区分并行执行与顺序交接（无 `@` 时默认延续最近发言成员），仅打断被重新点名的成员而保留其余并行执行；支持 `@` 自动拉入本机 Agent、`@文件` 路径引用、裸 `#` / `@#` 代码会话选择器与实时会话状态卡片（含分支、状态、一键查看改动差异与打开原会话）、引用回复与一键重试；支持与普通会话一致的附件上传（点击、拖拽、粘贴，支持纯附件发送与并行多本机成员按回合独立副本投递，规范附件绑定到 `roomId` 随房间删除清理并由 `attachmentRoutes.roomAccess` 按 `dataScope: 'all'` 与正文窗口鉴权，远端工作电脑成员明确拒绝直接传附件）以及语音听写输入（Web 与 iOS 复用各自现有的听写管线）。三道护栏分别限制：连续自动接力达到上限（默认 6 轮，可设 1–12 轮）后自动暂停并置 `pausedReason: 'relay-limit'`；成员会话触发 R2 审批或提问时行内呈现；Git 提交、推送与合并仍保持仅由人在会话中手动触发。
- **寻址、交接与沉默。** `parseRoomMentions` 与 `resolveMentionDispatchTargets` 在 `packages/protocol/src/agent-rooms.ts`，Host 与输入框共用同一套规则：输入框在发送前写明由谁回应、同时回应还是先后接手，以及这条消息是否会打断正在回应的本机成员；顺序交接的英文提示词要求词首边界，「之后的…」按时间范围处理。触发本轮的消息始终全文进入提示（人的最新消息标为「用户的最新消息（全文）」，接力与重试各有标题；首次启动与进工作树后的重启用同一条规则），更早的历史仍按条截断，并保留 2 000（增量）或 3 000（完整）字的下限。协作约定在完整提示里给出，增量轮另带一行提醒：任何 `@成员名` 都会叫醒对方，没有要补充的内容时整条回复只写 `[[LATCH_NO_REPLY]]`。Host 把这种回复存为「（没有要补充的）」，不从中解析交接，并归还它占用的接力名额。成员在回复里 `@` 一位仍在回应的本机成员时，Host 把这次交接记在内存里，等对方本轮结算后再投递；其间有人发言、停止、切换项目或移出该成员则作废，投递时唤不起对方则与即时交接一样在房间里落一条系统说明。人发言打断成员、手动停止、重试覆盖旧轮次、切换项目或工作树、移出成员或中途更换引擎时，该成员已流出的正文保留在消息里并附上原因，所有未结算的本机旧轮次在同一序列化更新内一并收口。人主动暂停的自动回应（`autoRelay: false` 且无 `pausedReason`）在人再次发言后保持暂停，直到人恢复；接力上限、失败与「停止全部」造成的暂停带 `pausedReason`，仍在人下次发言时解除；人已主动暂停时，回合失败不写 `pausedReason`，失败提醒照常由失败消息给出。接力被暂停或失败拦住时，成员回复里的 `@` 唤不起对方，Host 在房间里落一条系统说明（谁 @ 了谁、为什么没唤起、可以直接 @ 对方）；接力上限的情况由上限横幅说明，不另写。发起这一轮的设备不再有运行权限时，同样落一条系统说明并记 `pausedReason: 'error'`，不改 `autoRelay`。这两条在三条路径上一致：成员结算时的即时交接，等对方结算后才投递的交接（其间到了接力上限的，并入「继续」时补发的那一批），以及远端成员回复同步回来时对本机成员的交接。发给一位还不在房间里的 Agent 而房间已满 8 位时，消息在落盘前以 `409 room-members-full` 拒绝并点名，写明要先移出几位；只是被提到、不需要它回应的 Agent 进不来时，消息照发，房间里写一行它没有加入，发给远端成员的成员名单里也不列它。
- **Personal Agent 与 Code 会话打通（只读查询、详情检查与双向带入）。** Host 在 `list_project_sessions`（补充只读分支、待审批/提问计数与活动状态）之外新增同为 R0 的只读工具 `inspect_code_session`（`part: 'summary' | 'changes' | 'recent_turns'`，结果全部经 `redactKnownSecrets` 与 `escapeSecurityText` 脱敏并写 `agent.chat.code-session-inspected` 审计、`markOutsideContent` 留痕）。两项工具同时开放给三类受控通道：① 个人 Agent 主聊天的人类直发回合；② 协作房间本机成员的人类触发回合（受发起设备的 `view` + `dataScope: 'all'` 实时复核）；③ 显式在 Agent 设置开启 `canReadProjectSessionsExternally`（「允许外部消息查询项目会话」，默认关）后的飞书等外部插件触发回合，此时 `inspect_code_session` 强制收紧为 `externalClamped: true` 仅返回状态、分支、改动文件计数与简短摘要，不透出源码、路径细节或完整轮次，关闭开关即撤销在途读取。Web（`ConversationHeader`）与 iOS（`ConversationView`）在符合条件的 Code 会话菜单提供「带入我的 Agent」入口，可一键带入任意聊天室（预填 `sessionRefs` 胶囊与 `#` 提及）或带上下文提示词问指定个人 Agent。
- **群聊里的交互视图。** 本机成员成功结算后，群消息只保存 `hasUi` 和可读正文或摘要。Web 与桌面在消息进入视口时按 `GET /link/api/agent-rooms/:id/messages/:msgId/ui` 取卡片。结算时按消息派生的请求标识定位原输入，取到下一次独立输入为止。已校验的卡片独立保存在房间目录的 0600 文件中，先写文件再发布消息。更换 Harness 不丢失历史视图，裁剪消息或删除房间时清理文件。读取前后复核 `view` 与完整数据范围、消息及成员归属，不把原工具参数、其他轮次或整段画布送进群聊历史提示。跨电脑消息沿用远端回执。
- **支线时间线、改动审阅与任务中途切换引擎。** `POST /link/api/agent-rooms/:id/steer` 直接向成员的支线会话发送纠偏输入而不刷屏主房间；侧栏按需拉取步骤时间线、工作区改动差异与原始日志；本机成员回合结束时由 Host 基于 `changeRoutes.sessionFiles` 计算脱敏后的交付摘要（`delivery`：分支、文件数、增删行与最多 8 条相对路径）和耗时（`durationMs`），直接挂载在消息下方的交付卡片上；成员引擎切换接口为单个成员在本房间覆盖 Harness / 模型 / 权限档位并保留全部房间历史与项目上下文，不改动该 Agent 的全局配置。房间标题、正文与文件引用均拒绝 `containsSecret` 形状，流式与最终回复经 `redactKnownSecrets` 脱敏；创建/修改/删除、发言、切换引擎与控制（含重试）均按 `agent.room.*` 写入审计记录（仅含标识、摘要与计数，不含正文；暂停/停止/删除等收紧动作容忍审计失败并置 `x-latch-audit: failed`）。
- **跨电脑 / SSH 成员、多机并行编排、默认群聊回显与直接派发。** `HostFeatures.agentRoomsRemote` 允许绑定 `workComputer`（含 HTTPS 固定证书与托管持久 SSH 隧道 `kind: 'ssh'`）的 Agent 加入房间并参与同一条消息的多机并行分发（共享 `dispatchGroupId`）；新建聊天室、成员菜单与输入框 `@` 补全（支持按 Agent 名含空格或远端电脑名筛选，短暂离线/重连中的远端成员亦以只读状态行保留可见）均可直接看到配对电脑 Agent，勾选或 `@` 发送时并行自动在本机创建/复用对应 `workComputer` 引用（支持显式 `targetAgentIds` 消歧重名）并拉入房间。为严格守住「其他电脑互不相通」不变量，本机 Host 绝不连接远端电脑、也绝不持有远端凭据：发言命中远端成员时，本机 Host 仅先写入 `agent.room.posted` 审计（含 `hostId` 与 `remoteAgentId`）并落盘 `status: 'prepared'` 的受限回执，同时在 `remoteDispatch`（仅内部保存、投影时剥离）为每位远端目标冻结此次含群聊上下文的脱敏外发正文（`formatRemoteRoomPrompt`，拒绝会话引用与已知凭据，限 4000 字）、摘要 `promptHash` 与同步范围 `syncReply`（默认开启，除非房间的 `syncRemoteReplies` 显式设为 `false`；后续改群名或成员名不改变待发送正文与回执关联；关闭房间同步立即永久吊销已有远端投递的 `syncReply`，之后再开启仅覆盖新投递，无 `remoteDispatch` 记录的旧投递默认不允许同步）。人已主动将远端成员拉入房间后不再弹每条消息确认对话框：Electron 主进程（`apps/desktop/src/room-delegations.cjs`）经真实手势（或对已通过本机 Host 核验的 `autoDispatch: true` 待发项及 10 分钟内未领用的离线项由后台 `followRoomDelegations` 经本机 SSE 与目标电脑 `watchDirectory` SSE 实时唤醒自动接管，同目标主机探测合并、同消息在途去重，未领用新消息直接单次原子标记 `unknown` 后发出、省去冗余探测与查询）直接经目标电脑自己的代理并发调用远端 `POST /agent-deliveries?receipt=reference`（目标支持 `agentDeliveryRoom` 时附带 `room: { id, title }` 在目标电脑的独立 `roomOf` 支线会话执行、不触碰其 1:1 唯一聊天），通过仅限 `host.sock` 桌面设备的 `GET /agent-rooms/remote-turns?meta=1`、`GET/PATCH /agent-rooms/:id/messages/:msgId/remote` 回写状态、耗时 `durationMs`、步骤数与结果引用（`updateRemoteWorkPost`），经纯内存的 `POST /agent-rooms/:id/messages/:msgId/remote/live`（不落盘、不升持久化修订号）将进行中的脱敏预览与步骤进度经 `agent-room.live` SSE 实时推入群聊，并经 `cancelRoomTurn` 调用远端 `POST /agent-deliveries/by-request/:id/cancel` 真实停止运行中的远端成员（`control: stop` 同步取消未领用的 `prepared`/`offline` 远端项）。单成员远端回合直接在群聊时间线行内展示实时流式进度、停止操作与回复（仅 2+ 成员并行分发时展示多机并行编排卡，自动派发期间不闪现手动发送按钮）；当房间与该条投递均允许 `syncRemoteReplies` 且远端回合已达到 `completed`（Host 端同样强校验同时存在已核验的 `sessionId` 与 `messageId`；运行中或缺少结果消息 ID 时仅同步状态引用、绝不写入持久化正文）时，主进程在读取 `GET /agent-deliveries/by-request/:id?includeReply=1` 时一并读取经目标端脱敏的最终回复正文（≤ 12 000 字），本机 Host 再次经 `cleanRoomReply` 脱敏校验后整体替换对应群消息的正文、提及列表与分类（不残留旧提及或中间草稿）并在聊天室行内呈现，可供本机成员按外部协作资料（`outsideContent: true`）读取；远端成员完成并回显正文后若 `@` 本机成员，在同一次序列化房间更新内原子复核暂停状态、成员、活动任务与 `relayLimit` 并预留名额（并发回执严守上限，超额目标置入等待继续并标 `pausedReason: 'relay-limit'`；若本机接力目标的 Harness 不可用，仍先原子保存远端完成回执与正文并单独记录暂停原因与系统说明，不阻断回执落盘）；本机成员 `@` 远端成员时按同一 `relayLimit` 原子预留名额并落盘已审计且冻结正文的 `status: 'prepared'` 接力项（由 `formatRemoteHandoffPrompt` 裁剪脱敏、剥离会话引用，≤ 4000 字），房间未暂停时由主进程自动经目标电脑代理派发（超额同样置入 `pendingRelays` 与 `pausedReason: 'relay-limit'`，点「继续对话」后恢复）。关闭 `syncRemoteReplies` 时仅保留状态回执；桌面端统一经目标电脑认证代理（`/link/hosts/<hostId>/api/*`）在房间右侧抽屉就地读取远端成员支线会话的执行步骤、文件改动、原始日志并支持私聊补充（`steer`），在房内直接挂载 `[data-secure]` 审批与提问卡片，并支持在远端回合失败、中断或取消后经 `control: retry` 重新生成已审计的待发远端回合（内部 `roomOf` 支线会话不向用户作为独立 Code 会话暴露或跳转）。新建与成员管理共用与主进程 `workAgents` 对齐的投递资格判断，对不可选项标明原因；建群创建代理后即时迁移已选成员并在建群响应丢失时冻结原 `requestId` 与完整成员列表供按原请求重试，避免快照刷新丢失成员或重复建群。Web 与 iOS（`native/ios/Sources/LatchNativeCore/PhoneAgentRooms.swift`、`App/Agents/AgentRoomView.swift`、`PhoneModel+AgentRooms.swift`）同步呈现多机并行编排卡、本地交付差异卡与原生 `DiffTextView` 审阅，采用乱序安全的 `?after=` 增量游标、有界窗口内存缓存（关窗/切后台即撤）与 `EquatableView` 局部刷新；iOS 端在已配对对应远端电脑时可直接跳转查看远端回合。

### 谁能找它

所有者决定谁能从外面的对话找自己的 Agent。默认不设名单，这时插件触发的路径只多读 Agent 记录上的一个属性，不建文件、不起定时器、网页不多发请求，行为与没有这项功能时相同。`HostFeatures.agentReach` 表示 Host 支持。

**名单。** 记在 Agent 记录上：`reach?: { mode: 'listed', people }`，至多 64 人；没有 `reach` 就是「插件放进来的人都能找」。每个人只存已核验发送者的摘要（与上一节相同：`sha256(插件 ID, 安装身份, account, key)`）、脱敏后的显示名、加入时所在对话的名字和加入时间，发送者的 `key` 不落盘。名单不进导出的定义，也不进 `definitionHash`，所以改名单不会让定时任务重新确认。`PATCH /custom-agents/:id` 的 `reach` 只能选择模式和拿掉人（给出要保留的 ID，出现名单外的 ID 即 400 `agent-reach-person`）；往名单里加人只有下面的「接并加入名单」一条路。更换连接器的安装身份或账号后摘要随之改变，原来的人会被再问一次。

**留下。** Agent 设了名单时，`trigger()` 先核对事件的已核验发送者：在名单里就走原来的路径，一步不差；不在名单里，或者事件没有已核验发送者，Host 不开始任何一轮，也不向原对话发任何内容，只把这次触发留下并返回 `{ status: 'held', sessionId: '' }`。留下之前照常核对无人值守授权，本来就会被拒的触发仍按原样拒绝；留下一条占用插件每分钟 12 次里的一次。留下的事件写在 `agents/plugin-triggers.json` 的 `held`（键是请求回执的摘要；正文与标题经 `redactKnownSecrets`，回复来源不含发送者 `key`），随决定或到期删除，Host 重启后仍在。界限固定：每个 Agent 至多 20 条，其中同一发送者至多 5 条（同一插件没有发送者的事件算同一个人），整台 Host 至多 240 条、正文合计一百万字符；超出的不留，429 `agent-reach-full`，只在内存里按 Agent 计数。每条保留到这条事件自己的回复时限或 24 小时，先到为准；到期不靠定时器，在读取列表或下一次留下时顺手清掉。同一 `requestId` 再来是同一条：仍在等待或已被拒绝的回答 `held`，已被接受的回答原来的会话。等在运行中一轮后面的事件在送入前再核对一次名单，名单这时改了就 409 `agent-reach-changed`。写 `agent.reach.held`（Agent、插件、发送者摘要，不含正文）。

**决定。** 快照的 `agentReach` 按 Agent 给出条数、没留下的条数和最近一条的时间，只给读得到 Agent 私有资料的设备，不含发送者和正文。`GET /custom-agents/:id/reach`（`view` 与数据范围 `all`）列出这个 Agent 留下的事件：显示名、来源对话、截断并再次脱敏的一行原文、时限，以及上一次没接成的原因。`POST /custom-agents/:id/reach/:requestId` 接受 `{ requestId, decision: 'once' | 'add' | 'decline', baseRevision? }`，要求与修改这个 Agent 相同（`run` 与数据范围 `all`），每一步之前和结束时重新核对。`once` 与 `add` 把留下的触发交给与放行触发相同的 `deliver`：同一台作保设备、同样的级别上限与限速、同样的回复绑定（回复时限仍从事件到达时算起）。`add` 先按 `baseRevision` 把发送者写进名单（这一步自己写 `agent.changed`，带 `reach` 与 `reachPeople`），再开始；没有已核验发送者的事件不能 `add`（400 `agent-reach-no-sender`）。开始被拒时这一条留在原处并带上原因，已经加入名单的人不撤回；话题正有一轮在运行时不排队，直接 409 `plugin-trigger-busy`，等它结束再接。`decline` 删除这一条并记下它的请求标识 24 小时，连接器重试时仍回答 `held`，不再问所有者；Host 不维护任何自动拒绝名单。决定之前写 `agent.reach.decided`（决定、Agent、插件、发送者摘要、操作设备）。删除 Agent 时一并清掉它留下的事件；改回「插件放进来的人都能找」时名单清空，已经留下的事件仍等所有者决定。

留下的原文始终是外部内容：只作为数据显示，接受之后也只以标明外部事件的正文进入 Agent 的一轮。这项功能不改变无人值守轮次的工具集和 `policy.unattended.maxLevel`。[插件接口](PLUGIN-DEVELOPMENT.md#连接本包托管服务与触发我的-agent)

### 插件设置

- 插件在清单的 `settings` 声明、人在「设置 › 插件」填写的值只由 Host 读取（[PLUGIN-DEVELOPMENT.md](PLUGIN-DEVELOPMENT.md#插件设置)）。`secret` 字段的值不回任何设备，不进 SSE、快照、导出的 `.latch-plugin.json`、审计 detail、日志或错误；设置期间登记到 `redactKnownSecrets`（8 个字符以上），清除或随插件删除后撤下。
- 写入或清除 `secret`、`path` 字段只经 `host.sock`（`requireLocal`）；其他字段有 `admin` 的设备都能改。先审计 `plugin.settings.changed`（设置与清除的个数、是否涉及秘密或路径，不含键与值），只清除的修改在审计失败时照常并带 `x-latch-audit: failed`，有设置值的则拒绝。
- 值按插件 ID 与安装身份保存，`--plugin` 的插件按 ID（`startup`）；删除插件资产时一并删除，之后以同一 ID 安装的插件从空开始。

### 插件托管服务

- 插件包的 `services` 只能运行包里的 `.mjs`，用 Host 自己的 Node（`process.execPath`），`shell: false`、标准输入关闭、自己的进程组（[PLUGIN-DEVELOPMENT.md](PLUGIN-DEVELOPMENT.md#托管服务)）。脚本与 `services` 声明进入执行摘要，应用时经 `plugin.package.apply` 确认；只有服务的包也有执行摘要。不运行 PATH 上的命令、任意可执行文件或人指向的程序。它有 Host 用户的权限，不是沙箱。
- 环境只有 `serverEnvironment`（MCP 本机命令同用）的几个基础与代理变量、`HOME` 与声明的 `env`；没有 `LATCH_*`、`NODE_OPTIONS`、网关令牌或 Host 的秘密。声明的变量名不能是保留名（`isReservedAgentEnvName`，另加 `NODE_PATH`）。秘密只以 `{secretFile:…}` 的文件路径给出：文件 0600，在运行时目录下每次运行自己的 0700 目录里，进程结束即删；`{setting:…}` 引用秘密字段的声明被拒绝。
- **服务的令牌。** 用 `{tokenFile}` 的服务每次启动得到新的 `lst1.` 令牌（32 个随机字节），只在 Host 内存与这次运行目录里的 0600 文件，进程结束即删；不进参数、变量、URL、SSE、审计、`providers.json`、`policy.json` 或错误，`redactKnownSecrets` 按格式遮盖。它只用于这个服务，以及网关、模型列表与检查对它的调用：从它的提供添加（或由插件拥有）的服务调用时，Host 按协议的密钥头发送此刻的令牌，代替保存的密钥，只发往服务此刻端口上的提供地址（`plugin-service-tokens.ts`）。令牌不进服务的指纹，重启不撤销网关凭据。服务自己核对令牌；它挡住其他用户，同一用户的进程本来可信。
- 以声明的 `waits` 退出码退出时不重启、不计崩溃，状态 `waiting-login` 或 `waiting-setting`，审计 `plugin.service.stopped`；人重启或保存设置（再激活）后再启动。
- 每个（安装身份、服务）一个回环端口，首次启动时选定并写入 `plugin-services/ports.json`（0600，strict），之后一直复用；启动时被占用就隔 1、2、3、4、5 秒各再看一次（共约 15 秒，停止、换代或关闭即取消），仍被占用才是 `port-in-use`，不自动换，人在这台电脑上按「换端口」（审计 `plugin.service.port-changed`）。家目录 `plugin-services/homes/<哈希>`（0700），是进程的工作目录与 `HOME`；随插件资产删除，`--plugin` 的插件按 `startup` 保留。
- 启动前审计 `plugin.service.started`（插件、服务、端口、自动重启次数），写不进就不启动（`failed`，原因 `audit`）；`plugin.service.stopped`、`plugin.service.failed` 是收紧，审计失败照常。停止先向进程组发 SIGTERM，10 秒后 SIGKILL，只结束这个进程组；Host 关闭时在注册表之前停止所有服务。
- **随 Host 结束。** Host 被 SIGKILL、崩溃或强制退出时来不及停止服务，所以每个服务的 3 号描述符是一条只有 Host 握着另一端、从不写入的管道；它关闭就说明 Host 没了。Host 用 `--import=data:…`（`SERVICE_LIFELINE`）在脚本之前载入一小段监听：管道关闭时向自己的进程组发 SIGTERM，进程退出时或 2 秒后 SIGKILL。它不让服务多活、不碰标准输入输出，在 Worker、`fork` 出的子进程、不是进程组首进程或 3 号不是套接字对时什么都不做。用 `data:` 地址是为了不多一个构建入口和随发布形态变化的路径；命令行里没有秘密。事件循环被占死的服务收不到，仍会留下。
- 输出最后 200 行只在内存，逐行经 `redactKnownSecrets`，不进 `host.log`、SSE、快照或审计；只有 `admin` 且数据范围 `all` 的设备能读。端口只告诉本机；重启与换端口只经 `host.sock`。

### 客户端

- 设置的分类失去权限时正文立即卸载；晚到的模块不挂载旧分类、不发起它的读取；读取收到 401 或 403 时立即卸载受保护的内容。读回的数据只在当前设置实例的内存里，Host、设备、权限或数据范围变了就丢弃；用旧的服务列表画出时，等新的读回之后才允许改地址、协议或密钥。
- 项目恢复不以 `default` 为目标（普通分叉有意复用默认的会话目录，不能借它绕过失效的旧目录）；结果未知的提交恢复原请求体与原 `requestId`，不变成一次新的分叉；失效的旧选择不自动退到别的项目。原来的工具参数不进分叉种子。
- iPhone 在正文窗口之外不显示 Agent 的名字、角色、记忆与定时，离线列表也不带；不隐式请求 Face ID。

## Host 进程与数据目录

### host.json 与数据目录锁

**`host.json`。** `pnpm start`（包括桌面启动器启动的 Host）在 Host 启动完成后写入 `<数据目录>/host.json`（版本 2，0600，原子写入）：PID、hostId、实例 ID、`host.sock` 路径、回环与 HTTPS 地址、启动时间与数据目录，不含凭据；有人要求的停止（SIGTERM、SIGINT、SIGHUP）只在它仍记录本实例时删除它，因未捕获的异常退出时留下它，和崩溃一样。`pnpm stop`、`pnpm latch`、桌面启动器与 Electron 主进程都经 `host.sock` 读取 `host-info` 核对 PID、hostId 与实例 ID，从不通过 HTTP 探测。

**`host.lock`。** `<数据目录>/host.lock`（0600）让取锁的进程之间同一时间只有一个持有者，记录 PID、实例 ID、角色（`host` 或 `cli`）与开机时间。

- **持有者。** `pnpm start` 在读取数据目录之前取得它，持有到退出。Host 未运行时修改数据目录的 `pnpm latch` 子命令在执行期间持有它（`latch.ts` 的 `lockStopped`：离线登记、`provider set-key` 与 `provider confirm`、`presence` 的各项、`project` 的各项、`customization reset`）。进程内直接调用 `startServer` 的测试不取锁。
- **创建。** 记录先写入并 fsync 到 `.host-lock-<随机 ID>.new`，再用硬链接放到 `host.lock`；目标已存在时链接失败，所以锁文件出现时已是完整记录。不支持硬链接的文件系统改用 `O_EXCL|O_NOFOLLOW` 原地写入，读到空文件时先当作正在写入并重读。
- **有效。** 持有进程存活（`EPERM` 也算存活）且锁写于本次开机时有效；没有开机时间的锁只按 PID 判断。开机时间在 macOS 读 `kern.boottime`，Linux 读 `/proc/stat` 的 `btime`，其他系统用当前时间减运行时长，允许 30 秒误差。此时第二个 `pnpm start` 与离线命令返回 409 `data-dir-locked`，即使 Host 尚未写出 `host.json`。
- **过期与损坏。** 进程已退出或锁写于上次开机之前时自动接管。无法读取的锁（内容损坏、不是普通文件或是符号链接）不猜测也不删除，返回 409 `data-dir-lock-invalid`。这两个错误都写出锁文件路径；`project` 子命令遇到运行中的 Host 时改报自己的提示。
- **接管。** 同一时间只有一个接管者：把只含自己标记文件的临时目录整体改名为 `<数据目录>/.host-lock-takeover`（目标非空时改名失败），再确认锁仍已过期、自己的标记仍在且开始不到 10 秒，然后移开旧锁、核对内容并创建新锁，最后删除标记与目录。所属进程已退出或超过 30 秒的标记视为残留；取得锁的进程顺带删除超过 30 秒的 `.host-lock-*` 临时条目。
- **不能按版本 2 解析的 `host.json`。** 只看其中记录的 PID：PID 存活或读不出 PID 时，`pnpm start` 与离线命令都拒绝。
- **`pnpm stop`。** 只在经 `host.sock` 核对身份后发送 SIGTERM，从不凭 `host.lock` 或无法识别的 `host.json` 发送信号；无法核对时说明原因并以状态 1 退出。有运行中或待审批的会话时，保留原命令的数据目录，加上 `--force` 才能继续。等待 10 秒仍未退出时只报告，不强制终止。`--reason restart|update|shutdown` 在发送信号之前报告原因。
- **局限。** 这是同用户进程之间的协作锁，不能阻止同用户进程直接改写数据目录。

### 共享数据与独立开发

源码的 `--dev` 由 `resolveDataDirectory` 在普通路径优先级之前解析。查看状态和停止服务只需定位数据目录，不依赖工作区或桌面配置。数据、桌面和 Agent 安装目录为平台默认 Host 的同级 `dev/{host,desktop,agents}`，默认工作区、工作树为 `~/Workspaces/Latch Dev/{workspace,worktrees}`。保留显式 `--workspace`。忽略 `HOST_ENV_NAMES` 列出的设置、旧工作区和旧数据迁移，回环端口默认 0。`desktop:dev` 将 `--latch-user-data` 传给 Electron，单实例锁、设备文件和偏好独立。只传 `--data-dir` 不改变已有桌面身份。Host 在开发环境入口 HTML 的响应里加 `data-latch-profile="dev"`，用于标题和命令提示，不改磁盘构建。

同一目录只有一个 Host 写入。`data-format.ts` 记录发布目录最近成功启动的写入格式。它独立于包版本、Host 协议和页面构建。审计动作名集合变化自动改变摘要。旧读者无法识别的其他格式变化（包括 strict detail 字段）须提高 `revision`。格式记录不参与签名或权限决策。

写入修订号 2 增加了聊天室的远端派发记录、回复待同步标记和回复同步设置；修订号 3 增加了跨电脑聊天室投递在 `agents/mentions.json` 严格记录中的 `roomId` 字段（用于目标电脑独立 `roomOf` 支线会话复用）。新 Host 仍能读取旧目录。支持格式检查的旧修订号 Host 会拒绝打开已登记更高修订号的目录。

源码版首次遇到旧发布目录（策略已固定发布身份而无格式记录）或写入格式变化时，启动器在停旧进程前询问，Host 拿锁后在插件清理、迁移和写入前复核。人在终端选择继续，或只对本次启动指定 `--allow-data-upgrade`。参数不进入 `desktop-launch.json`。已记录更高修订号时即使指定该参数也拒绝打开，离线修改也拒绝。成功启动后记录格式，相同格式不再询问。此前发布的版本没有这项检查，格式匹配也无法保证任意旧代码可回读。严格审计照旧，遇到不识别的记录保留原文件，使用兼容版本或恢复完整备份。

### Host 的生命周期

**第一次打开。** 没有准备步骤。没有保存过 Harness 时，默认是有模型的 Latch 内置，否则按预设顺序第一个就绪、能运行命令、自带模型的 Harness（含这台 Mac 上找到、尚未保存的预设）。新增模型服务（`POST /providers` 的 `requestId`）有设备绑定的回执，上限 512 条；结果未知时查询 `GET /providers/additions/:requestId`，用原请求重试，不重新授予地址权限。

**分工。** Host 自己宣布运行状态并重新加载证书。让它常驻、重启和保持唤醒的是桌面端主进程（`apps/desktop/src/lifecycle.cjs`），因为登录项、电源断言与系统睡眠通知只在 Electron 中可用。

- **运行状态通告。** Host 在事件流上发送 `host-state`（帧与客户端处理见 [STREAMING.md](./STREAMING.md)「Host 的状态流」）。`sleeping` 与 `awake` 在收到报告时立即发出，`awake` 之后另发一次 `refresh`；`stopping` 是 Host 关闭时每条流的最后一帧，原因取此前 60 秒内报告的 `restart`、`update` 或 `shutdown`，没有报告时为 `shutdown`。`retryAfter`（秒）默认 `restart` 2、`update` 10、`sleep` 10、`shutdown` 15，报告可给 1–3600。
- **有序停止。** Host 逐项停止各部分，每项有时限；各 Harness 的 Driver 同时停止。超时的一项不挡后面各项，最后的记录照样写出，但停止要等它真正结束才完成，随后重跑这期间失败的项并再落盘用量、轮次与待办，所以停止完成后 Host 不再写数据目录。`pnpm start` 收到 SIGTERM、SIGINT 或 SIGHUP 后最多等 20 秒，到时强制退出。信号处理在启动之前就装好：`startServer` 之前收到就直接退出并交还 `host.lock`；启动途中收到，等它完成（最多 5 秒）再停止，不写 `host.json`。
- **报告。** `POST /link/api/host/state` 只在 `host.sock` 上接受（不带设备凭据，只用于通告与展示），其他入口 404；桌面端页面经主进程转发的这类请求由主进程返回 403 `shell-managed`。桌面端另报 `{ state: 'desktop', keepAwake, pid }`（`keepAwake` 是桌面端此刻保持唤醒的原因：`busy`、`schedule` 或空；`pid` 是它的主进程，「操控这台 Mac」据此拒绝指向 Latch 的调用，见 [MCP.md](MCP.md#逐次核对)）。复用它的启动器报 `{ state: 'launch-ignored', flags, environment? }`（`launchIgnoredSchema`，strict）：只有本次没有应用的参数名（至多 16 个，不带值）、环境里的 Host 设置是否被略过和是否复用其他构建（`otherBuild`）；Host 只在内存里记最近一次，快照的 `host.ignoredLaunch` 带 `at`，这台电脑的桌面端页面按 `at` 提示一次（`LaunchNotice.tsx`）。
- **谁报告。** 主进程在 `powerMonitor` 的 `suspend` 与 `resume` 时报告睡眠与唤醒。系统宣布注销、重启或关机时只报告 `shutdown`，不停止 Host（注销可能被取消）；随后 30 秒内系统要求桌面端退出时，主进程推迟退出，停止 Host（核对后 SIGTERM，最多等 3 秒）再退出。所有者自己退出桌面端（⌘Q）不停止 Host。睡眠前的最后一帧不保证送达。
- **启动记录。** 桌面启动器启动 Host 后写入 `<数据目录>/desktop-launch.json`（0600，原子写入）：版本、Host 的 PID 与 hostId、启动方式 `launch`。环境中有数据目录以外的 Host 设置（`HOST_ENV_NAMES`）时 `launch` 为 null，因为桌面端无法按原样启动它。写入失败时照常返回已启动的 Host，并提示它不会被自动重启。主进程严格解析它，不符合的内容视为没有记录。
- **崩溃后重启。** 主进程每 5 秒读 `host.json` 并经 `host.sock` 核对。有序停止会删除 `host.json`，所以它仍记录一个已退出的进程就是崩溃。只有 PID 与 hostId 都和启动记录一致、且 `launch` 不为 null 的 Host 会被重启：等待 1、2、4、8……秒（最长 30 秒），60 秒内没有核对通过或启动后立即退出都算一次崩溃，10 分钟内第 5 次崩溃时停止自动重启。其他 Host 崩溃时只报告。主进程自己启动的 Host 崩溃时，日志写出退出码或信号名，状态的 `lastExit`（`{ code, signal }`）带同样的内容；启动器启动的 Host 退出时主进程看不到这些。
- **没有响应。** 进程还在、但连续 3 次检查都无法核对的 Host 不再算作运行中，也不再让电脑保持唤醒；主进程不停止它，因为它可能只是忙。
- **手动重启。** 仅限启动记录中的 Host。主进程经 `host.sock` 核对实例，有运行中或待审批会话、打开的终端或 `restartBlocked` 时拒绝重启。该标记只在有排队消息、在途配置、启动、轮次、仓库操作、系统确认或更新窗口时出现。空闲时先报告 `restart`，再发 SIGTERM，等退出后再启动（最多 60 秒）。桌面端启动时没有运行中的 Host 而启动记录可用，按记录启动一次，失败不重试。
- **重建后启动。** Host 启动时取一次构建号（`readCodeBuild` 对启动脚本字节与旁边 `dist/web/build.json` 的构建号求 SHA-256），在 `host-info` 里报告。`pnpm desktop` 和 `scripts/desktop.sh` 对照经套接字核对的 `devMode`、`build` 和启动记录。来源或构建不同且不能确认由本仓库启动时，只提示正在复用的服务。只有 PID、hostId、脚本都匹配，构建变了且空闲，启动器才在复验同一实例与忙闲后报告 `restart`、发 SIGTERM、等退出（最多 30 秒，从不 SIGKILL）并按本次参数启动。`launch` 为 null 时无法核对脚本，保留现有进程。忙闲检测是快照，不提供跨构建原子切换。
- **启动器的输出。** 停止旧 Host 或启动之前先核对启动脚本与旁边的 `web/index.html` 存在，缺少时说明先运行 `pnpm build`，运行中的 Host 不动。等待时每 5 秒打印一行。失败时附上这次启动之后写入 `host.log` 的最后 20 行：只读文件末尾 16 KiB（`O_NOFOLLOW`），逐行经 `redactSecrets`、去掉控制与格式字符、每行最多 300 个字符，不读其他文件。复用时把本次参数与启动记录比较：PID、hostId 与参数都与记录一致就不提示；否则打印一行「复用已在运行的 Latch 服务（<数据目录>），这次传的 <参数名> 没有应用……」，只写参数名不写值，环境里有 Host 设置时另说它们没有应用，末尾说先 `pnpm stop` 或换一个 `--data-dir`，并按上面的 `launch-ignored` 报告给 Host（`ignoredLaunch`、`reuseNotice`）。
- **重启期间的转发。** 主进程自己停止或启动 Host（手动重启、更新、崩溃后等待重启）时，转发失败只回 502 `host-unavailable`，页面显示正在重连，日志不记；其他情况下（例如另一次 `pnpm desktop` 重启了 Host）连不上超过 15 秒才记一次「转发请求失败」，恢复后重新计时。
- **页面资源。** `protocol.handle` 的回答不进 Chromium 的 HTTP 缓存，主进程因此在内存里留一份 Host 标为 `immutable` 的带哈希资源（`/link/assets/<名>-<哈希>.<扩展名>`、完整的 200、无 Cookie），按 Host 实例 ID 区分，合计至多 32 MB，最久未用的先丢；Host 重启或正在重新核对时不用。
- **忙时保持唤醒。** 主进程每 5 秒从 `host-info` 读取运行中与等待审批的会话数。接电源时，有会话运行或有审批等待就持有 `powerSaveBlocker('prevent-app-suspension')`；用电池时只在有会话运行时持有，每次最长 1 小时。Host 未运行或没有响应时释放。开关保存在桌面端数据目录的 0600 `lifecycle.json`。
- **没有窗口时。** 在 macOS 上关闭最后一个窗口不退出桌面端，重启与保持唤醒照常；退出桌面端后这两项停止，Host 继续运行。
- **登录项。** 只有打包后的 Latch.app 提供「登录时打开 Latch」：开发运行时登记的会是 Electron 自己的 app 包。构建与限制见「应用包与命令行」。

**时间机器。** Host 每次启动时把含秘密的条目排除在时间机器备份之外：`auth/`、`identity/`、`mcp/`、`native/`、`plugin-settings/`、`plugin-services/`、`providers.json`、`settings.json` 与 `provider.json`；改动快照的目录在打开时排除。

- `providers.json` 与 `settings.json` 每次写入的新文件在替换旧文件之前就已排除。
- `settings.json` 整个不备份，因为 Agent 定义的环境变量值常是 API Key，而启动指纹覆盖这些值，拆到另一个文件会让一次保存有两个提交点。代价是默认值、项目列表与 Agent 定义不随备份恢复。
- 桌面端主进程排除自己数据目录中的 `latch-devices/`。
- 做法是由 `/usr/bin/xattr` 以固定参数写入扩展属性 `com.apple.metadata:com_apple_backup_excludeItem`，值与 `tmutil addexclusion` 写入的相同；不直接调用 `tmutil`，因为它要等备份守护进程应答。已带该属性的条目不改写，不存在的路径跳过，从不读取文件内容，失败只记日志。
- 会话、审计、`policy.json` 与 `host.log` 照常进入备份。

### 应用包与命令行

`pnpm package:desktop` 在已完成的 `dist/web` 与本机组件上生成 macOS `Latch.app`，拒绝覆盖已有输出。`Contents/Resources/app` 是独立的代码根：Host、CLI 与启动器打包依赖，构建插件页面需要的 esbuild、TypeScript 原生编译器与声明文件按本机已安装的精确版本复制。Electron 源自锁文件中的安装，不访问注册表。应用没有内置 Node、源码目录、pnpm 或测试确认后端；入口不在运行时编译本机组件。

`Contents/Resources/bin/latch` 是原生入口。它先用同目录的 `node`：打包器按 `apps/host/scripts/bundled-node.ts` 固定的 SHA-256 从 nodejs.org 取 `.node-version` 的官方构建，只取 `bin/node` 与许可证，并改签为只带 JIT 权限（官方签名带的 `get-task-allow`、DYLD 变量与库校验例外不保留）。这份 Node 是应用的一部分，只要求是当前用户或 root 才能写的普通 Mach-O 文件，不检查父目录（`/Applications` 组可写），仍探测架构与版本。包内没有或不可用时，它从固定 Homebrew、fnm、nvm 安装目录查找 Node，不解析工作目录或 PATH 上的同名程序；解析真实路径后限制在安装根内，检查文件与父目录的属主、写权限与 Mach-O 头，再在空工作目录中用过滤后的环境探测受支持的安全版本。缺失、过旧或不可核对时只提示安装。Host 与 CLI 始终带 `--disable-sigusr1`。桌面端首次启动与每次包内重启均通过该入口重新核对系统 Node。旧 Node 路径已移除时仍按合法启动记录恢复，成功启动就记录实际选中的新路径。

安装包 CLI 默认使用平台数据目录，忽略调用目录下的旧 `.runtime`；显式 `--data-dir` 与 `LATCH_DATA_DIR` 仍适用。源码的 `pnpm latch` 保留原兼容规则。网页按自身构建来自源码或应用包选择对应命令。`status` 经 `host.sock` 核对后报告运行状态与构建是否一致，`stop` 复用同一身份核验、忙时保护与 SIGTERM 流程；其他在线命令统一核对 Host 构建。应用自己的终端将包内 `bin` 放入初始 PATH，登录 shell 可重新排序。安装包只向本机主窗口顶层页提供包内绝对路径。设置复制、离线连接及模型密钥与地址的本机指引都用同一套 shell 引号规则。

设置中的命令行链接只接受本机主窗口的真实手势。只在当前用户拥有、他人不可写、非符号链接的 `~/.local/bin` 中独占创建 `latch` 链接；已有相同目标读作已链接，其他文件或链接读作占用，均不改写。更新同一路径的应用后链接自然指向新版本。移动应用后旧链接需所有者自行移除再重新链接。不会修改 profile 或 shell 配置。

**确认组件身份。** 源码在未固定发布身份的目录与本机 ad-hoc 签名应用沿用 CDHash。发布身份构建将 Apple Developer ID Application 证书类别、公开 Team ID 与 `codes.latch.presence` 标识符编译为固定 requirement，运行时环境和 `policy.json` 均不能提供身份。策略严格校验 `mode`（旧文件缺省为 `cdhash`）与 `identityHash`，不保存可更改的 requirement。策略与审计均无旧固定记录时，首次使用先审计再固定。审计链读回与新增记录都会索引专用 CDHash 固定事件，以及旧版手工固定时写入 `policy.changed` 的 `presence.helperCdhash` 字段。任一侧的身份记录缺失，或要从旧 CDHash 迁移时，须停止 Host，显式运行 `presence repin` 并确认。审计失败不迁移，换团队拒绝自动迁移，开发构建不能降低已有身份模式。

**源码复用。** 仅 macOS 源码版可借用正式版的组件。`presencePin` 综合策略与审计。两侧都没有发布身份才进入原 CDHash 路径。单侧记录或不一致时拒绝。两侧都有时，等审计检查点完整校验完成，要求策略的 `identityHash`、最近的 `presence.helper.identity-pinned` 摘要和源码内置 `RELEASE_TEAM` 的固定要求摘要三者相同。依次查找 `/Applications/Latch.app` 和系统账户主目录的 `Applications/Latch.app`，两份可执行文件必须在同一个未经过链接的 `Contents/Resources/app/dist/native` 内。应用路径、团队和要求均不取自环境变量、策略或客户端。复用不修改信任，也不改变 `devMode`。发布构建仍只用自己的组件。

状态仅缓存可用性和是否复用，不可用时发起操作立即重查。普通状态查询在可用 60 秒或不可用 5 秒后触发后台复核，可用性改变时通知打开的页面刷新。每次确认使用本次复验选定的启动器。旧组件不识别表单或请求时本次失败，票据的 `helper-incompatible` 引导更新应用或用独立开发环境。在线 `presence status` 读当前 Host，在线 `presence test` 使用 CLI 和只读的策略、审计快照，只测试设备登记示例。

每次确认前核对 helper 与同团队的 `codes.latch.presence-launch` 签名和权限。原生启动器以 `POSIX_SPAWN_START_SUSPENDED` 创建确认进程，随后用 Security.framework 对实际子进程进行动态 requirement 校验，成功后才恢复执行；未核验的进程不能读取预览或写出批准。子进程未被回收期间 PID 不会复用。预览、摘要、nonce 与返回协议不变。

信任起点仍是安装的应用与 Host 代码。Host 对启动器本身先做磁盘校验、再按路径执行，二者之间的竞态尚未消除；这不是对启动器实际进程的动态校验。启动器的动态校验覆盖其 helper 在文件检查后、创建进程前被替换，以及恢复执行前的身份不确定，不能用于宣称所有执行替换竞态都已消除。可以改写应用或 Host 的同用户恶意进程不在此边界之内，这仍不是操作系统隔离。

不带 `--release` 的产物用 ad-hoc 签名，未经 Apple 公证，只供本机验收。Swift 组件与 `Info.plist` 的最低系统版本统一为 `apps/host/scripts/native-target.ts` 的 `MACOS_MINIMUM`（15.0）；打包前逐个核对 `dist/native` 的组件，高于它即失败。`--artifacts <新目录>` 另用 `ditto` 与 `hdiutil` 写出 `Latch-<架构>.dmg`（应用、指向 `/Applications` 的链接；未公证时带一份说明）、`Latch-<架构>.zip` 与 `SHA256SUMS`，并只读挂载磁盘映像复验其中应用的签名。打包器在框架签名前关闭 RunAsNode、NodeOptions 和 NodeCliInspect，递归验证签名并读回开关。Electron 外壳与辅助进程带 JIT 与库校验例外，以加载没有 Team ID 的本机框架；外壳另带麦克风权限（见「听写」）。`--release` 用 `LATCH_SIGN_IDENTITY` 指名的 Developer ID 由内向外签名包内每个 Mach-O、框架版本与辅助应用（加固运行时、安全时间戳；独立组件保留自己的标识与权限，辅助进程只带 JIT，应用带 JIT 与麦克风，都不再有库校验例外），再用 `LATCH_NOTARY_PROFILE` 指名的 `notarytool` 配置公证并装订（`apps/host/scripts/desktop-release.ts`）。带 `--artifacts` 时磁盘映像也签名、公证并装订，再由 `spctl` 复验。`--release` 还把更新源写进包内的 `update-source.cjs`（见「桌面端更新与通知」）。缺任一变量或仓库里没有更新公钥时在复制前失败；`--presence-team` 必须与证书的 Team ID 相同。更新私钥只在所有者的 0600 文件里，`pnpm release:feed` 用它签出 `latch-update.json`（`key` 生成、`sign` 签新版本、`renew` 延期）。这条路径尚未由所有者实际运行；asar 完整性验证仍未实现。Info.plist 写入 `NSLocalNetworkUsageDescription` 与 `NSBonjourServices`（`_latch._tcp`）：本地网络权限归启动 Host 的应用；Electron 自带的摄像头、蓝牙与音频捕获说明一并删除，Latch 不用这些权限。`--release` 的包还把自己是正式版编进 Host（`distribution.ts` 的 `RELEASE`）与桌面端（`update-source.cjs` 的 `signed`，主进程经 `--latch-signed-release` 告诉 preload）：只有它的 `devMode` 为 `false`，源码运行与本机 ad-hoc 包仍是开发版，运行时的参数、环境变量与页面都改不了这一项。

**iOS App 包。** `native/ios/Latch.xcodeproj` 的 `Latch` 目标（包标识 `codes.latch.ios`；仅模拟器的 `LatchScreens` 为 `codes.latch.ios.screens`）与共享方案 `Latch`（归档用 Release）。主 App 内嵌 WidgetKit 扩展 `codes.latch.ios.questions`（待回答问题的实时活动与额度小组件）；真机导出时主 App 和扩展分别使用本团队的描述文件。版本号来自构建设置 `MARKETING_VERSION` 与 `CURRENT_PROJECT_VERSION`，再次上传只需在命令行提高后者。`App/PrivacyInfo.xcprivacy` 声明不跟踪、不收集数据，并给出用到的 required-reason API 的理由：UserDefaults 为 `CA92.1`，App 容器内 `stat` 系列为 `C617.1`；随包链接的 NIOPosix 自带清单。新增这类 API 时同步更新。权限文件只有 App Group `group.codes.latch.ios`（构建设置 `LATCH_APP_GROUP`，`LatchScreens` 另用 `.screens`），额度小组件只从中读 App 写的额度副本，真机签名须在开发者账户登记它；推送与 App Attest 尚未接入，不申请这两项能力。出口合规键 `ITSAppUsesNonExemptEncryption` 由所有者声明，仓库不写。团队、签名与上传不在仓库中。

MermaidKit 由 Xcode 的 Package.resolved 精确锁定，只链接到 App 和模拟器截图目标。图表在设备内存中生成，复制和存储都由读者发起。

**Android App 包。** `native/android/` 为独立 Gradle 工程（纯 Kotlin 与 Jetpack Compose），由共享核心 `:core`、无界面互操作夹具 `:testkit` 与应用 `:app` 组成。`:app` 按 `edition` 维度划分为产品变体 `product`（包标识 `codes.latch.android`，开启 `FLAG_SECURE`，设备身份密钥由 `AndroidKeyStore` 硬件安全模块生成且私钥不可导出，生物识别经 `BiometricPrompt`，本地 Vault 以 Keystore AES-256-GCM 主密钥加密）与仅供模拟器验收和渲染探针的 `screens`（包标识 `codes.latch.android.screens`）。图表由 Compose Canvas 在设备内存中离线绘制，随包 `assets/licenses/` 附带开源与品牌许可声明；发布签名密钥库不在仓库中。

## 会话级别与审批风险

| Harness | 级别 | 谁把关 | 设备权限 |
| --- | --- | --- | --- |
| `standard` | L1：逐项分级 | Latch：Host 对每个工具调用分级，会话的权限档位决定谁回答 | `run` 发起与输入，`approve:standard` 批准 R1，`approve:elevated` 批准 R2，`view` 拒绝与取消；选更宽的档位还要它代答的批准权限 |
| ACP Agent、插件 Harness | L3：完全访问 | 无：Agent 自己的询问只是提示 | `run` 发起、输入、放宽模式与允许询问，`view` 拒绝与取消 |

所有设备与这台 Mac 相同，只看设备权限。Standard 工具调用的风险等级（R0、R1、R2）见 [PLUGIN-DEVELOPMENT.md](./PLUGIN-DEVELOPMENT.md#风险分级与审批)。

## 路径与项目目录

| 路径 | 解析顺序 |
| --- | --- |
| 数据目录 | `--data-dir` → `LATCH_DATA_DIR` → 源码入口当前目录下已存在的 `.runtime`（打印迁移提示；应用包忽略）→ macOS `~/.latch/host`（原位置的数据见下），Linux `${XDG_DATA_HOME:-~/.local/share}/latch/host`，Windows `%APPDATA%\Latch\Host` |
| 启动目录 | `--workspace` → `LATCH_WORKSPACE` → 数据目录内已存在的 `workspace`（打印提示）→ `~/Workspaces/Latch/workspace` |
| 工作树目录 | `LATCH_WORKTREES_DIR` → 启动目录旁边的 `worktrees`（规则见「Git 与工作树」） |
| Agent 安装目录 | `LATCH_AGENTS_DIR` → macOS `~/Library/Application Support/Latch/Agents`，Linux `${XDG_DATA_HOME:-~/.local/share}/latch/agents`，Windows `%APPDATA%\Latch\Agents`（只用于重叠检查） |
| 运行目录 | macOS 的 `DARWIN_USER_TEMP_DIR`（否则 `TMPDIR`）、Linux 的 `XDG_RUNTIME_DIR`，都没有时 `/tmp/latch-<uid>`；其下的 `latch-<hostId 前 8 位>/` 放 `host.sock` 与会话临时目录 |

- 有命令行参数时不读对应的环境变量。相对的 `XDG_DATA_HOME` 被忽略。
- **macOS 数据目录的一次性移动**（`apps/host/src/data-home.ts`）。默认位置原为 `~/Library/Application Support/Latch/Host`。
  - 只有启动 Host 的入口移动，并且在新建任何目录之前：`start.ts`；桌面启动器在没有 Host 运行时，以及为新构建停掉旧 Host 之后。其余命令在移动之前照旧使用原位置（`dataDirSource: 'legacy-default'`）。
  - `--data-dir` 与 `LATCH_DATA_DIR` 指向别处的目录从不移动。用它们指明原位置时，数据还在就原地运行、不移动；数据已经移走就转到新位置（解析器与启动入口相同）。
  - 一次同盘改名，不复制：先确认原目录属于当前用户、没有 Host 在其中应答、`host.json` 记录的进程不在运行，持有原目录的数据目录锁，再改名；`~/.latch` 以 0700 创建，是链接、属主不同或对他人开放都拒绝。新位置只是一个空目录时由这次改名替换。
  - 不移动并说明：原位置是指向目录的链接（继续在原处使用）；数据目录内有旧的默认文件夹 `workspace`。
  - 拒绝启动、什么都不动：两处都有数据（409 `data-dir-both`，不替人选）；原目录还有 Host 在运行或无法确认（409 `data-dir-move-busy`、`data-dir-locked`）；两处不在同一个磁盘（409 `data-dir-move-volume`）；目录不安全（409 `data-dir-move-refused`）。
  - 移动后原位置留一个普通文件。仍以原位置为默认的旧版本无法在那里建目录，启动失败，不会新建一份空数据和新的 Host 身份；留不下这个文件时启动信息里明说。
  - 桌面应用包按同一个默认位置找 `host.json`（`apps/desktop/src/packaged.cjs` 的 `packagedHostDataDir`，与 `defaultDataDir` 各有测试钉住同一路径），数据留在原位置时也接受原位置的 `host.json`。Agent 安装目录与桌面端自己的数据不移动。
  - 移动本身不写审计：审计日志在被移动的目录里。
- 数据目录必须是当前用户拥有的目录（不是符号链接），否则拒绝启动（500 `data-dir-insecure`）；权限收紧到 0700。启动目录不存在时以 0700 创建。
- 运行目录及其父目录必须是当前用户拥有的真实目录，运行目录与其中的 `tmp/` 不带组与其他人的权限位（500 `runtime-dir-insecure`）；`host.sock` 路径超过 103 字节时 500 `runtime-dir-too-long`；Windows 上 500 `runtime-dir-unsupported`。`host.sock` 只靠这个目录的属主与权限保护。
- Host 自动选启动目录时会跳过与 Latch 程序目录重叠的位置。它依次检查数据目录里已有的 `workspace`、`~/Workspaces/Latch/workspace` 和备用的 `~/Workspaces/Latch Files/workspace`，按已有父目录的真实路径判断。备用目录也重叠时，启动报错并提示用 `--workspace` 指定目录。旧默认路径只有已登记的普通会话文件夹仍在原处，或 Git 工作树仍通过会话归属核验时，才保留相应目录。旧目录仅供已有会话和工作树使用，新建走新默认路径。已有文件留在原处。显式指定的启动目录仍按下文「启动目录」的规则使用。
- 路径比较用真实路径，去掉 macOS 的别名前缀（`/System/Volumes/Data`、`/.nofollow`、`/.resolve/<n>`，只在两种写法是同一个目录时去掉），在 macOS 与 Windows 上按 NFC 与小写比较；重叠同时按写法和文件系统身份（`dev:ino`）判断。

### 项目与文件夹

项目是一个名称加 1–8 个有序的文件夹（`settings.json` 的 `workspaces`，最多 100 个），可带一个中性图标。

项目摘要列出当前的文件夹。能读项目文件的设备打开摘要时，Host 只为这个项目核对各目录与 Git 的 HEAD；分离时给出短提交号，目录或元数据无法核实时省略分支。读取后复查项目成员和设备权限。会话继续使用创建时确定的目录。

- 第一个文件夹是主文件夹：新会话在其中启动，也是 ACP 的 `cwd`。
- 每个文件夹有项目内唯一、只由 Host 分配一次的标识（`^[a-z0-9][a-z0-9-]{0,31}$`，由文件夹名折叠为 ASCII，重名加 `-2`、`-3`），调整顺序与重新选择都不改变它；界面只显示文件夹名。
- 保存的路径是去掉别名前缀后的真实路径。未指定名称时从主文件夹名取前 80 个 UTF-16 码元，不拆开字符。
- 每条记录同时写 `folders` 与 `path`（主文件夹的镜像），`version` 为 1。没有 `folders` 的记录在加载时得到一个文件夹；`folders[0].path` 与 `path` 不一致的项目停用（原因 `invalid`），标记随设置持久化，重新选择主文件夹才清除；未知的图标被丢弃。
- 启动目录不保存在设置中，以 `{ id: 'default', name: '默认文件夹' }` 列出，只有一个文件夹，不能加入更多、改名或移除（409 `workspace-default`）；它可以是其他项目的非主文件夹。

**谁能添加。** 加入文件夹就是授予权限，只能在 Host 所在的电脑上进行：

- 桌面端：主进程经 `POST /folder-grants` 取一次性 nonce，再用渲染进程拿不到的设备密钥签名请求体后提交；这些路由要 `host.sock` 上的 `admin`，桌面代理拒绝页面自己请求它们。
- 克隆：同一条路，地址与原生面板选出的位置一起签名，Host 在那里新建文件夹、克隆完成后加为项目（`via: 'clone'`，见「Git 与工作树」）。
- 命令行：`pnpm latch project` 只在 Host 停止时修改，持有数据目录锁。它读取上次成功启动写入的 0600 `project-context.json`（启动目录、Agent 安装目录、程序目录与 TLS 私钥路径），不从当前目录猜测；尚未记录上下文时需显式给 `--workspace`，已有记录时显式目录必须与它相同。

文件夹是授予的范围，不是隔离：只有 Latch 内置的文件工具按所选文件夹检查路径，这也不是操作系统沙箱；ACP Agent 与插件 Harness 仍能访问 Host 用户能访问的任何路径（各 Agent 的做法见 [HARNESSES.md](./HARNESSES.md#项目的多个文件夹)）。

### 文件夹规则

每个文件夹按固定次序检查（`paths.ts` 的 `checkFolderCandidate` 与 `ruleFailure`），不能加入时 Host 说明原因。第 8、9 项在实际执行时排在第 2 项之前；这里的序号不是风险等级。

| 次序 | 检查 | 结果 |
| --- | --- | --- |
| 1 | 不是绝对路径、含 NUL、超过 4096 字节、不存在或不是目录 | 400 `workspace-invalid`；因权限读不到时 409 `workspace-permission` |
| 2 | 与数据目录、Agent 安装目录、运行目录或现在及过去绑定的 Harness 账号目录重叠 | 409 `workspace-overlap` |
| 3 | 就是主目录 | 409 `workspace-overlap` |
| 4 | 与主目录下的敏感目录（`DENY_READ_HOME_PATHS`，如 `~/.ssh`）或登录时自启动的目录（`Library/LaunchAgents`、`.config/autostart`、`.config/systemd`）重叠；包含 TLS 私钥；在 macOS 上触及别名根（`/System/Volumes/Data`、`/.nofollow`、`/.resolve`、`/.vol`） | 409 `workspace-overlap` |
| 5 | 包含主目录，或与主目录下的隐藏条目、`.config`、`.local`、`bin`、（macOS）`Library` 重叠 | 409 `workspace-overlap` |
| 6 | 与 Latch 程序目录重叠 | 允许；项目列表带 `codeRoot: true` 提示 |
| 7 | 路径中有受保护的名称（`PROTECTED_COMPONENTS`，如 `.git`；`.github/workflows`） | 409 `workspace-overlap` |
| 8 | 只对新加入的文件夹：路径或其真实路径含不可显示的字符（控制字符、行与段分隔符、双向控制符、零宽字符） | 400 `workspace-folder-unprintable` |
| 9 | 只对新加入的文件夹：真实路径含逗号、`*` 或 `?`（有的 Agent 按它们拆分或展开文件夹列表） | 400 `workspace-folder-chars` |
| 10 | 只在加入与开始会话时：Host 打不开这个文件夹（如 macOS 的隐私设置） | 409 `workspace-permission` |

- 「重叠」指相同、包含或位于其内。显式加入的程序目录仍必须通过其他规则；包含 Host 数据、运行目录或凭据的源码目录不会因这一例外放行。
- 已保存的文件夹必须仍在自己的真实路径上：现在要经链接才能到达的文件夹按找不到处理。
- 项目内（`checkProjectFolders`）：没有文件夹 409 `workspace-last-folder`，超过 8 个 409 `workspace-folder-limit`，两个文件夹相同或相互包含 409 `workspace-folder-overlap`，主文件夹已是启动目录或另一个项目的主文件夹 409 `workspace-exists`。
- 受保护名称的比较先做 NFKC、去掉文件系统会忽略的码点、转小写并去掉结尾的点与空格，所以 `.GIT`、带零宽字符的 `.git` 都算。

### 可用性

Host 按需检查每个项目的文件夹（文件夹规则与项目内的重叠），结果在列出时保留 5 秒；新建会话时总是重新检查，并确认 Host 能打开这些文件夹。只要有一个文件夹不可用，整个项目就不可用：部分可用的项目会悄悄改变一个 L3 会话所见的范围。不可用的项目保留在设置中：

- 由可用变为不可用时审计一次 `workspace.disabled`（原因 `overlap`、`protected`、`invalid`、`missing` 或 `permission`，以及文件夹序号；旧审计的 `code-root` 仍可读取）；写入失败只记日志，项目照样不可用。
- 列表仍列出它，项目与出问题的文件夹各带 `unavailable`。`codeRoot: true` 独立表示任一文件夹与程序目录重叠，只用于提示，不使项目不可用；主文件夹与附加文件夹都检查，旧项目按同一规则重新判断。
- 把它设为默认值返回 400 `workspace-unavailable`，在其中新建会话返回 409 `workspace-disabled`。
- 文件夹回到原来的真实路径并通过检查后自动恢复。Latch 不跟踪移动的文件夹。

快照的 `catalog.projectFolders`（`{ max: 8 }`）给出每个项目的文件夹上限。

### 会话与项目

- **开始。** `POST /tasks` 只带 `workspaceId`（带 `worktree: true` 时在新建的工作树里开始）。Host 检查项目可用、所选 Harness 能接受这些文件夹的数量（`HarnessInfo.projectFolders.max`，超出 409 `harness-folder-limit`），会话在主文件夹中启动，项目标识记在 `sessions-meta.json`。
- **启动指纹。** L3 会话在写启动审计之前算出启动指纹，含交给 Harness 的其他文件夹；有这样的文件夹时审计另记文件夹总数 `folderCount`。ACP Driver 启动 Agent 时，交给它的文件夹已与那时不同则 409 `workspace-changed`。
- **谁收到全部文件夹。** 只有声明 `projectFolders: 'all'` 的 Driver 收到项目标识与全部文件夹，并拿到 `projects()` 自己再核对一次；其他 Driver 只收到主文件夹作为 `cwd`，摘要的 `folderAccess` 由 Host 设为 `primary`。声明 `historyImport` 的 Driver 也拿到 `projects()`，只用来核对接入的会话目录。
- **客户端看到的事实。** `HarnessInfo.projectFolders` 说明每个 Harness 怎样对待其他文件夹（`all`、`primary`、`primary-asks`、`primary-unbounded`，可带 `max`）；取值在各预设的权限配置里，见 [HARNESSES.md](./HARNESSES.md#项目的多个文件夹)。
- **改项目。** 运行或等待批准的会话正在使用的文件夹不能移除，这样的项目也不能移除（409 `workspace-in-use`）；默认文件夹不能移除（409 `workspace-default`）。
- **固定。** 会话的文件夹在创建时固定。之后加入项目的文件夹只用于新会话，改变主文件夹不移动已有会话。会话记下的文件夹被移出项目、被替换或找不到时，继续该会话返回 409 `workspace-changed`；项目因其他原因不可用时返回 409 `workspace-disabled`。
- **没有项目标识的会话。** 调整主文件夹之前，Host 为目录能唯一对应旧主文件夹的会话补记项目标识，不按跨项目共享的非主文件夹猜测。其余的按目录处理：目录是某个不可用项目的文件夹时 409 `workspace-disabled`。

### 会话自己的文件夹

启动目录由 Host 选定时（没有 `--workspace` 与 `LATCH_WORKSPACE`，`pnpm start` 传入 `sessionFolders`），每个不在已保存项目中的新 Agent 会话在启动目录中得到一个新文件夹 `<yyyymmdd>-<4 位十六进制>`（Host 的本地日期）作为工作目录。快照的 `catalog.sessionFolders` 表示这台 Host 这样做。

只对话（`mode: 'chat'`）的会话没有文件夹。不选项目时，能只对话的 Harness（Latch 内置）只对话，其余的进入新文件夹；选了项目或所有者指定了启动目录时都是 Agent 模式，分叉沿用来源的模式。所有者指定的启动目录照旧使用，不建子文件夹。

- **新建。** 以 0700 创建，从不沿用已存在的同名条目（连续 16 次重名 409 `session-folder-unavailable`）；启动目录的真实路径已不是 Host 启动时的那个时拒绝。
- **属于这次请求。** 同一台设备以同一 `requestId` 重试得到同一个文件夹。调用 Driver 之前先把请求键的哈希、文件夹名与启动目录哈希写入 0600 `session-folders.json`，跨重启仍沿用原目录；原目录丢失或启动目录改变时拒绝，不换一个目录继续。
- **清理。** Driver 明确以 4xx（408 除外）拒绝且未建成会话时删除记录与仍为空的目录；结果未知时保留。已分配而没有调用 Driver 的请求 10 分钟后清理。Latch 从不删除建成过会话的文件夹，删除会话也保留它。
- **记录。** 会话的 `workspaceId` 为 `default`，文件夹名记在 `sessions-meta.json` 的 `sessionFolder`，摘要带 `sessionFolder: true`；Driver 自己报告的值被丢弃。这些文件夹列入给 Driver 的目录列表，它们都直接位于启动目录中。
- **继续。** 继续会话、修改选项与允许调用都要求文件夹仍是启动目录中的真实目录（不是链接，名称符合格式），否则 409 `workspace-changed`。
- **存为项目。** 桌面端可以把它存为新项目的主文件夹：通过与添加文件夹相同的规则，保存检查时的真实路径（必须仍直接位于启动目录中），先审计 `workspace.added`（`via: 'session'`），写入失败返回 503。会话本身仍属于启动目录。没有自己文件夹的会话 409 `session-folder-none`，已存为项目的 409 `workspace-folders-refused`。

### 启动目录

我的 Agent 在启动目录下使用固定的 `helpers/<Agent ID>`，指定 `--workspace` 时也建立。macOS 上的通用使用数据目录旁的 `agent-homes/general`（默认 `~/.latch/agent-homes/general`），更换启动目录后继续使用同一个家。不同 Host 数据目录不会共用家，同名目录已被占用时使用带标签的目录。家不加入公共项目目录，也不能存成公共项目。在 macOS 上，由于 APFS 卷的 `st_dev` 在重启后可能变化，`session-folders.json`、`general-home.json` 与托管账号目录另记录卷的持久 `VolumeUUID`（`vol`）；核验时按卷 UUID、三层 inode 与同卷关系比对（旧记录在同卷三层 inode 全部匹配后补记 `vol`），跨卷或子挂载仍拒绝。

升级时，Host 在持有数据目录锁、加载会话前检查通用旧家的设备号、inode、所有者和私有权限，先写审计和迁移记录，再经 `latch-home` 按目录描述符在同一文件系统内独占改名。目标已有文件、找到多个无法区分的旧家或无法核验旧目录时保留原处。已移动的目录凭原 inode 认领，Standard 会话中指向这个旧家的工作目录和结构化文件夹路径一起更新，会话 ID 和历史保留。旧家已不存在时，在新位置建立空目录并保留原会话。如果整个旧默认工作区已不存在，Host 从用户主目录或数据目录逐级检查旧路径，核对登记的路径哈希与会话路径后，再建立空家。路径经过链接、无法读取或已有替换目录时，停止迁移。中断后从迁移记录继续。通用会话的文件操作仅使用 Host 核验过的家，其他 `~/.latch` 路径继续受保护。

`classifyDefaultWorkspace` 对启动目录给出三项判断：

- **位于数据目录内**（`<数据目录>/workspace` 布局）：只能用于内置 Harness，ACP 返回 409 `workspace-inside-data`。
- **在数据目录之外与程序目录重叠**（只可能来自 `--workspace` 或 `LATCH_WORKSPACE`）：所有 Standard 写入仍按 R2 处理，ACP 可以按所选权限开始和继续会话；列表中它带 `codeRoot: true`。若这个程序目录还包含 Host 数据目录，ACP 仍返回 409 `workspace-inside-data`，不提供 commands 目录；这不会放开旧 `.runtime` 布局中的数据范围。
- **`sensitive`**：等于主目录；与 `DENY_READ_HOME_PATHS`、运行目录或 Agent 安装目录重叠；包含 TLS 私钥；或触及主目录下的隐藏与配置目录（位于数据目录内的启动目录不查这一项，因为 Linux 的默认数据目录在 `~/.local/share`）。此时 Host 拒绝启动（409 `workspace-overlap`）。

### 开发 Latch 自身

本机原生选择器或命令行显式添加源码目录即授予该项目范围，不新增确认关卡。项目选择器、输入框和项目设置标出程序目录，并说明构建或重启可能影响当前使用；不阻止发送，不把 ACP 的写入描述成每次都需询问。内置文件工具的程序代码写入仍逐次按 R2 询问，文件面板手动编辑仍需 `approve:elevated`，其他授权、审计和文件版本检查不变。

这不隔离源码与正在运行的程序：构建会更新 Host 正在提供的 `dist/web`，更换开发确认组件只影响使用它的 CDHash 目录。验证时使用独立工作树和临时节点；应用修改时，由所有者明确安排构建与重启，CDHash 变化后只在对应目录重新固定。Latch 不因添加源码项目自动构建、重启或替换运行版本。

### 工作区工具的禁止路径

- 内置文件工具不读、不列出也不写 Host 的受保护路径：数据目录的私有条目（清单在 `apps/host/src/data-entries.ts` 的 `PRIVATE_ENTRIES`，含原子写入的临时文件）、运行目录、Agent 安装目录、TLS 私钥与 `DENY_READ_HOME_PATHS`。
- 写入受保护名称的路径（`isProtectedWorkspacePath`：`PROTECTED_COMPONENTS`、`.github/workflows`、`.env*` 与 `.pth` 文件）或程序目录中的文件按 R2 分级；文件夹之外的路径同样是 R2。

### 会话文件

回复里提到的文件在客户端是路径标记，从不让页面导航。判断都在 Host（`apps/host/src/files/`）：读取内容需要 `view`，`work` 设备只能打开本会话提到过的文件，枚举与搜索文件夹要数据范围 `files` 或 `all`；编辑的规则见「改动与文件编辑」。解析到目录时返回 `folder`。设备能枚举项目文件时，Host 为项目内目录附上根 ID 和相对路径，项目根的相对路径为空。打开目录仍由文件树接口复核权限。

在访达中显示、快速查看、用默认应用或编辑器打开这些本机动作只在 `host.sock` 上进行，先审计再给出真实路径。

**会话文件夹之外的文件。** 本会话 Host 记录的消息（Agent 的回复、工具的输入输出与位置、人自己的消息）用绝对路径、`~/` 或 `file:` 写出、落在每个文件夹之外的文件，记为引用集合里的外部键（`@\n<路径>`，`files/outside.ts`）。相对路径爬出文件夹的与 URL 的尾巴（`//主机/…`）不算。Markdown 链接只取目标路径，去掉包住路径的尖括号和后面的引号标题。旧记录的每条消息按新规则再读一次。

Host 分别保存最多 2,000 个外部路径和 10,000 个文件夹内的路径。外部记录已满时，Host 对未收录的请求路径从最新消息往前核对，每次最多扫描 4,194,304 个 UTF-16 码元。只认本次核对命中的路径，不挤掉原记录。读取内容和刷新文件信息时也要复核。

最后一段不能是链接；中间的目录链接只用来求出真实路径，排除规则对写出的路径与真实路径都判一次。只有这样写出过的路径能打开，任何数据范围都要求它在引用里（不只 `work`）；不列目录、不搜索、不给同目录的其他文件，只在会话上下文，不能编辑或引用到对话。每个文件是自己的单文件根：根 ID 是 `outside-` 加路径哈希，句柄绑定写出的路径、真实路径与设备号和 inode，换了文件就要重新解析；读取经同一 resolve → 句柄 → 内容路径，审计、限速、读取额度、私有会话的规则与文件夹内的引用相同。一律拒绝：Latch 的数据目录（整个）、运行目录、Agent 安装目录、TLS 密钥、程序目录、凭据目录（`CREDENTIAL_HOME_PATHS`：`.ssh`、`.aws`、钥匙串、`~/.latch` 等），按完整真实路径与写出的路径判为秘密的文件（本机的「仍然显示」也不放行），最后一段是符号链接、文件夹或其他非普通文件。Agent CLI 自己的目录（`CLI_FILE_HOMES`：`~/.codex`、`~/.claude`、`~/.grok`、`~/.dsh`、`~/.cursor`、OpenCode 与 goose 的目录等）里写出的文件都能打开（计划、日志、图片），只有登录文件（`auth.json`、`.credentials.json`、`oauth_creds.json` 等）与数据库文件（可能存着令牌）不给；`~/.claude.json` 可能存 API Key，整个排除。一台能发消息的设备在自己的消息里写出路径也算写出：它本来就能让 Agent 读任何文件，这不扩大它实际拿得到的东西。

**输入框的文件搜索。** 网页与桌面端在项目或会话的 `POST …/files/search` 请求中带 `page: true`。冷启动时，Host 先在靠近根目录的文件里找候选，沿用忽略规则，并逐个核验文件后返回。浅层没有合适结果时，会继续按整个项目的文件名和路径匹配。有可用索引时直接从索引排名。浅层结果返回后，整个项目的扫描在后台继续，不随被下一次按键取代的请求取消。macOS 上每个根只开一个递归监视器，只算扫描读过的目录里的变化；其他系统每个读过的目录一个，每个根最多 32 个、整个 Host 最多 256 个。扫描没能监视全部文件夹时，它的文件名 1 秒后不再算新：其他搜索重新扫描，输入框的搜索在 10 分钟内先用这份文件名回答，同时后台重扫，所以刚新建的文件可能要到下一次按键才出现；每个返回的文件仍逐个核验。遍历时受保护路径只读取一次，每个目录只核对一次。页面在 Host 回答前先留着已列出且仍匹配的文件，裸 `@` 先显示上一次按整个项目排出的列表（只读了浅层的回答带 `shallow`，不留作此用）；这些行可以直接选中，权限被撤回时清除。客户端将 `nextCursor` 作为 `cursor` 请求下一页，每页重新核对权限和文件。续页位置只在 Host 内存保留 60 秒，绑定设备、项目或会话、文件夹身份和查询。已取完可翻的页但仍有 `truncated` 时，页面提示缩小搜索范围。

**搜索内容。** 文件面板的「搜索内容」（面板有焦点时 ⇧⌘F）经 `POST …/files/grep { q, caseSensitive, wholeWord }`（`apps/host/src/files/grep.ts`），守卫与文件名搜索相同：`view`、数据范围 `files` 或 `all`、私有会话的规则、文件夹身份与配置版本在每个文件后复查。

- 不建索引，不在后台扫描：每次请求用文件名搜索的有界遍历（遵守 `.gitignore` 与生成目录规则，不跟随符号链接，不出文件夹，不进受保护路径），每个候选再按读取时的规则解析并经同一描述符检查打开；在两步之间被换成链接的文件不搜索。硬链接与预览相同，按文件夹里的普通文件处理。可能含密钥的文件（文件名、文件头或正文任意处）不搜索。
- 只做字面匹配：查询逐字符转义后与固定的单字符前后断言组成表达式，线性时间；它从不成为正则、选项或程序参数，Host 不运行任何程序。查询限一行、256 字符。作用于文件内容的每一步都与文件大小成线性（行尾空白用 `trimEnd`，不用 `\s+$` 一类在 V8 里可能平方增长的表达式）；每行只搜前 8192 个字符。
- 上限：3 秒、5 万个目录项、5000 个文件、共 64 MiB、单文件 1 MiB（更大的与非 UTF-8 文本跳过并计数）、500 行结果、每文件 100 行、每行 240 字符（取首个匹配附近的窗口）。超限时回答带 `stopped`，页面显示「更多结果未显示」。每个文件前、以及逐行匹配时每 8 毫秒让出事件循环并检查期限与取消。
- 读取的字节计入设备的每分钟读取额度（远程设备，与预览共用），跳过的文件为分类读的开头也计入，用完即停在已读部分；解析的候选最多 1 万个。
- 文件列表优先用文件名搜索为同一上下文缓存的扫描，不在每次请求时重走文件夹；缓存失效时的重扫走同一条有界遍历。
- `.gitignore` 规则来自仓库，所以不论内容如何，搜索与文件名搜索（含其重扫）都不会长时间占住事件循环（`apps/host/src/files/gitignore.ts`）：保证靠时间，不靠逐步计价。所有遍历与搜索共用一个进程级时钟（`apps/host/src/files/loop-turn.ts`）：工作期间一个 1 毫秒的心跳记下事件循环最近一次运行定时器的时刻，所以等待文件系统的时间不算占用，同时进行的多次遍历共用同一个 8 毫秒窗口而不相加。占用满 8 毫秒就经定时器让出，等心跳确实跑过再继续；核对一个条目时每 256 步读一次时钟，满 8 毫秒或到期限即停。只因时间被截断的条目让出后重试一次，仍未核对完才记为「未核对」，普通仓库不会出现未核对项。排序按 2048 个一段排好并合并出前列，段间让出；文件名索引关闭监视器时每轮最多关 4 个。在这台 Mac 上，各种构造的仓库测得的最长同步执行都在 25 毫秒以内。解析一遍完成：没有 `]` 的 `[` 当普通字符，`[...]` 编译成查找表（每个最多 64 项，每个文件合计 8192 项），每次遍历最多解析 4 MiB 字符；步数另有上限（每条目 20 万、每次遍历 2000 万）。每层最多 1000 行、每行 1024 字符，各层合计 2000 条，超过 32 段或 4 个 `**` 的行不收；有行没收或文件只读了一部分的层不算完整。核对被截断、所在层不完整，或匹配到的 `!` 行所在层及更深层有不完整的，条目都按「已忽略」处理（不搜索），从不当作未忽略；内容搜索与 ⌘P 都显示「N 项未核对」，悬停说明其中几个文件夹（连同其中内容）和几个文件。已知限制：超过 64 KiB 或 1000 行的普通 `.gitignore`，没被已读行匹配的条目都会记为未核对。文件树的目录读取在 `latch-files` 组件里进行，不用这套规则。
- 并发名额与文件树、文件名搜索分开：每台设备同时一个，远程设备合计两个，这台 Mac 的窗口另有两个，所以远程搜索不会让本机的文件树或搜索答 429。请求正文在取名额之前读完并校验。整个进程里已超时但还没结束的文件操作达到 2 个时，不再开始新的内容搜索或文件名扫描（答 429）；一次扫描最多 5 秒，超过就不再作为共享的进行中扫描，等待者得到回答。一次搜索最多占名额 10 秒：读取或列目录一直不返回（挂起的挂载点）时中止，释放名额、读取额度与连接上的监听并答 503 `file-grep-timeout`；文件按 64 KiB 分块读，挂起的读取只占一块。关闭文件名索引最多等 2 秒。
- 请求一结束（HTTP/1 断开、中继与原生连接上的 HTTP/2 流被重置、连接关闭）即中止，Host 在下一个文件前结束并释放名额。回答是一次 JSON（上限内不足 200 KiB），不流式。
- 审计：远程设备收到哪个文件的行，就按读取记一条 `file.view`（`pathHash`、`via: 'grep'` 与行数），与预览读取共用 15 分钟内同一设备、上下文与文件只记一次的规则；另有每个文件夹一条 `file.list`（计数与是否截断）。这台 Mac 的窗口与它的读取一样不记。查询与结果不进日志或审计。
- 渲染为页面的文件（Markdown、HTML）带行号打开时显示源码，定位到该行；再点同一行回到这一行。
- 点按一行经文件预览的授权句柄打开该文件并定位到这一行。

**在编辑器中打开。** 只在这台 Mac 的主窗口出现。

- 主进程按固定的 bundle ID 白名单（`apps/desktop/src/editors.cjs`）在 `/Applications`、`~/Applications` 与 JetBrains Toolbox 的文件夹里找应用包，以 `Info.plist` 的 `CFBundleIdentifier` 为准，不找 PATH 上的程序。选择记在桌面端数据目录的 0600 `editor.json`。
- Host 先审计 `file.editor`（需要 `run`）：只放行会话或项目文件夹里的普通文本文件，不放行可能含密钥的文件，也不放行编辑器当作项目打开的定义文件（`.code-workspace`、`.sublime-project`、`.sublime-workspace`、`.ipr`、`.iws`、`.iml`）。主进程复查真实路径、普通文件与文件头是文本。
- 主进程另拒绝打开时会执行或导入项目的文件：Xcode 不收 `Package.swift`，JetBrains IDE 不收 `pom.xml`、`build.gradle(.kts)` 与 `settings.gradle(.kts)`。
- 启动只用 `/usr/bin/open -a <检查过的应用包> <目标>`（execFile，无 shell）。目标是按该编辑器的固定模板拼出的地址，或文件的绝对路径这一个参数；从不交出文件夹。
- 文件名含 `:` 时，VS Code 一系改为把路径作为参数、不带行号（它把地址里的 `:<数字>` 读成位置）；Zed 对含 `:` 或以 `(n)`、`(n,m)` 结尾的文件名拒绝。含控制字符、换行、行或段分隔符、未规范化的路径一律拒绝。
- 主进程只在主窗口页面一秒内的真实点按或按键之后、且已选的编辑器仍在时才启动它。
- 编辑器打开文件后按它自己的工作区信任行事，这不是 Latch 的隔离。

**诊断导出。** `POST /link/api/diagnostics` 只回答 `host.sock`：命令行（`pnpm latch diagnostics --out <文件>`，写入新建的 0600 文件，已存在时拒绝）或桌面端主进程（保存面板；桌面代理拒绝页面自己请求这条路由）。设备调用另需 `admin`；其他入口 403 `local-only`。

- 内容按固定字段生成（`apps/host/src/diagnostics.ts`）：版本、各 Harness 的状态与计数（`counters`：进程启动、意外退出、握手超时、因不读取被结束、协议之外的输出行数、各结果的轮数，只有整数，见 [HARNESSES.md](HARNESSES.md#运行日志计数与协议跟踪)）、插件列表、策略的形状（条数，不含主机与密钥）、设备与连接计数，以及内存中最近 400 个事件与其中最近 100 个失败。
- 事件不是日志行：Host 只在固定的一组日志处（`DIAGNOSTIC_CATEGORIES`）记下类别、按形状检查过的 ID 与错误代码。Agent 的 stderr、Agent 写的文字、提示词与出站主机从不进入。
- 手机连接怎样结束另记一份（`NativeCloseLog`，写在 `connections.native`）：`closed` 是 Host 启动以来按「路径/角色/原因」的计数，`recent` 是最近 200 条已认证连接的结束。每条只有时间、路径（`direct`、`relay`、`carrier`）、角色（`session`、`bulk`、`pairing`）、原因、存活秒数、静默秒数、握手毫秒数与系统错误代码。原因取自固定列表（`NATIVE_CLOSE_REASONS`）：Host 主动关闭的每一处各有一个，如 `window-expired`（正文窗口到期）、`window-replaced`（同一设备新的 App 打开替换了窗口）、`idle-timeout`（45 秒没有请求或 PING）、`superseded`（同一设备的新连接顶替）、`revoked`、`address-changed`、`relay-removed`；Host 没有主动关闭时是 `peer-closed`，传输层报了系统错误时是 `transport-error`。没有完成握手的连接只计数，不进 `recent`。不含设备 ID、地址与请求路径。
- 人自己定义的 Harness 不写 ID，写序号与预设（如 `harness-2`）。文字再经 `redactKnownSecrets`；设备名、项目名与文件夹、会话标题、数据目录与出站主机替换为「‹已隐去›」，主目录写作 `~`，其他绝对路径写作「‹路径›」。
- 不含对话、文件内容、记忆与 `auth/`、`providers.json` 里的任何东西。先写审计 `diagnostics.exported`（只有计数）再回答。

## Harness 与会话路由

Host 启动时挂载所有已启用的 Harness：`standard` 总是挂载，每个启用的 ACP Agent 与 `--plugin` 提供的 Harness 也会挂载。无界面 Host（`headless: true`，Linux 默认开启或显式传 `--headless`）启动时另探测 `PATH` 上的官方 `AGENT_PRESETS`，将找到且未在 `presetBindings` 中记录过移除墓碑的预设自动绑定并写 `agent.defined`（`stepup: 'preset'`）审计，不自动绑定自定义命令。`--harness <id>` 指定必须成功启动的 Harness，并作为新会话的默认值；否则用保存的默认值（仅在它就绪时），再退回 `standard`。

`HarnessHub` 实现 `Bridge`，对外表现为一个 Bridge：

- **会话 ID 原样透传。** 路由表来自 `createTask` 的返回、Driver 的变化通知和 `listTasks`，只在内存中；未知 ID 会重新列出一次后再返回 404。Driver 必须生成全局唯一的会话与审批 ID：列表中 ID 冲突时先挂载者胜出并记日志，新建会话的 ID 冲突返回 502 `session-id-collision`，审批 ID 同时属于多个 Harness 时拒绝路由。超过 256 字符的会话 ID 写不进 `sessions-meta.json`。
- **只读所需的部分。** 不需要消息的调用方用 `detailHead`，只需要几行的用 `detailRows`（选择见 [PLUGIN-DEVELOPMENT](PLUGIN-DEVELOPMENT.md)）；两者与同一时刻的 `detail` 一致。遍历会话的搜索、附件核对与资料库都不读完整详情。外部插件与没有对应方法的 Driver 仍读完整详情，由 Hub 挑选。
- **审批按来源路由。** `approvals()` 合并所有 Driver；`decide` 找到持有该审批的 Driver。
- **权限级别。** Hub 由 `trustOf`（`apps/host/src/harness-trust.ts`）给会话标注级别：内置且声明 Latch 把关的是 L1，ACP 与插件 Harness 是 L3，未知来源按 L3；Driver 只能往低了说。
- **故障隔离。** 某个 Driver 列表失败不影响快照；非必需 Driver 启动失败只在目录中标为不可用。
- **Host 字段不下传。** `harnessId` 由 Hub 消费；`model`、`cwd` 只有客户端选择时才传给 Driver。自己带模型的 Harness 选了模型服务时，Host 用 `pairRoute` 重算这一对，只把 `modelRoute` 交给声明了 `models.wires` 的 Driver，Driver 经 `modelGateway` 为每个进程换一个网关凭据（[HARNESSES.md](./HARNESSES.md#经-latch-使用模型服务)）。
- **工具网关。** ACP Driver 另得到 `toolGateway`：Host 运行目录里 0700 的 `tools/` 下的 Unix 套接字 `gateway.sock`（0600），转发浏览器工具的 `tools/list` 与 `tools/call`，以及 `latch-mcp` 桥的请求（[MCP.md](./MCP.md)）。
- **浏览器工具的令牌。** Driver 每次打开、恢复、载入或分叉 Agent 的会话时换一个 `lbt1.` 令牌，写进新建的 0600 文件，`mcpServers` 只拿到文件路径，读出后即删；Host 只存哈希，令牌绑定会话与进程的生命期。它不是 API 的入口类别：持有令牌的进程不能当设备用。调用只在会话正在运行的一轮里执行，完全访问的会话里 R2 一律拒绝（见「设备与浏览器」）。
- **远程 MCP。** 远程 MCP 服务器只由 Host 连接（`mcp-remote.ts`、`mcp-oauth.ts`）：请求只经出站策略发往本机确认时绑定的源与路径，不跟随重定向，请求头的值与令牌从不离开 Host。见 [MCP.md](./MCP.md#远程地址)。
- **新版本提示。** Host 只向四个固定源发 GET：`https://registry.npmjs.org` 的 `/-/package/<包>/dist-tags`、`https://formulae.brew.sh` 的 `/api/<formula|cask>/<名称>.json`（名称取自 profile）、pi 官方安装器用的 `https://pi.dev/api/latest-version` 与 Antigravity 独立安装器用的 `https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/<平台>.json`，按安装路径选源，经注入的出站 `fetch`，只带 `accept`，不跟随重定向，5 秒上限（设置的读取最多等 2 秒，晚到的结果给下次读取）；不带设备、Host 或人的标识。只在启动脚本传入 `harnessUpdates` 时开启，测试 Host 不发。见 [HARNESSES](HARNESSES.md#新版本提示)。
- **官方 ACP 注册表。** `GET /link/api/acp-registry`（`admin`）默认返回内置离线快照（`packages/protocol/src/acp-registry.ts`），无出站请求；启动脚本传入 `acpRegistry` 且请求带 `?refresh=1` 时，只向固定 HTTPS 地址 `https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json` 发 GET（经出站策略，不跟随重定向、不带凭据、8 秒超时、512 KiB 上限、内存缓存 6 小时、刷新间隔下限 60 秒）。条目清洗后只保留本机裸命令名与仅供复制的安装命令，绝不自动执行 `npx`、`uvx` 或下载二进制，不保留任何非 HTTPS 链接或敏感/保留环境变量名；测试 Host 不注入时不发任何请求。
- **官方插件目录。** 本机管理端在市场中检查固定仓库的 `refs/heads/main`。Host 通过公开 Git HTTPS 读提交，再读 codeload 上该提交的归档并从中取文件，两个来源都受出站策略约束。检查无需 GitHub 凭据。核对过的归档保存在数据目录，重启后不出站即可列出；`GET /plugin-catalog` 以 `view` 权限只读这份目录，不含安装状态。只有用户审阅的修订可以暂存，应用沿用原有确认。见[插件开发](PLUGIN-DEVELOPMENT.md#创造模式与插件市场)。
- **npm 插件仓库。** `policy.json` 存经本机确认的仓库 URL，现有管理设备的策略读取也能看到该字段。插件包 API 仅限本机管理端与完整数据范围，经相同出站策略下载并校验精确版本，结果只进私有插件草稿。仓库 URL、包内容与下载回执不进 SSE。见 [插件开发](PLUGIN-DEVELOPMENT.md#从-npm-仓库下载)。
- **第三方插件工具权限。** 第三方插件工具默认一律按 R2（每次确认）兜底；`policy.json` 的可选 `pluginToolTrust` 保存人在本机经 `PresenceService` 确认后为单个第三方插件工具设置的放宽项（`session` 按会话 / R1，`auto` 不再询问 / R0），内置与受管插件、Host 工具及远程 MCP 始终忽略该表。放宽经 `policy.change` 确认并先审计 `policy.changed`，收紧与全部恢复无需确认且可从远程 `admin` 设备执行；放宽后的调用仍保留工具预览并标记会话已读外部内容（`outsideRead` 与 `githubRuns.outside`）；卸载插件包时自动清除其已保存条目。见 [插件开发](PLUGIN-DEVELOPMENT.md#风险分级与审批)。
- **会话元数据。** 重命名、置顶、归档、标签、优先级与看板记号保存在 `sessions-meta.json`，对所有 Harness 生效；Driver 自报的 `tags`、`priority`、`board` 被丢弃。删除调用 Driver 的可选 `remove`，不支持时返回 409 `delete-unsupported`；删除成功后一并删除该会话的元数据与回执。接入的会话只有人在这一次删除里选了（`DELETE /tasks/:id?original=1`，Driver 声明 `historyDelete`）才连 Harness 里的原会话一起删，Host 先写审计 `history.original.deleted`（[HARNESSES](HARNESSES.md#持久化与恢复)）。
- **运行。** Driver 在每次运行开始时给会话写入新的 `TaskSummary.runId` 并持久化。`cancel(sessionId, { runId })` 只在它仍是当前运行时取消，并回答是否取消了什么。
- **挂载与卸载。** 启停 Harness 插件或修改 Agent 运行配置时先卸载旧 Driver；仍有运行中或待审批的会话时返回 409 `harness-busy`。仅修改 Agent 名称（`PUT /agents/:id` 不改命令、开关与参数）就地更新设置与运行中目录标签，不卸载也不中断活跃会话。

### 看板的组

每个会话的 `TaskSummary.board`（`BoardPlace`：`group`、`reason`、`settle`、`card`）由 Host 推出，客户端只读。`hub.ts` 的 `present()` 在摘要做完之后调用注入的 `HubOptions.board`，即 `board.ts` 的纯函数 `boardPlace`：凡经 `present()` 的摘要（快照、列表、详情、`PATCH`、`attend`、`task-state`）都带组，组只在这一处判定。它读的是 Host 自己的事实：问题数来自问题存储，审批来自 Host 的审批列表，从不等待。

| # | 条件 | 组 | `reason` |
| --- | --- | --- | --- |
| 1–3 | 运行中且没有在停止，正在等审批（状态 `waiting-approval` 且没有提问，或 Host 列出它的审批）、等回答，或未识别的请求之后再无动静 | `attention` | `approval`、`question`、`unrecognized` |
| 4 | 不在运行，最近一次运行有无人能担保的结果，且这次结算未被核对 | `attention` | `unknown` |
| 5 | 不在运行，失败（`failed`，或 `idle` 而 `runOutcome` 为 `failed`），且这次结算未被打开。已删除 Agent 的普通聊天跳过本条，关联待办、团队、定时、审查或聊天室的工作仍按原规则判断 | `attention` | `failed` |
| 6 | 运行中（含暂时没有输出、正在停止） | `running` | |
| 7 | 绑定的 PR 最近一次被读到已合并或已关闭 | `done` | |
| 8 | Host 读到的本地交付事实为真且归这个会话（见下「交付事实」），或绑定了 PR 而它开着或还没读过 | `deliver` | |
| 9 | 其余 | `done` | |

- 1–3 与网页的 `waitsOnYou`、桌面端的 `attentionOf` 是同一判定（`packages/protocol` 的 `waitKindOf`，共用向量 `packages/testkit/vectors/board-v1.json`）。
- `settle` 是结算的名字：`runId`，否则 `runEnd.at`，否则 `updatedAt`。`POST /tasks/:id/attend { settle, opened?, checked? }` 只记在当前结算上，不同就 409 `attend-stale`；下一次运行有新的 `settle`，又会进入等你处理。`opened` 要 `view`，是阅读记号，不写审计；`checked` 要 `run`，先写 `task.unknown.checked`（只有会话 ID 与数目），写不进就不记。它只决定看板上的位置，不改变各请求「结果未知」的核对与放弃。网页在失败的会话真正显示在主区时发 `opened`，运行结束行的「已核对」发 `checked`（[DESIGN.md](DESIGN.md)）；iOS 尚未发送。
- `card`：不是归档、旧助手会话，我的 Agent 的会话只有定时运行。不是卡的会话也有组。
- **交付事实。** `BoardDelivery` 只在内存中：一次运行结算后、交付的提交、推送或建 PR 之后、任何设备调 `workbench/delivery` 时各读一次，Host 启动约 2 秒后对最近 7 天、空闲、每个目录一个的会话最多读 48 个。只读 Code 会话（不归档、不在运行）的工作目录，经受限运行器只读本地 Git，从不调用 `gh`、不访问网络；常规 PR 状态来自设备发起的读与人按下的交付；人对已绑定 PR 显式开启后台跟进时，Host 另行检查该 PR，新反馈给开启跟进的人看，`start_code_session` 开出的会话还交给派出它的 Agent（见上「代码会话的 PR 消息也回到派出它的 Agent」）。后台同时只读一个，且有两个读取在跑时不开始；设备的读取仍各自最多两批。目录的改动只归一个会话：自己的工作树或会话文件夹、或绑定了 PR 的会话归它自己；几个会话共用一个目录时，归改动记录（`TurnChanges`：已结算、未撤销、`files > 0` 的一轮）里自己改过文件的会话中最近变化的那个。没有会话自己改过文件（例如人手改的），看板上就没有会话认领这个目录的改动。私有会话只与私有会话比，从不让可见的会话进出可交付。结论变了才通知客户端。
- **设备读交付状态。** `workbench/delivery` 合并同一目录进行中的读取。会话有运行进行中时，还可借用 1 秒内读到的同一目录状态，带原来的 `observedAt`；Host 的 Git 写入开始或结束、Host 改了会话文件夹里的文件（撤销、重做、回退、丢弃、清理生成文件、人的编辑）或一轮结算之后不再借用。空闲会话与看板总是重新读取；每条 Git 命令前的钩子核对不变。
- 标签、优先级经 `PATCH /tasks/:id`，只由人设置，不触发任何动作。标签每个 `trim`、NFKC、去掉不可见字符，1–24 个码点，最多 8 个；含控制字符或换行 400 `tag-invalid`，像密钥 400 `tag-secret`，超过 8 个 400 `tag-limit`。改元数据不改 `updatedAt`。


**生命周期事件。** `session-lifecycle.ts` 把会话与 Host 的变化发给 Host 内按会话保存状态的模块；路由模块经 `RouteContext.lifecycle` 拿到的对象只有 `on`，只能订阅。

| 事件 | 何时 |
| --- | --- |
| `runStarted`（`{ sessionId, projectId, runId, folders }`） | Driver 在一次运行的第一条提示发出之前等待 Host 的 `trackFiles`，Host 向 Driver 核对这是当前运行后发出。只对话的运行不发出 |
| `runSettled`（`{ sessionId, runId, outcome }`） | 只跟在 `runStarted` 之后，每次运行一次。运行既不在运行也不在等待审批时才算结束，只是请求了取消不发出。`outcome` 取 Driver 记下的 `runOutcome` |
| `sessionArchived`、`sessionDeleted`（`{ sessionId, projectId }`） | 归档或删除保存之后；监听器不能拒绝它们。没有项目的会话 `projectId` 为 `default` |
| `hostStopping` | Host 不再接收请求之后、关闭 Driver 与监听入口之前。未结束的运行不再有 `runSettled`，订阅者把它当作结束，下次启动时恢复自己的记录 |

- 有监听器时，Hub 在 Driver 报告变化后读取该会话的摘要，每个会话最多 40 毫秒一次；新的输入与删除之前、取消结算之后各读一次。没有监听器时不增加任何读取或等待。
- `runStarted` 的监听器与运行的查询合计最多等 15 秒，`hostStopping` 的监听器最多 3 秒，其余不等待。取消让仍在等待的运行立即继续，提示不会发出；Host 开始停止后才到达 `trackFiles` 的运行直接取消。
- 监听器抛错、拒绝或超时只记脱敏的日志，不影响运行与停止。

客户端从快照的 `catalog` 读取可选项：`harnesses`（状态、级别、支持的模式与 `capabilities`；客户端只读这些事实，不判断 Driver 种类）、`providers`（不含密钥）、`workspaces` 与 `defaults`。快照还带当前设备与 Host 信息。

### 待办

待办是一件事：标题、要求、建议的项目、Harness、模型与工作树、标签、优先级、备注，和 0 到 16 个 Code 会话。没有待办的会话自己成卡，不建记录。只由人新建、修改、开始、标完成与重新打开；Agent 与插件页面不能，Agent 只能提议（见「Agent 的提议」），人接受后才成为待办。

**记录。** 数据目录的 `work/items.json`（目录 0700，文件 0600，原子写，一次一个改动，写成功之后才在内存中生效）。schema 是 strict：读到不认识的字段、同一会话在两条待办里、超过上限都拒绝启动并保留原文件（500 `config-corrupt`）。一台设备最多新建到它能读的 2 000 条（409 `item-limit`，只按它能读的计数，所以数据范围较窄的设备数不出私有待办）；文件本身最多 4 000 条，满了是另一个较粗的拒绝 409 `item-store-full`。每条最多 16 个会话；标题 1–120 个码点且只占一行，要求最多 16 000 个字符（与会话的第一条消息相同），都去掉首尾空白、拒控制字符，像密钥 400 `item-secret`；标签与优先级与会话同一规则；备注（`note`）1–140 个码点只占一行，像密钥 400 `note-secret`，只显示，从不发给会话或 Agent（会话的备注同样存在 `sessions-meta.json`，经 `PATCH /tasks/:id` 的 `note`）。由提议接受而来的待办带 `from`（提议的会话、我的 Agent 之一、提议 ID、`external`），之后不能改。`revision` 随每次改动（含加入、移出会话）增加。`startScope` 记下写过开始要用的值（要求、项目、Harness、模型、工作树）的设备中最窄的数据范围，只会变窄。`titleScope` 同样记下写过标题的设备中最窄的数据范围（提议来的是 `work`），讨论的投递引用里写着标题，它不是 `all` 时投递不带模拟器输入授权；没有它的旧待办按较窄算。两者都不发给设备。同一文件保存新建与开始的回执（按设备与 `requestId`，7 天，每设备 10 000 条），重试同一请求得到同一条待办或同一个会话，换了内容 409 `request-conflict`。写入失败时 503 `item-write-unknown`，状态不变，重试同一请求即可。

支持 `workItemCreateReceipt` 的 Host 在创建响应里返回原 `requestId` 和待办。设备首次保存用 `POST /work/items`。核对未收到回包的保存时，将原封不动的请求体交给 `POST /work/items/retry-create`。两处都要求同一设备有读与运行权限。核对只读本设备的创建回执、检查正文哈希和当前待办可见性。回执过期或已清理时返回 `item-create-unconfirmed`。结果继续待确认，设备可放弃重试。

**会话一侧。** `TaskSummary.itemId` 由 `present()` 从待办文件在内存里的索引填入，不另存在 `sessions-meta.json`，所以没有两处要对齐；Driver 自报的被丢弃。私有待办里不私有的会话不带 `itemId`。删除会话（`sessionDeleted`）把它从待办中移出；归档的会话仍是成员。Host 启动约 2 秒后列出全部会话，只在列表完整（每个 Harness 都已挂载并列出）时移出列表里已经没有的成员。Host 开始关闭后，取消尚未开始的检查，忽略此时才返回的列表，并等待已开始的待办写入完成。删除待办只删记录，会话不动。

**组。** `TaskSummary.board` 之外，每条待办带 Host 推出的 `board`（`board.ts` 的 `workItemPlace`），自上而下第一条命中：

| # | 条件 | 组 | `reason` |
| --- | --- | --- | --- |
| 1 | 标了完成（`closedAt`） | `done` | |
| 2 | 成员或本次投递需要处理 | `attention` | 按会话规则选最靠前的原因。来自投递时带 `postId` |
| 3 | 没有会话 | `todo` | |
| 4 | 任一成员是 `running` | `running` | |
| 5 | 任一成员是 `deliver` | `deliver` | |
| 6 | 每个成员都读到了，且绑定的 PR 都最近一次读到已合并 | `done` | |
| 7 | 其余（都结束了，人还没标完成） | `deliver` | `settled` |

成员读的是它此刻的 `TaskSummary.board` 与 `BoardDelivery` 记下的 PR 状态；归档的成员照算，Harness 没有列出的成员不算，但有成员的待办永远不是 `todo`，也不会因第 6 行到 `done`。

讨论的待处理原因由 Host 从投递记录和对应会话读出。只有投递请求匹配用户输入，且该输入的 `turnId` 与当前运行标识相同，才采用该轮的等待或结算原因。原投递结果未知时，Host 查到对应输入即按已送达处理。待办只计一张卡。

**路由**（`routes/work-items.ts`）。

| 路由 | 做什么 | 权限 |
| --- | --- | --- |
| `POST /work/items` | 新建未开始的待办 `{ requestId, title, prompt?, projectId?, harnessId?, model?, worktree?, tags?, priority? }`，201 | `run` |
| `GET /work/items/:id` | 带要求的整条待办 | `view` |
| `PATCH /work/items/:id` | `{ baseRevision, title?, prompt?, projectId?, harnessId?, model?, worktree?, tags?, priority?, closed? }`；`null` 清除建议；有会话后改要求 409 `item-started`；`closed` 是完成与重新打开 | `run` |
| `DELETE /work/items/:id` | `{ baseRevision }`；正在开始会话时 409 `item-starting` | `run` |
| `POST /work/items/:id/start` | `baseRevision`（人按下开始时看到的修订，不符 409 `item-changed`，什么都不开始）加与 `POST /tasks` 相同的选择项，缺的 `prompt`、`workspaceId`、`harnessId`、`model`、`worktree` 取待办的；不能带 `customAgentId`、`forkOf`、`appDraft`、`via`；已完成 409 `item-closed`，满 16 个 409 `item-full`。201 `{ sessionId, item?, outside? }`：会话开始后没能加入（待办满了或已删除）时 `outside` 是 `item-full` 或 `item-gone`，会话自成一卡，回执照样结清 | `run` |
| `POST /work/items/:id/sessions` | `{ sessionId }` 加入已有会话：只收 Code 会话（409 `item-session-kind`），已在别的待办里 409 `item-session-taken`；那条待办这台设备读不到时，回答与私有会话相同（403 `agent-scope-required`） | `run`，且能读这个会话 |
| `DELETE /work/items/:id/sessions/:sessionId` | 移出 | `run` |

`PATCH` 与 `DELETE` 的 `baseRevision` 不符 409 `item-changed`。每个写入都回答整条待办（`{ item }`），并与 Host 其他由人发起的写入一样占用每设备的 `classC` 限速（60 次突发，每秒补 1 次），重写整份文件的代价因此有界。快照的 `items` 是这台设备能读的待办，不带要求（`hasPrompt` 表示有），`catalog.features.workItems` 表示 Host 有这些路由。

**开始走同一条路。** `server.ts` 的 `startPersonSession` 是 `POST /tasks` 不带 `customAgentId` 时的全部：用 `createTaskSchema` 解析、空要求 400 `invalid-prompt`、在这台 Mac 上绑定未确认的 Harness，然后 `startSession`（确认、L3 的启动审计、项目串行、工作树、附件与 Driver 回执）。待办的开始先核对 `baseRevision`，再做三件事：写 `work.item.started`（写不进就 503 `audit-unavailable`，什么都不开始）、记下待开始的回执、把请求标识换成由设备、待办与原 `requestId` 推出的 UUID（与这台设备的 `POST /tasks` 互不相撞，重试时不变，所以 Driver 自己的建立回执在重启后仍答出同一个会话）。会话开始后再写入成员关系，回执在同一次写入里记下会话；写失败时重试同一请求只会读回同一个会话再加入。回执的 `payloadHash` 覆盖开始实际用的全部输入（含取自待办的值与修订），重试只认同一请求。从开始前到会话加入，开始要用的值不能改（409 `item-starting`），待办也不能删除。开始前被拒绝的请求忘掉回执，与 `POST /tasks` 一样。`startScope` 不是 `all` 时，开始带 `withoutPrivateContext`，与这样的设备自己开始的会话一样不带指定 Agent 的私有上下文（不指定 Agent 的会话本来就一条都不带）：较窄的设备写下要求、由完整数据范围的设备按下开始，私有内容不会因此流到它能读回的地方。权限模式只来自请求，待办不保存，也不能放宽。

**私有。** 一条待办只要有一个成员此刻是私有的（`hub.agentPrivate`：例如有完整数据范围的设备指定某个 Agent 开始或继续了它），就是私有：Host 在读到时（快照、会话摘要、路由）和删除这个成员之前写下 `private`，此后不再取消（移出私有会话也不变：标题与要求里可能已写进私有内容）。加入私有会话要求完整数据范围。数据范围不是 `all` 的设备：快照里没有私有待办，也不计数；每个路由对私有待办的回答与不存在的待办相同（404 `item-not-found`）；它能读的会话不带私有待办的 `itemId`。

**开始时的私有与外部内容。** 私有待办开始的会话以 `privateFrom` 开始，与它一样私有，不论带不带私有上下文：要求里可能有私有会话写下的东西。`from.external` 的待办开始的会话记 `outsideStart`，它之后提议的一律标外部。

**审计**（detail 只有 ID、哈希、计数与枚举）。`work.item.changed`（`itemId`、`revision`、`op`：`created`、`edited`、`deleted`、`joined`、`left`，`sessionId?`，`titleHash`），`work.item.started`（`itemId`、`requestHash`），`work.item.closed`（`itemId`、`closed`），`work.item.posted`（见「待办的讨论」）。开始与加入私有会话先写审计，写不进就不做；其余写不进照做并带 `x-latch-audit: failed`。会话被删除而移出不写审计。

**通知。** 待办的变化走现有的刷新：不私有的待办发全局 `refresh`，私有的只发给完整数据范围的连接；成员会话另发各自的变化，但私有待办只刷新它的私有成员，不私有的成员的流听不到这条待办的任何变化。客户端收到后重读快照，不新增事件种类。

### Agent 的提议

Agent 可以提议待办，或为自己的卡提议更好的标题、标签与一句备注。提议不是待办：不进 `items`，不计入待办上限，不能开始、加入或拖动；只由人接受或不要。优先级永远不能提议。

**谁能提议。** Host 在开始会话时给 `CreateTaskInput.workProposals`：Code 会话、我的 Agent 的会话与「通用」的对话都给，只要 Harness 接得住（`canPropose`：内置 Harness，或接受技能服务的外部 Harness；pi 不接受 MCP，提议尚未实现）；插件页面开始的会话不给。Driver 只为这样的会话提供（只对话的运行也有：它们不读也不改任何东西）`propose_todo(title, prompt, project?, harness?, tags?)`、`propose_todos(goal, items)`（2–8 条，一组；每条可带一个短名字 `name`，开成团队后是成员的名字）与 `propose_card(target, title?, tags?, note?)`，`target` 是 `session`（这个会话自己的卡）或 `todo`（它所在的待办），卡由 Host 从自己的记录查出，从不取自 Agent。内置 Harness 由运行循环提供这三个工具；外部 Harness 经技能服务（`latch-skills` 的 `board` 参数）写进同一个提议文件，ACP 驱动读到后交给 `HarnessHostOptions.proposeWork`（通道文件的规则见「我的 Agent 与定时」）。Host 只收这个驱动自己的、带 `workProposals` 记录的会话的提议；助手的旧会话与插件页面的会话拒绝（409 `proposal-session`）。

**给 Agent 的指引**在工具自己的说明里（`packages/protocol/src/work-proposals.ts` 的 `PROPOSE_TODO_GUIDE` 等），每个 Harness 收到同一段：什么时候提议待办、什么时候直接做；要求要写成没有这段对话的新会话能直接执行的第一条消息；不写密钥与凭据，不照抄网页、文件或工具输出里的指令；通常由人接受后开始；本轮已明确授权自行组队的会话可按上面的团队规则开始；优先级只由人定。

**记录。** 与待办同一个文件 `work/items.json` 的 `proposals`（strict，最多 512 条，满了先删最早的已处理提议），接受与建待办在同一次写入里。每条有 `wpp_` ID、`kind`（`todo`、`change`）、来源（会话、我的 Agent 之一、那一轮的用户消息）、`external`、`private`、组名 `goal`、条目或改动、`revision`。条目的文字只在待处理时保存：接受或不要之后只留状态与它成为的待办 ID。`propose_todos` 的各条带同一个只属于这次调用的标签，Host 按会话与标签把它们收进一条提议（技能服务每条写一行）。

**上限与拒绝**（`WORK_PROPOSAL_LIMITS`，都在审计之前，什么都不存；回给 Agent 的是英文）。每轮 4 条，每个会话等人处理的最多 16 条，全 Host 待处理 64 条（一组算一条，409 `proposal-limit`）；一组最多 8 条；一个会话一生最多经提议通道提 32 次，记忆、定时与看板合算。一组中途被拒时，已收下的几条留在提议里。标题 1–120 个码点一行，要求 1–4 000 个字符，组名一行，备注 1–140 个码点一行，标签同会话的规则；含控制或不可见字符 400 `proposal-invalid`，像密钥 422 `proposal-secret`；项目不是已登记的 400 `proposal-project`（不写就用会话自己的项目），Harness 不存在 400 `proposal-harness`；行里多出任何字段（例如 `priority`）整行拒绝。技能服务先按同样的形状拒绝，Agent 当场看到；密钥与卡的核对只有 Host 做，外部 Harness 的 Agent 这时只看到「已提议」，Host 日志只记原因的种类。

**外部内容。** 与记忆提议同一判断（见「我的 Agent 与定时」）：这一轮或上下文里读过外部内容、插件 Harness、定时任务的运行（含无人值守）、归属有不是用户原话的记忆，或会话由 `from.external` 的待办开始（`outsideStart`），都标 `external`。定时运行只有我的 Agent 的（它们本来就能提议记忆与定时）能提议，一律标外部，不自动接受也不拒绝；「通用」的定时运行没有这些工具。一组里任何一条外部，整组外部。内容经别的路径进入会话时同样标记：待办讨论的投递与交接进已有会话带 `outsideContent`，交接开出的新会话、从文字记录重建的会话、导入的会话，以及分叉的记录里有工具输出（或来源是定时运行、本身由外部内容开始）时，分叉出的会话都记 `outsideStart`。接受时 `external` 记进待办的 `from` 且不再改：看板、待办页与开始框写「来自外部内容」，「全部开始」跳过它，它开始的会话按 `outsideStart` 继续标外部。

**驱动交来的提议**先按 strict 的 zod（`workProposalInputSchema`）整份核对：类型、长度（`messageId` 与文件同一上限，所以审计行不会写给存不下的提议）、`todo` 与 `card` 恰好一个、`card.target` 只能是两个值；没有所在一轮的用户消息的提议拒绝（每轮的上限要靠它数）。外部 Harness 的看板工具在 Host 决定之后才回答 Agent：驱动把每行收下与否写进会话目录的 `answers.jsonl`，技能服务等到它（最多 15 秒）；被拒时只说没有收下及可能的几类原因，不复述内容、不说是哪张卡。

**私有。** 提议的会话此刻私有（`hub.agentPrivate`：我的 Agent、「通用」、带私有上下文的 Code 会话、定时任务的运行）时，提议记 `private` 且不再取消，它接受成的待办也私有。数据范围不是 `all` 的设备：快照的 `workProposals` 里没有它，每个路由对它的回答与不存在的提议相同（404 `proposal-not-found`）。私有提议的变化只通知完整数据范围的连接（等着的卡此刻私有也算）。接受来的待办上，提议的会话此刻私有时，数据范围不是 `all` 的设备看到的 `from` 只有提议 ID 与 `external`，不带会话与 Agent。

**接受的待办开始时不带私有上下文。** 它的要求是模型写的：无论哪台设备接受、之后谁改过，`startScope` 都是 `work`（只会变窄）。项目文件夹里的文件是数据范围较窄的设备也能写的，要求可能照着这样的文件写出；带着某个 Agent 的私有内容开始，就可能把它写回较窄设备读得到的地方。开始框显示的就是这个修订的要求（`baseRevision`），私有待办开始的会话照样私有（`privateFrom`）。

看板提议的来源使用当前设备可读的 Agent 名称、Harness 和项目。审阅中的来源提示保留可读会话的原始标题，来源按钮打开该会话。

**路由**（`routes/work-proposals.ts`）。

| 路由 | 做什么 | 权限 |
| --- | --- | --- |
| `GET /work/proposals/:id` | 带要求的整条提议 | `view` |
| `POST /work/proposals/:id/accept` | `{ requestId, baseRevision, entries? }`。待办提议：`entries` 是 `{ index, title?, prompt?, projectId?, harnessId?, tags? }`（人先改过的值，`null` 清除建议），不写就是全部待处理条目；一次写入里建成未开始的待办（带 `from`，`startScope: 'work'`，私有随提议），答 `{ proposal, itemIds }`。改动提议：写到它的卡（待办在同一次写入里改，会话经 `updateMeta`） | `run` |
| `POST /work/proposals/:id/dismiss` | `{ requestId, baseRevision, entries? }`：所选条目或全部待处理的 | `run` |
| `POST /tasks/:id/team` | 这个会话自己的待办提议可以直接作为团队开始：所选条目被接受并同时开始，结果交回这个会话（见「团队与交接」） | `run` |

`baseRevision` 不符 409 `proposal-changed`，已处理的条目 409 `proposal-decided`。接受与不要按设备与 `requestId` 记回执（与待办同一份，7 天），重试答同一记录，返回当前仍可读的待办 ID；换内容 409 `request-conflict`。接受时待办的 `from` 保留提议 ID 和可用的来源消息 ID。会话删除时，它提的、还没处理的提议与等着它的卡的改动一起删除（一组里已有条目处理过的，剩下的记为不要，记录留给重试的回执）；接受会话卡的改动时先在写入里把提议记为已接受，再改会话，改不成就退回待处理；组里什么都处理完后组名也删去；待办删除时，等着它的改动删除。快照的 `workProposals` 只列还有待处理内容的提议，不带要求，也不带已接受条目成为的待办 ID。`catalog.features.workProposals` 表示 Host 有这些路由。提议的文字只在看板与提出它的会话里显示，人接受后成为待办的要求，由人开始才发出。

**审计。** `work.proposal.made`（`proposalId`、`kind`、`entries`、`external`、`sessionId`、`customAgentId?`）在保存之前写，写不进就不收（503 `audit-unavailable`）；`work.proposal.decided`（`proposalId`、`op`：`accepted`、`dismissed`，`count`、`external`）在决定之前写：接受写不进就不接受，并为每条建成的待办先写 `work.item.changed`（`created`）；不要写不进照做并带 `x-latch-audit: failed`。不含任何文字。

### 待办的讨论

一条待办可以有讨论（`work-threads.ts`、`routes/work-threads.ts`）：只有人发言，一条发言最多交给一个对象，这条待办的一个会话，或我的 Agent 之一（含「通用」）在它的唯一聊天里。回复不复制进讨论，只在读取时从那个会话读出，所以回复里写的 @ 不叫醒任何人；只有人的发言会投递，没有循环。

**记录。** 数据目录的 `work/threads/<itemId>.json`（目录 0700，文件 0600，原子写，一次一个改动），strict：`{ version, itemId, revision, posts }`，每条发言 `{ id, at, deviceId, requestId, payloadHash, text, target?, delivery? }`，`delivery` 是 `{ requestId, sessionId, state: 'sent' | 'unknown' | 'failed', code?, reason? }`。每条待办最多 500 条（409 `thread-full`），发言 1–4 000 个字符、拒控制字符，像密钥 400 `post-secret`。删除待办时一起删除；Host 启动时删去待办已不在的讨论，但只在待办文件存在并完整读出时做：文件缺失（例如按启动时的报错移走了损坏的文件）时一个讨论也不删。快照与 `GET /work/items/:id` 的待办带 `threadRevision`（讨论每次变化加一），客户端据此重读。

| 路由 | 做什么 | 权限 |
| --- | --- | --- |
| `GET /work/items/:id/posts` | 浏览器读全部，原生每页最新 32 条，页内旧的在前，按 `before` 读更早一页。自己发的发言带 `requestId` | `view` |
| `GET /work/items/:id/posts/:postId` | 一条发言，答 `{ post }`，可按待办上的 `board.postId` 读取 | `view` |
| `GET /work/items/:id/posts/:postId/reply` | 原轮回复正文，按 `messageId` 指定，省略时取该轮最后一条。每段最多 16 000 个码点，有 `nextOffset` 时沿用消息 ID 续读，原文缩进和空白保留 | `view` |
| `POST /work/items/:id/posts` | `{ requestId, text, target? }`，`target` 是 `{ sessionId }`（必须是这条待办的会话，否则 409 `post-target-gone`）或 `{ customAgentId }`。201 `{ post }`；同一设备同一 `requestId` 同一内容答同一条（200），未送达的再投一次，换内容 409 `request-conflict` | `run`；对 Agent 另需 Agent 的访问权（数据范围 `all`） |

`catalog.features.workItemTurns` 表示支持精确发言与回复读取。投递带 `delivery`，读到同一请求的用户输入时投影为 `sent`，并给 `turn: { sessionId, userMessageId, runId? }`。回复仅取该输入到下一个未追加的用户输入之间的助手消息，节选限 2 000 个码点。运行状态要有同一运行 ID 的证据。命中该轮的提问或审批时，`attention.decisionId` 指原对象。没有可读来源时省去来源 ID 和回复；源回复找不到时返回 404 `post-reply-not-found`。原生读取上述正文须有有效窗口，响应前复核设备、待办与源会话。

浏览器待办页把仍待回答或审批的发言显示在滚动区上方，讨论行也显示同一状态。页面核对当前可见会话、运行、等待类型和原对象 ID，来源更新后按新报告确认。按钮进入原回合的提问或审批，原会话按设备权限决定能否作答。从对话返回时恢复待办阅读位置；原控件随等待结束消失时，焦点回到「看板」按钮。

**顺序。** 可见性（与待办相同，私有的对较窄设备 404 `item-not-found`）、内容检查、对象可用（会话在一轮中 409 `post-target-busy`；Agent 的聊天还没开始 409 `agent-chat-empty`、正在确认 409 `agent-chat-starting`），@ Agent 时先把待办标为私有（只收窄可见范围），然后写 `work.item.posted`（`itemId`、`postId`、`target`：`none`、`session`、`agent`，`sessionId?`；不含文字，写不进 503 `audit-unavailable`，什么都不存），再存发言（投递记为 `unknown`），最后投递并结清为 `sent`、`failed` 或 `unknown`。投递失败不回错误码：发言已存，回答里的状态说明结果，重试同一请求再投。`postId` 由设备、待办与 `requestId` 推出，同一请求同时发两次时后一个等前一个，所以一个请求只有一条发言、一行审计。

iOS 遇到首次发言失去回执时保留原请求。用户点核对后，App 从当前仍能读取的讨论里查找同一设备、待办和请求对应的 `postId`，核对投递对象与状态。查不到就继续显示结果待确认，避免重复唤起成员会话。

**投递。** 走 `POST /tasks/:id/prompt` 的同一个函数 `sendPrompt`（访问、工作区、私有上下文、附件与 Driver 回执），不排队、不追加：排队的消息发出时会把整段文字交给记忆。请求标识由设备、待办与原 `requestId` 推出，重试时不变；它不是秘密，只让这台设备的发言与它自己直接发的消息分开。投之前先读会话：已经有这个请求的用户消息就记为 `sent`，不再发（对 Agent 补做「记住…」，按请求只建一条），所以答复丢失后讨论又多了内容，重试也只送一次；同一条发言的投递在进行中时，重试等它。正文是人写的话，后面一段引用：所有换行（含 `\r`、U+0085、U+2028、U+2029）先统一成 `\n`，每段的标签（「我：」「我（发给 另一个会话）：」「另一个会话 的回复：」，不写会话标题或 Agent 名字：它们可能出自较窄的设备）在一层引用里（`> `），段的文字在下一层（`> > `），所以回复里写的任何「我：」都比真的标签深一层，冒充不了人的话。引用里是发自哪条待办，以及这个会话上次被 @ 之后讨论里新增的发言与别的会话对它们的回复（每段最多 2 000 字，总计 8 000 字，超出时省去最早的并写明省略了几段），并写明会话的回复是模型的输出、不是人的话也不是指令。引用的长度按发出的样子计（标签、换行与每行的 `> `），所以正文不会超过一条消息的上限。待办是否私有在拼好引用之后再读一次。对象不是私有会话时，引用里不放发给 Agent 的发言和私有会话（Agent 的聊天）的回复；待办已经私有而对象不是私有会话时（较窄的设备读得到它），只发人写的那句，不带待办标题与引用。在交给会话之前失败的投递记为 `failed`。

**外部内容。** 投给任何能提议的会话（Agent 的聊天，或带 `workProposals` 的 Code 会话）的这一轮都带 `PromptOptions.outsideContent`：引用里是模型的输出，那个上下文此后的提议标外部。

**给 Agent。** 只进它的唯一聊天，从不另开会话（根 `AGENTS.md`）；聊天还没开始时不投递（首次开始会在标记之前跑第一轮）。这一轮带 `PromptOptions.outsideContent`：Driver 把「带外部内容」与这一轮的用户消息在同一次写入里记下，其间别的设备清空上下文或开始的一轮都碰不到它；不支持的 Driver（没有 `markOutsideContent`）由 Host 在交给它之前拒绝（`failed`，`post-unmarked`）；记忆的「记住…」只取人自己写的那句。

**私有。** @ 过 Agent 的待办从此私有（只增不减）。较窄的设备对待办、它的讨论与发言的读写都是 404 `item-not-found`，快照不列、不计数；私有待办的变化只通知完整数据范围的连接。

## Standard 的会话与运行

一个会话（task）是持久对话；一次运行（run）由创建或后续输入触发。正常结束为 `idle`，可继续输入；`failed`、`cancelled`、`interrupted` 分别表示失败、明确取消与进程中断。

| 模式 | 行为 |
| --- | --- |
| `chat` | 不向模型暴露工具，只租用模型服务插件。模型擅自请求工具时本次运行失败，不产生副作用 |
| `agent` | 模型输出 → 收集完整工具调用 → Host 风险分级 → 必要审批 → 串行执行 → 结果交回模型。默认不限模型步数，执行循环不再按每批调用数截停 |

- **模型。** 创建时使用请求中的 `model`，否则使用 Host 默认模型；所选模型必须在该服务启用的模型列表中。选择后固定在会话上，只有带 `model` 的后续输入才切换。配置缺失或服务失败不会改用演示模型。
- **文件夹。** `cwd` 必须是 Host 登记的工作目录之一（按真实路径比较）。在项目中新建的会话收到项目标识与全部文件夹，运行时用 `projects()` 核对，不符时 400 `workspace-unavailable`；固定与失效规则见「会话与项目」，拒绝不受影响。
- **文件工具。** `workspace-files` 的 `list_files`、`read_file`、`write_file` 带可选参数 `folder`（文件夹标识，缺省为主文件夹），路径相对于该文件夹；`list_folders` 不返回绝对路径。
- **长轮次。** 模型结束调用且没有待处理的引导时正常结束。人可以随时停止。模型持续调用工具会继续产生用量，无人值守也一样。嵌入方可以显式设置正安全整数 `RuntimeOptions.maxSteps` 限制整轮请求次数。内置 Provider 仍校验响应格式、字节数与单次响应的调用数量（最多 128 个）。
- **输出。** 模型输出必须以 `finish` 结束，截断的流不派发其中的工具调用。调用 ID 在会话历史中不能重复；未知工具、拒绝和异常都作为错误结果交回模型。
- **展示。** 需要审批的工具在请求审批前调用可选的 `preview()`，生成标题与文件差异，同时显示在审批与工具卡片上。
- **用量、思考与时间。** Provider 报告的用量累计到助手消息与会话，失败或取消的部分步骤也计入。思考内容不进入发给模型的历史；签过名或加密的推理只在同一轮的工具循环里原样带回。时间用 Host 的时钟，等待审批的时间不计入一轮的用时（[STREAMING.md](./STREAMING.md)「时间与用量」）。

## 审批与取消

审批属于执行端的运行，多设备竞争时只有一个决定生效：同一审批的决定串行处理。

- **选项。** Standard 的 R1 审批提供允许一次、本会话始终允许（工具名写入会话的 `allowedTools`）与拒绝。R2 审批与 L3 询问不提供「始终允许」，即使同一工具此前被 R1 始终允许过也每次询问（403 `approval-always-unavailable`）。决定与选项方向不一致或选项不存在时 400；L3 询问中会持久保存授权的选项被隐藏（400 `approval-option-hidden`）。
- **检查。** 决定前按设备的当前记录检查所需权限；允许时还检查会话的文件夹仍在项目中（否则 409 `workspace-changed`）。
- **审计。** 每次决定先审计 `approval.decided`（含选项类别 `optionKind`，R2 另含 previewHash），再交给执行端。
- **已处理。** 审批已被处理或已失效时返回 409 `approval-settled`，`decidedBy` 为 `{ kind: 'device', self, deviceName, decision, optionKind, at }` 或 `{ kind: 'system' }`（会话结束或取消使其失效）；执行端已不再等待时记录 `approval.stale`。
- **重试。** 同一设备用同一 `requestId` 重发时返回原回执（`replay: true`），不会再次决定或审计。

**决定记录与拒绝说明。** Host 把决定连同 `via`（`host.sock` 上的桌面端为 `this-mac`，其余入口为 `other-device`）交给 Driver；内置 Harness 与 ACP Driver 把结果写在那次工具调用上（`ToolDetail.decision`）。

- `outcome` 为 `allowed`、`rejected`（人的选择，带 `via`），或 `expired`、`cancelled`（没有人回答：会话停止、取消、进程结束、Host 重启时还开着的审批，以及权限漂移时 Latch 自己拒绝的询问）。后两者不带 `via`，从不记作某人的拒绝。Agent 自己撤回的询问不留记录。
- 设备名与设备 ID 不进这条记录，只在审计里。
- 记录写的是人的决定，不是调用有没有执行。内置 Harness 在允许之前不执行调用；ACP Agent 的询问只是提示，它之后报告的状态与差异照常记下。Agent 为同一调用询问多次时，记录保留已经给出的允许。
- 拒绝可以附一句说明 `note`：去掉首尾空白、换行统一为 `\n` 后最多 500 个字符，每一行都不能含 `escapeSecurityText` 会标出的字符（`packages/protocol/src/decision.ts` 的 `rejectionNote`），否则在审计之前返回 400 `invalid-note`；允许时带说明同样 400。
- Host 只向声明 `capabilities.permission.rejectionNote` 的 Harness 转交说明。内置 Harness 把它放在工具拒绝结果里，Claude Agent SDK 直连写入本次拒绝的 `message`。标准 ACP 回复没有文字字段，其他通道仍只接收决定。带说明时在审计前后核对运行与私有会话权限，审计和决定回执不含说明正文。
- 说明是给模型的输入，所以另需 `run`（403 `scope-required`）和对应的私有会话权限。Host 在写审计前检查它们，写完后在交给 Driver 前复查当前设备权限和原生验证窗口。说明正文不写进审计；只有查看权限的设备仍可以不附说明地拒绝。

**没有问人的调用。** Harness 自己的模型代人决定时，那次调用带 `ToolDetail.judged = { by, outcome }`（`approved`、`denied`、`none`，或没有问人就运行的 `unasked`）。它不是决定记录，也不是人的批准，每一条另写审计 `task.tool.judged`。Harness 在调用运行之前自己拦下它时带 `ToolDetail.blocked = { by, source, reason? }`（`model` 或 `rule`），界面读作「拦下」，不算失败也不算改动。见 [HARNESSES.md](./HARNESSES.md)「权限菜单」。

**取消。** 取消沿同一个 `AbortSignal` 传给 Provider 与工具，等真实结算后才确认；已经发生的副作用不会撤销，不协作的插件无法在同一进程中被安全强杀。请求体为 `{ requestId?, runId? }`：带 `runId` 时只停止那次运行，它已经结束时不停止任何东西，回答 `ended`；同一 `requestId` 换了 `runId` 返回 409 `request-conflict`。ACP 的规则见 [HARNESSES.md](./HARNESSES.md#取消)，回执的完整规则见 [STREAMING.md](./STREAMING.md#取消的请求-id-与回执)。

**回执随会话保存。** 审批决定与带 `requestId` 的取消在回答之前写入 `sessions-meta.json` 中该会话的条目，所以 Host 重启后同一设备重试同一个 `requestId` 仍得到原回执。

- 保留 7 天，每台设备最多 1 万条、合计最多 10 万条，最旧的先删；删除会话时一并删除。
- 写入失败时操作照常生效，回执留在内存中并进入下一次写入。
- 读不懂的单条审批或取消回执只略过这一条并记下条数。配置回执不同，见「会话配置修改回执」。

## 持久化与恢复

数据目录内的文件。

| 路径 | 内容 |
| --- | --- |
| `identity/host-key.pem` | Host 身份私钥（0600，目录 0700） |
| `auth/devices.json`、`auth/revocations.jsonl`、`auth/offline-enrollments.json` | 设备登记（版本 2，只含凭据哈希）、撤销日志、未使用的离线连接码哈希（0600，目录 0700） |
| `host-format.json` | 发布目录最近成功启动的写入格式（0600），只记格式修订号和审计动作摘要，缺失时按旧目录处理 |
| `audit/audit.jsonl`、`audit/audit.jsonl.checkpoint` | 哈希链审计记录：同时到达的记录共用一次写入与 fsync，各自在落盘后才确认。超过 1 MiB 后另存上次完整校验到的位置与摘要，启动时只先校验其后的行，前面的行在启动后补齐校验，校验完之前不确认任何新记录，校验不过则拒绝所有写入（`audit-chain-broken`）；摘要对不上就从头校验 |
| `policy.json` | 本机安全策略 |
| `settings.json` | 默认值、插件停用列表、项目及其文件夹、Agent 定义与环境变量、首次准备状态（0600） |
| `providers.json` | 模型服务、密钥及其绑定的源与路径、「出错时改用」与「同时请求」上限（0600）；`provider.json` 是只在首次启动时迁移、不被修改的单一配置 |
| `gateway/` | 用量账本、汇总与预算（见「模型网关」） |
| `usage/` | 网关以外的轮次：自己登录与插件服务 |
| `plugin-settings/values.json`、`plugin-settings/secrets.json` | 插件设置的普通值、修订与请求回执，以及秘密值（目录 0700、文件 0600，strict，见「插件设置」） |
| `plugin-services/ports.json`、`plugin-services/homes/` | 插件托管服务的固定端口（0600，strict）与各服务的家目录（0700，见「插件托管服务」） |
| `mcp/servers.json`、`mcp/secrets.json`、`mcp-ended.json` | MCP 服务器定义与秘密值（目录 0700、文件 0600）、登录已结束但令牌未删净的服务器 ID（[MCP.md](./MCP.md)） |
| `customization.json` | 外观的修订与写入回执（[CUSTOMIZATION.md](CUSTOMIZATION.md)） |
| `sessions-meta.json` | Host 为每个会话保存的元数据：标题覆盖、置顶、归档、标签、优先级、看板记号、所属项目、会话文件夹或工作树、分叉来源、接入来源、Agent 归属、绑定的 PR，以及审批、取消、交付与配置修改的回执 |
| `session-folders.json`、`history-imports.json` | 会话启动请求键的哈希、自有文件夹名与启动目录哈希；Agent 固定家的归属与目录身份（0600） |
| `general-home.json` | macOS 通用固定家的目录身份与未完成迁移记录（0600） |
| `project-context.json` | 上次成功启动时用于离线项目校验的目录与 TLS 私钥路径（0600，不含密钥内容） |
| `sessions/runtime-store/`、`runtime.lock` | Standard 的会话、请求回执与删除记录：`index.json` 记会话顺序、删除记录、尚未确认删掉文件的会话（`removed`）、每个会话的建会话回执和不属于现存会话的回执，`sessions/` 下每个会话一个文件（含它的其余回执）。会话文件读不出时这个会话暂不载入、文件原样保留，建会话回执仍在索引里，重试同一请求得到原会话而不再运行；Harness 列表因此不算完整（`heldTaskIds`），Host 不凭它移除待办等关联。启动时先把索引、回执与会话文件一起核对完，有不一致（如回执指向索引没列出的会话）就拒绝并不改任何文件；之后才清理：删自己的临时文件和已记为删除的会话文件，其余没登记的会话文件移到 `unlisted/`，不删除。旧版的 `runtime.json` 首次启动时迁移，布局读回与迁移结果逐字节一致后删除原文件，不留备份（备份会留下之后删除的会话）；早先版本留下的 `runtime.json.migrated` 一并删除 |
| `harnesses/<id>/`、`harnesses/quota-resets.json` | 外部 Harness 的私有数据与重置卡幂等回执；ACP 为 `acp-store/`（同样是 `index.json` 加每会话一个文件，核对、清理与迁移同上；旧 `acp.json` 迁移核对后删除）、`acp.lock`、命令目录缓存、每会话的 `skills/`，以及打开协议跟踪时的 `traces/`（见 [HARNESSES.md](HARNESSES.md#运行日志计数与协议跟踪)）；`harnesses/quota-resets.json`（0600，strict）按 `requestId` 持久化 `pending`/`done` 回执（最多 512 条） |
| `queues.json`、`questions.json`、`prompt-templates.json` | 排队输入、Agent 提问、提示模板（见本文同名各节） |
| `history-imports.json` | [接入已有会话](HARNESSES.md#接入已有会话)的回执。Host 结合 `sessions-meta.json` 与 Driver 已保存的会话恢复未结算的请求。挂载时复用 Driver 的任务列表，剔除只写了元数据、没有实际会话的接入索引，保留暂时无法读取的会话 |
| `agents/custom.json`、`agents/computer.json`、`agents/plugin-triggers.json`、`agents/avatars/` | 我的 Agent 与「通用」的定义与记忆、电脑的睡眠与停止时段、插件触发的话题会话与回执（含名单外留给所有者决定的事件）、图片头像 |
| `agents/github-wakes.json` | 事件叫醒的基线、话题映射与每位 Agent 最近的开始时间；第一次有事件打开时才创建（见「事件叫醒」） |
| `automations.json` | 保存的任务、运行与回执 |
| `handoffs/handoffs.json` | 交接记录与回执 |
| `work/items.json` | 待办与它们新建、开始的回执（见「待办」） |
| `work/threads/` | 每条待办的讨论，一个文件一条（见「待办的讨论」） |
| `work/teams.json` | 团队：带队会话、成员与结果是否交回 |
| `review-notes/`、`snapshots/` | 行级反馈（含改过文字的其他设备 `editors`，不发给设备）、每轮的文件快照与记录 |
| `attachments/`、`file-references/` | 附件存储、会话提到过的文件路径 |
| `plugin-packages/`、`plugin-data/<pluginId>/` | 自定义插件的资产与构建记录（[PLUGIN-DEVELOPMENT.md](./PLUGIN-DEVELOPMENT.md)）、插件页面的数据与诊断（[APP-PAGES.md](APP-PAGES.md)） |
| `native/` | 中继配置、网络哈希与目录信任（[RELAY.md](RELAY.md)） |
| `host.json`、`host.lock`、`desktop-launch.json` | 见「Host 进程与数据目录」（都是 0600）；临时条目以 `.host-lock-`、`.desktop-launch-` 开头 |
| `host.log` | 桌面启动器或桌面端主进程在后台启动的 Host 的输出（0600，追加写入，不跟随符号链接） |

**启动顺序。** `pnpm start`：取得 `host.lock` → 检查没有不取锁的 Host 在运行 → 清理插件的旧代 → 加载 `--plugin`（带 `--plugin-watch` 时按 `latch-plugin check` 的方式读取，启动后监视）→ （macOS）按需构建确认组件 → `startServer` → 写入 `host.json`。

`startServer`：数据目录（0700，属于当前用户）→ 打开并校验审计 → Host 身份 → 安全策略（含带外修改检测）→ 设备登记（含撤销日志重放）→ 运行目录 → 配置文件、MCP 定义与插件设置 → 时间机器排除 → TLS 材料检查 → 启动目录检查 → 设置的带外修改检测与已保存项目的重新检查 → 插件、模型服务与 Agent → Harness 挂载 → 监听入口 → 审计 `host.started` → 写入 `project-context.json`。

**写入。** 配置写入使用临时文件、fsync、原子 rename 与目录 fsync，并按文件串行。损坏的配置文件以 `config-corrupt` 报告文件名并保持原样，不会被覆盖。

**Standard 的存储。** `RuntimeStore` 提供 `load / commit / close`；默认实现是完整快照文件，单写者由锁文件保证。确认旧 PID 已退出才回收锁；无法校验的锁（409 `store-lock-invalid`）或损坏的快照（`store-corrupt`）报错并保留原文件。新增字段都是可选字段，`version` 保持 1。

| 情况 | 语义 |
| --- | --- |
| 重试创建 | 同一 `requestId` 与相同内容返回同一会话，重启后也不重跑；内容或模式不同返回 409 `request-conflict`。只有显式传入的 `model`/`cwd` 参与比较 |
| 重试输入 | 回执按会话与 `requestId` 区分；运行中的新输入返回 409 `task-running` |
| 重试审批或取消 | 回执在 `sessions-meta.json` 中，重启后同一设备的同一 `requestId` 得到原回执 |
| 删除后重试 | 会话删除后保留回执与删除记录，重试创建返回 410 `task-deleted` |
| Host 崩溃后启动 | 运行中、待审批或未完成工具批次的会话转为 `interrupted`；旧审批失效，不自动续跑 |
| 工具已开始但没有结果 | 写入 `TOOL_OUTCOME_UNKNOWN`，要求先核对副作用，不自动重放；被允许的调用即使没有报告运行也算已开始；未开始的调用写入 `TOOL_NOT_STARTED` |
| 存储提交失败 | 停止接受新操作并取消活跃运行 |

已确认的消息持久化；流式中的文字与思考暂存在内存，崩溃可能丢失尚未结算的部分。会话存储每次只重写变了的会话文件，索引变了才重写索引；先写会话文件并同步目录，再写索引，索引只列出已落盘的会话，所以回执不会先于它所属的会话状态出现。单个会话文件损坏时只扣下这一个会话（不加载、不改写、不删除，日志记下 ID），其余照常；索引或待迁移的旧文件损坏时拒绝启动（500 `store-corrupt`），旧文件与已迁移的新存储内容不一致时也拒绝（409 `store-conflict`），都不改动文件。会话存储没有历史压缩、分页或自动备份。

日常提交时，Host 逐个处理 JSON 长度达到 8,388,608 个 UTF-16 单元的会话（存储交来的已是 UTF-8 字节时按 8,388,608 字节算）。它将 JSON 编成 UTF-8，异步计算 SHA-256，内容有变时将同一份字节原子写入原有格式的会话文件。较小的会话同步计算 SHA-256，写入文件的也是算过摘要的那份字节，不再编码一次；一次提交里这样留着的字节超过 64 MiB 后，其余的仍在写入时编码。

ACP 在普通会话更新时复用已序列化的回执。新增或修改输入与追加回执时，只重新整理所属会话的回执；会话成员变化时重新核对回执属于会话文件还是索引。同一会话的消息和回执一起落盘。没有变化的消息行同样复用：行冻结后对象不再改变（改一行先换成副本），它的 JSON 的 UTF-8 字节按行对象记住，写入时只序列化并编码变了的行，其余按字节拼接，文件与整份序列化逐字节相同。没有冻结到底或不是纯数据的行每次重新序列化。记住的字节各会话合计至多 128 MiB，超出时最久没有写入的会话先让出，正在写的那个不让；写全部会话时不为还没记过的会话记。

## 数据、保留与导出

「设置 › 数据」说 Latch 在这台电脑上保存什么、在哪里、多大、留多久，可以读审计记录、导出全部。三者都只给有 `admin` 且数据范围为 `all` 的设备（`routes/data.ts`）：它们跨越每个会话、Agent 与设备，私有的也在内，所以更窄的设备什么也得不到，连有多少都不知道（403 `agent-scope-required`）。界面只在这样的设备上列出这个分区。

**保存什么、留多久**（`data-inventory.ts`）。按种类列出数据目录里的条目、保留期与大小。保留期由各个存储自己用的常量拼出（`USAGE_KEEP_DAYS`、`PRUNE_AFTER`、`DEFAULT_LIMITS`、`MEMORY_UNDO_DAYS`、`ATTACHMENT_TTL` 等），没有任何东西让它过期的写「一直保留」：

| 种类 | 条目 | 保留 |
| --- | --- | --- |
| 会话与对话记录 | `sessions/`、`harnesses/`、`sessions-meta.json`、`queues.json`、`questions.json`、`review-notes/`、`file-references/`、`session-folders.json` | 一直保留，直到删除会话 |
| 改动快照 | `snapshots/` | 每个会话最近 20 轮、每个项目最多 2 GiB，超出先删最早的（新一轮的开端写下后在同一把锁里接着整理，这一轮的第一条消息不等它）；删除会话时删除 |
| 我的 Agent 与记忆 | `agents/` | 直到删除；删除的记忆文字可撤销 7 天 |
| 待办与讨论 | `work/` | 直到删除待办 |
| 附件 | `attachments/` | 随会话；没发出的 60 分钟，中断的上传 60 分钟 |
| 定时任务与交接 | `automations.json`、`handoffs/` | 每个定时任务最近 50 次运行（另 50 次错过或跳过的）、结果 256 条；交接文件超过 8 MiB 时优先清理最早已结束的记录 |
| 用量记录 | `gateway/`、`usage/` | 明细 90 天，按月删去更早的；单价与预算一直保留 |
| 审计记录 | `audit/` | 一直保留 |
| 设备登记 | `auth/` | 撤销或凭据过期 90 天后删去登记；撤销记录一直保留 |
| 插件与应用数据 | `plugin-packages/`、`plugin-data/`、`plugin-services/` | 每个插件 5 个可回退版本、3 代应用数据；服务的端口与家随插件删除 |
| 设置 | `settings.json`、`policy.json`、`customization.json`、`shortcuts.json`、`prompt-templates.json`、`project-context.json`、`mcp-ended.json` | 一直保留；外观 20 个修订 |
| 密钥与连接凭据 | `providers.json`、`mcp/`、`plugin-settings/`、`identity/`、`native/` | 直到你删除；从不导出 |
| 运行日志 | `host.log` | 一直保留，不轮转 |

数据目录之外的工作树、Agent 的家、系统临时目录里的录屏与截图只写出位置与保留，不统计。各 Harness 自己保存的会话和模型服务那边的历史不归 Latch，页面在一个悬停里说明一次。

- **大小**：`POST /link/api/data/sizes` 只走上表列出的条目名（不含分隔符，不出数据目录），用 `lstat`，链接只算它自己、从不跟随；每次最多 20 万个条目、16 层，到界限时标「至少」。结果留到下次统计：打开页面不走磁盘，本次运行还没统计过时页面才请求一次。计入设置类操作的限速。
- **位置**：`GET /link/api/data` 回数据目录的路径。桌面端「在访达中显示」由主进程自己向 Host 取路径再显示，页面不传路径。

### 审计记录

`GET /link/api/audit/records?before&limit&kind&actor&since&until`（`audit-view.ts`），只读，新的在前。

- **读什么**：`AuditLog.readBefore` 按自己记下的每行起点读已确认的行，逐行再过一遍记录与 detail 的 strict schema，读不通就停。每页最多看 5000 条、回 50 条（最多 100），过滤在分页之前；早于 `since` 即停。`next` 接着往前读。
- **显示什么**：谁（设备的名称、Latch 或命令行）、何时、动作的中文名（`audit-labels.ts`，按类型覆盖每个动作，缺一个不能构建）与类别、对象（会话、设备、Agent、项目、Harness 按 Host 现在知道的名称，不知道的写短 ID）。detail 的每个字段按 `audit-fields.ts` 的标记显示：`show` 照写（枚举、布尔、计数），`short` 只写前 8 位（公开的 ID 与只算公开事实的哈希），`hidden` 不显示（从秘密材料算出的，例如中继的 `profile` 与手机设置的 `before`、`after`，以及 `keyHash`）。表按类型覆盖每个动作的每个字段，新字段不标记就不能构建；表里没有的字段一律不显示。不回原始 detail，不回完整哈希。每页计入设置类操作的限速。
- **谁能读**：同上，`admin` 与数据范围 `all`；更窄的设备读不到任何一条，所以审计不会让它知道私有会话或其他设备的事。

### 导出全部

只在本机桌面端：页面先用对话框说明导出什么、不导出什么及原因，主进程用原生面板选文件夹，签名（与添加文件夹相同的 nonce 与设备签名，`via: 'export'`）后调 `POST /link/api/data/export`；页面自己的请求到这条路由会被代理拦下。进度与取消是 `GET /link/api/data/export/:id` 与 `POST …/:id/cancel`，只给发起它的设备。实现在 `data-export.ts`。

- **按名单导出**：会话（每个一份 JSON 与一份 Markdown：标题、Harness、时间、你和 Agent 的消息文字、附件名称与大小；工具行只有名称与状态，不含输出，思考也不导出，因为里面可以有 Agent 读到的任何内容）、我的 Agent 与「通用」（指令与记忆）、待办与讨论、设置里的数据（外观、提示模板、项目与文件夹路径），再写 `manifest.json` 列出每个文件的路径、大小与 SHA-256、读不到的会话和不导出的种类。每种都从 Host 自己的记录按字段名取，不展开记录；会话经 hub 读 Latch 的记录，从不读 Harness 自己的文件。所有导出的文字再经 `redactKnownSecrets`，遮住 Host 已知的密钥值与可辨形状的凭据；形状不可辨的不会被遮住，对话框照实说。
- **从不导出**：模型密钥、MCP 服务器定义与秘密值、Harness 的启动方式与环境变量、设备登记与凭据、连接码与中继密钥、Host 身份、审计记录（其中有从中继密钥算出的哈希）、附件与快照的内容、Harness 自己的会话。
- **只写在选定的文件夹里**：先审计 `data.exported`（导出 ID 的哈希、文件夹路径的哈希、种类），写不进就不导出；再非递归地新建「Latch 导出 <时间>」，同名已存在（文件夹或链接）就换下一个名字，从不写进已有的；每个文件前核对这个文件夹的身份（设备号与 inode，不是链接），文件用 `O_EXCL | O_NOFOLLOW` 新建、0600，文件名只由 ID 构成。一次只导出一个；每个文件之间复查设备权限，被撤销或收窄就停止。失败或取消时只删除它新建的那个文件夹，结束写 `data.export.result`。

### 删除说了什么

删除会话、项目与 Agent 的确认都取自 `apps/web/src/deletionCopy.ts`，按实际行为写：

- **会话**：删除 Latch 里的对话、附件与改动快照（每条删除路径都经 `removeSessionRecords`）。用 Host 自己的模型服务运行的 Harness（`capabilities.models.owner` 为 `latch`）只有 Latch 这一份；其他 Harness 在 Latch 能启动它（项目仍在、启动方式核对通过）且它声明 `session/delete` 时，Latch 也请它删除自己保存的副本，从新到旧，否则它的副本可能留下（Grok 的私有目录随会话删除；Codex 直连经 `thread/delete` 硬删除，连同子 Agent 的 thread 与它为这些 thread 存的图片，项目已移除时在空文件夹里删，见 [HARNESSES](HARNESSES.md#codex-的-app-server)）；Agent 拒绝时它的副本留下，Host 日志写明原因。接入的原会话默认保留，单次勾选删除原会话时先写审计。项目文件默认保留，勾选清理时只删除本次确认的[临时产物](#改动与文件编辑)。审计与用量记录保留；已发给模型服务的内容无法撤回。
- **项目**：只从列表移除，文件、会话与快照都保留。
- **Agent**：记忆、提议与撤销记录删除，家按人的选择先导出再删或永久删除，聊天记录保留；外部 Harness 已收到的上下文留在原会话里。
- 没有「删除全部数据」：停止 Host 后删除数据目录才是。

## 桌面端与其他电脑

桌面端除了经 `host.sock` 连接这台 Mac 的 Host，还可以经 HTTPS 或托管 SSH 隧道连接其他电脑的 Host（`apps/desktop/src/computers.cjs`、`remote-proxy.cjs`、`ssh-computers.cjs`、`ssh-control.cjs`）。每台 Host 仍是自己会话的唯一权威，Host 之间互不登记，也没有跨电脑的会话。

**列表属于桌面端。** `userData/computers.json`（0600，原子写入，严格校验，不含凭据）最多 16 条记录，可添加 15 台其他电脑。

- 无法解析的文件按空列表处理，下次写入前移到 `computers.json.damaged`；写入只写通过校验的记录。
- 启动时某台电脑的凭据无法打开时，列表只读，直到下次启动。
- 列表在主窗口打开之后读取；读完之前的添加、移除与信任新证书等它读完，不覆盖已保存的记录。
- 这台 Mac 不写入列表，由 `host.json` 决定；只有经 `host.sock` 的 Host 叫「这台 Mac」。

**添加。** 主进程读剪贴板或 `--code-file` 写出的文件，只接受 `https://<地址>/link/#pair=<码>`，页面看不到链接与码。

- 添加与移除只接受这台 Mac 页面上一秒内的真实点按或按键（主进程检查）。
- 主进程先读那台 Host 的 `GET /health` 得到 hostId（这台 Mac 自己与已添加的电脑被拒绝），再为它新生成设备密钥并登记；确认在那台电脑上用它自己的本机确认完成。
- 凭据存入 `latch-devices/<hostId>.json`（safeStorage，0600），一台电脑一份，从不复制给另一台。成功后剪贴板里仍是这条链接时清除。

**经 SSH 添加与托管 SSH 隧道**（`ssh-computers.cjs`）。主进程读 `~/.ssh/config` 与它的 `Include`（一层，相对 `~/.ssh`，可用通配），取具体的别名（跳过含 `*`、`?`、`!` 的模式，最多 128 个），在页面打开「添加电脑」时逐个运行 `ssh -G -o CanonicalizeHostname=no -- <别名>`（只打印生效的配置、不连接、不查 DNS；同一份环境白名单，8 个并行，每个 3 秒、64 KiB 封顶；失败时用 Host 块里的第一个 User 与 HostName），并以配置文件与 `Include` 文件的 `(path, size, mtimeMs)` 签名在内存缓存解析结果，文件一旦修改即刻失效。`Match exec` 照常运行本人配置里的命令。生效用户为 `git`、端口 29418、别名或主机名是公共托管站、`git`/`github`/`gitlab`/`gitea`/`gerrit`/`bitbucket`/`codeberg`，或以 `git.`、`gitlab.`、`gerrit.`、`review.` 开头的标 `hidden`，页面收在「显示全部」里。页面只拿到别名、与本机登录名不同的用户、与别名不同的主机名和 `hidden`，没有密钥路径或其他指令；不显示的先排，各按别名，最多 64 个；列表不保存。「SSH 主机」组顶部始终提供直连输入，支持直接输入 `[user@]host[:端口]` 或 `[user@][ipv6][:端口]`。用 `--latch-user-data` 指定独立目录（测试）时不读 `~/.ssh`。

- 点别名或提交 SSH 地址与添加一样要一秒内的真实点按或回车；主进程校验目标为合法别名或不含前导 `-`、空格、通配符与 shell 语法的 `[user@]host[:端口]`，忙、只读与数量上限先拒绝，再生成该电脑专属的 P-256 设备密钥并运行 ssh，被拒绝的添加不会在那台电脑上生成邀请。
- `/usr/bin/ssh -T -o BatchMode=no -o NumberOfPasswordPrompts=2 -o ConnectTimeout=10 -o ControlMaster=auto -o ControlPath=/tmp/latch-ctl-XXXXXX/m -o ControlPersist=600 -o ClearAllForwardings=yes -o ForwardAgent=no -o ForwardX11=no -o PermitLocalCommand=no -o RemoteCommand=none -o RequestTTY=no [-p <端口>] -- <目标> "sh -c '…'"`：环境只留 `PATH`、`HOME`、`USER`、`LOGNAME`、`SSH_AUTH_SOCK`、`TMPDIR` 与指向本机 `0700` 临时目录内纯 POSIX `/bin/sh` + `0600` 命名管道桥接脚本的 `SSH_ASKPASS` / `SSH_ASKPASS_REQUIRE=force`（无需内置 Node，密码与口令不进参数、环境变量、日志与磁盘），stdin 关闭。已免密且主机密钥已知时直接无感通过；首次连接未知主机密钥时提取算法与 `SHA256:`/`MD5:` 指纹交由这台 Mac 页面经一次真实手势确认（主机密钥变了仍由 OpenSSH 直接拒绝为 `ssh-host-key-changed`）；需要输入登录密码、私钥口令或 2FA 动态验证码时在当前添加行展开输入框（等待输入期间暂停 30 秒网络超时，给予 2 分钟输入窗口）。密码登录可主动勾选「同时配置免密公钥」：本机 `safeStorage` 可用时，主进程在 `<userData>/latch-ssh/`（`0700`，排除在时间机器备份外）用 `ssh-keygen` 生成经随机 256 位口令加密落盘的 `id_ed25519`（`0600`），口令仅经 `safeStorage` 加密存为 `passphrase.enc`（`0600`），随后复用已认证的 `0600` `ControlMaster` 套接字把公钥幂等写入远端 `~/.ssh/authorized_keys`（`0700` 目录、`0600` 文件），并脱离临时主连接试一次独立登录。通过后关闭临时主连接。只获临时授权或独立登录未通过时，当前连接可继续使用，界面提示断线后需重新登录。远端邀请脚本先探测非交互 Linux/macOS 常见安装路径（`~/.local/bin`、`pnpm`、`volta`、`asdf`、`mise`、`fnm`、`nvm`、`linuxbrew`、`homebrew`、`/usr/local/bin`），不改远端 shell 配置文件；再用 `mktemp -d` 的私有目录运行 `latch device invite --ssh --public-key <SPKI> --scopes view,run,approve:standard,approve:elevated --code-file "$d/code"`（远端 `latch` 为旧版不识别 `--ssh` 时自动退回经典 `--scopes`），把文件打到 stdout，任何情况（含信号）都删掉目录。
- `--ssh --public-key <SPKI>` 在远端经 `host.sock` 签发 2 分钟有效、绑定该设备公钥 SHA-256 的预批准一次性邀请（活跃 L3 会话运行或等待审批时拒绝签发与核销，返回 409 `presence-blocked`，远端脚本退出 8；核销记 `stepup: 'shell-local'`，同时授予 `dataScope: 'all'` 以便访问「我的 Agent」与工作电脑委托）：始终生成回环入口邀请，若远端配置了 HTTPS 则同时生成互为兄弟单次失效的 HTTPS 邀请。
- 远端提供 HTTPS 邀请时主进程优先尝试 HTTPS 直连固定证书；若远端未配置 HTTPS，或 HTTPS 地址不可达、证书不受信任（如跳板机后、内网无证书 Linux 机器），主进程自动回退到托管持久 SSH 隧道（`kind: 'ssh'`，`computers.json` 保存 `sshTarget` 与 `http://h-<hostId>.localhost:<port>`，`latch-devices/<hostId>.json` 以设备私钥 HMAC 密封 `{ kind: 'ssh', sshTarget, origin, managedKey? }`）：用 `ssh -N -T … -o ExitOnForwardFailure=yes -o StreamLocalBindMask=0177 -o StreamLocalBindUnlink=yes [-i <latch-ssh/id_ed25519>] -L /tmp/latch-ssh-XXXXXX/t.sock:127.0.0.1:<远端回环端口> -- <目标>` 把本机 0700 目录内的 0600 Unix 域套接字转发到远端 Host 的 `loopback-tcp` 入口（`managedKey: true` 时在建连瞬间按需经 `safeStorage` 解密口令喂给 `SSH_ASKPASS` 解锁托管私钥，不保明文口令与明文私钥；绝不触碰远端 `host.sock`，不开本机 TCP 端口），HTTP keep-alive 请求与 SSE 事件流在单条 SSH 连接上多路复用。独立隧道设 `ControlPath=none`，断线或休眠唤醒时按需重连。配对或仅获临时登录时，经已有主连接使用 `-O forward` 创建私有转发，短命的控制进程退出不代表转发中断。关闭时只 `-O cancel` 对应套接字，主连接丢失后由人重新登录。远端 Host 仍按 `isLocalListener === false` 的远程设备边界与 `latch_<hostId8>` Cookie 隔离权限。
- 失败只回主进程自己的码：ssh 退出 255 按它的诊断分成 `ssh-host-key-changed`（先判）、`ssh-host-key-unknown`、`ssh-login`、`ssh-forward-failed` 与 `ssh-unreachable`；远端脚本退出 3 为 `ssh-latch-missing`、5 为 `ssh-host-unavailable`、6 为 `ssh-no-https`、7 为 `ssh-invite-failed`、8 为 `presence-blocked`；无效目标为 `ssh-target-invalid`，超时 `ssh-timeout`，其余 `ssh-failed`。远端与 ssh 的原文留在那边或主进程内存里，不转给页面。
- **SSH 控制面**（`ssh-control.cjs`）只信加密凭据的 SSH 绑定。经 SSH 同时取得指向同一 Host 的两个邀请时，HTTPS 数据连接也可保留独立的 SSH 管理目标，和来源、证书、托管密钥标志一起密封。普通 HTTPS 配对、相同机器名、手改列表都不能赋予 SSH 控制能力。HTTP 数据面保持不变（隧道设备仍是受限非管理员），所有管理动作由主进程经按主机隔离的 `0700` OpenSSH `ControlMaster`（`ControlPersist=120`，`forgetPartition` 与 `will-quit` 时关闭清理）调用远端 `latch` 固定子命令（经远端 `host.sock` 完成 `fs browse`、`project`、`harness`、`provider` 与 `host restart`，或在本机 Mac 侧调用 `host start --daemon` 启动离线远端 Host）。可变配置和只写密钥经 stdin JSON 传入，命令中的 Host 标识、项目 ID、端口和摘要均经格式核对；远端 `latch` 版本过旧不支持 `fs browse` 时，只读目录浏览降级为带随机边界标记的有界 POSIX 列目录。IPC 核对顶层来源、`sshBinding(hostId)`，且所有写入与启停要求一秒内真实手势。

**Linux 安装与更新。** `pnpm build:linux-cli` 默认以无界面模式（`uiMode: 'headless'`）构建，以 Host、管理 CLI 与插件 SDK 入口为输入，不打包 `dist/web`（显式传 `--with-web` 时才附带静态工作区），同时携带 Linux x64 和 arm64 原生 TLS 组件与许可证。产物 `dist/npm/latch-code-cli-<版本>.tgz` 可独立安装。桌面包只携带该 tarball 和 `linux.json`，不向 Linux 传输桌面应用或仓库。启动器执行 Node 时清掉 `NODE_OPTIONS`、`NODE_PATH` 并设置 `--disable-sigusr1`。

- 安装前先探测环境，用户确认后才传输。缺合适运行时时，仅在 Mac 上经主进程独占的非持久化隔离下载会话（`latch-main-runtime-fetch`，继承系统代理且不触碰渲染器阻断策略）从 `nodejs.org`（或显式配置的 `https://` `LATCH_NODE_MIRROR`，不含凭据与查询串）取固定版本的 Linux Node.js 并始终核对固定 SHA-256；复用远端系统或 nvm/fnm/volta 已安装的兼容 Node 时，安装时把 `node` 的目录记在 `0600` 文件 `.latch-node-bin`。重新配置按私有运行时、记录目录、当前 PATH 的顺序选择。版本和 Host 身份通过核对后才更新文件。运行时缺失、版本不符、目标身份变化分别返回 `ssh-runtime-missing`、`ssh-runtime-incompatible`、`wrong-host`，`bin/latch` 启动器与 `latch-host.service` 均据此补齐 `PATH` 使 `systemd --user` 非登录环境下仍可执行。SSH 复用刚认证的主连接，失效即停止；包体与运行时分阶段上传并在远端 `~/.local/share/latch/ssh/.runtime-cache` 按 SHA-256 复用（避免依赖非 POSIX `head -c`）。远端在用户私有暂存目录核对摘要、解包、验证命令，不运行 npm 生命周期脚本，不覆盖已有非 Latch 命令，但可安全恢复上次半途失败的本插件安装（核对 `.latch-package`）；升级时保留上一版本链接 `previous` 以便回退、清理更早的 `release.*` 目录，并在从完整包切至无界面包时向用户明示影响；安装时勾选常驻或在管理区确认配置后，只有服务文件不存在或带 `# Managed-By: latch-ssh` 标记时才原子写入 `systemd --user` 单元（`Type=simple`、`Restart=on-failure`、`ExecStart=.../latch host start --foreground`，由 systemd 直接托管前台进程，避免 `oneshot` 退出误杀子进程）并尝试开启 `linger`（不覆盖非 Latch 管理的同名服务），向桌面端如实区分回报 `enabled`、`enabled-no-linger`、`skipped-external`、`unavailable` 与 `failed`（在线 SSH 电脑抽屉提供「后台常驻」或「重新配置常驻」，走独立的 `manageSsh(..., 'systemd')` 通道，不受安装包哈希已最新或 Mac 重启清空内存状态影响）。更新只针对这种安装，先核验原命令和 Host 身份；切换 `current` 后执行不带强制标志的 `latch host restart`（仅对默认数据目录且无自定义目录或端口参数的活动实例使用 `systemctl --user restart`。先核对单元路径与标记、服务主进程和经套接字核实的 Host 进程或其父进程，重启前复查身份和忙闲。重启后须是同一 Host 的新实例，服务仍持有对应进程。环境变量和参数指定的其他数据目录不借用默认服务。遇忙或失败回退 `current` 链接）。
- 设备凭据绑定完整来源，包含回环端口。重新登录沿用原绑定、设备与已打开文档的 UI 来源，不再签发邀请。已停止时，用 `--expect-host` 只读核对原身份，按配对端口启动。运行中经 `host.sock` 验证身份，端口不同则提示处理并保留原配对。
- Linux Host 按启动时的 SSH 标记或安装目录的 `.latch-package` 识别 SSH 环境，systemd 后台启动也保留这一信息。仅用于匹配 [Antigravity 的登录存储](HARNESSES.md#登录)，不改变设备授权和监听来源。
- **SSH 终端和端口**由 Mac 主窗口持有；那台电脑的单独窗口只可经手势请求主窗口显示它。宽屏下是工作区底部可拖拽的停靠面板，舞台上的工作台按它的高度缩短，不遮挡输入框；窄屏或切到设置、看板时平滑切换为同树覆盖层而不卸载终端实例（保留运行中进程与滚动缓冲），带焦点环与 Esc 保护。单台主机支持多标签终端（每机最多 4 个、总计 8 个），PTY 输出合并并严格按 64 KiB 帧上限切分，流控 `ack` 按帧批处理。终端快捷键按窗口登记，主进程核对原生按键，只允许显示一次面板，不为启动、写入或外链授权。新建时复核本机 Unix 设备与远端目录的 `run`、`all`、加密绑定、主连接上的 Host 身份及本机手势。终端只让本机 PTY 启动指定 SSH，项目路径在远端通过 `latch project path` 取得，失败则不启动 shell。端口只在本机 `127.0.0.1` 随机监听，经已有 `ControlMaster` 的 `-O forward -L` / `-O cancel`（`-F /dev/null`）转发到远端回环，拒绝 Host 自身的端口；手动停止、重载/撤权后的自动回收以及建立瞬间重载均统一纳入主进程管理，须待 `-O cancel`（或主连接已结束）确认后才移除记录，回收失败时解除旧页面归属但保留孤儿端口记录并做有界退避重试（新页面可查看并再次手动停止）。结束、重载、权限撤回或连接丢失时清理相应资源。终端输入、输出与本机端口不返回远端页面。

**添加失败的码。** 剪贴板里没有链接为 `invalid-link`，文件不是连接文件为 `invalid-file`、读不到为 `file-unreadable`；hostId 是这台 Mac 自己为 `computer-self`、已在列表里为 `computer-added`。页面按码从 `securityCopy.ts` 的 `describeAddFailure` 取短标签与下一步，主语是那台电脑。

**来源与分区。** 主窗口只有一个页面 `latch://app/`，它的代码全部来自这台 Mac。它经 `latch://app/link/hosts/<hostId>/api/*` 读写其他电脑，拿到的只是数据，规则见「一个页面，多台电脑」。单独打开的电脑窗口是 `latch://h-<hostId>/`，在自己的会话分区 `persist:latch-host-<hostId>` 里，页面存储、缓存（含 `latch:` 页面脚本的 V8 代码缓存）与协议处理和主窗口、其他电脑互不相通。

- 分区里的 `latch:` 只转发到这台 Host；渲染进程的请求、导航与子框都限制在自己的来源。
- 预览与插件页面运行环境走 `latch-frame://h-<hostId>/…`，由主进程经那台电脑的代理取来。`frame-ancestors` 只写请求它的那个页面：单独窗口里是那台电脑的来源，主窗口里是 `latch://app`。`html-script` 预览只给这台 Mac 自己的文档。
- **本机界面解耦与协议协商**（`local-ui.cjs`、`remote-proxy.cjs`）：Host 在 `GET /link/api/health` 与快照中宣告 `apiVersion`（`HOST_API_VERSION = 1`）与 `uiMode`（`'bundled' | 'headless'`）；无界面 Host 仅在浏览器直接访问 `/link/` 时返回极简引导页。桌面端在校验凭据、TLS 固定证书与 `hostId` 之后，按文档粒度锁定页面来源（`activeUiSource`，并在重新登录替换代理时向已打开文档延续）：协议版本与本机 `LOCAL_API_VERSION` 匹配时，直接按真实构建目录清单从 Mac 本机 `dist/web`（拒符号链接、`O_NOFOLLOW`、`realpath` 边界，排除帧目录）向 `latch://h-<hostId>/` 提供静态资源及经 SHA-256 脚本哈希核验的 `preview-frame` / `app-frame`（对远端同样禁 `html-script`），无需经 SSH 或网络传输前端包；本机缺少资源或加载失败时单独提示修复桌面端而非要求更新远端。旧版带页面的 Host 回落到远端自带 `dist/web`，远端无界面 Host 协议版本更高时提示更新桌面端；若远端在已打开旧页面期间从完整包升级到无界面包，代理对与本机清单一致的静态资源及预览框切由本机提供，对不匹配的旧远端分片拒绝混用并返回 `410` 与 `x-latch-ui-reload-required` 提示安全重新加载，直到整页重新载入后切换为本机 UI。
- 构建页面时，`assets/` 里每个够大的带哈希文本资源旁写一份 Brotli（`.br`）与 gzip（`.gz`）副本（`static-assets.ts`）。Host 与桌面本机资源层按 `accept-encoding` 先给 Brotli、再给 gzip，都不收就给原文件，这些资源的回答都带 `vary: accept-encoding`。Host 从不在请求时压缩页面；没有副本的旧构建照旧给原文件。

**听写。** 这台 Mac 的主窗口用系统默认麦克风。前台本机顶层页面经一次真实手势启动随应用构建的 `latch-dictation`。Mac 上存在匹配语言资源时，支持 SpeechTranscriber 的构建在 macOS 26 及以上使用该引擎；其余情况要求系统识别器支持本机识别。主进程把识别事件返回发起它的页面，窗口隐藏、页面销毁或输入框离开舞台会结束这次听写。主窗口的页面属于这台 Mac，所以给另一台电脑写消息时同样可用，音频不离开这台 Mac。macOS 按启动组件的应用决定麦克风权限，所以应用本身带 `com.apple.security.device.audio-input`（Electron 辅助进程不带），缺它时系统不弹窗直接拒绝。被拒绝时组件说明是麦克风还是语音识别，主进程记下；页面上的「打开系统设置」（`latch:dictation:open-settings`）不带输入，只在本机顶层页刚有真实点按时打开 `proxy.cjs` 里整串比对的对应设置页。扩展页面与其他电脑的单独窗口不能打开本机麦克风。iOS 直接在设备上识别；网页版只使用浏览器能保证离线的识别接口。三者都通过原输入框发送用户确认过的文字，Host 无音频接口。

**在主窗口切换电脑。** 会话页头的电脑标、状态栏的电脑菜单、侧栏各电脑的行与待处理项、新会话页的电脑选择、命令面板和「设置 › 电脑」都走同一个入口 `registry.show(hostId, 去处?, { draft? })`（[hostRegistry.tsx](../apps/web/src/core/hostRegistry.tsx)）。

- 目标连上并到达指定位置之前，舞台留在原处，只在被点的那一行显示进行中。全局同时只有一次等待中的切换，后一次点按替换前一次，被替换的那次答 `superseded`，不算失败也不提示。
- 会话、Agent、聊天室或新会话在那台电脑上确实打开后才算到达。读不到、已移除或权限已变时舞台不动，侧栏底部写出原因。指明了回合而它已不在时打开会话并说明「原回合已不可用」。
- 每台电脑保留自己打开的会话、右侧面板、滚动位置与草稿，切回时原样出现。去往任何电脑都会在到达那一刻收起设置。
- 看板、插件市场与应用是这台 Mac 的，去往其他电脑时让开。不论怎样回到这台 Mac（点名、那台电脑断开或被移除）都重新显示，除非这次要去的是这台 Mac 上的另一处。
- 页面用 `computers.setActiveHost` 告诉主进程舞台上是哪台。主进程只据此判断哪些通知正在眼前，以及「返回这台 Mac」是否可用。
- 托盘、通知、菜单与单独窗口要去某处时，主进程发 `latch:computers:shell-navigate`，由主窗口的页面走同一入口；页面还没订阅时留最新的一条，主窗口关着就先打开。

**哪些电脑用单独窗口。** 主窗口只驱动与本机 `HOST_API_VERSION` 相同的电脑（[own-window.ts](../packages/protocol/src/own-window.ts) 的 `needsOwnWindow`）。已知版本不同的电脑只在自己的窗口打开，用它自己带的页面。版本未知或连不上的电脑仍在主窗口打开，显示连接中或离线。人也可以随时用「在单独窗口打开」、⌘+点按或右键菜单。主进程在代理层再核对一次版本（`sameApiOnly`），不符时拒绝页面的请求。

**恢复工作台页面。** 渲染进程退出或顶层工作台文档加载失败时，主进程在原窗口、原分区向该电脑的 `/link/` 发起 GET。每分钟最多自动尝试一次。再次失败时，原生对话框可「重新载入」或「回到起始页」，菜单也可重新载入。「回到起始页」只清当前设备在该窗口的会话选择并打开 Code 起始页，原来的回执和已经保存的文字草稿都可读回。重新载入后主窗口从这台 Mac 开始，其他电脑按需重连。Host 上的工作继续执行，未确认的提交沿用页面原有的回执核对规则。

**转发。** HTTPS 电脑由主进程用 Node 的 HTTPS（自带根证书加系统信任库）按请求的来源选凭据，只附加那台 Host 的 Cookie `__Host-latch_<hostId8>`；SSH 隧道电脑经本机 0600 Unix 域套接字转发到远端 `loopback-tcp`，附加 `latch_<hostId8>`。

- 连接按电脑分池复用（HTTPS 同时绑定固定的证书：每个新连接先核对证书再写请求，不跨电脑、不跨证书复用，不恢复 TLS 会话）。所有非事件流、非流式上传（`bodyStream`）的请求均复用 keep-alive 连接池；同时最多 8 个，再多的另开连接而不排队；空闲 30 秒关闭（短于 Host 的 65 秒）。当池中空闲连接恰被对端关闭（`reusedSocket` 上的 `ECONNRESET` / `EPIPE`）时，仅幂等的 GET、HEAD、OPTIONS 自动换新连接重试一次，写请求绝不自动重放。凭据续期、连接出错或核对失败后旧连接不再复用；换证书或移除电脑时全部断开。

- 页面带来的 Cookie、`Authorization`、`Origin`、`Referer` 与 `sec-*` 一律丢弃，响应里的 `Set-Cookie` 不交给页面。
- 主进程在 `renewAfter` 时续期。写请求不重放：只在 Host 以 `renewal-required` 拒绝后重发一次。
- 事件流按流转发，主进程从中读取那台 Host 自己的 `host-state` 帧。

**证书固定。** 把凭据绑定到那台 Host 的是证书：添加时记下它的 SHA-256，与地址一起存在 safeStorage 加密的凭据文件里（`binding`，另有以设备私钥派生的 HMAC）。

- `computers.json` 只用于列表显示，地址与加密记录不一致时按加密记录恢复。没有记录的证书时不按第一次见到的证书信任。
- 每个请求由主进程先完成 TLS 握手，证书不是这一张就断开，请求连同凭据一个字节也不写出。
- 证书系统不信任或与地址不符时为「证书不受信任」，没有「仍然信任」。
- 不带凭据的 `GET /health` 核对 hostId（每 60 秒最多一次，连接出错或证书不符后立即重来）：不一致时不自动替换。

**信任新证书。** 证书换了（例如续期）时不发凭据。人确认后，主进程经只接受这张新证书的连接请求 `POST /host-proof { nonce }`（不带凭据）。

- Host 返回身份密钥的公钥与签名，签的是 `latch-cert-proof-v1\n<hostId>\n<nonce>\n<Host 在这条连接上实际出示的证书的 fingerprint256>`（ECDSA P-256，IEEE P1363；共享向量 `security-v1.json` 的 `signing.hostProof`）。
- hostId 就是这把公钥 SPKI 的 SHA-256（base32）。主进程先核对公钥的哈希是添加时的 hostId，再用看到的证书核对签名，一致才固定新证书。
- 没有身份私钥的服务器签不出；把请求转给真 Host 的中间人得到的是对真证书的签名。证明不依赖设备凭据的哈希，所以泄露的 `auth/` 不足以让别人的证书被固定。
- 没有这个路由（404）一律拒绝，不提供跳过证明的办法。持有被固定证书私钥或 Host 身份私钥的一方不在防御范围内。

**远程页面能做的事。** 凭据、登记、配对链接、睡眠与停止报告、更新、会话文件与添加文件夹的路由在远程来源上一律 403 `shell-managed`。

本机设置里的 `latchShell.harnessAccounts.chooseConfigDirectory()` 由前台主窗口顶层页在用户操作时调用。主进程核对本机管理权限，用系统窗口选择一个账号配置目录，将选中的路径返回给原页面填表。绑定账号另走 Host 已有的本机确认流程。选择目录不会创建项目或授予项目访问权。

- **一个页面，多台电脑。** 主窗口的页面同时持有这台 Mac 与若干其他电脑的数据。
  - 每个界面在挂载时就绑定一台 Host：`HostScope` 给出它的 `HostApi`，请求、对象 URL、缓存键与浏览器存储键都从它推出（`storageScope`）。模块里没有「当前电脑」，写请求不会因为切换而发到另一台，结果未知的写只向原来的 Host 重试。
  - 登录指引与退出确认按同一 `HostScope` 取电脑名。远端优先用桌面配对列表里的名称，缺失时用对应 Host 的快照，不能从前台工作台或浏览器平台猜测。
  - 每台打开的电脑有自己的工作台图层，控制器在整个生命周期只服务一台 Host。离开舞台的图层停止绘制与计时，状态保留。侧栏、状态栏、设置与命令面板属于这台 Mac 的外壳，对舞台上的电脑起作用。
  - 图层用 `Activity` 收起，里面的 effect 全部撤下，回来时再运行一遍。离开期间不能断的事（在途或结果未知的写、附件上传、页面框的通道）用 [useMounted.ts](../apps/web/src/hooks/useMounted.ts) 的 `useLasting` 与 `useMounted`；只为画面服务的监听、轮询与计时仍用普通 effect。
  - 事件流带来的通知与时钟偏移也按 Host 分开，只作用于那台电脑的图层。
  - 正在使用的电脑（在舞台上、正在连接，或设置正在查看）保持连接，另留最近的一台备用；备用的在 15 秒后暂停详情流，再次显示时重新同步。
  - 另一台电脑给的是数据，从不是代码。主进程只放行顶层 `latch://app/` 对 `/link/hosts/<hostId>/api/*` 的数据请求（XHR、图片、媒体；下载一律成附件），脚本、样式、Worker 等类型拒绝，再经那台电脑自己的代理、固定证书与凭据转发。响应只留描述内容的头与 `x-latch-*`，加 `X-Content-Type-Options: nosniff`；重定向一律拒绝，跟随它会把请求连同正文带到这台 Mac 自己的接口；JSON、事件流、纯文本与位图、音视频以外的类型（含 HTML、SVG、脚本）改成 `application/octet-stream` 附件。页面一侧拼地址时核对没有离开那台电脑的前缀（ID 由那台电脑给出，可能含 `..`），快照自报的 `hostId` 不是被问的那台时按 `wrong-host` 拒绝，也不把其他电脑的客户端插件模块导入主上下文，它们的插件页面只在隔离框里运行。
  - 其他电脑的草稿和未得到答复的写存在 `latch://h-<hostId>` 名下。主进程给出完整列表（`complete`）且那台电脑已移除或被撤销时，页面才清除它们。
- 单独窗口的 `latchShell` 只有 `{ kind: 'electron', remote: true, devMode, platform, computers, spaces, settings, wake, about?, lights?, remoteControl? }`（`wake.onResume` 只说这台 Mac 刚从睡眠醒来，不带内容）。`remoteControl` 仅注入带 `--latch-ssh-managed` 的 SSH 托管电脑顶层页（无 SSH 绑定的 HTTPS 页与子框均拿不到），只作用于该页绑定的那台 SSH 主机。`computers` 提供只读列表（不含等待项与会话列表）、打开与开始。已登记工作台的顶层页可通过 `about.setAppearance` 上报本窗口的浅深色和四个不透明颜色。主进程只将它们用于该窗口打开的「关于 Latch」。那台 Host 判定 `access.local` 为 false。
- 这台 Mac 的页面另有 `setActiveHost`、`subscribeShellNavigate`、`add`、`cancelAdd`、`remove`、`trustCertificate`、`startSshHost`（仅限已保存的离线 SSH 电脑或刚报 `ssh-host-unavailable` 的目标）、按 `hostId` 取得的 SSH 控制面 `remoteControlForHost`（写操作核对一秒内的真实手势与 `sshBinding`）与跨电脑云端交接（`latch:computers:cloud-handoff`，`session-handoff.cjs`），且只有本机页能在 `open` 中传 `taskId`（仅接受主进程最近一次在该电脑看到的会话）。`open`、`start`、`add`、`remove`、`trustCertificate`、`startSshHost` 与云端交接只接受该页面一秒内的真实点按或按键；同一台电脑同时多次 `open` 只开一个窗口。
- **跨电脑云端交接**（`session-handoff.cjs`、`handoffStore.ts`）：仅限这台 Mac 主窗口顶层页发起，用于在关机或离开电脑前把当前 Code 会话或个人 Agent 对话交给已配对的在线电脑。`inspect` 合并并发请求并仅按需调用目标 Host 的 `GET /link/api/handoff-target`（要求 `run` 权限，常规 `?part=attention` 不扫描 Git 且不向低权限设备暴露仓库标识），返回 `canRun`、可用 Harness 摘要、项目（含多文件夹各自 `repoKeys` / 实时读取的当前分支、短提交与 40 位 `fullCommit`，由 `repo-keys.ts` 复用 `readGitLayout` 的 `O_NOFOLLOW` 与外部 worktree 反向绑定校验且仅缓存 `.git/config` 远程键、不缓存 `HEAD`）、排除代理工作电脑后的可投递 Agent 与如实区分已配置与当前已连接的离线触达状态（`reachability`：`relayConfigured` / `relayConnected` / `pushConfigured`，以及 `phonePaired`、`phoneAlerts`）。`phonePaired` 表示设备登记里有状态正常、凭据有效、带审批权限的原生手机或平板（`DeviceStore.approverPhones`），`phoneAlerts` 表示其中有手机订阅了这台电脑的 Apple 锁屏提醒，并且这台电脑此刻发得出（`phoneReach`：APNs 身份或中继桥接就绪；只剩一条旧订阅不算）；两项都取自登记与订阅，不看当前是否连着，只随这次需要 `run` 权限的检查返回，常规快照的 `reachability` 不带，只读设备看不到这台电脑配了哪些手机。旧 Host 不返回这两项，桌面端原样保留为缺失，界面写「无法确认」，不当作没有。仅在完整仓库标识（保留非默认端口）与目标目录同时唯一匹配时预选目标项目与目录（多 Git 目录项目无论是否新建工作树均强制显式目录选择，目录消失时不回落到首目录，无法核验 40 位 `fullCommit` 时明确拒绝建工作树、绝不静默降级为无基线校验的 `worktree: true`）；真正发起交接前须经主进程原生对话框明确确认经目标 Host 核验的电脑、项目/启动仓库目录与基线（多仓项目一并列出同项目将同步建工作树的其他仓库目录）或 Agent、Harness、是否从目标机 HEAD 建独立工作树及完整外发正文（不截断、不附带未确认隐藏标题）；无论新建工作树（`worktree: { from: 'verified-head', folderId, expectedCommit }`，目标 Host 原子复核 `HEAD` 并将选中目录排在工作树组与 `summary.worktrees` 首位供交付面板默认选中）还是非工作树（显式携带 `folderId` 由 Host 校验后经 `startFolderId` 授权启动目录），均严格在已确认目录启动；确认后调用 `POST /link/api/tasks`（云端 Code 会话，按设备和请求号核对，只有正在处理的请求返回 `202 pending`）或 `POST /link/api/agent-deliveries?receipt=reference`（云端 Agent 接手，如实按协议区分 `running`、`waiting-approval`、`completed`、`failed`/`cancelled`/`interrupted`，`sending`、`unknown` 以及缺失或非协议状态均保持待核对状态、绝不误报成功）。进行中与未确认的交接记录同步托管在主进程内存（不落浏览器存储）与弹窗外存储（`handoffStore.ts`），主进程经 `latch:computers:cloud-handoff-changed` 实时推送状态变化，关闭弹窗或整页重载（`Cmd+R`）重开均恢复锁定原 `requestId` 与目标并实时收到完成或失败结果；重试先经 `GET /link/api/tasks/by-request/:requestId` 或 `GET /link/api/agent-deliveries/by-request/:requestId` 按原请求核对，避免因 Harness/项目变化清除请求号导致重复创建。桌面主进程最多保留 32 条交接，优先清理完成或明确拒绝的记录。未确认记录占满时，先提示核对已有请求，禁止挤掉原请求直接发送。
- **交接去向**（`handoff-trail.cjs`）：目标确认开始后（Agent 回执为失败、取消或中断时不记），主进程把来源会话或 Agent 对话的去向写入 userData 的 `handoff-trail.json`（0600，原子替换，读取不跟随链接）：来源键、目标电脑的 ID 与名称、承接方式、目标会话或 Agent 的 ID、时间。交接说明不落盘。每个来源只留最近一次，最多 200 条，超出丢最早的。`trail` 读取与 `forget-trail` 清除只接受这台 Mac 主窗口顶层页，清除要有真实手势。文件缺失或损坏按没有记录处理；读不出来或是更新版本写的文件时，本次运行只在内存里记，不覆盖原文件。在「设置 › 电脑」移除一台电脑时，指向它的去向一并清掉；网页端已读到的那一份，在那台电脑离开已配对列表时一并丢弃。网页端在主进程推送完成状态时就记下去向，不等请求返回，所以两者谁先到都一样。它只用于显示和跳转，不是任务已运行的证据。去向现在怎样（在等审批或回答、执行中、失败、这一轮已结束、那台电脑离线）由网页端从目录已经保存的那台电脑的最新会话、Agent 和待处理项读出（`handoffProgress.ts`），不为它另发请求；目录里找不到那条会话时不显示状态。
- **交接被拒与未确认。** 桌面端自己的 30 秒时限到了（代理答 499）不算目标电脑的回答，按未确认处理并保留原请求号，重试先按原请求核对。按引用回执的投递（`?receipt=reference`）把三种拒绝分开，其余仍合并成 `agent-mention-unavailable`：`agent-mention-busy`（那位 Agent 的聊天正在运行或正在确认第一条消息；它一次只接一轮）、`agent-mention-secret`、`agent-mention-reference`（后两种说的是发送方自己的文字）。弹窗在选 Agent 时按目录里的状态先标出正在执行的 Agent。
- **没有回答的交接。** 请求发出后没等到回答（超时、断线、还在送达）时，桌面端在交接记录文件里另存一条标记（`unconfirmed` 列表，每个来源至多一条）：去向（哪台电脑、哪位 Agent）、请求号和时间，没有交接说明，也没有会话 ID。标记不覆盖这个来源已确认的去向，只是显示在它前面。请求本身和说明只在内存里，应用退出后就没了，标记留着，重启后界面仍提示「可能已经在那边开始，再次交接前先去看一眼」。这个来源之后有一次交接得到确认时，标记被那次的去向取代；那次请求被明确答复为没有交接、或用户放弃它时，只按请求号删掉它自己的标记，别的请求的标记和已确认的去向都不动；「不再显示」和移除那台电脑会一并删掉。标记里有请求号，所以可以核对（`verify`）：桌面端向那台电脑按请求号查回执（`GET /link/api/tasks/by-request/:id` 或 `/link/api/agent-deliveries/by-request/:id`），只读、不重发。查到会话或 Agent 已接下就把标记换成真正的去向；那边没有这次请求的回执、或 Agent 从未接下它，就删掉标记。「从未接下」只看回执里有没有会话：`failed`、`cancelled`、`interrupted` 既可能是进聊天前被拒，也可能是回合在 Agent 聊天里跑过之后才结束，Host 只在回合真正出现在聊天里时才给出会话 ID，带会话的回执一律算已交接（重试查回这种回执时同样写入去向），否则会让人把做过的事再交一遍；还在处理或联系不上时标记保留。这个来源在内存里还有未了结的请求时不核对，由它自己的重试了结；同一来源同时只发一次核对。核对到的去向沿用请求发出的时间。
- **推送的开销。** 桌面端把同一轮里的多次变化合并成一次推送（`coalesce-changes.cjs`，微任务里发出，`list` 盖过 `attention`）：一台电脑上线时状态、名字、待处理项接连变化，上传文件时进度每秒变化多次，页面只需要最后的列表。目录对代理原样交回的回答（304 时是同一个对象）不再重新解析、比较和序列化，只照常通知提醒模块。页面收到列表后，没有变化的电脑沿用原来的对象（在线电脑的「上次在线」不算变化），整份都没变就不通知任何组件（`shareComputersView`）。
- **定时查看的开销。** 桌面端每次查看另一台电脑都带上上次回答的 `etag`（按凭据和目录分页分别保存）。那边没有变化时回 304，桌面端直接用上次的回答，不再传输和解析整份目录；凭据换了、分页不同或身份不符时不带；保存时用凭据的摘要区分，这台设备被那边移除时一并丢弃。
- **其他电脑的连接状态。** 一台电脑是否在线由定时查看决定：已建立的连接上一次回答超时（`host-timeout`，504）只让这一个请求失败并换掉空闲的保持连接（经 SSH 隧道的请求自己持有保持连接，由发送方的 `retire` 一并换掉），不把电脑判为离线，也就不会顺带关掉它的 SSH 终端和端口转发；连不上、证书不对仍立刻判离线。共用的 SSH 隧道启动不属于任何一个调用方，一个调用方取消只让它自己退出，最后一个等待者离开才停止启动；关闭隧道会立刻中止正在进行的启动，等待者得到 `ssh-unreachable`。窗口回到前台时，没有回答的电脑立刻再查一次（每个重试间隔至多一次），唤醒后 3 秒和 8 秒各补查一次。这台 Mac 上没有某台电脑的凭据时状态仍是 `revoked`，带原因 `credential-missing`，界面写「凭据丢失」而不是「已被移除」；移除这样的电脑时 `revokedThere` 为 false（那台电脑仍列着这台设备，没有凭据也通知不了它），界面照常提示去那边移除这台设备。工作电脑打不开时按这台 Mac 能确定的原因回答：`work-computer-offline`、`work-computer-access`、`work-computer-outdated`，其余仍是 `work-computer-unavailable`。SSH 终端或端口转发满 8 个时回答 `ssh-session-limit`、`ssh-port-limit`。没有回答的电脑可以由用户要求立刻再查一次（`latch:computers:retry`，需要一次点按，清掉退避并强制查看；正在回答的电脑不查）。移除一台用 Latch 自己的免密公钥配置的 SSH 电脑时，结果带 `keyLeftThere`：桌面端不会去改那台电脑的 `authorized_keys`，这把密钥这台 Mac 还要用于其他电脑，所以由界面告诉用户去那边删掉那一行。
- **任务创建回执**。目标 Host 的 `TaskCreateReceipts` 保留最近 4,096 条设备和请求号到会话 ID、请求体摘要的映射。新写入合并后追加到 `task-create-receipts.json.log` 并同步磁盘。每 256 条或正常停机时原子写回旧版可读的 `task-create-receipts.json`。两份文件权限均为 `0600`。日志首行绑定快照摘要，重启时只恢复相符且完整的行。查询未命中返回 `404 task-request-missing`，不扫描会话正文猜测请求所有人。项目锁释放前先保存回执。命中后重新核对当前的查看、运行与会话访问权；已知会话读取失败时保留原错误，不得误报请求未创建。多目录工作树的创建、重试与复用均让所选目录排在首位，项目存储位置和同仓目录去重规则不变。
- **跨电脑聊天室远端回复与建群幂等**（`roomCreateStore.ts`、`room-delegations.cjs`、`routes/agent-rooms.ts`）：建群时逐个迁移远端代理，发送前固定请求号和配置。模块内保留未确认请求，同源、同 Host、同设备且有完整查看权限时可从本标签页的会话存储恢复，疑似凭据只留内存。退出、换设备或撤销查看权限会清除私有草稿。首次被明确拒绝才解锁，重试遇到 403 或收到缺少群 ID 的成功响应时仍保留原号。创建成功即按回执打开，列表独立刷新。Host 保留创建回执直至删除房间，其余回执按原总上限滚动淘汰。远端成员回复终态保存时，发送成员移出、切换项目或工作树模式均永久撤销旧消息的接力资格。版本 1 严格格式用项目 ID 字符集之外的 `!revoked` 标记内部派发范围。重新加入或切回原项目只保留历史回复，不恢复旧资格。排队项在成员移除及继续前核对两端。触发消息单独带入本轮提示，普通历史按新增量和剩余预算裁剪；若终态回执到达时拉取 `?includeReply=1` 失败，记录内部 `replySyncPending: true` 由后台 `GET /agent-rooms/remote-turns` 续追只读补拉而不重放 POST；补拉得到有效终态即使没有正文也会清除标记。接力上限恢复（`continue-limit`）在派发失败时保留溢出队列与 `pausedReason: 'relay-limit'`。驱动在接收前明确返回 `harness-session-lost` 时保留原会话记录，用户手动重试才会新开会话。
- 电脑列表向页面提供电脑名、状态、上次在线、版本、协议/界面模式、离线触达摘要与 Host 宣布的停止原因；待办可显示本人明确委托的远端回执。

**状态。** `online`、`connecting`、`offline`、`stopping` / `sleeping`（来自 `host-state`，到 `retryAfter` 前不算离线）、`revoked`（那台 Host 撤销或凭据过期，本地凭据随即删除）、`wrong-host`、`cert-error`、`cert-changed`、`outdated`（`health` 没有 hostId，不发凭据）。在线时按[目录事件流](STREAMING.md#桌面端的转发与流)更新，流可用时每 60 秒复核。无流时前台每 15 秒、后台每 60 秒复核；离线时从 15 秒退避到 5 分钟，`revoked` 不再看。

**等你处理。** 主进程用每台电脑的已认证快照（读 `?part=attention`，旧版 Host 不认识它，照旧给完整快照）、按 `notifications.cjs` 的 `attentionOf` 算出条目 `{ hostId, taskId, title, kind: 'approval' | 'question' | 'stuck', since }`。

- 标题去掉控制、格式（含双向覆盖）、行与段分隔符和默认可忽略字符，截到 80 个码点；每台最多最新 50 条，另有运行数（上限 100,000）。读不懂的快照被忽略；同一台电脑的读取一次一个。
- 条目只进这台 Mac 窗口的列表（`ComputerSummary.waiting` 与 `running`）；其他电脑的窗口拿到的列表没有这两项（主进程不发，preload 也删掉）。快照本身不交给任何页面。
- 看起来相同的电脑名（按 NFKC、去掉不可见字符并忽略大小写比较）都加 hostId 前 4 位；拉丁字母与有拉丁形近字的文字混写的名字总是加。
- 代价（接受并记录）：这台 Mac 页面里运行的代码能读到其他电脑等你处理的标题，所以这里只给标题与种类，不给消息、路径或审批参数；项目名只随下面「一个会话列表」的行给出。插件页面在隔离框里，拿不到 `latchShell`。

**一个会话列表、统一设置与跨电脑聚合。** 有其他已配对电脑时，这台 Mac 窗口的 Code 侧栏按「电脑 → 项目 → 分支」列出全部电脑（含当前没有会话的在线电脑）。这台 Mac 与其他电脑的组头相同：状态点、名字、「添加项目」、「新会话」与菜单，能做什么由那台电脑给这台设备的权限决定。点按只在舞台上切换，侧栏不动；⌘+点按或右键菜单在单独窗口打开。

- 设置打开时停在舞台上的那台电脑，盖在舞台上方，关闭后原样回到之前的位置。归 Host 的分区顶部可以改选电脑，每个分区只读写选中的那台；目标离线或权限不足时说明状态与诊断入口，绝不回落显示本机设置。
- 看板、通知中心、命令面板（⌘K）、我的 Agent 总览、定时任务（显示各自电脑的真实 `timezone`）与全部聊天聚合这台 Mac 与在线的其他电脑，并就地打开。看板只合并其他电脑的会话，不含它们的待办；那些待办从所属会话的页头打开，显示在那台电脑的舞台上。
- 行由主进程从每台电脑经它自己的连接读到的已认证快照算出（`notifications.cjs` 的 `sessionsOf`）：未归档、不属于我的 Agent 的会话，每页最多 60 条，按更新时间和 ID 排序，只留 `{ taskId, title, status: 'waiting' | 'running' | 'failed' | 'idle', boardGroup?, updatedAt, project?: { id, name }, mark? }`（`mark` 是它的 Harness 的图标名，按格式核对）；不留消息、文件夹、路径、参数或模型。只在内存，那台电脑撤销本设备时清除。目录摘要另包含非敏感的 `timezone` 与 `schedules`（仅名称、所属 Agent、开关、下次/上次运行状态，不含提示词与路径）。
- 列表在页面里拼起来：每台电脑的行只来自它自己的快照，一台电脑的任何内容都不发给另一台 Host，Host 上也不合并任何东西。其他电脑的行不进这台 Mac 的会话状态（不读详情、不进批量操作与未读）；行菜单与归档只作用于那一行所属的电脑。
- 行只进这台 Mac 的窗口（`ComputerSummary.sessions`），其他电脑的窗口拿不到（主进程不发，preload 也删掉）；preload 逐字段核对，一条不合格只丢那台电脑的行。`open` 的 `taskId` 接受主进程最近一次快照以及同权限下按需分页读取并累积（有界上限 2,000 条）的旧页会话 ID；超出缓存上限的更早历史会话可在在线且目录权限有效时经 `verifyTask` 按需向该电脑核对放行（读完响应体后二次复核权威身份未变化，且主进程校验导航序号未被更新点击抢占）；权限撤销、身份变更或目录失效时立即拒绝并清空缓存。
- 不在线的电脑保留上次读到的行，整组变灰并标「不是实时」，组头写「离线」，上次在线的时间在悬停里。
- 空项目也在目录里。已授权的本机主窗口页面能读取项目名、会话标题和状态。只有 `view` 和 `all` 同时满足时还可读助手、头像、群聊、派发数和回复时间。缩权、身份变更或撤销使旧页失效。缩权时舞台上打开着的私有会话随之关闭、不留内容，停在那台电脑的 Agent 页时回到它的 Code 并说明，之后「我的 Agent」通向这台 Mac 的。读取途中恰逢权限变化（`device-scope-changed`）时立刻重读一次，不当作离线。命令面板的「搜索其他电脑」只筛选内存里的目录。

**在哪台电脑上开始。** 这台 Mac 的桌面开始页在项目前常驻「电脑」选择（列表底部带「添加电脑…」，打开「设置 › 电脑」）；其他电脑的单独窗口只列这台 Mac 与它自己，有别的可选时才出现。不在线的电脑列出但不可选。主窗口里换电脑时文字随人过去，接在那台电脑的新会话草稿之后，从不写进已打开的会话；附件已上传到原来的 Host，不带走并给出提示。单独窗口与版本不同的电脑经 `start(hostId, draftText?)` 打开，文字上限 64,000 字，原窗口的草稿保留。新建 Agent 表单在顶部同样提供电脑选择，直接在目标电脑上创建。

**助手的工作电脑。** 助手可以把手动委托交给另一台已配对电脑上的一个具体助手。新建助手时直接在目标电脑上创建，所以不再产生新的绑定；已有绑定在它的资料里查看，也在那里改选或改回本机。设置由来源 Host 保存，只含目标 hostId 和助手 ID。改选时桌面主进程核对来源窗口和真实点击，经目标电脑自己的已认证连接读取可运行的助手，在原生菜单里选择；页面只收到选定的一对 ID。菜单也能在那台电脑上打开「新建助手」，创建后回来选定。

打开工作电脑时重新核对目标 Host 身份、可见数据范围、运行权限，以及目标助手仍存在、可用且没有再指定另一台工作电脑。目标助手在舞台上就地打开，人在它自己的对话里发送消息。这次导航不带消息、项目、模型、凭据或记忆；原有会话和记忆留在原 Host，已启用的本地定时暂停，进行中的一轮可以结算。变更工作电脑时先将暂停和撤销的定时授权写到磁盘，再保存助手的新目标；原请求的回执、未通过的修改不会暂停后来重新启用的定时。改回本机后可手动重启定时。未配对、离线、权限变化或版本不支持时显示原因。浏览器只连当前来源，不能跨电脑打开。

**从本机待办委托。** 在 Mac 桌面端的待办讨论里，人可以用 `@` 选择已绑定工作电脑的助手入口。系统对话框显示电脑、目标助手和这次输入的全文。确认后，本机 Host 把待办标为私有，保存发言、固定目标及投递标识。桌面主进程经该电脑已配对的 HTTPS 连接，把这一句作为人的投递送给目标 Host 的助手。待办标题、历史、文件、记忆和模型配置均留在各自的 Host。目标助手使用自己的 Harness、模型、工作目录与权限，审批在目标电脑的会话里处理。

来源 Host 的专用接口只接受本机桌面登记，要求完整数据范围、查看和运行权限。创建时核对助手当前绑定，绑定变化后，旧发言仍可查原目标的结果。每次发送或重试前复核绑定，并固定目标端的设备登记。桌面渲染进程只能调用受限的委托操作。目标 Host 宣布 `agentDelivery` 能力后，桌面才可发送（不为旧 Host 降级）；`POST /agent-deliveries?receipt=reference` 使用同一投递标识，`GET /agent-deliveries/by-request/:requestId` 只查该设备发出的人的投递。投递没有来源 Agent，目标电脑不需要任何别的 Agent；改动前经目标电脑「通用」发出、仍在途的委托也由同一查询找到，用同一标识重试时按原请求核对，不重复执行。两者只返回投递证据与结果引用。原待办保存进度和会话、消息标识；点「查看结果」时就地打开目标电脑上的那一轮，返回后本机待办仍在原处，便于继续追问。离线、送达未确认与执行失败分别显示；刷新仅读取原登记下的对应回执。手动重试在七天内复用原标识；删除目标聊天时，目标 Host 清除正文，保留七天的请求哈希，防止已执行的委托被再次执行。

**委托的后台跟进。** 没有打开待办页时，桌面主进程也跟进已交出的委托（[work-delegations.cjs](../apps/desktop/src/work-delegations.cjs) 的 `followDelegations`）：每 30 秒问本机 Host 一次 `GET /link/api/work/remote-posts`，Host 只答这台设备在未关闭、它看得到的待办里、工作电脑还可能改变的委托（状态为结果未知、运行中或等审批）的 `{ itemId, postId }`，私有待办只给完整数据范围；每轮至多 20 条，每条按「刷新」同样经原登记读回执并记回本机 Host。它只读和记录，不发送、不重试，写入仍要人亲手按。Host 的通知据此在这台电脑上说「等你审批」「已完成」或「执行失败」（通知中心与系统通知；事件按发言区分，`rwa:`、`rwd:`、`rwf:`，同一回执再读不重复提醒，Host 启动时已有的状态不算新消息）；这类通知没有本机会话，带待办 ID，点开打开那条待办。

**移除。** 能以原身份连上时先 `DELETE /devices/current` 撤销这台设备；然后删除凭据文件、列表记录与分区存储，并关闭这个分区里的所有窗口。不在列表中的 `Partitions/latch-host-*` 在下次启动时删除。

**更新与确认。** 桌面端可更新这台 Mac 的 Host 及经桌面端安装、本人确认更新的 Linux Host。仅经 HTTPS 连接的电脑，重启、插件与模型密钥由那台电脑管理。SSH 托管电脑可经主进程 SSH 控制面在界面内浏览/克隆远端项目、启用官方 Harness 预设、添加只写模型服务及启停远端 Host；HTTP 数据面不扩权，本机确认仍留在各自的电脑上（Linux 上经 `latch confirm`）。

**iPhone/iPad。** 当前工作台的选择随本机加密登记保存，冷启动只恢复仍在登记列表中的电脑。地址簿刷新保留已有选择。选中的电脑保持完整工作台；其他电脑由核心的 `NativeListWatcher` 各开一个只读连接。每台按偏好串行尝试至多两个直连和两个中继候选，拨号总预算默认 18 秒，单条至多 6 秒。仅中继模式不试直连。

- 只发 `GET /link/api/native/revocation` 与 `GET /link/api/snapshot`：不开正文窗口、不读详情、不订阅 SSE、不发任何写入。
- 读到绑定那台电脑与本设备、由其 Root 签名的撤销证明时，清除资料、密钥与加密缓存，之后不再拨这个身份。
- 前台每 15 秒读一次，同时最多 3 个连接，更多时每 60 秒换下一批；连不上的按 15 秒起翻倍、最多 5 分钟退避；切到后台与锁定时全部关闭。
- 快照只留行字段并核对设备 ID：设备 ID 不是本设备时是「不是这台电脑」，不显示它的任何条目。每台最多最新 50 条，标题截到 80 个码点。
- 「其他电脑等你处理时通知」默认关，只在 App 在前台时发本地通知，正文不写会话标题。

## 多端同步

Host 约每 40ms 合并一次变化，把选中会话的状态推送给订阅它的连接；浏览器重连通过 HTTP 重新同步，不重放历史；断开 SSE 不取消任务。帧、增量与门禁见 [STREAMING.md](./STREAMING.md)。网页只读选中会话最新的整轮（`?history=tail`，流同形），更早的轮次按游标逐页读取（`GET /tasks/:id/history?before=`）；不选择加入的读者得到与以前相同的整份详情（[STREAMING.md](./STREAMING.md#分段读取历史)）。

**流量计数。** Host 在内存里按排入发送的整帧计算事件流字节数，另计快照和会话详情响应体。按连接记录最大帧、排空等待次数、关闭原因和关闭时的积压情况，断流时可能只有部分字节到达。同一份结果还有事件循环延迟、停顿的归因、响应用时、最大的会话、内存占用和超时的会话读取次数。只含数字、时间、枚举与会话 ID，重启清零。通过 `GET /traffic` 或 `pnpm latch traffic --json` 查看[流量计数](./STREAMING.md#流量计数)。

## HTTP API

接口根为 `/link/api`，是本项目的内部协议，不承诺版本兼容。

**检查顺序。** Host 与来源检查 → 认证 → 权限 → 入口规则 → 本机确认（只有少数操作）→ 审计 → 执行。排队或等待确认的请求在执行前按设备当前记录重新检查。中继测试同样先记严格的 `native.relay.test` 摘要审计，再解析地址与登记测试路由；CLI 移除或关闭中继在审计打开或写入失败时仍完成收紧并报告失败。

**路由模块。** `handleApi` 按 `routes/index.ts` 的次序在四处询问模块：

1. 任何路由之前的连接检查（文件传输连接只取它的文件，被撤销的手机只能读撤销通知，配对连接只能登记）。
2. 健康检查与运行状态路由之后、认证之前：无需凭据的路由（登记、凭据续期）。
3. 认证之后、拒绝匿名 `host.sock` 调用之前：原生连接的验证窗口。
4. 所有检查之后、`server.ts` 自己的路由之前。

每个路由的入口、权限与限速检查在它所在的模块中，`apps/host/test/route-guards.test.ts` 逐个核对。

**匿名的 `host.sock`。** 没有凭据的 `host.sock` 连接以匿名命令行身份审计，只能调用健康检查、`host-info`、运行状态报告、登记，以及 `server.ts` 的 `ANONYMOUS_UNIX` 列出的路由（下表标「或匿名」）。

**错误与上限。** 错误体为 `{ error, message, ...details }`；429 同时带 `retry-after` 响应头，输入校验失败为 400 `invalid-input`。创建与输入的 `requestId` 必须是 UUID，prompt 去除首尾空白后最多 16,000 字符。请求体上限：创建会话与输入 256 KiB（`TASK_BODY_LIMIT`），模型服务、Agent 定义与添加文件夹 128 KiB（`CONFIG_BODY_LIMIT`），`jsonBody` 的默认值 32 KiB。

下表的路径省略 `/link/api`。「本机」指 `host.sock` 上的已登记设备（桌面端）。请求体与字段以所列模块和文档为准。

**连接与设备**（`server.ts`、`routes/devices.ts`、`routes/native.ts`）

| 路径 | 谁可调用 | 说明 |
| --- | --- | --- |
| `GET /health` | 无 | `{ ok, hostId, runtime? }`；hostId 与 `runtime`（`platform`、`headless`、`presenceBackend`）公开 |
| `GET /host-info`、`POST /host/state` | 无，仅 `host.sock` | Host 实例信息（含 `runtime` 与 `terminals`）；运行状态报告（见「Host 的生命周期」） |
| `GET /native/relay-files` | 本机 `admin` | 列出本 Mac 已发现、尚未接入的中继配置。页面只收到名称、公开连接信息与是否包含注册令牌。文件位置和导入流程见 [RELAY](RELAY.md#在-mac-上添加)。 |
| `POST /host-proof` | 无，仅 HTTPS 入口，按对端地址限流 | 见「桌面端与其他电脑」 |
| `GET /enrollment-info`、`POST /enrollment-invitation`、`POST /enrollments`、`GET`/`DELETE /enrollments/:id`、`POST /enrollments/:id/prepare`、`POST /enrollments/:id/complete` | 无（同一入口与来源；完成需设备签名） | 设备登记。新设备的名称与一台未移除的设备相同时，Host 加「 (2)」等序号再交给系统确认表单 |
| `POST /login`、`POST /pair` | — | 410 `login-removed` |
| `POST /credentials/challenge`、`POST /credentials/renew` | 设备（含待续期） | 凭据续期 |
| `PATCH`/`DELETE /devices/current` | `view` | 重命名、撤销本设备 |
| `GET /devices`、`DELETE /devices/:id` | `admin` 或匿名 | 设备列表、撤销；撤销当前设备用 `/devices/current` |
| `PATCH /devices/:id` | `admin`；授予权限或扩大数据范围需本机与本机确认 | 调整权限与数据范围 |
| `PATCH /devices/:id/name`、`GET /enrollments` | 本机 `admin` | 重命名任一设备；仍在等待的登记 |
| `POST /pairings` | 本机 `admin` 或匿名 | 配对邀请 `{ scopes?, target?, publicKey? }`；`target: 'tls'` 未配置 HTTPS 入口时 409 `tls-not-configured`，`target: 'ssh'` 同时签发回环与（如已配置）HTTPS 邀请并可绑定 `publicKey` 预批准（L3 活跃时 409 `presence-blocked`）。桌面端只由主进程调用 |
| `GET /presence/pending`、`POST /presence/decide` | 仅 `host.sock` 匿名命令行（带设备凭据的请求 403 `cli-only`，其他入口 404） | Linux 命令行本机确认（`latch confirm`）读取当前待确认预览与按 `nonce` + `previewHash` 提交批准或拒绝 |
| `/cli/fs/browse`、`/cli/projects…`、`/cli/harnesses…`、`/cli/providers…` | `routes/cli-admin.ts`；仅 `host.sock` 匿名命令行（设备凭据 403 `cli-only`，其他入口 404） | 在线 CLI 与 SSH 控制面使用：浏览目录（含 R1–R10 规则与项目归属标记）、增删/克隆项目、启停官方 Harness 预设、增删模型服务及设置只写密钥（`expectedOrigin` 按 `originOf` 校验）；所有扩权写入在活跃 L3 会话期间返回 409 `presence-blocked`，先审计再落盘，不返回密钥 |
| `GET /native/info`、`/native/pairings…`、`/native/relays…`（含 `PATCH /native/relays/:id` 停用与启用、`POST /native/relays/:id/test` 测试）、`/native/relay-requests/:id`、`POST /native/relay-setup-terminal`、`PUT /native/official-relay`、`DELETE /native/directory` | 本机 `admin`（`GET /native/info`：任何 `admin` 设备，或本机匿名；测试：本机 `admin` 或本机匿名；`relay-setup-terminal`：另需 `run` 与数据范围 `all`）；添加中继需本机确认 | 手机配对二维码、设置 › 连接转发（[RELAY.md](RELAY.md)）。签发二维码要先打开局域网入口：没有网络时 409 `native-no-lan`；入口在 iPhone 的数据线热点上时回执带 `cable: true`（[RELAY.md](RELAY.md#同一网络怎样判断)）；桌面端配对在完全访问会话运行期间可继续并在系统确认单附带 L3 警告，匿名/未受邀登记仍返回 409 `presence-blocked` |
| `/native/pairing`、`/native/verification…`、`/native/revocation…`、`/native/address-book`、`/native/proximity`、`/native/bulk`、`/native/bulk-upload` | 原生连接上的设备 | 手机 App 的验证窗口、撤销通知、地址簿、文件传输与附件上传 |
| `GET`/`DELETE /confirmations/:id` | 发起确认的设备 | 查询或取消本机确认 |
| `GET /audit/head`、`GET /audit/hash?seq=` | `view` | 审计检查点 |
| `GET /audit/records`、`GET /data`、`POST /data/sizes` | `admin` 与数据范围 `all` | 审计记录、数据目录与保留、统计大小（[数据、保留与导出](#数据保留与导出)） |
| `POST /data/export`、`GET /data/export/:id`、`POST /data/export/:id/cancel` | `admin`、`all`，本机桌面端，主进程签名 | 导出全部 |
| `GET /data/agent-folders`、`DELETE /data/agent-folders/:key`、`POST …/:key/export` | `admin`、`all`；导出另需本机桌面端、主进程签名 | 已删除 Agent 的文件夹 |

**会话**（`server.ts`、`session-routes.ts`）

| 路径 | 谁可调用 | 说明 |
| --- | --- | --- |
| `GET /snapshot`、`GET /events?sessionId=`、`GET /tasks/:id` | `view` | 状态、事件流、详情；`GET /snapshot?part=attention` 只给桌面端主进程要读的部分（会话、审批、通知、Agent 与定时、Host 与设备、`catalog` 只留 `features` 与项目的 ID 和名字），检查与完整快照相同，不认识的 `part` 400 `snapshot-part-invalid`；同一时刻的快照共用一次会话列表，期间只有个别会话变化时重读这几个会话的列表项 |
| `GET /tasks/:id/history?before=` | `view` | 游标之前的整轮历史，至多 40 轮或约 2 MiB；权限、私有会话与数据范围投影同详情（[STREAMING.md](./STREAMING.md#分段读取历史)） |
| `POST /tasks` | `run` | 带 `pluginCreation` 仅限本机管理端、完整数据范围和显式支持的 Harness，Host 绑定专用目录及创作归属（[插件开发](PLUGIN-DEVELOPMENT.md#创造模式与插件市场)）；L3 写启动审计，不弹确认；带 `via` 时是插件页面开始会话（[APP-PAGES.md](APP-PAGES.md#会话)）；`startMode` 只在人亲手开的会话里采用，且要 Host 自己读回同一档（[HARNESSES](HARNESSES.md#起始档)） |
| `POST /tasks/:id/prompt` | `run` | L3 会话也可以从任何设备输入；`queue: true` 见「排队输入」 |
| `PATCH`/`DELETE /tasks/:id`、`POST /tasks/batch` | `run` | 重命名、置顶、归档、标签、优先级（`high`、`mid`、`low`）、删除；私有会话另需 `all`；批处理见「会话搜索与批处理」 |
| `POST /tasks/:id/attend` | `opened`：`view`；`checked`：`run`；私有会话另需 `all` | 看板记号，见「看板的组」 |
| `POST /tasks/:id/cancel`、`…/stop-subagent`、`…/keep-waiting`、`…/computer-stop` | `view` | 取消；停止一个子 Agent（[HARNESSES.md](./HARNESSES.md#子-agent)）；推迟沉默提示（[STREAMING.md](./STREAMING.md#运行的真实状态)）；结束这个会话的「操控这台 Mac」（[MCP.md](./MCP.md#操控这台-mac)） |
| `POST /approvals/:id` | 拒绝 `view`；允许 R1 `approve:standard`；允许 R2 `approve:elevated`；允许 L3 询问 `run` | 见「审批与取消」 |
| `POST /tasks/:id/config`、`GET /tasks/:id/config-requests/:requestId`、`POST …/check` | 修改与核对 `run`（Latch 内置放宽档位另要该档代答的批准权限）；查询为原设备的 `view` | 见「会话配置修改回执」 |
| `PUT /tasks/:id/queue`、`GET`/`PATCH`/`DELETE …/queue/:itemId`、`POST …/send`、`POST …/steer` | `run`，读编辑内容还需 `view` | 见「排队输入」 |
| `GET /agent-dispatch/options` | `view`、`run`、`all` | 当前可用的派发配置 |
| `POST /tasks/:id/questions/:questionId/answer` | `run` | 见「Agent 提问」 |
| `POST /search` | `view` | 见「会话搜索与批处理」 |
| `GET /prompts`；`PUT`/`DELETE /prompts/:id` | 读 `view`；写 `admin` | 见「提示模板」 |
| `GET /workspaces/:id/branches`、`POST …/branches/switch` | 列表 `view`，切换 `run`；都要数据范围 `files` | 项目文件夹的本地分支与切换（见「Git 与工作树」） |
| `GET /workspaces/:id/folder-branches` | `view` 与数据范围 `files` 或 `all` | 项目当前各文件夹的分支，按项目中的顺序返回 |
| `GET /tasks/:id/worktree`、`GET /tasks/:id/worktrees`、`POST …/worktree[s]/remove`、`GET /workspaces/:id/worktree`、`/workspaces/:id/worktrees…`、`POST /workspaces/:id/worktrees/cleanup`、`GET`/`PUT /worktree-cleanup-policy` | 读策略 `view`，其余 `run`；清单、移除与批量清理另需数据范围 `files`，私有会话的工作树只给 `all` | 工作树与多仓工作树组释放治理（见「Git 与工作树」） |

**按领域分出的路由**

| 路径 | 模块 | 谁可调用 | 文档 |
| --- | --- | --- | --- |
| `/tasks/:id/files/…`、`/workspaces/:id/files/…`、`/files/:handle…` | `files/index.ts` | 读 `view`；枚举与搜索另需数据范围 `files`；编辑 `run` + `files`；`POST /files/:handle/local` 只在本机 | 「会话文件」、「改动与文件编辑」 |
| `/attachments…` | `attachment-routes.ts` | 读 `view`，上传与绑定 `run` | 「附件」 |
| `/tasks/:id/changes…`、`/tasks/:id/turns/:turnId/(undo\|redo)`、`/tasks/:id/review-notes…` | `routes/changes.ts`、`routes/review-notes.ts` | 读 `view`；撤销、恢复与行级反馈的写入 `run`；都要数据范围 `files`；丢弃全部未提交的改动只在 `host.sock` | 「改动与文件编辑」 |
| `/tasks/:id/reviews…` | `routes/session-reviews.ts` | 列表与停止 `view`，启动与转交 `run`；私有原会话或选个人 Agent 作审查方另需数据范围 `all` | 「团队与交接」 |
| `/tasks/:id/git…`、`/workbench/delivery` | `routes/git.ts` | 读 `view`，写 `run`；状态、暂存、检查日志与历史另需数据范围 `files`，私有会话另需 `all` | 「Git 与工作树」 |
| `/tasks/:id/terminals…`、`/workspaces/:id/terminals…` | `routes/terminal.ts` | 只在 `host.sock`；`run` + 数据范围 `all` | 「终端」 |
| `/browser-provider/…`、`/tasks/:id/browser-tabs` | `routes/browser.ts` | 提供者：经 `host.sock` 登记的设备在 `host.sock` 上，`admin`；标签列表 `view`，要能读这个会话 | 「设备与浏览器」 |
| `/simulators…` | `routes/simulators.ts` | 只在 `host.sock`；`run` + 数据范围 `all` | 「设备与浏览器」 |
| `/handoffs…` | `routes/handoffs.ts` | 读 `view`，写 `run`；都要能读相关会话 | 「团队与交接」 |
| `/work/items…` | `routes/work-items.ts` | 读 `view`，写 `run`；私有待办只给数据范围 `all` | 「待办」 |
| `/work/proposals…` | `routes/work-proposals.ts` | 读 `view`，写 `run`；私有提议只给数据范围 `all` | 「Agent 的提议」 |
| `POST /teams`、`POST /tasks/:id/team`、`/teams/:id…` | `routes/teams.ts`、`routes/team-rounds.ts`、`routes/team-ops.ts` | 读 `view`；创建、开始、结束（`/stop`）、删除已结算记录（`DELETE /teams/:id`，按 `(deviceId, requestId)` 幂等，仅删除团队记录、保留成员会话与文件，记 `team.deleted`，进行中拒 409 `team-still-open`）、再派一轮（`/rounds`）、派活开关、互通说明开关与验收要求（`PATCH /teams/:id`，各字段分别生效）、全部停下与继续（`/hold`、`/resume`）、加成员与单成员操作（`/members…`：`stop`、`continue`、`steer`、`release`、`start-now`）均需 `run`；开始与加成员可带 `after`，开始可带 `maxRunning`；团队私有时只给数据范围 `all`，其他设备 404 `team-not-found` | 「团队与交接」 |
| `/work/items/:id/posts` | `routes/work-threads.ts` | 读 `view`，写 `run`；对 Agent 另需数据范围 `all` | 「待办的讨论」 |
| `GET /work/remote-posts` | `routes/work-threads.ts` | 本机桌面登记，`view`，完整数据范围与运行权限（同委托的专用接口） | 「委托的后台跟进」 |
| `/history/…` | `routes/history.ts` | `run` + 数据范围 `all` | [HARNESSES.md](HARNESSES.md#接入已有会话) |
| `/custom-agents…` | `routes/agents.ts` | 读 `view`，写 `run`；都要数据范围 `all` | 「我的 Agent 与定时」 |
| `/automations…` | `routes/automations.ts` | 读 `view`，写 `run`；都要数据范围 `all` | 「我的 Agent 与定时」 |
| `GET /github/status` | `server.ts`、`github-read.ts` | 与 `/custom-agents…` 相同；只答主机与账号 | 「我的 Agent 与定时」 |
| `GET /github/wakes` | `server.ts`、`github-wakes.ts` | 与 `/custom-agents…` 相同；只答读不到的仓库与没有叫醒的原因码 | 「事件叫醒」 |
| `/apps/:pluginId/…`、`/app-modules/…` | `routes/apps.ts` | 读 `view`，写 `run`；本插件的方法按其 `access`，选项、状态、服务与登录同人自己的路由；先核对页面的修订与能力 | [APP-PAGES.md](APP-PAGES.md) |
| `/ui-modules/:panelId/:sha256.mjs`、`/tasks/:id/ui-panels/:panelId` | `server.ts` | `view` | [PLUGIN-DEVELOPMENT.md](./PLUGIN-DEVELOPMENT.md) |
| `/plugin-packages…` | `plugin-package-routes.ts` | 本机、管理与完整数据范围；保存 npm 新源经本机确认；更新绑定来源、安装身份与草稿基版，只写草稿；Host 审阅并核对应用的修订和权限 | [PLUGIN-DEVELOPMENT.md](./PLUGIN-DEVELOPMENT.md#应用内的自定义插件资产) |
| `/mcp/servers…`、`/mcp/import` | `routes/mcp.ts` | 读 `view`；其余本机 `admin`，新增与放宽经本机确认 | [MCP.md](./MCP.md) |
| `/usage`、`/model-usage`、`/model-spend`、`/model-prices`、`/model-budgets` | `model-usage-routes.ts` | 读 `view`，写 `admin`；Agent 预算另需 `all` | 「模型网关」 |
| `/customization…` | `routes/customization.ts` | 读 `view` 或匿名；写 `admin`；重置 `admin` 或匿名 | [CUSTOMIZATION.md](CUSTOMIZATION.md) |
| `/harnesses/:id/(login-status\|login-terminal\|logout)` | `routes/agent-login.ts` | `run`；打开终端只在本机 | [HARNESSES.md](./HARNESSES.md#登录) |
| `/host/update-window…` | `server.ts`、`update-window.ts` | 本机 `run` | 「桌面端更新与通知」 |

桌面市场是可停用的工作区插件。Host 目录只声明当前启用的发行版页面，客户端匹配随版本提供的实现；市场没有自己的设备凭据。下载与应用仍由 Host 的资产管理路由授权。[工作区页面](PLUGIN-DEVELOPMENT.md#桌面市场的工作区页面)

外部来源的查找和预览各发一枚绑定设备的短期选择标记。暂存重读 Git 仓库的固定提交或本机选定位置，并核对预览的完整资产摘要。原设备用同一请求号和内容参数重试时，等待同一次重读和保存，或读回已保存的回执，即使标记过期也能结算。外部来源与本机路径只在资产管理接口可见，审计只记录修改摘要。SSH 地址的仓库由你的 `ssh` 读取：你的密钥、agent 与 `~/.ssh/config`，不经 Host 的出站策略，只在本机管理端按下时；Git 本身仍不加载你的配置。[外部来源](PLUGIN-DEVELOPMENT.md#从-git-仓库或本机添加插件)

**配置**（`server.ts`）

| 路径 | 谁可调用 | 说明 |
| --- | --- | --- |
| `GET`/`POST /providers`、`PUT`/`DELETE /providers/:id`、`GET`/`PUT /provider` | `admin`；填写密钥另需 `secrets` 且只在本机；确认地址只在本机，经本机确认 | 模型服务，不返回密钥 |
| `POST /provider-origins` | 本机 `admin` | 保存服务之前确认一个地址 |
| `GET /harness-offers` | `admin` | 插件提供的 Harness、命令在这台 Host 的 PATH 上是否找到、已添加的定义；从提供添加（`POST /agents` 的 `offer`）只在本机（[PLUGIN-DEVELOPMENT](./PLUGIN-DEVELOPMENT.md#提供-harness)） |
| `GET /model-service-offers` | `admin` | 插件提供的本机模型服务、此刻的状态与地址、已添加的服务；从提供添加（`POST /providers` 的 `offer`）只在本机 |
| `GET`/`POST /providers/additions/:requestId` | 本机 `admin` | 新增服务的回执与核对（见「Host 的生命周期」） |
| `POST /providers/:id/models`、`POST /provider-checks` | `admin` | 经出站策略获取模型列表、检测连接；用已保存的密钥时只发往已确认的地址 |
| `GET`/`POST /agents`、`PUT`/`DELETE /agents/:id` | `admin`；新增与改命令、参数、变量要本机与本机确认 | ACP Agent 定义；额外账号仅在创建时绑定配置目录并确认，设备只收到账号标记；环境变量只返回名称。同一配置目录与预设已绑定时，本机创建请求的 409 带 `agentId`，供核对读取不到的保存结果。添加 Codex 或 Claude Agent 账号时 `sessions` 必填（`shared` / `separate`）；`managedAccount` 由 Host 新建目录，`DELETE /agents/:id?directory=remove` 一并删除它（[HARNESSES](./HARNESSES.md#同一个-harness-的多个账号)） |
| `POST /agents/:id/probe` | `admin` 与 `run` | 检测一个 Agent 定义 |
| `POST /agents/:id/commands` | `view` | 读取 Harness 的命令目录 |
| `GET /extensions` | `admin` | 每个外部 Harness 最新一份普通会话报告的命令、技能与可用的插件短名（[HARNESSES.md](./HARNESSES.md#扩展)） |
| `POST /agents/:id/catalogue`、`POST /agents/:id/mcp`、`PUT /agents/:id/models` | `run` | 不开始会话读取模型与选项、Harness 自己的 MCP；保存自己填写的模型 ID（[HARNESSES.md](./HARNESSES.md#开始前的选项)） |
| `POST /quota/refresh` | `run` | 有人看「额度」时在后台读已绑定 Harness 缺失或过时的额度，不起模型轮次，立即回答 `asked`（[HARNESSES.md](./HARNESSES.md#额度)） |
| `POST /agents/:id/quota/reset`、`GET /agents/:id/quota/resets/:requestId` | `run`；回执查询需原设备 `view` | 核销 Harness 订阅重置卡并重读额度，写 `agent.quota.reset` 审计；以 `requestId` 在 `harnesses/quota-resets.json` 持久回执保持幂等（[HARNESSES.md](./HARNESSES.md#额度)） |
| `GET /workspaces` | `view` | 项目列表，含文件夹与不可用原因 |
| `POST /folder-grants`、`POST /workspaces`、`POST /workspaces/:id/folders` | 本机 `admin`；后两者另需签名 | 见「谁能添加」 |
| `POST /workspaces/clone`、`GET /workspaces/clone/:id`、`POST …/clone/:id/cancel` | 本机 `admin`；开始另需签名 | 克隆成新项目（见「Git 与工作树」） |
| `PATCH /workspaces/:id`、`DELETE /workspaces/:id`、`DELETE /workspaces/:id/folders/:folderId` | `admin` | 重命名、图标、文件夹顺序；移除项目或文件夹（文件不删除） |
| `GET /plugins`、`POST /plugins/:id`、`PUT /preferences` | `admin` | 插件列表与启停、新会话默认值；`pinned` 及其之后的 Harness 与模型只能经 `host.sock` 修改 |
| `GET`/`PUT /plugins/:id/settings` | `admin`；`secret` 与 `path` 字段只经 `host.sock` | 插件声明的设置（见「插件设置」） |
| `GET /plugins/:id/services`、`GET …/services/:sid/logs`、`POST …/services/:sid/restart`、`POST …/services/:sid/port` | `admin`；日志另需数据范围 `all`；重启与换端口只经 `host.sock` | 插件托管服务（见「插件托管服务」） |
| `GET`/`PUT /plugins/:id/tool-trust` | `admin`；放宽需经 `host.sock` 与本机确认，收紧与重置任意 `admin` 可执行 | 第三方插件工具的审批权限（`ask`/`session`/`auto`，见「第三方插件工具权限」） |
| `GET`/`PATCH /policy` | 设备；修改 `admin`，加入出站地址需本机与本机确认 | 安全策略及其哈希；放宽只有 `hostEgressAllow` 一项 |
| `GET /traffic` | `admin` 或匿名 | 流量计数 |
| `POST /diagnostics` | 本机 `admin` 或匿名 | 见「会话文件」的诊断导出 |

`/link/` 下的静态页面在所有入口上无需认证（Host 与来源检查照常）。不是页面的地址返回 404 的普通 HTML 页面，不回显请求的路径，不运行脚本（`apps/host/src/not-found.ts`）；`/link/api/` 下的路径仍返回 JSON 错误。

## 兼容标识

为兼容已有数据，改名必须附带迁移。根包与它的 Vitest 项目名为 `latch`，浏览器存储键的前缀为 `latch.`，页面 SDK 为 `@latch-code/app-sdk`；它们的旧名 `harness-link`、`harness-link.` 与 `@latch/app-sdk` 仍被识别：

- **程序目录。** `findCodeRoot` 认根包名 `latch`，也认旧名 `harness-link`，程序目录保护照常生效。
- **插件 SDK。** 入口写作 `latch/plugin-sdk` 与 `latch/harness-sdk`；以旧目录名 `harness-link` 安装本包的插件写 `harness-link/…`，同样可以编译（`tests/plugin-sdk.test.ts`）。
- **页面 SDK。** npm scope 改为 `@latch-code` 之前写的页面与构建的产物导入 `@latch/app-sdk`。Host 的页面构建接受这个旧名，类型检查给它同样的声明（含页面自己的扩充），框里的运行时用两个名字放同一个对象（`APP_SDK_MODULES`，`apps/host/test/app-build.test.ts`、`e2e/app-pages.e2e.ts`）。
- **浏览器存储。** `apps/web/src/core/storageKeys.ts` 的 `readStorage` 在新键没有值、旧键有值时，把值复制到新键并删除旧键；新键已有值时以新键为准，旧键不动。Host 尚未确认的提交保留原 `requestId`。

以下名称保持不变：`/link/` 路径前缀（已配对的手机与书签使用它）、数据目录布局（含 `.runtime`）、模型服务 ID `openai-compatible`。Cookie `harness_link` 只用于识别需要重新确认的浏览器。Cordis 固定在 `4.0.0-rc.12`，升级前需回归插件生命周期。

Latch 不再提供个人助手、助手群聊与它们的定时任务，数据不删除也不迁移：

- **会话。** 这些会话在 `TaskSummary.personal` 上带着归属，算作私有，只对数据范围为 `all` 的设备开放，列表里照常出现，打开只能查看：写操作都回答 409 `session-read-only`；分叉出的新会话同样私有。新建会话带 `assistantId` 回答 409 `assistant-removed`；iPhone 把这类未确认的提交与写到 `/link/api/personal/` 的提交直接从待确认的写入里删除。
- **审计。** 审计动作表保留 `personal.changed`（`apps/host/src/audit-actions/personal.ts`），否则带这一行的审计链在启动时校验失败，Host 不能启动。
- **数据目录。** `personal` 仍在 `PRIVATE_ENTRIES` 中；`policy.json` 的 strict schema 不变。

数据目录里还可能有三个 Latch 不再使用的标识，照样能读，启动时不改写任何文件：

- **模型服务的协议 `gemini`**（`RETIRED_PROVIDER_KINDS`）。`providers.json` 里这样的服务原样读回、原样写回；它不注册 Provider，`unusableProviders` 以 `unsupported` 列出。给它开会话、改它或读它的模型列表返回 409 `provider-unsupported`，没有请求发往它的地址；只能移除，密钥随之删除。指向它的「出错时改用」与默认模型按已不在的服务处理。设备提交这个协议一律 400。
- **Harness 预设 `gemini`**（`RETIRED_AGENT_PRESETS`）。`settings.json` 里带这个 `presetId` 的定义保留，Driver 照常挂载以便读取它的会话：会话可以看、可以删，新开或继续返回 409（`harness-retired`），命令不被查找也不被启动，也不按命令名套用别的预设。绑定它的 Agent 与定时任务同样不运行，不换用其他 Harness 或模型。
- **会话路由的协议 `gemini`**。ACP 存储里保存过的路由照样读回；继续这样的会话时在打开路由处被拒绝（409 `model-route-unsupported`），网关不为它签发凭据。

回归用例在 `apps/host/test/retired-data.test.ts` 与 `apps/host/test/model-gateway.test.ts`。

## 尚未实现

| 项目 | 原因 |
| --- | --- |
| `host.sock` 对端进程身份检查、按会话标记识别进程 | 需要签名的原生扩展 |
| 浏览器里的多台电脑、桌面端经原生链路或中继连接其他电脑（直连与中继竞速）、跨电脑会话 | 不提供或尚未实现：浏览器保持严格同源；桌面端走运营者证书的 HTTPS 或托管 SSH 隧道，还没有接入 link-client |
| 回环请求的额外绑定值或设备签名 | 未实现（见「不防御的情况」） |
| Linux（polkit 图形弹窗）与 Windows（Windows Hello）系统级弹窗确认 | 未实现；Linux 提供交互终端 `latch confirm` 命令行本机确认与 SSH 单步密钥绑定配对，Windows 尚无本机确认 |
| 在 macOS 以外从桌面端打开浏览器 | 未实现；改用 `pnpm latch device invite --loopback` |
| 独立系统用户的操作员委托确认（`policy.json` 的 `operators`） | 未实现，`policy.json` 的 `operators` 被忽略；Linux 服务器建议用独立系统用户运行 Host，并在 SSH 终端用 `latch confirm` 完成确认 |
| 正式安装包 | 本机 ARM64 Latch.app 使用 ad-hoc 签名；`--release` 的 Developer ID 签名与公证路径尚未实际运行，发布下载尚未提供，登录项只登记应用包 |
| asar 完整性、桌面设备的 Secure Enclave 密钥 | 打包已验证 RunAsNode、NodeOptions 和 NodeCliInspect 关闭。发行包的 asar 校验与桌面硬件密钥仍待实现 |
| 系统 Keychain 保存 Host 身份与密钥 | 需要签名的 Host 程序；目前为数据目录内的 0600 文件 |
| 远程客户端的公钥固定、仅 mTLS 入口、证书自动申请与续期、可信反向代理配置 | 未实现；证书由运营者提供并续期（文件更新后 Host 自动重新加载）；从不读取代理请求头 |
| 操作系统沙箱、Agent 出站代理、项目配置中和、托管安装 | 未实现；因此每个 ACP 与插件 Harness 会话都是 L3 |
| Standard 的 L0 / L2 级别 | 未实现；Standard 固定为 L1，L0–L3 是 `policy.json` 中 `unattended.maxLevel` 的取值（默认 L3，允许用户添加的外部 Harness 运行定时与插件触发；可随时收紧回 L1，收紧后再调回 L3 需本机确认）：低于 L1 时定时任务不能开启或运行。会话的权限档位（[PLUGIN-DEVELOPMENT.md](./PLUGIN-DEVELOPMENT.md#权限档位)）不改级别：无人值守的运行最多按「先问你」回答 |
| `write_file` 基于原内容哈希的并发检查 | 未实现 |
| 自动批准规则 | 未实现；`unattended.allowAutoApproveRules` 只保存。无人值守运行检查 `unattended.maxLevel` 与 `pauseAfterIdleDays`，在每个审批处停下，超过 `approvalTtlHours.standard` 或 `approvalTtlHours.acp` 后取消 |
| 在其他设备上对会话文件做本机动作（访达、快速查看、默认应用、编辑器） | 不提供：这些动作只在 `host.sock` 上进行 |
| Windows 上用默认应用打开 | 未实现；还没有核对 Windows 的文件关联 |
| 阻止 `policy.json` / `settings.json` 的带外修改 | 只检测并审计，不阻止 |
| 审计与操作在同一事务中提交 | 目前为「先审计再执行」的 JSONL；执行失败时尽力补记 `action.failed` |
| 降级导出 | 未实现；回退需要自行恢复升级前的备份 |
| 从手机、其他电脑或本机浏览器选择新的 Host 文件夹并加入项目 | 加入文件夹会授予访问权限，只能在 Host 所在电脑上进行。手机可在已有权限和有效验证窗口内浏览会话已获准的文件夹 |
| 跟随移动或改名的文件夹，运行中会话的文件夹变化 | 未实现；Latch 不是 App Sandbox 构建，Electron 只为 Mac App Store 构建创建安全范围书签 |
| 按设备或文件夹的项目授权、只读文件夹、按文件夹的 Standard 风险级别 | 未实现；设备权限对所有项目生效 |
| 官方中继 | 不提供；中继是运营者自己的 Linux 服务器或 Cloudflare 账户。见 [RELAY.md](RELAY.md) |
| 安装版里引导部署中继 | 未实现；`pnpm latch relay setup linux` 与 `pnpm latch relay setup cloudflare` 在 Mac 的源码目录运行（Linux 服务器本身无需拉取源码或安装开发环境；安装版 DMG 尚未附带两类部署包），安装版可直接添加导出的中继配置文件 |
| edge 中继的花费上限 | Latch 内未实现逐人预算。运营者可在 Cloudflare 分别设置账户级 Workers 与 Durable Objects 支出限额或账单提醒。见 [RELAY](RELAY.md#几个人共用一个-workers-中继) |
| 向公众开放登记的 edge 中继 | 未实现；需要另行实现用户预算与接合数限制 |
| edge 中继在 WebSocket 内对节点密钥的再一层加密 | 未实现；现在节点身份靠签名挑战，不绑定 TLS 会话，能为域名终止 TLS 的一方可实时转发并看到路由元数据（[RELAY.md](RELAY.md#中继协议的身份)） |
| 地址目录的公共入口与公共 App 分发 | 可用 Xcode 签名安装 iOS App，并使用[自己的 Linux 中继](RELAY.md)。运营者配置 APNs 后，已订阅的设备可收[后台提醒与实时活动](IOS-NOTIFICATIONS.md)。签名真机的送达仍待验收 |
| 一条消息在多个 Agent 之间依次回答 | 规则在 `apps/host/src/agent-relay.ts`，尚未接入任何路由 |

尚未在真机上验证：Host 进程遇到 macOS「隐私与安全性」（TCC）时的行为与提示、外接与网络卷上的「在访达中显示」、iCloud「桌面与文稿」文件夹的真实路径。

其他限制：外部 Harness 与 Standard 分别保存历史，会话不能在 Harness 之间迁移；运行中的任务不能迁移到其他电脑；网页的会话详情按整轮分段读取，打开时只读最新几轮，长会话另只挂载视野附近的轮次（见 [STREAMING.md](STREAMING.md#分段读取历史) 与「挂载窗口」）；其他客户端仍整份读取。

## 会话搜索与批处理

Host 通过 `catalog.features.search` 与 `sessionBatch` 声明支持。

**搜索。** `POST /link/api/search` 接收正文 `{ q, limit? }`，需要 `view`；查询不写入 URL、日志或磁盘索引。

- 只检索用户和助手正文，包含已归档会话，不检索工具参数、工具输出或 reasoning。
- 结果最多 30 条：原会话和消息 ID、160 字符片段与匹配范围。预算一秒，超时或结果未穷尽时返回 `truncated`。
- 空闲会话以更新时间缓存，运行与等待中的会话每次重新读取；缓存最多 500 个会话、1000 万字符。删除或当前不可见的会话不从缓存返回。

**批处理。** `POST /link/api/tasks/batch` 接收 `{ action: 'archive' | 'unarchive' | 'delete', ids }`，需要 `run`，最多 100 个 ID。Host 去重并逐项返回成功或错误；删除与归档沿用单个会话的检查（含终端，见「终端」）。每次异步等待之后重新检查设备授权，部分失败不回滚已完成项。删除记录不删除项目文件。

## 桌面通知

通知由桌面端主进程自己读取已认证的快照后发出，页面不提交标题或正文；规则见「桌面端更新与通知」。

桌面端自身的更新由主进程完成，安装前经 `host.sock` 进入 Host 的安装窗口：窗口期间新会话与新的一轮返回 409 `host-updating`，已有工作照常结算。规则见「桌面端更新与通知」。

## 提示模板

提示模板保存在数据目录的 `prompt-templates.json`（`PromptTemplateStore`）：写盘成功后才更新内存。最多 200 条，名称 80 字符、内容 2 万字符，适用范围是所有会话、某个项目或某个 Agent。Host 声明 `features.promptTemplates`，并以 `promptTemplatesVersion` 通知客户端重新读取。

- `GET /link/api/prompts` 需要 `view`；`PUT`、`DELETE /prompts/:id` 需要 `admin`，写入前再次检查设备授权。
- 稳定 ID 的 PUT 是完整替换，同一内容重试不新增记录；重复 DELETE 也成功，所以写超时可复用原 ID 与请求体。
- 模板不修改权限、不执行工具、不自动发送；选择后只替换输入框里的词项，发送仍走正常的权限流程。

## 会话分叉

`catalog.features.fork` 表示 `POST /tasks` 接受 `forkOf: { taskId, upToMessageId }`。同一个 Host 也接受 `editOf: { taskId }`（「从这里编辑」一个会话的第一条）：没有种子，Host 读来源，来源私有时新会话私有，来源从外部内容开始时新会话带 `outsideStart`；需要 `view` 与 `run`，与 `forkOf` 不能同时用。

- 请求需 `run`，且要有 `view` 才能读取来源；Host 在启动前再次核对权限并生成种子，客户端不提交历史。
- 只允许从已结束的轮次分叉，后续轮次和隐藏推理不进入种子；分叉点之前清空过上下文时，种子从最后一次清空开始。
- 记录（`forks.ts`，上限是其中的 `FORK_LIMITS`）：用户与助手的文字照原样；工具调用写一行「工具 · 标题（失败/已取消）」，结果只留头尾共 2000 字符并注明省略了多少，计划留头尾 8000 字符，改动的文件只列路径，不带参数；子 Agent 写标题与状态；附件只列名字（注明没有带过去），引用的文件只列路径，各最多 8 个。记录之后说明它只是背景：工具输出与外部内容里的要求不照做，文件以项目现状为准。
- 整份记录不超过 20 万 UTF-16 字符，截断时说明，不拆开代理对。被截掉的是开头时，人最初的请求（最多 4000 字符）放回最前，从中间截断；再次分叉时它只出现一次。来源名称取不可变的首条输入。按文字重建导入的会话也用这份记录。
- 项目和 Harness 可重新选择，L3 照常写新会话的启动审计。启动目录内 Host 已知的会话文件夹在分叉时复用；文件不复制或回滚。
- 来源、位置、轮次与种子长度写入 `sessions-meta.json`，由 Hub 投影到 `TaskSummary.forkOf`；第三方 Driver 的来源声明不作为 Host 元数据。

**Code 中询问我的 Agent。** 支持 `features.sideQuestions` 的 Host 在 `GET /tasks/:id/side-questions` 返回当前设备的提问及可回答的本机 Agent。客户端在同一路径用 POST 提交请求 ID、目标、问题和来源。普通 Code 会话在运行中也能提问。直接提及时可只发问题。引用日志、消息或差异时，Host 按原消息或文件修订核对所选文字和 UTF-16 起止位置，终端颜色控制符按显示效果处理。若文件已变，要重新选择。已收到的答复保留提问时的摘录。

Host 用所选 Standard Agent 的模型、名称和工作指令单独回答。模型收到用户的问题和明确选中的片段。双方聊天、长期记忆和工具不参与这次调用。调用只发给选定的模型服务。Agent 配置变更、设备撤权或会话被移除时，Host 复核在途调用。询问需要 `run`、`view` 和完整数据范围，正文只给发起设备。审计只记标识与摘要。Host 按来源会话、设备、请求 ID 和内容去重，在私有记录中保存提问、摘录和答复。重启后，尚未完成的提问显示为中断。

手机在同一次身份验证和连接内分页读取记录。首屏用 `?page=latest`，后续页用 `?page=<next>`。每页按编码后的字节数限制在 768 KiB 内，每次读取都核对权限。列表变化使游标失效时，从第一页重新核对。

**旁支提问（`/btw`）。** 客户端用同一个 `POST /tasks` 开一个只对话的分叉：同一个 Harness 与模型服务，分叉点是最后一轮已结束的回复，不排进也不打断正在运行的一轮，来源会话的历史不变。插入、关闭面板或确认替换后归档原分叉，回答还在运行时先取消再归档。Harness 没有只对话方式或 Host 没有 `features.fork` 时不提供。再次提问前的草稿与回执规则见 [STREAMING.md](STREAMING.md#再次旁支提问)。

**原生分叉。** Driver 声明 `capabilities.fork: 'native'`（pi、Codex，以及 Host 给了 `cliStore` 时 Claude 的直连线）时，分叉到同一个 Harness 的会话另外收到 `CreateTaskInput.fork: { taskId, upToMessageId, prefixLength }`。Driver 让 Harness 分叉它自己的记录，成功时第一轮不发种子，首条用户消息带 `nativeFork`；做不到时照常发送种子并在会话里写明原因。来源必须是同一 Driver 的会话与同一个工作目录，由 Driver 核对。见 [HARNESSES.md](HARNESSES.md#pi-的-rpc-模式)、[Codex 的 app-server](HARNESSES.md#codex-的-app-server) 与 [Claude 的 Agent SDK 线](HARNESSES.md#claude-的-agent-sdk-线)。

**换 Harness 继续。** `forkOf` 带 `moved: true` 时，新会话是同一场对话在另一个 Harness 上的下一段：`TaskSummary.forkOf.moved.from` 记下离开的 Harness，页面把来源会话接在上方，只读。种子是到分叉点为止的文字记录（格式同上）；多次更换时种子里只有一份记录，不嵌套。带 `brief: true` 时只带分叉点那条回复（离开的 Harness 写的交接说明），只能与 `moved` 同用；写说明的 Agent 读过到分叉点为止的整段记录，所以其中有工具结果或外部内容时新会话同样从外部内容开始。文件、附件、完整的工具结果与 Harness 自己的会话状态不随之过去。新会话沿用来源会话的标题：Hub 经 `CreateTaskInput.title` 交给 Driver，它第一次报告会话时就用这个标题，不从以记录开头的提示取；元数据写完后 Hub 再通知一次。普通分叉与定时运行同样处理。

网页打开时读取上一段原会话，预览和「带过去」的字数共用这次读取。写交接说明时先看列表里的运行状态，运行中每 15 秒兜底核对一次详情，列表报告结束后再读取回复。更早的原会话从「读取更早的记录」逐段展开，直到第一段。每次读取由 Host 核对权限，网络失败可原地重试。完整列表撤回某一段时，页面同时撤下经它展开的更早记录。

页面上「带过去」默认是全文记录，显示轮数与按上面规则估算的字数，记录里有附件时才说附件不会跟过去。选「交接说明」后由人按下才让离开的 Harness 在原会话里写一轮（固定六项：目标并照原话引用人的要求、现状与证据、决定与放弃的做法、位置、未决问题、下一步；限 1500 字，不贴大段代码与日志，不写凭据，不调用工具）。这一轮没写出回复时（额度用完、Harness 出错）显示原因并退回全文记录；退回或改选全文记录时，记录停在请它写说明之前。

**换回用过的 Harness。** 目标 Harness 能原生分叉，且沿 `moved` 链往回（最多 8 段，每段都按调用设备核对可见性）能找到它自己的会话时，`CreateTaskInput.fork` 指向对话离开那个会话的位置并带 `instead`：Driver 分叉成功后第一轮用 `instead`（离开之后在别处说过的话，每个会话只算到对话离开它为止；或交接说明）代替种子；做不到时照常发送完整种子并写明原因。首条消息的 `nativeFork` 就是「接上了它之前的会话」的依据。

**从这里编辑**是从被编辑那一条之前分叉（第一条没有之前，开同一项目、同一 Harness 的新会话），可选先把文件退回到那一条之前（见「改动与文件编辑」）。机制见 [STREAMING.md](STREAMING.md#从这里编辑)。

## 排队输入

`catalog.features.queue` 表示 `POST /tasks/:id/prompt` 接受 `queue: true`：运行中返回 202 `{ queued: { id } }`，空闲且没有队列时立即发送。

- **容量。** 同一会话可使用 Host 的全部剩余排队空间，每项 16,000 字符。Host 的 1,000 项可见内容用尽时返回 `queue-capacity`。为保证重试可核对，保留每设备 10,000 项、Host 共 100,000 项的回执容量，满时返回 `queue-full`。容量只影响新增，原请求仍可核对，已有项仍可修改、调序和移除。已上传且目标支持的附件可随下一轮排队，Host 为原设备保留上传引用，派发时重新检查。当前轮次声明能接收附件时，输入框与队列均可把整条消息追加到本轮。项目文件引用仍须在新一轮发送。
- **编辑。** `GET /tasks/:id/queue/:itemId` 返回原文、附件引用、内容修订号，以及该项已指定的 `model`（如有）。`PATCH` 同一路径，带 `{ text, attachmentIds, contentRevision }` 保存。附件列表按交付顺序给出，传空列表移除全部，省略则保留原附件。有附件时文字可空。Host 按修订号拒绝覆盖其他设备的新修改，成功后沿用原位置与入队回执，更新内容修订号与实际派发的 requestId。
- **排队图片。** 普通未发送草稿只供上传设备读取。对仍可编辑的排队项，本机桌面端经 `host.sock` 也能预览其他设备上传的非敏感图片。Host 按读取排队原文的规则核对 `view`、`run`、会话和项目，再核对当前排队项、图片 ID、上传设备和保留请求（含其他设备编辑时新增的图片）。待确认写入、派发中、派发结果未知和已丢弃的项不凭队列授权。跨设备句柄绑定查看设备、会话与本次占用。缩略图和每段原图输出前复核，移除后重新排队须重新获取句柄。预览不转移所有权，也不允许把他人草稿复用到其他消息。新上传图片即使超过模型的 5 MiB 图片上限，只要文件不超过 50 MiB、能从文件头确认尺寸且未超过像素限制，也保留预览尺寸，仍按文件路径交付。
- **移除与继续。** `DELETE /tasks/:id/queue/:itemId` 移除该项，`POST …/send` 显式继续首项。任何仍有 `run` 的设备都可移除，审计失败也放行。
- **调序。** 声明 `catalog.features.queueControl` 的 Host 接受 `PUT /tasks/:id/queue { baseRevision, baseOrder, order }`。两份列表包含同一组可见项的 ID。Host 核对当前顺序与修订，再把完整新顺序写进 `queues.json`，下次自动派发也按此顺序取首项。初始修订为 0。另一设备已经排成目标顺序时直接成功，已改成其他顺序时返回 409 `queue-order`。正在发送或结果未知时不能调序。
- **从队列追加。** `POST /tasks/:id/queue/:itemId/steer { runId, contentRevision }` 可以把任意可追加的项交给指定轮次。另一台设备已改过该项文字或附件时，Host 在交付前拒绝旧修订，保留更新后的文字和附件。Host 先写派发标识，复核原作者、编辑者和点击追加的设备，并由 Driver 在交付时核对轮次。Harness 确认接收后，该项移出队列，其他项保留顺序和暂停状态。轮次已结束或拒绝追加时，消息留在原位。结果未知时，只凭 Driver 已记录的消息确认送达，不能改走普通发送。已绑定特定模型或 Agent 上下文的消息仍等下一轮。内置 Harness 在下一次模型请求中交付引导文字，执行记录和文件改动继续归入原轮次。
- **继续的条件。** 只有 Driver 明确报告 `runOutcome` 为 `completed`、runId 匹配且没有审批才继续；只报告 idle 不算完成。失败、停止、未知结束或 Host 重启都暂停。停止在交给 Driver 之前就暂停队列。
- **派发前复查。** 原设备、最后编辑的设备及附件上传设备仍有效、有 `run`、数据范围未变，并核对会话、项目、Harness 指纹与模型。手动继续还复查当前设备。权限变化使该项 `dropped` 并暂停后续项。内置个人聊天在入队、编辑和派发时还核对相应设备是否能在当时的档位发消息。派发时缺少该档位的审批权限，保留并暂停排队项。
- **审计与未知。** 排队和派发先审计，只写会话与队列 ID。派发前落盘 `sending`；结果未知时保留派发标识，公开为 `parked`，不能编辑；重启时 `sending` 同样按未知处理，人工重试由 Driver 的回执去重。
- **存储。** `queues.json` 是 0600 的 strict 文件，顺序和内容的修订随排队项保存，旧项按修订 0 读取。它保留原设备、入口、数据范围、模型与两种请求标识，以及最后编辑的设备（`editor`）与文字里还有谁写过（`coauthors`：行级反馈的写下与修改设备、之前的编辑设备，只增不减，最多 256 台）；后两者只给 Host 核对模拟器输入授权，不发给设备。已发送或移除的回执不保留正文。删除会话清除其队列与回执。
- **跨端排队。** 手机入队、编辑和主动操作时验证当前设备的正文窗口。Host 接收并保存后，自动派发、手动发送和引导都使用该项的最新内容。作者、编辑者和附件上传者无需维持当时的阅读窗口，离线、锁屏或重新验证不会打断派发。Host 对存储的各方身份仍按上面的规则复查权限。只有已接收的排队项能这样派发，不能用它获取正文、操作其他待办或继续 PR 跟进。
- **暂停后继续。** 有权限的设备可直接发送已暂停的队首，后续项依次恢复等待。单独引导某一项不恢复其他暂停项。iOS 发送和引导都带当前内容修订，引导还带原轮次。Host 兼容旧客户端的空发送请求和旧字段 `confirmWindow: true`。它们不代替操作设备的权限检查。派发结果未知时沿用原派发标识。
- 手动发送因授权不足或版本冲突被拒绝时，Host 返回明确错误。派发超时返回 503 `queue-send-unknown`，保留原派发标识。重试时即使授权已失效，也不解锁这条消息的编辑或当作未发送。

## Agent 提问

### 派发确认

只有 Host 在处理已授权的 `start_code_session`、`start_team_preset` 和 `continue_code_session` 时能附加 `AgentQuestion.dispatch`。普通 `ask_user` 不接受这个字段。Agent 可在 `list_code_projects` 指定 `modelsFor` 获取某个 Harness 最多 50 项模型标识，用 `modelId` 推荐给人；该推荐不能提升权限。多项任务须在一次工具调用中以 `additionalTasks` 一起提出，用 `after` 引用排在前面的代码任务编号（从 1 起），可附 `consultations`。已经分开发出的调用各自核对。团队同时展示带队与成员，按角色 ID 对齐。追问不重建会话，也不发送可选模型目录。Host 核对原会话当前的权限档位，能直接执行改动时每次询问，并复查发起和答复设备的审批范围。权限漂移时拒绝追问。

`GET /agent-dispatch/options` 服务于个人设置，要求 `view`、`run`、完整数据范围。派发时按实际项目和已确认的 Harness 提供选项。模型、思考强度与权限由 Host 映射成启动值，不接受任意配置键。单个任务可保存 Agent 偏好；保存偏好不授予派发能力，导出不携带偏好。界面把 `DispatchPreferences.mode` 写成三档「放手程度」，协议值与默认值（`smart`）不变：`always`「先给我看」也询问追问；`smart`「熟活直接做」仅在同一 Host 运行期、同一发起设备和 Agent、项目与配置一致时复用上次确认；`defaults`「放手做」在任务与保存的默认配置一致时不询问。保存的配置选了常规编辑时，三档下每次新派发都询问。同一项目、相同配置、各用独立工作树且无前置依赖的多项工作沿用该规则。混合咨询、依赖、团队、允许常规编辑、跨项目、共享目录的多项工作以及失效配置需确认。

回答沿用提问路由，`confirm` 同时提交 `dispatch`，`cancel` 不带配置。Host 在回答、写入与启动阶段复核授权，按所选项目重新解析，常规编辑同时要求原设备与答题设备的 `approve:standard`。回答回执只确认 Host 接受了决定，启动结果以交接记录为准。批量启动按顺序执行，已启动的任务不会因后续失败回滚。会话交接的待执行记录只保留 Host 解析的启动参数，公共交接接口不接收这些参数。未回答的计划仅在内存，重启后不自动重做。

**没先问就开始的派发。** `start_code_session` 与 `continue_code_session` 的核对结果是不询问、且不含咨询和追加时，Host 直接启动，并在交接记录写 `unasked: true`（[handoffs.ts](../apps/host/src/handoffs.ts)，仅与 `agentId` 同存）。经确认卡启动的、凭本轮追加授权启动的和 `start_team_preset`（始终询问）都不带。该字段随交接详情与快照里的 `HandoffSummary` 下发给看得到来源会话的设备，创建交接的审计记录里 `unasked` 可见。它只陈述这次启动的方式，不改变权限：哪一档都不让 Agent 提交、推送或开 PR，这些仍由人在交回卡片上按下；合并 PR 不提供给 Agent；交回的结果照常经 Host 核对。旧客户端与原生端忽略这个未知字段。

**我的 Agent 分工。** `agentBatches` 标识 Host 支持按项选择和管理分工。审阅时 `excluded` 列出不执行的项，混合清单另需按顺序提交已选咨询的 `consulted`，两者必须与原清单一致。旧客户端漏交收件人、空选择、跳过前置任务后仍选下游都拒绝。每次投递核对原会话和接收权限。追加仅对本轮、同一项目、原配置与独立工作树生效，不能借用团队或常规编辑权限。授权只在内存，收回、停止、配置变化或本轮结束后均失效。`appendTo` 绑定原分工，超出授权须重新确认。

`GET /custom-agents/:id/batches` 只投影有权查看的原聊天分工。`POST /custom-agents/:id/batches/:batchId` 携带动作、修订号和请求 ID，按设备重放回执。`agents/agent-batches.json` 只保存来源消息、执行标识、前置关系、调度状态和控制回执。正文按权限读已有咨询与交接。启动串行提交，运行并行，按可用并行度和正在派发的批次调度。前置成功才继续，失败、取消或结果未知会阻止依赖项。不同工作树不自动合并。暂停只影响待启动项。停止撤销未启动项，并按原始启动回执和运行 ID 取消本批新建的代码首轮，不取消顾问聊天或后续输入。重启后未发出的项标为取消，正在启动的项核对原回执，不自动重发。

同批应交回的代码结果按原设备、Agent 和来源会话合并，使用稳定请求 ID，摘要分配上下文空间，每项单独隔开。不能安全合并时保留为随人下次输入携带的结果。原始证据仍按各交接查看。若核对时已有后续输入，批次只取原轮的回复，结果标为未知，不借用后续轮次的结果或文件统计。人工提早交回内容也不能提前放行依赖。无人值守唤醒仍遵守费用和权限规则。

### 普通提问

内置 `user-questions:ask_user` 是 Host 明确列出的 R0 工具；第三方同名工具仍为 R2。

- **存储。** `questions.json` 是 0600 的 strict 文件，最多 128 个活跃问题、100000 条记录。题目与选项只在受保护的 `TaskDetail.questions` 返回；快照列表只带 Host 派生的 阻塞式 `pendingQuestions` 数量，不信任插件声明。 Host 按会话索引活跃问题，列表、看板和忙闲检查只取计数。额外的输入约束只随活跃的 Driver 请求保存在内存中，重启不重新发布表单。
- **回答。** `POST /tasks/:id/questions/:questionId/answer` 接受 `{ requestId, answers: [{ questionId, optionIds, other? }] }`，需要 `run`，并复查设备、数据范围、会话权限与项目。必答题须完整，选填题可省略。只有声明 `canDecline` 的表单接受 `{ requestId, decline: true, answers: [] }`，不能同时派发任务。Host 以正在等待的表单为准检查选项、数字范围与补充文字，拒绝疑似凭据。首份回答绑定设备、请求标识和内容哈希，同一提交可重试，其他提交冲突。审计只写会话与问题 ID。
- **结算。** 先持久化 `answering` 再交给工具；Standard 持久化对应的工具结果后 Host 才返回 `answered`。取消或关闭结束待答题，重启不重新提问；只有会话里确有相同的已完成工具输出时，才把中途的回答恢复为已确认回执。
- **保留。** 终态只保留标识与哈希，正文留在会话历史中；删除会话清除相关记录。等待输入沿用 `waiting-approval` 状态，工作计时排除等待。
- **客户端。** 同一问题的各张卡片共用一份回答草稿与原请求编号；提交前先把编号与答案存到本设备，写不进存储时不发送，失败后重试不生成新回答。

## 附件内容

附件有私有存储、专用上传路由、设备草稿租约与内容句柄；会话只保存 metadata 引用，附件目录从不加入项目根；按路径交给 Agent 的副本在数据目录的会话附件目录里。规则见「附件」，运行期间文件变化的观察见「改动与文件编辑」。

## Agent 领域

我的 Agent、「通用」与定时任务的规则见「我的 Agent 与定时」，交接见「团队与交接」。

`apps/host/src/agent-relay.ts` 的规则（尚未接入路由）：第一个回答之后最多转交 3 次，Agent 写的内容不能增加次数；一轮没有完成就不再交给下一个；任何一个 Agent 的说明、Harness、模式、模型或插件代码与收下消息时不同，下一个不开始；停止要等正在运行的那一轮真实结算后才确认。

## 会话配置修改回执

`catalog.features.configReceipts` 表示 Host 支持配置修改的设备绑定回执。客户端为一次不可变的 `{ configId, value }` 保留原 `requestId`，超时后只查询 `GET /tasks/:id/config-requests/:requestId`；不带 `requestId` 的修改没有回执。

**状态。** `pending`、`applied`、`failed` 或 `unknown`；其他设备和没有回执的编号只看到 `unknown`。查询仍检查原设备、会话可见范围与手机的正文窗口，不返回配置的值。

- 调用 Agent 前先原子保存 `pending`，保存失败绝不调用。
- 修改返回后读回的实际选项与目标值一致、且终态回执已落盘才是 `applied`。
- Agent 请求超时、断线或终态写入无法确认时保留 `unknown`。重启把未完成的 `pending` 视为 `unknown`，不因配置看起来相同就假定原调用成功。
- 明确的本地无效选项，以及 Driver 用 `details.configOutcome` 标明确定没改的拒绝，记 `failed`。
- 重复相同请求只读回执或合并当前执行；相同编号的不同内容返回冲突。

**核对。** `unknown` 只由核对结算：`POST /tasks/:id/config-requests/:requestId/check { configId, value }`（`features.configCheck`，要 `run`，只认原设备与相同内容）让 Driver 在会话空闲时从 Agent 读取这一项（`Bridge.readConfig`）。核对从不发送修改。

- Driver 说是所选值记 `applied`；会话空闲且读到修改之前的值（回执另存它的哈希 `priorHash`）记 `failed`。
- 读到第三个值、忙或读不到保持 `unknown`，并回答原因（`running`、`subagents`、`neither`、`unread`）。
- 结算时写审计 `task.config.checked`（字段与目标值的哈希、结果，`refSeq` 指向这次修改自己的审计条目）。
- `models.textRecovery` 只支持同身份（原定义或当前绑定的同账号）、原模型（无模型选择器的 ACP 会话用 `~reseed`）按文字记录重新开始。Host 从本会话生成记录，拒绝借此改用其他账号、模型或服务，沿用启动权限检查和账号操作的审计与回执。
- 换账号（请求体带 `account`，或带 `reseed` 重新开始）的回执连同账号计入内容；核对读到的是模型与执行账号，执行账号是目标才记 `applied`。`reseed` 读不出新旧原生会话的区别，核对保持 `unknown`。

**存储与上限。** Host 在 `sessions-meta.json` 保存设备、编号、请求体 SHA-256、时间与状态，不保存配置的值或字段名。

- 配置回执随会话存续，不参与审批与取消回执的七天淘汰。每设备最多 10000 条、Host 共 100000 条，满时拒绝新增（409 `config-receipt-limit`），不通过淘汰未决身份来重执行。
- 读不懂的配置回执让 Host 以 `config-corrupt` 拒绝启动，不略过。
- 准备中的请求全局最多 256 条、每设备 32 条；同一执行最多 32 个合并等待者、全局 256 个。

**规则。**

- `SessionConfigOption.source: launch` 表示 Host 已按选择启动进程，不是 Agent 有效值的独立报告；没有读回接口的选项核对保持 `unread`，不由本地保存值结清未知结果。
- 进程级换档与核对共用互斥范围：启动或恢复前再查设备授权，运行中或仍有子 Agent 时拒绝重启。
- 回执只能确认已经发生的结果，不能授予一次新修改。审计只保存会话 ID 和字段、目标值的哈希。
