---
description: 创造模式、插件市场与应用内插件资产管理：创作会话草稿、官方目录归档核验、桌面市场工作区页、从 npm / Git（HTTPS 与 SSH）/ 本机添加插件、自定义插件资产 API、逐行差异审阅、不可变代发布与安装时自动接线。
sources:
  - apps/host/src/plugin-assets.ts
  - apps/host/src/plugin-authoring.ts
  - apps/host/src/plugin-catalog.ts
  - apps/host/src/plugin-official-archive.ts
  - apps/host/src/plugin-official-catalog.ts
  - apps/host/src/plugin-official-source.ts
  - apps/host/src/plugin-package-bundle.ts
  - apps/host/src/plugin-package-review.ts
  - apps/host/src/plugin-package-routes.ts
  - apps/host/src/plugin-mutations.ts
  - apps/host/src/routes/cli-plugins.ts
  - apps/host/src/plugin-packages.ts
  - apps/host/src/plugin-npm.ts
  - apps/host/src/npm-source.ts
  - apps/host/src/plugin-tar.ts
  - apps/host/src/plugin-git-source.ts
  - apps/host/src/plugin-external-files.ts
  - apps/host/src/plugin-external-reader.ts
  - apps/host/src/plugin-external-routes.ts
  - apps/host/src/plugin-external-source.ts
  - apps/host/src/plugin-wiring.ts
  - apps/host/scripts/cleanup-plugin-generations.ts
  - packages/protocol/src/plugin-packages.ts
---
# 创造模式、插件市场与自定义插件资产

本文接续 [PLUGIN-DEVELOPMENT.md](../PLUGIN-DEVELOPMENT.md)，定义创作会话、市场分发渠道（官方目录、npm、Git HTTPS/SSH、本机目录与导出包）、应用内资产存储与逐行差异审阅，以及应用插件时的模型服务/Harness 自动接线。

## 创造模式与插件市场

从「设置 › 插件 › 创建插件…」（自动恢复未发送草稿）或新会话输入区切换至「创造模式」发起：要求本机桌面端（`host.sock`）、数据范围 `all`、`admin` + `run` 权限及支持 `pluginCreation` 的 Harness。Host 为该创作会话分配独立工作目录（仅作文件归属，非 OS 沙箱），在不改写用户消息原文的前提下向模型注入 `latch-authoring/SKILL.md`、三种示例与离线页面 SDK 声明：

| 创作目标 | 会话内草稿目录与清单 | 应用后的挂载位置与边界 |
| --- | --- | --- |
| 复用的工作方法（技能） | `latch-plugin/latch-plugin.json`（格式 1）+ 技能 `.md` | 内置 Harness 与勾选该技能的「我的 Agent」按交付能力注入上下文 |
| 工具、面板或组合插件 | 同一格式 1 清单 + 自包含 ESM `.mjs`、Markdown 或静态数据面板 | 内置 Agent 调用工具，会话右栏「＋」打开面板；Host 模块与 React 面板均为可信本机代码 |
| 交互式应用/设置/侧栏界面 | `latch-app/latch-app.json`（格式 2）+ 页面 `.ts`/`.tsx` 源码 | 双层沙箱构建与样例预览，按能力集合确认后在「应用」、设置详情或侧栏打开（见 [APP-PAGES.md](../APP-PAGES.md#草稿构建与预览)） |

回合结算后输入区与「改动」栏自动探测产物（两种草稿可并存，返回 `kinds` 与关联 `pluginIds`）；导入仅存为独立于运行版本的草稿快照（页面构建失败可把诊断一键塞回原创作会话输入框继续修改），经逐文件审阅与所需本机确认后才发布生效。导出 `.latch-plugin.json` 仅含声明与包文件，不含运行期数据或本机批准记录。

**官方精选目录（`https://github.com/latch-code/plugin-market` `main` 分支）**

- **两步无凭据拉取与内存核验**：由有权管理插件的用户打开市场、点「检查更新」或使用命令行查询时，在调用方自身的出站许可下执行（Host 启动或定时从不自发联网，并发请求合并为一次读取）：① 经受控出站读取 Git smart HTTP `info/refs` 取 `refs/heads/main` 提交 SHA；② 从 `codeload.github.com` 拉取该提交的限量 `.tar.gz` 归档，不落盘解压，直接在内存核对提交与条目、解析 `latch.catalog.json` 及全部官方插件声明、双语目录说明与源码文件（不占 GitHub REST 匿名配额，无需个人令牌）。
- **缓存、防回滚与离线恢复**：核验通过的原始归档以 0600 保存在 `plugin-packages/official-catalog.tar.gz`（Host 重启后离线按同一校验规则加载，缺失或损坏则目录为空直至下次检查成功）。运行期成功结果缓存 5 分钟（手动强制刷新重查分支，SHA 未变不重下归档）；失败后 1 分钟内自动检查直接回同一原因且不复用满期旧缓存。**防降级与篡改**：相对当前正在使用的目录，若任一官方包 SemVer 变旧或同版本内容摘要不同，整次检查判定失败并保留旧目录。
- **只读浏览与同源更新**：`GET /plugin-catalog` 向 `view` 设备直接从内存返回官方包 `id`、`name`、`version` 与双语说明（不含安装状态、不访 GitHub）。更新已有官方插件时核对 `installId`、当前草稿与发行修订，要求新版 SemVer 严格高于已下载与已应用版本；下载仅写草稿，无来源旧插件、外部同名包与未应用的本机草稿改动均受保护不覆盖。安装包不捆绑官方插件（仓库 `examples/` 仅作测试夹具与官网构建离线回退；官网 `/plugins/latch.catalog.json` 提供带 SHA-256 的静态下载清单，Host 应用时仍独立校验包结构与能力）。
- **SSH 离线转交。** 目标电脑无法获取且没有可用目录时，可由 Mac 主进程转交已核验的清单和官方包。版本与草稿保护仍由目标 Host 执行，详见 [SSH 控制面](../architecture/desktop-and-computers.md)。

### 桌面市场的工作区页面

桌面市场由内置 `latch-workspace:marketplace` 插件在 `catalog.workspacePages` 发布页面标识与接口版本（停用即撤，工作台仅挂载与当前客户端发行匹配的内置实现，iPhone/iPad 不挂载）。市场调用既有插件包管理 API（逐请求按权限核对），卡片区分已安装版本、待更新版本与待确认本地草稿，点击「配置」或「管理」直接在市场全画布工作区内打开与「设置 › 插件」同源的插件详情与内嵌设置页。

### 从 npm 仓库下载

在本机桌面端「插件市场 › 添加插件」选择 npm 来源：

- **仓库源与出站策略**：留空默认官方源；填写自定义匿名 HTTPS 源（可含路径前缀，禁含登录凭据、query 或 fragment，Host **不读 `.npmrc`**；私网源需出站许可，云元数据地址一律拒绝）须经本机 `policy.change` 确认（每次切换递增修订，明确停用 `null` 后须重启用才能查找）。
- **版本规则与单跳 CDN 例外**：支持 `name`、`@scope/name` 或精确 `@scope/name@1.2.3`（省略时取 `latest`，若指向预发布版则提示手填精确版本）。更新只能沿用该资产记录原仓库与原 npm 包名、保留同一插件 `id`，且 SemVer 严格高于已下载和已应用版本（自定义源被替换时需重确认；有本地未应用草稿时除非显式传 `replaceLocalDraft: true` 否则保留）。Host 仅请求包版本元数据与 `.tgz`，默认拒绝一切重定向；**唯一例外**为 `https://registry.npmmirror.com/` 返回的 tarball 允许单跳重定向至 `https://cdn.npmmirror.com` 同包同版同文件名（确认单同时列明两地址）。
- **零脚本内存解包与打包格式**：下载、预览与幂等回执重放均**不装 npm 依赖、不跑 npm 脚本、不激活插件**。压缩与解压各限 9 MiB、最多 256 个普通条目（拒绝符号链接、硬链接与扩展 tar 头），校验 `dist.integrity` SHA-512 SRI、包身份及疑似密钥/Host 已登记秘密值；含 TS/TSX 页面的草稿在审阅窗内自动沙箱构建。作者打包只需将桌面端导出的包文件原样存为 `latch-plugin.json`（根对象为 `{ manifest, files }`），同目录配一个 `version` 与 `manifest.version` 完全一致的 `package.json`（`latch-plugin pack` 会自动生成）：

```json
{
  "name": "@your-scope/latch-notes",
  "version": "1.0.0",
  "files": ["latch-plugin.json"]
}
```

发布前用 `npm pack --ignore-scripts` 核对 tarball 仅含 `package/package.json` 与 `package/latch-plugin.json`，再以 `npm publish --ignore-scripts` 推送至支持匿名读取与 `dist.integrity` SHA-512 摘要的仓库（预发布版加 `--tag next`）。

### 从 Git 仓库或本机添加插件

支持输入匿名 HTTPS Git 地址（含兼容 GitHub `/tree/<ref>`）、SSH Git 地址、本机绝对路径、`~/` 路径或 `.latch-plugin.json` 导出文件：

- **HTTPS Git 浅取**：遵守 Host 出站策略（禁凭据、禁重定向、云元数据即拒；本机桌面端确认本机或局域网仓库时合并添加 `host:port` 出站许可，失败自动撤回）。Host 在临时裸仓库不加载用户 Git 配置、不检出工作树，以 smart HTTP 浅取单提交读取文件（限时 25 秒、传输 ≤ 16 MiB、展开对象总和 ≤ 64 MiB），暂存时复核同一提交 SHA 与已审阅内容。无界面 Host 的 CLI 和 SSH 管理仅为所选仓库的查找、预览与暂存临时开放所需地址。许可随预览令牌过期，按原来源检查更新时重新核验，全程不改全局出站策略。
- **SSH Git 读取**：支持 `git@主机:路径`（须带用户或含点主机名）与 `ssh://[用户@]主机[:端口]/路径`（原样保存为不同来源）。有管理权的用户发起查找、预览、暂存或检查更新时，在目标电脑上调用系统 `/usr/bin/ssh`（读取用户 `~/.ssh/config`、`known_hosts`、登录 shell `PATH` 供 `ProxyCommand` 及桌面端继承的 `ssh-agent`/钥匙串，**Latch 自身绝不读取私钥文件**）；本机设备入口的首次确认单显式写明「用你的 SSH 密钥，不经 Host 的出站策略」。强制开启 `BatchMode=yes` 与 `StrictHostKeyChecking=yes`（陌生或变更主机指纹直接失败，禁转发 agent/端口/X11，禁 `LocalCommand`/`RemoteCommand` 与新建连接复用），同样执行 25 秒 / 16 MiB pack / 64 MiB 对象限额，失败仅返回固定原因枚举，不回传 `ssh` 原始输出。
- **`latch.catalog.json` 多包目录与本机读取**：仓库或目录根含 `latch.catalog.json`（`formatVersion: 1`，最多 64 条 `plugins`）时可混排源码子目录与预打包导出件（无清单时读根目录单包 `latch-plugin.json` 或 `latch-app.json`）：

```json
{
  "formatVersion": 1,
  "plugins": [
    { "id": "weekly-notes", "folder": "plugins/weekly-notes", "manifest": "latch-plugin.json", "files": ["SKILL.md"] },
    { "id": "release-notes", "version": "1.2.0", "bundle": "releases/release-notes-1.2.0.latch-plugin.json", "sha256": "<64位小写hex>" }
  ]
}
```

读取全程拒绝受保护目录、符号链接、硬链接与疑似密钥；更新复用原来源与 ref，允许重命名包内文件但须保留插件 `id` 且 SemVer 严格递增。

## 应用内的自定义插件资产

Host 声明 `catalog.features.pluginPackages`，将 `{ manifest, files: [{ path, content }] }` 持久化于私有 `plugin-packages/assets.json`（0600 临时文件 + `fsync` + 原子替换 + 目录同步；超时后若替换结果未知，普通读取回 503 `plugin-package-write-unknown`，仅原设备同 `requestId` 重试可结算并重新激活候选）。

无界面 Host 在命令行和 SSH 的插件列表中返回 `installId`。停用和卸载可直接带上该标识，无需再次审阅。即使同名插件重装了完全相同的版本，旧请求也不能改变新安装。卸载回执还绑定是否一并删除页面数据，重复查询旧回执不会清理重装后的数据。

**设备管理入口。** 只接受 `host.sock` 上已登记、有 `admin` 且数据范围为 `all` 的设备（数据范围不符时 403 `plugin-package-scope`）。浏览器与原生远端有 `admin` 也不能读源码或改插件，它们只看到已应用的插件。源码不进审计与 SSE。等待之后、写入之前复查权限。

无界面 Host 另允许本机账户通过 `latch plugin` 或桌面端 SSH 管理。命令行专用接口在 `host.sock` 上接收无设备凭据的请求，按白名单分派，沿用相同的资产校验、审阅、构建、审计和回执。需确认的管理操作由该账户授权并记录 `shell-local`，活跃 L3 期间禁止扩权。SSH 入口还绑定发起的配对设备，复核设备权限，按设备和请求 ID 查回执。写入结果未知时，使用[原请求重试](../USAGE.md#在无界面-host-上管理插件)。插件在目标电脑上运行，路径、SSH 读取和出站许可均以目标电脑为准。不能通过这些接口导入会话草稿或开启自动构建。SSH 的设置页能力见[插件自己的方法与选项](../APP-PAGES.md#插件自己的方法与选项)。自动回复须[单独授权](../usage/workbench-and-remote.md#给-agent-选电脑)，不能用命令行身份担保。

**配额与文件规则：**

| 维度 | 硬性上限与策略 |
| --- | --- |
| 单个插件资产 | 最多 128 个文件，单文件 ≤ 1 MB，技能 ≤ 32,000 字节，清单 ≤ 64 KiB，整体序列化 JSON ≤ 8 MiB |
| 全盘资产存储 | 合计 64 MiB、64 个插件、10,000 个修改回执。单独为关闭飞书自动回复保留 1 条额外回执（最多 256 字节）。每个插件 128 个已批准的执行摘要 |
| 单次 Host 运行期物化 | 最多物化 64 MiB 含 Host 模块的不可变代目录（因 Node ESM 模块缓存驻留至进程退出，不删在用代假装回收，达上限需正常重启 Host；标准启动入口在持锁确认无存活旧 Host 后清理遗留 `generations` 目录并按已应用快照重建） |
| 管理接口并发 | 全局同时最多 4 个、单台设备最多 2 个管理写请求，不排队（超限回 429 `plugin-package-busy`），另受管理操作速率限制约束 |

文件只接受包内相对路径（拒绝绝对路径、`..` 遍历、保留清单名、大小写冲突及文件与目录同名冲突），所有声明入口必须存在；可执行入口须为预构建自包含 `.mjs`（不在线装依赖、不编译 Host 或面板 TS/JSX）且全部纳入执行摘要；技能入口仅收 `.md` 或 `.txt`，禁止将脚本伪装成技能绕过代码确认。

| 路由（`/link/api` 下） | 行为概要 |
| --- | --- |
| `GET /plugin-packages` | 返回全部自定义插件资产的摘要列表（不含源码） |
| `POST /plugin-packages` | `{ requestId, bundle }` 创建草稿；ID 与内置或 `--plugin` 插件冲突回 409 `plugin-package-id-in-use` |
| `GET /plugin-packages/:id` | 返回单个资产摘要、当前草稿文件与 Host 生成的审阅报告 |
| `POST /plugin-packages/review` | 凭 `{ bundle }` 无副作用审阅本地包文件，不落盘、不激活 |
| `GET /plugin-packages/:id/review?operation=apply\|rollback\|enable&revision=…` | 审阅目标草稿、历史快照或已应用版本，附 `installId` |
| `PUT /plugin-packages/:id` | `{ requestId, baseRevision, bundle }` 更新草稿（ID 不可改，修订过期回 409 `plugin-package-changed`） |
| `GET /plugin-packages/:id/export` | 导出可再次导入的 `{ bundle }`（不含运行期存储与本机批准） |
| `POST /plugin-packages/:id/apply` | `{ requestId, revision, baseAppliedRevision, reviewedInstallId }` 应用精确草稿（含 TS/TSX 页面时须已构建成功） |
| `POST /plugin-packages/:id/enabled` | `{ requestId, enabled, baseAppliedRevision?, reviewedInstallId? }` 启停已应用快照 |
| `POST /plugin-packages/:id/rollback` | `{ requestId, revision, baseAppliedRevision, reviewedInstallId }` 回退至最近 5 个历史已应用快照之一 |
| `DELETE /plugin-packages/:id` | `{ requestId, baseRevision, deleteData? }` 撤下并移除资产（`deleteData: true` 才删页面存储） |
| `POST /plugin-packages/import`、`GET …/session-draft`、`POST`/`GET …/:id/build`、`GET …/:id/builds/:bundleHash.js`、`POST …/:id/dev` | 创作会话草稿导入、探测、双层沙箱构建、预览模块读取与开发中自动重导（见 [APP-PAGES.md](../APP-PAGES.md#草稿构建与预览)） |
| `GET /plugin-catalog` | `view` 权限：从内存读取 Host 当前生效的官方目录标识、版本与双语说明（不访 GitHub、不含安装态） |
| `POST /plugin-packages/catalog/check`、`preview`、`stage` | 本机管理端核对 GitHub 官方目录归档（`force: true` 强制刷新，失败仍回 200 附当前目录与 `failure`）、预览官方包并从已核对归档暂存草稿 |
| `GET` / `PUT /plugin-packages/npm/registry` | 读取或切换自定义 npm 源（`null` 停用，新增或换源经 `policy.change` 确认并递增修订） |
| `POST /plugin-packages/npm/preview`、`stage` | 预览 npm 包精确版本并暂存为草稿（同源更新核对 `update: { pluginId, installId, baseRevision, replaceLocalDraft? }`） |
| `POST /plugin-packages/external/find`、`preview`、`stage` | 查找 Git（HTTPS/SSH）或本机来源中的插件、凭短命 `token` 预览包文件并幂等暂存草稿 |

- **逐行差异审阅与信任模型**：审阅对比当前已应用快照与候选修订的声明、文件增删、逐行文本 diff（二进制、疑似秘密或超大改动仅列状态原因）、可执行摘要、静态线索扫描（文件/进程/网络/密钥/工具注册提示，仅作辅助不证明安全）及页面能力变化。纯技能/数据面板且不新接模型服务或 Harness 时免系统确认；Host 模块、托管服务或 React 面板的可执行内容变更时，设备入口经 `PresenceService` `plugin.package.apply` 确认一次（绑定完整草稿与执行摘要，跨重启复用，活跃 L3 期间拒批；仅改技能文字虽免新代码确认但会改变 `appliedRevision`，使关联该修订的无人值守执行授权需重确认）。应用在独立不可变代以注册表替换事务发布（激活失败回 502 `plugin-package-activation-failed` 保留旧版；Harness 启动失败保留快照并写入 `unavailableReason`；运行中 Harness 卸载回 409 `plugin-in-use`）。

## 安装时接好

应用插件包时，清单声明的 `modelServices`（非 Latch 启动的本机回环模型服务，最多 8 项）、`services[].offers`（托管服务提供的端点）与 `harnesses` 在**同一次 `plugin.package.apply` 本机确认**中自动接好（`--plugin` 命令行加载仍作为普通提供由人手动添加）：

```json
"settings": [
  { "key": "port", "title": "端口", "type": "number", "default": 8642 },
  { "key": "token", "title": "Key", "type": "secret" }
],
"modelServices": [
  { "id": "chat", "name": "本机网关", "kind": "openai-compatible", "port": { "setting": "port" }, "path": "/v1", "health": { "path": "/health" }, "key": { "setting": "token" } }
]
```

- **单次 `wiringHash` 确认**：需要新接或变更接线时，确认单逐行展示模型服务协议与 `http://127.0.0.1:<端口><path>`（托管服务标「本机服务，由 Latch 启动」，端口未设标「端口未设置，不接」）及 Harness 在 PATH 解析出的绝对路径、参数与登录命令（未装标「未安装，不接」）；参数绑定 `wiringHash` 并在确认后写入前的串行区内重算，期间发生变化回 409 `plugin-wiring-changed` 整体放弃；落地前写 `plugin.wiring.applied` 审计（写失败拒绝应用）。
- **无界面 Host。** CLI 和 SSH 在原安装审阅中列出接线，用户家目录显示为 `~/`，其他非系统目录只显示命令名和路径指纹。新增或变更接线时，提交应用或回退须带审阅时的 `reviewedWiringHash`。即使插件只有清单，Host 也按实际地址、完整路径与参数复核。仅改显示名、移除接线或沿用已批准内容均不要求额外确认。
- **归属插件与动态派生**：接好的记录带 `offer.owned`，标注「由 `<插件>` 提供」，不可在模型服务/Harness 页改地址、命令、密钥或单独删除（409 `provider-offer-owned` / `agent-offer-owned`），仅可改显示名、开关与所选模型。记录本身不存密钥：调用时动态读取 `key.setting`（未填显示「需要 Key」并回 409 `provider-key-missing`）或托管服务的实时 `lst1.` 令牌；出站许可亦在插件启用且服务监听期间由接线实时推导，不污染 `policy.json`（`port.setting` 改动后需在模型服务页点「更新地址」重确认，托管服务换端口则自动跟随）。
- **首次获取模型。** 接好的服务尚无模型时，Host 在服务就绪后读取目录。Chat、Responses 和 Anthropic 都可通过 `context_length`、`context_window` 或 `max_model_len` 报告上下文长度。Host 只为本次加入的模型预填有效整数（1,024 至 16,777,216），保留已有设置。已有模型列表的服务仍由用户在「设置 › 模型服务」刷新和选择。
- **随插件生命周期联动**：停用插件时所接记录即刻不可用（有会话在用回 409 `plugin-in-use`），重新启用即恢复原开关与模型；更新或回退按 `id` 增量增撤（撤下写 `plugin.wiring.withdrawn` 审计，写失败仍撤并附 `x-latch-audit: failed`）；卸载插件时一并删除记录（历史会话只读保留）。`GET /link/api/plugins/:id/provides`（`admin`）与页面 `latch.plugin.status()` 同步报告接线状态。
