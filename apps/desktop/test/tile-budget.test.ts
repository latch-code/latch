import { createRequire } from 'node:module'
import { describe, expect, it } from 'vitest'

const require = createRequire(import.meta.url)
const { applyTileBudget, tileBudgetMb } = require('../src/tile-budget.cjs')

type Display = { size: { width: number; height: number }; scaleFactor: number }

const GB = 1024 ** 3
const laptop: Display = { size: { width: 1512, height: 982 }, scaleFactor: 2 }
const portrait5k: Display = { size: { width: 1440, height: 2560 }, scaleFactor: 2 }
const sixK: Display = { size: { width: 3008, height: 1692 }, scaleFactor: 2 }

describe('tile memory for the largest display', () => {
  it('gives a turned 5K display the figure of its pixels, whichever display the window opens on', () => {
    expect(tileBudgetMb([laptop, portrait5k], 48 * GB)).toBe(1554)
    expect(tileBudgetMb([portrait5k, laptop], 48 * GB)).toBe(1554)
  })

  it('starts a laptop alone at the figure of a 5K display, which may be attached later', () => {
    expect(tileBudgetMb([laptop], 48 * GB)).toBe(1554)
    expect(tileBudgetMb([], 48 * GB)).toBe(1554)
  })

  it('grows with a larger display and stays within a quarter of memory', () => {
    expect(tileBudgetMb([sixK], 48 * GB)).toBe(2145)
    expect(tileBudgetMb([sixK], 8 * GB)).toBe(2048)
    expect(tileBudgetMb([portrait5k], 4 * GB)).toBe(1024)
    expect(tileBudgetMb([portrait5k], 1 * GB)).toBe(512)
  })

  it('sets the switch once and leaves a figure given on the command line alone', () => {
    const set: [string, string][] = []
    const commandLine = (given: boolean) => ({
      hasSwitch: (name: string) => given && name === 'force-gpu-mem-available-mb',
      appendSwitch: (name: string, value: string) => void set.push([name, value]),
    })
    applyTileBudget({ commandLine: commandLine(true), displays: [portrait5k], memoryBytes: 48 * GB })
    expect(set).toEqual([])
    applyTileBudget({ commandLine: commandLine(false), displays: [laptop, portrait5k], memoryBytes: 48 * GB })
    expect(set).toEqual([['force-gpu-mem-available-mb', '1554']])
  })
})
