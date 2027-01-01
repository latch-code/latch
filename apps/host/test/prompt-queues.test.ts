import { randomUUID } from 'node:crypto'
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { TaskDetail } from '@latch-code/protocol'
import { AppError } from '@latch-code/sdk'
import { isQueuedDeliveryWriter, PromptQueues, queueUploads, type QueueActor, type QueueOptions } from '../src/prompt-queues.ts'

const roots: string[] = []
afterEach(async () => {
  for (const path of roots.splice(0)) await rm(path, { recursive: true, force: true })
})
const actor: QueueActor = { deviceId: 'device', listener: 'unix', dataScope: 'all' }
async function fixture() {
  const dataDir = await mkdtemp(join(tmpdir(), 'latch-queue-'))
  roots.push(dataDir)
  const detail: TaskDetail = {
    summary: { harnessId: 'standard', id: 'task', title: 'Queue', status: 'running', updatedAt: '', runId: 'run-1' },
    messages: [],
    approvals: [],
    liveText: '',
    cursor: 0,
  }
  const options: QueueOptions = {
    dataDir,
    detail: async () => structuredClone(detail),
    head: async () => {
      const { messages: _messages, ...head } = await options.detail('task')
      return head
    },
    check: vi.fn(async () => {}),
    beforeEnqueue: vi.fn(async () => {}),
    changed: vi.fn(),
    send: vi.fn(async () => {
      detail.summary.status = 'running'
      detail.summary.runId = randomUUID()
      delete detail.summary.runOutcome
    }),
  }
  return { dataDir, detail, options, queue: await PromptQueues.open(options) }
}
const input = (prompt = 'Next') => ({ prompt, requestId: randomUUID() })
const completed = (detail: TaskDetail) => {
  detail.summary.status = 'idle'
  detail.summary.runOutcome = 'completed'
}

describe('persistent Host prompt queues', () => {
  it('knows a device’s queued request in any session, so a release of reserved uploads leaves it alone', async () => {
    const { queue } = await fixture()
    const queued = input('Later')
    await queue.submit(actor, 'task', queued)
    expect(queue.knowsRequest('device', queued.requestId)).toBe(true)
    expect(queue.knowsRequest('other-device', queued.requestId)).toBe(false)
    expect(queue.knowsRequest('device', randomUUID())).toBe(false)
  })
  it('refuses an item it could not read back, before anything is written, so the Host still starts', async () => {
    const { queue, dataDir, detail, options } = await fixture()
    await queue.submit(actor, 'task', input('Kept'))
    const before = await readFile(join(dataDir, 'queues.json'), 'utf8')
    await expect(queue.submit(actor, 'task', input('x'.repeat(16_001)))).rejects.toMatchObject({ status: 400, code: 'queue-item-invalid' })
    // The same on a session at rest, where the item would be sent at once.
    detail.summary.status = 'idle'
    const other = await PromptQueues.open({ ...options, dataDir: await mkdtemp(join(tmpdir(), 'latch-queue-')) })
    await expect(other.submit(actor, 'task', input('x'.repeat(16_001)))).rejects.toMatchObject({ code: 'queue-item-invalid' })
    expect(options.beforeEnqueue).toHaveBeenCalledTimes(1)
    expect(await readFile(join(dataDir, 'queues.json'), 'utf8')).toBe(before)
    expect((await PromptQueues.open(options)).view('task').map(item => item.text)).toEqual(['Kept'])
  })
  it('drops the receipt of a message sent at once that the session refused before taking it, so only one way to send it remains', async () => {
    for (const refusal of [
      new AppError(503, 'agent-start-failed', 'Flaky 启动失败'),
      new AppError(503, 'audit-unavailable', '审计记录暂时无法保存'),
      new AppError(409, 'queue-context-changed', '设置已改变'),
    ]) {
      const { queue, detail, options, dataDir } = await fixture()
      detail.summary.status = 'idle'
      vi.mocked(options.send).mockRejectedValueOnce(refusal)
      const body = input('Now')
      await expect(queue.submit(actor, 'task', body)).rejects.toBe(refusal)
      // Nothing visible to retry, nothing on disk: the client's own 重试 is the only way left.
      expect(queue.view('task')).toEqual([])
      expect(queue.knows('task', actor.deviceId, body.requestId)).toBe(false)
      expect(JSON.parse(await readFile(join(dataDir, 'queues.json'), 'utf8')).items).toEqual([])
    }
  })
  it('answers an unlisted 503 and keeps the item when the refused message’s receipt cannot be deleted', async () => {
    const { queue, detail, options, dataDir } = await fixture()
    detail.summary.status = 'idle'
    vi.mocked(options.send).mockImplementationOnce(async () => {
      // The receipt is on disk; the folder turns read-only before it can be deleted.
      await chmod(dataDir, 0o500)
      throw new AppError(503, 'agent-start-failed', 'Flaky 启动失败')
    })
    try {
      await expect(queue.submit(actor, 'task', input('Kept'))).rejects.toMatchObject({ status: 503, code: 'queue-send-unknown' })
    } finally {
      await chmod(dataDir, 0o700)
    }
    // Still there to retry in the queue: the client keeps its requestId rather than sending the text a second way.
    expect(queue.view('task').map(item => item.text)).toEqual(['Kept'])
    expect(JSON.parse(await readFile(join(dataDir, 'queues.json'), 'utf8')).items.map((item: { text?: string }) => item.text)).toEqual([
      'Kept',
    ])
  })
  it('keeps a message sent at once as unconfirmed, with no definite code, when the session may have taken it', async () => {
    const { queue, detail, options } = await fixture()
    detail.summary.status = 'idle'
    vi.mocked(options.send).mockRejectedValueOnce(new AppError(503, 'storage-unavailable', '持久化失败'))
    await expect(queue.submit(actor, 'task', input('Maybe'))).rejects.toMatchObject({ code: 'storage-unavailable' })
    expect(queue.view('task')).toMatchObject([{ text: 'Maybe', state: 'parked', reason: '发送结果未确认，请重试这一项' }])
  })
  it('keeps a long queue in order across restart, deduplicates retries and keeps authority private', async () => {
    const { queue, dataDir, options } = await fixture()
    const body = input()
    expect(await queue.submit(actor, 'task', body)).toEqual(await queue.submit(actor, 'task', body))
    await expect(queue.submit(actor, 'task', { ...body, prompt: 'Different' })).rejects.toMatchObject({ code: 'request-conflict' })
    const tail = Array.from({ length: 63 }, (_, i) => input('Later ' + i))
    await Promise.all(tail.map(item => queue.submit(actor, 'task', item)))
    const order = [body, ...tail].map(item => item.prompt)
    expect(queue.view('task').map(row => row.text)).toEqual(order)
    const reopened = await PromptQueues.open(options)
    await reopened.submit(actor, 'task', tail[5]!)
    expect(reopened.view('task').map(row => row.text)).toEqual(order)
    expect(reopened.view('task').every(row => row.state === 'parked')).toBe(true)
    expect(JSON.stringify(queue.view('task'))).not.toContain('deviceId')
    expect((await stat(join(dataDir, 'queues.json'))).mode & 0o777).toBe(0o600)
  })
  it('keeps reserved uploads recoverable when the queue write fails after the reservation', async () => {
    const { queue, dataDir, options } = await fixture()
    options.holdAttachments = vi.fn(async () => {})
    options.releaseAttachments = vi.fn(async () => {})
    const body = { ...input('later'), attachmentIds: ['A'.repeat(22)] }
    const file = join(dataDir, 'queues.json')
    await mkdir(file)
    await expect(queue.submit(actor, 'task', body)).rejects.toMatchObject({ code: 'queue-save-unknown' })
    expect(queue.view('task')).toMatchObject([{ state: 'parked', attachmentCount: 1 }])
    expect(queue.holdsUpload(actor.deviceId, body.requestId)).toBe(true)
    expect(options.releaseAttachments).not.toHaveBeenCalled()
    await rm(file, { recursive: true })
    await queue.submit(actor, 'task', body)
    expect(options.holdAttachments).toHaveBeenCalledTimes(1)
    expect((await PromptQueues.open(options)).view('task')).toMatchObject([{ state: 'parked', attachmentCount: 1 }])
    await queue.remove('task', queue.view('task')[0]!.id)
    expect(options.releaseAttachments).toHaveBeenCalledTimes(1)
    expect(queue.holdsUpload(actor.deviceId, body.requestId)).toBe(false)
  })
  it('keeps both sets of uploads through an uncertain edit, then releases only the removed files on retry', async () => {
    const { queue, options, dataDir } = await fixture()
    const hold = vi.fn<NonNullable<QueueOptions['holdAttachments']>>(async () => {})
    options.holdAttachments = hold
    options.releaseAttachments = vi.fn(async () => {})
    const oldId = 'A'.repeat(22),
      newId = 'B'.repeat(22)
    const original = { ...input(), attachmentIds: [oldId] }
    const editor = { ...actor, deviceId: 'editor' }
    await queue.submit(actor, 'task', original)
    const id = queue.view('task')[0]!.id
    const file = join(dataDir, 'queues.json')
    await rm(file)
    await mkdir(file)
    const edit = () => queue.edit('task', id, { text: '', attachmentIds: [newId], contentRevision: 0 }, editor)
    await expect(edit()).rejects.toMatchObject({ code: 'queue-save-unknown' })
    const editRequest = hold.mock.calls[1]![3]
    expect(queue.holdsUpload(actor.deviceId, original.requestId)).toBe(true)
    expect(queue.holdsUpload(editor.deviceId, editRequest)).toBe(true)
    expect(options.releaseAttachments).not.toHaveBeenCalled()
    await rm(file, { recursive: true })
    await edit()
    expect(options.releaseAttachments).toHaveBeenCalledWith(expect.objectContaining(actor), 'task', [oldId], original.requestId)
    expect(queue.holdsUpload(actor.deviceId, original.requestId)).toBe(false)
    const reopened = await PromptQueues.open(options)
    expect(reopened.holdsUpload(editor.deviceId, editRequest)).toBe(true)
    expect(reopened.heldAttachmentIds('task')).toEqual([newId])
    await reopened.remove('task', id)
    expect(options.releaseAttachments).toHaveBeenCalledWith(editor, 'task', [newId], editRequest)
  })
  it.each([
    { change: 'text', before: 'Original', after: 'Edited', ids: [] },
    { change: 'file order', before: 'Original', after: 'Original', ids: ['A'.repeat(22), 'B'.repeat(22)] },
  ])('parks an uncertain $change edit with no new upload and retries the exact revision', async ({ before, after, ids }) => {
    const { queue, detail, options, dataDir } = await fixture()
    options.holdAttachments = vi.fn(async () => {})
    await queue.submit(actor, 'task', { ...input(before), attachmentIds: ids })
    const id = queue.view('task')[0]!.id
    const file = join(dataDir, 'queues.json')
    await rm(file)
    await mkdir(file)
    const edit = () => queue.edit('task', id, { text: after, attachmentIds: ids.toReversed(), contentRevision: 0 }, actor)
    await expect(edit()).rejects.toMatchObject({ code: 'queue-save-unknown' })
    completed(detail)
    await queue.changed('task')
    expect(options.send).not.toHaveBeenCalled()
    expect(queue.view('task')).toMatchObject([{ state: 'parked', text: after, contentRevision: 1 }])
    await rm(file, { recursive: true })
    await edit()
    const reopened = await PromptQueues.open(options)
    expect(reopened.view('task')).toMatchObject([{ state: 'parked', text: after, contentRevision: 1 }])
    expect(reopened.heldAttachmentIds('task')).toEqual(ids.toReversed())
  })
  it('checks the device that added a file even after a later text edit by another device', async () => {
    const { queue, detail, options } = await fixture()
    options.holdAttachments = vi.fn(async () => {})
    const editor = { ...actor, deviceId: 'file-editor' }
    await queue.submit(actor, 'task', input())
    const id = queue.view('task')[0]!.id
    await queue.edit('task', id, { text: '', attachmentIds: ['A'.repeat(22)], contentRevision: 0 }, editor)
    await queue.edit('task', id, 'Use this file', actor)
    vi.mocked(options.check).mockImplementation(async source => {
      if (source.deviceId === editor.deviceId) throw new AppError(403, 'device-revoked', '已撤销')
    })
    completed(detail)
    await queue.changed('task')
    expect(options.send).not.toHaveBeenCalled()
    expect(queue.view('task')[0]?.state).toBe('dropped')
    await expect(queue.edit('task', id, 'Do not send', actor)).rejects.toMatchObject({ code: 'queue-settled' })
  })
  it('retains attachment-only input across restart and sends edited text with the original upload claim', async () => {
    const { queue, detail, options } = await fixture()
    options.holdAttachments = vi.fn(async () => {})
    options.releaseAttachments = vi.fn(async () => {})
    const attachmentIds = ['A'.repeat(22)]
    const body = { ...input(''), attachmentIds }
    await queue.submit(actor, 'task', body)
    const [item] = queue.view('task')
    expect(item).toMatchObject({ text: '', attachmentCount: 1 })
    expect(item!.canSteer).toBeUndefined()
    await expect(queue.submit(actor, 'task', { ...body, attachmentIds: ['B'.repeat(22)] })).rejects.toMatchObject({
      code: 'request-conflict',
    })
    expect(options.holdAttachments).toHaveBeenCalledTimes(1)
    await queue.edit('task', item!.id, 'Check the screenshot', actor)
    await queue.close()
    const resumed = await PromptQueues.open(options)
    expect(resumed.heldAttachmentIds('task')).toEqual(attachmentIds)
    completed(detail)
    await resumed.send('task', item!.id)
    expect(options.send).toHaveBeenCalledWith(
      expect.anything(),
      'task',
      expect.objectContaining({ text: 'Check the screenshot', attachmentIds, attachmentRequestId: body.requestId }),
    )
    expect(resumed.heldAttachmentIds('task')).toEqual([])
    const other = { ...input('remove'), attachmentIds }
    await resumed.submit(actor, 'task', other)
    await resumed.remove('task', resumed.view('task')[0]!.id)
    expect(options.releaseAttachments).toHaveBeenCalledWith(expect.objectContaining(actor), 'task', attachmentIds, other.requestId)
  })
  it('keeps an explicit team request on its own turn across a queue restart', async () => {
    const { queue, detail, options } = await fixture()
    options.steer = vi.fn(async () => 'injected' as const)
    const body = input('Split the work')
    await queue.submit(actor, 'task', { ...body, teamRequest: true })
    await expect(queue.submit(actor, 'task', body)).rejects.toMatchObject({ code: 'request-conflict' })
    await queue.close()
    const resumed = await PromptQueues.open(options)
    const [item] = resumed.view('task')
    expect(item?.canSteer).toBeUndefined()
    completed(detail)
    await resumed.send('task', item!.id)
    expect(options.send).toHaveBeenCalledWith(
      expect.anything(),
      'task',
      expect.objectContaining({ requestId: body.requestId, teamRequest: true }),
    )
  })
  it('drains FIFO one successful run at a time, passing the original request identity and queue timestamp', async () => {
    const { queue, detail, options } = await fixture()
    const first = input('First'),
      second = input('Second')
    await queue.submit(actor, 'task', first)
    await queue.submit(actor, 'task', second)
    const queuedAt = queue.view('task')[0]!.queuedAt
    completed(detail)
    await queue.changed('task')
    expect(options.send).toHaveBeenCalledTimes(1)
    expect(options.send).toHaveBeenLastCalledWith(
      expect.objectContaining(actor),
      'task',
      expect.objectContaining({ text: 'First', requestId: first.requestId, queuedAt }),
    )
    expect(queue.view('task').map(item => item.text)).toEqual(['Second'])
    completed(detail)
    await queue.changed('task')
    expect(options.send).toHaveBeenCalledTimes(2)
    expect(queue.view('task')).toEqual([])
    expect(await queue.submit(actor, 'task', first)).toEqual({ accepted: true })
    expect(options.send).toHaveBeenCalledTimes(2)
  })
  it('keeps a late upload in order between completion and dispatch of the next prompt', async () => {
    const { queue, detail, options } = await fixture()
    options.holdAttachments = vi.fn(async () => {})
    const phone: QueueActor = { ...actor, listener: 'native-direct', nativeWindowHash: 'a'.repeat(64) }
    const first = input('First')
    const upload = { ...input('Photo'), attachmentIds: ['A'.repeat(22)] }
    await queue.submit(phone, 'task', first)
    completed(detail)
    await queue.submit(phone, 'task', upload)
    expect(queue.view('task').map(row => row.state)).toEqual(['waiting', 'waiting'])
    expect(options.send).not.toHaveBeenCalled()
    await queue.changed('task')
    expect(options.send).toHaveBeenCalledOnce()
    completed(detail)
    await queue.changed('task')
    const deliveries = vi.mocked(options.send).mock.calls
    expect(deliveries.map(([, , sent]) => sent.requestId)).toEqual([first.requestId, upload.requestId])
    expect(deliveries.every(([writer]) => isQueuedDeliveryWriter(writer))).toBe(true)
    expect(deliveries[1]![2].attachmentIds).toEqual(upload.attachmentIds)
    expect(queue.view('task')).toEqual([])
  })
  it.each(['automatic', 'manual'])('settles an accepted %s prompt if reading its new run fails', async mode => {
    const { queue, detail, options } = await fixture()
    const first = input('Delivered')
    await queue.submit(actor, 'task', first)
    await queue.submit(actor, 'task', input('Later'))
    const id = queue.view('task')[0]!.id
    const read = vi.spyOn(options, 'detail')
    vi.mocked(options.send).mockImplementationOnce(async () => {
      read.mockRejectedValueOnce(new Error('session temporarily unreadable'))
    })
    completed(detail)
    if (mode === 'manual') {
      await queue.stopped('task')
      await queue.send('task', id)
    } else await queue.changed('task')
    expect(queue.lookup('task', { id })?.state).toBe('sent')
    expect(queue.view('task')).toMatchObject([{ text: 'Later', state: 'parked' }])
    await queue.changed('task')
    const reopened = await PromptQueues.open(options)
    expect(await reopened.submit(actor, 'task', first)).toEqual({ accepted: true })
    expect(reopened.view('task')).toEqual(queue.view('task'))
    expect(options.send).toHaveBeenCalledOnce()
  })
  it('reads nothing for a queue that cannot move, waits for no other session and folds calls that wait for the lock', async () => {
    const { queue, detail, options } = await fixture()
    const read = vi.spyOn(options, 'detail')
    await queue.submit(actor, 'task', input('First'))
    expect(queue.view('task')[0]!.state).toBe('waiting')
    read.mockClear()
    // Another session, or this one while its run goes on, has nothing that can move.
    await queue.changed('other')
    await queue.changed('task', true)
    expect(read).not.toHaveBeenCalled()
    let reached!: () => void, release!: () => void
    const atGate = new Promise<void>(resolve => {
        reached = resolve
      }),
      gate = new Promise<void>(resolve => {
        release = resolve
      })
    vi.mocked(options.beforeEnqueue).mockImplementationOnce(async () => {
      reached()
      await gate
    })
    const later = queue.submit(actor, 'task', input('Later'))
    await atGate
    read.mockClear()
    await expect(queue.changed('other')).resolves.toBeUndefined()
    completed(detail)
    const first = queue.changed('task'),
      second = queue.changed('task', false)
    expect(second).toBe(first)
    release()
    await later
    await first
    // One read to settle the turn and one after sending it; the folded call reads nothing more.
    expect(read).toHaveBeenCalledTimes(2)
    expect(options.send).toHaveBeenCalledTimes(1)
    expect(queue.view('task').map(item => [item.text, item.state])).toEqual([['Later', 'waiting']])
  })
  it('reads a steer that awaits confirmation even while the run goes on', async () => {
    const { queue, detail, options } = await fixture()
    options.steer = vi.fn(async () => {
      throw new AppError(409, 'steer-unknown', 'Lost reply')
    })
    detail.steer = true
    await queue.submit(actor, 'task', input('May have arrived'))
    const [item] = queue.view('task')
    const authorize = async () => {}
    await expect(queue.steer('task', item!.id, { runId: 'run-1', contentRevision: 0 }, actor, authorize)).rejects.toMatchObject({
      code: 'steer-unknown',
    })
    expect(queue.view('task')).toMatchObject([{ delivery: 'steer-unknown' }])
    const requestId = vi.mocked(options.steer).mock.calls[0]![2].requestId
    detail.messages.push({ id: 'steer', role: 'user', text: 'May have arrived', requestId, steered: true, createdAt: '' })
    await queue.changed('task', true)
    expect(queue.view('task')).toEqual([])
  })
  it('reads a steer that awaits confirmation again only once the detail its caller read holds its message', async () => {
    const { queue, detail, options } = await fixture()
    options.steer = vi.fn(async () => {
      throw new AppError(409, 'steer-unknown', 'Lost reply')
    })
    detail.steer = true
    await queue.submit(actor, 'task', input('May have arrived'))
    const [item] = queue.view('task')
    await expect(queue.steer('task', item!.id, { runId: 'run-1', contentRevision: 0 }, actor, async () => {})).rejects.toMatchObject({
      code: 'steer-unknown',
    })
    expect(queue.awaitsSteer('task')).toBe(true)
    expect(queue.awaitsSteer('other')).toBe(false)
    const read = vi.spyOn(options, 'detail')
    read.mockClear()
    // Streamed chunks of the run that hold no new message read nothing.
    for (const liveText of ['a', 'ab', 'abc']) await queue.changed('task', true, { ...structuredClone(detail), liveText })
    expect(read).not.toHaveBeenCalled()
    expect(queue.awaitsSteer('task')).toBe(true)
    const requestId = vi.mocked(options.steer).mock.calls[0]![2].requestId
    detail.messages.push({ id: 'steer', role: 'user', text: 'May have arrived', requestId, steered: true, createdAt: '' })
    await queue.changed('task', true, structuredClone(detail))
    expect(read).toHaveBeenCalledOnce()
    expect(queue.view('task')).toEqual([])
    expect(queue.awaitsSteer('task')).toBe(false)
  })
  it('changes the observed order exactly once and restores the same order after a restart', async () => {
    const { queue, options } = await fixture()
    for (const words of ['A', 'B', 'C']) await queue.submit(actor, 'task', input(words))
    const before = queue.view('task').map(item => item.id)
    const after = before.toReversed()
    const authorize = vi.fn(async () => {})
    const audit = vi.fn(async () => {})
    const change = { baseOrder: before, order: after, baseRevision: 0 }
    await queue.reorder('task', change, authorize, audit)
    await queue.reorder('task', change, authorize, audit)
    expect(audit).toHaveBeenCalledTimes(1)
    await expect(queue.reorder('task', { ...change, order: [before[1]!, before[0]!, before[2]!] }, authorize)).rejects.toMatchObject({
      code: 'queue-order',
    })
    await expect(queue.reorder('task', { ...change, order: [before[1]!, before[1]!, before[0]!] }, authorize)).rejects.toMatchObject({
      status: 400,
    })
    const reopened = await PromptQueues.open(options)
    expect(reopened.view('task').map(item => item.text)).toEqual(['C', 'B', 'A'])
    await reopened.reorder('task', { order: before, baseOrder: after, baseRevision: 1 }, authorize)
    await expect(reopened.reorder('task', change, authorize)).rejects.toMatchObject({ code: 'queue-order' })
    await reopened.submit(actor, 'task', input('D'))
    await reopened.remove('task', before[0]!)
    expect(reopened.view('task').map(item => item.orderRevision)).toEqual([2, 2, 2])
    for (const item of reopened.view('task')) await reopened.remove('task', item.id)
    await reopened.submit(actor, 'task', input('E'))
    expect(reopened.view('task')[0]!.orderRevision ?? 0).toBe(0)
    await expect(reopened.reorder('task', change, authorize)).rejects.toMatchObject({ code: 'queue-order' })
  })

  it('authorizes after taking the lock even to acknowledge an unchanged order or report a conflict', async () => {
    const { queue } = await fixture()
    for (const words of ['A', 'B', 'C']) await queue.submit(actor, 'task', input(words))
    const baseOrder = queue.view('task').map(item => item.id)
    const change = { baseOrder, order: baseOrder.toReversed(), baseRevision: 0 }
    let release!: () => void
    const audit = vi.fn(
      () =>
        new Promise<void>(resolve => {
          release = resolve
        }),
    )
    const writing = queue.reorder('task', change, async () => {}, audit)
    await vi.waitFor(() => expect(audit).toHaveBeenCalledOnce())
    let allowed = true
    const authorize = async () => {
      if (!allowed) throw new AppError(403, 'scope-required', 'No run')
    }
    const repeat = queue.reorder('task', change, authorize, audit)
    const stale = queue.reorder('task', { ...change, order: [baseOrder[1]!, baseOrder[0]!, baseOrder[2]!] }, authorize, audit)
    allowed = false
    release()
    await writing
    const answers = await Promise.allSettled([repeat, stale])
    for (const answer of answers) expect(answer).toMatchObject({ status: 'rejected', reason: { code: 'scope-required' } })
    expect(audit).toHaveBeenCalledTimes(1)
    allowed = true
    await expect(
      queue.reorder('task', { baseOrder: change.order, order: baseOrder, baseRevision: 1 }, authorize, async () => {
        allowed = false
      }),
    ).rejects.toMatchObject({ code: 'scope-required' })
    expect(queue.view('task').map(item => item.id)).toEqual(change.order)
  })

  it('steers the selected item once even when automatic FIFO delivery and a duplicate request arrive during the steer', async () => {
    const { queue, detail, options } = await fixture()
    let accept!: () => void
    options.steer = vi.fn(
      () =>
        new Promise<'injected'>(resolve => {
          accept = () => resolve('injected')
        }),
    )
    detail.steer = true
    await queue.submit(actor, 'task', input('After the turn'))
    const original = input('During the turn')
    await queue.submit(actor, 'task', original)
    const second = queue.view('task')[1]!
    const send = () => queue.steer('task', second.id, { runId: 'run-1', contentRevision: 0 }, actor, async () => {})
    const first = send()
    await vi.waitFor(() => expect(options.steer).toHaveBeenCalledOnce())
    completed(detail)
    delete detail.steer
    const drain = queue.changed('task')
    const retry = send()
    accept()
    await Promise.all([first, drain, retry])
    const delivery = vi.mocked(options.steer).mock.calls[0]![2]
    expect(delivery).toMatchObject({ text: original.prompt, runId: 'run-1', queuedAt: second.queuedAt })
    expect(delivery.requestId).not.toBe(original.requestId)
    expect(queue.lookup('task', { requestId: original.requestId })).toMatchObject({ state: 'sent', sendRequestId: delivery.requestId })
    expect(options.steer).toHaveBeenCalledTimes(1)
    expect(vi.mocked(options.send).mock.calls.map(call => call[2].text)).toEqual(['After the turn'])
    expect(queue.view('task')).toEqual([])
  })

  it('keeps the original order and delivery IDs on a stale turn, an unsupported item or a definite refusal', async () => {
    const { queue, detail, options } = await fixture()
    options.steer = vi.fn(async () => 'prompt-required' as const)
    detail.steer = true
    const a = input('With this model'),
      b = input('During the turn')
    await queue.submit(actor, 'task', { ...a, model: { providerId: 'p', model: 'm' } })
    await queue.submit(actor, 'task', b)
    const [first, second] = queue.view('task')
    const steer = (id: string, runId = 'run-1') => queue.steer('task', id, { runId, contentRevision: 0 }, actor, async () => {})
    expect(first!.canSteer).toBeUndefined()
    expect(second!.canSteer).toBe(true)
    await expect(steer(first!.id)).rejects.toMatchObject({ code: 'queue-steer-unavailable' })
    await expect(steer(second!.id, 'old-run')).rejects.toMatchObject({ code: 'queue-steer-unavailable' })
    options.canSteer = () => false
    expect(queue.view('task')[1]!.canSteer).toBeUndefined()
    await expect(steer(second!.id)).rejects.toMatchObject({ code: 'queue-steer-unavailable' })
    expect(options.steer).not.toHaveBeenCalled()
    options.canSteer = () => true
    await expect(steer(second!.id)).rejects.toMatchObject({ code: 'queue-steer-unavailable' })
    vi.mocked(options.steer).mockRejectedValueOnce(new AppError(409, 'steer-failed', 'Refused'))
    await expect(steer(second!.id)).rejects.toMatchObject({ code: 'steer-failed' })
    expect(queue.view('task')).toEqual([first, second])
    expect(queue.lookup('task', { id: second!.id })?.sendRequestId).toBe(b.requestId)
    expect(options.send).not.toHaveBeenCalled()
  })

  it('keeps held attachments queued on a text-only turn and settles a lost attachment steer only with matching files', async () => {
    const { queue, detail, options } = await fixture()
    const ids = ['A'.repeat(22), 'B'.repeat(22)]
    const body = { ...input(''), attachmentIds: ids }
    options.holdAttachments = vi.fn(async () => {})
    options.bindAttachments = vi.fn(async () => {})
    options.steer = vi.fn(async () => {
      throw new AppError(409, 'steer-unknown', 'Lost reply')
    })
    detail.steer = true
    await queue.submit(actor, 'task', body)
    const [item] = queue.view('task')
    expect(item?.canSteer).toBeUndefined()
    const send = () => queue.steer('task', item!.id, { runId: 'run-1', contentRevision: 0 }, actor, async () => {})
    await expect(send()).rejects.toMatchObject({ code: 'queue-steer-unavailable' })
    detail.steerAttachments = true
    await expect(send()).rejects.toMatchObject({ code: 'steer-unknown' })
    expect(queue.holdsUpload(actor.deviceId, body.requestId)).toBe(true)
    const delivery = vi.mocked(options.steer).mock.calls[0]![2]
    expect(delivery).toMatchObject({ attachmentRequestId: body.requestId, attachmentIds: ids })
    const message: TaskDetail['messages'][number] = {
      id: 'steer',
      role: 'user',
      text: '',
      requestId: delivery.requestId,
      steered: true,
      createdAt: '',
    }
    detail.messages.push(message)
    await expect(send()).rejects.toMatchObject({ code: 'steer-unknown' })
    expect(options.bindAttachments).not.toHaveBeenCalled()
    message.attachments = ids.map(id => ({ id, kind: 'text', name: 'note.txt', mime: 'text/plain', size: 2, sha256: 'c'.repeat(64) }))
    await send()
    expect(options.bindAttachments).toHaveBeenCalledWith(expect.objectContaining(actor), 'task', ids)
    expect(queue.holdsUpload(actor.deviceId, body.requestId)).toBe(false)
    expect(options.steer).toHaveBeenCalledOnce()
  })

  it('never requeues an injected steer when its attachment publication is refused', async () => {
    const { queue, detail, options } = await fixture()
    detail.steer = true
    detail.steerAttachments = true
    options.holdAttachments = vi.fn(async () => {})
    options.steer = vi.fn(async () => 'injected' as const)
    options.bindAttachments = vi.fn(async () => {
      throw new AppError(409, 'queue-paused', 'window expired')
    })
    await queue.submit(actor, 'task', { ...input(), attachmentIds: ['A'.repeat(22)] })
    const id = queue.view('task')[0]!.id
    await expect(queue.steer('task', id, { runId: 'run-1', contentRevision: 0 }, actor, async () => {})).rejects.toMatchObject({
      code: 'steer-unknown',
    })
    completed(detail)
    await queue.changed('task')
    expect(queue.view('task')).toMatchObject([{ id, delivery: 'steer-unknown' }])
    expect(options.send).not.toHaveBeenCalled()
  })
  it('keeps an unknown steer out of fresh turns across restart and settles only from its own user message', async () => {
    const { queue, detail, options } = await fixture()
    options.steer = vi.fn(async () => {
      throw new AppError(409, 'steer-unknown', 'Lost reply')
    })
    detail.steer = true
    await queue.submit(actor, 'task', input('May have arrived'))
    await queue.submit(actor, 'task', input('Later'))
    const [first, second] = queue.view('task').map(item => item.id) as [string, string]
    const authorize = async () => {}
    await expect(queue.steer('task', first, { runId: 'run-1', contentRevision: 0 }, actor, authorize)).rejects.toMatchObject({
      code: 'steer-unknown',
    })
    const reopened = await PromptQueues.open(options)
    expect(reopened.view('task')).toMatchObject([{ state: 'parked', delivery: 'steer-unknown' }, { state: 'parked' }])
    await expect(reopened.steer('task', first, { runId: 'run-1', contentRevision: 1 }, actor, authorize)).rejects.toMatchObject({
      code: 'queue-content-changed',
    })
    completed(detail)
    delete detail.steer
    await expect(
      reopened.reorder('task', { baseOrder: [first, second], order: [second, first], baseRevision: 0 }, authorize),
    ).rejects.toMatchObject({ code: 'queue-order' })
    await expect(reopened.send('task', first)).rejects.toMatchObject({ code: 'steer-unknown' })
    await expect(reopened.steer('task', first, { runId: 'run-1', contentRevision: 0 }, actor, authorize)).rejects.toMatchObject({
      code: 'steer-unknown',
    })
    const requestId = vi.mocked(options.steer).mock.calls[0]![2].requestId
    detail.messages.push({ id: 'other', role: 'user', text: 'May have arrived', requestId: randomUUID(), steered: true, createdAt: '' })
    await reopened.changed('task')
    expect(reopened.view('task')).toHaveLength(2)
    detail.messages.push({ id: 'steer', role: 'user', text: 'May have arrived', requestId, steered: true, createdAt: '' })
    expect((await PromptQueues.open(options)).view('task').map(item => item.id)).toEqual([second])
    await reopened.changed('task')
    await reopened.steer('task', first, { runId: 'run-1', contentRevision: 0 }, actor, authorize)
    expect(reopened.view('task')).toMatchObject([{ id: second, state: 'parked' }])
    expect(options.steer).toHaveBeenCalledTimes(1)
    expect(options.send).not.toHaveBeenCalled()
  })

  it('steers only the version the person read, including on replay after restart', async () => {
    const { queue, detail, options } = await fixture()
    options.steer = vi.fn(async () => 'injected' as const)
    detail.steer = true
    await queue.submit(actor, 'task', input('A'))
    const first = queue.view('task')[0]!
    await queue.edit('task', first.id, 'B', actor)
    const edited = queue.view('task')[0]!
    expect(edited.contentRevision).toBe(1)
    const stale = { runId: 'run-1', contentRevision: first.contentRevision ?? 0 },
      seen = { runId: 'run-1', contentRevision: edited.contentRevision! }
    const steer = (q: PromptQueues, input: typeof stale) => q.steer('task', first.id, input, actor, async () => {})
    await expect(steer(queue, stale)).rejects.toMatchObject({ code: 'queue-content-changed' })
    expect(options.steer).not.toHaveBeenCalled()
    await steer(queue, seen)
    const reopened = await PromptQueues.open(options)
    await expect(steer(reopened, stale)).rejects.toMatchObject({ code: 'queue-content-changed' })
    await steer(reopened, seen)
    expect(options.steer).toHaveBeenCalledOnce()
    expect(vi.mocked(options.steer).mock.calls[0]![2].text).toBe('B')
  })

  it('requires the operator and all queue writer checks before steering edited text', async () => {
    const { queue, detail, options } = await fixture()
    detail.steer = true
    options.steer = vi.fn(async () => 'injected' as const)
    await queue.submit(actor, 'task', input('Before'))
    const id = queue.view('task')[0]!.id
    const editor = { ...actor, deviceId: 'editor' },
      operator = { ...actor, deviceId: 'operator' }
    await queue.edit('task', id, 'After', editor)
    const allowed = vi.fn(async () => {})
    const revoked = new AppError(403, 'scope-required', 'No run')
    allowed.mockRejectedValueOnce(revoked)
    await expect(queue.steer('task', id, { runId: 'run-1', contentRevision: 1 }, operator, allowed)).rejects.toBe(revoked)
    expect(queue.view('task')[0]!.state).toBe('waiting')
    vi.mocked(options.check).mockImplementation(async writer => {
      if (writer.deviceId === editor.deviceId) throw revoked
    })
    await expect(queue.steer('task', id, { runId: 'run-1', contentRevision: 1 }, operator, allowed)).rejects.toMatchObject({
      code: 'queue-paused',
    })
    expect(queue.view('task')[0]!.state).toBe('dropped')
    expect(options.steer).not.toHaveBeenCalled()
  })
  it.each(['failed', 'cancelled', 'interrupted'] as const)(
    'parks after %s and resumes only after a person sends the first item',
    async status => {
      const { queue, detail, options } = await fixture()
      await queue.submit(actor, 'task', input('First'))
      await queue.submit(actor, 'task', input('Second'))
      detail.summary.status = status
      detail.summary.runOutcome = status
      await queue.changed('task')
      expect(queue.view('task').every(item => item.state === 'parked')).toBe(true)
      completed(detail)
      await queue.changed('task')
      expect(options.send).not.toHaveBeenCalled()
      await queue.send('task', queue.view('task')[0]!.id)
      expect(options.send).toHaveBeenCalledTimes(1)
      expect(queue.view('task')[0]!.state).toBe('waiting')
    },
  )
  it('does not infer completion from idle, a changed run identity or pending approvals', async () => {
    for (const reason of ['unknown', 'changed', 'approval', 'stopped']) {
      const { queue, detail, options } = await fixture()
      await queue.submit(actor, 'task', input())
      completed(detail)
      if (reason === 'unknown') delete detail.summary.runOutcome
      if (reason === 'changed') detail.summary.runId = 'another-run'
      if (reason === 'approval') detail.approvals = [{} as TaskDetail['approvals'][number]]
      if (reason === 'stopped') await queue.stopped('task')
      await queue.submit(actor, 'task', input('Late'))
      expect(queue.view('task')[1]!.state).toBe('parked')
      await queue.changed('task')
      expect(options.send).not.toHaveBeenCalled()
      expect(queue.view('task').map(row => row.state)).toEqual(['parked', 'parked'])
    }
  })
  it('parks at restart, keeps removals idempotent, and never resurrects an old request', async () => {
    const { queue, dataDir, options } = await fixture()
    const body = input()
    await queue.submit(actor, 'task', body)
    const reopened = await PromptQueues.open(options)
    const item = reopened.view('task')[0]!
    expect(item.state).toBe('parked')
    await reopened.remove('task', item.id)
    await reopened.remove('task', item.id)
    expect(await reopened.submit(actor, 'task', body)).toEqual({ accepted: true })
    expect((await PromptQueues.open(options)).view('task')).toEqual([])
    expect(await readFile(join(dataDir, 'queues.json'), 'utf8')).not.toContain('"text"')
  })
  it('audits before enqueue and rechecks original authority again when a successful run ends', async () => {
    const { queue, detail, options } = await fixture()
    vi.mocked(options.beforeEnqueue).mockRejectedValueOnce(new AppError(503, 'audit-unavailable', 'Unavailable'))
    await expect(queue.submit(actor, 'task', input())).rejects.toMatchObject({ code: 'audit-unavailable' })
    expect(queue.view('task')).toEqual([])
    await queue.submit(actor, 'task', input())
    vi.mocked(options.check).mockRejectedValue(new AppError(403, 'scope-required', 'No run'))
    completed(detail)
    await queue.changed('task')
    expect(options.send).not.toHaveBeenCalled()
    expect(queue.view('task')[0]!.state).toBe('dropped')
    await queue.remove('task', queue.view('task')[0]!.id)
    expect(queue.view('task')).toEqual([])
  })
  it('uses stored phone identities only after admission and checks every editor and uploader during delivery', async () => {
    const { queue, detail, options } = await fixture()
    const phone: QueueActor = { ...actor, listener: 'native-direct', nativeWindowHash: 'a'.repeat(64) }
    const editor: QueueActor = { ...phone, deviceId: 'editor', listener: 'native-relay', nativeWindowHash: 'b'.repeat(64) }
    const files = ['A'.repeat(22), 'B'.repeat(22)]
    options.holdAttachments = vi.fn(async () => {})
    const request = { ...input(), attachmentIds: [files[0]!] }
    await queue.submit(phone, 'task', request)
    const id = queue.view('task')[0]!.id
    await queue.edit('task', id, { text: 'Changed', contentRevision: 0, attachmentIds: files }, editor)
    const check = vi.mocked(options.check)
    expect(check.mock.calls.every(([writer]) => !isQueuedDeliveryWriter(writer))).toBe(true)
    check.mockClear()
    completed(detail)
    await queue.changed('task')
    const [source, , delivery] = vi.mocked(options.send).mock.calls[0]!
    await delivery.authorize?.()
    const groups = queueUploads(source, files, request.requestId)
    expect(groups.map(group => group.actor.deviceId)).toEqual([phone.deviceId, editor.deviceId])
    expect(groups.every(group => isQueuedDeliveryWriter(group.actor))).toBe(true)
    expect(check.mock.calls.map(([writer]) => writer.deviceId)).toEqual(['device', 'editor', 'editor', 'editor', 'editor'])
    expect(check.mock.calls.every(([writer]) => isQueuedDeliveryWriter(writer))).toBe(true)
    expect([phone, editor].some(isQueuedDeliveryWriter)).toBe(false)
    expect(delivery.text).toBe('Changed')
    expect(queue.view('task')).toEqual([])
  })
  it.each(['restart', 'stop'])('resumes the full phone queue once from the desktop after %s', async reason => {
    const { queue, detail, options } = await fixture()
    const phone: QueueActor = { ...actor, deviceId: 'phone', listener: 'native-direct', nativeWindowHash: 'a'.repeat(64) }
    for (const text of ['First', 'Second']) await queue.submit(phone, 'task', input(text))
    if (reason === 'stop') await queue.stopped('task')
    const resumed = reason === 'restart' ? await PromptQueues.open(options) : queue
    vi.mocked(options.check).mockImplementation(async writer => {
      if (writer.deviceId === phone.deviceId && !isQueuedDeliveryWriter(writer)) throw new AppError(409, 'queue-paused', 'window expired')
    })
    completed(detail)
    await resumed.changed('task')
    expect(options.send).not.toHaveBeenCalled()
    const [first, second] = resumed.view('task')
    const authorize = vi.fn(async () => {})
    await resumed.send('task', first!.id, authorize, actor, 0)
    expect(authorize).toHaveBeenCalledOnce()
    expect(resumed.view('task')).toMatchObject([{ id: second!.id, state: 'waiting' }])
    completed(detail)
    await resumed.changed('task')
    await resumed.send('task', first!.id, authorize, actor, 0)
    const deliveries = vi.mocked(options.send).mock.calls
    expect(deliveries.map(([source, , delivery]) => [source.deviceId, delivery.text])).toEqual([
      ['phone', 'First'],
      ['phone', 'Second'],
    ])
    expect(deliveries[0]![2].sender).toBe(actor)
    expect(deliveries[1]![2].sender).toBeUndefined()
    expect(resumed.view('task')).toEqual([])
  })
  it('keeps a native lease private and still parks a writer refusal without rebinding or losing the prompt', async () => {
    const { queue, detail, options, dataDir } = await fixture()
    const native: QueueActor = { ...actor, listener: 'native-direct', nativeWindowHash: 'a'.repeat(64) }
    await queue.submit(native, 'task', input('Native intent'))
    expect(JSON.stringify(queue.view('task'))).not.toContain(native.nativeWindowHash)
    vi.mocked(options.check).mockRejectedValue(new AppError(409, 'queue-paused', 'window expired'))
    completed(detail)
    await queue.changed('task')
    expect(options.send).not.toHaveBeenCalled()
    expect(queue.view('task')[0]).toMatchObject({ text: 'Native intent', state: 'parked' })
    expect(vi.mocked(options.check).mock.calls.at(-1)?.[0].nativeWindowHash).toBe(native.nativeWindowHash)
    const file = join(dataDir, 'queues.json')
    const saved = JSON.parse(await readFile(file, 'utf8'))
    saved.items[0].reason = '验证窗口已变化，请检查后重新加入队列'
    await writeFile(file, JSON.stringify(saved))
    const reopened = await PromptQueues.open(options)
    expect(reopened.view('task')).toEqual(queue.view('task'))
    expect(reopened.view('task')[0]?.reason).toContain('发送第一条')
  })
  it.each(['before', 'during'])('steers a PC edit with a phone attachment when the uploader window expires %s delivery', async phase => {
    const { queue, detail, options } = await fixture()
    const phone: QueueActor = { ...actor, deviceId: 'phone', listener: 'native-direct', nativeWindowHash: 'a'.repeat(64) }
    options.holdAttachments = vi.fn(async () => {})
    options.bindAttachments = vi.fn(async () => {})
    detail.steer = true
    detail.steerAttachments = true
    await queue.submit(actor, 'task', input('First'))
    await queue.submit(actor, 'task', input('Second'))
    const id = queue.view('task')[1]!.id
    const file = 'A'.repeat(22)
    await queue.edit('task', id, { text: 'Second', attachmentIds: [file], contentRevision: 0 }, phone)
    await queue.edit('task', id, 'Edited', actor)
    let expired = phase === 'before'
    vi.mocked(options.check).mockImplementation(async writer => {
      if (expired && writer.deviceId === phone.deviceId && !isQueuedDeliveryWriter(writer))
        throw new AppError(409, 'queue-paused', 'window expired')
    })
    options.steer = vi.fn<NonNullable<QueueOptions['steer']>>(async (_, __, delivery) => {
      expired = true
      await delivery.authorize()
      return 'injected'
    })
    const steer = () => queue.steer('task', id, { runId: 'run-1', contentRevision: 2 }, actor, async () => {})
    await steer()
    await steer()
    expect(options.steer).toHaveBeenCalledOnce()
    const [source, , delivery] = vi.mocked(options.steer).mock.calls[0]!
    expect(delivery).toMatchObject({ text: 'Edited', attachmentIds: [file], sender: actor })
    const uploadedBy = queueUploads(source, [file], delivery.attachmentRequestId!)[0]!.actor
    expect(uploadedBy.deviceId).toBe(phone.deviceId)
    expect(isQueuedDeliveryWriter(uploadedBy)).toBe(true)
    expect(options.bindAttachments).toHaveBeenCalledExactlyOnceWith(uploadedBy, 'task', [file])
    expect(queue.view('task')).toMatchObject([{ text: 'First', state: 'waiting' }])
    completed(detail)
    await queue.changed('task')
    expect(vi.mocked(options.send).mock.calls.map(([, , sent]) => sent.text)).toEqual(['First'])
    expect(queue.view('task')).toEqual([])
  })
  it('accepts legacy steer fields without lending another phone’s window to writers or resuming paused followers', async () => {
    const { queue, detail, options } = await fixture()
    const phone: QueueActor = { ...actor, listener: 'native-direct', nativeWindowHash: 'a'.repeat(64) }
    const verified: QueueActor = { ...phone, deviceId: 'other', listener: 'native-relay', nativeWindowHash: 'b'.repeat(64) }
    const files = ['A'.repeat(22), 'B'.repeat(22)]
    options.holdAttachments = vi.fn(async () => {})
    options.bindAttachments = vi.fn(async () => {})
    options.steer = vi.fn<NonNullable<QueueOptions['steer']>>(async (_, __, delivery) => {
      await delivery.authorize()
      return 'injected'
    })
    detail.steer = true
    detail.steerAttachments = true
    await queue.submit(phone, 'task', { ...input(), attachmentIds: [files[0]!] })
    await queue.submit(phone, 'task', input('Later'))
    const first = queue.view('task')[0]!.id
    await queue.edit('task', first, { text: 'Edited', contentRevision: 0, attachmentIds: files }, phone)
    await queue.stopped('task')
    const checks = vi.mocked(options.check).mockClear()
    const confirmation = { runId: 'run-1', contentRevision: 1, confirmWindow: true as const }
    const authorize = vi.fn(async () => {})
    const steer = () => queue.steer('task', first, confirmation, verified, authorize)
    const expired = new AppError(403, 'native-verification-required', 'expired')
    authorize.mockRejectedValueOnce(expired)
    await expect(steer()).rejects.toBe(expired)
    expect(options.steer).not.toHaveBeenCalled()
    await steer()
    await steer()
    expect(options.steer).toHaveBeenCalledOnce()
    const [source, , delivery] = vi.mocked(options.steer).mock.calls[0]!
    expect(source).toMatchObject(phone)
    expect(delivery.sender).toBe(verified)
    expect(isQueuedDeliveryWriter(delivery.sender)).toBe(false)
    expect(
      checks.mock.calls.every(([writer]) => isQueuedDeliveryWriter(writer) && writer.nativeWindowHash === phone.nativeWindowHash),
    ).toBe(true)
    expect(options.bindAttachments).toHaveBeenCalledTimes(2)
    expect(queue.view('task')).toMatchObject([{ text: 'Later', state: 'parked' }])
    completed(detail)
    await queue.changed('task')
    expect(options.send).not.toHaveBeenCalled()
  })
  it('retains the exact request after unknown delivery and refuses editing until that delivery is resolved', async () => {
    const { queue, detail, options } = await fixture()
    const body = input()
    await queue.submit(actor, 'task', body)
    vi.mocked(options.send).mockRejectedValueOnce(new Error('timeout'))
    completed(detail)
    await queue.changed('task')
    const item = queue.view('task')[0]!
    expect(item).toMatchObject({ state: 'parked', reason: expect.stringContaining('未确认') })
    await expect(queue.edit('task', item.id, 'Changed', actor)).rejects.toMatchObject({ code: 'queue-settled' })
    await queue.send('task', item.id)
    expect(vi.mocked(options.send).mock.calls.map(call => call[2].requestId)).toEqual([body.requestId, body.requestId])
  })
  it('keeps the original request in the queue when steering is refused after a new phone window', async () => {
    const { queue, detail, options } = await fixture()
    const phone: QueueActor = { ...actor, listener: 'native-direct', nativeWindowHash: 'a'.repeat(64) }
    const current: QueueActor = { ...phone, nativeWindowHash: 'b'.repeat(64) }
    detail.steer = true
    options.steer = vi.fn(async () => 'prompt-required' as const)
    await queue.submit(phone, 'task', input())
    const id = queue.view('task')[0]!.id
    vi.mocked(options.check).mockImplementation(async writer => {
      if (!isQueuedDeliveryWriter(writer) && writer.nativeWindowHash !== current.nativeWindowHash)
        throw new AppError(409, 'queue-paused', 'window expired')
    })
    await expect(
      queue.steer('task', id, { runId: 'run-1', contentRevision: 0, confirmWindow: true }, current, async () => {}),
    ).rejects.toMatchObject({ code: 'queue-steer-unavailable' })
    expect(queue.view('task')).toMatchObject([{ id, state: 'waiting' }])
    const original = queue.lookup('task', { id })
    completed(detail)
    await queue.changed('task')
    expect(options.send).toHaveBeenCalledOnce()
    expect(vi.mocked(options.send).mock.calls[0]![2].requestId).toBe(original!.sendRequestId)
    expect(queue.view('task')).toEqual([])
  })
  it('never treats a manual timeout as acceptance or unlocks an uncertain message after losing the window', async () => {
    const { queue, detail, options } = await fixture()
    const phone: QueueActor = { ...actor, listener: 'native-relay', nativeWindowHash: 'a'.repeat(64) }
    const body = input()
    await queue.submit(phone, 'task', body)
    await queue.stopped('task')
    const id = queue.view('task')[0]!.id
    completed(detail)
    const send = () => queue.send('task', id, async () => {}, phone)
    vi.mocked(options.send).mockRejectedValueOnce(new Error('timeout'))
    await expect(send()).rejects.toMatchObject({ status: 503, code: 'queue-send-unknown' })
    vi.mocked(options.check).mockRejectedValueOnce(new AppError(409, 'queue-paused', 'window expired'))
    await expect(send()).rejects.toMatchObject({ code: 'queue-send-unknown' })
    expect(queue.view('task')).toMatchObject([{ id, delivery: 'uncertain' }])
    await expect(queue.edit('task', id, 'Duplicate', phone)).rejects.toMatchObject({ code: 'queue-settled' })
    await send()
    expect(vi.mocked(options.send).mock.calls.map(call => call[2].requestId)).toEqual([body.requestId, body.requestId])
  })
  it('keeps a durable receipt for an idle queue:true request so its retry during the run cannot enqueue it again', async () => {
    const { queue, detail, options } = await fixture()
    completed(detail)
    const body = input()
    expect(await queue.submit(actor, 'task', body)).toEqual({ accepted: true })
    expect(await queue.submit(actor, 'task', body)).toEqual({ accepted: true })
    expect(options.send).toHaveBeenCalledTimes(1)
    expect(queue.view('task')).toEqual([])
  })
  it('rechecks the latest editor without changing the original receipt owner', async () => {
    const { queue, detail, options } = await fixture()
    const original = input('Original intent'),
      editor: QueueActor = { deviceId: 'editor', listener: 'loopback-tcp', dataScope: 'work' }
    const result = await queue.submit(actor, 'task', original)
    if (!('queued' in result)) throw new Error('not queued')
    await queue.edit('task', result.queued.id, 'Changed intent', editor)
    expect(await queue.submit(actor, 'task', original)).toEqual(result)
    vi.mocked(options.check).mockImplementation(async current => {
      if (current.deviceId === editor.deviceId) throw new AppError(403, 'scope-required', 'revoked')
    })
    const reopened = await PromptQueues.open(options)
    completed(detail)
    await expect(reopened.send('task', result.queued.id)).rejects.toMatchObject({ code: 'queue-paused' })
    expect(options.send).not.toHaveBeenCalled()
    expect(reopened.view('task')[0]).toMatchObject({ text: 'Changed intent', state: 'dropped' })
    expect(JSON.stringify(reopened.view('task'))).not.toContain('editor')
  })
  it('retains the original enqueue receipt after editing and a delayed retry beyond a week', async () => {
    const { queue, detail, options } = await fixture()
    const original = input('Before edit')
    const result = await queue.submit(actor, 'task', original)
    if (!('queued' in result)) throw new Error('not queued')
    await queue.edit('task', result.queued.id, 'After edit', actor)
    completed(detail)
    await queue.changed('task')
    options.now = () => Date.now() + 10 * 24 * 60 * 60 * 1000
    completed(detail)
    await queue.submit(actor, 'task', input('Later input'))
    const reopened = await PromptQueues.open(options)
    expect(await reopened.submit(actor, 'task', original)).toEqual({ accepted: true })
    expect(options.send).toHaveBeenCalledTimes(2)
    expect(queue.view('task')).toEqual([])
  })
  it('distinguishes shared storage pressure from a per-session quota and still accepts retries and moves', async () => {
    const { dataDir, options, queue } = await fixture()
    const first = input('First')
    const receipt = await queue.submit(actor, 'one', first)
    const file = join(dataDir, 'queues.json')
    const saved = JSON.parse(await readFile(file, 'utf8')) as { items: Array<{ id: string; requestId: string }> }
    const seed = saved.items[0]!
    for (let i = 1; i < 1000; i++) saved.items.push({ ...seed, id: 'queue-' + randomUUID(), requestId: randomUUID() })
    await writeFile(file, JSON.stringify(saved))
    const opened = await PromptQueues.open(options)
    await expect(opened.submit(actor, 'two', input())).rejects.toMatchObject({ code: 'queue-capacity' })
    expect(await opened.submit(actor, 'one', first)).toEqual(receipt)
    const baseOrder = opened.view('one').map(row => row.id)
    const order = baseOrder.toReversed()
    await opened.reorder('one', { baseOrder, order, baseRevision: 0 }, async () => {})
    expect(opened.view('one').map(row => row.id)).toEqual(order)
    await opened.remove('one', order[0]!)
    await opened.submit(actor, 'two', input())
    expect(opened.count('one')).toBe(999)
    expect(opened.count('two')).toBe(1)
  })
  it.each([10_000, 100_000])(
    'refuses insertion when %i retained receipts reach a device or Host limit without forgetting identities',
    async count => {
      const { dataDir, options } = await fixture()
      const items = Array.from({ length: count }, (_, index) => ({
        ...actor,
        deviceId: count === 10_000 ? actor.deviceId : `device-${Math.floor(index / 1000)}`,
        id: `queue-${index}`,
        sessionId: 'task',
        requestId: `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
        sendRequestId: `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
        hash: '0'.repeat(64),
        queuedAt: new Date().toISOString(),
        state: 'sent',
        waitRunId: 'old',
      }))
      await writeFile(join(dataDir, 'queues.json'), JSON.stringify({ version: 1, items }), { mode: 0o600 })
      const reopened = await PromptQueues.open(options)
      await expect(reopened.submit(actor, 'task', input())).rejects.toMatchObject({ code: 'queue-full' })
      expect(options.send).not.toHaveBeenCalled()
      expect((JSON.parse(await readFile(join(dataDir, 'queues.json'), 'utf8')) as { items: unknown[] }).items).toHaveLength(count)
    },
  )
  it('rotates delivery identity on an edit, preserves the initial submission receipt and rejects corrupt files', async () => {
    const { queue, dataDir, detail, options } = await fixture()
    const body = input()
    const result = await queue.submit(actor, 'task', body)
    if (!('queued' in result)) throw new Error('not queued')
    await queue.edit('task', result.queued.id, 'Edited', actor)
    expect(await queue.submit(actor, 'task', body)).toEqual(result)
    completed(detail)
    await queue.changed('task')
    const sent = vi.mocked(options.send).mock.calls[0]![2]
    expect(sent.text).toBe('Edited')
    expect(sent.requestId).not.toBe(body.requestId)
    await writeFile(join(dataDir, 'queues.json'), '{broken', { mode: 0o600 })
    await expect(PromptQueues.open(options)).rejects.toMatchObject({ code: 'queue-corrupt' })
  })
  it('persists only the Host execution hash and fixed model across restart, retaining the original receipt before replanning', async () => {
    const { queue, dataDir, detail, options } = await fixture(),
      body = input(),
      binding = 'b'.repeat(64),
      model = { providerId: 'provider', model: 'fixed' }
    options.prepare = vi.fn(async () => ({ binding, model }))
    const accepted = await queue.submit(actor, 'task', body)
    expect(JSON.stringify(queue.view('task'))).not.toContain(binding)
    const reopened = await PromptQueues.open(options)
    completed(detail)
    await reopened.send('task', reopened.view('task')[0]!.id)
    expect(options.send).toHaveBeenCalledWith(
      expect.anything(),
      'task',
      expect.objectContaining({ binding, model, requestId: body.requestId }),
    )
    vi.mocked(options.prepare).mockRejectedValue(new AppError(409, 'unavailable', 'Unavailable'))
    expect(await reopened.submit(actor, 'task', body)).toEqual({ accepted: true })
    expect(options.prepare).toHaveBeenCalledTimes(1)
    expect(accepted).toHaveProperty('queued')
    const state = JSON.parse(await readFile(join(dataDir, 'queues.json'), 'utf8'))
    state.items[0].binding = 'not-a-host-hash'
    await writeFile(join(dataDir, 'queues.json'), JSON.stringify(state), { mode: 0o600 })
    await expect(PromptQueues.open(options)).rejects.toMatchObject({ code: 'queue-corrupt' })
  })
  it('arms paused items for the active run on one-click resume and drains them FIFO once that run completes', async () => {
    const { queue, detail, options } = await fixture()
    for (const text of ['First', 'Second', 'Third']) await queue.submit(actor, 'task', input(text))
    const reopened = await PromptQueues.open(options)
    expect(reopened.view('task').map(row => row.state)).toEqual(['parked', 'parked', 'parked'])
    detail.summary.status = 'running'
    detail.summary.runId = 'run-2'
    const items = reopened.view('task').map(row => ({ id: row.id, contentRevision: row.contentRevision ?? 0 }))
    const audited = vi.fn(async () => {})
    const res = await reopened.resume('task', { orderRevision: 0, items, mode: 'arm', runId: 'run-2' }, async () => {}, audited, actor)
    expect(res).toEqual({ resumed: true, count: 3, mode: 'armed' })
    expect(audited).toHaveBeenCalledWith(3, 'arm')
    expect(reopened.view('task').map(row => [row.state, row.reason])).toEqual([
      ['waiting', undefined],
      ['waiting', undefined],
      ['waiting', undefined],
    ])
    // Idempotent retry on the exact armed snapshot succeeds without duplicating audit or sending early.
    expect(await reopened.resume('task', { orderRevision: 0, items, mode: 'arm', runId: 'run-2' }, async () => {}, audited, actor)).toEqual(
      { resumed: true, count: 3, mode: 'armed' },
    )
    expect(audited).toHaveBeenCalledTimes(1)
    expect(options.send).not.toHaveBeenCalled()
    // Once run-2 finishes cleanly, FIFO auto-dispatch sends First and re-arms Second & Third.
    detail.summary.status = 'idle'
    detail.summary.runOutcome = 'completed'
    await reopened.changed('task')
    expect(vi.mocked(options.send).mock.calls.map(call => call[2].text)).toEqual(['First'])
    expect(reopened.view('task').map(row => [row.text, row.state])).toEqual([
      ['Second', 'waiting'],
      ['Third', 'waiting'],
    ])
  })
  it('seamlessly sends when arm-resume races a clean completion, but refuses when the run failed or switched', async () => {
    const { queue, detail, options } = await fixture()
    for (const text of ['First', 'Second']) await queue.submit(actor, 'task', input(text))
    const reopened = await PromptQueues.open(options)
    const items = reopened.view('task').map(row => ({ id: row.id, contentRevision: row.contentRevision ?? 0 }))
    // Run failed before arm landed: refuse instead of dispatching onto a broken turn.
    detail.summary.status = 'idle'
    detail.summary.runId = 'run-1'
    detail.summary.runOutcome = 'failed'
    await expect(
      reopened.resume(
        'task',
        { orderRevision: 0, items, mode: 'arm', runId: 'run-1' },
        async () => {},
        async () => {},
        actor,
      ),
    ).rejects.toMatchObject({ code: 'queue-run-changed' })
    expect(options.send).not.toHaveBeenCalled()
    // Different run is now active: refuse stale runId.
    detail.summary.status = 'running'
    detail.summary.runId = 'run-9'
    await expect(
      reopened.resume(
        'task',
        { orderRevision: 0, items, mode: 'arm', runId: 'run-1' },
        async () => {},
        async () => {},
        actor,
      ),
    ).rejects.toMatchObject({ code: 'queue-run-changed' })
    // Exact waited run completed cleanly right before arm landed: dispatch head and arm followers.
    detail.summary.status = 'idle'
    detail.summary.runId = 'run-9'
    detail.summary.runOutcome = 'completed'
    const res = await reopened.resume(
      'task',
      { orderRevision: 0, items, mode: 'arm', runId: 'run-9' },
      async () => {},
      async () => {},
      actor,
    )
    expect(res).toEqual({ resumed: true, count: 2, mode: 'sent' })
    expect(vi.mocked(options.send).mock.calls.map(call => call[2].text)).toEqual(['First'])
    expect(reopened.view('task')).toMatchObject([{ text: 'Second', state: 'waiting' }])
  })
  it('rejects resume on stale content/order, steer-unknown, audit failure, or revoked writer without bypassing blockers', async () => {
    const { queue, detail, options } = await fixture()
    const revoked: QueueActor = { ...actor, deviceId: 'revoked' }
    await queue.submit(actor, 'task', input('First'))
    await queue.submit(revoked, 'task', input('Second'))
    await queue.submit(actor, 'task', input('Third'))
    const reopened = await PromptQueues.open(options)
    const snapshot = reopened.view('task').map(row => ({ id: row.id, contentRevision: row.contentRevision ?? 0 }))
    // Edit First -> stale contentRevision must be rejected.
    await reopened.edit('task', snapshot[0]!.id, 'First edited', actor)
    await expect(
      reopened.resume(
        'task',
        { orderRevision: 0, items: snapshot, mode: 'arm', runId: 'run-1' },
        async () => {},
        async () => {},
        actor,
      ),
    ).rejects.toMatchObject({ code: 'queue-content-changed' })
    // Audit failure fails closed without changing state.
    const fresh = reopened.view('task').map(row => ({ id: row.id, contentRevision: row.contentRevision ?? 0 }))
    await expect(
      reopened.resume(
        'task',
        { orderRevision: 0, items: fresh, mode: 'arm', runId: 'run-1' },
        async () => {},
        async () => {
          throw new AppError(503, 'audit-unavailable', 'Audit unavailable')
        },
        actor,
      ),
    ).rejects.toMatchObject({ code: 'audit-unavailable' })
    expect(reopened.view('task').every(row => row.state === 'parked')).toBe(true)
    // Revoked writer on Second drops Second and stops resume instead of arming it.
    vi.mocked(options.check).mockImplementation(async writer => {
      if (writer.deviceId === revoked.deviceId) throw new AppError(403, 'device-revoked', '已撤销')
    })
    await expect(
      reopened.resume(
        'task',
        { orderRevision: 0, items: fresh, mode: 'arm', runId: 'run-1' },
        async () => {},
        async () => {},
        actor,
      ),
    ).rejects.toMatchObject({ code: 'queue-paused' })
    expect(reopened.view('task').map(row => row.state)).toEqual(['parked', 'dropped', 'parked'])
    // Only the prefix before the dropped blocker (First) can now be resumed; Third stays parked behind dropped Second.
    const prefix = [fresh[0]!]
    expect(
      await reopened.resume(
        'task',
        { orderRevision: 0, items: prefix, mode: 'arm', runId: 'run-1' },
        async () => {},
        async () => {},
        actor,
      ),
    ).toEqual({ resumed: true, count: 1, mode: 'armed' })
    expect(reopened.view('task').map(row => row.state)).toEqual(['waiting', 'dropped', 'parked'])
    // Clear only dropped items removes Second, keeping waiting First and parked Third intact.
    const cleared = await reopened.clear('task', { scope: 'dropped', orderRevision: 0, ids: [fresh[1]!.id] })
    expect(cleared).toEqual({ removed: true, count: 1 })
    expect(reopened.view('task').map(row => [row.text, row.state])).toEqual([
      ['First edited', 'waiting'],
      ['Third', 'parked'],
    ])
    // Now idle send on remaining queue is rejected while active; clear all removes everything idempotently.
    expect(await reopened.clear('task', { scope: 'all', orderRevision: 0, ids: [fresh[0]!.id, fresh[2]!.id] })).toEqual({
      removed: true,
      count: 2,
    })
    expect(reopened.view('task')).toEqual([])
    expect(await reopened.clear('task', { scope: 'all', orderRevision: 0, ids: [fresh[0]!.id, fresh[2]!.id] })).toEqual({
      removed: true,
      count: 0,
    })
    completed(detail)
  })
  it('batch clear releases attachments for normal items while reporting uncertain deliveries without releasing their claims', async () => {
    const { queue, detail, options } = await fixture()
    options.holdAttachments = vi.fn(async () => {})
    options.releaseAttachments = vi.fn(async () => {})
    const firstFile = 'A'.repeat(22),
      secondFile = 'B'.repeat(22)
    const first = { ...input('First'), attachmentIds: [firstFile] }
    const second = { ...input('Second'), attachmentIds: [secondFile] }
    await queue.submit(actor, 'task', first)
    await queue.submit(actor, 'task', second)
    vi.mocked(options.send).mockRejectedValueOnce(new Error('timeout'))
    completed(detail)
    await queue.changed('task')
    const ids = queue.view('task').map(row => row.id)
    expect(queue.view('task').map(row => row.delivery)).toEqual(['uncertain', undefined])
    const res = await queue.clear('task', { scope: 'all', orderRevision: 0, ids })
    expect(res).toEqual({ removed: true, count: 2, deliveryUnknownCount: 1 })
    expect(options.releaseAttachments).toHaveBeenCalledTimes(1)
    expect(options.releaseAttachments).toHaveBeenCalledWith(expect.objectContaining(actor), 'task', [secondFile], second.requestId)
  })
  describe('when the Harness goes on by itself', () => {
    /** The Harness begins `runId` after `after`, as the session's record says it. */
    const goesOn = (detail: TaskDetail, after: string, runId: string) => {
      detail.summary.status = 'running'
      detail.summary.runId = runId
      delete detail.summary.runOutcome
      const opener = { id: runId, role: 'system', text: '', createdAt: '', turnId: runId, ownTurn: { cause: 'timer', after } } as const
      detail.messages.push(opener)
    }

    it('sends an item once the turns that followed its own are over', async () => {
      const { queue, detail, options } = await fixture()
      await queue.submit(actor, 'task', input('Next'))
      goesOn(detail, 'run-1', 'run-2')
      await queue.changed('task')
      completed(detail)
      goesOn(detail, 'run-2', 'run-3')
      await queue.changed('task')
      expect(options.send).not.toHaveBeenCalled()
      expect(queue.view('task')).toMatchObject([{ state: 'waiting' }])
      // Another message typed between two of them joins the queue's end.
      completed(detail)
      await queue.submit(actor, 'task', input('Last'))
      expect(queue.view('task').map(row => row.state)).toEqual(['waiting', 'waiting'])
      await queue.changed('task')
      expect(vi.mocked(options.send).mock.calls.map(([, , sent]) => sent.text)).toEqual(['Next'])
    })

    it('holds the item back when such a turn did not complete', async () => {
      const { queue, detail, options } = await fixture()
      await queue.submit(actor, 'task', input('Next'))
      goesOn(detail, 'run-1', 'run-2')
      detail.summary.status = 'failed'
      detail.summary.runOutcome = 'failed'
      await queue.changed('task')
      expect(options.send).not.toHaveBeenCalled()
      expect(queue.view('task')).toMatchObject([{ state: 'parked' }])
    })

    it('waits for a turn that began just before the item reached it', async () => {
      const { queue, detail, options } = await fixture()
      await queue.submit(actor, 'task', input('Next'))
      completed(detail)
      const running = new AppError(409, 'task-running', '任务仍在运行')
      vi.mocked(options.send).mockImplementationOnce(async () => {
        goesOn(detail, 'run-1', 'run-2')
        throw running
      })
      await queue.changed('task')
      expect(queue.view('task')).toMatchObject([{ text: 'Next', state: 'waiting' }])
      completed(detail)
      await queue.changed('task')
      expect(options.send).toHaveBeenCalledTimes(2)
      expect(queue.view('task')).toEqual([])

      // Sent by hand, it stays where the person had it, and they are told why.
      await queue.submit(actor, 'task', input('Held'))
      await queue.stopped('task')
      completed(detail)
      vi.mocked(options.send).mockImplementationOnce(async () => {
        goesOn(detail, detail.summary.runId!, 'run-9')
        throw running
      })
      const [held] = queue.view('task')
      const items = [{ id: held!.id, contentRevision: held!.contentRevision ?? 0 }]
      const sending = queue.resume(
        'task',
        { orderRevision: 0, items, mode: 'send' },
        async () => {},
        async () => {},
        actor,
      )
      await expect(sending).rejects.toBe(running)
      expect(queue.view('task')).toMatchObject([{ text: 'Held', state: 'parked', reason: held!.reason }])
    })
  })
  it('deduplicates writer checks across large queues on resume and retries deferred attachment releases after clear', async () => {
    const { queue, options } = await fixture()
    const release = vi.fn<NonNullable<QueueOptions['releaseAttachments']>>(async () => {})
    options.holdAttachments = vi.fn(async () => {})
    options.releaseAttachments = release
    const file = 'C'.repeat(22)
    const firstItem = { ...input('Item 0'), attachmentIds: [file] }
    await queue.submit(actor, 'task', firstItem)
    for (let i = 1; i < 120; i++) await queue.submit(actor, 'task', input(`Item ${i}`))
    const reopened = await PromptQueues.open(options)
    const items = reopened.view('task').map(row => ({ id: row.id, contentRevision: row.contentRevision ?? 0 }))
    vi.mocked(options.check).mockClear()
    const res = await reopened.resume(
      'task',
      { orderRevision: 0, items, mode: 'arm', runId: 'run-1' },
      async () => {},
      async () => {},
      actor,
    )
    expect(res).toEqual({ resumed: true, count: 120, mode: 'armed' })
    // 1 unique writer checked once before audit and once after audit, instead of 240 redundant checks.
    expect(options.check).toHaveBeenCalledTimes(2)
    // Transient attachment release failure during clear does not fail clear() and retries on the next commit.
    release.mockRejectedValueOnce(new Error('transient io'))
    const cleared = await reopened.clear('task', { scope: 'all', orderRevision: 0, ids: items.map(entry => entry.id) })
    expect(cleared).toEqual({ removed: true, count: 120 })
    expect(reopened.view('task')).toEqual([])
    expect(reopened.holdsUpload(actor.deviceId, firstItem.requestId)).toBe(true)
    await reopened.submit(actor, 'task', input('Trigger next commit'))
    expect(release).toHaveBeenCalledTimes(2)
    expect(reopened.holdsUpload(actor.deviceId, firstItem.requestId)).toBe(false)
  })
  it('restores a paused queue to normal while idle without sending, binds to the next turn, and drains FIFO on completion', async () => {
    const { queue, detail, options } = await fixture()
    for (const text of ['Review changes', 'Run regression suite']) await queue.submit(actor, 'task', input(text))
    // Simulate previous turn ending abnormally (`上一轮没有完成`).
    detail.summary.status = 'failed'
    detail.summary.runId = 'run-1'
    detail.summary.runOutcome = 'failed'
    await queue.changed('task')
    expect(queue.view('task').map(row => [row.state, row.reason])).toEqual([
      ['parked', '上一轮没有完成，请确认队列'],
      ['parked', '上一轮没有完成，请确认队列'],
    ])
    const items = queue.view('task').map(row => ({ id: row.id, contentRevision: row.contentRevision ?? 0 }))
    const audited = vi.fn(async () => {})
    // Confirming while idle (`mode: 'arm'`, no `runId`) restores the list to normal `waiting` without sending.
    const res = await queue.resume('task', { orderRevision: 0, items, mode: 'arm' }, async () => {}, audited, actor)
    expect(res).toEqual({ resumed: true, count: 2, mode: 'armed' })
    expect(audited).toHaveBeenCalledWith(2, 'arm')
    expect(options.send).not.toHaveBeenCalled()
    expect(queue.view('task').map(row => [row.state, row.reason])).toEqual([
      ['waiting', undefined],
      ['waiting', undefined],
    ])
    // Idle-confirmed items do not pretend a turn is about to dispatch by itself.
    expect(queue.pendingIn('task')).toBe(false)
    expect(queue.pending()).toBe(0)
    // Idempotent retry on the same idle-confirmed snapshot does not duplicate audit or dispatch.
    expect(await queue.resume('task', { orderRevision: 0, items, mode: 'arm' }, async () => {}, audited, actor)).toEqual({
      resumed: true,
      count: 2,
      mode: 'armed',
    })
    expect(audited).toHaveBeenCalledTimes(1)
    // Subsequent idle ticks do NOT re-park against `run-1` and do NOT dispatch early.
    await queue.changed('task', false, detail)
    await queue.changed('task', false)
    expect(options.send).not.toHaveBeenCalled()
    expect(queue.view('task').every(row => row.state === 'waiting')).toBe(true)
    // Enqueueing another item onto the healthy idle queue keeps the whole list `waiting` instead of parking it.
    await queue.submit(actor, 'task', input('Update changelog'))
    expect(queue.view('task').map(row => [row.text, row.state])).toEqual([
      ['Review changes', 'waiting'],
      ['Run regression suite', 'waiting'],
      ['Update changelog', 'waiting'],
    ])
    // Now the user sends a fix turn (`run-2`). `changed` binds the healthy queue to `run-2`.
    detail.summary.status = 'running'
    detail.summary.runId = 'run-2'
    delete detail.summary.runOutcome
    await queue.changed('task', true, detail)
    expect(queue.pendingIn('task')).toBe(true)
    expect(queue.pending()).toBe(3)
    // When `run-2` finishes cleanly, the queue drains FIFO automatically.
    detail.summary.status = 'idle'
    detail.summary.runOutcome = 'completed'
    await queue.changed('task', false, detail)
    expect(vi.mocked(options.send).mock.calls.map(call => call[2].text)).toEqual(['Review changes'])
    expect(queue.view('task').map(row => [row.text, row.state])).toEqual([
      ['Run regression suite', 'waiting'],
      ['Update changelog', 'waiting'],
    ])
  })
  it('handles an instant turn that starts and settles within one tick after idle confirmation', async () => {
    const { queue, detail, options } = await fixture()
    await queue.submit(actor, 'task', input('Follow-up'))
    await queue.stopped('task')
    detail.summary.status = 'cancelled'
    detail.summary.runId = 'run-1'
    detail.summary.runOutcome = 'cancelled'
    const items = queue.view('task').map(row => ({ id: row.id, contentRevision: row.contentRevision ?? 0 }))
    await queue.resume(
      'task',
      { orderRevision: 0, items, mode: 'arm' },
      async () => {},
      async () => {},
      actor,
    )
    // Instant turn `run-fast` started and failed before any active tick was observed -> parks again honestly.
    detail.summary.status = 'failed'
    detail.summary.runId = 'run-fast-fail'
    detail.summary.runOutcome = 'failed'
    await queue.changed('task', false, detail)
    expect(options.send).not.toHaveBeenCalled()
    expect(queue.view('task')[0]).toMatchObject({ state: 'parked', reason: '上一轮没有完成，请确认队列' })
    // Re-confirm while idle, then an instant turn `run-fast-ok` starts and completes cleanly -> dispatches Follow-up.
    await queue.resume(
      'task',
      { orderRevision: 0, items, mode: 'arm' },
      async () => {},
      async () => {},
      actor,
    )
    detail.summary.status = 'idle'
    detail.summary.runId = 'run-fast-ok'
    detail.summary.runOutcome = 'completed'
    await queue.changed('task', false, detail)
    expect(vi.mocked(options.send).mock.calls.map(call => call[2].text)).toEqual(['Follow-up'])
  })
  it('replays idle arm-resume idempotently after the next run starts and while the head is in-flight sending', async () => {
    const { queue, detail, options } = await fixture()
    for (const text of ['First', 'Second']) await queue.submit(actor, 'task', input(text))
    detail.summary.status = 'failed'
    detail.summary.runId = 'run-1'
    detail.summary.runOutcome = 'failed'
    await queue.changed('task')
    const items = queue.view('task').map(row => ({ id: row.id, contentRevision: row.contentRevision ?? 0 }))
    const audited = vi.fn(async () => {})
    expect(await queue.resume('task', { orderRevision: 0, items, mode: 'arm' }, async () => {}, audited, actor)).toEqual({
      resumed: true,
      count: 2,
      mode: 'armed',
    })
    // Next turn starts and binds waitRunId from `>run-1` to `run-2`.
    detail.summary.status = 'running'
    detail.summary.runId = 'run-2'
    delete detail.summary.runOutcome
    await queue.changed('task', true, detail)
    // Unknown-write retry of the idle resume request (without runId) still succeeds idempotently.
    expect(await queue.resume('task', { orderRevision: 0, items, mode: 'arm' }, async () => {}, audited, actor)).toEqual({
      resumed: true,
      count: 2,
      mode: 'armed',
    })
    expect(audited).toHaveBeenCalledTimes(1)
    // Hold automatic dispatch of First in `sending` state while retrying resume.
    let finishSend!: () => void
    let enteredSend!: () => void
    const sendStarted = new Promise<void>(resolve => {
      enteredSend = resolve
    })
    vi.mocked(options.send).mockImplementationOnce(
      () =>
        new Promise<void>(resolve => {
          enteredSend = enteredSend
          finishSend = () => {
            detail.summary.status = 'running'
            detail.summary.runId = 'run-3'
            delete detail.summary.runOutcome
            resolve()
          }
          queueMicrotask(enteredSend)
        }),
    )
    detail.summary.status = 'idle'
    detail.summary.runOutcome = 'completed'
    const draining = queue.changed('task', false, detail)
    await sendStarted
    // Lock waits until `options.send` resolves, then sees First settled as `sent` and Second `waiting`.
    const retryDuringSend = queue.resume('task', { orderRevision: 0, items, mode: 'arm' }, async () => {}, audited, actor)
    finishSend()
    await draining
    expect(await retryDuringSend).toEqual({ resumed: true, count: 2, mode: 'sent' })
    expect(audited).toHaveBeenCalledTimes(1)
  })
  it('keeps every item, and says why, when the turn ends in a session that was archived meanwhile', async () => {
    const { queue, detail, options } = await fixture()
    await queue.submit(actor, 'task', input('First'))
    await queue.submit(actor, 'task', input('Second'))
    vi.mocked(options.check).mockRejectedValue(new AppError(409, 'session-archived', 'archived'))
    completed(detail)
    await queue.changed('task')
    expect(queue.view('task')).toMatchObject([
      { text: 'First', state: 'parked', reason: '会话已归档' },
      { text: 'Second', state: 'parked', reason: '会话已归档' },
    ])
    expect(options.send).not.toHaveBeenCalled()
  })
  /** Two items behind a running turn, and a stop that settles the turn once `settle` is called. */
  async function interrupted() {
    const made = await fixture()
    const { queue, detail } = made
    await queue.submit(actor, 'task', input('First'))
    await queue.submit(actor, 'task', input('Second'))
    const id = queue.view('task')[1]!.id
    let settle!: () => void
    const settled = new Promise<void>(resolve => (settle = resolve))
    const stop = vi.fn(async () => {
      await queue.stopped('task')
      await settled
      if (detail.summary.runId !== 'run-1') return
      detail.summary.status = 'idle'
      detail.summary.runOutcome = 'cancelled'
    })
    const press = (runId = 'run-1') => queue.interrupt('task', id, { runId, contentRevision: 0 }, actor, async () => {}, stop)
    return { ...made, id, stop, press, settle }
  }
  it('sends the one item it names once the run has settled, and leaves the others to the person', async () => {
    const { queue, detail, options, stop, press, settle } = await interrupted()
    const presses = [press(), press()]
    await vi.waitFor(() => expect(stop).toHaveBeenCalledTimes(2))
    // The lock is every session's: another one's message does not wait for this run.
    await queue.submit(actor, 'other', input('Elsewhere'))
    expect(options.send).not.toHaveBeenCalled()
    settle()
    await Promise.all(presses)
    expect(vi.mocked(options.send).mock.calls.map(call => call[2].text)).toEqual(['Second'])
    expect(queue.view('task')).toMatchObject([{ text: 'First', state: 'parked', reason: '已停止' }])
    completed(detail)
    await queue.changed('task')
    await press()
    expect(options.send).toHaveBeenCalledTimes(1)
  })
  it.each([
    ['ended by force', { reason: 'forced-stop' as const, at: '' }],
    ['left a result unknown', { reason: 'turn-ended' as const, at: '', unknownResultCount: 1 }],
  ])('sends nothing after a run that %s', async (_why, runEnd) => {
    const { queue, detail, options, stop, press, settle, id } = await interrupted()
    const answer = press()
    await vi.waitFor(() => expect(stop).toHaveBeenCalled())
    detail.summary.runEnd = runEnd
    settle()
    await expect(answer).rejects.toMatchObject({ status: 409, code: 'queue-run-unsettled' })
    expect(options.send).not.toHaveBeenCalled()
    expect(queue.view('task')[1]).toMatchObject({ id, state: 'parked' })
  })
  it('stops nothing for a run that is not the current one, or for an item that could not be sent', async () => {
    const { queue, options, stop, press } = await interrupted()
    await expect(press('run-0')).rejects.toMatchObject({ status: 409, code: 'queue-run-changed' })
    vi.mocked(options.check).mockRejectedValue(new AppError(403, 'device-revoked', 'revoked'))
    await expect(press()).rejects.toMatchObject({ code: 'queue-paused' })
    expect(queue.view('task')[1]).toMatchObject({ state: 'dropped' })
    expect(stop).not.toHaveBeenCalled()
  })
  describe('when an item waits for a time', () => {
    const MINUTE = 60_000
    const from = Date.parse('2027-01-01T13:00:00.000Z')
    /** A turn that ended at 13:00 on a limit, and an item that is to go on at 14:31. */
    async function limited() {
      const made = await fixture()
      const { detail, options } = made
      detail.summary.status = 'failed'
      detail.summary.runOutcome = 'failed'
      const clock = { now: from }
      options.now = () => clock.now
      const sendAt = new Date(from + 91 * MINUTE).toISOString()
      const body = { ...input('继续'), sendAt }
      const sent = () => vi.mocked(options.send).mock.calls.map(call => call[2].text)
      const at = async (queue: PromptQueues, minutes: number) => {
        clock.now = from + minutes * MINUTE
        await queue.sendDue()
      }
      return { ...made, body, sendAt, sent, at }
    }

    it('sends it once its time has come, and holds nothing back until then', async () => {
      const { queue, options, body, sendAt, sent, at } = await limited()
      const answer = await queue.submit(actor, 'task', body)
      expect(answer).toMatchObject({ queued: { id: expect.any(String) } })
      expect(queue.view('task')).toMatchObject([{ text: '继续', state: 'waiting', sendAt }])
      expect([queue.count('task'), queue.pending(), queue.pendingIn('task')]).toEqual([1, 0, false])
      await queue.changed('task')
      await at(queue, 91)
      expect(sent()).toEqual([])
      await at(queue, 91.5)
      await at(queue, 92)
      expect(sent()).toEqual(['继续'])
      expect(vi.mocked(options.send).mock.calls[0]![2].requestId).toBe(body.requestId)
      expect(queue.view('task')).toEqual([])
      expect(await queue.submit(actor, 'task', body, true)).toEqual({ accepted: true })
    })

    it('looks at the clock by itself, and waits while no turn may start', async () => {
      const { queue, options, sent, body } = await limited()
      delete options.now
      let held = true
      options.startsHeld = () => held
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'], now: from })
      try {
        queue.start()
        await queue.submit(actor, 'task', body)
        await vi.advanceTimersByTimeAsync(92 * MINUTE)
        await queue.sendDue()
        expect(sent()).toEqual([])
        held = false
        await vi.advanceTimersByTimeAsync(1000)
        await vi.waitFor(() => expect(sent()).toEqual(['继续']))
        await vi.waitFor(() => expect(queue.view('task')).toEqual([]))
        expect(vi.getTimerCount()).toBe(0)
      } finally {
        vi.useRealTimers()
      }
    })

    it('goes on over a restart, and asks when its time passed long ago', async () => {
      const { queue, options, body, sendAt, sent, at } = await limited()
      await queue.submit(actor, 'task', body)
      await queue.submit(actor, 'other', body)
      await queue.close()
      const next = await PromptQueues.open(options)
      expect(next.view('task')).toMatchObject([{ state: 'waiting', sendAt }])
      await at(next, 90)
      expect(sent()).toEqual([])
      // The Host was off at the time: sent once it is back.
      await next.remove('other', next.view('other')[0]!.id)
      await at(next, 300)
      expect(sent()).toEqual(['继续'])

      const late = await limited()
      await late.queue.submit(actor, 'task', late.body)
      await late.at(late.queue, 91 + 13 * 60)
      expect(late.sent()).toEqual([])
      const [item] = late.queue.view('task')
      expect(item).toMatchObject({ state: 'parked', reason: '错过了发送时间，请确认是否还要发送' })
      expect(item).not.toHaveProperty('sendAt')
      // It is an item like the others now.
      await late.queue.send('task', item!.id)
      expect(late.sent()).toEqual(['继续'])
    })

    it('goes once the person goes on another way, except for what they wrote themself', async () => {
      const { queue, detail, body, sent, at } = await limited()
      await queue.submit(actor, 'task', body)
      // Typed in the session at rest, and sent at once.
      await queue.submit(actor, 'task', input('Another way'))
      expect(queue.view('task')).toEqual([])
      detail.summary.status = 'failed'
      detail.summary.runOutcome = 'failed'

      const again = { ...body, requestId: randomUUID() }
      await queue.submit(actor, 'task', again)
      await queue.overtaken('task')
      await queue.overtaken('elsewhere')
      expect(queue.view('task')).toEqual([])

      await queue.submit(actor, 'task', { ...body, requestId: randomUUID() })
      await queue.edit('task', queue.view('task')[0]!.id, '继续，先改测试', actor)
      expect(queue.view('task')).toMatchObject([{ text: '继续，先改测试', state: 'waiting', sendAt: body.sendAt }])
      await queue.overtaken('task')
      expect(queue.view('task')).toMatchObject([{ text: '继续，先改测试', state: 'parked', reason: expect.stringContaining('确认') }])
      await at(queue, 100)
      expect(sent()).toEqual(['Another way'])
    })

    it('follows a turn that runs at its time, unless something before it is paused', async () => {
      const { queue, detail, body, sent, at } = await limited()
      await queue.submit(actor, 'task', body)
      detail.summary.status = 'running'
      detail.summary.runId = 'run-2'
      delete detail.summary.runOutcome
      await at(queue, 92)
      const [item] = queue.view('task')
      expect(item).toMatchObject({ state: 'waiting' })
      expect(item).not.toHaveProperty('sendAt')
      expect(queue.pendingIn('task')).toBe(true)
      completed(detail)
      await queue.changed('task')
      expect(sent()).toEqual(['继续'])

      const paused = await limited()
      paused.detail.summary.status = 'running'
      delete paused.detail.summary.runOutcome
      await paused.queue.submit(actor, 'task', input('First'))
      await paused.queue.stopped('task')
      paused.detail.summary.status = 'failed'
      await paused.queue.submit(actor, 'task', paused.body)
      paused.detail.summary.status = 'running'
      await paused.at(paused.queue, 92)
      expect(paused.queue.view('task').map(row => [row.text, row.state])).toEqual([
        ['First', 'parked'],
        ['继续', 'parked'],
      ])
    })

    it('goes past what is paused, and leaves it paused', async () => {
      const { queue, detail, body, sent, at } = await limited()
      detail.summary.status = 'running'
      delete detail.summary.runOutcome
      await queue.submit(actor, 'task', input('First'))
      detail.summary.status = 'failed'
      detail.summary.runOutcome = 'failed'
      await queue.changed('task')
      await queue.submit(actor, 'task', body)
      const held = queue.view('task')
      expect(held.map(row => [row.text, row.state])).toEqual([
        ['First', 'parked'],
        ['继续', 'waiting'],
      ])
      await at(queue, 92)
      expect(sent()).toEqual(['继续'])
      expect(queue.view('task')).toEqual([held[0]])
    })

    it('can be sent at once, and goes back to its time when a turn just began', async () => {
      const { queue, detail, options, body, sent } = await limited()
      detail.summary.status = 'running'
      await queue.submit(actor, 'task', input('First'))
      await queue.stopped('task')
      detail.summary.status = 'failed'
      await queue.submit(actor, 'task', body)
      const before = queue.view('task')
      const id = before[1]!.id
      const running = new AppError(409, 'task-running', '任务仍在运行')
      vi.mocked(options.send).mockImplementationOnce(async () => {
        detail.summary.status = 'running'
        throw running
      })
      await expect(queue.send('task', id, undefined, actor)).rejects.toBe(running)
      expect(queue.view('task')).toEqual(before)
      detail.summary.status = 'failed'
      await queue.send('task', id, undefined, actor)
      expect(sent()).toEqual(['继续', '继续'])
      expect(queue.view('task')).toEqual([before[0]])
    })

    it.each([
      ['a stop', undefined, '已停止'],
      ['the archive', '会话已归档', '会话已归档'],
    ])('pauses on %s', async (_why, given, reason) => {
      const { queue, body, sent, at } = await limited()
      await queue.submit(actor, 'task', body)
      await queue.stopped('task', given)
      const [item] = queue.view('task')
      expect(item).toMatchObject({ state: 'parked', reason })
      expect(item).not.toHaveProperty('sendAt')
      await at(queue, 92)
      expect(sent()).toEqual([])
    })

    it('has no place in the order, also for a client that gives it one', async () => {
      const { queue, detail, body, sendAt } = await limited()
      detail.summary.status = 'running'
      delete detail.summary.runOutcome
      await queue.submit(actor, 'task', input('First'))
      await queue.submit(actor, 'task', input('Second'))
      await queue.stopped('task')
      detail.summary.status = 'failed'
      await queue.submit(actor, 'task', body)
      const [first, second, timed] = queue.view('task').map(row => row.id) as [string, string, string]
      const order = { baseOrder: [first, second, timed], order: [timed, second, first], baseRevision: 0 }
      await queue.reorder('task', order, async () => {})
      const rows = queue.view('task')
      expect(rows.map(row => row.id)).toEqual([second, first, timed])
      expect(rows[2]).toMatchObject({ state: 'waiting', sendAt, orderRevision: 1 })
      await queue.clear('task', { scope: 'all', orderRevision: 1, ids: rows.map(row => row.id) })
      expect(queue.view('task')).toEqual([])
    })

    it('is not sent for a device that may no longer send', async () => {
      const { queue, options, body, sent, at } = await limited()
      await queue.submit(actor, 'task', body)
      vi.mocked(options.check).mockRejectedValue(new AppError(401, 'device-revoked', 'revoked'))
      await at(queue, 92)
      expect(sent()).toEqual([])
      expect(queue.view('task')).toMatchObject([{ state: 'dropped' }])
    })

    it('is taken only once, in a session at rest and for a time that lies ahead', async () => {
      const { queue, detail, body, at } = await limited()
      const later = (minutes: number) => ({ ...input(), sendAt: new Date(from + minutes * MINUTE).toISOString() })
      for (const minutes of [-10, 8 * 24 * 60 + 1])
        await expect(queue.submit(actor, 'task', later(minutes))).rejects.toMatchObject({ status: 400, code: 'invalid-input' })
      for (const status of ['running', 'waiting-approval'] as const) {
        detail.summary.status = status
        await expect(queue.submit(actor, 'task', body)).rejects.toMatchObject({ status: 409, code: 'task-running' })
      }
      detail.summary.status = 'failed'
      await queue.submit(actor, 'task', body)
      await expect(queue.submit(actor, 'task', later(30))).rejects.toMatchObject({ status: 409, code: 'queue-timed' })
      // A retry is answered from the receipt, whatever the time is by then, and never for another time.
      const { id } = queue.view('task')[0]!
      await at(queue, 50)
      expect(await queue.submit(actor, 'task', body)).toEqual({ queued: { id } })
      const moved = { ...body, sendAt: later(95).sendAt }
      await expect(queue.submit(actor, 'task', moved)).rejects.toMatchObject({ code: 'request-conflict' })
    })
  })
  it('marks all revoked writers dropped in one resume pass and keeps idle confirmation stable while approvals linger', async () => {
    const { queue, detail, options } = await fixture()
    const revokedA: QueueActor = { ...actor, deviceId: 'revoked-a' }
    const revokedB: QueueActor = { ...actor, deviceId: 'revoked-b' }
    await queue.submit(revokedA, 'task', input('Revoked 1'))
    await queue.submit(actor, 'task', input('Valid 2'))
    await queue.submit(revokedB, 'task', input('Revoked 3'))
    await queue.stopped('task')
    detail.summary.status = 'idle'
    detail.summary.runId = 'run-1'
    detail.summary.runOutcome = 'completed'
    detail.approvals = [{ id: 'ap-1' } as TaskDetail['approvals'][number]]
    vi.mocked(options.check).mockImplementation(async writer => {
      if (writer.deviceId === revokedA.deviceId || writer.deviceId === revokedB.deviceId)
        throw new AppError(403, 'device-revoked', '已撤销')
    })
    const allItems = queue.view('task').map(row => ({ id: row.id, contentRevision: row.contentRevision ?? 0 }))
    // Both revoked items are marked `dropped` in a single resume attempt instead of requiring 2N clicks.
    await expect(
      queue.resume(
        'task',
        { orderRevision: 0, items: allItems, mode: 'arm' },
        async () => {},
        async () => {},
        actor,
      ),
    ).rejects.toMatchObject({ code: 'queue-paused' })
    expect(queue.view('task').map(row => row.state)).toEqual(['dropped', 'parked', 'dropped'])
    await queue.clear('task', { scope: 'dropped', orderRevision: 0, ids: [allItems[0]!.id, allItems[2]!.id] })
    // Confirming while `!ACTIVE` and `approvals.length > 0` arms onto `nextRunWait` without re-parking on changed().
    const remaining = [{ id: allItems[1]!.id, contentRevision: 0 }]
    expect(
      await queue.resume(
        'task',
        { orderRevision: 0, items: remaining, mode: 'arm' },
        async () => {},
        async () => {},
        actor,
      ),
    ).toEqual({ resumed: true, count: 1, mode: 'armed' })
    await queue.changed('task', false)
    await queue.changed('task', false, detail)
    expect(queue.view('task')).toMatchObject([{ text: 'Valid 2', state: 'waiting' }])
    expect(options.send).not.toHaveBeenCalled()
  })
  it('does not unpark followers on manual send of a waiting head and preserves 128-char or empty-runId anchors', async () => {
    const { queue, detail, options } = await fixture()
    const revoked: QueueActor = { ...actor, deviceId: 'revoked' }
    const run128A = `${'r'.repeat(127)}a`
    const run128B = `${'r'.repeat(127)}b`
    detail.summary.runId = run128A
    await queue.submit(actor, 'task', input('Head'))
    await queue.submit(revoked, 'task', input('Middle'))
    await queue.submit(actor, 'task', input('Follower'))
    await queue.stopped('task')
    detail.summary.status = 'cancelled'
    detail.summary.runOutcome = 'cancelled'
    vi.mocked(options.check).mockImplementation(async writer => {
      if (writer.deviceId === revoked.deviceId) throw new AppError(403, 'device-revoked', '已撤销')
    })
    const initial = queue.view('task')
    await expect(
      queue.resume(
        'task',
        { orderRevision: 0, items: initial.map(row => ({ id: row.id, contentRevision: 0 })), mode: 'arm' },
        async () => {},
        async () => {},
        actor,
      ),
    ).rejects.toMatchObject({ code: 'queue-paused' })
    // Confirm only Head before dropped Middle, then remove Middle -> queue is [Head (waiting), Follower (parked)].
    await queue.resume(
      'task',
      { orderRevision: 0, items: [{ id: initial[0]!.id, contentRevision: 0 }], mode: 'arm' },
      async () => {},
      async () => {},
      actor,
    )
    await queue.remove('task', initial[1]!.id)
    expect(queue.view('task').map(row => [row.text, row.state])).toEqual([
      ['Head', 'waiting'],
      ['Follower', 'parked'],
    ])
    // 128-char runId differing only at character 128 is distinguished accurately (not truncated at 128 with `>`).
    await queue.changed('task', false, detail)
    expect(queue.view('task')[0]?.state).toBe('waiting')
    // Manually sending the `waiting` Head must NOT silently unpark `Follower` without explicit confirmation.
    await queue.send('task', initial[0]!.id, async () => {}, actor, 0)
    expect(vi.mocked(options.send).mock.calls.map(call => call[2].text)).toEqual(['Head'])
    expect(queue.view('task')).toMatchObject([{ text: 'Follower', state: 'parked' }])
    // Empty-runId anchor (`runId: ''`) distinguishes idle confirmation from a subsequent 128-char completed run.
    detail.summary.status = 'failed'
    detail.summary.runId = ''
    detail.summary.runOutcome = 'failed'
    await queue.resume(
      'task',
      { orderRevision: 0, items: [{ id: initial[2]!.id, contentRevision: 0 }], mode: 'arm' },
      async () => {},
      async () => {},
      actor,
    )
    await queue.changed('task', false, detail)
    expect(queue.view('task')).toMatchObject([{ text: 'Follower', state: 'waiting' }])
    detail.summary.status = 'idle'
    detail.summary.runId = run128B
    detail.summary.runOutcome = 'completed'
    expect(queue.pendingIn('task', detail.summary)).toBe(true)
    await queue.changed('task', false, detail)
    expect(vi.mocked(options.send).mock.calls.map(call => call[2].text)).toEqual(['Head', 'Follower'])
  })
  it('maintains O(1) pending queries and zero transcript detail reads on hot event-flush paths with 50k receipts', async () => {
    const { dataDir, detail, options } = await fixture()
    const nowIso = new Date().toISOString()
    const settled = Array.from({ length: 50_000 }, (_, index) => ({
      ...actor,
      deviceId: `device-${Math.floor(index / 1000)}`,
      id: `settled-${index}`,
      sessionId: `past-${index % 50}`,
      requestId: `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
      sendRequestId: `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
      hash: '0'.repeat(64),
      queuedAt: nowIso,
      state: 'sent' as const,
      waitRunId: 'old',
    }))
    const liveQueued = Array.from({ length: 120 }, (_, index) => ({
      ...actor,
      id: `live-${index}`,
      sessionId: 'task',
      requestId: `10000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
      sendRequestId: `10000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
      hash: '1'.repeat(64),
      text: `Queued task ${index}`,
      queuedAt: nowIso,
      state: 'parked' as const,
      waitRunId: 'run-1',
      reason: '上一轮没有完成，请确认队列',
    }))
    await writeFile(join(dataDir, 'queues.json'), JSON.stringify({ version: 1, items: [...settled, ...liveQueued] }), { mode: 0o600 })
    const detailSpy = vi.fn(async () => structuredClone(detail))
    const headSpy = vi.fn(async () => {
      const { messages: _messages, ...head } = structuredClone(detail)
      return head
    })
    const opened = await PromptQueues.open({ ...options, detail: detailSpy, head: headSpy })
    detail.summary.status = 'failed'
    detail.summary.runId = 'run-1'
    detail.summary.runOutcome = 'failed'
    await opened.resume(
      'task',
      {
        orderRevision: 0,
        items: opened.view('task').map(row => ({ id: row.id, contentRevision: row.contentRevision ?? 0 })),
        mode: 'arm',
      },
      async () => {},
      async () => {},
      actor,
    )
    detailSpy.mockClear()
    headSpy.mockClear()
    const { messages: _messages, ...idleHead } = structuredClone(detail)
    const start = performance.now()
    let mismatch = false
    for (let i = 0; i < 2_000; i++) {
      if (opened.pending() !== 0 || opened.pendingIn('task') || opened.pendingIn('task', idleHead.summary)) mismatch = true
      await opened.changed('unwatched-session', false, undefined, idleHead)
      await opened.changed('task', false, undefined, idleHead)
    }
    for (let i = 0; i < 50; i++) if (opened.view('task').length !== 120) mismatch = true
    const elapsedMs = performance.now() - start
    // Zero full-transcript `detail()` or even `head()` calls on settled idle summary flushes, and O(1) hot queries across 50k receipts.
    expect(mismatch).toBe(false)
    expect(detailSpy).not.toHaveBeenCalled()
    expect(headSpy).not.toHaveBeenCalled()
    expect(elapsedMs).toBeLessThan(2_000)
    // Even when a turn completes and triggers FIFO dispatch, only lightweight `head()` is read (never full `detail()`).
    detail.summary.status = 'idle'
    detail.summary.runId = 'run-2'
    detail.summary.runOutcome = 'completed'
    await opened.changed('task', false)
    expect(detailSpy).not.toHaveBeenCalled()
    expect(headSpy).toHaveBeenCalled()
  })
})
