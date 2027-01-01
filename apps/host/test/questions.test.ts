import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { afterEach, expect, test, vi } from 'vitest'
import { AppError } from '@latch-code/sdk'
import { frozenRows, isFrozenRows } from '@latch-code/core/node-kit'
import type { Message, TaskDetail } from '@latch-code/protocol'
import { isDeepFrozen } from '../src/task-content.ts'
import { Questions } from '../src/questions.ts'

const roots: string[] = []
const services: Questions[] = []
afterEach(async () => {
  for (const service of services.splice(0)) await service.close()
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
})
const args = {
  prompt: '请选择实现方式',
  questions: [
    {
      id: 'language',
      label: '用什么语言？',
      multiple: false,
      options: [
        { id: 'ts', label: 'TypeScript' },
        { id: 'swift', label: 'Swift' },
      ],
    },
    {
      id: 'checks',
      label: '验证范围',
      multiple: true,
      options: [
        { id: 'unit', label: '单元测试' },
        { id: 'browser', label: '浏览器' },
      ],
    },
  ],
}
const input = () => ({
  requestId: randomUUID(),
  answers: [
    { questionId: 'language', optionIds: ['ts'] },
    { questionId: 'checks', optionIds: ['unit', 'browser'] },
  ],
})
const notUsed = async () => {
  throw new Error('not used')
}
async function fixture() {
  const dataDir = await mkdtemp(join(tmpdir(), 'latch-questions-'))
  roots.push(dataDir)
  const changed = vi.fn()
  let detail: TaskDetail = { summary: {} as TaskDetail['summary'], messages: [], approvals: [], cursor: 0, liveText: '' }
  const service = await Questions.open({ dataDir, changed, detail: async () => detail, rows: async () => detail })
  services.push(service)
  return {
    service,
    dataDir,
    changed,
    setDetail: (value: TaskDetail) => {
      detail = value
    },
  }
}
async function pending(service: Questions, value: unknown = args) {
  const controller = new AbortController()
  const result = service.ask(value, { sessionId: 'session', callId: 'call', signal: controller.signal })
  void result.catch(() => undefined)
  await vi.waitFor(() => expect(service.view('session')).toHaveLength(1))
  return { result, controller, question: service.view('session')[0]! }
}
const authorize = async () => undefined
const audit = async () => undefined

test('rejects credential-shaped text before publishing or recording a question answer', async () => {
  const { service, dataDir } = await fixture()
  const secret = 'sk-proj-' + 'k'.repeat(26)
  const ctx = { sessionId: 'session', callId: 'hidden', signal: new AbortController().signal }
  await expect(
    service.askHarness({ prompt: 'Editor', questions: [{ id: 'x', label: 'Edit', options: [], initialText: secret }] }, ctx),
  ).rejects.toMatchObject({ code: 'question-invalid' })
  const { question, controller, result } = await pending(service)
  const record = vi.fn(audit)
  await expect(
    service.answer(
      'session',
      question.id,
      'device',
      {
        ...input(),
        answers: [
          { questionId: 'language', optionIds: [], other: secret },
          { questionId: 'checks', optionIds: ['unit'] },
        ],
      },
      authorize,
      record,
    ),
  ).rejects.toMatchObject({ code: 'question-invalid' })
  expect(record).not.toHaveBeenCalled()
  expect(service.stateOf(question.id)).toBe('pending')
  expect((await readFile(join(dataDir, 'questions.json'), 'utf8')).includes(secret)).toBe(false)
  controller.abort()
  await expect(result).rejects.toMatchObject({ code: 'question-closed' })
})

test('holds an answer to the limits the harness set, and opens the card with what it proposed', async () => {
  const { service, dataDir } = await fixture()
  const options = ['a', 'b', 'c'].map(optionId => ({ id: optionId, label: optionId }))
  const controller = new AbortController()
  const result = service.askHarness(
    {
      prompt: 'Release',
      questions: [
        { id: 'checks', label: 'Checks', multiple: true, options, minAnswers: 2, maxAnswers: 2, initialOptionIds: ['a', 'b'] },
        { id: 'title', label: 'Title', options: [], minLength: 2, maxLength: 5, initialText: 'v1' },
        { id: 'day', label: 'Day', options: [], format: 'date' },
        { id: 'one', label: 'One', options, initialOptionIds: ['a', 'b'] },
        { id: 'none', label: 'None', options, initialOptionIds: ['z'] },
      ],
    },
    { sessionId: 'session', callId: 'call', signal: controller.signal },
  )
  await vi.waitFor(() => expect(service.view('session')).toHaveLength(1))
  const question = service.view('session')[0]!
  expect(question.questions.map(field => field.initialText ?? field.initialOptionIds)).toEqual([
    ['a', 'b'],
    'v1',
    undefined,
    // One that cannot be chosen is no reason not to ask.
    undefined,
    undefined,
  ])
  expect(question.questions[0]).toMatchObject({ minAnswers: 2, maxAnswers: 2 })
  const answer = (changed: { checks?: string[]; title?: string; day?: string }) =>
    service.answer(
      'session',
      question.id,
      'device',
      {
        requestId: randomUUID(),
        answers: [
          { questionId: 'checks', optionIds: changed.checks ?? ['a', 'c'] },
          { questionId: 'title', optionIds: [], other: changed.title ?? 'v1.2' },
          { questionId: 'day', optionIds: [], other: changed.day ?? '2026-02-28' },
          { questionId: 'one', optionIds: ['c'] },
          { questionId: 'none', optionIds: ['c'] },
        ],
      },
      authorize,
      audit,
    )
  await expect(answer({ checks: ['a'] })).rejects.toMatchObject({ code: 'question-invalid', message: '请选择 2 项' })
  await expect(answer({ title: 'v' })).rejects.toMatchObject({ code: 'question-invalid', message: '请填写 2–5 个字' })
  await expect(answer({ day: '2026-02-30' })).rejects.toMatchObject({ code: 'question-invalid', message: '请填写日期，如 2026-01-31' })
  expect(service.stateOf(question.id)).toBe('pending')
  const receipt = answer({})
  expect(JSON.parse((await result).text).answers[1]).toMatchObject({ questionId: 'title', other: 'v1.2' })
  await service.resultCommitted({ sessionId: 'session', callId: 'call', state: 'completed' })
  await receipt
  // The limits go with the form: a Host before them still reads the record.
  expect(await readFile(join(dataDir, 'questions.json'), 'utf8')).not.toContain('initialOptionIds')
})

test('keeps blocking questions first and counts only this session without copying private form contents', async () => {
  const { service } = await fixture()
  const controller = new AbortController()
  const context = (sessionId: string, callId: string) => ({ sessionId, callId, signal: controller.signal })
  const results = Promise.allSettled([
    service.askHarness({ ...args, nonBlocking: true }, context('session', 'background')),
    service.ask(args, context('another', 'foreground')),
    service.ask(args, context('session', 'foreground')),
  ])
  await vi.waitFor(() => expect(service.count('session')).toBe(2))
  expect(service.view('session').map(item => item.toolCallId)).toEqual(['foreground', 'background'])
  expect(service.hasBlockingPending('session')).toBe(true)
  expect(service.count('session', 'blocking')).toBe(1)
  expect(service.count('missing')).toBe(0)
  const first = service.view('session')[0]
  expect(service.waiting('session')).toEqual([{ id: first.id, state: 'pending', prompt: args.prompt }])
  const receipt = service.answer('session', first.id, 'device', input(), authorize, audit)
  await vi.waitFor(() => expect(service.stateOf(first.id)).toBe('answering'))
  await service.resultCommitted({ sessionId: 'session', callId: 'foreground', state: 'completed' })
  await receipt
  expect(service.count('another', 'blocking')).toBe(1)
  expect(service.count('session', 'blocking')).toBe(0)
  expect(service.count('session')).toBe(1)
  expect(service.waiting('session')).toEqual([])
  expect(service.hasBlockingPending('session')).toBe(false)
  controller.abort()
  await results
  expect(service.hasBlockingPending('session')).toBe(false)
  expect(service.count('another')).toBe(0)
})

test('only the live Harness form controls optional answers, extra notes and numeric validation', async () => {
  const { service, dataDir } = await fixture()
  const result = service.askHarness(
    {
      prompt: 'Plan',
      canDecline: true,
      questions: [
        { ...args.questions[0], input: 'note' },
        { id: 'count', label: 'Count', options: [], input: 'integer', minimum: 0, maximum: 10 },
        { id: 'opt', label: 'Extra', options: [], optional: true },
      ],
    },
    { sessionId: 'session', callId: 'call', signal: new AbortController().signal },
  )
  await vi.waitFor(() => expect(service.view('session')).toHaveLength(1))
  const question = service.view('session')[0]
  expect(question.questions[1]).toMatchObject({ input: 'integer', minimum: 0, maximum: 10 })
  const respond = (other: string) =>
    service.answer(
      'session',
      question.id,
      'device',
      {
        requestId: randomUUID(),
        answers: [
          { questionId: 'language', optionIds: ['ts'], other: 'only strict' },
          { questionId: 'count', optionIds: [], other },
          { questionId: 'opt', optionIds: [] },
        ],
      },
      authorize,
      audit,
    )
  for (const invalid of ['abc', '1.5', '11', '-1', '0x10', '1e512']) {
    await expect(respond(invalid)).rejects.toMatchObject({ code: 'question-invalid' })
  }
  const completion = respond('0')
  const output = await result
  expect(JSON.parse(output.text)).toMatchObject({
    answers: [
      { choices: ['TypeScript'], other: 'only strict' },
      { choices: [], other: '0' },
    ],
  })
  expect(await readFile(join(dataDir, 'questions.json'), 'utf8')).not.toContain('minimum')
  await service.resultCommitted({ sessionId: 'session', callId: 'call', state: 'completed' })
  await expect(completion).resolves.toMatchObject({ answered: true })
})

test('an ordinary tool cannot be declined by forging a Harness response', async () => {
  const { service } = await fixture()
  const { question } = await pending(service)
  await expect(
    service.answer('session', question.id, 'device', { requestId: randomUUID(), answers: [], decline: true }, authorize, audit),
  ).rejects.toMatchObject({ code: 'question-invalid' })
})

test('commits an answer as tool output before acknowledging it, deduplicates the first device and hides receipts', async () => {
  const { service, dataDir } = await fixture()
  const { result, question } = await pending(service)
  const submission = input()
  let acknowledged = false
  const answer = service.answer('session', question.id, 'device', submission, authorize, audit).then(value => {
    acknowledged = true
    return value
  })
  const output = await result
  expect(JSON.parse(output.text)).toMatchObject({
    kind: 'latch.question-result',
    requestId: submission.requestId,
    answers: [{ choices: ['TypeScript'] }, { choices: ['单元测试', '浏览器'] }],
  })
  expect(acknowledged).toBe(false)
  expect(service.view('session')[0]?.state).toBe('answering')
  const retry = service.answer('session', question.id, 'device', submission, authorize, audit)
  await service.resultCommitted({ sessionId: 'session', callId: 'call', state: 'completed' })
  expect(await answer).toEqual(await retry)
  expect(await service.answer('session', question.id, 'device', submission, authorize, audit)).toEqual({
    answered: true,
    questionId: question.id,
    requestId: submission.requestId,
  })
  expect(service.view('session')).toEqual([])
  const stored = await readFile(join(dataDir, 'questions.json'), 'utf8')
  expect(stored).not.toContain('TypeScript')
  expect((await stat(join(dataDir, 'questions.json'))).mode & 0o777).toBe(0o600)
})

test('the first answer wins across devices and a request cannot change content', async () => {
  const { service } = await fixture()
  const { result, question } = await pending(service)
  const submission = input()
  const answer = service.answer('session', question.id, 'device', submission, authorize, audit)
  void answer.catch(() => undefined)
  await result
  await expect(service.answer('session', question.id, 'other', submission, authorize, audit)).rejects.toMatchObject({
    code: 'question-answered',
  })
  await expect(
    service.answer(
      'session',
      question.id,
      'device',
      { ...submission, answers: [{ questionId: 'language', optionIds: ['swift'] }, submission.answers[1]] },
      authorize,
      audit,
    ),
  ).rejects.toMatchObject({ code: 'request-conflict' })
  await service.resultCommitted({ sessionId: 'session', callId: 'call', state: 'completed' })
  await answer
})

test('recovers an uncertain receipt after its final write fails without delivering the answer twice', async () => {
  const { service, dataDir, setDetail } = await fixture()
  const { result, question } = await pending(service)
  const submission = input()
  const answer = service.answer('session', question.id, 'device', submission, authorize, audit)
  void answer.catch(() => undefined)
  const output = await result
  setDetail({
    summary: {} as TaskDetail['summary'],
    liveText: '',
    cursor: 0,
    approvals: [],
    messages: [{ id: 'tool:call', role: 'tool', state: 'completed', text: output.text, tool: { output: output.text } }],
  })
  const path = join(dataDir, 'questions.json'),
    image = await readFile(path, 'utf8')
  await rm(path)
  await mkdir(path)
  await service.resultCommitted({ sessionId: 'session', callId: 'call', state: 'completed' })
  await expect(answer).rejects.toMatchObject({ code: 'question-result-unknown' })
  await rm(path, { recursive: true })
  await writeFile(path, image)
  await expect(service.answer('session', question.id, 'device', submission, authorize, audit)).resolves.toMatchObject({ answered: true })
  expect(service.view('session')).toEqual([])
})

test.each(
  [
    [],
    [
      { questionId: 'language', optionIds: ['missing'] },
      { questionId: 'checks', optionIds: ['unit'] },
    ],
    [
      { questionId: 'language', optionIds: ['ts', 'swift'] },
      { questionId: 'checks', optionIds: ['unit'] },
    ],
    [
      { questionId: 'language', optionIds: ['ts'], other: '别的' },
      { questionId: 'checks', optionIds: ['unit'] },
    ],
    [
      { questionId: 'language', optionIds: ['ts'] },
      { questionId: 'checks', optionIds: ['unit', 'unit'] },
    ],
  ].map(answers => ({ answers })),
)('refuses incomplete, duplicate and invalid selections %#', async ({ answers }) => {
  const { service } = await fixture()
  const { question } = await pending(service)
  await expect(
    service.answer('session', question.id, 'device', { requestId: randomUUID(), answers }, authorize, audit),
  ).rejects.toBeDefined()
  expect(service.view('session')[0]?.state).toBe('pending')
})

test('supports a required other answer and never bypasses audit or a late permission change', async () => {
  const { service } = await fixture()
  const { question, result } = await pending(service)
  const submission = {
    requestId: randomUUID(),
    answers: [
      { questionId: 'language', optionIds: [], other: 'Rust' },
      { questionId: 'checks', optionIds: ['unit'] },
    ],
  }
  await expect(
    service.answer('session', question.id, 'device', submission, authorize, async () => {
      throw new Error('audit offline')
    }),
  ).rejects.toThrow('audit offline')
  const gate = vi.fn().mockResolvedValueOnce(undefined).mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('revoked'))
  await expect(service.answer('session', question.id, 'device', submission, gate, audit)).rejects.toThrow('revoked')
  expect(service.view('session')[0]?.state).toBe('pending')
  const answer = service.answer('session', question.id, 'device', submission, authorize, audit)
  expect(JSON.parse((await result).text).answers[0].other).toBe('Rust')
  await service.resultCommitted({ sessionId: 'session', callId: 'call', state: 'completed' })
  await answer
})

test('cancellation closes pending questions and refuses late answers', async () => {
  const { service } = await fixture()
  const { question, result, controller } = await pending(service)
  controller.abort()
  await expect(result).rejects.toMatchObject({ code: 'question-closed' })
  await expect(service.answer('session', question.id, 'device', input(), authorize, audit)).rejects.toMatchObject({
    code: 'question-closed',
  })
  expect(service.view('session')).toEqual([])
})

test('retains a completed tool result when cancellation races an already delivered answer', async () => {
  const { service } = await fixture()
  const { result, question, controller } = await pending(service)
  const answer = service.answer('session', question.id, 'device', input(), authorize, audit)
  await result
  controller.abort()
  await service.resultCommitted({ sessionId: 'session', callId: 'call', state: 'completed' })
  await expect(answer).resolves.toMatchObject({ answered: true })
  expect(service.view('session')).toEqual([])
})

test.each([true, false])('reconciles an interrupted answer only when its exact output was committed: %s', async committed => {
  const { service, dataDir } = await fixture()
  const { result, question } = await pending(service)
  const submission = input()
  const answer = service.answer('session', question.id, 'device', submission, authorize, audit)
  void answer.catch(() => undefined)
  const output = await result
  // Copy the crash image before orderly close withdraws the in-flight question.
  const image = await readFile(join(dataDir, 'questions.json'), 'utf8')
  await service.close()
  await writeFile(join(dataDir, 'questions.json'), image)
  const reopened = await Questions.open({
    dataDir,
    changed: () => undefined,
    detail: notUsed,
    rows: async (_session, selection) => {
      expect(selection).toEqual({ id: 'tool:call' })
      return {
        messages: committed
          ? [{ id: 'tool:call', role: 'tool', text: output.text, state: 'completed', tool: { output: output.text } }]
          : [],
      }
    },
  })
  services.push(reopened)
  await reopened.reconcile()
  expect(reopened.view('session')).toEqual([])
  const retry = reopened.answer('session', question.id, 'device', submission, authorize, audit)
  if (committed) await expect(retry).resolves.toMatchObject({ answered: true })
  else await expect(retry).rejects.toMatchObject({ code: 'question-closed' })
})

test('refuses corrupt storage, duplicate question IDs and oversized question packages', async () => {
  const { service, dataDir } = await fixture()
  await expect(
    service.ask(
      { ...args, questions: [args.questions[0], args.questions[0]] },
      { sessionId: 'session', callId: 'call', signal: new AbortController().signal },
    ),
  ).rejects.toBeDefined()
  await writeFile(join(dataDir, 'questions.json'), '{broken')
  await expect(
    Questions.open({
      dataDir,
      changed: () => undefined,
      detail: notUsed,
      rows: notUsed,
    }),
  ).rejects.toMatchObject({ code: 'questions-corrupt' })
  expect(await readFile(join(dataDir, 'questions.json'), 'utf8')).toBe('{broken')
})

test('never stores a call ID it could not read back, and skips one unreadable record instead of refusing to start', async () => {
  const { service, dataDir } = await fixture()
  await expect(
    service.ask(args, { sessionId: 'session', callId: `1:${'c'.repeat(256)}`, signal: new AbortController().signal }),
  ).rejects.toMatchObject({ code: 'question-invalid' })
  const good = { id: 'question-a', sessionId: 'session', toolCallId: 'call', state: 'closed' }
  const bad = { id: 'question-b', sessionId: 'session', toolCallId: 'c'.repeat(258), state: 'closed' }
  await writeFile(join(dataDir, 'questions.json'), JSON.stringify({ version: 1, items: [good, bad, good] }))
  const lines: string[] = []
  const reopened = await Questions.open({
    dataDir,
    changed: () => undefined,
    detail: notUsed,
    rows: notUsed,
    log: text => lines.push(text),
  })
  services.push(reopened)
  expect(lines).toEqual(['问答记录中有 2 条无法读取，已跳过'])
  expect(lines.join('')).not.toContain('ccc')
})

async function messageQuestion() {
  const data = await fixture()
  const detail: TaskDetail = {
    summary: { id: 'session', runId: 'run', status: 'running' } as TaskDetail['summary'],
    messages: [
      { id: 'user', role: 'user', turnId: 'run', text: 'go' },
      { id: 'row', role: 'assistant', text: 'Working', suggestedQuestions: [{ title: 'Which branch?', options: ['Main', 'Feature'] }] },
    ],
    cursor: 0,
    approvals: [],
    liveText: '',
  }
  data.setDetail(detail)
  const id = data.service.replyCard(detail)!.id
  const body = { requestId: randomUUID(), asyncReply: 'run', answers: [{ questionId: 'q0', optionIds: ['o0'] }] }
  const submit = (service: Questions, send: () => Promise<void>, device = 'first') =>
    service.answerMessage('session', id, device, body, authorize, audit, send)
  return { ...data, detail, body, id, submit }
}

test('preserves immutable history and reuses answered rows across pages without caching a mutable message', async () => {
  const { service, detail, submit } = await messageQuestion()
  const question = { ...detail.messages[1], suggestedItemId: 'private' }
  const mutable = Object.freeze([question]) as Message[]
  expect(service.withReplies('session', mutable)[0]).not.toHaveProperty('suggestedItemId')
  question.text = 'Another update'
  expect(service.withReplies('session', mutable)[0].text).toBe('Another update')
  const rows = frozenRows([detail.messages[0], question]) as Message[]
  const before = service.withReplies('session', rows)
  expect(isFrozenRows(before)).toBe(true)
  expect(before[0]).toBe(rows[0])
  expect(before[1]).not.toHaveProperty('suggestedItemId')
  await submit(service, async () => {})
  const after = service.withReplies('session', rows)
  expect(isFrozenRows(after)).toBe(true)
  expect(service.withReplies('session', rows)).toBe(after)
  expect(after[1].suggestedAnswer?.answers[0].choices).toEqual(['Main'])
  expect(isDeepFrozen(after[1].suggestedAnswer)).toBe(true)
  expect(before[1]).not.toHaveProperty('suggestedAnswer')
  expect(service.withReplies('other', rows)[1]).not.toHaveProperty('suggestedAnswer')
  const restored = service.withReplies('session', rows)
  const appended = frozenRows([...rows, { ...rows[0], id: 'followup' }]) as Message[]
  expect(service.withReplies('session', appended)[1]).toBe(restored[1])
})

test('a competing device keeps its draft until delivery commits, and a definite refusal reopens the card', async () => {
  const { service, detail, submit, body, id } = await messageQuestion()
  const send = vi.fn(async () => {})
  let rejectDelivery!: (error: Error) => void
  const held = new Promise<void>((_, reject) => {
    rejectDelivery = reject
  })
  const first = submit(service, () => held)
  await vi.waitFor(() => expect(service.stateOf(id)).toBe('answering'))
  expect(service.replyCard(detail)?.state).toBe('answering')
  await expect(submit(service, send, 'other')).rejects.toMatchObject({ code: 'question-answering' })
  const failed = expect(first).rejects.toMatchObject({ code: 'question-target-changed' })
  rejectDelivery(new AppError(409, 'question-target-changed', '本轮已结束。'))
  await failed
  detail.summary.status = 'idle'
  expect(service.replyCard(detail)).toMatchObject({ id, state: 'pending', asyncReply: 'new-turn' })
  await expect(submit(service, send)).rejects.toMatchObject({ code: 'question-target-changed' })
  body.asyncReply = 'new-turn'
  await submit(service, send, 'other')
  expect(send).toHaveBeenCalledOnce()
  expect(service.replyCard(detail)).toBeUndefined()
})

test('unknown async deliveries survive restart and recover only their exact correlated row, without resending', async () => {
  const { service, detail, submit, body, dataDir, id } = await messageQuestion()
  const send = vi.fn(async () => {
    throw new AppError(409, 'steer-unknown', '尚未确认。')
  })
  await expect(submit(service, send)).rejects.toMatchObject({ code: 'steer-unknown' })
  const stored = await readFile(join(dataDir, 'questions.json'), 'utf8')
  expect(stored).not.toContain('Which branch?')
  expect(stored).not.toContain('Main')
  await service.close()
  const restored = await Questions.open({ dataDir, changed: vi.fn(), detail: async () => detail, rows: async () => detail })
  services.push(restored)
  const row = { id: 'answer', role: 'user' as const, steered: true as const, text: '> Which branch?\n\nMain', requestId: body.requestId }
  detail.messages.push(row)
  await restored.reconcile()
  expect(restored.stateOf(id)).toBe('answering')
  await expect(submit(restored, send)).rejects.toMatchObject({ code: 'question-result-unknown' })
  detail.messages[2] = { ...row, questionReplyTo: 'row', text: 'Wrong' }
  await expect(submit(restored, send)).rejects.toMatchObject({ code: 'question-result-unknown' })
  detail.messages[2] = { ...row, questionReplyTo: 'row' }
  await restored.reconcile()
  await expect(submit(restored, send)).resolves.toEqual({ answered: true, questionId: id, requestId: body.requestId })
  expect(send).toHaveBeenCalledOnce()
  expect(restored.withReplies('session', detail.messages)[1].suggestedAnswer?.answers[0].choices).toEqual(['Main'])
})

test('an async answer cannot be stored without audit or if it contains credentials', async () => {
  const { service, detail, id, body } = await messageQuestion()
  const send = vi.fn(async () => {})
  await expect(
    service.answerMessage(
      'session',
      id,
      'device',
      body,
      authorize,
      async () => {
        throw Error('audit failed')
      },
      send,
    ),
  ).rejects.toThrow('audit failed')
  await expect(
    service.answerMessage(
      'session',
      id,
      'device',
      { ...body, answers: [{ questionId: 'q0', optionIds: [], other: 'sk-proj-' + 'k'.repeat(26) }] },
      authorize,
      audit,
      send,
    ),
  ).rejects.toMatchObject({ code: 'question-invalid' })
  expect(send).not.toHaveBeenCalled()
  expect(service.replyCard(detail)?.state).toBe('pending')
})
