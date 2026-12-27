// @vitest-environment happy-dom
// Which computers stay connected, which one is on stage, and what becomes of a request to go to one.
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { AppSnapshot, ComputerSummary } from '@latch-code/protocol'
import {
  HostRegistryProvider,
  useHostRegistry,
  type HarnessHandle,
  type HostRegistryValue,
  type StageAnswer,
} from '../src/core/hostRegistry.tsx'
import type { ComputersView } from '../src/core/shell.ts'

const MAC = 'a'.repeat(52)
const [B, C, D] = ['b', 'c', 'd'].map(letter => letter.repeat(52)) as [string, string, string]

/** Hosts that have answered, and every connection the registry holds with whether it is in use. */
const net = vi.hoisted(() => ({
  answered: new Set<string>(),
  failed: new Map<string, object>(),
  held: new Map<string, boolean>(),
  /** As the real connection does, each one tells its own component when its Host has answered. */
  version: 0,
  listeners: new Set<() => void>(),
}))
vi.mock('../src/core/useHarness.ts', async original => {
  const { useEffect, useSyncExternalStore } = await import('react')
  return {
    ...(await original<typeof import('../src/core/useHarness.ts')>()),
    useHarness: (_enabled: boolean, { api, active }: { api: { hostId: string }; active: boolean }) => {
      useEffect(() => {
        net.held.set(api.hostId, active)
        return () => void net.held.delete(api.hostId)
      }, [api, active])
      useSyncExternalStore(
        tell => {
          net.listeners.add(tell)
          return () => void net.listeners.delete(tell)
        },
        () => net.version,
      )
      const answered = net.answered.has(api.hostId)
      const failure = net.failed.get(api.hostId)
      return { snapshot: answered ? snapshots(api.hostId) : null, loading: !answered && !failure, failure: failure ?? null }
    },
  }
})
const cache = new Map<string, AppSnapshot>()
function snapshots(hostId: string): AppSnapshot {
  const snapshot =
    cache.get(hostId)
    ?? ({ host: { hostId }, device: { id: `device-${hostId[0]}`, scopes: ['view'] }, tasks: [] } as unknown as AppSnapshot)
  cache.set(hostId, snapshot)
  return snapshot
}

const computer = (hostId: string, more: Partial<ComputerSummary> = {}): ComputerSummary => ({
  hostId,
  name: hostId[0]!,
  local: hostId === MAC,
  state: 'online',
  ...more,
})
const all = [MAC, B, C, D].map(id => computer(id))

let registry: HostRegistryValue
let push: (view: ComputersView) => void
let root: Root
let container: HTMLElement
function Probe() {
  registry = useHostRegistry()!
  return null
}
const local = { snapshot: null } as unknown as HarnessHandle
const draw = () =>
  act(async () =>
    root.render(
      createElement(HostRegistryProvider, { localHarness: local, localSnapshot: snapshots(MAC), children: createElement(Probe) }),
    ),
  )
/** The Host answers; the page hears of it on its next render. */
const answer = async (...hostIds: string[]) => {
  for (const id of hostIds) net.answered.add(id)
  // The connection itself says so. A pushed list that says the same as the last one redraws nothing.
  await act(async () => {
    net.version += 1
    for (const tell of net.listeners) tell()
  })
}
const mounted = () => registry.layers.map(entry => entry.hostId)

beforeEach(async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  window.latchShell = {
    kind: 'electron',
    platform: 'darwin',
    devMode: true,
    computers: {
      list: async () => ({ computers: all, complete: true }),
      subscribe: callback => {
        push = callback
        return () => {}
      },
      open: async () => ({ ok: true }),
    },
  }
  container = document.body.appendChild(document.createElement('div'))
  root = createRoot(container)
  await draw()
})
afterEach(async () => {
  await act(async () => root.unmount())
  container.remove()
  net.answered.clear()
  net.failed.clear()
  localStorage.clear()
  sessionStorage.clear()
  delete window.latchShell
  vi.unstubAllGlobals()
})

it('marks the remote sidebar position without broadcasting local Code and Agent switches', async () => {
  const initial = registry.positions
  await act(async () => registry.reportPosition(MAC, { space: 'agents', agentId: 'local' }))
  expect(registry.positions).toBe(initial)
  await act(async () => registry.reportPosition(B, { space: 'agents', agentId: 'review', roomId: 'room' }))
  const remote = registry.positions
  expect(remote.get(B)).toEqual({ space: 'agents', agentId: 'review', roomId: 'room' })
  await act(async () => registry.reportPosition(MAC, { space: 'code', taskId: 'other' }))
  expect(registry.positions).toBe(remote)
  await act(async () => registry.reportPosition(B, { space: 'code', taskId: 'remote' }))
  expect(registry.positions.get(B)).toEqual({ space: 'code', taskId: 'remote' })
  await act(async () => registry.reportPosition(B, null))
  expect(registry.positions.size).toBe(0)
})

it('keeps the stage on this Mac until the other computer has answered, then hands it the request', async () => {
  let result: unknown
  await act(async () => void registry.show(B, { kind: 'session', taskId: 't1' }).then(value => (result = value)))
  expect(registry.pending).toEqual({ hostId: B })
  expect(registry.stageHostId).toBe(MAC)
  await answer(B)
  expect(registry.stageHostId).toBe(B)
  expect(registry.pending).toBeNull()
  expect(result).toBeUndefined()
  const request = registry.takeRequest(B)!
  expect(request.destination).toEqual({ kind: 'session', taskId: 't1' })
  // An answer to another request settles nothing.
  await act(async () => registry.settleRequest(B, request.id + 1, 'opened'))
  expect(result).toBeUndefined()
  await act(async () => registry.settleRequest(B, request.id, 'busy'))
  expect(result).toEqual({ ok: false, error: 'computer-target-busy' })
})

it('answers an older request as superseded, wherever it was going, so only the last choice opens', async () => {
  const results: Record<string, unknown> = {}
  await answer(C)
  await act(async () => void registry.show(B).then(value => (results.b = value)))
  await act(async () => void registry.show(C).then(value => (results.c = value)))
  expect(results.b).toEqual({ ok: false, error: 'superseded' })
  expect(registry.stageHostId).toBe(C)
  await answer(B)
  expect(registry.stageHostId).toBe(C)
  expect(registry.takeRequest(B)).toBeUndefined()
})

it('gives the stage back to where a place was asked from when it did not open, and leaves it where the person is needed', async () => {
  const results: unknown[] = []
  const ask = (hostId: string) =>
    act(async () => void registry.show(hostId, { kind: 'session', taskId: 't1' }).then(value => results.push(value)))
  const say = (hostId: string, word: StageAnswer) => act(async () => registry.settleRequest(hostId, registry.takeRequest(hostId)!.id, word))
  await answer(B, C)
  await ask(B)
  expect(registry.stageHostId).toBe(B)
  await say(B, 'unavailable')
  expect(registry.stageHostId).toBe(MAC)
  await ask(C)
  await say(C, 'busy')
  expect(registry.stageHostId).toBe(C)
  // Asked from another computer, by way of a place that was overtaken before it answered.
  await ask(MAC)
  await ask(B)
  await say(B, 'unreachable')
  expect(registry.stageHostId).toBe(C)
  expect(results).toEqual(
    ['target-unavailable', 'target-busy', 'superseded', 'target-unreachable'].map(word => ({
      ok: false,
      error: word === 'superseded' ? word : `computer-${word}`,
    })),
  )
})

it('gives up on a computer that refuses or is cancelled, and leaves the stage where it was', async () => {
  let result: unknown
  await act(async () => void registry.show(B).then(value => (result = value)))
  await act(async () => registry.cancelPending())
  expect(result).toEqual({ ok: false, error: 'cancelled' })
  net.failed.set(C, { kind: 'unreachable' })
  await act(async () => void registry.show(C).then(value => (result = value)))
  await answer()
  expect(result).toEqual({ ok: false, error: 'failed' })
  expect(registry.pending).toBeNull()
  expect(registry.stageHostId).toBe(MAC)
})

it('never drops the computer on stage, however many others are looked at, and keeps one spare', async () => {
  await answer(B, C, D)
  await act(async () => void registry.show(B))
  const releases: Array<() => void> = []
  for (const id of [C, D]) await act(async () => void releases.push(registry.hold(id)))
  expect([...net.held.entries()].sort()).toEqual([
    [B, true],
    [C, true],
    [D, true],
  ])
  await act(async () => releases.forEach(release => release()))
  expect(registry.stageHostId).toBe(B)
  expect(net.held.get(B)).toBe(true)
  // Held no longer: one is kept as the spare, at rest.
  expect([...net.held.values()].filter(active => !active)).toHaveLength(1)
  expect(net.held.size).toBe(2)
})

it('keeps the workbench last on stage for the way back, and only that one', async () => {
  await answer(B, C)
  await act(async () => void registry.show(B))
  await act(async () => void registry.show(MAC))
  expect(mounted()).toEqual([B])
  expect(net.held.get(B)).toBe(false)
  await act(async () => void registry.show(C))
  expect(mounted()).toEqual([C])
})

it('gives the stage back to this Mac when the computer on it is removed', async () => {
  await answer(B)
  await act(async () => void registry.show(B))
  expect(registry.stageHostId).toBe(B)
  await act(async () => push({ computers: all.filter(item => item.hostId !== B), complete: true }))
  expect(registry.stageHostId).toBe(MAC)
  expect(net.held.has(B)).toBe(false)
})

it('drops what a computer stored only once it is known to be removed or signed out', async () => {
  const key = (hostId: string) => `latch.drafts.latch://h-${hostId}.device-1`
  const kept = () => [B, C, D].filter(id => localStorage.getItem(key(id)) !== null)
  for (const id of [B, C, D]) localStorage.setItem(key(id), 'draft')
  localStorage.setItem('latch.drafts.latch://app.device-1', 'draft')
  // Main could not read every saved computer, so one that is missing here may still be paired.
  await act(async () => push({ computers: [computer(MAC)], problem: 'credentials' }))
  expect(kept()).toEqual([B, C, D])
  await act(async () =>
    push({ computers: [computer(MAC), computer(B, { state: 'wrong-host' }), computer(C, { state: 'revoked' })], complete: true }),
  )
  expect(kept()).toEqual([B])
  expect(localStorage.getItem('latch.drafts.latch://app.device-1')).toBe('draft')
})
