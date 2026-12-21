import type { HarnessProfile } from './types.ts'

/**
 * OMP (`omp acp`). Configured from the official oh-my-pi repository; live handshake, mode enforcement and turn token
 * accounting have not been verified against a running binary yet.
 */
export const ompProfile: HarnessProfile = {
  presetId: 'omp',
  version: 1,
  catalogueRead: { when: 'request' },
  permission: {
    approvals: 'prompts',
    defaultEnv: {},
    readback: 'none',
    inheritEnv: ['PI_CODING_AGENT_DIR'],
    configEnv: ['PI_*', 'OMP_*'],
    notes: ['OMP 按自己的配置与权限规则运行；Latch 尚未核对它的模式与读回'],
  },
  projectConfigPaths: ['.omp', '.pi', '.mcp.json'],
  usageScope: 'none',
}
