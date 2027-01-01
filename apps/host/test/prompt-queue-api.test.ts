import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AttachmentRef, TaskDetail } from '@latch-code/protocol'
import { FAKE_ACP_AGENT, type TestDevice } from '@latch-code/testkit'
import { createRuntime } from '@latch-code/core'
import { AppError, type Bridge, type HarnessPlugin, type ModelProvider } from '@latch-code/sdk'
import { AttachmentStore } from '../src/attachments.ts'
import { startTestHost, type TestHost, type TestHostOptions } from './helpers/host.ts'

const hosts: TestHost[] = []
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64')

async function uploadImage(device: TestDevice, name = 'photo.png', bytes = png) {
  const metadata = {
    requestId: randomUUID(),
    name,
    size: bytes.length,
    selection: { harnessId: 'standard' },
    secretAcknowledged: name === '.env',
  }
  const { attachment } = await device.json<{ attachment: AttachmentRef }>('attachments', {
    method: 'POST',
    headers: {
      'content-type': 'application/octet-stream',
      'x-latch-attachment': Buffer.from(JSON.stringify(metadata)).toString('base64url'),
    },
    rawBody: bytes,
  })
  return attachment
}

afterEach(async () => {
  vi.restoreAllMocks()
  for (const host of hosts.splice(0)) await host.close()
})
async function fixture(
  steerQueued?: Bridge['steerQueued'],
  beforeDetail?: () => Promise<unknown> | undefined,
  steer?: Bridge['steer'],
  options: TestHostOptions = {},
) {
  const calls: string[] = [],
    release: Array<() => void> = []
  const provider: ModelProvider = {
    id: 'queue-model',
    name: 'Queue fixture',
    model: 'fake',
    async *stream({ messages, signal }) {
      calls.push(messages.at(-1)?.content ?? '')
      yield { type: 'text', text: 'Recorded output' }
      await new Promise<void>((resolve, reject) => {
        const abort = () => reject(signal.reason)
        if (signal.aborted) {
          abort()
          return
        }
        signal.addEventListener('abort', abort, { once: true })
        release.push(() => {
          signal.removeEventListener('abort', abort)
          resolve()
        })
      })
      yield { type: 'finish', reason: 'stop' }
    },
  }
  const plugin: HarnessPlugin = {
    id: 'queue-fixture',
    name: 'Queue test',
    version: '1',
    description: '',
    activate(ctx) {
      ctx.registerProvider(provider)
      if (steerQueued || steer)
        ctx.registerHarness({
          id: 'queue-driver',
          name: 'Queue driver',
          version: '1',
          capabilities: { models: { owner: 'latch' }, modes: ['chat'] },
          create(options) {
            const bridge = createRuntime(options)
            const detail = bridge.detail.bind(bridge)
            bridge.detail = async id => {
              if (beforeDetail) await beforeDetail()
              const current = await detail(id)
              return current.summary.status === 'running' ? { ...current, steer: true } : current
            }
            if (steerQueued) bridge.steerQueued = steerQueued
            if (steer) bridge.steer = steer
            return bridge
          },
        })
    },
  }
  const host = await startTestHost({ plugins: [plugin], providerId: provider.id, ...options })
  hosts.push(host)
  const owner = await host.enroll({ listener: 'unix' }),
    phone = await host.enroll({ scopes: ['view', 'run'] })
  const created = await owner.json<{ sessionId: string }>('tasks', {
    method: 'POST',
    body: {
      prompt: 'First',
      requestId: randomUUID(),
      ...(steerQueued || steer ? { harnessId: 'queue-driver', mode: 'chat', model: { providerId: provider.id, model: 'fake' } } : {}),
    },
  })
  await expect.poll(() => calls.length).toBe(1)
  const path = `tasks/${created.sessionId}`
  const detail = () => owner.json<TaskDetail>(path)
  return { host, owner, phone, calls, release, path, detail }
}
describe('queue HTTP boundaries', () => {
  it('limits cross-device previews to non-sensitive images still held by an editable queue item', async () => {
    const { host, owner, phone, path } = await fixture()
    const editor = await host.enroll({ listener: 'unix', scopes: ['view', 'run'] })
    const viewer = await host.enroll({ listener: 'unix', scopes: ['view'] })
    const remote = await host.enroll({ scopes: ['view', 'run'] })
    const photo = await uploadImage(phone)
    const privateDraft = await uploadImage(phone, 'draft.png')
    const sensitive = await uploadImage(phone, '.env')
    const resolve = (device: TestDevice) => device.request(`attachments/${photo.id}/resolve`, { body: {} })
    expect((await resolve(editor)).status).toBe(404)
    const enqueue = () =>
      phone.json<{ queued: { id: string } }>(path + '/prompt', {
        body: { prompt: 'Check', requestId: randomUUID(), attachmentIds: [photo.id, sensitive.id], queue: true },
      })
    const { queued } = await enqueue()
    const row = `${path}/queue/${queued.id}`
    expect((await resolve(viewer)).status).toBe(404)
    expect((await resolve(remote)).status).toBe(404)
    const batch = await editor.json<{ files: { status: string; file?: { handle: string } }[] }>('attachments/resolve', {
      body: { ids: [photo.id, privateDraft.id, sensitive.id] },
    })
    expect(batch.files.map(file => file.status)).toEqual(['ok', 'missing', 'missing'])
    const content = `attachments/${batch.files[0].file!.handle}/content`
    expect((await phone.request(content)).status).toBe(404)
    expect(Buffer.from(await (await editor.request(content)).arrayBuffer())).toEqual(png)
    expect(
      (await editor.request(`attachments/${photo.id}/reuse`, { body: { requestId: randomUUID(), selection: { harnessId: 'standard' } } }))
        .status,
    ).toBe(404)
    const other = await uploadImage(owner, 'desktop.png')
    await owner.json(row, { method: 'PATCH', body: { text: 'Now compare', attachmentIds: [photo.id, other.id], contentRevision: 0 } })
    expect((await editor.request(`attachments/${other.id}/resolve`, { body: {} })).status).toBe(200)
    expect((await editor.request(content, { headers: { range: 'bytes=1-3' } })).status).toBe(206)
    await owner.json(row, { method: 'PATCH', body: { text: 'Only desktop', attachmentIds: [other.id], contentRevision: 1 } })
    expect((await editor.request(content)).status).toBe(404)
    expect((await resolve(editor)).status).toBe(404)
    const second = await enqueue()
    expect((await editor.request(content)).status).toBe(404)
    const newFile = await editor.json<{ file: { handle: string } }>(`attachments/${photo.id}/resolve`, { body: {} })
    const next = `attachments/${newFile.file.handle}/content`
    expect((await editor.request(next)).status).toBe(200)
    await owner.json(`devices/${editor.id}`, { method: 'PATCH', body: { scopes: ['view'] } })
    expect((await editor.request(next)).status).toBe(404)
    await owner.json(`${path}/queue/${second.queued.id}`, { method: 'DELETE' })
    expect((await resolve(owner)).status).toBe(404)
    expect((await resolve(phone)).status).toBe(200)
  })
  it('shows a published phone image to a session viewer even while the attachment index is still being bound', async () => {
    const { host, owner, phone, path, release, detail } = await fixture()
    const viewer = await host.enroll({ scopes: ['view'] })
    const photo = await uploadImage(phone)
    await phone.json(path + '/prompt', {
      body: { prompt: 'Look here', requestId: randomUUID(), attachmentIds: [photo.id], queue: true },
    })
    const queued = await owner.json<{ file: { handle: string } }>(`attachments/${photo.id}/resolve`, { body: {} })
    const resolve = () => viewer.request(`attachments/${photo.id}/resolve`, { body: {} })
    expect((await resolve()).status).toBe(404)
    let resume!: () => void
    const pending = new Promise<void>(done => {
      resume = done
    })
    const bind = AttachmentStore.prototype.bind
    const binding = vi.spyOn(AttachmentStore.prototype, 'bind').mockImplementationOnce(async function (this: AttachmentStore, ...args) {
      await pending
      await bind.call(this, ...args)
    })
    release.shift()!()
    try {
      await expect.poll(() => binding.mock.calls.length).toBe(1)
      expect((await detail()).messages.some(message => message.role === 'user' && message.attachments?.[0]?.id === photo.id)).toBe(true)
      const { file } = await viewer.json<{ file: { handle: string } }>(`attachments/${photo.id}/resolve`, { body: {} })
      const bytes = await viewer.request(`attachments/${file.handle}/content`)
      expect(bytes.status).toBe(200)
      expect(Buffer.from(await bytes.arrayBuffer())).toEqual(png)
    } finally {
      resume()
      await expect.poll(async () => (await detail()).queue).toEqual([])
    }
    expect((await resolve()).status).toBe(200)
    expect((await owner.request(`attachments/${queued.file.handle}/content`)).status).toBe(404)
  })
  it('previews a PNG delivered by path without changing how the model receives it', async () => {
    const { owner, phone, path } = await fixture()
    const photo = await uploadImage(phone, 'large.png', Buffer.concat([png, Buffer.alloc(5 * 1024 * 1024)]))
    expect(photo).toMatchObject({ kind: 'file', mime: 'image/png', width: 1, height: 1 })
    await phone.json(path + '/prompt', { body: { prompt: '', requestId: randomUUID(), attachmentIds: [photo.id], queue: true } })
    expect(await owner.json(`attachments/${photo.id}/resolve`, { body: {} })).toMatchObject({
      file: { kind: 'image', width: 1, height: 1, actions: { preview: true, download: false } },
    })
  })
  it('refuses queued steering when its author loses run while the final operator check is waiting', async () => {
    let finalCheck = false
    let reduction: Promise<unknown> | undefined
    const delivered: string[] = []
    const { host, owner, phone, path, detail } = await fixture(
      async (_id, text, _request, queued) => {
        finalCheck = true
        try {
          await queued.authorize()
          delivered.push(text)
          return 'injected'
        } finally {
          finalCheck = false
        }
      },
      () => reduction,
    )
    const { queued } = await phone.json<{ queued: { id: string } }>(path + '/prompt', {
      method: 'POST',
      body: { queue: true, prompt: 'Follow-up', requestId: randomUUID() },
    })
    const body = { runId: (await detail()).summary.runId, contentRevision: 0 }
    const devices = host.host.security.devices
    const get = devices.get.bind(devices)
    vi.spyOn(devices, 'get').mockImplementation(id => {
      // The original writer has passed. Finish a real scope reduction before the operator's asynchronous session read returns.
      if (finalCheck && id === owner.id && !reduction)
        reduction = devices.setScopes(phone.id, { scopes: ['view'] }, { listener: 'host' }, 'none')
      return get(id)
    })
    const result = await owner.request(`${path}/queue/${queued.id}/steer`, { method: 'POST', body })
    expect(get(phone.id)?.scopes).toEqual(['view'])
    expect(result.status).toBe(403)
    expect(delivered).toEqual([])
    expect((await detail()).queue?.map(item => item.text)).toEqual(['Follow-up'])
  })
  it('rechecks run before an in-flight direct steer reaches the driver', async () => {
    let enter!: () => void
    let resume!: () => void
    const entered = new Promise<void>(resolve => (enter = resolve))
    const held = new Promise<void>(resolve => (resume = resolve))
    const delivered: string[] = []
    const { host, phone, path, detail } = await fixture(undefined, undefined, async (_id, text, _requestId, options) => {
      enter()
      await held
      await options?.authorize?.()
      delivered.push(text)
      return 'injected'
    })
    const response = phone.request(`${path}/prompt`, { body: { prompt: 'During the turn', requestId: randomUUID(), steer: true } })
    try {
      await entered
      await host.host.security.devices.setScopes(phone.id, { scopes: ['view'] }, { listener: 'host' }, 'none')
    } finally {
      resume()
    }
    expect((await response).status).toBe(403)
    expect(delivered).toEqual([])
    expect((await detail()).queue).toEqual([])
  })
  it('retains an unknown JS driver acknowledgment without delivering the queued text a second time', async () => {
    const delivered: string[] = []
    // @ts-expect-error A JavaScript driver can deliver the message and omit its return value.
    const { owner, calls, release, path, detail } = await fixture(async (_id, text) => {
      delivered.push(text)
    })
    const { queued } = await owner.json<{ queued: { id: string } }>(`${path}/prompt`, {
      method: 'POST',
      body: { queue: true, prompt: 'During the turn', requestId: randomUUID() },
    })
    const body = { runId: (await detail()).summary.runId, contentRevision: 0 }
    const steer = () => owner.request(`${path}/queue/${queued.id}/steer`, { method: 'POST', body })
    expect(await (await steer()).json()).toMatchObject({ error: 'steer-unknown' })
    release.shift()!()
    await expect.poll(async () => (await detail()).summary.runOutcome).toBe('completed')
    expect((await detail()).queue).toMatchObject([{ id: queued.id, delivery: 'steer-unknown' }])
    expect(await (await steer()).json()).toMatchObject({ error: 'steer-unknown' })
    expect(await (await owner.request(`${path}/queue/${queued.id}/send`, { method: 'POST' })).json()).toMatchObject({
      error: 'steer-unknown',
    })
    expect(delivered).toEqual(['During the turn'])
    expect(calls).toEqual(['First'])
  })
  it('keeps an unconfirmed direct steer from being sent again as a queued or plain message', async () => {
    let finish!: () => void
    const held = new Promise<void>(resolve => (finish = resolve))
    const delivered: string[] = []
    // @ts-expect-error A JavaScript driver can omit the acknowledgment after delivery.
    const steer: NonNullable<Bridge['steer']> = async (_sessionId, text) => {
      delivered.push(text)
      await held
    }
    const { owner, path, detail } = await fixture(undefined, undefined, steer)
    const body = { prompt: 'During this turn', requestId: randomUUID() }
    const send = (intent: { queue?: boolean; steer?: boolean }) => owner.request(path + '/prompt', { body: { ...body, ...intent } })
    const first = send({ steer: true })
    try {
      await vi.waitFor(() => expect(delivered).toEqual([body.prompt]))
      expect(await (await send({ queue: true })).json()).toMatchObject({ error: 'request-conflict' })
    } finally {
      finish()
    }
    expect(await (await first).json()).toMatchObject({ error: 'steer-unknown' })
    expect(await (await send({ steer: true })).json()).toMatchObject({ error: 'steer-unknown' })
    expect(await (await send({})).json()).toMatchObject({ error: 'request-conflict' })
    expect(delivered).toEqual([body.prompt])
    expect((await detail()).queue ?? []).toEqual([])
  })
  it('queues a sixth message after a declined immediate injection, replays it once and reorders all items', async () => {
    const steer = vi.fn(async () => 'prompt-required' as const)
    const { phone, owner, path, detail, calls, release } = await fixture(undefined, undefined, steer)
    const prompts = Array.from({ length: 6 }, (_, i) => String(i) + '任务'.repeat(4000))
    for (const prompt of prompts.slice(0, 5)) {
      await phone.json(path + '/prompt', { method: 'POST', body: { queue: true, prompt, requestId: randomUUID() } })
    }
    const body = { steer: true, prompt: prompts[5], requestId: randomUUID() }
    const follow = () => phone.json<{ queued: { id: string } }>(path + '/prompt', { method: 'POST', body })
    const receipt = await follow()
    expect(await follow()).toEqual(receipt)
    expect(steer).toHaveBeenCalledTimes(1)
    const baseOrder = (await detail()).queue!.map(item => item.id)
    expect(baseOrder).toHaveLength(6)
    expect(baseOrder[5]).toBe(receipt.queued.id)
    const reader = { 'x-latch-body': 'reader-v1' }
    const legacy = await phone.json<TaskDetail>(path, { headers: reader })
    expect(legacy.queue!.map(item => item.text)).toEqual(prompts)
    const preview = await phone.json<TaskDetail>(path, { headers: { ...reader, 'x-latch-queue': 'preview-v1' } })
    expect(preview.queue!.map(item => item.id)).toEqual(baseOrder)
    expect(preview.queue!.every(item => item.textClipped && item.text.length < 300)).toBe(true)
    const row = path + '/queue/' + receipt.queued.id
    expect(await phone.json(row)).toMatchObject({ text: prompts[5], contentRevision: 0 })
    await phone.json(row, { method: 'PATCH', body: { text: 'Edited sixth', contentRevision: 0 } })
    expect((await phone.request(row, { method: 'PATCH', body: { text: preview.queue![5]!.text, contentRevision: 0 } })).status).toBe(409)
    const order = baseOrder.toReversed()
    expect(await phone.json(path + '/queue', { method: 'PUT', body: { baseOrder, order, baseRevision: 0 } })).toEqual({ ordered: true })
    expect((await detail()).queue!.map(item => item.id)).toEqual(order)
    release.shift()!()
    await expect.poll(() => calls[1]).toBe('Edited sixth')
    await owner.json(path + '/cancel', { method: 'POST', body: { requestId: randomUUID() } })
  })
  it('applies only the order a run device saw, audits once, and dispatches that order on the next completion', async () => {
    const { host, owner, phone, calls, release, path, detail } = await fixture()
    const ids: string[] = []
    for (const prompt of ['A', 'B', 'C']) {
      const { queued } = await phone.json<{ queued: { id: string } }>(`${path}/prompt`, {
        method: 'POST',
        body: { queue: true, prompt, requestId: randomUUID() },
      })
      ids.push(queued.id)
    }
    const order = ids.toReversed(),
      body = { baseOrder: ids, order, baseRevision: 0 }
    const reader = await host.enroll({ scopes: ['view'] })
    expect((await reader.request(`${path}/queue`, { method: 'PUT', body })).status).toBe(403)
    const denied = vi
      .spyOn(host.host.security.audit, 'append')
      .mockRejectedValueOnce(new AppError(503, 'audit-unavailable', 'audit unavailable'))
    expect((await owner.request(`${path}/queue`, { method: 'PUT', body })).status).toBe(503)
    expect((await detail()).queue?.map(item => item.id)).toEqual(ids)
    denied.mockRestore()
    expect(await owner.json(`${path}/queue`, { method: 'PUT', body })).toEqual({ ordered: true })
    const firstAudit = host.host.security.audit.lastOf('task.prompt.reordered')
    expect(firstAudit).toMatchObject({ actor: { deviceId: owner.id }, detail: { count: 3 } })
    expect(await owner.json(`${path}/queue`, { method: 'PUT', body })).toEqual({ ordered: true })
    expect(host.host.security.audit.lastOf('task.prompt.reordered')?.seq).toBe(firstAudit?.seq)
    expect((await owner.request(`${path}/queue`, { method: 'PUT', body: { ...body, order: [ids[1], ids[2], ids[0]] } })).status).toBe(409)
    expect((await detail()).queue?.map(item => item.id)).toEqual(order)
    release.shift()!()
    await expect.poll(() => calls[1]).toBe('C')
    await owner.json(`${path}/cancel`, { method: 'POST', body: { requestId: randomUUID() } })
  })
  it('accepts a phone L1 follow-up, edits it, sends it once after success, and records queue timing and request identity', async () => {
    const { owner, phone, calls, release, path, detail } = await fixture()
    const requestId = randomUUID(),
      body = { queue: true, prompt: 'Second', requestId }
    const response = await phone.request(`${path}/prompt`, { method: 'POST', body })
    expect(response.status).toBe(202)
    const item = ((await response.json()) as { queued: { id: string } }).queued.id
    expect(await phone.json(`${path}/prompt`, { method: 'POST', body })).toEqual({ queued: { id: item } })
    await phone.json(`${path}/queue/${item}`, { method: 'PATCH', body: { text: 'Edited second' } })
    release.shift()!()
    await expect.poll(() => calls.length).toBe(2)
    expect(calls[1]).toBe('Edited second')
    const sent = (await detail()).messages.find(message => message.text === 'Edited second')!
    expect(sent.queuedAt).toEqual(expect.any(String))
    expect(sent.requestId).toEqual(expect.any(String))
    expect(sent.requestId).not.toBe(requestId)
    await expect.poll(async () => (await detail()).queue).toEqual([])
    release.shift()!()
    await expect.poll(async () => (await detail()).summary.runOutcome).toBe('completed')
    expect(await phone.json(`${path}/prompt`, { method: 'POST', body })).toEqual({ accepted: true })
    expect(calls).toHaveLength(2)
    expect(
      (await owner.request(`${path}/prompt`, { method: 'POST', body: { ...body, requestId: randomUUID(), attachmentIds: ['file'] } }))
        .status,
    ).toBe(400)
    expect(
      (
        await owner.request(`${path}/prompt`, {
          method: 'POST',
          body: { prompt: 'No refs', requestId: randomUUID(), queue: true, fileRefs: [{ root: 'default', path: 'notes.md' }] },
        })
      ).status,
    ).toBe(400)
  })
  it('parks after stop and never drains automatically on a later success until explicitly resumed', async () => {
    const { owner, calls, release, path, detail } = await fixture()
    const queued = await owner.json<{ queued: { id: string } }>(`${path}/prompt`, {
      method: 'POST',
      body: { queue: true, prompt: 'After stop', requestId: randomUUID() },
    })
    await owner.json(`${path}/cancel`, { method: 'POST', body: { requestId: randomUUID() } })
    await expect.poll(async () => (await detail()).queue?.[0]?.state).toBe('parked')
    expect(calls).toHaveLength(1)
    await owner.json(`${path}/queue/${queued.queued.id}/send`, { method: 'POST' })
    await expect.poll(() => calls.length).toBe(2)
    expect(calls[1]).toBe('After stop')
    release.at(-1)!()
    await expect.poll(async () => (await detail()).summary.status).toBe('idle')
  })
  it('stops the running turn and sends the named item next, alone, with the records of a stop and of a sent item', async () => {
    const { host, owner, phone, calls, path, detail } = await fixture()
    const queue = async (prompt: string) =>
      (await owner.json<{ queued: { id: string } }>(`${path}/prompt`, { body: { queue: true, prompt, requestId: randomUUID() } })).queued.id
    await queue('Waits')
    const id = await queue('Now')
    const { runId } = (await detail()).summary
    const interrupt = (device: TestDevice, body: object) => device.request(`${path}/queue/${id}/interrupt`, { body })
    const viewer = await host.enroll({ scopes: ['view'] })
    expect((await interrupt(viewer, { runId, contentRevision: 0 })).status).toBe(403)
    const stale = await interrupt(phone, { runId: 'run_other', contentRevision: 0 })
    expect(stale.status).toBe(409)
    expect(await stale.json()).toMatchObject({ error: 'queue-run-changed' })
    expect((await detail()).summary.status).toBe('running')

    const answer = await interrupt(phone, { runId, contentRevision: 0 })
    expect(answer.headers.get('x-latch-audit')).toBeNull()
    expect(await answer.json()).toEqual({ accepted: true })
    await expect.poll(() => calls).toEqual(['First', 'Now'])
    expect((await detail()).queue).toMatchObject([{ text: 'Waits', state: 'parked' }])
    const audit = (await readFile(join(host.dataDir, 'audit', 'audit.jsonl'), 'utf8'))
      .trim()
      .split('\n')
      .map(line => JSON.parse(line) as { action: string; detail: Record<string, unknown> })
      .filter(row => row.action === 'task.cancelled' || row.action === 'task.prompt.sent')
    expect(audit.map(row => [row.action, row.detail])).toEqual([
      ['task.cancelled', { sessionId: path.slice('tasks/'.length), runId }],
      ['task.prompt.sent', { sessionId: path.slice('tasks/'.length), itemId: id }],
    ])
  })
  it('sends a message once the time it was given has come, unless the person goes on before', async () => {
    const HOUR = 60 * 60 * 1000
    let passed = 0
    const now = () => Date.now() + passed
    const { owner, phone, calls, release, path, detail } = await fixture(undefined, undefined, undefined, { now })
    const sendAt = new Date(Date.now() + HOUR).toISOString()
    const later = (body: object = {}) =>
      phone.request(`${path}/prompt`, { body: { prompt: 'Go on', requestId: randomUUID(), queue: true, sendAt, ...body } })
    const idle = async () => {
      release.at(-1)!()
      await expect.poll(async () => (await detail()).summary.status).toBe('idle')
    }
    expect((await later()).status).toBe(409)
    await idle()
    for (const wrong of [{ queue: false }, { steer: true }, { sendAt: 'tomorrow' }]) expect((await later(wrong)).status).toBe(400)
    const taken = await later()
    expect(taken.status).toBe(202)
    expect((await detail()).queue).toMatchObject([{ text: 'Go on', state: 'waiting', sendAt }])

    await owner.json(`${path}/prompt`, { body: { prompt: 'Another way', requestId: randomUUID() } })
    await expect.poll(async () => (await detail()).queue).toEqual([])
    await expect.poll(() => calls).toEqual(['First', 'Another way'])
    await idle()

    // The conversation goes on in another session: this one is not set to work once more.
    expect((await later()).status).toBe(202)
    const left = (await detail()).messages.at(-1)!.id
    const forkOf = { taskId: path.slice('tasks/'.length), upToMessageId: left, moved: true }
    await owner.json('tasks', { body: { prompt: 'Over there', requestId: randomUUID(), forkOf } })
    await expect.poll(async () => (await detail()).queue).toEqual([])
    await expect.poll(() => calls.length).toBe(3)

    const { queued } = (await (await later()).json()) as { queued: { id: string } }
    passed = 2 * HOUR
    await owner.json(`${path}/queue/${queued.id}`, { method: 'PATCH', body: { text: 'Go on, tests first', contentRevision: 0 } })
    await expect.poll(() => calls.at(-1)).toBe('Go on, tests first')
    expect((await detail()).queue).toEqual([])
  })
  it('sends nothing in an archived session until a person takes it back and sends by hand', async () => {
    const { owner, calls, release, path, detail } = await fixture()
    const queue = (prompt: string) => owner.request(`${path}/prompt`, { body: { queue: true, prompt, requestId: randomUUID() } })
    const { queued } = (await (await queue('Before')).json()) as { queued: { id: string } }
    await owner.json(path, { method: 'PATCH', body: { archived: true } })
    await expect.poll(async () => (await detail()).queue).toMatchObject([{ state: 'parked', reason: '会话已归档' }])
    for (const answer of [await queue('After'), await owner.request(`${path}/queue/${queued.id}/send`, { method: 'POST' })])
      expect(answer.status).toBe(409)
    release[0]!()
    await expect.poll(async () => (await detail()).summary.status).toBe('idle')
    const refused = await owner.request(`${path}/queue/${queued.id}/send`, { method: 'POST' })
    expect(await refused.json()).toMatchObject({ error: 'session-archived' })

    await owner.json(path, { method: 'PATCH', body: { archived: false } })
    expect((await detail()).queue).toMatchObject([{ id: queued.id, state: 'parked' }])
    expect(calls).toEqual(['First'])
    await owner.json(`${path}/queue/${queued.id}/send`, { method: 'POST' })
    await expect.poll(() => calls).toEqual(['First', 'Before'])
  })
  it('parks after a stop that only answers a subagent request left from an ended turn', async () => {
    const host = await startTestHost()
    hosts.push(host)
    const owner = await host.enroll({ listener: 'unix' })
    // This Host looks up no command by name, so no agent installed on this computer can be found or started.
    const { presets } = await owner.json<{ presets: Array<{ detected?: { found: boolean } }> }>('agents')
    expect(presets.every(preset => preset.detected?.found === false)).toBe(true)
    await owner.confirmedJson('agents', {
      method: 'POST',
      body: { id: 'late-agent', name: 'Late fixture', command: process.execPath, args: [FAKE_ACP_AGENT], env: {} },
    })
    const { sessionId } = await owner.json<{ sessionId: string }>('tasks', {
      method: 'POST',
      body: { harnessId: 'late-agent', prompt: 'delegate late', requestId: randomUUID() },
    })
    const path = `tasks/${sessionId}`
    const detail = () => owner.json<TaskDetail>(path)
    await expect.poll(async () => (await detail()).approvals.length, { timeout: 10_000 }).toBe(1)
    const waiting = await detail()
    expect(waiting.summary).toMatchObject({ status: 'waiting-approval', runOutcome: 'completed' })
    await owner.json(`${path}/prompt`, { method: 'POST', body: { queue: true, prompt: 'echo after stop', requestId: randomUUID() } })
    expect((await detail()).queue?.map(item => item.state)).toEqual(['waiting'])
    const { receipt } = await owner.json<{ receipt: { outcome: string } }>(`${path}/cancel`, {
      method: 'POST',
      body: { requestId: randomUUID(), runId: waiting.summary.runId },
    })
    expect(receipt.outcome).toBe('stopped')
    await expect.poll(async () => (await detail()).queue?.map(item => item.state)).toEqual(['parked'])
    await new Promise(resolve => setTimeout(resolve, 300))
    const after = await detail()
    expect(after.summary.status).toBe('idle')
    expect(after.approvals).toEqual([])
    expect(after.queue?.map(item => [item.state, item.reason])).toEqual([['parked', '已停止']])
    expect(after.messages.filter(message => message.role === 'user').map(message => message.text)).toEqual(['delegate late'])
  })
  it('lets another device queue on a Harness session, edit and remove, even with the audit unavailable for a removal', async () => {
    const host = await startTestHost()
    hosts.push(host)
    const owner = await host.enroll({ listener: 'unix' }),
      phone = await host.enroll({ scopes: ['view', 'run'] })
    await owner.confirmedJson('agents', {
      method: 'POST',
      body: { id: 'queue-agent', name: 'Queue fixture', command: process.execPath, args: [FAKE_ACP_AGENT], env: {} },
    })
    const created = await phone.request('tasks', {
      method: 'POST',
      body: { harnessId: 'queue-agent', prompt: 'count 1000', requestId: randomUUID() },
    })
    expect(created.status).toBe(201)
    const { sessionId } = (await created.json()) as { sessionId: string }
    const path = `tasks/${sessionId}`
    const queued = await phone.json<{ queued: { id: string } }>(`${path}/prompt`, {
      method: 'POST',
      body: { prompt: 'echo next', requestId: randomUUID(), queue: true },
    })
    expect((await phone.request(`${path}/queue/${queued.queued.id}`, { method: 'PATCH', body: { text: 'Different' } })).status).toBe(200)
    await owner.json(`${path}/cancel`, { method: 'POST', body: { requestId: randomUUID() } })
    vi.spyOn(host.host.security.audit, 'append').mockRejectedValue(new Error('audit unavailable'))
    const removed = await phone.request(`${path}/queue/${queued.queued.id}`, { method: 'DELETE' })
    expect(removed.status).toBe(200)
    expect(removed.headers.get('x-latch-audit')).toBe('failed')
    expect((await phone.json<TaskDetail>(path)).queue).toEqual([])
  })
  it('does not execute an edited intent after its editing device is revoked while the sender remains authorized', async () => {
    const { owner, phone, calls, release, path, detail } = await fixture()
    const queued = await owner.json<{ queued: { id: string } }>(`${path}/prompt`, {
      method: 'POST',
      body: { queue: true, prompt: 'Original', requestId: randomUUID() },
    })
    await phone.json(`${path}/queue/${queued.queued.id}`, { method: 'PATCH', body: { text: 'Changed by phone' } })
    await owner.json(`devices/${phone.id}`, { method: 'PATCH', body: { scopes: ['view'] } })
    release.shift()!()
    await expect.poll(async () => (await detail()).queue?.[0]?.state).toBe('dropped')
    expect(calls).toHaveLength(1)
  })
})
describe('steering a running turn over HTTP', () => {
  async function upload(device: TestDevice, harnessId: string, value: string): Promise<AttachmentRef> {
    const bytes = Buffer.from(value)
    const { attachment } = await device.json<{ attachment: AttachmentRef }>('attachments', {
      method: 'POST',
      headers: {
        'content-type': 'application/octet-stream',
        'x-latch-attachment': Buffer.from(
          JSON.stringify({ requestId: randomUUID(), name: 'note.txt', size: bytes.length, selection: { harnessId } }),
        ).toString('base64url'),
      },
      rawBody: bytes,
    })
    return attachment
  }
  it('publishes attachment-only and queued steers once, preserving the original upload across edits and devices', async () => {
    const host = await startTestHost()
    hosts.push(host)
    const owner = await host.enroll({ listener: 'unix' })
    const sender = await host.enroll({ listener: 'unix' })
    const readOnly = await host.enroll({ scopes: ['view'] })
    const harnessId = 'steer-files'
    await owner.confirmedJson('agents', {
      body: {
        id: harnessId,
        name: 'Fixture',
        command: process.execPath,
        args: [FAKE_ACP_AGENT],
        env: { FAKE_ACP_CAPS: 'steer,steerAttachments,embedded' },
      },
    })
    const { sessionId } = await owner.json<{ sessionId: string }>('tasks', {
      body: { harnessId, prompt: 'steerable hold', requestId: randomUUID() },
    })
    const path = `tasks/${sessionId}`
    const detail = () => owner.json<TaskDetail>(path)
    await expect.poll(async () => (await detail()).steerAttachments).toBe(true)
    const direct = await upload(sender, harnessId, 'Direct contents')
    const body = { prompt: '', requestId: randomUUID(), steer: true, attachmentIds: [direct.id] }
    expect((await owner.request(`${path}/prompt`, { body })).status).toBe(404)
    const send = () => sender.json(`${path}/prompt`, { body })
    expect(await Promise.all([send(), send()])).toEqual([{ steered: true }, { steered: true }])
    const queued = await upload(sender, harnessId, 'Queued contents')
    const queue = (prompt: string, attachmentIds?: string[]) =>
      sender.json<{ queued: { id: string } }>(`${path}/prompt`, { body: { prompt, requestId: randomUUID(), queue: true, attachmentIds } })
    const first = await queue('For the next turn')
    const { queued: entry } = await queue('', [queued.id])
    const editPath = `${path}/queue/${entry.id}`
    expect((await readOnly.request(editPath)).status).toBe(403)
    expect(await owner.json(editPath)).toEqual({ text: '', attachments: [queued], contentRevision: 0 })
    expect((await owner.request(`attachments/${queued.id}/resolve`, { body: {} })).status).toBe(404)
    await owner.json(editPath, { method: 'PATCH', body: { text: 'Edited' } })
    const extra = await upload(owner, harnessId, 'Added by editor')
    const discard = await upload(owner, harnessId, 'Remove this file')
    const edit = (device: TestDevice, attachmentIds: string[], contentRevision: number) =>
      device.request(editPath, { method: 'PATCH', body: { text: '', attachmentIds, contentRevision } })
    expect((await edit(sender, [queued.id, extra.id], 1)).status).toBe(404)
    expect((await edit(owner, [], 1)).status).toBe(400)
    expect((await edit(owner, [discard.id, queued.id, extra.id], 1)).status).toBe(200)
    expect((await edit(owner, [extra.id, queued.id], 1)).status).toBe(409)
    expect((await edit(owner, [extra.id, queued.id], 2)).status).toBe(200)
    expect((await edit(owner, [extra.id, queued.id], 2)).status).toBe(200)
    expect(await sender.json(editPath)).toEqual({ text: '', attachments: [extra, queued], contentRevision: 3 })
    expect((await owner.request(`attachments/${extra.id}`, { method: 'DELETE' })).status).toBe(409)
    expect((await owner.request(`attachments/${discard.id}`, { method: 'DELETE' })).status).toBe(200)
    const running = await detail()
    expect(running.queue?.[1]).toMatchObject({ id: entry.id, attachmentCount: 2, canSteer: true, contentRevision: 3 })
    const steer = () => owner.json(`${editPath}/steer`, { body: { runId: running.summary.runId, contentRevision: 3 } })
    expect(await Promise.all([steer(), steer()])).toEqual([{ steered: true }, { steered: true }])
    const latest = await detail()
    expect(latest.queue?.map(item => item.id)).toEqual([first.queued.id])
    expect(latest.messages.filter(message => message.steered)).toMatchObject([
      { text: '', requestId: body.requestId, attachments: [direct] },
      { text: '', queuedAt: running.queue![1]!.queuedAt, attachments: [extra, queued] },
    ])
    for (const [ref, content] of [
      [direct, 'Direct contents'],
      [queued, 'Queued contents'],
      [extra, 'Added by editor'],
    ] as const) {
      expect(await readFile(join(host.dataDir, 'attachments', sessionId, ref.id), 'utf8')).toBe(content)
    }
    // A reduction while the driver prepares the bytes must win before anything reaches the running agent.
    const narrowed = await upload(sender, harnessId, 'Authority changed')
    const read = AttachmentStore.prototype.read
    vi.spyOn(AttachmentStore.prototype, 'read').mockImplementationOnce(async function (this: AttachmentStore, ref) {
      const contents = await read.call(this, ref)
      await host.host.security.devices.setScopes(sender.id, { dataScope: 'work' }, { listener: 'host' }, 'none')
      return contents
    })
    const refused = await sender.request(`${path}/prompt`, { body: { ...body, attachmentIds: [narrowed.id], requestId: randomUUID() } })
    expect(await refused.json()).toMatchObject({ error: 'device-revoked' })
    expect((await detail()).messages.filter(message => message.steered)).toHaveLength(2)
    const index = JSON.parse(await readFile(join(host.dataDir, 'attachments', 'index.json'), 'utf8'))
    expect(index.entries[narrowed.id].claim).toBeUndefined()
    await owner.json(`${path}/cancel`, { body: { requestId: randomUUID() } })
    expect(await send()).toEqual({ steered: true })
    expect(await steer()).toEqual({ steered: true })
  })
  it('adds a phone message to the running turn when the agent takes it, and queues it when it cannot', async () => {
    const host = await startTestHost()
    hosts.push(host)
    const owner = await host.enroll({ listener: 'unix' }),
      phone = await host.enroll({ scopes: ['view', 'run'] })
    // This Host looks up no command by name, so no agent installed on this computer can be found or started.
    const { presets } = await owner.json<{ presets: Array<{ detected?: { found: boolean } }> }>('agents')
    expect(presets.every(preset => preset.detected?.found === false)).toBe(true)
    await owner.confirmedJson('agents', {
      method: 'POST',
      body: {
        id: 'steer-agent',
        name: 'Steer fixture',
        command: process.execPath,
        args: [FAKE_ACP_AGENT],
        env: { FAKE_ACP_CAPS: 'steer' },
      },
    })
    const created = await phone.json<{ sessionId: string }>('tasks', {
      method: 'POST',
      body: { harnessId: 'steer-agent', prompt: 'steerable', requestId: randomUUID() },
    })
    const path = `tasks/${created.sessionId}`
    await expect.poll(async () => (await phone.json<TaskDetail>(path)).steer).toBe(true)
    const file = await upload(owner, 'steer-agent', 'Wait for the next turn')
    const request = { prompt: '', requestId: randomUUID(), steer: true, attachmentIds: [file.id] }
    const { queued } = await owner.json<{ queued: { id: string } }>(`${path}/prompt`, { body: request })
    expect(await owner.json(`${path}/prompt`, { body: request })).toEqual({ queued })
    const queuedDetail = await owner.json<TaskDetail>(path)
    expect(queuedDetail.queue?.[0]?.canSteer).toBeUndefined()
    expect(queuedDetail.queue?.[0]?.attachmentCount).toBe(1)
    await owner.json(`${path}/queue/${queued.id}`, { method: 'DELETE' })
    const body = { prompt: 'check the tests too', requestId: randomUUID(), steer: true }
    expect(await phone.json(`${path}/prompt`, { method: 'POST', body })).toEqual({ steered: true })
    expect(await phone.json(`${path}/prompt`, { method: 'POST', body })).toEqual({ steered: true })
    await expect.poll(async () => (await phone.json<TaskDetail>(path)).summary.runOutcome).toBe('completed')
    const detail = await phone.json<TaskDetail>(path)
    expect(detail.steer).toBeUndefined()
    expect(detail.messages.filter(message => message.steered).map(message => message.text)).toEqual(['check the tests too'])
    expect(detail.messages.at(-1)?.text).toBe('steered: check the tests too')
    // With nothing running the same request starts the next turn, as a queued one would.
    expect(await phone.json(`${path}/prompt`, { method: 'POST', body: { ...body, prompt: 'echo then', requestId: randomUUID() } })).toEqual(
      {
        accepted: true,
      },
    )
    await expect.poll(async () => (await phone.json<TaskDetail>(path)).messages.at(-1)?.text).toBe('echo: echo then')
  })

  it('answers a retried steer that started a turn as the first time, and does not steer the text into that turn', async () => {
    const host = await startTestHost()
    hosts.push(host)
    const owner = await host.enroll({ listener: 'unix' })
    const { presets } = await owner.json<{ presets: Array<{ detected?: { found: boolean } }> }>('agents')
    expect(presets.every(preset => preset.detected?.found === false)).toBe(true)
    await owner.confirmedJson('agents', {
      method: 'POST',
      body: {
        id: 'steer-agent',
        name: 'Steer fixture',
        command: process.execPath,
        args: [FAKE_ACP_AGENT],
        env: { FAKE_ACP_CAPS: 'steer' },
      },
    })
    const { sessionId } = await owner.json<{ sessionId: string }>('tasks', {
      method: 'POST',
      body: { harnessId: 'steer-agent', prompt: 'hello', requestId: randomUUID() },
    })
    const path = `tasks/${sessionId}`
    await expect.poll(async () => (await owner.json<TaskDetail>(path)).summary.runOutcome).toBe('completed')
    // Idle: the steer starts a turn. Its retry must not steer the same text into that turn.
    const started = { prompt: 'steerable', requestId: randomUUID(), steer: true }
    expect(await owner.json(`${path}/prompt`, { method: 'POST', body: started })).toEqual({ accepted: true })
    await expect.poll(async () => (await owner.json<TaskDetail>(path)).steer).toBe(true)
    expect(await owner.json(`${path}/prompt`, { method: 'POST', body: started })).toEqual({ accepted: true })
    const detail = await owner.json<TaskDetail>(path)
    expect(detail.messages.filter(message => message.text === 'steerable')).toHaveLength(1)
    expect(detail.messages.some(message => message.steered)).toBe(false)
    await owner.json(`${path}/cancel`, { method: 'POST', body: { requestId: randomUUID() } })
  })

  it('queues what a harness without steering is sent while it runs', async () => {
    const host = await startTestHost()
    hosts.push(host)
    const owner = await host.enroll({ listener: 'unix' })
    await owner.confirmedJson('agents', {
      method: 'POST',
      body: { id: 'plain-agent', name: 'Plain fixture', command: process.execPath, args: [FAKE_ACP_AGENT], env: {} },
    })
    const { sessionId } = await owner.json<{ sessionId: string }>('tasks', {
      method: 'POST',
      body: { harnessId: 'plain-agent', prompt: 'steerable', requestId: randomUUID() },
    })
    const path = `tasks/${sessionId}`
    await expect.poll(async () => (await owner.json<TaskDetail>(path)).summary.status).toBe('running')
    expect((await owner.json<TaskDetail>(path)).steer).toBeUndefined()
    const response = await owner.request(`${path}/prompt`, {
      method: 'POST',
      body: { prompt: 'later', requestId: randomUUID(), steer: true },
    })
    expect(response.status).toBe(202)
    expect((await owner.json<TaskDetail>(path)).queue?.map(item => item.text)).toEqual(['later'])
    await owner.json(`${path}/cancel`, { method: 'POST', body: { requestId: randomUUID() } })
  })
})

describe('a queued message refused before the session took it', () => {
  it('answers the definite refusal and leaves no queue item to send it a second way', async () => {
    let failing = false
    const plugin: HarnessPlugin = {
      id: 'flaky-queue',
      name: 'flaky',
      version: '1',
      description: '',
      activate(ctx) {
        ctx.registerProvider({
          id: 'flaky-queue-model',
          name: 'flaky',
          model: 'fixture',
          async *stream() {
            yield { type: 'text', text: 'ok' }
            yield { type: 'finish', reason: 'stop' }
          },
        })
        ctx.registerHarness({
          id: 'flaky-queue-harness',
          name: 'flaky',
          version: '1',
          capabilities: { models: { owner: 'latch' }, modes: ['chat'] },
          create(options) {
            const bridge = createRuntime(options)
            return new Proxy(bridge, {
              get(target, key, receiver) {
                if (key === 'prompt' && failing)
                  return () => Promise.reject(new AppError(503, 'agent-start-failed', 'flaky 启动失败：进程退出（退出码 1）'))
                const value: unknown = Reflect.get(target, key, receiver)
                return typeof value === 'function' ? value.bind(target) : value
              },
            })
          },
        })
      },
    }
    const host = await startTestHost({ plugins: [plugin] })
    hosts.push(host)
    const owner = await host.enroll({ listener: 'unix' })
    const model = { providerId: 'flaky-queue-model', model: 'fixture' }
    const { sessionId } = await owner.json<{ sessionId: string }>('tasks', {
      method: 'POST',
      body: { prompt: 'First', mode: 'chat', harnessId: 'flaky-queue-harness', model, requestId: randomUUID() },
    })
    await expect.poll(async () => (await owner.json<TaskDetail>(`tasks/${sessionId}`)).summary.status).toBe('idle')
    failing = true
    const response = await owner.request(`tasks/${sessionId}/prompt`, {
      method: 'POST',
      body: { queue: true, prompt: 'Second', requestId: randomUUID() },
    })
    expect(response.status).toBe(503)
    expect(((await response.json()) as { error: string }).error).toBe('agent-start-failed')
    expect((await owner.json<TaskDetail>(`tasks/${sessionId}`)).queue ?? []).toEqual([])
    // What was audited for it is marked as never committed.
    await vi.waitFor(async () => {
      const records = (await readFile(join(host.dataDir, 'audit', 'audit.jsonl'), 'utf8'))
        .trim()
        .split('\n')
        .map(line => JSON.parse(line) as { seq: number; action: string; detail?: { refSeq?: number } })
      const audited = records.filter(record => record.action === 'task.prompt.queued' || record.action === 'task.prompt.sent')
      expect(audited.map(record => record.action)).toEqual(['task.prompt.queued', 'task.prompt.sent'])
      expect(records.filter(record => record.action === 'action.failed').map(record => record.detail?.refSeq)).toEqual(
        audited.map(record => record.seq),
      )
    })
  })
})

describe('queue one-click resume and batch clear HTTP routes', () => {
  it('resumes a paused multi-item queue while running, audits task.prompt.resumed, and auto-dispatches FIFO after the turn finishes', async () => {
    const { host, owner, calls, release, path, detail } = await fixture()
    const snapshot = await owner.json<{ catalog: { features?: { queueResume?: boolean } } }>('snapshot')
    expect(snapshot.catalog.features?.queueResume).toBe(true)
    for (const prompt of ['Second', 'Third']) {
      expect(
        (await owner.request(`${path}/prompt`, { method: 'POST', body: { prompt, queue: true, requestId: randomUUID() } })).status,
      ).toBe(202)
    }
    // Cancel pauses the queue; start a fresh turn while the items stay parked.
    await owner.json(`${path}/cancel`, { method: 'POST', body: { requestId: randomUUID() } })
    release.shift()
    await expect.poll(async () => (await detail()).queue?.map(item => item.state)).toEqual(['parked', 'parked'])
    await owner.json(`${path}/prompt`, { method: 'POST', body: { prompt: 'Manual turn', requestId: randomUUID() } })
    await expect.poll(() => calls.length).toBe(2)
    const active = await detail()
    expect(active.summary.status).toBe('running')
    expect(active.queue?.map(item => item.state)).toEqual(['parked', 'parked'])
    const items = active.queue!.map(item => ({ id: item.id, contentRevision: item.contentRevision ?? 0 }))
    // Viewer without run scope cannot resume or clear.
    const viewer = await host.enroll({ scopes: ['view'] })
    expect(
      (
        await viewer.request(`${path}/queue/resume`, {
          method: 'POST',
          body: { orderRevision: 0, items, mode: 'arm', runId: active.summary.runId },
        })
      ).status,
    ).toBe(403)
    expect(
      (await viewer.request(`${path}/queue/clear`, { method: 'POST', body: { scope: 'all', orderRevision: 0, ids: items.map(i => i.id) } }))
        .status,
    ).toBe(403)
    // One-click arm while running turns all parked items into waiting without interrupting the running turn.
    const resumed = await owner.json<{ resumed: true; count: number; mode: string }>(`${path}/queue/resume`, {
      method: 'POST',
      body: { orderRevision: 0, items, mode: 'arm', runId: active.summary.runId },
    })
    expect(resumed).toEqual({ resumed: true, count: 2, mode: 'armed' })
    expect((await detail()).queue?.map(item => item.state)).toEqual(['waiting', 'waiting'])
    // Finish the running turn -> Second dispatches automatically, then finish Second -> Third dispatches automatically.
    release.shift()!()
    await expect.poll(() => calls).toEqual(['First', 'Manual turn', 'Second'])
    release.shift()!()
    await expect.poll(() => calls).toEqual(['First', 'Manual turn', 'Second', 'Third'])
    release.shift()!()
    await expect.poll(async () => (await detail()).queue ?? []).toEqual([])
    const auditLines = (await readFile(join(host.dataDir, 'audit', 'audit.jsonl'), 'utf8'))
      .trim()
      .split('\n')
      .map(line => JSON.parse(line) as { action: string; detail?: Record<string, unknown> })
    expect(auditLines.some(line => line.action === 'task.prompt.resumed' && line.detail?.count === 2 && line.detail?.mode === 'arm')).toBe(
      true,
    )
  })
  it('clears dropped items or the full queue via POST /queue/clear and records task.prompt.cleared audit', async () => {
    const { host, owner, phone, calls, release, path, detail } = await fixture()
    await phone.json(`${path}/prompt`, { method: 'POST', body: { prompt: 'From phone', queue: true, requestId: randomUUID() } })
    await owner.json(`${path}/prompt`, { method: 'POST', body: { prompt: 'From owner', queue: true, requestId: randomUUID() } })
    await owner.json(`devices/${phone.id}`, { method: 'PATCH', body: { scopes: ['view'] } })
    release.shift()!()
    await expect.poll(async () => (await detail()).queue?.map(item => item.state)).toEqual(['dropped', 'parked'])
    const queued = (await detail()).queue!
    const droppedClear = await owner.json<{ removed: true; count: number }>(`${path}/queue/clear`, {
      method: 'POST',
      body: { scope: 'dropped', orderRevision: queued[0]!.orderRevision ?? 0, ids: [queued[0]!.id] },
    })
    expect(droppedClear).toEqual({ removed: true, count: 1 })
    const left = (await detail()).queue!
    expect(left.map(item => [item.text, item.state])).toEqual([['From owner', 'parked']])
    // Idle confirmation restores the remaining parked item to normal `waiting` without sending it immediately.
    const armedIdle = await owner.json<{ resumed: true; count: number; mode: string }>(`${path}/queue/resume`, {
      method: 'POST',
      body: {
        orderRevision: left[0]!.orderRevision ?? 0,
        items: [{ id: left[0]!.id, contentRevision: left[0]!.contentRevision ?? 0 }],
        mode: 'arm',
      },
    })
    expect(armedIdle).toEqual({ resumed: true, count: 1, mode: 'armed' })
    expect((await detail()).queue?.map(item => [item.text, item.state])).toEqual([['From owner', 'waiting']])
    // Once the person sends their next manual turn and it completes, `From owner` dispatches automatically.
    await owner.json(`${path}/prompt`, { method: 'POST', body: { prompt: 'Fix previous step', requestId: randomUUID() } })
    await expect.poll(() => release.length).toBe(1)
    release.shift()!()
    await expect.poll(() => calls).toContain('From owner')
    await expect.poll(() => release.length).toBe(1)
    await owner.json(`${path}/prompt`, { method: 'POST', body: { prompt: 'Discard 1', queue: true, requestId: randomUUID() } })
    await owner.json(`${path}/prompt`, { method: 'POST', body: { prompt: 'Discard 2', queue: true, requestId: randomUUID() } })
    const all = (await detail()).queue!
    const clearedAll = await owner.json<{ removed: true; count: number }>(`${path}/queue/clear`, {
      method: 'POST',
      body: { scope: 'all', orderRevision: all[0]!.orderRevision ?? 0, ids: all.map(item => item.id) },
    })
    expect(clearedAll).toEqual({ removed: true, count: 2 })
    expect((await detail()).queue ?? []).toEqual([])
    release.shift()!()
    const auditLines = (await readFile(join(host.dataDir, 'audit', 'audit.jsonl'), 'utf8'))
      .trim()
      .split('\n')
      .map(line => JSON.parse(line) as { action: string; detail?: Record<string, unknown> })
    expect(auditLines.filter(line => line.action === 'task.prompt.cleared').map(line => line.detail?.scope)).toEqual(['dropped', 'all'])
  })
})
