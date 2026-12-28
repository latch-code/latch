import type { AppSnapshot, ProjectCoordinatorMessage, TaskSummary } from '@latch-code/protocol'
import { boardColumns, groupOf, NO_FILTERS, type BoardCard, type BoardColumnGroup } from '../board/model.ts'
import { itemOfSession } from '../board/items.ts'

export const PROJECT_GROUPS = ['attention', 'running', 'deliver', 'todo', 'done'] as const

/** Keep running cards still while they stream. The board owns grouping and the seven-day window.
 * A suggested launch directory alone does not make a started item part of this project. */
export function cardsInProject(snapshot: AppSnapshot, id: string, now: number) {
  const columns = boardColumns(
    snapshot.tasks,
    NO_FILTERS,
    snapshot.catalog?.workspaces ?? [],
    now,
    snapshot.items,
    snapshot.workProposals,
    'creation',
  )
  const groups: Record<BoardColumnGroup, BoardCard[]> = { attention: [], running: [], deliver: [], todo: [], done: [] }
  const tasks: TaskSummary[] = []
  const byId = new Map<string, BoardCard>()
  const labels = new Map<string, string>()
  for (const { cards } of columns)
    for (const card of cards) {
      const sessions = card.kind === 'item' ? card.sessions : card.kind === 'session' ? [card.task] : []
      const own = sessions.filter(task => task.workspaceId === id)
      let value = card
      if (card.kind === 'proposal') {
        const entries = card.proposal.entries.filter(entry => entry.state === 'pending' && entry.projectId === id)
        if (!entries.length) continue
        value = { ...card, proposal: { ...card.proposal, entries } }
      } else if (card.kind === 'item' && !card.item.sessionIds.length) {
        if (card.item.projectId !== id) continue
      } else if (!own.length) continue
      else if (card.kind === 'item') value = { ...card, sessions: own }
      groups[groupOf(value)].push(value)
      byId.set(value.id, value)
      labels.set(value.id, cardName(value))
      for (const task of own) {
        tasks.push(task)
        byId.set(task.id, value)
        labels.set(task.id, task.title)
      }
    }
  return { groups, tasks, byId, labels }
}

/**
 * Where a session's 待办 stands on its project's page, by the cards that page draws. Finished work leaves them after a
 * while, so ask when the person opens it, not when the link is drawn.
 */
export function projectItemOf(snapshot: AppSnapshot, task: Pick<TaskSummary, 'id' | 'workspaceId'> | undefined, now: number) {
  const projectId = task?.workspaceId
  if (!task || !projectId || projectId === 'default' || !snapshot.catalog?.features?.workItems) return undefined
  if (!snapshot.catalog.workspaces.some(project => project.id === projectId)) return undefined
  const item = itemOfSession(snapshot, task.id)
  return item && cardsInProject(snapshot, projectId, now).byId.has(item.id) ? { projectId, itemId: item.id } : undefined
}

/** Resolve exact visible IDs. Quoted outside material cannot add links, even when it names another real task. */
export function projectReferences(message: ProjectCoordinatorMessage, labels: ReadonlyMap<string, string>) {
  const { text, returnedSessionId } = message
  if (message.outside) return { text, refs: returnedSessionId && labels.has(returnedSessionId) ? [returnedSessionId] : [] }
  const ids = new Set<string>()
  for (const match of text.matchAll(/(?:^|[^A-Za-z0-9_-])((?:itm_|task[-_]|ses[_-])[A-Za-z0-9_-]+)/gu)) {
    if (labels.has(match[1])) ids.add(match[1])
    if (ids.size === 8) break
  }
  const refs = [...ids]
  const shown =
    refs.length && message.role === 'assistant'
      ? text.replace(/#([A-Za-z0-9_-]+)/gu, (whole, id: string) => {
          const index = refs.indexOf(id)
          return index < 0 ? whole : '#' + (index + 1)
        })
      : text
  return { text: shown, refs }
}

export type ProjectCards = ReturnType<typeof cardsInProject>
export const cardName = (card: BoardCard) =>
  card.kind === 'session'
    ? card.task.title
    : card.kind === 'item'
      ? card.item.title
      : (card.proposal.goal ?? card.proposal.entries[0]?.title ?? '')
export const cardMembers = (card: BoardCard) => (card.kind === 'session' ? [card.task] : card.kind === 'item' ? card.sessions : [])
export function primaryTask(card: BoardCard) {
  const tasks = cardMembers(card)
  return tasks.find(task => task.board?.group === groupOf(card)) ?? tasks.at(-1)
}
export type ProjectPanelTab = 'tasks' | 'changes' | 'files' | 'routines'
export type TaskSurface = 'details' | 'diff' | 'delivery'
export interface ProjectFocus {
  id: string
  proposal?: true
  surface?: TaskSurface
}

/** A mixed item can have newer work in a different folder. Its own visible members are the evidence here. */
export function projectUpdates(groups: ProjectCards['groups'], after?: number) {
  const updates = new Set<string>()
  if (after === undefined) return updates
  for (const group of Object.values(groups)) {
    for (const card of group) {
      const members = cardMembers(card)
      const own = card.kind === 'item' && card.item.sessionIds.length === members.length
      if (
        members.some(member => Date.parse(member.updatedAt) > after)
        || (card.kind === 'item' && own && Date.parse(card.item.updatedAt) > after)
        || (card.kind === 'proposal' && Date.parse(card.proposal.updatedAt) > after)
      )
        updates.add(card.id)
    }
  }
  return updates
}
