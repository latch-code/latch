---
description: 测试命令、测试位置与按改动选择回归，测试辅助与接缝，e2e，构建产物检查，仓库检查，供应链金丝雀，持续集成与 Git 钩子。
sources:
  - tests
  - e2e
  - apps/host/test
  - apps/web/test
  - apps/desktop/test
  - packages/harness-acp/test
  - packages/testkit
  - packages/ui/test
  - packages/app-sdk/test
  - packages/link-wire/test
  - packages/link-client/test
  - apps/relay/test
  - apps/site/test
  - scripts
  - vitest.config.ts
  - lefthook.yml
  - .github/workflows
  - package.json
---
# Latch 测试指南

测试只用 Vitest；Playwright 只在 Vitest 内作为真实浏览器与 Electron 的驱动。

所有测试都遵守：

- 只用临时目录、端口 0（或临时选出的空闲端口）、本地假模型服务、假 ACP Agent 与测试确认后端。
- 不读取用户密钥，不调用付费模型，不启动真实 Agent CLI（[需要显式开启的用例](#需要显式开启的用例)除外）。
- 不使用默认数据目录、`.runtime*/` 或端口 4317，不停止或重启用户正在运行的 Host。
- 不读写系统剪贴板（[iOS 模拟器用例](#ios-模拟器用例)里显式开启的 GUI 剪贴板验收除外），不投递系统通知，不显示真实的系统确认表单。
- 配置、清单与文档的字面内容直接阅读，不为它们写断言。
- 对安全边界、协议编解码、窗口裁剪、队列与文本解析等不变量，使用 `@latch-code/testkit/property` 的确定性随机属性测试（`forAll` + `gen` + 最小反例收缩）在 `*.property.test.ts` 中覆盖，不新增外部依赖。
- 异步结果等实际事件、回执或可观察状态，不用固定睡眠猜完成时间。竞争用例先等目标步骤进入，再放行下一步；资源清理等待真实关闭或进程退出。
- 过期、重试、合并窗口用注入时钟或 Vitest 假定时器推进；只替换所测逻辑的时钟，结束时恢复，避免冻结真实网络与子进程。
- 普通单测断言行为、容量与预算；不附带 CPU 降速采样、内存报表或没有判定作用的性能数据。确需性能上限的用例，说明守护的约定与运行条件。
- 外部夹具的编译放在 `globalSetup` 或只覆盖所需用例的 `beforeAll`，使用构建自己的期限，不占用行为用例的超时预算。

用例的具体场景以测试文件为准，本文只写怎样运行、怎样选择、辅助与接缝的规则，以及自动化不能证明什么。

## 命令

命令都在仓库根目录运行，并显式给出 `--config`：Vitest 不会到上级目录查找配置文件。

```sh
pnpm check:quick                             # fmt:check、lint、typecheck、check:boundaries、check:agents
pnpm check                                   # check:quick 加 knip 与 test；每项都运行，最后逐项汇报
pnpm check -- --plan                         # 只列出改动要求的检查，不运行；--full 全量（所有者要求时）；--base <ref> 比较某个提交以来的改动
pnpm typecheck                               # tsc -b
pnpm lint                                    # oxlint；导入边界、循环导入与运行环境的全局变量是错误，其余只报告
pnpm fmt:check                               # oxfmt 检查；pnpm fmt 写入，不处理 Markdown 与 packages/testkit/vectors/
pnpm test                                    # 各项目的单元与集成用例，默认用例超时 15 秒
pnpm test --project @latch-code/host              # 只运行一个项目，名称见「测试位置」
pnpm build                                   # host、web、relay，macOS 上另有确认组件；e2e 使用 dist/web
pnpm --filter @latch-code/e2e exec playwright install chromium   # 或用 LATCH_BROWSER_PATH 指定已安装的 Chrome
pnpm test:e2e                                # e2e/ 中的 *.e2e.ts，文件依次运行，用例与钩子超时 120 秒
pnpm check:boundaries                        # workspace 项目的运行环境与可用的 workspace 包
pnpm knip                                    # 未声明或无法解析的导入即失败，其余发现只报告
pnpm check:supply                            # 见「供应链金丝雀」
pnpm check:workflows                         # actionlint 与 zizmor 检查 .github/
pnpm check:agents                            # AGENTS.md、CLAUDE.md、技能与 docs/ 的结构
pnpm docs:affected                           # 改动可能需要更新的 docs/ 与 AGENTS.md；--base <ref> 同上
pnpm security:scan                           # 新增行中的秘密形状与禁用 API；--base <ref> 同上
pnpm agents:sync                             # 把 .agents/skills/<名称> 链接到 .claude/skills/<名称>
pnpm build:presence                          # 只重新构建 macOS 确认组件（源码比产物新时才编译）

pnpm exec vitest run --config vitest.config.ts <目录>/<name>.test.ts
pnpm exec vitest run --config vitest.config.ts <目录>/<name>.test.ts -t '<分组> > <用例>'
pnpm exec vitest run --config e2e/vitest.config.ts e2e/<name>.e2e.ts
LATCH_ELECTRON_E2E=1 pnpm exec vitest run --config e2e/vitest.config.ts e2e/desktop.e2e.ts   # 只在 macOS
```

- `-t` 匹配以 ` > ` 连接的完整用例名。
- `pnpm test --project @latch-code/web` 在 Node 中运行，直接执行即可。组件项目 `@latch-code/ui`、`@latch-code/ui-touch` 和 Chromium e2e 默认使用 Playwright 的 Chromium。出现找不到浏览器的启动错误时，可安装对应版本，或用 `test -x "$chrome"` 核实已有 Chrome 的可执行文件后，只给该次浏览器命令加 `LATCH_BROWSER_PATH="$chrome"`。`tsx` 若在临时目录的 `.pipe` 上报 `listen EINVAL`，可用 `mktemp -d /tmp/latch-XXXXXX` 建短的私有目录，仅给该命令设置 `TMPDIR`。
- e2e 的环境变量包括 `LATCH_BROWSER_PATH`（已安装的 Chrome）、`LATCH_E2E_UI_DIR`（页面目录，默认 `dist/web`）、`LATCH_ELECTRON_E2E=1`（Electron 用例）。`desktop-device.e2e.ts` 的真实模拟器用例须明确指定本次新建的唯一 `latch-` 设备。公开命令用 `LATCH_E2E_SIMULATOR=<已关机的设备名>`，实时画面与输入用 `LATCH_E2E_LIVE_DEVICE=<运行中的设备名>` 和 `LATCH_E2E_LIVE_UDID=<本次新建的 UDID>`。实时用例用 402 × 874 点的 iPhone 或 iPad (A16)，检查横竖屏点按与外壳，截图写到 `test-results/desktop-device/`。测试完成后由创建者清理该设备。
- e2e 等页面静止用 `motionEnded`（`e2e/helpers/layout.ts`），它按播放状态判断。不要在整页上等 `Animation.finished`：收起的侧栏、看板盖住的对话不绘制，其中的动画到重新显示前都不兑现它。
- 构建与原生链路的用例需要 Go 1.26.x ≥ 1.26.10 或 1.27.x ≥ 1.27.3，其他版本编出的 TLS 组件被拒收。`LATCH_RELAY_GO=/absolute/path/to/go` 只选择编译器，构建不下载 Go 模块。Linux CLI 交叉编译和 `go version <文件>` 校验都保留 `HOME`，让 `goenv` 在两步中都能找到 `.go-version` 指定的工具链。

### 保留测试输出

直接在前台运行测试，工具卡即可显示 Vitest 的报错。需要保存完整日志时，下面的命令用于仓库的隔离测试夹具。先确认命令的输出已脱敏，可安全写入日志和回执；含凭据的调试输出应在来源处关闭。只需将 `pnpm test --project @latch-code/web` 换成本次的测试命令。

```sh
umask 077
log_dir=$(mktemp -d /tmp/latch-check.XXXXXX) || exit 1
check_rc=0
pnpm test --project @latch-code/web >"$log_dir/check.log" 2>&1 || check_rc=$?
printf '退出码 %s，日志 %s\n' "$check_rc" "$log_dir/check.log"
if [ "$check_rc" -ne 0 ]; then
  tail -n 60 "$log_dir/check.log" | tail -c 8192 >&2
fi
exit "$check_rc"
```

失败回执保留合并输出的最后 60 行，最多 8 KiB。首条错误离结尾更远时，继续从本次私有日志定位失败用例，核对后清理该目录。

### 测试位置

单元与集成用例放在所测项目的 `test/` 中；`vitest.config.ts` 为每个有用例的项目声明一个 Vitest project，名称即包名。各 project 的工作目录都是仓库根，`dist/web` 这类相对路径含义相同。

| project | 目录 | 说明 |
| --- | --- | --- |
| `latch` | `tests/` | `@latch-code/core`、`@latch-code/sdk`、根包的再导出与仓库脚本 |
| `@latch-code/host` | `apps/host/test/` | Host、内置插件与 Host 脚本 |
| `@latch-code/host-swift` | `apps/host/test/native-swift.test.ts` | Swift 原生核心与 Host 的互操作；全局 setup 先编译 Swift 夹具，其他 Host 运行不触发 |
| `@latch-code/host-android` | `apps/host/test/native-android.test.ts` | Kotlin 原生核心与 Host 的互操作。将 `JAVA_HOME` 指向 JDK 21。全局 setup 用 `:testkit:installDist` 编译夹具，其他 Host 测试不触发编译 |
| `@latch-code/web` | `apps/web/test/` | 组件渲染为字符串，不启动浏览器；要 DOM 的（输入框编辑器）在文件头写 `// @vitest-environment happy-dom` |
| `@latch-code/desktop` | `apps/desktop/test/` | CommonJS 模块经 `createRequire` 加载，不启动 Electron |
| `@latch-code/harness-acp` | `packages/harness-acp/test/` | ACP Driver |
| `@latch-code/app-sdk` | `packages/app-sdk/test/` | 插件页面的桥 |
| `@latch-code/ui` | `packages/ui/test/` | 在真实浏览器中运行，见下 |
| `@latch-code/ui-touch` | `packages/ui/test/` 中模拟触屏的文件 | 同上，另一个浏览器，见下 |
| `@latch-code/site` | `apps/site/test/` | 官网：真实 Astro 构建到临时目录，检查 SEO 与链接；`apps/site/` 的改动只运行它 |
| `@latch-code/link-wire`、`@latch-code/link-client`、`@latch-code/relay` | `packages/link-wire/test/`、`packages/link-client/test/`、`apps/relay/test/` | 原生连接；共用 `packages/testkit/vectors/link-v1.json`，只连本地端口 0 |

`@latch-code/host`、`@latch-code/host-swift`、`@latch-code/host-android`、`@latch-code/link-client` 与 `@latch-code/relay` 的全局 setup 从本地源码构建原生 TLS 组件。

全部 e2e 在 `e2e/`（`@latch-code/e2e`），由 `e2e/vitest.config.ts` 运行，同样以仓库根为工作目录。

### 组件测试（浏览器模式）

`@latch-code/ui` 的用例用 Vitest 浏览器模式在无头浏览器中运行：`LATCH_BROWSER_PATH` 指定的 Chrome，否则是 Playwright 安装的 Chromium。它们属于 `pnpm test`，所以 `pnpm test` 与 pre-push 钩子需要其中之一。

模拟触屏的文件（`vitest.config.ts` 的 `TOUCH_FILES`）在单独的浏览器 `@latch-code/ui-touch` 里运行，`onTouchScreen` 在别处直接报错：关掉触屏模拟后，页面回到这台机器自己的指点设备，没有指点设备的无头 Chrome（Linux CI）从此不再匹配 `(hover: hover)`，同一浏览器里之后的悬停用例都会失败。两个一起跑用 `--project '@latch-code/ui*'`。

- 组件用 `vitest-browser-react` 的 `render` 渲染，交互用 `vitest/browser` 的 `userEvent`，断言用会等待的 `expect.element(定位器)`。
- Playwright 不点击 `aria-disabled` 的控件；要验证它拦下点击时用 `test/helpers.ts` 的 `press`。
- `test/setup.ts` 按页面的顺序注入 `tokens.css` 与 `ui.css`，并打开 React 严格模式（挂载副作用运行两遍）。
- 触屏用 `test/helpers.ts` 的 `onTouchScreen`，深色与减少动效用 `emulateMedia`。不要直接调用 `Emulation.setEmulatedMedia`：它每次替换全部模拟的媒体特性，`emulateMedia` 负责写全并在结束后恢复。
- 改视口的用例结束前恢复 1280×800。
- `test/gallery/` 是原语总览页，只在测试中构建，不进入 `dist/web`；视觉截图也截它。

### 报告与用例集合

- Vitest 的报告与附件写入被忽略的 `.vitest/`；e2e 截图由用例写入 `test-results/`。
- 升级 Vitest、移动或改名测试文件时，比较前后的用例集合（文件加完整用例名），每个消失或新增的用例都要说明原因。
- 集合用 `pnpm exec vitest list --config <配置> --staticParse=false --json=<文件>` 取得。不加 `--staticParse=false` 的结果不能用来比较：静态解析不展开 `it.each`，还会把辅助函数调用当成用例。

## 插件创作与市场的验收

桌面插件市场用例也会打开「设置 › 插件」，核对应用过的会话面板和技能草稿在同一份列表中，且多种能力的插件只出现一次。用例检查简介和「查看详情」的可见性，从卡片直接停用并重新启用面板，对照 Host 状态，再打开详情。不同窗口宽度的真实截图在 `test-results/plugin-registry/settings-cards-*.png`。

`apps/host/test/plugin-authoring.test.ts` 检查引导确实抵达模型、专用目录与进入条件。`apps/host/test/app-build.test.ts` 检查草稿读取与代码信任。隔离 Electron 用手动确认夹具检查等待与拒绝期间同一个审阅窗保持打开，并在该窗内重试。设置详情、编辑器和构建预览也覆盖无需系统确认的快速更新或修改：Host 回执显示在原来的窗口，点「完成」后核对实际版本或可用能力。浏览器与隔离 Electron 的实际动线在 `e2e/app-build.e2e.ts`、`e2e/desktop-plugins.e2e.ts`、`e2e/release-check.e2e.ts`。官网市场下载从真实 Astro 产物检查文件版本与 SHA-256。假 Agent 的确定性产物验证交付路径；模型理解需求、选择插件类型和产物实用性需要人工任务评测。

`apps/host/test/plugin-npm.test.ts` 用注入的 npm 版本响应与 USTAR 压缩包覆盖来源、出站限制、压缩包与修订校验、精确更新和改动冲突。`apps/host/test/plugin-assets.test.ts` 验证未知结果的下载只凭原设备和原请求结算。测试不登录或发布到仓库。

`apps/host/test/plugin-package-api.test.ts` 验证 Host 审阅官方包、本机权限、精确暂存、草稿冲突、已应用基版过期时的拒绝与恢复，以及只读设备读取目录、没有目录的 Host 首次读取与重启后从本机归档恢复。资产用例用两个官方版本验证 SemVer、来源与本机改稿保护，以及下载后已应用版本继续运行。

`apps/host/test/plugin-external-api.test.ts` 用临时插件文件验证外部来源只限本机完整管理权限、预览与暂存之间的内容复查、来源和安装冲突、持久化回执及带内容摘要文件名的目录更新。

`e2e/app-build.e2e.ts` 验证只读电脑与 Android 浏览器的工作区市场、关键词和贡献类型筛选、在对话框里查看详情后关闭以及未发送草稿保留。用 iPhone 与桌面模式的 iPad 浏览器身份检查导航、输入框、设置和市场深链接均不提供入口，仍可接续会话。`e2e/desktop-plugin-registry.e2e.ts` 从桌面侧栏打开完整市场页，验证左栏可继续操作，停用和重新启用工作区插件可撤回和恢复入口，再经测试确认设置带路径的 HTTPS npm 源，下载并应用草稿，然后用已安装条目检查更新。测试在临时目录生成版本归档，经 `ServerOptions.pluginRegistryFetch` 提供 npm 元数据和归档。更新草稿保存后模拟回执丢失，重载页面并原样重试，请求沿用原编号和 Host 的回执。测试也检查窄窗预览的版本与下载按钮，以及本地草稿有改动时的导出入口和替换确认。下载和重试期间旧版继续运行，收到 Host 的更新回执后才显示完成。精选插件、npm 和文件夹来源保存后自动进入确认窗，用例检查默认收起的源码、展开后的语法着色与 Host 的修订审阅；`apps/web/test/plugin-market-dialog.test.ts` 检查对话框在 Host 审阅返回前不发应用请求、应用请求与设置里的相同，只读设备没有安装操作。

官方更新用例先应用目录里的「上下文」，模拟 GitHub 首次限流，再从已安装卡片和详情手动检查。注入的响应覆盖公开 Git 分支查询与固定提交归档，检查请求只访问这两个来源且不带凭据。用例核对卡片开关与 Host 的启停状态、纯草稿不会列入、新版先暂存后应用，并在不同窗口宽度检查更新按钮可达。外部 Git 来源另用临时仓库和 Git 自带的 HTTP 服务验证。用例核对确认前没有请求、查找访问的是输入地址、暂存记录绑定实际提交。更新技能时用键盘展开文件，核对旧版删除行与新版增加行，三种宽度的截图在 `test-results/plugin-registry/plugin-update-diff-*.png`。

同一组桌面用例还会安装并应用官方目录里的「上下文」，用假 ACP 的单轮窗口报告和测试工具记录核对已用比例、剩余容量、各工具的调用占比与回合跳转。手机、平板和桌面宽度的深浅色插件截图保存在 `test-results/plugin-registry/context-window-installed-*.png`。

## 按改动选择回归

交互视图用 `tests/generative-ui*.test.ts` 验证示例、协议、部分 JSON 和表达式。样例来自固定夹具，不能用于估算模型触发率。Host 的 `generative-ui`、`agent-rooms`、`mcp-remote` 覆盖提示、房间投影与来源核对。外部 Harness 用 `generative-ui`、`codex`、`pi`、`cursor-sdk` 的假进程检查审批、旧会话和无工具提示。构建后用 `ELECTRON_E2E=1 pnpm exec vitest run --config e2e/vitest.config.ts e2e/generative-ui.e2e.ts` 验证浏览器和隔离桌面的实际交互。

成员还在回应时收到的交接、人选择的暂停和「没有补充」标记，用 Host 的 `agent-rooms.test.ts` 以假 Agent 的排队回复检查。群文件、原地预览和审批回群用 `e2e/agent-rooms.e2e.ts`。检查打开群文件不预读成员记录，切换生成文件后才读取来源。飞书对话用 `e2e/plugin-topics.e2e.ts` 检查收件箱请求数、同群多话题、待审和发送回执，`e2e/source-replies.e2e.ts` 检查送达未知时只查询原发送。

附件上传与交付用 `apps/host/test/attachment-uploads.test.ts` 检查分片、重启续传、磁盘余量和校验，用 `e2e/attachments.e2e.ts` 检查大录屏丢回执后只补传缺片、原样交付动图和消息不预取，用 `e2e/desktop-attachments.e2e.ts` 比对原件、Agent 副本与下载文件的摘要。手机端在 `native-swift.test.ts`、`native-android.test.ts` 核对大附件占位。

验证分两档，规则都在 `scripts/verify-plan.ts`：

- **每项改动**：`pnpm check -- --plan` 只列受影响的部分：`check:quick`、运行这段代码的项目单测（包的改动加上依赖它的项目）、界面与错误文案的扫描、覆盖它的 e2e 文件，以及共享编码、确认组件、Electron 与布局的定向检查。覆盖的 e2e 是改动的用例、与改动文件或其目录同名的用例（`settings/` → `settings*.e2e.ts`，单复数都算），以及连接、登记、审批、取消、流式与中继文件所属流程的用例（`FLOW_E2E`）。设计系统、页面外壳与全局样式加上 `design.e2e.ts`、`visual.e2e.ts`。新功能不跑全量单测与 e2e。
- **全量只在所有者要求时**（如发布前）：`pnpm check -- --plan --full` 列出全部检查。整批合入后也只跑各项改动涉及的部分。依赖文件、测试辅助与规则不认识的路径在每项改动时会要求全部检查。

计划只按路径判断。下面是它算不出来的部分：

- 名称匹配不到、却有 e2e 驱动这条流程时（例如用例按界面文字找到改动的组件），把那个用例加进去。
- 改动触及连接、登记、审批、取消或流式状态时，即使计划没有列出，也运行下表的定向用例与对应 e2e。
- 改共享协议（`packages/protocol/src/types.ts`、`packages/sdk/src/bridge.ts`、`plugins.ts`、`harness.ts`）时，跑计划列出的单测与受影响流程的 e2e；不跑全部 e2e。
- 计划对桌面端只列 `e2e/desktop.e2e.ts` 与同名的 `desktop-*.e2e.ts`（带 `LATCH_ELECTRON_E2E=1`）；其他 Electron 用例见 [Electron e2e](#electron-e2e)。
- 真实 CLI、iOS 模拟器与性能测量默认跳过，见下面三节。

原消息回复的 Host 回归在 `apps/host/test/plugin-triggers.test.ts`、`plugin-replies.test.ts`，覆盖 Standard 与假 ACP、来源和权限、重启补回原话题与触发回执、发送结果未知。会话授权用例覆盖跨账号和话题隔离、启用权限、撤回竞态及重启后只审阅旧回合。浏览器流程用 `e2e/source-replies.e2e.ts` 和 `e2e/plugin-topics.e2e.ts`，覆盖跨设备删除收件 Agent、保留回执和刷新后停止读取历史预览。平台发送只用本地替身。

定向安全用例（没有写目录的文件在 `apps/host/test/`）：

| 改动 | 用例 |
| --- | --- |
| 接入已有会话 | `history-import.test.ts` 检查共用存储查重、并发预览、重建与重启回执。`packages/harness-acp/test/{history,codex}.test.ts` 检查分页顺序、请求次数与消息边界。`apps/web/test/history-import.test.ts`、`native-swift.test.ts` 和 `e2e/{history-import,pi-history}.e2e.ts` 覆盖列表提示、重试和续聊。 |
| 设备、凭据、登记与监听入口 | `auth.test.ts`、`server.test.ts`、`route-guards.test.ts`；页面 `e2e/enrollment.e2e.ts` |
| 聊天听写 | `apps/web/test/dictation.test.ts`、`apps/desktop/test/desktop-dictation.test.ts`、`e2e/voice.e2e.ts`、`e2e/desktop-dictation.e2e.ts`；iOS 草稿插入见 `native-swift.test.ts`，原生界面见 `ios-screens.e2e.ts` 的 `dictation-listening` 场景。用离线识别事件和独立的模拟器夹具验交互，真实麦克风和系统权限单独验收。 |
| 本机确认 | `presence.test.ts`、`presence-identity.test.ts`（三方摘要、目录替换、实际启动路径与不兼容表单）；页面 `e2e/permissions-ui.e2e.ts` |
| 安全策略、出站 | `policy.test.ts`、`egress.test.ts` |
| 审计 | `audit.test.ts`、`audit-actions.test.ts` |
| 日志脱敏与秘密形状 | `tests/redact.test.ts`；新增秘密格式时补用例 |
| Host 进程、数据目录锁、`pnpm latch`、`--disable-sigusr1` | `security.test.ts`、`cli.test.ts`、`desktop-host.test.ts`、`data-home.test.ts`、`start-exit.test.ts`（信号与致命异常之后的 `host.json`、锁和运行目录，启动途中的信号）。`e2e/desktop-rebuild.e2e.ts` 用两份临时配置和模拟钥匙串验证双开，重建页面用生产参数，避免测试进程的 React 开发模式影响下一组用例。`e2e/settings-pages.e2e.ts` 验证独立开发状态命令、三宽与深浅色 |
| 路径、项目目录与会话文件夹 | `paths.test.ts`、`projects.test.ts`、`session-folders.test.ts` |
| 排队编辑、顺序与本轮追加 | `prompt-queues.test.ts`、`prompt-queue-api.test.ts` 检查长队列、并发、重启、慢附件跨轮、原手机窗口过期后跨端编辑与派发、实际操作者验证过期时拒绝、派发成功后读不到新轮次、追加回退与未知结果。`transcript-window.test.ts` 验长队列预览和计划共存。`ios-screens.e2e.ts` 的 `prompt-queue` 与 `checklist-long` 检查八条待发消息、长命令只显示一次和长清单，并覆盖提交中与结果未知的切换、展开时本轮结束或内容被其他设备修改。`e2e/prompt-queue.e2e.ts` 检查三宽浅深色收放、切换、编辑与草稿、收起后执行和暂停，并与原生的 `native-swift.test.ts` 核对消息顺序。`prompt-queue-api.test.ts` 另验跨设备预览的授权和撤回、消息已发布但图片仍在绑定的窗口。`desktop-attachments.e2e.ts` 在隔离 Electron 验证其他设备排队图片的缩略图、大图和派发后显示。Web 用例还检查双设备图片预览失败后的恢复、拖放插入位置、跨设备编辑冲突、图片拖入与草稿恢复、假 Agent 收到的图片，以及点「引导」后内置模型在同一轮收到的实际输入。`questions.e2e.ts` 检查提问到来时保留排队编辑。内置循环的长轮次、显式步数限制、批量审批和重启回执见 `tests/runtime.test.ts` |
| 风险分级与审批 | `risk.test.ts`、`tests/runtime.test.ts`、`hub.test.ts`；Latch 内置的权限档位是 `tests/permission-modes.test.ts`、`builtin-modes.test.ts`、`apps/web/test/builtin-permission.test.ts` 与 `e2e/builtin-modes.e2e.ts` |
| 审批与取消的回执 | `server.test.ts` 的 `receipts and cancels`、`session-meta.test.ts` |
| Agent 引用会话 | `conversation-references.test.ts` 检查首轮读取、跨设备拒绝、并发重放、旧授权、索引同步失败重试、分批检索、变更和撤权。`browser-mcp.test.ts` 用假 ACP 验证首条读取及受限租约。`e2e/conversation-references.e2e.ts` 覆盖新建与已有会话的 @ 选取、拖入、输入中授权、刷新、去重、重试、撤销和发送。iOS 的 `conversation-reference` 场景显示同一选择器。 |
| 事件流与阅读位置 | `streaming.test.ts`、`apps/web/test/reading-position.test.ts`、`e2e/streaming-ui.e2e.ts`、`e2e/takeover.e2e.ts`、`e2e/open-history.e2e.ts`（逐帧检查首次打开、回访后旧消息被改写、慢读取接慢补页时骨架的连续性、最新提问的位置、权限变化后的新内容计数与读取失败后的重试）、`e2e/streaming-render.e2e.ts`（长历史定位，切回第一帧仍在原段落）、`e2e/session-entry.e2e.ts`（逐帧检查从侧栏进入会话：读过的、离开期间有新进展的、从未读过的，悬停、按下后进入或直接点回已有进展且详情迟于列表到达的运行中会话时，首帧之后正文不移动，任何方式进入都不把已有的回复当作刚到达来淡入，只停留不打开时不问文件引用）。 |
| 断流与恢复 | `streaming.test.ts`、`traffic.test.ts`、`loop-health.test.ts` 与 `apps/desktop/test/desktop-proxy.test.ts` 验证慢读、停读、Host 事件循环卡顿、会话读取挂起、权限变化和断流原因。`apps/web/test/{client-stream,session-connection-read,reconnect-timings}.test.ts` 与 `e2e/host-state.e2e.ts` 验证主动换流、连续短连接、快照合并、草稿保留与诊断复制。`stream-delta.test.ts`、Host 和 Web 的 `task-messages.test.ts` 及 `e2e/stream-delta.e2e.ts` 验证步骤增量、兼容与修复。 |
| 助手身份、工作电脑与原回执 | `agent-routes.test.ts` 检查绑定、拒绝来源、发送前改绑、重启后重试；`automations.test.ts` 检查定时授权；`e2e/multi-host-list.e2e.ts` 用两台临时 Host 验证目标运行与失效路径；`e2e/helper-chat.e2e.ts` 核对身份草稿和技能、工具选择。原生对应 `native-swift.test.ts` 与 `e2e/ios-screens.e2e.ts`。 |
| ACP 进程：环境白名单、启动指纹、权限模式、子 Agent | `packages/harness-acp/test/` 的 `acp.test.ts`、`subagents.test.ts`、`replay.test.ts`。长等待与同步唤醒见 `antigravity.test.ts`，成员并发核验见 `codex.test.ts`。ACP 里按能力协商的部分（按 ID 的计划、会话之间的消息、`auth/status`）见 `conformance.test.ts`。Cursor 的 SDK 路线是 `cursor-sdk.test.ts`（假 SDK 模块 `fixtures/fake-cursor-sdk.mjs`，从不连 Cursor） |
| ACP 的运行日志、计数、写入积压与协议跟踪 | `packages/harness-acp/test/` 的 `telemetry.test.ts`（每行的事件字段、轮次记录上的时间、积压告警、计数）与 `trace.test.ts`（默认不写、0600、不含秘密与正文、大小与文件数上限、带附件不记）；计数进诊断导出与 Host 开关见 `apps/host/test/diagnostics.test.ts` |
| ACP 记录的缓存与写入时机 | `packages/harness-acp/test/batching.test.ts` |
| Antigravity 工具免询问 | `acp.test.ts` 在同一会话切回默认档，检查测试工具只在批准后写入文件。`e2e/harness-launch-options.e2e.ts` 在三种宽度选择档位，核对启动参数和界面标注 |
| 模型服务、密钥与网关 | `providers.test.ts`、`config.test.ts`、`model-gateway.test.ts`、`gateway-tool-search.test.ts`（客户端工具搜索）；定义变量里的密钥是 `agent-env-secrets.test.ts` |
| Git 受限运行器、工作树与交付 | `changes-git.test.ts`、`worktrees.test.ts`、`git-delivery.test.ts`、`git-hunks.test.ts`、`git-pr.test.ts`、`git-routes.test.ts`、`git-sync.test.ts`（获取、拉取、中止）、`git-clone.test.ts`（克隆，经假 `ssh`）、`branch-switch.test.ts` 与 `branch-routes.test.ts`（切换分支；`e2e/branch-switch.e2e.ts`）、`native.test.ts`（PR 自动续办的原生验证窗口与会话引用限制） |
| 对话里的工作过程 | `apps/web/test/conversation.test.ts` 检查分段与异常。`e2e/stream-render.e2e.ts` 检查旧设备偏好、待审批与三宽深浅色。`e2e/streaming-render.e2e.ts` 在同一轮放入 240 条命令，检查流式正文追加时读取旧消息的次数、实际挂载的工具行，以及从查找命中定位到折起的输出。 |
| 待办投递、来源与证据 | `work-threads.test.ts`（原请求、同轮提问与私有范围）、`native.test.ts`（正文窗口、PR 评论响应字节预算）、`apps/web/test/workbench-evidence.test.ts`（SHA）、`e2e/task-flow.e2e.ts`（浏览器、假 ACP 与假 GitHub CLI） |
| 会话文件与预览 | `files.test.ts`、`file-content.test.ts`、`file-outside.test.ts`、`file-tree.test.ts` |
| 运行文件观察与清理资格 | `output-tracker.test.ts` 覆盖目录补扫、创建证据、Git 分类和实时通知。`e2e/file-outputs.e2e.ts` 从真实回合检查文件清单与不完整原因。 |
| 删除会话时清理临时产物 | `changes-routes.test.ts` 核对大批量清单、Git 忽略状态、哈希和删除范围。`apps/web/test/delete-session-dialog.test.ts` 核对重试与部分完成。`e2e/generated-outputs.e2e.ts` 从确认框分别走保留、清理和清单过期的流程，核对磁盘结果。 |
| 输入框 `@` 文件搜索 | `apps/host/test/file-search-index.test.ts` 检查冷启动首批读取的目录数和续页复核，`apps/web/test/mention-file-search.test.ts` 检查旧请求、续页重试和游标失效，`e2e/attachments.e2e.ts` 检查滚动、键盘和触屏选取，并核对后缀图标从候选、草稿到发送后的显示 |
| 输入框（块、原子删除、撤销、输入法、粘贴与拖入） | `apps/web/test/prompt-editor.test.ts`、`prompt-tokens.test.ts`、`e2e/prompt-marks.e2e.ts`（Chromium 与 WebKit）；`e2e/teams.e2e.ts` 核对同排块的上下边缘、Harness 图标中心和块内外数字基线，以及已选成员和文件在块尾输入、整删重选时的候选和网络请求 |
| 子 Agent 对话与返回 | `apps/web/test/subagent-flow.test.ts`、`e2e/transcript-rows.e2e.ts`（长成员与工具列表分批挂载、三种宽度、深浅色与阅读位置）、`e2e/codex-team.e2e.ts`（结论、审批与草稿）、`e2e/teams.e2e.ts`（嵌套成员）、`e2e/ios-screens.e2e.ts`（原生页面） |
| 团队（开始、停止、交回与页面） | `apps/host/test/teams.test.ts`、`apps/host/test/team-queue.test.ts`（先后、排队与唤醒）、`apps/host/test/team-notes.test.ts`（成员说明与互通）、`apps/host/test/team-merge.test.ts`（交回前的合并检查与「可能卡住」；试合并本身在 `worktrees.test.ts`）、`apps/web/test/teams.test.ts`、`e2e/teams.e2e.ts`；概要的独立团队与嵌套子 Agent 由同一用例检查。Codex 委派入口、显式与自主派出的同名成员、重载后结果和审批定位另跑 `e2e/codex-team.e2e.ts` |
| 插件页面框 | `app-frame.test.ts`、`app-pages.test.ts`（Host 与 `apps/web/test/` 各一份）、`apps/desktop/test/desktop-frames.test.ts`、`e2e/app-pages.e2e.ts` |
| 页面调用自己插件的方法、选项、服务与登录 | `app-plugin-calls.test.ts`（核对顺序、限额、审计先行、租约、结果与失败、确认单）、`tests/registry.test.ts`、`apps/web/test/app-plugin-bridge.test.ts`（壳层与预览桥）、`e2e/app-pages.e2e.ts` 的设置页用例 |
| 会话上下文图表 | `tests/runtime.test.ts`、`tests/agent-context.test.ts`、`packages/harness-acp/test/acp.test.ts`、`apps/web/test/components-panel.test.ts`、`apps/web/test/context-tools.test.ts` 与 `e2e/context.e2e.ts`；两轮多步输入的组成、历史选择、原对话定位与外部窗口分别验收 |
| 插件资产与生命周期 | `plugin-assets.test.ts`、`plugin-packages.test.ts`、`tests/registry.test.ts` |
| 插件设置与秘密 | `plugin-settings.test.ts`（声明校验、本机才能写的字段、秘密不出 Host、审计、再激活、更新与删除）、`tests/registry.test.ts`、`apps/web/test/plugin-settings-group.test.ts` |
| 插件托管服务 | `plugin-services.test.ts`（声明校验、执行摘要、固定端口与家、端口被占用与换端口、崩溃退避、停用与 Host 关闭后无残留进程、秘密文件、审计先行、日志遮蔽与权限、经网关的提供）、`plugin-service-lifeline.test.ts`（杀掉 Host 或测试 Host 的进程后服务整组结束、`fork` 与标准输出不受影响、端口稍后空出与一直被占用）、`tests/registry.test.ts`、`apps/web/test/plugin-services-group.test.ts` |
| 插件提供的 Harness | `harness-offers.test.ts`（声明校验、找到命令、只在本机添加、确认单的命令与登录行、一致性与每个提供一个、客户端不能设关联、改命令解除关联、用假 ACP 开会话、登录终端）、`tests/registry.test.ts`、`apps/web/test/components-settings.test.ts` |
| 插件包的规范化与哈希、插件工程（`latch-plugin`、`--plugin-watch`、暂存的 SDK 与 CLI） | `plugin-bundle-hashes.test.ts`（`examples/` 示例的 `revision` 与 `executionHash` 固定，改了即作废已有批准）、`plugin-cli.test.ts`、`plugin-dev-reload.test.ts`、`plugin-npm-staging.test.ts`（较慢：离线 `npm pack` 与安装、仓库外类型检查、每个模板的构建与自带测试、从脚手架到测试 Host 注册）；SDK 的测试与 Node 辅助在 `tests/plugin-sdk-testing.test.ts`、`tests/plugin-sdk-node.test.ts` |
| Harness 扩展报告 | `extensions.test.ts`、`packages/harness-acp/test/pi-plugins.test.ts`、`command-cache.test.ts`（ACP）和 `e2e/harness-extensions.e2e.ts` |
| 账号的共用会话记录 | `shared-sessions.test.ts` 用临时的默认目录（`HOME`、`CODEX_HOME`、`CLAUDE_CONFIG_DIR`）验证 Latch 新建或自选目录的链接、确认与审计，并用真实的 `latch-home` 删除共用账号的目录，只删链接与登录。`harness-account-dialog.test.ts` 验证先选共用或独立才能添加、文件夹选择器只回填表单。 |
| MCP 与工具网关 | `mcp-remote.test.ts`、`mcp-oauth.test.ts`、`tool-gateway.test.ts`、`browser-broker.test.ts` |
| 终端 | `terminal-service.test.ts`、`terminal-routes.test.ts`、`terminal-environment.test.ts` |
| 模拟器画面、输入与归属 | `simulator-live.test.ts`、`simulator-input.test.ts`、`simulator-helper.test.ts`、`simulators-public.test.ts`、`simulators.test.ts`、`apps/web/test/device-live.test.ts`、`device-panel.test.ts`、`panel-auto-open.test.ts`、`e2e/desktop-device.e2e.ts` 的受影响用例 |
| 客户端安全逻辑与开发代理 | `apps/web/test/` 的 `client-security.test.ts`、`client-devproxy.test.ts` |
| 桌面端壳：转发、凭据、其他电脑、更新 | `apps/desktop/test/` 的 `desktop-proxy.test.ts`、`computers.test.ts`、`computer-navigation.test.ts`、`updater.test.ts`；Host 侧 `desktop-host.test.ts` |
| 一个页面里的多台电脑：绑定、切换、断线与清理 | `apps/web/test/` 的 `host-client.test.ts`、`host-scope.test.ts`、`host-registry.test.ts`、`host-layer.test.ts`，以及用真实外壳和两台假 Host 的 `two-computers.test.ts`（写请求、草稿与结果未知的消息留在原来的电脑） |
| 测试辅助（`packages/testkit`、各 `helpers/`） | 完整的 `pnpm test` 与 `pnpm test:e2e` |

### 需要显式开启的用例

这些用例运行真实已安装的 CLI，默认跳过，只在这台电脑的所有者明确授权后设置变量运行。共同规则：

- 使用临时 Host 与项目，不读取用户的 CLI 登录文件。
- 使用本地假模型的用例另隔离 HOME/XDG 与 CLI 配置目录，只验证 CLI 与 Latch 的接线。系统确认由本人实测。

没有写目录的文件在 `apps/host/test/`。

| 变量 | 用例 |
| --- | --- |
| `LATCH_CODEX_GATEWAY_BINARY` | `codex-chat-gateway.live.test.ts`、`codex-catalog.live.test.ts`、`codex-tool-search.live.test.ts`（临时 `CODEX_HOME` 里 600 个工具的 stdio MCP 服务器，Responses 与 Chat 服务各一轮：服务只看到十来个工具，搜索找到多 Agent 工具与天气工具，找到的工具的调用回到 Codex；没有目录条目时 600 个以上都发出）、`codex-anthropic-gateway.live.test.ts`、`e2e/codex-model-gateway.e2e.ts`（不设时用假 app-server）；`packages/harness-acp/test/codex-no-turn.live.test.ts`：临时 `CODEX_HOME`、不登录、不发一轮，在 Latch 的服务上开一个 thread，经线删除，图片随之删掉、旁边的别的文件留下 |
| `LATCH_CLAUDE_GATEWAY_BINARY` | `claude-gateway.live.test.ts`、`claude-gateway-thinking.live.test.ts`、`e2e/claude-model-gateway.e2e.ts`：指向 `claude` 时走 Agent SDK 线，指向 `claude-agent-acp` 时走适配器 |
| `LATCH_CLAUDE_DIRECT_BINARY`（本机已登录的 `claude`） | `claude-direct.live.test.ts`：一个词的回复、读一个文件、一次被拒的写入（只有一次性选项）、一次取消、一次带差异的编辑、一道提问、一个子 Agent、计划里选「继续规划」、Host 重启后在记下的模式、模型与思考上恢复同一会话；再加 `LATCH_CLAUDE_ADAPTER_BINARY` 时 `packages/harness-acp/test/claude-resume.live.test.ts` 在直连上恢复适配器开的会话。都是真实的小提示 |
| `LATCH_CLAUDE_STORE_LIVE`（本机已登录的 `claude`） | `packages/harness-acp/test/claude-store.live.test.ts`：Claude 自己的存储。临时项目里一条真实的短提示，按第一条消息原生分叉，列出（Latch 与 SDK 的会话不列出）、重放，再真删除两份转录并确认不在。只打印数量与布尔值（加 `--silent=false` 看到这一行），不打印标题与文字 |
| `LATCH_OPENCODE_GATEWAY_BINARY`；或 `LATCH_CLAUDE_ADAPTER_BINARY`（`claude-agent-acp`）加 `LATCH_CLAUDE_DIRECT_BINARY` | `direct-migrate.live.test.ts`：适配器上建的会话，Host 重启后定义改为直连，会话接着回答；经网关到本地假模型 |
| `LATCH_OPENCODE_GATEWAY_BINARY`、`LATCH_DSH_GATEWAY_BINARY`、`LATCH_PI_GATEWAY_BINARY` | `opencode-gateway.live.test.ts`（直连与 `opencode acp` 两条路线）、`opencode-direct.live.test.ts`（直连：回复、拒绝与允许的调用、停止、Host 停止后无残留的 `opencode serve`、恢复；`ps` 里没有口令，工具命令看不到口令与网关令牌）、`packages/harness-acp/test/opencode-direct.live.test.ts`（`opencode acp` 建的会话在直连上恢复，选项相同，载入重放；另一例只用 `serve --stdio`：停止不需信号，被强杀留下的 claim 在恢复时释放、不问模型，项目的「总是允许」随会话报告，要 `/usr/bin/sqlite3` 往临时库里写种子）、`dsh-gateway.live.test.ts`、`dsh-gateway-auxiliary.live.test.ts`、`pi-gateway.live.test.ts`、`gateway-fallback.live.test.ts`、`e2e/harness-model-gateway.e2e.ts`（不设时用假 CLI） |
| `LATCH_CLAUDE_DIRECT_BINARY`、`LATCH_OPENCODE_GATEWAY_BINARY` | `packages/harness-acp/test/steering.live.test.ts`：临时 HOME、不登录、本地假模型，追加到运行中的一轮。Claude 的 `now` 打断模型调用，`later` 排在待答审批之后、答复仍送到工具；OpenCode 在工具运行时追加的下一步送达，最后一次模型调用期间追加的不留给下一轮 |
| `LATCH_AGY_BINARY`（本机已登录的 `agy`） | `packages/harness-acp/test/steering.live.test.ts`：两条真实的短提示，经 Latch 的运行时在 Antigravity 的一轮里追加：这一轮在追加处分段、接着跑完，回答追加，用量计入这一轮 |
| 上述 Codex、Claude、OpenCode、pi、dsh 的任一路径 | `gateway-efficiency.live.test.ts`：每个已设路径的 Harness 对本地记录服务跑四轮（含一次工具调用），量前缀稳定、缓存提示、用量逐层是否一致、网关增加的首字节与分块延迟、上下文窗口与压缩（断言用量报到声明窗口的 97% 后下一轮之前先压缩）、失败与取消（429、500、回复中途断开与熔断打开各自的上游请求数、到失败的时长有上限，原因里有服务的原话）；结果写到 `LATCH_GATEWAY_EVIDENCE_DIR` |
| 上述路径中的任意两个以上 | `harness-move.live.test.ts`：每一对 Harness 之间换过去再换回来。默认经本地记录服务核对各自实际发出的请求；`LATCH_RELAY_REAL=1` 时各用本机已登录的模型，下一个要说出上一个记下的暗号（真实调用，提示只有一行）。`LATCH_RELAY_PAIRS=codex-claude,…` 只跑指定的组合 |
| 上述路径中的任意三个以上 | `teams.live.test.ts`：每个 Harness 带队一次，后两个当成员，核对成员同时在跑、结果交回带队会话。默认经本地记录服务；`LATCH_TEAM_REAL=1` 时各用本机已登录的模型，带队会话的汇总要含两个成员的暗号（真实调用，提示只有一行）。`LATCH_TEAM_LEADS=codex,…` 只跑指定的带队 |
| `LATCH_TEAM_REAL=1` 加 `LATCH_TEAM_FLOW=<带队>,<成员一>,<成员二>,<成员三>`（上述路径或 `LATCH_AGY_BINARY`） | `team-flow.live.test.ts`：临时 Git 项目上一支真实团队走完整个流程：各在自己的工作树、带负责范围，两个成员同时把一个谁都不负责的文件的同一行改成不同的值，第三个等第一个、从它的分支开始，说明互通打开，交回前的合并检查，带队按验收要求核对。不论 Agent 怎么做，合并检查都要在 Git 自己认定两人的分支冲突时、且仅在此时，指出这两人和同样的文件；另按各分支的提交与审计判断，项目文件夹前后不变。见到的（各成员失败的工具调用、带队交回后的每条消息）写到 `LATCH_TEAM_EVIDENCE_DIR`。真实调用，成员各改一两个文件 | 同样的变量另跑 `e2e/team-real.e2e.ts`：经页面走一遍——起始页「团队」模式、带队与三个成员各选 Harness、在「负责范围」编辑器里输入并从项目的文件夹建议里确认、第三个「等」第一个、验收要求、在空的成员行输入 `/` 看它列出的是什么，开始后在团队卡上看它运行与交回，带队的回答；成员的审批经 API 允许。按团队记录（范围、先后、名字各不相同）、交回消息（「交给它的要求」与合并检查）与项目文件夹前后不变判断，截图写到 `LATCH_TEAM_EVIDENCE_DIR` |
| 上述 Codex、Claude、OpenCode、pi 的任一路径 | `attachment-path.live.test.ts`：声明不看图的服务，一个 PDF 与一张图片按路径交出，Agent 用自己的 shell 工具读出两者的摘要 |
| `LATCH_NO_LOGIN_<ID>=<程序路径>` | `gateway-no-login.live.test.ts`：空的临时 HOME、不带登录 |
| `LATCH_NO_LOGIN_GROK=<grok 路径>` | 另跑 `packages/harness-acp/test/grok.live.test.ts`：临时 HOME 与 `GROK_HOME`，只发控制请求、不发提示。网关路线不启动 Claude Code、Cursor 配置里的 MCP 服务器（对照旧的家会启动），Latch 给的服务器看到空凭据；`initialize` 读到的模型与思考与 `session/new` 报告的一致；`session/set_mode` 只认 `plan` 等；`_x.ai/session/delete` 删掉会话文件夹；手写的有消息会话经不带目录的 `session/list` 列出、`session/load` 带 `isReplay` 重放 |
| `LATCH_SLASH_LIVE=1` 加 Codex 或 pi 的上述路径 | `packages/harness-acp/test/` 的 `codex-commands.live.test.ts`、`codex-skills.live.test.ts`；`e2e/codex-compact.e2e.ts`、`e2e/codex-skills.e2e.ts`、`e2e/pi-commands.e2e.ts` |
| `LATCH_HELPER_LIVE=1` 加 pi、Codex 或 OpenCode 的上述路径 | `e2e/helper-live.e2e.ts` |
| `LATCH_HELPER_PROPOSALS_LIVE=1` 加 Codex 或 OpenCode 的上述路径 | `e2e/helper-proposals.e2e.ts`、`packages/harness-acp/test/codex-skills.live.test.ts` |
| `LATCH_CODEX_ACTIONS_LIVE=1` 加 `LATCH_CODEX_GATEWAY_BINARY` | `packages/harness-acp/test/codex-actions.live.test.ts` |
| `LATCH_CODEX_DELETE_REAL=1` 加 `LATCH_CODEX_GATEWAY_BINARY` | `apps/host/test/codex-delete.live.test.ts`：用本人的登录在临时项目里发一句极短的提示（一次付费的回合），经 Latch 删除会话，再用本人的 `codex app-server` 的 `thread/read` 核对它已读不到这个 thread；只打印布尔值 |
| `LATCH_CODEX_IMAGE_REAL=1` 加 `LATCH_CODEX_GATEWAY_BINARY` | `apps/host/test/codex-image.live.test.ts`：用本人的登录生成一张图（一次付费的图片生成），图片工具的行要带图片附件 |
| `LATCH_LIVE_AGENT_MENTIONS=dsh`、`standard` 或 `standard-to-dsh` | `agent-mentions.live.test.ts` 在临时 Host 中调用 DeepSeek 官方 `deepseek-flash`（计费）。涉及 DeepSeek Harness 的两个方向还需 `LATCH_DSH_GATEWAY_BINARY` 指向已安装的程序。用 `LATCH_LIVE_DEEPSEEK_KEY_FILE` 指向本人的临时 0600 密钥文件，用 `LATCH_GATEWAY_EVIDENCE_DIR` 指定结果目录。用例核对主动选人、同轮返回对方独有的展签副标题、关闭主动协作后无新增投递，以及此时人工双向 @ 重试各只收一次。反向用例还核对目标 DSH 的网关记录、本轮工具限制的审计回执和来源聊天的最终答复。 |
| `LATCH_DSH_BINARY` | `packages/harness-acp/test/dsh-mode.test.ts` 与 `apps/host/test/dsh-config.test.ts` 的真实部分（临时家目录里的 `--dump-config`），无模型调用 |
| `LATCH_AGY_BINARY` | `antigravity.live.test.ts` |
| `LATCH_COMPUTER_GUIDE_LIVE=codex=<路径>,claude-agent=<claude-agent-acp 路径>,opencode=<路径>` | `computer-guide.live.test.ts`：CLI 用自己的登录与模型，假 Driver，不碰桌面；替换与前置的 A/B（[MCP.md](MCP.md#给-agent-的指引)）。`LATCH_COMPUTER_GUIDE_ARMS=replace` 或 `prepend` 只跑一组，`LATCH_COMPUTER_GUIDE_RUNS` 每组次数，`LATCH_COMPUTER_GUIDE_VENDOR_FILE` 是 Driver 原文（不进仓库），`LATCH_COMPUTER_GUIDE_BROWSER=0` 跳过 latch-browser 一项，`LATCH_COMPUTER_GUIDE_EVIDENCE_DIR` 写下每轮的结果。`PATH` 里的 `cua-driver` 与 `cua` 要换成只记录的替身 |
| `LATCH_CODEX_QUOTA_BINARY` | `harness-quota.live.test.ts`，结果写到 `LATCH_CODEX_QUOTA_OUT` |
| `LATCH_CODEX_ACCOUNTS_BINARY` 加 `LATCH_CODEX_ACCOUNTS_HOME`（第二个已登录账号的目录，历史已链接到默认 Codex） | `codex-accounts.live.test.ts`：按正常流程以「共用会话记录」添加第二个账号，同一会话在两个登录间原地换号再换回，确认仍是同一个 thread、没有带文字记录；结果写到 `LATCH_CODEX_ACCOUNTS_OUT`，最后删除会话 |
| `LATCH_CODEX_SPEED_BINARY`（本机已登录的 `codex`） | `packages/harness-acp/test/codex-speed.live.test.ts`：Codex 自己的登录，一个一词的回复；选与 thread 起始相反的速度档，核对它随这一轮发出、新进程恢复 thread 后读回同一档，然后归档这个 thread；模型、档位与结果写到 `test-results/codex-speed-live.json` |
| `LATCH_LIVE_HARNESS` 和 `LATCH_LIVE_HARNESS_BINARY` | `e2e/harness-acceptance.e2e.ts`，在真实浏览器中验收所选 CLI 的一轮回复与重入 |

电脑指引、Codex 额度与速度、Antigravity 实测与单回合浏览器验收使用 CLI 自己已有的登录与模型。它们在临时 Host 与临时项目里发送极短的提示，不读取 CLI 自己的任何文件。

`LATCH_GATEWAY_EVIDENCE_DIR` 与 `LATCH_AGY_EVIDENCE_DIR` 收每一轮去掉正文的结果。

`apps/host/test/agent-consultation-replies.test.ts` 用受控时钟核对目标状态唤醒、静默回读从 300 毫秒至 5 秒的退避、撤权和 45 秒到期。`e2e/helper-chat.e2e.ts` 从发起聊天核对无回复时的待审批入口，并检查返回协作卡后的键盘焦点。

个人 Agent 协作用 `apps/host/test/agent-consultations.test.ts` 核对内置文字回合没有工具、普通 ACP 按目标授权使用自己的模型，以及撤销后旧轮次不能发出委托。`agent-consultations-dsh.test.ts` 用假 DSH 核对旧授权与逐轮工具限制，`e2e/helper-chat.e2e.ts` 从设置页保存授权并检查协作回执。

#### 单回合浏览器验收

构建页面后从仓库根目录运行。默认使用本地 ACP 夹具走完报告面板与重启重入。实测时每次只选 `codex`、`claude-agent`、`pi`、`antigravity`、`grok`、`qwen` 或 `goose` 中的一项，程序路径使用已安装的预设命令。此例用 Codex 验收待办提议。

```sh
LATCH_LIVE_HARNESS=codex \
LATCH_LIVE_HARNESS_BINARY=/absolute/path/to/codex \
LATCH_LIVE_HARNESS_MODE=todo \
NODE_OPTIONS=--disable-sigusr1 \
pnpm exec vitest run --config e2e/vitest.config.ts e2e/harness-acceptance.e2e.ts --maxWorkers=1
```

用例经浏览器发送一次固定短答，核对 Host 的终态、回复与回合，检查该 Harness 报告的模型、额度与扩展情况，再重启临时 Host 并打开同一会话。默认模式要求模型只返回 `LATCH-OK`。Codex 可加 `LATCH_LIVE_HARNESS_MODE=todo`，在「我的 Agent」中发送一条合成提议，请人经界面接受并打开对应待办。只有参数精确匹配的 `latch-skills.propose_todo` 可以得到一次测试批准，待办保持未开始。

临时 Host 只查找选定的程序。Antigravity 与 Claude 的启动环境关闭自动更新，Claude 另关闭官方市场的自动安装。结果只输出状态、固定失败类别、数量与核对结果。报告面板失败后仍检查同一回合能否在 Host 重启后重入。浏览器或 Host 关闭失败时保留本次验收的临时目录，输出关闭状态与目录路径。设置 `LATCH_LIVE_HARNESS_EVIDENCE_DIR` 可保存重入后经过文字核对的回复正文裁图。运行时保持 Playwright 的调试日志与跟踪关闭。登录、拒绝、超时与偏离短答按实际结果记录。真实 CLI 配本地假模型的验收另见 `gateway-no-login.live.test.ts`。

### 原生中继吞吐

`e2e/native-swift-throughput.e2e.ts` 与 `e2e/native-android-throughput.e2e.ts` 分别在 Swift 夹具、Kotlin `:testkit` 夹具与本地自建中继之间放一个注入 RTT 与带宽的 TCP 代理（只整形手机一腿，中继不设配额），测显式下载（经大块连接的连续 1 MiB 读取）与控制连接读取的吞吐、单元数与哑单元比例，经中继的附件分段上传的吞吐，以及控制连接上小请求的往返时间（连接静默后与连续发），结果写入 `test-results/native-throughput/rows.json`（Android 写入 `android-rows.json`）。默认一组短用例；`LATCH_TRANSFER_MATRIX=1` 跑 RTT 50/150/300 ms × 20/50/100 Mbit/s 的 8 MiB 矩阵，`LATCH_TRANSFER_CASE=<rtt>,<mbps>,<bytes>` 只跑一组，`LATCH_TRANSFER_DIRECTION=download|upload|control` 只跑一类，`LATCH_TRANSFER_LEGACY=1` 去掉 `nativeBulkUpload`，按没有大块上传连接时测上传。代理的延迟不经过端点的 TCP 拥塞控制，测的是窗口、填充节奏与请求往返决定的上限。

### 跨子网配对的真机验收

用独立数据目录和临时工作区启动 Host。在能互访的两个私网子网上分别连接 Mac 与 iPhone。USB 线可用于安装 App，验收办公 Wi‑Fi 时关闭个人热点。两端先看见六位数字，取消一次并确认 Mac 未增加设备。用新二维码重试，逐位核对后在 Mac 系统窗口批准，再确认手机能打开该测试 Host。登记后重新打开 App，用「用 Mac 的局域网地址重连」或扫新的二维码，检查仍是原来的一条设备记录。若首次只出现设备名，验收覆盖的是同网快捷配对。只记录流程结果，配对二维码不截图。

### 原生重放与恢复

`native-replay.test.ts` 与 `native.test.ts` 验大段中文及表情文本的完整编码次数、原生结构限额、可见事件合并、7 条业务事件加续接标记的边界和超限时的 checkpoint。`native-swift.test.ts` 用本地 HTTP/2 连接检查长行分片、连发 32 帧、列表和正文交错、迟到的列表快照不能代替正文、仅有预览的阅读从 checkpoint 开始、坏帧修复不再带旧游标、缓存降权与暂停写入时切会话。`replay-interrupted` 在界面应用正文后切断旧流，核对迟到回执被拒、新流接续游标且不重绘同一版本。排队互操作分别在原窗和换窗后检查纯截图自动派发、原始字节及原请求重试不重复交付。`native.test.ts` 连排三条，分别验证超时、重新验证后断开仍按序执行，以及撤销、降权和主动停止仍拦截。手动引导的同轮重试只交付一次。选路用例验证冷却恢复、仅剩直连和迟到的直连，并暂停错峰计时器，确认明确失败时仍可立即尝试备用路径，撤销后停止拨号。`e2e/native-swift-relay.e2e.ts` 验本地中继和换路后的恢复。

### iOS 模拟器用例

用 `LATCH_IOS_SCENES=review-large` 从列表进入 222 个文件的「本轮」，切到 662 个文件的「这个会话」，前进到连续新增 1,200 行的文件再返回。检查首次绑定正文窗口、同一文件的请求次数、长差异首屏挂载行数和连翻后迟到的响应。iPad 还要在文件栏和标题中同时看到当前文件名，顶部标签栏保持隐藏。截图旁的 JSON 记录从触发操作到对应代码视图完成排版并与窗口相交的毫秒数。夹具的普通文件响应等待 60 毫秒，不含真实 Host 计算、设备验证和网络耗时。

`conversation-fill` 先显示短缓存，复核后补入一页仍然折叠的命令，等截图读到加载提示再放行下一页。用例核对短页和提示靠上排列，等待时回复位置稳定，补满后原提问出现且最新回复在下半屏。`conversation-fill-retry` 在同一次打开中核对等待转为失败后原文保持原位，重试入口紧邻失败提示。

`conversation-reopen` 和 `conversation-reopen-history` 用多页历史的真实会话视图，分别检查旧位置超出折叠后的正文时最新回复可见、仍有效的历史问题恢复在屏幕上部。两种情况均不注入滚动手势。`conversation-reopen-updates` 从最新轮定位到历史提问，再提交已有回复并新增一问一答，检查提问仍在上方且按钮显示「2 条新内容」。另用 `scroll-bench` 模拟目标轮挂载前连续触发八次布局提交，检查只请求一次，挂载后仍相对导航栏下缘恢复阅读位置。

`stream-bench-long` 让定稿带上最后一段，检查格式和新段落、同一行未重新挂载、没有回退到纯文本或旧前缀，并测量并发请求同文时实际解析的次数。在 512 个会话中连续读取末项 100 次，检查仅解析一次，同修订更新、切换和清空后读取新结果。

用 `LATCH_IOS_SCENES=scroll-bench` 在流式长对话中检测上翻、补页和回到最新，记录各阶段帧耗时和阅读位置偏移，检查跳转后恢复跟随。再让暂停队列占用实际高度，模拟布局恢复到超出底部的旧偏移。断言进入时已有可见正文，流式阅读和两种补页保持位置。另模拟补页增加 600 点高度、原行延迟挂载时又上翻 16 点，检查下一次滚动前后的位置与原行重新挂载后的实测偏差。核对队列弹出后仍跟随末尾、偏移已纠正、视口内确有正文。记录最后一轮实际下缘与滚动高度，截图时保留暂停的队列。上翻后收起队列，检查阅读位置保持不变。复现三次定位请求耗尽后尾轮才挂载、只露出底部留白时的恢复，并检查不会干扰主动上翻。

`attach-keyboard-dismiss` 在队列暂停、草稿含附件时实际输入，核对收起按钮的命中区域、编辑控件识别和再次编辑，收起两次后文字与附件仍在。`prompt-queue` 和 `prompt-queue-paused` 验证默认收起时只有一行、整行可点、实际收放、更新保留状态、清空复位，并核对展开后的正文、暂停提示、直接引导和回复框位置。`prompt-queue-failed` 和 `prompt-queue-unknown` 验证折叠时保留异常提示。`prompt-queue-updated` 检查桌面编辑后同一行自动更新文字、附件数和引导按钮。`prompt-queue-finished` 检查本轮结束后，已暂停的队首可以直接发送。两个场景均检查无核对页。

`steer` 在实际输入栏中依次选择引导、排队和引导，记录麦克风和主按钮的屏幕位置及主按钮宽度，并核对两种操作的文字。`attachments-tray` 检查准备阶段不会锁住托盘或提交部分内容，先选的图片处理得更慢时仍按选择顺序入列。用本地图片提供器验证粘贴后立即发送会等待原图，超量粘贴不会抢先提交。

`attach-upload-` 通过会话、新会话和 Agent 首聊的真实输入控件发送，包含运行中只排队一张图的情况，暂停模拟上传，核对屏幕上原文、附件进度与下一条草稿的位置。模拟中断后检查同一附件可重试、两段文字都保留、没有提前写入待确认请求。`attach-upload-prepare` 在文件准备时发送，检查其中一份读取失败会阻止整条提交。

会话列表和输入栏的截图可用 `LATCH_IOS_SCENES=workspace,work-list,conversation-reading` 筛选。`workspace-offline` 与 `work-list-offline` 展示同一台电脑断线后的两个列表。`notice-failure`、`notice-undo`、`conversation-offline`、`state-error` 与 `state-empty` 展示失败与「撤销」提示条、断线时的标题栏「重试」和共用的失败与空状态。`conversation-reading` 提供超过一屏的回复，供滚动和软键盘验收。`project-files` 场景可从会话进入项目文件夹，也可在消息输入框键入 `@`，按文件名筛选并点选引用。设置 `LATCH_IOS_LIVE_WORK=1` 会在 Live 夹具的临时 Host 建立一个项目、一条待办和一个关联会话。模拟器配对后可验证创建、发言、状态变更和文件预览。

`session-team` 提供同一带队会话下的四名成员、同名独立会话和另一项目，用于检查成员排序、折叠、搜索和回到对应会话。

`work-list` 提供带优先级、备注与标签的待办，可实走分组折叠、搜索和筛选恢复；`work-list-offline` 对照离线摘要的展示范围。

`agents-loading` 可与 `agents`、`agents-locked` 对照检查首次读取、已有目录和权限不足。`question-reminder` 在 App 内建立基线后产生一个模拟提问。可分别点横幅与灵动岛回到会话，提交回答后检查两处提醒撤下。需在支持灵动岛的 iPhone 模拟器上验收系统展示。

`agent-consultation` 可从来源回执点进原回复并用系统返回回到来源；`agent-consultation-long` 提供超过折叠阈值的长协作回复，用于核对展开/收起按钮与「查看原对话」往返过渡。`agent-consultation-approval` 可允许或拒绝原审批。夹具随即切到下一轮审批，原回执打开的页面应收起审批控件。

`review-conversation`、`agent-review-conversation` 与 `work-review-conversation` 用于在 Code、我的 Agent 和待办关联会话里分别输入 `/changes`，打开差异后返回同一会话。此时切到 Code，应看不到从我的 Agent 或待办留下的审阅页面。

`usage-empty` 展示没有自有登录 Harness 且 Host 未提供用量统计的弹窗，截图用例检查空提示在弹窗中的水平位置。

`inbox-attention` 截图核对待核对、失败、待审批、待回答及已打开和已核对的会话，`inbox-attention-large` 重点核对首屏两条待处理行的大字号换行。`inbox-attention-dot` 用于检查 Code 页签的提示点。Swift 互操作用例另核对旧摘要和结算 ID 不匹配时的显示。`conversation-find` 展示同一个词在较早提问和回复中的命中。原生查找的 Swift 用例另行核对流式回复、可见文本和原轮定位。

`work-waiting`、`work-approval-waiting` 用于从待办详情点开当前提问或审批，再返回原待办。`work-waiting-large` 用辅助功能大字号核对问题换行，以及「去回答」位于完整问题下方。`type-a1-*` 与 `type-a3-*`（`LATCH_IOS_SCENES=type-`）以系统的 `-UIPreferredContentSizeCategoryName` 启动参数在 accessibility1 与 accessibility3 下重画 Code 列表、对话、审批与提问，要求关键标签各读出一次。`work-waiting-multiple`、`work-waiting-read-only` 和 `work-waiting-settled` 分别检查多个问题、只读和来源已变化。`review-list`、`review-conversation` 和 `work-review` 分别从会话列表、会话和待办进入审阅，检查 iPad 的侧栏、当前文件和返回位置。 `review-read-only` 用同一份差异验证「查看提交」入口和写操作的可见性。

`account-models` 打开「Codex · 工作」的模型页，在窄、宽 iPhone 与 iPad 的浅色和深色画面上核对工作账号的模型与刷新入口。`account-thinking` 显示选中工作账号的 Fast 模型和它报告的思考档位。Swift 互操作用例核对开始和分叉的请求、切换账号或模型后清除原选项、项目默认网关、额度与锁屏简称。

`usage-widgets` 用额度页的数据写出额度小组件的副本（Antigravity 读于 40 分钟前），供在主屏与锁屏手动放置小号、中号、矩形与圆形小组件，核对过时标记、设置里选 Harness 与按下回到额度表。App Group 只在带权限文件的模拟器构建（`CODE_SIGN_IDENTITY=-`）里可用，无签名构建的小组件只显示「打开 Latch 读取」；文件保护只能在设了密码的真机上看。

| 开关 | 用例 | 作用 |
| --- | --- | --- |
| 无 | `e2e/ios-app.e2e.ts` | 用临时 DerivedData 构建真实 App，禁用签名，不启动；核对 `Latch.app` 不含 Live 标记与软件密钥符号 |
| `LATCH_IOS_SCREENS=1` | `e2e/ios-screens.e2e.ts` | 构建 `LatchScreens`，在自己新建的模拟器上按 `-LatchScene` 截固定样本场景的浅深色，不连 Host |
| `LATCH_IOS_LIVE=1` | `e2e/ios-live.e2e.ts` | `LatchScreens` 的 Live 模式连接 `startTestHost` 的临时 Host，供人在模拟器里实走 |
| `LATCH_IOS_QUEUE_UI=<新建的临时目录>` | `e2e/ios-live.e2e.ts` | 在 `LATCH_IOS_LIVE_DEVICE` 指定的已启动专用模拟器，用预装的 `LatchScreens` Live 模式验证截图排队 |
| `LATCH_IOS_CLIPBOARD_TEST_DEVICE=<UDID>` | `e2e/ios-clipboard.e2e.ts` | 默认只用随机命名的独立 pasteboard；设置后在自有模拟器上验证公开标记的往返与清空 |
| `LATCH_IOS_STAGE_PROBE=<前缀>` | `e2e/ios-pairing-stage.e2e.ts` | 只读的公开阶段探针，不操作模拟器、剪贴板或产品状态 |

截图排队的 Live 用例会让测试模型停在第一轮。出现 `host-ready` 后，在临时目录创建空文件 `pair`，通过原生入口配对，打开「截图排队验收」。先只加一张测试截图并排队，再用另一张图配上 `Check the screenshot before changing the layout.` 排队。用宽、高都超过 400 像素的测试图片。确认列表中有两项后创建空文件 `drain`。用例释放第一轮，将队列和模型实收结果写入同一目录。无界面的 Swift 互操作用例另行核对空说明、切换会话、重绘后的 PNG 字节和重试去重。iOS 27.2 模拟器可能在配对落盘时拒绝 Vault 的 Class A 设置；使用单独的测试存储时要注明这一差异，文件保护留到真机验收。

`ios-screens` 与 `ios-live` 需要已安装的 iOS 模拟器运行时。`ios-screens` 的选项：`LATCH_IOS_SCENES`（逗号分隔的场景前缀）、`LATCH_IOS_SCREENS_DERIVED_DATA`（调用者管理的构建缓存）、`LATCH_IOS_SCREENS_DIR`、`LATCH_IOS_SCREENS_DEVICE=<udid>`（只在这台已有模拟器上截）、`LATCH_IOS_SCREENS_KEEP_RUNNING=1`（仅与前者一起，截图后留下夹具 App）。

`ios-live` 的选项：

| 变量 | 作用 |
| --- | --- |
| `LATCH_IOS_LIVE_HOLD=<文件>`、`LATCH_IOS_LIVE_HOLD_MINUTES` | 保持运行直到该文件出现或到期（默认 120 分钟） |
| `LATCH_IOS_LIVE_PAIR_SECONDS` | 等人在该时限内配对并断言成功 |
| `LATCH_IOS_LIVE_HOSTS=2` | 同一私网地址上再起一台测试 Host |
| `LATCH_IOS_LIVE_KEEP=1`、`LATCH_IOS_LIVE_DEVICE=<udid>` | 创建并留下可复用的模拟器 `latch-hands-on`（UDID 写入输出目录的 `device.txt`）；在已有模拟器上运行 |
| `LATCH_IOS_LIVE_DIR` | 输出目录，默认 `test-results/ios-live/` |
| `LATCH_IOS_LIVE_HISTORY`、`_AGENTS`、`_ATTACH`、`_ACTIVITY`、`_COMPUTER`、`_METRICS`（各 `=1`）、`LATCH_IOS_SLASH=1` | 另加对应的夹具数据：可接入的历史、我的 Agent 与定时、收附件的假 Agent、人工任务、错过的定时、正文流的流量采样、命令与模板 |
| `LATCH_IOS_LIVE_GUI_CLIPBOARD=1` | 受控的共享剪贴板验收，见下 |

保持运行时用控制文件驱动：`<文件>.pair`（`.pair2`）换新连接码，`.wait<n>`、`.revoke<n>`、`.stop<n>` 操作第 n 台 Host，`.run`、`.fail` 运行人工任务，`.received`、`.metrics` 写出只含元数据的采样；状态与原因写在 `<文件>.info`。

规则：

- **模拟器。** 只关闭与删除本次创建的设备，不按名称清理历史设备。对 `DEVICE` 指定的已有设备不关闭、抹掉或删除，只安装、启动与停止 App 并清空剪贴板；`ios-screens` 结束时恢复它原来的浅深色。
- **连接码。** 只经 `devicectl device pasteboard copy` 的标准输入进模拟器剪贴板，不进参数、环境、文件与日志；码被用掉后、换码前与结束时清空。
- **剪贴板同步。** Simulator 或 DeviceHub 打开时会把模拟器剪贴板同步到本机与通用剪贴板，所以默认无界面运行模拟器，开始时与每次写码前都检查这两个程序：打开时不写码，并在 `.info` 写明原因。
- **GUI 剪贴板验收。** 只在 `LATCH_IOS_LIVE_GUI_CLIPBOARD=1`、有 `HOLD`、且设备是本轮新建或 `DEVICE` 明确指定时进行。先在内存保存 Mac 剪贴板（读不全即拒绝，不替换原内容），用公开随机文本做双向同步的正控（各 5 秒内）与关闭共享后的负控（各 10 秒），没有成功的正控不接受负控；通过后才发一次码。两个 GUI 都退出且剪贴板仍属本次测试时才恢复原内容；人后来复制的内容保留。中断或等待不算通过，这也不是永久隔离保证。
- **网络。** Host 的原生监听绑定默认路由接口的私网地址，只在这次运行期间存在、局域网可达，连接仍需连接码。测试 Host 不发布 Bonjour，配对码的局域网提示 2 分钟后失效。

个人助手用 `agent-chat-history.test.ts` 验证已结算历史、授权和原消息身份，`helper-chat.e2e.ts` 验证点击来源。派给 Code 的任务在 `my-agents.e2e.ts` 中从总览和原聊天打开同一审批；iOS 对应 `agent-delegated`、`agent-delegated-chat`、`agent-delegated-open` 截图场景。

`e2e/code-side-question.e2e.ts` 在运行中的 Code 会话里选取日志和差异，并经输入框提及个人 Agent。临时 Host 和本地模型核对原处编辑、取消后焦点归还、输入法组字、请求 ID 不变的重试、可选的上条答复摘录、权限收窄，以及打开固定聊天时带入可编辑的内容、保留双方草稿且不发消息。另核对插入 Code 草稿后的显式发送。个人聊天的协作问答用 `helper-chat.e2e.ts` 核对 Markdown 正文、真实收件人、审批和往返焦点。`apps/host/test/side-questions.test.ts` 覆盖回执、选区修订、撤权、隔离模型请求与重启。

`e2e/agent-project-sessions.e2e.ts` 在临时 Host 上核对个人助手的项目问答、原审批、返回焦点、已有草稿和撤权，检查阅读标记重载后仍在、只用于原项目且不会被不完整列表推进，再以 1,000 条合成摘要测量切项目到新行绘制的时间。输出位于 `test-results/agent-project-sessions`，包括 16 个样本的中位数和 p95、展开行数和正文读取次数。日常输入与空间切换的对照可使用下方的 `LATCH_SPACE_BENCH`。Host 的 `project-session-lookup.test.ts` 覆盖个人聊天入口、筛选、来源、部分可见和权限变化。

Agent 自行组队用 `e2e/team-auto.e2e.ts` 在临时 Host、本地模型与假 ACP 进程上运行，覆盖 Code、个人固定聊天、外部 ACP 引擎入口与常规编辑勾选项边界、借用助手指令、重复使用同一聊天以及人工审核名单；ACP 带队自行组队与首轮自动核验、个人 Agent 按团队编制派队及已派出代码会话续发闭环由 `apps/host/test/agent-dispatch-loop.test.ts` 覆盖。权限收窄、团队停止与结果回传由 `apps/host/test/teams.test.ts` 覆盖。

派发确认用 `apps/host/test/agent-dispatch-loop.test.ts` 核对确认前未启动、只改一名成员的 Harness 和团队交回。`agent-dispatch-review.test.ts` 检查批量选择、跨设备竞争、幂等重试、宽松权限下的追问，以及没先问就开始的派发在交接、快照和审计里带 `unasked` 而确认过的不带；`handoffs.test.ts` 检查该标记只随 Agent 派发保存、只发给看得到来源的设备。`simulator-live.test.ts` 用假模拟器检查即时与排队成员均不继承设备输入授权。`dispatch-profiles.test.ts` 检查配置解析和权限边界，`custom-agents.test.ts` 与 `agent-routes.test.ts` 检查偏好持久化、设备权限及保留的通用 Agent。网页的 `agent-dispatch-preferences.test.ts`、`my-agents.test.ts` 与 `components-composer.test.ts` 覆盖设置失效、并发编辑和确认卡，`dispatch-levels.test.ts` 逐档核对放手程度的表格、页头标记和「没先问你」的状态。

`e2e/personal-agent-upgrade.e2e.ts` 用临时 Host 和本地假模型，在分别登记的浏览器中打开同一张派发卡。发送前还会验证草稿卡的修改、取消、删除与撤销、前后文和跨页面恢复。首聊核对 Host 收到的完整原文和已发送的卡片。桌面、平板、手机宽度均检查深浅色和误触防护。手机宽度另模拟配置过期与提交结果未知，核对取消、原请求重试和记住配置。这些是浏览器用例，未覆盖真机、原生 iOS 应用或真实模型表现。

`e2e/background-activity.e2e.ts` 打开一个会话，让同一临时 Host 上的另外三个会话各切换两次模型和工具。浏览器侧核对每次状态变化、侧栏顺序与选中项，并计数六次切换期间的快照 GET：普通列表提示为六次，启用阶段更新为零次。会话结算并改名后，页面应重读快照显示新标题。

原生会话首屏用 `ios-screens` 的 `inbox-first-rows` 场景验收。夹具先提供会话摘要，测试从模拟器截图中确认项目行已经出现，再放行团队关系，核对同一成员只出现一次并缩进到带队会话下。`inbox-pinned` 核对「置顶」在「等你处理」之后、置顶会话在项目里再出现一次（SE 这类矮屏上第二次落在标签栏下，用默认设备跑）。共用状态的场景登记在 `STATE_WORDS`，检查符号、标题和唯一的操作居中、各出现一次。长会话的尾窗由 `task-content.test.ts`（Host 按序列化后的字节切窗）、`transcript-window.test.ts`（结构超限与过大的消息成为替身、审批与提问原样、`before` 范围读取）与 `native-swift.test.ts`（Host 的结构检查与 Swift 解码一致、整形后的会话都按对话打开、更早的消息接得上）核对；`conversation-window-earlier` 与 `conversation-clipped` 场景截「更早的消息」与「显示全文」。

`prompt-inflight` 延迟排队回执，发送后立即输入相同文字并给新草稿选发送方式。检查第一条的暂存、输入焦点、防重与回执后的新草稿。`conversation-sending` 场景停在发送回执到达前。截图检查新消息、发送进度与输入栏从上到下的顺序，同时核对这段时间没有出现重试按钮。

`native-push.test.ts` 用本地 HTTP/2 假 Apple 服务和临时密钥检查签名、投递、失效令牌回退及待办撤回。`ios-screens` 的 `push-approval` 场景检查原生待审批界面。要验收手机锁屏时的真实投递和灵动岛入口，需要匹配签名的 iPhone、Apple 推送凭据和发出审批的测试 Host，见[手机通知说明](IOS-NOTIFICATIONS.md)。

原生待办的投影、旧窗口、确切问答或审批和提交版本由 `native-swift.test.ts` 编排。交付与原回合的组合读取经实际原生连接换路用例核对，复用原正文租约时拒绝旧连接的下一次读取和发布。缓存回归暂停旧 Vault，检查快速重开时的新资料库会等待收尾，离线只读到已撤下私有项的快照。用 `ios-screens` 的 `work-`、`review` 场景查看任务列表、来源、同 SHA 证据和文件栏布局。输入框由 `reply-quote-draft` 和 `terminal-draft` 场景检查草稿恢复、相邻输入、退格或 × 移除、撤销与重做，并截取浅深色界面。回复排版、消息图片与团队看 `markdown`、`markdown-code`、`markdown-prose`、`markdown-dense`、`markdown-diagram`、`pictures`、`team-results`、`team-graph` 场景，Markdown 分块、团队结果的读取与团队分工卡的位置和末端由 `native-swift.test.ts` 核对。实走「待办 → 原回合 → 回到待办」在本次创建的模拟器及临时 Host 上做，覆盖较窄权限、锁屏和断连。审阅还检查 iPad 横竖屏、分屏、辅助使用字号、长路径与过期警告。

Live 模式只在 `LatchScreens`（仅模拟器）中编译，用进程内存里的软件密钥代替 Secure Enclave；TLS、敲门 HMAC、根证明、正文窗口与 requestId 与产品相同。`pnpm check:boundaries` 核对这些代码不进 `Latch` 目标。

### Android 构建与模拟器用例

Android 工程（`native/android/`）共享同一套协议向量、Host 互操作与变体隔离检查：

| 命令 / 用例 | 作用 |
| --- | --- |
| `./gradlew :core:test` | JUnit 4 共享向量（`security-v1`、`link-v1`、`task-delta-v1`、`slash-match-v1`、`shell-unwrap-v1`、`board-v1`）、`EncryptedVault`、`PacedTextReveal` 与 Markdown 解析 |
| `pnpm test --project @latch-code/host-android` | `apps/host/test/native-android.test.ts`：直连 TLS 1.3 mTLS、跨子网六位核对码、`outer-pad-v2` 中继、304 ETag、`delta-v2` SSE、文件与看板、个人 Agent、10 分钟窗口续期与设备撤销墓碑 |
| `e2e/android-app.e2e.ts` | 构建 `assembleProductDebug`，核对 APK 内置开源与品牌许可声明，并扫描全部 `classes*.dex` 确认不含 `ScreensStage`、`LiveSoftwareKeys`、`RenderProbe` 或软件密钥符号 |

队列场景使用 `--es latch_scene prompt-queue` 或 `--es latch_scene prompt-queue-paused`。核对默认只显示「接下来」、数量和必要的暂停提示，点按后按顺序列出正文和附件数，再次点按后隐藏明细。用 `--es latch_theme light` 或 `--es latch_theme dark` 选择外观。

模拟器验收只使用 `screens` 变体（`codes.latch.android.screens`）和本次新建、结束后删除的 AVD，配合 `startTestHost`（临时目录与端口 0）实走会话、看板、审批、提问、个人 Agent、浅深色与手机/平板双栏布局；配对凭据不进命令行、日志或截图。

Android 的 `question` 场景检查非阻塞的纯选项题，`question-form` 在窄屏打开键盘，检查越界提示、第二题滚动与提交、跳过操作；`agent-chat` 预留另一个代码会话，核对平板显示个人 Agent 自己的聊天。须在本次新建的模拟器中实际打开对话，APK 产物检查无法发现运行时字节码校验失败。iOS 的 `work-question` 场景检查可跳过的非阻塞表单，`history-lost` 和 `history-recovery` 分别检查接入记录丢失与原账号带文字记录重新开始。`native-android.test.ts` 还核对切换会话后旧响应失效、相同长度的投递状态变化与当前会话提问。`questions-harnesses.e2e.ts` 核对多设备竞争、正文草稿、规划切换和异步建议填入。

### 性能测量

默认跳过。读数只用于同一台机器、安静窗口里的前后对比，不作跨机器阈值；没有开启断言的基线通过不代表预算达标。

测原生会话滚动时，在本次新建的模拟器中用 `-LatchScene scroll-bench -LatchScrollBench <UUID>` 启动 `LatchScreens`，从该 App 的数据容器读取 `tmp/scroll-bench-<UUID>.json`。比较前插耗时和位置偏移前，先确认 `prependsDelta` 大于零、`anchorTracked` 为真。模拟器帧间隔不能推算真机帧率。

| 开关 | 用例 | 选项 |
| --- | --- | --- |
| `LATCH_DESKTOP_IDLE_BENCH=1` | `e2e/desktop-idle.e2e.ts` | macOS Electron 使用临时 Host 和长会话。全屏显示 20 分钟、隐藏 15 分钟、恢复显示 10 分钟。每 30 秒记录进程内存与 CPU、自然 JS 堆、DOM 节点与监听器数、请求次数，以及窗口和网页可见状态。核对 renderer PID 与页面时间原点，最后点侧边面板验证响应，再强制 GC 一次区分保留内存与待回收垃圾。`LATCH_DESKTOP_IDLE_PHASE_MS` 可设三个逗号分隔的阶段时长，`LATCH_DESKTOP_IDLE_SAMPLE_MS` 可设采样间隔，均以毫秒计。`LATCH_E2E_UI_DIR` 指定构建，`LATCH_DESKTOP_IDLE_LABEL` 区分 `test-results/desktop-idle/` 下的记录。 |
| `VITE_LATCH_UI_PERF=1` | `packages/ui/test/v9-performance.test.tsx` | `VITE_LATCH_UI_PERF_ENFORCE=1` 时超过每帧 8ms 的脚本预算即失败；只量脚本，不量合成 |
| `LATCH_WORKSPACE_SOAK=1` | `e2e/workspace-stability.e2e.ts` | 同一窗口反复经过对话、看板、Agent、搜索、市场和当前设备的设置分类；校验草稿、Host 消息列表与页面身份，记录每轮回收后的堆、节点和监听器。 |
| `LATCH_ACP_SESSION_BENCH=1` | `e2e/acp-session-performance.e2e.ts` | 在临时 Host 的 ACP 会话文件中分别放入 20 轮和 5,000 轮合成历史，每轮 3 行与 1 条输入回执。重启 Host 后在 Chromium 中打开会话、预热假 Agent，再连续点击发送。记录首个出现发送反馈的动画帧、假 Agent 收到请求的时间、历史页字节数，以及空闲和连续发送时的事件循环延迟。报告同时给出 5 ms 采样间隔的原始读数和扣除间隔的值。默认每组 20 个样本，`LATCH_ACP_SESSION_SAMPLES` 可设为 2–100。`LATCH_ACP_SESSION_PROFILE=1` 另采 CPU 样本。结果在 `test-results/acp-session-performance/<LATCH_ACP_SESSION_LABEL>/result.json`，默认标签 `current`。 |
| `LATCH_LARGE_HISTORY_BENCH=1` | `e2e/workspace-stability.e2e.ts` | 记录 8 轮长回复的定时读取与详情流量，再验证输入。另往返切换超出详情缓存预算的会话，强制 GC 后用弱引用核对浏览器至多保留一个旧详情的消息数组。`LATCH_E2E_UI_DIR` 和 `LATCH_SPACE_LABEL` 选构建与结果名。 |
| `LATCH_SPACE_BENCH=1` | `e2e/space-performance.e2e.ts` | 在 60 行 Code 侧栏旁输入，并在两个已打开的聊天间切换。记录点击到选中和正文出现的帧、快照和详情请求数、关闭状态的菜单项数，以及按键到下一帧的耗时。`LATCH_E2E_UI_DIR` 指定构建，`LATCH_SPACE_LABEL` 区分 `test-results/space-performance/` 下的读数。`LATCH_SPACE_SOAK=1` 连续切换 112 次，每隔 32 次在同一空间强制 GC，记录 JS 堆、节点和监听器数。另一例在 25 个真实会话间交替直接点开与悬停 400ms 后点开从未打开过的会话，比较点击到正文出现（`<结果名>-open.json`）；`LATCH_SPACE_THROTTLE=4` 降低 CPU。 |
| `LATCH_ENTRY_BENCH=1` | `e2e/session-entry.e2e.ts` | 只测量、不断言：逐帧记录每次进入后正文块的位移、截屏帧的像素变化、布局偏移与快照和详情请求，另记不经按下的瞬时点击。`LATCH_ENTRY_DELAY=<毫秒>` 拖住每次详情读取，`LATCH_ENTRY_BUSY=1` 让另一个会话持续输出，`LATCH_ENTRY_CPU=<倍数>` 让页面主线程变慢（断言运行也可用）；`LATCH_E2E_UI_DIR` 指定构建，`LATCH_ENTRY_LABEL` 区分 `test-results/session-entry/` 下的读数。 |
| `LATCH_EVERYDAY_BENCH=1` | `e2e/everyday-performance.e2e.ts` | 在用过一阵的应用里（列出 100 个会话、两个 10 轮长会话、全部样式表已载入）逐个做日常动作：滚动列表与正文、悬停、切换会话、输入、开关与拖动侧栏、开关侧边面板与模型菜单、设置、起始页、看板；`LATCH_EVERYDAY_VIEWPORT=phone` 换成手机的一组。每步记录两帧间最长间隔、按下到画面答复的时间（Event Timing）、长任务、一次样式计算最多的元素数，以及样式与布局耗时。`LATCH_EVERYDAY_CPU`（默认降速 4 倍）、`LATCH_E2E_UI_DIR`（指定构建）、`LATCH_EVERYDAY_LABEL`（结果名）、`LATCH_EVERYDAY_TRACE=<步骤名>`（留下该步的 DevTools 跟踪）、`LATCH_EVERYDAY_ENFORCE_BUDGET=1`（跟手的动作两帧间不超过 50 ms，按下后 200 ms 内答复）。读数在 `test-results/everyday-performance/`。 |
| `LATCH_STREAM_BENCH=1` | `e2e/stream-performance.e2e.ts` | `LATCH_STREAM_LABEL`（结果名）、`LATCH_STREAM_TRANSPORT=full`（去掉增量协商作对照）、`LATCH_STREAM_PROFILE=1`、`LATCH_STREAM_QUIET=1`、`LATCH_STREAM_MOTION=1`、`LATCH_STREAM_ENFORCE_BUDGET=1`（每帧脚本不超过 8ms 且没有 50ms 长任务）、`LATCH_STREAM_VIEWPORT=desktop`（1440×900，侧栏、标题行与面板一起画；默认手机宽度）、`LATCH_STREAM_DRAWING=svg|xml|mermaid`（每节加一个图围栏；`xml` 内容同 `svg` 但不绘制，只比切分）、`LATCH_STREAM_TYPING=1`（流到 2000 字后在输入框打 40 个键，记按键到下一帧的耗时）、`LATCH_STREAM_RENDERS=1`（经 React DevTools 钩子记每秒提交数、每次提交渲染的组件数，以及按组件首个元素的首个类名记它每秒参与的提交；遍历提交树有开销，这一轮的脚本耗时不与其他轮比较）；`LATCH_E2E_UI_DIR` 可对照旧构建 |
| `LATCH_BACKDROP_BENCH=1` | `e2e/backdrop-performance.e2e.ts` | 起始页背景在 1440×900 与 2560×1440（2 倍像素）下的帧间隔、绘制节拍、每帧脚本、长任务、渲染与 GPU 主线程每秒耗时、每帧画布调用，以及打字时按键到下一帧；`LATCH_BACKDROP_LABEL`、`LATCH_BACKDROP_SECONDS`、`LATCH_BACKDROP_THROTTLE=4`（CPU 降速）、`LATCH_BACKDROP_ONLY`；`LATCH_E2E_UI_DIR` 可对照旧构建。`LATCH_BACKDROP_SHOTS=<仓库外目录>` 改为截两种样式在三宽、深浅下的起始页，桌面另截会话与外观设置 |
| `LATCH_NATIVE_CADENCE=1` | `apps/host/test/native-{swift,android}.test.ts -t "large-history publication cadence"` | 不含 UI 渲染，测长历史流式发布的节流比例与延迟 |
| `LATCH_IOS_SCREENS=1 LATCH_IOS_SCENES=stream-bench` | `e2e/ios-screens.e2e.ts` | SwiftUI 渲染：48 轮已结束的对话下，最后一轮以每秒 10 次增量流式回复（`native/ios/Screens/StreamBench.swift`），8 秒内逐视图计数 `body` 求值、记录 Markdown 解析的字节与耗时，再计数回复结束时的重绘；`-side` 开旁问，`-long` 从 1.5 KB 长回复开始。`reveal` 记录文字露出的均匀程度（每秒更新次数、每次字数的均值、标准差与最大值、更新间隔），`LATCH_IOS_REVEAL_OFF=1` 用同一构建关掉匀速露出作对照。读数写在截图旁的 `*-renders.json`。这些场景只在 `LATCH_IOS_SCENES` 点名时运行 |
| `LATCH_IOS_SCREENS=1 LATCH_IOS_SCENES=stream-bench-tools` | `e2e/ios-screens.e2e.ts` | 同一读数，最后一轮改为每秒运行一条命令、每秒 20 次增长输出并切换阶段；`publish.detail` 与 `publish.snapshot` 是整个模型发布正文与列表的次数，`stream-bench` 各场景都记录 |
| Android `--es latch_bench stream-bench` | `codes.latch.android.screens`（`ScreensEdition.kt`） | Jetpack Compose 渲染探针：48 轮已结算历史下流式追加第 49 轮（`-long` 从 1.5 KB 起），计数流式期间已结算轮次的重组次数（目标为 0）、Markdown 解析 p50/p95 耗时与 `PacedTextReveal` 帧间隔，结果写入应用缓存 `cache/render-<nonce>.json`，配合 `dumpsys gfxinfo` 与 `meminfo` 采样 |

流式性能报告在浏览器自然 GC 下采样堆内存。判断泄漏还需核对对象保留路径。

大文档预览的首屏预算在 `e2e/document-performance.e2e.ts`（先 `pnpm build`）：输入由 `performanceDocumentFixtures`（`packages/testkit/src/documents.ts`）在内存里生成，不提交第三方文档；预算固定，超出即失败，不按机器或当次结果放宽。没有所有者参照（`LATCH_DOCUMENT_REFERENCE_DIR`，原应用导出的逐页 PNG）时报告标为 `unverified-original-application-fidelity`：自己的截图不是保真验收。

#### Host 性能基线

`pnpm --silent perf:host` 测 Host 本身，不开浏览器、不需要构建：在临时目录里用 ACP 存储自己的写入代码生成约 200 个合成会话（最大一个约 50 MB），先后冷启动两个测试 Host（会话只有首次打开是冷的，第一个只用来打开会话），把一份 JSON 写到标准输出，进度与 Host 日志走标准错误，结束后删除全部临时文件。只在测量本身失败时以非零退出，不对速度下结论。`--quick` 用约 40 个会话、10 MB 的最大会话，供改动时反复运行；`--out <文件>` 写入文件，`--help` 列出各项大小。

`--shape` 选会话形状：默认 `plain` 行少而长；`dense` 按编码会话的样子存大量工具调用、改动、子 Agent 步骤与计划，最新一轮单独约 5 MB，会话共约 650 MB，`--density <倍数>` 让同样的字节装下更多行，行数与 JSON 节点数见 `meta.counts`。`--data-scope all` 用桌面端的数据范围读取（默认 `files`，同浏览器）；`--draft` 在启动前留一个没有发出的附件，Host 启动时会因此读一遍全部会话。

| 块 | 内容 |
| --- | --- |
| `opens` | 第一个 Host：依次冷打开最大的五个会话（末页，再带 `If-None-Match` 重复），按网页的请求逐个点开另外六个，读一页更早的历史并同时读快照；每次读取各有事件循环停顿 `loop` |
| `start` | 第二个 Host：从调用 `startServer` 到开始监听的时间（含读入并校验全部会话），以及启动前后与强制 GC 后的内存 |
| `reads` | 快照与小、大、最大会话末页的首次读取和带 `If-None-Match` 的重复读取，一页更早的历史，一次完整读取 |
| `stream` | 按网页的请求打开事件流，假 Agent 在最大会话上输出 500 段文字与 4 次工具调用：各类帧的数量与字节、最大帧、关闭原因 |
| `idle` | 同一事件流保持连接、没有任务时 30 秒内的帧与内存变化 |

各块的 `host` 是该时段 Host 进程内的事件循环延迟（含 10 ms 采样间隔）、CPU、GC 与内存，`loopSinceStart` 是 Host 自己从启动起的计数（含读入会话）。`opens.held` 与末尾的 `held` 是两个 Host 各自报告的[停顿归因](STREAMING.md#流量计数)：占用事件循环的标签、每次停顿、响应用时与最大的会话。客户端在另一个进程，它的解析不计入。

`host.profile` 是同一时段的 CPU profile 汇总：按自身时间（`topSelf`）、按本仓库函数及其调用的外部代码（`topOwn`）、按包含时间（`topTotal`），空闲与 GC 单列，`busyRuns` 是最长的连续忙碌段。行号已按源码映射换算。`--profile-dir <目录>` 另存 `.cpuprofile`；采样会抬高 `loopUtilization`，只比较 `meta.profiled` 相同的两次，或用 `--no-profile`。前后对比看 `meta.shape` 与 `meta.sizes` 相同、`meta.loadAverage` 相近的两次；macOS 会压缩闲置内存，`rss` 起伏很大，留存内存看 `memoryAfterGc.heapUsed`。

#### Harness 驱动性能基线

`pnpm --silent perf:harness` 在隔离临时目录里测量 `@latch-code/harness-acp` 的五条进程内热路径（零网络、不调真实 CLI），把一份 JSON 写到标准输出（`--quick` 用缩小数据供开发迭代，`--out <文件>` 写入文件）：

| 块 | 内容 |
| --- | --- |
| `eventStream` | `wires/event-stream.ts` 流式分帧吞吐（事件数/秒、MB/s） |
| `protocolTrace` | `wires/trace.ts` 协议轨迹位置脱敏与 HMAC 假名缓存吞吐（行/秒、p50/p95 微秒） |
| `toolAndSubagentMapping` | 1 MiB `rawInput` 工具流式更新（`mergeTool` + `toolMessage`）与 200 步子 Agent 快照更新（`upsertStep` / `findStep`） |
| `acpStore` | 2,000 行会话冷加载、全量写入，以及 `RowBytesBySession` 暖缓存下单行修改的 CPU 序列化（`sessionJson`）与落盘耗时 |
| `projectConfigFingerprint` | 8 层嵌套目录 × 8 个候选配置名的 `fingerprintProjectConfig` 向上指纹扫描耗时（avg/p50/p95 毫秒） |

#### 打开会话的画面

`pnpm --silent perf:open --frames <目录>` 量打开会话、切换页面与载入页面时屏幕上发生了什么：用 `--shape dense` 的合成会话启动同一个测试 Host，再由浏览器按人的操作逐步进行，先 `pnpm build`。每种宽度与深浅各用一个新 Host（会话只有首次读取是冷的）。同样只在测量失败时以非零退出，不对结果下结论。

| 情形 | 内容 |
| --- | --- |
| `first`、`cold` | 从起始页打开一个小会话；打开一个没读过的长会话 |
| `ahead` | 指针停在行上读完后再按下（手机没有） |
| `return`、`coldAgain`、`hugeAgain` | 回到本页打开过的会话 |
| `huge` | 最大的会话 |
| `load` | 停在最大的会话上重新载入页面 |
| `overview`、`changes`（`…Shut` 为收起） | 打开与收起右侧面板的概要与改动；手机上是推入的一页 |
| `agents`、`code` | 从 Code 到「我的 Agent」再回来，`…Again` 是第二次 |
| `settings`、`settingsShut` | 打开与关闭设置，`…Again` 是第二次 |
| `loadHome` | 没有打开会话时重新载入页面 |
| `running`、`runningLeft`、`runningAgain` | 假 Agent 正在回复时打开这个会话、离开、再回来；`runningPressed` 再回来一次，鼠标按住 80 ms 才松开（手机没有） |
| `runningLoad` | 停在正在回复的会话上重新载入页面 |

每项给出从点击算起的毫秒数：读取发出与收到（`request`）、第一帧正文及它是第几帧（`content`）、此前各帧画的是骨架、空白还是旧会话（`waiting`）、最后一次变化（`settledAt`），以及浏览器报告的布局偏移（`layoutShifts`）、逐帧比较得到的移动与增减（`moves`、`changes`）、长任务和没带 `history=tail` 的整份读取。元素被换成另一个时不算移动，要看画面：`--frames` 下每项一组有变化的帧，和标出变化区域的缩略图表 `<情形>.jpg`。手机上 `waiting.empty` 含会话页滑入之前的列表。`load` 类情形从导航开始记录全部画面，每帧的 `ground` 是它面积最大的颜色。正在回复的会话里，正文、光标与回复下方的「复制」一行（`turn-footer`）随文字增长也记成移动与偏移，只看其余的。

`--store <目录>` 留下合成会话供下次使用，`--ui-dir <目录>` 换一份构建好的网页作对照，`--viewports`、`--schemes`、`--cases`（`sessions`、`shell`、`running`）、`--repeat` 选择范围，`--hold-ms` 让会话读取晚到（看骨架），`--cpu` 降速，`--quick` 用小会话。

## 测试辅助

测试辅助在 `packages/testkit`（`@latch-code/testkit`，只供测试，见[构建产物检查](#构建产物检查)）。它不导入 Host：Host 夹具经参数拿到启动函数。夹具默认把 `examples/` 生成的官方仓库归档放进数据目录（`keepOfficialCatalog`），测试 Host 因此像读过一次官方仓库，市场与 `catalog/*` 不需要用例提供 GitHub；`officialCatalog: false` 得到从未读过目录的 Host。

`startTestHost` 的绑定 `host.ts` 有三份，除导入方式外相同，改一份时同步另两份：

| 文件 | 使用者 | 导入 `startServer` |
| --- | --- | --- |
| `apps/host/test/helpers/host.ts` | Host 自己的用例 | 相对路径 |
| `e2e/helpers/host.ts` | e2e | `@latch-code/host` |
| `apps/desktop/test/helpers/host.ts` | 桌面端壳的用例 | `@latch-code/host` |

浏览器 e2e 的辅助在 `e2e/helpers/`：`browser.ts`（登记与连接）、`layout.ts`（控件可达、弹层在窗口内、横向溢出、按 Host ID 打开会话）、`visual.ts`（截图与比较）、`security.ts`（注入样式后安全界面不变）。

testkit 另导出：`FAKE_ACP_AGENT`、`FAKE_CODEX_APP_SERVER`、`FAKE_PI_AGENT`、`FAKE_MCP_STDIO`（假进程的路径）、`startFakeModels`、`startFakeMcpHttp`、`startFakeOAuth`、`installFakeGh`（不连 GitHub）、`serveGitHttp`（用 `git http-backend` 把临时仓库作为只读 Git smart HTTP 回答注入的 fetch，不开端口）、`writeFakeHistory`、`documentFixtures`。

### `startTestHost()`

把 testkit 的 `startHostFixture(start, options)`（`packages/testkit/src/host.ts`）绑定到本 Host 的 `startServer`，在进程内启动一个 Host。

- 数据目录、工作区、运行目录的父目录与 TLS 材料都在一个新的临时目录中（前缀短，`host.sock` 路径不超过 macOS 的 104 字节上限）；`close()` 关闭 Host 并删除整个目录。
- 默认 `port: 0`、`demo: true`、`uiDir: dist/web`、`rateLimits: 'relaxed'` 与测试确认后端（`presenceMode: 'approve'`）；其他 `ServerOptions` 原样传给 `startServer`。
- 不传 `commandDirectories` 的测试 Host 按名字找不到任何命令；需要假 CLI 的用例用 `loginPrograms` 与 `commandDirectories` 只指向临时目录。
- `seed({ dataDir, workspaceRoot })` 在启动之前写入数据目录：只用手写的旧版本文件，例如 testkit 的 `legacyAgentsFile`、`writeLegacyAgents` 与 `seedLegacyAgents`（`src/legacy-agents.ts`）写出 v2/v3 的 `agents/custom.json`，用来测旧「通用」的升级（从不复制真实数据）。
- 不传 `cliStore` 的测试 Host 不读也不删任何 CLI 自己的存储（pi 的会话文件与项目信任）；`pi-store.test.ts` 与 `e2e/pi-history.e2e.ts` 只把它指向写了假会话文件的临时主目录。
- 三种入口：

  | 入口 | 地址 | 凭据 |
  | --- | --- | --- |
  | `'unix'` | `host.sock` | `Authorization: Latch-Device …` |
  | `'loopback-tcp'` | `h-<hostId>.localhost`（解析到 127.0.0.1） | Cookie `latch_<hostId8>` |
  | `'tls'`（需要 `tls` 选项） | `https://latch-test.localhost:<port>` | Cookie `__Host-latch_<hostId8>` |

- `enroll({ listener, name, scopes, invitation, offlineCode })` 走完整登记并返回 `TestDevice`。只有 `host.sock` 能不经邀请登记；其他入口没有给出邀请或离线码时，自动创建不带 `approve:elevated` 与 `secrets` 的邀请。
- `invite(scopes, listener)` 经 `host.sock` 创建邀请；`raw(listener, path, init)` 发送 `/link/` 下的原始请求，不跟随重定向。
- `TestDevice`：`request()`、`json()`（非 2xx 抛出）、`confirmed()`（收到 403 `stepup-required` 时经测试确认后端批准，再带 `x-latch-confirmation` 重发）、`renew()`、`addFolders()`（像桌面端主进程那样取 nonce 并签名请求体）。
- `tls: true` 用 `makeTestTls` 生成证书并允许本机对端；也可传入完整的 `TlsListenerOptions`。

### `createTestPresence()`

`packages/testkit/src/presence.ts`。测试确认后端，形状与 Host 的 `PresenceBackend` 相同。

- 模式 `approve`、`deny`、`unavailable`、`manual`（请求排队，由 `approveNext()`、`denyNext()`、`timeoutNext()` 依次结算），可在用例中途修改。
- `requests` 记录每次收到的预览与 previewHash；`waitForRequest(timeoutMs)` 按到达顺序返回下一条尚未取走的请求。
- 只能通过 `startServer({ presence })` 或 `new PresenceService({ backend })` 注入；生产代码选不到它。

### `makeTestTls()`

`packages/testkit/src/tls.ts`。用 `/usr/bin/openssl` 为 `latch-test.localhost` 生成自签名 P-256 证书（自身即 CA，私钥 0600）。Node 端用返回的 `ca` 信任它，浏览器上下文设 `ignoreHTTPSErrors: true`。Chrome 不接受显式写出 EC 参数的证书，自行生成时也要加 `-pkeyopt ec_param_enc:named_curve`。

### `enrollBrowser()`

`e2e/helpers/browser.ts`。`enrollBrowser(page, testHost, { name, scopes, url })` 经真实的连接页在回环地址上登记 `page` 所在的浏览器，并等待工作区连接（`connected(page)`）。

- 回环登记需要邀请，所以它先经 `host.sock` 创建回环邀请，再打开带 `#pair=` 的地址。
- 连接页请求邀请允许的权限，`scopes` 只决定邀请是否包含「管理此 Host」。
- `manual` 模式下由它批准本机确认。
- `browserLaunchOptions()` 返回无头启动参数，并遵守 `LATCH_BROWSER_PATH`。

### 共享向量

`packages/testkit/vectors/` 的向量由多个实现共同校验，改编码时同时改向量与每个实现：

| 文件 | 校验者 |
| --- | --- |
| `security-v1.json` | Host、浏览器、桌面端主进程与 macOS 确认组件的 `--self-test`（要求见根 `AGENTS.md`「共享安全编码」） |
| `link-v1.json` | `@latch-code/link-wire`、`@latch-code/link-client`、`@latch-code/relay` |
| `task-delta-v1.json`、`slash-match-v1.json` | TypeScript 与 Swift 核心（`native-swift.test.ts`） |
| `shell-unwrap-v1.json` | 命令外壳还原 |
| `board-v1.json` | 正在等你的判定：Host 的 `waitKindOf`（`board.test.ts`）、网页的 `waitsOnYou`（`wait-vectors.test.ts`）、桌面端的 `attentionOf`（`notifications.test.ts`）；网页的等你处理计数读 Host 的组，向量只核对其中的审批 |

### 文件内的约定

- 每个文件用 `cleanups` 数组配合 `afterEach` 逆序清理；临时目录用 `mkdtemp(join(tmpdir(), …))`；轮询用 `vi.waitFor` 或 `expect.poll`。
- Vitest 在每个用例开始前清空 mock 的调用记录，所以 `vi.fn` 与 `vi.spyOn` 在用例内创建。清空不会撤销替换：`vi.stubGlobal` 与 `vi.spyOn` 仍在 `afterEach` 或 `finally` 中恢复。
- `resolves`、`rejects` 与 `expect.poll` 断言必须在用例结束前 `await`；`expect.poll` 不 await 就不会执行。
- 模型服务用本地 HTTP 服务或脚本化的 `FetchLike` 模拟，除回环地址外不访问网络。
- 时间用注入的时钟（见下节与 `apps/host/test/helpers/manual-clock.ts`），不等真实的退避、时限或定时。

## 测试接缝

| 接缝 | 位置 | 用途 |
| --- | --- | --- |
| `now` | `ServerOptions`；`DeviceStore.open`、`EnrollmentService`、`PresenceService`、`AuditLog.open` 与桌面端的 `createShellProxy` 也各自接受 | 凭据、登记与确认的时钟：续期、过期、宽限期与确认超时 |
| `clock` | `ServerOptions`，传给运行时与 Harness | 消息与运行记录的时间，以及发给客户端的 `hostTime`；与 `now` 分开，凭据与确认不受影响 |
| `rateLimits` | `ServerOptions` | `'relaxed'` 把限流桶放大 100 倍，是 `startTestHost` 的默认值；限流用例显式传 `'default'`。生产从不设置 |
| `allowLocalPeers` | `TlsListenerOptions` | HTTPS 入口默认拒绝本机地址的连接；只有测试打开它 |
| `egressAllow`、`egressLookup` | `ServerOptions` | 进程级附加的出站白名单（不写入 `policy.json`，它的源也算已确认的模型服务地址）与 DNS 解析。要测试地址确认本身就不传 `egressAllow` |
| Provider 的 `fetch` | `providerPlugin(record, { fetch })`、`listProviderModels`、`checkProvider` | 确认内置协议只经注入的 fetch 出站、不跟随重定向 |
| `presence` | `ServerOptions` | 注入测试确认后端 |
| `runtimeParent`、`codeRoot` | `ServerOptions` | 运行目录的父目录与 Latch 程序目录 |
| `hostName` | `ServerOptions` | 固定截图里的电脑名称 |
| `fs` | `DeviceStore.open`、`AuditLog.open` | 注入写入失败与短写 |
| `classifyToolCall` | `createRuntime(options)` | 风险分级器；抛错或返回未知值按 R2。不传时按 `requiresApproval` 分 R1/R0，只出现在直接构造运行时的测试中 |
| ACP 选项 | `createAcpAgentPlugin(definition, options)` | 缩短取消、停止、重启与请求超时（`acp.test.ts` 的 `FAST`） |

### 假 ACP Agent

`packages/testkit/fixtures/` 下的假进程都是确定性的手写替身，按各程序的公开协议与源码写成，不是录制，也不调用模型：

| 文件（testkit 导出的路径） | 扮演 |
| --- | --- |
| `fake-acp-agent.mjs`（`FAKE_ACP_AGENT`） | ACP v1 Agent；以 `app-server` 启动时转为假 Codex |
| `fake-codex-app-server.mjs`（`FAKE_CODEX_APP_SERVER`） | Codex 的 app-server |
| `fake-pi-agent.mjs`（`FAKE_PI_AGENT`） | pi 的 RPC |
| `fake-mcp-stdio.mjs`（`FAKE_MCP_STDIO`） | stdio 的 MCP 服务器，见 [MCP.md](MCP.md#测试替身) |
| `fake-gh.mjs`（`installFakeGh`） | `gh`，含事件叫醒读的三个只读列表（`reviewRequested`、带标签的 `issues`、`headChecks`；`apiFails` 让它们失败）。它不运行 jq，直接给出 Host 的 `--jq` 模板应得的结构 |

`fake-acp-agent.mjs` 的规则：

- 写 `FAKE_ACP_STATE`（会话状态，多个进程共享、每次保存都合并磁盘内容）与 `FAKE_ACP_LOG`（逐行 JSON 日志）；此外只有 `shell-edit` 一轮在会话目录写两个文件、用例排进 `FAKE_ACP_EDIT_QUEUE` 的文件改动，扮演 Qwen Code 时夹具家目录里的设置，以及设了 `FAKE_ACP_DSH_LOG` 时那个家目录里 DeepSeek Harness 格式的会话日志。
- 唯一的网络访问是 `model` 一轮：访问客户端指给它的模型服务。
- 参数里有 `--dump-config` 时像 `dsh --profile acp --dump-config` 那样打印一份官方组合（`FAKE_DSH_DUMP` 替换它）后退出；`deleteSession`（Qwen Code）与 `_goose/unstable/session/extensions/remove`（goose）照它们的形状回答。goose 的 `sessions.db` 与 Qwen Code 的自更新文件由用例在临时目录里按真实形状写出（`apps/host/test/cli-stores.test.ts`）。
- 进程级行为由 `FAKE_ACP_*` 环境变量决定，每一轮通常按提示的第一个词分派，其他输入回显。发送多块正文时，最后一块开头的 `schedule` 命令仍会执行，前面的 Agent 摘要保留在会话记录中。变量与关键词在该文件中查找（`grep -o 'FAKE_[A-Z_]*'`）。
- `FAKE_SECRET` 出现在 stderr 与错误中，`FAKE_ACP_DUMP_ENV=1` 把完整环境写入日志：分别用来检查脱敏与环境白名单。日志里的 `latchEnv`（收到的 `LATCH_*` 变量名）应为空。
- `acp.test.ts` 的 `setup()` 把预览的 `launchHash` 作为 `expectedLaunchHash` 传入，代替 Host 的本机确认；`preset(presetId)` 套用预设的权限配置，不算已验证的预设。

`startFakeModels()`（`packages/testkit/src/fake-models.ts`）在 127.0.0.1 上按脚本回答 Chat Completions、Responses 与 Anthropic Messages，并记下每个请求：只有带来的密钥与头的名字，不含头的值。

### 回放与录制

`packages/testkit/fixtures/replay/<预设>/<场景>.ndjson` 是每个预设的 ACP 对话；同一 Agent 帧不同的另一个大版本放在 `<预设>/<大版本>.x/`。

- 第一行 `transcript_start` 写明预设、场景、`source`（`hand-written` 或 `recorded`）、所依据的 Agent 版本与源码位置（`basis`）和人要做的步骤（`steps`）。
- 之后每行一帧：`expect_outbound`（Latch 应发的帧）、`emit_inbound`（Agent 发来的帧）或 `runtime_exit`（进程在这里结束）。JSON-RPC 的 ID 由回放补上。
- `<any>` 匹配任何值或字符串中的任何一段，`<workspace>` 是会话目录；pi 的对话头部写 `protocol: "pi-rpc"`。
- 回放与录制遵循两层规则：
  1. **日常与 CI 测试（`pnpm test` / `replay.test.ts`）从不启动真实 CLI**，全部针对 `REPLAY_AGENT` 回放 `fixtures/replay/` 中的帧，不访问网络、钥匙串或用户登录目录。
  2. **录制（`pnpm harness:record`）只由这台电脑的所有者在 macOS `sandbox-exec` 中手动运行**：`handshake` 场景零网络（禁止全部外连与本机回环端口，只留本机 unix 套接字）、临时 `HOME`、不开会话不发提示词，可直接对本机已安装的 CLI 录制真实握手；带回合的场景仅允许连接本地假模型服务的唯一端口，并须由人逐份审阅脱敏后的 `.ndjson` 后再提交（`*.stderr.local-only.txt` 绝不提交）。
- 会话场景当前为 `hand-written`；已安装预设的 `handshake.ndjson` 为真实 CLI 的零网络沙箱录制（`source: "recorded"`）。

`fixtures/replay-agent.mjs`（`REPLAY_AGENT`）代替真实 Agent 逐帧比对，把进度与第一处不符写进 `REPLAY_STATUS`。`packages/harness-acp/test/replay.test.ts` 用真实的驱动按 `steps` 走每个文件；新增场景要在它的 `SCENARIOS` 里写明检查。按名字找命令只指向临时目录里的假程序。

`handshake` 文件不开会话：`steps` 只有 `probe`（测试启动），`replay.test.ts` 用真实的 `probeAgent` 对回放 Agent 走一遍，把录下的握手变成 Latch 解析这个 CLI 的回归测试。它检查：

- Latch 发出的帧与录到的一致，回放走完，预设的版本与登录命令一个都没运行。
- 协议版本被接受，结果是 `ready`。
- `src/protocol.ts` 的 `initializeResult` 没有丢掉答复里它认识的字段：形状不符的值会被 `.catch` 静默丢弃，这里按字段路径报出来；Latch 不读的字段不算。
- 能力、Agent 名字与版本、登录方式与答复本身一致（登录方式只留前 16 个）。

Latch 发出的 `initialize` 变了以后，这些文件在第一帧就不符：照新的请求改 `expect_outbound`，或重录。`handshake` 只收真实录到的文件（`source: recorded`），不手写。

`pnpm harness:record -- --harness <预设> --scenario <场景>` 录制已安装的真实 Agent，只由这台电脑的所有者手动运行，只支持 macOS：

- Agent 在 `sandbox-exec` 中启动：网络只放行到假模型服务的端口，挡住钥匙串文件与各 Agent 的登录目录（含 `.grok`）；当 Node 或 Agent 可执行文件本身安装在这类目录下的版本或程序子目录（如 `~/.local/share/.../versions/...`、`~/.grok/downloads/...`、`.app` 包）时，沙箱仅对该程序文件或版本目录恢复只读（`file-read*`）与祖先目录的元数据（`file-read-metadata`），保持同级配置与凭据不可读、全目录不可写；`HOME` 与 `XDG_*` 是新的临时目录，环境只留白名单与 `--env` 给的变量。
- 每次启动前先确认沙箱挡住了一次对外连接和一次到本机另一个端口的连接，否则不启动 Agent。
- Agent 经 `--env` 或 `--home-file` 配置成使用假模型服务（`{{MODEL_ORIGIN}}`）。
- 启动的是驱动经 ACP 对话的那个程序：有 ACP 适配器的预设（Codex、Claude Code、OpenCode）录适配器，其余录预设自己的命令；pi 只说自己的 RPC，不录。预设的版本与登录命令不运行，它们不在沙箱里。
- 结果规范化路径（工作区、家目录、临时目录）、UUID、时间与邮箱，带用户信息或查询串的地址写成 `<userinfo>@` 与 `?<query>`，换掉用户名与主机名（不分大小写，先换长的；不足 3 个字符的名字只在 `/Users/<名>`、`/home/<名>` 这样的整段路径里换），把名字指向账号的字段（`email`、`login`、`displayName`、`organization`、`team…`、`plan`、`label`、`account` 等）和登录状态里除 `kind` 外的文字写成 `<account>`，把名字指向凭据的字段（`token`、`apiKey` 等）下的全部文字（数组与嵌套对象里的也算）写成 `[redacted]`，Latch 自己的版本写成 `<any>`，再脱敏；仍含本机家目录、用户名或主机名（长短两种，不分大小写）时不写出。写到临时目录，由人读过后移入 fixtures。
- Agent 的标准错误按同样的规则改写后写到 `<预设>-<场景>.stderr.local-only.txt`（第一行说明用途）；改写后仍含本机名字时只留一行说明。它只供在这台电脑上阅读，不是 fixture，不提交。
- 尚未验证：拒绝钥匙串服务查找这一项没有对真实钥匙串验证过；各家 Agent 指向假模型服务的带回合录制尚未用真实 Agent 跑过（零网络的 `handshake` 场景已对本机安装的 9 个预设实跑并收入 `fixtures/replay/<预设>/handshake.ndjson`）。
- `record.test.ts` 只用假 ACP Agent 运行它；测试从不运行真实 Agent。没有 `sandbox-exec` 的系统上 `recordHarness` 拒绝运行；测试经 `testOnlySandbox` 给一个替身沙箱跑其余部分（录制器、日志、规范化、写出与回放），这个参数只在测试运行里生效，别处一律拒绝。

`handshake` 场景录的是「测试启动」：驱动的 `probeAgent` 经录制器启动 Agent，发 `initialize`，按预设再问一次登录状态（Antigravity 的 `session/list`、Grok 的 `_x.ai/billing`、Agent 声明了才问的 `auth/status`），等一下它自己推送的登录状态，然后结束进程。不开会话、不发提示词、不调用 `authenticate`，所以不需要模型、登录和网络，没有付费模型也能把「未验证」的预设变成「握手录自某个版本」：

- 不启动假模型服务，沙箱不放行任何网络地址（本机 unix 套接字照旧放行），不需要 `--env` 与 `--home-file`；启动前的两次连接检查不变。
- 写出的握手比其他场景更严：`initialize` 的答复只留 `initializeResult` 读取的字段；其中的文字写成同类占位符（`<name>`、`<description>`、`<text>`），只有 Agent 名字与版本（含 `_meta.agentVersion`）和登录方式的 `id`、`type` 原样保留；schema 不往里读的字段（如 `sessionCapabilities.resume`、`_meta.modelState`）只留空对象或空数组；形状不符的值保留其类型，回放仍会报出它被丢弃。Agent 在握手里发来的其余内容都按登录状态处理：除 `kind`、`state` 外的文字写成 `<account>`，错误只留代码。
- 一个预设：`pnpm harness:record -- --harness qwen --scenario handshake`，写到 `--out`（默认一个新的临时目录）里的 `qwen-handshake.ndjson`。
- 所有已安装的预设：`pnpm harness:record -- --all`（可加 `--out <目录>`）。逐个录制，没安装的跳过并说明，写到 `<目录>/<预设>/handshake.ndjson`，最后列出预设、命令、Agent 报告的版本与结果；有录制失败的以非零状态退出。
- 握手没有完成（没有回答、协议版本不符、版本不在预设支持的范围、在 `initialize` 就要求登录），或 Agent 没有回答登录状态的询问（那样的结尾每次回放的先后不一样）时不写文件，原因在输出里，Agent 的标准错误在 `<预设>-handshake.stderr.local-only.txt`。
- 提交前逐个读一遍：文件里是 Agent 对自己说的内容中 Latch 读取的那部分。看头部的 `agent`（它自己报的名字与版本）、`authMethods` 的 `id` 与 `type`、能力与 `_meta` 里的每个字符串，不应有账号、组织、设备名、路径或密钥。临时家目录里没有登录，答复里出现已登录的账号就不要提交。只移入 `<预设>/handshake.ndjson` 或它的 `<大版本>.x/`，不改 `source`，标准错误文件不提交。
- 读过后跑 `pnpm exec vitest run --config vitest.config.ts packages/harness-acp/test/replay.test.ts -t handshake`。

## 启动脚本的子进程用例

`security.test.ts`、`cli.test.ts`、`start-exit.test.ts` 与 `desktop-host.test.ts`（都在 `apps/host/test/`）会真实启动 `apps/host/scripts/` 下的 `start.ts`、`stop.ts` 或 `latch.ts`。规则：

- 每次都显式传临时 `--data-dir`，子进程的 `cwd` 也设为临时目录：省略时数据目录可能落到仓库的 `.runtime/` 或用户的默认数据目录。
- 子进程环境去掉开发者终端里的 `LATCH_*` 变量（`childEnv()`、`cleanEnvironment()`）。
- Host 用 `--port 0`；HTTPS 用临时选出的空闲端口，从不使用 4317。
- 预先写入把本机确认关掉的 `policy.json`（`presence.backend` 为 `none`，参照 `cli.test.ts` 的 `stoppedDataDir()`），这样 `start.ts` 不构建或调用真实确认组件，`presence test` 也不弹窗。
- 需要 Host 的进程号等于子进程号（锁记录、`pnpm stop` 的核对）时，用 `process.execPath --import <tsx 的加载器>` 启动，不经 `tsx` 包装进程。
- 只停止自己启动的进程：`stop.ts --data-dir <同一临时目录>`，或向自己 spawn 的子进程发 SIGTERM；用例结束时删除它的运行目录。
- 让启动停在中途时用 `--plugin` 加载临时模块（等待门文件的插件，或导出 `{}` 让启动以「插件模块无效」失败）。
- 用当前测试进程的 PID 冒充存活的锁持有者，用已退出子进程的 PID 表示已结束的持有者。
- `cli.test.ts` 的大多数用例在进程内调用 `runLatch(argv, io)`，由 `CliIO` 提供终端与输入。
- 平台相关：`--code-file` 的 ACL 用例只在 macOS 运行，目录属主用例以 root 运行时跳过。

## 浏览器 e2e

`sidebar.e2e.ts` 检查新会话不移动项目、拖动和取消、刷新后的项目顺序、键盘导航与平板触摸滚动。

`conversation-mentions.test.ts` 与 `slash-commands.test.ts` 验证候选分类、稳定选择与键盘处理。浏览器用例 `slash.e2e.ts`、`slash-skills.e2e.ts`、`attachments.e2e.ts` 和 `teams.e2e.ts` 核对分类、命令执行、文件翻页与成员选择。

`screenshot-group.e2e.ts` 用临时桌面提供方依次交回九张截图，检查首屏按需加载、原地翻图、关闭后焦点和阅读位置、折叠与单步记录。`attachment-tiles.e2e.ts`、`reply-media.e2e.ts`、`file-preview.e2e.ts`、`file-outputs.e2e.ts` 与 `generated-outputs.e2e.ts` 覆盖附件、回复及产物的原地预览、播放进度和文件窗格入口。

`desktop-attachments.e2e.ts` 在隔离的 Electron 窗口中分别播放本地草稿与已发送的音频，检查放大图片和主动打开文件。

`harness-quota.e2e.ts` 用假 Codex 检查额度倒计时与重置卡到期时间分开显示、只读权限、确认与取消焦点，以及重置后用量同为零但重置时间不同的窗口。

`my-agents.e2e.ts` 检查窄侧栏长名、状态与菜单对齐，切换聊天、代码会话和协作时「团队编制」可达、名单位置稳定、草稿保留，以及平板的英文入口。另分别检查鼠标选中和键盘聚焦的快捷入口。个人主页的「代码会话」用 `personal-agent-upgrade.e2e.ts` 覆盖工作树目标、派发草稿、交回证据、跨设备追问、原地审批与撤权。该用例也用多轮派发检查侧栏前几项、折叠、待处理提醒、搜索和回跳；`agent-session-list.test.ts` 覆盖分批渲染和会话再次被使用的情形，`agent-workbench.test.ts` 验证多位 Agent 复用快照索引、追问后归属与批量审批范围。`personal-agent-upgrade.e2e.ts` 用临时 Git 和假模型验证三种宽度的混合分工、勾选依赖、追加授权与结果定位。iOS 的 `agent-batch-review`、`agent-batch-active`、`agent-batch-result` 分别展示审阅、执行和交回。\n\n「协作」用 `helper-chat.e2e.ts` 核对人工与主动联系、保留草稿、原回复定位和返回焦点，用 `team-auto.e2e.ts` 核对成员等待前置任务、从原对话和总览进入审批、交回和焦点恢复。`batch-approval.test.ts` 检查审阅时新到、变更及提交中撤权的请求。派发归属与追问去重见 `handoffs.test.ts` 和 `agent-workbench.test.ts`，缓存 MCP 清单后的直接输入、排队及 Code 引用见 `agent-consultations.test.ts`。

- **先构建。** e2e 在同一个 Vitest 进程内用 `startTestHost` 启动 Host，页面来自 `dist/web`（或 `LATCH_E2E_UI_DIR`）；改客户端后先 `pnpm build`，否则测的是旧页面。
- `apps/web/test/bundle-loading.test.ts` 使用正式分包配置核对入口依赖。登记页不应预加载预览媒体缓存，首次引导与已登录工作区不应提前加载通用设置。变更分包后用实际构建验证登记、引导和已登录页面，单看依赖列表无法判断模块初始化顺序。
- `e2e/host-state.e2e.ts` 在临时目录替换两版页面，检查旧窗口的设置模块返回 404 后可手动载入新版，并恢复普通文字草稿。`e2e/settings-loading.e2e.ts` 验证同版网络恢复及组件渲染出错后的就地重试。
- `e2e/page-recovery.e2e.ts` 用生产构建复现入口资源丢失、React 根异常与 PDF 模块请求失败，检查手动重载、配对及草稿恢复，并验证 PDF 可在原预览内重试。
- **浏览器。** 默认用 `playwright install chromium` 装的 Chromium，设置 `LATCH_BROWSER_PATH` 时用该路径的 Chrome，都无头运行。WebKit 用例（`webkit.e2e.ts`、`preview-security-webkit.e2e.ts`，以及 `slash.e2e.ts` 等的 WebKit 分支）需要 `pnpm --filter @latch-code/e2e exec playwright install webkit`。
- **设备。** 每台设备是独立的 BrowserContext，用 `enrollBrowser` 经真实连接页登记。手机经 HTTPS 与邀请的登记只在 `enrollment.e2e.ts`。需要本机桌面端或另一台设备时，用 `testHost.enroll({ listener: 'unix' })` 等 API 设备直接驱动 Host。
- **走正常入口。** 用例经页面的真实控件到达状态：按 Host ID 打开会话用 `helpers/layout.ts` 的 `openSession`，不用 CSS 隐藏、直接调用内部函数或手填 DTO 代替。
- **输入框。** 消息输入框是 CodeMirror，`getByRole('textbox')` 是它的 `.cm-content`：`fill`、`press` 照用，但块显示名字，元素的文字不是草稿，`inputValue` 也不可用；草稿与光标只经 `e2e/helpers/prompt.ts` 的 `promptValue`、`promptSelection`、`setPromptSelection` 读写。
- **Harness 命令。** `slash.e2e.ts` 让假 ACP 在会话建立时上报，检查普通首轮后的菜单、补全与原文发送。`harness-command-cache.e2e.ts` 检查重启后新草稿读到同项目的命令，以及切换项目后撤下旧结果。
- **Harness 登录。** `harness-login.e2e.ts` 验证草稿、失败回合和设置都指向运行程序的电脑。`desktop-login-terminal.e2e.ts` 用两台临时 Host 和假 `agy` 验证远端登录检查、模型列表读取被拒与恢复，不调用真实 CLI。
- **故障注入。** 拦截与替换只放在 Host 已授权的响应之后；拆除拦截前先释放并等待处理结算。
- **剪贴板。** 复制用例只在所测顶层页面记录内存写入并阻断选区复制，不读写系统剪贴板；系统剪贴板的传输要实机验证。
- **宽度与主题。** UI 用例覆盖手机、平板与桌面宽度和浅深色，并断言没有横向溢出、控件可达（`helpers/layout.ts` 的 `reachable`、`layersInWindow`）。
- **安全界面。** 连接页、审批卡与安全横幅在注入的样式下不变（`helpers/security.ts`）。
- **截图。** 写入 `test-results/<用例名>/`，不能包含凭据；二维码与设备指纹在截图前换成固定图案或设为透明。
- **夹具的限度。** 浏览器的可见性、时钟与触控模拟不等于 OS 后台、真机软键盘或真机 Safari；WebKit 不支持的能力不能算作该平台通过。

## 视觉截图

`e2e/visual.e2e.ts` 是 `pnpm test:e2e` 的一部分：把真实产品驱动到浏览器能到达的每个状态，在手机 390×844、平板 768×1024（都模拟触控）与桌面 1440×900 下以 `deviceScaleFactor` 1 截浅色与深色，并截原语总览页（`ui-gallery-<分组>`）。截取哪些状态以该文件为准。

技能 `latch-ui-check` 使用 `pnpm ui:check` 依次运行 `check:quick`、Web 的 Node 单测、UI 的浏览器单测（含触屏）、构建，以及 `design.e2e.ts` 与 `visual.e2e.ts`。`--plan` 只列命令。与按改动生成的计划一起使用时，在同一份代码和配置上，每个项目和步骤验证一次。`--boards`、`--baseline`、`--strict` 对应下面三个变量。

**输出。** `test-results/visual/<状态>--<视口>--<主题>.png` 与 `index.json`（每张图的状态、视口、主题、说明、尺寸与参考图 `board`）。参考图由 `LATCH_VISUAL_BOARDS=<json 文件>` 给出，格式为 `{ "<状态>": { "<视口>": "<文件名，{theme} 换成主题>" } }`。

**英文截图。** 用 `LATCH_VISUAL_LOCALE=en` 运行同一套 `visual.e2e.ts`，产物写到 `test-results/visual-en/`。录制前触发页面的系统语言更新并复验布局，录制后恢复夹具驱动用的中文。五种验收宽度另由 `i18n.e2e.ts` 直接在英文页面驱动，检查切换、焦点和同一份草稿。

**每次运行结果相同。** 改截取的状态时保持这些措施：

- 页面时钟用 `clock.setFixedTime` 固定，Host 的 `now` 固定在同一时刻；消息与运行的时间用 Host 的 `clock`，由脚本推进。
- 会话内容、设备名、电脑名称（`hostName`）与项目路径固定。项目放在系统临时目录下固定的 `latch-visual/`，其中的 `.owner` 记录进程号：同一台机器上一次只能有一个视觉运行，跨 worktree 也要串行。
- 截图用 `data-capture="still"` 冻结动效（`e2e/helpers/visual.ts` 的 `stillMotion`，根元素一出现就打上，早于页面脚本），它独立于设置写的 `data-motion`；隐藏光标，先等字体、图片与两帧，鼠标停在左上角。
- 触控视口也用点击驱动：模拟的轻点会留下 Chrome 的点按高亮。
- 每个状态都从新开的标签页出发，不依赖上一个状态。
- 设备指纹与核对码来自每次新生成的密钥，截图时只把这些文字设为透明，布局不变。
- 悬停、按下与键盘焦点用 DevTools 协议的 `CSS.forcePseudoState` 保持。
- 总览页逐组把视口加高到该组的高度再截：截取超出视口的元素（`captureBeyondViewport`）会丢掉触屏模拟，整页还会超过 Chromium 的 16384px 纹理限制。
- 同一次运行中重新驱动几个状态再截图，与第一次比较，不允许任何计入的不同像素。

**浏览器到不了的状态不截。** 本机确认卡片、添加项目、手机配对的二维码与桌面端可以回应的「仅提示」询问只出现在桌面端，由 `desktop.e2e.ts` 截图；二维码截图前换成同样大小的固定图案。

**比较。**

```sh
pnpm build
pnpm exec vitest run --config e2e/vitest.config.ts e2e/visual.e2e.ts
cp -R test-results/visual <基线目录>                      # 保存一次运行作为基线
LATCH_VISUAL_BASELINE=<基线目录> pnpm exec vitest run --config e2e/vitest.config.ts e2e/visual.e2e.ts
LATCH_VISUAL_BASELINE=<基线目录> LATCH_VISUAL_STRICT=1 pnpm exec vitest run --config e2e/vitest.config.ts e2e/visual.e2e.ts
```

- 设置 `LATCH_VISUAL_BASELINE` 时，最后一个用例把每张截图与基线中同名的图比较，为改变的图写差异图，并写出 `test-results/visual-diff/report.json`（相同、改变、缺少基线、基线中有而本次没有）。没有设置时该用例跳过。
- 只有 `LATCH_VISUAL_STRICT=1` 时，不相同的结果才使用例失败。
- 每次运行先清空 `test-results/visual/` 与 `test-results/visual-diff/`，基线目录必须在它们之外，否则用例开始时报错。
- 按 YIQ 感知色差逐像素比较，阈值 0.1：忽略很淡的色差，仍能发现改变的颜色令牌与移动的文字。
- 亮度介于更暗与更亮的相邻像素之间、且其中一个相邻像素在两张图中都处于平坦区域的像素视为抗锯齿边缘，不计入。代价：夹在两种纯色之间的 1px 线改了颜色时可能漏报。
- 字体与渲染随系统不同，只比较同一台机器上的截图。

## Electron e2e

Mac 听写的常规用例通过真实 Electron 桥和夹具子进程验证交互。在带普通话离线识别资源和 Tingting 朗读语音的 macOS 26 及以上，额外设置 `LATCH_E2E_DICTATION_AUDIO=1` 可验证真实中文识别。运行 `LATCH_ELECTRON_E2E=1 LATCH_E2E_DICTATION_AUDIO=1 pnpm exec vitest run --config e2e/vitest.config.ts e2e/desktop-dictation.e2e.ts`。用例在临时目录合成固定短句，经生产转写代码写入草稿，期间无需实体麦克风。

```sh
pnpm build
LATCH_ELECTRON_E2E=1 pnpm exec vitest run --config e2e/vitest.config.ts e2e/desktop.e2e.ts
```

- 只在 macOS 上运行；没有 `LATCH_ELECTRON_E2E=1` 或在其他系统上时整组跳过。
- 同一开关还控制 `desktop-*.e2e.ts`、`multi-host.e2e.ts`、`app-build.e2e.ts`，以及 `release-check.e2e.ts`、`file-tree-actions.e2e.ts` 与 `html-preview.e2e.ts` 的 Electron 部分。`e2e-desktop` 工作流只运行 `desktop.e2e.ts`；`pnpm check -- --plan` 另列与改动的桌面端文件同名的 `desktop-*.e2e.ts`（带这个开关），其他区域按文件名另跑。
- `native-relay-edge.e2e.ts` 的 Electron 用例从设置导入文件，经 Host 的测试确认与本地 Linux/TLS 中继登记。丢失保存成功的回执后用同一请求重试，再核对手机配对读到的签名连接簿及 Host 的签发状态。截图不包含配对信息。另一用例让真实 Host 经本地 TLS 的 Workers 适配器导入 Workers 中继文件（两个地址），测试两次只留一条测试路由，签进手机连接簿，拒绝另一把中继密钥并移除。运营者的验收命令在 `apps/relay-edge/test/accept.test.ts` 对同一适配器运行。
- `work-delegation.e2e.ts` 用两个临时 Host 和配对的 HTTPS 连接，从真实 Electron 待办点选助手。目标接单后丢弃响应，刷新原待办须能找到同一回合，执行一次，原文与结果分属各自的电脑。覆盖三种宽度和浅深色。
- `remote-work-proposal.e2e.ts` 验证来源模型提议、人工接纳和已配对目标的回执。候选发现用测试插件；源模型不能直接投递。目标离线或接单后丢响应时，重试仍对应一次执行。Linux 首次 HTTPS 登记另由 `apps/host/test/auth.test.ts` 的正式 Linux 确认后端用例验证。
- Host 在测试进程内用 `startTestHost` 启动，测试用 `writeHostState` 写出记录测试进程 PID 的 `host.json`，再启动 `apps/desktop/src/main.cjs --latch-host-state=<host.json> --latch-user-data=<临时目录> --latch-onboarding=done --use-mock-keychain`。`--latch-onboarding=done` 让首次引导视为已看过，只有 `desktop-onboarding.e2e.ts` 不带它。
- 例外是 `desktop-rebuild.e2e.ts`：它用 `ensureDesktopHost` 从 `dist/start.js` 启动真实 Host（临时数据目录，`policy.json` 停用本机确认，离线连接码连接），在 Host 运行时执行 `pnpm build:web` 重写 `dist/web`，再检查启动器先重启它、窗口连上且没有「转发请求失败」。
- 临时的 `--latch-user-data` 让凭据文件不碰用户的桌面端数据，`--use-mock-keychain` 让 safeStorage 不使用登录钥匙串。Electron 的环境来自 `desktopShellEnvironment`，不带 Host 设置、模型密钥与调试开关。
- Electron 由 Playwright 的 `_electron.launch()` 启动；它从自己的安装位置解析 `electron` 包，只能找到根 `node_modules` 中的那一份，所以根 `package.json` 保留 `electron`（CI 的 `pnpm exec install-electron` 也用它）。
- 原生对话框、`shell.openExternal`、`shell.showItemInFolder`、通知与剪贴板在主进程中替换成记录调用的内存实现：不打开真实面板，不投递系统通知，不读写系统剪贴板。系统剪贴板、原生粘贴快捷键、通知授权与专注模式要实机验证。
- `desktop-recovery.e2e.ts` 终止隔离 Electron 的真实渲染进程，核对原窗口、原分区重新连上同一 Host，且读回已保存的草稿。主文档加载失败时检查原生重载，连续退出时检查「回到起始页」保留未确认的请求且没有重发。两台临时 Host 的用例覆盖主窗口内的远端视图、单独打开的远端窗口及恢复后的设备撤销。
- `desktop-startup.e2e.ts` 记录主进程注册的 IPC 通道，核对首个窗口创建时已全部注册、之后没有新的；登记与持有凭据（启动续期在窗口之后）两次启动都要连上，并读到这台 Mac 在线。另一用例让 `host.json` 指向不存在的 `host.sock`，在启动失败页上展开「详情」，再以鼠标点按三个操作（剪贴板、访达、`app.relaunch` 与 `app.exit` 换成记录），最后检查页面自己发起的同一导航什么都不做。
- `desktop-onboarding.e2e.ts` 走完首次引导的四步：Esc 不关闭、⌘↵ 前进、外观即时生效、测试通知与系统设置链接要一次真实点击、「继续」保存通知开关、末步写入记录后打开项目面板；已有会话的 Host 只写记录不显示。
- `linux-host.e2e.ts` 用临时目录和假 SSH 检查键盘连接、安装前取消、传输校验失败、原地重试及三宽浅深色。`multi-host-list.e2e.ts` 用两台临时 Host 和一个主窗口核对：点哪台的会话就在哪台继续、各自的阅读位置与草稿、设置停在舞台上的电脑、跨电脑搜索、在另一台电脑上新建会话与 Agent、数据范围收窄后私有内容立即撤下、离线时不回落到本机，并给三宽浅深色截图。`multi-host-return.e2e.ts` 核对离开再回来：画布、图与插件页接着运行且每一帧都在原位，应用页与其他电脑的待办页仍打开，丢了回执的消息只发到那台电脑一次。三者均需 `pnpm build` 及 `LATCH_ELECTRON_E2E=1`。
- `apps/host/test/linux-cli.test.ts` 验证独立 npm 包、两种架构的 TLS 组件和 Linux 临时目录启动。`apps/desktop/test/ssh-computers.test.ts` 区分主连接确认转发后正常退出和隧道断开。`apps/web/test/computer-switch.test.ts` 验证目录断线恢复不重复写入，权限收窄后收起的 SSH 终端不再恢复。`apps/desktop/test/{linux-host,computer-navigation,ssh-tools}.test.ts` 检查安装与原端口、导航权限、后台回收、终端和转发的撤销。发布前还需另验实际 Linux 登录环境、目标 CPU 架构及组织的多因素认证。
- `session-handoff.test.ts` 覆盖超时、无效回执和核对被拒时不重放写请求。`handoff-trail.test.ts` 覆盖交接去向文件的权限、容量、损坏与链接文件，只有目标确认开始才记录，不覆盖更新版本的文件，以及移除电脑时清掉指向它的记录。`phone-reach.test.ts` 覆盖发不出锁屏提醒时不算有提醒。`exchange-timeout.test.ts` 与 `computers.test.ts` 覆盖一次回答超时不判离线、回到前台与唤醒后的补查、凭据丢失的状态和工作电脑的各种拒绝；`ssh-computers.test.ts` 覆盖共用隧道启动时一个调用方取消不连累其他；`session-handoff.test.ts` 覆盖没有回答的交接在重启后仍有标记、放弃或成功后标记消失，以及按请求号向目标电脑核对的各种回答；`two-computers.test.ts` 覆盖没有回答的电脑的「重试」；`coalesce-changes.test.ts` 覆盖一轮多次变化只推送一次，`computers.test.ts` 覆盖没变化的回答不再重读，`computer-lists.test.ts` 覆盖页面沿用没变化的电脑对象；`computers.test.ts` 覆盖定时查看带 `etag`、304 时复用上次回答；`ssh-tools.test.ts` 覆盖终端与端口的上限；`computer-remove-warning.test.ts` 覆盖移除电脑前的提醒。`cloud-handoff-lid-check.test.ts` 覆盖合盖检查的结论与旧 Host 的「无法确认」、检查回答前不下结论、多仓库会话的合计、移除电脑后去向消失、带不走的改动提示、沿用上次目标、主进程先推送完成再返回时仍留下去向，和停止本机这一轮没等到回答时的写法。`computer-switch.test.ts` 覆盖窗口隐藏后重开、分支变更和同一标签页刷新恢复建群。`agent-rooms.test.ts` 检查迟到的接力正文、成员撤销及驱动不能恢复时的手动重试，并行成员互相读到对方先结算的回复，主动暂停在回合失败后保持并在房间里说明没唤起的交接，进工作树重启的会话读到长消息全文，满员房间拒绝发给第九位 Agent 的消息，以及只读设备打开房间后失败留下的交接暂停仍在、等对方结算的交接在暂停后写明没有投递。`hand-now.test.ts` 检查「现在交给 Agent」一按即发、结果未知时沿用请求号（换一行、离开页面再回来也一样）、同一个 Agent 的几行共用一次发送、没有可带结果的聊天时不发。`agent-room-composer.test.ts` 检查发送前的回应人提示（含暂停时的写法）、打断提示、补充在途时不重复发送，和聊天室草稿按电脑与设备的保留与清除。`linux-cli.test.ts` 检查设备间的请求隔离、旧索引恢复和日志中断。
- 在一次性 Linux 环境验收时，分别检查系统 Node、版本管理器和私有运行时。在另一账号或目录启动独立测试实例，确认更新时只重启已核对的服务，退出 SSH 和重启系统后核对原身份。端口、目录和登录凭据只在隔离环境中使用。
- 自动化用例经 SSH 添加电脑从不运行真实 ssh（含 `ssh -G`）或读本机 `~/.ssh`：`apps/desktop/test/ssh-computers.test.ts` 用临时 home 与假 ssh 脚本（`readSshHosts` 一律传 `sshPath`），并在 `/bin/sh` 下用假 `latch` 运行远端脚本；`multi-host.e2e.ts` 的引导经 `ssh-computers.cjs` 的 `settings` 换上假 ssh 与临时 home。
- `desktop-first-use.e2e.ts` 用临时的假 DeepSeek Harness 验证首次打开模型面板会添加已安装的预设，读到模型与思考档位，重开复用同一份结果。
- `desktop.e2e.ts` 用移动后的假 Harness 验证列表取消、详情等待（手机宽度下确认详情滚入视图）、拒绝与重试后读回新路径。`shell.e2e.ts` 用两份假 pi 验证升级命令适用官方安装方式、npm 领先时官方安装只按 pi.dev 提示，以及重新检测会读同一入口的新版；另用替身的桌面更新桥走一遍「检查更新」里的应用更新：下载、安装、等待与取消、失败重试、更新日志与会停用的插件，各步都不打开设置。
- 模型服务用例阻断外部 DNS，只用本地假服务；终端用例用假终端组件，登录用例运行夹具里的假 `codex login`，从不运行真实 CLI 的登录。
- 拒绝导航的检查放在用例最后：Playwright 把被拒绝的导航一直当作进行中，所以由主进程触发并监听 `will-frame-navigate`，之后只读取地址、不再驱动页面。
- 常规用例以开发模式运行（`devMode: true`）。正式打包模式拒绝调试参数与 mock keychain，不能为 Playwright 放宽这条规则。`desktop-cli.e2e.ts` 可通过 `LATCH_PACKAGE_APP` 指向本机应用包，使用复制出的主进程与 preload、临时用户目录和 mock keychain，验证命令行链接与布局；这不等于真实签名应用或钥匙串验收。

### 应用包定向验收

先 `pnpm build`，再运行 `pnpm package:desktop -- --out <新的绝对路径/Latch.app>`。`LATCH_PACKAGE_APP=<该路径> pnpm exec vitest run --config vitest.config.ts apps/host/test/distribution.test.ts` 将包内运行代码与 CLI 复制到临时目录，从不含源码的工作目录启动，使用停用本机确认的临时数据目录、演示模型、端口 0，并经 `latch status`、`device list`、`stop` 核对。它另在项目 PATH 放假 Node、设置假的加载器变量，验证没有执行项目里的程序或 Node 加载器，并核对启动器选中的是包内的 Node。没有 `LATCH_PACKAGE_APP` 时该部分明确跳过。

同一文件编译原生发布启动器，另外用 ad-hoc 夹具验证挂起子进程的动态检查和失败回收。错误身份会在子进程写出任何内容前被终止并回收，正确的夹具身份才恢复执行。`presence-identity.test.ts` 验证首次固定、显式迁移、审计失败、身份变化、两侧记录分别缺失、禁止降级，以及每次调用前重新检查。Developer ID 正向验证与 Touch ID 由所有者验收。

`desktop-cli.e2e.ts` 的三种链接状态、三种宽度与浅深色截图默认写 `test-results/desktop-cli`，可用 `LATCH_PACKAGE_SHOTS` 指定验收目录。复制用内存剪贴板，登录 shell 使用临时 profile 和同名命令，核对含空格与单引号的包内绝对路径仍执行正确的程序。链接只写测试自己的临时目录。`enrollment.e2e.ts` 在指定 `LATCH_PACKAGE_APP` 时也核对包内页面显示安装命令。

`desktop-push-key.e2e.ts` 在真实桌面端里用临时生成的 P-256 密钥走一遍「设置 › 通用 › 手机推送 › Apple 密钥」：拒绝不是 `.p8` 的文件，保存后这一行立即就绪、`identity/apns.json` 为 `0600`，再移除；截图默认写 `test-results/desktop-push-key`，可用 `LATCH_PUSH_KEY_SHOTS` 指定目录。

分发用例同时走包内 `relay add`、`list`、`test` 与 `remove`。临时策略只放行假中继刚申请的回环端口，断言测试确实拨到了该端口。`relay setup cloudflare` 应在产生输出文件前拒绝。

## 构建产物检查

测试代码是 `@latch-code/testkit`（`packages/testkit/`）、`tests/`、`e2e/` 与各项目 `test/` 中的文件，只有测试导入它们：

- `pnpm check:boundaries`：`@latch-code/testkit` 在 `PROJECTS` 中标为只供测试，任何项目只能把它写在 devDependencies。
- `pnpm lint`：测试目录以外导入 `@latch-code/testkit`，或经相对路径导入 `tests/`、`test/`、`e2e/` 中的文件即失败。这条规则不检查 `require()`，所以桌面端的 CommonJS 源码另用 `grep -rnE "testkit|tests?/|e2e/|createTestPresence" apps/desktop/src` 检查，必须没有输出。
- Host 构建：`apps/host/scripts/host-bundle.ts` 的 esbuild 插件在入口引到上述任何文件时让构建失败（按解析后的真实路径判断）。

`pnpm build` 之后运行：

```sh
grep -rnE 'createTestPresence|startHostFixture|latch-test\.localhost|(tests?|e2e)/(helpers|fixtures)|packages/testkit|@latch-code/testkit' dist/
```

必须没有输出（grep 以状态 1 结束）。页面产物经过压缩，名称可能被改写，所以也匹配测试证书的主机名这类会原样保留的字符串。

## 仓库检查

这些命令检查仓库自身的结构，不运行产品代码；文件按 git 的列表读取，被忽略的文件不在其中。

**错误文案。** `pnpm error-copy` 列出 Host、core 与 harness-acp 抛出的每个 `AppError` 错误码，按有文案、显示 Host 原因分开计数；安全类错误码缺文案，或有抛出处认不出错误码（不在 `PASSED_ON` 里）时失败。`-- --list` 输出明细。`tests/error-copy-coverage.test.ts` 在真实代码上运行同一检查。

**界面语言。** `pnpm i18n:coverage` 扫描 Web、UI 与桌面源码的待迁移文案。用 `pnpm i18n:coverage -- --report` 查看每个文件的数量。首次建立名单用 `pnpm i18n:coverage -- --init`。每当文案迁移减少时用 `pnpm i18n:coverage -- --write` 更新，单个文件的待迁移数量增长会失败。Vitest 验证扫描和增长判断的行为。

- **`pnpm check:quick` 与 `pnpm check`**（`scripts/check.ts`）：依次运行各项，一项失败也继续，最后逐项写出结果，有失败时以状态 1 结束。
- **`pnpm check -- --plan`**（`scripts/verify-plan.ts`）：见[按改动选择回归](#按改动选择回归)。技能 `latch-verify` 按它运行并汇报。
- **`pnpm check:agents`**（`scripts/check-agents.ts`，规则在 `scripts/agent-docs.ts` 与 `scripts/doc-hygiene.ts`）：
  - 预算按 UTF-8 字节：根 `AGENTS.md` 不超过 16 KiB，其余每个不超过 4 KiB，从仓库根到任一 `AGENTS.md` 的路径上合计不超过 24 KiB（Codex 把这条路径上的文件拼在一起，超过 32 KiB 的部分不读）。超限时把只对子目录有效的规则移到子目录，或把机制说明移进 `docs/` 并留链接。
  - 每个 `AGENTS.md` 旁有 `CLAUDE.md`：项目中的内容恰为 `@AGENTS.md`，根文件以它开头。
  - 每个 Markdown 文件中的相对链接指向存在的文件，`#锚点` 对应目标文件中的标题（GitHub 的规则）。
  - `AGENTS.md`、`CLAUDE.md` 与 `SKILL.md` 在行内代码与 shell 代码块中提到的路径存在；占位、通配、URL、包名开头的导入路径与 git 忽略的路径不检查。
  - 写成 `<文件>#<用例名>` 的用例引用：文件存在，名称按 ` > ` 分开的每一段都以字符串字面量出现在文件中。
  - 根 `AGENTS.md` 提到每个 workspace 项目的目录；每个技能的 `SKILL.md` 有与目录同名的 `name` 与 `description`，`.claude/skills` 中恰好有指向它们的链接。
  - 每个 `docs/*.md` 以 front matter 开头，含 `description` 与非空的 `sources`，`sources` 中的路径都存在。
  - `docs/` 的文件名都在 `scripts/doc-hygiene.ts` 的列表里；`docs/`、`AGENTS.md` 与根目录各语言的 `README` 不含词表中的词。词表只存哈希，防误写，不是保密手段。
- **`pnpm docs:affected`**（`scripts/docs-affected.ts`）：列出 `sources` 覆盖改动路径的 `docs/*.md` 与相关的 `AGENTS.md`；只是候选，从不失败。
- **`pnpm agents:sync`**（`scripts/agents-sync.ts`）：为每个技能建立相对链接 `.claude/skills/<名称>` → `../../.agents/skills/<名称>`，删除指向已不存在的技能的链接。检出不支持符号链接时 `check:agents` 失败；复制加校验的做法尚未实现。
- **`pnpm security:scan`**（`scripts/security-scan.ts`，规则在 `scripts/security-rules.ts`）：只看新增行，是安全审阅的机械部分；技能 `latch-security-review` 在它之后按不变量审阅。

## 供应链金丝雀

`pnpm check:supply` 依次检查三件事，任何一项失败都以状态 1 结束：

- **例外**：`pnpm-workspace.yaml` 的 `minimumReleaseAgeExclude` 与 `trustPolicyExclude` 只能写 `name@精确版本`（可用 `||` 列出几个精确版本）；每组以 `reason:`、`reviewer:`、`expires:` 注释开头。`expires` 是 UTC 日期，当天仍有效、次日起失败，最多写到 90 天后；条目必须仍在 `pnpm-lock.yaml` 中。
- **`packageManager`**：sha512 必须等于 `https://registry.npmjs.org` 为该 pnpm 版本公布的完整性值。pnpm 自己切换版本时不读这个哈希，只有经 Corepack 安装时才校验，所以由这里核对。需要网络，读不到时失败。
- **安装金丝雀**：在 127.0.0.1 上启动只含夹具包的 registry，每个金丝雀在自己的临时项目、store、cache 与 `HOME` 中，用仓库的 `pnpm-workspace.yaml` 运行一次 `pnpm install`，必须以对应的错误码失败（见下表）。另有一个满 7 天、无脚本的对照包必须能安装，否则失败说明不了策略。

| 金丝雀 | 错误码 |
| --- | --- |
| 带 postinstall 的包（且脚本没有运行） | `ERR_PNPM_IGNORED_BUILDS` |
| 发布 3 天的版本 | `ERR_PNPM_NO_MATURE_MATCHING_VERSION` |
| git 来源的传递依赖 | `ERR_PNPM_EXOTIC_SUBDEP` |
| 没有 `time` 的元数据 | `ERR_PNPM_MISSING_TIME` |
| 信任证据下降的版本 | `ERR_PNPM_TRUST_DOWNGRADE` |
| 锁文件中发布不足 7 天的版本的冻结安装 | `ERR_PNPM_MINIMUM_RELEASE_AGE_VIOLATION` |

金丝雀用运行脚本的 pnpm（`npm_execpath`），版本必须等于 `packageManager`，所以要经 pnpm 运行（`pnpm check:supply`、`pnpm test` 或 `pnpm exec vitest`）。

`supply-canaries.test.ts` 用同一套夹具再验证一遍，并把每个金丝雀守护的设置放宽，断言此时安装成功：每个金丝雀只因它对应的设置而失败。升级 pnpm 前先让这些用例在新版本上通过。

## 持续集成

GitHub Actions 的工作流在 `.github/workflows/`：

| 工作流 / 作业 | 触发 | 运行器 | 内容 |
| --- | --- | --- | --- |
| `ci` / `static` | PR、推送到 `main` | `ubuntu-24.04` | `pnpm check:supply`、`fmt:check`、`lint`、`typecheck`、`check:boundaries`、`check:agents`、`knip`、`check:workflows` |
| `ci` / `unit` | PR、推送到 `main` | `ubuntu-24.04` | `pnpm test`（浏览器用运行器自带的 Google Chrome） |
| `ci` / `build` | PR、推送到 `main` | `macos-26` | `pnpm build`；确认组件签名有效；`presence.test.ts`（含组件的 `--self-test`）；构建产物检查 |
| `e2e-web` | 每天 03:23（Asia/Shanghai）与手动 | `ubuntu-24.04` | `pnpm build` 后用运行器自带的 Google Chrome 运行 `pnpm test:e2e` |
| `e2e-desktop` | 改动该工作流 `paths` 所列文件的 PR；推送到 `main`、`v*` 标签与手动 | `macos-26` | `pnpm build`、`pnpm exec install-electron`，再以 `LATCH_ELECTRON_E2E=1` 运行 `desktop.e2e.ts` |
| `release` / `package` | `v<x.y.z>` 标签与手动 | `macos-26` | `pnpm release -- check`：根、`apps/desktop` 与 `apps/host` 的版本一致且为稳定的 `x.y.z`，标签须等于它；`pnpm build`、`pnpm package:desktop -- --artifacts`（ad-hoc 签名，不公证）、对该包运行 `distribution.test.ts`（GitHub 的 macOS 机器关闭了系统完整性保护，dyld 不过滤注入的库，「注入库无效」一条在那里跳过；`pnpm release -- build`、`verify` 与 `draft` 在构建发布的 Mac 上对归档里的签名应用检查它），把这些只供检查的文件留作工作流产物。不发布任何文件：签名公证的安装包由所有者在自己的 Mac 上生成并附到 Release |
| `release-check` / `feed` | 每天 03:17（UTC）与手动 | `ubuntu-24.04` | 还没有 Release 时跳过。之后用应用自己的更新器读线上的 `latch-update.json`（`published-release.test.ts`，`LATCH_RELEASE_LIVE=1`）：可达、签名与字段被接受，离到期多于 21 天 |
| `release-check` / `files` | Release 发布时 | `macos-26` | 不带令牌从公开地址下载四个文件，以 `LATCH_RELEASE_ARTIFACTS` 运行同一个文件：更新源、归档的大小与 SHA-512、`SHA256SUMS`、归档内应用的版本与更新源配置、应用的麦克风权限与 Info.plist 里只剩 Latch 用到的三项权限说明、应用与磁盘映像的 Team ID、公证与票据，以及线上更新源已指向这个版本。不持有任何密钥 |

- `e2e-desktop` 的 `paths` 是桌面端壳、桌面启动脚本、Host 发现与凭据、页面 CSP、依赖版本、该用例与它的辅助；`scripts/verify-plan.ts` 按同一组路径列出 Electron 用例，改一处时同步另一处。
- 每个作业先经 `.github/actions/setup/` 安装 `.node-version` 的 Node.js 与 `.go-version` 的 Go；Corepack 安装 `packageManager` 指定的 pnpm，sha512 不符时拒绝；`pnpm install --frozen-lockfile` 对锁文件中的每个版本重新执行隔离期与信任检查。
- e2e 失败时上传 `test-results/`（保留 7 天）。
- Android 代码审阅期间，`unit` 暂时排除 `@latch-code/host-android` 及其 Gradle 构建，`e2e-web` 暂时排除 `android-app.e2e.ts` 和 `native-android-throughput.e2e.ts`。本地测试命令不变。
- `unit` 在 Linux 上运行，macOS 专用的用例在那里跳过，由本机的 `pnpm test`（pre-push 钩子）覆盖。

工作流的规则，`pnpm check:workflows` 检查其中大部分：

- 每个 `uses:` 固定到完整的提交 SHA，行尾注释写版本；仓库内的 action 用 `uses: $/<路径>` 引用，GitHub 从正在运行的提交读取它，而不是读工作区中可能被前面步骤改过的文件。
- 工作流级 `permissions: {}`，作业只列出需要的权限；`actions/checkout` 设 `persist-credentials: false`；不用 `pull_request_target` 与 `workflow_run`，不使用密钥。
- 工作流级 `cache-mode: none`，`setup-node` 设 `package-manager-cache: false`，Go 也关闭缓存：一次运行（包括外部 PR 的运行）留不下被后续运行读取的文件。zizmor 的任何发现都使检查失败，`cache-poisoning` 规则在 `.github/zizmor.yml` 中升为最高级别。
- actionlint 1.7.12 不认识 `cache-mode` 与 `$/`，`.github/actionlint.yaml` 只忽略这两条报错；固定的 actionlint 支持后删除对应条目。
- 更新 action：用 `gh api repos/<owner>/<repo>/git/ref/tags/<tag>` 取提交（附注标签再取 `git/tags/<sha>` 的 `object.sha`），只选发布满 7 天的版本，更新每处引用的 SHA 与版本注释后运行 `pnpm check:workflows`。
- 更新 actionlint 或 zizmor：在 `scripts/workflow-tools.ts` 中修改版本与四个平台归档的 SHA-256；每个归档先用 `gh attestation verify <文件> --repo <项目>` 核对来源。`pnpm check:workflows` 下载后先核对 SHA-256，不符时不解压。

## Git 钩子

每个克隆手动设置一次：

- `pnpm exec lefthook install` 安装 `lefthook.yml` 的钩子：pre-commit 检查暂存文件的格式与 lint 错误，pre-push 运行 `pnpm typecheck` 与 `pnpm test`。`pnpm install` 不会安装钩子（`allowBuilds` 禁止 lefthook 的安装脚本）。
- `git config blame.ignoreRevsFile .git-blame-ignore-revs` 让 `git blame` 跳过只改格式的提交。

Git 已设置 `core.hooksPath` 时 lefthook 拒绝安装：不要加 `--force`（会写入那个目录）或 `--reset-hooks-path`（会删除该设置），改为提交前运行 `pnpm exec lefthook run pre-commit`、推送前运行 `pnpm exec lefthook run pre-push`。

只定义 pre-commit 与 pre-push：钩子执行检出内容里的 `lefthook.yml`，检出或合并类钩子会在切换分支的瞬间运行那个分支的命令。

## 人工检查本机确认（Touch ID）

自动化测试从不显示真实的系统确认表单。唯一运行真实组件的用例是 `presence.test.ts` 的自检：`latch-presence --self-test packages/testkit/vectors/security-v1.json` 只计算并比对向量，不调用 LocalAuthentication；它只在 macOS 上、且 `dist/native/latch-presence` 已构建时运行。

系统表单、Touch ID 与登录密码只由本人检查，Agent 不运行这条命令：

```sh
pnpm build:presence
pnpm latch presence test --data-dir <临时目录>
```

- 它先打印系统提示应显示的理由，再弹出 macOS 的标准 Touch ID 表单。核对表单里的理由与打印的一致，表单显示的应用名应为 Latch；Latch 自己不画任何窗口。
- 依次检查：Touch ID（这台 Mac 不支持时改用登录密码）、「取消」，以及放置不动直到超时（组件 115 秒后自己关闭表单，结果为 `timeout`）。
- 对没有运行 Host 的临时数据目录，命令持有数据目录锁，并在第一次使用时登记组件签名。重新构建组件会改变签名，之后换一个新的临时目录，或运行 `pnpm latch presence repin --data-dir <同一目录>`。示例只覆盖设备登记。复用正式组件需要由本人在使用发布身份的测试目录另验插件应用及扩权。不要对日常目录做回退实验。

## 不在自动化范围内

- iOS/iPadOS 真机：软键盘、输入法、后台挂起、读屏、Secure Enclave、Face ID、钥匙串、App Attest、Bonjour 重连与跨网络；真机经 Tailscale 证书的 HTTPS 访问；公网代理与中继的公网部署。
- 模拟器里的 App：SDK 编译与固定样本截图不代替安装后的布局、主线程与流量验收；Swift 互操作用例（`native-swift.test.ts`）只测核心与协议，不启动 App。
- 真实模型服务的完整兼容矩阵、真实 BYOK 与未覆盖的真实 CLI 场景。单回合验收须经所有者授权并显式开启。在不发送提示时也可以检查握手（`initialize`、`session/new`）。
- macOS 的系统确认表单（见上一节）、原生文件夹面板、Quick Look、系统通知与系统剪贴板。
- Linux 与 Windows 上的本机确认尚未实现（没有对应的确认组件），相关用例只覆盖「不可用」路径与桌面端的离线连接码。
- 正式签名、公证后的 Electron 应用：`desktop-release.test.ts` 只测参数、缺身份时的拒绝、Info.plist 与签名顺序，`release-plan.test.ts` 只测版本、标签与草稿命令；签名公证的产物由 `published-release.test.ts` 在所有者构建后与 Release 发布后校验，平时跳过。从一个签名版本更新到下一个尚未实测；签名版里听写的系统授权弹窗只能由人在真机上点，菜单栏图标在 Electron 用例里不创建，只在 `desktop-notifications.e2e.ts` 里用系统接口生成并核对图形。另有本地网络授权弹窗与它在更新后是否保留、真实系统 Node 安装路径的跨机器矩阵与发布身份的正向验证。
- 真机 Safari：Playwright WebKit 与 Chromium 的手机尺寸、触控模拟都不代表它。

## 已执行与未执行

汇报时逐条写出实际运行的命令及结果（通过、失败、跳过的数量）；没有运行的检查写明「未运行」与原因。以下情况即使命令整体通过，也算未执行：

- Vitest 报告为跳过的用例：没有对应开关的 Electron、真实 CLI、iOS 与性能用例；不在 macOS 上或 `dist/native/latch-presence` 未构建时的组件自检；非 macOS 上的路径别名、`--code-file` ACL 与目录枚举用例；以 root 运行时的目录属主用例。
- 改了客户端却没有重新 `pnpm build` 就运行的 e2e：它测的是旧的 `dist/web`。改了 `native/macos/LatchPresence.swift` 却没有重新构建组件时的自检同理。
- 没有对当前构建运行的「构建产物检查」。
- 没有人实际操作过的人工检查（Touch ID 窗口、真机、真实 Agent）。

浏览器 e2e 通过不代表桌面端已验收；测试夹具、测试确认后端与演示模型不代表真实模型、Touch ID 或真机。
