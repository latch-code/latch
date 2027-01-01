---
description: 浏览器 e2e 规范、Vitest 浏览器模式组件测试、确定性视觉截图与基线对比、Electron 与应用包验收、插件市场验收及测试日志保留。
sources:
  - e2e/vitest.config.ts
  - e2e/agent-rooms.e2e.ts
  - e2e/agent-collaboration.e2e.ts
  - e2e/helpers/browser.ts
  - e2e/helpers/host.ts
  - e2e/helpers/layout.ts
  - e2e/helpers/motion.ts
  - e2e/helpers/security.ts
  - e2e/helpers/visual.ts
  - packages/ui/test/gallery
  - scripts/ui-check.ts
  - vitest.config.ts
---
# e2e 与视觉验收

总览、测试命令、夹具接缝与构建产物检查见 [TESTING.md](../TESTING.md)，按改动路径的定向回归矩阵见 [regression-and-native.md](regression-and-native.md)。

## 浏览器 e2e

e2e 在同一 Vitest 进程内通过 `startTestHost` 启动临时 Host 并加载真实前端产物，遵守以下执行准则：

- **先构建页面**：页面默认取自 `dist/web`（或 `LATCH_E2E_UI_DIR`），修改客户端后必须先运行 `pnpm build`，否则实际测的是旧页面。`apps/web/test/bundle-loading.test.ts` 使用正式分包配置核对入口依赖（登记、工作区与常用设置可直接打开，团队流程图和重型渲染引擎按需加载）；变更分包后还须运行 `e2e/{host-state,settings-loading,page-recovery}.e2e.ts`，验证旧窗口 404 手动重载、组件渲染异常就地重试、入口资源或 PDF 模块缺失恢复以及普通文字草稿保留。
- **浏览器引擎**：默认无头运行 Playwright 安装的 Chromium，或 `LATCH_BROWSER_PATH` 指定的本机 Chrome；WebKit 用例（`webkit.e2e.ts`、`preview-security-webkit.e2e.ts` 及 `slash.e2e.ts` 等的 WebKit 分支）需先安装 `pnpm --filter @latch-code/e2e exec playwright install webkit`，且不冒充真机 Safari 验收。
- **Linux 上的范围**：Linux Host 没有文件树、Agent 文件夹与「运行新建的文件」，依赖它们的用例用 `helpers/host.ts` 的 `MAC_HOST` 跳过；按 Mac 字体量出的对齐与换行、依赖 Safari 同款 WebKit 焦点与滚动的用例用 `helpers/browser.ts` 的 `MAC_BROWSER` 跳过；`asMacBrowser` 让页面按 Mac 浏览器措辞（「这台 Mac」、⌘）。原生编辑键写 `ControlOrMeta`。`expect.poll` 在本套件默认等 5 秒。
- **出帧慢的机器**：托管机器出帧慢，脚本与按键照常执行，新布局要等下一帧。改窗口尺寸用 `helpers/layout.ts` 的 `resize`；侧栏或面板过渡后先 `settleShell`，再读位置或点击其中的控件；按回车发送前先等发送按钮可点；滚动对话先等它停在末尾，再用滚轮，跟随末尾时脚本的滚动会被收回。断言次数、顺序与最终状态，不断言毫秒。
- **设备与正常入口**：每台浏览器设备使用独立 `BrowserContext` 并经 `enrollBrowser` 走真实连接页登记（手机经 HTTPS 与邀请的登记集中在 `enrollment.e2e.ts`；需要模拟本机桌面端或辅助设备时用 `testHost.enroll({ listener: 'unix' })` 等 API 设备直接驱动 Host）。打开会话等交互一律经真实控件或 `e2e/helpers/layout.ts` 的 `openSession` 驱动，禁止用 CSS 隐藏、直接调用内部函数或手填 DTO 绕过界面。
- **CodeMirror 输入框**：消息输入框为 `.cm-content`（`getByRole('textbox')`），`fill` 与 `press` 可正常使用，但包含语义块时 DOM 元素文本不等于草稿且 `inputValue` 不可用；读写草稿与选区必须使用 `e2e/helpers/prompt.ts` 的 `promptValue`、`promptSelection`、`setPromptSelection`。
- **假 Harness 命令与登录**：`slash.e2e.ts` 让假 ACP 在建连时上报命令，核对首轮后的菜单、补全与原文发送。`slash-skills.e2e.ts` 验证原生技能的补全与发送。`harness-command-cache.e2e.ts` 核对重启后同项目缓存命中及切换项目后撤下旧结果；`harness-goal.e2e.ts` 用假 Codex 核对命令被拒的原因可见、草稿保留，以及目标条的暂停、继续与清除。`harness-login.e2e.ts` 与 `desktop-login-terminal.e2e.ts` 用两台临时 Host 与假 `agy` 验证远端登录引导、模型读取被拒与恢复，不调用真实 CLI。
- **故障注入与剪贴板隔离**：拦截与替换只放在 Host 已授权响应之后，拆除拦截前先放行并等待处理结算；复制用例只在被测顶层页面记录内存写入并阻断选区复制，绝不读写系统剪贴板（系统剪贴板传输由真机另验）。
- **三宽、主题、安全样式与脱敏截图**：UI 用例覆盖手机、平板、桌面三宽与浅深色，用 `e2e/helpers/layout.ts` 的 `reachable`、`layersInWindow` 断言无横向溢出且弹层在视口内；连接页、审批卡与安全横幅在 `e2e/helpers/security.ts` 注入自定义样式后必须保持不变。截图写入 `test-results/<用例名>/`，二维码与设备指纹在截图前替换为固定图案或设为透明，不得包含任何凭据。浏览器的可见性、时钟与触控模拟不替代 OS 后台、真机软键盘或真机 Safari。

核心交互回归分布：

- **侧栏、命令与媒体产物预览**：`sidebar.e2e.ts` 核对新会话不移动项目顺序、拖拽取消、刷新保持及键盘/触屏滚动；`screenshot-group.e2e.ts` 用临时桌面提供方连续交回 9 张截图，核对首屏按需加载、原地翻图、关闭后焦点与阅读位置恢复；`attachment-tiles.e2e.ts`、`reply-media.e2e.ts`、`file-preview.e2e.ts`、`file-outputs.e2e.ts` 与 `generated-outputs.e2e.ts` 覆盖附件、回复媒体与生成产物的原地预览、播放进度和文件窗格入口。
- **额度与重置卡**：`harness-quota.e2e.ts` 用假 Codex 核对额度倒计时与重置卡到期时间独立展示、只读权限、确认与取消焦点归还，以及重置后用量为零但重置时刻不同的窗口显示。
- **我的 Agent 工作台、代码会话与团队协作**：`my-agents.e2e.ts` 核对窄侧栏长名、状态与菜单对齐、切换视图时「团队编制」可达、名单位置稳定、草稿保留与平板英文入口。触屏检查平板的命中区域与起草后焦点。切换到 Code 再返回时，核对展开状态、滚动位置和草稿。`shell-drafts.test.ts` 检查本机切换的渲染次数，`host-registry.test.ts` 核对远端位置更新与清除。鼠标和键盘检查首聊建议重复填入、展开位置、总览操作菜单与焦点归还、分收件人续写、聊天草稿与总览草稿独立、快捷键保留选区、手机返回后续写、六位 Agent 的名单收起与展开、查找和输入法选词，以及从委派审批返回总览的滚动与焦点。`personal-agent-upgrade.e2e.ts` 用临时 Git 仓库与假模型在三宽浅深色下验证四条审批的汇总、键盘定位与原请求回跳、工作树目标、混合分工、前置依赖勾选、本轮追加授权、跨设备追问、配置过期与提交结果未知时的原请求重试（配合 `agent-session-list.test.ts` 与 `agent-workbench.test.ts`）；`helper-chat.e2e.ts` 与 `team-auto.e2e.ts`（配合 `batch-approval.test.ts`、`handoffs.test.ts`、`agent-consultations.test.ts`）验证主动/人工联系、前置等待、跨入口审批与焦点恢复。

- **日常回访与定时。** `my-agents.e2e.ts` 检查职责复用不继承权限、手机模板预览返回与替换确认、待办隐藏和撤销后的焦点、点击只打开原待办。八位 Agent 的关闭菜单不挂载选项，键盘和右键可打开，收起后恢复焦点。只读设备打开菜单后没有删除操作。定时建议覆盖 320、390、768、1440 像素的浅深色、窄屏中英文切换和重复周期控件命中。丢弃首次成功的保存响应，确认取回同一请求的回执后编辑器关闭且没有第二条定时。`agent-schedules.e2e.ts` 核对修改后的输入按提交内容保存、回车不误启用、原会话内容不变。连续丢弃两次保存响应后，关闭并重开资料面板再重试，三次请求须同号且只产生一个定时任务。窄屏可展开请求编号，重试成功后焦点回到该任务。`agent-activity.e2e.ts` 在滚动前检查中断卡首屏可见，延迟并中断一次读取，确认重读不会重跑任务。核对打开记录和再次执行的按钮尺寸及顺序，取消后没有新运行。故意丢弃一次手动运行的成功响应，重载后重试同一请求不重复启动。另一设备改派负责人后，原聊天的运行确认关闭，旧记录仍可查看。`agent-helper.e2e.ts` 断言没有待展示结果时不发起详情读取。

- **主对话的排队与直接发送。** `helper-chat.e2e.ts` 先等到可以直接发送，再检查查找历史与定位原文。另用尚未结束的回复，在 320、390、768、1440 宽度和浅深色下核对排队提示及快捷键。检查排队消息与其前后两次直接发送的工具范围。与 `agent-chat-history.test.ts` 一起覆盖队列通过事件流送达后的自动执行。

### 个人 Agent 的学习与反馈

`e2e/agent-memory.e2e.ts` 在 Chromium 和临时 Host 上用假 ACP 验证直接记忆、推断、暂停与编辑撤销。「已记住」可定位条目，Escape 归还焦点。外部建议收在资料内，主页和对话不索取决定。在 320、390、768、1440 像素宽度检查浅深色下的记忆和建议。验证 7 个筛选按钮在窄屏换行、触屏命中、键盘 End 选择「经验」，长列表中「已记住」能定位早期条目，筛选仍覆盖远处的记忆。同时有建议和技能提议时，只计算后者，刷新失败不能显示「现在没有需要你的事」。Standard 的本地假模型检查普通反馈进入下一轮、暂停后停止带入。丢弃切换自动记忆和「保存为资料」的成功回复，重试仍使用原请求。确认开关后刷新失败应保留已确认状态。并发编辑保留草稿并拒绝覆盖。只读设备能查看、不能更改。

技能用例另验证从返工到恢复的过程。根据本轮系统指令检查同一份合成发布报告，最后一轮验证复核提示与历史反馈的传递。界面验证选中原记录、短步骤高亮、查看提议来源、取消评价后焦点归还与恢复后的版本区分。测试预期如下。

1. V1 仅报告支付用例失败。在原答复下选择「返工后通过」，补充核对耗时的原因。页面的 `localStorage` 不得含原因原文。
2. 点击「起草改进请求」后由人发送。夹具须从 `history` 读到返工评价和原因才提议改进。浏览器核对新旧步骤和突出显示的变化，确认更新后再问。V2 须同时报告失败和耗时增加 50%。
3. 主对话只请求当前会话的采用记录，点开 V2 才读取完整记录。核对本次采用、原消息、纠正原因和「上版末次 · 返工后通过 → 新版首次 · 一次通过」。恢复 V1 生成 V3，旧评价仍归原版。回跳原消息并重测，V3 应只报告失败。
4. 对 V3 的两次采用分别标为「返工后通过」，留下第三次待评价。筛选「多次返工」应只列出 V3 的两条记录。再加一次采用，标记为「不参与对比」后，焦点应移到剩余一条待评价。补评最后一条后焦点回到「全部」，V3 的返工次数与可比评价次数分别为 2 和 3。
5. 总览显示 V3 的 4 次采用、一次通过 1 / 3、返工后通过 2 次，悬停提示给出 3 次可比评价和 2 条纠正。核对提示与按钮的无障碍关联。跨断点只读一次摘要，点开才读取历史。资料页起草改进请求不得发送、覆盖已有文字或复制纠正原文。
6. 补充两条一次通过，使 V3 为 3/5。手动更新后 V4 未采用，界面不沿用上版结果。故意遗漏失败检查后模拟两次返工、一次未通过，核对 0/3、下降 60 个百分点的提示、核对原任务与总览回跳。
7. 输入不带改进要求的新任务。夹具收到 `apply` 返回的退化提示和 `feedbackAvailable` 后才显式调用 `history`，根据当前聊天、当前版本的纠正提示补查失败用例。`apply` 和改进草稿不含纠正原文。验证只增加一次采用、版本不变、没有自动评分。人为评为一次通过后，总览更新为 1/4，较 V3 下降 35 个百分点。再完成一次并确认一次通过，核对 2/5。就地展开与收起两项还未采用的初始技能，焦点留在触发按钮，不增加请求。切到 Code 时更新记录或收紧设备权限，隐藏中的总览不拉取摘要，不留过期行。

英文 320 像素窄屏另验改进请求按钮可完整点击。「技能记录」在 1440、768、390 像素宽度分别检查横向溢出并保存浅深色截图至 `test-results/agent-memory/`。这组用例验证指令传递和人工反馈路径。50% 是夹具报告中的耗时变化，无法衡量 Latch 的运行性能。V1、V2 各有一次可比评价，不能比较通过率。V3 和 V4 的比较验证了退化提示逻辑，无法估计真实模型的改进幅度。

- Host 的 `memory-proposal-routes.test.ts` 验证回合未结束时拒绝评价、设备权限、主对话范围、返回字段、幂等回执和审计脱敏，另用假 ACP 检查重启前后的技能同步与采用去重。`custom-agents.test.ts` 验证纠正原因按人工修改顺序取最新、隔离聊天和版本、清除、重启、冲突及历史上限。
- Web 的 `agent-persona-memory.test.ts` 验证原消息与轮次精确匹配、样本不足、排除评价和通过率升降。`learning-writes.test.ts` 验证结果未知时重试、原页面丢失纠正原文后阻止重发、撤权与跨设备隔离。
- 交回结果用 `returned-result.test.ts` 核对验收原文、证据来源、仅摘要、证据缺失与权限不足。`e2e/handoffs.e2e.ts` 验证从原聊天打开交回的文件和消息，以及数据范围收窄后的展示。

### 聊天室并发输入

运行 `LATCH_ROOM_BENCH=1 LATCH_SPACE_LABEL=local pnpm exec vitest run --config e2e/vitest.config.ts e2e/space-performance.e2e.ts`。两个代码会话与一个聊天室使用本地夹具同时输出。2560 × 1440、设备像素比 2 的浏览器交替启用和关闭「减少透明度」，每轮检查 24 个按键及聊天室正文确实更新。按键到下一帧后的延时、帧间隔与长任务保存在 `test-results/space-performance/local-room.json`。可用 `LATCH_ROOM_CPU=4` 模拟较慢的 CPU。此测试不覆盖真实显示器、桌面合成和功耗。

## 组件测试（浏览器模式）

`@latch-code/ui` 在 Vitest 浏览器模式中调用无头 Chromium/Chrome（`LATCH_BROWSER_PATH` 优先），随 `pnpm test` 与 `pre-push` 一起执行。模拟触屏的文件（`vitest.config.ts` 的 `TOUCH_FILES`）隔离在独立实例 `@latch-code/ui-touch` 中运行（非该实例调用 `onTouchScreen` 直接报错）：在没有物理指点设备的 Linux CI 无头浏览器中，关闭触屏模拟后页面不再匹配 `(hover: hover)`，若共用同一浏览器实例会导致后续悬停用例全部失败。两者合并运行使用 `--project '@latch-code/ui*'`。

- 组件用 `vitest-browser-react` 的 `render` 渲染，交互用 `vitest/browser` 的 `userEvent`，断言用自动等待的 `expect.element(定位器)`；Playwright 默认不点击 `aria-disabled` 控件，验证拦截行为时用 `packages/ui/test/helpers.ts` 的 `press`。
- `packages/ui/test/setup.ts` 按真实页面顺序注入 `tokens.css` 与 `ui.css` 并开启 React `StrictMode`（挂载副作用运行两遍）。
- 触屏用 `onTouchScreen`，深色与减少动效统一用 `emulateMedia`（切勿直接调用每次替换全量媒体特性的 `Emulation.setEmulatedMedia`，`emulateMedia` 负责写全并在结束时恢复）；改过视口的用例结束前恢复 `1280×800`。
- `packages/ui/test/gallery/` 为仅供测试构建的原语总览页，不进入 `dist/web`，同时供视觉截图采集。

## 视觉截图

`e2e/project-workbench.e2e.ts` 与 `e2e/agent-collaboration.e2e.ts` 另外在 `test-results/project-workbench/` 与 `test-results/agent-collaboration/` 生成项目、角色、会话依据、跟进、多人提问与任务验收的业务截图。前者覆盖有无统筹、跨项目草稿恢复、任务状态、分工筛选、交接预览和项目文件。后者用 320 像素触屏核对点名与语言切换，另用方向键选择回填会话、切换中英文、用键盘确认后核对原草稿和实际写入次数。用手机、平板、桌面宽度检查浅深色、会话选择、多条验收、回执丢失和刷新后恢复。对选择回应人、接力排序、暂存、回填草稿和逐项核对等关键控件，检查窄屏下的尺寸和实际命中位置。它们不替代通用视觉索引。

聊天室派发与答复用临时 Host 和本地假 ACP 逐步放行，按实际先后顺序核对结果。

- `e2e/agent-rooms.e2e.ts` 点名两人并要求稍后汇总。让第一人保持运行，等第二人完成后再放行第一人，检查「1 进行中 · 1 已完成」。三种宽度和浅深色的回应人预告、运行中截图在 `test-results/agent-rooms/room-mentions*.png`。
- `e2e/agent-collaboration.e2e.ts` 覆盖从「需要你」回到输入框、引用回复追问、引用答复交给非默认的提问者、显式点名替换提问者。核对答复下的接力状态、刷新后定位、另存项目决定不重发，以及 Host 已写入但响应丢失时按原请求核对。检查 `test-results/agent-collaboration/` 下手机、平板和桌面浅深色的 `*-answer-input.png`、`*-answer-progress.png`，并查看接力、项目记录与未知结果的截图。

`e2e/visual.e2e.ts` 属于 `pnpm test:e2e`，驱动真实产品遍历浏览器可达的每个状态及原语总览页（`ui-gallery-<分组>`），在手机 `390×844`（模拟触控）、平板 `768×1024`（模拟触控）与桌面 `1440×900` 下以 `deviceScaleFactor: 1` 截取浅色与深色画面。技能 `latch-ui-check` 通过 `pnpm ui:check` 依次执行 `check:quick`、Web Node 单测、UI 浏览器单测（含触屏）、`pnpm build`、`design.e2e.ts` 与 `visual.e2e.ts`（`--plan` 仅列命令；`--boards`、`--baseline`、`--strict` 对应下方环境变量）。

- **输出结构与多语言**：输出为 `test-results/visual/<状态>--<视口>--<主题>.png` 与 `index.json`（记录状态、视口、主题、说明、尺寸及可选参考图 `board`）。`LATCH_VISUAL_BOARDS=<json 文件>` 按 `{ "<状态>": { "<视口>": "<文件名，{theme} 换成主题>" } }` 映射设计参考图。设 `LATCH_VISUAL_LOCALE=en` 时切换英文界面复验布局并写入 `test-results/visual-en/`，结束后恢复中文（五种验收宽度的英文交互另由 `i18n.e2e.ts` 直接驱动）。
- **桌面专属画面分离**：本机确认卡片、添加项目、手机配对二维码与桌面可回应的「仅提示」询问无法在纯浏览器到达，统一由 `desktop.e2e.ts` 将二维码替换为等尺寸固定图案后截取。
- **每次运行像素一致的稳定措施（修改截取状态时必须维持）**：
  1. 页面时钟经 `clock.setFixedTime` 与 Host `now` 锁定同一时刻；消息与运行时间使用由脚本推进的 Host `clock`。侧栏并列的两条外部审批会话与后续代码流式会话的启动时间依次错开 1 毫秒，避免同一时刻按随机会话 ID 排序。桌面端从模型服务详情返回后，等列表标题出现并将滚动位置恢复到顶部，再打开新增面板。
  2. 会话内容、设备名、电脑名（`hostName`）与项目路径固定；项目位于系统临时目录固定的 `latch-visual/`，`.owner` 记录当前 PID，同一台机器（含跨 worktree）一次只能串行运行一个视觉任务。
  3. 根元素出现瞬间由 `stillMotion`（`e2e/helpers/visual.ts`）早于页面脚本打上 `data-capture="still"` 冻结动效（独立于设置写入的 `data-motion`）；隐藏光标、鼠标停在左上角，并先等待字体、图片与连续两帧绘制完成。
  4. 触控视口同样用 `click` 驱动（模拟轻点会留下 Chrome 点按高亮）；每个状态从新标签页出发；每次新密钥派生的设备指纹与核对码仅设为透明以保持排版不变；悬停、按下与键盘焦点通过 DevTools `CSS.forcePseudoState` 保持。
  5. 总览页按组将视口临时拉高到该组高度再截（`captureBeyondViewport` 会丢失触屏模拟，整页截取还会超出 Chromium `16384px` 纹理上限）；同次运行内抽样重新驱动几个状态二次截图自检，不允许出现任何计入差异的像素。
- **基线逐像素对比**：

```sh
pnpm build
pnpm exec vitest run --config e2e/vitest.config.ts e2e/visual.e2e.ts
cp -R test-results/visual <基线目录>                      # 保存基线（必须位于 test-results/visual* 之外）
LATCH_VISUAL_BASELINE=<基线目录> pnpm exec vitest run --config e2e/vitest.config.ts e2e/visual.e2e.ts
LATCH_VISUAL_BASELINE=<基线目录> LATCH_VISUAL_STRICT=1 pnpm exec vitest run --config e2e/vitest.config.ts e2e/visual.e2e.ts
```

每次运行前自动清空 `test-results/visual/` 与 `test-results/visual-diff/`（基线若在其中立即报错）。设置 `LATCH_VISUAL_BASELINE` 后，末尾用例按 YIQ 感知色差（阈值 `0.1`）逐像素比较，将亮度介于更暗与更亮相邻像素之间、且至少一侧相邻像素在两图中均处平坦区的像素视为抗锯齿边缘跳过（代价：夹在两种纯色间的 `1px` 细线改色可能漏报），写出差异图与 `test-results/visual-diff/report.json`（分列相同、改变、缺少基线、基线多余四类）；仅在 `LATCH_VISUAL_STRICT=1` 时令差异导致用例失败。字体渲染因系统而异，只比较同一台机器的截图。

## Electron e2e

桌面端 e2e 仅在 macOS 且显式设置 `LATCH_ELECTRON_E2E=1` 时运行（否则整组跳过）：

```sh
pnpm build
LATCH_ELECTRON_E2E=1 pnpm exec vitest run --config e2e/vitest.config.ts e2e/desktop.e2e.ts
```

- **覆盖套件与附加开关**：同一开关控制 `desktop.e2e.ts`、`desktop-*.e2e.ts`、`multi-host*.e2e.ts`、`linux-host.e2e.ts`、`work-delegation.e2e.ts`、`remote-work-proposal.e2e.ts`、`native-relay-edge.e2e.ts`、`app-build.e2e.ts` 及 `release-check.e2e.ts`、`file-tree-actions.e2e.ts`、`html-preview.e2e.ts` 的桌面分支。在装有普通话离线识别资源与 Tingting 语音的 macOS 26+ 上加 `LATCH_E2E_DICTATION_AUDIO=1` 可运行 `desktop-dictation.e2e.ts` 的合成短句真实中文转写（无需实体麦克风）。`desktop-device.e2e.ts` 的真实模拟器用例需显式传入本次新建的唯一 `latch-` 设备（关机命令测 `LATCH_E2E_SIMULATOR`，实时画面与横竖屏外壳点按测 `LATCH_E2E_LIVE_DEVICE` + `LATCH_E2E_LIVE_UDID`，使用 `402×874` 点 iPhone 或 iPad A16，截图写 `test-results/desktop-device/`，结束后由创建者清理）。
- **进程、钥匙串与系统边界隔离**：
  1. 常规用例在进程内用 `startTestHost` 启动服务、`writeHostState` 写出记录测试进程 PID 的 `host.json`，再经 Playwright `_electron.launch()`（从根 `node_modules` 解析 `electron`）以开发模式（`devMode: true`）启动 `apps/desktop/src/main.cjs --latch-host-state=<host.json> --latch-user-data=<临时目录> --latch-onboarding=done --use-mock-keychain`。仅 `desktop-onboarding.e2e.ts` 省略 `--latch-onboarding=done`；仅 `desktop-rebuild.e2e.ts` 用 `ensureDesktopHost` 从 `dist/start.js` 启动真实子进程（`policy.json` 停用确认，离线码连接）并在运行中执行 `pnpm build:web` 验证平滑重启。正式打包模式拒绝调试参数与 mock keychain，绝不为测试放宽该限制。
  2. 临时 `--latch-user-data` 与 `--use-mock-keychain` 隔离桌面凭据与系统登录钥匙串；`desktopShellEnvironment` 剥离宿主 `LATCH_*`、模型密钥与调试开关。
  3. 原生对话框、`shell.openExternal`、`shell.showItemInFolder`、系统通知与剪贴板均在主进程替换为内存记录实现；`desktop-attachments.e2e.ts` 在隔离窗口内验证本地草稿与已发音频播放及大图打开；模型请求阻断外部 DNS；终端与登录使用假终端组件与假 `codex login` / 假 `agy`；SSH 用例（`linux-host.e2e.ts`、`multi-host.e2e.ts`、`apps/desktop/test/ssh-computers.test.ts`）一律传入临时 `HOME` 与假 `ssh` 脚本（`sshPath`），绝不运行真实 `ssh`（含 `ssh -G`）或读取 `~/.ssh`。
  4. 被主进程 `will-frame-navigate` 拦截的拒绝导航在 Playwright 中会一直视作进行中，必须放在用例末尾，触发后只读取地址、不再驱动页面。
- **核心桌面与多电脑回归覆盖**：
  - **启动、引导、恢复与更新**：`desktop-startup.e2e.ts` 核对首窗创建时 IPC 通道一次性注册完毕、无后续新增、页面进程带着瓦片显存上限启动，及 `host.sock` 失效时的失败页诊断操作；`desktop-onboarding.e2e.ts` 核对首次引导的五步（`Esc` 不关、`⌘↵` 前进、外观即时生效、通知需真实点击、最后一步点模板只打开新建页）；`desktop-recovery.e2e.ts` 强杀真实渲染进程核对原分区重连与草稿保留、主文档加载失败原生重载及双 Host 远端窗口撤销；`desktop-first-use.e2e.ts`、`desktop.e2e.ts` 与 `shell.e2e.ts` 核对预设自动发现、路径迁移重试、官方 pi 升级提示与应用内更新状态机。
  - **多电脑、SSH 隧道、跨电脑交接与中继导入**：`linux-host.e2e.ts`、`multi-host-list.e2e.ts` 与 `multi-host-return.e2e.ts` 验证假 SSH 安装重试、双 Host 同窗切换/跨机搜索/权限收窄即时撤下/离线不回落本机、以及切回后画布与插件页原帧保活和丢回执单次发送；`multi-host-frame.e2e.ts` 逐帧核对切换电脑时外框、导轨、列表各行、标题行起首、「项目总览」与铃铛不移动（窗口与全屏、侧栏开合、经典布局与平板），以及 SSH 工具停靠在外框之内；`work-delegation.e2e.ts` 与 `remote-work-proposal.e2e.ts` 验证跨 Host 待办委托与提议采纳的幂等重试；`native-relay-edge.e2e.ts` 验证桌面导入 Linux 及双地址 Workers 中继文件、丢回执重试与手机连接簿签发（配合 `apps/relay-edge/test/accept.test.ts`）。
  - **配套桌面与 Web 多机单测**：`apps/host/test/linux-cli.test.ts`（双架构独立包、请求隔离与日志中断）；`apps/desktop/test/` 的 `ssh-computers.test.ts`（共用隧道取消隔离与正常退出区分）、`ssh-tools.test.ts`（终端与转发上限及撤销）、`session-handoff.test.ts` 与 `handoff-trail.test.ts`（交接超时不重放、去向记录权限/容量/移除清理）、`computers.test.ts` 与 `exchange-timeout.test.ts`（单次超时不判离线、前台唤醒补查、ETag 304 复用）、`coalesce-changes.test.ts`、`phone-reach.test.ts`；`apps/web/test/` 的 `cloud-handoff-lid-check.test.ts`（合盖四项检查、多仓合计与未提交提醒）、`computer-switch.test.ts`、`computer-lists.test.ts`、`computer-remove-warning.test.ts`、`hand-now.test.ts`（立即交回幂等复用请求号）及 `agent-room-composer.test.ts`。在一次性真实 Linux 环境人工验收时，另行覆盖系统 Node / 版本管理器 / 私有运行时、独立账号更新重启、退出 SSH 与系统重启后的身份保持及组织 MFA。

### 应用包定向验收

先运行 `pnpm build` 与 `pnpm package:desktop -- --out <新绝对路径/Latch.app>`，再传入 `LATCH_PACKAGE_APP=<该路径>` 执行（未设置时相关用例明确跳过）：

- **`apps/host/test/distribution.test.ts`**：将包内运行代码与 CLI 复制到不含源码的临时目录，在 PATH 注入假 Node 与假加载器变量的条件下以停用确认的临时数据目录、演示模型和端口 `0` 启动，核对启动器实际选用包内自带 Node，并走通 `latch status`、`device list`、`relay add/list/test/remove`（断言只拨临时策略放行的本地假中继端口，且 `relay setup cloudflare` 在写出文件前拒绝）与 `stop`；同时编译原生发布启动器，配合 `presence-identity.test.ts` 验证身份不符的挂起子进程在写出任何内容前即被终止回收。
- **包内桌面界面用例**：`desktop-cli.e2e.ts`（默认写 `test-results/desktop-cli`，可用 `LATCH_PACKAGE_SHOTS` 指定目录）用复制的主进程与 preload、临时登录 shell profile、内存剪贴板及含空格与单引号的包内路径核对三种命令行链接状态与三宽浅深色布局；`enrollment.e2e.ts` 核对包内页面安装命令展示；`desktop-push-key.e2e.ts`（`LATCH_PUSH_KEY_SHOTS`）用临时 P-256 密钥核对「设置 › 通用 › 手机推送 › Apple 密钥」拒绝非 `.p8` 文件、保存后 `identity/apns.json` 为 `0600` 并即时就绪及移除。以上不替代真实 Developer ID 签名、Touch ID 与系统钥匙串验收。

## 插件创作与市场的验收

插件创作、官方目录与第三方来源安装通过 Host 单测、Web 单测与浏览器/隔离 Electron e2e 分层验收，全程不登录或发布到外部仓库：

- **Host、Web 与官网单测**：`apps/host/test/plugin-authoring.test.ts` 与 `app-build.test.ts` 核对创作引导、专用目录与草稿信任；`plugin-npm.test.ts` 用注入的 npm 元数据与 USTAR 压缩包覆盖出站限制、修订校验与改动冲突；`plugin-assets.test.ts` 验证未知结果下载只凭原设备与原请求结算；`plugin-package-api.test.ts` 与 `plugin-external-api.test.ts` 覆盖官方包 SemVer 升级、本机改稿保护、只读设备读目录、重启归档恢复及外部来源仅限本机 `admin` 与预览至暂存间的内容复查；`apps/web/test/plugin-market-dialog.test.ts` 确保 Host 审阅返回前不发应用请求且只读设备无安装按钮；`apps/site/test/` 从真实 Astro 构建产物校验市场文件版本与 SHA-256。
- **浏览器与隔离桌面端动线**（`e2e/{app-build,desktop-plugins,desktop-plugin-registry,release-check}.e2e.ts`）：
  1. 只读电脑与 Android 浏览器可筛选工作区市场、查看详情并保留未发草稿；iPhone 与桌面模式 iPad 浏览器在导航、输入框、设置与深链接中均隐藏市场入口且可正常接续会话。
  2. 桌面端经 `ServerOptions.pluginRegistryFetch` 注入带路径的 HTTPS npm 源、公开 Git 分支/固定提交归档（模拟 GitHub 首次限流后手动检查更新，断言仅请求这两个公开来源且不带凭据）及临时本地 Git smart HTTP 仓库：核对「设置 › 插件」对多能力插件只列一次、卡片启停开关与 Host 状态同步、纯草稿不混入已安装列表、确认前零请求、默认收起源码与展开着色、以及键盘展开技能更新时的增删行 diff（三宽截图存 `test-results/plugin-registry/{settings-cards,plugin-update-diff}-*.png`）。
  3. 模拟保存更新草稿后丢失回执、重载页面原样重试，验证沿用原 `requestId`、收到回执前旧版持续运行，以及本地草稿有修改时的导出入口与替换确认；同时安装并应用官方目录中的「上下文」插件，用假 ACP 单轮窗口报告校验已用比例、剩余容量、工具调用占比、回合跳转及三宽深浅色截图（`context-window-installed-*.png`）。模型理解需求与生成插件的实用性另需人工任务评测。

## 保留测试输出

默认直接在前台运行测试，工具回执即可显示 Vitest 报错。需要保存完整日志排查长输出时，先确认命令输出已脱敏（含凭据的调试打印须在来源处关闭），再使用以下隔离脚本（将中间命令换成本次测试命令）：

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

失败回执保留合并输出的最后 60 行（上限 8 KiB）并返回原退出码；首条错误离结尾更远时，继续从本次私有 `$log_dir/check.log` 定位失败用例，核对完毕后清理该临时目录。
