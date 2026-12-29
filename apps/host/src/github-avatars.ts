// Read-only in-memory cache of github.com author avatars for PR and issue preview cards.
// Avatars are warmed only when the Host itself observes a github.com author in an authorized PR or link summary;
// GET /link/api/github/avatars/:login serves only admitted, warmed entries and never starts an outbound request.
import { GITHUB_DEFAULT_HOST, githubLogin, imageDimensions } from '@latch-code/protocol'
import { sha256Hex } from '@latch-code/core/node-kit'
import type { FetchLike } from './egress-denied.ts'

export type GitHubAvatarScope = 'files' | 'all'
export type GitHubAvatarMime = 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif'

export interface CachedGitHubAvatar {
  bytes: Buffer
  mime: GitHubAvatarMime
  etag: string
}

export const GITHUB_AVATAR_MAX_BYTES = 128 * 1024
const GITHUB_AVATAR_MAX_SIDE = 1024
const GITHUB_AVATAR_CACHE_MAX = 128
const GITHUB_AVATAR_TOTAL_BYTES_MAX = 4 * 1024 * 1024
const GITHUB_AVATAR_HIT_TTL_MS = 6 * 60 * 60_000
const GITHUB_AVATAR_MISS_TTL_MS = 5 * 60_000
const GITHUB_AVATAR_TIMEOUT_MS = 5_000
const GITHUB_AVATAR_CONCURRENCY = 2
const GITHUB_AVATAR_QUEUE_MAX = 64
const GITHUB_AVATAR_MAX_REDIRECTS = 2

const REDIRECTS = new Set([301, 302, 303, 307, 308])
const ALLOWED_AVATAR_HOST = /^avatars\d*\.githubusercontent\.com$/u
const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const
const GIF87A_MAGIC = [0x47, 0x49, 0x46, 0x38, 0x37, 0x61] as const
const GIF89A_MAGIC = [0x47, 0x49, 0x46, 0x38, 0x39, 0x61] as const

function matchesBytes(bytes: Uint8Array, offset: number, magic: readonly number[]): boolean {
  return bytes.length >= offset + magic.length && magic.every((value, index) => bytes[offset + index] === value)
}

/** Identifies supported raster image formats strictly from magic bytes, never from upstream headers. */
export function sniffAvatarMime(bytes: Uint8Array): GitHubAvatarMime | undefined {
  if (matchesBytes(bytes, 0, PNG_MAGIC)) return 'image/png'
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg'
  if (matchesBytes(bytes, 0, [0x52, 0x49, 0x46, 0x46]) && matchesBytes(bytes, 8, [0x57, 0x45, 0x42, 0x50])) return 'image/webp'
  if (matchesBytes(bytes, 0, GIF87A_MAGIC) || matchesBytes(bytes, 0, GIF89A_MAGIC)) return 'image/gif'
  return undefined
}

function isAllowedAvatarUrl(url: URL): boolean {
  return (
    url.protocol === 'https:' && url.port === '' && !url.username && !url.password && ALLOWED_AVATAR_HOST.test(url.hostname.toLowerCase())
  )
}

async function readBoundedBytes(response: Response, limit: number): Promise<Buffer | undefined> {
  const declared = response.headers.get('content-length')
  if (declared !== null) {
    const length = Number(declared)
    if (Number.isFinite(length) && length > limit) {
      await response.body?.cancel().catch(() => {})
      return undefined
    }
  }
  if (!response.body) {
    const buffer = Buffer.from(await response.arrayBuffer())
    return buffer.length > 0 && buffer.length <= limit ? buffer : undefined
  }
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value || value.byteLength === 0) continue
      total += value.byteLength
      if (total > limit) {
        await reader.cancel().catch(() => {})
        return undefined
      }
      chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }
  if (total === 0) return undefined
  return Buffer.concat(chunks, total)
}

interface CacheEntry {
  scope: GitHubAvatarScope
  value: CachedGitHubAvatar | null
  expiresAt: number
}

export class GitHubAvatarCache {
  private readonly entries = new Map<string, CacheEntry>()
  private readonly inflight = new Map<string, Promise<CachedGitHubAvatar | null>>()
  private readonly queue: Array<() => void> = []
  private readonly shutdown = new AbortController()
  private active = 0
  private totalBytes = 0
  private closed = false

  constructor(
    private readonly fetcher: FetchLike | undefined,
    private readonly now: () => number = Date.now,
  ) {}

  /**
   * Admits an observed github.com author login under `scope` and warms its avatar in the background if stale.
   * Never throws and never blocks the caller.
   */
  warm(login: string, scope: GitHubAvatarScope, host = GITHUB_DEFAULT_HOST): void {
    if (this.closed || !this.fetcher || host.toLowerCase() !== GITHUB_DEFAULT_HOST || !githubLogin(login)) return
    const key = login.toLowerCase()
    const existing = this.entries.get(key)
    const mergedScope: GitHubAvatarScope = existing?.scope === 'files' || scope === 'files' ? 'files' : 'all'
    if (existing) {
      existing.scope = mergedScope
      this.touch(key, existing)
      if (existing.expiresAt > this.now() || this.inflight.has(key)) return
    } else {
      this.entries.set(key, { scope: mergedScope, value: null, expiresAt: 0 })
      this.evict()
    }
    if (this.inflight.has(key) || this.queue.length >= GITHUB_AVATAR_QUEUE_MAX) return
    const pending = this.withSlot(() => this.fetchAvatar(login))
      .then(avatar => {
        if (!this.closed) this.store(key, mergedScope, avatar)
        return avatar
      })
      .catch(() => {
        if (!this.closed) this.store(key, mergedScope, null)
        return null
      })
      .finally(() => {
        if (this.inflight.get(key) === pending) this.inflight.delete(key)
      })
    this.inflight.set(key, pending)
  }

  /** Whether `login` has been admitted for a caller with `scope`. */
  visibleTo(login: string, scope: GitHubAvatarScope): boolean {
    if (this.closed || !githubLogin(login)) return false
    const entry = this.entries.get(login.toLowerCase())
    return Boolean(entry && (scope === 'all' || entry.scope === 'files'))
  }

  /**
   * Reads a cached or currently warming avatar for an admitted login without ever initiating a new outbound fetch.
   */
  async read(login: string, scope: GitHubAvatarScope, signal: AbortSignal): Promise<CachedGitHubAvatar | undefined> {
    if (this.closed || signal.aborted || !githubLogin(login)) return undefined
    const key = login.toLowerCase()
    const entry = this.entries.get(key)
    if (!entry || (scope !== 'all' && entry.scope !== 'files')) return undefined
    this.touch(key, entry)
    const pending = this.inflight.get(key)
    if (pending) {
      let onAbort: (() => void) | undefined
      await Promise.race([
        pending,
        new Promise<null>(resolve => {
          onAbort = () => resolve(null)
          signal.addEventListener('abort', onAbort, { once: true })
        }),
      ]).finally(() => {
        if (onAbort) signal.removeEventListener('abort', onAbort)
      })
      if (this.closed || signal.aborted) return undefined
      const settled = this.entries.get(key)
      if (!settled || (scope !== 'all' && settled.scope !== 'files')) return undefined
      return settled.expiresAt > this.now() ? (settled.value ?? undefined) : undefined
    }
    return entry.expiresAt > this.now() ? (entry.value ?? undefined) : undefined
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    this.shutdown.abort()
    for (const wake of this.queue.splice(0)) wake()
    this.entries.clear()
    this.inflight.clear()
    this.totalBytes = 0
  }

  private touch(key: string, entry: CacheEntry): void {
    this.entries.delete(key)
    this.entries.set(key, entry)
  }

  private store(key: string, fallbackScope: GitHubAvatarScope, avatar: CachedGitHubAvatar | null): void {
    const previous = this.entries.get(key)
    if (previous?.value) this.totalBytes -= previous.value.bytes.length
    const scope: GitHubAvatarScope = previous?.scope === 'files' || fallbackScope === 'files' ? 'files' : 'all'
    const entry: CacheEntry = {
      scope,
      value: avatar,
      expiresAt: this.now() + (avatar ? GITHUB_AVATAR_HIT_TTL_MS : GITHUB_AVATAR_MISS_TTL_MS),
    }
    if (avatar) this.totalBytes += avatar.bytes.length
    this.touch(key, entry)
    this.evict()
  }

  private evict(): void {
    while (this.entries.size > GITHUB_AVATAR_CACHE_MAX || this.totalBytes > GITHUB_AVATAR_TOTAL_BYTES_MAX) {
      const oldest = this.entries.entries().next().value
      if (!oldest) break
      const [key, entry] = oldest
      this.entries.delete(key)
      if (entry.value) this.totalBytes -= entry.value.bytes.length
    }
  }

  private async withSlot<T>(task: () => Promise<T>): Promise<T> {
    if (this.active >= GITHUB_AVATAR_CONCURRENCY) {
      await new Promise<void>(resolve => {
        this.queue.push(resolve)
      })
    }
    if (this.closed) throw new Error('github avatar cache closed')
    this.active++
    try {
      return await task()
    } finally {
      this.active--
      this.queue.shift()?.()
    }
  }

  private async fetchAvatar(login: string): Promise<CachedGitHubAvatar | null> {
    if (!this.fetcher || this.closed) return null
    let current = new URL(`https://avatars.githubusercontent.com/${encodeURIComponent(login)}?s=64`)
    if (!isAllowedAvatarUrl(current)) return null
    const controller = new AbortController()
    const onShutdown = () => controller.abort()
    this.shutdown.signal.addEventListener('abort', onShutdown, { once: true })
    const timer = setTimeout(() => controller.abort(), GITHUB_AVATAR_TIMEOUT_MS)
    timer.unref()
    try {
      let response: Response | undefined
      for (let hops = 0; ; hops++) {
        response = await this.fetcher(current.href, {
          method: 'GET',
          redirect: 'manual',
          credentials: 'omit',
          signal: controller.signal,
          headers: {
            accept: 'image/png, image/jpeg, image/webp;q=0.9, image/gif;q=0.8',
            'user-agent': 'Latch',
          },
        })
        const location = response.headers.get('location')
        if (!REDIRECTS.has(response.status) || location === null) break
        await response.body?.cancel().catch(() => {})
        if (hops >= GITHUB_AVATAR_MAX_REDIRECTS) return null
        let next: URL
        try {
          next = new URL(location, current)
        } catch {
          return null
        }
        if (!isAllowedAvatarUrl(next)) return null
        current = next
      }
      if (!response || response.status !== 200) {
        await response?.body?.cancel().catch(() => {})
        return null
      }
      const bytes = await readBoundedBytes(response, GITHUB_AVATAR_MAX_BYTES)
      if (!bytes) return null
      const mime = sniffAvatarMime(bytes)
      if (!mime) return null
      const dimensions = imageDimensions(bytes, mime)
      if (
        !dimensions
        || dimensions.width < 1
        || dimensions.height < 1
        || dimensions.width > GITHUB_AVATAR_MAX_SIDE
        || dimensions.height > GITHUB_AVATAR_MAX_SIDE
      )
        return null
      return { bytes, mime, etag: `"${sha256Hex(bytes).slice(0, 32)}"` }
    } finally {
      clearTimeout(timer)
      this.shutdown.signal.removeEventListener('abort', onShutdown)
    }
  }
}
