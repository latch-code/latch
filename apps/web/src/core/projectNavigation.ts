import {
  readsProjectFiles,
  type AppSnapshot,
  type ProjectBranch,
  type ProjectCoordinatorSummary,
  type WorkItemSummary,
} from '@latch-code/protocol'

export type ProjectAction =
  | { kind: 'governance' | 'resume' }
  | { kind: 'proposal' | 'verification' | 'proof'; itemId: string; title: string }

type Source = Pick<AppSnapshot, 'device' | 'projectCoordinators' | 'tasks' | 'items' | 'agentRooms'>

/** Apply the current device scope before indexing any project names or room snippets. */
export function projectSources({ device, projectCoordinators, tasks, items, agentRooms }: Source) {
  const files = device.scopes.includes('view') && readsProjectFiles(device.dataScope)
  const all = files && device.dataScope === 'all'
  return {
    tasks,
    ...(files && items ? { items: all ? items : items.filter(item => !item.private) } : {}),
    ...(files && projectCoordinators
      ? { projectCoordinators: all ? projectCoordinators : projectCoordinators.filter(row => !row.coordinator?.sharePersonalMemory) }
      : {}),
    ...(all && agentRooms ? { agentRooms } : {}),
  }
}

export function proposalTitle(proposal: { no?: number; title: string }) {
  return proposal.no === undefined ? proposal.title : 'LT-' + proposal.no + ' · ' + proposal.title
}

/** These are actionable even without a backing session or a new message. The inbox and the tree share the order. */
export function projectActions(project: ProjectCoordinatorSummary | undefined, work: readonly WorkItemSummary[]): ProjectAction[] {
  const pending: ProjectAction[] = []
  if (project?.governancePending) pending.push({ kind: 'governance' })
  for (const state of ['open', 'pending_verify'] as const)
    for (const proposal of project?.proposals ?? []) {
      if (proposal.state !== state) continue
      pending.push({
        kind: state === 'open' ? 'proposal' : 'verification',
        itemId: 'proposal:' + proposal.id,
        title: proposalTitle(proposal),
      })
    }
  if (project?.coordinator?.startPending) pending.push({ kind: 'resume' })
  for (const item of work)
    if (item.board.group === 'deliver' && item.dispatchedSessionIds?.length && !item.closedAt && !item.reviewed)
      pending.push({ kind: 'proof', itemId: item.id, title: item.title })
  return pending
}

export function projectAttention(row: ProjectBranch | undefined) {
  const actions = projectActions(row?.coordinator, row?.work ?? [])
  const question = row?.rooms.find(room => room.decision)
  const governance = actions[0]?.kind === 'governance'
  const next = actions[0]
  const roomId = !next || next.kind === 'proof' ? question?.id : undefined
  // ProjectBranch.attention already counts a coordinator's uncertain first turn.
  const home = (row?.attention ?? 0) + actions.length - Number(governance) - Number(!!row?.coordinator?.coordinator?.startPending)
  const total = home + Number(governance) + (row?.rooms.filter(room => room.decision).length ?? 0)
  return {
    home,
    total,
    governance,
    roomId,
    itemId: next && 'itemId' in next ? next.itemId : row?.work.find(item => item.board.group === 'attention')?.id,
  }
}

/** Use real member workspaces for started tasks. A launch suggestion is not evidence that a task ran there. */
export function projectTaskIndex(source: Pick<AppSnapshot, 'tasks' | 'items'>) {
  const result = new Map<string, WorkItemSummary[]>()
  if (!source.items?.length) return result
  const workspaces = new Map(source.tasks.map(task => [task.id, task.workspaceId]))
  for (const item of source.items) {
    const projects = item.sessionIds.length ? new Set(item.sessionIds.map(id => workspaces.get(id))) : [item.projectId]
    for (const id of projects) {
      if (!id || id === 'default') continue
      const rows = result.get(id)
      if (rows) rows.push(item)
      else result.set(id, [item])
    }
  }
  return result
}
