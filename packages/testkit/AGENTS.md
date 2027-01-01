# @latch-code/testkit

仅供测试使用的夹具、假进程与共享向量包（`node` 环境，由 `tsconfig.tests.json` 检查，仅依赖 `@latch-code/protocol` 与 `undici`）。用法见 [docs/TESTING.md](../../docs/TESTING.md#测试辅助)。

| 路径 | 职责 |
| --- | --- |
| `src/{host,presence,tls,crypto}.ts` | `startHostFixture`（`startTestHost` 底层夹具）、`createTestPresence`、`makeTestTls` 与测试设备密钥 |
| `src/fake-{models,mcp-http,oauth,simulator}.ts` | 只监听回环的假模型、Streamable HTTP 假 MCP、假 OAuth（见 [MCP.md](../../docs/MCP.md#测试替身)）与模拟器替身 |
| `src/{git-http,gh,documents,property}.ts` | 进程内只读 Git HTTP、`installFakeGh`、Office/PDF 样例与随机属性测试 |
| `src/session-log.ts` | 读改 Harness 会话存储文件（两种格式），不经产品代码 |
| `src/{replay,record,history,swift,android}.ts` | 协议帧回放与沙箱录制器、`writeFakeHistory`、Swift 与 Android 互操作夹具编译 |
| `fixtures/` | `fake-{acp-agent,codex-app-server,pi-agent,mcp-stdio,gh}.mjs`、`replay-agent.mjs`、`record-tee.mjs` 与 `fixtures/replay/` |
| `vectors/` | 跨端共享向量：`security-v1.json`、`link-v1.json`、`task-delta-v1.json`、`slash-match-v1.json`、`shell-unwrap-v1.json`、`board-v1.json`、`padding-adaptive-v1.json`、`room-fold-v1.json`、`line-diff-v1.json` |

## 不可由静态检查替代的不变量

- **`devOnly` 边界**：只有 `tests/`、`e2e/` 与各项目 `test/` 可导入本包，且只写 `devDependencies`；生产代码导入或进入 Host 产物会由 `pnpm check:boundaries`、`pnpm lint` 与构建检查拒绝。
- **不反向导入 Host**：`startHostFixture` 经参数接收启动函数，由 `apps/{host,desktop}/test/helpers/host.ts` 与 `e2e/helpers/host.ts` 绑定 `startServer`。
- **本机隔离**：只用临时目录、端口 `0` 与 `127.0.0.1`，不读用户数据或密钥；`FAKE_ACP_SETUP_COMMANDS=1` 建连上报命令，`installFakeGh` 遇到 token 参数或环境变量即记违规。
- **回放与沙箱录制**：日常与 CI 只用 `REPLAY_AGENT` 回放 `fixtures/replay/`，绝不启动真实 CLI。`pnpm harness:record` 仅由所有者在 macOS `sandbox-exec` 中手动运行（`handshake` 禁网，带回合仅放行本地假模型端口）；首行如实标注 `source`（`handshake` 只收 `recorded`，`*.stderr.local-only.txt` 不提交）。
- **共享向量同步**：改 `vectors/security-v1.json` 前须按根 `AGENTS.md`「共享安全编码」同步所有校验端实现。

## 按需参考

- [测试辅助与假 ACP 接缝](../../docs/TESTING.md#测试辅助) · [按改动选择回归](../../docs/testing/regression-and-native.md) · [MCP 测试替身](../../docs/MCP.md#测试替身)
