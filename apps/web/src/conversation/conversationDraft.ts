import { codeContextStart } from '@latch-code/protocol'
import { api } from '../core/api.ts'

export const grantPath = (target: string) => 'tasks/' + encodeURIComponent(target) + '/conversation-references'

export function authorizeConversation(target: string, source: string, requestId: string, includeToolOutputs = false) {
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
