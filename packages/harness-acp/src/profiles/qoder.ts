import { readTypedSubagentCall } from './long-tail-subagents.ts'
import type { HarnessProfile } from './types.ts'

/**
 * Qoder CLI over ACP (`qodercli --acp`). Configured from its documentation and ACP registry metadata; nothing here has been
 * checked against a running program.
 */
export const qoderProfile: HarnessProfile = {
  presetId: 'qoder',
  version: 1,
  catalogueRead: { when: 'request' },
  permission: {
    approvals: 'prompts',
    // It documents both spellings; `dont_ask` denies what would be asked.
    modeLadder: [
      ...['plan', 'dont_ask', 'dontAsk', 'default', 'accept_edits', 'acceptEdits', 'auto'],
      ...['bypass_permissions', 'bypassPermissions', 'yolo'],
    ],
    planAsk: { plan: 'plan', upTo: 'default', tool: 'ExitPlanMode' },
    defaultEnv: {},
    readback: 'none',
    inheritEnv: ['QODER_CONFIG_DIR'],
    configEnv: ['QODER_*'],
    notes: ['Qoder CLI 按自己的权限配置运行；Latch 尚未核对它的模式与读回'],
  },
  projectConfigPaths: ['.qoder', '.mcp.json'],
  usageScope: 'none',
  readSubagentCall: readTypedSubagentCall,
  // Over ACP it documents `/init`, `/memory`, `/about` and `/help` only.
  commands: {
    refused: [
      { names: ['permissions'], why: 'mode', instead: 'permission' },
      { names: ['add-dir'], why: 'folders', instead: 'folders' },
      { names: ['login', 'signin', 'logout', 'signout'], why: 'login', instead: 'account' },
      { names: ['plugins', 'plugin', 'marketplace', 'market'], why: 'extensions' },
      { names: ['remote-control', 'sites', 'feedback'], why: 'publish' },
      { names: ['settings', 'config', 'security-settings'], why: 'settings' },
      { names: ['security-scan', 'remote-env'], why: 'cloud' },
      { names: ['model', 'effort', 'context-window'], why: 'terminal', instead: 'model' },
      { names: ['plan'], why: 'terminal', instead: 'permission' },
      { names: ['new', 'clear'], why: 'terminal', instead: 'new-session' },
      { names: ['continue', 'resume'], why: 'terminal', instead: 'history' },
      { names: ['rename'], why: 'terminal', instead: 'rename' },
      { names: ['branch'], why: 'terminal', instead: 'fork' },
      { names: ['btw'], why: 'terminal', instead: 'ask' },
      { names: ['diff'], why: 'terminal', instead: 'changes' },
      { names: ['usage'], why: 'terminal', instead: 'usage' },
      { names: ['mcp'], why: 'terminal', instead: 'mcp' },
      { names: ['copy'], why: 'terminal', instead: 'copy' },
      {
        names: ['compact', 'context', 'goal', 'loop', 'quest', 'batch', 'review', 'rewind', 'hooks', 'agents', 'skills', 'upgrade'],
        why: 'terminal',
      },
    ],
  },
}
