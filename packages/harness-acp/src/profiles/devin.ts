import type { HarnessProfile } from './types.ts'

/**
 * Devin CLI over ACP (`devin acp`). Configured from the official Devin CLI documentation and ACP registry metadata;
 * live handshake, mode enforcement and turn token accounting have not been verified against a running binary yet.
 */
export const devinProfile: HarnessProfile = {
  presetId: 'devin',
  version: 1,
  catalogueRead: { when: 'request' },
  permission: {
    approvals: 'prompts',
    defaultEnv: {},
    readback: 'none',
    configEnv: ['DEVIN_*'],
    notes: ['Devin 按自己的权限配置运行；Latch 尚未核对它的模式与读回'],
  },
  projectConfigPaths: ['.devin', '.mcp.json'],
  usageScope: 'none',
}
