/**
 * `next`, with every part equal to the same part of `previous` replaced by that part: what did not change keeps its
 * identity, so memoized views and effects that read it stay put. When nothing differs, `previous` itself. Arrays whose
 * items all carry distinct string ids are matched by id, others by position. Only JSON-like values (plain objects,
 * arrays, primitives) are compared; anything else counts as changed.
 */
export function structuralShare<T>(previous: T, next: T): T {
  return share(previous, next) as T
}

function share(previous: unknown, next: unknown): unknown {
  if (Object.is(previous, next)) return previous
  if (typeof previous !== 'object' || typeof next !== 'object' || previous === null || next === null) return next
  if (Array.isArray(next)) return Array.isArray(previous) ? shareArray(previous, next) : next
  if (Array.isArray(previous) || !plain(previous) || !plain(next)) return next
  const keys = Object.keys(next)
  let same = keys.length === Object.keys(previous).length
  const out: Record<string, unknown> = {}
  for (const key of keys) {
    const had = Object.hasOwn(previous, key)
    const value = had ? share(previous[key], next[key]) : next[key]
    out[key] = value
    if (same && (!had || value !== previous[key])) same = false
  }
  return same ? previous : out
}

function shareArray(previous: unknown[], next: readonly unknown[]): unknown[] {
  const byId = idsOf(previous)
  let same = previous.length === next.length
  const out = Array.from<unknown>({ length: next.length })
  for (let index = 0; index < next.length; index++) {
    const item = next[index]
    const id = byId === null ? undefined : idOf(item)
    const match = byId === null ? previous[index] : id === undefined ? undefined : byId.get(id)
    const value = match === undefined ? item : share(match, item)
    out[index] = value
    if (same && value !== previous[index]) same = false
  }
  return same ? previous : out
}

function idsOf(items: readonly unknown[]): Map<string, unknown> | null {
  if (items.length === 0) return null
  const byId = new Map<string, unknown>()
  for (const item of items) {
    const id = idOf(item)
    if (id === undefined || byId.has(id)) return null
    byId.set(id, item)
  }
  return byId
}

function idOf(item: unknown): string | undefined {
  if (typeof item !== 'object' || item === null || !('id' in item)) return undefined
  return typeof item.id === 'string' ? item.id : undefined
}

function plain(value: object): value is Record<string, unknown> {
  const prototype: unknown = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

/**
 * Whether two JSON-like values are equal part for part, stopping at the first difference: a poll that usually answers
 * the same need not serialise either side to find out. Key order does not matter; a key present on one side only is a
 * difference, as in `structuralShare`.
 */
export function sameJson(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false
    for (let index = 0; index < a.length; index++) if (!sameJson(a[index], b[index])) return false
    return true
  }
  if (Array.isArray(b) || !plain(a) || !plain(b)) return false
  const keys = Object.keys(a)
  if (keys.length !== Object.keys(b).length) return false
  for (const key of keys) if (!Object.hasOwn(b, key) || !sameJson(a[key], b[key])) return false
  return true
}
