import { exitLine, withToolResult } from './tool-results.ts'
import type { HarnessProfile } from './types.ts'

/**
 * Auggie CLI over ACP (`auggie --acp`). Configured from its documentation and ACP registry metadata; nothing here has been
 * checked against a running program.
 */
export const auggieProfile: HarnessProfile = {
  presetId: 'auggie',
  version: 1,
  catalogueRead: { when: 'request' },
  permission: {
    // Without a rule of the person's it is not known to ask over ACP, and its documentation has rules that ask deny there.
    approvals: 'none',
    // Disables background self-updates during a managed ACP session (official CLI docs and ACP registry).
    defaultEnv: { AUGMENT_DISABLE_AUTO_UPDATE: '1' },
    readback: 'none',
    inheritEnv: ['AUGMENT_CACHE_DIR'],
    configEnv: ['AUGMENT_*'],
    notes: [
      '除非你的 Auggie 规则另有规定，工具不会先询问',
      'Auggie 可能不加载 Latch 交给它的 MCP 服务器，Latch 的工具因此可能不可用',
      'Auggie 按自己的工具权限配置运行；Latch 尚未核对它的模式与读回',
    ],
  },
  projectConfigPaths: ['.augment', '.augment-guidelines', '.mcp.json'],
  usageScope: 'none',
  // A failed command's output ends with its exit code. Not in its documentation.
  normalizeUpdate: withToolResult(exitLine(/^Command exited with code (-?\d+)$/u)),
  commands: {
    refused: [
      { names: ['permissions'], why: 'mode' },
      { names: ['login', 'logout'], why: 'login', instead: 'account' },
      { names: ['plugins'], why: 'extensions' },
      { names: ['settings', 'scoped-models'], why: 'settings' },
      { names: ['worktree'], why: 'folders', instead: 'folders' },
      { names: ['cloud', 'feedback'], why: 'publish' },
    ],
  },
}
