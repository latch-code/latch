---
description: 个人 Agent 与多 Agent 深度协作机制：我的 Agent 生命周期、家目录与定时调度、GitHub 事件叫醒、个人 Agent 主动咨询与代码/编制派发、跨会话引用、TeamPreset 团队编制、人工与自行组队、试合并与越界检查、team_note 互通说明及跨 Agent 会话审查。
sources:
  - apps/host/src/custom-agents.ts
  - apps/host/src/agent-folders.ts
  - apps/host/src/agent-mentions.ts
  - apps/host/src/agent-consultations.ts
  - apps/host/src/agent-dispatch.ts
  - apps/host/src/agent-batches.ts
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
# 我的 Agent、事件叫醒与团队协作

本篇说明「我的 Agent」的生命周期、定时与 GitHub 事件叫醒、跨 Agent 主动协作与代码派发，以及 Code 空间的会话引用、团队编制（`TeamPreset`）、多工作树组队与跨 Agent 会话审查。相关安全红线另见 [各功能的安全规则](security-rules.md#我的-agent-与协作安全边界)。

## 我的 Agent 与定时

### 定义、迁移、家目录与基础能力

- **无内置默认 Agent 与旧「通用」升级。** 新数据目录没有任何预置 Agent，客户端只渲染 Host 下发的 `customAgents` 与 `generalAgent`，不伪造或代发 `general`。旧版遗留的「通用」仅在含指令、记忆、提议、聊天、家目录或被定时/插件话题引用时，于启动时幂等升级为 ID `general` 的普通 Agent（不占 `MAX_AGENTS = 64` 上限，可正常编辑与先审计后删除；旧无主定时补记 `customAgentId: 'general'`，新建定时必选 Agent 否则 400 `automation-agent-required`）；空记录直接丢弃。缺失目标 Agent 时交互路由答 404 `agent-not-found`（旁问答 409 `side-question-target-unavailable`），绝不回退替身。升级后 Harness 固定（409 `agent-harness-fixed`，仅允许同预设且共用会话存储的可用账号间切换）。
- **唯一聊天与内置权限档位。** 每位 Agent 的 1:1 主聊天槽只由 Host 持久决定与换下（`agent.chat.retired` / `restored`），拒绝客户端传会话 ID 预热或附带 `config`（400 `config-unsupported`）。内置 Standard 的新聊天档位在保存与启动、续聊、追加、排队派发时均核对设备是否持有该档代答的审批 scope；定时、插件触发与事件叫醒最高收敛为「先问你」（显式「只看不改」照常生效）。
- **提议通道与外部记忆分层。** 技能服务以 Host 自身 Node 绝对路径、空环境运行；提议目录 `0700`、文件 `0600`（`O_NOFOLLOW` 仅读单链接普通文件至打开时大小），逐行经 strict zod 与 `containsSecret` 校验，归属只认 Host 记录。凡 ACP 宽判外部调用（`fetch`/`search`/`execute`/`think`/`other`、子 Agent、会话目录外读写）、插件 Harness、带 `automationId` 会话或本轮已标 `outsideContent` 后产生的记忆提议及导入记忆，一律归为外部资料而非用户原话；人手写「记住…」永不标外部。
- **家目录与 `latch-home` 安全删除。** 家目录（`helpers/<Agent ID>`，macOS `general` 为 `~/.latch/agent-homes/general`）仅由分配器在首次开始、人类回合或定时运行时以 `0700` 非递归创建并经 `O_NOFOLLOW` 核验空目录属主；读取、预热、工具与终端绝不建目录，已删 Agent 返回 409 `agent-deleted`。删除家目录前**必须先写成 `agent.folder.removing` 审计**（写不进则保留目录），并核对计数、`dev:ino`、`0700`、非链接且位于 `helpers/` 下，由 `latch-home` 不跟随链接、拒跨挂载永久删除；导出家目录需本机主进程签名并先写 `agent.folder.exporting`，写出不含记忆与秘密的不压缩 zip。
- **头像、专属技能、导入导出与工作电脑。** 头像交空环境限时限内存一次性子进程按魔数重编码剥离元数据，`GET` 仅响应在用哈希并附 `sandbox` CSP 与 `nosniff`。专属技能随定义保存并计入 `definitionHash`（更新影响无人值守授权基准，仅详情接口返回正文）。手动导入导出不含模型、秘密、设备、审计、家与会话，导入一律新建、记忆归资料、定时默认关闭。可选 `workComputer`（目标 Host 指纹 + 助手 ID）仅限本机 `host.sock` + `run` + `all` 修改，绑定后原 Host 暂停本地定时并拒绝新启动与续聊（仅保留已收请求回执核对），且禁止开启本机能力（400 `agent-work-computer-local`）。

### 提及、人的投递与无人值守触发

| 通道 | 入口与行为约束 |
| --- | --- |
| 聊天提及另一位 Agent | `POST /custom-agents/:sourceAgentId/mentions`：同机、异目标、目标空闲（忙则拒不排队）、无已知凭据，先写审计再续聊或首启目标唯一聊天；当轮标外部内容、禁模拟器输入。`GET` 仅从目标聊天截取该投递轮回复（≤ 16,000 字，不含工具输出与推理）。 |
| 人的投递（跨机与聊天室支线） | `POST /agent-deliveries`（能力位 `agentDelivery`）：无 `sourceAgentId`，同需 `run` + `all` 与请求幂等回执（淘汰后请求哈希仍留 7 天防重放）。传 `room: { id, title? }`（`agentDeliveryRoom`）时按 `(deviceId, roomId, targetAgentId)` 在目标机启动独立 `roomOf` 支线会话而非占用 1:1 唯一聊天；`?includeReply=1` / `?includeLive=1` 按原发起设备返回脱敏回复（≤ 12,000 字）或运行中步骤预览，`POST …/cancel` 按 `runId` 真实取消。 |
| 定时调度（`automations.json`） | 开启、恢复与每次到点前均核对 `grant.deviceId` 仍持 `run` + `all`（否则 403 `automation-owner` 暂停）、未超 `policy.json` 的 `unattended.maxLevel`（默认 `L3`，可免确认收紧至 `L1`，再放宽须本机 `policy.change` 确认）且 `grant.basis`（外部 Harness 含可执行路径与参数指纹）未变。支持 `daily` / `weekly` / `monthly` / `interval` / `once`，仅调度器可赋 `trigger: schedule` 与 `unattended: true`；错过不补跑，结果未知即暂停不重发。 |
| 插件入站触发 | `context.agents` 投递至 `(pluginId, ownerKey, agentId, threadKey)` 映射的独立话题会话（`agents/plugin-triggers.json`），要求存在 `pauseAfterIdleDays` 内活跃且持 `run` + `all` 的有效设备，限每插件 12 次/分钟，先写 `plugin.agent.triggered`；话题忙时队内最多排 5 条、等 30 分钟。名单拦截见 [谁能找它](security-rules.md#谁能找它)。 |

### 自查聊天、项目检索、联网、GitHub 与代码派发闭环

- **自查与查项目会话。** 固定聊天的人类直发回合提供 `search_own_chat`（检索本聊天最近 512 行中人类直发且已结算的用户/助手正文，排除工具、推理、委托、导入与会话引用轮，记审计并按资料处理）和 `list_project_sessions` / `inspect_code_session`（只读查询非私有普通 Code 会话摘要或脱敏改动，实时复核 `view` + `run` + `all` 并标 `outsideContent`；外部插件回合仅在显式开启 `canReadProjectSessionsExternally` 时以 `externalClamped: true` 受限开放）。
- **联网与 GitHub 只读工具。** 开启 `canSearchWeb` 后提供 `web_search`（R0）与 `web_fetch`（个人主聊天人类直发回合为 R0，其余 Standard 为 R2、ACP 工具网关拒绝；出站与每跳重定向均拒私网/元数据地址与疑似凭据，返回标 `outsideContent`）。开启 `canUseGitHub`（及最多 16 个 `githubRepos`，打开或加仓先写审计，关闭立即生效并中断在途读取）且本机 `gh` 已登录时，提供固定只读模板 `github_read`（经交付运行器在 `/` 下读 PR/issue，输出 ≤ 24 KB 脱敏并标 `outsideContent`，每轮 ≤ 20 次、先写 `github.read`）：仓库在白名单且本轮尚无外部内容、人类本轮亲手给出链接、或事件叫醒点名的那一项为 R0，其余为 R2（ACP 拒绝）；读过 GitHub 后本轮 `web_fetch` 亦升为 R2。
- **代码会话与编制团队派发、自动交回与交付草稿。** 开启 `canDispatchCode` 后，唯一聊天的人类直发回合提供 `list_code_projects`、`start_code_session`、`list_team_presets`、`start_team_preset` 与 `continue_code_session`（确认档位规则见 [派发确认](routing-and-sessions.md#派发确认)），派出的会话继承 `privateFrom` 且不带模拟器输入授权。
  - **自动交回（`AgentCodeReturns`）与 PR 动态跟进**：派出的单会话或全部成员交回汇总完毕的编制带队会话结算时，Host 先写交回审计（`by: 'host'`，经 `handoffs.json` 持久化防丢防重），提取结局、脱敏末条回复（≤ 12,000 字）及 Host 自知的分支/改动行数/绑定 PR；开启 PR 跟进的派出会话在 `followBatch` 读到新评论或新失败检查时同样经 `prNews` 汇总事实。两者共用同一无人值守回送通道：在原聊天空闲、满足无人值守级别且每小时 ≤ 12 轮时，先写 `via: 'turn'` 审计并发起带外部围栏与固定前缀的无人值守轮（禁再派代码或咨询他人）；受限或超 24 小时未空时转为 `carry`，随人类下一条消息附带一次（`via: 'person'`，每轮 ≤ 4 条，PR 随带仅含事实与检查名、不含评论正文）。
  - **交付草稿（`draft_delivery`）**：`canUseGitHub` 与 `canDispatchCode` 均开启时提供该 R0 工具，仅允许向该 Agent 自己派出的活跃交接写入经 `containsSecret` 校验的提交说明与 PR 标题/正文（先写审计，存于 `handoffs.json` 的 `deliveryDraft`）。它绝不自动提交、推送或建 PR，仅在交接卡展示待执行步骤与已暂存文件，由人点击「交付」按序调用提交、推送与建 PR 路由。

## 事件叫醒

GitHub 发生指定事件时，Host 无需开放入站端口或 webhook，仅凭本机已登录的 `gh` 轮询唤醒对应 Agent（`apps/host/src/github-wakes.ts`，`catalog.features.agentWakes`）。

- **零空转与轮询预算。** `wakeOn`（`reviewRequested`、`ciFailed`、`issueLabel`）仅允许 `canUseGitHub` 开启且至少配置一个 `githubRepos` 的本机 Agent 设置（否则 400 `agent-wake-needs-github`；关闭 GitHub 或清空仓库同步清除 `wakeOn`）。无任何 Agent 开启时不启定时器、不跑 `gh`、不建文件。开启后每仓至少间隔 60s（+0–5s 抖动）以固定只读 `gh api` 模板拉取单页 100 条（多 Agent 共享同仓读取，全局并发 ≤ 2 个 `gh` 进程；失败按 2→15 分钟指数退避，内存状态经 `GET /github/wakes` 暴露）。
- **基线去重、话题折叠与限流唤醒。** 首次成功读取与满页（100 条）读取仅建基线不唤醒；此后审阅请求按活跃 PR 号（撤回后再请算新事件）、issue 按编号+标签、CI 按 HEAD SHA 去重，持久化于 `0600` `agents/github-wakes.json`。同一 `(Agent, 仓库, PR/issue 或仓库级 CI)` 复用同一话题会话（运行中不排队等下轮，人类接话后下次事件另开新话题）。单 Agent 每轮最多唤醒 3 次、每小时 6 次、每天 30 次（超限记 `hour-limit` / `day-limit` 跳过）；唤醒前复核插件触发同一无人值守设备作保与 `unattended.maxLevel`，先写 `agent.wake.started` 再以 `unattended` + `outsideStart` 启动只读汇报回合（仅被点名的该 PR/issue 允许 `github_read` 按 R0 `grant: 'woken'` 读取，禁止评论、改签、合并或派发代码）。

## 个人 Agent 主动协作

- **跨 Agent 咨询授权（`consult_personal_agent`）。** 来源 Agent 须同时开启 `canConsultAgents` 与 `canConsultLocalAgents`（初始及导入均关闭），且仅在人类直接向其固定聊天发消息的当轮绑定发起设备与 `runId`（复核读写权限、`dataScope: 'all'` 与原生正文窗口；定时、插件与被叫回合无此权限，中途关开关或权限模式漂移立即停发）。
- **目标接单隔离与等待结算。** `list_personal_agents` 返回候选、忙碌参考态 `busy` 与接单方式；目标始终使用自身的 Harness、模型与固定聊天，不接收发起方的聊天历史。目标默认处于**纯文字回复模式**（Standard 关闭全部工具与提议；支持文字限制的外部 Harness 逐轮核验并记 `agent.consultation.guard-verified`）；不支持文字限制的外部 Harness 须由人显式为目标开启 `useOwnPermissionsForConsultations`（且命令已本机确认）才进入候选并按目标原聊天权限与审批执行。单次调用最多等待 45 秒（流事件唤醒加 300ms→5s 退避回读，每 750ms 复核来源授权），答复作为外部资料返回发起方；目标接受下一条不同输入前先固化上一轮结算证据以防覆盖。

## 团队与交接

### 跨会话只读引用（`conversation-references`）

- **冻结准备与首轮一次性绑定。** `POST /conversation-references` 在准备阶段即冻结来源会话当时已结算的用户与助手正文（`history: 'all-settled'`，可选 `includeToolOutputs: true` 纳入顶层已结算工具的 `tool.output`，不含工具入参、差异、思考与附件；普通目标按 `work` 过滤文件内容，新建普通会话禁选私有来源），写入 `128` 条一块的可复用私有索引块（文件 fsync + 目录 fsync 后发布）并记审计，此时尚无目标可读。仅在人类直接新建 Agent 模式会话（`POST /tasks` 带正文中仍保留的 `conversationRefIds`）并提交首轮前，Host 复核设备、`dataScope`、正文窗口与来源权限后整组一次性绑定（已建会话重放或撤销后重试均不重新授权）。目标会话每次检索或游标续读均先写审计、复核撤销状态并将本轮标为外部内容（`origin: 'conversation-reference'`，Standard 为 R0，无人值守不提供）。
- **本轮引用。** 每次调用 `read_conversation_reference` 只读一条引用。`reference` 可传 UUID、`conversation-ref:UUID` 或 `[conversation-ref:UUID]`，忽略首尾空白。从本轮主消息复制的标记可带原会话标题或整段「标题 · read_conversation_reference」。Host 按 ID 核对本轮标记和绑定目标，拒绝混在一起的多个标记。若标记只在先前轮次或 Code 摘录中，需在本轮重新引用。
- **分页和搜索。** 省略 `query` 时默认从最近消息开始读，取最早一条可用 `order: "oldest", limit: 1`。搜索按字面匹配，忽略大小写，关键词最多 160 字符。空白 `query` 和 `cursor` 视为省略。`limit` 接受正整数，顺读每页最多 32 条，搜索每页最多 8 个摘录，超出时按上限读取。续读把 `nextCursor` 传入 `cursor`，搜索时保持关键词不变。若要打开某个摘录的原文，传该摘录的 `cursor` 并省略 `query`。只有旧格式默认读取沿用 `nextOffset` 和 `offset`。

### 团队编制（`TeamPreset`）、组队与成员调度

- **团队编制（`work/team-presets.json`）。** 最多 32 套、每套 1–8 个唯一角色（`rol_`），经 `/link/api/team-presets` 管理（写需 `run`、`classC` 限速、7 天请求回执与 `baseRevision` 乐观锁；保存先写 `team.preset.saved` 失败拒落盘，删除写 `team.preset.deleted` 容忍失败）。所有字段拒控制字符与疑似密钥（422 `team-preset-secret`），`owns` 与前置依赖 `after` 在落盘前清洗相对路径并校验无环 DAG（400 `team-after-invalid`）。角色关联的 `customAgentId` 仅作标识与 Harness 偏好，绝不携带私聊历史、记忆或家目录。
- **人工组队与本次自行组队（`autoTeam`）。**
  - **人工组队**：经 `POST /teams`（新建带队会话：带 `tasks` 直接启动成员并等交回，不带则注入起草引导产出 `propose_todos` 待人确认）或 `POST /tasks/:id/team` 启动（最多 8 名成员，成员不可再带队 409 `team-lead`）。在已保存项目里为每名成员建立独立 Git 工作树（建不出即拒绝该成员，绝不退回共用目录），默认工作区则各建独立会话目录。
  - **本次自行组队（`autoTeam: true`）**：仅限人类在就绪且 `canPropose` 的会话（个人聊天另须开 `canDispatchCode`）亲手发送时授予内存 10 分钟一次性授权（最多 4 人；若外部 ACP 归属含外部记忆仍标 `external` 转人工审核）。带队为内置 Standard 时，人可勾选本次「允许常规项目编辑」（需 `run` + `approve:standard`，仅放行原成员指定 R1 文件工具及单批自动核验）。首批结果交回时，带队可向本次自动启动的原成员自动派发一批核验/修正指令（ACP 带队由 Host 临时挂载 `team.json` 暴露 `list_members` 与 `send_to_members`，派发或结算后即撤），第二批结果仅作汇总。
- **职责边界（`owns`）、先后依赖（`after`）与中途干预（`held`）。**
  - 每位成员首轮由执行侧 `turnGuide` 注入不超过 6,000 字的 `teamMemberBrief`（总任务、各自职责与 `owns` 相对路径范围、同伴范围与提交分支要求）。
  - 带 `after` 或超出 `maxRunning`（1–8）的成员先建为 `queued` 待办并记录 `queuedBy` 设备；前置全部 `done`（且工作树无未提交残留、无 `held`）时，Host 复核 `queuedBy` 设备仍持有效 `run` 权限与正文窗口，先写 `team.member.started`（`by: 'dependency'`）再唤醒（仅等单一工作树前置时从其分支派生新工作树，否则从项目基线派生并附 `predecessorHandoff`；前置失败或重启遗留未建会话的排队成员一律转 `held` 不自动重试）。
  - 运行中支持单成员 `stop`（可选 `when: 'after-turn'` 做完本轮再停，结算置 `held`）、`continue`、`steer`、`release`、`start-now` 及整队 `/hold`、`/resume`、加成员；任一成员处于 `held` 时暂不触发整队交回。成员审批始终只由人按该成员会话权限答复，带队 Agent 不能代批。

### 越界检查、试合并、`team_note` 与结果交回

- **越界改动记录与无副作用试合并。** 成员结算并完成文件观察（至多等 15s）后，Host 对照 `sessionFiles` 标出落在他人 `owns` 而不在自身 `owns` 的 `outOfBounds`（仅作事实呈现，不阻断运行），并在项目仓库用受限 Git（置空全部 filter、新对象写入以原对象库为 alternates 的临时对象库后即删；配了 `merge.*.driver` 则跳过记未检查）对各成员新提交两两执行 `git merge-tree --write-tree` 找出冲突文件，绝不触碰任何工作区、分支或引用。所有事实随成员结果、分支增删行数与验收要求（`TEAM_RETURN_CHECK` / `TEAM_RETURN_ASK`）拼入交回带队会话的外部内容汇总消息；运行中同一工具同参连败 3 次（`failing`）或超阈值无动静（`quiet`）在快照标 `stuck`。
- **成员说明（`team_note`）与「让它自己派活」。** 成员可通过 `team_contract` 读取团队契约（标外部内容）并用 `team_note` 写下 `interface` / `decision` / `blocker` 说明（拒控制字符与密钥，每成员每轮 ≤ 5 条、全队 ≤ 64 条，先写 `team.member.noted`；写下 `blocker` 时卡片标「需要决定」）。默认仅随交回汇总给带队；人显式打开 `notesShared`（先写 `team.notes.allowed`）后，说明定向送达 `owns` 涉及该文件或依赖该成员的同伴（私有成员说明不送非私有同伴；运行中同伴在当轮结束后自动续一轮接收，空闲同伴随下次输入附带）。「让它自己派活」同样默认关，开启先写 `team.dispatch.allowed`，以开启设备身份向已有成员派发外部内容轮次（不带模拟器输入与 `allowedTools`，失权或团队停止即自动关闭）。
- **人工交接（`Handoffs`）。** 来源只读不改，目标走标准 `POST /tasks` 或 `prompt`；私有来源要求 `dataScope: 'all'` 且目标同步私有（向非私有已有会话交接报 403 `handoff-private-target`）；文件材料在目标侧 `O_NOFOLLOW` 复核真实路径与哈希一致（否则 409 `handoff-file-elsewhere`）；跨设备按各自可读侧投影（单侧不可读标 `withheld`，双侧不可读 404）。

### 跨 Agent 会话审查（`sessionReviews`）

- **只读独立子会话与变更陈旧度核验。** 经 `GET/POST /tasks/:id/reviews`、`…/stop`、`…/apply` 管理，记录保存在私有目录 `session-reviews/<会话 ID>.json`（`0700`/`0600`，同一原会话同时仅限一个活跃审查，写操作按 `(deviceId, requestId)` 幂等并记 `session.review.started` / `stopped` / `applied`）。支持选用任意已就绪 Harness（无 `plan` 档位时由执行侧只读契约约束且 Host 自动拒绝一切文件修改/新建/删除审批）或借用本机「我的 Agent」的指令与技能独立派生。审查子会话固定标记 `TaskSummary.reviewOf` 与 `outsideStart: true`（不进侧栏、看板、搜索或完成通知，不带模拟器授权），共用原会话目录或有效工作树（`sharedFrom`），读取跳过疑似密钥的补丁并对审查起止文件做 SHA-256 指纹比对以标注 `sourceChangedDuringReview` 与单条 `stale`（`work` 范围隐去路径）。人勾选意见转交原会话时标记 `outsideContent` 并注明须对照当前代码核实。
