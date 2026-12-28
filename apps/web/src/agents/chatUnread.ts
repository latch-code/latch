import { useLayoutEffect, useMemo, type RefObject } from 'react'
import type { AppSnapshot } from '@latch-code/protocol'
import { useStableCallback } from '../hooks/useStableCallback.ts'
import { agentIndex } from './agentIndex.ts'
import { topicOwner } from './chat.ts'
import { listedAgentMap, readsAgents } from './model.ts'
import { roomsEnabled } from './rooms/roomsModel.ts'
import { activeChatReplyAt, agentChatUnread, countsUnread, roomUnread, useUnifiedSeen, type ReadMarks } from './unifiedFeed.ts'

type ChatSnapshot = Pick<AppSnapshot, 'device' | 'catalog' | 'customAgents' | 'generalAgent' | 'agentChats' | 'agentRooms'>

export interface UnreadChats {
  /** Every chat whose row shows an unread mark, muted rooms included. */
  readonly keys: readonly string[]
  /** The number drawn on the way to the list: a muted room is in it only when it holds an unread mention. */
  readonly count: number
}

const NONE: UnreadChats = { keys: [], count: 0 }

/** This Host's rows of the Agent list that show an unread mark, by the same predicates that draw the rows. */
export function unreadChats(snapshot: ChatSnapshot, marks: ReadMarks): UnreadChats {
  const agents = listedAgentMap(snapshot)
  if (!agents || !readsAgents(snapshot)) return NONE
  const keys: string[] = []
  let count = 0
  for (const id of agents.keys()) {
    if (!agentChatUnread(id, snapshot.agentChats?.[id], marks)) continue
    keys.push(`agent:${id}`)
    count += 1
  }
  if (roomsEnabled(snapshot)) {
    for (const room of snapshot.agentRooms ?? []) {
      if (room.archived) continue
      const { unread, unreadMention } = roomUnread(room, marks)
      if (!unread) continue
      keys.push(`room:${room.id}`)
      if (countsUnread({ unread, unreadMention, muted: room.notifications === 'mute' })) count += 1
    }
  }
  return keys.length === 0 ? NONE : { keys, count }
}

/** Where each unread chat's mark moves when all of them are read at once: its latest reply. */
export function readAllMarks(snapshot: ChatSnapshot, keys: readonly string[]): Record<string, string> {
  const marks: Record<string, string> = {}
  for (const key of keys) {
    const at = activeChatReplyAt(snapshot, snapshot.agentRooms ?? [], key)
    if (at) marks[key] = at
  }
  return marks
}

/** The list key of the conversation in front: a room, or an Agent's own chat (never a history or plugin topic). */
export function readingChat(
  snapshot: Pick<AppSnapshot, 'tasks' | 'approvals' | 'agentChats' | 'pluginTopics'>,
  sessionId: string | null,
  roomId: string | null,
): string | undefined {
  if (roomId) return `room:${roomId}`
  if (!sessionId || snapshot.pluginTopics?.some(topic => topic.sessionId === sessionId)) return undefined
  const owner = topicOwner(agentIndex(snapshot).tasks.get(sessionId))
  const slot = owner ? snapshot.agentChats?.[owner] : undefined
  return slot?.state === 'ready' && slot.sessionId === sessionId ? `agent:${owner}` : undefined
}

/**
 * The one read state of Agent chats and rooms in a shell. It stands above the lists, so a conversation read on the stage
 * is read whichever list the sidebar shows, and the rows and the number always come from the same marks.
 */
export function useChatUnread({
  snapshot,
  sessionId,
  roomId,
  focused,
  readAll,
}: {
  snapshot: AppSnapshot
  /** The session and the room actually in front, null while something covers them. */
  sessionId: string | null
  roomId: string | null
  focused: boolean
  /** Bound here for the session controller, which is created before these marks. */
  readAll: RefObject<() => void>
}): { count: number; readingKey: string | undefined; seen: ReturnType<typeof useUnifiedSeen> } {
  const readingKey = focused ? readingChat(snapshot, sessionId, roomId) : undefined
  const { device, catalog, customAgents, generalAgent, agentChats, agentRooms } = snapshot
  const activeReplyAt = useMemo(
    () => activeChatReplyAt(snapshot, agentRooms ?? [], readingKey),
    [customAgents, generalAgent, agentChats, agentRooms, readingKey],
  )
  const seen = useUnifiedSeen(snapshot.host?.hostId, readingKey, activeReplyAt)
  const { keys, count } = useMemo(
    () => unreadChats(snapshot, { seen: seen.seen, baseline: seen.baseline, readingKey }),
    [device, catalog, customAgents, generalAgent, agentChats, agentRooms, seen, readingKey],
  )
  const markAll = useStableCallback(() => seen.advance(readAllMarks(snapshot, keys)))
  useLayoutEffect(() => {
    readAll.current = markAll
  }, [readAll, markAll])
  return useMemo(() => ({ count, readingKey, seen }), [count, readingKey, seen])
}
