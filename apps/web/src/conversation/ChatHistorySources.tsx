import { useMemo } from 'react'
import { CHAT_HISTORY_RESULT_SOURCE, type Message } from '@latch-code/protocol'
import { defineCopy, formatNumber, plural } from '../core/i18n.ts'
import { VisibleText } from '../components/VisibleText.tsx'
import { shownToolOutput } from '../conversation.ts'

const COPY = defineCopy(
  { sources: (count: number) => `查看 ${formatNumber(count)} 条聊天原文` },
  { sources: (count: number) => plural(count, { one: 'View {n} source message', other: 'View {n} source messages' }) },
)

const historyNames = new Set([
  'search_own_chat',
  'mcp__latch-browser__search_own_chat',
  'latch-browser.search_own_chat',
  'latch-browser: search_own_chat',
])

export function isChatHistoryResult(row: Message): boolean {
  return row.role === 'tool' && row.state === 'completed' && historyNames.has(row.toolName ?? '')
}

/** Links only navigate inside the displayed conversation. Some Harnesses omit or truncate tool results. */
export function ChatHistorySources({
  replies,
  messages,
  sessionId,
  turnKey,
  onReveal,
}: {
  replies: readonly Message[]
  messages: readonly Message[]
  sessionId: string
  turnKey: string
  onReveal: (id: string) => void
}) {
  const sources = useMemo(() => {
    const unique = new Map<string, string>()
    const current = messages.findIndex(message => message.id === turnKey && message.role === 'user' && !message.steered)
    if (current < 0) return []
    const visible = new Map<string, Message>()
    for (const message of messages.slice(0, current)) {
      if (message.role === 'user' || message.role === 'assistant') visible.set(message.id, message)
    }
    for (const row of replies) {
      if (!isChatHistoryResult(row)) continue
      try {
        const result: unknown = JSON.parse(shownToolOutput(row))
        if (
          !result
          || typeof result !== 'object'
          || !('source' in result)
          || result.source !== CHAT_HISTORY_RESULT_SOURCE
          || !('sessionId' in result)
          || result.sessionId !== sessionId
          || !('matches' in result)
          || !Array.isArray(result.matches)
        )
          continue
        for (const match of result.matches.slice(0, 8)) {
          if (
            typeof match?.messageId !== 'string'
            || !match.messageId
            || match.messageId.length > 256
            || unique.has(match.messageId)
            || typeof match.excerpt !== 'string'
            || match.excerpt.length > 480
            || !match.excerpt.trim()
          )
            continue
          const source = visible.get(match.messageId)
          if (!source || source.role !== match.role || !source.text.includes(match.excerpt)) continue
          unique.set(match.messageId, match.excerpt)
        }
      } catch {
        // A partial result remains readable in the work trace.
      }
    }
    return Array.from(unique)
  }, [replies, messages, sessionId, turnKey])
  if (!sources.length) return null
  return (
    <details className="chat-history-sources">
      <summary>{COPY.sources(sources.length)}</summary>
      <ul>
        {sources.map(([id, excerpt]) => (
          <li key={id}>
            <button type="button" onClick={() => onReveal(id)}>
              <VisibleText text={excerpt} />
            </button>
          </li>
        ))}
      </ul>
    </details>
  )
}
