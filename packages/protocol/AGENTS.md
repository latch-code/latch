# @latch-code/protocol

浏览器与 Host 共用 DTO。会话与审批见 `src/sessions.ts`，看板的组与等待判定见 `src/board.ts`，标签规范见 `src/board-tags.ts`，待办见 `src/work-items.ts`，快照与事件见 `src/snapshot.ts`，正文增量见 `src/task-delta.ts`，设备、登记与本机确认见 `src/devices.ts`。Harness 与 Agent 见 `src/harnesses.ts`（`AgentRecord` 限 Host），模型服务和设置见 `src/settings.ts`，能力、交接、导入会话见 `src/{features,handoffs,history}.ts`，改动与行级反馈见 `src/{changes,review-notes}.ts`。预设及安全文字见 `src/{presets,agent-presets,text,listeners,decision,risk}.ts`，审批卡与本机确认共用 `RISK_REASON_TEXT`。`src/ui.ts` 定义插件面板、技能与有限数据文档，`src/files.ts` 定义预览元数据与目标。无 I/O。

isomorphic：用 ECMAScript 标准库，禁用 `node:*`、DOM 与 Node 全局变量（`tsconfig.isomorphic.json`、`.oxlintrc.json`）。没有依赖，不使用其他 workspace 包；模块没有副作用。入口 `.` 导出类型与值，`./types`（`src/types.ts`）只有类型。

不变量：
- 沉默算运行中。派发计划仅在提问详情。排队预览标 `textClipped`。
- 工作电脑只含 Host 与助手 ID，缺省本机。协作按 Agent ID，收发分别授权，缺省关。
- `side-questions.ts` 选区偏移按 UTF-16，差异带修订号。旁问走独立路由，转聊天用引用标题。
- `autoTeam` 只表示用户授权 Host 为当前轮次启动符合条件的分工。临时专家代号仅指向人本轮选出的 Agent 指令。
- `@latch-code/sdk` 的类型只用 `@latch-code/protocol/types`，见兼容用例（`tests/plugin-sdk.test.ts#type-check in an outside TypeScript project that does not allow .ts import extensions`）。外部项目只接受仅含类型的 .ts 路径导入与导出，所以 `src/types.ts` 只写 `export type`，值由 `src/index.ts` 导出；新模块两处都要加。
- 技能无正文和私有路径，Harness 插件报告限短名与截断标记。React 面板只含模块摘要，源码经认证另取；数据面板禁 HTML、脚本、样式。
- 页面与 Host 同版。`canReferenceConversation` 按目标声明。
- `agent-presets.ts` 只放浏览器可用的展示与启动数据；权限行为写在 `packages/harness-acp/src/profiles/`。
- 账号目录与环境变量值不出 Host，客户端凭 Harness ID 选账号。
- 改 `src/text.ts` 前读根 `AGENTS.md`「共享安全编码」。
- 配对用 `pairRoute`（`src/model-route.ts`）；互译仅 Responses/Anthropic→Chat、Anthropic↔Responses。Host 重算，不信客户端。
- Host 与页面只用 `isLocalListener` 判定「这台电脑」，仅 `unix` 为真。新增入口写进 `LISTENER_CLASSES` 和 `apps/host/test/auth.test.ts` 的本机入口用例。
- Agent 导入导出共用 `AGENT_FILE_BYTES`。中继导入共用 `relay-file.ts`，保留显式 null 回执哈希。
- `src/files.ts` 的 `imageDimensions` 只读有界文件头，Host 元数据与浏览器头像解码前共用。
- `file-refs.ts` 只收相对引用。`largeFiles` 允许超 `fileBytes` 分片上传。`AttachmentRef` 仅元数据，无私有路径；新增字段须同步两个 Harness 的持久化 schema。
- 文件上下文区分 session 和带 Harness 的 workspace；目录 DTO 不含绝对路径，旧会话 `FileOpenTarget` 仍兼容。
- `pluginCreation` 由 Host 投影；`source.kind` 区分创作包与页面。
- 插件资产摘要含不可用原因，无私有路径。审阅绑修订与基版。`HostCatalog.workspacePages` 只报启用的内置页标识与版本。
- 项目会话按 ID 归属，旧记录缺省为默认目录；`project-sessions.ts` 仅普通 Code 摘要。分工显式选收件人。
- 插件页面 DTO 无凭据（[APP-PAGES](../../docs/APP-PAGES.md)）；`terminal.ts` 区分会话和项目，仅 `host.sock`。

按 `pnpm check -- --plan`。消息与快照见 [docs/STREAMING.md](../../docs/STREAMING.md)，代码地图见 [docs/ARCHITECTURE.md](../../docs/ARCHITECTURE.md)。
