import { useCallback, useEffect, useState } from 'react'
import type { AgentBatch, AgentBatchItem, AppSnapshot } from '@latch-code/protocol'
import { sameData } from '../conversation.ts'
import { ApiError, errorMessage } from '../core/api.ts'
import { useApi } from '../core/hostScope.tsx'
import { snapshotAuthority } from '../core/useHarness.ts'
import { agentIndex, isLive } from './agentIndex.ts'
import { personalChat, topicOwner } from './chat.ts'
import { findAgent, readsAgents } from './model.ts'

export const batchPath = (owner: string) => 'custom-agents/' + encodeURIComponent(owner) + '/batches'

export function batchSettled({ status }: AgentBatchItem) {
  return status === 'returned' || status === 'completed' || status === 'cancelled' || status === 'failed' || status === 'blocked'
}

export function batchProgress(batch: AgentBatch) {
  const attention: AgentBatchItem[] = []
  const unresolved: AgentBatchItem[] = []
  const running: AgentBatchItem[] = []
  const waiting: AgentBatchItem[] = []
  const issues: AgentBatchItem[] = []
  const finished: AgentBatchItem[] = []
  const byId = new Map<string, AgentBatchItem>()
  for (const item of batch.items) {
    byId.set(item.id, item)
    switch (item.status) {
      case 'waiting-approval':
        attention.push(item)
        break
      case 'unknown':
        unresolved.push(item)
        break
      case 'queued':
      case 'waiting':
        waiting.push(item)
        break
      case 'failed':
      case 'cancelled':
      case 'blocked':
        issues.push(item)
        break
      case 'returned':
      case 'completed':
        finished.push(item)
        break
      case 'starting':
      case 'running':
      case 'stopping':
        running.push(item)
    }
  }
  return {
    items: [...attention, ...unresolved, ...running, ...waiting, ...issues, ...finished],
    byId,
    attention: attention.length,
    issues: issues.length,
    finished: finished.length,
    unsettled: batch.items.length - issues.length - finished.length,
    waiting: waiting.length,
    canStop: waiting.length > 0 || batch.items.some(item => item.kind === 'code' && !batchSettled(item)),
  }
}

type Read = { scope: string; rows: AgentBatch[]; error?: string }
const EMPTY: AgentBatch[] = []

/** One subscription follows the visible Agent. Streaming text does not invalidate a batch receipt. */
export function useAgentBatches(snapshot: AppSnapshot, candidate: string | undefined, online: boolean) {
  const api = useApi()
  const allowed =
    snapshot.catalog?.features?.agentBatches === true
    && readsAgents(snapshot)
    && snapshot.device.status === 'active'
    && snapshot.device.scopes.includes('view')
  const agent = allowed && candidate ? findAgent(snapshot, candidate) : undefined
  const source = agent && !agent.workComputer ? agent.id : undefined
  const chat = source ? personalChat(snapshot, source) : undefined
  const sessionId = chat?.state === 'ready' ? chat.sessionId : undefined
  const current = sessionId ? agentIndex(snapshot).tasks.get(sessionId) : undefined
  const authority = source ? snapshotAuthority(snapshot) : undefined
  const scope = JSON.stringify([source, authority, sessionId])
  const [read, setRead] = useState<Read>()
  if (read && read.scope !== scope) setRead(undefined)
  const [tick, setTick] = useState(0)
  const reload = useCallback(() => setTick(n => n + 1), [])
  const busy = !!current && isLive(current)
  useEffect(() => {
    if (!source || !online) return undefined
    let controller: AbortController | undefined
    let timer: ReturnType<typeof setTimeout> | undefined
    const stop = () => {
      clearTimeout(timer)
      controller?.abort()
    }
    const load = async () => {
      stop()
      if (document.visibilityState === 'hidden') return
      controller = new AbortController()
      const { signal } = controller
      let active = busy
      try {
        const { batches } = await api<{ batches: AgentBatch[] }>(batchPath(source), { signal })
        if (signal.aborted) return
        const rows = batches.filter(row => row.sourceAgentId === source && row.sourceSessionId === sessionId)
        active ||= rows.some(row => row.allowAdditions || row.items.some(item => !batchSettled(item)))
        setRead(previous => (previous?.scope === scope && !previous.error && sameData(previous.rows, rows) ? previous : { scope, rows }))
      } catch (cause) {
        if (signal.aborted) return
        const denied = cause instanceof ApiError && [401, 403, 404].includes(cause.status)
        setRead(previous => ({
          scope,
          rows: !denied && previous?.scope === scope ? previous.rows : EMPTY,
          error: errorMessage(cause),
        }))
      }
      timer = setTimeout(() => void load(), active ? 2500 : 15000)
    }
    const wake = () => void load()
    document.addEventListener('visibilitychange', wake)
    wake()
    return () => {
      document.removeEventListener('visibilitychange', wake)
      stop()
    }
  }, [api, scope, source, sessionId, online, busy, current?.runId, tick])
  const rows = read?.scope === scope ? read.rows : EMPTY
  const error = read?.scope === scope ? read.error : undefined
  return {
    source,
    authority,
    rows,
    error,
    reload,
    online,
    loading: !!source && online && read?.scope !== scope,
    writable:
      !!current && topicOwner(current) === source && !current.archived && snapshot.device.scopes.includes('run') ? sessionId : undefined,
  }
}

/** A partial transcript can be missing the prompt. In that case leave every standalone receipt in place. */
export function batchPlacement(batches: readonly AgentBatch[], sourceSessionId: string | undefined, turns: readonly { key: string }[]) {
  const byTurn = new Map<string, AgentBatch[]>()
  const mentions = new Set<string>()
  const handoffs = new Set<string>()
  const loaded = new Set(turns.map(turn => turn.key))
  for (const batch of batches) {
    if (batch.sourceSessionId !== sourceSessionId || !loaded.has(batch.sourceMessageId)) continue
    const group = byTurn.get(batch.sourceMessageId)
    if (group) group.push(batch)
    else byTurn.set(batch.sourceMessageId, [batch])
    for (const item of batch.items) {
      if (item.kind === 'consult' && item.mentionId) mentions.add(item.mentionId)
      if (item.kind === 'code' && item.handoffId && item.status === 'returned') handoffs.add(item.handoffId)
    }
  }
  return { byTurn, mentions, handoffs }
}
