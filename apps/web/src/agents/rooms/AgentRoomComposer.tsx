import { memo, useCallback, useEffect, useImperativeHandle, useMemo, useRef, useState, type FormEvent, type Ref } from 'react'
import { AtSign, CornerUpLeft, FileText, Hash, Square } from 'lucide-react'
import {
  looksSecret,
  type AgentRoomDetail,
  type AgentRoomFileRef,
  type AgentRoomMember,
  type AgentRoomMessage,
  type AgentRoomPost,
  type AppSnapshot,
  type AttachmentRef,
  type AttachmentSelection,
  type ComputerSummary,
  type CustomAgentSummary,
  type FileContext,
  type TaskSummary,
} from '@latch-code/protocol'
import { Button, Dialog, CloseGlyph, ICON_STROKE, Icon, IconButton, InlineNotice, SendGlyph, Spinner, Swap, Tooltip } from '@latch-code/ui'
import { AttachmentButton, AttachmentDrafts, dropAttachments, pasteAttachments } from '../../composer/AttachmentDrafts.tsx'
import {
  CancelDictationButton,
  ComposerDictationStatus,
  ComposerMicrophone,
  ComposerVoiceToolbar,
  useComposerDictation,
} from '../../composer/ComposerDictation.tsx'
import { PromptEditor, type PromptInput } from '../../composer/PromptEditor.tsx'
import type { PromptCatalogue } from '../../composer/prompt-tokens.ts'
import { joinDraft } from '../../core/draftHandoff.ts'
import { errorMessage, isUncertain, newRequestId, storageScope } from '../../core/api.ts'
import { rememberRoomDraft, roomDraft } from '../../core/roomDrafts.ts'
import { useApi } from '../../core/hostScope.tsx'
import type { SendKey } from '../../preferences.ts'
import { shellComputers } from '../../core/shell.ts'
import { VisibleText } from '../../components/VisibleText.tsx'
import { mentionMarker } from '../../fileMentions.ts'
import { useAttachments } from '../../hooks/useAttachments.ts'
import { useMentionFileSearch } from '../../hooks/useMentionFileSearch.ts'
import { useDelayedFlag } from '../../hooks/useSteady.ts'
import { useLasting } from '../../hooks/useMounted.ts'
import { peekLocalAttachmentRefs } from '../../preview/mediaCache.ts'
import { EXCHANGE_COPY, type ExchangeOrigin } from '../collaboration/RoomExchange.tsx'
import { AgentAvatar } from '../AgentAvatar.tsx'
import { RemoteAgentAvatar } from '../ComputerAgents.tsx'
import { QUESTION_COPY, QuestionMenu, questionAddress, useQuestionWrite, type QuestionReply } from './QuestionReply.tsx'
import { RoomRemoteBadge } from './RoomRichCards.tsx'
import {
  computerBadgeOf,
  detectMentionTrigger,
  ensureWorkComputerAgent,
  filterMentionAgents,
  filterMentionDirectRemotes,
  filterMentionSessions,
  filterMentionUnavailableRemotes,
  roomDefaultAddress,
  roomRecipients,
  roomTextAddress,
  roomMemberLabel,
  isPickedRecipient,
  insertMentionToken,
  postAgentRoomMessage,
  ROOM_COPY,
  steerAgentRoomSession,
  subscribeRoomSessionRef,
  takeRoomSessionRef,
  type DirectRemoteRoomAgent,
  type MentionTrigger,
  type RoomDefaultReply,
} from './roomsModel.ts'

export interface AgentRoomComposerHandle {
  clearIfUnchanged: (draft: string) => void
  insertStarterMention: (agentName: string) => void
  setDraftText: (text: string, append?: boolean) => void
  focus: () => void
  replyState: () => { text: string; locked: boolean; hasReferences: boolean }
}

export interface RoomReplyBanner {
  speaker: string
  text: string
  hue?: string
}

type SuggestEntry =
  | { kind: 'agent'; agent: CustomAgentSummary; inRoom: boolean }
  | { kind: 'direct-remote'; remote: DirectRemoteRoomAgent }
  | { kind: 'file'; ref: AgentRoomFileRef; name: string }
  | { kind: 'session'; task: TaskSummary }

function boundAgentSummary(target: DirectRemoteRoomAgent, id: string): CustomAgentSummary {
  return {
    id,
    name: target.agent.name,
    description: '',
    avatar: target.agent.avatar ?? { kind: 'face', bracket: 'round', eyes: 'dot', hue: 'slate' },
    harnessId: 'standard',
    mode: 'agent',
    revision: 1,
    skillCount: 0,
    memoryCount: 0,
    sessionCount: 0,
    available: true,
    canAutomate: false,
    workComputer: { hostId: target.hostId, agentId: target.agent.id },
  }
}

function sessionToneOf(task: TaskSummary): { tone: 'waiting' | 'running' | 'failed' | 'idle'; label: string } {
  if (task.status === 'waiting-approval' || (task.pendingQuestions ?? 0) > 0) {
    return { tone: 'waiting', label: ROOM_COPY.sessionStatusWaiting }
  }
  if (task.status === 'running') return { tone: 'running', label: ROOM_COPY.sessionStatusRunning }
  if (task.status === 'failed') return { tone: 'failed', label: ROOM_COPY.sessionStatusFailed }
  return { tone: 'idle', label: ROOM_COPY.sessionStatusIdle }
}

type RoomAddress = Pick<AgentRoomPost, 'targetAgentId' | 'targetAgentIds' | 'expectedResponders' | 'expectedMentions' | 'plan'>

interface PendingUnknownRoomSend {
  interruptMessageIds?: string[]
  requestId: string
  text: string
  /** Reuse the same recipients when either the binding or posting receipt is lost. */
  address: () => Promise<RoomAddress>
  sessionRefs: string[]
  fileRefs: AgentRoomFileRef[]
  attachmentIds: string[]
  optimisticAttachments: AttachmentRef[]
  replyToId?: string
  at: string
}

/**
 * Isolated Agent Chat Room composer owning `draft`, `sessionRefs`, `fileRefs`, `@` / `#` autocomplete, and
 * write-idempotent unknown-outcome retry state — completely decoupled from streaming room text updates.
 */
export const AgentRoomComposer = memo(function AgentRoomComposer({
  composerRef,
  plan,
  deviceId,
  tasks,
  sendKey,
  connectionReported,
  roomId,
  roomWorkspaceId,
  textRouting = false,
  members,
  activeSpeakerCount,
  speakingLocalIds,
  localReplies = '',
  directMentions = false,
  allRoomAgents,
  directRemotes,
  agentSnapshot,
  memberIds,
  workspaceNameById,
  computers,
  fileSearchHarnessId,
  defaultResponder,
  defaultReply,
  roomRules,
  canWrite,
  backdropClear = false,
  optimisticStatus,
  replyTarget,
  questionReply,
  replyBanner,
  onClearReply,
  onOptimisticMessage,
  onDetailUpdated,
  onAgentBound,
  onStopAll,
  onRefresh,
  onReloadRoom,
  onToast,
}: {
  composerRef: Ref<AgentRoomComposerHandle>
  plan?: ((value: ExchangeOrigin) => void) | undefined
  deviceId: string
  tasks: readonly TaskSummary[]
  sendKey: SendKey
  connectionReported: boolean
  roomId: string
  roomWorkspaceId: string | undefined
  textRouting?: boolean
  members: readonly AgentRoomMember[]
  activeSpeakerCount: number
  /** Comma-joined ids of local members answering right now. A string so streaming updates never re-render the composer. */
  speakingLocalIds: string
  /** Stable pairs of local member and message IDs, excluding streamed text. */
  localReplies?: string
  directMentions?: boolean
  allRoomAgents: readonly CustomAgentSummary[]
  directRemotes: readonly DirectRemoteRoomAgent[]
  agentSnapshot: Pick<AppSnapshot, 'customAgents' | 'generalAgent'>
  memberIds: ReadonlySet<string>
  workspaceNameById: ReadonlyMap<string, string>
  computers: readonly ComputerSummary[] | undefined
  fileSearchHarnessId: string
  /** Whose engine attachments are checked against. */
  defaultResponder: CustomAgentSummary | undefined
  /** Who answers a draft that `@`s nobody. */
  defaultReply: RoomDefaultReply
  /** The Host routes such a draft by the room's own setting. Older ones have to be told whom to start. */
  roomRules: boolean
  canWrite: boolean
  backdropClear?: boolean
  optimisticStatus: AgentRoomMessage['status'] | undefined
  replyTarget: AgentRoomMessage | null
  questionReply?: QuestionReply | undefined
  replyBanner: RoomReplyBanner | undefined
  onClearReply: () => void
  onOptimisticMessage: (msg: AgentRoomMessage | null) => void
  onDetailUpdated: (room: AgentRoomDetail) => void
  onAgentBound?: (agent: CustomAgentSummary) => void
  onStopAll: () => void
  onRefresh: () => void
  onReloadRoom: () => void
  onToast: (toast: { text: string; tone: 'ok' | 'error' }) => void
}) {
  const api = useApi()
  const computersBridge = shellComputers()

  // Text typed in this room before it was last left, so switching rooms does not lose it.
  const draftOrigin = storageScope(api)
  const [ordinaryDraft, editOrdinary] = useState(() => roomDraft(draftOrigin, deviceId, roomId))
  // Keep the normal draft, including attachments, out of the answer and out of its receipt.
  const responseKey = questionReply && questionReply.question.id + ':' + questionReply.mode
  const [editing, setEditing] = useState(responseKey)
  const [responseDraft, editResponse] = useState(questionReply?.draft ?? '')
  if (editing !== responseKey) {
    setEditing(responseKey)
    editResponse(questionReply?.draft ?? '')
  }
  const draft = questionReply ? responseDraft : ordinaryDraft
  const setDraft = questionReply ? editResponse : editOrdinary
  const write = useQuestionWrite(roomId, questionReply, canWrite, onDetailUpdated, onRefresh, text => onToast({ text, tone: 'error' }))
  const [steering, setSteering] = useState(false)
  const [sessionRefs, setSessionRefs] = useState<Array<{ id: string; title: string }>>([])
  const [fileRefs, setFileRefs] = useState<AgentRoomFileRef[]>([])
  const [posting, setSending] = useState(false)
  const sending = posting || write.locked
  const [confirming, confirmInterrupt] = useState<string>()
  const [pendingUnknown, setPendingUnknown] = useState<PendingUnknownRoomSend | null>(null)
  const sendingRef = useRef(false)
  // Picks belong only to this draft. After a reload an ambiguous address must be chosen again.
  const [ordinaryPicks, setOrdinaryPicks] = useState(() => new Map<string, string>())
  const [responsePicks, setResponsePicks] = useState(() => new Map<string, string>())
  const picks = questionReply ? responsePicks : ordinaryPicks
  const setPicks = questionReply ? setResponsePicks : setOrdinaryPicks
  const bindingRequestIdsRef = useRef(new Map<string, string>())
  const resolvedBindingsRef = useRef(new Map<string, string>())
  const bindingScopeRef = useRef(api.scope)
  if (bindingScopeRef.current !== api.scope) {
    bindingScopeRef.current = api.scope
    bindingRequestIdsRef.current.clear()
    resolvedBindingsRef.current.clear()
  }
  // Optimistic user bubble is already visible at 0ms; wait 450ms before swapping the send button to a spinner so normal local/cold-start POSTs never strobe.
  const showSpinner = useDelayedFlag(sending, 450)
  const [mentionTrigger, setMentionTrigger] = useState<MentionTrigger | null>(null)
  const [mentionIdx, setMentionIdx] = useState(0)

  const inputRef = useRef<PromptInput | null>(null)
  const suggestListRef = useRef<HTMLDivElement>(null)
  const draftRef = useRef(draft)
  useEffect(() => {
    draftRef.current = draft
  }, [draft])
  useEffect(() => {
    rememberRoomDraft(draftOrigin, deviceId, roomId, ordinaryDraft)
  }, [ordinaryDraft, draftOrigin, deviceId, roomId])
  useEffect(() => {
    setMentionTrigger(null)
    setResponsePicks(new Map())
    confirmInterrupt(undefined)
    if (responseKey) inputRef.current?.focus()
  }, [responseKey])

  const attachmentTarget = useMemo(() => {
    const defaultLocal =
      defaultResponder && !defaultResponder.workComputer ? members.find(m => m.agentId === defaultResponder.id) : undefined
    const chosenMember =
      defaultLocal
      ?? members.find(m => {
        const info = allRoomAgents.find(a => a.id === m.agentId)
        return Boolean(info && !info.workComputer)
      })
    const info = chosenMember ? allRoomAgents.find(a => a.id === chosenMember.agentId) : undefined
    const harnessId = chosenMember?.harnessOverride ?? info?.harnessId ?? fileSearchHarnessId
    const model = chosenMember?.modelOverride ?? info?.model
    return {
      selection: { harnessId, ...(model ? { model } : {}) } as AttachmentSelection,
      sessionId: chosenMember?.sessionId,
      hasLocalMember: Boolean(chosenMember),
    }
  }, [defaultResponder, members, allRoomAgents, fileSearchHarnessId])

  const attachments = useAttachments({
    enabled: !questionReply && canWrite && attachmentTarget.hasLocalMember,
    selection: attachmentTarget.selection,
    ...(attachmentTarget.sessionId ? { sessionId: attachmentTarget.sessionId } : {}),
    trayKey: `room:${roomId}`,
    locked: sending || pendingUnknown !== null,
    connectionReported,
  })

  // Auto-reconcile an uncertain write the instant Host confirms the matching `requestId` in `detail.messages`.
  useEffect(() => {
    if (!pendingUnknown || optimisticStatus !== undefined) return
    if (pendingUnknown.attachmentIds.length) attachments.clear()
    if (pendingUnknown.replyToId) onClearReply()
    setPendingUnknown(null)
  }, [pendingUnknown, optimisticStatus, attachments, onClearReply])

  // Do not carry an address choice or a pending send over to a different room or computer.
  useLasting(() => {
    setPendingUnknown(null)
    setOrdinaryPicks(new Map())
    setResponsePicks(new Map())
  }, [roomId, api.scope])

  const dictationScope = responseKey ? `room:${roomId}:${responseKey}` : `room:${roomId}`
  const showDictation = canWrite
  const dictation = useComposerDictation(inputRef, dictationScope, showDictation && !sending && !attachments.preparing)
  const dictating = dictation.phase !== undefined
  const dictationPreview = dictation.preview(draft)

  const applyDraftEdit = useCallback(
    (nextText: string, nextCaret: number) => {
      setDraft(nextText)
      if (inputRef.current) {
        inputRef.current.edit(nextText, { start: nextCaret, end: nextCaret })
        inputRef.current.focus()
      }
    },
    [setDraft],
  )

  const consumeIncomingSessionRef = useCallback(() => {
    if (responseKey) return
    const incoming = takeRoomSessionRef(roomId)
    if (!incoming) return
    const label = (incoming.title || incoming.id).replace(/\s+/gu, '-').slice(0, 24)
    setSessionRefs(prev => (prev.some(item => item.id === incoming.id) ? prev : [...prev, { id: incoming.id, title: label }]))
    const current = inputRef.current?.value ?? draftRef.current
    const token = `@#${label} `
    if (!current.includes(token)) {
      applyDraftEdit(`${token}${current}`, token.length)
    } else {
      requestAnimationFrame(() => inputRef.current?.focus())
    }
  }, [roomId, applyDraftEdit, responseKey])

  useEffect(() => {
    consumeIncomingSessionRef()
    return subscribeRoomSessionRef(roomId, consumeIncomingSessionRef)
  }, [roomId, consumeIncomingSessionRef])

  const hasReferences = !!(sessionRefs.length || fileRefs.length || attachments.items.length)
  useImperativeHandle(
    composerRef,
    () => ({
      replyState() {
        return {
          text: inputRef.current?.value ?? draftRef.current,
          hasReferences,
          locked: !!(sendingRef.current || pendingUnknown || steering || dictating || write.locked || attachments.preparing),
        }
      },
      clearIfUnchanged(text: string) {
        if ((inputRef.current?.value ?? draftRef.current) === text) applyDraftEdit('', 0)
      },
      insertStarterMention(agentName: string) {
        if (write.locked) return
        const token = `@${agentName} `
        const current = inputRef.current?.value ?? draftRef.current
        const next = current.startsWith(token) ? current : `${token}${current}`
        applyDraftEdit(next, token.length)
      },
      setDraftText(text: string, append = false) {
        if (write.locked) return
        const current = inputRef.current?.value ?? draftRef.current
        const next = append ? joinDraft(current, text) : text
        applyDraftEdit(next, next.length)
      },
      focus() {
        inputRef.current?.focus()
      },
    }),
    [applyDraftEdit, pendingUnknown, steering, dictating, write.locked, attachments.preparing, hasReferences],
  )

  const deliverableDirectRemotes = useMemo(() => directRemotes.filter(item => item.deliverable), [directRemotes])
  const knownMentionNames = useMemo(
    () => [...allRoomAgents.map(agent => agent.name), ...directRemotes.flatMap(item => [item.agent.name, item.computerName])],
    [allRoomAgents, directRemotes],
  )
  const knownMentionNamesRef = useRef(knownMentionNames)
  knownMentionNamesRef.current = knownMentionNames

  const composerCatalogue = useMemo<PromptCatalogue>(
    () => ({
      members: [
        ...allRoomAgents
          .filter(agent => isPickedRecipient(agent.name, agent.id, picks))
          .map(agent => ({
            token: `@${agent.name}`,
            name: agent.name,
            title: agent.description || agent.name,
            media: <AgentAvatar avatar={agent.avatar} size={18} bare />,
          })),
        ...deliverableDirectRemotes
          .filter(item => isPickedRecipient(item.agent.name, item.key, picks))
          .map(item => ({
            token: `@${item.agent.name}`,
            name: item.agent.name,
            title: `${item.agent.name} · ${item.computerName}`,
            media: <RemoteAgentAvatar agent={item.agent} size={18} state="idle" />,
          })),
        ...(responseKey ? [] : sessionRefs).map(ref => ({
          token: `@#${ref.title}`,
          name: ref.title,
          title: ref.title,
          media: <Icon icon={Hash} size={14} />,
        })),
      ],
    }),
    [allRoomAgents, deliverableDirectRemotes, sessionRefs, picks, responseKey],
  )

  const fileSearchContext = useMemo<FileContext | undefined>(
    () =>
      !responseKey && roomWorkspaceId && mentionTrigger?.kind === 'agent'
        ? { kind: 'workspace', workspaceId: roomWorkspaceId, harnessId: fileSearchHarnessId }
        : undefined,
    [responseKey, roomWorkspaceId, mentionTrigger?.kind, fileSearchHarnessId],
  )
  const fileSearch = useMentionFileSearch(fileSearchContext, mentionTrigger?.kind === 'agent' ? mentionTrigger.query : '')

  const suggestEntries = useMemo<SuggestEntry[]>(() => {
    if (!mentionTrigger) return []
    if (responseKey)
      return mentionTrigger.kind === 'agent'
        ? filterMentionAgents(
            mentionTrigger.query,
            allRoomAgents.filter(a => memberIds.has(a.id) && !a.workComputer && a.available),
            memberIds,
            computers,
          ).map(item => ({ kind: 'agent', agent: item.agent, inRoom: true }))
        : []
    if (mentionTrigger.kind === 'session') {
      return filterMentionSessions(mentionTrigger.query, tasks, roomWorkspaceId).map(task => ({ kind: 'session', task }))
    }
    const agentItems: SuggestEntry[] = filterMentionAgents(mentionTrigger.query, allRoomAgents, memberIds, computers).map(item => ({
      kind: 'agent',
      agent: item.agent,
      inRoom: item.inRoom,
    }))
    const directRemoteItems: SuggestEntry[] = filterMentionDirectRemotes(mentionTrigger.query, directRemotes).map(remote => ({
      kind: 'direct-remote',
      remote,
    }))
    const fileItems: SuggestEntry[] = roomWorkspaceId
      ? fileSearch.files.slice(0, 6).map(f => ({ kind: 'file', ref: { root: f.root, path: f.path }, name: f.name }))
      : []
    return [...agentItems, ...directRemoteItems, ...fileItems]
  }, [responseKey, mentionTrigger, allRoomAgents, directRemotes, memberIds, computers, tasks, roomWorkspaceId, fileSearch.files])

  const unavailableDirectRemotes = useMemo(
    () => (!responseKey && mentionTrigger?.kind === 'agent' ? filterMentionUnavailableRemotes(mentionTrigger.query, directRemotes) : []),
    [responseKey, mentionTrigger, directRemotes],
  )

  const mentionCount = suggestEntries.length
  const showSuggestPopover = Boolean(
    mentionTrigger && (mentionCount > 0 || unavailableDirectRemotes.length > 0 || (!responseKey && mentionTrigger.kind === 'session')),
  )

  useEffect(() => {
    if (!showSuggestPopover || mentionCount === 0) return
    const active = suggestListRef.current?.querySelector<HTMLElement>('[aria-selected="true"]')
    active?.scrollIntoView({ block: 'nearest' })
  }, [mentionIdx, showSuggestPopover, mentionCount])

  const handleDraftChange = useCallback(
    (value: string, caret: number | null) => {
      setDraft(value)
      setPicks(previous => {
        if (!previous.size) return previous
        const lower = value.toLowerCase()
        const kept = [...previous].filter(([word]) => lower.includes('@' + word))
        return kept.length === previous.size ? previous : new Map(kept)
      })
      if (!responseKey) setFileRefs(prev => (prev.length ? prev.filter(ref => value.includes(mentionMarker(ref))) : prev))
      if (!responseKey) setSessionRefs(prev => (prev.length ? prev.filter(ref => value.includes(`@#${ref.title}`)) : prev))
      const trigger = caret !== null ? detectMentionTrigger(value, caret, knownMentionNamesRef.current) : null
      setMentionTrigger(trigger)
      setMentionIdx(0)
    },
    [setDraft, setPicks, responseKey],
  )

  const handleCaretChange = useCallback((caret: number | null, value: string) => {
    const trigger = caret !== null ? detectMentionTrigger(value, caret, knownMentionNamesRef.current) : null
    setMentionTrigger(trigger)
    setMentionIdx(0)
  }, [])

  const pickMention = (index: number) => {
    if (!mentionTrigger) return
    const entry = suggestEntries[index]
    if (!entry) return
    if (entry.kind === 'agent') {
      setPicks(previous => new Map(previous).set(entry.agent.name.trim().toLowerCase(), entry.agent.id))
      const next = insertMentionToken(draft, mentionTrigger.start, mentionTrigger.end, `@${entry.agent.name}`)
      setMentionTrigger(null)
      applyDraftEdit(next.text, next.caret)
      return
    }
    if (entry.kind === 'direct-remote') {
      setPicks(previous => new Map(previous).set(entry.remote.agent.name.trim().toLowerCase(), entry.remote.key))
      const next = insertMentionToken(draft, mentionTrigger.start, mentionTrigger.end, `@${entry.remote.agent.name}`)
      setMentionTrigger(null)
      applyDraftEdit(next.text, next.caret)
      return
    }
    if (entry.kind === 'file') {
      const marker = mentionMarker(entry.ref)
      const next = insertMentionToken(draft, mentionTrigger.start, mentionTrigger.end, marker)
      setMentionTrigger(null)
      setFileRefs(prev => (prev.some(r => r.root === entry.ref.root && r.path === entry.ref.path) ? prev : [...prev, entry.ref]))
      applyDraftEdit(next.text, next.caret)
      return
    }
    const label = (entry.task.title || entry.task.id).replace(/\s+/gu, '-').slice(0, 24)
    const next = insertMentionToken(draft, mentionTrigger.start, mentionTrigger.end, `@#${label}`)
    setMentionTrigger(null)
    setSessionRefs(prev => (prev.some(item => item.id === entry.task.id) ? prev : [...prev, { id: entry.task.id, title: label }]))
    applyDraftEdit(next.text, next.caret)
  }

  const removeSessionRef = (ref: { id: string; title: string }) => {
    setSessionRefs(prev => prev.filter(item => item.id !== ref.id))
    const current = inputRef.current?.value ?? draft
    const next = current.replace(`@#${ref.title} `, '').replace(`@#${ref.title}`, '')
    if (next !== current) {
      applyDraftEdit(next, Math.min(inputRef.current?.selectionStart ?? next.length, next.length))
    }
  }

  const triggerAtButton = () => {
    if (mentionTrigger?.kind === 'agent' && mentionTrigger.query === '') {
      const next = `${draft.slice(0, mentionTrigger.start)}${draft.slice(mentionTrigger.end)}`.replace(/\s+$/u, '')
      setMentionTrigger(null)
      applyDraftEdit(next, Math.min(mentionTrigger.start, next.length))
      return
    }
    const el = inputRef.current
    const pos = el ? el.selectionStart : draft.length
    const prefix = pos > 0 && !/\s/u.test(draft[pos - 1]!) ? ' @' : '@'
    const next = `${draft.slice(0, pos)}${prefix}${draft.slice(pos)}`
    const nextCaret = pos + prefix.length
    applyDraftEdit(next, nextCaret)
    setMentionTrigger({ kind: 'agent', query: '', start: nextCaret - 1, end: nextCaret })
    setMentionIdx(0)
  }

  const triggerHashButton = () => {
    if (mentionTrigger?.kind === 'session' && mentionTrigger.query === '') {
      const next = `${draft.slice(0, mentionTrigger.start)}${draft.slice(mentionTrigger.end)}`.replace(/\s+$/u, '')
      setMentionTrigger(null)
      applyDraftEdit(next, Math.min(mentionTrigger.start, next.length))
      return
    }
    const el = inputRef.current
    const pos = el ? el.selectionStart : draft.length
    const prefix = pos > 0 && !/\s/u.test(draft[pos - 1]!) ? ' #' : '#'
    const next = `${draft.slice(0, pos)}${prefix}${draft.slice(pos)}`
    const nextCaret = pos + prefix.length
    applyDraftEdit(next, nextCaret)
    setMentionTrigger({ kind: 'session', query: '', start: nextCaret - 1, end: nextCaret })
    setMentionIdx(0)
  }

  const hasContent = Boolean(draft.trim() || (!questionReply && attachments.items.length > 0))
  const recipients = useMemo(() => roomRecipients(draft, directRemotes, picks, allRoomAgents), [draft, directRemotes, picks, allRoomAgents])
  const plainText = textRouting && !sessionRefs.length && !fileRefs.length && !attachments.items.length && !replyTarget
  // Attachments, a quote or a reference never change who answers a draft that `@`s nobody.
  const unaddressed = !recipients.mentions.length && !recipients.ambiguous
  const addressPreview = useMemo<RoomAddress | undefined>(
    () =>
      unaddressed
        ? roomDefaultAddress(defaultReply.ids, roomRules)
        : plainText
          ? roomTextAddress(recipients, roomWorkspaceId, members, allRoomAgents, directMentions, speakingLocalIds)
          : undefined,
    [
      unaddressed,
      defaultReply,
      roomRules,
      plainText,
      recipients,
      roomWorkspaceId,
      members,
      allRoomAgents,
      directMentions,
      speakingLocalIds,
    ],
  )
  const preview = addressPreview?.expectedMentions ?? addressPreview?.plan
  const waitForMentions = (addressPreview?.expectedMentions?.responders.length ?? 0) > 1
  const busyPlan = !waitForMentions && preview?.responders.some(id => speakingLocalIds.split(',').includes(id))
  const startsRemote =
    recipients.directs.length > 0
    || (unaddressed ? defaultReply.ids : recipients.targets).some(id => allRoomAgents.find(agent => agent.id === id)?.workComputer)
  const response = questionReply && questionAddress(questionReply, recipients, allRoomAgents, draft, speakingLocalIds)
  const addressProblem = response
    ? response.problem
    : recipients.ambiguous
      ? ROOM_COPY.ambiguousAddress(recipients.ambiguous)
      : recipients.unknown && (plan || textRouting)
        ? ROOM_COPY.unknownAddress(recipients.unknown)
        : busyPlan
          ? ROOM_COPY.busyRelay
          : attachments.items.length && startsRemote
            ? ROOM_COPY.remoteNoFiles
            : undefined
  const sendable =
    !pendingUnknown && !addressProblem && canWrite && !sending && !steering && !dictating && !attachments.preparing && hasContent

  // A single addressee can be interrupted. In a group, busy members get their own turn later.
  const responder = useMemo(() => {
    if (responseKey || !canWrite || !members.length || !hasContent) return null
    if (addressProblem || recipients.directs.length) return null
    const nameOf = (id: string) => {
      const person = allRoomAgents.find(agent => agent.id === id)
      return person ? roomMemberLabel(person, allRoomAgents) : id
    }
    const targets = unaddressed ? defaultReply.ids : recipients.targets
    if (!targets.length && !unaddressed) return null
    const speaking = new Set(speakingLocalIds ? speakingLocalIds.split(',') : [])
    const busy = targets.filter(id => speaking.has(id))
    const waits = (unaddressed && roomRules) || waitForMentions
    const interrupted = waits ? [] : busy
    const names = targets.map(nameOf)
    const line = unaddressed
      ? defaultReply.line
      : waitForMentions && busy.length
        ? ROOM_COPY.addressed(names)
        : names.length > 1
          ? ROOM_COPY.responderParallel(names)
          : ROOM_COPY.responderOne(names[0]!)
    // Adding to a running turn without restarting it only works for one member, with text alone.
    const steerSessionId =
      busy.length === 1 && targets.length === 1 ? members.find(member => member.agentId === busy[0])?.sessionId : undefined
    return {
      line,
      interrupted,
      targets,
      interrupts: interrupted.length ? ROOM_COPY.responderInterrupts(interrupted.map(nameOf)) : undefined,
      waits: waits && busy.length ? ROOM_COPY.responderWaits(busy.map(nameOf)) : undefined,
      steer: steerSessionId ? { sessionId: steerSessionId, name: nameOf(busy[0]!) } : undefined,
    }
  }, [
    responseKey,
    canWrite,
    members,
    hasContent,
    recipients,
    addressProblem,
    allRoomAgents,
    unaddressed,
    defaultReply,
    roomRules,
    waitForMentions,
    speakingLocalIds,
  ])
  const canSteer = Boolean(responder?.steer) && sendable && attachments.items.length === 0 && sessionRefs.length === 0 && !replyTarget

  /** Sends the draft into the running member's own turn, so what it has done so far is kept. */
  const steerRunningMember = async () => {
    const target = responder?.steer
    const clean = draft.trim()
    if (!target || !clean || !canSteer || sendingRef.current) return
    // Held like a send: a second press or Enter while this is on its way must not steer twice, or post the same text
    // as a message and interrupt the member this was meant to spare.
    sendingRef.current = true
    setSteering(true)
    try {
      await steerAgentRoomSession(api, roomId, target.sessionId, clean)
      setDraft('')
      setPicks(new Map())
      setFileRefs([])
      setMentionTrigger(null)
      onToast({ text: ROOM_COPY.steerSent, tone: 'ok' })
      onRefresh()
    } catch (cause) {
      onToast({ text: errorMessage(cause), tone: 'error' })
    } finally {
      sendingRef.current = false
      setSteering(false)
    }
  }

  const interruptMessageIds =
    plan && !preview && !addressPreview?.expectedResponders
      ? localReplies.split(',').flatMap(pair => {
          const [id, messageId] = pair.split(':')
          return id && messageId && responder?.interrupted.includes(id) ? [messageId] : []
        })
      : undefined
  const confirmationKey = JSON.stringify([responder?.targets, interruptMessageIds, replyTarget?.id, draft])
  const submitMessage = async (event?: FormEvent, confirmed = false) => {
    event?.preventDefault()
    if (!canWrite || sendingRef.current || dictating || addressProblem || pendingUnknown) return
    if (response) {
      if (sendable && response.plan) await write.send(draft, response.plan)
      return
    }
    if (plan && responder?.interrupts && !confirmed) {
      confirmInterrupt(confirmationKey)
      return
    }
    if (confirmed && confirmationKey !== confirming) return
    const clean = draft.trim()
    if (!clean && attachments.items.length === 0) return

    let attachmentIds: string[] = []
    if (attachments.items.length > 0) {
      const immediate = attachments.readyIds()
      const resolved = immediate === 'wait' ? await attachments.wait() : immediate
      if (!resolved) return
      attachmentIds = resolved
    }

    const optimisticAttachments: AttachmentRef[] = attachmentIds.length
      ? (() => {
          const cached = peekLocalAttachmentRefs(api, attachmentIds)
          if (cached.length === attachmentIds.length) return cached
          const byId = new Map(attachments.items.flatMap(item => (item.ref ? [[item.ref.id, item.ref] as const] : [])))
          return attachmentIds.flatMap(id => {
            const ref = byId.get(id)
            return ref ? [ref] : []
          })
        })()
      : []

    const mentionedDirects = recipients.directs
    const requestId = newRequestId()
    const savedSessionRefs = sessionRefs
    const refs = savedSessionRefs.map(r => r.id)
    const activeFiles = fileRefs.filter(ref => clean.includes(mentionMarker(ref)))
    const replyToId = replyTarget?.id
    const sentAt = new Date().toISOString()
    sendingRef.current = true
    setSending(true)
    setPendingUnknown(null)
    setDraft('')
    setSessionRefs([])
    setFileRefs([])
    setPicks(new Map())
    setMentionTrigger(null)
    const optimisticBase: AgentRoomMessage = {
      id: `pending_${requestId}`,
      at: sentAt,
      author: { kind: 'person', deviceId },
      letter: 'chat',
      text: clean,
      ...(refs.length ? { sessionRefs: refs } : {}),
      ...(activeFiles.length ? { fileRefs: activeFiles } : {}),
      ...(optimisticAttachments.length ? { attachments: optimisticAttachments } : {}),
      ...(replyToId ? { replyToId } : {}),
      status: 'sending',
      requestId,
    }
    onOptimisticMessage(optimisticBase)

    // Scope the choice to this send. Resolving again by display name during a retry could pick a different Agent.
    let bound: RoomAddress | undefined = addressPreview
    const address = async (): Promise<RoomAddress> => {
      if (bound) return bound
      // Older Hosts can otherwise drop later addressees when they see handoff language.
      const pinTargets = recipients.pinned || (!directMentions && recipients.targets.length > 1)
      if (mentionedDirects.length > 0 || pinTargets) {
        const boundIds = await Promise.all(
          mentionedDirects.map(async target => {
            const reqKey = api.scope + target.key
            let bindReqId = bindingRequestIdsRef.current.get(reqKey)
            if (!bindReqId) {
              bindReqId = newRequestId()
              bindingRequestIdsRef.current.set(reqKey, bindReqId)
            }
            const boundId = await ensureWorkComputerAgent(api, agentSnapshot, target, {
              requestId: bindReqId,
              resolvedCache: resolvedBindingsRef.current,
            })
            onAgentBound?.(boundAgentSummary(target, boundId))
            return { target, id: boundId }
          }),
        )
        if (pinTargets) {
          const ids = new Map(boundIds.map(({ target, id }) => [target.key, id]))
          const targets = [...new Set(recipients.targets.map(id => ids.get(id) ?? id))]
          bound = targets.length === 1 ? { targetAgentId: targets[0] } : { targetAgentIds: targets }
        }
      }
      return (bound ??= {})
    }
    try {
      const targets = await address()
      const result = await postAgentRoomMessage(api, roomId, {
        requestId,
        ...(interruptMessageIds ? { interruptMessageIds } : {}),
        text: clean,
        ...targets,
        ...(refs.length ? { sessionRefs: refs } : {}),
        ...(activeFiles.length ? { fileRefs: activeFiles } : {}),
        ...(attachmentIds.length ? { attachmentIds } : {}),
        ...(replyToId ? { replyToId } : {}),
      })
      if (attachmentIds.length) attachments.clear()
      if (replyToId) onClearReply()
      onDetailUpdated(result.room)
      onOptimisticMessage(null)
      onRefresh()
      if (result.remoteDispatches?.length && computersBridge?.dispatchRoomTurns) {
        const dispatchRes = await computersBridge.dispatchRoomTurns(
          roomId,
          result.remoteDispatches.map(entry => entry.messageId),
        )
        if (!dispatchRes.ok && dispatchRes.error === 'gesture-required') {
          void computersBridge.syncRoomTurns?.().catch(() => {})
        } else if (!dispatchRes.ok && dispatchRes.error !== 'cancelled' && dispatchRes.message) {
          onToast({ text: dispatchRes.message, tone: 'error' })
        }
        onRefresh()
      }
    } catch (cause) {
      if (isUncertain(cause)) {
        // AGENTS.md invariant: keep unknown-outcome writes with their original `requestId` so retries are idempotent
        // and never duplicate text back into the composer when Host may already have accepted the turn.
        setPendingUnknown({
          requestId,
          ...(interruptMessageIds ? { interruptMessageIds } : {}),
          text: clean,
          address,
          sessionRefs: refs,
          fileRefs: activeFiles,
          attachmentIds,
          optimisticAttachments,
          ...(replyToId ? { replyToId } : {}),
          at: sentAt,
        })
        onOptimisticMessage({ ...optimisticBase, status: 'unknown' })
      } else {
        onOptimisticMessage(null)
        // Keep text inserted from a card while the previous send was in flight.
        setDraft(current => joinDraft(clean, current))
        setSessionRefs(savedSessionRefs)
        setFileRefs(activeFiles)
        setPicks(current => new Map([...picks, ...current]))
        onToast({ text: errorMessage(cause), tone: 'error' })
      }
    } finally {
      sendingRef.current = false
      setSending(false)
    }
  }

  const retryPendingUnknown = async () => {
    if (!pendingUnknown || sendingRef.current || !canWrite) return
    const payload = pendingUnknown
    sendingRef.current = true
    setSending(true)
    const optimisticBase: AgentRoomMessage = {
      id: `pending_${payload.requestId}`,
      at: payload.at,
      author: { kind: 'person', deviceId },
      letter: 'chat',
      text: payload.text,
      ...(payload.sessionRefs.length ? { sessionRefs: payload.sessionRefs } : {}),
      ...(payload.fileRefs.length ? { fileRefs: payload.fileRefs } : {}),
      ...(payload.optimisticAttachments.length ? { attachments: payload.optimisticAttachments } : {}),
      ...(payload.replyToId ? { replyToId: payload.replyToId } : {}),
      status: 'sending',
      requestId: payload.requestId,
    }
    onOptimisticMessage(optimisticBase)
    try {
      const targets = await payload.address()
      const result = await postAgentRoomMessage(api, roomId, {
        requestId: payload.requestId,
        ...(payload.interruptMessageIds ? { interruptMessageIds: payload.interruptMessageIds } : {}),
        text: payload.text,
        ...targets,
        ...(payload.sessionRefs.length ? { sessionRefs: payload.sessionRefs } : {}),
        ...(payload.fileRefs.length ? { fileRefs: payload.fileRefs } : {}),
        ...(payload.attachmentIds.length ? { attachmentIds: payload.attachmentIds } : {}),
        ...(payload.replyToId ? { replyToId: payload.replyToId } : {}),
      })
      if (payload.attachmentIds.length) attachments.clear()
      if (payload.replyToId) onClearReply()
      setPendingUnknown(null)
      onDetailUpdated(result.room)
      onOptimisticMessage(null)
      onRefresh()
      if (result.remoteDispatches?.length && computersBridge?.dispatchRoomTurns) {
        const dispatchRes = await computersBridge.dispatchRoomTurns(
          roomId,
          result.remoteDispatches.map(entry => entry.messageId),
        )
        if (!dispatchRes.ok && dispatchRes.error === 'gesture-required') {
          void computersBridge.syncRoomTurns?.().catch(() => {})
        } else if (!dispatchRes.ok && dispatchRes.error !== 'cancelled' && dispatchRes.message) {
          onToast({ text: dispatchRes.message, tone: 'error' })
        }
        onRefresh()
      }
    } catch (cause) {
      // A later rejection cannot settle a write whose first receipt never arrived.
      onOptimisticMessage({ ...optimisticBase, status: 'unknown' })
      if (!isUncertain(cause)) onToast({ text: errorMessage(cause), tone: 'error' })
    } finally {
      sendingRef.current = false
      setSending(false)
    }
  }

  const discardPendingUnknown = () => {
    if (pendingUnknown?.replyToId) onClearReply()
    setPendingUnknown(null)
    onOptimisticMessage(null)
  }

  const syncPendingUnknown = () => {
    onRefresh()
    onReloadRoom()
  }

  const onComposerKeyDown = (event: globalThis.KeyboardEvent): boolean => {
    if (event.isComposing || inputRef.current?.composing) return false
    if (showSuggestPopover) {
      if (event.key === 'Escape') {
        event.preventDefault()
        setMentionTrigger(null)
        return true
      }
      if (mentionCount > 0) {
        if (event.key === 'ArrowDown') {
          event.preventDefault()
          setMentionIdx(i => (i + 1) % mentionCount)
          return true
        }
        if (event.key === 'ArrowUp') {
          event.preventDefault()
          setMentionIdx(i => (i - 1 + mentionCount) % mentionCount)
          return true
        }
        if (event.key === 'Enter' || event.key === 'Tab') {
          event.preventDefault()
          pickMention(mentionIdx)
          return true
        }
      }
    }
    if (questionReply && event.key === 'Escape' && !sending) {
      event.preventDefault()
      questionReply.change(draft, 'cancel')
      return true
    }
    const sendOnEnter = sendKey === 'mod-enter' ? (event.metaKey || event.ctrlKey) && !event.altKey : !event.shiftKey
    if (event.key === 'Enter' && sendOnEnter) {
      event.preventDefault()
      void submitMessage()
      return true
    }
    return false
  }

  // Offered beside the line that says who will answer, so an empty input has nothing standing above it.
  const chooseResponders = plan
    && canWrite
    && draft.trim()
    && !dictating
    && !sessionRefs.length
    && !fileRefs.length
    && !attachments.items.length
    && !replyTarget
    && !pendingUnknown && (
      <button
        type="button"
        className="collab-select agent-room-responder-pick"
        disabled={sending || steering}
        onClick={() => plan({ kind: 'discuss', draft })}>
        {EXCHANGE_COPY.plan}
      </button>
    )

  const placeholderText =
    questionReply && replyBanner
      ? questionReply.mode === 'answer'
        ? QUESTION_COPY.answer(replyBanner.speaker)
        : QUESTION_COPY.clarify(replyBanner.speaker)
      : !members.length
        ? ROOM_COPY.composerNoMembers
        : activeSpeakerCount > 0
          ? ROOM_COPY.composerInterrupt
          : !defaultReply.ids.length
            ? ROOM_COPY.mentionHint
            : defaultReply.ids.length === 1
              ? ROOM_COPY.composerTo(defaultReply.names[0]!)
              : ROOM_COPY.composerAll

  return (
    <footer className="agent-room-composer-wrap" data-backdrop-clear={backdropClear ? '' : undefined}>
      {confirming && canWrite && (
        <Dialog
          open
          title={ROOM_COPY.interruptTitle}
          onClose={() => confirmInterrupt(undefined)}
          footer={
            <>
              <Button variant="ghost" onClick={() => confirmInterrupt(undefined)}>
                {ROOM_COPY.waitInstead}
              </Button>
              {canSteer && (
                <Button
                  variant="outline"
                  disabled={confirming !== confirmationKey}
                  onClick={() => {
                    confirmInterrupt(undefined)
                    void steerRunningMember()
                  }}>
                  {ROOM_COPY.steerInstead}
                </Button>
              )}
              <Button
                variant="primary"
                disabled={!sendable || confirming !== confirmationKey || !responder?.interrupts}
                onClick={() => {
                  confirmInterrupt(undefined)
                  void submitMessage(undefined, true)
                }}>
                {ROOM_COPY.interruptSend}
              </Button>
            </>
          }>
          <div className="collab-stack">
            <p>
              {confirming !== confirmationKey || !responder?.interrupts ? (
                ROOM_COPY.interruptedChanged
              ) : (
                <VisibleText text={responder.interrupts} />
              )}
            </p>
            <blockquote className="collab-quote">
              <VisibleText text={draft} />
            </blockquote>
          </div>
        </Dialog>
      )}
      <div className="composer-stack agent-room-composer-inner">
        {showSuggestPopover && (
          <div ref={suggestListRef} className="agent-room-suggest" role="listbox" aria-label={ROOM_COPY.mentionPick}>
            {mentionCount === 0 && mentionTrigger?.kind === 'session' ? (
              <div className="agent-room-suggest-empty">
                <Icon icon={Hash} size={14} />
                <span>
                  {mentionTrigger.query.trim() ? ROOM_COPY.noMatchingSessions(mentionTrigger.query.trim()) : ROOM_COPY.noAvailableSessions}
                </span>
              </div>
            ) : (
              <>
                {suggestEntries.map((entry, idx) => {
                  const prev = idx > 0 ? suggestEntries[idx - 1] : undefined
                  const showRemoteHeading = entry.kind === 'direct-remote' && prev?.kind === 'agent' && !prev.agent.workComputer
                  const showFileHeading =
                    entry.kind === 'file'
                    && prev?.kind !== 'file'
                    && suggestEntries.some(e => e.kind === 'agent' || e.kind === 'direct-remote')
                  return (
                    <div
                      key={
                        entry.kind === 'agent'
                          ? entry.agent.id
                          : entry.kind === 'direct-remote'
                            ? entry.remote.key
                            : entry.kind === 'file'
                              ? `${entry.ref.root}:${entry.ref.path}`
                              : entry.task.id
                      }>
                      {showRemoteHeading && <div className="agent-room-suggest-group">{ROOM_COPY.remoteGroup}</div>}
                      {showFileHeading && <div className="agent-room-suggest-group">{ROOM_COPY.filesGroup}</div>}
                      {entry.kind === 'agent' ? (
                        <button
                          type="button"
                          role="option"
                          aria-selected={idx === mentionIdx}
                          className="agent-room-suggest-item"
                          data-hue={entry.agent.avatar.hue}
                          onMouseEnter={() => setMentionIdx(idx)}
                          onMouseDown={e => {
                            e.preventDefault()
                            pickMention(idx)
                          }}>
                          <AgentAvatar avatar={entry.agent.avatar} size={20} />
                          <span className="agent-room-suggest-name">
                            <VisibleText text={roomMemberLabel(entry.agent, allRoomAgents)} />
                          </span>
                          {entry.agent.workComputer && (
                            <RoomRemoteBadge badge={computerBadgeOf(entry.agent.workComputer.hostId, computers)!} />
                          )}
                          {!entry.inRoom && <span className="agent-room-suggest-meta">{ROOM_COPY.autoInviteTag}</span>}
                        </button>
                      ) : entry.kind === 'direct-remote' ? (
                        <button
                          type="button"
                          role="option"
                          aria-selected={idx === mentionIdx}
                          className="agent-room-suggest-item"
                          data-hue={entry.remote.agent.avatar?.hue ?? 'slate'}
                          data-remote-suggest={`${entry.remote.hostId}:${entry.remote.agent.id}`}
                          onMouseEnter={() => setMentionIdx(idx)}
                          onMouseDown={e => {
                            e.preventDefault()
                            pickMention(idx)
                          }}>
                          <RemoteAgentAvatar agent={entry.remote.agent} size={20} state="idle" />
                          <span className="agent-room-suggest-name">
                            <VisibleText text={entry.remote.agent.name} />
                          </span>
                          {computerBadgeOf(entry.remote.hostId, computers) && (
                            <RoomRemoteBadge badge={computerBadgeOf(entry.remote.hostId, computers)!} />
                          )}
                          <span className="agent-room-suggest-meta">{ROOM_COPY.autoInviteTag}</span>
                        </button>
                      ) : entry.kind === 'file' ? (
                        <button
                          type="button"
                          role="option"
                          aria-selected={idx === mentionIdx}
                          className="agent-room-suggest-item"
                          onMouseEnter={() => setMentionIdx(idx)}
                          onMouseDown={e => {
                            e.preventDefault()
                            pickMention(idx)
                          }}>
                          <Icon icon={FileText} size={14} />
                          <span className="agent-room-suggest-name">
                            <VisibleText text={entry.name} />
                          </span>
                          <span className="agent-room-suggest-meta">{entry.ref.path}</span>
                        </button>
                      ) : (
                        (() => {
                          const s = sessionToneOf(entry.task)
                          const proj = entry.task.workspaceId ? workspaceNameById.get(entry.task.workspaceId) : undefined
                          const branch = entry.task.worktree?.branch ?? entry.task.branch
                          return (
                            <button
                              type="button"
                              role="option"
                              aria-selected={idx === mentionIdx}
                              className="agent-room-suggest-item"
                              onMouseEnter={() => setMentionIdx(idx)}
                              onMouseDown={e => {
                                e.preventDefault()
                                pickMention(idx)
                              }}>
                              <span className="agent-room-session-dot" data-tone={s.tone} aria-hidden="true" />
                              <span className="agent-room-suggest-name">
                                <VisibleText text={entry.task.title || entry.task.id} />
                              </span>
                              <span className="agent-room-suggest-meta">{[proj, branch, s.label].filter(Boolean).join(' · ')}</span>
                            </button>
                          )
                        })()
                      )}
                    </div>
                  )
                })}
                {unavailableDirectRemotes.length > 0 && (
                  <>
                    {!suggestEntries.some(e => e.kind === 'direct-remote') && (
                      <div className="agent-room-suggest-group">{ROOM_COPY.remoteGroup}</div>
                    )}
                    {unavailableDirectRemotes.map(item => (
                      <div
                        key={item.key}
                        className="agent-room-suggest-item agent-room-suggest-disabled"
                        aria-disabled="true"
                        title={item.reason}>
                        <RemoteAgentAvatar agent={item.agent} size={20} state="resting" />
                        <span className="agent-room-suggest-name">
                          <VisibleText text={item.agent.name} />
                        </span>
                        {computerBadgeOf(item.hostId, computers) && <RoomRemoteBadge badge={computerBadgeOf(item.hostId, computers)!} />}
                        {item.reason && <span className="agent-room-suggest-meta">{item.reason}</span>}
                      </div>
                    ))}
                  </>
                )}
              </>
            )}
          </div>
        )}

        {pendingUnknown && (
          <InlineNotice
            tone="warn"
            title={ROOM_COPY.unknownSendTitle}
            action={
              <div className="agent-room-unknown-actions">
                <Button size="xs" variant="outline" disabled={sending} onClick={syncPendingUnknown}>
                  {ROOM_COPY.unknownSendSync}
                </Button>
                <Button size="xs" variant="primary" disabled={!canWrite || sending} onClick={() => void retryPendingUnknown()}>
                  {ROOM_COPY.unknownSendRetry}
                </Button>
                <Button size="xs" variant="ghost" disabled={sending} onClick={discardPendingUnknown}>
                  {ROOM_COPY.unknownSendDiscard}
                </Button>
              </div>
            }>
            {ROOM_COPY.unknownSendHint}
          </InlineNotice>
        )}

        {write.notice}
        {questionReply && !write.notice && (
          <div className="agent-room-responder-hint" data-answer="" aria-live="polite">
            <span className="agent-room-responder-line">
              <VisibleText text={response?.line ?? response?.problem ?? ''} />
              {response?.waits && (
                <>
                  {' '}
                  · <VisibleText text={response.waits} />
                </>
              )}
            </span>
            <div className="collab-actions">
              <Button
                variant="ghost"
                size="xs"
                disabled={sending || dictating || !questionReply.valid}
                onClick={() => questionReply.change(draft, questionReply.mode === 'answer' ? 'clarify' : 'answer')}>
                {questionReply.mode === 'answer' ? EXCHANGE_COPY.clarify : QUESTION_COPY.reply}
              </Button>
              <QuestionMenu
                disabled={sending || dictating || !questionReply.valid}
                recordDraft={questionReply.recordDraft}
                record={() => questionReply.change(draft, 'record')}
                quote={() => {
                  if (hasReferences || ordinaryDraft.trim() || questionReply.hasOrdinaryQuote) {
                    onToast({ text: QUESTION_COPY.occupied, tone: 'error' })
                    return
                  }
                  if (looksSecret(draft)) {
                    onToast({ text: QUESTION_COPY.restricted, tone: 'error' })
                    return
                  }
                  editOrdinary(draft)
                  setOrdinaryPicks(picks)
                  questionReply.change('', 'quote')
                }}
              />
            </div>
          </div>
        )}
        {!questionReply && addressProblem && !(showSuggestPopover && mentionTrigger?.kind === 'agent' && mentionCount > 0) && (
          <div className="agent-room-responder-hint">
            <p className="collab-warn collab-address" role="status">
              <VisibleText text={addressProblem} />
            </p>
            {chooseResponders}
          </div>
        )}
        {!addressProblem && responder && (
          <div className="agent-room-responder-hint" data-interrupts={responder.interrupts ? '' : undefined} aria-live="polite">
            <span className="agent-room-responder-line">
              <VisibleText text={responder.line} />
            </span>
            {responder.interrupts && (
              <span className="agent-room-responder-warn">
                <VisibleText text={responder.interrupts} />
              </span>
            )}
            {responder.waits && (
              <span className="agent-room-responder-line">
                <VisibleText text={responder.waits} />
              </span>
            )}
            {canSteer && responder.steer && (
              <Button size="xs" variant="outline" disabled={steering} onClick={() => void steerRunningMember()}>
                {ROOM_COPY.steerInstead}
              </Button>
            )}
            {chooseResponders}
          </div>
        )}

        <form
          className={`composer agent-room-composer${activeSpeakerCount > 0 ? ' is-running' : ''}`}
          onDragOver={event => {
            if ([...event.dataTransfer.types].includes('Files')) event.preventDefault()
          }}
          onDrop={event => (questionReply ? event.preventDefault() : dropAttachments(event, attachments))}
          onKeyDownCapture={event => {
            if (event.key !== 'Escape' || event.nativeEvent.isComposing || !dictation.cancel()) return
            if (event.target instanceof HTMLElement && event.target.classList.contains('composer-dictation-cancel'))
              dictation.button.current?.focus({ preventScroll: true })
            event.preventDefault()
            event.stopPropagation()
          }}
          onSubmit={e => void submitMessage(e)}>
          {replyBanner && (
            <div className="agent-room-reply-bar" data-hue={replyBanner.hue}>
              <Icon icon={CornerUpLeft} size={12} />
              <span className="agent-room-reply-bar-speaker">{ROOM_COPY.replyingTo(replyBanner.speaker)}</span>
              <span className="agent-room-reply-bar-text">
                <VisibleText text={replyBanner.text} />
              </span>
              <IconButton
                size="xs"
                icon={CloseGlyph}
                label={questionReply ? QUESTION_COPY.cancel : ROOM_COPY.cancel}
                disabled={sending || dictating || !!pendingUnknown}
                onClick={() => (questionReply ? questionReply.change(draft, 'cancel') : onClearReply())}
              />
            </div>
          )}

          {!questionReply && sessionRefs.length > 0 && (
            <div className="agent-room-refs-row">
              {sessionRefs.map(ref => (
                <span key={ref.id} className="agent-room-ref-chip">
                  <Icon icon={Hash} size={12} />
                  <VisibleText text={ref.title} />
                  <button type="button" aria-label={ROOM_COPY.removeRef} onClick={() => removeSessionRef(ref)}>
                    <Icon icon={CloseGlyph} size={12} />
                  </button>
                </span>
              ))}
            </div>
          )}

          {!questionReply && canWrite && (
            <AttachmentDrafts
              controller={attachments}
              locked={sending}
              onRestore={text => {
                const input = inputRef.current
                if (!input?.insertText(text)) return false
                requestAnimationFrame(() => {
                  if (inputRef.current === input && !input.disabled) input.focus({ preventScroll: true })
                })
                return true
              }}
              onAppendNotes={notesText => {
                const current = inputRef.current?.value ?? draftRef.current
                const prefix = current.trim().length > 0 ? (current.endsWith('\n') ? '\n' : '\n\n') : ''
                const next = `${current}${prefix}${notesText}`
                applyDraftEdit(next, next.length)
              }}
            />
          )}

          <div className="composer-input agent-room-input-wrap" data-dictating={dictating ? '' : undefined}>
            <PromptEditor
              inputRef={inputRef}
              value={draft}
              onChange={handleDraftChange}
              onCaret={handleCaretChange}
              catalogue={composerCatalogue}
              refs={questionReply ? undefined : fileRefs}
              dictationPreview={dictationPreview}
              attributes={{
                label: placeholderText,
                autocomplete: showSuggestPopover && mentionCount > 0 ? 'list' : undefined,
              }}
              placeholder={placeholderText}
              disabled={!canWrite || sending || steering || attachments.preparing}
              onKeyDown={onComposerKeyDown}
              onPaste={event => {
                if (!attachments.canAdd || !event.clipboardData) return false
                pasteAttachments(event, attachments)
                return event.defaultPrevented
              }}
            />
          </div>

          {showDictation && <ComposerDictationStatus dictation={dictation} />}

          <div className="composer-toolbar" data-dictating={dictating ? '' : undefined}>
            <div className="composer-leading">
              <div className="composer-controls" inert={dictating || undefined}>
                {!questionReply && <AttachmentButton controller={attachments} disabled={!canWrite || sending} />}
                <IconButton
                  size="sm"
                  round
                  icon={AtSign}
                  className="agent-room-composer-tool"
                  data-active={mentionTrigger?.kind === 'agent' ? 'true' : undefined}
                  aria-pressed={mentionTrigger?.kind === 'agent'}
                  label={ROOM_COPY.mentionPick}
                  tooltip={ROOM_COPY.mentionPick}
                  disabled={!canWrite || sending}
                  onClick={triggerAtButton}
                />
                {!questionReply && (
                  <IconButton
                    size="sm"
                    round
                    icon={Hash}
                    className="agent-room-composer-tool"
                    data-active={mentionTrigger?.kind === 'session' ? 'true' : undefined}
                    aria-pressed={mentionTrigger?.kind === 'session'}
                    label={ROOM_COPY.sessionPick}
                    tooltip={ROOM_COPY.sessionPick}
                    disabled={!canWrite || sending}
                    onClick={triggerHashButton}
                  />
                )}
              </div>
              <ComposerVoiceToolbar dictation={dictation} />
            </div>

            <div className="composer-end">
              {!dictating && activeSpeakerCount > 0 && (
                <Button size="xs" variant="ghost" icon={Square} disabled={!canWrite} onClick={onStopAll}>
                  {activeSpeakerCount > 1 ? ROOM_COPY.stopAll : ROOM_COPY.stop}
                </Button>
              )}
              {dictating && <CancelDictationButton dictation={dictation} />}
              {showDictation && (
                <ComposerMicrophone key={dictationScope} dictation={dictation} disabled={sending || attachments.preparing} />
              )}
              {!dictating && (
                <div className="composer-slot">
                  {attachments.preparing ? (
                    <Button size="sm" onClick={attachments.cancel}>
                      <Spinner size={14} />
                      {ROOM_COPY.cancel}
                    </Button>
                  ) : (
                    <Tooltip side="bottom" content={responder?.interrupts ? ROOM_COPY.interruptSend : ROOM_COPY.send}>
                      <button
                        type="submit"
                        className="send-button"
                        aria-label={responder?.interrupts ? ROOM_COPY.interruptSend : ROOM_COPY.send}
                        aria-disabled={!sendable || undefined}
                        aria-busy={sending || undefined}
                        onClick={event => {
                          if (!sendable) event.preventDefault()
                        }}>
                        <Swap value={showSpinner ? 'sending' : 'idle'}>
                          {showSpinner ? (
                            <Spinner size={14} />
                          ) : (
                            <SendGlyph size={14} nonScalingStroke strokeWidth={ICON_STROKE[14]} aria-hidden="true" />
                          )}
                        </Swap>
                      </button>
                    </Tooltip>
                  )}
                </div>
              )}
            </div>
          </div>
        </form>
      </div>
    </footer>
  )
})
