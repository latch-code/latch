import { memo, useCallback, useEffect, useImperativeHandle, useMemo, useRef, useState, type FormEvent, type Ref } from 'react'
import { AtSign, CornerUpLeft, FileText, Hash, Square } from 'lucide-react'
import type {
  AgentRoomDetail,
  AgentRoomFileRef,
  AgentRoomMessage,
  AttachmentRef,
  AttachmentSelection,
  ComputerSummary,
  CustomAgentSummary,
  FileContext,
  TaskSummary,
} from '@latch-code/protocol'
import { Button, CloseGlyph, ICON_STROKE, Icon, IconButton, SendGlyph, Spinner, Swap, Tooltip } from '@latch-code/ui'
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
import { errorMessage, newRequestId } from '../../core/api.ts'
import { shellComputers } from '../../core/shell.ts'
import { VisibleText } from '../../components/VisibleText.tsx'
import { mentionMarker } from '../../fileMentions.ts'
import { useAttachments } from '../../hooks/useAttachments.ts'
import { useMentionFileSearch } from '../../hooks/useMentionFileSearch.ts'
import { useDelayedFlag } from '../../hooks/useSteady.ts'
import { peekLocalAttachmentRefs } from '../../preview/mediaCache.ts'
import type { ShellState } from '../../shell/useShellLayout.tsx'
import { AgentAvatar } from '../AgentAvatar.tsx'
import { RoomRemoteBadge } from './RoomRichCards.tsx'
import {
  activeSpeakersOf,
  computerBadgeOf,
  detectMentionTrigger,
  filterMentionAgents,
  filterMentionSessions,
  insertMentionToken,
  postAgentRoomMessage,
  ROOM_COPY,
  subscribeRoomSessionRef,
  takeRoomSessionRef,
  type MentionTrigger,
} from './roomsModel.ts'

export interface AgentRoomComposerHandle {
  insertStarterMention: (agentName: string) => void
  setDraftText: (text: string) => void
  focus: () => void
}

export interface RoomReplyBanner {
  speaker: string
  text: string
  hue?: string
}

type SuggestEntry =
  | { kind: 'agent'; agent: CustomAgentSummary; inRoom: boolean }
  | { kind: 'file'; ref: AgentRoomFileRef; name: string }
  | { kind: 'session'; task: TaskSummary }

function sessionToneOf(task: TaskSummary): { tone: 'waiting' | 'running' | 'failed' | 'idle'; label: string } {
  if (task.status === 'waiting-approval' || (task.pendingQuestions ?? 0) > 0) {
    return { tone: 'waiting', label: ROOM_COPY.sessionStatusWaiting }
  }
  if (task.status === 'running') return { tone: 'running', label: ROOM_COPY.sessionStatusRunning }
  if (task.status === 'failed') return { tone: 'failed', label: ROOM_COPY.sessionStatusFailed }
  return { tone: 'idle', label: ROOM_COPY.sessionStatusIdle }
}

/**
 * Isolated Agent Chat Room composer owning `draft`, `sessionRefs`, `fileRefs`, and `@` / `#` autocomplete state
 * so typing never re-renders the room timeline or breaks `React.memo` on message rows.
 */
export const AgentRoomComposer = memo(function AgentRoomComposer({
  composerRef,
  shell,
  roomId,
  detail,
  allRoomAgents,
  memberIds,
  workspaceNameById,
  computers,
  fileSearchHarnessId,
  defaultResponder,
  defaultResponderName,
  canWrite,
  backdropClear = false,
  replyTarget,
  replyBanner,
  onClearReply,
  onOptimisticMessage,
  onDetailUpdated,
  onStopAll,
}: {
  composerRef: Ref<AgentRoomComposerHandle>
  shell: ShellState
  roomId: string
  detail: AgentRoomDetail
  allRoomAgents: readonly CustomAgentSummary[]
  memberIds: ReadonlySet<string>
  workspaceNameById: ReadonlyMap<string, string>
  computers: readonly ComputerSummary[] | undefined
  fileSearchHarnessId: string
  defaultResponder: CustomAgentSummary | undefined
  defaultResponderName: string | undefined
  canWrite: boolean
  backdropClear?: boolean
  replyTarget: AgentRoomMessage | null
  replyBanner: RoomReplyBanner | undefined
  onClearReply: () => void
  onOptimisticMessage: (msg: AgentRoomMessage | null) => void
  onDetailUpdated: (room: AgentRoomDetail) => void
  onStopAll: () => void
}) {
  const { snapshot } = shell
  const computersBridge = shellComputers()
  const room = detail.room
  const activeSpeakers = activeSpeakersOf(room)

  const [draft, setDraft] = useState('')
  const [sessionRefs, setSessionRefs] = useState<Array<{ id: string; title: string }>>([])
  const [fileRefs, setFileRefs] = useState<AgentRoomFileRef[]>([])
  const [sending, setSending] = useState(false)
  const sendingRef = useRef(false)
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

  const attachmentTarget = useMemo(() => {
    const defaultLocal =
      defaultResponder && !defaultResponder.workComputer ? detail.members.find(m => m.agentId === defaultResponder.id) : undefined
    const chosenMember =
      defaultLocal
      ?? detail.members.find(m => {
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
  }, [defaultResponder, detail.members, allRoomAgents, fileSearchHarnessId])

  const attachments = useAttachments({
    enabled: canWrite && attachmentTarget.hasLocalMember,
    selection: attachmentTarget.selection,
    ...(attachmentTarget.sessionId ? { sessionId: attachmentTarget.sessionId } : {}),
    trayKey: `room:${roomId}`,
    locked: sending,
    connectionReported: shell.connection === 'offline' || shell.connection === 'reconnecting',
  })

  const dictationScope = `room:${roomId}`
  const showDictation = canWrite
  const dictation = useComposerDictation(inputRef, dictationScope, showDictation && !sending && !attachments.preparing)
  const dictating = dictation.phase !== undefined
  const dictationPreview = dictation.preview(draft)

  const applyDraftEdit = useCallback((nextText: string, nextCaret: number) => {
    setDraft(nextText)
    if (inputRef.current) {
      inputRef.current.edit(nextText, { start: nextCaret, end: nextCaret })
      inputRef.current.focus()
    }
  }, [])

  const consumeIncomingSessionRef = useCallback(() => {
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
  }, [roomId, applyDraftEdit])

  useEffect(() => {
    consumeIncomingSessionRef()
    return subscribeRoomSessionRef(roomId, consumeIncomingSessionRef)
  }, [roomId, consumeIncomingSessionRef])

  useImperativeHandle(
    composerRef,
    () => ({
      insertStarterMention(agentName: string) {
        const token = `@${agentName} `
        const current = inputRef.current?.value ?? draftRef.current
        const next = current.startsWith(token) ? current : `${token}${current}`
        applyDraftEdit(next, token.length)
      },
      setDraftText(text: string) {
        applyDraftEdit(text, text.length)
      },
      focus() {
        inputRef.current?.focus()
      },
    }),
    [applyDraftEdit],
  )

  const composerCatalogue = useMemo<PromptCatalogue>(
    () => ({
      members: [
        ...allRoomAgents.map(agent => ({
          token: `@${agent.name}`,
          name: agent.name,
          title: agent.description || agent.name,
          media: <AgentAvatar avatar={agent.avatar} size={18} bare />,
        })),
        ...sessionRefs.map(ref => ({
          token: `@#${ref.title}`,
          name: ref.title,
          title: ref.title,
          media: <Icon icon={Hash} size={14} />,
        })),
      ],
    }),
    [allRoomAgents, sessionRefs],
  )

  const fileSearchContext = useMemo<FileContext | undefined>(
    () =>
      room.workspaceId && mentionTrigger?.kind === 'agent'
        ? { kind: 'workspace', workspaceId: room.workspaceId, harnessId: fileSearchHarnessId }
        : undefined,
    [room.workspaceId, mentionTrigger?.kind, fileSearchHarnessId],
  )
  const fileSearch = useMentionFileSearch(fileSearchContext, mentionTrigger?.kind === 'agent' ? mentionTrigger.query : '')

  const suggestEntries = useMemo<SuggestEntry[]>(() => {
    if (!mentionTrigger) return []
    if (mentionTrigger.kind === 'session') {
      return filterMentionSessions(mentionTrigger.query, snapshot.tasks, room.workspaceId).map(task => ({ kind: 'session', task }))
    }
    const agentItems: SuggestEntry[] = filterMentionAgents(mentionTrigger.query, allRoomAgents, memberIds).map(item => ({
      kind: 'agent',
      agent: item.agent,
      inRoom: item.inRoom,
    }))
    const fileItems: SuggestEntry[] = room.workspaceId
      ? fileSearch.files.slice(0, 6).map(f => ({ kind: 'file', ref: { root: f.root, path: f.path }, name: f.name }))
      : []
    return [...agentItems, ...fileItems]
  }, [mentionTrigger, allRoomAgents, memberIds, snapshot.tasks, room.workspaceId, fileSearch.files])

  const mentionCount = suggestEntries.length
  const showSuggestPopover = Boolean(mentionTrigger && (mentionCount > 0 || mentionTrigger.kind === 'session'))

  useEffect(() => {
    if (!showSuggestPopover || mentionCount === 0) return
    const active = suggestListRef.current?.querySelector<HTMLElement>('[aria-selected="true"]')
    active?.scrollIntoView({ block: 'nearest' })
  }, [mentionIdx, showSuggestPopover, mentionCount])

  const handleDraftChange = useCallback((value: string, caret: number | null) => {
    setDraft(value)
    setFileRefs(prev => (prev.length ? prev.filter(ref => value.includes(mentionMarker(ref))) : prev))
    setSessionRefs(prev => (prev.length ? prev.filter(ref => value.includes(`@#${ref.title}`)) : prev))
    const trigger = caret !== null ? detectMentionTrigger(value, caret) : null
    setMentionTrigger(trigger)
    setMentionIdx(0)
  }, [])

  const handleCaretChange = useCallback((caret: number | null, value: string) => {
    const trigger = caret !== null ? detectMentionTrigger(value, caret) : null
    setMentionTrigger(trigger)
    setMentionIdx(0)
  }, [])

  const pickMention = (index: number) => {
    if (!mentionTrigger) return
    const entry = suggestEntries[index]
    if (!entry) return
    if (entry.kind === 'agent') {
      const next = insertMentionToken(draft, mentionTrigger.start, mentionTrigger.end, `@${entry.agent.name}`)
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

  const hasContent = Boolean(draft.trim() || attachments.items.length > 0)
  const sendable = canWrite && !sending && !dictating && !attachments.preparing && hasContent

  const submitMessage = async (event?: FormEvent) => {
    event?.preventDefault()
    if (!canWrite || sendingRef.current || dictating) return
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
          const cached = peekLocalAttachmentRefs(attachmentIds)
          if (cached.length === attachmentIds.length) return cached
          const byId = new Map(attachments.items.flatMap(item => (item.ref ? [[item.ref.id, item.ref] as const] : [])))
          return attachmentIds.flatMap(id => {
            const ref = byId.get(id)
            return ref ? [ref] : []
          })
        })()
      : []

    const requestId = newRequestId()
    const savedSessionRefs = sessionRefs
    const refs = savedSessionRefs.map(r => r.id)
    const activeFiles = fileRefs.filter(ref => clean.includes(mentionMarker(ref)))
    const replyToId = replyTarget?.id
    sendingRef.current = true
    setSending(true)
    setDraft('')
    setSessionRefs([])
    setFileRefs([])
    onClearReply()
    setMentionTrigger(null)
    onOptimisticMessage({
      id: `pending_${requestId}`,
      at: new Date().toISOString(),
      author: { kind: 'person', deviceId: snapshot.device.id },
      letter: 'chat',
      text: clean,
      ...(refs.length ? { sessionRefs: refs } : {}),
      ...(activeFiles.length ? { fileRefs: activeFiles } : {}),
      ...(optimisticAttachments.length ? { attachments: optimisticAttachments } : {}),
      ...(replyToId ? { replyToId } : {}),
      status: 'sending',
      requestId,
    })
    try {
      const result = await postAgentRoomMessage(room.id, {
        requestId,
        text: clean,
        ...(refs.length ? { sessionRefs: refs } : {}),
        ...(activeFiles.length ? { fileRefs: activeFiles } : {}),
        ...(attachmentIds.length ? { attachmentIds } : {}),
        ...(replyToId ? { replyToId } : {}),
      })
      if (attachmentIds.length) attachments.clear()
      onDetailUpdated(result.room)
      onOptimisticMessage(null)
      if (result.remoteDispatches?.length && computersBridge?.dispatchRoomTurns) {
        const dispatchRes = await computersBridge.dispatchRoomTurns(
          room.id,
          result.remoteDispatches.map(entry => entry.messageId),
        )
        if (!dispatchRes.ok && dispatchRes.error !== 'cancelled' && dispatchRes.message) {
          shell.setToast({ text: dispatchRes.message, tone: 'error' })
        }
      }
      void shell.refresh()
    } catch (cause) {
      onOptimisticMessage(null)
      setDraft(clean)
      setSessionRefs(savedSessionRefs)
      setFileRefs(activeFiles)
      shell.setToast({ text: errorMessage(cause), tone: 'error' })
    } finally {
      sendingRef.current = false
      setSending(false)
    }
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
    const sendOnEnter = shell.preferences.sendKey === 'mod-enter' ? (event.metaKey || event.ctrlKey) && !event.altKey : !event.shiftKey
    if (event.key === 'Enter' && sendOnEnter) {
      event.preventDefault()
      void submitMessage()
      return true
    }
    return false
  }

  const placeholderText = activeSpeakers.length
    ? ROOM_COPY.composerInterrupt
    : detail.members.length === 0
      ? ROOM_COPY.composerNoMembers
      : defaultResponderName
        ? ROOM_COPY.composerTo(defaultResponderName)
        : ROOM_COPY.composerPlaceholder

  return (
    <footer className="agent-room-composer-wrap" data-backdrop-clear={backdropClear ? '' : undefined}>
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
              suggestEntries.map((entry, idx) => {
                const prev = idx > 0 ? suggestEntries[idx - 1] : undefined
                const showFileHeading = entry.kind === 'file' && prev?.kind !== 'file' && suggestEntries.some(e => e.kind === 'agent')
                return (
                  <div
                    key={
                      entry.kind === 'agent'
                        ? entry.agent.id
                        : entry.kind === 'file'
                          ? `${entry.ref.root}:${entry.ref.path}`
                          : entry.task.id
                    }>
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
                          <VisibleText text={entry.agent.name} />
                        </span>
                        {entry.agent.workComputer && (
                          <RoomRemoteBadge badge={computerBadgeOf(entry.agent.workComputer.hostId, computers)!} />
                        )}
                        <span className="agent-room-suggest-meta">{entry.inRoom ? ROOM_COPY.inRoom : ROOM_COPY.autoInviteTag}</span>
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
              })
            )}
          </div>
        )}

        <form
          className={`composer agent-room-composer${activeSpeakers.length > 0 ? ' is-running' : ''}`}
          onDragOver={event => {
            if ([...event.dataTransfer.types].includes('Files')) event.preventDefault()
          }}
          onDrop={event => dropAttachments(event, attachments)}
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
              <IconButton size="xs" icon={CloseGlyph} label={ROOM_COPY.cancel} onClick={onClearReply} />
            </div>
          )}

          {sessionRefs.length > 0 && (
            <div className="agent-room-refs-row">
              {sessionRefs.map(ref => (
                <span key={ref.id} className="agent-room-ref-chip">
                  <Icon icon={Hash} size={12} />
                  <VisibleText text={ref.title} />
                  <button type="button" aria-label="移除引用" onClick={() => removeSessionRef(ref)}>
                    <Icon icon={CloseGlyph} size={12} />
                  </button>
                </span>
              ))}
            </div>
          )}

          {canWrite && (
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
              refs={fileRefs}
              dictationPreview={dictationPreview}
              attributes={{
                label: placeholderText,
                autocomplete: showSuggestPopover && mentionCount > 0 ? 'list' : undefined,
              }}
              placeholder={placeholderText}
              disabled={!canWrite || sending || attachments.preparing}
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
                <AttachmentButton controller={attachments} disabled={!canWrite || sending} />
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
              </div>
              <ComposerVoiceToolbar dictation={dictation} />
            </div>

            <div className="composer-end">
              {!dictating && activeSpeakers.length > 0 && (
                <Button size="xs" variant="ghost" icon={Square} disabled={!canWrite} onClick={onStopAll}>
                  {activeSpeakers.length > 1 ? ROOM_COPY.stopAll : ROOM_COPY.stop}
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
                    <Tooltip side="bottom" content={activeSpeakers.length > 0 ? ROOM_COPY.interruptSend : ROOM_COPY.send}>
                      <button
                        type="submit"
                        className="send-button"
                        aria-label={activeSpeakers.length > 0 ? ROOM_COPY.interruptSend : ROOM_COPY.send}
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
