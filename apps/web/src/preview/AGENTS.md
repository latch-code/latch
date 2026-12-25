# 文档与媒体预览（`apps/web/src/preview`）

本目录负责文件树、差异历史及富文档的隔离预览。

## 不可由静态检查替代的不变量

- **子框与 Worker 边界。** `office-frame.ts`、`diagram-frame.ts`、`drawing-frame.ts`、`html-frame.ts`、`widget-frame.ts` 与 `html-canvas.ts` 为独立 IIFE 入口，仅运行在无凭据的不透明 `sandbox="allow-scripts"` 子框内；`zip.ts` 与 `xlsx.ts` 禁入主应用。`csv.worker.ts` 与 `highlight.worker.ts` 在独立 Worker 运行；`PdfPreview.tsx` 仅调核心 API 与专用 Worker（`Range` 排他末尾转为 `end - 1`，仅加载固定目录的校验 CMap/字体，禁 XFA、WASM、脚本、自动拉取与注解层 DOM）。
- **单通道与零秘密透传。** 父页掌管鉴权、CSP（禁网、Worker、子框与导航）、`nonce`/来源校验、超时与销毁，仅经单条 `MessageChannel` 传入单份授权文件的字节、类型与有界选项，严禁传入密钥、路径、会话状态或任意 URL；双方按 `types.ts` 校验消息（表格单页上限 1,000 行、200 列、100 万字符，不传原型或原始异常）。
- **解析限额与脚本封禁。** 解压前校验 ZIP 头部与实际膨胀字节，拒绝加密、路径穿越、超限或不支持的 ZIP64；解析前限制 PPT 形状与 XML 节点数并剥离外部关系（DOCX 外链转内部锚点，仅父页真实用户手势可打开映射 URL）。表格不求值公式（仅显缓存值与截断标记，CSV 保纯文本）；图表仅绘词法校验图像；静态 HTML 剥离脚本，`html-script` 与 `widget` 仅限带网络限制的桌面壳；禁 HTML 字符串 sink 与默认 Trusted Types。
- **摘录与资源回收。** 摘录须验请求 ID、版本（绑单一 ETag）与 2,000 字上限，只追加草稿不自动发送（聊天室预览只读）。会话标签与指定 Harness 的项目树隔离（懒加载分页、不跟符号链接、淘汰干净标签时保留未保存草稿）。切换文件、失权或卸载时终止 Worker、关端口并释放资源；许可存于 `public/licenses/`。用例：`apps/web/test/preview-data.test.ts`、`e2e/preview-renderers.e2e.ts`。

## 按需参考

- [会话文件与路径规则](../../../../docs/architecture/host-and-paths.md#会话文件) · [改动与文件编辑](../../../../docs/architecture/security-rules.md#改动与文件编辑)
