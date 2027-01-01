import type { DispatchReview, DispatchSelection } from './agent-dispatch.ts'
import type { Message } from './sessions.ts'

/** Questions are private session detail, never part of a session-list snapshot. */
export interface AgentQuestion {
  dispatch?: DispatchReview
  /** The agent can continue without this answer and can withdraw the question. */
  nonBlocking?: true
  /** A message reply, never an outstanding tool call. Pin to this run or explicitly consent to a new turn. */
  asyncReply?: string
  /** A decline is an explicit answer to the entire form, distinct from stopping its run. */
  canDecline?: true
  id: string
  toolCallId: string
  prompt: string
  state: 'pending' | 'answering'
  questions: Array<{
    id: string
    label: string
    multiple: boolean
    optional?: true
    /** Absent keeps the original choice-or-text behavior. Notes can accompany one choice. */
    input?: 'options' | 'note' | 'integer' | 'number'
    minimum?: number
    maximum?: number
    initialText?: string
    /** Options that are chosen when the card opens, as the agent proposed. */
    initialOptionIds?: string[]
    /** Limits of an answer in the person's own words, in characters. */
    minLength?: number
    maxLength?: number
    /** What the agent will read those words as. */
    format?: 'email' | 'uri' | 'date' | 'date-time'
    /** With `multiple`: how many answers it takes, the person's own words counted as one. */
    minAnswers?: number
    maxAnswers?: number
    options: Array<{ id: string; label: string; description?: string }>
  }>
}

export interface QuestionAnswer {
  questionId: string
  optionIds: string[]
  other?: string
}

export interface QuestionSubmission {
  /** Echo the target shown at submission time, even when retrying after the turn ended. */
  asyncReply?: string
  dispatch?: DispatchSelection
  decline?: true
  requestId: string
  answers: QuestionAnswer[]
}

export interface QuestionReceipt {
  answered: true
  questionId: string
  requestId: string
}

/** The builtin tool's committed result; the chosen labels remain readable after its pending card disappears. */
export interface QuestionResult {
  kind: 'latch.question-result'
  requestId: string
  declined?: true
  /** `optionIds`: what was chosen, by ID (Hosts before it gave only the labels). */
  answers: Array<{ questionId: string; label: string; optionIds?: string[]; choices: string[]; other?: string }>
}

/** Decimal input only. Empty, non-finite and unsafe integer values must never be converted silently. */
export function questionNumber(
  field: Pick<AgentQuestion['questions'][number], 'input' | 'minimum' | 'maximum'>,
  text: string | undefined,
): number | undefined {
  if (!text || !/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/iu.test(text.trim())) return undefined
  const value = Number(text)
  if (!Number.isFinite(value) || (field.input === 'integer' && !Number.isSafeInteger(value))) return undefined
  if ((field.minimum !== undefined && value < field.minimum) || (field.maximum !== undefined && value > field.maximum)) return undefined
  return value
}

const FORMATS: Record<NonNullable<AgentQuestion['questions'][number]['format']>, (text: string) => boolean> = {
  email: text => /^[^\s@]+@[^\s@]+$/u.test(text),
  uri: text => /^[a-z][a-z0-9+.-]*:\S+$/iu.test(text),
  date: text => /^\d{4}-\d{2}-\d{2}$/u.test(text) && new Date(`${text}T00:00:00Z`).toJSON()?.startsWith(text) === true,
  'date-time': text => /^\d{4}-\d{2}-\d{2}T\S+$/iu.test(text) && !Number.isNaN(Date.parse(text)),
}

/** Which of the agent's own limits an answer breaks. Undefined: none, though a required question may still lack one. */
export function questionProblem(
  field: AgentQuestion['questions'][number],
  answer: Pick<QuestionAnswer, 'optionIds' | 'other'>,
): 'number' | 'count' | 'length' | 'format' | undefined {
  const own = answer.other?.trim()
  const count = answer.optionIds.length + (own ? 1 : 0)
  if (!count) return undefined
  if (field.input === 'integer' || field.input === 'number') return questionNumber(field, own) === undefined ? 'number' : undefined
  if (field.multiple && (count < (field.minAnswers ?? 0) || count > (field.maxAnswers ?? Infinity))) return 'count'
  // The limits are for the field of words itself, not for a remark beside a choice.
  if (!own || field.input === 'note' || field.options.length) return undefined
  const length = [...own].length
  if (length < (field.minLength ?? 0) || length > (field.maxLength ?? Infinity)) return 'length'
  return field.format && !FORMATS[field.format](own) ? 'format' : undefined
}

/** Human-readable history for an async reply. The wire derives its correlation IDs from the original assistant row. */
export function formatQuestionReply(entries: readonly { question: string; answer: string }[]): string {
  return entries.map(({ question, answer }) => `> ${question.replace(/[\r\n]+/gu, ' ')}\n\n${answer}`).join('\n\n')
}

/** Follow-up answer turns leave sibling groups open. A fresh user prompt ends the preceding set of questions. */
export function asyncQuestionStart(
  messages: readonly Pick<Message, 'role' | 'steered' | 'turnId' | 'questionReplyTo'>[],
  runId?: string,
): number {
  if (!runId) return -1
  let found = false
  for (let index = messages.length - 1; index >= 0; index--) {
    const row = messages[index]
    if (row.role !== 'user' || row.steered) continue
    if (!found && row.turnId !== runId) return -1
    found = true
    if (!row.questionReplyTo) return index
  }
  return -1
}
