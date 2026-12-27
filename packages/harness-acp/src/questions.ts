/**
 * Questions an agent puts to the person, read into Latch's question form and answered in the agent's own shape: ACP's
 * standard `elicitation/create` (form mode), and Cursor's `cursor/ask_question` from any agent that sends it. Everything
 * here is untrusted and parsed tolerantly; a shape Latch cannot show is not asked.
 */
import { z } from 'zod'
import {
  asyncQuestionStart,
  formatQuestionReply,
  looksSecret,
  questionNumber,
  type AgentQuestion,
  type QuestionResult,
} from '@latch-code/protocol'
import { AppError, type PromptOptions } from '@latch-code/sdk'
import type { RuntimeContext } from './runtime/context.ts'
import type { AcpTask } from './runtime/types.ts'
import { isRecord } from './wires/process.ts'

export const ELICITATION_METHOD = 'elicitation/create'
export const CURSOR_QUESTION_METHOD = 'cursor/ask_question'

const QUESTIONS = 10
const OPTIONS = 20
const text = z.string().max(4000)
/** The Host's limits for a question card: what is longer is refused at once, never cut and never silently dismissed. */
const PROMPT_LIMIT = 2000
const LABEL_LIMIT = 1000
const OPTION_LIMIT = 500

const markedPrivate = (item: unknown) =>
  isRecord(item)
  && (item.isSecret === true
    || item.secret === true
    || item.sensitive === true
    || item.writeOnly === true
    || item.password === true
    || item.type === 'password'
    || item.format === 'password')

function privateField(value: unknown): boolean {
  if (!isRecord(value)) return false
  // Single-select choices live on the field, multi-select choices on its items schema.
  return [value, value.items].some(input => {
    if (!isRecord(input)) return false
    return (
      markedPrivate(input)
      || [input.options, input.oneOf, input.anyOf].some(choices => Array.isArray(choices) && choices.some(markedPrivate))
    )
  })
}

/** Check explicit privacy markers before a tolerant parser discards unrecognized fields or a fallback quotes the request. */
export function privateQuestion(params: unknown): boolean {
  if (!isRecord(params)) return false
  if (privateField(params) || (Array.isArray(params.questions) && params.questions.some(privateField))) return true
  const schema = params.requestedSchema
  return isRecord(schema) && (markedPrivate(schema) || (isRecord(schema.properties) && Object.values(schema.properties).some(privateField)))
}

/** Codex correlates an async reply by the tool call ID and the zero-based question position. */
export const suggestedItemId = z
  .string()
  .regex(/^[A-Za-z0-9_-]{1,200}$/u)
  .refine(value => !looksSecret(value))
export const suggestedQuestions = z
  .array(
    z.object({
      title: z.string().trim().min(1).max(LABEL_LIMIT),
      options: z
        .array(z.string().trim().min(1).max(OPTION_LIMIT))
        .max(OPTIONS)
        .nullish()
        .transform(options => options ?? []),
    }),
  )
  .min(1)
  .max(QUESTIONS)
  .refine(items => JSON.stringify(items).length <= 32000)

/** Restore the provider's own ID from the original row, never from a client-supplied title, ID, or quoted prompt. */
export function codexQuestionReply(
  ctx: RuntimeContext,
  task: AcpTask,
  reply: NonNullable<PromptOptions['questionReply']>,
  target: string,
  prompt: string,
  source: string | undefined,
): string {
  // A later accepted answer supersedes this group only. Replays already returned from their own receipt.
  const at = task.messages.findLastIndex(
    row => row.id === reply.messageId || (row.role === 'user' && row.questionReplyTo === reply.messageId),
  )
  const row = task.messages[at]
  const questions = row?.suggestedQuestions
  const start = asyncQuestionStart(task.messages, task.summary.runId)
  if (
    ctx.selection.profile?.wire !== 'codex'
    || task.acp.contextCleared
    || target !== reply.target
    || !questions
    || row.role !== 'assistant'
    || row.imported
    || start < 0
    || start >= at
  )
    throw new AppError(409, 'question-target-changed', '当前轮次已变化，请重新确认回答。')
  const itemId = row.suggestedItemId
  const seen = new Set<number>()
  const invalid = () => new AppError(400, 'question-invalid', '请选择有效选项或填写回答。')
  if (!reply.answers.length || reply.answers.length > questions.length) throw invalid()
  const entries = reply.answers.map(({ index, answer }) => {
    const question = questions[index]
    if (
      !Number.isInteger(index)
      || !question
      || seen.has(index)
      || !answer.trim()
      || answer.length > PROMPT_LIMIT
      || looksSecret(answer)
      || ctx.redact(answer) !== answer
    )
      throw invalid()
    seen.add(index)
    return { index, question: question.title, answer }
  })
  if (formatQuestionReply(entries) !== (source ?? prompt)) throw invalid()
  // Keep any Host prefix. The older storage format has no native ID, so retain the readable quotation.
  const prefix = source ? prompt.slice(0, -source.length) : ''
  // Codex scans raw text for skills and mentions. Neither a model-written question nor an option may invoke one.
  const inert = (value: string) => value.replaceAll('$', '\\u0024').replaceAll('@', '\\u0040').replaceAll('<', '\\u003c')
  if (!itemId) return prefix + inert(source ?? prompt)
  // Match Codex's 512-byte bound on the wire only, without splitting a code point.
  const encoder = new TextEncoder()
  const bytes = new Uint8Array(512)
  const payload = entries.map(({ index, question, answer }) => ({
    answer,
    question: question.slice(0, encoder.encodeInto(question, bytes).read).replaceAll('\r', ' '),
    questionItemId: JSON.stringify(['request_user_input_async', itemId, index]),
  }))
  return prefix + `<send_user_message_question_reply>\n${inert(JSON.stringify(payload))}\n</send_user_message_question_reply>`
}

/** Whether the card fits the Host's limits as the agent wrote it. */
function fits(prompt: string, questions: AgentQuestion['questions']): boolean {
  return (
    prompt.length <= PROMPT_LIMIT
    && questions.every(item => item.label.length <= LABEL_LIMIT && item.options.every(option => option.label.length <= OPTION_LIMIT))
  )
}

/** The chosen options of one answer, by position: the ID the card gave (`o<n>`), or for an older Host the label. */
function chosenIndexes(answer: QuestionResult['answers'][number] | undefined, options: Array<{ label: string }>): number[] {
  if (!answer) return []
  if (answer.optionIds)
    return answer.optionIds.flatMap(id => {
      const at = /^o(\d{1,2})$/u.exec(id)
      const index = at ? Number(at[1]) : -1
      return index >= 0 && index < options.length ? [index] : []
    })
  return answer.choices.flatMap(label => {
    const at = options.findIndex(option => option.label === label)
    return at >= 0 ? [at] : []
  })
}

/** What the person is asked, and how to turn their answer (or none: they did not answer) into the agent's reply. */
export interface AgentAsk {
  /** The agent's own call ID, when it named one. */
  toolCallId?: string
  nonBlocking?: true
  prompt: string
  questions: AgentQuestion['questions']
  reply(result: QuestionResult | undefined): unknown
}

const cursorQuestion = z.object({
  toolCallId: z.string().min(1).max(256),
  title: text.optional(),
  questions: z
    .array(
      z.object({
        id: z.string().max(256).optional(),
        prompt: text,
        allowMultiple: z.boolean().optional(),
        options: z
          .array(z.object({ id: z.string().max(256).optional(), label: text }))
          .max(OPTIONS)
          .optional(),
      }),
    )
    .min(1)
    .max(QUESTIONS),
})

/**
 * Cursor's question as it asks it, or undefined when the params do not read as one. `tooLong`: it reads, but is longer
 * than a card holds.
 */
export function cursorAsk(params: unknown): { parsed: z.infer<typeof cursorQuestion>; ask?: AgentAsk; tooLong?: true } | undefined {
  const parsed = cursorQuestion.safeParse(params)
  if (!parsed.success) return undefined
  const data = parsed.data
  // Cursor answers by ID: without one for every question and option, its answer cannot be written.
  const answerable =
    new Set(data.questions.map(item => item.id)).size === data.questions.length
    && data.questions.every(
      item =>
        item.id
        && (item.options ?? []).every(option => option.id)
        && new Set(item.options?.map(option => option.id)).size === (item.options?.length ?? 0),
    )
  if (!answerable) return { parsed: data }
  const questions = data.questions.map((item, index) => ({
    id: `q${index}`,
    label: item.prompt.trim() || `问题 ${index + 1}`,
    multiple: item.allowMultiple === true,
    options: (item.options ?? []).map((option, at) => ({ id: `o${at}`, label: option.label.trim() || `选项 ${at + 1}` })),
  }))
  const prompt = data.title?.trim() || data.questions[0]!.prompt
  if (!fits(prompt, questions)) return { parsed: data, tooLong: true }
  return {
    parsed: data,
    ask: {
      toolCallId: data.toolCallId,
      prompt,
      questions,
      reply(result) {
        if (!result) return { outcome: { outcome: 'cancelled' } }
        if (result.declined) return { outcome: { outcome: 'skipped', reason: 'The user declined to answer.' } }
        const answers = data.questions.map((item, index) => {
          const answer = result.answers.find(entry => entry.questionId === `q${index}`)
          const chosen = chosenIndexes(answer, questions[index]!.options).map(at => item.options![at]!.id!)
          return { questionId: item.id!, selectedOptionIds: chosen, ...(answer?.other ? { other: answer.other } : {}) }
        })
        // Cursor can only take IDs in an answered result. Keep every pick alongside free text in its skip reason.
        if (answers.some(answer => answer.other))
          return {
            outcome: {
              outcome: 'skipped',
              reason: `The user answered in their own words: ${answers
                .map((answer, index) => {
                  const selected = answer.selectedOptionIds.map(id => {
                    const label = data.questions[index].options?.find(option => option.id === id)?.label
                    return label ? `${label} (${id})` : id
                  })
                  return `${answer.questionId}: ${[...selected, ...(answer.other ? [answer.other] : [])].join(', ')}`
                })
                .join('; ')}`,
            },
          }
        return { outcome: { outcome: 'answered', answers } }
      },
    },
  }
}

/** The note for a Cursor question Latch cannot put to the person: what it asked, so they can answer in their next message. */
export function cursorDeclineNote(parsed: z.infer<typeof cursorQuestion>, agentName: string): string {
  const lines = parsed.questions.map(item => {
    const choices = item.options?.map(option => option.label).join(' / ')
    return `- ${item.prompt}${choices ? `（${choices}）` : ''}`
  })
  return [
    `${agentName} 问${parsed.title ? `：${parsed.title}` : ''}`,
    ...lines,
    'Latch 不能在这里回答这个提问，已让它跳过；可以在下一条消息里直接回答。',
  ].join('\n')
}
export const CURSOR_DECLINE_REPLY = {
  outcome: { outcome: 'skipped', reason: 'The client cannot show this question; the user may answer in the next message.' },
}

const titled = z.object({ const: z.union([z.string(), z.number()]), title: text.optional(), description: text.optional() })
const property = z.object({
  type: z.string().max(32).optional(),
  minimum: z.number().min(Number.MIN_SAFE_INTEGER).max(Number.MAX_SAFE_INTEGER).optional(),
  maximum: z.number().min(Number.MIN_SAFE_INTEGER).max(Number.MAX_SAFE_INTEGER).optional(),
  isOther: z.boolean().optional(),
  initialText: z.string().max(2000).optional(),
  title: text.optional(),
  description: text.optional(),
  enum: z
    .array(z.union([z.string(), z.number()]))
    .max(OPTIONS)
    .optional(),
  enumNames: z.array(text).max(OPTIONS).optional(),
  oneOf: z.array(titled).max(OPTIONS).optional(),
  anyOf: z.array(titled).max(OPTIONS).optional(),
  items: z
    .object({
      type: z.string().max(32).optional(),
      enum: z
        .array(z.union([z.string(), z.number()]))
        .max(OPTIONS)
        .optional(),
      anyOf: z.array(titled).max(OPTIONS).optional(),
      oneOf: z.array(titled).max(OPTIONS).optional(),
    })
    .optional(),
})
const elicitation = z.object({
  sessionId: z.string().max(256).optional(),
  toolCallId: z.string().min(1).max(256).optional(),
  mode: z.string().max(32),
  message: text,
  requestedSchema: z
    .object({
      type: z.literal('object').optional(),
      properties: z.record(z.string().max(256), property),
      required: z.array(z.string().max(256)).max(64).optional(),
    })
    .optional(),
})

type Choice = { value: string | number | boolean; label: string; description?: string }
/** `other`: the key of a companion text field that holds this choice's own words (`<key>_custom`, see `companions`). */
type Field = { key: string; kind: 'one' | 'many' | 'text' | 'number' | 'integer'; choices: Choice[]; other?: string }

function field(key: string, raw: z.infer<typeof property>): Field | undefined {
  const fromTitled = (items: Array<z.infer<typeof titled>>) =>
    items.map(item => ({
      value: item.const,
      label: item.title ?? String(item.const),
      ...(item.description?.trim() ? { description: item.description.trim() } : {}),
    }))
  if (raw.type === 'array') {
    const items = raw.items
    const choices = items?.enum
      ? items.enum.map(value => ({ value, label: String(value) }))
      : fromTitled(items?.anyOf ?? items?.oneOf ?? [])
    return choices.length ? { key, kind: 'many', choices } : undefined
  }
  if (raw.type === 'boolean')
    return {
      key,
      kind: 'one',
      choices: [
        { value: true, label: '是' },
        { value: false, label: '否' },
      ],
    }
  if (raw.enum?.length)
    return { key, kind: 'one', choices: raw.enum.map((value, at) => ({ value, label: raw.enumNames?.[at] ?? String(value) })) }
  if (raw.oneOf?.length || raw.anyOf?.length) return { key, kind: 'one', choices: fromTitled(raw.oneOf ?? raw.anyOf ?? []) }
  if (raw.type === 'string' || raw.type === undefined) return { key, kind: 'text', choices: [] }
  if (raw.type === 'number' || raw.type === 'integer') return { key, kind: raw.type, choices: [] }
  return undefined
}

const COMPANION_SUFFIXES = ['_custom', '_other'] as const

/**
 * Text fields that hold the person's own words for a choice beside them, by the choice's key: `<key>_custom` or
 * `<key>_other` next to a field of choices `<key>`, as Claude's adapter (`question_0_custom`) and Antigravity
 * (`q0_other`) ask their question tools (each question followed by its 「Other」 box). The question card's 其他 is that
 * box, so it is not a question of its own.
 */
function companions(entries: ReadonlyArray<[string, z.infer<typeof property>]>, required: ReadonlySet<string>): Map<string, string> {
  const keys = new Map(entries)
  const found = new Map<string, string>()
  const claimed = new Set<string>()
  for (const [key, raw] of entries) {
    if (required.has(key) || (raw.type !== undefined && raw.type !== 'string') || raw.enum || raw.oneOf || raw.anyOf || raw.items) continue
    const suffix = COMPANION_SUFFIXES.find(item => key.endsWith(item) && key.length > item.length)
    if (!suffix) continue
    const ownerKey = key.slice(0, -suffix.length)
    if (claimed.has(ownerKey)) continue
    const owner = keys.get(ownerKey)
    if (owner && (owner.enum?.length || owner.oneOf?.length || owner.anyOf?.length || owner.items)) {
      found.set(key, ownerKey)
      claimed.add(ownerKey)
    }
  }
  return found
}

/**
 * A form-mode elicitation as Latch can ask it: each field a question, its choices the options (yes or no for a boolean),
 * and a field of free text or a number answered in the person's own words (其他). Undefined: not form mode, or a field
 * Latch cannot ask; the agent is then told the params are invalid, as ACP says for a mode the client did not offer.
 */
export function elicitationAsk(params: unknown): AgentAsk | undefined {
  const parsed = elicitation.safeParse(params)
  if (!parsed.success || parsed.data.mode !== 'form') return undefined
  const all = Object.entries(parsed.data.requestedSchema?.properties ?? {})
  const required = new Set(parsed.data.requestedSchema?.required ?? [])
  const folded = companions(all, required)
  const entries = all.filter(([key]) => !folded.has(key))
  if (entries.length > QUESTIONS || [...required].some(key => !all.some(([name]) => name === key))) return undefined
  const fields: Field[] = []
  for (const [key, raw] of entries) {
    const read = field(key, raw)
    if (!read) return undefined
    if (raw.minimum !== undefined && raw.maximum !== undefined && raw.minimum > raw.maximum) return undefined
    const other = [...folded.keys()].find(companion => folded.get(companion) === key)
    fields.push(other ? { ...read, other } : read)
  }
  const labels = new Map(entries)
  const questions: AgentQuestion['questions'] = fields.map((item, index) => {
    const raw = labels.get(item.key)!
    const title = raw.title?.trim()
    const description = raw.description?.trim()
    const label = title && description && title !== description ? `${title}：${description}` : description || title || item.key
    const numeric = item.kind === 'integer' || item.kind === 'number'
    const input =
      item.kind === 'integer' || item.kind === 'number'
        ? item.kind
        : item.other && item.kind === 'one' && /^question_\d+_custom$/u.test(item.other)
          ? ('note' as const)
          : item.choices.length && !item.other && raw.isOther !== true
            ? ('options' as const)
            : undefined
    return {
      id: `q${index}`,
      label,
      ...(input ? { input } : {}),
      ...(numeric && raw.minimum !== undefined ? { minimum: raw.minimum } : {}),
      ...(numeric && raw.maximum !== undefined ? { maximum: raw.maximum } : {}),
      ...(item.kind === 'text' && raw.initialText ? { initialText: raw.initialText } : {}),
      ...(parsed.data.requestedSchema?.required && !required.has(item.key) ? { optional: true as const } : {}),
      multiple: item.kind === 'many',
      options: item.choices.map((choice, at) => ({
        id: `o${at}`,
        label: choice.label.trim() || String(choice.value),
        ...(choice.description ? { description: choice.description.slice(0, OPTION_LIMIT) } : {}),
      })),
    }
  })
  // A form with no fields only asks for consent: one question, yes or no.
  const consent = fields.length === 0
  if (!fits(parsed.data.message, consent ? [{ id: 'q0', label: parsed.data.message, multiple: false, options: [] }] : questions))
    return undefined
  return {
    ...(parsed.data.toolCallId ? { toolCallId: parsed.data.toolCallId } : {}),
    prompt: parsed.data.message,
    questions: consent
      ? [
          {
            id: 'q0',
            label: parsed.data.message,
            multiple: false,
            input: 'options',
            options: [
              { id: 'o0', label: '同意' },
              { id: 'o1', label: '不同意' },
            ],
          },
        ]
      : questions,
    reply(result) {
      if (!result) return { action: 'cancel' }
      if (result.declined) return { action: 'decline' }
      if (consent) {
        const [first] = chosenIndexes(result.answers[0], [{ label: '同意' }, { label: '不同意' }])
        return first === 0 ? { action: 'accept' } : { action: 'decline' }
      }
      const content: Record<string, unknown> = Object.create(null)
      for (const [index, item] of fields.entries()) {
        const answer = result.answers.find(entry => entry.questionId === `q${index}`)
        if (!answer) continue
        const chosen = chosenIndexes(answer, questions[index]!.options).map(at => item.choices[at]!.value)
        if (!chosen.length && !answer.other?.trim() && questions[index].optional) continue
        // The agent's own field for words of the person's: they go there, and the choices stay choices.
        if (item.other) {
          if (item.kind === 'many') content[item.key] = chosen
          else if (chosen.length) content[item.key] = chosen[0]
          if (answer.other !== undefined) content[item.other] = answer.other
          continue
        }
        if (item.kind === 'many') content[item.key] = answer.other ? [...chosen, answer.other] : chosen
        else if (item.kind === 'number' || item.kind === 'integer') {
          const value = questionNumber(questions[index], answer.other)
          if (value === undefined) return { action: 'cancel' }
          content[item.key] = value
        } else if (chosen.length) content[item.key] = chosen[0]
        else if (answer.other !== undefined) content[item.key] = answer.other
      }
      return { action: 'accept', content }
    },
  }
}
