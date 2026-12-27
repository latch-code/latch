import {
  asyncQuestionStart,
  formatQuestionReply,
  looksSecret,
  SESSION_PROMPT_CHARS,
  type AgentQuestion,
  type Message,
  type QuestionResult,
  type TaskDetail,
} from '@latch-code/protocol'
import { canonicalJson, maskKnownSecrets, sha256Hex } from '@latch-code/core/node-kit'
import { AppError, type PromptOptions } from '@latch-code/sdk'

/** Separate from tool RPCs. The identity stays the same when the target changes at the end of a run. */
export const ASYNC_QUESTION = 'question-async-'
export function asyncQuestionId(sessionId: string, messageId: string): string {
  return ASYNC_QUESTION + sha256Hex(canonicalJson([sessionId, messageId]))
}

export function targetChanged(): AppError {
  return new AppError(409, 'question-target-changed', '未发送回答。请核对当前轮次后重新提交。')
}

export function asyncQuestion(detail: TaskDetail, answered: (id: string) => boolean): AgentQuestion | undefined {
  const { messages, summary } = detail
  if (
    summary.archived
    || detail.contextCleared
    || !summary.runId
    || (summary.status !== 'idle' && summary.status !== 'running' && summary.status !== 'waiting-approval')
  )
    return undefined
  // A regular prompt closes the previous set. Answer turns leave sibling groups available.
  const start = asyncQuestionStart(messages, summary.runId)
  if (start < 0) return undefined
  for (let i = start + 1; i < messages.length; i++) {
    const row = messages[i]
    if (row.role !== 'assistant' || row.imported || !row.suggestedQuestions?.length) continue
    const id = asyncQuestionId(summary.id, row.id)
    if (answered(id)) continue
    // Surface one group at a time. It never contributes to board counts or blocks another prompt.
    return {
      id,
      toolCallId: row.id,
      prompt: '',
      state: 'pending',
      nonBlocking: true,
      canDecline: true,
      asyncReply: summary.status === 'idle' ? 'new-turn' : summary.runId,
      questions: asyncFields(row.suggestedQuestions),
    }
  }
  return undefined
}

export function asyncFields(questions: NonNullable<Message['suggestedQuestions']>): AgentQuestion['questions'] {
  return questions.map(({ title, options }, index) => ({
    id: 'q' + index,
    label: title,
    multiple: false,
    optional: true,
    options: options.map((label, at) => ({ id: 'o' + at, label })),
  }))
}

export interface AsyncDelivery {
  requestId: string
  prompt: string
  questionReply: NonNullable<PromptOptions['questionReply']>
}

/** Keep the transcript readable. Only the driver adds the native correlation envelope, never the client. */
export function asyncDelivery(messageId: string, target: string, value: QuestionResult): AsyncDelivery {
  if (!value.answers.length) throw new AppError(400, 'question-invalid', '请至少回答一题，或选择整组不回答。')
  const answers = value.answers.map(item => ({ index: Number(item.questionId.slice(1)), answer: item.other ?? item.choices[0] }))
  const prompt = formatQuestionReply(value.answers.map((item, i) => ({ question: item.label, answer: answers[i].answer })))
  if (prompt.length > SESSION_PROMPT_CHARS || looksSecret(prompt) || maskKnownSecrets(prompt) !== prompt)
    throw new AppError(400, 'question-invalid', '请缩短回答并移除可能的密钥或凭据。')
  return { requestId: value.requestId, prompt, questionReply: { messageId, target, answers } }
}
