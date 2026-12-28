# @latch-code/host

| 路径 | 职责 |
| --- | --- |
| `src/server.ts`、`src/routes/` | HTTP/SSE 入口、四阶段路由分发、10 个 `SerialDomain` 锁域、设备投影与限速 |
| `src/auth.ts`、`src/presence.ts`、`src/audit.ts`、`src/policy.ts`、`src/egress.ts` | 设备登记、本机确认、哈希链审计、安全与出站策略 |
| `src/model-gateway.ts`、`src/model-gateway/`、`src/tool-gateway.ts`、`src/risk.ts` | 模型网关、进程级凭据绑定、工具网关与风险分级 |
| `src/hub.ts`、`src/host-state.ts`、`src/paths.ts`、`src/worktrees.ts`、`src/files/` | `HarnessHub` 路由、单写者锁、项目路径与工作树、有界文件检索 |
| `src/custom-agents.ts`、`src/agent-rooms.ts`、`src/teams.ts`、`src/plugins/`、`scripts/` | 我的 Agent、聊天室、团队、内置插件与启停打包脚本 |

## 不可由静态检查替代的不变量

- **来源与本机边界**：请求只信 `ListenerContext`，仅 `host.sock` 算本机（`isLocalListener`）。`cli-admin` 与 `/presence/*` 只收匿名 `host.sock`；L3 运行或待批时，匿名登记、CLI 邀请与扩权写入拒 409 `presence-blocked`，桌面操作升为带 L3 警告的系统确认。
- **SSH 插件管理**：插件 CLI 只允许无桌面的 Host 经匿名 `host.sock` 调用。SSH 插件管理另绑定配对设备，排队后与写入前复核权限。飞书直接回复需 SSH 与真实设备核对同一次授权，逐次复核设备、撤权与无人值守限制。
- **先审计再执行**：授权、外发与执行先落盘审计，写败即拒绝；撤权、拒绝、取消与删除（删 Agent 家除外）容忍审计失败并附 `x-latch-audit: failed`。`detail` 为 strict，只写 ID、哈希、枚举、布尔与计数。
- **分域串行与异步复核**：配置写入进对应 `SerialDomain` 队列，`await` 或排队前后必须调 `recheck` 复核设备权限与原生正文窗口；撤权或换机立即丢弃在途结果。
- **受控出站与秘密剥离**：出站统一走注入的 `fetch` 发往预置、已确认或插件接线推导地址，禁重定向；网关响应（含 SSE）与搜索词必须剥离已知密钥及编码变体。
- **风险分级与工作区**：`standard` 未列工具默认 R2；接触外部文件、网络、GitHub、会话引用或无人值守的回合标 `outsideContent` / `outsideStart`。会话创建冻结文件夹，受限 Git 禁钩子与 filter；`src/paths.ts`、`src/host-state.ts`、`src/env.ts` 只用可擦除语法。
- **会话引用**。只读本轮主消息中明确标记且已绑定目标的引用。逐批复核授权、来源与设备权限，禁止凭标题猜测来源。

## 按需参考

- [各功能的安全规则](../../docs/architecture/security-rules.md) · [我的 Agent 与团队](../../docs/architecture/agents-and-teams.md) · [Host 进程与路径](../../docs/architecture/host-and-paths.md)
- [Harness 路由与会话](../../docs/architecture/routing-and-sessions.md) · [持久化与 HTTP API](../../docs/architecture/persistence-and-api.md) · [扩展食谱](../../docs/ARCHITECTURE.md#新功能写在哪里扩展步骤食谱)
