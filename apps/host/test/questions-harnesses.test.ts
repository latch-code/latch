import { randomUUID } from 'node:crypto'
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, test, vi } from 'vitest'
import type { CustomAgent, TaskDetail } from '@latch-code/protocol'
import { FAKE_CODEX_APP_SERVER, FAKE_PI_AGENT, installFakeGh } from '@latch-code/testkit'
import { ConsultationTurns } from '../src/agent-consultations.ts'
import { startTestHost } from './helpers/host.ts'

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})
const SLOW = { timeout: 15_000 }

/** A Host whose `codex` is the fake app server, with the Mac and a phone that may run, and a session asked `prompt`. */
async function codexAsked(prompt: string, withGitHub = false) {
  const root = await mkdtemp(join(tmpdir(), 'latch-codex-questions-'))
  cleanups.push(() => rm(root, { recursive: true, force: true }))
  const bin = join(root, 'bin'),
    command = join(bin, 'codex')
  await mkdir(bin)
  await writeFile(command, `#!/bin/sh\nexec '${process.execPath}' '${FAKE_CODEX_APP_SERVER}' "$@"\n`)
  await chmod(command, 0o755)
  const gh = withGitHub ? await installFakeGh(join(root, 'gh'), { login: 'octocat' }) : undefined
  const host = await startTestHost({
    dataDir: join(root, 'data'),
    workspaceRoot: join(root, 'default'),
    ...(gh ? { githubCli: { shell: gh.shell, hostEnv: { HOME: root, PATH: '/usr/bin:/bin', TMPDIR: root } } } : {}),
    commandDirectories: () => [bin],
    loginPrograms: (name: string) => (name === 'codex' ? command : undefined),
    detectPreset: (preset: { id: string }) => (preset.id === 'codex' ? { found: true, path: command } : { found: false }),
  })
  cleanups.push(() => host.close())
  const owner = await host.enroll({ listener: 'unix' })
  const phone = await host.enroll({ scopes: ['view', 'run'] })
  const viewer = await host.enroll({ scopes: ['view'] })
  await owner.confirmedJson('agents', {
    body: {
      id: 'codex',
      presetId: 'codex',
      name: 'Codex',
      command: 'codex',
      args: [],
      env: { FAKE_CODEX_STATE: join(root, 'threads.json') },
    },
  })
  const agent = gh
    ? await owner.json<CustomAgent>('custom-agents', {
        method: 'POST',
        body: { name: 'Reviewer', requestId: randomUUID(), harnessId: 'codex', mode: 'agent', skills: [], canUseGitHub: true },
      })
    : undefined
  if (agent) expect(await owner.json('github/status')).toMatchObject({ gh: 'ready' })
  const created = await owner.confirmed('tasks', {
    method: 'POST',
    body: {
      prompt,
      requestId: randomUUID(),
      ...(agent ? { customAgentId: agent.id } : { harnessId: 'codex', mode: 'agent', workspaceId: 'default' }),
    },
  })
  expect(created.status).toBe(201)
  const { sessionId } = (await created.json()) as { sessionId: string }
  const detail = () => owner.json<TaskDetail>(`tasks/${sessionId}`)
  const reply = async () => {
    await expect.poll(async () => (await detail()).summary.status, SLOW).toBe('idle')
    return (await detail()).messages.filter(message => message.role === 'assistant').at(-1)?.text ?? ''
  }
  return { owner, phone, viewer, sessionId, detail, reply }
}

test("puts Codex's request_user_input on the question card, answered from a phone, the stale second answer refused", async () => {
  const { owner, phone, viewer, sessionId, detail, reply } = await codexAsked('ask-user')
  await expect.poll(async () => (await detail()).questions?.length, SLOW).toBe(1)
  const question = (await detail()).questions![0]!
  expect(question.questions).toEqual([
    {
      id: 'q0',
      label: 'Colour：Which colour?',
      multiple: false,
      options: [
        { id: 'o0', label: 'Red', description: 'Warm' },
        { id: 'o1', label: 'Blue', description: 'Cool' },
      ],
    },
    { id: 'q1', label: 'Name：What is it called?', multiple: false, options: [] },
  ])
  // It waits on the person, on the board too, and it is still there when read again (a reload, another device).
  expect((await detail()).summary.board).toMatchObject({ group: 'attention', reason: 'question' })
  expect((await phone.json<TaskDetail>(`tasks/${sessionId}`)).questions?.[0]?.id).toBe(question.id)
  const path = `tasks/${sessionId}/questions/${question.id}/answer`
  const body = (requestId: string, name: string) => ({
    requestId,
    answers: [
      { questionId: 'q0', optionIds: ['o1'] },
      { questionId: 'q1', optionIds: [], other: name },
    ],
  })
  // A device that may only watch cannot answer.
  expect((await viewer.request(path, { method: 'POST', body: body(randomUUID(), 'Nope') })).status).toBe(403)
  const first = randomUUID()
  expect(await phone.json(path, { method: 'POST', body: body(first, 'Bob') })).toMatchObject({ answered: true, requestId: first })
  // The Mac still showed the card: its answer comes too late and is refused for certain, not taken as a second one.
  const late = await owner.request(path, { method: 'POST', body: body(randomUUID(), 'Alice') })
  expect(late.status).toBe(409)
  expect(['question-answered', 'question-closed', 'question-not-found']).toContain(((await late.json()) as { error: string }).error)
  // The phone's retry of its own answer gets its receipt again.
  expect(await phone.json(path, { method: 'POST', body: body(first, 'Bob') })).toMatchObject({ answered: true, requestId: first })
  expect(await reply()).toBe(`answers: ${JSON.stringify({ colour: { answers: ['Blue'] }, name: { answers: ['Bob'] } })}`)
})

test('Codex nonblocking input keeps the run active, enforces options and can be declined independently', async () => {
  const { phone, sessionId, detail, reply } = await codexAsked('ask-user nonblocking choices-only')
  await expect.poll(async () => (await detail()).questions?.length, SLOW).toBe(1)
  const current = await detail()
  const question = current.questions![0]
  expect(question).toMatchObject({ nonBlocking: true, canDecline: true })
  expect(question.questions[0]).toMatchObject({ input: 'options' })
  expect(current.summary.status).toBe('running')
  expect(current.summary.pendingQuestions).toBe(0)
  expect(current.summary.board?.reason).not.toBe('question')
  const path = `tasks/${sessionId}/questions/${question.id}/answer`
  const invalid = await phone.request(path, {
    method: 'POST',
    body: {
      requestId: randomUUID(),
      answers: [
        { questionId: 'q0', optionIds: [], other: 'Orange' },
        { questionId: 'q1', optionIds: [], other: 'Test' },
      ],
    },
  })
  expect(invalid.status).toBe(400)
  const body = { requestId: randomUUID(), answers: [], decline: true }
  const receipt = await phone.json(path, { method: 'POST', body })
  expect(receipt).toMatchObject({ answered: true })
  expect(await reply()).toBe('answers: {}')
  expect(await phone.json(path, { method: 'POST', body })).toEqual(receipt)
  expect(JSON.parse((await detail()).messages.find(row => row.toolName === 'ask_user')!.tool!.output!)).toMatchObject({
    declined: true,
    answers: [],
  })
})

test('never asks a Codex question marked secret through Latch: Codex gets no answers and the session says why', async () => {
  const { detail, reply } = await codexAsked('ask-user secret')
  expect(await reply()).toBe('answers: {}')
  expect((await detail()).questions ?? []).toEqual([])
  expect(JSON.stringify((await detail()).messages)).toContain('Latch 不代收这类回答')
})

test.each(['secret', 'write-only'])('never writes a %s question into the session, even in a request Latch cannot read', async mark => {
  const { detail, reply } = await codexAsked(`ask-user ${mark} many`)
  expect(await reply()).toBe('answers: {}')
  const written = JSON.stringify((await detail()).messages)
  expect(written).toContain('Latch 不代收这类回答')
  expect(written).not.toContain('SECRET-QUESTION-TEXT')
})

test("puts a pi extension's select and input on the question card, and pi gets the chosen option and the words back", async () => {
  const host = await startTestHost()
  cleanups.push(() => host.close())
  const owner = await host.enroll({ listener: 'unix' })
  const phone = await host.enroll({ scopes: ['view', 'run'] })
  const sessions = join(host.workspaceRoot, 'pi-sessions')
  await mkdir(sessions)
  await owner.confirmedJson('agents', {
    method: 'POST',
    body: { id: 'pi', name: 'pi', presetId: 'pi', command: process.execPath, args: [FAKE_PI_AGENT], env: { FAKE_PI_SESSIONS: sessions } },
  })
  const created = await owner.confirmed('tasks', {
    method: 'POST',
    body: { prompt: 'dialog please', requestId: randomUUID(), harnessId: 'pi', mode: 'agent', workspaceId: 'default' },
  })
  const { sessionId } = (await created.json()) as { sessionId: string }
  const detail = () => owner.json<TaskDetail>(`tasks/${sessionId}`)
  const answer = async (answers: Array<{ questionId: string; optionIds: string[]; other?: string }>) => {
    await expect.poll(async () => (await detail()).questions?.length, SLOW).toBe(1)
    const question = (await detail()).questions![0]!
    await phone.json(`tasks/${sessionId}/questions/${question.id}/answer`, { method: 'POST', body: { requestId: randomUUID(), answers } })
    return question
  }
  const select = await answer([{ questionId: 'q0', optionIds: ['o1'] }])
  expect(select.questions[0]).toMatchObject({ label: 'Which branch?', options: [{ label: 'main' }, { label: 'dev' }] })
  await expect.poll(async () => (await detail()).questions?.[0]?.id ?? select.id, SLOW).not.toBe(select.id)
  const input = await answer([{ questionId: 'q0', optionIds: [], other: 'tidy-up' }])
  // What the extension put in the empty field is part of the question: the card has no such field.
  expect(input.questions[0]).toMatchObject({ label: 'Name the change：short name', options: [] })
  await expect.poll(async () => (await detail()).summary.status, SLOW).toBe('idle')
  expect((await detail()).messages.filter(message => message.role === 'assistant').at(-1)?.text).toBe('dialog: dev / tidy-up')
})

test('answers a whole async group once as an explicit new turn, with private, replayable receipts', async () => {
  const { phone, owner, viewer, sessionId, detail, reply } = await codexAsked('async-choices')
  expect(await reply()).toBe('Next step')
  const before = await detail()
  const card = before.questions?.[0]
  expect(card).toMatchObject({
    asyncReply: 'new-turn',
    nonBlocking: true,
    canDecline: true,
    questions: [
      { id: 'q0', label: 'Which branch?', optional: true },
      { id: 'q1', label: 'Any constraints?', optional: true },
    ],
  })
  expect(before.summary.pendingQuestions).toBe(0)
  expect(before.messages.find(row => row.suggestedQuestions)).not.toHaveProperty('suggestedItemId')
  const path = `tasks/${sessionId}/questions/${card!.id}/answer`
  const body = {
    requestId: randomUUID(),
    asyncReply: 'new-turn',
    answers: [
      { questionId: 'q1', optionIds: [], other: 'No changes to docs' },
      { questionId: 'q0', optionIds: ['o1'] },
    ],
  }
  expect((await viewer.request(path, { method: 'POST', body })).status).toBe(403)
  const send = (payload: unknown) => phone.request(path, { method: 'POST', body: payload })
  for (const answers of [
    [{ questionId: 'q0', optionIds: ['o0', 'o1'] }],
    [{ questionId: 'q0', optionIds: ['o0'], other: 'custom' }],
    [{ questionId: 'q1', optionIds: ['o0'] }],
    [{ questionId: 'q2', optionIds: [] }],
    [{ questionId: 'q0', optionIds: [] }],
    [body.answers[0], body.answers[0]],
  ])
    expect((await send({ ...body, answers })).status).toBe(400)
  const late = await send({ ...body, asyncReply: before.summary.runId })
  expect(await late.json()).toMatchObject({ error: 'question-target-changed' })
  expect((await detail()).summary.runId).toBe(before.summary.runId)
  const [first, copy] = await Promise.all([send(body), send(body)])
  expect(await first.json()).toMatchObject({ answered: true, requestId: body.requestId })
  expect(await copy.json()).toMatchObject({ answered: true, requestId: body.requestId })
  expect(await reply()).toBe('Answer received')
  const after = await detail()
  expect(after.summary.runId).not.toBe(before.summary.runId)
  expect(after.questions).toEqual([])
  expect(after.messages.find(row => row.suggestedQuestions)?.suggestedAnswer?.answers).toMatchObject([
    { questionId: 'q0', choices: ['main'] },
    { questionId: 'q1', other: 'No changes to docs' },
  ])
  expect(after.messages.filter(row => row.role === 'user').map(row => row.text)).toEqual([
    'async-choices',
    '> Which branch?\n\nmain\n\n> Any constraints?\n\nNo changes to docs',
  ])
  expect(await (await send(body)).json()).toMatchObject({ answered: true, requestId: body.requestId })
  expect(await (await send({ ...body, answers: [body.answers[0]] })).json()).toMatchObject({ error: 'request-conflict' })
  expect(await (await owner.request(path, { method: 'POST', body })).json()).toMatchObject({ error: 'question-answered' })
  await owner.json(`tasks/${sessionId}`, { method: 'PATCH', body: { archived: true } })
  expect(await (await send(body)).json()).toMatchObject({ answered: true, requestId: body.requestId })
})

test('a personal Codex question cannot grant a GitHub read by quoting its own link in the answer', async () => {
  // Observe the grants bound to the running turn, before the fake app server completes it.
  const named: (number[] | undefined)[] = []
  const start = ConsultationTurns.prototype.start
  const spy = vi.spyOn(ConsultationTurns.prototype, 'start').mockImplementation(function (this: ConsultationTurns, sessionId, runId) {
    start.call(this, sessionId, runId)
    const person = this.personForRun(sessionId, runId)
    named.push(person?.githubItems?.map(item => item.number))
  })
  cleanups.push(async () => spy.mockRestore())
  const title = 'Which branch for https://github.com/octo-org/other/pull/42?'
  const { owner, sessionId, detail, reply } = await codexAsked('https://github.com/octo-org/example/issues/7 async-choices-github', true)
  expect(await reply()).toBe('Next step')
  const card = (await detail()).questions![0]!
  expect(card.questions[0]!.label).toBe(title)
  expect(named).toEqual([[7]])
  await owner.json(`tasks/${sessionId}/questions/${card.id}/answer`, {
    method: 'POST',
    body: { requestId: randomUUID(), asyncReply: 'new-turn', answers: [{ questionId: 'q0', optionIds: ['o1'] }] },
  })
  expect(await reply()).toBe('Answer received')
  const answer = (await detail()).messages.findLast(row => row.role === 'user')
  expect(answer?.text).toContain(title)
  expect(answer?.personalChatInput).toBe('other')
  expect(named).toEqual([[7], undefined])
})

test('delivers a partial async reply only to the selected run and never queues it', async () => {
  const { phone, sessionId, detail, reply } = await codexAsked('async-choices-running')
  await expect.poll(async () => (await detail()).questions?.length, SLOW).toBe(1)
  const before = await detail()
  const card = before.questions![0]!
  expect(before.summary.status).toBe('running')
  expect(card.asyncReply).toBe(before.summary.runId)
  expect(before.summary.pendingQuestions).toBe(0)
  const path = `tasks/${sessionId}/questions/${card.id}/answer`
  const body = { requestId: randomUUID(), asyncReply: card.asyncReply, answers: [{ questionId: 'q1', optionIds: [], other: 'Only read' }] }
  expect(await (await phone.request(path, { method: 'POST', body: { ...body, asyncReply: 'new-turn' } })).json()).toMatchObject({
    error: 'question-target-changed',
  })
  expect(await phone.json(path, { method: 'POST', body })).toMatchObject({ answered: true })
  expect(await reply()).toBe('Answer received')
  const after = await detail()
  expect(after.summary.runId).toBe(before.summary.runId)
  expect(after.messages.filter(m => m.steered)).toMatchObject([
    { text: '> Any constraints?\n\nOnly read', questionReplyTo: card.toolCallId },
  ])
  expect(after.messages.find(m => m.suggestedQuestions)?.suggestedAnswer?.answers).toHaveLength(1)
  expect(after.questions).toEqual([])
  expect(after.queue ?? []).toEqual([])
  expect(await phone.json(path, { method: 'POST', body })).toMatchObject({ answered: true })
})

test('dismissing async questions does not send input or start a new turn', async () => {
  const { phone, sessionId, detail, reply } = await codexAsked('async-choices')
  await reply()
  const before = await detail()
  const card = before.questions![0]!
  const path = `tasks/${sessionId}/questions/${card.id}/answer`
  const body = { requestId: randomUUID(), asyncReply: card.asyncReply, decline: true, answers: [] }
  expect(await phone.json(path, { method: 'POST', body })).toMatchObject({ answered: true })
  const after = await detail()
  expect(after.questions).toEqual([])
  expect(after.summary.runId).toBe(before.summary.runId)
  expect(after.messages).toHaveLength(before.messages.length)
  expect(after.messages.find(m => m.suggestedQuestions)?.suggestedAnswer).toEqual({ answers: [], declined: true })
})

test('a dismissed queue request cannot be reused to answer a finished async turn', async () => {
  const { phone, sessionId, detail, reply } = await codexAsked('async-choices-running')
  await expect.poll(async () => (await detail()).questions?.length, SLOW).toBe(1)
  const root = `tasks/${sessionId}`
  const requestId = randomUUID()
  const { queued } = await phone.json<{ queued: { id: string } }>(root + '/prompt', {
    method: 'POST',
    body: { queue: true, prompt: 'Wait', requestId },
  })
  await phone.json(root + '/queue/' + queued.id, { method: 'DELETE' })
  await phone.json(root + '/prompt', { method: 'POST', body: { steer: true, prompt: 'Finish', requestId: randomUUID() } })
  await reply()
  const before = await detail()
  const card = before.questions![0]
  expect(card.asyncReply).toBe('new-turn')
  const path = root + '/questions/' + card.id + '/answer'
  const body = { requestId, asyncReply: card.asyncReply, answers: [{ questionId: 'q0', optionIds: ['o1'] }] }
  expect(await (await phone.request(path, { method: 'POST', body })).json()).toMatchObject({ error: 'request-conflict' })
  expect((await detail()).summary.runId).toBe(before.summary.runId)
  expect((await detail()).questions?.[0].state).toBe('pending')
})
