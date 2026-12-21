import type { HarnessProfile } from './types.ts'

/**
 * Kimi Code CLI over ACP (`kimi acp`). Configured from the official Kimi Code CLI documentation; live handshake,
 * mode enforcement and turn token accounting have not been verified against a running binary yet.
 */
export const kimiProfile: HarnessProfile = {
  presetId: 'kimi',
  version: 1,
  catalogueRead: { when: 'request' },
  permission: {
    approvals: 'prompts',
    defaultEnv: { KIMI_CODE_NO_AUTO_UPDATE: '1' },
    readback: 'none',
    inheritEnv: ['KIMI_CODE_HOME'],
    configEnv: ['KIMI_*'],
    notes: ['Kimi Code 按自己的权限配置运行；Latch 尚未核对它的模式与读回'],
  },
  projectConfigPaths: ['.kimi', '.kimi-code', '.agents/skills', '.mcp.json'],
  usageScope: 'none',
}
