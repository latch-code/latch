import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ChangeList, TurnChanges } from '@latch-code/protocol'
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
    const p1 = fetchTurnChangesShared('s1', c1.signal)
    const p2 = fetchTurnChangesShared('s1', c2.signal)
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
    const p3 = fetchChangeListShared('s1', 'scope=turn', c3.signal)
    c3.abort()
    await expect(p3).rejects.toMatchObject({ name: 'AbortError' })
    expect(listSignal?.aborted).toBe(true)
  })
})
