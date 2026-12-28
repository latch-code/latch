import type { ProjectLedgerView } from '@latch-code/protocol'
import type { ProjectCards, ProjectFocus, ProjectPanelTab } from './projectCards.ts'
import type { ProjectPage } from './ProjectConversation.tsx'
import type { ProjectSettingPage } from './ProjectSettings.tsx'
import type { ProjectFilter } from './ProjectTaskSearch.tsx'
import type { ShellRoute } from './routes.ts'

/** What the task list alone knows of its place: the folds and lengths of its groups, and its offset under an open task. */
export interface TaskListView {
  groups: Map<string, { closed: boolean | undefined; limit: number }>
  under?: number | undefined
  /** The height of the open task's reply before its text is read again. */
  excerpt?: number | undefined
}

/** One visit of a project page as it was left. It holds private text and stays in this window's memory. */
export interface ProjectPlace {
  authority: string
  tab: ProjectPanelTab
  filter: ProjectFilter
  focus: ProjectFocus | undefined
  revealed: boolean
  settings: ProjectSettingPage | undefined
  history: ProjectPage | undefined
  /** Whether 「在这里的 Agent」 showed its rows. */
  agents?: boolean
  lastVisit: number | undefined
  ledger: { key: string; value: ProjectLedgerView } | undefined
  /** The offset of the list in front: the tab's, or the open task's. */
  top: number
  list: TaskListView
}

/** Where each visit was left, by its route, and the visit a way back is opening: every other opening starts anew. */
export interface ProjectPlaces {
  left: WeakMap<ShellRoute, ProjectPlace>
  returning?: ShellRoute | undefined
}

const emptyList = (): TaskListView => ({ groups: new Map() })

/** Where the page starts when it is opened: `undefined` is the route's own place, the visit's place otherwise. */
export function keptPlace(place: ProjectPlace | undefined, authority: string, cards: Pick<ProjectCards, 'byId'>): ProjectPlace | undefined {
  if (!place || place.authority !== authority) return undefined
  if (!place.focus || cards.byId.has(place.focus.id)) return { ...place, list: { ...place.list, groups: new Map(place.list.groups) } }
  // The open task is gone: the page starts as if opened from the sidebar, not on a notice about it.
  return {
    authority,
    tab: 'tasks',
    filter: {},
    focus: undefined,
    revealed: false,
    settings: undefined,
    history: undefined,
    lastVisit: place.lastVisit,
    ledger: place.ledger,
    top: 0,
    list: emptyList(),
  }
}
