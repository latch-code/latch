import { forAll, type Arbitrary } from '@latch-code/testkit'

function format(value: unknown): string {
  try {
    return JSON.stringify(value)
  } catch {
    return String(value)
  }
}

/**
 * `forAll` for a property that has to await: the samples are the ones `forAll` itself draws for this seed, so a failure
 * names a seed that reproduces it, and the counterexample is shrunk with the arbitrary's own shrinker.
 */
export async function forAllAsync<T>(
  arb: Arbitrary<T>,
  predicate: (value: T) => Promise<void>,
  options: { runs?: number; seed?: number; maxShrinks?: number } = {},
): Promise<void> {
  const samples: T[] = []
  forAll(arb, sample => void samples.push(sample), options)
  const maxShrinks = options.maxShrinks ?? 100
  for (const [index, sample] of samples.entries()) {
    let failure: unknown
    try {
      await predicate(sample)
      continue
    } catch (error) {
      failure = error
    }
    let best = sample
    let shrinks = 0
    for (let improved = true; improved && arb.shrink && shrinks < maxShrinks;) {
      improved = false
      for (const candidate of arb.shrink(best)) {
        if (++shrinks > maxShrinks) break
        try {
          await predicate(candidate)
        } catch (error) {
          best = candidate
          failure = error
          improved = true
          break
        }
      }
    }
    const detail = failure instanceof Error ? failure.message : String(failure)
    throw new Error(
      `Property failed at sample ${index + 1}/${samples.length} (seed=${options.seed ?? 'default'}, shrinks=${shrinks})\nCounterexample: ${format(best)}\nCause: ${detail}`,
      { cause: failure },
    )
  }
}
