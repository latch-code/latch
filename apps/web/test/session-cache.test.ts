import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ChangeList, TurnChanges } from '@latch-code/protocol'
import { pageApi } from '../src/core/api.ts'
import {
  bindSessionCacheAuthority,
  changeListCache,
  deliveryStateCache,
  fetchChangeListShared,
  fetchTurnChangesShared,
  forgetSessionCache,
  forgetSessionChangesCache,
  SessionLru,
  turnListCache,
  workbenchDeliveryCache,
} from '../src/core/sessionCache.ts'

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } })
}

afterEach(() => {
  bindSessionCacheAuthority(null)
  vi.unstubAllGlobals()
})

describe('session SWR cache & shared reads', () => {
  it('purges every registered cache synchronously on authority change or sign-out and forgets deleted sessions', () => {
    bindSessionCacheAuthority('host-a:dev-1:all')
    const list: ChangeList = { scope: 'session', files: [], totals: { files: 0, add: 0, del: 0 } }
    changeListCache.set('s1\0scope=session', list)
    changeListCache.set('s2\0scope=session', list)
    workbenchDeliveryCache.set('scope-a\0s1', { sessionId: 's1', observedAt: '2026-01-01T00:00:00Z' })
    deliveryStateCache.set('s1', {
      ahead: 0,
      behind: 0,
      staged: [],
      unstaged: [],
      untracked: [],
      conflicted: [],
      hooks: [],
      filters: false,
    })

    forgetSessionCache('s1')
    expect(changeListCache.get('s1\0scope=session')).toBeUndefined()
    expect(workbenchDeliveryCache.get('scope-a\0s1')).toBeUndefined()
    expect(deliveryStateCache.get('s1')).toBeUndefined()
    expect(changeListCache.get('s2\0scope=session')).toBe(list)

    // Narrowing scope / switching Host purges everything synchronously.
    bindSessionCacheAuthority('host-a:dev-1:work')
    expect(changeListCache.get('s2\0scope=session')).toBeUndefined()

    // Signed-out state never retains writes.
    bindSessionCacheAuthority(null)
    changeListCache.set('s2\0scope=session', list)
    expect(changeListCache.get('s2\0scope=session')).toBeUndefined()
  })

  it('evicts oldest LRU entries and clears session change caches on local write', () => {
    bindSessionCacheAuthority('host-a:dev-1:all')
    const lru = new SessionLru<number>(2)
    lru.set('a', 1)
    lru.set('b', 2)
    expect(lru.get('a')).toBe(1) // refreshes 'a'
    lru.set('c', 3)
    expect(lru.get('b')).toBeUndefined()
    expect(lru.get('a')).toBe(1)
    expect(lru.get('c')).toBe(3)

    const list: ChangeList = { scope: 'turn', files: [], totals: { files: 0, add: 0, del: 0 } }
    changeListCache.set('s1\0scope=turn', list)
    turnListCache.set('s1', [])
    workbenchDeliveryCache.set('scope\0s1', { sessionId: 's1', observedAt: '2026-01-01T00:00:00Z' })
    forgetSessionChangesCache('s1')
    expect(changeListCache.get('s1\0scope=turn')).toBeUndefined()
    expect(turnListCache.get('s1')).toBeUndefined()
    expect(workbenchDeliveryCache.get('scope\0s1')).toBeUndefined()
  })

  it('coalesces concurrent reads, keeps shared flight alive when only one caller aborts, and cancels when all abort', async () => {
    bindSessionCacheAuthority('host-a:dev-1:all')
    const signals: AbortSignal[] = []
    let release!: () => void
    const gate = new Promise<void>(resolve => {
      release = resolve
    })
    const turns: TurnChanges[] = [{ turnId: 't1', startedAt: '2026-01-01T00:00:00Z', state: 'settled', files: 1 }]
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      if (init?.signal) signals.push(init.signal)
      await gate
      if (init?.signal?.aborted) throw new DOMException('Aborted', 'AbortError')
      return jsonResponse({ turns })
    })
    vi.stubGlobal('fetch', fetchMock)

    const c1 = new AbortController()
    const c2 = new AbortController()
    const p1 = fetchTurnChangesShared(pageApi, 's1', c1.signal)
    const p2 = fetchTurnChangesShared(pageApi, 's1', c2.signal)
    expect(fetchMock).toHaveBeenCalledTimes(1)

    c1.abort()
    await expect(p1).rejects.toMatchObject({ name: 'AbortError' })
    expect(signals[0]?.aborted).toBe(false)

    release()
    await expect(p2).resolves.toEqual(turns)
    expect(turnListCache.get('s1')).toEqual(turns)

    // When the sole caller aborts, the underlying fetch signal aborts immediately.
    const listGate = new Promise<void>(() => {})
    let listSignal: AbortSignal | undefined
    const listFetch = vi.fn((_url: string, init?: RequestInit) => {
      listSignal = init?.signal ?? undefined
      return listGate.then(() => jsonResponse({ scope: 'turn', files: [], totals: { files: 0, add: 0, del: 0 } }))
    })
    vi.stubGlobal('fetch', listFetch)
    const c3 = new AbortController()
    const p3 = fetchChangeListShared(pageApi, 's1', 'scope=turn', c3.signal)
    c3.abort()
    await expect(p3).rejects.toMatchObject({ name: 'AbortError' })
    expect(listSignal?.aborted).toBe(true)
  })

  it('starts a new read when asked again right after the sole caller left, instead of joining the aborted one', async () => {
    bindSessionCacheAuthority('host-a:dev-1:all')
    const undone: ChangeList = { scope: 'turn', files: [], totals: { files: 0, add: 0, del: 0 }, undone: true }
    const fetchMock = vi.fn(
      (_url: string, init?: RequestInit) =>
        new Promise<Response>((resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            reject(new DOMException('Aborted', 'AbortError'))
          })
          setTimeout(() => {
            resolve(jsonResponse(undone))
          }, 0)
        }),
    )
    vi.stubGlobal('fetch', fetchMock)

    // A card's effect re-runs: its cleanup aborts the read it alone waited on, and the next run asks in the same tick.
    const first = new AbortController()
    const before = fetchChangeListShared(pageApi, 's1', 'scope=turn&turn=t1', first.signal)
    first.abort()
    const after = fetchChangeListShared(pageApi, 's1', 'scope=turn&turn=t1', new AbortController().signal)
    await expect(before).rejects.toMatchObject({ name: 'AbortError' })
    await expect(after).resolves.toEqual(undone)
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(changeListCache.get('s1\0scope=turn&turn=t1')).toEqual(undone)
  })

  it.each(['late answer first', 'early answer first'] as const)(
    'neither joins nor caches a read started before a local write (%s)',
    async order => {
      bindSessionCacheAuthority('host-a:dev-1:all')
      const answers: Array<(response: Response) => void> = []
      const fetchMock = vi.fn(
        () =>
          new Promise<Response>(resolve => {
            answers.push(resolve)
          }),
      )
      vi.stubGlobal('fetch', fetchMock)
      const kept: ChangeList = { scope: 'turn', files: [], totals: { files: 1, add: 1, del: 0 } }
      const undone: ChangeList = { ...kept, undone: true }
      const keptTurns: TurnChanges[] = [{ turnId: 't1', startedAt: '2026-01-01T00:00:00Z', state: 'settled', files: 1 }]
      const undoneTurns: TurnChanges[] = []

      // The reads reach the Host before the undo and are still on their way back when the undo lands.
      const earlyList = fetchChangeListShared(pageApi, 's1', 'scope=turn&turn=t1', new AbortController().signal)
      const earlyTurns = fetchTurnChangesShared(pageApi, 's1', new AbortController().signal)
      forgetSessionChangesCache('s1')
      const lateList = fetchChangeListShared(pageApi, 's1', 'scope=turn&turn=t1', new AbortController().signal)
      const lateTurns = fetchTurnChangesShared(pageApi, 's1', new AbortController().signal)
      expect(fetchMock).toHaveBeenCalledTimes(4)

      const early = () => {
        answers[0]!(jsonResponse(kept))
        answers[1]!(jsonResponse({ turns: keptTurns }))
      }
      const late = () => {
        answers[2]!(jsonResponse(undone))
        answers[3]!(jsonResponse({ turns: undoneTurns }))
      }
      if (order === 'late answer first') late()
      else early()
      if (order === 'late answer first') early()
      else late()
      await expect(earlyList).resolves.toEqual(kept)
      await expect(earlyTurns).resolves.toEqual(keptTurns)
      await expect(lateList).resolves.toEqual(undone)
      await expect(lateTurns).resolves.toEqual(undoneTurns)
      expect(changeListCache.get('s1\0scope=turn&turn=t1')).toEqual(undone)
      expect(turnListCache.get('s1')).toEqual(undoneTurns)
    },
  )
})
