import { randomUUID } from 'node:crypto'
import { expect, it, vi } from 'vitest'
import type { HarnessPlugin } from '@latch-code/sdk'
import type { TestDevice } from '@latch-code/testkit'
import {
  HISTORY_TAIL_TURNS,
  taskMessages,
  type Message,
  type TaskDetail,
  type TaskStateEvent,
  type TaskDeltaEvent,
} from '@latch-code/protocol'
import { startTestHost } from './helpers/host.ts'
import { TaskDeltaStream } from '../src/task-delta.ts'
import { NativeReplay } from '../src/native-replay.ts'

function gate() {
  let release!: () => void
  const waiting = new Promise<void>(resolve => {
    release = resolve
  })
  return { waiting, release }
}

async function reader(device: TestDevice, sessionId?: string, header?: string, options?: Record<string, string>) {
  const controller = new AbortController()
  const query = new URLSearchParams(options)
  if (sessionId) query.set('sessionId', sessionId)
  const response = await device.request(`events${query.size ? `?${query}` : ''}`, {
    signal: controller.signal,
    ...(header ? { headers: { 'x-latch-state': header } } : {}),
  })
  expect(response.status).toBe(200)
  const stream = response.body!.getReader(),
    decoder = new TextDecoder()
  const frames: Array<Record<string, unknown>> = []
  /** Each frame's `data` exactly as written. */
  const raw: string[] = []
  let done = false
  const consume = (async () => {
    let pending = ''
    for (;;) {
      const next = await stream.read()
      if (next.done) return
      pending += decoder.decode(next.value, { stream: true })
      let end: number
      while ((end = pending.indexOf('\n\n')) >= 0) {
        const block = pending.slice(0, end)
        pending = pending.slice(end + 2)
        const data = block
          .split('\n')
          .find(line => line.startsWith('data: '))
          ?.slice(6)
        if (data) {
          raw.push(data)
          frames.push(JSON.parse(data) as Record<string, unknown>)
        }
      }
    }
  })()
    .catch(error => {
      if (!controller.signal.aborted) throw error
    })
    .finally(() => {
      done = true
    })
  return {
    frames,
    raw,
    get done() {
      return done
    },
    states: () =>
      frames.filter(frame => frame.type === 'task-state' || frame.type === 'task-delta') as unknown as Array<
        TaskStateEvent | TaskDeltaEvent
      >,
    async close() {
      controller.abort()
      await consume
    },
  }
}

it.each([0, 2_200_000])('sends complete history and scoped appends with %i extra history characters', async length => {
  const steps = [gate(), gate(), gate()]
  const provider: HarnessPlugin = {
    id: 'delta-fixture',
    name: 'Delta fixture',
    version: '1',
    description: '',
    activate(context) {
      context.registerProvider({
        id: 'delta-fixture',
        name: 'Delta fixture',
        model: 'fixture',
        async *stream() {
          await steps[0]!.waiting
          yield { type: 'text', text: '第一段🙂' }
          await steps[1]!.waiting
          yield { type: 'text', text: '\n第二段e\u0301' }
          await steps[2]!.waiting
          yield { type: 'finish', reason: 'stop' }
        },
      })
    },
  }
  const host = await startTestHost({ plugins: [provider] })
  const readers: Array<Awaited<ReturnType<typeof reader>>> = []
  try {
    const device = await host.enroll({ listener: 'unix' })
    const work = await host.enroll({ dataScope: 'work' })
    const history = 'x'.repeat(length)
    const detail = host.host.bridge.detail.bind(host.host.bridge)
    vi.spyOn(host.host.bridge, 'detail').mockImplementation(async id => {
      const current = await detail(id)
      return {
        ...current,
        messages: [
          { id: 'old', role: 'user', text: history },
          {
            id: 'edited-file',
            role: 'tool',
            toolName: 'write_file',
            text: 'file value',
            tool: { kind: 'edit', title: 'Edit', input: '{"path":"a","content":"private-file-bytes"}' },
          },
          ...current.messages,
        ],
      }
    })
    const { sessionId } = await device.json<{ sessionId: string }>('tasks', {
      method: 'POST',
      body: {
        requestId: randomUUID(),
        prompt: 'Stream',
        harnessId: 'standard',
        mode: 'chat',
        model: { providerId: 'delta-fixture', model: 'fixture' },
      },
    })
    const fullReader = await reader(device, sessionId, 'delta-v1')
    readers.push(fullReader)
    const limited = await reader(work, sessionId, 'delta-v1')
    readers.push(limited)
    const { frames } = fullReader
    steps[0]!.release()
    await expect.poll(() => frames.find(frame => frame.type === 'task-state')).toBeDefined()
    const full = frames.find(frame => frame.type === 'task-state')!
    expect((full as unknown as TaskStateEvent).detail.messages[0]?.text === history).toBe(true)
    expect(JSON.stringify(full)).toContain('private-file-bytes')
    await expect.poll(() => limited.states().length).toBeGreaterThan(0)
    expect(JSON.stringify(limited.states())).not.toContain('private-file-bytes')
    expect(full.stream).toMatchObject({ protocol: 'delta-v1', subscriptionId: expect.any(String), stateSeq: 1 })
    // The baseline can go out before or after the first chunk; either way the reader has the first text before the second.
    await expect.poll(() => frames.some(frame => JSON.stringify(frame).includes('第一段🙂'))).toBe(true)
    steps[1]!.release()
    const second = () => frames.find(frame => frame.type === 'task-delta' && JSON.stringify(frame).includes('第二段'))
    await expect.poll(second).toBeDefined()
    const delta = second()!
    expect(delta).toMatchObject({
      sessionId,
      baseSeq: expect.any(Number),
      text: { offset: Buffer.byteLength('第一段🙂'), append: '\n第二段e\u0301' },
    })
    expect(JSON.stringify(delta)).not.toContain('第一段')
    expect(delta.live).toMatchObject({ lastEventAt: expect.any(String), lastOutputAt: expect.any(String) })
    steps[2]!.release()
    await expect.poll(() => fullReader.states().at(-1)).toMatchObject({ type: 'task-state', detail: { summary: { status: 'idle' } } })
    await expect.poll(() => limited.states().at(-1)).toMatchObject({ type: 'task-state', detail: { summary: { status: 'idle' } } })
    expect(limited.states().some(frame => frame.type === 'task-delta' && frame.text.append.includes('第二段'))).toBe(true)
    expect(JSON.stringify(limited.states())).not.toContain('private-file-bytes')
  } finally {
    for (const step of steps) step.release()
    for (const stream of readers) await stream.close()
    await host.close()
  }
})

it('writes a stamped full frame as the shared state with the reader’s stamp last, byte for byte', async () => {
  const steps = [gate(), gate()]
  const provider: HarnessPlugin = {
    id: 'stamp-fixture',
    name: 'Stamp fixture',
    version: '1',
    description: '',
    activate(context) {
      context.registerProvider({
        id: 'stamp-fixture',
        name: 'Stamp fixture',
        model: 'fixture',
        async *stream() {
          await steps[0]!.waiting
          yield { type: 'text', text: 'first "quoted" \\ line\u2028🙂' }
          await steps[1]!.waiting
          yield { type: 'finish', reason: 'stop' }
        },
      })
    },
  }
  const host = await startTestHost({ plugins: [provider] })
  const readers: Array<Awaited<ReturnType<typeof reader>>> = []
  try {
    const device = await host.enroll({ listener: 'unix' })
    const { sessionId } = await device.json<{ sessionId: string }>('tasks', {
      method: 'POST',
      body: { requestId: randomUUID(), prompt: 'Stream', mode: 'chat', model: { providerId: 'stamp-fixture', model: 'fixture' } },
    })
    for (const header of ['delta-v1', 'delta-v1', undefined]) readers.push(await reader(device, sessionId, header))
    const [a, b, legacy] = readers as [(typeof readers)[number], (typeof readers)[number], (typeof readers)[number]]
    const stamped = (stream: typeof a) =>
      stream.raw.filter(data => (JSON.parse(data) as { type: string; stream?: unknown }).type === 'task-state')
    const check = (stream: typeof a) => {
      let compared = 0
      for (const data of stamped(stream)) {
        const value = JSON.parse(data) as TaskStateEvent
        expect(JSON.stringify(value)).toBe(data)
        expect(Object.keys(value).at(-1)).toBe('stream')
        // A reader's opening state carries the revision of the moment it opened, which the reader opened last may not share.
        const shared = stamped(legacy).find(other => (JSON.parse(other) as TaskStateEvent).revision === value.revision)
        if (shared === undefined) continue
        compared++
        expect(data).toBe(`${shared.slice(0, -1)},"stream":${JSON.stringify(value.stream)}}`)
      }
      expect(compared).toBeGreaterThan(0)
    }
    steps[0]!.release()
    await expect.poll(() => stamped(a).length + stamped(b).length).toBeGreaterThanOrEqual(2)
    steps[1]!.release()
    for (const stream of [a, b])
      await expect.poll(() => stream.states().at(-1)).toMatchObject({ type: 'task-state', detail: { summary: { status: 'idle' } } })
    await expect.poll(() => legacy.states().at(-1)).toMatchObject({ detail: { summary: { status: 'idle' } } })
    check(a)
    check(b)
    expect(stamped(a).at(-1)).not.toBe(stamped(b).at(-1))
  } finally {
    for (const step of steps) step.release()
    for (const stream of readers) await stream.close()
    await host.close()
  }
})

it('discards negotiated baselines on credential expiry and rotation, and starts renewed readers with new full acknowledgements', async () => {
  let clock = Date.now()
  const steps = Array.from({ length: 6 }, gate)
  const provider: HarnessPlugin = {
    id: 'rotating-delta',
    name: 'Rotating delta',
    version: '1',
    description: '',
    activate(context) {
      context.registerProvider({
        id: 'rotating-delta',
        name: 'Rotating delta',
        model: 'fixture',
        async *stream() {
          for (let index = 0; index < 5; index++) {
            await steps[index]!.waiting
            yield { type: 'text', text: `part-${index}` }
          }
          await steps[5]!.waiting
          yield { type: 'finish', reason: 'stop' }
        },
      })
    },
  }
  const host = await startTestHost({ now: () => clock, plugins: [provider] })
  const readers: Array<Awaited<ReturnType<typeof reader>>> = []
  const clear = vi.spyOn(TaskDeltaStream.prototype, 'clear')
  try {
    const owner = await host.enroll({ listener: 'unix' }),
      viewer = await host.enroll()
    const { sessionId } = await owner.json<{ sessionId: string }>('tasks', {
      method: 'POST',
      body: { requestId: randomUUID(), prompt: 'Stream', mode: 'chat', model: { providerId: 'rotating-delta', model: 'fixture' } },
    })
    const first = await reader(viewer, sessionId, 'delta-v1')
    readers.push(first)
    steps[0]!.release()
    await expect.poll(() => first.states().length).toBeGreaterThan(0)
    const expiredId = first.states()[0]!.stream!.subscriptionId
    clock += 25 * 3600_000
    steps[1]!.release()
    await expect.poll(() => first.done).toBe(true)
    expect(clear.mock.contexts.map(value => (value as TaskDeltaStream).subscriptionId)).toContain(expiredId)
    expect(JSON.stringify(first.frames)).not.toContain('part-1')
    await viewer.renew()
    const second = await reader(viewer, sessionId, 'delta-v1')
    readers.push(second)
    steps[2]!.release()
    await expect.poll(() => second.states().length).toBeGreaterThan(0)
    expect(second.states()[0]).toMatchObject({ type: 'task-state', stream: { stateSeq: 1 }, detail: { liveText: 'part-0part-1part-2' } })
    const rotatedId = second.states()[0]!.stream!.subscriptionId
    expect(rotatedId).not.toBe(expiredId)
    clock += 2 * 60_000
    await viewer.renew()
    const current = await reader(viewer, sessionId, 'delta-v1')
    readers.push(current)
    steps[3]!.release()
    await expect.poll(() => second.states().at(-1)?.type).toBe('task-delta')
    await expect.poll(() => current.states().length).toBeGreaterThan(0)
    expect(current.states()[0]).toMatchObject({ type: 'task-state', stream: { stateSeq: 1 } })
    expect(current.states()[0]!.stream!.subscriptionId).not.toBe(rotatedId)
    clock += 2 * 60_000
    steps[4]!.release()
    await expect.poll(() => second.done).toBe(true)
    expect(clear.mock.contexts.map(value => (value as TaskDeltaStream).subscriptionId)).toContain(rotatedId)
    expect(JSON.stringify(second.frames)).not.toContain('part-4')
    await expect.poll(() => current.states().at(-1)?.type).toBe('task-delta')
    expect(current.done).toBe(false)
  } finally {
    for (const step of steps) step.release()
    for (const stream of readers) await stream.close()
    await host.close()
    clear.mockRestore()
  }
})

it('keeps reader stamps private, clears scopes before omission, sends a new full baseline on widening and releases on close', async () => {
  const steps = Array.from({ length: 5 }, gate)
  const provider: HarnessPlugin = {
    id: 'private-delta',
    name: 'Private delta',
    version: '1',
    description: '',
    activate(context) {
      context.registerProvider({
        id: 'private-delta',
        name: 'Private delta',
        model: 'fixture',
        async *stream() {
          for (let index = 0; index < 4; index++) {
            await steps[index]!.waiting
            yield { type: 'text', text: `part-${index}🙂` }
          }
          await steps[4]!.waiting
          yield { type: 'finish', reason: 'stop' }
        },
      })
    },
  }
  const host = await startTestHost({ plugins: [provider] })
  const readers: Array<Awaited<ReturnType<typeof reader>>> = []
  const clear = vi.spyOn(TaskDeltaStream.prototype, 'clear')
  const published = vi.spyOn(NativeReplay.prototype, 'publish')
  try {
    const owner = await host.enroll({ listener: 'unix' }),
      viewer = await host.enroll({ listener: 'unix' }),
      narrow = await host.enroll({ listener: 'loopback-tcp' })
    const agent = await owner.json<{ id: string }>('custom-agents', {
      method: 'POST',
      body: {
        requestId: randomUUID(),
        name: 'Private fixture',
        harnessId: 'standard',
        mode: 'chat',
        model: { providerId: 'private-delta', model: 'fixture' },
        instructions: '',
        skills: [],
      },
    })
    const { sessionId } = await owner.json<{ sessionId: string }>('tasks', {
      method: 'POST',
      body: {
        requestId: randomUUID(),
        customAgentId: agent.id,
        prompt: 'Stream',
      },
    })
    for (const [device, selected, header] of [
      [viewer, sessionId, 'delta-v1'],
      [viewer, sessionId, 'delta-v1'],
      [viewer, sessionId, undefined],
      [narrow, undefined, 'delta-v1'],
    ] as const)
      readers.push(await reader(device, selected, header))
    const [a, b, legacy, hidden] = readers as [
      (typeof readers)[number],
      (typeof readers)[number],
      (typeof readers)[number],
      (typeof readers)[number],
    ]
    steps[0]!.release()
    for (const stream of [a, b, legacy]) await expect.poll(() => stream.states().length).toBeGreaterThan(0)
    const aId = a.states()[0]!.stream!.subscriptionId,
      bId = b.states()[0]!.stream!.subscriptionId
    expect(aId).not.toBe(bId)
    expect(legacy.states()[0]).not.toHaveProperty('stream')
    expect(JSON.stringify(hidden.frames)).not.toContain(sessionId)
    steps[1]!.release()
    // A reader may have been given the session as it stood before its first words, so the stamps are counted, not fixed.
    const second = (stream: (typeof readers)[number]) => {
      const last = stream.states().at(-1)
      return last?.type === 'task-delta' && last.text.append.includes('part-1')
    }
    for (const stream of [a, b]) await expect.poll(() => second(stream)).toBe(true)
    expect(a.states().at(-1)?.stream).toMatchObject({ subscriptionId: aId, stateSeq: a.states().length })
    expect(b.states().at(-1)?.stream).toMatchObject({ subscriptionId: bId, stateSeq: b.states().length })
    clear.mockClear()
    await owner.json(`devices/${viewer.id}`, { method: 'PATCH', body: { dataScope: 'work' } })
    const cleared = () => clear.mock.contexts.map(context => (context as TaskDeltaStream).subscriptionId)
    expect(cleared()).toEqual(expect.arrayContaining([aId, bId]))
    const count = a.states().length
    steps[2]!.release()
    await expect
      .poll(() => published.mock.calls.some(([event]) => event.type === 'task-state' && event.detail.liveText.includes('part-2')))
      .toBe(true)
    // A public heartbeat/refresh may follow, but no private ID, body or advancing subscription stamp is sent.
    expect(a.states()).toHaveLength(count)
    expect(JSON.stringify(hidden.frames)).not.toContain(sessionId)
    await owner.confirmedJson(`devices/${viewer.id}`, { method: 'PATCH', body: { dataScope: 'all' } })
    steps[3]!.release()
    await expect.poll(() => a.states().at(-1)?.type).toBe('task-state')
    expect(a.states().at(-1)?.stream).toMatchObject({ subscriptionId: aId, stateSeq: count + 1 })
    expect(a.states().at(-1)).toMatchObject({ detail: { liveText: 'part-0🙂part-1🙂part-2🙂part-3🙂' } })
    expect(legacy.states().every(event => event.type === 'task-state' && event.stream === undefined)).toBe(true)
    clear.mockClear()
    published.mockClear()
    const inaccessible = vi.spyOn(host.host.bridge, 'detail').mockRejectedValue(new Error('fixture temporarily unreadable'))
    try {
      await host.host.bridge.updateMeta(sessionId, { title: 'Unreadable fixture' })
      await expect.poll(() => published.mock.calls.some(([event]) => event.type === 'refresh')).toBe(true)
      expect(cleared()).toEqual(expect.arrayContaining([aId, bId]))
    } finally {
      inaccessible.mockRestore()
    }
    clear.mockClear()
    await a.close()
    await expect.poll(() => cleared()).toContain(aId)
  } finally {
    for (const step of steps) step.release()
    for (const stream of readers) await stream.close()
    await host.close()
    clear.mockRestore()
    published.mockRestore()
  }
})

it('reuses subagent steps only on the subscribed page of a reader that requested them, after scope projection', async () => {
  const host = await startTestHost()
  const readers: Array<Awaited<ReturnType<typeof reader>>> = []
  const bridge = host.host.bridge
  const detail = bridge.detail.bind(bridge)
  const spy = vi.spyOn(bridge, 'detail')
  try {
    const device = await host.enroll({ listener: 'unix' })
    const work = await host.enroll({ dataScope: 'work' })
    const { sessionId } = await bridge.createTask({ prompt: 'hello', mode: 'chat', requestId: randomUUID() })
    await expect.poll(async () => (await bridge.summary(sessionId)).status).toBe('idle')

    let changed = false
    const child = (id: string): Message => {
      const steps: Message[] = [{ id: `${id}-first`, role: 'assistant', text: 'ready' }]
      if (changed)
        steps.push({
          id: `${id}-edit`,
          role: 'tool',
          toolName: 'write_file',
          text: 'saved',
          tool: { kind: 'edit', title: 'Edit', input: '{"path":"a","content":"private-file-bytes"}' },
        })
      return { id, role: 'tool', text: '', subagent: { title: id, steps } }
    }
    const page = Array.from({ length: HISTORY_TAIL_TURNS }, (_, i): Message => ({ id: `turn-${i}`, role: 'user', text: 'next' }))
    spy.mockImplementation(async id => ({
      ...(await detail(id)),
      messages: [{ id: 'old', role: 'user', text: 'old' }, child('earlier'), ...page, child('current')],
    }))
    const subscribe = async (who: TestDevice, steps: boolean) => {
      const stream = await reader(who, sessionId, 'delta-v2', { history: 'tail', ...(steps ? { steps: '1' } : {}) })
      readers.push(stream)
      return stream
    }
    await subscribe(device, true)
    const legacy = await subscribe(device, false)
    const limited = await subscribe(work, true)
    await bridge.updateMeta(sessionId, { title: 'Baseline' })
    for (const stream of readers)
      await expect.poll(() => stream.states()[0]).toMatchObject({ type: 'task-state', detail: { history: { start: 2 } } })

    changed = true
    await bridge.updateMeta(sessionId, { title: 'Updated' })
    for (const stream of readers) {
      const changes = () => stream.frames.map(taskMessages).find(event => event?.messages.update.length === 2)
      await expect.poll(changes).toBeDefined()
      const [earlier, current] = changes()!.messages.update
      expect(earlier!.index).toBe(1)
      expect(earlier).not.toHaveProperty('steps')
      expect(earlier!.message.subagent!.steps.map(step => step.id)).toEqual(['earlier-first', 'earlier-edit'])
      expect(current!.index).toBe(page.length + 2)
      const ids = current!.message.subagent!.steps.map(step => step.id)
      if (stream === legacy) {
        expect(current).not.toHaveProperty('steps')
        expect(ids).toEqual(['current-first', 'current-edit'])
      } else {
        expect(current!.steps).toEqual({ from: 1, keep: 1, lastId: 'current-first' })
        expect(ids).toEqual(['current-edit'])
      }
      expect(stream.raw.some(frame => frame.includes('private-file-bytes'))).toBe(stream !== limited)
    }
  } finally {
    spy.mockRestore()
    for (const stream of readers) await stream.close()
    await host.close()
  }
})

it('sends delta-v2 readers only changed messages from their own projection, and other readers what they had', async () => {
  const steps = [gate(), gate(), gate()]
  const provider: HarnessPlugin = {
    id: 'messages-fixture',
    name: 'Messages fixture',
    version: '1',
    description: '',
    activate(context) {
      context.registerProvider({
        id: 'messages-fixture',
        name: 'Messages fixture',
        model: 'fixture',
        async *stream() {
          await steps[0]!.waiting
          yield { type: 'text', text: '第一段' }
          await steps[1]!.waiting
          yield { type: 'text', text: '第二段' }
          await steps[2]!.waiting
          yield { type: 'finish', reason: 'stop' }
        },
      })
    },
  }
  const host = await startTestHost({ plugins: [provider] })
  const readers: Array<Awaited<ReturnType<typeof reader>>> = []
  try {
    const device = await host.enroll({ listener: 'unix' })
    const work = await host.enroll({ dataScope: 'work' })
    const edit = (id: string, content: string): Message =>
      Object.freeze({
        id,
        role: 'tool',
        toolName: 'write_file',
        text: 'saved',
        tool: Object.freeze({ kind: 'edit', title: 'Edit', input: JSON.stringify({ path: 'a.txt', content }), output: 'saved' }),
      }) as Message
    const extra: Message[] = [
      Object.freeze({ id: 'old', role: 'user', text: 'x'.repeat(200_000) }) as Message,
      edit('edited-file', 'private-file-bytes'),
    ]
    const detail = host.host.bridge.detail.bind(host.host.bridge)
    vi.spyOn(host.host.bridge, 'detail').mockImplementation(async id => {
      const current = await detail(id)
      return { ...current, messages: [...extra, ...current.messages] }
    })
    const { sessionId } = await device.json<{ sessionId: string }>('tasks', {
      method: 'POST',
      body: {
        requestId: randomUUID(),
        prompt: 'Stream',
        harnessId: 'standard',
        mode: 'chat',
        model: { providerId: 'messages-fixture', model: 'fixture' },
      },
    })
    for (const [who, header] of [
      [device, 'delta-v2'],
      [work, 'delta-v2'],
      [device, 'delta-v1'],
      [device, undefined],
    ] as const)
      readers.push(await reader(who, sessionId, header))
    const [all, limited, v1, legacy] = readers as [
      (typeof readers)[number],
      (typeof readers)[number],
      (typeof readers)[number],
      (typeof readers)[number],
    ]
    steps[0]!.release()
    for (const stream of readers) await expect.poll(() => stream.states().length).toBeGreaterThan(0)
    extra.push(edit('second-edit', 'second-private-bytes'))
    steps[1]!.release()
    await expect.poll(() => all.frames.some(frame => frame.type === 'task-messages')).toBe(true)
    steps[2]!.release()
    const idle = (stream: (typeof readers)[number]) => () => {
      const last = stream.frames.filter(frame => ['task-state', 'task-delta', 'task-messages'].includes(String(frame.type))).at(-1)
      return (
        last
        && (last.type === 'task-state'
          ? (last as unknown as TaskStateEvent).detail.summary.status
          : (last as { set?: { summary?: { status?: string } } }).set?.summary?.status)
      )
    }
    for (const stream of readers) await expect.poll(idle(stream)).toBe('idle')

    // Each v2 reader's frames rebuild exactly what that device reads in full.
    const rebuild = (stream: (typeof readers)[number]): TaskDetail => {
      let state: TaskDetail | undefined
      let seq = 0
      for (const frame of stream.frames) {
        if (frame.type === 'task-state') {
          state = (frame as unknown as TaskStateEvent).detail
          seq = (frame as unknown as TaskStateEvent).stream!.stateSeq
        } else if (frame.type === 'task-messages') {
          const parsed = taskMessages(frame)!
          expect(parsed.baseSeq).toBe(seq)
          seq = parsed.stream.stateSeq
          const messages = state!.messages.slice(0, parsed.messages.keep)
          for (const { index, message } of parsed.messages.update) messages[index] = message
          messages.push(...parsed.messages.append)
          const rest = { ...state! } as Record<string, unknown>
          for (const key of parsed.unset) delete rest[key]
          state = { ...rest, ...parsed.set, messages } as TaskDetail
        } else if (frame.type === 'task-delta') {
          const delta = frame as unknown as TaskDeltaEvent
          expect(delta.baseSeq).toBe(seq)
          seq = delta.stream.stateSeq
          state = { ...state!, liveText: state!.liveText + delta.text.append }
        }
      }
      return state!
    }
    for (const [stream, who] of [
      [all, device],
      [limited, work],
    ] as const) {
      const read = await who.json<TaskDetail>(`tasks/${encodeURIComponent(sessionId)}`)
      const rebuilt = rebuild(stream)
      expect(JSON.parse(JSON.stringify(rebuilt.messages))).toEqual(read.messages)
      expect(rebuilt.summary.status).toBe('idle')
      expect(stream.frames.filter(frame => frame.type === 'task-messages').length).toBeGreaterThan(0)
    }
    expect(all.raw.some(data => data.includes('"type":"task-messages"') && data.includes('second-private-bytes'))).toBe(true)
    expect(limited.raw.join('\n')).not.toMatch(/private-file-bytes|second-private-bytes/u)
    // Changed messages only: the long first message went out once, in the baseline.
    expect(all.raw.filter(data => data.includes('x'.repeat(200_000)))).toHaveLength(1)
    expect(all.states()[0]!.stream).toMatchObject({ protocol: 'delta-v2', stateSeq: 1 })
    // A v1 reader and an unnegotiated one get exactly today's frames.
    expect(v1.frames.some(frame => frame.type === 'task-messages')).toBe(false)
    expect(v1.states().every(frame => frame.stream?.protocol === 'delta-v1')).toBe(true)
    expect(legacy.frames.some(frame => frame.type === 'task-messages' || frame.type === 'task-delta')).toBe(false)
    expect(legacy.states().every(frame => frame.type === 'task-state' && frame.stream === undefined)).toBe(true)
  } finally {
    for (const step of steps) step.release()
    for (const stream of readers) await stream.close()
    await host.close()
  }
})
