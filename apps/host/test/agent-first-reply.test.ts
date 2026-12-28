import { randomUUID } from 'node:crypto'
import { afterEach, expect, it } from 'vitest'
import type { AppSnapshot, CustomAgent, Message, TaskDetail } from '@latch-code/protocol'
import type { ModelMessage } from '@latch-code/sdk'
import { FAKE_ACP_AGENT } from '@latch-code/testkit'
import { FIRST_REPLY_TRIES, firstReplyPending } from '../src/agent-plans.ts'
import { FIRST_REPLY_GUIDANCE } from '../src/custom-agents.ts'
import { startTestHost, type TestHost } from './helpers/host.ts'

const hosts: TestHost[] = []
afterEach(async () => {
  for (const host of hosts.splice(0).reverse()) await host.close()
})

/** What the model was told at each of its calls, as one text, and how the next one ends. */
async function fixture() {
  const told: string[] = []
  let fails = 0
  const host = await startTestHost({
    plugins: [
      {
        id: 'reply-provider',
        name: 'fixture',
        version: '1',
        description: '',
        activate(ctx) {
          ctx.registerProvider({
            id: 'reply-provider',
            name: 'fixture',
            model: 'fixture',
            async *stream({ messages }: { messages: readonly ModelMessage[] }) {
              told.push(messages.flatMap(message => (message.role === 'system' ? [message.content] : [])).join('\n'))
              if (fails > 0) {
                fails--
                throw new Error('model unavailable')
              }
              yield { type: 'text' as const, text: 'Answer' }
              yield { type: 'finish' as const, reason: 'stop' as const }
            },
          })
        },
      },
    ],
  })
  hosts.push(host)
  const owner = await host.enroll({ listener: 'unix' })
  const agent = (extra: Record<string, unknown> = {}) =>
    owner.json<CustomAgent>('custom-agents', {
      method: 'POST',
      body: {
        requestId: randomUUID(),
        name: '小助',
        harnessId: 'standard',
        mode: 'agent',
        model: { providerId: 'reply-provider', model: 'fixture' },
        skills: [],
        ...extra,
      },
    })
  const status = async (id: string) => (await owner.json<TaskDetail>(`tasks/${id}`)).summary.status
  const ended = (id: string) => expect.poll(() => status(id)).not.toMatch(/^(?:running|waiting-approval)$/u)
  const start = async (customAgentId: string, prompt = '看看这个项目') => {
    const { sessionId } = await owner.json<{ sessionId: string }>('tasks', {
      method: 'POST',
      body: { requestId: randomUUID(), customAgentId, prompt },
    })
    await ended(sessionId)
    return sessionId
  }
  const say = async (id: string, extra: Record<string, unknown> = {}) => {
    await owner.json(`tasks/${id}/prompt`, { method: 'POST', body: { requestId: randomUUID(), prompt: '继续', ...extra } })
    await ended(id)
  }
  return {
    host,
    owner,
    told,
    agent,
    start,
    say,
    failNext: (count: number) => {
      fails = count
    },
  }
}
const guided = (told: readonly string[]) => told.map(text => text.includes(FIRST_REPLY_GUIDANCE))

it('guides the built-in engine’s reply to a new Agent’s first message, and no later turn', async () => {
  const { agent, start, say, told, owner } = await fixture()
  const saved = await agent()
  const sessionId = await start(saved.id)
  await say(sessionId)
  await say(sessionId, { freshContext: true })
  expect(guided(told)).toEqual([true, false, false])
  // It is Latch's guidance for the model: never a message of the person's, in the chat or its preview.
  expect(JSON.stringify((await owner.json<TaskDetail>(`tasks/${sessionId}`)).messages)).not.toContain('第一次回复的指引')
  // Another new Agent has its own first reply.
  await start((await agent({ name: '小抄' })).id)
  expect(guided(told).at(-1)).toBe(true)
})

it('keeps the guidance while no reply has finished, gives up after a few tries, and ends with the first finished one', async () => {
  const { agent, start, say, told, failNext } = await fixture()
  failNext(1)
  const once = await start((await agent()).id)
  await say(once)
  await say(once)
  expect(guided(told)).toEqual([true, true, false])
  told.length = 0
  failNext(10)
  const never = await start((await agent({ name: '小抄' })).id)
  for (let turn = 1; turn <= FIRST_REPLY_TRIES; turn++) await say(never)
  expect(guided(told)).toEqual([...Array.from({ length: FIRST_REPLY_TRIES }, () => true), false])
})

it('never guides a turn the person did not ask for themselves', async () => {
  const { agent, told, owner } = await fixture()
  const from = await agent({ name: '来源' })
  const target = await agent({ name: '目标' })
  await owner.json(`custom-agents/${from.id}/mentions`, {
    method: 'POST',
    body: { requestId: randomUUID(), target: { kind: 'agent', customAgentId: target.id }, text: '看一下' },
  })
  await expect.poll(() => told.length).toBe(1)
  expect(guided(told)).toEqual([false])
  const { agentChats } = await owner.json<AppSnapshot>('snapshot')
  expect(agentChats?.[from.id]?.state).toBe('empty')
})

it('puts the guidance into an external engine’s first-turn block only, marked as Latch’s words', async () => {
  const { owner, agent, say } = await fixture()
  await owner.confirmedJson('agents', {
    body: { id: 'reply-acp', name: 'Fake', command: process.execPath, args: [FAKE_ACP_AGENT], env: {} },
  })
  const saved = await agent({ harnessId: 'reply-acp', model: undefined })
  const { sessionId } = await owner.confirmedJson<{ sessionId: string }>('tasks', {
    body: { requestId: randomUUID(), customAgentId: saved.id, prompt: 'echo hello' },
  })
  const users = async () => (await owner.json<TaskDetail>(`tasks/${sessionId}`)).messages.filter(message => message.role === 'user')
  await expect.poll(async () => (await owner.json<TaskDetail>(`tasks/${sessionId}`)).summary.status).toBe('idle')
  await say(sessionId)
  // Clearing the context sends the block again: by then the first reply is long past.
  await say(sessionId, { freshContext: true })
  const sent = await users()
  expect(sent[0]?.text).toBe('echo hello')
  expect(sent[0]?.agentBrief?.segments).toContainEqual({ source: 'latch', text: FIRST_REPLY_GUIDANCE })
  expect(sent[2]?.agentBrief?.segments.length).toBeGreaterThan(0)
  expect(JSON.stringify(sent.slice(1))).not.toContain('第一次回复的指引')
}, 30_000)

it('reads the first reply as pending only from tries that all failed', () => {
  const user = (extra: Partial<Message> = {}) => ({ role: 'user' as const, ...extra })
  const reply = (state: Message['state']) => ({ role: 'assistant' as const, state })
  expect(firstReplyPending([user()])).toBe(true)
  // Text written on the way to a failure is no reply; a finished one before it is.
  expect(firstReplyPending([user(), reply('completed'), reply('failed')])).toBe(true)
  expect(firstReplyPending([user(), reply('completed'), user(), reply('failed')])).toBe(false)
  expect(firstReplyPending([user(), reply('cancelled'), user({ steered: true }), user()])).toBe(true)
  expect(firstReplyPending([])).toBe(false)
  expect(firstReplyPending([user({ freshContext: true })])).toBe(false)
  expect(firstReplyPending(Array.from({ length: FIRST_REPLY_TRIES }, () => user()))).toBe(false)
})
