import { kiroDialect } from '../wires/dialects/kiro.ts'
import { isRecord } from '../wires/process.ts'
import type { HarnessProfile } from './types.ts'

/**
 * Kiro CLI over ACP (`kiro-cli acp`). Everything here comes from its documentation; nothing has been checked against a
 * running program.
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
    notes: [
      'Kiro 按自己的权限与工作区信任配置运行；Latch 尚未核对它的模式与读回',
      '「模式」选的是 Kiro 的 Agent，不是权限档位',
      'Kiro 的第三版引擎启动时会升级你的旧 Agent 配置，可在它的设置里关闭 chat.enableAutoAgentUpgrade',
    ],
  },
  projectConfigPaths: ['.kiro', '.mcp.json'],
  usageScope: 'none',
  dialect: kiroDialect,
  // Every error of its model service has ACP's code for a missing login; `errorType` tells which is one.
  notSignedIn: ({ data }) =>
    isRecord(data) && (data.errorType !== undefined || data.retryErrorType !== undefined)
      ? data.errorType === 'ModelRegistryUnauthenticatedError'
      : undefined,
  commands: {
    refused: [
      { names: ['permissions', 'autonomous', 'sandbox', 'acceptall'], why: 'mode' },
      { names: ['tools'], why: 'mode', only: ['trust', 'trust-all'] },
      { names: ['mcp'], why: 'login', only: ['auth', 'logout'] },
      { names: ['issue', 'feedback'], why: 'publish' },
      { names: ['settings', 'upgrade-agent'], why: 'settings' },
      // Its third version runs a command by a request of its own or in its terminal, never from a prompt.
      { names: ['model', 'effort'], why: 'terminal', instead: 'model' },
      { names: ['clear'], why: 'terminal', instead: 'new-session' },
      { names: ['chat', 'sessions'], why: 'terminal', instead: 'history' },
      { names: ['usage'], why: 'terminal', instead: 'usage' },
      { names: ['mcp'], why: 'terminal', instead: 'mcp' },
      { names: ['rewind'], why: 'terminal', instead: 'fork' },
      { names: ['copy'], why: 'terminal', instead: 'copy' },
      { names: ['agent', 'context', 'goal', 'workflow', 'plan', 'spec', 'knowledge', 'hooks', 'tools'], why: 'terminal' },
    ],
  },
}
