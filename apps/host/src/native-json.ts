import { isDeepFrozen } from './task-content.ts'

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
  const shape = nativeShape(value)
  return shape.fits && depth + shape.height <= NATIVE_JSON.depth
}

/**
 * `fits`: every limit but depth holds. `height`: how many containers below `value` its deepest member sits, so the value
 * fits at `depth` exactly when `depth + height` stays within the limit. A deep-frozen container cannot change, so its
 * shape is measured once.
 */
interface Shape {
  fits: boolean
  height: number
}
const PRIMITIVE: Shape = { fits: true, height: 0 }
const REFUSED: Shape = { fits: false, height: 0 }
const frozenShapes = new WeakMap<object, Shape>()

function nativeShape(value: unknown): Shape {
  if (value === null || value === undefined || typeof value === 'boolean') return PRIMITIVE
  if (typeof value === 'string') return nativeStringFits(value) ? PRIMITIVE : REFUSED
  // A non-finite number is written as null.
  if (typeof value === 'number') return !Number.isFinite(value) || Math.abs(value) <= NATIVE_JSON.integer ? PRIMITIVE : REFUSED
  if (typeof value !== 'object') return PRIMITIVE
  const frozen = isDeepFrozen(value)
  const known = frozen ? frozenShapes.get(value) : undefined
  if (known) return known
  const shape = containerShape(value)
  if (frozen) frozenShapes.set(value, shape)
  return shape
}

function containerShape(value: object): Shape {
  let height = 0
  const member = (item: unknown): boolean => {
    const shape = nativeShape(item)
    height = Math.max(height, shape.height + 1)
    // Deeper than any limit allows: no need to look further.
    return shape.fits && height <= NATIVE_JSON.depth + 1
  }
  if (Array.isArray(value)) {
    if (value.length > NATIVE_JSON.items) return REFUSED
    for (const item of value) if (!member(item)) return REFUSED
    return { fits: true, height }
  }
  let keys = 0
  for (const [key, item] of Object.entries(value)) {
    if (item === undefined || typeof item === 'function' || typeof item === 'symbol') continue
    if (++keys > NATIVE_JSON.keys || !nativeStringFits(key, NATIVE_JSON.keyBytes) || !member(item)) return REFUSED
  }
  return { fits: true, height }
}

const frozenGrowth = new WeakMap<object, number>()

/**
 * Bytes the phone's re-encoding adds to JSON.stringify's: Swift writes a one-digit negative exponent with two digits
 * (`1e-7` as `1e-07`). The phone measures that re-encoding against the same 1 MiB.
 */
export function nativeJsonGrowth(value: unknown): number {
  if (typeof value === 'number') return Number.isFinite(value) && /e-[1-9]$/u.test(String(value)) ? 1 : 0
  if (value === null || typeof value !== 'object') return 0
  const frozen = isDeepFrozen(value)
  if (frozen) {
    const cached = frozenGrowth.get(value)
    if (cached !== undefined) return cached
  }
  let growth = 0
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) growth += nativeJsonGrowth(value[i])
  } else {
    const record = value as Record<string, unknown>
    for (const key in record) if (Object.hasOwn(record, key)) growth += nativeJsonGrowth(record[key])
  }
  if (frozen) frozenGrowth.set(value, growth)
  return growth
}
