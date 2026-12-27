import type { BoardGroup, BoardReason } from './board.ts'
import type { TaskStatus, TaskSummary } from './sessions.ts'

const trimPath = (path: string) => path.replace(/[\\/]+$/u, '') || path
const within = (path: string, root: string) => {
  const [inner, outer] = [trimPath(path), trimPath(root)]
  return inner === outer || inner.startsWith(`${outer}/`) || inner.startsWith(`${outer}\\`)
}

/** Recorded project identity wins over overlapping paths; legacy sessions use the deepest primary. */
export function projectForSession<T extends { id: string; path: string; folders?: readonly { path: string }[] }>(
  task: Pick<TaskSummary, 'cwd' | 'workspaceId' | 'mode'>,
  workspaces: readonly T[],
): T | undefined {
  if (task.mode === 'chat') return undefined
  if (task.workspaceId !== undefined && task.workspaceId !== 'default') return workspaces.find(project => project.id === task.workspaceId)
  const saved = workspaces.filter(project => project.id !== 'default')
  if (task.workspaceId === 'default') {
    return task.cwd === undefined
      ? undefined
      : saved.find(project => (project.folders ?? [{ path: project.path }]).some(folder => trimPath(folder.path) === trimPath(task.cwd!)))
  }
  if (task.cwd === undefined) return undefined
  return saved.filter(project => within(task.cwd!, project.path)).toSorted((a, b) => trimPath(b.path).length - trimPath(a.path).length)[0]
}

export const PROJECT_SESSIONS_TOOL_NAME = 'list_project_sessions'
export const CODE_SESSION_INSPECT_TOOL_NAME = 'inspect_code_session'
export const PROJECT_SESSIONS_RESULT_SOURCE = 'Host Code project sessions: summary data'
export const CODE_SESSION_INSPECT_RESULT_SOURCE = 'Host Code session: read-only inspection data'
export const PROJECT_SESSIONS_LIMIT = 12

/** `recent` orders by update time. `all` also includes archived sessions. */
export const PROJECT_SESSIONS_VIEWS = ['all', 'attention', 'running', 'recent'] as const
export type ProjectSessionsView = (typeof PROJECT_SESSIONS_VIEWS)[number]
export const CODE_SESSION_INSPECT_PARTS = ['summary', 'changes', 'recent_turns'] as const
export type CodeSessionInspectPart = (typeof CODE_SESSION_INSPECT_PARTS)[number]
export interface ProjectSessionProject {
  id: string
  name: string
}

export interface ProjectSessionEntry {
  sessionId: string
  title: string
  status: TaskStatus
  updatedAt: string
  group?: BoardGroup
  reason?: BoardReason
  branch?: string
  harnessId?: string
  pendingQuestions?: number
  lastActivity?: string
  archived?: true
}

export interface CodeSessionInspectChanges {
  files: number
  add: number
  del: number
  paths: string[]
  truncated?: true
}

export interface CodeSessionInspectTurn {
  role: 'user' | 'assistant'
  text: string
  at?: string
}

export interface CodeSessionInspectResult {
  source: typeof CODE_SESSION_INSPECT_RESULT_SOURCE
  status: 'ok'
  sessionId: string
  title: string
  project: ProjectSessionProject
  sessionStatus: TaskStatus
  /** Local inspection only. Older tool receipts may only carry the timestamp. */
  runId?: string
  updatedAt: string
  part: CodeSessionInspectPart
  /** True when called from an external channel (e.g. Lark): clamped to safe status & summary only. */
  externalClamped?: true
  branch?: string
  harnessId?: string
  group?: BoardGroup
  reason?: BoardReason
  pendingQuestions?: number
  lastActivity?: string
  summary?: string
  /** The inspector could not read the files. This does not mean there are zero changes. */
  changesUnavailable?: true
  changes?: CodeSessionInspectChanges
  turns?: CodeSessionInspectTurn[]
}

export type ProjectSessionsResult = { source: typeof PROJECT_SESSIONS_RESULT_SOURCE; partial: boolean } & (
  | {
      status: 'ok'
      project: ProjectSessionProject
      view: ProjectSessionsView
      since?: string
      /** Matching sessions in the available list, exact across the project only when `partial` is false. */
      totalMatched: number
      hasMore: boolean
      sessions: ProjectSessionEntry[]
    }
  | {
      status: 'choose-project'
      reason: 'missing' | 'ambiguous' | 'not-found'
      projects: ProjectSessionProject[]
      totalMatched: number
      hasMore: boolean
    }
)

type ProjectMembership = Pick<
  TaskSummary,
  | 'workspaceId'
  | 'personal'
  | 'agent'
  | 'agentPrivate'
  | 'generalChat'
  | 'origin'
  | 'automationId'
  | 'pluginCreation'
  | 'imported'
  | 'reviewOf'
  | 'roomOf'
  | 'projectCoordinatorOf'
>

/** An execution owned by another surface, never an ordinary conversation to list or hand work to. */
export function isBackingSession(task: Pick<TaskSummary, 'roomOf' | 'reviewOf' | 'projectCoordinatorOf'>): boolean {
  return task.reviewOf !== undefined || task.roomOf !== undefined || task.projectCoordinatorOf !== undefined
}

/** Match by saved ownership, including legacy sessions in the start directory. */
export function projectSessionEligible(task: ProjectMembership, projectId: string): boolean {
  return (
    (task.workspaceId ?? 'default') === projectId
    && !task.personal
    && !task.agent
    && !task.agentPrivate
    && !task.generalChat
    && !task.origin
    && !task.automationId
    && !task.pluginCreation
    && !task.imported
    && !isBackingSession(task)
  )
}

const GROUP_ORDER = { attention: 0, running: 1, deliver: 2, done: 3 } satisfies Record<BoardGroup, number>

export function projectSessionOrder(a: ProjectSessionEntry, b: ProjectSessionEntry, view: ProjectSessionsView): number {
  const group = (row: ProjectSessionEntry) => (row.archived ? 5 : row.group ? GROUP_ORDER[row.group] : 4)
  const byGroup = view === 'recent' ? 0 : group(a) - group(b)
  const byGroupAndTime = byGroup || Date.parse(b.updatedAt) - Date.parse(a.updatedAt)
  if (byGroupAndTime) return byGroupAndTime
  if (a.sessionId === b.sessionId) return 0
  return a.sessionId < b.sessionId ? -1 : 1
}
