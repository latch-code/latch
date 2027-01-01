import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type RefObject } from 'react'
import { ArrowUp, Expand, X } from 'lucide-react'
import { beginPaneTransition, Button, IconButton, Modal, MOTION, ResizeHandle, ValuePicker, type ResizePhase } from '@latch-code/ui'
import type { CustomAgentSummary, TaskDetail, TaskSummary } from '@latch-code/protocol'
import { harnessName } from '../composerChoice.ts'
import { AgentAvatar } from '../agents/AgentAvatar.tsx'
import { personalChat, topicOwner } from '../agents/chat.ts'
import { agentIndex } from '../agents/agentIndex.ts'
import { agentHarnesses, delegationChoice, delegationSubmission, worksIn } from '../agents/model.ts'
import { DispatchEntry } from '../agents/DispatchEntry.tsx'
import { directDispatch } from '../agents/directDispatch.ts'
import { workbenchDraftState } from '../agents/workbench.ts'
import { VisibleText, escapeHiddenCharacters } from '../components/VisibleText.tsx'
import { lastSeenTime } from '../core/computers.ts'
import { queueEntries } from '../core/notificationCenter.ts'
import { setPreference } from '../preferences.ts'
import { clampQuickChat, QUICK_CHAT_MIN, quickChatFits, quickChatMax, quickChatSpace, RIGHT_PANEL_MIN } from './panelLayout.ts'
import { usePanelResize } from './usePanelResize.ts'
import { QUICK_CHAT_PREVIEW, quickDestination, quickChatCompletion, type QuickDrafts, type QuickSend } from './quickChatRead.ts'
import { defineCopy } from '../core/i18n.ts'
import { snapshotAuthority } from '../core/useHarness.ts'
import { useBackLayer } from '../hooks/backStack.ts'
import { hasAttachmentTray } from '../hooks/useAttachments.ts'
import { TransferAction, TransferDismiss, TransferSession } from './ProjectTransfer.tsx'
import { useWorkbenchSession, useOutputSettlement } from './useWorkbenchEvidence.ts'
import type { ShellState } from './useShellLayout.tsx'
import '../styles/lazy/quick-chat.css'

const C = defineCopy(
  {
    title: '同屏同事快聊',
    privateChat: '主对话',
    peers: '切换快聊同事',
    full: '打开主对话',
    close: '关闭快聊',
    width: '调整快聊宽度',
    send: '发送快聊消息',
    message: (name: string) => '给' + name + '发消息',
    me: '我',
    empty: '在这里直接和它聊。只有你确认的摘录会进入项目。',
    unavailable: '请打开主对话，核对后继续。',
    review: '去主对话核对',
    pending: '发送结果还未确认，请在原来的对话里核对。',
    sending: '正在发送…',
    running: '正在回复…',
    viewing: '当前设备仅可查看。',
    offline: '连接恢复后可继续。',
    retry: '重新读取',
    failed: '暂未发送，请在原来的对话里核对。',
    busy: '请先在主对话中处理待办或已有草稿。',
    loading: '正在读取对话…',
    more: '更早的消息可在主对话中查看。',
    opening: '等待确认对话…',
    changed: (label: string) => '对话环境已更改。草稿保留在这里，确认后可发给 ' + label + '。',
    confirm: '在当前对话继续编辑',
    history: (label: string) => '当前使用 ' + label + '。可在主对话查看之前的内容。',
  },
  {
    title: 'Quick chat with a colleague',
    privateChat: 'Main chat',
    peers: 'Choose a colleague',
    full: 'Open main chat',
    close: 'Close quick chat',
    width: 'Resize quick chat',
    send: 'Send quick message',
    message: (name: string) => 'Message ' + name,
    me: 'Me',
    empty: 'Chat with it here. Only excerpts you confirm are shared with the project.',
    unavailable: 'Open the main chat to check this conversation before continuing.',
    review: 'Review in chat',
    pending: 'Delivery unconfirmed. Check the original chat.',
    sending: 'Sending…',
    running: 'Replying…',
    viewing: 'Read-only device.',
    offline: 'Reconnect to continue.',
    retry: 'Reload',
    failed: 'Not sent. Check the original chat.',
    busy: 'Open the main chat to review pending actions or an existing draft.',
    loading: 'Loading chat…',
    more: 'Earlier messages are available in the main chat.',
    opening: 'Confirming this conversation…',
    changed: (label: string) => 'This chat has changed. Confirm before sending this draft to ' + label + '.',
    confirm: 'Continue editing in this chat',
    history: (label: string) => 'Now using ' + label + '. Open the main chat for earlier messages.',
  },
)

interface Props {
  quick: QuickDrafts
  check: (send: QuickSend) => void
  shell: ShellState
  peer: CustomAgentSummary
  peers: readonly CustomAgentSummary[]
  pick: (id: string) => void
  close: (restoreFocus?: boolean) => void
  over: boolean
  visit: number
  /** 派活 has its form up, which stands in this chat: it must not go while the Host holds its Agents back. */
  hold: (open: boolean) => void
  leaving?: boolean
}

export default function QuickChatPanel({ quick, check, shell, peer, peers, pick, close, over, visit, hold, leaving = false }: Props) {
  const { appShell, route, quickChatBeside, setQuickChatDock } = shell
  const stage = shell.windowWidth - shell.panelLeft
  const projectSide = shell.inlinePanelWidth
  // What the chat and the conversation share.
  const room = route.projectId ? stage - projectSide : shell.conversationWidth
  const docked =
    !over
    && !shell.phone
    && !shell.layer
    // The project panel yields to a chat that is already docked, so its width before it does cannot undock the chat.
    && quickChatFits(route.projectId && quickChatBeside ? stage : room)
    && shell.placement?.kind !== 'sheet'
  // A narrower window takes from the project panel first, then from a chat dragged wide.
  const width = clampQuickChat(shell.preferences.quickChatWidth, route.projectId && projectSide ? stage - RIGHT_PANEL_MIN : room)
  const draggingRef = useRef(false)
  const lastCommitFromDrag = useRef(false)
  const paint = (next: number, phase: ResizePhase) => {
    const host = appShell.current
    if (host?.hasAttribute('data-quick-chat')) host.style.setProperty('--quick-chat-width', quickChatSpace(next) + 'px')
    if (phase === 'commit') {
      lastCommitFromDrag.current = draggingRef.current
      if (draggingRef.current) {
        void host?.offsetWidth
        draggingRef.current = false
        host?.removeAttribute('data-resizing')
      }
    }
  }
  const resize = usePanelResize({
    width,
    min: QUICK_CHAT_MIN,
    max: quickChatMax(room),
    begin() {
      draggingRef.current = true
      lastCommitFromDrag.current = false
      appShell.current?.setAttribute('data-resizing', '')
    },
    paint,
    save: next => {
      const deferNotify = lastCommitFromDrag.current
      lastCommitFromDrag.current = false
      setPreference('quickChatWidth', next, { deferNotify })
    },
  })
  const initialFocus = useRef(true)
  const frame = useRef<HTMLElement>(null)
  useLayoutEffect(() => {
    // The chat may already be open, with this Agent or another one, when a name asks for it.
    if (!leaving && visit && !shell.coarse) frame.current?.querySelector('textarea')?.focus({ preventScroll: true })
  }, [leaving, visit, shell.coarse])
  useBackLayer(shell.phone && !leaving, () => close())
  const transitionEnd = useRef<(() => void) | undefined>(undefined)
  const latestWidth = useRef(width)
  latestWidth.current = width
  useLayoutEffect(() => {
    const host = appShell.current
    if (!host) return undefined
    if (!docked) {
      host.removeAttribute('data-quick-chat')
      host.removeAttribute('data-quick-chat-folding')
      host.style.removeProperty('--quick-chat-width')
      setQuickChatDock(0)
      return undefined
    }
    const active = !leaving
    if (active) {
      host.removeAttribute('data-quick-chat-folding')
      host.style.setProperty('--quick-chat-width', quickChatSpace(latestWidth.current) + 'px')
      host.setAttribute('data-quick-chat', '')
      setQuickChatDock(quickChatSpace(latestWidth.current))
    } else {
      host.setAttribute('data-quick-chat-folding', '')
      host.removeAttribute('data-quick-chat')
      setQuickChatDock(0)
    }
    transitionEnd.current?.()
    transitionEnd.current = beginPaneTransition((active ? MOTION.panel : Math.round(MOTION.panel * 0.7)) + 40)
    return undefined
  }, [appShell, docked, leaving, setQuickChatDock])
  useLayoutEffect(() => {
    const host = appShell.current
    if (!host || !docked || leaving) return undefined
    host.style.setProperty('--quick-chat-width', quickChatSpace(width) + 'px')
    setQuickChatDock(quickChatSpace(width))
    return undefined
  }, [appShell, docked, leaving, width, setQuickChatDock])
  useLayoutEffect(
    () => () => {
      transitionEnd.current?.()
      const host = appShell.current
      host?.removeAttribute('data-quick-chat')
      host?.removeAttribute('data-quick-chat-folding')
      host?.style.removeProperty('--quick-chat-width')
      if (draggingRef.current) {
        draggingRef.current = false
        host?.removeAttribute('data-resizing')
      }
      setQuickChatDock(0)
    },
    [appShell, setQuickChatDock],
  )
  useEffect(() => {
    if (!docked) return
    const onEscape = (event: KeyboardEvent) => {
      if (
        event.key !== 'Escape'
        || event.defaultPrevented
        || event.isComposing
        || event.keyCode === 229
        // This key ends the drag of a pane.
        || document.documentElement.dataset.resizing !== undefined
        || document.querySelector('dialog[open],:popover-open:not([role=tooltip])')
      )
        return
      if (event.target instanceof HTMLElement && event.target.closest('.quick-chat')) {
        event.preventDefault()
        event.stopPropagation()
        close()
      } else if (!shell.access.scopes.has('run') || shell.coarse) {
        event.preventDefault()
        close()
      }
    }
    window.addEventListener('keydown', onEscape, true)
    return () => window.removeEventListener('keydown', onEscape, true)
  }, [docked, close, shell.access.scopes, shell.coarse])
  const { snapshot } = shell
  const slot = personalChat(snapshot, peer.id)
  const task = slot?.state === 'ready' ? agentIndex(snapshot).tasks.get(slot.sessionId) : undefined
  const ready = task && topicOwner(task) === peer.id && !task.archived && !task.projectCoordinatorOf ? task : undefined
  const workspace = ready?.workspaceId ?? peer.defaultProjectId
  const context =
    workspace && workspace !== 'default' ? worksIn(shell.catalog ?? undefined, workspace) : peer.description?.trim().split('\n')[0]
  const activity =
    shell.delegation.sendingFor(peer.id) || (ready && shell.submission.sendingFor(`session:${ready.id}`))
      ? C.sending
      : ready?.status === 'running'
        ? C.running
        : undefined
  const full = () => {
    const { text } = quick.read(peer.id)
    const revision = quick.revision()
    close(false)
    if (
      text.trim()
      && !quick.changed(peer.id, quickDestination(peer, slot))
      && shell.connection === 'connected'
      && !shell.delegation.isBusy(peer.id)
      && (slot?.state === 'empty' || (ready && !shell.submission.isTargetBusy(`session:${ready.id}`)))
    ) {
      shell.leaving.fillAgentDraft(peer.id, text, () => {
        if (quick.revision() === revision) quick.edit(peer.id, '')
      })
    } else shell.leaving.openMyAgent({ id: peer.id })
  }
  const body = (
    <>
      <header className="qc-head">
        <div className="qc-bar">
          <AgentAvatar avatar={peer.avatar} size={28} still />
          <div className="qc-identity">
            <strong>
              <VisibleText text={peer.name} />
            </strong>
            <small>
              {C.privateChat}
              {(activity || context) && (
                <>
                  {' '}
                  · <VisibleText text={activity || context || ''} />
                </>
              )}
            </small>
          </div>
          <IconButton size="sm" label={C.full} icon={Expand} onClick={full} />
          <IconButton size="sm" label={C.close} icon={X} onClick={() => close()} />
        </div>
        {peers.length > 1
          && (peers.length > 5 ? (
            <ValuePicker<string>
              variant="inline"
              searchable
              label={C.peers}
              value={peer.id}
              options={peers.map(agent => ({ value: agent.id, label: escapeHiddenCharacters(agent.name) }))}
              onValueChange={id => {
                initialFocus.current = true
                pick(id)
              }}
            />
          ) : (
            <div className="qc-peers" role="group" aria-label={C.peers}>
              {peers.map(agent => (
                <button
                  type="button"
                  key={agent.id}
                  onClick={e => {
                    // Pointer switch moves focus to the input; keyboard switch keeps focus on the peer strip.
                    initialFocus.current = e.detail > 0
                    pick(agent.id)
                  }}
                  aria-pressed={agent.id === peer.id}>
                  <AgentAvatar avatar={agent.avatar} size={18} still />
                  <span>
                    <VisibleText text={agent.name} />
                  </span>
                </button>
              ))}
            </div>
          ))}
      </header>
      <Chat
        quick={quick}
        check={check}
        key={shell.firstChatDraftScope + ':' + peer.id}
        shell={shell}
        peer={peer}
        task={ready}
        full={full}
        hold={hold}
        initialFocus={initialFocus}
      />
    </>
  )
  if (!docked) {
    if (leaving) return null
    return (
      <Modal variant="page" label={C.title} onClose={() => close()} className="qc-sheet">
        <TransferDismiss.Provider value={() => close(false)}>
          <div ref={frame as RefObject<HTMLDivElement | null>} className="quick-chat" data-area="rightpane">
            {body}
          </div>
        </TransferDismiss.Provider>
      </Modal>
    )
  }
  return (
    <>
      {!leaving && (
        <ResizeHandle className="qc-resize" label={C.width} {...resize} onReset={() => setPreference('quickChatWidth', undefined)} />
      )}
      <aside
        ref={frame}
        className="quick-chat qc-docked"
        data-leaving={leaving ? '' : undefined}
        inert={leaving || undefined}
        aria-label={C.title}
        data-area="rightpane"
        onKeyDown={event => {
          // React passes on the keys of a dialog opened from here, which closes itself.
          if (!event.currentTarget.contains(event.target as Node)) return
          if (event.key === 'Escape' && !event.defaultPrevented && !event.nativeEvent.isComposing && event.keyCode !== 229) {
            event.preventDefault()
            event.stopPropagation()
            close()
          }
        }}>
        {body}
      </aside>
    </>
  )
}

const Time = memo(function Time({ iso }: { iso: string | undefined }) {
  const label = lastSeenTime(iso)
  return label ? <time dateTime={iso}>{label}</time> : null
})

const Messages = memo(function Messages({ detail, name }: { detail: TaskDetail; name: string }) {
  const rows = useMemo(() => detail.messages.filter(m => (m.role === 'user' || m.role === 'assistant') && m.text.trim()), [detail.messages])
  const log = useRef<HTMLDivElement>(null)
  const follow = useRef(true)
  useLayoutEffect(() => {
    const box = log.current
    if (!box || !follow.current) return
    const frame = requestAnimationFrame(() => {
      if (follow.current) box.scrollTop = box.scrollHeight
    })
    return () => cancelAnimationFrame(frame)
  }, [detail])
  return (
    <TransferSession.Provider value={detail.summary.id}>
      <div
        className="qc-log"
        ref={log}
        role="log"
        aria-live="off"
        aria-label={name}
        onScroll={e => {
          const box = e.currentTarget
          follow.current = box.scrollHeight - box.scrollTop - box.clientHeight < 36
        }}>
        {rows.length > 24 && <p className="qc-notice">{C.more}</p>}
        {rows.slice(-24).map(row => (
          <article key={row.id} className="qc-message" data-mine={row.role === 'user' ? '' : undefined}>
            <div className="qc-author">
              <strong>
                <VisibleText text={row.role === 'user' ? C.me : name} />
              </strong>
              <Time iso={row.completedAt ?? row.createdAt} />
              {!row.interrupted && (!row.state || row.state === 'completed') && <TransferAction message={row} />}
            </div>
            <div className="qc-text">
              <VisibleText text={row.text.slice(0, QUICK_CHAT_PREVIEW) + (row.text.length > QUICK_CHAT_PREVIEW ? '…' : '')} />
            </div>
          </article>
        ))}
        {detail.liveText && (
          <article className="qc-message">
            <div className="qc-author">
              <strong>
                <VisibleText text={name} />
              </strong>
            </div>
            <div className="qc-text">
              <VisibleText text={detail.liveText.slice(-QUICK_CHAT_PREVIEW)} />
            </div>
          </article>
        )}
      </div>
    </TransferSession.Provider>
  )
})

function Log({ shell, task, peer }: { shell: ShellState; task: TaskSummary; peer: CustomAgentSummary }) {
  const settling = useOutputSettlement(task)
  const { element, detail, error, retry } = useWorkbenchSession<HTMLDivElement>(
    task,
    snapshotAuthority(shell.snapshot),
    shell.connection === 'connected',
    task.status === 'running' ? 1500 : settling ? 400 : undefined,
    settling,
  )
  const previous = useRef<TaskDetail | undefined>(undefined)
  const fresh = detail && topicOwner(detail.summary) === peer.id && !detail.summary.projectCoordinatorOf ? detail : undefined
  useLayoutEffect(() => {
    if (fresh) previous.current = fresh
  }, [fresh])
  const visible = shell.connection === 'connected' && !error && (!detail || fresh) ? (fresh ?? previous.current) : undefined
  const reading =
    shell.onStage
    && shell.appFocused
    && !shell.underSettings
    && !shell.notificationsOpen
    && !shell.drawer.open
    && shell.connection === 'connected'
    && shell.snapshot.device.dataScope === 'all'
    && shell.access.scopes.has('view')
  const completion = useMemo(
    () => (reading && fresh ? quickChatCompletion(task, fresh, queueEntries(shell.notificationCenter)) : undefined),
    [reading, fresh, task, shell.notificationCenter],
  )
  const eventId = completion?.unread || completion?.eventId === shell.approvalToast?.eventId ? completion?.eventId : undefined
  const unread = completion?.unread
  const { markNotificationRead, dismissApprovalToast } = shell
  useLayoutEffect(() => {
    const log = element.current?.querySelector<HTMLElement>('.qc-log')
    const reply = log?.lastElementChild?.querySelector<HTMLElement>('.qc-text')
    if (!log || !reply || !eventId) return
    // Never let a hidden or covered pane, or an old response during a refresh, consume an unread notification.
    let frame = 0
    let acknowledged = false
    const check = () => {
      frame = 0
      if (
        acknowledged
        || !log.isConnected
        || document.visibilityState !== 'visible'
        || !document.hasFocus()
        || log.closest('[inert],[hidden]')
      )
        return
      if (log.scrollHeight - log.scrollTop - log.clientHeight > 1) return
      const bounds = log.getBoundingClientRect(),
        rect = reply.getBoundingClientRect()
      if (!rect.height || rect.top < bounds.top - 1 || rect.bottom > bounds.bottom + 1) return
      const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2)
      if (!hit || !reply.contains(hit)) return
      acknowledged = true
      if (unread) markNotificationRead(eventId)
      dismissApprovalToast(eventId)
    }
    const queue = () => {
      if (!frame && !acknowledged) frame = requestAnimationFrame(check)
    }
    const observer = new IntersectionObserver(queue, { threshold: 1 })
    observer.observe(reply)
    log.addEventListener('scroll', queue, { passive: true })
    document.addEventListener('focusin', queue)
    queue()
    return () => {
      observer.disconnect()
      log.removeEventListener('scroll', queue)
      document.removeEventListener('focusin', queue)
      cancelAnimationFrame(frame)
    }
  }, [eventId, unread, element, markNotificationRead, dismissApprovalToast])
  return (
    <div ref={element} className="qc-body">
      {visible ? (
        <Messages name={peer.name} detail={visible} />
      ) : (
        <div className="qc-notice">
          {error ? (
            <>
              {error}{' '}
              <Button size="sm" onClick={retry}>
                {C.retry}
              </Button>
            </>
          ) : shell.connection === 'connected' ? (
            C.loading
          ) : (
            C.offline
          )}
        </div>
      )}
    </div>
  )
}

function Chat({
  quick,
  check,
  shell,
  task,
  peer,
  full,
  hold,
  initialFocus,
}: Pick<Props, 'quick' | 'check' | 'hold'> & {
  shell: ShellState
  task: TaskSummary | undefined
  peer: CustomAgentSummary
  full: () => void
  initialFocus: { current: boolean }
}) {
  const { snapshot, submission, delegation, firstChatDrafts: drafts } = shell
  const owner = peer.id
  useSyncExternalStore(quick.subscribe, quick.revision, quick.revision)
  const { text, sending, failure } = quick.read(owner)
  const input = useRef<HTMLTextAreaElement>(null)
  const slot = personalChat(snapshot, owner)
  const session = task && (`session:${task.id}` as const)
  const empty = slot?.state === 'empty'
  const destination = quickDestination(peer, slot)
  const changed = quick.changed(owner, destination)
  const engine = shell.catalog?.harnesses.find(h => h.id === peer.harnessId)
  const label = escapeHiddenCharacters([engine ? harnessName(engine) : peer.harnessId, peer.model?.model].filter(Boolean).join(' · '))
  const harness = empty && agentHarnesses(shell.catalog ?? undefined).find(h => h.id === peer.harnessId)
  const state = workbenchDraftState(shell, owner)
  const active = sending || delegation.sendingFor(owner) || (session && submission.sendingFor(session))
  const pending = delegation.pendingFor(owner) || (session && submission.pendingFor(session))
  const hasDraft = task ? shell.hasSessionDraft(task.id) || submission.hasNextChoice(task.id) : drafts.peek(owner, true).trim()
  const readOnly = !shell.access.scopes.has('run')
  const dispatch = directDispatch(shell, owner)
  const [forming, setForming] = useState(false)
  // The project the chat stands beside: the page's, or that of the session or the new one in the main area.
  const beside = shell.route.projectId ?? (shell.route.start ? shell.choice.workspaceId : shell.savedProject?.id)
  const ready = task?.status === 'idle' && !task.permissionDrift && !task.worktree?.removed
  const reason = readOnly
    ? C.viewing
    : shell.connection !== 'connected'
      ? C.offline
      : active
        ? C.sending
        : pending
          ? C.pending
          : slot?.state === 'starting'
            ? C.opening
            : task?.status === 'running'
              ? C.running
              : !peer.available || (!ready && !harness)
                ? C.unavailable
                : !state.available || state.busy || hasDraft || hasAttachmentTray(shell.api, session ?? 'topic:' + owner)
                  ? C.busy
                  : ''
  useLayoutEffect(() => {
    if (!initialFocus.current) return
    initialFocus.current = false
    if (!shell.coarse) input.current?.focus({ preventScroll: true })
  }, [shell.coarse, initialFocus])
  const send = async () => {
    if (reason || hasAttachmentTray(shell.api, session ?? 'topic:' + owner)) return
    const claim = quick.begin(owner, session, destination)
    if (!claim) return
    const prompt = claim.text.trim()
    try {
      const accepted = task
        ? await submission.sendFromAside(task.id, prompt)
        : harness
          && (await delegation.start(
            delegationSubmission({
              agent: peer,
              harness,
              choice: delegationChoice(peer),
              prompt,
              worktree: undefined,
              inProject: !!peer.defaultProjectId,
            }),
          ))
      if (accepted) quick.settle(claim, 'accepted')
      else check(claim)
    } catch {
      check(claim)
    }
  }
  return (
    <>
      {task ? (
        <Log key={task.id} shell={shell} task={task} peer={peer} />
      ) : (
        <div className="qc-notice">{empty ? (slot.history?.length ? C.history(label) : C.empty) : C.opening}</div>
      )}
      <div className="qc-footer">
        {changed && !readOnly && !active && !pending && slot?.state !== 'starting' && (
          <div role="status">
            <p>{C.changed(label)}</p>
            <Button
              variant="outline"
              size="xs"
              onClick={() => {
                quick.confirm(owner, destination)
                input.current?.focus()
              }}>
              {C.confirm}
            </Button>
          </div>
        )}
        {reason
          ? reason !== C.sending && reason !== C.running && <p role="status">{reason}</p>
          : failure && <p role="alert">{(session && submission.errorFor(session)) || delegation.refusedFor(owner)?.message || C.failed}</p>}
        {!readOnly && (pending || reason === C.unavailable || reason === C.busy) && !active && (
          <Button size="xs" variant="outline" onClick={full}>
            {C.review}
          </Button>
        )}
        {!readOnly && (
          <form
            className="qc-form"
            onSubmit={event => {
              event.preventDefault()
              void send()
            }}>
            <textarea
              rows={1}
              value={text}
              ref={input}
              aria-label={C.message(escapeHiddenCharacters(peer.name))}
              placeholder={C.message(escapeHiddenCharacters(peer.name))}
              maxLength={8000}
              readOnly={!!active || !!pending}
              onChange={event => quick.edit(owner, event.currentTarget.value, destination)}
              onKeyDown={event => {
                if (
                  event.key !== 'Enter'
                  || event.nativeEvent.isComposing
                  || event.keyCode === 229
                  || event.shiftKey
                  || event.altKey
                  || event.defaultPrevented
                )
                  return
                if ((shell.preferences.sendKey === 'mod-enter' || shell.coarse) && !event.metaKey && !event.ctrlKey) return
                event.preventDefault()
                event.stopPropagation()
                if (!event.repeat) void send()
              }}
            />
            {(dispatch || forming) && (
              <DispatchEntry
                shell={shell}
                owner={owner}
                draft={text}
                attached={false}
                projectId={beside === 'default' ? undefined : beside}
                reason={dispatch?.reason}
                onOpen={open => {
                  setForming(open)
                  hold(open)
                }}
                onStarted={used => {
                  if (quick.read(owner).text === used) quick.edit(owner, '')
                }}
              />
            )}
            <IconButton
              type="submit"
              label={C.send}
              tooltip={reason || undefined}
              icon={ArrowUp}
              size="sm"
              round
              busy={!!active}
              disabled={!text.trim() || !!reason || changed}
            />
          </form>
        )}
      </div>
    </>
  )
}
