import { readVibeSubagentCall } from './long-tail-subagents.ts'
import type { HarnessProfile } from './types.ts'

/**
 * Mistral Vibe over ACP (`vibe-acp`). Its approvals, commands and token counts were read in its source; nothing here has
 * been checked against a running program.
 */
export const mistralVibeProfile: HarnessProfile = {
  presetId: 'mistral-vibe',
  version: 1,
  catalogueRead: { when: 'request' },
  permission: {
    // Its approval policy begins at `accept-edits`: edits in the folder go through, commands are asked about.
    approvals: 'none',
    // Policies of the person's own may stand beside these, and count as wider than any of them.
    modeLadder: ['ask', 'accept-edits', 'smart-approve', 'auto-approve'],
    defaultEnv: {},
    readback: 'none',
    inheritEnv: ['VIBE_HOME'],
    configEnv: ['VIBE_*'],
    notes: ['默认改文件不会询问，运行命令会询问', 'Mistral Vibe 按自己的权限配置运行；Latch 尚未核对它的模式与读回'],
  },
  projectConfigPaths: ['.vibe', '.mcp.json'],
  usageScope: 'turn',
  readSubagentCall: readVibeSubagentCall,
  commands: {
    ignoreCase: true,
    // Listed over ACP, where nothing runs them.
    hidden: ['leanstall', 'unleanstall', 'teleport'],
    refused: [
      { names: ['proxy-setup'], why: 'settings' },
      { names: ['mcp'], why: 'login', only: ['login', 'logout'], instead: 'account' },
      { names: ['model', 'thinking', 'effort'], why: 'terminal', instead: 'model' },
      { names: ['login', 'logout', 'org', 'workspace', 'whoami'], why: 'terminal', instead: 'account' },
      { names: ['clear', 'new'], why: 'terminal', instead: 'new-session' },
      { names: ['resume', 'continue', 'sessions'], why: 'terminal', instead: 'history' },
      { names: ['rename'], why: 'terminal', instead: 'rename' },
      { names: ['branch', 'fork', 'rewind'], why: 'terminal', instead: 'fork' },
      { names: ['cd'], why: 'terminal', instead: 'folders' },
      { names: ['btw'], why: 'terminal', instead: 'ask' },
      { names: ['connectors'], why: 'terminal', instead: 'mcp' },
      { names: ['copy'], why: 'terminal', instead: 'copy' },
      { names: ['config', 'context', 'goal', 'loop', 'agent', 'hooks', 'plugins', 'skills', 'status', 'trusted-folders'], why: 'terminal' },
    ],
  },
}
