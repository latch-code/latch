import { isBackingSession, type AppSnapshot, type BoardGroup, type ComputerSummary, type TaskSummary } from '@latch-code/protocol'

/** Where a card of another computer leads: that computer and its own ID for the session. */
export interface RemoteCardMeta {
  hostId: string
  taskId: string
  computerName: string
  projectName?: string
}

export interface RemoteCard {
  task: TaskSummary
  meta: RemoteCardMeta
}

const cardId = (hostId: string, taskId: string) => `${hostId}::${taskId}`

/**
 * One other computer's cards on this window's board: its sessions, by the IDs this window gives them. With that
 * computer's own data at hand (`live`) a 待办 that waits on the person is one card, its first waiting session, as it is
 * one card there. Otherwise the directory's sessions are all there is to draw. The board and 「需要你」 (`needsYouList.ts`)
 * both read this, so neither can hold a card the other does not know.
 */
export function remoteCards(computer: ComputerSummary, live: AppSnapshot | null | undefined, untitled: string): RemoteCard[] {
  const base = { hostId: computer.hostId, computerName: computer.name }
  if (live) {
    const projects = new Map(
      (live.catalog?.workspaces ?? []).flatMap(item => (item.id === 'default' ? [] : [[item.id, item.name] as const])),
    )
    const byId = new Map(live.tasks.map(task => [task.id, task]))
    const shown = (task: TaskSummary) => !task.archived && !isBackingSession(task) && !task.teamOf
    const waits = (task: TaskSummary | undefined) => !!task && shown(task) && task.board?.card === true && task.board.group === 'attention'
    const folded = new Set<string>()
    for (const item of live.items ?? []) {
      if (item.board.group !== 'attention') continue
      for (const id of item.sessionIds.filter(id => waits(byId.get(id))).slice(1)) folded.add(id)
    }
    return live.tasks.flatMap(task => {
      if (!shown(task) || folded.has(task.id)) return []
      const projectName = task.workspaceId ? projects.get(task.workspaceId) : undefined
      return [
        {
          task: { ...task, id: cardId(computer.hostId, task.id) },
          meta: { ...base, taskId: task.id, ...(projectName ? { projectName } : {}) },
        },
      ]
    })
  }
  return (computer.sessions ?? []).map(session => {
    const group: BoardGroup =
      session.boardGroup
      ?? (session.status === 'waiting' || session.status === 'failed' ? 'attention' : session.status === 'running' ? 'running' : 'done')
    const task = {
      id: cardId(computer.hostId, session.taskId),
      title: session.title || untitled,
      harnessId: 'remote',
      mode: 'agent',
      status:
        session.status === 'waiting'
          ? 'waiting-approval'
          : session.status === 'running'
            ? 'running'
            : session.status === 'failed'
              ? 'failed'
              : 'idle',
      createdAt: session.updatedAt,
      updatedAt: session.updatedAt,
      workspaceId: session.project?.id ?? 'default',
      board: {
        card: true,
        group,
        ...(session.status === 'waiting'
          ? { reason: 'approval' as const }
          : session.status === 'failed'
            ? { reason: 'failed' as const }
            : {}),
      },
    } as TaskSummary
    return { task, meta: { ...base, taskId: session.taskId, ...(session.project?.name ? { projectName: session.project.name } : {}) } }
  })
}
