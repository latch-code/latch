---
description: 插件页面：formatVersion 2 的 apps 清单与能力、按能力集合的本机信任、via 核对、页面开始的会话、插件数据与迁移代、诊断、回退；草稿导入、沙箱构建与预览；不透明页面框、桥、壳层与失败码。
sources:
  - apps/host/src/app-capabilities.ts
  - apps/host/src/app-frame.ts
  - packages/protocol/src/app-bridge.ts
  - packages/app-sdk/src
  - apps/web/src/plugin-pages
  - apps/web/src/app-frame/runtime.ts
  - apps/host/src/app-data.ts
  - apps/host/src/app-diagnostics.ts
  - apps/host/src/routes/apps.ts
  - apps/host/src/plugin-package-routes.ts
  - apps/host/src/plugin-assets.ts
  - packages/protocol/src/apps.ts
  - apps/host/src/app-import.ts
  - apps/host/src/app-build.ts
  - apps/host/scripts/bundled-esbuild.ts
  - apps/host/src/app-builds.ts
  - apps/host/src/app-sdk-types.ts
  - apps/web/src/settings/NewAppCard.tsx
  - examples/release-check
---
# 插件页面

插件包 `formatVersion: 2` 可声明隔离「页面」（`apps`），Host 据此报告 `catalog.features.appPages: 1`。插件资产管理与其他扩展点见 [应用内的自定义插件资产](plugins/marketplace-and-creation.md#应用内的自定义插件资产)。

核心边界：

- 页面只在不透明隔离框中运行，无设备凭据、不能联网，框内不承载审批、本机确认、登记或 Toast（安全界面一律由框外壳层渲染）。
- 页面只经父页面的桥使用清单声明且在本机确认过的能力；每次调用依次经父页面校验、Host 按已应用清单核对 `via`、设备自身 scope 与数据范围核对。
- 页面发起的会话固定使用项目默认权限且不带私有上下文；一旦有人在会话中放宽过权限或带入私有上下文，页面不能再继续该会话。
- 页面只能访问所属插件的 Host 方法、普通设置、托管服务与登录入口；秘密与路径只在本机由 Latch 自己的编辑框修改，原值从不进入页面。
- 草稿只经 Host 的固定工具链在沙箱内构建；未应用草稿不在 Host 或可信页面中执行。

## 清单

```json
{
  "formatVersion": 2,
  "id": "release-check",
  "name": "发布检查记录",
  "version": "1.0.1",
  "description": "",
  "requires": { "appSdk": "^1" },
  "apps": [
    {
      "id": "main",
      "title": "发布检查",
      "icon": "list-checks",
      "entry": "src/index.tsx",
      "dataVersion": 1,
      "capabilities": {
        "tasks.read": true,
        "tasks.start": { "projects": "any" },
        "tasks.continue": true,
        "tasks.readOwn": true,
        "storage": ["plugin", "project", "session"]
      }
    }
  ]
}
```

- 清单用 strict schema 校验，未知字段或未知能力使整包无效。格式 2 可同时声明 `host`、`skills`、`panels`、`dataPanels`、`settings`、`services`、`modelServices`、`harnesses`。
- 格式 2 的插件名与页面标题禁含 `「」『』`、全半角冒号与换行，防止伪造本机确认的固定文案。
- 每插件最多 4 个页面（`id` 唯一）。`entry` 为包内 `.ts`/`.tsx`（由 Host 构建）或预构建 `.js` 模块；`requires.appSdk` 只接受 `^1`。
- 存储归属插件而非单页，同一插件各页面须声明相同 `dataVersion`。
- `apps[].preview.tasks`（最多 20 条 `{ title, status?, projectName? }`）仅向草稿预览的 `tasks.list` 提供样例数据，已应用页面不使用。

| 能力 | 允许范围 |
| --- | --- |
| `tasks.read` | 读取非私有、未归档的会话摘要 |
| `tasks.start` | 开始会话；`projects` 为 `any` 或 1–32 个项目 ID |
| `tasks.continue` | 继续本页面开始的会话（须同时声明 `tasks.start`） |
| `tasks.readOwn` | 读取本页面开始的会话的最后一条回复 |
| `storage` | `plugin`、`project`、`session` 的子集 |
| `plugin.methods` | 本插件 Host 模块注册的方法名（1–32 个，`^[a-z][a-zA-Z0-9_.-]{0,63}$`） |
| `plugin.settings` | `read`：读本插件选项与状态；`write`：另可写普通选项、打开秘密/路径编辑框、重启服务、打开登录 |
| `links` | `nav.openLink` 允许的来源（1–8 个）：小写 `https://<host>` 或 `https://*.<domain>`，禁含端口、路径或 userinfo |

页面挂载位置（非能力，不计入能力集合）：

- `placement: "settings"`：挂载在「设置 › 插件」详情顶部（市场内嵌详情共用），不列入「应用」，每插件最多 1 个，用于配置、凭据引导与诊断。
- `placement: "panel"`：挂载在会话右侧栏「＋」菜单与页签中（不列入「应用」），复用同一隔离框、桥与权限核对；遵循最小权限原则（配置与凭据留在设置页），我的 Agent 会话只显示该 Agent 所选插件的侧栏页。

系统不提供任何批准、授权、确认或配对类能力。

## 信任

页面信任绑定**已批准的能力集合**而非源码哈希：框本身无特权，代码更新只要不超出已批准能力即不突破边界。

- **通过设备管理入口需本机确认**：首次应用，或能力比 `approvedApps` 更宽（新增页面或能力、`projects` 扩大、存储作用域增加、新增方法名、`read` 升为 `write`、新增 `links` 来源）时，`POST /plugin-packages/:id/apply` 经 `PresenceService` 的 `plugin.package.apply` 确认，参数绑定能力集合哈希，通过后更新资产记录的 `approvedApps`。
- **仅写审计**：能力不变或收窄时不弹确认，保留原 `approvedApps`。
- **审计先行**：两类应用均先写 `plugin.package.app-trust`（`operation`、`trust: confirmed | capabilities-approved`、修订与能力哈希），写失败则拒绝应用。
- 兼含 `host` 或 `panels` 的包仍按可执行摘要确认，两者同时需要时合并为一次确认。有 L3 会话运行或待处理时，需确认的应用被拒绝。
- **确认单编码**：使用共享安全编码理由 `plugin.package.apply-pages`（受 `security-v1.json` 与 `LatchPresence.swift` 向量约束）：能力摘要置于插件名之前（`capabilitySummary`，按强度排序，≤ 48 字符不截断，多项目写作「开始会话（N 个项目）」，方法与选项排在开始会话后，超出以「等」收尾）；逐行明细（`capabilityLines`）每页一行完整列出，标题经 `escapeSecurityText`。无页面新增能力的包沿用原表单格式。
- **每次调用前置核对**（`routes/apps.ts`）：插件已启用（否则 409 `app-disabled`）→ `via.revision === appliedRevision`（否则 409 `app-revision-stale`）→ 页面存在且能力在清单与 `approvedApps` 内（否则 403 `app-capability-denied`）→ 设备 scope 与数据范围。

## 插件身份

资产记录创建时生成唯一 `installId`，写入页面所建会话的 `origin` 与数据目录 `owner.json`。

- 删除插件后以同 ID 重建，新实例拥有新 `installId`：旧会话在 `lookup` 中不可见，`continue` 与 `last-reply` 拒绝，派生给驱动的请求 ID 亦不同。
- 删除时保留的存储数据，仅当新插件声明了 `storage` 且应用/回退的本机确认写明「接上保留的数据」后才移交；接管写入结果未知时可用原请求号重试（批准绑定当时的 `installId` 与修订）。未接管前读写返回 409 `app-data-unclaimed`。

## 回退

资产记录在 `history` 中最多保留最近 5 个已应用快照（超预算先淘汰最旧项），摘要通过 `rollbackRevisions` 列出。审阅当前与目标版本、来源及能力差异后，`POST /plugin-packages/:id/rollback` 提交 `{ requestId, revision, baseAppliedRevision, reviewedInstallId }`；Host 核对安装身份与当前已应用修订未变后重新应用目标修订并保留草稿。曾批准过的可执行摘要直接复用；若目标版本页面超出当前 `approvedApps` 或需接管保留数据，仍须本机确认。存储按 `dataVersion` 自动切代。

## 会话

**开始（`POST /tasks` 带 `via: { app: "<pluginId>/<appId>", revision }`）**

- 请求体只接受 `{ via, requestId, prompt, title?, workspaceId?, harnessId?, model? }`（禁止分叉、工作树、Agent、文件引用、附件与启动前配置项），固定以项目默认权限启动且不携带私有上下文。
- 要求设备具 `run` 权限、页面具 `tasks.start` 且 `workspaceId`（默认 `default`）在允许列表内；每页面每设备每分钟限 6 次（429 `app-rate-limited`，`retryAfter: 60`）。
- 同页面同 `requestId` 已有可读会话时直接幂等返回，不计限速。
- 先写审计 `app.task.start`（插件、页面、修订、页面与请求 ID 哈希、项目、Harness），再走标准 `startSession`；交给驱动的请求 ID 由 `(app, requestId)` 派生为 UUID，避免与其他来源冲突。
- Host 在 `sessions-meta.json` 写入 `origin: { app, requestId }`、`installId` 与基于 Harness 默认模式的初始权限级别（忽略驱动自报值）；元数据落盘失败返回 503 `app-origin-unknown`，同请求重试可补写。

**继续（`POST /tasks/:id/prompt` 带 `via`）**

- 只接受 `{ via, requestId, prompt }`；要求 `tasks.continue` 且会话由当前 `installId` 的同一页面创建，单独按每分钟 6 次限速，本轮同样不带私有上下文。
- **人放宽后禁止继续**（返回 409 `app-session-changed`）：有人调过 `POST /tasks/:id/config` 改权限模式（无论成败）、给过「本会话始终允许」，或会话当前不在 Harness 默认模式 / 权限级别与创建时不同。

**私有会话隔离与读回**

- `lookup`、`last-reply`、`continue`、重放开始及 `session:` 存储在触及私有会话时一律返回 403 `app-private-session`（不区分设备数据范围）。Host 先查自身会话元数据判私有再查驱动，防止已停用 Harness 的私有会话被误判；页面创建的会话一旦由人带私有上下文续聊即永久转为私有。
- `GET /apps/:pluginId/pages/:appId/lookup/:requestId?revision=`（`view` + `tasks.start`）：返回 `found`（含可读 `sessionId`，重启后从会话元数据恢复）、`pending` 或 `not-found`。
- `GET /apps/:pluginId/pages/:appId/sessions/:sessionId/last-reply?revision=`（`view` + `tasks.readOwn`，限本页所建会话）：返回 `{ sessionId, status, runOutcome?, reply?: { messageId, text, truncated? } }`，正文上限 64 KiB。

## 存储

路径为 `plugin-data/<pluginId>/gen-<n>/data.json`（目录 0700、文件 0600，原子替换并同步目录）。键为 `(scope, key)`，其中 `scope` 为 `plugin`、`project:<projectId>` 或 `session:<sessionId>`，`key` ≤ 256 字符且无控制字符；值为有限 JSON（单文档 ≤ 256 KiB，每插件 ≤ 16 MiB、≤ 2,000 文档）。Host 内存按 LRU 最多缓存 8 个插件的文档。

| 路由 | 权限 | 行为 |
| --- | --- | --- |
| `GET /apps/:pluginId/data?scope=&app=&revision=` | `view` | 列出单个作用域的全部文档 |
| `GET /apps/:pluginId/data/status?app=&revision=` | `view` | `{ generation, dataVersion?, codeVersion, status, documents, bytes }` |
| `GET /apps/:pluginId/data/:scope/:key?app=&revision=` | `view` | 读取单文档，缺失回 404 `app-data-not-found` |
| `PUT /apps/:pluginId/data/:scope/:key` | `run` | `{ via, requestId, ifVersion, value }`；`ifVersion: 0` 要求新建 |
| `DELETE /apps/:pluginId/data/:scope/:key` | `run` | `{ via, requestId, ifVersion }` |

- **校验与限速**：`scope` 须在清单 `storage` 内；`session:` 读/写须具该会话对应权限，私有会话一律拒绝。写删每页面每设备每分钟限 60 次（429 `app-rate-limited`）。
- **乐观锁与幂等回执**：版本不符回 409 `app-data-conflict`（附当前 `version`）。同设备同 `requestId` 重试回原结果并标 `replay: true`，内容不同回 409 `request-conflict`；写入结果未知回 503 `app-data-write-unknown`。每代保留最近 7 天内最多 2,000 条回执。
- **推送与清理**：变更经 SSE `app.data` `{ pluginId, scope, key, version }`（删除时 `version: 0`）推给可读该作用域的连接（私有会话仅推 `all` 设备），不逐条写审计。删除会话时从各代移除其 `session:` 文档（仅通知 `all` 设备；单插件失败在本次 Host 运行的下一次删除时重试）。卸载插件仅在 `deleteData: true` 时删数据并记 `app.data.removed`。

### 代与迁移

生效代由已应用代码的 `dataVersion` 决定：有同版本代时取最新代；尚无任何代时首次写入建 `gen-1`；现有代均更旧时状态为 `needs-migration`（读写回 409 `app-data-migration-required`）；存在更新代而无同版本代时为 `data-newer`（读写回 409 `app-data-newer`）。回退旧代码会自动切回旧代。

- `POST /apps/:pluginId/data/migrate/lease` `{ via }`（`run`）：每插件单租约（60 秒，被占用回 409 `app-data-migrating`，期间状态 `migrating` 且只读），返回 `{ lease, fromGeneration, fromVersion, toVersion, expiresAt, documents }`。`documents` 仅交出该页声明的作用域及本设备可用非私有会话的文档；未交出文档留在 Host 并在提交时原样并入新代。
- `POST /apps/:pluginId/data/migrate` `{ via, requestId, lease, fromGeneration, toVersion, documents }`（`run`）：核对租约与版本（失配回 409 `app-data-lease-lost`）及配额上限，先写审计 `app.data.migrate`，原子生成新代并只保留编号最大的 3 代；失败或超时仍停在旧代。
- 快照 `apps[]`（`packages/protocol/src/apps.ts`）报告各已应用页面的 `status`（`ready | disabled | migrating | needs-migration | data-newer`）与模块 `bundleHash`。

## 诊断

`plugin-data/<pluginId>/diagnostics.json`（0600）按页面保留最近 200 条 `{ id, at, appId, source, code?, message }`，`message` 经 `redactKnownSecrets` 脱敏并截断至 2 KiB。`source` 取 `runtime | handshake | bridge | migration | build`（Host 拒绝的能力只记能力名）。

- `GET /apps/:pluginId/diagnostics?app=&revision=`（`view`）：读取诊断。
- `POST /apps/:pluginId/diagnostics` `{ via, source, code?, message }`（`view`）：每设备每分钟限 20 条（含 Host 自动记录的拒绝）。

## 插件自己的方法与选项

用 Mac 管理 SSH 电脑时，只有插件详情里加载的已应用设置页走专门的管理入口。主进程把 `ssh-plugin-settings` 下的请求转给无界面 Host 的 `/cli/ssh/apps`。Host 按已应用清单再查 `placement: settings`、修订、能力和方法名称。普通应用、面板与所有常规 `/apps` 请求仍使用原设备权限。页面不能借此导入会话草稿、设置秘密或授权飞书自动回复。SSH 设置页调用 `plugin.login` 时，工作台核对页面能力和用户手势后，显示目标电脑与登录步骤。操作者在目标电脑的 SSH 终端自行登录，工作台不会打开系统终端或运行登录命令，页面也不会获得终端权限。

常规设备路由挂在 `/link/api/apps/:pluginId/pages/:appId` 下，通过每次调用前置核对后，继续执行与人手操作一致的设备 scope 与本机通道检查：

| 路由 | 能力 | 设备要求 | 行为 |
| --- | --- | --- | --- |
| `POST /methods/:name` | `plugin.methods` 含 `name` | 方法 `access`；`local` 限 `host.sock` | `{ via, input }` → `{ result }` |
| `GET /settings?revision=` | `plugin.settings` | `admin` | 同 `GET /plugins/:id/settings`，秘密仅回 `{ set }` |
| `PUT /settings` | `plugin.settings: write` | `admin` | `{ via, requestId, baseRevision, values }`；仅收普通字段，含秘密、路径或未知键回 400 `invalid-input` |
| `GET /status?revision=` | `plugin.settings` | `admin` | 返回服务、模型提供与 Harness 提供的状态摘要（不含端口、路径、命令与地址） |
| `POST /services/:sid/restart` | `plugin.settings: write` | `admin` + `host.sock` | `{ via, requestId }` 重启本包托管服务 |
| `POST /login` | `plugin.settings: write` | `run` + `host.sock` | `{ via, target: { harness } \| { service }, terminal? }` |

### 插件自己的方法

- **核对与限流顺序**：页面与清单能力（403 `app-capability-denied`）→ 当前启用代已注册该方法（404 `plugin-method-not-found`）→ 设备满足 `access` → `local` 方法限 `host.sock`（403 `local-only`）→ 输入 JSON ≤ 64 KiB（413）→ 每页面每设备每分钟 `view` 120 次（与 `GET /status` 探测共享）、`run`/`admin` 30 次（429 `app-rate-limited`）→ 每插件并发上限 8 个（429 `plugin-method-busy`）→ `run`/`admin` 先写审计 `plugin.method.called`（写失败即拒）→ 执行。
- **代租约与结算**：调用持有插件该代的租约直至函数真实结束（超时返回 504 `plugin-method-timeout` 并中止 `signal` 后仍占用并发槽直至退出）；重激活发布新代后，旧代等在途调用结算再清理；Host 关闭时中止并等待在途调用。
- **结果与错误**：抛出 `Error` 回 422 `plugin-method-failed`（`message` 经 `redactKnownSecrets` 截断至 500 字）；返回值须为 ≤ 256 KiB 的 JSON，否则回 502 `plugin-method-result-invalid` 或 `plugin-method-result-too-large`。
- **登录规则**：限本机 `run`，先写审计 `agent.login.opened`，优先在 Latch 登录终端对话框运行（无则打开系统终端）。`harness` 目标对应从本插件提供添加的 Harness（未添加回 404 `plugin-login-not-found`）；`service` 目标对应[托管服务](plugins/capabilities-and-services.md#托管服务)声明的 `login` 程序名（在 PATH 解析绝对路径并以用户本人环境而非服务私有 `HOME` 执行，缺失回 409 `plugin-login-missing`，审计 `agentId` 为 `<pluginId>:<serviceId>`、`source: service`）。

## 草稿、构建与预览

草稿导入、构建与预览仅开放给本机 `host.sock` 上数据范围 `all` 的 `admin` 设备；其他设备仅见已应用页面。每次插件包或构建变化递增 `catalog.pluginPackagesVersion` 触发管理页刷新。

**创作会话与导入（`POST /plugin-packages/import`，`app-import.ts`）**

- 从「设置 › 插件 › 创建插件…」或新会话创造模式（`POST /tasks` 带 `pluginCreation: true`；旧接口 `appDraft: true` 会在首轮前写入 `latch-app/latch-app.json`、`sdk.d.ts` 与 `README.md` 骨架，失败回 409 `app-draft-folder`）产出文件后，`GET /plugin-packages/session-draft?sessionId=` 探测 `kinds` 与关联 `pluginIds`。
- **页面草稿导入**：读取会话主文件夹下 `latch-app/`。严禁符号链接与多硬链接（`O_NOFOLLOW` 并复核文件身份与真实路径仍在会话目录内，否则 400 `app-import-link` / `app-import-outside`）；只收 `latch-app.json`、`.ts`、`.tsx`、`.css`、`.png`、`.webp`（跳过点文件、`node_modules`、`.git`、`dist`、`build` 及骨架 `sdk.d.ts`/`README.md`）；拒绝 `.mjs`/`.cjs`（`app-import-module`）及含 `host`/`panels` 的清单（`app-import-code`），入口须为 `.ts`/`.tsx`；上限 64 个文件、单文件 512 KiB、总计 2 MiB（`app-import-limit`），拒绝疑似密钥（`app-import-secret`），校验图片魔数后转 base64（`app-import-image`）。保存为草稿修订（记 `source: { sessionId, dev }`，写审计 `plugin.package.changed` `operation: import`；同 ID 已被其他来源占用回 409 `plugin-package-exists`）。
- **插件草稿导入**：仅在 `pluginCreation` 会话且显式带 `kind: "plugin"` 时读取 `latch-plugin/latch-plugin.json` 及 `.mjs`、`.md`、`.txt`（`source.kind: "plugin"`），执行相同链接、秘密与限额校验，详见[创造模式与插件市场](plugins/marketplace-and-creation.md#创造模式与插件市场)。导入回执绑定设备、`requestId`、会话、类型、修订与 `installId`。
- **外部与市场来源**：从官方目录、npm、[Git 或本机](plugins/marketplace-and-creation.md#从-git-仓库或本机添加插件)添加含 TS/TSX 页面的包时，审阅窗自动触发沙箱构建（失败在原窗展示诊断与重试），确认后才切换版本；也可在详情点「编辑…」进入草稿预览。

**双层沙箱构建（`POST /plugin-packages/:id/build` `{ requestId, revision }`，`app-build.ts`）**

Host 全局串行构建，当前草稿修订已有成功构建时直接返回。esbuild 与可用的原生 `tsc` 仅解析草稿，不执行代码。

无界面 Linux `@latch-code/cli` 内置 `dist/esbuild-api.cjs` 与 `esbuild-linux-{x64,arm64}`，可离线编译格式 2 的 `.ts` / `.tsx` 页面。打包时校验下载归档的 SHA-512 和实际二进制的 SHA-256，使用缓存也核对内容。运行时只用包内工具，未附带 `tsc`，不会从上层目录查找编译器。

1. **输入与解析隔离**：各工具使用独立进程组（`node --disable-sigusr1 --max-old-space-size=512 --input-type=module -e <固定脚本>` 与可用的 `tsc`），初始环境仅 `GOMEMLIMIT=512MiB`（使用内置工具时由固定脚本设置 `ESBUILD_BINARY_PATH`），工作目录为新建 0700 空临时目录（结束后删除），60 秒超时杀整组（`timeout`）。esbuild 经 stdin 在内存接收文件，仅放行草稿内相对导入（`.tsx`、`.ts`、`/index.tsx`、`/index.ts`、`.css`、`.png`、`.webp`）及映射到 `globalThis.__latchModules[...]` 的 `react`、`react/jsx-runtime`、`@latch-code/app-sdk`（与兼容名 `@latch/app-sdk`），CSS 转 `<style>` 注入、图片转 `data:` URL，忽略草稿内一切 `package.json` 与 `tsconfig`。`tsc` 使用 Host 生成的 `tsconfig.json`（`strict`、`noEmit`、`noResolve`、`types: []`、`typeRoots: []`）并显式枚举草稿源码、SDK 声明、`@types/react` 与 `csstype`，阻断外部文件引用。
2. **macOS `sandbox-exec` 包裹**：拒绝全部网络套接字（`network*`）与 `mach-lookup`；禁止执行 Node、esbuild、tsc 以外的程序；仅允许写构建临时目录与 `/dev/null`；禁止读取 `/Users`、`/Volumes`、`/private/tmp`、`/private/var/folders`、`/private/var/root`、`/opt`、`/usr/local` 与 Host 数据目录下的文件内容（路径解析所需的目录元数据及 `/System`、`/usr/lib`、`/etc` 仍可读；非 macOS 仅第一层）。

- **产物与记录**：每页产物 ≤ 2 MiB；诊断最多 100 条（经 `redactKnownSecrets`，丢弃草稿 `src/` 之外或无文件名的 tsc 诊断）。记录存于 `plugin-packages/builds/<pluginId>.json`（0600，读取时校验产物 SHA-256；保留草稿、已应用、回退目标及最近成功构建，超限按备用 → 旧预览 → 最旧回退顺序淘汰）。写审计 `plugin.package.build`（不含源码，写失败带 `x-latch-audit: failed`）。应用或回退含 `.ts`/`.tsx` 入口的修订必须已有成功构建（否则 409 `plugin-package-not-built`）。
- **预览与开发中**：预览经 `GET /plugin-packages/:id/builds/:bundleHash.js`（`application/octet-stream`、`nosniff`，非 `sec-fetch-dest: empty` 回 403）在同一隔离框加载，但父页面挂载**绝不请求 Host** 的 `previewBridge.ts`（`tasks.list` 回样例，存储仅留内存，`plugin.settings.get` 仅回字段默认值，其余写/跳转/方法回 `preview`，`host.info()` 标 `preview: true, canRun: false, local: false`）。开启 `POST /plugin-packages/:id/dev`（仅限页面草稿）后，来源会话每次 `runSettled` 自动重导并构建；开启设备被移除、过期或失去本机全量 `admin` 资格时自动关闭开发中并写审计。

## 页面框

`pnpm build:web` 生成只含单个内联脚本（React、令牌与 UI 原语、`@latch-code/app-sdk` 运行时）的 `app-frame/runtime.html` 及记录脚本哈希的 `runtime.json`；Host 与桌面端提供前重算哈希，失配回 404 `app-frame-unavailable`。

| 提供方 | 地址与规则 |
| --- | --- |
| Host | `/link/app-frame/runtime.html`（免凭据；非本机入口要求 `sec-fetch-dest: iframe`） |
| 桌面端（本机） | `latch-frame://app/runtime.html`（经 `host.sock` 拉取并校验哈希） |
| 桌面端（远端电脑） | `latch-frame://h-<hostId>/app/runtime.html`（主进程经该电脑代理拉取并校验；`frame-ancestors` 绑定主窗口 `latch://app` 或独立窗口源，见 [桌面端与其他电脑](architecture/desktop-and-computers.md#桌面端与其他电脑)） |

响应 CSP（`appFrameCsp`）：

```
sandbox allow-scripts; default-src 'none'; script-src 'sha256-<runtime>' blob:; style-src 'unsafe-inline' blob:; img-src data: blob:; font-src data:; connect-src 'none'; media-src 'none'; worker-src 'none'; frame-src 'none'; object-src 'none'; form-action 'none'; base-uri 'none'; frame-ancestors 'self'
```

- **不透明与禁网**：无 `allow-same-origin`（`origin === 'null'`，无 Cookie/存储、不可触达父页面），`<iframe allow>` 禁用全屏、剪贴板、摄像头、定位等全部特性。`connect-src 'none'` 阻断 fetch/WebSocket；运行时在导入页面代码前删除 WebRTC、`WebTransport`、媒体流构造器及 `navigator.mediaDevices`、`connection`、`sendBeacon`（`packages/app-sdk/src/runtime.tsx`），配合 `frame-src 'none'` 防止借子框恢复。桌面端另开启 `disable_non_proxied_udp`、拒绝 `latch-frame://` 一切权限请求与框内导航/新窗口，且 preload IPC 仅响应顶层 `latch://app/`（框内无 `latchShell`）。
- **残余旁路说明**：框内尝试导航在被拦截或销毁前，浏览器可能已对目标域名发起 DNS 解析或 TCP 握手，从而外带页面已通过桥读到的数据；设备凭据与未授权的 Host 数据从不进入框内。
- **四步握手与熔断**：① 父页面以 `#nonce=<随机值>` 打开框，并凭自身凭据拉取 `GET /link/api/app-modules/:pluginId/:appId/:bundleHash.js`（`view`、`no-store`、`nosniff`，非 `sec-fetch-dest: empty` 回 403 `app-module-refused`；仅放行当前及紧邻上一已应用修订的哈希，更早回 404 `app-module-not-found`）；② 框发送唯一一次 `{ type: 'ready', protocol: 1, nonce }`；③ 父页面核对 `event.source`、`origin === 'null'` 与 `nonce` 后发 `init` 移交 `MessagePort` 与模块字节，此后忽略全部 `window` 消息；④ 运行时校验字节 SHA-256 等于 `bundleHash` 后从 Blob 导入（默认导出须来自 `defineApp`，依赖从冻结的 `globalThis.__latchModules` 解析，`@latch/app-sdk` 为[兼容标识](ARCHITECTURE.md#兼容标识)别名）。15 秒未就绪、未知消息、二次 `load` 或首屏抛错均销毁框并记诊断；累计 3 次失败（含曾渲染成功后出错）停在错误卡，仅手动「重新加载」或版本更新清零。

## 桥

`@latch-code/app-sdk` 向页面提供 `{ latch, ui }`（`APP_PROTOCOL = 1`，schema 定义于 `@latch-code/protocol` 的 `app-bridge.ts`）。

| 调用 | 所需能力 | 父页面执行逻辑 |
| --- | --- | --- |
| `tasks.list(filter)` / `tasks.subscribe(filter, fn)` | `tasks.read` | 从同步快照投影公开且未归档的会话摘要字段 |
| `tasks.start(input)` / `tasks.lookup(requestId)` | `tasks.start` | `POST /tasks` 带 `via`（无 `run` 回 `forbidden`）/ `GET …/lookup/:requestId` |
| `tasks.continue(id, input)` | `tasks.continue` | `POST /tasks/:id/prompt` 带 `via` |
| `tasks.readReply(id)` | `tasks.readOwn` | `GET …/sessions/:id/last-reply` |
| `storage.get/list/put/delete` / `storage.onChange` | `storage`（对应作用域） | 调存储 API 带 `via`；转发本插件已声明作用域的 SSE `app.data` |
| `view.getState/setState` | 无 | 仅保存在当前标签页内存（JSON ≤ 64 KiB），跨重载与热更新保留 |
| `nav.openSession(id)` | 无 | 限本设备可见且非待审批/待提问的会话；须有即时用户手势且框未被遮盖，否则 `forbidden` |
| `nav.openLink(url)` | `links` | 限 `https:` 且源匹配 `links`、有即时手势且框未遮盖，由壳层在框外打开 |
| `diag.report(message)` | 无 | `POST /apps/:pluginId/diagnostics`（`source: 'bridge'`） |
| `host.info()` | 无 | 返回 SDK 版本、主题、离线状态、`canRun`、可见 Harness `{ id, name }` 与 `local` |
| `plugin.call(name, input)` | `plugin.methods` 含 `name` | `POST …/methods/:name`（`latch-plugin types` 生成 `AppPluginMethods` 字面约束） |
| `plugin.settings.get()` / `set(values, baseRevision)` | `plugin.settings` / `write` | `GET` / `PUT …/settings`（SDK 自动生成 `requestId`） |
| `plugin.settings.edit(key)` | `plugin.settings: write` | 有即时手势且未遮盖时由壳层弹出单项原生编辑框，关闭后回 `{ saved }` |
| `plugin.status()` / `plugin.services.restart(id)` | `plugin.settings` / `write` | `GET …/status` / 本机 `POST …/services/:id/restart` |
| `plugin.login(target)` | `plugin.settings: write` | 本机且有即时手势时 `POST …/login` |

- 父页面先做参数与清单能力预检（未声明直接回 `capability-denied`）及限速镜像（`BRIDGE_LIMITS`：会话 6/min、存储写 60/min、诊断 20/min、方法 120/min），Host 仍做权威校验。写请求遇 `unknown` 时错误附原 `requestId` 供幂等重试。
- 断线推一次 `offline`（附末次列表），重连同步后推全量列表。应用、回退、启停或删除触发 SSE `app.updated` `{ pluginId }`：修订或 `bundleHash` 变化时重建框并迁移 `view` 状态；若新版本握手/首屏失败则回退展示本标签页上次成功渲染的旧修订产物（桥调用因修订过期被拒，仅作只读展示）。

## 壳层

- **路由与生命周期**：存在已启用独立应用页时显示「应用」入口（`apps/<pluginId>/<appId>`），打开期间会话栏保持挂载；插件停用即刻销毁入口、框、端口与订阅。页面发起的会话在列表与页头标注「来自 <页面名>」。
- **设置页（`placement: "settings"`）**：渲染于插件详情顶部，按运行时上报的 `{ t: 'height', px }`（0–20000）在 120–1200 px 间自适应高度（超出框内滚动）；存在设置页时通用「选项」折叠为「原始选项（高级）」，全部健康的托管服务折叠为「托管服务与日志」（异常或待操作时自动展开）。
- **会话侧栏页（`placement: "panel"`）**：在会话右栏（手机为会话信息页）打开，切页签保留挂载、关页签销毁；前端按不可变 `bundleHash` 做最多 16 项 / 16 MiB 的内存 LRU 缓存并合并并发拉取。
- **焦点遮罩、防连点与快捷键**：页头（标题、版本、重载、诊断、本机停用与回退）位于框外。壳层出现 `[data-secure]` 安全界面、遮盖对话框或 Toast 时对框设 `inert`（`secureCover.ts`）。从页面切回会话时审批与提问卡重走 320 ms 待命防双击误触。框内仅转发真实按下的 Esc（手机返回）与带即时手势的 Cmd/Ctrl（仅限开关侧栏或打开设置）。`needs-migration` 时具 `run` 的设备在隐藏框内取租约跑完 `migrate` 提交，只读设备显示「数据需要更新」。
- **尚未实现**：iPhone/iPad 原生 App 不执行插件代码、不挂载页面框，仅列出已启用页面并提示在手机浏览器打开。

## 示例：发布检查

[`examples/release-check/`](../examples/release-check/) 是一个按会话草稿目录（`latch-app.json` 与 `src/`）组织的完整格式 2 页面插件，放进会话的 `latch-app/` 即可导入、沙箱构建、预览与应用。它示范了隔离页面的六项标准实践：

- **先落盘请求号再发起创建**：调用 `tasks.start` 前先把新生成的 `requestId` 同时写入标签页内存 `view.setState` 与跨设备共享的 `plugin` 作用域 `pending` 文档，再以同一 `requestId` 调 `tasks.start`。即使响应超时或断线返回 `unknown`，重开页面后凭 `tasks.lookup(requestId)` 查询或以原 `requestId` 重试，均不会重复创建会话。
- **重开页面自动续接**：页面初始化时读取 `pending` 文档，已有 `sessionId` 则直接订阅跟踪，尚未拿到 `sessionId` 则调用 `tasks.lookup` 补齐状态。
- **乐观锁版本化写入**：调用 `storage.put(scope, key, value, { ifVersion })` 更新共享检查单；遇到 409 版本冲突时错误对象携带最新 `version`，交由用户在界面选择保留哪一侧修改，不静默覆盖他人记录（新建时传 `ifVersion: 0` 防止并发抢写覆盖先写入的一方）。
- **结算后拉取最终回复**：在 `tasks.subscribe` 回调中观测到本页发起的会话满足 `running === false` 且已有 `runOutcome` 时，再调用 `tasks.readReply(sessionId)` 读取最终文本（最多 64 KiB）。
- **从已有快照推导项目与 Harness**：桥不单独暴露全局项目目录接口，页面从 `tasks.subscribe` 可见的会话摘要提取 `projectId`、`projectName` 与 `harnessId`，并结合 `host.info().harnesses` 展示可读的 Harness 名称；Harness 未登录等 Host 内部原因只映射为下节的固定失败码，不向页面暴露内部细节。
- **离线与只读设备降级**：`host.info()` 或订阅通知处于 `offline` 时界面切换为纯只读展示；`canRun === false` 时隐藏或禁用开始与继续按钮，`local === false` 时一开始就禁用本机专属的秘密编辑、服务重启与登录按钮。

## 失败码

父页面（`plugin-pages/model.ts`）将 Host 响应映射为固定失败码，隐藏 Host 原文（仅 `failed` 透传插件方法自身脱敏后的 `message`；预览桥另回 `preview`）：

| Host 响应或本机判定 | 页面收到的失败码 |
| --- | --- |
| 422 `plugin-method-failed` | `failed`（带插件方法自己的 `message`） |
| 504 `plugin-method-timeout` | `timeout` |
| 403 `app-capability-denied`、409 `app-revision-stale`、409 `app-disabled`、清单未声明 | `capability-denied` |
| 其他 401/403、其他 409、设备无 `run`、缺少手势或框被遮挡 | `forbidden` |
| 429 或超出父页面镜像限速 | `rate-limited` |
| 400、413、409 `app-data-conflict`（带当前 `version`）/`request-conflict`/`plugin-settings-changed` | `invalid-input` |
| 404 | `not-found` |
| 设备离线 | `offline` |
| 5xx、网络错误或请求超时 | `unknown`（附原 `requestId` 供重试） |
