# @latch-code/sdk

插件与 Harness 驱动的作者契约层：`LatchPlugin` 与 `PluginContext`（`src/plugins.ts`）、`HarnessDriver`（`src/harness.ts`）、`Bridge`（`src/bridge.ts`）、`AppError`（`src/errors.ts`）及 `definePlugin`、`defineHostModule`（`src/define.ts`），不含 Host 运行时实现。

## 不可由静态检查替代的不变量

- **外部发布包隔离**：`src/author.ts` 构建发布的 `@latch-code/plugin-sdk`（`apps/host/scripts/build-plugin-sdk.ts`），禁导出 `AppError` 或引用 workspace 包（`apps/host/test/plugin-npm-staging.test.ts`）。`./plugins`、`./harness` 触达的文件间只用 `import type`，兼容未开 `allowImportingTsExtensions` 的外部工程（`tests/plugin-sdk.test.ts`）。`./testing`（`src/testing.ts`）保持零导入，`./node`（`src/node/`）公开类型不暴露 Node 类型。
- **零身份通道与运行同步取消**：`src/transports.ts` 不向驱动传递设备凭据；`src/panels.ts` 转发无 React 依赖的面板 props。`TaskSummary.runId` 在每次新运行启动时轮换落盘；`Bridge.cancel` 带 `runId` 时必须在发起取消的同一同步步核对当前运行（`tests/runtime.test.ts`）。定址读取（`taskSummary`、`taskMessage`、`conversationText`）须出自同次快照并按消息 ID 核对位置。
- **投递前授权与 Host 独占字段**：`Bridge.steer`、`firstStartGuard.prepare` 与 `setConfig` 均在外部动作前复核授权，回执重放不重复触发回调；`readConfig` 只读 Agent 实时报告值。`outsideContent`、`teamPlanning`、`teamReview` 仅由 Host 设置，`WorkTodoProposal.group.size` 由驱动按同组工具调用填入；附件在握手后复核能力，不原生支持的经 `attachmentPath` 交出。

## 按需参考

修改公开签名时同步更新：
- 插件食谱、`PluginContext` 生命周期、设置与面板：[`docs/PLUGIN-DEVELOPMENT.md`](../../docs/PLUGIN-DEVELOPMENT.md)
- 工具分级、Provider、托管服务 `lst1.` 与 `Bridge` 契约：[`docs/plugins/capabilities-and-services.md`](../../docs/plugins/capabilities-and-services.md)
- 插件市场、资产包审阅与自动接线：[`docs/plugins/marketplace-and-creation.md`](../../docs/plugins/marketplace-and-creation.md)
