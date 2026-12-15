import type { TaskSummary, WorkspaceInfo } from '@latch-code/protocol'
import { privateSession } from '../handoffs/model.ts'
import { projectOf } from '../sessions.ts'

/** A second @ scopes the search without starting a project file search. */
export function activeConversationMention(draft: string, caret: number) {
  const match = /(?:^|[^a-zA-Z0-9._%+@＠/-])([@＠]{1,2})([^\s@＠，。！？；、]{0,160})$/u.exec(draft.slice(0, caret))
  if (!match) return undefined
  const query = match[2]
  return { start: caret - match[1].length - query.length, end: caret, query, only: match[1].length === 2 }
}

/** A draft has no session identity and never receives private conversation content. */
export type ConversationTarget = TaskSummary | { id: null; workspaceId: string | undefined; harnessId: string; selected: Set<string> }

export const privateReference = (task: ConversationTarget) => task.id !== null && !!(privateSession(task) || task.personal)

/** Only the Host grants access. Hide sources that would disclose private work in a non-private destination. */
export function canReferenceSource(source: TaskSummary, target: ConversationTarget): boolean {
  return source.id !== target.id && (!privateReference(source) || privateReference(target))
}

const normalize = (text: string) => text.toLocaleLowerCase().replace(/\s+/gu, '')

interface Source {
  task: TaskSummary
  title: string
  project: string
  projectKey: string
  sameProject: boolean
}

/** Build only while the picker is in use. Searching never fetches history or creates a grant. */
export function conversationSources(
  tasks: readonly TaskSummary[],
  target: ConversationTarget,
  workspaces: readonly WorkspaceInfo[],
  untitled: string,
): Source[] {
  const sources: Source[] = []
  const current = target.id === null ? target.workspaceId : projectOf(target, workspaces)?.id
  for (const task of tasks) {
    if (!canReferenceSource(task, target)) continue
    const workspace = projectOf(task, workspaces)
    const project = workspace?.name ?? ''
    sources.push({
      task,
      title: normalize(task.title || untitled),
      project,
      projectKey: normalize(project),
      sameProject: !!current && current === workspace?.id,
    })
  }
  return sources
}

/** Keep the best few rows without sorting the entire history for every keystroke. */
export function matchingConversations(sources: readonly Source[], query: string, limit: number) {
  const term = normalize(query)
  const top: { source: Source; rank: number }[] = []
  for (const source of sources) {
    const { title, projectKey, sameProject, task } = source
    const match = !term || title === term ? 0 : title.startsWith(term) ? 1 : title.includes(term) ? 2 : projectKey.includes(term) ? 3 : -1
    if (match < 0) continue
    const rank = match * 2 + Number(!sameProject)
    let at = top.length
    while (at > 0) {
      const previous = top[at - 1]
      if (previous.rank < rank || (previous.rank === rank && previous.source.task.updatedAt >= task.updatedAt)) break
      at--
    }
    if (at >= limit) continue
    top.splice(at, 0, { source, rank })
    if (top.length > limit) top.pop()
  }
  return top.map(({ source }) => source)
}
