import type { AgentAvatar, AppSnapshot, ProjectProposal, HarnessInfo, TaskSummary } from '@latch-code/protocol'
import { findAgent, readsAgents, sessionAgent } from '../agents/model.ts'
import { GROUP_LABELS, groupOf, type BoardCard, type BoardColumnGroup } from '../board/model.ts'
import { runningHarness, harnessName } from '../composerChoice.ts'
import { PROJECT_GROUPS, cardName, cardMembers, type ProjectCards } from './projectCards.ts'

type Identity = { id: string; name: string; avatar?: AgentAvatar; harness?: HarnessInfo }
export interface ProjectActor {
  executor?: string
  dispatcher?: string
  execution?: Identity
  dispatch?: Identity
}

/** Attribution follows the visible handoff. A project's current coordinator need not have started its older sessions. */
export function projectActors(snapshot: AppSnapshot, project: string, cards: ProjectCards) {
  const actors = new Map<string, ProjectActor>()
  const sources = new Map<string, TaskSummary>()
  const coordinator = snapshot.projectCoordinators?.find(item => item.projectId === project)?.coordinator
  if (readsAgents(snapshot)) {
    for (const task of snapshot.tasks) if (task.agent || task.generalChat) sources.set(task.id, task)
  }
  for (const task of cards.tasks) {
    const person = sources.has(task.id) && sessionAgent(snapshot, task)
    const harness = runningHarness(snapshot.catalog, task)
    const execution = person || (harness && { id: harness.id, name: harnessName(harness), harness })
    actors.set(task.id, execution ? { executor: execution.name, execution } : {})
  }
  for (const handoff of snapshot.handoffs ?? []) {
    if (!handoff.agentDispatched || !handoff.targetSessionId || (handoff.status !== 'started' && handoff.status !== 'returned')) continue
    const actor = actors.get(handoff.targetSessionId)
    if (!actor) continue
    const source = handoff.sourceSessionId
    const lead = source === coordinator?.sessionId ? coordinator : undefined
    const avatar = lead && readsAgents(snapshot) ? findAgent(snapshot, lead.agentId)?.avatar : undefined
    const dispatch = lead
      ? { id: lead.agentId, name: lead.name, ...(avatar ? { avatar } : {}) }
      : sessionAgent(snapshot, sources.get(source))
    // A later dispatch with no visible name also supersedes attribution for the earlier one.
    if (dispatch) {
      actor.dispatcher = dispatch.name
      actor.dispatch = dispatch
    } else {
      delete actor.dispatcher
      delete actor.dispatch
    }
  }
  return actors
}

/** Search only what this project exposes. Raw item.sessionIds and project-wide handoff sources are never searchable. */
export function projectMatches(card: BoardCard, actors: ReadonlyMap<string, ProjectActor>, query: string) {
  if (!query.trim()) return true
  const fields = [cardName(card), GROUP_LABELS[groupOf(card)]]
  if (card.kind === 'proposal') for (const entry of card.proposal.entries) fields.push(entry.title)
  for (const session of cardMembers(card)) {
    const actor = actors.get(session.id)
    fields.push(session.title, session.worktree?.branch ?? session.branch ?? '', actor?.executor ?? '', actor?.dispatcher ?? '')
  }
  const text = fields.join('\n').toLowerCase()
  return query
    .trim()
    .toLowerCase()
    .split(/\s+/u)
    .every(token => text.includes(token))
}

export type ProjectAssignment = {
  key: string
  role: 'dispatch' | 'execution' | 'unstarted'
  person?: Identity
  cards: Set<string>
  counts: Partial<Record<BoardColumnGroup, number>>
}

export type ProjectStages = ReturnType<typeof projectStages>
export function projectStages(groups: ProjectCards['groups'], proposals: ProjectProposal[] = [], now: number) {
  const accepted: Record<BoardColumnGroup, ProjectProposal[]> = { attention: [], running: [], deliver: [], todo: [], done: [] }
  const counts = { attention: 0, running: 0, deliver: 0, todo: 0, done: 0 }
  for (const p of proposals) {
    if (!p.no) continue
    if (p.state === 'completed') {
      if (now - Date.parse(p.updatedAt ?? p.createdAt) <= 7 * 86_400_000) accepted.done.push(p)
    } else if (p.state === 'pending_verify' || p.failed || p.unavailable) accepted.attention.push(p)
    else if (p.state === 'running') accepted.running.push(p)
    else accepted.todo.push(p)
  }
  for (const stage of PROJECT_GROUPS) counts[stage] = groups[stage].length + accepted[stage].length
  return { accepted, counts }
}

/** A multi-session item can involve several people. Count it once per role and identity, using its board status. */
export function projectAssignments(
  groups: ProjectCards['groups'],
  actors: ReadonlyMap<string, ProjectActor>,
  extra?: { stages: ProjectStages; snapshot: AppSnapshot },
) {
  const rows = new Map<string, ProjectAssignment>()
  const add = (card: Pick<BoardCard, 'id'>, group: BoardColumnGroup, role: ProjectAssignment['role'], person?: Identity) => {
    const key = JSON.stringify([role, person?.harness ? 'engine' : 'agent', person?.id])
    let row = rows.get(key)
    if (!row) {
      row = { key, role, ...(person ? { person } : {}), cards: new Set(), counts: {} }
      rows.set(key, row)
    }
    if (row.cards.has(card.id)) return
    row.cards.add(card.id)
    row.counts[group] = (row.counts[group] ?? 0) + 1
  }
  for (const group of PROJECT_GROUPS) {
    for (const p of extra?.stages.accepted[group] ?? []) {
      const owner = p.owner && extra && findAgent(extra.snapshot, p.owner)
      if (owner) add(p, group, 'execution', owner)
      else if (!p.owner) add(p, group, 'unstarted')
    }
    for (const card of groups[group]) {
      const members = cardMembers(card)
      if (!members.length && card.kind === 'item' && card.item.sessionIds.length === 0) add(card, group, 'unstarted')
      for (const task of members) {
        const identity = actors.get(task.id)
        if (identity?.dispatch) add(card, group, 'dispatch', identity.dispatch)
        if (identity?.execution) add(card, group, 'execution', identity.execution)
      }
    }
  }
  return rows
}
