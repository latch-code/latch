import type { AppSnapshot, AutomationSummary, HandoffSummary, TaskSummary } from '@latch-code/protocol'
import { waitsOnYou } from '../sessions.ts'
import { isPersonalChat, topicOwner } from './chat.ts'
import { agentDelegatedHandoffs } from './model.ts'

export interface DelegatedWorkItem {
  handoff: HandoffSummary
  target: TaskSummary | undefined
  bucket: 'attention' | 'delivery' | 'running' | 'waiting-return' | 'returned'
}

export interface AgentWorkbenchData {
  /** Direct topics of this Agent (personal chat, scheduled runs, plugin threads) waiting on the user. */
  attentionSessions: TaskSummary[]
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
  /** Returned Code handoffs without an active delivery draft (already returned history). */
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
  return 'waiting-return'
}

/**
 * Pure Host-snapshot projection for one Agent's Home workbench.
 * Every active topic and delegated handoff of `owner` is partitioned cleanly with zero duplication.
 */
export function agentWorkbenchData(
  snapshot: Pick<AppSnapshot, 'tasks' | 'handoffs' | 'automations' | 'agentChats' | 'agentProposals' | 'sourceReplyAttention' | 'catalog'>,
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
    replyDrafts.length + attentionSessions.length + attentionDelegated.length + readyDeliveries.length + pendingProposals

  return {
    attentionSessions,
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
  snapshot: Pick<AppSnapshot, 'tasks' | 'handoffs' | 'automations' | 'agentChats' | 'agentProposals' | 'sourceReplyAttention' | 'catalog'>,
  owner: string,
  stopping: ReadonlySet<string> = new Set(),
): number {
  return agentWorkbenchData(snapshot, owner, stopping).needsYouCount
}
