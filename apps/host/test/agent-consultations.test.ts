import { randomUUID } from 'node:crypto'
import { expect, test } from 'vitest'
import { codeContextQuote, PROJECT_SESSIONS_TOOL_NAME } from '@latch-code/protocol'
import type { AgentBatch, AgentMention, CustomAgent, CustomAgentPatch, TaskDetail } from '@latch-code/protocol'
import { FAKE_ACP_AGENT } from '@latch-code/testkit'
import type { ModelProvider } from '@latch-code/sdk'
import { CONSULT_AGENT, LIST_AGENTS, LIST_CODE_PROJECTS } from '../src/agent-consultations.ts'
import { startTestHost } from './helpers/host.ts'

test('an ACP chat distinguishes disabled delegation from a non-direct prompt and keeps its read-only project lookup', async () => {
  const host = await startTestHost()
  try {
    const user = await host.enroll({ listener: 'unix' })
    await user.confirmedJson('agents', {
      body: { id: 'lead-acp', name: 'ACP', command: process.execPath, args: [FAKE_ACP_AGENT], env: { FAKE_ACP_MCP: 'dsh' } },
    })
    const agent = await user.json<CustomAgent>('custom-agents', {
      method: 'POST',
      body: { name: 'Lead', requestId: randomUUID(), harnessId: 'lead-acp', mode: 'agent', skills: [], canDispatchCode: false },
    })
    const { sessionId } = await user.confirmedJson<{ sessionId: string }>('tasks', {
      body: { requestId: randomUUID(), customAgentId: agent.id, prompt: 'mcp-list latch-browser' },
    })
    const detail = () => user.json<TaskDetail>(`tasks/${sessionId}`)
    const reply = async () => {
      await expect.poll(async () => (await detail()).summary.status, { timeout: 15_000 }).toBe('idle')
      return (await detail()).messages.findLast(message => message.role === 'assistant')!.text
    }
    // Some Harnesses cache the initial list for the whole session. A later grant must work without reopening it.
    const tools = await reply()
    for (const name of [LIST_CODE_PROJECTS, LIST_AGENTS, PROJECT_SESSIONS_TOOL_NAME]) expect(tools).toContain(name)
    const calls =
      'browser ' + JSON.stringify([LIST_CODE_PROJECTS, LIST_AGENTS, PROJECT_SESSIONS_TOOL_NAME].map(tool => ({ tool, args: {} })))
    const ask = async (prompt: string, queue = false) => {
      await user.json(`tasks/${sessionId}/prompt`, { method: 'POST', body: { requestId: randomUUID(), prompt, queue } })
      return reply()
    }
    const off = await ask(calls)
    expect(off).toContain(`${LIST_CODE_PROJECTS}: error: 仅查看项目`)
    expect(off).toContain('允许派活')
    expect(off).toContain('允许主动联系其他 Agent')
    expect(off).toContain(`${PROJECT_SESSIONS_TOOL_NAME}: ok:`)
    expect(off).toContain('"status":"choose-project"')

    await user.json(`custom-agents/${agent.id}`, {
      method: 'PATCH',
      body: { requestId: randomUUID(), baseRevision: agent.revision, canDispatchCode: true, canConsultAgents: true },
    })
    for (const blocked of [await ask(calls, true), await ask(`${calls}\n\n${codeContextQuote('quoted evidence', 'zh')}`)]) {
      expect(blocked).toContain(`${LIST_CODE_PROJECTS}: error: `)
      expect(blocked).toContain(`${LIST_AGENTS}: error: `)
      expect(blocked).toContain('直接发')
      expect(blocked).not.toContain('开启')
      expect(blocked).not.toContain(': ok:')
    }
    const on = await ask(calls)
    expect(on).toContain(`${LIST_CODE_PROJECTS}: ok:`)
    expect(on).toContain(`${LIST_AGENTS}: ok:`)
  } finally {
    await host.close()
  }
}, 30_000)

test('a personal Agent chooses a peer on a human turn only while its own switch is enabled', async () => {
  const privateMarker = 'lmg1.' + 'T'.repeat(43)
  let targetId = ''
  const offers = new Map<string, string[]>()
  const results: string[] = []
  const peerQuestion = '来自个人 Agent「Editor」的委托\n\nCheck the draft'
  const heldQuestion = '来自个人 Agent「Editor」的委托\n\nHold this answer'
  let peerContext: string[] = []
  let resume = () => {}
  const paused = new Promise<void>(resolve => {
    resume = resolve
  })
  let releasePeer = () => {}
  const peerPaused = new Promise<void>(resolve => {
    releasePeer = resolve
  })
  const provider: ModelProvider = {
    id: 'consult-model',
    name: 'Consultation fixture',
    model: 'test',
    async *stream({ messages, tools }) {
      const last = messages.at(-1)!
      if (last.role === 'tool') {
        results.push(last.content)
        if (last.toolCallId === 'list-for-review') {
          yield {
            type: 'tool-call',
            call: { id: randomUUID(), name: CONSULT_AGENT, arguments: { agentId: targetId, question: 'Check the draft' } },
          }
          yield { type: 'finish', reason: 'tool-calls' }
          return
        }
        yield { type: 'text', text: 'The review is in.' }
      } else {
        offers.set(
          last.content,
          (tools ?? []).map(item => item.name),
        )
        if (last.content === 'Ask while I change permissions') {
          yield {
            type: 'tool-call',
            call: { id: 'pending-consult', name: CONSULT_AGENT, arguments: { agentId: targetId, question: 'Hold this answer' } },
          }
          yield { type: 'finish', reason: 'tool-calls' }
          return
        }
        if (last.content === 'Stay busy for the directory') await peerPaused
        if (last.content === peerQuestion) peerContext = messages.map(message => message.content)
        if (last.content === heldQuestion) {
          await peerPaused
          yield { type: 'text', text: 'Reply after the permission change' }
          yield { type: 'finish', reason: 'stop' }
          return
        }
        if (last.content === 'Pause before calling') {
          await paused
          yield {
            type: 'tool-call',
            call: { id: randomUUID(), name: CONSULT_AGENT, arguments: { agentId: targetId, question: 'Withdrawn' } },
          }
          yield { type: 'finish', reason: 'tool-calls' }
          return
        }
        if (last.content === 'Review this together' && tools?.some(item => item.name === LIST_AGENTS)) {
          yield { type: 'tool-call', call: { id: 'list-for-review', name: LIST_AGENTS, arguments: {} } }
          yield { type: 'finish', reason: 'tool-calls' }
          return
        }
        yield { type: 'text', text: 'Reviewed by the peer.' }
      }
      yield { type: 'finish', reason: 'stop' }
    },
  }
  const host = await startTestHost({
    providerId: provider.id,
    plugins: [
      {
        id: 'consult-fixture',
        name: 'Collaboration',
        version: '1',
        description: '',
        activate(ctx) {
          ctx.registerProvider(provider)
        },
      },
    ],
  })
  try {
    const user = await host.enroll({ listener: 'unix' })
    const create = (name: string, description = '') =>
      user.json<CustomAgent>('custom-agents', {
        method: 'POST',
        body: {
          name,
          description,
          requestId: randomUUID(),
          harnessId: 'standard',
          mode: 'agent',
          skills: [],
          model: { providerId: provider.id, model: provider.model },
        },
      })
    const source = await create('Editor')
    const target = await create('Reviewer', 'Reviews proposals ' + privateMarker)
    targetId = target.id
    const busy = await create('Busy reviewer')
    await user.json('tasks', {
      method: 'POST',
      body: { requestId: randomUUID(), customAgentId: busy.id, prompt: 'Stay busy for the directory' },
    })
    await expect.poll(() => offers.has('Stay busy for the directory')).toBe(true)
    const configure = (agent: CustomAgent, enabled: boolean) =>
      user.json<CustomAgent>('custom-agents/' + agent.id, {
        method: 'PATCH',
        body: { requestId: randomUUID(), baseRevision: agent.revision, canConsultAgents: enabled },
      })
    await configure(target, true)
    const enabled = await configure(source, true)
    const { sessionId } = await user.json<{ sessionId: string }>('tasks', {
      method: 'POST',
      body: { requestId: randomUUID(), customAgentId: source.id, prompt: 'Review this together' },
    })
    const detail = () => user.json<TaskDetail>('tasks/' + sessionId)
    const wait = () => expect.poll(async () => (await detail()).summary.status, { timeout: 12_000 }).toBe('idle')
    await wait()
    expect(offers.get('Review this together')).toContain(LIST_AGENTS)
    const directory = JSON.parse(results[0]!) as Array<{ id: string; busy: boolean | null }>
    expect(directory.find(row => row.id === target.id)?.busy).toBe(false)
    expect(directory.find(row => row.id === busy.id)?.busy).toBe(true)
    expect(results[0]).toContain('Reviews proposals [redacted]')
    expect(results[0]).not.toContain(privateMarker)
    expect(results.at(-1)).toContain('Reviewed by the peer.')
    expect(offers.get(peerQuestion)).toEqual([])
    expect(peerContext).toContain(peerQuestion)
    expect(peerContext.join(' ')).not.toContain('Review this together')
    const records = () => user.json<{ mentions: AgentMention[] }>('custom-agents/' + source.id + '/mentions')
    expect((await records()).mentions).toMatchObject([
      {
        initiator: 'agent',
        targetAgentId: targetId,
        sourceSessionId: sessionId,
        text: 'Check the draft',
        status: 'completed',
        reply: { text: 'Reviewed by the peer.' },
      },
    ])
    const targetSession = (await records()).mentions[0]!.targetSessionId
    const targetChat = await user.json<TaskDetail>('tasks/' + targetSession)
    expect(targetChat.messages.filter(message => message.role === 'user').map(message => message.text)).toEqual([peerQuestion])
    expect((await detail()).messages.find(item => item.role === 'user')?.origin).toBe('agent-mention')
    expect((await user.json<{ mentions: AgentMention[] }>('custom-agents/' + target.id + '/mentions')).mentions).toEqual([])
    // A consultation already in flight loses its grant when the person's mode changes, even if they switch back.
    await user.json('tasks/' + sessionId + '/prompt', {
      method: 'POST',
      body: { requestId: randomUUID(), prompt: 'Ask while I change permissions' },
    })
    await expect.poll(() => offers.has(heldQuestion)).toBe(true)
    for (const value of ['plan', 'ask']) {
      await user.json('tasks/' + sessionId + '/config', { method: 'POST', body: { requestId: randomUUID(), configId: 'mode', value } })
    }
    expect(offers.get(heldQuestion)).toEqual([])
    releasePeer()
    await wait()
    expect(results.at(-1)).not.toContain('Reply after the permission change')
    expect((await records()).mentions).toHaveLength(2)

    await user.json('tasks/' + sessionId + '/prompt', { method: 'POST', body: { requestId: randomUUID(), prompt: 'Pause before calling' } })
    await expect.poll(() => offers.has('Pause before calling')).toBe(true)
    await configure(enabled, false)
    resume()
    await wait()
    await user.json('tasks/' + sessionId + '/prompt', { method: 'POST', body: { requestId: randomUUID(), prompt: 'Check again' } })
    await wait()
    expect(offers.get('Check again')).not.toContain(CONSULT_AGENT)
    expect((await records()).mentions).toHaveLength(2)

    // A real MCP bridge to a fixture ACP process, without a desktop browser provider.
    await user.confirmedJson('agents', {
      body: { id: 'consult-acp', name: 'ACP', command: process.execPath, args: [FAKE_ACP_AGENT], env: { FAKE_ACP_MCP: 'dsh' } },
    })
    const acp = await user.json<CustomAgent>('custom-agents', {
      method: 'POST',
      body: { name: 'ACP editor', requestId: randomUUID(), harnessId: 'consult-acp', mode: 'agent', skills: [] },
    })
    await configure(acp, true)
    const second = await create('Copy editor')
    const steps = [
      { tool: CONSULT_AGENT, args: { agentId: targetId, question: 'Review from ACP' } },
      { tool: CONSULT_AGENT, args: { agentId: second.id, question: 'Check grammar from ACP' } },
    ]
    const other = await user.confirmedJson<{ sessionId: string }>('tasks', {
      body: { requestId: randomUUID(), customAgentId: acp.id, prompt: 'browser ' + JSON.stringify(steps) },
    })
    const acpDetail = () => user.json<TaskDetail>('tasks/' + other.sessionId)
    const settled = () => expect.poll(async () => (await acpDetail()).summary.status, { timeout: 15_000 }).toBe('idle')
    const receipts = async () => (await user.json<{ mentions: AgentMention[] }>(`custom-agents/${acp.id}/mentions`)).mentions
    // Two separate calls on the same direct turn must reach different chats without a confirmation or a shared request ID.
    await settled()
    const firstTurn = await acpDetail()
    expect(firstTurn.questions ?? []).toHaveLength(0)
    const assistant = firstTurn.messages
      .filter(message => message.role === 'assistant')
      .map(message => message.text)
      .join(' ')
    expect(assistant.match(/Reviewed by the peer\./gu)).toHaveLength(2)
    const separate = await receipts()
    expect(separate).toHaveLength(2)
    expect(new Set(separate.map(receipt => receipt.requestId)).size).toBe(2)
    for (const { args } of steps) {
      expect(separate.find(receipt => receipt.targetAgentId === args.agentId)).toMatchObject({
        initiator: 'agent',
        text: args.question,
        sourceSessionId: other.sessionId,
        status: 'completed',
      })
    }

    // One grouped call on the next turn keeps both new receipts attached to the originating message.
    const questions = [
      { agentId: targetId, question: 'Review the revision' },
      { agentId: second.id, question: 'Check revised grammar' },
    ]
    const grouped = [{ tool: CONSULT_AGENT, args: { ...questions[0], additionalQuestions: questions.slice(1) } }]
    await user.json(`tasks/${other.sessionId}/prompt`, {
      method: 'POST',
      body: { requestId: randomUUID(), prompt: 'browser ' + JSON.stringify(grouped) },
    })
    await settled()
    const secondTurn = await acpDetail()
    expect(secondTurn.questions ?? []).toHaveLength(0)
    const all = await receipts()
    expect(all).toHaveLength(4)
    expect(new Set(all.map(item => item.requestId)).size).toBe(4)
    const { batches } = await user.json<{ batches: AgentBatch[] }>(`custom-agents/${acp.id}/batches`)
    expect(batches).toHaveLength(1)
    const batch = batches[0]!
    expect(batch.sourceMessageId).toBe(secondTurn.messages.findLast(message => message.role === 'user')!.id)
    expect(secondTurn.messages.findLast(message => message.role === 'assistant')?.text).toContain(batch.id)
    expect(batch.items).toHaveLength(2)
    for (const { agentId, question } of questions) {
      const mention = all.find(receipt => receipt.targetAgentId === agentId && receipt.text === question)
      expect(mention).toMatchObject({ status: 'completed', reply: { text: 'Reviewed by the peer.' } })
      expect(batch.items.find(item => item.mentionId === mention!.id)).toMatchObject({
        kind: 'consult',
        status: 'returned',
        summary: 'Reviewed by the peer.',
      })
    }
  } finally {
    releasePeer()
    resume()
    await host.close()
  }
})

test('a local grant delivers to an opted-in Agent on its own Harness and model, including follow-up turns', async () => {
  let targetId = ''
  const directories: string[] = []
  let resume = () => {}
  const pause = new Promise<void>(resolve => {
    resume = resolve
  })
  const provider: ModelProvider = {
    id: 'coordinator-model',
    name: 'Coordinator',
    model: 'coordinator',
    async *stream({ messages }) {
      const last = messages.at(-1)!
      if (last.role === 'user') {
        yield { type: 'tool-call', call: { id: 'list-' + randomUUID(), name: LIST_AGENTS, arguments: {} } }
      } else if (last.toolCallId?.startsWith('list-')) {
        directories.push(last.content)
        if (messages.findLast(row => row.role === 'user')?.content === 'Pause') await pause
        // A learned ID must pass the same checks as the directory.
        yield { type: 'tool-call', call: { id: randomUUID(), name: CONSULT_AGENT, arguments: { agentId: targetId, question: 'Review' } } }
      } else {
        yield { type: 'text', text: last.content }
        yield { type: 'finish', reason: 'stop' }
        return
      }
      yield { type: 'finish', reason: 'tool-calls' }
    },
  }
  const host = await startTestHost({
    providerId: provider.id,
    plugins: [
      {
        id: 'coordinator-provider',
        name: 'Coordinator',
        version: '1',
        description: '',
        activate(ctx) {
          ctx.registerProvider(provider)
        },
      },
    ],
  })
  try {
    const user = await host.enroll({ listener: 'unix' })
    const external = 'independent-acp'
    await user.confirmedJson('agents', {
      body: { id: external, name: 'Independent', command: process.execPath, args: [FAKE_ACP_AGENT], env: { FAKE_ACP_CONFIG: 'options' } },
    })
    const create = (name: string, harnessId: string) =>
      user.json<CustomAgent>('custom-agents', {
        method: 'POST',
        body: {
          requestId: randomUUID(),
          name,
          harnessId,
          mode: 'agent',
          skills: [],
          ...(harnessId === external
            ? { engineOptions: { model: 'large' } }
            : { model: { providerId: provider.id, model: provider.model } }),
        },
      })
    const patch = (agent: CustomAgent, fields: Partial<CustomAgentPatch>) =>
      user.json<CustomAgent>('custom-agents/' + agent.id, {
        method: 'PATCH',
        body: { requestId: randomUUID(), baseRevision: agent.revision, ...fields },
      })
    const source = await create('Coordinator', 'standard')
    const target = await create('Writer', external)
    const sibling = await create('Another writer', external)
    targetId = target.id
    const enabled = await patch(source, { canConsultAgents: true, canConsultDeepSeek: true })
    let receiver = await patch(target, { useOwnPermissionsForConsultations: true })
    const receipts = async () => (await user.json<{ mentions: AgentMention[] }>('custom-agents/' + source.id + '/mentions')).mentions
    const { sessionId } = await user.json<{ sessionId: string }>('tasks', {
      method: 'POST',
      body: { customAgentId: source.id, requestId: randomUUID(), prompt: 'Legacy' },
    })
    const settled = () =>
      expect.poll(async () => (await user.json<TaskDetail>('tasks/' + sessionId)).summary.status, { timeout: 15_000 }).toBe('idle')
    const ask = async (prompt: string) => {
      await user.json('tasks/' + sessionId + '/prompt', { method: 'POST', body: { requestId: randomUUID(), prompt } })
      await settled()
    }
    await settled()
    expect(directories.at(-1)).not.toContain(target.id)
    expect(await receipts()).toHaveLength(0)
    await patch(enabled, { canConsultAgents: true, canConsultLocalAgents: true })
    const pending = ask('Pause')
    await expect.poll(() => directories.length).toBe(2)
    expect(directories.at(-1)).toContain(target.id)
    receiver = await patch(receiver, { useOwnPermissionsForConsultations: false })
    receiver = await patch(receiver, { useOwnPermissionsForConsultations: true })
    resume()
    await pending
    expect(await receipts()).toHaveLength(0)

    for (const prompt of ['First', 'Follow up']) await ask(prompt)
    const records = await receipts()
    expect(directories.at(-1)).not.toContain(sibling.id)
    expect(records).toHaveLength(2)
    for (const record of records)
      expect(record).toMatchObject({
        targetAgentId: target.id,
        consultationMode: 'own-permissions',
        status: 'completed',
        targetSessionId: records[0]!.targetSessionId,
      })
    const chat = await user.json<TaskDetail>('tasks/' + records[0]!.targetSessionId)
    expect(chat.summary.harnessId).toBe(external)
    expect(chat.config?.find(option => option.id === 'model')?.currentValue).toBe('large')
    expect(chat.messages.filter(message => message.role === 'user')).toHaveLength(2)
    await patch(receiver, { useOwnPermissionsForConsultations: false })
    await ask('Revoked')
    expect(directories.at(-1)).not.toContain(target.id)
    expect(await receipts()).toHaveLength(2)
  } finally {
    resume()
    await host.close()
  }
})
