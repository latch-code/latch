import { readKimiSubagentCall } from './long-tail-subagents.ts'
import { exitLine, itemText, planInRequest, withToolResult } from './tool-results.ts'
import { isRecord } from '../wires/process.ts'
import type { HarnessProfile } from './types.ts'

const readResult = withToolResult(exitLine(/^Command failed with exit code: (-?\d+)\.$/u))

/**
 * Kimi Code CLI over ACP (`kimi acp`). Its approvals and commands were read in its source, the rest in its documentation;
 * nothing here has been checked against a running program.
 */
export const kimiProfile: HarnessProfile = {
  presetId: 'kimi',
  version: 1,
  catalogueRead: { when: 'request' },
  permission: {
    // In a Git repository its own default (`manual`) lets edits inside the folder through and asks for commands.
    approvals: 'none',
    modeLadder: ['plan', 'default', 'yolo', 'auto'],
    // One plan, or a choice of several. It goes back to the mode before the plan, and to `default` from one Latch set.
    modeAnswers: ['plan_approve', 'plan_opt_*'].map(optionId => ({ optionId, mode: 'default', returns: true })),
    // Ends the plan by a rejection, which needs no right to and waits for no audit entry.
    hiddenOptionIds: ['plan_reject_and_exit'],
    defaultEnv: { KIMI_CODE_NO_AUTO_UPDATE: '1' },
    readback: 'none',
    inheritEnv: ['KIMI_CODE_HOME'],
    configEnv: ['KIMI_*'],
    notes: ['在 Git 仓库里改文件不会询问，运行命令会询问', '沿用你在 Kimi Code 里设置的默认权限模式；Latch 尚未核对它的模式与读回'],
  },
  // Of the other folders it loads skills only.
  folders: { via: 'acp', configPaths: ['.kimi-code', '.agents/skills'] },
  projectConfigPaths: ['.kimi', '.kimi-code', '.agents/skills', '.mcp.json'],
  usageScope: 'none',
  readSubagentCall: readKimiSubagentCall,
  // Until a call ends its text is its arguments as the model writes them, never output. Not in its documentation.
  normalizeUpdate(update) {
    const running = update.status === 'pending' || update.status === 'in_progress'
    if (!running || !Array.isArray(update.content)) return readResult(update)
    return { ...update, content: update.content.filter(item => itemText(item) === undefined) }
  },
  readAskDetails: planInRequest('ExitPlanMode'),
  promptBusy: ({ code, data }) => code === -32600 && isRecord(data) && data.code === 'turn.agent_busy',
  // Opening a session is refused without a login or a key it can use.
  sessionAuth: true,
  // It answers a command it does not have by itself, so none of these reaches the model; the control says what to use.
  commands: {
    refused: [
      { names: ['yolo', 'yes', 'auto', 'permission', 'plan'], why: 'terminal', instead: 'permission' },
      { names: ['model', 'secondary-model', 'subagent-model', 'effort', 'thinking'], why: 'terminal', instead: 'model' },
      { names: ['login', 'logout', 'disconnect', 'provider', 'providers'], why: 'terminal', instead: 'account' },
      { names: ['new', 'clear'], why: 'terminal', instead: 'new-session' },
      { names: ['sessions', 'resume'], why: 'terminal', instead: 'history' },
      { names: ['title', 'rename'], why: 'terminal', instead: 'rename' },
      { names: ['add-dir'], why: 'terminal', instead: 'folders' },
      { names: ['fork'], why: 'terminal', instead: 'fork' },
      { names: ['btw'], why: 'terminal', instead: 'ask' },
      { names: ['copy'], why: 'terminal', instead: 'copy' },
    ],
  },
}
