---
description: 界面设计总览与系统基石：品牌与原则、语义色彩、界面语言与错误文案、设计令牌与对比度、层叠层与重算性能、安全界面锁定、动效与背景层、组件落地食谱及各专题索引。
sources:
  - packages/ui/src/tokens.css
  - packages/ui/src/base.css
  - packages/ui/src/moves.ts
  - packages/ui/src/stream.ts
  - packages/ui/src/backdrop.tsx
  - apps/web/src/styles/index.css
  - apps/web/src/styles/app-layers.css
  - apps/web/src/core/securityCopy.ts
  - build/icon.png
  - native/ios/App/Assets.xcassets
  - native/ios/Shared/LatchMark.png
---
# Latch 界面设计

Latch 是跨电脑、浏览器与手机的 AI Agent 工作台：任务在 Host 上执行，人从任意已授权设备查看、审批、取消并接续同一段工作。界面同时呈现会话内容、执行状态、设备连接与权限边界，**只展示真实存在的能力**。

本文定义设计系统的全局不变量与新增组件的落地食谱；具体取值以 [tokens.css](../packages/ui/src/tokens.css) 与各层样式表为准，界面文案以源码为准。流式同步与阅读位置机制见 [STREAMING.md](./STREAMING.md)，外观自定义见 [CUSTOMIZATION.md](./CUSTOMIZATION.md)，各功能安全边界见 [ARCHITECTURE.md](./ARCHITECTURE.md)。

| 专题文档 | 覆盖范围 |
| --- | --- |
| 本文（设计系统基石与食谱） | 品牌与克制原则、语义色彩分工、界面语言与错误文案、设计令牌与对比度、`@layer` 层叠层、选择器重算性能、`[data-secure]` 锁定、动效与背景层、组件落地食谱 |
| [布局与工作台壳层](design/layout-and-shell.md) | `对话 \| 看板` 切换、起始页、三档响应式断点、平面区域划分、顶栏与两个空间、侧栏整理与跨电脑三层树、跨电脑交接、可调宽分栏与右侧检查器/终端、手机页面栈 |
| [界面原语与通用组件](design/primitives-and-components.md) | `@latch-code/ui` 原语契约、无障碍与焦点环、自隐滚动条、图标与转圈、原语选型表、按钮/选值/菜单、五类浮层与 `pinLayer`、表单输入与行状态、加载恢复与 `LiveChanges` 纪元、品牌图标规范 |
| [对话、输入框与流式阅读](design/conversation-and-composer.md) | 对话回合与分段折叠工作行、连接横幅与历史接入、输入框工具栏与三栏模型面板、权限分段、多账号与会话引用、后续输入托盘、审批卡与提问卡、差异与图片标注、流式阅读与内嵌媒体 |
| [我的 Agent、团队与看板](design/agents-and-board.md) | 点阵伙伴头像、我的 Agent 工作台与模板创建、三档派活权限、外部飞书话题与接单名单、多 Agent 聊天室、团队编制与节点流动分工图、五列看板与待办讨论页、iOS/iPadOS 原生待办与审阅规范 |
| [项目工作台与聊天协作](design/project-workspace.md) | 项目入口、统筹、会话、交付验收、项目定时与聊天室切换 |
| [设备权限、设置、搜索与验收](design/devices-and-search.md) | 右栏设备预览器、本机确认与会话权限锁、连接登记页与手机扫码配对、设备/中继转发/SSH 电脑管理、设置各分区、插件市场与三步审阅安装、决定卡、命令面板与快捷键、首次引导、三宽深浅视觉验收 |

## 品牌与原则

- **名称与图标。** 产品名称固定为 Latch。`build/icon.png` 为唯一源图，分发至 `apps/web/public/icon.png`（窗口与主屏幕）、`apps/web/public/favicon.png`（浏览器标签）、`native/ios/App/Assets.xcassets/AppIcon.appiconset`（等比铺满 1024 方形并填底板本色、无透明无预裁圆角，交系统裁切）与 `native/ios/Shared/LatchMark.png`（App 内与锁屏实时活动共用）。严禁修改图形几何；应用图标是界面中唯一的暖色品牌元素，其橙色绝不用于表达运行或警告状态。
- **简约、平涂与克制材质。** 默认黑白配色，靠平涂表面明度差、1px 细线、阴影与墨色层级建立秩序，禁用装饰色、渐变、底纹、插画或表情（设备另可选墨灰、雾蓝、暖灰工作台底色与深蓝、青绿、鸢尾紫主色，见 [CUSTOMIZATION.md](./CUSTOMIZATION.md)）。桌面与平板的普通选择浮层默认开启磨砂半透（可选实色或通透；系统请求减少透明度或浏览器不支持时退回实底）；手机底部面板、代码块、审批卡与设备权限界面一律使用不透明实底。
- **每种颜色只表达唯一语义，且必须配文字或图形。**

| 语义色 | 只用于 | 严禁用于 |
| --- | --- | --- |
| 主色（`--accent*`） | 执行动作的主按钮（每屏至多一个）；勾选态控件（开关开启、复选、单选）；键盘焦点环与文本选区底色；界面外框跳转链接文字（对话内容区链接独立使用 `--content-link-ink`，不受黑白主色覆盖）；运行中的动态图形（手机会话行、工作行与总览转圈；侧栏行的圆环用 `--ink-2`） | 「运行中」文字、计数与进度条、静止图标、用户消息气泡、徽标、菜单当前项对勾、列表选中行、视图/筛选/外观选中态、切换图标按钮的「开」态 |
| 琥珀（`--amber*`） | 等人处理的审批/提问；警告（断连、原文未知、含不可见字符、写结果未知、已开启的完全访问会话、派活权限中选中的「放手做」与未询问派出的活跃会话）与消息内 `[!WARNING]` 提示块；`DemoMark` 演示模型标记 | 可点击主次按钮底色、普通提示信息、未被选中的风险选项、常驻中性属性 |
| 红色（`--red*`） | 真实失败与高风险：高风险（R2）审批图标与原因、执行失败、权限模式漂移、审计回滚、设备被撤销、差异删除行底与 `-N` 删除计数、消息内未合并关闭 PR 与 `[!CAUTION]` 提示块、危险操作红字与确认弹窗内的实心销毁按钮（`--red-solid`） | 完全访问标识、开发版 `DevMark`、停止运行按钮、结果未知状态 |
| 绿色（`--green` / `--diff-*` / `--content-open-*`） | 代码差异新增行底与 `+N` 新增计数；短暂操作成功对勾；通过的检查分段与在线连接状态点；消息内开启态 PR/Issue 标识与 `[!TIP]` 提示块 | 已连接、已就绪、已检测到、已验证等安静默认态；本地设置保存/启用反馈（原位值更新即反馈） |
| 紫色（`--content-skill-*` / `--content-merged-*`） | 输入框与已发消息中的技能标记块；消息内容区中的已合并 PR、已完成 Issue、分支对比标识与 `[!IMPORTANT]` 重点提示块 | 工作台外框壳层的一切位置 |
| 墨色（`--ink*`） | 其余一切：「运行中」文字与流式光标、计数、静止图标、菜单对勾、列表选中行（`--selected`）、分段与外观选中块 | — |

- **默认状态安静，单一状态单一位置。** 连接正常、逐项询问、已验证预设不着色不加标；顶栏仅在偏离默认时出标（断连、完全访问、演示），风险色仅在风险项实际被选中后才出现在触发器上。会话级状态只在页头与会话行说一次；当前活动在最新一轮；「需要你」只在对应审批/提问卡说一次（滚离视口时由「回到最新」按钮承接跳转）；单步状态留在对应工作行。
- **少写说明文字，用提示框承载细节。** 控件旁与面板头尾不铺解释灰字、不摆常驻 `ⓘ`；禁用原因、开关说明及「Latch 不隔离外部 Harness」「密钥发往何处」等合规说明统一放入目标控件的悬停/键盘聚焦提示框（触屏长按弹出，显隐零布局位移）。菜单只列动作项，不设「更多/收起」折叠或行下副标题。**唯一例外**：审批卡动作描述、系统本机确认固定句、Host 原样警告、不可逆删除后果与失败排障指引直接印在版面上。
- **只展示真实能力，默认收起内部细节。** 选择器只列 Host 真实目录（单选项退化为只读文字，演示模型必带琥珀 `DemoMark`）；无权限或不支持的操作直接隐藏或 `aria-disabled` 写明原因；文件路径中段省略可复制，工具 ID 作次要文字，空参数写「无参数」。已移除 Agent 留下的历史会话只读，输入框位置替换为 `sessionReadOnly` 原因说明，隐去撤销本轮与清空上下文。
- **「任务」只有一个意思。** 任务是一件活：一条待办，或做它的代码会话；Agent 派出去的活也是任务。只有要区分这两样时才写「待办」或「代码会话」。「Code」是空间名，会话不写作「Code 会话」。新人可能不懂的词在首次出现处用 [Term.tsx](../apps/web/src/agents/Term.tsx) 解释一句。
- **界面禁用词表。** 用户可见文案严禁出现 `scripts/glossary.ts` 中 `BANNED_WORDS` 与 `BANNED_ENGLISH_PHRASES` 列出的工程术语（如「引擎」「执行端」「Host」「ACP」「Provider」「群聊」「工作区」「权限上限」「数据范围」等；开发文档与代码标识符不受限）。检查覆盖网页、桌面端、官网与两种中继的锁屏提醒；桌面端的启动与连接报错、官网的架构介绍可以写 `GLOSSARY_SCOPE` 里列明的少数技术名。向 Agent 提问未选定对象时只准写「问助手」，选定后写「问 〈名字〉」；产品零内置 Agent，绝不预选或代选。

## 界面语言

「设置 › 通用 › 界面语言」按设备保存「跟随系统」「简体中文」或「English」（跟随系统时按浏览器/系统语言序匹配首个支持项，非空但均不支持时回退英文，空列表回退简体中文）。切换语言即时更新根元素 `lang` 与界面词条，当前会话、草稿、焦点与已开面板保持原实例不重挂载（打开中的会话菜单同步换词；桌面原生菜单、弹窗与系统通知跟随本机选择，跨电脑窗口跟随各页面自身偏好）。Latch 内置工具标题与内置审批动作随界面语言本地化，仍保留原始工具名、路径与审批 ID；插件与外部 Agent 上报的标题、用户正文、路径、命令输出、摘录引文、附件名以及协议标签、内容哈希、模型提示词、审计与日志字节一律保持原样。数字计数、百分比与币种估算按当前语言格式化（格式化器缓存须将语言纳入键），账本与预算保持原记账币种。macOS 本机确认系统窗口与签名预览固定使用中文。

**错误提示分流（[securityCopy.ts](../apps/web/src/core/securityCopy.ts)）。**
- **安全类错误码**（`@latch-code/protocol` `isSecurityErrorCode`，覆盖设备登记与凭据、权限范围、本机确认、审批、出站地址、密钥、插件页面能力与审计）：**只显示客户端固定文案表，绝不拼接或展示 Host 返回的原始错误字符串**。
- **非安全类未知错误码**：优先使用调用处场景文案；简体中文界面附加经不可见/方向字符显影、长度截断至 200 字且通过 `looksSecret` 过滤的 Host 原因，英文界面仅显示通用说明与 ASCII 错误码。
- **确定拒绝 vs 结果未知**：确定未被接纳的拒绝（除 `408`/`steer-unknown` 外的 `4xx` 与 `NOT_ACCEPTED_5XX`）明确写「没有完成（错误码）」，绝不诱导重试；仅结果未知的请求提示保留原请求重试或核对。

## 设计令牌

令牌集中定义于 `@latch-code/ui` 的 [tokens.css](../packages/ui/src/tokens.css)，Web 样式入口 [index.css](../apps/web/src/styles/index.css) 首行导入。以下硬约束由 `packages/ui/test/tokens.test.ts` 与 `apps/web/test/styles.test.ts` 自动门禁执行：

- 样式表严禁硬编码颜色字面量（仅模态遮罩与深色下也必须白底供相机识别的配对二维码除外）；表面一律平涂，无渐变或带色相底纹。
- 字号与行高只取角色令牌 `--fs-*` / `--lh-*`，字重仅限 `400`、`500`、`600`（`600` 仅给标题与代码首命令词，框架控件不超过 `500`，未读状态不加粗）；内外边距只取 `--sp-*` 台阶，圆角只取 `--r-*` / `--*-radius` 台阶且禁用 `corner-shape`。
- 前景透明度不充当墨色层级（仅用于显隐过渡与整控件统一 `45%` 不透明度的 `aria-disabled` 禁用态）；循环动画必须包裹在 `@media (prefers-reduced-motion: no-preference)` 内。
- **双路径深色主题与零过渡切主题。** 浅色定义在 `:root`；深色必须重写每一个颜色令牌，并在 `@media (prefers-color-scheme: dark)`（根无 `data-theme="light"` 时）与 `:root[data-theme="dark"]` 下各写一份逐字一致的声明。`switchTheme` / `followSystemTheme` 切换瞬间在根元素打 `data-theme-switching` 屏蔽一切颜色过渡；浏览器 `theme-color` 始终取 `--sidebar`。
- **六级平涂表面与对比度下限。** 由深至浅（深色下依次提亮）：凹陷井 `--sunken`（代码块、命令输出、搜索框）、地面 `--sidebar`（侧栏、图标轨、底栏）、画布 `--canvas`（主对话区、右侧面板、终端）、浮起 `--raised`（输入框、Toast）、卡面 `--card`、弹层 `--pop`（菜单、对话框）。带 `--sh-*` 阴影的浮层不叠描边；同平面分区间仅用 1px `--line` 分隔。

| 对比度校验对象（`tokens.test.ts`） | WCAG 对比度下限 |
| --- | --- |
| `--ink`、`--ink-2`、`--red`、`--accent-ink` 在全部六级表面及其 `--hover`/`--press` 叠加态上 | `4.5 : 1` |
| 主色按钮 `--accent` / `--accent-hover` 上的前景字 `--on-accent` | `4.5 : 1` |
| `--muted` 与 `--amber` 在各自常驻表面上（其余非常驻表面及焦点环 `--accent`、图形 `--amber-icon` 为 `3 : 1`） | `4.5 : 1` |
| 代码语法色 `--syn-*` 普通词元 / 注释词元 | `4.5 : 1` / `3 : 1` |
| 内容色板 `--kind-*`、`--ansi-*`、`--syn-flag` 在画布与凹陷井，以及 `--content-*-ink` 在对应淡底上 | `4.5 : 1` |
| 图表系列 `--chart-1`…`--chart-4` 在浮起、卡片与弹层表面上（且蓝/琥珀/红/绿文字色在三类色觉缺陷模拟下两两 OKLab 色差 ≥ 3） | `3 : 1` |

| 令牌类别 | 核心令牌前缀与规则 |
| --- | --- |
| 墨色与表面 | `--ink`、`--ink-2`、`--muted`、`--faint`；六级表面加 `--hover`、`--press`、`--selected`、`--selected-ring`、`--bubble`、`--scrim`、`--scrim-media`（双主题固定 72% 纯黑看大图压暗底，不模糊）、`--surface`（容器换底色时须同步覆写供状态角标镂空） |
| 线条与阴影 | `--line`、`--line-strong`、`--joint`（卡与输入框接缝），线宽固定 1px；阴影 `--sh-tip`、`--sh-pop`、`--sh-lift`、`--sh-dialog`（静止列表行禁加阴影） |
| 语义状态色 | `--accent*`、`--amber*`（琥珀仅作文字与图标，不做大块底色）、`--red*`（`--red-solid` 仅限确认弹窗销毁按钮）、`--green`、`--diff-*`（差异仅染行底，代码字保持 `--ink`） |
| 图表、头像与内容 | `--chart-1…4`（按序取不循环，必配文字系列名）；`--agent-*`（避开红/橙/黄/亮绿/亮蓝状态色）；`--syn-*`、`--content-*`、`--kind-*`、`--ansi-*`（仅限回复与工具内容区，严禁用于外框壳层） |
| 字体、间距与布局 | `--font`、`--mono`（系统原生字体，不加载网络字体；时间、计数、指纹、核对码用等宽数字）；`--fs-*`/`--lh-*`（`<768px` 整体放大一档，输入框固定 `16px` 防 iOS 聚焦缩放）；`--sp-*`、`--bleed`、`--r-*`（内圆角 = 外圆角 − 内边距）；`--layer-*`、`--z-*`、`--work-*`、`--sidebar-width`、`--inspector-width`、`--touch`（粗指针下 `44px`） |

### 层叠层

`tokens.css` 首行固定声明全局层序：`@layer tokens, custom, base, ui, app, security;`（后层恒胜前层，无视选择器特异度）：
- `tokens` 放基础与主题令牌；`custom` 仅注入外观自定义编译出的白名单令牌（`CUSTOM_TOKENS`）；`base` 放 [base.css](../packages/ui/src/base.css) 默认重置与焦点环；`ui` 放 `@latch-code/ui` 原语样式与共用部件；`app` 放工作台业务样式（子层固定顺序见 [app-layers.css](../apps/web/src/styles/app-layers.css)，覆盖规则写在渲染最终形态的子层）；`security` 放登录登记、本机确认与审批安全样式（`auth.css`、`confirm.css`、`security*.css`）。
- 首屏与登录框架样式随 `index.css` 加载，`styles/lazy/` 下各工作台视图样式由 `AuthenticatedShell.tsx` 统一引入，按需入口（如首次引导）自引样式表，`styles.test.ts` 校验组件与样式表无遗漏配对。

### 样式重算性能

长会话常驻数百条侧栏行与上千个 DOM 节点，样式规则必须将重算限制在发生变化的局部子树（前三条由 `styles.test.ts` 静态强制）：
- **具名主体选择器。** 左侧含动态状态（属性、`:hover` 等伪类、`:has()`）的选择器，最右侧主体必须具名（类名、ID 或属性），严禁以 `*`、`:not(…)`、`:first-child` 收尾（含 `:is()`/`:where()`/`:not()` 内部主体）；相邻兄弟 `+` 与 `~` 两侧至少一侧具名。
- **外壳禁写 `:has()`。** 严禁在 `body`、`.app-shell`、`.workspace`、`.transcript-shell`、`.sidebar` 等整页容器上写 `:has()`，一律改用外壳自身属性或局部兄弟/子代选择器；外壳属性变化选后代时只按类名不按裸标签名。
- **拖拽零 React 重排与隐藏子树跳过绘制。** `.shell-stack` 及列宽拖拽每帧直接改写 CSS 几何变量（不写 React state），并在各分区内容根部将尺寸变量复位为 `initial`（`layout.css`）隔绝继承扩散。收起侧栏或看板盖住对话时先置 `content-visibility: hidden` 阻断后代重算并保留滚动条，被跳过的侧栏列表内各行同时不再是查询容器（`project-navigation.css`：Chromium 152 在整页重算样式后读取其中的计算样式会终止渲染进程）；离屏列表行、卡片与已结算回合置 `content-visibility: auto`；长列表内未打开的 `Menu` 以函数惰性传入 `sections`。

### 安全界面的锁定

审批抽屉、本机确认、设备登记、扫码配对、设备权限开关与安全横幅标记 `data-secure`（权限菜单、提问卡与结果未知标记 `data-lock` 仅取令牌锁）：
- **双重 `!important` 锁。** `tokens.css` 末尾在第一层以 `!important` 为 `[data-secure]` 与 `[data-lock]` 及其全部后代钉死标准主题令牌，彻底隔绝 `custom` 层自定义外观与紧凑密度缩放；`security` 层再对 `[data-secure]` 决定可见性与可读性的几何/视觉属性（`display`、`visibility`、静止 `opacity`、颜色、字号、字体、防隐藏/缩小的 `transform`/`filter`/`clip-path`）加 `!important`，任何业务层样式均无法遮挡、缩小或改色。
- **零背景、零进出动画与服务端投影。** `Backdrop` 背景画布绝不在 `[data-secure]` 下绘制；整窗视图切换与具名动效一律跳过安全表面及其祖先容器，审批与确认出现和撤下均直接就位、零位移零淡化。无文件读取权限设备的差异正文由 Host 在 HTTP/SSE 出口直接剥离，绝不靠前端 CSS 隐藏充当访问控制。

### 动效与背景层

- **五档节拍与状态触发。** `--m-micro`（悬停/按下/图标与状态词交叉淡化）、`--m-enter`（浮层与新消息到达）、`--m-panel`（侧栏/面板开合与网格行折叠）、`--m-sheet`（模态弹窗与底部面板）、`--m-push`（手机页面推入），退场统一取进场时长的 70% 配退出曲线，脚本常量 `MOTION`/`EASING` 与令牌严格同步。具名动效（[moves.ts](../packages/ui/src/moves.ts)）只写 `transform` 与 `opacity`，中断时从当前位置无缝转向新目标；无 Host 真实事件或回执绝不播放乐观动画，失败绝不播完成光效；仅正在执行的任务允许循环且滚出视口即暂停；流式出字层标记 `useStreamingLayer`（[stream.ts](../packages/ui/src/stream.ts)）期间暂停背景、连接点与活动边动画。
- **双源减少动效。** 同时响应系统 `prefers-reduced-motion: reduce` 与设备偏好 `:where(:root[data-motion='reduce'])`（CSS 必须成对书写且将宽度 `@media` 放在外层，JS 统一调 `motionAllowed()`；截图静止冻结单独走 `data-capture="still"`）：开启后仅保留 ≤120 ms 透明度淡化，取消一切位移、缩放、高度过渡与旋转循环，流式文字立即全显。
- **背景画布（[Backdrop](../packages/ui/src/backdrop.tsx)）。** 纯装饰独立 `<canvas>`，仅反映运行中会话数与刚结算决定的坐标（前景必有对应文字状态）。提供粒子 `field` 与点阵 `digits`（单遮罩位图平铺，绘制开销与格数无关）两种设备级外观；在 `[data-secure]` 下停画，并对标有 `data-backdrop-clear` 的画布直排文字区（如起始页整列）按位图坐标整块挖空（外留起始页 120px、会话窄边 56px 渐入平静带，尺寸或滚动变化立即同步重画）。常规漂移 15 fps（点阵 30 fps，交互聚拢 30 fps，45 秒无输入降至 10 fps，无运行会话时仅起始页保持环境微动）；标签页隐藏、窗口失焦、可见流式输出、减少动效、截图冻结、低电量或不报电量的手机以及黑白深色画布下均静止停帧。

## 新增或修改界面组件（设计落地食谱）

开发或修改任何 Web / UI 组件时，按以下六步顺序落地并自检：

1. **复用或扩展 `@latch-code/ui` 原语。** 优先组合既有原语（按钮、选值、菜单、五类浮层、折叠、状态词）；确需新增或改动原语时，类名以 `ui-` 开头，变体写 `data-variant`/`data-size`/`data-tone`，状态直接用 ARIA 属性（禁用一律用 `aria-disabled` 保留键盘聚焦与原因提示框），样式放入 `@layer ui`，并在 `packages/ui/test/gallery/` 补齐每种状态与真实浏览器组件单测。
2. **严守令牌与锁表。** 颜色、阴影、字号行高、间距、圆角与时长只读 `tokens.css`（仅用 `400/500/600` 字重，不用 `corner-shape`）；若新增颜色令牌，必须在系统深色媒体查询与 `:root[data-theme="dark"]` 两处写入完全相同的深色值，满足对比度与色盲色差下限，并将其加入 `tokens.css` 末尾 `[data-secure], [data-lock]` 的 `!important` 锁表。
3. **归入正确层叠层与窄选择器。** 业务样式放入 `apps/web/src/styles/` 对应的 `@layer app` 子层；涉及审批、配对、本机确认或设备授权的组件必须归入 `@layer security`、标注 `data-secure` 并移除一切进出场位移与淡化。所有带状态伪类或属性的选择器必须以具名类名收尾，严禁在顶层外壳容器上写 `:has()`。
4. **对齐文案词表与幂等写状态。** 所有可见字符串接入 `i18n` 稳定键，核对不含 `scripts/glossary.ts` 禁用词；错误走 `securityCopy.ts` 区分确定拒绝与结果未知；任何写操作在超时或断网结果未知时必须保留原 `requestId` 提供原样重试与核对后放弃，绝不静默当成失败重开新请求。
5. **补齐减少动效与无障碍。** 脚本动画先判 `motionAllowed()`，CSS 减少动效同时覆盖媒体查询与 `:where(:root[data-motion='reduce'])`；成组单选保持单 Tab 停靠点，浮层使用 `pinLayer` 并在关闭时将焦点归还触发器，说明性细节收进悬停/聚焦/触屏长按提示框，保证无任何仅靠鼠标悬停才能获知的信息。
6. **按计划验证与三宽深浅截图复核。** 运行 `pnpm check -- --plan`（执行 `tokens.test.ts`、`styles.test.ts`、`i18n.test.ts` 及关联组件/E2E 用例），在手机（含 320px 宽与 44px 触控命中区）、平板（768–1023px）、桌面（≥1024px）以及浅色、深色主题下检查真实渲染截图无横向溢出与层叠遮挡。

## 布局

工作台有导轨时「全局看板」是主区的一页，没有导轨时看板占整个窗口并用 `对话 | 看板` 开关切换（看板在前时对话保持挂载与 `inert`），按 `<768px` 手机页面栈、`768–1023px` 平板图标轨抽屉、`≥1024px` 桌面可调宽三栏（对话最小 `440px`）自适应排布，用 `--work-rail`、`--sidebar`、`--canvas` 和 1px `--line` 划分区域，正文最大宽度为 `780px`，并在同一侧栏承载 项目与代码、Agent 与聊天室两种列表、通知中心及跨电脑三层树。[详见布局与工作台壳层](design/layout-and-shell.md)。

## 界面原语

`@latch-code/ui` 统一提供按钮、选值、级联/上下文菜单、五档宽度浮层（`Popover` / `Menu` / `Dialog` / `Sheet` / `Drawer` 经 `pinLayer` 定位）、输入井、自隐滚动条、5 档尺寸图标与 `LiveChanges` 纪元状态过渡原语。[详见界面原语与通用组件](design/primitives-and-components.md)。

## 组件

工作台业务组件跨对话回合、输入框、我的 Agent、团队与看板复用同一套品牌磁贴（`BrandTile`）、状态词与抽屉交互；分域规范见 [界面原语与通用组件](design/primitives-and-components.md)、[对话、输入框与流式阅读](design/conversation-and-composer.md) 与 [我的 Agent、团队与看板](design/agents-and-board.md)。

### 后续输入托盘

会话运行期间输入框支持按偏好选择「立即发送（引导本轮）」或「排队」，桌面、网页、iOS 与 Android 的「接下来」托盘默认收为单行计数，展开后支持按序查看附件与暂停原因、一键转为本轮引导、拖拽调序及原位拉取全文编辑。[详见对话、输入框与流式阅读](design/conversation-and-composer.md#后续输入托盘)。

## 看板

看板消费 Host 快照计算的唯一 `board.group` 五列分组（未开始、需要你、进行中、可交付、已结束），将待办及其关联会话、独立代码会话与虚线 Agent 提议卡统一排布，支持容器查询自适应列数、鼠标手势流转与待办详情页内 `@` 跨会话/Agent 讨论。[详见我的 Agent、团队与看板](design/agents-and-board.md#看板)。

### 原生待办与审阅

iOS 与 iPadOS 原生客户端遵循 `PhoneSurfaces`、`PhoneTheme` 动态字体与六类触感反馈规范，提供锁屏实时活动与灵动岛审批摘要、与桌面同源的五栏看板及待办讨论、iPad 分栏代码差异审阅、GFM/MermaidKit 原生排版以及 App Group 额度小组件。[详见我的 Agent、团队与看板](design/agents-and-board.md#原生待办与审阅)。

## 设备与权限

界面按设备权限与 `PRESENCE_ACTIONS` 门控操作，高敏感扩权经系统本机确认窗口完成，审批抽屉、登记页、手机配对二维码与设备权限开关均受 `data-secure` 锁定保护，并与右栏设备画面预览、中继连接转发、SSH 其他电脑、模型服务、Harness 账号及插件三步审阅安装协同工作。[详见设备权限、设置、搜索与验收](design/devices-and-search.md#设备与权限)。

## 流式与阅读

流式回复在稳定消息行内以 180 ms 匀速出字、配合 `useReadingPosition` 保持上翻历史零跳动，并在严格剥离原始 HTML 与未闭合围栏的前提下支持内嵌本地音视频图片媒体、看大图、生成图片粒子画布、受控 SVG/Mermaid 图表与 Host 核验的可交互文件路径标记。[详见对话、输入框与流式阅读](design/conversation-and-composer.md#流式与阅读)。

## 工作台搜索与起步

工作台通过复用原会话权限与 `requestId` 的 `WorkbenchDecision` 决定卡、有界多源引用草稿、全局命令面板（`palette/`）、零 DOM 改写的会话内查找、单表快捷键映射（`workbenchShortcuts.ts`）与本机首次打开四步引导串联日常检索与起步操作。[详见设备权限、设置、搜索与验收](design/devices-and-search.md#工作台搜索与起步)。

## 验收

所有界面改动必须在手机（含 320px）、平板、桌面三档宽度及浅色、深色双主题下验证正常/运行/等待/失败状态、44px 触屏点按区、零悬停独有信息、减少动效静止与 `data-secure` 安全表面抗样式注入不变形。[详见设备权限、设置、搜索与验收](design/devices-and-search.md#验收)。
