import type { HarnessProfile } from './types.ts'

/** The IDs its mode reports use, and the same modes as its option lists them. */
const MODE_OPTIONS: Readonly<Record<string, string>> = {
  default: 'ask',
  accept_edits: 'workspace_session',
  dont_ask: 'session',
}

/**
 * Hermes Agent over ACP (`hermes acp`). Its approvals, commands, modes and token counts were read in its source; nothing
 * here has been checked against a running program.
 */
export const hermesProfile: HarnessProfile = {
  presetId: 'hermes',
  version: 1,
  catalogueRead: { when: 'request' },
  permission: {
    // Edits are asked about; of its commands only those it takes for dangerous are, and a model judges most of these.
    approvals: 'none',
    modeLadder: Object.values(MODE_OPTIONS),
    defaultEnv: {},
    readback: 'none',
    inheritEnv: ['HERMES_HOME'],
    configEnv: ['HERMES_*'],
    notes: ['改文件前会询问；命令只在 Hermes 认为危险时才可能询问', 'Hermes 按自己的配置与权限规则运行；Latch 尚未核对它的模式与读回'],
  },
  projectConfigPaths: ['.hermes', '.agents/skills', '.mcp.json'],
  inputExcludesCache: true,
  // Untranslated, a report of the mode the option already shows reads as a change to a mode nobody chose.
  normalizeUpdate(update) {
    const mode = update.sessionUpdate === 'current_mode_update' ? update.currentModeId : undefined
    return typeof mode === 'string' && Object.hasOwn(MODE_OPTIONS, mode) ? { ...update, currentModeId: MODE_OPTIONS[mode] } : update
  },
  commands: {
    ignoreCase: true,
    // Between turns the first is an ordinary prompt and the second waits for one.
    hidden: ['steer', 'queue'],
    clears: ['reset', 'new', 'clear'],
    renames: ['title'],
    refused: [
      { names: ['yolo', 'approvals', 'approve', 'deny'], why: 'mode', instead: 'permission' },
      { names: ['login'], why: 'login', instead: 'account' },
      { names: ['debug'], why: 'publish' },
      // Stops the work of every Hermes session on this computer.
      { names: ['pause'], why: 'program', instead: 'stop' },
      { names: ['autoprune', 'busy', 'personality'], why: 'settings', except: ['', 'status'] },
      { names: ['footer', 'verbose'], why: 'settings' },
      // For every session from then on rather than this one.
      { names: ['model', 'fast', 'reasoning'], why: 'settings', anywhere: ['--global'], instead: 'model' },
      // Whether its model's changes to memory and skills wait for the person.
      { names: ['memory', 'skills'], why: 'settings', only: ['approval', 'mode'] },
    ],
  },
}
