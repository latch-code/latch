import type { HarnessProfile } from './types.ts'

/**
 * CodeBuddy Code CLI over ACP (`codebuddy --acp`). Configured from the official CodeBuddy CLI documentation and ACP
 * registry metadata; live handshake, mode enforcement and turn token accounting have not been verified against a running
 * binary yet.
 */
export const codebuddyProfile: HarnessProfile = {
  presetId: 'codebuddy',
  version: 1,
  catalogueRead: { when: 'request' },
  permission: {
    approvals: 'prompts',
    defaultEnv: {},
    readback: 'none',
    inheritEnv: ['CODEBUDDY_CONFIG_DIR'],
    configEnv: ['CODEBUDDY_*'],
    notes: ['CodeBuddy 按自己的权限配置运行；Latch 尚未核对它的模式与读回'],
  },
  projectConfigPaths: ['.codebuddy', 'CODEBUDDY.md', 'CODEBUDDY.local.md', '.mcp.json'],
  usageScope: 'none',
}
