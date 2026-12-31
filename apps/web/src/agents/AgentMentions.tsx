import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import {
  containsSecret,
  type AgentAvatar as PersonalAvatar,
  type AgentMention,
  type AgentMentionCreate,
  type AppSnapshot,
} from '@latch-code/protocol'
import { Button, ChevronRightGlyph, Icon, InlineNotice } from '@latch-code/ui'
import { runningHarness } from '../composerChoice.ts'
import { ApiError, errorMessage, isUncertain, newRequestId, type HostApi } from '../core/api.ts'
import { storageScope, type HostRef } from '../core/apiHost.ts'
import { useApi } from '../core/hostScope.tsx'
import { sameData } from '../conversation.ts'
import { defineCopy, useLocale } from '../core/i18n.ts'
import { snapshotAuthority } from '../core/useHarness.ts'
import { SpeakerLine } from '../components/MessageRow.tsx'
import { escapeHiddenCharacters, VisibleText } from '../components/VisibleText.tsx'
import { storageDeviceCurrent } from '../core/deviceStorageScope.ts'
import { sessionReadOnly } from '../core/permissions.ts'
import { readStorage } from '../core/storageKeys.ts'
import { rebuiltFrom } from '../history/model.ts'
import { splitStreamBlocks } from '../markdown/streamBlocks.ts'
import { AgentReplyContent } from './AgentReplyContent.tsx'
import { isPersonalChat, ownerName, personalChat, topicOwner } from './chat.ts'
import { listedAgents, readsAgents } from './model.ts'
import { currentAgentDataAuthority, registerAgentDataCache, registerAgentEvict } from './useAgentData.ts'

export const MENTION_COPY = defineCopy(
  {
    group: '我的 Agent',
    contact: '联系其他 Agent',
    placeholder: '发消息，或用 @ 联系其他 Agent…',
    send: (name: string) => `发给${name}`,
    remove: '移除收件人',
    textOnly: '只发送这条消息的文字。请先移除文件和附件。',
    unavailable: '这个 Agent 现在无法接收消息',
    busy: '正在处理另一轮',
    history: 'Agent 协作',
    earlier: '加载更早的协作记录',
    byPerson: (name: string) => `你联系了${name}`,
    recipient: (name: string) => `发给${name}`,
    expand: '展开回复',
    collapse: '收起回复',
    from: (source: string, target: string) => `${source}联系了${target}`,
    open: '查看原对话',
    continue: '继续聊',
    destination: (name: string) => `前往${name}的对话`,
    approval: '查看待审批操作',
    modes: { 'text-only': '仅回复文字', 'own-permissions': '按自身权限接单' },
    full: '查看完整回复',
    noReply: '没有收到文字回复。',
    retry: '重试同一请求',
    abandon: '放弃等待',
    unknown: '尚未确认送达',
    notRetained: '这条消息含有敏感文字，刷新后只能查看送达记录或放弃等待。',
    storageFailed: '浏览器无法保留这条请求，请恢复标签页存储后再发送。',
    failedRead: '无法读取协作记录',
    reload: '重试读取',
    empty: '没有匹配的 Agent',
    write: '写下要发给对方的消息',
    state: {
      sending: '正在发送',
      running: '处理中',
      'waiting-approval': '等待批准',
      failed: '发送或执行失败',
      cancelled: '已取消',
      interrupted: '已中断',
      unknown: '结果未知',
    },
  },
  {
    group: 'My Agents',
    contact: 'Contact another Agent',
    placeholder: 'Message, or type @ to contact another Agent…',
    send: (name: string) => `Send to ${name}`,
    remove: 'Remove recipient',
    textOnly: 'Only this message’s text is sent. Remove files and attachments first.',
    unavailable: 'This Agent cannot receive messages now',
    busy: 'Already working',
    history: 'Agent collaboration',
    earlier: 'Load earlier exchanges',
    byPerson: (name: string) => `You asked ${name}`,
    recipient: (name: string) => `To ${name}`,
    expand: 'Expand reply',
    collapse: 'Collapse reply',
    from: (source: string, target: string) => `${source} asked ${target}`,
    open: 'View original conversation',
    continue: 'Continue chatting',
    destination: (name: string) => `Go to the chat with ${name}`,
    approval: 'Review pending approval',
    modes: { 'text-only': 'Text-only reply', 'own-permissions': 'Uses own permissions' },
    full: 'View full reply',
    noReply: 'No text reply received.',
    retry: 'Retry the same request',
    abandon: 'Stop waiting',
    unknown: 'Delivery unconfirmed',
    notRetained: 'This message contained sensitive text. After a reload, check its delivery record or stop waiting.',
    storageFailed: 'This tab could not retain the request. Restore tab storage before sending.',
    failedRead: 'Couldn’t read collaboration history',
    reload: 'Retry loading',
    empty: 'No matching Agents',
    write: 'Write a message for this Agent',
    state: {
      sending: 'Sending',
      running: 'Working',
      'waiting-approval': 'Awaiting approval',
      failed: 'Failed',
      cancelled: 'Cancelled',
      interrupted: 'Interrupted',
      unknown: 'Outcome unknown',
    },
  },
)

type Request = { source: string; body: AgentMentionCreate }
type Attempt = { request: Request; state: 'sending' | 'unknown' | 'failed'; reason?: string }

const path = (source: string) => `custom-agents/${encodeURIComponent(source)}/mentions`
const unsettled = (item: AgentMention) => ['sending', 'running', 'waiting-approval', 'unknown'].includes(item.status)

type MentionPage = { mentions: AgentMention[]; before?: string }
type CachedMentions = {
  rows: AgentMention[]
  before?: string | undefined
  extended?: boolean
  restored?: string | undefined
}
type MentionRead = CachedMentions & {
  window: object
  error?: string
  pageError?: string | undefined
}

const MENTIONS_CACHE_LIMIT = 24
let cachedMentionsScope = ''
const mentionsCache = new Map<string, CachedMentions>()

registerAgentDataCache(() => {
  cachedMentionsScope = ''
  mentionsCache.clear()
})

registerAgentEvict((api, agentId) => {
  const prefix = `${api.scope}\0${agentId}\0`
  for (const key of mentionsCache.keys()) {
    if (key.startsWith(prefix)) mentionsCache.delete(key)
  }
})

function ensureMentionsScope(scope: string): void {
  if (cachedMentionsScope !== scope) {
    cachedMentionsScope = scope
    mentionsCache.clear()
  }
}

function readCachedMentions(key: string): CachedMentions | undefined {
  const hit = mentionsCache.get(key)
  if (!hit) return undefined
  mentionsCache.delete(key)
  mentionsCache.set(key, hit)
  return hit
}

function writeCachedMentions(cacheScope: string, key: string, entry: CachedMentions): void {
  if (cachedMentionsScope !== cacheScope) return
  mentionsCache.delete(key)
  mentionsCache.set(key, entry)
  while (mentionsCache.size > MENTIONS_CACHE_LIMIT) {
    const oldest = mentionsCache.keys().next().value
    if (oldest === undefined) break
    mentionsCache.delete(oldest)
  }
}

export async function readMention(api: HostApi, source: string, id: string, signal: AbortSignal) {
  const { mention } = await api<{ mention: AgentMention }>(path(source) + '/' + encodeURIComponent(id), { signal })
  return mention.id === id && mention.sourceAgentId === source ? mention : undefined
}

/** The live page also contains the oldest active exchanges. Merge on the receipt ID, never on the target chat. */
function mergeMentions(older: AgentMention[], newer: AgentMention[]) {
  const all = new Map(older.map(item => [item.id, item]))
  for (const item of newer) all.set(item.id, item)
  return [...all.values()].toSorted((a, b) => a.createdAt.localeCompare(b.createdAt))
}

type MentionScope = {
  recipients: Map<string, string>
  attempts: Map<string, Attempt>
  delivered: Map<string, Request>
  expanded: Set<string>
}

const storageKey = (api: HostRef, device: string) => `latch.agent-mentions.${storageScope(api)}.${device}`

function restoreRequests(api: HostRef, device: string, allowed: boolean): MentionScope {
  const scope: MentionScope = { recipients: new Map(), attempts: new Map(), delivered: new Map(), expanded: new Set() }
  if (!allowed) return scope
  try {
    if (!storageDeviceCurrent(storageScope(api), device)) return scope
    const raw = readStorage('sessionStorage', storageKey(api, device))
    if (!raw || containsSecret(raw)) return scope
    for (const row of JSON.parse(raw) as Request[]) {
      const body = row?.body
      if (
        typeof row?.source !== 'string'
        || !body
        || typeof body.requestId !== 'string'
        || typeof body.text !== 'string'
        || body.target?.kind !== 'agent'
        || typeof body.target.customAgentId !== 'string'
      )
        continue
      scope.attempts.set(row.source, {
        request: row,
        state: 'unknown',
        reason: body.text ? MENTION_COPY.unknown : MENTION_COPY.notRetained,
      })
      scope.recipients.set(row.source, body.target.customAgentId)
    }
  } catch {
    /* Unreadable tab storage cannot restore a request. */
  }
  return scope
}

function saveRequests(api: HostRef, device: string, scope: MentionScope) {
  if (!storageDeviceCurrent(storageScope(api), device)) throw new Error()
  const rows = [...scope.attempts.values()]
    .filter(a => a.state !== 'failed')
    .map(({ request }) => (containsSecret(request.body.text) ? { ...request, body: { ...request.body, text: '' } } : request))
  if (rows.length) sessionStorage.setItem(storageKey(api, device), JSON.stringify(rows))
  else sessionStorage.removeItem(storageKey(api, device))
}

export function useAgentMentions(
  snapshot: AppSnapshot,
  candidate: string | undefined,
  online: boolean,
  canRun: boolean,
  restoreId?: string,
) {
  const api = useApi()
  const allowed =
    snapshot.catalog?.features?.agentMentions === true && readsAgents(snapshot) && snapshot.device.scopes?.includes('view') === true
  const source = allowed && listedAgents(snapshot)?.some(a => a.id === candidate && !a.workComputer) ? candidate : undefined
  const device = snapshot.device.id
  // Navigation keeps recipients and unanswered writes. A new device or a loss of private access drops both.
  const scope = useMemo(() => restoreRequests(api, device, allowed && canRun), [api, device, allowed, canRun])
  useEffect(() => {
    if (!allowed || !canRun) {
      try {
        sessionStorage.removeItem(storageKey(api, device))
      } catch {
        /* No readable storage. */
      }
    }
  }, [api, device, allowed, canRun])
  const liveScope = useRef<MentionScope | undefined>(scope)
  useLayoutEffect(() => {
    liveScope.current = scope
    return () => {
      liveScope.current = undefined
    }
  }, [scope])
  const [, update] = useState(0)
  const [revision, setRevision] = useState(0)
  const reload = useCallback(() => setRevision(n => n + 1), [])
  const snapshotAuth = snapshotAuthority(snapshot)
  const cacheScope = `${currentAgentDataAuthority() ?? ''}|${snapshotAuth}`
  ensureMentionsScope(cacheScope)
  // A removed peer or a reassigned personal chat of this Agent invalidates retained history just like a private-access change.
  const ownSlot = source ? personalChat(snapshot, source) : undefined
  const authority =
    source
    && JSON.stringify([
      snapshotAuth,
      source,
      ownSlot?.state === 'ready' ? ownSlot.sessionId : ownSlot?.state,
      listedAgents(snapshot)?.map(agent => agent.id),
    ])
  const cacheKey = source && authority ? `${api.scope}\0${source}\0${authority}` : undefined
  const cached = cacheKey ? readCachedMentions(cacheKey) : undefined
  const window = useMemo(() => ({ scope, source, authority }), [scope, source, authority])
  const [read, setRead] = useState<MentionRead | undefined>(() => (cached ? { window, ...cached } : undefined))
  const [page, setPage] = useState<{ window: object; before: string }>()
  if (read?.window !== window) {
    if (cached) setRead({ window, ...cached })
    else if (read !== undefined) setRead(undefined)
  }
  const visible = read?.window === window ? read : cached ? { window, ...cached } : undefined
  const rows = visible?.rows ?? []
  const readError = visible?.error
  const before = visible?.before
  const paging = page?.window === window && page.before === before
  const loadMore = () => {
    if (online && before && !paging) setPage({ window, before })
  }
  useEffect(() => {
    if (!source || !online || !page || page.window !== window || page.before !== before) return undefined
    const controller = new AbortController()
    const { signal } = controller
    void api<MentionPage>(path(source) + '?before=' + encodeURIComponent(page.before) + '&limit=50', { signal })
      .then(
        next => {
          if (signal.aborted) return
          setRead(previous => {
            if (previous?.window !== window || previous.before !== page.before) return previous
            const updated: MentionRead = {
              ...previous,
              extended: true,
              before: next.before,
              pageError: undefined,
              rows: mergeMentions(previous.rows, next.mentions),
            }
            if (cacheKey) {
              writeCachedMentions(cacheScope, cacheKey, {
                rows: updated.rows,
                before: updated.before,
                extended: updated.extended,
                restored: updated.restored,
              })
            }
            return updated
          })
        },
        (cause: unknown) => {
          if (signal.aborted) return
          const denied = cause instanceof ApiError && [401, 403, 404, 409].includes(cause.status)
          if (denied && cacheKey) mentionsCache.delete(cacheKey)
          setRead(previous =>
            previous?.window !== window
              ? previous
              : denied
                ? { window, rows: [], error: errorMessage(cause) }
                : { ...previous, pageError: errorMessage(cause) },
          )
        },
      )
      .finally(() => {
        if (!signal.aborted) setPage(undefined)
      })
    return () => controller.abort()
  }, [api, page, source, window, before, online, cacheKey, cacheScope])
  const active = rows.some(unsettled)
  // SSE only wakes a receipt read. A later turn on the same recipient must never settle this exchange.
  const pendingTargets = new Set(rows.filter(unsettled).map(row => row.targetSessionId))
  const targetStates = pendingTargets.size
    ? JSON.stringify(
        snapshot.tasks
          .filter(task => pendingTargets.has(task.id))
          .sort((a, b) => a.id.localeCompare(b.id))
          .map(task => [task.id, task.runId, task.status, task.runOutcome]),
      )
    : ''
  // If a peer that appears in retained mentions has its personal chat reset or reassigned, revalidate immediately.
  const peerSlotsRef = useRef<{ window: object; slots: Map<string, string | undefined> }>({ window, slots: new Map() })
  useEffect(() => {
    if (peerSlotsRef.current.window !== window) {
      peerSlotsRef.current = { window, slots: new Map() }
    }
    let changed = false
    for (const row of rows) {
      const slot = personalChat(snapshot, row.targetAgentId)
      const value = slot?.state === 'ready' ? slot.sessionId : slot?.state
      if (peerSlotsRef.current.slots.has(row.targetAgentId) && peerSlotsRef.current.slots.get(row.targetAgentId) !== value) {
        changed = true
      }
      peerSlotsRef.current.slots.set(row.targetAgentId, value)
    }
    if (changed) setRevision(n => n + 1)
  }, [window, rows, snapshot])
  const atWork =
    source && snapshot.tasks.some(task => topicOwner(task) === source && (task.status === 'running' || task.status === 'waiting-approval'))
  useEffect(() => {
    if (!source || !online) return undefined
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
    const load = async () => {
      try {
        const { signal } = controller
        const { mentions: latest, before: next } = await api<MentionPage>(path(source) + '?limit=50', { signal })
        let mentions = latest
        if (signal.aborted) return
        if (restoreId && !mentions.some(row => row.id === restoreId)) {
          const exact = await readMention(api, source, restoreId, signal).catch((error: unknown) => {
            if (error instanceof ApiError && error.status === 404) return undefined
            throw error
          })
          if (exact) mentions = mergeMentions([exact], latest)
        }
        if (controller.signal.aborted) return
        const held = scope.attempts.get(source)
        let confirmed: Pick<AgentMention, 'targetSessionId' | 'status' | 'failure'> | undefined =
          held?.state === 'unknown'
            ? mentions.find(
                row =>
                  row.requestId === held.request.body.requestId
                  && row.sourceAgentId === source
                  && row.targetAgentId === held.request.body.target.customAgentId
                  && row.initiator === 'person',
              )
            : undefined
        if (next && !confirmed && held?.state === 'unknown') {
          const receipt = await api<
            Pick<AgentMention, 'sourceAgentId' | 'targetAgentId' | 'initiator' | 'requestId' | 'targetSessionId' | 'status'>
          >(path(source) + '/by-request/' + encodeURIComponent(held.request.body.requestId), { signal }).catch((error: unknown) => {
            if (error instanceof ApiError && error.status === 404) return undefined
            throw error
          })
          if (signal.aborted) return
          if (
            receipt?.requestId === held.request.body.requestId
            && receipt.sourceAgentId === source
            && receipt.targetAgentId === held.request.body.target.customAgentId
            && receipt.initiator === 'person'
          ) {
            confirmed = receipt
          }
        }
        if (held && confirmed && liveScope.current === scope && (confirmed.targetSessionId || confirmed.status === 'failed')) {
          if (confirmed.targetSessionId) {
            scope.delivered.set(source, held.request)
            scope.recipients.delete(source)
            scope.attempts.delete(source)
          } else {
            scope.attempts.set(source, { request: held.request, state: 'failed', reason: confirmed.failure ?? MENTION_COPY.state.failed })
          }
          try {
            saveRequests(api, device, scope)
          } catch {
            /* A later read can settle the same receipt again. */
          }
        }
        setRead(previous => {
          const prior = previous?.window === window ? previous : undefined
          const restored = restoreId ?? prior?.restored
          const extended = !!next && !!prior?.extended
          const older = next && prior ? prior.rows.filter(item => !unsettled(item) && (extended || item.id === restored)) : []
          // A burst larger than the first page can leave a gap. Keep a cursor into it until the pages overlap again.
          const contiguous = extended && prior?.rows.some(item => item.id === next)
          const nextRows = older.length ? mergeMentions(older, mentions) : mentions
          const nextBefore = contiguous ? prior?.before : next
          const nextPageError = prior?.pageError
          if (cacheKey) {
            writeCachedMentions(cacheScope, cacheKey, {
              rows: nextRows,
              before: nextBefore,
              restored,
              extended,
            })
          }
          if (
            previous
            && previous.window === window
            && !previous.error
            && previous.before === nextBefore
            && previous.restored === restored
            && previous.extended === extended
            && previous.pageError === nextPageError
            && sameData(previous.rows, nextRows)
          ) {
            return previous
          }
          return {
            window,
            rows: nextRows,
            before: nextBefore,
            restored,
            extended,
            pageError: nextPageError,
          }
        })
      } catch (cause) {
        if (controller.signal.aborted) return
        const denied = cause instanceof ApiError && [401, 403, 404].includes(cause.status)
        if (denied && cacheKey) mentionsCache.delete(cacheKey)
        const nextError = errorMessage(cause)
        setRead(previous => {
          if (!denied && previous?.window === window && previous.error === nextError) return previous
          return {
            ...(!denied && previous?.window === window ? previous : { window, rows: [] }),
            error: nextError,
          }
        })
      }
      if (!controller.signal.aborted && (typeof document === 'undefined' || document.visibilityState !== 'hidden')) {
        timer = setTimeout(() => void load(), active || atWork ? 2000 : 45000)
      }
    }
    const onVisibility = () => {
      if (typeof document === 'undefined' || document.visibilityState === 'hidden') {
        clearTimeout(timer)
        timer = undefined
        return
      }
      if (!controller.signal.aborted && timer === undefined) {
        void load()
      }
    }
    if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisibility)
    if (typeof document === 'undefined' || document.visibilityState !== 'hidden') {
      void load()
    }
    return () => {
      if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisibility)
      clearTimeout(timer)
      controller.abort()
    }
  }, [api, scope, source, online, active, atWork, targetStates, revision, device, window, restoreId, cacheKey, cacheScope])

  const agents = listedAgents(snapshot) ?? []
  const targets =
    source && canRun
      ? agents
          .filter(agent => agent.id !== source && !agent.workComputer)
          .map(agent => ({
            id: agent.id,
            name: agent.name,
            description: agent.description,
            avatar: agent.avatar,
            disabled: agent.available ? undefined : (agent.unavailableReason ?? MENTION_COPY.unavailable),
          }))
          .map(target => {
            const chat = personalChat(snapshot, target.id)
            const session = chat?.state === 'ready' ? snapshot.tasks.find(item => item.id === chat.sessionId) : undefined
            const busy = chat?.state === 'starting' || session?.status === 'running' || session?.status === 'waiting-approval'
            return { ...target, disabled: busy ? MENTION_COPY.busy : target.disabled }
          })
      : []
  const targetId = source ? scope.recipients.get(source) : undefined
  const target = targets.find(t => t.id === targetId)
  const attempt = source ? scope.attempts.get(source) : undefined
  const select = (id?: string) => {
    if (!source || attempt?.state === 'sending' || attempt?.state === 'unknown') return
    if (id) scope.recipients.set(source, id)
    else scope.recipients.delete(source)
    scope.attempts.delete(source)
    update(n => n + 1)
  }
  const dispatch = async (request: Request, retry: boolean) => {
    if (
      !online
      || !canRun
      || !source
      || request.source !== source
      || liveScope.current !== scope
      || scope.attempts.get(source)?.state === 'sending'
    )
      return false
    scope.attempts.set(source, { request, state: 'sending' })
    update(n => n + 1)
    try {
      saveRequests(api, device, scope)
    } catch {
      scope.attempts.set(source, { request, state: retry ? 'unknown' : 'failed', reason: MENTION_COPY.storageFailed })
      return false
    }
    try {
      const received = await api<AgentMention>(path(source), { method: 'POST', body: request.body })
      if (liveScope.current !== scope) return false
      if (
        (received.status === 'unknown' && !received.targetSessionId)
        || received.requestId !== request.body.requestId
        || received.targetAgentId !== request.body.target.customAgentId
        || received.sourceAgentId !== source
      ) {
        scope.attempts.set(source, { request, state: 'unknown', reason: received.failure ?? MENTION_COPY.unknown })
        return false
      }
      if (received.status === 'failed' && !received.targetSessionId) {
        scope.attempts.set(source, { request, state: 'failed', reason: received.failure ?? MENTION_COPY.state.failed })
        return false
      }
      scope.recipients.delete(source)
      scope.attempts.delete(source)
      return true
    } catch (cause) {
      if (liveScope.current === scope)
        scope.attempts.set(source, { request, state: retry || isUncertain(cause) ? 'unknown' : 'failed', reason: errorMessage(cause) })
      return false
    } finally {
      if (liveScope.current === scope) {
        try {
          saveRequests(api, device, scope)
        } catch {
          /* The original request still has the same receipt. */
        }
        update(n => n + 1)
        reload()
      }
    }
  }
  const send = async (text: string) => {
    if (!source || !target || target.disabled || !text.trim() || attempt?.state === 'unknown') return false
    return dispatch(
      { source, body: { requestId: newRequestId(), target: { kind: 'agent', customAgentId: target.id }, text: text.trim() } },
      false,
    )
  }
  const retry = (item?: AgentMention) => {
    const request =
      item && source
        ? {
            source,
            body: { requestId: item.requestId, text: item.text, target: { kind: 'agent' as const, customAgentId: item.targetAgentId } },
          }
        : attempt?.request
    return request ? dispatch(request, true) : Promise.resolve(false)
  }
  const abandon = () => {
    const state = source ? scope.attempts.get(source)?.state : undefined
    if (source && (state === 'unknown' || state === 'failed')) {
      scope.attempts.delete(source)
      try {
        saveRequests(api, device, scope)
      } catch {
        /* The Host still owns the receipt. */
      }
      update(n => n + 1)
    }
  }
  const toggleReply = (id: string) => {
    if (!scope.expanded.delete(id)) scope.expanded.add(id)
    update(n => n + 1)
  }
  const takeDelivered = () => {
    if (!source) return
    const request = scope.delivered.get(source)
    scope.delivered.delete(source)
    return request
  }
  return {
    source,
    rows,
    loaded: !!visible && !visible.error && (!restoreId || visible.restored === restoreId),
    before,
    loadMore,
    paging,
    pageError: visible?.pageError,
    readError,
    reload,
    targets,
    targetId,
    target,
    select,
    attempt,
    send,
    retry,
    abandon,
    online,
    canRun,
    takeDelivered,
    expanded: scope.expanded,
    toggleReply,
  }
}
export type AgentMentions = ReturnType<typeof useAgentMentions>

export function EarlierMentions({ mentions, onLoad }: { mentions: AgentMentions; onLoad?: () => void }) {
  if (!mentions.before) return null
  return (
    <>
      {mentions.pageError && <InlineNotice tone="warn">{mentions.pageError}</InlineNotice>}
      <Button
        size="sm"
        variant="ghost"
        disabled={!mentions.online}
        loading={mentions.paging}
        onClick={() => {
          onLoad?.()
          mentions.loadMore()
        }}>
        {MENTION_COPY.earlier}
      </Button>
    </>
  )
}

const REPLY_PREVIEW_CHARS = 1800
const REPLY_PREVIEW_LINES = 24

function mentionReplyPreview(text: string) {
  const lines = text.split('\n', REPLY_PREVIEW_LINES + 1)
  const lineEnd = lines.length > REPLY_PREVIEW_LINES ? lines.slice(0, REPLY_PREVIEW_LINES).join('\n').length : text.length
  const limit = Math.min(REPLY_PREVIEW_CHARS, lineEnd)
  if (text.length <= limit) return undefined
  const blocks = splitStreamBlocks(text)
  // A cut before a reply's definitions would leave its references unresolved: such a reply is previewed as text.
  const boundary = blocks?.some(block => block.definitions)
    ? undefined
    : blocks?.findLast(block => block.start > 0 && block.start <= limit)?.start
  if (boundary !== undefined) return { text: text.slice(0, boundary).trimEnd(), plain: false }
  // An uninterrupted Markdown block can contain a link or code fence crossing the preview boundary.
  return {
    text:
      text
        .slice(0, limit)
        .replace(/\p{Surrogate}$/u, '')
        .trimEnd() + '…',
    plain: true,
  }
}

function MentionReply({
  text,
  name,
  avatar,
  expanded,
  toggle,
}: {
  text: string
  name: string
  avatar: PersonalAvatar | 'unknown'
  expanded: boolean
  toggle: () => void
}) {
  const preview = useMemo(() => mentionReplyPreview(text), [text])
  const shown = expanded || !preview ? text : preview.text
  return (
    <>
      <SpeakerLine speaker={{ name, avatar }} />
      {preview?.plain && !expanded ? (
        <p className="message-text agent-exchange-plain">
          <VisibleText text={shown} />
        </p>
      ) : (
        <div className="message-text">
          <AgentReplyContent text={shown} />
        </div>
      )}
      {preview && (
        <div className="agent-exchange-actions">
          <Button size="xs" variant="ghost" aria-expanded={expanded} onClick={toggle}>
            {expanded ? MENTION_COPY.collapse : MENTION_COPY.expand}
          </Button>
        </div>
      )}
    </>
  )
}

export function AgentMentionHistory({
  mentions,
  snapshot,
  open,
  items = mentions.rows,
  reportError = true,
  replyAction,
}: {
  mentions: Pick<
    AgentMentions,
    'source' | 'rows' | 'readError' | 'reload' | 'attempt' | 'canRun' | 'online' | 'expanded' | 'toggleReply' | 'retry'
  >
  snapshot: Pick<AppSnapshot, 'agentChats' | 'catalog' | 'customAgents' | 'generalAgent' | 'tasks' | 'approvals'>
  open: (item: AgentMention) => void
  items?: AgentMention[]
  reportError?: boolean
  replyAction?: ReactNode
}) {
  useLocale()
  const chat = mentions.source
  if (!chat || (!items.length && !(reportError && mentions.readError))) return null
  return (
    <section className="agent-mention-history" aria-label={MENTION_COPY.history}>
      {items.map(item => {
        const agents = listedAgents(snapshot)
        const target = agents?.find(agent => agent.id === item.targetAgentId)
        const name = ownerName(agents, item.targetAgentId)
        // A chat lists only rows sent from it.
        const sourceId = item.sourceAgentId ?? chat
        const source = agents?.find(agent => agent.id === sourceId)
        const byAgent = item.initiator === 'agent'
        const sender = ownerName(agents, sourceId)
        const route = byAgent ? MENTION_COPY.from(sender, name) : MENTION_COPY.byPerson(name)
        const session = snapshot.tasks.find(task => task.id === item.targetSessionId)
        const targetAvailable = !!session && topicOwner(session) === item.targetAgentId
        const canContinue =
          targetAvailable
          && mentions.canRun
          && mentions.online
          && !session.archived
          && isPersonalChat(snapshot, session)
          && !sessionReadOnly(session)
          && !session.permissionDrift
          && !rebuiltFrom(snapshot.tasks, session.id)
          && runningHarness(snapshot.catalog, session)?.status !== 'unavailable'
        const decision = item.approval
        const approval =
          decision
          && session?.runId === decision.runId
          && snapshot.approvals.some(row => row.id === decision.id && row.sessionId === item.targetSessionId)
        const mode = byAgent && item.consultationMode ? MENTION_COPY.modes[item.consultationMode] : undefined
        const canRetry =
          item.canRetry
          && item.status === 'unknown'
          && mentions.canRun
          && (!mentions.attempt || (!mentions.attempt.request.body.text && mentions.attempt.request.body.requestId === item.requestId))
        const reply = item.reply?.text
        const complete = item.status === 'completed'
        const status = item.status === 'completed' ? (reply ? undefined : MENTION_COPY.noReply) : MENTION_COPY.state[item.status]
        const tone =
          item.status === 'failed' ? 'error' : item.status === 'unknown' || item.status === 'waiting-approval' ? 'warn' : undefined
        const openLabel = approval
          ? MENTION_COPY.approval
          : canContinue && item.reply?.more
            ? MENTION_COPY.full
            : canContinue && complete
              ? MENTION_COPY.continue
              : MENTION_COPY.open
        return (
          <article
            className="agent-exchange"
            key={item.id}
            aria-label={escapeHiddenCharacters(route)}
            data-agent-mention-id={item.id}
            data-message-id={`agent-mention:${item.id}`}>
            <div className={`message agent-exchange-prompt ${byAgent ? 'message-assistant' : 'message-user'}`}>
              <div className="agent-exchange-byline">
                {byAgent && <SpeakerLine speaker={{ name: sender, avatar: source?.avatar ?? 'unknown' }} />}
                <span className="agent-exchange-note">
                  <VisibleText text={MENTION_COPY.recipient(name)} />
                </span>
                {mode && <span className="agent-exchange-note">{mode}</span>}
              </div>
              {byAgent ? (
                <p className="message-text agent-exchange-plain">
                  <VisibleText text={item.text} />
                </p>
              ) : (
                <div className="user-bubble">
                  <VisibleText text={item.text} />
                </div>
              )}
            </div>
            <div className="message message-assistant agent-exchange-reply">
              {reply && (
                <MentionReply
                  text={reply}
                  name={name}
                  avatar={target?.avatar ?? 'unknown'}
                  expanded={mentions.expanded.has(item.id)}
                  toggle={() => mentions.toggleReply(item.id)}
                />
              )}
              {(status || item.failure) && (
                <p className="agent-exchange-status" data-tone={tone} role="status">
                  {status}
                  {status && item.failure && ' · '}
                  {item.failure && <VisibleText text={item.failure} />}
                </p>
              )}
              {(targetAvailable || canRetry || replyAction) && (
                <footer className="agent-exchange-actions">
                  {canRetry && (
                    <Button size="xs" disabled={!mentions.online} onClick={() => void mentions.retry(item)}>
                      {MENTION_COPY.retry}
                    </Button>
                  )}
                  {targetAvailable && (
                    <Button
                      size="xs"
                      variant="ghost"
                      title={escapeHiddenCharacters(MENTION_COPY.destination(name))}
                      data-open-agent-mention=""
                      onClick={() => open(item)}>
                      {openLabel}
                      <Icon icon={ChevronRightGlyph} size={12} />
                    </Button>
                  )}
                  {replyAction}
                </footer>
              )}
            </div>
          </article>
        )
      })}
      {reportError && mentions.readError && (
        <InlineNotice
          tone="warn"
          title={MENTION_COPY.failedRead}
          action={
            <Button size="xs" onClick={mentions.reload}>
              {MENTION_COPY.reload}
            </Button>
          }>
          {mentions.readError}
        </InlineNotice>
      )}
    </section>
  )
}
