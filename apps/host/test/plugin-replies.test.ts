import { randomUUID } from 'node:crypto'
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { sha256Hex } from '@latch-code/core/node-kit'
import type { Message, PluginReplyView, TaskDetail } from '@latch-code/protocol'
import type { PluginReplyResult, PluginReplySource } from '@latch-code/sdk'
import { collectSourceReplyDrafts, recoverSourceReplyBindings } from '../src/source-reply-turn.ts'
import { PluginReplies, type PluginReplyDelivery } from '../src/plugin-replies.ts'

const stores: PluginReplies[] = []
const paths: string[] = []
afterEach(async () => {
  for (const replies of stores.splice(0)) await replies.close()
  for (const path of paths.splice(0)) await rm(path, { recursive: true, force: true })
})

const session = 'plugin-topic'
const noop = () => {}
const source: PluginReplySource = {
  account: '工作机器人',
  destination: '私聊 · 文档组',
  message: '请发给我周报。',
  target: { profile: 'work', chatId: 'chat-private', messageId: 'message-private' },
}
const binding = (changed: Partial<Parameters<PluginReplies['bind']>[0]> = {}) => ({
  pluginId: 'lark',
  ownerKey: 'installed',
  pluginRevision: 'first',
  triggerHash: 'a'.repeat(64),
  agentId: 'document-agent',
  turnRequestId: randomUUID(),
  source,
  expiresAt: '2027-01-01T00:00:00.000Z',
  ...changed,
})
async function open(path?: string, clock = () => Date.UTC(2026, 0, 1)) {
  const dataDir = path ?? (await mkdtemp(join(tmpdir(), 'source-replies-')))
  if (!path) paths.push(dataDir)
  const store = await PluginReplies.open({ dataDir, now: clock, grantCurrent: () => true })
  stores.push(store)
  return { store, dataDir }
}

async function attached(store: PluginReplies, input = binding()) {
  await store.bind(input)
  await store.attach(input.turnRequestId, session)
  return store.list(session).find(row => row.turnRequestId === input.turnRequestId)!
}
const mutation = (row: PluginReplyView) => ({
  id: row.id,
  sessionId: row.sessionId,
  baseRevision: row.revision,
  requestId: randomUUID(),
  deviceId: 'approver',
})
const effects = (send: (delivery: PluginReplyDelivery) => Promise<PluginReplyResult>) => ({
  authorize: noop,
  beforeSend: vi.fn(async () => {}),
  send: vi.fn(send),
})

it('offers only a final Codex answer for automatic delivery and requires review for an unclassified answer', async () => {
  const { store } = await open()
  const original = binding()
  await attached(store, original)
  const detail: TaskDetail = {
    summary: { harnessId: 'custom-codex', id: session, title: 'Topic', status: 'idle', updatedAt: '' },
    messages: [{ role: 'user', id: 'input', text: 'A message', requestId: original.turnRequestId }],
    liveText: '',
    approvals: [],
    cursor: 0,
  }
  const offer = vi.fn(async () => {})
  const collect = () =>
    collectSourceReplyDrafts(
      store,
      session,
      async () => detail,
      id => id === 'custom-codex',
      offer,
    )
  const append = (phase: Message['codexPhase']) => {
    detail.messages.push({
      id: String(detail.messages.length),
      role: 'assistant',
      text: ['```latch-reply', phase ?? 'Other harness', '```'].join('\n'),
      ...(phase ? { codexPhase: phase } : {}),
    })
  }
  for (const phase of ['commentary', 'partial_answer', 'unconfirmed'] as const) {
    append(phase)
    await collect()
    expect(offer).not.toHaveBeenCalled()
  }
  append('unknown')
  await collect()
  expect(offer).toHaveBeenLastCalledWith(expect.objectContaining({ text: 'unknown' }), true)
  append('final_answer')
  await collect()
  expect(offer).toHaveBeenLastCalledWith(expect.objectContaining({ text: 'final_answer' }), false)
  append(undefined)
  await collect()
  expect(offer).toHaveBeenLastCalledWith(expect.anything(), true)
  detail.summary.harnessId = 'standard'
  append(undefined)
  await collect()
  expect(offer).toHaveBeenLastCalledWith(expect.objectContaining({ text: 'Other harness' }), false)
})

it('binds each message before its session is attached and returns only the scoped display information', async () => {
  const { store } = await open()
  const a = binding()
  const b = binding({ source: { ...source, account: '另一账号', target: { profile: 'secondary', messageId: 'own-reply' } } })
  await store.bind(a)
  expect(store.list(session)).toEqual([])
  const first = await attached(store, a)
  const second = await attached(store, b)
  await store.bind({ ...a, expiresAt: '2028-01-01T00:00:00.000Z' })
  await store.attach(a.turnRequestId, session)
  expect(store.list(session)).toEqual([second, first])
  expect(JSON.stringify(store.list(session))).not.toContain('message-private')
  expect(first).not.toHaveProperty('ownerKey')
  expect(first).not.toHaveProperty('target')
  expect(store.list('another-topic')).toEqual([])
  expect(() => store.get('another-topic', first.id)).toThrow(expect.objectContaining({ code: 'plugin-reply-not-found' }))
  await expect(store.bind({ ...a, triggerHash: 'b'.repeat(64) })).rejects.toMatchObject({ code: 'request-conflict' })
  await expect(store.bind({ ...a, source: b.source })).rejects.toMatchObject({ code: 'request-conflict' })
  await expect(store.bind({ ...a, pluginRevision: 'changed' })).rejects.toMatchObject({ code: 'request-conflict' })
  await expect(store.attach(a.turnRequestId, 'wrong-topic')).rejects.toMatchObject({ code: 'request-conflict' })
  const save = { ...mutation(first), text: '只回复这条原消息。' }
  await expect(store.saveDraft({ ...save, sessionId: 'wrong-topic' }, noop)).rejects.toMatchObject({ code: 'plugin-reply-not-found' })
  const draft = await store.saveDraft(save, noop)
  expect(await store.saveDraft(save, noop)).toEqual(draft)
  await expect(store.saveDraft({ ...save, text: '变了' }, noop)).rejects.toMatchObject({ code: 'request-conflict' })
  expect(store.attention()).toEqual([
    { agentId: a.agentId, id: first.id, sessionId: session, turnRequestId: a.turnRequestId, revision: draft.revision },
  ])
  expect(store.sessionIds()).toEqual([session])
  const edits = { ...mutation(draft), text: '最终的正文\n' + '甲'.repeat(3200) }
  const latest = await store.saveDraft(edits, noop)
  const work = effects(async () => ({ status: 'sent', receipt: 'outgoing-message' }))
  await expect(store.decide({ ...mutation(draft), decision: 'allow' }, work)).rejects.toMatchObject({ code: 'plugin-reply-changed' })
  const decision = { ...mutation(latest), decision: 'allow' as const }
  expect(await store.decide(decision, work)).toMatchObject({ status: 'sent', receipt: 'outgoing-message', text: edits.text })
  expect(work.send.mock.calls[0]?.[0]).toMatchObject({
    source: a.source,
    turnRequestId: a.turnRequestId,
    text: edits.text,
    pluginRevision: 'first',
    triggerHash: 'a'.repeat(64),
  })
  expect(work.beforeSend.mock.calls).toHaveLength(1)
  expect(store.list(session).find(row => row.id === second.id)?.status).toBe('available')
  expect(store.attention()).toEqual([])
  await store.decide(decision, work)
  expect(work.send).toHaveBeenCalledTimes(1)
})

it('persists the send intent first, refuses another decision, and never dispatches an indeterminate operation again', async () => {
  const { store, dataDir } = await open()
  const row = await attached(store)
  const draft = await store.saveDraft({ ...mutation(row), text: '稍后见。' }, noop)
  const decision = { ...mutation(draft), decision: 'allow' as const }
  let markEntered!: (delivery: PluginReplyDelivery) => void
  let loseResponse!: () => void
  const entered = new Promise<PluginReplyDelivery>(resolve => {
    markEntered = resolve
  })
  const waiting = new Promise<void>(resolve => {
    loseResponse = resolve
  })
  const work = effects(async delivery => {
    markEntered(delivery)
    await waiting
    throw new Error('lost platform response')
  })
  const sending = store.decide(decision, work)
  const called = await entered
  try {
    const path = join(dataDir, 'agents', 'plugin-replies.json')
    expect((await stat(path)).mode & 0o777).toBe(0o600)
    const persisted = JSON.parse(await readFile(path, 'utf8'))
    expect(persisted.rows[0]).toMatchObject({ operationId: called.operationId, status: 'sending' })
    expect(store.list(session)[0]?.status).toBe('sending')
    expect((await store.decide(decision, work)).status).toBe('sending')
    await expect(store.decide({ ...mutation(draft), decision: 'reject' }, work)).rejects.toMatchObject({ code: 'plugin-reply-settled' })
    // Reopen a copy of the private state while the first process is definitely inside its sender.
    const crashed = await open(dataDir)
    expect(crashed.store.list(session)[0]?.status).toBe('unknown')
    expect((await crashed.store.decide(decision, work)).status).toBe('unknown')
    expect(work.send).toHaveBeenCalledTimes(1)
  } finally {
    loseResponse()
    expect((await sending).status).toBe('unknown')
  }
  const restored = (await open(dataDir)).store
  expect((await restored.decide(decision, work)).status).toBe('unknown')
  expect(work.send).toHaveBeenCalledTimes(1)
})

it('retains the original deadline, honors rejection, and stops before sending when the plugin or approver no longer qualifies', async () => {
  let now = Date.UTC(2026, 0, 1)
  const { store } = await open(undefined, () => now)
  const a = await attached(store, binding({ expiresAt: new Date(now + 10_000).toISOString() }))
  const draft = await store.saveDraft({ ...mutation(a), text: 'Hello!' }, noop)
  const work = effects(async () => ({ status: 'sent', receipt: 'not-used' }))
  const decision = { ...mutation(draft), decision: 'allow' as const }
  await expect(
    store.decide(decision, {
      ...work,
      beforeSend: async () => {
        throw Error('plugin was replaced')
      },
    }),
  ).rejects.toThrow('plugin was replaced')
  let approved = true
  await expect(
    store.decide(decision, {
      ...work,
      authorize: () => {
        if (!approved) throw Error('device revoked')
      },
      beforeSend: async () => {
        approved = false
      },
    }),
  ).rejects.toThrow('device revoked')
  expect(store.list(session)[0]?.status).toBe('draft')
  now += 10_001
  expect(store.attention()).toEqual([])
  await expect(store.decide(decision, work)).rejects.toMatchObject({ code: 'plugin-reply-expired' })
  const fresh = await attached(store)
  expect((await store.decide({ ...mutation(fresh), decision: 'reject' }, work)).status).toBe('rejected')
  await expect(store.saveDraft({ ...mutation(fresh), text: 'another' }, noop)).rejects.toMatchObject({ code: 'plugin-reply-settled' })
  expect(work.send).not.toHaveBeenCalled()
})

it('rejects unsafe display and drafts, and forgets a deleted topic without recreating a bound event', async () => {
  const { store, dataDir } = await open()
  const a = binding()
  const secret = 'lbt1.' + 'x'.repeat(43)
  await expect(store.bind({ ...a, source: { ...source, account: secret } })).rejects.toThrow()
  await expect(store.bind({ ...a, source: { ...source, target: { account: secret } } })).rejects.toThrow()
  await expect(store.bind({ ...a, source: { ...source, destination: 'valid\u202Eelsewhere' } })).rejects.toThrow()
  await expect(store.bind({ ...a, source: { ...source, destination: '\udfff' } })).rejects.toThrow()
  const row = await attached(store, a)
  await expect(store.saveDraft({ ...mutation(row), text: secret }, noop)).rejects.toMatchObject({ code: 'plugin-reply-text' })
  const draft = await store.saveDraft({ ...mutation(row), text: 'private body' }, noop)
  const work = effects(async () => ({ status: 'sent', receipt: '' }))
  expect((await store.decide({ ...mutation(draft), decision: 'allow' }, work)).status).toBe('unknown')
  await store.deleteSession(session)
  expect(store.list(session)).toEqual([])
  const persisted = await readFile(join(dataDir, 'agents', 'plugin-replies.json'), 'utf8')
  for (const value of [secret, draft.text, source.target.messageId]) expect(persisted).not.toContain(value)
  await expect(store.bind(a)).rejects.toMatchObject({ code: 'plugin-reply-settled' })
})

it('leaves recovery pending when the input or its unique original topic cannot be proven', async () => {
  for (const why of ['absent', 'hash', 'duplicate', 'partial', 'unreadable', 'not-first', 'steered']) {
    const { store } = await open()
    const pending = binding({ promptHash: sha256Hex('original') })
    await store.bind(pending)
    const input: Message = { id: 'm', role: 'user', text: 'original', requestId: pending.turnRequestId }
    const topics = ['a', 'b'].map(id => ({ id, agentId: pending.agentId }))
    await recoverSourceReplyBindings(
      store,
      async () => ({ topics, complete: why !== 'partial' }),
      async id => {
        if (id === 'b') {
          if (why === 'unreadable') throw Error('missing record')
          return { messages: why === 'duplicate' ? [input] : [] }
        }
        const messages =
          why === 'absent'
            ? []
            : why === 'hash'
              ? [{ ...input, text: 'different' }]
              : why === 'steered'
                ? [{ ...input, steered: true as const }]
                : why === 'not-first'
                  ? [{ ...input, requestId: randomUUID() }, input]
                  : [input]
        return { messages }
      },
    )
    expect(store.unattached(), why).toHaveLength(1)
    expect(store.list('a'), why).toEqual([])
  }
})

it('leaves an in-flight send unknown on shutdown and a late result cannot overwrite a newer Host journal', async () => {
  const { store, dataDir } = await open()
  const row = await attached(store)
  const draft = await store.saveDraft({ ...mutation(row), text: 'approved' }, noop)
  let accept!: () => void
  let called!: () => void
  const entered = new Promise<void>(resolve => {
    called = resolve
  })
  const platform = new Promise<void>(resolve => {
    accept = resolve
  })
  const work = effects(async () => {
    called()
    await platform
    return { status: 'sent', receipt: 'late' }
  })
  const decision = store.decide({ ...mutation(draft), decision: 'allow' }, work)
  await entered
  await store.close()
  const { store: newer } = await open(dataDir)
  await newer.deleteSession(session)
  accept()
  await expect(decision).rejects.toMatchObject({ code: 'host-closing' })
  expect((await open(dataDir)).store.list(session)).toEqual([])
})

it('keeps a full topic index within the 1 MiB native limit when the original replies occupy several MiB', async () => {
  const { store, dataDir } = await open()
  const sessionId = '会'.repeat(256)
  const item = binding({ source: { ...source, destination: '收'.repeat(256) } })
  await store.bind(item)
  await store.attach(item.turnRequestId, sessionId)
  const first = store.list(sessionId)[0]!
  const body = '字'.repeat(4_000)
  await store.saveDraft({ ...mutation(first), text: body }, noop)
  await store.close()
  const path = join(dataDir, 'agents', 'plugin-replies.json')
  const journal = JSON.parse(await readFile(path, 'utf8'))
  const row = journal.rows[0]
  journal.rows = Array.from({ length: 512 }, () => ({ ...row, id: randomUUID(), turnRequestId: randomUUID() }))
  await writeFile(path, JSON.stringify(journal))
  const newer = (await open(dataDir)).store
  const summaries = newer.summaries(sessionId)
  expect(summaries).toHaveLength(512)
  expect(Buffer.byteLength(JSON.stringify({ replies: summaries }))).toBeLessThan(1_048_576)
  expect(Buffer.byteLength(JSON.stringify(newer.list(sessionId)))).toBeGreaterThan(1_048_576)
  expect(newer.get(sessionId, summaries[0]!.id).text).toBe(body)
})

it('keeps a saved permission across a restart and recovers earlier turns for review only', async () => {
  let time = Date.UTC(2026, 0, 1)
  const clock = () => time
  const { store, dataDir } = await open(undefined, clock)
  const input = () =>
    binding({
      settingsRevision: '1'.repeat(64),
      source: { ...source, receivedAt: new Date(time).toISOString(), conversation: { key: 'a'.repeat(64), kind: 'private' } },
    })
  const first = await attached(store, input())
  const waiting = input()
  const beforeGrant = store.ticket(waiting, session)
  const base = { ...mutation(first), mode: 'direct' as const, baseRevision: 0 }
  await store.setPolicy(base, noop, async () => {})
  await store.bind(waiting, session, undefined, beforeGrant)
  await store.attach(waiting.turnRequestId, session)
  expect(store.directDevice(session, store.list(session)[0]!.id)).toBeUndefined()
  expect(store.ticket(input(), session)).toBeUndefined()
  time += 1_000
  const { receivedAt: _receivedAt, ...untimed } = waiting.source
  expect(store.ticket({ ...waiting, source: untimed }, session)).toBeUndefined()
  expect(
    store.ticket({ ...waiting, source: { ...waiting.source, receivedAt: new Date(time + 1_000).toISOString() } }, session),
  ).toBeUndefined()
  const next = input()
  const ticket = store.ticket(next, session)!
  expect(ticket.revision).toBe(1)
  expect(store.ticket({ ...next, settingsRevision: '2'.repeat(64) }, session)).toBeUndefined()
  expect(store.ticket({ ...next, pluginRevision: 'another' }, session)).toBeUndefined()
  expect(store.ticket({ ...next, agentId: 'another' }, session)).toBeUndefined()
  expect(store.ticket(next, 'another-session')).toBeUndefined()
  await store.bind(next, session, undefined, ticket)
  await store.attach(next.turnRequestId, session)
  const row = store.list(session)[0]!
  expect(store.directDevice(session, row.id)).toBe(base.deviceId)
  await store.close()
  const { store: reopened } = await open(dataDir, clock)
  expect(reopened.get(session, row.id).policy?.mode).toBe('direct')
  expect(reopened.directDevice(session, row.id)).toBeUndefined()
  const fresh = input()
  await reopened.bind(fresh, session, undefined, reopened.ticket(fresh, session))
  await reopened.attach(fresh.turnRequestId, session)
  expect(reopened.directDevice(session, reopened.list(session)[0]!.id)).toBe(base.deviceId)
  await reopened.deleteSession(session)
  expect(reopened.ticket(fresh, session)).toBeUndefined()
})

it('keeps the conversation grant while evicting its last expired reply and revokes it on topic deletion', async () => {
  let time = Date.UTC(2026, 0, 1)
  const clock = () => time
  const { store, dataDir } = await open(undefined, clock)
  const incoming = () =>
    binding({
      settingsRevision: '1'.repeat(64),
      source: { ...source, receivedAt: new Date(time).toISOString(), conversation: { key: 'a'.repeat(64), kind: 'private' } },
    })
  const first = await attached(store, { ...incoming(), expiresAt: new Date(time + 1).toISOString() })
  await store.setPolicy({ ...mutation(first), baseRevision: 0, mode: 'direct' }, noop, async () => {})
  await store.close()
  const path = join(dataDir, 'agents', 'plugin-replies.json')
  const saved = JSON.parse(await readFile(path, 'utf8'))
  const filler = { ...saved.rows[0], sessionId: 'another-topic', expiresAt: '2027-01-01T00:00:00.000Z' }
  saved.rows.push(...Array.from({ length: 511 }, () => ({ ...filler, id: randomUUID(), turnRequestId: randomUUID() })))
  await writeFile(path, JSON.stringify(saved))
  time += 1000
  const { store: reopened } = await open(dataDir, clock)
  const next = incoming()
  await reopened.bind(next, session, undefined, reopened.ticket(next, session))
  await reopened.attach(next.turnRequestId, session)
  expect(reopened.list(session)).toHaveLength(1)
  expect(reopened.directDevice(session, reopened.list(session)[0]!.id)).toBe('approver')
  await reopened.deleteSession(session)
  expect(reopened.ticket(next, session)).toBeUndefined()
})
