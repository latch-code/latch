import { randomUUID } from 'node:crypto'
import { readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import {
  TEAM_LIMITS,
  looksSecret,
  refusedBeforeAccepting,
  type Message,
  questionProblem,
  type AgentQuestion,
  type DispatchReview,
  type DispatchSelection,
  type QuestionReceipt,
  type QuestionResult,
  type TaskDetail,
} from '@latch-code/protocol'
import { AppError, type RowSelection } from '@latch-code/sdk'
import { canonicalJson, frozenRows, maskKnownSecrets, sha256Hex, writeFileAtomic } from '@latch-code/core/node-kit'
import type { DeviceCaller } from './routes/registry.ts'
import {
  ASYNC_QUESTION,
  asyncQuestion,
  asyncQuestionId,
  asyncDelivery,
  asyncFields,
  targetChanged,
  type AsyncDelivery,
} from './async-questions.ts'
import { isDeepFrozen } from './task-content.ts'
import { dispatchProfileSchema } from './custom-agents.ts'

const key = z.string().regex(/^[A-Za-z0-9_-]{1,80}$/u)
const id = z.string().min(1).max(256)
const optionSchema = z.strictObject({ id: key, label: z.string().trim().min(1).max(500), description: z.string().max(500).optional() })
const questionSchema = z.strictObject({
  id: key,
  label: z.string().trim().min(1).max(1000),
  multiple: z.boolean().default(false),
  // None: a question answered only in the person's own words (an agent's free-text field).
  options: z.array(optionSchema).max(20),
})
const inputSchema = z.strictObject({ prompt: z.string().trim().min(1).max(2000), questions: z.array(questionSchema).min(1).max(10) })
const limit = z.number().int().nonnegative().max(2000).optional()
// The driver can withdraw a form at any time. Its extra constraints only live with the pending request;
// recovery never reopens one, and older Hosts can still verify the committed result in the same record.
const formSchema = inputSchema.extend({
  canDecline: z.literal(true).optional(),
  nonBlocking: z.literal(true).optional(),
  questions: z
    .array(
      questionSchema.extend({
        optional: z.literal(true).optional(),
        input: z.enum(['options', 'note', 'integer', 'number']).optional(),
        minimum: z.number().min(Number.MIN_SAFE_INTEGER).max(Number.MAX_SAFE_INTEGER).optional(),
        maximum: z.number().min(Number.MIN_SAFE_INTEGER).max(Number.MAX_SAFE_INTEGER).optional(),
        initialText: z.string().max(2000).optional(),
        initialOptionIds: z.array(key).max(20).optional(),
        minLength: limit,
        maxLength: limit,
        format: z.enum(['email', 'uri', 'date', 'date-time']).optional(),
        minAnswers: limit,
        maxAnswers: limit,
      }),
    )
    .min(1)
    .max(10),
})
type Form = z.infer<typeof formSchema>

/** A choice the card cannot open with is left out: the question stands without it. */
function openable({ initialOptionIds, ...field }: Form['questions'][number]): Form['questions'][number] {
  const ids = new Set(initialOptionIds)
  const usable =
    ids.size > 0
    && ids.size === initialOptionIds!.length
    && (field.multiple || ids.size === 1)
    && [...ids].every(optionId => field.options.some(option => option.id === optionId))
    && !questionProblem(field, { optionIds: [...ids] })
  return usable ? { ...field, initialOptionIds } : field
}
/** What a task card hands back, from an answer to the Agent's card or from the person's own press on it. */
export const dispatchSelectionSchema = z.strictObject({
  tasks: z.array(
    z.strictObject({
      id: key,
      worktree: z.boolean(),
      returnScope: z.enum(['summary', 'summary-and-evidence', 'none']),
      roles: z
        .array(
          z.strictObject({
            id: key,
            profile: dispatchProfileSchema,
            goal: z.string().trim().min(1).max(TEAM_LIMITS.promptChars).optional(),
          }),
        )
        .min(1)
        .max(TEAM_LIMITS.members + 1),
    }),
  ),
  excluded: z.array(key).optional(),
  consulted: z.array(key).optional(),
  allowAdditions: z.literal(true).optional(),
  remember: z.boolean().optional(),
})
export const questionSubmissionSchema = z
  .strictObject({
    dispatch: dispatchSelectionSchema.optional(),
    decline: z.literal(true).optional(),
    requestId: z.string().uuid(),
    answers: z
      .array(z.strictObject({ questionId: key, optionIds: z.array(key).max(20), other: z.string().trim().min(1).max(2000).optional() }))
      .max(10),
  })
  .refine(value => (value.decline ? !value.answers.length && !value.dispatch : value.answers.length > 0))
const asyncSubmission = questionSubmissionSchema.safeExtend({ asyncReply: z.string().min(1).max(128), dispatch: z.never().optional() })

const FORMAT_NAMES = {
  email: '邮箱地址',
  uri: '完整的链接，如 https://example.com',
  date: '日期，如 2026-01-31',
  'date-time': '日期和时间，如 2026-01-31T09:00:00Z',
} as const

/** What to say of an answer outside the agent's own limits. */
function problemText(
  field: AgentQuestion['questions'][number],
  answer: { optionIds: string[]; other?: string | undefined },
): string | undefined {
  const range = (least = 0, most = 0) =>
    least && most ? ` ${least === most ? most : `${least}–${most}`} ` : least ? `至少 ${least} ` : `最多 ${most} `
  switch (questionProblem(field, answer)) {
    case 'number':
      return field.input === 'integer' ? '请填写范围内的整数' : '请填写范围内的数字'
    case 'count':
      return `请选择${range(field.minAnswers, field.maxAnswers)}项`
    case 'length':
      return `请填写${range(field.minLength, field.maxLength)}个字`
    case 'format':
      return `请填写${FORMAT_NAMES[field.format!]}`
    default:
      return undefined
  }
}

function checkedResult(
  input: z.infer<typeof questionSubmissionSchema>,
  questions: AgentQuestion['questions'],
  canDecline?: boolean,
): QuestionResult {
  const answers = new Map(input.answers.map(answer => [answer.questionId, answer]))
  if (input.decline && !canDecline) throw new AppError(400, 'question-invalid', '这个问题不能跳过')
  const fields: AgentQuestion['questions'] = input.decline ? [] : questions
  if (
    answers.size !== input.answers.length
    || input.answers.some(answer => !fields.some(field => field.id === answer.questionId))
    || fields.some(field => !field.optional && !answers.has(field.id))
  )
    throw new AppError(400, 'question-invalid', '请回答每一道问题')
  return {
    kind: 'latch.question-result',
    requestId: input.requestId,
    ...(input.decline ? { declined: true as const } : {}),
    answers: fields.flatMap(question => {
      const answer = answers.get(question.id)
      if (question.optional && (!answer || (!answer.optionIds.length && !answer.other))) return []
      if (
        !answer
        || new Set(answer.optionIds).size !== answer.optionIds.length
        || (!question.multiple && answer.optionIds.length + (answer.other && question.input !== 'note' ? 1 : 0) > 1)
        || (question.input === 'options' && answer.other !== undefined)
        || answer.optionIds.length + (answer.other ? 1 : 0) === 0
        || answer.optionIds.some(id => !question.options.some(option => option.id === id))
      )
        throw new AppError(400, 'question-invalid', '请选择有效选项；选择其他时请填写内容')
      const problem = problemText(question, answer)
      if (problem) throw new AppError(400, 'question-invalid', problem)
      if (answer.other && (looksSecret(answer.other) || maskKnownSecrets(answer.other) !== answer.other))
        throw new AppError(400, 'question-invalid', '回答可能含有密钥或凭据，请移除后再提交')
      return {
        questionId: question.id,
        label: question.label,
        optionIds: [...answer.optionIds],
        choices: answer.optionIds.map(id => question.options.find(option => option.id === id)!.label),
        ...(answer.other ? { other: answer.other } : {}),
      }
    }),
  }
}

const recordSchema = z.strictObject({
  id,
  sessionId: id,
  toolCallId: id,
  state: z.enum(['pending', 'answering', 'answered', 'closed']),
  input: inputSchema.optional(),
  deviceId: id.optional(),
  requestId: z.string().uuid().optional(),
  hash: z
    .string()
    .regex(/^[a-f0-9]{64}$/u)
    .optional(),
  result: z.string().max(100_000).optional(),
})
const JOURNAL_BYTES = 128 * 1024 * 1024
// Each record is read on its own: one that cannot be read is skipped, never a reason the Host cannot start.
const fileSchema = z.strictObject({ version: z.literal(1), items: z.array(z.unknown()).max(100_000) })
type Record = z.infer<typeof recordSchema>
/** Only retain the selected IDs and user text. Reconstruct labels from the matching row, never from a client. */
function savedReply(item: Record, row: Message) {
  if (!item.result || !row.suggestedQuestions || row.id !== item.toolCallId) return undefined
  try {
    const input = asyncSubmission.parse(JSON.parse(item.result))
    if (input.requestId !== item.requestId || sha256Hex(canonicalJson(input)) !== item.hash) return undefined
    return { target: input.asyncReply, value: checkedResult(input, asyncFields(row.suggestedQuestions), true) }
  } catch {
    return undefined
  }
}

/** Recover only from a durable, explicitly correlated user row. Text alone is not evidence of delivery. */
function replyRecorded(messages: Message[], item: Record): boolean {
  const at = messages.findIndex(row => row.id === item.toolCallId && row.role === 'assistant')
  if (at < 0) return false
  const prior = savedReply(item, messages[at])
  if (!prior || prior.value.declined) return false
  const sent = messages.find((row, i) => i > at && row.role === 'user' && row.requestId === item.requestId)
  if (
    !sent
    || sent.questionReplyTo !== item.toolCallId
    || Boolean(sent.steered) !== (prior.target !== 'new-turn')
    || sent.steerDelivery === 'unknown'
    || sent.steerDelivery === 'not-delivered'
  )
    return false
  const { prompt } = asyncDelivery(item.toolCallId, prior.target, prior.value)
  return sent.text === prompt || sent.text.endsWith('\n\n' + prompt)
}

interface Accepted {
  caller: DeviceCaller
  requestId: string
  selection: DispatchSelection | undefined
}
interface Review {
  plan: DispatchReview
  validate(choice: DispatchSelection, caller: DeviceCaller): void
}
interface Flight {
  form?: Form
  review?: Review & { accepted?: Accepted }
  signal: AbortSignal
  resolve(value: { text: string }): void
  reject(error: Error): void
  cleanup(): void
}
interface ReceiptFlight {
  promise: Promise<QuestionReceipt>
  resolve(value: QuestionReceipt): void
  reject(error: Error): void
}
export interface QuestionsOptions {
  dataDir: string
  changed(sessionId: string): void
  detail(sessionId: string): Promise<TaskDetail>
  rows(sessionId: string, selection: RowSelection): Promise<Pick<TaskDetail, 'messages'>>
  /** The Host log: only counts and fixed words, never a record's content. */
  log?: (text: string) => void
}

/** Tool answers wait for a committed result. A dispatch review records the decision before handing off to the launcher. */
export class Questions {
  private readonly active = new Map<string, Record[]>()
  private serial: Promise<void> = Promise.resolve()
  private readonly flights = new Map<string, Flight>()
  private readonly replyFlights = new Map<string, Promise<QuestionReceipt>>()
  private readonly receipts = new Map<string, ReceiptFlight>()
  private stopped = false
  private constructor(
    private readonly options: QuestionsOptions,
    private items: Map<string, Record>,
  ) {
    this.indexActive()
  }

  /** Keep reads proportional to this session's live questions, independent of other sessions and retained receipts. */
  private indexActive(): void {
    this.active.clear()
    for (const item of this.items.values()) {
      if (!item.input || (item.state !== 'pending' && item.state !== 'answering')) continue
      const group = this.active.get(item.sessionId)
      if (group) group.push(item)
      else this.active.set(item.sessionId, [item])
    }
  }

  static async open(options: QuestionsOptions): Promise<Questions> {
    let items: Record[] = []
    const path = join(options.dataDir, 'questions.json')
    try {
      if ((await stat(path)).size > JOURNAL_BYTES) throw new Error('question file too large')
      const seen = new Set<string>()
      let skipped = 0
      for (const raw of fileSchema.parse(JSON.parse(await readFile(path, 'utf8'))).items) {
        const read = recordSchema.safeParse(raw)
        if (!read.success || seen.has(read.data.id)) {
          skipped++
          continue
        }
        seen.add(read.data.id)
        items.push(read.data)
      }
      if (skipped) options.log?.(`问答记录中有 ${skipped} 条无法读取，已跳过`)
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT'))
        throw new AppError(500, 'questions-corrupt', '问答记录无法读取，原文件已保留；修复后再启动 Host')
    }
    return new Questions(options, new Map(items.map(item => [item.id, item])))
  }

  /** Whether the call that asked got the answer and has it in the session's record. */
  private async resultRecorded({ sessionId, toolCallId, result }: Record): Promise<boolean> {
    const id = `tool:${toolCallId}`
    const message = (await this.options.rows(sessionId, { id })).messages.find(message => message.id === id)
    return message?.state === 'completed' && message.tool?.output === result
  }

  async reconcile(): Promise<void> {
    await this.lock(async () => {
      const next = new Map(this.items)
      for (const item of next.values()) {
        if (item.state !== 'pending' && item.state !== 'answering') continue
        if (item.id.startsWith(ASYNC_QUESTION)) {
          if (
            await this.options
              .rows(item.sessionId, 'spoken')
              .then(({ messages }) => replyRecorded(messages, item))
              .catch(() => false)
          )
            next.set(item.id, { ...item, state: 'answered' })
          continue
        }
        let committed = false
        if (item.state === 'answering' && item.result) {
          committed = await this.resultRecorded(item).catch(() => false)
        }
        next.set(item.id, { ...item, state: committed ? 'answered' : 'closed', input: undefined, result: undefined })
      }
      await this.commit(next)
    })
  }

  view(sessionId: string): AgentQuestion[] {
    const blocking: AgentQuestion[] = [],
      background: AgentQuestion[] = []
    for (const item of this.active.get(sessionId) ?? []) {
      const flight = this.flights.get(item.id)
      if (!item.input || (item.state !== 'pending' && item.state !== 'answering')) continue
      const list = flight?.form?.nonBlocking ? background : blocking
      list.push({
        id: item.id,
        toolCallId: item.toolCallId,
        state: item.state,
        ...structuredClone(flight?.form ?? item.input),
        ...(flight?.review ? { dispatch: flight.review.plan } : {}),
      })
    }
    return background.length ? blocking.concat(background) : blocking
  }

  private history = new WeakMap<Message[], { sessionId: string; messages: Message[] }>()
  private readonly replies = new WeakMap<Message, { sessionId: string; questionId: string; item?: Record; visible: Message }>()

  /** Preserve unchanged row identities across appends. Only the matched receipt can change a frozen row's answer. */
  private visibleReply(sessionId: string, row: Message, immutable: boolean): Message {
    const previous = this.replies.get(row)
    const questionId = previous?.sessionId === sessionId ? previous.questionId : asyncQuestionId(sessionId, row.id)
    const item = this.items.get(questionId)
    if (previous?.questionId === questionId && previous.item === item) return previous.visible
    const saved = item?.state === 'answered' && item.sessionId === sessionId ? savedReply(item, row) : undefined
    if (!saved && !row.suggestedItemId) return row
    const { suggestedItemId: _native, ...visible } = row
    if (saved) {
      const { answers, declined } = saved.value
      visible.suggestedAnswer = { answers, ...(declined ? { declined } : {}) }
    }
    if (immutable) this.replies.set(row, { sessionId, questionId, item, visible })
    return visible
  }

  /** Attach committed replies to the original message, including when reading older pages. */
  withReplies(sessionId: string, rows: Message[]): Message[] {
    const previous = this.history.get(rows)
    if (previous?.sessionId === sessionId) return previous.messages
    const immutable = isDeepFrozen(rows)
    let updated: Message[] | undefined
    for (let index = 0; index < rows.length; index++) {
      const row = rows[index]
      if (!row.suggestedQuestions?.length || row.role !== 'assistant') continue
      const visible = this.visibleReply(sessionId, row, immutable)
      if (visible === row) continue
      updated ??= rows.slice()
      updated[index] = visible
    }
    if (!immutable) return updated ?? rows
    // Preserve the pagination and delta fast path, including the new answer's nested arrays.
    const messages = updated ? (frozenRows(updated, rows) as Message[]) : rows
    this.history.set(rows, { sessionId, messages })
    return messages
  }

  replyCard(detail: TaskDetail): AgentQuestion | undefined {
    const card = asyncQuestion(detail, questionId => this.items.get(questionId)?.state === 'answered')
    if (card && this.items.get(card.id)?.state === 'answering') card.state = 'answering'
    return card
  }

  /** List and board reads need the wait count, never a deep copy of the private question contents. */
  count(sessionId: string, scope: 'all' | 'blocking' = 'all'): number {
    const group = this.active.get(sessionId)
    if (!group) return 0
    if (scope === 'all') return group.length
    let count = 0
    for (const item of group) if (!this.flights.get(item.id)?.form?.nonBlocking) count++
    return count
  }

  hasBlockingPending(sessionId: string): boolean {
    return this.active.get(sessionId)?.some(item => item.state === 'pending' && !this.flights.get(item.id)?.form?.nonBlocking) ?? false
  }

  /** Only a blocking question needs an attention notice. Never copy the form or its answer into a notice. */
  waiting(sessionId: string): Pick<AgentQuestion, 'id' | 'state' | 'prompt'>[] {
    const pending: Pick<AgentQuestion, 'id' | 'state' | 'prompt'>[] = []
    for (const item of this.active.get(sessionId) ?? []) {
      if (item.state !== 'pending' || !item.input || this.flights.get(item.id)?.form?.nonBlocking) continue
      pending.push({ id: item.id, state: item.state, prompt: item.input.prompt })
    }
    return pending
  }

  /** Where one question stands, also after it left `view`; undefined once its session was forgotten. */
  stateOf(questionId: string): Record['state'] | undefined {
    return this.items.get(questionId)?.state
  }

  async ask(args: unknown, context: { sessionId: string; callId: string; signal: AbortSignal }): Promise<{ text: string }> {
    return this.publish(args, context)
  }

  async askHarness(args: unknown, context: { sessionId: string; callId: string; signal: AbortSignal }): Promise<{ text: string }> {
    const read = formSchema.parse(args)
    const form: Form = { ...read, questions: read.questions.map(openable) }
    if (
      form.questions.some(
        item => item.initialText && (looksSecret(item.initialText) || maskKnownSecrets(item.initialText) !== item.initialText),
      )
    )
      throw new AppError(400, 'question-invalid', '预填回答可能含有密钥或凭据，已跳过')
    const questions = form.questions.map(({ id: fieldId, label, multiple, options }) => ({ id: fieldId, label, multiple, options }))
    return this.publish({ prompt: form.prompt, questions }, context, undefined, form)
  }

  /** Only this Host path can issue a dispatch review. The model never sees the submitted configuration as a prompt. */
  async reviewDispatch(sessionId: string, signal: AbortSignal, review: Review) {
    const flight: Review & { accepted?: Accepted } = { ...review }
    await this.publish(
      {
        prompt: review.plan.consultations?.length ? '确认本次分工' : '确认派活',
        questions: [
          {
            id: 'dispatch',
            label: '确认派活',
            options: [
              { id: 'confirm', label: '确认派活' },
              { id: 'cancel', label: '取消派活' },
            ],
          },
        ],
      },
      { sessionId, signal, callId: `dispatch-${randomUUID()}` },
      flight,
    )
    if (!flight.accepted) throw new AppError(409, 'question-closed', '本次派活已结束')
    return flight.accepted
  }

  private async publish(
    args: unknown,
    context: { sessionId: string; callId: string; signal: AbortSignal },
    review?: Review,
    form?: Form,
  ): Promise<{ text: string }> {
    const input = inputSchema.parse(args)
    // What the record keeps must read back: a call ID it could not store would make the file unreadable.
    if (!id.safeParse(context.callId).success || !id.safeParse(context.sessionId).success)
      throw new AppError(400, 'question-invalid', '提问的调用标识过长')
    if (
      JSON.stringify(form ?? input).length > 32_000
      || new Set(input.questions.map(question => question.id)).size !== input.questions.length
      || input.questions.some(question => new Set(question.options.map(option => option.id)).size !== question.options.length)
    )
      throw new AppError(400, 'question-invalid', '问题过长或包含重复标识')
    const questionId = `question-${randomUUID()}`
    let resolve!: Flight['resolve'], reject!: Flight['reject']
    const result = new Promise<{ text: string }>((yes, no) => {
      resolve = yes
      reject = no
    })
    // An abort can win while the publication is still waiting for disk I/O.
    void result.catch(() => undefined)
    const abort = () => {
      reject(new AppError(409, 'question-closed', '本次提问已结束'))
      void this.withdraw(questionId).catch(() => undefined)
    }
    const flight: Flight = {
      ...(review ? { review } : {}),
      ...(form ? { form } : {}),
      signal: context.signal,
      resolve,
      reject,
      cleanup: () => context.signal.removeEventListener('abort', abort),
    }
    this.flights.set(questionId, flight)
    context.signal.addEventListener('abort', abort, { once: true })
    try {
      await this.lock(async () => {
        context.signal.throwIfAborted()
        if (this.stopped) throw new AppError(503, 'host-closing', 'Host 正在停止')
        if (this.items.size >= 100_000 || this.flights.size > 128)
          throw new AppError(409, 'questions-full', '问答记录已满，请删除不需要的旧会话后重试')
        const next = new Map(this.items)
        next.set(questionId, { id: questionId, sessionId: context.sessionId, toolCallId: context.callId, input, state: 'pending' })
        await this.commit(next)
        context.signal.throwIfAborted()
        this.options.changed(context.sessionId)
      })
      return await result
    } catch (error) {
      flight.cleanup()
      this.flights.delete(questionId)
      await this.withdraw(questionId)
      throw error
    }
  }

  async answer(
    sessionId: string,
    questionId: string,
    deviceId: string,
    raw: unknown,
    authorize: () => Promise<void>,
    audit: () => Promise<void>,
    /** Called once, just before the answer goes to the agent: never for a refusal or for a retry of an answer it has. */
    delivering?: () => void,
    respondent?: DeviceCaller,
  ): Promise<QuestionReceipt> {
    const input = questionSubmissionSchema.parse(raw)
    const hash = sha256Hex(
      canonicalJson(input.decline ? { decline: true } : input.dispatch ? [input.answers, input.dispatch] : input.answers),
    )
    const prepared = await this.lock(async (): Promise<{ wait: Promise<QuestionReceipt> }> => {
      await authorize()
      const item = this.items.get(questionId)
      if (!item || item.sessionId !== sessionId) throw new AppError(404, 'question-not-found', '该问题不存在')
      if (item.requestId) {
        if (item.deviceId !== deviceId || item.requestId !== input.requestId)
          throw new AppError(409, 'question-answered', '该问题已由另一份回答接收')
        if (item.hash !== hash) throw new AppError(409, 'request-conflict', '同一次回答不能提交不同内容')
        if (item.state === 'answered') return { wait: Promise.resolve(this.receipt(item)) }
        const prior = this.receipts.get(questionId)
        if (item.state === 'answering' && prior) return { wait: prior.promise }
        if (item.state === 'answering' && item.result) {
          if (await this.resultRecorded(item)) {
            const next = new Map(this.items)
            next.set(questionId, { ...item, state: 'answered', input: undefined, result: undefined })
            await this.commit(next)
            return { wait: Promise.resolve(this.receipt(item)) }
          }
        }
        throw new AppError(409, 'question-closed', '本次提问已结束，请查看会话结果')
      }
      const producer = this.flights.get(questionId)
      if (this.stopped || item.state !== 'pending' || !item.input || !producer || producer.signal.aborted)
        throw new AppError(409, 'question-closed', '本次提问已结束')
      const value = checkedResult(input, (producer.form ?? item.input).questions, producer.form?.canDecline)
      const choice = input.dispatch as DispatchSelection | undefined
      if (producer.review) {
        if (!respondent || respondent.device.id !== deviceId) throw new AppError(403, 'question-invalid', '未能确认回答设备')
        const answer = input.answers[0]!
        if (answer.other || answer.optionIds.length !== 1 || (answer.optionIds[0] === 'confirm') !== Boolean(choice))
          throw new AppError(400, 'question-invalid', '请在派活卡片中核对执行配置')
        if (choice) producer.review.validate(choice, respondent)
      } else if (choice) throw new AppError(400, 'question-invalid', '这个问题不接受派活配置')
      await audit()
      await authorize()
      if (producer.signal.aborted) throw new AppError(409, 'question-closed', '本次提问已结束')
      // Here the receipt acknowledges the Host's decision, not the later launch. A restart never replays a launch.
      if (producer.review) {
        if (choice) producer.review.validate(choice, respondent!)
        const accepted: Record = { ...item, state: 'answered', input: undefined, deviceId, requestId: input.requestId, hash }
        const next = new Map(this.items)
        next.set(questionId, accepted)
        await this.commit(next)
        producer.cleanup()
        this.flights.delete(questionId)
        delivering?.()
        producer.review.accepted = { caller: respondent!, requestId: input.requestId, selection: choice }
        producer.resolve({ text: '' })
        this.options.changed(sessionId)
        return { wait: Promise.resolve(this.receipt(accepted)) }
      }
      const result = JSON.stringify(value)
      const next = new Map(this.items)
      next.set(questionId, { ...item, state: 'answering', deviceId, requestId: input.requestId, hash, result })
      await this.commit(next)
      try {
        await authorize()
        if (producer.signal.aborted) throw new AppError(409, 'question-closed', '本次提问已结束')
      } catch (error) {
        const rollback = new Map(this.items)
        rollback.set(questionId, item)
        await this.commit(rollback)
        throw error
      }
      let settle!: ReceiptFlight['resolve'], fail!: ReceiptFlight['reject']
      const wait = new Promise<QuestionReceipt>((yes, no) => {
        settle = yes
        fail = no
      })
      void wait.catch(() => undefined)
      this.receipts.set(questionId, { promise: wait, resolve: settle, reject: fail })
      delivering?.()
      producer.resolve({ text: result })
      this.options.changed(sessionId)
      return { wait }
    })
    return prepared.wait
  }

  /** Reserve one answer before starting any I/O with the agent. Do not hold the question lock across a prompt. */
  async answerMessage(
    sessionId: string,
    questionId: string,
    deviceId: string,
    raw: unknown,
    authorize: () => Promise<void>,
    audit: () => Promise<void>,
    send: (input: AsyncDelivery) => Promise<void>,
  ): Promise<QuestionReceipt> {
    const input = asyncSubmission.parse(raw)
    const hash = sha256Hex(canonicalJson(input))
    const prepared = await this.lock(async (): Promise<{ wait: Promise<QuestionReceipt> }> => {
      await authorize()
      const prior = this.items.get(questionId)
      if (prior) {
        if (prior.sessionId !== sessionId) throw new AppError(404, 'question-not-found', '该问题不存在')
        if (prior.deviceId !== deviceId || prior.requestId !== input.requestId) {
          if (prior.state === 'answering') throw new AppError(409, 'question-answering', '上一份回答正在确认，请保留本次回答并稍后重试。')
          throw new AppError(409, 'question-answered', '该问题已由另一份回答接收')
        }
        if (prior.hash !== hash) throw new AppError(409, 'request-conflict', '同一次回答不能提交不同内容')
        const flight = this.replyFlights.get(questionId)
        if (flight) return { wait: flight }
        if (prior.state !== 'answered') {
          if (!replyRecorded((await this.options.detail(sessionId)).messages, prior))
            throw new AppError(503, 'question-result-unknown', '回答结果尚未确认，请核对会话记录。')
          await this.commit(new Map(this.items).set(questionId, { ...prior, state: 'answered' }))
          this.options.changed(sessionId)
        }
        return { wait: Promise.resolve(this.receipt(prior)) }
      }
      if (this.stopped) throw new AppError(503, 'host-closing', 'Host 正在停止')
      if (this.items.size >= 100_000) throw new AppError(409, 'questions-full', '问答记录已满，请删除不需要的旧会话后重试')
      const detail = await this.options.detail(sessionId)
      const card = this.replyCard(detail)
      if (!card || card.id !== questionId) throw new AppError(409, 'question-closed', '本次提问已结束')
      if (card.asyncReply !== input.asyncReply) throw targetChanged()
      const value = checkedResult(input, card.questions, true)
      const delivery = input.decline ? undefined : asyncDelivery(card.toolCallId, input.asyncReply, value)
      const result = JSON.stringify(input)
      if (result.length > 100_000) throw new AppError(400, 'question-invalid', '回答过长，请缩短后提交。')
      await audit()
      await authorize()
      const item: Record = {
        id: questionId,
        sessionId,
        toolCallId: card.toolCallId,
        deviceId,
        requestId: input.requestId,
        hash,
        result,
        state: delivery ? 'answering' : 'answered',
      }
      await this.commit(new Map(this.items).set(questionId, item))
      this.options.changed(sessionId)
      if (!delivery) return { wait: Promise.resolve(this.receipt(item)) }
      const wait = this.deliverReply(item, delivery, authorize, send).finally(() => this.replyFlights.delete(questionId))
      this.replyFlights.set(questionId, wait)
      return { wait }
    })
    return prepared.wait
  }

  private async deliverReply(
    item: Record,
    input: AsyncDelivery,
    authorize: () => Promise<void>,
    send: (input: AsyncDelivery) => Promise<void>,
  ): Promise<QuestionReceipt> {
    let started = false
    try {
      await authorize()
      const current = this.replyCard(await this.options.detail(item.sessionId))
      if (current?.id !== item.id || current.asyncReply !== input.questionReply.target) throw targetChanged()
      started = true
      await send(input)
    } catch (error) {
      // A timed-out delivery can still settle. Only a certain refusal frees the card for a different submission.
      if (!started || (error instanceof AppError && refusedBeforeAccepting(error.status, error.code))) {
        await this.lock(async () => {
          if (this.items.get(item.id) !== item) return
          const next = new Map(this.items)
          next.delete(item.id)
          await this.commit(next)
          this.options.changed(item.sessionId)
        })
      }
      throw error
    }
    await this.lock(async () => {
      if (this.items.get(item.id) !== item) return
      await this.commit(new Map(this.items).set(item.id, { ...item, state: 'answered' }))
      this.options.changed(item.sessionId)
    })
    return this.receipt(item)
  }

  async resultCommitted(context: { sessionId: string; callId: string; state: 'completed' | 'failed' | 'cancelled' }): Promise<void> {
    await this.lock(async () => {
      const item = this.active.get(context.sessionId)?.find(candidate => candidate.toolCallId === context.callId)
      if (!item) return
      const next = new Map(this.items)
      const finished: Record = {
        ...item,
        state: context.state === 'completed' && item.requestId ? 'answered' : 'closed',
        input: undefined,
        result: undefined,
      }
      next.set(item.id, finished)
      try {
        await this.commit(next)
        const receipt = this.receipts.get(item.id)
        if (finished.state === 'answered') receipt?.resolve(this.receipt(finished))
        else receipt?.reject(new AppError(409, 'question-closed', '本次提问已结束'))
      } catch {
        // The tool result is already durable. A retry or startup reconciliation can confirm it without replaying input.
        this.receipts.get(item.id)?.reject(new AppError(503, 'question-result-unknown', '回答结果尚未确认，请重试这次提交'))
      }
      this.flights.get(item.id)?.cleanup()
      this.flights.delete(item.id)
      this.receipts.delete(item.id)
      this.options.changed(context.sessionId)
    })
  }

  /**
   * The driver could not make the answered row durable: the answer stays in flight and the device that gave it is told
   * the result is unknown, so its retry, or the next start's reconciliation, decides.
   */
  async resultUnknown(context: { sessionId: string; callId: string }): Promise<void> {
    await this.lock(async () => {
      const item = this.active
        .get(context.sessionId)
        ?.find(candidate => candidate.toolCallId === context.callId && candidate.state === 'answering')
      if (!item) return
      this.receipts.get(item.id)?.reject(new AppError(503, 'question-result-unknown', '回答结果尚未确认，请重试这次提交'))
      this.receipts.delete(item.id)
      this.flights.get(item.id)?.cleanup()
      this.flights.delete(item.id)
    })
  }

  async forgetSession(sessionId: string): Promise<void> {
    await this.lock(async () => {
      let changed = false
      const next = new Map(this.items)
      for (const item of next.values()) {
        if (item.sessionId === sessionId) {
          next.delete(item.id)
          changed = true
        }
      }
      if (changed) await this.commit(next)
    })
  }

  async close(): Promise<void> {
    this.stopped = true
    for (const [id, flight] of this.flights) {
      flight.cleanup()
      flight.reject(new AppError(503, 'host-closing', 'Host 正在停止'))
      await this.withdraw(id, true)
    }
    this.flights.clear()
  }

  private receipt(item: Record): QuestionReceipt {
    return { answered: true, questionId: item.id, requestId: item.requestId! }
  }
  private withdraw(id: string, force = false): Promise<void> {
    return this.lock(async () => {
      const item = this.items.get(id)
      if (!item || item.state === 'answered' || item.state === 'closed') return
      // Once handed to the tool, its durable completion decides the receipt even if cancellation races it.
      if (item.state === 'answering' && !force) return
      const next = new Map(this.items)
      next.set(id, { ...item, state: 'closed', input: undefined, result: undefined })
      await this.commit(next)
      this.receipts.get(id)?.reject(new AppError(409, 'question-closed', '本次提问已结束'))
      this.receipts.delete(id)
      this.flights.get(id)?.cleanup()
      this.flights.delete(id)
      this.options.changed(item.sessionId)
    })
  }
  private async commit(items: Map<string, Record>): Promise<void> {
    const text = JSON.stringify({ version: 1, items: [...items.values()] })
    // A file that the next startup refuses would strand all other sessions' decision receipts.
    if (Buffer.byteLength(text) > JOURNAL_BYTES) throw new AppError(409, 'questions-full', '问答记录已满，请删除不需要的旧会话后重试')
    await writeFileAtomic(join(this.options.dataDir, 'questions.json'), text)
    this.items = items
    this.history = new WeakMap()
    this.indexActive()
  }
  private lock<T>(operation: () => Promise<T>): Promise<T> {
    const flight = this.serial.then(operation)
    this.serial = flight.then(
      () => undefined,
      () => undefined,
    )
    return flight
  }
}
