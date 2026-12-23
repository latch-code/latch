import { afterEach, describe, expect, it, vi } from 'vitest'
import { createBudget } from '../src/core/readAheadBudget.ts'
import { bindTurnChangesAuthority, prewarmTurnChanges } from '../src/conversation/useTurnChanges.ts'
import { fakeHostApi } from './host-api.ts'

afterEach(() => {
  vi.restoreAllMocks()
  bindTurnChangesAuthority(null)
})

describe('the budget for reading ahead', () => {
  it('gives its capacity at once, then what time refills, and takes nothing when refused', () => {
    const take = createBudget(20, 10)
    expect(take(8, 0)).toBe(true)
    expect(take(8, 0)).toBe(true)
    // Four are left: a larger request is refused whole and leaves them.
    expect(take(5, 0)).toBe(false)
    expect(take(4, 0)).toBe(true)
    expect(take(1, 0)).toBe(false)
    expect(take(1, 100)).toBe(true)
    expect(take(5, 500)).toBe(false)
    expect(take(4, 500)).toBe(true)
    // A long pause fills it to its capacity and no further; a clock that steps back gives nothing.
    expect(take(21, 60_000)).toBe(false)
    expect(take(20, 60_000)).toBe(true)
    expect(take(1, 59_000)).toBe(false)
  })

  it('asks about only as many sessions passed over as the budget holds, and about any session opened', async () => {
    const asked: string[] = []
    const api = fakeHostApi()
    api.mockImplementation(async path => {
      asked.push(String(path))
      return { turns: [] } as never
    })
    bindTurnChangesAuthority('host')
    // Each session rested on may cost its records and three lists; twenty tokens cover five of them.
    for (let index = 0; index < 12; index++) prewarmTurnChanges(api, `rested-${index}`, true)
    expect(asked).toEqual([0, 1, 2, 3, 4].map(index => `tasks/rested-${index}/changes/turns`))
    prewarmTurnChanges(api, 'opened')
    expect(asked.slice(5)).toEqual(['tasks/opened/changes/turns'])
    await Promise.resolve()
  })
})
