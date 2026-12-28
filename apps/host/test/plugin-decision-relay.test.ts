import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, expect, test } from 'vitest'
import type { AppSnapshot, CustomAgent, PluginReplyView, TaskDetail } from '@latch-code/protocol'
import type { ModelProvider, PluginAgentBridge, PluginDecisionOffer, PluginDecisionSettlement } from '@latch-code/sdk'
import { startTestHost, type TestHost } from './helpers/host.ts'

const hosts: TestHost[] = []
afterEach(async () => {
  for (const host of hosts.splice(0)) await host.close()
})

const question = {
  prompt: '先确认方案',
  questions: [
    {
      id: 'language',
      label: '选择语言',
      multiple: false,
      options: [
        { id: 'ts', label: 'TypeScript' },
        { id: 'swift', label: 'Swift' },
      ],
    },
  ],
}
const conversation = 'a'.repeat(64)
const sender = 'c'.repeat(64)

async function setup(decisions = true) {
  /** The tool results the model was handed: one per answered question. */
  const seen: string[] = []
  const offers: PluginDecisionOffer[] = []
  const settled: PluginDecisionSettlement[] = []
  const tools: string[][] = []
  let bridge: PluginAgentBridge | undefined
  const provider: ModelProvider = {
    id: 'decision-model',
    name: 'Decision fixture',
    model: 'test',
    async *stream({ messages, tools: offered }) {
      tools.push(offered.map(tool => tool.name))
      const last = messages.at(-1)!
      if (last.role === 'user' && last.content.includes('PICK-ONE')) {
        yield { type: 'tool-call', call: { id: `question-call-${randomUUID()}`, name: 'ask_user', arguments: question } }
        yield { type: 'finish', reason: 'tool-calls' }
        return
      }
      if (last.role === 'tool') seen.push(last.content)
      yield { type: 'text', text: ['```latch-reply', 'For the original sender', '```'].join('\n') }
      yield { type: 'finish', reason: 'stop' }
    },
  }
  const host = await startTestHost({
    providerId: provider.id,
    plugins: [
      {
        id: 'connector-fixture',
        name: 'Connector fixture',
        version: '1',
        description: '',
        activate(ctx) {
          ctx.registerProvider(provider)
          bridge = ctx.agents
          ctx.registerTool({
            name: 'external_send',
            description: 'Send',
            parameters: { type: 'object' },
            requiresApproval: true,
            async execute() {
              throw new Error('unexpected send')
            },
          })
          bridge!.registerReplyHandler!(async () => ({ status: 'sent', receipt: 'platform-receipt' }), { outboundTools: ['external_send'] })
          if (!decisions) return
          bridge!.registerDecisionHandler!(
            async offer => {
              offer.authorize()
              offers.push(offer)
              return { status: 'shown', receipt: `card-${offers.length}` }
            },
            { settled: settlement => void settled.push(settlement) },
          )
        },
      },
    ],
  })
  hosts.push(host)
  const owner = await host.enroll({ listener: 'unix', dataScope: 'all' })
  const agent = await owner.json<CustomAgent>('custom-agents', {
    method: 'POST',
    body: { name: 'Triage Bot', requestId: randomUUID(), harnessId: 'standard', mode: 'agent', skills: [] },
  })
  const trigger = (requestId: string, prompt: string, from = sender, name = '周敏') =>
    bridge!.trigger({
      requestId,
      agentId: agent.id,
      threadKey: 'same-thread',
      prompt,
      reply: {
        account: 'Fixture bot',
        destination: 'Source chat',
        message: prompt,
        target: { message: requestId },
        receivedAt: new Date().toISOString(),
        conversation: { key: conversation, kind: 'private' },
        sender: { key: from, name },
      },
    })
  const { sessionId } = await trigger('decide-1', 'DRAFT')
  const path = `tasks/${sessionId}/source-replies`
  const latest = async () => (await owner.json<{ replies: PluginReplyView[] }>(path)).replies[0]!
  const detail = () => owner.json<TaskDetail>(`tasks/${sessionId}`)
  const idle = () => expect.poll(async () => (await detail()).summary.status).toBe('idle')
  /** One more message from the conversation that makes the Agent ask, once the turn before it is over. */
  const ask = async (requestId: string, from = sender) => {
    await idle()
    // A permission covers only what arrives after it was given, to the millisecond.
    await new Promise(resolve => setTimeout(resolve, 5))
    expect((await trigger(requestId, 'PICK-ONE', from)).sessionId).toBe(sessionId)
    await expect.poll(async () => (await detail()).questions?.length).toBe(1)
    return (await detail()).questions![0]!
  }
  const answerInLatch = (questionId: string) =>
    owner.json(`tasks/${sessionId}/questions/${questionId}/answer`, {
      method: 'POST',
      body: { requestId: randomUUID(), answers: [{ questionId: 'language', optionIds: ['swift'] }] },
    })
  const change = (mode: string, baseRevision: number) => ({ method: 'POST', body: { requestId: randomUUID(), mode, baseRevision } })
  const choose = (offer: PluginDecisionOffer, changed: Record<string, unknown> = {}) =>
    bridge!.decide!({
      decisionId: offer.decisionId,
      optionId: 'ts',
      sender: { key: sender },
      conversation: { key: conversation },
      ...changed,
    })
  const audit = async () =>
    (await readFile(join(host.dataDir, 'audit', 'audit.jsonl'), 'utf8'))
      .split('\n')
      .filter(Boolean)
      .map(line => JSON.parse(line) as { action: string; actor: { listener?: string }; detail: Record<string, unknown> })
  await expect.poll(async () => (await latest()).status).toBe('draft')
  const first = await latest()
  return {
    host,
    owner,
    bridge: () => bridge!,
    trigger,
    sessionId,
    path,
    first,
    latest,
    detail,
    idle,
    ask,
    answerInLatch,
    change,
    choose,
    audit,
    seen,
    offers,
    settled,
    tools,
  }
}

test('without the permission a question stays in Latch and nothing is offered, shown or recorded', async () => {
  const { host, owner, bridge, trigger, sessionId, path, first, ask, answerInLatch, change, audit, idle, seen, offers, settled } =
    await setup()
  expect((await owner.json<AppSnapshot>('snapshot')).catalog?.features?.pluginDecisions).toBe(true)
  expect(bridge().conversationDecisions).toBe(true)
  expect(first.decider).toEqual({ name: '周敏', granted: false, revision: 0 })
  // Who sent an event is part of what it is; what they are called is not. The key never reaches a file.
  await expect(trigger('decide-1', 'DRAFT', sender, '改了名')).resolves.toMatchObject({ sessionId, replayed: true })
  await expect(trigger('decide-1', 'DRAFT', 'e'.repeat(64))).rejects.toMatchObject({ code: 'request-conflict' })
  await expect(trigger('decide-0', 'DRAFT', '周敏')).rejects.toMatchObject({ code: 'plugin-reply-source' })
  await owner.confirmedJson(`${path}/${first.id}/policy`, change('direct', 0))
  const pending = await ask('decide-2')
  expect(offers).toHaveLength(0)
  await expect(
    bridge().decide!({ decisionId: randomUUID(), optionId: 'ts', sender: { key: sender }, conversation: { key: conversation } }),
  ).resolves.toEqual({ status: 'refused', reason: 'expired' })
  await answerInLatch(pending.id)
  await expect.poll(() => seen.length).toBe(1)
  await idle()
  expect(offers).toHaveLength(0)
  expect(settled).toHaveLength(0)
  const actions = (await audit()).map(row => row.action)
  expect(actions).not.toContain('plugin.decision.offered')
  expect(actions).not.toContain('plugin.decision.accepted')
  expect(await readFile(join(host.dataDir, 'agents', 'plugin-replies.json'), 'utf8')).not.toContain(sender)
}, 30_000)

test('a plugin that shows no decisions gets no permission control and no offer', async () => {
  const { owner, bridge, path, first, change } = await setup(false)
  expect(first.decider).toBeUndefined()
  await owner.confirmedJson(`${path}/${first.id}/policy`, change('direct', 0))
  expect((await owner.request(`${path}/${first.id}/decider`, change('on', 0))).status).toBe(409)
  expect(bridge().registerDecisionHandler).toBeTypeOf('function')
  expect(() => bridge().registerDecisionHandler!(async () => ({ status: 'unavailable' }))).toThrow()
}, 30_000)

test('the permitted person answers in the conversation; anyone else, a second answer and a revoked permission are refused', async () => {
  const { host, owner, path, first, latest, detail, ask, answerInLatch, change, choose, audit, idle, seen, offers, settled, tools } =
    await setup()
  const rule = `${path}/${first.id}/decider`
  // Under review nothing the Agent writes leaves unread, so the permission cannot be given yet.
  expect((await owner.request(rule, change('on', 0))).status).toBe(409)
  await owner.confirmedJson(`${path}/${first.id}/policy`, change('direct', 0))
  const remote = await host.enroll({ listener: 'loopback-tcp', scopes: ['view', 'admin', 'approve:elevated', 'run'], dataScope: 'all' })
  expect((await remote.request(rule, change('on', 0))).status).toBe(403)
  const given = await owner.confirmedJson<{ reply: PluginReplyView }>(rule, change('on', 0))
  expect(given.reply.decider).toEqual({ name: '周敏', granted: true, revision: 1 })
  expect((await owner.request(rule, change('on', 0))).status).toBe(409)

  // Someone else speaks in the same conversation: their turn's question is not theirs to answer there.
  const foreign = await ask('decide-2', 'e'.repeat(64))
  expect(offers).toHaveLength(0)
  await answerInLatch(foreign.id)
  await expect.poll(() => seen.length).toBe(1)

  const asked = await ask('decide-3')
  await expect.poll(() => offers.length).toBe(1)
  const offer = offers[0]!
  expect(offer).toMatchObject({
    kind: 'question',
    target: { message: 'decide-3' },
    title: '「Triage Bot」有个问题需要你选',
    lines: ['先确认方案', '选择语言'],
    options: [
      { id: 'ts', label: 'TypeScript' },
      { id: 'swift', label: 'Swift' },
    ],
  })
  // The same question still waits in Latch.
  expect((await detail()).questions).toMatchObject([{ id: asked.id, state: 'pending' }])
  await expect(choose(offer, { sender: { key: 'e'.repeat(64) } })).resolves.toEqual({ status: 'refused', reason: 'not-allowed' })
  await expect(choose(offer, { conversation: { key: 'b'.repeat(64) } })).resolves.toEqual({ status: 'refused', reason: 'not-allowed' })
  await expect(choose(offer, { optionId: 'rust' })).resolves.toEqual({ status: 'refused', reason: 'unknown-option' })
  expect(seen).toHaveLength(1)
  await expect(choose(offer)).resolves.toEqual({ status: 'accepted' })
  await expect.poll(() => seen.length).toBe(2)
  expect(JSON.parse(seen[1]!)).toMatchObject({ kind: 'latch.question-result', answers: [{ choices: ['TypeScript'] }] })
  await expect(choose(offer, { optionId: 'swift' })).resolves.toEqual({ status: 'refused', reason: 'already-answered' })
  await expect.poll(() => settled.length).toBe(1)
  expect(settled[0]).toMatchObject({
    decisionId: offer.decisionId,
    target: { message: 'decide-3' },
    receipt: 'card-1',
    outcome: 'answered-here',
    option: { id: 'ts', label: 'TypeScript' },
  })
  await idle()
  expect(seen).toHaveLength(2)
  await expect.poll(async () => (await latest()).decided).toMatchObject([{ choice: 'TypeScript', by: '周敏' }])
  const accepted = (await audit()).filter(row => row.action === 'plugin.decision.accepted')
  expect(accepted).toHaveLength(1)
  expect(accepted[0]).toMatchObject({ actor: { listener: 'host' }, detail: { questionId: asked.id, deviceId: owner.id, grantRevision: 1 } })

  // Answered in Latch first: the plugin hears it once, and a late choice changes nothing.
  const second = await ask('decide-4')
  await expect.poll(() => offers.length).toBe(2)
  await answerInLatch(second.id)
  await expect.poll(() => settled.length).toBe(2)
  expect(settled[1]).toMatchObject({ decisionId: offers[1]!.decisionId, outcome: 'answered-in-latch' })
  await expect(choose(offers[1]!)).resolves.toEqual({ status: 'refused', reason: 'already-answered' })
  await expect.poll(() => seen.length).toBe(3)
  expect(JSON.parse(seen[2]!)).toMatchObject({ answers: [{ choices: ['Swift'] }] })

  // Taken back from any administrator's device while a question waits: the card ends and the question stays in Latch.
  const third = await ask('decide-5')
  await expect.poll(() => offers.length).toBe(3)
  const off = await remote.json<{ reply: PluginReplyView }>(rule, change('off', 1))
  expect(off.reply.decider).toMatchObject({ granted: false, revision: 2 })
  await expect.poll(() => settled.length).toBe(3)
  expect(settled[2]).toMatchObject({ decisionId: offers[2]!.decisionId, outcome: 'expired' })
  await expect(choose(offers[2]!)).resolves.toEqual({ status: 'refused', reason: 'expired' })
  expect((await detail()).questions).toMatchObject([{ id: third.id, state: 'pending' }])
  await answerInLatch(third.id)
  await expect.poll(() => seen.length).toBe(4)

  // And nothing is offered afterwards.
  const fourth = await ask('decide-6')
  await answerInLatch(fourth.id)
  await expect.poll(() => seen.length).toBe(5)
  expect(offers).toHaveLength(3)
  expect(settled).toHaveLength(3)
  // Every turn since the conversation replies directly was offered the same tools: the permission adds none.
  expect(new Set(tools.slice(1).map(names => names.join(','))).size).toBe(1)
  const actions = (await audit()).map(row => row.action)
  expect(actions.filter(action => action === 'plugin.decider.granted')).toHaveLength(1)
  expect(actions.filter(action => action === 'plugin.decider.revoked')).toHaveLength(1)
  expect(actions.filter(action => action === 'plugin.decision.offered')).toHaveLength(3)
  expect(actions.filter(action => action === 'plugin.decision.accepted')).toHaveLength(1)
  expect(actions.filter(action => action === 'plugin.decision.refused').length).toBeGreaterThanOrEqual(6)
}, 60_000)
