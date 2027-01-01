import {
  cleanNotificationExcerpt,
  cleanNotificationTitle,
  GENERAL_AGENT_ID,
  patrolCompletion,
  waitKindOf,
  type AppSnapshot,
  type ComputerSummary,
  type HostNotificationItem,
  type NotificationCategory,
  type NotificationKind,
  type ProjectCoordinatorSummary,
  type RunEnd,
  type TaskSummary,
} from '@latch-code/protocol'
import { storageScope, type HostRef } from './apiHost.ts'
import { harnessName } from './harnessName.ts'
import { defineCopy, plural } from './i18n.ts'
import { listedAgentMap, retiredAgentChat } from './projection.ts'
import { readStorage } from './storageKeys.ts'

export type NotificationFilter = 'all' | 'unread' | 'decision' | 'problem' | 'ready'

export interface NotificationCenterEntry {
  eventId: string
  category: NotificationCategory
  kind: NotificationKind
  at: string
  /** True while the underlying decision/problem is still live on the Host. */
  active: boolean
  /** True when the user has not yet seen/acknowledged this item on this device. */
  unread: boolean
  sessionId?: string
  roomId?: string
  itemId?: string
  teamId?: string
  automationId?: string
  targetId?: string
  risk?: 'elevated'
  sessionTitle?: string
  projectName?: string
  agentName?: string
  endReason?: RunEnd['reason']
  unknownCount?: number
  questionCount?: number
  /** Sanitized one-line latest assistant reply excerpt when supplied by this Host. */
  excerpt?: string
  /** Whether the target session is a My Agents chat/topic (for accurate wording). */
  isAgentSpace?: boolean
  /** Present when this notification originates from a paired remote computer in Mac's unified shell. */
  hostId?: string
  /** Display name of the paired remote computer when `hostId` is set. */
  computerName?: string
}

export interface NotificationLedgerState {
  readIds: string[]
  dismissedIds: string[]
}

export interface NotificationCenterSummary {
  entries: NotificationCenterEntry[]
  /** Actionable entries past the bell's display limit. They stay in the work queue. */
  overflow?: NotificationCenterEntry[]
  /** Unresolved decisions waiting for user action (approvals, plans, questions, proposals, stuck). */
  decisionCount: number
  /** Unresolved or unread session problems (failures, abnormal interruptions, unknown outcomes, paused schedules). */
  problemCount: number
  /** Unread completed/ready items. */
  readyUnreadCount: number
  /** Total actionable/unread items shown on the bell badge. */
  badgeCount: number
  /** Total unread count eligible for "Mark all read". */
  unreadCount: number
}

const MAX_STORED_IDS = 256
const MAX_CENTER_ITEMS = 50

const COPY = defineCopy(
  {
    approval: '需要你审批',
    approvalElevated: '高风险审批需要你确认',
    planApproval: '实现方案已就绪，需要你确认',
    question: '有问题需要你回答',
    questions: (count: number) => `有 ${count} 个问题需要你回答`,
    proposalReady: '团队分工草案已就绪，需要你确认',
    roomLimit: '停住了，等你继续',
    stuck: '会话遇到阻塞，需要你处理',
    failed: '会话执行失败',
    roomFailed: '聊天室有成员执行失败',
    loginRequired: '需要重新登录后才能继续',
    processExited: 'Agent 进程意外退出',
    turnEnded: '回合提前中断',
    hostStopped: '被 Latch 重启打断',
    unknownOutcome: '会话中断，有结果未知待核对',
    unknownOutcomeCount: (count: number) => `有 ${count} 条操作结果未知，待核对`,
    schedulePaused: '定时任务已暂停，需要你检查',
    completed: '会话已完成',
    agentReplied: '已回复',
    roomMention: '在聊天室中 @ 了你',
    roomReady: '聊天室本轮已完成',
    teamReady: '团队本轮工作已完成汇总',
    scheduleResult: '定时任务已完成',
    prFeedback: '跟进的 PR 有新反馈',
    remoteApproval: '其他电脑上的任务需要你审批，请到那台电脑处理',
    remoteCompleted: '其他电脑上的任务已完成',
    remoteFailed: '其他电脑上的任务执行失败',
    untitled: '未命名会话',
    actionDecision: '去处理',
    actionProblem: '去查看',
    actionReady: '查看',
    justNow: '刚刚',
    minutesAgo: (n: number) => `${n} 分钟前`,
    hoursAgo: (n: number) => `${n} 小时前`,
    daysAgo: (n: number) => `${n} 天前`,
  },
  {
    approval: 'Approval needed',
    approvalElevated: 'High-risk approval needed',
    planApproval: 'Plan ready for review',
    question: 'Question waiting for answer',
    questions: (count: number) => plural(count, { one: '{n} question waiting', other: '{n} questions waiting' }),
    proposalReady: 'Team proposal ready for review',
    roomLimit: 'Stopped, waiting for you to continue',
    stuck: 'Session blocked',
    failed: 'Session failed',
    roomFailed: 'Chat room member failed',
    loginRequired: 'Sign-in required to continue',
    processExited: 'Agent process exited unexpectedly',
    turnEnded: 'Turn ended unexpectedly',
    hostStopped: 'Interrupted by a Latch restart',
    unknownOutcome: 'Unverified outcomes need checking',
    unknownOutcomeCount: (count: number) => plural(count, { one: '{n} unverified outcome', other: '{n} unverified outcomes' }),
    schedulePaused: 'Scheduled task paused',
    completed: 'Session finished',
    agentReplied: 'Replied',
    roomMention: 'Mentioned you in chat room',
    roomReady: 'Chat room round finished',
    teamReady: 'Team round finished',
    scheduleResult: 'Scheduled run finished',
    prFeedback: 'New PR feedback',
    remoteApproval: 'A task on another computer needs your approval there',
    remoteCompleted: 'A task on another computer finished',
    remoteFailed: 'A task on another computer failed',
    untitled: 'Untitled session',
    actionDecision: 'Review',
    actionProblem: 'Inspect',
    actionReady: 'View',
    justNow: 'Just now',
    minutesAgo: (n: number) => `${n}m ago`,
    hoursAgo: (n: number) => `${n}h ago`,
    daysAgo: (n: number) => `${n}d ago`,
  },
)

/** A delegation followed on a work computer (`rwa:`, `rwd:`, `rwf:` from the Host): no session here, only its 待办. */
const REMOTE_WORK_EVENT = /^rw[adf]:/u
/** Modern Host ready events stay in `activeIds` while settled and flip `active: false` when superseded or resumed; legacy `cmp:` events emitted `active: false`. */
const ACTIVE_TRACKED_READY = /^(?:rdy|prf|rwd):/u

/** The 待办 a remote delegation's row opens; undefined for any other row. */
export function remoteWorkItemOf(entry: Pick<NotificationCenterEntry, 'eventId' | 'sessionId' | 'itemId'>): string | undefined {
  return REMOTE_WORK_EVENT.test(entry.eventId) && !entry.sessionId ? entry.itemId : undefined
}

export function notificationDescription(
  item: Pick<HostNotificationItem, 'kind' | 'risk' | 'endReason' | 'unknownCount' | 'questionCount'>
    & Partial<Pick<HostNotificationItem, 'eventId' | 'sessionId' | 'roomId' | 'itemId'> & { isAgentSpace?: boolean }>,
): string {
  if (item.eventId !== undefined && REMOTE_WORK_EVENT.test(item.eventId) && !item.sessionId && !item.roomId)
    return item.kind === 'approval' ? COPY.remoteApproval : item.kind === 'failed' ? COPY.remoteFailed : COPY.remoteCompleted
  switch (item.kind) {
    case 'approval':
      return item.risk === 'elevated' ? COPY.approvalElevated : COPY.approval
    case 'plan-approval':
      return COPY.planApproval
    case 'question':
      return item.questionCount && item.questionCount > 1 ? COPY.questions(item.questionCount) : COPY.question
    case 'proposal-ready':
      return COPY.proposalReady
    case 'room-limit':
      return COPY.roomLimit
    case 'stuck':
      return COPY.stuck
    case 'room-mention':
      return COPY.roomMention
    case 'room-ready':
      return COPY.roomReady
    case 'team-ready':
      return COPY.teamReady
    case 'schedule-result':
      return COPY.scheduleResult
    case 'pr-feedback':
      return COPY.prFeedback
    case 'unknown-outcome':
      return item.unknownCount && item.unknownCount > 0 ? COPY.unknownOutcomeCount(item.unknownCount) : COPY.unknownOutcome
    case 'failed':
      if (item.endReason === 'login-required') return COPY.loginRequired
      if (item.endReason === 'process-exited') return COPY.processExited
      if (item.endReason === 'turn-ended') return COPY.turnEnded
      if (item.endReason === 'host-stopped') return COPY.hostStopped
      return item.roomId ? COPY.roomFailed : COPY.failed
    case 'schedule-paused':
      return COPY.schedulePaused
    case 'completed':
      return item.isAgentSpace && !item.roomId ? COPY.agentReplied : COPY.completed
  }
}

export function notificationActionLabel(category: NotificationCategory): string {
  if (category === 'decision') return COPY.actionDecision
  if (category === 'problem') return COPY.actionProblem
  return COPY.actionReady
}

export function notificationRelativeTime(iso: string, nowMs: number): string {
  const at = Date.parse(iso)
  if (!Number.isFinite(at)) return ''
  const diffSec = Math.max(0, Math.floor((nowMs - at) / 1000))
  if (diffSec < 45) return COPY.justNow
  const diffMin = Math.floor(diffSec / 60)
  if (diffMin < 60) return COPY.minutesAgo(diffMin)
  const diffHr = Math.floor(diffMin / 60)
  if (diffHr < 24) return COPY.hoursAgo(diffHr)
  const diffDays = Math.floor(diffHr / 24)
  return COPY.daysAgo(diffDays)
}

// A summary can arrive before its corresponding body, even for another turn of the same conversation.
// While streaming, updatedAt can change with every append, even when no new decision or outcome has arrived.
export function projectReadKey(lead: ProjectCoordinatorSummary['coordinator']): string | undefined {
  if (!lead?.sessionId) return undefined
  return JSON.stringify([lead.sessionId, lead.status, lead.runId, lead.pendingQuestions, lead.status === 'running' ? null : lead.updatedAt])
}

/** Suppress only a duplicate completion bubble. Never acknowledge a decision, a problem or an unread body here. */
export function readyInProject(
  item: { category: NotificationCategory; sessionId?: string; at?: string },
  lead: string | undefined,
  handoffs: AppSnapshot['handoffs'],
): boolean {
  if (!lead || item.category !== 'ready' || !item.sessionId) return false
  return (
    item.sessionId === lead
    || !!handoffs?.some(
      handoff =>
        handoff.sourceSessionId === lead
        && handoff.targetSessionId === item.sessionId
        && handoff.autoReturn
        && (handoff.status === 'started' || (handoff.status === 'returned' && item.at !== undefined && handoff.updatedAt >= item.at)),
    )
  )
}

export function notificationLedgerKey(api: HostRef, deviceId: string): string {
  return `latch.notif-ledger.${storageScope(api)}.${deviceId}`
}

export function emptyNotificationLedger(): NotificationLedgerState {
  return { readIds: [], dismissedIds: [] }
}

export function readNotificationLedger(key: string): NotificationLedgerState {
  const raw = readStorage('localStorage', key)
  if (!raw) return emptyNotificationLedger()
  try {
    const parsed = JSON.parse(raw) as Partial<NotificationLedgerState>
    const readIds = Array.isArray(parsed?.readIds)
      ? parsed.readIds.filter((id): id is string => typeof id === 'string' && id.length > 0 && id.length <= 320).slice(-MAX_STORED_IDS)
      : []
    const dismissedIds = Array.isArray(parsed?.dismissedIds)
      ? parsed.dismissedIds.filter((id): id is string => typeof id === 'string' && id.length > 0 && id.length <= 320).slice(-MAX_STORED_IDS)
      : []
    return { readIds, dismissedIds }
  } catch {
    return emptyNotificationLedger()
  }
}

export function writeNotificationLedger(key: string, ledger: NotificationLedgerState): void {
  try {
    globalThis.localStorage?.setItem(
      key,
      JSON.stringify({
        readIds: ledger.readIds.slice(-MAX_STORED_IDS),
        dismissedIds: ledger.dismissedIds.slice(-MAX_STORED_IDS),
      }),
    )
  } catch {
    /* Storage unavailable or full: keep in-memory state working. */
  }
}

export function addLedgerIds(existing: readonly string[], additions: readonly string[]): string[] {
  if (!additions.length) return [...existing]
  const set = new Set(existing)
  let changed = false
  for (const id of additions) {
    if (!id || set.has(id)) continue
    set.add(id)
    changed = true
  }
  if (!changed) return [...existing]
  return [...set].slice(-MAX_STORED_IDS)
}

const CATEGORY_PRIORITY: Record<NotificationCategory, number> = {
  decision: 3,
  problem: 2,
  ready: 1,
}

const isAgentTask = (task: Pick<TaskSummary, 'agent' | 'generalChat' | 'roomOf'> | undefined): boolean =>
  Boolean(task && (task.agent || task.generalChat || task.roomOf))

const DETACHED_REMOTE_ROOM_RE = /^remote:dev_[A-Za-z0-9_-]{22}:(rm_[A-Za-z0-9_-]{22})$/u
const isDetachedRemoteRoomTask = (task: Pick<TaskSummary, 'roomOf'> | undefined): boolean =>
  task?.roomOf?.roomId.startsWith('remote:') === true

/**
 * Entries that require explicit user resolution on the Host (`decision` approvals/questions/proposals/stuck, or active
 * `unknown-outcome` unverified actions needing 「已核对」). They cannot be dismissed or cleared by "Mark all read" while active.
 */
export function isActionRequiredEntry(entry: Pick<NotificationCenterEntry, 'category' | 'kind' | 'active'>): boolean {
  return entry.active && (entry.category === 'decision' || entry.kind === 'unknown-outcome')
}

/**
 * Builds the Notification Center list & badge counts from the Host's authoritative `snapshot.notifications` feed
 * hydrated with any currently live pending decisions, unhandled failures/unknown outcomes, and unread finished sessions
 * so the inbox is immediately helpful even right after a cold reload.
 */
export function buildNotificationCenter(
  snapshot: Pick<AppSnapshot, 'tasks' | 'approvals' | 'notifications' | 'catalog' | 'customAgents'>
    & Partial<Pick<AppSnapshot, 'generalAgent' | 'teams' | 'agentRooms' | 'automations'>>,
  options: {
    ledger: NotificationLedgerState
    isSessionUnread: (task: TaskSummary) => boolean
    isRoomUnread?: (roomId: string, at: string) => boolean
  },
): NotificationCenterSummary {
  const readSet = new Set(options.ledger.readIds)
  const dismissedSet = new Set(options.ledger.dismissedIds)
  const tasksById = new Map(snapshot.tasks.map(task => [task.id, task]))
  const roomsById = new Map((snapshot.agentRooms ?? []).map(room => [room.id, room]))
  const activeTeamLeads = new Set(
    (snapshot.teams ?? []).filter(team => team.state === 'running' || team.state === 'returning').map(team => team.leadSessionId),
  )
  const workspaceNames = new Map((snapshot.catalog?.workspaces ?? []).map(item => [item.id, item.name]))
  const harnessNames = new Map(
    (snapshot.catalog?.harnesses ?? []).map(item => [item.id, item.capabilities?.display?.label ? harnessName(item) : item.id]),
  )
  const agents = listedAgentMap(snapshot)
  const agentOf = (id: string) => agents?.get(id) ?? (id === GENERAL_AGENT_ID ? snapshot.generalAgent : undefined)
  const automationsById = new Map((snapshot.automations ?? []).map(item => [item.id, item]))
  const isMuted = (task: TaskSummary, kind: 'failure' | 'completion'): boolean => {
    const automation = task.automationId ? automationsById.get(task.automationId) : undefined
    if (kind === 'completion' && (automation?.notify === false || patrolCompletion(automation, task.id, task.runId))) return true
    const ownerId = task.agent?.customAgentId ?? (task.generalChat ? GENERAL_AGENT_ID : undefined) ?? automation?.customAgentId
    const pref = ownerId ? agentOf(ownerId)?.notifications : undefined
    if (!pref) return false
    return kind === 'failure' ? pref.failed === false : pref.completed === false
  }

  const resolveContext = (task: TaskSummary | undefined) => {
    const projectRaw = task?.workspaceId && task.workspaceId !== 'default' ? workspaceNames.get(task.workspaceId) : undefined
    const ownerId = task?.agent?.customAgentId ?? (task?.generalChat ? GENERAL_AGENT_ID : undefined) ?? task?.roomOf?.agentId
    const agentRaw = ownerId ? agentOf(ownerId)?.name : task?.harnessId ? harnessNames.get(task.harnessId) : undefined
    const projectName = cleanNotificationTitle(projectRaw, 60) || undefined
    const agentName = cleanNotificationTitle(agentRaw, 60) || undefined
    return {
      ...(projectName ? { projectName } : {}),
      ...(agentName ? { agentName } : {}),
    }
  }

  const titleForTask = (task: TaskSummary | undefined, fallback?: string): string | undefined => {
    const roomTitle = task?.roomOf ? roomsById.get(task.roomOf.roomId)?.title : undefined
    if (roomTitle) return cleanNotificationTitle(roomTitle, 80) || undefined
    const liveTitle = task ? cleanNotificationTitle(task.title, 80) || undefined : undefined
    return liveTitle ?? fallback
  }

  const byEventId = new Map<string, NotificationCenterEntry>()
  const latestSettledBySession = new Map<string, string>()
  const latestSettledByRoom = new Map<string, string>()
  const coveredSessionCategories = new Set<string>()
  const coveredRoomCategories = new Set<string>()
  const activeFeedIds = snapshot.notifications ? new Set(snapshot.notifications.activeIds) : undefined

  // 1. Ingest authoritative Host notification items (decisions, problems, completions, rooms, schedules, teams, PRs).
  for (const item of snapshot.notifications?.items ?? []) {
    const task = item.sessionId ? tasksById.get(item.sessionId) : undefined
    const resolvedRoomId = item.roomId ?? task?.roomOf?.roomId
    const room = resolvedRoomId ? roomsById.get(resolvedRoomId) : undefined
    if (room?.archived) continue
    if (room?.notifications === 'mute' && (item.kind === 'room-mention' || item.kind === 'room-ready')) continue
    if (room?.notifications === 'mentions' && item.kind === 'room-ready') continue
    // Skip items belonging to sessions that have been archived, deleted, legacy read-only, or run as hidden review child sessions.
    // Raw backing sessions (`task.roomOf` without a room-level `item.roomId`) only surface live blocking decisions (approvals & questions).
    if (
      item.sessionId
      && (task?.archived || task?.reviewOf !== undefined || isDetachedRemoteRoomTask(task) || task?.personal !== undefined)
    )
      continue
    if (!item.roomId && task?.roomOf !== undefined && (item.category !== 'decision' || item.kind === 'stuck')) continue
    if (task?.teamOf !== undefined && item.category !== 'decision') continue
    if (task && item.kind === 'completed' && !item.itemId && !item.teamId && !item.automationId && retiredAgentChat(task, agents)) continue
    const active = activeFeedIds ? activeFeedIds.has(item.eventId) : item.active
    const readyTracked = item.category !== 'ready' || ACTIVE_TRACKED_READY.test(item.eventId)
    if (
      item.sessionId
      && !item.roomId
      && !task
      && !active
      && readyTracked
      && !REMOTE_WORK_EVENT.test(item.eventId)
      && item.kind !== 'schedule-paused'
    )
      continue
    // Hide already-resolved decisions and superseded/inactive modern completions from the feed.
    if ((item.category === 'decision' || (item.category === 'ready' && readyTracked)) && !active) continue
    const roomExecuting = Boolean(room && (room.activeSpeaker !== undefined || (room.activeSpeakers?.length ?? 0) > 0))
    const sessionExecuting =
      Boolean(task && (task.status === 'running' || task.status === 'waiting-approval'))
      || Boolean(item.sessionId && activeTeamLeads.has(item.sessionId))
      || Boolean(item.kind === 'room-ready' && roomExecuting)
    // An executing session (or lead waiting on running team members) must never be listed as completed or failed from an earlier turn.
    if (item.category !== 'decision' && item.kind !== 'schedule-paused' && item.kind !== 'room-mention' && sessionExecuting) continue
    if (resolvedRoomId && item.roomId) {
      if (item.kind === 'room-ready' || item.category === 'problem') {
        const previousRoomEvent = latestSettledByRoom.get(resolvedRoomId)
        if (previousRoomEvent && previousRoomEvent !== item.eventId) byEventId.delete(previousRoomEvent)
        coveredRoomCategories.add(`${resolvedRoomId}\u0000ready`)
        coveredRoomCategories.add(`${resolvedRoomId}\u0000problem`)
      } else {
        coveredRoomCategories.add(`${resolvedRoomId}\u0000${item.category}`)
      }
    } else if (item.sessionId && item.category !== 'decision' && item.kind !== 'schedule-paused') {
      // Newer settled outcomes of the same session supersede older ready/problem rows of that session.
      const previousId = latestSettledBySession.get(item.sessionId)
      if (previousId && previousId !== item.eventId) byEventId.delete(previousId)
      coveredSessionCategories.add(`${item.sessionId}\u0000ready`)
      coveredSessionCategories.add(`${item.sessionId}\u0000problem`)
    } else if (item.sessionId) {
      coveredSessionCategories.add(`${item.sessionId}\u0000${item.category}`)
    }
    const actionRequired = active && (item.category === 'decision' || item.kind === 'unknown-outcome')
    if (dismissedSet.has(item.eventId) && !actionRequired) continue
    if (resolvedRoomId && item.roomId && (item.kind === 'room-ready' || item.category === 'problem')) {
      latestSettledByRoom.set(resolvedRoomId, item.eventId)
    } else if (item.sessionId && !item.roomId && item.category !== 'decision' && item.kind !== 'schedule-paused') {
      latestSettledBySession.set(item.sessionId, item.eventId)
    }
    const ctx = resolveContext(task)
    const roomProject =
      !ctx.projectName && room?.workspaceId && room.workspaceId !== 'default'
        ? cleanNotificationTitle(workspaceNames.get(room.workspaceId), 60) || undefined
        : undefined
    const sessionTitle =
      (resolvedRoomId ? cleanNotificationTitle(roomsById.get(resolvedRoomId)?.title, 80) || undefined : undefined)
      ?? titleForTask(task, item.sessionTitle)
    const excerpt = item.excerpt ? cleanNotificationExcerpt(item.excerpt, 120) || undefined : undefined
    const unread =
      item.category === 'decision' || item.kind === 'unknown-outcome'
        ? active
        : item.category === 'problem'
          ? active && !item.opened && !readSet.has(item.eventId)
          : (readyTracked ? active : true)
            && !item.opened
            && !readSet.has(item.eventId)
            && (resolvedRoomId && item.roomId
              ? options.isRoomUnread === undefined || options.isRoomUnread(resolvedRoomId, item.at)
              : task === undefined || options.isSessionUnread(task))
    byEventId.set(item.eventId, {
      eventId: item.eventId,
      category: item.category,
      kind: item.kind,
      at: item.at,
      active,
      unread,
      ...(item.sessionId ? { sessionId: item.sessionId } : {}),
      ...(resolvedRoomId ? { roomId: resolvedRoomId } : {}),
      ...(item.itemId ? { itemId: item.itemId } : {}),
      ...(item.teamId ? { teamId: item.teamId } : {}),
      ...(item.automationId ? { automationId: item.automationId } : {}),
      ...(item.targetId ? { targetId: item.targetId } : {}),
      ...(item.risk ? { risk: item.risk } : {}),
      ...(sessionTitle ? { sessionTitle } : {}),
      ...(ctx.projectName || roomProject || item.projectName ? { projectName: ctx.projectName ?? roomProject ?? item.projectName } : {}),
      ...(ctx.agentName || item.agentName ? { agentName: ctx.agentName ?? item.agentName } : {}),
      ...(item.endReason ? { endReason: item.endReason } : {}),
      ...(item.unknownCount !== undefined ? { unknownCount: item.unknownCount } : {}),
      ...(item.questionCount !== undefined ? { questionCount: item.questionCount } : {}),
      ...(excerpt ? { excerpt } : {}),
      ...(Boolean(resolvedRoomId) || isAgentTask(task) ? { isAgentSpace: true } : {}),
    })
  }

  // 2. Hydrate currently live pending approvals that were seeded before this client observed them.
  for (const approval of snapshot.approvals) {
    const eventId = `apr:${approval.id}`
    if (byEventId.has(eventId)) continue
    const task = tasksById.get(approval.sessionId)
    if (!task || task.archived || task.reviewOf !== undefined || isDetachedRemoteRoomTask(task) || task.live?.activity === 'cancelling')
      continue
    const kind: NotificationKind = approval.plan || approval.tool?.plan ? 'plan-approval' : 'approval'
    const ctx = resolveContext(task)
    const sessionTitle = titleForTask(task)
    coveredSessionCategories.add(`${task.id}\u0000decision`)
    byEventId.set(eventId, {
      eventId,
      category: 'decision',
      kind,
      at: approval.requestedAt || task.updatedAt,
      active: true,
      unread: true,
      sessionId: task.id,
      ...(task.roomOf ? { roomId: task.roomOf.roomId } : {}),
      targetId: approval.id,
      ...(approval.risk === 'R2' && !approval.advisory ? { risk: 'elevated' as const } : {}),
      ...(sessionTitle ? { sessionTitle } : {}),
      ...ctx,
      ...(isAgentTask(task) ? { isAgentSpace: true } : {}),
    })
  }

  // 3. Hydrate live questions, stuck runs, unhandled failures/unknown outcomes, and unread finished sessions.
  const hasEntryForSessionCategory = (sessionId: string, category: NotificationCategory) =>
    coveredSessionCategories.has(`${sessionId}\u0000${category}`)
  const markCovered = (sessionId: string, category: NotificationCategory) => {
    coveredSessionCategories.add(`${sessionId}\u0000${category}`)
  }

  for (const task of snapshot.tasks) {
    if (task.archived || task.reviewOf !== undefined || isDetachedRemoteRoomTask(task)) continue
    const ctx = resolveContext(task)
    const sessionTitle = titleForTask(task)
    const wait = waitKindOf(task)

    if (wait === 'question' && !hasEntryForSessionCategory(task.id, 'decision')) {
      const eventId = `qst:live:${task.id}`
      markCovered(task.id, 'decision')
      byEventId.set(eventId, {
        eventId,
        category: 'decision',
        kind: 'question',
        at: task.live?.lastEventAt || task.updatedAt,
        active: true,
        unread: true,
        sessionId: task.id,
        ...(task.roomOf ? { roomId: task.roomOf.roomId } : {}),
        questionCount: task.pendingQuestions ?? 1,
        ...(sessionTitle ? { sessionTitle } : {}),
        ...ctx,
        ...(isAgentTask(task) ? { isAgentSpace: true } : {}),
      })
      continue
    }

    // Room backing sessions never hydrate stuck, failed, unknown, or unread completion entries.
    if (task.roomOf !== undefined) continue

    if (wait === 'unrecognized' && !hasEntryForSessionCategory(task.id, 'decision')) {
      const askedAt = task.live?.unrecognized?.at ?? task.updatedAt
      const eventId = `stk:${task.id}:${askedAt}`
      if (!byEventId.has(eventId)) {
        markCovered(task.id, 'decision')
        byEventId.set(eventId, {
          eventId,
          category: 'decision',
          kind: 'stuck',
          at: askedAt,
          active: true,
          unread: true,
          sessionId: task.id,
          ...(sessionTitle ? { sessionTitle } : {}),
          ...ctx,
          ...(isAgentTask(task) ? { isAgentSpace: true } : {}),
        })
      }
      continue
    }

    // Team worker sub-sessions and legacy read-only assistant sessions never hydrate settled problem/ready entries.
    if (task.teamOf !== undefined || task.personal !== undefined) continue
    if (task.status === 'running' || task.status === 'waiting-approval' || activeTeamLeads.has(task.id)) continue

    const unknownCount = task.runEnd?.unknownResultCount ?? task.runEnd?.unknownResults?.length ?? 0
    if (unknownCount > 0 && task.board?.reason === 'unknown' && !hasEntryForSessionCategory(task.id, 'problem')) {
      if (!isMuted(task, 'failure')) {
        const settle = task.board.settle ?? task.runId ?? task.updatedAt
        const eventId = `unk:${task.id}:${settle}`
        markCovered(task.id, 'problem')
        byEventId.set(eventId, {
          eventId,
          category: 'problem',
          kind: 'unknown-outcome',
          at: task.runEnd?.at ?? task.updatedAt,
          active: true,
          unread: true,
          sessionId: task.id,
          ...(sessionTitle ? { sessionTitle } : {}),
          ...ctx,
          ...(task.runEnd?.reason ? { endReason: task.runEnd.reason } : {}),
          unknownCount,
          ...(isAgentTask(task) ? { isAgentSpace: true } : {}),
        })
      }
      continue
    }

    const isFailed = task.status === 'failed' || (task.status === 'idle' && task.runOutcome === 'failed')
    if (isFailed && task.board?.group === 'attention' && !hasEntryForSessionCategory(task.id, 'problem')) {
      const settle = task.board.settle ?? task.runId ?? task.updatedAt
      const eventId = `err:${task.id}:${settle}`
      if (!dismissedSet.has(eventId) && !isMuted(task, 'failure')) {
        markCovered(task.id, 'problem')
        byEventId.set(eventId, {
          eventId,
          category: 'problem',
          kind: 'failed',
          at: task.runEnd?.at ?? task.updatedAt,
          active: true,
          unread: !readSet.has(eventId),
          sessionId: task.id,
          ...(sessionTitle ? { sessionTitle } : {}),
          ...ctx,
          ...(task.runEnd?.reason ? { endReason: task.runEnd.reason } : {}),
          ...(isAgentTask(task) ? { isAgentSpace: true } : {}),
        })
      }
      continue
    }

    const hasSettledRun =
      task.runOutcome === 'completed'
      || task.runId !== undefined
      || (task.runOutcome === undefined && task.imported === undefined && snapshot.notifications === undefined)
    if (
      task.status === 'idle'
      && hasSettledRun
      && !retiredAgentChat(task, agents)
      && options.isSessionUnread(task)
      && !hasEntryForSessionCategory(task.id, 'ready')
    ) {
      const settle = task.board?.settle ?? task.runId ?? task.updatedAt
      const eventId = `rdy:${task.id}:${settle}`
      if (!dismissedSet.has(eventId) && !readSet.has(eventId) && !isMuted(task, 'completion')) {
        markCovered(task.id, 'ready')
        byEventId.set(eventId, {
          eventId,
          category: 'ready',
          kind: task.automationId ? 'schedule-result' : 'completed',
          at: task.updatedAt,
          active: true,
          unread: true,
          sessionId: task.id,
          ...(task.automationId ? { automationId: task.automationId } : {}),
          ...(sessionTitle ? { sessionTitle } : {}),
          ...ctx,
          ...(isAgentTask(task) ? { isAgentSpace: true } : {}),
        })
      }
    }
  }

  // 4. Hydrate rooms that wait to be continued and unhandled room failures on cold load before feed catch-up.
  for (const room of snapshot.agentRooms ?? []) {
    if (room.archived) continue
    const roomTitle = cleanNotificationTitle(room.title, 80) || undefined
    const projectName =
      room.workspaceId && room.workspaceId !== 'default'
        ? cleanNotificationTitle(workspaceNames.get(room.workspaceId), 60) || undefined
        : undefined
    // An older Host gives only the pause, a newer one both: one entry either way.
    const stopped = room.attention?.kind === 'limit' ? room.attention : undefined
    if ((stopped || room.pausedReason === 'relay-limit') && !coveredRoomCategories.has(`${room.id}\u0000decision`)) {
      const eventId = `lim:live:${room.id}:${stopped?.messageId ?? room.revision}`
      coveredRoomCategories.add(`${room.id}\u0000decision`)
      byEventId.set(eventId, {
        eventId,
        category: 'decision',
        kind: 'room-limit',
        at: room.updatedAt,
        active: true,
        unread: true,
        roomId: room.id,
        ...(stopped?.messageId ? { targetId: stopped.messageId } : {}),
        ...(roomTitle ? { sessionTitle: roomTitle } : {}),
        ...(projectName ? { projectName } : {}),
        isAgentSpace: true,
      })
      continue
    }
    if (room.attention?.kind === 'failed' && !coveredRoomCategories.has(`${room.id}\u0000problem`)) {
      const marker = room.attention.messageId ?? String(room.revision)
      const eventId = `err:room:${room.id}:${marker}`
      if (!dismissedSet.has(eventId)) {
        coveredRoomCategories.add(`${room.id}\u0000problem`)
        byEventId.set(eventId, {
          eventId,
          category: 'problem',
          kind: 'failed',
          at: room.updatedAt,
          active: true,
          unread: !readSet.has(eventId),
          roomId: room.id,
          ...(room.attention.sessionId ? { sessionId: room.attention.sessionId } : {}),
          ...(room.attention.messageId ? { targetId: room.attention.messageId } : {}),
          ...(roomTitle ? { sessionTitle: roomTitle } : {}),
          ...(projectName ? { projectName } : {}),
          isAgentSpace: true,
        })
      }
    }
  }

  // Sort: live unresolved decisions & unverified outcomes first, then active/unread problems, then unread ready, then newest timestamp.
  const ordered = [...byEventId.values()].toSorted(byUrgency)
  return summarizeCenter(ordered)
}

export function needsReview(entry: NotificationCenterEntry) {
  return isActionRequiredEntry(entry) || (entry.category === 'problem' && entry.unread)
}
export function queueEntries(summary: NotificationCenterSummary) {
  return summary.overflow ? [...summary.entries, ...summary.overflow] : summary.entries
}

function byUrgency(a: NotificationCenterEntry, b: NotificationCenterEntry) {
  const priority = (entry: NotificationCenterEntry) =>
    isActionRequiredEntry(entry) ? 3 : !entry.unread ? 0 : entry.kind === 'room-mention' ? 2 : 1
  const left = priority(a)
  const right = priority(b)
  if (left !== right) return right - left
  if (left > 0 && a.category !== b.category) return CATEGORY_PRIORITY[b.category] - CATEGORY_PRIORITY[a.category]
  return (Date.parse(b.at) || 0) - (Date.parse(a.at) || 0)
}

function summarizeCenter(ordered: NotificationCenterEntry[]) {
  const entries = ordered.length <= MAX_CENTER_ITEMS ? ordered : ordered.slice(0, MAX_CENTER_ITEMS)
  const overflow = ordered.length > MAX_CENTER_ITEMS ? ordered.slice(MAX_CENTER_ITEMS).filter(needsReview) : undefined

  let decisionCount = 0
  let problemCount = 0
  let readyUnreadCount = 0
  let unreadCount = 0
  for (const entry of entries) {
    if (entry.category === 'decision' && entry.active) decisionCount += 1
    else if (entry.category === 'problem' && entry.unread) problemCount += 1
    else if (entry.category === 'ready' && entry.unread) readyUnreadCount += 1
    if (entry.unread && !isActionRequiredEntry(entry)) unreadCount += 1
  }

  return {
    entries,
    ...(overflow?.length ? { overflow } : {}),
    decisionCount,
    problemCount,
    readyUnreadCount,
    badgeCount: decisionCount + problemCount + readyUnreadCount,
    unreadCount,
  }
}

export function filterNotificationEntries(
  entries: readonly NotificationCenterEntry[],
  filter: NotificationFilter,
  reading?: { eventId: string; slot: number },
): NotificationCenterEntry[] {
  if (filter === 'all') return [...entries]
  if (filter === 'unread') {
    // Unresolved decisions keep their own queue. Pin only a live row, never a stale copy after dismissal or revocation.
    const rows = entries.filter(entry => entry.unread && !isActionRequiredEntry(entry))
    if (reading) {
      const current = entries.find(entry => entry.eventId === reading.eventId)
      if (current && !current.unread && !isActionRequiredEntry(current)) rows.splice(reading.slot, 0, current)
    }
    return rows
  }
  return entries.filter(entry => entry.category === filter)
}

/**
 * Merges Mac's local notification center with waiting/live notifications from online paired remote computers so
 * approvals, questions, and failures across all computers appear in one unified inbox and open in-place on click.
 */
export function mergeRemoteNotifications(
  local: NotificationCenterSummary,
  options: {
    localHostId: string | undefined
    computers: readonly ComputerSummary[]
    liveSnapshots?: ReadonlyMap<string, AppSnapshot | null>
    ledger: NotificationLedgerState
    /** Unarchived local Chat Rooms (`roomId -> title`) so detached cross-computer room decisions route back to the local room. */
    localRooms?: ReadonlyMap<string, string>
  },
): NotificationCenterSummary {
  const remoteEntries: NotificationCenterEntry[] = []
  const readSet = new Set(options.ledger.readIds)
  const dismissedSet = new Set(options.ledger.dismissedIds)
  const coveredLocalRooms = new Set<string>()
  for (const entry of queueEntries(local)) {
    if (entry.roomId && entry.category === 'decision' && entry.active) coveredLocalRooms.add(entry.roomId)
  }

  for (const computer of options.computers) {
    if (computer.local || computer.hostId === options.localHostId || computer.state !== 'online') continue
    const liveSnapshot = options.liveSnapshots?.get(computer.hostId)
    const coveredSessions = new Set<string>()
    if (liveSnapshot) {
      const readySessionIds = new Set<string>()
      for (const id of liveSnapshot.notifications?.activeIds ?? []) {
        if (id.startsWith('rdy:') && !id.startsWith('rdy:room:') && !id.startsWith('rdy:at:')) {
          const secondColon = id.indexOf(':', 4)
          if (secondColon > 4) readySessionIds.add(id.slice(4, secondColon))
        }
      }
      const summary = buildNotificationCenter(liveSnapshot, {
        ledger: options.ledger,
        isSessionUnread: task => readySessionIds.has(task.id),
      })
      for (const entry of queueEntries(summary)) {
        if (!entry.active && !entry.unread) continue
        const eventId = `host:${computer.hostId}:${entry.eventId}`
        const actionRequired = isActionRequiredEntry(entry)
        if (dismissedSet.has(eventId) && !actionRequired) continue
        if (entry.sessionId) coveredSessions.add(entry.sessionId)
        remoteEntries.push({
          ...entry,
          eventId,
          unread: actionRequired ? true : entry.unread && !readSet.has(eventId),
          hostId: computer.hostId,
          computerName: computer.name,
        })
      }
    }
    for (const item of computer.waiting ?? []) {
      if (coveredSessions.has(item.taskId)) continue
      const kind: NotificationKind = item.kind === 'question' ? 'question' : 'approval'
      const eventId = `host:${computer.hostId}:wait:${item.taskId}:${item.since}`
      if (item.room) {
        const detachedMatch = item.roomId ? DETACHED_REMOTE_ROOM_RE.exec(item.roomId) : null
        if (detachedMatch) {
          const localRoomId = detachedMatch[1]!
          const localRoomTitle = options.localRooms?.get(localRoomId)
          if (!localRoomTitle || coveredLocalRooms.has(localRoomId)) continue
          coveredLocalRooms.add(localRoomId)
          remoteEntries.push({
            eventId,
            category: 'decision',
            kind,
            at: item.since,
            active: true,
            unread: true,
            roomId: localRoomId,
            sessionTitle: cleanNotificationTitle(localRoomTitle, 80) || undefined,
            computerName: computer.name,
            isAgentSpace: true,
          })
          continue
        }
        if (!item.roomId) continue
        remoteEntries.push({
          eventId,
          category: 'decision',
          kind,
          at: item.since,
          active: true,
          unread: true,
          roomId: item.roomId,
          sessionTitle: cleanNotificationTitle(item.title, 80) || undefined,
          hostId: computer.hostId,
          computerName: computer.name,
          isAgentSpace: true,
        })
        continue
      }
      remoteEntries.push({
        eventId,
        category: 'decision',
        kind,
        at: item.since,
        active: true,
        unread: true,
        sessionId: item.taskId,
        sessionTitle: cleanNotificationTitle(item.title, 80) || undefined,
        hostId: computer.hostId,
        computerName: computer.name,
      })
    }
  }

  if (remoteEntries.length === 0) return local

  const ordered = [...queueEntries(local), ...remoteEntries].toSorted(byUrgency)
  return summarizeCenter(ordered)
}
