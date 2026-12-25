# @latch-code/e2e

端到端验收套件（Vitest 驱动 Playwright、Electron 与原生模拟器）。流程映射见 `scripts/verify-plan.ts` 与 [regression-and-native.md](../docs/testing/regression-and-native.md)。

| 路径 | 职责 |
| --- | --- |
| `*.e2e.ts` | 浏览器、桌面端（`desktop*.e2e.ts`、`multi-host*.e2e.ts`、`linux-host.e2e.ts`）与原生模拟器验收 |
| `helpers/host.ts`、`helpers/browser.ts` | `startTestHost`（经 `@latch-code/host` 绑定 testkit）；`enrollBrowser`、`connected` 与 `browserLaunchOptions` |
| `helpers/{layout,motion,prompt,visual,security}.ts` | 可达性与 `openSession`；`motionEnded`；CodeMirror 草稿读写；`stillMotion` 固定截图对比；安全界面样式核验 |
| `vitest.config.ts` | 文件串行执行，单用例与钩子超时 120 秒 |

`node` 环境；依赖只写 `devDependencies`，Vitest 复用根项目版本；Playwright 从自身路径解析根 `package.json` 的 `electron`。

## 不可由静态检查替代的不变量

- 在仓库根目录运行 `pnpm test:e2e` 或 `pnpm exec vitest run --config e2e/vitest.config.ts e2e/<name>.e2e.ts`（按 `pnpm check -- --plan` 选择受影响文件）。
- 页面读取 `dist/web`（或 `LATCH_E2E_UI_DIR`），改动前端后必须先运行 `pnpm build`；浏览器默认用 Playwright Chromium 或 `LATCH_BROWSER_PATH`。
- 一律使用临时目录、端口 `0`、测试确认后端、假 SSH、内存剪贴板与本地假模型/假 ACP；真实 CLI（如 `harness-acceptance.e2e.ts`）与性能基准须显式开启。`test-results/` 截图不含凭据或真实二维码。
- Electron 用例仅在 macOS 且设置 `LATCH_ELECTRON_E2E=1` 时运行，必须传临时 `--latch-user-data` 与 `--use-mock-keychain`。
- `desktop-device.e2e.ts` 与 `ios-*.e2e.ts` 只操作并清理本次新建的 `latch-` 模拟器，宿主剪贴板同步开启时不写入连接码。
- `visual.e2e.ts` 固定页面与 Host 时钟、名称和路径，用 `data-capture="still"` 冻结动效（独立于 `data-motion`）。

## 按需参考

- [E2E 与视觉验收](../docs/testing/e2e-and-visual.md) · [按改动选择回归](../docs/testing/regression-and-native.md) · [TESTING.md](../docs/TESTING.md)
