# @latch-code/harness-acp

外部本机 Agent 驱动（`createAcpAgentPlugin`）：`src/runtime.ts` 与 `src/runtime/` 管理会话、启动指纹、权限读回与取消，`src/profiles/` 定义各预设的 `HarnessProfile`，`src/wires/` 与 `src/protocol.ts` 实现 ACP v1/v2 及各厂商官方机器协议线路。

## 不可由静态检查替代的不变量

- **不改原 CLI 配置与版本门禁**：禁止改写用户全局或项目级 CLI 配置、shell 启动文件或全局 hooks；适配文件以 `0600` 写于会话私有临时目录。权限规则只写在 `src/profiles/`，改动行为必须递增其 `version` 以刷新 `launchHash`；Agent 自行放宽模式即中止本轮并锁死会话（人自己输入的 Harness 命令或对计划的回答放宽、模型自己离开人选的计划时，只取消该轮，下一轮前重设所选档位）。每次启动校验程序版本（Claude 适配器认 `--cli --version`），未知或过旧即拒。
- **子进程环境与账号隔离**：子进程环境仅由 `src/environment.ts` `agentEnvironment` 构造，强制剔除大小写无关的 `NODE_OPTIONS`、`LATCH_*`、`npm_*`、`DYLD_*`、`LD_*`；`inheritEnv` 禁含秘密变量名。账号目录供启动、登录、探测、模型、额度与历史共用并计入 `launchHash`（缺失或遇符号链接改向即拒，不回退默认账号）；仅 `folders` 声明支持的 profile 才传附加文件夹。
- **按轮取消与投递前授权**：取消按持久化 `runId` 核对并等真实结算（强停仅清理父进程存活期核实归属的子孙进程组，终态不明标结果未知）；子 Agent 权限不宽于父会话。`setConfig` 在准备前与发 RPC 前双重调 Host `authorize`，换档期间拒收新输入；未确认追加不重发；首条会话引用先绑授权并在发提示前核实网关租约；Agent 产出图片存 Host 私有附件库。单测（`pnpm test --project @latch-code/harness-acp`）只用离线假 Agent、回放与假 SDK。
- **Codex 会话引用**。工具行只从失败结果中提取 Host 固定提示，不显示引用正文。

## 按需参考

- 预设食谱、L3 边界、启动指纹与进程环境：[`docs/HARNESSES.md`](../../docs/HARNESSES.md)
- Codex `app-server`、管理策略、停止与团队：[`docs/harnesses/codex.md`](../../docs/harnesses/codex.md)
- Claude SDK 直连与 Cursor SDK 运行器：[`docs/harnesses/claude-and-cursor.md`](../../docs/harnesses/claude-and-cursor.md)
- `pi --mode rpc`、`opencode serve` 迁移与压缩用量：[`docs/harnesses/pi-and-opencode.md`](../../docs/harnesses/pi-and-opencode.md)
- 多账号换号、登录、额度重置卡、网关与 DSH：[`docs/harnesses/accounts-and-gateway.md`](../../docs/harnesses/accounts-and-gateway.md)
- 权限阶梯、ACP 映射、审批取消、子 Agent 与存储接入：[`docs/harnesses/sessions-and-mapping.md`](../../docs/harnesses/sessions-and-mapping.md)
- 斜杠命令规则、自己开始的轮次、目标与各家私有方法：[`docs/harnesses/commands-and-turns.md`](../../docs/harnesses/commands-and-turns.md)
