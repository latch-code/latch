import { describe, expect, it } from 'vitest'
import { taskDelta, taskMessages, type Message, type TaskDetail, type TaskMessagesEvent, type TaskStateEvent } from '@latch-code/protocol'
import { TaskDeltaCache, TaskDeltaStream, type TaskDeltaBatch } from '../src/task-delta.ts'
import { allTaskContent, workTaskContent } from '../src/task-content.ts'

const at = '2026-11-14T00:00:00.000Z'
function freeze<T>(value: T): T {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value)
    for (const child of Object.values(value)) freeze(child)
  }
  return value
}
/** Rows as the drivers keep them: deep-frozen, and the same object while unchanged. */
const row = (id: string, text = `row ${id}`): Message => freeze({ id, role: 'assistant', text, createdAt: at })
const tool = (id: string, output: string, content = 'private-file-bytes'): Message =>
  freeze({
    id,
    role: 'tool',
    toolName: 'write_file',
    text: output,
    tool: { kind: 'edit', title: 'Edit', input: JSON.stringify({ path: 'a.txt', content }), output },
  })
const history = (count: number) => Array.from({ length: count }, (_, index) => row(`m${index}`, `历史 ${index} ${'x'.repeat(400)}`))

function state(messages: Message[], revision: number, extra: Partial<TaskDetail> = {}): TaskStateEvent {
  const time = new Date(Date.parse(at) + revision * 100).toISOString()
  return {
    type: 'task-state',
    instanceId: 'instance-a',
    sessionId: 'session-a',
    revision,
    hostTime: time,
    detail: {
      summary: { id: 'session-a', harnessId: 'standard', title: 'A', status: 'idle', updatedAt: time },
      messages,
      approvals: [],
      liveText: '',
      cursor: revision,
      sync: { instanceId: 'instance-a', revision, hostTime: time },
      ...extra,
    },
  }
}
const v2 = (cache = new TaskDeltaCache()) => new TaskDeltaStream('subscription-a', cache, 'delta-v2')

/** What the page does with a frame, written out here so the Host's frames are checked against an independent reader. */
function apply(base: TaskDetail, frame: TaskMessagesEvent): TaskDetail {
  const parsed = taskMessages(JSON.parse(JSON.stringify(frame)))
  expect(parsed).toBeDefined()
  const { messages: changes } = parsed!
  expect(changes.from).toBe(base.messages.length)
  const messages = base.messages.slice(0, changes.keep)
  for (const { index, message } of changes.update) {
    expect(messages[index]!.id).toBe(message.id)
    messages[index] = message
  }
  messages.push(...changes.append)
  const { sync: _sync, ...rest } = base as TaskDetail & Record<string, unknown>
  for (const key of parsed!.unset) delete rest[key]
  return {
    ...rest,
    ...parsed!.set,
    messages,
    sync: { instanceId: frame.instanceId, revision: frame.revision, hostTime: frame.hostTime },
  } as TaskDetail
}
const wire = (value: unknown) => JSON.parse(JSON.stringify(value)) as unknown

describe('message-level changes negotiated with delta-v2', () => {
  it('sends only a changed subagent suffix on opted-in streams, checking actual contents and respecting each baseline', () => {
    const cache = new TaskDeltaCache()
    const steps = new TaskDeltaStream('subscription-steps', cache, 'delta-v2', true)
    const legacy = v2(cache)
    const first = row('step-1', 'x'.repeat(48_000))
    const mutable: Message = { id: 'step-2', role: 'assistant', text: 'working' }
    const child = (items: Message[]): Message => ({
      id: 'child',
      role: 'tool',
      text: '',
      subagent: { title: 'worker', steps: items },
    })
    const baseline = state([child([first, mutable])], 1)
    const batch: TaskDeltaBatch = new Map()
    legacy.encode(baseline, batch)
    steps.encode(baseline, batch)
    mutable.text = 'done'
    const added = row('step-3')
    const after = state([child([first, mutable, added])], 2)
    const delta = steps.encode(after, batch) as TaskMessagesEvent
    expect(taskMessages(wire(delta))?.messages.update).toEqual([
      {
        index: 0,
        message: child([mutable, added]),
        steps: { from: 2, keep: 1, lastId: first.id },
      },
    ])
    expect(Buffer.byteLength(JSON.stringify(delta))).toBeLessThan(1024)
    expect(legacy.encode(after, batch)).toMatchObject({ messages: { update: [{ message: child([first, mutable, added]) }] } })
    expect(cache.bytes).toBeLessThan(8192)
    const shortened = steps.encode(state([child([first, mutable])], 3)) as TaskMessagesEvent
    expect(shortened.messages.update).toEqual([
      {
        index: 0,
        message: child([]),
        steps: { from: 3, keep: 2, lastId: mutable.id },
      },
    ])
    steps.clear()
    expect(steps.encode(after).type).toBe('task-state')
    steps.setHistoryStart(1)
    expect((steps.encode(state([child([first])], 4)) as TaskMessagesEvent).messages.update).toEqual([{ index: 0, message: child([first]) }])
  })

  it('keeps whole-row changes when an optional step baseline cannot fit or step IDs are too long', () => {
    const small = new TaskDeltaCache({ maxEntries: 1, maxBytes: 2048, perEntryBytes: 2048 })
    const rows = (items: Message[]): Message[] => [
      freeze({ id: 'worker', role: 'tool', text: '', subagent: { title: 'worker', steps: items } }),
    ]
    const steps = history(20)
    for (const [cache, extra] of [
      [small, row('new')],
      [new TaskDeltaCache(), row('x'.repeat(257))],
    ] as const) {
      const encoder = new TaskDeltaStream('subscription-steps', cache, 'delta-v2', true)
      encoder.encode(state(rows(steps), 1))
      const next = state(rows([...structuredClone(steps), extra]), 2)
      const change = encoder.encode(next) as TaskMessagesEvent
      expect(change.type).toBe('task-messages')
      expect(change.messages.update).toEqual([{ index: 0, message: next.detail.messages[0] }])
    }
  })

  it('starts with a stamped complete state, then sends an appended message alone', () => {
    const encoder = v2()
    const rows = history(400)
    const first = encoder.encode(state(rows, 1))
    expect(first).toMatchObject({ type: 'task-state', stream: { protocol: 'delta-v2', subscriptionId: 'subscription-a', stateSeq: 1 } })
    const settled = row('reply', '回答')
    const next = state([...rows, settled], 2)
    const frame = encoder.encode(next) as TaskMessagesEvent
    expect(frame).toMatchObject({
      type: 'task-messages',
      baseSeq: 1,
      stream: { protocol: 'delta-v2', stateSeq: 2 },
      messages: { from: 400, keep: 400, update: [], append: [settled] },
      unset: [],
    })
    expect(Object.keys(frame.set)).toEqual(['summary', 'cursor'])
    expect(wire(apply((first as TaskStateEvent).detail, frame))).toEqual(wire(next.detail))
    expect(JSON.stringify(frame).length * 50).toBeLessThan(JSON.stringify(next).length)
  })

  it('replaces a changed row in place by ID and leaves rows that are equal, even as new objects, out', () => {
    const encoder = v2()
    const rows = history(50)
    let base = (encoder.encode(state(rows, 1)) as TaskStateEvent).detail
    const changed = [...rows]
    changed[20] = row('m20', '已更新')
    // A new object with the same content, as a projection made again would give.
    changed[30] = freeze(structuredClone(rows[30]!))
    const next = state(changed, 2)
    const frame = encoder.encode(next) as TaskMessagesEvent
    expect(frame.messages).toEqual({ from: 50, keep: 50, update: [{ index: 20, message: changed[20] }], append: [] })
    base = apply(base, frame)
    expect(wire(base)).toEqual(wire(next.detail))
  })

  it('keeps the subscription when a tool row ID exceeds the message-change wire limit', () => {
    const encoder = v2()
    const rows = history(10)
    encoder.encode(state(rows, 1))
    // ACP accepts a 256-character toolCallId; the runtime scopes it to the turn before storing the row.
    const id = `tool:1:${'c'.repeat(256)}`
    const started = state([...rows, tool(id, 'running')], 2)
    const completed = state([...rows, tool(id, 'done')], 3)
    for (const event of [started, completed]) {
      const frame = encoder.encode(event)
      const received = frame.type === 'task-messages' ? taskMessages(wire(frame)) : frame
      expect(received).toMatchObject({ type: 'task-state', stream: { stateSeq: event.revision }, detail: wire(event.detail) })
    }
    const next = state([...completed.detail.messages, tool(id.slice(0, 256), 'next')], 4)
    const delta = encoder.encode(next)
    expect(delta).toMatchObject({ type: 'task-messages', baseSeq: 3, stream: { stateSeq: 4 } })
    expect(wire(apply(completed.detail, delta as TaskMessagesEvent))).toEqual(wire(next.detail))
  })

  it('compares rows that are not frozen by content, since a driver may change one in place', () => {
    const encoder = v2()
    const mutable: Message = { id: 'live-tool', role: 'tool', text: 'running' }
    const rows = [...history(10), mutable]
    const base = (encoder.encode(state(rows, 1)) as TaskStateEvent).detail
    // The page holds its own parsed copy, as it would over the wire.
    const received = wire(base) as TaskDetail
    mutable.text = 'done'
    const next = state(rows, 2)
    const frame = encoder.encode(next) as TaskMessagesEvent
    expect(frame.messages.update).toEqual([{ index: 10, message: mutable }])
    expect(wire(apply(received, frame))).toEqual(wire(next.detail))
  })

  it('drops removed rows and sends the tail after a removal or reorder, keeping the exact order', () => {
    const encoder = v2()
    const rows = history(60)
    let base = (encoder.encode(state(rows, 1)) as TaskStateEvent).detail
    const truncated = state(rows.slice(0, 55), 2)
    let frame = encoder.encode(truncated) as TaskMessagesEvent
    expect(frame.messages).toEqual({ from: 60, keep: 55, update: [], append: [] })
    base = apply(base, frame)
    expect(base.messages.map(message => message.id)).toEqual(truncated.detail.messages.map(message => message.id))
    const reordered = [...rows.slice(0, 50), rows[51]!, rows[50]!, ...rows.slice(52, 55)]
    const moved = state(reordered, 3)
    frame = encoder.encode(moved) as TaskMessagesEvent
    expect(frame.messages).toMatchObject({ from: 55, keep: 50, update: [] })
    expect(frame.messages.append.map(message => message.id)).toEqual(['m51', 'm50', 'm52', 'm53', 'm54'])
    base = apply(base, frame)
    expect(wire(base)).toEqual(wire(moved.detail))
  })

  it('names changed and removed fields, never `sync`, and sends a complete state when most rows are new', () => {
    const encoder = v2()
    const rows = history(30)
    const plan = [{ content: 'Step', status: 'pending' as const }]
    const base = (encoder.encode(state(rows, 1, { plan, queue: [] })) as TaskStateEvent).detail
    const next = state(rows, 2, { queue: [], approvals: [] })
    next.detail.summary = { ...next.detail.summary, status: 'waiting-approval' }
    const frame = encoder.encode(next) as TaskMessagesEvent
    expect(frame.unset).toEqual(['plan'])
    expect(frame.set).not.toHaveProperty('sync')
    expect(frame.set).not.toHaveProperty('queue')
    expect(frame.set.summary).toMatchObject({ status: 'waiting-approval' })
    expect(wire(apply(base, frame))).toEqual(wire(next.detail))
    expect(
      encoder.encode(
        state(
          history(30).map((message, index) => row(message.id, `new ${index}`)),
          3,
        ),
      ).type,
    ).toBe('task-state')
  })

  it('keeps text-only growth as a task-delta with the delta-v2 stamp', () => {
    const encoder = v2()
    const running = (text: string, revision: number) =>
      state(history(5), revision, {
        summary: {
          id: 'session-a',
          harnessId: 'standard',
          title: 'A',
          status: 'running',
          runId: 'run-a',
          updatedAt: at,
          live: { runId: 'run-a', activity: 'model', since: at, lastEventAt: at },
        },
        liveText: text,
        liveMessageId: 'live-a',
      })
    encoder.encode(running('第一', 1))
    const delta = encoder.encode(running('第一第二', 2))
    expect(delta).toMatchObject({ type: 'task-delta', stream: { protocol: 'delta-v2', stateSeq: 2 }, text: { append: '第二' } })
    expect(taskDelta(wire(delta))).toBeDefined()
  })

  it('checks each unchanged immutable row only once even when the driver returns a fresh array', () => {
    const encoder = v2()
    const rows = history(2000)
    const summary = { ...state(rows, 1).detail.summary, status: 'running' as const, runId: 'run-a' }
    encoder.encode(state(rows.slice(), 1, { summary, liveText: 'first', liveMessageId: 'live-a' }))
    let indexedReads = 0
    const copy = new Proxy(rows.slice(), {
      get(target, key, receiver) {
        if (typeof key === 'string' && /^\d+$/u.test(key)) indexedReads++
        return Reflect.get(target, key, receiver)
      },
    })
    const next = state(copy, 2, { summary, liveText: 'first second', liveMessageId: 'live-a' })
    expect(encoder.encode(next)).toMatchObject({ type: 'task-delta', text: { append: ' second' } })
    expect(indexedReads).toBeLessThanOrEqual(rows.length)
  })

  it('keeps bounded text deltas when the row table cannot fit, then sends a full state on a row edit', () => {
    const cache = new TaskDeltaCache({ maxEntries: 1, maxBytes: 4000, perEntryBytes: 4000 })
    const encoder = v2(cache)
    const rows = history(100)
    const summary = { ...state(rows, 1).detail.summary, status: 'running' as const, runId: 'run-a' }
    const running = (text: string, revision: number, messages = rows) =>
      state(messages, revision, { summary, liveText: text, liveMessageId: 'live-a' })
    expect(encoder.encode(running('first', 1)).type).toBe('task-state')
    expect(cache.bytes).toBeGreaterThan(0)
    expect(cache.bytes).toBeLessThan(4000)
    expect(encoder.encode(running('first second', 2))).toMatchObject({ type: 'task-delta', text: { append: ' second' } })
    const edited = [row(rows[0]!.id, 'changed'), ...rows.slice(1)]
    expect(encoder.encode(running('first second', 3, edited))).toMatchObject({ type: 'task-state', detail: { messages: edited } })
    expect(encoder.encode(running('first second third', 4, edited))).toMatchObject({ type: 'task-delta', text: { append: ' third' } })
  })

  it('accounts for the live message ID when an oversized row table leaves only a text baseline', () => {
    const cache = new TaskDeltaCache({ maxEntries: 2, maxBytes: 10_000, perEntryBytes: 4_000 })
    const encoder = v2(cache)
    const first = state(history(100), 1, { liveText: 'first', liveMessageId: 'a'.repeat(40_000) })
    first.detail.summary.status = 'running'
    first.detail.summary.runId = 'run-a'
    expect(encoder.encode(first).type).toBe('task-state')
    expect(cache.size).toBe(0)
  })

  it('never sends a message change to a delta-v1 reader', () => {
    const encoder = new TaskDeltaStream('subscription-a', new TaskDeltaCache())
    const rows = history(20)
    encoder.encode(state(rows, 1))
    const next = state([...rows, row('reply')], 2)
    expect(encoder.encode(next)).toEqual({ ...next, stream: { protocol: 'delta-v1', subscriptionId: 'subscription-a', stateSeq: 2 } })
  })

  it('starts again from a complete state once its baseline is cleared, as when a frame was left out', () => {
    const encoder = v2()
    const rows = history(20)
    encoder.encode(state(rows, 1))
    encoder.clear()
    expect(encoder.encode(state([...rows, row('reply')], 2))).toMatchObject({ type: 'task-state', stream: { stateSeq: 2 } })
    expect(encoder.encode(state([...rows, row('reply'), row('more')], 3))).toMatchObject({ type: 'task-messages', baseSeq: 2 })
  })

  it('builds every frame from the reader’s own projection: work readers rebuild the work view, without file bytes', () => {
    const work = v2(),
      all = v2()
    const rows = [...history(40), tool('edit-1', 'saved')]
    const project = (event: TaskStateEvent, view: (detail: TaskDetail) => TaskDetail) => ({ ...event, detail: view(event.detail) })
    const states = [
      state(rows, 1),
      state([...rows, tool('edit-2', 'saved', 'second-private-bytes')], 2),
      state([...rows.slice(0, 40), tool('edit-1', 'updated', 'third-private-bytes'), tool('edit-2', 'saved')], 3),
      state([...rows.slice(0, 40), tool('edit-1', 'updated', 'third-private-bytes')], 4, { plan: [{ content: 'a', status: 'completed' }] }),
    ]
    let workBase: TaskDetail | undefined, allBase: TaskDetail | undefined
    for (const event of states) {
      const workEvent = project(event, workTaskContent),
        allEvent = project(event, allTaskContent)
      const batch: TaskDeltaBatch = new Map()
      const workFrame = work.encode(workEvent, batch),
        allFrame = all.encode(allEvent, batch)
      expect(JSON.stringify(workFrame)).not.toMatch(/private-file-bytes|second-private-bytes|third-private-bytes/u)
      workBase = workFrame.type === 'task-messages' ? apply(workBase!, workFrame) : (workFrame as TaskStateEvent).detail
      allBase = allFrame.type === 'task-messages' ? apply(allBase!, allFrame) : (allFrame as TaskStateEvent).detail
      expect(wire(workBase)).toEqual(wire(workEvent.detail))
      expect(wire(allBase)).toEqual(wire(allEvent.detail))
    }
    expect(JSON.stringify(allBase)).toContain('third-private-bytes')
  })

  it('costs the changed row on the wire for a tool update in a long session', () => {
    const rows = [...history(2000), tool('running', 'started', 'x')]
    const updated = [...rows.slice(0, -1), tool('running', 'finished with a short result', 'x')]
    const before = state(rows, 1),
      after = state(updated, 2, { lastOutputAt: at })
    const v1 = new TaskDeltaStream('subscription-a', new TaskDeltaCache()),
      encoder = v2()
    v1.encode(before)
    encoder.encode(before)
    const fullBytes = Buffer.byteLength(JSON.stringify(v1.encode(after)))
    const frame = encoder.encode(after)
    const deltaBytes = Buffer.byteLength(JSON.stringify(frame))
    expect(frame.type).toBe('task-messages')
    expect(fullBytes).toBeGreaterThan(800_000)
    expect(deltaBytes).toBeLessThan(1_024)
  })
  it('counts all a baseline keeps against its budget, and keeps no message body, however large the tool results', () => {
    /** Characters reachable from `value` through objects, arrays, maps and strings: what a baseline holds on to. */
    const retained = (value: unknown, seen = new Set<unknown>()): number => {
      if (typeof value === 'string') return value.length
      if (!value || typeof value !== 'object' || seen.has(value)) return 0
      seen.add(value)
      let total = 0
      if (value instanceof Map) for (const [key, item] of value) total += retained(key, seen) + retained(item, seen)
      else for (const item of Object.values(value)) total += retained(item, seen)
      return total
    }
    const big = (id: string, fill: string) => tool(id, fill.repeat(2 * 1024 * 1024), 'x')
    // A mutable row too, as a projection may build one: hashed as it is, and still not kept.
    const mutable: Message = { id: 'mutable', role: 'tool', text: 'm'.repeat(1024 * 1024) }
    const rows = [...history(20), big('big-1', 'a'), big('big-2', 'b'), big('big-3', 'c'), mutable]
    const cache = new TaskDeltaCache()
    const encoder = v2(cache)
    const first = encoder.encode(state(rows, 1))
    expect(first.type).toBe('task-state')
    const baseline = cache.get('subscription-a')
    expect(baseline).toBeDefined()
    expect(retained(baseline)).toBeLessThanOrEqual(cache.bytes)
    expect(cache.bytes).toBeLessThan(64 * 1024)
    // Still exact: a changed large row is sent alone, and the frozen rows around it cost nothing.
    const updated = [...rows.slice(0, 21), big('big-2', 'B'), ...rows.slice(22)]
    const frame = encoder.encode(state(updated, 2))
    expect(frame.type).toBe('task-messages')
    const changes = (frame as TaskMessagesEvent).messages
    expect(changes.update.map(change => change.index)).toEqual([21])
    expect(changes.append).toEqual([])
    expect(wire(apply((first as TaskStateEvent).detail, frame as TaskMessagesEvent))).toEqual(wire(state(updated, 2).detail))
    // A mutable row changed in place is seen by its digest.
    const edited: Message = { ...mutable, text: 'n'.repeat(1024 * 1024) }
    const next = encoder.encode(state([...updated.slice(0, -1), edited], 3))
    expect((next as TaskMessagesEvent).messages.update.map(change => change.index)).toEqual([updated.length - 1])
    expect(retained(cache.get('subscription-a'))).toBeLessThanOrEqual(cache.bytes)
  })
})
