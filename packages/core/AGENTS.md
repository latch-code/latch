# @latch-code/core

Cordis 插件注册表（`src/registry.ts`）、Standard 执行循环（`src/runtime.ts`，单会话更新按需复制）、面板文档校验（`src/ui-panels.ts`）与每会话一个文件的会话存储（`src/store.ts`，布局与迁移在 `node-kit/session-files.ts`）；子路径 `@latch-code/core/node-kit` 放 Host 与 Harness 共用的 Node 工具：`canonicalJson`、`sha256Hex`、`writeFileAtomic`、`syncDirectory`、`sessionFiles`、`redactSecrets`，以及运行计时 `RunClock` 与 `ReasoningTimer`。`./file-tracking` 供 Driver 共用运行文件观察生命周期。Host 负责组合与 Harness 路由。

运行环境 node；只用 `@latch-code/protocol`、`@latch-code/sdk`、`cordis` 与 `zod`。`tsconfig.core.json` 开启 `erasableSyntaxOnly`。

不变量：

- 只有 `src/registry.ts` 和 `tests/registry.test.ts` 导入 `cordis`。升级前用该契约测试验证逆序清理、失败汇总、租约与替换。
- `src/node-kit/` 只导入 `node:` 模块与本目录文件（`.oxlintrc.json`）：`apps/web/vite.config.ts` 经 `host-state.ts` 让 Node 只剥离类型加载它，导入它也不会带出注册表或 Cordis。
- 技能在激活时复制、在运行租约中固定，并随输入持久化；替换不改变已开始的一轮。技能与两种界面共享包生命周期，客户端模块只发布元数据与摘要，源码经认证单独读取（`tests/skills.test.ts`、`tests/ui-panels.test.ts`）。
- Host 分级，抛错按 R2（`tests/runtime.test.ts`）。
- 会话创建时固定文件夹，`cwd` 必须是项目主文件夹，其余也须属于项目。输入、审批前重验，否则 409 `workspace-changed`。
- 新秘密格式补 `redactSecrets`。凭据格式供 `containsSecret` 检查，携带它的 Cookie、头、URL 参数与 userinfo 规则只用于日志。改 `canonicalJson` 前读根「共享安全编码」。
- 引导在工具批次结算后随下一步交给模型，沿用原轮次和步数上限。
- 附件历史只持久化引用；每轮经注入的 `readAttachment` 读取并核对字节，图片必须由所选模型明确声明 vision，绝不把 base64 写入快照。
- 工具结果按最终请求计量，限量保存字节数、纳入状态和来源引用。引用不发给模型。查项目标外部来源。
- 文件产物只记运行期间的观察。保存创建证据和漏记原因，晚到结算只更新原消息。范围与预算见 ARCHITECTURE。
- `propose_memory`、`propose_schedule` 与只读的 `recall_memory` 需 `proposals` 和 Host 回调，文字委托关闭，普通只对话可用，不分级。提议待人保存，上次清空以来有 R2、外部输入或记忆，或本轮无人值守时标外部（`tests/{propose,recall}-memory.test.ts`）。
- `teamPlanning` 只读本轮输入和指引，只给 `propose_todos`，保留历史和外部标记。运行时填组大小和消息 ID，Host 授权。无人值守轮次须有 `teamReview` 与名单才给带队工具。
- `teamFileEdits` 逐次复核 Host 授权，只放行指定 R1 文件工具。手动选 `plan` 或 `ask` 撤下成员资格。
- Agent 的说明与记忆只在本轮 Run 传递，不进入持久历史；带 `personal` 的旧会话拒绝新一轮（409 `session-read-only`）；显式 pluginIds 同时约束工具展示与实际分发，缺选中的插件就拒绝；带 expectedRevisions 的租约还要同步核对实际 Provider 与完整插件修订。
- `retire()` 先禁止新租约，旧代等真实释放后清理。自定义插件收紧与旧停用接口的区别见 [PLUGIN-DEVELOPMENT.md](../../docs/PLUGIN-DEVELOPMENT.md#插件对象与生命周期)。
- 传输租约先失效并关闭，再等真实 release 才卸载；不能把永久监听变成无法停用的普通运行租约。见 [TRANSPORT-PLUGINS.md](../../docs/TRANSPORT-PLUGINS.md)。

测试在根 `tests/`（`pnpm test --project latch`）；要跑什么按 `pnpm check -- --plan`。见 [STREAMING](../../docs/STREAMING.md)、[插件生命周期](../../docs/PLUGIN-DEVELOPMENT.md)。
