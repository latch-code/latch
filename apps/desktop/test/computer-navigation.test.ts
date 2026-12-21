import { EventEmitter } from 'node:events'
import { createRequire } from 'node:module'
import { describe, expect, it, vi } from 'vitest'

interface Stage {
  hostId: string
  position: { space: string; taskId: string }
}
const { destinationFor, visiblePosition, createNavigation, createViewRetention } = createRequire(import.meta.url)(
  '../src/computer-navigation.cjs',
) as {
  createViewRetention(options: {
    active: (stage: Stage) => boolean
    known: (id: string, task: string) => number | undefined
    drop: (stage: Stage) => void
  }): {
    visit(stage: Stage, pin?: boolean): void
    park(stage: Stage, id: string): void
    restore(hostId: string): unknown
    forget(hostId: string): void
  }
  destinationFor(computer: unknown, input: unknown, knows: (id: string) => boolean, managed: boolean): unknown
  visiblePosition(computer: unknown, input: unknown, knows?: (id: string) => boolean): unknown
  createNavigation(options?: { timeoutMs: number }): {
    send(target: EventEmitter, to: unknown): Promise<string>
    settle(event: unknown, id: number, result: string): boolean
    cancel(): void
  }
}
const known = { state: 'online', projects: [{ id: 'project' }], agents: [{ id: 'general' }], rooms: [{ id: 'room' }], canRun: true }
const knows = (id: string) => id === 'visible'
const page = () => Object.assign(new EventEmitter(), { send: vi.fn(), mainFrame: {}, isDestroyed: () => false })
describe('isolated computer navigation', () => {
  it('releases only untouched inactive views and restores their confirmed session within the same authority', () => {
    const stage = (hostId: string): Stage => ({ hostId, position: { space: 'code', taskId: hostId + '-task' } })
    const drop = vi.fn()
    let generation = 1
    const retention = createViewRetention({
      active: item => item.hostId === 'front',
      known: (id, task) => (task === id + '-task' ? generation : undefined),
      drop,
    })
    const a = stage('a'),
      b = stage('b'),
      c = stage('c'),
      editing = stage('editing')
    const park = (item: Stage) => retention.park(item, item.position.taskId)
    retention.visit(editing, true)
    park(editing)
    park(stage('front'))
    retention.park(a, 'forged')
    park(a)
    park(b)
    retention.visit(a)
    park(c)
    expect(drop).not.toHaveBeenCalled()
    park(a)
    expect(drop).toHaveBeenCalledExactlyOnceWith(b)
    expect(retention.restore('b')).toEqual({ kind: 'session', taskId: 'b-task' })
    expect(retention.restore('editing')).toBeUndefined()
    generation++
    expect(retention.restore('b')).toBeUndefined()
    park(stage('next'))
    expect(drop).toHaveBeenCalledTimes(1)
    retention.forget('b')
    generation--
    expect(retention.restore('b')).toBeUndefined()
  })

  it('projects only known destinations and never accepts a caller-supplied path or route', () => {
    const request = { kind: 'new-session', workspaceId: 'project', path: '/secret', url: 'file:///private' }
    expect(destinationFor(known, request, knows, true)).toEqual({ kind: 'new-session', workspaceId: 'project' })
    expect(destinationFor({ ...known, canRun: false }, request, knows, true)).toBeUndefined()
    expect(destinationFor(known, { ...request, workspaceId: 'default' }, knows, true)).toBeUndefined()
    expect(destinationFor({ ...known, state: 'offline' }, request, knows, true)).toBeUndefined()
    expect(destinationFor(known, { kind: 'session', taskId: 'unknown' }, knows, true)).toBeUndefined()
    expect(destinationFor(known, { kind: 'agent', agentId: 'general', tab: 'memory' }, knows, false)).toEqual({
      kind: 'agent',
      agentId: 'general',
      tab: 'memory',
    })
    expect(destinationFor(known, { kind: 'agent', agentId: 'general', tab: 'arbitrary' }, knows, false)).toBeUndefined()
    expect(destinationFor(known, { kind: 'settings', section: 'providers' }, knows, false)).toBeUndefined()
    expect(destinationFor(known, { kind: 'settings', section: 'computers' }, knows, true)).toBeUndefined()
    expect(destinationFor(known, { kind: 'settings', section: 'engines' }, knows, true)).toEqual({ kind: 'settings', section: 'engines' })
    expect(visiblePosition(known, { space: 'code', taskId: 'unknown' }, knows)).toEqual({ space: 'code' })
    expect(visiblePosition(known, { space: 'code', taskId: 'visible' }, knows)).toEqual({ space: 'code', taskId: 'visible' })
    expect(visiblePosition({ ...known, agents: undefined }, { space: 'agents', roomId: 'room' })).toBeUndefined()
  })
  it('settles only the latest request from the correct document', async () => {
    const navigation = createNavigation()
    const sender = page()
    const source = { sender, senderFrame: sender.mainFrame }
    const cold = navigation.send(sender, { kind: 'agent', agentId: 'general' })
    const second = navigation.send(sender, { kind: 'session', taskId: 'visible' })
    expect(await cold).toBe('superseded')
    expect(navigation.settle(source, 1, 'opened')).toBe(false)
    expect(navigation.settle({ ...source, sender: page() }, 2, 'opened')).toBe(false)
    expect(navigation.settle({ ...source, senderFrame: {} }, 2, 'opened')).toBe(false)
    expect(navigation.settle(source, 2, 'draft')).toBe(true)
    expect(await second).toBe('draft')
    expect(sender.eventNames()).toEqual([])
    const third = navigation.send(sender, { kind: 'new-session' })
    navigation.cancel()
    expect(await third).toBe('superseded')
    expect(sender.eventNames()).toEqual([])
  })
  it('releases every listener on replacement, crash or timeout', async () => {
    const sender = page()
    const navigation = createNavigation({ timeoutMs: 1000 })
    const pending = navigation.send(sender, { kind: 'new-session' })
    sender.emit('did-start-navigation', { isMainFrame: true, isSameDocument: true })
    sender.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false })
    expect(await pending).toBe('unavailable')
    expect(sender.eventNames()).toEqual([])
    const another = navigation.send(sender, { kind: 'room', roomId: 'room' })
    sender.emit('destroyed')
    expect(await another).toBe('unavailable')
    vi.useFakeTimers()
    try {
      const last = navigation.send(sender, { kind: 'room', roomId: 'room' })
      vi.advanceTimersByTime(1001)
      expect(await last).toBe('unavailable')
      expect(sender.eventNames()).toEqual([])
    } finally {
      vi.useRealTimers()
    }
  })
})
