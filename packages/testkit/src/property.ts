/**
 * Zero-dependency deterministic property-based testing harness with shrinking.
 * Every failure prints its seed and minimal shrunk counterexample so any bug is 100% reproducible.
 */

export interface Rng {
  /** Uniform float in [0, 1). */
  next(): number
  /** Uniform integer in [min, max] inclusive. */
  int(min: number, max: number): number
  /** Bernoulli coin flip with probability `pTrue` (default 0.5). */
  bool(pTrue?: number): boolean
  /** Picks one element from a non-empty readonly array. */
  pick<T>(items: readonly T[]): T
}

function createRng(seed: number): Rng {
  let state = seed >>> 0
  const next = (): number => {
    state = (state + 0x6d2b79f5) | 0
    let t = Math.imul(state ^ (state >>> 15), 1 | state)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296
  }
  const int = (min: number, max: number): number => {
    if (max <= min) return min
    return min + Math.floor(next() * (max - min + 1))
  }
  const bool = (pTrue = 0.5): boolean => next() < pTrue
  const pick = <T>(items: readonly T[]): T => items[int(0, items.length - 1)]!
  return { next, int, bool, pick }
}

export interface Arbitrary<T> {
  generate(rng: Rng, size: number): T
  shrink?(value: T): Iterable<T>
}

function* shrinkInt(value: number, min: number): Generator<number> {
  const target = min <= 0 && value >= 0 ? 0 : min
  if (value === target) return
  yield target
  let diff = value - target
  while (Math.abs(diff) > 1) {
    diff = diff > 0 ? Math.floor(diff / 2) : Math.ceil(diff / 2)
    yield value - diff
  }
}

function* shrinkArray<T>(items: readonly T[], min: number, itemShrink?: (value: T) => Iterable<T>): Generator<T[]> {
  if (items.length > min) {
    if (min === 0) yield []
    const half = Math.max(min, Math.floor(items.length / 2))
    if (half < items.length) {
      yield items.slice(0, half)
      yield items.slice(items.length - half)
    }
    for (let i = 0; i < items.length; i++) {
      if (items.length - 1 >= min) yield [...items.slice(0, i), ...items.slice(i + 1)]
    }
  }
  if (itemShrink) {
    for (let i = 0; i < items.length; i++) {
      for (const candidate of itemShrink(items[i]!)) {
        yield [...items.slice(0, i), candidate, ...items.slice(i + 1)]
      }
    }
  }
}

function* shrinkString(value: string, min: number): Generator<string> {
  if (value.length <= min) return
  if (min === 0) yield ''
  const half = Math.max(min, Math.floor(value.length / 2))
  if (half < value.length) {
    yield value.slice(0, half)
    yield value.slice(value.length - half)
  }
  const step = Math.max(1, Math.floor(value.length / 16))
  for (let i = 0; i < value.length; i += step) {
    if (value.length - 1 >= min) yield value.slice(0, i) + value.slice(i + 1)
  }
}

const DEFAULT_ALPHABET = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789 _-./:@\\[]{}()"\'`*~#!?$%&=+\n\t'

const ADVERSARIAL_UNITS: readonly string[] = [
  'a',
  'z',
  '0',
  ' ',
  '\t',
  '\n',
  '\r',
  '\\',
  '"',
  "'",
  '`',
  '*',
  '_',
  '~',
  '[',
  ']',
  '(',
  ')',
  '{',
  '}',
  '#',
  '!',
  '?',
  '/',
  '.',
  ':',
  '@',
  '$',
  '|',
  '>',
  '-',
  '中',
  '文',
  '😀',
  '👨‍💻',
  '❤️',
  '1️⃣',
  '\u0301',
  '\u200D',
  '\u202E',
  '\u2066',
  '\uFEFF',
  '\u0000',
  '\u001B',
  '\uD800',
  '\uDC00',
]

export const gen = {
  int(min: number, max: number): Arbitrary<number> {
    return {
      generate: rng => rng.int(min, max),
      shrink: value => shrinkInt(value, min),
    }
  },
  bool(pTrue = 0.5): Arbitrary<boolean> {
    return {
      generate: rng => rng.bool(pTrue),
      *shrink(value) {
        if (value) yield false
      },
    }
  },
  constant<T>(value: T): Arbitrary<T> {
    return { generate: () => value }
  },
  constantFrom<T>(...values: readonly T[]): Arbitrary<T> {
    return {
      generate: rng => rng.pick(values),
      *shrink(value) {
        const index = values.indexOf(value)
        if (index > 0) yield values[0]!
      },
    }
  },
  oneOf<T>(...arbs: readonly Arbitrary<T>[]): Arbitrary<T> {
    return {
      generate: (rng, size) => rng.pick(arbs).generate(rng, size),
    }
  },
  freq<T>(...weighted: readonly [number, Arbitrary<T>][]): Arbitrary<T> {
    const total = weighted.reduce((sum, [w]) => sum + w, 0)
    return {
      generate(rng, size) {
        let pick = rng.next() * total
        for (const [weight, arb] of weighted) {
          pick -= weight
          if (pick < 0) return arb.generate(rng, size)
        }
        return weighted.at(-1)![1].generate(rng, size)
      },
    }
  },
  string(options: { min?: number; max?: number; alphabet?: string } = {}): Arbitrary<string> {
    const min = options.min ?? 0
    const max = options.max ?? 48
    const alphabet = options.alphabet ?? DEFAULT_ALPHABET
    return {
      generate(rng, size) {
        const cap = Math.min(max, Math.max(min, Math.ceil((max * Math.max(10, size)) / 100)))
        const len = rng.int(min, cap)
        let out = ''
        for (let i = 0; i < len; i++) out += alphabet[rng.int(0, alphabet.length - 1)]!
        return out
      },
      shrink: value => shrinkString(value, min),
    }
  },
  adversarialString(options: { min?: number; max?: number; units?: readonly string[] } = {}): Arbitrary<string> {
    const min = options.min ?? 0
    const max = options.max ?? 40
    const units = options.units ?? ADVERSARIAL_UNITS
    return {
      generate(rng, size) {
        const cap = Math.min(max, Math.max(min, Math.ceil((max * Math.max(15, size)) / 100)))
        const len = rng.int(min, cap)
        let out = ''
        for (let i = 0; i < len; i++) out += rng.pick(units)
        return out
      },
      shrink: value => shrinkString(value, min),
    }
  },
  array<T>(item: Arbitrary<T>, options: { min?: number; max?: number } = {}): Arbitrary<T[]> {
    const min = options.min ?? 0
    const max = options.max ?? 24
    return {
      generate(rng, size) {
        const cap = Math.min(max, Math.max(min, Math.ceil((max * Math.max(15, size)) / 100)))
        const len = rng.int(min, cap)
        const out: T[] = []
        for (let i = 0; i < len; i++) out.push(item.generate(rng, size))
        return out
      },
      shrink: value => shrinkArray(value, min, item.shrink),
    }
  },
  tuple<T extends readonly Arbitrary<unknown>[]>(...arbs: T): Arbitrary<{ [K in keyof T]: T[K] extends Arbitrary<infer V> ? V : never }> {
    type Out = { [K in keyof T]: T[K] extends Arbitrary<infer V> ? V : never }
    return {
      generate: (rng, size) => arbs.map(arb => arb.generate(rng, size)) as unknown as Out,
      *shrink(value) {
        for (let i = 0; i < arbs.length; i++) {
          const shrinker = arbs[i]!.shrink
          if (!shrinker) continue
          for (const candidate of shrinker(value[i])) {
            const copy = [...(value as unknown[])]
            copy[i] = candidate
            yield copy as unknown as Out
          }
        }
      },
    }
  },
  record<S extends Record<string, Arbitrary<unknown>>>(
    shape: S,
  ): Arbitrary<{ [K in keyof S]: S[K] extends Arbitrary<infer V> ? V : never }> {
    type Out = { [K in keyof S]: S[K] extends Arbitrary<infer V> ? V : never }
    const entries = Object.entries(shape)
    return {
      generate(rng, size) {
        const out: Record<string, unknown> = {}
        for (const [key, arb] of entries) out[key] = arb.generate(rng, size)
        return out as Out
      },
      *shrink(value) {
        for (const [key, arb] of entries) {
          if (!arb.shrink) continue
          for (const candidate of arb.shrink(value[key])) {
            yield { ...value, [key]: candidate }
          }
        }
      },
    }
  },
  map<A, B>(arb: Arbitrary<A>, fn: (value: A) => B): Arbitrary<B> {
    return {
      generate: (rng, size) => fn(arb.generate(rng, size)),
    }
  },
}

function safeFormat(value: unknown): string {
  try {
    return JSON.stringify(value)
  } catch {
    return String(value)
  }
}

/**
 * Checks `predicate` over `runs` deterministic pseudo-random samples generated from `arb`.
 * On failure, shrinks to a minimal counterexample and throws an error naming the seed and shrunk input.
 */
export function forAll<T>(
  arb: Arbitrary<T>,
  predicate: (value: T) => void,
  options: { runs?: number; seed?: number; maxShrinks?: number } = {},
): void {
  const runs = options.runs ?? 150
  const seed = options.seed ?? 0x517cc1b7
  const maxShrinks = options.maxShrinks ?? 200
  const rng = createRng(seed)

  for (let run = 0; run < runs; run++) {
    const size = Math.min(100, Math.floor(((run + 1) * 100) / Math.max(1, runs)))
    const sample = arb.generate(rng, size)
    let failure: unknown
    try {
      predicate(sample)
      continue
    } catch (error) {
      failure = error
    }

    let best = sample
    let bestError = failure
    let shrinks = 0
    if (arb.shrink) {
      let improved = true
      while (improved && shrinks < maxShrinks) {
        improved = false
        for (const candidate of arb.shrink(best)) {
          if (++shrinks > maxShrinks) break
          try {
            predicate(candidate)
          } catch (candidateError) {
            best = candidate
            bestError = candidateError
            improved = true
            break
          }
        }
      }
    }
    const detail = bestError instanceof Error ? bestError.message : String(bestError)
    throw new Error(
      `Property failed after ${run + 1}/${runs} runs (seed=${seed}, shrinks=${shrinks})\nCounterexample: ${safeFormat(best)}\nCause: ${detail}`,
      { cause: bestError },
    )
  }
}
