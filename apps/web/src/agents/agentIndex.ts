import {
  waitKindOf,
  type AppSnapshot,
  type Approval,
  type AutomationSummary,
  type HandoffSummary,
  type TaskSummary,
  type TeamSummary,
} from '@latch-code/protocol'
import { waitsOnYou } from '../sessions.ts'
import { memberAtWork, teamOpen } from '../teams/model.ts'
import { topicOwner } from './chat.ts'

type Snapshot = Pick<AppSnapshot, 'tasks'>
  & Partial<Pick<AppSnapshot, 'approvals' | 'device' | 'handoffs' | 'teams' | 'automations' | 'sourceReplyAttention'>>

type Receipt = { handoff: HandoffSummary; target: TaskSummary | undefined }

export interface TeamDecision {
  owner: string
  target: TaskSummary
  member: string
}

export interface AgentCodeSession {
  task: TaskSummary
  handoff: HandoffSummary
  dispatches: number
  group: 'attention' | 'running' | 'settled'
  team?: TeamSummary
}

interface Work {
  leads: Map<string, TaskSummary>
  teams: TeamSummary[]
  code: Map<string, AgentCodeSession>
  active: AgentCodeSession[]
}

export const newestFirst = (a: TaskSummary, b: TaskSummary) => b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id)
export const isLive = (task: TaskSummary) => task.status === 'running' || task.status === 'waiting-approval'

export const codeTime = ({ task, handoff }: AgentCodeSession) => (handoff.status === 'returned' ? handoff.updatedAt : task.updatedAt)
export const newestCodeFirst = (a: AgentCodeSession, b: AgentCodeSession) =>
  codeTime(b).localeCompare(codeTime(a)) || a.task.id.localeCompare(b.task.id)

function add<T>(groups: Map<string, T[]>, key: string, value: T) {
  const list = groups.get(key)
  if (list) list.push(value)
  else groups.set(key, [value])
}

function buildIndex(snapshot: Snapshot) {
  const tasks = new Map<string, TaskSummary>()
  const topics = new Map<string, TaskSummary[]>()
  const approvals = new Map<string, Approval[]>()
  for (const approval of snapshot.approvals ?? []) add(approvals, approval.sessionId, approval)
  const asking = new Set(approvals.keys())
  const receipts = new Map<string, Receipt[]>()
  const schedules = new Map<string, AutomationSummary[]>()
  const replies = new Map<string, NonNullable<AppSnapshot['sourceReplyAttention']>>()
  const canRead = snapshot.device?.dataScope === 'all' && snapshot.device.scopes?.includes('view')
  const work = new Map<string, Work>()
  for (const task of snapshot.tasks) {
    tasks.set(task.id, task)
    const owner = topicOwner(task)
    if (!owner) continue
    if (!task.archived) add(topics, owner, task)
    if (!canRead) continue
    let group = work.get(owner)
    if (!group) {
      group = { leads: new Map(), teams: [], code: new Map(), active: [] }
      work.set(owner, group)
    }
    group.leads.set(task.id, task)
  }
  for (const list of topics.values()) list.sort(newestFirst)
  for (const schedule of snapshot.automations ?? []) {
    if (schedule.customAgentId) add(schedules, schedule.customAgentId, schedule)
  }
  for (const reply of snapshot.sourceReplyAttention ?? []) {
    const task = tasks.get(reply.sessionId)
    if (task && !task.archived && topicOwner(task) === reply.agentId) add(replies, reply.agentId, reply)
  }

  const direct = new Map<string, Set<string>>()
  function link(target: string, source: string) {
    if (!direct.has(target)) direct.set(target, new Set())
    direct.get(target)!.add(source)
  }
  const latest = new Map<string, HandoffSummary>()
  const superseded = new Set<HandoffSummary>()
  for (const handoff of snapshot.handoffs ?? []) {
    if (handoff.status === 'withdrawn' || handoff.status === 'closed') continue
    const owner = topicOwner(tasks.get(handoff.sourceSessionId))
    if (!owner) continue
    const target = handoff.targetSessionId ? tasks.get(handoff.targetSessionId) : undefined
    add(receipts, owner, { handoff, target })
    if (!target || topicOwner(target)) continue
    if (!handoff.agentDispatched) {
      if (handoff.status === 'started') link(target.id, handoff.sourceSessionId)
      continue
    }
    if (handoff.status !== 'started' && handoff.status !== 'returned') continue
    // The Host appends in dispatch order. An earlier handoff can return later or get a newer draft.
    const previous = latest.get(target.id)
    if (previous?.status === 'started') superseded.add(previous)
    latest.set(target.id, handoff)
    const group = work.get(owner)
    if (!group) continue
    group.leads.set(target.id, target)
    const earlier = group.code.get(target.id)
    if (earlier) {
      earlier.dispatches++
      earlier.handoff = handoff
    } else {
      group.code.set(target.id, { task: target, handoff, dispatches: 1, group: 'settled' })
    }
  }
  for (const [target, handoff] of latest) {
    if (handoff.status === 'started') link(target, handoff.sourceSessionId)
  }
  const decisions: TeamDecision[] = []
  const bySource = new Map<string, TeamDecision[]>()
  const byOwner = new Map<string, TeamDecision[]>()
  const openTeams = new Map<string, TeamSummary>()
  const blockedLeads = new Set<string>()
  const seenMembers = new Set<string>()
  for (const team of snapshot.teams ?? []) {
    const lead = team.leadSessionId
    const dispatch = latest.get(lead)
    const source = dispatch?.sourceSessionId ?? lead
    const owner = topicOwner(tasks.get(source))
    if (!canRead || !owner) continue
    const live = teamOpen(team)
    if (live) openTeams.set(lead, team)
    // Automatic returns wait for the team. An open team after a return belongs to another turn.
    if (live && dispatch?.status === 'returned') continue
    work.get(owner)?.teams.push(team)
    if (!live) continue
    for (const member of team.members) {
      const target = member.sessionId && tasks.get(member.sessionId)
      if (!target || target.archived || topicOwner(target) || seenMembers.has(target.id)) continue
      if (target.teamOf?.teamId !== team.id || target.teamOf.leadSessionId !== lead) continue
      // A later independent prompt to a settled member is not part of this round.
      if (!memberAtWork(member.state) && !(member.state === 'failed' && target.board?.reason === 'failed')) continue
      if (target.board?.group !== 'attention' && !waitsOnYou(target)) continue
      seenMembers.add(target.id)
      blockedLeads.add(lead)
      const name = member.name || member.title
      // A direct handoff takes precedence in its own chat, and once across the overview.
      const linked = direct.get(target.id)
      const decision = { owner, target, member: name }
      if (!linked?.has(source)) add(bySource, source, decision)
      if (!linked) decisions.push(decision)
    }
  }
  const byWait = (a: TeamDecision, b: TeamDecision) =>
    Number(waitsOnYou(b.target)) - Number(waitsOnYou(a.target)) || newestFirst(a.target, b.target)
  for (const item of decisions.sort(byWait)) add(byOwner, item.owner, item)
  for (const list of bySource.values()) list.sort(byWait)
  const rank = { attention: 0, running: 1, settled: 2 }
  for (const group of work.values()) {
    for (const row of group.code.values()) {
      const team = openTeams.get(row.task.id)
      if (team) row.team = team
      row.group = codeGroup(row, asking, blockedLeads)
      if (row.group !== 'settled') group.active.push(row)
    }
    group.active.sort((a, b) => rank[a.group] - rank[b.group] || newestCodeFirst(a, b))
  }
  return { tasks, topics, asking, approvals, receipts, superseded, schedules, replies, work, decisions, bySource, byOwner }
}

function codeGroup({ task, handoff, team }: AgentCodeSession, asking: Set<string>, blockedLeads: Set<string>): AgentCodeSession['group'] {
  if (task.archived) return 'settled'
  if (handoff.hasDeliveryDraft || handoff.agentDelivery?.state === 'carry') return 'attention'
  // After the dispatch returned a person can start unrelated work in the same session.
  if (handoff.status === 'returned') return 'settled'
  if (blockedLeads.has(task.id) || waitKindOf(task, { approval: asking.has(task.id) }) || task.board?.group === 'attention')
    return 'attention'
  if (!task.board && (task.status === 'failed' || task.runOutcome === 'failed')) return 'attention'
  return team || isLive(task) ? 'running' : 'settled'
}

// Keyed by the structural-shared `tasks` slice plus the exact dependent slices and permission scope, so a new
// top-level `shareSnapshot` wrapper (e.g. revision/room/notice changes) reuses the cached index in O(1) without
// sharing across different permission scopes.
interface CachedAgentIndex {
  approvals: Snapshot['approvals']
  handoffs: Snapshot['handoffs']
  teams: Snapshot['teams']
  automations: Snapshot['automations']
  sourceReplyAttention: Snapshot['sourceReplyAttention']
  dataScope: string | undefined
  scopesKey: string | undefined
  index: ReturnType<typeof buildIndex>
}

const bySnapshot = new WeakMap<Snapshot, ReturnType<typeof buildIndex>>()
const byTasks = new WeakMap<readonly TaskSummary[], CachedAgentIndex>()
export function agentIndex(snapshot: Snapshot) {
  const exact = bySnapshot.get(snapshot)
  if (exact) return exact
  const dataScope = snapshot.device?.dataScope
  const scopesKey = snapshot.device?.scopes ? snapshot.device.scopes.join(',') : undefined
  const cached = byTasks.get(snapshot.tasks)
  if (
    cached
    && cached.approvals === snapshot.approvals
    && cached.handoffs === snapshot.handoffs
    && cached.teams === snapshot.teams
    && cached.automations === snapshot.automations
    && cached.sourceReplyAttention === snapshot.sourceReplyAttention
    && cached.dataScope === dataScope
    && cached.scopesKey === scopesKey
  ) {
    bySnapshot.set(snapshot, cached.index)
    return cached.index
  }
  const index = buildIndex(snapshot)
  bySnapshot.set(snapshot, index)
  byTasks.set(snapshot.tasks, {
    approvals: snapshot.approvals,
    handoffs: snapshot.handoffs,
    teams: snapshot.teams,
    automations: snapshot.automations,
    sourceReplyAttention: snapshot.sourceReplyAttention,
    dataScope,
    scopesKey,
    index,
  })
  return index
}
