import { opensTurn, type Approval, type Message, type Subagent, type TeamMember, type TeamSummary } from '@latch-code/protocol'
import { teamsOf } from '../teams/model.ts'

export interface SubagentAncestor {
  id: string
  title: string
}

export interface ObservedAgent {
  kind: 'subagent'
  id: string
  message: Message
  agent: Subagent
  parent?: string | undefined
  parentId?: string | undefined
  ancestors: readonly SubagentAncestor[]
  rootId: string
  siblingIds: readonly string[]
  approval?: Approval | undefined
  depth: number
  childCount: number
  activeChildCount: number
  subtreeActive: boolean
}

export type OverviewAgent = ({ kind: 'session'; member: TeamMember; id: string } | ObservedAgent) & { at: string }

export const agentState = (row: OverviewAgent) =>
  row.kind === 'session' ? row.member.state : row.agent.stopping ? 'stopping' : row.approval ? 'waiting' : row.agent.status

const statePriority = (status: string | undefined) => {
  if (status === 'waiting') return 0
  if (status === 'running' || status === 'starting' || status === 'stopping') return 1
  return 2
}

const priority = (row: OverviewAgent) => statePriority(agentState(row))
const inReadingOrder = (a: OverviewAgent, b: OverviewAgent) => priority(a) - priority(b) || b.at.localeCompare(a.at)

interface SubagentTreeNode {
  row: OverviewAgent & ObservedAgent
  subtreePriority: number
  children: SubagentTreeNode[]
}

const NO_ANCESTORS: readonly SubagentAncestor[] = []

/**
 * Team members are this session's Latch teams; everything a Harness spawns itself is a subagent. Root subagents sort by
 * subtree urgency and recency while nested children stay attached directly under their spawning parent in DFS tree order
 * (with waiting/running children surfaced ahead of settled siblings so the 4-row preview never buries active work).
 */
export function overviewAgents(
  sessionId: string,
  teams: readonly TeamSummary[] | undefined,
  messages: readonly Message[],
  approvals: readonly Approval[],
) {
  const members: OverviewAgent[] = teamsOf(teams, sessionId).flatMap(team =>
    team.members.map(member => ({ kind: 'session' as const, member, id: member.itemId, at: team.createdAt })),
  )
  const pending = new Map<string, Approval>()
  for (const approval of approvals) {
    if (approval.subagentId && !pending.has(approval.subagentId)) pending.set(approval.subagentId, approval)
  }

  function buildTree(rows: readonly Message[], depth: number, ancestors: readonly SubagentAncestor[], rootId?: string): SubagentTreeNode[] {
    const nodes: SubagentTreeNode[] = []
    let peerIds: string[] = []
    const immediateParent = ancestors.at(-1)
    for (const message of rows) {
      // Root members share a delegation turn. A user step inside a child is a follow-up from its parent.
      if (!immediateParent && opensTurn(message)) peerIds = []
      const agent = message.subagent
      if (!agent) continue
      peerIds.push(message.id)
      const currentRootId = rootId ?? message.id
      const approval = pending.get(message.id)
      const nextAncestors = depth < 8 ? [...ancestors, { id: message.id, title: agent.title }] : ancestors
      const rawChildren = depth < 8 ? buildTree(agent.steps, depth + 1, nextAncestors, currentRootId) : []
      // Stable sort keeps siblings of equal priority in spawn order while surfacing waiting/active children first.
      const childNodes = rawChildren.toSorted((a, b) => a.subtreePriority - b.subtreePriority)
      const ownStatus = agent.stopping ? 'stopping' : approval ? 'waiting' : agent.status
      let subtreePriority = statePriority(ownStatus)
      let activeChildCount = 0
      for (const child of childNodes) {
        if (child.subtreePriority < subtreePriority) subtreePriority = child.subtreePriority
        if (child.row.subtreeActive) activeChildCount++
      }
      const row: OverviewAgent & ObservedAgent = {
        kind: 'subagent',
        id: message.id,
        message,
        at: message.createdAt ?? '',
        agent,
        parent: immediateParent?.title,
        parentId: immediateParent?.id,
        ancestors,
        rootId: currentRootId,
        siblingIds: peerIds,
        approval,
        depth,
        childCount: childNodes.length,
        activeChildCount,
        subtreeActive: subtreePriority < 2,
      }
      nodes.push({ row, subtreePriority, children: childNodes })
    }
    return nodes
  }

  const roots = buildTree(messages, 0, NO_ANCESTORS).toSorted(
    (a, b) => a.subtreePriority - b.subtreePriority || b.row.at.localeCompare(a.row.at),
  )
  const children: Array<OverviewAgent & ObservedAgent> = []
  function flatten(nodes: readonly SubagentTreeNode[]) {
    for (const node of nodes) {
      children.push(node.row)
      if (node.children.length) flatten(node.children)
    }
  }
  flatten(roots)
  return { members: members.toSorted(inReadingOrder), children }
}
