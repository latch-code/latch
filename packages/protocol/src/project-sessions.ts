import type { BoardGroup, BoardReason } from './board.ts'
import type { TaskStatus, TaskSummary } from './sessions.ts'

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
>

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
    && !task.reviewOf
    && !task.roomOf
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
