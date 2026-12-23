// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AppSnapshot } from '@latch-code/protocol'
import { pageApi } from '../src/core/api.ts'
import { useDelayedFlag } from '../src/hooks/useSteady.ts'
import { useDelegation, type Delegation } from '../src/agents/useAgentWrites.ts'

vi.mock('../src/core/api.ts', async original => ({
  ...(await original<typeof import('../src/core/api.ts')>()),
  pageApi: (await import('./host-api.ts')).fakeHostApi(),
}))
const api = vi.mocked(pageApi)

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

describe('agent message sending loading stability', () => {
  let host: HTMLDivElement | undefined
  let root: Root | undefined

  afterEach(() => {
    act(() => root?.unmount())
    root = undefined
    host?.remove()
    host = undefined
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('useDelayedFlag suppresses fast-roundtrip spinner strobes (< 180ms) and drops synchronously on settle', () => {
    vi.useFakeTimers()
    const seen: boolean[] = []
    function Probe({ active }: { active: boolean }) {
      const shown = useDelayedFlag(active, 180)
      seen.push(shown)
      return createElement('span', { 'data-shown': String(shown) })
    }

    host = document.body.appendChild(document.createElement('div'))
    root = createRoot(host)
    const render = (active: boolean) =>
      act(() => {
        root!.render(createElement(Probe, { active }))
      })

    render(false)
    // Fast 60ms send: never flashes true.
    render(true)
    act(() => {
      vi.advanceTimersByTime(60)
    })
    render(false)
    expect(seen.every(v => v === false)).toBe(true)

    // Slow 220ms send: turns true at 180ms, then drops synchronously on the exact settle render.
    render(true)
    act(() => {
      vi.advanceTimersByTime(179)
    })
    expect(host.firstElementChild?.getAttribute('data-shown')).toBe('false')
    act(() => {
      vi.advanceTimersByTime(2)
    })
    expect(host.firstElementChild?.getAttribute('data-shown')).toBe('true')
    render(false)
    expect(host.firstElementChild?.getAttribute('data-shown')).toBe('false')
  })

  it('useDelegation keeps outgoingFor(owner) alive across refresh() so first-message sending never flashes Opening back', async () => {
    let releaseRefresh!: () => void
    const refreshPending = new Promise<void>(resolve => {
      releaseRefresh = resolve
    })
    api.mockResolvedValue({ sessionId: 'sess_first_1' })

    const snapshot = { device: { id: 'dev_test' } } as AppSnapshot
    let delegation!: Delegation
    function Harness() {
      delegation = useDelegation(snapshot, () => refreshPending)
      return null
    }

    host = document.body.appendChild(document.createElement('div'))
    root = createRoot(host)
    act(() => {
      root!.render(createElement(Harness))
    })

    let acceptedId: string | undefined
    let startPromise!: Promise<string | undefined>
    await act(async () => {
      startPromise = delegation.start({ customAgentId: 'agt_1', prompt: '你好，帮我查下日志' }, id => {
        acceptedId = id
      })
      await Promise.resolve()
      await Promise.resolve()
    })

    // POST succeeded & draft accepted, refresh() is still in flight:
    // pending clears immediately, while outgoingFor + sendingFor stay active so the sent bubble stays seamlessly mounted!
    expect(acceptedId).toBe('sess_first_1')
    expect(delegation.pendingFor('agt_1')).toBeNull()
    expect(delegation.sendingFor('agt_1')).toBe(true)
    expect(delegation.outgoingFor('agt_1')?.submission.prompt).toBe('你好，帮我查下日志')

    // Once refresh() settles, outgoingFor + sendingFor clear cleanly.
    await act(async () => {
      releaseRefresh()
      expect(await startPromise).toBe('sess_first_1')
    })
    expect(delegation.sendingFor('agt_1')).toBe(false)
    expect(delegation.outgoingFor('agt_1')).toBeNull()
  })

  it('drops a first message shown ahead of its chat when this device may no longer see private chats', async () => {
    api.mockResolvedValue({ sessionId: 'sess_first_2' })
    let dataScope: 'all' | 'work' = 'all'
    let delegation!: Delegation
    function Harness() {
      delegation = useDelegation({ device: { id: 'dev_test', dataScope } } as AppSnapshot, async () => {})
      return null
    }
    host = document.body.appendChild(document.createElement('div'))
    root = createRoot(host)
    await act(async () => root!.render(createElement(Harness)))
    await act(async () => {
      await delegation.start({ customAgentId: 'agt_1', prompt: '只给你看' })
    })
    expect(delegation.acceptedForSession('sess_first_2')?.submission.prompt).toBe('只给你看')
    dataScope = 'work'
    await act(async () => root!.render(createElement(Harness)))
    expect(delegation.acceptedForSession('sess_first_2')).toBeUndefined()
  })
})
