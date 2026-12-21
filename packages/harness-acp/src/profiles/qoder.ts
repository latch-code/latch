import type { HarnessProfile } from './types.ts'

/**
 * Qoder CLI over ACP (`qodercli --acp`). Configured from the official Qoder CLI documentation and ACP registry
 * metadata; live handshake, mode enforcement and turn token accounting have not been verified against a running binary yet.
 */
export const qoderProfile: HarnessProfile = {
  presetId: 'qoder',
  version: 1,
  catalogueRead: { when: 'request' },
  permission: {
    approvals: 'prompts',
    defaultEnv: {},
    readback: 'none',
    inheritEnv: ['QODER_CONFIG_DIR'],
    configEnv: ['QODER_*'],
    notes: ['Qoder CLI 按自己的权限配置运行；Latch 尚未核对它的模式与读回'],
  },
  projectConfigPaths: ['.qoder', '.mcp.json'],
  usageScope: 'none',
}
