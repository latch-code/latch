import type {
  AttachmentCapabilities,
  ChangeList,
  ChangeTotals,
  FileDirectoryListing,
  GitDeliveryState,
  GitPrFollow,
  GitPrState,
  ProjectFolderBranches,
  ReviewNoteList,
  SessionOutputsList,
  TurnChanges,
  WorkbenchDeliveryEntry,
} from '@latch-code/protocol'
import type { HostApi } from './api.ts'
import { registerAuthorityHandler } from './authorityRegistry.ts'

let currentAuthority: string | null = null
let authorityVersion = 0

interface ManagedCache {
  clear(): void
  forgetSession?(sessionId: string): void
}

const ALL_CACHES = new Set<ManagedCache>()

/** Bounded LRU cache that automatically clears on Host/device/scope/sign-out authority changes. */
export class SessionLru<V> implements ManagedCache {
  private readonly map = new Map<string, V>()
  private readonly listeners = new Set<() => void>()
  private readonly sessionKey?: (key: string) => string | undefined

  constructor(
    private readonly limit: number,
    options?: { sessionKey?: (key: string) => string | undefined },
  ) {
    this.sessionKey = options?.sessionKey
    ALL_CACHES.add(this)
  }

  get(key: string): V | undefined {
    if (currentAuthority === null) return undefined
    const value = this.map.get(key)
    if (value === undefined) return undefined
    this.map.delete(key)
    this.map.set(key, value)
    return value
  }

  /** Readers of a cached value can follow updates and revocation without starting a second request. */
  subscribe = (listener: () => void) => {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  private changed() {
    // An authority change clears caches synchronously during App's render.
    if (this.listeners.size) queueMicrotask(() => this.listeners.forEach(listener => listener()))
  }

  set(key: string, value: V): void {
    if (currentAuthority === null) return
    this.map.delete(key)
    this.map.set(key, value)
    while (this.map.size > this.limit) {
      const oldest = this.map.keys().next().value
      if (oldest === undefined) break
      this.map.delete(oldest)
    }
    this.changed()
  }

  delete(key: string): void {
    if (this.map.delete(key)) this.changed()
  }

  deleteByPrefix(prefix: string): void {
    for (const key of [...this.map.keys()]) {
      if (key.startsWith(prefix)) this.delete(key)
    }
  }

  forgetSession(sessionId: string): void {
    if (!this.sessionKey) return
    for (const key of [...this.map.keys()]) {
      if (this.sessionKey(key) === sessionId) this.delete(key)
    }
  }

  clear(): void {
    this.map.clear()
    this.changed()
  }
}

const firstSegment = (key: string) => {
  const cut = key.indexOf('\0')
  return cut < 0 ? key : key.slice(0, cut)
}

const secondSegment = (key: string) => {
  const cut = key.indexOf('\0')
  return cut < 0 ? undefined : key.slice(cut + 1)
}

export interface CachedFileTreeBranch {
  listing?: FileDirectoryListing
  shown: number
  error?: string
  loading?: boolean
}

export interface CachedFileTree {
  roots: FileDirectoryListing['roots']
  branches: Record<string, CachedFileTreeBranch>
}

export const workbenchDeliveryCache = new SessionLru<WorkbenchDeliveryEntry>(64, { sessionKey: secondSegment })
export const changeListCache = new SessionLru<ChangeList>(64, { sessionKey: firstSegment })
/** What the changes panel last counted, and what the followed PR last told: a session opened again is drawn with them. */
export const changesTotalsCache = new SessionLru<ChangeTotals>(64, { sessionKey: firstSegment })
export const prNoticeCache = new SessionLru<NonNullable<GitPrFollow['notice']>>(32, { sessionKey: firstSegment })
export const turnListCache = new SessionLru<TurnChanges[]>(48, { sessionKey: firstSegment })
export const deliveryStateCache = new SessionLru<GitDeliveryState>(32, { sessionKey: firstSegment })
export const prStateCache = new SessionLru<GitPrState>(32, { sessionKey: firstSegment })
export const reviewNotesCache = new SessionLru<ReviewNoteList>(32, { sessionKey: firstSegment })
export const outputsListCache = new SessionLru<SessionOutputsList>(32, { sessionKey: firstSegment })
// Keyed by `api.scope` + project id: a project's id is made from its name, so two computers can share one.
export const folderBranchesCache = new SessionLru<ProjectFolderBranches>(32)
export const attachmentCapsCache = new SessionLru<AttachmentCapabilities>(64)
export const fileTreeCache = new SessionLru<CachedFileTree>(24, {
  sessionKey: key => (key.startsWith('session:') ? firstSegment(key).slice('session:'.length) : undefined),
})

interface SharedFlight<T> {
  promise: Promise<T>
  controller: AbortController
  waiters: number
}

const inflightTurns = new Map<string, SharedFlight<TurnChanges[]>>()
const inflightChangeLists = new Map<string, SharedFlight<ChangeList>>()
// Local writes per session: a read started before one may answer from before it, so later reads neither join it nor
// let it fill the cache.
const changesWrites = new Map<string, number>()
const writesOf = (sessionId: string) => changesWrites.get(sessionId) ?? 0

function abortFlights<T>(flights: Map<string, SharedFlight<T>>): void {
  for (const flight of flights.values()) flight.controller.abort()
  flights.clear()
}

/** Synchronously purges every SWR session cache and aborts shared reads on Host/device/scope change or sign-out. */
export function bindSessionCacheAuthority(authority: string | null): void {
  if (currentAuthority === authority) return
  currentAuthority = authority
  authorityVersion++
  for (const cache of ALL_CACHES) cache.clear()
  abortFlights(inflightTurns)
  abortFlights(inflightChangeLists)
  changesWrites.clear()
}
registerAuthorityHandler(bindSessionCacheAuthority)

/** Drops every cached entry owned by a deleted or hidden session. */
export function forgetSessionCache(sessionId: string): void {
  for (const cache of ALL_CACHES) cache.forgetSession?.(sessionId)
}

/** Drops cached change/delivery reads for a session after a local write (undo/redo/discard/commit/stage). */
export function forgetSessionChangesCache(sessionId: string): void {
  changesWrites.set(sessionId, writesOf(sessionId) + 1)
  changeListCache.deleteByPrefix(`${sessionId}\0`)
  changesTotalsCache.forgetSession(sessionId)
  turnListCache.delete(sessionId)
  deliveryStateCache.delete(sessionId)
  workbenchDeliveryCache.forgetSession(sessionId)
}

function shareFlight<T>(
  flights: Map<string, SharedFlight<T>>,
  key: string,
  run: (signal: AbortSignal) => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  if (signal?.aborted) return Promise.reject(new DOMException('Aborted', 'AbortError'))
  let flight = flights.get(key)
  if (!flight) {
    const controller = new AbortController()
    const created: SharedFlight<T> = {
      controller,
      waiters: 0,
      promise: run(controller.signal).finally(() => {
        if (flights.get(key) === created) flights.delete(key)
      }),
    }
    created.promise.catch(() => {})
    flights.set(key, created)
    flight = created
  }
  flight.waiters++
  if (!signal) {
    return flight.promise.finally(() => {
      flight.waiters--
    })
  }
  return new Promise<T>((resolve, reject) => {
    let done = false
    const leave = (aborted: boolean) => {
      if (done) return false
      done = true
      signal.removeEventListener('abort', onAbort)
      flight.waiters--
      if (aborted && flight.waiters <= 0) {
        // An effect's next run asks again in the same commit: it must start a read, not join the one ending here.
        if (flights.get(key) === flight) flights.delete(key)
        flight.controller.abort()
      }
      return true
    }
    const onAbort = () => {
      if (leave(true)) reject(new DOMException('Aborted', 'AbortError'))
    }
    signal.addEventListener('abort', onAbort, { once: true })
    flight.promise.then(
      value => {
        if (leave(false)) resolve(value)
      },
      error => {
        if (leave(false)) reject(error)
      },
    )
  })
}

/** Coalesces concurrent `/changes/turns` reads for the same session and populates `turnListCache`. */
export function fetchTurnChangesShared(api: HostApi, sessionId: string, signal?: AbortSignal): Promise<TurnChanges[]> {
  const version = authorityVersion
  const writes = writesOf(sessionId)
  const key = `${api.scope}${version}\0${writes}\0${sessionId}`
  return shareFlight(
    inflightTurns,
    key,
    async sharedSignal => {
      const answer = await api<{ turns: TurnChanges[] }>(`tasks/${encodeURIComponent(sessionId)}/changes/turns`, {
        signal: sharedSignal,
      })
      if (version === authorityVersion && writes === writesOf(sessionId)) turnListCache.set(sessionId, answer.turns)
      return answer.turns
    },
    signal,
  )
}

/** Coalesces concurrent `/changes?...` reads for the same session+query and populates `changeListCache`. */
export function fetchChangeListShared(api: HostApi, sessionId: string, search: string, signal?: AbortSignal): Promise<ChangeList> {
  const version = authorityVersion
  const writes = writesOf(sessionId)
  const cacheKey = `${sessionId}\0${search}`
  const flightKey = `${api.scope}${version}\0${writes}\0${cacheKey}`
  return shareFlight(
    inflightChangeLists,
    flightKey,
    async sharedSignal => {
      const list = await api<ChangeList>(`tasks/${encodeURIComponent(sessionId)}/changes?${search}`, {
        signal: sharedSignal,
      })
      if (version === authorityVersion && writes === writesOf(sessionId)) changeListCache.set(cacheKey, list)
      return list
    },
    signal,
  )
}
