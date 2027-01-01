import { codebuddyDialect } from '../wires/dialects/codebuddy.ts'
import { isRecord } from '../wires/process.ts'
import { readTypedSubagentCall } from './long-tail-subagents.ts'
import type { HarnessProfile } from './types.ts'

/**
 * CodeBuddy Code CLI over ACP (`codebuddy --acp`). Configured from its documentation and ACP registry metadata; nothing here
 * has been checked against a running program.
 */
export const codebuddyProfile: HarnessProfile = {
  presetId: 'codebuddy',
  version: 1,
  catalogueRead: { when: 'request' },
  permission: {
    approvals: 'prompts',
    // Its documentation: `dontAsk` denies what would be asked, and `fullAccess`, which a client sets, asks for nothing.
    modeLadder: ['plan', 'dontAsk', 'default', 'acceptEdits', 'auto', 'bypassPermissions', 'fullAccess'],
    planAsk: { plan: 'plan', upTo: 'default', tool: 'ExitPlanMode' },
    defaultEnv: {},
    readback: 'none',
    inheritEnv: ['CODEBUDDY_CONFIG_DIR'],
    configEnv: ['CODEBUDDY_*'],
    notes: [
      'CodeBuddy 的 Artifact 工具可以把文件发布成公开链接，环境变量 CODEBUDDY_ARTIFACT_ENABLED=0 可关闭',
      'CodeBuddy 按自己的权限配置运行；Latch 尚未核对它的模式与读回',
    ],
  },
  projectConfigPaths: ['.codebuddy', 'CODEBUDDY.md', 'CODEBUDDY.local.md', '.mcp.json'],
  usageScope: 'none',
  readSubagentCall: readTypedSubagentCall,
  dialect: codebuddyDialect,
  // A call's title is what it is given, and a mark names its tool. While it is written, each update has the newest piece of
  // its arguments as text. A command that failed ends as `completed`. None of it is in the documentation.
  normalizeUpdate(update) {
    if (update.sessionUpdate !== 'tool_call' && update.sessionUpdate !== 'tool_call_update') return update
    const meta = isRecord(update._meta) ? update._meta : {}
    const [name, raw] = [meta['codebuddy.ai/toolName'], meta['codebuddy.ai/rawResponse']]
    const failed = update.status === 'completed' && isRecord(raw) && Number.isInteger(raw.exitCode) && raw.exitCode !== 0
    const { content: _written, ...rest } = update
    return {
      ...(update.status === undefined && update.rawOutput === undefined ? rest : update),
      ...(typeof name === 'string' && name ? { name } : {}),
      ...(failed ? { status: 'failed' } : {}),
    }
  },
  // Its request to go on with a plan has the plan beside the call. What each of its options allows is not known, so they
  // keep their own words. The marks are not in the documentation.
  readAskDetails({ _meta: meta }) {
    if (!isRecord(meta) || typeof meta['codebuddy.ai/plan'] !== 'string' || !meta['codebuddy.ai/plan'].trim()) return undefined
    const path = meta['codebuddy.ai/planFilePath']
    return { plan: meta['codebuddy.ai/plan'], ...(typeof path === 'string' && path ? { planFilePath: path } : {}) }
  },
  commands: {
    clears: ['clear', 'new'],
    refused: [
      { names: ['permissions', 'sandbox'], why: 'mode', instead: 'permission' },
      { names: ['fork', 'branch'], why: 'session', instead: 'fork' },
      { names: ['resume'], why: 'session', instead: 'history' },
      { names: ['login', 'logout'], why: 'login', instead: 'account' },
      { names: ['add-dir'], why: 'folders', instead: 'folders' },
      { names: ['feedback'], why: 'publish' },
      { names: ['code-review'], why: 'publish', anywhere: ['--comment'] },
      { names: ['plugin'], why: 'extensions' },
      { names: ['config'], why: 'settings' },
      { names: ['theme', 'stats', 'rewind'], why: 'terminal' },
    ],
  },
}
