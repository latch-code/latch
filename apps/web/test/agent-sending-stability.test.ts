// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AppSnapshot } from '@latch-code/protocol'
import type { ShellState } from '../src/shell/useShellLayout.tsx'
import { AgentChatHistory } from '../src/agents/AgentChatHistory.tsx'
import { agentSnapshot } from './agentSnapshot.ts'
import { fakeHostApi } from './host-api.ts'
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

  it('reads an empty slot immediately and preserves the retry across fresh snapshots until view is revoked', async () => {
    const client = fakeHostApi()
    client.mockRejectedValueOnce(new Error('offline')).mockReturnValueOnce(new Promise(() => {}))
    host = document.body.appendChild(document.createElement('div'))
    root = createRoot(host)
    const reading = { containerRef: { current: host }, holdAnchor: () => null }
    const owner = 'agt_1'
    const show = async (toModelLabel: string, view = true) => {
      const snapshot = agentSnapshot(view ? ['view', 'run'] : [])
      const shell = {
        api: client,
        access: { scopes: new Set(snapshot.device.scopes) },
        snapshot: {
          ...snapshot,
          tasks: [{ id: 'old', agent: { customAgentId: owner } }],
          catalog: { features: { singleAgentChat: true } },
          agentChats: { [owner]: { state: 'empty', history: [{ sessionId: 'old', toModelLabel }] } },
        },
      } as unknown as ShellState
      await act(async () => root!.render(createElement(AgentChatHistory, { shell, owner, reading })))
    }
    await show('one')
    expect(client.mock.calls[0]?.[0]).toBe('tasks/old?history=tail')
    const retry = host.querySelector('button')!
    expect(retry.textContent).toContain('重新读取')
    await show('two')
    expect(host.querySelector('button')).toBe(retry)
    await act(async () => retry.click())
    const signal = client.mock.calls[1]?.[1]?.signal
    await show('two')
    await show('three')
    expect(client).toHaveBeenCalledTimes(2)
    expect(signal?.aborted).toBe(false)
    await show('three', false)
    expect(signal?.aborted).toBe(true)
    expect(host.textContent).toBe('')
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
