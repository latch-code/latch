import type { HarnessProfile } from './types.ts'

/**
 * Mistral Vibe over ACP (`vibe-acp`). Configured from the official Mistral Vibe repository and ACP registry metadata;
 * live handshake, mode enforcement and turn token accounting have not been verified against a running binary yet.
 */
export const mistralVibeProfile: HarnessProfile = {
  presetId: 'mistral-vibe',
  version: 1,
  catalogueRead: { when: 'request' },
  permission: {
    approvals: 'prompts',
    defaultEnv: {},
    readback: 'none',
    inheritEnv: ['VIBE_HOME'],
    configEnv: ['VIBE_*'],
    notes: ['Mistral Vibe 按自己的权限配置运行；Latch 尚未核对它的模式与读回'],
  },
  projectConfigPaths: ['.vibe', '.mcp.json'],
  usageScope: 'none',
}
