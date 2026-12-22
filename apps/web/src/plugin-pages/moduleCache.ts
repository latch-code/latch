import { APP_MODULE_BYTES } from '@latch-code/protocol'

const MAX_CACHE_ENTRIES = 16
const MAX_CACHE_BYTES = 16 * 1024 * 1024

interface ModuleCache {
  load(key: string, fetchBytes: () => Promise<ArrayBuffer>): Promise<ArrayBuffer>
  clear(): void
  size(): number
  bytes(): number
}

/**
 * Bounded LRU cache + in-flight coalescing for content-addressed plugin page modules (`pluginId:appId:bundleHash`).
 * Returns a fresh transferable `ArrayBuffer` copy on every call so `postMessage(..., [bytes])` never detaches the cached
 * copy. Preview URLs bypass this cache.
 */
export function createAppModuleCache(maxEntries = MAX_CACHE_ENTRIES, maxBytes = MAX_CACHE_BYTES): ModuleCache {
  const entries = new Map<string, Uint8Array>()
  const inflight = new Map<string, Promise<Uint8Array>>()
  let totalBytes = 0

  const touch = (key: string, value: Uint8Array) => {
    const existing = entries.get(key)
    if (existing) {
      totalBytes -= existing.byteLength
      entries.delete(key)
    }
    entries.set(key, value)
    totalBytes += value.byteLength
    while (entries.size > maxEntries || totalBytes > maxBytes) {
      const oldest = entries.keys().next().value
      if (oldest === undefined || oldest === key) break
      const evicted = entries.get(oldest)!
      entries.delete(oldest)
      totalBytes -= evicted.byteLength
    }
  }

  return {
    async load(key, fetchBytes) {
      const cached = entries.get(key)
      if (cached) {
        touch(key, cached)
        return cached.slice().buffer
      }
      let pending = inflight.get(key)
      if (!pending) {
        pending = fetchBytes()
          .then(raw => {
            if (!(raw instanceof ArrayBuffer) || raw.byteLength > APP_MODULE_BYTES) {
              throw new Error('module-oversize')
            }
            const copy = new Uint8Array(raw.slice(0))
            if (copy.byteLength <= maxBytes) touch(key, copy)
            return copy
          })
          .finally(() => {
            if (inflight.get(key) === pending) inflight.delete(key)
          })
        inflight.set(key, pending)
      }
      const bytes = await pending
      return bytes.slice().buffer
    },
    clear() {
      entries.clear()
      inflight.clear()
      totalBytes = 0
    },
    size: () => entries.size,
    bytes: () => totalBytes,
  }
}

export const appModuleCache = createAppModuleCache()
