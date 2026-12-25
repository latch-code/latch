# @latch-code/site

Latch 官网（Astro 静态站），固定单一深色主题，不依赖其他 workspace 包也不被导入。路由含英文 `/`、`/download/`、`/plugins/` 与中文 `/zh/`、`/zh/download/`、`/zh/plugins/` 及 404、`robots.txt`、`sitemap.xml`。构建时优先读 `SITE_PLUGIN_MARKET` 或相邻 `plugin-market` 仓库（缺省回退 `examples/latch.catalog.json`），生成 `/plugins/latch.catalog.json`、兼容 `catalog.json` 及按字节摘要命名的插件包，并与工作台共享 `examples/marketplace/` 精选封面。

- **命令与部署。** 根目录运行 `pnpm build:site`（输出 `apps/site/dist`，默认 `https://latch.codes`，可设 `SITE_URL`）与 `pnpm dev:site`；本目录提供 `pnpm preview`、`pnpm check:seo` 与 `pnpm measure`。经 `wrangler deploy -c apps/site/wrangler.jsonc` 部署至 Cloudflare Workers 纯静态托管，配置不含账户 ID 或密钥。
- **媒体契约。** `public/img`、`public/video`、`public/og` 及 `src/pics.json`、`src/hero.json`、`src/films.json` 由外部录制脚本生成，带内容哈希配合 `public/_headers` 长期缓存，不手动编辑，由 `src/media.ts` 在构建期校验（支持 `SITE_HERO`、`SITE_FILMS` 测试覆盖）。

## 不可由静态检查替代的不变量

- **双语预渲染与真实展示。** 所有可见文案在 `src/i18n.ts` 与媒体 JSON 中双语齐备，构建时按语言分别预渲染完整 HTML。外部链接集中于 `src/config.ts` 的 `LINKS`（为空时提示即将开放，不填假地址）。插件归档仅读取声明的普通文件，拒绝符号链接与硬链接。只展示真实功能与 `public/brands` 品牌，不虚构数字或背书。
- **渐进增强与性能预算。** 唯一页面脚本为 `src/scripts/site.ts`，不引入运行时框架或第三方脚本；无脚本时内容完整可读（静态替代仅在 `html` 带 `js` 类时隐藏），动画遵守 `prefers-reduced-motion`。首屏外图片懒加载、首屏影片空闲后下载；`pnpm measure` 手机档要求 LCP ≤ 1 s、CLS = 0、TBT ≤ 50 ms，首屏不含视频 ≤ 250 KB，首屏影片桌面 ≤ 1.5 MB、手机 ≤ 1 MB。由 `test/build.test.ts` 与 `scripts/seo-check.ts` 回归校验。
