import { questionProblem, type AgentQuestion, type QuestionAnswer } from '@latch-code/protocol'
import { defineCopy, formatNumber } from '../core/i18n.ts'

type Field = AgentQuestion['questions'][number]
type Answer = Pick<QuestionAnswer, 'optionIds' | 'other'>

const COPY = defineCopy(
  {
    integer: '请填写整数',
    number: '请填写数字',
    min: (n: number) => `最小值 ${formatNumber(n)}`,
    max: (n: number) => `最大值 ${formatNumber(n)}`,
    exactly: (n: number) => `选 ${formatNumber(n)} 项`,
    between: (min: number, max: number) => `选 ${formatNumber(min)}–${formatNumber(max)} 项`,
    atLeast: (n: number) => `至少选 ${formatNumber(n)} 项`,
    atMost: (n: number) => `最多选 ${formatNumber(n)} 项`,
    lengthExactly: (n: number) => `${formatNumber(n)} 个字`,
    lengthBetween: (min: number, max: number) => `${formatNumber(min)}–${formatNumber(max)} 个字`,
    lengthAtLeast: (n: number) => `至少 ${formatNumber(n)} 个字`,
    lengthAtMost: (n: number) => `最多 ${formatNumber(n)} 个字`,
    email: '请填写邮箱地址',
    uri: '请填写完整网址',
    date: '请填写日期',
    'date-time': '请填写日期和时间',
  },
  {
    integer: 'Enter an integer',
    number: 'Enter a number',
    min: (n: number) => `Minimum ${formatNumber(n)}`,
    max: (n: number) => `Maximum ${formatNumber(n)}`,
    exactly: (n: number) => `Choose ${formatNumber(n)}`,
    between: (min: number, max: number) => `Choose ${formatNumber(min)}–${formatNumber(max)}`,
    atLeast: (n: number) => `Choose at least ${formatNumber(n)}`,
    atMost: (n: number) => `Choose at most ${formatNumber(n)}`,
    lengthExactly: (n: number) => `Exactly ${formatNumber(n)} characters`,
    lengthBetween: (min: number, max: number) => `${formatNumber(min)}–${formatNumber(max)} characters`,
    lengthAtLeast: (n: number) => `At least ${formatNumber(n)} characters`,
    lengthAtMost: (n: number) => `At most ${formatNumber(n)} characters`,
    email: 'Enter an email address',
    uri: 'Enter a full URL',
    date: 'Enter a date',
    'date-time': 'Enter a date and time',
  },
)

/** The Host takes no longer answer than this, so an agent's own limit above it says nothing to the person. */
export const ANSWER_LENGTH = 2000

const isNumber = (field: Field) => field.input === 'integer' || field.input === 'number'
/** Length and format are limits of a field of words, not of a remark beside a choice. */
export const answerFormat = (field: Field) => (isNumber(field) || field.input === 'note' || field.options.length ? undefined : field.format)

/** What the agent asks of an answer, before there is one. */
export function limitHint(field: Field): string | undefined {
  if (isNumber(field))
    return [
      field.input === 'integer' ? COPY.integer : COPY.number,
      field.minimum === undefined ? '' : COPY.min(field.minimum),
      field.maximum === undefined ? '' : COPY.max(field.maximum),
    ]
      .filter(Boolean)
      .join(' · ')
  if (field.multiple) {
    const min = (field.minAnswers ?? 0) > 1 ? field.minAnswers : undefined
    const max = field.maxAnswers
    if (min !== undefined && max !== undefined) return min === max ? COPY.exactly(min) : COPY.between(min, max)
    return min !== undefined ? COPY.atLeast(min) : max === undefined ? undefined : COPY.atMost(max)
  }
  if (field.input === 'note' || field.options.length) return undefined
  const min = (field.minLength ?? 0) > 1 ? field.minLength : undefined
  const max = field.maxLength !== undefined && field.maxLength < ANSWER_LENGTH ? field.maxLength : undefined
  const length =
    min !== undefined && max !== undefined
      ? min === max
        ? COPY.lengthExactly(min)
        : COPY.lengthBetween(min, max)
      : min !== undefined
        ? COPY.lengthAtLeast(min)
        : max === undefined
          ? undefined
          : COPY.lengthAtMost(max)
  return [field.format && COPY[field.format], length].filter(Boolean).join(' · ') || undefined
}

/** Which limit this answer breaks, in the words the hint used for it. */
export function limitProblem(field: Field, answer: Answer): string | undefined {
  const problem = questionProblem(field, answer)
  if (problem === undefined) return undefined
  if (problem === 'number') return limitHint(field)
  if (problem === 'format') return COPY[field.format!]
  const own = answer.other?.trim()
  if (problem === 'count') {
    const few = answer.optionIds.length + (own ? 1 : 0) < (field.minAnswers ?? 0)
    return few ? COPY.atLeast(field.minAnswers!) : COPY.atMost(field.maxAnswers!)
  }
  return [...(own ?? '')].length < (field.minLength ?? 0) ? COPY.lengthAtLeast(field.minLength!) : COPY.lengthAtMost(field.maxLength!)
}

const two = (n: number) => String(n).padStart(2, '0')
/** A moment as the field for a local date and time holds it. Anything else is empty there. */
export function localMoment(text: string): string {
  const at = new Date(text)
  if (!text || Number.isNaN(at.getTime())) return ''
  return `${String(at.getFullYear()).padStart(4, '0')}-${two(at.getMonth() + 1)}-${two(at.getDate())}T${two(at.getHours())}:${two(at.getMinutes())}`
}
/** What that field holds as the moment the agent reads: with seconds and this device's offset, so it means one instant. */
export function zonedMoment(local: string): string {
  const at = new Date(local)
  if (!local || Number.isNaN(at.getTime())) return ''
  const offset = -at.getTimezoneOffset()
  const size = Math.abs(offset)
  return `${local.length === 16 ? `${local}:00` : local}${offset < 0 ? '-' : '+'}${two(Math.floor(size / 60))}:${two(size % 60)}`
}
