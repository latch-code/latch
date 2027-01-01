import { expect, it } from 'vitest'
import { questionProblem, type AgentQuestion } from '@latch-code/protocol'

type Field = AgentQuestion['questions'][number]

const text = (limits: Partial<Field> = {}): Field => ({ id: 'q0', label: 'Name', multiple: false, options: [], ...limits })
const picks = (limits: Partial<Field> = {}): Field => ({
  ...text({ multiple: true, ...limits }),
  options: ['a', 'b', 'c'].map(id => ({ id, label: id })),
})
const own = (other: string) => ({ optionIds: [], other })

it('holds words to their length in characters, and says nothing of an answer that was not given', () => {
  const field = text({ minLength: 2, maxLength: 3 })
  expect(questionProblem(field, own('a'))).toBe('length')
  expect(questionProblem(field, own('👍👍👍'))).toBeUndefined()
  expect(questionProblem(field, own('abcd'))).toBe('length')
  expect(questionProblem(field, own('  '))).toBeUndefined()
  expect(questionProblem(field, { optionIds: [] })).toBeUndefined()
})

it.each([
  ['email', 'a@example.com', 'a.example.com'],
  ['uri', 'https://example.com/x', 'example.com/x'],
  ['date', '2026-02-28', '2026-02-30'],
  ['date-time', '2026-02-28T10:00:00Z', '2026-02-28'],
] as const)('reads words as the %s they are meant to be', (format, good, bad) => {
  expect(questionProblem(text({ format }), own(good))).toBeUndefined()
  expect(questionProblem(text({ format }), own(bad))).toBe('format')
})

it('counts choices and the words beside them, only where several may be chosen', () => {
  const field = picks({ minAnswers: 2, maxAnswers: 2 })
  expect(questionProblem(field, { optionIds: ['a'] })).toBe('count')
  expect(questionProblem(field, { optionIds: ['a'], other: 'd' })).toBeUndefined()
  expect(questionProblem(field, { optionIds: ['a', 'b', 'c'] })).toBe('count')
  expect(questionProblem(picks({ multiple: false, minAnswers: 2 }), { optionIds: ['a'] })).toBeUndefined()
})

it('keeps numbers in range, and leaves a remark beside a choice alone', () => {
  const number = text({ input: 'integer', minimum: 1, maximum: 5 })
  expect(questionProblem(number, own('5'))).toBeUndefined()
  expect(questionProblem(number, own('6'))).toBe('number')
  expect(questionProblem(picks({ multiple: false, input: 'note', maxLength: 1 }), { optionIds: ['a'], other: 'a remark' })).toBeUndefined()
})
