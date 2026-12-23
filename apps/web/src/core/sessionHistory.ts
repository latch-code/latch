import { useEffect, useSyncExternalStore } from 'react'
import { holdsOlder, type TaskDetail } from '@latch-code/protocol'
import type { HostApi } from './api.ts'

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
// One reader per connected computer. Session IDs are unique across them, and a reader answers only for the session it has
// open, so asking each in turn reaches the right one.
const loaders = new Set<HistoryLoader>()
const loads = new Map<string, HistoryLoad>()
const listeners = new Set<() => void>()

/** Registers a connection's reader. Returns the way to take it back. */
export function registerHistoryLoader(next: HistoryLoader): () => void {
  loaders.add(next)
  return () => {
    loaders.delete(next)
  }
}

export function setHistoryLoad(next: HistoryLoad): void {
  if (next.sessionId === null) return
  const before = loads.get(next.sessionId) ?? IDLE
  if (next.loading === before.loading && next.failed === before.failed) return
  if (next.loading || next.failed) loads.set(next.sessionId, next)
  else loads.delete(next.sessionId)
  for (const listener of listeners) listener()
}

function ask(read: (loader: HistoryLoader) => Promise<boolean>): Promise<boolean> {
  const [only, ...others] = loaders
  // One computer connected: its own promise, which every asker of the same page shares.
  if (only && !others.length) return read(only)
  return (async () => {
    for (const loader of [...loaders]) if (await read(loader)) return true
    return false
  })()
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

export const loadOlderHistory = (sessionId: string): Promise<boolean> => ask(loader => loader.older(sessionId))
export const loadHistoryUntil = (sessionId: string, until: string): Promise<boolean> => ask(loader => loader.until(sessionId, until))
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
  return useSyncExternalStore(subscribe, () => (sessionId ? loads.get(sessionId) : undefined) ?? IDLE)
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
export async function wholeDetail(api: HostApi, detail: TaskDetail): Promise<TaskDetail> {
  if (!holdsOlder(detail)) return detail
  const whole = await api<TaskDetail>(`tasks/${encodeURIComponent(detail.summary.id)}`)
  if (whole.summary.id !== detail.summary.id) throw new Error('session mismatch')
  return whole
}
