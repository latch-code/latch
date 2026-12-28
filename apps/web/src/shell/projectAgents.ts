import { GENERAL_AGENT_ID, type AppSnapshot, type CustomAgentSummary } from '@latch-code/protocol'
import type { BoardColumnGroup } from '../board/model.ts'
import { listedAgents, readsAgents } from '../agents/model.ts'
import { defineCopy, formatNumber, plural } from '../core/i18n.ts'
import { PROJECT_GROUPS, type ProjectCards } from './projectCards.ts'
import { projectActors, projectAssignments, type ProjectStages } from './projectTaskFilter.ts'

const COPY = defineCopy(
  {
    lead: '统筹',
    attention: (n: number) => `${formatNumber(n)} 项需要你`,
    running: (n: number) => `进行中 ${formatNumber(n)} 个任务`,
    home: '默认项目',
    room: '聊天室成员',
    schedule: '定时',
    recent: '近期有任务',
  },
  {
    lead: 'Coordinator',
    attention: (n: number) => plural(n, { one: '{n} needs you', other: '{n} need you' }),
    running: (n: number) => plural(n, { one: '{n} task running', other: '{n} tasks running' }),
    home: 'Default project',
    room: 'Room member',
    schedule: 'Schedule',
    recent: 'Recent tasks',
  },
)

/** What brings an Agent into a project, the closest first: the order of the words and of the rows. */
const TIES = ['lead', 'attention', 'running', 'home', 'room', 'schedule', 'recent'] as const
interface Tie {
  kind: (typeof TIES)[number]
  /** Tasks, for the two kinds that count them. */
  count: number
}

export interface ProjectAgent {
  agent: CustomAgentSummary
  lead: boolean
  /** Every tie, the closest first. */
  ties: Tie[]
}

/** The words beside a name: more of them would say less. */
export const SHOWN_TIES = 2

export function tieWords({ kind, count }: Tie): string {
  return kind === 'attention' || kind === 'running' ? COPY[kind](count) : COPY[kind]
}

/**
 * The Agents of one project, each once, by what the snapshot shows of them there: its coordinator, whoever dispatched,
 * runs or owns a task on its board, those that start in it by default, and the members and schedule owners of its rooms
 * and schedules. The board decides which tasks count, so an Agent leaves with the last of them. Undefined where this
 * device may not read Agents, or while the Host holds their list back: that is not a project without any.
 */
export function projectAgents(
  snapshot: AppSnapshot,
  project: string,
  { lead, cards, stages }: { lead: string | undefined; cards: ProjectCards; stages: ProjectStages },
): ProjectAgent[] | undefined {
  if (!readsAgents(snapshot) || !snapshot.device.scopes.includes('view') || !snapshot.customAgents) return undefined
  const groups = new Map<string, BoardColumnGroup>()
  for (const group of PROJECT_GROUPS) {
    for (const card of cards.groups[group]) groups.set(card.id, group)
    for (const proposal of stages.accepted[group]) groups.set(proposal.id, group)
  }
  const work = new Map<string, Set<string>>()
  const assignments = projectAssignments(cards.groups, projectActors(snapshot, project, cards), { stages, snapshot })
  for (const { person, cards: own } of assignments.values()) {
    if (!person || person.harness) continue
    // One task it both dispatched and runs is still one task.
    const tasks = work.get(person.id) ?? new Set<string>()
    for (const id of own) tasks.add(id)
    work.set(person.id, tasks)
  }
  const members = new Set(
    snapshot.agentRooms?.flatMap(room => (room.workspaceId === project && !room.archived ? room.memberIds : [])) ?? [],
  )
  const owners = new Set(
    snapshot.automations?.flatMap(item => (item.projectId === project ? [item.customAgentId ?? GENERAL_AGENT_ID] : [])) ?? [],
  )
  const rows = (listedAgents(snapshot) ?? []).flatMap((agent): ProjectAgent[] => {
    const tasks = [...(work.get(agent.id) ?? [])].map(id => groups.get(id))
    const attention = tasks.filter(group => group === 'attention').length
    const running = tasks.filter(group => group === 'running').length
    const counts: Record<Tie['kind'], number | boolean> = {
      lead: agent.id === lead,
      attention,
      running,
      // An Agent of another computer starts its work there, where this project is not.
      home: agent.defaultProjectId === project && !agent.workComputer,
      room: members.has(agent.id),
      schedule: owners.has(agent.id),
      recent: tasks.length > 0 && !attention && !running,
    }
    const ties = TIES.flatMap(kind => (counts[kind] ? [{ kind, count: Number(counts[kind]) }] : []))
    return ties.length ? [{ agent, lead: agent.id === lead, ties }] : []
  })
  const closest = (row: ProjectAgent) => TIES.indexOf(row.ties[0]!.kind)
  return rows.toSorted((a, b) => closest(a) - closest(b))
}
