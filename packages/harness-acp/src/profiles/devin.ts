import { isRecord } from '../wires/process.ts'
import { readDevinChild, readDevinChildEnd, readDevinSubagentCall } from './long-tail-subagents.ts'
import type { HarnessProfile } from './types.ts'

/**
 * Devin CLI over ACP (`devin acp`). Configured from its documentation and ACP registry metadata; nothing here has been
 * checked against a running program.
 */
export const devinProfile: HarnessProfile = {
  presetId: 'devin',
  version: 1,
  catalogueRead: { when: 'request' },
  permission: {
    // Its default (Code, called Normal in its terminal) edits files in the workspace unasked where its organization allows.
    approvals: 'none',
    modeLadder: ['ask', 'plan', 'normal', 'code', 'accept-edits', 'smart', 'bypass'],
    // Its answers to a plan say that it goes on with accepting edits.
    planAsk: { plan: 'plan', upTo: 'accept-edits', option: 'plan_bypass' },
    defaultEnv: {},
    // An answer to a plan that goes on with every action approved, though it says it allows once.
    hiddenOptionIds: ['plan_bypass'],
    readback: 'none',
    configEnv: ['DEVIN_*'],
    notes: ['在工作区里改文件可能不会询问，运行命令会询问', 'Devin 按自己的权限配置运行；Latch 尚未核对它的模式与读回'],
  },
  projectConfigPaths: ['.devin', '.mcp.json'],
  usageScope: 'none',
  readSubagentCall: readDevinSubagentCall,
  readProjectedChild: readDevinChild,
  readChildEnd: readDevinChildEnd,
  // Marks name a call's tool, whose title may say only 「Tool」, and the message a chunk is of. Neither is in its documentation.
  normalizeUpdate(update) {
    const { 'cognition.ai/inferenceToolName': name, 'cognition.ai/streamingMessageId': messageId } = isRecord(update._meta)
      ? update._meta
      : {}
    if (update.sessionUpdate.startsWith('tool_call')) return typeof name === 'string' && name ? { ...update, name } : update
    return typeof messageId === 'string' && messageId && update.sessionUpdate.endsWith('_chunk') ? { ...update, messageId } : update
  },
  // Its question tool promises its model an answer in the person's own words, which it reads as the field's value. The
  // forms of its cloud setup ask for the secrets of a project. Neither mark is in its documentation.
  readForm: meta =>
    Object.keys(meta).some(key => key.startsWith('cognition.ai/cloudSetup'))
      ? 'secret'
      : meta['cognition.ai/allowOther'] === true
        ? 'own-words'
        : undefined,
  // `/ask` changes the mode too, for its one question. Whether any of them reports it is not known.
  commands: {
    refused: [
      {
        names: [
          'mode',
          'normal',
          'code',
          'accept-edits',
          'smart',
          'plan',
          'ask',
          'bypass',
          'bypass-permissions',
          'yolo',
          'dangerous',
          'autonomous',
        ],
        why: 'mode',
        instead: 'permission',
      },
      { names: ['login', 'logout', 'org'], why: 'login', instead: 'account' },
      { names: ['add-dir', 'undo-add-dir', 'remove-dir'], why: 'folders', instead: 'folders' },
      { names: ['bug', 'feedback', 'share'], why: 'publish' },
      { names: ['cloud', 'handoff', 'cloud-setup'], why: 'cloud' },
      { names: ['rm-session'], why: 'session', instead: 'delete' },
      { names: ['config'], why: 'settings' },
      { names: ['update'], why: 'program' },
      { names: ['model', 'fusion'], why: 'terminal', instead: 'model' },
      { names: ['clear', 'new'], why: 'terminal', instead: 'new-session' },
      { names: ['continue', 'resume', 'ls', 'list-sessions'], why: 'terminal', instead: 'history' },
      { names: ['rename', 'title', 'rename-session'], why: 'terminal', instead: 'rename' },
      { names: ['fork'], why: 'terminal', instead: 'fork' },
      { names: ['usage'], why: 'terminal', instead: 'usage' },
      { names: ['copy'], why: 'terminal', instead: 'copy' },
      { names: ['steps', 'revert', 'recap', 'export', 'hooks', 'upgrade'], why: 'terminal' },
    ],
  },
}
