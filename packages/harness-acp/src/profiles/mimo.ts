import { readMimoChildEnd, readMimoSubagentCall } from './long-tail-subagents.ts'
import type { HarnessProfile } from './types.ts'

/**
 * MiMo Code CLI over ACP (`mimo acp`). Its approvals, commands and token counts were read in its source; nothing here has
 * been checked against a running program.
 */
export const mimoProfile: HarnessProfile = {
  presetId: 'mimo',
  version: 1,
  catalogueRead: { when: 'request' },
  permission: {
    // Its defaults allow every tool; it asks only for `.env` files, folders outside the project and repeated calls.
    approvals: 'none',
    defaultEnv: {},
    readback: 'none',
    inheritEnv: ['MIMOCODE_HOME', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_STATE_HOME', 'XDG_CACHE_HOME'],
    configEnv: ['MIMOCODE_*', 'MIMO_*', 'XDG_*'],
    notes: ['默认改文件和运行命令都不会询问', 'MiMo Code 按自己的权限配置运行；Latch 尚未核对它的模式与读回'],
  },
  projectConfigPaths: ['mimocode.json', 'mimocode.jsonc', '.mimocode'],
  // The answer counts only the turn's last model call, which is not what the turn used.
  usageScope: 'none',
  readSubagentCall: readMimoSubagentCall,
  readChildEnd: readMimoChildEnd,
  // Its ACP offers no `session/delete`.
  deleteCommand: {
    args: sessionId => (/^ses_[0-9A-Za-z-]{1,64}$/u.test(sessionId) ? ['session', 'delete', sessionId] : undefined),
    timeoutMs: 15_000,
  },
  // Over ACP a name it does not have ends the turn without a word.
  commands: {
    refused: [
      { names: ['never-ask', 'skip-permissions', 'permission-timeout'], why: 'terminal', instead: 'permission' },
      { names: ['models', 'variants'], why: 'terminal', instead: 'model' },
      { names: ['login', 'connect', 'logout', 'org', 'orgs', 'switch-org'], why: 'terminal', instead: 'account' },
      { names: ['new', 'clear'], why: 'terminal', instead: 'new-session' },
      { names: ['sessions', 'resume', 'continue'], why: 'terminal', instead: 'history' },
      { names: ['rename'], why: 'terminal', instead: 'rename' },
      { names: ['fork'], why: 'terminal', instead: 'fork' },
      { names: ['worktree', 'wt'], why: 'terminal', instead: 'folders' },
      { names: ['btw'], why: 'terminal', instead: 'ask' },
      { names: ['mcps'], why: 'terminal', instead: 'mcp' },
      { names: ['copy'], why: 'terminal', instead: 'copy' },
      { names: ['undo', 'redo', 'agents', 'skills', 'workflows', 'context-limit', 'export'], why: 'terminal' },
    ],
  },
}
