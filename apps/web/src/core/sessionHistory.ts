import { useEffect, useSyncExternalStore } from 'react'
import { holdsOlder, type TaskDetail } from '@latch-code/protocol'
import { api } from './api.ts'

/**
 * The open session's older history, read a page of whole turns at a time (docs/STREAMING.md#分段读取历史). The page
 * that holds the connection (`useHarness`) does the reading; anything that needs rows it does not hold yet asks here.
 */
export interface HistoryLoader {
  /** The page just before what is shown. True when rows were added. */
  older(sessionId: string): Promise<boolean>
  /** Pages until the message `until` is held, or every page for `'all'`. True when that is now held. */
  until(sessionId: string, until: string): Promise<boolean>
}

export interface HistoryLoad {
  sessionId: string | null
  loading: boolean
  /** The last read failed; the rows held stay, and the next ask reads again. */
  failed: boolean
}

/** Whether `detail` holds the message `id`, as a row or as a step of a subagent's row. */
export function holdsMessage(detail: Pick<TaskDetail, 'messages'>, id: string): boolean {
  for (const message of detail.messages) {
    if (message.id === id) return true
    if (message.subagent && holdsMessage({ messages: message.subagent.steps }, id)) return true
  }
  return false
}

/**
 * Whether a row the page is about to show waits for older history: none of `ids` is held while older pages are still to
 * read. Starts reading them; the caller tries again when the detail changes.
 */
export function awaitingHistory(
  detail: Pick<TaskDetail, 'summary' | 'messages' | 'history'> | null | undefined,
  ids: ReadonlyArray<string | undefined>,
): boolean {
  if (!detail || !holdsOlder(detail)) return false
  const wanted = ids.filter((id): id is string => id !== undefined)
  if (!wanted.length || wanted.some(id => holdsMessage(detail, id))) return false
  void loadHistoryUntil(detail.summary.id, wanted[0]!)
  return true
}

const IDLE: HistoryLoad = { sessionId: null, loading: false, failed: false }
let loader: HistoryLoader | null = null
let state = IDLE
const listeners = new Set<() => void>()

export function registerHistoryLoader(next: HistoryLoader | null): void {
  loader = next
}

export function setHistoryLoad(next: HistoryLoad): void {
  if (next.sessionId === state.sessionId && next.loading === state.loading && next.failed === state.failed) return
  state = next
  for (const listener of listeners) listener()
}

type HistoryListener = (sessionId: string, trimming: boolean) => void
const olderRows = new Set<HistoryListener>()
/** Called before the history boundary moves, while the previous reading row is still on screen. */
export function onOlderRows(listener: HistoryListener): () => void {
  olderRows.add(listener)
  return () => {
    olderRows.delete(listener)
  }
}
export function announceOlderRows(sessionId: string, trimming: boolean): void {
  for (const listener of olderRows) listener(sessionId, trimming)
}

export const loadOlderHistory = (sessionId: string): Promise<boolean> => loader?.older(sessionId) ?? Promise.resolve(false)
export const loadHistoryUntil = (sessionId: string, until: string): Promise<boolean> =>
  loader?.until(sessionId, until) ?? Promise.resolve(false)
/** Every page of the session's history, for what reads all of it (find, printing, export). */
export const loadAllHistory = (sessionId: string): Promise<boolean> => loadHistoryUntil(sessionId, 'all')

const subscribe = (listener: () => void) => {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

/** Whether the open session's older history is being read, or its last read failed. */
export function useHistoryLoad(sessionId: string | null | undefined): HistoryLoad {
  const current = useSyncExternalStore(subscribe, () => state)
  return current.sessionId === sessionId ? current : IDLE
}

/**
 * Reads the rest of the history while `wanted` holds and the detail is only its newest pages. Returns whether `detail`
 * is the session's whole history, so a reader of all of it can wait instead of showing part as everything.
 */
export function useWholeHistory(detail: Pick<TaskDetail, 'summary' | 'history'> | null | undefined, wanted: boolean): boolean {
  const id = detail?.summary.id
  const older = holdsOlder(detail)
  useEffect(() => {
    if (wanted && older && id) void loadAllHistory(id)
  }, [wanted, older, id])
  return !older
}

/**
 * The whole session for what is made from all of it at once (a copy, an export): `detail` when it holds everything,
 * otherwise the Host's complete detail, read under the same checks as any read.
 */
export async function wholeDetail(detail: TaskDetail): Promise<TaskDetail> {
  if (!holdsOlder(detail)) return detail
  const whole = await api<TaskDetail>(`tasks/${encodeURIComponent(detail.summary.id)}`)
  if (whole.summary.id !== detail.summary.id) throw new Error('session mismatch')
  return whole
}
