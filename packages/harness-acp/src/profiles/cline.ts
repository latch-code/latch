import type { HarnessProfile } from './types.ts'

/**
 * Cline CLI over ACP (`cline --acp`). Configured from the official Cline CLI documentation; live handshake,
 * mode enforcement and turn token accounting have not been verified against a running binary yet.
 */
export const clineProfile: HarnessProfile = {
  presetId: 'cline',
  version: 1,
  catalogueRead: { when: 'request' },
  permission: {
    approvals: 'prompts',
    defaultEnv: {},
    readback: 'none',
    inheritEnv: ['CLINE_DIR', 'CLINE_DATA_DIR'],
    configEnv: ['CLINE_*'],
    notes: ['Cline 按自己的权限配置运行；Latch 尚未核对它的模式与读回'],
  },
  projectConfigPaths: ['.cline', '.clinerules', '.mcp.json'],
  usageScope: 'none',
}
