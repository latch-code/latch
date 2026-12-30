import {
  cleanNotificationTitle,
  waitKindOf,
  type AppSnapshot,
  type BoardReason,
  type ComputerSummary,
  type NotificationKind,
  type TaskSummary,
  type WorkItemSummary,
} from '@latch-code/protocol'
import { agentIndex } from './agents/agentIndex.ts'
import { topicOwner } from './agents/chat.ts'
import { readsAgents } from './agents/model.ts'
import { reachState } from './agents/reach.ts'
import { groupOf, boardCards } from './board/model.ts'
import { remoteCards } from './board/remote.ts'
import { INBOX_GROUPS, inboxGroup, needsYouKey, type NeedsYouItem, type NeedsYouKind } from './core/needsYou.ts'
import { needsReview, type NotificationCenterEntry } from './core/notificationCenter.ts'
import { listedAgentMap, mutedAgentFailure, retiredAgentChat } from './core/projection.ts'
import { projectActions, projectSources, projectTaskIndex } from './core/projectNavigation.ts'
import { inAttention, projectForCoordinator, spaceOf, waitsOnYou, type Space } from './sessions.ts'

const REASON_KIND: Record<BoardReason, NotificationKind> = {
  approval: 'approval',
  question: 'question',
  unrecognized: 'stuck',
  silent: 'stuck',
  unknown: 'unknown-outcome',
  failed: 'failed',
}
/** Another computer may run a newer Host: a reason this page has no word for still waits on the person. */
const kindOf = (reason: BoardReason): NotificationKind => REASON_KIND[reason] ?? 'question'

interface Draft {
  key: string
  kind: NeedsYouKind
  at: string
  reason: NotificationKind
  title?: string | undefined
  card?: string
  spaces: Set<Space>
  projects: Set<string>
  agents: Set<string>
  sessions: Set<string>
  /** Said by the Host's own state, over the number of notices. */
  requests?: number
  notices: NotificationCenterEntry[]
  roomId?: string
  extra: Pick<NeedsYouItem, 'itemId' | 'projectId' | 'projectAction' | 'replyId' | 'follow' | 'roomDecisionId' | 'chat' | 'withNextMessage'>
}

/**
 * The places whose own lists lead to it, so a place never calls for something it does not list: Code lists cards,
 * projects and conversations, 我的 Agent what is a matter of one of the Agents and the chat rooms. The rest stands on the
 * 「需要你」 page alone.
 */
const placesOf = ({ kind, card, spaces, projects, agents, sessions }: Draft): Space[] => [
  ...(spaces.has('code') && (card !== undefined || projects.size > 0 || sessions.size > 0) ? (['code'] as const) : []),
  ...(spaces.has('agents') && (agents.size > 0 || kind === 'room') ? (['agents'] as const) : []),
]

/** The list of one computer while it is put together. Whatever is found twice lands on the same thing. */
class Drafts {
  readonly byKey = new Map<string, Draft>()
  constructor(
    readonly hostId: string,
    readonly computerName: string | undefined,
  ) {}
  get(kind: NeedsYouKind, id: string) {
    return this.byKey.get(needsYouKey(this.hostId, kind, id))
  }
  open(kind: NeedsYouKind, id: string, init: Pick<Draft, 'at' | 'reason' | 'title'>): Draft {
    const key = needsYouKey(this.hostId, kind, id)
    const found = this.byKey.get(key)
    if (found) return found
    const draft: Draft = {
      ...init,
      key,
      kind,
      spaces: new Set(),
      projects: new Set(),
      agents: new Set(),
      sessions: new Set(),
      notices: [],
      extra: {},
    }
    this.byKey.set(key, draft)
    return draft
  }
  items(projectNames: ReadonlyMap<string, string>): NeedsYouItem[] {
    const { hostId, computerName } = this
    return [...this.byKey.values()].map((draft): NeedsYouItem => {
      const sessions = [...draft.sessions]
      const projects = [...draft.projects]
      const lead = draft.notices[0]
      const projectName = projects.map(id => projectNames.get(id)).find(name => name !== undefined)
      const title = draft.title ?? lead?.sessionTitle
      const notification: NotificationCenterEntry = lead
        ? { ...lead, ...(title ? { sessionTitle: title } : {}), ...(projectName && !lead.projectName ? { projectName } : {}) }
        : {
            eventId: draft.key,
            category: draft.reason === 'failed' || draft.reason === 'unknown-outcome' ? 'problem' : 'decision',
            kind: draft.reason,
            at: draft.at,
            active: true,
            unread: true,
            ...(sessions[0] ? { sessionId: sessions[0] } : {}),
            ...(draft.roomId ? { roomId: draft.roomId } : {}),
            ...(draft.extra.itemId ? { itemId: draft.extra.itemId } : {}),
            ...(title ? { sessionTitle: title } : {}),
            ...(projectName ? { projectName } : {}),
            ...(computerName ? { hostId, computerName } : {}),
          }
      return {
        key: draft.key,
        hostId,
        kind: draft.kind,
        ...(draft.card !== undefined ? { card: draft.card } : {}),
        spaces: placesOf(draft),
        projects,
        agents: [...draft.agents],
        sessions,
        requests: Math.max(1, draft.requests ?? draft.notices.filter(notice => notice.category === 'decision').length),
        notification,
        notices: draft.notices,
        ...draft.extra,
      }
    })
  }
}

const isDetachedRoom = (task: TaskSummary) => task.roomOf?.roomId.startsWith('remote:') === true
const cancelling = (task: TaskSummary) => task.live?.activity === 'cancelling'

/** What waits on one computer, from its own snapshot and the notices about it. */
function fromSnapshot(
  snapshot: AppSnapshot,
  notices: readonly NotificationCenterEntry[],
  hostId: string,
  computerName: string | undefined,
): NeedsYouItem[] {
  const drafts = new Drafts(hostId, computerName)
  const index = agentIndex(snapshot)
  const { tasks, asking } = index
  const full = snapshot.device.dataScope === 'all' && snapshot.device.scopes.includes('view')
  const agents = listedAgentMap(snapshot)
  const items = new Map((snapshot.items ?? []).map(item => [item.id, item]))
  const rooms = new Map((full ? (snapshot.agentRooms ?? []) : []).map(room => [room.id, room]))
  const projectNames = new Map((snapshot.catalog?.workspaces ?? []).flatMap(p => (p.id === 'default' ? [] : [[p.id, p.name] as const])))
  const cards = new Set(
    boardCards(snapshot.tasks, snapshot.items).flatMap(card => (groupOf(card) === 'attention' ? [`${card.kind}:${card.id}`] : [])),
  )

  // ---- What the Host puts in 需要你 --------------------------------------------------------------------------------
  /** The Host's own group, or a request it lists; an ended conversation counts only where a list still leads to it. */
  const waits = (task: TaskSummary): boolean => {
    if (task.reviewOf !== undefined || isDetachedRoom(task)) return false
    if (asking.has(task.id) && !cancelling(task)) return true
    if (task.roomOf !== undefined) {
      const kind = waitKindOf(task)
      return kind === 'approval' || kind === 'question'
    }
    if (!inAttention(task)) return false
    if (task.board?.card || waitsOnYou(task)) return true
    // A team's failed member is its lead's to handle, and a deleted Agent's failed chat has nobody left to ask.
    if (task.archived || task.teamOf !== undefined || task.personal !== undefined) return false
    return !retiredAgentChat(task, agents) && !mutedAgentFailure(task, agents)
  }
  const reasonOf = (task: TaskSummary): NotificationKind =>
    kindOf(waitKindOf(task, { approval: asking.has(task.id) }) ?? task.board?.reason ?? 'approval')
  const inWork = new Map<string, WorkItemSummary>()
  for (const item of items.values()) for (const id of item.sessionIds) inWork.set(id, item)

  const workDraft = (item: WorkItemSummary) => {
    const { reason } = item.board
    const draft = drafts.open('work', item.id, {
      at: item.updatedAt,
      reason: reason && reason !== 'settled' ? kindOf(reason) : 'question',
      title: cleanNotificationTitle(item.title, 80),
    })
    draft.extra.itemId = item.id
    draft.spaces.add('code')
    if (!item.sessionIds.length && item.projectId && item.projectId !== 'default') draft.projects.add(item.projectId)
    for (const id of item.sessionIds) {
      const project = tasks.get(id)?.workspaceId
      if (project && project !== 'default') draft.projects.add(project)
    }
    return draft
  }
  const roomDraft = (id: string, fallback: Pick<Draft, 'at' | 'reason' | 'title'>) => {
    const room = rooms.get(id)
    const attention = room?.attention?.kind ?? (room?.pausedReason === 'relay-limit' ? 'limit' : undefined)
    const draft = drafts.open(
      'room',
      id,
      room
        ? {
            at: room.updatedAt,
            reason: room.decision ? 'question' : attention === 'limit' ? 'room-limit' : (attention ?? fallback.reason),
            title: cleanNotificationTitle(room.title, 80),
          }
        : fallback,
    )
    draft.roomId = id
    if (!room) return draft
    draft.spaces.add('agents')
    if (room.workspaceId && room.workspaceId !== 'default') draft.projects.add(room.workspaceId)
    return draft
  }
  /** The thing a conversation is part of, while it already stands in the list. */
  const heldBy = (id: string): Draft | undefined => {
    const work = inWork.get(id)
    return (work && drafts.get('work', work.id)) ?? drafts.get('session', id)
  }
  const sessionDraft = (id: string, fallback: Pick<Draft, 'at' | 'reason' | 'title'>) => {
    const task = tasks.get(id)
    const draft = drafts.open('session', id, task ? { ...fallback, title: cleanNotificationTitle(task.title, 80) } : fallback)
    draft.sessions.add(id)
    if (!task) return draft
    const owner = full && topicOwner(task)
    if (owner) draft.agents.add(owner)
    // Code's own lists put an archived conversation away. An Agent's pages have a row for one that waits.
    else if (task.archived) return draft
    const project = projectForCoordinator(snapshot, id)
    if (project) {
      // The project's own place and its Agent's both lead to it.
      draft.extra.projectId = project
      draft.projects.add(project)
      draft.spaces.add('code').add('agents')
      return draft
    }
    draft.spaces.add(spaceOf(task))
    if (task.workspaceId && task.workspaceId !== 'default') draft.projects.add(task.workspaceId)
    if (cards.has(`session:${id}`)) draft.card = id
    return draft
  }

  for (const item of items.values()) {
    if (item.board.group !== 'attention') continue
    const draft = workDraft(item)
    draft.card = item.id
    for (const id of item.sessionIds) {
      const task = tasks.get(id)
      if (task && waits(task)) draft.sessions.add(id)
    }
  }
  for (const task of snapshot.tasks) {
    if (!waits(task)) continue
    if (task.roomOf) {
      if (rooms.get(task.roomOf.roomId)?.archived) continue
      const title = cleanNotificationTitle(task.title, 80)
      roomDraft(task.roomOf.roomId, { at: task.updatedAt, reason: reasonOf(task), title }).sessions.add(task.id)
    } else if (!heldBy(task.id)) sessionDraft(task.id, { at: task.updatedAt, reason: reasonOf(task), title: undefined })
  }
  // A request can outrun the session's own row, or this device's list can leave the session out.
  for (const id of asking) if (!tasks.has(id)) sessionDraft(id, { at: '', reason: 'approval', title: undefined })

  for (const room of rooms.values()) {
    if (room.archived || !(room.decision || room.attention || room.pausedReason === 'relay-limit')) continue
    const draft = roomDraft(room.id, { at: room.updatedAt, reason: 'question', title: undefined })
    if (room.decision) {
      draft.at = room.decision.at
      draft.extra.roomDecisionId = room.decision.id
      draft.requests = room.decision.count + draft.sessions.size
    } else if (room.attention && room.attention.kind !== 'failed') draft.requests = room.attention.count
  }

  // ---- What a project waits for ------------------------------------------------------------------------------------
  const source = projectSources(snapshot)
  const work = projectTaskIndex(source)
  const summaries = new Map(source.projectCoordinators?.map(project => [project.projectId, project]))
  for (const projectId of new Set([...summaries.keys(), ...work.keys()])) {
    const project = summaries.get(projectId)
    for (const action of projectActions(project, work.get(projectId) ?? [])) {
      // A delivery to check is its 待办's own thing. One this snapshot does not hold is still a step of its project.
      const item = action.kind === 'proof' ? items.get(action.itemId) : undefined
      const draft = item
        ? workDraft(item)
        : drafts.open('project', `${projectId}:${'itemId' in action ? action.itemId : action.kind}`, {
            at: '',
            reason: action.kind === 'proposal' ? 'proposal-ready' : 'question',
            title: 'title' in action ? action.title : projectNames.get(projectId),
          })
      // Its project lists it, and none of the Agents' pages does.
      draft.projects.add(projectId)
      draft.spaces.add('code')
      draft.extra.projectId ??= projectId
      draft.extra.projectAction ??= action
    }
    // A files-scope device gets the project's own row without the conversation behind it.
    const lead = project?.coordinator
    if (!lead?.sessionId || lead.startPending) continue
    if (lead.status !== 'waiting-approval' && !(lead.pendingQuestions && lead.status === 'running')) continue
    const draft = sessionDraft(lead.sessionId, {
      at: lead.updatedAt ?? snapshot.hostTime ?? '',
      reason: lead.pendingQuestions ? 'question' : 'approval',
      title: cleanNotificationTitle(lead.name, 80),
    })
    draft.projects.add(projectId)
    draft.spaces.add('code').add('agents')
    draft.extra.projectId = projectId
  }

  // ---- What an Agent waits for -------------------------------------------------------------------------------------
  if (snapshot.device.dataScope === 'all') {
    for (const reply of snapshot.sourceReplyAttention ?? []) {
      const task = tasks.get(reply.sessionId)
      if (!task) continue
      const draft = drafts.open('reply', reply.id, {
        at: task.updatedAt,
        reason: 'question',
        title: cleanNotificationTitle(task.title, 80),
      })
      draft.spaces.add('agents')
      draft.sessions.add(task.id)
      if (agents && !task.archived && topicOwner(task) === reply.agentId) draft.agents.add(reply.agentId)
      draft.extra.replyId = reply.id
    }
    for (const row of snapshot.sessionFollows ?? []) {
      const agent = agents?.get(row.agentId) ?? (snapshot.generalAgent?.id === row.agentId ? snapshot.generalAgent : undefined)
      if (!agent) continue
      for (const notice of row.notices) {
        const task = tasks.get(notice.sessionId)
        // The conversation it points at is already in the list for the same reason.
        if (!task || (notice.kind === 'attention' && heldBy(task.id))) continue
        const draft = drafts.open('follow', notice.id, {
          at: notice.at,
          reason: notice.kind === 'result' ? 'completed' : 'question',
          title: cleanNotificationTitle(task.title, 80),
        })
        draft.spaces.add('agents')
        draft.agents.add(row.agentId)
        draft.sessions.add(task.id)
        draft.extra.follow = { id: notice.id, agentId: row.agentId, kind: notice.kind }
      }
    }
  }
  if (readsAgents(snapshot) && full) {
    for (const [id, agent] of agents ?? []) {
      const title = cleanNotificationTitle(agent.name, 80)
      const proposals = snapshot.agentProposals?.[id]?.pending ?? 0
      const held = reachState(snapshot, id)?.held ?? 0
      for (const [kind, requests] of [['proposals', proposals] as const, ['reach', held] as const]) {
        if (!requests) continue
        const at = kind === 'proposals' ? snapshot.agentProposals?.[id]?.at : snapshot.agentReach?.[id]?.at
        const draft = drafts.open(kind, id, { at: at ?? '', reason: 'question', title })
        draft.spaces.add('agents')
        draft.agents.add(id)
        draft.requests = requests
      }
    }
    // A dispatched task that waits is its own thing, and a matter of the Agent that sent it.
    for (const [owner, receipts] of index.receipts) {
      if (!agents?.has(owner)) continue
      for (const { handoff, target } of receipts) {
        if (index.superseded.has(handoff)) continue
        const unstarted = handoff.status === 'start-failed' || handoff.status === 'start-unknown'
        const carried =
          handoff.status === 'returned'
          && (handoff.agentDelivery?.state === 'carry' || (handoff.hasDeliveryDraft && handoff.agentDelivery?.state !== 'waiting'))
        const standing = target && heldBy(target.id)
        if (!unstarted && !carried) {
          // Another conversation of the same 待办 may be all that waits.
          if (standing && handoff.status === 'started' && !target.archived && standing.sessions.has(target.id)) standing.agents.add(owner)
          continue
        }
        const draft =
          (!unstarted && standing)
          || drafts.open('dispatch', target?.id ?? handoff.id, {
            at: handoff.updatedAt,
            reason: handoff.status === 'start-failed' ? 'failed' : handoff.status === 'start-unknown' ? 'unknown-outcome' : 'completed',
            title: target && cleanNotificationTitle(target.title, 80),
          })
        draft.agents.add(owner)
        if (draft.kind === 'dispatch') {
          draft.spaces.add('agents')
          draft.extra.chat = handoff.sourceSessionId
          if (handoff.agentDelivery?.state === 'carry') draft.extra.withNextMessage = true
        }
      }
    }
    for (const { owner, target } of index.decisions) heldBy(target.id)?.agents.add(owner)
  }

  // ---- What only a notice says -------------------------------------------------------------------------------------
  const seen = new Set<string>()
  for (const notice of notices) {
    if (seen.has(notice.eventId)) continue
    seen.add(notice.eventId)
    const { sessionId, roomId, itemId } = notice
    const task = sessionId ? tasks.get(sessionId) : undefined
    const item = itemId ? items.get(itemId) : undefined
    const init = { at: notice.at, reason: notice.kind, title: notice.sessionTitle }
    let draft: Draft | undefined
    if (roomId && !rooms.get(roomId)?.archived) draft = roomDraft(roomId, init)
    else if (sessionId) {
      draft = heldBy(sessionId)
      // The Host has let this failure go: another device opened it.
      const failed = task?.status === 'failed' || (task?.status === 'idle' && task.runOutcome === 'failed')
      if (!draft && notice.kind === 'failed' && failed && task?.board && !inAttention(task)) continue
      draft ??= sessionDraft(sessionId, init)
    } else if (item) draft = workDraft(item)
    else draft = drafts.open('notice', notice.eventId, init)
    // A paused schedule is a matter of the Agent it runs, whether or not its last run left a conversation.
    if (notice.kind === 'schedule-paused' && full && draft.kind !== 'work') {
      const runs = snapshot.automations?.find(automation => automation.id === notice.automationId)?.customAgentId
      if (runs && agents?.has(runs)) {
        draft.spaces.add('agents')
        draft.agents.add(runs)
      }
    }
    draft.notices.push(notice)
  }
  return drafts.items(projectNames)
}

/** What waits on a computer this window has not opened: only what its directory names. */
function fromDirectory(computer: ComputerSummary, notices: readonly NotificationCenterEntry[]): NeedsYouItem[] {
  const drafts = new Drafts(computer.hostId, computer.name)
  const sessions = new Map((computer.sessions ?? []).map(session => [session.taskId, session]))
  const rooms = new Map((computer.rooms ?? []).map(room => [room.id, room]))
  const projectNames = new Map((computer.projects ?? []).map(project => [project.id, project.name]))
  const sessionDraft = (id: string, init: Pick<Draft, 'at' | 'reason' | 'title'>) => {
    const draft = drafts.open('session', id, init)
    const project = sessions.get(id)?.project
    draft.sessions.add(id)
    draft.spaces.add('code')
    if (project) draft.projects.add(project.id)
    return draft
  }
  const roomDraft = (id: string, init: Pick<Draft, 'at' | 'reason' | 'title'>) => {
    const draft = drafts.open('room', id, init)
    const project = rooms.get(id)?.workspaceId
    draft.roomId = id
    draft.spaces.add('agents')
    if (project) draft.projects.add(project)
    return draft
  }
  for (const notice of notices) {
    const init = { at: notice.at, reason: notice.kind, title: notice.sessionTitle }
    const draft = notice.roomId
      ? roomDraft(notice.roomId, init)
      : notice.sessionId
        ? sessionDraft(notice.sessionId, init)
        : drafts.open('notice', notice.eventId, init)
    draft.notices.push(notice)
  }
  for (const { task, meta } of remoteCards(computer, undefined, ''))
    if (inAttention(task))
      sessionDraft(meta.taskId, {
        at: task.updatedAt,
        reason: kindOf(task.board?.reason ?? 'question'),
        title: task.title || undefined,
      })
  for (const room of rooms.values())
    if (room.status === 'waiting' || room.status === 'failed')
      roomDraft(room.id, { at: room.updatedAt, reason: room.status === 'failed' ? 'failed' : 'question', title: room.title })
  return drafts.items(projectNames)
}

/**
 * The window's list, oldest first in each group across all online computers. `notifications` are the window's own
 * (`queueEntries`), so what this device has read and dismissed stays out exactly as it does under the bell.
 */
export function needsYouOf(
  notifications: readonly NotificationCenterEntry[],
  snapshot: AppSnapshot,
  computers: readonly ComputerSummary[] = [],
  live: ReadonlyMap<string, AppSnapshot | null> = new Map(),
): NeedsYouItem[] {
  const own = snapshot.host?.hostId ?? ''
  const notices = new Map<string, NotificationCenterEntry[]>()
  for (const entry of notifications) {
    if (!needsReview(entry)) continue
    const hostId = entry.hostId ?? own
    const list = notices.get(hostId)
    if (list) list.push(entry)
    else notices.set(hostId, [entry])
  }
  const result = fromSnapshot(snapshot, notices.get(own) ?? [], own, undefined)
  for (const computer of computers) {
    const { hostId } = computer
    if (computer.local || hostId === own || computer.state !== 'online') continue
    const theirs = live.get(hostId)
    const items = theirs
      ? fromSnapshot(theirs, notices.get(hostId) ?? [], hostId, computer.name)
      : fromDirectory(computer, notices.get(hostId) ?? [])
    // The board draws another computer's work by session, under this window's own card IDs.
    const cards = new Map(
      remoteCards(computer, theirs, '').flatMap(({ task, meta }) => (inAttention(task) ? [[meta.taskId, task.id]] : [])),
    )
    for (const { card: _, ...item } of items) {
      const drawn = item.kind === 'work' || item.kind === 'session' ? item.sessions : []
      const card = drawn.map(id => cards.get(id)).find(id => id !== undefined)
      result.push(card === undefined ? item : { ...item, card })
    }
  }
  // Order the whole window together. Unknown dates follow dated items in their original stable order.
  const ordered = result.map(item => {
    let at = Date.parse(item.notification.at)
    for (const notice of item.notices) {
      const other = Date.parse(notice.at)
      if (other < at || !Number.isFinite(at)) at = other
    }
    return { item, group: INBOX_GROUPS.indexOf(inboxGroup(item)), at: Number.isFinite(at) ? at : Number.MAX_SAFE_INTEGER }
  })
  ordered.sort((a, b) => a.group - b.group || a.at - b.at)
  return ordered.map(row => row.item)
}

/**
 * Whether a notice is about a thing already in the list of its own computer (`items`): the conversation of a followed
 * result, one of a 待办's, a dispatched task's, or a chat room. Counted beside the list, it would be the same thing twice.
 */
export function needsYouHolds(
  items: readonly NeedsYouItem[],
  { host, items: work }: { host?: AppSnapshot['host'] | undefined; items?: AppSnapshot['items'] | undefined },
): (entry: NotificationCenterEntry) => boolean {
  const own = host?.hostId ?? ''
  const keys = new Set(items.map(item => item.key))
  const rooms = new Set(items.flatMap(item => (item.kind === 'room' ? (item.notification.roomId ?? []) : [])))
  const works = new Set(items.flatMap(item => item.itemId ?? []))
  const sessions = new Set([
    ...items.flatMap(item => item.sessions),
    ...(work ?? []).flatMap(item => (works.has(item.id) ? item.sessionIds : [])),
  ])
  return ({ roomId, sessionId }) =>
    roomId !== undefined
      ? rooms.has(roomId)
      : sessionId !== undefined && (sessions.has(sessionId) || keys.has(needsYouKey(own, 'dispatch', sessionId)))
}
