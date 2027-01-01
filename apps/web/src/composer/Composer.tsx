import { AgentAvatar } from '../agents/AgentAvatar.tsx'
import { MENTION_COPY, type AgentMentions } from '../agents/AgentMentions.tsx'
import { VisibleText } from '../components/VisibleText.tsx'
import { useStableCallback } from '../hooks/useStableCallback.ts'
import { useDelayedFlag } from '../hooks/useSteady.ts'
import { defineCopy, plural } from '../core/i18n.ts'
import { useFileMentions, type ConversationMentions, type FileMentionChoice, type MentionMembers } from '../hooks/useFileMentions.tsx'
import type { AttachmentDraftController } from '../hooks/useAttachments.ts'
import type { MenuSection } from '../components/overlays.tsx'
import { AttachmentButton, AttachmentDrafts, pasteAttachments, dropAttachments } from './AttachmentDrafts.tsx'
import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from 'react'
import { AtSign, ListPlus, Slash } from 'lucide-react'
import type { PromptTemplate, SessionCommand, SessionSkill, ShortcutChord } from '@latch-code/protocol'
import { fromInput, type PendingSubmission } from '../core/api.ts'
import type { FollowUpDefault, SendKey } from '../preferences.ts'
import { clientKind, useShortcutBindings } from '../core/shortcutBindings.ts'
import { followUpKeyLabels, followUpShortcuts, primarySendKeys, shortcutChordMatches } from '../workbenchShortcuts.ts'
import { useViewport } from '../breakpoints.ts'
import { escapeIsLeftover } from '../escapeGrace.ts'
import { SlashCommands, useSlashCommands, type CommandListSource, type SlashAction } from './SlashCommands.tsx'
import { promptLengthError } from './promptLength.ts'
import { draftFigures } from './imageReferences.ts'
import { latchActionOf } from './latchActions.ts'
import { PromptEditor, type PromptInput } from './PromptEditor.tsx'
import { promptStep, promptWalkAfterOlder, type PromptWalk } from './promptHistory.ts'
import {
  CancelDictationButton,
  ComposerDictationStatus,
  ComposerMicrophone,
  ComposerVoiceToolbar,
  useComposerDictation,
} from './ComposerDictation.tsx'
import {
  Button,
  IconButton,
  Collapse,
  EASING,
  ICON_STROKE,
  Hint,
  InlineNotice,
  MOTION,
  Spinner,
  Swap,
  Tooltip,
  useLiveChange,
  LockGlyph,
  CloseGlyph,
  SendGlyph,
  DrawerStack,
  Kbd,
  Menu,
  MenuFooterNote,
  type MenuTriggerProps,
} from '@latch-code/ui'

const COPY = defineCopy(
  {
    actionUnavailable: '这个动作在当前页面不可用',
    choosePeer: '先选择收件人',
    peerBusy: '忙碌',
    peerUnavailable: '不可用',
    waitForSubmit: '等待这次提交完成',
    writeFirst: '输入内容后发送',
    sendAfterTurn: '本轮完成后发送',
    heldAfterTurn: '本轮结束后才能发送',
    refsAfterTurn: '本轮结束后才能发送文件引用',
    attachmentsAfterTurn: '本轮结束后才能发送附件',
    insertCommand: '插入命令',
    cancelSend: '取消发送',
    steerHint: '追加到正在运行的这一轮',
    sendNow: '立即发送',
    queue: '排队',
    queueSend: '排队发送',
    deliveryMenu: '选择发送方式',
    unassigned: '未设置',
    runAction: '运行动作',
    send: '发送',
    otherPending: '另一个会话有消息未确认送达',
    pending: '未确认送达',
    noAnswer: '没有收到电脑的答复',
    unknownStart:
      '重试沿用同一请求，电脑已经收到的不会再开一个会话。放弃这次提交只在这台设备上放下它，文字回到输入框；电脑如果其实已经收到，那个会话会出现在列表里，再发送会开始另一个会话，可能另建一个工作树。',
    unknownMessage:
      '重试沿用同一请求，电脑已经收到的不会再算一次。放弃这次提交只在这台设备上放下它，文字回到输入框，附件和文件引用要重新添加；电脑如果其实已经收到，它会出现在会话里，再发送就是第二条消息。',
    open: '打开',
    retrySubmission: '重试这次提交',
    checking: '核对中…',
    discardSubmission: '放弃这次提交',
    stopping: '正在停止…',
    stop: '停止',
    running: '运行中',
    stopRun: '停止运行',
    retryStop: '重试停止运行',
    unknown: '结果未知',
    check: '核对',
    retryRequest: '重试同一请求',
    discardResult: '放弃这次结果',
    unconfirmed: '尚未确认',
    stoppingStill: '正在停止',
    endNow: '立即结束',
    retry: '重试',
    attachments: (count: number) => `${count} 个附件`,
    checkDetails: (harness: string) =>
      `核对会先结束这个会话的 ${harness} 进程，再让它重新打开会话、报告现在的设置；不会再发送一次修改。会话运行中、需要你处理或子 Agent 可能还在运行时不核对。`,
  },
  {
    actionUnavailable: 'This action is unavailable here',
    choosePeer: 'Choose a recipient first',
    peerBusy: 'Busy',
    peerUnavailable: 'Unavailable',
    waitForSubmit: 'Wait for this submission',
    writeFirst: 'Enter a message to send',
    sendAfterTurn: 'Send after this turn',
    heldAfterTurn: 'Can be sent after this turn',
    refsAfterTurn: 'File references can be sent after this turn',
    attachmentsAfterTurn: 'Attachments can be sent after this turn',
    insertCommand: 'Insert command',
    cancelSend: 'Cancel send',
    steerHint: 'Add to the running turn',
    sendNow: 'Send now',
    queue: 'Queue',
    queueSend: 'Queue message',
    deliveryMenu: 'Choose how to send',
    unassigned: 'Not set',
    runAction: 'Run action',
    send: 'Send',
    otherPending: 'Another session has an unconfirmed message',
    pending: 'Delivery unconfirmed',
    noAnswer: 'No response from the computer',
    unknownStart:
      'Retry uses the same request. If the computer already received it, there will be only one session. Discarding returns the text to this device’s input. If the request already arrived, the original session will appear in the list. Sending again starts a separate session and may create another worktree.',
    unknownMessage:
      'Retry uses the same request. If the computer already received it, there will be only one message. Discarding returns the text to this device’s input. Add any attachments and file references again. If the original message appears in the session, sending again creates a second message.',
    open: 'Open',
    retrySubmission: 'Retry submission',
    checking: 'Checking…',
    discardSubmission: 'Discard submission',
    stopping: 'Stopping…',
    stop: 'Stop',
    running: 'Running',
    stopRun: 'Stop run',
    retryStop: 'Retry stopping the run',
    unknown: 'Outcome unknown',
    check: 'Check',
    retryRequest: 'Retry same request',
    discardResult: 'Discard outcome',
    unconfirmed: 'Unconfirmed',
    stoppingStill: 'Stopping',
    endNow: 'End now',
    retry: 'Retry',
    attachments: (count: number) => plural(count, { one: '{n} attachment', other: '{n} attachments' }),
    checkDetails: (harness: string) =>
      `Check restarts ${harness} for this session to read its current settings. It will not resend the change. Wait until the session and its sub-agents are idle.`,
  },
)

/**
 * What a running session's input needs to know. What the run is doing and for how long is said in the conversation (the
 * latest turn's status line), so the input has no running label.
 */
export interface RunState {
  id?: string
  cancel: 'idle' | 'cancelling' | 'uncertain'
  onCancel: () => void
  /** Ends the run at once, offered once its stop has taken a while. */
  force?: { busy: boolean; onForce: () => void }
}

/**
 * A session config change whose outcome is unknown, said in the bar on top of the input: what was asked for, when,
 * 结果未知, 核对 and 重试同一请求. Neither sends the change again on its own.
 */
export interface ConfigUnknownState {
  /** 「模型 opencode/Beam Free」 */
  what: string
  /** Whose process 核对 restarts. */
  harness: string
  at: number
  checking: boolean
  onCheck: () => void
  onRetry: () => void
  /** Only after 核对 could not settle it. */
  onAbandon?: () => void
}

/**
 * The message input, on the new-session page and docked under a conversation, with its drawers joined above the card
 * and the status line as its last row. It starts one line high. The input stays editable while a run is active so the next message can be drafted; a Host that supports queues
 * accepts the next input for later. Its ring turns line-strong with focus inside, never blue. The send slot is a neutral
 * ink key, never blue: an arrow (a soft fill while there is nothing to send, still focusable with its reason as its
 * tooltip), the chosen delivery action while a run can take the draft, that arrow held with why while a run cannot (a
 * file reference, attachments it does not take, a Harness that does not queue), or the stop circle, which is never red
 * and steps back while an approval waits. A device that may only watch sees a dashed, sunken frame with a lock and the reason instead of the
 * input; the drawers and the stop button stay.
 */
export function Composer({
  browserAnchors,
  textareaRef,
  commands,
  skills,
  skillsTruncated,
  commandSource,
  readingCommands = false,
  onSlashOpen,
  firstTurn,
  historyScope,
  templates,
  actions,
  showSlashButton = true,
  variant,
  label,
  placeholder,
  draft,
  onDraft,
  onStartTyping,
  pending,
  pendingInTranscript = false,
  outgoingInTranscript = false,
  onOpenPending,
  sending,
  error,
  errorActions,
  onDismissError,
  pendingReason,
  onRetry,
  onAbandon,
  abandoning = false,
  abandonHeld,
  pendingNote,
  canSend,
  blockReason,
  onSubmit,
  onQueue,
  followUpDefault = 'steer',
  sendKey,
  coarse,
  controls,
  trailing,
  run,
  configUnknown,
  readOnly,
  readOnlyReason,
  answer,
  approvalWaits = false,
  meta,
  secondary,
  usage,
  drawers,
  goal,
  stepBack = false,
  below,
  vitals,
  vitalsLead,
  status,
  inline = false,
  confirmation,
  over,
  queueable = false,
  queueNotice,
  steerable = false,
  attachmentsHeld = false,
  queueTray,
  inPlaceForm,
  attachments,
  attachmentMenu,
  fileMentions,
  conversationMentions,
  referenceWait,
  referenceNotice,
  openReference,
  agentMentions,
  sideQuestionMentions,
  sideQuestionEditor,
  members,
  prompts,
  onOlderPrompts,
  onPage,
  dictationScope,
  covered = false,
}: {
  browserAnchors?: readonly { text: string; label: string; hasNote?: boolean }[] | undefined
  queueable?: boolean
  /** What queuing would change for this conversation, while it is an available action. */
  queueNotice?: string | undefined
  /** The running turn can take this draft immediately. */
  steerable?: boolean
  /** The running turn would take this draft without its attachments: why it waits, when it does. */
  attachmentsHeld?: boolean
  queueTray?: ReactNode
  /** A form in the input's place, over the draft it leaves untouched: a queued message's edit, or a rejection's note. */
  inPlaceForm?: ReactNode
  agentMentions?: AgentMentions | undefined
  sideQuestionMentions?: MentionMembers | undefined
  sideQuestionEditor?: ReactNode
  fileMentions?: FileMentionChoice
  conversationMentions?: ConversationMentions | undefined
  referenceWait?: string | undefined
  referenceNotice?: ReactNode
  openReference?: ((token: string) => void) | undefined
  /**
   * The open session leads a team: its members after `@`, their chips drawn as marks, and, while the draft names any,
   * what sending does instead (a round to them, never this session): whether it can go, and why not.
   */
  members?: {
    mention: MentionMembers
    marks: ReadonlyArray<{ token: string; name: string; title: string; media?: ReactNode }>
    round?: { ready: boolean; reason?: string }
    sending: boolean
    sendLabel: string
  }
  /** What the person sent in this session, oldest first (`sentPrompts`): ↑ and ↓ on an empty input walk through it. */
  prompts?: readonly string[]
  /**
   * The session holds only its newest pages: ↑ past the oldest prompt held reads the page before and walks on into it.
   * Resolves whether a page was read.
   */
  onOlderPrompts?: () => Promise<boolean>
  /** PageUp and PageDown from the input page the conversation above it. */
  onPage?: (direction: -1 | 1) => void
  /** Identity of the visible draft that may accept dictated text. */
  dictationScope?: string | undefined
  /** Another page stands over this input. */
  covered?: boolean
  attachments?: AttachmentDraftController
  /** Related actions share the attachment button's menu, so a personal topic has one ＋. */
  attachmentMenu?: MenuSection[]
  templates?: PromptTemplate[]
  commands?: SessionCommand[]
  skills?: SessionSkill[]
  skillsTruncated?: boolean
  /** `latch`: the built-in Harness, the only one where a typed Latch action is Latch's to run. */
  commandSource?: { name: string; media?: ReactNode; source: CommandListSource; latch?: boolean }
  readingCommands?: boolean
  onSlashOpen?: () => void
  firstTurn?: boolean
  historyScope?: { deviceId: string; harnessId?: string }
  /** What Latch itself does from the slash menu, with the built-in Harness only. */
  actions?: SlashAction[]
  /** The optional insertion shortcut; typing slash commands uses the same sender either way. */
  showSlashButton?: boolean
  textareaRef: RefObject<PromptInput | null>
  variant: 'new' | 'session'
  label: string
  placeholder: string
  draft: string
  onDraft: (value: string) => void
  /** The person began to write into the empty input. */
  onStartTyping?: (() => void) | undefined
  pending: PendingSubmission | null
  /** The new-session transcript already shows this submission. Keep the retry actions below it. */
  pendingInTranscript?: boolean
  /** The open session's transcript already renders this outgoing submission (`SendingBubble`). */
  outgoingInTranscript?: boolean
  /** The pending submission belongs to another session or to 新会话: this input is held for it, and this opens it. */
  onOpenPending?: () => void
  sending: boolean
  error: string
  /** The refusal's own next steps (换个模型, 打开设置 › Harness, 重试…), beside the reason. */
  errorActions?: ReadonlyArray<{ label: string; run: () => void }>
  /** Dismisses a settled error notice above the input while leaving any unsent draft intact. */
  onDismissError?: () => void
  /** Why the pending submission is still unconfirmed after the last try, in the short wording of an inline error. */
  pendingReason?: string
  onRetry: () => void
  /** 放弃这次提交: this device stops waiting for it; its text becomes a draft again. */
  onAbandon?: () => void
  /** The session is read before the submission is let go. */
  abandoning?: boolean
  /** Why 放弃这次提交 is not offered now: another window of this device is retrying it. */
  abandonHeld?: string
  /** What else the session holds with the same text (a queue item, perhaps another device's); 放弃 stays. */
  pendingNote?: string
  canSend: boolean
  blockReason?: string
  onSubmit: () => void
  onQueue?: () => void
  followUpDefault?: FollowUpDefault
  sendKey: SendKey
  coarse: boolean
  /**
   * The line under the text, after 「+」 and the slash button: the Harness, and the one entry (模型 · 思考 · 权限), which
   * the toolbar draws at the line's end beside send.
   */
  controls: ReactNode
  /** The trailing controls, such as a phone's 「⋯」. */
  trailing?: ReactNode
  run?: RunState
  configUnknown?: ConfigUnknownState
  /** This device may watch, reject and cancel but not type: the text replaces the input. */
  readOnly?: string
  /** Why it only reads, behind the label's Hint. */
  readOnlyReason?: string
  /**
   * The input answers what a drawer waits on, so what is written goes there and not to the queue: a question, whose slot
   * is send with text; with none it stays the stop circle, since nothing else stops a run that waits on a question.
   */
  answer?: { kind: 'question'; onSubmit: () => void }
  /**
   * An approval waits in the drawer above: Esc is its (it refuses once, and never over written text), so here Esc never
   * counts toward stopping and the stop button does not offer it.
   */
  approvalWaits?: boolean
  /** The footer's right side, before send: 「⋯」. */
  meta?: ReactNode
  /** What else the written text can become, right beside send: an Agent's 派活. Never what Enter does. */
  secondary?: ReactNode
  /**
   * The limit of what runs it (a Harness's window, a service's budget), last before the entry and send. On a phone it
   * stands at the end of the line under the input, so it is always in sight and never moves a control of the input.
   */
  usage?: ReactNode
  /** Attached above the card: the approval, question, queue and notice drawers. */
  drawers?: ReactNode
  /** The Harness's goal (`GoalStrip`), nearest the card: what the drawers do never moves it. */
  goal?: ReactNode
  /** The stop circle gives way to what a drawer asks. */
  stepBack?: boolean
  /** Under the input, outside its frame: the captions of a new session. */
  below?: ReactNode
  /** The last line, under everything: what an open session has done and used (`VitalsStrip`). */
  vitals?: ReactNode
  /** At the start of that last line, the vitals at its end (its own row without them): an open session's own entry (the Codex team). */
  vitalsLead?: ReactNode
  /** The frame's last row: where a new session will work and which way its model goes (`ComposerStatus`). */
  status?: ReactNode
  /** A phone: the same line with touch-sized targets and no slash button; a long model name gives way first. */
  inline?: boolean
  /** Shown above the input. */
  confirmation?: ReactNode
  /** Over the drawers and the input, in reading order before them: a phone's place of a new session. */
  over?: ReactNode
}) {
  const box = useRef<HTMLDivElement>(null)
  const commandAnchor = useRef<HTMLFormElement>(null)
  const [completion, setCompletion] = useState<{ draft: string; at: number | null }>()
  const completionCaret = completion?.draft === draft ? completion.at : null
  const [slashSendRevision, refreshSlashSend] = useState(0)
  const slashToSend = useRef<string | undefined>(undefined)
  const commandHead = /^([/／][^\s/／]+)([ \t]+)([\s\S]*)$/u.exec(draft)
  const commandName = commandHead?.[1]?.slice(1)
  const commandDefinition = actions?.find(action => action.name === commandName) ?? commands?.find(command => command.name === commandName)
  const commandChip = commandHead && commandDefinition ? commandHead[1]! : undefined
  const argumentHint = commandChip && !commandHead?.[3]?.trim() ? commandDefinition?.inputHint : undefined
  /**
   * What the @ and slash menus put in the draft: an edit in the input, so it is one step of its undo and the caret lands
   * where the menu says. Without a mounted input it is a plain draft change.
   */
  const editDraft = (value: string, selection?: { start: number; end: number }) => {
    const input = textareaRef.current
    if (input && !input.disabled) input.edit(value, selection)
    else onDraft(value)
  }
  const phone = useViewport() === 'phone'
  const peers = agentMentions?.source && agentMentions.canRun && !answer ? agentMentions : undefined
  const addressed = !!peers?.targetId
  const recipient = peers?.target
  const peerMenu: MentionMembers | undefined =
    peers && !addressed
      ? {
          label: MENTION_COPY.group,
          empty: MENTION_COPY.empty,
          owner: peers.source,
          onChoose: peers.select,
          items: peers.targets.map(target => ({
            id: target.id,
            token: '@' + target.name,
            name: target.name,
            title: target.description,
            media: <AgentAvatar avatar={target.avatar} size={28} still />,
            description: target.description,
            source: target.disabled ? (
              <Tooltip content={target.disabled}>
                <span className="composer-peer-status">{target.disabled === MENTION_COPY.busy ? COPY.peerBusy : COPY.peerUnavailable}</span>
              </Tooltip>
            ) : undefined,
            ...(target.disabled ? { disabled: target.disabled } : {}),
          })),
        }
      : undefined
  const mentions = useFileMentions(
    draft,
    completionCaret,
    editDraft,
    textareaRef,
    fileMentions,
    commandAnchor,
    peerMenu
      ?? (sideQuestionMentions && members
        ? { ...members.mention, items: [...sideQuestionMentions.items, ...members.mention.items] }
        : (sideQuestionMentions ?? members?.mention)),
    conversationMentions,
  )
  const peerHeld = peers?.attempt?.state === 'unknown' || peers?.attempt?.state === 'sending'
  const peerBlock = !addressed
    ? undefined
    : !recipient
      ? MENTION_COPY.unavailable
      : (recipient.disabled
        ?? (attachments?.items.length || fileMentions?.refs.length || draft.includes('[conversation-ref:')
          ? MENTION_COPY.textOnly
          : !draft.trim()
            ? MENTION_COPY.write
            : undefined))
  const peerLabel = MENTION_COPY.send(recipient?.name ?? 'Agent')
  const clearPeerDraft = useStableCallback((source: string | undefined, text: string) => {
    if (source && source === peers?.source && text.trim() === draft.trim()) onDraft('')
  })
  useLayoutEffect(() => {
    const delivered = peers?.takeDelivered()
    if (delivered) clearPeerDraft(delivered.source, delivered.body.text)
  })
  const sendPeer = async (retry: boolean) => {
    if (!peers) return
    const text = retry ? peers.attempt?.request.body.text : draft
    if (text && (await (retry ? peers.retry() : peers.send(text)))) clearPeerDraft(peers.source, text)
  }

  const roundSending = members?.sending === true
  const showSendSpinner = useDelayedFlag(sending || roundSending, outgoingInTranscript ? 450 : 180)
  const locked = sending || roundSending || peerHeld || pending !== null || attachments?.preparing === true
  // One unconfirmed write per device: nothing else is sent meanwhile, but only the input that holds its text is held.
  const textLocked =
    sending || roundSending || peerHeld || (pending !== null && onOpenPending === undefined) || attachments?.preparing === true
  // Keep the docked composer visible and locked while a new start is actively sending; only hide it when delivery
  // stays unknown and the recovery bar takes the dock's place.
  const hideFormForPending = pendingInTranscript && pending !== null && !sending
  const showDictation =
    dictationScope !== undefined && readOnly === undefined && answer === undefined && !inPlaceForm && !hideFormForPending
  // Under 设置 or another page the microphone listens to nothing, but keeps its place: the input still shows around a dialog.
  const dictation = useComposerDictation(textareaRef, dictationScope, showDictation && !locked && !covered)
  const dictating = dictation.phase !== undefined
  const deferDeliveryPreview = useRef(false)
  useLayoutEffect(() => {
    deferDeliveryPreview.current = false
  }, [dictationScope])
  useLayoutEffect(() => {
    if (dictating) deferDeliveryPreview.current = true
    else if (!run) deferDeliveryPreview.current = false
  }, [dictating, run?.id, !!run])
  // Once an input submission is in flight (or shown in the session transcript), clear its visual copy from the editor;
  // `draft` keeps the text until acceptance so definite refusals and 放弃 restore it intact.
  const sendingFromInput =
    !hideFormForPending && onOpenPending === undefined && pending !== null && fromInput(pending) && (sending || outgoingInTranscript)
  const shownDraft = sendingFromInput ? '' : draft
  const figures = attachments && !answer && !sideQuestionEditor && !sendingFromInput ? draftFigures(draft, attachments) : undefined
  const figureIssue = figures?.issue
  // A recalled or pasted label cannot reclaim a binding removed from this draft.
  useLayoutEffect(() => {
    if (figures && !locked) attachments?.releaseFigures(figures.reserved)
  }, [attachments, draft, figures, locked])
  const dictationPreview = dictation.preview(shownDraft)
  const empty = shownDraft.trim().length === 0 && (!attachments?.items.length || sendingFromInput)
  const typedAction = commandSource?.latch && !addressed && answer === undefined ? latchActionOf(shownDraft) : undefined
  // Members named in the draft: it goes to them as a round, whether or not this session is at work.
  const round = answer === undefined && typedAction === undefined ? members?.round : undefined
  const rounding = round !== undefined || addressed
  const lengthError = !rounding && !typedAction && !answer && readOnly === undefined ? promptLengthError(shownDraft) : undefined
  const queueDraft =
    !sending
    && !rounding
    && !!run
    && (queueable || steerable)
    && !empty
    && !fileMentions?.refs.length
    && answer === undefined
    && typedAction === undefined
    && readOnly === undefined
  // A draft the running turn cannot take now: its send stands in the slot, held, with why, and the draft stays.
  const heldDraft =
    !sending && !rounding && !!run && !empty && !queueDraft && answer === undefined && typedAction === undefined && readOnly === undefined
  const heldReason = !heldDraft
    ? undefined
    : fileMentions?.refs.length
      ? COPY.refsAfterTurn
      : attachmentsHeld && attachments?.items.length
        ? COPY.attachmentsAfterTurn
        : COPY.heldAfterTurn
  const localAction = typedAction && actions?.find(action => action.name === typedAction.name)
  const actionBlock = typedAction ? (localAction?.unavailable ?? (!localAction?.run ? COPY.actionUnavailable : undefined)) : undefined
  const sendable =
    !referenceWait
    && !figureIssue
    && !locked
    && !dictation.wait
    && !lengthError
    && !mentions.pickingPerson
    && readOnly === undefined
    && (answer !== undefined
      ? !empty
      : typedAction
        ? !actionBlock
        : addressed
          ? !!peers?.online && !peerBlock
          : round
            ? canSend && round.ready
            : canSend && !empty && (!run || queueDraft))
  const queueNoticeId = useId()
  const queueNote = queueNotice && queueable && queueDraft && sendable && !dictating ? { id: queueNoticeId, text: queueNotice } : undefined
  const dualDelivery = queueable && steerable && !!onQueue
  const chooseDelivery = queueDraft && dualDelivery
  const defaultQueue = !steerable || (chooseDelivery && followUpDefault === 'queue')
  useShortcutBindings()
  const desktop = clientKind() === 'desktop'
  const chords = queueDraft && followUpShortcuts(followUpDefault, desktop, { sendKey, coarse })
  // While a modifier is held in the input, the send button previews what Enter or click with it would do.
  const [heldAction, setHeldAction] = useState<FollowUpDefault | null>(null)
  const heldActionRef = useRef<FollowUpDefault | null>(null)
  const previewChords = chooseDelivery && !coarse && chords ? chords : null
  const steerChord = previewChords?.steer ?? null
  const queueChord = previewChords?.queue ?? null
  const previewingHeld = heldAction !== null
  useEffect(() => {
    const setHeld = (next: FollowUpDefault | null) => {
      if (next === heldActionRef.current) return
      heldActionRef.current = next
      setHeldAction(next)
    }
    setHeld(null)
    if (steerChord === null && queueChord === null) return
    const update = (event: KeyboardEvent) => {
      // Skip DOM queries and allocations on ordinary non-modifier keystrokes when no preview is active.
      if (!(event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) && heldActionRef.current === null) return
      setHeld(
        box.current?.contains(document.activeElement) === true && !event.isComposing
          ? matchHeldFollowUp(keyModifiers(event), steerChord, queueChord)
          : null,
      )
    }
    const clear = () => setHeld(null)
    const onFocusOut = (event: FocusEvent) => {
      if (!(event.relatedTarget instanceof Node && box.current?.contains(event.relatedTarget))) clear()
    }
    const onVisibility = () => {
      if (document.hidden) clear()
    }
    window.addEventListener('keydown', update, true)
    window.addEventListener('keyup', update, true)
    window.addEventListener('focusout', onFocusOut, true)
    window.addEventListener('compositionstart', clear, true)
    window.addEventListener('blur', clear)
    document.addEventListener('visibilitychange', onVisibility)
    return () => {
      window.removeEventListener('keydown', update, true)
      window.removeEventListener('keyup', update, true)
      window.removeEventListener('focusout', onFocusOut, true)
      window.removeEventListener('compositionstart', clear, true)
      window.removeEventListener('blur', clear)
      document.removeEventListener('visibilitychange', onVisibility)
    }
  }, [steerChord, queueChord])
  useEffect(() => {
    if (!previewingHeld) return
    // OS shortcuts (IME switch, screenshots, native menus) can swallow a modifier keyup without blurring the window;
    // reconcile against the next pointer event's real hardware modifier flags.
    const reconcile = (event: PointerEvent) => {
      const next =
        box.current?.contains(document.activeElement) === true ? matchHeldFollowUp(modifiers(event), steerChord, queueChord) : null
      if (next === heldActionRef.current) return
      heldActionRef.current = next
      setHeldAction(next)
    }
    window.addEventListener('pointermove', reconcile, { capture: true, passive: true })
    window.addEventListener('pointerdown', reconcile, { capture: true, passive: true })
    return () => {
      window.removeEventListener('pointermove', reconcile, true)
      window.removeEventListener('pointerdown', reconcile, true)
    }
  }, [previewingHeld, steerChord, queueChord])
  const submit = () => {
    if (dictation.active()) return
    if (answer) answer.onSubmit()
    else if (typedAction) {
      if (!actionBlock) localAction?.run?.(typedAction.argument)
    } else if (addressed) void sendPeer(false)
    else if (chooseDelivery && defaultQueue) onQueue()
    else onSubmit()
  }
  useLayoutEffect(() => {
    const input = textareaRef.current
    const command = slashToSend.current
    if (command === undefined) return
    // Consume before invoking the existing sender, including Strict Mode's repeated layout effects.
    slashToSend.current = undefined
    if (
      draft === command
      && sendable
      && !run
      && !answer
      && input?.element.getClientRects().length
      && !input.element.closest('[inert], [hidden], [aria-hidden="true"]')
    )
      submit()
  }, [draft, sendable, submit, textareaRef, slashSendRevision, run, answer])
  const escapeAt = useRef<{ at: number; run: string | undefined; event?: globalThis.KeyboardEvent }>({ at: 0, run: run?.id })
  const pressEscapeToStop = useStableCallback((event: globalThis.KeyboardEvent): boolean => {
    if (!run || run.cancel !== 'idle') return false
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) {
      escapeAt.current = { at: 0, run: run.id, event }
      return false
    }
    // Never count the same KeyboardEvent twice if `.cm-content` handled it and it then bubbled to `window`.
    if (escapeAt.current.event === event) return true
    const now = Math.max(1, performance.now())
    if (escapeAt.current.at && escapeAt.current.run === run.id && now - escapeAt.current.at <= 500) {
      event.preventDefault()
      escapeAt.current = { at: 0, run: run.id, event }
      run.onCancel()
    } else {
      escapeAt.current = { at: now, run: run.id, event }
    }
    return true
  })
  const promptWalk = useRef<PromptWalk | null>(null)
  const recalled = useRef<{ draft: string; caret: number } | null>(null)
  // ↑ past the oldest prompt held, while the page before it is read: where the walk stood, over how many prompts.
  const olderPrompts = useRef<{ walk: PromptWalk | null; length: number; draft: string } | null>(null)
  useEffect(() => {
    const waiting = olderPrompts.current
    if (!waiting || !prompts || prompts.length <= waiting.length) return
    olderPrompts.current = null
    // The person typed meanwhile: the walk is theirs to start again.
    if (draft !== waiting.draft) return
    const step = promptStep(prompts, promptWalkAfterOlder(prompts, waiting.walk, waiting.length), draft, -1)
    if (!step) return
    promptWalk.current = step.walk
    recalled.current = { draft: step.draft, caret: step.draft.includes('\n') ? 0 : step.draft.length }
    onDraft(step.draft)
  }, [prompts, draft, onDraft])
  // After the input took a recalled prompt (its own layout effect runs first): the caret goes where the walk needs it.
  useLayoutEffect(() => {
    const target = recalled.current
    if (!target) return
    recalled.current = null
    const input = textareaRef.current
    if (target.draft !== draft || !input) return
    input.setSelectionRange(target.caret, target.caret)
    // A recalled command or mention is text to send again, not a word being typed: no menu opens over the walk.
    setCompletion({ draft, at: null })
  }, [draft, textareaRef])
  // Nor over why a message was refused, whose text came back into the input.
  const wasSending = useRef(sendingFromInput)
  useLayoutEffect(() => {
    if (wasSending.current && !sendingFromInput && draft) setCompletion({ draft, at: null })
    wasSending.current = sendingFromInput
  }, [draft, sendingFromInput])
  const slash = useSlashCommands({
    draft,
    caret: completionCaret,
    commands,
    skills,
    skillsTruncated,
    templates,
    harnessName: commandSource?.name,
    harnessMedia: commandSource?.media,
    running: !!run,
    reading: readingCommands,
    firstTurn,
    session: commands !== undefined && commandSource?.source === 'session',
    source: commandSource?.source,
    latch: commandSource?.latch,
    ...(historyScope ? { historyScope } : {}),
    ...(actions ? { actions } : {}),
    enabled: !addressed && !locked && !dictation.wait && readOnly === undefined && answer === undefined,
    onDraft: (value, selection) => {
      editDraft(value, selection)
      textareaRef.current?.focus({ preventScroll: true })
    },
    onCommand: value => {
      if (answer || locked || dictation.active() || readOnly !== undefined || !canSend || run) return
      slashToSend.current = value
      onDraft(value)
      refreshSlashSend(revision => revision + 1)
    },
  })
  const notifySlashOpen = useStableCallback(() => {
    onSlashOpen?.()
  })
  useEffect(() => {
    if (slash.open) notifySlashOpen()
  }, [slash.open, commands, readingCommands, commandSource?.source, notifySlashOpen])
  /** The input's keys before its own: the menus, then the command's Backspace, Esc, ↑ and the send keys. */
  const keydown = (event: KeyboardEvent) => {
    if (event.defaultPrevented || event.isComposing || event.keyCode === 229 || event.getModifierState('AltGraph')) return
    if (slash.keydown(event)) return
    // Hidden while a submission is held: its keys are the input's again.
    if (!locked && readOnly === undefined && mentions.keydown(event)) return
    const input = textareaRef.current
    // Backspace after a command and the space that follows it takes both, so the draft does not start with a space.
    if (
      event.key === 'Backspace'
      && commandChip
      && commandHead?.[2]
      && input
      && input.selectionStart === input.selectionEnd
      && [commandChip.length, commandChip.length + 1].includes(input.selectionStart)
      && !event.altKey
      && !event.ctrlKey
      && !event.metaKey
      && !event.shiftKey
    ) {
      event.preventDefault()
      input.edit(draft.slice(commandChip.length + commandHead[2].length), { start: 0, end: 0 })
      return
    }
    if (event.key === 'Escape' && escapeIsLeftover(event)) return
    // Esc belongs to the approval drawer while one waits (it refuses once), or to the text just written.
    if (event.key === 'Escape' && approvalWaits) {
      escapeAt.current = { at: 0, run: run?.id, event }
      return
    }
    if (event.key === 'Escape' && pressEscapeToStop(event)) return
    escapeAt.current.at = 0
    const plain = !event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey
    // Only from the first line upwards or the last line downwards, so the keys still move the caret inside a longer text.
    const edge = (direction: -1 | 1) => {
      if (!input || input.selectionStart !== input.selectionEnd) return !input && !draft
      return direction < 0 ? !draft.slice(0, input.selectionStart).includes('\n') : !draft.slice(input.selectionEnd).includes('\n')
    }
    if ((event.key === 'PageUp' || event.key === 'PageDown') && plain && onPage && !slash.open && !mentions.open) {
      const direction = event.key === 'PageUp' ? -1 : 1
      if (edge(direction)) {
        event.preventDefault()
        onPage(direction)
        return
      }
    }
    if ((event.key === 'ArrowUp' || event.key === 'ArrowDown') && plain && prompts && !locked && readOnly === undefined) {
      const direction = event.key === 'ArrowUp' ? -1 : 1
      const step = !slash.open && !mentions.open && edge(direction) ? promptStep(prompts, promptWalk.current, draft, direction) : undefined
      if (step) {
        event.preventDefault()
        promptWalk.current = step.walk
        // Upwards into a text of several lines the caret starts on its first line, so the next ↑ goes on back.
        recalled.current = { draft: step.draft, caret: direction < 0 && step.draft.includes('\n') ? 0 : step.draft.length }
        onDraft(step.draft)
        return
      }
      const walk = promptWalk.current
      const atOldest =
        walk !== null && draft === walk.text && prompts[walk.index] === walk.text ? walk.index === 0 : draft === '' && prompts.length === 0
      if (direction < 0 && onOlderPrompts && atOldest && !slash.open && !mentions.open && edge(direction)) {
        event.preventDefault()
        if (olderPrompts.current) return
        const waiting = { walk: walk !== null && draft === walk.text ? walk : null, length: prompts.length, draft }
        olderPrompts.current = waiting
        void onOlderPrompts().then(
          read => {
            if (!read && olderPrompts.current === waiting) olderPrompts.current = null
          },
          () => {
            if (olderPrompts.current === waiting) olderPrompts.current = null
          },
        )
        return
      }
    }
    if (variant === 'session' && chords && sendable && !slash.open && !mentions.open && !(event.metaKey && event.ctrlKey)) {
      const stroke = {
        key: event.key,
        code: event.code,
        metaKey: event.metaKey,
        ctrlKey: event.ctrlKey,
        altKey: event.altKey,
        shiftKey: event.shiftKey,
        typing: true,
      }
      const named = (['steer', 'queue'] as const).find(action => {
        if (!(action === 'steer' ? steerable : queueable)) return false
        return shortcutChordMatches(stroke, chords[action])
      })
      if (named) {
        if (!event.repeat) {
          if (named === 'steer') onSubmit()
          if (named === 'queue') onQueue?.()
        }
        event.preventDefault()
        return
      }
    }
    if (event.key !== 'Enter' || event.altKey || event.shiftKey || (event.metaKey && event.ctrlKey)) return
    const explicit = event.metaKey || event.ctrlKey
    const primaryUsesMod = coarse || sendKey !== 'enter'
    // A reserved alternate delivery key must never answer a question. Normal answers have no delivery menu.
    const alternateReserved = dualDelivery && (queueDraft || answer !== undefined)
    if (alternateReserved ? explicit !== primaryUsesMod : !explicit && primaryUsesMod) return
    event.preventDefault()
    if (sendable && !event.repeat) submit()
  }
  const shortcut = primarySendKeys(sendKey, coarse)
  const sendTip =
    dictation.wait
    ?? figureIssue?.message
    ?? referenceWait
    ?? actionBlock
    ?? lengthError
    ?? (mentions.pickingPerson ? COPY.choosePeer : undefined)
    ?? peerBlock
    ?? (addressed ? undefined : blockReason)
    ?? round?.reason
    ?? (locked ? COPY.waitForSubmit : empty ? COPY.writeFirst : (heldReason ?? (queueDraft && !steerable ? COPY.sendAfterTurn : undefined)))

  // The toolbar has one action slot. A draft replaces Stop with its send action until it is cleared.
  // While an existing session's turn-starting prompt waits on cold process/session setup (`preparing`), hold the send slot
  // steady across fast (<500ms) acknowledgements or immediate startup refusals, then expose Stop in sync with `发送中…`
  // (while `Esc Esc` works immediately once `run` is reserved even while the editor is locked).
  const preparingTurnSend = sending && pending !== null && !pending.steer && !pending.queue
  const showPreparingStop = useDelayedFlag(preparingTurnSend && !!run, 500)
  const answering = answer?.kind === 'question' && !empty
  const choosing = typedAction !== undefined
  const stopInSlot = !!run && (!sending || showPreparingStop) && !queueDraft && !heldDraft && !answering && !choosing && !rounding
  useEffect(() => {
    if (!preparingTurnSend || run?.cancel !== 'idle' || approvalWaits || covered) return
    const onWindowKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.keyCode === 229) return
      if (box.current?.closest('[inert], [hidden], [aria-hidden="true"]')) return
      if (document.querySelector('dialog[open], :popover-open:not([role="tooltip"])')) return
      if (
        event.target instanceof Element
        && event.target.closest(
          'input, textarea, select, [contenteditable="true"], [role="menu"], [role="dialog"], .ui-popover, [data-own-escape]',
        )
        && !box.current?.contains(event.target)
      )
        return
      if (event.key !== 'Escape') {
        escapeAt.current.at = 0
        return
      }
      if (escapeIsLeftover(event)) return
      pressEscapeToStop(event)
    }
    window.addEventListener('keydown', onWindowKeyDown)
    return () => window.removeEventListener('keydown', onWindowKeyDown)
  }, [preparingTurnSend, run, approvalWaits, covered, pressEscapeToStop])
  const slot = attachments?.preparing
    ? 'cancel-prepare'
    : stopInSlot
      ? 'stop'
      : queueDraft
        ? 'queue'
        : readOnly !== undefined
          ? 'none'
          : 'send'
  useLiveChange(slot, (_previous, live) => {
    const element = box.current?.querySelector<HTMLElement>('.composer-slot > *')
    if (live && element)
      element.animate(
        [
          { opacity: 0, transform: 'scale(0.9)' },
          { opacity: 1, transform: 'none' },
        ],
        { duration: MOTION.micro, easing: EASING.micro },
      )
  })

  const catalogue = { commands, skills, actions, browserAnchors, members: members?.marks, figureIssues: figureIssue?.warnings }
  const editor = (
    <PromptEditor
      inputRef={textareaRef}
      openReference={openReference}
      value={shownDraft}
      onChange={(value, caret) => {
        setCompletion(current => (current?.draft === value && current?.at === caret ? current : { draft: value, at: caret }))
        if (!draft && value) onStartTyping?.()
        onDraft(value)
      }}
      onCaret={(at, value) => setCompletion(current => (current?.draft === value && current?.at === at ? current : { draft: value, at }))}
      catalogue={catalogue}
      refs={fileMentions?.refs}
      hint={argumentHint}
      dictationPreview={dictationPreview}
      attributes={{
        label,
        autocomplete: slash.open || mentions.open ? 'list' : undefined,
        controls: slash.open ? slash.id : mentions.open ? mentions.listId : undefined,
        activeDescendant:
          slash.open && slash.options[slash.active] ? slash.id + '-' + slash.active : !slash.open ? mentions.activeId : undefined,
      }}
      placeholder={addressed ? peerLabel : peers?.targets.length ? MENTION_COPY.placeholder : placeholder}
      disabled={textLocked}
      onKeyDown={event => {
        keydown(event)
        return event.defaultPrevented
      }}
      onPaste={event => {
        if (!attachments || !event.clipboardData) return false
        pasteAttachments(event, attachments)
        return event.defaultPrevented
      }}
    />
  )
  // The prompt glyph says where to tell it what to do; the phone's sheet is a page of its own and has none.
  const input =
    readOnly !== undefined ? (
      readOnlyReason ? (
        <div className="composer-readonly" role="note" data-lock="">
          <Hint inline lead={<LockGlyph size={14} nonScalingStroke strokeWidth={ICON_STROKE[14]} />} label={readOnly}>
            {readOnlyReason}
          </Hint>
        </div>
      ) : (
        <p className="composer-readonly" role="note" data-lock="">
          <LockGlyph size={14} nonScalingStroke strokeWidth={ICON_STROKE[14]} aria-hidden="true" />
          <span>{readOnly}</span>
        </p>
      )
    ) : (
      <div className="composer-input" data-dictating={dictating ? '' : undefined}>
        {editor}
      </div>
    )
  const slashButton = showSlashButton && readOnly === undefined && (
    <IconButton
      className="composer-slash-button"
      label={COPY.insertCommand}
      icon={Slash}
      disabled={locked || answer !== undefined}
      onClick={() => {
        const input = textareaRef.current
        const start = input?.selectionStart ?? draft.length
        const end = input?.selectionEnd ?? start
        const before = draft.slice(0, start)
        const insert = before && !/\s$/u.test(before) ? ' /' : '/'
        const value = before + insert + draft.slice(end)
        slash.reopen()
        editDraft(value, { start: start + insert.length, end: start + insert.length })
        input?.focus({ preventScroll: true })
      }}
    />
  )
  const action = (
    <div className="composer-slot" data-queue-draft={queueDraft ? '' : undefined}>
      {attachments?.preparing ? (
        <Button size="sm" onClick={attachments.cancel}>
          <Spinner size={14} />
          {COPY.cancelSend}
        </Button>
      ) : slot === 'stop' && run ? (
        <StopButton run={run} stepBack={stepBack} escapeStops={!approvalWaits} />
      ) : chords ? (
        <FollowUpButton
          defaultQueue={defaultQueue}
          queueNote={queueNote}
          held={heldAction === null ? undefined : heldAction === 'queue'}
          sendable={sendable}
          coarse={coarse}
          tip={sendTip}
          shortcut={shortcut}
          chords={chords}
          desktop={desktop}
          deferPointerPreview={deferDeliveryPreview}
          choices={
            chooseDelivery
              ? {
                  queue: () => {
                    if (!dictation.active()) onQueue()
                  },
                  steer: () => {
                    if (!dictation.active()) onSubmit()
                  },
                }
              : undefined
          }
        />
      ) : readOnly !== undefined ? null : (
        <Tooltip
          side="bottom"
          content={sendTip ?? (choosing ? COPY.runAction : addressed ? peerLabel : rounding ? members!.sendLabel : COPY.send)}
          shortcut={sendTip === undefined ? shortcut : undefined}
          describe={sendTip !== undefined}>
          <button
            type="submit"
            className="send-button"
            aria-label={choosing ? COPY.runAction : addressed ? peerLabel : rounding ? members!.sendLabel : COPY.send}
            aria-disabled={!sendable || undefined}
            aria-busy={sending || roundSending || undefined}
            onClick={event => {
              if (!sendable) event.preventDefault()
            }}>
            <Swap value={showSendSpinner ? 'sending' : 'idle'}>
              {showSendSpinner ? (
                <Spinner size={14} />
              ) : (
                <SendGlyph size={14} nonScalingStroke strokeWidth={ICON_STROKE[14]} aria-hidden="true" />
              )}
            </Swap>
          </button>
        </Tooltip>
      )}
    </div>
  )

  const peerAction = peerMenu?.items.length ? mentions.openPeople : undefined
  const recipientChip = addressed && (
    <span className="agent-mention-chip composer-peer-chip">
      <AgentAvatar avatar={recipient?.avatar ?? 'unknown'} size={20} still />
      <VisibleText text={peerLabel} />
      <IconButton
        icon={CloseGlyph}
        size="xs"
        label={MENTION_COPY.remove}
        disabled={peerHeld}
        onClick={() => {
          peers?.select()
          textareaRef.current?.focus({ preventScroll: true })
        }}
      />
    </span>
  )
  const peerPickerButton = !phone && peerAction && readOnly === undefined && (
    <Button
      variant="ghost"
      size="sm"
      icon={AtSign}
      className="composer-peer-trigger"
      aria-haspopup="listbox"
      aria-expanded={mentions.open}
      aria-controls={mentions.open ? mentions.listId : undefined}
      shortcut="@"
      tooltip={MENTION_COPY.contact}
      disabled={locked}
      onClick={peerAction}>
      {MENTION_COPY.contact}
    </Button>
  )
  const sections: MenuSection[] = [
    ...(phone && peerAction ? [{ id: 'agent', items: [{ id: 'contact-agent', label: MENTION_COPY.contact, onSelect: peerAction }] }] : []),
    ...(attachmentMenu ?? []),
  ]
  const add = attachments ? (
    <AttachmentButton controller={attachments} disabled={locked} sections={sections.length || attachmentMenu ? sections : undefined} />
  ) : null
  const fields = (
    <>
      <RunBar run={dictating ? undefined : run} />
      <ConfigUnknownBar state={configUnknown} />
      {actionBlock && <InlineNotice>{actionBlock}</InlineNotice>}
      {lengthError && <InlineNotice>{lengthError}</InlineNotice>}
      {queueTray}
      {referenceNotice}
      {!locked && readOnly === undefined && mentions.menu}
      {attachments && !sendingFromInput && !sideQuestionEditor && (
        <AttachmentDrafts
          controller={attachments}
          figures={figures}
          onRepairFigures={next => {
            editDraft(next)
            textareaRef.current?.focus({ preventScroll: true })
          }}
          draft={shownDraft}
          fileRefs={fileMentions?.refs}
          locked={locked}
          onRestore={text => {
            const input = textareaRef.current
            if (!input?.insertText(text)) return false
            // The dialog must close before focus can return to the editor.
            requestAnimationFrame(() => {
              if (textareaRef.current === input && !input.disabled) input.focus({ preventScroll: true })
            })
            return true
          }}
          onAppendNotes={notesText => {
            const input = textareaRef.current
            if (!input || input.disabled) return
            const current = input.value
            const separator = current.length > 0 && !current.endsWith('\n') ? '\n' : ''
            const next = `${current}${separator}${notesText}`
            input.edit(next, { start: next.length, end: next.length })
            requestAnimationFrame(() => {
              if (textareaRef.current === input && !input.disabled) input.focus({ preventScroll: true })
            })
          }}
        />
      )}
      <SlashCommands menu={slash} anchorRef={commandAnchor} />
    </>
  )
  const errorNotice = error ? (
    <InlineNotice
      key="error"
      tone="error"
      {...(onDismissError ? { onClose: onDismissError } : {})}
      {...(errorActions?.length
        ? {
            action: (
              <>
                {errorActions.map(item => (
                  <Button key={item.label} size="xs" variant="secondary" onClick={item.run}>
                    {item.label}
                  </Button>
                ))}
              </>
            ),
          }
        : {})}>
      {error}
    </InlineNotice>
  ) : null
  const peerNotice =
    peers?.attempt && peers.attempt.state !== 'sending' ? (
      <InlineNotice
        key="peer"
        tone={peers.attempt.state === 'unknown' ? 'warn' : 'error'}
        title={peers.attempt.state === 'unknown' ? MENTION_COPY.unknown : undefined}
        {...(peers.attempt.state === 'failed' ? { onClose: peers.abandon } : {})}
        action={
          peers.attempt.state === 'unknown' ? (
            <>
              <Button size="xs" disabled={!peers.online || !peers.attempt.request.body.text} onClick={() => void sendPeer(true)}>
                {MENTION_COPY.retry}
              </Button>
              <Button size="xs" onClick={peers.abandon}>
                {MENTION_COPY.abandon}
              </Button>
            </>
          ) : undefined
        }>
        {peers.attempt.reason}
      </InlineNotice>
    ) : null
  // Notices that only report share one card with a fine line between them, the send's failure first; decisions (the
  // confirmation, the unknown submission) keep their own.
  const notices = [errorNotice, peerNotice].filter(notice => notice !== null)
  return (
    <div className={`composer-stack composer-${variant}`} ref={box}>
      {notices.length > 1 ? <div className="composer-notices">{notices}</div> : notices[0]}
      {confirmation}
      {over}
      {pending !== null && !sending && (
        <div className="pending-submission" data-tint="warn" role="status">
          <div className="pending-submission-text">
            <strong>{onOpenPending ? COPY.otherPending : COPY.pending}</strong>
            {!pendingInTranscript && <p>{pending.prompt || COPY.attachments(pending.attachmentIds?.length ?? 0)}</p>}
            <Hint inline className="pending-submission-reason" label={pendingReason || COPY.noAnswer}>
              {pending.sessionId === undefined ? COPY.unknownStart : COPY.unknownMessage}
            </Hint>
          </div>
          <div className="pending-submission-actions">
            {pendingNote && <span className="pending-submission-held">{pendingNote}</span>}
            {onOpenPending ? (
              <Button onClick={onOpenPending}>{COPY.open}</Button>
            ) : (
              <Button disabled={abandoning} onClick={onRetry}>
                {COPY.retrySubmission}
              </Button>
            )}
            {onAbandon
              && (abandonHeld ? (
                <span className="pending-submission-held">{abandonHeld}</span>
              ) : (
                <Button variant="ghost" loading={abandoning} loadingLabel={COPY.checking} disabled={sending} onClick={onAbandon}>
                  {COPY.discardSubmission}
                </Button>
              ))}
          </div>
        </div>
      )}
      <DrawerStack className="composer-drawers">{drawers}</DrawerStack>
      {goal}
      {dictating && run && <VoiceRunBar run={run} />}
      {inPlaceForm ?? (
        <form
          ref={commandAnchor}
          hidden={hideFormForPending || !!sideQuestionEditor}
          className={`composer ${run ? 'is-running' : ''}`}
          data-inline={inline ? '' : undefined}
          data-variant={readOnly !== undefined ? 'read-only' : undefined}
          onDragOver={
            attachments
              ? event => {
                  if ([...event.dataTransfer.types].includes('Files')) event.preventDefault()
                }
              : undefined
          }
          onDrop={attachments ? event => dropAttachments(event, attachments) : undefined}
          onKeyDownCapture={event => {
            if (event.key !== 'Escape' || event.nativeEvent.isComposing || !dictation.cancel()) return
            if (event.target instanceof HTMLElement && event.target.classList.contains('composer-dictation-cancel'))
              dictation.button.current?.focus({ preventScroll: true })
            escapeAt.current.at = 0
            event.preventDefault()
            event.stopPropagation()
          }}
          onSubmit={event => {
            event.preventDefault()
            if (sendable) submit()
          }}>
          {fields}
          {addressed && (phone || (peerBlock && draft.trim())) && (
            <div className="agent-mention-address">
              {phone && recipientChip}
              {peerBlock && draft.trim() && <span>{peerBlock}</span>}
            </div>
          )}
          {input}
          {queueNote && (
            // Seen in the send control's menu or hover; here it is what the send button is described by.
            <p className="sr-only" role="note" id={queueNote.id}>
              {queueNote.text}
            </p>
          )}
          {showDictation && !covered && <ComposerDictationStatus dictation={dictation} />}
          {/* The text, then one line: 「+」, slash and the Harness at its start; the one entry, 「⋯」 and send at its end. */}
          <div className="composer-toolbar" data-dictating={dictating ? '' : undefined}>
            <div className="composer-leading">
              <div className="composer-controls" inert={dictating || undefined}>
                {add}
                {peerPickerButton}
                {!phone && recipientChip}
                {!inline && slashButton}
                {controls}
                {trailing}
              </div>
              <ComposerVoiceToolbar dictation={dictation} />
            </div>
            <div className="composer-end">
              {meta && !dictating && <div className="composer-meta">{meta}</div>}
              {dictating && <CancelDictationButton dictation={dictation} />}
              {showDictation && <ComposerMicrophone key={dictationScope} dictation={dictation} disabled={locked} />}
              {!dictating && secondary}
              {!dictating && action}
            </div>
          </div>
          {status}
        </form>
      )}
      {sideQuestionEditor}
      {below}
      {/* The limit is not a choice: it stands at the end of the line under the input, with what the session used. */}
      {usage ? (
        <div className="composer-foot" data-usage="">
          {vitalsLead}
          {vitals}
          {usage}
        </div>
      ) : vitals && vitalsLead ? (
        <div className="composer-foot">
          {vitalsLead}
          {vitals}
        </div>
      ) : (
        <>
          {vitalsLead}
          {vitals}
        </>
      )}
    </div>
  )
}

function FollowUpButton({
  defaultQueue,
  queueNote,
  held,
  sendable,
  coarse,
  tip,
  shortcut,
  chords,
  desktop,
  deferPointerPreview,
  choices,
}: {
  defaultQueue: boolean
  queueNote: { id: string; text: string } | undefined
  /** A modifier is held: what Enter or click with it does, queue (`true`) or send now; the button's name stays the default. */
  held?: boolean | undefined
  sendable: boolean
  coarse: boolean
  tip: string | undefined
  shortcut: string
  chords: ReturnType<typeof followUpShortcuts>
  desktop: boolean
  deferPointerPreview: RefObject<boolean>
  choices: { queue(): void; steer(): void } | undefined
}) {
  const shownQueue = held ?? defaultQueue
  const Glyph = shownQueue ? ListPlus : SendGlyph
  const AlternateGlyph = shownQueue ? SendGlyph : ListPlus
  const button = (menu?: MenuTriggerProps) => (
    <button
      {...menu}
      type="submit"
      className="send-button queue-button"
      aria-label={defaultQueue ? COPY.queueSend : COPY.sendNow}
      aria-describedby={menu ? queueNote?.id : undefined}
      aria-keyshortcuts={menu ? 'ArrowDown' : undefined}
      aria-disabled={!sendable || undefined}
      onClick={event => {
        if (!sendable) {
          event.preventDefault()
          return
        }
        const clickedAction = choices && !coarse ? matchHeldFollowUp(modifiers(event), chords.steer, chords.queue) : null
        const effectiveQueue = clickedAction !== null ? clickedAction === 'queue' : shownQueue
        if (choices && effectiveQueue !== defaultQueue) {
          event.preventDefault()
          if (menu?.['aria-expanded']) menu.onClick()
          if (effectiveQueue) choices.queue()
          else choices.steer()
          return
        }
        if (!menu) return
        const touch = 'pointerType' in event.nativeEvent ? event.nativeEvent.pointerType === 'touch' : coarse
        if (event.detail !== 0 && touch) {
          event.preventDefault()
          menu.onClick()
        } else if (menu['aria-expanded']) menu.onClick()
      }}>
      <span className="queue-button-face">
        <Glyph size={16} nonScalingStroke strokeWidth={ICON_STROKE[16]} aria-hidden="true" />
        <span className="queue-button-label">{shownQueue ? COPY.queue : COPY.sendNow}</span>
      </span>
      {/* Reserve the alternate face's width whenever both delivery choices exist, so Mod-hold never shifts the toolbar. */}
      {choices !== undefined && (
        <span className="queue-button-face queue-button-sizer" aria-hidden="true">
          <AlternateGlyph size={16} nonScalingStroke strokeWidth={ICON_STROKE[16]} aria-hidden="true" />
          <span className="queue-button-label">{shownQueue ? COPY.sendNow : COPY.queue}</span>
        </span>
      )}
    </button>
  )
  if (!choices || !sendable) {
    const words = tip ?? (defaultQueue ? COPY.sendAfterTurn : COPY.steerHint)
    return (
      <Tooltip side="bottom" content={queueNote ? `${words} · ${queueNote.text}` : words} shortcut={sendable ? shortcut : undefined}>
        {button()}
      </Tooltip>
    )
  }
  const keys = (action: FollowUpDefault) => {
    const primary = action === (defaultQueue ? 'queue' : 'steer') ? shortcut : null
    const labels = followUpKeyLabels(primary, chords[action], desktop)
    return labels.length ? <Kbd>{labels.join(' / ')}</Kbd> : COPY.unassigned
  }
  return (
    <Menu
      previewOnHover
      deferPointerPreview={deferPointerPreview}
      label={COPY.deliveryMenu}
      side="top"
      align="end"
      size="sm"
      trigger={button}
      footer={queueNote && <MenuFooterNote>{queueNote.text}</MenuFooterNote>}
      sections={[
        {
          id: 'delivery',
          items: [
            {
              id: 'steer',
              label: COPY.sendNow,
              // Drawn by the row itself, so its hover is the page's tooltip, for focus and a long press too.
              labelContent: <>{COPY.sendNow}</>,
              hint: COPY.steerHint,
              icon: SendGlyph,
              meta: keys('steer'),
              onSelect: choices.steer,
            },
            {
              id: 'queue',
              label: COPY.queueSend,
              labelContent: <>{COPY.queueSend}</>,
              hint: COPY.sendAfterTurn,
              icon: ListPlus,
              meta: keys('queue'),
              onSelect: choices.queue,
            },
          ],
        },
      ]}
    />
  )
}

/**
 * Stop, in the send slot while a run is active: a dark circle with a small square, stepping back to a neutral fill while
 * an approval waits. While the stop is being confirmed it turns and takes no presses. When its outcome is unknown it
 * stays the square and stops again when pressed; the bar above says so, with 重试, once.
 */
function StopButton({ run, stepBack, escapeStops }: { run: RunState; stepBack: boolean; escapeStops: boolean }) {
  const cancelling = run.cancel === 'cancelling'
  return (
    <Tooltip
      side="bottom"
      content={cancelling ? COPY.stopping : COPY.stop}
      shortcut={cancelling || !escapeStops ? undefined : 'Esc Esc'}
      describe={false}>
      <button
        type="button"
        className="send-button stop-button"
        data-step-back={stepBack ? '' : undefined}
        aria-label={COPY.stop}
        aria-disabled={cancelling || undefined}
        aria-busy={cancelling || undefined}
        onClick={event => {
          // The send button turns into this one as the turn starts: the second press of a double click is not a stop.
          if (!cancelling && event.detail < 2) run.onCancel()
        }}>
        <Swap value={cancelling ? 'cancelling' : 'idle'}>
          {cancelling ? <Spinner size={14} /> : <span className="stop-glyph" aria-hidden="true" />}
        </Swap>
      </button>
    </Tooltip>
  )
}

function VoiceRunBar({ run }: { run: RunState }) {
  const cancelling = run.cancel === 'cancelling'
  const uncertain = run.cancel === 'uncertain'
  return (
    <div className="composer-voice-run">
      <span className="composer-voice-run-state" role="status">
        <span aria-hidden="true" />
        {uncertain ? COPY.unconfirmed : cancelling ? COPY.stopping : COPY.running}
      </span>
      {run.force ? (
        <Button variant="ghost" size="sm" loading={run.force.busy} onClick={run.force.onForce}>
          {COPY.endNow}
        </Button>
      ) : (
        <Button
          variant="ghost"
          size="sm"
          disabled={cancelling}
          aria-label={uncertain ? COPY.retryStop : COPY.stopRun}
          onClick={run.onCancel}>
          {uncertain ? COPY.retry : COPY.stopRun}
        </Button>
      )}
    </div>
  )
}

const clock = (at: number) => new Date(at).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false })

/** The same bar while a config change's outcome is unknown; the controls keep showing the value the Host confirmed. */
function ConfigUnknownBar({ state }: { state?: ConfigUnknownState | undefined }) {
  return (
    <Collapse open={state !== undefined} className="run-bar-collapse">
      {state && (
        <div className="run-bar" data-config-unknown="">
          <span className="run-bar-what">
            <span className="run-bar-object">{state.what}</span>
            <span className="run-bar-dot" aria-hidden="true">
              ·
            </span>
            <time className="run-bar-dot" dateTime={new Date(state.at).toISOString()}>
              {clock(state.at)}
            </time>
            <span className="run-bar-dot" aria-hidden="true">
              ·
            </span>
            <span role="status" className="run-bar-status" data-lock="">
              {state.checking ? COPY.checking : COPY.unknown}
            </span>
            <span className="run-bar-dot" aria-hidden="true">
              ·
            </span>
            {/* What 核对 does is the button's tooltip: the bar keeps its one line. */}
            <Tooltip content={COPY.checkDetails(state.harness)}>
              <button type="button" className="run-bar-action" disabled={state.checking} onClick={state.onCheck}>
                {COPY.check}
              </button>
            </Tooltip>
            <span className="run-bar-dot" aria-hidden="true">
              ·
            </span>
            <button type="button" className="run-bar-action" disabled={state.checking} onClick={state.onRetry}>
              {COPY.retryRequest}
            </button>
            {state.onAbandon && (
              <>
                <span className="run-bar-dot" aria-hidden="true">
                  ·
                </span>
                <button type="button" className="run-bar-action" disabled={state.checking} onClick={state.onAbandon}>
                  {COPY.discardResult}
                </button>
              </>
            )}
          </span>
        </div>
      )}
    </Collapse>
  )
}

/**
 * The bar on top of the input while a stop takes its time: 尚未确认 with 重试 once its outcome is unknown, and 立即结束 after
 * a while. With nothing to say it folds away (its height animates with the disclosure, which the reading position
 * follows as a resize).
 */
function RunBar({ run }: { run?: RunState }) {
  const open = run?.cancel === 'uncertain' || run?.force !== undefined
  // Its words stay while it folds away.
  const [last, setLast] = useState(run)
  if (open && run !== last) setLast(run)
  const shown = open ? run : last
  const uncertain = shown?.cancel === 'uncertain'
  return (
    <Collapse open={open} className="run-bar-collapse">
      <div className="run-bar">
        <span className="run-bar-what">
          <span role="status" className="run-bar-status">
            {uncertain && <span className="sr-only">{COPY.stop}</span>}
            {uncertain ? COPY.unconfirmed : COPY.stoppingStill}
          </span>
          {uncertain && (
            <>
              <span className="run-bar-dot" aria-hidden="true">
                ·
              </span>
              <button type="button" className="run-bar-action" onClick={shown?.onCancel}>
                {COPY.retry}
              </button>
            </>
          )}
          {shown?.force && (
            <>
              <span className="run-bar-dot" aria-hidden="true">
                ·
              </span>
              <button type="button" className="run-bar-action" disabled={shown.force.busy} onClick={shown.force.onForce}>
                {COPY.endNow}
              </button>
            </>
          )}
        </span>
      </div>
    </Collapse>
  )
}

type ModifierState = Pick<KeyboardEvent, 'metaKey' | 'ctrlKey' | 'altKey' | 'shiftKey'>

const modifiers = (event: ModifierState): ModifierState => ({
  metaKey: event.metaKey,
  ctrlKey: event.ctrlKey,
  altKey: event.altKey,
  shiftKey: event.shiftKey,
})

const keyModifiers = (event: KeyboardEvent): ModifierState =>
  event.type === 'keyup'
    ? {
        metaKey: event.metaKey && event.key !== 'Meta',
        ctrlKey: event.ctrlKey && event.key !== 'Control',
        altKey: event.altKey && event.key !== 'Alt',
        shiftKey: event.shiftKey && event.key !== 'Shift',
      }
    : modifiers(event)

const matchHeldFollowUp = (
  mods: ModifierState,
  steerChord: ShortcutChord | null,
  queueChord: ShortcutChord | null,
): FollowUpDefault | null => {
  if (!(mods.metaKey || mods.ctrlKey || mods.altKey || mods.shiftKey)) return null
  const stroke = { key: 'Enter', code: 'Enter', ...mods, typing: true }
  return (
    [['steer', steerChord] as const, ['queue', queueChord] as const].find(([, chord]) => shortcutChordMatches(stroke, chord))?.[0] ?? null
  )
}
