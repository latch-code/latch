import type { AgentBracket, AgentEyes } from './custom-agents.ts'

/** What a helper on this Harness does, as its card in 「用哪个 Harness 运行」 lists it: only what it really does. */
export type HelperAbility = 'files' | 'commands' | 'mcp' | 'ask' | 'memory' | 'schedule'

/**
 * A Harness as a candidate helper: the face a new helper on it starts with (the person can change all of it), one honest
 * line on what it is, and the abilities it really has. `source` says where the line and the abilities come from; an
 * ability nobody has checked on the real Harness is left out, never drawn greyed.
 */
export interface HelperCard {
  face: { bracket: AgentBracket; eyes: AgentEyes }
  line: string
  abilities: HelperAbility[]
  source: string
}

/** Latch 内置: L1, each write asks; remote MCP only; ask_user, propose_memory and propose_schedule. */
export const BUILTIN_HELPER_CARD: HelperCard = {
  face: { bracket: 'round', eyes: 'dot' },
  line: '稳当，动手前每次问你。',
  abilities: ['files', 'mcp', 'ask', 'memory', 'schedule'],
  source: 'docs/PLUGIN-DEVELOPMENT.md（L1 分级）、docs/MCP.md（内置 Harness 只用远程地址）、latch-skills 的提议工具',
}

/**
 * Agents that speak ACP over stdio from a command the person installed: open-source ones, and vendors' own commands
 * their documentation supports, each with its licence or terms. Browser-safe: no Node imports. Permission behaviour is
 * Host-only.
 */
export interface AgentPreset {
  id: string
  name: string
  command: string
  args: string[]
  license: string
  homepage: string
  description: string
  /** The command to copy when `command` is missing. Latch never installs or downloads agents itself. */
  install?: string
  /** What the install command does not say, such as a version it needs. */
  installNote?: string
  /**
   * The program a person already knows, when `command` is an adapter that runs without it. It lets the page say the
   * program was found and only the adapter is missing, and a launch test read its version; nothing waits on it.
   */
  agentCommand?: string
  /**
   * The program's own login, which a person runs in a terminal; Latch never logs in for them. `note`: what to do once it
   * opens, for a program that logs in from inside. `bundled`: the same login through an adapter that ships the program.
   */
  login?: { command: string; args: string[]; note?: string; bundled?: { command: string; args: string[] } }
  /**
   * For a harness whose terms leave signing in to its vendor's own flow, so Latch shows no login command or button: one
   * sentence on how the person signs in themselves.
   */
  signIn?: string
  /** False: no verified brand asset is used (including text-only vendor terms); pages draw the neutral agent glyph. */
  brandMark?: false
  /** False when the agent takes no MCP servers over ACP, so it cannot fetch an agent's skills. */
  skillServer?: false
  /**
   * The preset as a candidate helper. 上网 and MCP are not listed for any until they are checked on the real Harness;
   * 记事 and 定时 show only where the Harness takes Latch's skill server.
   */
  helperCard: HelperCard
  /**
   * An ACP adapter that runs the same agent, for when `command` (the agent's own protocol) cannot be used: definitions
   * saved with it keep it, and a draft gets it when only it is installed or `command` is older than its preset supports.
   * `drives`: the program the adapter runs, as `agentCommand` says for a preset whose command is an adapter.
   */
  fallback?: {
    command: string
    args: string[]
    install: string
    homepage: string
    license: string
    /** What the preset's own description says, for the adapter route. */
    description: string
    /** What a saved definition on the adapter says the direct route needs, behind its hint. */
    direct: string
    drives?: string
  }
}

export const AGENT_PRESETS: AgentPreset[] = [
  {
    id: 'codex',
    name: 'Codex',
    // Codex's own app-server (`codex app-server`), the protocol its own clients use; the wire adds the subcommand.
    command: 'codex',
    args: [],
    license: 'Apache-2.0',
    homepage: 'https://github.com/openai/codex',
    description: '直接连接 Codex；模型、登录与沙箱由 Codex 自身配置。',
    install: 'npm i -g @openai/codex',
    installNote: '0.156.0 或更高版本',
    login: { command: 'codex', args: ['login'], bundled: { command: 'codex-acp', args: ['cli', 'login'] } },
    fallback: {
      command: 'codex-acp',
      args: [],
      install: 'npm i -g @agentclientprotocol/codex-acp',
      homepage: 'https://github.com/agentclientprotocol/codex-acp',
      license: 'Apache-2.0',
      description: '经适配器 codex-acp 运行它自带的 Codex；模型、登录与沙箱由 Codex 自身配置。',
      direct: '直接连接需要 Codex 0.156.0 或更高版本：npm i -g @openai/codex',
      drives: 'codex',
    },
    helperCard: {
      face: { bracket: 'square', eyes: 'dot' },
      line: '埋头写代码、跑命令的工程师。',
      abilities: ['files', 'commands', 'memory', 'schedule'],
      source: 'Codex README；latch-skills 的提议工具；MCP 尚未在真实 Agent 上核对',
    },
  },
  {
    id: 'claude-agent',
    name: 'Claude Agent',
    // Claude Code itself, driven through the official Claude Agent SDK; the wire passes every argument.
    command: 'claude',
    args: [],
    license: 'Claude Code 专有；Claude Agent SDK 按 Anthropic 商业条款',
    homepage: 'https://code.claude.com/docs/en/agent-sdk/overview',
    description: '直接连接你安装的 Claude Code，用它已有的登录与设置；Latch 不读取凭据。',
    install: 'curl -fsSL https://claude.ai/install.sh | bash',
    installNote: '2.1.322 或更高版本；还要在 Claude Code 中登录',
    signIn: '在终端里按 Claude Code 自己的方式登录（或在它的设置里使用你自己的 API key）后重试。',
    fallback: {
      command: 'claude-agent-acp',
      args: [],
      install: 'npm i -g @agentclientprotocol/claude-agent-acp',
      homepage: 'https://github.com/agentclientprotocol/claude-agent-acp',
      license: 'Apache-2.0 适配器；Claude Code 专有',
      description: '经适配器 claude-agent-acp 运行它自带的 Claude Code，用你在 Claude Code 中已有的登录；Latch 不读取凭据。',
      direct: '直接连接需要 Claude Code 2.1.322 或更高版本：curl -fsSL https://claude.ai/install.sh | bash',
    },
    helperCard: {
      face: { bracket: 'round', eyes: 'arc' },
      line: 'Claude Code 的 Agent，用你自己的登录。',
      abilities: ['files', 'commands'],
      source: 'Claude Agent SDK 文档与 claude-agent-acp README；MCP、记事与定时尚未在真实 Agent 上核对',
    },
  },
  {
    id: 'pi',
    skillServer: false,
    name: 'pi',
    command: 'pi',
    args: [],
    license: 'MIT',
    homepage: 'https://github.com/earendil-works/pi',
    description: '模型与登录由 pi 管理；权限由 Latch 扩展设置。',
    install: 'npm i -g @earendil-works/pi-coding-agent',
    installNote: '原生模型需 0.84.4 或更高；经 Latch 使用服务需 1.5.0 或更高',
    login: { command: 'pi', args: [], note: '进入 pi 后输入 /login，按提示登录。' },
    helperCard: {
      face: { bracket: 'curly', eyes: 'oval' },
      line: '轻巧，专注把事情做完。',
      abilities: ['files', 'commands'],
      source: 'pi README；pi 不收 MCP（skillServer: false），提议工具到不了它',
    },
  },
  {
    id: 'opencode',
    name: 'OpenCode',
    // OpenCode's own server (`opencode serve`), which its own clients use; the wire adds the subcommand. The same program
    // answers ACP as `opencode acp`, which 1.x and definitions saved with it keep.
    command: 'opencode',
    args: [],
    license: 'MIT',
    homepage: 'https://github.com/anomalyco/opencode',
    description: '直接连接 OpenCode；模型与登录由 OpenCode 管理。',
    install: 'npm i -g @opencode/cli',
    installNote: '直接连接需 2.2.6 或更高；更早的版本经 opencode acp',
    login: { command: 'opencode', args: ['auth', 'login'] },
    fallback: {
      command: 'opencode',
      args: ['acp'],
      install: 'npm i -g @opencode/cli',
      homepage: 'https://github.com/anomalyco/opencode',
      license: 'MIT',
      description: '经 opencode acp 运行；模型与登录由 OpenCode 管理。',
      direct: '直接连接需要 OpenCode 2.2.6 或更高版本：npm i -g @opencode/cli@latest',
    },
    helperCard: {
      face: { bracket: 'angle', eyes: 'dot' },
      line: '开源的多面手，动手前先问你。',
      abilities: ['files', 'commands', 'memory', 'schedule'],
      source: 'OpenCode README；latch-skills 的提议工具；MCP 尚未在真实 Agent 上核对',
    },
  },
  {
    id: 'dsh',
    name: 'DeepSeek Harness',
    command: 'dsh',
    args: ['--profile', 'acp'],
    license: 'MIT',
    homepage: 'https://github.com/deepseek-ai/deepseek-harness',
    description: '按完整消息回复，不逐字流式输出。',
    install: 'npm i -g @deepseek-ai/dsh',
    installNote: '0.2.2-rc.1 或更高版本',
    helperCard: {
      face: { bracket: 'round', eyes: 'oval' },
      line: 'DeepSeek 的开源 Harness，整段回复。',
      abilities: ['files', 'commands', 'mcp'],
      source: 'DeepSeek Harness README。DSH 0.2.2-rc.5 已通过会话 MCP 联系个人 Agent，也可在对话中接收文字咨询。',
    },
  },
  {
    id: 'qwen',
    name: 'Qwen Code',
    command: 'qwen',
    args: ['--acp'],
    license: 'Apache-2.0',
    homepage: 'https://github.com/QwenLM/qwen-code',
    description: '登录与模型由 Qwen Code 管理。',
    install: 'npm i -g @qwen-code/qwen-code',
    login: { command: 'qwen', args: [], note: '进入 Qwen Code 后输入 /auth，按提示登录。' },
    helperCard: {
      face: { bracket: 'square', eyes: 'arc' },
      line: '通义千问的开源命令行 Agent。',
      abilities: ['files', 'commands'],
      source: 'Qwen Code README；MCP、记事与定时尚未在真实 Agent 上核对',
    },
  },
  {
    id: 'goose',
    name: 'goose',
    command: 'goose',
    args: ['acp'],
    license: 'Apache-2.0',
    homepage: 'https://github.com/block/goose',
    description: '模型在 goose 中配置。',
    install: 'brew install block-goose-cli',
    login: { command: 'goose', args: ['configure'] },
    helperCard: {
      face: { bracket: 'angle', eyes: 'arc' },
      line: 'Block 的开源 Agent。',
      abilities: ['files', 'commands'],
      source: 'goose README；MCP、记事与定时尚未在真实 Agent 上核对',
    },
  },
  {
    id: 'cursor',
    name: 'Cursor',
    // The installer links `agent` and `cursor-agent` to one program; only this name cannot belong to something else.
    command: 'cursor-agent',
    args: ['acp'],
    license: '专有（Cursor 服务条款）',
    homepage: 'https://cursor.com/docs/cli/acp',
    description: '运行 Cursor 官方 CLI，使用你自己的 Cursor 账号；模型与登录由 Cursor 管理。',
    install: 'curl https://cursor.com/install -fsS | bash',
    login: { command: 'cursor-agent', args: ['login'] },
    helperCard: {
      face: { bracket: 'square', eyes: 'oval' },
      line: 'Cursor 官方的命令行 Agent。',
      abilities: ['files', 'commands'],
      source: 'Cursor CLI ACP 文档；MCP、记事与定时尚未在真实 Agent 上核对',
    },
  },
  {
    id: 'antigravity',
    name: 'Antigravity',
    command: 'agy',
    args: ['acp', '--disable-telemetry', '--process-per-session'],
    license: '专有（Google Antigravity 条款）',
    homepage: 'https://antigravity.google/docs/ide/extensions/acp/',
    description: '使用本机 Antigravity CLI 的模型与登录。',
    install: 'curl -fsSL https://antigravity.google/cli/install.sh | bash',
    installNote: '需要 Antigravity CLI 1.5.8 或更高版本',
    login: { command: 'agy', args: ['acp', '--login'] },
    helperCard: {
      face: { bracket: 'angle', eyes: 'arc' },
      line: '使用你已有的 Antigravity 登录。',
      abilities: ['files', 'commands', 'mcp', 'ask', 'memory', 'schedule'],
      source:
        'https://antigravity.google/docs/ide/extensions/acp/、https://antigravity.google/terms/；agy 1.5.8–1.5.20 已核对读写文件、命令、ACP 表单提问与会话 stdio MCP（含 latch-skills 提议工具）',
    },
  },
  {
    id: 'grok',
    name: 'Grok Build',
    command: 'grok',
    args: ['--no-auto-update', '--permission-mode', 'default', 'agent', 'stdio'],
    license: 'Grok Build 发布版条款；开源源码 Apache-2.0',
    homepage: 'https://docs.x.ai/build',
    description: '使用本机 Grok Build 的模型与登录。',
    install: 'npm i -g @xai-official/grok',
    installNote: '1.0.77 或更高版本',
    login: { command: 'grok', args: ['login'] },
    helperCard: {
      face: { bracket: 'square', eyes: 'dot' },
      line: '读写文件，运行命令。',
      abilities: ['files', 'commands'],
      source: 'https://docs.x.ai/build；本机 CLI 的读写与命令已核对，记事与定时未核对',
    },
  },
  {
    id: 'copilot',
    name: 'GitHub Copilot',
    command: 'copilot',
    // A standalone install applies a version it downloaded in the background at its next launch; this flag keeps the
    // version Latch read the one that runs (`copilot help config`, `autoUpdate`).
    args: ['--no-auto-update', '--acp', '--stdio'],
    license: '专有（GitHub Copilot CLI License）',
    homepage: 'https://docs.github.com/en/copilot/reference/copilot-cli-reference/acp-server',
    description: '使用本机 GitHub Copilot CLI 的模型与登录。',
    install: 'npm install -g @github/copilot',
    installNote: '需要 Node.js 22 或更高版本；1.0.120 或更高版本',
    login: { command: 'copilot', args: ['login'] },
    helperCard: {
      face: { bracket: 'round', eyes: 'oval' },
      line: '读写文件，运行命令。',
      abilities: ['files', 'commands'],
      source:
        'https://docs.github.com/en/copilot/reference/copilot-cli-reference/acp-server；1.0.120 只核对了握手，读写与命令按官方文档，MCP、记事与定时未核对',
    },
  },
  {
    id: 'kimi',
    name: 'Kimi Code',
    command: 'kimi',
    args: ['acp'],
    license: 'MIT',
    homepage: 'https://github.com/MoonshotAI/kimi-code',
    description: '使用本机 Kimi Code CLI 的模型与登录。',
    install: 'curl -fsSL https://code.kimi.com/kimi-code/install.sh | bash',
    login: { command: 'kimi', args: ['login'] },
    helperCard: {
      face: { bracket: 'round', eyes: 'dot' },
      line: 'Moonshot AI 的开源命令行 Agent。',
      abilities: ['files', 'commands'],
      source: 'https://github.com/MoonshotAI/kimi-code（kimi acp 参考文档）；读写与命令按官方文档，MCP、记事与定时未在真实 Agent 上核对',
    },
  },
  {
    id: 'kiro',
    name: 'Kiro',
    command: 'kiro-cli',
    args: ['acp'],
    license: '专有（Kiro 服务条款）',
    homepage: 'https://kiro.dev/docs/cli/acp/',
    description: '使用本机 Kiro CLI 的模型与登录。',
    install: 'curl -fsSL https://cli.kiro.dev/install | bash',
    login: { command: 'kiro-cli', args: ['login'] },
    helperCard: {
      face: { bracket: 'curly', eyes: 'dot' },
      line: 'Kiro 官方命令行 Agent。',
      abilities: ['files', 'commands'],
      source: 'https://kiro.dev/docs/cli/acp/；读写与命令按官方文档，MCP、记事与定时未在真实 Agent 上核对',
    },
  },
  {
    id: 'kilo',
    name: 'Kilo',
    command: 'kilo',
    args: ['acp'],
    license: 'MIT',
    homepage: 'https://github.com/Kilo-Org/kilocode',
    description: '使用本机 Kilo CLI 的模型与登录。',
    install: 'curl -fsSL https://kilo.ai/cli/install | bash',
    login: { command: 'kilo', args: ['auth', 'login'] },
    helperCard: {
      face: { bracket: 'square', eyes: 'dot' },
      line: 'Kilo 的开源命令行 Agent。',
      abilities: ['files', 'commands'],
      source: 'https://github.com/Kilo-Org/kilocode；读写与命令按官方文档，MCP、记事与定时未在真实 Agent 上核对',
    },
  },
  {
    id: 'cline',
    skillServer: false,
    name: 'Cline',
    command: 'cline',
    args: ['--acp'],
    license: 'Apache-2.0',
    homepage: 'https://cline.bot/cli',
    description: '使用本机 Cline CLI 的模型与登录。',
    install: 'npm install -g cline',
    login: { command: 'cline', args: ['auth'] },
    helperCard: {
      face: { bracket: 'round', eyes: 'arc' },
      line: 'Cline 的开源命令行 Agent。',
      abilities: ['files', 'commands'],
      source:
        'https://github.com/cline/cline 与 https://cline.bot/cli；读写与命令按官方文档；经 ACP 不收 MCP（skillServer: false），提议工具到不了它',
    },
  },
  {
    id: 'auggie',
    name: 'Auggie',
    command: 'auggie',
    args: ['--acp'],
    license: '专有（Augment Code 服务条款）',
    homepage: 'https://github.com/augmentcode/auggie',
    description: '使用本机 Auggie CLI 的模型与登录。',
    install: 'npm install -g @augmentcode/auggie',
    installNote: '需要 Node.js 22 或更高版本',
    login: { command: 'auggie', args: ['auth', 'login'] },
    helperCard: {
      face: { bracket: 'curly', eyes: 'arc' },
      line: 'Augment Code 的命令行 Agent。',
      abilities: ['files', 'commands'],
      source: 'https://github.com/augmentcode/auggie；读写与命令按官方文档，MCP、记事与定时未在真实 Agent 上核对',
    },
  },
  {
    id: 'droid',
    name: 'Factory Droid',
    command: 'droid',
    args: ['exec', '--output-format', 'acp'],
    license: '专有（Factory AI 服务条款）',
    homepage: 'https://factory.ai/product/cli',
    description: '使用本机 Factory Droid CLI 的模型与登录。',
    install: 'curl -fsSL https://app.factory.ai/cli | sh',
    login: { command: 'droid', args: [], note: '进入 Factory Droid 后按提示登录（或输入 /login）。' },
    helperCard: {
      face: { bracket: 'angle', eyes: 'oval' },
      line: 'Factory AI 的命令行 Agent。',
      abilities: ['files', 'commands'],
      source: 'https://factory.ai/product/cli；读写与命令按官方文档，MCP、记事与定时未在真实 Agent 上核对',
    },
  },
  {
    id: 'devin',
    name: 'Devin',
    command: 'devin',
    args: ['acp'],
    license: '专有（Cognition 平台服务条款）',
    homepage: 'https://docs.devin.ai/cli',
    description: '使用本机 Devin CLI 的模型与登录。',
    install: 'curl -fsSL https://cli.devin.ai/install.sh | bash',
    login: { command: 'devin', args: ['auth', 'login'] },
    helperCard: {
      face: { bracket: 'square', eyes: 'oval' },
      line: 'Cognition 的 Devin 命令行 Agent。',
      abilities: ['files', 'commands'],
      source: 'https://docs.devin.ai/cli；读写与命令按官方文档，MCP、记事与定时未在真实 Agent 上核对',
    },
  },
  {
    id: 'codebuddy',
    name: 'CodeBuddy',
    command: 'codebuddy',
    args: ['--acp'],
    license: '专有（腾讯云 CodeBuddy 协议）',
    homepage: 'https://www.codebuddy.cn/cli/',
    description: '使用本机 CodeBuddy Code CLI 的模型与登录。',
    install: 'npm install -g @tencent-ai/codebuddy-code',
    login: { command: 'codebuddy', args: [], note: '进入 CodeBuddy 后按提示登录（或输入 /login）。' },
    helperCard: {
      face: { bracket: 'round', eyes: 'oval' },
      line: '腾讯云 CodeBuddy 命令行 Agent。',
      abilities: ['files', 'commands'],
      source: 'https://www.codebuddy.cn/cli/；读写与命令按官方文档，MCP、记事与定时未在真实 Agent 上核对',
    },
  },
  {
    id: 'hermes',
    name: 'Hermes',
    command: 'hermes',
    args: ['acp'],
    license: 'MIT',
    homepage: 'https://github.com/NousResearch/hermes-agent',
    description: '模型与登录由 Hermes 配置管理。',
    install: 'curl -fsSL https://hermes-agent.nousresearch.com/install.sh | bash',
    login: { command: 'hermes', args: ['model'] },
    helperCard: {
      face: { bracket: 'curly', eyes: 'oval' },
      line: 'Nous Research 的开源 Agent。',
      abilities: ['files', 'commands'],
      source: 'https://github.com/NousResearch/hermes-agent；读写与命令按官方文档，MCP、记事与定时未在真实 Agent 上核对',
    },
  },
  {
    id: 'mimo',
    name: 'MiMo Code',
    command: 'mimo',
    args: ['acp'],
    license: 'MIT',
    homepage: 'https://github.com/XiaomiMiMo/MiMo-Code',
    description: '使用本机 MiMo Code CLI 的模型与登录。',
    install: 'curl -fsSL https://mimo.xiaomi.com/install | bash',
    login: { command: 'mimo', args: ['auth', 'login'] },
    helperCard: {
      face: { bracket: 'angle', eyes: 'dot' },
      line: '小米 MiMo 的开源命令行 Agent。',
      abilities: ['files', 'commands'],
      source: 'https://github.com/XiaomiMiMo/MiMo-Code；读写与命令按官方文档，MCP、记事与定时未在真实 Agent 上核对',
    },
  },
  {
    id: 'qoder',
    name: 'Qoder CLI',
    command: 'qodercli',
    args: ['--acp'],
    license: '专有（Qoder 服务协议）',
    homepage: 'https://qoder.com',
    description: '使用本机 Qoder CLI 的模型与登录。',
    install: 'npm install -g @qoder-ai/qodercli',
    login: { command: 'qodercli', args: ['login'] },
    helperCard: {
      face: { bracket: 'square', eyes: 'arc' },
      line: 'Qoder 官方命令行 Agent。',
      abilities: ['files', 'commands'],
      source: 'https://qoder.com；读写与命令按官方文档，MCP、记事与定时未在真实 Agent 上核对',
    },
  },
  {
    id: 'omp',
    name: 'OMP',
    command: 'omp',
    args: ['acp'],
    license: 'MIT',
    homepage: 'https://github.com/can1357/oh-my-pi',
    description: '模型与登录由 OMP 配置管理。',
    install: 'curl -fsSL https://omp.sh/install | sh',
    login: { command: 'omp', args: [], note: '进入 OMP 后输入 /login，按提示登录。' },
    helperCard: {
      face: { bracket: 'curly', eyes: 'dot' },
      line: '社区扩展版开源命令行 Agent。',
      abilities: ['files', 'commands'],
      source: 'https://github.com/can1357/oh-my-pi；读写与命令按官方文档，MCP、记事与定时未在真实 Agent 上核对',
    },
  },
  {
    id: 'mistral-vibe',
    name: 'Mistral Vibe',
    command: 'vibe-acp',
    args: [],
    license: 'Apache-2.0',
    homepage: 'https://github.com/mistralai/mistral-vibe',
    description: '使用本机 Mistral Vibe 的模型与登录。',
    install: 'curl -LsSf https://mistral.ai/vibe/install.sh | bash',
    login: { command: 'vibe', args: [], note: '进入 Mistral Vibe 后按提示登录 Mistral 账号或填写 API key。' },
    helperCard: {
      face: { bracket: 'angle', eyes: 'arc' },
      line: 'Mistral AI 的开源命令行 Agent。',
      abilities: ['files', 'commands'],
      source: 'https://github.com/mistralai/mistral-vibe；读写与命令按官方文档，MCP、记事与定时未在真实 Agent 上核对',
    },
  },
]

/**
 * Variables Latch sets or clears for every agent, or that would replace a preset's permission settings; a definition
 * cannot set them. OpenCode reads permission rules from each of the `OPENCODE_*` names, several after Latch's own.
 */
export const GLOBAL_RESERVED_ENV: readonly string[] = [
  'PATH',
  'HOME',
  'TMPDIR',
  'NODE_OPTIONS',
  'NODE_TLS_REJECT_UNAUTHORIZED',
  'NODE_EXTRA_CA_CERTS',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'ALL_PROXY',
  'NO_PROXY',
  'http_proxy',
  'https_proxy',
  'all_proxy',
  'no_proxy',
  'GIT_CONFIG_COUNT',
  'GIT_CONFIG_PARAMETERS',
  'INITIAL_AGENT_MODE',
  'GOOSE_MODE',
  'DSH_PERMISSION_MODE',
  // Approves every tool Copilot runs.
  'COPILOT_ALLOW_ALL',
  'OPENCODE_CONFIG_CONTENT',
  'OPENCODE_CONFIG',
  'OPENCODE_CONFIG_DIR',
  'OPENCODE_PERMISSION',
  'OPENCODE_TEST_HOME',
  'CODEX_HOME',
  'CLAUDE_CONFIG_DIR',
  // The gateway token's variable: only the Host sets it, for a session on a route.
  'LMG_TOKEN',
]

/** Directory layout used by the original program when a person binds another local account. */
const ACCOUNT_DIRECTORIES: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  codex: { CODEX_HOME: '', CODEX_SQLITE_HOME: '' },
  'claude-agent': { CLAUDE_CONFIG_DIR: '' },
  pi: { PI_CODING_AGENT_DIR: '' },
  opencode: { XDG_CONFIG_HOME: 'config', XDG_DATA_HOME: 'data', XDG_STATE_HOME: 'state', XDG_CACHE_HOME: 'cache' },
  dsh: { DSH_HOME: '' },
  qwen: { QWEN_HOME: '', QWEN_RUNTIME_DIR: '' },
  goose: { GOOSE_PATH_ROOT: '' },
  antigravity: { CLOUDSDK_CONFIG: '', GOOGLE_APPLICATION_CREDENTIALS: 'application_default_credentials.json' },
  grok: { GROK_HOME: '' },
}

export function harnessAccountDirectories(presetId: string): Readonly<Record<string, string>> | undefined {
  return Object.hasOwn(ACCOUNT_DIRECTORIES, presetId) ? ACCOUNT_DIRECTORIES[presetId] : undefined
}

/** `LATCH_*` are the Host's own settings, a model key among them. */
export const RESERVED_ENV_PREFIXES: readonly string[] = ['npm_', 'LATCH_', 'DYLD_', 'LD_', 'GIT_CONFIG_']

const RESERVED_NAMES = new Set(GLOBAL_RESERVED_ENV.map(name => name.toUpperCase()))
const RESERVED_PREFIXES = RESERVED_ENV_PREFIXES.map(prefix => prefix.toUpperCase())

/**
 * Case-insensitive: several tools read both spellings (`npm_config_*` and `NPM_CONFIG_*`, `http_proxy` and
 * `HTTP_PROXY`), and Windows treats names case-insensitively.
 */
export function isReservedAgentEnvName(name: string): boolean {
  const upper = name.toUpperCase()
  return RESERVED_NAMES.has(upper) || RESERVED_PREFIXES.some(prefix => upper.startsWith(prefix))
}

/**
 * Presets Latch no longer has, by the `presetId` a saved definition may still carry, with the name they had. Such a
 * definition stays in settings and its sessions stay readable; Latch never starts its command again.
 */
export const RETIRED_AGENT_PRESETS: Readonly<Record<string, string>> = { gemini: 'Gemini CLI' }

export function isRetiredAgentPreset(presetId: string | undefined): boolean {
  return presetId !== undefined && Object.hasOwn(RETIRED_AGENT_PRESETS, presetId)
}

/**
 * Whether a definition of this preset runs its `fallback` adapter rather than the preset's own protocol, by the command's
 * file name (no directory, no Windows extension) and its arguments. Any command other than the preset's own is the
 * adapter's, as before; when the adapter is the same program (`opencode acp`), the adapter's arguments pick it.
 */
export function runsPresetFallback(
  preset: Pick<AgentPreset, 'command' | 'fallback'>,
  commandName: string,
  args: readonly string[],
): boolean {
  const fallback = preset.fallback
  if (!fallback) return false
  if (commandName !== preset.command) return true
  return fallback.command === preset.command && fallback.args.length > 0 && fallback.args.every(arg => args.includes(arg))
}

/** Icons no preset owns: `latch` for the built-in harness only, `plugin` for a third-party one that names no other. */
const NEUTRAL_MARKS = ['latch', 'plugin'] as const

/** Whether a client has an icon under this key. */
export function isHarnessMark(mark: unknown): mark is string {
  return (
    typeof mark === 'string' && ((NEUTRAL_MARKS as readonly string[]).includes(mark) || AGENT_PRESETS.some(preset => preset.id === mark))
  )
}
