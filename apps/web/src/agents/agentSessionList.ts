import { waitKindOf } from '@latch-code/protocol'
import { sessionBranch } from '../sessions.ts'
import { isLive } from './agentIndex.ts'
import type { AgentCodeSession } from './workbench.ts'

export interface AgentSessionView {
  query: string
  filter: 'all' | AgentCodeSession['group']
  limit: number
  expanded?: string | undefined
}

export const INITIAL_SESSION_VIEW: AgentSessionView = { query: '', filter: 'all', limit: 20 }

export function agentSessionPage(
  code: readonly AgentCodeSession[],
  projects: ReadonlyMap<string, string>,
  view: AgentSessionView,
  restoreId?: string,
) {
  const needle = view.query.trim().toLocaleLowerCase()
  const matches =
    view.filter === 'all' && !needle
      ? code
      : code.filter(({ task, group }) => {
          if (view.filter !== 'all' && group !== view.filter) return false
          if (!needle) return true
          return [task.title, projects.get(task.workspaceId ?? 'default'), sessionBranch(task)].some(text =>
            text?.toLocaleLowerCase().includes(needle),
          )
        })
  const rows = matches.slice(0, view.limit)
  // The returned session may have settled and moved far down the list. Keep just that row available for focus.
  if (restoreId && !rows.some(item => item.task.id === restoreId)) {
    const restored = matches.find(item => item.task.id === restoreId)
    if (restored) rows.push(restored)
  }
  return { rows, count: matches.length, showFilters: code.length > 5 || view.filter !== 'all' || !!view.query }
}

export function sessionActions({ task, handoff, team }: AgentCodeSession, approval: boolean, stopping: boolean) {
  const waiting = waitKindOf(task, { approval })
  const available = !task.archived && !stopping
  // An approval in a later turn of the target is not part of a handoff that already returned.
  const decision = available && handoff.status === 'started' && (waiting === 'approval' || waiting === 'question')
  const follow = available && !team && !waiting && !isLive(task)
  return { decision, follow }
}
