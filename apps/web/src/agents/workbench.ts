import type { AppSnapshot, AutomationSummary, HandoffSummary, MemoryProposal, TaskSummary, TeamSummary } from '@latch-code/protocol'
import { waitsOnYou } from '../sessions.ts'
import { composerGate } from '../core/permissions.ts'
import type { ShellState } from '../shell/useShellLayout.tsx'
import { teamOpen } from '../teams/model.ts'
import { agentIndex, isLive, newestCodeFirst, type AgentCodeSession, type TeamDecision } from './agentIndex.ts'
import { isPersonalChat, personalChat, topicOwner } from './chat.ts'
import { agentDelegatedHandoffs, findAgent } from './model.ts'
import { reachState } from './reach.ts'

/** Opening a draft must not redirect a message to a selected peer or overwrite a pending answer. */
export function workbenchDraftState(shell: ShellState, owner: string) {
  const { snapshot, agentMentions } = shell
  const chat = personalChat(snapshot, owner)
  const current = chat?.state === 'ready' ? agentIndex(snapshot).tasks.get(chat.sessionId) : undefined
  const held = !!(
    agentMentions.attempt
    || agentMentions.targetId
    || current?.pendingQuestions
    || shell.delegation.isBusy(owner)
    || (current && shell.submission.isTargetBusy(`session:${current.id}`))
  )
  const writable =
    chat?.state === 'empty'
      ? findAgent(snapshot, owner)?.available
      : current
        && topicOwner(current) === owner
        && !current.archived
        && composerGate({ summary: current, access: shell.access }).kind === 'open'
  return { held, available: !held && !!writable, busy: current?.status === 'running' || current?.status === 'waiting-approval' }
}

/** A suggestion can only point back to an idle local chat with no unsent work. Never change recipients. */
export function canSuggestDraft(shell: ShellState, owner: string, sessionId: string) {
  const { snapshot, access } = shell
  if (
    shell.connection !== 'connected'
    || snapshot.device.status !== 'active'
    || snapshot.device.dataScope !== 'all'
    || !snapshot.tasksComplete
    || !access.scopes.has('run')
    || !access.scopes.has('view')
  )
    return false
  const agent = findAgent(snapshot, owner)
  const chat = personalChat(snapshot, owner)
  if (!agent?.available || agent.workComputer || chat?.state !== 'ready' || chat.sessionId !== sessionId) return false
  const task = agentIndex(snapshot).tasks.get(sessionId)
  return (
    task?.status === 'idle'
    && task.runOutcome !== 'interrupted'
    && !task.automationId
    && workbenchDraftState(shell, owner).available
    && !shell.hasSessionDraft(sessionId)
  )
}

/** The last dispatch in this chat, in Host order. Never fall back to an older success while a new result is missing. */
export function latestChatReturn(snapshot: AppSnapshot, owner: string) {
  const chat = personalChat(snapshot, owner)
  if (!snapshot.tasksComplete || snapshot.device.dataScope !== 'all' || !snapshot.device.scopes.includes('view') || chat?.state !== 'ready')
    return undefined
  const index = agentIndex(snapshot)
  const source = index.tasks.get(chat.sessionId)
  const agent = findAgent(snapshot, owner)
  if (!agent || agent.workComputer || source?.status !== 'idle' || source.archived || topicOwner(source) !== owner) return undefined
  const last = snapshot.handoffs?.findLast(item => item.agentDispatched && item.sourceSessionId === chat.sessionId)
  if (
    last?.status !== 'returned'
    || !last.targetSessionId
    || last.hasDeliveryDraft
    || last.returnScope === 'none'
    || (last.agentDelivery?.state !== 'sent' && last.agentDelivery?.state !== 'carried')
  )
    return undefined
  const result = index.work.get(owner)?.code.get(last.targetSessionId)
  if (result?.handoff !== last || result.group !== 'settled' || result.task.archived || result.task.status !== 'idle') return undefined
  return result
}

export type { AgentCodeSession, TeamDecision } from './agentIndex.ts'

type WorkSnapshot = Pick<AppSnapshot, 'device' | 'tasks' | 'handoffs' | 'teams'> & Partial<Pick<AppSnapshot, 'approvals'>>
type TeamSnapshot = Omit<WorkSnapshot, 'device'> & Partial<Pick<AppSnapshot, 'device'>>
type WorkbenchSnapshot = TeamSnapshot
  & Pick<AppSnapshot, 'automations' | 'agentChats' | 'agentProposals' | 'agentReach' | 'sourceReplyAttention' | 'catalog'>

const NO_ACTIVE_CODE: readonly AgentCodeSession[] = []

/** Sidebar rows are already ordered. Listing an Agent does not sort its completed work. */
export function agentActiveCode(snapshot: WorkSnapshot, owner: string): readonly AgentCodeSession[] {
  return agentIndex(snapshot).work.get(owner)?.active ?? NO_ACTIVE_CODE
}

/** Keep every receipt on the overview, but only one row per dispatched Code session. */
export function agentWork(snapshot: WorkSnapshot, owner: string) {
  const work = agentIndex(snapshot).work.get(owner)
  if (!work) return { code: [] as AgentCodeSession[], teams: [] as TeamSummary[], leads: new Map<string, TaskSummary>() }
  const settled = [...work.code.values()].filter(row => row.group === 'settled')
  settled.sort((a, b) => Number(!!a.task.archived) - Number(!!b.task.archived) || newestCodeFirst(a, b))
  return {
    code: [...work.active, ...settled],
    teams: work.teams.toSorted((a, b) => Number(teamOpen(b)) - Number(teamOpen(a)) || b.updatedAt.localeCompare(a.updatedAt)),
    leads: work.leads,
  }
}

/** A local stop can change independently of the Host snapshot. */
export function teamDecisions(snapshot: TeamSnapshot, stopping: ReadonlySet<string>, sourceId?: string): TeamDecision[] {
  const index = agentIndex(snapshot)
  const waiting = sourceId ? (index.bySource.get(sourceId) ?? []) : index.decisions
  return waiting.filter(item => !stopping.has(item.target.id))
}

/* Skills, schedules and outside material always require their own preview and decision. */
export function trustedWorkbenchMemories(proposals: readonly MemoryProposal[]) {
  return proposals.filter(item => item.state === 'pending' && item.kind === undefined && item.external === false)
}

export interface DelegatedWorkItem {
  handoff: HandoffSummary
  target: TaskSummary | undefined
  bucket: 'attention' | 'delivery' | 'running' | 'waiting-return' | 'returned'
}

export interface AgentWorkbenchData {
  /** Direct topics of this Agent (personal chat, scheduled runs, plugin threads) waiting on the user. */
  attentionSessions: TaskSummary[]
  attentionMembers: TeamDecision[]
  /**
   * Delegated Code handoffs that need user intervention (approval, question, failure, start failure/unknown, or a result
   * held for the person's next message).
   */
  attentionDelegated: DelegatedWorkItem[]
  /** Delegated Code handoffs returned with a delivery draft ready for user confirmation. */
  readyDeliveries: DelegatedWorkItem[]
  /** Pending memory and schedule proposals reported by the Host snapshot. */
  pendingProposals: number
  replyDrafts: NonNullable<AppSnapshot['sourceReplyAttention']>
  /** Outside requests held for the owner because their sender is not on this Agent's list (「谁能找它」): a count only. */
  heldRequests: number
  /** Total items currently needing user attention for this Agent. */
  needsYouCount: number
  /** Running topics of this Agent. */
  runningSessions: TaskSummary[]
  /** Delegated Code handoffs currently starting or running. */
  runningDelegated: DelegatedWorkItem[]
  /** Started Code handoffs whose target session is idle/open and not yet returned, or returned and on its way to the Agent. */
  waitingReturn: DelegatedWorkItem[]
  /** Settled history, including idle handoffs with no return requested. */
  returnedDelegated: DelegatedWorkItem[]
  /** Non-personal open topics of this Agent (plugin-triggered threads, scheduled sessions, retired chats). */
  otherTopics: TaskSummary[]
  /** Schedules owned by this Agent. */
  schedules: AutomationSummary[]
  /** Recent settled schedule runs owned by this Agent. A time that was missed or skipped has no result to list. */
  recentRuns: Array<{ automation: AutomationSummary; run: NonNullable<AutomationSummary['lastRun']> }>
  /** Schedules whose latest time passed without a run. */
  missedSchedules: AutomationSummary[]
}

/** A held result needs a message, never approval of a later turn in the same Code session. */
export function workbenchApprovalTasks(data: AgentWorkbenchData): TaskSummary[] {
  return [
    ...data.attentionSessions,
    ...data.attentionDelegated.flatMap(({ handoff, target }) => (handoff.status === 'started' && target ? [target] : [])),
  ]
}

function classifyHandoff(
  handoff: HandoffSummary,
  target: TaskSummary | undefined,
  stopping: ReadonlySet<string>,
): DelegatedWorkItem['bucket'] {
  if (handoff.status === 'start-failed' || handoff.status === 'start-unknown') return 'attention'
  if (handoff.status === 'starting') return 'running'
  if (handoff.status === 'returned') {
    // Held for the person's next message: the Agent does not have it until they write in its chat.
    if (handoff.agentDelivery?.state === 'carry') return 'attention'
    if (handoff.agentDelivery?.state === 'waiting') return 'waiting-return'
    return handoff.hasDeliveryDraft ? 'delivery' : 'returned'
  }
  if (target && !target.archived) {
    if (stopping.has(target.id) && isLive(target)) return 'running'
    if (target.board?.group === 'attention' || waitsOnYou(target)) return 'attention'
    if (target.board?.group === 'running' || isLive(target)) return 'running'
  }
  return handoff.returnScope === 'none' ? 'returned' : 'waiting-return'
}

/**
 * Pure Host-snapshot projection for one Agent's Home workbench.
 * Every active topic and delegated handoff of `owner` is partitioned cleanly with zero duplication.
 */
export function agentWorkbenchData(
  snapshot: WorkbenchSnapshot,
  owner: string,
  stopping: ReadonlySet<string> = new Set(),
): AgentWorkbenchData {
  const index = agentIndex(snapshot)
  const ownOpen = index.topics.get(owner) ?? []
  const attentionSessions: TaskSummary[] = []
  const runningSessions: TaskSummary[] = []
  for (const task of ownOpen) {
    if (stopping.has(task.id) && isLive(task)) runningSessions.push(task)
    else if (task.board?.group === 'attention' || waitsOnYou(task)) attentionSessions.push(task)
    else if (task.board?.group === 'running' || isLive(task)) runningSessions.push(task)
  }
  const rank = (task: TaskSummary) => (task.board?.reason === 'approval' ? 0 : waitsOnYou(task) ? 1 : 2)
  attentionSessions.sort((a, b) => rank(a) - rank(b))

  const delegated = agentDelegatedHandoffs(snapshot, owner).map(({ handoff, target }) => ({
    handoff,
    target,
    bucket: index.superseded.has(handoff) ? ('returned' as const) : classifyHandoff(handoff, target, stopping),
  }))
  const attentionMembers = (index.byOwner.get(owner) ?? []).filter(item => !stopping.has(item.target.id))
  const attentionDelegated = delegated.filter(item => item.bucket === 'attention')
  const readyDeliveries = delegated.filter(item => item.bucket === 'delivery')
  const runningDelegated = delegated.filter(item => item.bucket === 'running')
  const waitingReturn = delegated.filter(item => item.bucket === 'waiting-return')
  const returnedDelegated = delegated.filter(item => item.bucket === 'returned')

  const otherTopics = ownOpen.filter(task => !isPersonalChat(snapshot, task))
  const schedules = index.schedules.get(owner) ?? []
  const attentionIds = new Set(attentionSessions.map(task => task.id))
  const recentRuns = schedules
    .filter((automation): automation is AutomationSummary & { lastRun: NonNullable<AutomationSummary['lastRun']> } => {
      const run = automation.lastRun
      if (!run || run.state === 'running' || run.state === 'waiting' || run.state === 'missed' || run.state === 'skipped') return false
      return !run.sessionId || !attentionIds.has(run.sessionId)
    })
    .map(automation => ({ automation, run: automation.lastRun }))
    .toSorted((a, b) => b.run.at.localeCompare(a.run.at))
  const missedSchedules = schedules.filter(automation => automation.lastRun?.state === 'missed')

  const pendingProposals = snapshot.agentProposals?.[owner]?.pending ?? 0
  const replyDrafts = index.replies.get(owner) ?? []
  const heldRequests = reachState(snapshot, owner)?.held ?? 0
  const needsYouCount =
    replyDrafts.length
    + attentionSessions.length
    + attentionMembers.length
    + attentionDelegated.length
    + readyDeliveries.length
    + pendingProposals
    + heldRequests

  return {
    attentionSessions,
    attentionMembers,
    attentionDelegated,
    readyDeliveries,
    pendingProposals,
    replyDrafts,
    heldRequests,
    needsYouCount,
    runningSessions,
    runningDelegated,
    waitingReturn,
    returnedDelegated,
    otherTopics,
    schedules,
    recentRuns,
    missedSchedules,
  }
}

/**
 * What 「更多」 on an Agent's 主页 holds that a person should look at now, so it opens by itself: a schedule whose time
 * passed without a run, and an outside reply nobody can say was delivered. Counts only; they are never stored.
 */
export function moreAttention(
  data: Pick<AgentWorkbenchData, 'missedSchedules'>,
  outside: readonly { unknownCount: number }[] | undefined,
): { missed: number; unverified: number } {
  return {
    missed: data.missedSchedules.length,
    unverified: (outside ?? []).reduce((sum, group) => sum + group.unknownCount, 0),
  }
}

/** Number of waiting items across an Agent's chat, topics, delegated Code handoffs, delivery drafts, and proposals. */
export function agentNeedsYouCount(snapshot: WorkbenchSnapshot, owner: string, stopping: ReadonlySet<string> = new Set()): number {
  return agentWorkbenchData(snapshot, owner, stopping).needsYouCount
}
