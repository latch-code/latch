import type { HarnessProfile } from './types.ts'

/**
 * Factory Droid CLI over ACP (`droid exec --output-format acp`). Configured from the official Factory CLI documentation
 * and ACP registry metadata; live handshake, mode enforcement and turn token accounting have not been verified against a
 * running binary yet.
 */
export const droidProfile: HarnessProfile = {
  presetId: 'droid',
  version: 1,
  catalogueRead: { when: 'request' },
  permission: {
    approvals: 'prompts',
    // Keeps the CLI binary stable while Latch runs a session (as published in the ACP registry).
    defaultEnv: { DROID_DISABLE_AUTO_UPDATE: 'true', FACTORY_DROID_AUTO_UPDATE_ENABLED: 'false' },
    readback: 'none',
    inheritEnv: ['FACTORY_HOME_OVERRIDE'],
    configEnv: ['FACTORY_*', 'DROID_*'],
    notes: ['Factory Droid 按自己的自治档位与配置运行；Latch 尚未核对它的模式与读回'],
  },
  projectConfigPaths: ['.factory', '.mcp.json'],
  usageScope: 'none',
}
