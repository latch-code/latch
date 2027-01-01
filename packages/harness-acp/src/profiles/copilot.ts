import { copilotDialect } from '../wires/dialects/copilot.ts'
import { isRecord } from '../wires/process.ts'
import { CLAUDE_PROJECT_SKIP } from './claude-agent.ts'
import { readCopilotSubagentCall } from './subagent-calls.ts'
import { withToolResult, type ReadToolResult } from './tool-results.ts'
import type { HarnessProfile } from './types.ts'

/** `copilot --version` prints `GitHub Copilot CLI 1.0.120.` and then an update hint (1.0.120). */
const readCopilotVersion = (output: string) => /^GitHub Copilot CLI (\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?)\.?\s*$/mu.exec(output)?.[1]

const MODES = 'https://agentclientprotocol.com/protocol/session-modes'
const AGENT = `${MODES}#agent`
const PLAN = `${MODES}#plan`
const AUTOPILOT = `${MODES}#autopilot`

/** A command that failed ends as `completed` with its exit code in `contents`, and a file read has its text in `content` alone (1.0.120). */
const readToolResult: ReadToolResult = raw => {
  if (!isRecord(raw)) return undefined
  const exit = Array.isArray(raw.contents) ? raw.contents.find(item => isRecord(item) && item.type === 'shell_exit') : undefined
  const text = [raw.content, raw.message].find(item => typeof item === 'string')
  return { failed: Number.isInteger(exit?.exitCode) && exit.exitCode !== 0, text }
}

/** Names of its terminal with no control of Latch's for them (`copilot help commands`). */
const TERMINAL_ONLY = [
  ...['agent', 'agents', 'app', 'caffeinate', 'changelog', 'clikit'],
  ...['diagnose', 'exit', 'find', 'footer', 'help', 'ide'],
  ...['instructions', 'keep-alive', 'limits', 'on-air', 'pr', 'quit', 'refine', 'release-notes'],
  ...['rewind', 'search', 'statusline', 'streamer-mode', 'subagents', 'tasks', 'terminal-setup', 'theme'],
  ...['title', 'tuikit', 'undo', 'version', 'vim', 'voice', 'workflows'],
]

/**
 * GitHub Copilot CLI over ACP (`copilot --acp --stdio`, public preview), checked on 1.0.120 against a local model: it
 * reports `agent`, `plan` and `autopilot` as modes (by URI), `model`, `reasoning_effort` and `allow_all` as options, and
 * asks for its own `copilot login`.
 */
export const copilotProfile: HarnessProfile = {
  presetId: 'copilot',
  // Setting and reading back its mode only narrows a session, which over ACP always began in `agent` (`copilot help
  // config`, `defaultMode`), so the version stays.
  version: 1,
  // `allow_all` (「Permissions」 off/auto/on) runs every tool, path and URL without asking (`copilot help permissions`).
  // It is a second switch beside the mode, and Latch reads back one, so it is neither listed, started with nor set.
  hiddenConfig: ['allow_all'],
  // Setting it turns `allow_all` on and runs until the task is done.
  hiddenModes: [AUTOPILOT],
  dialect: copilotDialect,
  readSubagentCall: readCopilotSubagentCall,
  normalizeUpdate: withToolResult(readToolResult),
  commands: {
    ignoreCase: true,
    renames: ['rename'],
    refused: [
      // Each of them can turn `allow_all` on. `/yolo` and `/goal` are other names it takes and does not list.
      { names: ['allow-all', 'yolo', 'permissions', 'autopilot', 'goal'], why: 'mode', instead: 'permission' },
      { names: ['add-dir'], why: 'folders', instead: 'folders' },
      { names: ['cwd', 'cd'], why: 'folders', except: [''], instead: 'folders' },
      // Turning the sandbox on or off and trusting its certificate; alone it says the status.
      { names: ['sandbox'], why: 'mode', except: ['', 'status', 'policy'] },
      { names: ['mcp'], why: 'extensions', except: ['', 'list', 'show', 'reload'], instead: 'mcp' },
      { names: ['plugin'], why: 'extensions', except: ['', 'list'] },
      { names: ['plugins', 'extension', 'extensions'], why: 'extensions' },
      { names: ['skills'], why: 'extensions', except: ['', 'list', 'info', 'reload'] },
      { names: ['session', 'sessions'], why: 'session', only: ['cleanup', 'prune', 'delete', 'delete-all'], instead: 'delete' },
      { names: ['share', 'export'], why: 'publish', except: ['off'] },
      { names: ['remote'], why: 'publish', only: ['on'] },
      { names: ['feedback', 'bug', 'collect-debug-logs', 'delegate'], why: 'publish' },
      // Each switches the session into another folder.
      { names: ['worktree', 'move'], why: 'folders' },
      { names: ['login', 'logout', 'user'], why: 'login', instead: 'account' },
      // What these write is the person's own settings file, for every session.
      { names: ['model'], why: 'settings', anywhere: ['--global', '--repo', '--local'], instead: 'model' },
      { names: ['memory'], why: 'settings', only: ['on', 'off'] },
      { names: ['init'], why: 'settings', only: ['suppress'] },
      { names: ['config', 'settings', 'experimental', 'lsp'], why: 'settings' },
      { names: ['update', 'upgrade', 'downgrade', 'restart'], why: 'program' },
      // It takes a name it does not know for words to its model.
      { names: ['models'], why: 'terminal', instead: 'model' },
      { names: ['clear', 'new', 'reset'], why: 'terminal', instead: 'new-session' },
      { names: ['resume', 'continue'], why: 'terminal', instead: 'history' },
      { names: ['fork', 'branch'], why: 'terminal', instead: 'fork' },
      { names: ['ask', 'btw'], why: 'terminal', instead: 'ask' },
      { names: ['diff'], why: 'terminal', instead: 'changes' },
      { names: ['copy'], why: 'terminal', instead: 'copy' },
      { names: TERMINAL_ONLY, why: 'terminal' },
    ],
  },
  // Its empty session/new loads the person's own MCP servers, plugins, skills and hooks; whether that runs any of them
  // is unchecked, so a draft reads its lists only when a person asks. Without a login it returns -32000 on session/new
  // (checked on 1.0.121 in a temporary COPILOT_HOME), so a successful empty read or session start confirms a login.
  catalogueRead: { when: 'request' },
  // With a `model` in its settings, `session/new` reported the first model listed and the first turn ran the other (1.0.120).
  reportedModelMayDiffer: true,
  sessionAuth: true,
  permission: {
    approvals: 'prompts',
    defaultEnv: {},
    expectedMode: AGENT,
    modeLadder: [PLAN, AGENT],
    modeTiers: {
      [PLAN]: { tier: 'plan', name: 'Plan', line: '只看和规划，不改项目里的文件' },
      [AGENT]: { tier: 'ask', name: 'Agent', line: '按 Copilot 自己的权限规则询问' },
    },
    modeGlyphs: { [PLAN]: 'plan' },
    readback: 'mode',
    inheritEnv: ['COPILOT_HOME'],
    // `COPILOT_ALLOW_ALL` approves every tool, `COPILOT_PROVIDER_*` moves it to another model service, `COPILOT_HOME`
    // moves its settings (`copilot help environment`).
    configEnv: ['COPILOT_*'],
    notes: ['Copilot 自己的允许规则与 allow-all 设置仍然生效；Latch 不提供也不读回 allow-all'],
  },
  // It asks before a path outside the session folder and the system temporary folder (`copilot help permissions`).
  folderAccess: 'primary-asks',
  // Repository settings, hooks, agents, skills, prompts, MCP servers, extensions and language servers it reads, its own
  // and the other tools' it reads for compatibility (`copilot help config`, `agents`, `skills`, `hooks`, `mcp`,
  // `extensions`, `lsp`).
  projectConfigPaths: [
    '.github/copilot',
    '.github/hooks',
    '.github/agents',
    '.github/skills',
    '.github/prompts',
    '.github/mcp.json',
    '.github/extensions',
    '.github/lsp.json',
    '.claude',
    '.agents/skills',
    '.mcp.json',
    '.vscode/mcp.json',
  ],
  // Worktrees and non-permission local preview / lock metadata under `.claude`.
  projectConfigManaged: { skip: CLAUDE_PROJECT_SKIP },
  // `copilotDialect` adds up what each of the turn's requests used, its subagents' included.
  usageScope: 'turn',
  minimumVersion: {
    args: ['--no-auto-update', '--version'],
    read: readCopilotVersion,
    minimum: '1.0.120',
    upgrade: 'copilot update',
  },
}
