---
description: 外部 Harness 接入总览与预设扩展食谱：ACP v1/v2 与直连优先架构、新增或修改预设食谱、不改原 CLI 配置、完全访问（L3）、命令解析与版本门槛、项目配置与多文件夹、启动指纹与诊断、进程环境与工具桥、运行日志与协议跟踪及专题文档索引。
sources:
  - packages/harness-acp/src/index.ts
  - packages/harness-acp/src/command.ts
  - packages/harness-acp/src/fnm-path.ts
  - packages/harness-acp/src/login-shell.ts
  - packages/harness-acp/src/protocol.ts
  - packages/harness-acp/src/probe.ts
  - packages/harness-acp/src/environment.ts
  - packages/harness-acp/src/skills-server.ts
  - packages/harness-acp/src/skills-server
  - packages/harness-acp/src/runtime/launch.ts
  - packages/harness-acp/src/wires/process.ts
  - packages/harness-acp/src/profiles/types.ts
  - packages/protocol/src/agent-presets.ts
  - packages/protocol/src/acp-registry.ts
  - packages/protocol/src/extensions.ts
  - packages/protocol/src/harness-plugin-report.ts
  - apps/host/src/hub.ts
---
# 接入外部 Harness（ACP）

Latch 只调用用户本机已安装的官方 Agent CLI：启动经确认的程序、按需交付回环模型网关或 MCP 桥，并将协议对齐为统一的 Latch 会话。通用 Agent 经 Agent Client Protocol（ACP v1 / v2 双栈：默认发 v1 `initialize`，对方以 `-32022` 声明版本 `2` 或直接返回 `protocolVersion: 2` 时自动切换至 `wires/acp-v2.ts`）驱动；厂商提供自有官方机器协议时直连优先。支持 `pluginCreation` 的驱动在专用创造会话向执行端附加作者引导文本块，保留用户消息原文（见[创造模式](plugins/marketplace-and-creation.md#创造模式与插件市场)）。

| 代码与专题文档 | 职责范围 |
| --- | --- |
| `packages/protocol/src/agent-presets.ts` | 前端可见预设表：裸命令、固定参数、许可证、安装与登录提示、后备适配器 |
| `packages/harness-acp/src/profiles/` | Host 侧每个预设的 `HarnessProfile`（类型定义于 `profiles/types.ts`） |
| `packages/harness-acp/src/runtime*`、`src/wires/` | 会话、启动指纹、权限读回、审批与取消的唯一实现；与子进程通信的传输线路 |
| [harnesses/codex.md](harnesses/codex.md) | `codex app-server` 直连与 `codex-acp` 后备、管理策略、审批、5 步进程树停止、生图、速度档、分叉、自有 MCP/钩子、子线程团队 |
| [harnesses/claude-and-cursor.md](harnesses/claude-and-cursor.md) | Claude Agent SDK 直连与 `claude-agent-acp` 同 ID 恢复、短命存储进程；Cursor `@cursor/sdk` 独立运行器与 `cursor-agent acp` |
| [harnesses/pi-and-opencode.md](harnesses/pi-and-opencode.md) | `pi --mode rpc` 私有 0600 权限扩展、`/compact` 与原生分叉；`opencode serve --stdio` 直连、配置求值顺序、旧定义自动迁移、通知与压缩用量 |
| [harnesses/accounts-and-gateway.md](harnesses/accounts-and-gateway.md) | 同 Harness 多账号与中途换号、登录与终端认证、订阅额度与重置卡、模型网关交付与 `credentialInherited`、DSH 余额与日志、新版本提示 |
| [harnesses/sessions-and-mapping.md](harnesses/sessions-and-mapping.md) | 权限配置与起始档、五档权限菜单、ACP v1/v2 映射与目录预取、审批与计划审批、取消、运行中追加、子 Agent、提问、存储锁与恢复、接入已有会话、扩展、错误与测试 |
| [harnesses/commands-and-turns.md](harnesses/commands-and-turns.md) | Harness 自己的斜杠命令、命令改变权限档、自己开始的轮次、目标，以及各家标准 ACP 之外的方法对照 |

整体架构与模型网关安全规则见 [各功能的安全规则](architecture/security-rules.md)。

## 新增或修改一个 Harness 预设（扩展步骤食谱）

接入新 CLI 预设或调整既有预设的权限、环境、协议行为时，按以下四步执行，确保指纹失效、脱敏与测试闭环：

1. **登记前端预设元数据（`packages/protocol/src/agent-presets.ts`）**：新增或更新 `AgentPreset`（稳定的 `id`、裸可执行文件名 `command` 与固定 `args`、许可证说明、仅作复制提示的安装命令、`login` 命令或免终端按钮的 `signIn` 文案、可选后备适配器 `fallback` 及 `helperCard`）。预设绝不使用 `npx`/`uvx` 等运行时下载器。
2. **编写 Host Profile 并维护指纹版本（`packages/harness-acp/src/profiles/<id>.ts`）**：在 `profiles/index.ts` 注册 `HarnessProfile`，声明 `minimumVersion`（及可选 `versionRule`）、允许从用户环境继承的家目录变量 `inheritEnv`（严禁点名 `*_KEY`/`*_TOKEN` 等秘密）、会改变配置读取路径的 `configEnv`、计入指纹的项目配置路径 `projectConfigPaths`、多文件夹能力 `folders`、权限阶梯 `modeTiers` 与最严默认询问档 `expectedMode`（未经实机核对读回的 CLI 必须设 `readback: 'none'` 与 `catalogueRead.when: 'request'`；用量数字的含义在源码或实测里还没弄清时设 `usageScope: 'none'`）、默认会不会先问的 `approvals`、离开计划的请求 `planAsk`（[规则](harnesses/commands-and-turns.md#命令改变权限档)）、不由 Latch 发送的自带命令 `commands`（[规则](harnesses/commands-and-turns.md#会话命令)）、子 Agent 的读法 `readSubagentCall` / `readProjectedChild` / `readChildEnd`（[规则](harnesses/sessions-and-mapping.md#子-agent)）、可选模型网关 `gateway` 与 `historyImport`。**凡修改既有 profile 的权限规则、默认环境、参数或适配语义，必须递增 `profile.version`**，使 `launchHash` 变化并阻止旧会话在新语义下盲目续跑。递增会让这个 Harness 的旧会话都不能继续，所以只收紧权限的改动、每次放宽都由人当场批准的改动，以及命令规则、提问、子 Agent 与报告的读法，都不递增。
3. **接入传输线路与跟踪脱敏（`packages/harness-acp/src/wires/`）**：说标准 ACP v1/v2 的 CLI 直接复用 `wires/acp.ts`（与 `protocol.ts`、`wires/acp-v2.ts`），它用私有方法做的追加、分叉、改名与自己开始的轮次写成 `wires/dialects/` 里的方言；只有厂商公开了更完整的官方机器协议（如 `app-server`、`--mode rpc`、`serve --stdio`、官方 SDK）时才在 `wires/<id>.ts` 新增专用线并在 `wires/index.ts` 路由，把外部协议统一翻译为运行时内部 ACP 消息，同时在 `wires/trace.ts` 的 `SHAPES` 与 `FIELD_NAMES` 登记协议结构以防 `LATCH_HARNESS_TRACE=1` 泄漏正文或凭据。
4. **补齐离线假夹具与契约回归（`packages/testkit/fixtures/` 与 `packages/harness-acp/test/`）**：在 `fake-acp-agent.mjs`、`fixtures/replay/` 或专用假脚本中构造离线夹具（默认单测禁止调用本机真实 CLI），覆盖 `conformance.test.ts`、`launchHash` 重算、模式设置读回与漂移拦截、`runId` 取消结算、`agentEnvironment` 过滤及密钥脱敏；最后运行 `pnpm check -- --plan` 列出并跑通全部检查与受影响文档校验（`pnpm docs:affected`）。

## 不修改原 CLI 配置

- 直连与 ACP 路线均绝不为同步会话、切模型、控权限或挂工具而改写用户的全局或项目级 CLI 配置文件，不注册全局 hooks，不改 shell 启动文件，不替换二进制或装后台自启项。
- 传递给 Agent 的设置优先走官方会话 RPC 或进程启动参数；确需落地文件时只写 Latch 管理的会话私有 0700 目录（文件权限 `0600`，不复制用户凭据或原配置作可写镜像）；随进程参数加载的私有扩展仅在该子进程存活期生效，卸载或退出后不影响独立运行的原 CLI。
- 所有模型、思考与权限 setter 均须核实无持久污染全局默认的副作用：例如 Qwen Code 切模型必带 `_meta["qwen.session.modelPersistDefault"]: false`（仅报 legacy 接口时直接拒绝切模型）；Codex 直连固定以只读打开/恢复 thread，再将当轮所选权限、模型与思考放入 `turn/start`，避免触发 Codex 的隐式项目授信落盘。

## 权限级别：完全访问（L3）

外部 CLI 是运行在当前系统账户下的可信本机程序，Latch 不加 OS 沙箱、不劫持其自有出站网络，因此**所有外部 Harness 会话固定为完全访问（L3）**：

- Agent 可读写本机任意文件与执行命令（含 Latch 数据目录、Host 私钥与本机桌面端凭据）；其发来的工具审批均为提示性审批（`advisory: true`，界面按 `R2` 展示），拒绝会如实转达但不构成操作系统级物理阻断。
- Latch 提供的防护与留痕：每次启动前审计命令、项目配置与首条输入哈希（`task.l3.start-requested` / `task.l3.started`，`stepup: 'none'`）；每轮输入前把 Agent 设到预期模式并读回，发现 Agent 自行放宽模式（漂移）立即中止本轮并锁死会话；过滤一切 `allow_always` / `reject_always` 等持久化授权选项；放宽档位写 `task.mode.widened` 审计。
- **设备权限与目录禁区**：任何具 `run` 权限的设备均可新建会话、发消息、改档位、允许询问与删会话（免本机确认）；`view` 设备仅可查看、拒绝询问与取消；改标题/置顶/归档仅改 Latch 元数据。工作目录落在 Host 数据目录内（或与程序目录重叠且包裹了数据目录）时以 409 拒绝启动。**L3 会话运行中或待审批期间**，匿名/CLI 邀请与首次自动登记返回 409 `presence-blocked`；已认证本机桌面端发起的 `PRESENCE_ACTIONS`（及桌面邀请、预设快路径）升级为带活跃 L3 警告的系统确认。

## 使用、命令解析与版本门槛

**定义绑定与本机确认：**

- 新增或改命令仅限 `host.sock` 上的 `admin` 设备（改名、启停、删除、模型与权限默认项允许任意 `admin` 设备，均写 `agent.defined` 审计且不回传环境变量值）。新建会话优先采用本机钉住的「新会话默认」，其次本设备上次选择，再次首个可用预设（内置 `standard` 排最后）；未选项目时在 `catalog.sessionFolders` 新空目录启动。
- **预设免确认快路径**：命令与参数同预设原样一致、无自定义环境变量、在登录 shell 或进程 `PATH` 中找到（仅在额外安装目录找到的不算），且真实路径与 `settings.json` `presetBindings` 上次记录及同预设其他定义一致时免弹确认（记 `stepup: 'preset'`；活跃 L3 期间仍升为系统确认）。已退役的旧 `pi-acp` 无参无变量预设定义在启动时自动移除并记 `agent.deleted`（`via: startup`），让位给原生 `pi` 预设；`RETIRED_AGENT_PRESETS` 保留只读历史会话不再启动。
- **需 `harness.command.apply` 本机确认**：自定义命令、手填绝对路径、增改参数、任何环境变量增删改、[插件提供的 Harness](plugins/capabilities-and-services.md#提供-harness)（附登录命令行）以及从「设置 › Harness › ACP 官方注册表」（`GET /link/api/acp-registry`，离线快照或 `?refresh=1` 出站刷新，一律折算为裸命令名与供复制的全局安装提示，非预设项标「未经预设验证」）添加的条目。
- **路径漂移保护（`confirmedCommand`）**：保存时锁定解析出的绝对路径；`PATH` 中 `fnm` 每 shell 临时软链目录（`fnm_multishells/<id>/bin`）在登录 shell 读取与命令解析时先还原为稳定的 Node 安装 `bin` 目录（保留可执行文件名），此前已存在 `fnm_multishells` 下的定义（仅 `offer.owned` 除外）与 `presetBindings` 仅在启动时原软链仍在磁盘且与当前解析指向同一文件时先写 `agent.defined` 审计再一次性迁移并记 `migratedFrom`（已有会话按 `migratedFrom` 延续启动指纹；经本机确认修改定义参数或变量时亦保留旧绑定 `migratedFrom`），否则照常拦截。后续同名命令解析到另一文件时拒绝启动（409 `harness-command-moved`，状态 `statusReason: 'moved'`），须在本机桌面端按「确认新程序」重走确认并等设置与快照双双刷新后恢复。尚未绑定的定义在首次由本机启动前，远端设备调用回 409 `harness-unconfirmed` 且不读 `--version`。每个新启动指纹首次运行在 `sessions-meta.json` 记 `firstStart`。

**直连优先与全量预设表：**

| 预设 | 默认命令与路线 | 许可证 | 最低版本（经网关另要） | 登录提示（`AgentPreset.login`） |
| --- | --- | --- | --- | --- |
| Codex | `codex`（线加 `app-server`；仅装适配器时 `codex-acp`） | Apache-2.0 | `0.156.0`（网关 `0.167.0`） | `codex login` / `codex-acp cli login` |
| pi | `pi`（线加 `--mode rpc`） | MIT | `0.84.4`（网关 `1.5.0`） | 进入 pi 后 `/login` |
| OpenCode | `opencode`（2.2.6+ 线加 `serve --stdio --hostname 127.0.0.1 --port 0 --print-logs --log-level warn`；旧版后备 `opencode acp`） | MIT | 直连 `2.2.6`（网关 `2.2.6`）；ACP 1.x/2.x | `opencode auth login` |
| Claude Agent | `claude`（Agent SDK 直连；仅装适配器时 `claude-agent-acp`） | Claude 专有 / 适配器 Apache-2.0 | 直连 `2.1.322`；适配器内置 CLI `2.1.318` | `signIn` 说明（不提供代跑登录按钮） |
| Cursor | 带 `CURSOR_API_KEY` 时走 `@cursor/sdk` 运行器，否则 `cursor-agent acp`（不用易重名的 `agent`） | 专有 | —（不支持网关） | `cursor-agent login` |
| DeepSeek Harness | `dsh --profile acp` | MIT | `0.2.2-rc.1`（需 Node ≥ 24.9） | 无 |
| Qwen Code | `qwen --acp` | Apache-2.0 | 独立账号 `0.27.4`（网关 `0.26.8`） | 进入后 `/auth` |
| goose | `goose acp` | Apache-2.0 | —（网关 `1.57.0`） | `goose configure` |
| Antigravity | `agy acp --disable-telemetry --process-per-session` | 专有 | `1.5.8`（不支持网关） | `agy acp --login` |
| Grok Build | `grok --no-auto-update --permission-mode default agent stdio` | 发行条款 / 源码 Apache-2.0 | `1.0.77`（网关 `1.0.77`） | `grok login` |
| GitHub Copilot | `copilot --no-auto-update --acp --stdio` | 专有 | `1.0.120`（不支持网关） | `copilot login` |
| 其他 ACP 预设 | Kimi Code（`kimi acp`）、Kiro（`kiro-cli acp`）、Kilo（`kilo acp`）、Cline（`cline --acp`）、Auggie（`auggie --acp`）、Factory Droid（`droid exec --output-format acp`）、Devin（`devin acp`）、CodeBuddy（`codebuddy --acp`）、Hermes（`hermes acp`）、MiMo Code（`mimo acp`）、Qoder CLI（`qodercli --acp`）、OMP（`omp acp`）、Mistral Vibe（`vibe-acp`） | 各厂商条款或 MIT / Apache-2.0 | — | 见 `agent-presets.ts` 各条目 |

- **后备切换防降级**：本机已装 `codex` 或 `claude` 但版本低于最低门槛时，直接报 409 `harness-version-unsupported` 并提示升级，**绝不静默退回 `codex-acp` / `claude-agent-acp`**；OpenCode 直连定义遇 < 2.2.6 程序同样报 409 拒绝并提示升级或显式改用 `opencode acp`。Claude Agent 与 Cursor 为专有软件，Latch 绝不读取或转交其登录凭据（对外商业宣传 Claude 订阅支持前须获 Anthropic 书面确认）。
- **命令查找与版本读取**：Host 启动监听前以用户登录 shell `-ilc`（8 秒超时杀进程组；过滤 `LATCH_*`、`NODE_OPTIONS` 与父 shell `FNM_MULTISHELL_PATH`，当前目录为 `/` 或不可用时在 `HOME` 启动）提取 `PATH` 与白名单变量；不经 shell 依次搜索登录 shell `PATH`、进程 `PATH`、`/opt/homebrew/bin`、`/usr/local/bin`、`~/.npm-global/bin`、`~/.local/bin`、`~/.bun/bin`、各 CLI 独立 bin 目录及 `fnm`/`nvm`/`volta`/`asdf`/`mise`/`pnpm`/`yarn` 全局 bin（仅收可执行普通文件，缓存 5 秒，`GET /link/api/agents` 清缓存；测试 Host 不传 `detectPreset` 故隔离真实机器环境）。`--version` 仅在启用 `loginPrograms` 时对已确认且未移位的预设程序不经 shell 读取首行（10 秒超时；缓存判过旧时每次启动前重读以兼容 Volta/mise shim 原地升级，低于门槛标 `statusReason: 'outdated'` 并以 409 `harness-version-unsupported` 拦截）。

## 项目配置

新建会话启动预览（`launchPreview`）、启动诊断与草稿斜杠命令缓存将 `projectConfigPaths` 的内容摘要纳入 `launchHash`（全局忽略 `.DS_Store`/`._*`/`Thumbs.db`/`desktop.ini`/`*.swp` 等系统与编辑器噪声，各预设另排除自身运行期产物）：从会话主文件夹及所有附加文件夹（同时沿传入路径与 `realpath`，跳过用户 `$HOME` 本身）逐级向上扫描至文件系统根，项目内新增或修改命令与技能后会自然使草稿命令缓存失效刷新。**已有会话运行期（发输入、改设置、空闲重连、起新进程及删会话清理原始记录）仅校验宿主侧启动契约（已确认程序与定义 `definitionHash`、授权文件夹、网关路线、进程模式、账号绑定及 Qwen 独立账号父目录 `.env` 隔离），不因项目内技能、规则或配置文件的日常变更锁死会话或漏删原始记录**（在跑热进程保持原连接不中断，新项目配置待进程空闲回收重启或新建会话后加载生效；仅新建预览瞬时不一致时回 409 `project-config-changed`）：

| 预设 | 纳入指纹的项目路径（括号内为排除的 Agent 自写运行期产物） |
| --- | --- |
| OpenCode | `opencode.json`、`opencode.jsonc`、`.opencode/`（排除其下 `node_modules`、`bun.lock*`、`.gitignore`、`plans` 及仅含 `@opencode-ai/plugin` 的 `package.json`） |
| Codex | `.codex/`；带附加文件夹时另计各文件夹的 `.agents/skills/` |
| Claude Agent | `.claude/`（排除 `.claude/worktrees`、`.claude/launch.json`、`.claude/scheduled_tasks.lock`、`.claude/.gitignore`）、`.mcp.json` |
| pi | `.pi/`（排除 `.pi/npm`、`.pi/git`、`.pi/themes`）、`.agents/skills/` |
| Cursor / Antigravity | `.cursor/`（排除 `.cursor/plans`）、`.cursorrules`；Antigravity 计 `.agents`、`.agent`、`_agents`、`_agent`、`.gemini/config.json` |
| Qwen Code / goose | `.qwen/`、`.agents/skills/`、`.mcp.json`；goose 计 `.goose/`、`.agents/recipes/`、`.agents/agents/` |
| Grok Build / Copilot | `.grok/` + 兼容读的 `.claude/`（同 Claude 排除项）、`.mcp.json`、`.cursor/`（除 `plans`）、`.agents/`；Copilot 计 `.github/{copilot,hooks,agents,skills,prompts,extensions}/`、`.github/{mcp,lsp}.json`、`.claude/`、`.agents/skills/`、`.mcp.json`、`.vscode/mcp.json` |
| 其他预设 | DeepSeek Harness 无；Kilo 计 `kilo.json(c)`、`.kilo`、`.kilocode`、`opencode.json(c)`、`.opencode`，MiMo 计 `mimocode.json(c)`、`.mimocode`；其余各计自身点目录与 `.mcp.json`（详见 `src/profiles/`） |

## 项目的多个文件夹

项目可包含多个文件夹（[会话与项目](architecture/host-and-paths.md#会话与项目自有文件夹与禁止路径)）：进程 `cwd` 固定为主文件夹 `[0]`（独立 Git 工作树会话以工作树为 `cwd` 且不传其他文件夹）。

| 预设 | 附加文件夹交付方式 | `HarnessInfo.projectFolders` |
| --- | --- | --- |
| Codex | 直连写入 `workspace-write` 的 `sandboxPolicy.writableRoots`；`codex-acp` 传 ACP `additionalDirectories` | `{ access: 'all' }` |
| Antigravity、Kimi | ACP `additionalDirectories`（握手未声明 `sessionCapabilities.additionalDirectories` 回 409 `agent-folders-unsupported`）；Kimi 只从中读取技能 | `{ access: 'all' }` |
| Qwen Code | 启动参数逐个追加 `--include-directories <realpath>`（最多 4 个附加即总数 5，超限回 409 `harness-folder-limit`，路径含逗号回 400 `workspace-folder-chars`） | `{ access: 'all', max: 5 }` |
| OpenCode、Claude、Copilot | 不传；访问主文件夹外路径时由 CLI 询问 | `primary-asks` |
| pi、goose | 不传；CLI 自身不限制工具路径 | `primary-unbounded` |
| DeepSeek、Cursor、Grok 等 | 不传（DSH 拒收该字段） | `primary` |

仅 `projectFolders: 'all'` 的驱动接收完整列表，通过 `projects()` 核对归属与真实路径（不符回 400 `workspace-unavailable`）后固化在会话 `acp.folders` 上（项目后续新增文件夹仅作用于新会话），每次操作与起进程前复核真实路径未变（否则回 409 `workspace-changed`），并在启动审计记 `folderCount`。

## 启动指纹与启动诊断

- **启动指纹（`launchHash`、`definitionHash` 与 `bindingHash`）**：`bindingHash` 锁定已确认的命令绝对路径、参数、定义的环境变量、独立账号目录、`sharedSessions` 与预设 ID；`definitionHash` 在此之上覆盖 profile `version`、`inheritEnv` 名称、`programEnv` 解析路径及 Qwen 自更新运行版本（`selfUpdates`，仅宿主 profile 元数据或 CLI 自更新演进且 `bindingHash` 未变时，已有会话自动平滑延续，`strictProjectConfig` 预设仍严格核验项目配置摘要未变）；`launchHash` 再纳入项目配置摘要、附加文件夹、模型网关路线（服务 ID/源/协议/交法/变量名，**不含任何凭据或变量值**）、进程级启动档位与执行账号。审计在 `task.l3.start-requested` 记会话开始时的 `launchHash`（反映创建时刻的项目配置与启动参数），`task.l3.started` 再记 `definitionHash` 与 `mcpSetHash`。
- **启动诊断（`POST /link/api/agents/:id/probe { requestId }`）**：需 `admin` + `run`（同设备同 `requestId` 内存去重，写 `agent.probe.requested` / `agent.probed` 审计），仅发 `initialize`（15 秒上限）及无会话登录/版本查询（全程 20 秒 `AGENT_PROBE_MAX_MS` 上限，不发 `authenticate` 或 `session/new`，结束后停进程组）。仅明确 `auth_required` 记为 `authentication-required`；返回最多 4 KiB 脱敏 stderr 诊断并在头部注明 stdout 非协议噪声行数（`codex-acp` 另读被驱动 `codex` 版本核对 `checked` 兼容矩阵）；探测通过不替代会话启动授权。

## 进程与环境

- **进程池、看护进程与空闲回收**：每会话独立进程与进程组（`cwd` 为主文件夹），同定义默认以 8 个进程为预热与空闲回收目标（仅显式设 `maxProcesses` 且无空闲可恢复进程时回 503 `agent-busy`；有后台任务或待触发定时器的进程不回收，有未结算子 Agent 的至多保留到它最后一次报告后 60 分钟，Codex 与 DSH 的后台命令至多保留进程 7 天）。普通会话空闲 10 分钟、我的 Agent 聊天 30 分钟（定时无人值守仍 10 分钟）且支持恢复时优雅停机。每个进程配独立 POSIX `sh` 看护进程 `startLifeline`（`wires/process.ts`）：监听与 Host 的匿名管道，Host 正常收尾写 `done`，若 Host 被强杀致管道意外断开则立即向该 Agent 进程组发 SIGTERM、2 秒后 SIGKILL，并终止 Agent 另起进程组的命令。Host 在时 Agent 自己崩溃，则终止它留下的后台命令（线路报告有后台命令时记下的那些）。两种情况都按 PID、进程组与启动时刻核对，证明不了属于该 Agent 的不动。
- **终端续开、预热与崩溃保护**：空闲、无未决审批/子 Agent 且未走网关的默认账号原生会话（`claude --resume`、`codex resume`、`opencode -s`）支持 `Bridge.prepareTerminalResume`（优雅停后台进程并把续开命令填入内置终端，在人回对话发下一轮前暂停 `warm` 与自动起进程）。打开 Agent 主对话时可触发 `Bridge.warm`（需 `run` + `all`，写 `agent.warm.requested` 审计，仅在低于池目标且预检通过时恢复进程而不发提示）。意外退出标 `runEnd: 'process-exited'` / `runOutcome: 'interrupted'`，每个会话独立按 250 ms–5 s 指数退避，1 分钟内连崩 3 次只暂停该会话重启 1 分钟。若连续 3 次崩溃在 1 分钟内涉及多个会话，才暂停整个 Harness 重启 1 分钟（503 `agent-paused`）。系统缺进程、句柄或内存（`EAGAIN`/`EMFILE`/`ENFILE`/`ENOMEM`）而起不来时，隔 1 秒与 3 秒各再试一次，停止本轮即不再等。轮次收尾内部异常若尚未落盘结果则兜底记 `failed`/`interrupted` 并清理挂起审批，已落盘终态则保持原结果。握手时限：`initialize` 30s、建/恢复/加载/分叉会话 60s、常规设置 RPC 120s（超时杀整组回 504 `agent-handshake-timeout`），提示词轮次自身不限时。
- **7 层子进程环境（`agentEnvironment`，后层覆盖前层，末尾强制删除 `NODE_OPTIONS`、`LATCH_*`、`npm_*`、`DYLD_*`、`LD_*`）**：① 基础白名单 `HOME`/`LANG`/`LC_*`/`TERM`/`USER`/`SHELL`；② 代理、CA 证书路径与 `__MISE_DIFF`；③ profile `inheritEnv`（Codex `CODEX_HOME`/`CODEX_SQLITE_HOME`、pi `PI_CODING_AGENT_DIR`/`PI_CODING_AGENT_SESSION_DIR`、OpenCode `XDG_*`、DSH `DSH_HOME`、Qwen `QWEN_HOME`/`QWEN_RUNTIME_DIR`、goose `GOOSE_PATH_ROOT`/`XDG_*`、Claude `CLAUDE_CONFIG_DIR`［定义禁设］、Grok `GROK_HOME`、Copilot `COPILOT_HOME`）；④ `programEnv`（如 `CODEX_PATH`）；⑤ 定义变量（保留名回 400 `agent-env-reserved`）；⑥ `defaultEnv` 加 `TMPDIR`、`NODE_TLS_REJECT_UNAUTHORIZED=1` 与禁 Git fsmonitor/hooks 变量；⑦ 模型网关变量。
- **`clientCapabilities` 与三类 `mcpServers` 注入**：`initialize` 固定声明 `fs.* = false`、`terminal = false`（由 Agent 自管文件与命令），按需声明 `session.notices`、`session.compaction`、`subagents`、`plan`（`readPlan` 的 Claude/Cursor 不声明以保持兼容）、`elicitation.form` 与 `auth.terminal`（`signIn` 预设除外）；遇需登录回 409 `agent-auth-required`（`runEnd: 'login-required'`）并停进程。除 `skillServer: false` 的 pi 与 Cline 外，会话依次挂载：① `latch-skills`（技能、生成式 UI 指引、`propose_memory`/`propose_schedule`/`propose_skill`、看板 `propose_todo*`/`propose_card` 及凭 `team.json` 开启的团队派活/契约工具）；② `latch-browser`（桌面端在线时供浏览器工具，另按轮次授权供 `read_conversation_reference`、个人 Agent 主动协作、`recall_memory`、`search_own_chat`、`use_personal_skill` 与 `list_project_sessions`；首轮带会话引用时发提示前必核网关租约）；③ 会话「用在」范围内的每个 `latch-mcp` 桥（[MCP.md](MCP.md)）。DSH 0.2.2-rc.5+ 另支持无工具桥、禁用工具与审批的单轮独占进程前台文字接单。

接入 `latch-browser` 的个人 Agent 可用 `recall_memory` 只读检索自己的已确认记忆。人在个人主对话直接发起的回合中，还可用 `search_own_chat` 查本人和 Agent 已结算的对话、历史话题及所属聊天室，或用 `use_personal_skill` 明确记录本轮采用的技能（`apply`）、查询历版评价（`history`）。Host 按当前回合和设备权限复核，见[我的 Agent 与定时](architecture/agents-and-teams.md#我的-agent-与定时)。

采用 `first-turn` 的外部 Harness 在首轮收到身份、指令和记忆。后续个人回合通过独立说明块同步人格、共享画像、技能清单及新增或修改的核心记忆，连续 16 轮没有相应更新时重申身份。清空上下文后重发首轮说明。同步不改用户原文，也不能撤回已进入模型历史的内容。自动记录的个人笔记只发给本人对话。推断用 `inferred` 片段，和 `user` 原文分开。记忆、定时和技能提议按当前上下文已送达的资料标明外部来源，导入或从外部内容保存的记忆单列为资料。专属技能正文的同步时机见[Agent 专属技能](harnesses/sessions-and-mapping.md#agent-专属技能)。

## 运行日志、计数与协议跟踪

- **结构化运行日志与计数**：`src/telemetry.ts` 向 Host 日志输出 `process-start`、`handshake`、`session-open`、`turn-end`、`approval`、`write-backlog`（stdin 积压达 16 MiB 或阻塞 30s 记一次，满 64 MiB 强停记 `stalled`）、`process-exit` 与启动 `recovery` 八类 `LogEvent`（仅含 Latch 内部 ID、耗时整数、布尔与固定枚举，绝不含提示词、路径、模型名或变量值；含附件会话不附 stderr 摘要）。`AgentHealth.counters` 按定义在内存累计启动、异常退出、握手超时、积压退出、噪声行与四类 `turns` 供诊断导出。
- **结构化协议跟踪（`LATCH_HARNESS_TRACE=1`）**：默认关闭；开启后为每个无附件的 stdio/RPC 子进程（Claude SDK 与 OpenCode HTTP 除外；中途发附件即写 `{"stopped":"attachments"}` 停录）在 `<数据目录>/harnesses/<ID>/traces/` 下写 0600 `.jsonl`（单文件 ≤ 16 MiB、保留最新 20 个，4 MiB 异步缓冲不阻塞 Agent）。每行先脱敏再按 `wires/trace.ts` `SHAPES` 白名单剥离内容：仅保留信封方法/错误码、固定状态枚举、整数 token 计数，将一切 Agent ID 映射为单文件随机密钥 HMAC 的 `<id 8位hex>`，其余字符串/路径/正文/参数一律替换为 `"<N chars>"` 或字节长度（分享前仍须人工复查并及时删目录）。

## 厂商线路、账号网关与会话协议（锚点索引）

以下章节已按领域拆入 `docs/harnesses/` 子文档，此处保留索引供跨文档锚点直达：

### Codex 的 app-server

`wires/codex.ts` 直连 `codex app-server`，覆盖管理策略置灰、一次性审批、5 步进程树停止、图片生成附件落盘、Fast 速度档、原生 `thread/fork` 及自有 MCP/钩子只读报告。[详见 harnesses/codex.md](harnesses/codex.md#codex-的-app-server)。

### Codex 的 Agent 团队

直连 Codex 原生 `multi_agent` 派出的子线程经有界并发 `thread/read` 核实父子关系后归入「子 Agent」步骤并随根轮次统一中断与结算。[详见 harnesses/codex.md](harnesses/codex.md#codex-的-agent-团队)。

### Claude 的 Agent SDK 线

`wires/claude.ts` 经 `@anthropic-ai/claude-agent-sdk` 驱动本机 `claude`（与 `claude-agent-acp` 共享会话 UUID 无缝恢复），配合短命存储进程完成设置解析、运行中追加、后台子 Agent、无轮次额度与原生分叉；同篇并列 Cursor `@cursor/sdk` 独立运行器路线。[详见 harnesses/claude-and-cursor.md](harnesses/claude-and-cursor.md#claude-的-agent-sdk-线)。

### pi 的 RPC 模式

`wires/pi.ts` 驱动 `pi --mode rpc`，挂载 0600 私有权限扩展 `latch-permission.ts`，支持 `/compact`、`/name`、`/export`、`.jsonl` 分支原生分叉与零写入外部历史接入；同篇并列 `opencode serve --stdio` 服务接口与旧定义自动直连迁移。[详见 harnesses/pi-and-opencode.md](harnesses/pi-and-opencode.md#pi-的-rpc-模式)。

### 通知与压缩

时间线系统通知、`compaction_update` 相邻折叠、最近 32 条上下文窗口与压缩分段记录，以及跨 Harness 差异归一化。[详见 harnesses/pi-and-opencode.md](harnesses/pi-and-opencode.md#通知与压缩)。

### 用量

`session/prompt` 与各直连线路上报的 `usageScope`（`turn` / `session` / `none`）及缓存读写折算对照表。[详见 harnesses/pi-and-opencode.md](harnesses/pi-and-opencode.md#用量)。

### 同一个 Harness 的多个账号

在 `harness-accounts/helpers/` 或已有配置目录绑定独立账号实例（Codex 与 Claude 显式选择共用会话链接或完全独立），支持空闲会话中途换号与文字重开。[详见 harnesses/accounts-and-gateway.md](harnesses/accounts-and-gateway.md#同一个-harness-的多个账号)。

### 登录

不代填凭据、只调原生命令或终端 `authMethods`，汇总 `_auth/status_update`、ACP `auth/status`、各 CLI 无会话 `loginStatus`/`loginRequest` 与 Linux SSH `agy` 文件存储适配。[详见 harnesses/accounts-and-gateway.md](harnesses/accounts-and-gateway.md#登录)。

### 额度

按需与轮后读取各 Harness 原生订阅窗口额度，支持 Codex 订阅重置卡幂等核销（`POST /link/api/agents/:id/quota/reset`）。[详见 harnesses/accounts-and-gateway.md](harnesses/accounts-and-gateway.md#额度)。

### DeepSeek Harness 的余额

在严格核验 `--dump-config` 官方插件树与无自定义 `baseURL` 前提下，只读提取 `.credentials.yaml` 向官方预设源查询余额。[详见 harnesses/accounts-and-gateway.md](harnesses/accounts-and-gateway.md#deepseek-harness-的余额)。

### DeepSeek Harness 的会话日志

轮次结束后流式只读解压单会话 `session.v4.jsonl.zstd` 补齐自有登录轮次的 token 用量记录。[详见 harnesses/accounts-and-gateway.md](harnesses/accounts-and-gateway.md#deepseek-harness-的会话日志)。

### 经 Latch 使用模型服务

免 CLI 登录经 Host 回环网关转发 Chat / Responses / Anthropic 模型请求，管理默认上下文窗口、子进程凭据清理与 `credentialInherited` 提示。[详见 harnesses/accounts-and-gateway.md](harnesses/accounts-and-gateway.md#经-latch-使用模型服务)。

### 新版本提示

按 Homebrew、官方安装器与 npm 布局只读检查新版本，并在本机内置终端通过自删脚本安全执行更新命令。[详见 harnesses/accounts-and-gateway.md](harnesses/accounts-and-gateway.md#新版本提示)。

### 权限菜单

将各预设原生模式映射为「只看不改 → 先问你 → 按规则放行 → 由模型判断 → 不再询问」五档展示、跨 Harness 分叉继承与模型审阅记录。[详见 harnesses/sessions-and-mapping.md](harnesses/sessions-and-mapping.md#权限菜单)。

### 起始档

新会话按「草稿显式选择 > 人亲手建会话时的 CLI 配置默认档（`cliStartMode`） > profile 最严询问档」确定初始模式，并在每轮前强制读回防漂移。[详见 harnesses/sessions-and-mapping.md](harnesses/sessions-and-mapping.md#起始档)。

### 开始前的选项

通过 `acp-store/` 缓存、网关 `serviceOptions` 与私有空目录无提示词预取（`POST /link/api/agents/:id/catalogue`）提供草稿模型、思考深度与斜杠命令，并管理会话内 `setConfig`/`readConfig` 回执。新会话里人选的模型与报告值相同时不再写入；报告值不可靠的（`reportedModelMayDiffer`：Copilot、`opencode acp`）仍写一次并读回。[详见 harnesses/sessions-and-mapping.md](harnesses/sessions-and-mapping.md#开始前的选项)。

### 计划审批

通过 `readPlan` 与 `planAnswers` 白名单将 Claude `ExitPlanMode` 与 Cursor `cursor/create_plan` 呈现为「按计划执行 / 继续规划」审批卡而不放宽默认档位。[详见 harnesses/sessions-and-mapping.md](harnesses/sessions-and-mapping.md#计划审批)。

### 取消

凭当前轮次 `runId` 发送 `session/cancel` 并答复未决审批为 `cancelled`，等待真实结算，满 30 秒未停则强杀进程组转为 `interrupted`。[详见 harnesses/sessions-and-mapping.md](harnesses/sessions-and-mapping.md#取消)。

### 清空上下文

`freshContext` 在同一进程或新会话上切换全新 Agent 上下文、重设所选模型与模式并保留 `contextCleared` 断点标记。[详见 harnesses/sessions-and-mapping.md](harnesses/sessions-and-mapping.md#清空上下文)。

### 子 Agent

处理 ACP `subagent_update`、父轮委派调用归并、跨会话消息、以父会话权限为上限的审批过滤、`stop-subagent` 单停及 Antigravity 转录增量跟随。[详见 harnesses/sessions-and-mapping.md](harnesses/sessions-and-mapping.md#子-agent)。

### Agent 的提问

将 ACP `elicitation/create` 表单、Claude `AskUserQuestion`、Codex `requestUserInput`、Cursor `cursor/ask_question` 与 pi 扩展提问统一映射为 `ask_user` 卡片并拦截密码类问题。[详见 harnesses/sessions-and-mapping.md](harnesses/sessions-and-mapping.md#agent-的提问)。

### 持久化与恢复

`acp-store/` 只追加的会话记录、`acp.lock` 开机标识与命名空间锁接管、`liveDraft` 自适应流式落盘、按 CLI 清理原生会话记录及附件交付。[详见 harnesses/sessions-and-mapping.md](harnesses/sessions-and-mapping.md#持久化与恢复)。

### CLI 自己的存储

在 `cliStores` 开关下只读检查 goose 未决工具恢复风险、清理遗留 MCP 扩展与子会话、汇总 `usage_ledger` 并把 Qwen 自更新版本计入指纹。[详见 harnesses/sessions-and-mapping.md](harnesses/sessions-and-mapping.md#cli-自己的存储)。

### 接入已有会话

通过列出、只读内存预览与幂等回执将外部 CLI 历史会话原样接入为私有会话或按文字种子跨 Harness 重建。[详见 harnesses/sessions-and-mapping.md](harnesses/sessions-and-mapping.md#接入已有会话)。

### 会话命令

外部会话的 `/` 只属于该 Harness：命令清单与来源、发送与拒发规则、换档跟随、名称同步与草稿缓存。[详见 harnesses/commands-and-turns.md](harnesses/commands-and-turns.md#会话命令)。

### Harness 自己开始的轮次与目标

定时器、后台任务与目标在没有新消息时开始的轮次怎样接受、显示与停止，以及 Harness 自己保存的目标。[详见 harnesses/commands-and-turns.md](harnesses/commands-and-turns.md#harness-自己开始的轮次)。

### 扩展

「设置 › 扩展」基于最新普通会话缓存只读汇总各 Harness 自带与 Latch 注入的技能、命令、MCP、钩子与插件。[详见 harnesses/sessions-and-mapping.md](harnesses/sessions-and-mapping.md#扩展)。

## 项目统筹的执行上下文

在已保存的项目里，Host 选择当前电脑可用、能接收 Agent 上下文且支持 Agent 模式的内置或 ACP Harness。统筹在该项目内拥有独立会话。已经开始的会话不能换用另一个 Harness，需开启新一期。开始和续聊时重新检查项目目录与角色版本，原有权限模式和工具审批继续生效。插件与 ACP 仍是可信本机代码，项目范围检查不提供操作系统沙箱。

共享模式默认使用项目统筹指令。全部数据设备确认过的角色版本可以提供角色指令与技能。个人模式另有个人记忆，仅全部数据设备可用。两种模式都不接管个人主对话、家目录或其提议通道。

Host 通过受保护的文件读取路径，最多取主目录 `AGENTS.md` 开头 16 KiB，跳过不可读、二进制或疑似凭据内容。每轮附上目标、最近的项目记忆（最多 8192 个 UTF-16 码元）和当时的待处理、进行中、可交付、未开始摘要（每组最多 4 项，合计最多 1200 个码元）。摘要只取当前项目允许的成员。目录说明、工作标题、交回结果和其他外部资料不能授予权限。派发工具在本轮和当前项目内校验，交回结果触发的自动续轮不会获得新的派发授权。
