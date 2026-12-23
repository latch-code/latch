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
  useSyncExternalStore,
  type KeyboardEvent,
  type ReactNode,
  type RefObject,
} from 'react'
import {
  SIDE_QUESTION_CHARS,
  codeContextQuote,
  escapeSecurityText,
  looksSecret,
  type CustomAgentSummary,
  type SideQuestion as Question,
  type SideQuestionAnchor,
  type SideQuestionList,
  type SideQuestionTarget,
} from '@latch-code/protocol'
import {
  Button,
  CodeGlyph,
  ICON_STROKE,
  InlineNotice,
  MessageGlyph,
  SendGlyph,
  StatusWord,
  TerminalGlyph,
  Tooltip,
  ValuePicker,
} from '@latch-code/ui'
import { AgentAvatar } from '../agents/AgentAvatar.tsx'
import { AgentReplyContent } from '../agents/AgentReplyContent.tsx'
import { askAgentLabel } from '../agents/chat.ts'
import { ApiError, errorMessage, isUncertain, newRequestId } from '../core/api.ts'
import { useApi } from '../core/hostScope.tsx'
import { currentLocale, defineCopy, useLocale } from '../core/i18n.ts'
import { quoteHeading, quotedExcerpt } from '../composer/quotedExcerpt.ts'
import { useCoarsePointer } from '../breakpoints.ts'
import { VisibleText } from '../components/VisibleText.tsx'
import { middleEllipsis } from '../format.ts'
import { textRange } from './codeSideSelection.ts'
import { useStableCallback } from '../hooks/useStableCallback.ts'
import { useLasting } from '../hooks/useMounted.ts'
import type { SendKey } from '../preferences.ts'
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
    chooseTarget: '选择 Agent',
    ask: '提问',
    sendTo: (name: string) => `发送给${name}`,
    returnToCode: '返回 Code',
    goToChat: '去它的聊天',
    goToNamedChat: (name: string) => `去${name}的聊天`,
    chatTooltip: '它的聊天可用记忆和工具',
    questionOnly: '只发送问题',
    questionWithSource: '只发送问题和选区',
    chatUnavailable: '无法带入它的聊天。请确认这位 Agent 仍可访问，问题和引用中没有凭据。',
    questionDraft: '提问草稿',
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
    chooseTarget: 'Choose an Agent',
    ask: 'Ask',
    sendTo: (name: string) => `Send to ${name}`,
    returnToCode: 'Return to Code',
    goToChat: 'Open its chat',
    goToNamedChat: (name: string) => `Open the chat with ${name}`,
    chatTooltip: 'Its chat can use memory and tools',
    questionOnly: 'Question only',
    questionWithSource: 'Question and selection only',
    chatUnavailable: 'Couldn’t open its chat with this draft. Check that the Agent is available and remove any credentials.',
    questionDraft: 'Question draft',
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
  place: string
  restoreFocus?: ((cancelled: boolean) => void) | undefined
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
  open: (anchor: SideQuestionAnchor, place: string, restoreFocus: (cancelled: boolean) => void, targetAgentId?: string) => void
  hideEditor: (place: string) => void
  followUp: (item: Question, question: string) => boolean
  followUpTarget: (agentId: string) => SideQuestionTarget | undefined
  insert?: (text: string) => boolean
  canContinue?: (agentId: string) => boolean
  continueInChat?: (agentId: string, anchor: SideQuestionAnchor, question: string, answer?: string) => boolean
}

interface SelectedMessageStore {
  get(): string | undefined
  set(next: string | undefined): void
  subscribe(messageId: string, listener: () => void): () => void
}

function createSelectedMessageStore(): SelectedMessageStore {
  let current: string | undefined
  const listeners = new Map<string, Set<() => void>>()
  const notify = (id: string | undefined) => {
    if (id === undefined) return
    const set = listeners.get(id)
    if (set) for (const listener of set) listener()
  }
  return {
    get: () => current,
    set(next) {
      if (current === next) return
      const previous = current
      current = next
      notify(previous)
      notify(next)
    },
    subscribe(messageId, listener) {
      let set = listeners.get(messageId)
      if (!set) {
        set = new Set()
        listeners.set(messageId, set)
      }
      set.add(listener)
      return () => {
        const group = listeners.get(messageId)
        if (!group) return
        group.delete(listener)
        if (group.size === 0) listeners.delete(messageId)
      }
    },
  }
}

const NO_TARGETS: readonly SideQuestionTarget[] = []
const QuestionsContext = createContext<Questions['questions'] | undefined>(undefined)
const AgentsContext = createContext<readonly CustomAgentSummary[] | undefined>(undefined)
const PendingContext = createContext<ReactNode>(null)
const EditorContext = createContext<{ place: string; form: ReactNode } | undefined>(undefined)
const SelectedMessageStoreContext = createContext<SelectedMessageStore | null>(null)
const ControlsContext = createContext<Controls | undefined>(undefined)
export const useCodeSideQuestions = () => useContext(ControlsContext)
export function useCodeSideQuestionEditor(place: string): ReactNode {
  const editor = useContext(EditorContext)
  return editor?.place === place ? editor.form : undefined
}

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
  canContinue,
  onContinue,
  focusCode,
  sendKey,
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
  canContinue?: ((agentId: string) => boolean) | undefined
  onContinue?: ((agentId: string, text: string) => boolean) | undefined
  focusCode(): void
  sendKey: SendKey
}) {
  const api = useApi()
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
  const selectedMessageStore = useRef<SelectedMessageStore | null>(null)
  if (selectedMessageStore.current === null) selectedMessageStore.current = createSelectedMessageStore()
  const remembered = useRef(new Map<string, Draft>())
  const rememberedEpoch = useRef(privateEpoch)
  const sending = useRef<AbortController>(null)
  const read = useRef<AbortController>(null)
  const reviewButton = useRef<HTMLButtonElement>(null)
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
  // The Host names each Agent as its record does, a kept 通用 included.
  const targets = data?.targets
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
    selectedMessageStore.current.set(undefined)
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
  }, [identity])
  useLasting(
    () => () => {
      sending.current?.abort()
      sending.current = null
    },
    [identity],
  )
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
        setData(previous => (previous && JSON.stringify(previous) === JSON.stringify(next) ? previous : next))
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
  }, [path, key, readKey, connected, rapidPoll, refuse, settle, api])

  useEffect(() => {
    const store = selectedMessageStore.current!
    if (!canAsk || !connected || !targetAvailable || held) {
      store.set(undefined)
      return undefined
    }
    const changed = () => {
      const selected = window.getSelection()
      if (!selected?.anchorNode || selected.isCollapsed) {
        store.set(undefined)
        return
      }
      const node = selected.anchorNode
      const element = node instanceof Element ? node : node.parentElement
      store.set(element?.closest<HTMLElement>('.message-user, .message-assistant')?.dataset.messageId)
    }
    document.addEventListener('selectionchange', changed)
    return () => document.removeEventListener('selectionchange', changed)
  }, [canAsk, connected, targetAvailable, held])

  const open = useCallback(
    (anchor: SideQuestionAnchor, place: string, restoreFocus: (cancelled: boolean) => void, targetAgentId?: string) => {
      if (!canOpen || !targetAvailable || (targetAgentId !== undefined && !findTarget(targetAgentId))) return
      if (targetAgentId !== undefined) setSelectedTargetId(targetAgentId)
      setDraft(
        previous => previous ?? { anchor, place, restoreFocus, targetAgentId: targetAgentId ?? selectedTarget?.id ?? '', question: '' },
      )
    },
    [canOpen, targetAvailable, findTarget, selectedTarget],
  )
  const hideEditor = useCallback((place: string) => {
    setDraft(previous =>
      previous?.place === place ? { ...previous, place: 'history', restoreFocus: undefined, minimized: true } : previous,
    )
  }, [])
  const returnFocus = useStableCallback((current: Draft, cancelled: boolean = false) => {
    const restore = current.restoreFocus
    if (!restore) return
    const from = identity
    requestAnimationFrame(() => {
      if (currentSource.current === from) restore(cancelled)
    })
  })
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
    const retrying: Draft = {
      ...current,
      place: 'history',
      restoreFocus: undefined,
      receipt: { id, phase: 'unknown', targetName },
      minimized: true,
    }
    try {
      const claimed = await claimSideQuestionReceipt(key, id, !!current.receipt)
      if (controller.signal.aborted || currentSource.current !== identity) {
        if (claimed && !current.receipt) await settleSideQuestionReceipt(key, id)
        return
      }
      if (!claimed) {
        setMarker(sideQuestionReceipt(key))
        setDraft(undefined)
        returnFocus(current)
        return
      }
      if (remembered.current.size >= 32) {
        const oldest = remembered.current.keys().next().value
        if (oldest) remembered.current.delete(oldest)
      }
      remembered.current.set(id, retrying)
      setMarker(id)
      setDraft({ ...retrying, receipt: { id, phase: 'sending', targetName } })
      returnFocus(current)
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
          ...retrying,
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
      void send({
        anchor: item.anchor,
        targetAgentId: item.target.id,
        question,
        place: 'history',
        followUp: { targetName: item.target.name },
      })
      return true
    },
    [canOpen, findTarget, send],
  )
  const mayContinue = useCallback(
    (agentId: string) => !!(canAsk && connected && findTarget(agentId) && canContinue?.(agentId) && onContinue),
    [canAsk, connected, findTarget, canContinue, onContinue],
  )
  const continueInChat: NonNullable<Controls['continueInChat']> = useStableCallback((agentId, anchor, question, answer) => {
    if (currentSource.current !== identity || !mayContinue(agentId)) return false
    const quotedAnswer = question.match(new RegExp(`^${quoteHeading.side}\\n>`, 'mu'))?.index
    const prompt = quotedAnswer === undefined ? question : question.slice(0, quotedAnswer)
    const excerpt = [
      'text' in anchor && `${SIDE_QUESTION_COPY.excerpt}\n${anchor.text}`,
      quotedAnswer !== undefined && question.slice(quotedAnswer).trim(),
      answer?.trim() && `${SIDE_QUESTION_COPY.answerExcerpt}\n${answer.trim()}`,
    ]
      .filter(Boolean)
      .join('\n\n')
    if (looksSecret(question) || looksSecret(excerpt)) return false
    const text = [prompt.trim(), excerpt && codeContextQuote(excerpt, currentLocale() === 'en' ? 'en' : 'zh')].filter(Boolean).join('\n\n')
    return !!text && onContinue?.(agentId, text) === true
  })
  const controls = useMemo<Controls | undefined>(
    () =>
      !path || denied || source !== identity
        ? undefined
        : {
            targets: canAsk && connected ? (targets ?? NO_TARGETS) : NO_TARGETS,
            selectedTargetName: selectedTarget?.name,
            canOpen,
            open,
            hideEditor,
            followUp,
            followUpTarget: agentId => (canAsk ? findTarget(agentId) : undefined),
            ...(canAsk && insertionAvailable ? { insert } : {}),
            ...(canAsk && onContinue ? { canContinue: mayContinue, continueInChat } : {}),
          },
    [
      path,
      denied,
      source,
      identity,
      canAsk,
      connected,
      canOpen,
      targets,
      selectedTarget,
      open,
      hideEditor,
      followUp,
      findTarget,
      insertionAvailable,
      insert,
      onContinue,
      mayContinue,
      continueInChat,
    ],
  )
  const close = (current: Draft) => {
    if (sending.current) return
    setDraft(current.receipt ? { ...current, restoreFocus: undefined, minimized: true } : undefined)
    returnFocus(current, true)
  }
  const draftTarget = draft && findTarget(draft.targetAgentId)
  const recordedTargetName = draft?.receipt?.targetName ?? draft?.followUp?.targetName
  const draftTargetName = draftTarget?.name ?? recordedTargetName
  const label = askAgentLabel(draftTargetName)
  const editor =
    draft && !draft.minimized && canAsk && controls
      ? {
          place: draft.place,
          form: (
            <QuestionEditor
              key={draft.place}
              draft={draft}
              label={label}
              targetName={draftTargetName}
              targets={targets ?? NO_TARGETS}
              canSend={connected && (!!draftTarget || !!draft.receipt)}
              sendKey={sendKey}
              onTarget={targetAgentId => {
                setSelectedTargetId(targetAgentId)
                setDraft({ ...draft, targetAgentId })
              }}
              onChange={question => setDraft({ ...draft, question })}
              onClose={() => close(draft)}
              onSend={() => void send(draft)}
              onDiscard={
                key && draft.receipt
                  ? () => {
                      void settle(key, draft.receipt!.id).then(() => returnFocus(draft))
                    }
                  : undefined
              }
              onContinue={
                draftTarget && !draft.receipt && !draft.sourceStale && mayContinue(draftTarget.id)
                  ? () => {
                      if (!continueInChat(draftTarget.id, draft.anchor, draft.question)) return false
                      setDraft(undefined)
                      return true
                    }
                  : undefined
              }
            />
          ),
        }
      : undefined
  const status = unknown
    ? SIDE_QUESTION_COPY.unknown
    : draft?.error
      ? SIDE_QUESTION_COPY.failed
      : draft?.receipt
        ? SIDE_QUESTION_COPY.sending
        : SIDE_QUESTION_COPY.questionDraft
  return (
    <QuestionsContext.Provider value={!path || denied || source !== identity ? undefined : orderedQuestions}>
      <ControlsContext.Provider value={controls}>
        <AgentsContext.Provider value={agents}>
          <PendingContext.Provider
            value={
              canAsk && controls && (draft?.minimized || (marker && !draft)) ? (
                <div className="code-side-pending">
                  <StatusWord role="status" tone={unknown ? 'warn' : draft?.error ? 'failed' : draft?.receipt ? 'running' : 'neutral'}>
                    {status}
                  </StatusWord>
                  {draft && draft.receipt?.phase !== 'sending' && (
                    <Button
                      ref={reviewButton}
                      size="sm"
                      variant="ghost"
                      onClick={() =>
                        setDraft({
                          ...draft,
                          place: 'history',
                          minimized: false,
                          restoreFocus: () => {
                            if (reviewButton.current) reviewButton.current.focus({ preventScroll: true })
                            else focusCode()
                          },
                        })
                      }>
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
            <EditorContext.Provider value={editor}>
              <SelectedMessageStoreContext.Provider value={selectedMessageStore.current}>{children}</SelectedMessageStoreContext.Provider>
            </EditorContext.Provider>
          </PendingContext.Provider>
        </AgentsContext.Provider>
      </ControlsContext.Provider>
    </QuestionsContext.Provider>
  )
}

function editorKey(event: KeyboardEvent, close: () => void, submit?: () => void) {
  if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229 || event.defaultPrevented) return
  if (event.key === 'Escape') {
    event.preventDefault()
    event.stopPropagation()
    if (!event.repeat) close()
  } else if (event.key === 'Enter' && submit) {
    event.preventDefault()
    if (!event.repeat) submit()
  }
}

function QuestionEditor({
  draft,
  label,
  targetName,
  targets,
  canSend,
  sendKey,
  onTarget,
  onChange,
  onClose,
  onSend,
  onDiscard,
  onContinue,
}: {
  draft: Draft
  label: string
  targetName: string | undefined
  targets: readonly SideQuestionTarget[]
  canSend: boolean
  sendKey: SendKey
  onTarget: (id: string) => void
  onChange: (text: string) => void
  onClose: () => void
  onSend: () => void
  onDiscard: (() => void) | undefined
  onContinue: (() => boolean) | undefined
}) {
  const recipient = useRef<HTMLSpanElement>(null)
  const input = useRef<HTMLTextAreaElement>(null)
  const retry = useRef<HTMLButtonElement>(null)
  const [chatFailed, setChatFailed] = useState(false)
  const labelId = useId()
  const scopeId = useId()
  const coarse = useCoarsePointer()
  const hasSource = 'text' in draft.anchor
  const unknown = draft.receipt?.phase === 'unknown'
  const choose = !targetName && !draft.receipt
  const composer = draft.place === 'composer'
  const showRecipientPicker = !draft.followUp && !draft.receipt && !composer
  const showScope = !draft.followUp && !draft.receipt
  const sendLabel = targetName ? SIDE_QUESTION_COPY.sendTo(targetName) : SIDE_QUESTION_COPY.ask
  const sendAllowed = canSend && !!targetName && !!draft.question.trim() && !draft.sourceStale && draft.receipt?.phase !== 'sending'
  useLayoutEffect(() => {
    if (unknown) retry.current?.focus({ preventScroll: true })
    else if (choose) recipient.current?.querySelector('button')?.focus()
    else input.current?.focus()
  }, [unknown, choose])
  return (
    <form
      className={`code-side-form code-side-compose${composer ? ' composer' : ''}`}
      aria-labelledby={labelId}
      onKeyDown={event => {
        const enterSends =
          (event.metaKey || event.ctrlKey || (!coarse && sendKey === 'enter'))
          && !(event.metaKey && event.ctrlKey)
          && !event.altKey
          && !event.shiftKey
          && event.target === input.current
        editorKey(
          event,
          onClose,
          enterSends && !unknown
            ? () => {
                if (sendAllowed) onSend()
              }
            : undefined,
        )
      }}
      onSubmit={event => {
        event.preventDefault()
        if (sendAllowed) onSend()
      }}>
      <div className="code-side-compose-head">
        <strong id={labelId} className={showRecipientPicker ? 'sr-only' : undefined}>
          <MessageGlyph size={14} aria-hidden="true" />
          <VisibleText text={label} />
        </strong>
        {showRecipientPicker && (
          <span ref={recipient} className="code-side-recipient">
            <ValuePicker<string>
              label={SIDE_QUESTION_COPY.target}
              value={targets.some(target => target.id === draft.targetAgentId) ? draft.targetAgentId : undefined}
              placeholder={SIDE_QUESTION_COPY.chooseTarget}
              options={targets.map(target => ({ value: target.id, label: escapeSecurityText(target.name) }))}
              onValueChange={next => {
                onTarget(next)
                setChatFailed(false)
                // After the picker hands focus back to itself: the question is what comes next.
                requestAnimationFrame(() => input.current?.focus())
              }}
            />
          </span>
        )}
        <Button size="sm" variant="ghost" onClick={onClose}>
          {composer ? SIDE_QUESTION_COPY.returnToCode : SIDE_QUESTION_COPY.cancel}
        </Button>
      </div>
      {composer && !targetName && <InlineNotice tone="warn">{SIDE_QUESTION_COPY.targetUnavailable}</InlineNotice>}
      {'text' in draft.anchor && <SourceQuote anchor={draft.anchor} />}
      <textarea
        ref={input}
        aria-label={SIDE_QUESTION_COPY.question}
        aria-describedby={showScope ? scopeId : undefined}
        placeholder={SIDE_QUESTION_COPY.question}
        rows={Math.min(4, Math.max(2, draft.question.split('\n').length))}
        value={draft.question}
        maxLength={SIDE_QUESTION_CHARS}
        readOnly={!!draft.receipt}
        onChange={event => {
          setChatFailed(false)
          onChange(event.target.value)
        }}
      />
      {draft.followUp && <FollowUpScope anchor={draft.anchor} />}
      {draft.error && (
        <InlineNotice tone={unknown ? 'warn' : 'error'}>
          {unknown ? `${SIDE_QUESTION_COPY.unknown} · ${draft.error}` : draft.error}
        </InlineNotice>
      )}
      {chatFailed && <InlineNotice tone="error">{SIDE_QUESTION_COPY.chatUnavailable}</InlineNotice>}
      <div className="code-side-compose-actions">
        {showScope && (
          <p className="code-side-hint" id={scopeId}>
            {hasSource ? SIDE_QUESTION_COPY.questionWithSource : SIDE_QUESTION_COPY.questionOnly}
          </p>
        )}
        {onDiscard && (
          <Button size="sm" variant="ghost" onClick={onDiscard}>
            {SIDE_QUESTION_COPY.discard}
          </Button>
        )}
        {onContinue && targetName && (
          <ContinueInChat name={targetName} disabled={!hasSource && !draft.question.trim()} onClick={() => setChatFailed(!onContinue())} />
        )}
        {unknown ? (
          <Button ref={retry} size="sm" variant="primary" type="submit" disabled={!sendAllowed}>
            {SIDE_QUESTION_COPY.retry}
          </Button>
        ) : (
          <Tooltip content={<VisibleText text={sendLabel} />} describe={false}>
            <button
              type="submit"
              className="send-button"
              aria-label={escapeSecurityText(sendLabel)}
              aria-disabled={!sendAllowed || undefined}>
              <SendGlyph size={14} nonScalingStroke strokeWidth={ICON_STROKE[14]} aria-hidden="true" />
            </button>
          </Tooltip>
        )}
      </div>
    </form>
  )
}

function ContinueInChat({ name, disabled = false, onClick }: { name: string; disabled?: boolean; onClick: () => void }) {
  return (
    <Button
      size="sm"
      variant="ghost"
      className="code-side-chat"
      disabled={disabled}
      aria-label={escapeSecurityText(SIDE_QUESTION_COPY.goToNamedChat(name))}
      tooltip={SIDE_QUESTION_COPY.chatTooltip}
      onClick={onClick}>
      {SIDE_QUESTION_COPY.goToChat}
    </Button>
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
  targetName,
  onClose,
  onSubmit,
  onContinue,
}: {
  id: string
  anchor: SideQuestionAnchor
  answer: string | undefined
  disabled: boolean
  error: string | undefined
  targetName: string | undefined
  onClose: () => void
  onSubmit: (question: string) => boolean
  onContinue: ((question: string) => boolean) | undefined
}) {
  const hintId = useId()
  const input = useRef<HTMLTextAreaElement>(null)
  const quoteInput = useRef<HTMLTextAreaElement>(null)
  const [question, setQuestion] = useState('')
  const [quoteDraft, setQuoteDraft] = useState<string>()
  const [chatFailed, setChatFailed] = useState(false)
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
      onKeyDown={event =>
        editorKey(event, () => {
          if (editingQuote) setQuoteDraft(undefined)
          else onClose()
        })
      }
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
          onChange={event => {
            setChatFailed(false)
            setQuestion(event.target.value)
          }}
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
      {chatFailed && <InlineNotice tone="error">{SIDE_QUESTION_COPY.chatUnavailable}</InlineNotice>}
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
          {onContinue && targetName && (
            <ContinueInChat
              name={targetName}
              disabled={editingQuote || !question.trim()}
              onClick={() => setChatFailed(!onContinue(question))}
            />
          )}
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
  const [chatFailed, setChatFailed] = useState(false)
  const avatar = agents?.find(agent => agent.id === item.target.id)?.avatar
  const answer = item.status === 'completed' && item.answer ? item.answer : undefined
  const target = controls?.followUpTarget(item.target.id)
  const followUp = item.status !== 'running' && !sourceChanged && target !== undefined
  const chat = !!(target && controls?.canContinue?.(target.id))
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
        {((answer && controls?.insert) || followUp || chat) && (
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
            {chat && (
              <ContinueInChat
                name={target.name}
                onClick={() => {
                  setChatFailed(controls?.continueInChat?.(target.id, item.anchor, item.question, answer) !== true)
                }}
              />
            )}
          </div>
        )}
        {chatFailed && <InlineNotice tone="error">{SIDE_QUESTION_COPY.chatUnavailable}</InlineNotice>}
        {isEditing && (
          <InlineQuestion
            id={location}
            anchor={item.anchor}
            answer={answer}
            disabled={!controls?.canOpen}
            error={sourceChanged ? SIDE_QUESTION_COPY.selectAgain : !target ? SIDE_QUESTION_COPY.targetUnavailable : undefined}
            targetName={target?.name}
            onClose={close}
            onSubmit={question => controls?.followUp(item, question) === true}
            onContinue={
              chat && !sourceChanged ? question => controls?.continueInChat?.(target.id, item.anchor, question) === true : undefined
            }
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
  const editor = useCodeSideQuestionEditor('history')
  if (!questions?.length && !pending && !editor) return null
  const ordered = questions ?? []
  const sessionOnly = ordered.filter(item => item.anchor.kind === 'session' && item.anchor.messageId === undefined)
  const linked = ordered.filter(item => item.anchor.kind !== 'session' || item.anchor.messageId !== undefined)
  return (
    <div className="code-side-history">
      {pending}
      {editor}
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
  const place = useId()
  const editor = useCodeSideQuestionEditor(place)
  const hideEditor = controls?.hideEditor
  const trigger = useRef<HTMLButtonElement>(null)
  const captured = useRef<{ anchor: SideQuestionAnchor | undefined; range: Range | undefined }>(null)
  const [error, setError] = useState(false)
  useEffect(() => () => hideEditor?.(place), [hideEditor, place])
  if (!controls || (!controls.targets.length && !editor)) return null
  const selected = () => {
    const selection = window.getSelection()
    if (!selection?.rangeCount || selection.isCollapsed || !source.current) return undefined
    const range = selection.getRangeAt(0)
    return range.intersectsNode(source.current) ? range : undefined
  }
  return (
    <>
      <div className="code-side-action" hidden={!!editor} data-focus-only={hideUntilFocus && !error ? '' : undefined}>
        <Button
          ref={trigger}
          size="sm"
          variant="ghost"
          icon={MessageGlyph}
          disabled={!controls.canOpen}
          onPointerDown={event => {
            if (!controls.canOpen) return
            const range = selected()
            if (range) event.preventDefault()
            captured.current = { anchor: anchor(range), range: range?.cloneRange() }
          }}
          onPointerCancel={() => {
            captured.current = null
          }}
          onClick={() => {
            if (!controls.canOpen) return
            const range = captured.current ? captured.current.range : selected()?.cloneRange()
            const quote = captured.current ? captured.current.anchor : anchor(range)
            captured.current = null
            setError(!quote)
            if (quote)
              controls.open(quote, place, cancelled => {
                trigger.current?.focus({ preventScroll: true })
                const content = source.current
                if (!cancelled || !range || !content?.contains(range.startContainer) || !content.contains(range.endContainer)) return
                const selection = window.getSelection()
                selection?.removeAllRanges()
                selection?.addRange(range)
              })
          }}>
          <VisibleText text={askAgentLabel(controls.selectedTargetName)} />
        </Button>
        {error && (
          <span className="code-side-hint" role="status">
            {SIDE_QUESTION_COPY.selection}
          </span>
        )}
      </div>
      {editor}
    </>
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
  const store = useContext(SelectedMessageStoreContext)
  const subscribe = useCallback(
    (listener: () => void) => (kind === 'message' && store ? store.subscribe(messageId, listener) : () => {}),
    [kind, store, messageId],
  )
  const isSelected = useSyncExternalStore(
    subscribe,
    () => kind === 'message' && store?.get() === messageId,
    () => false,
  )
  return (
    <>
      {ask && raw && (
        <CodeSideAsk
          source={source}
          hideUntilFocus={kind === 'message' && !isSelected}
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
