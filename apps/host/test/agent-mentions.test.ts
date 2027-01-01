import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, test, vi } from 'vitest'
import type { Approval, Message, TaskDetail, TaskSummary } from '@latch-code/protocol'
import { AppError } from '@latch-code/sdk'
import { AgentJournal } from '../src/agent-journal.ts'
import { AgentMentions } from '../src/agent-mentions.ts'
import type { DeviceCaller } from '../src/routes/registry.ts'

const source = 'general'
const target = `agt_${randomUUID()}`
const caller = { device: { id: 'dev_owner' } } as DeviceCaller
const cleanup: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close()
})

async function fixture(emptyChats = false, agents: string[] = [source, target]) {
  const live = new Set(agents)
  const events: string[] = []
  const directory = await mkdtemp(join(tmpdir(), 'latch-mentions-'))
  cleanup.push(() => rm(directory, { recursive: true, force: true }))
  const delivered = new Set<string>()
  const messages: Message[] = []
  const labels: Array<string | undefined> = []
  const summary: TaskSummary = { id: 'target', harnessId: 'standard', title: '', status: 'idle', updatedAt: '', runOutcome: 'completed' }
  const approvals: Approval[] = []
  let loseAnswer = false
  let audited = 0
  const detail = vi.fn<() => Promise<TaskDetail>>(async () => ({ summary, cursor: 0, liveText: '', approvals, messages }))
  const open = async () => {
    const service = await AgentMentions.open(directory, {
      access() {},
      owner(id) {
        events.push(`owner:${id}`)
        if (!live.has(id)) throw new AppError(404, 'agent-not-found', 'missing')
      },
      owners: () => new Set(live),
      slot: async () => (emptyChats ? { state: 'empty' } : { state: 'ready', sessionId: 'target' }),
      detail,
      inputs: detail,
      async audit() {
        audited++
        events.push('audit')
      },
      async deliver(_, mention, authorize) {
        authorize()
        events.push('deliver')
        labels.push(mention.sourceLabel)
        if (!delivered.has(mention.dispatchId)) {
          delivered.add(mention.dispatchId)
          messages.push(
            { role: 'user', id: randomUUID(), requestId: mention.dispatchId, text: mention.text },
            { role: 'assistant', id: randomUUID(), text: 'only this reply' },
          )
        }
        if (loseAnswer) {
          loseAnswer = false
          throw new AppError(503, 'result-unknown', 'No response')
        }
        return 'target'
      },
      changed() {},
    })
    cleanup.push(() => service.close())
    return service
  }
  return {
    open,
    directory,
    delivered,
    detail,
    messages,
    labels,
    summary,
    approvals,
    lost: () => {
      loseAnswer = true
    },
    audits: () => audited,
    live,
    events,
  }
}

const body = (requestId = randomUUID()) => ({ requestId, target: { kind: 'agent', customAgentId: target }, text: 'review this' })

test('a lost delivery is read without re-sending and a restart reuses the exact target request', async () => {
  const f = await fixture()
  const service = await f.open()
  const input = body()
  f.lost()
  await expect(service.send(caller, source, input)).rejects.toMatchObject({ code: 'agent-mention-unknown' })
  await service.close()
  const reopened = await f.open()
  expect(await reopened.list(caller, source)).toMatchObject([{ status: 'completed', reply: { text: 'only this reply' } }])
  await expect(reopened.send(caller, source, input)).resolves.toMatchObject({ status: 'completed' })
  await expect(reopened.send({ device: { id: 'another' } } as DeviceCaller, source, input)).rejects.toMatchObject({
    code: 'request-conflict',
  })
  expect(f.audits()).toBe(1)
  expect(f.delivered.size).toBe(1)
})

test('concurrent reads return the observed outcome before disk and keep it across a later turn and restart', async () => {
  const f = await fixture()
  f.summary.status = 'running'
  delete f.summary.runOutcome
  const service = await f.open()
  const sent = await service.send(caller, source, body())
  const writes = vi.spyOn(AgentJournal.prototype, 'change')
  try {
    f.summary.status = 'idle'
    f.summary.runOutcome = 'completed'
    const read = () => service.get(caller, source, sent.id)
    expect((await Promise.all([read(), read()])).map(receipt => receipt.status)).toEqual(['completed', 'completed'])
    expect(writes).not.toHaveBeenCalled()
    f.messages.push({ role: 'user', id: 'later', text: 'The next question' })
    f.summary.status = 'running'
    delete f.summary.runOutcome
    expect((await read()).status).toBe('completed')
    await service.close()
    expect(writes).toHaveBeenCalledTimes(1)
    expect((await (await f.open()).get(caller, source, sent.id)).status).toBe('completed')
  } finally {
    writes.mockRestore()
  }
})

test('a read racing a replacement prompt durably records the exact older terminal before acknowledging it', async () => {
  const f = await fixture()
  f.summary.status = 'running'
  delete f.summary.runOutcome
  const service = await f.open()
  const receipt = await service.send(caller, source, body())
  f.summary.status = 'idle'
  f.summary.runOutcome = 'completed'
  const stale = structuredClone(await f.detail())
  let deliver!: (value: TaskDetail) => void
  let started!: () => void
  const reading = new Promise<void>(resolve => {
    started = resolve
  })
  const held = new Promise<TaskDetail>(resolve => {
    deliver = resolve
  })
  f.detail.mockImplementationOnce(() => {
    started()
    return held
  })
  const read = service.get(caller, source, receipt.id)
  await reading
  await service.withNextPrompt(target, 'target', 'replacement', async () => {
    f.summary.status = 'running'
    delete f.summary.runOutcome
    f.messages.push({ role: 'user', id: 'replacement', text: 'Next turn' })
  })
  deliver(stale)
  expect((await read).status).toBe('completed')
  // Open from disk immediately without draining the old process's work by gracefully closing it.
  expect((await (await f.open()).get(caller, source, receipt.id)).status).toBe('completed')
})

test('a concurrent read sees the exact outcome checkpointed while its driver read was in progress', async () => {
  const f = await fixture()
  f.summary.status = 'running'
  delete f.summary.runOutcome
  const service = await f.open()
  const receipt = await service.send(caller, source, body())
  let release!: () => void
  let started!: () => void
  const reading = new Promise<void>(resolve => {
    started = resolve
  })
  const held = new Promise<void>(resolve => {
    release = resolve
  })
  const detail = f.detail.getMockImplementation()!
  f.detail.mockImplementationOnce(async () => {
    started()
    await held
    return detail()
  })
  const slow = service.get(caller, source, receipt.id)
  await reading
  f.summary.status = 'idle'
  f.summary.runOutcome = 'completed'
  expect((await service.get(caller, source, receipt.id)).status).toBe('completed')
  await service.withNextPrompt(target, 'target', 'replacement', async () => {
    f.summary.status = 'running'
    delete f.summary.runOutcome
    f.messages.push({ role: 'user', id: 'replacement', text: 'Next turn' })
  })
  release()
  expect((await slow).status).toBe('completed')
})

test.each([false, true])(
  'checkpoints the last target outcome before its first follow-up even if no client rereads it (restart: %s)',
  async restart => {
    const f = await fixture()
    f.summary.status = 'running'
    delete f.summary.runOutcome
    const service = await f.open()
    const receipt = await service.send(caller, source, body())
    const submit = vi.fn(async () => {})
    await expect(service.withNextPrompt(target, 'target', 'replacement', submit)).rejects.toMatchObject({ code: 'task-running' })
    expect(submit).not.toHaveBeenCalled()
    const [dispatchId] = f.delivered
    await service.withNextPrompt(target, 'target', dispatchId!, submit)
    expect(submit).toHaveBeenCalledOnce()
    if (restart) await service.close()
    f.summary.status = 'idle'
    f.summary.runOutcome = 'completed'
    const current = restart ? await f.open() : service
    await current.withNextPrompt(target, 'target', 'replacement', async () => {
      f.summary.status = 'running'
      delete f.summary.runOutcome
      f.messages.push({ role: 'user', id: 'replacement', text: 'Next turn' })
      expect((await (await f.open()).get(caller, source, receipt.id)).status).toBe('completed')
    })
  },
)

test('an unknown outcome write blocks replacement and still lets shutdown release its resources', async () => {
  const f = await fixture()
  f.summary.status = 'running'
  delete f.summary.runOutcome
  const service = await f.open()
  const receipt = await service.send(caller, source, body())
  f.summary.status = 'idle'
  f.summary.runOutcome = 'completed'
  const agents = join(f.directory, 'agents')
  const unavailable = join(f.directory, 'agents-unavailable')
  await rename(agents, unavailable)
  try {
    expect((await service.get(caller, source, receipt.id)).status).toBe('completed')
    const submit = vi.fn(async () => {})
    await expect(service.withNextPrompt(target, 'target', 'replacement', submit)).rejects.toMatchObject({ code: 'agent-write-unknown' })
    expect(submit).not.toHaveBeenCalled()
    await expect(service.close()).resolves.toBeUndefined()
  } finally {
    await rename(unavailable, agents)
  }
  const reopened = await f.open()
  await reopened.withNextPrompt(target, 'target', 'replacement', async () => {
    f.summary.status = 'running'
    delete f.summary.runOutcome
    f.messages.push({ role: 'user', id: 'replacement', text: 'Next turn' })
  })
  await expect(reopened.get(caller, source, receipt.id)).resolves.toMatchObject({ status: 'completed' })
})

test('links a pending decision only to the delivered turn, including before it has a reply', async () => {
  const f = await fixture()
  f.summary.status = 'running'
  delete f.summary.runOutcome
  const service = await f.open()
  const sent = await service.send(caller, source, body())
  const question = f.messages[0]!
  question.turnId = 'peer-run'
  f.messages.splice(1)
  f.summary.runId = question.turnId
  f.summary.status = 'waiting-approval'
  const approval = { id: 'decision', sessionId: 'target', toolName: 'edit', toolCallId: 'edit-1', reason: 'Review', requestedAt: '' }
  f.approvals.push(approval)
  expect((await service.get(caller, source, sent.id)).approval).toBeUndefined()
  f.messages.push({ role: 'tool', id: 'tool:edit-1', text: 'edit' })
  const waiting = await service.get(caller, source, sent.id)
  expect(waiting).toMatchObject({
    targetMessageId: question.id,
    status: 'waiting-approval',
    approval: { id: 'decision', runId: 'peer-run' },
  })
  expect(waiting.reply).toBeUndefined()
  f.messages.push({ id: 'later', role: 'user', text: 'A new question', turnId: 'later-run' })
  f.summary.runId = 'later-run'
  const old = await service.get(caller, source, sent.id)
  expect(old.targetMessageId).toBe(question.id)
  expect(old.approval).toBeUndefined()
})

test('an autonomous consultation keeps its safe original attribution when the source is renamed before retry', async () => {
  const f = await fixture()
  const service = await f.open()
  const input = body()
  const origin = { mode: 'text-only' as const, sessionId: 'source-chat', name: 'Editor」 ' + 'lmg1.' + 'a'.repeat(43), authorize() {} }
  f.lost()
  await expect(service.send(caller, source, input, origin)).rejects.toMatchObject({ code: 'agent-mention-unknown' })
  await expect(service.send(caller, source, input, { ...origin, mode: 'own-permissions' })).rejects.toMatchObject({
    code: 'request-conflict',
  })
  await service.send(caller, source, input, { ...origin, name: 'Renamed' })
  expect(f.labels).toHaveLength(2)
  expect(f.labels[0]).toContain('Editor')
  expect(f.labels[0]).not.toMatch(/lmg1|」/u)
  expect(f.labels[1]).toBe(f.labels[0])
})

test('a mention carries no reference grant or credential, and redacts a reply before clipping it', async () => {
  const fixtureState = await fixture()
  const service = await fixtureState.open()
  const secret = 'lmg1.' + 'a'.repeat(43)
  await expect(service.send(caller, source, { ...body(), text: secret })).rejects.toMatchObject({ code: 'agent-mention-secret' })
  await expect(service.send(caller, source, { ...body(), text: `[conversation-ref:${randomUUID()}]` })).rejects.toMatchObject({
    code: 'agent-mention-reference',
  })
  expect(fixtureState.audits()).toBe(0)
  const sent = await service.send(caller, source, body())
  const answer = fixtureState.messages.at(-1)!
  answer.text = 'z'.repeat(15_990) + secret + ' later text'
  const shown = await service.get(caller, source, sent.id)
  expect(shown.reply?.text).not.toContain('lmg1.')
  expect(shown.reply?.more).toBe(true)
})

test('a full mention history preserves unknown submissions, retires a refusal and recognizes its receipt', async () => {
  const f = await fixture()
  const rows = Array.from({ length: 2048 }, (_, index) => ({
    id: randomUUID(),
    requestId: randomUUID(),
    sourceAgentId: source,
    targetAgentId: target,
    initiator: 'person',
    text: 'previous question',
    createdAt: new Date(0).toISOString(),
    deviceId: caller.device.id,
    dispatchId: randomUUID(),
    ...(index === 100 ? { refusal: { status: 409, code: 'busy', message: 'busy' } } : {}),
  }))
  await mkdir(join(f.directory, 'agents'), { mode: 0o700 })
  await writeFile(join(f.directory, 'agents', 'mentions.json'), JSON.stringify({ records: rows, retired: {} }), { mode: 0o600 })
  const service = await f.open()
  await expect(service.send(caller, source, body())).resolves.toMatchObject({ status: 'completed' })
  await expect(service.send(caller, source, body(rows[100]!.requestId))).rejects.toMatchObject({ code: 'agent-mention-expired' })
  expect(service.wasDispatched(target, rows[0]!.dispatchId)).toBe(true)
  expect(service.wasDispatched(target, rows[100]!.dispatchId)).toBe(false)
  expect(f.audits()).toBe(1)
})

test.each([false, true])(
  'deleting the addressed chat erases the exchange and bars replay of its lost response (first chat: %s)',
  async empty => {
    const f = await fixture(empty)
    const service = await f.open()
    const input = body()
    f.lost()
    await expect(service.send(caller, source, input)).rejects.toMatchObject({ code: 'agent-mention-unknown' })
    if (empty) {
      f.detail.mockResolvedValueOnce({ summary: { ...f.summary, id: 'unrelated' }, cursor: 0, liveText: '', approvals: [], messages: [] })
      await service.recordFirstMention(target, 'unrelated')
      await service.forget('session', 'unrelated')
      await expect(service.byRequest(caller, source, input.requestId)).resolves.toMatchObject({
        requestId: input.requestId,
        canRetry: true,
      })
    }
    await service.recordFirstMention(target, 'target')
    await service.forget('session', 'target')
    await service.close()
    const reopened = await f.open()
    expect(await reopened.list(caller, source)).toEqual([])
    await expect(reopened.send(caller, source, input)).rejects.toMatchObject({ code: 'agent-mention-expired' })
    expect(f.delivered.size).toBe(1)
  },
)

test('deletion cannot lose the only delivery evidence of an unconfirmed first mention', async () => {
  const f = await fixture(true)
  const service = await f.open()
  const input = body()
  f.lost()
  await expect(service.send(caller, source, input)).rejects.toMatchObject({ code: 'agent-mention-unknown' })
  await service.recordFirstMention(target, 'target')
  f.messages.length = 0
  await service.close()

  // The Driver deleted the chat just before the Host stopped, so the original first message is no longer readable.
  const reopened = await f.open()
  await expect(reopened.send(caller, source, input)).resolves.toMatchObject({ status: 'unknown' })
  expect((await reopened.byRequest(caller, source, input.requestId)).canRetry).toBeUndefined()
  expect(f.labels).toHaveLength(1)
  await reopened.forget('session', 'target')
  await expect(reopened.send(caller, source, input)).rejects.toMatchObject({ code: 'agent-mention-expired' })
})

test('reserves space for deleting a live exchange when the seven-day receipt budget is full', async () => {
  const f = await fixture()
  const input = body()
  const now = Date.now()
  const retired = Object.fromEntries(Array.from({ length: 32_767 }, (_, index) => [index.toString(16).padStart(64, '0'), now + 60_000]))
  await mkdir(join(f.directory, 'agents'), { mode: 0o700 })
  await writeFile(join(f.directory, 'agents', 'mentions.json'), JSON.stringify({ records: [], retired }), { mode: 0o600 })
  const service = await f.open()
  await service.send(caller, source, input)
  await expect(service.send(caller, source, body())).rejects.toMatchObject({ code: 'agent-mention-receipts-full' })
  await service.forget('session', 'target')
  expect(await service.list(caller, source)).toEqual([])
  await expect(service.send(caller, source, input)).rejects.toMatchObject({ code: 'agent-mention-expired' })
  await expect(service.send(caller, source, body())).rejects.toMatchObject({ code: 'agent-mention-receipts-full' })
  expect(f.delivered.size).toBe(1)
})

test('a person delivers to an Agent with no source Agent on the Host, once, and reads it back by request', async () => {
  const f = await fixture(false, [target])
  const service = await f.open()
  const input = body()
  const sent = await service.send(caller, undefined, input)
  expect(sent).toMatchObject({ initiator: 'person', targetAgentId: target, status: 'completed', reply: { text: 'only this reply' } })
  expect(sent).not.toHaveProperty('sourceAgentId')
  expect(sent.sourceSessionId).toBeUndefined()
  expect(f.events.indexOf('audit')).toBeLessThan(f.events.indexOf('deliver'))
  expect(f.events.filter(event => event.startsWith('owner:'))).toEqual(expect.arrayContaining([`owner:${target}`]))
  expect(f.events.every(event => !event.startsWith('owner:') || event === `owner:${target}`)).toBe(true)
  await expect(service.send(caller, undefined, input)).resolves.toMatchObject({ id: sent.id, status: 'completed' })
  await expect(service.send(caller, undefined, { ...input, text: 'changed' })).rejects.toMatchObject({ code: 'request-conflict' })
  await expect(service.send({ device: { id: 'another' } } as DeviceCaller, undefined, input)).rejects.toMatchObject({
    code: 'request-conflict',
  })
  expect(f.audits()).toBe(1)
  expect(f.delivered.size).toBe(1)
  await expect(service.deliveryByRequest(caller, input.requestId)).resolves.toMatchObject({ id: sent.id, status: 'completed' })
  await expect(service.deliveryByRequest({ device: { id: 'another' } } as DeviceCaller, input.requestId)).rejects.toMatchObject({
    code: 'agent-mention-missing',
  })
  await expect(service.deliveryByRequest(caller, randomUUID())).rejects.toMatchObject({ code: 'agent-mention-missing' })
  // No Agent's chat lists it, and a per-Agent lookup cannot reach it.
  f.live.add(source)
  expect(await service.list(caller, source)).toEqual([])
  await expect(service.byRequest(caller, source, input.requestId)).rejects.toMatchObject({ code: 'agent-mention-missing' })
  f.live.delete(source)
  await service.close()
  const reopened = await f.open()
  await expect(reopened.deliveryByRequest(caller, input.requestId)).resolves.toMatchObject({ id: sent.id, status: 'completed' })
})

test('a delivery refuses conversation references and credentials before auditing', async () => {
  const f = await fixture(false, [target])
  const service = await f.open()
  await expect(service.send(caller, undefined, { ...body(), text: `[conversation-ref:${randomUUID()}]` })).rejects.toMatchObject({
    code: 'agent-mention-reference',
  })
  await expect(service.send(caller, undefined, { ...body(), text: 'lmg1.' + 'a'.repeat(43) })).rejects.toMatchObject({
    code: 'agent-mention-secret',
  })
  expect(f.audits()).toBe(0)
  expect(f.delivered.size).toBe(0)
})

test('the delivery lookup finds an earlier delegation sent through 通用 without checking that 通用 exists', async () => {
  const f = await fixture()
  const service = await f.open()
  const input = body()
  f.lost()
  await expect(service.send(caller, source, input)).rejects.toMatchObject({ code: 'agent-mention-unknown' })
  f.events.length = 0
  await expect(service.deliveryByRequest(caller, input.requestId)).resolves.toMatchObject({ sourceAgentId: source, targetAgentId: target })
  expect(f.events).not.toContain(`owner:${source}`)
  // Retrying it through the delivery route is the same request: it is read, not delivered again.
  await expect(service.send(caller, undefined, input)).resolves.toMatchObject({ sourceAgentId: source, status: 'completed' })
  expect(f.delivered.size).toBe(1)
  expect(f.audits()).toBe(1)
  // A retry that would dispatch again still answers to the Agent it was sent from.
  const unconfirmed = body()
  f.lost()
  await expect(service.send(caller, source, unconfirmed)).rejects.toMatchObject({ code: 'agent-mention-unknown' })
  f.live.delete(source)
  f.events.length = 0
  await expect(service.send(caller, undefined, unconfirmed)).rejects.toMatchObject({ code: 'agent-mention-unknown' })
  expect(f.events).toContain(`owner:${source}`)
  expect(f.events).not.toContain('deliver')
})

test('deleting the target disposes of a delivery, and a restart drops one whose target is gone', async () => {
  const f = await fixture(false, [target])
  const service = await f.open()
  const first = body()
  await service.send(caller, undefined, first)
  await service.forget('agent', target)
  await expect(service.deliveryByRequest(caller, first.requestId)).rejects.toMatchObject({ code: 'agent-mention-missing' })
  await expect(service.send(caller, undefined, first)).rejects.toMatchObject({ code: 'agent-mention-expired' })
  const second = body()
  await service.send(caller, undefined, second)
  await service.close()
  f.live.delete(target)
  const reopened = await f.open()
  await expect(reopened.deliveryByRequest(caller, second.requestId)).rejects.toMatchObject({ code: 'agent-mention-missing' })
})

test('pages settled history without hiding older unresolved work or reading every target', async () => {
  const f = await fixture()
  const records = Array.from({ length: 137 }, (_, index) => ({
    id: randomUUID(),
    requestId: randomUUID(),
    sourceAgentId: source,
    targetAgentId: target,
    initiator: 'person',
    text: 'question ' + index,
    createdAt: new Date(index).toISOString(),
    deviceId: caller.device.id,
    dispatchId: randomUUID(),
    ...(index === 0 ? {} : { refusal: { status: 409, code: 'busy', message: 'busy' } }),
  }))
  await mkdir(join(f.directory, 'agents'), { mode: 0o700 })
  await writeFile(join(f.directory, 'agents', 'mentions.json'), JSON.stringify({ records, retired: {} }), { mode: 0o600 })
  const service = await f.open()
  const first = await service.readPage(caller, source, { limit: 50 })
  expect(first.mentions.map(m => m.id)).toEqual([records[0]!.id, ...records.slice(-50).map(r => r.id)])
  const second = await service.readPage(caller, source, { limit: 50, before: first.before })
  const third = await service.readPage(caller, source, { limit: 50, before: second.before })
  expect([...third.mentions, ...second.mentions].map(m => m.id)).toEqual(records.slice(1, -50).map(r => r.id))
  expect(third.before).toBeUndefined()
  await expect(service.readPage(caller, source, { limit: 50, before: randomUUID() })).rejects.toMatchObject({
    code: 'agent-history-changed',
  })
})
