import { createContext, useCallback, useContext, useEffect, useSyncExternalStore } from 'react'
import { githubItemSummaryKey, type GitHubItemRef, type GitHubItemSummary } from '@latch-code/protocol'
import type { HostApi } from './api.ts'
import { registerAuthorityHandler } from './authorityRegistry.ts'
import { useApi } from './hostScope.tsx'

export interface GitHubLinkScope {
  sessionId?: string
  roomId?: string
  enabled: boolean
  /** Whether the Host exposes same-origin cached GitHub author avatars for this device's data scope. */
  avatars?: boolean
}

export const GitHubLinkScopeContext = createContext<GitHubLinkScope | undefined>(undefined)

export interface ObservedGitHubSummary {
  summary: GitHubItemSummary
  observedAt: string
}

type TargetItem = GitHubItemRef & { kind: 'pull' | 'issue' }
type EntryState = { kind: 'hit'; value: ObservedGitHubSummary } | { kind: 'miss'; expiresAt: number }

const BATCH_LIMIT = 16
const GATHER_MS = 80
const ENTRIES_LIMIT = 256
const MISS_TTL_MS = 5 * 60_000
const FAILURE_COOLDOWN_MS = 30_000

class ScopedSummaryStore {
  private readonly entries = new Map<string, EntryState>()
  private readonly pending = new Map<string, { scopeKey: string; sessionId?: string; roomId?: string; item: TargetItem }>()
  private readonly inflight = new Set<string>()
  private readonly keyListeners = new Map<string, Set<() => void>>()
  private readonly keyRevisions = new Map<string, number>()
  private timer: ReturnType<typeof setTimeout> | undefined
  private closed = false

  constructor(private readonly api: HostApi) {}

  subscribeKey(key: string, listener: () => void): () => void {
    let set = this.keyListeners.get(key)
    if (!set) {
      set = new Set()
      this.keyListeners.set(key, set)
    }
    set.add(listener)
    return () => {
      const current = this.keyListeners.get(key)
      if (!current) return
      current.delete(listener)
      if (current.size === 0) this.keyListeners.delete(key)
    }
  }

  revision(key: string): number {
    return this.keyRevisions.get(key) ?? 0
  }

  get(key: string): ObservedGitHubSummary | undefined {
    const entry = this.entries.get(key)
    return entry?.kind === 'hit' ? entry.value : undefined
  }

  seed(summary: GitHubItemSummary, observedAt: string): void {
    const key = githubItemSummaryKey(summary)
    this.setEntry(key, { kind: 'hit', value: { summary, observedAt } })
    this.bump([key])
  }

  want(scope: GitHubLinkScope, item: TargetItem): void {
    if (this.closed || !scope.enabled || (!scope.sessionId && !scope.roomId)) return
    const key = githubItemSummaryKey(item)
    const cached = this.entries.get(key)
    if (cached && (cached.kind === 'hit' || cached.expiresAt > Date.now())) return
    if (cached) this.entries.delete(key)
    const scopeKey = scope.sessionId ? `s:${scope.sessionId}` : `r:${scope.roomId!}`
    const requestKey = `${scopeKey}\0${key}`
    if (this.inflight.has(requestKey) || this.pending.has(requestKey)) return
    this.pending.set(requestKey, {
      scopeKey,
      ...(scope.sessionId ? { sessionId: scope.sessionId } : {}),
      ...(scope.roomId ? { roomId: scope.roomId } : {}),
      item,
    })
    if (this.timer === undefined) {
      this.timer = setTimeout(() => {
        this.timer = undefined
        void this.flush()
      }, GATHER_MS)
    }
  }

  close(): void {
    this.closed = true
    clearTimeout(this.timer)
    this.timer = undefined
    this.pending.clear()
    this.inflight.clear()
    this.entries.clear()
    this.keyListeners.clear()
    this.keyRevisions.clear()
  }

  private setEntry(key: string, state: EntryState): void {
    this.entries.delete(key)
    this.entries.set(key, state)
    while (this.entries.size > ENTRIES_LIMIT) {
      const oldest = this.entries.keys().next().value
      if (oldest === undefined) break
      this.entries.delete(oldest)
    }
  }

  private bump(keys: readonly string[]): void {
    const notified = new Set<() => void>()
    for (const key of keys) {
      this.keyRevisions.set(key, (this.keyRevisions.get(key) ?? 0) + 1)
      const listeners = this.keyListeners.get(key)
      if (!listeners) continue
      for (const listener of listeners) {
        if (notified.has(listener)) continue
        notified.add(listener)
        listener()
      }
    }
  }

  private async flush(): Promise<void> {
    if (this.closed || this.pending.size === 0) return
    const first = this.pending.values().next().value
    if (!first) return
    const batch: Array<{ requestKey: string; item: TargetItem }> = []
    for (const [requestKey, entry] of this.pending) {
      if (entry.scopeKey !== first.scopeKey) continue
      this.pending.delete(requestKey)
      this.inflight.add(requestKey)
      batch.push({ requestKey, item: entry.item })
      if (batch.length >= BATCH_LIMIT) break
    }
    if (this.pending.size > 0 && this.timer === undefined) {
      this.timer = setTimeout(() => {
        this.timer = undefined
        void this.flush()
      }, GATHER_MS)
    }
    try {
      const response = await this.api<{ items: GitHubItemSummary[]; observedAt: string }>('github/link-summaries', {
        method: 'POST',
        body: {
          ...(first.sessionId ? { sessionId: first.sessionId } : { roomId: first.roomId }),
          items: batch.map(({ item }) => ({
            host: item.host,
            owner: item.owner,
            name: item.name,
            kind: item.kind,
            number: item.number,
          })),
        },
      })
      if (this.closed) return
      const found = new Map<string, GitHubItemSummary>()
      for (const summary of response.items ?? []) found.set(githubItemSummaryKey(summary), summary)
      const changed: string[] = []
      for (const { item } of batch) {
        const key = githubItemSummaryKey(item)
        const hit = found.get(key)
        if (hit) {
          this.setEntry(key, { kind: 'hit', value: { summary: hit, observedAt: response.observedAt } })
          changed.push(key)
        } else if (!this.entries.has(key)) {
          this.setEntry(key, { kind: 'miss', expiresAt: Date.now() + MISS_TTL_MS })
        }
      }
      if (changed.length > 0) this.bump(changed)
    } catch {
      /* Remain quiet when gh is unavailable or the device lacks access; apply a short cooldown to prevent retry storms. */
      if (!this.closed) {
        const retryAt = Date.now() + FAILURE_COOLDOWN_MS
        for (const { item } of batch) {
          const key = githubItemSummaryKey(item)
          if (!this.entries.has(key)) this.setEntry(key, { kind: 'miss', expiresAt: retryAt })
        }
      }
    } finally {
      for (const { requestKey } of batch) this.inflight.delete(requestKey)
    }
  }
}

let currentAuthority: string | null = null
const stores = new Map<string, ScopedSummaryStore>()

export function bindGitHubLinkSummaryAuthority(authority: string | null): void {
  if (currentAuthority === authority) return
  currentAuthority = authority
  for (const store of stores.values()) store.close()
  stores.clear()
}
registerAuthorityHandler(bindGitHubLinkSummaryAuthority)

function storeFor(api: HostApi): ScopedSummaryStore | undefined {
  if (currentAuthority === null) return undefined
  let store = stores.get(api.scope)
  if (!store) {
    store = new ScopedSummaryStore(api)
    stores.set(api.scope, store)
  }
  return store
}

export function seedGitHubLinkSummary(api: HostApi, summary: GitHubItemSummary, observedAt: string): void {
  storeFor(api)?.seed(summary, observedAt)
}

/**
 * Reads cached metadata for a pull request or issue cited in an active conversation, queuing a bounded Host batch read
 * once the message settles (never on hover).
 */
export function useGitHubLinkSummary(
  item: (GitHubItemRef & { kind: 'pull' | 'issue' }) | undefined,
  skipFetch = false,
): ObservedGitHubSummary | undefined {
  const api = useApi()
  const scope = useContext(GitHubLinkScopeContext)
  const store = item ? storeFor(api) : undefined
  const key = item ? githubItemSummaryKey(item) : ''
  const subscribe = useCallback((listener: () => void) => (store && key ? store.subscribeKey(key, listener) : () => {}), [store, key])
  useSyncExternalStore(
    subscribe,
    () => (store && key ? store.revision(key) : 0),
    () => 0,
  )
  useEffect(() => {
    if (!store || !scope?.enabled || !item || skipFetch) return
    store.want(scope, item)
  }, [store, scope, item, skipFetch, key])
  return store && key ? store.get(key) : undefined
}
