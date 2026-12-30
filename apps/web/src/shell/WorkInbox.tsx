import { Fragment, useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react'
import { createPortal } from 'react-dom'
import {
  ArrowUpRight,
  CornerUpLeft,
  Check,
  ChevronLeft,
  Flag,
  Inbox,
  MessageSquare,
  RefreshCw,
  TriangleAlert,
  FileCheck,
  CircleHelp,
  ShieldCheck,
} from 'lucide-react'
import { Button, Dialog, IconButton, ResizeHandle } from '@latch-code/ui'
import { isActionRequiredEntry, notificationRelativeTime } from '../core/notificationCenter.ts'
import { useHostNow } from '../core/hostClock.ts'
import { useBackLayer } from '../hooks/backStack.ts'
import { ApiError, errorMessage } from '../core/api.ts'
import { attend, checkSettle, openedSettle } from '../core/attend.ts'
import { findNeedsYou, inboxGroup, type NeedsYouItem } from '../core/needsYou.ts'
import type { TaskSummary } from '@latch-code/protocol'
import { defineCopy, formatNumber, plural } from '../core/i18n.ts'
import { VisibleText } from '../components/VisibleText.tsx'
import { EVIDENCE_COPY } from '../agents/collaboration/evidence.ts'
import { SourceReplyDialog } from '../agents/SourceReplies.tsx'
import { setPreference } from '../preferences.ts'
import { needsYouTitle, needsYouWords } from './needsYouWords.ts'
import { INBOX_LIST_MIN, inboxListMax, inboxListWidth } from './panelLayout.ts'
import { usePanelResize } from './usePanelResize.ts'
import type { ShellState } from './useShellLayout.tsx'
import { WorkbenchDecision } from './WorkbenchDecision.tsx'
import { CoordinatorDecision } from './CoordinatorDecision.tsx'
import { useProjectController, type ProjectBuffers } from './useProjectController.ts'
import '../styles/lazy/inbox.css'

const COPY = defineCopy(
  {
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
    review: '查看并编辑回复',
    refresh: '刷新',
    decision: '需要你确认',
    check: '需要核对',
    result: '结果和提议',
    returnToWork: '回到刚才的工作',
    pending: (n: number) => `${formatNumber(n)} 项待处理`,
    unknown: '已核对结果',
    confirm: '确认已核对执行结果？',
    reason: '这会移除本次结果未知的提醒，不会重新执行，也不会把任务标为成功。请先核对文件或外部操作的真实结果。',
    cancel: '取消',
    remote: '前往所属电脑',
    here: '本机',
    gone: '该请求已结束或当前不可见。',
    offline: '电脑已断开，重新连接后可以继续。',
    project: '在项目中处理',
    agentHome: '在它的主页处理',
  },
  {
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
    review: 'Review and edit reply',
    refresh: 'Refresh',
    decision: 'Decisions',
    check: 'Needs checking',
    result: 'Results and proposals',
    returnToWork: 'Back to your work',
    pending: (n: number) => plural(n, { one: '{n} pending item', other: '{n} pending items' }),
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
    agentHome: 'Handle on its Home',
  },
)
/** The computer is named only where there are several to tell apart, and always on an entry of another one. */
function computerOf(item: NeedsYouItem, shell: ShellState) {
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
/** One conversation of the thing: its requests, and what settles a run that ended without an answer. */
function SessionReview({
  item,
  task,
  shell,
  enabled,
  onOpen,
}: {
  item: NeedsYouItem
  task: TaskSummary
  shell: ShellState
  enabled: boolean
  onOpen: () => void
}) {
  // Asked about one ended run: a newer one under the open dialog closes it, and is never marked in its place.
  const [asking, ask] = useState<string>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const settle = checkSettle(task)
  const confirm = settle !== undefined && asking === settle
  const asked = item.notices.filter(notice => notice.sessionId === task.id && notice.category === 'decision')
  const checked = async () => {
    if (!confirm || busy) return
    setBusy(true)
    try {
      await attend(shell.api, task.id, { settle, checked: true })
      ask(undefined)
      await shell.refresh()
    } catch (cause) {
      setError(errorMessage(cause))
    } finally {
      setBusy(false)
    }
  }
  return (
    <>
      <WorkbenchDecision
        shell={shell}
        task={task}
        // Several requests of one conversation are stepped through on its card, the oldest first.
        approvalId={asked.length === 1 ? asked[0]!.targetId : undefined}
        emphasis
        onOpenSession={onOpen}
      />
      {settle && (
        <div className="inbox-actions">
          <Button
            size="sm"
            variant="outline"
            icon={Check}
            disabled={!enabled || !shell.access.scopes.has('run')}
            onClick={() => ask(settle)}>
            {COPY.unknown}
          </Button>
        </div>
      )}
      {confirm && (
        <Dialog
          open
          secure
          onClose={() => ask(undefined)}
          title={COPY.confirm}
          footer={
            <>
              <Button variant="ghost" onClick={() => ask(undefined)}>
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
    </>
  )
}
function Review({ item, shell }: { item: NeedsYouItem; shell: ShellState }) {
  const { notification: entry, hostId } = item
  const remote = !!hostId && hostId !== shell.ownHostId
  const byId = (id: string) => shell.snapshot.tasks.find(t => t.id === id)
  const waiting = remote ? [] : [...new Set([...item.sessions, ...(entry.sessionId ? [entry.sessionId] : [])])]
  const tasks = waiting.flatMap(id => byId(id) ?? [])
  const task = tasks.length === 1 ? tasks[0] : undefined
  const [reply, review] = useState(false)
  const [marking, setMarking] = useState(false)
  const [error, setError] = useState('')
  // A notice of another computer carries this window's ID for it; that computer's own page knows it by the bare one.
  const eventIdHere = (eventId: string, from: string | undefined) =>
    from && eventId.startsWith('host:' + from + ':') ? eventId.slice(from.length + 6) : eventId
  const enabled = shell.connection === 'connected' && shell.onStage
  const readable = item.notices.filter(notice => !isActionRequiredEntry(notice))
  /** A failure the Host still holds although this device has no notice left of it (muted, or read before it was settled). */
  const failures = tasks.filter(t => openedSettle(t) !== undefined && !readable.some(notice => notice.sessionId === t.id))
  // Only the Host can let one of those go, and only for a device that may tell it so.
  const clearable = shell.access.legacy || shell.access.scopes.has('view') ? failures : []
  const markRead = async () => {
    if (marking) return
    for (const notice of readable) {
      if (shell.layer && notice.hostId) shell.frame?.markInboxRead?.(notice.eventId)
      shell.markNotificationRead(eventIdHere(notice.eventId, notice.hostId))
    }
    if (!clearable.length) return
    setMarking(true)
    setError('')
    const answers = await Promise.allSettled(clearable.map(t => attend(shell.api, t.id, { settle: openedSettle(t)!, opened: true })))
    // A newer result in its place is no failure to mark this one: the list shows it next.
    const refused = answers.find(
      answer => answer.status === 'rejected' && !(answer.reason instanceof ApiError && answer.reason.code === 'attend-stale'),
    )
    if (refused?.status === 'rejected') setError(errorMessage(refused.reason))
    await Promise.resolve(shell.refresh()).catch(() => {})
    setMarking(false)
  }
  const openTask = (id: string) => {
    const notice = item.notices.find(row => row.sessionId === id) ?? { ...entry, sessionId: id }
    shell.openNotification({ ...notice, eventId: eventIdHere(notice.eventId, notice.hostId) })
  }
  const itemId = item.itemId ?? entry.itemId
  const open = () => {
    if (remote) return shell.visitInbox(item.key)
    if (item.projectId) {
      const action = item.projectAction
      if (action?.kind === 'governance') return shell.showProject(item.projectId, undefined, 'governance')
      return shell.showProject(item.projectId, action && 'itemId' in action ? action.itemId : undefined)
    }
    if (item.kind === 'proposals' || item.kind === 'reach') return shell.openMyAgent({ id: item.agents[0]!, tab: 'home' })
    if (item.chat) return shell.choose(item.chat)
    if (entry.roomId)
      return shell.openAgentRoom(
        entry.roomId,
        entry.sessionId ? { sessionId: entry.sessionId, ...(entry.targetId ? { approvalId: entry.targetId } : {}) } : undefined,
        item.roomDecisionId,
      )
    if (itemId && !task) return shell.openItem(itemId)
    if (entry.automationId && !task) return shell.openAgentSchedules()
    if (task) return openTask(task.id)
    if (item.sessions[0]) return shell.choose(item.sessions[0])
  }
  const decision =
    !remote && item.roomDecisionId
      ? shell.snapshot.agentRooms?.find(r => r.id === entry.roomId && r.decision?.id === item.roomDecisionId)?.decision
      : undefined
  const title = needsYouTitle(item)
  const scope = [computerOf(item, shell), entry.projectName, entry.agentName].filter(Boolean).join(' · ')
  const agentHome = item.kind === 'proposals' || item.kind === 'reach'
  const reachable = task || itemId || entry.automationId || entry.roomId || item.projectId || item.chat || item.sessions.length || agentHome
  return (
    <div className="inbox-detail">
      <div className="inbox-kicker">
        <VisibleText text={scope} />
      </div>
      <h2>
        <VisibleText text={title} />
      </h2>
      <p data-alert={entry.risk === 'elevated' ? '' : undefined}>{needsYouWords(item)}</p>
      {decision?.preview && (
        <blockquote className="collab-quote">
          <VisibleText text={decision.preview} />
        </blockquote>
      )}
      {remote ? (
        <Button size="sm" variant="outline" onClick={open}>
          {COPY.remote}
        </Button>
      ) : item.follow && task ? (
        <Button
          variant="outline"
          size="sm"
          icon={ArrowUpRight}
          onClick={() => shell.openEvidence({ agentId: item.follow!.agentId, sessionId: task.id, noticeId: item.follow!.id })}>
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
            tasks.map(t => (
              <SessionReview
                key={t.id}
                item={item}
                task={t}
                shell={shell}
                enabled={enabled}
                onOpen={() =>
                  entry.roomId && tasks.length > 1
                    ? shell.openAgentRoom(entry.roomId, { sessionId: t.id })
                    : entry.roomId
                      ? open()
                      : openTask(t.id)
                }
              />
            ))
          )}
          {!reachable && <p>{COPY.gone}</p>}
          <div className="inbox-actions">
            {!item.projectAction && (readable.length > 0 || clearable.length > 0) && (
              <Button size="sm" disabled={!enabled || marking} variant="outline" onClick={() => void markRead()}>
                {COPY.read}
              </Button>
            )}
            {reachable && (
              <Button variant="ghost" size="sm" icon={ArrowUpRight} onClick={open}>
                {agentHome
                  ? COPY.agentHome
                  : item.roomDecisionId
                    ? COPY.answerInRoom
                    : item.projectId
                      ? COPY.project
                      : task || item.chat
                        ? COPY.open
                        : COPY.view}
              </Button>
            )}
          </div>
          {error && (
            <p role="alert" data-alert="">
              {error}
            </p>
          )}
        </>
      )}
    </div>
  )
}

export default function WorkInbox({ shell }: { shell: ShellState }) {
  const { needsYou: items, route, phone, onStage, ownHostId, visitInbox, rememberInboxItem } = shell
  const now = useHostNow()
  const detail = useRef<HTMLElement>(null)
  const initial = route.inboxKey
  const [position, place] = useState(0)
  const [shown, setShown] = useState(!!initial)
  const found = findNeedsYou(items, initial)
  const exact = found ? items.indexOf(found) : -1
  const current = items[exact < 0 ? Math.min(position, items.length - 1) : exact]
  const currentKey = current?.key
  const currentHost = current?.hostId
  if (exact >= 0 && position !== exact) place(exact)
  if (!currentKey && position !== 0) place(0)
  if (!currentKey && shown) setShown(false)
  const inList = useRef(false)
  const list = useRef<HTMLElement>(null)
  const select = (item: NeedsYouItem) => {
    if (item.hostId && item.hostId !== ownHostId) visitInbox(item.key)
    else {
      rememberInboxItem(item.key)
      setShown(true)
    }
  }
  const step = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.defaultPrevented || event.nativeEvent.isComposing || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
    const target = event.target
    if (!(target instanceof HTMLElement) || (!list.current?.contains(target) && target !== detail.current)) return
    const buttons = list.current?.querySelectorAll<HTMLButtonElement>('button[data-group]')
    if (!buttons) return
    const index = Array.from(buttons).findIndex(button => button.contains(target))
    const here = index === -1 ? items.indexOf(current) : index
    const next = here + (event.key === 'ArrowDown' ? 1 : -1)
    event.preventDefault()
    if (!items[next]) return
    buttons[next]?.focus({ preventScroll: true })
    buttons[next]?.scrollIntoView({ block: 'nearest' })
    inList.current = true
    select(items[next])
  }
  // An empty queue ends the sequence. A later arrival may be previewed here, but cannot move the
  // person to a different computer until they open it.
  const previous = useRef(initial)
  useLayoutEffect(() => {
    if (!onStage) return
    const before = previous.current
    previous.current = currentKey
    if (!currentKey || (phone && !shown)) return
    if (currentHost && currentHost !== ownHostId && before && before !== currentKey) visitInbox(currentKey)
    else if (currentKey !== initial) rememberInboxItem(currentKey)
  }, [currentKey, currentHost, initial, onStage, ownHostId, visitInbox, phone, shown, rememberInboxItem])
  const focus = phone && shown && !!current
  const backToList = () => {
    inList.current = true
    setShown(false)
  }
  useBackLayer(focus && shell.onStage, backToList)
  const wasEmpty = useRef(false)
  useEffect(() => {
    if (!onStage) return
    const arriving = wasEmpty.current
    wasEmpty.current = !currentKey
    if (!currentKey || arriving) {
      inList.current = false
      return
    }
    const selected = list.current?.querySelector<HTMLButtonElement>('[aria-current]')
    selected?.scrollIntoView({ block: 'nearest' })
    if (!phone || shown) {
      detail.current?.scrollTo(0, 0)
      if (!inList.current) detail.current?.focus({ preventScroll: true })
      else selected?.focus({ preventScroll: true })
    } else if (inList.current) selected?.focus({ preventScroll: true })
    inList.current = false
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
    if (focus) backToList()
    else shell.leaveInbox()
  }
  const header = (
    <div className="inbox-head">
      {phone && <IconButton label={focus ? COPY.list : COPY.back} icon={ChevronLeft} onClick={back} />}
      <h1>{COPY.title}</h1>
      <span className="inbox-head-count" aria-live="polite">
        {COPY.pending(shell.inboxCount)}
      </span>
      <IconButton size="sm" icon={RefreshCw} label={COPY.refresh} onClick={() => void shell.refresh()} />
      {!phone && (
        <Button size="xs" variant="ghost" icon={CornerUpLeft} onClick={back}>
          {COPY.back}
        </Button>
      )}
    </div>
  )
  return (
    <>
      {phone ? header : shell.titleSlot ? createPortal(header, shell.titleSlot) : null}
      {!items.length ? (
        <div className="inbox-empty">
          <Inbox size={28} />
          <h2>{COPY.empty}</h2>
          <Button size="sm" variant="outline" onClick={shell.leaveInbox}>
            {COPY.returnToWork}
          </Button>
        </div>
      ) : (
        <div
          ref={grid}
          className="inbox-grid"
          onKeyDown={step}
          style={saved === undefined ? undefined : { '--inbox-list-width': saved + 'px' }}>
          {!focus && (
            <nav ref={list} aria-label={COPY.title} className="inbox-list">
              {items.map((item, index) => {
                const entry = item.notification
                const group = inboxGroup(item)
                const first = index === 0 || inboxGroup(items[index - 1]) !== group
                const Glyph =
                  group === 'result'
                    ? FileCheck
                    : group === 'check'
                      ? TriangleAlert
                      : item.replyId || entry.roomId
                        ? MessageSquare
                        : entry.kind === 'question'
                          ? CircleHelp
                          : entry.kind === 'approval' || entry.kind === 'plan-approval'
                            ? ShieldCheck
                            : Flag
                return (
                  <Fragment key={item.key}>
                    {first && <h2 className="inbox-group">{COPY[group]}</h2>}
                    <button
                      type="button"
                      data-group={group}
                      data-alert={entry.risk === 'elevated' || entry.kind === 'failed' ? '' : undefined}
                      data-inbox-host={item.hostId}
                      data-inbox-decision={entry.category === 'decision' ? item.sessions.join(' ') || undefined : undefined}
                      aria-current={current?.key === item.key ? 'true' : undefined}
                      onClick={() => select(item)}>
                      <Glyph aria-hidden="true" size={15} />
                      <span>
                        <strong>
                          <VisibleText text={needsYouTitle(item)} />
                        </strong>
                        <small>{needsYouWords(item)}</small>
                        <small>
                          <VisibleText
                            text={[computerOf(item, shell), entry.projectName, entry.at && notificationRelativeTime(entry.at, now)]
                              .filter(Boolean)
                              .join(' · ')}
                          />
                        </small>
                      </span>
                    </button>
                  </Fragment>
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
              <Review key={current.key} shell={shell} item={current} />
            </section>
          )}
        </div>
      )}
    </>
  )
}
