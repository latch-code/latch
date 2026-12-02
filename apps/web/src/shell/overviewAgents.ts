import type { Approval, Message, Subagent, TeamMember, TeamSummary } from '@latch-code/protocol'
import { teamsOf } from '../teams/model.ts'

export interface ObservedAgent {
  kind: 'subagent'
  id: string
  message: Message
  agent: Subagent
  parent?: string | undefined
  parentId?: string | undefined
  siblingIds: readonly string[]
  request?: Message | undefined
  approval?: Approval | undefined
}

export type OverviewAgent = ({ kind: 'session'; member: TeamMember; id: string } | ObservedAgent) & { at: string }

export const agentState = (row: OverviewAgent) =>
  row.kind === 'session' ? row.member.state : row.agent.stopping ? 'stopping' : row.approval ? 'waiting' : row.agent.status

const priority = (row: OverviewAgent) => {
  const status = agentState(row)
  if (status === 'waiting') return 0
  if (status === 'running' || status === 'starting') return 1
  return 2
}
const inReadingOrder = (a: OverviewAgent, b: OverviewAgent) => priority(a) - priority(b) || b.at.localeCompare(a.at)

/** Team members are this session's Latch teams; everything a Harness spawns itself is a subagent, nested by parentage. */
export function overviewAgents(
  sessionId: string,
  teams: readonly TeamSummary[] | undefined,
  messages: readonly Message[],
  approvals: readonly Approval[],
) {
  const members: OverviewAgent[] = teamsOf(teams, sessionId).flatMap(team =>
    team.members.map(member => ({ kind: 'session' as const, member, id: member.itemId, at: team.createdAt })),
  )
  const children: Array<OverviewAgent & ObservedAgent> = []
  const requests = new Map(messages.filter(message => message.role === 'user').map(message => [message.id, message]))
  const pending = new Map<string, Approval>()
  for (const approval of approvals) {
    if (approval.subagentId && !pending.has(approval.subagentId)) pending.set(approval.subagentId, approval)
  }
  function visit(rows: readonly Message[], parent?: string, parentId?: string) {
    const peerIds = rows.filter(message => Boolean(message.subagent)).map(message => message.id)
    for (const message of rows) {
      const agent = message.subagent
      if (!agent) continue
      const request = agent.team?.userMessageId ? requests.get(agent.team.userMessageId) : undefined
      // Team members are Latch's own sessions; whatever a Harness spawns itself is a subagent, marked turn or not.
      children.push({
        kind: 'subagent',
        id: message.id,
        message,
        at: message.createdAt ?? '',
        agent,
        parent,
        parentId,
        siblingIds: peerIds,
        request,
        approval: pending.get(message.id),
      })
      visit(agent.steps, agent.title, message.id)
    }
  }
  visit(messages)
  return { members: members.toSorted(inReadingOrder), children: children.toSorted(inReadingOrder) }
}
