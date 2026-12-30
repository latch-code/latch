import { createContext, useContext, useMemo, useSyncExternalStore } from 'react'
import type { AppSnapshot, TaskSummary, WorkItemSummary } from '@latch-code/protocol'
import { readsAgents } from '../agents/model.ts'
import { parseTime } from '../core/hostClock.ts'
import { awaitsReview } from '../core/projectNavigation.ts'
import type { NeedsYouItem } from '../core/needsYou.ts'
import { rowMark, rowStatus, type ApprovalHint, type RowMark, type RowStatus } from '../sessions.ts'
import { ProjectTreeContext, useProjectBranch } from './projectTree.ts'

type Members = {
  tasks: ReadonlyMap<string, TaskSummary>
  agents: Pick<AppSnapshot, 'customAgents' | 'generalAgent'>
  catalog: AppSnapshot['catalog']
  offline: boolean
  approvals: ReadonlyMap<string, ApprovalHint>
  stopping: ReadonlySet<string>
}
const members = createContext<Members | null>(null)
export const DispatchProvider = members.Provider
export const useDispatchIndex = () => useContext(members)

/** Only the project's visible dispatched sessions can contribute a branch or a drag source. */
export function useDispatchMembers(
  snapshot: AppSnapshot,
  rail: boolean,
  offline: boolean,
  approvals: Members['approvals'],
  stopping: Members['stopping'],
) {
  const grouped = useContext(ProjectTreeContext)?.grouped
  const enabled = rail && !!grouped?.size
  const tasks = enabled ? snapshot.tasks : undefined
  const catalog = enabled ? snapshot.catalog : undefined
  const customAgents = enabled && readsAgents(snapshot) ? snapshot.customAgents : undefined
  const generalAgent = enabled && readsAgents(snapshot) ? snapshot.generalAgent : undefined
  return useMemo(() => {
    if (!grouped || !tasks) return null
    const index = new Map<string, TaskSummary>()
    for (const task of tasks) if (grouped.has(task.id)) index.set(task.id, task)
    return {
      tasks: index,
      approvals,
      stopping,
      catalog,
      agents: { ...(customAgents && { customAgents }), ...(generalAgent && { generalAgent }) },
      offline,
    }
  }, [grouped, tasks, catalog, customAgents, generalAgent, offline, approvals, stopping])
}

export interface DispatchRow {
  item: WorkItemSummary
  /** The member whose state the row says. */
  task: TaskSummary
  count: number
}

export function dispatchRows(project: string, work: readonly WorkItemSummary[], tasks: ReadonlyMap<string, TaskSummary>) {
  const active: DispatchRow[] = [],
    returned: DispatchRow[] = []
  for (const item of work) {
    const own = item.sessionIds.flatMap(id => {
      const task = tasks.get(id)
      return task?.workspaceId === project && !task.archived && !task.pinned ? [task] : []
    })
    if (!own.length) continue
    const task = own.find(t => t.board?.group === item.board.group) ?? own[0]!
    const row = { item, task, count: own.length }
    if (item.board.group === 'done' || (item.board.group === 'deliver' && !task.worktree)) returned.push(row)
    else active.push(row)
  }
  // A member streaming more output does not move its row under the pointer.
  active.sort((a, b) => (parseTime(a.item.createdAt) ?? 0) - (parseTime(b.item.createdAt) ?? 0) || a.item.id.localeCompare(b.item.id))
  return { active, returned }
}

/** A single dispatch can receive an approval or a stop before its board card catches up.
 * A multi-session task still speaks for the group, never just its representative session. */
export function itemMark(item: WorkItemSummary, status?: RowStatus): RowMark | undefined {
  if (status && item.sessionIds.length === 1 && (status.kind === 'stopping' || status.kind === 'waiting' || item.board.group === 'running'))
    return rowMark(status)
  if (item.board.group === 'attention') return item.board.reason === 'failed' ? 'failed' : 'waiting'
  if (awaitsReview(item)) return 'waiting'
  return item.board.group === 'running' ? 'running' : undefined
}

export function useDispatchMark() {
  const index = useDispatchIndex()
  return (item: WorkItemSummary) => {
    const id = item.sessionIds.length === 1 ? item.sessionIds[0] : undefined
    const task = id && index?.tasks.get(id)
    return itemMark(
      item,
      task && index ? rowStatus(task, { approval: index.approvals.has(task.id), stopping: index.stopping.has(task.id) }) : undefined,
    )
  }
}

/** A row to open for something of 「需要你」. */
export type NeedsYouStop = { itemId: string } | { sessionId: string }

/** The row after the one on stage among those that wait: a listed task, else each listed session a thing waits in. */
export function nextStop(
  items: readonly NeedsYouItem[],
  { tasks = [], sessions }: { tasks?: readonly string[]; sessions: readonly string[] },
  stage: { itemId?: string | undefined; sessionId: string | null | undefined },
): NeedsYouStop | undefined {
  const stops = items.flatMap((item): NeedsYouStop[] =>
    item.kind === 'work' && item.itemId !== undefined && tasks.includes(item.itemId)
      ? [{ itemId: item.itemId }]
      : sessions.filter(id => item.sessions.includes(id)).map(sessionId => ({ sessionId })),
  )
  const at = stops.findIndex(stop => ('itemId' in stop ? stop.itemId === stage.itemId : stop.sessionId === stage.sessionId))
  return stops[at + 1] ?? stops[0]
}

const NONE: readonly WorkItemSummary[] = []

/** The tasks the list shows under a project, in its order; none outside the rail, where a project lists no tasks. */
export function useListedWork(id: string | undefined): readonly WorkItemSummary[] {
  const index = useContext(members)
  const work = useProjectBranch(id).row?.work
  return useMemo(() => {
    if (!id || !index || !work?.length) return NONE
    const { active, returned } = dispatchRows(id, work, index.tasks)
    return [...active, ...returned].map(row => row.item)
  }, [id, index, work])
}

/**
 * The task the project page has open. The page chooses it without a new route, so it tells the list here: only the rows
 * that ask draw again, never the whole list.
 */
export interface StageItem {
  get: () => string | undefined
  set: (id: string | undefined) => void
  subscribe: (listener: () => void) => () => void
}
export function createStageItem(): StageItem {
  let current: string | undefined
  const listeners = new Set<() => void>()
  return {
    get: () => current,
    set: id => {
      if (id === current) return
      current = id
      for (const listener of listeners) listener()
    },
    subscribe: listener => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
  }
}
const nothing = createStageItem()
export function useStageItem(): string | undefined {
  const stage = useContext(ProjectTreeContext)?.stageItem ?? nothing
  return useSyncExternalStore(stage.subscribe, stage.get, stage.get)
}
