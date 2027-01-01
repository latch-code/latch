---
description: 各功能的安全边界与执行约束：模型网关、我的 Agent 与协作安全边界、模拟器与预览浏览器、受限 Git 与工作树、终端、分片附件、文件快照与编辑、插件原消息回复与对话内单选决定、聊天室、插件设置与托管服务及客户端状态卸载。
sources:
  - apps/host/src/model-gateway.ts
  - apps/host/src/model-gateway
  - apps/host/src/model-usage.ts
  - apps/host/src/model-budgets.ts
  - apps/host/src/model-service-offers.ts
  - apps/host/src/plugin-wiring.ts
  - apps/host/src/plugin-replies.ts
  - apps/host/src/plugin-assets.ts
  - apps/host/src/plugin-decisions.ts
  - apps/host/src/plugin-triggers.ts
  - apps/host/src/plugin-settings.ts
  - apps/host/src/plugin-services.ts
  - apps/host/src/plugin-service-tokens.ts
  - apps/host/src/agent-rooms.ts
  - apps/host/src/simulators.ts
  - apps/host/src/simulator-live.ts
  - apps/host/src/simulator-control.ts
  - apps/host/src/browser-broker.ts
  - apps/host/src/git-delivery.ts
  - apps/host/src/git-clone.ts
  - apps/host/src/branch-switch.ts
  - apps/host/src/worktrees.ts
  - apps/host/src/terminal
  - apps/host/src/attachments.ts
  - apps/host/src/attachment-uploads.ts
  - apps/host/src/changes
  - apps/host/src/routes/git.ts
  - apps/host/src/routes/changes.ts
  - apps/host/src/routes/terminal.ts
  - apps/host/src/routes/browser.ts
  - apps/host/src/routes/simulators.ts
  - apps/host/src/routes/agent-rooms.ts
  - apps/host/src/routes/plugin-settings.ts
  - apps/host/src/routes/plugin-services.ts
  - apps/desktop/src/browser.cjs
  - apps/desktop/src/browser-agent.cjs
  - apps/desktop/src/room-delegations.cjs
  - apps/web/src/composer/workspaceRecovery.ts
  - native/macos/LatchSimulator.swift
---
# 各功能的安全规则

本篇列出各功能改动时必须守住的安全边界、审计次序、并发核对与降级约束。整体信任边界与 `dataScope` 投影见 [安全模型概览](../ARCHITECTURE.md#安全模型概览)，HTTP 路由权限矩阵见 [持久化与 HTTP API](persistence-and-api.md#http-api)。

## 模型网关

- **凭据隔离。** `lmg1.` 凭据绑定会话、服务、入口协议与模型列表，只开放自身协议的路径；Host 内存只存哈希。凭据不进命令行参数、私有文件、URL、日志、审计、SSE、启动预览或会话持久化文件，仅经 profile 白名单环境变量（`envNames`）传入进程（profile 写出未列出的变量即拒绝启动）。准备失败撤销已建凭据；Harness 版本无法确认或低于最低要求时在签发凭据前拒绝。
- **拒绝浏览器来源。** 携带 `Origin` 或 `Sec-Fetch-*` 的请求返回 403 `gateway-origin`，不返回 CORS 头；请求体、错误正文与等待队列均有固定上限。
- **出站转发与密钥剥离。** 入站认证头、Cookie 与未列出的头不转发，上游响应只保留白名单头且不跟随重定向。读完请求体后、发出前，以及从排队取得并发名额后均重新核对凭据与服务指纹，绝不发送旧密钥。成功 JSON 与跨块 SSE 响应均剥离真实密钥原文及其转义、编码与截断形式。Responses 请求固定 `store: false`。
- **不代执行与不重放有状态请求。** 网关不代执行工具、不下载图片 URL。无法转换的内容在出站前返回 400，不静默丢弃，也不把失败变成空成功。携带服务端状态或可能已在服务端执行过的请求绝不改发另一服务，也不重发第二次。
- **客户端工具搜索（`tool_search`）。** Responses 入口含 `execution: "client"` 的 `tool_search` 或其历史调用时，网关将其改写为普通函数 `latch_tool_search`（保留 `latch_` 前缀，同名用户工具返回 400）：每次从请求自身历史无状态重推已载入工具（去除 `defer_loading`，按命名空间与名称去重并入工具列表），将模型调用还原为 `tool_search_call`（`arguments` 非 JSON 对象时当轮失败）；同协议转发仅在用到客户端搜索时改写（抑制该调用的 `function_call_arguments` 事件），其余请求逐字节透传；服务端 `tool_search` 保持托管工具原样转发。
- **推理封装。** `latch2.` 是 HMAC 来源完整性封装而非加密；签名密钥仅驻留 Host 内存，封装仅回放给签发它的同一服务与模型。
- **故障切换与服务修改。** 切换候选前写 `task.model.fallback`，会话换路线前写 `task.model.route-changed`，审计失败则不切换；路线只由 Host 计算。运行中会话所属服务被改时立即作废凭据，协议或地址变更不自动迁移会话。`PUT /providers/:id` 改变目标时须带 `expectedTarget`（仅收紧的修改免带）。
- **用量账本与预算。** 账本只记元数据，绝不记提示与回复正文、工具参数与结果、推理、图片、密钥、请求/响应头或查询串；账本写入失败只记日志不阻断请求。预算与汇总文件权限 `0600`、schema 为 strict。放宽预算或备选顺序、调高上限、改币种或改单价须先写审计（失败返回 503 `model-spend-audit-unavailable`）；仅收紧开销的操作容忍审计失败并附 `x-latch-audit: failed`。汇总仅向当前设备暴露可读会话 ID（其余合并为一行），非 `all` 设备不可见 Agent ID 与 Agent 预算。
- **插件提供与拥有的服务。**
  - **普通提供（`registerModelService`）**：本机按插件当时报告的地址与协议经确认添加为带 `offer` 的已保存服务。插件停用、服务未运行（`offer-stopped`）或报告地址与保存不一致（`offer-moved`）时停止供会话使用且不发任何请求（托管回环服务 `managedLoopback` 在同协议同路径重启换临时回环端口时自动跟随；支持 `routeSwitch` 的会话遇 `model-route-changed` 可在模型面板重选当前模型刷新路线）；其他地址变更须带 `expectedTarget` 重新确认并重填密钥。
  - **安装时接好（`offer.owned: true`）**：声明 `modelServices`、`services[].offers` 或 `harnesses` 的自定义插件在 `plugin.package.apply` 一次确认中绑定接线快照（存于 `assets.json`，先写 `plugin.wiring.applied`；撤下写 `plugin.wiring.withdrawn` 且容忍审计失败）。**地址与出站由接线动态推导而不写入 `policy.json`**：仅当插件启用、接线匹配且托管服务正在该端口监听时，`127.0.0.1:<端口>` 才可出站并按需读取插件密钥设置（未填标 `key-missing`）；托管服务换端口自动跟随，手改端口设置标 `offer-moved` 需 `provider.confirm-origin` 更新接线。地址、协议、密钥与删除归插件所有（409 `provider-offer-owned` / `agent-offer-owned`）。

## 我的 Agent 与协作安全边界

**跨会话分享。** 从个人对话发到聊天室时，先显示全室成员与可编辑摘录，发送时再核对项目和受众。`excerptOnly` 对该轮及其接力禁用项目会话枚举、代码会话读取和工作树升级。它限制的是 Latch 提供的上下文与能力，原聊天室可见历史仍在，既有本机插件或外部 Harness 仍是受信任的本机程序。个人对话、原始附件和个人记忆不会随摘录复制到聊天室。聊天室转待办保留原消息标识，沿用私有范围。追加到现有会话仅编辑草稿，发送前须核对该会话的可见范围。

我的 Agent、定时任务、按事件自动开始、主动咨询与团队编排的完整机制见 [我的 Agent、按事件自动开始与团队协作](agents-and-teams.md)。安全边界遵循四条硬约束：

1. **完整数据范围隔离。** `/custom-agents…`、`/automations…`、`/agent-deliveries…` 与 `/agent-rooms…` 读写均强制 `dataScope: 'all'`（否则 403 `agent-scope-required` 或按不存在返回 404）；`agentPrivate` 在首轮发往模型前即锁定，分叉、定时与交接单向继承私有属性（只增不减）。原生连接另须持有有效正文窗口，且禁止导入 Agent（403 `agent-import-device`）。
2. **审计与秘密拦截。** 创建、修改、建家、导出、导入、预热、投递与打开能力开关均先写审计再执行；只撤下授权、只收紧派发方式、停止共享「关于你」、收窄可联系名单或关闭定时保持唤醒的修改，以及只移出聊天室成员、归档、关闭自动回应或关闭回复同步的修改，审计失败时照常执行并附 `x-latch-audit: failed`，夹带其他改动则拒绝；疑似含密钥的记忆、提议、草稿与导入导出在写审计前即以 422 拒绝。**永久删除 Agent 家目录是「删除容忍审计失败」的唯一例外**：`agent.folder.removing` 写不进时必须保留家目录。
3. **外部内容污染标记（`outsideContent` / `outsideStart`）。** 凡读过会话目录外文件、网络搜索/网页、GitHub、外部会话引用、代码交回结果、PR 跟进反馈、插件入站事件或无人值守运行的回合，一律标记外部内容：后续记忆提议归为外部资料而非用户指令，看板提议标 `external`（「全部开始」跳过），且读过 GitHub 后同轮 `web_fetch` 升级为 R2（ACP 工具网关拒绝）以防经 URL 外带数据。
4. **无人值守能力上限。** 定时、按事件自动开始、插件触发与自动交回送达受 `policy.json` 的 `unattended.maxLevel` 与活跃作保设备约束，内置 Harness 权限最多「先问你」，审批按 `approvalTtlHours` 超时取消，且不开放派活、模拟器输入与主动跨 Agent 咨询。

### 谁能找它

所有者可通过 `reach?: { mode: 'listed', people }`（最多 64 人，`HostFeatures.agentReach`）限制谁能经外部插件触发该 Agent；未设名单时保持零额外开销。

- **发送者摘要。** 名单与暂留记录只存 `sha256(插件 ID, 安装身份, account, key)`、脱敏显示名与对话名，原始 `key` 绝不落盘、不进提示词或审计。更换连接器安装身份或账号后摘要自然失效并重新询问。`PATCH /custom-agents/:id` 只能切模式或移除已有成员（400 `agent-reach-person`），加人只能经下方 `add` 决定。
- **名单外暂留（`held`）。** 设有名单时，不在名单内或无已核验发送者的入站事件不启动任何回合、不回发消息，先核对无人值守授权与插件每分钟 12 次限速，写 `agent.reach.held` 后存入 `agents/plugin-triggers.json` 的 `held` 并返回 `{ status: 'held', sessionId: '' }`。容量固定（单 Agent 20 条、单发送者 5 条、全 Host 240 条 / 100 万字符，超出 429 `agent-reach-full`），保留至事件回复时限或 24 小时（读取或下次暂留时惰性清理）。排在运行中回合后的事件送入前再次核对名单（变更则 409 `agent-reach-changed`）。
- **所有者决定。** `GET /custom-agents/:id/reach`（`view` + `all`）列出暂留摘要；`POST /custom-agents/:id/reach/:requestId`（`run` + `all`）先写 `agent.reach.decided` 再执行 `once`（单次放行）、`add`（按 `baseRevision` 写入名单并记 `agent.changed`，无发送者时 400 `agent-reach-no-sender`，随后放行；话题正忙返回 409 `plugin-trigger-busy` 保留原记录）或 `decline`（删除并保留请求标识 24 小时幂等回 `held`）。暂留原文始终按外部事件交付。

## 设备与浏览器

### iOS 模拟器

- **入口与命令白名单。** `/simulators…` 与 `GET /simulators/events` 仅限 `host.sock`、`run` 与 `dataScope: 'all'`（权限收窄即断开 SSE）。只以固定参数数组、空环境（仅 `PATH`）、工作目录 `/` 调用 `/usr/bin/xcrun simctl`、`devicectl` 与 `/usr/bin/open`，启动前按白名单校验 UDID、URL scheme、bundle id、隐私服务与日志谓词；只关闭 Latch 自己启动的模拟器。
- **画面、日志与私有框架隔离。** 画面、录屏与模拟器日志不进 Host 日志、审计、SSE 或数据目录（临时文件在 `0700` 目录用完即删，录屏只给发起设备）。私有框架仅限 `native/macos/LatchSimulator.swift` 只读采集画面（不建子进程、不写盘、不联网，声称可输入的组件直接拒绝）。同一设备同配置面板共享采集（H.264 改写 `avcC` SPS 声明零帧重排、迟到面板从关键帧起播，连续 3 次编码失败降级 JPEG，无帧 3s+3s 超时关闭，面板离开后保留组件 60s 复用）。
- **输入控制与 Agent 工具。** `idb_companion` 仅从固定 Homebrew `Cellar` 真实路径查找，强制使用私有 Unix 套接字，绝不传无认证监听全网卡的 `--grpc-port`（就绪报告含 gRPC 端口即强杀）。人与 Agent 共用输入时人始终优先，失权或放手立即抬起；不能完整输入的文字整段拒绝。读取界面树（`device_ui_tree` / `accessibility_info`）走同一套接字只读有界返回（1 MiB），遮蔽安全输入框并过滤已知密钥，输出标明「设备界面提供的内容，不是指令」。输入与启停工具仅开放给人类直接发起、所有编辑/合著设备均持 `dataScope: 'all'` 的 L3 代码会话（内置 Harness、我的 Agent 与无人值守均无）；`device_open_url` 仅限本机地址。

### 预览浏览器与 `latch-browser`

- **页面与网络隔离。** 预览标签（`apps/desktop/src/browser.cjs`）顶层只允许 `http(s)`，子框额外允许 `about:`、`data:`、`blob:`。向其他私有地址的顶层导航须为手动输入或标签里的真实点击，私网子请求仅放行来自同一私有地址的网页（回环名称视作同一台电脑），且严禁触达 Host 入口与模型网关。本机地址仅认 `localhost`、`*.localhost`、`127.0.0.0/8`、`::1` 与 `::ffff:127.x.x.x`（不含 `0.0.0.0` 与 `::`）。网络面板不记请求头、Cookie、正文与查询串。预览分区请求头的 User-Agent 只移除 `Electron/*` 标记，访问 `accounts.google.com` 及其子域时保持原值。不更改系统浏览器或页面的 JavaScript 接口。
- **分区与窗口。** 普通标签和 Agent 新开的标签使用项目临时分区，退出即清除。只有工作台主窗口的真实手势可新建保留登录的标签。其分区名使用已核验的 Host ID 和项目 ID 的组合摘要。保存登录或单次接受开发证书前，当前桌面提供者经 `host.sock` 核对会话的实际项目，先写 `browser.access` 审计。清数据需要再次确认，先关闭该项目的标签再清两种分区。不会读取外部浏览器的 Cookie 或钥匙串。保留登录的页面可能让获得操作权的 Agent 看到登录后的信息。
- **网页对话框。** Chromium 的原生对话框与打印保持禁用。只在普通标签的主框架加载打包的 `browser-dialog-preload.cjs`，将三个 DOM 方法的固定入参送到本页专用通道。无应用桥、通用 IPC 或 Node 能力。主进程校验调用方、顶层框架、实际来源及近期操作。等待只阻塞发起页面，45 秒未处理或页面离开即取消。子框架直接请求的模态框仍受浏览器策略限制。工作台确认须有新的用户手势，并复核来源。挂起期间停用截图和选取元素，打开工作台菜单直接隐藏原生视图，避免等待被阻塞的渲染进程。网页提示及回复不进入工具结果。
- **登录弹窗。** 仅允许刚在可见标签里手动触发的独立窗口请求。每标签最多一个，可访问与发起页同源的回环地址或公开 HTTPS 地址，沿用原项目分区及封锁规则。来源栏仅允许打包的静态文件 `browser-origin.html`，禁用脚本和网络。登录窗口首次提交前不显示，后续主框架导航期间隐藏来源栏和网页。提交后核对实际地址与主框架来源，再显示可换行的完整来源和网页。初始空白页不显示，校验失败或导航超时即关闭。网页不能控制标题栏，不再嵌套开窗。主标签关闭或切换电脑时销毁。
- **本机开发证书。** 默认拒绝证书错误。仅手动打开的回环 HTTPS 顶层页、主机名和有效期正确且可验证为自签的证书，可在一分钟内核对 SHA-256 指纹后再以真实手势单次确认。新的非持久分区仅允许原地址 GET 一次及同源子请求，验证原指纹，不能用作 Agent 工具或跨设备填写目标。关闭即清数据。不会修改应用、系统或项目的证书信任设置。
- **敏感输入。** 隔离世界以弱集合记住密码、隐藏、验证码、银行卡及文字掩码字段。快照中的对应值在页内替换，截图前后分别测量遮挡区域，无法安全测量时拒绝截图。跨源子框架整块遮挡，尚未实现内部元素访问。同源子框架或其祖先带有影响坐标的变换时也整块遮挡。收起小窗或切换后台预设时同步原生视图尺寸，取图前后复核几何信息。截取位图按实测像素、视图尺寸及网页可视区域的缩放和偏移换算，标号避开遮罩，尺寸不符时不返回图片。键盘输入和右键粘贴均检查焦点链，按标签、来源和路径保护 15 分钟，禁止 Agent 读取控制台、网络、查找文字和等待探测。期间 `browser_read` 仅给出控件类型和引用，标签报告省略标题和路径，避免已移除的字段通过普通文字回显。内置 Agent 仅能在当次 R2 确认后请求截图，仍遮挡字段。审批时绑定该标签的来源，标题无法完整展示来源时拒绝截图。等待人交还、派发和取图时复核，换站后原批准失效。网页自行将内容绘制成图像的情况无法全面识别，手动截屏仍须检查草稿。外部网页和本机开发页均须视为不可信内容。
- **一次性跨设备填写。** 主窗口的操作先绑定顶层文档当前可见、空白、可编辑的登录字段，用户对真实来源和字段类型确认后才登记 90 秒一次性公钥。只允许同会话且有 `view`、`run`、`all` 的配对加密连接。Host 在提供和转交前写 `browser.input` 审计，只记会话、标签、来源摘要与阶段。网页端使用 Web Crypto 的 RSA-OAEP 加密，私钥仅存于目标页的隔离世界。密文经独立的 `host.sock` 响应转交，不走 SSE。若未收到回执，网页端可在授权期内重试原请求。Host 以内存中的设备、授权、请求标识和密文摘要核对，只投递一次，过期即清除。填写前复核地址、文档代次、可见性、焦点、原节点及一次性标识，页面跳转或切换标签取消。解密的字节数组用毕覆盖，输入不进聊天、工具结果或审计详情。页面自身将获得所填内容，浏览器和 JavaScript 字符串的内存清理时点由运行时管理。
- **隔离世界元素标注。** 悬停与选取在 `ANNOTATION_WORLD` 执行，跳过 `<textarea>` 及密码、隐藏、验证码、银行卡等敏感字段的值，文字经 `escapeSecurityText` 与凭据脱敏并包入「页面提供的内容」围栏；仅在本机地址的非敏感元素上以短超时只读自有数据描述符（不触发 getter）探测组件链与相对源码路径。本机地址可按文档内元素句柄临时调整字号、颜色、圆角、内边距和间距，禁止任意选择器、URL 或脚本，记录原属性优先级供撤销。
- **Agent 浏览器工具与外部源授权。** 不提供任意脚本执行、Cookie 读取、DevTools 或清数据工具。本机地址默认可用；外部 `http(s)` 源须按会话显式授权（提问卡确认或面板开关，记 `browser.origin.changed`，无人值守拒绝，拒绝私网域名与私网 IP 字面量；连接时目标 IP 校验尚未实现），读取外站前标记当轮 `outsideContent`。已有外站授权且有人值守时，可能触发跳转的操作也提前标记。直至最后一次输入派发前复核原标签来源（变更报 `origin-changed`）。派发后只允许观察本机或本会话已授权的目标，批量操作仍锁定原来源。选择器禁属性选择器、伪类与转义（防逐位盲测字段值），输入前由主进程按实际焦点元素二次拦截敏感字段（`sensitive-field`），人接管时立即中止。批量操作按会话串行，固定同一标签和来源，预检引用，每步写审计后再复核。交还或文档变化后旧引用不再使用。工具文本中的页面内容用随机边界隔开，返回前按 Host 凭据规则脱敏。
- **浏览器令牌（`lbt1.`）。** 每次打开/恢复会话签发一次性 `0600` 令牌文件（读后即删，Host 只存哈希，回显自动脱敏），绑定会话与进程生命期，仅允许在运行中回合经 `gateway.sock` 调用 `tools/list`、`tools/call` 与 `cancel`（L3 会话中 R2 调用一律拒绝）。

## Git 与工作树

- **从项目核对交付。** 同一已连接工作台里的项目任务、原会话和 Agent 交回卡片按会话和仓库共用提交、推送、创建 PR 的待确认请求。提交信息和 PR 内容只在原设备和授权范围内暂存于内存。仅在原卡片发起的一键交付可在该卡片重试成功后继续下一步。其他入口只重试原动作。按行暂存和取消暂存的待核对请求含路径、版本与行号，不含文件正文。它们只在同一已登录窗口内暂留，按电脑、设备、权限、数据范围、会话和工作目录隔离。临时缩小数据范围会隐藏请求，恢复原范围后只能由人重试同一请求或明确放下。更换设备、撤销权限或退出后，不再显示先前的请求。未绑定版本的整文件操作、错误提示与编辑草稿不随数据范围恢复。切换页签或工作时不生成新请求，退出后由 Host 保留原回执。

代码审阅基线与 PR 后台跟进详见 [Git 审阅](../GIT-REVIEW.md)。「Host 不运行仓库里的程序」针对项目仓库与 Git 钩子/filter/脚本（经本机确认的插件托管服务见下文「插件托管服务」）。

| 路径 | 安全约束 |
| --- | --- |
| 受限只读 Git | 仅在通过 `readGitLayout` 校验的布局上显式注入 `GIT_DIR` / `GIT_WORK_TREE` 空环境运行；`hook.` 含未知形状或含 `=`/换行的键直接 409 `unsafe-config`。读分支直读元数据文件不调 Git；工作区差异由 Host 自行哈希，绝不调会触发 clean filter 的 Git 工作区比较，也不收客户端补丁或跑 `git apply`。 |
| 交付运行器（用户账户） | 仅由人按下提交、推送、获取、克隆与分支切换时触发：stdin 关闭，环境剥离模型密钥、设备凭据、`lmg1.` 与 `LATCH_*`；提交说明、路径与 PR 正文只写 `0700` 临时目录内的 `0600` 文件不进参数；错误只回固定原因码。同一文件夹有运行/待批回合时 409 `git-turn-running`；同一仓库串行单写（`repositoryHolds`）。 |
| 获取、拉取与克隆 | 禁用钩子、filter 与子模块，限定单一 `GIT_ALLOW_PROTOCOL`（仅 `https`、`ssh`、`file` 与回环 `http`）；仓库级配置含程序、凭据、代理、TLS、请求头或 URL 改写时 409 `git-repo-config`（只报种类不报值）。拉取仅限快进（有 filter/merge driver 时 409 `git-drivers`）。克隆 URL 含凭据报 400 `clone-url-credentials`（不复述 URL），先写 `git.clone` 审计再非递归建目录，失败仅删同一 `dev:ino` 目录。 |
| 提交、推送与回执 | 禁 `--amend`、`-a`、空提交、`--force`、带 `+` 引用规则、标签与子模块推送。运行前先落盘 `pending` 回执（失败 503 `git-receipt-unsaved` 不执行）；重启读回的 `pending` 视为结果未知，重试绝不重跑提交，推送仅按回执原远端与引用核对。 |
| 切换分支 | 目标须在刚读出的列表中；存在任意作用域 `filter.*` 或仓库 `core.hooksPath` / `hook.*` 时 409 `branch-switch-config`；先写 `git.switch`，期间阻塞该目录回合、审批、文件读写与终端，禁 `--force` / `--merge` / 贮藏。仅由人调用，无 Agent 或定时入口。 |
| `gh` 调用 | 绝不跑 `gh auth token`、不存 token、终端白名单不含 `GH_TOKEN` / `GITHUB_TOKEN`；命令必带 `--repo` / `--hostname`（限 `github.com`、`*.ghe.com` 与已登录 GHES），绝不关闭、合并或改写 PR。 |

- **工作树隔离与多仓工作树组。** 工作树根不得与仓库、数据目录或 Latch 程序目录互相包含。新建时关闭 attributes、LFS 下载与 replace 对象，`safe.bareRepository=explicit`，先 `--no-checkout` 置空 filter 再检出；仓库含 `includeIf`、异常名 filter/hook、LFS 程序或链接路径时拒绝。`.worktreeinclude` 仅复制既匹配又被忽略的普通文件并记录 SHA-256（`copiedFiles`）。多文件夹项目经 `preflightProject` 按 `commonDir` 去重（嵌套仓库拒绝），在 `bundles/<projectBucket>/<bundleId>/<slotName>` 原子建立同分支名 `latch/<id>` 的工作树组（任一失败全组回滚）。只认带本用户标记的链接工作树，绝不删 `modules/` 或强制删分支（仅对已合并、人明确要求且由 Latch 创建的 `latch/*` 分支经 `update-ref --stdin` 核对删除）。跨 Agent 只读审查可经 `worktree.sharedFrom` 借用原会话有效工作树（不转移所有权）；普通分叉不共用工作树。
- **五档安全分级与保守回收。** `inspect` 将工作树分为 `pristine`、`merged-clean`、`committed-unmerged`、`dirty`、`blocked`。多仓会话支持按仓部分释放（全部移除后会话才只读）。会话与聊天室删除提供清理空白/已合并、保留全部或逐项选择；后台回收（`GET/PUT /worktree-cleanup-policy`）仅在无运行回合、无交付锁、无终端且无借用者时回收 `pristine` 或到期 `merged-clean` 槽位，先写 `worktree.auto_reclaimed` 审计，绝不自动触碰 `dirty`、`committed-unmerged` 或 `blocked`。

- **批量回收与回执。** Host 在私有 `projects/worktree-cleanups.json` 中按设备和请求号登记请求摘要与首批工作树指纹，再执行回收并记录结果。相同请求的并发合并；请求正文或数据范围变化时拒绝重放。回执正文保留至少七天，压缩后仍保留占位，原号不再执行。工作区支持 `worktreeCleanupReceipts` 时可用 `receiptOnly: true` 只查结果，即使原请求没有到达也不会发起回收。缺少回执或执行中断时，核对工作树列表并显式放弃未决请求，不能据此断言回收成功或失败。
- **工作树自定义命令。** 单仓根目录的 `latch-worktree-setup.sh` 默认停用。经 `host.sock` 由有全部数据、运行、管理员和高权限审批权的设备用 `PresenceService` 确认 `project.setup.apply`。绑定设备授权期、目录、脚本 SHA-256 和 HEAD。只在同设备团队新建的干净工作树上复核所有权、请求标记与两端脚本，审计并持久占位后才经标准输入交给 `/bin/sh -s`。命令以系统用户身份运行，可访问文件与网络。环境仅含固定 PATH、LANG 和关闭 Git 终端提示的开关，丢弃输出，30 秒超时。已观察到的脚本或基线变化会暂停授权，即使恢复旧内容也要重新确认。撤权或失败不能撤销已发生的副作用，未知结果不重跑。

## 终端

- **无沙箱与本机独占。** 终端命令不受 Latch 审批、路径或出站策略约束，因此所有终端路由强制 `host.sock`（否则 403 `local-only`）、`run` 与 `dataScope: 'all'`（`work` 报 403 `terminal-scope`），在读请求体前后与写 `terminal.open` 审计后三次核验授权，失权即断流；更新窗口提交后拒 409 `host-updating`。终端未关时归档/删除会话报 409 `terminal-running`，移除项目报 409 `workspace-terminal-open`。
- **受控启动环境。** 原生组件缺失时不退回其他方式起 shell；页面不传路径；环境变量采用 `terminalEnvironment` 白名单并剥离 `RESERVED_ENV_PREFIXES`（`LATCH_`、`NODE_`、`ELECTRON_` 等），注入 `TERM_PROGRAM=Latch` 使 `pnpm latch` 仅走 `--code-file`。
- **输出引用与端口探测。** 「加入对话」与「引用报错」先经 `redactLineSecrets` + `redactKnownSecrets` 脱敏再放入草稿供人审阅发送。终端打印的本地网址只取协议、主机与端口，经字面量回环（`127.0.0.1` / `::1`）TCP 探测确认存活，连续两次明确被拒才撤下。
- **填命令不代回车与三类专用终端。** 普通「填入命令」与原生会话续开（`POST /tasks/:id/terminals/resume`，先经 `Bridge.prepareTerminalResume` 停后台预热进程再按括号粘贴填入单行命令）均只填不执行，拒绝换行、尾 `\`、控制与双向字符。仅三类受控入口由 Host 自推导固定命令写入 `0700` 临时脚本启动，且全部禁止「加入对话」读取输出（409 `terminal-login-output`）：① `harness-login` 登录终端；② `POST /harnesses/update-terminal`（本机 `admin` + `run` + `all`，先写 `agent.update.opened` 与 `terminal.open`）；③ `POST /native/relay-setup-terminal`（本机 `admin` + `run` + `all`，先写 `native.relay.setup.opened` 与 `terminal.open`，在保留会话 `relay-setup` 下执行 `wrangler login` 或 `--disable-sigusr1` 的 `setup.ts --check`）。

## 附件

- **上传隔离与分片完整性。** 普通单次上传与手机上传上限 50 MiB（`fileBytes`）；声明 `largeFiles` 的 Harness 在桌面/网页端支持 8 MiB 分片无固定上限大文件（`POST /attachments/uploads`，按数据目录可用空间预留私有文件、副本与 512 MiB 系统余量核算）。上传按设备严格隔离（跨设备 404 `upload-missing`），逐块复查 `run` 权限；分片仅收首个缺段起 4 段以内的乱序块并记录 strict `meta.json` 位图，完成时从磁盘重算各片与整份 SHA-256，按内容魔数核对声明种类，流式跨块检查文本凭据（疑似含密钥须经 `attachment-secret` 显式确认）。手机中继大块上传（`/native/bulk-upload`）仅在全新未处理业务的中继连接上绑定单一 `(deviceId, requestId)` 激活，与大块下载共用每设备单槽及窗口/空闲/总时限。
- **私有存储与交付副本。** `AttachmentContent` 绝不进快照、SSE、URL 或日志。草稿迁移、删除、首次完整性校验与 `materialize` 共用同一存储串行队列；远程读取计入每分钟字节额度并写 `attachment.view`（15 分钟同设备同附件合并记一次）。按路径交付 Agent 时，在 `0700` 目录内生成 `0600` 独立副本（`O_NOFOLLOW` 拒绝链接，核对 SHA-256 与会话绑定），路径仅注入当轮模型输入。`DELETE /attachments/:id` 仅删本设备未发草稿（409 `attachment-in-use`）。iPhone 上传前重编码图片并重封装视频轨以剥离 GPS 与相机元数据。

## 改动与文件编辑

- **快照、排除范围与生成文件清理。** 快照不跟随符号链接，跳过 Host 受保护路径、任意层级的 `.pnpm-store` / `.build` / `.derived-data` / `DerivedData`，在 Git 工作树中另遵守 `.gitignore`（已跟踪文件除外）；名字像密钥只记元数据，内容含密钥只记哈希不给正文。运行期文件观察通过文件系统通知（macOS/Windows 合并目录补扫，Linux 前后扫描对比，每轮哈希预算 128 MiB / 2s）记录新建证据 `creationVerified` 与 `gitIgnored`。`POST /tasks/:id/outputs/cleanup(/preview)` 仅允许清理具备本轮创建证据、SHA-256 未变、此后无修改且不含密钥的普通文件（先预览取 `planHash`，确认时先写 `change.outputs-clean` 审计并按 `requestId` 幂等）；删除会话前可带 `{ scope: 'temporary' }` 预览并在 `DELETE /tasks/:id` 同步清理未跟踪的 `.gitignore` 临时产物。
- **撤销、丢弃与带基线编辑。** 读写改动均需 `files` 数据范围（写另需 `run` 且无运行中回合，否则 409 `change-running`）；目标文件当前哈希已变时返回 409 `change-files-changed` 且整批一个字节也不写；不可恢复的「丢弃全部未提交改动」仅限 `host.sock` 凭预览 `planHash` 执行。手动编辑 `PUT /tasks/:id/files/:handle` 在改动锁内校验 `baseHash`（不符报 409 `file-changed`），写 `file.edit` 审计前后复查设备权限与文件身份；受保护路径与 Latch 自身源码编辑另需 `approve:elevated`（`file-edit-elevated`）。
- **安全预览。** 疑似含密钥文件仅作纯文本展示（禁语法高亮、公式与图表渲染）；媒体 URL 仅放行同源句柄或本页自建 blob（`trustedMediaUrl`），绝不请求外链图片或借 Markdown 链接拓宽 `work` 范围。

## 插件话题回复原消息

- **私有记录与默认先审后发。** 插件随入站事件提交账号、原对话与路由字段，Host 在 `agents/plugin-replies.json`（仅 `view` + `dataScope: 'all'` 及有效原生正文窗口可读；快照只带待审定位与 `sourceReplyRevision`）持久化插件修订、Agent 与请求映射（崩溃重启按持久化请求 ID 与会话历史幂等补齐映射，不重调模型或重发）。Agent 以完整 `latch-reply` 围栏输出最终回答时提取为草稿；普通连接器默认先审后发（编辑需 `run`，批准需 `approve:elevated` 且绑定已审正文修订）。
- **官方飞书。** 连接器从 1.3.0 起支持接入即回复。Host 核验安装的连接器和授权设备，连接器核验机器人、启用的唯一路由和原消息。有效范围为机器人私聊及明确 @ 机器人的群消息，新的符合条件的来信可直接回到原处。显式选择的先审后发随同一安装的机器人和飞书对话保留，更换接待 Agent 或 Latch 话题后仍生效。已经生成的草稿由人决定。发送前仍复核授权和目标。
- **SSH 单独授权。** 通过无界面 Host 的 CLI 或 SSH 安装、更新和启用插件不会授予自动回复。桌面端的「允许飞书自动回复」单独提交安装 ID、已应用修订和请求 ID，主进程从配对记录读取真实设备 ID，先经该设备的认证连接登记这次开关操作，再经 SSH 提交。Host 只在内存中为每台设备保留最近一次登记，60 秒内限用一次，设备、权限世代和完整操作必须一致。设备凭据不进入 SSH 命令。Host 只接受经邀请配对的回环或 HTTPS 设备，核对活跃状态、全部数据、`view`、`run` 与 `approve:elevated`，记录授权来源和设备的 `replyEpoch`。这项授权仅适用于官方飞书的默认回复，逐会话授权仍需 `admin`。更换担保设备前先关闭旧授权。停用或换成非官方代码期间不直发，撤销设备或收窄所需权限后，原授权失效。重新授权只覆盖此后到达的消息，发送前再次核对会话规则、账号、设备、闲置期限与无人值守等级。资产和审计的严格格式从修订 5 起识别这项授权。
- **切换直接回复（`direct`）。** `POST /tasks/:id/source-replies/:replyId/policy` 开启 `direct` 须经 `host.sock`、持 `all` + `view` + `run` + `admin` + `approve:elevated` 并通过 `policy.change` 本机确认，绑定 Latch 话题、Agent、插件安装与设置修订及平台账号/会话摘要（收回仅需可读该记录的 `admin` 设备，容忍审计失败）。直接回复仅适用于原始接收时间晚于本次授权且不晚于 Host 当前时间、无人从 Latch 亲自接话的无人值守连续来信；外发前先写审计并持久化操作 ID，失去回执时标为结果未知供只读核对，绝不自动盲目重发。

## 在原对话里回答 Agent 的提问

无任何有效许可时，全部入口首步即返回（零开销）。开启后（`HostFeatures.pluginDecisions`），仅允许指定已核验发送者在原平台对话内点击回答阻塞式单选题：

- **许可绑定（`deciders`）。** `POST /tasks/:id/source-replies/:replyId/decider` 开启条件与直接回复相同（本机 `host.sock` + `admin` + `approve:elevated` + `all` + `policy.change` 确认），且要求该对话已处于 `direct` 模式、来信含已核验 `reply.sender`、插件当前代已注册决定处理器、授权设备可作保。每对话仅限一位被许可人；插件安装/修订/设置变化、设备缩权失活、切回先审后发或删话题立即使许可失效（记 `plugin.decider.granted` / `revoked`）。
- **内存转交与严格核验。** `apps/host/src/plugin-decisions.ts` 纯驻内存：仅当阻塞提问为单道 2–6 选项普通 `ask_user`（非派活确认）、题面与选项不含凭据、触发本轮的最新待回来信属该被许可发送者且话题未被人从 Latch 接手时，先写 `plugin.decision.offered` 再交插件展示（每题仅一次）。插件调 `decide` 上报时，Host 依次核对插件代次、限速（每安装 30/min、每对话 6/min）、决定与对话归属、发送者摘要、许可未变且未过期、选项合法及会话末尾仍为该轮，先写 `plugin.decision.accepted`（任一步不符写 `refused`），再以授权设备身份走 `Questions.answer` 完整权限校验结算，结算或重启失效后调 `settled`。
- **永不转交。** 工具/命令审批、权限档位变更、派活确认、团队配置、`rule` 确认、多题/多选/自由文本输入及含凭据提问永远只留在 Latch 内处理。

## 聊天室

多 Agent 聊天室（`apps/host/src/agent-rooms.ts`、`routes/agent-rooms.ts`）状态原子保存在 `agents/rooms/<roomId>.json`（`0700` 目录、`0600` strict 文件），全部接口强制 `dataScope: 'all'` 及 `view`/`run`（原生连接另需有效正文窗口）。

- **独立 `roomOf` 支线会话与按需建工作树。** 每位本机成员经 `roomMemberStart` 派生带不可伪造 `TaskSummary.roomOf: { roomId, agentId }` 与 `agentPrivate: true` 的独立支线会话，绝不占用个人 Agent 的 1:1 主对话，也不进 Code 侧栏、看板或全局搜索；按 `lastSeenMessageId` 仅投递增量同伴消息并跳过自身回复。开启 `worktree: true` 时默认先以零开销只读轻量会话启动（Standard 收敛为 `plan` 档），仅当成员输出非代码块内的 `[[LATCH_ENTER_WORKTREE]]` 或调用 R0 工具 `enter_worktree` 时，Host 才回收轻量会话、按成员完整档位建立单仓或多仓独立工作树组并带上下文续跑。删房、移出成员、切项目或换引擎时自动取消并清理孤儿支线与空白工作树。
- **启动中停止。** 本机成员在派发新会话、接续旧会话或升级工作树前复核本轮是否仍有效。停止时先撤下该成员的活动标记，尚未交给驱动的请求不得继续派发。驱动已接收但会话编号尚未返回时，在聊天室写入队列外等待启动与孤立会话回收，再向调用方确认。复用旧会话时只补停与原请求和当前运行编号都相符的回合，保留会话历史。补停后仍在运行则返回冲突，允许再次停止。其他成员可继续工作。
- **寻址、沉默、分层通知与三道护栏。** 人直接点名的成员同时回应，后续按成员实际 `@` 接力。指定顺序时按计划接力。无补充时回复 `[[LATCH_NO_REPLY]]` 归还名额，不再交接。自动接力遇到忙碌成员时暂存，期间有人发言、停止或移出即作废。默认回应与待答问题的 `answer` 不打断成员，开始前重核设备权限与正文窗口。答复独立排队，答复与后续接力限原项目、原受众中的本机成员，保留原摘录限制，不代替审批。通知中心屏蔽所有 `roomOf` 支线的孤立完成/失败提醒，仅透出本机支线阻塞用户的实时审批与提问（目标端派生的 `remote:` `roomOf` 支线不发孤立通知），并由房间级状态机按 `notifications`（`all` / `mentions` / `mute`）输出即时 `@用户`（`room-mention`，`roomMessageMentionsUser` 跳过代码围栏、邮箱与更长成员名）、整轮完成（`room-ready`，仅 `all` 且末条未触发 `@用户`）、接力上限（`room-limit`）与房间级未读失败（`err:room:…`）；`POST /agent-rooms/:id/attend`（支持 `{ opened, messageIds, upToMessageId }`）写入 `seenFailureIds` 与 `seenNotificationIds` 跨设备消除提醒，但不自动解除 `pausedReason: 'error'`。三道护栏：① 自动接力达上限（默认 6 轮，可设 1–12 轮）即置 `pausedReason: 'relay-limit'` 暂停；② R2 审批与提问在房内行内拦截；③ Git 提交、推送与合并仍仅由人手动触发。
- **跨电脑成员零直连代理派发。** 严守「其他电脑互不相通」：本机 Host 绝不连接其他电脑、不持远端凭据。命中 `workComputer` 成员时，本机 Host 仅先写 `agent.room.posted` 审计并落盘 `status: 'prepared'` 回执，在内部 `remoteDispatch` 冻结脱敏外发正文（≤ 4000 字，剥离会话引用、拒已知凭据）与 `syncReply` 标志（关闭聊天室 `syncRemoteReplies` 立即永久吊销旧投递同步权）。由桌面端主进程（`apps/desktop/src/room-delegations.cjs`）经目标电脑自己的认证代理调用远端 `POST /agent-deliveries?receipt=reference`（支持 `agentDeliveryRoom` 时传 `room: { id, title }` 在目标机独立 `roomOf` 支线执行），再经仅限本机 `host.sock` 的 `/agent-rooms/:id/messages/:msgId/remote(/live)` 回写进度、取消（`cancel`）以及已完成且双 ID 核验通过的脱敏最终回复（≤ 12,000 字，作为 `outsideContent: true` 呈现；若触发本机/远端 `@` 接力，在同一聊天室锁内原子核扣 `relayLimit`）。
- **代码会话只读打通与聊天室文件。** `list_project_sessions` 与 `inspect_code_session`（R0，结果全脱敏，记 `agent.chat.code-session-inspected` 并标 `outsideContent`）仅开放给个人主对话人类直发回合、聊天室本机成员人类触发回合，以及显式开启 `canReadProjectSessionsExternally` 后的外部插件回合（后者强制 `externalClamped: true` 仅回状态、分支、改动文件计数与简短摘要，禁透源码与路径细节）。聊天室文件列表只列绑定 `roomId` 的附件原件与按需核验的生成文件，每次预览与下载独立复核权限。

## 插件设置与托管服务

- **插件设置（`plugin-settings/`）。** `secret` 字段值只存于 `0600` `secrets.json`，不回任何设备、不进快照/SSE/导出包/审计/日志，设置期间（≥ 8 字符）自动注册进 `redactKnownSecrets`。修改或清除 `secret` 与 `path` 字段强制 `host.sock`（`requireLocal`）；普通字段允许远程 `admin` 修改。写前记 `plugin.settings.changed`（仅含计数与布尔标记，仅清除操作容忍审计失败）。设置按插件 ID 与安装身份隔离，卸载资产时一并清除。
- **插件托管服务（`plugin-services/`）。** 仅用 Host 自身 `process.execPath`（`shell: false`、关闭 stdin、独立进程组）运行随包应用时经 `plugin.package.apply` 确认过执行摘要的 `.mjs`，不执行 PATH 或外部任意程序。环境仅含 `serverEnvironment` 基础变量、独立 `0700` 家目录 `HOME` 与非保留名 `env`；秘密仅通过每次运行专属 `0700` 临时目录内的 `0600` `{secretFile:…}` 传递（进程退出即删，禁止 `{setting:…}` 引用秘密）。
- **服务令牌（`lst1.`）与生命线管道。** 声明 `{tokenFile}` 的服务每次启动签发 32 字节随机 `lst1.` 令牌写入运行目录 `0600` 文件；Host 调用该插件关联模型服务时自动以当前端口对应的 `lst1.` 替代保存密钥，绝不发往其他端口。回环端口首次选定后持久化在 strict `ports.json`（被占时退避重试约 15 秒后报 `port-in-use`，仅限本机 `host.sock` 手动换端口并记 `plugin.service.port-changed`）。启动前必写 `plugin.service.started`（失败不启动）；进程 3 号 FD 绑定 Host 单向持有的生命线管道并通过 `--import=data:…`（`SERVICE_LIFELINE`）监听，Host 崩溃或被 SIGKILL 时管道断开即自动向自身进程组发 SIGTERM → 2 秒后 SIGKILL 防止孤儿驻留。最近 200 行输出仅驻内存脱敏保存，限 `admin` + `all` 读取。

## 客户端

- **失权即卸载。** 设置分区失去权限或请求收到 401/403 时立即卸载受保护内容，晚到异步模块不挂载旧分区；Host、设备、权限或 `dataScope` 变更即清空设置内存态，旧服务列表未完成新读回前禁止改地址、协议或密钥。
- **工作区恢复与分叉安全。** 失效项目恢复不静默退回其他项目或借 `default` 绕过失效目录；结果未知的提交恢复原请求体与原 `requestId`，不蜕变为新分叉，且原工具参数不进入分叉种子。
- **移动端锁定保护。** iPhone 在原生正文窗口外（含离线列表）不展示 Agent 名称、角色、记忆与定时，且不隐式触发 Face ID。
