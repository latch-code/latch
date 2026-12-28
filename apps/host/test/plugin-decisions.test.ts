import { randomUUID } from 'node:crypto'
import { afterEach, expect, it, vi } from 'vitest'
import { sha256Hex } from '@latch-code/core/node-kit'
import type { AgentQuestion } from '@latch-code/protocol'
import { AppError, type PluginDecisionOffer, type PluginDecisionOfferResult, type PluginDecisionSettlement } from '@latch-code/sdk'
import { PluginDecisions, type PluginDecisionsOptions } from '../src/plugin-decisions.ts'
import type { ConversationDecider, OpenReplyEvent } from '../src/plugin-replies.ts'

const relays: PluginDecisions[] = []
afterEach(async () => {
  for (const relay of relays.splice(0)) await relay.close()
})

const session = 'plugin-topic'
const senderKey = 'c'.repeat(64)
const conversation = 'a'.repeat(64)
const senderOf = (key: string) => sha256Hex(`sender:${key}`)
/** Everything the relay does here is promise work, so one turn of the event loop lets it finish. */
const flush = () => new Promise<void>(resolve => setImmediate(resolve))
type Answer = Parameters<PluginDecisionsOptions['answer']>[0]

const inner = (changed: Partial<AgentQuestion['questions'][number]> = {}): AgentQuestion['questions'][number] => ({
  id: 'inner',
  label: '选择收件人',
  multiple: false,
  options: [
    { id: 'team', label: '发给团队' },
    { id: 'lead', label: '只发给负责人', description: '稍后再群发' },
  ],
  ...changed,
})
const question = (changed: Partial<AgentQuestion> = {}): AgentQuestion => ({
  id: 'question-1',
  toolCallId: 'call-1',
  prompt: '周报发给谁？',
  state: 'pending',
  questions: [inner()],
  ...changed,
})
const many = Array.from({ length: 7 }, (_, index) => ({ id: `o${index}`, label: `第 ${index} 项` }))
const leaking = [
  { id: 'a', label: `用 ghp_${'A'.repeat(36)}` },
  { id: 'b', label: '不用' },
]

function setup() {
  const event: OpenReplyEvent = {
    id: randomUUID(),
    pluginId: 'lark',
    ownerKey: 'installed',
    pluginRevision: 'first',
    triggerHash: 'b'.repeat(64),
    agentId: 'document-agent',
    turnRequestId: randomUUID(),
    source: {
      account: '工作机器人',
      destination: '私聊 · 文档组',
      message: '请发周报。',
      target: { profile: 'work', chatId: 'chat-private', messageId: 'message-private' },
      receivedAt: '2026-01-01T00:00:00.000Z',
      conversation: { key: conversation, kind: 'private' },
    },
    expiresAt: '2026-01-02T00:00:00.000Z',
    sender: senderOf(senderKey),
  }
  const grant: ConversationDecider = {
    deviceId: 'owner-device',
    key: 'd'.repeat(64),
    revision: 1,
    sender: senderOf(senderKey),
    conversation,
  }
  const world = {
    time: Date.UTC(2026, 0, 1, 1),
    any: true,
    questions: [question()],
    states: new Map<string, 'pending' | 'answering' | 'answered' | 'closed'>(),
    turn: event.turnRequestId as string | undefined,
    event: event as OpenReplyEvent | undefined,
    grant: grant as ConversationDecider | undefined,
    shown: { status: 'shown', receipt: 'card-1' } as PluginDecisionOfferResult,
    trail: [] as string[],
  }
  const handler = vi.fn(async (_offer: PluginDecisionOffer) => world.shown)
  const settled = vi.fn(async (_settlement: PluginDecisionSettlement) => {})
  const release = vi.fn()
  const read = vi.fn((_sessionId: string) => world.questions)
  const verify = vi.fn((_sessionId: string, _event: OpenReplyEvent, _deviceId: string) => {})
  const audit = vi.fn<PluginDecisionsOptions['audit']>(async item => {
    world.trail.push(item.action)
  })
  const record = vi.fn(async () => {})
  // What the real answer path does once it accepts: authorize, audit, authorize, hand over, then publish the change.
  const answer = vi.fn(async (input: Answer) => {
    input.authorize()
    await input.audit()
    input.authorize()
    input.accepted()
    world.trail.push('handed-over')
    world.questions = []
    world.states.set(input.questionId, 'answered')
    relay.touch(input.sessionId)
  })
  const relay = new PluginDecisions({
    now: () => world.time,
    anyDecider: () => world.any,
    ownerKey: pluginId => (pluginId === 'lark' ? 'installed' : pluginId === 'other' ? 'other-install' : undefined),
    questions: read,
    questionState: id => world.states.get(id),
    turn: async () => world.turn,
    event: () => world.event,
    decider: () => world.grant,
    senderOf: (_event, key) => senderOf(key),
    verify,
    agentName: () => '文档 Agent',
    acquire: () => ({ handler, settled, isCurrent: () => true, release }),
    answer,
    audit,
    record,
    log: () => {},
  })
  relays.push(relay)
  const offered = async () => {
    relay.touch(session)
    await vi.waitFor(() => expect(handler).toHaveBeenCalledTimes(1))
    const offer = handler.mock.calls[0]![0]
    // The relay marks the decision as shown just after the plugin's promise resolves.
    await vi.waitFor(() => expect(release).toHaveBeenCalled())
    await flush()
    return offer
  }
  const choose = (offer: PluginDecisionOffer, changed: Record<string, unknown> = {}, pluginId = 'lark') =>
    relay.decide(pluginId, {
      decisionId: offer.decisionId,
      optionId: 'team',
      sender: { key: senderKey },
      conversation: { key: conversation },
      ...changed,
    })
  const latchAnswers = (state: 'answered' | 'closed' = 'answered') => {
    world.questions = []
    world.states.set('question-1', state)
  }
  return { relay, world, event, grant, handler, settled, release, read, verify, audit, record, answer, offered, choose, latchAnswers }
}

it('reads no session and calls no plugin while no permission is on record', async () => {
  const { relay, world, read, handler, audit } = setup()
  world.any = false
  relay.touch(session)
  relay.sweep()
  await relay.close()
  expect(read).not.toHaveBeenCalled()
  expect(handler).not.toHaveBeenCalled()
  expect(audit).not.toHaveBeenCalled()
})

it('shows a single-choice question in its conversation and takes the permitted choice through the answer path', async () => {
  const { relay, world, event, grant, handler, settled, answer, record, audit, offered, choose } = setup()
  const offer = await offered()
  expect(offer).toMatchObject({
    kind: 'question',
    target: event.source.target,
    title: '「文档 Agent」有个问题需要你选',
    lines: ['周报发给谁？', '选择收件人'],
    options: [
      { id: 'team', label: '发给团队' },
      { id: 'lead', label: '只发给负责人' },
    ],
    expiresAt: event.expiresAt,
  })
  expect(offer.decisionId).toMatch(/^[0-9a-f-]{36}$/u)
  expect(audit.mock.calls[0]![0]).toMatchObject({
    action: 'plugin.decision.offered',
    detail: { sessionId: session, pluginId: 'lark', questionId: 'question-1', scopeHash: grant.key },
  })
  // The same question is put to the plugin once, however often the session changes.
  relay.touch(session)
  relay.touch(session)
  await expect(choose(offer)).resolves.toEqual({ status: 'accepted' })
  expect(handler).toHaveBeenCalledTimes(1)
  expect(answer).toHaveBeenCalledTimes(1)
  expect(answer.mock.calls[0]![0]).toMatchObject({
    sessionId: session,
    questionId: 'question-1',
    innerId: 'inner',
    optionId: 'team',
    deviceId: 'owner-device',
  })
  expect(world.trail).toEqual(['plugin.decision.offered', 'plugin.decision.accepted', 'handed-over'])
  expect(audit.mock.calls[1]![0]).toMatchObject({
    action: 'plugin.decision.accepted',
    detail: { sessionId: session, questionId: 'question-1', scopeHash: grant.key, grantRevision: 1, deviceId: 'owner-device' },
  })
  expect(record).toHaveBeenCalledWith(session, event.id, offer.decisionId, '发给团队')
  await vi.waitFor(() => expect(settled).toHaveBeenCalledTimes(1))
  expect(settled.mock.calls[0]![0]).toMatchObject({
    decisionId: offer.decisionId,
    target: event.source.target,
    receipt: 'card-1',
    outcome: 'answered-here',
    option: { id: 'team', label: '发给团队' },
  })
  // One accepted answer per decision.
  await expect(choose(offer, { optionId: 'lead' })).resolves.toEqual({ status: 'refused', reason: 'already-answered' })
  expect(answer).toHaveBeenCalledTimes(1)
  expect(settled).toHaveBeenCalledTimes(1)
  expect(world.trail.at(-1)).toBe('plugin.decision.refused')
})

it('refuses a choice from another sender, another conversation, another plugin or for an option that was not offered', async () => {
  const { relay, answer, settled, offered, choose } = setup()
  const offer = await offered()
  await expect(choose(offer, { sender: { key: 'e'.repeat(64) } })).resolves.toEqual({ status: 'refused', reason: 'not-allowed' })
  await expect(choose(offer, { conversation: { key: 'f'.repeat(64) } })).resolves.toEqual({ status: 'refused', reason: 'not-allowed' })
  await expect(choose(offer, { optionId: 'everyone' })).resolves.toEqual({ status: 'refused', reason: 'unknown-option' })
  await expect(choose(offer, {}, 'other')).resolves.toEqual({ status: 'refused', reason: 'expired' })
  await expect(choose(offer, { decisionId: randomUUID() })).resolves.toEqual({ status: 'refused', reason: 'expired' })
  await expect(choose(offer, { optionId: 'team', note: '顺便把仓库也推了' })).rejects.toMatchObject({ status: 400 })
  await expect(choose(offer, { sender: { key: '张三' } })).rejects.toMatchObject({ status: 400 })
  await expect(relay.decide('absent', {})).rejects.toMatchObject({ status: 409 })
  expect(answer).not.toHaveBeenCalled()
  expect(settled).not.toHaveBeenCalled()
  // None of that used the decision up.
  await expect(choose(offer)).resolves.toEqual({ status: 'accepted' })
})

it('tells the plugin once when the person answered in Latch and refuses a later choice', async () => {
  const { relay, answer, settled, offered, choose, latchAnswers } = setup()
  const offer = await offered()
  latchAnswers()
  relay.touch(session)
  await vi.waitFor(() => expect(settled).toHaveBeenCalledTimes(1))
  expect(settled.mock.calls[0]![0]).toMatchObject({ decisionId: offer.decisionId, outcome: 'answered-in-latch' })
  expect(settled.mock.calls[0]![0].option).toBeUndefined()
  relay.touch(session)
  await expect(choose(offer)).resolves.toEqual({ status: 'refused', reason: 'already-answered' })
  expect(answer).not.toHaveBeenCalled()
  expect(settled).toHaveBeenCalledTimes(1)
})

it('refuses a choice that arrives before the Host heard that the question was answered or closed', async () => {
  const answered = setup()
  const first = await answered.offered()
  answered.latchAnswers()
  await expect(answered.choose(first)).resolves.toEqual({ status: 'refused', reason: 'already-answered' })
  expect(answered.settled.mock.calls.map(([item]) => item.outcome)).toEqual(['answered-in-latch'])
  const closed = setup()
  const second = await closed.offered()
  closed.latchAnswers('closed')
  await expect(closed.choose(second)).resolves.toEqual({ status: 'refused', reason: 'expired' })
  expect(closed.settled.mock.calls.map(([item]) => item.outcome)).toEqual(['closed'])
  expect(answered.answer).not.toHaveBeenCalled()
  expect(closed.answer).not.toHaveBeenCalled()
})

it('ends a shown decision when the permission is taken back, replaced or out of time', async () => {
  const revoked = setup()
  const first = await revoked.offered()
  revoked.world.grant = undefined
  await expect(revoked.choose(first)).resolves.toEqual({ status: 'refused', reason: 'not-allowed' })
  await expect(revoked.choose(first)).resolves.toEqual({ status: 'refused', reason: 'expired' })
  expect(revoked.settled.mock.calls.map(([item]) => item.outcome)).toEqual(['expired'])
  expect(revoked.answer).not.toHaveBeenCalled()

  const swept = setup()
  const second = await swept.offered()
  swept.world.grant = { ...swept.grant, revision: 2 }
  swept.relay.sweep()
  await vi.waitFor(() => expect(swept.settled).toHaveBeenCalledTimes(1))
  expect(swept.settled.mock.calls[0]![0].outcome).toBe('expired')
  await expect(swept.choose(second)).resolves.toEqual({ status: 'refused', reason: 'expired' })
  expect(swept.answer).not.toHaveBeenCalled()

  const late = setup()
  const third = await late.offered()
  late.world.time = Date.parse(late.event.expiresAt)
  await expect(late.choose(third)).resolves.toEqual({ status: 'refused', reason: 'expired' })
  expect(late.answer).not.toHaveBeenCalled()
})

it('leaves the question in Latch when a check of the answer path refuses, and keeps it answerable there', async () => {
  const { relay, world, event, verify, answer, settled, offered, choose, latchAnswers } = setup()
  const offer = await offered()
  verify.mockImplementation(() => {
    throw new AppError(403, 'forbidden', '该设备不能替无人值守的会话负责。')
  })
  await expect(choose(offer)).resolves.toEqual({ status: 'refused', reason: 'confirm-in-latch' })
  expect(answer).not.toHaveBeenCalled()
  verify.mockImplementation(() => {})
  // Someone spoke in the topic from Latch: the turn the event started no longer owns the tail.
  world.turn = randomUUID()
  await expect(choose(offer)).resolves.toEqual({ status: 'refused', reason: 'confirm-in-latch' })
  world.turn = event.turnRequestId
  // The question changed under the card.
  world.questions = [question({ questions: [inner({ options: [...inner().options].reverse() })] })]
  await expect(choose(offer)).resolves.toEqual({ status: 'refused', reason: 'confirm-in-latch' })
  expect(answer).not.toHaveBeenCalled()
  expect(settled).not.toHaveBeenCalled()
  latchAnswers()
  relay.touch(session)
  await vi.waitFor(() => expect(settled).toHaveBeenCalledTimes(1))
  expect(settled.mock.calls[0]![0].outcome).toBe('answered-in-latch')
})

it('reports why the answer path turned a choice down and lets a retry through after a passing failure', async () => {
  const { answer, offered, choose } = setup()
  const offer = await offered()
  answer.mockRejectedValueOnce(new AppError(409, 'question-answered', '该问题已由另一份回答接收'))
  await expect(choose(offer)).resolves.toEqual({ status: 'refused', reason: 'already-answered' })
  answer.mockRejectedValueOnce(new AppError(503, 'audit-unavailable', '暂时无法记录。'))
  await expect(choose(offer)).resolves.toEqual({ status: 'refused', reason: 'unavailable' })
  await expect(choose(offer)).resolves.toEqual({ status: 'accepted' })
  // Every attempt at one decision carries the same request, so the answer path can tell a retry from a second answer.
  expect(new Set(answer.mock.calls.map(([input]) => input.requestId)).size).toBe(1)
})

it('keeps an answer that was handed to the Agent even when its durable result is confirmed later', async () => {
  const { answer, record, offered, choose } = setup()
  const offer = await offered()
  answer.mockImplementationOnce(async input => {
    await input.audit()
    input.accepted()
    throw new AppError(503, 'question-result-unknown', '回答结果尚未确认，请重试这次提交')
  })
  await expect(choose(offer)).resolves.toEqual({ status: 'accepted' })
  expect(record).toHaveBeenCalledTimes(1)
  await expect(choose(offer)).resolves.toEqual({ status: 'refused', reason: 'already-answered' })
  expect(answer).toHaveBeenCalledTimes(1)
})

it.each([
  ['a dispatch review', question({ dispatch: {} as NonNullable<AgentQuestion['dispatch']> })],
  ['a question the agent is not waiting on', question({ nonBlocking: true })],
  ['several questions', question({ questions: [inner(), inner({ id: 'second' })] })],
  ['several choices', question({ questions: [inner({ multiple: true })] })],
  ['a single option', question({ questions: [inner({ options: [{ id: 'only', label: '好' }] })] })],
  ['more options than fit', question({ questions: [inner({ options: many })] })],
  ['a secret among its words', question({ questions: [inner({ options: leaking })] })],
  ['a secret in its prompt', question({ prompt: `把 ghp_${'A'.repeat(36)} 发给谁？` })],
  ['a question being answered', question({ state: 'answering' })],
])('never shows %s in the conversation', async (_name, item) => {
  const { relay, world, handler, audit } = setup()
  world.questions = [item]
  relay.touch(session)
  relay.touch(session)
  await flush()
  expect(handler).not.toHaveBeenCalled()
  expect(audit).not.toHaveBeenCalled()
})

it('shows nothing for an event without a verified sender, without a permission or for a turn it did not start', async () => {
  const unsigned = setup()
  const { sender: _sender, ...anonymous } = unsigned.event
  unsigned.world.event = anonymous
  const ungranted = setup()
  ungranted.world.grant = undefined
  const other = setup()
  other.world.grant = { ...other.grant, sender: senderOf('e'.repeat(64)) }
  const later = setup()
  later.world.turn = randomUUID()
  const idle = setup()
  idle.world.event = undefined
  const refused = setup()
  refused.verify.mockImplementation(() => {
    throw new AppError(409, 'plugin-decider-topic-taken', '这个话题已由你在 Latch 里接手。')
  })
  for (const { relay, handler, audit } of [unsigned, ungranted, other, later, idle, refused]) {
    relay.touch(session)
    await flush()
    expect(handler).not.toHaveBeenCalled()
    expect(audit).not.toHaveBeenCalled()
  }
})

it('treats a decision the plugin could not show as never offered', async () => {
  for (const shown of [
    { status: 'unavailable' },
    { status: 'unknown' },
    { status: 'shown', receipt: '' },
    { status: 'shown', receipt: 'x'.repeat(257) },
    { status: 'shown', receipt: `ghp_${'A'.repeat(36)}` },
  ] as PluginDecisionOfferResult[]) {
    const { relay, world, handler, settled, answer, offered, choose, latchAnswers } = setup()
    world.shown = shown
    const offer = await offered()
    await expect(choose(offer)).resolves.toEqual({ status: 'refused', reason: 'expired' })
    // It had its one chance to leave; the person answers in Latch and the plugin is told nothing.
    relay.touch(session)
    latchAnswers()
    relay.touch(session)
    await flush()
    expect(handler).toHaveBeenCalledTimes(1)
    expect(answer).not.toHaveBeenCalled()
    expect(settled).not.toHaveBeenCalled()
  }
})

it('hands the plugin a check that fails once the question no longer waits', async () => {
  const { world, handler, settled, release, relay } = setup()
  let check!: () => void
  handler.mockImplementationOnce(async offer => {
    check = offer.authorize
    offer.authorize()
    world.questions = []
    world.states.set('question-1', 'answered')
    expect(() => offer.authorize()).toThrow(AppError)
    return { status: 'shown', receipt: 'card-1' }
  })
  relay.touch(session)
  await vi.waitFor(() => expect(release).toHaveBeenCalled())
  // Shown and already answered elsewhere: the plugin hears it at once, and once.
  await vi.waitFor(() => expect(settled).toHaveBeenCalledTimes(1))
  expect(settled.mock.calls[0]![0].outcome).toBe('answered-in-latch')
  expect(() => check()).toThrow(AppError)
})

it('limits the choices of one conversation and the reports of one plugin within a minute', async () => {
  const { world, audit, answer, offered, choose } = setup()
  const offer = await offered()
  for (let index = 0; index < 6; index++)
    await expect(choose(offer, { optionId: 'everyone' })).resolves.toEqual({ status: 'refused', reason: 'unknown-option' })
  await expect(choose(offer)).resolves.toEqual({ status: 'refused', reason: 'rate-limited' })
  // A stranger's reports never use up the permitted person's allowance.
  world.time += 60_000
  for (let index = 0; index < 20; index++)
    await expect(choose(offer, { sender: { key: 'e'.repeat(64) } })).resolves.toEqual({ status: 'refused', reason: 'not-allowed' })
  await expect(choose(offer)).resolves.toEqual({ status: 'accepted' })
  expect(answer).toHaveBeenCalledTimes(1)
  world.time += 60_000
  for (let index = 0; index < 30; index++)
    await expect(choose(offer, { decisionId: randomUUID() })).resolves.toEqual({ status: 'refused', reason: 'expired' })
  const recorded = audit.mock.calls.length
  await expect(choose(offer, { decisionId: randomUUID() })).resolves.toEqual({ status: 'refused', reason: 'rate-limited' })
  // Beyond its allowance a plugin cannot fill the log either.
  expect(audit).toHaveBeenCalledTimes(recorded)
})

it('refuses everything once the Host is closing', async () => {
  const { relay, offered, choose, answer } = setup()
  const offer = await offered()
  await relay.close()
  await expect(choose(offer)).rejects.toMatchObject({ status: 409 })
  expect(answer).not.toHaveBeenCalled()
})
