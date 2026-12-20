import { useCallback, useEffect, useRef, useState } from 'react'
import type {
  AgentComputer,
  AgentReachRequests,
  LarkConversationPreview,
  AgentHome,
  AppSnapshot,
  CustomAgentDetail,
  CustomAgentList,
  MemoryProposalList,
  PluginReplySummary,
  PluginReplyView,
  ScheduleResultList,
} from '@latch-code/protocol'
import { resultsVersion } from './activity.ts'
import { hostNow } from '../core/hostClock.ts'
import { api, ApiError, errorMessage } from '../core/api.ts'
import { topicOwner } from './chat.ts'
import { findAgent, listedAgents, lockedRead, readsAgents } from './model.ts'
import { reachState } from './reach.ts'

/** A read of the Agent routes: loading, what the Host returned, locked to this device, refused for now, or failed. */
export type AgentRead<T> =
  | { state: 'loading' }
  | { state: 'ready'; value: T }
  | { state: 'locked' }
  /** A write's result is still being confirmed; the Host refuses reads until then and retries by itself. */
  | { state: 'confirming'; value?: T }
  | { state: 'missing' }
  | { state: 'failed'; message: string; value?: T }

const AGENT_READ_CACHE_LIMIT = 64
let agentDataAuthority: string | null = null
const agentReadCache = new Map<string, { version: string; value: unknown }>()

/** Purges all cached My Agent reads synchronously on Host/device/scope change or sign-out. */
export function bindAgentDataAuthority(authority: string | null): void {
  if (agentDataAuthority === authority) return
  agentDataAuthority = authority
  agentReadCache.clear()
}

function readCachedAgent<T>(path: string | null): { version: string; value: T } | undefined {
  if (agentDataAuthority === null || path === null) return undefined
  const hit = agentReadCache.get(path)
  if (!hit) return undefined
  agentReadCache.delete(path)
  agentReadCache.set(path, hit)
  return hit as { version: string; value: T }
}

function writeCachedAgent(path: string, version: string, value: unknown): void {
  if (agentDataAuthority === null) return
  agentReadCache.delete(path)
  agentReadCache.set(path, { version, value })
  while (agentReadCache.size > AGENT_READ_CACHE_LIMIT) {
    const oldest = agentReadCache.keys().next().value
    if (oldest === undefined) break
    agentReadCache.delete(oldest)
  }
}

/**
 * Reads `path` and reads it again whenever `version` changes, keeping what it showed while it does. A device without the
 * full data scope is locked without asking: the Host would refuse. Cached reads under the same authority draw on Frame 0
 * when switching between Agents and skip redundant network calls when `version` is unchanged.
 */
function useAgentRead<T>(snapshot: Pick<AppSnapshot, 'device'>, path: string | null, version: string, cache = true) {
  const locked = !readsAgents(snapshot)
  const cached = !locked && cache ? readCachedAgent<T>(path) : undefined
  const [read, setRead] = useState<AgentRead<T>>(() =>
    locked ? { state: 'locked' } : cached ? { state: 'ready', value: cached.value } : { state: 'loading' },
  )
  const shown = useRef<T | undefined>(cached?.value)
  const [attempt, setAttempt] = useState(0)
  const reloadToken = useRef(0)
  useEffect(() => {
    if (locked) {
      shown.current = undefined
      setRead({ state: 'locked' })
      return undefined
    }
    if (path === null) return undefined
    const hit = cache ? readCachedAgent<T>(path) : undefined
    const manualReload = reloadToken.current !== attempt
    reloadToken.current = attempt
    if (hit) {
      shown.current = hit.value
      setRead(previous => (previous.state === 'ready' && previous.value === hit.value ? previous : { state: 'ready', value: hit.value }))
      if (!manualReload && hit.version === version) return undefined
    }
    const controller = new AbortController()
    let retry: ReturnType<typeof setTimeout> | undefined
    api<T>(path, { signal: controller.signal })
      .then(value => {
        if (controller.signal.aborted) return
        if (cache) writeCachedAgent(path, version, value)
        shown.current = value
        setRead({ state: 'ready', value })
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return
        if (lockedRead(error)) {
          agentReadCache.clear()
          shown.current = undefined
          setRead({ state: 'locked' })
        } else if (error instanceof ApiError && error.code === 'agent-write-unknown') {
          setRead({ state: 'confirming', ...(shown.current ? { value: shown.current } : {}) })
          // The Host retries the write each second; reading again shortly after finds its answer.
          retry = setTimeout(() => {
            setAttempt(value => value + 1)
          }, 1500)
        } else if (error instanceof ApiError && (error.code === 'agent-not-found' || error.status === 404)) {
          agentReadCache.delete(path)
          shown.current = undefined
          setRead({ state: 'missing' })
        } else setRead({ state: 'failed', message: errorMessage(error), ...(shown.current ? { value: shown.current } : {}) })
      })
    return () => {
      controller.abort()
      clearTimeout(retry)
    }
  }, [locked, path, version, attempt, cache])
  const reload = useCallback(() => {
    setAttempt(value => value + 1)
  }, [])
  return { read, reload }
}

/** What the snapshot says of the Agents, so the list is read again when any of them changes. */
export function agentsVersion(snapshot: Pick<AppSnapshot, 'customAgents' | 'generalAgent' | 'tasks' | 'agentProposals'>): string {
  const agents =
    listedAgents(snapshot)
      ?.map(agent => `${agent.id}:${agent.revision}:${agent.memoryCount}:${agent.available}:${agent.canAutomate}`)
      .join() ?? '-'
  const proposals = Object.entries(snapshot.agentProposals ?? {})
    .map(([owner, state]) => `${owner}:${state.pending}:${state.at}`)
    .join()
  return `${agents}|${proposals}|${snapshot.customAgents === undefined ? 'absent' : 'present'}`
}

/** An owner's memory proposals, read again whenever the snapshot says they changed. Null `owner` reads nothing. */
export function useProposals(snapshot: Pick<AppSnapshot, 'device' | 'customAgents' | 'agentProposals'>, owner: string | null) {
  const state = owner === null ? undefined : snapshot.agentProposals?.[owner]
  const version = `${state?.pending ?? 0}:${state?.at ?? ''}:${snapshot.customAgents === undefined ? 'absent' : 'present'}`
  return useAgentRead<MemoryProposalList>(snapshot, owner === null ? null : `custom-agents/${encodeURIComponent(owner)}/proposals`, version)
}

/**
 * 「谁能找它」: the outside requests an Agent holds for its owner. Asked for only while the snapshot says it holds any,
 * and again when that changes; an Agent that holds none costs no request. Never cached: the lines are outside content.
 */
export function useReachRequests(snapshot: Pick<AppSnapshot, 'device' | 'agentReach' | 'catalog'>, owner: string | null) {
  const state = owner === null ? undefined : reachState(snapshot, owner)
  const path = state && owner !== null ? `custom-agents/${encodeURIComponent(owner)}/reach` : null
  const { read, reload } = useAgentRead<AgentReachRequests>(
    snapshot,
    path,
    `${state?.held ?? 0}:${state?.at ?? ''}:${state?.dropped ?? 0}`,
    false,
  )
  // What was read stays in the hook after the last request is gone; the snapshot says when to stop showing it.
  const value = path !== null && 'value' in read ? read.value : undefined
  return { requests: value?.requests ?? [], dropped: value?.dropped ?? 0, reload }
}

/** Private previews belong only to the currently connected Host; cached strictly in memory per authority (purged on switch/lock) so revisiting Overview never flickers. */
export function useLarkConversations(snapshot: AppSnapshot, active: boolean) {
  const enabled =
    active && snapshot.catalog?.features?.larkConversations === true && readsAgents(snapshot) && snapshot.device.scopes.includes('view')
  const version = snapshot.pluginTopics?.map(row => `${row.sessionId}:${row.receivedAt}`).join('|') ?? ''
  const result = useAgentRead<{ conversations: LarkConversationPreview[] }>(
    snapshot,
    enabled ? 'lark-conversations' : null,
    `${version}|${snapshot.sourceReplyRevision ?? ''}`,
    true,
  )
  return {
    conversations: enabled && result.read.state === 'ready' ? result.read.value.conversations : [],
    loading: enabled && result.read.state === 'loading',
  }
}

type SourceReplySnapshot = Pick<AppSnapshot, 'device' | 'sourceReplyAttention' | 'sourceReplyRevision'>
type ReplyList = { replies: PluginReplySummary[] }
type ReplyDetail = { reply: PluginReplyView }

const replyListPath = (sessionId: string) => `tasks/${encodeURIComponent(sessionId)}/source-replies`
export const sourceReplyPath = ({ sessionId, id }: Pick<PluginReplyView, 'sessionId' | 'id'>) =>
  `${replyListPath(sessionId)}/${encodeURIComponent(id)}`

/** A changed draft, settled turn or delivery can update the topic list and the open review independently. */
function useReplyRead<T extends ReplyList | ReplyDetail>(
  snapshot: SourceReplySnapshot,
  sessionId: string | null,
  path: string | null,
  sessionVersion: string,
  connected: boolean,
) {
  const drafts =
    snapshot.sourceReplyAttention
      ?.filter(item => item.sessionId === sessionId)
      .map(item => `${item.id}:${item.revision}`)
      .join() ?? ''
  // A draft can be both approved and sent while this screen is closed, leaving no item in the attention list.
  const result = useAgentRead<T>(snapshot, path, `${sessionVersion}|${drafts}|${snapshot.sourceReplyRevision ?? ''}`, false)
  const value = 'value' in result.read ? result.read.value : undefined
  const rows = value && ('replies' in value ? value.replies : [value.reply])
  const own = rows?.filter(row => row.sessionId === sessionId)
  const sending = own?.some(row => row.status === 'sending')
  const deadline = Math.min(
    ...(own ?? []).filter(row => row.status === 'draft' || row.status === 'available').map(row => Date.parse(row.expiresAt)),
  )
  const reload = result.reload
  useEffect(() => {
    if (!connected || !path) return
    if (sending) {
      // Start the next check only after the previous read settles, including on a slow link.
      const timer = window.setTimeout(reload, 2500)
      return () => window.clearTimeout(timer)
    }
    if (Number.isFinite(deadline)) {
      const timer = window.setTimeout(reload, Math.max(1000, Math.min(deadline - hostNow(), 2_147_483_647)))
      return () => window.clearTimeout(timer)
    }
  }, [connected, path, sending, deadline, reload, result.read])
  return result
}

export function useSourceReplies(snapshot: SourceReplySnapshot, sessionId: string | null, version: string, connected: boolean) {
  return useReplyRead<ReplyList>(snapshot, sessionId, sessionId && `${replyListPath(sessionId)}?summary=1`, version, connected)
}

/** A visible transcript turn only re-reads when its own delivery or body changes. */
export function useTranscriptSourceReply(device: AppSnapshot['device'], row: PluginReplySummary, visible: boolean) {
  return useAgentRead<ReplyDetail>(
    { device },
    visible && device.scopes.includes('view') ? sourceReplyPath(row) : null,
    `${row.status}:${row.revision}`,
    false,
  )
}

export function useSourceReply(
  snapshot: SourceReplySnapshot,
  target: Pick<PluginReplyView, 'sessionId' | 'id'> | null,
  version: string,
  connected: boolean,
) {
  return useReplyRead<ReplyDetail>(snapshot, target?.sessionId ?? null, target && sourceReplyPath(target), version, connected)
}

/** An owner's result cards still waiting for a topic, read again whenever the snapshot says its cards changed. */
export function useWaitingResults(snapshot: Pick<AppSnapshot, 'device' | 'customAgents' | 'agentResults'>, owner: string | null) {
  return useAgentRead<ScheduleResultList>(
    snapshot,
    owner === null ? null : `custom-agents/${encodeURIComponent(owner)}/results`,
    owner === null ? '' : resultsVersion(snapshot, owner),
  )
}

/**
 * 「电脑」 of an owner: read again whenever the snapshot's computer state or that owner's schedules change (a missed time
 * or a run moves `lastRun`).
 */
export function computerVersion(snapshot: Pick<AppSnapshot, 'computer' | 'automations' | 'customAgents'>, owner: string): string {
  const schedules =
    snapshot.automations
      ?.filter(item => item.customAgentId === owner)
      .map(item => `${item.id}:${item.revision}:${item.lastRun?.at ?? ''}:${item.lastRun?.state ?? ''}`)
      .join() ?? '-'
  return `${JSON.stringify(snapshot.computer ?? null)}|${schedules}|${snapshot.customAgents === undefined ? 'absent' : 'present'}`
}

export function useAgentComputer(
  snapshot: Pick<AppSnapshot, 'device' | 'computer' | 'automations' | 'customAgents'>,
  owner: string | null,
) {
  return useAgentRead<AgentComputer>(
    snapshot,
    owner === null ? null : `custom-agents/${encodeURIComponent(owner)}/computer`,
    owner === null ? '' : computerVersion(snapshot, owner),
  )
}

export function useAgentList(
  snapshot: Pick<AppSnapshot, 'device' | 'customAgents' | 'generalAgent' | 'tasks' | 'agentProposals'>,
  enabled = true,
) {
  return useAgentRead<CustomAgentList>(snapshot, enabled ? 'custom-agents' : null, enabled ? agentsVersion(snapshot) : '')
}

export function useAgentHome(snapshot: Pick<AppSnapshot, 'device' | 'customAgents' | 'generalAgent' | 'tasks'>, owner: string) {
  const assigned = findAgent(snapshot, owner)?.home
  const topics = snapshot.tasks.filter(task => topicOwner(task) === owner)
  const result = useAgentRead<AgentHome>(
    snapshot,
    `custom-agents/${encodeURIComponent(owner)}/home`,
    `${snapshot.device.id}:${assigned ?? ''}:${topics.map(topic => topic.id).join(',')}`,
  )
  const value = readsAgents(snapshot) && 'value' in result.read ? result.read.value : undefined
  return { ...result, value: value?.owner === owner ? value : undefined }
}

/** An Agent's detail. A kept 通用's answer carries the same `agent` record as any other (and `general` for older pages). */
export type AgentDetailValue = { kind: 'custom'; detail: CustomAgentDetail }

export function useAgentDetail(
  snapshot: Pick<AppSnapshot, 'device' | 'customAgents' | 'generalAgent' | 'tasks' | 'agentProposals'>,
  id: string | null,
) {
  const path = id === null || id === 'new' ? null : `custom-agents/${encodeURIComponent(id)}`
  const { read, reload } = useAgentRead<CustomAgentDetail>(snapshot, path, agentsVersion(snapshot))
  const value: AgentDetailValue | undefined = 'value' in read && read.value ? { kind: 'custom', detail: read.value } : undefined
  // A detail read for another Agent than the one shown now is not shown.
  return { read, value: value?.detail.agent.id === id ? value : undefined, reload }
}
