import { readOmpSubagentCall } from './long-tail-subagents.ts'
import { isRecord } from '../wires/process.ts'
import type { HarnessProfile } from './types.ts'

/**
 * OMP (`omp acp`). Its approvals, commands and token counts were read in its source; nothing here has been checked against
 * a running program.
 */
export const ompProfile: HarnessProfile = {
  presetId: 'omp',
  version: 1,
  catalogueRead: { when: 'request' },
  permission: {
    // Its approval mode begins at `yolo`. Over ACP it still asks for commands, deletes and moves; edits go through.
    approvals: 'none',
    modeLadder: ['plan', 'default'],
    planForm: { plan: 'plan', message: 'Approve plan "', choices: ['Approve and execute', 'Refine plan'], mode: 'default' },
    defaultEnv: {},
    readback: 'none',
    inheritEnv: ['PI_CODING_AGENT_DIR'],
    configEnv: ['PI_*', 'OMP_*'],
    notes: ['默认改文件不会询问', 'OMP 按自己的配置与权限规则运行；Latch 尚未核对它的模式与读回'],
  },
  projectConfigPaths: ['.omp', '.pi', '.mcp.json'],
  usageScope: 'turn',
  inputExcludesCache: true,
  readSubagentCall: readOmpSubagentCall,
  promptBusy: ({ code, data }) => code === -32003 && isRecord(data) && data.reason === 'session_busy',
  commands: {
    separators: ':',
    renames: ['rename'],
    refused: [
      { names: ['computer'], why: 'mode' },
      // Runs the tool calls a model writes as text, injected ones included, and remembers it for the model.
      { names: ['text-tools'], why: 'mode', only: ['on'] },
      { names: ['move', 'cd', 'wt', 'worktree', 'add-dir', 'remove-dir'], why: 'folders', instead: 'folders' },
      { names: ['session'], why: 'session', only: ['delete'], instead: 'delete' },
      // Which of the stored accounts the session runs on.
      { names: ['session'], why: 'login', only: ['pin', 'unpin'], instead: 'account' },
      { names: ['mcp'], why: 'extensions', instead: 'mcp' },
      { names: ['marketplace', 'plugins', 'plugin'], why: 'extensions' },
      { names: ['share'], why: 'publish' },
      // Its page of the sessions, on an address other computers may reach.
      { names: ['stats'], why: 'publish', anywhere: ['--host'] },
      { names: ['ssh', 'browser'], why: 'settings' },
      { names: ['modelpreset'], why: 'settings', except: ['', 'list'], instead: 'model' },
      { names: ['login', 'logout', 'setup', 'providers'], why: 'terminal', instead: 'account' },
      { names: ['new', 'clear'], why: 'terminal', instead: 'new-session' },
      { names: ['resume'], why: 'terminal', instead: 'history' },
      { names: ['delete'], why: 'terminal', instead: 'delete' },
      { names: ['fork', 'branch', 'rewind', 'tree'], why: 'terminal', instead: 'fork' },
      { names: ['btw'], why: 'terminal', instead: 'ask' },
      { names: ['copy'], why: 'terminal', instead: 'copy' },
      { names: ['goal', 'guided-goal', 'loop', 'settings', 'agents', 'skills', 'collab', 'join', 'restart'], why: 'terminal' },
    ],
  },
}
