import { codeContextStart, MAX_CONVERSATION_REFS } from '@latch-code/protocol'
import type { HostApi } from '../core/api.ts'
import { defineCopy } from '../core/i18n.ts'
import { promptChips } from '../composer/prompt-tokens.ts'

const COPY = defineCopy(
  {
    unsupported: '当前选择不支持引用会话，请选择项目、切换到支持引用的 Agent 或移除引用。',
    mixed: '首条消息不能同时包含会话引用和 Code 摘录，请移除其中一种。',
    unselected: '草稿含未授权的会话引用，请移除后用 @ 重新选择。',
  },
  {
    unsupported: 'Choose a project or a supported agent, or remove the conversation references.',
    mixed: 'Remove either the conversation reference or the Code excerpt from the first message.',
    unselected: 'Remove unrecognized conversation references and select them again with @.',
  },
)

export const conversationId = (token: string) => /^\[conversation-ref:([\da-f-]{36})\]/u.exec(token)?.[1]

/** Match what the editor shows. A quoted example, fenced snippet or source excerpt never grants access. */
export function firstMessageReferences(text: string, selected: ReadonlySet<string> | undefined) {
  if (!text.includes('[conversation-ref:')) return {}
  const ids = new Set<string>()
  for (const chip of promptChips(text, {})) {
    if (chip.kind !== 'conversation') continue
    const id = conversationId(text.slice(chip.start, chip.end))
    if (id) ids.add(id)
  }
  if (!ids.size) return {}
  if (!selected) return { blocked: COPY.unsupported }
  if (codeContextStart(text) !== undefined) return { blocked: COPY.mixed }
  if (ids.size > MAX_CONVERSATION_REFS || [...ids].some(id => !selected.has(id))) return { blocked: COPY.unselected }
  return { conversationRefIds: [...ids] }
}

export const grantPath = (target: string | null) =>
  target === null ? 'conversation-references' : 'tasks/' + encodeURIComponent(target) + '/conversation-references'

export function authorizeConversation(api: HostApi, target: string | null, source: string, requestId: string, includeToolOutputs = false) {
  return api<{ reference: string }>(grantPath(target), {
    method: 'POST',
    body: { requestId, source, history: 'all-settled', ...(includeToolOutputs ? { includeToolOutputs: true } : {}) },
  })
}

export const referenceMarker = (id: string) => '[conversation-ref:' + id + ']'

export function conversationToken(id: string, title: string) {
  // A source title is display text, never an additional reference or the end of this chip.
  const label = title
    .replace(/[\r\n\u0085\u2028\u2029]/gu, ' ')
    .replace(/(^|\s)\$(?=\S)/gu, '$1＄')
    .replaceAll('[conversation-ref:', '［conversation-ref:')
    .replaceAll(' · read_conversation_reference', ' · read conversation reference')
  return referenceMarker(id) + ' ' + label + ' · read_conversation_reference'
}

/** A Code excerpt belongs at the end, including when the last caret was inside it. */
export function dropPosition(text: string, caret: number) {
  const quote = codeContextStart(text)
  return quote === undefined || caret < quote ? caret : text.slice(0, quote).trimEnd().length
}

export function insertReference(text: string, from: number, to: number, token: string) {
  const before = text.slice(0, from)
  const after = text.slice(to)
  const left = before && !/\s$/u.test(before) ? ' ' : ''
  const right = codeContextStart(text) === to ? '\n\n' : /^\s/u.test(after) ? '' : ' '
  return left + token + right
}
