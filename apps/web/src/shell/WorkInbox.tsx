import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { ArrowLeft, ArrowUpRight, Check, ChevronLeft, Flag, Inbox, MessageSquare, RefreshCw, TriangleAlert } from 'lucide-react'
import { Button, Dialog, IconButton, ResizeHandle } from '@latch-code/ui'
import { isActionRequiredEntry, notificationDescription, notificationRelativeTime } from '../core/notificationCenter.ts'
import { useHostNow } from '../core/hostClock.ts'
import { useBackLayer } from '../hooks/backStack.ts'
import { errorMessage } from '../core/api.ts'
import { attend, checkSettle } from '../core/attend.ts'
import type { InboxEntry } from '../core/inbox.ts'
import { defineCopy, formatNumber } from '../core/i18n.ts'
import { VisibleText } from '../components/VisibleText.tsx'
import { EVIDENCE_COPY } from '../agents/collaboration/evidence.ts'
import { SourceReplyDialog } from '../agents/SourceReplies.tsx'
import { setPreference } from '../preferences.ts'
import { INBOX_LIST_MIN, inboxListMax, inboxListWidth } from './panelLayout.ts'
import { usePanelResize } from './usePanelResize.ts'
import type { ShellState } from './useShellLayout.tsx'
import { WorkbenchDecision } from './WorkbenchDecision.tsx'
import { CoordinatorDecision } from './CoordinatorDecision.tsx'
import { useProjectController, type ProjectBuffers } from './useProjectController.ts'
import '../styles/lazy/inbox.css'

const COPY = defineCopy(
  {
    roomQuestion: '成员需要你确认',
    answerInRoom: '回到聊天室回复',
    title: '需要你',
    all: '全部电脑',
    empty: '暂时没有需要你的事项',
    read: '标记已读',
    open: '打开原会话',
    view: '查看详情',
    back: '返回工作台',
    list: '返回「需要你」列表',
    listWidth: '调整「需要你」列表宽度',
    reply: '审核外部回复',
    review: '查看并编辑回复',
    refresh: '刷新',
    waiting: '需要你确认',
    problem: '需要核对',
    select: '选择一项查看',
    unknown: '已核对结果',
    confirm: '确认已核对执行结果？',
    reason: '这会移除本次结果未知的提醒，不会重新执行，也不会把任务标为成功。请先核对文件或外部操作的真实结果。',
    cancel: '取消',
    remote: '前往所属电脑',
    here: '本机',
    gone: '该请求已结束或当前不可见。',
    offline: '电脑已断开，重新连接后可以继续。',
    project: '在项目中处理',
    proposal: '项目提议待确认',
    governance: '检查项目环境与预算',
    verification: '核对只读检查结果',
    proof: '核对交付证据',
    resume: '核对统筹的启动结果',
  },
  {
    roomQuestion: 'A member needs your decision',
    answerInRoom: 'Reply in the room',
    title: 'Needs you',
    all: 'All computers',
    empty: 'Nothing needs your attention',
    read: 'Mark read',
    open: 'Open session',
    view: 'View details',
    back: 'Back to workspace',
    list: 'Back to Needs you',
    listWidth: 'Resize the Needs you list',
    reply: 'Review external reply',
    review: 'Review and edit reply',
    refresh: 'Refresh',
    waiting: 'Decisions',
    problem: 'Check results',
    select: 'Choose a request',
    unknown: 'Mark verified',
    confirm: 'Have you checked the actual results?',
    reason:
      'This removes the warning for this run. It neither reruns the task nor records success. Verify the files or external effects first.',
    cancel: 'Cancel',
    remote: 'Open on its computer',
    here: 'Here',
    gone: 'This request is resolved or unavailable.',
    offline: 'Computer disconnected. Reconnect to continue.',
    project: 'Review in project',
    proposal: 'Review project proposal',
    governance: 'Check project environment and budget',
    verification: 'Verify read-only findings',
    proof: 'Review delivery evidence',
    resume: 'Confirm coordinator startup',
  },
)
function label(item: InboxEntry) {
  if (item.projectAction) return COPY[item.projectAction.kind]
  if (item.followNotice) return EVIDENCE_COPY.notice + ' · ' + EVIDENCE_COPY[item.followNotice.kind]
  if (item.roomDecisionId) {
    const count = item.roomQuestionCount ?? 1
    return count > 1 ? COPY.roomQuestion + ' · ' + formatNumber(count) : COPY.roomQuestion
  }
  return item.replyId ? COPY.reply : notificationDescription(item.notification)
}
/** The computer is named only where there are several to tell apart, and always on an entry of another one. */
function computerOf(item: InboxEntry, shell: ShellState) {
  const remote = !!item.hostId && item.hostId !== shell.ownHostId
  const several = shell.layer || (shell.desktopComputers?.computers.length ?? 0) > 1
  return remote || several ? (item.notification.computerName ?? COPY.here) : undefined
}
function LeadReview({
  id,
  sessionId,
  shell,
  approvalId,
}: {
  id: string
  sessionId: string | undefined
  shell: ShellState
  approvalId: string | undefined
}) {
  const [buffers] = useState<ProjectBuffers>(() => new Map())
  const control = useProjectController(shell, id, buffers)
  if (control.readFailure) return <p role="alert">{control.readFailure}</p>
  if (!control.detail) return <span role="status">…</span>
  if (control.coordinator?.sessionId !== sessionId) return <p>{COPY.gone}</p>
  return <CoordinatorDecision control={control} shell={shell} approvalId={approvalId} />
}
function Review({ item, shell }: { item: InboxEntry; shell: ShellState }) {
  const { notification: entry, hostId } = item
  const remote = !!hostId && hostId !== shell.ownHostId
  const task = !remote && entry.sessionId ? shell.snapshot.tasks.find(t => t.id === entry.sessionId) : undefined
  const [reply, review] = useState(false)
  const [confirm, ask] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const settle = task && checkSettle(task)
  const key = entry.hostId && entry.eventId.startsWith('host:' + hostId + ':') ? entry.eventId.slice(hostId.length + 6) : entry.eventId
  const enabled = shell.connection === 'connected' && shell.onStage
  const markRead = () => {
    if (shell.layer && entry.hostId) shell.frame?.markInboxRead?.(entry.eventId)
    shell.markNotificationRead(key)
  }
  const open = () => {
    if (remote) return shell.visitInbox(item.key)
    if (item.projectId) {
      const action = item.projectAction
      if (action?.kind === 'governance') return shell.showProject(item.projectId, undefined, 'governance')
      return shell.showProject(item.projectId, action && 'itemId' in action ? action.itemId : undefined)
    }
    if (entry.roomId)
      return shell.openAgentRoom(
        entry.roomId,
        entry.sessionId ? { sessionId: entry.sessionId, ...(entry.targetId ? { approvalId: entry.targetId } : {}) } : undefined,
        item.roomDecisionId,
      )
    if (entry.itemId && !task) return shell.openItem(entry.itemId)
    if (entry.automationId && !task) return shell.openAgentSchedules()
    if (task) return shell.openNotification({ ...entry, eventId: key })
  }
  const checked = async () => {
    if (!task || !settle || busy) return
    setBusy(true)
    try {
      await attend(shell.api, task.id, { settle, checked: true })
      ask(false)
      await shell.refresh()
    } catch (cause) {
      setError(errorMessage(cause))
    } finally {
      setBusy(false)
    }
  }
  const decision =
    !remote && item.roomDecisionId
      ? shell.snapshot.agentRooms?.find(r => r.id === entry.roomId && r.decision?.id === item.roomDecisionId)?.decision
      : undefined
  const title = entry.sessionTitle || entry.agentName || label(item)
  const scope = [computerOf(item, shell), entry.projectName, entry.agentName].filter(Boolean).join(' · ')
  return (
    <div className="inbox-detail">
      <div className="inbox-kicker">
        <VisibleText text={scope} />
      </div>
      <h2>
        <VisibleText text={title} />
      </h2>
      <p data-alert={entry.risk === 'elevated' ? '' : undefined}>{label(item)}</p>
      {decision?.preview && (
        <blockquote className="collab-quote">
          <VisibleText text={decision.preview} />
        </blockquote>
      )}
      {remote ? (
        <Button size="sm" variant="outline" onClick={open}>
          {COPY.remote}
        </Button>
      ) : item.followNotice && task ? (
        <Button
          variant="outline"
          size="sm"
          icon={ArrowUpRight}
          onClick={() => shell.openEvidence({ agentId: item.followNotice!.agentId, sessionId: task.id, noticeId: item.followNotice!.id })}>
          {EVIDENCE_COPY.manage}
        </Button>
      ) : item.replyId && task ? (
        <>
          <Button variant="primary" size="sm" onClick={() => review(true)}>
            {COPY.review}
          </Button>
          {reply && <SourceReplyDialog shell={shell} target={{ id: item.replyId, sessionId: task.id }} onClose={() => review(false)} />}
        </>
      ) : (
        <>
          {!enabled && <div role="status">{COPY.offline}</div>}
          {item.projectId && !item.projectAction && entry.category === 'decision' ? (
            <LeadReview approvalId={entry.targetId} id={item.projectId} sessionId={entry.sessionId} shell={shell} />
          ) : (
            task && <WorkbenchDecision shell={shell} task={task} approvalId={entry.targetId} emphasis onOpenSession={open} />
          )}
          {!task && !entry.itemId && !entry.automationId && !entry.roomId && !item.projectId && <p>{COPY.gone}</p>}
          <div className="inbox-actions">
            {settle && (
              <Button
                size="sm"
                variant="outline"
                icon={Check}
                disabled={!enabled || !shell.access.scopes.has('run')}
                onClick={() => ask(true)}>
                {COPY.unknown}
              </Button>
            )}
            {!item.projectAction && !isActionRequiredEntry(entry) && (
              <Button size="sm" disabled={!enabled} variant="outline" onClick={markRead}>
                {COPY.read}
              </Button>
            )}
            {(task || entry.itemId || entry.automationId || entry.roomId || item.projectId) && (
              <Button variant="ghost" size="sm" icon={ArrowUpRight} onClick={open}>
                {item.roomDecisionId ? COPY.answerInRoom : item.projectId ? COPY.project : task ? COPY.open : COPY.view}
              </Button>
            )}
          </div>
        </>
      )}
      {confirm && (
        <Dialog
          open
          secure
          onClose={() => ask(false)}
          title={COPY.confirm}
          footer={
            <>
              <Button variant="ghost" onClick={() => ask(false)}>
                {COPY.cancel}
              </Button>
              <Button variant="primary" disabled={busy || !enabled} onClick={() => void checked()}>
                {COPY.unknown}
              </Button>
            </>
          }>
          {COPY.reason}
          {error && <p role="alert">{error}</p>}
        </Dialog>
      )}
    </div>
  )
}

export default function WorkInbox({ shell }: { shell: ShellState }) {
  const { inbox: items, route, phone, onStage, ownHostId, visitInbox } = shell
  const now = useHostNow()
  const detail = useRef<HTMLElement>(null)
  const initial = route.inboxKey
  const [position, place] = useState(0)
  const [chosen, choose] = useState(initial)
  const [shown, setShown] = useState(!!initial)
  const exact = items.findIndex(item => item.key === chosen)
  const current = items[exact < 0 ? Math.min(position, items.length - 1) : exact]
  const currentKey = current?.key
  const currentHost = current?.hostId
  if (exact >= 0 && position !== exact) place(exact)
  if (exact < 0 && currentKey && onStage) choose(currentKey)
  // Only advance a remote detail after the previous item disappears, never just for opening the list.
  const previous = useRef(initial)
  useLayoutEffect(() => {
    if (!onStage || !currentKey) return
    const before = previous.current
    previous.current = currentKey
    if (before && before !== currentKey && currentHost && currentHost !== ownHostId && (!phone || shown)) visitInbox(currentKey)
  }, [currentKey, currentHost, onStage, ownHostId, visitInbox, phone, shown])
  const focus = phone && shown && !!current
  useBackLayer(focus && shell.onStage, () => setShown(false))
  useEffect(() => {
    if (onStage && currentKey && (!phone || shown)) {
      detail.current?.scrollTo(0, 0)
      detail.current?.focus({ preventScroll: true })
    }
  }, [currentKey, phone, shown, onStage])
  const grid = useRef<HTMLDivElement>(null)
  const saved = shell.preferences.inboxListWidth
  const stage = shell.windowWidth - shell.panelLeft - shell.quickChatBeside
  const width = inboxListWidth(saved, stage)
  const resizeList = usePanelResize({
    width,
    min: INBOX_LIST_MIN,
    max: inboxListMax(stage),
    paint(next, phase) {
      const style = grid.current?.style
      // Left unchanged, the list goes back to its share of the page or to the saved width the page has no room for.
      const kept = phase === 'commit' && next === width ? saved : next
      if (kept === undefined) style?.removeProperty('--inbox-list-width')
      else style?.setProperty('--inbox-list-width', kept + 'px')
    },
    save: next => setPreference('inboxListWidth', next),
  })
  const back = () => {
    if (focus) setShown(false)
    else shell.leaveInbox()
  }
  const header = (
    <div className="inbox-head">
      <IconButton label={focus ? COPY.list : COPY.back} icon={phone ? ChevronLeft : ArrowLeft} onClick={back} />
      <h1>{COPY.title}</h1>
      <span>{formatNumber(shell.inboxCount)}</span>
      <IconButton size="sm" icon={RefreshCw} label={COPY.refresh} onClick={() => void shell.refresh()} />
    </div>
  )
  return (
    <>
      {phone ? header : shell.titleSlot ? createPortal(header, shell.titleSlot) : null}
      {!items.length ? (
        <div className="inbox-empty">
          <Inbox size={28} />
          <h2>{COPY.empty}</h2>
        </div>
      ) : (
        <div ref={grid} className="inbox-grid" style={saved === undefined ? undefined : { '--inbox-list-width': saved + 'px' }}>
          {!focus && (
            <nav aria-label={COPY.title} className="inbox-list">
              {items.map(item => {
                const entry = item.notification
                const Glyph = item.replyId ? MessageSquare : entry.category === 'problem' ? TriangleAlert : Flag
                return (
                  <button
                    type="button"
                    key={item.key}
                    data-inbox-host={item.hostId}
                    data-inbox-decision={entry.category === 'decision' ? entry.sessionId : undefined}
                    aria-current={current?.key === item.key ? 'true' : undefined}
                    onClick={() => {
                      if (item.hostId && item.hostId !== ownHostId) visitInbox(item.key)
                      else {
                        choose(item.key)
                        setShown(true)
                      }
                    }}>
                    <Glyph aria-hidden="true" size={15} />
                    <span>
                      <strong>
                        <VisibleText text={entry.sessionTitle || entry.agentName || label(item)} />
                      </strong>
                      <small>{label(item)}</small>
                      <small>
                        <VisibleText
                          text={[computerOf(item, shell), entry.projectName, entry.at && notificationRelativeTime(entry.at, now)]
                            .filter(Boolean)
                            .join(' · ')}
                        />
                      </small>
                    </span>
                  </button>
                )
              })}
            </nav>
          )}
          {!phone && (
            <ResizeHandle
              className="inbox-resize"
              label={COPY.listWidth}
              {...resizeList}
              edge="end"
              onReset={() => setPreference('inboxListWidth', undefined)}
            />
          )}
          {current && (!phone || focus) && (
            <section ref={detail} className="inbox-preview" tabIndex={-1} aria-label={COPY.view}>
              <Review key={current.key + ':' + current.notification.eventId} shell={shell} item={current} />
            </section>
          )}
        </div>
      )}
    </>
  )
}
