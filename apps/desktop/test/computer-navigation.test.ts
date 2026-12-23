import { createRequire } from 'node:module'
import { describe, expect, it, vi } from 'vitest'

type Api = 'same' | 'other' | 'unknown'
interface Place {
  destination?: { kind: string; taskId?: string; messageId?: string; agentId?: string }
  draft?: string
}
const { apiOf, windowFor, createPlaceOpener } = createRequire(import.meta.url)('../src/computer-navigation.cjs') as {
  apiOf(seen: { verified: boolean; apiVersion?: number }, listed: number | undefined, local: number): Api
  windowFor(computer: { local: boolean; ownWindow: boolean; api: Api; probed: boolean }): 'main' | 'own' | 'probe'
  createPlaceOpener(options: Record<string, unknown>): (hostId: string, place?: Place) => Promise<{ ok: boolean; error?: string }>
}
const MAC = 'mac'
const BOX = 'box'
const session: Place = { destination: { kind: 'session', taskId: 'one', messageId: 'reply' } }
const newSession: Place = { destination: { kind: 'new-session' }, draft: '草稿' }

describe('which window shows a computer', () => {
  it('knows the API from the verified Host first, then its directory, and nothing before either', () => {
    expect(apiOf({ verified: true, apiVersion: 1 }, 2, 1)).toBe('same')
    expect(apiOf({ verified: true, apiVersion: 2 }, 1, 1)).toBe('other')
    // A Host that answers without a version is older than versions are.
    expect(apiOf({ verified: true }, 1, 1)).toBe('other')
    expect(apiOf({ verified: false }, 1, 1)).toBe('same')
    expect(apiOf({ verified: false }, 2, 1)).toBe('other')
    // What an earlier connection said is not what the computer says now.
    expect(apiOf({ verified: false, apiVersion: 2 }, undefined, 1)).toBe('unknown')
  })

  it.each([
    [{ local: true, ownWindow: false, api: 'unknown', probed: false }, 'main'],
    [{ local: false, ownWindow: true, api: 'same', probed: false }, 'own'],
    [{ local: false, ownWindow: true, api: 'unknown', probed: false }, 'own'],
    [{ local: false, ownWindow: false, api: 'same', probed: false }, 'main'],
    [{ local: false, ownWindow: false, api: 'other', probed: false }, 'own'],
    [{ local: false, ownWindow: false, api: 'unknown', probed: false }, 'probe'],
    [{ local: false, ownWindow: false, api: 'unknown', probed: true }, 'main'],
    [{ local: false, ownWindow: false, api: 'other', probed: true }, 'own'],
  ] as const)('%o → %s', (computer, window) => {
    expect(windowFor(computer)).toBe(window)
  })
})

describe('going to a place on a computer', () => {
  function fixture(start: { api?: Api; listed?: boolean; ownWindow?: boolean; state?: string } = {}) {
    const now = { api: 'same' as Api, ownWindow: false, state: 'online', proxy: {} as object | undefined, ...start }
    let listed = start.listed ?? true
    let markListed = () => {}
    const whenListed = new Promise<void>(resolve => {
      markListed = () => {
        listed = true
        resolve()
      }
    })
    let latest = 0
    const begin = () => {
      const own = ++latest
      return () => own === latest
    }
    const probe = vi.fn(async (): Promise<void> => {})
    const showInMain = vi.fn(() => ({ ok: true }))
    const showInOwn = vi.fn(async () => ({ ok: true }))
    const goTo = createPlaceOpener({
      localHostId: MAC,
      computers: {
        isListed: () => listed,
        whenListed: () => whenListed,
        proxyFor: (hostId: string) => (listed && hostId === BOX ? now.proxy : undefined),
        stateOf: () => now.state,
        probe,
      },
      begin,
      hasOwnWindow: () => now.ownWindow,
      api: () => now.api,
      showInMain,
      showInOwn,
      probeWaitMs: 50,
    })
    return { goTo, now, probe, showInMain, showInOwn, begin, markListed }
  }

  it('hands the whole place to the window that shows the computer', async () => {
    const main = fixture()
    expect(await main.goTo(MAC, newSession)).toEqual({ ok: true })
    expect(main.showInMain).toHaveBeenLastCalledWith(MAC, newSession)
    await main.goTo(BOX, session)
    expect(main.showInMain).toHaveBeenLastCalledWith(BOX, session)
    expect(main.showInOwn).not.toHaveBeenCalled()
    for (const start of [{ ownWindow: true }, { api: 'other' as const }]) {
      const own = fixture(start)
      await own.goTo(BOX, newSession)
      expect(own.showInOwn).toHaveBeenCalledExactlyOnceWith(BOX, newSession)
      expect(own.showInMain).not.toHaveBeenCalled()
    }
    expect(main.probe).not.toHaveBeenCalled()
  })

  it('waits for the saved list, then asks a computer it knows nothing of once', async () => {
    const cold = fixture({ api: 'unknown', listed: false })
    cold.probe.mockImplementationOnce(async () => {
      cold.now.api = 'other'
    })
    const going = cold.goTo(BOX, session)
    await Promise.resolve()
    expect(cold.probe).not.toHaveBeenCalled()
    cold.markListed()
    expect(await going).toEqual({ ok: true })
    expect(cold.probe).toHaveBeenCalledExactlyOnceWith(BOX)
    expect(cold.showInOwn).toHaveBeenCalledExactlyOnceWith(BOX, session)
  })

  it('shows a computer that does not answer in the main window, without waiting longer than the bound', async () => {
    const away = fixture({ api: 'unknown', state: 'offline' })
    away.probe.mockImplementationOnce(() => new Promise(() => {}))
    expect(await away.goTo(BOX, newSession)).toEqual({ ok: true })
    expect(away.showInMain).toHaveBeenCalledExactlyOnceWith(BOX, newSession)
  })

  it('gives way to a newer request, and to a computer removed or added again while it waited', async () => {
    for (const [change, error] of [
      [(test: ReturnType<typeof fixture>) => void test.begin(), 'superseded'],
      [(test: ReturnType<typeof fixture>) => void (test.now.proxy = undefined), 'computer-not-found'],
      [(test: ReturnType<typeof fixture>) => void (test.now.proxy = {}), 'computer-not-found'],
    ] as const) {
      const test = fixture({ api: 'unknown' })
      test.probe.mockImplementationOnce(async () => change(test))
      expect(await test.goTo(BOX, session)).toMatchObject({ ok: false, error })
      expect(test.showInMain).not.toHaveBeenCalled()
      expect(test.showInOwn).not.toHaveBeenCalled()
    }
    expect(await fixture().goTo('stranger', session)).toMatchObject({ error: 'computer-not-found' })
  })

  it.each(['revoked', 'wrong-host'])('starts nothing on a %s computer, and still shows it', async state => {
    const test = fixture({ state })
    for (const place of [newSession, { destination: { kind: 'agent', agentId: 'a' } }, { destination: { kind: 'new-agent' } }])
      expect(await test.goTo(BOX, place)).toMatchObject({ ok: false, error: 'computer-switch-failed' })
    expect(test.showInMain).not.toHaveBeenCalled()
    expect(await test.goTo(BOX)).toEqual({ ok: true })
    expect(test.showInMain).toHaveBeenCalledExactlyOnceWith(BOX, {})
  })
})
