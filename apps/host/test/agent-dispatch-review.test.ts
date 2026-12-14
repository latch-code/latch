import { randomUUID } from 'node:crypto'
import { expect, test } from 'vitest'
import type { AppSnapshot, CustomAgent, CustomAgentDetail, HandoffList, QuestionSubmission, TaskDetail } from '@latch-code/protocol'
import type { ModelProvider } from '@latch-code/sdk'
import { CONTINUE_CODE_SESSION, START_CODE_SESSION } from '../src/agent-consultations.ts'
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
    expect(await handoffs()).toHaveLength(1)

    // No answer is sent for this turn. Its successful completion proves that the Host reused the decision.
    await next('Delegate second')
    await settle()
    const launched = await handoffs()
    expect(launched).toHaveLength(2)
    expect(new Set(launched.map(item => item.targetSessionId)).size).toBe(2)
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
