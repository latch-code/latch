import { isBackingSession, type AppSnapshot, type ComputerSummary } from '@latch-code/protocol'
import { sessionAgent } from '../agents/model.ts'
import { roomsEnabled } from '../agents/rooms/roomsModel.ts'
import { roomState } from '../agents/roster.ts'
import { executionState, pendingApprovals, spaceOf, type Space } from '../sessions.ts'

type Computer = Pick<ComputerSummary, 'hostId' | 'name'>
export type RunningItem = {
  id: string
  title: string
  topic?: string | undefined
  stopping?: boolean
} & ({ kind: 'session' | 'room'; remote?: Computer } | { kind: 'agent'; remote: Computer })

export type Activity = Record<Space, RunningItem[]>

/** Count destinations, never their copies under Pinned, projects or team members. A remote running total
 * mixes spaces and can include sessions the directory does not list, so only use its individually listed rows. */
export function runningWork(
  snapshot: Pick<AppSnapshot, 'tasks' | 'approvals' | 'catalog' | 'agentRooms' | 'customAgents' | 'generalAgent'>,
  {
    connected,
    ownHostId,
    agents,
    stopping,
    computers,
    focus,
  }: {
    connected: boolean
    ownHostId: string | undefined
    agents: boolean
    stopping: ReadonlySet<string>
    computers?: readonly ComputerSummary[] | undefined
    focus?: string | undefined
  },
): Activity {
  const work: Activity = { code: [], agents: [] }
  if (connected && (!focus || ownHostId === focus)) {
    const approvals = pendingApprovals(snapshot.approvals)
    for (const task of snapshot.tasks) {
      if (task.archived || isBackingSession(task)) continue
      const state = executionState(task, { stopping: stopping.has(task.id), approval: approvals.has(task.id) })
      if (state !== 'running' && state !== 'stopping') continue
      const space = spaceOf(task)
      if (!agents && space === 'agents') continue
      const owner = space === 'agents' ? sessionAgent(snapshot, task)?.name : undefined
      work[space].push({
        kind: 'session',
        id: task.id,
        title: owner || task.title,
        topic: owner && task.title !== owner ? task.title : undefined,
        stopping: state === 'stopping',
      })
    }
    if (agents && roomsEnabled(snapshot)) {
      for (const room of snapshot.agentRooms ?? []) {
        if (!room.archived && roomState(room) === 'running') work.agents.push({ kind: 'room', id: room.id, title: room.title })
      }
    }
  }
  for (const computer of computers ?? []) {
    if (computer.local || computer.state !== 'online' || (focus && focus !== computer.hostId)) continue
    const remote = { hostId: computer.hostId, name: computer.name }
    for (const row of computer.sessions ?? []) {
      if (row.status === 'running') work.code.push({ kind: 'session', id: row.taskId, title: row.title, remote })
    }
    if (!agents) continue
    for (const row of computer.agents ?? []) {
      if (row.status === 'running') work.agents.push({ kind: 'agent', id: row.id, title: row.name, remote })
    }
    for (const row of computer.rooms ?? []) {
      if (row.status === 'running') work.agents.push({ kind: 'room', id: row.id, title: row.title, remote })
    }
  }
  return work
}
