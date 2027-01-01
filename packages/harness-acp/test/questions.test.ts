import { expect, it } from 'vitest'
import type { QuestionResult } from '@latch-code/protocol'
import { cursorAsk, elicitationAsk, privateQuestion } from '../src/questions.ts'

const result = (answers: QuestionResult['answers']): QuestionResult => ({ kind: 'latch.question-result', requestId: 'r', answers })

it('checks privacy flags before parsing forms and refuses fields that cannot be mapped unambiguously', () => {
  expect(privateQuestion({ questions: [{ isSecret: true, prompt: null }] })).toBe(true)
  for (const field of [{ format: 'password' }, { sensitive: true }, { writeOnly: true }, { secret: true }, { password: true }]) {
    expect(privateQuestion({ requestedSchema: { properties: { field } } })).toBe(true)
    expect(privateQuestion({ questions: [{ options: [field] }] })).toBe(true)
    expect(privateQuestion({ requestedSchema: { properties: { list: { items: field } } } })).toBe(true)
    for (const shape of ['anyOf', 'oneOf']) {
      const items = { [shape]: [{ const: 'choice', title: 'Private', ...field }] }
      expect(privateQuestion({ requestedSchema: { properties: { list: { type: 'array', items } } } })).toBe(true)
    }
  }
  expect(privateQuestion({ requestedSchema: { properties: { tokens: { type: 'integer' } } } })).toBe(false)
  const repeated = { id: 'id', prompt: 'Which?', options: [{ id: 'x', label: 'X' }] }
  expect(cursorAsk({ toolCallId: 'a', questions: [repeated, repeated] })?.ask).toBeUndefined()
  expect(
    cursorAsk({ toolCallId: 'b', questions: [{ ...repeated, options: [...repeated.options, ...repeated.options] }] })?.ask,
  ).toBeUndefined()
  expect(elicitationAsk({ mode: 'form', message: 'Missing', requestedSchema: { properties: {}, required: ['unknown'] } })).toBeUndefined()
  expect(
    elicitationAsk({
      mode: 'form',
      message: 'Choose',
      requestedSchema: { properties: { x: { type: 'integer', minimum: 5, maximum: 2 } } },
    }),
  ).toBeUndefined()
})

it('maps an answer back by option position, so equal labels cannot misroute it', () => {
  const ask = elicitationAsk({
    mode: 'form',
    message: 'Which?',
    requestedSchema: { properties: { pick: { type: 'string', enum: ['x', 'y'], enumNames: ['Same', 'Same'] } } },
  })!
  expect(ask.questions[0]!.options.map(option => option.label)).toEqual(['Same', 'Same'])
  expect(ask.reply(result([{ questionId: 'q0', label: 'Which?', optionIds: ['o1'], choices: ['Same'] }]))).toEqual({
    action: 'accept',
    content: { pick: 'y' },
  })
  const cursor = cursorAsk({
    toolCallId: 't',
    questions: [
      {
        id: 'q',
        prompt: 'P',
        options: [
          { id: 'a', label: 'Same' },
          { id: 'b', label: 'Same' },
        ],
      },
    ],
  })!.ask!
  expect(cursor.reply(result([{ questionId: 'q0', label: 'P', optionIds: ['o1'], choices: ['Same'] }]))).toEqual({
    outcome: { outcome: 'answered', answers: [{ questionId: 'q', selectedOptionIds: ['b'] }] },
  })
})

it('refuses at once what is longer than a card holds, never cutting it', () => {
  const schema = (title: string) => ({ properties: { a: { type: 'string', title } } })
  expect(elicitationAsk({ mode: 'form', message: 'm'.repeat(2001), requestedSchema: schema('a') })).toBeUndefined()
  expect(elicitationAsk({ mode: 'form', message: 'ok', requestedSchema: schema('t'.repeat(1001)) })).toBeUndefined()
  expect(
    elicitationAsk({ mode: 'form', message: 'ok', requestedSchema: { properties: { a: { type: 'string', enum: ['o'.repeat(501)] } } } }),
  ).toBeUndefined()
  // A consent question is the message itself.
  expect(elicitationAsk({ mode: 'form', message: 'm'.repeat(1001), requestedSchema: { properties: {} } })).toBeUndefined()
  expect(cursorAsk({ toolCallId: 't', questions: [{ id: 'q', prompt: 'p'.repeat(2001), options: [] }] })).toMatchObject({ tooLong: true })
  expect(elicitationAsk({ mode: 'url', message: 'x', url: 'https://example.invalid' })).toBeUndefined()
})

it("folds Claude's per-question 「Other」 box into the card's 其他, and answers into it, not as a question of its own", () => {
  // As claude-agent-acp asks AskUserQuestion: `question_<n>` and its `question_<n>_custom`, nothing required.
  const ask = elicitationAsk({
    mode: 'form',
    message: 'Please answer the following questions.',
    requestedSchema: {
      type: 'object',
      properties: {
        question_0: {
          type: 'string',
          title: 'Store',
          description: 'Which store?',
          oneOf: [
            { const: 'Redis', title: 'Redis', description: 'In memory' },
            { const: 'SQLite', title: 'SQLite' },
          ],
        },
        question_0_custom: { type: 'string', title: 'Other', description: 'Type your own answer…' },
        question_1: {
          type: 'array',
          title: 'Checks',
          items: {
            anyOf: [
              { const: 'lint', title: 'lint' },
              { const: 'test', title: 'test' },
            ],
          },
        },
        question_1_custom: { type: 'string', title: 'Other' },
      },
    },
  })!
  expect(ask.questions.map(question => question.label)).toEqual(['Store：Which store?', 'Checks'])
  expect(ask.questions[0]?.input).toBe('note')
  expect(ask.questions[0]!.options).toEqual([
    { id: 'o0', label: 'Redis', description: 'In memory' },
    { id: 'o1', label: 'SQLite' },
  ])
  expect(
    ask.reply(
      result([
        { questionId: 'q0', label: 'Store', optionIds: [], choices: [], other: 'Postgres' },
        { questionId: 'q1', label: 'Checks', optionIds: ['o1'], choices: ['test'], other: 'types' },
      ]),
    ),
  ).toEqual({ action: 'accept', content: { question_0_custom: 'Postgres', question_1: ['test'], question_1_custom: 'types' } })
  expect(ask.reply(result([{ questionId: 'q0', label: 'Store', optionIds: ['o0'], choices: ['Redis'] }]))).toEqual({
    action: 'accept',
    content: { question_0: 'Redis' },
  })
})

it('keeps a text field of its own when no choice field owns it', () => {
  const ask = elicitationAsk({
    mode: 'form',
    message: 'm',
    requestedSchema: { properties: { note_custom: { type: 'string', title: 'Note' }, remark_other: { type: 'string', title: 'Remark' } } },
  })!
  expect(ask.questions.map(question => question.label)).toEqual(['Note', 'Remark'])
})

it("folds Antigravity's `q<n>_other` companion field into the choice question so a single question settles in one click", () => {
  const ask = elicitationAsk({
    mode: 'form',
    message: 'The agent has a question.',
    requestedSchema: {
      type: 'object',
      properties: {
        q0: {
          type: 'string',
          title: '文档类附件你希望采用哪种交互？',
          enum: ['(Recommended) 全屏压暗舞台', '右侧文件预览面板', '标准宽幅 Dialog'],
        },
        q0_other: {
          type: 'string',
          title: 'Other',
        },
      },
    },
  })!
  expect(ask.questions).toHaveLength(1)
  expect(ask.questions[0]).toEqual({
    id: 'q0',
    label: '文档类附件你希望采用哪种交互？',
    multiple: false,
    options: [
      { id: 'o0', label: '(Recommended) 全屏压暗舞台' },
      { id: 'o1', label: '右侧文件预览面板' },
      { id: 'o2', label: '标准宽幅 Dialog' },
    ],
  })
  expect(ask.reply(result([{ questionId: 'q0', label: '文档类附件你希望采用哪种交互？', optionIds: ['o0'], choices: [] }]))).toEqual({
    action: 'accept',
    content: { q0: '(Recommended) 全屏压暗舞台' },
  })
  expect(
    ask.reply(result([{ questionId: 'q0', label: '文档类附件你希望采用哪种交互？', optionIds: [], choices: [], other: '底部抽屉' }])),
  ).toEqual({
    action: 'accept',
    content: { q0_other: '底部抽屉' },
  })
})

it('takes an 「other」 that Droid lists as a choice and its field of words for one 其他, and answers with both', () => {
  const choices = (...names: string[]) => names.map(name => ({ const: name, title: name === 'other' ? 'Other' : name }))
  const words = { type: 'string', title: 'Other' }
  const ask = elicitationAsk({
    mode: 'form',
    message: 'Before I start',
    requestedSchema: {
      type: 'object',
      properties: {
        question_0: { type: 'string', title: 'Store', oneOf: choices('Redis', 'SQLite', 'other') },
        question_0_other: words,
        question_1: { type: 'array', title: 'Checks', minItems: 1, items: { anyOf: choices('lint', 'test', 'other') } },
        question_1_other: words,
      },
      required: ['question_0', 'question_1'],
    },
  })!
  expect(ask.questions.map(({ options, input }) => [options.map(option => option.label), input])).toEqual([
    [['Redis', 'SQLite'], undefined],
    [['lint', 'test'], undefined],
  ])
  expect(ask.questions[1]).toMatchObject({ minAnswers: 1 })
  const own = [
    { questionId: 'q0', label: 'Store', optionIds: [], choices: [], other: 'Postgres' },
    { questionId: 'q1', label: 'Checks', optionIds: ['o1'], choices: [], other: 'types' },
  ]
  expect(ask.reply(result(own))).toEqual({
    action: 'accept',
    content: { question_0: 'other', question_0_other: 'Postgres', question_1: ['test', 'other'], question_1_other: 'types' },
  })
  const picked = [
    { questionId: 'q0', label: 'Store', optionIds: ['o1'], choices: [] },
    { questionId: 'q1', label: 'Checks', optionIds: ['o0'], choices: [] },
  ]
  expect(ask.reply(result(picked))).toEqual({ action: 'accept', content: { question_0: 'SQLite', question_1: ['lint'] } })
  // One listed without a field for the words is a choice like any other.
  expect(only({ type: 'string', oneOf: choices('Redis', 'other') })?.options.map(option => option.label)).toEqual(['Redis', 'Other'])
})

it('takes words for any choice where the harness does, as the value itself, and not for a yes or no', () => {
  const params = {
    mode: 'form',
    message: 'm',
    requestedSchema: {
      type: 'object',
      properties: {
        q0: { type: 'string', oneOf: [{ const: 'Red' }, { const: 'Blue' }] },
        q1: { type: 'array', minItems: 1, items: { anyOf: [{ const: 'Apple' }, { const: 'Pear' }] } },
        q2: { type: 'boolean' },
      },
      required: ['q0', 'q1'],
    },
  }
  expect(elicitationAsk(params)!.questions.map(question => question.input)).toEqual(['options', 'options', 'options'])
  const ask = elicitationAsk(params, true)!
  expect(ask.questions.map(question => question.input)).toEqual([undefined, undefined, 'options'])
  expect(
    ask.reply(
      result([
        { questionId: 'q0', label: 'q0', optionIds: [], choices: [], other: 'Green' },
        { questionId: 'q1', label: 'q1', optionIds: ['o1'], choices: [], other: 'Fig' },
        { questionId: 'q2', label: 'q2', optionIds: ['o1'], choices: [] },
      ]),
    ),
  ).toEqual({ action: 'accept', content: { q0: 'Green', q1: ['Pear', 'Fig'], q2: false } })
})

it('carries all Cursor picks into a mixed free text reply and declines without pretending to answer', () => {
  const ask = cursorAsk({
    toolCallId: 'tool',
    questions: [
      { id: 'target', prompt: 'Where?', options: [{ id: 'blue', label: 'Blue' }] },
      { id: 'when', prompt: 'When?' },
    ],
  })!.ask!
  const reply = ask.reply(
    result([
      { questionId: 'q0', label: 'Where?', optionIds: ['o0'], choices: [] },
      { questionId: 'q1', label: 'When?', optionIds: [], choices: [], other: 'Tomorrow' },
    ]),
  )
  expect(reply).toMatchObject({ outcome: { outcome: 'skipped', reason: expect.stringMatching(/target: Blue \(blue\).*when: Tomorrow/u) } })
  expect(ask.reply({ ...result([]), declined: true })).toMatchObject({ outcome: { outcome: 'skipped' } })
})

it('rejects invalid and ambiguous numbers even from a driver host that skipped validation', () => {
  const ask = elicitationAsk({
    mode: 'form',
    message: 'Number?',
    requestedSchema: { properties: { count: { type: 'integer', minimum: -1, maximum: 5 } }, required: ['count'] },
  })!
  const reply = (other: string) => ask.reply(result([{ questionId: 'q0', label: 'count', choices: [], other }]))
  for (const raw of ['', '  ', 'abc', '1.5', 'Infinity', '6', '-2', '0x01']) expect(reply(raw)).toEqual({ action: 'cancel' })
  expect(reply('0')).toEqual({ action: 'accept', content: { count: 0 } })
  expect(ask.reply({ ...result([]), declined: true })).toEqual({ action: 'decline' })
})

const form = (properties: Record<string, unknown>, required?: string[] | null) =>
  elicitationAsk({
    mode: 'form',
    message: 'm',
    requestedSchema: { type: 'object', properties, ...(required === undefined ? {} : { required }) },
  })
const only = (property: unknown) => form({ a: property })?.questions[0]

it('reads the limits of a field, and leaves out what it cannot read of them', () => {
  expect(only({ type: 'string', minLength: 3, maxLength: 40, format: 'email', pattern: '(a+)+$' })).toEqual({
    id: 'q0',
    label: 'a',
    minLength: 3,
    maxLength: 40,
    format: 'email',
    multiple: false,
    options: [],
  })
  const items = { type: 'string', enum: ['x', 'y', 'z'] }
  expect(only({ type: 'array', items, minItems: 1, maxItems: 2 })).toMatchObject({ multiple: true, minAnswers: 1, maxAnswers: 2 })
  const plain = only({ type: 'string' })
  // Nothing a card could show or a person could break: no limit at all.
  expect(only({ type: 'string', minLength: 0, maxLength: 9_000, format: 'phone' })).toEqual(plain)
  expect(only({ type: 'string', minLength: -1, maxLength: 'long', format: 7, default: { a: 1 } })).toEqual(plain)
  expect(
    only({
      type: 'string',
      title: null,
      description: null,
      enum: null,
      oneOf: null,
      minLength: null,
      maxLength: null,
      format: null,
      default: null,
    }),
  ).toEqual(plain)
  expect(form({ a: { type: 'string' } }, null)!.questions).toEqual([plain])
})

it('refuses a form whose limits no answer can keep to', () => {
  expect(only({ type: 'string', minLength: 5, maxLength: 4 })).toBeUndefined()
  expect(only({ type: 'string', minLength: 2_001 })).toBeUndefined()
  const items = { type: 'string', enum: ['x', 'y'] }
  expect(only({ type: 'array', items, minItems: 3 })).toBeUndefined()
  expect(only({ type: 'array', items, minItems: 2, maxItems: 1 })).toBeUndefined()
})

it('opens with the agent’s default chosen or written, and drops one that would not do as an answer', () => {
  const opens = (property: unknown) => {
    const { initialText, initialOptionIds } = only(property)!
    return initialText ?? initialOptionIds
  }
  expect(opens({ type: 'string', default: 'main' })).toBe('main')
  expect(opens({ type: 'integer', maximum: 5, default: 3 })).toBe('3')
  expect(opens({ type: 'boolean', default: true })).toEqual(['o0'])
  expect(opens({ type: 'boolean', default: false })).toEqual(['o1'])
  expect(opens({ type: 'string', enum: ['x', 'y'], default: 'y' })).toEqual(['o1'])
  expect(opens({ type: 'string', oneOf: [{ const: 'x', title: 'X' }], default: 'x' })).toEqual(['o0'])
  const items = { type: 'string', enum: ['x', 'y', 'z'] }
  expect(opens({ type: 'array', items, default: ['z', 'x', 'z'] })).toEqual(['o2', 'o0'])
  for (const unusable of [
    { type: 'string', default: 7 },
    { type: 'string', default: '  ' },
    { type: 'string', default: 'x'.repeat(2_001) },
    { type: 'string', maxLength: 3, default: 'main' },
    { type: 'string', format: 'date', default: 'tomorrow' },
    { type: 'integer', maximum: 5, default: 6 },
    { type: 'integer', default: '3' },
    { type: 'boolean', default: 'true' },
    { type: 'string', enum: ['x', 'y'], default: 'w' },
    { type: 'array', items, default: ['x', 'w'] },
    { type: 'array', items, maxItems: 1, default: ['x', 'y'] },
    { type: 'array', items, default: 'x' },
  ])
    expect([unusable, only(unusable) !== undefined, opens(unusable)]).toEqual([unusable, true, undefined])
})

it('gives up the proposed texts before a card too long for the Host', () => {
  const long = { type: 'string', title: 't'.repeat(900), default: '"'.repeat(2_000) }
  const many = Object.fromEntries(Array.from({ length: 10 }, (_, index) => [`f${index}`, long]))
  const { questions } = form(many)!
  expect(questions).toHaveLength(10)
  expect(questions.some(question => question.initialText !== undefined)).toBe(false)
  expect(form({ f0: long })!.questions[0]!.initialText).toBe(long.default)
})
