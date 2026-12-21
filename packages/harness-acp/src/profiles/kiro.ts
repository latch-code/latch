import type { HarnessProfile } from './types.ts'

/**
 * Kiro CLI over ACP (`kiro-cli acp`). Configured from the official Kiro CLI ACP documentation; live handshake,
 * mode enforcement and turn token accounting have not been verified against a running binary yet.
 */
export const kiroProfile: HarnessProfile = {
  presetId: 'kiro',
  version: 1,
  catalogueRead: { when: 'request' },
  permission: {
    approvals: 'prompts',
    defaultEnv: {},
    readback: 'none',
    inheritEnv: ['KIRO_HOME'],
    configEnv: ['KIRO_*'],
    notes: ['Kiro 按自己的权限与工作区信任配置运行；Latch 尚未核对它的模式与读回'],
  },
  projectConfigPaths: ['.kiro', '.mcp.json'],
  usageScope: 'none',
}
