---
description: 测试命令、测试位置与按改动选择回归索引，测试辅助与接缝（假 ACP Agent、回放与录制），启动脚本子进程用例，构建产物与仓库检查，供应链金丝雀，持续集成、Git 钩子与人工确认规范。
sources:
  - vitest.config.ts
  - e2e/vitest.config.ts
  - lefthook.yml
  - .github/workflows
  - package.json
  - scripts/check.ts
  - scripts/verify-plan.ts
  - scripts/agent-docs.ts
  - scripts/doc-hygiene.ts
  - scripts/supply-chain.ts
  - pnpm-workspace.yaml
  - pnpm-lock.yaml
  - packages/testkit/src
  - packages/testkit/fixtures
  - packages/testkit/vectors
  - apps/host/scripts/host-bundle.ts
---
# Latch 测试指南

测试统一使用 Vitest；Playwright 仅在 Vitest 内驱动真实浏览器与 Electron。

所有测试遵守以下不变量：

- 只用临时目录、端口 `0`（或临时选出的空闲端口）、本地假模型服务、假 ACP Agent 与测试确认后端。
- 不读取用户密钥，不调用付费模型，不启动真实 Agent CLI（显式开启的实测用例除外，见[需要显式开启的用例](testing/regression-and-native.md#需要显式开启的用例)）。
- 不使用默认数据目录、`.runtime*/` 或端口 `4317`，不停止或重启用户正在运行的 Host。
- 不读写系统剪贴板（iOS 模拟器显式开启的 GUI 剪贴板验收除外），不投递系统通知，不弹出真实系统确认表单。
- 配置、清单与文档的字面内容直接阅读，不为它们写字面断言。
- 对安全边界、协议编解码、窗口裁剪、队列与文本解析等不变量，使用 `@latch-code/testkit/property` 的确定性随机属性测试（`forAll` + `gen` + 最小反例收缩）在 `*.property.test.ts` 中覆盖，不引入额外依赖。
- 异步结果等待真实事件、回执或可观察状态，不用固定 `sleep` 猜完成时间；竞争用例先等目标步骤进入再放行下一步，清理阶段等待真实关闭或进程退出。
- 过期、重试与合并窗口通过注入时钟或 Vitest 假定时器推进；只替换所测逻辑的时钟并在结束时恢复，避免冻结真实网络与子进程。
- 普通单测只断言行为、容量与预算，不附带无判定作用的采样报表；确需性能上限的用例须注明守护约定与运行条件。
- 外部夹具编译放在 `globalSetup` 或所需用例的 `beforeAll`，使用构建自身的超时预算。

| 专题子文档 | 范围 |
| --- | --- |
| [按改动选择回归与原生测试](testing/regression-and-native.md) | 改动路径到定向单测/e2e/安全向量的映射、显式开启的真实 CLI 用例、单回合浏览器验收、原生中继吞吐、跨子网真机配对、原生重放、iOS/Android 模拟器与性能基线 |
| [e2e 与视觉验收](testing/e2e-and-visual.md) | 浏览器 e2e、组件测试（浏览器模式）、`data-capture="still"` 视觉截图与基线对比、Electron e2e、应用包定向验收、插件创作与市场验收、保留测试输出 |

## 命令

所有命令在仓库根目录运行，并显式传入 `--config`（Vitest 不会向上查找配置文件）：

```sh
pnpm check:quick                             # fmt:check、lint、typecheck、check:boundaries、check:agents
pnpm check                                   # check:quick 加 knip 与 test；每项都运行，最后逐项汇报
pnpm check -- --plan                         # 只列出改动要求的检查，不运行；--full 全量（所有者要求时）；--base <ref> 比较基准提交
pnpm typecheck                               # tsc -b
pnpm lint                                    # oxlint；导入边界、循环导入与运行环境全局变量为错误，其余只报告
pnpm fmt:check                               # oxfmt 检查；pnpm fmt 写入，不处理 Markdown 与 packages/testkit/vectors/
pnpm test                                    # 各项目的单元与集成用例，默认超时 15 秒
pnpm test --project @latch-code/host         # 只运行单个项目，名称见「测试位置」
pnpm build                                   # host、web、relay，macOS 另有确认组件；e2e 读取 dist/web
pnpm --filter @latch-code/e2e exec playwright install chromium   # 或用 LATCH_BROWSER_PATH 指定本机 Chrome
pnpm test:e2e                                # e2e/*.e2e.ts，文件依次运行，用例与钩子超时 120 秒
pnpm check:boundaries                        # workspace 项目的运行环境与依赖方向边界
pnpm knip                                    # 未声明或无法解析的导入即失败，其余只报告
pnpm check:supply                            # 供应链策略与安装金丝雀
pnpm audit                                   # 检查锁文件中的已知漏洞，含开发和可选依赖
pnpm check:workflows                         # actionlint 与 zizmor 检查 .github/
pnpm check:agents                            # AGENTS.md、CLAUDE.md、技能与 docs/ 的结构与字节预算
pnpm docs:affected                           # 列出改动可能波及的 docs/ 与 AGENTS.md；支持 --base <ref>
pnpm security:scan                           # 扫描新增行中的秘密形状与禁用 API；支持 --base <ref>
pnpm agents:sync                             # 同步 .claude/skills/<名称> 到 .agents/skills/<名称> 的相对符号链接
pnpm build:presence                          # 按源码时间戳增量构建 macOS 确认组件

pnpm exec vitest run --config vitest.config.ts <目录>/<name>.test.ts
pnpm exec vitest run --config vitest.config.ts <目录>/<name>.test.ts -t '<分组> > <用例>'
pnpm exec vitest run --config e2e/vitest.config.ts e2e/<name>.e2e.ts
LATCH_ELECTRON_E2E=1 pnpm exec vitest run --config e2e/vitest.config.ts e2e/desktop.e2e.ts   # 仅 macOS
```

- `-t` 匹配以 ` > ` 连接的完整分组与用例名。
- `@latch-code/web` 在 Node 中运行；`@latch-code/ui`、`@latch-code/ui-touch` 与 Chromium e2e 使用 Playwright Chromium，或经 `test -x "$chrome"` 核实后临时传入 `LATCH_BROWSER_PATH="$chrome"`。`tsx` 若因临时路径过长在 `.pipe` 报 `listen EINVAL`，用 `mktemp -d /tmp/latch-XXXXXX` 为该命令设置短 `TMPDIR`。
- e2e 常用环境变量：`LATCH_BROWSER_PATH`（本机 Chrome）、`LATCH_E2E_UI_DIR`（页面目录，默认 `dist/web`）、`LATCH_ELECTRON_E2E=1`（桌面端用例）、`LATCH_E2E_SIMULATOR` / `LATCH_E2E_LIVE_DEVICE` / `LATCH_E2E_LIVE_UDID`（`desktop-device.e2e.ts` 本次新建的 `latch-` 模拟器，结束后由创建者清理）。
- e2e 等待动效静止一律使用 `motionEnded`（`e2e/helpers/layout.ts`），不等待整页 `Animation.finished`（收起的侧栏或被遮挡层中的动画在重现前不会结算）。
- 原生链路编译要求 Go `1.26.x ≥ 1.26.10` 或 `1.27.x ≥ 1.27.3`（`LATCH_RELAY_GO` 可指定编译器路径，构建不联网下载模块，交叉编译与 `go version` 校验保留 `HOME` 供 `goenv` 定位 `.go-version`）。

### 保留测试输出

默认在前台直接运行测试。确需落盘完整日志时，确认输出已脱敏后在 `umask 077` 的 `/tmp/latch-check.XXXXXX` 私有目录捕获输出，并在失败时回传末尾 60 行（上限 8 KiB）与原始退出码。[详见 e2e 与视觉验收](testing/e2e-and-visual.md#保留测试输出)。

### 测试位置

单元与集成用例位于各项目的 `test/`，在 `vitest.config.ts` 中按包名声明为独立 project，工作目录均为仓库根：

| project | 目录 | 说明 |
| --- | --- | --- |
| `latch` | `tests/` | `@latch-code/core`、`@latch-code/sdk`、根包再导出与仓库脚本 |
| `@latch-code/host` | `apps/host/test/` | Host、内置插件与启动/运维脚本 |
| `@latch-code/host-swift` | `apps/host/test/native-swift.test.ts` | Swift 原生核心互操作（独立 globalSetup 编译 Swift 夹具） |
| `@latch-code/host-android` | `apps/host/test/native-android.test.ts` | Kotlin 原生核心互操作（需 JDK 21 `JAVA_HOME`，独立运行 `:testkit:installDist`） |
| `@latch-code/web` | `apps/web/test/` | Node 字符串渲染；需 DOM 的编辑器用例在文件头声明 `// @vitest-environment happy-dom` |
| `@latch-code/desktop` | `apps/desktop/test/` | CommonJS 模块经 `createRequire` 加载，不启动 Electron |
| `@latch-code/harness-acp` | `packages/harness-acp/test/` | ACP 驱动、协议映射与回放/录制器 |
| `@latch-code/app-sdk` | `packages/app-sdk/test/` | 插件隔离页面桥 |
| `@latch-code/ui`、`@latch-code/ui-touch` | `packages/ui/test/` | 真实无头浏览器组件与触屏隔离用例 |
| `@latch-code/site` | `apps/site/test/` | 官网 Astro 真实构建、SEO 与链接校验；仅改 `apps/site/` 时只跑它 |
| `@latch-code/link-wire`、`@latch-code/link-client`、`@latch-code/relay` | `packages/link-*/test/`、`apps/relay/test/` | 原生传输与盲中继，共享 `link-v1.json`，只连本地端口 `0` |
| `@latch-code/e2e` | `e2e/`（`e2e/vitest.config.ts`） | 浏览器、Electron、原生模拟器与构建包端到端验收 |

升级 Vitest、移动或改名测试文件前后，使用 `pnpm exec vitest list --config <配置> --staticParse=false --json=<文件>` 导出完整展开后的用例集合并逐项比对增减（静态解析不会展开 `it.each`）。

### 组件测试（浏览器模式）

`@latch-code/ui` 与触屏专用的 `@latch-code/ui-touch` 使用 Vitest 浏览器模式在无头 Chromium/Chrome 中运行，纳入 `pnpm test`（合并运行用 `--project '@latch-code/ui*'`）。[详见 e2e 与视觉验收](testing/e2e-and-visual.md#组件测试浏览器模式)。

## 按改动选择回归

验证分两档（规则见 `scripts/verify-plan.ts`）：日常改动按 `pnpm check -- --plan` 只跑 `check:quick`、受影响包及其下游单测、文案扫描、匹配文件或核心流程（`FLOW_E2E`）的定向 e2e 与安全用例，不跑全量；`pnpm check -- --plan --full` 仅在所有者要求（如发版前）时执行。路径匹配不到但受界面流程、共享协议或桌面壳波及的补充规则、完整定向安全矩阵、真实 CLI 与原生端验收，[详见按改动选择回归与原生测试](testing/regression-and-native.md#按改动选择回归)。

### 性能测量

性能用例与 `pnpm --silent perf:host`、`perf:harness`、`perf:open` 基线默认跳过，读数仅供同机安静窗口前后对比（未开启预算断言时不代表达标）。开关矩阵与测量指标[详见按改动选择回归与原生测试](testing/regression-and-native.md#性能测量)。

## 测试辅助

测试辅助位于 `@latch-code/testkit`（`packages/testkit/`），仅限测试导入，不反向导入 Host。夹具默认注入由 `examples/` 生成的官方目录归档（`keepOfficialCatalog`），令市场与 `catalog/*` 无需联网访问 GitHub；传 `officialCatalog: false` 可模拟从未读过目录的 Host。

`startTestHost` 在三处按各自模块边界绑定 `startHostFixture`（修改其一时须同步其余两处）：

| 绑定文件 | 使用方 | `startServer` 来源 |
| --- | --- | --- |
| `apps/host/test/helpers/host.ts` | Host 单测 | 相对路径 |
| `e2e/helpers/host.ts` | e2e 用例 | `@latch-code/host` |
| `apps/desktop/test/helpers/host.ts` | 桌面壳单测 | `@latch-code/host` |

浏览器辅助位于 `e2e/helpers/`：`browser.ts`（登记与连接）、`layout.ts`（可达性、层叠边界、溢出与 `openSession`）、`prompt.ts`（CodeMirror 草稿与选区）、`visual.ts`（固定时钟、`stillMotion` 与像素对比）、`security.ts`（样式注入下安全界面不变）。testkit 另导出 `FAKE_ACP_AGENT`、`FAKE_CODEX_APP_SERVER`、`FAKE_PI_AGENT`、`FAKE_MCP_STDIO`、`startFakeModels`、`startFakeMcpHttp`、`startFakeOAuth`、`installFakeGh`、`serveGitHttp`（进程内只读 Git smart HTTP）、`writeFakeHistory` 与 `documentFixtures`。

### `startTestHost()`

将 `startHostFixture(start, options)`（`packages/testkit/src/host.ts`）绑定到 `startServer` 并在进程内启动隔离 Host：

- 数据目录、工作区、运行目录与 TLS 材料均建在短前缀临时目录（确保 `host.sock` 不超 macOS 104 字节上限），`close()` 关闭服务并清理整个目录。
- 默认 `port: 0`、`demo: true`、`uiDir: 'dist/web'`、`rateLimits: 'relaxed'`、`presenceMode: 'approve'`。未传 `commandDirectories` 时按名找不到外部命令；未传 `cliStore` 时不读写外部 CLI 存储；`seed({ dataDir, workspaceRoot })` 仅用于写入手写旧版文件（如 `src/legacy-agents.ts`）。
- 支持三种监听入口：`'unix'`（`host.sock`，携带 `Latch-Device` 设备认证请求头）、`'loopback-tcp'`（`h-<hostId>.localhost`，Cookie `latch_<hostId8>`）、`'tls'`（需 `tls: true` 或 `TlsListenerOptions`，`https://latch-test.localhost:<port>`，Cookie `__Host-latch_<hostId8>`）。
- 提供 `enroll()`（非 `unix` 未给邀请时自动创建不含 `approve:elevated` 与 `secrets` 的邀请）、`invite()`、`raw()`（不跟随重定向）；返回的 `TestDevice` 支持 `request()`、`json()`、`confirmed()`（遇 403 `stepup-required` 自动经测试确认后端批准并带 `x-latch-confirmation` 重试）、`renew()` 与 `addFolders()`。

### `createTestPresence()`

`packages/testkit/src/presence.ts` 实现与 `PresenceBackend` 同形的测试确认后端，支持 `approve`、`deny`、`unavailable` 与 `manual`（请求入队，由 `approveNext()`、`denyNext()`、`timeoutNext()` 依次结算），可在用例中途切换模式并读取已审请求记录。

### `makeTestTls()`

`packages/testkit/src/tls.ts` 调用 `/usr/bin/openssl` 为 `latch-test.localhost` 生成自签名 P-256 证书（私钥 `0600`，显式使用 `-pkeyopt ec_param_enc:named_curve` 以兼容 Chromium）；Node 端信任返回的 `ca`，浏览器上下文启用 `ignoreHTTPSErrors: true`。

### `enrollBrowser()`

`e2e/helpers/browser.ts` 的 `enrollBrowser(page, testHost, { name, scopes, url })` 先经 `host.sock` 签发回环邀请，再在真实连接页打开 `#pair=` 完成登记并等待工作区就绪（`manual` 确认模式下自动放行确认）；`browserLaunchOptions()` 统一处理无头启动参数与 `LATCH_BROWSER_PATH`。

### 共享向量

`packages/testkit/vectors/` 由多端实现共同校验，修改任一编码须同步更新向量与全部实现（见根 `AGENTS.md`「共享安全编码」）：

| 向量文件 | 校验端 |
| --- | --- |
| `security-v1.json` | Host、Web、桌面主进程、Swift/Kotlin 核心与 macOS `latch-presence --self-test` |
| `link-v1.json`、`padding-adaptive-v1.json` | `@latch-code/link-wire`、`@latch-code/link-client`、`@latch-code/relay` 及 Swift/Kotlin 核心 |
| `task-delta-v1.json`、`slash-match-v1.json`、`shell-unwrap-v1.json` | TypeScript、Swift（`native-swift.test.ts`）与 Kotlin（`:core:test`） |
| `board-v1.json` | 等待人工判定：Host `waitKindOf`、Web `waitsOnYou`、桌面端 `attentionOf` 与原生核心 |
| `room-fold-v1.json` | 聊天室一轮里收起哪些步骤：Web、Swift 核心与 Android |
| `line-diff-v1.json` | Web（`client-diff.test.ts`） |

### 文件内的约定

- 用 `cleanups` 数组配合 `afterEach` 逆序释放资源；临时目录用 `mkdtemp(join(tmpdir(), …))`；异步轮询用 `vi.waitFor` 或必须 `await` 的 `expect.poll`（含 `resolves`/`rejects`）。
- `vi.fn` 与 `vi.spyOn` 在用例内创建；`vi.stubGlobal` 与 `vi.spyOn` 在 `afterEach` 或 `finally` 中恢复。
- 模型服务仅用本地回环 HTTP 服务或脚本化 `FetchLike` 模拟；时间推进使用注入时钟（如 `apps/host/test/helpers/manual-clock.ts`）。

## 测试接缝

| 接缝 | 位置 | 用途 |
| --- | --- | --- |
| `now` | `ServerOptions`、`DeviceStore`、`EnrollmentService`、`PresenceService`、`AuditLog`、`createShellProxy` | 凭据续期/过期、宽限期与本机确认超时时钟 |
| `clock` | `ServerOptions`（传给运行时与 Harness） | 消息与运行记录时间戳及 `hostTime`，与 `now` 解耦 |
| `rateLimits` | `ServerOptions` | `startTestHost` 默认 `'relaxed'`（放大 100 倍）；限流单测显式传 `'default'` |
| `allowLocalPeers` | `TlsListenerOptions` | 仅测试开启，允许本机回环/网卡连接 HTTPS 入口 |
| `egressAllow`、`egressLookup` | `ServerOptions` | 进程级附加出站白名单（不写 `policy.json`）与注入 DNS；测地址确认本身时不传 `egressAllow` |
| Provider `fetch` | `providerPlugin`、`listProviderModels`、`checkProvider` | 验证内置模型协议仅经注入 `fetch` 出站且不跟随重定向 |
| `presence`、`hostName`、`runtimeParent`、`codeRoot` | `ServerOptions` | 注入测试确认后端、固定截图电脑名、隔离运行目录与代码根目录 |
| `fs` | `DeviceStore.open`、`AuditLog.open` | 注入写入失败与短写 |
| `classifyToolCall` | `createRuntime(options)` | 自定义风险分级（异常或未知值按 R2 处理） |
| ACP 选项 | `createAcpAgentPlugin(definition, options)` | 缩短取消、停止、重启与请求超时（如 `acp.test.ts` 的 `FAST`） |

### 假 ACP Agent

`packages/testkit/fixtures/` 提供按公开协议手写的确定性替身进程，不调用真实模型：

| 替身文件（导出常量/辅助） | 扮演对象 |
| --- | --- |
| `fake-acp-agent.mjs`（`FAKE_ACP_AGENT`） | ACP v1 Agent；以 `app-server` 启动时切为假 Codex |
| `fake-codex-app-server.mjs`（`FAKE_CODEX_APP_SERVER`） | Codex `app-server` |
| `fake-pi-agent.mjs`（`FAKE_PI_AGENT`） | pi `--mode rpc`；`FAKE_PI_EXTENSION=1` 装上一个扩展（`x-ask <JSON>` 发出任意扩展提问），`FAKE_PI_GOES_ON=1` 不答复停止，`FAKE_PI_STAYS=1` 拒绝切换会话 |
| `fake-mcp-stdio.mjs`（`FAKE_MCP_STDIO`） | stdio MCP 服务器（HTTP/OAuth 替身见 [MCP.md](MCP.md#测试替身)） |
| `fake-gh.mjs`（`installFakeGh`） | 隔离 PATH 下的假 `gh`（模拟按事件自动开始只读列表与交付命令，遇 token 参数或环境变量即记违规） |

- `fake-acp-agent.mjs` 将跨进程状态与逐行日志写入 `FAKE_ACP_STATE` 与 `FAKE_ACP_LOG`；仅在 `shell-edit`、`FAKE_ACP_EDIT_QUEUE`、模拟 Qwen 设置或 `FAKE_ACP_DSH_LOG` 时写临时文件，仅在 `model` 轮次请求客户端指定的本地假模型服务（`startFakeModels()` 监听 `127.0.0.1`，只记录请求密钥与请求头名，不记头值）。
- 支持 `--dump-config`（模拟 `dsh`，可用 `FAKE_DSH_DUMP` 覆盖）、Qwen `deleteSession` 与 goose 扩展移除；行为由 `FAKE_ACP_*` 环境变量与首词指令驱动。提示词 `steps <JSON>` 按顺序执行 `say`、`update`、`notify`、`request`、`await`、`wait`、`stop`、`error` 与 `later`（答复提示词之后再发，`after` 为毫秒），`$SESSION` 换成会话 ID，`request` 带 `quiet` 时不把答复写进回复，用来编排协议外的提问、目标与自己开始的轮次；`FAKE_ACP_COMMAND_STEPS` 给某条命令配同样的步骤，`FAKE_ACP_ANSWERS` 给私有方法配回答，`FAKE_ACP_CAPS` 含 `fork`、`title` 时声明对应的 ACP 能力（v1 与 `FAKE_ACP_V2=1` 相同），`FAKE_ACP_CAPS_META` 写进 `agentCapabilities._meta`。`FAKE_SECRET` 与 `FAKE_ACP_DUMP_ENV=1` 专用于校验 stderr 脱敏与环境白名单（`latchEnv` 必须为空）。`acp.test.ts` 用 `expectedLaunchHash` 代替 Host 确认。

### 回放与录制

`packages/testkit/fixtures/replay/<预设>/<场景>.ndjson`（大版本差异放 `<预设>/<大版本>.x/`）保存确定性协议帧：首行 `transcript_start` 记录预设、场景、`source`（`hand-written` 或 `recorded`）、`basis` 与 `steps`；后续帧为 `expect_outbound`、`emit_inbound` 或 `runtime_exit`（支持 `<any>` 与 `<workspace>` 占位，pi 标 `protocol: "pi-rpc"`）。

1. **日常与 CI 回放（零真实 CLI）**：`packages/harness-acp/test/replay.test.ts` 仅启动 `fixtures/replay-agent.mjs`（`REPLAY_AGENT`）逐帧比对并将差异写入 `REPLAY_STATUS`，不联网、不读钥匙串或登录目录。`handshake` 场景只运行 `probeAgent`，校验发出帧一致、版本与登录命令未执行、协议就绪，且 `initializeResult` 未因 schema 不符静默丢弃已知字段。
2. **所有者沙箱录制（仅 macOS 手动执行）**：`pnpm harness:record -- --harness <预设> --scenario <场景>`（或 `--all` 批量录制已安装预设的 `handshake`）在 `sandbox-exec` 中启动目标程序：
   - 启动前先实测确认沙箱已阻断一次外网连接和一次本机其他端口连接，否则拒绝启动 Agent；`HOME` 与 `XDG_*` 指向全新临时目录，阻断钥匙串与各 CLI 登录目录（若可执行文件位于受限目录下的版本子目录，仅对该程序路径恢复只读与祖先元数据）。
   - `handshake` 场景**完全禁网**（仅保留本机 unix 套接字），不建会话、不发提示词，仅保留 `initializeResult` 读取字段并将文本替换为占位符（保留 Agent 名/版本与 `authMethods` 的 `id`/`type`），且**只收实录文件（`source: "recorded"`）**；带回合场景仅放行本地假模型唯一端口（`{{MODEL_ORIGIN}}`）。
   - 输出前自动规范化路径、UUID、时间、邮箱、用户名与主机名，将账号字段替换为 `<account>`、凭据字段替换为 `[redacted]`；若仍检出本机路径、用户名或主机名则拒绝写出。标准错误另写 `*.stderr.local-only.txt` 仅供本机排查，**绝不提交**。人工逐行审阅无账号/设备名残留后移入 `fixtures/replay/` 并运行 `replay.test.ts -t handshake`。`record.test.ts` 仅用假 ACP 与 `testOnlySandbox` 验证录制器逻辑。

## 启动脚本的子进程用例

`apps/host/test/` 下的 `security.test.ts`、`cli.test.ts`、`start-exit.test.ts` 与 `desktop-host.test.ts` 会真实拉起 `apps/host/scripts/{start,stop,latch}.ts` 子进程，必须遵守：

- 显式传临时 `--data-dir`，并将子进程 `cwd` 设为临时目录；通过 `childEnv()` / `cleanEnvironment()` 剥离父进程环境中的 `LATCH_*`。
- 端口一律传 `--port 0`（HTTPS 选临时空闲端口，禁用 `4317`）；预先写入 `presence.backend: 'none'` 的 `policy.json`（如 `stoppedDataDir()`），防止编译或弹窗调用真实确认组件。
- 需校验子进程 PID 与 Host 锁一致时，用 `process.execPath --import <tsx loader>` 直接启动，不套 `tsx` 包装进程；需卡在启动中途时通过 `--plugin` 注入等待门文件或导出 `{}` 的临时模块。
- 只用 `stop.ts --data-dir <同一临时目录>` 或对自建子进程发 `SIGTERM` 停机，结束时清理运行目录。`cli.test.ts` 常规逻辑优先在进程内调用 `runLatch(argv, io)`。

## 浏览器 e2e

浏览器与桌面端 e2e 在同一 Vitest 进程内用 `startTestHost` 提供 `dist/web`（改前端后须先 `pnpm build`），经真实控件与 `enrollBrowser` 驱动三宽浅深色、CodeMirror 输入框、故障注入与安全样式隔离；桌面端用例通过 `LATCH_ELECTRON_E2E=1`、临时 `--latch-user-data` 与 `--use-mock-keychain` 运行。完整规则、应用包与插件市场验收[详见 e2e 与视觉验收](testing/e2e-and-visual.md#浏览器-e2e)。

## 视觉截图

`e2e/visual.e2e.ts`（及 `pnpm ui:check`）固定页面与 Host 时钟、名称和 `/tmp/latch-visual/` 锁，使用根元素 `data-capture="still"` 冻结动效，在手机、平板、桌面三宽与浅深色下生成确定性截图并支持 YIQ 感知基线对比。详细稳定措施与对比命令[详见 e2e 与视觉验收](testing/e2e-and-visual.md#视觉截图)。

## 构建产物检查

测试代码（`@latch-code/testkit`、`tests/`、`e2e/` 与各项目 `test/`）严禁进入生产构建：

- **`pnpm check:boundaries`**：强制 `@latch-code/testkit` 只能声明在 `devDependencies`。
- **`pnpm lint` 与桌面壳扫描**：非测试目录导入 testkit 或测试文件即报错；CommonJS 的 `require()` 另用 `grep -rnE "testkit|tests?/|e2e/|createTestPresence" apps/desktop/src` 核对无输出。
- **Host 构建守卫**：`apps/host/scripts/host-bundle.ts` 的 esbuild 插件按真实路径拦截任何测试文件引用。
- **产物扫描**：`pnpm build` 后执行以下命令，必须无任何匹配（退出码为 `1`）：

```sh
grep -rnE 'createTestPresence|startHostFixture|latch-test\.localhost|(tests?|e2e)/(helpers|fixtures)|packages/testkit|@latch-code/testkit' dist/
```

## 仓库检查

仓库结构检查按 Git 跟踪文件运行，不执行业务代码：

- **`pnpm error-copy`**：核对 Host、core 与 harness-acp 抛出的每个 `AppError` 错误码均有界面文案或显式列入 `PASSED_ON`（`-- --list` 查看明细，同 `tests/error-copy-coverage.test.ts`）。
- **`pnpm i18n:coverage`**：扫描 Web、UI 与桌面端待迁移文案（`-- --report` 查看，`-- --write` 在减少后收紧基线，单文件倒退增长即失败）。
- **`pnpm check:quick` / `pnpm check`**（`scripts/check.ts`）：顺序执行全部检查，单项失败不中断，汇总输出并以非零退出。
- **`pnpm check:agents`**（`scripts/check-agents.ts`、`agent-docs.ts`、`doc-hygiene.ts`）：校验 UTF-8 字节预算（根 `AGENTS.md ≤ 16 KiB`、子项 `≤ 4 KiB`、根到叶路径合计 `≤ 24 KiB`、`docs/**/*.md` 单篇 `≤ 44 KiB`）；`AGENTS.md` 与 `@AGENTS.md` 的 `CLAUDE.md` 成对存在；根代码地图覆盖全部 workspace 项目；所有 Markdown 相对链接与 `#锚点` 有效；指令文档行内代码与 shell 块引用的仓库路径及 `<文件>#<用例名>` 真实存在；`.claude/skills` 与 `.agents/skills` 符号链接一致；每篇跟踪的 `docs/**/*.md` 具备含 `description` 与有效 `sources` 的 front matter，登记于 `DOCUMENTS` 名单且不含禁用词哈希。
- **`pnpm docs:affected`**：按 `sources` 列出改动候选文档与上层 `AGENTS.md`（仅提示，不失败）。
- **`pnpm agents:sync`**：重建 `.claude/skills/<名称>` 相对符号链接并清理失效项。
- **`pnpm security:scan`**：对新增行做秘密形状与禁用 API 机械扫描，配合 `latch-security-review` 人工/Agent 安全不变量审阅。

## 供应链金丝雀

`pnpm check:supply` 依次执行三项核查，任一失败即退出 `1`：

1. **例外清单校验**：`pnpm-workspace.yaml` 的 `minimumReleaseAgeExclude` 与 `trustPolicyExclude` 只允许 `name@精确版本`（可用 `||` 并列），每组须带 `reason:`、`reviewer:`、`expires:`（UTC 日期，最长 90 天，次日起失效）且仍存在于 `pnpm-lock.yaml`。
2. **`packageManager` 完整性**：校验声明的 `sha512` 与 `https://registry.npmjs.org` 公布的 pnpm 版本哈希完全一致（需联网）。
3. **安装金丝雀**（同 `supply-canaries.test.ts`）：在 `127.0.0.1` 启动本地夹具 registry，每个金丝雀在独立临时目录与 `HOME` 下用仓库 `pnpm-workspace.yaml` 执行 `pnpm install`（须经 pnpm 调用以匹配 `npm_execpath` 版本），验证对照包可正常安装且六类违规包精准触发对应错误码：

| 金丝雀场景 | 预期错误码 |
| --- | --- |
| 含 `postinstall` 脚本的包（且脚本未执行） | `ERR_PNPM_IGNORED_BUILDS` |
| 发布仅 3 天的新版本 | `ERR_PNPM_NO_MATURE_MATCHING_VERSION` |
| Git 来源的传递依赖 | `ERR_PNPM_EXOTIC_SUBDEP` |
| 缺失 `time` 字段的元数据 | `ERR_PNPM_MISSING_TIME` |
| 信任证据降级的版本 | `ERR_PNPM_TRUST_DOWNGRADE` |
| 锁文件中发布未满 7 天版本的冻结安装 | `ERR_PNPM_MINIMUM_RELEASE_AGE_VIOLATION` |

### 依赖漏洞复核

变更依赖时，在仓库根目录运行 `pnpm audit`，覆盖运行时、开发和可选依赖。按 GHSA 编号与 [Dependabot](https://github.com/latch-code/latch/security/dependabot) 核对，包括自动忽略的告警。用 `pnpm -r why <包名>` 查看所有引入路径，同一个包可能同时有多个版本。构建工具与最终随应用分发的代码要分别判断影响。

直接依赖在 `pnpm-workspace.yaml` 的 `catalog` 更新精确版本。传递依赖优先在上游允许的范围内刷新锁文件。必须跨主版本时，将 `overrides` 限定到引入它的包和版本，记录移除条件并验证真实调用。同步核对随包分发的许可证。避免直接用 `pnpm audit --fix`，它可能写入发布时间例外。修复版未满 7 天时保留告警，等满足策略再更新。

用 `pnpm install --frozen-lockfile`、`pnpm check:supply` 和 `pnpm audit` 复验，按 `pnpm check -- --plan` 跑回归。合入默认分支后再确认 GitHub 的告警状态。

## 持续集成

GitHub Actions 工作流位于 `.github/workflows/`：

| 工作流 / 作业 | 触发条件 | 运行器 | 检查内容 |
| --- | --- | --- | --- |
| `ci` / `static` | PR、推送 `main` | `ubuntu-24.04` | `check:supply`、`pnpm audit`（相对第一父提交改动了 `pnpm-lock.yaml` 或 `pnpm-workspace.yaml`，或无法比较时检查整个锁文件）、`fmt:check`、`lint`、`typecheck`、`check:boundaries`、`check:agents`、`knip`、`check:workflows` |
| `ci` / `unit` | PR、推送 `main` | `ubuntu-24.04` | `pnpm test`（使用运行器 Chrome；暂时排除 `@latch-code/host-android`，macOS 专用用例由本地 `pre-push` 覆盖） |
| `ci` / `build` | PR、推送 `main` | `ubuntu-24.04` | `pnpm build` 与 `dist/` 构建产物扫描（`ci` 的全部作业都在 Linux 上，不等 macOS 运行器） |
| `macos` / `helper` | 匹配确认组件与共享编码 `paths`（同 `SHARED_ENCODING_FILES`）的 PR 与推送 `main`、每日 02:43（Asia/Shanghai）或手动 | `macos-26` | `pnpm build:presence`、确认组件签名校验、`presence.test.ts`（含 `--self-test`）与 `dist/native/` 扫描 |
| `e2e-web` | 每日 03:23（Asia/Shanghai）或手动（`files` 输入只跑列出的文件） | `ubuntu-24.04`，另有一个 `macos-26` 作业 | `pnpm build`，安装 `fonts-noto-cjk` 与 Playwright 的 WebKit，分 12 片并行运行 `pnpm test:e2e --shard`（单片限时 45 分钟；暂时排除 Android e2e，失败保留各片 `test-results/` 7 天）。Linux Host 没有文件树、Agent 文件夹与「运行新建的文件」，依赖它们的用例以 `e2e/helpers/host.ts` 的 `MAC_HOST` 标记并在 Linux 分片跳过；按 Mac 字体量出的对齐与换行、依赖 Safari 同款 WebKit 的焦点与滚动以 `e2e/helpers/browser.ts` 的 `MAC_BROWSER` 标记。`e2e-web (mac)` 只在跑全套时运行含 `MAC_HOST` 或 `MAC_BROWSER` 的文件 |
| `e2e-desktop` | 匹配桌面壳/CSP/依赖 `paths` 的 PR 与推送 `main`、`v*` 标签、每日 03:13（Asia/Shanghai）或手动 | `macos-26` | `pnpm build`、`pnpm exec install-electron`、`LATCH_ELECTRON_E2E=1` 运行 `desktop.e2e.ts`（路径列表与 `scripts/verify-plan.ts` 保持同步） |
| `release` / `package` | `v<x.y.z>` 标签或手动 | `macos-26` | `pnpm release -- check`、`pnpm build`、ad-hoc `package:desktop -- --artifacts` 与 `distribution.test.ts`（不持有证书、不发布文件；正式安装包由所有者本机签名公证后上传） |
| `release-check` / `feed`、`files` | 每日 03:17（UTC）、Release 发布或手动 | `ubuntu-24.04` / `macos-26` | 无令牌从公开地址用 `published-release.test.ts` 校验线上 `latch-update.json`（距到期 `> 21` 天）、归档哈希、Info.plist 权限说明、Team ID、公证票据与版本指向 |

`main` 的规则集要求 `ci` 的 7 个作业（`static`、`unit-host (1/3)`–`(3/3)`、`unit-packages`、`unit-web-ui`、`build`）全部通过，并禁止强制推送与删除分支：改动经分支开 PR，检查通过后合入，直接推送会被拒绝。`macos`、`e2e-desktop` 与 `e2e-web` 不在必过之列，等不到 macOS 运行器时不阻塞合入。

工作流安全规则（由 `pnpm check:workflows` 调用 SHA-256 校验后的 `actionlint` 与 `zizmor` 守护）：外部 Action 固定完整提交 SHA（且发布满 7 天），仓库内 Action 用 `uses: $/<路径>`；顶层 `permissions: {}`、`cache-mode: none`，`actions/checkout` 设 `persist-credentials: false`，关闭 Node/Go 缓存以防跨运行投毒；禁用 `pull_request_target`、`workflow_run` 与仓库密钥。

## Git 钩子

每个克隆初始化一次：

- `pnpm exec lefthook install`：安装 `lefthook.yml`（`pre-commit` 检查暂存文件格式与 lint；`pre-push` 运行 `pnpm typecheck` 与 `pnpm test`；因 `allowBuilds` 禁用安装脚本，`pnpm install` 不会自动装钩子）。
- `git config blame.ignoreRevsFile .git-blame-ignore-revs`：令 `git blame` 忽略纯格式化提交。

若 Git 已配置 `core.hooksPath`，lefthook 会拒绝安装：切勿加 `--force` 或 `--reset-hooks-path`，改为手动运行 `pnpm exec lefthook run pre-commit` 与 `pre-push`。仓库只定义 `pre-commit` 与 `pre-push`，绝不配置检出或合并类钩子。

## 人工检查本机确认（Touch ID）

自动化测试仅在 `presence.test.ts` 中对已构建的 `dist/native/latch-presence` 运行 `--self-test` 向量校验，从不调用 `LocalAuthentication`。真实系统弹窗只由所有者本人验证，Agent 不得运行：

```sh
pnpm build:presence
pnpm latch presence test --data-dir <临时目录>
```

本人依次核对：弹窗应用名为 Latch、提示理由与终端输出一致（Latch 自身不绘制窗口），并实测 Touch ID（或系统密码）、点击「取消」与静置 115 秒自动超时（`timeout`）。组件重编改变签名后须换新临时目录或执行 `presence repin --data-dir <同一目录>`；复用正式版发布身份的扩权与插件确认亦在独立测试目录验证，不对日常数据目录做回退实验。

## 不在自动化范围内

- **iOS / iPadOS 真机与 Safari**：软键盘、输入法、系统后台挂起、VoiceOver、Secure Enclave / Face ID / App Attest、跨网 Bonjour、Tailscale HTTPS、真机锁屏推送与灵动岛，以及真机 Safari 兼容性（WebKit 无头模拟不能替代）。
- **模拟器运行态与外部平台**：SDK 免签编译与静态场景截图不替代安装后的流量与主线程验收；公网中继（Linux / Cloudflare Workers）的线上行为需部署后实测。
- **真实模型、第三方 CLI 与系统桌面原生能力**：完整模型服务兼容矩阵、未开启开关的真实 CLI 交互、macOS 原生文件面板 / Quick Look / 系统通知 / 系统剪贴板、Linux/Windows 图形确认组件，以及正式签名公证版 Electron 的跨版本就地自动升级与系统权限弹窗（麦克风、本地网络）。

## 已执行与未执行

汇报验证结果时，必须逐条列出实际运行的命令与通过/失败/跳过计数，未运行的项写明「未运行」及原因。以下情形一律归入**未执行**：

- Vitest 标记为 `skipped` 的用例（未传开关的 Electron、真实 CLI、iOS/Android 模拟器与性能基线；非 macOS 或未构建 `latch-presence` 时的组件自检；非 macOS 的 ACL/路径别名或 root 下的属主检查）。
- 改动前端代码后未重新 `pnpm build` 即运行的 e2e（实际测的是旧 `dist/web`），或改动 `LatchPresence.swift` 后未重新 `pnpm build:presence` 的自检。
- 未对本次构建产物执行的 `dist/` 构建产物扫描，以及未经本人实操的 Touch ID、真机与真实模型验收。
