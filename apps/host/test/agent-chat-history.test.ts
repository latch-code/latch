import { randomUUID } from 'node:crypto'
import { expect, test } from 'vitest'
import type { CustomAgent, Message, TaskDetail } from '@latch-code/protocol'
import { FAKE_ACP_AGENT } from '@latch-code/testkit'
import type { ModelProvider } from '@latch-code/sdk'
import { CHAT_HISTORY_TOOL, searchOwnChat } from '../src/agent-chat-history.ts'
import { startTestHost } from './helpers/host.ts'

test('search returns dated sources from settled turns and omits private carried text, tools and active or delegated turns', () => {
  const at = '2026-12-03T02:00:00.000Z'
  const prompt = (id: string, text: string, overrides: Partial<Message> = {}): Message => ({
    id,
    role: 'user',
    text,
    requestId: id,
    personalChatInput: 'direct',
    createdAt: at,
    turn: { endedAt: at },
    ...overrides,
  })
  const { personalChatInput: _unknown, ...legacy } = prompt('unknown', 'unknown legacy source')
  const messages: Message[] = [
    prompt('yesterday', 'prior', { createdAt: '2026-12-02T02:00:00.000Z' }),
    prompt('u', 'seed原话', { accountSeed: { from: 'test', prefixLength: 4 } }),
    { id: 'answer', role: 'assistant', text: '原话答复', reasoning: 'hidden', createdAt: at },
    { id: 'tool', role: 'tool', text: 'tool' },
    prompt('peer', 'delegated', { personalChatInput: 'other' }),
    { id: 'peer-reply', role: 'assistant', text: 'private' },
    prompt('external', 'referenced turn', { origin: 'conversation-reference' }),
    { id: 'external-reply', role: 'assistant', text: 'private source' },
    prompt('imported', 'past conversation', { imported: true }),
    { id: 'import-reply', role: 'assistant', text: 'private history' },
    legacy,
    { id: 'unknown-reply', role: 'assistant', text: 'unknown legacy reply', createdAt: at },
    prompt('live', 'unfinished', { turn: {} }),
    { id: 'live-reply', role: 'assistant', text: 'partial' },
    prompt('current', 'current'),
  ]
  const search = (args: unknown) => JSON.parse(searchOwnChat('chat', messages, 'current', args))
  expect(search({ after: at }).matches).toEqual([
    { messageId: 'answer', role: 'assistant', at, excerpt: '原话答复' },
    { messageId: 'u', role: 'user', at, excerpt: '原话' },
  ])
  expect(search({ before: at }).matches.map((row: { messageId: string }) => row.messageId)).toEqual(['yesterday'])
  expect(search({ query: '不存在' }).matches).toEqual([])
  expect(search({ after: at, query: 'unknown' })).toMatchObject({ partial: true, matches: [] })
  expect(search({ before: at, query: 'prior' }).partial).toBe(false)
  expect(() => search({ sessionId: 'another' })).toThrow()
  expect(() => search({ after: at, before: at })).toThrow()
  const many = Array.from({ length: 520 }, (_, i) => prompt('row-' + i, '重复'))
  const { partial, matches } = JSON.parse(searchOwnChat('chat', many, 'current', {}))
  expect(partial).toBe(true)
  expect(matches).toHaveLength(8)
  expect(matches[0].messageId).toBe('row-519')
  const unicode = [prompt('unicode', 'İ'.repeat(270) + '(milestone)')]
  expect(JSON.parse(searchOwnChat('chat', unicode, 'current', { query: '(MILESTONE)' })).matches[0]?.excerpt).toContain('(milestone)')
})

test('a direct personal turn searches only its own chat with no approval and revocation wins before execution', async () => {
  const offered = new Set<string>()
  const results: string[] = []
  let resume = () => {}
  const paused = new Promise<void>(resolve => {
    resume = resolve
  })
  const provider: ModelProvider = {
    id: 'chat-history-model',
    name: 'History',
    model: 'test',
    async *stream({ messages, tools }) {
      const last = messages.at(-1)!
      if (last.role === 'tool') results.push(last.content)
      if (last.role === 'user' && last.content.startsWith('search') && tools?.some(tool => tool.name === CHAT_HISTORY_TOOL.name)) {
        offered.add(last.content)
        if (last.content === 'search after revocation') await paused
        yield { type: 'tool-call', call: { id: randomUUID(), name: CHAT_HISTORY_TOOL.name, arguments: { query: 'milestone' } } }
        yield { type: 'finish', reason: 'tool-calls' }
        return
      }
      yield { type: 'text', text: 'Acknowledged.' }
      yield { type: 'finish', reason: 'stop' }
    },
  }
  const host = await startTestHost({
    providerId: provider.id,
    plugins: [
      {
        id: 'history-fixture',
        name: 'History',
        version: '1',
        description: '',
        activate(ctx) {
          ctx.registerProvider(provider)
        },
      },
    ],
  })
  try {
    const owner = await host.enroll({ listener: 'unix' })
    const reader = await host.enroll({ listener: 'unix', scopes: ['run', 'view'], dataScope: 'all' })
    const wait = async (sessionId: string) => {
      const detail = () => owner.json<TaskDetail>('tasks/' + sessionId)
      await expect.poll(async () => (await detail()).summary.status, { timeout: 12_000 }).toBe('idle')
      return detail()
    }
    const createChat = async (name: string, prompt: string) => {
      const agent = await owner.json<CustomAgent>('custom-agents', {
        method: 'POST',
        body: {
          requestId: randomUUID(),
          name,
          harnessId: 'standard',
          mode: 'agent',
          skills: [],
          model: { providerId: provider.id, model: provider.model },
        },
      })
      const { sessionId } = await owner.json<{ sessionId: string }>('tasks', {
        method: 'POST',
        body: { requestId: randomUUID(), customAgentId: agent.id, prompt },
      })
      await wait(sessionId)
      return { id: agent.id, sessionId }
    }
    const source = await createChat('Other', 'milestone private project')
    const ownChat = await createChat('Editor', 'Milestone is Tuesday')
    const own = ownChat.sessionId
    await reader.json('tasks/' + own + '/prompt', { method: 'POST', body: { requestId: randomUUID(), prompt: 'Milestone is June' } })
    const followup = (await wait(own)).messages.findLast(row => row.role === 'user')!
    await owner.json(`custom-agents/${source.id}/mentions`, {
      method: 'POST',
      body: { requestId: randomUUID(), target: { kind: 'agent', customAgentId: ownChat.id }, text: 'milestone delegated' },
    })
    await wait(own)
    await owner.json(`custom-agents/${source.id}`, { method: 'DELETE', body: { requestId: randomUUID() } })
    await reader.json('tasks/' + own + '/prompt', { method: 'POST', body: { requestId: randomUUID(), prompt: 'search now' } })
    const done = await wait(own)
    expect(offered.has('search now')).toBe(true)
    expect(done.messages.findLast(row => row.role === 'user')?.origin).toBe('personal-chat-history')
    expect(done.approvals).toHaveLength(0)
    expect(JSON.parse(results[0]!)).toMatchObject({
      sessionId: own,
      partial: false,
      matches: [
        { messageId: followup.id, role: 'user', excerpt: 'Milestone is June' },
        { messageId: done.messages[0]!.id, role: 'user', excerpt: 'Milestone is Tuesday' },
      ],
    })
    await reader.json('tasks/' + own + '/prompt', {
      method: 'POST',
      body: { requestId: randomUUID(), prompt: 'search after revocation' },
    })
    await expect.poll(() => offered.has('search after revocation')).toBe(true)
    await owner.json('devices/' + reader.id, { method: 'PATCH', body: { scopes: ['view'] } })
    resume()
    await wait(own)
    expect(results).toHaveLength(2)
    expect(results[1]).not.toContain('Milestone is Tuesday')
  } finally {
    resume()
    await host.close()
  }
})

test('a personal ACP session reads its own settled chat and an opted-in public page through the MCP bridge', async () => {
  const host = await startTestHost({ webPublicFetch: async () => new Response('Fixture article from the public reader') })
  try {
    const owner = await host.enroll({ listener: 'unix' })
    await owner.confirmedJson('agents', {
      body: { id: 'history-acp', name: 'ACP', command: process.execPath, args: [FAKE_ACP_AGENT], env: { FAKE_ACP_MCP: 'dsh' } },
    })
    const agent = await owner.json<CustomAgent>('custom-agents', {
      method: 'POST',
      body: {
        requestId: randomUUID(),
        name: 'History reader',
        harnessId: 'history-acp',
        mode: 'agent',
        skills: [],
      },
    })
    await owner.json('custom-agents/' + agent.id, {
      method: 'PATCH',
      body: { requestId: randomUUID(), baseRevision: agent.revision, canSearchWeb: true },
    })
    const { sessionId } = await owner.confirmedJson<{ sessionId: string }>('tasks', {
      body: {
        requestId: randomUUID(),
        customAgentId: agent.id,
        prompt: 'milestone bluebird',
      },
    })
    const detail = () => owner.json<TaskDetail>('tasks/' + sessionId)
    const wait = () => expect.poll(async () => (await detail()).summary.status, { timeout: 15_000 }).toBe('idle')
    await wait()
    const first = (await detail()).messages.find(m => m.role === 'user')!
    await owner.json('tasks/' + sessionId + '/prompt', {
      method: 'POST',
      body: { requestId: randomUUID(), prompt: 'Updated bluebird milestone' },
    })
    await wait()
    const followup = (await detail()).messages.findLast(m => m.role === 'user')!
    const steps = [
      { tool: 'search_own_chat', args: { query: 'bluebird' } },
      { tool: 'web_fetch', args: { url: 'https://article.example/' } },
    ]
    await owner.json('tasks/' + sessionId + '/prompt', {
      method: 'POST',
      body: { requestId: randomUUID(), prompt: 'browser ' + JSON.stringify(steps) },
    })
    await wait()
    const response = (await detail()).messages.findLast(m => m.role === 'assistant')?.text
    expect(response).toContain(first.id)
    expect(response).toContain(followup.id)
    expect(response).toContain('Fixture article from the public reader')
  } finally {
    await host.close()
  }
})
