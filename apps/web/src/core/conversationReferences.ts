import { codeContextStart, MAX_CONVERSATION_REFS } from '@latch-code/protocol'

export function isConversationRefIds(value: unknown): value is string[] {
  return (
    Array.isArray(value)
    && value.length > 0
    && value.length <= MAX_CONVERSATION_REFS
    && value.every(id => typeof id === 'string' && /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/u.test(id))
    && new Set(value).size === value.length
  )
}

export const conversationTokens = (text: string) =>
  text.matchAll(/\[conversation-ref:([\da-f-]{36})\] ([^\n]{1,500}?) · read_conversation_reference/gu)

/** A pasted token looks like a chip but is never proof of a selection. Code excerpts are not part of the request. */
export function conversationIdsIn(text: string): string[] {
  if (!text.includes('[conversation-ref:')) return []
  const ids = new Set<string>()
  for (const match of conversationTokens(text.slice(0, codeContextStart(text)))) ids.add(match[1]!)
  return [...ids]
}
