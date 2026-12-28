---
description: Host 与客户端的整体架构总览：拓扑与模块索引、代码地图、Workspace 边界与运行环境、安全模型概览、新功能扩展步骤食谱、各领域机制入口导航、兼容标识与尚未实现清单。
sources:
  - apps/host/src/server.ts
  - apps/host/src/auth.ts
  - apps/host/src/presence.ts
  - apps/host/src/policy.ts
  - apps/host/src/egress.ts
  - apps/host/src/audit.ts
  - apps/host/src/data-format.ts
  - packages/core/src/registry.ts
  - packages/protocol/src/listeners.ts
  - packages/protocol/src/devices.ts
  - packages/protocol/src/text.ts
  - native/macos/LatchPresence.swift
  - scripts/boundaries.ts
  - scripts/verify-plan.ts
  - pnpm-workspace.yaml
  - tsconfig.json
  - .oxlintrc.json
  - knip.json
---
# Latch 架构

Latch 由一个 Node Host 与任意数量的客户端组成。Host 是会话状态、执行权限、模型密钥、设备登记与审计的唯一权威；Electron 桌面端（经 `host.sock`）、浏览器（经回环或运营者 HTTPS）以及 iOS / Android 原生工作台（直连优先、中继回退，空闲切回直连，见 [原生选路](RELAY.md#同一网络怎样判断)）连接同一 Host。工具始终在 Host 所在的电脑上执行。

信任在设备登记时建立一次：此后每台设备仅受自身权限（`scope` 与 `dataScope`）约束，日常操作只留审计不弹系统确认；仅跨越真实信任边界的动作需在执行电脑经本机确认（macOS Touch ID / 密码，Linux 独立终端 `latch confirm`）。模型密钥只在本机填写，绝不回传任何设备。

```text
Latch 桌面端（Electron 主进程）     这台电脑上的浏览器（按远程处理）  其他设备的浏览器 / 桌面端 / 手机
        │ host.sock                  │ 127.0.0.1 / ::1                  │ HTTPS 或原生 TLS（直连 / 盲中继）
        ▼                            ▼                                  ▼
Host（apps/host/src/server.ts）
  监听入口 · 设备认证与 scope · 本机确认 · 哈希链审计 · 10 域配置锁 · HTTP/SSE API · 插件与托管服务
        │
        ▼
HarnessHub（apps/host/src/hub.ts）── 每个会话按全局唯一 ID 路由到所属 Harness
  ├─ standard：内置执行循环（packages/core/src/runtime.ts），逐项风险分级（L1：R0 / R1 / R2）
  ├─ ACP Agent：每个启用的外部 CLI 定义一个 Driver（packages/harness-acp），完全访问（L3）
  └─ 插件 Harness：--plugin 加载的其他 HarnessDriver，完全访问（L3）
        ▲
Cordis Context → 每个插件一个 fiber → 逆序清理 effect
  └─ 插件注册 Provider / Tool / HarnessDriver / Transport，Registry 负责运行租约与分阶段热替换
```

细节机制按领域拆分为六篇单次可读的专题文档，按改动触及的分支按需查阅：

| 领域专题文档 | 涵盖范围 |
| --- | --- |
| [各功能的安全规则](architecture/security-rules.md) | 模型网关、外部可达名单、模拟器与预览浏览器、受限 Git 与工作树、终端、分片附件、改动与编辑、插件原消息回复与对话内决定、聊天室、插件设置与托管服务 |
| [我的 Agent、按事件自动开始与团队协作](architecture/agents-and-teams.md) | 我的 Agent 与家目录、定时调度、按 GitHub 事件自动开始、跨 Agent 主动咨询与派活/编制、会话引用、`TeamPreset`、人工与自行组队、试合并与 `team_note`、跨 Agent 会话审查 |
| [Host 进程、应用包与路径目录](architecture/host-and-paths.md) | `host.json` 与 `host.lock`、`host-format.json`、Host 生命周期与时间机器排除、macOS/iOS/Android 应用包与确认组件身份、L1/L3 级别、十项文件夹规则与有界会话文件检索 |
| [Harness 路由、看板待办与会话交互](architecture/routing-and-sessions.md) | `HarnessHub`、看板分组与本地交付事实、待办与提议及讨论投递、Standard 循环、审批与取消、搜索与批处理、提示模板、会话分叉、排队输入、提问与配置修改回执 |
| [持久化、锁域、数据导出与 HTTP API](architecture/persistence-and-api.md) | 数据目录布局、单会话增量落盘与崩溃恢复、10 个 `SerialDomain` 锁域、数据清点与保留期、脱敏审计查阅、全量签名导出、多端同步与完整 `/link/api` 路由权限矩阵 |
| [桌面端、跨电脑连接、更新与通知](architecture/desktop-and-computers.md) | `latch:` / `latch-frame:` 隔离协议、HTTPS 证书固定、托管 SSH 隧道与 Linux 无界面部署、单页多机切换与跨电脑交接、Ed25519 签名更新与 `HostNotificationHub` / 菜单栏通知 |

## 代码地图

仓库顶层目录职责见根 `AGENTS.md`；下表列出核心机制对应的权威源码入口。

| 机制 | 权威源码 |
| --- | --- |
| Host 组合根、`handleApi` 四阶段路由与 10 个配置串行锁域 | `apps/host/src/server.ts`、`routes/registry.ts`、`routes/index.ts` |
| 监听入口与证书热加载、限速与访问守卫、运行状态与流量监控 | `apps/host/src/listeners.ts`、`access.ts`、`lifecycle.ts`、`traffic.ts`、`loop-health.ts`、`backup.ts` |
| 设备登记、Host 身份密钥、密码学编码与本机确认 | `apps/host/src/auth.ts`、`identity.ts`、`crypto.ts`、`presence.ts`、`presence-reason.ts`、`presence-identity.ts`；组件 `native/macos/LatchPresence.swift` |
| 哈希链审计、strict 动作表与脱敏视图标签 | `apps/host/src/audit.ts`、`audit-actions/`、`audit-view.ts`、`audit-labels.ts`、`audit-fields.ts` |
| 本机安全策略、出站白名单与模型/工具网关 | `apps/host/src/policy.ts`、`egress.ts`、`model-gateway.ts`、`model-gateway/`、`model-usage.ts`、`model-budgets.ts`、`tool-gateway.ts` |
| 外部 CLI 额度、版本检查与自有存储读取 | `apps/host/src/cli-quota.ts`、`harness-updates.ts`、`cli-usage.ts`、`cli-stores.ts`、`dsh-config.ts` |
| 路径解析、项目与会话文件夹、多仓工作树、数据清点与导出 | `apps/host/src/paths.ts`、`projects.ts`、`session-folders.ts`、`worktrees.ts`、`data-entries.ts`、`data-format.ts`、`data-inventory.ts`、`data-export.ts` |
| 风险分级、会话文件树/全文检索与改动快照 | `apps/host/src/risk.ts`、`files/`、`changes/` |
| `host.json` 与单写者锁、`HarnessHub` 路由与会话生命周期 | `apps/host/src/host-state.ts`、`hub.ts`、`session-meta.ts`、`harness-trust.ts`、`session-lifecycle.ts` |
| 我的 Agent、聊天室、按事件自动开始、看板待办与多工作树团队 | `apps/host/src/custom-agents.ts`、`agent-rooms.ts`、`automations.ts`、`github-wakes.ts`、`board.ts`、`work-items.ts`、`work-threads.ts`、`teams.ts`、`team-presets.ts`、`session-reviews.ts` |
| 内置插件（模型 Provider、文件/提问/浏览器工具与 `standard`） | `apps/host/src/plugins/`（`providers/`、`tools/`、`standard/`） |
| 启停与管理 CLI、桌面启动器与发布打包脚本 | `apps/host/scripts/start.ts`、`stop.ts`、`latch.ts`、`desktop.ts`、`host-bundle.ts`、`desktop-release.ts` |
| 插件作者与协议 DTO、Cordis 注册表、Standard 循环与 ACP 驱动 | `packages/sdk/src/`、`packages/protocol/src/`、`packages/core/src/registry.ts`、`runtime.ts`、`store.ts`、`node-kit/`、`packages/harness-acp/src/` |
| Electron 主进程隔离协议、跨机/SSH 代理、生命周期、更新与通知 | `apps/desktop/src/main.cjs`、`proxy.cjs`、`remote-proxy.cjs`、`credentials.cjs`、`computers.cjs`、`ssh-computers.cjs`、`ssh-control.cjs`、`linux-host.cjs`、`lifecycle.cjs`、`updater.cjs`、`notifications.cjs`、`tray.cjs` |
| 前端无布局通信、多机作用域、同步与安全文案核心 | `apps/web/src/core/` |

### Workspace 项目

仓库采用 pnpm workspace，所有项目的目录、运行环境（`isomorphic`、`browser`、`node`、`electron-main`、`workerd`）与允许依赖矩阵唯一声明在 `scripts/boundaries.ts` 的 `PROJECTS`，由 `pnpm check:boundaries`、`.oxlintrc.json` 与 `knip --strict` 联合强制执行：

- **单向依赖与包入口边界。** 跨项目只经包名与 `package.json` `exports`（均直指 `.ts` 源码）导入，严禁相对路径跨入 `apps/`、`packages/` 或 `e2e/`。同构与浏览器包不得依赖 Node 包；`@latch-code/testkit` 与 `@latch-code/e2e` 仅限 `devDependencies` 且仅测试文件可导入。`@latch-code/protocol/types`、`@latch-code/sdk/plugins` 与 `/harness` 为纯类型入口，避免未开 `allowImportingTsExtensions` 的外部插件编译报错。
- **专有隔离点。** 仅 `packages/core/src/registry.ts`（及 `tests/registry.test.ts`）可导入 `cordis`；`packages/core/src/node-kit/` 仅导入 `node:` 与本目录文件；`apps/web/src/core/` 仅导入本目录、`react` 与 `@latch-code/protocol`；内置插件目录（除唯一可用 `@latch-code/core` 的 `standard` 外）只可用 `@latch-code/sdk`、`@latch-code/protocol` 与同类共享文件。iOS `LatchScreens` 与 Android `screens` 夹具代码严格限制在各自专用目录或编译宏内。
- **Host 打包、类型剥离与原生自检替换。** `apps/host/scripts/host-bundle.ts` 将 workspace 包打入 bundle、外部依赖由根 `package.json` 声明，引到测试代码即构建失败（[构建产物检查](TESTING.md#构建产物检查)）。被 Vite 直接由 Node 剥离类型加载的模块（`apps/host/src/paths.ts`、`host-state.ts`、`env.ts` 及 `packages/core`）开启 `erasableSyntaxOnly`。原生组件 `latch-files` 与 `latch-home`（仅负责 Agent 家目录计数、无压缩打包与按预期计数安全删除，独立于 `latch-presence` 固定身份）均先编译至临时文件、签名并跑完含符号链接逃逸探针的自检后才原子替换旧产物。

### 插件与能力组合

插件是组合 Provider、Tool、HarnessDriver、Transport、技能与面板的统一生命周期单元，由 Cordis fiber 管理（详见 [PLUGIN-DEVELOPMENT.md](./PLUGIN-DEVELOPMENT.md)）：激活失败整包回滚；运行租约锁定旧代直至真实释放，新请求使用新代；Host 模块与客户端 UI 模块均为用户显式加载的可信代码而非安全沙箱，且发往所有查看设备的客户端模块严禁携带 Host 私密数据。

## 运行环境

`pnpm typecheck` 执行 `tsc -b`，按文件实际运行环境分配置严格检查，并由 `.oxlintrc.json` 拦截第三方声明污染带来的跨环境全局变量（如浏览器/同构误用 `process`、`Buffer` 或 ESM 误用 `require`）：

| 环境 | TypeScript 配置 | 覆盖代码范围 | 环境约束 |
| --- | --- | --- | --- |
| 同构 | `tsconfig.isomorphic.json` | `packages/protocol`、`packages/link-wire/src`、`packages/relay-core/src` | 仅 ES 标准库，无 DOM、无 Node |
| Workers | `tsconfig.workerd.json` | `apps/relay-edge/src` | 仅 ES 标准库与手写 `platform.ts`，无 Node 或厂商类型包 |
| 插件 SDK / Core | `tsconfig.sdk.json`、`tsconfig.core.json` | `packages/sdk`（开启 `isolatedDeclarations`）、`packages/core`（开启 `erasableSyntaxOnly`） | Node ESM，无 DOM |
| 浏览器 / 官网 | `tsconfig.web.json`、`tsconfig.site.json` | `apps/web/src`、`packages/ui/src`、`packages/app-sdk/src`、`apps/site/src`（`.ts`） | DOM，无 Node |
| Host 及工具链 | `tsconfig.host.json`、`tsconfig.strip.json` | `apps/host`、`apps/relay`、`packages/link-client/src`、`packages/harness-acp/src`、`scripts` 等；`paths.ts`/`host-state.ts`/`env.ts` 另受 `strip` 约束 | Node ESM，无 DOM（esbuild 打包显式指定 `tsconfig.host.json`） |
| 桌面端 | `tsconfig.desktop.json` | `apps/desktop/src` | Electron 主进程 CommonJS（`checkJs`），无 DOM |
| 测试 | `tsconfig.tests.json` | `tests`、`e2e`、各项目 `test`、`packages/testkit` | Node 与 DOM |

## 安全模型概览

Latch 的安全边界是**谁能让 Host 做什么**，而非对执行中 Agent 代码的操作系统沙箱隔离：

- **唯一权威与本机判定。** 请求身份仅取决于接收连接的监听入口（`ListenerContext`）与设备凭据哈希（每台设备自持私钥，Host 只存公钥与 SHA-256）。**仅 `host.sock` 算这台电脑（`isLocalListener`）**；回环 TCP 端口可被转发，一律按远程入口对待。
- **本机确认仅守真实信任边界（`PRESENCE_ACTIONS`，`apps/host/src/presence.ts`）。** 仅包括：① 新设备登记（`device.enroll`、`device.enroll-native`）与设备扩权/扩数据范围（`device.grant`）；② 新增出站地址、更换 npm 插件源（`policy.change`）与确认新模型服务地址（`provider.confirm-origin`）；③ 应用含执行代码的自定义插件（`plugin.package.apply`）；④ 新增或放宽 MCP 服务器（`mcp.server.apply`）；⑤ 非预设或路径漂移的自定义 Harness 命令/参数/环境变量（`harness.command.apply`）。
  - 仅经 `host.sock` 认证的设备可发起确认（登记除外，非 `host.sock` 登记须持一次性邀请；空库首次桌面连接免确认；跨私网子网手机直连登记需双端核对六位绑定码）。
  - **活跃 L3 会话期间的防护**：当有 L3 会话运行或等待审批时，匿名未受邀登记、CLI 签发邀请（含 `--ssh --public-key`）与首次自动登记一律拒 409 `presence-blocked`；已认证桌面端操作、桌面端邀请与原本免确认的预设快路径均强制升级为带活跃 L3 警告的系统确认。
- **先审计再执行。** 授予或执行权限的操作必须先落盘哈希链审计，写败即拒绝；撤销、拒绝、取消、删除与收紧权限的操作（永久删除 Agent 家目录除外）容忍审计失败继续执行并附响应头 `x-latch-audit: failed`。

### 文件差异的数据范围

设备 `dataScope` 分三档：`work`（仅可打开会话提及文件，快照与流自动剥离文件差异正文与编辑入参内容）、`files`（浏览读写已保存项目与非私有会话目录，仅当工具路径解析符号链接后全在会话目录内才下发差异正文；新浏览器默认此档）与 `all`（额外包含「我的 Agent」、私有会话与工作树、终端及历史接入；本机 Mac 与配对手机为此档）。扩大范围须在本机经 `device.grant` 确认，缩小即时生效；快照读取中途范围变更返回 `device-scope-changed`（详见 [阅读位置与渲染安全](streaming/reading-and-rendering.md#文件差异的设备投影)）。此投影不构成对 Agent 自然语言回复或命令输出的信息流隔离。

### 不防御的情况

- 插件、ACP Agent、第三方 Harness 与本机终端是可信本机代码，无 OS 沙箱，其自身发起的网络连接与文件读写不受 Host 出站或文件夹规则限制。
- 同一操作系统用户下的其他进程可连接 `host.sock` 或读写数据目录（审计哈希链仅能使篡改可被检出）。
- 一次性邀请链接在有效期内被他人窥见时可被抢先核销；回环浏览器的 Cookie 会发往同主机名其他端口。

## 新功能写在哪里（扩展步骤食谱）

### 1. 新增一条 Host HTTP API 路由

1. **定义同构 DTO**：在 `packages/protocol/src/` 对应模块声明请求/响应类型与常量，同时在 `packages/protocol/src/types.ts`（仅限 `export type`）与 `packages/protocol/src/index.ts` 导出；若客户端需按能力启用界面，在 `packages/protocol/src/features.ts` 增加 `HostFeatures` 布尔位。
2. **实现 Host 路由与守卫**：在 `apps/host/src/routes/` 对应领域模块（新增模块则接入 `apps/host/src/routes/index.ts` 并注入合适的 `SerialDomain`）实现 `RouteModule`：用 strict zod 解析入参，调用 `context.requireLocal` / `context.requireScope` 校验入口与权限，选用 `context.limits` 限速桶；涉及配置修改必须进入 `context.serial` / `context.serialIn` 并在任何 `await` 后调用 `context.recheck`；非天然幂等的写操作按 `(deviceId, requestId)` 保存 7 天回执（同号异参返回 409 `request-conflict`）。随后在 `apps/host/test/route-guards.test.ts` 补齐守卫断言。
3. **接入客户端调用**：在 `apps/web/src/core/` 通过当前组件挂载的 `HostScope` 所提供的 `HostApi` 发起请求；写请求遇网络超时或 5xx 未确认状态必须保留原 `requestId` 标为「结果未知」供重试核对，严禁读取任何全局「当前电脑」单例。

### 2. 新增审计动作或本机确认动作

1. **登记 strict 审计 schema 与视图映射**：在 `apps/host/src/audit-actions/` 对应文件中用 `z.strictObject` 定义动作 `detail`（仅允许 `fields.ts` 中的 ID、64 位十六进制哈希、枚举、布尔与计数，严禁写入名称、路径、提示词或秘密），汇入 `apps/host/src/audit.ts` 的 `AUDIT_DETAIL`；同步在 `apps/host/src/audit-labels.ts` 添加中文名，并在 `apps/host/src/audit-fields.ts` 为每个字段标注 `show`、`short` 或 `hidden`（漏标将导致构建失败）。
2. **按放宽/收紧语义调用 `audited`**：授权、外发与执行操作传 `await context.audited(event)`（审计写败即中止）；撤权、拒绝、取消、关闭开关等收紧操作传 `await context.audited(event, res)`（审计失败继续执行并自动附加 `x-latch-audit: failed`）。
3. **若跨越信任边界需入 `PRESENCE_ACTIONS`**：在 `packages/protocol/src/devices.ts`、`apps/host/src/presence.ts` 与 `presence-reason.ts` 定义动作与确认单预览行，同步更新 `native/macos/LatchPresence.swift` 与 `packages/testkit/vectors/security-v1.json`，运行 `pnpm build:presence` 及 `apps/host/test/presence.test.ts` 验证。

### 3. 新增持久化字段或存储破坏性变更

1. **同步更新 zod schema 与格式修订号**：向常规会话/快照添加可选字段时保持向后兼容；若修改了 `policy.json`、设备登记、待办、队列、提问、聊天室、提及记录或审计 `detail` 等 **strict schema** 导致旧版 Host 无法打开新落盘文件，必须递增 `apps/host/src/data-format.ts` 中的 `current.revision`（审计动作集合变化由 `actions` 摘要自动检测）。
2. **登记私有路径、备份排除与数据清点**：在代码首次写入数据目录新文件或子目录前，先将其名称加入 `apps/host/src/data-entries.ts` 的 `PRIVATE_ENTRIES`（自定义原子写前缀加入 `TRANSIENT_PREFIXES`）；若含密钥、令牌或凭据，加入 `apps/host/src/backup.ts` 时间机器排除列表；并在 `apps/host/src/data-inventory.ts` 登记所属分类与保留期（若需随「导出全部」导出脱敏文本，显式按字段名接入 `apps/host/src/data-export.ts`）。

### 4. 新增或修改跨进程 / 多端共享安全编码

1. **十处实现与共享向量同改**：凡修改 base32、指纹、`canonicalJson`、确认预览与 `previewHash`、`hashDisplay`、`escapeSecurityText` 或请求/证书签名文本，必须同步更新 `scripts/verify-plan.ts` 中 `SHARED_ENCODING_FILES` 列出的全部文件：`packages/testkit/vectors/security-v1.json`、`native/macos/LatchPresence.swift`、`apps/host/src/crypto.ts`、`apps/host/src/auth.ts`、`apps/host/src/presence.ts`、`packages/core/src/node-kit/digest.ts`、`packages/protocol/src/text.ts`、`apps/web/src/core/deviceKey.ts`、`apps/web/src/core/contentHash.ts` 与 `apps/desktop/src/credentials.cjs`。
2. **构建与计划回归**：执行 `pnpm build:presence`，并按 `pnpm check -- --plan` 运行编码一致性、本机确认与原生链路（若触及 `link-wire` 则同步 `packages/testkit/vectors/link-v1.json`）回归用例。

## 各功能的安全规则

各功能模块的安全边界、权限复核与外部内容隔离规则已按主题拆分，[详见各功能的安全规则](architecture/security-rules.md)。

### 模型网关

`lmg1.` 进程级凭据隔离、禁浏览器访问、排队前后指纹复核、响应密钥原文/编码剥离、无状态 `latch_tool_search` 改写、strict 用量预算与插件动态接线推导，[详见模型网关](architecture/security-rules.md#模型网关)。

### 我的 Agent 与定时

无内置默认 Agent 与旧「通用」幂等升级、`dataScope: 'all'` 隔离、`0700` 家目录与 `latch-home` 先审计后删除、`automations.json` 无人值守级别及派活自动交回闭环，[详见我的 Agent 与定时](architecture/agents-and-teams.md#我的-agent-与定时)及[安全边界](architecture/security-rules.md#我的-agent-与协作安全边界)。

### 设备与浏览器

`host.sock` 专属 iOS 模拟器固定参数调用与私有 Unix 套接字 `idb` 输入抢占、隔离世界元素标注、按会话显式授权外部站点与一次性 `lbt1.` 令牌，[详见设备与浏览器](architecture/security-rules.md#设备与浏览器)。

### Git 与工作树

`readGitLayout` 受限只读 Git（禁钩子与 filter）、用户账户交付运行器与 `pending` 回执、多文件夹同分支原子工作树组及五档安全分级保守回收，[详见 Git 与工作树](architecture/security-rules.md#git-与工作树)。

### 终端

`host.sock` + `run` + `all` 三次核验、`terminalEnvironment` 净化白名单、输出脱敏进草稿、回环端口存活探测以及仅填不回车与三类固定脚本专用终端，[详见终端](architecture/security-rules.md#终端)。

### 附件

50 MiB 单次上传与 8 MiB 分片无固定上限大文件完整性复算、跨块凭据扫描、按设备隔离草稿、存储串行队列与 `0700`/`0600` 独立交付副本，[详见附件](architecture/security-rules.md#附件)。

### 改动与文件编辑

跳过受保护路径与构建缓存的回合快照、带 `creationVerified` 证据与 `planHash` 的生成文件/临时产物清理、哈希一致才执行的撤销及 `baseHash` 锁内编辑，[详见改动与文件编辑](architecture/security-rules.md#改动与文件编辑)。

### 按事件自动开始

零入站端口的本机 `gh` 按需低频轮询、首次与满页基线去重、同对象续用一条对话及每小时/每日次数上限与只读汇报约束，[详见按事件自动开始](architecture/agents-and-teams.md#按事件自动开始)。

### 个人 Agent 主动协作

项目内的统筹与个人主对话分开存取。[项目统筹](architecture/project-coordination.md#项目统筹)说明如何换期、派发和恢复，[协作与跟进](architecture/project-coordination.md#会话依据跟进与聊天室协作)说明谁能查看会话、接力或作决定。

人类直发回合绑定的 `consult_personal_agent` 跨 Agent 咨询、默认纯文字无工具接单隔离、45 秒流唤醒等待及派活状态索引，[详见个人 Agent 主动协作](architecture/agents-and-teams.md#个人-agent-主动协作)。

### 团队与交接

冻结索引块跨会话引用、`TeamPreset` 编制、人工与 `autoTeam` 自行组队、独立工作树与 `after` 依赖唤醒、无副作用 `git merge-tree` 试合并、`team_note` 互通与 `sessionReviews` 跨 Agent 只读审查，[详见团队与交接](architecture/agents-and-teams.md#团队与交接)。

## Host 进程、路径与会话文件

### host.json 与数据目录锁

`host.json` 经 `host.sock` 的三元组身份核验、基于硬链接与开机时间的 `host.lock` 单写者锁与独占接管，以及 `host-format.json` 降级拦截，[详见 host.json 与数据目录锁](architecture/host-and-paths.md#hostjson-与数据目录锁)。

### Host 的生命周期

`host-state` 事件广播、有序限时停机、Electron 主进程崩溃退避重启与代码构建变更平滑重启、电源唤醒锁及时间机器 `xattr` 备份排除，[详见 Host 的生命周期](architecture/host-and-paths.md#host-的生命周期)。

### 应用包与命令行

macOS `Latch.app` 打包与内置/固定目录 Node 校验、`latch-presence` CDHash / Developer ID 身份固定与挂起进程动态校验，以及 iOS / Android 应用包结构，[详见应用包与命令行](architecture/host-and-paths.md#应用包与命令行)。

### 会话与项目

1–8 个有序文件夹的项目十项安全规则、单夹失效整项目停用、创建时目录冻结与 L3 启动指纹，以及 `default` 下按请求幂等分配的自有会话文件夹，[详见会话与项目](architecture/host-and-paths.md#项目与文件夹规则)。

### 会话文件

项目内文件与单文件根外部提及路径解析、共享 8ms 事件循环时钟的有界文件名与字面量全文搜索、本机白名单编辑器安全启动及脱敏诊断导出，[详见会话文件](architecture/host-and-paths.md#会话文件)。

## Harness 与会话路由

`HarnessHub` 全局唯一 ID 路由、按需轻量读取、工具网关与第三方插件工具放宽策略，以及 `runStarted` / `runSettled` 生命周期事件，[详见 Harness 与会话路由](architecture/routing-and-sessions.md#harness-与会话路由)。

### 看板的组

`boardPlace` 九级优先级分组、`attend` 已读与结果未知核对记号，以及 `BoardDelivery` 内存只读本地 Git 交付归属，[详见看板的组](architecture/routing-and-sessions.md#看板的组)。

### 待办

`work/items.json` strict 存储、七级待办看板推导、`baseRevision` 乐观锁、确定性 UUID 幂等启动及 `startScope` 跨设备私有上下文隔离，[详见待办](architecture/routing-and-sessions.md#待办)。

### Agent 的提议

`propose_todo(s)` 与 `propose_card` 配额校验、`external` 污染传播与「全部开始」跳过，以及接受转 `startScope: 'work'` 待办，[详见 Agent 的提议](architecture/routing-and-sessions.md#agent-的提议)。

### 待办的讨论

`work/threads/<itemId>.json` 单向人工发言、双层 `> > ` 防冒充引用投递、动态截取原轮回复防循环唤醒及 `@` Agent 单向升私有，[详见待办的讨论](architecture/routing-and-sessions.md#待办的讨论)。

### 会话搜索与批处理

1 秒有界正文搜索（不落盘索引、不搜工具与思考）与逐项复核权限的百条批量归档/删除，[详见会话搜索与批处理](architecture/routing-and-sessions.md#会话搜索与批处理)。

### 会话分叉

20 万字符裁剪背景种子分叉、`side-questions` 选区旁问、`/btw` 只对话旁支，以及原生分叉与 `moved` / `instead` 跨 Harness 接续，[详见会话分叉](architecture/routing-and-sessions.md#会话分叉)。

### 排队输入

`queues.json` 乐观锁编辑与全表调序、`steer` 轮内追加、严格 `completed` 自动续发条件及多方设备权限复查，[详见排队输入](architecture/routing-and-sessions.md#排队输入)。

### 会话配置修改回执

先落盘 `pending` 再调用的不可淘汰设备绑定回执，以及空闲时经 `Bridge.readConfig` 只读结算 `unknown` 的核对机制，[详见会话配置修改回执](architecture/routing-and-sessions.md#会话配置修改回执)。

## 数据、保留与导出

数据目录完整文件表、单会话增量落盘、10 个 `SerialDomain` 锁域、各类数据保留期与完整 `/link/api` 路由权限矩阵，[详见持久化、锁域、数据导出与 HTTP API](architecture/persistence-and-api.md#数据保留与导出)。

### 审计记录

哈希链倒序 strict 读取，以及 `audit-labels.ts` / `audit-fields.ts` 编译期全覆盖的 `show` / `short` / `hidden` 脱敏投影，[详见审计记录](architecture/persistence-and-api.md#审计记录)。

### 导出全部

本机桌面主进程签名、先写审计、新建独占 `0600` 目录白名单脱敏导出及永不导出秘密清单，[详见导出全部](architecture/persistence-and-api.md#导出全部)。

### 删除说了什么

删除会话（含外部 Harness 副本、可选原接入会话与临时产物）、移除项目与删除 Agent 的真实清理边界，[详见删除说了什么](architecture/persistence-and-api.md#删除说了什么)。

## 桌面端与其他电脑

`latch:` / `latch-frame:` 协议与分区隔离、HTTPS 固定证书与 `POST /host-proof`、托管 SSH 隧道与 Linux 无界面常驻部署、主窗口 `HostScope` 多机聚合及跨电脑交接，[详见桌面端与其他电脑](architecture/desktop-and-computers.md#桌面端与其他电脑)。

### 桌面端更新与通知

窗口前加固与静态启动失败页、Ed25519 签名更新源与互斥 `/host/update-window…`，以及 `HostNotificationHub` 隐私降噪通知与 Dock / 菜单栏未读计数，[详见桌面端更新与通知](architecture/desktop-and-computers.md#桌面端更新与通知)。

## 兼容标识

改名必须附带无损迁移，旧包名与旧存储键仍被识别，且核心路径与线格式标识保持不变：

- **程序目录、插件 SDK 与页面 SDK 别名。** `findCodeRoot` 同时识别根包名 `latch` 与旧名 `harness-link`；插件编译兼容 `latch/{plugin,harness}-sdk` 与 `harness-link/…`（`tests/plugin-sdk.test.ts`）；应用内页面构建与隔离框运行时（`APP_SDK_MODULES`）同时为 `@latch-code/app-sdk` 与旧名 `@latch/app-sdk` 暴露同一实例与类型声明。
- **浏览器存储与固定路径标识。** `apps/web/src/core/storageKeys.ts` 在新键 `latch.*` 缺失而旧键 `harness-link.*` 存在时自动迁移并保留未确认写请求的原 `requestId`。`/link/` 路径前缀、`.runtime` 数据目录兼容识别、模型服务 ID `openai-compatible` 不改；旧 Cookie `harness_link` 仅用于提示需重新确认的浏览器；Cordis 固定 `4.0.0-rc.12`。
- **退役旧个人助手只读保留。** 带 `TaskSummary.personal` 的旧会话保留在 `PRIVATE_ENTRIES` 中，仅对 `dataScope: 'all'` 只读展示（写操作拒 409 `session-read-only`，新建带 `assistantId` 拒 409 `assistant-removed`）；审计表永久保留 `personal.changed`（`apps/host/src/audit-actions/personal.ts`）以保证旧审计哈希链启动校验通过。
- **退役 `gemini` 标识静默兼容（`apps/host/test/retired-data.test.ts`）。** 数据目录中遗留的 `RETIRED_PROVIDER_KINDS`（`providers.json` 原样读写、标 `unsupported`、禁出站仅可移除）、`RETIRED_AGENT_PRESETS`（Driver 仅挂载供只读查看与删除旧会话，新开或续聊拒 409 `harness-retired`）与旧 ACP `gemini` 模型路由（续聊拒 409 `model-route-unsupported`、不发网关凭据）在启动时均不破坏原文件。

## 尚未实现

| 领域 | 尚未实现或不提供的事项及原因 |
| --- | --- |
| 本机套接字与凭证存储 | `host.sock` 对端进程签名身份校验与系统 Keychain 存 Host 私钥（需已签名原生 Host 扩展，目前靠 `0700` 运行目录与 `0600` 文件）；回环 TCP 请求的额外设备签名绑定；桌面端设备私钥存入 Secure Enclave 与发行包 asar 完整性校验。 |
| 平台确认与跨端边界 | Linux 图形弹窗（目前为独立终端 `latch confirm` 与 SSH 公钥预批邀请）、Windows 本机确认及 Windows 默认应用关联；`policy.json` 的独立系统用户 `operators` 委托确认；浏览器内连接多台电脑、桌面端经原生 `link-client`/中继连其他电脑或跨电脑共享同一会话；手机/其他电脑查看本机模拟器与预览浏览器画面。 |
| 发布签名与隔离沙箱 | `--release` 的 Developer ID 签名、公证与自动更新源尚未由所有者正式运行分发；OS 级进程沙箱、ACP 出站强制代理、预览浏览器连接时的目标 IP 校验、阻止 `policy.json`/`settings.json` 带外改写、审计与业务写入单事务原子提交、数据降级导出均未实现。 |
| 分级、审批与项目授权 | Standard 的 L0 / L2 级别与 `unattended.allowAutoApproveRules` 自动批准规则（目前 Standard 固定 L1，无人值守按 `unattended.maxLevel` 与 `approvalTtlHours` 停下）；`write_file` 基于原内容哈希的并发乐观锁；跟踪被移动/改名的项目文件夹（非 App Sandbox 构建无安全范围书签）；按设备或单文件夹划分项目读写权限。 |
| 中继与多 Agent 接力 | 官方托管中继、安装包 DMG 内置中继部署向导、Cloudflare Workers 逐人费用配额、开放公众无令牌登记的 edge 中继及 WebSocket 内层对节点密钥的二次加密（详见 [RELAY.md](RELAY.md)）；`apps/host/src/agent-relay.ts` 的单消息多 Agent 顺序接力路由尚未接入；macOS TCC 弹窗、网络卷访达定位与真机 APNs 推送送达仍待真机验收。 |
