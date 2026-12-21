import type { HarnessProfile } from './types.ts'

/**
 * Kilo CLI over ACP (`kilo acp`). Configured from the official Kilo repository and ACP registry metadata; live
 * handshake, mode enforcement and turn token accounting have not been verified against a running binary yet.
 */
export const kiloProfile: HarnessProfile = {
  presetId: 'kilo',
  version: 1,
  catalogueRead: { when: 'request' },
  permission: {
    approvals: 'prompts',
    defaultEnv: {},
    readback: 'none',
    inheritEnv: ['XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_STATE_HOME', 'XDG_CACHE_HOME'],
    configEnv: ['KILO_*', 'OPENCODE_*', 'XDG_*'],
    notes: ['Kilo 按自己的权限配置运行；Latch 尚未核对它的模式与读回'],
  },
  projectConfigPaths: ['kilo.json', 'kilo.jsonc', '.kilo', '.kilocode', 'opencode.json', 'opencode.jsonc', '.opencode'],
  usageScope: 'none',
}
