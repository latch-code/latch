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
  const append = (phase: Message['codexPhase'], text = ['```latch-reply', phase ?? 'Other harness', '```'].join('\n')) => {
    detail.messages.push({
      id: String(detail.messages.length),
      role: 'assistant',
      text,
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
  const code = ['示例', '```ts', 'const total = 3', '```'].join('\n')
  append('final_answer', ['````latch-reply', code, '````'].join('\n').replaceAll('\n', '\r\n'))
  await collect()
  expect(offer).toHaveBeenLastCalledWith(expect.objectContaining({ text: code }), false)
  offer.mockClear()
  for (const incomplete of [
    ['````latch-reply', code, '```'],
    ['````latch-reply', '```ts', 'unfinished code', '````'],
    ['```latch-reply', 'first', '```', 'private note', '```latch-reply', 'second', '```'],
    ['````latch-reply', 'first', '   ````', 'private note', '````latch-reply', 'second', '````'],
    ['````latch-reply', 'first', '````', 'private note'],
  ]) {
    append('final_answer', incomplete.join('\n'))
    await collect()
    expect(offer).not.toHaveBeenCalled()
  }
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

it('projects the latest visible Lark turn and its confirmed reply without exposing routing or drafts', async () => {
  const { store } = await open()
  await attached(store)
  const chat = { kind: 'group' as const, title: '编辑讨论', sender: '值班编辑', body: '请核对换行。\n 附件已补齐。' }
  const input = binding({ source: { ...source, chat } })
  const row = await attached(store, input)
  await attached(store, binding({ pluginId: 'elsewhere' }))
  await store.bind({ ...input, source: { ...source, chat: { ...chat, title: '另一个名称' } } })
  expect(store.get(session, row.id).chat).toEqual(chat)
  const visible = (id: string, agent: string) => id === session && agent === input.agentId
  const latest = new Map([[session, input.triggerHash]])
  expect(store.conversations(latest, () => false)).toEqual([])
  expect(store.conversations(new Map(), visible)).toEqual([])
  const expected = { sessionId: session, kind: chat.kind, title: chat.title, sender: chat.sender }
  const draft = await store.saveDraft({ ...mutation(row), text: '已经核对。' }, noop)
  expect(store.conversations(latest, visible)).toEqual([
    { ...expected, preview: '请核对换行。 附件已补齐。', status: 'draft', outgoing: false },
  ])
  const handler = effects(async () => ({ status: 'sent', receipt: 'connector-receipt' }))
  await store.decide({ ...mutation(draft), decision: 'allow' }, handler)
  expect(handler.send.mock.calls[0]?.[0].source.target).toEqual(source.target)
  expect(store.conversations(latest, visible)).toEqual([{ ...expected, preview: draft.text, status: 'sent', outgoing: true }])
  expect(store.summaries(session).find(item => item.id === row.id)).not.toHaveProperty('chat')
  await store.deleteSession(session)
  expect(store.conversations(latest, visible)).toEqual([])
})

it('groups only identified Lark peers and chats of the same Agent, bot and installation, independently of thread or sender names', async () => {
  const { store, dataDir } = await open()
  const group = {
    ...source,
    conversation: { kind: 'group-mention' as const, key: 'c'.repeat(64) },
    chat: { kind: 'group' as const, title: '编辑讨论', sender: '编辑甲', body: '请核对。' },
    target: { app: 'app-a', bot: 'bot-a', chat: 'chat-a', message: 'message-a' },
  }
  const latest = new Map<string, string>()
  const receive = async (id: string, changes: Partial<Parameters<PluginReplies['bind']>[0]> = {}) => {
    const input = binding({ source: group, triggerHash: sha256Hex(id), ...changes })
    await store.bind(input)
    await store.attach(input.turnRequestId, id)
    latest.set(id, input.triggerHash)
  }
  await receive('group')
  await receive('topic', {
    source: {
      ...group,
      target: { ...group.target, message: 'message-b', thread: 'true' },
      chat: { ...group.chat, title: '已改名', sender: '编辑乙' },
    },
  })
  await receive('other-agent', { agentId: 'other' })
  await receive('other-install', { ownerKey: 'another' })
  for (const field of ['app', 'bot', 'chat']) {
    await receive('other-' + field, { source: { ...group, target: { ...group.target, [field]: 'other' } } })
  }
  for (const key of ['c', 'd']) {
    await receive('private-' + key, {
      source: { ...group, conversation: { kind: 'private', key: key.repeat(64) }, chat: { ...group.chat, kind: 'private' } },
    })
  }
  await receive('legacy', { source: { ...source, chat: group.chat, target: group.target } })
  await receive('incomplete', { source: { ...group, target: { app: 'only-app' } } })
  await receive('unconfirmed', { source: { ...group, chat: { ...group.chat, kind: 'private' } } })
  const previews = store.conversations(latest, () => true)
  const byId = new Map(previews.map(row => [row.sessionId, row.conversationId]))
  const key = byId.get('group')
  expect(key).toMatch(/^[a-f0-9]{64}$/u)
  expect(byId.get('topic')).toBe(key)
  for (const id of ['legacy', 'incomplete', 'unconfirmed']) expect(byId.get(id)).toBeUndefined()
  expect(new Set(previews.map(row => row.conversationId).filter(Boolean)).size).toBe(8)
  expect(JSON.stringify(previews)).not.toMatch(/app-a|bot-a|chat-a|message-a|installed|cccccccccccc/u)
  expect((await open(dataDir)).store.conversations(latest, () => true)).toEqual(previews)
})

it('keeps an uncertain delivery visible behind a newer message without exposing the earlier body', async () => {
  const { store } = await open()
  const row = await attached(store)
  const draft = await store.saveDraft({ ...mutation(row), text: 'Earlier delivery' }, noop)
  await store.decide(
    { ...mutation(draft), decision: 'allow' },
    effects(async () => ({ status: 'unknown' })),
  )
  const next = binding({ triggerHash: 'b'.repeat(64), source: { ...source, message: 'Newest message' } })
  await attached(store, next)
  const rows = store.conversations(new Map([[session, next.triggerHash]]), () => true)
  expect(rows).toEqual([{ sessionId: session, preview: 'Newest message', outgoing: false, status: 'available', unknownCount: 1 }])
})

it('records the format with a confirmed receipt and retains literal display for older senders', async () => {
  const { store, dataDir } = await open()
  const cases: { result: PluginReplyResult; status: PluginReplyView['status']; format?: 'text' | 'markdown' }[] = [
    { result: { status: 'sent', receipt: 'rich', format: 'markdown' }, status: 'sent', format: 'markdown' },
    { result: { status: 'sent', receipt: 'literal', format: 'text' }, status: 'sent', format: 'text' },
    { result: { status: 'sent', receipt: 'legacy' }, status: 'sent' },
    { result: { status: 'sent', receipt: '', format: 'markdown' }, status: 'unknown' },
  ]
  for (const { result, status, format } of cases) {
    const row = await attached(store)
    const draft = await store.saveDraft({ ...mutation(row), text: '**确认**' }, noop)
    expect(draft).not.toHaveProperty('format')
    const decision = { ...mutation(draft), decision: 'allow' as const }
    const work = effects(async () => result)
    const sent = await store.decide(decision, work)
    expect(sent.status).toBe(status)
    expect(sent.format).toBe(format)
    expect(await store.decide(decision, work)).toEqual(sent)
    expect(work.send).toHaveBeenCalledTimes(1)
  }
  expect((await open(dataDir)).store.list(session)).toEqual(store.list(session))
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

it('uses an SSH grant only for fresh Lark defaults and rechecks the device before sending', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'ssh-lark-'))
  paths.push(dataDir)
  const now = Date.UTC(2026, 0, 1)
  let since = now - 1
  let active = true
  const epoch = randomUUID()
  const store = await PluginReplies.open({
    dataDir,
    now: () => now,
    larkDefaults: () => ({ since, deviceId: 'paired', deviceEpoch: epoch, ssh: true }),
    grantCurrent: (id, current, ssh) => active && ssh === true && id === 'paired' && current === epoch,
  })
  stores.push(store)
  const event = binding({
    settingsRevision: 'b'.repeat(64),
    source: {
      ...source,
      target: { app: 'app', bot: 'bot', chat: 'chat', message: 'message' },
      conversation: { kind: 'private', key: 'c'.repeat(64) },
      receivedAt: new Date(now).toISOString(),
    },
  })
  const ticket = store.ticket(event, undefined)
  await store.bind(event, undefined, undefined, ticket)
  await store.attach(event.turnRequestId, session)
  const row = store.list(session)[0]!
  expect(store.directDevice(session, row.id)).toBe('paired')
  active = false
  expect(store.directDevice(session, row.id)).toBeUndefined()
  active = true
  since = now
  expect(store.directDevice(session, row.id)).toBeUndefined()
  expect(store.ticket(event, session)).toBeUndefined()
})

it('directly delivers fresh original Lark messages only, retains review across upgrades and never replays an older answer', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'lark-conversation-'))
  paths.push(dataDir)
  const since = Date.UTC(2026, 0, 1)
  let time = since + 1
  const epoch = randomUUID()
  let currentEpoch = epoch
  const options: Parameters<typeof PluginReplies.open>[0] = {
    dataDir,
    now: () => time,
    larkDefaults: row =>
      row.pluginId === 'lark' && row.ownerKey === 'installed' ? { since, deviceId: 'installer', deviceEpoch: epoch } : undefined,
    grantCurrent: (id, grantEpoch) => id === 'installer' && grantEpoch === currentEpoch,
  }
  const openJournal = async () => {
    const store = await PluginReplies.open(options)
    stores.push(store)
    return store
  }
  let store = await openJournal()
  const incoming = (at = time) =>
    binding({
      settingsRevision: 'c'.repeat(64),
      source: {
        ...source,
        target: { app: 'fixture-app', bot: 'fixture-bot', chat: 'fixture-chat', message: randomUUID() },
        conversation: { key: 'b'.repeat(64), kind: 'private' },
        receivedAt: new Date(at).toISOString(),
      },
    })
  const accept = async (input: ReturnType<typeof incoming>, topic = session, previous?: string) => {
    await store.bind(input, previous, undefined, store.ticket(input, previous))
    await store.attach(input.turnRequestId, topic)
    return store.list(topic).find(row => row.turnRequestId === input.turnRequestId)!
  }
  const first = incoming()
  for (const input of [
    incoming(since),
    incoming(time + 10),
    { ...first, pluginId: 'fixture' },
    { ...first, ownerKey: 'different-install' },
    { ...first, source: { ...first.source, conversation: undefined } },
    { ...first, source: { ...first.source, receivedAt: undefined } },
  ])
    expect(store.ticket(input, undefined)).toBeUndefined()
  const old = incoming(since)
  const draft = await accept(old)
  await store.saveDraft({ ...mutation(draft), text: 'Already reviewed separately' }, noop)
  // A retry cannot promote the draft by supplying a later observation of the original receipt.
  const retry = { ...old, source: { ...old.source, receivedAt: first.source.receivedAt } }
  await store.bind(retry, session, undefined, store.ticket(retry, session))
  expect(store.directDevice(session, draft.id)).toBeUndefined()
  const row = await accept(first)
  expect(row.policy).toMatchObject({ mode: 'direct', revision: 0 })
  const send = effects(async () => ({ status: 'sent', receipt: 'reply-receipt' }))
  const decision = { ...mutation(row), decision: 'direct' as const, text: 'Hello' }
  expect(await store.decide(decision, send)).toMatchObject({ status: 'sent', automatic: true })
  await store.decide(decision, send)
  expect(send.send).toHaveBeenCalledTimes(1)
  expect(send.send.mock.calls[0]![0].source.target).toEqual(first.source.target)
  const nextInput = incoming()
  nextInput.source.conversation = { key: 'c'.repeat(64), kind: 'group-mention' }
  const group = await accept(nextInput, 'group')
  expect(store.directDevice('group', group.id)).toBe('installer')
  const raced = incoming()
  await store.bind(raced, session, undefined, store.ticket(raced, session))
  await store.releaseContinuation(raced.turnRequestId, session)
  await store.attach(raced.turnRequestId, 'replacement-topic')
  const replacement = store.list('replacement-topic')[0]!
  expect(store.directDevice('replacement-topic', replacement.id)).toBe('installer')
  const later = await accept(incoming(), session, session)
  const queued = incoming(),
    ticket = store.ticket(queued, session)
  await store.setPolicy({ ...mutation(row), baseRevision: 0, mode: 'review' }, noop, async () => {})
  await store.bind(queued, session, undefined, ticket)
  await store.attach(queued.turnRequestId, session)
  expect(store.directDevice(session, store.list(session)[0]!.id)).toBeUndefined()
  expect(store.directDevice(session, later.id)).toBeUndefined()
  const upgraded = { ...incoming(), settingsRevision: 'd'.repeat(64), pluginRevision: 'new' }
  const reassigned = { ...upgraded, agentId: 'different-agent' }
  expect(store.ticket(upgraded, 'new-topic')).toBeUndefined()
  expect(store.ticket(reassigned, 'another-agent-topic')).toBeUndefined()
  await store.close()
  // Also exercise migration of a user's explicit review stored by an earlier Host.
  const path = join(dataDir, 'agents', 'plugin-replies.json')
  const saved = JSON.parse(await readFile(path, 'utf8'))
  delete saved.larkOverrides
  await writeFile(path, JSON.stringify(saved))
  store = await openJournal()
  expect(store.ticket(upgraded, undefined)).toBeUndefined()
  const freshTopic = await accept(upgraded, 'new-topic')
  expect(freshTopic.policy?.mode).toBe('review')
  const grant = { ...mutation(freshTopic), deviceId: 'installer', baseRevision: 0, mode: 'direct' as const }
  await store.setPolicy(grant, noop, async () => {}, epoch)
  time++
  const fresh = { ...upgraded, turnRequestId: randomUUID(), source: { ...upgraded.source, receivedAt: new Date(time).toISOString() } }
  const underGrant = await accept(fresh, 'new-topic', 'new-topic')
  expect(store.directDevice('new-topic', underGrant.id)).toBe('installer')
  await store.close()
  store = await openJournal()
  expect(store.directDevice('new-topic', underGrant.id)).toBeUndefined()
  expect(store.ticket(fresh, 'new-topic')).toBeDefined()
  expect(store.ticket({ ...fresh, agentId: reassigned.agentId }, 'new-topic')).toBeUndefined()
  expect(store.ticket(fresh, 'another-topic')).toBeUndefined()
  currentEpoch = randomUUID()
  expect(store.ticket(fresh, 'new-topic')).toBeUndefined()
  const another = incoming()
  another.source.target = { ...another.source.target, chat: 'another-conversation' }
  expect(store.ticket(another, undefined)).toBeUndefined()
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

it('keeps a verified sender as a hash and a name, and gives one of them a say only while all it rests on holds', async () => {
  const start = Date.UTC(2026, 0, 1)
  let time = start
  let offered = true
  let standing = true
  const dataDir = await mkdtemp(join(tmpdir(), 'source-deciders-'))
  paths.push(dataDir)
  const reopen = async () => {
    const store = await PluginReplies.open({ dataDir, now: () => time, grantCurrent: () => standing, decisionsOffered: () => offered })
    stores.push(store)
    return store
  }
  const key = 'c'.repeat(64)
  const incoming = (sender = key, name = '周敏') =>
    binding({
      settingsRevision: '1'.repeat(64),
      source: {
        ...source,
        receivedAt: new Date(time).toISOString(),
        conversation: { key: 'a'.repeat(64), kind: 'private' },
        sender: { key: sender, name },
      },
    })
  let store = await reopen()
  const unhashed = binding({ source: { ...source, sender: { key: '周敏' } } })
  await expect(store.bind(unhashed)).rejects.toMatchObject({ code: 'plugin-reply-source' })
  const original = incoming()
  const first = await attached(store, original)
  expect(first.decider).toEqual({ name: '周敏', granted: false, revision: 0 })
  expect(store.hasDeciders()).toBe(false)
  expect(store.decider(session, first.id)).toBeUndefined()
  await store.close()
  const text = await readFile(join(dataDir, 'agents', 'plugin-replies.json'), 'utf8')
  const saved = JSON.parse(text)
  const hash: string = saved.rows[0].sender.hash
  expect(text).not.toContain(key)
  expect(saved.deciders).toBeUndefined()
  expect(saved.rows[0].source.sender).toBeUndefined()
  expect(saved.rows[0].sender).toEqual({ hash: store.senderOf(original, key), name: '周敏' })

  store = await reopen()
  const grant = { id: first.id, sessionId: session, requestId: randomUUID(), baseRevision: 0, deviceId: 'owner', mode: 'on' as const }
  // Whatever the Agent asks there is its own wording: the conversation must already take its replies unreviewed.
  expect(store.deciderPlan(grant)).toMatchObject({ changed: true, direct: false, senderHash: hash, senderName: '周敏' })
  await store.setPolicy({ ...mutation(first), baseRevision: 0, mode: 'direct' }, noop, async () => {})
  expect(store.deciderPlan(grant).direct).toBe(true)
  const audited: string[][] = []
  const granted = await store.setDecider(grant, noop, async (scope, sender) => void audited.push([scope, sender]), randomUUID())
  expect(granted.decider).toEqual({ name: '周敏', granted: true, revision: 1 })
  expect(audited).toEqual([[expect.stringMatching(/^[0-9a-f]{64}$/u), hash]])
  expect(store.hasDeciders()).toBe(true)
  expect(store.deciderPlan(grant).changed).toBe(false)
  await expect(store.setDecider({ ...grant, requestId: randomUUID() }, noop, async () => {})).rejects.toMatchObject({
    code: 'plugin-decider-changed',
  })

  // An event that arrived before the permission carries none of it.
  expect(store.decider(session, first.id)).toBeUndefined()
  time += 1_000
  const next = incoming()
  await store.bind(next, session, undefined, store.ticket(next, session))
  await store.attach(next.turnRequestId, session)
  const row = store.list(session)[0]!
  const held = { deviceId: 'owner', key: audited[0]![0], revision: 1, sender: hash, conversation: 'a'.repeat(64) }
  expect(store.decider(session, row.id)).toEqual(held)
  expect(store.latestOpen(session)).toMatchObject({ id: row.id, sender: hash, turnRequestId: next.turnRequestId })

  // Someone else's message in the same conversation.
  time += 1_000
  const stranger = incoming('e'.repeat(64), '路人')
  await store.bind(stranger, session, undefined, store.ticket(stranger, session))
  await store.attach(stranger.turnRequestId, session)
  const theirs = store.list(session)[0]!
  expect(theirs.decider).toEqual({ name: '路人', granted: false, revision: 1 })
  expect(store.decider(session, theirs.id)).toBeUndefined()
  expect(store.decider(session, row.id)).toEqual(held)

  // The plugin can no longer show a decision, the device no longer stands, or the event ran out of time.
  offered = false
  expect(store.decider(session, row.id)).toBeUndefined()
  expect(store.get(session, row.id).decider).toBeUndefined()
  offered = true
  standing = false
  expect(store.decider(session, row.id)).toBeUndefined()
  expect(store.get(session, row.id).decider).toMatchObject({ granted: false })
  standing = true
  const now = time
  time = Date.parse('2027-01-01T00:00:00.000Z')
  expect(store.decider(session, row.id)).toBeUndefined()
  time = now
  expect(store.decider(session, row.id)).toEqual(held)

  await store.recordDecision(session, row.id, randomUUID(), '发给团队')
  expect(store.get(session, row.id).decided).toEqual([{ at: new Date(time).toISOString(), choice: '发给团队', by: '周敏' }])

  // Back under review, nothing of the Agent's leaves unread, so nothing is answered outside either.
  await store.setPolicy({ ...mutation(row), baseRevision: 1, mode: 'review' }, noop, async () => {})
  expect(store.decider(session, row.id)).toBeUndefined()

  // One person per conversation: naming another replaces the first, and taking it back ends whoever holds it.
  const replaced = await store.setDecider({ ...grant, id: theirs.id, requestId: randomUUID(), baseRevision: 1 }, noop, async () => {})
  expect(replaced.decider).toEqual({ name: '路人', granted: true, revision: 2 })
  expect(store.get(session, row.id).decider).toMatchObject({ granted: false, revision: 2 })
  const off = await store.setDecider({ ...grant, requestId: randomUUID(), baseRevision: 2, mode: 'off' }, noop, async () => {})
  expect(off.decider).toMatchObject({ granted: false, revision: 3 })
  expect(store.get(session, theirs.id).decider).toMatchObject({ granted: false, revision: 3 })
  expect(store.hasDeciders()).toBe(false)

  await store.setDecider({ ...grant, requestId: randomUUID(), baseRevision: 3 }, noop, async () => {})
  await store.close()
  store = await reopen()
  expect(store.hasDeciders()).toBe(true)
  expect(store.get(session, first.id).decider).toMatchObject({ granted: true, revision: 4 })
  // Nothing bound before this start is answered from outside.
  expect(store.decider(session, row.id)).toBeUndefined()
  await store.deleteSession(session)
  expect(store.hasDeciders()).toBe(false)
})

it('shows no permission control for an event without a verified sender, a conversation or a plugin that can show decisions', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'source-deciders-'))
  paths.push(dataDir)
  const conversation = { key: 'a'.repeat(64), kind: 'private' as const }
  const sender = { key: 'c'.repeat(64) }
  const capable = await PluginReplies.open({ dataDir, grantCurrent: () => true, decisionsOffered: () => true })
  stores.push(capable)
  // A conversation has a setting of its own only under a settings revision, as every event of an installed plugin carries.
  const settingsRevision = '1'.repeat(64)
  const unsigned = await attached(capable, binding({ settingsRevision, source: { ...source, conversation } }))
  const nowhere = await attached(capable, binding({ settingsRevision, source: { ...source, sender } }))
  const signed = await attached(capable, binding({ settingsRevision, source: { ...source, conversation, sender } }))
  expect([unsigned.decider, nowhere.decider, signed.decider]).toEqual([undefined, undefined, { granted: false, revision: 0 }])
  const request = { sessionId: session, requestId: randomUUID(), baseRevision: 0, deviceId: 'owner', mode: 'on' as const }
  expect(() => capable.deciderPlan({ ...request, id: unsigned.id })).toThrow()
  expect(() => capable.deciderPlan({ ...request, id: nowhere.id })).toThrow()
  // A Host run without the capability reads the same journal as before.
  const { store } = await open()
  expect((await attached(store, binding({ settingsRevision, source: { ...source, conversation, sender } }))).decider).toBeUndefined()
})
