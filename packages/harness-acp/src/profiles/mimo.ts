import type { HarnessProfile } from './types.ts'

/**
 * MiMo Code CLI over ACP (`mimo acp`). Configured from the official MiMo Code repository; live handshake,
 * mode enforcement and turn token accounting have not been verified against a running binary yet.
 */
export const mimoProfile: HarnessProfile = {
  presetId: 'mimo',
  version: 1,
  catalogueRead: { when: 'request' },
  permission: {
    approvals: 'prompts',
    defaultEnv: {},
    readback: 'none',
    inheritEnv: ['MIMOCODE_HOME', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_STATE_HOME', 'XDG_CACHE_HOME'],
    configEnv: ['MIMOCODE_*', 'MIMO_*', 'XDG_*'],
    notes: ['MiMo Code 按自己的权限配置运行；Latch 尚未核对它的模式与读回'],
  },
  projectConfigPaths: ['mimocode.json', 'mimocode.jsonc', '.mimocode'],
  usageScope: 'none',
}
