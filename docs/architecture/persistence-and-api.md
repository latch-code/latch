---
description: 数据目录持久化布局、单会话存储与崩溃恢复、10 个配置串行锁域与请求回执去重、数据保留清点与审计脱敏视图、全量签名导出、多端增量同步以及完整 HTTP API 路由权限矩阵。
sources:
  - apps/host/src/server.ts
  - apps/host/src/session-routes.ts
  - apps/host/src/attachment-routes.ts
  - apps/host/src/model-usage-routes.ts
  - apps/host/src/plugin-package-routes.ts
  - apps/host/src/routes
  - apps/host/src/access.ts
  - apps/host/src/audit.ts
  - apps/host/src/audit-view.ts
  - apps/host/src/audit-labels.ts
  - apps/host/src/audit-fields.ts
  - apps/host/src/data-entries.ts
  - apps/host/src/data-inventory.ts
  - apps/host/src/data-export.ts
  - apps/host/src/traffic.ts
  - apps/web/src/settings/DataSettings.tsx
  - apps/web/src/deletionCopy.ts
  - packages/core/src/store.ts
  - packages/core/src/node-kit
---
# 持久化、锁域、数据导出与 HTTP API

本篇汇总 Host 数据目录的持久化布局、单会话文件存储与崩溃恢复、10 个配置串行锁域与幂等回执契约、数据保留清点与导出规则，以及 `/link/api` 完整路由与权限矩阵。

## 持久化与恢复

### 数据目录文件清单

- 格式修订号 15，保留第 9 版的同事聊天历史、第 10 版的聊天室问题提醒，第 12 版在聊天室记录中增加 `replies`，第 13 版在交接记录中增加 `direct`，第 14 版允许聊天室的严格记录保存 `plan.mode: "answer"`。第 15 版加入个人对话记忆来源、可选建议标记、`autoMemoryOff`、推断片段和自动记录的审计类型。工作项可保存版本化交付证据与验收回执。`projects/ledger.json` 和 `projects/governance.json` 分别保存项目协作记录和治理配置。`projects/worktree-cleanups.json` 保存设备范围内的工作树回收请求摘要、批次指纹和回执。回执过期后保留不可重放的请求标识摘要。`settings.json` 保存已经停用的项目 ID。`projects/coordinators.json` 保存项目统筹、项目记忆、各期对话索引与写入回执。`agents/session-follows.json` 仅存设备和来源标识、关注条件、游标、提醒与回执，无会话正文。两者均用 `AgentJournal` 串行写入。升级前应先备份完整数据目录。
- 聊天室消息可附 `plan` 和 `asksPerson`，待办可附 `roomSource` 与 `reviewed`。共享摘要、普通快照、私有设备窗口与导出使用各自的投影，不能把个人角色或跟进记录并入项目摘要。

数据目录本身权限 `0700`（非符号链接、属当前用户），所有私有目录与原子写入临时前缀登记于 `apps/host/src/data-entries.ts` 的 `PRIVATE_ENTRIES`。

| 路径 | 职责与权限约束 |
| --- | --- |
| `identity/host-key.pem` | Host P-256 身份私钥（`0700` 目录 / `0600` 文件） |
| `auth/devices.json`、`revocations.jsonl`、`offline-enrollments.json` | 设备登记 v2（仅存凭据 SHA-256）、撤销日志、未使用离线连接码哈希（`0600`，strict） |
| `host-format.json`、`host.json`、`host.lock`、`desktop-launch.json`、`host.log` | 写入格式修订号与审计动作摘要、运行实例通告、单写者协作锁、桌面启动记录与后台追加日志（均 `0600`，见 [host.json 与数据目录锁](host-and-paths.md#hostjson-与数据目录锁)） |
| `audit/audit.jsonl`、`audit.jsonl.checkpoint` | 哈希链审计日志：并发记录合并一次写入与 fsync，落盘后才确认；超 1 MiB 后保存检查点加速冷启动并在后台补齐前段校验，链断裂拒绝一切新写入（`audit-chain-broken`） |
| `policy.json` | 本机安全策略（strict schema，带外修改自动检测并记审计） |
| `settings.json`、`project-context.json`、`customization.json`、`shortcuts.json`、`prompt-templates.json` | 默认偏好、项目与多文件夹、ACP Agent 定义、离线项目校验上下文、外观修订与回执、快捷键、提示模板（秘密相关为 `0600`） |
| `providers.json`、`web-search.json`、`gateway/`、`usage/` | 模型服务与联网搜索密钥（`0600`，绑定源与路径）、网关用量账本与 strict `0600` 预算汇总、非网关轮次统计 |
| `plugin-settings/`、`plugin-services/`、`plugin-packages/`、`plugin-data/<pluginId>/` | 插件普通值与秘密值（strict `0600`）、托管服务固定端口 `ports.json` 与 `0700` 家目录、自定义插件资产与页面沙箱数据 |
| `mcp/servers.json`、`mcp/secrets.json`、`mcp-ended.json` | MCP 服务器定义、秘密值与登出待清理标记（`0700`/`0600`） |
| `sessions-meta.json`、`session-folders.json`、`general-home.json`、`history-imports.json`、`task-create-receipts.json(.log)` | 跨 Harness 会话元数据与审批/取消/交付/配置回执、自有会话文件夹映射、通用家迁移记录、历史接入回执、最近 4,096 条跨机建会话回执日志 |
| `sessions/runtime-store/`（`runtime.lock`）、`harnesses/<id>/acp-store/`（`acp.lock`） | Standard 与 ACP 的每会话单文件存储：`index.json`（顺序、删除墓碑与建会话回执）+ Standard 的 `sessions/<id>.json`（整份替换）或 ACP 的 `sessions/<id>.jsonl`（只追加）；另含 `harnesses/quota-resets.json`（额度重置幂等回执） |
| `queues.json`、`questions.json`、`review-notes/`、`session-reviews/`、`snapshots/`、`attachments/`、`file-references/` | 排队输入、提问与异步回答回执、行级反馈、跨 Agent 会话审查、每轮文件快照、分片附件私有存储、会话提及路径索引 |
| `agents/`（`custom.json`、`mentions.json`、`agent-batches.json`、`plugin-triggers.json`、`plugin-replies.json`、`github-wakes.json`、`rooms/`、`avatars/`）、`automations.json`、`handoffs/handoffs.json`、`work/`（`items.json`、`threads/`、`teams.json`、`team-presets.json`）、`native/` | 我的 Agent 生态、定时、交接、待办/讨论/团队/编制以及手机中继配置与目录信任 |

### 启动次序、单会话增量落盘与崩溃恢复

- **两段启动次序。** `pnpm start`：获取 `host.lock` → 核对无未取锁运行实例 → 清理插件旧代并加载 `--plugin` → （macOS）按需构建确认组件 → `startServer` → 写 `host.json`。`startServer` 内部严格按序：校验 `0700` 数据目录 → 打开并校验审计链 → Host 身份 → `policy.json` → 设备与撤销重放 → 运行目录 → 配置/MCP/插件设置 → 时间机器排除 → TLS 材料 → 启动目录与项目可用性 → 挂载插件与 Harness → 打开监听入口 → 写 `host.started` → 写 `project-context.json`。
- **每会话一个文件，崩溃后读到的总是某次完整提交。** 所有配置写入采用「同目录临时文件 → fsync → 原子 rename → 目录 fsync」；损坏配置报 500 `config-corrupt` 并保留现场。会话存储先写变更的会话文件，再写 `index.json`，确保回执绝不早于所属会话落盘：
  - 单会话文件损坏仅挂起该会话（计入 `heldTaskIds`，阻止待办误删关联），不影响其他会话；索引不一致或损坏直接拒绝启动且不改文件。旧单文件 `runtime.json` / `acp.json` 迁移逐字节核验一致后删除原文件。
  - Standard 每次提交整份替换会话文件，≥ 8 MiB 的会话异步计算 SHA-256。
  - ACP 的会话文件是只追加的记录（`packages/core/src/node-kit/session-log.ts`）：一次提交把变更的记录与一行提交行（带覆盖整次提交的 CRC-32）一次写入并 `datasync`，代价只随变更量增长。打开时从末尾找到最后一个校验通过的提交，其后的内容视为中断的写入，下次写入时截去（其中若有完整却校验不过的提交，先留一份到 `unlisted/`）；中途任一提交校验不过则挂起该会话。过时记录超过现有内容一倍时在会话空闲时重写文件。旧版的 `sessions/<id>.json` 照常读取，启动 10 秒后在后台逐个改写，新文件读回无误后才删除旧文件。
  - ACP 启动时只解析每个会话的概要记录（标题、状态、选项与「哪些行没有结算、有没有附件」等），消息行留在文件里，到有人打开、发送或需要恢复时才整份载入；搜索、预览与导出只从文件挑出要用的行，不载入会话。消息行的损坏因此在第一次读到时才发现，同样只挂起该会话；文件句柄不足等读取失败回 503 `storage-unavailable`，下次读取重试。

| 恢复与重试场景 | 状态机契约 |
| --- | --- |
| 重试创建 / 输入 / 审批 / 取消 | 同设备同 `requestId` 同参跨重启返回原会话或原回执（`replay: true`）；同号异参返回 409 `request-conflict`；已删会话重试创建返回 410 `task-deleted`。 |
| Host 崩溃或重启恢复 | 遗留的运行中、待审批或未完工具批次一律转 `interrupted`，旧审批作废且绝不自动续跑；已启动无结果的工具标 `TOOL_OUTCOME_UNKNOWN`（要求先人工核对副作用，绝不自动重放），未启动标 `TOOL_NOT_STARTED`。 |
| 存储提交失败 | 250 ms 与 1 秒后各重试一次，仍失败则只取消这个会话的运行，并以 503 `storage-unavailable` 拒绝它的操作（磁盘已满会写明）；其他会话照常，读取不受影响。未写入的内容留在内存，按 1、2、4、8、15 秒的间隔继续重试，下一次操作也会立即重试，成功一次即恢复，不需要重启。外部会话或索引已进入持续重试时，较早写入的失败不会拒绝后来请求的重试，后来请求等待实际写入结果。索引写不进去时只有创建与删除会话等需要索引的操作被拒绝。被拒绝的创建不留会话，被拒绝的删除保留会话，没有写入的输入不会发出；同一 `requestId` 重试按此重新执行。 |

### 10 个配置串行锁域与并发互斥次序

Host 不使用全局大锁阻塞无关操作，而是按职责划分为独立的串行与互斥域：

1. **10 个配置串行域（`SerialDomain`，定义于 `apps/host/src/routes/registry.ts`）**：`policy`、`devices`、`providers`、`agents`、`workspaces`、`preferences`、`web-search`、`plugins`、`mcp`、`customization`。路由经 `context.serial` / `context.serialIn(domain, caller, scope, op)` 进入对应域队列，**进入锁内第一步自动调用 `recheck` 复核设备未撤销且仍持有目标 `scope`**；设备撤权并行穿透，长耗时出站探测在落盘前于锁内再次复核。
2. **项目与仓库互斥（`workspaces` + `repositoryHolds`）**：项目文件夹增删与会话启动共享项目读写检查；同一 Git 仓库的交付写入、分支切换与工作树移除经 `repositoryHolds` 互斥串行（更新窗口提交后统一拒 409 `host-updating`）。
3. **存储级独立队列**：每个会话存储（`runtime.lock` / `acp.lock`）、单个聊天室（`AgentRoomStore`）、单条待办/团队文件、附件迁移与校验队列、插件应用数据（按 `pluginId`）各自独立串行，绝不交叉互等死锁。

## 数据、保留与导出

`routes/data.ts` 下的清点、审计查阅与全量导出横跨所有私有会话与设备，**统一强制 `admin` + `dataScope: 'all'`**（否则 403 `agent-scope-required`）。

- **数据清点与保留期（`data-inventory.ts`）。** 会话/待办/Agent/审计/设置与运行日志默认保留至用户删除；改动快照每会话留最近 20 轮、每项目 ≤ 2 GiB；已删记忆保留 7 天撤销期；未发草稿与中断上传保留 60 分钟；定时留最近 50 次运行与 256 条结果，交接超 8 MiB 淘汰最旧已结项；用量明细按月保留 90 天；已撤/过期设备登记 90 天后清理（撤销记录永留）；插件包留 5 版、应用数据留 3 代、外观留 20 个修订。`POST /link/api/data/sizes` 仅用 `lstat` 不跟随链接有界统计（20 万条目 / 16 层上限）。

### 审计记录

`GET /link/api/audit/records`（`audit-view.ts`）倒序分页读取已落盘确认行，每行重过 strict schema 校验（不合即停）：动作中文名由 `audit-labels.ts` 全量类型覆盖，detail 字段由 `audit-fields.ts` 强制标注 `show`（枚举/布尔/计数原样显示）、`short`（公开 ID 与公开事实哈希截前 8 位）或 `hidden`（由密钥或中继秘密派生的哈希一律隐藏），漏标任何新动作或新字段均在编译期报错，绝不向客户端返回原始 detail 或完整哈希。

### 导出全部

仅限本机桌面端主进程经原生面板选定目录并用设备密钥签名（`via: 'export'`）调用 `POST /link/api/data/export`（`data-export.ts`）：先写 `data.exported` 审计（失败不导出），以 `O_EXCL | O_NOFOLLOW` 在新建独占子目录写出 `0600` 文件与 `manifest.json`（每写一个文件前复核目录 `dev:ino` 与设备权限，取消或失败仅删本次新建子目录并记 `data.export.result`）。仅按白名单导出会话消息文字（不含工具输出与思考）、Agent 指令与记忆、待办与讨论、外观/模板/项目路径并经 `redactKnownSecrets` 二次脱敏；**模型密钥、MCP 定义与秘密、Harness 命令与环境变量、设备凭据、中继密钥、Host 私钥、审计原始记录、附件与快照正文永不导出**。

### 删除说了什么

确认文案统一由 `apps/web/src/deletionCopy.ts` 按真实行为生成：**删除会话**经 `removeSessionRecords` 清理 Latch 对话、附件与快照，对支持删除的外部 Harness 同步请求清理其本地副本（接入会话仅在当次勾选并先写审计时才删原会话；项目文件仅在显式勾选确认计划时删未跟踪临时产物；审计与用量保留）；**移除项目**仅从列表解绑，磁盘文件与会话不动；**删除 Agent** 清除定义、记忆与提议，家目录按用户选择先导出或永久删除，历史聊天保留。

删除会话时，`GET /tasks/:id/worktrees?preview=1` 将未提交文件和 Git 忽略文件分开计数。扣除未改动的 `.worktreeinclude` 副本后仍有忽略文件时，工作树至少按 `dirty` 保护。仅有整目录忽略的 `node_modules`、`dist`、`test-results`，且检查未发现敏感文件名、未提交改动、待保护提交或阻断项时，可返回 `generatedFolders` 按目录名汇总。目录名不能证明内容可再生成。

有忽略文件时，`previewOnly` 表示还没有核对文件版本。用户选中要丢弃的仓库后，客户端通过 `GET /tasks/:id/worktree?folderId=…` 获取完整清单，核对 `listingDigest`，再用绑定文件版本的 `digest` 提交。清单变化要重新选择，预览指纹不能授权丢弃。只要有仓库要保留，就按 `selected` 明确列出要释放的仓库，防止先清临时文件使其他仓库变空后也被释放。全部可安全释放时仍可用 `clean`。后台回收条件不变。

临时产物预览在回合结束后最多等待 4 秒让文件记录结算。若同时选择清理临时产物和显式丢弃整棵工作树，Host 先核对完整的临时产物计划，再跳过已确认整树丢弃的目录，只单独清理其余文件。清理回执按设备和请求号区分，使用同一请求号改选文件或改动整树排除范围会返回 `request-conflict`。工作树释放失败时，可到项目残留中重新核对。

## 多端同步

Host 约每 40ms 合并会话增量推向订阅 SSE 连接；断流不取消后台运行，重连经 HTTP 快照与 `?history=tail` / `GET /tasks/:id/history?before=` 分段补齐（详见 [STREAMING.md](../STREAMING.md)）。`GET /traffic`（或 `pnpm latch traffic --json`）在内存中统计 SSE 帧字节、排空积压、事件循环延迟归因与慢读取次数（仅含数字、枚举与会话 ID，重启清零）。

## HTTP API

接口根为 `/link/api`（内部协议，不承诺跨版本兼容；桌面主窗口要求同 `HOST_API_VERSION`）。

- **统一守卫次序与四阶段分发。** 请求依次经过：Host/Origin 检查 → 认证 → 设备 `scope` 与 `dataScope` → 监听入口限制（`isLocalListener` 仅对 `host.sock` 为真）→ 本机确认（仅 `PRESENCE_ACTIONS`）→ 先审计 → 执行（任何异步等待后 `recheck`）。`handleApi` 按 `routes/index.ts` 顺序在四个切面询问各 `RouteModule`：① `screen` 连接准入（大块传输专用连接、已撤销手机隔离、配对连接隔离）→ ② `unauthenticated` 免凭据路由（登记、续期、`host-proof`）→ ③ `authenticated` 原生连接正文验证窗口 → ④ `route` 已授权业务路由（均在 `apps/host/test/route-guards.test.ts` 逐条钉住）。无凭据 `host.sock` 以匿名 CLI 身份审计，仅限调用下表注明「或匿名 / 匿名 CLI」的路由。请求体上限：建会话与输入 `256 KiB`、配置与目录 `128 KiB`、默认 JSON `32 KiB`。

### 连接、设备、确认与数据路由（`server.ts`、`routes/devices.ts`、`routes/native.ts`、`routes/cli-admin.ts`、`routes/data.ts`）

| 路径（省略 `/link/api`） | 准入与权限 | 说明 |
| --- | --- | --- |
| `GET /health` | 公开 | `{ ok, hostId, apiVersion, uiMode, runtime? }` |
| `GET /host-info`、`POST /host/state` | 无凭据，仅 `host.sock` | 实例核验信息；主进程与启动器状态上报（页面请求拦为 403） |
| `POST /host-proof` | 无凭据，仅 HTTPS（按 IP 限流） | 证书轮换时由 Host 身份私钥签发新证书绑定证明 |
| `/enrollment-info`、`/enrollment-invitation`、`/enrollments…` | 免凭据（同源/同入口，完成需设备签名） | 设备登记流程（重名自动加序号送系统确认） |
| `POST /credentials/challenge`、`…/renew` | 已登记设备（含待续期） | 设备凭据挑战与续期（`POST /login` 与 `/pair` 固定 410） |
| `PATCH` / `DELETE /devices/current` | `view` | 重命名或撤销当前设备 |
| `GET /devices`、`DELETE /devices/:id` | `admin` 或本机匿名 | 设备列表与撤销他端 |
| `PATCH /devices/:id`、`PATCH …/name`、`GET /enrollments` | `admin`（扩权/扩 `dataScope`、改他人名与查待批登记限本机，扩权需本机确认） | 调整设备权限与数据范围 |
| `POST /pairings` | 本机 `admin` 或本机匿名 | 签发回环 / HTTPS / SSH（绑定 `publicKey`，L3 活跃时 409 `presence-blocked`）一次性邀请 |
| `GET /presence/pending`、`POST /presence/decide` | 仅 `host.sock` 匿名 CLI（带设备凭据 403） | Linux `latch confirm` 读取预览并按 `nonce` + `previewHash` 批准/拒绝 |
| `/cli/fs/browse`、`/cli/projects…`、`/cli/harnesses…`、`/cli/providers…` | 仅 `host.sock` 匿名 CLI（带设备凭据 403） | 在线 CLI 与 SSH 控制面专用：扩权写入在 L3 活跃时拒 409 `presence-blocked`，先审计再落盘 |
| `/cli/plugin-packages…`、`/cli/plugin-catalog`、`/cli/plugins…`、`/cli/apps/:pluginId/pages/:appId/…` | 仅无界面 Host 的 `host.sock` 匿名 CLI（带设备凭据 403 `cli-only`，其他监听入口 404，自动构建 `/dev` 403 `local-only`） | 暂存、构建、安装和管理插件包，调用已应用的设置页。按 `listener: cli`、`via: cli` 与 `stepup: shell-local` 留审计，不返回密钥。活跃 L3 期间扩权回 409 `presence-blocked`，仍允许停用、卸载、关闭自动回复与收紧工具信任 |
| `/cli/ssh/plugin-packages…`、`/cli/ssh/plugin-catalog`、`/cli/ssh/plugins…`、`/cli/ssh/apps/:pluginId/pages/:appId/…` | 同上，另核验主进程绑定的邀请配对设备，须有效且保有 `view`、`run` 与全部数据范围 | 审计与回执关联该设备，排队后复核授权。仅设置页的 `view` 方法可自动调用，其他方法须用户手势。远程登录请在目标电脑终端操作 |
| `POST /plugins/lark/auto-reply/prepare`、`GET` / `PUT /cli/ssh/plugins/lark/auto-reply` | 无界面 Host。登记走配对设备认证连接，查询和提交走 SSH 控制面的 `host.sock` | [飞书自动回复](security-rules.md#插件话题回复原消息)单独授权。提交须匹配 60 秒内该设备唯一一次有效登记，安装或启用插件不代为授权 |
| `GET /native/info`、`/native/relay-files`、`/native/pairings…`、`/native/relays…`、`/native/relay-requests/:id`、`POST /native/relay-setup-terminal`、`PUT /native/official-relay`、`DELETE /native/directory` | 本机 `admin`（`info` 允许任意 `admin` 或本机匿名；`test` 允本机匿名；`relay-setup-terminal` 另需 `run` + `all`；加中继需本机确认） | 手机配对二维码与中继转发管理（[RELAY.md](../RELAY.md)） |
| `/native/pairing`、`/native/verification…`、`/native/revocation…`、`/native/address-book`、`/native/proximity`、`/native/bulk(-upload)` | 原生链路连接设备 | 手机验证窗口、撤销证明、连接簿与受控大块传输 |
| `GET` / `DELETE /confirmations/:id` | 发起该确认的本机设备 | 查询或取消进行中的本机确认票据 |
| `GET /audit/head`、`GET /audit/hash?seq=` | `view` | 审计哈希链检查点 |
| `GET /audit/records`、`GET /data`、`POST /data/sizes`、`/data/export…`、`/data/agent-folders…` | `admin` + `all`（导出全部与导出已删 Agent 家目录另限本机桌面主进程签名） | 数据清点、审计脱敏查阅、全量导出与遗留家目录清理 |

### 会话、看板与工作树路由（`server.ts`、`session-routes.ts`、`routes/branches.ts`）

| 路径 | 准入与权限 | 说明 |
| --- | --- | --- |
| `GET /snapshot(?part=attention)`、`GET /events`、`GET /tasks/:id`、`GET /tasks/:id/history` | `view`（按 `dataScope` 与正文窗口实时裁剪投影） | 全局快照、40ms 合并 SSE 事件流、会话详情与游标分段历史 |
| `POST /tasks`、`GET /tasks/by-request/:requestId`、`GET /handoff-target` | `run`（`pluginCreation` 限本机 `admin` + `all`；私有来源分叉/编辑另需 `all`） | 创建会话（L3 写启动审计）、跨机创建回执核对、跨电脑交接目标探测 |
| `POST /tasks/:id/prompt`、`/tasks/:id/queue…`、`/tasks/:id/questions/:qid/answer` | `run`（读排队编辑正文另需 `view`；私有会话另需 `all`） | 发送或入队消息（`queue` 可带 `sendAt`，[到点发送](routing-and-sessions.md#排队输入)）、队列增删改调序、`steer` 追加、`interrupt` 打断并发送、`resume` 一键恢复与 `clear` 批量清理、回答表单或提交异步回答（携带所见的 `asyncReply`） |
| `PATCH` / `DELETE /tasks/:id`、`POST /tasks/batch`、`POST /tasks/:id/attend` | `run`（`attend` 的 `opened` 仅需 `view`；私有会话另需 `all`） | 元数据修改、带可选临时产物/工作树释放的删除、批处理与看板已读核对 |
| `POST /tasks/:id/cancel`、`…/stop-subagent`、`…/stop-background`、`…/keep-waiting`、`…/computer-stop` | `view` | 停止运行（`force` 须带 `runId`）、停子 Agent、停一项后台工作、推迟静默提示、停止本机操控工具 |
| `POST /tasks/:id/background-command` | `run`（私有会话另需 `all`） | 先审计，再把 `messageId` 那条追加所等的前台命令转到后台；已经结束或转不了答 `409 command-not-movable` |
| `POST /tasks/:id/warm` | `run` | 先审计，再为空闲的外部 Harness 会话提前启动进程：每会话每分钟至多一次，与 Agent 预热共用每设备与全机上限；不合适只答 `{ accepted: false }` |
| `POST /approvals/:id` | 拒绝 `view`；批 R1 `approve:standard`；批 R2 `approve:elevated`；批 L3 `run` | 串行审批决定与可选拒绝附言 |
| `POST /tasks/:id/config`、`GET …/config-requests/:rid`、`POST …/check` | 修改与核对 `run`（放宽 Standard 档位另需对应批准权）；查回执限原设备 `view` | 会话配置变更与空闲只读核对 |
| `POST /search`、`GET /prompts`、`PUT` / `DELETE /prompts/:id` | 搜索与读模板 `view`；写删模板 `admin` | 会话正文搜索与提示模板 |
| `GET /workspaces/:id/(folder-)branches`、`POST …/branches/switch`、`/tasks/:id/worktree(s)…`、`/workspaces/:id/worktree(s)…`、`/worktree-cleanup-policy` | 读分支与策略 `view`，切换与工作树操作 `run`（除读策略外均需 `files`，私有工作树需 `all`） | 分支读取与安全切换、单仓/多仓工作树检查、释放与自动回收策略 |

多仓项目的 `GET /workspaces/:id/worktree` 若返回 `selectionKey`，新会话 `POST /tasks` 和草稿 `POST /workspaces/:id/files/search` 可带 `worktree: { from: "selected-head", selectionKey, folderIds }`。使用本次预检的有序目录摘要和 1–8 个不重复的 `ready` 文件夹 ID。目录列表变化或创建时所选仓库不可用，拒绝开始并要求重新选择。重试保留原请求号和整个选择。未指定范围的 `worktree: true` 保持原行为。

### 项目与协作路由

个人 Agent 的 `PATCH /custom-agents/:id` 可带 `autoMemory`、`baseRevision` 与 `requestId`。关闭开关单独提交时属于收紧权限。Host 在同一次日志写入中记录对话来源和新记忆，先完成 `agent.memory.proposed` 及 `agent.changed`（`via: automatic`）审计。自动写的前后摘要只覆盖该 Agent 的记忆与提议。提议以来源键去重。保存或忽略时可传 `expectedKind: 'memory'`，Host 在回执查找后拒绝处理其他类型，提议淘汰后原请求仍可重试。查看 `GET /custom-agents/:id/proposals` 时，仍在记忆列表的自动记录带 `automatic` 和 `memoryId`。分层和使用范围见[个人对话记忆](agents-and-teams.md#人格共享画像与记忆)。

以下路径均在 `/link/api` 下。功能探测使用 `projectCoordinators`、`sessionFollows`、`roomCollaboration`、`agentPersona` 与 `workItemReview`。具体检查见[项目统筹和个人协作](project-coordination.md#项目统筹)。

| 路径 | 协议 |
| --- | --- |
| `/workspaces/:id/ledger` | GET 项目决议、摘录、提议和已返回的只读结果。要求查看和项目文件权限。 |
| `/workspaces/:id/excerpts`、`/workspaces/:id/proposals`、`/workspaces/:id/decisions` | POST 编辑确认后的项目资料，要求查看、运行、全部数据权限和有效来源。记入项目决定用 `kind: "decision"`、`roomId`、`messageId` 指向用户在同项目聊天室发布的答复或决定，随请求附 `requestId`、`baseRevision`、`milestone` 和可选的 `workItemId`。 |
| `/workspaces/:id/proposals/:proposalId/transition` | POST 接纳、忽略、指定执行人、只读启动、核对启动和确认完成。指定、启动与重查要求全部数据权限。 |
| `/work/items/:id/proof`、`/work/items/:id/rework` | GET 当前证据，POST 退回。沿用待办和来源会话可见性，禁止复用过期凭据。 |
| `/workspaces/:id/coordinator` | GET 读授权范围内的对话，PUT 指定或变更统筹，DELETE 解绑。子路由 GET `role` 预览角色，POST `messages` 发送，POST `retire` 换期或核对未确认的首条消息。 |
| `/workspaces/:id/memories` | GET、POST、DELETE 读写项目记忆，个人和共享模式分开。 |
| `/agent-context/inspect`、`/agent-context/follows` | POST 核对一次只读预览，或按 `requestId` 开始、停止、确认跟进。先审计读取和新增，再返回内容或开放持续观察。 |
| `/work/items/:id/review` | POST 核对所有来源并记录人的验收。 |
| `/agent-rooms/:id/messages` | 支持 `roomDirectMentions` 时，网页和桌面端在普通发言中点名已入室的本机成员时，纯文字 POST 可带 `expectedMentions`。Host 核对项目、全体成员和按首次提及顺序去重的回应人，变化时拒绝。该预览参与请求幂等核对，仅约束初次投递。多人点名中忙碌的成员单独排队。手动选择回应人时单独提交 `plan`。 |
| `/agent-rooms/:id/messages`（决定与答复） | POST 发送 `requestId`、`text`、成员回复的 `replyToId` 和 `plan`（含 `mode`、`workspaceId`、全体 `audience`、实际 `responders`）。`decision` 只记录决定，`answer` 请成员继续，每条已完成的回复只接受一次。旧客户端的 `clarify` 返回 409。需全部数据范围、`view` 和 `run`。不可混用附件、文件或会话引用、打断指令和其他寻址字段。详见[聊天室协作](project-coordination.md#会话依据跟进与聊天室协作)。 |
| `/agent-rooms/:id/control` | POST 携带 `requestId` 和 `action`：`stop`、`retry`、`pause`、`resume` 或 `continue-limit`，要求 `view`、`run` 和全部数据范围，返回聊天室详情。`resume` 带停住行的 `messageId` 时只放行这一步，可用的行在摘要的 `held` 里，见[聊天室自己往下走](project-coordination.md#聊天室自己往下走)。Host 仍接受旧客户端的 `ignore-question` 与 `restore-question`，不再提供 `roomQuestionDismissal`。聊天室的 `compactThroughRevision`、消息的 `questionState` 与控制审计字段从 Host 数据格式 10 起支持。 |
| `/agent-context/receipt` | POST 只读核对本设备原请求是否已有持久回执。聊天室答复用 `kind: "post"`、`roomId`、`requestId`、`replyToId` 和原 `mode`。仅返回请求号、操作种类和能否确认。聊天室、私有待办和跟进要求全部数据权限，项目验收还核对该待办对本设备是否可见。查不到回执保持未知。 |

### 领域模块与系统配置路由（`routes/*`、`server.ts`）

| 路径 | 模块与准入权限 | 关联机制 |
| --- | --- | --- |
| `/tasks/:id/files/…`、`/workspaces/:id/files/…`、`/files/:handle…` | `files/index.ts`：读 `view`；树与搜索需 `files`；编辑 `run` + `files`（受保护/源码需 `approve:elevated`）；`/local` 限本机 | [会话文件](host-and-paths.md#会话文件)、[改动与文件编辑](security-rules.md#改动与文件编辑) |
| `/attachments…` | `attachment-routes.ts`：读 `view`，上传与绑定 `run` | [附件](security-rules.md#附件) |
| `/tasks/:id/changes…`、`…/outputs…`、`…/turns/:tid/(undo\|redo)`、`…/review-notes…` | `routes/changes.ts`、`review-notes.ts`：读 `view` + `files`，写 `run` + `files`（丢弃全部未提交改动限 `host.sock`） | [改动与文件编辑](security-rules.md#改动与文件编辑) |
| `/tasks/:id/git…`、`/workbench/delivery` | `routes/git.ts`：读 `view`，写 `run`（状态/暂存/日志/历史需 `files`，私有需 `all`） | [Git 与工作树](security-rules.md#git-与工作树) |
| `/tasks/:id/terminals…`、`/workspaces/:id/terminals…`、`POST /harnesses/update-terminal` | `routes/terminal.ts`、`agent-update.ts`：仅 `host.sock`、`run` + `all`（更新终端另需 `admin`） | [终端](security-rules.md#终端) |
| `POST /browser-provider/access` | 本机 `host.sock` 的当前桌面提供者和 `admin`，复核会话归属和项目 | 新建保留登录的标签或单次打开本机自签证书前，先写 `browser.access`。只记录会话标识、操作、项目摘要和可选的来源与证书指纹组合摘要，审计失败时拒绝。 |
| `POST /browser-provider/input`、`POST /browser-provider/input-result` | 当前桌面提供者，限 `host.sock` 登记的 `admin` 在该入口使用，复核会话可见与提供者身份 | 前者以独立响应等待一次性密文，后者回报填写结果。最长 90 秒，不进入工具事件流。 |
| `POST /tasks/:id/browser-input` | 已配对 TLS 或已验证原生连接，`view`、`run`、`all` 及会话可见性 | 仅在桌面开启一次授权后，标签列表为合格设备附带来源、字段类别、有效期、一次性公钥和请求标识。先写 `browser.input` 审计再发放或转交。每次授权只投递一次，重复的同设备同号同密文在有效期内只取结果，失联或超时提示先核对网页。无输入内容落盘。 |
| `/browser-provider/…`、`/tasks/:id/browser-tabs`、`/simulators…` | `routes/browser.ts`、`simulators.ts`：提供者限本机 `admin`，模拟器限本机 `run` + `all`，标签列表 `view` | [设备与浏览器](security-rules.md#设备与浏览器) |
| `/work/items…`、`/work/proposals…`、`/work/items/:id/posts…`、`GET /work/remote-posts` | `routes/work-*.ts`：读 `view`，写 `run`（私有或 `@` Agent 需 `all`；`remote-posts` 限本机桌面 `view` + `run` + `all`） | [待办](routing-and-sessions.md#待办)、[跨机派活跟进](desktop-and-computers.md#单页多机切换聚合视图跨电脑交接与跨机派活) |
| `/teams…`、`/tasks/:id/team`、`/team-presets…`、`/handoffs…`、`/tasks/:id/reviews…`、`/conversation-references…` | `routes/teams*.ts`、`handoffs.ts`、`session-reviews.ts`：读 `view`，写 `run`（私有对象或借用个人 Agent 需 `all`） | [团队与交接](agents-and-teams.md#团队与交接) |
| `POST /automations/:id/run` | `routes/automations.ts` 要求 `run` + `all`。声明 `automationResultRetry` 时支持可选的 `fromResult`，先按设备和请求查回执，再核对原结果与定时修订。 | [从结果卡再次运行](agents-and-teams.md#从结果卡再次运行) |
| `/custom-agents…`、`/agent-deliveries…`、`/agent-dispatch/options`、`/automations…`、`/agent-rooms…`、`/github/(status\|wakes\|link-summaries)`、`GET /github/avatars/:login`、`/tasks/:id/side-questions`、`/tasks/:id/source-replies…`、`/lark-conversations` | `routes/agents.ts`、`automations.ts`、`agent-rooms.ts`、`server.ts` 等：除 `GET /github/avatars/:login` 按观察来源要求 `view` + `files`/`all`（只读 Host 预热内存 LRU，绝不发新出站）外，其余全部强制 `dataScope: 'all'`，读 `view`、写 `run`（[更换 Harness](agents-and-teams.md#更换-harness-与模型)与[本人派活](routing-and-sessions.md#派活确认) `/custom-agents/:id/dispatch` 的读写都需 `view` + `run`；`link-summaries` 另校验目标实际出现在该会话/聊天室正文中并走内存 LRU 缓存，不返正文评论；开启直接回复与替答决定另需本机 `admin` + `approve:elevated` + 本机确认；聊天室远端回写限本机桌面） | [我的 Agent](agents-and-teams.md#我的-agent-与定时)、[聊天室](security-rules.md#聊天室) |
| `/history/…`、`/harnesses/:id/(login-status\|login-terminal\|logout)`、`/quota/refresh`、`/agents/:id/quota/reset…` | `routes/history.ts`、`agent-login.ts`：历史接入需 `run` + `all`；登录与额度需 `run`（开登录终端限本机） | [HARNESSES.md](../HARNESSES.md) |
| `/apps/:pluginId/…`、`/app-modules/…`、`/ui-modules/…`、`/plugin-catalog`、`/plugin-packages…`、`/plugins…` | `routes/apps.ts`、`plugin-*.ts`：面板与目录读 `view`；资产包管理限本机 `admin` + `all`；插件设置 `secret`/`path`、服务重启/换端口与工具信任放宽限本机 | [PLUGIN-DEVELOPMENT.md](../PLUGIN-DEVELOPMENT.md)、[APP-PAGES.md](../APP-PAGES.md) |
| `/providers…`、`/provider(-origins\|-checks)`、`/(harness\|model-service)-offers`、`/agents…`、`/acp-registry`、`/extensions`、`/workspaces…`、`/folder-grants`、`/mcp…`、`/policy`、`/preferences`、`/customization…`、`/(model-)usage`、`/model-(spend\|prices\|budgets)`、`/host/update-window…`、`/traffic`、`POST /diagnostics` | `server.ts`、`routes/mcp.ts`、`customization.ts`：配置写需 `admin`；改默认 Harness、默认模型或其模型来源先写审计，写败即拒绝；填密钥（另需 `secrets`）、新地址/自定义命令/新增放宽 MCP/加文件夹与克隆（另需主进程签名）、保存 Harness 的模型来源（`gateway`）、更新窗口（`run`）与诊断导出均限 `host.sock` | [模型网关](security-rules.md#模型网关)、[路径与项目目录](host-and-paths.md#路径与项目目录) |
