import { readDroidSubagentCall } from './long-tail-subagents.ts'
import { exitLine, planInRequest, withToolResult } from './tool-results.ts'
import type { HarnessProfile } from './types.ts'

/**
 * Factory Droid CLI over ACP (`droid exec --output-format acp`). Configured from its documentation and ACP registry
 * metadata; nothing here has been checked against a running program.
 */
export const droidProfile: HarnessProfile = {
  presetId: 'droid',
  version: 1,
  catalogueRead: { when: 'request' },
  permission: {
    // It is reported to begin at Auto (Medium), which edits, installs, commits and pushes unasked; unconfirmed.
    approvals: 'none',
    modeLadder: ['spec', 'normal', 'auto-low', 'auto-medium', 'auto-high'],
    planAsk: { plan: 'spec', upTo: 'normal', tool: 'ExitSpecMode' },
    // Keeps the CLI binary stable while Latch runs a session (as published in the ACP registry).
    defaultEnv: { DROID_DISABLE_AUTO_UPDATE: 'true', FACTORY_DROID_AUTO_UPDATE_ENABLED: 'false' },
    readback: 'none',
    inheritEnv: ['FACTORY_HOME_OVERRIDE'],
    configEnv: ['FACTORY_*', 'DROID_*'],
    notes: [
      '可能从 Auto (Medium) 开始：改文件、安装依赖和推送都不会先询问',
      'Factory Droid 默认把会话同步到 Factory 网页，可在它的设置里关闭 cloudSessionSync',
      'Factory Droid 按自己的自治档位与配置运行；Latch 尚未核对它的模式与读回',
    ],
  },
  projectConfigPaths: ['.factory', '.mcp.json'],
  usageScope: 'none',
  readSubagentCall: readDroidSubagentCall,
  readAskDetails: planInRequest('ExitSpecMode'),
  // A command's output ends with its exit code, whatever the call's status. Not in its documentation.
  normalizeUpdate: withToolResult(exitLine(/^\[Process exited with code (-?\d+)\]$/u)),
  // The commands it lists over ACP are skills; the rest are its terminal's.
  commands: {
    refused: [
      { names: ['share', 'bug', 'install-slack-app', 'automations'], why: 'publish' },
      { names: ['cwd', 'cd'], why: 'folders', instead: 'folders' },
      { names: ['login', 'logout'], why: 'login', instead: 'account' },
      { names: ['plugins'], why: 'extensions' },
      { names: ['settings', 'limits', 'statusline'], why: 'settings' },
      { names: ['model', 'fast'], why: 'terminal', instead: 'model' },
      { names: ['new', 'clear'], why: 'terminal', instead: 'new-session' },
      { names: ['sessions'], why: 'terminal', instead: 'history' },
      { names: ['rename'], why: 'terminal', instead: 'rename' },
      { names: ['fork'], why: 'terminal', instead: 'fork' },
      { names: ['btw'], why: 'terminal', instead: 'ask' },
      { names: ['cost', 'billing'], why: 'terminal', instead: 'usage' },
      { names: ['mcp'], why: 'terminal', instead: 'mcp' },
      { names: ['copy'], why: 'terminal', instead: 'copy' },
      {
        names: ['compress', 'context', 'loop', 'missions', 'archive', 'rewind-conversation', 'droids', 'hooks', 'skills'],
        why: 'terminal',
      },
    ],
  },
}
