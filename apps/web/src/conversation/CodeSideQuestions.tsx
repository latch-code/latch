import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from 'react'
import {
  GENERAL_AGENT_ID,
  SIDE_QUESTION_CHARS,
  escapeSecurityText,
  type CustomAgentSummary,
  type SideQuestion as Question,
  type SideQuestionAnchor,
  type SideQuestionList,
  type SideQuestionTarget,
} from '@latch-code/protocol'
import { Button, CodeGlyph, Dialog, InlineNotice, MessageGlyph, StatusWord, TerminalGlyph } from '@latch-code/ui'
import { AgentAvatar } from '../agents/AgentAvatar.tsx'
import { AgentReplyContent } from '../agents/AgentReplyContent.tsx'
import { askAgentLabel } from '../agents/chat.ts'
import { AGENT_SPACE_COPY } from '../agents/spaceCopy.ts'
import { ApiError, api, errorMessage, isUncertain, newRequestId } from '../core/api.ts'
import { defineCopy, useLocale } from '../core/i18n.ts'
import { quotedExcerpt } from '../composer/quotedExcerpt.ts'
import { VisibleText } from '../components/VisibleText.tsx'
import { middleEllipsis } from '../format.ts'
import { textRange } from './codeSideSelection.ts'
import { useStableCallback } from '../hooks/useStableCallback.ts'
import {
  claimSideQuestionReceipt,
  settleSideQuestionReceipt,
  sideQuestionReceipt,
  sideQuestionReceiptKey,
} from '../core/sideQuestionReceipts.ts'

export const SIDE_QUESTION_COPY = defineCopy(
  {
    agents: '我的 Agent',
    target: '回答的 Agent',
    chooseTarget: '请选择',
    ask: '提问',
    followUp: '继续问',
    followUpExcerpt: '本次发送输入框里的文字和原选区。',
    followUpQuestion: '本次只发送输入框里的文字。',
    quoteAnswer: '引用上条回答',
    answerExcerpt: '回答摘录',
    quoteTooLong: '问题和引用合计最多 4,000 字符，请缩短摘录。',
    addQuote: '添加引用',
    cancelQuote: '取消引用',
    targetUnavailable: '这位 Agent 暂时无法回答。',
    question: '问题',
    excerpt: '引用原文',
    consultation: 'Code 旁问',
    selection: '请选择这里一段连续的文字再提问。',
    cancel: '取消',
    discard: '放弃等待回执',
    review: '查看问题',
    waiting: '正在回答',
    sending: '正在发送',
    unknown: '发送结果未知',
    retry: '重试',
    failed: '未能回答',
    interrupted: '回答中断',
    empty: '没有收到文字回答。',
    insert: '插入到 Code 草稿',
    inserted: '已插入 Code 草稿',
    history: '提问记录',
    originalTurn: '定位原回合',
    changedDiff: '差异已变化 · 保留原选区',
    selectAgain: '请重新选择要引用的文字。',
    message: '消息',
    tool: '工具输出',
    diff: '差异',
  },
  {
    agents: 'My Agents',
    target: 'Agent to ask',
    chooseTarget: 'Choose an assistant',
    ask: 'Ask',
    followUp: 'Ask a follow-up',
    followUpExcerpt: 'This sends the text in the question box and the original excerpt.',
    followUpQuestion: 'This sends only the text in the question box.',
    quoteAnswer: 'Quote previous answer',
    answerExcerpt: 'Answer excerpt',
    quoteTooLong: 'The question and quote can total up to 4,000 characters. Shorten the excerpt to fit.',
    addQuote: 'Add quote',
    cancelQuote: 'Cancel quote',
    targetUnavailable: 'This Agent can’t answer right now.',
    question: 'Question',
    excerpt: 'Source excerpt',
    consultation: 'Code side question',
    selection: 'Select a continuous passage here first.',
    cancel: 'Cancel',
    discard: 'Stop waiting for receipt',
    review: 'View question',
    waiting: 'Answering',
    sending: 'Sending',
    unknown: 'Send outcome unknown',
    retry: 'Retry',
    failed: 'Could not answer',
    interrupted: 'Answer interrupted',
    empty: 'No text answer received.',
    insert: 'Insert into Code draft',
    inserted: 'Inserted into Code draft',
    history: 'Agent questions',
    originalTurn: 'Find original turn',
    changedDiff: 'Diff changed · Original excerpt kept',
    selectAgain: 'Select the text you want to quote again.',
    message: 'Message',
    tool: 'Tool output',
    diff: 'Diff',
  },
)

type Draft = {
  anchor: SideQuestionAnchor
  targetAgentId: string
  question: string
  followUp?: { targetName: string }
  receipt?: { id: string; phase: 'sending' | 'unknown'; targetName: string }
  error?: string
  sourceStale?: boolean
  minimized?: boolean
}
type Questions = SideQuestionList

interface Controls {
  targets: readonly SideQuestionTarget[]
  selectedTargetName: string | undefined
  canOpen: boolean
  open(anchor: SideQuestionAnchor, targetAgentId?: string): void
  followUp: (item: Question, question: string) => boolean
  followUpTarget: (agentId: string) => SideQuestionTarget | undefined
  insert?: (text: string) => boolean
}

const NO_TARGETS: readonly SideQuestionTarget[] = []
const QuestionsContext = createContext<Questions['questions'] | undefined>(undefined)
const AgentsContext = createContext<readonly CustomAgentSummary[] | undefined>(undefined)
const PendingContext = createContext<ReactNode>(null)
const SelectedMessageContext = createContext<string | undefined>(undefined)
const ControlsContext = createContext<Controls | undefined>(undefined)
export const useCodeSideQuestions = () => useContext(ControlsContext)

export function CodeSideQuestions({
  sessionId,
  deviceId,
  privateEpoch,
  identity,
  canAsk,
  connected,
  agents,
  children,
  onInsert,
}: {
  sessionId: string | undefined
  deviceId: string
  privateEpoch: string
  identity: string
  canAsk: boolean
  connected: boolean
  agents?: readonly CustomAgentSummary[] | undefined
  children: ReactNode
  onInsert?: ((text: string) => void) | undefined
}) {
  useLocale()
  const path = sessionId ? `tasks/${encodeURIComponent(sessionId)}/side-questions` : undefined
  const key = sessionId ? sideQuestionReceiptKey(deviceId, sessionId) : undefined
  const [marker, setMarker] = useState<string>()
  const [source, setSource] = useState(identity)
  const [data, setData] = useState<Questions>()
  const [draft, setDraft] = useState<Draft>()
  const [selectedTargetId, setSelectedTargetId] = useState('')
  const [refresh, setRefresh] = useState(0)
  const [denied, setDenied] = useState(false)
  const [selectedMessage, setSelectedMessage] = useState<string>()
  const remembered = useRef(new Map<string, Draft>())
  const rememberedEpoch = useRef(privateEpoch)
  const sending = useRef<AbortController>(null)
  const read = useRef<AbortController>(null)
  // Refresh the Host's redacted roster on an Agent edit without waiting for the next poll.
  const readKey = JSON.stringify([identity, refresh, agents?.map(({ id, revision }) => [id, revision])])
  const currentRead = useRef(readKey)
  useLayoutEffect(() => {
    currentRead.current = readKey
  }, [readKey])
  const currentSource = useRef(source)
  const insertionAvailable = onInsert !== undefined
  const insert = useStableCallback((answer: string) => {
    if (!onInsert || !canAsk) return false
    onInsert(quotedExcerpt('agent', answer))
    return true
  })
  const generalName = AGENT_SPACE_COPY.general
  const targets = useMemo(
    () => data?.targets.map(target => (target.id === GENERAL_AGENT_ID ? { ...target, name: generalName } : target)),
    [data?.targets, generalName],
  )
  const findTarget = useCallback((id: string) => targets?.find(target => target.id === id), [targets])
  const selectedTarget = findTarget(selectedTargetId)
  const orderedQuestions = useMemo(() => data?.questions.toReversed(), [data?.questions])
  const targetAvailable = Boolean(targets?.length)
  const unknown = draft?.receipt?.phase === 'unknown' || (marker !== undefined && !draft?.receipt)
  const held = draft?.minimized === true || marker !== undefined
  const rapidPoll = unknown || data?.questions.some(question => question.status === 'running') === true
  const canOpen = canAsk && connected && !denied && !held && draft === undefined

  if (source !== identity) {
    setSource(identity)
    setData(undefined)
    setDraft(undefined)
    setSelectedTargetId('')
    setMarker(undefined)
    setDenied(false)
    setSelectedMessage(undefined)
  }

  const refuse = useCallback((cause: unknown) => {
    if (!(cause instanceof ApiError) || (cause.status !== 401 && cause.status !== 403 && cause.status !== 404)) return false
    setDraft(undefined)
    setData(undefined)
    setDenied(true)
    return true
  }, [])

  useLayoutEffect(() => {
    currentSource.current = identity
    return () => {
      sending.current?.abort()
      sending.current = null
    }
  }, [identity])
  useLayoutEffect(() => {
    if (rememberedEpoch.current === privateEpoch) return
    remembered.current.clear()
    rememberedEpoch.current = privateEpoch
  }, [privateEpoch])
  useLayoutEffect(() => {
    if (!key) return undefined
    const sync = () => {
      if (currentSource.current !== identity) return
      const id = sideQuestionReceipt(key)
      setMarker(id)
      const saved = id && remembered.current.get(id)
      setDraft(previous => {
        if (previous?.receipt?.id && previous.receipt.id !== id) return saved || undefined
        return previous ?? (saved || undefined)
      })
    }
    sync()
    const storageChanged = (event: StorageEvent) => {
      if (event.key === key || event.key === null) sync()
    }
    window.addEventListener('storage', storageChanged)
    return () => window.removeEventListener('storage', storageChanged)
  }, [key, identity])

  const settle = useStableCallback(async (receiptKey: string, id: string) => {
    await settleSideQuestionReceipt(receiptKey, id)
    remembered.current.delete(id)
    setMarker(previous => (previous === id ? undefined : previous))
    setDraft(previous => (previous?.receipt?.id === id ? undefined : previous))
  })
  useEffect(() => {
    if (!path || !key || !connected) return undefined
    const controller = new AbortController()
    const delay = rapidPoll ? 1250 : 15_000
    read.current = controller
    let timer: ReturnType<typeof setTimeout>
    const poll = async () => {
      try {
        const next = await api<Questions>(path, { signal: controller.signal })
        if (controller.signal.aborted || currentRead.current !== readKey) return
        const containsTarget = (id: string) => next.targets.some(target => target.id === id)
        setDenied(false)
        setData(next)
        setSelectedTargetId(id => (id && !containsTarget(id) ? '' : id))
        setDraft(previous =>
          previous?.targetAgentId && !previous.receipt && !previous.followUp && !containsTarget(previous.targetAgentId)
            ? { ...previous, targetAgentId: '' }
            : previous,
        )
        const pending = sideQuestionReceipt(key)
        if (pending && next.questions.some(question => question.requestId === pending)) await settle(key, pending)
      } catch (cause) {
        if (!controller.signal.aborted && currentRead.current === readKey) refuse(cause)
      } finally {
        if (!controller.signal.aborted) timer = setTimeout(() => void poll(), delay)
      }
    }
    void poll()
    return () => {
      controller.abort()
      clearTimeout(timer)
    }
  }, [path, key, readKey, connected, rapidPoll, refuse, settle])

  useEffect(() => {
    if (!canAsk || !connected || !targetAvailable || held) return undefined
    const changed = () => {
      const selected = window.getSelection()
      if (!selected?.anchorNode || selected.isCollapsed) {
        setSelectedMessage(undefined)
        return
      }
      const node = selected.anchorNode
      const element = node instanceof Element ? node : node.parentElement
      setSelectedMessage(element?.closest<HTMLElement>('.message-user, .message-assistant')?.dataset.messageId)
    }
    document.addEventListener('selectionchange', changed)
    return () => document.removeEventListener('selectionchange', changed)
  }, [canAsk, connected, targetAvailable, held])

  const open = useCallback(
    (anchor: SideQuestionAnchor, targetAgentId?: string) => {
      if (!canOpen || !targetAvailable || (targetAgentId !== undefined && !findTarget(targetAgentId))) return
      if (targetAgentId !== undefined) setSelectedTargetId(targetAgentId)
      setDraft(previous => previous ?? { anchor, targetAgentId: targetAgentId ?? selectedTarget?.id ?? '', question: '' })
    },
    [canOpen, targetAvailable, findTarget, selectedTarget],
  )
  const send = useStableCallback(async (current: Draft) => {
    const targetName = current.receipt?.targetName ?? findTarget(current.targetAgentId)?.name
    if (
      !path
      || !key
      || !canAsk
      || !connected
      || current.receipt?.phase === 'sending'
      || sending.current
      || !current.question.trim()
      || !targetName
      || (!current.receipt && current.sourceStale)
    )
      return
    const id = current.receipt?.id ?? newRequestId()
    const controller = new AbortController()
    sending.current = controller
    const retrying: Draft = { ...current, receipt: { id, phase: 'unknown', targetName }, minimized: true }
    try {
      const claimed = await claimSideQuestionReceipt(key, id, !!current.receipt)
      if (controller.signal.aborted || currentSource.current !== identity) {
        if (claimed && !current.receipt) await settleSideQuestionReceipt(key, id)
        return
      }
      if (!claimed) {
        setMarker(sideQuestionReceipt(key))
        setDraft(undefined)
        return
      }
      if (remembered.current.size >= 32) {
        const oldest = remembered.current.keys().next().value
        if (oldest) remembered.current.delete(oldest)
      }
      remembered.current.set(id, retrying)
      setMarker(id)
      setDraft({ ...current, receipt: { id, phase: 'sending', targetName }, minimized: true })
      const { question } = await api<{ question: Question }>(path, {
        method: 'POST',
        signal: controller.signal,
        body: { requestId: id, targetAgentId: current.targetAgentId, question: current.question.trim(), anchor: current.anchor },
      })
      if (controller.signal.aborted || currentSource.current !== identity) return
      read.current?.abort()
      setData(
        previous =>
          previous && {
            ...previous,
            questions: [question, ...previous.questions.filter(item => item.id !== question.id)],
          },
      )
      await settle(key, id)
    } catch (cause) {
      if (controller.signal.aborted || currentSource.current !== identity) return
      if (refuse(cause)) {
        // The Host can lose authorization while returning an already committed receipt.
        remembered.current.delete(id)
        return
      }
      if (isUncertain(cause)) {
        const unsettled = { ...retrying, error: errorMessage(cause) }
        remembered.current.set(id, unsettled)
        setDraft(previous => (previous?.receipt?.id === id ? unsettled : previous))
      } else {
        await settle(key, id)
        if (controller.signal.aborted || currentSource.current !== identity) return
        setDraft({
          ...current,
          receipt: undefined,
          error: errorMessage(cause),
          sourceStale: cause instanceof ApiError && cause.code === 'side-question-source-changed',
          minimized: true,
        })
      }
    } finally {
      if (sending.current === controller) sending.current = null
      if (!controller.signal.aborted && currentSource.current === identity) setRefresh(value => value + 1)
    }
  })
  const followUp = useCallback(
    (item: Question, question: string) => {
      if (!canOpen || !findTarget(item.target.id) || sending.current || !question.trim()) return false
      void send({ anchor: item.anchor, targetAgentId: item.target.id, question, followUp: { targetName: item.target.name } })
      return true
    },
    [canOpen, findTarget, send],
  )
  const controls = useMemo<Controls | undefined>(
    () =>
      !path || denied || source !== identity
        ? undefined
        : {
            targets: canOpen ? (targets ?? NO_TARGETS) : NO_TARGETS,
            selectedTargetName: selectedTarget?.name,
            canOpen,
            open,
            followUp,
            followUpTarget: agentId => (canAsk ? findTarget(agentId) : undefined),
            ...(canAsk && insertionAvailable ? { insert } : {}),
          },
    [path, denied, source, identity, canAsk, canOpen, targets, selectedTarget, open, followUp, findTarget, insertionAvailable, insert],
  )
  const close = () => {
    setDraft(previous => (previous?.receipt ? { ...previous, minimized: true } : undefined))
  }
  const draftTarget = draft && findTarget(draft.targetAgentId)
  const recordedTargetName = draft?.receipt?.targetName ?? draft?.followUp?.targetName
  const draftTargetName =
    draftTarget?.name ?? (recordedTargetName && draft?.targetAgentId === GENERAL_AGENT_ID ? generalName : recordedTargetName)
  const askLabel = askAgentLabel(draftTargetName)
  return (
    <QuestionsContext.Provider value={!path || denied || source !== identity ? undefined : orderedQuestions}>
      <ControlsContext.Provider value={controls}>
        <AgentsContext.Provider value={agents}>
          <PendingContext.Provider
            value={
              canAsk && controls && (draft?.minimized || (marker && !draft)) ? (
                <div className="code-side-pending">
                  <StatusWord tone={unknown ? 'warn' : draft?.error ? 'failed' : 'running'}>
                    {unknown ? SIDE_QUESTION_COPY.unknown : draft?.error ? SIDE_QUESTION_COPY.failed : SIDE_QUESTION_COPY.sending}
                  </StatusWord>
                  {draft && draft.receipt?.phase !== 'sending' && (
                    <Button size="sm" variant="ghost" onClick={() => setDraft({ ...draft, minimized: false })}>
                      {SIDE_QUESTION_COPY.review}
                    </Button>
                  )}
                  {!draft && key && marker && (
                    <Button size="sm" variant="ghost" onClick={() => void settle(key, marker)}>
                      {SIDE_QUESTION_COPY.discard}
                    </Button>
                  )}
                </div>
              ) : null
            }>
            <SelectedMessageContext.Provider value={selectedMessage}>{children}</SelectedMessageContext.Provider>
          </PendingContext.Provider>
        </AgentsContext.Provider>
        {draft && !draft.minimized && canAsk && controls && (
          <Dialog
            open
            className="code-side-dialog"
            title={<VisibleText text={askLabel} />}
            size="lg"
            onClose={close}
            footer={
              <>
                {unknown ? (
                  <Button
                    size="md"
                    onClick={() => {
                      if (key && draft.receipt) void settle(key, draft.receipt.id)
                    }}>
                    {SIDE_QUESTION_COPY.discard}
                  </Button>
                ) : (
                  <Button size="md" onClick={close}>
                    {SIDE_QUESTION_COPY.cancel}
                  </Button>
                )}
                <Button
                  size="md"
                  variant="primary"
                  className="code-side-send"
                  type="submit"
                  form="code-side-question"
                  disabled={
                    !connected
                    || !draft.question.trim()
                    || draft.receipt?.phase === 'sending'
                    || (!draft.receipt && (!draftTarget || draft.sourceStale))
                  }>
                  {draft.receipt?.phase === 'sending' ? (
                    SIDE_QUESTION_COPY.sending
                  ) : unknown ? (
                    SIDE_QUESTION_COPY.retry
                  ) : (
                    <VisibleText text={askLabel} />
                  )}
                </Button>
              </>
            }>
            <form
              id="code-side-question"
              className="code-side-form"
              onSubmit={event => {
                event.preventDefault()
                void send(draft)
              }}>
              <label>
                {SIDE_QUESTION_COPY.target}
                {draft.followUp || draft.receipt ? (
                  <strong>
                    <VisibleText text={draftTargetName ?? ''} />
                  </strong>
                ) : (
                  <select
                    data-autofocus={draftTarget ? undefined : ''}
                    value={draftTarget?.id ?? ''}
                    onChange={event => {
                      const targetAgentId = event.currentTarget.value
                      setSelectedTargetId(targetAgentId)
                      setDraft({ ...draft, targetAgentId })
                    }}>
                    <option value="" disabled>
                      {SIDE_QUESTION_COPY.chooseTarget}
                    </option>
                    {targets?.map(target => (
                      <option key={target.id} value={target.id}>
                        {escapeSecurityText(target.name)}
                      </option>
                    ))}
                  </select>
                )}
              </label>
              {'text' in draft.anchor && <SourceQuote anchor={draft.anchor} />}
              <label>
                {SIDE_QUESTION_COPY.question}
                <textarea
                  data-autofocus={draftTarget && !draft.receipt ? '' : undefined}
                  rows={4}
                  value={draft.question}
                  maxLength={SIDE_QUESTION_CHARS}
                  disabled={!!draft.receipt}
                  onChange={event => setDraft({ ...draft, question: event.target.value })}
                />
              </label>
              {draft.followUp && <FollowUpScope anchor={draft.anchor} />}
              {draft.error && (
                <InlineNotice tone={unknown ? 'warn' : 'error'}>
                  {unknown ? SIDE_QUESTION_COPY.unknown + ' · ' + draft.error : draft.error}
                </InlineNotice>
              )}
            </form>
          </Dialog>
        )}
      </ControlsContext.Provider>
    </QuestionsContext.Provider>
  )
}

function SourceQuote({ anchor }: { anchor: Exclude<SideQuestionAnchor, { kind: 'session' }> }) {
  const Icon = anchor.kind === 'message' ? MessageGlyph : anchor.kind === 'tool' ? TerminalGlyph : CodeGlyph
  const label =
    anchor.kind === 'message' ? SIDE_QUESTION_COPY.message : anchor.kind === 'tool' ? SIDE_QUESTION_COPY.tool : SIDE_QUESTION_COPY.diff
  return (
    <blockquote className="code-side-quote" aria-label={SIDE_QUESTION_COPY.excerpt}>
      <div className="code-side-source">
        <Icon size={12} aria-hidden="true" />
        {label}
        {anchor.kind === 'diff' && (
          <code>
            <VisibleText text={anchor.path} />
          </code>
        )}
      </div>
      <pre>
        <VisibleText text={anchor.text} />
      </pre>
    </blockquote>
  )
}

function FollowUpScope({ anchor, id }: { anchor: SideQuestionAnchor; id?: string }) {
  return (
    <p id={id} className="agent-exchange-note">
      {'text' in anchor ? SIDE_QUESTION_COPY.followUpExcerpt : SIDE_QUESTION_COPY.followUpQuestion}
    </p>
  )
}

function InlineQuestion({
  id,
  anchor,
  answer,
  disabled,
  error,
  onClose,
  onSubmit,
}: {
  id: string
  anchor: SideQuestionAnchor
  answer: string | undefined
  disabled: boolean
  error: string | undefined
  onClose: () => void
  onSubmit: (question: string) => boolean
}) {
  const hintId = useId()
  const input = useRef<HTMLTextAreaElement>(null)
  const quoteInput = useRef<HTMLTextAreaElement>(null)
  const [question, setQuestion] = useState('')
  const [quoteDraft, setQuoteDraft] = useState<string>()
  const editingQuote = quoteDraft !== undefined
  useLayoutEffect(() => {
    if (editingQuote) quoteInput.current?.focus()
    else input.current?.focus()
  }, [editingQuote])
  const withQuote = (text: string) => `${question}${question ? '\n\n' : ''}${quotedExcerpt('side', text)}`
  const quoteFits = quoteDraft !== undefined && quoteDraft.trim() && withQuote(quoteDraft).length <= SIDE_QUESTION_CHARS
  const sendAllowed = !error && !disabled && !editingQuote && !!question.trim()
  return (
    <form
      id={id}
      className="code-side-form code-side-inline"
      onSubmit={event => {
        event.preventDefault()
        if (sendAllowed && onSubmit(question)) onClose()
      }}>
      <label>
        {SIDE_QUESTION_COPY.question}
        <textarea
          ref={input}
          aria-describedby={hintId}
          rows={Math.min(6, Math.max(2, question.split('\n').length))}
          maxLength={SIDE_QUESTION_CHARS}
          value={question}
          onChange={event => setQuestion(event.target.value)}
        />
      </label>
      <FollowUpScope anchor={anchor} id={hintId} />
      {editingQuote && (
        <div className="code-side-quote-editor">
          <label>
            {SIDE_QUESTION_COPY.answerExcerpt}
            <textarea ref={quoteInput} value={quoteDraft} rows={3} onChange={event => setQuoteDraft(event.target.value)} />
          </label>
          {quoteDraft.trim() && !quoteFits && <p className="agent-exchange-note">{SIDE_QUESTION_COPY.quoteTooLong}</p>}
          <div className="agent-exchange-actions">
            <Button size="sm" variant="ghost" onClick={() => setQuoteDraft(undefined)}>
              {SIDE_QUESTION_COPY.cancelQuote}
            </Button>
            <Button
              size="sm"
              disabled={!quoteFits}
              onClick={() => {
                setQuestion(withQuote(quoteDraft))
                setQuoteDraft(undefined)
              }}>
              {SIDE_QUESTION_COPY.addQuote}
            </Button>
          </div>
        </div>
      )}
      {error && <InlineNotice tone="warn">{error}</InlineNotice>}
      <div className="agent-exchange-actions">
        {!editingQuote && answer && (
          <Button
            size="sm"
            variant="ghost"
            onClick={() => {
              const combined = withQuote(answer)
              if (combined.length > SIDE_QUESTION_CHARS) setQuoteDraft(answer)
              else {
                setQuestion(combined)
                input.current?.focus()
              }
            }}>
            {SIDE_QUESTION_COPY.quoteAnswer}
          </Button>
        )}
        <div className="agent-exchange-actions code-side-inline-submit">
          <Button size="sm" variant="ghost" onClick={onClose}>
            {SIDE_QUESTION_COPY.cancel}
          </Button>
          <Button size="sm" variant="primary" type="submit" disabled={!sendAllowed}>
            {SIDE_QUESTION_COPY.ask}
          </Button>
        </div>
      </div>
    </form>
  )
}

function Answer({ item, sourceChanged = false }: { item: Question; sourceChanged?: boolean }) {
  const controls = useCodeSideQuestions()
  const agents = useContext(AgentsContext)
  const location = useId()
  const followUpButton = useRef<HTMLButtonElement>(null)
  const [isEditing, setEditing] = useState(false)
  const [inserted, setInserted] = useState(false)
  const avatar = item.target.id === GENERAL_AGENT_ID ? 'general' : agents?.find(agent => agent.id === item.target.id)?.avatar
  const answer = item.status === 'completed' && item.answer ? item.answer : undefined
  const target = controls?.followUpTarget(item.target.id)
  const followUp = item.status !== 'running' && !sourceChanged && target !== undefined
  const close = () => {
    setEditing(false)
    followUpButton.current?.focus()
  }
  return (
    <aside className="agent-exchange code-side-answer" data-question-id={item.id} aria-label={SIDE_QUESTION_COPY.consultation}>
      <div className="agent-exchange-prompt message message-user">
        <div className="agent-exchange-byline">{SIDE_QUESTION_COPY.consultation}</div>
        <div className="user-bubble code-side-question">
          {'text' in item.anchor && <SourceQuote anchor={item.anchor} />}
          <p>
            <VisibleText text={item.question} />
          </p>
        </div>
        {sourceChanged && <StatusWord tone="warn">{SIDE_QUESTION_COPY.changedDiff}</StatusWord>}
      </div>
      <div className="agent-exchange-reply message message-assistant">
        <div className="code-side-byline">
          {avatar ? <AgentAvatar avatar={avatar} size={20} still /> : <MessageGlyph size={16} aria-hidden="true" />}
          <strong>
            <VisibleText text={item.target.name} />
          </strong>
        </div>
        <div className="code-side-response message-text" aria-live="polite">
          {item.status === 'failed' || item.status === 'interrupted' ? (
            <InlineNotice tone={item.status === 'failed' ? 'error' : 'warn'}>
              {item.status === 'failed' ? SIDE_QUESTION_COPY.failed : SIDE_QUESTION_COPY.interrupted}
              {item.failure && (
                <>
                  {' '}
                  · <VisibleText text={item.failure} />
                </>
              )}
            </InlineNotice>
          ) : answer ? (
            <AgentReplyContent text={answer} />
          ) : item.status === 'running' ? (
            <StatusWord tone="running">{SIDE_QUESTION_COPY.waiting}</StatusWord>
          ) : (
            <span className="agent-exchange-status">{SIDE_QUESTION_COPY.empty}</span>
          )}
        </div>
        {((answer && controls?.insert) || followUp) && (
          <div className="agent-exchange-actions">
            {((followUp && controls) || isEditing) && (
              <Button
                size="sm"
                variant="secondary"
                className="code-side-follow-up"
                ref={followUpButton}
                tooltip={SIDE_QUESTION_COPY.followUp}
                aria-expanded={isEditing}
                aria-controls={isEditing ? location : undefined}
                disabled={!controls?.canOpen && !isEditing}
                onClick={() => setEditing(!isEditing)}>
                <VisibleText text={askAgentLabel(target?.name ?? item.target.name)} />
              </Button>
            )}
            {answer && controls?.insert && (
              <Button
                size="sm"
                variant="ghost"
                disabled={inserted}
                onClick={() => {
                  if (controls.insert?.(answer)) setInserted(true)
                }}>
                {inserted ? SIDE_QUESTION_COPY.inserted : SIDE_QUESTION_COPY.insert}
              </Button>
            )}
          </div>
        )}
        {isEditing && (
          <InlineQuestion
            id={location}
            anchor={item.anchor}
            answer={answer}
            disabled={!controls?.canOpen}
            error={sourceChanged ? SIDE_QUESTION_COPY.selectAgain : !target ? SIDE_QUESTION_COPY.targetUnavailable : undefined}
            onClose={close}
            onSubmit={question => controls?.followUp(item, question) === true}
          />
        )}
      </div>
    </aside>
  )
}

export function CodeSideAnswers({
  match,
  sourceChanged,
}: {
  match: (anchor: SideQuestionAnchor) => boolean
  sourceChanged?: (anchor: SideQuestionAnchor) => boolean
}) {
  const questions = useContext(QuestionsContext)
  return questions
    ?.filter(item => match(item.anchor))
    .map(item => <Answer key={item.id} item={item} sourceChanged={sourceChanged?.(item.anchor) === true} />)
}

export function CodeSideQuestionHistory({
  hasTurn,
  revealTurn,
}: {
  hasTurn: (messageId: string) => boolean
  revealTurn: (messageId: string) => void
}) {
  const questions = useContext(QuestionsContext)
  const pending = useContext(PendingContext)
  if (!questions?.length && !pending) return null
  const ordered = questions ?? []
  const sessionOnly = ordered.filter(item => item.anchor.kind === 'session' && item.anchor.messageId === undefined)
  const linked = ordered.filter(item => item.anchor.kind !== 'session' || item.anchor.messageId !== undefined)
  return (
    <div className="code-side-history">
      {pending}
      {sessionOnly.map(item => (
        <Answer key={item.id} item={item} />
      ))}
      {linked.length > 0 && (
        <details>
          <summary>{SIDE_QUESTION_COPY.history}</summary>
          {linked.map(item => {
            const { anchor } = item
            if (anchor.kind === 'session') {
              const messageId = anchor.messageId
              return messageId && hasTurn(messageId) ? (
                <div key={item.id}>
                  <Button size="sm" variant="ghost" onClick={() => revealTurn(messageId)}>
                    {SIDE_QUESTION_COPY.originalTurn}
                    {' · '}
                    <VisibleText text={middleEllipsis(item.question, 18)} />
                  </Button>
                </div>
              ) : (
                <Answer key={item.id} item={item} />
              )
            }
            return <Answer key={item.id} item={item} />
          })}
        </details>
      )}
    </div>
  )
}

export function CodeSideAsk({
  source,
  anchor,
  hideUntilFocus = false,
}: {
  source: RefObject<HTMLElement | null>
  anchor: (range: Range | undefined) => SideQuestionAnchor | undefined
  hideUntilFocus?: boolean
}) {
  useLocale()
  const controls = useCodeSideQuestions()
  const captured = useRef<{ anchor: SideQuestionAnchor | undefined }>(null)
  const [error, setError] = useState(false)
  if (!controls?.targets.length) return null
  const selected = () => {
    const selection = window.getSelection()
    if (!selection?.rangeCount || selection.isCollapsed || !source.current) return undefined
    const range = selection.getRangeAt(0)
    return range.intersectsNode(source.current) ? range : undefined
  }
  return (
    <div className="code-side-action" data-focus-only={hideUntilFocus && !error ? '' : undefined}>
      <Button
        size="sm"
        variant="ghost"
        icon={MessageGlyph}
        onPointerDown={event => {
          const range = selected()
          if (range) event.preventDefault()
          captured.current = { anchor: anchor(range) }
        }}
        onPointerCancel={() => {
          captured.current = null
        }}
        onClick={() => {
          const quote = captured.current ? captured.current.anchor : anchor(selected())
          captured.current = null
          setError(!quote)
          if (quote) controls.open(quote)
        }}>
        <VisibleText text={askAgentLabel(controls.selectedTargetName)} />
      </Button>
      {error && (
        <span className="code-side-hint" role="status">
          {SIDE_QUESTION_COPY.selection}
        </span>
      )}
    </div>
  )
}

export function CodeSideTextQuestion({
  kind,
  messageId,
  raw,
  terminal,
  source,
  ask = true,
  answers = true,
}: {
  kind: 'message' | 'tool'
  messageId: string
  raw: string
  terminal?: string | undefined
  source: RefObject<HTMLElement | null>
  ask?: boolean
  answers?: boolean
}) {
  const selectedMessage = useContext(SelectedMessageContext)
  return (
    <>
      {ask && raw && (
        <CodeSideAsk
          source={source}
          hideUntilFocus={kind === 'message' && selectedMessage !== messageId}
          anchor={range => {
            if (!range || !source.current) return undefined
            if (kind === 'tool' && terminal && raw !== terminal) {
              const quote = textRange(terminal, source.current, range)
              if (quote) return { kind, messageId, format: 'terminal', ...quote }
            }
            const quote = textRange(raw, source.current, range)
            return quote ? { kind, messageId, ...quote } : undefined
          }}
        />
      )}
      {answers && <CodeSideAnswers match={anchor => anchor.kind === kind && anchor.messageId === messageId} />}
    </>
  )
}
