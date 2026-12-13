import { registerMediaCacheReset } from './mediaCache.ts'

export interface CachedDiagram {
  svg: string
  label?: string
  size?: { width: number; height: number }
}

const MAX_ENTRIES = 48
const MAX_BYTES = 6 * 1024 * 1024

interface Entry {
  value: CachedDiagram
  bytes: number
}

const cache = new Map<string, Entry>()
let totalBytes = 0

function diagramKey(kind: 'mermaid' | 'svg', theme: string, source: string): string {
  return `${kind}\0${theme}\0${source}`
}

export function clearDiagramCache(): void {
  cache.clear()
  totalBytes = 0
}

registerMediaCacheReset(clearDiagramCache)

export function peekDiagramCache(kind: 'mermaid' | 'svg', theme: string, source: string): CachedDiagram | undefined {
  const key = diagramKey(kind, theme, source)
  const hit = cache.get(key)
  if (!hit) return undefined
  cache.delete(key)
  cache.set(key, hit)
  return hit.value
}

export function storeDiagramCache(kind: 'mermaid' | 'svg', theme: string, source: string, value: CachedDiagram): void {
  const bytes = value.svg.length * 2 + (value.label?.length ?? 0) * 2
  if (bytes > MAX_BYTES) return
  const key = diagramKey(kind, theme, source)
  const existing = cache.get(key)
  if (existing) {
    totalBytes -= existing.bytes
    cache.delete(key)
  }
  cache.set(key, { value, bytes })
  totalBytes += bytes
  while (cache.size > MAX_ENTRIES || totalBytes > MAX_BYTES) {
    const oldest = cache.keys().next().value
    if (oldest === undefined) break
    const dropped = cache.get(oldest)
    cache.delete(oldest)
    if (dropped) totalBytes -= dropped.bytes
  }
}

export function updateDiagramSize(kind: 'mermaid' | 'svg', theme: string, source: string, size: { width: number; height: number }): void {
  const key = diagramKey(kind, theme, source)
  const hit = cache.get(key)
  if (!hit) return
  hit.value = { ...hit.value, size }
}
