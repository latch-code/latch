import type { DispatchReview, DispatchSelection } from './agent-dispatch.ts'

/** Questions are private session detail, never part of a session-list snapshot. */
export interface AgentQuestion {
  dispatch?: DispatchReview
  /** The agent can continue without this answer and can withdraw the question. */
  nonBlocking?: true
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
    options: Array<{ id: string; label: string; description?: string }>
  }>
}

export interface QuestionAnswer {
  questionId: string
  optionIds: string[]
  other?: string
}

export interface QuestionSubmission {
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
