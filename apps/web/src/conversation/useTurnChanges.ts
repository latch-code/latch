import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from 'react'
import type { TurnChanges } from '@latch-code/protocol'
import { sameData, type Turn } from '../conversation.ts'
import { changeListCache, fetchChangeListShared, fetchTurnChangesShared, forgetSessionChangesCache } from '../core/sessionCache.ts'
import type { HostApi } from '../core/api.ts'
import { useApi } from '../core/hostScope.tsx'
import { registerAuthorityHandler } from '../core/authorityRegistry.ts'
import { takeReadAhead } from '../core/readAheadBudget.ts'
import { matchTurnChanges, turnListSearch } from './turnChanges.ts'

/** What a session's records are until the Host has answered for them, told from an answer that holds none by identity. */
export const UNREAD_TURN_CHANGES: ReadonlyMap<string, TurnChanges> = new Map()
/** A run just settled may take a while to be recorded: the Host snapshots its folders first, up to its own time limit per folder. */
const SETTLE_RETRY = 1500
const SETTLE_RETRIES = 40
/** Coming back to the page re-reads the records, for what another device did; flicking between windows should not. */
const RETURN_INTERVAL = 30_000
const TURN_CHANGES_CACHE_LIMIT = 32
/** How many of a session's last recorded turns have their file lists read ahead: the cards that stand at its foot. */
const PREWARM_LISTS = 3
/** Speculative hover pre-warms only the latest turn's card so sweeping across rows does not saturate Host diff work. */
const PREWARM_AHEAD_LISTS = 1

let turnChangesAuthority: string | null = null
/** By `api.scope` + session. */
const turnChangesCache = new Map<string, { sessionId: string; revision: string; turns: TurnChanges[] }>()
/** Sessions whose records are being read ahead, by the same key: a rest and the press after it ask once. */
const prewarming = new Set<string>()

/** Purges cached per-turn change records synchronously whenever Host authority or device scope changes. */
export function bindTurnChangesAuthority(authority: string | null): void {
  if (turnChangesAuthority === authority) return
  turnChangesAuthority = authority
  turnChangesCache.clear()
}
registerAuthorityHandler(bindTurnChangesAuthority)

export function forgetTurnChanges(sessionId: string): void {
  for (const [key, entry] of turnChangesCache) if (entry.sessionId === sessionId) turnChangesCache.delete(key)
}

function readCachedTurnChanges(api: HostApi, sessionId: string): { revision: string; turns: TurnChanges[] } | undefined {
  if (turnChangesAuthority === null) return undefined
  const key = api.scope + sessionId
  const hit = turnChangesCache.get(key)
  if (!hit) return undefined
  turnChangesCache.delete(key)
  turnChangesCache.set(key, hit)
  return hit
}

function writeCachedTurnChanges(api: HostApi, sessionId: string, revision: string, turns: TurnChanges[]): void {
  if (turnChangesAuthority === null) return
  const key = api.scope + sessionId
  turnChangesCache.delete(key)
  turnChangesCache.set(key, { sessionId, revision, turns })
  while (turnChangesCache.size > TURN_CHANGES_CACHE_LIMIT) {
    const oldest = turnChangesCache.keys().next().value
    if (oldest === undefined) break
    turnChangesCache.delete(oldest)
  }
}

/**
 * Reads a session's records as it is about to be opened, and the file lists of its last turns' cards, so those cards
 * are drawn with its first frame instead of pushing the conversation a frame later. Kept without a revision: the
 * opened session reads again against its own. `ahead`: the session is only rested on or pressed, not opened, so these
 * requests come out of the budget for reading ahead.
 */
function prewarmTurnLists(api: HostApi, sessionId: string, turns: readonly TurnChanges[], count: number): void {
  const listed = turns.filter(turn => turn.state === 'settled' && (turn.files ?? 0) > 0 && !turn.undone).slice(-count)
  for (const turn of listed) {
    const search = turnListSearch(turn.turnId)
    if (!changeListCache.get(`${sessionId}\0${search}`)) void fetchChangeListShared(api, sessionId, search).catch(() => undefined)
  }
}

export function prewarmTurnChanges(api: HostApi, sessionId: string, ahead = false): void {
  const authority = turnChangesAuthority
  const key = api.scope + sessionId
  if (authority === null) return
  const existing = turnChangesCache.get(key)
  if (existing) {
    if (!ahead) prewarmTurnLists(api, sessionId, existing.turns, PREWARM_LISTS)
    return
  }
  if (prewarming.has(key)) return
  if (ahead && !takeReadAhead(1 + PREWARM_LISTS)) return
  prewarming.add(key)
  void fetchTurnChangesShared(api, sessionId)
    .finally(() => prewarming.delete(key))
    .then(turns => {
      if (turnChangesAuthority !== authority || turnChangesCache.has(key)) return
      writeCachedTurnChanges(api, sessionId, '', turns)
      prewarmTurnLists(api, sessionId, turns, ahead ? PREWARM_AHEAD_LISTS : PREWARM_LISTS)
    })
    .catch(() => undefined)
}

type ChangesWriter = 'conversation' | 'panel'
const writeListeners = new Set<(sessionId: string, from: ChangesWriter) => void>()

/** An undo pressed in one place: the other place that can press it shows the same turn and must not go on offering it. */
export function announceChangesWrite(sessionId: string, from: ChangesWriter): void {
  forgetTurnChanges(sessionId)
  forgetSessionChangesCache(sessionId)
  for (const listener of writeListeners) listener(sessionId, from)
}

export function onChangesWrite(listener: (sessionId: string, from: ChangesWriter) => void): () => void {
  writeListeners.add(listener)
  return () => {
    writeListeners.delete(listener)
  }
}

/**
 * What the records were last read against. An undo moves neither the session's time nor its status, so this device says
 * when it did one, and returning to the page stands in for what another device may have done.
 */
export function useChangesRevision({
  sessionId,
  enabled,
  active,
  updatedAt,
}: {
  sessionId: string
  enabled: boolean
  active: boolean
  updatedAt: string
}) {
  const [reads, refresh] = useReducer((count: number) => count + 1, 0)
  useEffect(
    () =>
      onChangesWrite((written, from) => {
        if (written === sessionId && from === 'panel') refresh()
      }),
    [sessionId],
  )
  useEffect(() => {
    if (!enabled) return undefined
    let last = Date.now()
    const onVisibility = () => {
      if (document.visibilityState !== 'visible' || Date.now() - last < RETURN_INTERVAL) return
      last = Date.now()
      refresh()
    }
    document.addEventListener('visibilitychange', onVisibility)
    return () => {
      document.removeEventListener('visibilitychange', onVisibility)
    }
  }, [enabled])
  return { revision: active ? 'active' : `${updatedAt}\n${reads}`, refresh: useCallback(() => refresh(), []) }
}

/**
 * The Host's per-turn records of a session, matched to its turns. It reads them when the session is opened and whenever a
 * run ends or something else about the session moves on (`revision`), and never while a run streams, because nothing is
 * settled then.
 */
export function useTurnChanges(
  sessionId: string,
  turns: readonly Turn[],
  { enabled, revision, active, latestRunId }: { enabled: boolean; revision: string; active: boolean; latestRunId?: string },
): ReadonlyMap<string, TurnChanges> {
  const api = useApi()
  const cached = enabled ? readCachedTurnChanges(api, sessionId) : undefined
  const [records, setRecords] = useState<{ sessionId: string; turns: TurnChanges[] } | null>(() =>
    cached ? { sessionId, turns: cached.turns } : null,
  )
  const retries = useRef(0)
  useEffect(() => {
    if (!enabled || active) return undefined
    const hit = readCachedTurnChanges(api, sessionId)
    if (hit) {
      setRecords(current =>
        current?.sessionId === sessionId && sameData(current.turns, hit.turns) ? current : { sessionId, turns: hit.turns },
      )
      if (hit.revision === revision && hit.turns.at(-1)?.state !== 'running') return undefined
    }
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
    const read = () => {
      void fetchTurnChangesShared(api, sessionId, controller.signal)
        .then(turns => {
          if (controller.signal.aborted) return
          writeCachedTurnChanges(api, sessionId, revision, turns)
          setRecords(current => (current?.sessionId === sessionId && sameData(current.turns, turns) ? current : { sessionId, turns }))
          if (turns.at(-1)?.state === 'running' && retries.current < SETTLE_RETRIES) {
            retries.current++
            timer = setTimeout(read, SETTLE_RETRY)
          }
        })
        .catch(() => {
          if (!controller.signal.aborted) setRecords(current => (current?.sessionId === sessionId ? current : { sessionId, turns: [] }))
        })
    }
    retries.current = 0
    read()
    return () => {
      controller.abort()
      if (timer !== undefined) clearTimeout(timer)
    }
  }, [enabled, active, sessionId, revision, api])
  const list = records?.sessionId === sessionId ? records.turns : cached?.turns
  const turnKeys = useMemo(() => turns.map(turn => `${turn.key}:${turn.user?.createdAt ?? ''}`).join('\n'), [turns])
  const stable = useRef(turns)
  stable.current = turns
  return useMemo(
    () => (list ? matchTurnChanges(stable.current, list, latestRunId) : UNREAD_TURN_CHANGES),
    // The match reads the keys and start times of the turns, not their content.
    [list, turnKeys, latestRunId],
  )
}
