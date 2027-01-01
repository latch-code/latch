---
description: 插件能力、托管服务与完整 HarnessDriver：注册工具与预览、R0/R1/R2 风险分级与 pluginToolTrust、内置五档权限档位、ModelProvider 流契约、提供本机模型服务、托管服务（lst1. 令牌与触发我的 Agent）、提供 Harness 及 HarnessDriver / Bridge 契约。
sources:
  - packages/sdk/src/plugins.ts
  - packages/sdk/src/harness.ts
  - packages/sdk/src/bridge.ts
  - apps/host/src/risk.ts
  - apps/host/src/paths.ts
  - packages/core/src/permission-modes.ts
  - apps/host/src/providers.ts
  - apps/host/src/egress.ts
  - apps/host/src/plugins/providers
  - apps/host/src/plugin-services.ts
  - apps/host/src/plugin-services-schema.ts
  - apps/host/src/plugin-service-tokens.ts
  - apps/host/src/plugin-triggers.ts
  - apps/host/src/plugin-replies.ts
  - apps/host/src/plugin-decisions.ts
  - apps/host/src/plugin-feedback.ts
  - apps/host/src/plugin-harness-offers-schema.ts
---
# 插件能力、托管服务与 Harness Driver

本文接续 [PLUGIN-DEVELOPMENT.md](../PLUGIN-DEVELOPMENT.md)，定义插件注册工具、模型服务、长期托管服务与自定义 `HarnessDriver` / `Bridge` 的运行时与安全不变量。

## 注册工具

`context.registerTool(tool)` 注册 `ToolDefinition`（最小示例见 [text-statistics.mjs](../../examples/text-statistics.mjs)，多文件夹参考实现见 [workspace-files](../../apps/host/src/plugins/tools/workspace-files/index.ts)）：

- **输入、取消与单次结算**：内置 Harness 不替工具做完整 JSON Schema 校验，工具须自行校验参数（抛错作为错误结果交回模型）。将 `signal` 传给网络与子进程，不可逆写入前再次检查并在清理完成后才结束 Promise。`callId` 可作外部幂等键，已批准调用另附 `approvalId`；工具一次性返回最终结果，无流式分片。内置 `update_plan` 每次接收完整有序清单（空表撤下当前计划，条数不硬截断）。
- **多文件夹与会话归属**：`workspaceRoot` 为主文件夹，`workspaceFolders` 为有序全集（`[0]` 即主文件夹）；应让模型按文件夹 `id` 加相对路径传参，不暴露绝对路径。`preview` 上下文在内置 Harness 下附 `sessionId`（第三方 Driver 可省略）。
- **展示、受限设备脱敏与图片**：`title`（Host 截断至 40 字符并转义双向/不可见字符，内置工具在英文界面按 `toolTitles.ts` 映射，插件工具原样展示）与 `kind` 仅决定图标和动词，**不参与风险分级**。`textWithoutFiles` 专供数据范围受限设备展示（`ToolDetail.outputWithoutFiles`，严禁放入文件正文或 diff，缺失它的编辑结果在受限设备上隐藏内容段）。`images` 支持至多 4 张 ≤ 5 MB 的 `png/jpeg/gif/webp` base64（存入 Host 私有附件库，历史仅留引用；非 `vision` 模型不挂载 `returnsImages: true` 的工具并丢弃其他工具图片；每轮模型请求只附最近 3 张工具图片 `TOOL_IMAGES_SENT`；Anthropic 放入工具结果，Chat/Responses 放入同一步末尾标注为工具产出的用户消息）。
- **等人计时与落盘回调**：`waitsForUser: true` 或调用 `waitForUser()` 返回的结束函数可将等人的时长排除出活跃工作耗时。`resultCommitted({ sessionId, callId, state })` 在工具结果落盘后、模型下一步前调用。内置 `ask_user` 仅在 Agent 模式提供（≤ 10 题、每题 ≤ 20 选项、总长 ≤ 32,000 字符，不索取密钥，答复为 `latch.question-result`；外部 Harness 提问见 [Agent 的提问](../harnesses/sessions-and-mapping.md#agent-的提问)）。

### 预览

可选的 `preview(args, { workspaceRoot, workspaceFolders, sessionId?, signal })` 必须无副作用，在需审批调用执行前生成 `{ title?, summary?, diffs? }`（抛错或非法返回值仅忽略不阻断调用；`title`/`summary` 截至 200 字符，最多 20 个 diff、路径与文本总和 > 1,000,000 字符时不展示 diff）：

| `diff.previous` | 界面语义 |
| --- | --- |
| `'none'` | 已确认文件不存在（新建文件） |
| `'text'` | `oldText` 为原文件内容 |
| `'unavailable'` | 文件存在但未展示原内容（过大、二进制或不可读），提示写入将覆盖 |
| 省略且无 `oldText` | 原内容未知（不当作新文件；无法确认文件是否存在时应填 `unavailable`） |

### 风险分级与审批

**审批等级完全由 Host 的 `classifyStandardCall`（[risk.ts](../../apps/host/src/risk.ts)）决定，第三方工具声明的 `requiresApproval: false` 在 Host 中一律忽略**（仅无分级器的裸 `createRuntime` 单测读取它）。内置 Harness 仅对实际来自 Host 的工具标记 `fromHost: true`（同名第三方插件工具仍按第三方工具分级）。分级器异常或未知返回值一律按 `R2` 处理；Host 下发审批时按当前分级重算 `risk`（不低于运行时记录且至少 `R1`，丢弃 Driver 自报的 `riskReason` 与 `Approval.plugin`），Host 重启后旧未决审批作废。允许 `R2` 需 `approve:elevated`，允许 `R1` 需 `approve:standard`，拒绝或取消仅需 `view`（均不弹本机确认，逐次记审计）。

| 等级 | 覆盖的调用 | 审批方式 |
| --- | --- | --- |
| `R0` | 内置 `render_ui`、`list_folders`、会话文件夹内 `list_files`/`read_file`、`ask_user`；Host 自有 `read_conversation_reference`、`draft_delivery`、显式开启的个人 Agent 协作工具；人亲手发起本轮且无外部内容时的 `web_fetch` 与允许仓库列表内的 `github_read`；内置浏览器常规只读操作（`BROWSER_READS`，不含申请敏感截图）与关自开标签；`--demo` 的 `long_task`；本机确认写入 `policy.json` `pluginToolTrust` 为 `auto` 的第三方插件工具 | 直接执行（放宽的第三方工具仍带 `external: true`，记录预览并标记会话 `outsideRead`） |
| `R1` | 内置 `write_file` 写会话文件夹内普通路径；内置浏览器普通交互、批量操作及关闭人开的标签；`--demo` 的 `write_report`；`pluginToolTrust` 设为 `session` 的第三方插件工具 | 询问（可选「本会话始终允许」；可由[权限档位](#权限档位)放行，但无人值守运行仍逐次询问） |
| `R2` | 下列全部 `riskReason` 情形 | 每次询问，无「始终允许」（即使此前在会话内允许过同一工具） |

`R2` 的 `riskReason` 判定表：

| `riskReason` | 触发条件 |
| --- | --- |
| `unlisted-tool` | 所有未在 `policy.json` `pluginToolTrust` 显式放宽的第三方插件工具（只读工具亦然） |
| `mcp-tool` | 远程 MCP 工具（`mcp__` 前缀且不属任何插件；忽略服务器自报的只读提示，见 [MCP.md](../MCP.md#远程地址)） |
| `outside-workspace` / `unresolved-path` | `folder` 不属当前会话或写入路径越界；写入路径为空、绝对路径或无法解析 |
| `protected-path` / `code-root` | `write_file` 命中 `.git/`、`.env*`、锁文件、CI、Agent 配置等受保护路径（[paths.ts](../../apps/host/src/paths.ts)）；或文件夹与 Latch 程序目录重叠 |
| `unparsable-arguments` | 工具调用 JSON 参数无法解析 |
| `sensitive-field` | 浏览器工具向密码、验证码、卡号、隐藏字段或从未读到过的元素输入，或用 `confirmSensitive` 单次申请受保护页面的截图。批量操作不得向敏感或未知引用输入。外部站点要求当前会话授权。外部 Harness 经网关调用时，R2 输入以 `elevated-refused` 拒绝，受保护页面的截图申请以 `sensitive-screenshot` 拒绝 |
| `web-fetch` / `github-read` | 非人亲手本轮触发的 `web_fetch`；读取不在 Agent 仓库清单内或本轮已含外部内容时的 `github_read` |

**按工具信任（`pluginToolTrust`）**：Host 为已注册第三方插件工具在审批卡附上真实归属 `Approval.plugin: { id, name }`。人可在「设置 › 插件 › `<插件>` › 工具权限」（`GET`/`PUT /link/api/plugins/:id/tool-trust`）或本机审批卡上将单个第三方工具放宽为 `session`（R1）或 `auto`（R0）：**放宽限本机经 `PresenceService` 确认并先写 `policy.changed` 审计**，收紧或重置免确认且任意 `admin` 设备可操作；内置/受管插件、Host 工具与远程 MCP 永久忽略此表；卸载插件自动清理对应条目。

#### 权限档位

内置会话有五档（`BUILTIN_MODES`，[permission-modes.ts](../../packages/core/src/permission-modes.ts) `modeAnswer`），每次调用实时读取当前档位：

| 档位 | `R1` 调用 | `R2` 调用 | 修改所需设备权限（`POST /tasks/:id/config`） |
| --- | --- | --- | --- |
| 只看不改（`plan`） | 直接拒绝执行 | 直接拒绝执行 | `run` |
| 先问你（`ask`，默认） | 询问（可本会话始终允许） | 每次询问 | `run` |
| 按规则放行（`rule`） | 直接执行 | 每次询问 | `run` + `approve:standard` |
| 由模型判断（`model`） | 直接执行 | 模型答 `allow` 则执行，否则询问 | `run` + `approve:standard` + `approve:elevated` |
| 不再询问（`never`） | 直接执行 | 直接执行 | `run` + `approve:standard` + `approve:elevated` |

- **不可跳过项与模型审阅**：`code-root`、`sensitive-field`（`ALWAYS_ASK_REASONS`）及无已知 `riskReason` 的分级器异常调用在 `model` 档仍强制问人。`model` 档用本轮模型发无工具固定提示 `JUDGE_PROMPT`（仅含工具名、R2 原因及标为外部内容的参数与最近一条用户消息，30 秒超时），仅精确返回 `{"decision":"allow","reason":"…"}` 时放行（记入 `ToolDetail.judged`，token 计入本轮用量）；每个模型结论（`source: 'latch-model'`）及每个未问人即执行的 R2（`source: 'mode'`，`ran-unasked`）在执行前必须写入 `task.tool.judged` 审计，写失败则中止本轮且不执行工具。
- **无人值守与起始档**：定时与团队派活轮次（`unattended`）最高按 `ask` 执行（`plan` 仍拒绝），使内置 Harness 保持 L1。放宽档位写 `task.mode.widened`（宽档起步在建会话前经 `modeWidened` 写审计，失败不建会话）。`config` 启动参数仅普通 Agent 会话可用（插件页、我的 Agent、团队成员忽略）；Driver 可选实现 `Bridge.cliStartMode(cwd)` 供人亲手新建会话采用 CLI 默认档（[起始档](../harnesses/sessions-and-mapping.md#起始档)）。

## 注册模型 Provider

OpenAI Chat Completions、Responses 与 Anthropic Messages 服务可直接在设置页或经下节本机模型服务接入；仅接入其他专有协议时才用 `context.registerProvider(provider)`（仅服务内置 Harness，参考实现见 `apps/host/src/plugins/providers/`）：

- 严格按请求的 `model` 执行，不支持即抛错，禁静默换模型；按 `modelCapabilities` 校验 `vision`（无 `vision` 收到 `attachments` 图片必拒）与思考深度 `effort`（未声明必回 `effort-unavailable`）；`tools: []` 时不发工具声明；透传 `signal` 并在退出时释放流读取器；保留 `ModelMessage.isError`，日志与错误严禁含密钥。
- `stream()` 产出的 `ModelDelta`：`text` 为增量片段；`reasoning` 为展示给人但不回传后续历史的思考增量；`tool-call` 为已解析对象的完整 `{ id, name, arguments }`；`usage` 中 `inputTokens`/`outputTokens` 为含缓存/推理的总量（细分字段与 `cost` 仅在服务端明确返回时填写，禁填 `0` 或自行估算）；`finish` 必须为末尾唯一终态事件（提前断流或尾随事件均判协议失败）；`route` 与 `spend` 仅由 Host 调度层发出。
- **工具签名回传（`ToolCall.signature`）**：存服务端要求原样带回的签名或加密推理（`value` ≤ 1 MiB，`by` 记协议/服务/模型，界面与日志不可见），Provider 仅回传 `by` 匹配自身的项；`scope: 'turn'` 的签名在新一轮开始时由 Host 清除（同轮 `steered` 追加期间保留）。第三方插件自行发起的网络请求不经 Host 出站 `fetch`。

## 提供本机模型服务

`context.registerModelService(offer)`（或清单静态 `modelServices`，见[安装时接好](marketplace-and-creation.md#安装时接好)）向「设置 › 模型服务 › 插件提供」暴露说三种标准协议之一的本机回环端点：

- `endpoint({ signal })` 由 Host 在启动、打开设置及每 10 秒轮询一次（2 秒超时），仅接受显式带端口的 `http://127.0.0.1:<port><path>` 或 `http://[::1]:<port><path>`（`localhost`、HTTPS、含 userinfo/query 均无效）。
- 限本机添加（每项提供限加一次），确认前后各复核一次地址并走 `provider.confirm-origin`；密钥由人在 Latch 填写并仅发往已确认地址；服务停机或换端口时 Host **不自动跟随**，须由人在设置页点「更新地址」重新确认（换端口须重填密钥）。多协议服务须拆成多个 `id` 分别注册。

## 托管服务

清单 `services`（最多 8 项，strict schema）声明由 Host 用自身 Node（`process.execPath --disable-sigusr1 --import=<管道监听> <包内.mjs> …args`，`shell: false`，独立进程组，计入执行摘要经本机确认，非 OS 沙箱）守护生命周期的本机脚本：

```json
"services": [
  {
    "id": "gateway",
    "title": "本机网关",
    "script": "./lib/server.mjs",
    "args": ["--port", "{port}", "--token-file", "{tokenFile}", "--key-file", "{secretFile:key}", "--mode", "{setting:mode}"],
    "env": { "GATEWAY_DATA": "{home}/data" },
    "health": { "path": "/healthz" },
    "startupTimeoutMs": 30000,
    "offers": [{ "id": "chat", "name": "本机网关", "kind": "openai-compatible", "path": "/v1" }],
    "waits": { "3": "login", "4": "setting" }
  }
]
```

- **占位符与环境**：`args` 与 `env`（各 ≤ 32 项、单值 ≤ 1024 字节，禁用 `PATH`/`HOME`/`NODE_OPTIONS`/`LATCH_*` 等保留变量名）仅允许 `{port}`、`{home}`、`{tokenFile}`、`{setting:<key>}`（缺值时停在 `failed` / `setting-missing`）与 `{secretFile:<key>}`（写于当次运行 0700 临时目录内的 0600 文件，进程退出即删，绝不把秘密值直接放进参数或环境变量）。运行环境仅含基础变量、代理、含用户命令目录的 `PATH`、私有 `HOME`（`<数据目录>/plugin-services/homes/` 下每安装每服务独立 0700 目录，随资产卸载删除）与声明的 `env`。
- **固定回环端口与 `lst1.` 服务令牌**：首次启动分配并持久化固定回环端口；若被占用在 15 秒内重试 5 次后停在 `port-in-use`（本机点「换端口」写 `plugin.service.port-changed` 审计，手动添加的模型服务需更新地址，[安装时接好](marketplace-and-creation.md#安装时接好)的记录自动跟随）。使用 `{tokenFile}` 的服务每次启动获全新 `lst1.<32字节随机base64url>` 令牌（仅存 Host 内存与该 0600 文件，日志按前缀遮盖），Host 调其 `offers` 时自动将该令牌填入协议标准认证头（`Authorization: Bearer` 或 `x-api-key`），服务须自行验签拒收无令牌请求（`health.path` 免令牌）。
- **探活、退避、等待码与管道陪停**：轮询 `GET http://127.0.0.1:<port><health.path>` 在 `startupTimeoutMs`（1–120s，默认 30s）内回 2xx 才入 `running`，运行期连败 3 次判崩溃；意外退出按 2/4/8 秒退避、10 分钟内最多自动重启 3 次后停在 `failed`（`exited | health-timeout | health-failed | spawn-failed`）；命中 `waits`（退出码 `"1"`–`"255"` 映射 `login` 或 `setting`）时转入 `waiting-login` 或 `waiting-setting` 不计崩溃。换代时先停旧代（SIGTERM，10 秒后 SIGKILL）再启新代防抢端口；**3 号文件描述符是监控 Host 崩溃的管道**（Host 强退时立即向进程组发 SIGTERM、2 秒后 SIGKILL，服务切勿关闭或读写 fd 3）。启动前必写 `plugin.service.started` 审计（失败不启动）；内存保留最近约 200 行脱敏 stdout/stderr；可选 `login: { command, args }` 计入执行摘要，以用户真实 `HOME` 在登录终端执行。
- **管理路由（`/link/api`）**：`GET /plugins/:id/services`（`admin`，`port` 仅回本机）、`GET /plugins/:id/services/:sid/logs`（`admin` + 数据范围 `all`，否则 403 `plugin-service-scope`）、`POST /plugins/:id/services/:sid/restart` 与 `…/port`（`host.sock` `admin`，同 `requestId` 幂等，未启用回 409 `plugin-service-stopped`）。

### 连接本包托管服务与触发我的 Agent

- **同包内部连接 `context.service(id)`**：仅返回**本插件当前已发布启用代**的 `{ state, baseURL?, token? }`（不跨插件共享，不向客户端暴露端口或 `lst1.`）。
- **外部事件触发 `context.agents`**：`list()` 返回我的 Agent 列表与当前 `unattended.maxLevel` 下的 `canTrigger`（空目录为空，已删的旧 `general` 回 404 `agent-not-found` 不转投）。`trigger({ requestId, agentId, prompt, title?, threadKey?, projectId?, reply? })` 将已验签外部消息送入独立无人值守话题会话（绝不污染人的唯一主对话）：按 `(pluginId, ownerKey, requestId)` 幂等，同 `threadKey` 串行续聊（前轮运行或待审批时最多挂起 30 分钟、队列上限 5 条，超限回 409 `plugin-trigger-busy` / 429 `plugin-trigger-queue-full`；原会话已删/归档/有待答提问时新开）；要求存在有效期内、`unattended.pauseAfterIdleDays` 内活跃过且具 `run` + `all` 的已登记设备，Harness 等级 ≤ `unattended.maxLevel`，每插件每分钟限 12 次，正文脱敏并标外部内容，先写 `plugin.agent.triggered` 审计，审批按 `approvalTtlHours` 超时取消。
- **准入名单与 `status: 'held'`**：Agent 开启「只有名单里的人能找」且 `reply.sender` 不在名单（或未带 `sender`）时，Host 不起轮次，暂存待主人决定（每 Agent 上限 20 条、单发送者 5 条，超限抛 429 `agent-reach-full`），返回 `{ sessionId: '', created: false, replayed, status: 'held' }`。连接器收到 `held` 时**不得向原对话发送任何提示、不得换号重试、不得把空 `sessionId` 当报错**；主人接纳后走与正常放行完全一致的回复链路（名单按 `(installId, account, sender.key)` 摘要识别，不替代连接器自身前置鉴权）。
- **原消息回复（`registerReplyHandler(handler, { outboundTools })`）**：收起该轮常规外发工具，指示模型将**仅发给对方看的正文**（≤ 4,000 字符）包在最后一条助手消息末尾的 ```` ```latch-reply ```` 围栏内（正文含代码块时支持更长同长反引号外围栏）。`conversationReplies === true` 时可附稳定的 SHA-256 `conversation: { key, kind: 'private' | 'group-mention' }`（群提及须核实结构化 `@` 命中当前机器人身份）；`conversationReplyTiming === true` 时附已验签较早的 UTC `receivedAt`；`larkConversationDefaults` 支持飞书展示字段 `reply.chat`。获单条批准或会话直回授权后，Host 调 `handler({ target, text, operationId, signal, authorize })`：连接器须在外部发信前调 `authorize()`，以 `operationId` 幂等返回 `sent`（附 `receipt` 与可选 `format`）、`unavailable` 或 `unknown`（不自行重发）。
- **对话内单选拍板（`conversationDecisions === true`）**：仅限主人显式授权的某已核验对话内某已核验发送者，且**仅限无凭据的 2–6 项单选题**（多题、多选、填字、工具审批、改档位与凭据操作永留 Latch）：① `reply` 附由平台已验签身份导出的 SHA-256 `sender: { key, name? }`（绝不取自消息正文）；② `registerDecisionHandler(handler, { settled })` 在 30 秒内调 `authorize()` 发出纯文本选项卡片并回 `{ status: 'shown', receipt }`；③ 点击回调重新从**当次点击事件**验签元数据导出 `sender.key` 与 `conversation.key` 调 `decide(...)`（限每对话 6/min、每插件 30/min，拒绝时不重试 `not-allowed | unknown-option | confirm-in-latch`）；决定结束或重启过期时 `settled` 通知收起卡片（仅驻内存）。
- **回合进度与流式反馈（`conversationFeedback === true`）**：`registerFeedbackHandler` 接收同一 `turnId` 的 `accepted → working / waiting-input / streaming → settled`（`held` 事件永不触发；阶段描述仅含 Host 脱敏高层文案；`streaming` 仅在持有有效直回授权、无人接管且已进入合法无凭据 `latch-reply` 围栏时节流推送，写平台前调 `event.authorize()`）。

## 提供 Harness

清单 `harnesses`（最多 8 项，strict schema，应用时可[安装时接好](marketplace-and-creation.md#安装时接好)）或 `context.registerHarnessOffer` 向「设置 › Harness › 插件提供」暴露本机 ACP 程序（`command` 禁含路径分隔符或空白，`args` 与 `login.args` 各 ≤ 32 项且无 `{…}` 占位符，不含环境变量）。Host 在 PATH 查找程序（未找到标「未安装」展示 `install`），人在本机添加时核对命令参数一致并经 `harness.command.apply` 确认。可选 `queue.meta`（1–4 段安全属性路径）从 `session_info_update._meta` 读取 `{ state: 'queued' | 'waiting', position, message }` 展示远端排队位置（[运行的真实状态](../streaming/turns-and-approvals.md#运行的真实状态)）。手动添加的定义在插件卸载后保留；改命令参数即解除关联。

## 注册完整 Harness Driver

需自定义循环、存储或外部进程时经 `context.registerHarness(driver)` 注册 `HarnessDriver`（`create(options)` 同步返回未启动的 `Bridge`，异步初始化放 `start()`；`status()` 回 `ready | unavailable` 及可选 `outdated`；可选 `counters()` 供诊断导出）。**第三方 Harness 会话一律由 Host 强制归为完全访问 L3**（审批标 `advisory: true` 与 `R2`，仅内置 Harness 能获 `enforcement: 'latch'` 与 `tools.shell: false`，重名或仿冒内置名称加注「（非内置）」并禁用内置图标，`harnessFacts`）。前台委托（`authorizeConsultation` / `consultation: true`）须在实际投递前复核授权，无法记录外部内容来源的驱动由 Host 在投递前持久标记含外部内容。

- **能力声明（`HarnessDeclaration`，未知项留空由 Host 按最弱处理）**：`modes`、`models`（`owner: 'latch' | 'harness'`、`catalogue`、`wires`、`experimental`、`knownOnly`、`thinkingPerModel`、`thinkingInModel`）、`permission`（`enforcement`、`rejectionNote`）、`tools.fileMentions`（默认拒收 `fileRefs`）、`display`（`label`、`mark` 固定图标键）、`fork: 'native'`、`attachments`；Driver 顶层另可声明 `projectFolders: 'all'` 与 `folderAccess`（超 `max` 回 409 `harness-folder-limit`）、`agentContext`（`'private'` 只对当前运行可见不入公开/分叉历史；`'first-turn'` 首轮写 `agentBrief`）、`historyImport`/`historyDelete`、`terminalResume`（配 `prepareTerminalResume`）。
- **`HarnessHostOptions` 关键约束**（完整类型见 [harness.ts](../../packages/sdk/src/harness.ts)）：私有存储放 `dataDir`（`<数据目录>/harnesses/<id>`），会话临时文件放 0700 `tmpRoot`（会话删或 Host 停即清）；`cwd` 须属 `workspaces()`；时间统一取 `clock()`；`securityEvent` 中 `tool-judged` 与 `own-turn` 返回 Promise（审计写失败被拒时须取消本轮）；`personTitle` 给出人起的会话名（改名时调 `Bridge.titleChanged`），人改用 Harness 自己的命令改名后调 `titledInHarness`；`Bridge.checkPrompt` 在排队前拒绝驱动不会发送的输入；只有 `CreateTaskInput` / `PromptOptions` 带 `ownTurns` 的消息之后，驱动才可接受 [Harness 自己开始的轮次](../harnesses/commands-and-turns.md#harness-自己开始的轮次)；`modelGateway` 凭据按进程 `open`/`close` 且绝不入参数/URL/日志/消息；`turnEnded` 仅在不走模型网关（或内置调插件服务）时上报；`askUser` 在结果落盘后调 `questionSettled`；团队与提议回调（`teamRoster`/`dispatchTeam`、`teamMember`/`noteTeam`、`proposeWork`、`proposeMemory`/`proposeSchedule`/`proposeSkill`、`recallMemory`）、附件回调（`readAttachment`/`attachmentPath`/`saveAttachment` 只存引用不拷入工作区）、`trackFiles`（调用 `onAnnounced` 后驱动可先启动 Agent，提示仍等它完成）与 `extensionReportProject` 均以 Host 授权为准。

- **异步回答。** `PromptOptions.questionReply` 与 `SteerOptions.questionReply` 仅由 Host 的提问接口在校验后构造，携带助手行 ID、已确认的目标和答案序号。普通提示词、插件输入和消息里的引用文本均不触发这条路径。参见 [Codex 驱动](../harnesses/codex.md#异步提问)。
- **个人 Agent 提议。** 会话执行上下文带 `proposals` 时，Driver 可调用 `proposeMemory`、`proposeSchedule` 或 `proposeSkill`。Host 核对本人回合与来源后才可自动记忆。插件 Harness 的记忆仅作可选建议，技能和定时均须人确认。每个会话的提议通道内按 `key` 去重，来源不明时将 `external` 设为真，拒绝原因不复述内容。见[提议通道与外部记忆](../architecture/agents-and-teams.md#定义迁移家目录与基础能力)。

### Bridge 契约

完整签名见 [bridge.ts](../../packages/sdk/src/bridge.ts)。**拒绝与结果未知边界**：5xx 默认被客户端视为结果未知并复用原 `requestId` 重试；唯有 `NOT_ACCEPTED_5XX`（`agent-start-failed | agent-refused | agent-paused | agent-handshake-timeout | model-gateway-unavailable | agent-busy | audit-unavailable | presence-unavailable | agent-migration-pending`）与除 408 外的 4xx 表示**尚未写下任何用户消息、回执或队列项**（客户端丢弃 `requestId` 且 Host 释放附件）；一旦落盘任何记录后出错，必须抛不在该列表内的 5xx（如 `storage-unavailable`）。会话与审批 ID 须全局唯一（≤ 256 字符）。

| `Bridge` 方法 / 字段 | 核心契约 |
| --- | --- |
| `start` / `close` | `close` 必须等待在途执行、取消与子进程/资源彻底清理完成 |
| `listTasks` / `detail` / `taskSummary?` / `taskHead?` / `taskMessage?` / `taskRows?` / `conversationText?` | 返回稳定消息 ID 的产品 DTO 独立副本（`detail` 为完整快照非增量；定址读取供分页与局部挑选，同次读取保证总数与摘要一致；`conversationText` 按 ID 核对提示位置并保留 Host 投影所需的工具元数据） |
| `createTask` / `prompt` | 按 `requestId`（含 `firstStartGuard.hash`、`freshContext`、`teamRequest`）持久化去重；新首条引用须先等 `firstStartGuard.prepare(sessionId)` 绑定授权（ACP 发提示前再核网关租约），`seed` 会话先等 `beforeSeededStart`；L3 核对 `expectedLaunchHash`；保留 `title`（不计去重）、`personalChatInput`、`queuedAt`，`turnGuide` 仅执行侧注入不落用户消息，支持 `teamLeadWait`（起首轮时经 `waitingTask` 取任务去向）、`keepMode`、`teamReview` |
| `steer?` / `steerWithAttachments?` / `steerQueued?` | 投递前调 `options.authorize()` 并经 `beforeSteer(runId)` 以布尔值结算可能送达与否（重放回执不再触发回调）；`steerQueued` 核对目标 `runId` 仍活跃（已结束回 `prompt-required`，确认收下回 `injected`，结果未知重试严禁二次投递） |
| `cancel` / `cancelSubagent?` | `cancel` 必须等执行端真实结算才返回；带 `runId` 时在发起取消的**同一同步步**核对当前 `runId`（不符回 `false` 防误杀后续新轮）。`cancelSubagent` 配合 `Subagent.stoppable` 发出单停回 `true` 并标 `stopping` |
| `approvals` / `decide` | 并发决定仅首个生效，核对 `optionId` 归属；人的决定在 `ToolDetail.decision` 记 `via`，超时/取消记 `expired`/`cancelled` 且不带 `via` |
| `setConfig?` / `readConfig?` / `classifyConfigChange?` | `setConfig` 在异步准备后、外部发 RPC 前同步调 `options.authorize()`，仅确未生效时回 409 `task-running` 或 `configOutcome: 'not-sent' \| 'refused'`（`accountSwitch` 与 `textRecovery` 仅授内置 ACP 驱动）。`readConfig` 限空闲时重启/重读 Agent 真实值（不拿 `source: 'launch'` 持久化值充读回），期间拒收输入 |
| `readCatalogue?` / `commandCatalogue?` / `commandCatalogueState?` / `latestCommandReport?` | 不发提示词读模型选项；命令与扩展报告纯读缓存不启进程，仅在 `current()` 同步核实定义与真实目录身份后发布 |
| `liveRuns?` / `heldTaskIds?` / `remove?` / `warm?` / `releaseIdle?` / `launchPreview?` / `promptCapabilities?` | `liveRuns` O(活跃数) 供沉默检测；`heldTaskIds` 报损坏未删会话防误清关联待办；`remove` 运行中回 409 `task-running`（`original: true` 仅在 Host 已写审计后连删原会话）；`warm` 低于池上限时空闲预热不挤占他会话。`releaseIdle` 在个人主对话换下后释放空闲进程，不能中断正在执行的工作。主对话衔接按 `taskRows` 的 `recentDirectTurns` 从最近已结算的本人输入向后读取对话文本 |
| `TaskSummary.runId` / `runOutcome` / `live` | 每次新运行换新 `runId`（`^[a-zA-Z0-9][a-zA-Z0-9_.:@+-]{0,127}$`）并持久化；真实结算后写 `runOutcome`（Host 仅凭 `completed` 自动派发下一排队项）；`silenceThresholdMs`/`silent`/`level`/`permission`/`advisory` 均由 Host 生成 |

**上下文隔离与团队辅助（内置与驱动协作）**：前台续聊/追加经 `authorizeBuiltinMode` 核对实际档位；`teamPlanning`（配同次提交的 `teamPlanningRequest` 与只读 `Bridge.teamPlanningReceipt`）仅暴露当次文字与 `propose_todos` 而不污染原历史；`teamFileEdits` 在本轮编辑前调 `authorize` 与 `authorizeFileWrite` 仅放行许可内的 R1 文件写入（人手切回 `plan`/`ask` 即撤后续自动编辑资格）；声明 `clearContext: true` 的驱动收到 `freshContext: true` 时在新上下文开启本轮（若先清了旧上下文而本轮被拒，置 `contextCleared: true` 直至下条用户消息落盘）。
