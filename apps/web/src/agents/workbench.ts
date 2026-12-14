import type { AppSnapshot, AutomationSummary, HandoffSummary, TaskSummary, TeamSummary } from '@latch-code/protocol'
import { waitsOnYou } from '../sessions.ts'
import { composerGate } from '../core/permissions.ts'
import type { ShellState } from '../shell/useShellLayout.tsx'
import { memberAtWork, teamOpen } from '../teams/model.ts'
import { isPersonalChat, personalChat, topicOwner } from './chat.ts'
import { agentDelegatedHandoffs, findAgent, readsAgents } from './model.ts'

/** Opening a draft must not redirect a message to a selected peer or overwrite a pending answer. */
export function workbenchDraftState(shell: ShellState, owner: string) {
  const { snapshot, agentMentions } = shell
  const chat = personalChat(snapshot, owner)
  const current = chat?.state === 'ready' ? snapshot.tasks.find(task => task.id === chat.sessionId) : undefined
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

export interface AgentCodeSession {
  task: TaskSummary
  handoff: HandoffSummary
  dispatches: number
}

/** A follow-up creates another handoff, not another session. Keep all receipts on the overview and in chat. */
export function agentWork(snapshot: Pick<AppSnapshot, 'device' | 'tasks' | 'handoffs' | 'teams'>, owner: string) {
  const code = new Map<string, AgentCodeSession>()
  const leads = new Map<string, TaskSummary>()
  const teams: TeamSummary[] = []
  if (readsAgents(snapshot) && snapshot.device.scopes?.includes('view')) {
    for (const task of snapshot.tasks) if (topicOwner(task) === owner) leads.set(task.id, task)
    for (const { handoff, target } of agentDelegatedHandoffs(snapshot, owner)) {
      if (!handoff.agentDispatched || !target || topicOwner(target)) continue
      const previous = code.get(target.id)
      if (previous) previous.dispatches++
      else {
        code.set(target.id, { task: target, handoff, dispatches: 1 })
        leads.set(target.id, target)
      }
    }
    for (const team of snapshot.teams ?? []) if (leads.has(team.leadSessionId)) teams.push(team)
  }
  const active = new Set(teams.filter(teamOpen).map(team => team.leadSessionId))
  const priority = ({ task, handoff }: AgentCodeSession) => {
    if (task.archived) return 4
    if (waitsOnYou(task) || task.board?.group === 'attention' || handoff.agentDelivery?.state === 'carry') return 0
    if (active.has(task.id) || isLive(task)) return 1
    return handoff.hasDeliveryDraft ? 2 : 3
  }
  return {
    code: [...code.values()].toSorted((a, b) => priority(a) - priority(b) || newestFirst(a.task, b.task)),
    teams: teams.toSorted((a, b) => Number(teamOpen(b)) - Number(teamOpen(a)) || b.updatedAt.localeCompare(a.updatedAt)),
    leads,
  }
}

type TeamSnapshot = Pick<AppSnapshot, 'tasks' | 'handoffs' | 'teams'> & Partial<Pick<AppSnapshot, 'device'>>

export interface TeamDecision {
  owner: string
  target: TaskSummary
  member: string
}

/** Match both ends of an open team before showing its decisions outside the lead conversation. */
export function teamDecisions(snapshot: TeamSnapshot, stopping: ReadonlySet<string>, sourceId?: string): TeamDecision[] {
  const { device, teams } = snapshot
  if (!teams?.length || !device || !readsAgents({ device }) || !device.scopes?.includes('view')) return []
  const tasks = new Map(snapshot.tasks.map(task => [task.id, task]))
  const sources = new Map<string, string>()
  for (const task of snapshot.tasks) {
    const owner = topicOwner(task)
    if (owner && (!sourceId || sourceId === task.id)) sources.set(task.id, owner)
  }
  const leads = new Map(sources)
  const direct = new Set<string>()
  for (const handoff of snapshot.handoffs ?? []) {
    const owner = sources.get(handoff.sourceSessionId)
    const id = handoff.targetSessionId
    if (!owner || !id || !tasks.has(id)) continue
    if (handoff.status === 'started') direct.add(id)
    if (handoff.agentDispatched && (handoff.status === 'started' || handoff.status === 'returned')) leads.set(id, owner)
  }
  const waiting = new Map<string, TeamDecision>()
  for (const team of teams) {
    const owner = leads.get(team.leadSessionId)
    if (!owner || !teamOpen(team)) continue
    for (const member of team.members) {
      const target = member.sessionId && tasks.get(member.sessionId)
      if (!target || target.archived || stopping.has(target.id) || direct.has(target.id) || topicOwner(target)) continue
      if (target.teamOf?.teamId !== team.id || target.teamOf.leadSessionId !== team.leadSessionId) continue
      // Once a member has settled, a new prompt in its session no longer belongs to this team round.
      if (!memberAtWork(member.state) && !(member.state === 'failed' && target.board?.reason === 'failed')) continue
      if (target.board?.group !== 'attention' && !waitsOnYou(target)) continue
      waiting.set(target.id, { owner, target, member: member.name || member.title })
    }
  }
  return [...waiting.values()].sort(
    (a, b) => Number(waitsOnYou(b.target)) - Number(waitsOnYou(a.target)) || newestFirst(a.target, b.target),
  )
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
  /** Recent settled schedule runs owned by this Agent. */
  recentRuns: Array<{ automation: AutomationSummary; run: NonNullable<AutomationSummary['lastRun']> }>
}

const newestFirst = (a: TaskSummary, b: TaskSummary) => b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id)

const isLive = (task: TaskSummary) => task.status === 'running' || task.status === 'waiting-approval'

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
  snapshot: TeamSnapshot & Pick<AppSnapshot, 'automations' | 'agentChats' | 'agentProposals' | 'sourceReplyAttention' | 'catalog'>,
  owner: string,
  stopping: ReadonlySet<string> = new Set(),
): AgentWorkbenchData {
  const ownOpen = snapshot.tasks.filter(task => !task.archived && topicOwner(task) === owner).toSorted(newestFirst)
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
    bucket: classifyHandoff(handoff, target, stopping),
  }))
  const attentionMembers = teamDecisions(snapshot, stopping).filter(item => item.owner === owner)
  const attentionDelegated = delegated.filter(item => item.bucket === 'attention')
  const readyDeliveries = delegated.filter(item => item.bucket === 'delivery')
  const runningDelegated = delegated.filter(item => item.bucket === 'running')
  const waitingReturn = delegated.filter(item => item.bucket === 'waiting-return')
  const returnedDelegated = delegated.filter(item => item.bucket === 'returned')

  const otherTopics = ownOpen.filter(task => !isPersonalChat(snapshot, task))
  const schedules = (snapshot.automations ?? []).filter(item => item.customAgentId === owner)
  const attentionIds = new Set(attentionSessions.map(task => task.id))
  const recentRuns = schedules
    .filter((automation): automation is AutomationSummary & { lastRun: NonNullable<AutomationSummary['lastRun']> } => {
      const run = automation.lastRun
      if (!run || run.state === 'running' || run.state === 'waiting') return false
      return !run.sessionId || !attentionIds.has(run.sessionId)
    })
    .map(automation => ({ automation, run: automation.lastRun }))
    .toSorted((a, b) => b.run.at.localeCompare(a.run.at))

  const pendingProposals = snapshot.agentProposals?.[owner]?.pending ?? 0
  const replyDrafts = (snapshot.sourceReplyAttention ?? []).filter(
    item => item.agentId === owner && ownOpen.some(task => task.id === item.sessionId),
  )
  const needsYouCount =
    replyDrafts.length
    + attentionSessions.length
    + attentionMembers.length
    + attentionDelegated.length
    + readyDeliveries.length
    + pendingProposals

  return {
    attentionSessions,
    attentionMembers,
    attentionDelegated,
    readyDeliveries,
    pendingProposals,
    replyDrafts,
    needsYouCount,
    runningSessions,
    runningDelegated,
    waitingReturn,
    returnedDelegated,
    otherTopics,
    schedules,
    recentRuns,
  }
}

/** Number of waiting items across an Agent's chat, topics, delegated Code handoffs, delivery drafts, and proposals. */
export function agentNeedsYouCount(
  snapshot: TeamSnapshot & Pick<AppSnapshot, 'automations' | 'agentChats' | 'agentProposals' | 'sourceReplyAttention' | 'catalog'>,
  owner: string,
  stopping: ReadonlySet<string> = new Set(),
): number {
  return agentWorkbenchData(snapshot, owner, stopping).needsYouCount
}
