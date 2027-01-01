import { CLAUDE_PROJECT_SKIP } from './claude-agent.ts'
import type { HarnessProfile } from './types.ts'

/** `copilot --version` prints `GitHub Copilot CLI 1.0.120.` and then an update hint (1.0.120). */
const readCopilotVersion = (output: string) => /^GitHub Copilot CLI (\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?)\.?\s*$/mu.exec(output)?.[1]

/**
 * GitHub Copilot CLI over ACP (`copilot --acp --stdio`, public preview). Checked on 1.0.120 with initialize and an empty
 * session/new only, no prompt: it reports `agent`, `plan` and `autopilot` as modes (by URI), `model`,
 * `reasoning_effort` and `allow_all` as options, and asks for its own `copilot login`.
 */
export const copilotProfile: HarnessProfile = {
  presetId: 'copilot',
  version: 1,
  // `allow_all` (「Permissions」 off/auto/on) runs every tool, path and URL without asking (`copilot help permissions`,
  // 「Allow-all and autopilot」). Its `mode` option offers `autopilot`, which 1.0.120 describes as one that "enables
  // allow-all and runs until task completion without user interaction": no mode maps truthfully to Latch's tiers, so
  // neither option is listed, started with or set, and a session stays in the mode Copilot starts it in.
  hiddenConfig: ['allow_all', 'mode'],
  // `/allow-all` and `/permissions allow-all` turn the same switch on, and `/autopilot` changes the mode; whether any
  // of them is reported over ACP is unchecked, so none is listed or sent. `--yolo` is the flag's other name.
  commands: {
    ignoreCase: true,
    refused: [{ names: ['allow-all', 'yolo', 'permissions', 'autopilot', 'goal'], why: 'mode', instead: 'permission' }],
  },
  // Its empty session/new loads the person's own MCP servers, plugins, skills and hooks; whether that runs any of them
  // is unchecked, so a draft reads its lists only when a person asks. Without a login it returns -32000 on session/new
  // (checked on 1.0.121 in a temporary COPILOT_HOME), so a successful empty read or session start confirms a login.
  catalogueRead: { when: 'request' },
  sessionAuth: true,
  permission: {
    approvals: 'prompts',
    defaultEnv: {},
    // Its modes are withheld (above), and it may treat a client as automation unless told otherwise (`copilot help acp`).
    readback: 'none',
    inheritEnv: ['COPILOT_HOME'],
    // `COPILOT_ALLOW_ALL` approves every tool, `COPILOT_PROVIDER_*` moves it to another model service, `COPILOT_HOME`
    // moves its settings (`copilot help environment`).
    configEnv: ['COPILOT_*'],
    notes: ['Copilot 按自己的权限规则运行；Latch 不提供它的模式与 allow-all 设置，不确认它的权限档位'],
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
  // What its prompt answer's token counts cover is unchecked: no prompt was sent.
  usageScope: 'none',
  minimumVersion: {
    args: ['--no-auto-update', '--version'],
    read: readCopilotVersion,
    minimum: '1.0.120',
    upgrade: 'copilot update',
  },
}
