import { useLayoutEffect, useMemo, useRef, useState } from 'react'
import {
  AlertTriangle,
  AtSign,
  Bell,
  CheckCheck,
  CheckCircle2,
  CircleAlert,
  Clock,
  GitPullRequest,
  Hand,
  HelpCircle,
  MessagesSquare,
  Users,
} from 'lucide-react'
import type { Approval, ApprovalOption } from '@latch-code/protocol'
import {
  Button,
  CloseGlyph,
  Count,
  EmptyState,
  FilterPills,
  Icon,
  IconButton,
  MOTION,
  Popover,
  SettingsGlyph,
  StatusDot,
  useLayerClose,
  useLayerOpen,
  useLivePrevious,
  usePresence,
  type IconComponent,
} from '@latch-code/ui'
import { hasHiddenCharacters, VisibleText } from '../components/VisibleText.tsx'
import { useArmed } from '../composer/useArmed.ts'
import { approvalCommand, toolHeading } from '../conversation.ts'
import { useTicker } from '../core/hostClock.ts'
import { defineCopy, plural, useLocale } from '../core/i18n.ts'
import {
  filterNotificationEntries,
  isActionRequiredEntry,
  notificationDescription,
  notificationRelativeTime,
  remoteWorkItemOf,
  type NotificationCenterEntry,
  type NotificationFilter,
} from '../core/notificationCenter.ts'
import type { ApprovalGate } from '../core/permissions.ts'
import { effectiveSwitches, useNotificationPreferences } from '../settings/NotificationSettings.tsx'
import type { ShellState } from './useShellLayout.tsx'

const COPY = defineCopy(
  {
    title: '通知',
    notifications: '通知中心',
    markAllRead: '全部已读',
    clearRead: '清空已读',
    settings: '通知设置',
    all: '全部',
    decisions: '需要你',
    problems: '异常',
    ready: '已完成',
    untitled: '未命名会话',
    roomBadge: '聊天室',
    mentionBadge: '@提及',
    dismiss: '移除这条通知',
    markRead: '标为已读',
    read: '已读',
    unread: '未读',
    emptyUnread: '没有未读通知',
    unreadHint: '需要你确认的请求仍在「需要你」中。',
    emptyAllTitle: '暂无新通知',
    emptyAllDetail: '会话完成、出错或需要你确认时会在这里提醒。',
    emptyDecisionTitle: '没有需要你的事项',
    emptyDecisionDetail: '审批、方案确认与提问都会显示在这里。',
    emptyProblemTitle: '没有异常记录',
    emptyProblemDetail: '会话失败、意外中断或结果未知时会显示在这里。',
    emptyReadyTitle: '没有已完成提醒',
    emptyReadyDetail: '后台完成的会话、团队汇总与定时任务会显示在这里。',
    browserEnableHint: '开启浏览器通知，切走标签页也能收到完成与异常提醒',
    browserEnableButton: '允许',
    browserBlockedHint: '浏览器通知已被拦截',
    desktopDisabledHint: '桌面系统通知已关闭',
    openSettings: '去设置',
    tooltipIdle: '通知 · 暂无未读',
    tooltipDecision: (n: number) => `${n} 项需要你`,
    tooltipProblem: (n: number) => `${n} 项异常`,
    tooltipReady: (n: number) => `${n} 个已完成`,
    reject: '拒绝',
    allowOnce: '允许',
    retryDecision: '重试',
    uncertainHint: '结果未知',
    offline: '连接中断，重连后可以处理',
  },
  {
    title: 'Notifications',
    notifications: 'Notification center',
    markAllRead: 'Mark all read',
    clearRead: 'Clear read',
    settings: 'Notification settings',
    all: 'All',
    decisions: 'Needs you',
    problems: 'Errors',
    ready: 'Finished',
    untitled: 'Untitled session',
    roomBadge: 'Room',
    mentionBadge: '@Mention',
    dismiss: 'Dismiss notification',
    markRead: 'Mark as read',
    read: 'Read',
    unread: 'Unread',
    emptyUnread: 'No unread notifications',
    unreadHint: 'Requests waiting for a decision stay under Needs you.',
    emptyAllTitle: 'All caught up',
    emptyAllDetail: 'Finished sessions, errors and pending decisions will appear here.',
    emptyDecisionTitle: 'Nothing waiting on you',
    emptyDecisionDetail: 'Approvals, plan reviews and questions will appear here.',
    emptyProblemTitle: 'No errors',
    emptyProblemDetail: 'Failed sessions, unexpected exits and unverified outcomes appear here.',
    emptyReadyTitle: 'No completed updates',
    emptyReadyDetail: 'Finished sessions, team rounds and scheduled runs appear here.',
    browserEnableHint: 'Allow browser notifications for background finish & error alerts',
    browserEnableButton: 'Allow',
    browserBlockedHint: 'Browser notifications are blocked',
    desktopDisabledHint: 'Desktop notifications are turned off',
    openSettings: 'Settings',
    tooltipIdle: 'Notifications · All caught up',
    tooltipDecision: (n: number) => plural(n, { one: '{n} needs you', other: '{n} need you' }),
    tooltipProblem: (n: number) => `${n} errors`,
    tooltipReady: (n: number) => `${n} finished`,
    reject: 'Reject',
    allowOnce: 'Allow',
    retryDecision: 'Retry',
    uncertainHint: 'Unconfirmed',
    offline: 'Connection lost. You can decide once it is back.',
  },
)

function entryIcon(entry: Pick<NotificationCenterEntry, 'kind' | 'category'>): IconComponent {
  switch (entry.kind) {
    case 'approval':
    case 'plan-approval':
    case 'proposal-ready':
    case 'room-limit':
      return Hand
    case 'question':
      return HelpCircle
    case 'stuck':
      return AlertTriangle
    case 'failed':
    case 'unknown-outcome':
    case 'schedule-paused':
      return CircleAlert
    case 'schedule-result':
      return Clock
    case 'team-ready':
      return Users
    case 'pr-feedback':
      return GitPullRequest
    case 'room-mention':
      return AtSign
    case 'room-ready':
      return MessagesSquare
    case 'completed':
      return CheckCircle2
  }
}

export interface InlineApprovalView {
  subject: string
  mono: boolean
  /**
   * The arguments of a call that reports no command, as the Harness sent them: the heading alone may name only the
   * tool, and the row must show all of what 允许 lets through. Set only when the row offers its buttons.
   */
  detail?: string
  /** True only when this is an ordinary local approval whose whole request is shown in the row, without diffs or hidden text. */
  inlineEligible: boolean
  rejectOption?: ApprovalOption
  allowOption?: ApprovalOption
}

const MAX_INLINE_SUBJECT_CHARS = 100
const MAX_INLINE_ARGUMENT_CHARS = 140

/**
 * Summarizes a live local approval on this Host for the Notification Center row, and determines whether inline
 * `拒绝` / `允许` buttons are safe to offer without opening the full drawer (never for elevated R2, plans, file diffs,
 * hidden/bidi characters, or multi-line / truncated commands). A row with buttons draws its request wrapped and whole
 * (`data-wrap`), and a call without a command adds its arguments (`detail`): nothing 允许 covers is cut or left out.
 */
export function resolveInlineApproval(approval: Approval, gate: ApprovalGate): InlineApprovalView | undefined {
  if (approval.plan || approval.tool?.plan) return undefined
  const diffs = approval.tool?.diffs ?? []
  const hidden =
    [approval.toolName, approval.reason, approval.subagent, approval.arguments, approval.tool?.input].some(hasHiddenCharacters)
    || diffs.some(diff => hasHiddenCharacters(diff.path) || hasHiddenCharacters(diff.newText) || hasHiddenCharacters(diff.oldText))
  const cmd = approvalCommand(approval.tool, approval.arguments)
  const heading = toolHeading(approval.tool, approval.toolName, Boolean(approval.advisory))
  const rawSubject = cmd ? cmd.command.trim() : heading.trim()
  const firstLine = rawSubject.split(/\r?\n/u)[0]?.trim() ?? ''
  if (!firstLine) return undefined
  const singleLineCommand =
    cmd !== undefined
    && !cmd.reported.includes('\n')
    && !cmd.reported.includes('\r')
    && !cmd.command.includes('\n')
    && !cmd.command.includes('\r')
    && firstLine.length <= MAX_INLINE_SUBJECT_CHARS
  const rawArgs = approval.tool?.input ?? approval.arguments ?? ''
  const singleLineTool =
    cmd === undefined
    && !rawSubject.includes('\n')
    && !rawSubject.includes('\r')
    && firstLine.length <= MAX_INLINE_SUBJECT_CHARS
    && !rawArgs.includes('\n')
    && !rawArgs.includes('\r')
    && rawArgs.length <= MAX_INLINE_ARGUMENT_CHARS
  const ordinary = !(approval.risk === 'R2' && !approval.advisory)
  const inlineEligible = ordinary && !hidden && diffs.length === 0 && (singleLineCommand || singleLineTool)
  const shownArgs = cmd === undefined ? rawArgs.trim() : ''
  const rejectOption = gate.options.find(option => option.kind === 'reject_once')
  const allowOption = gate.options.find(option => option.kind === 'allow_once')
  const displaySubject =
    firstLine.length <= MAX_INLINE_SUBJECT_CHARS && !rawSubject.includes('\n')
      ? firstLine
      : `${[...firstLine]
          .slice(0, MAX_INLINE_SUBJECT_CHARS - 1)
          .join('')
          .trimEnd()}…`
  const offered = inlineEligible && Boolean(rejectOption || allowOption)
  return {
    subject: displaySubject,
    mono: cmd !== undefined,
    ...(offered && shownArgs && shownArgs !== '{}' ? { detail: shownArgs } : {}),
    inlineEligible: offered,
    ...(rejectOption ? { rejectOption } : {}),
    ...(allowOption ? { allowOption } : {}),
  }
}

/**
 * The place whose row takes focus once the row that held it has left the list: the row that moved up into its place,
 * or the last row when it was the last. `undefined` while the row is still listed; -1 when no row is left.
 */
export function focusSlotAfterLeave(rowIds: readonly string[], last: { eventId: string; slot: number } | undefined): number | undefined {
  if (!last || rowIds.includes(last.eventId)) return undefined
  return Math.min(last.slot, rowIds.length - 1)
}

function InlineApprovalActions({
  approval,
  view,
  explicit,
  shell,
  slot,
}: {
  approval: Approval
  view: InlineApprovalView
  explicit: boolean
  shell: ShellState
  /** Where the row stands in the list: a row that moved under the pointer arms again, as a new request does. */
  slot: number
}) {
  const armed = useArmed(`${approval.id}\n${slot}`)
  const busy = shell.approvalBusy.get(approval.id)
  const uncertain = shell.approvalStatuses.get(approval.id)?.uncertain
  const offline = shell.connection !== 'connected'
  const disabled = !armed || busy !== undefined || offline
  // A disabled button stays focusable, so its tooltip can say what it waits for.
  const why = offline ? { tooltip: COPY.offline } : {}

  if (uncertain) {
    return (
      <div className="notif-row-inline-actions" data-arming={!armed ? '' : undefined}>
        <span className="notif-row-uncertain">{COPY.uncertainHint}</span>
        <Button
          size="xs"
          variant="outline"
          disabled={disabled || !shell.canRetryApproval(uncertain)}
          {...why}
          onClick={() => {
            void shell.decide(approval, uncertain.decision, uncertain.optionId, uncertain.note, true)
          }}>
          {COPY.retryDecision}
        </Button>
      </div>
    )
  }

  return (
    <div className="notif-row-inline-actions" data-arming={!armed ? '' : undefined}>
      {view.rejectOption && (
        <Button
          size="xs"
          variant="outline"
          loading={busy === view.rejectOption.id}
          disabled={disabled}
          {...why}
          onClick={() => {
            void shell.decide(approval, 'reject', explicit ? view.rejectOption!.id : undefined)
          }}>
          {COPY.reject}
        </Button>
      )}
      {view.allowOption && (
        <Button
          size="xs"
          variant="secondary"
          loading={busy === view.allowOption.id}
          disabled={disabled}
          {...why}
          onClick={() => {
            void shell.decide(approval, 'allow', explicit ? view.allowOption!.id : undefined)
          }}>
          {COPY.allowOnce}
        </Button>
      )}
    </div>
  )
}

function NotificationCenterBody({ shell }: { shell: ShellState }) {
  useLocale()
  const close = useLayerClose()
  const [filter, setFilter] = useState<NotificationFilter>('all')
  const {
    notificationCenter,
    openNotification,
    dismissNotification,
    markAllNotificationsRead,
    clearReadNotifications,
    openSettings,
    entries,
    snapshot,
  } = shell
  const hasClearableRead = notificationCenter.entries.some(entry => !isActionRequiredEntry(entry) && !entry.unread)
  const approvalsById = useMemo(() => new Map(snapshot.approvals.map(item => [item.id, item])), [snapshot.approvals])
  const prefs = useNotificationPreferences(snapshot.device.id)
  const shownPrefs = prefs.value ? effectiveSwitches(prefs.value, prefs.desktop) : undefined
  const desktopAllOff =
    prefs.desktop
    && prefs.value?.supported === true
    && prefs.value.consent === 'accepted'
    && shownPrefs !== undefined
    && !shownPrefs.approval
    && !shownPrefs.completion
    && !shownPrefs.failure

  const [reading, setReading] = useState<{ eventId: string; slot: number }>()
  const filtered = filterNotificationEntries(notificationCenter.entries, filter, reading)
  const listRef = useRef<HTMLDivElement>(null)
  /** The row focus was last in. */
  const focusedRow = useRef<{ eventId: string; slot: number }>(undefined)
  const rowKeys = filtered.map(entry => entry.eventId).join('\n')
  // A row decided or dismissed from the keyboard leaves under its own button. Focus moves to the row that took its
  // place, or to the list, so the next key still lands in the notifications and not on the page behind them.
  useLayoutEffect(() => {
    const list = listRef.current
    const slot = focusSlotAfterLeave(rowKeys ? rowKeys.split('\n') : [], focusedRow.current)
    if (!list || slot === undefined) return
    focusedRow.current = undefined
    if (document.activeElement && document.activeElement !== document.body) return
    const next = list.querySelectorAll<HTMLElement>('.notif-row')[slot]?.querySelector<HTMLElement>('button') ?? list
    next.focus()
  }, [rowKeys])
  const canOpenSettings = entries.includes('settings')
  // 「3 分钟前」 moves on while the list stays open.
  const nowMs = useTicker('minute')

  const filterOptions = [
    { value: 'all' as const, label: COPY.all },
    {
      value: 'unread' as const,
      label: notificationCenter.unreadCount > 0 ? `${COPY.unread} ${notificationCenter.unreadCount}` : COPY.unread,
    },
    {
      value: 'decision' as const,
      label: notificationCenter.decisionCount > 0 ? `${COPY.decisions} ${notificationCenter.decisionCount}` : COPY.decisions,
    },
    {
      value: 'problem' as const,
      label: notificationCenter.problemCount > 0 ? `${COPY.problems} ${notificationCenter.problemCount}` : COPY.problems,
    },
    {
      value: 'ready' as const,
      label: notificationCenter.readyUnreadCount > 0 ? `${COPY.ready} ${notificationCenter.readyUnreadCount}` : COPY.ready,
    },
  ]

  const emptyCopy =
    filter === 'unread'
      ? { title: COPY.emptyUnread, detail: COPY.unreadHint }
      : filter === 'decision'
        ? { title: COPY.emptyDecisionTitle, detail: COPY.emptyDecisionDetail }
        : filter === 'problem'
          ? { title: COPY.emptyProblemTitle, detail: COPY.emptyProblemDetail }
          : filter === 'ready'
            ? { title: COPY.emptyReadyTitle, detail: COPY.emptyReadyDetail }
            : { title: COPY.emptyAllTitle, detail: COPY.emptyAllDetail }

  /** The 待办 a delegation on a work computer opens, while this device still lists it. */
  const remoteItem = (entry: NotificationCenterEntry): string | undefined => {
    const itemId = remoteWorkItemOf(entry)
    return itemId && snapshot.items?.some(item => item.id === itemId) ? itemId : undefined
  }

  /**
   * Where a row leads: its chat room, its session, the 待办 of a delegation on a work computer, or the schedules for a
   * scheduled task's run; a row with none is not a button.
   */
  const leadsTo = (
    entry: NotificationCenterEntry,
  ): 'remote-room' | 'remote-session' | 'room' | 'session' | 'item' | 'schedules' | undefined =>
    entry.hostId && entry.roomId
      ? 'remote-room'
      : entry.hostId && entry.sessionId
        ? 'remote-session'
        : entry.roomId && shell.entries.includes('agents') && snapshot.agentRooms?.some(room => room.id === entry.roomId && !room.archived)
          ? 'room'
          : entry.sessionId
            ? 'session'
            : remoteItem(entry)
              ? 'item'
              : entry.automationId && shell.entries.includes('agents')
                ? 'schedules'
                : undefined

  const handleOpen = (entry: NotificationCenterEntry) => {
    const place = leadsTo(entry)
    if (place === undefined) return
    close()
    if (place === 'remote-room' && entry.hostId && entry.roomId) {
      shell.markNotificationRead(entry.eventId)
      shell.navigateComputer(entry.hostId, { kind: 'room', roomId: entry.roomId })
      return
    }
    if (place === 'remote-session' && entry.hostId && entry.sessionId) {
      shell.markNotificationRead(entry.eventId)
      shell.openRemoteSession(entry.hostId, entry.sessionId)
      return
    }
    if (place === 'room' || place === 'session') {
      // Local room or session: `openNotification` marks read, dismisses floating toasts, and navigates to the exact target.
      openNotification(entry)
      return
    }
    shell.markNotificationRead(entry.eventId)
    if (place === 'item') {
      shell.openWorkItem(remoteItem(entry)!)
      return
    }
    shell.setRoute({ entry: 'agents', schedules: true })
  }

  const headerActions = (
    <div className="notif-center-actions">
      {notificationCenter.unreadCount > 0 ? (
        <Button size="xs" variant="ghost" icon={CheckCheck} onClick={markAllNotificationsRead}>
          {COPY.markAllRead}
        </Button>
      ) : (
        hasClearableRead && (
          <Button size="xs" variant="ghost" onClick={clearReadNotifications}>
            {COPY.clearRead}
          </Button>
        )
      )}
      {canOpenSettings && (
        <IconButton
          size="xs"
          label={COPY.settings}
          icon={SettingsGlyph}
          onClick={() => {
            close()
            openSettings('general')
          }}
        />
      )}
    </div>
  )

  return (
    <div className="notif-center" data-testid="notification-center">
      {!shell.phone && (
        <div className="notif-center-head">
          <div className="notif-center-title-group">
            <h2 className="notif-center-title">{COPY.title}</h2>
            {notificationCenter.badgeCount > 0 && (
              <Count
                tone={notificationCenter.decisionCount > 0 || notificationCenter.problemCount > 0 ? 'warn' : 'strong'}
                value={notificationCenter.badgeCount}
              />
            )}
          </div>
          {headerActions}
        </div>
      )}

      <div className="notif-center-filters" data-phone={shell.phone ? '' : undefined}>
        <FilterPills<NotificationFilter>
          label={COPY.notifications}
          value={filter}
          options={filterOptions}
          onValueChange={next => {
            setReading(undefined)
            setFilter(next)
          }}
        />
        {shell.phone && (notificationCenter.unreadCount > 0 || hasClearableRead || canOpenSettings) && headerActions}
      </div>

      <div ref={listRef} className="notif-center-list" role="list" tabIndex={-1}>
        {filtered.length === 0 ? (
          <div className="notif-center-empty">
            <EmptyState title={emptyCopy.title} description={emptyCopy.detail} />
          </div>
        ) : (
          filtered.map((entry, slot) => {
            const Glyph = entryIcon(entry)
            const timeLabel = notificationRelativeTime(entry.at, nowMs)
            const contextParts = [entry.computerName, entry.projectName, entry.agentName].filter(Boolean)
            const canDismiss = !isActionRequiredEntry(entry)
            const liveApproval =
              !entry.hostId && entry.active && entry.kind === 'approval' && entry.targetId && !remoteWorkItemOf(entry)
                ? approvalsById.get(entry.targetId)
                : undefined
            const approvalGate = liveApproval ? shell.gateFor(liveApproval) : undefined
            const approvalView = liveApproval && approvalGate ? resolveInlineApproval(liveApproval, approvalGate) : undefined
            const excerptText = approvalView ? approvalView.subject : entry.excerpt
            const excerptMono = approvalView?.mono === true
            const secureRow = Boolean(approvalView)
            const body = (
              <>
                <span className="notif-row-icon" data-category={entry.category} data-kind={entry.kind} aria-hidden="true">
                  <Icon icon={Glyph} size={14} />
                </span>
                <span className="notif-row-body">
                  <span className="notif-row-top">
                    <span className="notif-row-heading">
                      <span className="notif-row-title">{entry.sessionTitle || COPY.untitled}</span>
                      {entry.roomId && <span className="notif-row-room-tag">{COPY.roomBadge}</span>}
                      {entry.kind === 'room-mention' && <span className="notif-row-mention-pill">{COPY.mentionBadge}</span>}
                    </span>
                    <span className="notif-row-trail">
                      {entry.unread && (
                        <StatusDot
                          tone={
                            entry.category === 'problem'
                              ? 'err'
                              : entry.category === 'decision' || entry.kind === 'room-mention'
                                ? 'warn'
                                : 'unread'
                          }
                        />
                      )}
                      {timeLabel && <span className="notif-row-time">{timeLabel}</span>}
                    </span>
                  </span>
                  <span className="notif-row-detail">
                    <span className="notif-row-desc" data-category={entry.category} data-kind={entry.kind}>
                      {notificationDescription(entry)}
                    </span>
                    {contextParts.length > 0 && <span className="notif-row-meta">{contextParts.join(' · ')}</span>}
                  </span>
                  {excerptText && (
                    <span className="notif-row-excerpt" data-mono={excerptMono ? '' : undefined} data-wrap={approvalView ? '' : undefined}>
                      <VisibleText text={excerptText} />
                    </span>
                  )}
                  {approvalView?.detail && (
                    <span className="notif-row-excerpt" data-mono="" data-wrap="" data-detail="">
                      <VisibleText text={approvalView.detail} />
                    </span>
                  )}
                </span>
              </>
            )
            return (
              <div
                key={entry.eventId}
                role="listitem"
                className="notif-row"
                data-category={entry.category}
                data-kind={entry.kind}
                data-unread={entry.unread ? '' : undefined}
                data-secure={secureRow ? '' : undefined}
                onFocus={() => {
                  focusedRow.current = { eventId: entry.eventId, slot }
                }}>
                <div className="notif-row-top-wrap">
                  {leadsTo(entry) ? (
                    <button type="button" className="notif-row-main" onClick={() => handleOpen(entry)}>
                      {body}
                    </button>
                  ) : (
                    // Nothing to open: the words stay readable, and 标为已读 is its own button instead of a press that only hides the dot.
                    <div className="notif-row-main" data-static="">
                      {body}
                    </div>
                  )}
                  {canDismiss && (entry.unread || reading?.eventId === entry.eventId) && (filter === 'unread' || !leadsTo(entry)) && (
                    <IconButton
                      size="xs"
                      className="notif-row-dismiss notif-row-mark"
                      label={entry.unread ? COPY.markRead : COPY.read}
                      disabled={!entry.unread}
                      icon={CheckCheck}
                      onClick={() => {
                        if (filter === 'unread') setReading({ eventId: entry.eventId, slot })
                        shell.markNotificationRead(entry.eventId)
                      }}
                    />
                  )}
                  {canDismiss && (
                    <IconButton
                      size="xs"
                      className="notif-row-dismiss"
                      label={COPY.dismiss}
                      icon={CloseGlyph}
                      onClick={() => dismissNotification(entry.eventId)}
                    />
                  )}
                </div>
                {liveApproval && approvalGate && approvalView?.inlineEligible && (
                  <InlineApprovalActions
                    approval={liveApproval}
                    view={approvalView}
                    explicit={approvalGate.explicit}
                    shell={shell}
                    slot={slot}
                  />
                )}
              </div>
            )
          })
        )}
      </div>

      {prefs.browserNeedsPermission && shownPrefs && (
        <div className="notif-center-foot">
          <span className="notif-center-foot-text">{COPY.browserEnableHint}</span>
          <Button
            size="xs"
            variant="primary"
            onClick={() => {
              void prefs.save({ ...shownPrefs, approval: true, completion: true, failure: true })
            }}>
            {COPY.browserEnableButton}
          </Button>
        </div>
      )}
      {!prefs.browserNeedsPermission && (prefs.browserDenied || desktopAllOff) && canOpenSettings && (
        <div className="notif-center-foot">
          <span className="notif-center-foot-text">{prefs.browserDenied ? COPY.browserBlockedHint : COPY.desktopDisabledHint}</span>
          <Button
            size="xs"
            variant="ghost"
            onClick={() => {
              close()
              openSettings('general')
            }}>
            {COPY.openSettings}
          </Button>
        </div>
      )}
    </div>
  )
}

function NotificationCenterGate({ shell }: { shell: ShellState }) {
  const open = useLayerOpen()
  const { present } = usePresence(open !== false, shell.phone ? MOTION.sheetExit : MOTION.enterExit)
  if (!present) return null
  return <NotificationCenterBody shell={shell} />
}

/** Bell button in the title bar / phone header that opens the unified Notification Center popover. */
export function NotificationCenter({ shell, size }: { shell: ShellState; size?: 'lg' }) {
  useLocale()
  const { notificationCenter, setNotificationsOpen } = shell
  const count = notificationCenter.badgeCount
  const previousCount = useLivePrevious(count)
  const parts: string[] = []
  if (notificationCenter.decisionCount > 0) parts.push(COPY.tooltipDecision(notificationCenter.decisionCount))
  if (notificationCenter.problemCount > 0) parts.push(COPY.tooltipProblem(notificationCenter.problemCount))
  if (notificationCenter.readyUnreadCount > 0) parts.push(COPY.tooltipReady(notificationCenter.readyUnreadCount))
  const tooltip = parts.length > 0 ? `${COPY.title} · ${parts.join(' · ')}` : COPY.tooltipIdle
  const badgeTone = notificationCenter.decisionCount > 0 || notificationCenter.problemCount > 0 ? 'warn' : 'strong'
  const sheetTitle =
    count > 0 ? (
      <span className="notif-sheet-title">
        {COPY.title}
        <Count tone={badgeTone} value={count} />
      </span>
    ) : (
      COPY.title
    )

  return (
    <Popover
      label={COPY.notifications}
      title={sheetTitle}
      size="lg"
      align="end"
      side="bottom"
      maxHeight={540}
      onOpenChange={setNotificationsOpen}
      trigger={props => (
        <IconButton
          {...props}
          {...(size ? { size } : {})}
          data-notification-bell=""
          data-testid="notification-center-trigger"
          data-has-problems={notificationCenter.problemCount > 0 ? '' : undefined}
          label={COPY.notifications}
          tooltip={tooltip}
          icon={Bell}
          badge={count > 0 ? <Count tone={badgeTone} value={count} from={previousCount} /> : undefined}
        />
      )}>
      <NotificationCenterGate shell={shell} />
    </Popover>
  )
}

/** Programmatically opens the mounted Notification Center bell trigger (used by floating toast "+N" overflow action). */
export function triggerNotificationCenter(): void {
  const buttons = [...document.querySelectorAll<HTMLButtonElement>('[data-notification-bell]')]
  const visible = buttons.find(button => button.checkVisibility() && !button.closest('[inert]'))
  ;(visible ?? buttons[0])?.click()
}
