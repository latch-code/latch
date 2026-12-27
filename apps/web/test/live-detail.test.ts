// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { describe, expect, it, vi } from 'vitest'
import type { AppSnapshot, TaskDeltaEvent, TaskDetail, TaskStateEvent } from '@latch-code/protocol'
import { pageApi } from '../src/core/api.ts'
import { connectEventStream, type EventStreamHandlers } from '../src/core/eventStream.ts'
import { bodyOnlyChange, LiveDetail, sameRunningListing, useLiveDetail } from '../src/core/liveDetail.ts'
import { TaskStreamProjection } from '../src/core/taskStream.ts'
import { useHarness } from '../src/core/useHarness.ts'
import { newestTurnOf } from '../src/shell/ConversationHeader.tsx'

vi.mock('../src/core/api.ts', async original => ({
  ...(await original<typeof import('../src/core/api.ts')>()),
  pageApi: (await import('./host-api.ts')).fakeHostApi(),
}))
const api = vi.mocked(pageApi)
vi.mock('../src/core/eventStream.ts', async original => ({
  ...(await original<typeof import('../src/core/eventStream.ts')>()),
  connectEventStream: vi.fn(),
}))

const time = '2026-12-05T00:00:00.000Z'
const summary: TaskDetail['summary'] = {
  harnessId: 'standard',
  id: 'session',
  title: 'Session',
  status: 'running',
  runId: 'run',
  updatedAt: time,
  live: { runId: 'run', activity: 'model', since: time, lastEventAt: time, lastOutputAt: time },
}
const history: TaskDetail['messages'] = [
  { id: 'ask', role: 'user', text: 'Question', turnId: 'run' },
  { id: 'old', role: 'assistant', text: 'Earlier' },
]
function full(revision: number, stateSeq: number, liveText: string, messages = history): TaskStateEvent {
  return {
    type: 'task-state',
    instanceId: 'host',
    sessionId: 'session',
    revision,
    hostTime: time,
    stream: { protocol: 'delta-v1', subscriptionId: 'subscription', stateSeq },
    detail: {
      summary,
      messages,
      approvals: [],
      liveText,
      liveMessageId: 'live',
      cursor: revision,
      lastOutputAt: time,
      sync: { instanceId: 'host', revision },
    },
  }
}
function delta(revision: number, baseSeq: number, offset: number, append: string): TaskDeltaEvent {
  return {
    type: 'task-delta',
    instanceId: 'host',
    sessionId: 'session',
    revision,
    hostTime: time,
    stream: { protocol: 'delta-v1', subscriptionId: 'subscription', stateSeq: baseSeq + 1 },
    baseSeq,
    runId: 'run',
    liveMessageId: 'live',
    text: { offset, append },
    reasoning: null,
    cursor: revision,
    updatedAt: time,
    lastOutputAt: time,
    live: { lastEventAt: time, lastOutputAt: time },
  }
}
const message = (value: TaskStateEvent | TaskDeltaEvent) => ({ event: value.type, data: JSON.stringify(value) })
function received(stream: TaskStreamProjection, value: TaskStateEvent | TaskDeltaEvent): TaskDetail {
  const result = stream.receive(message(value))
  if (result.kind !== 'detail') throw new Error(`Unexpected ${result.kind}`)
  return result.detail
}

const snapshot = (): AppSnapshot => ({
  instanceId: 'host',
  host: { hostId: 'host', devMode: false, presence: { status: 'unavailable' }, tls: null },
  demo: true,
  hostName: 'test',
  revision: 1,
  tasks: [summary],
  tasksComplete: true,
  approvals: [],
  device: {
    id: 'reader',
    name: 'Reader',
    current: true,
    listener: 'loopback-tcp',
    scopes: ['view'],
    status: 'active',
    dataScope: 'all',
    renewAfter: '',
    createdAt: '',
    lastSeenAt: '',
    credentialExpiresAt: '',
    fingerprint: '',
    pairedBy: { method: 'invitation' },
  },
})

describe('text-only frames', () => {
  it('coalesces only an unchanged running row, never another task, stale activity, a new wait, or a different device', () => {
    const task = { ...summary, updatedAt: '2026-12-05T00:00:01.000Z' }
    const peer = { ...summary, id: 'peer' }
    const old = { ...snapshot(), tasks: [summary, peer], approvals: [] }
    const next = { ...old, tasks: [task, peer] }
    expect(sameRunningListing(old, next, task)).toBe(true)
    expect(sameRunningListing(old, { ...next, tasks: [peer, task] }, task)).toBe(false)
    expect(sameRunningListing(old, { ...next, tasks: [task, { ...peer, title: 'new' }] }, task)).toBe(false)
    expect(sameRunningListing(old, { ...next, approvals: [] }, task)).toBe(false)
    expect(sameRunningListing(old, { ...next, device: { ...old.device, id: 'another' } }, task)).toBe(false)
    expect(sameRunningListing(old, next, { ...task, live: { ...task.live!, silent: true } })).toBe(false)
    expect(sameRunningListing(old, next, { ...task, status: 'waiting-approval' })).toBe(false)
    expect(sameRunningListing(old, next, { ...task, pendingQuestions: 1 })).toBe(false)
    const pending = [{ id: 'approval', sessionId: task.id, toolName: 'write', reason: 'pending', requestedAt: time }]
    expect(sameRunningListing({ ...old, approvals: pending }, { ...next, approvals: pending }, task)).toBe(false)
    expect(sameRunningListing(old, next, { ...task, runId: 'replacement' })).toBe(false)
  })

  it('count as a body change only while the reply grows', () => {
    const stream = new TaskStreamProjection('host', 'session')
    const first = received(stream, full(1, 1, 'a'))
    const second = received(stream, delta(2, 1, 1, 'b'))
    const third = received(stream, delta(3, 2, 2, 'c'))
    expect(bodyOnlyChange(first, second)).toBe(true)
    expect(bodyOnlyChange(first, third)).toBe(true)
    // What the header scans by identity stays the same object through every frame.
    expect(third.messages).toBe(first.messages)
    expect(bodyOnlyChange({ ...first, liveText: '' }, second)).toBe(false)
    expect(bodyOnlyChange(first, { ...second, messages: [...second.messages] })).toBe(false)
    expect(bodyOnlyChange(first, { ...second, approvals: [] })).toBe(false)
    expect(bodyOnlyChange(first, { ...second, liveReasoning: 'thinking' })).toBe(false)
    expect(bodyOnlyChange(first, { ...second, summary: { ...second.summary, status: 'idle' } })).toBe(false)
    expect(bodyOnlyChange(first, { ...second, summary: { ...second.summary, id: 'other' } })).toBe(false)
    expect(bodyOnlyChange(first, { ...second, summary: { ...second.summary, live: { ...second.summary.live!, activity: 'tool' } } })).toBe(
      false,
    )
  })

  it('draw only the newest text of the same conversation, and only when asked to', () => {
    const stream = new TaskStreamProjection('host', 'session')
    const first = received(stream, full(1, 1, 'a'))
    const second = received(stream, delta(2, 1, 1, 'b'))
    const live = new LiveDetail()
    const listener = vi.fn()
    live.subscribe(listener)
    live.set(first, false)
    expect(listener).not.toHaveBeenCalled()
    live.set(second, true)
    expect(listener).toHaveBeenCalledTimes(1)
    expect(live.freshest(first)).toBe(second)
    const settled = { ...second, messages: [...second.messages, { id: 'live', role: 'assistant' as const, text: 'ab' }], liveText: '' }
    expect(live.freshest(settled)).toBe(settled)
  })

  it('never lets an old reader republish a settled, replaced or unseen body', () => {
    const live = new LiveDetail()
    const first = full(1, 1, 'body').detail
    const second = full(2, 2, 'body changes').detail
    const tick = vi.fn(() => true)
    const publish = vi.fn()
    const stop = live.subscribe(() => {})
    const stale = live.watchReading('other', tick)
    live.set(first, true)
    expect(live.recordReading(first, publish)).toBe(false)
    stale()
    const leave = live.watchReading(summary.id, tick)
    expect(live.recordReading(second, publish)).toBe(false)
    expect(live.recordReading(first, publish)).toBe(true)
    live.set(null, false)
    leave()
    expect(publish).not.toHaveBeenCalled()
    expect(tick).toHaveBeenCalledTimes(1)
    stop()
  })

  it('marks only the body visible at a clock tick and flushes it once when the wider listing catches up', () => {
    const live = new LiveDetail()
    const stream = new TaskStreamProjection('host', 'session')
    const first = received(stream, full(1, 1, 'a'))
    const at = '2026-12-05T00:00:05.000Z'
    const queued = received(stream, { ...delta(2, 1, 1, 'b'), updatedAt: at })
    const tick = vi.fn(() => true)
    const publish = vi.fn()
    live.subscribe(() => {})
    live.set(first, true)
    const leave = live.watchReading('session', tick)
    const sameCursor = { ...queued, cursor: first.cursor }
    expect(live.recordReading({ ...sameCursor, liveText: 'different' }, publish)).toBe(false)
    expect(live.recordReading({ ...sameCursor, sync: { instanceId: 'other', revision: 3 } }, publish)).toBe(false)
    expect(live.recordReading({ ...sameCursor, sync: { instanceId: 'host', revision: 0 } }, publish)).toBe(false)
    expect(live.recordReading({ ...sameCursor, cursor: 0 }, publish)).toBe(false)
    expect(live.recordReading(sameCursor, publish)).toBe(true)
    expect(tick).toHaveBeenCalledExactlyOnceWith(time)
    expect(live.recordReading(queued, publish)).toBe(true)
    expect(tick).toHaveBeenCalledWith(time)
    live.set(queued, true)
    expect(live.recordReading(queued, publish)).toBe(true)
    expect(tick).toHaveBeenLastCalledWith(at)
    live.flushReading()
    leave()
    expect(publish).toHaveBeenCalledOnce()
  })

  it('finds the newest turn and whether it wrote files', () => {
    expect(newestTurnOf(undefined)).toBeUndefined()
    expect(newestTurnOf([{ id: 'a', role: 'assistant', text: '' }])).toBeUndefined()
    expect(
      newestTurnOf([
        { id: 'u1', role: 'user', text: '', turnId: 't1' },
        { id: 'a1', role: 'assistant', text: '', outputs: [{ path: 'x', kind: 'created' }] as never },
        { id: 'u2', role: 'user', text: '', turnId: 't2' },
        { id: 's', role: 'user', text: '', steered: true } as never,
        { id: 'a2', role: 'assistant', text: '' },
      ]),
    ).toEqual({ turnId: 't2', outputs: false })
  })
})

it('never draws older text than it already drew while the root is still catching up', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const stream = new TaskStreamProjection('host', 'session')
  const first = received(stream, full(1, 1, 'a'))
  received(stream, delta(2, 1, 1, 'b'))
  const newest = received(stream, delta(3, 2, 2, 'c'))
  const settled: TaskDetail = {
    ...newest,
    messages: [...newest.messages, { id: 'live', role: 'assistant', text: 'abc' }],
    liveText: '',
  }
  const live = new LiveDetail()
  live.set(first, false)
  const container = document.createElement('div')
  const root = createRoot(container)
  let shown = ''
  function View({ detail }: { detail: TaskDetail }) {
    const current = useLiveDetail(detail, live)
    shown = current.liveText || (current.messages.at(-1)?.text ?? '')
    return null
  }
  try {
    await act(async () => root.render(createElement(View, { detail: first })))
    expect(shown).toBe('a')
    await act(async () => live.set(newest, true))
    expect(shown).toBe('abc')
    // A settled turn is set quietly; a render for another reason before the root's own still shows the newest text.
    live.set(settled, false)
    await act(async () => root.render(createElement(View, { detail: first })))
    expect(shown).toBe('abc')
    await act(async () => root.render(createElement(View, { detail: settled })))
    expect(shown).toBe('abc')
    // Once the root has caught up within the same reply, its copy wins over an older drawn one.
    const caught = new LiveDetail()
    caught.set(newest, false)
    let text = ''
    function Caught({ detail }: { detail: TaskDetail }) {
      text = useLiveDetail(detail, caught).liveText
      return null
    }
    await act(async () => root.render(createElement(Caught, { detail: first })))
    expect(text).toBe('abc')
    await act(async () => root.render(createElement(Caught, { detail: newest })))
    expect(text).toBe('abc')
  } finally {
    act(() => root.unmount())
    vi.unstubAllGlobals()
  }
})

it('keeps the root detail and snapshot, which the shell and sidebar read, still while only the reply grows', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const frames: Array<() => void> = []
  vi.stubGlobal('requestAnimationFrame', (run: () => void) => frames.push(run))
  const drawFrame = async () => {
    await act(async () => {
      for (const run of frames.splice(0)) run()
    })
  }
  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  api.mockImplementation(async path => (path === 'snapshot' ? snapshot() : full(1, 0, '').detail))
  let handlers!: EventStreamHandlers
  vi.mocked(connectEventStream).mockImplementation((_url, next) => {
    handlers = next
    return { open: true, close() {}, reconnect() {}, repair: () => false, suspend() {}, deferReconnect() {} }
  })
  let harness!: ReturnType<typeof useHarness>
  let renders = 0
  function App() {
    harness = useHarness(true)
    renders++
    return null
  }
  try {
    await act(async () => root.render(createElement(App)))
    await act(async () => handlers.onOpen())
    await act(async () => harness.select('session'))
    await act(async () => handlers.onOpen())
    expect(harness.detail?.summary.id).toBe('session')
    await act(async () => handlers.onEvent(message(full(2, 1, 'a'))))
    expect(harness.detail?.liveText).toBe('a')
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    // The first text frame after a quiet second draws the whole page once.
    await act(async () => handlers.onEvent(message(delta(3, 1, 1, 'b'))))
    await drawFrame()
    expect(harness.detail?.liveText).toBe('ab')
    const shown = harness.detail
    const listed = harness.snapshot
    const before = renders
    const drawn = vi.fn()
    harness.liveDetail.subscribe(drawn)
    let text = 'ab'
    for (let seq = 2; seq < 6; seq++) {
      const append = String.fromCharCode(97 + seq)
      await act(async () => handlers.onEvent(message(delta(seq + 2, seq, text.length, append))))
      text += append
      await drawFrame()
      expect(harness.liveDetail.get()?.liveText).toBe(text)
    }
    expect(drawn).toHaveBeenCalledTimes(4)
    expect(renders).toBe(before)
    expect(harness.detail).toBe(shown)
    expect(harness.snapshot).toBe(listed)
    // A second later the page takes the newest state, and never an older one.
    await act(async () => vi.advanceTimersByTime(1000))
    expect(harness.detail?.liveText).toBe(text)
    expect(harness.detail).toBe(harness.liveDetail.get())
    await act(async () => handlers.onEvent(message(delta(8, 6, text.length, '!'))))
    await drawFrame()
    expect(harness.detail?.liveText).toBe(text)
    text += '!'
    expect(harness.liveDetail.get()?.liveText).toBe(text)
    // A settlement arriving while a paced refresh is pending must win, even after timers drain.
    const settled = [...history, { id: 'live', role: 'assistant' as const, text }]
    await act(async () => {
      vi.advanceTimersByTime(1000)
      handlers.onEvent(message(full(9, 8, '', settled)))
    })
    expect(harness.detail?.messages.at(-1)).toMatchObject({ id: 'live', text })
    expect(harness.liveDetail.get()).toBe(harness.detail)
    await act(async () => vi.advanceTimersByTime(1000))
    expect(harness.detail?.liveText).toBe('')
    expect(harness.detail?.messages).toEqual(settled)
    expect(harness.liveDetail.get()).toBe(harness.detail)
  } finally {
    vi.useRealTimers()
    act(() => root.unmount())
    container.remove()
    vi.resetAllMocks()
    vi.unstubAllGlobals()
  }
})

it('publishes a message change at once, keeping the history objects it leaves alone', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  api.mockImplementation(async path => (path === 'snapshot' ? snapshot() : full(1, 0, '').detail))
  let handlers!: EventStreamHandlers
  vi.mocked(connectEventStream).mockImplementation((_url, next) => {
    handlers = next
    return { open: true, close() {}, reconnect() {}, repair: () => false, suspend() {}, deferReconnect() {} }
  })
  let harness!: ReturnType<typeof useHarness>
  function App() {
    harness = useHarness(true)
    return null
  }
  const v2 = { protocol: 'delta-v2' as const, subscriptionId: 'subscription' }
  try {
    await act(async () => root.render(createElement(App)))
    await act(async () => handlers.onOpen())
    await act(async () => harness.select('session'))
    await act(async () => handlers.onOpen())
    const baseline = full(2, 1, 'reply')
    await act(async () => handlers.onEvent(message({ ...baseline, stream: { ...v2, stateSeq: 1 } })))
    const before = harness.detail!
    expect(before.liveText).toBe('reply')
    const settled = { id: 'live', role: 'assistant' as const, text: 'reply' }
    const change = {
      type: 'task-messages',
      instanceId: 'host',
      sessionId: 'session',
      revision: 3,
      hostTime: time,
      stream: { ...v2, stateSeq: 2 },
      baseSeq: 1,
      set: { liveText: '', summary: { ...summary, status: 'idle', updatedAt: time } },
      unset: ['liveMessageId'],
      messages: { from: 2, keep: 2, update: [], append: [settled] },
    }
    await act(async () => handlers.onEvent({ event: 'task-messages', data: JSON.stringify(change) }))
    const after = harness.detail!
    expect(after.messages).toEqual([...history, settled])
    expect(after.messages[0]).toBe(before.messages[0])
    expect(after.messages[1]).toBe(before.messages[1])
    expect(after.liveText).toBe('')
    expect(after).not.toHaveProperty('liveMessageId')
    expect(after.summary.status).toBe('idle')
    expect(harness.snapshot?.tasks[0]?.status).toBe('idle')
  } finally {
    act(() => root.unmount())
    container.remove()
    vi.resetAllMocks()
    vi.unstubAllGlobals()
  }
})
