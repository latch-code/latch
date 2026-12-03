import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from 'react'
import {
  SIDE_QUESTION_CHARS,
  type SideQuestion as Question,
  type SideQuestionAnchor,
  type SideQuestionList,
  type SideQuestionTarget,
} from '@latch-code/protocol'
import { Button, Dialog, InlineNotice, MessageGlyph, StatusWord } from '@latch-code/ui'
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
    open: '问我的 Agent',
    agents: '我的 Agent',
    target: '回答的 Agent',
    ask: '提问',
    question: '问题',
    excerpt: '引用原文',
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
    message: '消息',
    tool: '工具输出',
    diff: '差异',
  },
  {
    open: 'Ask my Agent',
    agents: 'My Agents',
    target: 'Agent to ask',
    ask: 'Ask',
    question: 'Question',
    excerpt: 'Source excerpt',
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
    message: 'Message',
    tool: 'Tool output',
    diff: 'Diff',
  },
)

type Draft = {
  anchor: SideQuestionAnchor
  targetAgentId: string
  question: string
  receipt?: { id: string; phase: 'sending' | 'unknown' }
  error?: string
  minimized?: boolean
}
type Questions = SideQuestionList

interface Controls {
  targets: readonly SideQuestionTarget[]
  open(anchor: SideQuestionAnchor, targetAgentId?: string): void
  insert?: (text: string) => boolean
}

const NO_TARGETS: readonly SideQuestionTarget[] = []
const QuestionsContext = createContext<Questions['questions'] | undefined>(undefined)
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
  children,
  onInsert,
}: {
  sessionId: string | undefined
  deviceId: string
  privateEpoch: string
  identity: string
  canAsk: boolean
  connected: boolean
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
  const [refresh, setRefresh] = useState(0)
  const [denied, setDenied] = useState(false)
  const [selectedMessage, setSelectedMessage] = useState<string>()
  const remembered = useRef(new Map<string, Draft>())
  const rememberedEpoch = useRef(privateEpoch)
  const sending = useRef<AbortController>(null)
  const read = useRef<AbortController>(null)
  const readKey = identity + ':' + refresh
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
  const targets = data?.targets
  const targetAvailable = Boolean(targets?.length)
  const unknown = draft?.receipt?.phase === 'unknown' || (marker !== undefined && !draft?.receipt)
  const held = draft?.minimized === true || marker !== undefined
  const rapidPoll = unknown || data?.questions.some(question => question.status === 'running') === true

  if (source !== identity) {
    setSource(identity)
    setData(undefined)
    setDraft(undefined)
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
        setDenied(false)
        setData(next)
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
      if (!canAsk || !connected || denied || held || !targets?.length) return
      const target = targetAgentId === undefined ? targets[0] : targets.find(agent => agent.id === targetAgentId)
      if (target) setDraft(previous => previous ?? { anchor, targetAgentId: target.id, question: '' })
    },
    [canAsk, connected, denied, held, targets],
  )
  const send = useStableCallback(async (current: Draft) => {
    if (!path || !key || !canAsk || !connected || current.receipt?.phase === 'sending' || sending.current || !current.question.trim())
      return
    const id = current.receipt?.id ?? newRequestId()
    const controller = new AbortController()
    sending.current = controller
    const retrying: Draft = { ...current, receipt: { id, phase: 'unknown' }, minimized: true }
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
      setDraft({ ...current, receipt: { id, phase: 'sending' }, minimized: true })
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
          anchor: current.anchor,
          targetAgentId: current.targetAgentId,
          question: current.question,
          error: errorMessage(cause),
          minimized: true,
        })
      }
    } finally {
      if (sending.current === controller) sending.current = null
      if (!controller.signal.aborted && currentSource.current === identity) setRefresh(value => value + 1)
    }
  })
  const controls = useMemo<Controls | undefined>(
    () =>
      !path || denied || source !== identity
        ? undefined
        : {
            targets: canAsk && connected && !held ? (targets ?? NO_TARGETS) : NO_TARGETS,
            open,
            ...(canAsk && insertionAvailable ? { insert } : {}),
          },
    [path, denied, source, identity, canAsk, connected, held, targets, open, insertionAvailable, insert],
  )
  const close = () => {
    setDraft(previous => (previous?.receipt ? { ...previous, minimized: true } : undefined))
  }
  return (
    <QuestionsContext.Provider value={!path || denied || source !== identity ? undefined : data?.questions}>
      <ControlsContext.Provider value={controls}>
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
        {draft && !draft.minimized && canAsk && controls && (
          <Dialog
            open
            title={SIDE_QUESTION_COPY.open}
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
                  type="submit"
                  form="code-side-question"
                  disabled={
                    !connected
                    || !draft.question.trim()
                    || draft.receipt?.phase === 'sending'
                    || (!draft.receipt && !targets?.some(target => target.id === draft.targetAgentId))
                  }>
                  {draft.receipt?.phase === 'sending'
                    ? SIDE_QUESTION_COPY.sending
                    : unknown
                      ? SIDE_QUESTION_COPY.retry
                      : SIDE_QUESTION_COPY.ask}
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
                <select
                  value={draft.targetAgentId}
                  disabled={!!draft.receipt}
                  onChange={event => setDraft({ ...draft, targetAgentId: event.target.value })}>
                  {targets?.map(target => (
                    <option key={target.id} value={target.id}>
                      {target.name}
                    </option>
                  ))}
                </select>
              </label>
              <SourceQuote anchor={draft.anchor} />
              <label>
                {SIDE_QUESTION_COPY.question}
                <textarea
                  data-autofocus=""
                  rows={4}
                  value={draft.question}
                  maxLength={SIDE_QUESTION_CHARS}
                  disabled={!!draft.receipt}
                  onChange={event => setDraft({ ...draft, question: event.target.value })}
                />
              </label>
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

function SourceQuote({ anchor }: { anchor: SideQuestionAnchor }) {
  if (!('text' in anchor)) return null
  return (
    <blockquote className="code-side-quote" aria-label={SIDE_QUESTION_COPY.excerpt}>
      {anchor.kind === 'diff' && (
        <code>
          <VisibleText text={anchor.path} />
        </code>
      )}
      <pre>
        <VisibleText text={anchor.text} />
      </pre>
    </blockquote>
  )
}

function Answer({ item, where }: { item: Question; where?: string | undefined }) {
  const controls = useCodeSideQuestions()
  const [inserted, setInserted] = useState(false)
  return (
    <aside className="code-side-answer" data-question-id={item.id} aria-label={SIDE_QUESTION_COPY.open}>
      <div className="code-side-byline">
        <MessageGlyph size={14} aria-hidden="true" />
        <strong>
          <VisibleText text={item.target.name} />
        </strong>
        {where && <span>{where}</span>}
        {item.status === 'running' && <StatusWord tone="running">{SIDE_QUESTION_COPY.waiting}</StatusWord>}
      </div>
      <SourceQuote anchor={item.anchor} />
      <p className="code-side-question">
        <VisibleText text={item.question} />
      </p>
      <div className="code-side-response" aria-live="polite">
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
        ) : item.answer ? (
          <VisibleText text={item.answer} />
        ) : item.status === 'completed' ? (
          SIDE_QUESTION_COPY.empty
        ) : null}
      </div>
      {item.status === 'completed' && item.answer && controls?.insert && (
        <Button
          size="sm"
          variant="ghost"
          disabled={inserted}
          onClick={() => {
            if (controls.insert?.(item.answer!)) setInserted(true)
          }}>
          {inserted ? SIDE_QUESTION_COPY.inserted : SIDE_QUESTION_COPY.insert}
        </Button>
      )}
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
    .map(item => <Answer key={item.id} item={item} where={sourceChanged?.(item.anchor) ? SIDE_QUESTION_COPY.changedDiff : undefined} />)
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
  const sessionOnly = (questions ?? []).filter(item => item.anchor.kind === 'session' && item.anchor.messageId === undefined)
  const linked = (questions ?? []).filter(item => item.anchor.kind !== 'session' || item.anchor.messageId !== undefined)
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
            const where =
              anchor.kind === 'message'
                ? SIDE_QUESTION_COPY.message
                : anchor.kind === 'tool'
                  ? SIDE_QUESTION_COPY.tool
                  : SIDE_QUESTION_COPY.diff
            return <Answer key={item.id} item={item} where={where} />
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
        {SIDE_QUESTION_COPY.open}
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
