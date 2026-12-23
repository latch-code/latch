import { afterEach, describe, expect, it, vi } from 'vitest'
import { createBudget } from '../src/core/readAheadBudget.ts'
import { forgetSessionChangesCache } from '../src/core/sessionCache.ts'
import { bindTurnChangesAuthority, prewarmTurnChanges } from '../src/conversation/useTurnChanges.ts'
import { fakeHostApi } from './host-api.ts'

afterEach(() => {
  vi.restoreAllMocks()
  bindTurnChangesAuthority(null)
  forgetSessionChangesCache('hovered-then-opened')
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

  it('upgrades a hover-prewarmed session from 1 card list to all 3 trailing card lists when pressed or opened', async () => {
    vi.useFakeTimers()
    vi.advanceTimersByTime(2_000)
    const asked: string[] = []
    const api = fakeHostApi()
    api.mockImplementation(async path => {
      asked.push(String(path))
      if (String(path).endsWith('/changes/turns')) {
        return {
          turns: [
            { turnId: 't1', startedAt: '2026-01-01T00:00:00Z', state: 'settled', files: 2 },
            { turnId: 't2', startedAt: '2026-01-01T00:01:00Z', state: 'settled', files: 1 },
            { turnId: 't3', startedAt: '2026-01-01T00:02:00Z', state: 'settled', files: 3 },
          ],
        } as never
      }
      return { scope: 'turn', files: [], totals: { files: 0, add: 0, del: 0 } } as never
    })
    bindTurnChangesAuthority('host')
    prewarmTurnChanges(api, 'hovered-then-opened', true)
    await vi.waitFor(() => {
      expect(asked).toEqual(['tasks/hovered-then-opened/changes/turns', 'tasks/hovered-then-opened/changes?scope=turn&turn=t3'])
    })
    prewarmTurnChanges(api, 'hovered-then-opened', false)
    await vi.waitFor(() => {
      expect(asked).toContain('tasks/hovered-then-opened/changes?scope=turn&turn=t1')
      expect(asked).toContain('tasks/hovered-then-opened/changes?scope=turn&turn=t2')
    })
    vi.useRealTimers()
  })
})
