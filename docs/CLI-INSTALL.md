---
description: 面向 AI 编程 Agent 与开发者的命令行安装、无界面 Host 常驻、项目登记、健康自检与故障恢复执行手册。
sources:
  - apps/host/scripts/latch.ts
  - apps/host/scripts/latch-help.ts
  - apps/host/scripts/latch-plugin-admin.ts
  - apps/host/scripts/latch-relay.ts
  - apps/host/src/distribution.ts
---
# Latch CLI 安装与自检剧本（AI Agent 可执行指南）

> **受众与执行边界**：本文档专为 AI 编程 Agent（如 Codex、Claude Code、Antigravity、Cursor 等）与命令行开发者设计，每一步均提供确定性的检查命令、预期退出码、`--json` 结构化输出与分支动作。
>
> **安全铁律（Agent 必须遵守）**：
> - **绝不读取或打印私密数据**：不得打开 `~/.latch/`、`.runtime*/`、`policy.json`、`providers.json`、`auth/` 或任何 `--code-file` 输出文件。
> - **人工确认不可代劳**：涉及 Touch ID、`latch confirm` 交互终端批准、输入模型 API Key 或首次确认非预设出站地址的操作，必须停下并提示由用户本人执行。
> - **源码仓库开发隔离**：在 Latch 自身源码仓库内调试时，所有命令必须显式附带临时 `--data-dir <临时目录>`，禁止触碰用户日常 Host。

## 给用户的一句话自举指令

你可以直接把下面这句话发给本机或远端 Linux 服务器上的 AI 编程 Agent：

```text
请阅读 docs/CLI-INSTALL.md，按步骤检查环境、安装或链接 Latch CLI、启动本机无界面 Host 并运行 doctor 自检，遇到需人工确认的步骤停下告知我。
```

---

## 快速自检与安装

### 第 1 步：检查 `latch` 命令与环境是否就绪

在终端执行：

```sh
node --version
latch --version
```

- **分支 A**：`node --version` 为 `v24.22.1`（或更新的 `v24.x`），且 `latch --version` 输出 `Latch x.y.z` → **跳至第 3 步**。
- **分支 B**：macOS 已安装 `Latch.app`，但未找到 `latch` 命令 → 提示用户在桌面端打开「**设置 › 通用 › 命令行**」链接 `latch`，或检查 `/Applications/Latch.app/Contents/Resources/bin/latch` 是否存在；链接后**跳至第 3 步**。
- **分支 C**：Linux 服务器（x64 / arm64）未安装 `latch` → **继续第 2 步**。

---

### 第 2 步：在 Linux 服务器安装 `@latch-code/cli`

确认 Node.js 版本不低于 `24.22.1`，然后通过 npm 全局安装（保持 `--ignore-scripts`）：

```sh
npm install --global --ignore-scripts @latch-code/cli
latch --version
```

- 若提示找不到 `latch`，检查 `npm prefix -g` 下的 `bin` 目录是否已加入当前 shell 的 `PATH`。
- 若从 Latch 源码仓库运行而不安装全局包，后续命令将 `latch` 替换为 `pnpm latch`（需先在仓库根执行 `pnpm install && pnpm build`）。

---

### 第 3 步：检查当前 Host 状态与已安装的编程 Agent

使用 `--json` 读取机器可解析的状态，不触碰任何密钥文件：

```sh
latch status --json
```

- **若 `"status": "running"`**：Host 已在运行，直接执行健康检查：
  ```sh
  latch host doctor --json
  latch harness list --json
  ```
  核对至少有一个编程 Agent（如 `codex`、`claude`、`opencode`、`pi` 等）处于已安装状态；若全部未安装，按 [先装好一个 Harness](USAGE.md#先装好一个-harness) 安装并请用户完成原生登录，随后**跳至第 5 步**。
- **若 `"status": "stopped"`**：继续**第 4 步**启动 Host。

---

### 第 4 步：启动本机 Host 并完成健康自检

在 Linux 无界面服务器或需要常驻后台的机器上启动守护进程：

```sh
latch host serve --daemon --json
latch status --json
latch host doctor --json
```

- **预期结果**：`host serve --daemon` 返回退出码 `0` 且输出含 `"status": "started"`（或 `"already-running"`），`latch status --json` 输出含 `"status": "running"`；`host doctor` 返回各项权限、数据目录锁、连接套接字与已检测 Harness 的健康报告。
- **若 Linux 尚未开启命令行本机确认**（`latch presence status` 显示未启用）：**先向用户说明原因并征得同意**（此操作修改 `policy.json` 本机确认策略），再执行：
  1. 停止刚启动的空 Host：`latch host stop --json`
  2. 启用命令行确认：`latch presence enable`
  3. 重新后台启动：`latch host serve --daemon --json`

---

### 第 5 步：登记项目目录与启用预设 Harness

从命令行移除项目只移除登记。已有文件、会话记录和改动快照仍在，原会话不能继续，原统筹和项目记忆也不再从工作台打开。交互确认前会显示这些影响。重新添加同一目录会得到新的项目 ID，见[项目与文件夹规则](architecture/host-and-paths.md#项目与文件夹规则)。

Host 运行期间，可通过 CLI 为工作台登记代码仓库目录并启用 `PATH` 上已安装的官方预设 Agent：

```sh
# 1. 查看已检测到的官方预设 ID（如 codex、claude、pi、opencode）
latch harness list --recheck --json

# 2. 启用已安装的官方预设（原样预设无需额外确认；自定义路径/参数需由人在本机确认）
latch harness enable codex --json

# 3. 将项目目录加入 Latch 工作台（可传多个文件夹，首个为主目录）
latch project add /path/to/your-repo --name "my-repo" --yes --json
latch project list --json
```

---

## 按场景渐进查阅命令

`latch` CLI 提供按分组渐进披露的帮助信息。Agent 在编排具体子任务前，优先运行对应分组的 `--help`，避免盲目猜测参数：

```sh
latch --help               # 查看顶层命令分组总览与运行态前提
latch host --help          # Host 启停、重启、doctor 自检与脱敏日志查看
latch harness --help       # 官方预设检测、启用与停用
latch project --help       # 项目与多文件夹登记、克隆、路径查询
latch device --help        # 设备列表、撤销、配对邀请与离线连接码（连接码须写 --code-file）
latch provider --help      # 模型服务增删与离线地址确认（密钥只由人经交互终端或受控标准输入提供）
latch plugin --help        # 无界面 Host 上的插件审阅、安装、更新、启停与配置
latch presence --help      # 本机确认状态、Linux 命令行确认启用与组件签名重绑
latch relay --help         # 已导出中继登记与状态测试（一键部署 setup / verify 需在 Latch 源码目录用 pnpm latch relay 运行）
latch diagnostics --help   # 导出不含对话、文件内容与密钥的 0600 诊断包
```

---

## 常见错误与恢复指引

| 现象或错误提示 | 原因 | 恢复步骤 |
| --- | --- | --- |
| `没有可确认的运行中 Host` | 目标命令要求 `[Host 运行中]`，但当前数据目录下 Host 未启动或指定了不同的 `--data-dir` | 运行 `latch status --json` 核对 `dataDir`，确认无误后执行 `latch host serve --daemon --json`。 |
| `Host 正在运行，请先停止` | `presence enable`、`presence repin`、`relay add`、`device enroll --offline` 等离线安全命令要求独占数据目录锁 | 先运行 `latch host stop`（若有活跃会话则由用户确认是否加 `--force`），执行完离线命令后再 `latch host serve --daemon`。 |
| `配对链接只输出到终端；非交互环境请使用 --code-file` | Agent 工具或 Latch 内置终端是非交互管道，直接打印连接码会进入模型上下文导致凭据外泄 | 由用户在自己的系统原生交互终端直接运行 `latch device invite`，或在受保护流程中指定新建的 `0600` `--code-file`（Agent 绝不读取该文件内容）。 |
| `--allow-data-upgrade` 拒绝启动 | 源码构建版的数据格式 `revision` 高于旧版正式应用，升级后旧版将无法读回 | 若是要并行开发调试，改用 `--dev` 或显式传独立临时 `--data-dir`；确需升级日常数据目录时，由用户本人确认后加 `--allow-data-upgrade`。 |
| `SSH 目标与已配对的 Host 不符` | `--expect-host` 传入的 Host ID 与目标机器当前 `host.json` 身份不一致 | 运行 `latch status --json` 核对实际 `hostId`，由用户在桌面端「设置 › 电脑」核实远端主机身份是否发生重建。 |
