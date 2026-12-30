import type { NotificationCenterEntry } from './notificationCenter.ts'
import type { ProjectAction } from './projectNavigation.ts'

/**
 * 「需要你」, once: the one list of what waits on the person that every count, badge and dot reads.
 *
 * The unit is one thing to go and deal with, however many requests are open in it: a 待办 with its sessions (as it is one
 * card on the board), else a conversation, a chat room, a reply draft, a step of a project, an Agent's proposals. The
 * Host decides what waits (`board`, `approvals`, rooms, projects, the notification feed); nothing regroups that. The list
 * is put together in one place (`needsYouOf`, ../needsYouList.ts), and badges count only decisions and checks. Results stay available
 * in this same list without asking for attention.
 */
export interface NeedsYouItem {
  /** Stable while the thing waits: its computer, its kind and its own ID there. */
  key: string
  hostId: string
  kind: NeedsYouKind
  /** The card it is in the board's 「需要你」 column, by the board's own card ID; absent when the board draws none. */
  card?: string
  /** The places whose own lists lead to it; none where only the 「需要你」 page has it. */
  spaces: readonly NeedsYouPlace[]
  /** Saved projects it belongs to. */
  projects: readonly string[]
  /** The person's Agents it is a matter of: their own chat, what they dispatched or follow, their schedule, what they propose or hold. */
  agents: readonly string[]
  /** The conversations of it that wait. */
  sessions: readonly string[]
  /** The Agent chat to open for it, where no conversation of its own waits. */
  chat?: string
  /** The task finished. Its Agent will receive the result with the person's next message. */
  withNextMessage?: true
  /** Open requests in it, as its row says; one where only the thing itself is known. */
  requests: number
  /** What its row says: the most urgent notice about it, or one made from the Host's own state. */
  notification: NotificationCenterEntry
  /** Every notice about it, the most urgent first. */
  notices: readonly NotificationCenterEntry[]
  /** The 待办 it is, for `work`. */
  itemId?: string
  /** Set where its project handles it. */
  projectId?: string
  projectAction?: ProjectAction
  replyId?: string
  follow?: { id: string; agentId: string; kind: 'result' | 'attention' }
  roomDecisionId?: string
}

/** The two places of the workbench, as `Space`. */
type NeedsYouPlace = 'code' | 'agents'

export type NeedsYouKind =
  /** A 待办 the Host puts in 需要你, or whose delivery waits for its check. */
  | 'work'
  /** A conversation outside every 待办. */
  | 'session'
  | 'room'
  /** An external reply waiting for its review. */
  | 'reply'
  /** A followed conversation's reminder. */
  | 'follow'
  | 'project'
  /** An Agent's memories, skills and schedules to accept. The snapshot has only how many. */
  | 'proposals'
  /** Outside messages an Agent holds for its owner. The snapshot has only how many. */
  | 'reach'
  /** A dispatch that did not start, or a result that waits to be handed on. */
  | 'dispatch'
  /** A notice about something with no conversation, 待办 or room here (a paused schedule, a remote delegation). */
  | 'notice'

/** Which part of the list a surface speaks for. Everything given must hold. */
export interface NeedsYouScope {
  /** One computer. */
  host?: string
  kind?: NeedsYouKind
  space?: NeedsYouPlace
  project?: string
  agent?: string
  /** What stands in the board's 「需要你」 column. */
  board?: true
  /** What the overview of 我的 Agent lists: a matter of one of them, or a chat room's. */
  overview?: true
  /** What one of these conversations waits in. */
  sessions?: ReadonlySet<string>
}

type Groups = ReadonlyMap<string, readonly NeedsYouItem[]>
interface Index {
  sessions: Groups
  projects: Groups
  agents: Groups
}
const indexes = new WeakMap<readonly NeedsYouItem[], Index>()

/**
 * The list by conversation, project and Agent, read once for as long as it is the list: every fold, project and Agent row
 * of a sidebar asks for its own part of it each time the list changes.
 */
function indexOf(items: readonly NeedsYouItem[]): Index {
  const found = indexes.get(items)
  if (found) return found
  const by = (key: 'sessions' | 'projects' | 'agents'): Groups => {
    const groups = new Map<string, NeedsYouItem[]>()
    for (const item of items)
      for (const id of new Set(item[key])) {
        const group = groups.get(id)
        if (group) group.push(item)
        else groups.set(id, [item])
      }
    return groups
  }
  const index = { sessions: by('sessions'), projects: by('projects'), agents: by('agents') }
  indexes.set(items, index)
  return index
}

export function needsYouIn(items: readonly NeedsYouItem[], scope: NeedsYouScope): NeedsYouItem[] {
  const { host, kind, space, project, agent, board, overview, sessions } = scope
  const part =
    project !== undefined
      ? (indexOf(items).projects.get(project) ?? [])
      : agent !== undefined
        ? (indexOf(items).agents.get(agent) ?? [])
        : items
  return part.filter(
    item =>
      (host === undefined || item.hostId === host)
      && (kind === undefined || item.kind === kind)
      && (space === undefined || item.spaces.includes(space))
      && (agent === undefined || item.agents.includes(agent))
      && (!board || item.card !== undefined)
      && (!overview || item.agents.length > 0 || (item.kind === 'room' && item.spaces.includes('agents')))
      && (!sessions || item.sessions.some(id => sessions.has(id))),
  )
}

export const INBOX_GROUPS = ['decision', 'check', 'result'] as const
export type InboxGroup = (typeof INBOX_GROUPS)[number]

/** The Host owns each row. A decision or failure on a delivery always takes precedence over the result. */
export function inboxGroup(item: NeedsYouItem): InboxGroup {
  const action = item.projectAction?.kind
  const { kind, category } = item.notification
  if (item.roomDecisionId || item.replyId || item.kind === 'reach') return 'decision'
  if (kind === 'approval' || kind === 'plan-approval' || (kind === 'question' && item.notices.length > 0)) return 'decision'
  if (category === 'problem' || kind === 'stuck' || kind === 'schedule-paused' || action === 'verification' || action === 'resume')
    return 'check'
  if (
    item.kind === 'proposals'
    || item.follow?.kind === 'result'
    || action === 'proof'
    || action === 'proposal'
    || item.kind === 'dispatch'
    || category === 'ready'
  )
    return 'result'
  return 'decision'
}

export const countsForInbox = (item: NeedsYouItem) => inboxGroup(item) !== 'result'

export function needsYouCount(items: readonly NeedsYouItem[], scope?: NeedsYouScope): number {
  const rows = scope ? needsYouIn(items, scope) : items
  let count = 0
  for (const item of rows) if (countsForInbox(item)) count++
  return count
}

/**
 * What of its part of the list a page of 我的 Agent draws no other row for: a followed conversation's reminder, a paused
 * schedule, what only a notice tells of a chat, a room where a member on another computer asks. `drawn` holds the
 * conversations and rooms with a row already. With these added, the page lists everything its number counts.
 */
export function needsYouBeside(items: readonly NeedsYouItem[], drawn: ReadonlySet<string>): NeedsYouItem[] {
  return items.filter(({ kind, sessions, notification: { roomId } }) => {
    if (kind === 'follow' || kind === 'notice') return true
    if (kind === 'room') return roomId !== undefined && !drawn.has(roomId)
    return kind === 'session' && !sessions.some(id => drawn.has(id))
  })
}

/** What a listed conversation waits in: itself, or the 待办 it is part of. */
const waitsIn = (sessions: Groups, id: string) =>
  (sessions.get(id) ?? []).filter(item => (item.kind === 'session' || item.kind === 'work') && countsForInbox(item))

/** Which of these conversations wait in the list, and how many things of it they are together. */
export function needsYouAmong(items: readonly NeedsYouItem[], sessionIds: readonly string[]): { rows: boolean[]; count: number } {
  const { sessions } = indexOf(items)
  const things = new Set<NeedsYouItem>()
  const rows = sessionIds.map(id => {
    const held = waitsIn(sessions, id)
    for (const item of held) things.add(item)
    return held.length > 0
  })
  return { rows, count: things.size }
}

/**
 * The part of the list that has a row under a heading, in the order those rows stand: the 待办 listed as tasks, then what
 * the listed conversations wait in, each thing once. A room's question or a step of the project has no row there.
 */
export function needsYouUnder(
  items: readonly NeedsYouItem[],
  { tasks = [], sessions }: { tasks?: readonly string[]; sessions: readonly string[] },
): NeedsYouItem[] {
  const found = new Set<NeedsYouItem>()
  for (const id of tasks) for (const item of items) if (item.kind === 'work' && item.itemId === id && countsForInbox(item)) found.add(item)
  const index = indexOf(items).sessions
  for (const id of sessions) for (const item of waitsIn(index, id)) found.add(item)
  return [...found]
}

/** The row a kept key means now: a computer's directory names a conversation that its own data then places in a 待办. */
export function findNeedsYou(items: readonly NeedsYouItem[], key: string | undefined): NeedsYouItem | undefined {
  if (key === undefined) return undefined
  return (
    items.find(item => item.key === key)
    ?? items.find(item => item.kind === 'work' && item.sessions.some(id => needsYouKey(item.hostId, 'session', id) === key))
  )
}

/** Stable for as long as the thing waits, and never shared by two computers. */
export const needsYouKey = (hostId: string, kind: NeedsYouKind, id: string) => JSON.stringify([hostId, kind, id])
