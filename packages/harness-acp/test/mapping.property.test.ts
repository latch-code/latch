import { describe, expect, it } from 'vitest'
import { forAll, gen } from '@latch-code/testkit'
import { append, clip, truncateUnits } from '../src/mapping.ts'

/** How much the note that text was cut adds, without naming its words. */
const MARK = clip('ab', 1).length - 1
/** Matches only a surrogate that has lost its other half. */
const LONE_SURROGATE = /\p{Surrogate}/u

const wellFormed = gen.adversarialString({
  max: 60,
  units: ['a', 'b', ' ', '\n', '中', '文', '😀', '👨‍💻', '❤️', '1️⃣', '\u0301', '\u200D', '𝒳', '\u{10FFFF}'],
})

describe('property: text limits', () => {
  it('cuts a protocol field to its limit in UTF-16 units and never leaves half a surrogate pair', () => {
    forAll(
      gen.tuple(wellFormed, gen.int(0, 70)),
      ([text, limit]) => {
        const cut = truncateUnits(text, limit)
        expect(cut.length).toBeLessThanOrEqual(limit)
        if (text.length <= limit) expect(cut).toBe(text)
        else if (limit > 1) expect(text.startsWith(cut.slice(0, -1))).toBe(true)
        expect(LONE_SURROGATE.test(cut)).toBe(false)
      },
      { runs: 600, seed: 0x7e87_0001 },
    )
  })

  it('keeps text within its limit as is, and cut text to the limit and one note', () => {
    forAll(
      gen.tuple(gen.adversarialString({ max: 60 }), gen.int(0, 70)),
      ([text, limit]) => {
        const cut = clip(text, limit)
        if (text.length <= limit) expect(cut).toBe(text)
        else {
          expect(cut.length).toBe(limit + MARK)
          expect(cut.startsWith(text.slice(0, limit))).toBe(true)
        }
        // Cutting what was cut changes nothing more than the note's own length allows.
        expect(clip(cut, limit + MARK)).toBe(cut)
      },
      { runs: 400, seed: 0x7e87_0002 },
    )
  })

  it('streams text to the same end however it is cut into pieces, the note added once when anything is dropped', () => {
    forAll(
      gen.tuple(gen.array(gen.string({ max: 12 }), { max: 12 }), gen.int(1, 40)),
      ([pieces, limit]) => {
        const whole = pieces.join('')
        let streamed = ''
        for (const piece of pieces) {
          const next = append(streamed, piece, limit)
          // Text is only added at the end, and nothing once it is full.
          expect(next.startsWith(streamed)).toBe(true)
          streamed = next
        }
        expect(streamed).toBe(append('', whole, limit))
        expect(streamed).toBe(clip(whole, limit))
        expect(streamed.length).toBeLessThanOrEqual(limit + MARK)
      },
      { runs: 600, seed: 0x7e87_0003 },
    )
  })
})
