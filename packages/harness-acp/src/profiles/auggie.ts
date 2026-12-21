import type { HarnessProfile } from './types.ts'

/**
 * Auggie CLI over ACP (`auggie --acp`). Configured from the official Augment Code CLI documentation and ACP registry
 * metadata; live handshake, mode enforcement and turn token accounting have not been verified against a running binary yet.
 */
export const auggieProfile: HarnessProfile = {
  presetId: 'auggie',
  version: 1,
  catalogueRead: { when: 'request' },
  permission: {
    approvals: 'prompts',
    // Disables background self-updates during a managed ACP session (official CLI docs and ACP registry).
    defaultEnv: { AUGMENT_DISABLE_AUTO_UPDATE: '1' },
    readback: 'none',
    inheritEnv: ['AUGMENT_CACHE_DIR'],
    configEnv: ['AUGMENT_*'],
    notes: ['Auggie 按自己的工具权限配置运行；Latch 尚未核对它的模式与读回'],
  },
  projectConfigPaths: ['.augment', '.augment-guidelines', '.mcp.json'],
  usageScope: 'none',
}
