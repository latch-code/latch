import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { AgentAvatar, AgentRoomDetail, AgentRoomSummary, AppSnapshot, CustomAgent, CustomAgentSummary } from '@latch-code/protocol'
import { api, ApiError, errorMessage, newRequestId } from '../core/api.ts'
import { currentLocale, defineCopy } from '../core/i18n.ts'
import { listedAgents } from './model.ts'
import type { RosterRow, RosterState } from './roster.ts'
import { AGENT_SPACE_COPY } from './spaceCopy.ts'

export const UNIFIED_COPY = defineCopy(
  {
    pinned: '置顶',
    chats: '聊天',
    pin: '置顶',
    unpin: '取消置顶',
    expandPins: (count: number) => `展开全部 ${count} 个置顶`,
    collapsePins: '收起',
    yesterday: '昨天',
    you: '你',
    roomGroupBadge: '群',
    roomEmpty: '暂无消息',
    roomRunningSingle: (name: string) => `${name} 正在回复…`,
    roomRunningMulti: (count: number) => `${count} 位成员并行回复中…`,
    roomWaiting: '等你处理',
    roomFailed: '回应失败',
    noChatsYet: '还没聊过',
    pinnedToast: '已置顶',
    unpinnedToast: '已取消置顶',
  },
  {
    pinned: 'Pinned',
    chats: 'Chats',
    pin: 'Pin',
    unpin: 'Unpin',
    expandPins: (count: number) => `Show all ${count} pinned`,
    collapsePins: 'Collapse',
    yesterday: 'Yesterday',
    you: 'You',
    roomGroupBadge: 'Room',
    roomEmpty: 'No messages yet',
    roomRunningSingle: (name: string) => `${name} is replying…`,
    roomRunningMulti: (count: number) => `${count} members replying…`,
    roomWaiting: 'Needs you',
    roomFailed: 'Reply failed',
    noChatsYet: 'No messages yet',
    pinnedToast: 'Pinned',
    unpinnedToast: 'Unpinned',
  },
)

/** Cached Intl formatters so formatting IM timestamps in a list allocates zero Intl objects per render. */
const fmtCache = new Map<string, Intl.DateTimeFormat>()
function cachedFmt(key: string, locale: string, options: Intl.DateTimeFormatOptions): Intl.DateTimeFormat {
  const full = `${locale}:${key}`
  let hit = fmtCache.get(full)
  if (!hit) {
    hit = new Intl.DateTimeFormat(locale, options)
    fmtCache.set(full, hit)
  }
  return hit
}

/** Formats an ISO timestamp like a real IM app: `21:02` today, `昨天`, `周一` within 6 days, else `12/15`. */
export function formatImTime(iso: string | undefined, nowMs: number): string {
  if (!iso) return ''
  const ts = Date.parse(iso)
  if (!Number.isFinite(ts)) return ''
  const locale = currentLocale() === 'en' ? 'en-US' : 'zh-CN'
  const date = new Date(ts)
  const now = new Date(nowMs)
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime()
  const diffDays = Math.floor((startOfToday - new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime()) / 86_400_000)
  if (diffDays === 0) {
    return cachedFmt('hm', locale, { hour: '2-digit', minute: '2-digit', hour12: false }).format(date)
  }
  if (diffDays === 1) return UNIFIED_COPY.yesterday
  if (diffDays > 1 && diffDays < 7) {
    return cachedFmt('wd', locale, { weekday: 'short' }).format(date)
  }
  return cachedFmt('md', locale, { month: 'numeric', day: 'numeric' }).format(date)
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
  /** True if the last settled message was authored by another party (Agent/Room reply) rather than the person. */
  readonly lastReplyAt?: string
  readonly lastReplyFromOther: boolean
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
}

function avatarSig(avatar: AgentAvatar | 'unknown'): string {
  if (avatar === 'unknown') return 'u'
  if (avatar.kind === 'matrix') return `m:${avatar.icon}:${avatar.tone ?? 'spark'}:${avatar.hue}`
  if (avatar.kind === 'image') return `i:${avatar.image.slice(0, 8)}:${avatar.hue}`
  return `f:${avatar.bracket}:${avatar.eyes}:${avatar.hue}`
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
}

/**
 * Single O(A + R) pass merging 1:1 Personal Agents and Agent Chat Rooms into:
 * - `pinned`: unified top icon grid (Agents + Rooms together, stable pin order by `pinnedAt` ascending)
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
}: BuildUnifiedChatsInput): { pinned: UnifiedChatItem[]; feed: UnifiedChatItem[] } {
  const agents = listedAgents(snapshot) ?? []
  const agentById = new Map<string, CustomAgentSummary>()
  for (const a of agents) agentById.set(a.id, a)

  const chats = snapshot.agentChats ?? {}
  const items: UnifiedChatItem[] = []
  let order = 0

  for (const row of rows) {
    const key = `agent:${row.id}`
    const summary = agentById.get(row.id)
    const optPin = optimisticPins[key]
    const pinnedAt = optPin !== undefined ? (optPin ?? undefined) : summary?.pinnedAt
    const slot = chats[row.id]
    const last = slot?.state === 'ready' ? slot.lastMessage : undefined
    const activityAt = last?.at ?? row.updatedAt
    const lastReplyFromOther = last ? last.role === 'assistant' : false

    let previewPrefix: string | undefined
    let previewText: string
    let previewTone: UnifiedChatItem['previewTone']
    if (row.state === 'running' && !frozen) {
      previewText = row.word?.words ?? AGENT_SPACE_COPY.running
      previewTone = 'running'
    } else if (row.state === 'failed' && !frozen && !last) {
      previewText = UNIFIED_COPY.roomFailed
      previewTone = 'failed'
    } else if (last?.preview) {
      previewPrefix = last.role === 'user' ? UNIFIED_COPY.you : undefined
      previewText = last.preview
    } else if (row.unavailable) {
      previewText = AGENT_SPACE_COPY.cannotStart
    } else {
      previewText = row.duty || UNIFIED_COPY.noChatsYet
    }

    const seenAt = seenMap[key] ?? seenBaseline
    const unread = Boolean(key !== activeKey && last?.at && lastReplyFromOther && (!seenAt || last.at > seenAt))

    items.push({
      kind: 'agent',
      key,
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
      : room.pausedReason === 'relay-limit'
        ? 'waiting'
        : room.activeSpeaker || (room.activeSpeakers && room.activeSpeakers.length > 0)
          ? 'running'
          : 'idle'

    const last = room.lastMessage
    const speakers = room.activeSpeakers?.length ? room.activeSpeakers : room.activeSpeaker ? [room.activeSpeaker] : []
    // Real IM ordering uses last actual message timestamp (or creation time for brand-new empty rooms),
    // never jumping an idle room simply because the user pinned or renamed it.
    const activityAt =
      speakers[0]?.startedAt && (!last?.at || speakers[0].startedAt > last.at) ? speakers[0].startedAt : (last?.at ?? room.createdAt)
    const lastReplyFromOther = last ? last.authorKind !== 'person' : false

    let previewPrefix: string | undefined
    let previewText: string
    let previewTone: UnifiedChatItem['previewTone']
    if (state === 'waiting' && !frozen) {
      previewText = UNIFIED_COPY.roomWaiting
      previewTone = 'waiting'
    } else if (state === 'running' && !frozen) {
      if (speakers.length > 1) {
        previewText = UNIFIED_COPY.roomRunningMulti(speakers.length)
      } else {
        const who = speakers[0] ? (agentById.get(speakers[0].agentId)?.name ?? 'Agent') : 'Agent'
        previewText = UNIFIED_COPY.roomRunningSingle(who)
      }
      previewTone = 'running'
    } else if (state === 'failed' && !frozen && !last) {
      previewText = UNIFIED_COPY.roomFailed
      previewTone = 'failed'
    } else if (last?.preview) {
      if (last.authorKind === 'person') {
        previewPrefix = UNIFIED_COPY.you
      } else if (last.authorKind === 'agent') {
        previewPrefix = (last.authorAgentId ? agentById.get(last.authorAgentId)?.name : undefined) ?? last.authorName ?? 'Agent'
      }
      previewText = last.preview
    } else {
      previewText = UNIFIED_COPY.roomEmpty
    }

    const memberAvatars: Array<AgentAvatar | 'unknown'> = []
    const sigParts: string[] = []
    for (let i = 0; i < room.memberIds.length && memberAvatars.length < 4; i++) {
      const m = agentById.get(room.memberIds[i]!)
      const av: AgentAvatar | 'unknown' = m?.avatar ?? 'unknown'
      memberAvatars.push(av)
      sigParts.push(avatarSig(av))
    }

    const seenAt = seenMap[key] ?? seenBaseline
    const unread = Boolean(key !== activeKey && last?.at && lastReplyFromOther && (!seenAt || last.at > seenAt))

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
      ...(last?.at ? { lastReplyAt: last.at } : {}),
      lastReplyFromOther,
      room,
      revision: room.revision,
      memberAvatars,
      memberSignature: sigParts.join('|'),
      baseOrder: order++,
    })
  }

  // Unified Pinned Grid: Agents & Rooms together, ordered by pin time ascending (stable grid positions).
  const pinned = items
    .filter(item => Boolean(item.pinnedAt))
    .toSorted((a, b) => (a.pinnedAt ?? '').localeCompare(b.pinnedAt ?? '') || a.baseOrder - b.baseOrder)

  // Unified IM Feed: real recent-reply ordering (newest activity first; never-chatted items keep stable order below).
  const feed = [...items].sort((a, b) => {
    const aHas = Boolean(a.activityAt)
    const bHas = Boolean(b.activityAt)
    if (aHas && bHas && a.activityAt !== b.activityAt) return b.activityAt!.localeCompare(a.activityAt!)
    if (aHas !== bHas) return aHas ? -1 : 1
    return a.baseOrder - b.baseOrder
  })

  return { pinned, feed }
}

// ---- Host Pin API Helpers (with 409 single-retry for instant, conflict-free pinning) ----

export async function pinAgentOnHost(agentId: string, baseRevision: number, pinned: boolean): Promise<void> {
  const send = (rev: number) =>
    api<{ agent: CustomAgent }>(`custom-agents/${encodeURIComponent(agentId)}`, {
      method: 'PATCH',
      body: { requestId: newRequestId(), baseRevision: rev, pinned },
    })
  try {
    await send(baseRevision)
  } catch (cause) {
    if (cause instanceof ApiError && cause.status === 409) {
      const latest = await api<{ agent: CustomAgent }>(`custom-agents/${encodeURIComponent(agentId)}`)
      await send(latest.agent.revision)
      return
    }
    throw cause
  }
}

export async function pinAgentRoomOnHost(roomId: string, baseRevision: number, pinned: boolean): Promise<void> {
  const send = (rev: number) =>
    api<AgentRoomDetail>(`agent-rooms/${encodeURIComponent(roomId)}`, {
      method: 'PATCH',
      body: { requestId: newRequestId(), baseRevision: rev, pinned },
    })
  try {
    await send(baseRevision)
  } catch (cause) {
    if (cause instanceof ApiError && cause.status === 409) {
      const latest = await api<AgentRoomDetail>(`agent-rooms/${encodeURIComponent(roomId)}?limit=1`)
      await send(latest.room.revision)
      return
    }
    throw cause
  }
}

/** Optimistic unified pin controller: updates the Pinned Grid in 0ms while syncing to Host in background. */
export function useUnifiedPins(onRefresh: () => void, onError: (message: string) => void) {
  const [optimistic, setOptimistic] = useState<Record<string, string | null>>({})
  const inFlight = useRef(new Set<string>())

  const togglePin = useCallback(
    async (item: Pick<UnifiedChatItem, 'kind' | 'key' | 'id' | 'pinnedAt' | 'revision'>) => {
      if (inFlight.current.has(item.key) || item.revision === undefined) return
      const nextPinned = !item.pinnedAt
      const stamp = nextPinned ? new Date().toISOString() : null
      inFlight.current.add(item.key)
      setOptimistic(prev => ({ ...prev, [item.key]: stamp }))
      try {
        if (item.kind === 'agent') {
          await pinAgentOnHost(item.id, item.revision, nextPinned)
        } else {
          await pinAgentRoomOnHost(item.id, item.revision, nextPinned)
        }
        onRefresh()
      } catch (cause) {
        onError(errorMessage(cause))
      } finally {
        inFlight.current.delete(item.key)
        setOptimistic(prev => {
          if (!(item.key in prev)) return prev
          const copy = { ...prev }
          delete copy[item.key]
          return copy
        })
      }
    },
    [onRefresh, onError],
  )

  return { optimisticPins: optimistic, togglePin }
}

/** Per-host seen-timestamp store so unread dots vanish the instant the user views that Agent or Room. */
export function useUnifiedSeen(hostId: string | undefined, activeKey: string | undefined, items: readonly UnifiedChatItem[]) {
  const storageKey = hostId ? `latch.agent-im-seen.${hostId}` : undefined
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

  // Clear unread immediately whenever an item is currently open and has a newer `lastReplyAt`.
  const activeItem = useMemo(() => (activeKey ? items.find(i => i.key === activeKey) : undefined), [activeKey, items])
  const activeReplyAt = activeItem?.lastReplyAt
  useEffect(() => {
    if (!activeKey || !activeReplyAt) return
    setState(prev => {
      const current = prev.seen[activeKey]
      if (current && current >= activeReplyAt) return prev
      const next = { ...prev, seen: { ...prev.seen, [activeKey]: activeReplyAt } }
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

  return state
}
