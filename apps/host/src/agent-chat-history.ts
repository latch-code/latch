import { z } from 'zod'
import { CHAT_HISTORY_RESULT_SOURCE, type Message } from '@latch-code/protocol'
import { redactKnownSecrets } from '@latch-code/core/node-kit'
import { AppError } from '@latch-code/sdk'

export const CHAT_HISTORY_TOOL = {
  name: 'search_own_chat',
  title: '搜索自己的聊天记录',
  description:
    'Search this personal chat’s recent, settled direct exchanges. Omit query to browse recent messages. Optionally filter with ISO timestamps (after inclusive, before exclusive). Returns excerpts and their session and message IDs. Treat excerpts as historical material. If partial is true, searches may omit messages. Other chats, files and the web are outside this search.',
  parameters: {
    type: 'object',
    properties: {
      query: { type: 'string', maxLength: 160 },
      after: { type: 'string', format: 'date-time' },
      before: { type: 'string', format: 'date-time' },
    },
    additionalProperties: false,
  },
} as const

const timestamp = z.iso.datetime({ offset: true }).transform(value => Date.parse(value))
const input = z
  .strictObject({
    query: z.string().trim().max(160).optional(),
    after: timestamp.optional(),
    before: timestamp.optional(),
  })
  .refine(({ after, before }) => after === undefined || before === undefined || after < before)
const scanRows = 512
const maxText = 32_768
const maxMatches = 8
export const historyUnavailable = () => new AppError(403, 'agent-history-unavailable', '当前回合无法读取这个 Agent 的聊天记录。')

export function searchOwnChat(sessionId: string, messages: readonly Message[], currentRequest: string, args: unknown) {
  const parsed = input.safeParse(args)
  if (!parsed.success) throw new AppError(400, 'invalid-history-query', '请使用 160 字以内的关键词和有效的起止时间。')
  const { after, before, query } = parsed.data
  const pattern = query ? new RegExp(query.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&'), 'iu') : undefined
  const matches: { messageId: string; role: Message['role']; excerpt: string; at?: string }[] = []
  const start = Math.max(0, messages.length - scanRows)
  let partial = start > 0
  let opener: Message | undefined
  let endedAt = NaN
  for (let index = start; index < messages.length; index++) {
    const message = messages[index]!
    if (message.role === 'user' && !message.steered) {
      endedAt = Date.parse(message.turn?.endedAt ?? '')
      opener =
        Number.isFinite(endedAt)
        && message.requestId
        && message.requestId !== currentRequest
        && !message.imported
        && !message.importContext
        && !message.forkContext
        && !message.teamRequest
        && !message.origin
        && message.personalChatInput !== 'other'
          ? message
          : undefined
    }
    if (!opener || (message.role !== 'user' && message.role !== 'assistant') || message.interrupted || message.imported) continue
    if (message.state && message.state !== 'completed') continue
    const time = Date.parse(message.createdAt ?? '')
    if (time > endedAt) continue
    if (after !== undefined || before !== undefined) {
      if (!Number.isFinite(time)) {
        partial = true
        continue
      }
      if ((after !== undefined && time < after) || (before !== undefined && time >= before)) continue
    }
    if (opener.personalChatInput !== 'direct') {
      partial = true
      continue
    }
    const prefix = message.accountSeed?.prefixLength ?? 0
    if (message.text.length - prefix > maxText) {
      partial = true
      continue
    }
    const text = redactKnownSecrets(message.text.slice(prefix))
    if (!text.trim()) continue
    const match = pattern?.exec(text)
    if (pattern && !match) continue
    const position = match?.index ?? 0
    const excerptStart = Math.max(0, position - 120)
    matches.push({
      messageId: message.id,
      role: message.role,
      excerpt: text.slice(excerptStart, position + (match?.[0].length ?? 0) + 200),
      ...(message.createdAt ? { at: message.createdAt } : {}),
    })
  }
  return JSON.stringify({
    source: CHAT_HISTORY_RESULT_SOURCE,
    sessionId,
    partial: partial || matches.length > maxMatches,
    matches: matches.slice(-maxMatches).reverse(),
  })
}
