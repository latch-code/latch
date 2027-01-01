import { readKiloSubagentCall } from './long-tail-subagents.ts'
import type { HarnessProfile } from './types.ts'

/**
 * Kilo CLI over ACP (`kilo acp`). Its approvals, commands and token counts were read in its source; nothing here has been
 * checked against a running program.
 */
export const kiloProfile: HarnessProfile = {
  presetId: 'kilo',
  version: 1,
  catalogueRead: { when: 'request' },
  permission: {
    // Its defaults allow every tool but commands, and those are asked about save for a list that includes `mv` and `cp`.
    approvals: 'none',
    defaultEnv: {},
    readback: 'none',
    inheritEnv: ['XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_STATE_HOME', 'XDG_CACHE_HOME'],
    configEnv: ['KILO_*', 'OPENCODE_*', 'XDG_*'],
    notes: ['默认改文件不会询问，多数命令会询问', 'Kilo 按自己的权限配置运行；Latch 尚未核对它的模式与读回'],
  },
  projectConfigPaths: ['kilo.json', 'kilo.jsonc', '.kilo', '.kilocode', 'opencode.json', 'opencode.jsonc', '.opencode'],
  // The answer counts only the turn's last model call, which is not what the turn used.
  usageScope: 'none',
  readSubagentCall: readKiloSubagentCall,
  // Its ACP offers no `session/delete`.
  deleteCommand: {
    args: sessionId => (/^ses_[0-9A-Za-z-]{1,64}$/u.test(sessionId) ? ['session', 'delete', sessionId] : undefined),
    timeoutMs: 15_000,
  },
  // Over ACP a name it does not have ends the turn without a word.
  commands: {
    adds: [{ name: 'compact', description: '压缩对话的上下文' }],
    refused: [
      { names: ['auto-approve', 'autoapprove', 'approve-all', 'approveall', 'sandbox'], why: 'terminal', instead: 'permission' },
      { names: ['models', 'mo', 'variants'], why: 'terminal', instead: 'model' },
      { names: ['connect', 'profile', 'me', 'whoami', 'teams', 'team', 'org', 'orgs', 'switch-org'], why: 'terminal', instead: 'account' },
      { names: ['new', 'clear'], why: 'terminal', instead: 'new-session' },
      { names: ['sessions', 'resume', 'continue'], why: 'terminal', instead: 'history' },
      { names: ['rename'], why: 'terminal', instead: 'rename' },
      { names: ['fork'], why: 'terminal', instead: 'fork' },
      { names: ['diff'], why: 'terminal', instead: 'changes' },
      { names: ['usage', 'plans', 'quota', 'cost', 'cost-alert'], why: 'terminal', instead: 'usage' },
      { names: ['mcps'], why: 'terminal', instead: 'mcp' },
      { names: ['copy', 'copy-session'], why: 'terminal', instead: 'copy' },
      { names: ['share', 'unshare', 'move', 'warp', 'remote', 'undo', 'redo', 'agents', 'skills', 'export'], why: 'terminal' },
    ],
  },
}
