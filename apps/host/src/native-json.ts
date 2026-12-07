/** What Swift's `NativeJSON` decodes. A response outside these limits fails to decode on the phone as a whole. */
export const NATIVE_JSON = {
  /** Containers below the response root: Swift checks `codingPath.count`, which is 0 for the root value. */
  depth: 48,
  items: 10_000,
  keys: 512,
  keyBytes: 256,
  stringBytes: 1_048_576,
  integer: Number.MAX_SAFE_INTEGER,
  body: 1_048_576,
} as const

const LONE_SURROGATE = /\p{Surrogate}/u

/** Swift's decoder rejects an unpaired surrogate escape, which JSON.stringify writes for a legacy JS string. */
function nativeStringFits(value: string, limit: number = NATIVE_JSON.stringBytes): boolean {
  // UTF-16 units are a lower bound for UTF-8 bytes; three bytes per unit is the upper one.
  if (value.length > limit) return false
  if (value.length * 3 > limit && Buffer.byteLength(value) > limit) return false
  return !LONE_SURROGATE.test(value)
}

/**
 * Whether `value`, written by JSON.stringify at `depth` containers below the response root, decodes as Swift's
 * NativeJSON. Members JSON.stringify leaves out do not count.
 */
export function nativeJsonFits(value: unknown, depth = 0): boolean {
  if (depth > NATIVE_JSON.depth) return false
  if (value === null || value === undefined || typeof value === 'boolean') return true
  if (typeof value === 'string') return nativeStringFits(value)
  // A non-finite number is written as null.
  if (typeof value === 'number') return !Number.isFinite(value) || Math.abs(value) <= NATIVE_JSON.integer
  if (typeof value !== 'object') return true
  if (Array.isArray(value)) {
    if (value.length > NATIVE_JSON.items) return false
    for (const item of value) if (!nativeJsonFits(item, depth + 1)) return false
    return true
  }
  let keys = 0
  for (const [key, item] of Object.entries(value)) {
    if (item === undefined || typeof item === 'function' || typeof item === 'symbol') continue
    if (++keys > NATIVE_JSON.keys || !nativeStringFits(key, NATIVE_JSON.keyBytes) || !nativeJsonFits(item, depth + 1)) return false
  }
  return true
}

/**
 * Bytes the phone's re-encoding adds to JSON.stringify's: Swift writes a one-digit negative exponent with two digits
 * (`1e-7` as `1e-07`). The phone measures that re-encoding against the same 1 MiB.
 */
export function nativeJsonGrowth(value: unknown): number {
  if (typeof value === 'number') return Number.isFinite(value) && /e-[1-9]$/u.test(String(value)) ? 1 : 0
  if (value === null || typeof value !== 'object') return 0
  let growth = 0
  for (const item of Array.isArray(value) ? value : Object.values(value as object)) growth += nativeJsonGrowth(item)
  return growth
}
