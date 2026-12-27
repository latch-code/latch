import { escapeSecurityText, type HostCatalog, type TaskSummary, type WorkItemSummary } from '@latch-code/protocol'
import { runningHarness, harnessName } from '../../composerChoice.ts'
import { dateTime } from '../../format.ts'

export function sourceEngine(catalog: HostCatalog | undefined, task: TaskSummary) {
  const harness = runningHarness(catalog, task)
  return harness ? harnessName(harness) : task.harnessId
}

export function sourceByline(catalog: HostCatalog | undefined, task: TaskSummary) {
  return [task.worktree?.branch ?? task.branch, sourceEngine(catalog, task), dateTime(task.updatedAt)].filter(Boolean).join(' · ')
}

/** Match only details presented in the picker. Never search by a hidden ID or path. */
export function destinationMatches(option: { label: string; description?: unknown }, query: string) {
  const text = [option.label, typeof option.description === 'string' ? option.description : ''].join(' ').toLowerCase()
  return query
    .trim()
    .toLowerCase()
    .split(/\s+/u)
    .every(term => text.includes(term))
}

/** Only reveal a distinguishing suffix when the title, destination and timestamp really collide. Selection always uses the entire ID. */
export function destinationChoices(
  catalog: HostCatalog | undefined,
  tasks: readonly TaskSummary[],
  items: readonly Pick<WorkItemSummary, 'title' | 'sessionIds'>[],
) {
  const work = new Map<string, string>()
  for (const item of items) for (const id of item.sessionIds) work.set(id, item.title)
  const byLabel = new Map<string, Map<string, number>>()
  const options = tasks.map(task => {
    const label = escapeSecurityText([work.get(task.id), task.title || task.id].filter(Boolean).join(' · '))
    const description = escapeSecurityText(sourceByline(catalog, task))
    const key = JSON.stringify([label, description])
    const ids = byLabel.get(key) ?? new Map<string, number>()
    const suffix = task.id.slice(-8)
    byLabel.set(key, ids)
    ids.set(suffix, (ids.get(suffix) ?? 0) + 1)
    return { value: task.id, label, description, ids, suffix }
  })
  return options.map(({ value, label, description, ids, suffix }) => {
    const sameEnd = ids.get(suffix)! > 1
    if (ids.size === 1 && !sameEnd) return { value, label, description }
    return { value, label, description: description + ' · #' + escapeSecurityText(sameEnd ? value : suffix) }
  })
}
