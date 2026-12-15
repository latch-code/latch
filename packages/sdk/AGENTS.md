# @latch-code/sdk

插件作者面：`LatchPlugin`（兼容名 `HarnessPlugin`）、`PluginContext`、Provider、Tool、技能、数据与 React 面板（`src/plugins.ts`）、`HarnessDriver`（`src/harness.ts`）、`Bridge`（Host 与 Harness 之间的协议，`src/bridge.ts`）、`AppError`（`src/errors.ts`）与恒等辅助 `definePlugin`、`defineHostModule`（`src/define.ts`）。不含 Host 的实现。`src/author.ts` 是暂存发布的 `@latch-code/plugin-sdk` 入口（`apps/host/scripts/build-plugin-sdk.ts`），不导出 `AppError`，不引用 workspace 包（`apps/host/test/plugin-npm-staging.test.ts`）。

运行环境 node；只依赖 `@latch-code/protocol`，且只用 `@latch-code/protocol/types`。`tsconfig.sdk.json` 开启 `isolatedDeclarations`（导出须写明类型）与 `erasableSyntaxOnly`（Node 会只剥离类型就加载本包）。入口 `@latch-code/sdk`，以及只含类型的 `./plugins`、`./harness`；作者的运行时辅助 `./testing`（`src/testing.ts`，平台无关、不导入任何模块）与 `./node`（`src/node/`，只用 `node:`，公开类型不提 Node 的类型）。

不变量：

- `./plugins`、`./harness` 由根包再导出为 `latch/plugin-sdk`、`latch/harness-sdk`；它们引到的文件之间只用 `import type`，外部项目不开启 `allowImportingTsExtensions` 也能检查（`tests/plugin-sdk.test.ts#type-check in an outside TypeScript project that does not allow .ts import extensions`）。
- 插件可组合 Host 模块、技能、工具、界面、Harness 和连接载体，统一归属和清理；只经 `PluginContext` 注册能力。连接通道用平台无关 AsyncIterable/write/close，不向 driver 交设备身份。面板 props 不含 React 类型，从 protocol 的 `src/plugin-panels.ts` 经 `src/panels.ts` 导出给暂存 SDK，web 类型检查保证与 UI 控件相符。
- `Bridge.conversationText` 默认取顶层人/助手正文，含工具时保留 Host 核对可见输出所需的字段。给定位置须核对消息 ID。
- 可选的 `Bridge.taskSummary` 返回与该会话详情一致的当前摘要，包含实时状态。Host 仍按列表权限裁剪。可选的 `taskMessage` 按下标取单条副本，总数与摘要取自同次读取。
- `TaskSummary.runId` 在每次运行开始时换新并持久化；`Bridge.cancel` 带 `runId` 时只在它仍是当前运行时取消，并在开始取消的同一步核对，迟到的取消不会停止之后开始的运行（`tests/runtime.test.ts#names each run on the session, keeps the name across a restart, and leaves a run alone when a cancel names another`）。
- `Bridge.steer` 等追加入口在实际交付前复核授权并调用 `beforeSteer`，重放回执不触发。队列追加核对目标轮次，保存排队时间。
- 首条引用的 `firstStartGuard.hash` 计入去重，提交前等待 `prepare`，重放不调用。
- 回复绑定来源，按会话授权，未知不重发。
- 改接口时同步 [docs/PLUGIN-DEVELOPMENT.md](../../docs/PLUGIN-DEVELOPMENT.md) 的签名。
- `CreateTaskInput` 和 `PromptOptions` 的 `outsideContent` 由 Host 设置，与对应消息同时保留。
- `WorkTodoProposal.group.size` 由驱动从整组工具调用填入。Host 核对自动组队授权，独立分工的 `teamPlanning` 与验收用的 `PromptOptions.teamReview` 也只由 Host 设置。
- 附件在 Bridge/Message 里用元数据引用，在 Provider 输入里用经 Host 校验的 `AttachmentContent`；Harness 必须显式声明能力并在实际协商后复查，缺少 Host 读写接口时拒绝；原生不收的经 `attachmentPath` 按路径交出。
- `setConfig` 在异步准备后、外部修改前调用 `options.authorize`；拒绝立即结束，回调和配置原值不进入持久回执。409 `task-running` 只用于还没发给 Agent 的拒绝，`details.configOutcome` 只标确定没改的拒绝，Host 把它们记为失败。`readConfig` 只读 Agent 本身报告的值，不改设置。

测试在根项目 `tests/`（`pnpm test --project latch`）；要跑什么按 `pnpm check -- --plan`。
