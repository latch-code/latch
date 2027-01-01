import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react'
import {
  looksSecret,
  questionProblem,
  type AgentQuestion,
  type DispatchSelection,
  type Message,
  type QuestionAnswer,
  type QuestionReceipt,
  type QuestionResult,
  type QuestionSubmission,
} from '@latch-code/protocol'
import {
  Badge,
  Button,
  ChevronDownGlyph,
  ChevronRightGlyph,
  ChevronUpGlyph,
  Drawer,
  EditGlyph,
  Icon,
  IconButton,
  InlineNotice,
  Kbd,
  MessageGlyph,
  TextAreaField,
  TextField,
} from '@latch-code/ui'
import { ApiError, inlineError, isUncertain, MessageError } from '../core/api.ts'
import { storageScope } from '../core/apiHost.ts'
import { storageDeviceCurrent } from '../core/deviceStorageScope.ts'
import { privateQuestionScope } from '../core/privateQuestionDrafts.ts'
import { useApi } from '../core/hostScope.tsx'
import { VisibleText } from '../components/VisibleText.tsx'
import { cardTakesKeys, useArmed } from './useArmed.ts'
import { ANSWER_LENGTH, answerFormat, limitHint, limitProblem, localMoment, zonedMoment } from './questionLimits.ts'
import { defineCopy, formatNumber, listText, plural } from '../core/i18n.ts'
import {
  canConfirmDispatch,
  dispatchAnswer,
  DispatchReviewFields,
  initialDispatchSelection,
  isDispatchPlan,
  matchesDispatch,
} from './DispatchReviewFields.tsx'

const COPY = defineCopy(
  {
    cannotSaveDraft: '本设备无法保存回答草稿，请允许站点存储后重试。',
    sensitiveAnswer: '回答里可能有密钥或凭据，请移除后再提交。当前内容不会保存为草稿。',
    cannotSaveAnswer: '本设备无法保存这次提交，请允许站点存储后重试。',
    badReceipt: '回答回执不匹配，请重试这次提交',
    answeredOtherDevice: '这个问题已在另一台设备回答',
    answeringOtherDevice: '另一台设备正在提交回答。你的草稿已保留，请稍后再试。',
    ended: '这个问题已经结束',
    retrySameAnswer: (value1: string) => `${value1} · 这次回答还在，重试会沿用它。`,
    question: 'Harness 提问',
    asks: ' 想问你',
    multiple: '可多选',
    recommended: '推荐',
    other: '其他…',
    inlineAnswer: '你的回答',
    note: '补充说明',
    optional: '可跳过',
    nonBlocking: '不影响当前执行',
    working: '仍在继续工作',
    startsTurn: '提交回答将开始新一轮',
    retryTarget: '重试原回答，不会开始新一轮',
    targetChanged: '本轮状态已变化，回答尚未发送。请核对后重新提交。',
    submitAnswer: '提交回答',
    collapse: '收起提问',
    expand: '展开提问',
    questionCount: (n: number) => `${formatNumber(n)} 个问题`,
    skip: '跳过本题',
    skipped: '已跳过',
    decline: '不回答',
    declineAll: '整组不回答',
    declined: '已跳过提问',
    retryDecline: '重试跳过',
    fixAnswer: '这份回答未被接受。请检查题目和选项后重新提交。',
    finishEditing: '先保存或取消排队消息的编辑',
    notAllowed: '此设备没有回答权限。',
    answeredElsewhere: '已在别处回答',
    confirming: '正在确认回答是否送达。',
    previous: '上一题',
    retry: '重试这次回答',
    dispatch: '确认派活',
    plan: '确认本次分工',
    confirmPlan: (count: number, additions: boolean) => `确认 ${formatNumber(count)} 项${additions ? '并允许追加' : ''}`,
    continuation: '继续原任务',
    confirmContinuation: '确认继续',
    cancelContinuation: '取消追问',
    cancelDispatch: '取消派活',
    retryDispatch: '重试确认派活',
    retryCancel: '重试取消派活',
    invalidDispatch: '这套配置不可用。请调整后再确认，或取消派活。',
    staleDispatch: '项目或团队编制已变化。请取消派活，再让 Agent 重新准备。',
    dispatchScope: '这台设备的权限不足。请调低权限档位，或换有权限的设备处理。',
    submit: '提交',
    next: '下一题',
    answeredCount: (n: number) => `已回答 ${formatNumber(n)} 题`,
  },
  {
    cannotSaveDraft: 'This device cannot save the answer draft. Allow site storage and try again.',
    sensitiveAnswer: 'Remove possible keys or credentials before submitting. This text will not be saved to the draft.',
    cannotSaveAnswer: 'This device cannot save this answer. Allow site storage and try again.',
    badReceipt: 'The answer receipt did not match. Retry this answer.',
    answeredOtherDevice: 'Another device answered this question',
    answeringOtherDevice: 'Another device is submitting an answer. Your draft is saved. Try again shortly.',
    ended: 'This question has ended',
    retrySameAnswer: (value1: string) => `${value1} · Your answer is kept for retry.`,
    question: 'Harness question',
    asks: ' asks',
    multiple: 'Choose any',
    recommended: 'Recommended',
    other: 'Other…',
    inlineAnswer: 'Your answer',
    note: 'Add a note',
    optional: 'Optional',
    nonBlocking: 'Work continues',
    working: 'Still working',
    startsTurn: 'Submitting will start a new turn',
    retryTarget: 'Retrying the original reply won’t start a new turn',
    targetChanged: 'The turn changed before your answers were sent. Review them and submit again.',
    submitAnswer: 'Submit answers',
    collapse: 'Collapse questions',
    expand: 'Expand questions',
    questionCount: (n: number) => plural(n, { one: '{n} question', other: '{n} questions' }),
    skip: 'Skip question',
    skipped: 'Skipped',
    decline: 'Decline',
    declineAll: 'Decline all',
    declined: 'Question skipped',
    retryDecline: 'Retry decline',
    fixAnswer: 'This answer was not accepted. Check the questions and choices, then submit again.',
    finishEditing: 'Save or cancel your queue edit first',
    notAllowed: 'This device cannot answer questions.',
    answeredElsewhere: 'Answered elsewhere',
    confirming: 'Waiting for delivery confirmation.',
    previous: 'Previous question',
    retry: 'Retry this answer',
    dispatch: 'Confirm dispatch',
    plan: 'Review assignments',
    confirmPlan: (count: number, additions: boolean) =>
      additions ? `Confirm ${formatNumber(count)} and allow more` : plural(count, { one: 'Confirm {n} item', other: 'Confirm {n} items' }),
    continuation: 'Continue the original task',
    confirmContinuation: 'Continue session',
    cancelContinuation: 'Cancel follow-up',
    cancelDispatch: 'Cancel dispatch',
    retryDispatch: 'Retry confirmation',
    retryCancel: 'Retry cancellation',
    invalidDispatch: 'These settings are unavailable. Adjust them and confirm again, or cancel dispatch.',
    staleDispatch: 'The project or team preset changed. Cancel dispatch and ask your Agent to prepare it again.',
    dispatchScope: 'This device lacks permission. Choose a lower permission level or use another device.',
    submit: 'Submit',
    next: 'Next question',
    answeredCount: (n: number) => plural(n, { one: 'Answered {n} question', other: 'Answered {n} questions' }),
  },
)

/** Generic envelope sentences harnesses send in ACP form elicitation when the real text is on each question. */
const BOILERPLATE_PROMPTS = [
  /^the agent has (?:a )?questions?(?: for you)?[.!:]?$/iu,
  /^(?:please )?answer the following questions?\.?$/iu,
  /^[^\n]{1,60}(?:有几个问题|的提问)[。.!！]?$/u,
]

const RECOMMENDED_PREFIX = /^(?:\(\s*recommended\s*\)|（\s*推荐\s*）|\[\s*recommended\s*\]|【\s*推荐\s*】)\s*[:：\-—]?\s*/iu
const RECOMMENDED_SUFFIX = /\s*(?:\(\s*recommended\s*\)|（\s*推荐\s*）|\[\s*recommended\s*\]|【\s*推荐\s*】)$/iu

/** Returns the question-set preamble only when it adds real context beyond the current question and protocol boilerplate. */
export function meaningfulQuestionPrompt(question: Pick<AgentQuestion, 'prompt' | 'questions'>, currentLabel?: string): string | undefined {
  const text = question.prompt.trim()
  if (!text) return undefined
  const label = (currentLabel ?? question.questions[0]?.label ?? '').trim()
  if (text === label) return undefined
  if (BOILERPLATE_PROMPTS.some(pattern => pattern.test(text))) return undefined
  return question.prompt
}

/** Splits an agent's `(Recommended)` / `（推荐）` marker from an option label so it renders as a quiet badge. */
export function parseOptionLabel(raw: string): { label: string; recommended: boolean } {
  const withoutPrefix = raw.replace(RECOMMENDED_PREFIX, '')
  if (withoutPrefix !== raw && withoutPrefix.trim()) return { label: withoutPrefix, recommended: true }
  const withoutSuffix = raw.replace(RECOMMENDED_SUFFIX, '')
  if (withoutSuffix !== raw && withoutSuffix.trim()) return { label: withoutSuffix, recommended: true }
  return { label: raw, recommended: false }
}

export interface QuestionActions {
  deviceId: string
  privateSession?: boolean
  canAnswer: boolean
  disabledReason?: string
  onChanged(): Promise<void>
  /** This answer was not needed: another device answered, or the question ended. Said once, not as an error. */
  onSettledElsewhere?(text: string): void
}
/** The Host's word that the question no longer waits for this answer. */
const SETTLED_ELSEWHERE = new Set(['question-answered', 'question-closed', 'question-not-found'])

/** Only a definite refusal lets the user replace an in-flight decision. */
export function dispatchRefusal(error: unknown, retry = false): (() => string) | undefined {
  if (!(error instanceof ApiError) || ![400, 403, 409].includes(error.status)) return undefined
  switch (error.code) {
    case 'dispatch-stale':
      return () => COPY.staleDispatch
    case 'dispatch-selection-invalid':
    case 'dispatch-profile-unavailable':
    case 'dispatch-unavailable':
    case 'question-invalid':
      return () => COPY.invalidDispatch
    case 'scope-required':
      // Access may have changed before the Host could look up the original receipt.
      return retry ? undefined : () => COPY.dispatchScope
    default:
      return undefined
  }
}

interface Draft {
  step: number
  answers: QuestionAnswer[]
  other: string[]
  pending?: QuestionSubmission
  dispatch?: DispatchSelection
}

/** A sensitive edit stays in memory. A confirmed selection already passed validation and must replay byte for byte. */
export function storedQuestionDraft(value: Draft): string {
  if (value.pending?.dispatch) return JSON.stringify(value)
  return JSON.stringify(value, (key, item: unknown) =>
    (key === 'goal' || key === 'other') && typeof item === 'string' && looksSecret(item) ? '' : item,
  )
}

/** What the agent proposes is chosen when the card opens, and still goes only with a press. */
function proposedOptions(field: AgentQuestion['questions'][number]): string[] {
  const known = (field.initialOptionIds ?? []).filter(id => field.options.some(option => option.id === id))
  return field.multiple ? known : known.slice(0, 1)
}

function emptyDraft(question: AgentQuestion): Draft {
  return {
    step: 0,
    answers: question.questions.map(item => ({
      questionId: item.id,
      optionIds: proposedOptions(item),
      ...(item.initialText ? { other: item.initialText } : {}),
    })),
    other: question.questions.filter(item => item.initialText).map(item => item.id),
    ...(question.dispatch ? { dispatch: initialDispatchSelection(question.dispatch) } : {}),
  }
}
function readDraft(key: string, question: AgentQuestion): Draft {
  try {
    const stored: unknown = JSON.parse(localStorage.getItem(key) ?? 'null')
    if (stored && typeof stored === 'object') {
      const value = stored as Draft
      if (
        Number.isInteger(value.step)
        && value.step >= 0
        && value.step < question.questions.length
        && Array.isArray(value.answers)
        && value.answers.length === question.questions.length
        && value.answers.every(
          (answer, index) =>
            answer?.questionId === question.questions[index]?.id
            && Array.isArray(answer.optionIds)
            && answer.optionIds.every(id => typeof id === 'string')
            && (answer.other === undefined || typeof answer.other === 'string'),
        )
        && Array.isArray(value.other)
        && value.other.every(id => typeof id === 'string')
        && (value.pending === undefined || (typeof value.pending.requestId === 'string' && Array.isArray(value.pending.answers)))
        && (!question.dispatch || matchesDispatch(question.dispatch, value.dispatch))
      )
        return value
    }
  } catch {
    /* An unreadable draft is replaced only after the user makes another choice. */
  }
  return emptyDraft(question)
}

interface SharedAnswer {
  draft: Draft
  busy: boolean
  error: (() => string) | null
}
interface AnswerStore {
  get(): SharedAnswer
  update(value: SharedAnswer): void
  subscribe(listener: () => void): () => void
}
const answersByQuestion = new Map<string, AnswerStore>()
function answerStore(key: string, question: AgentQuestion, signal?: AbortSignal): AnswerStore {
  const previous = answersByQuestion.get(key)
  if (previous) return previous
  let value: SharedAnswer = { draft: readDraft(key, question), busy: false, error: null }
  const listeners = new Set<() => void>()
  const revoke = () => {
    if (answersByQuestion.get(key) === store) answersByQuestion.delete(key)
    value = { draft: emptyDraft(question), busy: false, error: null }
    for (const listener of listeners) listener()
  }
  // Home and the retained conversation share a write. Once neither renders it, only its durable draft remains.
  const release = () =>
    queueMicrotask(() => {
      if (!listeners.size && !value.busy && answersByQuestion.get(key) === store) {
        signal?.removeEventListener('abort', revoke)
        answersByQuestion.delete(key)
      }
    })
  const store: AnswerStore = {
    get: () => value,
    update: next => {
      if (signal?.aborted) return
      value = next
      for (const listener of listeners) listener()
      release()
    },
    subscribe: listener => {
      listeners.add(listener)
      if (!signal?.aborted) answersByQuestion.set(key, store)
      return () => {
        listeners.delete(listener)
        release()
      }
    },
  }
  signal?.addEventListener('abort', revoke, { once: true })
  answersByQuestion.set(key, store)
  return store
}
const noAnswer = { get: () => undefined, subscribe: () => () => {} }
function numberKeysAt(card: HTMLElement | null, target: EventTarget | null, pageKeys: boolean): boolean {
  return (
    cardTakesKeys(card, target)
    && (pageKeys || card?.contains(target instanceof Node ? target : null) === true)
    && !(
      target instanceof Element
      && target.closest('input, textarea, select, [contenteditable="true"], [role="dialog"], [role="menu"], .ui-popover')
    )
  )
}

/** The control, and with it the phone's keyboard, for the words an agent asked for. */
const FORMAT_INPUTS = { email: 'email', uri: 'url', date: 'date', 'date-time': 'datetime-local' } as const

/** What the drawer needs and what the composer's text does while a question waits. */
export interface QuestionDrawerState {
  question: AgentQuestion
  draft: Draft
  busy: boolean
  error: string
  locked: boolean
  choose: (optionId: string) => void
  /** The composer's text as the answer to the current question. False: not taken, so the text stays where it is. */
  answerOther: (text: string) => boolean
  /** Why the composer's text, or that of a window over the card, cannot be this question's answer. */
  otherProblem: (text: string) => string | undefined
  editAnswer: (text: string | undefined) => void
  decline: () => void
  changeDispatch: (next: DispatchSelection) => void
  decideDispatch: (decision: 'confirm' | 'cancel') => void
  back: () => void
  next: () => void
  send: () => void
  /** Which of the agent's limits the current answer breaks, in one line. */
  problem: string | undefined
  complete: boolean
}

/** Drafts and an uncertain submission stay on this device; changing sessions never cancels an accepted write. */
export function useQuestionDrawer(
  question: AgentQuestion | undefined,
  sessionId: string,
  actions: QuestionActions,
): QuestionDrawerState | undefined {
  const api = useApi()
  const origin = storageScope(api)
  const hidden = question?.asyncReply && actions.privateSession
  const scope = hidden ? privateQuestionScope(origin, actions.deviceId) : undefined
  const prefix = hidden ? scope?.prefix : `latch.questions.${origin}.${actions.deviceId}.`
  const storageKey = question && prefix && `${prefix}${sessionId}.${question.id}`
  const store = useMemo(
    () => (question && storageKey ? answerStore(storageKey, question, scope?.controller.signal) : undefined),
    [question?.id, storageKey, scope],
  )
  const shared = useSyncExternalStore(store?.subscribe ?? noAnswer.subscribe, store?.get ?? noAnswer.get, noAnswer.get)
  if (!question || !storageKey || !store || !shared) return undefined
  const { draft, busy, error } = shared
  const update = (changes: Partial<SharedAnswer>) => store.update({ ...store.get(), ...changes })
  const given = (value: Draft, index: number): QuestionAnswer => {
    const { other, ...answer } = value.answers[index]!
    return value.other.includes(answer.questionId) && other !== undefined ? { ...answer, other } : answer
  }
  const answers = (value: Draft, index: number) => {
    const answer = value.answers[index]!
    const field = question.questions[index]
    if (questionProblem(field, given(value, index))) return false
    if (!value.other.includes(answer.questionId)) return answer.optionIds.length > 0 || !!field.optional
    if (!answer.other?.trim()) return (field.input === 'note' && answer.optionIds.length > 0) || !!field.optional
    if (looksSecret(answer.other)) return false
    return field.input !== 'options'
  }
  const locked = busy || !!draft.pending || question.state === 'answering' || !actions.canAnswer
  const persist = (value: Draft) => {
    if ((scope && !scope.current()) || !storageDeviceCurrent(origin, actions.deviceId))
      throw new Error('Question storage belongs to another device')
    localStorage.setItem(storageKey, storedQuestionDraft(value))
  }
  const save = (value: Draft) => {
    const latest = store.get()
    if (latest.busy || latest.draft.pending || latest.draft !== draft) return
    update({ draft: value })
    try {
      persist(value)
      update({ error: null })
    } catch {
      update({ error: () => COPY.cannotSaveDraft })
    }
  }
  const send = async (value: Draft, decision?: 'confirm' | 'cancel', decline = false) => {
    const latest = store.get()
    if (latest.busy || !actions.canAnswer || latest.draft !== draft) return
    const choice = question.dispatch && value.dispatch && decision ? dispatchAnswer(value.dispatch, decision) : undefined
    if (question.dispatch && !latest.draft.pending && !choice) return
    const submission: QuestionSubmission = latest.draft.pending ?? {
      requestId: crypto.randomUUID(),
      ...(question.asyncReply ? { asyncReply: question.asyncReply } : {}),
      ...(decline ? { decline: true } : {}),
      answers: decline
        ? []
        : (choice?.answers
          ?? value.answers.map(answer => ({
            questionId: answer.questionId,
            optionIds: answer.optionIds,
            ...(value.other.includes(answer.questionId) && answer.other?.trim() ? { other: answer.other.trim() } : {}),
          }))),
      ...(choice?.dispatch ? { dispatch: choice.dispatch } : {}),
    }
    const pending = { ...value, pending: submission }
    try {
      persist(pending)
    } catch {
      update({ error: () => COPY.cannotSaveAnswer })
      return
    }
    update({ draft: pending, busy: true, error: null })
    let accepted = false
    try {
      const receipt = await api<QuestionReceipt>(
        `tasks/${encodeURIComponent(sessionId)}/questions/${encodeURIComponent(question.id)}/answer`,
        { method: 'POST', body: submission },
      )
      if (scope && !scope.current()) return
      if (!receipt.answered || receipt.requestId !== submission.requestId || receipt.questionId !== question.id)
        throw new MessageError(COPY.badReceipt)
      accepted = true
      localStorage.removeItem(storageKey)
      await actions.onChanged()
    } catch (cause) {
      if (scope && !scope.current()) return
      // Answered from another device, or the question is over: this answer is moot, and the session shows what happened.
      if (cause instanceof ApiError && SETTLED_ELSEWHERE.has(cause.code)) {
        localStorage.removeItem(storageKey)
        update({ draft: emptyDraft(question), error: null })
        actions.onSettledElsewhere?.(cause.code === 'question-answered' ? COPY.answeredOtherDevice : COPY.ended)
        await actions.onChanged().catch(() => {})
        return
      }
      // Only this refusal proves the requested destination changed without accepting the answer.
      const changed =
        !accepted && question.asyncReply && cause instanceof ApiError && cause.status === 409 && cause.code === 'question-target-changed'
      const refusal = (() => {
        if (accepted) return undefined
        if (changed) return () => COPY.targetChanged
        if (question.asyncReply && cause instanceof ApiError && cause.status === 409 && cause.code === 'question-answering')
          return () => COPY.answeringOtherDevice
        if (question.dispatch) return dispatchRefusal(cause, !!latest.draft.pending)
        if (cause instanceof ApiError && cause.status === 400 && cause.code === 'question-invalid') return () => COPY.fixAnswer
        if (question.asyncReply && !latest.draft.pending && cause instanceof ApiError && !isUncertain(cause))
          return () => inlineError(cause)
        return undefined
      })()
      if (refusal) {
        const editable = { ...value }
        delete editable.pending
        update({ draft: editable, error: refusal })
        try {
          persist(editable)
        } catch {
          update({ error: () => COPY.cannotSaveDraft })
        }
        if (changed) await actions.onChanged().catch(() => {})
        return
      }
      update({ error: () => COPY.retrySameAnswer(inlineError(cause)) })
    } finally {
      update({ busy: false })
    }
  }
  // A fully skipped async form must be explicitly declined, never sent as an empty follow-up.
  const canSubmit = (value: Draft) =>
    value.answers.every((_, index) => answers(value, index))
    && (!question.asyncReply
      || value.answers.some(item => item.optionIds.length > 0 || (value.other.includes(item.questionId) && item.other?.trim())))
  /** One answer settled: the next question, or, after the last, the whole answer goes. */
  const advance = (value: Draft) => {
    if (!answers(value, value.step)) return
    if (value.step < question.questions.length - 1) save({ ...value, step: value.step + 1 })
    else if (canSubmit(value)) void send(value)
    else save(value)
  }
  const current = question.questions[draft.step]!
  const last = draft.step === question.questions.length - 1
  const answer = draft.answers[draft.step]!
  const withAnswer = (next: Partial<QuestionAnswer>, other: boolean): Draft => ({
    ...draft,
    answers: draft.answers.map((value, index) => (index === draft.step ? { ...value, ...next } : value)),
    other: [...draft.other.filter(id => id !== current.id), ...(other ? [current.id] : [])],
  })
  const asOther = (text: string) => ({ other: text.slice(0, ANSWER_LENGTH), optionIds: current.multiple ? answer.optionIds : [] })
  const otherProblem = (text: string) => (looksSecret(text) ? COPY.sensitiveAnswer : limitProblem(current, asOther(text)))
  return {
    question,
    draft,
    busy,
    error: error?.() ?? '',
    locked,
    problem: limitProblem(current, given(draft, draft.step)),
    complete: question.asyncReply && last ? canSubmit(draft) : answers(draft, draft.step),
    choose: optionId => {
      if (locked || question.dispatch) return
      if (current.multiple) {
        const checked = answer.optionIds.includes(optionId)
        save(
          withAnswer(
            { optionIds: checked ? answer.optionIds.filter(id => id !== optionId) : [...answer.optionIds, optionId] },
            draft.other.includes(current.id),
          ),
        )
      } else {
        const note = current.input === 'note' && draft.other.includes(current.id)
        const deselect = (current.input === 'note' || current.optional) && answer.optionIds.includes(optionId)
        const next = withAnswer({ optionIds: deselect ? [] : [optionId], ...(note ? {} : { other: undefined }) }, note)
        if (current.input === 'note' || (question.asyncReply ? last || deselect : current.optional || (question.canDecline && last)))
          save(next)
        else advance(next)
      }
    },
    answerOther: text => {
      if (locked || question.dispatch || question.asyncReply) return false
      if (otherProblem(text)) {
        update({ error: () => otherProblem(text) ?? '' })
        return false
      }
      advance(withAnswer(asOther(text), true))
      return true
    },
    otherProblem,
    editAnswer: text => {
      if (locked || question.dispatch || current.input === 'options') return
      const keep = current.multiple || current.input === 'note'
      save(withAnswer({ other: text, optionIds: keep ? answer.optionIds : [] }, text !== undefined))
    },
    decline: () => {
      if (!locked && !question.dispatch && question.canDecline) void send(draft, undefined, true)
    },
    changeDispatch: dispatch => {
      if (!locked && question.dispatch) save({ ...draft, dispatch })
    },
    decideDispatch: decision => {
      if (locked || !question.dispatch || !draft.dispatch) return
      if (decision === 'confirm' && !canConfirmDispatch(question.dispatch, draft.dispatch)) return
      void send(draft, decision)
    },
    back: () => {
      if (draft.step > 0) save({ ...draft, step: draft.step - 1 })
    },
    next: () => {
      advance(draft)
    },
    send: () => {
      void send(draft)
    },
  }
}

/**
 * The agent's question, attached above the composer: who asks, 1/2, and the options as buttons with their number keys.
 * Harness forms keep typed answers inside the card. Existing composer-based questions retain their earlier draft.
 * Arm new options like an approval, even where picking one only advances to the next question.
 */
export function QuestionDrawer({
  state,
  asker,
  disabledReason,
  canAnswer,
  onOther,
  presentation,
  context,
  compact = false,
  firstKeys = false,
  actionSize = 'sm',
}: {
  presentation?: 'workbench' | 'conversation'
  context?: ReactNode
  compact?: boolean
  firstKeys?: boolean
  actionSize?: 'sm' | 'lg'
  state: QuestionDrawerState
  asker: string
  disabledReason?: string | undefined
  canAnswer: boolean
  onOther: (() => void) | undefined
}) {
  const { question, draft, locked } = state
  const current = question.questions[draft.step]!
  const answer = draft.answers[draft.step]!
  const options = current.options
  const [folded, setFolded] = useState<string>()
  const collapsed = !!question.asyncReply && folded === question.id && !state.error && !draft.pending
  // Re-arm after expanding or changing delivery targets, including a turn ending under the pointer.
  const armed = useArmed(`${question.id}:${draft.step}:${question.asyncReply ?? ''}:${collapsed}`) && !collapsed
  const retryingTurn =
    draft.pending?.asyncReply && draft.pending.asyncReply !== 'new-turn' && question.asyncReply !== draft.pending.asyncReply
  const titleId = useId()
  const card = useRef<HTMLElement>(null)
  const asyncForm = !!question.asyncReply
  useLayoutEffect(() => {
    // The previous page may have scrolled to the end of a long list of choices.
    if (asyncForm && card.current) card.current.scrollTop = 0
  }, [asyncForm, question.id, draft.step, collapsed])
  const pageKeys = presentation !== 'workbench' || firstKeys
  const [showNumbers, setShowNumbers] = useState(false)
  useEffect(() => {
    if (question.dispatch || collapsed) return undefined
    const read = () => setShowNumbers(numberKeysAt(card.current, document.activeElement, pageKeys))
    read()
    // Shortcuts depend on focus, never text. Updating here during input capture can reset a controlled
    // textarea before React has seen the first edit after switching from a choice.
    const events = ['focusin', 'focusout', 'toggle'] as const
    for (const name of events) document.addEventListener(name, read, true)
    return () => {
      for (const name of events) document.removeEventListener(name, read, true)
    }
  }, [question.dispatch, armed, pageKeys, collapsed])
  useEffect(() => {
    if (question.dispatch || locked || !armed) return undefined
    const keydown = (event: KeyboardEvent) => {
      if (!canAnswer || !numberKeysAt(card.current, event.target, pageKeys)) return
      if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey || event.isComposing || event.defaultPrevented || event.repeat)
        return
      const option = /^[1-9]$/u.test(event.key) ? options[Number(event.key) - 1] : undefined
      if (!option) return
      event.preventDefault()
      state.choose(option.id)
    }
    document.addEventListener('keydown', keydown)
    return () => {
      document.removeEventListener('keydown', keydown)
    }
  }, [question.dispatch, locked, armed, canAnswer, options, state, pageKeys])
  const last = draft.step === question.questions.length - 1
  const plan = question.dispatch && isDispatchPlan(question.dispatch)
  const continuing = !plan && question.dispatch?.tasks[0]?.continuation
  const dispatchTitle = plan ? COPY.plan : continuing ? COPY.continuation : COPY.dispatch
  const selectedCount =
    (draft.dispatch?.tasks.length ?? 0) + (question.dispatch?.consultations?.length ?? 0) - (draft.dispatch?.excluded?.length ?? 0)
  const confirmLabel =
    plan || draft.dispatch?.allowAdditions
      ? COPY.confirmPlan(selectedCount, !!draft.dispatch?.allowAdditions)
      : continuing
        ? COPY.confirmContinuation
        : COPY.dispatch
  const prompt = question.dispatch ? undefined : meaningfulQuestionPrompt(question, current.label)
  const otherSelected = draft.other.includes(current.id)
  const savedOther = otherSelected ? answer.other?.trim() : undefined
  const inline = question.canDecline === true && !question.dispatch
  const numeric = current.input === 'integer' || current.input === 'number'
  const allowsText = current.input !== 'options'
  const note = current.input === 'note' && answer.optionIds.length > 0
  const showField = inline && allowsText && (otherSelected || !options.length)
  const skip = current.optional && !answer.optionIds.length && !savedOther && !(question.asyncReply && last)
  const proposed = !!current.initialOptionIds?.length
  const showNext = current.multiple || proposed || (inline && (last || showField || current.input === 'note' || !!current.optional))
  const format = answerFormat(current)
  const hint = limitHint(current)
  // The field says its own limits; how many to choose, or what to write in the composer, is said under the choices.
  const limitLine = hint && (current.multiple || !inline) ? (state.problem ?? hint) : undefined
  const focusAnswer = useRef(false)
  useEffect(() => {
    if (showField && focusAnswer.current) card.current?.querySelector<HTMLElement>('.question-input .ui-input')?.focus()
    focusAnswer.current = false
  }, [showField])
  const advanceOnEnter = (event: React.KeyboardEvent) => {
    if (
      event.nativeEvent.isComposing
      || event.key !== 'Enter'
      || event.repeat
      || event.shiftKey
      || (!numeric && !format && !event.metaKey && !event.ctrlKey)
    )
      return
    event.preventDefault()
    event.stopPropagation()
    if (armed && !locked && state.complete && !(question.asyncReply && last)) state.next()
  }
  return (
    <Drawer
      ref={card}
      className="question-card"
      data-question-id={question.id}
      // A question waits for the person: it keeps the product's own tokens under every customisation (tokens.css).
      data-lock=""
      data-async-reply={question.asyncReply ? '' : undefined}
      data-collapsed={collapsed ? '' : undefined}
      data-presentation={presentation}
      data-compact={compact ? '' : undefined}
      data-arming={armed ? undefined : ''}
      label={question.dispatch ? dispatchTitle : COPY.question}>
      <div className="question-heading">
        <span className="question-kind" aria-hidden="true">
          <Icon icon={MessageGlyph} size={16} />
        </span>
        <div className="question-title-group">
          {question.asyncReply ? (
            <span className="question-asker" role="status">
              <VisibleText text={asker} /> ·{' '}
              {retryingTurn ? COPY.retryTarget : question.asyncReply === 'new-turn' ? COPY.startsTurn : COPY.working}
            </span>
          ) : (
            question.nonBlocking && <span className="question-asker">{COPY.nonBlocking}</span>
          )}
          {!presentation && !question.asyncReply && (
            <span className="question-asker">
              {asker}
              {COPY.asks}
            </span>
          )}
          <p id={titleId} className="question-title" aria-live={question.asyncReply ? 'polite' : undefined}>
            <VisibleText text={question.dispatch ? dispatchTitle : current.label} />
          </p>
        </div>
        {(current.multiple || current.optional || question.questions.length > 1 || question.asyncReply) && (
          <div className="question-badges">
            {current.optional && !question.asyncReply && <Badge>{COPY.optional}</Badge>}
            {current.multiple && <Badge>{COPY.multiple}</Badge>}
            {question.questions.length > 1 && (
              <span className="question-count">
                {draft.step + 1}/{question.questions.length}
              </span>
            )}
            {question.asyncReply && !draft.pending && !state.error && (
              <IconButton
                size="sm"
                label={collapsed ? COPY.expand : COPY.collapse}
                icon={collapsed ? ChevronUpGlyph : ChevronDownGlyph}
                aria-expanded={!collapsed}
                onClick={() => setFolded(collapsed ? undefined : question.id)}
              />
            )}
          </div>
        )}
      </div>
      {!collapsed && (context !== undefined || prompt !== undefined) && (
        <div className="question-meta">
          {context}
          {prompt !== undefined && (
            <p className="question-prompt">
              <VisibleText text={prompt} />
            </p>
          )}
        </div>
      )}
      {question.dispatch && draft.dispatch && (
        <DispatchReviewFields
          key={question.id}
          review={question.dispatch}
          selection={draft.dispatch}
          disabled={locked}
          onChange={state.changeDispatch}
        />
      )}
      {!collapsed && canAnswer && !question.dispatch && (!inline || options.length > 0) && (
        <div
          className="question-options"
          role="group"
          aria-labelledby={titleId}
          onKeyDown={event => {
            if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
            const items = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('.question-option:not(:disabled)')]
            const at = items.indexOf(event.target as HTMLButtonElement)
            if (at < 0 || items.length < 2) return
            event.preventDefault()
            items[(at + (event.key === 'ArrowDown' ? 1 : items.length - 1)) % items.length]?.focus()
          }}>
          {options.map((option, index) => {
            const checked = answer.optionIds.includes(option.id)
            const parsed = parseOptionLabel(option.label)
            const shortcutActive = index < 9 && armed && !locked && showNumbers
            return (
              <button
                key={option.id}
                type="button"
                className="question-option"
                disabled={locked}
                aria-disabled={armed ? undefined : true}
                aria-pressed={checked}
                aria-keyshortcuts={shortcutActive ? String(index + 1) : undefined}
                onClick={() => {
                  if (armed) state.choose(option.id)
                }}>
                <span
                  className={current.multiple ? 'question-check' : 'question-radio'}
                  data-checked={checked ? '' : undefined}
                  aria-hidden="true"
                />
                <span className="question-option-body">
                  <span className="question-option-title">
                    {parsed.recommended && <Badge className="question-recommended">{COPY.recommended}</Badge>}
                    <VisibleText text={parsed.label} />
                  </span>
                  {option.description && (
                    <span className="question-option-description">
                      <VisibleText text={option.description} />
                    </span>
                  )}
                </span>
                {index < 9 && (
                  <span className="question-option-key" data-active={shortcutActive ? '' : undefined} aria-hidden="true">
                    <Kbd>{index + 1}</Kbd>
                  </span>
                )}
              </button>
            )
          })}
          {allowsText && (
            <button
              type="button"
              className="question-option question-other"
              disabled={locked || (asyncForm && !armed) || (!inline && !onOther)}
              aria-label={note ? COPY.note : COPY.other}
              aria-pressed={otherSelected ? true : undefined}
              aria-expanded={inline ? showField : undefined}
              onClick={
                inline
                  ? () => {
                      if (showField && answer.other) {
                        card.current?.querySelector<HTMLElement>('.question-input .ui-input')?.focus()
                        return
                      }
                      focusAnswer.current = !showField
                      state.editAnswer(showField ? undefined : '')
                    }
                  : onOther
              }>
              <span className="question-other-icon" data-checked={otherSelected ? '' : undefined} aria-hidden="true">
                <Icon icon={EditGlyph} size={14} />
              </span>
              <span className="question-option-body">
                <span className="question-option-title">{note ? COPY.note : COPY.other}</span>
                {!inline && !onOther && <span className="question-option-description">{COPY.finishEditing}</span>}
                {!inline && savedOther && (
                  <span className="question-option-description">
                    <VisibleText text={savedOther} />
                  </span>
                )}
              </span>
            </button>
          )}
        </div>
      )}
      {!collapsed
        && canAnswer
        && showField
        && (numeric || format ? (
          <TextField
            key={current.id}
            className="question-input"
            label={COPY.inlineAnswer}
            value={format === 'date-time' ? localMoment(answer.other ?? '') : (answer.other ?? '')}
            disabled={locked}
            {...(numeric ? { inputMode: 'decimal' as const } : { type: format && FORMAT_INPUTS[format] })}
            maxLength={ANSWER_LENGTH}
            autoComplete="off"
            hint={hint}
            error={limitLine === undefined ? state.problem : undefined}
            onChange={event => {
              const text = event.currentTarget.value
              state.editAnswer(format === 'date-time' ? zonedMoment(text) : text)
            }}
            onKeyDown={advanceOnEnter}
          />
        ) : (
          <TextAreaField
            key={current.id}
            className="question-input"
            label={note ? COPY.note : COPY.inlineAnswer}
            rows={2}
            value={answer.other ?? ''}
            disabled={locked}
            maxLength={ANSWER_LENGTH}
            autoComplete="off"
            hint={limitLine === undefined ? hint : undefined}
            error={limitLine === undefined ? state.problem : undefined}
            onChange={event => state.editAnswer(event.currentTarget.value)}
            onKeyDown={advanceOnEnter}
          />
        ))}
      {!collapsed && canAnswer && !question.dispatch && limitLine && (
        <p className="question-limit" role="status" data-problem={state.problem ? '' : undefined}>
          {limitLine}
        </p>
      )}
      {!collapsed && canAnswer && showField && savedOther && looksSecret(savedOther) && (
        <InlineNotice tone="error">{COPY.sensitiveAnswer}</InlineNotice>
      )}
      {!collapsed && !canAnswer && <InlineNotice>{disabledReason ?? COPY.notAllowed}</InlineNotice>}
      {question.state === 'answering' && !draft.pending && !state.error && (
        <InlineNotice>{question.asyncReply ? COPY.confirming : COPY.answeredElsewhere}</InlineNotice>
      )}
      {state.error && <InlineNotice tone="error">{state.error}</InlineNotice>}
      {!collapsed && canAnswer && (question.dispatch || inline || current.multiple || proposed || draft.step > 0 || draft.pending) && (
        <div className="question-actions">
          {inline && !draft.pending && (
            <Button className="question-decline" size={actionSize} variant="ghost" disabled={!armed || locked} onClick={state.decline}>
              {question.questions.length > 1 ? COPY.declineAll : COPY.decline}
            </Button>
          )}
          {draft.step > 0 && !draft.pending && (
            <Button size={actionSize} variant="outline" disabled={state.busy} onClick={state.back}>
              {COPY.previous}
            </Button>
          )}
          {draft.pending ? (
            <Button
              size={actionSize}
              variant="primary"
              loading={state.busy}
              disabled={(!!question.dispatch || asyncForm) && !armed}
              onClick={state.send}>
              {question.dispatch
                ? draft.pending.dispatch
                  ? COPY.retryDispatch
                  : COPY.retryCancel
                : draft.pending.decline
                  ? COPY.retryDecline
                  : COPY.retry}
            </Button>
          ) : question.dispatch ? (
            <>
              <Button size={actionSize} variant="outline" disabled={!armed || locked} onClick={() => state.decideDispatch('cancel')}>
                {continuing ? COPY.cancelContinuation : COPY.cancelDispatch}
              </Button>
              <Button
                size={actionSize}
                variant="primary"
                disabled={!armed || locked || !draft.dispatch || !canConfirmDispatch(question.dispatch, draft.dispatch)}
                onClick={() => state.decideDispatch('confirm')}>
                {confirmLabel}
              </Button>
            </>
          ) : showNext ? (
            <Button
              size={actionSize}
              variant={question.asyncReply && skip ? 'outline' : 'primary'}
              loading={state.busy}
              disabled={!armed || !state.complete || locked}
              onClick={state.next}>
              {question.asyncReply && last ? COPY.submitAnswer : skip ? COPY.skip : last ? COPY.submit : COPY.next}
            </Button>
          ) : null}
        </div>
      )}
    </Drawer>
  )
}

export function QuestionResultCard({ text, messageId }: { text: string; messageId: string }) {
  let result: QuestionResult
  try {
    const value: unknown = JSON.parse(text)
    if (
      !value
      || typeof value !== 'object'
      || !('kind' in value)
      || value.kind !== 'latch.question-result'
      || !('answers' in value)
      || !Array.isArray(value.answers)
      || !value.answers.every(
        answer =>
          answer
          && typeof answer === 'object'
          && typeof answer.label === 'string'
          && Array.isArray(answer.choices)
          && answer.choices.every((choice: unknown) => typeof choice === 'string')
          && (answer.other === undefined || typeof answer.other === 'string'),
      )
    )
      return null
    result = value as QuestionResult
  } catch {
    return null
  }
  return <QuestionRecord messageId={messageId} result={result} />
}

/** Read-only history, including older messages without a question form available on the Host. */
export function QuestionRecord({
  result,
  questions,
  messageId,
}: {
  result?: Pick<QuestionResult, 'answers' | 'declined'> | undefined
  questions?: Message['suggestedQuestions']
  messageId?: string
}) {
  const answered = result && !result.declined && result.answers.length ? result.answers : undefined
  // Async replies omit skipped fields. Tool results only carry the answered rows.
  const byId = questions?.length && answered ? new Map(answered.map(answer => [answer.questionId, answer])) : undefined
  const rows = questions?.length
    ? questions.map(({ title, options }, index) => ({ title, options, answer: byId?.get(`q${index}`) }))
    : answered?.map(answer => ({ title: answer.label, options: [], answer }))
  if (!rows?.length)
    return (
      <div className="question-result question-declined" data-message-id={messageId}>
        <Icon icon={MessageGlyph} size={16} />
        {COPY.declined}
      </div>
    )
  return (
    <details className="question-result" data-message-id={messageId}>
      <summary>
        <span className="question-result-icon" aria-hidden="true">
          <Icon icon={MessageGlyph} size={16} />
        </span>
        <span>{answered ? COPY.answeredCount(answered.length) : result ? COPY.declined : COPY.questionCount(rows.length)}</span>
        <Icon icon={ChevronRightGlyph} size={12} className="question-result-chevron" />
      </summary>
      <dl>
        {rows.map(({ title, options, answer }, index) => (
          <div key={index}>
            <dt data-question-id={questions ? `q${index}` : undefined} tabIndex={questions ? -1 : undefined}>
              <VisibleText text={title} />
            </dt>
            {answer ? (
              <dd>
                <VisibleText text={listText([...answer.choices, ...(answer.other ? [answer.other] : [])], 'unit')} />
              </dd>
            ) : answered ? (
              <dd>{COPY.skipped}</dd>
            ) : (
              options.map((option, at) => (
                <dd key={at}>
                  <VisibleText text={option} />
                </dd>
              ))
            )}
          </div>
        ))}
      </dl>
    </details>
  )
}
