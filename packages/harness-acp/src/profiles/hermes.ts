import type { HarnessProfile } from './types.ts'

/**
 * Hermes Agent over ACP (`hermes acp`). Configured from the official Hermes Agent repository; live handshake,
 * mode enforcement and turn token accounting have not been verified against a running binary yet.
 */
export const hermesProfile: HarnessProfile = {
  presetId: 'hermes',
  version: 1,
  catalogueRead: { when: 'request' },
  permission: {
    approvals: 'prompts',
    defaultEnv: {},
    readback: 'none',
    inheritEnv: ['HERMES_HOME'],
    configEnv: ['HERMES_*'],
    notes: ['Hermes 按自己的配置与权限规则运行；Latch 尚未核对它的模式与读回'],
  },
  projectConfigPaths: ['.hermes', '.agents/skills', '.mcp.json'],
  usageScope: 'none',
}
