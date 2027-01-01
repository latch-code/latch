# @latch-code/core

| 路径 | 职责 |
| --- | --- |
| `src/registry.ts` | Cordis 插件生命周期封装、能力冲突拦截、运行/传输租约与分阶段热替换 |
| `src/runtime.ts`、`src/permission-modes.ts`、`src/run-end.ts`、`src/request-context.ts` | `standard` 模型工具循环、风险审批衔接、引导注入与回合结算 |
| `src/store.ts`、`src/file-tracking.ts`、`src/ui-panels.ts` | 每会话单文件存储、运行期文件观察生命周期、技能与 UI 面板校验 |
| `src/node-kit/` | 零外部依赖的 `canonicalJson`、`sha256Hex`、原子写入、会话存储（`session-directory.ts` 管索引与目录，其上 `session-files.ts` 整份替换、`session-log.ts` 只追加）与 `redactSecrets` |

## 不可由静态检查替代的不变量

- **Cordis 闸门与两类租约**：升级 `cordis` 前必须用 `tests/registry.test.ts` 验证逆序清理、异常汇总与热替换。运行租约经 `retire()` 禁新并等在途释放后清理；长连接传输租约必须先置失效并主动触发关闭，再等真实 `release` 卸载，不能变成无法停用的永久租约。
- **轻量 `./node-kit` 与安全编码**：`src/node-kit/` 会被 Vite 经 Node 类型剥离直接加载，绝不能拉入注册表或 `cordis`。新增秘密格式同步补充 `redactSecrets` 与 `containsSecret`；改 `canonicalJson` 须同步共享安全编码清单。
- **回合快照隔离与风险兜底**：技能与 `pluginIds` 在回合租约中复制固定（带 `expectedRevisions` 时同步核对 Provider 与插件修订），热替换不影响已开始的回合；Agent 指令与记忆仅当轮内存传递、不落历史，带 `personal` 的旧会话拒发新轮（409 `session-read-only`）。未分级工具与分级抛错一律按 R2 兜底；附件只存引用，仅对声明 `vision` 的模型按需读字节传图，不写 base64 进快照。
- **工作区复验与受限工具**：会话创建时冻结项目文件夹，每次输入与审批前重验否则报 409 `workspace-changed`。记忆、定时和技能提议在接触外部输入、R2 或无人值守时标 `external`；`teamPlanning` 只暴露 `propose_todos`，`teamFileEdits` 逐次复核 Host 授权只放行指定 R1 文件工具。

## 按需参考

- 插件租约、风险分级与传输驱动：[PLUGIN-DEVELOPMENT.md](../../docs/PLUGIN-DEVELOPMENT.md)、[TRANSPORT-PLUGINS.md](../../docs/TRANSPORT-PLUGINS.md)
- Standard 循环、单会话存储与共享编码：[Standard 的会话与运行](../../docs/architecture/routing-and-sessions.md#standard-的会话与运行)、[持久化与恢复](../../docs/architecture/persistence-and-api.md#持久化与恢复)、[共享安全编码](../../docs/ARCHITECTURE.md#4-新增或修改跨进程--多端共享安全编码)
