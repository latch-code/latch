---
description: Latch 的 MCP 服务器：本机命令与远程地址的定义与秘密、本机确认与出站许可、测试、会话范围、latch-mcp 桥与工具网关、远程 Streamable HTTP 与 OAuth 2.1 登录、交互视图、各 Harness 交付、从项目导入与测试替身。
sources:
  - apps/host/src/mcp.ts
  - apps/host/src/mcp-remote.ts
  - apps/host/src/mcp-oauth.ts
  - apps/host/src/mcp-import.ts
  - apps/host/src/routes/mcp.ts
  - apps/host/src/audit-actions/mcp.ts
  - apps/host/src/tool-gateway.ts
  - packages/harness-acp/src/mcp-bridge.ts
  - packages/protocol/src/mcp.ts
  - apps/web/src/settings/McpSettings.tsx
  - apps/web/src/settings/HarnessMcp.tsx
  - apps/web/src/settings/McpImport.tsx
  - packages/harness-acp/src/wires/codex.ts
  - apps/web/src/agents/McpSection.tsx
  - packages/testkit/fixtures/fake-mcp-stdio.mjs
  - packages/testkit/src/fake-mcp-http.ts
  - packages/testkit/src/fake-oauth.ts
---

# MCP 服务器

MCP 分为两半：Latch 托管定义的服务器（调用经 Latch 记录与核对），以及各 Harness 自己配置的服务器（仅只读展示协议报告的状态，见 [Harness 自己的 MCP](#harness-自己的-mcp)，Latch 看不到其调用或 L3 Agent 自行启动的程序）。**本机命令以当前系统账户身份运行，不是 OS 沙箱。**

| 种类 | 传输 | 连接方 |
| --- | --- | --- |
| 本机命令 | stdio | Agent 一侧的 `latch-mcp` 桥在独立进程组启动它 |
| 远程地址 | Streamable HTTP | Host 是唯一客户端；需认证时在这台 Mac 上走 OAuth 2.1 |

本机桌面自动化预设见 [Mac 与 Xcode 自动化](mcp/mac-and-xcode.md)。尚未实现：已弃用的旧 HTTP+SSE 传输、需公网 HTTPS 托管的 Client ID Metadata Document、通用 `resources` 转发、内置 Harness 运行本机命令。

## 定义与秘密

存储在 `<数据目录>/mcp/`（目录 0700、文件 0600，原子写入、strict schema、排除出时间机器备份与诊断导出）：

- **`servers.json`（定义）**：
  - 本机命令：`id`（`mcp_` + 22 位）、`name`、`command`（保存时解析出的绝对路径）、`args`、普通 `env`（含值，属确认定义，设备可读）、秘密变量名列表、`projectCwd`（「在项目文件夹里启动」）、`scope`（「用在」）、`enabled`、关闭的工具列表、修订号；预设（[操控这台 Mac](#操控这台-mac)、[Xcode](#xcode)）另含 `preset` 与 `knownTools`。
  - 远程地址（`transport: 'http'`）：`url`（源与路径）、`headerNames`；OAuth 确认后另含 `oauth: { issuer, scopes, resource }`。
  - `specHash`（本机为命令+参数+普通变量+秘密名+工作目录方式的 SHA-256；远程为地址+请求头名+`oauth` 的 SHA-256）与 `confirmed`（仅本机确认通过时写入当时的 `specHash` 与秘密名/头名；测试与启动前均由 `isConfirmed` 核对一致），以及最近一次状态报告与最近 256 条设备请求回执哈希。
- **`secrets.json`（秘密值）**：秘密环境变量值、远程 `headers` 值（一律作秘密）、OAuth 凭据（`accessToken`、`refreshToken`、`clientSecret`）。读接口只回 `{ name, set, secret: true }`，从不向设备返回值（L3 Agent 仍可直接读本机磁盘或子进程环境）。
- **禁止作为秘密变量**（400 `mcp-secret-not-allowed`，须改作出现在确认单里的普通变量）：会改变程序加载行为的变量名（`SECRET_RESERVED` / `SECRET_RESERVED_PREFIXES`：`PATH`、`HOME`、`NODE_OPTIONS`、`PYTHONPATH`、`DYLD_*`、`GIT_*` 等，不区分大小写）；或值形如路径/地址（`~/`、`./`、`../`、盘符、`<scheme>://`、`file:`、`data:`、`host:port`、含第二个 `/` 或以 `/usr`、`/Users` 等系统根开头的纯路径字符串；`/` 开头的单段 base64 密钥仍允许）。
- **确切值脱敏**：长度 ≥ 8 字符的秘密变量、请求头值（含 `Bearer <token>` 拆出的裸令牌）、OAuth 令牌与客户端密钥均按原样、JSON 转义与 URL 编码登记进 `redactKnownSecrets` / `maskKnownSecrets`，覆盖日志、错误、SSE、ACP 输出、终端「加入对话」、页面构建与 Git 交付。
- **命令与命名约束**：命令经 `resolveCommand` 解析（含 `/` 的相对路径视为缺失），落在数据目录、Latch 程序目录、默认工作区或任一项目目录内回 400 `mcp-command-forbidden`；名称限 `^[a-zA-Z0-9_-]{1,32}$`、禁以 `latch` 开头、禁含连续 `__`；变量名禁用 `PATH`、`LATCH_*`、`NODE_OPTIONS`、`DYLD_*` 等保留名；表单与导入拒绝控制字符、双向控制符及不可见字符（Host schema 拒 NUL）。

## 路由、确认与审计

路由均在 `/link/api` 下；同设备同 `requestId` 同请求体幂等重放，请求体不同回 409 `request-conflict`，`baseRevision` 失配回 409 `mcp-changed`。有活跃 L3 会话运行或待审批时，本机桌面端的新增或放宽改动经系统确认继续并在确认单附活跃 L3 警告；停用与删除永不需确认。

| 路由 | 权限 | 行为 |
| --- | --- | --- |
| `GET /mcp/servers` | `view` | 返回 `{ revision, servers }`（不含秘密值） |
| `POST /mcp/servers` | `host.sock` `admin` | 新增本机命令或 `transport: 'http'` 远程服务器（或 `preset`） |
| `PATCH /mcp/servers/:id` | `host.sock` `admin`（仅 `{ enabled: false }` 或纯收紧 `disabledTools` / `scope` 允许任意 `admin` 设备） | 按单服务器 `baseRevision` 更新；跨传输种类传字段回 400 `mcp-transport`；请求头设 `null` 即移除 |
| `DELETE /mcp/servers/:id` | `host.sock` `admin` | 连同秘密值删除；`?allowance=remove` 一并收回无其他引用的出站许可 |
| `POST /mcp/servers/:id/test` | `host.sock` `admin` | 按已确认定义执行连通与 `tools/list` 测试 |
| `POST /mcp/servers/:id/oauth/login`、`logout` | `host.sock` `admin` | 发起远程 OAuth 登录（回 `{ authorizationUrl, until, server }`）或退出登录 |
| `GET /mcp/import?project=<id>` | `host.sock` `admin` | 读取所选项目各文件夹的 `.mcp.json` |
| `GET /mcp/computer`、`GET /mcp/xcode` | `host.sock` `admin` | 检测 [操控这台 Mac](#操控这台-mac) 与 [Xcode](#xcode) 预设状态（未启用回 404） |
| `GET /mcp/servers/:id/ui-resource` | `view` | 按 `sessionId`、`viewId` 读取工具声明的 `text/html*` 视图资源（≤ 512 KiB，先审计并脱敏） |
| `POST /mcp/servers/:id/ui-call` | `host.sock` `run` | 本机桌面端代理交互视图发出的工具调用（核对会话与工具开关，先审计并脱敏） |
| `POST /agents/:id/mcp` | `run` | 手动读取该 Harness 自己配置的 MCP 状态 |

### 哪些改动要确认与确认卡片

由 `widens` 统一判定（代码与去向确认一次，挂载到更多会话属于使用而非扩宽边界）：

| 类别 | 触发改动 | 处置规则 |
| --- | --- | --- |
| `spec`（本机命令） | 新增服务器；更换命令、参数或 `projectCwd`；新增、修改或移除普通变量；新增秘密变量名 | 弹本机确认 `mcp.server.apply` |
| `spec`（远程地址） | 新增服务器；更换源或路径；新增请求头名；OAuth 首次绑定、更换授权服务器、扩大 scope 或变更 `resource` | 弹本机确认 `mcp.server.apply` |
| `use` | 更换或移除已有秘密变量/请求头的值；「用在」增加 Agent、项目或扩为全部会话；重开已关工具；重新启用 | 不弹确认；先写审计，写失败则拒绝生效 |
| 纯收窄 | 改名、缩小「用在」、关闭工具、停用、删除服务器、退出 OAuth 登录 | 不弹确认；审计写失败照常执行并附 `x-latch-audit: failed` |

系统确认表单首句固定将可执行路径或远端地址排在用户自定义名称之前，秘密与请求头的值仅以哈希绑定确认参数：

| 表单理由 | 首句格式与明细行 |
| --- | --- |
| `mcp.server.apply`（普通本机命令） | 「让 Agent 运行 `<命令绝对路径>`（MCP 服务器「`<名称>`」）」；明细列出命令、参数、普通变量（含值）、秘密变量名、工作目录与「用在」 |
| `mcp.server.apply-runner`（`npx`、`uvx`、`node`、`python` 等 `RUNNERS`） | 「让 Agent 运行 `<程序文件名> <解析出的包或脚本>`（`<全文 SHA-256 前4位>`，MCP「`<名称>`」）」；解析 `--package`/`-p`/`--from`/`--spec`/`-m` 并只在中间截断，内联 `-e`/`-c` 等展示首参数加哈希，防止同前缀包名混淆 |
| `mcp.server.apply-remote`（远程地址与 OAuth） | 「让 Latch 连接 `<host:port>`（MCP 服务器「`<名称>`」）」；明细列出完整地址或授权服务器 `issuer`、请求头名（「值只发往这个地址」）、`resource`、全部 scope（不截断）及私网出站许可 |

### 审计动作

审计 `detail` 仅记录 ID、哈希、枚举、布尔与计数，绝不含服务器名称、命令、地址、参数值、令牌、code、state 或 Client ID：

| 审计动作 | 触发时机与字段 |
| --- | --- |
| `mcp.server.added` | 保存前写入（写失败不保存）；从项目导入附 `importedFrom`（项目 ID），预设附 `preset` |
| `mcp.server.changed` | 修改前写入，`kinds` 取 `spec`、`secret`、`scope`、`tools`、`enabled`、`name` |
| `mcp.server.removed`、`mcp.server.test` | 删除服务器、执行连通性测试 |
| `mcp.server.started` | 桥或内置 Harness 每次打开服务器前写入（写失败不启动） |
| `mcp.tool.called`、`mcp.tool.settled` | 每次 `tools/call` 转发前（写失败不转发；`run_steps` 附步数 `steps`）与结算后（`ok | error | cancelled | failed` 与耗时） |
| `mcp.tool.refused` | 「操控这台 Mac」参数形状核对拦截时先于回包写入，记 `reason` 枚举 |
| `mcp.server.stopped`、`mcp.prompt.got` | 会话内按「停」断桥前；转发本机 `prompts/get` 前（记提示名哈希） |
| `mcp.resource.read` | 读取远程 `ui://` 交互视图资源前，仅记 `serverId`、`sessionId` 与 `uriHash` |
| `mcp.oauth.started`、`authorized`、`failed`、`refresh-failed`、`revoked` | OAuth 流程各阶段：`authorized` 记 `registered` 与 `renewable`，`failed` 记 `reason`，`revoked` 记 `result` |

## 测试

仅在本机由人触发，且定义须与 `confirmed` 一致；结果写入该服务器的状态报告。

- **本机命令**：因测试由 Host 亲自启动进程，命令本身及参数、普通变量中的任何路径（含绝对路径、`~/`、`file:`、`--opt=path`、相对路径、`NODE_OPTIONS` 加载项、`${workspaceFolder}`，连同 `realpath` 按路径段比对）只要落在任一项目、工作树、Agent 目录、数据目录、Latch 程序目录或会话目录内，即以 409 `mcp-test-repository` 拒绝（Agent 侧经桥启动不受此限）。通过后在临时空目录以桥同款白名单环境启动独立进程组（丢弃 stderr），发零能力 `initialize` 与 `tools/list`（反向请求一律回 method not found），限时 20 秒、限读 1 MiB，随后杀整组并删目录。失败枚举：`spawn-failed | exited | timeout | protocol | list-failed | output-too-large`。
- **远程地址**：Host 连接已绑定地址执行 `initialize` → `tools/list` → `DELETE`（限时 20 秒），失败原因同下节枚举。

## 远程地址

- **地址与头校验**：仅收 `https://`，或字面写为 `localhost`、`127.x.x.x`、`[::1]` 的本机回环 `http://`；禁含 userinfo、query 或 fragment（400 `mcp-url-invalid`）。请求头名须为不重复的 HTTP token（≤ 32 个，不区分大小写），禁止 `Accept`、`Content-Type`、`Mcp-Session-Id`、`Host`、`Cookie`、`Sec-*` 等 `RESERVED_HEADERS`。
- **出站许可合并确认**：保存前经 `inspectEgress` 检查；云元数据等禁区回 403 `egress-denied`；尚未放行的回环或私网地址在同一张 `mcp.server.apply` 确认单中附「出站许可」行，通过后同一 stepup 写入 `hostEgressAllow`（审计 `policy.changed`，保存失败回滚）。删除服务器时若无其他远程服务器、模型服务或启动参数共用该许可，列表提示 `allowance`，带 `?allowance=remove` 可一并收回。
- **Streamable HTTP 客户端（`mcp-remote.ts`）**：协议 2025-06-18（兼容 2025-03-26、2025-11-25，其余判 `protocol`），客户端零能力声明；仅向确认绑定的唯一地址发请求（带可见 ASCII ≤ 256 字符的 `Mcp-Session-Id` 与协商版本），走 Host 受控出站 `fetch`，`redirect: 'manual'` 拒绝一切 3xx 重定向以防凭据外泄；单响应 ≤ 2 MiB、超时 60 秒（测试与内置列工具 20 秒），同源并发上限 8；遇 404 自动重握手一次；反向请求（sampling/elicitation/roots）每响应最多回 16 个 method not found；取消时发 `notifications/cancelled`。
- **失败枚举与会话绑定**：错误只回固定文案枚举 `auth-required`（401）、`unreachable`、`refused`（出站或重定向）、`timeout`、`protocol`、`output-too-large`、`list-failed`。返回的工具列表与结果全字段（含对象键）先经 `redactKnownSecrets`（名称含已知秘密的工具不入报告、不给内置 Harness）。每次开会话重读定义核对 `specHash`，确保地址与请求头取自同一快照；定义变更、停用、令牌失效或移出会话范围时立即关闭远程会话并中止在途请求。

## 登录

远程服务器返回 401 时，Host 作为唯一 OAuth 2.1 客户端（`mcp-oauth.ts`，MCP 授权规范 2025-11-25 + RFC 9207 `iss` 校验）在本机完成授权；Agent、桥与其他设备永不接触令牌。错误码形如 `mcp-oauth-<类别>`。仅 `host.sock` 的 `admin` 可调 `oauth/login` 与 `logout`，其他设备仅见状态枚举与到期时间。

1. **发现（零外发凭据）**：向绑定地址发无令牌 `initialize` 读取 401 `WWW-Authenticate`，拉取同源的 RFC 9728 资源元数据（挑战 `resource_metadata` 或 `/.well-known/oauth-protected-resource*`）；要求 `resource` 精确等于该服务器地址或其源（否则 `resource`），取首个 `https://` 或字面回环的 `authorization_servers`（否则 `endpoint`），scope 取挑战或 `scopes_supported`（上限 64 个）。
2. **本机确认**：首次绑定或 `issuer`、`resource`、scope 扩大时弹 `mcp.server.apply-remote`（「让 Latch 连接 `<授权服务器 host:port>`」），逐行完整列出 `issuer`、`resource`、全部 scope 与私网出站许可（`detailsLeftOut` 确保不省略），通过后先写 `mcp.server.changed`（`spec`）再更新 `oauth` 与 `confirmed`。
3. **元数据与客户端**：读取 RFC 8414 / OIDC 元数据，要求 `issuer` 精确匹配、全部端点均在 `issuer` 同源且支持 PKCE `S256`（`metadata | endpoint | pkce`）。有手填 `clientId`（改它不弹确认，写 `secret` 审计，固定回调 `http://127.0.0.1/callback`）时支持 `client_secret_basic`（RFC 6749 §2.3.1 表单编码）或 `client_secret_post`；无则走 RFC 7591 动态注册（128 位随机回调路径）；两者皆无回 409 `mcp-oauth-client-required`。远端返回的 `client_secret` 与一切令牌须为 ≥ 20 字符的 token68（防远端注入短词污染全局脱敏表）。
4. **授权与回调**：先写 `mcp.oauth.started`，在 `127.0.0.1` 随机端口开单次监听（5 分钟超时 `expired`；全 Host 并发上限 4，单服务器新登录顶掉旧登录；同 `requestId` 内存回执重放），生成 256 位 `state` 与 PKCE `S256` 挑战，将授权 URL 返回桌面端由人打开浏览器。回调只收匹配路径与 `Host` 的 `GET`：缺/错 `state` 回 400 且不写审计（限每秒 20 次防本地扫描）；校验 `iss` 与错误码，首条合法回调后拒绝重放（记 `replay`，至多 3 条），页面固定回 `CALLBACK_TEXT`。
5. **换取、续期与结束**：向令牌端点提交 `code`、`redirect_uri`、`code_verifier`、`resource`（须回 `Bearer` 且 scope 不超界），复核服务器未改未停、未登出且发起设备仍具本机 `admin`（否则 `cancelled`），先写 `mcp.oauth.authorized` 再落盘，被顶替或未保存的令牌尽力调 RFC 7009 撤销。使用时提前 60 秒或遇 401 单次并发合并续期（支持 refresh token 轮换；续期被拒、缺 refresh token、仍 401、scope 越界或 403 `insufficient_scope` 时转为需重新登录并记 `mcp.oauth.refresh-failed`）。退出登录、删服务器或改地址/授权服务器/Client ID 时先递增登录代次、清内存与 `secrets.json` 并停会话，再异步调同源撤销端点（记 `mcp.oauth.revoked`）；若 `secrets.json` 删盘失败则标 `undeleted`（期间禁新登录 409 `mcp-oauth-delete`）并在 `mcp/` 外写 `<数据目录>/mcp-ended.json` 确保重启后先抹除残留令牌。限制：进行中状态仅在内存、不调 RFC 7592 清理动态客户端、仅对假授权服务器做过自动化验证。

## 交互视图与来源

内置 Standard 仅接受来自 Host 远程 MCP 工具返回的 `mcpApp`：校验 `ui://` 格式与长度（含已知秘密或凭据形状时退回脱敏纯文本），在工具消息固定 `viewId` 与当时的服务器 `specHash`。客户端读取（`GET …/ui-resource`）或本机触发视图内工具调用（`POST …/ui-call`）只传 `sessionId` 与 `viewId`（不传裸 URI）；Host 反查原已完成工具行，复核设备权限、服务器 ID 与原 `specHash`、会话「用在」范围、Agent 插件白名单与工具开关，先写 `mcp.resource.read` / `mcp.tool.called` 审计再按原消息 URI 执行并脱敏返回。服务器配置变更后旧卡片失效；删除会话同步关闭对应远程连接。

## 用在哪些会话与 latch-mcp 桥

「用在」（`scope`）可选全部会话，或指定「我的 Agent」（含定时运行）与项目（`workspaceId`）的并集。每次启动 Agent 进程时计算可用集合并将集合及 `specHash` 摘要记入 `task.l3.started` 的 `mcpSetHash`；服务器停用、删除、变更或移出范围时立即断开运行中的桥。

每个本机或远程服务器在 `mcpServers` 中都表现为一条 `latch-mcp` 桥进程（Host 的 Node 执行 `--disable-sigusr1 -e <固定脚本> <网关套接字> <0600 令牌文件>`，`env` 为空，命令行无秘密）：

- **一次性令牌与复用**：工具网关签发 `lbt1.` 令牌写入 0600 文件（Host 仅存哈希），桥在 `initialize` 时读出即删（一次性 `server/discover` 探测收到 method not found 后回退正式握手）。无桌面浏览器提供方时，工具网关以省略桌面浏览器与模拟器握手说明的受限租约按需挂载：支持安全恢复（`session/resume` 或非自动续轮的 `session/load`）的普通 ACP 会话在未绑定[会话引用](architecture/agents-and-teams.md#跨会话只读引用conversation-references)前不启动 `latch-browser`，后续轮次新增引用时在发提示前自动恢复进程并单独暴露 `read_conversation_reference`（不支持恢复的 Harness 则首轮预挂该单工具租约）；个人 Agent 与聊天室支线按需暴露各自的协作工具（个人 Agent 会话同样含 `read_conversation_reference`）。
- **会话引用读取失败。** 网关返回固定提示，区分参数、分页、本轮缺少标记、授权不可用和读取异常，不回显参数或来源正文。Agent 可在本轮按提示修正参数后重试。
- **本机命令桥**：经网关 `mcp/launch` 拉取命令、替换 `${workspaceFolder}` 后的参数、工作目录（默认独立空临时目录防 `npx` 误载项目 `node_modules`，勾选 `projectCwd` 时为会话主目录）与纯净白名单环境（`PATH`、`BASE_ENV`、`PROXY_ENV` 加该服务器变量，绝不混入 Agent 的 `lmg1.`/`lbt1.` 凭据；**这是秘密离开 Host 写进服务器进程环境的唯一出口**），先写 `mcp.server.started` 再起独立进程组。转发 `initialize`、`ping`、`tools/list`、`tools/call`、取消、`list_changed` 与[提示](#提示)，拦截反向请求（不混入 [Agent 的提问](harnesses/sessions-and-mapping.md#agent-的提问)）；stdout 按单行 ≤ 4,194,304 UTF-16 码元的 JSONL 解析（超限杀进程）；每次调用经网关记 `mcp.tool.called` / `settled`（不传参数与结果，唯二例外：提取 `device`/`udid`/`destination` 中的大写 UUID 供 Xcode 标记「Agent 正在使用」，以及「操控这台 Mac」上报无参数值的调用 `shapes`）；已关闭工具从列表隐藏，直接调用回关闭提示（可附 `offHints`）；支持替换或 `prepend`（≤ 16 KiB）覆盖 `instructions`。
- **远程地址桥**：`mcp/launch` 返回 `remote: true` 并写 `mcp.server.started`，桥自身不联网、不起子进程，将 `initialize`、`tools/list`、`tools/call` 与取消经网关 `mcp/remote`、`mcp/cancel` 交由 Host 代理（请求头永不离开 Host）。
- **容错降级**：启动失败、30 秒未完成握手或远端不可达时，桥自行应答空 `tools/list` 并上报失败状态，会话内写一行提示而不阻塞会话建立（含要求全部 MCP 成功的 DeepSeek Harness）；stdin 关闭、令牌失效或收 SIGTERM 时杀掉服务器整个进程组。

### 桌面浏览器工具

`latch-browser` 与内置执行循环共用 Host 的工具清单、授权、审批等级和调度器。桌面端只接受固定操作，没有通用脚本、Cookie、请求正文或调试接口。用户可以在面板和小窗之间切换，收起网页不会停止调用。用户接手或网页文档变化后，旧引用失效，应先执行 `browser_read`。

- `browser_click`、`browser_type`、`browser_select` 和 `browser_navigate` 在普通操作后附带可观察到的元素变化、控制台错误、失败请求或登录提示。单次点击或提交后可以跟随本机端口间跳转或已授权的外站跳转。观察超时不重发操作。审批卡可展示操作结果和标注截图返回的新引用对应的控件摘要。网页文字位于每次新生成的 128 位随机标识边界内。登录提示来自敏感输入框、访问状态或明确的登录提示文字，单独的 404 不判定为未登录。
- `browser_read` 和 `browser_find` 为同名操作附加可用的行提示 `hint`。敏感输入保护期间只允许读取控件类型和引用，暂停查找、控制台、网络和条件等待。离开当前来源或路径，或保护期结束后再读取页面。
- `browser_screenshot` 可选 `annotate: true`，把可交互元素的 `eN` 编号画入截图。同源框架按位置换算，跨源或无法可靠换算的变换框架整体遮挡。受保护页面上的截图须单次同意，L3 外部 Harness 不能申请。密码、验证码与银行卡字段仍遮挡。
- `browser_batch` 接受一个 `tabId` 和 1 到 10 个 `steps`，支持 `click`、`type`、`key`、`select` 和 `scroll`。滚动可指定元素 `ref` 或 `direction`，例如 `{ "action": "scroll", "ref": "e5" }`。同一标签、同一来源，逐步复核并审计。受保护字段不允许批量输入。失败的 `failedStep` 从 1 计数，前面的操作可能已经生效，先核对页面再继续。

### 提示

仅本机命令声明 `prompts` 时由桥转发 `prompts/list` 与 `prompts/get`（远程桥一律拒绝）。取提示前 Host 复核定义与范围、写 `mcp.prompt.got`（含提示名哈希），并令当前 Driver 持久化会话外部内容来源标记（直到清空上下文前，该会话产出的记忆与定时提议均标为外部内容，运行中用户消息标「来自 MCP 提示」；任一前置失败即拒）。提示目录不自动并入斜杠菜单，仅显示 Harness 自身报告的命令（[会话命令](harnesses/sessions-and-mapping.md#会话命令)）。

## 各 Harness

| Harness | 交付与限制 |
| --- | --- |
| ACP 预设与自定义命令（`skills === 'server'`） | 随 `session/new`、`resume`、`load` 与分叉的 `mcpServers`（排在 `latch-skills`、`latch-browser` 之后）每服务器一桥 |
| Codex 直连 | 随 `thread/start`、`resume` 的 `config.mcp_servers` 交付（附 `startup_timeout_sec: 60`；同名覆盖 Codex 自有服务器；落盘配置仅含桥路径无令牌） |
| pi | 预设 `skillServer: false`，不接收 |
| 内置 Harness（`mcpTools`） | 仅支持已确认的远程服务器（本机命令因 L1 边界尚未实现）：每轮写 `mcp.server.started`，工具重命名为 `mcp__<服务器>__<工具>_<8位哈希>`（≤ 64 字符防碰撞），**一律判 R2**（`riskReason: 'mcp-tool'`，逐次询问无始终允许，调用后记忆提议标外部内容）；限定「可以使用」白名单的 Agent 暂未开放 `mcp:<id>` 项 |

## Harness 自己的 MCP

只读展示 Harness 经官方机器协议上报的服务器（绝不读写 `~/.codex/config.toml`、`~/.claude.json`、`~/.cursor/mcp.json` 等文件，不代跑 OAuth）。目前主要由 Codex 直连经 `mcpServerStatus/list`、`mcpServer/startupStatus/updated` 与 `hooks/list` 报告为内存态 `HarnessInfo.ownMcp`（仅留名称、状态、工具数、远程 origin，以及钩子的事件、来源、受管/启用/信任状态；需登录时仅提示安全名称的 `codex mcp login <name>`），汇总在「设置 › 扩展」（[扩展](harnesses/sessions-and-mapping.md#扩展)）。手动按「读取」（`POST /link/api/agents/:id/mcp`）在临时空目录跑一次无 thread 的 `codex app-server`（限时 60 秒；仅得名称时标 `namesOnly`，不覆盖已有会话状态）；与 Latch 同名时注明会话内由 Latch 服务器覆盖（详见 [Codex 直连](harnesses/codex.md#codex-的-app-server)）。

## 从项目导入

仅在本机桌面端（`host.sock`）只读解析所选项目各文件夹根目录的 `.mcp.json`（`mcp-import.ts`，`O_NOFOLLOW` 拒绝符号链接与多硬链接，≤ 64 KiB，strict schema 解析最多 32 个 `stdio` 或 `http`/`streamable-http` 条目，拒绝控制/双向/不可见字符，`type: "sse"` 提示未实现）：

- **零展开、零秘密带入**：`${…}` 原样展示不展开（`${workspaceFolder}` 除外）；请求头只留名字；值为 `${…}`、变量名匹配 `SECRET_NAME` 或值形如密钥的变量转为空秘密字段待人填写；命令行参数与 URL 中的疑似凭据自动清空并标注。
- **项目内路径预警**：按[测试](#测试)同款规则仅对字面落在受管根目录下的路径查文件系统（不触碰 `/net/…` 等外部挂载）：命令在项目内直接标「不能添加」，参数指向项目内现存文件标「测试会拒绝」。选中后仅预填添加表单，仍走标准 `mcp.server.apply` 本机确认并记 `importedFrom`。

## 操控这台 Mac

将人自行安装的签名版 `/Applications/CuaDriver.app`（`com.trycua.driver`，≥ 0.37.0）添加为受管本机 MCP 服务器 `computer`，默认关闭高风险工具、禁止无人值守运行并支持会话内一键停桥。[详见 Mac 与 Xcode 自动化](mcp/mac-and-xcode.md#操控这台-mac)。

### 逐次核对

桥按 Cua Driver 批处理语法解析 `run_steps` 与 `launch_app` 的无值结构形状交由 Host 逐次核对，拦截关闭/新增工具、`screenshot_out_file`、非法启动参数及任何指向 Latch 自身窗口或进程号的调用。[详见逐次核对](mcp/mac-and-xcode.md#逐次核对)。

### 给 Agent 的指引

桥在 `initialize` 以 `prepend` 方式注入 `computerRules`（禁碰 Electron/Chromium 应用、敏感界面交还给人、禁用 shell 调 `cua-driver`、走 `run_steps`）并同步写入 `latch-skills` 的 `latch-operate-this-mac`。[详见给 Agent 的指引](mcp/mac-and-xcode.md#给-agent-的指引)。

## Xcode

将 `/usr/bin/xcrun mcpbridge` 添加为本机 MCP 预设，默认关闭改写工程、执行调试代码、读取崩溃报告及新增工具（开启后按 R2 分级），禁止无人值守运行，并由桥提取设备 UUID 标记「Agent 正在使用」。[详见 Xcode MCP 桥](mcp/mac-and-xcode.md#xcode)。

## 界面

「设置 › MCP」对 `admin` 设备可见；新增与修改限本机桌面端，远端设备仅可查看与停用。秘密变量与请求头只显示名称与「已设置」；未固定版本的 `npx`/`uvx` 标琥珀色动态下载提示；失败标红、待登录/需重登标琥珀。「我的 Agent › 资料 › 运行设置 › MCP」在本机可直接切换服务器的「用在」范围。「操控这台 Mac」的工具分组、状态片与 shell 绕过标记见 [Mac 与 Xcode 自动化](mcp/mac-and-xcode.md#界面与状态片)。

## 测试替身

HTTP 替身仅监听 `127.0.0.1`，环境变量与请求头默认只记录名字、仅记录测试显式点名的值；假 ACP Agent 在 `FAKE_ACP_MCP=dsh` 下支持 `mcp <服务器> <工具> [JSON]` 与 `mcp-list <服务器>`。

| 替身路径 | 用途与可脚本化故障 |
| --- | --- |
| `packages/testkit/src/fake-mcp-http.ts`（`startFakeMcpHttp`） | 进程内 Streamable HTTP 服务器（`echo` 回显指定头验脱敏、`slow`、`big`）；支持脚本化 401/403 `insufficient_scope`、跨源元数据、错误 `resource`、3xx 重定向、404 丢会话、反向请求 |
| `packages/testkit/src/fake-oauth.ts`（`startFakeOAuth`） | 进程内 OAuth 2.1 授权服务器（RFC 8414、动态注册、PKCE、轮换续期、撤销、无浏览器 `authorize()`）；支持错/缺 `iss`、篡改元数据、拒续期、越界 scope、`expireAccess` |
| `packages/testkit/fixtures/fake-mcp-stdio.mjs`（`FAKE_MCP_STDIO`） | stdio 服务器（`echo`、`slow`、`env_names`、`where`、`FAKE_MCP_EXTRA_TOOLS`、`FAKE_MCP_LOG`）；`FAKE_MCP_MODE` 支持 `crash | silent | noisy | ask | changed` |
| `packages/testkit/src/fake-cua-driver.ts`（`writeFakeCuaDriver`） | 测试用未签名 `CuaDriver.app`（`--version` 返回指定版本，其余委派 `fake-mcp-stdio` 记录调用） |
