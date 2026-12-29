import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { AgentAvatar, AgentRoomDetail, AgentRoomSummary, AppSnapshot, CustomAgent, PersonalAgentChat } from '@latch-code/protocol'
import { ApiError, errorMessage, newRequestId, type HostApi } from '../core/api.ts'
import { useApi } from '../core/hostScope.tsx'
import { defineCopy, plural } from '../core/i18n.ts'
import { clock, daysBetween } from '../format.ts'
import { useLasting } from '../hooks/useMounted.ts'
import type { FoldSummary } from '../components/ProjectNavigation.tsx'
import { agentWeekday, listedAgentMap } from './model.ts'
import type { RosterRow, RosterState } from './roster.ts'
import { roomAttentionLabel } from './rooms/roomsModel.ts'
import { AGENT_SPACE_COPY } from './spaceCopy.ts'

export const UNIFIED_COPY = defineCopy(
  {
    pinned: '置顶',
    chats: '对话',
    pin: '置顶',
    unpin: '取消置顶',
    movePinFirst: '移到最前',
    reorderPinHint: '拖动调整顺序',
    expandPins: (count: number) => `展开全部 ${count} 个置顶`,
    collapsePins: '收起',
    yesterday: '昨天',
    you: '你',
    room: '聊天室',
    roomEmpty: '暂无消息',
    roomRunningSingle: (name: string) => `${name} 正在回复…`,
    roomRunningMulti: (count: number) => `${count} 位成员并行回复中…`,
    roomFailed: '回应失败',
    mentionedYou: '[有人@你]',
    mutedRoom: '已开启免打扰',
    noChatsYet: '还没聊过',
    linkedChat: '在其他电脑上对话',
    pinnedToast: '已置顶',
    unpinnedToast: '已取消置顶',
    waitingCount: (count: number) => plural(count, { other: '{n} 个对话需要你' }),
    failedCount: (count: number) => plural(count, { other: '{n} 个失败' }),
    runningCount: (count: number) => plural(count, { other: '{n} 个运行中' }),
    unreadCount: (count: number) => plural(count, { other: '{n} 个有新内容' }),
    separator: ' · ',
  },
  {
    pinned: 'Pinned',
    chats: 'Chats',
    pin: 'Pin',
    unpin: 'Unpin',
    movePinFirst: 'Move to front',
    reorderPinHint: 'Drag to reorder',
    expandPins: (count: number) => `Show all ${count} pinned`,
    collapsePins: 'Collapse',
    yesterday: 'Yesterday',
    you: 'You',
    room: 'Chat room',
    roomEmpty: 'No messages yet',
    roomRunningSingle: (name: string) => `${name} is replying…`,
    roomRunningMulti: (count: number) => `${count} members replying…`,
    roomFailed: 'Reply failed',
    mentionedYou: '[Mentioned]',
    mutedRoom: 'Notifications muted',
    noChatsYet: 'No messages yet',
    linkedChat: 'Chat on another computer',
    pinnedToast: 'Pinned',
    unpinnedToast: 'Unpinned',
    waitingCount: (count: number) => plural(count, { one: '{n} chat needs you', other: '{n} chats need you' }),
    failedCount: (count: number) => plural(count, { other: '{n} failed' }),
    runningCount: (count: number) => plural(count, { other: '{n} running' }),
    unreadCount: (count: number) => plural(count, { other: '{n} with new content' }),
    separator: ' · ',
  },
)

/** Formats an ISO timestamp like a real IM app: `21:02` today, `昨天`, `周一` within 6 days, else `12/15`. */
export function formatImTime(iso: string | undefined, nowMs: number): string {
  if (!iso) return ''
  const ts = Date.parse(iso)
  if (!Number.isFinite(ts)) return ''
  const date = new Date(ts)
  const diffDays = daysBetween(date, new Date(nowMs))
  if (diffDays === 0) return clock(date)
  if (diffDays === 1) return UNIFIED_COPY.yesterday
  if (diffDays > 1 && diffDays < 7) return agentWeekday(date)
  return `${date.getMonth() + 1}/${date.getDate()}`
}

export type UnifiedChatKind = 'agent' | 'room'

export interface UnifiedChatItem {
  readonly kind: UnifiedChatKind
  /** Globally unique key across Agents and Rooms (`agent:<id>` or `room:<id>`). */
  readonly key: string
  readonly id: string
  readonly title: string
  readonly state: RosterState
  readonly pinnedAt?: string
  /** Real message/reply activity timestamp used to order the IM feed (never bumped by pin/rename). */
  readonly activityAt?: string
  /** Optional sender prefix for the preview line (e.g. `你` or `奶猫研究官`). */
  readonly previewPrefix?: string
  /** Single-line IM preview (latest reply, live status, or short duty/member fallback). */
  readonly previewText: string
  /** True when `previewText` comes from a live waiting/failed/running status rather than settled text. */
  readonly previewTone?: 'running' | 'waiting' | 'failed'
  readonly unread: boolean
  /** True when the room has an unseen `@用户` / `@所有人` mention targeting the human user. */
  readonly unreadMention?: boolean
  /** True when room notifications are set to `mute`. */
  readonly muted?: boolean
  /** True if the last settled message was authored by another party (Agent/Room reply) rather than the person. */
  readonly lastReplyAt?: string
  readonly lastReplyFromOther: boolean
  /** Only an empty local binding can stand in for a remote Agent. Keys use the same hostId:agentId pair as remote pins. */
  readonly linkedAgentKey?: string
  /** Original roster row when `kind === 'agent'`. */
  readonly row?: RosterRow
  /** Original room summary when `kind === 'room'`. */
  readonly room?: AgentRoomSummary
  /** Agent summary revision needed for Host PATCH pinning when `kind === 'agent'`. */
  readonly revision?: number
  /** Up to 4 resolved member avatars for 2x2 Room collage when `kind === 'room'`. */
  readonly memberAvatars?: readonly (AgentAvatar | 'unknown')[]
  /** Stable signature string so memoized RoomAvatarCollage skips re-renders unless members/avatars change. */
  readonly memberSignature?: string
  /** Stable fallback order index for chats that have never had a message yet. */
  readonly baseOrder: number
  /** Present for remote computer Agents/Rooms merged into the unified top pinned grid and IM feed. */
  readonly remoteComputer?: {
    readonly hostId: string
    readonly name: string
    readonly live: boolean
    readonly itemId: string
    readonly canRun?: boolean
    readonly available?: boolean
    readonly activeCodeCount?: number
    readonly avatar?: Exclude<AgentAvatar, { kind: 'image' }>
  }
}

function avatarSig(avatar: AgentAvatar | 'unknown'): string {
  if (avatar === 'unknown') return 'u'
  if (avatar.kind === 'matrix') return `m:${avatar.icon}:${avatar.tone ?? 'spark'}:${avatar.hue}`
  if (avatar.kind === 'image') return `i:${avatar.image.slice(0, 8)}:${avatar.hue}`
  return `f:${avatar.bracket}:${avatar.eyes}:${avatar.hue}`
}

/** What this browser has read: one time per chat key, `baseline` for a chat never opened here. */
export interface SeenMarks {
  readonly baseline: string
  readonly seen: Readonly<Record<string, string>>
}

export interface ReadMarks extends Partial<SeenMarks> {
  readonly seen: SeenMarks['seen']
  /** The chat in front of the person: it is being read, so it is never unread. */
  readonly readingKey?: string | undefined
}

const unseen = (key: string, at: string | undefined, { seen, baseline, readingKey }: ReadMarks): boolean => {
  if (!at || key === readingKey) return false
  const seenAt = seen[key] ?? baseline
  return !seenAt || at > seenAt
}

/** The latest reply of an Agent's own chat; undefined while the person's message is the last one. */
const chatReplyAt = (slot: PersonalAgentChat | undefined): string | undefined =>
  slot?.state === 'ready' && slot.lastMessage?.role === 'assistant' ? slot.lastMessage.at : undefined

/** A system line is no reply: nobody wrote it, and the Host never marks it opened. */
const roomReply = (room: AgentRoomSummary) => (room.lastMessage?.authorKind === 'agent' ? room.lastMessage : undefined)

export const agentChatUnread = (id: string, slot: PersonalAgentChat | undefined, marks: ReadMarks): boolean =>
  unseen(`agent:${id}`, chatReplyAt(slot), marks)

export function roomUnread(room: AgentRoomSummary, marks: ReadMarks): { unread: boolean; unreadMention: boolean } {
  const key = `room:${room.id}`
  const reply = roomReply(room)
  const unreadMention = room.lastMention?.opened !== true && unseen(key, room.lastMention?.at, marks)
  return { unread: unreadMention || (reply?.opened !== true && unseen(key, reply?.at, marks)), unreadMention }
}

/** Whether an unread chat asks for notice (the number, the row's weight): a muted room only when it mentions the person. */
export const countsUnread = (item: Pick<UnifiedChatItem, 'unread' | 'unreadMention' | 'muted'>): boolean =>
  item.unread && (!item.muted || item.unreadMention === true)

/** A binding may still own local work, including a read-only chat from before a Harness change. */
export function hasLocalChat(slot: PersonalAgentChat | undefined, topicCount: number): boolean {
  return topicCount > 0 || slot?.state === 'ready' || slot?.state === 'starting' || !!slot?.history?.length
}

export interface BuildUnifiedChatsInput {
  readonly snapshot: Pick<AppSnapshot, 'customAgents' | 'generalAgent' | 'agentChats' | 'agentRooms'>
  readonly rows: readonly RosterRow[]
  readonly rooms: readonly AgentRoomSummary[]
  readonly frozen: boolean
  readonly optimisticPins: Readonly<Record<string, string | null>>
  readonly seenMap: Readonly<Record<string, string>>
  readonly seenBaseline?: string
  readonly activeKey?: string
  /** Optional custom display order of pinned item keys (`agent:<id>` / `room:<id>`). */
  readonly pinOrder?: readonly string[]
}

/**
 * Applies a saved custom pin order while appending newly pinned items in their Host `pinnedAt` ascending order.
 */
export function orderPinnedItems<T extends { readonly key: string }>(
  pinned: readonly T[],
  customOrder: readonly string[] | undefined,
): T[] {
  if (!customOrder || customOrder.length === 0 || pinned.length <= 1) return [...pinned]
  const rank = new Map<string, number>()
  for (let i = 0; i < customOrder.length; i += 1) {
    const key = customOrder[i]!
    if (!rank.has(key)) rank.set(key, i)
  }
  return pinned
    .map((item, idx) => ({ item, idx, r: rank.get(item.key) }))
    .toSorted((a, b) => {
      if (a.r !== undefined && b.r !== undefined) return a.r - b.r
      if (a.r !== undefined) return -1
      if (b.r !== undefined) return 1
      return a.idx - b.idx
    })
    .map(entry => entry.item)
}

/**
 * Single O(A + R) pass merging 1:1 Personal Agents and Agent Chat Rooms into:
 * - `pinned`: unified top icon grid (Agents + Rooms together, custom drag order with `pinnedAt` fallback)
 * - `feed`: unified real IM recent-reply feed (newest message/reply first, untouched chats below in Host order)
 */
export function buildUnifiedChats({
  snapshot,
  rows,
  rooms,
  frozen,
  optimisticPins,
  seenMap,
  seenBaseline,
  activeKey,
  pinOrder,
}: BuildUnifiedChatsInput): { pinned: UnifiedChatItem[]; feed: UnifiedChatItem[] } {
  const agentById = listedAgentMap(snapshot)
  const marks: ReadMarks = { seen: seenMap, baseline: seenBaseline, readingKey: activeKey }

  const chats = snapshot.agentChats ?? {}
  const items: UnifiedChatItem[] = []
  let order = 0

  for (const row of rows) {
    const key = `agent:${row.id}`
    if (row.gone && !row.liveTopic) continue
    const summary = agentById?.get(row.id)
    const optPin = optimisticPins[key]
    const pinnedAt = row.gone ? undefined : optPin !== undefined ? (optPin ?? undefined) : summary?.pinnedAt
    const slot = row.gone ? undefined : chats[row.id]
    const target = summary?.workComputer
    const last = slot?.state === 'ready' ? slot.lastMessage : undefined
    // When the Host confirms an Agent's 1:1 chat is empty (`state === 'empty'`), never show a timestamp borrowed from
    // unrelated background/retired topics; when ready, prefer the real message timestamp over any non-message touch.
    const activityAt =
      slot?.state === 'empty'
        ? undefined
        : slot?.state === 'ready'
          ? (last?.at ?? row.topics.find(t => t.id === slot.sessionId)?.updatedAt)
          : (row.liveTopic?.updatedAt ?? row.updatedAt)
    const lastReplyFromOther = last ? last.role === 'assistant' : false

    let previewPrefix: string | undefined
    let previewText: string
    let previewTone: UnifiedChatItem['previewTone']
    if (row.state === 'running' && !frozen) {
      previewText = row.word?.words ?? AGENT_SPACE_COPY.running
      previewTone = 'running'
    } else if (row.gone && row.liveTopic) {
      previewText = row.liveTopic.title
    } else if (row.state === 'failed' && !frozen && !last) {
      previewText = UNIFIED_COPY.roomFailed
      previewTone = 'failed'
    } else if (last?.preview) {
      previewPrefix = last.role === 'user' ? UNIFIED_COPY.you : undefined
      previewText = last.preview
    } else if (row.unavailable) {
      previewText = AGENT_SPACE_COPY.cannotStart
    } else {
      previewText = row.duty || (target ? UNIFIED_COPY.linkedChat : UNIFIED_COPY.noChatsYet)
    }

    const unread = agentChatUnread(row.id, slot, marks)

    items.push({
      kind: 'agent',
      key,
      ...(target && !hasLocalChat(slot, row.topics.length) ? { linkedAgentKey: `${target.hostId}:${target.agentId}` } : {}),
      id: row.id,
      title: row.name,
      state: row.state,
      ...(pinnedAt ? { pinnedAt } : {}),
      ...(activityAt ? { activityAt } : {}),
      ...(previewPrefix ? { previewPrefix } : {}),
      previewText,
      ...(previewTone ? { previewTone } : {}),
      unread,
      ...(last?.at ? { lastReplyAt: last.at } : {}),
      lastReplyFromOther,
      row,
      ...(summary ? { revision: summary.revision } : {}),
      baseOrder: order++,
    })
  }

  for (const room of rooms) {
    const key = `room:${room.id}`
    const optPin = optimisticPins[key]
    const pinnedAt = optPin !== undefined ? (optPin ?? undefined) : room.pinnedAt
    const state: RosterState = room.attention
      ? room.attention.kind === 'failed'
        ? 'failed'
        : 'waiting'
      : room.decision || room.pausedReason === 'relay-limit'
        ? 'waiting'
        : room.activeSpeaker || (room.activeSpeakers && room.activeSpeakers.length > 0)
          ? 'running'
          : 'idle'

    const last = room.lastMessage
    const speakers = room.activeSpeakers?.length ? room.activeSpeakers : room.activeSpeaker ? [room.activeSpeaker] : []
    const latestSpeakerAt = speakers.reduce<string | undefined>(
      (newest, speaker) => (!newest || speaker.startedAt > newest ? speaker.startedAt : newest),
      undefined,
    )
    // Real IM ordering uses last actual message timestamp (or creation time for brand-new empty rooms),
    // never jumping an idle room simply because the user pinned or renamed it.
    const activityAt = latestSpeakerAt && (!last?.at || latestSpeakerAt > last.at) ? latestSpeakerAt : (last?.at ?? room.createdAt)
    const lastReplyFromOther = roomReply(room) !== undefined

    let previewPrefix: string | undefined
    let previewText: string
    let previewTone: UnifiedChatItem['previewTone']
    const attention = frozen ? undefined : roomAttentionLabel(room)
    if (attention) {
      previewText = attention
      previewTone = state === 'failed' ? 'failed' : 'waiting'
    } else if (state === 'running' && !frozen) {
      if (speakers.length > 1) {
        previewText = UNIFIED_COPY.roomRunningMulti(speakers.length)
      } else {
        const who = speakers[0] ? (agentById?.get(speakers[0].agentId)?.name ?? 'Agent') : 'Agent'
        previewText = UNIFIED_COPY.roomRunningSingle(who)
      }
      previewTone = 'running'
    } else if (last?.preview) {
      if (last.authorKind === 'person') {
        previewPrefix = UNIFIED_COPY.you
      } else if (last.authorKind === 'agent') {
        previewPrefix = (last.authorAgentId ? agentById?.get(last.authorAgentId)?.name : undefined) ?? last.authorName ?? 'Agent'
      }
      previewText = last.preview
    } else {
      previewText = UNIFIED_COPY.roomEmpty
    }

    const memberAvatars: Array<AgentAvatar | 'unknown'> = []
    const sigParts: string[] = []
    for (const id of room.memberIds) {
      if (memberAvatars.length === 4) break
      const m = agentById?.get(id)
      if (agentById && !m) continue
      const av: AgentAvatar | 'unknown' = m?.avatar ?? 'unknown'
      memberAvatars.push(av)
      sigParts.push(avatarSig(av))
    }

    const { unread, unreadMention } = roomUnread(room, marks)
    const muted = room.notifications === 'mute'

    items.push({
      kind: 'room',
      key,
      id: room.id,
      title: room.title,
      state,
      ...(pinnedAt ? { pinnedAt } : {}),
      ...(activityAt ? { activityAt } : {}),
      ...(previewPrefix ? { previewPrefix } : {}),
      previewText,
      ...(previewTone ? { previewTone } : {}),
      unread,
      ...(unreadMention ? { unreadMention: true } : {}),
      ...(muted ? { muted: true } : {}),
      ...(last?.at ? { lastReplyAt: last.at } : {}),
      lastReplyFromOther,
      room,
      revision: room.revision,
      memberAvatars,
      memberSignature: sigParts.join('|'),
      baseOrder: order++,
    })
  }

  // Unified Pinned Grid: Agents & Rooms together, ordered by custom drag order with `pinnedAt` ascending fallback.
  const basePinned = items
    .filter(item => Boolean(item.pinnedAt))
    .toSorted((a, b) => (a.pinnedAt ?? '').localeCompare(b.pinnedAt ?? '') || a.baseOrder - b.baseOrder)
  const pinned = orderPinnedItems(basePinned, pinOrder)

  // Unified IM Feed: real recent-reply ordering (newest activity first; never-chatted items keep stable order below).
  const feed = sortUnifiedFeed(items)

  return { pinned, feed }
}

/** Sorts local and remote IM feed items by newest reply/activity descending, with stable `baseOrder` fallback. */
export function sortUnifiedFeed(items: readonly UnifiedChatItem[]): UnifiedChatItem[] {
  return [...items].sort((a, b) => {
    const aHas = Boolean(a.activityAt)
    const bHas = Boolean(b.activityAt)
    if (aHas && bHas && a.activityAt !== b.activityAt) return b.activityAt!.localeCompare(a.activityAt!)
    if (aHas !== bHas) return aHas ? -1 : 1
    return a.baseOrder - b.baseOrder
  })
}

// ---- Host Pin API Helpers (with 409 single-retry, returning authoritative server pinnedAt) ----

export async function pinAgentOnHost(api: HostApi, agentId: string, baseRevision: number, pinned: boolean): Promise<string | null> {
  const send = async (rev: number): Promise<string | null> => {
    const res = await api<CustomAgent & { agent?: CustomAgent }>(`custom-agents/${encodeURIComponent(agentId)}`, {
      method: 'PATCH',
      body: { requestId: newRequestId(), baseRevision: rev, pinned },
    })
    return res.agent?.pinnedAt ?? res.pinnedAt ?? null
  }
  try {
    return await send(baseRevision)
  } catch (cause) {
    if (cause instanceof ApiError && cause.status === 409) {
      const latest = await api<{ agent: CustomAgent }>(`custom-agents/${encodeURIComponent(agentId)}`)
      return await send(latest.agent.revision)
    }
    throw cause
  }
}

export async function pinAgentRoomOnHost(api: HostApi, roomId: string, baseRevision: number, pinned: boolean): Promise<string | null> {
  const send = async (rev: number): Promise<string | null> => {
    const res = await api<AgentRoomDetail>(`agent-rooms/${encodeURIComponent(roomId)}`, {
      method: 'PATCH',
      body: { requestId: newRequestId(), baseRevision: rev, pinned },
    })
    return res.room.pinnedAt ?? null
  }
  try {
    return await send(baseRevision)
  } catch (cause) {
    if (cause instanceof ApiError && cause.status === 409) {
      const latest = await api<AgentRoomDetail>(`agent-rooms/${encodeURIComponent(roomId)}?limit=1`)
      return await send(latest.room.revision)
    }
    throw cause
  }
}

export interface OptimisticPinEntry {
  readonly value: string | null
  readonly settled: boolean
  readonly seq: number
}

/**
 * Drops settled optimistic pin overrides ONLY once the Host snapshot reflects the same pinned state,
 * eliminating the appear -> vanish -> reappear flicker while waiting for refresh/SSE.
 */
export function reconcileOptimisticPins(
  entries: Readonly<Record<string, OptimisticPinEntry>>,
  serverPins: Readonly<Record<string, string | undefined>>,
  liveKeys?: ReadonlySet<string>,
): Readonly<Record<string, OptimisticPinEntry>> {
  let changed = false
  let next: Record<string, OptimisticPinEntry> | undefined
  for (const key of Object.keys(entries)) {
    const entry = entries[key]!
    const missing = liveKeys !== undefined && !liveKeys.has(key)
    if (!missing && !entry.settled) continue
    const serverValue = serverPins[key]
    const matched = missing || (entry.value === null ? serverValue === undefined : serverValue !== undefined)
    if (matched) {
      if (!next) next = { ...entries }
      delete next[key]
      changed = true
    }
  }
  return changed && next ? next : entries
}

/** Extracts the server-authoritative `pinnedAt` map across Agents and Rooms for pin reconciliation. */
export function serverPinsMap(
  snapshot: Pick<AppSnapshot, 'customAgents' | 'generalAgent'>,
  rooms: readonly AgentRoomSummary[],
): Record<string, string | undefined> {
  const map: Record<string, string | undefined> = {}
  const agents = listedAgentMap(snapshot)
  if (agents) {
    for (const a of agents.values()) {
      if (a.pinnedAt) map[`agent:${a.id}`] = a.pinnedAt
    }
  }
  for (const r of rooms) {
    if (r.pinnedAt) map[`room:${r.id}`] = r.pinnedAt
  }
  return map
}

/** O(1) lookup of the currently viewed chat's latest reply timestamp (avoids running `buildUnifiedChats` twice). */
export function activeChatReplyAt(
  snapshot: Pick<AppSnapshot, 'agentChats' | 'customAgents' | 'generalAgent'>,
  rooms: readonly AgentRoomSummary[],
  activeKey: string | undefined,
): string | undefined {
  if (!activeKey) return undefined
  if (activeKey.startsWith('agent:')) {
    const id = activeKey.slice(6)
    if (listedAgentMap(snapshot)?.has(id) === false) return undefined
    return chatReplyAt(snapshot.agentChats?.[id])
  }
  if (activeKey.startsWith('room:')) {
    const id = activeKey.slice(5)
    const room = rooms.find(r => r.id === id)
    const replyAt = room && roomReply(room)?.at
    const mentionAt = room?.lastMention?.at
    if (replyAt && mentionAt) return replyAt > mentionAt ? replyAt : mentionAt
    return replyAt ?? mentionAt
  }
  return undefined
}

const OPTIMISTIC_PIN_FALLBACK_MS = 12_000

/**
 * Snapshot-reconciled optimistic pin controller:
 * - Updates the Pinned Grid in 0ms on click
 * - Locks in the Host-returned `pinnedAt` upon PATCH success so tiles never vanish or shift before SSE/refresh arrives
 * - Drops the override cleanly once the live snapshot catches up (zero flicker), or rolls back immediately on error
 */
export function useUnifiedPins(
  hostId: string | undefined,
  serverPins: Readonly<Record<string, string | undefined>>,
  onRefresh: () => Promise<unknown>,
  onError: (message: string) => void,
  liveKeys?: ReadonlySet<string>,
) {
  const api = useApi()
  const [entries, setEntries] = useState<Record<string, OptimisticPinEntry>>({})
  const seqRef = useRef(new Map<string, number>())
  const timersRef = useRef(new Map<string, ReturnType<typeof setTimeout>>())

  // Clear pending optimistic state when switching computers.
  const hostRef = useRef(hostId)
  useEffect(() => {
    if (hostRef.current === hostId) return
    hostRef.current = hostId
    for (const timer of timersRef.current.values()) clearTimeout(timer)
    timersRef.current.clear()
    seqRef.current.clear()
    setEntries({})
  }, [hostId])

  useLasting(
    () => () => {
      for (const timer of timersRef.current.values()) clearTimeout(timer)
      timersRef.current.clear()
    },
    [],
  )

  // Reconcile settled entries as soon as the live Host snapshot matches, and drop entries whose entity was deleted.
  useEffect(() => {
    setEntries(prev => {
      if (Object.keys(prev).length === 0) return prev
      const reconciled = reconcileOptimisticPins(prev, serverPins, liveKeys)
      if (reconciled === prev) return prev
      for (const key of Object.keys(prev)) {
        if (!(key in reconciled)) {
          const timer = timersRef.current.get(key)
          if (timer) {
            clearTimeout(timer)
            timersRef.current.delete(key)
          }
        }
      }
      return reconciled as Record<string, OptimisticPinEntry>
    })
  }, [serverPins, liveKeys])

  const optimisticPins = useMemo<Record<string, string | null>>(() => {
    const out: Record<string, string | null> = {}
    for (const [key, entry] of Object.entries(entries)) out[key] = entry.value
    return out
  }, [entries])

  const togglePin = useCallback(
    async (item: Pick<UnifiedChatItem, 'kind' | 'key' | 'id' | 'pinnedAt' | 'revision'>) => {
      if (item.revision === undefined) return
      const nextPinned = !item.pinnedAt
      const optimisticStamp = nextPinned ? new Date().toISOString() : null
      const seq = (seqRef.current.get(item.key) ?? 0) + 1
      seqRef.current.set(item.key, seq)
      const prevTimer = timersRef.current.get(item.key)
      if (prevTimer) {
        clearTimeout(prevTimer)
        timersRef.current.delete(item.key)
      }
      setEntries(prev => ({ ...prev, [item.key]: { value: optimisticStamp, settled: false, seq } }))
      try {
        const authoritative =
          item.kind === 'agent'
            ? await pinAgentOnHost(api, item.id, item.revision, nextPinned)
            : await pinAgentRoomOnHost(api, item.id, item.revision, nextPinned)
        if (seqRef.current.get(item.key) !== seq) return
        setEntries(prev => ({ ...prev, [item.key]: { value: authoritative, settled: true, seq } }))
        // Safety fallback in case a network stall prevents snapshot catch-up.
        const fallback = setTimeout(() => {
          timersRef.current.delete(item.key)
          setEntries(prev => {
            const cur = prev[item.key]
            if (!cur || cur.seq !== seq) return prev
            const copy = { ...prev }
            delete copy[item.key]
            return copy
          })
        }, OPTIMISTIC_PIN_FALLBACK_MS)
        timersRef.current.set(item.key, fallback)
        await onRefresh()
      } catch (cause) {
        if (seqRef.current.get(item.key) !== seq) return
        setEntries(prev => {
          if (!(item.key in prev)) return prev
          const copy = { ...prev }
          delete copy[item.key]
          return copy
        })
        onError(errorMessage(cause))
      }
    },
    [api, onRefresh, onError],
  )

  return { optimisticPins, togglePin }
}

/** Per-host seen-timestamp store so unread dots vanish the instant the user views that Agent or Room. */
export function useUnifiedSeen(
  hostId: string | undefined,
  activeKey: string | undefined,
  activeReplyAt: string | null | undefined,
  domain: 'agent-im' | 'external' = 'agent-im',
): SeenMarks & { advance: (marks: Readonly<Record<string, string>>) => void } {
  const storageKey = hostId ? `latch.${domain}-seen.${hostId}` : undefined
  const [state, setState] = useState<{ baseline: string; seen: Record<string, string> }>(() => {
    const nowIso = new Date().toISOString()
    if (!storageKey || typeof window === 'undefined') return { baseline: nowIso, seen: {} }
    try {
      const raw = window.localStorage.getItem(storageKey)
      if (raw) {
        const parsed = JSON.parse(raw) as { baseline?: string; seen?: Record<string, string> }
        if (typeof parsed.baseline === 'string' && parsed.seen && typeof parsed.seen === 'object') {
          return { baseline: parsed.baseline, seen: parsed.seen }
        }
      }
      const fresh = { baseline: nowIso, seen: {} }
      window.localStorage.setItem(storageKey, JSON.stringify(fresh))
      return fresh
    } catch {
      return { baseline: nowIso, seen: {} }
    }
  })

  // Reload per-host seen map when switching computers.
  const loadedHost = useRef(storageKey)
  useEffect(() => {
    if (loadedHost.current === storageKey) return
    loadedHost.current = storageKey
    const nowIso = new Date().toISOString()
    if (!storageKey) {
      setState({ baseline: nowIso, seen: {} })
      return
    }
    try {
      const raw = window.localStorage.getItem(storageKey)
      if (raw) {
        const parsed = JSON.parse(raw) as { baseline?: string; seen?: Record<string, string> }
        if (typeof parsed.baseline === 'string' && parsed.seen && typeof parsed.seen === 'object') {
          setState({ baseline: parsed.baseline, seen: parsed.seen })
          return
        }
      }
      const fresh = { baseline: nowIso, seen: {} }
      window.localStorage.setItem(storageKey, JSON.stringify(fresh))
      setState(fresh)
    } catch {
      setState({ baseline: nowIso, seen: {} })
    }
  }, [storageKey])

  // A manual unread mark (null) must sort before all arrivals, including those before the first-visit baseline.
  useEffect(() => {
    if (!activeKey || activeReplyAt === undefined) return
    setState(prev => {
      const current = prev.seen[activeKey]
      if (activeReplyAt !== null && current && current >= activeReplyAt) return prev
      const next = { ...prev, seen: { ...prev.seen, [activeKey]: activeReplyAt ?? '' } }
      if (storageKey) {
        try {
          window.localStorage.setItem(storageKey, JSON.stringify(next))
        } catch {
          /* ignore quota errors */
        }
      }
      return next
    })
  }, [activeKey, activeReplyAt, storageKey])

  /** Moves several marks at once, each only forward. */
  const advance = useCallback(
    (marks: Readonly<Record<string, string>>) => {
      setState(prev => {
        const newer = Object.entries(marks).filter(([key, at]) => at > (prev.seen[key] ?? prev.baseline))
        if (newer.length === 0) return prev
        const next = { ...prev, seen: { ...prev.seen, ...Object.fromEntries(newer) } }
        if (storageKey) {
          try {
            window.localStorage.setItem(storageKey, JSON.stringify(next))
          } catch {
            /* ignore quota errors */
          }
        }
        return next
      })
    },
    [storageKey],
  )

  return useMemo(() => ({ ...state, advance }), [state, advance])
}

/** Condensed status mark & tooltip summary for pinned Agents/Rooms hidden while the 置顶 dock is collapsed. */
export function unifiedPinsFoldSummary(items: readonly UnifiedChatItem[], frozen: boolean): FoldSummary | undefined {
  if (items.length === 0) return undefined
  const counts = { waiting: 0, failed: 0, running: 0, unread: 0 }
  for (const item of items) {
    if (!frozen && (item.state === 'waiting' || item.unreadMention)) counts.waiting += 1
    else if (!frozen && item.state === 'failed') counts.failed += 1
    else if (!frozen && item.state === 'running') counts.running += 1
    else if (item.unread && !item.muted) counts.unread += 1
  }
  const kinds = (['waiting', 'failed', 'running', 'unread'] as const).filter(kind => counts[kind] > 0)
  const mark = kinds[0]
  if (mark === undefined) return undefined
  const words = kinds
    .map(kind => {
      switch (kind) {
        case 'waiting':
          return UNIFIED_COPY.waitingCount(counts.waiting)
        case 'failed':
          return UNIFIED_COPY.failedCount(counts.failed)
        case 'running':
          return UNIFIED_COPY.runningCount(counts.running)
        case 'unread':
          return UNIFIED_COPY.unreadCount(counts.unread)
      }
    })
    .join(UNIFIED_COPY.separator)
  return { mark, words }
}

function readPinsCollapsed(storageKey: string | undefined): boolean {
  if (!storageKey || typeof window === 'undefined') return false
  try {
    return window.localStorage.getItem(storageKey) === '1'
  } catch {
    return false
  }
}

/** Per-host, per-device collapsed preference for the 我的 Agent 置顶 dock (boolean UI state only). */
export function useUnifiedPinsCollapsed(hostId: string | undefined, deviceId: string): readonly [boolean, () => void] {
  const storageKey = `latch.agent-pins-collapsed.${hostId ?? ''}.${deviceId}`
  const [collapsed, setCollapsed] = useState(() => readPinsCollapsed(storageKey))
  const loadedKey = useRef(storageKey)
  useEffect(() => {
    if (loadedKey.current === storageKey) return
    loadedKey.current = storageKey
    setCollapsed(readPinsCollapsed(storageKey))
  }, [storageKey])

  const toggle = useCallback(() => {
    setCollapsed(previous => {
      const next = !previous
      try {
        if (next) window.localStorage.setItem(storageKey, '1')
        else window.localStorage.removeItem(storageKey)
      } catch {
        /* ignore quota errors */
      }
      return next
    })
  }, [storageKey])

  return [collapsed, toggle] as const
}

function readPinOrder(storageKey: string | undefined): string[] {
  if (!storageKey || typeof window === 'undefined') return []
  try {
    const raw = window.localStorage.getItem(storageKey)
    if (!raw) return []
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    return [...new Set(parsed.filter((item): item is string => typeof item === 'string' && item.length > 0))].slice(0, 128)
  } catch {
    return []
  }
}

/** Per-host custom order for the unified 置顶 dock (Agents and Rooms mixed freely via drag-and-drop). */
export function useUnifiedPinOrder(hostId: string | undefined): readonly [readonly string[], (order: readonly string[]) => void] {
  const storageKey = `latch.agent-pins-order.${hostId ?? ''}`
  const [order, setOrder] = useState<string[]>(() => readPinOrder(storageKey))
  const loadedKey = useRef(storageKey)
  useEffect(() => {
    if (loadedKey.current === storageKey) return
    loadedKey.current = storageKey
    setOrder(readPinOrder(storageKey))
  }, [storageKey])

  const saveOrder = useCallback(
    (next: readonly string[]) => {
      const cleaned = [...new Set(next.filter(key => typeof key === 'string' && key.length > 0))].slice(0, 128)
      setOrder(cleaned)
      try {
        if (cleaned.length > 0) window.localStorage.setItem(storageKey, JSON.stringify(cleaned))
        else window.localStorage.removeItem(storageKey)
      } catch {
        /* ignore quota errors */
      }
    },
    [storageKey],
  )

  return [order, saveOrder] as const
}
