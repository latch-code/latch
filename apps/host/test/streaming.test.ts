import { generateKeyPairSync, randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AppSnapshot, ChangeEvent, TaskDetail, TaskStateEvent } from '@latch-code/protocol'
import type { Bridge, ModelProvider, ToolDefinition } from '@latch-code/sdk'
import { createRuntime } from '@latch-code/core'
import type { TestDevice } from '@latch-code/testkit'
import { createOfflineTicket } from '../src/auth.ts'
import { HarnessHub } from '../src/hub.ts'
import { HostRelayController } from '../src/relay/controller.ts'
import { NativePush } from '../src/native-push.ts'
import { NativeReplay } from '../src/native-replay.ts'
import { HostNotificationHub } from '../src/notifications.ts'
import type { TrafficSummary } from '../src/traffic.ts'
import { startTestHost, type TestHost, type TestHostOptions } from './helpers/host.ts'

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})
function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>(done => {
    resolve = done
  })
  return { promise, resolve }
}
async function directory() {
  const root = await mkdtemp(join(tmpdir(), 'latch-stream-'))
  cleanups.push(() => rm(root, { recursive: true, force: true }))
  return join(root, 'data')
}

/**
 * Enrolls the desktop app with an offline code: fixtures that report running external (L3) sessions block local
 * confirmation, and only host.sock takes offline codes.
 */
async function testHost(options: TestHostOptions & { dataDir: string }): Promise<{ t: TestHost; device: TestDevice }> {
  const { code } = await createOfflineTicket(join(options.dataDir, 'auth'))
  const t = await startTestHost(options)
  cleanups.push(() => t.close())
  return { t, device: await t.enroll({ listener: 'unix', offlineCode: code }) }
}

async function events(device: TestDevice, query: string) {
  const controller = new AbortController()
  const response = await device.request(`events${query}`, { signal: controller.signal })
  expect(response.status).toBe(200)
  const reader = response.body!.getReader()
  const received: Array<ChangeEvent | TaskStateEvent> = []
  const consume = (async () => {
    const decoder = new TextDecoder()
    let buffer = ''
    while (true) {
      const next = await reader.read()
      if (next.done) return
      buffer += decoder.decode(next.value, { stream: true })
      let separator: number
      while ((separator = buffer.indexOf('\n\n')) >= 0) {
        const block = buffer.slice(0, separator)
        buffer = buffer.slice(separator + 2)
        const data = block
          .split('\n')
          .find(line => line.startsWith('data: '))
          ?.slice(6)
        if (data) received.push(JSON.parse(data) as ChangeEvent | TaskStateEvent)
      }
    }
  })().catch(error => {
    if (!controller.signal.aborted) throw error
  })
  cleanups.push(async () => {
    controller.abort()
    await consume
  })
  return received
}

describe('streamed task state', () => {
  it('does not send an older batch to a subscriber that joins while an external Bridge detail is pending', async () => {
    const dataDir = await directory()
    const entered = deferred()
    const release = deferred()
    let blockNext = true
    let notify: (sessionId?: string) => void = () => {}
    const current: TaskDetail = {
      summary: { harnessId: 'standard', id: 'slow-session', title: 'Slow fixture', status: 'running', updatedAt: '2026-01-01' },
      messages: [],
      approvals: [],
      liveText: 'old',
      cursor: 1,
    }
    const other: TaskDetail = { ...structuredClone(current), summary: { ...current.summary, id: 'other-session' }, liveText: '' }
    const bridge: Bridge = {
      async start() {},
      async close() {},
      async listTasks() {
        return [structuredClone(current.summary), structuredClone(other.summary)]
      },
      async detail(sessionId) {
        if (sessionId === other.summary.id) return structuredClone(other)
        const captured = structuredClone(current)
        if (blockNext) {
          blockNext = false
          entered.resolve()
          await release.promise
        }
        return captured
      },
      async createTask() {
        throw new Error('Unused fixture operation')
      },
      async prompt() {},
      async cancel() {},
      approvals() {
        return []
      },
      async decide() {
        return false
      },
      subscribe(listener) {
        notify = listener
        return () => {
          notify = () => {}
        }
      },
    }
    const { device } = await testHost({
      dataDir,
      demo: false,
      harnessId: 'slow',
      plugins: [
        {
          id: 'slow-driver',
          name: 'Slow fixture',
          version: '1',
          description: 'Legacy async Bridge fixture',
          activate(ctx) {
            ctx.registerHarness({ id: 'slow', name: 'Slow', version: '1', create: () => bridge })
          },
        },
      ],
    })
    cleanups.push(async () => {
      release.resolve()
    })
    notify(current.summary.id)
    await entered.promise
    // The selected reader must receive the new state and the other session's list hint in this same batch,
    // even when the first frame alone exceeds the stream's normal backlog limit.
    current.liveText = 'x'.repeat(384 * 1024)
    current.cursor++
    notify(current.summary.id)
    notify(other.summary.id)
    const received = await events(device, `?sessionId=${current.summary.id}`)
    await vi.waitFor(() => expect(received.length).toBe(1))
    const initialRevision = received[0].revision
    release.resolve()
    await vi.waitFor(() =>
      expect(received.some(event => event.type === 'tasks-invalidated' && event.sessionId === other.summary.id)).toBe(true),
    )
    expect(received.some(event => event.type === 'task-state' && event.detail.liveText === current.liveText)).toBe(true)
    expect(received.every(event => event.revision >= initialRevision)).toBe(true)
    expect(received.some(event => event.type === 'task-state' && event.detail.liveText === 'old')).toBe(false)
    // Different event types in one pending batch legitimately share a revision.
    expect(received.filter(event => event.revision === initialRevision).map(event => event.type)).toEqual([
      'refresh',
      'task-state',
      'tasks-invalidated',
    ])
  })

  it('falls back to a single refresh per batch when sessions cannot be read', async () => {
    const dataDir = await directory()
    let notify: (sessionId?: string) => void = () => {}
    const bridge: Bridge = {
      async start() {},
      async close() {},
      async listTasks() {
        return ['gone-1', 'gone-2'].map(id => ({ id, title: id, status: 'idle' as const, updatedAt: '2026-01-01' }))
      },
      async detail() {
        throw new Error('Session data unavailable')
      },
      async createTask() {
        throw new Error('Unused fixture operation')
      },
      async prompt() {},
      async cancel() {},
      approvals() {
        return []
      },
      async decide() {
        return false
      },
      subscribe(listener) {
        notify = listener
        return () => {
          notify = () => {}
        }
      },
    }
    const { device } = await testHost({
      dataDir,
      demo: false,
      harnessId: 'unreadable',
      plugins: [
        {
          id: 'unreadable-driver',
          name: 'Unreadable fixture',
          version: '1',
          description: 'Bridge whose details fail',
          activate(ctx) {
            ctx.registerHarness({ id: 'unreadable', name: 'Unreadable', version: '1', create: () => bridge })
          },
        },
      ],
    })
    await delay(100)
    const received = await events(device, '?sessionId=gone-1')
    await vi.waitFor(() => expect(received).toHaveLength(1))
    notify('gone-1')
    notify('gone-2')
    await vi.waitFor(() => expect(received).toHaveLength(2))
    await delay(100)
    expect(received.map(event => event.type)).toEqual(['refresh', 'refresh'])
  })

  it.each(['backpressure', 'authorization-lost', 'host-stopping'] as const)('closes an undrained large frame on %s', async reason => {
    const { t, device } = await testHost({ dataDir: await directory() })
    const viewer = await t.enroll({ listener: 'unix' })
    const bridge = t.host.bridge
    const { sessionId } = await bridge.createTask({ prompt: 'hello', mode: 'chat', requestId: randomUUID() })
    await expect.poll(async () => (await bridge.summary(sessionId)).status).toBe('idle')

    const detail = bridge.detail.bind(bridge)
    const text = 'x'.repeat(4 * 1024 * 1024)
    const large = vi.spyOn(bridge, 'detail').mockImplementation(async id => ({
      ...(await detail(id)),
      messages: [{ id: 'large', role: 'assistant', text }],
    }))
    const controller = new AbortController()
    try {
      const response = await viewer.request(`events?sessionId=${sessionId}`, { signal: controller.signal })
      expect(response.status).toBe(200)
      // Leave the response body unread. Observe writes from a separate request so the stalled peer never drains.
      const traffic = async () => (await device.json<TrafficSummary>('traffic')).connections[0]
      await bridge.updateMeta(sessionId, { title: 'First state' })
      await expect.poll(async () => (await traffic())?.bytes ?? 0).toBeGreaterThan(text.length)
      if (reason === 'host-stopping') {
        // The final notice must follow the intact current frame, even if shutdown starts mid-write.
        const [, body] = await Promise.all([t.host.close(), response.text()])
        const frames = body
          .trimEnd()
          .split('\n\n')
          .map(block => JSON.parse(block.split('\ndata: ')[1]!))
        expect(frames.at(-2)).toMatchObject({ type: 'task-state', detail: { messages: [{ id: 'large' }] } })
        expect(frames.at(-1)).toMatchObject({ type: 'host-state', state: 'stopping' })
        return
      }
      await bridge.updateMeta(sessionId, { title: 'Next state' })
      if (reason === 'authorization-lost') {
        await device.json(`devices/${viewer.id}`, { method: 'PATCH', body: { dataScope: 'work' } })
        // Permission to view remains, but no more of the old projection may be pumped on drain.
        const body = await response.text()
        expect(body.length).toBeLessThan(text.length)
      }
      await expect.poll(async () => (await traffic())?.closeReason, { timeout: 5_000 }).toBe(reason)
      const closed = await traffic()
      expect(closed?.closedAt).toBeDefined()
      expect(closed?.maxFrameBytes).toBeGreaterThan(text.length)
      expect(closed?.drainWaits).toBeGreaterThan(0)
      expect(closed?.pendingBytesAtClose).toBeGreaterThan(0)
      if (reason === 'backpressure') expect(closed?.stallMsAtClose).toBeGreaterThanOrEqual(2_000)
    } finally {
      controller.abort()
      large.mockRestore()
    }
  })

  it.each([
    { sizeKiB: 600, slowReads: 0 },
    { sizeKiB: 4096, slowReads: 4 },
  ])('keeps a draining $sizeKiB KiB session stream connected through a follow-up update', async ({ sizeKiB, slowReads }) => {
    const { t, device } = await testHost({ dataDir: await directory() })
    const bridge = t.host.bridge
    const { sessionId } = await bridge.createTask({ prompt: 'hello', mode: 'chat', requestId: randomUUID() })
    await expect.poll(async () => (await bridge.summary(sessionId)).status).toBe('idle')

    const detail = bridge.detail.bind(bridge)
    const largeText = 'x'.repeat(sizeKiB * 1024)
    let mode: 'large' | 'follow' = 'large'
    const spy = vi.spyOn(bridge, 'detail').mockImplementation(async id => ({
      ...(await detail(id)),
      messages: [
        {
          id: 'msg-1',
          role: 'assistant',
          text: mode === 'large' ? largeText : largeText + '-done',
        },
      ],
    }))
    const controller = new AbortController()
    try {
      const response = await device.request(`events?sessionId=${sessionId}&activity=1&history=tail`, {
        signal: controller.signal,
        headers: { 'x-latch-state': 'delta-v2' },
      })
      expect(response.status).toBe(200)
      const reader = response.body!.getReader()
      // Drain the initial refresh frame.
      const firstChunk = await reader.read()
      expect(firstChunk.done).toBe(false)

      // Even a paged stream retains the full current turn.
      await bridge.updateMeta(sessionId, { title: 'Large baseline' })
      const traffic = async () => (await device.json<TrafficSummary>('traffic')).connections[0]
      await expect.poll(async () => (await traffic())?.bytes ?? 0).toBeGreaterThan(largeText.length)

      // A slow consumer reads regularly but can take >400 ms per 256 KiB. The unqueued frame tail must
      // not shorten the socket drain deadline while a second update waits behind the first.
      const decoder = new TextDecoder()
      let transcript = decoder.decode(firstChunk.value, { stream: true })
      const readAtLeast = async (minimum: number) => {
        let read = 0
        while (read < minimum) {
          const step = await reader.read()
          if (step.done) throw new Error('session stream closed during an update')
          read += step.value.byteLength
          transcript += decoder.decode(step.value, { stream: true })
        }
      }
      await readAtLeast(64 * 1024)
      mode = 'follow'
      await bridge.updateMeta(sessionId, { title: 'Follow-up while draining' })
      for (let index = 0; index < slowReads; index++) {
        await delay(270)
        await readAtLeast(16 * 1024)
      }
      while (!transcript.includes('-done')) await readAtLeast(1)
      expect(transcript).toContain('Follow-up while draining')
      const connection = await traffic()
      expect(connection?.closedAt).toBeUndefined()
      if (slowReads) expect(connection?.drainWaits).toBeGreaterThan(0)
      await reader.cancel()
      await expect.poll(async () => (await traffic())?.closeReason).toBe('peer-closed')
    } finally {
      controller.abort()
      spy.mockRestore()
    }
  })

  it('keeps a paced delta-v2 stream connected across multi-MB subagent bursts while coalescing intermediate updates', async () => {
    const { t, device } = await testHost({ dataDir: await directory() })
    const bridge = t.host.bridge
    const { sessionId } = await bridge.createTask({ prompt: 'hello', mode: 'chat', requestId: randomUUID() })
    await expect.poll(async () => (await bridge.summary(sessionId)).status).toBe('idle')

    const detail = bridge.detail.bind(bridge)
    const stepBody = 'B'.repeat(12_000)
    let stepCount = 100
    const makeSteps = (count: number) =>
      Array.from({ length: count }, (_, idx) => ({
        id: `step-${idx}`,
        role: 'tool' as const,
        toolName: 'Bash',
        state: 'completed' as const,
        text: stepBody,
        tool: { kind: 'execute' as const, title: `step ${idx}`, output: stepBody },
      }))
    const spy = vi.spyOn(bridge, 'detail').mockImplementation(async id => ({
      ...(await detail(id)),
      messages: [
        {
          id: 'sub-large',
          role: 'tool',
          toolName: 'subagent',
          state: 'running',
          text: '',
          subagent: {
            title: 'general-purpose',
            status: 'running',
            async: true,
            steps: makeSteps(stepCount),
          },
        },
      ],
    }))
    const controller = new AbortController()
    try {
      const response = await device.request(`events?sessionId=${sessionId}`, {
        signal: controller.signal,
        headers: { 'x-latch-state': 'delta-v2' },
      })
      expect(response.status).toBe(200)
      const reader = response.body!.getReader()
      const decoder = new TextDecoder()
      let receivedFinal = false
      let bytesSincePause = 0
      const consume = (async () => {
        let tail = ''
        while (!receivedFinal) {
          if (bytesSincePause >= 512 * 1024) {
            bytesSincePause = 0
            await delay(45)
          }
          const next = await reader.read()
          if (next.done) return
          bytesSincePause += next.value.byteLength
          const text = decoder.decode(next.value, { stream: true })
          tail = (tail + text).slice(-200_000)
          if (tail.includes('step-111')) receivedFinal = true
        }
      })()

      // Trigger baseline ~2.4 MB subagent frame, then a rapid 12-step burst while the reader drains slowly.
      await bridge.updateMeta(sessionId, { title: 'Step 100' })
      for (let nextStep = 101; nextStep <= 112; nextStep++) {
        stepCount = nextStep
        await bridge.updateMeta(sessionId, { title: `Step ${nextStep}` })
        await delay(35)
      }
      await vi.waitFor(() => expect(receivedFinal).toBe(true), { timeout: 10_000 })
      await consume
      const conn = (await device.json<TrafficSummary>('traffic')).connections[0]
      expect(conn?.closedAt).toBeUndefined()
      // Backpressure coalescing skips redundant intermediate multi-MB frames instead of writing all 13 updates.
      expect(conn!.frames).toBeLessThan(12)
    } finally {
      controller.abort()
      spy.mockRestore()
    }
  })

  it('coalesces a 1000-token flood, targets only the selected session, and delivers the final authoritative message with the same ID', async () => {
    const dataDir = await directory()
    const start = deferred()
    const finish = deferred()
    const provider: ModelProvider = {
      id: 'flood',
      name: 'Flood fixture',
      model: 'fixture',
      async *stream({ signal }) {
        await start.promise
        for (let batch = 0; batch < 20; batch++) {
          for (let token = 0; token < 50; token++) yield { type: 'text', text: '字' }
          await delay(5, undefined, { signal })
        }
        await finish.promise
        yield { type: 'finish', reason: 'stop' }
      },
    }
    const { t, device } = await testHost({
      dataDir,
      demo: false,
      providerId: 'flood',
      plugins: [
        {
          id: 'flood',
          name: 'Flood fixture',
          version: '1',
          description: 'Deterministic transport fixture',
          activate(ctx) {
            ctx.registerProvider(provider)
          },
        },
      ],
    })
    cleanups.push(async () => {
      start.resolve()
      finish.resolve()
    })
    const { sessionId } = await device.json<{ sessionId: string }>('tasks', {
      method: 'POST',
      body: { prompt: 'flood', requestId: randomUUID() },
    })
    const selected = await events(device, `?sessionId=${sessionId}`)
    const other = await events(device, '?sessionId=another-session')
    start.resolve()
    await vi.waitFor(() => expect(selected.some(event => event.type === 'task-state' && event.detail.liveText.length === 1000)).toBe(true))
    const streaming = selected.filter((event): event is TaskStateEvent => event.type === 'task-state')
    expect(streaming.length).toBeGreaterThan(0)
    expect(streaming.length).toBeLessThanOrEqual(12)
    expect(
      streaming.every(event => event.sessionId === sessionId && ['tracking', 'model'].includes(event.detail.activity?.phase ?? '')),
    ).toBe(true)
    expect(other.filter(event => event.type === 'task-state')).toHaveLength(0)
    // Starting a turn changes the list row a few times, and how many of those the other stream sees depends on when it
    // subscribed. The flood itself must add none: nothing after the first streamed text reaches another session's stream.
    const firstText = streaming.find(event => event.detail.liveText.length > 0)!
    expect(other.filter(event => event.type === 'tasks-invalidated' && event.revision > firstText.revision)).toHaveLength(0)
    const lastLive = streaming.at(-1)!
    expect(lastLive.detail.liveMessageId).toBeTruthy()
    finish.resolve()
    await vi.waitFor(() => expect(selected.some(event => event.type === 'task-state' && event.detail.summary.status === 'idle')).toBe(true))
    const states = selected.filter((event): event is TaskStateEvent => event.type === 'task-state')
    expect(states.map(event => event.revision)).toEqual([...states.map(event => event.revision)].sort((a, b) => a - b))
    const settled = states.at(-1)!
    expect(settled.detail.liveText).toBe('')
    expect(settled.detail.activity).toBeUndefined()
    expect(settled.detail.messages.at(-1)).toMatchObject({ id: lastLive.detail.liveMessageId, text: '字'.repeat(1000), state: 'completed' })
    const current = await device.json<TaskDetail>(`tasks/${sessionId}`)
    expect(current.sync?.instanceId).toBe(t.host.instanceId)
    expect(current.sync!.revision).toBeGreaterThanOrEqual(settled.revision)
  })

  it('keeps relay reconciliation off the per-chunk path while a selected stream still receives the reply', async () => {
    const dataDir = await directory()
    const provider: ModelProvider = {
      id: 'chunks',
      name: 'Chunk fixture',
      model: 'fixture',
      async *stream({ signal }) {
        for (let token = 0; token < 400; token++) {
          yield { type: 'text', text: '字' }
          if (token % 20 === 19) await delay(2, undefined, { signal })
        }
        yield { type: 'finish', reason: 'stop' }
      },
    }
    const reconcile = vi.spyOn(HostRelayController.prototype, 'reconcile')
    const { device } = await testHost({
      dataDir,
      demo: false,
      providerId: 'chunks',
      native: { host: '127.0.0.1', port: 0 },
      officialRelays: [],
      plugins: [
        {
          id: 'chunks',
          name: 'Chunk fixture',
          version: '1',
          description: 'Deterministic transport fixture',
          activate(ctx) {
            ctx.registerProvider(provider)
          },
        },
      ],
    })
    cleanups.push(async () => reconcile.mockRestore())
    const before = reconcile.mock.calls.length
    const { sessionId } = await device.json<{ sessionId: string }>('tasks', {
      method: 'POST',
      body: { prompt: 'chunks', requestId: randomUUID() },
    })
    const selected = await events(device, `?sessionId=${sessionId}`)
    await vi.waitFor(() => expect(selected.some(event => event.type === 'task-state' && event.detail.summary.status === 'idle')).toBe(true))
    expect(selected.findLast(event => event.type === 'task-state')).toMatchObject({
      detail: { messages: expect.arrayContaining([expect.objectContaining({ text: '字'.repeat(400) })]) },
    })
    // Each of the 400 chunks notified the Host; only its once-a-second interval and changes without a session reconcile.
    expect(reconcile.mock.calls.length - before).toBeLessThan(40)
  })

  it('stamps snapshots and streamed task states with the Host clock, which also times the runs', async () => {
    const dataDir = await directory()
    const T0 = Date.parse('2026-10-24T06:00:00.000Z')
    let time = T0
    const finish = deferred()
    // The reply waits for the subscription: the run starts before POST /tasks answers (the Host records the session's
    // project after the driver created it), so an unguarded first chunk can stream before anyone listens.
    const subscribed = deferred()
    const provider: ModelProvider = {
      id: 'clocked',
      name: 'Clocked fixture',
      model: 'clocked',
      async *stream({ signal }) {
        await subscribed.promise
        time += 2000
        yield { type: 'text', text: '一' }
        await finish.promise
        signal.throwIfAborted()
        yield { type: 'finish', reason: 'stop' }
      },
    }
    const { device } = await testHost({
      dataDir,
      demo: false,
      providerId: 'clocked',
      clock: () => time,
      plugins: [
        {
          id: 'clocked',
          name: 'Clocked fixture',
          version: '1',
          description: 'Deterministic clock fixture',
          activate(ctx) {
            ctx.registerProvider(provider)
          },
        },
      ],
    })
    cleanups.push(async () => {
      subscribed.resolve()
      finish.resolve()
    })
    expect((await device.json<{ hostTime?: string }>('snapshot')).hostTime).toBe(new Date(T0).toISOString())
    const { sessionId } = await device.json<{ sessionId: string }>('tasks', {
      method: 'POST',
      body: { prompt: 'clock', requestId: randomUUID() },
    })
    const received = await events(device, `?sessionId=${sessionId}`)
    subscribed.resolve()
    await vi.waitFor(() => expect(received.some(event => event.type === 'task-state' && event.detail.liveText === '一')).toBe(true))
    const live = received.findLast((event): event is TaskStateEvent => event.type === 'task-state' && event.detail.liveText === '一')!
    expect(live.hostTime).toBe(new Date(T0 + 2000).toISOString())
    expect(live.detail.sync?.hostTime).toBe(live.hostTime)
    expect(live.detail).toMatchObject({ runStartedAt: new Date(T0).toISOString(), lastOutputAt: new Date(T0 + 2000).toISOString() })
    // A plain detail request carries no time, so two devices reading the same state get the same body.
    expect((await device.json<TaskDetail>(`tasks/${sessionId}`)).sync).not.toHaveProperty('hostTime')
    finish.resolve()
  })

  it('only gives a full session list a reading watermark from before the asynchronous read', async () => {
    const dataDir = await directory()
    let time = Date.parse('2026-10-24T06:00:00.000Z')
    const { device } = await testHost({ dataDir, clock: () => time })
    const original = HarnessHub.prototype.listTasksProven
    const list = vi.spyOn(HarnessHub.prototype, 'listTasksProven').mockImplementation(async function (this: HarnessHub, scope) {
      const result = await original.call(this, scope)
      time += 1_000
      return result
    })
    try {
      const snapshot = await device.json<AppSnapshot>('snapshot')
      expect(snapshot.tasksComplete).toBe(true)
      expect(snapshot.tasksAsOf).toBeDefined()
      expect(Date.parse(snapshot.hostTime!) - Date.parse(snapshot.tasksAsOf!)).toBeGreaterThanOrEqual(1_000)
      list.mockImplementation(async function (this: HarnessHub, scope) {
        return { ...(await original.call(this, scope)), complete: false }
      })
      const partial = await device.json<AppSnapshot>('snapshot')
      expect(partial.hostTime).toBeDefined()
      expect(partial).not.toHaveProperty('tasksComplete')
      expect(partial).not.toHaveProperty('tasksAsOf')
    } finally {
      list.mockRestore()
    }
  })

  it.each([
    { change: 'revocation', request: { method: 'DELETE' }, status: 401, error: 'device-revoked' },
    {
      change: 'a narrower data scope',
      request: { method: 'PATCH', body: { dataScope: 'files' } },
      status: 403,
      error: 'device-scope-changed',
    },
    {
      change: 'loss of the run scope',
      request: { method: 'PATCH', body: { scopes: ['view'] } },
      status: 403,
      error: 'device-scope-changed',
    },
  ])('refuses a snapshot after $change during notification reconciliation', async ({ request, status, error }) => {
    const { t, device: owner } = await testHost({ dataDir: await directory() })
    const reader = await t.enroll({ listener: 'unix', scopes: ['view', 'run'], dataScope: 'all' })
    const entered = deferred()
    const release = deferred()
    const waiting = {
      id: 'notification-fixture',
      harnessId: 'standard',
      title: 'Private fixture title',
      status: 'waiting-approval',
      updatedAt: '2026-10-24T06:00:00.000Z',
      agentPrivate: true,
    } as const
    const originalList = HarnessHub.prototype.listTasksProven
    const list = vi.spyOn(HarnessHub.prototype, 'listTasksProven').mockImplementationOnce(async function (this: HarnessHub, scope) {
      const result = await originalList.call(this, scope)
      return { ...result, tasks: [...result.tasks, waiting] }
    })
    const originalDetail = HarnessHub.prototype.detail
    const detail = vi.spyOn(HarnessHub.prototype, 'detail').mockImplementation(async function (this: HarnessHub, id) {
      if (id !== waiting.id) return originalDetail.call(this, id)
      // The apparent pending approval isn't in approvals(), so notification reconciliation consults its detail.
      entered.resolve()
      await release.promise
      return { summary: waiting, messages: [], approvals: [], cursor: 1, liveText: '' }
    })
    const pending = reader.request('snapshot')
    try {
      await Promise.race([
        entered.promise,
        pending.then(() => {
          throw new Error('Snapshot finished before notification reconciliation')
        }),
      ])
      await owner.json(`devices/${reader.id}`, request)
      release.resolve()
      const response = await pending
      expect(response.status).toBe(status)
      const body: unknown = await response.json()
      expect(body).toMatchObject({ error })
      expect(body).not.toHaveProperty('tasks')
      expect(body).not.toHaveProperty('tasksAsOf')
    } finally {
      release.resolve()
      await pending.catch(() => undefined)
      detail.mockRestore()
      list.mockRestore()
    }
  })

  it('reports queued, approval, executing and cancelling phases without claiming a cancelled tool has finished early', async () => {
    const dataDir = await directory()
    const entered = deferred()
    const cleanup = deferred()
    const provider: ModelProvider = {
      id: 'fixture',
      name: 'Fixture',
      model: 'fixture',
      async *stream() {
        yield { type: 'tool-call', call: { id: 'first', name: 'write', arguments: {} } }
        yield { type: 'tool-call', call: { id: 'second', name: 'write', arguments: {} } }
        yield { type: 'finish', reason: 'tool-calls' }
      },
    }
    const tool: ToolDefinition = {
      name: 'write',
      description: 'Fixture',
      parameters: {},
      requiresApproval: true,
      async execute(_args, { signal }) {
        entered.resolve()
        await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }))
        await cleanup.promise
        signal.throwIfAborted()
        return { text: 'unreachable' }
      },
    }
    const bridge = createRuntime({
      dataDir,
      workspaceRoot: dataDir,
      providerId: 'fixture',
      registry: { acquire: () => ({ provider, tools: [tool], release() {} }) },
    })
    cleanups.push(async () => {
      cleanup.resolve()
      await bridge.close()
    })
    const { sessionId } = await bridge.createTask({ prompt: 'write', requestId: 'states' })
    await vi.waitFor(async () => expect((await bridge.detail(sessionId)).summary.status).toBe('waiting-approval'))
    const approval = await bridge.detail(sessionId)
    expect(approval.activity).toEqual({ phase: 'approval', toolName: 'write', since: expect.any(String) })
    expect(approval.messages.filter(message => message.role === 'tool').map(message => message.state)).toEqual([
      'awaiting-approval',
      'queued',
    ])
    expect(approval.approvals[0].toolCallId).toBe('first')
    await bridge.decide(approval.approvals[0].id, 'allow')
    await entered.promise
    expect((await bridge.detail(sessionId)).activity?.phase).toBe('tool')
    const cancellation = bridge.cancel(sessionId)
    await vi.waitFor(async () => expect((await bridge.detail(sessionId)).activity?.phase).toBe('cancelling'))
    expect((await bridge.detail(sessionId)).summary.status).toBe('running')
    cleanup.resolve()
    await cancellation
    const cancelled = await bridge.detail(sessionId)
    expect(cancelled.activity).toBeUndefined()
    expect(cancelled.summary.status).toBe('cancelled')
    expect(cancelled.messages.filter(message => message.role === 'tool').map(message => message.state)).toEqual(['cancelled', 'cancelled'])
  })

  it('uses the O(1) summary fast path for unwatched background sessions without invoking detail() or spamming other sessions', async () => {
    const dataDir = await directory()
    await mkdir(join(dataDir, 'identity'), { recursive: true, mode: 0o700 })
    const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
    await writeFile(
      join(dataDir, 'identity', 'apns.json'),
      JSON.stringify({
        environment: 'sandbox',
        teamId: 'ABCDEFGHIJ',
        keyId: '1234567890',
        privateKey: privateKey.export({ type: 'pkcs8', format: 'pem' }),
      }),
      { mode: 0o600 },
    )
    let notify: (sessionId?: string) => void = () => {}
    const baseMs = Math.floor(Date.now() / 60_000) * 60_000
    const ts = (offsetMs: number) => new Date(baseMs + offsetMs).toISOString()
    const bg: TaskDetail = {
      summary: {
        harnessId: 'fast-bg',
        id: 'bg-session',
        title: 'Background',
        status: 'running',
        runId: 'r1',
        updatedAt: ts(1_000),
        usage: { inputTokens: 100, outputTokens: 10 },
        live: { runId: 'r1', activity: 'tool', since: ts(0), lastEventAt: ts(1_000) },
      },
      messages: [{ id: 'm1', role: 'user', text: 'bg' }],
      approvals: [],
      liveText: '',
      cursor: 1,
    }
    const fg: TaskDetail = {
      summary: { harnessId: 'fast-bg', id: 'fg-session', title: 'Foreground', status: 'idle', updatedAt: ts(0) },
      messages: [{ id: 'm2', role: 'user', text: 'fg' }],
      approvals: [],
      liveText: '',
      cursor: 1,
    }
    const detailCalls: string[] = []
    const bridge: Bridge = {
      async start() {},
      async close() {},
      async listTasks() {
        return [bg.summary, fg.summary]
      },
      async taskSummary(sessionId) {
        if (sessionId === bg.summary.id) return structuredClone(bg.summary)
        if (sessionId === fg.summary.id) return structuredClone(fg.summary)
        return undefined
      },
      async detail(sessionId) {
        detailCalls.push(sessionId)
        if (sessionId === bg.summary.id) return structuredClone(bg)
        if (sessionId === fg.summary.id) return structuredClone(fg)
        throw new Error('Not found')
      },
      async createTask() {
        throw new Error('Unused fixture operation')
      },
      async prompt() {},
      async cancel() {},
      approvals() {
        return []
      },
      async decide() {
        return false
      },
      subscribe(listener) {
        notify = listener
        return () => {
          notify = () => {}
        }
      },
    }
    // The fixture can enroll both readers before an external run starts.
    const running = bg.summary
    bg.summary = { ...running, status: 'idle', live: undefined }
    const { t, device } = await testHost({
      dataDir,
      demo: false,
      harnessId: 'fast-bg',
      plugins: [
        {
          id: 'fast-bg-driver',
          name: 'Fast background fixture',
          version: '1',
          description: 'Driver implementing taskSummary',
          activate(ctx) {
            ctx.registerHarness({ id: 'fast-bg', name: 'Fast BG', version: '1', create: () => bridge })
          },
        },
      ],
    })
    const work = await t.enroll({ listener: 'loopback-tcp', scopes: ['view'], dataScope: 'work' })
    const narrowEvents = await events(work, '?activity=1')
    const legacyEvents = await events(device, '')
    const push = vi.spyOn(NativePush.prototype, 'schedule')
    const replay = vi.spyOn(NativeReplay.prototype, 'publish')
    const reconciled = vi.spyOn(HostNotificationHub.prototype, 'reconcile')
    const listings = vi.spyOn(t.host.bridge, 'listTasksProven')
    cleanups.push(async () => {
      push.mockRestore()
      replay.mockRestore()
      reconciled.mockRestore()
      listings.mockRestore()
    })
    const fgEvents = await events(device, `?sessionId=${fg.summary.id}&activity=1`)
    const dirEvents = await events(device, '?directory=1')
    await vi.waitFor(() => {
      expect(fgEvents.length).toBeGreaterThanOrEqual(1)
      expect(dirEvents.length).toBeGreaterThanOrEqual(1)
    })
    const snapshotResponse = await device.request('snapshot')
    expect(snapshotResponse.status).toBe(200)
    const renewHeader = snapshotResponse.headers.get('x-latch-renew-after')
    expect(renewHeader).toBeTruthy()
    const snapshotEtag = snapshotResponse.headers.get('etag')
    expect(snapshotEtag).toBeTruthy()
    const notModifiedSnapshot = await device.request('snapshot', { headers: { 'if-none-match': snapshotEtag! } })
    expect(notModifiedSnapshot.status).toBe(304)
    expect(notModifiedSnapshot.headers.get('x-latch-renew-after')).toBe(renewHeader)
    detailCalls.length = 0

    // First background update establishes its summary signature and invalidates once.
    bg.summary = running
    notify(bg.summary.id)
    await vi.waitFor(() => expect(fgEvents.some(e => e.type === 'tasks-invalidated' && e.sessionId === bg.summary.id)).toBe(true))
    expect(detailCalls).toEqual([])
    await vi.waitFor(() => expect(reconciled).toHaveBeenCalled())
    expect(push).toHaveBeenCalled()

    // Repeated sub-minute running ticks (updatedAt + usage + lastEventAt) must call neither detail() nor tasks-invalidated.
    const countBefore = fgEvents.filter(e => e.type === 'tasks-invalidated').length
    for (let step = 2; step <= 10; step++) {
      bg.summary = {
        ...bg.summary,
        updatedAt: ts(step * 1_000),
        usage: { inputTokens: step * 1000, outputTokens: step * 100 },
        live: { ...bg.summary.live!, lastEventAt: ts(step * 1_000) },
      }
      notify(bg.summary.id)
      await delay(50)
    }
    expect(detailCalls).toEqual([])
    expect(fgEvents.filter(e => e.type === 'tasks-invalidated')).toHaveLength(countBefore)

    const backgroundEvents = (stream: typeof fgEvents) =>
      stream.filter((event): event is ChangeEvent => event.type === 'tasks-invalidated' && event.sessionId === bg.summary.id)
    const baseRevision = backgroundEvents(fgEvents)[0]!.revision
    listings.mockClear()
    reconciled.mockClear()
    push.mockClear()
    for (const [step, activity] of (['model', 'command', 'tool', 'model'] as const).entries()) {
      const at = ts(11_000 + step * 1_000)
      bg.summary = {
        ...bg.summary,
        updatedAt: at,
        live: { ...bg.summary.live!, activity, commandName: 'detail-only command', since: at, lastEventAt: at },
      }
      notify(bg.summary.id)
      await vi.waitFor(() => {
        for (const stream of [fgEvents, narrowEvents])
          expect(backgroundEvents(stream).at(-1)).toMatchObject({
            activityUpdate: { baseRevision, updatedAt: at, live: { runId: 'r1', activity } },
          })
      })
      const event = backgroundEvents(fgEvents).at(-1)
      await vi.waitFor(() => expect(backgroundEvents(legacyEvents).at(-1)?.revision).toBe(event?.revision))
      expect(backgroundEvents(legacyEvents).at(-1)?.activityUpdate).toBeUndefined()
      expect(JSON.stringify(event)).not.toContain('detail-only command')
      expect(replay.mock.calls.some(([retained]) => retained.type === 'tasks-invalidated' && retained.revision === event?.revision)).toBe(
        true,
      )
      expect(replay.mock.calls.every(([retained]) => retained.type !== 'tasks-invalidated' || retained.activityUpdate === undefined)).toBe(
        true,
      )
    }
    expect(detailCalls).toEqual([])
    expect(listings).not.toHaveBeenCalled()
    expect(reconciled).not.toHaveBeenCalled()
    expect(push).not.toHaveBeenCalled()

    // Real decisions can still come from a driver's detail, and need the full notification path.
    bg.approvals = [
      { id: 'background-approval', sessionId: bg.summary.id, toolName: 'shell', reason: 'Fixture request', requestedAt: ts(15_000) },
    ]
    bg.summary = {
      ...bg.summary,
      status: 'waiting-approval',
      updatedAt: ts(15_000),
      live: { ...bg.summary.live!, activity: 'approval', since: ts(15_000), lastEventAt: ts(15_000) },
    }
    notify(bg.summary.id)
    await vi.waitFor(() => expect(reconciled.mock.calls.at(-1)?.[0].approvals).toMatchObject([{ id: 'background-approval' }]))
    expect(listings).toHaveBeenCalled()
    expect(push).toHaveBeenCalled()
    expect(backgroundEvents(fgEvents).at(-1)?.activityUpdate).toBeUndefined()
    expect(detailCalls).toContain(bg.summary.id)

    // Completion still needs an ordinary invalidation without a detail read.
    detailCalls.length = 0
    reconciled.mockClear()
    bg.approvals = []
    bg.summary = { ...bg.summary, status: 'idle', updatedAt: ts(16_000), live: undefined }
    notify(bg.summary.id)
    await vi.waitFor(() => {
      expect(backgroundEvents(fgEvents)).toHaveLength(countBefore + 6)
      expect(reconciled.mock.calls.at(-1)?.[0].tasks).toEqual(
        expect.arrayContaining([expect.objectContaining({ id: bg.summary.id, status: 'idle' })]),
      )
    })
    expect(backgroundEvents(fgEvents).at(-1)?.activityUpdate).toBeUndefined()
    expect(detailCalls).toEqual([])

    bg.summary = {
      ...bg.summary,
      agentPrivate: true,
      status: 'running',
      runId: 'private-run',
      updatedAt: ts(17_000),
      live: { runId: 'private-run', activity: 'model', since: ts(17_000), lastEventAt: ts(17_000) },
    }
    notify(bg.summary.id)
    await vi.waitFor(() => expect(backgroundEvents(fgEvents)).toHaveLength(countBefore + 7))
    bg.summary = { ...bg.summary, live: { ...bg.summary.live!, activity: 'tool', since: ts(18_000), lastEventAt: ts(18_000) } }
    const dirCountBeforePrivatePhase = backgroundEvents(dirEvents).length
    notify(bg.summary.id)
    await vi.waitFor(() => expect(backgroundEvents(fgEvents)).toHaveLength(countBefore + 8))
    expect(backgroundEvents(fgEvents).at(-1)?.activityUpdate).toBeUndefined()
    fg.summary = { ...fg.summary, title: 'Public update after the private changes' }
    notify(fg.summary.id)
    await vi.waitFor(() => {
      expect(narrowEvents.some(event => event.type === 'tasks-invalidated' && event.sessionId === fg.summary.id)).toBe(true)
      expect(dirEvents.some(event => event.type === 'tasks-invalidated' && event.sessionId === fg.summary.id)).toBe(true)
    })
    expect(backgroundEvents(narrowEvents)).toHaveLength(countBefore + 6)
    // Directory stream received the real start/approval/completion/private-start invalidations (4 total), skipping all phase-only ticks.
    expect(backgroundEvents(dirEvents)).toHaveLength(dirCountBeforePrivatePhase)
    expect(backgroundEvents(dirEvents)).toHaveLength(4)
  })
})
