import { parseLatchUiFence, type LatchUiValidationResult } from '@latch-code/protocol'
import { registerAuthorityCleanup } from '../core/authorityRegistry.ts'

const MAX_ENTRIES = 128
const MAX_BYTES = 4 * 1024 * 1024

interface CacheEntry {
  result: LatchUiValidationResult
  bytes: number
}

const cache = new Map<string, CacheEntry>()
let totalBytes = 0

/**
 * Bounded LRU cache for settled `latch-ui` / `latch-widget` fence parses so revisiting a session renders on frame 0.
 * Cleared automatically whenever the active authority (device / host) changes.
 */
export function parseLatchUiCached(language: string, source: string): LatchUiValidationResult {
  const key = `${language.toLowerCase()}\0${source}`
  const hit = cache.get(key)
  if (hit) {
    cache.delete(key)
    cache.set(key, hit)
    return hit.result
  }
  const result = parseLatchUiFence(language, source)
  const bytes = key.length * 2
  if (bytes <= MAX_BYTES / 2) {
    cache.set(key, { result, bytes })
    totalBytes += bytes
    while (cache.size > MAX_ENTRIES || totalBytes > MAX_BYTES) {
      const oldest = cache.keys().next().value
      if (oldest === undefined) break
      const entry = cache.get(oldest)
      cache.delete(oldest)
      if (entry) totalBytes -= entry.bytes
    }
  }
  return result
}

export function clearGenerativeUiCache(): void {
  cache.clear()
  totalBytes = 0
}

registerAuthorityCleanup(clearGenerativeUiCache)
