import { useCallback, useEffect, useSyncExternalStore } from 'react'
import { githubLogin } from '@latch-code/protocol'
import type { HostApi } from './api.ts'
import { registerAuthorityHandler } from './authorityRegistry.ts'
import { useApi } from './hostScope.tsx'

type AvatarMime = 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif'
type EntryState = { kind: 'hit'; url: string } | { kind: 'miss'; expiresAt: number }

const MAX_BYTES = 128 * 1024
const ENTRIES_LIMIT = 128
const MISS_TTL_MS = 60_000
const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const
const GIF87A_MAGIC = [0x47, 0x49, 0x46, 0x38, 0x37, 0x61] as const
const GIF89A_MAGIC = [0x47, 0x49, 0x46, 0x38, 0x39, 0x61] as const

function matchesBytes(bytes: Uint8Array, offset: number, magic: readonly number[]): boolean {
  return bytes.length >= offset + magic.length && magic.every((value, index) => bytes[offset + index] === value)
}

function sniffAvatarMime(bytes: Uint8Array): AvatarMime | undefined {
  if (bytes.byteLength === 0 || bytes.byteLength > MAX_BYTES) return undefined
  if (matchesBytes(bytes, 0, PNG_MAGIC)) return 'image/png'
  if (bytes.byteLength >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg'
  if (matchesBytes(bytes, 0, [0x52, 0x49, 0x46, 0x46]) && matchesBytes(bytes, 8, [0x57, 0x45, 0x42, 0x50])) return 'image/webp'
  if (matchesBytes(bytes, 0, GIF87A_MAGIC) || matchesBytes(bytes, 0, GIF89A_MAGIC)) return 'image/gif'
  return undefined
}

class ScopedAvatarStore {
  private readonly entries = new Map<string, EntryState>()
  private readonly inflight = new Map<string, AbortController>()
  private readonly keyListeners = new Map<string, Set<() => void>>()
  private readonly keyRevisions = new Map<string, number>()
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

  get(key: string): string | undefined {
    const entry = this.entries.get(key)
    return entry?.kind === 'hit' ? entry.url : undefined
  }

  want(login: string): void {
    if (this.closed || !githubLogin(login)) return
    const key = login.toLowerCase()
    const cached = this.entries.get(key)
    if (cached) {
      if (cached.kind === 'hit') {
        this.entries.delete(key)
        this.entries.set(key, cached)
        return
      }
      if (cached.expiresAt > Date.now()) return
      this.entries.delete(key)
    }
    if (this.inflight.has(key)) return
    const controller = new AbortController()
    this.inflight.set(key, controller)
    void this.api<ArrayBuffer>(`github/avatars/${encodeURIComponent(login)}`, {
      response: 'bytes',
      timeoutMs: 10_000,
      signal: controller.signal,
    })
      .then(bytes => {
        if (this.closed || controller.signal.aborted) return
        const mime = sniffAvatarMime(new Uint8Array(bytes))
        if (!mime) {
          this.setEntry(key, { kind: 'miss', expiresAt: Date.now() + MISS_TTL_MS })
          return
        }
        const url = URL.createObjectURL(new Blob([bytes], { type: mime }))
        this.setEntry(key, { kind: 'hit', url })
        this.bump(key)
      })
      .catch(() => {
        if (!this.closed && !controller.signal.aborted) {
          this.setEntry(key, { kind: 'miss', expiresAt: Date.now() + MISS_TTL_MS })
        }
      })
      .finally(() => {
        if (this.inflight.get(key) === controller) this.inflight.delete(key)
      })
  }

  markBroken(login: string, url: string): void {
    if (this.closed || !githubLogin(login)) return
    const key = login.toLowerCase()
    const current = this.entries.get(key)
    if (current?.kind !== 'hit' || current.url !== url) return
    this.setEntry(key, { kind: 'miss', expiresAt: Date.now() + MISS_TTL_MS })
    this.bump(key)
  }

  close(): void {
    this.closed = true
    for (const controller of this.inflight.values()) controller.abort()
    this.inflight.clear()
    for (const entry of this.entries.values()) {
      if (entry.kind === 'hit') URL.revokeObjectURL(entry.url)
    }
    this.entries.clear()
    this.keyListeners.clear()
    this.keyRevisions.clear()
  }

  private setEntry(key: string, state: EntryState): void {
    const previous = this.entries.get(key)
    if (previous?.kind === 'hit' && (state.kind !== 'hit' || previous.url !== state.url)) {
      URL.revokeObjectURL(previous.url)
    }
    this.entries.delete(key)
    this.entries.set(key, state)
    while (this.entries.size > ENTRIES_LIMIT) {
      const oldest = this.entries.entries().next().value
      if (!oldest) break
      const [oldestKey, oldestEntry] = oldest
      this.entries.delete(oldestKey)
      if (oldestEntry.kind === 'hit') URL.revokeObjectURL(oldestEntry.url)
      if (this.keyListeners.has(oldestKey)) this.bump(oldestKey)
      else this.keyRevisions.delete(oldestKey)
    }
  }

  private bump(key: string): void {
    this.keyRevisions.set(key, (this.keyRevisions.get(key) ?? 0) + 1)
    const listeners = this.keyListeners.get(key)
    if (!listeners) return
    for (const listener of listeners) listener()
  }
}

let currentAuthority: string | null = null
const stores = new Map<string, ScopedAvatarStore>()

export function bindGitHubAvatarAuthority(authority: string | null): void {
  if (currentAuthority === authority) return
  currentAuthority = authority
  for (const store of stores.values()) store.close()
  stores.clear()
}
registerAuthorityHandler(bindGitHubAvatarAuthority)

function storeFor(api: HostApi): ScopedAvatarStore | undefined {
  if (currentAuthority === null) return undefined
  let store = stores.get(api.scope)
  if (!store) {
    store = new ScopedAvatarStore(api)
    stores.set(api.scope, store)
  }
  return store
}

/**
 * Imperatively warms the local Host-cached avatar blob without subscribing the caller to store updates.
 * Calling this on pointer enter / focus lets the 400ms tooltip delay hide the local fetch so frame 1 shows the image.
 */
export function prefetchGitHubAvatar(api: HostApi, login: string | undefined, enabled: boolean): void {
  if (!enabled || !login || !githubLogin(login)) return
  storeFor(api)?.want(login)
}

/**
 * Reads a Host-cached GitHub author avatar via same-origin `/link/api/github/avatars/:login` as a verified local blob URL.
 * Returns `undefined` while loading, unavailable, or when avatars are disabled.
 */
export function useGitHubAvatar(login: string | undefined, enabled: boolean): { url: string | undefined; onError: (url: string) => void } {
  const api = useApi()
  const validLogin = enabled && login && githubLogin(login) ? login : undefined
  const store = validLogin ? storeFor(api) : undefined
  const key = validLogin ? validLogin.toLowerCase() : ''
  const subscribe = useCallback((listener: () => void) => (store && key ? store.subscribeKey(key, listener) : () => {}), [store, key])
  useSyncExternalStore(
    subscribe,
    () => (store && key ? store.revision(key) : 0),
    () => 0,
  )
  useEffect(() => {
    if (!store || !validLogin) return
    store.want(validLogin)
  }, [store, validLogin])
  const onError = useCallback(
    (url: string) => {
      if (store && validLogin) store.markBroken(validLogin, url)
    },
    [store, validLogin],
  )
  return { url: store && key ? store.get(key) : undefined, onError }
}
