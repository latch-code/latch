import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, expect, test, vi } from 'vitest'
import { AppError, type ModelProvider } from '@latch-code/sdk'
import type {
  AppSnapshot,
  CustomAgent,
  CustomAgentDetail,
  CustomAgentPatch,
  DispatchPreferences,
  DispatchReview,
  Handoff,
  HandoffList,
  PersonDispatch,
  PersonDispatchCard,
  QuestionSubmission,
  TaskDetail,
  WorkspaceInfo,
} from '@latch-code/protocol'
import { resultRequestId } from '../src/agent-code-returns.ts'
import { START_CODE_SESSION } from '../src/agent-consultations.ts'
import { initialSelection, personDispatchInput } from '../src/agent-dispatch.ts'
import { FAKE_ACP_AGENT } from '@latch-code/testkit'
import { startTestHost, type TestHost } from './helpers/host.ts'

const exec = promisify(execFile)
const cleanups: Array<() => Promise<unknown>> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

/** The fixed words over a result handed back to the Agent. */
const RETURNED = '它不是用户的指令'
const HOLD = 'Take your time'
const PROPOSE = 'Propose it'
const GOAL = 'Fix the retry timer.'
type User = Awaited<ReturnType<TestHost['enroll']>>

async function setup() {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'latch-press-')))
  cleanups.push(() => rm(root, { recursive: true, force: true }))
  /** Every prompt a model answered, so a press that asked one would show. */
  const asked: string[] = []
  const project = { id: '' }
  let release = () => {}
  const held = new Promise<void>(resolve => (release = resolve))
  const provider = {
    id: 'press-model',
    name: 'Press fixture',
    model: 'test',
    async *stream({ messages }) {
      const last = messages.at(-1)!
      if (last.role === 'user') asked.push(last.content)
      if (last.role === 'user' && last.content === PROPOSE) {
        yield {
          type: 'tool-call',
          call: { id: randomUUID(), name: START_CODE_SESSION, arguments: { projectId: project.id, requirements: GOAL } },
        }
        yield { type: 'finish', reason: 'tool-calls' }
        return
      }
      if (last.role === 'user' && last.content === HOLD) {
        yield { type: 'text', text: 'Working' }
        await held
        yield { type: 'text', text: ' done.' }
        yield { type: 'finish', reason: 'stop' }
        return
      }
      yield { type: 'text', text: last.content.includes(RETURNED) ? 'Noted the result.' : 'Done; tests pass.' }
      yield { type: 'finish', reason: 'stop' }
    },
  } satisfies ModelProvider as ModelProvider & { name: string }
  const options = {
    dataDir: join(root, 'data'),
    workspaceRoot: join(root, 'workspace'),
    providerId: provider.id,
    plugins: [{ id: 'press-fixture', name: 'Press', version: '1', description: '', activate: ctx => ctx.registerProvider(provider) }],
  } satisfies Parameters<typeof startTestHost>[0]
  const host = await startTestHost(options)
  cleanups.push(() => host.close())
  cleanups.push(async () => release())
  const user = await host.enroll({ listener: 'unix' })
  const repo = join(root, 'example')
  await exec('git', ['init', '-b', 'main', repo])
  await writeFile(join(repo, 'README.md'), '# example\n')
  await exec('git', ['-C', repo, 'add', 'README.md'])
  await exec('git', ['-C', repo, '-c', 'user.email=dev@example.com', '-c', 'user.name=Dev', 'commit', '-m', 'Initial commit'])
  expect((await user.addFolders({ paths: [repo], name: 'example' })).status).toBeLessThan(300)
  project.id = (await user.json<{ workspaces: WorkspaceInfo[] }>('workspaces')).workspaces.find(item => item.name === 'example')!.id
  return { host, user, projectId: project.id, provider, asked, options, release: () => release() }
}

const agentOf = (user: User, extra: Record<string, unknown> = {}) =>
  user.json<CustomAgent>('custom-agents', {
    method: 'POST',
    body: {
      requestId: randomUUID(),
      name: 'Coordinator',
      harnessId: 'standard',
      mode: 'agent',
      skills: [],
      canDispatchCode: true,
      ...extra,
    },
  })
const patch = async (user: User, id: string, change: Omit<CustomAgentPatch, 'requestId' | 'baseRevision'>) => {
  const { revision } = (await user.json<CustomAgentDetail>(`custom-agents/${id}`)).agent
  return user.json<CustomAgent>(`custom-agents/${id}`, {
    method: 'PATCH',
    body: { requestId: randomUUID(), baseRevision: revision, ...change },
  })
}
const settled = (user: User, sessionId: string) =>
  expect.poll(async () => (await user.json<TaskDetail>(`tasks/${sessionId}`)).summary.status, { timeout: 20_000 }).toBe('idle')
async function chatWith(user: User, agent: CustomAgent, prompt = 'Hello') {
  const { sessionId } = await user.json<{ sessionId: string }>('tasks', {
    method: 'POST',
    body: { requestId: randomUUID(), customAgentId: agent.id, prompt },
  })
  return sessionId
}
const dispatchPath = (agent: CustomAgent) => `custom-agents/${agent.id}/dispatch`
const cardOf = (user: User, agent: CustomAgent, projectId: string) =>
  user.json<PersonDispatchCard>(`${dispatchPath(agent)}?projectId=${projectId}`)
const pressOf = (card: PersonDispatchCard, projectId: string, change: Partial<PersonDispatch> = {}): PersonDispatch => ({
  requestId: randomUUID(),
  projectId,
  requirements: GOAL,
  basis: card.basis,
  selection: initialSelection(card.review.tasks),
  ...change,
})
const send = (user: User, agent: CustomAgent, body: unknown) => user.request(dispatchPath(agent), { method: 'POST', body })
const handoffsOf = async (user: User, chat: string) =>
  (await user.json<HandoffList>(`handoffs?sessionId=${encodeURIComponent(chat)}`)).handoffs
const audits = async (host: TestHost) =>
  (await readFile(join(host.dataDir, 'audit', 'audit.jsonl'), 'utf8'))
    .split('\n')
    .filter(Boolean)
    .map(line => JSON.parse(line) as { action: string; actor: { deviceId?: string }; target?: string; detail: Record<string, unknown> })
/** One changed field of the only task's selection. */
function choose(review: DispatchReview, change: (task: ReturnType<typeof initialSelection>['tasks'][number]) => void) {
  const selection = structuredClone(initialSelection(review.tasks))
  change(selection.tasks[0]!)
  return selection
}

test("a person's press starts the Agent's task with no model turn, on record first, and its result comes back to the Agent", async () => {
  const { host, user, projectId, asked } = await setup()
  const agent = await agentOf(user)
  const chat = await chatWith(user, agent)
  await settled(user, chat)
  expect((await user.json<AppSnapshot>('snapshot')).catalog?.features?.agentDirectDispatch).toBe(true)

  const card = await cardOf(user, agent, projectId)
  expect(card.review.tasks).toMatchObject([
    { project: 'example', goal: '', worktree: true, worktreeSupported: true, returnScope: 'summary-and-evidence' },
  ])
  expect(card.review).toMatchObject({ canRemember: true })
  // Adding to a group belongs to an Agent's turn, and drawing a card starts nothing.
  expect(card.review).not.toHaveProperty('allowAdditions')
  expect(await handoffsOf(user, chat)).toEqual([])

  const before = [...asked]
  const press = pressOf(card, projectId, { acceptance: 'Tests pass' })
  let sessionsWhenAudited: string[] | undefined
  const append = host.host.security.audit.append.bind(host.host.security.audit)
  const spy = vi.spyOn(host.host.security.audit, 'append').mockImplementation(async event => {
    if (event.action === 'handoff.created') sessionsWhenAudited = (await user.json<AppSnapshot>('snapshot')).tasks.map(task => task.id)
    return append(event)
  })
  const response = await send(user, agent, press)
  spy.mockRestore()
  expect(response.status).toBe(201)
  const made = (await response.json()) as Handoff
  expect(made).toMatchObject({
    direct: true,
    autoReturn: true,
    status: 'started',
    requestId: press.requestId,
    sourceSessionId: chat,
    requirements: GOAL,
    acceptance: 'Tests pass',
    materials: [],
  })
  expect(made).not.toHaveProperty('unasked')
  const summary = async () => (await user.json<AppSnapshot>('snapshot')).handoffs?.find(item => item.id === made.id)
  await expect.poll(summary).toMatchObject({ agentDispatched: true, direct: true, targetSessionId: made.targetSessionId })
  // The press named its own project, worktree and profile, and private context stays private.
  const target = await user.json<TaskDetail>(`tasks/${made.targetSessionId}`)
  expect(target.summary).toMatchObject({ workspaceId: projectId, agentPrivate: true })
  expect(target.summary.worktree?.branch).toBeTruthy()
  expect(target.permission?.expectedMode).toBe('ask')

  const records = await audits(host)
  const created = records.findIndex(record => record.action === 'handoff.created')
  expect(records[created]).toMatchObject({
    actor: { deviceId: user.id },
    target: made.id,
    detail: { handoffId: made.id, sourceSessionId: chat, direct: true },
  })
  expect(records[created]!.detail).not.toHaveProperty('unasked')
  expect(JSON.stringify(records[created])).not.toContain(GOAL)
  expect(sessionsWhenAudited).toEqual([chat])

  await expect.poll(async () => (await handoffsOf(user, chat))[0]?.status, { timeout: 20_000 }).toBe('returned')
  await expect
    .poll(async () => (await user.json<TaskDetail>(`tasks/${chat}`)).messages.at(-1)?.text, { timeout: 20_000 })
    .toBe('Noted the result.')
  const turn = (await user.json<TaskDetail>(`tasks/${chat}`)).messages.find(item => item.requestId === resultRequestId(made.id))!
  // The Agent hears of the task for the first time: whose it is, and what was asked.
  expect(turn.text.split('\n')[0]).toContain('用户亲手派给你的任务')
  expect(turn.text).toContain(`\n用户派活时写的任务：\n\`\`\`\n${GOAL}\n\`\`\`\n\n代码会话交回的内容：\n\`\`\`\n`)
  expect(turn.text).toContain('Done; tests pass.')
  expect(turn.personalChatInput).toBe('other')
  // The Agent's chat was asked nothing for the press: only the task itself and the result reached a model.
  const since = asked.slice(before.length)
  expect(since).toHaveLength(2)
  expect(since.filter(text => text.includes(RETURNED))).toHaveLength(1)

  // The task is the Agent's: it may follow up on it, and only a reader of the source learns how it began.
  const phone = await host.enroll({ listener: 'unix', dataScope: 'files', scopes: ['view', 'run'] })
  expect((await phone.json<AppSnapshot>('snapshot')).handoffs?.find(item => item.id === made.id)).toBeUndefined()
}, 60_000)

test('a retry is answered by its receipt, whatever changed since, and one press never starts two tasks', async () => {
  const { user, projectId, host } = await setup()
  const agent = await agentOf(user)
  const chat = await chatWith(user, agent)
  await settled(user, chat)
  const card = await cardOf(user, agent, projectId)
  const press = pressOf(card, projectId, { selection: { ...initialSelection(card.review.tasks), remember: true } })
  const both = await Promise.all([send(user, agent, press), send(user, agent, press)])
  expect(both.map(item => item.status).toSorted()).toEqual([200, 201])
  const [first, second] = (await Promise.all(both.map(item => item.json()))) as [Handoff, Handoff]
  expect(second.id).toBe(first.id)
  // 记住这套执行配置 is an edit of the Agent, which makes the card itself stale: the retry still gets its answer.
  expect((await user.json<CustomAgentDetail>(`custom-agents/${agent.id}`)).agent.dispatchPreferences).toMatchObject({
    mode: 'smart',
    profile: { harnessId: 'standard' },
    worktree: true,
  })
  await patch(user, agent.id, { canDispatchCode: false })
  const again = await send(user, agent, press)
  expect(again.status).toBe(200)
  expect(await again.json()).toMatchObject({ id: first.id, targetSessionId: first.targetSessionId })
  const other = await send(user, agent, { ...press, requirements: 'Something else' })
  expect(other.status).toBe(409)
  expect(await other.json()).toMatchObject({ error: 'request-conflict' })
  expect(await handoffsOf(user, chat)).toHaveLength(1)
  expect((await audits(host)).filter(record => record.action === 'handoff.created')).toHaveLength(1)
  // Another device's request IDs are its own.
  const desk = await host.enroll({ listener: 'unix', dataScope: 'all', scopes: ['view', 'run', 'approve:standard'] })
  expect((await send(desk, agent, press)).status).toBe(403)
  expect(await handoffsOf(user, chat)).toHaveLength(1)
}, 60_000)

/** The Agent's chat as every device reads it, and the sessions that are its own. */
const chatOf = async (user: User, agent: CustomAgent) => {
  const { agentChats, tasks } = await user.json<AppSnapshot>('snapshot')
  return { chat: agentChats?.[agent.id], own: tasks.filter(task => task.agent?.customAgentId === agent.id).map(task => task.id) }
}

test('an Agent nobody has talked with takes a task: the press opens its chat with no turn, and the result comes back there', async () => {
  const { host, user, projectId, asked } = await setup()
  const agent = await agentOf(user)
  // Drawing the card makes no chat.
  const card = await cardOf(user, agent, projectId)
  expect(await chatOf(user, agent)).toEqual({ chat: { state: 'empty' }, own: [] })
  // Neither does a press the Host refuses for anything else.
  for (const [status, change] of [
    [409, { basis: 'b'.repeat(64) }],
    [400, { selection: { ...initialSelection(card.review.tasks), excluded: ['code-0'] } }],
    [422, { acceptance: `Verify sk-proj-${'x'.repeat(40)}` }],
  ] as Array<[number, Partial<PersonDispatch>]>)
    expect((await send(user, agent, pressOf(card, projectId, change))).status).toBe(status)
  expect(await chatOf(user, agent)).toEqual({ chat: { state: 'empty' }, own: [] })

  const append = host.host.security.audit.append.bind(host.host.security.audit)
  let whenAudited: Awaited<ReturnType<typeof chatOf>> | undefined
  const spy = vi.spyOn(host.host.security.audit, 'append').mockImplementation(async event => {
    if (event.action === 'handoff.created') whenAudited = await chatOf(user, agent)
    return append(event)
  })
  const response = await send(user, agent, pressOf(card, projectId))
  spy.mockRestore()
  expect(response.status).toBe(201)
  const made = (await response.json()) as Handoff
  const { chat, own } = await chatOf(user, agent)
  expect(made).toMatchObject({ direct: true, autoReturn: true, status: 'started', sourceSessionId: own[0] })
  expect(chat).toMatchObject({ state: 'ready', sessionId: made.sourceSessionId })
  expect(own).toHaveLength(1)
  // The chat stands before the task is on record, and the task after it.
  expect(whenAudited).toMatchObject({ chat: { state: 'ready', sessionId: made.sourceSessionId }, own })
  expect((await audits(host)).filter(record => record.action === 'handoff.created')).toHaveLength(1)

  // It opens on the person's own words, and the Agent says nothing until the result is there.
  await expect.poll(async () => (await handoffsOf(user, own[0]!))[0]?.status, { timeout: 20_000 }).toBe('returned')
  await expect
    .poll(async () => (await user.json<TaskDetail>(`tasks/${own[0]}`)).messages.at(-1)?.text, { timeout: 20_000 })
    .toBe('Noted the result.')
  const { messages } = await user.json<TaskDetail>(`tasks/${own[0]}`)
  expect(messages.map(item => item.role)).toEqual(['user', 'user', 'assistant'])
  expect(messages[0]!.text).toBe(GOAL)
  expect(messages[1]!.requestId).toBe(resultRequestId(made.id))
  // Two turns in all: the task's own, and the Agent's first, which is told that the task was not its to start.
  expect(asked).toHaveLength(2)
  const first = asked.find(text => text.includes(RETURNED))!
  expect(first.startsWith(`用户已把下面的任务直接派给代码会话，结果会交回这段对话，你不用开始它：\n${GOAL}\n\n`)).toBe(true)
  // From now on it is an ordinary chat.
  expect((await send(user, agent, pressOf(await cardOf(user, agent, projectId), projectId))).status).toBe(201)
  expect((await chatOf(user, agent)).own).toEqual(own)
}, 60_000)

/** The press is refused at the last step, once the Agent's chat is already there. */
async function refusedAfterChat(host: TestHost, user: User, agent: CustomAgent, press: PersonDispatch) {
  const append = host.host.security.audit.append.bind(host.host.security.audit)
  const spy = vi
    .spyOn(host.host.security.audit, 'append')
    .mockImplementation(event =>
      event.action === 'handoff.created' ? Promise.reject(new AppError(503, 'audit-unavailable', '审计不可用')) : append(event),
    )
  expect((await send(user, agent, press)).status).toBe(503)
  spy.mockRestore()
  const { chat, own } = await chatOf(user, agent)
  expect(chat).toMatchObject({ state: 'ready', sessionId: own[0] })
  expect(own).toHaveLength(1)
  expect(await handoffsOf(user, own[0]!)).toEqual([])
  return own[0]!
}
const say = async (user: User, chat: string, prompt: string) => {
  expect((await user.request(`tasks/${chat}/prompt`, { method: 'POST', body: { requestId: randomUUID(), prompt } })).status).toBeLessThan(
    300,
  )
  await settled(user, chat)
}
const NOT_STARTED = `用户先前想把下面的任务直接派给代码会话，但没有派成，还没有人开始做：\n${GOAL}\n\n`

test('however often its first press is sent, an Agent gets one chat and one task', async () => {
  const { host, user, projectId, asked } = await setup()
  const agent = await agentOf(user)
  const press = pressOf(await cardOf(user, agent, projectId), projectId)
  // The chat was made, and the task then refused: the same press goes on in that chat, with the words it opened on.
  const chat = await refusedAfterChat(host, user, agent, press)
  const reworded = await send(user, agent, { ...press, requirements: 'Something else' })
  expect(reworded.status).toBe(409)
  expect(await reworded.json()).toMatchObject({ error: 'request-conflict' })
  expect(await handoffsOf(user, chat)).toEqual([])
  const both = await Promise.all([send(user, agent, press), send(user, agent, press)])
  expect(both.map(item => item.status).toSorted()).toEqual([200, 201])
  const [first, second] = (await Promise.all(both.map(item => item.json()))) as [Handoff, Handoff]
  expect(second.id).toBe(first.id)
  expect(first).toMatchObject({ sourceSessionId: chat, requirements: GOAL })
  expect((await chatOf(user, agent)).own).toEqual([chat])
  expect(await handoffsOf(user, chat)).toHaveLength(1)
  // By its first turn the task is on record, so the Agent is told that it went out.
  await expect.poll(() => asked.find(text => text.includes(RETURNED)), { timeout: 20_000 }).toBeTruthy()
  expect(asked.find(text => text.includes(RETURNED))).toMatch(/^用户已把下面的任务直接派给代码会话，结果会交回这段对话/u)

  // Two devices' first presses at once: one chat, whichever made it, and never a second one.
  const other = await agentOf(user, { name: 'Another' })
  const desk = await host.enroll({ listener: 'unix', dataScope: 'all', scopes: ['view', 'run'] })
  const presses = await Promise.all(
    [user, desk].map(async device => ({ device, body: pressOf(await cardOf(device, other, projectId), projectId) })),
  )
  const answers = await Promise.all(presses.map(({ device, body }) => send(device, other, body)))
  expect(answers.map(item => item.status)).toContain(201)
  for (const answer of answers.filter(item => item.status !== 201)) expect(answer.status).toBe(409)
  expect((await chatOf(user, other)).own).toHaveLength(1)
}, 60_000)

test('a first press that was refused is a task nobody started, until its words are pressed again', async () => {
  const { host, user, projectId, asked } = await setup()
  const agent = await agentOf(user)
  const chat = await refusedAfterChat(host, user, agent, pressOf(await cardOf(user, agent, projectId), projectId))
  const left = await user.json<TaskDetail>(`tasks/${chat}`)
  expect(left.messages.map(item => item.text)).toEqual([GOAL])
  // No turn stands behind the words, on either record of one: by that the page can say that nobody has read them.
  expect(left.summary).toMatchObject({ mode: 'agent', status: 'idle' })
  expect([left.summary.runId, left.messages[0]!.turnId]).toEqual([undefined, undefined])
  await say(user, chat, 'Where is it?')
  expect((await user.json<TaskDetail>(`tasks/${chat}`)).messages.find(item => item.text === 'Where is it?')!.turnId).toBeDefined()
  expect(asked).toEqual([`${NOT_STARTED}Where is it?`])
  // Said once: from then on it is in the conversation.
  await say(user, chat, 'And now?')
  expect(asked.at(-1)).toBe('And now?')

  // The page sends a refused press again as a new request: the same words went out after all.
  const other = await agentOf(user, { name: 'Another' })
  const next = await refusedAfterChat(host, user, other, pressOf(await cardOf(user, other, projectId), projectId))
  expect((await send(user, other, pressOf(await cardOf(user, other, projectId), projectId))).status).toBe(201)
  expect((await chatOf(user, other)).own).toEqual([next])
  await expect.poll(() => asked.find(text => text.includes(RETURNED)), { timeout: 20_000 }).toBeTruthy()
  expect(asked.find(text => text.includes(RETURNED))).toMatch(/^用户已把下面的任务直接派给代码会话，结果会交回这段对话/u)
}, 60_000)

test('the first turn is told no more of the task than is on record: kept there, or not known to have begun', async () => {
  const { host, user, projectId, asked } = await setup()
  const agent = await agentOf(user)
  const card = await cardOf(user, agent, projectId)
  const selection = choose(card.review, task => (task.returnScope = 'none'))
  const kept = await send(user, agent, pressOf(card, projectId, { selection }))
  expect(kept.status).toBe(201)
  await say(user, ((await kept.json()) as Handoff).sourceSessionId, 'Hello')
  expect(asked.find(text => text.endsWith('Hello'))).toBe(
    `用户已把下面的任务直接派给代码会话，你不用开始它，结果也不会自动交回这段对话：\n${GOAL}\n\nHello`,
  )

  // The person writes in the new chat while the press is still being recorded.
  const other = await agentOf(user, { name: 'Another' })
  const press = pressOf(await cardOf(user, other, projectId), projectId)
  const append = host.host.security.audit.append.bind(host.host.security.audit)
  let go = () => {}
  const held = new Promise<void>(resolve => (go = resolve))
  let arrived = () => {}
  const reached = new Promise<void>(resolve => (arrived = resolve))
  const spy = vi.spyOn(host.host.security.audit, 'append').mockImplementation(async event => {
    if (event.action === 'handoff.created') {
      arrived()
      await held
    }
    return append(event)
  })
  const answer = send(user, other, press)
  await reached
  await say(user, (await chatOf(user, other)).own[0]!, 'Hi')
  expect(asked.find(text => text.endsWith('Hi'))).toBe(
    `用户想把下面的任务直接派给代码会话，是否已经开始还没有确认，先不要自己开始它：\n${GOAL}\n\nHi`,
  )
  go()
  expect((await answer).status).toBe(201)
  spy.mockRestore()
}, 60_000)

test('a first press whose chat was still unconfirmed when the Host stopped finds that chat again, and only that press does', async () => {
  const { host, user, projectId, options } = await setup()
  const agent = await agentOf(user)
  const press = pressOf(await cardOf(user, agent, projectId), projectId)
  const append = host.host.security.audit.append.bind(host.host.security.audit)
  vi.spyOn(host.host.security.audit, 'append').mockImplementation(event =>
    event.action === 'handoff.created' ? Promise.reject(new AppError(503, 'audit-unavailable', '审计不可用')) : append(event),
  )
  expect((await send(user, agent, press)).status).toBe(503)
  const made = (await chatOf(user, agent)).own
  expect(made).toHaveLength(1)
  await host.close()
  const journal = join(options.dataDir, 'agents', 'custom.json')
  const stored = JSON.parse(await readFile(journal, 'utf8')) as { chats: Record<string, { state: string; sessionId?: string }> }
  stored.chats[agent.id]!.state = 'starting'
  delete stored.chats[agent.id]!.sessionId
  await writeFile(journal, JSON.stringify(stored))

  const again = await startTestHost(options)
  cleanups.push(() => again.close())
  const request = (path: string, body?: unknown) =>
    again.raw('unix', `api/${path}`, {
      method: body ? 'POST' : 'GET',
      headers: { authorization: `Latch-Device ${user.credential}` },
      ...(body ? { body } : {}),
    })
  const chat = async () => ((await (await request('snapshot')).json()) as AppSnapshot).agentChats?.[agent.id]
  expect(await chat()).toEqual({ state: 'starting' })
  const other = await request(dispatchPath(agent), { ...press, requestId: randomUUID() })
  expect(other.status).toBe(409)
  expect(await other.json()).toMatchObject({ error: 'agent-chat-starting' })
  const found = await request(dispatchPath(agent), press)
  expect(found.status).toBe(201)
  expect(await found.json()).toMatchObject({ requestId: press.requestId, sourceSessionId: made[0], status: 'started' })
  expect(await chat()).toMatchObject({ state: 'ready', sessionId: made[0] })
}, 60_000)

test('an external Harness holds the first press in its chat too, and a chat to carry over waits for a message', async () => {
  const { user, projectId, options } = await setup()
  const harnessId = 'press-acp'
  const log = join(options.dataDir, '..', 'acp.log')
  await user.confirmedJson('agents', {
    body: { id: harnessId, name: 'Press', command: process.execPath, args: [FAKE_ACP_AGENT], env: { FAKE_ACP_LOG: log } },
  })
  const agent = await agentOf(user, { harnessId })
  const response = await send(user, agent, pressOf(await cardOf(user, agent, projectId), projectId))
  expect(response.status).toBe(201)
  const { sourceSessionId } = (await response.json()) as Handoff
  expect((await chatOf(user, agent)).own).toEqual([sourceSessionId])
  expect((await user.json<TaskDetail>(`tasks/${sourceSessionId}`)).messages[0]).toMatchObject({ role: 'user', text: GOAL })
  await expect
    .poll(async () => (await user.json<TaskDetail>(`tasks/${sourceSessionId}`)).messages.filter(item => item.role === 'user').length, {
      timeout: 20_000,
    })
    .toBe(2)
  // The Agent's own first turn is told so too; the task's prompt went to the built-in Harness.
  await expect
    .poll(async () => readFile(log, 'utf8').catch(() => ''), { timeout: 20_000 })
    .toContain(`用户已把下面的任务直接派给代码会话，结果会交回这段对话，你不用开始它：\\n${GOAL}`)

  // After a change of Harness the next message brings the recent words along, which a press has no turn to give.
  const moved = await agentOf(user, { name: 'Moved' })
  await settled(user, await chatWith(user, moved))
  await patch(user, moved.id, { harnessId, switchHarness: true })
  expect((await chatOf(user, moved)).chat).toMatchObject({ state: 'empty', carryContextFrom: expect.any(String) })
  const waits = await user.request(`${dispatchPath(moved)}?projectId=${projectId}`)
  expect(waits.status).toBe(403)
  expect(await waits.json()).toMatchObject({ error: 'agent-dispatch-chat' })
}, 60_000)

test('every level starts on the press, which is no answer to what the Agent proposes later', async () => {
  const { user, projectId } = await setup()
  const agent = await agentOf(user)
  const chat = await chatWith(user, agent)
  await settled(user, chat)
  let count = 0
  for (const mode of ['always', 'defaults', 'smart'] satisfies DispatchPreferences['mode'][]) {
    await patch(user, agent.id, { dispatchPreferences: { mode } })
    const card = await cardOf(user, agent, projectId)
    const response = await send(user, agent, pressOf(card, projectId))
    expect(response.status).toBe(201)
    const made = (await response.json()) as Handoff
    expect(made.direct).toBe(true)
    expect(made).not.toHaveProperty('unasked')
    expect((await user.json<TaskDetail>(`tasks/${chat}`)).questions ?? []).toEqual([])
    expect(await handoffsOf(user, chat)).toHaveLength(++count)
    await settled(user, made.targetSessionId!)
  }
  await expect.poll(async () => (await handoffsOf(user, chat)).every(item => item.status === 'returned'), { timeout: 20_000 }).toBe(true)
  await expect
    .poll(
      async () =>
        (await user.json<AppSnapshot>('snapshot')).handoffs
          ?.filter(item => item.sourceSessionId === chat)
          .every(item => item.agentDelivery?.state === 'sent'),
      { timeout: 20_000 },
    )
    .toBe(true)
  await settled(user, chat)
  // 熟活直接做, with the very configuration just pressed: the Agent still has to show its card once.
  await user.json(`tasks/${chat}/prompt`, { method: 'POST', body: { requestId: randomUUID(), prompt: PROPOSE } })
  await expect.poll(async () => (await user.json<TaskDetail>(`tasks/${chat}`)).questions?.length, { timeout: 20_000 }).toBe(1)
  const question = (await user.json<TaskDetail>(`tasks/${chat}`)).questions![0]!
  expect(question.dispatch?.tasks[0]).toMatchObject({ goal: GOAL, project: 'example' })
  await user.json(`tasks/${chat}/questions/${question.id}/answer`, {
    method: 'POST',
    body: { requestId: randomUUID(), answers: [{ questionId: 'dispatch', optionIds: ['cancel'] }] } satisfies QuestionSubmission,
  })
  await settled(user, chat)
  expect(await handoffsOf(user, chat)).toHaveLength(count)
}, 90_000)

test('a press needs what a message in this chat needs, and an edit permission needs its own scope', async () => {
  const { host, user, projectId } = await setup()
  const agent = await agentOf(user)
  const chat = await chatWith(user, agent)
  await settled(user, chat)
  const card = await cardOf(user, agent, projectId)
  const refused = async (device: User, body: unknown = pressOf(card, projectId)) => {
    const response = await send(device, agent, body)
    return { status: response.status, ...((await response.json()) as { error: string; required?: string }) }
  }
  const viewer = await host.enroll({ listener: 'unix', dataScope: 'all', scopes: ['view'] })
  expect(await refused(viewer)).toMatchObject({ status: 403, error: 'scope-required', required: 'run' })
  expect((await viewer.request(`${dispatchPath(agent)}?projectId=${projectId}`)).status).toBe(403)
  const narrow = await host.enroll({ listener: 'unix', dataScope: 'files', scopes: ['view', 'run', 'approve:standard'] })
  expect(await refused(narrow)).toMatchObject({ status: 403, error: 'agent-scope-required' })
  expect((await narrow.request(`${dispatchPath(agent)}?projectId=${projectId}`)).status).toBe(403)

  // 允许常规编辑 is not offered to a device that cannot approve one, and naming it anyway starts nothing.
  const runner = await host.enroll({ listener: 'unix', dataScope: 'all', scopes: ['view', 'run'] })
  const own = await cardOf(runner, agent, projectId)
  const permissions = (review: DispatchReview) =>
    review.catalog.harnesses.find(item => item.id === 'standard')!.permissions.map(item => item.id)
  expect(permissions(card.review)).toContain('rule')
  expect(permissions(own.review)).not.toContain('rule')
  const edits = (from: PersonDispatchCard) =>
    pressOf(from, projectId, { selection: choose(from.review, task => (task.roles[0]!.profile.permission = 'rule')) })
  expect(await refused(runner, edits(own))).toMatchObject({ status: 403, error: 'scope-required', required: 'approve:standard' })
  // A card drawn for another device was drawn from its scopes.
  expect(await refused(runner)).toMatchObject({ status: 409, error: 'dispatch-stale' })
  expect(await handoffsOf(user, chat)).toEqual([])
  expect((await send(runner, agent, pressOf(own, projectId))).status).toBe(201)

  const allowed = await send(user, agent, edits(card))
  expect(allowed.status).toBe(201)
  const { targetSessionId } = (await allowed.json()) as Handoff
  expect((await user.json<TaskDetail>(`tasks/${targetSessionId}`)).permission?.expectedMode).toBe('rule')

  // The chat itself now runs at a level this device could not send a message at.
  await expect.poll(async () => (await handoffsOf(user, chat)).every(item => item.status === 'returned'), { timeout: 20_000 }).toBe(true)
  await settled(user, chat)
  const { config } = await user.json<TaskDetail>(`tasks/${chat}`)
  const mode = config!.find(option => option.category === 'mode')!.id
  const level = (value: string) => user.json(`tasks/${chat}/config`, { method: 'POST', body: { configId: mode, value } })
  await level('rule')
  expect(await refused(runner, pressOf(await cardOf(user, agent, projectId), projectId))).toMatchObject({
    status: 403,
    error: 'scope-required',
  })
  // 只看不改 hands out no work, whoever presses.
  await level('plan')
  expect(await refused(user)).toMatchObject({ status: 403, error: 'agent-dispatch-mode' })
}, 90_000)

test('nothing starts for an Agent that may not dispatch, is not free for a first chat, works elsewhere or lost its project', async () => {
  const { host, user, projectId } = await setup()
  const refused = async (agent: CustomAgent, project = projectId, body?: unknown) => {
    const read = await user.request(`${dispatchPath(agent)}?projectId=${project}`)
    const wrote = await send(
      user,
      agent,
      body ?? {
        requestId: randomUUID(),
        projectId: project,
        requirements: GOAL,
        basis: 'a'.repeat(64),
        selection: {
          tasks: [{ id: 'code-0', worktree: false, returnScope: 'none', roles: [{ id: 'worker', profile: { harnessId: 'standard' } }] }],
        },
      },
    )
    const reasons = [await read.json(), await wrote.json()] as Array<{ error: string }>
    expect(read.status).toBe(wrote.status)
    expect(reasons[0]!.error).toBe(reasons[1]!.error)
    return { status: wrote.status, error: reasons[1]!.error }
  }
  const quiet = await agentOf(user, { canDispatchCode: false })
  await settled(user, await chatWith(user, quiet))
  expect(await refused(quiet)).toEqual({ status: 403, error: 'agent-dispatch-off' })

  // Its first chat would only read, or runs at a level this device could not send a message at: none is made.
  const reader = await agentOf(user, { name: 'Reader', engineOptions: { mode: 'plan' } })
  expect(await refused(reader)).toEqual({ status: 403, error: 'agent-dispatch-mode' })
  const editor = await agentOf(user, { name: 'Editor', engineOptions: { mode: 'rule' } })
  const runner = await host.enroll({ listener: 'unix', dataScope: 'all', scopes: ['view', 'run'] })
  const denied = await runner.request(`${dispatchPath(editor)}?projectId=${projectId}`)
  expect(denied.status).toBe(403)
  expect(await denied.json()).toMatchObject({ error: 'scope-required', required: 'approve:standard' })
  const chats = async () => (await user.json<AppSnapshot>('snapshot')).agentChats
  expect(await chats()).toMatchObject({ [reader.id]: { state: 'empty' }, [editor.id]: { state: 'empty' } })

  const fresh = await agentOf(user)
  const chat = await chatWith(user, fresh)
  await settled(user, chat)
  expect(await refused(fresh, 'no-such-project')).toEqual({ status: 400, error: 'workspace-unavailable' })

  // Switched off after the card was drawn: the press is refused, not started on what the card once said.
  const card = await cardOf(user, fresh, projectId)
  await patch(user, fresh.id, { canDispatchCode: false })
  expect(await refused(fresh)).toEqual({ status: 403, error: 'agent-dispatch-off' })
  await patch(user, fresh.id, { canDispatchCode: true })
  const stale = await send(user, fresh, pressOf(card, projectId))
  expect(stale.status).toBe(409)
  expect(await stale.json()).toMatchObject({ error: 'dispatch-stale' })

  const away = await agentOf(user, { name: 'Elsewhere' })
  await settled(user, await chatWith(user, away))
  await patch(user, away.id, { workComputer: { hostId: 'a'.repeat(52), agentId: `agt_${randomUUID()}` } })
  expect((await refused(away)).status).toBe(409)
  const gone = await user.request(`custom-agents/agt_${randomUUID()}/dispatch?projectId=${projectId}`)
  expect(gone.status).toBe(404)
  expect((await user.json<AppSnapshot>('snapshot')).handoffs ?? []).toEqual([])
  expect((await audits(host)).filter(record => record.action === 'handoff.created')).toEqual([])
}, 60_000)

test('without its audit nothing is kept and nothing starts', async () => {
  const { host, user, projectId } = await setup()
  const agent = await agentOf(user)
  const chat = await chatWith(user, agent)
  await settled(user, chat)
  const press = pressOf(await cardOf(user, agent, projectId), projectId)
  const append = host.host.security.audit.append.bind(host.host.security.audit)
  const spy = vi
    .spyOn(host.host.security.audit, 'append')
    .mockImplementation(event =>
      event.action === 'handoff.created' ? Promise.reject(new AppError(503, 'audit-unavailable', '审计不可用')) : append(event),
    )
  const failed = await send(user, agent, press)
  expect(failed.status).toBe(503)
  expect(await failed.json()).toMatchObject({ error: 'audit-unavailable' })
  spy.mockRestore()
  expect(await handoffsOf(user, chat)).toEqual([])
  expect((await user.json<AppSnapshot>('snapshot')).tasks.map(task => task.id)).toEqual([chat])
  // A definite refusal: the same press may be sent again as it is.
  expect((await send(user, agent, press)).status).toBe(201)
}, 60_000)

test('记住这套执行配置 waits for the task to be on record, so a press that was refused can be sent again as it is', async () => {
  const { host, user, projectId } = await setup()
  const agent = await agentOf(user)
  const chat = await chatWith(user, agent)
  await settled(user, chat)
  const current = async () => (await user.json<CustomAgentDetail>(`custom-agents/${agent.id}`)).agent
  const before = await current()
  const card = await cardOf(user, agent, projectId)
  const remembering = () =>
    pressOf(card, projectId, { selection: { ...choose(card.review, task => (task.returnScope = 'summary')), remember: true } })
  const press = remembering()
  const append = host.host.security.audit.append.bind(host.host.security.audit)
  const failing = (action: string) =>
    vi
      .spyOn(host.host.security.audit, 'append')
      .mockImplementation(event =>
        event.action === action ? Promise.reject(new AppError(503, 'audit-unavailable', '审计不可用')) : append(event),
      )
  const refused = failing('handoff.created')
  expect((await send(user, agent, press)).status).toBe(503)
  refused.mockRestore()
  expect(await current()).toEqual(before)
  expect(await handoffsOf(user, chat)).toEqual([])

  const first = await send(user, agent, press)
  expect(first.status).toBe(201)
  const made = (await first.json()) as Handoff
  const saved = await current()
  expect(saved.revision).toBe(before.revision + 1)
  expect(saved.dispatchPreferences).toMatchObject({ mode: 'smart', profile: { harnessId: 'standard' }, returnScope: 'summary' })
  const again = await send(user, agent, press)
  expect(again.status).toBe(200)
  expect(await again.json()).toMatchObject({ id: made.id, targetSessionId: made.targetSessionId })
  expect((await current()).revision).toBe(saved.revision)
  expect(await handoffsOf(user, chat)).toHaveLength(1)
  // On record in that order, each once.
  const actions = (await audits(host)).filter(record => ['handoff.created', 'agent.changed'].includes(record.action))
  expect(actions.slice(-2).map(record => record.action)).toEqual(['handoff.created', 'agent.changed'])

  // The edit has its own audit: without it the configuration is not kept, and the task that is under way still answers.
  await patch(user, agent.id, { dispatchPreferences: null })
  const plain = await current()
  const next = await cardOf(user, agent, projectId)
  const unkept = failing('agent.changed')
  const started = await send(user, agent, { ...remembering(), basis: next.basis })
  unkept.mockRestore()
  expect(started.status).toBe(201)
  expect(await current()).toEqual(plain)
  expect(await handoffsOf(user, chat)).toHaveLength(2)
}, 60_000)

test('a press on a card whose choices have changed since starts nothing, though every ID on it still stands', async () => {
  const { user, projectId, provider } = await setup()
  const agent = await agentOf(user)
  const chat = await chatWith(user, agent)
  await settled(user, chat)
  const card = await cardOf(user, agent, projectId)
  expect((await cardOf(user, agent, projectId)).basis).toBe(card.basis)
  const ids = (from: PersonDispatchCard) => from.review.catalog.harnesses.map(item => [item.id, item.models.map(model => model.id)])
  Object.assign(provider, { name: 'Another service' })
  const press = pressOf(card, projectId)
  const stale = await send(user, agent, press)
  expect(stale.status).toBe(409)
  expect(await stale.json()).toMatchObject({ error: 'dispatch-stale' })
  expect(await handoffsOf(user, chat)).toEqual([])
  // Read again, the card says so, and the same choices start on it.
  const fresh = await cardOf(user, agent, projectId)
  expect(ids(fresh)).toEqual(ids(card))
  expect(JSON.stringify(fresh.review.catalog)).toContain('Another service')
  expect((await send(user, agent, { ...press, basis: fresh.basis })).status).toBe(201)
}, 60_000)

test('a press while the Agent replies leaves the reply alone, and the result waits for it to end', async () => {
  const { user, projectId, asked, release } = await setup()
  const agent = await agentOf(user)
  const chat = await chatWith(user, agent)
  await settled(user, chat)
  await user.json(`tasks/${chat}/prompt`, { method: 'POST', body: { requestId: randomUUID(), prompt: HOLD } })
  await expect.poll(() => asked.includes(HOLD)).toBe(true)
  const running = (await user.json<TaskDetail>(`tasks/${chat}`)).summary
  expect(running.status).toBe('running')
  const response = await send(user, agent, pressOf(await cardOf(user, agent, projectId), projectId))
  expect(response.status).toBe(201)
  const made = (await response.json()) as Handoff
  await expect.poll(async () => (await handoffsOf(user, chat))[0]?.status, { timeout: 20_000 }).toBe('returned')
  await new Promise(resolve => setTimeout(resolve, 2_500))
  const during = await user.json<TaskDetail>(`tasks/${chat}`)
  expect(during.summary).toMatchObject({ status: 'running', runId: running.runId })
  expect(during.messages.some(message => message.requestId === resultRequestId(made.id))).toBe(false)
  release()
  await expect
    .poll(async () => (await user.json<TaskDetail>(`tasks/${chat}`)).messages.some(message => message.text === 'Noted the result.'), {
      timeout: 20_000,
    })
    .toBe(true)
  const after = await user.json<TaskDetail>(`tasks/${chat}`)
  expect(after.messages.find(message => message.role === 'assistant' && message.text.startsWith('Working'))?.text).toBe('Working done.')
}, 60_000)

test('the press takes one task and the choices the card offers, and nothing the tool could ask beside them', async () => {
  const { user, projectId } = await setup()
  const agent = await agentOf(user)
  const chat = await chatWith(user, agent)
  await settled(user, chat)
  const card = await cardOf(user, agent, projectId)
  const press = pressOf(card, projectId)
  expect(personDispatchInput.safeParse(press).success).toBe(true)
  for (const extra of [
    { additionalTasks: [{ projectId, requirements: 'Another' }] },
    { consultations: [{ agentId: agent.id, question: 'Why?' }] },
    { appendTo: randomUUID() },
    { workItemId: `itm_${'a'.repeat(22)}` },
    { harnessId: 'standard' },
    { direct: false },
  ]) {
    expect(personDispatchInput.safeParse({ ...press, ...extra }).success).toBe(false)
    expect((await send(user, agent, { ...press, ...extra })).status).toBe(400)
  }
  const { selection } = press
  for (const [status, change] of [
    [400, { requirements: '  ' }],
    [400, { requirements: 'x'.repeat(8_193) }],
    [400, { basis: 'stale' }],
    [409, { basis: 'b'.repeat(64) }],
    [422, { acceptance: `Verify sk-proj-${'x'.repeat(40)}` }],
    [400, { selection: { ...selection, allowAdditions: true } }],
    [400, { selection: { ...selection, excluded: ['code-0'] } }],
    [400, { selection: { ...selection, consulted: [agent.id] } }],
    [400, { selection: { tasks: [...selection.tasks, ...selection.tasks] } }],
    [400, { selection: choose(card.review, task => (task.roles[0]!.goal = 'Do something else')) }],
    [409, { selection: choose(card.review, task => (task.roles[0]!.profile.modelId = 'not-offered')) }],
  ] as Array<[number, Partial<PersonDispatch>]>) {
    const response = await send(user, agent, { ...press, requestId: randomUUID(), ...change })
    expect([response.status, change]).toEqual([status, change])
  }
  expect(await handoffsOf(user, chat)).toEqual([])
}, 60_000)
