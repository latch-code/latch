# @latch-code/ui

浏览器与桌面端的设计系统包：提供令牌 `src/tokens.css`、基础样式 `src/base.css`、`src/ui.css`、`src/styles/` 与 `ui-` 前缀原语（入口 `src/index.ts`）。前端须先导入 `tokens.css` 再导入 `ui.css`。设计规则与落地食谱见 [docs/DESIGN.md](../../docs/DESIGN.md)。

## 不可由静态检查替代的不变量

- **主题切换与令牌锁。** 切换主题必须调用 `switchTheme` 屏蔽过渡闪烁。新增颜色令牌时，须在系统深色媒体查询与 `data-theme="dark"` 下同步定义，并加入 `src/tokens.css` 末尾对 `[data-secure]`、`[data-lock]` 的 `!important` 锁表；外观自定义只允许写锁表内的 `CUSTOM_TOKENS`（见 [docs/CUSTOMIZATION.md](../../docs/CUSTOMIZATION.md)）。
- **插件公开契约。** `src/plugins.ts` 定义共享的 `PluginPanelProps` 与控件；`StatusPill` 属于公开插件 API，严禁改名或破坏签名。
- **无障碍、禁用态与浮层管理。** 原语变体用 `data-*`，状态直接用 ARIA 属性；禁用一律用 `aria-disabled` 保留键盘聚焦与原因提示框并拦截点击；成组单选只留单一 Tab 停靠点。浮层统一经 `pinLayer` 与 `LayerSize` 定位并归还焦点：`Modal` 内部同步关闭不向外回调，浏览器关闭只回调一次且内层不冒泡到外层；卸载使用静态快照淡出，但 `data-secure` 安全面及含密码框、`iframe` 的弹层严禁留快照，安全 `Drawer` 不播动效。
- **状态纪元与动效。** 原语只呈现真实能力（快捷键 `Kbd` 为无框淡色文字）。`src/status.tsx` 仅让运行转圈旋转且离屏暂停，仅在 `LiveChanges` 纪元不变时对亲眼所见的变化做交叉淡化；`src/motion.tsx` 统一经 `motionAllowed` 判断，折叠高度仅走 CSS 网格行并挂 `hidden="until-found"`，背景画布避让安全面并在可见流式输出时暂停。

## 按需参考

- [设计令牌与落地食谱](../../docs/DESIGN.md) · [界面原语与通用组件](../../docs/design/primitives-and-components.md) · [组件测试与视觉截图](../../docs/testing/e2e-and-visual.md#组件测试浏览器模式)

`test/` 在真实浏览器模式运行；新增或改动原语须在 `test/gallery/` 补齐全部状态，运行本包单测并核验 `e2e/visual.e2e.ts` 截图。
