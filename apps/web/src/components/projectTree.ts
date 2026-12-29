import { createContext, useContext, useMemo, useState } from 'react'
import { projectTreeOf, type AppSnapshot, type ProjectBranch, type TaskSummary } from '@latch-code/protocol'
import { sameData } from '../conversation.ts'
import { needsYouIn, type NeedsYouItem } from '../core/needsYou.ts'
import { projectSources } from '../core/projectNavigation.ts'
import type { StageItem } from './dispatched.ts'

type Branches = ReturnType<typeof projectTreeOf>

/** A text-only stream changes timestamps on the task list, not the project badges and menus. */
export function shareProjectBranches(before: Branches | undefined, next: Branches): Branches {
  if (!before || before.children.size !== next.children.size || before.grouped.size !== next.grouped.size) return next
  for (const id of next.grouped) if (!before.grouped.has(id)) return next
  for (const [id, row] of next.children) if (!sameData(before.children.get(id), row)) return next
  return before
}

// This cache affects identity only. Never retain a task snapshot or reuse a branch from a different authority.
function branchSelector() {
  let last: { scope: string; value: Branches } | undefined
  return (scope: string, source: Parameters<typeof projectTreeOf>[0]) => {
    const value = shareProjectBranches(last?.scope === scope ? last.value : undefined, projectTreeOf(source))
    last = { scope, value }
    return value
  }
}

export function useProjectBranches(snapshot: AppSnapshot, scope: string) {
  const [select] = useState(branchSelector)
  return useMemo(
    () => select(scope, projectSources(snapshot)),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- scope includes the authority, device permissions and data scope.
    [select, scope, snapshot.tasks, snapshot.items, snapshot.projectCoordinators, snapshot.agentRooms],
  )
}

export interface ProjectTree {
  /** Another computer is on stage: the rows of this Mac's own place stay in the list, but none of them is the current one. */
  offStage?: boolean | undefined
  drafting?: string | undefined
  parked?: ReadonlySet<string> | undefined
  resume?: ((id: string) => void) | undefined
  governance?: string | undefined
  roomId?: string | undefined
  /** The task the project page has open. */
  stageItem?: StageItem | undefined
  open: (id: string, itemId?: string, settings?: boolean | 'governance') => void
  room: (id: string) => void
  createRoom?: ((id: string) => void) | undefined
  settings: boolean
  children: ReadonlyMap<string, ProjectBranch>
  grouped: ReadonlySet<string>
}

export const SidebarRail = createContext(false)
/** The window's 「需要你」 list, for the counts of the lists that are not given the shell. */
export const NeedsYouContext = createContext<{ all: readonly NeedsYouItem[]; here: readonly NeedsYouItem[] }>({ all: [], here: [] })
/** One project of this page's computer in it. */
export function useProjectNeeds(id: string) {
  const { here } = useContext(NeedsYouContext)
  return useMemo(() => needsYouIn(here, { project: id }), [here, id])
}
export const ProjectTreeContext = createContext<ProjectTree | null>(null)
export function useProjectBranch(id?: string) {
  const tree = useContext(ProjectTreeContext)
  return { tree, row: id ? tree?.children.get(id) : undefined }
}

export function useDirectSessions(visible: TaskSummary[], byProject: boolean) {
  const tree = useContext(ProjectTreeContext)
  const grouped = byProject ? tree?.grouped : undefined
  return useMemo(() => (grouped?.size ? visible.filter(t => !grouped.has(t.id)) : visible), [visible, grouped])
}
