import type { AgentRoomSummary } from './agent-rooms.ts'
import type { AppSnapshot } from './snapshot.ts'
import type { WorkItemSummary } from './work-items.ts'
import type { DispatchPreferences } from './agent-dispatch.ts'
import type { Approval, TaskStatus } from './sessions.ts'
import type { AgentQuestion } from './questions.ts'

/** Immutable Host provenance. Moving to another role or data scope always starts another conversation. */
export interface ProjectCoordinatorMembership {
  projectId: string
  agentId: string
  milestone: number
  personalMemoryTainted?: true
}

export interface ProjectCoordinatorSummary {
  governancePending?: true
  ledgerRevision?: number
  proposals?: {
    id: string
    title: string
    no?: number
    state: 'open' | 'assigned' | 'unassigned' | 'running' | 'pending_verify' | 'completed'
  }[]

  projectId: string
  revision: number
  milestone: number
  /** Present only on a bound project. The Agent's private configuration never travels with this record. */
  coordinator?: {
    agentId: string
    name: string
    sharePersonalMemory: boolean
    /** Only a version explicitly released by a full-access device may supply role instructions to a shared turn. */
    sharedRole?: 'current' | 'changed'
    dispatchMode: DispatchPreferences['mode']
    canDispatch: boolean
    unavailable?: true
    /** The first execution could not be confirmed. Never substitute another first message. */
    startPending?: true
    sessionId?: string
    status?: TaskStatus
    harnessId?: string
    runId?: string
    pendingQuestions?: number
    updatedAt?: string
  }
  hasGoal?: true
  memoryCount: number
}

export interface ProjectMemory {
  id: string
  text: string
  createdAt: string
  outsideMemory?: true
}

export interface ProjectCoordinatorMessage {
  id: string
  role: 'user' | 'assistant'
  text: string
  outside?: true
  /** Set only for a Host-authored return matched to this conversation, never inferred from a session ID in text. */
  returnedSessionId?: string
  streaming?: true
}

/** Read on demand in the project only. No transcripts, goals or memory bodies in the navigation snapshot. */
export interface ProjectCoordinatorDetail extends ProjectCoordinatorSummary {
  /** For a conditional read of this active turn. Never persisted or reused for another project. */
  readTag?: string
  goal?: string
  memories: ProjectMemory[]
  history: Array<{ milestone: number; agentId: string; retiredAt: string; sharePersonalMemory: boolean; sessionId: string }>
  messages: ProjectCoordinatorMessage[]
  questions?: AgentQuestion[]
  approvals?: Approval[]
  hasOlder?: true
  /** When a single reply spans pages, continue before this UTF-16 index of the first message. */
  olderEnd?: number
}

/** The last, provisional message replaces the previous provisional message. All settled rows remain unchanged. */
export interface ProjectCoordinatorProgress extends ProjectCoordinatorSummary {
  progress: true
  readTag: string
  messages: ProjectCoordinatorMessage[]
}

export interface ProjectWrite {
  requestId: string
  baseRevision: number
}

/** The only part of a private Agent definition eligible for release. No personal chat or remembered facts. */
export interface ProjectRolePreview {
  agentId: string
  revision: number
  content: string
}

export interface ProjectCoordinatorUpdate extends ProjectWrite {
  agentId?: string
  sharePersonalMemory?: boolean
  /** Omit to preserve the published version, or send null to stop using it. */
  roleRevision?: number | null
  dispatchMode?: DispatchPreferences['mode']
  /** Empty text clears the goal. */
  goal?: string
}

export interface ProjectCoordinatorInput extends ProjectWrite {
  milestone: number
  prompt: string
}

export interface ProjectCoordinatorReceipt {
  requestId: string
  sessionId: string
  milestone: number
}

export interface ProjectMemoryInput extends ProjectWrite {
  text: string
  outsideMemory?: true
}

/** Well-formed Unicode with no ASCII controls except tab, carriage return and newline. */
export const PROJECT_MULTILINE = /^[\t\n\r\u0020-\u007e\u0080-\ud7ff\ue000-\u{10ffff}]*$/u
export const PROJECT_GOAL = /^[^\p{Cc}\p{Zl}\p{Zp}\p{Surrogate}]*$/u

export const PROJECT_CONTEXT_LIMITS = {
  goal: 240,
  memories: 128,
  memoryChars: 4096,
  memoryBytes: 256 * 1024,
} as const

export interface ProjectBranch {
  rooms: AgentRoomSummary[]
  work: WorkItemSummary[]
  coordinator?: ProjectCoordinatorSummary
  attention: number
  running: number
  failed: number
}
function branch(map: Map<string, ProjectBranch>, id: string) {
  const found = map.get(id)
  if (found) return found
  const next: ProjectBranch = { rooms: [], work: [], attention: 0, running: 0, failed: 0 }
  map.set(id, next)
  return next
}

/** Derive all sidebars together. An actual member's saved folder wins over an item's suggested start folder. */
export function projectTreeOf(snapshot: Pick<AppSnapshot, 'tasks' | 'items' | 'projectCoordinators' | 'agentRooms'>) {
  const children = new Map<string, ProjectBranch>()
  const grouped = new Set<string>()
  const members = new Set<string>()
  const byId = snapshot.items?.length ? new Map(snapshot.tasks.map(task => [task.id, task])) : undefined
  const dispatched = new Set<string>()
  for (const item of snapshot.items ?? []) {
    for (const id of item.dispatchedSessionIds ?? []) dispatched.add(id)
  }
  for (const item of snapshot.items ?? []) {
    const projects = new Set<string>()
    let background: Set<string> | undefined
    if (!item.sessionIds.length && item.projectId) projects.add(item.projectId)
    for (const id of item.sessionIds) {
      members.add(id)
      const task = byId?.get(id)
      if (!task?.workspaceId || task.workspaceId === 'default') continue
      projects.add(task.workspaceId)
      // A preset's members keep their own work items. They follow the dispatched lead even when listed before it.
      const lead = task.teamOf?.leadSessionId
      const member = lead && dispatched.has(lead) && byId?.get(lead)?.workspaceId === task.workspaceId
      if (!task.pinned && !task.archived && (dispatched.has(id) || member)) {
        grouped.add(id)
        background ??= new Set<string>()
        background.add(task.workspaceId)
      }
    }
    for (const id of projects) {
      const row = branch(children, id)
      if (background?.has(id)) row.work.push(item)
      if (item.board.group === 'attention') {
        row.attention++
        if (item.board.reason === 'failed') row.failed++
      }
      if (item.board.group === 'running') row.running++
    }
  }
  for (const task of snapshot.tasks) {
    if (!task.workspaceId || task.workspaceId === 'default' || !task.board?.card || task.archived || members.has(task.id)) continue
    if (task.board.group === 'attention') {
      const row = branch(children, task.workspaceId)
      row.attention++
      if (task.board.reason === 'failed') row.failed++
    }
    if (task.board.group === 'running') branch(children, task.workspaceId).running++
  }
  for (const room of snapshot.agentRooms ?? []) if (room.workspaceId && !room.archived) branch(children, room.workspaceId).rooms.push(room)
  for (const project of snapshot.projectCoordinators ?? []) {
    const row = branch(children, project.projectId)
    row.coordinator = project
    if (
      project.coordinator?.startPending
      || project.coordinator?.status === 'waiting-approval'
      || (project.coordinator?.status === 'running' && project.coordinator.pendingQuestions)
    )
      row.attention++
    else if (project.coordinator?.status === 'running') row.running++
  }
  return { children, grouped }
}
