import { redactKnownSecrets } from '@latch-code/core/node-kit'
import {
  boardSettleOf,
  cleanNotificationExcerpt,
  cleanNotificationTitle,
  notificationCategoryOf,
  patrolCompletion,
  waitKindOf,
  type AgentRoomNotificationMode,
  type Approval,
  type AutomationSummary,
  type CustomAgentSummary,
  type DataScope,
  type DeviceScope,
  type HostNotificationItem,
  type HostNotificationsView,
  type NotificationCategory,
  type NotificationKind,
  type RunEnd,
  type TaskSummary,
  type TeamSummary,
  type WorkPostRemote,
  type WorkProposalSummary,
} from '@latch-code/protocol'
import { standaloneAgentOwner } from './board.ts'

export const readyNotificationId = (sessionId: string, settle: string) => 'rdy:' + sessionId + ':' + settle

const MAX_RETAINED_ITEMS = 64
const MAX_ACTIVE_ITEMS = 256
const ABNORMAL_END_REASONS = new Set<RunEnd['reason']>(['process-exited', 'login-required', 'turn-ended'])
/** A run a Host restart or crash interrupted is told once, after the Host is back, if it ended this recently. */
const RESTART_NOTICE_WINDOW_MS = 24 * 60 * 60_000

/** The runs a restart interrupted that were already told, kept across restarts so a second restart says nothing new. */
export interface InterruptedNoticeLog {
  has(eventId: string): boolean
  add(eventId: string): void
}

const interruptedNow = (task: Pick<TaskSummary, 'status' | 'runOutcome'>): boolean =>
  task.status === 'interrupted' || (task.status === 'idle' && task.runOutcome === 'interrupted')

export interface PendingQuestionSummary {
  id: string
  state: string
  prompt?: string
  questions?: ReadonlyArray<{ label?: string }>
}

export interface PrFollowNoticeInput {
  sessionId: string
  at: string
  outcome?: string
}

/**
 * One delegation to another computer's Agent, as this Host last recorded it (a 待办 post's `remote`): the desktop app
 * reads the work computer and writes what it saw back here, in the background too.
 */
export interface RemoteWorkNoticeInput {
  itemId: string
  postId: string
  status: WorkPostRemote['status']
  /** Moves on every recorded change, so one stretch of waiting is one decision. */
  revision: number
  /** The 待办's title. */
  title?: string
  /** This computer's Agent shortcut that names the work computer's Agent. */
  agentName?: string
  private: boolean
}

export interface HostRoomMentionNotice {
  messageId: string
  at: string
  agentId: string
  agentName?: string
  excerpt?: string
  opened?: boolean
}

export interface HostRoomFailureNotice {
  messageId: string
  at: string
  agentId?: string
  agentName?: string
  sessionId?: string
  excerpt?: string
}

export interface HostRoomNotificationInput {
  id: string
  title: string
  workspaceId?: string
  notifications: AgentRoomNotificationMode
  /** True while any local/remote member turn is sending/running/waiting or a deferred relay is queued. */
  busy: boolean
  pausedReason?: 'manual' | 'relay-limit' | 'error'
  /** Latest person message ID in this room (`'init'` when none), scoping the current round. */
  roundKey: string
  /** Completed Agent messages in the current round that explicitly `@用户` (`mentionsUser`). */
  mentions: readonly HostRoomMentionNotice[]
  /** Latest completed substantive Agent reply when the entire round has settled (`!busy && !pausedReason`). */
  settledReply?: {
    messageId: string
    at: string
    agentId: string
    agentName?: string
    excerpt?: string
    mentionsUser?: boolean
    opened?: boolean
  }
  /** Unseen failures in the current round. */
  failures: readonly HostRoomFailureNotice[]
}

export interface HostNotificationInput {
  tasks: readonly TaskSummary[]
  approvals: readonly Approval[]
  questions: (sessionId: string) => readonly PendingQuestionSummary[]
  hasQueuedNext: (sessionId: string) => boolean
  workProposals: readonly WorkProposalSummary[]
  isProposalPrivate: (proposalId: string) => boolean
  teams: readonly TeamSummary[]
  isTeamPrivate: (teamId: string) => boolean
  automations: readonly AutomationSummary[]
  /** A pending write withholds the roster. Only a published roster can confirm a removal. */
  customAgents: readonly (Pick<CustomAgentSummary, 'id' | 'notifications'> & { name?: string })[] | undefined
  workspaces?: readonly { id: string; name: string }[]
  harnesses?: readonly { id: string; name: string }[]
  prNotices: readonly PrFollowNoticeInput[]
  /** Delegations to a work computer's Agent; absent where the Host has none to say. */
  remoteWork?: readonly RemoteWorkNoticeInput[]
  /** Active (unarchived) Agent Chat Rooms on this Host for `@用户`, round-ready, relay-limit and failure notifications. */
  rooms?: readonly HostRoomNotificationInput[]
  /** Latest assistant reply excerpts keyed by session ID for runs settling in this pass. */
  replyExcerpts?: ReadonlyMap<string, string>
  /** True when a viewer already marked this settlement opened (`POST /tasks/:id/attend`), clearing abnormal-interrupt notices too. */
  isAttendedOpened?: (sessionId: string, settle: string) => boolean
  isPrivateSession: (task: TaskSummary) => boolean
  settledApproval: (approvalId: string) => boolean
  nowIso: () => string
}

interface StoredNotification extends Omit<HostNotificationItem, 'private'> {
  private: boolean
  requiredScope: DeviceScope
}

interface ObservedTask {
  status: TaskSummary['status']
  runId?: string
  settle?: string
  wasLive: boolean
  completedSettle?: string
  problemKey?: string
}

const isLive = (task: Pick<TaskSummary, 'status'>): boolean => task.status === 'running' || task.status === 'waiting-approval'

function sanitizedTitle(raw: string | undefined, limit = 80): string | undefined {
  if (!raw) return undefined
  const cleaned = cleanNotificationTitle(redactKnownSecrets(raw), limit)
  return cleaned || undefined
}

function sanitizedExcerpt(raw: string | undefined, limit = 120): string | undefined {
  if (!raw) return undefined
  const cleaned = cleanNotificationExcerpt(redactKnownSecrets(raw), limit)
  return cleaned || undefined
}

/** The `excerpt` field of a notification, absent when nothing readable is left; redacts and trims once. */
function excerptOf(raw: string | undefined): { excerpt?: string } {
  const excerpt = sanitizedExcerpt(raw)
  return excerpt ? { excerpt } : {}
}

function approvalScope(approval: Pick<Approval, 'advisory' | 'risk'>): DeviceScope {
  if (approval.advisory) return 'run'
  return approval.risk === 'R2' ? 'approve:elevated' : 'approve:standard'
}

/**
 * Authoritative Host-side notification state machine.
 * Synthesizes stateful user-decision items and edge-triggered session-ready settlements in one place, suppresses
 * intermediate queued turns and individual team-member completions, enforces per-Agent and per-schedule switches,
 * and projects strictly scope-filtered views to every client and push adapter.
 */
export class HostNotificationHub {
  private seeded = false
  private seededAtMs = 0
  private seq = 0
  private readonly history: StoredNotification[] = []
  private readonly byEventId = new Map<string, StoredNotification>()
  private readonly tasks = new Map<string, ObservedTask>()
  private readonly startedInInstance = new Set<string>()
  private readonly roomsStartedInInstance = new Set<string>()
  private readonly baselineApprovals = new Set<string>()
  private readonly baselineQuestions = new Set<string>()
  private readonly baselineProposals = new Set<string>()
  private readonly baselineStuck = new Set<string>()
  private readonly baselinePaused = new Set<string>()
  private readonly baselinePrNotices = new Set<string>()
  private readonly baselineRemote = new Set<string>()
  private readonly baselineRoomLimits = new Set<string>()
  private readonly baselineRoomEvents = new Set<string>()
  /** Candidate room mention/ready event IDs suppressed while a room was `mute` or `mentions`, preventing retroactive popups on unmute. */
  private readonly suppressedRoomEvents = new Set<string>()
  private readonly teamSettledRounds = new Set<string>()
  private lastPublicChanged = false
  /** Settled when this Host started, interrupted by the restart: told once, in the first pass. */
  private restartInterrupted: TaskSummary[] = []

  constructor(
    private readonly isPrivateNow: (sessionId: string) => boolean,
    private readonly interruptedLog?: InterruptedNoticeLog,
  ) {}

  isSeeded(): boolean {
    return this.seeded
  }

  /** True when the latest `reconcile` pass modified at least one non-private notification item. */
  lastReconcileChangedPublic(): boolean {
    return this.lastPublicChanged
  }

  /**
   * Lists session IDs whose newly settled run may emit a ready or problem notification on the upcoming `reconcile`
   * pass, so callers only load message details for those newly finished sessions. A turn that settles with a prompt
   * queued behind it or while its team is still running gets no ready notification, so its reply is not asked for.
   */
  pendingExcerptSessions(
    tasks: readonly TaskSummary[],
    hasQueuedNext: (sessionId: string) => boolean = () => false,
    teams: readonly Pick<TeamSummary, 'leadSessionId' | 'state'>[] = [],
  ): string[] {
    if (!this.seeded && this.startedInInstance.size === 0) return []
    const teamOpenLeads = new Set(
      teams.filter(team => team.state === 'running' || team.state === 'returning').map(team => team.leadSessionId),
    )
    const candidates: string[] = []
    for (const task of tasks) {
      if (
        task.archived
        || task.personal !== undefined
        || task.teamOf !== undefined
        || task.reviewOf !== undefined
        || task.roomOf !== undefined
        || isLive(task)
      )
        continue
      const settle = boardSettleOf(task)
      if (!settle) continue
      const previous = this.tasks.get(task.id)
      const hadPendingStart = this.startedInInstance.has(task.id)
      const createdMs = Date.parse(task.createdAt ?? '')
      const startedSinceSeed =
        previous?.wasLive === true
        || (previous !== undefined && task.runId !== undefined && task.runId !== previous.runId)
        || (hadPendingStart && (previous === undefined || settle !== previous.settle))
        || (previous === undefined
          && Number.isFinite(createdMs)
          && createdMs >= this.seededAtMs
          && (task.runOutcome !== undefined || task.runId !== undefined))
      if (!startedSinceSeed) continue
      const unknownCount = task.runEnd?.unknownResultCount ?? task.runEnd?.unknownResults?.length ?? 0
      if (unknownCount > 0 && task.board?.reason === 'unknown') {
        if (previous?.problemKey !== `unk:${settle}` && !this.byEventId.has(`unk:${task.id}:${settle}`)) candidates.push(task.id)
        continue
      }
      const isFailed = task.status === 'failed' || (task.status === 'idle' && task.runOutcome === 'failed')
      const isAbnormalInterrupted =
        !isFailed
        && (task.status === 'interrupted' || (task.status === 'idle' && task.runOutcome === 'interrupted'))
        && task.runEnd?.reason !== undefined
        && ABNORMAL_END_REASONS.has(task.runEnd.reason)
      if (isFailed || isAbnormalInterrupted) {
        if (previous?.problemKey !== `err:${settle}` && !this.byEventId.has(`err:${task.id}:${settle}`)) candidates.push(task.id)
        continue
      }
      if (
        task.status === 'idle'
        && (task.runOutcome === undefined || task.runOutcome === 'completed')
        && previous?.completedSettle !== settle
        && task.teamOf === undefined
        && !this.byEventId.has(readyNotificationId(task.id, settle))
        && !hasQueuedNext(task.id)
        && !teamOpenLeads.has(task.id)
      ) {
        candidates.push(task.id)
      }
    }
    return candidates
  }

  /** Records that a session began a run in this Host instance, even before the first lazy reconciliation pass. */
  noteRunStarted(sessionId: string, runId?: string): void {
    this.startedInInstance.add(sessionId)
    if (!this.seeded) return
    const previous = this.tasks.get(sessionId)
    this.tasks.set(sessionId, {
      status: 'running',
      ...(runId ? { runId } : previous?.runId ? { runId: previous.runId } : {}),
      ...(previous?.settle ? { settle: previous.settle } : {}),
      wasLive: true,
      ...(previous?.completedSettle ? { completedSettle: previous.completedSettle } : {}),
      ...(previous?.problemKey ? { problemKey: previous.problemKey } : {}),
    })
  }

  /** Records that an Agent Chat Room began or resumed a round in this Host instance. */
  noteRoomStarted(roomId: string): void {
    this.roomsStartedInInstance.add(roomId)
  }

  /** Updates the notification ledger from the Host's current authoritative state; returns true if anything changed. */
  reconcile(input: HostNotificationInput): boolean {
    this.lastPublicChanged = false
    const seqBefore = this.seq
    const activePublicBefore = new Set<string>()
    for (const item of this.byEventId.values()) {
      if (item.active && !item.private && !(item.sessionId !== undefined && this.isPrivateNow(item.sessionId))) {
        activePublicBefore.add(`${item.eventId}:${item.opened ? 1 : 0}`)
      }
    }
    const finalize = (didChange: boolean): boolean => {
      if (!didChange) return false
      for (let i = this.history.length - 1; i >= 0; i -= 1) {
        const entry = this.history[i]!
        if (entry.seq <= seqBefore) break
        if (!entry.private && !(entry.sessionId !== undefined && this.isPrivateNow(entry.sessionId))) {
          this.lastPublicChanged = true
          return true
        }
      }
      let activePublicNow = 0
      for (const item of this.byEventId.values()) {
        if (item.active && !item.private && !(item.sessionId !== undefined && this.isPrivateNow(item.sessionId))) {
          activePublicNow += 1
          if (!activePublicBefore.has(`${item.eventId}:${item.opened ? 1 : 0}`)) {
            this.lastPublicChanged = true
            return true
          }
        }
      }
      if (activePublicNow !== activePublicBefore.size) this.lastPublicChanged = true
      return true
    }

    const now = input.nowIso()
    const nowMs = Date.parse(now)
    const tasksById = new Map(input.tasks.map(task => [task.id, task]))
    const automationsById = new Map(input.automations.map(item => [item.id, item]))
    const workspaceNames = new Map((input.workspaces ?? []).map(item => [item.id, item.name]))
    const harnessNames = new Map((input.harnesses ?? []).map(item => [item.id, item.name]))
    const roomTitles = new Map((input.rooms ?? []).map(room => [room.id, sanitizedTitle(room.title)]))
    const agents = input.customAgents && new Map(input.customAgents.map(agent => [agent.id, agent]))
    const unsettledApprovalSessions = new Set<string>()
    for (const approval of input.approvals) {
      if (!input.settledApproval(approval.id)) unsettledApprovalSessions.add(approval.sessionId)
    }

    const resolveOwnerId = (task: TaskSummary | undefined, automationId?: string): string | undefined =>
      (task ? standaloneAgentOwner(task) : undefined)
      ?? task?.agent?.customAgentId
      ?? task?.roomOf?.agentId
      ?? (automationId ? automationsById.get(automationId)?.customAgentId : undefined)

    const contextOf = (task: TaskSummary | undefined, automationId?: string): { projectName?: string; agentName?: string } => {
      const workspaceId = task?.workspaceId
      const projectName = workspaceId && workspaceId !== 'default' ? sanitizedTitle(workspaceNames.get(workspaceId), 60) : undefined
      const ownerId = resolveOwnerId(task, automationId)
      const agentName = sanitizedTitle(
        ownerId ? agents?.get(ownerId)?.name : task?.harnessId ? harnessNames.get(task.harnessId) : undefined,
        60,
      )
      return {
        ...(projectName ? { projectName } : {}),
        ...(agentName ? { agentName } : {}),
      }
    }

    const silenced = (task: TaskSummary | undefined, automationId: string | undefined, category: NotificationCategory): boolean => {
      const ownerId = resolveOwnerId(task, automationId)
      const pref = ownerId ? agents?.get(ownerId)?.notifications : undefined
      if (!pref) return false
      if (category === 'decision') return pref.waiting === false
      if (category === 'ready') return pref.completed === false
      return pref.failed === false
    }

    let changed = false
    if (!this.seeded) {
      const hadInstanceRuns = this.startedInInstance.size > 0 || this.roomsStartedInInstance.size > 0
      this.seed(input, tasksById, Number.isFinite(nowMs) ? nowMs : Date.now())
      changed = this.tellRestartInterrupted(input, silenced, contextOf, now)
      if (!hadInstanceRuns) return finalize(changed)
    }

    const stillActive = new Set<string>()

    const upsertStateful = (
      eventId: string,
      baseline: Set<string>,
      build: () => Omit<StoredNotification, 'seq' | 'eventId' | 'category' | 'active'> | undefined,
    ) => {
      stillActive.add(eventId)
      if (baseline.has(eventId)) return
      const existing = this.byEventId.get(eventId)
      if (existing) {
        if (!existing.active) {
          existing.active = true
          changed = true
        }
        return
      }
      const spec = build()
      if (!spec) return
      this.append({ ...spec, eventId, category: notificationCategoryOf(spec.kind), active: true })
      changed = true
    }

    const isDetachedRemoteRoom = (task: TaskSummary | undefined): boolean => task?.roomOf?.roomId.startsWith('remote:') === true

    // 1. Pending approvals (tool/command approvals and plan approvals).
    for (const approval of input.approvals) {
      if (input.settledApproval(approval.id)) continue
      const task = tasksById.get(approval.sessionId)
      if (
        !task
        || task.archived
        || task.reviewOf !== undefined
        || isDetachedRemoteRoom(task)
        || !isLive(task)
        || task.live?.activity === 'cancelling'
      )
        continue
      const eventId = `apr:${approval.id}`
      const kind: NotificationKind = approval.plan || approval.tool?.plan ? 'plan-approval' : 'approval'
      if (silenced(task, task.automationId, 'decision')) continue
      const approvalTitle = (task.roomOf ? roomTitles.get(task.roomOf.roomId) : undefined) ?? sanitizedTitle(task.title)
      upsertStateful(eventId, this.baselineApprovals, () => ({
        kind,
        at: approval.requestedAt || now,
        sessionId: task.id,
        ...(task.roomOf ? { roomId: task.roomOf.roomId } : {}),
        ...(task.itemId ? { itemId: task.itemId } : {}),
        ...(task.teamOf ? { teamId: task.teamOf.teamId } : {}),
        ...(task.automationId ? { automationId: task.automationId } : {}),
        targetId: approval.id,
        ...(approval.risk === 'R2' && !approval.advisory ? { risk: 'elevated' as const } : {}),
        ...(approvalTitle ? { sessionTitle: approvalTitle } : {}),
        ...contextOf(task, task.automationId),
        private: input.isPrivateSession(task),
        requiredScope: approvalScope(approval),
      }))
    }

    // 2. Pending Agent questions.
    for (const task of input.tasks) {
      if (
        task.archived
        || task.reviewOf !== undefined
        || isDetachedRemoteRoom(task)
        || !isLive(task)
        || task.live?.activity === 'cancelling'
      )
        continue
      const pendingQuestions = input.questions(task.id).filter(question => question.state === 'pending')
      const questionTitle = (task.roomOf ? roomTitles.get(task.roomOf.roomId) : undefined) ?? sanitizedTitle(task.title)
      for (const question of pendingQuestions) {
        const eventId = `qst:${question.id}`
        if (silenced(task, task.automationId, 'decision')) continue
        const rawPrompt = question.prompt?.trim() || question.questions?.find(entry => entry.label?.trim())?.label
        upsertStateful(eventId, this.baselineQuestions, () => ({
          kind: 'question',
          at: now,
          sessionId: task.id,
          ...(task.roomOf ? { roomId: task.roomOf.roomId } : {}),
          ...(task.itemId ? { itemId: task.itemId } : {}),
          ...(task.teamOf ? { teamId: task.teamOf.teamId } : {}),
          ...(task.automationId ? { automationId: task.automationId } : {}),
          targetId: question.id,
          ...(pendingQuestions.length > 0 ? { questionCount: pendingQuestions.length } : {}),
          ...(questionTitle ? { sessionTitle: questionTitle } : {}),
          ...excerptOf(rawPrompt),
          ...contextOf(task, task.automationId),
          private: input.isPrivateSession(task),
          requiredScope: 'run',
        }))
      }
    }

    // 3. Stuck on unrecognized request (only running sessions can wait on an unrecognized prompt).
    for (const task of input.tasks) {
      if (task.status !== 'running' || task.archived || task.reviewOf !== undefined || task.roomOf !== undefined) continue
      const questionsCount = input.questions(task.id).filter(q => q.state === 'pending').length
      const hasApproval = unsettledApprovalSessions.has(task.id)
      if (waitKindOf(task, { questions: questionsCount, approval: hasApproval }) === 'unrecognized') {
        const askedAt = task.live?.unrecognized?.at ?? task.updatedAt
        const eventId = `stk:${task.id}:${askedAt}`
        if (!silenced(task, task.automationId, 'decision')) {
          upsertStateful(eventId, this.baselineStuck, () => ({
            kind: 'stuck',
            at: askedAt || now,
            sessionId: task.id,
            ...(task.itemId ? { itemId: task.itemId } : {}),
            ...(task.teamOf ? { teamId: task.teamOf.teamId } : {}),
            ...(sanitizedTitle(task.title) ? { sessionTitle: sanitizedTitle(task.title)! } : {}),
            ...contextOf(task, task.automationId),
            private: input.isPrivateSession(task),
            requiredScope: 'run',
          }))
        }
      }
    }

    // 4. Team blockers, held members (when a predecessor failed), and team-ready rounds.
    const teamOpenLeads = new Set<string>()
    const teamReturnedLeads = new Set<string>()
    for (const team of input.teams) {
      const lead = tasksById.get(team.leadSessionId)
      const isPrivate = input.isTeamPrivate(team.id) || (lead ? input.isPrivateSession(lead) : false)
      const round = team.round ?? 1
      if (team.state === 'running' || team.state === 'returning') {
        teamOpenLeads.add(team.leadSessionId)
      }
      if (team.state === 'running') {
        for (const note of team.notes ?? []) {
          if (note.round !== round || note.kind !== 'blocker') continue
          const member = team.members.find(m => m.itemId === note.itemId)
          if (!member || (member.state !== 'running' && member.state !== 'waiting')) continue
          const targetSessionId = member.sessionId ?? team.leadSessionId
          const eventId = `stk:team-note:${team.id}:${note.seq}`
          if (lead && silenced(lead, undefined, 'decision')) continue
          upsertStateful(eventId, this.baselineStuck, () => ({
            kind: 'stuck',
            at: note.at || now,
            sessionId: targetSessionId,
            teamId: team.id,
            ...(sanitizedTitle(member.title || lead?.title) ? { sessionTitle: sanitizedTitle(member.title || lead?.title)! } : {}),
            ...contextOf(lead),
            private: isPrivate,
            requiredScope: 'run',
          }))
        }
      }
      if (team.state === 'returned' || (team.state === 'kept' && team.kept !== 'stopped')) {
        teamReturnedLeads.add(team.leadSessionId)
        if (team.state === 'kept' && team.kept !== 'stopped') {
          const roundKey = `${team.id}:${round}:kept`
          const eventId = `rdy:team:${team.id}:${round}`
          const leadSettle = lead ? boardSettleOf(lead) : undefined
          const leadOpened = leadSettle !== undefined && input.isAttendedOpened?.(team.leadSessionId, leadSettle) === true
          if (!this.teamSettledRounds.has(roundKey)) {
            this.teamSettledRounds.add(roundKey)
            if (!lead || !silenced(lead, undefined, 'ready')) {
              this.append({
                eventId,
                category: 'ready',
                kind: 'team-ready',
                at: team.updatedAt || now,
                active: true,
                ...(leadOpened ? { opened: true as const } : {}),
                sessionId: team.leadSessionId,
                teamId: team.id,
                ...(sanitizedTitle(lead?.title ?? team.goal) ? { sessionTitle: sanitizedTitle(lead?.title ?? team.goal)! } : {}),
                ...excerptOf(input.replyExcerpts?.get(team.leadSessionId)),
                ...contextOf(lead),
                private: isPrivate,
                requiredScope: 'view',
              })
              stillActive.add(eventId)
              changed = true
            }
          } else {
            const existing = this.byEventId.get(eventId)
            if (existing?.active && (!lead || (!lead.archived && !isLive(lead)))) {
              stillActive.add(eventId)
              if (leadOpened && !existing.opened) {
                existing.opened = true
                changed = true
              }
            }
          }
        }
      }
    }

    // 5. Team-split / board proposals waiting for user confirmation after the proposing turn has settled.
    for (const proposal of input.workProposals) {
      if (proposal.kind !== 'todo') continue
      const sourceSessionId = proposal.from.sessionId
      const sourceTask = sourceSessionId ? tasksById.get(sourceSessionId) : undefined
      // Notify once the proposing session finishes its turn so we don't interrupt mid-stream drafting.
      if (sourceTask && isLive(sourceTask)) continue
      const eventId = `prp:${proposal.id}`
      if (sourceTask && silenced(sourceTask, sourceTask.automationId, 'decision')) continue
      upsertStateful(eventId, this.baselineProposals, () => ({
        kind: 'proposal-ready',
        at: now,
        ...(sourceSessionId ? { sessionId: sourceSessionId } : {}),
        targetId: proposal.id,
        ...(sanitizedTitle(proposal.goal ?? sourceTask?.title)
          ? { sessionTitle: sanitizedTitle(proposal.goal ?? sourceTask?.title)! }
          : {}),
        ...contextOf(sourceTask, sourceTask?.automationId),
        private: input.isProposalPrivate(proposal.id) || (sourceTask ? input.isPrivateSession(sourceTask) : false),
        requiredScope: 'run',
      }))
    }

    // 6. Paused automations requiring owner attention.
    for (const automation of input.automations) {
      if (automation.state !== 'paused') continue
      const eventId = `aps:${automation.id}:${automation.revision}`
      if (silenced(undefined, automation.id, 'problem')) continue
      upsertStateful(eventId, this.baselinePaused, () => ({
        kind: 'schedule-paused',
        at: now,
        automationId: automation.id,
        ...(automation.lastRun?.sessionId ? { sessionId: automation.lastRun.sessionId } : {}),
        ...(sanitizedTitle(automation.name) ? { sessionTitle: sanitizedTitle(automation.name)! } : {}),
        ...contextOf(undefined, automation.id),
        private: true,
        requiredScope: 'run',
      }))
    }

    // 7. Followed PR feedback notices (when not automatically continued).
    for (const notice of input.prNotices) {
      if (notice.outcome === 'sent') continue
      const task = tasksById.get(notice.sessionId)
      if (!task || task.archived || isLive(task)) continue
      const eventId = `prf:${notice.sessionId}:${notice.at}`
      stillActive.add(eventId)
      const taskSettle = boardSettleOf(task)
      const prOpened = taskSettle !== undefined && input.isAttendedOpened?.(task.id, taskSettle) === true
      const existingPr = this.byEventId.get(eventId)
      if (existingPr) {
        if (prOpened && !existingPr.opened) {
          existingPr.opened = true
          changed = true
        }
        continue
      }
      if (this.baselinePrNotices.has(eventId)) continue
      if (silenced(task, task.automationId, 'ready')) continue
      this.append({
        eventId,
        category: 'ready',
        kind: 'pr-feedback',
        at: notice.at || now,
        active: true,
        ...(prOpened ? { opened: true as const } : {}),
        sessionId: task.id,
        ...(task.itemId ? { itemId: task.itemId } : {}),
        ...(sanitizedTitle(task.title) ? { sessionTitle: sanitizedTitle(task.title)! } : {}),
        ...contextOf(task, task.automationId),
        private: input.isPrivateSession(task),
        requiredScope: 'view',
      })
      changed = true
    }

    // 7b. Delegations on a work computer: its approval waits for the person there; its end is news here. Each is keyed by
    // the post, so the same receipt read again says nothing new. Without a session here, they carry the 待办's ID.
    for (const remote of input.remoteWork ?? []) {
      const base = {
        at: now,
        itemId: remote.itemId,
        ...(sanitizedTitle(remote.title) ? { sessionTitle: sanitizedTitle(remote.title)! } : {}),
        ...(sanitizedTitle(remote.agentName, 60) ? { agentName: sanitizedTitle(remote.agentName, 60)! } : {}),
        private: remote.private,
        requiredScope: 'view' as const,
      }
      if (remote.status === 'waiting-approval') {
        upsertStateful(`rwa:${remote.postId}:${remote.revision}`, this.baselineRemote, () => ({ ...base, kind: 'approval' }))
        continue
      }
      const kind =
        remote.status === 'completed' ? 'completed' : remote.status === 'failed' || remote.status === 'interrupted' ? 'failed' : undefined
      if (!kind) continue
      const eventId = `${kind === 'completed' ? 'rwd' : 'rwf'}:${remote.postId}`
      stillActive.add(eventId)
      if (this.baselineRemote.has(eventId) || this.byEventId.has(eventId)) continue
      this.append({ ...base, kind, eventId, category: notificationCategoryOf(kind), active: true })
      changed = true
    }

    // 8. Session run settlements: Session Ready (`completed` / `team-ready` / `schedule-result`) and Problems (`unknown-outcome` / `failed`).
    for (const task of input.tasks) {
      if (task.reviewOf !== undefined || task.roomOf !== undefined) {
        this.startedInInstance.delete(task.id)
        this.tasks.delete(task.id)
        continue
      }
      const previous = this.tasks.get(task.id)
      const hadPendingStart = this.startedInInstance.delete(task.id)
      const settle = boardSettleOf(task)
      const currentlyLive = isLive(task)

      if (currentlyLive) {
        this.tasks.set(task.id, {
          status: task.status,
          ...(task.runId ? { runId: task.runId } : {}),
          ...(settle ? { settle } : {}),
          wasLive: true,
          ...(previous?.completedSettle ? { completedSettle: previous.completedSettle } : {}),
          ...(previous?.problemKey ? { problemKey: previous.problemKey } : {}),
        })
        continue
      }

      if (task.archived || task.personal !== undefined) {
        this.tasks.delete(task.id)
        continue
      }

      // Team worker sub-sessions surface live decisions in steps 1-3 above; settled member outcomes roll up to the team lead.
      if (task.teamOf !== undefined) {
        this.tasks.set(task.id, {
          status: task.status,
          ...(task.runId ? { runId: task.runId } : {}),
          ...(settle ? { settle } : {}),
          wasLive: false,
          ...(previous?.completedSettle ? { completedSettle: previous.completedSettle } : {}),
          ...(previous?.problemKey ? { problemKey: previous.problemKey } : {}),
        })
        continue
      }

      const hasPendingContinuation = input.hasQueuedNext(task.id) || teamOpenLeads.has(task.id)
      const createdMs = Date.parse(task.createdAt ?? '')
      const startedSinceSeed =
        previous?.wasLive === true
        || (previous !== undefined && task.runId !== undefined && task.runId !== previous.runId)
        || (hadPendingStart && (previous === undefined || (settle !== undefined && settle !== previous.settle)))
        || (previous === undefined
          && Number.isFinite(createdMs)
          && createdMs >= this.seededAtMs
          && (task.runOutcome !== undefined || task.runId !== undefined))

      // Keep existing unread ready/problem items active while the session stays settled at the same run with no continuation waiting.
      // For runId-less sessions (e.g. chat mode), a title rename moves `updatedAt` without starting a run, so keep `previous.completedSettle`.
      const activeReadySettle = !startedSinceSeed && previous?.completedSettle ? previous.completedSettle : settle
      const readyEventId = settle ? readyNotificationId(task.id, settle) : undefined
      const trackedReadyEventId = activeReadySettle ? readyNotificationId(task.id, activeReadySettle) : undefined
      const readyAutomation = task.automationId ? automationsById.get(task.automationId) : undefined
      const readyAttendedOpened = activeReadySettle !== undefined && input.isAttendedOpened?.(task.id, activeReadySettle) === true
      const trackedReady = trackedReadyEventId ? this.byEventId.get(trackedReadyEventId) : undefined
      const owner = standaloneAgentOwner(task)
      const patrol = patrolCompletion(readyAutomation, task.id, task.runId)
      const quietAutomationSettling = startedSinceSeed && patrol === 'pending'
      const readyAllowed =
        (!owner || !agents || agents.has(owner) || teamReturnedLeads.has(task.id) || trackedReady?.kind === 'team-ready')
        && (readyAutomation === undefined || readyAutomation.notify === true)
        && patrol !== 'quiet'
        && !silenced(task, task.automationId, 'ready')
      if (!hasPendingContinuation && readyAllowed && trackedReadyEventId && trackedReady?.active) {
        stillActive.add(trackedReadyEventId)
        if (readyAttendedOpened && !trackedReady.opened) {
          trackedReady.opened = true
          changed = true
        } else if (!readyAttendedOpened && trackedReady.opened) {
          delete trackedReady.opened
          changed = true
        }
      }
      const problemAllowed = !silenced(task, task.automationId, 'problem')
      const unknownEventId = settle ? `unk:${task.id}:${settle}` : undefined
      if (unknownEventId && problemAllowed && task.board?.group === 'attention' && task.board.reason === 'unknown') {
        stillActive.add(unknownEventId)
      }
      const failedEventId = settle ? `err:${task.id}:${settle}` : undefined
      const isFailed = task.status === 'failed' || (task.status === 'idle' && task.runOutcome === 'failed')
      const abnormalEndReason = task.runEnd?.reason && ABNORMAL_END_REASONS.has(task.runEnd.reason) ? task.runEnd.reason : undefined
      const isAbnormalInterrupted = !isFailed && interruptedNow(task) && abnormalEndReason !== undefined
      // Told once after the restart that interrupted it (`tellRestartInterrupted`); it stays until opened or rerun.
      const isRestartInterrupted = !isFailed && interruptedNow(task) && task.runEnd?.reason === 'host-stopped'
      // Ended so while this Host was running (an Agent process stopped under a live run): not a restart's doing, so the
      // next start does not announce it as one. Runs a shutdown stops are never seen here: no pass runs while closing.
      if (isRestartInterrupted && failedEventId && this.interruptedLog && !this.interruptedLog.has(failedEventId)) {
        const endedAt = Date.parse(task.runEnd!.at)
        if (Number.isFinite(endedAt) && nowMs - endedAt <= RESTART_NOTICE_WINDOW_MS) this.interruptedLog.add(failedEventId)
      }
      const attendedOpened = settle !== undefined && input.isAttendedOpened?.(task.id, settle) === true
      if (
        failedEventId
        && problemAllowed
        && ((isFailed && !attendedOpened && (task.board === undefined || task.board.group === 'attention'))
          || ((isAbnormalInterrupted || isRestartInterrupted) && !attendedOpened && this.byEventId.get(failedEventId)?.active))
      ) {
        stillActive.add(failedEventId)
      }

      const nextObserved: ObservedTask = {
        status: task.status,
        ...(task.runId ? { runId: task.runId } : {}),
        ...(settle ? { settle } : {}),
        wasLive: quietAutomationSettling,
        ...(previous?.completedSettle ? { completedSettle: previous.completedSettle } : {}),
        ...(previous?.problemKey ? { problemKey: previous.problemKey } : {}),
      }

      if (startedSinceSeed && settle) {
        const unknownCount = task.runEnd?.unknownResultCount ?? task.runEnd?.unknownResults?.length ?? 0
        if (unknownCount > 0 && task.board?.reason === 'unknown') {
          const problemKey = `unk:${settle}`
          if (previous?.problemKey !== problemKey && unknownEventId && !this.byEventId.has(unknownEventId)) {
            nextObserved.problemKey = problemKey
            if (!silenced(task, task.automationId, 'problem')) {
              this.append({
                eventId: unknownEventId,
                category: 'problem',
                kind: 'unknown-outcome',
                at: task.runEnd?.at ?? task.updatedAt ?? now,
                active: true,
                sessionId: task.id,
                ...(task.itemId ? { itemId: task.itemId } : {}),
                ...(task.automationId ? { automationId: task.automationId } : {}),
                ...(sanitizedTitle(task.title) ? { sessionTitle: sanitizedTitle(task.title)! } : {}),
                ...excerptOf(input.replyExcerpts?.get(task.id)),
                ...contextOf(task, task.automationId),
                ...(task.runEnd?.reason ? { endReason: task.runEnd.reason } : {}),
                unknownCount,
                private: input.isPrivateSession(task),
                requiredScope: 'run',
              })
              stillActive.add(unknownEventId)
              changed = true
            }
          }
        } else if (isFailed || isAbnormalInterrupted) {
          const problemKey = `err:${settle}`
          if (previous?.problemKey !== problemKey && failedEventId && !this.byEventId.has(failedEventId)) {
            nextObserved.problemKey = problemKey
            if (!silenced(task, task.automationId, 'problem')) {
              const active = !attendedOpened && (isFailed ? task.board === undefined || task.board.group === 'attention' : true)
              this.append({
                eventId: failedEventId,
                category: 'problem',
                kind: 'failed',
                at: task.runEnd?.at ?? task.updatedAt ?? now,
                active,
                sessionId: task.id,
                ...(task.itemId ? { itemId: task.itemId } : {}),
                ...(task.automationId ? { automationId: task.automationId } : {}),
                ...(sanitizedTitle(task.title) ? { sessionTitle: sanitizedTitle(task.title)! } : {}),
                ...excerptOf(input.replyExcerpts?.get(task.id)),
                ...contextOf(task, task.automationId),
                ...(task.runEnd?.reason ? { endReason: task.runEnd.reason } : {}),
                private: input.isPrivateSession(task),
                requiredScope: 'view',
              })
              if (active) stillActive.add(failedEventId)
              changed = true
            }
          }
        } else if (
          task.status === 'idle'
          && (task.runOutcome === undefined || task.runOutcome === 'completed')
          && previous?.completedSettle !== settle
          && readyEventId
          && !this.byEventId.has(readyEventId)
        ) {
          // Suppress intermediate turns when a queued prompt is about to dispatch automatically or the session's team
          // is still running/returning, and suppress individual team-member or review-child completions.
          if (
            !hasPendingContinuation
            && !quietAutomationSettling
            && task.teamOf === undefined
            && task.reviewOf === undefined
            && task.roomOf === undefined
          ) {
            nextObserved.completedSettle = settle
            if (readyAllowed) {
              const kind: NotificationKind = task.automationId
                ? 'schedule-result'
                : teamReturnedLeads.has(task.id)
                  ? 'team-ready'
                  : 'completed'
              const title = readyAutomation
                ? (sanitizedTitle(readyAutomation.name) ?? sanitizedTitle(task.title))
                : sanitizedTitle(task.title)
              this.append({
                eventId: readyEventId,
                category: 'ready',
                kind,
                at: task.updatedAt || now,
                active: true,
                ...(attendedOpened ? { opened: true as const } : {}),
                sessionId: task.id,
                ...(task.itemId ? { itemId: task.itemId } : {}),
                ...(task.automationId ? { automationId: task.automationId } : {}),
                ...(title ? { sessionTitle: title } : {}),
                ...excerptOf(input.replyExcerpts?.get(task.id)),
                ...contextOf(task, task.automationId),
                private: input.isPrivateSession(task),
                requiredScope: 'view',
              })
              stillActive.add(readyEventId)
              changed = true
            }
          }
        }
      }

      this.tasks.set(task.id, nextObserved)
    }

    // 9. Agent Chat Room notifications: relay-limit holds (`room-limit`), `@用户` mentions (`room-mention`),
    // room failures (`failed`), and quiet-round settlements (`room-ready`).
    if (input.rooms === undefined) {
      for (const item of this.byEventId.values()) {
        if (item.active && item.roomId !== undefined) stillActive.add(item.eventId)
      }
    } else {
      const currentRoundRoomCandidates = new Set<string>()
      for (const room of input.rooms) {
        this.roomsStartedInInstance.delete(room.id)
        const roomTitle = roomTitles.get(room.id)
        const projectName =
          room.workspaceId && room.workspaceId !== 'default' ? sanitizedTitle(workspaceNames.get(room.workspaceId), 60) : undefined
        const baseContext = {
          roomId: room.id,
          ...(roomTitle ? { sessionTitle: roomTitle } : {}),
          ...(projectName ? { projectName } : {}),
          private: true,
        }

        if (room.pausedReason === 'relay-limit') {
          const limitEventId = `lim:room:${room.id}:${room.roundKey}`
          upsertStateful(limitEventId, this.baselineRoomLimits, () => ({
            ...baseContext,
            kind: 'room-limit',
            at: now,
            requiredScope: 'run',
          }))
        }

        for (const mention of room.mentions) {
          const mentionEventId = `rdy:at:${room.id}:${mention.messageId}`
          currentRoundRoomCandidates.add(mentionEventId)
          if (room.notifications === 'mute') {
            this.suppressedRoomEvents.add(mentionEventId)
            continue
          }
          if (this.baselineRoomEvents.has(mentionEventId) || this.suppressedRoomEvents.has(mentionEventId)) continue
          stillActive.add(mentionEventId)
          const existingMention = this.byEventId.get(mentionEventId)
          if (existingMention) {
            if (!existingMention.active) {
              existingMention.active = true
              changed = true
            }
            if (mention.opened && !existingMention.opened) {
              existingMention.opened = true
              changed = true
            }
            continue
          }
          const speaker = sanitizedTitle(mention.agentName ?? agents?.get(mention.agentId)?.name, 60)
          this.append({
            ...baseContext,
            eventId: mentionEventId,
            category: 'ready',
            kind: 'room-mention',
            at: mention.at || now,
            active: true,
            ...(mention.opened ? { opened: true as const } : {}),
            targetId: mention.messageId,
            ...(speaker ? { agentName: speaker } : {}),
            ...excerptOf(mention.excerpt),
            requiredScope: 'view',
          })
          changed = true
        }

        for (const failure of room.failures) {
          const failEventId = `err:room:${room.id}:${failure.messageId}`
          currentRoundRoomCandidates.add(failEventId)
          if (this.baselineRoomEvents.has(failEventId)) continue
          stillActive.add(failEventId)
          const existingFail = this.byEventId.get(failEventId)
          if (existingFail) {
            if (!existingFail.active) {
              existingFail.active = true
              changed = true
            }
            continue
          }
          const speaker = sanitizedTitle(failure.agentName ?? (failure.agentId ? agents?.get(failure.agentId)?.name : undefined), 60)
          this.append({
            ...baseContext,
            eventId: failEventId,
            category: 'problem',
            kind: 'failed',
            at: failure.at || now,
            active: true,
            ...(failure.sessionId ? { sessionId: failure.sessionId } : {}),
            targetId: failure.messageId,
            ...(speaker ? { agentName: speaker } : {}),
            ...excerptOf(failure.excerpt),
            requiredScope: 'view',
          })
          changed = true
        }

        if (!room.busy && !room.pausedReason && room.failures.length === 0 && room.settledReply) {
          const readyEventId = `rdy:room:${room.id}:${room.settledReply.messageId}`
          currentRoundRoomCandidates.add(readyEventId)
          if (room.notifications !== 'all') {
            this.suppressedRoomEvents.add(readyEventId)
          } else if (
            !room.settledReply.mentionsUser
            && !this.byEventId.has(`rdy:at:${room.id}:${room.settledReply.messageId}`)
            && !this.baselineRoomEvents.has(readyEventId)
            && !this.suppressedRoomEvents.has(readyEventId)
          ) {
            stillActive.add(readyEventId)
            const existingReady = this.byEventId.get(readyEventId)
            if (existingReady) {
              if (!existingReady.active) {
                existingReady.active = true
                changed = true
              }
              if (room.settledReply.opened && !existingReady.opened) {
                existingReady.opened = true
                changed = true
              }
            } else {
              const speaker = sanitizedTitle(room.settledReply.agentName ?? agents?.get(room.settledReply.agentId)?.name, 60)
              this.append({
                ...baseContext,
                eventId: readyEventId,
                category: 'ready',
                kind: 'room-ready',
                at: room.settledReply.at || now,
                active: true,
                ...(room.settledReply.opened ? { opened: true as const } : {}),
                targetId: room.settledReply.messageId,
                ...(speaker ? { agentName: speaker } : {}),
                ...excerptOf(room.settledReply.excerpt),
                requiredScope: 'view',
              })
              changed = true
            }
          }
        }
      }
      for (const id of this.suppressedRoomEvents) {
        if (!currentRoundRoomCandidates.has(id)) this.suppressedRoomEvents.delete(id)
      }
      for (const id of this.baselineRoomLimits) if (!stillActive.has(id)) this.baselineRoomLimits.delete(id)
      for (const id of this.baselineRoomEvents) if (!currentRoundRoomCandidates.has(id)) this.baselineRoomEvents.delete(id)
    }

    // Prune baseline sets once pre-existing items resolve, and mark any resolved notification inactive.
    for (const id of this.baselineApprovals) if (!stillActive.has(id)) this.baselineApprovals.delete(id)
    for (const id of this.baselineQuestions) if (!stillActive.has(id)) this.baselineQuestions.delete(id)
    for (const id of this.baselineProposals) if (!stillActive.has(id)) this.baselineProposals.delete(id)
    for (const id of this.baselineStuck) if (!stillActive.has(id)) this.baselineStuck.delete(id)
    for (const id of this.baselinePaused) if (!stillActive.has(id)) this.baselinePaused.delete(id)
    for (const id of this.baselinePrNotices) if (!stillActive.has(id)) this.baselinePrNotices.delete(id)
    for (const id of this.baselineRemote) if (!stillActive.has(id)) this.baselineRemote.delete(id)

    for (const item of this.byEventId.values()) {
      if (item.active && !stillActive.has(item.eventId)) {
        item.active = false
        changed = true
      }
    }

    return finalize(changed)
  }

  /** Marks a session's ready notification inactive once a device opens it, or forgets a deleted session. */
  sessionDeleted(sessionId: string): void {
    this.tasks.delete(sessionId)
    this.startedInInstance.delete(sessionId)
    for (const item of this.byEventId.values()) {
      if (item.sessionId === sessionId && item.active) item.active = false
    }
  }

  /** Retires all active notifications belonging to a deleted or archived Agent Chat Room. */
  roomDeleted(roomId: string): void {
    this.roomsStartedInInstance.delete(roomId)
    for (const item of this.byEventId.values()) {
      if (item.roomId === roomId && item.active) item.active = false
    }
  }

  /** Projects the notification feed for one caller, hiding private items from narrower data scopes and windowless native reads. */
  viewFor(options: {
    dataScope: DataScope
    nativeWithoutWindow?: boolean
    attentionOnly?: boolean
    /** Set only for this Mac's local authenticated desktop shell (`host.sock`) so native banners can render latest reply excerpts. */
    allowAttentionExcerpt?: boolean
  }): HostNotificationsView {
    const privateItem = (item: StoredNotification): boolean =>
      item.private || (item.sessionId !== undefined && this.isPrivateNow(item.sessionId))
    const canSee = (item: StoredNotification): boolean => {
      const isPrivate = privateItem(item)
      if (isPrivate && (options.dataScope !== 'all' || options.nativeWithoutWindow)) return false
      if (options.nativeWithoutWindow && (item.kind === 'proposal-ready' || item.kind === 'team-ready' || item.kind === 'pr-feedback')) {
        return false
      }
      return true
    }

    const activeIds: string[] = []
    for (const item of this.byEventId.values()) {
      if (!item.active || !canSee(item)) continue
      activeIds.push(item.eventId)
      if (activeIds.length >= MAX_ACTIVE_ITEMS) break
    }

    const stripBody = options.nativeWithoutWindow === true || (options.attentionOnly === true && options.allowAttentionExcerpt !== true)
    const items = this.history
      .filter(canSee)
      .slice(-MAX_RETAINED_ITEMS)
      .map(item => toPublicItem(item, options.nativeWithoutWindow === true, privateItem(item), stripBody))
    return {
      sequence: this.seq,
      activeIds,
      items,
    }
  }

  currentSequence(): number {
    return this.seq
  }

  /** Recent edge-triggered notifications (`ready` and `problem`) for push adapters such as `NativePush`. */
  settlementItems(): ReadonlyArray<{
    seq: number
    eventId: string
    category: NotificationCategory
    kind: NotificationKind
    at: string
    active: boolean
    opened?: true
    sessionId?: string
    roomId?: string
    automationId?: string
    private: boolean
    requiredScope: DeviceScope
    sessionTitle?: string
    projectName?: string
    excerpt?: string
    endReason?: RunEnd['reason']
  }> {
    return this.history
      .filter(item => item.category === 'ready' || item.category === 'problem')
      .map(item => ({
        seq: item.seq,
        eventId: item.eventId,
        category: item.category,
        kind: item.kind,
        at: item.at,
        active: item.active,
        ...(item.opened ? { opened: true as const } : {}),
        ...(item.sessionId ? { sessionId: item.sessionId } : {}),
        ...(item.roomId ? { roomId: item.roomId } : {}),
        ...(item.automationId ? { automationId: item.automationId } : {}),
        private: item.private || (item.sessionId !== undefined && this.isPrivateNow(item.sessionId)),
        requiredScope: item.requiredScope,
        ...(item.sessionTitle ? { sessionTitle: item.sessionTitle } : {}),
        ...(item.projectName ? { projectName: item.projectName } : {}),
        ...(item.excerpt ? { excerpt: item.excerpt } : {}),
        ...(item.endReason ? { endReason: item.endReason } : {}),
      }))
  }

  /**
   * The runs this Host's restart (or crash) interrupted, settled before its first pass: each is told once as a problem
   * (`endReason: host-stopped`), recorded in the log first so that a further restart does not tell it again.
   */
  private tellRestartInterrupted(
    input: HostNotificationInput,
    silenced: (task: TaskSummary | undefined, automationId: string | undefined, category: NotificationCategory) => boolean,
    contextOf: (task: TaskSummary | undefined, automationId?: string) => { projectName?: string; agentName?: string },
    now: string,
  ): boolean {
    const candidates = this.restartInterrupted
    this.restartInterrupted = []
    if (!this.interruptedLog) return false
    let changed = false
    for (const task of candidates) {
      const settle = boardSettleOf(task)
      if (!settle) continue
      const eventId = `err:${task.id}:${settle}`
      if (this.interruptedLog.has(eventId) || this.byEventId.has(eventId)) continue
      this.interruptedLog.add(eventId)
      const observed = this.tasks.get(task.id)
      if (observed) observed.problemKey = `err:${settle}`
      if (silenced(task, task.automationId, 'problem') || input.isAttendedOpened?.(task.id, settle) === true) continue
      this.append({
        eventId,
        category: 'problem',
        kind: 'failed',
        at: task.runEnd?.at ?? task.updatedAt ?? now,
        active: true,
        sessionId: task.id,
        ...(task.itemId ? { itemId: task.itemId } : {}),
        ...(task.automationId ? { automationId: task.automationId } : {}),
        ...(sanitizedTitle(task.title) ? { sessionTitle: sanitizedTitle(task.title)! } : {}),
        ...contextOf(task, task.automationId),
        endReason: 'host-stopped',
        private: input.isPrivateSession(task),
        requiredScope: 'view',
      })
      changed = true
    }
    return changed
  }

  private seed(input: HostNotificationInput, tasksById: Map<string, TaskSummary>, seededAtMs: number): void {
    this.seeded = true
    this.seededAtMs = seededAtMs
    for (const task of input.tasks) {
      if (task.reviewOf !== undefined || task.roomOf !== undefined) continue
      if (this.startedInInstance.has(task.id)) {
        this.tasks.set(task.id, {
          status: 'running',
          ...(task.runId ? { runId: task.runId } : {}),
          wasLive: true,
        })
        continue
      }
      const settle = boardSettleOf(task)
      this.tasks.set(task.id, {
        status: task.status,
        ...(task.runId ? { runId: task.runId } : {}),
        ...(settle ? { settle } : {}),
        wasLive: isLive(task),
        ...(!isLive(task) && settle ? { completedSettle: settle, problemKey: `seed:${settle}` } : {}),
      })
      const stoppedAt = task.runEnd?.reason === 'host-stopped' ? Date.parse(task.runEnd.at) : Number.NaN
      if (
        settle
        && interruptedNow(task)
        && !task.archived
        && task.personal === undefined
        && task.teamOf === undefined
        && Number.isFinite(stoppedAt)
        && seededAtMs - stoppedAt <= RESTART_NOTICE_WINDOW_MS
      )
        this.restartInterrupted.push(task)
      if (task.status === 'running') {
        const questionsCount = input.questions(task.id).filter(q => q.state === 'pending').length
        const hasApproval = input.approvals.some(a => a.sessionId === task.id && !input.settledApproval(a.id))
        if (waitKindOf(task, { questions: questionsCount, approval: hasApproval }) === 'unrecognized') {
          const askedAt = task.live?.unrecognized?.at ?? task.updatedAt
          this.baselineStuck.add(`stk:${task.id}:${askedAt}`)
        }
      }
    }
    for (const approval of input.approvals) {
      const approvalTask = tasksById.get(approval.sessionId)
      if (approvalTask?.reviewOf !== undefined || approvalTask?.roomOf?.roomId.startsWith('remote:')) continue
      if (this.startedInInstance.has(approval.sessionId)) continue
      if (!input.settledApproval(approval.id)) this.baselineApprovals.add(`apr:${approval.id}`)
    }
    for (const task of input.tasks) {
      if (task.reviewOf !== undefined || task.roomOf?.roomId.startsWith('remote:')) continue
      if (this.startedInInstance.has(task.id)) continue
      for (const question of input.questions(task.id)) {
        if (question.state === 'pending') this.baselineQuestions.add(`qst:${question.id}`)
      }
    }
    for (const proposal of input.workProposals) {
      if (proposal.from.sessionId && this.startedInInstance.has(proposal.from.sessionId)) continue
      if (proposal.kind === 'todo') this.baselineProposals.add(`prp:${proposal.id}`)
    }
    for (const team of input.teams) {
      const round = team.round ?? 1
      for (const note of team.notes ?? []) {
        if (note.kind === 'blocker') this.baselineStuck.add(`stk:team-note:${team.id}:${note.seq}`)
      }
      if (team.state === 'kept') this.teamSettledRounds.add(`${team.id}:${round}:kept`)
      // Ensure existing team leads remain known.
      void tasksById.get(team.leadSessionId)
    }
    for (const automation of input.automations) {
      if (automation.state === 'paused') this.baselinePaused.add(`aps:${automation.id}:${automation.revision}`)
    }
    for (const notice of input.prNotices) {
      this.baselinePrNotices.add(`prf:${notice.sessionId}:${notice.at}`)
    }
    // What a delegation already showed before this Host started is not news.
    for (const remote of input.remoteWork ?? []) {
      if (remote.status === 'waiting-approval') this.baselineRemote.add(`rwa:${remote.postId}:${remote.revision}`)
      else if (remote.status === 'completed') this.baselineRemote.add(`rwd:${remote.postId}`)
      else if (remote.status === 'failed' || remote.status === 'interrupted') this.baselineRemote.add(`rwf:${remote.postId}`)
    }
    for (const room of input.rooms ?? []) {
      if (this.roomsStartedInInstance.has(room.id)) continue
      if (room.pausedReason === 'relay-limit') this.baselineRoomLimits.add(`lim:room:${room.id}:${room.roundKey}`)
      for (const mention of room.mentions) this.baselineRoomEvents.add(`rdy:at:${room.id}:${mention.messageId}`)
      for (const failure of room.failures) this.baselineRoomEvents.add(`err:room:${room.id}:${failure.messageId}`)
      if (room.settledReply) this.baselineRoomEvents.add(`rdy:room:${room.id}:${room.settledReply.messageId}`)
    }
  }

  private append(entry: Omit<StoredNotification, 'seq'>): void {
    const record: StoredNotification = { ...entry, seq: ++this.seq }
    this.byEventId.set(record.eventId, record)
    this.history.push(record)
    while (this.history.length > MAX_RETAINED_ITEMS * 2) {
      const oldest = this.history.shift()
      if (oldest && !oldest.active) this.byEventId.delete(oldest.eventId)
    }
    // Bound inactive entries evicted from `history` in amortized O(1) without O(N^2) scans when active count is large.
    if (this.byEventId.size > this.history.length + MAX_ACTIVE_ITEMS * 2) {
      const retained = new Set(this.history)
      for (const [id, item] of this.byEventId) {
        if (!item.active && !retained.has(item)) this.byEventId.delete(id)
      }
    }
  }
}

function toPublicItem(item: StoredNotification, nativeWithoutWindow = false, isPrivate = false, stripBody = false): HostNotificationItem {
  return {
    seq: item.seq,
    eventId: item.eventId,
    category: item.category,
    kind: item.kind,
    at: item.at,
    active: item.active,
    ...(item.sessionId ? { sessionId: item.sessionId } : {}),
    ...(item.roomId ? { roomId: item.roomId } : {}),
    ...(item.itemId ? { itemId: item.itemId } : {}),
    ...(item.teamId ? { teamId: item.teamId } : {}),
    ...(item.automationId ? { automationId: item.automationId } : {}),
    ...(item.targetId ? { targetId: item.targetId } : {}),
    ...(item.risk ? { risk: item.risk } : {}),
    ...(item.sessionTitle ? { sessionTitle: item.sessionTitle } : {}),
    ...(!nativeWithoutWindow && item.projectName ? { projectName: item.projectName } : {}),
    ...(!nativeWithoutWindow && item.agentName ? { agentName: item.agentName } : {}),
    ...(!nativeWithoutWindow && !stripBody && item.excerpt ? { excerpt: item.excerpt } : {}),
    ...(item.opened ? { opened: true as const } : {}),
    // Always explicit: a client treats a missing marker (an older Host) as private.
    private: isPrivate,
    ...(item.endReason ? { endReason: item.endReason } : {}),
    ...(item.unknownCount !== undefined ? { unknownCount: item.unknownCount } : {}),
    ...(item.questionCount !== undefined ? { questionCount: item.questionCount } : {}),
  }
}
