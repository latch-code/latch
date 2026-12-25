# @latch-code/app-sdk

插件隔离页面框内的作者面与运行时：`defineApp`（`src/index.ts`）、桥客户端（`src/bridge.ts`）、受限界面原语封装（`src/ui.tsx`）与框内引导运行时（`src/runtime.tsx`）。桥消息结构与校验位于 `@latch-code/protocol` 的 `src/app-bridge.ts`。

## 不可由静态检查替代的不变量

- **仅在页面框内运行**：主工作台只用 `@latch-code/protocol` 的桥消息校验，不导入本包；唯独 `apps/web/src/app-frame/runtime.ts` 单独打包成引导页并将 `@latch-code/ui` 原语注入 `startRuntime`。
- **零凭据与禁网执行**：框内无设备凭据或 Host 地址；`src/runtime.tsx` 在加载页面代码前移除 WebRTC、`WebTransport`、媒体流构造器及 `navigator` 上的 `mediaDevices`、`connection`、`sendBeacon`。通信仅走父页面移交的单一 `MessagePort`；`APP_BRIDGE_METHODS` 无审批、授权或配对方法，秘密与路径只能请求壳层弹出原生编辑框。
- **单次握手与哈希校验**：运行时只收一次来自 `parent` 且匹配 `#nonce=` 的 `init`，核对模块字节 SHA-256 等于 `bundleHash` 后从 `Blob` 导入 `defineApp` 导出，此后忽略窗口消息；框内仅将真实按下的 `Esc` 与 `Cmd`/`Ctrl` 组合键转交壳层。
- **白名单属性与冻结模块**：`src/ui.tsx` 剔除 `secure`、图标、快捷键及对话框、菜单、Toast 等浮层。`react`、`react/jsx-runtime` 与 `@latch-code/app-sdk`（兼容名 `@latch/app-sdk`）挂载于冻结的 `globalThis.__latchModules`。
- **CSP 脚本哈希同步**：引导脚本哈希写死在 Host 与桌面端 CSP 中（`apps/web/test/app-pages.test.ts` 校验可复现性）；修改本包后须先执行 `pnpm build:web`。

## 按需参考

- 清单能力、按能力集合的本机信任、`via` 核对、沙箱构建与桥协议见 [`docs/APP-PAGES.md`](../../docs/APP-PAGES.md)。
- 单测运行 `pnpm test --project @latch-code/app-sdk`（`test/bridge.test.ts`）；端到端回归见 `e2e/app-pages.e2e.ts` 与 `e2e/desktop-app-pages.e2e.ts`。
