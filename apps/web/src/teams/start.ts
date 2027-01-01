import { useCallback, useEffect, useRef, useState } from 'react'
import { useMounted } from '../hooks/useMounted.ts'
import type { TeamAnswer, TeamCreateAnswer, TeamCreateInput, TeamDeleteAnswer, TeamStartInput, TeamSummary } from '@latch-code/protocol'
import { ApiError, errorMessage, newRequestId } from '../core/api.ts'
import { useApi } from '../core/hostScope.tsx'
import { unconfirmedReason } from '../core/sendingMessage.ts'
import { storageGet, storageSet } from '../preferences.ts'
import type { TeamRow, TeamSplitWay } from './model.ts'

/**
 * What a person wrote for a session's or start page's team and has not started, and a start whose answer never came.
 * Kept in this page's memory only, by device and session (or proposal): closing the panel or opening another session
 * keeps it, a reload does not, and nothing of it is written to the browser's storage.
 */
const drafts = new Map<string, TeamRow[]>()
/** `proposed`: one row for each entry as it was proposed, for those the person removed too. */
type SplitDraft = { rows: TeamRow[]; proposed: TeamRow[] }
const splits = new Map<string, SplitDraft>()
const acceptances = new Map<string, string>()
type RememberedSplitWay = Exclude<TeamSplitWay, 'auto'>
const splitWays = new Map<string, RememberedSplitWay>()
const unanswered = new Map<string, TeamStartInput>()
const unansweredCreates = new Map<string, TeamCreateInput>()
const KEPT = 64

function keep<T>(store: Map<string, T>, key: string, value: T | undefined): void {
  store.delete(key)
  if (value === undefined) return
  store.set(key, value)
  for (const old of store.keys()) {
    if (store.size <= KEPT) break
    store.delete(old)
  }
}

export const draftKey = (deviceId: string, sessionId: string) => `${deviceId}\n${sessionId}`

/** The rows of a session's list; `initial` fills a list nobody wrote yet. */
export function useTeamDraft(name: string, initial: () => TeamRow[]): [TeamRow[], (rows: TeamRow[] | undefined) => void] {
  const api = useApi()
  const key = api.scope + name
  const [rows, setRows] = useState<TeamRow[]>(() => drafts.get(key) ?? initial())
  const fill = useRef(initial)
  fill.current = initial
  const write = useCallback(
    (next: TeamRow[] | undefined) => {
      keep(drafts, key, next)
      setRows(next ?? fill.current())
    },
    [key],
  )
  return [rows, write]
}

/**
 * The rows of a split an agent proposed, as the person has them. `fill` brings in what the proposal says now: an entry
 * that is new is added and one decided elsewhere goes, while a row the person added, changed or removed stays that way.
 */
export function useSplitDraft(name: string): [TeamRow[], (rows: TeamRow[]) => void, (proposed: TeamRow[]) => void] {
  const api = useApi()
  const key = api.scope + name
  const [split, setSplit] = useState<SplitDraft>({ rows: [], proposed: [] })
  const put = (next: SplitDraft) => {
    keep(splits, key, next)
    setSplit(next)
  }
  const fill = (proposed: TeamRow[]) => {
    const had = splits.get(key) ?? { rows: [], proposed: [] }
    const kept = had.rows.flatMap(row => {
      const now = proposed.find(item => item.id === row.id)
      if (!now) return row.proposalEntry ? [] : [row]
      return [had.proposed.includes(row) ? now : row]
    })
    put({ rows: [...kept, ...proposed.filter(row => !had.proposed.some(item => item.id === row.id))], proposed })
  }
  return [split.rows, rows => put({ ...split, rows }), fill]
}

/** Acceptance criteria draft (`验收要求`) for a session, start page or proposal split card, kept in page memory. */
export function useTeamAcceptanceDraft(name: string, initial = ''): [string, (value: string | undefined) => void] {
  const api = useApi()
  const key = api.scope + name
  const [value, setValue] = useState<string>(() => acceptances.get(key) ?? initial)
  const write = useCallback(
    (next: string | undefined) => {
      keep(acceptances, key, next)
      setValue(next ?? initial)
    },
    [key, initial],
  )
  return [value, write]
}

/** Keep the drafting choice in page memory. Authorization to start a team is for one submission. */
export function useTeamSplitWay(
  name: string,
  fallback: RememberedSplitWay = 'manual',
): [TeamSplitWay, (way: TeamSplitWay) => void, () => void] {
  const api = useApi()
  const key = api.scope + name
  const [way, setWay] = useState<TeamSplitWay>(() => splitWays.get(key) ?? fallback)
  const write = useCallback(
    (next: TeamSplitWay) => {
      if (next !== 'auto') keep(splitWays, key, next)
      setWay(next)
    },
    [key],
  )
  const discardAuto = useCallback(
    () => setWay(previous => (previous === 'auto' ? (splitWays.get(key) ?? fallback) : previous)),
    [key, fallback],
  )
  return [way, write, discardAuto]
}

const leadHarnessStorageKey = (deviceId: string) => `latch.teamLeadHarness.${deviceId}`

/**
 * The Lead Harness remembered for this device on the start page's Team mode. Mandatory and NEVER pre-selected until this
 * device has explicitly chosen one in Team mode.
 */
export function useRememberedLeadHarness(deviceId: string): [string | undefined, (harnessId: string) => void] {
  const [harnessId, setHarnessId] = useState<string | undefined>(() => {
    const saved = storageGet(leadHarnessStorageKey(deviceId))
    return saved && saved.trim() ? saved.trim() : undefined
  })
  useEffect(() => {
    const saved = storageGet(leadHarnessStorageKey(deviceId))
    setHarnessId(saved && saved.trim() ? saved.trim() : undefined)
  }, [deviceId])
  const choose = useCallback(
    (next: string) => {
      storageSet(leadHarnessStorageKey(deviceId), next)
      setHarnessId(next)
    },
    [deviceId],
  )
  return [harnessId, choose]
}

export type TeamStartState =
  | { state: 'idle' }
  | { state: 'sending' }
  /** No answer came: the same request is what 重试 sends, so the Host starts nothing twice. */
  | { state: 'unknown'; reason: string }
  | { state: 'refused'; reason: string; code?: string }

/**
 * Starts a team of `sessionId`. A start that got no answer is kept as it was sent and sent again unchanged (same
 * `requestId`, same content: the Host answers the same team); only a refusal lets a new request be made.
 */
export function useTeamStart(name: string, sessionId: string, refresh: () => Promise<void>) {
  const api = useApi()
  const key = api.scope + name
  const [status, setStatus] = useState<TeamStartState>(() => (unanswered.has(key) ? { state: 'unknown', reason: '' } : { state: 'idle' }))
  const flying = useRef(false)
  const alive = useMounted()
  const set = (next: TeamStartState) => {
    if (alive.current) setStatus(next)
  }
  const start = useCallback(
    async (body: Omit<TeamStartInput, 'requestId'>): Promise<TeamSummary | undefined> => {
      if (flying.current) return undefined
      const request = unanswered.get(key) ?? { requestId: newRequestId(), ...body }
      flying.current = true
      keep(unanswered, key, request)
      set({ state: 'sending' })
      try {
        const { team } = await api<TeamAnswer>(`tasks/${encodeURIComponent(sessionId)}/team`, { method: 'POST', body: request })
        keep(unanswered, key, undefined)
        await refresh().catch(() => {})
        set({ state: 'idle' })
        return team
      } catch (cause) {
        const reason = unconfirmedReason(cause)
        if (reason !== null) {
          set({ state: 'unknown', reason })
          return undefined
        }
        keep(unanswered, key, undefined)
        const code = cause instanceof ApiError ? cause.code : undefined
        set({ state: 'refused', reason: errorMessage(cause), ...(code ? { code } : {}) })
        if (code === 'proposal-changed' || code === 'proposal-decided' || code === 'team-open' || code === 'team-lead')
          await refresh().catch(() => {})
        return undefined
      } finally {
        flying.current = false
      }
    },
    [api, key, sessionId, refresh],
  )
  /** Gives up a start that got no answer: the list can be edited again, and the next start is a new request. */
  const forget = useCallback(() => {
    if (flying.current) return
    keep(unanswered, key, undefined)
    set({ state: 'idle' })
  }, [key])
  return { status, start, forget }
}

/**
 * Starts a lead session (and optional member tasks) from the start page via `POST /teams`. Reuses the exact `requestId`
 * and payload while the answer is unknown, so retrying never creates a second lead session or team.
 */
export function useTeamCreate(name: string, refresh: () => Promise<void>) {
  const api = useApi()
  const key = api.scope + name
  const [status, setStatus] = useState<TeamStartState>(() =>
    unansweredCreates.has(key) ? { state: 'unknown', reason: '' } : { state: 'idle' },
  )
  const flying = useRef(false)
  const alive = useMounted()
  const set = (next: TeamStartState) => {
    if (alive.current) setStatus(next)
  }
  const create = useCallback(
    async (body: Omit<TeamCreateInput, 'requestId'>): Promise<TeamCreateAnswer | undefined> => {
      if (flying.current) return undefined
      const request = unansweredCreates.get(key) ?? { requestId: newRequestId(), ...body }
      flying.current = true
      keep(unansweredCreates, key, request)
      set({ state: 'sending' })
      try {
        const answer = await api<TeamCreateAnswer>('teams', { method: 'POST', body: request })
        keep(unansweredCreates, key, undefined)
        await refresh().catch(() => {})
        set({ state: 'idle' })
        return answer
      } catch (cause) {
        const reason = unconfirmedReason(cause)
        if (reason !== null) {
          set({ state: 'unknown', reason })
          return undefined
        }
        keep(unansweredCreates, key, undefined)
        const code = cause instanceof ApiError ? cause.code : undefined
        set({ state: 'refused', reason: errorMessage(cause), ...(code ? { code } : {}) })
        return undefined
      } finally {
        flying.current = false
      }
    },
    [api, key, refresh],
  )
  const forget = useCallback(() => {
    if (flying.current) return
    keep(unansweredCreates, key, undefined)
    set({ state: 'idle' })
  }, [key])
  return { status, create, forget }
}

/** Ends a team (`POST /teams/:id/stop`): in flight until the Host answers; a failure comes back in words. */
export function useTeamStop(teamId: string, refresh: () => Promise<void>) {
  const api = useApi()
  const [status, setStatus] = useState<{ state: 'idle' | 'sending' }>({ state: 'idle' })
  const request = useRef<string | undefined>(undefined)
  const flying = useRef(false)
  const alive = useMounted()
  const stop = useCallback(async (): Promise<string | undefined> => {
    if (flying.current) return undefined
    flying.current = true
    setStatus({ state: 'sending' })
    request.current ??= newRequestId()
    try {
      await api<TeamAnswer>(`teams/${encodeURIComponent(teamId)}/stop`, { method: 'POST', body: { requestId: request.current } })
      request.current = undefined
      await refresh().catch(() => {})
      return undefined
    } catch (cause) {
      if (unconfirmedReason(cause) === null) request.current = undefined
      if (cause instanceof ApiError && (cause.code === 'team-ended' || cause.code === 'team-not-found')) await refresh().catch(() => {})
      return errorMessage(cause)
    } finally {
      flying.current = false
      if (alive.current) setStatus({ state: 'idle' })
    }
  }, [api, teamId, refresh])
  return { status, stop }
}

/** Deletes a settled team record (`DELETE /teams/:id`), reusing the same `requestId` if the response is unknown. */
export function useTeamDelete(teamId: string, refresh: () => Promise<void>) {
  const api = useApi()
  const [status, setStatus] = useState<{ state: 'idle' | 'sending' }>({ state: 'idle' })
  const request = useRef<string | undefined>(undefined)
  const flying = useRef(false)
  const alive = useMounted()
  const remove = useCallback(async (): Promise<string | undefined> => {
    if (flying.current) return undefined
    flying.current = true
    setStatus({ state: 'sending' })
    request.current ??= newRequestId()
    try {
      await api<TeamDeleteAnswer>(`teams/${encodeURIComponent(teamId)}`, { method: 'DELETE', body: { requestId: request.current } })
      request.current = undefined
      await refresh().catch(() => {})
      return undefined
    } catch (cause) {
      if (unconfirmedReason(cause) === null) request.current = undefined
      if (cause instanceof ApiError && (cause.code === 'team-still-open' || cause.code === 'team-not-found'))
        await refresh().catch(() => {})
      return errorMessage(cause)
    } finally {
      flying.current = false
      if (alive.current) setStatus({ state: 'idle' })
    }
  }, [api, teamId, refresh])
  return { status, remove }
}
