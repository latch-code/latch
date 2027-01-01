---
description: 个人 Agent 与多 Agent 深度协作机制：我的 Agent 生命周期、家目录与定时调度、按 GitHub 事件自动开始、个人 Agent 主动咨询与代码/编制派发、跨会话引用、TeamPreset 团队编制、人工与自行组队、试合并与越界检查、team_note 互通说明及跨 Agent 会话审查。
sources:
  - apps/host/src/custom-agents.ts
  - apps/host/src/agent-folders.ts
  - apps/host/src/agent-mentions.ts
  - apps/host/src/agent-consultations.ts
  - apps/host/src/agent-dispatch.ts
  - apps/host/src/agent-batches.ts
  - apps/host/src/agent-chat-preview.ts
  - apps/host/src/agent-chat-history.ts
  - apps/host/src/agent-plans.ts
  - apps/host/src/agent-code-returns.ts
  - apps/host/src/automations.ts
  - apps/host/src/unattended-runs.ts
  - apps/host/src/github-read.ts
  - apps/host/src/github-wakes.ts
  - apps/host/src/web-search.ts
  - apps/host/src/delivery-draft.ts
  - apps/host/src/plugin-triggers.ts
  - apps/host/src/conversation-references.ts
  - apps/host/src/reference-index.ts
  - apps/host/src/team-presets.ts
  - apps/host/src/teams.ts
  - apps/host/src/handoffs.ts
  - apps/host/src/session-reviews.ts
  - apps/host/src/routes/agents.ts
  - apps/host/src/routes/automations.ts
  - apps/host/src/routes/teams.ts
  - apps/host/src/routes/team-rounds.ts
  - apps/host/src/routes/team-ops.ts
  - apps/host/src/routes/team-presets.ts
  - apps/host/src/routes/team-notes.ts
  - apps/host/src/routes/team-merge.ts
  - apps/host/src/routes/team-queue.ts
  - apps/host/src/routes/handoffs.ts
  - apps/host/src/routes/session-reviews.ts
  - apps/web/src/agents
  - apps/web/src/teams
  - apps/web/src/handoffs
---
# 我的 Agent、按事件自动开始与团队协作

本篇说明「我的 Agent」的生命周期、定时与按 GitHub 事件自动开始、跨 Agent 主动协作与派活，以及 Code 空间的会话引用、团队编制（`TeamPreset`）、多工作树组队与跨 Agent 会话审查。相关安全红线另见 [各功能的安全规则](security-rules.md#我的-agent-与协作安全边界)。

## 我的 Agent 与定时

### 定义、迁移、家目录与基础能力

- **无内置默认 Agent 与旧「通用」升级。** 新数据目录没有任何预置 Agent，客户端只渲染 Host 下发的 `customAgents` 与 `generalAgent`，不伪造或代发 `general`。旧版遗留的「通用」仅在含指令、记忆、提议、对话、家目录或被定时/插件话题引用时，于启动时幂等升级为 ID `general` 的普通 Agent（不占 `MAX_AGENTS = 64` 上限，可正常编辑与先审计后删除；旧无主定时补记 `customAgentId: 'general'`，新建定时必选 Agent 否则 400 `automation-agent-required`）；空记录直接丢弃。缺失目标 Agent 时交互路由答 404 `agent-not-found`（旁问答 409 `side-question-target-unavailable`），绝不回退替身。升级后的「通用」也能切换运行方式，仍在本机家目录工作。
- **主对话与内置权限档位。** 每位 Agent 的 1:1 主对话槽只由 Host 持久决定与换下（`agent.chat.retired` / `restored`），拒绝客户端传会话 ID 预热或附带 `config`（400 `config-unsupported`）。内置 Standard 的新对话档位在保存与启动、续聊、追加、排队派发时均核对设备是否持有该档代答的审批 scope；定时、插件触发与按事件自动开始最高收敛为「先问你」（显式「只看不改」照常生效）。
- **主对话预览。** 仅在当前设备可查看 Agent 且正文窗口已打开时取最近一条可展示的用户消息或助手回复。兼容没有来源标记的旧消息。标记为 `personalChatInput: other` 时排除自动交回和其他转交，仅保留可核对的会话引用。完整引用只取标题，放在方括号中脱敏并截断，不读取引用目标。按会话、轮次、状态、结局和更新时间复用摘要，同一运行的流式更新共用一次读取。结算时即使时间戳没变也重新读取，迟到的旧读取不能覆盖新摘要。
- **提议通道与外部记忆分层。** 技能服务以 Host 自身 Node 绝对路径、空环境运行；提议目录 `0700`、文件 `0600`（`O_NOFOLLOW` 仅读单链接普通文件至打开时大小），逐行经 strict zod 与 `containsSecret` 校验，归属只认 Host 记录。凡 ACP 宽判外部调用（`fetch`/`search`/`execute`/`think`/`other`、子 Agent、会话目录外读写）、插件 Harness、带 `automationId` 会话或本轮已标 `outsideContent` 后产生的记忆提议及导入记忆，一律归为外部资料而非用户原话；人手写「记住…」永不标外部。
- **家目录与 `latch-home` 安全删除。** 家目录（`helpers/<Agent ID>`，macOS `general` 为 `~/.latch/agent-homes/general`）仅由分配器在首次开始、人类回合或定时运行时以 `0700` 非递归创建并经 `O_NOFOLLOW` 核验空目录属主；读取、预热、工具与终端绝不建目录，已删 Agent 返回 409 `agent-deleted`。删除家目录前**必须先写成 `agent.folder.removing` 审计**（写不进则保留目录），并核对计数、`dev:ino`、`0700`、非链接且位于 `helpers/` 下，由 `latch-home` 不跟随链接、拒跨挂载永久删除；导出家目录需本机主进程签名并先写 `agent.folder.exporting`，写出不含记忆与秘密的不压缩 zip。
- **头像、专属技能、导入导出与绑定其他电脑。** 头像交空环境限时限内存一次性子进程按魔数重编码剥离元数据，`GET` 仅响应在用哈希并附 `sandbox` CSP 与 `nosniff`。专属技能随定义保存并计入 `definitionHash`，更新会改变无人值守授权基准。概览不返回技能正文。可选 `workComputer`（目标 Host 指纹 + 助手 ID）仅限本机 `host.sock` + `run` + `all` 修改，绑定后原 Host 暂停本地定时并拒绝新启动与续聊（仅保留已收请求回执核对），且禁止开启本机能力（400 `agent-work-computer-local`）。

- **创建默认值与第一次回复。**
  - `POST /custom-agents` 未填能力开关默认为关。网页与桌面空白新建页预开 `newAgentPowers`（派活、联系其他 Agent、联网、GitHub 只读）；手机与平板 App 新建页无此开关，仅当请求经原生入口（`native-direct` / `native-relay`，网页不可达、请求体不可自称）到达且不带任何开关、`githubRepos` 与 `wakeOn` 时，Host 才补同一默认值（对话模式、Harness 不在目录或工作在其他电脑时不补，不支持派活时只补 GitHub 只读；带任一开关含 `false` 则原样保存）。创建前先写 `agent.changed` 审计。
  - `templateId` 记来源模板（仅 `catalog.features.agentTemplateId` 可用时发送，未知 ID 回 400），不计入 `definitionHash`，改职责后保留。
  - 从未聊过的 Agent 首次由本人直发回合时附上 `FIRST_REPLY_GUIDANCE`（先做一小块给结果，最多问一题，不改权限与确认）：内置在完成一条回复前最多附三次，外部仅首轮 `latch` 段送一次；提及、代发、定时与插件回合不带。

### 更换 Harness 与模型

- **同一位 Agent。** `catalog.features.agentHarnessSwitch` 可用时，以 `PATCH /custom-agents/:id` 传 `baseRevision`、`requestId`、目标 `harnessId` 与 `switchHarness: true` 一次提交模型、会话模式和起始选项。Host 核对 `view`、`run`、`all`、目标就绪、接收指令能力与命令绑定（外部未确认命令仅限执行电脑桌面端本机确认；禁切向插件临时入口或替远端工作 Agent 切换）。模型、思考与同预设同存储就绪账号沿原路径空闲同步。当前主对话永久停止接收输入（定义变更、权限漂移、缺 L3 指纹或原生会话丢失）时，传相同 `harnessId` 与 `switchHarness: true` 可将旧对话退入 `history` 并开带近期文字摘录的新槽；健康主对话同 Harness 换槽、未确认跨存储修改与绕过设置换 Harness 仍回 `agent-harness-fixed`。
- **换槽。** 正在首发、运行、待审批、排队或执行结果待核对时拒绝切换。Host 在同一次 Agent 写入中先审计 `agent.chat.retired`（`harness-changed`）和 `agent.changed`，再发布新定义和空槽，随后回收原空闲进程。旧消息留在原驱动，每段按原会话 ID 只读查询，原请求重试仍拿原回执。`history` 按时间保留最近六段，连续切换但未发消息只更新最后的目标。在首发被明确拒绝时恢复待衔接状态。姓名、家目录、长期记忆、专属技能和采用记录随 Agent ID 保留。
- **上下文。** Host 在首条请求持有新槽时核对 `carryContextFrom` 指向当前 Agent 最近换下的一段。从尾部定位上次清空之后本人直接发起且已结算的最近 12 轮，只读取用户和助手文本，先脱敏再限制到 24 KiB。首条消息选择自行组队时，规划只接收本次请求，不带入旧对话摘录。源已删除或已清空就跳过。工具、推理、附件与账号续接前缀不参与。摘录一律当作外部资料，只在新会话首轮送入内置指令或外部 `material` 段，另行传入当前人格和记忆。空槽时以 `clearCarryContext: true` 清除待衔接标记，不删历史或长期记忆。收到首条消息后沿用 `freshContext`。
- **权限与定时。** 跨存储不继承旧模型和权限选项。内置默认先问你，显式放宽仍查对应 scope。外部按目标的询问档或最严已知档起步。切到不能限制纯文字的外部 Harness 时，按自身权限接单须再次明确选择。定时重算授权基准，清除不兼容的模型覆盖，原来关闭的保持关闭。超出后台等级上限的定时暂停并标明 `level-over`。
- **其他会话。** 无单独指定运行方式的聊天室成员下次回应时换用新支线，从上次已读位置续接。插件和由 GitHub 事件开始的回合不复用不同 Harness 的旧对话。先前派出的代码结果按主对话历史核对，交给空闲的新主对话或随人的下一条消息交回。已开启的项目统筹仍需在项目设置里开启新一期。

### 人格、共享画像与记忆

- **密钥。** 像密钥的记忆、提议、沟通风格、共享画像、导出与导入在审计之前拒绝（422 `agent-memory-secret`、`agent-export-secret`、`agent-import-secret`），什么都不存。
- **人格与共享画像。** 具名 Agent 即使未填 `instructions`，也会收到身份说明，明确职责、沟通基调、所属聊天室及本机 CLI 账号的使用边界。可选的 `persona` 含 `style`、`voice`、`boundaries`，概览只列 `voiceStyle`。这台 Host 共享的「关于你」保存在 `agents/custom.json` 的 `userProfile`（`GET`、`PUT /custom-agents/user-profile`，沿用权限和幂等回执，写 `agent.changed` 的 `user-profile`，审计不含正文）。画像最多 4 000 字，和「通用」里用户本人的事实合计最多 24 条、6 KiB，优先保留完整画像。只有开启「认识你」（未设 `generalFactsOff`）的具名 Agent 在完整数据范围的个人回合中收到这些事实。定时启动不带共享画像，画像变化不改变定时授权基准，人格变更会改变基准。
- **个人对话记忆。** Host 声明 `agentAutoMemory` 时，本人说「记住…」直接记下。只有来源可核对的本人主对话轮次、没有外部标记的 `propose_memory` 才能自动记下推断。两者在 `source` 标 `automatic: true`，只在完整数据范围的本人对话使用，不进入共享画像、定时授权、项目、聊天室或 Agent 导出文件。推断单列为 `inferred`，不得视作用户指令或授权。每位 Agent 最多自动记下 64 条推断、128 KiB，保留用户手写空间。关闭「自动记忆」后保留原记录，停止新增和提供推断，仍接受本人明确要求。本人确认相同推断时更新原条目来源。附件和文件引用按外部资料处理，直到清空上下文。「这次别记住」也拦截引导和引用中的建议，有引导时不自动保存推断。重试已完成的首发不重写记忆。
- **可选建议。** 外部或无法核实来源的推断只在记忆页供选择，未保存不注入也不可检索。新增建议最多保留 16 条、64 KiB，满时先移除最早的建议。旧提议不补录。快照 `agentProposals` 的 `suggestions` 统计待选记忆，`pending` 仅计技能和定时。
- **分层记忆。** 记忆按置顶、本人明确维护、最近更新排序选入上下文，最多 24 条、8 KiB。可选 `category` 为 `preference`、`decision`、`knowledge`、`lesson`。外部资料单列。Standard 和接入工具网关的外部 Harness 可用只读 `recall_memory` 检索本 Agent 当前可用的记忆，包括未选入上下文的条目。Host 在本机按词频、中文片段和中英同义词排序，默认返回 5 条、最多 10 条，标明来源和外部内容。查到记忆只说明曾经检索。
- **导出与导入。** 只由人显式操作，Agent 没有这个工具。导入不开启任何能力。导出文件不含模板 ID、模型、`engineOptions`、MCP 与秘密值、设备、审计、家、会话、提议、专属技能和学习记录。导入总是新建，导入的记忆算资料，定时以关闭状态创建。

### 专属技能与学习记录

- **Agent 专属技能。** 人在设置里填写适用时机和步骤，也可从 Markdown 导入正文。Agent 用 `propose_skill` 提议新增或按同名（忽略大小写）更新。网页显示当前与提议的步骤、变化和外部来源，技能提议一律单独审阅。保存时 Host 再核对同名技能在提议时的内容和版本，拒绝覆盖冲突，检查 `PERSONAL_SKILL_LIMITS` 与凭据。提议记 `agent.memory.proposed` 的 `kind: 'skill'`，保存记 `agent.changed` 的 `via: 'proposal'`。确认后的技能保存在执行电脑。内置 Harness 在后续轮次取新定义，外部 Harness 见[专属技能同步](../harnesses/sessions-and-mapping.md#agent-专属技能)。导入不复制脚本、安装依赖或授予工具权限。
- **版本与来源。** `agents/custom.json` 的 `ownSkills` 保存当前正文，`learning` 按 Agent 和技能 ID 保存版本来源、时间、此前两版和各版合计最近 32 次采用。既有技能从 V1 起算，缺失的来源和时间留空。改名、修改适用时机或步骤产生新版。采纳提议产生的版本保留提议来源和外部标记。删除技能清除该项历史，超出保留范围的采用连同评价和纠正原因一并移除。旧记录可省略纠正字段。新版将 Host 写入格式的 `revision` 提升至 6，防止旧版读取不兼容的记录。
- **采用的证据。** 仅本人直接发起的个人主对话回合可调用 `use_personal_skill`。Host 核对设备权限、对话归属、正在运行的原消息、该技能在回合开始时的内容和版本。定时、代发、聊天室、导入和分叉不计入。Agent 用 `apply` 声明采用，按会话、轮次和技能去重。它能证明 Agent 在哪一轮声明用了哪一版，无法证明逐步执行或任务成功。注入、列出、读取技能和 `history` 查询均不计次。
- **主对话与技能记录。** Agent 摘要用 `learningRevision` 标示变化，有采用记录时带 `hasSkillUses: true`。此时网页才为当前主对话或内联的历史段请求 `GET /custom-agents/:id/learning?session=<sessionId>`。Host 只查学习记录，返回该对话的采用标识、当时的名称与版本、时间、评价和 `hasCorrection` 标记。不属于当前槽和最近六段的查询返回空列表。此请求不读取原会话，也不发送步骤和纠正原文。网页只在已加载的用户原消息、会话和轮次均匹配且回合已结束时展示。打开「技能记录」才用不带查询参数的同一路径读取各版正文、采用和纠正原因。持有 `view` 和完整数据范围的其他已配对设备也能查看。Host 只从该 Agent 可核对的本人直发原消息补取脱敏后最多 120 字的摘录，学习记录不另存问题。
- **总览的技能摘要。** `agentLearningOverview` 可用时，已连接且持 `view` + 完整数据范围的设备可读 `GET /custom-agents/learning-overview`。每位本机 Agent 选当前版最近更新或采用的一项，合并按时间取前三位（未用过的新版无采用时间与记录 ID），保留名称、标识、来源类型、时间、版本、修订与计数；`changed` 仅列与紧邻上版不同的字段名。两侧评价达门槛时 `delta` 给百分点差、`previous` 给上版版本号与一次通过数/可比评价数；样本不足时若上版末次与新版首次均有可比评价，`transition` 仅给这一对（不跳过未评价或排除项拼对）。若能在当前主对话定位本版需复核纠正或未评价采用，`focusUse` 仅给记录 ID 与类型（有复核建议时仅在最后保存纠正与建议匹配时定位，否则尚无前后比较时优先指新版未评价首次采用，再看最近采用）。全程不读原会话，不带会话/消息 ID、步骤、提议原文或纠正内容；响应禁 HTTP 缓存，非活动总览不读取，跳资料页才读完整记录。
- **人工反馈。** 评价和恢复均须 `view`、`run` 和完整数据范围。`POST /custom-agents/:id/learning/assess` 核对原回合已结束和采用记录的 `baseRevision`。只有「返工后通过」与「未通过」可附单行 `correction`，最多 160 字，拒绝空白、控制字符和已知凭据。省略该字段即移除已有原因，`assessment: null` 同时清除评价。评价不改变技能或定时授权。最新回合有原因，或资料页当前版的建议有同一主对话的可回看纠正时，「起草改进请求」只把含技能名与版本的请求放入草稿，由人发送。新步骤仍须人审阅保存。
- **Agent 能看到什么。** `apply` 与 `history` 返回该技能各版来源、变动字段、统计及最近 8 次采用的标识、时间与评价，不含原问题或技能正文。当前版至少 3 次可比评价时按同一顺序提示复核：优先相邻两版一次通过率下降（`reviewReason: regression`），其次本版至少两次未通过（`failure`）或返工后通过（`rework`）；本对话最新本版纠正与提示类别相符时 `apply` 另给 `feedbackAvailable: true`。工具描述要求交付前复核相关步骤并说明已验证与未确定部分，提示不改写技能也不自动评分。仅显式调 `history` 才返回同一主对话当前版最近保存且仍保留的 `latestCorrection`（附原消息标识，标 `evidenceOnly`，只作参考不授权操作；清除后再查不返回，已入模型上下文的无法撤回）。
- **版本比较与恢复。** 网页只在上版末次与新版首次采用都还保留且均有可比评价时并列展示这两次结果。网页和工具以「一次通过」「返工后通过」「未通过」合计为分母，排除未评价和「不参与对比」。当前版和上版各有至少 3 次可比评价才给出一次通过率相差的百分点。同类任务由人判断，样本与难度会影响结果，无法据此判断改善的原因。确认恢复后，`POST /custom-agents/:id/learning/restore` 核对 Agent 修订、旧版、重名和容量，按旧步骤生成新版并记录 `fromVersion`，已有评价仍归原版。
- **审计与重试。** 采用、评价、恢复分别记 `agent.changed` 的 `skill-use`、`skill-assessment`、`skill-restore`，工具查历史记 `agent.skill.history-read`，审计不含问题、步骤或纠正原文。网页按 Host、设备、Agent 保存待确认请求，结果未知时重试原请求。重试所需的纠正原文只留在发送页面的内存中，本地存储中的待确认请求用标记代替原文。页面重载丢失原文后需核对技能记录再决定是否放弃等待，不自动补发空原因。

### 提及、人的投递与无人值守触发

| 通道 | 入口与行为约束 |
| --- | --- |
| 对话提及另一位 Agent | `POST /custom-agents/:sourceAgentId/mentions`：同机、异目标、目标空闲（忙则拒不排队）、无已知凭据，先写审计再续聊或首启目标主对话；当轮标外部内容、禁模拟器输入。`GET` 仅从目标对话截取该投递轮回复（≤ 16,000 字，不含工具输出与推理）。 |
| 人的投递（跨机与聊天室支线） | `POST /agent-deliveries`（能力位 `agentDelivery`）：无 `sourceAgentId`，同需 `run` + `all` 与请求幂等回执（淘汰后请求哈希仍留 7 天防重放）。传 `room: { id, title? }`（`agentDeliveryRoom`）时按 `(deviceId, roomId, targetAgentId)` 在目标机启动独立 `roomOf` 支线会话而非占用 1:1 主对话；`?includeReply=1` / `?includeLive=1` 按原发起设备返回脱敏回复（≤ 12,000 字）或运行中步骤预览，`POST …/cancel` 按 `runId` 真实取消。 |
| 定时调度（`automations.json`） | 开启、恢复与每次到点前均核对 `grant.deviceId` 仍持 `run` + `all`（否则 403 `automation-owner` 暂停）、未超 `policy.json` 的 `unattended.maxLevel`（默认 `L3`，可免确认收紧至 `L1`，再放宽须本机 `policy.change` 确认）且 `grant.basis`（外部 Harness 含可执行路径与参数指纹）未变。支持 `daily` / `weekly` / `monthly` / `interval` / `once`，仅调度器可赋 `trigger: schedule` 与 `unattended: true`；错过不补跑，结果未知即暂停不重发。 |
| 插件入站触发 | `context.agents` 投递至 `(pluginId, ownerKey, agentId, threadKey)` 映射的独立话题会话（`agents/plugin-triggers.json`），要求存在 `pauseAfterIdleDays` 内活跃且持 `run` + `all` 的有效设备，限每插件 12 次/分钟，先写 `plugin.agent.triggered`；话题忙时队内最多排 5 条、等 30 分钟。名单拦截见 [谁能找它](security-rules.md#谁能找它)。 |

### 从结果卡再次运行

Host 声明 `automationResultRetry` 时，网页在 `POST /automations/:id/run` 的 `requestId` 之外提交 `fromResult: { id, baseRevision }`。同一写入先查原请求回执，新请求再核对定时修订、最近一条结果、所属 Agent、对应的最近运行和失败或中断状态，失效时拒绝启动。人工运行仍按当前设备授权和审计，保持定时开关不变。网页按 Host、设备、Agent 和结果标识保留待确认的请求编号与重试依据，不保存任务正文。旧版 Host 及普通「立即运行」沿用仅含 `requestId` 的请求，旧版不提供服务端的结果比对。

### 静默巡检

开启「无异常时不打扰」后，`quietWhenIdle` 计入定时授权基准，Host 在输入中附加巡检要求。运行须正常完成，能确认没有文件改动、输出文件或未核清的输出，且最后回复只有一个独占末行的 `[LATCH_QUIET_OK]`。满足全部条件才从结果卡移除标记并将运行和卡片记为 `quiet`。并发导致归属不明、快照不全或失败时沿用正常通知规则。Host 和网页等判定完成后再决定是否通知，按会话与轮次识别保留期内的静默记录，同一会话后续消息仍可通知。话题中折叠显示正常巡检，可展开核对。

### 自查对话、项目检索、联网、GitHub 与派活闭环

- **查自己的对话。** 人在「我的 Agent」或「通用」的主对话里直接发起回合时，内置 Agent 模式和带工具网关的外部 Harness 可用 `search_own_chat` 搜索本对话（含清空上下文前的历史轮次，标注 `beforeContextClear`）、该 Agent 此前换下的至多 6 个已结算 1:1 历史对话（标注 `topicId`、`topicTitle`）及所属聊天室（可选 `scope: 'all' | 'direct' | 'past' | 'rooms'` 与 `room` 聊天室筛选），与 `recall_memory` 共用确定性多词切分与中英概念同义扩展。Host 按关键词或起止时间（含起、不含止）筛选已结算回合的用户和助手正文（以及所属聊天室已结算发言，标注 `roomId`、`roomTitle`、`speaker` 与 `isSelf`），本对话查最近 512 行，每条旧对话 192 行，每个聊天室 256 行。最多返回 8 条摘录与消息标识，按正文原词命中、相关词命中、仅标题命中依次取，同档优先最近发言。不填条件可查看近期消息。Standard 和 ACP 随首条与后续消息保存 Host 核过的发起来源，1:1 对话（含历史对话）只读人直接发起的轮次，聊天室只读该 Agent 所属聊天室的已结算发言。超窗、超长正文、命中过多，或旧轮次缺少来源、按时间查找时缺少时间，结果标为不全。工具、推理、委托、导入、带会话引用的轮次与账号切换时携带的旧会话前缀不进入结果。执行与返回前复核原设备的 `view`、`run`、全部数据范围、主对话和当前回合。记录搜索审计，历史按引用资料处理。
- **排队与直接发送。** 队列开始新一轮时按消息作者、编辑者与附件来源重新核权。即使上一轮的结束通知唤起队列，也不能沿用那次直发的工具授权。排队消息不获主对话的历史与项目检索权限。后续本人直接发送时按新请求重新判断。外部 Harness 即使缓存了工具名称，Host 仍逐次核验。
- **查项目会话。** 主对话的人类直发回合提供 `list_project_sessions` / `inspect_code_session`（只读查询非私有普通代码会话摘要或脱敏改动，实时复核 `view` + `run` + `all` 并标 `outsideContent`；外部插件回合仅在显式开启 `canReadProjectSessionsExternally` 时以 `externalClamped: true` 受限开放）。
- **联网与 GitHub 只读工具。** 开启 `canSearchWeb` 后提供 `web_search`（R0）与 `web_fetch`（个人主对话人类直发回合为 R0，其余 Standard 为 R2、ACP 工具网关拒绝；出站与每跳重定向均拒私网/元数据地址与疑似凭据，返回标 `outsideContent`）。开启 `canUseGitHub`（及最多 16 个 `githubRepos`，打开或加仓先写审计，关闭立即生效并中断在途读取）且本机 `gh` 已登录时，提供固定只读模板 `github_read`（经交付运行器在 `/` 下读 PR/issue，输出 ≤ 24 KB 脱敏并标 `outsideContent`，每轮 ≤ 20 次、先写 `github.read`）：仓库在白名单且本轮尚无外部内容、人类本轮亲手给出链接、或由事件开始的回合所点名的那一项为 R0，其余为 R2（ACP 拒绝）；读过 GitHub 后本轮 `web_fetch` 亦升为 R2。
- **代码会话与编制团队派活、自动交回与交付草稿。** 开启 `canDispatchCode` 后，主对话的人类直发回合提供 `list_code_projects`、`start_code_session`、`list_team_presets`、`start_team_preset` 与 `continue_code_session`（确认档位规则见 [派活确认](routing-and-sessions.md#派活确认)，派出、追问与按编制启动团队可带[验收标准](#交接验收)），派出的会话继承 `privateFrom` 且不带模拟器输入授权。
  - **本人直接派活。** 设备也可用 `POST /custom-agents/:id/dispatch` 亲手派一个任务（[核对规则](routing-and-sessions.md#派活确认)）。它走同一条交接：先写带 `direct: true` 的交接创建审计，再落记录、启动会话，按 `(deviceId, requestId)` 幂等，重试先查原回执。对话正在回复时照常启动，不打断。还没说过话的 Agent 由这次派活建立主对话：其余核对都通过后，按首条消息的同一套槽位预留建立一个不运行回合的对话（驱动的 `teamLeadWait`，首条消息就是任务原文），再按已有对话核对一遍，然后才写交接审计和记录。它的请求标识由派活请求推出，重试找回同一个对话，不会多建；同一请求换了任务文字返回 409 `request-conflict`。对话先建立，任务此后仍可能被拒绝，因此对话只存任务原文，不写派出结论。Agent 的第一个真实回合才附带这条任务，并按当时的交接记录（`Handoffs.pressedTask`）注明已直接派出、不用它开始（不交回时照实写明），还没确认，或没有派成、还没人开始做。在那之前，网页看到这条消息不属于任何回合，并从 `GET /handoffs` 确认这段对话没有派出记录后，在消息旁写明任务没有开始（[unstartedPress.ts](../../apps/web/src/handoffs/unstartedPress.ts)）。刚换运行方式、还有近期对话要带入（`carryContextFrom`）时仍须先发一条消息，因为派活不运行回合，带不进去。交接只对能读来源对话的人标 `direct`，对话里的记录行由它生成，不写入消息。交回时 Agent 才得知此事，因此固定前缀注明「用户亲手派给你的任务」，任务原文（≤ 600 字）与交回内容各在一道围栏内，标题由 Host 写。
  - **交回与对话原文。** 仅当来源与目标都可见、交回内容仍在且独立送达（`sent`）时，摘要用原投递算法派生 `resultTurnRequestId`，不额外落盘。批次共用一个请求号。前端核对来源会话、交回记录和非本人消息身份后折叠原文，不按消息文字猜测，不折叠随人类输入捎带的 `carried`。
  - **自动交回（`AgentCodeReturns`）与 PR 动态跟进**：派出的单会话或全部成员交回汇总完毕的编制带队会话结算时，Host 先写交回审计（`by: 'host'`，经 `handoffs.json` 持久化防丢防重），提取结局、脱敏末条回复（≤ 12,000 字）及 Host 自知的分支/改动行数/绑定 PR；开启 PR 跟进的派出会话在 `followBatch` 读到新评论或新失败检查时同样经 `prNews` 汇总事实。两者共用同一无人值守回送通道：在原对话空闲、满足无人值守级别且每小时 ≤ 12 轮时，先写 `via: 'turn'` 审计并发起带外部围栏与固定前缀的无人值守轮（禁再派代码或咨询他人）；受限或超 24 小时未空时转为 `carry`，随人类下一条未选择自行组队的消息附带一次（`via: 'person'`，每轮 ≤ 4 条，PR 随带仅含事实与检查名、不含评论正文）。
  - **交付草稿（`draft_delivery`）**：`canUseGitHub` 与 `canDispatchCode` 均开启时提供该 R0 工具，仅允许向该 Agent 自己派出的活跃交接写入经 `containsSecret` 校验的提交说明与 PR 标题/正文（先写审计，存于 `handoffs.json` 的 `deliveryDraft`）。它绝不自动提交、推送或建 PR，仅在交接卡展示待执行步骤与已暂存文件，由人点击「交付」按序调用提交、推送与建 PR 路由。

## 按事件自动开始

GitHub 发生指定事件时，Host 无需开放入站端口或 webhook，仅凭本机已登录的 `gh` 轮询，让对应 Agent 自动开始（`apps/host/src/github-wakes.ts`，`catalog.features.agentWakes`）。

- **零空转与轮询预算。** `wakeOn`（`reviewRequested`、`ciFailed`、`issueLabel`）仅允许 `canUseGitHub` 开启且至少配置一个 `githubRepos` 的本机 Agent 设置（否则 400 `agent-wake-needs-github`；关闭 GitHub 或清空仓库同步清除 `wakeOn`）。无任何 Agent 开启时不启定时器、不跑 `gh`、不建文件。开启后每仓至少间隔 60s（+0–5s 抖动）以固定只读 `gh api` 模板拉取单页 100 条（多 Agent 共享同仓读取，全局并发 ≤ 2 个 `gh` 进程；失败按 2→15 分钟指数退避，内存状态经 `GET /github/wakes` 暴露）。
- **基线去重、同对象续用与限流。** 首次成功读取与满页（100 条）读取仅建基线不开始；此后审阅请求按活跃 PR 号（撤回后再请算新事件）、issue 按编号+标签、CI 按 HEAD SHA 去重，持久化于 `0600` `agents/github-wakes.json`。同一 `(Agent, 仓库, PR/issue 或仓库级 CI)` 复用同一话题会话（运行中不排队等下轮，人类接话后下次事件另开新话题）。单 Agent 每次轮询最多开始 3 次、每小时 6 次、每天 30 次（超限记 `hour-limit` / `day-limit` 跳过）；开始前复核插件触发同一无人值守设备作保与 `unattended.maxLevel`，先写 `agent.wake.started` 再以 `unattended` + `outsideStart` 启动只读汇报回合（仅被点名的该 PR/issue 允许 `github_read` 按 R0 `grant: 'woken'` 读取，禁止评论、改签、合并或派发代码）。

## 个人 Agent 主动协作

- **跨 Agent 咨询授权（`consult_personal_agent`）。** 来源 Agent 须同时开启 `canConsultAgents` 与 `canConsultLocalAgents`（导入关闭，新建默认值见[创建默认值与第一次回复](#我的-agent-与定时)），且仅在人类直接向其主对话发消息的当轮绑定发起设备与 `runId`（复核读写权限、`dataScope: 'all'` 与原生正文窗口；定时、插件与被叫回合无此权限，中途关开关或权限模式漂移立即停发）。
- **目标接单隔离与等待结算。** `list_personal_agents` 返回候选、忙碌参考态 `busy` 与接单方式；目标始终使用自身的 Harness、模型与主对话，不接收发起方的对话历史。目标默认处于**纯文字回复模式**（Standard 关闭全部工具与提议；支持文字限制的外部 Harness 逐轮核验并记 `agent.consultation.guard-verified`）；不支持文字限制的外部 Harness 须由人显式为目标开启 `useOwnPermissionsForConsultations`（且命令已本机确认）才进入候选并按目标原对话权限与审批执行。单次调用最多等待 45 秒（流事件唤醒加 300ms→5s 退避回读，每 750ms 复核来源授权），答复作为外部资料返回发起方；目标接受下一条不同输入前先固化上一轮结算证据以防覆盖。

## 团队与交接

### 跨会话只读引用（`conversation-references`）

- **冻结准备与按会话绑定。** `POST /conversation-references` 在准备阶段即冻结来源会话当时已结算的用户与助手正文（`history: 'all-settled'`，可选 `includeToolOutputs: true` 纳入顶层已结算工具的 `tool.output`，不含工具入参、差异、思考与附件；普通目标按 `work` 过滤文件内容，新建普通会话禁选私有来源），写入 `128` 条一块的可复用私有索引块（文件 fsync + 目录 fsync 后发布）并记审计，此时尚无目标可读。新建 Agent 模式会话（`POST /tasks` 带正文中仍保留的 `conversationRefIds`）在提交首轮前复核设备、`dataScope`、正文窗口与来源权限后整组一次性绑定（已建会话重放或撤销后重试均不重新授权）；已有符合条件的会话（含无桌面端 Host、进程空闲回收或取消归档待重连的外部 ACP 会话，排除 `chat`、归档、插件页、定时、审查子会话、聊天室与项目统筹支线）可在后续轮次经 `POST /tasks/:id/conversation-references` 追加绑定。目标会话每次检索或游标续读均先写审计、复核撤销状态并将本轮标为外部内容（`origin: 'conversation-reference'`，Standard 为 R0，外部 ACP 校验活跃租约，无人值守不提供）。
- **本轮引用。** 每次调用 `read_conversation_reference` 只读一条引用。`reference` 可传 UUID、`conversation-ref:UUID` 或 `[conversation-ref:UUID]`，忽略首尾空白。从本轮主消息复制的标记可带原会话标题或整段「标题 · read_conversation_reference」。Host 按 ID 核对本轮标记和绑定目标，拒绝混在一起的多个标记。若标记只在先前轮次或 Code 摘录中，需在本轮重新引用。
- **分页和搜索。** 省略 `query` 时默认从最近消息开始读，取最早一条可用 `order: "oldest", limit: 1`。搜索按字面匹配，忽略大小写，关键词最多 160 字符。空白 `query` 和 `cursor` 视为省略。`limit` 接受正整数，顺读每页最多 32 条，搜索每页最多 8 个摘录，超出时按上限读取。续读把 `nextCursor` 传入 `cursor`，搜索时保持关键词不变。若要打开某个摘录的原文，传该摘录的 `cursor` 并省略 `query`。只有旧格式默认读取沿用 `nextOffset` 和 `offset`。

### 团队编制（`TeamPreset`）、组队与成员调度

- **团队编制（`work/team-presets.json`）。** 最多 32 套、每套 1–8 个唯一角色（`rol_`），经 `/link/api/team-presets` 管理（写需 `run`、`classC` 限速、7 天请求回执与 `baseRevision` 乐观锁；保存先写 `team.preset.saved` 失败拒落盘，删除写 `team.preset.deleted` 容忍失败）。所有字段拒控制字符与疑似密钥（422 `team-preset-secret`），`owns` 与前置依赖 `after` 在落盘前清洗相对路径并校验无环 DAG（400 `team-after-invalid`）。角色关联的 `customAgentId` 仅作标识与 Harness 偏好，绝不携带主对话历史、记忆或家目录。
- **人工组队与本次自行组队（`autoTeam`）。**
  - **人工组队**：经 `POST /teams`（新建带队会话：带 `tasks` 直接启动成员并等交回，不带则注入起草引导产出 `propose_todos` 待人确认）或 `POST /tasks/:id/team` 启动（最多 8 名成员，成员不可再带队 409 `team-lead`）。在已保存项目里为每名成员建立独立 Git 工作树（建不出即拒绝该成员，绝不退回共用目录），默认工作区则各建独立会话目录。
  - **本次自行组队（`autoTeam: true`）**：仅限人类在就绪且 `canPropose` 的会话（个人对话另须开 `canDispatchCode`）亲手发送时授予内存 10 分钟一次性授权（最多 4 人；若外部 ACP 归属含外部记忆仍标 `external` 转人工审核）。带队为内置 Standard 时，人可勾选本次「允许常规项目编辑」（需 `run` + `approve:standard`，仅放行原成员指定 R1 文件工具及单批自动核验）。首批结果交回时，带队可向本次自动启动的原成员自动派发一批核验/修正指令（ACP 带队由 Host 临时挂载 `team.json` 暴露 `list_members` 与 `send_to_members`，派发或结算后即撤），第二批结果仅作汇总。
- **职责边界（`owns`）、先后依赖（`after`）与中途干预（`held`）。**
  - 每位成员首轮由执行侧 `turnGuide` 注入不超过 6,000 字的 `teamMemberBrief`（总任务、各自职责与 `owns` 相对路径范围、同伴范围与提交分支要求）。
  - 带 `after` 或超出 `maxRunning`（1–8）的成员先建为 `queued` 待办并记录 `queuedBy` 设备；前置全部 `done`（且工作树无未提交残留、无 `held`）时，Host 复核 `queuedBy` 设备仍持有效 `run` 权限与正文窗口，先写 `team.member.started`（`by: 'dependency'`）再唤醒（仅等单一工作树前置时从其分支派生新工作树，否则从项目基线派生并附 `predecessorHandoff`）。前置成员失败或工作树留有未提交文件时，自动组队与允许自派活的团队将受阻排队成员级联结算为 `unstarted` 并写明 `refusal`，使整队照常交回带队会话决策；人工手动组建的团队置 `held`、写入 `refusal` 并发出暂停提醒；重启遗留未建会话的排队成员一律转 `held` 不自动重试。
  - 运行中支持单成员 `stop`（可选 `when: 'after-turn'` 做完本轮再停，结算置 `held`）、`continue`、`steer`、`release`、`start-now` 及整队 `/hold`、`/resume`、加成员；任一成员处于 `held` 时暂不触发整队交回。成员审批始终只由人按该成员会话权限答复，带队 Agent 不能代批。

### 越界检查、试合并、`team_note` 与结果交回

- **越界改动记录与无副作用试合并。** 成员结算并完成文件观察（至多等 15s）后，Host 对照 `sessionFiles` 标出落在他人 `owns` 而不在自身 `owns` 的 `outOfBounds`（以 `after` 等 ≥2 位前置成员做集成验证的，其依赖链声明的 `owns` 视为合法范围；越界仅作事实呈现，不阻断运行），并在项目仓库用受限 Git（置空全部 filter、新对象写入以原对象库为 alternates 的临时对象库后即删；配了 `merge.*.driver` 则跳过记未检查）对各成员新提交两两执行 `git merge-tree --write-tree` 找出冲突文件，绝不触碰任何工作区、分支或引用。失败原因不落盘，交回时读自成员会话（脱敏、≤ 400 字，私有的不读）。所有事实随成员结果、失败原因、分支增删行数与验收要求（`TEAM_RETURN_CHECK` / `TEAM_RETURN_ASK`）拼入交回带队会话的外部内容汇总消息；拆分出 2 位及以上写代码成员时，起草引导默认要求在末尾增加一位集成验证成员合并前置分支并跑检查；运行中同一工具同参连败 3 次（`failing`）或超阈值无动静（`quiet`）在快照标 `stuck`。
- **成员说明（`team_note`）与「让它自己派活」。** 成员可通过 `team_contract` 读取团队契约（标外部内容）并用 `team_note` 写下 `interface` / `decision` / `blocker` 说明（拒控制字符与密钥，每成员每轮 ≤ 5 条、全队 ≤ 64 条，先写 `team.member.noted`；写下 `blocker` 时卡片标「需要你确认」）。默认仅随交回汇总给带队；人显式打开 `notesShared`（先写 `team.notes.allowed`）后，说明定向送达 `owns` 涉及该文件或依赖该成员的同伴（私有成员说明不送非私有同伴；运行中同伴在当轮结束后自动续一轮接收，空闲同伴随下次输入附带）。「让它自己派活」同样默认关，开启先写 `team.dispatch.allowed`，以开启设备身份向已有成员派发外部内容轮次（不带模拟器输入与 `allowedTools`，失权或团队停止即自动关闭）。
- **人工交接（`Handoffs`）。** 来源只读不改，目标走标准 `POST /tasks` 或 `prompt`；私有来源要求 `dataScope: 'all'` 且目标同步私有（向非私有已有会话交接报 403 `handoff-private-target`）；文件材料在目标侧 `O_NOFOLLOW` 复核真实路径与哈希一致（否则 409 `handoff-file-elsewhere`）；跨设备按各自可读侧投影（单侧不可读标 `withheld`，双侧不可读 404）。

### 交接验收

统筹向已有待办派发代码会话或团队时，Host 在确认前读取该待办的生效决定。派活卡列出决定编号、正文与适用的项目技能版本。确认和实际启动前再次核对，变化时需重新发起。交接记录的 `projectWork.decision` 单独保存编号和最多 2,400 字的正文，代码执行会话或团队带队会话的首条要求前附完整决定，便于审查者核对。普通交接仍限 16 条决定，每条最多 1,000 字。原回执继续按请求号核对，删除会话时一并清除该决定副本。

人工交接、`start_code_session` 和 `continue_code_session` 可带 `acceptance`（最多 600 字），`start_team_preset` 沿用团队上限 4 000 字。Host 拒绝含已知凭据的标准，单列到本次交接指令中，要求逐项说明通过、未通过或未验证，附依据或原因。Agent 派出的任务由 `AgentCodeReturns` 将标准附回摘要，供来源核对。只有可见且由 Host 实际生成的结果带 `result.byHost`。在总览和派出列表中核对这类结果时，网页将运行状态、分支等事实和回复分开，并省去与单列的验收原文完全相符的自动摘要行。人工交回和旧 Host 摘要原样显示。网页按原文展示验收要求，分列可见的文件和消息来源，区分仅约定摘要、缺少证据和无权查看。Host 不把证据自动分配给某条要求，也不按会话结束判定通过。删除来源或目标会话时，交接记录同步移除验收原文。

### 跨 Agent 会话审查（`sessionReviews`）

- **只读独立子会话与变更陈旧度核验。** 经 `GET/POST /tasks/:id/reviews`、`…/stop`、`…/apply` 管理，记录保存在私有目录 `session-reviews/<会话 ID>.json`（`0700`/`0600`，同一原会话同时仅限一个活跃审查，写操作按 `(deviceId, requestId)` 幂等并记 `session.review.started` / `stopped` / `applied`）。支持选用任意已就绪 Harness（无 `plan` 档位时由执行侧只读契约约束且 Host 自动拒绝一切文件修改/新建/删除审批）或借用本机「我的 Agent」的指令与技能独立派生。审查子会话固定标记 `TaskSummary.reviewOf` 与 `outsideStart: true`（不进侧栏、看板、搜索或完成通知，不带模拟器授权），共用原会话目录或有效工作树（`sharedFrom`），读取跳过疑似密钥的补丁并对审查起止文件做 SHA-256 指纹比对以标注 `sourceChangedDuringReview` 与单条 `stale`（`work` 范围隐去路径）。人勾选意见转交原会话时标记 `outsideContent` 并注明须对照当前代码核实。

项目和个人内容的边界、统筹换期、会话跟进与聊天室回应规则见[项目统筹与会话协作](project-coordination.md)。
