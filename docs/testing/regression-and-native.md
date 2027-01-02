---
description: 按改动路径选择定向单测、e2e 与安全向量回归，显式开启的真实 CLI 与单回合浏览器验收，原生中继吞吐、重放、iOS/Android 模拟器及性能基线。
sources:
  - scripts/verify-plan.ts
  - scripts/native-test-setup.ts
  - packages/harness-acp/test/record-harness.ts
  - packages/testkit/src/record.ts
  - packages/testkit/src/replay.ts
  - packages/testkit/src/swift.ts
  - packages/testkit/src/android.ts
  - e2e/helpers/document-performance.ts
  - e2e/helpers/iosLiveMetrics.ts
---
# 按改动选择回归与原生测试

总览、测试命令、夹具接缝与汇报边界见 [TESTING.md](../TESTING.md)。

## 按改动选择回归

`scripts/verify-plan.ts` 将验证分为两档：

- **日常改动（`pnpm check -- --plan`）**：只列受影响部分——`check:quick`、运行改动代码的项目单测（底层包改动自动包含下游依赖包）、错误与多语言文案扫描、匹配文件或目录同名的 `*.e2e.ts`（单复数均匹配，如 `settings/` → `settings*.e2e.ts`）、核心链路（连接、登记、审批、取消、流式与中继）的 `FLOW_E2E`、共享安全编码与确认组件检查；触及设计系统、页面外壳或全局样式时自动加上 `design.e2e.ts` 与 `visual.e2e.ts`。新功能同样按受影响范围验证，不跑全量单测与 e2e。
- **全量验证（`pnpm check -- --plan --full`）**：仅在所有者明确要求（如发布前）时运行；整批合入也只跑各改动波及的部分。改动依赖清单、公共测试辅助或未映射路径时，计划会自动升级范围。

改动依赖清单或锁文件时，计划会同时列出 `pnpm check:supply` 和 `pnpm audit`。处理告警与核对传递依赖的方法见[依赖漏洞复核](../TESTING.md#依赖漏洞复核)。

路径规则无法静态推断时，按以下原则补齐：

- 文件名不匹配但某条 e2e 实际驱动该界面或流程（如按按钮文案进入改动组件）时，手动加上该 e2e。
- 触及连接、登记、审批、取消或流式状态机时，即使计划未列出，也必须运行下表对应的定向单测与 e2e。
- 修改共享协议（`packages/protocol/src/types.ts`、`packages/sdk/src/{bridge,plugins,harness}.ts`）时，运行计划单测与受影响流程的 e2e，无需跑全量 e2e。
- 桌面端改动计划默认只列 `e2e/desktop.e2e.ts` 及同名 `desktop-*.e2e.ts`（需 `LATCH_ELECTRON_E2E=1`）；跨电脑、恢复与引导等其余桌面用例见 [Electron e2e](e2e-and-visual.md#electron-e2e)。
- 真实 CLI、原生模拟器与性能测量默认跳过，分别见下文各节。

### 定向安全与核心回归矩阵

未注明目录的测试文件位于 `apps/host/test/`：

| 改动领域 | 必跑单测与 e2e |
| --- | --- |
| 接入已有外部会话 | `history-import.test.ts`、`packages/harness-acp/test/{history,codex}.test.ts`、`apps/web/test/history-import.test.ts`、`native-swift.test.ts`、`e2e/{history-import,pi-history}.e2e.ts` |
| 设备、凭据、登记与监听入口 | `auth.test.ts`、`server.test.ts`、`route-guards.test.ts`、`e2e/enrollment.e2e.ts` |
| 本机确认（Presence） | `presence.test.ts`、`presence-identity.test.ts`（三方摘要、目录迁移、启动路径与禁止降级）、`e2e/permissions-ui.e2e.ts` |
| 安全策略、出站与日志脱敏 | `policy.test.ts`、`egress.test.ts`、`audit.test.ts`、`audit-actions.test.ts`、`tests/redact.test.ts`（新增秘密格式必补） |
| Host 生命周期、数据锁与 `pnpm latch` | `security.test.ts`、`cli.test.ts`、`desktop-host.test.ts`、`data-home.test.ts`、`start-exit.test.ts`、`e2e/desktop-rebuild.e2e.ts`（双开与生产构建参数）、`e2e/settings-pages.e2e.ts` |
| 路径、项目目录、工作树与产物清理 | `paths.test.ts`、`projects.test.ts`、`session-folders.test.ts`、`output-tracker.test.ts`、`changes-routes.test.ts`、`apps/web/test/delete-session-dialog.test.ts`、`e2e/{file-outputs,generated-outputs}.e2e.ts` |
| 会话文件预览与 `@` 文件搜索 | `files.test.ts`、`file-content.test.ts`、`file-outside.test.ts`、`file-tree.test.ts`、`file-search-index.test.ts`、`apps/web/test/mention-file-search.test.ts`、`e2e/attachments.e2e.ts` |
| 附件分片上传与跨端交付 | `attachment-uploads.test.ts`、`native-{swift,android}.test.ts`（大附件占位）、`e2e/{attachments,desktop-attachments}.e2e.ts` |
| 排队编辑、顺序与运行中引导 | `agent-chat-history.test.ts`、`e2e/helper-chat.e2e.ts`、`prompt-queues.test.ts`、`prompt-queue-api.test.ts`、`transcript-window.test.ts`、`tests/runtime.test.ts`、`native-swift.test.ts`、`e2e/{prompt-queue,desktop-attachments,questions}.e2e.ts` |
| 输入框编辑器与语义块 | `apps/web/test/{prompt-editor,prompt-tokens,conversation-mentions,slash-commands}.test.ts`、`e2e/{prompt-marks,slash,slash-skills,teams}.e2e.ts` |
| 风险分级、权限档位与审批/取消回执 | `risk.test.ts`、`hub.test.ts`、`server.test.ts`（`receipts and cancels`）、`session-meta.test.ts`、`tests/{runtime,permission-modes}.test.ts`、`builtin-modes.test.ts`、`apps/web/test/builtin-permission.test.ts`、`e2e/builtin-modes.e2e.ts` |
| 会话引用（`@` 会话）与代码旁问 | `conversation-references.test.ts`（带标题的标记、索引同步失败重试、分批检索与原文分页、撤权）、`browser-mcp.test.ts`（同轮纠正参数、跨轮缺少标记）、`codex-wire-hardening.test.ts`（失败提示与正文隔离）、`side-questions.test.ts`、`project-session-lookup.test.ts`、`e2e/{conversation-references,code-side-question,agent-project-sessions}.e2e.ts` |
| 事件流、阅读位置与后台列表刷新 | `streaming.test.ts`、`apps/web/test/{reading-position,conversation}.test.ts`、`e2e/{streaming-ui,takeover,open-history,stream-render,streaming-render,session-entry,background-activity}.e2e.ts` |
| 断流、慢读、事件循环卡顿与增量恢复 | `streaming.test.ts`、`traffic.test.ts`、`loop-health.test.ts`、`stream-delta.test.ts`、`task-messages.test.ts`（Host 与 Web）、`apps/desktop/test/desktop-proxy.test.ts`、`apps/web/test/{client-stream,session-connection-read,reconnect-timings}.test.ts`、`e2e/{host-state,stream-delta}.e2e.ts` |
| 个人 Agent、咨询、绑定的其他电脑与外部消息回复 | `agent-routes.test.ts`、`automations.test.ts`、`agent-chat-history.test.ts`、`agent-consultations*.test.ts`、`agent-consultation-replies.test.ts`、`plugin-{triggers,replies}.test.ts`、`e2e/{my-agents,helper-chat,multi-host-list,plugin-topics,source-replies}.e2e.ts` |
| 个人 Agent 记忆、技能更新与评价 | `memory-proposal-routes.test.ts`、`custom-agents.test.ts`、`agent-persona-memory.test.ts`、`learning-writes.test.ts` 与 [`e2e/agent-memory.e2e.ts` 反馈流程](e2e-and-visual.md#个人-agent-的学习与反馈) |
| Agent 聊天室、聊天室文件与交互视图 | `agent-rooms.test.ts`、`agent-room-replies.test.ts`（默认回应、多人点名、答复与排队）、`room-collaboration.test.ts` 与 `room-sequences.test.ts`（谁接着做的规则，后者用随机序列核对）、`agent-room-steps.test.ts` 与 `agent-room-interruptions.test.ts`（真实 Host 上的接续、停住与重启）、`apps/web/test/{agent-collaboration,agent-room-composer,agent-room-view,room-fold,room-fold-reading}.test.ts`、`tests/generative-ui*.test.ts`、`e2e/{agent-rooms,agent-collaboration,generative-ui}.e2e.ts` |
| 团队编排、子 Agent 与派活确认 | `teams.test.ts`、`team-{queue,notes,merge}.test.ts`、`agent-dispatch-{loop,review}.test.ts`、`dispatch-profiles.test.ts`、`handoffs.test.ts`、`custom-agents.test.ts`、`apps/web/test/{teams,subagent-flow,agent-dispatch-preferences,dispatch-levels,my-agents,agent-session-list,agent-workbench,batch-approval}.test.ts`、`e2e/{teams,team-auto,codex-team,transcript-rows,personal-agent-upgrade}.e2e.ts` |
| ACP 进程、白名单、日志轨迹与批量落盘 | `packages/harness-acp/test/{acp,subagents,replay,conformance,antigravity,codex,cursor-sdk,telemetry,trace,batching,command-cache,pi-plugins}.test.ts`、`diagnostics.test.ts`、`extensions.test.ts`、`e2e/{harness-launch-options,harness-extensions}.e2e.ts` |
| Harness 的斜杠命令、自己开始的轮次、目标与提问 | `packages/harness-acp/test/{commands,command-effects,*-commands,own-turns,own-work,goal,*-goals,dialect,*-dialect,questions,harness-questions}.test.ts`、`apps/host/test/{harness-commands,own-turns}.test.ts`、`apps/web/test/{slash-commands,goal-strip,question-drawer}.test.ts`、`tests/question-limits.test.ts`、`e2e/{slash,harness-command-cache,harness-goal,questions-harnesses,pi}.e2e.ts` |
| 多账号共用会话记录 | `shared-sessions.test.ts`、`apps/web/test/harness-account-dialog.test.ts` |
| 模型服务、密钥与网关 | `providers.test.ts`、`config.test.ts`、`model-gateway.test.ts`、`gateway-tool-search.test.ts`、`agent-env-secrets.test.ts` |
| Git 受限运行器、工作树、分支与待办交付 | `changes-git.test.ts`、`worktrees.test.ts`、`git-{delivery,hunks,pr,routes,sync,clone}.test.ts`、`branch-{switch,routes}.test.ts`、`work-threads.test.ts`、`native.test.ts`、`apps/web/test/workbench-evidence.test.ts`、`e2e/{changes-panel,git-hunks,branch-switch,delivery,task-flow}.e2e.ts` |
| 会话上下文窗口图表 | `tests/{runtime,agent-context}.test.ts`、`packages/harness-acp/test/acp.test.ts`、`apps/web/test/{components-panel,context-tools}.test.ts`、`e2e/context.e2e.ts` |
| 插件页面框、方法调用、设置、托管服务与打包 | `app-frame.test.ts`、`app-pages.test.ts`（Host 与 Web）、`app-plugin-calls.test.ts`、`plugin-{assets,packages,settings,services,service-lifeline,bundle-hashes,cli,dev-reload,npm-staging}.test.ts`、`harness-offers.test.ts`、`tests/{registry,plugin-sdk-testing,plugin-sdk-node}.test.ts`、`apps/desktop/test/desktop-frames.test.ts`、`apps/web/test/{app-plugin-bridge,plugin-settings-group,plugin-services-group,components-settings}.test.ts`、`e2e/app-pages.e2e.ts`（市场验收见 [e2e-and-visual.md](e2e-and-visual.md#插件创作与市场的验收)） |
| Linux 插件管理与飞书自动回复 | `apps/host/test/cli-plugin-admin.test.ts` 验证无界面 Host 的命令行边界、设置页与面板、L3 期间的授权和收紧、离线目录校验，以及飞书开关的设备确认、SSH 提交、过期与撤权。搭配 `plugin-assets.test.ts` 检查重装、未知结果和满额撤销，`plugin-npm.test.ts` 检查并发暂存保护草稿与保留停用状态。`linux-cli.test.ts` 核对包内 esbuild 及离线页面构建。桌面端的 `ssh-control.test.ts` 和 `local-ui.test.ts` 核对目标、手势、转发和回退，Web 的 `remote-control.test.ts`、`app-plugin-bridge.test.ts` 与 `plugin-cache.test.ts` 核对设置页和跨电脑隔离。 |
| MCP、工具网关、终端、听写与模拟器面板 | `mcp-{remote,oauth}.test.ts`、`tool-gateway.test.ts`、`browser-broker.test.ts`、`terminal-{service,routes,environment}.test.ts`、`simulator*.test.ts`、`apps/web/test/{dictation,device-live,device-panel,panel-auto-open}.test.ts`、`apps/desktop/test/desktop-dictation.test.ts`、`e2e/{voice,desktop-dictation,desktop-terminal,desktop-device}.e2e.ts` |
| 客户端安全、桌面壳转发与多电脑状态 | `apps/web/test/{client-security,client-devproxy,host-client,host-scope,host-registry,host-layer,two-computers,computer-switch,computer-lists,computer-remove-warning,cloud-handoff-lid-check,hand-now}.test.ts`、`apps/desktop/test/{desktop-proxy,computers,computer-navigation,ssh-computers,ssh-tools,linux-host,session-handoff,handoff-trail,exchange-timeout,coalesce-changes,phone-reach,updater}.test.ts`、`linux-cli.test.ts` |
| 公共测试辅助（`packages/testkit`、各 `helpers/`） | 完整 `pnpm test` 与 `pnpm test:e2e` |

## 需要显式开启的用例

运行本机真实 CLI 的 `*.live.test.ts` 与关联 e2e 默认全部跳过，仅在本机所有者明确授权后设置对应环境变量执行。所有用例均运行在临时 Host 与临时项目目录，绝不读取用户真实 CLI 登录文件；搭配本地假模型的用例额外隔离 `HOME` / `XDG_*` 与 CLI 配置目录。脱敏后的运行证据可写入 `LATCH_GATEWAY_EVIDENCE_DIR`、`LATCH_AGY_EVIDENCE_DIR` 或 `LATCH_TEAM_EVIDENCE_DIR`。未注明目录的文件位于 `apps/host/test/`：

| 环境变量 | 覆盖用例与验证边界 |
| --- | --- |
| `LATCH_CODEX_GATEWAY_BINARY` | `codex-{chat-gateway,catalog,tool-search,anthropic-gateway}.live.test.ts`（含 600 工具 MCP 客户端搜索）、`e2e/codex-model-gateway.e2e.ts`、`packages/harness-acp/test/codex-no-turn.live.test.ts`（临时 `CODEX_HOME` 无回合建删 thread 与图片清理） |
| `LATCH_CLAUDE_GATEWAY_BINARY` | `claude-gateway*.live.test.ts`、`e2e/claude-model-gateway.e2e.ts`（指向 `claude` 走 SDK，指向 `claude-agent-acp` 走适配器） |
| `LATCH_CLAUDE_DIRECT_BINARY`（已登录 `claude`） | `claude-direct.live.test.ts`（读写、单次拒绝、取消、编辑差异、提问、子 Agent、继续规划与重启恢复）；加 `LATCH_CLAUDE_ADAPTER_BINARY` 时另跑 `packages/harness-acp/test/claude-resume.live.test.ts` 与 `direct-migrate.live.test.ts` |
| `LATCH_CLAUDE_STORE_LIVE`（已登录 `claude`） | `packages/harness-acp/test/claude-store.live.test.ts`：临时项目短提示、原生分叉、列表隔离、重放与转录真删除（仅输出数量与布尔值） |
| `LATCH_CLAUDE_FAST_LIVE`（已登录 `claude`） | `packages/harness-acp/test/claude-fast.live.test.ts`：不发消息时打开再关闭快速模式，换模型后仍关闭，再以标准速度跑一轮短提示 |
| `LATCH_OPENCODE_GATEWAY_BINARY`、`LATCH_DSH_GATEWAY_BINARY`、`LATCH_PI_GATEWAY_BINARY` | `opencode-{gateway,direct}.live.test.ts`、`packages/harness-acp/test/opencode-direct.live.test.ts`（跨 `acp` 与 `serve --stdio` 恢复、强杀 claim 释放、口令不泄露）、`direct-migrate.live.test.ts`、`dsh-gateway*.live.test.ts`、`pi-gateway.live.test.ts`、`gateway-fallback.live.test.ts`、`e2e/harness-model-gateway.e2e.ts` |
| `LATCH_CLAUDE_DIRECT_BINARY` / `LATCH_OPENCODE_GATEWAY_BINARY` / `LATCH_AGY_BINARY` | `packages/harness-acp/test/steering.live.test.ts`：运行中轮次追加（Claude `now`/`later`、OpenCode 工具期追加、Antigravity 同轮分段追加与合并计费）；`LATCH_AGY_BINARY` 另跑 `antigravity.live.test.ts` |
| `LATCH_CODEX_GATEWAY_BINARY` / `LATCH_CLAUDE_GATEWAY_BINARY` | `harness-background.live.test.ts`：一轮结束后留在后台的命令（会话列出、停止后一轮时保留、单独停止） |
| 上述任一网关 CLI 路径 | `gateway-efficiency.live.test.ts`（四轮前缀稳定性、缓存提示、逐层用量、首字节/分块延迟、97% 窗口压缩、429/500/断流/熔断上限）；`attachment-path.live.test.ts`（无视觉服务下按路径交付 PDF 与图片） |
| 上述路径任选 2 个 / 3 个以上 | 2 个以上跑 `harness-move.live.test.ts`（跨引擎往返接力，`LATCH_RELAY_REAL=1` 走真实登录暗号，`LATCH_RELAY_PAIRS` 筛组合）；3 个以上跑 `teams.live.test.ts`（轮流带队并行交回，`LATCH_TEAM_REAL=1` 走真实登录，`LATCH_TEAM_LEADS` 筛带队） |
| `LATCH_TEAM_REAL=1` + `LATCH_TEAM_FLOW=<带队>,<成员1>,<成员2>,<成员3>` | `team-flow.live.test.ts` 与 `e2e/team-real.e2e.ts`：临时 Git 仓库四角色独立工作树、先后依赖、跨范围同行冲突的合并检查、带队验收与主工作区零污染 |
| `LATCH_NO_LOGIN_<ID>=<路径>`、`LATCH_NO_LOGIN_GROK=<路径>` | `gateway-no-login.live.test.ts`（空临时 HOME 免登录）；Grok 另跑 `packages/harness-acp/test/grok.live.test.ts`（MCP 隔离、模型/思考一致、`plan` 模式、会话删除与 `isReplay` 重放，零提示词） |
| `LATCH_SLASH_LIVE=1`、`LATCH_HELPER_LIVE=1`、`LATCH_HELPER_PROPOSALS_LIVE=1` | 配合上述路径分别跑 `packages/harness-acp/test/codex-{commands,skills}.live.test.ts`、`e2e/{codex-compact,codex-skills,pi-commands,helper-live,helper-proposals}.e2e.ts` |
| `LATCH_CODEX_ACTIONS_LIVE=1`、`LATCH_CODEX_DELETE_REAL=1`、`LATCH_CODEX_IMAGE_REAL=1` | 配合 `LATCH_CODEX_GATEWAY_BINARY` 分别跑 `packages/harness-acp/test/codex-actions.live.test.ts`、`codex-delete.live.test.ts`（计费 1 轮并核对 `thread/read` 已不可见）、`codex-image.live.test.ts`（计费生图附件核对） |
| `LATCH_CODEX_QUOTA_BINARY`、`LATCH_CODEX_ACCOUNTS_BINARY` + `LATCH_CODEX_ACCOUNTS_HOME`、`LATCH_CODEX_SPEED_BINARY` | 分别跑 `harness-quota.live.test.ts`（写 `LATCH_CODEX_QUOTA_OUT`）、`codex-accounts.live.test.ts`（共用历史双账号原地无损换号，写 `LATCH_CODEX_ACCOUNTS_OUT`）、`packages/harness-acp/test/codex-speed.live.test.ts`（速度档持久化与归档） |
| `LATCH_LIVE_AGENT_MENTIONS=dsh\|standard\|standard-to-dsh` | `agent-mentions.live.test.ts`：配合 `LATCH_LIVE_DEEPSEEK_KEY_FILE`（`0600`）与可选 `LATCH_DSH_GATEWAY_BINARY` 实测 `deepseek-flash`（计费）跨 Agent 主动/人工 `@` 协作与工具权限收窄 |
| `LATCH_DSH_BINARY` | `packages/harness-acp/test/dsh-mode.test.ts` 与 `dsh-config.test.ts` 的临时家目录 `--dump-config` 校验（零模型调用） |
| `LATCH_COMPUTER_GUIDE_LIVE=codex=…,claude-agent=…,opencode=…` | `computer-guide.live.test.ts`：替换与前置指引 A/B（见 [Mac 与 Xcode 自动化](../mcp/mac-and-xcode.md#给-agent-的指引)），PATH 中 `cua`/`cua-driver` 须替换为只记录替身；支持 `LATCH_COMPUTER_GUIDE_{ARMS,RUNS,VENDOR_FILE,BROWSER,EVIDENCE_DIR}` |
| `LATCH_LIVE_HARNESS` + `LATCH_LIVE_HARNESS_BINARY` | `e2e/harness-acceptance.e2e.ts`：单回合真实浏览器验收（见下节） |

### 单回合浏览器验收

先运行 `pnpm build`，默认以本地假 ACP 验证报告面板与重启重入；实测每次指定 `codex`、`claude-agent`、`pi`、`antigravity`、`grok`、`qwen` 或 `goose` 之一：

```sh
LATCH_LIVE_HARNESS=codex \
LATCH_LIVE_HARNESS_BINARY=/absolute/path/to/codex \
LATCH_LIVE_HARNESS_MODE=todo \
NODE_OPTIONS=--disable-sigusr1 \
pnpm exec vitest run --config e2e/vitest.config.ts e2e/harness-acceptance.e2e.ts --maxWorkers=1
```

默认模式要求只返回 `LATCH-OK`，核对终态、模型/额度/扩展面板并在重启临时 Host 后重入同一会话；`LATCH_LIVE_HARNESS_MODE=todo`（Codex）在「我的 Agent」验收 `latch-skills.propose_todo` 人工采纳与待办跳转。启动环境自动关闭 Claude 与 Antigravity 的自动更新及市场自动安装，保持 Playwright 调试日志与 trace 关闭；设 `LATCH_LIVE_HARNESS_EVIDENCE_DIR` 可保存文字核对后的回复正文裁图，关闭异常时保留临时目录供排查。

## 原生连接、iOS 与 Android 验收

### 原生中继吞吐

`e2e/native-swift-throughput.e2e.ts` 与 `e2e/native-android-throughput.e2e.ts` 在 Swift / Kotlin `:testkit` 夹具与本地中继间插入整形手机侧 RTT 与带宽的 TCP 代理，测量大块连接 1 MiB 连续下载、控制流读取与哑单元比例、分段附件上传吞吐及控制流小请求 RTT，输出 `test-results/native-throughput/{rows,android-rows}.json`。支持 `LATCH_TRANSFER_MATRIX=1`（50/150/300 ms × 20/50/100 Mbit/s 8 MiB 矩阵）、`LATCH_TRANSFER_CASE=<rtt>,<mbps>,<bytes>`、`LATCH_TRANSFER_DIRECTION=download|upload|control` 与 `LATCH_TRANSFER_LEGACY=1`（禁用 `nativeBulkUpload` 对照）。

### 跨子网配对的真机验收

使用独立临时数据目录与工作区启动 Host，将 Mac 与 iPhone 接入两个可互访的不同私网子网（办公 Wi‑Fi 验收时关闭 USB 个人热点）：先核对两端同时出现六位数字并测试「取消」不新增设备；再用新二维码逐位核对一致后在 Mac 系统确认窗批准，随后重启 App 验证「用 Mac 的局域网地址重连」或重扫新码均复用原设备记录。二维码严禁截图。

### 原生重放与恢复

在 macOS 上，`e2e/native-relay-edge.e2e.ts` 会让 Swift 客户端经本地双地址 Workers 中继验证待机前后的连接和正文窗口。运行 `LATCH_RELAY_SOAK=1 pnpm exec vitest run --config e2e/vitest.config.ts e2e/native-relay-edge.e2e.ts -t 'keeps the Swift stream'` 可延长观察期，将 `LATCH_RELAY_SOAK` 设为 2 或 3 可在同一窗口内连续验证多轮。每轮原 SSE 流须在没有用户请求的情况下保持至少 136 秒，平均每轮至少收到三次心跳和两次客户端 PING，首个 PING 及前两次的间隔均须小于 60 秒，待机 20 秒后仍能在原连接上复核窗口、读取快照，且全程只签名一次。

`apps/host/test/{native-replay,native,native-swift,native-push}.test.ts` 与 `e2e/native-swift-relay.e2e.ts` 覆盖：长中文/表情编码次数、正文 7 条与列表 63 条可见业务事件续接、交错聊天室提示合并与超限 checkpoint、HTTP/2 32 帧突发与坏帧去旧游标、`replay-interrupted` 断流防迟到回执与零重绘续接、排队截图跨窗口去重与撤销拦截、选路冷却与错峰拨号，以及本地 HTTP/2 假 APNs 签名投递与失效令牌回退（真机锁屏与灵动岛见 [IOS-NOTIFICATIONS.md](../IOS-NOTIFICATIONS.md)）。长会话尾窗切分由 `task-content.test.ts`、`transcript-window.test.ts` 与 `native-swift.test.ts` 联合校验。

Swift 后台恢复用例对比本机直连和模拟 150 ms 往返延迟。模拟代理在每个方向分别排队，延迟 75 ms 后按接收顺序转发，避免系统时钟跨毫秒时让后一个数据块抢先到达。结果写入 `test-results/native-return/`。

### iOS 模拟器用例

| 开关 | 用例文件 | 作用 |
| --- | --- | --- |
| 无（默认） | `e2e/ios-app.e2e.ts` | 临时 `DerivedData` 免签编译真实 `Latch.app`（不启动），扫描 Mach-O 确认不含 Live 标记与软件密钥符号 |
| `LATCH_IOS_SCREENS=1` | `e2e/ios-screens.e2e.ts` | 编译模拟器专用 `LatchScreens`（软件密钥仅限该 target，由 `pnpm check:boundaries` 守护），在自建模拟器上按 `-LatchScene` 截取浅深色样本，不连 Host |
| `LATCH_IOS_LIVE=1` | `e2e/ios-live.e2e.ts` | `LatchScreens` Live 模式连接 `startTestHost` 临时 Host，供模拟器交互实走 |
| `LATCH_IOS_LIVE=1 LATCH_IOS_LIVE_RELAY=1` | `e2e/ios-live.e2e.ts` | 第一台测试 Host 使用回环自建中继，两段链路各附加 75 ms RTT、限速 20 Mbit/s。模拟器与 Mac 共用 IP，无需允许局域网拨回本机。与 `LATCH_IOS_LIVE_METRICS=1` 同用时，`traffic.json` 同时记录中继连接数、控制连接数与收发字节。配合 `LATCH_IOS_LIVE_PAIR_SECONDS` 检查中继接合。保持运行时，在已打开会话后创建 `<file>.drop-relay` 主动断开中继连接，要求 Host 在 60 秒内看到旧事件流关闭、新中继事件流订阅，时间写入 `pairing-phases.json`。 |
| `LATCH_IOS_QUEUE_UI=<新临时目录>` | `e2e/ios-live.e2e.ts` | 在 `LATCH_IOS_LIVE_DEVICE` 专用模拟器上通过 `pair` / `drain` 控制文件验收双截图排队与原字节交付 |
| `LATCH_IOS_CLIPBOARD_TEST_DEVICE=<UDID>` | `e2e/ios-clipboard.e2e.ts` | 默认仅测随机独立 pasteboard；指定自有模拟器后验证公开剪贴板标记往返与清空 |
| `LATCH_IOS_STAGE_PROBE=<前缀>` | `e2e/ios-pairing-stage.e2e.ts` | 只读公开阶段探针，不改动模拟器或剪贴板 |

- **`ios-screens` 选项与场景族**：支持 `LATCH_IOS_SCENES`（逗号前缀过滤）、`LATCH_IOS_SCREENS_{DERIVED_DATA,DIR,DEVICE}` 与 `LATCH_IOS_SCREENS_KEEP_RUNNING=1`。内置场景覆盖：会话阅读、补页与窗口裁剪（`conversation-*`、`scroll-bench`、`stream-bench*`）、离线时的单个底栏重试按钮与 iPad 标题（`offline-draft`、`conversation-offline`、`conversation-locked-offline`）、输入栏、命令、排队与附件上传（`prompt-*`、`slash-many`、`slash-skills`、`steer`、`attach*`、`reply-quote-draft`、`terminal-draft`）、收件箱、待办与大字号无障碍（`inbox-*`、`workspace*`、`work-*`、`state-*`、`notice-*`、`type-a1-*`、`type-a3-*`）、差异审阅与项目文件（`review*`、`project-files`，其中 `review-large` 测量百文件差异排版耗时）、个人 Agent、团队、多账号与小组件（`agents*`、`agent-*`、`session-team`、`team-*`、`account-*`、`usage-*`、`markdown*`、`pictures`、`push-approval`、`question-reminder`）。注意：无签名构建无 App Group，小组件仅显示提示；iOS 模拟器可能拒绝 Vault Class A 文件保护，真机另验。
- **`ios-live` 选项与控制文件**：支持 `LATCH_IOS_LIVE_HOLD=<文件>`（配 `HOLD_MINUTES` 及 `.pair`、`.wait<n>`、`.revoke<n>`、`.stop<n>`、`.run`、`.fail`、`.received`、`.metrics` 控制文件，状态写 `.info`）、`LATCH_IOS_LIVE_{PAIR_SECONDS,HOSTS,KEEP,DEVICE,DIR}`，以及夹具种子开关 `LATCH_IOS_LIVE_{WORK,HISTORY,AGENTS,ATTACH,ACTIVITY,COMPUTER,METRICS}=1` 与 `LATCH_IOS_SLASH=1`。
- **模拟器安全隔离规则**：
  1. **设备归属**：只关闭与删除本次新建的模拟器，绝不按名称清理历史设备；对 `DEVICE` 指定的已有模拟器仅安装/启停 App、清空剪贴板并在结束时恢复原浅深色。
  2. **连接码与剪贴板隔离**：连接码只经 `devicectl device pasteboard copy` 标准输入写入模拟器剪贴板，用后、换码前与结束时立即清空；因 Simulator 或 DeviceHub GUI 打开时会同步宿主剪贴板，默认无界面运行并在每次写码前检查这两个进程，发现运行即拒写并在 `.info` 记录原因。
  3. **GUI 剪贴板验收**：仅在显式同时设置 `LATCH_IOS_LIVE_GUI_CLIPBOARD=1`、`HOLD` 与专用模拟器时执行——先完整备份 Mac 剪贴板（读不全即中止），完成公开随机串双向同步正控（5 秒）与关闭共享后的负控（10 秒）后才发一次码；仅当两 GUI 均退出且剪贴板仍属本轮测试时恢复备份。
  4. **临时局域网监听**：Live 测试 Host 仅在运行期绑定默认路由私网 IP（不发 Bonjour，配对局域网提示 2 分钟失效）。
  5. **完整文件保护**。模拟器的加密资料库也要求完整文件保护。若系统拒绝设置保护级别（`F_SETPROTECTIONCLASS` 返回 `EPERM`），配对草稿或待提交消息无法落盘，App 会在发请求前停止。恢复文件保护可用性后重测，单独报告该次失败。

### Android 构建与模拟器用例

| 命令 / 用例 | 验证范围 |
| --- | --- |
| `cd native/android && ./gradlew :core:test` | JUnit 4 校验全部共享向量、`EncryptedVault`、`PacedTextReveal`、Markdown 解析（含边写边读）、工具行的状态与输出预览、`/` 的归属、技能补全、会话设置与提问限制 |
| `cd native/android && ./gradlew :app:testScreensDebugUnitTest :app:testProductDebugUnitTest` | 核对两个构建变体的 Agent 投影、主对话归属、待核对命令与失效处理，以及会话命令、清空标记与提问限制 |
| `pnpm test --project @latch-code/host-android` | `apps/host/test/native-android.test.ts`（需 JDK 21 `JAVA_HOME`）：TLS 1.3 mTLS、六位核对码、`outer-pad-v2` 中继、304 ETag、`delta-v2` SSE、看板、个人 Agent、窗口续期与撤销墓碑 |
| `e2e/android-app.e2e.ts` | 构建 `assembleProductDebug`，核对开源与品牌许可声明，并扫描全部 `classes*.dex` 确认不含 `ScreensStage`、`LiveSoftwareKeys`、`RenderProbe` 等测试符号 |

模拟器交互验收仅使用 `codes.latch.android.screens` 变体与本次新建、用毕即删的 AVD，连接 `startTestHost`（端口 `0`）或通过 `--es latch_scene <prompt-queue|question|question-form|question-async|question-async-finished|agent-home|agent-first|agent-starting|agent-unconfirmed|agent-retry|agent-chat|agent-sources|project-desk|project-desk-result|project-desk-room|slash-harness|slash-search|slash-skills|slash-draft|slash-unlisted|slash-built-in|goal|goal-blocked|context-clearing|context-cleared|question-limits|reply-written|tool-rows|session-config|session-config-readonly|session-config-saving|turn-limit|turn-exited|background|background-several|background-rows|stop-now|queue-interrupt|message-delivery|approval-warning|line-diff>`、`--es latch_theme <light|dark>` 与 `--es latch_language en` 验收布局与运行时字节码。

## 性能测量

性能用例默认全部跳过，读数仅用于同一台机器、安静窗口下的前后对比；未开启 `*_ENFORCE*` 开关时不作门禁（`e2e/document-performance.e2e.ts` 除外：它先 `pnpm build`，使用 `packages/testkit/src/documents.ts` 内存生成的样例强制核对首屏预算（CI 运行器上只核对窗口化与页数，不核对用时），未传 `LATCH_DOCUMENT_REFERENCE_DIR` 原生导出 PNG 时标记 `unverified-original-application-fidelity`）。

| 启用开关 | 用例 / 目标 | 核心指标与常用选项 |
| --- | --- | --- |
| `LATCH_DESKTOP_IDLE_BENCH=1` | `e2e/desktop-idle.e2e.ts` | macOS Electron 显示 20m / 隐藏 15m / 恢复 10m（`LATCH_DESKTOP_IDLE_{PHASE_MS,SAMPLE_MS,LABEL}`），采样内存、CPU、JS 堆、DOM/监听器与 GC 后留存内存 |
| `VITE_LATCH_UI_PERF=1` | `packages/ui/test/v9-performance.test.tsx` | 组件每帧脚本耗时；`VITE_LATCH_UI_PERF_ENFORCE=1` 开启 8 ms 预算断言 |
| `LATCH_WORKSPACE_SOAK=1`、`LATCH_LARGE_HISTORY_BENCH=1` | `e2e/workspace-stability.e2e.ts` | 跨全部分区循环切换后的 GC 堆/节点/监听器留存；8 轮长回复流量及切换会话后旧详情数组弱引用回收（至多保留 1 份） |
| `LATCH_ACP_SESSION_BENCH=1` | `e2e/acp-session-performance.e2e.ts` | 20 轮与 5,000 轮合成历史下的首帧发送反馈、Agent 实收延迟与事件循环延迟（`LATCH_ACP_SESSION_{SAMPLES,PROFILE,LABEL}`） |
| `LATCH_SPACE_BENCH=1` | `e2e/space-performance.e2e.ts` | 60 行侧栏旁打字帧耗时、双会话切换与 25 会话冷打开/悬停预热对比（`LATCH_SPACE_{LABEL,SOAK,THROTTLE}`）。`LATCH_SPACE_SOAK=1` 时，切换后若输入检查失败，保留切换和内存样本到 `*-switches-only.json`，测试仍失败。 |
| `LATCH_ENTRY_BENCH=1` | `e2e/session-entry.e2e.ts` | 逐帧记录进会话正文位移、像素变化与请求数（`LATCH_ENTRY_{DELAY,BUSY,CPU,LABEL}`） |
| `LATCH_EVERYDAY_BENCH=1` | `e2e/everyday-performance.e2e.ts` | 100 会话已热身工作台上的滚动、悬停、切会话、打字、侧栏/面板/菜单动作的帧间隔、Event Timing 与样式计算量（`LATCH_EVERYDAY_{VIEWPORT,CPU,LABEL,TRACE,ENFORCE_BUDGET}`） |
| `LATCH_STREAM_BENCH=1` | `e2e/stream-performance.e2e.ts` | 流式回复帧脚本、长任务、边流边打字与 React 提交计数（`LATCH_STREAM_{LABEL,TRANSPORT,PROFILE,QUIET,MOTION,ENFORCE_BUDGET,VIEWPORT,DRAWING,TYPING,RENDERS}`） |
| `LATCH_BACKDROP_BENCH=1` | `e2e/backdrop-performance.e2e.ts` | 起始页背景在 1440×900 与 2560×1440@2x 下的帧间隔、GPU/渲染耗时与打字响应（`LATCH_BACKDROP_{LABEL,SECONDS,THROTTLE,ONLY,SHOTS}`） |
| `LATCH_NATIVE_CADENCE=1` | `apps/host/test/native-{swift,android}.test.ts` | `large-history publication cadence`：长历史流式发布的节流比例与延迟 |
| `LATCH_IOS_SCREENS=1` + `LATCH_IOS_SCENES=stream-bench*\|scroll-bench` | `e2e/ios-screens.e2e.ts` | SwiftUI 48 轮历史下流式 `body` 求值计数、Markdown 解析耗时与匀速露出均匀度（`LATCH_IOS_REVEAL_OFF=1` 对照）；滚动补页用 `-LatchScrollBench <UUID>` 读容器 `tmp/scroll-bench-<UUID>.json`（先核对 `prependsDelta > 0` 与 `anchorTracked`） |
| Android `--es latch_bench stream-bench` | `codes.latch.android.screens` | Compose 48 轮历史下流式重组计数（历史轮目标为 0）、Markdown p50/p95 与帧间隔，写 `cache/render-<nonce>.json` |

### Host 性能基线

`pnpm --silent perf:host` 无需构建或浏览器，在临时目录生成约 200 个合成 ACP 会话（最大约 50 MB；`--quick` 缩小为 40 个 / 10 MB），先后冷启动两个测试 Host 并将 JSON 报告写到 stdout（`--out <文件>` 落盘，`--shape plain|dense`、`--density <倍数>`、`--data-scope files|all`、`--draft`、`--profile-dir <目录>` / `--no-profile`）：

- 依次测量五个阶段：`opens`（冷打开最大 5 个会话及 `If-None-Match` 复读、点开 6 个会话与翻旧页）、`start`（第二个 Host `startServer` 冷启动耗时与 GC 前后内存）、`reads`（快照与大中小会话尾页/整份读取）、`stream`（最大会话 500 段文字 + 4 次工具调用的帧字节与关闭原因）、`idle`（空闲保活 30 秒帧数与内存）。
- 各阶段记录事件循环延迟、[停顿归因](../STREAMING.md#流量计数)（`held`）与源码映射换算后的 CPU Profile（`topSelf`、`topOwn`、`topTotal`、`busyRuns`）；前后对比须保持 `meta.shape`、`meta.sizes` 与 `meta.profiled` 一致，留存内存以 `memoryAfterGc.heapUsed` 为准。

### Harness 驱动性能基线

`pnpm --silent perf:harness`（支持 `--quick`、`--out <文件>`）在零网络临时目录测量 `@latch-code/harness-acp` 五条进程内热路径：`eventStream`（NDJSON 流式分帧吞吐）、`protocolTrace`（轨迹脱敏与 HMAC 假名缓存微秒延迟）、`toolAndSubagentMapping`（1 MiB `rawInput` 工具合并与 200 步子 Agent 快照更新）、`acpStore`（2,000 行会话冷加载与改一行后的提交）、`projectConfigFingerprint`（8 层目录向上指纹扫描耗时）。

### 打开会话的画面

`pnpm --silent perf:open --frames <目录>`（需先 `pnpm build`）在 `--shape dense` 合成会话上驱动真实浏览器覆盖三类情形：`sessions`（`first`、`cold`、`ahead`、`return`、`coldAgain`、`huge`、`hugeAgain`、`load`）、`shell`（`overview*`、`changes*`、`agents*`、`code*`、`settings*`、`loadHome`）与 `running`（`running`、`runningLeft`、`runningAgain`、`runningPressed`、`runningLoad`）。每项输出从点击到请求收发（`request`）、首帧正文（`content`）、等待期画面类别（`waiting`）、静止时刻（`settledAt`）、布局偏移与逐帧位移变化，并在 `--frames` 下写出变化帧与缩略对比图 `<情形>.jpg`；支持 `--store`、`--ui-dir`、`--viewports`、`--schemes`、`--cases`、`--repeat`、`--hold-ms`、`--cpu` 与 `--quick`。

## 项目工作台

先在独立工作区构建。安全用例使用临时 Host 与本地模型夹具。按影响范围分别运行下列文件，不与其他测试或构建并行。

```sh
pnpm exec vitest run --config vitest.config.ts apps/host/test/project-coordinators.test.ts apps/web/test/project-workbench.test.ts
pnpm exec vitest run --config e2e/vitest.config.ts e2e/project-workbench.e2e.ts
LATCH_ELECTRON_E2E=1 pnpm exec vitest run --config e2e/vitest.config.ts e2e/multi-host-list.e2e.ts
```

重点核对项目和个人数据范围、角色版本变化、丢回执重试、重启、迟到交回、派发入账与复用、回到原草稿和焦点。改变原生投影时运行 Swift 与 Android 的配对夹具。专用截图变体的 `project-desk` 场景覆盖有无统筹、查看任务、角色设置、直接派发提示、首条消息待确认以及不同尺寸和配色。首发中断测试区分已接收、确认未启动和原 Harness 缺失，分别验证恢复、经人核准后换期和保留原请求。截图用虚构资料。检查实际文字与可达操作，不能只检查是否有像素。

`LATCH_PROJECT_STORE_BENCH=1` 运行 `apps/host/test/project-coordinators.test.ts` 的持久化测量。在临时目录分别创建 24、256 个统筹项目，后者含 10,000 份回执。每个项目有 8 条记忆。记录摘要、写盘、同请求重试和重新打开的耗时，检查重试未重复生效、其他项目不变、重启后版本可读。结果只含规模和时间，不含正文。

`LATCH_PROJECT_BENCH=1` 运行 `e2e/project-workbench.e2e.ts` 的多项目切换，`LATCH_SPACE_LABEL` 区分样本。核对项目打开和侧栏预览耗时、草稿、无关读取与写入。项目从点击计时，侧栏收起后分别悬停预览两个列表，耗时包含悬停等待（`filterTrigger: hover-preview`）。点击空间图标会离开项目页，另由往返场景验收。设置 `LATCH_PROJECT_CPU=4` 让浏览器 CPU 降速四倍。可用 `LATCH_PROJECT_PROFILE=1` 单独采样，不与正常计时混用。另设 `LATCH_PROJECT_SOAK=1` 时切换 480 次，空闲 120 秒，记录垃圾回收后的堆、DOM、监听器和主线程占用，再回到原草稿。`LATCH_PROJECT_SOAK=extended` 使用同一流程切换项目 2,880 次、侧栏 5,760 次，之后连续空闲 10 分钟。`LATCH_EVERYDAY_ENTRY=1` 运行 `e2e/everyday-performance.e2e.ts` 的首屏测量。报告分开列出有无浏览器缓存的首个可编辑帧、资源数和传输量。比较两版要用相同机器、数据、浏览器与降速参数，交替顺序重复测量，并单独检查普通聊天、长历史、切换和空闲。

`apps/host/test/session-follows.test.ts` 核对设备和项目访问、版本、游标与幂等。`apps/host/test/agent-rooms.test.ts` 核对计划受众、接力和决定。`agent-room-replies.test.ts` 覆盖首位成员失败仍启动其余点名成员、单条答复幂等、排队后复核受众及保留摘录限制。改 `room-collaboration.ts` 时，把 `room-sequences.test.ts` 开头的 `SEQUENCES` 调大再跑一遍。`project-coordinators.test.ts` 检查从同项目已保存答复记入决定不会再启动成员。网页用例另核对旧 Host、普通草稿隔离、失败保留文字，以及按触发消息定位接力与重试。`e2e/agent-collaboration.e2e.ts` 在临时 Host 上用本地模型夹具覆盖实际读取、跟进提示、聊天室追问、决定转任务、试用角色和多来源验收。验收覆盖多屏切换、断线重读期间隐藏旧内容、跨项目移除摘录后只发送问题、失联后复用回执、发回行级反馈与人工复核。`apps/host/test/work-item-routes.test.ts` 检查待处理、已发出或 Agent 声称已修都不能替代人的复核。截图保存到 `test-results/agent-collaboration/`。
