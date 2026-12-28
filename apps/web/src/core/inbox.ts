import type { AppSnapshot, ComputerSummary } from '@latch-code/protocol'
import { projectActions, projectSources, projectTaskIndex, type ProjectAction } from './projectNavigation.ts'
import { needsReview, type NotificationCenterEntry } from './notificationCenter.ts'

export interface InboxEntry {
  key: string
  hostId: string
  notification: NotificationCenterEntry
  replyId?: string
  roomDecisionId?: string
  roomQuestionCount?: number
  followNotice?: { id: string; agentId: string; kind: 'result' | 'attention' }
  projectId?: string
  projectAction?: ProjectAction
}

/** Rooms keep one row, but the badge counts every question, including those beyond the preview limit. */
export function inboxCount(entries: readonly InboxEntry[]) {
  return entries.reduce((count, entry) => count + (entry.roomQuestionCount ?? 1), 0)
}

/** A directory wait is enriched by a live snapshot on opening the computer. Keep its selection by
 * host and session while the Host replaces the directory stub with one or more exact decisions. */
export function inboxOf(
  notifications: readonly NotificationCenterEntry[],
  local: AppSnapshot,
  computers: readonly ComputerSummary[],
  remotes: ReadonlyMap<string, AppSnapshot | null>,
) {
  const own = local.host?.hostId ?? ''
  const live = new Map(computers.filter(c => c.state === 'online' && !c.local).map(c => [c.hostId, c.name]))
  const result: InboxEntry[] = []
  const held = new Set<string>()
  const events = new Set<string>()
  const projected = new Set<string>()
  const add = (entry: InboxEntry) => {
    if (held.has(entry.key)) return
    held.add(entry.key)
    result.push(entry)
  }
  for (const notification of notifications) {
    if (!needsReview(notification)) continue
    const hostId = notification.hostId ?? own
    if (hostId !== own && !live.has(hostId)) continue
    const { sessionId, category, eventId } = notification
    const event = JSON.stringify([hostId, 'event', eventId])
    if (events.has(event)) continue
    events.add(event)
    const snapshot = hostId === own ? local : remotes.get(hostId)
    const project = sessionId ? snapshot?.projectCoordinators?.find(p => p.coordinator?.sessionId === sessionId) : undefined
    const projectId = project?.projectId
    const row = sessionId && category === 'decision' ? JSON.stringify([hostId, 'session', sessionId]) : undefined
    const key = row && !projected.has(row) ? row : event
    if (row) projected.add(row)
    add({ key, hostId, notification, ...(projectId ? { projectId } : {}) })
  }
  const include = (hostId: string, snapshot: AppSnapshot) => {
    const computerName = live.get(hostId)
    if (snapshot.sourceReplyAttention?.length && snapshot.device.dataScope === 'all') {
      const taskById = new Map(snapshot.tasks.map(task => [task.id, task]))
      for (const reply of snapshot.sourceReplyAttention) {
        const task = taskById.get(reply.sessionId)
        if (!task) continue
        const key = JSON.stringify([hostId, 'reply', reply.id])
        add({
          key,
          hostId,
          replyId: reply.id,
          notification: {
            eventId: key,
            category: 'decision',
            kind: 'question',
            active: true,
            unread: true,
            sessionId: task.id,
            at: task.updatedAt,
            sessionTitle: task.title,
            ...(computerName ? { computerName } : {}),
          },
        })
      }
    }
    if (snapshot.device.dataScope === 'all' && snapshot.sessionFollows?.length) {
      const tasks = new Map(snapshot.tasks.map(t => [t.id, t]))
      for (const row of snapshot.sessionFollows) {
        const agent =
          snapshot.customAgents?.find(a => a.id === row.agentId)
          ?? (snapshot.generalAgent?.id === row.agentId ? snapshot.generalAgent : undefined)
        if (!agent) continue
        for (const notice of row.notices) {
          const task = tasks.get(notice.sessionId)
          if (!task) continue
          const key = JSON.stringify([hostId, 'follow', notice.id])
          add({
            key,
            hostId,
            followNotice: { id: notice.id, agentId: row.agentId, kind: notice.kind },
            notification: {
              eventId: key,
              category: 'ready',
              kind: notice.kind === 'result' ? 'completed' : 'question',
              active: true,
              unread: true,
              sessionId: notice.sessionId,
              at: notice.at,
              sessionTitle: task.title,
              agentName: agent.name,
              ...(computerName ? { computerName } : {}),
            },
          })
        }
      }
    }
    // Reading a mention does not change the Host's list of questions still needing a decision.
    if (snapshot.device.dataScope === 'all')
      for (const room of snapshot.agentRooms ?? []) {
        const request = room.decision
        if (room.archived || !request) continue
        const key = JSON.stringify([hostId, 'room-decision', room.id, request.id])
        add({
          key,
          hostId,
          roomDecisionId: request.id,
          roomQuestionCount: request.count,
          notification: {
            eventId: key,
            category: 'decision',
            kind: 'room-mention',
            active: true,
            unread: true,
            roomId: room.id,
            at: request.at,
            sessionTitle: room.title,
            ...(request.authorName ? { agentName: request.authorName } : {}),
            ...(computerName ? { computerName } : {}),
          },
        })
      }
    // Human checkpoints never get cleared by reading a notification. Keep them out of the bell ledger.
    const source = projectSources(snapshot)
    const projectNames = new Map(snapshot.catalog?.workspaces.map(p => [p.id, p.name]))
    const byProject = projectTaskIndex(source)
    const summaries = new Map(source.projectCoordinators?.map(p => [p.projectId, p]))
    for (const projectId of new Set([...summaries.keys(), ...byProject.keys()])) {
      const project = summaries.get(projectId)
      const projectName = projectNames.get(projectId)
      for (const action of projectActions(project, byProject.get(projectId) ?? [])) {
        const key = JSON.stringify([hostId, 'project', projectId, action.kind, 'itemId' in action ? action.itemId : null])
        add({
          key,
          hostId,
          projectId,
          projectAction: action,
          notification: {
            eventId: key,
            category: 'decision',
            kind: action.kind === 'proposal' ? 'proposal-ready' : 'question',
            active: true,
            unread: true,
            at: '',
            ...('title' in action ? { sessionTitle: action.title } : projectName ? { sessionTitle: projectName } : {}),
            ...(projectName ? { projectName } : {}),
            ...(computerName ? { computerName } : {}),
          },
        })
      }
    }
    // A files-scope device gets the project projection without the backing personal session.
    for (const project of source.projectCoordinators ?? []) {
      const lead = project.coordinator
      if (!lead?.sessionId || (lead.status !== 'waiting-approval' && !(lead.pendingQuestions && lead.status === 'running'))) continue
      const key = JSON.stringify([hostId, 'session', lead.sessionId])
      if (projected.has(key)) continue
      const projectName = projectNames.get(project.projectId)
      add({
        key,
        hostId,
        projectId: project.projectId,
        notification: {
          eventId: key,
          category: 'decision',
          kind: lead.pendingQuestions ? 'question' : 'approval',
          active: true,
          unread: true,
          sessionId: lead.sessionId,
          sessionTitle: lead.name,
          at: lead.updatedAt ?? snapshot.hostTime ?? '',
          ...(projectName ? { projectName } : {}),
          ...(computerName ? { computerName } : {}),
        },
      })
    }
  }
  include(own, local)
  for (const [hostId, snapshot] of remotes) if (snapshot && live.has(hostId)) include(hostId, snapshot)
  return result
}
