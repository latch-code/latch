import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { registerAuthorityHandler } from '../core/authorityRegistry.ts'
import type {
  AgentLearning,
  AgentLearningOverview,
  SessionSkillUse,
  AgentComputer,
  AgentReachRequests,
  AgentUserProfile,
  LarkConversationPreview,
  AgentHome,
  AppSnapshot,
  CustomAgent,
  CustomAgentDetail,
  CustomAgentList,
  MemoryProposalList,
  PluginReplySummary,
  PluginReplyView,
  ScheduleResultList,
} from '@latch-code/protocol'
import { resultsVersion } from './activity.ts'
import { hostNow } from '../core/hostClock.ts'
import { ApiError, errorMessage, type HostApi } from '../core/api.ts'
import { useApi } from '../core/hostScope.tsx'
import { topicOwner } from './chat.ts'
import { findAgent, listedAgents, lockedRead, readsAgents } from './model.ts'
import { reachState } from './reach.ts'

/** A read of the Agent routes: loading, what the Host returned, locked to this device, refused for now, or failed. */
export type AgentRead<T> =
  | { state: 'loading'; value?: T }
  | { state: 'ready'; value: T }
  | { state: 'locked' }
  /** A write's result is still being confirmed; the Host refuses reads until then and retries by itself. */
  | { state: 'confirming'; value?: T }
  | { state: 'missing' }
  | { state: 'failed'; message: string; value?: T }

const AGENT_READ_CACHE_LIMIT = 64
let agentDataAuthority: string | null = null
const agentReadCache = new Map<string, { version: string; value: unknown }>()
const authorityClearListeners = new Set<() => void>()
const agentEvictListeners = new Set<(api: HostApi, agentId: string) => void>()

/** Registers a module-level cache to clear synchronously whenever the Host/device/scope authority changes. */
export function registerAgentDataCache(clear: () => void): void {
  authorityClearListeners.add(clear)
}

/** Registers a module-level cache hook to evict a single Agent when it is deleted. */
export function registerAgentEvict(evict: (api: HostApi, agentId: string) => void): void {
  agentEvictListeners.add(evict)
}

/** Current Host/device/scope cache authority, or null when disconnected / locked. */
export function currentAgentDataAuthority(): string | null {
  return agentDataAuthority
}

/** Purges all cached My Agent reads synchronously on Host/device/scope change or sign-out. */
export function bindAgentDataAuthority(authority: string | null): void {
  if (agentDataAuthority === authority) return
  agentDataAuthority = authority
  agentReadCache.clear()
  for (const clear of authorityClearListeners) clear()
}
registerAuthorityHandler(bindAgentDataAuthority)

/** Evicts cached reads for a deleted Agent (detail, proposals, results, computer, home) and the agent list. */
export function evictAgentData(api: HostApi, agentId: string): void {
  const prefix = `${api.scope}custom-agents/${encodeURIComponent(agentId)}`
  agentReadCache.delete(`${api.scope}custom-agents`)
  agentReadCache.delete(`${api.scope}custom-agents/learning-overview`)
  agentReadCache.delete(`${api.scope}lark-conversations`)
  for (const key of agentReadCache.keys()) {
    if (key === prefix || key.startsWith(`${prefix}/`)) agentReadCache.delete(key)
  }
  for (const evict of agentEvictListeners) evict(api, agentId)
}

/** Merges a freshly saved CustomAgent record into an existing CustomAgentDetail without dropping summary metrics. */
export function mergeSavedAgent(previous: CustomAgentDetail, saved: CustomAgent): CustomAgentDetail {
  const { memoryCount, memoryStamp, sessionCount, available, unavailableReason, canAutomate, generalFacts } = previous.agent
  const nextAgent: CustomAgentDetail['agent'] = {
    ...saved,
    ...(saved.persona?.style ? { voiceStyle: saved.persona.style } : {}),
    skillCount: saved.skills.length + (saved.ownSkills?.length ?? 0),
    memoryCount,
    ...(memoryStamp !== undefined ? { memoryStamp } : {}),
    sessionCount,
    available,
    ...(unavailableReason !== undefined ? { unavailableReason } : {}),
    canAutomate,
    ...(generalFacts !== undefined ? { generalFacts } : {}),
  }
  return { ...previous, agent: nextAgent }
}

function readCachedAgent<T>(key: string | null): { version: string; value: T } | undefined {
  if (agentDataAuthority === null || key === null) return undefined
  const hit = agentReadCache.get(key)
  if (!hit) return undefined
  agentReadCache.delete(key)
  agentReadCache.set(key, hit)
  return hit as { version: string; value: T }
}

function writeCachedAgent(key: string, version: string, value: unknown): void {
  if (agentDataAuthority === null) return
  agentReadCache.delete(key)
  agentReadCache.set(key, { version, value })
  while (agentReadCache.size > AGENT_READ_CACHE_LIMIT) {
    const oldest = agentReadCache.keys().next().value
    if (oldest === undefined) break
    agentReadCache.delete(oldest)
  }
}

/**
 * Reads `path` again when `version` changes. Shared reads reuse a cache within this authority. A panel may instead
 * retain its own visible rows during a refresh, without ever adding their contents to the shared cache. External
 * requests and replies have no retention. A device without full data scope is locked without asking.
 */
function useAgentRead<T>(
  snapshot: Pick<AppSnapshot, 'device'>,
  path: string | null,
  version: string,
  retention: 'shared' | 'none' | { panel: string } = 'shared',
  shouldAdopt?: (previous: T | undefined, next: T) => boolean,
) {
  const api = useApi()
  const cache = retention === 'shared'
  const panel = typeof retention === 'object' ? retention.panel : null
  const key = path === null ? null : api.scope + path + (panel === null ? '' : '\0' + panel)
  const authority = agentDataAuthority
  const readScope = useRef({ authority, key })
  const completed = useRef<string | undefined>(undefined)
  const locked = !readsAgents(snapshot)
  const cached = !locked && cache ? readCachedAgent<T>(key) : undefined
  const [read, setRead] = useState<AgentRead<T>>(() =>
    locked ? { state: 'locked' } : cached ? { state: 'ready', value: cached.value } : { state: 'loading' },
  )
  const shown = useRef<T | undefined>(cached?.value)
  const shownKey = useRef<string | null>(key)
  if (shownKey.current !== key) {
    shownKey.current = key
    shown.current = cached?.value
  }
  const adoptGuard = useRef(shouldAdopt)
  adoptGuard.current = shouldAdopt
  const [attempt, setAttempt] = useState(0)
  const reloadToken = useRef(0)
  useEffect(() => {
    const keepRows = panel !== null && authority !== null && readScope.current.authority === authority && readScope.current.key === key
    readScope.current = { authority, key }
    if (locked) {
      shown.current = undefined
      setRead(previous => (previous.state === 'locked' ? previous : { state: 'locked' }))
      return undefined
    }
    if (path === null || key === null) {
      shown.current = undefined
      if (panel !== null)
        setRead(previous => (previous.state === 'loading' && previous.value === undefined ? previous : { state: 'loading' }))
      return undefined
    }
    const hit = cache ? readCachedAgent<T>(key) : undefined
    const manualReload = reloadToken.current !== attempt
    reloadToken.current = attempt
    if (hit) {
      shown.current = hit.value
      setRead(previous => (previous.state === 'ready' && previous.value === hit.value ? previous : { state: 'ready', value: hit.value }))
      if (!manualReload && hit.version === version) return undefined
    } else if (keepRows && shown.current !== undefined) {
      const value = shown.current
      setRead({ state: 'loading', value })
    } else {
      shown.current = undefined
      setRead(previous => (previous.state === 'loading' && previous.value === undefined ? previous : { state: 'loading' }))
    }
    const controller = new AbortController()
    let retry: ReturnType<typeof setTimeout> | undefined
    api<T>(path, { signal: controller.signal })
      .then(value => {
        if (controller.signal.aborted || authority !== agentDataAuthority) return
        if (adoptGuard.current && !adoptGuard.current(shown.current, value)) return
        completed.current = version
        if (cache) writeCachedAgent(key, version, value)
        shown.current = value
        setRead({ state: 'ready', value })
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted || authority !== agentDataAuthority) return
        // A private panel keeps its previous result only while the replacement is in flight.
        if (panel !== null) shown.current = undefined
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
          agentReadCache.delete(key)
          shown.current = undefined
          setRead({ state: 'missing' })
        } else setRead({ state: 'failed', message: errorMessage(error), ...(shown.current ? { value: shown.current } : {}) })
      })
    return () => {
      controller.abort()
      clearTimeout(retry)
    }
  }, [api, locked, path, key, version, attempt, cache, panel, authority])
  const reload = useCallback(() => {
    setAttempt(value => value + 1)
  }, [])
  const update = useCallback(
    (transform: (previous: T) => T) => {
      if (locked || key === null || authority !== agentDataAuthority) return
      setRead(previous => {
        if (!('value' in previous) || !previous.value) return previous
        const next = transform(previous.value)
        if (next === previous.value) return previous
        shown.current = next
        if (cache) writeCachedAgent(key, version, next)
        return { state: 'ready', value: next }
      })
    },
    [locked, key, version, cache, authority],
  )
  // A mounted shell can survive a Host restart or a change in the device's scopes.
  // Disabling a read must hide its last value even after the effect has adopted the null key.
  const current = key !== null && readScope.current.authority === authority && readScope.current.key === key
  const visible: AgentRead<T> = locked
    ? { state: 'locked' }
    : current
      ? read
      : cached
        ? { state: 'ready', value: cached.value }
        : { state: 'loading' }
  return {
    read: visible,
    reload,
    update,
    fresh: current && visible.state === 'ready' && (cache ? cached?.version : completed.current) === version,
  }
}

/** What the snapshot says of the Agents, so the list is read again when any of them changes. */
export function agentsVersion(
  snapshot: Pick<AppSnapshot, 'customAgents' | 'generalAgent' | 'tasks' | 'agentProposals'> & Partial<Pick<AppSnapshot, 'catalog'>>,
): string {
  const agents =
    listedAgents(snapshot)
      ?.map(
        agent =>
          `${agent.id}:${agent.revision}:${agent.memoryCount}:${agent.memoryStamp ?? ''}:${agent.available}:${agent.canAutomate}:${agent.workComputer?.hostId ?? ''}`,
      )
      .join() ?? '-'
  const proposals = Object.entries(snapshot.agentProposals ?? {})
    .map(([owner, state]) => `${owner}:${state.pending}:${state.at}`)
    .join()
  const catalogSig = snapshot.catalog
    ? `${snapshot.catalog.harnesses.map(item => `${item.id}:${item.status}`).join()}/${snapshot.catalog.skills?.map(item => item.id).join() ?? ''}/${snapshot.catalog.uiPanels?.map(item => item.id).join() ?? ''}`
    : ''
  return `${agents}|${proposals}|${catalogSig}|${snapshot.customAgents === undefined ? 'absent' : 'present'}`
}

/** An owner's memory proposals, read again whenever the snapshot says they changed. Null `owner` reads nothing. */
export function useProposals(
  snapshot: Pick<AppSnapshot, 'device' | 'customAgents' | 'agentProposals'> & Partial<Pick<AppSnapshot, 'generalAgent'>>,
  owner: string | null,
) {
  const state = owner === null ? undefined : snapshot.agentProposals?.[owner]
  const found = owner === null ? undefined : findAgent(snapshot, owner)
  const version = `${found?.revision ?? 'missing'}:${found?.memoryStamp ?? ''}:${state?.pending ?? 0}:${state?.suggestions ?? 0}:${state?.at ?? ''}:${snapshot.customAgents === undefined ? 'absent' : 'present'}`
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
    'none',
  )
  // What was read stays in the hook after the last request is gone; the snapshot says when to stop showing it.
  const value = path !== null && 'value' in read ? read.value : undefined
  return { requests: value?.requests ?? [], dropped: value?.dropped ?? 0, failed: path !== null && read.state === 'failed', reload }
}

type Inbox = { conversations: LarkConversationPreview[] }
const noPreviews: LarkConversationPreview[] = []

/** The sidebar, workbench and visible source chips share one private inbox read per version. */
export function useLarkConversations(snapshot: AppSnapshot, active: boolean) {
  const enabled =
    active
    && !!snapshot.pluginTopics?.length
    && snapshot.catalog?.features?.larkConversations === true
    && readsAgents(snapshot)
    && snapshot.device.scopes.includes('view')
  // A reordered task list does not change which messages the Host may show.
  const topics = useMemo(
    () =>
      enabled
        ? snapshot
            .pluginTopics!.map(row => `${row.sessionId}:${row.receivedAt}`)
            .sort()
            .join('|')
        : '',
    [enabled, snapshot.pluginTopics],
  )
  const { read, reload } = useAgentRead<Inbox>(
    snapshot,
    enabled ? 'lark-conversations' : null,
    `${topics}|${snapshot.sourceReplyRevision ?? ''}`,
  )
  return {
    conversations: enabled && read.state === 'ready' ? read.value.conversations : noPreviews,
    loading: enabled && read.state === 'loading',
    failed: enabled && read.state === 'failed',
    reload,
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
  const api = useApi()
  const drafts =
    snapshot.sourceReplyAttention
      ?.filter(item => item.sessionId === sessionId)
      .map(item => `${item.id}:${item.revision}`)
      .join() ?? ''
  // A draft can be both approved and sent while this screen is closed, leaving no item in the attention list.
  const result = useAgentRead<T>(snapshot, path, `${sessionVersion}|${drafts}|${snapshot.sourceReplyRevision ?? ''}`, 'none')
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
      const timer = window.setTimeout(reload, Math.max(1000, Math.min(deadline - hostNow(api), 2_147_483_647)))
      return () => window.clearTimeout(timer)
    }
  }, [api, connected, path, sending, deadline, reload, result.read])
  return { read: result.read, reload: result.reload, fresh: result.fresh }
}

export function useSourceReplies(snapshot: SourceReplySnapshot, sessionId: string | null, version: string, connected: boolean) {
  return useReplyRead<ReplyList>(snapshot, sessionId, sessionId && `${replyListPath(sessionId)}?summary=1`, version, connected)
}

/** A visible transcript turn only re-reads when its own delivery or body changes. */
export function useTranscriptSourceReply(device: AppSnapshot['device'], row: PluginReplySummary, visible: boolean) {
  const { read, reload } = useAgentRead<ReplyDetail>(
    { device },
    visible && device.scopes.includes('view') ? sourceReplyPath(row) : null,
    `${row.status}:${row.revision}`,
    'none',
  )
  return { read, reload }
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
export function useWaitingResults(
  snapshot: Pick<AppSnapshot, 'device' | 'customAgents' | 'agentResults'> & Partial<Pick<AppSnapshot, 'generalAgent'>>,
  owner: string | null,
) {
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
export function computerVersion(
  snapshot: Pick<AppSnapshot, 'computer' | 'automations' | 'customAgents'> & Partial<Pick<AppSnapshot, 'generalAgent'>>,
  owner: string,
): string {
  const agent = findAgent(snapshot, owner)
  const schedules =
    snapshot.automations
      ?.filter(item => item.customAgentId === owner)
      .map(item => `${item.id}:${item.revision}:${item.lastRun?.at ?? ''}:${item.lastRun?.state ?? ''}`)
      .join() ?? '-'
  return `${agent?.revision ?? 'missing'}:${agent?.keepAwakeForSchedules ? 1 : 0}:${agent?.workComputer?.hostId ?? ''}|${JSON.stringify(snapshot.computer ?? null)}|${schedules}|${snapshot.customAgents === undefined ? 'absent' : 'present'}`
}

export function useAgentComputer(
  snapshot: Pick<AppSnapshot, 'device' | 'computer' | 'automations' | 'customAgents'> & Partial<Pick<AppSnapshot, 'generalAgent'>>,
  owner: string | null,
) {
  return useAgentRead<AgentComputer>(
    snapshot,
    owner === null ? null : `custom-agents/${encodeURIComponent(owner)}/computer`,
    owner === null ? '' : computerVersion(snapshot, owner),
  )
}

export function useAgentList(
  snapshot: Pick<AppSnapshot, 'device' | 'customAgents' | 'generalAgent' | 'tasks' | 'agentProposals'>
    & Partial<Pick<AppSnapshot, 'catalog'>>,
  enabled = true,
) {
  return useAgentRead<CustomAgentList>(snapshot, enabled ? 'custom-agents' : null, enabled ? agentsVersion(snapshot) : '')
}

/** This cache entry is shared only inside the current authority. Never poll or open each Agent’s history. */
export function useLearningOverview(snapshot: AppSnapshot, version: string) {
  return useAgentRead<AgentLearningOverview>(snapshot, version ? 'custom-agents/learning-overview' : null, version)
}

/** Chat reads only the adoption references of the visible session. Bodies load on demand in the profile. */
export function useSessionSkills(snapshot: AppSnapshot, owner: string, sessionId: string) {
  const agent = owner ? findAgent(snapshot, owner) : undefined
  const enabled = agent?.hasSkillUses && !agent.workComputer && !!sessionId && snapshot.device.scopes.includes('view')
  return useAgentRead<{ uses: SessionSkillUse[] }>(
    snapshot,
    enabled ? `custom-agents/${encodeURIComponent(owner)}/learning?session=${encodeURIComponent(sessionId)}` : null,
    `${agent?.revision}:${agent?.learningRevision}`,
  )
}

export function useLearning(
  snapshot: Pick<AppSnapshot, 'device' | 'customAgents' | 'generalAgent' | 'tasks' | 'agentChats'>,
  owner: string,
  enabled: boolean,
) {
  const agent = findAgent(snapshot, owner)
  const chat = snapshot.agentChats?.[owner]
  const task = chat?.state === 'ready' ? snapshot.tasks.find(t => t.id === chat.sessionId) : undefined
  return useAgentRead<AgentLearning>(
    snapshot,
    enabled && agent && !agent.workComputer && snapshot.device.scopes.includes('view')
      ? `custom-agents/${encodeURIComponent(owner)}/learning`
      : null,
    `${agent?.learningRevision ?? 0}:${task?.runId}:${task?.status}`,
    { panel: JSON.stringify([snapshot.device.id, agent?.revision, chat?.state === 'ready' ? chat.sessionId : chat?.state]) },
  )
}

export function useUserProfile(snapshot: Pick<AppSnapshot, 'device' | 'customAgents' | 'generalAgent'>, enabled = true) {
  const factsVersion =
    listedAgents(snapshot)
      ?.map(agent => `${agent.profileRevision ?? 0}:${agent.generalFacts?.total ?? 0}:${agent.generalFacts?.sent ?? 0}`)
      .join(',') ?? '-'
  const { read, reload, update } = useAgentRead<AgentUserProfile>(
    snapshot,
    enabled ? 'custom-agents/user-profile' : null,
    enabled ? `${snapshot.device.id}:${factsVersion}` : '',
  )
  const adopt = useCallback(
    (saved: AgentUserProfile) => {
      update(previous => (!previous || saved.revision >= previous.revision ? saved : previous))
    },
    [update],
  )
  return { read, reload, adopt }
}

export function useAgentHome(
  snapshot: Pick<AppSnapshot, 'customAgents' | 'generalAgent' | 'tasks' | 'device'>,
  owner: string,
  enabled = true,
) {
  const agent = findAgent(snapshot, owner)
  const assigned = agent?.home
  const topics = snapshot.tasks.filter(task => topicOwner(task) === owner)
  const result = useAgentRead<AgentHome>(
    snapshot,
    enabled ? `custom-agents/${encodeURIComponent(owner)}/home` : null,
    enabled ? `${snapshot.device.id}:${agent?.revision ?? 'missing'}:${assigned ?? ''}:${topics.map(topic => topic.id).join(',')}` : '',
  )
  const value = enabled && readsAgents(snapshot) && 'value' in result.read ? result.read.value : undefined
  return { ...result, value: value?.owner === owner ? value : undefined }
}

/** An Agent's detail. A kept 通用's answer carries the same `agent` record as any other (and `general` for older pages). */
export type AgentDetailValue = { kind: 'custom'; detail: CustomAgentDetail }

/** Version key scoped strictly to one Agent's detail so edits on unrelated Agents never refetch this panel. */
export function agentDetailVersion(snapshot: Pick<AppSnapshot, 'customAgents' | 'generalAgent'>, id: string | null): string {
  const present = snapshot.customAgents === undefined ? 'absent' : 'present'
  if (id === null || id === 'new') return present
  const found = findAgent(snapshot, id)
  if (!found) return `missing|${present}`
  return `${found.id}:${found.revision}:${found.memoryCount}:${found.memoryStamp ?? ''}:${found.sessionCount}:${found.available}:${found.canAutomate}|${present}`
}

export function useAgentDetail(
  snapshot: Pick<AppSnapshot, 'device' | 'customAgents' | 'generalAgent' | 'tasks' | 'agentProposals'>,
  id: string | null,
) {
  const path = id === null || id === 'new' ? null : `custom-agents/${encodeURIComponent(id)}`
  const { read, reload, update } = useAgentRead<CustomAgentDetail>(
    snapshot,
    path,
    agentDetailVersion(snapshot, id),
    'shared',
    // Ignore stale in-flight GETs that resolve with an older revision than what was already adopted by a PATCH.
    (previous, next) => !previous || previous.agent.id !== next.agent.id || next.agent.revision >= previous.agent.revision,
  )
  const adopt = useCallback(
    (saved: CustomAgent) => {
      update(previous =>
        previous.agent.id === saved.id && saved.revision >= previous.agent.revision ? mergeSavedAgent(previous, saved) : previous,
      )
    },
    [update],
  )
  const adoptDetail = useCallback(
    (next: CustomAgentDetail) => {
      update(previous => (previous.agent.id === next.agent.id && next.agent.revision >= previous.agent.revision ? next : previous))
    },
    [update],
  )
  const value: AgentDetailValue | undefined = 'value' in read && read.value ? { kind: 'custom', detail: read.value } : undefined
  // A detail read for another Agent than the one shown now is not shown.
  return { read, value: value?.detail.agent.id === id ? value : undefined, reload, adopt, adoptDetail }
}
