# @latch-code/protocol

| 路径 | 职责 |
| --- | --- |
| `src/types.ts`、`src/index.ts`、`src/features.ts` | 纯类型入口（供 `@latch-code/sdk` 与外部插件使用）、运行时值入口与 Host 能力位 |
| `src/sessions.ts`、`src/snapshot.ts`、`src/task-delta.ts`、`src/board.ts`、`src/work-items.ts` | 会话、审批、全局快照、流式增量、看板等待判定（`waitKindOf`）与待办 DTO |
| `src/devices.ts`、`src/listeners.ts`、`src/risk.ts`、`src/decision.ts`、`src/text.ts` | 设备登记、本机确认、`isLocalListener` 本机判定、风险文案、拒绝附言与安全转义 |
| `src/harnesses.ts`、`src/custom-agents.ts`、`src/agent-rooms.ts`、`src/teams.ts`、`src/team-presets.ts` | Harness 目录、我的 Agent、聊天室寻址解析（`parseRoomMentions`）、团队与编制 DTO |
| `src/model-route.ts`、`src/files.ts`、`src/attachments.ts`、`src/computers.ts`、`src/relay-endpoint.ts`、`src/ui.ts` | 模型路由配对（`pairRoute`）、文件头尺寸、附件引用、跨机目录、中继地址语法与面板 DTO |

## 不可由静态检查替代的不变量

- **双入口同步与零副作用**：模块不含加载期副作用或 I/O；新增模块必须同时在 `src/types.ts`（严格只写 `export type`，由 `tests/plugin-sdk.test.ts` 守卫）与 `src/index.ts` 导出。
- **DTO 零私有路径与零秘密**：下发客户端的 DTO（`AttachmentRef`、文件目录、技能与插件摘要、面板模块、Harness 列表）严禁包含 Host 绝对私有路径、账号目录、环境变量值或技能/面板源码；数据面板禁含 HTML、脚本或样式。`AttachmentRef` 新增字段须同步 Standard 与 ACP 持久化 schema。
- **权威判定不漂移**：仅 `isLocalListener`（`src/listeners.ts`）可判定「这台电脑」且只对 `unix` 为真，新增入口须同步 `LISTENER_CLASSES` 与 `apps/host/test/auth.test.ts`。模型协议配对只经 `pairRoute` 并由 Host 重算。
- **跨端共享编码与语义**：改 `src/text.ts` 须同步共享安全编码清单与 `packages/testkit/vectors/security-v1.json`；放宽 `src/relay-endpoint.ts` 须同步 iOS `AddressBookCodec.relayURL`；改 `waitKindOf` 须同步 `packages/testkit/vectors/board-v1.json`。`src/side-questions.ts` 选区按 UTF-16 计量；静默会话仍属运行中，仅阻塞提问计等待。

## 按需参考

- [扩展步骤食谱](../../docs/ARCHITECTURE.md#新功能写在哪里扩展步骤食谱) · [STREAMING.md](../../docs/STREAMING.md) · [APP-PAGES.md](../../docs/APP-PAGES.md)
