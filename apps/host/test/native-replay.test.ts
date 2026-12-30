import { expect, it } from 'vitest'
import type { TaskStateEvent } from '@latch-code/protocol'
import { NativeReplay } from '../src/native-replay.ts'

function event(revision = 1, liveText = ''): TaskStateEvent {
  return {
    type: 'task-state',
    instanceId: 'boot-a',
    revision,
    sessionId: 'selected',
    detail: {
      summary: { harnessId: 'standard', id: 'selected', title: 'Fixture', status: 'running', updatedAt: '2026-10-25' },
      liveText,
      cursor: revision,
      messages: [],
      approvals: [],
    },
  }
}
it('replays the actual immutable event projection and filters each selected stream', () => {
  const log = new NativeReplay('boot-a'),
    source = event(1, 'retained'),
    retained = log.publish(source)
  source.detail.liveText = 'mutated after publication'
  log.publish({ type: 'tasks-invalidated', instanceId: 'boot-a', revision: 1, sessionId: 'selected' })
  expect(log.resume('boot-a', 0, 'selected')).toEqual({ kind: 'events', events: [retained] })
  expect(log.frame(retained)).toContain('retained')
  expect(log.frame(retained)).not.toContain('mutated')
  expect(log.frameBytes(retained)).toBe(Buffer.byteLength(log.frame(retained)!))
  expect(log.cursorOf(retained)).toBe('boot-a:1')
  expect(log.cursor()).toBe('boot-a:2')
  expect(log.cursorOf(source)).toBeUndefined()
  expect(log.cursorOf({ ...retained })).toBeUndefined()
  expect(log.resume('boot-a', 0, undefined)).toMatchObject({ kind: 'events', events: [{ type: 'tasks-invalidated' }] })
  expect(log.resume('old-boot', 0, 'selected')).toEqual({ kind: 'checkpoint' })
})
it('keeps frozen messages by identity and writes the frame and value a JSON round trip would', () => {
  const freeze = <T>(value: T): T => {
    if (value && typeof value === 'object') for (const child of Object.values(value)) freeze(child)
    return Object.freeze(value)
  }
  const message = freeze({ id: 'm1', role: 'assistant' as const, text: 'kept', tool: { kind: 'edit' as const, locations: ['a.txt'] } })
  const source = event(1, 'live')
  source.detail.messages = [message, { id: 'm2', role: 'user', text: 'copied' }]
  const loose = source.detail as unknown as Record<string, unknown>
  loose.skipped = undefined
  loose.callback = () => 'dropped'
  loose.notANumber = Number.NaN
  loose.holes = [undefined, () => 1, Symbol('gone'), Number.POSITIVE_INFINITY]
  loose.at = new Date(0)
  loose.custom = { toJSON: () => 'serialized' }
  Object.defineProperty(loose, '__proto__', { value: { own: true }, enumerable: true, writable: true, configurable: true })
  const payload = JSON.stringify(source)
  const log = new NativeReplay('boot-a'),
    retained = log.publish(source)
  expect(log.frame(retained)).toBe(`id: boot-a:1\nevent: task-state\ndata: ${payload}\n\n`)
  expect(retained).toStrictEqual(JSON.parse(payload))
  expect(retained.type === 'task-state' && retained.detail.messages[0]).toBe(message)
  expect(retained.type === 'task-state' && retained.detail.messages[1]).not.toBe(source.detail.messages[1])
  source.detail.messages[1]!.text = 'mutated'
  source.detail.liveText = 'mutated'
  expect(retained).toStrictEqual(JSON.parse(payload))
})
it('marks a state left out for its own session only, and keeps nothing for a session no phone reads', () => {
  const log = new NativeReplay('boot-a'),
    skipped = event(1, 'not kept')
  expect(log.publish(skipped, false)).toBe(skipped)
  expect(log.sequence()).toBe(0)
  expect(log.cursorOf(skipped)).toBeUndefined()
  const marker = log.bodyRefresh('boot-a', 2, 'selected')
  expect(marker).toEqual({ type: 'refresh', instanceId: 'boot-a', revision: 2 })
  expect(log.bodyRefreshSession(marker)).toBe('selected')
  expect(log.sequence()).toBe(1)
  expect(log.frame(marker)).toBe(`id: boot-a:1\nevent: refresh\ndata: ${JSON.stringify(marker)}\n\n`)
  expect(log.resume('boot-a', 0, 'selected')).toEqual({ kind: 'events', events: [marker] })
  expect(log.resume('boot-a', 0, 'other')).toEqual({ kind: 'events', events: [] })
  expect(log.resume('boot-a', 0, undefined)).toEqual({ kind: 'events', events: [] })
})
it('reserves the last body ledger slot for resumed and counts notices after merging them', () => {
  const replay = new NativeReplay('boot-a')
  const states = Array.from({ length: 8 }, (_, i) => replay.publish(event(i + 1, 'x'.repeat(i + 1))))
  expect(replay.compact(states.slice(0, 7), 'selected')).toEqual(states.slice(0, 7))
  const reduced = replay.compact(states, 'selected')!
  expect(reduced).toHaveLength(1)
  expect(reduced[0]).toBe(states[7])
  expect(replay.cursorOf(reduced[0]!)).toBe('boot-a:8')

  const hints = Array.from({ length: 16 }, (_, i) =>
    replay.publish({ type: 'tasks-invalidated', instanceId: 'boot-a', revision: i + 9, sessionId: 'other' }),
  )
  const six = states.slice(0, 6)
  expect(replay.compact([...six, ...hints], 'selected')).toEqual([...six, hints.at(-1)])
  expect(replay.compact(hints, undefined)).toEqual([hints.at(-1)])
})
it('bounds mixed replay bursts without replacing a body or global refresh with another session’s hint', () => {
  const replay = new NativeReplay('boot-a')
  const burst = Array.from({ length: 8 }, (_, i) => [
    replay.publish(event(i + 1)),
    replay.publish({ type: 'tasks-invalidated', instanceId: 'boot-a', revision: i + 1, sessionId: 'other' }),
  ]).flat()
  const compact = replay.compact(burst, 'selected')!
  expect(compact.map(item => replay.cursorOf(item))).toEqual(['boot-a:14', 'boot-a:15', 'boot-a:16'])
  expect(compact.length + 1).toBeLessThanOrEqual(8)

  const body = replay.bodyRefresh('boot-a', 9, 'selected')
  const global = replay.publish({ type: 'refresh', instanceId: 'boot-a', revision: 10, discoveryEpoch: 'hint' })
  const other = replay.publish({ type: 'tasks-invalidated', instanceId: 'boot-a', revision: 11, sessionId: 'other' })
  const allTasks = replay.publish({ type: 'tasks-invalidated', instanceId: 'boot-a', revision: 10 })
  expect(replay.compact([allTasks, other], 'selected')).toEqual([allTasks, other])
  expect(replay.compact([body, global, other], 'selected')).toEqual([body, global, other])
  expect(replay.compact([...burst, body, global, other], 'selected')!.slice(-3)).toEqual([body, global, other])
})
it('requests a checkpoint instead of overflowing the ledger with unmergeable refreshes', () => {
  const replay = new NativeReplay('boot-a')
  const changes = Array.from({ length: 4 }, (_, i) => [
    replay.bodyRefresh('boot-a', i + 1, 'selected'),
    replay.publish({ type: 'refresh', instanceId: 'boot-a', revision: i + 1, discoveryEpoch: String(i) }),
  ]).flat()
  expect(replay.compact(changes.slice(0, 7), 'selected')).toHaveLength(7)
  expect(replay.compact(changes, 'selected')).toBeUndefined()
})
it('reserves space for resumed on the list stream when distinct rooms change during a disconnect', () => {
  const replay = new NativeReplay('boot-a')
  const hints = Array.from({ length: 64 }, (_, i) =>
    replay.publish({
      type: 'tasks-invalidated',
      instanceId: 'boot-a',
      revision: i + 1,
      roomLive: { roomId: `room-${i}`, liveRevision: i + 1 },
    }),
  )
  const resumed = replay.resume('boot-a', 0, undefined)
  if (resumed.kind !== 'events') throw new Error('Expected a retained list cursor')
  expect(replay.compact(resumed.events.slice(0, 63), undefined)).toEqual(hints.slice(0, 63))
  expect(replay.compact(resumed.events, undefined)).toBeUndefined()
})
it('keeps the latest hint per active room in cursor order without crossing list invalidations', () => {
  const replay = new NativeReplay('boot-a')
  const hints = (start: number) =>
    Array.from({ length: 64 }, (_, i) =>
      replay.publish({
        type: 'tasks-invalidated',
        instanceId: 'boot-a',
        revision: start + i,
        roomLive: { roomId: `room-${i % 3}`, liveRevision: start + i },
      }),
    )
  const before = hints(1)
  const list = replay.publish({ type: 'tasks-invalidated', instanceId: 'boot-a', revision: 65, sessionId: 'other' })
  const after = hints(66)
  const resumed = replay.resume('boot-a', 0, undefined)
  if (resumed.kind !== 'events') throw new Error('Expected a retained list cursor')
  const compact = replay.compact(resumed.events, undefined)
  expect(compact).toEqual([...before.slice(-3), list, ...after.slice(-3)])
  expect(compact?.map(hint => replay.cursorOf(hint))).toEqual([62, 63, 64, 65, 127, 128, 129].map(id => `boot-a:${id}`))
  const refresh = replay.publish({ type: 'refresh', instanceId: 'boot-a', revision: 130 })
  expect(replay.compact([...after, refresh], undefined)).toEqual([...after.slice(-3), refresh])
})
it('preserves cursor order and both refreshes around a superseded session hint', () => {
  const replay = new NativeReplay('boot-a')
  const room = (roomId: string, revision: number) =>
    replay.publish({ type: 'tasks-invalidated', instanceId: 'boot-a', revision, roomLive: { roomId, liveRevision: revision } })
  room('a', 1)
  room('b', 2)
  room('a', 3)
  replay.publish({ type: 'refresh', instanceId: 'boot-a', revision: 4 })
  replay.publish({ type: 'tasks-invalidated', instanceId: 'boot-a', revision: 5, sessionId: 'other' })
  replay.publish({ type: 'refresh', instanceId: 'boot-a', revision: 6 })
  room('a', 7)
  const resumed = replay.resume('boot-a', 0, undefined)
  if (resumed.kind !== 'events') throw new Error('Expected a retained list cursor')
  const compact = replay.compact(resumed.events, undefined)
  expect(compact?.map(item => replay.cursorOf(item))).toEqual(['boot-a:2', 'boot-a:3', 'boot-a:4', 'boot-a:6', 'boot-a:7'])
})
it('requires a checkpoint after count or byte compaction and records an explicit refresh for oversized body events', () => {
  const log = new NativeReplay('boot-a')
  for (let revision = 1; revision <= 257; revision++) log.publish({ type: 'refresh', instanceId: 'boot-a', revision })
  expect(log.resume('boot-a', 0, undefined)).toEqual({ kind: 'checkpoint' })
  const bytes = new NativeReplay('boot-a')
  for (let revision = 1; revision <= 3; revision++) bytes.publish(event(revision, 'x'.repeat(900000)))
  expect(bytes.resume('boot-a', 0, 'selected')).toEqual({ kind: 'checkpoint' })
  const refresh = bytes.publish(event(4, 'x'.repeat(1100000)))
  expect(refresh).toEqual({ type: 'refresh', instanceId: 'boot-a', revision: 4 })
  expect(bytes.resume('boot-a', 3, 'selected')).toEqual({ kind: 'events', events: [refresh] })
  expect(bytes.resume('boot-a', 3, undefined)).toEqual({ kind: 'events', events: [] })
  expect(bytes.resume('boot-a', 3, 'other')).toEqual({ kind: 'events', events: [] })
  const global = bytes.publish({ type: 'refresh', instanceId: 'boot-a', revision: 5 })
  expect(bytes.resume('boot-a', 3, 'other')).toEqual({ kind: 'events', events: [global] })
  expect(bytes.cursor()).toBe('boot-a:5')
})
it('writes a kept state with the given writer, once, so the caller can reuse the same text', () => {
  const source = event(1, 'shared')
  const written: string[] = []
  const json = (value: Parameters<NativeReplay['publish']>[0]) => {
    const text = JSON.stringify(value)
    written.push(text)
    return text
  }
  const log = new NativeReplay('boot-a'),
    retained = log.publish(source, true, json)
  expect(written).toEqual([JSON.stringify(source)])
  expect(log.frame(retained)).toBe(`id: boot-a:1\nevent: task-state\ndata: ${written[0]}\n\n`)
  // A state that is not kept is not written at all.
  expect(log.publish(event(2), false, json)).toEqual(event(2))
  expect(written).toHaveLength(1)
})

it('skips serializing oversized queues, plans and nested tool output before shaping a native window', () => {
  const replay = new NativeReplay('boot-a')
  const queued = event(1),
    planned = event(2),
    delegated = event(3)
  queued.detail.queue = Array.from({ length: 70 }, (_, i) => ({
    id: String(i),
    text: 'q'.repeat(16_000),
    queuedAt: '2026-12-07T00:00:00.000Z',
    state: 'waiting',
  }))
  planned.detail.plan = Array.from({ length: 300 }, () => ({ content: 'x'.repeat(3500), status: 'pending' }))
  delegated.detail.messages = [
    {
      id: 'worker',
      role: 'tool',
      text: '',
      subagent: {
        title: 'Worker',
        steps: Array.from({ length: 25 }, (_, index) => ({
          id: String(index),
          role: 'tool',
          text: '',
          tool: { output: 'x'.repeat(45_000) },
        })),
      },
    },
  ]
  const unexpected = (): never => {
    throw new Error('serialized oversized frame')
  }
  for (const source of [queued, planned, delegated]) {
    const marker = replay.publish(source, true, unexpected)
    expect(marker.type).toBe('refresh')
    expect(replay.bodyRefreshSession(marker)).toBe('selected')
  }
})

it('skips full-frame writes on every streamed update of a multibyte history that needs a window', () => {
  const replay = new NativeReplay('boot-a')
  const history = Object.freeze({ id: 'm1', role: 'assistant' as const, text: '汉'.repeat(300_000) })
  const source = event()
  source.detail.messages = [history, { id: 'm2', role: 'tool', text: '', tool: { output: '🧪'.repeat(40_000) } }]
  let writes = 0
  for (let i = 1; i <= 12; i++) {
    source.revision = i
    source.detail.liveText += '。'
    const marker = replay.publish(source, true, value => {
      writes++
      return JSON.stringify(value)
    })
    expect(replay.bodyRefreshSession(marker)).toBe('selected')
  }
  expect(replay.resume('boot-a', 0, 'other')).toEqual({ kind: 'events', events: [] })
  expect(replay.cursor()).toBe('boot-a:12')
  expect(writes).toBe(0)
})

it('rejects over-limit native container shapes without encoding the history', () => {
  const source = event()
  source.detail.messages = Array.from({ length: 10_001 }, (_, i) => ({ id: String(i), role: 'user', text: '' }))
  const replay = new NativeReplay('boot-a')
  const marker = replay.publish(source, true, () => {
    throw new Error('serialized an undecodable array')
  })
  expect(replay.bodyRefreshSession(marker)).toBe('selected')
})

it('keeps exact boundary frames and counts UTF-8 and escaped bytes for eviction', () => {
  const replay = new NativeReplay('启动')
  const source = event(1, '🧪汉\n"'.repeat(90_000))
  source.detail.liveText += 'x'.repeat(1_048_000 - Buffer.byteLength(JSON.stringify(source)))
  const kept = replay.publish(source)
  expect(kept.type).toBe('task-state')
  expect(replay.frameBytes(kept)).toBe(Buffer.byteLength(replay.frame(kept)!))
  source.detail.liveText += 'x'
  const marker = replay.publish(source)
  expect(replay.bodyRefreshSession(marker)).toBe('selected')
  expect(replay.frameBytes(marker)).toBe(Buffer.byteLength(replay.frame(marker)!))
  expect(replay.resume('启动', 1, 'selected')).toEqual({ kind: 'events', events: [marker] })
})
