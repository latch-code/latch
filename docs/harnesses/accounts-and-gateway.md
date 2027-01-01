---
description: Harness 多账号、登录、额度、模型网关与版本更新：同预设多账号绑定与会话中途换号、登录命令与无会话状态查询、订阅额度与重置卡核销、DeepSeek 余额与会话日志只读解析、经 Latch 回环模型网关转发与 credentialInherited 限制、CLI 新版本提示与内置终端升级。
sources:
  - packages/harness-acp/src/runtime/account-move.ts
  - packages/harness-acp/src/runtime/route-move.ts
  - packages/harness-acp/src/runtime/launch.ts
  - packages/harness-acp/src/auth.ts
  - packages/harness-acp/src/login.ts
  - packages/harness-acp/src/quota.ts
  - packages/harness-acp/src/update-command.ts
  - packages/harness-acp/src/version.ts
  - packages/harness-acp/src/profiles/route-window.ts
  - apps/host/src/cli-quota.ts
  - apps/host/src/cli-usage.ts
---
# Harness 多账号、登录、额度与模型网关

本文接续 [HARNESSES.md](../HARNESSES.md)，定义同一预设的多账号目录隔离与中途换号、零凭据代填的登录与状态探测、订阅额度与重置卡幂等核销、DeepSeek Harness 专有只读余额/日志采集、经 Latch 回环模型网关使用已保存模型服务，以及 CLI 新版本检测与终端更新。

## 同一个 Harness 的多个账号

在本机桌面端「设置 › Harness › 账号」为同一预设创建独立 Harness ID 实例（本机确认后，手机与浏览器凭既有设备权限直接使用；绑定目录路径仅在确认单与本机 `host.sock` 设置页展示，远端设备只见账号标记与名称）：

- **新建托管目录与选用已有目录**：有 `login` 命令的预设（Antigravity 除外；Claude 亦可新建目录但需人自己在终端登录）默认「添加并登录」——确认通过后才在数据目录旁 `harness-accounts/helpers/` 创建派生名称的 `0700` 空目录（保存失败即删）并拉起登录终端；也可选择本人已配置好、与项目/默认账号/其他账号互不重叠的既有绝对路径目录（Antigravity 企业 ADC 仅此方式）。移除账号默认保留磁盘文件（文件工具仍永久禁读该目录且禁加入项目）；仅 Latch 新建的托管目录支持本机勾选 `DELETE /agents/:id?directory=remove`（核实 `dev`/`inode` 未变且无终端占用后先写含 `directoryRemoval` 的 `agent.deleted` 审计，再由不跟随符号链接的 `latch-home` 按描述符安全删除，共用历史链接只删软链不伤默认账号记录，已删路径永不复用）。
- **Codex 与 Claude 的会话记录共享选择（必填 `sessions`，无预选）**：选「共用会话记录（`sharedSessions`）」时，在确认与审计同次写入中将账号目录下的历史条目软链至默认目录（Codex 软链 `sessions`、`archived_sessions`、`rollout-migrations`、`thread-writer-locks`、`session_index.jsonl*`、`generated_images`、`shell_snapshots`、`config.toml`、`AGENTS.md` 并注入 `CODEX_SQLITE_HOME=<默认SQLite家>`；Claude 软链 `projects`、`session-env`、`file-history`、`shell-snapshots`、`todos`、`paste-cache`、`tasks`、`plans`、`transcripts`；**登录、凭据、日志、缓存与账号私有 `*.sqlite*` 始终独立**；无默认目录或自有历史目录只能选「完全独立」）。

| Harness | 独立账号绑定方式 | 约束与特例 |
| --- | --- | --- |
| Codex / Claude Agent | 专属 `CODEX_HOME` / `CLAUDE_CONFIG_DIR` | 按 `sharedSessions` 决定独立或共享历史存储（`sessionStore`） |
| pi / OpenCode | `PI_CODING_AGENT_DIR` / 独立 XDG 根（`config/data/state/cache`） | 各自目录隔离配置、扩展与历史 |
| DeepSeek / Grok / goose | `DSH_HOME` / `GROK_HOME` / `GOOSE_PATH_ROOT` | DSH 余额与日志跟随该目录；goose 需配合 `GOOSE_DISABLE_KEYRING=1` 文件凭据 |
| Qwen Code | `QWEN_HOME`、`QWEN_RUNTIME_DIR` 与 **`HOME`** 同指绑定目录 | 每次启动强制核实 CLI `>= 0.27.4`；可信项目 `.qwen/.env` 或 `.env` 计入指纹，祖先目录存在候选 `.env` 或符号链接越界即拒跑 |
| Cursor / Antigravity / 内置 | 实例专属 `CURSOR_API_KEY`（走 SDK 路线）/ 含 `application_default_credentials.json` 的企业 ADC 目录（`AGY_ADC_AUTH`，无个人额度与登出）/ 各自命名的模型服务 | — |

- **会话中途换号（`capabilities.models.accountSwitch`）**：Codex 直连与 Claude Agent 会话在空闲时允许 `run` 设备切往同预设另一可用账号（写 `session.account.changed` 审计；个人 Agent 及其主对话仅限在 `sessionStore` 相同的共享历史账号间切换）。`sessionStore` 相同则直接恢复同一原生会话；不同（或用户点「带文字记录重新开始」）则将旧会话归档在原账号名下（删会话时按各自所属账号存储分别真删），新账号下轮新开原生会话并携带 `Message.accountSeed` 文字上下文。若上游服务拒绝跨号加密块/思考签名（如 Codex `invalid_encrypted_content`、Claude thinking 签名报错），本轮如实报失败并标 `errorCode: 'native-session-rejected'`，前端仅提供 `reseed` 文字重开。额度与登录状态只归属执行账号，不回写会话创建时的原账号。
  - 目标账号已有缓存模型目录且无需跨来源分叉时，驱动校验目录、工作区、版本与模型选项，落盘新账号、`launchHash`、目录选项与待应用的 `startConfig`。旧进程在后台停止，存储不同则立即解绑，共用存储则在恢复前等待旧进程退出。新进程在下条消息前启动并逐项核对 `startConfig` 与权限模式。未重新附着前改模型、思考深度或速度也写入 `startConfig`，在下一轮前核对。
  - 没有缓存目录、选择自定义模型或需要跨来源分叉时，当场按目标账号重开核对。失败时恢复原账号、路线、原生会话与待发记录。

## 登录

Latch 绝不调用 `authenticate`、绝不读取钥匙串或 CLI 登录令牌文件，仅调用官方程序自身命令并只读解析状态（测试 Host 未传 `loginPrograms` 时不执行任何真实命令）：

- **Linux SSH 上的 Antigravity**：经 SSH 启动或安装的 Linux Host（含 systemd 用户服务）在已验证个人预设中自动注入 `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=true`（独立计入 `launchHash`），复用 SSH 终端的文件令牌存储而不碰密钥内容。
- **登录入口与终端执行**：优先采用握手 `authMethods` 声明的 `type: 'terminal'` 方法（仅运行会话确认过的同一程序加安全参数与非保留 `env`，路径变化回 409 `login-program-changed`，不把定义的秘密环境变量写进脚本），无则回退 `AgentPreset.login`（Claude 设 `signIn` 仅展示文字说明，无登录按钮）。`POST /link/api/harnesses/:id/login-terminal` 限本机 `host.sock` + `run`（写 `agent.login.opened` 审计）：桌面有内置终端时开命名底部终端（`0` 退出自动重查状态），否则在 macOS 生成自删 `0700` `.command` 交系统终端打开（绑定账号进入该账号目录，不透传外部 shell 其他 API 密钥）。宣告 `agentCapabilities.auth.logout` 的 Agent 支持空闲时 `POST /link/api/harnesses/:id/logout`（写 `agent.logout` 审计，运行中回 409 `harness-busy`）。登录结束后（Latch 终端里的命令退出，或系统终端打开登录后首次核对为已登录），同一定义下空闲且能恢复会话的进程一并停止，下一轮由新进程读到新登录（Codex 0.180 不会自己重读）；运行中或有后台工作的不动。
- **多通道无会话状态汇总（`POST /link/api/harnesses/:id/login-status`，`run`，写 `agent.login.requested`/`checked` 审计，缓存 30 秒，`fresh` 限 2 秒防抖强制重查；未登录提示与 10 天/24 小时到期提醒均不阻断发送）**：
  1. **进程实时推送与 ACP 查询**：`_auth/status_update` 仅取 `kind` 与无 `@` 脱敏 `label`（≤ 80 字，丢弃邮箱/组织，走网关进程忽略）；宣告 `agentCapabilities.auth.status` 时握手后异步问 `auth/status` 并订阅 `auth/status_update`（未得明确值前保留会话运行观察态 `observed: true`）。
  2. **无会话状态命令（`loginStatus`，10 秒超时，输出阅后即弃）**：Antigravity `1.5.28+` 个人版跑 `agy login --status`（0 已登 / 1 未登）；Codex 跑 `codex login status`（退出 1 且含 `Not logged in` 判未登）；Claude 跑 `claude auth status --json`（或适配器 `--cli`，仅取 `loggedIn`/`apiKeySource`/`apiProvider`/`loginExpiresAt`）；Cursor ACP 跑 `cursor-agent status --format json`；OpenCode 跑 `opencode auth list --format json`（非空 `connections` 判已登，空回 `unknown` 兼容免登本地模型）；pi 带 `PI_OFFLINE=1 --no-extensions … --list-models`。
  3. **无会话 RPC（`loginRequest`）与会话观察（`observed` / `verifyByRead`）**：Antigravity `< 1.5.28` 或企业 ADC 发无参 `session/list`、Grok Build 发 `_x.ai/billing`（回 `-32000` 判未登）；无独立状态查询的 Copilot、Qwen Code（两者支持手动点「验证登录」调非自动 `catalogue` 读取）、goose 等按真实轮次或目录读取成败记录内存 `observed` 状态。

## 额度

仅在非网关自有登录下展示（`POST /link/api/quota/refresh` 需 `run`、写 `agent.quota.requested` 审计，受 Host 5 分钟新鲜期与 1 分钟最小间隔［手动重试 10 秒］约束，单次 30 秒上限，不开模型轮次、不后台定时轮询）。`HarnessInfo.quota` 严格只含数值、固定枚举与脱敏邮箱（丢弃厂商促销文案与未知桶），随 `acp-store/` 持久化并在达到 100% / `rejected` 时标 `limited`（不拦截发送）：

| Harness | 无轮次 / 轮内读取来源 | 展示内容与重置卡 |
| --- | --- | --- |
| Codex 直连 | 复用在跑进程或临时空目录无 thread 进程调 `account/rateLimits/read`（显式读取含重置卡明细，后台读带 `excludeResetCreditDetails: true`）并合并轮内 `account/rateLimits/updated`（`codex-acp` 不支持） | 套餐 `5 小时`（300m）与 `每周`（10080m）窗口、`planType`、脱敏邮箱及可用重置卡 `resetCredits`（数量与最近未来到期时间） |
| Claude Agent | 直连调无转录无钩子的实验 `get_usage`（`skipBehaviors`）；两条路线轮内均收 `usage_update._meta["_claude/rateLimit"]` `unifiedWindows`（适配器首次对话前标 `afterTurn`） | `five_hour`、`seven_day`、`seven_day_opus`、`seven_day_sonnet` 已用百分比、重置时间与警告/拒绝状态（绝不发 `/usage` 提示词） |
| Grok / Antigravity | Grok 发无会话 `_x.ai/billing`；Antigravity 个人版跑无头 `agy usage --output-format json`（< 1.5.22 为 `-p /usage`，要求 `num_turns: 0`，ADC 不查） | Grok 周期百分比、套餐与预付余额；Antigravity `gemini` 与 `claude-gpt` 组的 5 小时/每周窗口 |
| DeepSeek / 其他 | DeepSeek 由 Host 按下节直读官方余额；声明 ACP `agentCapabilities.quota`（或 OpenCode 直连 2.6+ `/api/experimental/usage/limits`）的按协议读取；其余标「不报告额度」 | DeepSeek 显示账户余额与币种（仅耗尽时在输入框提示） |

**订阅额度重置卡核销（`POST /link/api/agents/:id/quota/reset { requestId }`）**：仅在 Host 与驱动均声明 `quotaReset`（目前为 Codex 直连）时开放，需 `run` 且驱动内串行执行。开始前必写 strict 审计 `agent.quota.reset`（含 `deviceId:harnessId:requestId` 哈希），在 `harnesses/quota-resets.json`（上限 512 条）原子持久化绑定原设备与原 Harness 的 `pending`/`done` 回执（跨设备/Harness 复用回 409 `request-conflict`），并以同一 SHA-256 派生的 RFC-4122 `idempotencyKey` 调 `account/rateLimitResetCredit/consume` 返回 `reset | nothing-to-reset | no-credit | already-redeemed` 后重读配额（前置明确拒绝删 `pending`，超时保留 `pending` 供同 `requestId` 安全重试或 `GET …/resets/:requestId` 查询）。

### DeepSeek Harness 的余额

仅当 Host 启用 `cliQuota`、定义为已确认原样预设 `dsh --profile acp`（无自定义变量）且未走网关时，以至少 5 分钟间隔执行五步安全读取（`apps/host/src/cli-quota.ts`）：

1. **环境与 `.env` 改向排除**：继承环境中含未绑定的 `DSH_HOME`/`DEEPSEEK_BASE_URL`，或家目录/会话目录 `.dsh/**/.env` 含 `baseURL`/`DEEPSEEK_BASE_URL`/`apiKeyEnv` 或为符号链接时立即放弃。
2. **官方插件树核验（`dsh-config.ts`）**：在私有空目录以仅含 `HOME`、`PATH` 的环境跑 `dsh --profile acp --dump-config`（10 秒 / 1 MiB 上限，结论缓存 5 分钟并随 patch `mtime` 失效），确认 `llm-deepseek`、`credentials`、`llm-pi-ai`、`deepseek-account` 全部仅由官方 `@deepseek-ai/dsh-base` 或 `@deepseek-ai/dsh-acp-app` 提供与修改，且外部层插件未触碰凭据/会话/网络或使用 `!!js`。
3. **`O_NOFOLLOW` 凭据读取**：校验默认或绑定目录属本人真目录，以 `O_NOFOLLOW` 打开本人所有、非他人可读、≤ 64 KiB 的 `.credentials.yaml`，仅取 v1 布局下无 `DEEPSEEK_BASE_URL` 伴随的 `refs.DEEPSEEK_API_KEY`（须匹配 `sk-…`，长度 ≥ 16 受 `redactKnownSecrets` 保护）。
4. **先审计后单点请求**：写 `agent.quota.read` 审计，向经 `PRESET_KEY_ORIGINS` 启动校验写死的 `https://api.deepseek.com/user/balance` 发禁重定向 TLS 请求（响应限 16 KiB，密钥用完即弃不落盘不入日志）。
5. **最小化持久化**：仅将分单位余额、币种与可用布尔值存入 `acp-store/`。

### DeepSeek Harness 的会话日志

轮次的 token 通常由 Latch 的 `latch-activity` 插件报告（[DeepSeek Harness](commands-and-turns.md#各家的命令与私有方法)）。仅当启用 `cliUsage`、满足同上官方预设与 `--dump-config` 校验、非网关且非外部接入的轮次未自报 token 时，在轮次结束 1 秒后以 `O_NOFOLLOW` 只读流式解压 `<默认或绑定 DSH_HOME>/sessions/<projectKey(cwd)>/<UUID>/session.v4.jsonl.zstd`（`apps/host/src/cli-usage.ts`，压缩 ≤ 64 MiB、解压 ≤ 256 MiB、单行 ≤ 16 MiB、≤ 10 万事件、10 秒超时）：核对首行 v4 头 ID 与 `cwd` 后，仅当全部 dsh 轮次完整落在本轮时间窗内、每条 `assistant/message` 均含 `usage` 且未建过子 Agent 时，将输入（加回缓存）与输出累加写入 `usage/turns-*.jsonl`（不写 `TurnStats`、失败静默）。

DSH 自带的 `session-log-deepseek` 插件默认随发往 `deepseek.com` 的模型请求上传会话事件，`DSH_TELEMETRY_DISABLED` 对它不起作用。经 Latch 网关时关闭；使用本人登录时 Latch 不改这项设置，不想上传就在 DSH 的配置里把该插件设为 `enabled: false`。

## 经 Latch 使用模型服务

选择 Latch 已保存模型服务的模型时**无需该 CLI 登录**，由 Host 回环模型网关（[模型网关](../architecture/security-rules.md#模型网关)）统一持密钥转发、做协议实验性转换并记账；空闲时支持在各服务与 CLI 自有登录间切换（Codex 跨登录与服务走 `thread/fork`，Grok 与 goose 限服务间切换 `routeSwitch: 'services'`），服务不可用时直接报错，绝不回退自有登录或演示模型。服务未声明上下文长度时，网关按模型 ID 含独立 `1m` 给 `1,000,000`、其余给 `512,000`（`profiles/route-window.ts`）。

| Harness | 原生协议（实验性转换） | 网关最低版本 | 注入方式与特例限制 |
| --- | --- | --- | --- |
| Codex 直连 / `codex-acp` | Responses（Chat/Anthropic 转换） | `0.167.0` / — | 直连经启动参数注 `latch` provider 与 `LMG_TOKEN`（校验 `config/read` 无用户同名污染，未知模型写入 `model_catalog_json` 并开 `supports_search_tool` 按需搜工具）；适配器经 `providers/set` 且限 `knownOnly` |
| OpenCode | Chat、Responses、Anthropic | `2.2.6` | `OPENCODE_CONFIG_CONTENT` 注入私有 provider 与擦除子进程令牌的私有插件 |
| DeepSeek Harness | Chat、Responses、Anthropic | `0.2.2-rc.1` | 私有 `0600` `--patch` 注册 `latch-gateway` 并关闭其自有会话日志与包遥测插件 |
| Claude Agent | Anthropic（Chat/Responses 转换） | 直连 `2.1.322` / 适配器 `2.1.318` | 官方环境变量 + `--settings` 模型表 + `CLAUDE_CODE_SUBPROCESS_ENV_SCRUB`（清空其他 provider/key/头） |
| pi | Chat、Responses、Anthropic | `1.5.0` | 私有扩展在进程内存注册 provider 并从子进程继承环境删除凭据（支持 `PI_GATEWAY_{CONTEXT,OUTPUT}_TOKENS`） |
| Qwen Code（实验性） | 三种协议 | `0.26.8` | `QWEN_CODE_SYSTEM_SETTINGS_PATH` 指 0600 私有设置（覆盖真系统管理策略，禁用 `Agent` 子 Agent）；**`credentialInherited`** |
| goose（实验性） | 三种协议 | `1.57.0` | 环境变量注 `OPENAI_API_KEY`/`ANTHROPIC_API_KEY`，设 `GOOSE_TOOLSHIM=false` 并隐藏 `provider`（`delegate` 子 Agent 无法锁死服务）；**`credentialInherited`** |
| Grok Build（实验性） | 三种协议 | `1.0.77` | 私有 `GROK_HOME` 写 0600 `config.toml` 并禁用从真实 HOME 继承的 Claude/Cursor MCP、插件与钩子；**`credentialInherited`** |
| Antigravity、Cursor | 不支持（`ownModelsOnly`） | — | Cursor 推理走自有云端；Antigravity Gemini API key 路线网关暂未实现 Gemini 协议 |

- **DeepSeek Harness 的压缩起点**：由 `profiles/dsh.ts` 的 `dshWindowBudget` 按窗口显式给出，各版本相同：64K 与 128K 的 62.5%、200K 的 71%、更大窗口的 80%。0.4.0 起其自有默认（预留之外的 90%）晚于它内置 pi-ai 缩减回复上限的位置，对话写满后不会压缩，每条回复只剩 1 个 token 且不报错。
- **子进程凭据清理与 `credentialInherited`**：所有经环境注入回环凭据 `lmg1.` 的 Harness 在挂载 Latch 自有 MCP 服务器（技能、浏览器、`latch-mcp` 桥）时均显式置空凭据变量；但 Qwen、goose、Grok 无官方工具子进程环境清理开关，其运行的 shell 命令、钩子与自有 MCP 仍可读到该短期回环凭据（仅限本机当前会话已选服务有效，进程退出即废，界面悬停明确提示 `credentialInherited`）。交付前强制校验 0600 临时目录无符号链接、变量名全在 `envNames` 白名单且 CLI 版本已过门槛，异步准备后二次复核命令与项目授权（失败即吊销凭据）。

## 新版本提示

启动脚本开启 `harnessUpdates` 后，仅在 `admin` 设备读取 `GET /link/api/agents` 时按 6 小时内存缓存只读比对上游稳定版（Homebrew 查 `formulae.brew.sh` formula/cask JSON；pi 官方安装器查 `pi.dev/api/latest-version`；`~/.local/bin/agy` 查 Antigravity 平台 manifest；其余按 profile 配置查 `registry.npmjs.org/-/package/<包>/dist-tags`，其中 Claude 只读 `~/.claude/settings.json` `autoUpdatesChannel` 单个键区分 `stable` 与 `latest`），再按 `realpath` 布局纯本地推导升级命令（`brew upgrade` → `npm i -g <包>@latest` → `claude update` / `codex update` / `opencode upgrade` / `pi update --self` / `agy update`）。

- **检测期间的更新提示。** 若工作台恰在重新检测时读取 Harness 列表，不会借用上次的版本执行更新。新版本号读出后，即使与上次相同，Host 也会通知工作台刷新这次缺少的提示。同一次检测中的多次读取只补一次通知，重叠检测以最后发起的结果为准。
- **内置终端一键更新（`POST /link/api/harnesses/update-terminal`）**：限本机桌面端（`host.sock` + `admin` + `run` + `all`），客户端仅传 Harness ID，**执行命令完全由 Host 自行推导**（多行或含控制字符不提供按钮），先写 `agent.update.opened` 与 `terminal.open` 审计，再生成 `0700` 自删脚本于默认项目新终端执行（shell 初始化期先分离 stdio 避开 `oh-my-zsh` 等交互阻塞，脚本首行再接回 `/dev/tty` 供升级程序交互；「全部更新」将去重后的各命令顺序写入同一脚本串行执行防并发抢 `brew` 锁）。脚本退出后前端自动触发重新检测：升级成功自动关终端消条目，未成功标红保留「查看输出」，路径改变则转为「需要确认」新程序并关旧终端。
