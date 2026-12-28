import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, test, vi } from 'vitest'
import type {
  AgentBatch,
  AgentMention,
  AppSnapshot,
  DispatchSelection,
  CustomAgent,
  CustomAgentDetail,
  HandoffList,
  QuestionSubmission,
  TaskDetail,
} from '@latch-code/protocol'
import { AppError, type ModelProvider } from '@latch-code/sdk'
import { CONTINUE_CODE_SESSION, START_CODE_SESSION } from '../src/agent-consultations.ts'
import { initialSelection } from '../src/agent-dispatch.ts'
import { startTestHost } from './helpers/host.ts'

test('reviews two Code tasks together and launches only the accepted models and permissions once', async () => {
  const goals = ['Review the API', 'Fix the parser']
  const started: string[] = []
  const provider: ModelProvider = {
    id: 'review-provider',
    name: 'Review fixture',
    model: 'coordinator',
    models: ['coordinator', 'audit', 'repair'],
    async *stream({ messages, model }) {
      const last = messages.at(-1)
      if (last?.role === 'user' && last.content.startsWith('Follow:')) {
        yield {
          type: 'tool-call',
          call: {
            id: randomUUID(),
            name: CONTINUE_CODE_SESSION,
            arguments: { sessionId: last.content.slice(7), requirements: 'Continue the repair' },
          },
        }
        yield { type: 'finish', reason: 'tool-calls' }
        return
      }
      if (messages.at(-1)?.content === 'Delegate both') {
        yield {
          type: 'tool-call',
          call: {
            id: 'dispatch-batch',
            name: START_CODE_SESSION,
            arguments: {
              projectId: 'default',
              requirements: goals[0],
              additionalTasks: [{ projectId: 'default', requirements: goals[1] }],
            },
          },
        }
        yield { type: 'finish', reason: 'tool-calls' }
        return
      }
      if (model === 'audit' || model === 'repair') started.push(model)
      yield { type: 'text', text: 'Done.' }
      yield { type: 'finish', reason: 'stop' }
    },
  }
  const host = await startTestHost({
    providerId: provider.id,
    plugins: [{ id: 'review-fixture', name: 'Review', version: '1', description: '', activate: ctx => ctx.registerProvider(provider) }],
  })
  try {
    const owner = await host.enroll({ listener: 'unix' })
    const other = await host.enroll({ listener: 'unix', dataScope: 'all', scopes: ['view', 'run', 'approve:standard'] })
    const agent = await owner.json<CustomAgent>('custom-agents', {
      method: 'POST',
      body: {
        requestId: randomUUID(),
        name: 'Coordinator',
        harnessId: 'standard',
        mode: 'agent',
        skills: [],
        canDispatchCode: true,
        dispatchPreferences: { mode: 'defaults' },
      },
    })
    const { sessionId } = await owner.json<{ sessionId: string }>('tasks', {
      method: 'POST',
      body: { requestId: randomUUID(), customAgentId: agent.id, prompt: 'Delegate both' },
    })
    const detail = () => owner.json<TaskDetail>(`tasks/${sessionId}`)
    const handoffs = async () => (await owner.json<HandoffList>(`handoffs?sessionId=${encodeURIComponent(sessionId)}`)).handoffs
    await expect.poll(async () => (await detail()).questions?.length, { timeout: 15_000 }).toBe(1)
    const question = (await detail()).questions![0]!
    const review = question.dispatch!
    expect(review.tasks.map(item => item.goal)).toEqual(goals)
    expect(review.canRemember).toBe(false)
    const path = `tasks/${sessionId}/questions/${question.id}/answer`
    const models = review.catalog.harnesses.find(item => item.id === 'standard')!.models
    const choices = [
      { model: 'audit', permission: 'plan' },
      { model: 'repair', permission: 'rule' },
    ] as const
    const answer = (order = [...choices]) =>
      ({
        requestId: randomUUID(),
        answers: [{ questionId: 'dispatch', optionIds: ['confirm'] }],
        dispatch: {
          tasks: review.tasks.map(({ id, worktree, roles }, index) => {
            const { model, permission } = order[index]!
            const modelId = models.find(item => item.label.endsWith(` · ${model}`))!.id
            return {
              id,
              worktree,
              returnScope: 'none' as const,
              roles: [{ id: roles[0]!.id, profile: { harnessId: 'standard', modelId, permission } }],
            }
          }),
        },
      }) satisfies QuestionSubmission
    const invalid = answer()
    invalid.dispatch.tasks[1]!.roles[0]!.profile.modelId = 'not-in-the-catalogue'
    expect((await owner.request(path, { method: 'POST', body: invalid })).status).toBe(409)
    const replaced = answer()
    replaced.dispatch.tasks[1]!.roles[0]!.id = 'different-role'
    expect((await owner.request(path, { method: 'POST', body: replaced })).status).toBe(400)
    expect((await other.json<TaskDetail>(`tasks/${sessionId}`)).questions?.[0]?.id).toBe(question.id)
    await owner.json(`devices/${other.id}`, { method: 'PATCH', body: { scopes: ['view', 'run'] } })
    const denied = await other.request(path, { method: 'POST', body: answer() })
    expect(denied.status).toBe(403)
    expect(await denied.json()).toMatchObject({ error: 'scope-required', required: 'approve:standard' })
    expect((await detail()).questions).toMatchObject([{ id: question.id, state: 'pending' }])
    expect(await handoffs()).toHaveLength(0)
    expect((await owner.json<AppSnapshot>('snapshot')).tasks.map(task => task.id)).toEqual([sessionId])
    expect(started).toEqual([])

    // Whichever answer wins, its two choices must stay together. A lost receipt may be retried verbatim.
    const orders = [[...choices], choices.toReversed()]
    const submissions = orders.map(order => answer(order))
    const results = await Promise.all(submissions.map(body => owner.request(path, { method: 'POST', body })))
    expect(results.map(result => result.status).toSorted()).toEqual([200, 409])
    const winner = results.findIndex(result => result.ok)
    const body = submissions[winner]!
    const receipt = await results[winner]!.json()
    expect(receipt).toMatchObject({ answered: true, requestId: body.requestId })
    expect(await owner.json(path, { method: 'POST', body })).toEqual(receipt)
    const changed = { ...submissions[1 - winner]!, requestId: body.requestId }
    const conflict = await owner.request(path, { method: 'POST', body: changed })
    expect(conflict.status).toBe(409)
    expect(await conflict.json()).toMatchObject({ error: 'request-conflict' })
    await expect.poll(async () => (await detail()).summary.status, { timeout: 15_000 }).toBe('idle')
    const launched = await handoffs()
    expect(launched).toHaveLength(2)
    let repairTarget = ''
    for (const [index, goal] of goals.entries()) {
      const target = launched.find(item => item.requirements === goal)!.targetSessionId!
      const { model, permission } = orders[winner]![index]!
      if (permission === 'rule') repairTarget = target
      const worker = await owner.json<TaskDetail>(`tasks/${target}`)
      expect(worker.summary).toMatchObject({ harnessId: 'standard', providerId: provider.id, model })
      expect(worker.permission?.expectedMode).toBe(permission)
    }
    await expect.poll(() => started.toSorted()).toEqual(['audit', 'repair'])

    // Even defaults must not carry a previous edit approval into another turn.
    await expect.poll(async () => (await owner.json<TaskDetail>(`tasks/${repairTarget}`)).summary.status).toBe('idle')
    await owner.json(`tasks/${sessionId}/prompt`, { method: 'POST', body: { requestId: randomUUID(), prompt: `Follow:${repairTarget}` } })
    await expect.poll(async () => (await detail()).questions?.length, { timeout: 15_000 }).toBe(1)
    const follow = (await detail()).questions![0]!
    expect(follow.dispatch?.tasks[0]).toMatchObject({ continuation: true, continuationWarning: expect.stringContaining('项目里的改动') })
    expect(follow.dispatch?.catalog.harnesses).toEqual([])
    const followPath = `tasks/${sessionId}/questions/${follow.id}/answer`
    const task = follow.dispatch!.tasks[0]!
    const confirmation: QuestionSubmission = {
      requestId: randomUUID(),
      answers: [{ questionId: 'dispatch', optionIds: ['confirm'] }],
      dispatch: {
        tasks: [{ id: task.id, worktree: false, returnScope: 'none', roles: task.roles.map(({ id, profile }) => ({ id, profile })) }],
      },
    }
    expect((await other.request(followPath, { method: 'POST', body: confirmation })).status).toBe(403)
    expect(await handoffs()).toHaveLength(2)
    await owner.json(followPath, {
      method: 'POST',
      body: { requestId: randomUUID(), answers: [{ questionId: 'dispatch', optionIds: ['cancel'] }] },
    })
    await expect.poll(async () => (await detail()).summary.status).toBe('idle')
    expect(await handoffs()).toHaveLength(2)
    expect(started).toHaveLength(2)
  } finally {
    await host.close()
  }
}, 30_000)

test('smart dispatch remembers a confirmed profile and always mode can cancel the next matching request', async () => {
  const outcomes: string[] = []
  const provider: ModelProvider = {
    id: 'smart-provider',
    name: 'Smart fixture',
    model: 'coordinator',
    models: ['coordinator', 'worker'],
    async *stream({ messages }) {
      const last = messages.at(-1)!
      if (last.role === 'user' && last.content.startsWith('Delegate ')) {
        yield {
          type: 'tool-call',
          call: {
            id: randomUUID(),
            name: START_CODE_SESSION,
            arguments: { projectId: 'default', requirements: last.content },
          },
        }
        yield { type: 'finish', reason: 'tool-calls' }
        return
      }
      if (last.role === 'tool') outcomes.push(last.content)
      yield { type: 'text', text: 'Done.' }
      yield { type: 'finish', reason: 'stop' }
    },
  }
  const host = await startTestHost({
    providerId: provider.id,
    plugins: [{ id: 'smart-fixture', name: 'Smart', version: '1', description: '', activate: ctx => ctx.registerProvider(provider) }],
  })
  try {
    const owner = await host.enroll({ listener: 'unix' })
    const agent = await owner.json<CustomAgent>('custom-agents', {
      method: 'POST',
      body: { requestId: randomUUID(), name: 'Coordinator', harnessId: 'standard', mode: 'agent', canDispatchCode: true },
    })
    const { sessionId } = await owner.json<{ sessionId: string }>('tasks', {
      method: 'POST',
      body: { requestId: randomUUID(), customAgentId: agent.id, prompt: 'Delegate first' },
    })
    const path = `tasks/${sessionId}`
    const detail = () => owner.json<TaskDetail>(path)
    const handoffs = async () => (await owner.json<HandoffList>(`handoffs?sessionId=${encodeURIComponent(sessionId)}`)).handoffs
    const next = (prompt: string) => owner.json(`${path}/prompt`, { method: 'POST', body: { requestId: randomUUID(), prompt } })
    const question = async () => {
      await expect.poll(async () => (await detail()).questions?.length, { timeout: 15_000 }).toBe(1)
      return (await detail()).questions![0]!
    }
    const settle = async () => {
      await expect.poll(async () => (await detail()).summary.status, { timeout: 15_000 }).toBe('idle')
      expect((await detail()).questions ?? []).toHaveLength(0)
    }
    const first = await question()
    const review = first.dispatch!
    expect(review.canRemember).toBe(true)
    const task = review.tasks[0]!
    const harness = review.catalog.harnesses.find(item => item.id === 'standard')!
    const modelId = harness.models.find(item => item.label.endsWith(' · worker'))!.id
    const profile = { harnessId: harness.id, modelId, permission: 'ask' as const }
    const settings = { profile, worktree: false, returnScope: 'none' as const }
    await owner.json(`${path}/questions/${first.id}/answer`, {
      method: 'POST',
      body: {
        requestId: randomUUID(),
        answers: [{ questionId: 'dispatch', optionIds: ['confirm'] }],
        dispatch: {
          remember: true,
          tasks: [{ id: task.id, worktree: false, returnScope: 'none', roles: [{ id: task.roles[0]!.id, profile }] }],
        },
      } satisfies QuestionSubmission,
    })
    await settle()
    const saved = (await owner.json<CustomAgentDetail>(`custom-agents/${agent.id}`)).agent
    expect(saved.dispatchPreferences).toEqual({ mode: 'smart', ...settings })
    const confirmed = await handoffs()
    expect(confirmed).toHaveLength(1)
    expect(confirmed[0]).not.toHaveProperty('unasked')

    // No answer is sent for this turn. Its successful completion proves that the Host reused the decision.
    await next('Delegate second')
    await settle()
    const launched = await handoffs()
    expect(launched).toHaveLength(2)
    expect(new Set(launched.map(item => item.targetSessionId)).size).toBe(2)
    // The start nobody was asked about says so; the confirmed one still does not.
    expect(launched.map(item => item.unasked).toSorted()).toEqual([true, undefined])
    expect(launched.find(item => item.id === confirmed[0]!.id)).not.toHaveProperty('unasked')
    for (const item of launched) {
      expect(item.returnScope).toBe('none')
      const worker = await owner.json<TaskDetail>(`tasks/${item.targetSessionId}`)
      expect(worker.summary).toMatchObject({ harnessId: harness.id, providerId: provider.id, model: 'worker' })
      expect(worker.summary.worktree).toBeUndefined()
      expect(worker.permission?.expectedMode).toBe('ask')
    }

    await owner.json(`custom-agents/${agent.id}`, {
      method: 'PATCH',
      body: { requestId: randomUUID(), baseRevision: saved.revision, dispatchPreferences: { mode: 'always', ...settings } },
    })
    await next('Delegate third')
    const third = await question()
    expect(third.dispatch?.tasks[0]).toMatchObject({ worktree: false, returnScope: 'none', roles: [{ profile }] })
    await owner.json(`${path}/questions/${third.id}/answer`, {
      method: 'POST',
      body: { requestId: randomUUID(), answers: [{ questionId: 'dispatch', optionIds: ['cancel'] }] },
    })
    await settle()
    expect(JSON.parse(outcomes.at(-1)!)).toMatchObject({ status: 'cancelled' })
    expect((await handoffs()).map(item => item.id)).toEqual(launched.map(item => item.id))
  } finally {
    await host.close()
  }
}, 30_000)

test('a start with no review card is marked for readers of its source and in the audit, and a confirmed one is not', async () => {
  const provider: ModelProvider = {
    id: 'unasked-provider',
    name: 'Unasked fixture',
    model: 'coordinator',
    async *stream({ messages }) {
      const last = messages.at(-1)!
      if (last.role === 'user' && last.content.startsWith('Delegate ')) {
        yield {
          type: 'tool-call',
          call: {
            id: randomUUID(),
            name: START_CODE_SESSION,
            arguments: { projectId: 'default', requirements: last.content, returnScope: 'none' },
          },
        }
        yield { type: 'finish', reason: 'tool-calls' }
        return
      }
      yield { type: 'text', text: 'Done.' }
      yield { type: 'finish', reason: 'stop' }
    },
  }
  const host = await startTestHost({
    providerId: provider.id,
    plugins: [{ id: 'unasked-fixture', name: 'Unasked', version: '1', description: '', activate: ctx => ctx.registerProvider(provider) }],
  })
  try {
    const owner = await host.enroll({ listener: 'unix' })
    const agent = await owner.json<CustomAgent>('custom-agents', {
      method: 'POST',
      body: {
        requestId: randomUUID(),
        name: 'Coordinator',
        harnessId: 'standard',
        mode: 'agent',
        canDispatchCode: true,
        dispatchPreferences: { mode: 'defaults' },
      },
    })
    const { sessionId } = await owner.json<{ sessionId: string }>('tasks', {
      method: 'POST',
      body: { requestId: randomUUID(), customAgentId: agent.id, prompt: 'Delegate first' },
    })
    const path = `tasks/${sessionId}`
    const detail = () => owner.json<TaskDetail>(path)
    const handoffs = async () => (await owner.json<HandoffList>(`handoffs?sessionId=${encodeURIComponent(sessionId)}`)).handoffs
    const summary = async (id: string) => (await owner.json<AppSnapshot>('snapshot')).handoffs?.find(item => item.id === id)
    const created = async (handoffId: string) =>
      (await readFile(join(host.dataDir, 'audit', 'audit.jsonl'), 'utf8'))
        .split('\n')
        .filter(Boolean)
        .map(line => JSON.parse(line) as { action: string; detail?: Record<string, unknown> })
        .find(event => event.action === 'handoff.created' && event.detail?.handoffId === handoffId)?.detail
    const settle = async () => {
      await expect.poll(async () => (await detail()).summary.status, { timeout: 15_000 }).toBe('idle')
      expect((await detail()).questions ?? []).toHaveLength(0)
    }

    // 放手做: the single task starts and nobody is asked.
    await expect.poll(async () => (await handoffs()).length, { timeout: 15_000 }).toBe(1)
    await settle()
    const direct = (await handoffs())[0]!
    expect(direct).toMatchObject({ unasked: true, returnScope: 'none' })
    await expect.poll(async () => (await summary(direct.id))?.unasked).toBe(true)
    expect(await created(direct.id)).toMatchObject({ handoffId: direct.id, unasked: true })

    // 先给我看: the same request waits for the answer, and what a person confirmed carries no mark.
    const { revision } = (await owner.json<CustomAgentDetail>(`custom-agents/${agent.id}`)).agent
    await owner.json(`custom-agents/${agent.id}`, {
      method: 'PATCH',
      body: { requestId: randomUUID(), baseRevision: revision, dispatchPreferences: { mode: 'always' } },
    })
    await owner.json(`${path}/prompt`, { method: 'POST', body: { requestId: randomUUID(), prompt: 'Delegate second' } })
    await expect.poll(async () => (await detail()).questions?.length, { timeout: 15_000 }).toBe(1)
    expect(await handoffs()).toHaveLength(1)
    const question = (await detail()).questions![0]!
    await owner.json(`${path}/questions/${question.id}/answer`, {
      method: 'POST',
      body: {
        requestId: randomUUID(),
        answers: [{ questionId: 'dispatch', optionIds: ['confirm'] }],
        dispatch: initialSelection(question.dispatch!.tasks),
      } satisfies QuestionSubmission,
    })
    await expect.poll(async () => (await handoffs()).length, { timeout: 15_000 }).toBe(2)
    await settle()
    const asked = (await handoffs()).find(item => item.id !== direct.id)!
    expect(asked).not.toHaveProperty('unasked')
    await expect.poll(async () => (await summary(asked.id))?.id).toBe(asked.id)
    expect(await summary(asked.id)).not.toHaveProperty('unasked')
    const audited = await created(asked.id)
    expect(audited).toMatchObject({ handoffId: asked.id })
    expect(audited).not.toHaveProperty('unasked')
    expect((await summary(direct.id))?.unasked).toBe(true)
  } finally {
    await host.close()
  }
}, 30_000)

test('a changed default model reaches a start nobody is asked about only once it is audited, and asks again at smart', async () => {
  const provider: ModelProvider = {
    id: 'default-provider',
    name: 'Default fixture',
    model: 'first',
    models: ['first', 'second'],
    async *stream({ messages }) {
      const last = messages.at(-1)!
      if (last.role === 'user' && last.content.startsWith('Delegate ')) {
        yield {
          type: 'tool-call',
          call: {
            id: randomUUID(),
            name: START_CODE_SESSION,
            arguments: { projectId: 'default', requirements: last.content, returnScope: 'none' },
          },
        }
        yield { type: 'finish', reason: 'tool-calls' }
        return
      }
      yield { type: 'text', text: 'Done.' }
      yield { type: 'finish', reason: 'stop' }
    },
  }
  // No `providerId`: a Host started with one ignores the saved default model.
  const host = await startTestHost({
    demo: false,
    plugins: [{ id: 'default-fixture', name: 'Default', version: '1', description: '', activate: ctx => ctx.registerProvider(provider) }],
  })
  try {
    const owner = await host.enroll({ listener: 'unix' })
    const remote = await host.enroll({ scopes: ['view', 'admin'] })
    expect((await remote.json<AppSnapshot>('snapshot')).device).toMatchObject({ dataScope: 'files', scopes: ['view', 'admin'] })
    const setDefault = (model: string) =>
      remote.request('preferences', { method: 'PUT', body: { defaults: { model: { providerId: provider.id, model } } } })
    expect((await setDefault('first')).status).toBe(200)
    const agent = await owner.json<CustomAgent>('custom-agents', {
      method: 'POST',
      body: {
        requestId: randomUUID(),
        name: 'Coordinator',
        harnessId: 'standard',
        mode: 'agent',
        canDispatchCode: true,
        dispatchPreferences: { mode: 'defaults' },
      },
    })
    const { sessionId } = await owner.json<{ sessionId: string }>('tasks', {
      method: 'POST',
      body: { requestId: randomUUID(), customAgentId: agent.id, prompt: 'Hello' },
    })
    const path = `tasks/${sessionId}`
    const detail = () => owner.json<TaskDetail>(path)
    const settle = () => expect.poll(async () => (await detail()).summary.status, { timeout: 15_000 }).toBe('idle')
    const say = (prompt: string) => owner.json(`${path}/prompt`, { method: 'POST', body: { requestId: randomUUID(), prompt } })
    const started = async (goal: string) => {
      const { handoffs } = await owner.json<HandoffList>(`handoffs?sessionId=${encodeURIComponent(sessionId)}`)
      const handoff = handoffs.find(item => item.requirements === goal)
      if (!handoff) return undefined
      const { summary } = await owner.json<TaskDetail>(`tasks/${handoff.targetSessionId}`)
      return { unasked: handoff.unasked, model: summary.model }
    }
    await settle()

    const { audit } = host.host.security
    const append = audit.append.bind(audit)
    const spy = vi
      .spyOn(audit, 'append')
      .mockImplementation(event =>
        event.action === 'settings.changed' ? Promise.reject(new AppError(503, 'audit-unavailable', '审计不可用')) : append(event),
      )
    const refused = await setDefault('second')
    spy.mockRestore()
    await say('Delegate one')
    await settle()
    expect(await started('Delegate one')).toEqual({ unasked: true, model: 'first' })
    expect(refused.status).toBe(503)

    // 放手做 follows the Host's default as it is at dispatch time: recorded, the new one starts with no card.
    expect((await setDefault('second')).status).toBe(200)
    expect(audit.latest(['settings.changed'])?.actor).toMatchObject({ deviceId: remote.id })
    await say('Delegate two')
    await settle()
    expect(await started('Delegate two')).toEqual({ unasked: true, model: 'second' })

    // 熟活直接做 remembers the default it was confirmed with.
    const { revision } = (await owner.json<CustomAgentDetail>(`custom-agents/${agent.id}`)).agent
    await owner.json(`custom-agents/${agent.id}`, {
      method: 'PATCH',
      body: { requestId: randomUUID(), baseRevision: revision, dispatchPreferences: { mode: 'smart' } },
    })
    const answer = async (option: 'confirm' | 'cancel') => {
      await expect.poll(async () => (await detail()).questions?.length, { timeout: 15_000 }).toBe(1)
      const question = (await detail()).questions![0]!
      await owner.json(`${path}/questions/${question.id}/answer`, {
        method: 'POST',
        body: {
          requestId: randomUUID(),
          answers: [{ questionId: 'dispatch', optionIds: [option] }],
          ...(option === 'confirm' ? { dispatch: initialSelection(question.dispatch!.tasks) } : {}),
        } satisfies QuestionSubmission,
      })
      await settle()
    }
    await say('Delegate three')
    await answer('confirm')
    expect(await started('Delegate three')).toEqual({ unasked: undefined, model: 'second' })
    await say('Delegate four')
    await settle()
    expect(await started('Delegate four')).toEqual({ unasked: true, model: 'second' })
    expect((await setDefault('first')).status).toBe(200)
    await say('Delegate five')
    await answer('cancel')
    expect(await started('Delegate five')).toBeUndefined()
  } finally {
    await host.close()
  }
}, 30_000)

test('a mixed plan requires explicit recipients and stops only its queued work and its own running Code turn', async () => {
  const hold = (text: string) => {
    let release!: () => void
    const waiting = new Promise<void>(resolve => {
      release = resolve
    })
    return { text, waiting, release, signal: undefined as AbortSignal | undefined }
  }
  const advisor = hold('Review the pricing proposal')
  const owned = hold('Check the outstanding cases')
  const newer = hold('My own follow-up')
  const blocked = 'Run the dependent check'
  let peerId = ''
  let dependentStarted = false
  const provider: ModelProvider = {
    id: 'mixed-stop-provider',
    name: 'Stop fixture',
    model: 'test',
    async *stream({ messages, signal }) {
      const last = messages.at(-1)!
      if (last.role === 'user' && (last.content === 'Advice only' || last.content === 'Code only')) {
        const defaults = { projectId: 'default', returnScope: 'none' }
        yield {
          type: 'tool-call',
          call: {
            id: randomUUID(),
            name: START_CODE_SESSION,
            arguments: {
              ...defaults,
              requirements: 'Read the proposal',
              consultations: [{ agentId: peerId, question: advisor.text }],
              additionalTasks: [
                { ...defaults, requirements: owned.text },
                { ...defaults, requirements: blocked, after: [2] },
              ],
            },
          },
        }
        yield { type: 'finish', reason: 'tool-calls' }
        return
      }
      if (last.role === 'user') {
        if (last.content.includes(blocked)) dependentStarted = true
        const gate = [advisor, owned, newer].find(item => last.content.includes(item.text))
        if (gate) {
          gate.signal = signal
          await Promise.race([
            gate.waiting,
            new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true })),
          ])
        }
      }
      yield { type: 'text', text: 'Reviewed.' }
      yield { type: 'finish', reason: 'stop' }
    },
  }
  const host = await startTestHost({
    providerId: provider.id,
    plugins: [{ id: 'mixed-stop-fixture', name: 'Stop', version: '1', description: '', activate: ctx => ctx.registerProvider(provider) }],
  })
  try {
    const owner = await host.enroll({ listener: 'unix' })
    const viewer = await host.enroll({ listener: 'unix', scopes: ['view'], dataScope: 'all' })
    const create = (name: string, lead = false) =>
      owner.json<CustomAgent>('custom-agents', {
        method: 'POST',
        body: {
          requestId: randomUUID(),
          name,
          harnessId: 'standard',
          mode: 'agent',
          ...(lead ? { canDispatchCode: true, canConsultAgents: true, canConsultLocalAgents: true } : {}),
        },
      })
    peerId = (await create('Advisor')).id
    const agent = await create('Coordinator', true)
    const { sessionId } = await owner.json<{ sessionId: string }>('tasks', {
      method: 'POST',
      body: { requestId: randomUUID(), customAgentId: agent.id, prompt: 'Advice only' },
    })
    const detail = (id = sessionId) => owner.json<TaskDetail>(`tasks/${id}`)
    const prompt = (id: string, text: string) =>
      owner.json(`tasks/${id}/prompt`, { method: 'POST', body: { requestId: randomUUID(), prompt: text } })
    const handoffs = async () => (await owner.json<HandoffList>(`handoffs?sessionId=${encodeURIComponent(sessionId)}`)).handoffs
    const mentions = async () => (await owner.json<{ mentions: AgentMention[] }>(`custom-agents/${agent.id}/mentions`)).mentions
    const path = `custom-agents/${agent.id}/batches`
    const latest = async () => (await owner.json<{ batches: AgentBatch[] }>(path)).batches[0]
    const stop = (batch: AgentBatch) => ({ requestId: randomUUID(), action: 'stop', revision: batch.revision })
    const timeout = { timeout: 15_000 }
    const plan = async () => {
      await expect.poll(async () => (await detail()).questions?.length, timeout).toBe(1)
      const question = (await detail()).questions![0]!
      const review = question.dispatch!
      expect(review.consultations).toMatchObject([{ agentId: peerId, mode: 'text-only' }])
      const submit = (changes: Partial<DispatchSelection>) =>
        owner.request(`tasks/${sessionId}/questions/${question.id}/answer`, {
          method: 'POST',
          body: {
            requestId: randomUUID(),
            answers: [{ questionId: 'dispatch', optionIds: ['confirm'] }],
            dispatch: { ...initialSelection(review.tasks), ...changes },
          } satisfies QuestionSubmission,
        })
      return { submit, peer: review.consultations![0]!.id, code: review.tasks.map(item => item.id) }
    }

    const first = await plan()
    // A legacy answer includes every Code task, but never showed the recipient to the person.
    expect((await first.submit({})).status).toBe(400)
    expect((await first.submit({ consulted: [first.peer], excluded: [first.peer] })).status).toBe(400)
    expect((await first.submit({ consulted: [], excluded: [first.peer, ...first.code] })).status).toBe(400)
    expect((await detail()).questions?.[0]?.state).toBe('pending')
    expect(await handoffs()).toHaveLength(0)
    expect(await mentions()).toHaveLength(0)
    expect((await first.submit({ consulted: [first.peer], excluded: first.code })).status).toBe(200)
    await expect.poll(async () => (await latest())?.items.map(item => item.status), timeout).toEqual(['running'])
    await expect.poll(() => advisor.signal?.aborted, timeout).toBe(false)
    const advice = (await latest())!
    const shared = advice.items[0]!.targetSessionId!
    expect(await owner.json(`${path}/${advice.id}`, { method: 'POST', body: stop(advice) })).toEqual({ accepted: true })
    expect(advisor.signal?.aborted).toBe(false)
    expect((await detail(shared)).summary.status).toBe('running')
    advisor.release()
    await expect.poll(async () => (await detail()).summary.status, timeout).toBe('idle')
    expect(await mentions()).toMatchObject([{ targetAgentId: peerId, status: 'completed' }])
    expect(await handoffs()).toHaveLength(0)

    await prompt(sessionId, 'Code only')
    const second = await plan()
    expect((await second.submit({ consulted: [], excluded: [second.peer] })).status).toBe(200)
    await expect.poll(() => owned.signal?.aborted, timeout).toBe(false)
    await expect.poll(async () => (await latest())?.items.slice(1).map(item => item.status), timeout).toEqual(['running', 'waiting'])
    const code = (await latest())!
    const reused = code.items[0]!.targetSessionId!
    const current = code.items[1]!.targetSessionId!
    await expect.poll(async () => (await detail(reused)).summary.status, timeout).toBe('idle')
    await prompt(reused, newer.text)
    await expect.poll(() => newer.signal?.aborted, timeout).toBe(false)
    const newRun = (await detail(reused)).summary.runId
    const command = stop(code)
    const control = `${path}/${code.id}`
    expect((await viewer.request(control, { method: 'POST', body: command })).status).toBe(403)
    expect((await owner.request(`custom-agents/${peerId}/batches/${code.id}`, { method: 'POST', body: command })).status).toBe(404)
    expect(owned.signal?.aborted).toBe(false)
    expect(await owner.json(control, { method: 'POST', body: command })).toEqual({ accepted: true })
    await expect.poll(async () => (await detail(current)).summary.status, timeout).toBe('cancelled')
    expect(owned.signal?.aborted).toBe(true)
    expect((await latest())?.items[2]).toMatchObject({ kind: 'code', status: 'cancelled' })
    expect((await latest())?.items[2]?.targetSessionId).toBeUndefined()
    // Retrying a lost receipt must not turn a stop into a cancellation of an unrelated follow-up.
    expect(await owner.json(control, { method: 'POST', body: command })).toEqual({ accepted: true })
    expect((await detail(reused)).summary).toMatchObject({ status: 'running', runId: newRun })
    expect(newer.signal?.aborted).toBe(false)
    newer.release()
    await expect.poll(async () => (await detail(reused)).summary.status, timeout).toBe('idle')
    await expect.poll(async () => (await detail()).summary.status, timeout).toBe('idle')
    expect(await mentions()).toHaveLength(1)
    expect(await handoffs()).toHaveLength(2)
    expect(dependentStarted).toBe(false)
  } finally {
    advisor.release()
    owned.release()
    newer.release()
    await host.close()
  }
}, 45_000)
