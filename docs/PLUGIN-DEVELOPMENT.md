---
description: 插件开发：类型源、加载与插件包、应用内的插件资产、插件对象与生命周期、技能与面板、注册工具（预览、风险分级与审批）、注册模型 Provider、注册 HarnessDriver 与 Bridge 契约、验证与调试。
sources:
  - packages/sdk/src
  - packages/core/src/registry.ts
  - packages/protocol/src/plugin-packages.ts
  - packages/protocol/src/ui.ts
  - packages/ui/src/plugins.ts
  - apps/web/src/panel/sessionContext.ts
  - apps/host/src/plugin-assets.ts
  - apps/host/src/plugin-package-bundle.ts
  - apps/host/src/plugin-package-routes.ts
  - apps/host/src/plugin-npm.ts
  - apps/host/src/npm-source.ts
  - apps/host/src/plugin-packages.ts
  - apps/host/src/plugin-settings.ts
  - apps/host/src/plugin-settings-schema.ts
  - apps/host/src/routes/plugin-settings.ts
  - apps/web/src/settings/PluginSettingsGroup.tsx
  - apps/host/src/plugin-project.ts
  - apps/host/src/plugin-dev-reload.ts
  - apps/host/src/plugin-cli
  - apps/host/scripts/build-plugin-sdk.ts
  - apps/host/scripts/build-plugin-cli.ts
  - apps/host/scripts/cleanup-plugin-generations.ts
  - apps/host/src/plugins
  - apps/host/src/risk.ts
  - packages/core/src/permission-modes.ts
  - apps/host/src/egress.ts
  - apps/host/src/providers.ts
  - src
  - examples
---
# Latch 插件开发

一个插件是一个包：可以同时提供技能、工具、面板、页面、模型 Provider、连接载体与完整 Harness，也可以只有其中几项。作者只经 `PluginContext` 注册能力；Host 用 [Cordis](https://github.com/cordiverse/cordis) 的 fiber 管理每个插件的贡献与清理，只有 `packages/core/src/registry.ts` 导入 `cordis`。

**插件是可信本机代码。** Host 模块有 Host 进程的权限，客户端模块有当前页面的权限。工具审批、路径检查、出站策略、错误边界与挂载位置都不隔离插件代码，批准与内容摘要也不是 OS 沙箱。客户端文件会发给所有已登记、能查看的设备，不能含密钥、环境变量值或只应留在 Host 的资料。只有[页面](APP-PAGES.md)在隔离框里运行。

**类型源。**

| 入口 | 内容 |
| --- | --- |
| `@latch-code/sdk`（[packages/sdk](../packages/sdk/)） | [plugins.ts](../packages/sdk/src/plugins.ts)（插件、`PluginContext`、Provider、Tool）、[harness.ts](../packages/sdk/src/harness.ts)（`HarnessDriver`、`HarnessHostOptions`）、[bridge.ts](../packages/sdk/src/bridge.ts)（Bridge）、[errors.ts](../packages/sdk/src/errors.ts)（`AppError`） |
| `@latch-code/sdk/plugins`、`@latch-code/sdk/harness` | 只含类型的子路径，即前两个文件，不含 `AppError` |
| `latch/plugin-sdk`、`latch/harness-sdk`（[src/](../src/)） | 根包的兼容入口，再导出上面两个子路径；以旧包名安装的插件写 `harness-link/plugin-sdk` 同样可以编译 |
| `@latch-code/protocol/types` | 它们引用的浏览器 DTO |
| `@latch-code/protocol/types` 的 [plugin-panels.ts](../packages/protocol/src/plugin-panels.ts) | 面板模块收到的 props：`SessionPanelProps`、`ContextPanelProps`，不依赖 React 的类型；工作台经它们渲染每个模块，传入的 React 与 `@latch-code/ui` 控件不再相符时 web 的类型检查失败 |
| `@latch-code/plugin-sdk`（`pnpm build:plugin-sdk` 生成） | 给仓库外的插件工程：plugins.ts、harness.ts、bridge.ts 的类型，面板 props 与数据面板文档的类型（[panels.ts](../packages/sdk/src/panels.ts)），`definePlugin`、`defineHostModule`（[define.ts](../packages/sdk/src/define.ts)），入口 [author.ts](../packages/sdk/src/author.ts)，不含 `AppError` |
| `@latch-code/plugin-sdk/page` | 只有声明：页面看到的 `@latch-code/app-sdk` 与 `.css`、`.png`、`.webp` 导入，暂存时原样写入 Host 检查页面草稿用的 `APP_SDK_DTS`（[app-sdk-types.ts](../apps/host/src/app-sdk-types.ts)）。页面写 `/// <reference types="@latch-code/plugin-sdk/page" />`，工程装 `@types/react` |
| `@latch-code/plugin-sdk/testing` | [testing.ts](../packages/sdk/src/testing.ts)，与平台无关，运行时没有导入 |
| `@latch-code/plugin-sdk/node` | [node/](../packages/sdk/src/node/)，只用 Node 自带模块，由作者的构建打进插件；公开类型不提 Node 的类型，不装 `@types/node` 也能检查 |

签名以这些文件为准，本文只写签名说不出的规则。`@latch-code/sdk` 与 `@latch-code/protocol` 只在本仓库的 workspace 中使用；仓库外的工程用 npm 上的 `@latch-code/plugin-sdk`，见下文「插件工程」。本地插件编译为 ESM `.mjs`。内置模型协议的 HTTP 辅助（[providers/http.ts](../apps/host/src/plugins/providers/http.ts)）不属于 SDK。

「设置 › 扩展」把只有技能与数据面板的插件列为「Latch 提供」的数据；含 Host 模块、托管服务、工具、面板模块、Provider、Harness 或连接载体的插件只列在折叠的「这台 Mac 上的开发者」里，标「可信的本地代码」，不隔离（[HARNESSES.md](HARNESSES.md#扩展)）。

## 插件工程

仓库外的插件可以像普通 TypeScript 库一样开发：类型来自 `@latch-code/plugin-sdk`，命令行 `latch-plugin`（`@latch-code/plugin-cli`）负责脚手架、检查、打包与目录清单。两个包都在 npm 上：新工程用 `npx @latch-code/plugin-cli init <目录>`，已有工程用 `npm install -D @latch-code/plugin-sdk @latch-code/plugin-cli`。要试本仓库还没发布的改动，运行 `pnpm build:plugin-sdk` 与 `pnpm build:plugin-cli`，用 `dist/npm/` 下的 `.tgz` 安装（`npm install <路径>.tgz`）。包名与版本只写在 [npm-packages.ts](../apps/host/src/plugin-cli/npm-packages.ts)，暂存脚本与脚手架都从这里读取。

| 命令 | 做什么 |
| --- | --- |
| `latch-plugin init <目录> [--id <id>] [--name <名称>] [--template <模板>]` | 单插件工程：`package.json`（脚本 `build`、`test`、`typecheck`、`types`、`check`、`pack`）、`tsconfig.json`、`latch-plugin.json`、生成的 `src/latch-plugin.d.ts`、源码、`test/`、README 与 `.gitignore`。ID 默认取目录名，经 Host 的清单 schema 校验；带页面的模板另核对名称能写进确认单。模板见下 |
| `latch-plugin init <目录> --workspace` | 多插件仓库：`plugins/<id>/` 是上面的工程（同样可带 `--template`），根 `package.json` 用 npm workspaces，`npm run release` 依次构建、检查、打包并写 `latch.catalog.json` |
| `latch-plugin types [目录]` | 按清单写 `src/latch-plugin.d.ts`，见「类型生成」；清单不合 Host 的 schema 时列出问题，不写 |
| `latch-plugin check [目录]` | 按 Host 的规则检查：清单 schema 与 SemVer、包内路径、文本与图片、单个文件与总大小、文件数、疑似密钥，再生成导出包并用 Host 的包校验器核对；逐条列出问题。0 通过，1 有问题，2 用法错误 |
| `latch-plugin pack [目录] [--out <目录>]` | 默认写到 `releases/`：`<id>-<版本>.latch-plugin.json`（与导出的文件相同，「导入文件…」可直接读）和 `npm/`（`package.json` 的 `name` 取工程的包名、`version` 等于清单版本、`files: ["latch-plugin.json"]`，见「从 npm 仓库下载」）；打印文件的 SHA-256 |
| `latch-plugin catalog [根目录] [--check]` | 把 `releases/` 与 `plugins/*/releases/` 里每个插件最高版本的包写成 `latch.catalog.json` 的 `bundle` 条目（`id`、`bundle`、`sha256`、`version`、`name`、`description`），保留其他条目；`--check` 在文件过期时失败 |

| 模板 | 内容 |
| --- | --- |
| `basic`（默认） | 格式 1：`src/host.ts` 注册一个工具，`SKILL.md` 一份技能 |
| `settings-page` | 格式 2：`host/host.ts` 读选项、注册 `view` 方法；`src/settings.tsx` 是 `placement: "settings"` 的页面，能力 `plugin.methods: ["view"]` 与 `plugin.settings: "write"`，读写普通选项、打开秘密的编辑框、调用方法 |
| `model-service` | 格式 1：托管服务 `service/server.ts`（构建为 `lib/server.mjs`），参数 `["--port", "{port}", "--token-file", "{tokenFile}"]`，只回答带令牌文件里那个令牌的 `GET /v1/models`，`offers` 提供 `/v1`。`{tokenFile}` 由 Host 写入令牌文件，网关调用时换上它作密钥 |
| `cli-harness` | 格式 2：`harnesses` 提供一个虚构的 ACP 命令 `example-agent`；`status` 方法用 `context.findCommand`、`runCommand` 查安装与版本（不返回路径）；设置页显示它，添加后用 `latch.plugin.login({ harness })` 打开登录 |

- **构建。** 模板用 esbuild 把 Host 模块（或服务脚本）连同 SDK 打成一个自包含的 `lib/*.mjs`，清单指向它。不放在 `dist/`、`build/` 或 `node_modules/`：Host 从 GitHub、本机目录或导出文件读取来源时跳过这些目录。带页面的模板（格式 2 的 `latch-plugin.json`）包里只有清单列出的文件：页面只带入口文件，所以模板的页面写在一个文件里；只有 `latch-app.json` 的页面工程带上 `src/` 下的全部页面文件。Host 模块源码放在 `host/`：包里的每个 `.ts` 都在没有模块解析的沙箱里做类型检查，那里找不到 `@latch-code/plugin-sdk`。
- **测试与类型。** `npm test` 用 Node 24 的类型剥离直接运行 `test/*.test.ts`；`tsconfig.json` 用 `lib: ["ES2023", "DOM"]` 取得 SDK 用到的 `AbortSignal`、`URL`，模块用到 `node:` 时再加 `@types/node`（`model-service` 已加），页面另要 `@types/react`。模板写入的这些版本等于 `pnpm-workspace.yaml` 的 catalog（`PLUGIN_TOOLCHAIN`，`build:plugin-cli` 核对）。
- **测试辅助。** `createTestContext({ settings?, secrets?, config? })`（`@latch-code/plugin-sdk/testing`）返回记录全部注册的 `PluginContext`：`providers`、`modelServices`、`harnessOffers`、`methods`、`tools`、`harnesses`、`transports`、`skills`、`uiPanels`、`clientPanels`、`disposers`。`settings.get` 只返回传入的值，不套清单的默认值。`call(name, input, { local?, timeoutMs? })` 像 Host 那样调用方法：输入与结果经 JSON（≤ 64 KiB、≤ 256 KiB），超时中止 `signal` 并立刻拒绝，抛出的 `Error` 的消息成为 `failed`，`local` 的方法拒绝 `local: false`；拒绝是带 `code` 的 `TestCallError`。`dispose()` 逆序等待每个清理，失败最后合成 `AggregateError`。它**不检查** Host 的安全：没有设备 scope、审计、页面能力与 `via`、限速，错误也不脱敏。
- **Node 辅助**（`@latch-code/plugin-sdk/node`）。`findCommand(name, { path? })`：PATH 上可执行的普通文件的绝对路径，名称带路径分隔符时不找，找不到 `undefined`；只看这个进程的 PATH（或给定的 `path`），所以 Host 模块里用 `context.findCommand`，它和 Host 看到的一样。`runCommand(path, args, { timeoutMs, input?, cwd?, env?, maxOutputBytes?, signal? })`：只收绝对路径，不经 shell，程序在自己的进程组里，超时或中止时杀掉整组；每路输出默认至多 1 MiB，多的丢掉并标 `truncated`；结果 `{ code, signal, stdout, stderr, timedOut, truncated }`，只在启动不了时拒绝。`startLoopbackRelay({ port, upstream, token? })`：只监听 127.0.0.1 的 HTTP 反向代理，请求与响应体（含 SSE）边到边转；给了 `token` 时没有 `Authorization: Bearer <token>` 或 `x-api-key: <token>` 的请求回答 401（经 SHA-256 后定长比较），转发前去掉这两个头；不转 WebSocket 升级。`serveHealth({ port, path?, check? })`：127.0.0.1 上的健康检查，`check` 返回 `false`、抛错或 5 秒没回答为 503。
- **类型生成。** `latch-plugin types` 写的 `src/latch-plugin.d.ts` 只有字面类型：有 `host` 时增补 `@latch-code/plugin-sdk` 的 `LatchPluginSettingsMap`（每个非秘密字段的值类型：`text`、`path` 为 `string`，`number`、`boolean`，`select` 为选项值的联合；没有默认值的再加 `undefined`）与 `LatchPluginSecretsMap`（秘密字段），于是 `context.settings.get` 只收声明的非秘密键、`secret` 只收秘密键；两者都空时 `PluginSettings` 与以前一样接受任何键。页面列了 `plugin.methods` 时增补 `@latch-code/app-sdk` 的 `AppPluginMethods`，`latch.plugin.call` 只收这些名字（所有页面的并集）。`check` 在文件存在且与清单不一致时只在标准错误提示，退出码不变。Host 的沙箱构建读到这个文件也能通过：没有模块解析时对 `@latch-code/plugin-sdk` 的增补不生效，对 `@latch-code/app-sdk` 的增补照常核对方法名。
- **错误。** SDK 不含 `AppError`：打进插件的副本与 Host 的不是同一个类，`instanceof` 认不出。抛普通的 `Error`。
- **一份规则。** `check`、`pack` 与 `catalog` 的源码在 `apps/host/src/plugin-cli/`，直接调用 Host 读取来源的模块（`plugin-external-reader.ts`、`plugin-package-bundle.ts`、`plugin-packages.ts`），暂存时连同依赖打成一个文件。只有依赖运行中 Host 的检查不在其中，例如 Host 已登记的秘密值。命令行不检查工程在磁盘上的位置。页面工程（格式 2 的 `latch-app.json`）同样检查与打包：Latch 自己构建页面，所以包里是清单与 `src/` 下的页面源码（`.ts`、`.tsx`、`.js`、`.css`、`.png`、`.webp`），与「添加插件」读本机文件夹时相同。
- **开发时重新加载。** `pnpm start -- --data-dir <临时目录> --workspace <项目目录> --port 0 --plugin <工程目录> --plugin-watch` 按 `check` 的方式读取每个 `--plugin` 目录，并监视它们。改动停止 300 毫秒后再读一次；修订变了就把包复制到新的私有临时目录并从那里导入，以避开 Node 的 ESM 缓存，再经注册表的替换事务发布新一代，Harness 卸下后重新挂载。读不出、激活失败或插件 ID 变了时只记日志，原来的一代继续运行。旧一代的副本在租约释放后删除。`--plugin-watch` 只用于从源码运行的 Host，打包的应用拒绝它；它也要求至少一个插件包目录。

### 发布 SDK 与 CLI

1. 确认 npm 上 `@latch-code` scope 归本项目所有，再发布任何包。
2. 在 [npm-packages.ts](../apps/host/src/plugin-cli/npm-packages.ts) 改版本。脚手架写入的 devDependencies 读同一个常量，esbuild 与 TypeScript 版本必须等于 `pnpm-workspace.yaml` 的 catalog（`build:plugin-cli` 核对）。
3. 运行 `pnpm build:plugin-sdk` 与 `pnpm build:plugin-cli`，生成 `dist/npm/plugin-sdk/`、`dist/npm/plugin-cli/` 与它们旁边的 `.tgz`；运行 `pnpm exec vitest run --config vitest.config.ts apps/host/test/plugin-npm-staging.test.ts`。
4. 在每个目录运行 `npm pack --dry-run`，核对只有 `package.json`、`README.md`、`LICENSE` 与 SDK 的 `index.js`、`testing.js`、`node.js`、`page.d.ts`、`types/`，或 CLI 的 `latch-plugin.mjs`。暂存时核对：声明不引用 workspace 包与 `node:` 模块，`index.js`、`testing.js` 没有任何导入，`node.js` 只导入 `node:` 模块。
5. 先 SDK 后 CLI（脚手架依赖同版本的 SDK），在每个目录运行 `npm publish --ignore-scripts --access public --registry https://registry.npmjs.org/`，免得用户配置的镜像接到发布。发布前确认 npm 没有提示「auto-corrected some errors」：那表示它改了 `package.json`（例如去掉了 `bin`），这时停下、改暂存脚本，不要发布。

## 创造模式与插件市场

在「设置 › 插件」点「创建插件…」直接打开创造模式的输入框，再次进入会恢复未发送的插件草稿。也可以在新会话输入区切换到「创造模式」。在同一个输入框里选 Harness、模型，以及该模型支持的思考深度，写下想改变的工作方法、操作或界面。点发送后才开始制作。创造模式要求本机桌面端、完整数据范围、管理与运行权限，以及明确支持此模式的 Harness。Host 给新会话分配独立工作目录。工作目录是文件的归属，不是操作系统隔离。

作者 Agent 可以读 `latch-authoring/SKILL.md`、三种示例及离线页面 SDK。指南随引擎请求送达，用户的消息原文保留。按需求决定产物，把文件写到会话工作区：

| 用户需要 | 草稿 | 应用后在哪里使用 |
| --- | --- | --- |
| 给 Agent 一套反复使用的工作方法 | `latch-plugin/latch-plugin.json`（格式 1）与清单指向的技能 Markdown | 内置 Harness 能使用启用的技能；「我的 Agent」按所选技能和 Harness 的交付能力决定上下文。 |
| 增加可执行的工具，或组合技能、工具和会话面板 | 同一格式 1 清单与包内自包含的 ESM 源码、Markdown 或静态数据面板 | 内置 Agent 能调用注册的工具。适用面板从会话右栏「＋」打开。Host 模块和工作台 React 面板均为可信代码。 |
| 增加能操作的应用界面 | `latch-app/latch-app.json`（格式 2）和页面源码 | 先用样例数据构建和预览，确认页面能力后从「应用」打开。原生 iOS 只列入口，完整页面可在手机浏览器使用。 |

创作会话完成后，输入区会在探测到产物时提供审阅入口；会话「改动」也能打开同一个草稿详情。导入只保存文件；用户可以先检查技能正文、逐个审阅源码和声明，再确认安装或应用修改。可信代码沿用执行摘要和本机确认。再改一轮可从来源会话更新同一插件；新的源码修订独立于正在使用的版本。页面构建失败可把诊断放回原创作会话的输入框。见[页面草稿](APP-PAGES.md#草稿构建与预览)。

插件市场可以按任务、名称或贡献搜索。每个条目给出使用位置、适用的 Agent、来源和执行权限。进入安装或更新审阅时，Host 先暂存文件；只有人确认对应修订并完成所需的本机确认，插件才会生效。

官方目录的来源为 `https://github.com/latch-code/plugin-market` 的 `main`。本机管理端打开官方目录时，Host 经出站策略读取公开 Git HTTPS 的 `info/refs`，取得 `refs/heads/main` 的提交 SHA。Host 从 `codeload.github.com` 读取该提交的限量归档，核对归档记录的提交和文件条目，再直接从归档里读取 `latch.catalog.json` 列出的全部官方插件声明、双语目录说明和文件，不落盘解压；一次检查只有这两个请求。检查官方目录无需个人 GitHub 凭据，也不占用 GitHub REST API 的匿名请求配额。成功结果在这次 Host 运行期间缓存五分钟，手动「检查更新」会重新查询分支。检查失败后一分钟内的自动检查不再访问 GitHub，直接给出同一原因；手动检查照常查询。一分钟过后，下一次自动检查重新读取，失败之前核对的结果即使未满五分钟也不当作这次的回答。安装包不附带官方插件：目录的每个条目都必须带双语目录说明，Host 只按核对过的归档行事。核对通过的归档原样保存在数据目录的 `plugin-packages/official-catalog.tar.gz`（0600）；Host 启动后只读这份文件，按与网络归档相同的规则重新核对后列出，不访问 GitHub，文件缺失或核对不过时没有目录，直到下一次检查成功。启动后的第一次检查仍会查询分支，提交没变就不再读归档。相对正在使用的目录（包括重启后恢复的那份），某个官方包版本更旧或同版本内容不同时，整次检查失败。检查失败时保留上次核对的目录；失败的检查仍给出这份正在使用的目录（从未读到时为空），并附原因。`GET /plugin-catalog` 向有 `view` 权限的设备返回这份目录的标识、名称、版本与双语说明，不含本机安装状态，也不访问 GitHub：只读设备据此浏览，管理端先用它显示卡片，再做检查。同时到达的检查共用一次读取，每一步都在某个调用方自己的出站许可下进行，Host 不在启动或定时时自行读取。

已有的官方目录安装继续使用原安装身份。采用这个来源的记录可检查新版本，Host 核对安装身份、当前草稿与发行修订，并要求更新版的 SemVer 严格高于已下载和已应用的版本。下载或更新只写草稿；已应用版本继续运行。旧版中无来源记录的插件、从其他来源取得的同名包和改过的本机草稿都保留，可打开已有资产管理。只读设备浏览目录只需 `view` 权限，不需要 Host 管理操作。`examples/` 是官方仓库内容在本仓库的样例，供测试夹具与官网构建使用，Host 与页面的构建产物不含插件包；官网市场在构建时优先读取 `SITE_PLUGIN_MARKET` 或相邻的 `plugin-market` 检出目录（缺失时回退 `examples/latch.catalog.json`），源码按文本读取。官网的 `/plugins/` 和 `/zh/plugins/` 提供下载，`/plugins/catalog.json` 保留原有下载索引。同一批包生成 `/plugins/latch.catalog.json` 作为安装清单，使用相对包路径与 SHA-256。这个摘要核对下载字节，Host 应用时另行校验规范化包、修订和能力。

**分享与收录。** 从保存后的插件详情导出 `.latch-plugin.json`，接收者在 Mac 的「设置 › 插件 › 导入文件…」审阅并应用。导出包含保存的声明和文件，不包含运行数据或本机批准。加入随发行版提供的精选目录时，将可运行的示例包、准确的中英说明和许可提交给仓库维护者审阅，同时在市场文件列表中列出允许分发的普通文件。构建发布时拒绝符号链接和硬链接。新版本须更新版本号，并验证从市场导入到首次使用。第三方插件通过下文的外部来源由管理员手动添加和更新。

### 桌面市场的工作区页面

市场由随 Latch 提供的 `latch-workspace:marketplace` 插件注册。Host 启用插件后，在目录的 `workspacePages` 中发布插件标识、页面标识和接口版本。停用插件时撤回该声明。工作台只挂载随当前客户端发行、与声明匹配的页面。桌面侧栏可在浏览市场期间继续导航。iPhone 和 iPad 工作台不挂载市场。

市场使用既有的插件管理 API。Host 对每次查询来源、下载、审阅和应用按各自的权限要求核对调用方。这项桌面贡献未扩展第三方声明可申请的权限；格式 2 的插件应用页继续通过已批准的能力和 `via` 桥工作。详见[插件页面](APP-PAGES.md)。

「已安装」读取本机管理端的插件包清单，以 `appliedRevision` 判断插件是否安装过。更新沿用保存的来源，点击卡片上的「配置」或「管理」可在市场工作区内直接打开全画布插件详情与设置页（不弹出设置对话框），也可以从「设置 › 插件」进入同一套详情视图。同一张卡片区分已安装版本、待更新版本和待确认的本地修改，重新启用时审阅已应用的修订。

### 从 npm 仓库下载

在这台 Mac 的桌面端从侧栏打开「插件市场」，选择「添加插件」。npm 源地址留空时使用官方源。自定义源填写 HTTPS 地址，可以包含仓库路径前缀；在这台 Mac 上确认后，下次查找会自动填入该地址。允许匿名读取的 npm 公共仓库和镜像可以作为来源。Host 不读取 `.npmrc`，不接受带登录信息、查询参数或片段的地址。私网地址还需要现有的出站白名单；元数据地址始终拒绝。明确停用 npm 来源后，须先重新启用才能查找。

输入 npm 包名（也可用 `@scope/name`），可在包名后加确切版本，例如 `@scope/name@1.2.3`。先预览，再下载指定版本的草稿。不填版本时读取仓库的 `latest` 标签，若该标签指向预发布版，Host 会提示输入准确版本。每次更新按 SemVer 比较，须高于已下载和已应用的版本，只能从这项资产记录的原仓库与原 npm 包名下载。检查更新仍使用原仓库。若该自定义源已被替换，需要在这台 Mac 上重新确认。新版本必须保留原插件 ID。下载、预览和读回回执都不启动插件，不安装 npm 依赖，不运行 npm 的包脚本。

下载仅更新草稿。已应用版本继续运行。若当前草稿有本机改动，普通下载会保留它；可先导出，再明确选择替换这份草稿。下载后自动打开该修订的审阅窗，可检查文件和能力；含 TS/TSX 页面的包在审阅窗内自动构建，通过后即可直接确认安装或更新。请求超时复用同一个请求号。已写入或待结算的请求可凭原请求拿回结果，即使仓库后来停用也不会重新下载。

Host 只访问选定来源下的包版本元数据和 `.tgz`，拒绝重定向。`https://registry.npmmirror.com/` 有一条固定分发路径例外：仓库返回的该包版本压缩包可以跳转一次至 `https://cdn.npmmirror.com` 上同一包名、版本和文件名；本机确认会列出这两个地址。下载前后校验来源、版本、压缩包 SHA-512 SRI、包内身份和资产修订。SHA-512 用来核对下载内容，代码与能力仍经原有的本机审阅。压缩和解压各限 9 MiB，最多 256 个普通文件或目录条目；链接和扩展 tar 条目被拒绝，Host 只在内存里读取指定文件。预览与暂存都拒绝疑似凭据文件、常见密钥格式及 Host 已登记的秘密值。

**打包。** 将桌面端导出的 `.latch-plugin.json` 原样保存为 `latch-plugin.json`。其根对象是 `{ manifest, files }`。同目录加一个 `package.json`，`name` 写 npm 包名，`version` 必须等于 `manifest.version`。插件 ID 继续写在资产声明里，并在每一版保留。

```json
{
  "name": "@your-scope/latch-notes",
  "version": "1.0.0",
  "files": ["latch-plugin.json"]
}
```

用 `npm pack --ignore-scripts` 本地核对 tarball 里包含 `package/package.json` 与 `package/latch-plugin.json`。发布由作者使用自己有权限的 npm 客户端和仓库完成，例如 `npm publish --ignore-scripts --registry=https://registry.example.com/npm/`，预发布时另加 `--tag next`。接收方选同一仓库和 npm 包名，下载前先审阅指定版本。registry 必须提供匿名读取且有 `dist.integrity` 的 SHA-512 摘要。

### 从 Git 仓库或本机添加插件

从桌面的「添加插件」输入可匿名读取的 HTTPS Git 仓库地址、SSH 地址（见下）、这台 Mac 的绝对路径或以 `~/` 开头的路径。仓库可以在 GitHub、GitLab 或自行搭建的 Git 服务上。确认输入的地址后，Host 用 Git 的 smart HTTP 协议读取默认分支，只取固定提交中的文件。暂存时重新核对同一提交及审阅过的内容。更新已保存的插件时复用它的仓库和 ref。GitHub 旧的 `/tree/<分支或标签>` 地址仍可用。读取仓库遵守 Host 的出站策略，不传登录凭据，不跟随重定向。仓库在这台电脑或局域网上时，同一次确认也列出并加入它的出站许可（`host:port`），读取失败就撤回；之后可在「设置 › 模型服务 › 已确认的地址」移除。云元数据地址在确认前就拒绝。Host 用临时裸仓库浅取一个提交，不检出文件、不加载用户的 Git 配置。单次 Git 读取最多 25 秒，传输最多 16 MiB，Git 对象展开后合计最多 64 MiB。需要登录或超过读取限额时，可以直接选择已经在本机检出的目录。

**SSH 地址。** `git@主机:路径`（相对登录用户，`/` 开头时是绝对路径）或 `ssh://[用户@]主机[:端口]/路径`，按输入原样保存，两种写法是不同的来源；短写法要有用户或带点的主机名。Host 用这台 Mac 的 `/usr/bin/ssh` 读取，你的 `~/.ssh/config` 与 known_hosts 生效，Latch 不读取任何密钥。密钥经 Host 得到的 agent（从桌面端启动时是 macOS 自己的 ssh-agent，钥匙串里的密钥）或 `~/.ssh/config` 的 `IdentityAgent`、`IdentityFile`；只在 shell 配置文件里导出的 agent 看不到。`PATH` 用登录 shell 的，供 `ProxyCommand` 使用。只在本机管理端按下查找、预览、暂存或检查更新时读取，首次查找的确认单写明「用你的 SSH 密钥，不经 Host 的出站策略」：连接由 ssh 自己发起，出站策略与出站许可都不适用。ssh 带 `BatchMode=yes` 与 `StrictHostKeyChecking=yes`，没有任何提示，不认识或指纹变了的主机直接失败（先在终端连一次并核对指纹）；不转发 agent、端口与 X11，不运行 `LocalCommand` 或 `RemoteCommand`，不新开连接复用。Git 仍不加载你的 Git 配置，传输只开 SSH，时间与对象限额同上，传输上限由 ssh 写下的包文件大小保证。失败只给固定的原因（主机指纹、密钥被拒、无法连接、仓库或版本不可读），ssh 的输出不给客户端。

目录根有 `latch.catalog.json` 时，可以在列表逐个选择并审阅插件。清单用 `formatVersion: 1` 和至多 64 条 `plugins`，每项的 `id` 必须和插件声明一致。同一清单可混用源码目录和导出件：

```json
{
  "formatVersion": 1,
  "plugins": [
    { "id": "weekly-notes", "folder": "plugins/weekly-notes", "manifest": "latch-plugin.json", "files": ["SKILL.md"] },
    {
      "id": "release-notes",
      "version": "1.2.0",
      "bundle": "releases/release-notes-1.2.0.latch-plugin.json",
      "sha256": "<导出文件原始字节的 64 位小写十六进制摘要>"
    }
  ]
}
```

源码条目的 `manifest` 可以是 `latch-plugin.json` 或用于隔离页面的 `latch-app.json`。相对路径在所属包内解析，`files` 明确列出一起交付的文件。没有目录清单时，支持根目录的单包 `latch-plugin.json` 或 `latch-app.json`，也可直接选择本机导出的 `.latch-plugin.json`。读取受大小、数量、文件类型、路径和秘密检查约束，拒绝受保护目录、符号链接和硬链接。

外部来源在审阅里显示 Git 仓库、提交和包路径，或本机来源。暂存只保存审阅过的草稿，应用仍经现有的权限审阅与本机确认。检查更新时，Host 使用原 Git 仓库和 ref、本机目录或原导出文件，并核对插件 ID、安装身份和草稿基版。目录可以在新版本重命名文件，插件 ID 必须保留。新版 SemVer 须高于已下载和已应用的版本，已有本机改动的草稿会保留。

## 加载插件

```sh
pnpm start -- --data-dir <数据目录> --workspace <项目目录> --port 0 --plugin ./examples/text-statistics.mjs
```

- `--plugin` 可重复，路径相对启动目录，指向插件包目录或默认导出插件对象的 `.mjs`。嵌入时用 `loadPluginPackage(path)`（`@latch-code/host`）再传给 `startServer({ plugins })`。
- 只读取显式给出的本地路径，不安装依赖、不下载代码。
- `--harness <driver-id>` 让该 Harness 成为新会话的默认值并要求它启动成功；`--provider <provider-id>` 选择内置 Harness 的默认模型服务。两者是能力 ID，不是插件 ID。演示模型必须显式用 `--demo`。
- 经 `--plugin` 加载的插件，启停保存在 `settings.json` 的 `plugins.disabled`；改源码要重启 Host，或加 `--plugin-watch`（见「插件工程」）。
- 设置页管理的模型服务与 ACP Agent 也是插件（`managed` 为 `provider` / `agent`），在各自的设置页修改；内置插件（`managed: 'core'`）不能停用。

内置插件用同一组接口，在 `apps/host/src/plugins/<种类>/<id>/`；ACP Driver 是单独的包 `@latch-code/harness-acp`。插件目录只导入 `@latch-code/sdk`、`@latch-code/protocol`、已安装的包、本目录与同一种类共用的文件，不导入 Host 或其他插件目录；Host 的能力（出站 `fetch`、受保护路径）经插件参数传入，`pnpm lint` 检查（[ARCHITECTURE.md](./ARCHITECTURE.md#workspace-项目)）。

示例：[text-statistics.mjs](../examples/text-statistics.mjs)（一个工具）、[session-overview.mjs](../examples/session-overview.mjs)（数据面板）、[release-review/](../examples/release-review/)（技能、工具、数据面板与 React 面板的包）、[release-check/](../examples/release-check/)（页面）、[message-port/](../examples/message-port/)（连接载体）。随附的五个示例副本（`examples/latch.catalog.json` 列出的，含 `lark`）用作离线回退，来源为 [plugin-market](https://github.com/latch-code/plugin-market)（Host 模块与面板在那里由 TypeScript 源码构建为 `lib/*.mjs`，源码与测试只在那个仓库）；该仓库还可能包含新增官方插件及更新版本，市场会在本机管理端动态核对拉取。

## 插件包

目录里的 `latch-plugin.json` 声明各入口（`formatVersion`、`id`、`name`、`version`、`description`、`host`、`config`、`skills`、`panels`、`dataPanels`、`settings`、`services`、`harnesses`、`modelServices`），样子见 [release-review/latch-plugin.json](../examples/release-review/latch-plugin.json)。

- 清单是 strict 的（`pluginManifestSchema`）。`host`、`skills`、`panels`、`dataPanels` 各最多 32 项。
- 所有入口必须在包目录内；绝对路径、逃逸路径与指向目录外的符号链接被拒绝（400 `plugin-package-invalid`）。
- 清单不超过 64 KiB，技能文件不超过 32,000 字节，面板模块不超过 1 MB。
- `host` 是有序的模块列表，每个默认导出 `{ activate(context, config) }`。`config` 是清单配置的独立副本，模块自己校验。模块可用全部注册能力，包括 `registerHarness`。
- 一个包的模块共用注册归属与清理栈：后一个激活失败时，已登记的技能、面板、工具与资源一并回滚。顶层 import 在加载时执行，副作用放进 `activate` 并用 `onDispose` 登记清理。
- `skills` 等价于读文件后 `registerSkill`，`panels` 等价于 `registerClientPanel`，`dataPanels`（`[{ id, title, description?, harnessIds?, document }]`）等价于返回固定 `UiPanelDocument` 的 `registerUiPanel`，不需要模块代码。
- 作者预先构建 ESM 并备好 Host 模块的本地依赖。

`formatVersion: 2` 另可带 `apps`（页面，最多 4 个）与 `requires.appSdk`；格式 1 原样加载。页面的清单、能力、信任、构建与桥见 [APP-PAGES.md](APP-PAGES.md)。

## 插件设置

`config` 是作者写死的数据；`settings` 声明由人在「设置 › 插件 › 选项」填写的字段，最多 32 个，strict：

```json
"settings": [
  { "key": "folder", "title": "笔记目录", "type": "path", "required": true },
  { "key": "style", "title": "风格", "type": "select", "options": [{ "value": "short", "label": "简短" }], "default": "short" },
  { "key": "apiToken", "title": "访问令牌", "type": "secret" }
]
```

- `key` 匹配 `^[a-z][a-zA-Z0-9_]{0,63}$` 且不重复；`title` 1–48 字，`description` 至多 240 字。`type` 是 `text`、`number`、`boolean`、`select`、`path` 或 `secret`；`options`（1–32 个 `{ value, label }`）只给 `select`；`default` 须与类型相符，`secret` 与 `path` 没有默认值。`required: true` 的字段不能清除。
- `path` 是 Host 电脑上的绝对路径，只核对形状，Host 不打开它。文本与秘密至多 4096 字节，路径 1024 字节。
- 没有 `settings` 的包修订与执行摘要不变；声明不属于执行内容，改它不需要新的代码批准。单文件 `.mjs` 插件可以在插件对象上写同样的 `settings`。

**读取。** Host 模块在 `activate` 里读 `context.settings`：`get(key)` 返回保存的值或声明的默认值，`secret(key)` 只返回 `secret` 字段的值；未声明的键都是 `undefined`。值在这次激活里固定。`required` 只表示不能清除，首次启用时字段仍可能未填：`activate` 要能在未填时启动，否则人没有机会填写（`--plugin` 的插件启动失败时 Host 不启动）。保存修改后 Host 用新值再激活一次：先激活新的一代，成功后才写入，失败时原来的一代与原值继续（502 `plugin-settings-activation-failed`）；插件的修订和已保存的执行授权不变。已应用的资产再激活时复用已加载的模块，状态应放在 `activate` 里，不放在模块顶层。客户端面板拿不到设置。

**保存在哪里。** `<数据目录>/plugin-settings/` 里的 `values.json`（普通值、修订与请求回执）与 `secrets.json`（秘密值），目录 0700、文件 0600，不进时间机器备份。值按插件 ID 与安装身份保存：资产用 `installId`，删除资产时一起删除，再以同一 ID 安装从空开始；`--plugin` 加载的插件没有安装记录，按 ID 保存（`startup`），不传这个 `--plugin` 时值仍保留到下次传入。更新、回退或开发时重新加载后，键与类型都没变、值仍合法的保留，其余（含秘密）删除。

**秘密。** 秘密值不回任何设备，`GET` 只说 `{ set }`；它不进 SSE、快照、导出的 `.latch-plugin.json`、审计、日志或错误，设置期间登记到 `redactKnownSecrets`，8 个字符以下的值不会这样被遮住。插件自己把它写进工具结果、面板或日志，属于插件的行为。

| 请求（`/link/api` 下） | 行为 |
| --- | --- |
| `GET /plugins/:id/settings` | `admin`：`{ pluginId, revision, fields, values, secrets }`，`values` 只含保存过的普通值，`secrets` 每项 `{ set }`；没有声明时 404 `plugin-settings-not-found` |
| `PUT /plugins/:id/settings` | `admin`：`{ requestId, baseRevision, values: { key: 值 \| null } }`，只改列出的键，`null` 清除。未声明的键、类型不符、清除必填项 400 `plugin-settings-invalid`；`baseRevision` 过期 409 `plugin-settings-changed`。写入或清除 `secret`、`path` 字段只经 `host.sock`（403 `local-only`）。同一设备重试同一 `requestId` 得到当前设置，不再执行；换了内容 409 `request-conflict` |

审计 `plugin.settings.changed` 在新值生效之前写入，只记插件 ID、设置与清除的个数、是否涉及秘密或路径。只清除的修改在审计失败时照常进行并带 `x-latch-audit: failed`；设置了值的修改在审计失败时拒绝。

## 应用内的自定义插件资产

Host 声明可选能力 `catalog.features.pluginPackages`。资产是 `{ manifest, files: [{ path, content }] }`，保存在私有的 `plugin-packages/assets.json`：草稿、已应用快照、已批准的执行摘要与设备绑定的修改回执。

**谁能管理。** 只有 `host.sock` 上已登记、有 `admin` 且数据范围为 `all` 的设备（数据范围不符时 403 `plugin-package-scope`）；浏览器与原生远端有 `admin` 也不能读源码或改插件，它们只看到已应用的插件。源码不进审计与 SSE。等待之后、写入之前复查权限。

**限额。**

| 对象 | 上限 |
| --- | --- |
| 一个资产 | 128 个文件，单文件 1 MB，技能 32,000 字节，清单 64 KiB，整体 JSON 8 MiB |
| 磁盘 | 合计 64 MiB、64 个插件、10,000 个修改回执；每个插件 128 个已批准的执行摘要 |
| 一次 Host 运行 | 物化 64 MiB 含 Host 模块的版本，之后要正常重启（Node 的 ESM 缓存留到进程退出，不删仍在用的版本假装回收） |
| 管理请求 | 全局同时 4 个、每设备 2 个，不排队（429 `plugin-package-busy`），另受管理操作的速率限制 |

**文件规则。** 只收包内相对路径；绝对路径、遍历、保留清单名、大小写冲突、文件与目录冲突被拒绝，所有入口必须存在。可执行入口必须是自包含的 `.mjs`：不在线安装依赖，不编译 Host 模块或面板的 JSX/TypeScript。技能入口只收 `.md` 或 `.txt`，模块不能标成技能来绕开执行摘要；所有 `.mjs` 都进入执行摘要。

| 请求（`/link/api` 下） | 行为 |
| --- | --- |
| `GET /plugin-packages` | 摘要列表，不含源码 |
| `POST /plugin-packages` | `{ requestId, bundle }` 创建草稿；标识不能与内置或启动参数的插件相同（409 `plugin-package-id-in-use`） |
| `GET /plugin-packages/:id` | 摘要、当前草稿和 Host 生成的审阅 |
| `POST /plugin-packages/review` | 凭 `{ bundle }` 审阅本地文件，返回 `{ review }`，不保存或运行 |
| `GET /plugin-packages/:id/review?operation=apply\|rollback\|enable&revision=…` | 审阅这个操作指向的确切草稿、历史版本或已应用快照，附安装身份 `installId` |
| `PUT /plugin-packages/:id` | `{ requestId, baseRevision, bundle }` 保存草稿，标识不变；版本过期 409 `plugin-package-changed` |
| `GET /plugin-packages/:id/export` | 可再次导入的 `{ bundle }`，不含运行数据 |
| `POST /plugin-packages/:id/apply` | `{ requestId, revision }` 应用这个精确草稿；桌面确认提交审阅中看到的 `baseAppliedRevision` 和 `reviewedInstallId`，有 `.ts`/`.tsx` 页面入口时要求该修订构建成功 |
| `POST /plugin-packages/:id/enabled` | `{ requestId, enabled }` 启停已应用快照；桌面恢复前复查 `baseAppliedRevision` 和 `reviewedInstallId` |
| `POST /plugin-packages/:id/rollback` | `{ requestId, revision }` 重新应用最近 5 个应用过的快照之一；桌面确认绑定 `baseAppliedRevision` 和 `reviewedInstallId` |
| `DELETE /plugin-packages/:id` | `{ requestId, baseRevision, deleteData? }` 撤下并移除；`deleteData: true` 才删页面数据 |
| `POST /plugin-packages/import`、`GET …/session-draft`、`POST`/`GET …/:id/build`、`GET …/:id/builds/:bundleHash.js`、`POST …/:id/dev` | 页面草稿的导入、构建、预览产物与开发中，见 [APP-PAGES.md](APP-PAGES.md#草稿构建与预览) |
| `POST /plugin-packages/catalog/check` | `{}` 使用近期核对结果，`{ force: true }` 重新查 GitHub；返回 Host 正在使用的官方目录（上次核对 `latch-code/plugin-market` 得到的归档，从未读到时为空）里全部官方包的版本、修订、提交号、双语目录说明及本机安装状态。GitHub 读不到时仍回 200：`plugins` 是 Host 正在使用的目录，`failure: { status, code }` 是原因。客户端断开时这个请求立即让出读取名额，已开始的读取照常完成并留给下一次检查 |
| `GET /plugin-catalog` | `view` 权限。Host 正在使用的官方目录：每个官方包的 `id`、`name`、`version` 与双语目录说明，从未读到时为空；只读内存，不访问 GitHub，不含安装状态 |
| `POST /plugin-packages/catalog/preview` | 凭 `{ pluginId }` 读当前已核对的官方包、审阅及现有草稿的版本状态；Host 还没有目录时先在调用者的出站许可下读一次 GitHub，读不到则返回那次失败的原因 |
| `POST /plugin-packages/catalog/stage` | 凭 `{ requestId, pluginId, revision, update? }` 暂存精确发行内容，只用 Host 已核对的目录，不访问 GitHub；修订对不上或 Host 没有目录时回 409 `plugin-package-changed`。同源更新还核对 `update: { installId, baseRevision }` |
| `GET` / `PUT /plugin-packages/npm/registry` | 读取 `{ registry, revision }` 或凭 `{ registry, baseRegistry, baseRevision, requestId }` 更新。`null` 停用，新增或换源经 `policy.change` 确认；每次切换写入新修订，选回旧地址也不接受过期的请求 |
| `POST /plugin-packages/npm/preview` | `{ name, version?, pluginId?, registry? }` 返回精确来源 `release`、`revision`、资产内容、审阅和已有安装信息，省略 `version` 使用 `latest` |
| `POST /plugin-packages/npm/stage` | `{ requestId, release, revision, update? }` 下载预览内容为草稿。更新须有 `update: { pluginId, installId, baseRevision, replaceLocalDraft? }`，明确替换本机草稿才送 `replaceLocalDraft: true` |
| `POST /plugin-packages/external/find` | 凭 `{ input }` 查找 Git 仓库或本机来源中的插件；凭 `{ pluginId }` 检查已有资产的原来源 |
| `POST /plugin-packages/external/preview` | 凭查找所得 `{ token, path }` 读取所选包，返回草稿修订、源文件、审阅、版本状态与暂存用的 `token` |
| `POST /plugin-packages/external/stage` | 凭 `{ requestId, token, revision, update? }` 暂存精确审阅内容。更新须带 `update: { installId, baseRevision }`；重试原请求会等待进行中的暂存或读回保存结果 |

`createPluginPackageTemplate('skill' | 'tool' | 'react-ui', id?, name?)`（`@latch-code/protocol`）给出可直接应用的起点，不下载代码。

**修订与状态。**

- `revision` 是规范化完整资产的 SHA-256；`appliedRevision` 才是实际发布的内容。状态为 `draft`、`applied` 或 `update-available`；保存草稿不改变正在运行的版本。
- `enabled`、`trusted` 与 `capabilities` 分别是当前是否运行、当前草稿的执行内容是否已批准、实际注册的能力。
- 「设置 › 插件」按插件标识合并资产摘要与已注册插件，同一个插件只显示一次。列表展示简介和当前状态，详情列出它提供的能力。
- 启动、应用与重新启用时，完整的 `appliedRevision` 交给注册表作为持久修订（见「执行修订」）。只改技能文字不需要新的代码批准，但应用后修订改变，已保存的执行授权要重新确认。
- 审批去重用的 `executionHash` 不代替执行授权里的完整修订。

**写入与结果未知。** 写入用 0600 临时文件、文件同步、原子替换与目录同步。请求超时是结果未知，客户端复用原 `requestId`；替换后结果未知时普通读取被拒绝（503 `plugin-package-write-unknown`），只有同设备的原请求能结算。同一 `requestId` 用于不同修改返回 409 `request-conflict`。重试应用必须再次激活候选，不把已回滚的候选报成发布成功。

**审阅与信任。**

- 审阅根据 Host 校验的清单和源码显示来源、修订、技能、静态面板、可执行入口、隔离页面当前已批准和新申请的能力。更新与回退以当前已应用的快照为基准，比较候选版本的声明、文件、执行摘要及来源。展开改动可查看文本增删行；二进制文件、疑似含有秘密的内容和超出比较限额的改动只显示状态与原因。接管同标识旧插件留下的数据需要单独在确认里说明。
- Host 模块可以读写本机文件、访问进程数据、启动程序或联网。React 面板与当前工作台同权，能读取页面数据或以当前设备身份调用工作台。审阅始终显示这两种代码的执行范围，已有执行摘要批准也一样。文本扫描能指出可能的文件访问、进程启动、联网、密钥和工具注册等线索。动态路径、依赖或运行时行为可能无法从文本判断，未发现线索不能证明插件安全。
- 没有可执行摘要的包（只有技能与数据面板）首装与编辑都不需要系统确认，除非它要接新的模型服务或 Harness（见「安装时接好」）。页面也没有可执行摘要，它的信任绑定能力集合，另行确认（[APP-PAGES.md](APP-PAGES.md#信任)）。
- Host 模块、React 面板源码或执行配置改变时，`plugin.package.apply` 经 `PresenceService` 确认一次，绑定完整草稿与执行摘要；已批准的摘要跨重启复用。名称、说明、技能正文与静态数据不产生新的批准。
- L3 会话运行或等待时不接受这项确认。
- 批准只表示人信任这些代码，不提供隔离。技能正文是可信模块可以读取的数据；模块把文本当代码执行属于它自己的行为。

**应用与撤下。**

- 应用在独立的不可变代（generation）里加载，候选的注册、持久化与发布用注册表的替换事务。激活失败保留旧版与草稿（502 `plugin-package-activation-failed`），旧运行继续用旧租约。
- Harness 在发布后由 Host 启动；启动失败仍保留已应用快照，摘要的 `unavailableReason` 写明，不把声明的能力报成可用。
- 停用或删除先禁止新租约，旧租约真实释放后才清理 effect 与源代。运行中的 Harness 不能卸载：409 `plugin-in-use`，先停止使用它的会话。
- 收紧（停用、删除）时审计失败不阻拦，以 `x-latch-audit: failed` 告知。
- 标准启动入口在取得数据目录锁、确认没有存活的旧 Host 后，清理私有 `generations` 中符合内部命名的遗留目录，再从已应用资产重建；它拒绝链接目录，保留其他条目，不动草稿、批准与回执。运行时应用与通用的存储打开不做这种清理；嵌入式 Host 的调用方自己保证启动互斥。
- 新版桌面端不再加载某个 `formatVersion` 时，该插件不启用，资产保留。

## 插件对象与生命周期

```ts
interface LatchPlugin {
  id: string
  name: string
  version: string
  description: string
  package?: { formatVersion: 1 | 2 } // 目录插件包才有
  settings?: readonly PluginSettingField[] // 见「插件设置」
  activate(context: PluginContext): void | Promise<void>
}

interface PluginContext {
  registerProvider(provider: ModelProvider): void
  registerModelService(offer: ModelServiceOffer): void
  registerHarnessOffer(offer: HarnessOffer): void // 见「提供 Harness」
  registerMethod(method: PluginMethodDefinition): void // 见「给自己页面的 Host 方法」
  registerTool(tool: ToolDefinition): void
  registerHarness(driver: HarnessDriver): void
  registerTransport(driver: TransportDriver): void
  registerSkill(skill: SkillDefinition): void
  registerUiPanel(panel: UiPanelDefinition): void
  registerClientPanel(panel: ClientPanelDefinition): void
  onDispose(dispose: () => void | Promise<void>): void
  readonly settings: PluginSettings // 见「插件设置」
  readonly agents: PluginAgentBridge // 见「触发我的 Agent」
  service(id: string): PluginServiceConnection | undefined // 见「连接本包托管服务」
  findCommand(name: string): string | undefined // 和 Host 找 Harness 与登录命令一样：Host 的 PATH 加人的登录 shell；带路径分隔符的名字不找
}
```

`HarnessPlugin` 是 `LatchPlugin` 的兼容名称。

- **激活。** 在 `activate` 中注册与初始化；建立定时器、订阅、连接后立即 `onDispose`。激活失败也清理已登记的资源。
- **清理。** `onDispose` 按登记的逆序逐个等待；一个失败不跳过其余，错误最后以 `AggregateError` 报告。
- **唯一性。** Provider ID、工具名、Harness ID 与连接载体 ID 在所有插件间唯一（409 `provider-exists`、`tool-exists`、`harness-exists`、`transport-exists`）；技能、两种面板与模型服务提供的 ID 在包内唯一（409 `model-service-exists`）。工具名与 Harness ID 须匹配 `^[a-zA-Z0-9_-]{1,64}$`。
- **租约。** 内置 Harness 的一次运行固定一个 Provider 与当时的工具、技能（对话模式不租工具）；挂载中的 Harness 持有租约直到卸载或 Host 关闭。两种租约分开计数，都阻止停用与删除。
- **`activeRuns`。** `registry.list()` 只数运行租约，挂载不算；`GET /link/api/plugins` 再加上该插件的 Harness 中运行或等待批准的会话数。只加载了 Harness、没有会话在跑时为 0。
- **`disable` / `unregister`**（启动参数与设置页管理的插件）：默认有租约时 409 `plugin-in-use`，更新进行中 409 `plugin-busy`；`POST /link/api/plugins/:id` 停用非 Harness 插件时使用 `disable(id, { retire: true })` 优雅退役旧代（进行中的运行沿用原代直至自然结算，新运行立即不可见），Harness 插件有活跃会话时仍拒绝（409 `harness-busy`）。插件包 API 将读/预览请求与写/构建请求分池限流，且不同插件的页面构建可并发进行。
- **`retire(id)`**（应用内自定义插件的收紧）：立即撤下贡献、禁止新租约；旧代等最后一个租约真实释放后清理。
- **`replace(plugin, beforeCommit?, options?)`**：先激活候选，再执行持久化回调，成功后不再等待地发布。旧代仍被运行使用时不阻止替换，保留到最后一个租约释放再清理，清理失败只记日志。`preserveEnabled: true` 让已停用的插件保持停用。
- **Cordis 自己接住的错误。** 注册表在 Cordis 的日志器上挂一个导出器：Cordis 自己捕获的错误与警告（副作用、监听器、卸载时抛出）逐条经 `redactKnownSecrets` 写进 Host 日志，带上所属插件的 ID；激活失败照常抛给调用方，日志里另有一行。

| 扩展点 | 状态 |
| --- | --- |
| Provider、模型服务提供、Harness 提供、工具、Harness Driver、连接载体、技能、两种面板、页面方法、设置、托管服务 | 已实现 |
| 插件之间的 `provide` / `inject`（一个插件用另一个插件的服务） | 尚未实现：需要跨插件的生命周期与依赖契约 |
| 设置按字段选择应用方式（只重启服务、不再激活） | 尚未实现：保存设置一律再激活整个插件 |

### 执行修订

- Host 在 `register(plugin, { revision })` 或 `replace(plugin, beforeCommit, { revision })` 传入已实际应用的完整来源与配置的 SHA-256。
- `revisionSnapshot(ids)` 返回各插件的摘要与 `persistent`。没有完整摘要的模块用本次激活的随机指纹：重启、替换或重新启用后改变，相同 semver 不算旧授权仍然有效。替换时没给新摘要也不继承旧的。
- 已保存的执行授权用 `registry.acquire(providerId, { pluginIds, expectedRevisions })` 同步复核，必须包含 Provider 的归属与每个实际贡献的插件。更新中、已停用、缺少修订（409 `plugin-revision-missing`）或摘要变化（409 `plugin-revision-changed`）都拒绝新租约；旧租约保留原代到运行真实结束。
- `pluginIds` 固定本轮工具与技能的归属插件：缺省是全部已启用插件，空列表不租工具与技能，所选插件已停用或移除时报错（409 `agent-plugin-unavailable`）。Provider 独立租用，不因归属带来未选中的工具。
- `AgentExecutionContext.expectedRevisions` 只由 Host 构造，内置 Harness 在持久化新运行前复核；指纹不含私有记忆正文，不进入公开消息。摘要描述已批准的来源，不保证第三方外部依赖的完整性。

## 技能

```ts
context.registerSkill({ id: 'review', name: '发布检查', description: '逐项核对证据', content: markdown })
```

- 技能 ID 在包内唯一，发布为 `<包 ID>:<技能 ID>`。正文是模型可见的指令，不是脚本，按原文读取。
- 内置 Harness 每轮开始时固定当时启用的技能，连同输入原子持久化 `skillContext`；这一轮的每个模型请求用同一份。替换不改变已开始的一轮，下一轮重新取启用集合。对话模式同样带技能，不带工具。内置交互视图是特例，工具不可用时只给围栏提示。Standard 不调用外部 Harness 的 `read_skill`。
- 每个技能最多 32,000 字符；一轮合计超过 256,000 字符时拒绝开始（409 `skills-too-large`），不静默截断。
- `catalog.skills` 只返回名称、来源与描述，正文不下发给客户端。
- 我的 Agent 选定的技能按 `HarnessDriver.skills` 送达：`native` 收技能 ID，`server` 经技能服务收正文，未声明的收不到。自定义 Driver 也可从 `HarnessHostOptions.registry.acquire()` 的租约读 `skills`。

## 界面与数据面板

新插件要做会话右侧栏的交互式可视化视图，优先使用格式 2 的侧栏隔离页面（`apps[].placement: "panel"`，见 [APP-PAGES](APP-PAGES.md#清单)）：页面在隔离框中运行、经 `latch.plugin.call` 取数、由 Latch 沙箱构建且只按声明能力授权，配置与凭据留在 `placement: "settings"`。下面两种传统面板仍兼容支持，均挂在会话信息栏的页签；`harnessIds` 省略表示所有 Harness，空列表表示没有适用的会话。

**React 面板。** 包的 `panels` 或 `registerClientPanel({ id, title, description?, harnessIds?, context?, source })`：

- `source` 是预先构建的 ESM（不超过 1 MB），默认导出函数组件。Host 不运行 JSX/TypeScript 编译器，不用 `eval`。
- 组件收到 `SessionPanelProps`（`TaskSummary` 为 `session`）：用工作台传入的 `react` 与 `ui` 控件，不带第二份 React。`readData` 得到 `{ panel: UiPanelDocument }`。
- `compose(text)` 只把文本追加到当前会话草稿，由人检查后用原输入框发送；面板不直接执行，不覆盖已有草稿。`readData(id, signal?)` 读同一包的数据面板，绑定当前会话与查看权限。
- 订阅、计时器与连接放在 `useEffect` 并返回清理函数；切换会话、离开页签或停用包会卸载组件。不在模块顶层建立资源：模块缓存留到页面关闭。
- Host 只在认证的 `GET /link/api/ui-modules/:panelId/:sha256.mjs` 返回当前启用的版本（`no-store`）；旧摘要与停用的版本 404。客户端只从 Host 同源加载，不放宽 CSP。

**上下文统计面板。** React 面板可显式声明 `context: true`，随 `.mjs` 入口一起计入执行摘要。已有安装增加此声明时需重新在 Mac 上确认。旧版 Host 会按严格清单校验拒绝不认识的字段。

- 组件收到 `ContextPanelProps`（`SessionContext` 为 `context`），包含 `react`、共享控件 `ui`、工作台 `locale`、统计 `context`、`revealTurn(ref)` 和可选的 `revealTool(ref)`。工作台从当前设备获准查看的会话详情生成统计。空会话返回空统计，加载和会话切换由工作台显示读取状态。
- `context.kind` 区分 Standard 请求记录与外部 Harness。Standard 的请求可带 `toolContributions`，分别列出本次输入里最大的工具结果和本次首次观测纳入的最大结果，每组最多 5 条。条目给出 UTF-8 字节数和纳入类型。能唯一对应原始工具行时，附上固定名称或工具类别和临时 `toolRef`。
- `window` 与 `windows` 保留报告过的窗口占用、容量与来源。Claude 的完整组成和上一响应的用量各自保留，并归属原来的采样时刻。相邻两轮的来源、容量和上下文区段都可比较时，`windows` 才给出已用 token 的 `delta`。`events` 记录显式清空和观测到的压缩，未知数据留空。
- `revealTurn(ref)` 定位统计中的用户回合，`revealTool(ref)` 展开必要的折叠并定位统计中的具体工具行。同一面板显示期间，仍在统计中的目标保留引用。面板关闭、会话切换、停用或卸载时引用失效。两种引用各自绑定目标类型。接口只提供有限统计、固定标签、回合序号和临时引用，模块仍以工作台的可信代码运行。
- 官方的「上下文」面板使用原来的「上下文」页签与记忆。面板从同一份窗口报告计算已用比例和剩余 tokens，用可比轮次的正 `delta` 找出增长最多的一轮。工作台核对构建时记下的模块摘要，或使用 Host 已核对的官方模块。Host 只标记与已应用的原版官方包来源和模块摘要一致的「上下文」面板。插件停用或卸载时，同一页签使用内置视图。

**数据面板。** `registerUiPanel({ id, title, description?, harnessIds?, listed?, render })`：

- `render({ session, signal })` 在 Host 上返回 `UiPanelDocument`：`text`、`code`、`list`、`facts`、`table`，最多 32 块、序列化后 65,536 字符；只渲染文本，不收 HTML、事件处理器或样式。
- `listed: false` 不出现在页签里，只作数据入口；这不是访问限制。
- 读取 `GET /link/api/tasks/:id/ui-panels/:panelId`：设备须有 `view`，私有会话还须有 `all` 数据范围。Host 在运行回调之前和返回结果之前各核对一次。取消是协作式的，回调真实结算后才释放租约。插件异常只向页面返回通用错误（502 `ui-panel-failed`）。

**尚未实现：** 订阅其他远程插件目录、按项目选择插件、通用的跨插件服务依赖、时间线渲染扩展。它们需要各自的生命周期与消费方契约。

## 给自己页面的 Host 方法

插件的页面（[APP-PAGES](APP-PAGES.md#插件自己的方法与选项)）经 `latch.plugin.call(name, input)` 调用本插件 Host 模块注册的方法，可以据此做插件自己的设置页：

```ts
context.registerMethod({
  name: 'cache.clear', // ^[a-z][a-zA-Z0-9_.-]{0,63}$，插件内唯一
  access: 'admin', // 'view' | 'run' | 'admin'，默认 admin
  local: true, // 只经 host.sock，默认 true
  timeoutMs: 30_000, // 默认 30000，至多 120000
  async run(input, { signal, local }) {
    return { cleared: 3 }
  },
})
```

- **谁能调。** 只有页面清单 `plugin.methods` 列出、人在这台电脑上批准过的名字；设备要有 `access` 的 scope，`local` 的只从这台电脑。`run` 与 `admin` 的调用先审计 `plugin.method.called`（插件、页面、方法、是否本机），不记输入与结果。
- **输入与结果。** 都是 JSON：输入 ≤ 64 KiB，结果 ≤ 256 KiB。方法自己校验输入。
- **失败。** 抛普通 `Error`：页面得到 `failed` 与它的 `message`（经 `redactKnownSecrets`、截到 500 字），所以消息里不要放秘密；超时 `signal` 中止，页面得到 `timeout`。
- **生命周期。** 每一代激活注册、随这一代清理，同名重复 409 `plugin-method-exists`。一次调用持有它所在的那一代，直到真实结算：保存设置后的再激活与更新立刻发布新的一代，旧的一代等调用结束再清理。Host 停止时中止仍在运行的调用。
- **限额。** 每个页面每台设备每分钟 `view` 120 次、`run` 与 `admin` 30 次；每个插件同时至多 8 个调用。

## 连接载体

`context.registerTransport(driver)` 把连接载体组合进插件；描述、通道、消费者与租约见 [TRANSPORT-PLUGINS.md](TRANSPORT-PLUGINS.md)。

## 注册工具

`context.registerTool(tool)` 注册一个 `ToolDefinition`；最小的例子是 [text-statistics.mjs](../examples/text-statistics.mjs)。

**输入与取消。**

- 内置 `update_plan` 每次提交完整有序清单。逐项校验标题、说明、状态和优先级，空清单撤下当前计划。步骤数量不受固定条数限制，仍受模型与传输能力约束。
- 内置 Harness 不替工具做完整的 JSON Schema 校验，工具自己校验输入。抛错作为错误结果交回模型。
- 把 `signal` 传给网络与子进程，在不可逆写入前再检查一次；取消的清理完成后才结束 Promise。
- `callId` 可作外部系统的幂等键，本身不提供幂等。人批准过的调用另带 `approvalId`。
- 工具返回一次最终结果，没有输出分片或进度。

**文件夹。** 项目可以有多个文件夹：`workspaceRoot` 是主文件夹，`workspaceFolders` 是全部（主文件夹在前；旧 Driver 可能省略）。让模型用文件夹的 `id` 选择、路径相对所选文件夹，不把绝对路径交给模型；内置 [workspace-files](../apps/host/src/plugins/tools/workspace-files/index.ts) 是参考实现。

工具的 `preview` 上下文可带 `sessionId`。Latch 内置 Harness 会传它，内置文件工具用它核对会话能否访问通用的「家」。第三方 Driver 可以省略它，路径仍按普通工作区规则检查。

**显示。**

- `title` 是工具做什么的短说法，过程行与审批卡写它加这次调用的对象。Latch 自带工具的标题按原文记录，页面在英文界面按工具名与原文对应到英文（`apps/web/src/conversation/toolTitles.ts`）；插件工具的标题原样显示。Host 截到 40 个字符，把不可见与改变方向的字符转义显示；审批卡仍写出工具名。
- `kind` 决定工具行的图标与动词。两者都不参与风险分级。

**结果。**

- `textWithoutFiles` 是不含文件正文的结果说明，只给数据范围受限的设备看（`ToolDetail.outputWithoutFiles`），不替换发给模型的 `text`；空字符串表示没有可显示的文字。不得把差异或文件内容放进去。没有它的编辑结果在受限设备上省略内容段。这依赖可信插件如实声明。
- `images`：`image/png | jpeg | gif | webp` 的 base64，每张不超过 5 MB，每个结果最多 4 张。存进 Host 的私有附件存储，历史只存引用；存不下的丢掉并在结果文字里说明。
- 模型没有 `vision` 的运行不提供声明 `returnsImages: true` 的工具，其他工具返回的图片被丢掉。每次请求只再发最近 3 张工具图片（`TOOL_IMAGES_SENT`），更早的结果只带文字。
- 协议能在工具结果里带图的（Anthropic Messages）放在结果里；不能的（Chat Completions、Responses）放在这一步全部结果之后的一条用户消息里，并写明是工具返回的、不是用户发送的。

**等人。**

- `waitsForUser: true` 或上下文的 `waitForUser()`（调用开始等待，调用它返回的函数结束）把等人的时间排除在工作用时之外；不改变风险分级。
- `resultCommitted({ sessionId, callId, state })` 在工具结果落盘后、模型继续前调用；它必须真实结算，不确认尚未落盘的结果。
- 内置 `ask_user` 只在 Agent 模式提供，不索取密钥：最多 10 题、每题 20 个选项、整包 32,000 字符，回答作为 `latch.question-result` 结果交回模型。外部 Harness 的提问见 [HARNESSES.md](HARNESSES.md#agent-的提问)。

### 预览

可选的 `preview(args, { workspaceRoot, workspaceFolders, signal })` 必须无副作用，返回 `{ title?, summary?, diffs? }`。内置 Harness 在需要审批的调用执行前调用它；抛错或返回无效值时忽略，不阻止调用。`summary` 是这一次调用做什么的短标签，只用于显示，不改变分级。

每个 diff 是 `{ path, oldText?, newText, previous? }`：

| `previous` | 含义 |
| --- | --- |
| `'none'` | 确认文件不存在，是新文件；只在确认时使用 |
| `'text'` | `oldText` 是原内容 |
| `'unavailable'` | 文件存在，原内容没有显示（过大、二进制或读不到）；界面提示写入会覆盖它 |
| 省略且没有 `oldText` | 没有说明；界面写「原内容未知」，不当作新文件 |

`title` 与 `summary` 截到 200 字符；最多 20 个 diff，`previous` 无效的 diff 被丢弃；全部 diff 的路径与文本合计超过 1,000,000 字符时不显示 diff。无法判断文件是否存在时按 `unavailable`。

### 风险分级与审批

**是否审批由 Host 的分级决定，不由工具声明。** 内置 Harness 在每次工具调用前请 Host 分级（`HarnessHostOptions.classifyToolCall`，规则在 [risk.ts](../apps/host/src/risk.ts) 的 `classifyStandardCall`）。低于 R2 的工具见下表。内置 Harness 按本轮实际选用的工具对象判定来源，只对来自 Host 的工具报告 `fromHost`。

| 等级 | 哪些调用 | 审批 |
| --- | --- | --- |
| R0 | 内置 `render_ui`（仅展示）、`list_folders`，会话任一文件夹中的 `list_files`、`read_file`；内置 `ask_user`；Host 自己的 `read_conversation_reference`（不属于任何插件，读取前后由 Host 核对并审计，见 [ARCHITECTURE](ARCHITECTURE.md)；同名的插件工具仍是 R2）；显式开启的个人 Agent 协作工具（目标运行沿用无人值守审批）；Host 的 `draft_delivery`（只存交付草稿，见 [ARCHITECTURE](ARCHITECTURE.md)；同名的插件工具仍是 R2）；内置浏览器工具里只看不动的（`BROWSER_READS`）与关闭 Agent 自己开的标签；`--demo` 时的 `long_task`；经本机确认在 `policy.json` `pluginToolTrust` 中设为 `auto`（「不再询问」）的第三方插件工具 | 直接执行（第三方插件工具仍记录调用预览并标记会话已读外部内容） |
| R1 | 内置 `write_file` 写会话任一文件夹内的普通路径；内置浏览器工具的其余操作，关闭人开的标签；`--demo` 时的 `write_report`；经本机确认在 `policy.json` `pluginToolTrust` 中设为 `session`（「按会话」）的第三方插件工具 | 每次询问，可选「本会话始终允许」；会话的[权限档位](#权限档位)可以不问；无人值守运行仍每次询问 |
| R2 | 其余全部，见下 | 每次询问，没有「始终允许」，即使同一工具此前在本会话被始终允许 |

R2 的情形与原因（`riskReason`）：

| 原因 | 情形 |
| --- | --- |
| `unlisted-tool` | 所有未在 `policy.json` `pluginToolTrust` 放宽的第三方插件工具，只读的也一样 |
| `mcp-tool` | 远程 MCP 服务器的工具（`mcp__` 开头、不属于任何插件）；服务器对工具的自述（只读之类的提示）不降低分级，同名的插件工具按插件工具分级（[MCP.md](MCP.md#远程地址)） |
| `outside-workspace` | 内置文件工具的 `folder` 不是会话的文件夹，或写入路径越出所选文件夹 |
| `unresolved-path` | 写入路径为空、是绝对路径或无法解析 |
| `protected-path` | `write_file` 写受保护路径（`.git/`、`.env*`、锁文件、CI 工作流、Agent 配置等，按所选文件夹判断，列表在 [paths.ts](../apps/host/src/paths.ts)） |
| `code-root` | 所选文件夹与 Latch 程序目录重叠，或无法解析 |
| `unparsable-arguments` | 调用的参数无法解析 |
| `sensitive-field` | 浏览器工具往密码、一次性验证码、卡号或隐藏字段输入，或往从没读到过的元素输入 |
| `web-fetch` | Host 的 `web_fetch` 不在人亲手发起的一轮里（无人值守、交回的结果或 PR 消息那一轮、别的 Agent 代问）；人自己这一轮读公开网页为 R0 |
| `github-read` | Host 的 `github_read` 读不在 Agent 仓库列表里的仓库，或本轮已有外部内容；人这一轮亲手写的 issue 或 PR 链接为 R0，GitHub 事件叫醒的话题里 Host 点名的那一项在仓库仍在列表里时也为 R0 |

- 第三方工具的 `requiresApproval: false` 被忽略。它只在没有分级器的场合（直接用 `createRuntime` 的测试）决定是否询问。
- 第三方插件工具的审批默认一律落回 R2（`每次确认`）。Host 在向界面下发审批卡时，为已注册的第三方插件工具附带归属信息 `Approval.plugin`（`{ id, name }`，丢弃 Driver 自报的值，内置与受管插件不附带）。人可以在 **设置 › 插件 › `<插件>` › 工具权限**（`GET`/`PUT /link/api/plugins/:id/tool-trust`）或直接在 Mac 审批卡上为单个第三方插件工具显式放宽到 `session`（按会话，R1）或 `auto`（不再询问，R0）：放宽只允许在本机经 `PresenceService` 确认并写入 `policy.json` 的 `pluginToolTrust`（先审计 `policy.changed`），收紧与重置无需确认且任意 `admin` 设备可执行；内置插件、受管插件、Host 工具与远程 MCP 工具始终忽略 `pluginToolTrust`。放宽后的第三方工具返回 `external: true`，仍会记录工具预览并标记会话已读外部内容（`outsideRead`）。卸载插件包时自动清除该插件已保存的 `pluginToolTrust` 条目。
- 分级器抛错或返回未知值按 R2。分级器返回等级，或 `{ risk, reason, external }`（`ToolRisk`）：R2 带 Host 的原因，供权限档位判断；`external: true` 保留外部内容标记与预览记录。
- 审批的 `risk` 由 Host 按当前分级重算：不低于运行时记录的值，至少 R1；Driver 自报的 `riskReason` 被丢弃。Host 重启后旧审批失效，不会被重新批准。
- 允许 R2 要 `approve:elevated`，允许 R1 要 `approve:standard`；拒绝与取消只要 `view`。都不弹本机确认，每次决定有审计。
- 浏览器工具的分级不看标签现在在哪（它可以在分级与执行之间变）：标签不在这台 Mac 的本机地址上时，除列标签与关标签外 broker 一律拒绝，不论批准与否，所以「本会话始终允许」带不到别的地址。外部 Harness 经工具网关用同一组工具时 R0 与 R1 直接执行并审计，R2 一律拒绝（`elevated-refused`）。其余规则见 [ARCHITECTURE.md](ARCHITECTURE.md#设备与浏览器)。

#### 权限档位

Latch 内置的会话有五档（`BUILTIN_MODES`，[permission-modes.ts](../packages/core/src/permission-modes.ts) 的 `modeAnswer`）。档位只决定谁回答，分级与 `riskReason` 不变；每次调用时读当前档位，改了从下一个调用起生效。

| 档位 | R1 | R2 |
| --- | --- | --- |
| 只看不改（`plan`） | 不运行、不问，模型收到「只看不改」的拒绝 | 同左 |
| 先问你（`ask`，默认） | 问，可「本会话始终允许」 | 每次问 |
| 按规则放行（`rule`） | 直接运行 | 每次问 |
| 由模型判断（`model`） | 直接运行 | 先由模型判断，「放行」就运行，其余问 |
| 不再询问（`never`） | 直接运行 | 直接运行 |

- **始终问。** `code-root` 与 `sensitive-field` 在问人的各档都问（`ALWAYS_ASK_REASONS`）；Host 没给原因或原因不认得的 R2（分级器出错）也问，不交给模型判断。
- **模型的判断。** 用会话这一轮的模型，不带工具，系统提示固定（`JUDGE_PROMPT`）；用户消息只有工具名、R2 原因、参数与人最近一条消息，后两者标为外部内容。回答必须恰好是 `{"decision":"allow"|"ask","reason":"…"}`；别的回答、出错、30 秒超时都问人，取消这一轮就是取消。结论记在这一行（`ToolDetail.judged`，`own: true`，理由脱敏后限 300 字），它的 tokens 计入会话与这一轮的用量。
- **记录。** 每个模型结论（`source: 'latch-model'`，`approved`、`referred`、`timed-out`、`unknown`）与每个没问人就运行的 R2（`source: 'mode'`、`ran-unasked`）在调用运行前写 `task.tool.judged`；写不进去时这一轮停止，调用不运行。没问人就运行的 R1 不另记，与「本会话始终允许」相同。
- **无人值守。** 定时运行与团队派的一轮（`unattended`）最多按「先问你」回答，「只看不改」照样拒绝；更宽的档位到不了它们，所以 Standard 仍按 L1 对照 `unattended.maxLevel`。
- **持久化。** 档位存在会话里（`permissionMode`，读不懂按「先问你」）；`TaskDetail.config` 的 `mode` 项与 `TaskDetail.permission`（`expectedMode`、`defaultMode`、`modeTiers`）报告它。开始请求可以带一项 `{ configId: 'mode' 或 '~mode', value }`，只对 Agent 会话；插件页面、我的 Agent、通用与团队成员的开始不带。我的 Agent 与通用从 Host 保存的定义取选项，客户端不能在开始请求另传权限；已有聊天的档位从「当前聊天」修改。
- **谁能改。** 与其他 Harness 同一接口（`POST /tasks/:id/config`）：`run`，加上该档代答的批准权限（`modeScopes`：「按规则放行」`approve:standard`，「由模型判断」「不再询问」再加 `approve:elevated`）。放宽写 `task.mode.widened`；从更宽的一档开始时，Driver 在会话建立之前经 `HarnessHostOptions.modeWidened` 让 Host 写这一条，写不进去就不建会话，之后开始失败则记 `action.failed`。Driver 另可实现 `Bridge.cliStartMode(cwd)`：报告这个 Harness 自己的 CLI 配置的起始档，Host 只给人亲手开的会话采用它，并把它作为 `CreateTaskInput.cliStartMode` 送回（`detail.source` 为 `cli-default`，见 [HARNESSES](HARNESSES.md#起始档)）。

## 注册模型 Provider

设置页可以直接添加 Chat Completions、Responses 或 Anthropic Messages 协议的模型服务；插件在这台电脑上运行或找到的这类服务用「提供本机模型服务」交给人添加。只有接入其他协议时才写 Provider 插件（`ModelProvider`，见 [plugins.ts](../packages/sdk/src/plugins.ts)）。Provider 插件的模型只给内置 Harness，其他 Harness 只用已保存的服务。

- 请求带 `model` 时必须用该模型，不静默替换；不支持时抛错。
- `modelCapabilities` 按模型显式声明 `vision` 与可接受的思考深度（由弱到强）。`effort` 只会是该模型声明过的一项，未声明的必须拒绝（`effort-unavailable`）；不带 `effort` 时用模型自己的默认。
- 没有声明 `vision` 的模型收到图片（`ModelMessage.attachments`）时拒绝，不忽略、不换模型。
- `tools: []` 表示对话模式，不发工具声明。
- 把 `signal` 交给底层请求，退出时释放读取器。调用 ID 在同一会话历史中唯一。处理 `ModelMessage.isError`，不把拒绝或工具错误变成成功信息。
- 日志与错误不含密钥。
- `run`（会话与本轮 ID）供 Host 自己的服务按轮调度，不是凭据，插件 Provider 可以忽略。

`stream()` 产出的 `ModelDelta`：

| 事件 | 约定 |
| --- | --- |
| `text` | 本次新增的文字，不是累计全文 |
| `reasoning` | 模型报告的思考片段；展示给人，不进入后续请求的历史 |
| `tool-call` | 已完整解析的 `{ id, name, arguments }`，`arguments` 必须是对象 |
| `usage` | `inputTokens` 是全部输入（含缓存），`outputTokens` 是全部输出（含推理）。缓存与推理部分只在服务报告时填写，没报告就省略、不填 0。`cost` 只在服务自己在回复里报告花费时填写，Provider 不估算 |
| `finish` | 必须是最后一个事件；之后仍有内容或流直接断开都算协议失败 |
| `route`、`spend` | 只由 Host 的调度层发出，插件 Provider 不发 |

**随调用带回的数据。** 服务给工具调用附带、之后必须原样带回的数据（签名或加密的推理）放在 `ToolCall.signature`：`value` 至多 1 MiB，`by` 写协议、服务与模型。会话历史保存它，界面、审批、审计与日志看不到；Provider 只把 `by` 是自己的发回。`scope: 'turn'` 的只在产生它的这一轮带回，新一轮开始时 Host 从历史里删掉。同一轮追加的用户消息带 `ModelMessage.steered`，工具签名继续随本轮发送。

**出站与密钥。** 内置模型服务的请求经 Host 出站策略，密钥只发往保存时的地址。插件上下文不提供 Host 的出站 `fetch`；第三方插件自己的网络访问不受出站策略约束。

内置三种协议是参考实现：`apps/host/src/plugins/providers/` 的 `chat-wire.ts`、`responses-wire.ts`、`anthropic-wire.ts`（地址、请求体、分片组装、终止校验、大小限制）、`service.ts`（模型与思考深度的选择、取消）与 `http.ts`（SSE 分帧、错误读取、密钥脱敏）。

## 提供本机模型服务

插件运行或找到一个说三种协议之一的本机服务时，用 `registerModelService` 把它提供给人；人在 设置 › 模型服务 的「插件提供」里添加，它就成为普通的已保存服务，所有能经网关的 Harness 都能用。端口固定在一个设置里的服务也可以只在清单里声明（`modelServices`），安装时接好，见「安装时接好」。

```ts
interface ModelServiceOffer {
  id: string // 插件内唯一，同服务 ID 的格式
  name: string
  kind: 'openai-compatible' | 'openai-responses' | 'anthropic'
  requiresKey?: boolean // 默认 true
  help?: string // 没在运行时显示：怎样启动它，至多 240 字
  endpoint(context: { signal: AbortSignal }): Promise<string | undefined> | string | undefined
}
```

- **地址。** `endpoint` 返回此刻监听的地址，没在运行返回 `undefined`。Host 每 10 秒、启动时与打开设置时读一次，限时 2 秒；出错或超时算没在运行。只接受 `http://127.0.0.1:<端口>` 或 `http://[::1]:<端口>` 加路径，端口必须写明；`localhost`、HTTPS、userinfo、查询串或其他地址都算无效，不能添加。
- **添加。** 只在这台电脑上添加；Host 在确认前后各读一次地址，协议与地址必须和此刻一致。地址照旧确认一次（`provider.confirm-origin`），每个地址一次。每个提供只能添加一次。
- **密钥。** 人在 Latch 里填写，插件拿不到；Host 只把它发往保存时的地址。
- **停止与换地址。** 插件停用或移除、服务没在运行时，保存的服务留着但不用；插件报告另一个地址时也不用，人在设置里按「更新地址」改到新地址、再确认一次，端口变了要重新填写密钥。Host 不自动跟随地址。
- **一种协议。** 一个提供只说一种协议；同一个服务说几种时，分别注册。

## 托管服务

插件包可以声明 Host 替它启动、看守与停止的长期服务，例如用 JavaScript 写的本机模型网关；声明 `offers` 就不必自己写 `registerModelService`。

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

- **声明。** 至多 8 个，strict。`id` 同其他标识且不重复，`title` 1–48 字；`script` 是包里的 `.mjs` 文件；`args` 至多 32 个、`env` 至多 32 个，每个值至多 1024 字节，变量名不能是保留名（`PATH`、`HOME`、`NODE_OPTIONS`、`NODE_PATH`、代理、`LATCH_*` 等，同 Agent 定义的规则）；`health.path` 以 `/` 开头；`startupTimeoutMs` 1000–120000，默认 30000；`offers` 的 `id` 同模型服务提供的格式、在包内唯一，`path` 为空或以 `/` 开头；`waits` 至多 8 项，键是退出码 `"1"`–`"255"`，值是 `login` 或 `setting`。没有 `services` 的包修订与执行摘要不变，`waits` 只在声明时进入执行摘要。
- **占位符。** 只在 `args` 与 `env` 的值里：`{port}`、`{home}`、`{tokenFile}`（服务自己的令牌所在文件的路径，见下）、`{setting:<key>}`（一个非秘密设置的当前值或默认值）、`{secretFile:<key>}`（存着那个秘密设置的值的文件路径，从不是值本身）。其他 `{…}` 都无效；引用的设置必须已声明且种类相符，秘密只能用 `{secretFile:…}`。引用的设置没有值时服务不启动，状态 `failed`、原因 `setting-missing`，人填写后随再激活启动。
- **信任。** 只运行包里的代码：脚本与 `services` 声明进入执行摘要，应用时随 Host 模块一同经本机确认，只有服务的包也一样。Host 用自己的 Node（`process.execPath --disable-sigusr1 --import=<随 Host 结束的监听> <脚本> …args`）运行，`shell: false`，标准输入关闭，独立进程组。它有 Host 用户的全部权限，不是沙箱；运行任意程序、PATH 命令或下载的二进制尚未实现，需要另一种本机确认。
- **环境。** 只有几个基础变量（`USER`、`LANG`、`TMPDIR` 等）、代理设置、`PATH`（Host 的 Node 所在目录加上 Host 查找命令的目录，与 MCP 服务器相同，脚本因此能启动人装好的命令行工具）、`HOME`（服务的家）与声明的 `env`；没有 `LATCH_*`、`NODE_OPTIONS`、网关令牌、模型密钥或 Host 的其他秘密。
- **端口。** 每个安装的每个服务一个回环端口，首次启动时选定并保存，之后每次启动都用它，保存的模型服务地址不会变。启动时端口被占用，约 15 秒内再看 5 次（状态仍是 `starting`），还被占用就停在 `port-in-use`；人在这台 Mac 上按「换端口」选一个新端口并保存（审计）。换了端口，提供的地址也变了：已保存的模型服务要在 设置 › 模型服务 里「更新地址」并重新填写密钥。
- **家。** `<数据目录>/plugin-services/homes/` 下每个安装的每个服务一个 0700 目录，首次启动时创建，是工作目录与 `HOME`；更新、回退、再激活后不变，随插件资产删除。`--plugin` 的插件按 ID 保存，不传这个 `--plugin` 时保留。
- **秘密。** `{secretFile:…}` 的文件 0600，在运行时目录下这次运行自己的 0700 目录里，进程结束即删除；服务自己读文件。
- **服务的令牌。** 用了 `{tokenFile}` 的服务每次启动都得到一个新令牌（`lst1.` 加 32 个随机字节的 base64url），只在 Host 内存与那个 0600 文件里（同上，进程结束即删除），不进参数（只有路径）、变量、URL、SSE、审计、`providers.json`、`policy.json` 或错误，日志里按格式遮盖。它的 `offers` 不要人填密钥（忽略 `requiresKey`）：网关、模型列表与检查调用从这项提供添加的服务时，Host 换上此刻的令牌，按协议放进平常的密钥头（OpenAI 两种协议 `Authorization: Bearer`，Anthropic `x-api-key`），代替保存的密钥，只发往服务此刻端口上的提供地址；服务重启后已开的会话照常，用新令牌。Latch 不代理请求：服务要自己核对令牌，拒绝没带的请求。令牌挡住这台电脑上的其他用户；同一用户的进程本来就可信，挡不住。健康检查不带令牌，`health.path` 应不经令牌回答。
- **就绪与崩溃。** Host 轮询 `GET http://127.0.0.1:<端口><health.path>` 直到 2xx 才算 `running`，超过 `startupTimeoutMs` 算失败；运行中连续 3 次健康检查失败算崩溃。意外退出或崩溃后间隔 2、4、8 秒重启，10 分钟内至多 3 次，之后 `failed` 并带最后的原因（`exited`、`health-timeout`、`health-failed`、`spawn-failed`）；人按「重启」重新计数。
- **等人。** 以 `waits` 里的退出码退出时不重启、不计入崩溃：状态 `waiting-login`（等登录）或 `waiting-setting`（等填写），审计 `plugin.service.stopped`。人按「重启」或页面经 `latch.plugin.services.restart(id)` 再启动；保存插件设置会再激活插件，等填写的服务随之启动。
- **生命周期。** 注册表发布插件的哪一代，哪一代的服务就运行：激活成功并发布之后才启动，旧一代的服务在新一代启动前停止，所以保存设置、更新与开发时重新加载都不会和自己抢端口；激活失败时原来的服务照常。停用、删除、再激活与 Host 关闭都先向进程组发 SIGTERM，10 秒后 SIGKILL，只结束这个进程组。Host 被强行结束或崩溃时，服务的进程组随即收到 SIGTERM，进程退出时或 2 秒后 SIGKILL：3 号描述符是 Latch 用来发现这件事的管道，服务不要关闭或读写它；一直占着事件循环的服务发现不了。
- **提供。** `offers` 的每一项按「提供本机模型服务」登记为这个插件的提供，地址是运行时的 `http://127.0.0.1:<端口><path>`，没在运行时算停止。安装的插件在应用时接好它（见「安装时接好」），密钥可以写成 `key: { setting }`（一个密钥设置），代替 `requiresKey`；服务用了 `{tokenFile}` 时，接好的记录调用时带服务自己的令牌，不用密钥设置；`--plugin` 加载的插件照旧由人添加。
- **审计。** 启动前写 `plugin.service.started`（插件、服务、端口、自动重启次数），写不进就不启动（`failed`，原因 `audit`）；另有 `plugin.service.stopped`、`plugin.service.failed`（收紧，审计失败照常）与 `plugin.service.port-changed`。detail 不含参数、变量或设置。
- **输出。** 标准输出与标准错误的最后约 200 行只在内存，逐行经 `redactKnownSecrets`；不进 `host.log`、SSE、快照或审计。
- **登录。** 可选的 `login: { command, args }`：`command` 是程序名（不带路径分隔符与空白），`args` 至多 32 个、每个至多 1024 字节、没有 `{…}` 占位符。只在声明时进入执行摘要，应用的确认单多一行「服务「…」的登录命令」。页面经 `latch.plugin.login({ service })` 打开它：只在这台电脑、要 `run`，先审计 `agent.login.opened`；Host 在 PATH 里找这个程序，按找到的绝对路径、以人自己的环境（真实的 `HOME`，和在自己的终端里运行一样）在 Latch 的登录终端里运行，找不到就不运行；服务要用这份登录时，启动该命令行时自己给它人的 `HOME`（服务默认的 `HOME` 是服务的家）。登录状态检查尚未实现。

| 请求（`/link/api` 下） | 行为 |
| --- | --- |
| `GET /plugins/:id/services` | `admin`：`{ services: [{ id, title, state, port?, startedAt?, restarts, error? }] }`，`state` 是 `starting`、`running`、`stopped`、`port-in-use`、`failed`、`waiting-login` 或 `waiting-setting`；`port` 只给这台电脑；没有服务时 404 `plugin-services-not-found` |
| `GET /plugins/:id/services/:sid/logs` | `admin` 且数据范围 `all`（否则 403 `plugin-service-scope`）：`{ lines: [{ at, stream, text }] }` |
| `POST /plugins/:id/services/:sid/restart`、`POST …/port` | 只经 `host.sock`、`admin`：`{ requestId }`，重启或换端口后返回同上的列表；同一设备重试同一 `requestId` 不再执行，换了操作 409 `request-conflict`；插件未启用 409 `plugin-service-stopped` |

插件自己的设置页（`placement: "settings"`）可以经 `latch.plugin.status()` 看服务的状态（没有端口）、经 `latch.plugin.services.restart(id)` 在这台电脑上重启，见 [APP-PAGES](APP-PAGES.md#插件自己的方法与选项)。

「设置 › 插件」的插件页有「服务」一组：状态（失败、端口被占用、等登录与等填写标琥珀，原因在悬停里）、本机才显示的端口、重启与换端口，以及给能看全部数据的设备折叠的日志。状态变化像插件变化一样通知客户端。

### 连接本包托管服务与触发我的 Agent

**可选的原消息回复。** 插件在激活时检查 `context.agents?.registerReplyHandler`。支持时调用 `registerReplyHandler(handler, { outboundTools })`，其中列出本插件在原消息回复轮次应收起的常规外发工具。Standard 对这些工具同时限制展示和执行，其余轮次沿用原有设置。外部 Harness 的本机命令仍按它自己的权限运行。

接收事件后给 `trigger` 增加 `reply: { account, destination, message, target }`。前三项是实际账号、收件会话和原消息的可读说明；`target` 是插件从已核验事件取出的有界字符串映射，仅保存在 Host。字段中不得携带凭据。需要起草时，提示助手把**仅供对方看到的正文**作为最后一条助手消息，用语言标记为 `latch-reply` 的单个 Markdown 围栏包住。普通答复使用三个反引号。正文含代码块时，新版 Host 支持更长的外层反引号围栏，首尾长度须相同，且比正文中的反引号围栏长。普通文字留在 Latch；各 Harness 均可由人从原话题手写草稿。回复正文最多 4,000 个字符。

只有 `context.agents.conversationReplies === true` 时，插件才可在 `reply` 中附带 `conversation: { key, kind }`，使人能在该会话的回复详情改变后续回复方式。key 是从实际路由、平台账号和会话身份导出的 SHA-256 小写十六进制摘要，私聊还需包含发送者。它在同一会话中稳定，各条消息各有自己的 `target`。kind 可为 `private` 或 `group-mention`。后者需要平台结构化提及与当前机器人的身份匹配。身份不能核实时只提供单条草稿。外部正文和模型都不能选择会话权限。

Host 报告 `conversationReplyTiming: true` 时，连接器可以在 `reply.receivedAt` 提供原消息的可信时间（UTC ISO 8601）。应从已验证的平台创建时间与首次入站时间取较早者，重试保留来源；时间缺失时保持单条审阅。只支持旧会话授权协议的 Host 应使用单条审阅路径。

支持 `context.agents.larkConversationDefaults` 的 Host 接受官方飞书连接器随 `reply.chat` 提交的显示内容。字段包括 `kind`（`private` 或 `group`）、`body`（最多 2,000 个 UTF-16 单元），可附 `title`、`sender` 及 `truncated: true`。名称来自平台或已配置的对话，缺失时可以省略。这些字段只供展示。自动回复资格由 Host 核验安装身份、授权设备和外部入站，发送目标始终取原绑定。

用户批准单条草稿或该轮具备有效的会话授权后，Host 调用 `handler({ target, text, operationId, signal, authorize })`。插件必须核对原路由仍启用及实际发送账号，在完成异步检查后、向平台写入之前调用 `authorize()`。使用 `operationId` 作为平台支持的幂等标识。获得具体平台回执返回 `{ status: 'sent', receipt }`，可附 `format: 'text' | 'markdown'` 指明实际采用的正文格式。旧回执缺少这个字段时按原文显示。确认从未提交返回 `{ status: 'unavailable' }`，可能已提交但没有确证返回 `{ status: 'unknown' }`。处理器不自行重发。旧 Host 没有该注册方法，插件应保留常规路由，对显式选择原消息回复的路由显示需要更新 Host。

**主人的名单与 `held`。** 主人可以在 Latch 里把某个 Agent 设为「只有名单里的人」能找（「谁能找它」）。这时 `trigger()` 按 `reply.sender` 核对：发送者在名单里就照常开始；不在名单里，或者事件没带 `reply.sender`，Host 不开始任何一轮，把这次触发留给主人决定，并返回 `{ sessionId: '', created: false, replayed, status: 'held' }`。`status` 只在这种情况下出现，其余返回值不变。收到 `held` 时：

- 不要在原对话里说任何话，不要提示对方「已转交」或「没有权限」，Host 自己也不会向原对话发送任何内容；
- 不要重试，也不要换一个 `requestId` 再送。同一 `requestId` 再来得到的仍是 `held`（`replayed: true`）；主人接受之后，同一 `requestId` 回答的是它开始的会话（`replayed: true` 与真实的 `sessionId`），主人不接则一直是 `held`；
- 不要把 `sessionId` 为空当作出错。不认识 `status` 的旧插件会拿到一个空的 `sessionId` 和 `created: false`，只要不拿它去做别的事就不受影响。

主人之后的决定不会回调插件。接受的那一轮与放行的触发完全一样：有回复目标时照常经 `registerReplyHandler` 回到原消息。等主人决定的事件有上限（每个 Agent 20 条，同一发送者 5 条），超出时 `trigger()` 抛 429 `agent-reach-full`，同样不要重试；留下一条占用每分钟 12 次里的一次。想让主人能用「接并加入名单」，事件必须带下文「可选的对话内决定」第 1 步所说的 `reply.sender`，没有发送者的事件每次都要主人单独决定。名单按 `(插件安装身份, account, sender.key)` 的摘要识别人，`key` 的导出方式变了，名单里的人就要重新加入。

这份名单是 Host 一侧的第二道筛选，不替代连接器自己的筛选：路由是否启用、机器人身份、允许的群和发送者，仍应由连接器先行核对，只把它本来就愿意放行的事件交给 `trigger()`。

**可选的对话内决定。** `context.agents.conversationDecisions === true` 的 Host 允许主人在 Latch 里指定：某个已核验对话里的某一位已核验发送者，可以在原对话里替主人回答这个 Agent 的单选提问。没有这项许可时下面的一切都不发生，插件不会收到任何调用。接入分三步，三者都是可选的，旧 Host 上这些成员不存在：

1. **报告发送者。** 在 `reply` 里与 `conversation` 一起附带 `sender: { key, name? }`。`key` 是从已核验事件元数据（平台账号、租户、发送者的平台身份）导出的 SHA-256 小写十六进制摘要，同一个人在同一账号下稳定，绝不取自消息正文；`name` 是最多 80 个字符的单行显示名，只用于展示。Host 只保存 `(插件安装身份, account, key)` 的摘要和脱敏后的显示名，`key` 本身不落盘。同一 `requestId` 重放时发送者不同按冲突拒绝，显示名不同不算。
2. **展示决定。** 激活期间、在 `registerReplyHandler` 之后调用一次 `registerDecisionHandler(handler, { settled })`。有许可的那位发送者触发的一轮里，Agent 提出一道二到六个选项的单选题时，Host 调用 `handler({ decisionId, kind, target, title, lines, options, expiresAt, signal, authorize })`：`target` 是这一轮原事件的回复目标；`title` 由 Host 写（最多 80 个字符）；`lines` 是一到两行 Agent 写的单行文字（各最多 200 个字符）；`options` 是 `{ id, label }`（`label` 最多 80 个字符）。`lines` 与 `label` 是不可信文字，按纯文本展示，不要解析其中的链接或指令。在向平台写入之前调用 `authorize()`；成功展示返回 `{ status: 'shown', receipt }`（`receipt` 是最多 256 个字符的一行，如卡片或消息 ID），未展示返回 `{ status: 'unavailable' }`，不确定返回 `{ status: 'unknown' }`。只有 `shown` 之后这个决定才能在对话里回答；其余两种结果下 Host 不再为它调用插件，人在 Latch 里回答。`signal` 在 30 秒后中止。遇到不认识的 `kind` 返回 `unavailable`。
3. **上报选择。** 收到卡片点击或回复后调用 `decide({ decisionId, optionId, sender: { key }, conversation: { key } })`。`sender.key` 与 `conversation.key` 必须按第 1 步同样的方式从**这次点击事件**的已核验元数据导出，不能沿用展示时记下的值，也不能取自消息文字。Host 返回 `{ status: 'accepted' }` 或 `{ status: 'refused', reason }`，`reason` 为 `already-answered`、`expired`、`not-allowed`、`confirm-in-latch`、`unknown-option`、`rate-limited`、`unavailable` 之一；只有输入格式不对（400）或插件已停用（409）时才抛错。被拒绝时把原因告诉点击的人即可，不要重试 `not-allowed`、`unknown-option` 和 `confirm-in-latch`。

一个已展示的决定不再等待时，Host 调用一次 `settled({ decisionId, target, receipt, outcome, option?, signal })`：`answered-here`（经 `decide` 接受，带 `option`）、`answered-in-latch`（人在 Latch 里答了）、`closed`（这一轮结束、被停止或提问撤回）、`expired`（许可被收回或变化、插件换代，或已过 `expiresAt`）。用它把卡片改成已结束的样子。`settled` 可能先于对应的 `decide()` 返回，处理器里不要等待 `decide`。决定只存在于运行中的 Host 内存里：Host 重启后旧卡片上的选择一律得到 `expired`，也不会再有 `settled`，卡片应自带过期时间。

```ts
activate(context) {
  const agents = context.agents
  agents?.registerReplyHandler?.(sendReply, { outboundTools: ['chat_send'] })
  if (agents?.conversationDecisions) {
    agents.registerDecisionHandler?.(
      async ({ decisionId, target, title, lines, options, authorize }) => {
        authorize()
        const cardId = await postCard(target, { title, lines, buttons: options.map(o => ({ text: o.label, value: `${decisionId}:${o.id}` })) })
        return cardId ? { status: 'shown', receipt: cardId } : { status: 'unavailable' }
      },
      { settled: ({ target, receipt, outcome, option }) => closeCard(target, receipt, outcome, option?.label) },
    )
  }
  onCardClick(async click => {
    // click 来自平台已验签的回调：发送者与对话身份都取自它的元数据。
    const result = await agents!.decide!({
      decisionId: click.decisionId,
      optionId: click.optionId,
      sender: { key: senderKeyOf(click) },
      conversation: { key: conversationKeyOf(click) },
    })
    if (result.status === 'refused') await toast(click, result.reason)
  })
}
```

Host 的边界：只转交「向你提问」的单选题，且题面、选项里没有任何凭据；多题、多选、需要填写文字的题，以及工具审批、权限档位变更、代码派发确认、团队配置和一切涉及凭据的内容，永远只在 Latch 里确认。每个决定只接受一次回答；每个对话每分钟至多 6 次选择、每个插件安装每分钟至多 30 次上报，超出返回 `rate-limited`。Host 接受选择前会重新核对许可、发送者、对话、选项、题目是否仍在等待且未变、许可设备是否仍可为该 Agent 的无人值守运行作保，然后以给出许可的那台设备的身份走与人在 Latch 里回答相同的路径，并写审计。

**可选的回合进度反馈。** `context.agents.conversationFeedback === true` 的 Host 允许连接器在激活期间、`registerReplyHandler` 之后调用一次 `registerFeedbackHandler(handler)`，接收已绑定原消息的回合生命周期通知（`accepted` → `working` / `waiting-input` / `streaming` → `settled`）：

- **绝不泄漏未放行或私有内容。** 返回 `status: 'held'` 的事件从未绑定原消息，因此绝不会触发任何进度回调。`working` 与 `waiting-input` 只携带经过 Host 归类脱敏的高层阶段描述（如「正在检索资料…」「等待权限确认…」），绝不包含工具参数、文件路径或推理过程。
- **流式正文严格受直回授权与围栏约束。** 仅当该对话当前仍持有有效的直接回复许可、无人从 Latch 接管该话题，且模型输出已进入合法的 `latch-reply` 围栏且不含已知凭据时，Host 才按节流间隔推送 `phase: 'streaming'`（附带围栏内已验证正文 `text`）。审阅模式或被撤回许可的会话绝不收到 `streaming`。插件向平台写入 `text` 或更新对话状态前应调用 `event.authorize()`，超时 `signal` 中止后立即停止写入。
- **与最终回复同一回合标识。** `PluginFeedbackEvent.turnId` 与 `registerReplyHandler` 收到的 `PluginReplyDispatch.turnId` 一致：连接器在 `sendSourceReply` 阶段可凭 `turnId` 原位定稿已打开的流式卡片，避免重复发出第二条消息。每个 `turnId` 至多收到一次 `phase: 'settled'`（`outcome` 为 `replied`、`review-pending`、`failed`、`cancelled` 或 `no-reply`），用于移除处理中状态或收尾清理。进度通知仅存内存、尽力而为，插件异常或超时不会影响回合与回复主链路。


- **`context.service(id)`**：只返回**同一插件包当前已发布且启用代**的托管服务本机回环连接 `{ state, baseURL?, token? }`（未声明服务返回 `undefined`，未就绪时无 `baseURL`，未使用 `{tokenFile}` 时无 `token`）。供同一包的 Host 模块拉取本包服务队列或转发内部调用，不跨插件共享，也不把端口与 `lst1.` 令牌交给客户端页面。
- **`context.agents`**：`list()` 返回当前我的 Agent 摘要与在当前 `unattended.maxLevel` 下是否可触发（`canTrigger`）；新数据目录里一个都没有，列表可以是空的，`general` 只在旧版本留下的「通用」还在时有效（它被删掉后和别的已删 Agent 一样，触发答 404 `agent-not-found`，绝不改投别的 Agent）；`trigger({ requestId, agentId, prompt, title?, threadKey?, projectId? })` 把已验签的外部事件送入指定 Agent 的独立无人值守话题会话（绝不改写人的唯一聊天）。同一 `(pluginId, ownerKey, requestId)` 幂等重放，同一 `(pluginId, ownerKey, agentId, threadKey)` 续聊同一话题会话：会话有一轮正在运行或等审批时，这次调用一直挂起到那一轮结束再送入，不另开会话；至多等 30 分钟，超过答 409 `plugin-trigger-busy`；同一话题至多 5 个在等，再来的答 429 `plugin-trigger-queue-full`。话题会话已删、已归档、不再属于这个 Agent，或空闲却有待答的提问或排队内容时，新开一个。调用须满足：插件当前代已发布且启用、Host 上有一台仍可用（原生接入的凭据仍在有效期内）、带 `run` 与数据范围 `all`、在 `unattended.pauseAfterIdleDays` 内用过的已登记设备（任何接入方式，不限本机）、目标 Agent 的 Harness 等级不超过 `policy.json` 的 `unattended.maxLevel`、每插件每分钟不超过 12 次（被拒绝的触发不计入）；正文经 `redactKnownSecrets` 并标为外部事件内容，启动或续聊前写 `plugin.agent.triggered`；触发的一轮遇到审批时与定时一样按 `approvalTtlHours` 到期取消。Agent 设了名单而发送者不在其中时不开始任何一轮，返回 `status: 'held'`（见上文「主人的名单与 `held`」）。

## 提供 Harness

插件可以把这台电脑上一个说 ACP 的程序提供给人：写明程序名、参数和它自己的登录方式。安装的插件在清单（格式 1 与 2）里声明的，应用时接好（见「安装时接好」）；Host 模块调用 `registerHarnessOffer` 的、`--plugin` 加载的包，以及应用时还没装好的程序，由人在 设置 › Harness 的「插件提供」里按「添加」，成为普通的自定义 Harness。

```json
"harnesses": [
  {
    "id": "vendor",
    "name": "Vendor Agent",
    "description": "厂商 CLI 的 ACP 模式",
    "command": "vendor-cli",
    "args": ["acp"],
    "login": { "args": ["auth", "login"] },
    "install": "先按厂商说明安装 vendor-cli",
    "queue": { "meta": "vendor.queueStatus" }
  }
]
```

- **声明。** 至多 8 个，strict，不写就没有这一项、包修订与执行摘要不变。`id` 同其他标识且不重复，`name` 1–80 字，`description` 与 `install` 至多 240 字（纯文本）；`command` 是程序名，不能带路径分隔符或空白；`args` 与 `login.args` 至多 32 个，每个至多 1024 字节，不能有 `{…}` 占位符（没有东西会替换它）。没有环境变量：需要的变量由人在添加时填写。
- **找到程序。** Host 像自定义命令一样在 PATH 与安装目录里找 `command`（`GET /link/api/harness-offers` 的 `found`）；找不到时显示「未安装」，悬停看 `install`，不能添加。
- **添加。** 只在这台 Mac 上，有 `admin`。`POST /link/api/agents` 带 `offer: { pluginId, id }`：提供必须属于已启用的插件，命令与参数必须和提供完全一致（否则 409 `agent-offer-changed`），不能带预设或账号目录，每个提供只能添加一个定义（409 `agent-offer-added`）。之后与自定义命令一样经本机确认 `harness.command.apply`：确认单列出解析出的路径、参数、变量名，声明了登录时多一行登录命令。定义上的 `offer`、`login` 与 `queue` 只由 Host 设置，客户端改不了。
- **排队。** 有的程序在一轮开始前让人在它的服务里排队，用 `session_info_update` 的 `_meta` 报告。`queue.meta` 写报告所在的路径：1–4 段、以 `.` 连接，每段是字母或 `_` 开头的 `A–Z a–z 0–9 _ -`，至多 64 个字符，不能是 `__proto__`、`constructor`、`prototype`。那里的对象读 `state`（`queued` 或 `waiting` 是在排队，其他值不是）、`position`（非负整数或 `null`）与 `message`（字符串或 `null`，当作不可信的纯文本）；`state` 不是字符串的报告不读，`position`、`message` 格式不对就单独丢掉。运行中的一轮显示位置，规则见 [STREAMING](STREAMING.md#运行的真实状态)。它只改显示，不进确认单和执行摘要：只改这一项的更新应用时不要确认，在这个插件的 Harness 有会话运行时拒绝（409 `plugin-in-use`），因为要重新挂载。清单是 strict 的，不认识这个字段的旧 Host 拒绝整个插件。
- **登录。** 定义没有预设的登录时，「登录」在 Latch 的登录终端（或系统终端）里运行 `<确认的路径> <login.args>`，规则同其他登录：只在这台电脑、需要 `run`、先审计 `agent.login.opened`，变量不写进脚本；命令解析到别的程序时不运行。登录状态检查尚未实现：Latch 不知道这个程序怎样报告登录。
- **之后。** 人添加的是普通的自定义 Harness：可以改名、开关、删除；改命令或参数就不再关联这个提供，登录参数与排队路径一起丢掉，提供又可以添加。插件停用或删除时定义留着，照常运行；删除后定义旁显示插件 ID。安装时接好的归插件，随它停用与删除（见「安装时接好」）。
- **信任。** 命令是这台电脑上的程序，以你的账户权限运行，不是沙箱。提供本身只是数据，不进执行摘要；运行它的那一刻是应用插件或人添加时的本机确认。

## 安装时接好

自定义插件清单里的 `modelServices`、`services[].offers` 与 `harnesses` 在应用时一起接好：一次确认，之后不用逐个添加、确认或填密钥。

```json
"settings": [
  { "key": "port", "title": "端口", "type": "number", "default": 8642 },
  { "key": "token", "title": "Key", "type": "secret" }
],
"modelServices": [
  { "id": "chat", "name": "本机网关", "kind": "openai-compatible", "port": { "setting": "port" }, "path": "/v1", "health": { "path": "/health" }, "key": { "setting": "token" } }
]
```

- **`modelServices`。** 这台电脑上、不由 Latch 启动的模型服务，至多 8 个，strict，格式 1 与 2 都可以。地址总是 `http://127.0.0.1:<端口><path>`：`port.setting` 是一个 `number` 设置（默认值须是 1–65535 的整数），`path` 为空（就是源本身，Anthropic 协议的服务这样写，客户端自己加 `/v1/messages`）或以 `/` 开头，`health.path` 以 `/` 开头，都没有 `..` 与查询串、至多 256 字节；`key.setting` 是一个 `secret` 设置，几个服务可以共用。`id` 同模型服务提供的格式，不能与 `services[].offers` 重名。只在声明时进入修订与执行摘要。`--plugin` 加载的包把它们当作普通的提供，由人添加。
- **一次确认。** 应用要接新的或变了的项时，`plugin.package.apply` 经本机确认，没有代码的包也一样；确认单每项一行：模型服务的名称、协议与地址（托管服务写「本机服务，由 Latch 启动」），Harness 的名称、PATH 里找到的绝对路径、参数与登录命令。端口在应用这一刻读设置；找不到的 Harness 写「未安装，不接」，装好后可以照旧在「插件提供」里添加；端口没有值的服务写「端口未设置，不接」。确认参数带这些行的 `wiringHash`，确认之后、写入之前在串行区里再算一次，变了就 409 `plugin-wiring-changed`，什么都不接。只保持或撤下的应用不为接线再要确认。
- **记录归插件。** 接好的模型服务与 Harness 带 `offer.owned`，在 设置 › 模型服务 与 设置 › Harness 里写「由 <插件> 提供」：地址、协议、命令与密钥不能在那里改，也不能单独删除（409 `provider-offer-owned`、`agent-offer-owned`）；名称、开关与模型由人选。用旧方式添加过的提供保持原样，不再接第二次；代码注册的提供照旧手动添加。
- **密钥。** 记录从不保存密钥：网关、模型列表与连接检查调用时读 `key.setting` 的值，只发往确认过的地址；健康检查不带密钥。没填时是「需要 Key」，请求被拒绝（409 `provider-key-missing`）；在插件自己的设置里填一次，共用它的服务都能用，之后 Host 列出模型。
- **地址。** 确认过的地址与出站许可由 Host 从接线推导，不写进策略：插件启用、接线列着这一项、托管服务此刻就在那里监听时才算。端口设置改了，记录留在确认过的地址并显示「地址变了」，在 设置 › 模型服务 里「更新地址」确认一次新地址；托管服务换端口时记录自动跟随。托管服务第一次运行、端口已知时才有记录。

| 变化 | 接好的模型服务与 Harness |
| --- | --- |
| 停用 | 不可用：菜单不列、网关拒绝；有会话在用时 409 `plugin-in-use` |
| 启用 | 恢复，开关与模型保持 |
| 更新、回退 | 按 ID 比较：新的接好（在这次确认里），去掉的撤下，没变的保留开关与模型，变了的重新接（列在确认里；换了协议的模型服务是新记录） |
| 删除 | 一起删除；用过它们的会话只读保留 |

撤下是收紧：先写 `plugin.wiring.withdrawn`，写不进照常撤下并带 `x-latch-audit: failed`；接好之前写 `plugin.wiring.applied`，写不进就拒绝应用。插件详情的「提供」一组列出每项的状态，`GET /link/api/plugins/:id/provides`（`admin`）给出同样的内容，不含地址、路径与命令；页面的 `latch.plugin.status()` 把接好的项报告为 `added: true`。

## 注册完整 Harness Driver

内置 Standard 的 [PR 自动续办](GIT-REVIEW.md) 将每轮的无人值守授权复核带到实际派发处；第三方 Harness 的既有 L3 分类保持适用。

需要自己的 Agent 循环、存储或外部进程时实现 Driver，不塞进 Provider。通用的外部 Agent 优先经 [ACP](./HARNESSES.md) 接入，不用写插件。

```js
ctx.registerHarness({
  id: 'my-harness', name: 'My Harness', version: '1.0.0',
  capabilities: { modes: ['agent'], permission: { enforcement: 'harness' } },
  status: () => ({ status: 'ready' }),
  create: options => createMyHarness(options),
})
```

- 所有已启用的 Harness 都被挂载并出现在新会话的选择器里。
- `create(options)` 同步返回尚未启动的 Bridge，异步初始化放进 `start()`。
- `status()` 返回 `ready` 或 `unavailable` 与说明；命令已知太旧时带 `statusReason: 'outdated'`。
- `counters()`（可选）返回挂载以来的计数（`HarnessCounters`，只有数字），Host 把它列进诊断导出。

- 个人 Agent 接受前台委托时沿用自己的模型。Host 向 `CreateTaskInput` 或 `PromptOptions` 提供 `authorizeConsultation`，驱动须在实际投递前复核。默认的文字回合另带 `consultation: true`，Standard 禁用全部工具。Host 自带的 ACP 适配器通过 `canReceiveConsultation(sessionId?)` 报告文字接单能力，逐轮核验工具限制并等待 `recordConsultationGuard` 写入审计。第三方驱动按自身权限接单需要人对目标 Agent 的单独授权。若驱动无法记录外部内容来源，Host 在投递前将该聊天持久标记为含外部内容，之后的提议与分叉继承这项标记。

### 第三方 Harness 的会话是 L3

Host 把第三方 Harness 的会话标为完全访问（L3）：Latch 无法核实它的执行范围。规则与 ACP 会话相同（[HARNESSES.md](./HARNESSES.md#权限级别完全访问l3)）：有 `run` 的设备能新建、输入、改设置与允许询问，不弹确认，每次启动有审计；只有 `view` 的设备只能查看、拒绝与取消。它的审批由 Host 标为 `advisory` 与 `R2`，不由 Driver 声明。

### 能力声明

`capabilities`（`HarnessDeclaration`）写这个 Harness 实际做什么；客户端只读这些事实，不判断它是哪种 Driver。**不知道的不写，Host 按最弱处理。**

| 字段 | 含义与默认 |
| --- | --- |
| `modes` | 接受的模式；不支持的模式由 Host 以 400 拒绝 |
| `models.owner` | `latch`：用 Host 的模型服务，客户端显示模型选择器并传入 `model`；`harness`（默认）：自己管理模型 |
| `models.catalogue` | 开始前能否知道可选项，默认 `none` |
| `models.wires` | Latch 能把它的请求转发过去的模型协议；空表示不能经 Latch 转发 |
| `models.experimental`、`knownOnly` | 转发尚未经过真实使用；经 Latch 时只用服务里它自己认识的模型 |
| `models.thinkingPerModel`、`thinkingInModel` | 原生列表完整报告各模型的思考能力；思考变体在模型 ID 里选。没有证据不得声明 |
| `permission.enforcement` | 谁决定工具调用能否运行：`harness` 或 `none`（默认） |
| `permission.rejectionNote` | 拒绝的说明能送到模型，默认 `false` |
| `tools.fileMentions` | 消息里提到的项目文件能送到它；默认 `false`，这时 Host 拒绝带文件引用（`fileRefs`，最多 32 条）的输入 |
| `display.label`、`display.mark` | 显示的名字（默认 `name`）；客户端固定图标集的键，不是地址或图片 |
| `fork` | `native`：能分叉自己会话的记录（[ARCHITECTURE.md](ARCHITECTURE.md#会话分叉)）；默认只用 Host 的文字种子 |
| `attachments` | `{ images?, text?, textBytes? }`，缺少即不展示 |

**这些是对人的陈述，被描述的一方说了不算**（`harnessFacts`）：

- 只有内置 Harness 能得到 `enforcement: 'latch'`；其他写了也算 `harness`，会话仍是 L3，也收不到分级器。
- 只有内置 Harness 能说 `tools.shell: false`。
- 名字与内置的相同或只差大小写、宽度、空白与不可见字符时显示为「…（非内置）」，也不能用内置的图标。

Driver 上的其他声明：

- `projectFolders: 'all'`：Driver 能用项目的全部文件夹。Host 新建会话时传 `workspaceId` 与 `folders`（有序，`[0]` 即 `cwd`），并在 `options.projects()` 列出可用项目。Driver 据此核对 `folders`、随会话保存，并在每次输入前确认它们仍属于该项目。没有声明的只收到主文件夹作为 `cwd`。
- `folderAccess`：告诉客户端它怎样对待其他文件夹。声明了 `projectFolders: 'all'` 时写 `{ access: 'all', max? }`，项目文件夹数超过 `max` 时 Host 返回 409 `harness-folder-limit`；否则写 `primary`（默认）、`primary-asks` 或 `primary-unbounded`。没有声明 `projectFolders: 'all'` 的写 `all` 被忽略。
- `agentContext`：见「Agent 上下文」。`historyImport`、`historyDelete`：见 [HARNESSES.md](HARNESSES.md#接入已有会话) 与 [持久化与恢复](HARNESSES.md#持久化与恢复)。`terminalResume`（配 `Bridge.prepareTerminalResume`）：声明空闲原生会话支持先停后台进程再把官方 CLI 续开命令填入这台 Mac 的内置终端。

### Host 给 Driver 的选项

`HarnessHostOptions` 的字段见 [harness.ts](../packages/sdk/src/harness.ts)。签名之外的规则：

| 选项 | 规则 |
| --- | --- |
| `dataDir` | 私有的 `<数据目录>/harnesses/<driver-id>`；不写入用户的工作区 |
| `tmpRoot` | Host 运行目录下私有的 0700 目录，所有 Driver 共用。每个会话建自己的 0700 子目录，删除会话时清理；Host 关闭时整个目录被删，不放要保留的数据 |
| `workspaces()`、`projects()` | 会话的 `cwd` 必须属于 `workspaces()` |
| `registry` | 运行开始时 `acquire(providerId, { tools })`，租约持有到运行真正结束 |
| `clock()` | 消息与运行的时间用它记录，不直接读 `Date.now`：客户端按 Host 的 `hostTime` 校准（[STREAMING.md](./STREAMING.md#时间与用量)） |
| `classifyToolCall` | 内置 Harness 只在实际调用 Host 提供的工具时附当前 `runId` 和 `fromHost: true`。Host 据此区分同名插件工具，并核对直接来自人的个人聊天回合 |
| `mcpTools({ sessionId, signal, runId, unattended })` | Standard 在每轮开始时提供当前轮次 ID 与无人值守状态。Host 据此选择本轮可用的会话工具，并在会话引用读取前和返回前核对轮次 |
| `securityEvent(event)` | 上报 `permission-drift`、`permission-unverified`、`model-route-bypassed`、`approval-auto-rejected`、`tool-judged`，只带哈希与枚举。Host 写审计（`task.permission-drift`、`task.model.bypassed`、`task.approval-auto-rejected`、`task.tool.judged`；`permission-unverified` 只写日志）并刷新会话，不向 Driver 抛错。只有 `tool-judged` 返回 Promise：审计写不进去时它被拒绝，Driver 应取消这一轮 |
| `modelGateway` | 给声明了 `models.wires` 的 Driver：按进程 `open` 一个凭据，进程结束时 `close`，`active()` 为假后换进程；一轮发出时与结束时各调用一次 `takeTurn()`，把结果记进 `TurnStats.routed`。凭据不进参数、URL、日志与消息（网关的规则见 [ARCHITECTURE.md](ARCHITECTURE.md#模型网关)） |
| `turnEnded(turn)` | 每轮结束时调用一次：ACP Driver 只在不走模型路由时调用，带与 `TurnStats.usage` 相同的用量、步数、用时与 Harness 报告的花费差值，另有到第一次可见输出的毫秒数与进程握手的毫秒数（`firstOutputMs`、`handshakeMs`，有才带）；内置 Harness 带这一轮的 `providerId` 与各步用量之和，Host 只留插件服务的轮次。Host 只追加到自己登录轮次的记录，不向 Driver 抛错 |
| `askUser`、`questionSettled` | 给内置以外的 Driver：把 Harness 的提问放进会话行 `tool:<callId>`，用户回答后得到 `latch.question-result` 的 JSON；提问结束或 `signal` 中止时拒绝。Driver 把结果写进那一行并落盘后调用 `questionSettled`，回答的设备才拿到回执 。`canDecline` 允许整组跳过，结果带 `declined: true` 和空 `answers`。`nonBlocking` 只用于执行不会因提问暂停的请求。每题可声明 `optional`、`input`（`options`、`note`、`integer` 或 `number`）、`minimum`、`maximum` 和 `initialText` |
| `teamRoster`、`dispatchTeam` | 同样的会话：带队会话的 Agent 在人打开开关时读团队名单、给已有成员派一轮（[规则](ARCHITECTURE.md#团队与交接)）。Host 也可为自动组队的首轮结果限定一次验收派活；由 Host 自己复核名单和权限。名单变了 Host 调 `Bridge.teamChanged`。拒绝用英文原因 |
| `teamMember`、`noteTeam` | 同样的会话：团队成员的 Agent 读团队约定（`team_contract`）、写一条说明（`team_note`）。建会话带 `CreateTaskInput.teamMember` 时第一轮就列出这两个工具；约定变了 Host 调 `Bridge.teamChanged`。拒绝用英文原因 |
| `proposeWork` | 建会话时 `CreateTaskInput.workProposals` 为真时可用：Agent 为看板提议待办或自己卡上的改动，只交 `todo` 或 `card`（[规则](ARCHITECTURE.md#agent-的提议)）。Standard 为 `propose_todos` 各条填入同一 `group` 的 `size`，并交原轮次的消息 ID。Host 仅在当前轮次已获人的授权时自动启动合格队伍。`specialist` 只是人本轮选出的 Agent 指令的临时代号 |
| `proposeMemory`、`proposeSchedule` | 会话的执行上下文带 `proposals` 时可用。Host 只建一条待人确认的提议，从不直接保存或运行；`key` 在会话的通道内唯一，重复只建一条；`external` 拿不准时为真；拒绝的原因不复述内容（外部内容的判断见 [ARCHITECTURE.md](ARCHITECTURE.md#我的-agent-与定时)） |
| `recallMemory` | 只给内置 Harness；只读，只回该归属已确认的记忆 |
| `readAttachment`、`attachmentPath`、`saveAttachment` | 取本轮附件的内容；把不原生交的附件存成会话附件目录里的文件并给出路径；保存 Agent 输出的图片。持久化只存引用，不把附件复制到项目目录；Host 仍验证设备、会话、类型与限额 |
| `trackFiles` | Agent 模式派发提示前固定本轮的会话文件夹，观察其中的文件变化（可能包含其他程序的写入）。`FileTrackingResult.reason` 可随 `truncated` 或 `unavailable` 给出一个已知原因，取值见 `FileObservationReason`。晚到的结算只更新原消息 |
| `extensionReportProject` | Host 已登记且当前仍为普通会话时返回项目 ID。新会话可等 `CreateTaskInput.extensionReportReady` 结算后核对归属 |

ACP 的 `ToolGatewayCallContext.runId` 由 Driver 在收到工具调用时取自实际运行。Host 用它核对模拟器工具仍属于同一轮。设备身份留在 Host 内部。签名见 [harness.ts](../packages/sdk/src/harness.ts)。

### Bridge 契约

签名以 [bridge.ts](../packages/sdk/src/bridge.ts) 为准，可选方法旧 Driver 可以不实现。

**拒绝与「结果未知」。** 客户端把 5xx 当作结果未知并保留原 `requestId` 重试。例外是 `NOT_ACCEPTED_5XX`（`@latch-code/protocol`）里的码：`agent-start-failed`、`agent-refused`、`agent-paused`、`agent-handshake-timeout`、`model-gateway-unavailable`、`agent-busy`、`audit-unavailable`、`presence-unavailable`、`agent-migration-pending`。它们表示什么都没有记下：客户端丢弃 `requestId` 让人重发，Host 放下为这个请求保留的附件。

- `createTask`、`prompt` 只能在这一轮还没有任何记录（没有用户消息、回执、可能之后发出的排队项）时抛这些码。
- 记下任何东西之后失败，用不在清单里的 5xx（如 `storage-unavailable`），让客户端用同一 `requestId` 重试。
- 4xx（408 除外）同样表示没有接收。

| 方法 | Host 期待的行为 |
| --- | --- |
| `start` / `close` | 关闭时等待执行、取消与资源清理 |
| `listTasks` / `detail` | 返回产品 DTO：稳定的消息 ID 与真实状态，不把 Harness 私有类型传给客户端。`detail()` 是可独立渲染的当前状态，不是增量 |
| `taskSummary?(sessionId)` | 返回单个会话的当前摘要（含运行状态）的独立副本，缺失时返回 `undefined`。旧 Driver 沿用原来的列表或详情读取。 |
| `taskMessage?(sessionId, index)` | 返回一个按时间排序的消息副本、同次读取的消息总数与当前摘要。下标从 0 开始，`latest` 表示最后一条，越界时省略消息。Host 在投影后给原生设备分页；需补历史来源标记或未提供定址读取时沿用完整详情。 |
| `taskHead?(sessionId)` | 返回 `detail()` 除 `messages` 外的全部字段，同一时刻的值与详情相同。 |
| `taskRows?(sessionId, selection)` | 只返回 `selection` 指定的顶层消息、各自的下标、首条用户消息的下标与同次读取的摘要；消息内容与 `detail()` 相同，不可修改。`last-turn` 从最近一条开启轮次的用户消息到末尾，`first-user` 是首条用户消息，`inputs` 是用户消息与带 `requestId` 或附件的行，`spoken` 是用户与助手消息，`{ requestId }` 是该请求的全部用户消息。用 `@latch-code/sdk` 的 `selectRows` 挑选。Host 对外部插件和没有这两个方法的旧驱动一律读完整详情再挑选。 |
| `conversationText?(sessionId, selection, includeToolOutputs?)` | 从同次读取返回摘要和指定的顶层消息。默认只取用户/助手文字；`recent` 取最近 128 条已结算正文，`prompt` 取最近非追加用户输入，`all` 和显式 ID 也支持选择已授权工具输出。驱动给 Host 保留输出及文件/模拟器分类所需的工具元数据，Host 完成设备和目标会话投影后只交付输出文字和结束状态。位置只是提示，须核对 ID。旧驱动、以及含工具输出的外部插件路径可从详情取得相同字段。 |
| `createTask` / `prompt` | 按 `requestId` 持久化去重，并把它原样写入用户消息；不支持的模式报错，不把 chat 当 agent。L3 Driver 的 `createTask` 另收到 `expectedLaunchHash`。带 `title` 时（分叉、换 Harness 继续、定时运行）用它作会话的第一个标题，不从 `prompt` 取：分叉的 `prompt` 以 Host 写的原会话记录开头；`title` 不计入请求的去重。Host 提供的 `personalChatInput` 随用户消息保留，供个人聊天的历史搜索核对来源。`PromptOptions.queuedAt` 保留在实际接纳的用户消息上；`turnGuide` 只在执行侧附加给本轮模型而不写入用户消息；`CreateTaskInput.teamLeadWait`（Driver 声明 `teamLeadWait` 时）只记下首条用户消息并保持空闲等待成员结果；`PromptOptions.keepMode` 在外部内容轮次（团队派活）中保留会话已选定的权限档位；`PromptOptions.teamReview` 只由 Host 设置，允许 Standard 在明确授权的验收轮次提供 Host 核验过的带队工具 |
| `steer?(sessionId, prompt, requestId, options?)` | 运行中能接收文字时报告 `TaskDetail.steer`。在新消息实际交付前复核 `options.authorize`，再用 `options.beforeSteer(runId)` 取得结算回调。消息可能已送达时以 `true` 结算，确定未送达时以 `false` 结算。队列和附件追加采用同一约定，重放回执不重新触发回调。 |
| `steerWithAttachments?(sessionId, prompt, requestId, attachments, options?)` | 轮次能接收附件时报告 `TaskDetail.steerAttachments: true`。按普通输入交付全部附件，允许正文为空。准备附件后调用 `options?.authorize()`，带 `runId` 时遵守排队追加的轮次与回执约定。用户消息保存附件引用。 |
| `steerQueued?(sessionId, prompt, requestId, options)` | 只向 `options.runId` 所指的运行追加。实际交付前调用 `options.authorize()` 并核对运行身份，目标已结束时回答 `prompt-required`。确认接收才返回 `injected`，用户消息保留 `requestId`、`steered` 与 `options.queuedAt`。未知结果的重试不得再次投递。只实现 `steer` 的 Driver 仍可接收输入框直接追加的消息。 |
| `cancel` | 等实际执行结算才返回，后端只回「已收到」不够。带 `runId` 时只在它仍是当前运行时取消，并在开始取消的同一步核对（之间没有 `await`）；没有可取消的运行或 `runId` 不符返回 `false` |
| `cancelSubagent?` | 配合 `Subagent.stoppable`：停止一个子 Agent 当前的工作，会话的这一轮继续；发出停止就返回 `true`，那一行写 `stopping` 直到它报告结果 |
| `approvals` / `decide` | 只返回当前有效的审批；并发决定只有一个成功，`optionId` 必须属于该审批，旧审批或重复决定返回 `false`。`via` 记人在哪里决定；`note` 只随拒绝出现，权限回复不能带文字的 Driver 忽略它 |
| `subscribe` | 状态变化时通知；带 `sessionId` 时 Host 合并通知并推送该会话 |
| `liveRuns?` | 同步返回内存中活动的运行，开销只随活动运行数增长；Host 据此发现沉默，不提供就没有沉默通知 |
| `heldTaskIds?` | 同步返回有记录却读不出（存储文件损坏或缺失）的会话 ID：它们不在 `listTasks` 里，也没有删除；有一个时 Host 不把这个 Driver 的列表当作完整，不因会话缺席移除待办等关联 |
| `remove?` | 删除已结束会话的数据；运行中 409 `task-running`。`{ original: true }`：人为这一次删除选了连接入会话的原会话一起删（Driver 声明 `historyDelete`），Host 已先写审计 |
| `warm?` | 在下一轮之前启动已结束会话的进程，像那一轮的绑定一样，不发提示。只在进程数低于自己的上限时做，从不为它停掉别的会话；会话忙时不做。`false` 表示什么都没启动（含失败） |
| `setConfig?` | 从下一轮生效。Host 仅接受自己管理的 ACP 驱动声明 `models.accountSwitch` 与 `models.textRecovery`。后者只允许带文字记录在原账号和模型上重新开始。`options.authorize()` 须在异步准备之后、实际外部修改之前同步调用，抛错即停。只在确定没改时用 409 `task-running` 或 `details.configOutcome`（`not-sent`、`refused`）拒绝；其他错误在回执之后都记为结果未知。模型选项的 `serviceChoice`／`ownChoice` 值让会话换路线，服务的路线由 Host 经 `options.route` 给出；`options.account` 只由 Host 交给声明 `capabilities.models.accountSwitch` 的内置 ACP 驱动（换执行账号，见 [HARNESSES](HARNESSES.md#同一个-harness-的多个账号)），其他驱动不会收到 |
| `readConfig?` | 从 Agent 本身读一项的当前值，不用 Driver 记下的值，只在会话空闲时读，不改任何设置；读取期间拒绝这个会话的发送、追加与修改，并先结束收到未回答修改的进程。`source: 'launch'` 的选项是 Host 管理的启动设置，不能拿持久化值当读回 |
| `readCatalogue?` | 不发提示读取开始前的选项，同时只有一次读取。是否自动读取由 `catalogueRead()` 决定，不在需人请求的 Harness 上自动运行 |
| `classifyConfigChange?` | 修改相对会话预期权限模式是 `neutral`、`stricter` 还是 `wider`；Host 只用它决定是否写放宽模式的审计 |
| `commandCatalogue?` | 只读上次真实会话报告的项目命令（附仅供 Host 复查的 `sourceSessionId`）或该定义自身的命令目录（`source: 'harness'`），不启动或探测程序；目录不授予能力或执行权限（[HARNESSES.md](HARNESSES.md#会话命令)） |
| `commandCatalogueState?` | 与 `commandCatalogue` 配套，返回当前定义是否已核对过自身命令（`checked`）及报告时间（`reportedAt`），供快照的 `HarnessInfo.commandCatalogue` 标记 |
| `latestCommandReport?(accept?, verifySource?)` | 从普通会话缓存选最新有效报告，附 `workspaceId`。`accept` 同步核对来源，`verifySource` 异步核对项目。项目不可用时继续查下一份。只有 `current()` 能在发送前同步确认报告、定义和真实目录，Host 才发布该 Harness 的报告。声明 `extensionSupport.plugins: 'command-sources'` 时可附 `plugins`（短名和可选截断标记），供「设置 › 扩展」显示。见 [HARNESSES.md](HARNESSES.md#扩展) |
| `launchPreview?` | L3 Driver：描述新建会话将启动什么，用于启动指纹与审计；环境变量只给名字 |
| `promptCapabilities?` | 能力要启动后才知道的 Driver 返回最近一次为当前定义启动时报告的 `{ images, text }`；返回了就以它为准，之前返回 `undefined` 时用声明 |
| `listExternalSessions?` 等 | 与 `historyImport` 一起，见 [HARNESSES.md](HARNESSES.md#接入已有会话) |
| `CreateTaskInput.firstStartGuard?: { hash: string, prepare(sessionId: string): Promise<void> }` | 首条消息引用会话时由 Host 提供。Standard 和 ACP 将授权摘要 `hash` 计入请求去重。新请求通过校验后，驱动先等待 `prepare` 把授权绑定到新会话 ID，再提交会话与回执。绑定失败不创建，重放回执不再调用，回调不存盘。ACP 在发送首条提示前还要核实工具网关租约有效，否则本轮失败，不发送提示。 |
| `CreateTaskInput.beforeSeededStart?` | ACP 创建带 `seed` 的新会话时，分配 ID 后先等待 Host 用该 ID 写好接入元数据。写入失败则不创建。回调不存盘，重放创建回执时不再调用 |

**标识。** 会话 ID 与审批 ID 全局唯一（建议带前缀的 UUID），不超过 256 字符；Host 按 ID 路由到 Driver，冲突时先挂载者胜出。

**`detail()` 的字段。** 没有可靠来源的可选字段省略，界面就不显示对应部分。

| 字段 | 约定 |
| --- | --- |
| `Message.state` | `queued`、`awaiting-approval`、`running`、`completed`、`failed`、`cancelled`；工具过程在同一消息 ID 上推进 |
| `liveMessageId` / `liveReasoning` | 最终助手消息沿用该 ID，思考结算到 `reasoning`，界面保留同一行 |
| `activity` | `starting / model / tool / approval / cancelling` 与阶段开始的 `since`；不捏造进度 |
| `TaskSummary.runId` | 每次 `createTask` 或 `prompt` 开始运行时换新值并持久化，同一 `requestId` 的重试不换。最多 128 字符，字母、数字与 `_.:@+-`，以字母或数字开头；其他形式 Host 不转给客户端 |
| `TaskSummary.runOutcome` | `completed / failed / cancelled / interrupted`，执行端真实结算后写入，新运行开始时清除。Host 只把 `completed` 当作自动派发排队项的依据，缺失时暂停 |
| `TaskSummary.runEnd`、`Message.interrupted`、`Message.errorCode` | 运行不是以普通回答结束时的原因；Host 停止时中断的一轮记 `host-stopped`（[STREAMING.md](STREAMING.md#运行的真实状态)） |
| `TaskSummary.live` | 只在运行期间、不持久化；`silenceThresholdMs` 与 `silent` 由 Host 计算，Driver 写了也被丢弃 |
| `ToolDetail.decision` | `{ outcome: 'allowed' \| 'rejected' \| 'expired' \| 'cancelled', at, via? }`。人的选择带 `via`；没有人回答（停止、超时）写 `expired` 或 `cancelled`、不带 `via`，不写成 `rejected`。不写设备名 |
| `Approval.toolCallId` | 对应 `tool:<toolCallId>` 的工具行 |
| `TaskSummary.level`、`TaskDetail.permission`、`sync`、`AppSnapshot.revision`、`Approval.advisory` / `riskReason` | 由 Host 生成，Driver 不填 |
| `Approval.risk` | 只有内置 Harness 的运行时记录它，Host 再按当前分级重算；外部 Driver 的审批一律由 Host 标为 `R2` |

外部 Driver 必须说明崩溃后的恢复方式、未知副作用的处理与无法取消的操作；Host 不替它提供内置 Harness 的原子回执与崩溃修复。

### 清空上下文

个人聊天的前台续聊或追加交给内置 Harness 时，Host 通过 `PromptOptions.authorizeBuiltinMode` 或 `SteerOptions.authorizeBuiltinMode` 检查设备权限。内置 Harness 用写入新消息时的实际档位调用它，已经接收的同一请求直接读回执。回调仅在 Host 进程内使用。

`CreateTaskInput.teamPlanning` 与 `PromptOptions.teamPlanning` 只由 Host 设置。Standard 只读这次任务的文字和 `turnGuide`，只提供 `propose_todos`。对话已有的历史和外部资料标记留在原处，下一次普通对话仍可使用。

Host 提供的 `teamPlanningRequest` 含设备 ID 与请求摘要，随 Standard 的原请求回执写入同一次提交。`Bridge.teamPlanningReceipt` 只读取这项已存在的记录，供 Host 复核提交来源和判断重试。未指定会话 ID 时查创建回执，指定时只查此会话的消息回执。

`CreateTaskInput.teamFileEdits` 和 `PromptOptions.teamFileEdits` 由 Host 给本轮团队成员。Standard 在开始轮次及执行每次直接编辑前调用 `authorize`，仅对 `permits` 接受的 R1 文件工具跳过逐次审批。文件工具在实际发布改动前调用执行上下文的 `authorizeFileWrite` 再核对权限。授权只在当前轮次有效，成员的会话档位按原设置。手动选「只看不改」「先问你」撤下后续自动轮次的编辑资格。

`PromptOptions.teamRequest: true` 只来自较早从团队面板发给 Codex 的轮次的重试：该选项参与请求去重并随用户消息保存。

`PromptOptions.freshContext: true` 要求这一轮在新的上下文里开始：Harness 看不到之前的消息，消息留在记录里，这一轮的用户消息带 `freshContext`。

- 只有在详情里声明 `clearContext: true` 的 Driver 收到它；它计入请求的幂等哈希。
- Driver 在这一轮被接纳前就放下了旧上下文、这一轮却被拒绝时，详情带 `contextCleared: true`，直到下一条用户消息记下。

### Agent 上下文

`CreateTaskInput.agentContext` / `PromptOptions.agentContext` 是 Host 构造的 `AgentExecutionContext`，不是 HTTP 客户端能授予的权限。Driver 用 `HarnessDriver.agentContext` 声明接收方式，未声明的收不到：

- `private`：`instructions` 只对当前运行可见，不进入公开消息或可分叉的历史，并对每轮输入校验原归属。
- `first-turn`：`brief` 随第一轮发给 Harness，并记在那条用户消息的 `agentBrief`。

说明、记忆与数据范围的规则见 [ARCHITECTURE.md](ARCHITECTURE.md#我的-agent-与定时)。

## 验证与调试

```sh
pnpm typecheck
pnpm exec vitest run --config vitest.config.ts tests/registry.test.ts tests/runtime.test.ts apps/host/test/hub.test.ts apps/host/test/risk.test.ts apps/host/test/providers.test.ts apps/host/test/egress.test.ts
pnpm build
pnpm test:e2e
```

- 新增 Provider 或工具时写聚焦的 Vitest 用例：参数异常、信号取消、流截断、清理失败与真实副作用。
- Provider 测试注入假的 `FetchLike`，或用 `createEgressFetch({ allow: () => ['127.0.0.1:<端口>'] })` 放行本地假服务，不访问回环以外的网络。
- 启用失败先看激活错误，检查重复的能力名与资源清理；`plugin-in-use` 时先等待或取消会话。
- 持久化中断后先核对工具的真实副作用，不靠重复点「允许」或复用旧 `requestId` 强制重跑。
