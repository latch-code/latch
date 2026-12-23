// @vitest-environment happy-dom
import { act, createElement, StrictMode, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { GitDeliveryState, GitPushResult } from '@latch-code/protocol'
import { ApiTimeoutError } from '../src/core/api.ts'
import { useTicker } from '../src/core/hostClock.ts'
import { HostScope } from '../src/core/hostScope.tsx'
import { useLasting, useMounted } from '../src/hooks/useMounted.ts'
import { useDelivery } from '../src/panel/delivery/useDelivery.ts'
import { OnStage } from '../src/shell/OnStage.tsx'
import { fakeHostApi } from './host-api.ts'
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let root: Root
let log: string[]
let mounted: { current: boolean }
const warned = vi.spyOn(console, 'error')

/** Something a session shows: `id` is what it is about, `note` only what it draws. */
function Kept({ id, note = '' }: { id: string; note?: string }) {
  mounted = useMounted()
  useLasting(() => {
    log.push(`start ${id}`)
    return () => log.push(`end ${id}`)
  }, [id])
  return note
}

const draw = (away: boolean, children: ReactNode, strict = false) =>
  act(async () => {
    const stage = createElement(OnStage, { away, children })
    root.render(strict ? createElement(StrictMode, null, stage) : stage)
  })

beforeEach(() => {
  log = []
  warned.mockClear()
  root = createRoot(document.body.appendChild(document.createElement('div')))
})
afterEach(async () => {
  vi.useRealTimers()
  await act(async () => root.unmount())
  document.body.replaceChildren()
  expect(warned).not.toHaveBeenCalled()
})

describe('what outlives a rest off stage', () => {
  it('goes on while its computer rests and is not started again when it comes back', async () => {
    await draw(false, createElement(Kept, { id: 'a' }))
    await draw(true, createElement(Kept, { id: 'a' }))
    expect(mounted.current).toBe(true)
    await draw(true, createElement(Kept, { id: 'a', note: 'drawn again meanwhile' }))
    await draw(false, createElement(Kept, { id: 'a' }))
    expect(log).toEqual(['start a'])
    await act(async () => root.render(null))
    expect(log).toEqual(['start a', 'end a'])
    expect(mounted.current).toBe(false)
  })

  it('starts anew with another session, on stage or on the way back', async () => {
    await draw(false, createElement(Kept, { id: 'a' }))
    await draw(false, createElement(Kept, { id: 'b' }))
    expect(log).toEqual(['start a', 'end a', 'start b'])
    await draw(true, createElement(Kept, { id: 'c' }))
    expect(log).toHaveLength(3)
    await draw(false, createElement(Kept, { id: 'c' }))
    expect(log.slice(3)).toEqual(['end b', 'start c'])
  })

  it('ends with what is taken away while its computer rests, once', async () => {
    await draw(false, createElement(Kept, { id: 'a' }))
    await draw(true, createElement(Kept, { id: 'a' }))
    await draw(true, null)
    expect(log).toEqual(['start a', 'end a'])
    expect(mounted.current).toBe(false)
    await draw(false, null)
    expect(log).toHaveLength(2)
  })

  it('ends with the whole computer', async () => {
    await draw(false, createElement(Kept, { id: 'a' }))
    await draw(true, createElement(Kept, { id: 'a' }))
    await act(async () => root.render(null))
    expect(log).toEqual(['start a', 'end a'])
  })

  it('starts nothing for a computer that has not been on stage', async () => {
    await draw(true, createElement(Kept, { id: 'a' }))
    expect(log).toEqual([])
    await draw(true, null)
    expect(log).toEqual([])
  })

  it('holds under StrictMode, which mounts everything twice', async () => {
    await draw(false, createElement(Kept, { id: 'a' }), true)
    expect(log).toEqual(['start a'])
    expect(mounted.current).toBe(true)
    await draw(false, null, true)
    expect(log).toEqual(['start a', 'end a'])
    expect(mounted.current).toBe(false)
  })

  it('keeps a push whose answer was lost while its computer rested, and sends that one again', async () => {
    let delivery!: ReturnType<typeof useDelivery>
    const Delivery = () => {
      delivery = useDelivery({ sessionId: 'session', status: 'idle', open: true, offline: false })
      return delivery.unknown ? 'unknown' : (delivery.outcome?.kind ?? delivery.writing ?? 'idle')
    }
    const api = fakeHostApi('build-bravo')
    const pushed: string[] = []
    let answer: (lost?: Error) => void = () => {}
    api.mockImplementation((_path, options) => {
      if (options?.method !== 'POST') return Promise.resolve({ staged: [] } as unknown as GitDeliveryState)
      return new Promise((resolve, reject) => {
        pushed.push((options.body as { requestId: string }).requestId)
        answer = lost => (lost ? reject(lost) : resolve({} as GitPushResult))
      })
    })
    const show = (away: boolean) => draw(away, createElement(HostScope, { api, children: createElement(Delivery) }))
    await show(false)
    await act(async () => void delivery.writes.push())
    expect(document.body.textContent).toBe('push')
    await show(true)
    await act(async () => answer(new ApiTimeoutError()))
    await show(false)
    expect(document.body.textContent).toBe('unknown')
    await act(async () => void delivery.writes.retry())
    await show(true)
    await act(async () => answer())
    await show(false)
    expect(document.body.textContent).toBe('pushed')
    expect(pushed).toEqual([pushed[0], pushed[0]])
  })

  it('reads the time of its return, not of its leaving', async () => {
    vi.useFakeTimers({ now: 0, toFake: ['Date'] })
    const Clock = () => String(useTicker('minute'))
    await draw(false, createElement(Clock))
    await draw(true, createElement(Clock))
    vi.setSystemTime(7_200_000)
    await draw(false, createElement(Clock))
    expect(document.body.textContent).toBe('7200000')
  })
})
