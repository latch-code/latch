import { useEffect, useRef, useState } from 'react'
import type { AgentRoomSummary, BoardAttendInput, TaskSummary } from '@latch-code/protocol'
import { ApiError, type HostApi } from './api.ts'
import { useApi } from './hostScope.tsx'
import { shellComputers } from './shell.ts'

const live = (task: Pick<TaskSummary, 'status'>) => task.status === 'running' || task.status === 'waiting-approval'

const ABNORMAL_END_REASONS = new Set(['process-exited', 'login-required', 'turn-ended', 'host-stopped'])

/**
 * The settlement to mark opened when this session is shown: its run failed and the Host still holds it in 等你处理.
 * The run's failure decides, not the Host's reason: unknown results come first there, and once checked the session
 * would otherwise turn into 「失败」 while it is open.
 */
export function openedSettle(task: Pick<TaskSummary, 'status' | 'runOutcome' | 'board'>): string | undefined {
  if (live(task) || task.board?.group !== 'attention' || task.board.settle === undefined) return undefined
  const failed = task.status === 'failed' || (task.status === 'idle' && task.runOutcome === 'failed')
  return failed ? task.board.settle : undefined
}

/**
 * Settlement eligible for `POST /tasks/:id/attend { opened: true }` when acknowledging a problem notification:
 * either a failed run held in 等你处理 (`openedSettle`), or an abnormal interruption (`process-exited` / `login-required`
 * / `turn-ended` / `host-stopped`) carrying a `board.settle` so its active Host `err:` notification clears across all devices.
 */
export function problemOpenedSettle(task: Pick<TaskSummary, 'status' | 'runOutcome' | 'runEnd' | 'board'>): string | undefined {
  const failedSettle = openedSettle(task)
  if (failedSettle !== undefined) return failedSettle
  if (live(task) || task.board?.settle === undefined) return undefined
  const interrupted = task.status === 'interrupted' || (task.status === 'idle' && task.runOutcome === 'interrupted')
  if (interrupted && task.runEnd?.reason !== undefined && ABNORMAL_END_REASONS.has(task.runEnd.reason)) {
    return task.board.settle
  }
  return undefined
}

/**
 * Settlement eligible for `POST /tasks/:id/attend { opened: true }` when acknowledging any settled notification
 * (failed, abnormally interrupted, or completed) so cross-device Notification Center & APNs icon badges stay in sync.
 */
export function settledOpenedSettle(task: Pick<TaskSummary, 'status' | 'runOutcome' | 'runEnd' | 'board'>): string | undefined {
  const problem = problemOpenedSettle(task)
  if (problem !== undefined) return problem
  if (live(task) || task.board?.settle === undefined) return undefined
  if (task.status === 'idle' && (task.runOutcome === undefined || task.runOutcome === 'completed')) {
    return task.board.settle
  }
  return undefined
}

/** The Host holds the session in 等你处理 for results nobody can vouch for: 已核对 can name this settlement. */
export function checkSettle(task: Pick<TaskSummary, 'status' | 'board'>): string | undefined {
  return !live(task) && task.board?.reason === 'unknown' ? task.board.settle : undefined
}

/**
 * Whether the Host no longer holds the session for its unknown results: it has a group for it, the run has ended with
 * some, and the reason is another. An older Host without groups never says so.
 */
export function unknownChecked(task: Pick<TaskSummary, 'status' | 'board' | 'runEnd'>): boolean {
  const count = task.runEnd?.unknownResultCount ?? task.runEnd?.unknownResults?.length ?? 0
  return task.board !== undefined && count > 0 && !live(task) && task.board.reason !== 'unknown'
}

/** `POST /tasks/:id/attend`. Repeating the same body is safe: the Host answers a marker already written as it is. */
export function attend(api: HostApi, sessionId: string, input: BoardAttendInput): Promise<{ summary: TaskSummary }> {
  return api<{ summary: TaskSummary }>(`tasks/${encodeURIComponent(sessionId)}/attend`, { method: 'POST', body: input })
}

/** Whether the page's tab or window is visible. */
export function usePageVisible(): boolean {
  const [visible, setVisible] = useState(() => typeof document !== 'undefined' && document.visibilityState === 'visible')
  useEffect(() => {
    const changed = () => {
      setVisible(document.visibilityState === 'visible')
    }
    document.addEventListener('visibilitychange', changed)
    changed()
    return () => {
      document.removeEventListener('visibilitychange', changed)
    }
  }, [])
  return visible
}

/**
 * 打开过: while `shown` (the conversation is in view, in a visible tab) a failed run's settlement is marked
 * opened, so it leaves 等你处理 on every device. Once per settlement on this page; a failure is sent again on the next
 * open, show or reconnect, never queued offline. A stale settlement is left to the newer one already on its way.
 */
export function useOpenedMark(summary: TaskSummary | undefined, shown: boolean, online: boolean): void {
  const api = useApi()
  const pageVisible = usePageVisible()
  const sent = useRef(new Set<string>())
  const id = summary?.id
  const settle = summary && shown && pageVisible && online ? openedSettle(summary) : undefined
  useEffect(() => {
    if (id === undefined || settle === undefined || document.visibilityState !== 'visible') return
    const key = `${id}\n${settle}`
    if (sent.current.has(key)) return
    sent.current.add(key)
    attend(api, id, { settle, opened: true }).catch((cause: unknown) => {
      if (!(cause instanceof ApiError && cause.code === 'attend-stale')) sent.current.delete(key)
    })
  }, [api, id, settle])
}

/**
 * 打开过 for Agent Chat Rooms: while `shown` (the room is loaded, focused, and in a visible tab),
 * marks unseen `failed` attention opened on the Host so `等你处理` clears across devices without lifting any relay pause.
 * Ready/mention notifications are attended in one deduplicated place by `useSessionController`.
 */
export function useRoomOpenedMark(
  room: Pick<AgentRoomSummary, 'id' | 'attention' | 'revision'> | undefined,
  shown: boolean,
  online: boolean,
): void {
  const api = useApi()
  const pageVisible = usePageVisible()
  const sent = useRef(new Set<string>())
  const id = room?.id
  const marker = room?.attention?.kind === 'failed' ? `fail:${room.attention.messageId ?? room.revision}` : undefined
  const ready = id !== undefined && marker !== undefined && shown && pageVisible && online
  useEffect(() => {
    if (!ready || document.visibilityState !== 'visible') return
    const key = `${id}\n${marker}`
    if (sent.current.has(key)) return
    sent.current.add(key)
    api<{ room: AgentRoomSummary }>(`agent-rooms/${encodeURIComponent(id)}/attend`, {
      method: 'POST',
      body: {},
    }).catch(() => {
      sent.current.delete(key)
    })
  }, [api, ready, id, marker])
}
