---
description: 插件开发总览与快速开发食谱：类型源、插件工程与 latch-plugin CLI、加载与清单、插件设置、插件对象与 Cordis 生命周期、执行修订、技能、界面与数据面板、页面 Host 方法及子文档导航。
sources:
  - packages/sdk/src
  - packages/core/src/registry.ts
  - packages/protocol/src/plugin-packages.ts
  - packages/protocol/src/plugin-panels.ts
  - packages/protocol/src/ui.ts
  - packages/ui/src/plugins.ts
  - apps/web/src/panel/sessionContext.ts
  - apps/host/src/plugin-settings.ts
  - apps/host/src/plugin-settings-schema.ts
  - apps/host/src/routes/plugin-settings.ts
  - apps/web/src/settings/PluginSettingsGroup.tsx
  - apps/host/src/plugin-project.ts
  - apps/host/src/plugin-dev-reload.ts
  - apps/host/src/plugin-cli
  - apps/host/scripts/build-plugin-sdk.ts
  - apps/host/scripts/build-plugin-cli.ts
  - src
  - examples
---
# Latch 插件开发

一个插件包可组合提供技能、工具、面板、隔离页面、模型 Provider、本机/托管服务、连接载体与完整 Harness。作者只经 `PluginContext` 注册能力；Host 用 Cordis fiber 统一管理插件贡献与逆序清理（全仓仅 `packages/core/src/registry.ts` 导入 `cordis`）。

**插件是可信本机代码，不是沙箱。** Host 模块与托管服务拥有 Host 进程的系统账户权限，React 客户端面板拥有当前工作台页面的权限；工具审批、路径检查、出站策略、错误边界与内容摘要确认均不提供操作系统隔离。客户端面板文件会下发给所有已登记、具查看权限的设备，严禁放入密钥、环境变量值或 Host 私有数据。唯有格式 2 的[插件页面](APP-PAGES.md)在不透明隔离框内按能力集合运行。

| 专题文档 | 覆盖范围 |
| --- | --- |
| 本文（插件开发总览） | 类型源、[快速开发食谱](#快速开发一个插件扩展步骤食谱)、`latch-plugin` 工程、包清单、`settings`、`LatchPlugin` 生命周期与执行修订、技能、面板、页面 Host 方法 |
| [能力与托管服务](plugins/capabilities-and-services.md) | 工具注册与 `R0/R1/R2` 风险分级、`pluginToolTrust`、五档权限档位、`ModelProvider`、本机模型服务、托管服务（`lst1.` 令牌与触发我的 Agent）、提供 Harness、完整 `HarnessDriver` 与 `Bridge` 契约 |
| [创造模式与插件市场](plugins/marketplace-and-creation.md) | 创造模式、官方目录归档核验、桌面市场工作区页、从 npm / Git（HTTPS 与 SSH）/ 本机添加插件、应用内自定义插件资产 API、逐行差异审阅、`安装时接好` |
| [插件页面](APP-PAGES.md) / [连接载体](TRANSPORT-PLUGINS.md) | 格式 2 隔离页面框、双层沙箱构建、`via` 桥与存储迁移；自定义连接载体 `TransportDriver` |

**类型源。** 接口签名以源码为准，文档仅记录签名之外的运行时契约。仓库内 workspace 使用 `@latch-code/sdk` 与 `@latch-code/protocol`；仓库外独立工程使用发布的 `@latch-code/plugin-sdk`（构建为自包含 ESM `.mjs`，不含 `AppError`）。

| 入口 | 内容与边界 |
| --- | --- |
| `@latch-code/sdk`（[packages/sdk](../packages/sdk/)） | [plugins.ts](../packages/sdk/src/plugins.ts)（`LatchPlugin`、`PluginContext`、Provider、Tool）、[harness.ts](../packages/sdk/src/harness.ts)（`HarnessDriver`、`HarnessHostOptions`）、[bridge.ts](../packages/sdk/src/bridge.ts)（`Bridge`）、[errors.ts](../packages/sdk/src/errors.ts)（`AppError`）、[define.ts](../packages/sdk/src/define.ts) |
| `@latch-code/sdk/plugins`、`./harness` | 纯类型子路径（不含 `AppError`）；根包 [src/](../src/) 再导出为兼容入口 `latch/plugin-sdk`、`latch/harness-sdk`（及旧名 `harness-link/plugin-sdk`） |
| `@latch-code/protocol/types` | 浏览器 DTO 与 [plugin-panels.ts](../packages/protocol/src/plugin-panels.ts)（无 React 依赖的 `SessionPanelProps`、`ContextPanelProps`，工作台类型检查保障与 `@latch-code/ui` 一致） |
| `@latch-code/plugin-sdk`（`pnpm build:plugin-sdk`） | 外部插件入口 [author.ts](../packages/sdk/src/author.ts)：汇总插件/Harness/Bridge/面板类型（[panels.ts](../packages/sdk/src/panels.ts)）与 `definePlugin`、`defineHostModule`，无 workspace 依赖、不含 `AppError` |
| `@latch-code/plugin-sdk/page` | 页面全局类型声明（`@latch-code/app-sdk` 与 `.css`/`.png`/`.webp` 模块），暂存时同步写入 Host 沙箱类型检查用的 `APP_SDK_DTS`（[app-sdk-types.ts](../apps/host/src/app-sdk-types.ts)）；页面源码顶部写 `/// <reference types="@latch-code/plugin-sdk/page" />` |
| `@latch-code/plugin-sdk/testing`、`./node` | 零导入跨平台测试桩 [testing.ts](../packages/sdk/src/testing.ts)；仅用 `node:` 内置模块且公开签名不暴露 Node 类型的辅助库 [node/](../packages/sdk/src/node/)（由 esbuild 打进插件产物） |

## 快速开发一个插件（扩展步骤食谱）

开发或修改一个外部插件包时，按以下五步顺序推进，每一步都有明确的完成判据：

1. **用脚手架初始化工程**：运行 `npx @latch-code/plugin-cli init <目录> --id <插件id> --name "<显示名>" --template <模板>`（多插件仓库加 `--workspace`，在 `plugins/<id>/` 下管理子包）。插件 `id` 仅用小写字母、数字与连字符，发布后不可更改；若包含格式 2 页面，`name` 与页面标题不得含 `「」『』`、冒号或换行。
2. **在 `latch-plugin.json` 声明清单与边界**：需要隔离设置页（`placement: "settings"`）、会话侧栏页（`placement: "panel"`）或独立应用页时选 `formatVersion: 2` 并填 `"requires": { "appSdk": "^1" }`，纯技能/工具/托管服务可选 `1` 或 `2`。将用户填写项写入 `settings`（凭据一律声明为 `"type": "secret"`，绝不硬编码进 `config` 或源码）；长期后台网关写入 `services` 并用 `{port}`、`{tokenFile}`、`{secretFile:<key>}` 占位；本机模型服务与 CLI Harness 分别写入 `modelServices`、`harnesses` 以支持[安装时接好](#安装时接好)。
3. **按目录分工实现模块与单文件页面**：
   - **Host 模块（`host/host.ts`）与托管服务（`service/*.ts`）**：用 `defineHostModule` 编写，在 `activate(context)` 内读取 `context.settings.get(key)` / `secret(key)`（**首次启用时必填项可能尚未填写，`activate` 必须允许空配置安全启动**），注册工具、方法或能力，凡创建定时器或连接立即登记 `context.onDispose`。查找可执行程序用 `context.findCommand`，执行子进程或回环转发用 `@latch-code/plugin-sdk/node` 的 `runCommand`、`startLoopbackRelay`、`serveHealth`。通过 esbuild 打成自包含 ESM 输出到 **`lib/*.mjs`**（严禁输出到 `dist/` 或 `build/`，Host 读取包来源时会跳过它们），错误直接抛普通 `Error`。
   - **格式 2 页面（`src/*.tsx`）**：每个页面写进 `src/` 下的**单个 `.tsx` 文件**（如 `src/settings.tsx`），顶部加 `/// <reference types="@latch-code/plugin-sdk/page" />`，默认导出 `defineApp(...)`。**切勿把 Host 模块源码放进 `src/`**（Host 页面沙箱会对包内所有 `.ts`/`.tsx` 做无 `node_modules` 解析的 `tsc` 检查）。
4. **生成字面类型并跑通离线检查**：每次改动 `latch-plugin.json` 的 `settings` 或页面的 `plugin.methods` 后运行 `npx latch-plugin types` 更新 `src/latch-plugin.d.ts`；在 `test/*.test.ts` 中用 `@latch-code/plugin-sdk/testing` 的 `createTestContext` 编写单测并运行 `npm test`；构建 `lib/*.mjs` 后运行 `npx latch-plugin check`，确认清单 schema、SemVer、文件大小与数量、包内相对路径、疑似密钥扫描全部以退出码 `0` 通过。
5. **在临时数据目录热重载或打包实测**：
   - 验证 Host 模块、工具与服务：在 Latch 仓库运行 `pnpm start:demo -- --port 0 --data-dir <临时目录> --workspace <临时目录> --plugin <插件目录> --plugin-watch`，改动后 300 ms 自动切换新代；测完执行 `pnpm stop -- --data-dir <同一临时目录>`。
   - 验证格式 2 页面、`安装时接好` 与本机确认：`--plugin` 启动参数不构建页面也不触发自动接线；运行 `npx latch-plugin pack` 生成 `releases/<id>-<version>.latch-plugin.json`，在桌面端「设置 › 插件 › 导入文件…」审阅并经本机确认安装后实测。

## 插件工程

`@latch-code/plugin-sdk` 与 `@latch-code/plugin-cli` 版本统一记录于 [npm-packages.ts](../apps/host/src/plugin-cli/npm-packages.ts)（未发布本地改动可用 `pnpm build:plugin-sdk && pnpm build:plugin-cli` 产出的 `dist/npm/*.tgz` 测试）。CLI 直接复用 Host 的包读取与校验源码（`plugin-external-reader.ts`、`plugin-package-bundle.ts`、`plugin-packages.ts`）。

| `latch-plugin` 子命令 | 作用 |
| --- | --- |
| `init <目录> [--id] [--name] [--template] [--workspace]` | 生成单插件工程或 `plugins/<id>/` 多插件 workspaces 仓库（含 `build`、`test`、`typecheck`、`types`、`check`、`pack` 脚本；`--workspace` 根带 `npm run release`） |
| `types [目录]` | 按清单生成字面类型增补 `src/latch-plugin.d.ts`（增补 `LatchPluginSettingsMap`、`LatchPluginSecretsMap` 与 `AppPluginMethods`；清单非法时报错不写） |
| `check [目录]` | 执行 Host 同源规则（schema、SemVer、路径、体积、文件数、密钥扫描与包校验器）；`0` 通过、`1` 违规、`2` 参数错误 |
| `pack [目录] [--out <目录>]` | 输出 `releases/<id>-<版本>.latch-plugin.json`（供桌面导入）与 `releases/npm/`（`files: ["latch-plugin.json"]`），打印 SHA-256 |
| `catalog [根目录] [--check]` | 汇总 `releases/` 与 `plugins/*/releases/` 各插件最高版本写入 `latch.catalog.json` 的 `bundle` 条目（保留手写源码条目）；`--check` 校验是否过期 |

| 脚手架模板 | 初始结构 |
| --- | --- |
| `basic`（默认） | 格式 1：`src/host.ts` → `lib/host.mjs` 注册一个示例工具 + `SKILL.md` |
| `settings-page` | 格式 2：`host/host.ts` 读选项并注册 `view` 方法；单文件 `src/settings.tsx`（`placement: "settings"`）读写普通选项、唤起秘密编辑框并调方法 |
| `model-service` | 格式 1：`service/server.ts` → `lib/server.mjs`（带 `{port}`、`{tokenFile}` 校验令牌回 `/v1/models`，`offers` 暴露 `/v1`） |
| `cli-harness` | 格式 2：`harnesses` 声明 ACP 命令，`status` 方法经 `context.findCommand` + `runCommand` 查版本（不回路径），设置页经 `latch.plugin.login({ harness })` 调起登录 |

- **测试与 Node 辅助**：`npm test` 靠 Node 24 原生类型剥离直跑 `test/*.test.ts`。`createTestContext({ settings?, secrets?, config? })` 记录全部注册项，提供模拟 JSON 限额（输入 64 KiB / 输出 256 KiB）、`local` 限制与超时中止的 `call()`（抛 `TestCallError`）及逆序 `dispose()`，但**不模拟**设备 scope、审计、`via` 与脱敏。`@latch-code/plugin-sdk/node` 提供：仅收无分隔符命令名的 `findCommand`（Host 模块内优先用与 Host 环境一致的 `context.findCommand`）；不经 shell、独立进程组超时整组强杀、单路默认 1 MiB 截断的 `runCommand`；仅监听 `127.0.0.1`、支持 SSE 流式透传与 SHA-256 定长验签剥头的 `startLoopbackRelay`；以及 5 秒超时回 503 的 `serveHealth`。
- **开发热重载与命令行加载**：`pnpm start -- --data-dir <数据目录> --workspace <项目目录> --port 0 --plugin <目录或.mjs> [--plugin-watch]` 只加载显式本地路径（启停记于 `settings.json` `plugins.disabled`；`--harness`/`--provider` 指定能力 ID，演示模型须显式传 `--demo`）。`--plugin-watch`（仅限源码运行 Host）在文件静止 300 ms 后将新包拷入独立私有临时目录以绕开 Node ESM 缓存，经注册表替换事务发布新代并重挂载 Harness，失败则保留旧代继续运行。内置插件位于 `apps/host/src/plugins/<种类>/<id>/`，受 `pnpm lint` 边界规则约束不反向导入 Host；离线回退示例位于 `examples/`（`text-statistics.mjs`、`session-overview.mjs`、`release-review/`、`release-check/`、`message-port/`）。
- **发布 `@latch-code/plugin-{sdk,cli}`**：① 核实 npm `@latch-code` scope 归属；② 修改 [npm-packages.ts](../apps/host/src/plugin-cli/npm-packages.ts) 版本号（工具链版本须与 `pnpm-workspace.yaml` catalog 一致）；③ 运行 `pnpm build:plugin-sdk && pnpm build:plugin-cli` 并跑通 `apps/host/test/plugin-npm-staging.test.ts`；④ 在 `dist/npm/plugin-{sdk,cli}/` 分别执行 `npm pack --dry-run` 核对文件列表与零 workspace 依赖；⑤ 先 SDK 后 CLI 执行 `npm publish --ignore-scripts --access public --registry https://registry.npmjs.org/`（若出现 `auto-corrected some errors` 立即中止修复脚本）。

## 插件包与插件设置

`latch-plugin.json` 采用 `pluginManifestSchema` 严格校验（清单 ≤ 64 KiB，技能 ≤ 32,000 字节，面板模块 ≤ 1 MB，`host`/`skills`/`panels`/`dataPanels` 各最多 32 项，所有路径须在包目录内且禁外部符号链接，违规回 400 `plugin-package-invalid`）。`host` 模块按序执行 `activate(context, config)`，共享清理栈，任一模块激活失败即整体回滚；`skills`、`panels`、`dataPanels` 无需手写 Host 代码即可静态注册；格式 2 另支持最多 4 个 `apps`（见 [APP-PAGES.md](APP-PAGES.md)）。「设置 › 扩展」把纯技能/数据面板列为数据，含可执行代码或服务/Harness 贡献的插件归入「这台 Mac 上的开发者」并标注「可信的本地代码」（[扩展](harnesses/sessions-and-mapping.md#扩展)）。

## 插件设置

`config` 是包内静态常量；`settings` 声明至多 32 个由人在「设置 › 插件 › 选项」填写的字段（单文件 `.mjs` 亦可声明；仅改 `settings` 声明不触发新的代码执行摘要批准）：

```json
"settings": [
  { "key": "folder", "title": "笔记目录", "type": "path", "required": true },
  { "key": "style", "title": "风格", "type": "select", "options": [{ "value": "short", "label": "简短" }], "default": "short" },
  { "key": "apiToken", "title": "访问令牌", "type": "secret" }
]
```

- **字段约束**：`key` 匹配 `^[a-z][a-zA-Z0-9_]{0,63}$` 且唯一，`title` 1–48 字，`description` ≤ 240 字；`type` 支持 `text | number | boolean | select | path | secret`（`select` 带 1–32 个 `options`；`secret` 与 `path` 禁设 `default`；`path` 仅校验本机绝对路径形状而不打开；文本/秘密 ≤ 4096 字节，路径 ≤ 1024 字节；`required: true` 仅禁止保存后清除）。
- **读取与重激活**：`activate` 内经 `context.settings.get(key)` 读普通值或默认值、`secret(key)` 读秘密值（未声明键回 `undefined`，客户端面板不可读）。修改设置时 Host 先以新值激活候选新代，成功后再持久化切换，激活失败则保留原代与原值并返回 502 `plugin-settings-activation-failed`（因此运行时可变状态必须放在 `activate` 内而非 ESM 模块顶层）。
- **持久化与秘密保护**：存于 `<数据目录>/plugin-settings/`（0700 目录，`values.json` 与 `secrets.json` 均为 0600，排除出时间机器备份），应用内资产按 `installId` 隔离（卸载即删，重装清空），`--plugin` 按插件 ID（`startup`）保留。升级/回退后仅保留键名与类型未变且仍合法的值。秘密值绝不返回任何设备、不进 SSE/快照/导出包/审计/日志，≥ 8 字符的值自动登记进 `redactKnownSecrets`。

| 路由（`/link/api` 下） | 权限与行为 |
| --- | --- |
| `GET /plugins/:id/settings` | `admin`：返回 `{ pluginId, revision, fields, values, secrets }`（`secrets` 每项仅 `{ set }`；无声明回 404 `plugin-settings-not-found`） |
| `PUT /plugins/:id/settings` | `admin`：`{ requestId, baseRevision, values: { [key]: 值 \| null } }`（`null` 为清除；非法键/类型或清除必填回 400 `plugin-settings-invalid`，修订过期回 409 `plugin-settings-changed`；**修改或清除 `secret`、`path` 限 `host.sock`，否则 403 `local-only`**；同 `requestId` 幂等，换内容回 409 `request-conflict`）。生效前写 `plugin.settings.changed` 审计（纯清除在审计失败时仍执行并附 `x-latch-audit: failed`，设值审计失败则拒绝） |

## 插件对象与生命周期

```ts
interface LatchPlugin {
  id: string
  name: string
  version: string
  description: string
  package?: { formatVersion: 1 | 2 }
  settings?: readonly PluginSettingField[]
  activate(context: PluginContext): void | Promise<void>
}
```

`PluginContext`（完整签名见 [plugins.ts](../packages/sdk/src/plugins.ts)，`HarnessPlugin` 为兼容别名）提供 `registerProvider`、`registerModelService`、`registerHarnessOffer`、`registerMethod`、`registerTool`、`registerHarness`、`registerTransport`、`registerSkill`、`registerUiPanel`、`registerClientPanel`、`onDispose`、`settings`、`agents`、`service(id)` 与 `findCommand(name)`。

- **清理与唯一性**：`onDispose` 按逆序逐一 `await`（单处抛错不跳过其余，末尾合成 `AggregateError`，激活半途失败同样回滚清理）。Provider ID、工具名、Harness ID（后两者限 `^[a-zA-Z0-9_-]{1,64}$`）与连接载体 ID 全局唯一（冲突回 409 `*-exists`）；技能、面板、方法与模型/Harness 提供 ID 在包内唯一。Cordis 捕获的异步副作用错误经 `redactKnownSecrets` 脱敏后带插件 ID 记入 Host 日志。
- **租约、停用与平滑换代**：内置 Harness 单轮运行锁定一个 Provider 及当时的工具与技能租约；已挂载 Harness 持有挂载租约直至卸载。`registry.list()` 的 `activeRuns` 仅计运行租约，`GET /link/api/plugins` 另加该插件 Harness 运行中或待审批会话数。`POST /link/api/plugins/:id` 停用非 Harness 插件走 `disable(id, { retire: true })`（禁止新租约，在途运行持旧代自然结算后清理），Harness 插件有活跃会话时回 409 `harness-busy`（`plugin-in-use` / 更新中 `plugin-busy`）。`replace(plugin, beforeCommit?, options?)` 先激活候选再跑持久化回调，立即发布新代而不阻塞在途旧租约。尚未实现：跨插件 `provide`/`inject` 服务依赖、按设置字段跳过整包重激活。

### 执行修订

Host 在 `register` / `replace` 时传入完整已应用源码与配置的 SHA-256 `revision`（无持久摘要的模块获单次激活随机指纹，重启或重启用即变，不凭相同 SemVer 复用旧授权）。已保存的执行授权在每轮开始前由 `registry.acquire(providerId, { pluginIds, expectedRevisions })` 同步复核 Provider 归属插件及所有实际贡献插件（`AgentExecutionContext.expectedRevisions` 仅由 Host 构造，缺修订回 409 `plugin-revision-missing`，摘要变化回 409 `plugin-revision-changed`，所选插件停用回 409 `agent-plugin-unavailable`）。

## 技能、面板、页面方法与连接载体

- **技能（`registerSkill`）**：发布为 `<包ID>:<技能ID>`，单技能 ≤ 32,000 字符，单轮启用总和 > 256,000 字符回 409 `skills-too-large`（不静默截断）；内置 Harness 每轮开始时将启用集合原子写入 `skillContext`（对话模式同样带技能不带工具），`catalog.skills` 仅下发元数据不下发正文；我的 Agent 按 `HarnessDriver.skills`（`native` 传 ID、`server` 经技能服务供正文）交付。
- **界面与数据面板**：新建交互式会话侧栏视图**优先采用格式 2 侧栏隔离页**（`apps[].placement: "panel"`，见 [APP-PAGES.md](APP-PAGES.md#清单)）。传统面板仍兼容支持：
  - **React 面板（`panels` / `registerClientPanel`）**：预构建 ESM ≤ 1 MB（经认证同源 `GET /link/api/ui-modules/:panelId/:sha256.mjs` `no-store` 加载），接收 `SessionPanelProps`（复用工作台传入的 `react` 与 `ui`；`compose(text)` 仅追加草稿不直接发送；副作用放进 `useEffect` 清理）。声明 `context: true`（计入执行摘要，新增需本机重确认）时升级为**上下文统计面板**，接收 `ContextPanelProps`（区分 Standard `toolContributions` 与外部 Harness 逐步/逐轮窗口历史 `windowSteps`/`windows`/`delta`、`events`、`vitals`、`diagnostics`、`anatomy`、`timelineRibbon`、`commands`、`files`、`subagents`，第三方模块仅收脱敏白名单分组，已核验官方视图在可读文件设备上含项目相对路径与脱敏命令摘要；支持临时引用 `revealTurn`/`revealTool`/`revealFile`；官方「上下文」面板停用时自动回退内置视图）。
  - **数据面板（`dataPanels` / `registerUiPanel`）**：在 Host 执行 `render({ session, signal })` 返回纯文本结构 `UiPanelDocument`（`text | code | list | facts | table`，≤ 32 块、≤ 65,536 字符，禁 HTML/样式/脚本；`listed: false` 可仅作同包 `readData` 数据源），经 `GET /link/api/tasks/:id/ui-panels/:panelId`（核对 `view` 及私有会话 `all` 范围，异常回 502 `ui-panel-failed`）读取。
- **给自己页面的 Host 方法（`registerMethod`）**：供本包格式 2 页面经 `latch.plugin.call(name, input)` 调用（名称 `^[a-z][a-zA-Z0-9_.-]{0,63}$`，`access: 'view' | 'run' | 'admin'` 默认 `admin`，`local` 默认 `true` 限 `host.sock`，`timeoutMs` 默认 30s 上限 120s；输入 ≤ 64 KiB、结果 ≤ 256 KiB；`run`/`admin` 先写审计 `plugin.method.called`；抛 `Error` 经脱敏截断 500 字回 `failed`）。完整限流与代租约见 [APP-PAGES.md](APP-PAGES.md#插件自己的方法与选项)。
- **连接载体（`registerTransport`）**：将自定义传输通道接入 Host，契约见 [TRANSPORT-PLUGINS.md](TRANSPORT-PLUGINS.md)。

## 工具、服务与 Harness 扩展（子文档索引）

以下能力、风险分级与 Driver 契约的完整规范位于 [plugins/capabilities-and-services.md](plugins/capabilities-and-services.md)：

### 风险分级与审批

内置 Harness 工具调用由 Host `classifyStandardCall` 强制分为 `R0`、`R1`、`R2`（忽略第三方工具自报的 `requiresApproval: false`）；第三方插件工具默认一律 `R2`，仅在本机经 `PresenceService` 确认写入 `policy.json` `pluginToolTrust` 后可按工具放宽至 `session`（R1）或 `auto`（R0）并保持 `external: true` 外部内容标记。[详见风险分级与审批](plugins/capabilities-and-services.md#风险分级与审批)。

### 权限档位

内置会话提供 `plan`（只看不改）、`ask`（先问你，默认）、`rule`（按规则放行）、`model`（由模型判断 R2，写 `task.tool.judged` 审计）与 `never`（不再询问）五档；`code-root` 与 `sensitive-field` 始终询问，无人值守运行上限封顶在 `ask`。[详见权限档位](plugins/capabilities-and-services.md#权限档位)。

### 本机模型服务

通过 `registerModelService` 暴露运行在 `http://127.0.0.1:<端口>` 或 `http://[::1]:<端口>` 上的 OpenAI Chat / Responses / Anthropic 协议端点，由人在本机确认源地址并填写密钥后接入。[详见提供本机模型服务](plugins/capabilities-and-services.md#提供本机模型服务)。

### 托管服务

在清单 `services` 中声明由 Host 用自身 Node 守护生命周期、分配固定回环端口与 0700 私有 `HOME`、轮询健康检查并注入每次换新的 0600 `lst1.` 服务令牌的长期脚本（3 号描述符监控 Host 存活），可直接经 `offers` 提供模型服务。[详见托管服务](plugins/capabilities-and-services.md#托管服务)。

### 连接本包托管服务与触发我的 Agent

同一包的 Host 模块经 `context.service(id)` 读取本包托管服务的回环地址与 `lst1.` 令牌，并经 `context.agents.trigger()` 投递外部事件（支持名单拦截 `status: 'held'`、`registerReplyHandler` 的 `latch-reply` 围栏原路回复、`registerDecisionHandler` 对话内单选拍板与 `registerFeedbackHandler` 流式阶段反馈）。[详见连接本包托管服务与触发我的 Agent](plugins/capabilities-and-services.md#连接本包托管服务与触发我的-agent)。

### 提供 Harness

在清单 `harnesses` 或 `registerHarnessOffer` 中声明本机 ACP 命令、参数、登录参数与可选 `queue.meta` 排队状态路径；完整自定义循环与外部进程接入则实现 `HarnessDriver` 与 `Bridge` 契约（第三方 Harness 一律归为 L3）。[详见提供 Harness 与注册完整 Driver](plugins/capabilities-and-services.md#提供-harness)。

## 创造模式与插件市场

创作会话、市场安装来源、资产管理接口与自动接线的完整规范位于 [plugins/marketplace-and-creation.md](plugins/marketplace-and-creation.md)：

### 桌面市场的工作区页面

内置 `latch-workspace:marketplace` 在桌面端注册全画布市场工作区页，复用插件包管理 API 与内嵌插件详情/设置页。[详见桌面市场的工作区页面](plugins/marketplace-and-creation.md#桌面市场的工作区页面)。

### 从 npm 仓库下载

在本机桌面端从官方或已确认的自定义匿名 HTTPS npm 源预览并下载含 `latch-plugin.json` 的 tarball 草稿（校验 SHA-512 SRI、大小与秘密，绝不运行 npm 脚本或装依赖）。[详见从 npm 仓库下载](plugins/marketplace-and-creation.md#从-npm-仓库下载)。

### 从 Git 仓库或本机添加插件

支持匿名 HTTPS Git 浅取、使用系统 `/usr/bin/ssh` 严格指纹校验的 SSH 仓库、本机目录、`latch.catalog.json` 多包目录清单及 `.latch-plugin.json` 导出件。[详见从 Git 仓库或本机添加插件](plugins/marketplace-and-creation.md#从-git-仓库或本机添加插件)。

### 应用内的自定义插件资产

本机 `host.sock` 全量 `admin` 设备经 `/link/api/plugin-packages*` 管理草稿、逐行 diff 与代码线索审阅、可执行摘要或页面能力的 `PresenceService` 确认、不可变代替换与 5 版本回退。无界面 Host 也可由目标电脑的登录账户经 `latch plugin` 或 Mac 桌面端 SSH 管理。[详见应用内的自定义插件资产](plugins/marketplace-and-creation.md#应用内的自定义插件资产)。

### 安装时接好

清单声明的 `modelServices`、`services[].offers` 与 `harnesses` 在应用插件时以单次 `wiringHash` 本机确认批量接好（记录标 `offer.owned`，随插件启停、更新与卸载联动）。[详见安装时接好](plugins/marketplace-and-creation.md#安装时接好)。

## 验证与调试

```sh
pnpm typecheck
pnpm exec vitest run --config vitest.config.ts tests/registry.test.ts tests/runtime.test.ts apps/host/test/hub.test.ts apps/host/test/risk.test.ts apps/host/test/providers.test.ts apps/host/test/egress.test.ts
```

- 为新增 Provider、工具或方法补齐参数越界、`AbortSignal` 取消、流截断、清理抛错与幂等副作用的聚焦 Vitest 用例；Provider 测试注入假 `FetchLike` 或仅放行 `127.0.0.1:<端口>` 的 `createEgressFetch`，禁止访问真实外网。
- 启用或重激活失败先查能力 ID 冲突与顶层状态残留；遇 `plugin-in-use` / `harness-busy` 先等待或停止关联会话；持久化中断后先核实工具外部副作用，不靠重放旧请求强跑。
