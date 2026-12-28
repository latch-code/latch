import { waitKindOf } from '@latch-code/protocol'
import { sessionBranch } from '../sessions.ts'
import { codeTime, isLive } from './agentIndex.ts'
import type { AgentCodeSession } from './workbench.ts'

export interface AgentSessionView {
  query: string
  filter: 'all' | AgentCodeSession['group']
  /** Rows asked for beyond the first batch, by group id. */
  limits: Readonly<Record<string, number>>
  expanded?: string | undefined
}

export const INITIAL_SESSION_VIEW: AgentSessionView = { query: '', filter: 'all', limits: {} }
export const SESSION_BATCH = 20

/** The group of sessions that belong to no project this device can name. */
const NO_PROJECT = ''

export interface AgentSessionGroup {
  /** A project id, or `NO_PROJECT`. */
  id: string
  name: string
  rows: AgentCodeSession[]
  count: number
  limit: number
  /** The session that heads the next batch. */
  next?: string | undefined
}

const RANK = { attention: 0, running: 1, settled: 2 }

/** `projects` holds the saved projects by name; a session of any other folder is listed under `outside`, never by an id. */
export function agentSessionGroups(
  code: readonly AgentCodeSession[],
  projects: ReadonlyMap<string, string>,
  outside: string,
  view: AgentSessionView,
  restoreId?: string,
) {
  const needle = view.query.trim().toLocaleLowerCase()
  const found = new Map<string, { items: AgentCodeSession[]; rank: number; latest: string }>()
  let count = 0
  for (const item of code) {
    const { task, group } = item
    if (view.filter !== 'all' && group !== view.filter) continue
    const id = task.workspaceId && projects.has(task.workspaceId) ? task.workspaceId : NO_PROJECT
    const words = [task.title, projects.get(id) ?? outside, sessionBranch(task)]
    if (needle && !words.some(text => text?.toLocaleLowerCase().includes(needle))) continue
    count++
    const at = codeTime(item)
    const entry = found.get(id)
    if (!entry) found.set(id, { items: [item], rank: RANK[group], latest: at })
    else {
      entry.items.push(item)
      entry.rank = Math.min(entry.rank, RANK[group])
      if (at > entry.latest) entry.latest = at
    }
  }
  // Ordered by every match, not by the rows drawn, so showing more only makes its own group longer.
  const ordered = [...found].toSorted(
    ([a, x], [b, y]) =>
      Number(a === NO_PROJECT) - Number(b === NO_PROJECT) || x.rank - y.rank || y.latest.localeCompare(x.latest) || a.localeCompare(b),
  )
  const groups = ordered.map(([id, { items }]): AgentSessionGroup => {
    const limit = view.limits[id] ?? SESSION_BATCH
    const rows = items.slice(0, limit)
    // The returned session may have settled and moved far down its group. Keep just that row available for focus.
    if (restoreId && !rows.some(item => item.task.id === restoreId)) {
      const restored = items.find(item => item.task.id === restoreId)
      if (restored) rows.push(restored)
    }
    return { id, name: projects.get(id) ?? outside, rows, count: items.length, limit, next: items[limit]?.task.id }
  })
  return { groups, count, showFilters: code.length > 5 || view.filter !== 'all' || !!view.query }
}

export function sessionActions({ task, handoff, team }: AgentCodeSession, approval: boolean, stopping: boolean) {
  const waiting = waitKindOf(task, { approval })
  const available = !task.archived && !stopping
  // An approval in a later turn of the target is not part of a handoff that already returned.
  const decision = available && handoff.status === 'started' && (waiting === 'approval' || waiting === 'question')
  const follow = available && !team && !waiting && !isLive(task)
  return { decision, follow }
}
