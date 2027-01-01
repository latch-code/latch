# AGENTS.md

Latch 是跨电脑与手机的本机 AI Agent 工作台。Node Host（`apps/host`）持有会话、权限、密钥、设备登记与哈希链审计；Electron 经 `host.sock`、浏览器经回环或自备证书 HTTPS（HTTP + SSE）、iOS/Android 原生端经直连或盲中继上的双向证书 TLS 1.3 + HTTP/2 连接同一 Host。Provider、Tool、HarnessDriver 与 Transport 经 Cordis 注册。拿不准权限边界时一律拒绝。

**自动化已兜底的规则不靠记忆背诵**：代码格式、模块导入边界（`scripts/boundaries.ts` 与 `.oxlintrc.json`）、各项目运行环境全局变量、未声明依赖（`knip`）、CSS 令牌与层叠层（`tokens.test.ts`、`styles.test.ts`）、界面禁用词与错误文案覆盖（`glossary.ts`、`i18n-coverage.ts`、`error-copy-coverage.ts`）、静态安全规则（`pnpm security:scan`）以及文档体积/链接/路径校验（`pnpm check:agents`）均由脚本强制执行。本文只记录**静态检查抓不到的不变量、本机运行红线与按需查阅指针**。

## 开始之前

1. 先运行 `git status`，保留工作区已有未提交改动。
2. 动手前阅读目标子目录的 `AGENTS.md`，并按下方「按改动按需查阅」只打开本次分支涉及的单篇专题文档（每篇均 ≤ 44 KiB，单次读取即可载入）。
3. 严守「本机运行安全」，任何调试与测试均使用临时目录，绝不触碰用户日常 Host 与 `.runtime*/`。

## 代码地图

| 路径 | 职责 |
| --- | --- |
| `apps/host/` | Host 组合根、HTTP/SSE 路由、认证确认、审计、内置插件与 `latch` CLI |
| `apps/web/` | 浏览器与桌面共用前端工作台，构建输出至 `dist/web` |
| `apps/site/` | Astro 静态官网，独立于 workspace 运行时包 |
| `apps/desktop/` | Electron 主进程与 preload（CommonJS），管理窗口、`host.sock` 代理与跨机 SSH |
| `packages/link-wire/`、`packages/link-client/`、`packages/relay-core/`、`apps/relay/`、`apps/relay-edge/` | 原生连接协议：帧编码与 KDF、Node/Go 客户端、自建与 Workers 盲中继 |
| `packages/protocol/` | 跨端同构 DTO、Agent 预设清单与安全转义文本 |
| `packages/ui/` | 设计令牌（`tokens.css`）、CSS 层叠层与无业务原语组件 |
| `packages/sdk/` | 插件与驱动作者类型契约及 `AppError` |
| `packages/app-sdk/` | 隔离插件页面框内的通信桥与运行时 |
| `packages/core/` | Cordis 注册表、内置 Standard 执行循环、快照与 `./node-kit` 基础工具 |
| `packages/harness-acp/` | 外部 Agent 驱动（ACP v1/v2、Codex/Claude/pi/OpenCode/Cursor 专线与权限读回） |
| `packages/testkit/` | 测试专用 Host、确认替身、共享安全向量与假 ACP 夹具（仅限 `devDependencies`） |
| `e2e/` | Playwright 驱动的浏览器、视觉基线与 Electron 端到端用例（仅限 `devDependencies`） |
| `tests/`、`src/`、`scripts/`、`native/`、`docs/`、`examples/` | 根级单测；`latch/plugin-sdk` 兼容重导出；仓库检查脚本；macOS/iOS/Android 原生代码；模块化机制文档与插件示例 |

依赖严格单向向下（矩阵以 `scripts/boundaries.ts` 的 `PROJECTS` 为准）：违规在架构接缝修正，不在脚本加例外。

## 命令

环境固定要求 Node.js `24.22.1`（`.node-version`）、pnpm `11.28.6`（`packageManager`），构建原生组件另需 Go `1.26.10`（`.go-version`）与 Xcode 命令行工具。

```sh
pnpm install
pnpm check -- --plan                                             # 按当前改动推导必须运行的最小检查集（可加 --base <ref>）
pnpm check:quick                                                 # 秒级静态门禁：fmt:check、lint、typecheck、check:boundaries、check:agents
pnpm exec vitest run --config vitest.config.ts <路径>.test.ts     # 定向运行单元/集成测试
pnpm build                                                       # 构建 host、web、presence 与 relay（e2e 与桌面端读取 dist/）
pnpm exec vitest run --config e2e/vitest.config.ts e2e/<名>.e2e.ts
pnpm latch --help                                                # 查看 CLI 分组总览；运行 pnpm latch <分组> --help 查看参数与 JSON 输出
pnpm start:demo -- --port 0 --data-dir <临时数据目录> --workspace <临时工作区>
pnpm stop -- --data-dir <同一临时数据目录>
LATCH_DATA_DIR=<临时数据目录> pnpm dev:web                        # 仅前端联调；打开 Vite 打印的 /link/ 地址
```

- **沙箱长临时路径注意**：若在嵌套会话中遇到 `tsx` 报 Unix pipe `listen EINVAL` 或测试报 `runtime-dir-too-long`（macOS `sun_path` 104 字节上限），在命令前加 `TMPDIR=/tmp` 运行。
- **克隆初始化**：新克隆运行一次 `pnpm exec lefthook install` 与 `git config blame.ignoreRevsFile .git-blame-ignore-revs`；若 Git 已配置 `core.hooksPath`（如 `/dev/null`），保持原状，不加 `--force` 或 `--reset-hooks-path`（见 [TESTING](docs/TESTING.md#git-钩子)）。

## 不可由静态检查替代的不变量（违反即缺陷）

### 会话、状态与兼容

- **Host 是唯一状态权威**：网络连接、任务执行与每台设备的阅读位置分别独立建模。每个个人 Agent 的主对话由 Host 持久确定，删除 Agent 后其已完成提醒退出总览，历史会话与定时记录保留。
- **取消与未知写幂等**：取消必须等执行端进程与命令真实结算后才确认；写请求超时必须保持「结果未知」并复用原 `(deviceId, requestId)` 重试，仅由 Host 落盘回执或用户显式放弃结束。
- **流式身份连续**：同一轮流式消息在完成、失败或取消时沿用同一消息 ID；切会话、断线重连与迟到响应不得回滚新状态或重复追加历史。
- **禁止静默降级**：真实模型或 Harness 失败必须原样报错，绝不静默回退到演示模型；演示模式须显式开启并在界面醒目标注。
- **Schema 与存储版本**：会话与审批 ID 全局唯一。新增持久化字段必须写入对应 zod schema（`policy.json`、设备登记与审计 `detail` 为 `strict`，拒绝未知字段）。旧版无法读取的存储格式变更必须递增 `apps/host/src/data-format.ts` 的 `revision`。
- **诚实的非沙箱边界与兼容标识**：插件与外部 Agent 是以当前系统用户运行的可信本机代码，文档与界面绝不暗示 OS 隔离。[兼容标识](docs/ARCHITECTURE.md#兼容标识)（`harness-link`、`/link/`、`.runtime`、`openai-compatible`、浏览器旧键及 `harness_link` Cookie）改名必须附带无损迁移。

### 安全红线

- **秘密零外泄**：设备凭据、邀请码、离线连接码、模型密钥、MCP 秘密与网关令牌（`lmg1.`、`lbt1.`、`lst1.`）严禁进入 stdout、日志、命令行参数、URL、SSE、报错文本、Git 或截图。配对码仅出现在 `#pair=` 片段且读后即刻清除；CLI 仅在原生交互终端显示连接码或写入新建 `0600` `--code-file`。新增秘密格式必须同步更新 `redactKnownSecrets`。
- **磁盘只存哈希与 0600 秘密**：设备凭据与离线码只落盘 SHA-256，邀请仅留内存哈希；模型密钥与插件秘密仅存 Host 数据目录 `0600` 文件，从不返回任何设备。
- **本机确认与信任升级**：本机确认唯一入口是 `PresenceService`（测试替身仅经 `startServer({ presence })` 注入，`dist/` 零测试代码）。信任在设备配对时建立一次；日常会话与预设快路径不弹窗只写审计，`PRESENCE_ACTIONS` 仅限新设备/扩权、自填地址、插件扩权、MCP 与自定义命令，且仅经 `host.sock` 发起。存在活跃 L3 会话时，匿名/CLI 邀请返回 `409`，已认证桌面端操作必须附带 L3 警告升级为系统确认。
- **先写审计再放宽**：一切授予或使用权限的操作必须先成功写入哈希链审计，写失败即拒绝执行；撤销、拒绝、取消、删除与收紧权限的操作在审计失败时照常执行并附 `x-latch-audit: failed`（删除 Agent 家目录除外）。
- **受限 Git、隔离插件页与跨机隔离**：Host 后台读取类 Git 一律关闭全部 hooks/filters/transport；仅用户亲手触发的交付/克隆在审计与复核后以用户配置运行（不强推，见 [Git 与工作树](docs/architecture/security-rules.md#git-与工作树)）。隔离插件页无设备凭据、按已批准清单由 Host 逐次核验（见 [APP-PAGES](docs/APP-PAGES.md)）。跨电脑窗口严格绑定各自证书与凭据，主窗口只收远端纯数据（见 [桌面端与其他电脑](docs/architecture/desktop-and-computers.md)）。
- **CLI 非侵入与防调试注入**：接入外部 CLI 不改其全局配置或全局 hooks，且绝不读取 Claude 登录凭据。所有启动 Host 或接触秘密的 Node 入口必须首参携带 `--disable-sigusr1`。
- **供应链与共享安全编码**：依赖精确版本统一锁在 `pnpm-workspace.yaml` 的 `catalog` 且须发布满 7 天，改依赖后必跑 `pnpm check:supply`（放宽策略或 `allowBuilds` 须所有者同意）。修改 base32、指纹、`canonicalJson`、确认预览/`previewHash`、`hashDisplay`、`escapeSecurityText` 或签名文本时，必须同步更新 `packages/testkit/vectors/security-v1.json`、`native/macos/LatchPresence.swift` 及 `scripts/verify-plan.ts` 中 `SHARED_ENCODING_FILES` 列出的全部实现，随后运行 `pnpm build:presence` 与 `presence.test.ts`。

## 本机运行安全

- **禁止触碰日常运行态**：不停止、不重启、不向已运行的日常 Host 发信号；任何工具绝不打开、读取或删除 `.runtime*/` 与默认 `~/.latch/`。
- **显式传入临时目录**：运行 `pnpm start`、`start:demo`、`pnpm latch`、`pnpm stop` 时始终显式指定临时 `--data-dir`、`--workspace` 与 `--port 0`（`pnpm dev:web` 设临时 `LATCH_DATA_DIR`），且只停止自己启动的临时节点（[数据目录锁](docs/architecture/host-and-paths.md#hostjson-与数据目录锁)）。
- **禁止危险清理与付费调用**：严禁运行 `git clean -x/-X` 或 `git stash -a`。测试与调试只用本地假模型与假 ACP 夹具，不调付费模型或真实 Agent CLI；`pnpm desktop` / `desktop:dev` 会访问系统钥匙串，仅在用户明确要求时运行，禁用于自动化验证。
- **安全审阅外部 PR**：在独立 worktree 中每个 git 命令加 `-c core.hooksPath=/dev/null`，且不在其中运行 `pnpm install`、构建、测试或脚本。

## 按改动按需查阅（单篇均 ≤ 44 KiB）

| 当你要改动… | 打开这篇文档 |
| --- | --- |
| 新增路由 / 审计 / 持久化字段的扩展步骤食谱与整体模块全景 | [ARCHITECTURE.md](docs/ARCHITECTURE.md) |
| 各功能安全边界（网关、Git、终端、附件、文件编辑、连接器） | [architecture/security-rules.md](docs/architecture/security-rules.md) |
| 个人 Agent、定时、聊天室、团队编制、交接与跨 Agent 审查 | [architecture/agents-and-teams.md](docs/architecture/agents-and-teams.md) |
| Host 生命周期、`host.json` 锁、多文件夹项目与路径规则 | [architecture/host-and-paths.md](docs/architecture/host-and-paths.md) |
| 会话路由、看板待办、内置循环、审批取消、持久化与 HTTP API 表 | [architecture/routing-and-sessions.md](docs/architecture/routing-and-sessions.md) · [architecture/persistence-and-api.md](docs/architecture/persistence-and-api.md) |
| Electron 桌面壳层、跨电脑 SSH 托管、签名更新与系统通知 | [architecture/desktop-and-computers.md](docs/architecture/desktop-and-computers.md) |
| 新增 Harness 预设食谱、非侵入原则、L3 权限与 `launchHash` | [HARNESSES.md](docs/HARNESSES.md) |
| 特定 Agent 协议细节（按需只读对应一家，避免跨协议干扰） | [Codex](docs/harnesses/codex.md) · [Claude / Cursor](docs/harnesses/claude-and-cursor.md) · [pi / OpenCode](docs/harnesses/pi-and-opencode.md) · [多账号与网关](docs/harnesses/accounts-and-gateway.md) · [会话映射与恢复](docs/harnesses/sessions-and-mapping.md) · [命令与自发轮次](docs/harnesses/commands-and-turns.md) |
| 流式增量 `delta-v2`、重连、未知写回执、阅读位置与原生流 | [STREAMING.md](docs/STREAMING.md) · [客户端与原生](docs/streaming/clients-and-native.md) · [回合与审批](docs/streaming/turns-and-approvals.md) · [阅读与渲染](docs/streaming/reading-and-rendering.md) |
| 设计令牌、层叠层、`data-secure` 锁定与各界面交互规范 | [DESIGN.md](docs/DESIGN.md) · [布局](docs/design/layout-and-shell.md) · [原语](docs/design/primitives-and-components.md) · [对话与输入](docs/design/conversation-and-composer.md) · [Agent 与看板](docs/design/agents-and-board.md) · [设备与搜索](docs/design/devices-and-search.md) · [外观自定义](docs/CUSTOMIZATION.md) |
| 插件开发速查食谱、托管服务、应用页面、连接载体与 MCP | [PLUGIN-DEVELOPMENT.md](docs/PLUGIN-DEVELOPMENT.md) · [能力与服务](docs/plugins/capabilities-and-services.md) · [市场与创造](docs/plugins/marketplace-and-creation.md) · [APP-PAGES.md](docs/APP-PAGES.md) · [TRANSPORT-PLUGINS.md](docs/TRANSPORT-PLUGINS.md) · [MCP.md](docs/MCP.md) |
| 定向回归选择、测试夹具与视觉截图验收 | [TESTING.md](docs/TESTING.md) · [回归与原生](docs/testing/regression-and-native.md) · [E2E 与视觉](docs/testing/e2e-and-visual.md) |
| CLI 自举剧本、工作台使用与自建盲中继 | [CLI-INSTALL.md](docs/CLI-INSTALL.md) · [USAGE.md](docs/USAGE.md) · [工作台与远程](docs/usage/workbench-and-remote.md) · [RELAY.md](docs/RELAY.md) |

## 完成标准与代码约定

1. **精准验证**：按 `pnpm check -- --plan`（技能 `/latch-verify`）运行 `check:quick`、受影响包单测与覆盖该流程的定向 e2e；除非所有者要求，不跑 `--full` 全量套件。布局或交互变更须经 `/latch-ui-check` 检查三断点浅深色真实截图；涉及安全边界变更运行 `/latch-security-review`。
2. **文档同步与如实汇报**：运行 `pnpm docs:affected` 核对行为变化影响的子文档；缺失能力如实写明「尚未实现」；最终汇报严格区分「已执行」「未执行」与「自动化不覆盖项（Touch ID、真实模型、真机）」。
3. **代码与提交风格**：严格 TypeScript + 边界 zod 校验 + `AppError(status, code, 中文消息)` + `import type`；标识符与精炼原因注释用英文；格式以 `pnpm fmt` 为准。工程技能只写 `.agents/skills/<名>/SKILL.md` 并跑 `pnpm agents:sync`。Git 只跟踪产品代码与机制文档（分析报告、设计稿与其他产品参考不入库）；提交与 PR 用英文 Conventional Commits（`type(project): ...`）。`main` 不接受直接推送：改动经分支开 PR，`ci` 的 Linux 作业全部通过后合入（`gh pr merge --auto --rebase`）。
