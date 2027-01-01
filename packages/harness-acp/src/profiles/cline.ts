import { clineDialect } from '../wires/dialects/cline.ts'
import { isRecord } from '../wires/process.ts'
import { readClineSubagentCall } from './long-tail-subagents.ts'
import { withToolResult, type ReadToolResult } from './tool-results.ts'
import type { HarnessProfile } from './types.ts'

function jsonLine(line: string): unknown {
  try {
    return JSON.parse(line)
  } catch {
    return undefined
  }
}

/**
 * Each of its tools runs a batch and ends as `completed`, with an entry for what every item said and whether it went
 * well. An opened session has the same entries again, as one line of JSON each.
 */
const readToolResult: ReadToolResult = raw => {
  const all = typeof raw === 'string' ? raw.split('\n').map(jsonLine) : Array.isArray(raw) ? raw : [raw]
  const entries = all.filter(isRecord).filter(entry => typeof entry.result === 'string')
  if (!entries.length || entries.length < all.length) return undefined
  return {
    failed: entries.some(entry => entry.success === false),
    text: entries.map(entry => entry.result || (typeof entry.error === 'string' ? entry.error : '')).join('\n'),
  }
}

/**
 * Cline CLI over ACP (`cline --acp`). Its approvals, options and commands were read in its source; nothing here has been
 * checked against a running program.
 */
export const clineProfile: HarnessProfile = {
  presetId: 'cline',
  version: 1,
  dialect: clineDialect,
  catalogueRead: { when: 'request' },
  permission: {
    approvals: 'prompts',
    defaultEnv: {},
    readback: 'none',
    inheritEnv: ['CLINE_DIR', 'CLINE_DATA_DIR'],
    configEnv: ['CLINE_*'],
    notes: [
      'Cline 按自己的权限配置运行；Latch 尚未核对它的模式与读回',
      '会话里的 organization 会改整个 Cline 账号的计费组织，auto_approve 会关掉全部询问，Latch 不显示这两项',
    ],
  },
  projectConfigPaths: ['.cline', '.clinerules', '.mcp.json'],
  usageScope: 'none',
  readSubagentCall: readClineSubagentCall,
  normalizeUpdate: withToolResult(readToolResult),
  sessionAuth: true,
  noImages: true,
  // It opens a session again in `act` and on the default provider and model, and builds it again for another mode or provider.
  resumeResetsOptions: true,
  betweenTurns: ['mode', 'provider'],
  // One turns every approval off, the other moves the whole account to another organisation's bill.
  hiddenConfig: ['auto_approve', 'organization'],
  // Over ACP it lists no commands and passes everything to its model as words, by which a skill's name still works.
  commands: {
    builtinOnly: true,
    refused: [
      { names: ['model'], why: 'terminal', instead: 'model' },
      { names: ['account'], why: 'terminal', instead: 'account' },
      { names: ['clear'], why: 'terminal', instead: 'new-session' },
      { names: ['history'], why: 'terminal', instead: 'history' },
      { names: ['fork'], why: 'terminal', instead: 'fork' },
      { names: ['settings', 'config', 'theme', 'mcp', 'plugins', 'compact', 'skills', 'undo', 'help', 'quit', 'team'], why: 'terminal' },
    ],
  },
}
