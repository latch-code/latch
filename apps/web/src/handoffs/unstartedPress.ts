import { useEffect, useState } from 'react'
import type { AppSnapshot, HandoffList, Message, TaskDetail } from '@latch-code/protocol'
import { directDispatch } from '../agents/directDispatch.ts'
import { isPersonalChat, topicOwner } from '../agents/chat.ts'
import { hostNow, parseTime } from '../core/hostClock.ts'
import { useApi } from '../core/hostScope.tsx'
import { defineCopy, useLocale } from '../core/i18n.ts'
import type { ShellState } from '../shell/useShellLayout.tsx'

const COPY = defineCopy(
  {
    idle: '这个任务没有开始，它也还没看到这条消息。',
    again: '这个任务没有开始，它也还没看到这条消息。可以重新派活，或发一条消息让它接着处理。',
  },
  {
    idle: 'This task didn’t start, and the Agent hasn’t seen this message yet.',
    again:
      'This task didn’t start, and the Agent hasn’t seen this message yet. Start the task again, or send a message to have the Agent take it from here.',
  },
)

/** A press opens the Agent's chat a moment before its task is on record. This long after, no record means no task. */
const SETTLED_MS = 10_000

/**
 * The person's words that opened this Agent's own chat by a press on 派活, while nothing more came of them: a message on
 * its own that belongs to no turn, which nothing else leaves there, with no task from this chat in the Host's lists.
 */
export function pressWithoutTask(
  snapshot: Pick<AppSnapshot, 'agentChats' | 'catalog' | 'handoffs'>,
  { summary, messages, history }: Pick<TaskDetail, 'summary' | 'messages' | 'history'>,
): Message | undefined {
  const [message] = messages
  if (
    !message
    || messages.length !== 1
    || (history && history.total > 1)
    || message.role !== 'user'
    || message.turnId !== undefined
    || summary.runId !== undefined
    || summary.status !== 'idle'
    // A chat without tools keeps no turns on its messages.
    || summary.mode !== 'agent'
    || !snapshot.catalog?.features?.agentDirectDispatch
    || !isPersonalChat(snapshot, summary)
    || snapshot.handoffs?.some(item => item.sourceSessionId === summary.id)
  )
    return undefined
  return message
}

/**
 * What to say beside that message, so nobody takes it for one the Agent is about to answer. Only once the Host has said,
 * for this chat by name, that no task was started from it: the snapshot leaves its hand-offs out while they are being
 * written, just as when there are none. What to do next is said where this device can do it.
 */
export function useUnstartedPress(
  shell: Pick<ShellState, 'access' | 'catalog' | 'connection' | 'snapshot'>,
  detail: TaskDetail | null,
): string | undefined {
  useLocale()
  const api = useApi()
  const message = detail && shell.connection === 'connected' ? pressWithoutTask(shell.snapshot, detail) : undefined
  const sessionId = message && detail?.summary.id
  const pressedAt = message?.createdAt
  const [unstarted, setUnstarted] = useState<string>()
  useEffect(() => {
    if (!sessionId) return
    const controller = new AbortController()
    const { signal } = controller
    const ask = async () => {
      try {
        const { handoffs } = await api<HandoffList>(`handoffs?sessionId=${encodeURIComponent(sessionId)}`, { signal })
        if (!signal.aborted) setUnstarted(handoffs.some(item => item.sourceSessionId === sessionId) ? undefined : sessionId)
      } catch {
        // Without an answer nothing is said.
      }
    }
    const timer = setTimeout(() => void ask(), Math.max(0, (parseTime(pressedAt) ?? 0) + SETTLED_MS - hostNow(api)))
    return () => {
      clearTimeout(timer)
      controller.abort()
    }
  }, [api, sessionId, pressedAt])
  if (!detail || !sessionId || unstarted !== sessionId) return undefined
  const owner = topicOwner(detail.summary)
  const taking = owner ? directDispatch(shell, owner) : undefined
  return taking && taking.reason === undefined ? COPY.again : COPY.idle
}
