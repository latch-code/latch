import {
  projectTreeOf,
  waitKindOf,
  type AgentRoomSummary,
  type AppSnapshot,
  type ComputerAgent,
  type ComputerRoom,
  type ComputerScheduleSummary,
  type ComputerSessionStatus,
  type CustomAgentSummary,
  type HandoffSummary,
  type TaskSummary,
  type TeamSummary,
} from '@latch-code/protocol'

const PAGE_SIZE = 60
const MAX_NAMES = 256
const MAX_SCHEDULES = 64

function ownerOf(task: TaskSummary | undefined) {
  if (task && !task.roomOf && !task.reviewOf) return task.agent?.customAgentId ?? (task.generalChat ? 'general' : undefined)
  return undefined
}

function active(task: TaskSummary): boolean {
  return task.status === 'running' || task.status === 'waiting-approval'
}

function statusOf(task: TaskSummary, approvals: ReadonlySet<string>): ComputerSessionStatus {
  if (waitKindOf(task, { approval: approvals.has(task.id) })) return 'waiting'
  if (active(task)) return 'running'
  return task.status === 'failed' || task.runOutcome === 'failed' ? 'failed' : 'idle'
}

const rank = { waiting: 3, running: 2, failed: 1, idle: 0 }

function roster(
  snapshot: AppSnapshot,
  agents: CustomAgentSummary[],
  tasks: Map<string, TaskSummary>,
  approvals: ReadonlySet<string>,
  teams: TeamSummary[],
  handoffs: HandoffSummary[],
  chats: AppSnapshot['agentChats'],
) {
  const rows = new Map<string, ComputerAgent>()
  const replies = new Map<string, string>()
  for (const item of snapshot.notifications?.items ?? []) {
    if (item.kind === 'completed' && item.sessionId && (replies.get(item.sessionId) ?? '') < item.at) replies.set(item.sessionId, item.at)
  }
  for (const agent of agents) {
    const avatar = agent.avatar
    const chat = chats?.[agent.id]
    const task = chat?.state === 'ready' ? tasks.get(chat.sessionId) : undefined
    const reply =
      chat?.state === 'ready' && chat.lastMessage
        ? chat.lastMessage.role === 'assistant'
          ? chat.lastMessage.at
          : undefined
        : task
          ? replies.get(task.id)
          : undefined
    rows.set(agent.id, {
      id: agent.id,
      name: agent.name,
      available: agent.available && !agent.workComputer,
      status: 'idle',
      activeCodeCount: 0,
      ...(avatar && avatar.kind !== 'image' ? { avatar } : {}),
      ...(task && !task.archived && reply ? { lastReplyAt: reply } : {}),
    })
  }
  function update(row: ComputerAgent, task: TaskSummary, status: ComputerSessionStatus) {
    if (rank[status] > rank[row.status]) row.status = status
    if (!row.updatedAt || task.updatedAt > row.updatedAt) row.updatedAt = task.updatedAt
  }
  const schedules = new Map(snapshot.automations?.map(item => [item.id, item.customAgentId]))
  for (const task of tasks.values()) {
    if (task.archived || task.roomOf || task.reviewOf) continue
    const owner = ownerOf(task) ?? (task.automationId ? schedules.get(task.automationId) : undefined)
    const row = owner ? rows.get(owner) : undefined
    if (!row) continue
    const status = statusOf(task, approvals)
    // A historical failure already reviewed on the Host must not keep the whole Agent red.
    update(row, task, status === 'failed' && task.board && task.board.group !== 'attention' ? 'idle' : status)
  }
  // Handoffs are appended in dispatch order. A late return of an earlier assignment never
  // makes a re-dispatched session count twice, or assigns it to the old Agent again.
  const latest = new Map<string, HandoffSummary>()
  for (const handoff of handoffs) {
    if (!handoff.agentDispatched || !handoff.targetSessionId || !ownerOf(tasks.get(handoff.sourceSessionId))) continue
    if (handoff.status === 'started' || handoff.status === 'returned') latest.set(handoff.targetSessionId, handoff)
  }
  const running = new Set<string>()
  const blocked = new Set<string>()
  for (const team of teams) {
    if (team.state !== 'running' && team.state !== 'stopping' && team.state !== 'returning') continue
    const lead = team.leadSessionId
    running.add(lead)
    for (const member of team.members) {
      const task = member.sessionId ? tasks.get(member.sessionId) : undefined
      if (!task || task.archived || task.teamOf?.teamId !== team.id || task.teamOf.leadSessionId !== lead) continue
      if (!['starting', 'waiting', 'running'].includes(member.state) && !(member.state === 'failed' && task.board?.reason === 'failed'))
        continue
      if (task.board?.group === 'attention' || waitKindOf(task, { approval: approvals.has(task.id) })) blocked.add(lead)
    }
    const owner = ownerOf(tasks.get(lead))
    const row = owner ? rows.get(owner) : undefined
    if (row && blocked.has(lead)) row.status = 'waiting'
  }
  for (const [id, handoff] of latest) {
    const owner = ownerOf(tasks.get(handoff.sourceSessionId))
    const row = owner ? rows.get(owner) : undefined
    const target = tasks.get(id)
    if (!row || !target || target.archived || ownerOf(target)) continue
    const carry = handoff.hasDeliveryDraft || handoff.agentDelivery?.state === 'carry'
    if (!carry && handoff.status === 'returned') continue
    const waiting = carry || blocked.has(id) || target.board?.group === 'attention' || waitKindOf(target, { approval: approvals.has(id) })
    const failed = !target.board && statusOf(target, approvals) === 'failed'
    if (!waiting && !failed && !active(target) && !running.has(id)) continue
    row.activeCodeCount = (row.activeCodeCount ?? 0) + 1
    update(row, target, waiting ? 'waiting' : failed ? 'failed' : 'running')
  }
  return [...rows.values()]
}

function roomRow(room: AgentRoomSummary): ComputerRoom {
  const waiting = room.attention?.kind
  return {
    id: room.id,
    ...(room.workspaceId ? { workspaceId: room.workspaceId } : {}),
    title: room.title,
    status: waiting === 'failed' ? 'failed' : waiting ? 'waiting' : room.activeSpeaker || room.activeSpeakers?.length ? 'running' : 'idle',
    updatedAt: room.updatedAt,
    ...(room.lastMessage?.authorKind === 'agent' ? { lastReplyAt: room.lastMessage.at } : {}),
    ...(room.lastMention?.at ? { lastMentionAt: room.lastMention.at } : {}),
  }
}

/** Input is the final device-visible projection. Keep only fields used by the main process's
 * notification feed, delegation picker and sidebar. No approvals, commands, or chat bodies. */
export function computerDirectory(
  snapshot: AppSnapshot,
  context: {
    chats?: AppSnapshot['agentChats']
    rooms?: AgentRoomSummary[]
    handoffs?: HandoffSummary[]
    teams?: TeamSummary[]
    after?: string
    /** A Harness's icon by its ID, as this Host knows it. */
    mark?: (harnessId: string) => string | undefined
  } = {},
) {
  const byId = new Map(snapshot.tasks.map(task => [task.id, task]))
  const { children, grouped } = projectTreeOf({
    tasks: snapshot.tasks,
    items: snapshot.items,
    agentRooms: undefined,
    projectCoordinators: snapshot.device.scopes.includes('view')
      ? snapshot.projectCoordinators?.filter(
          project =>
            snapshot.device.dataScope === 'all' || (snapshot.device.dataScope === 'files' && !project.coordinator?.sharePersonalMemory),
        )
      : undefined,
  })
  // Aggregate before cutting the session page. Only counts cross the directory boundary.
  const projectActivity = [...children].flatMap(([id, row]) => {
    const lead = row.coordinator?.coordinator
    if (!row.attention && !row.running && !lead) return []
    return [
      {
        id,
        ...(row.attention ? { waiting: row.attention } : {}),
        ...(row.running ? { running: row.running } : {}),
        ...(lead ? { hasCoordinator: true as const } : {}),
      },
    ]
  })
  const marks = new Map<string, string | undefined>()
  const markOf = ({ harnessId }: TaskSummary) => {
    if (!harnessId || !context.mark) return undefined
    if (!marks.has(harnessId)) marks.set(harnessId, context.mark(harnessId))
    return marks.get(harnessId)
  }
  const approvals = new Set(snapshot.approvals.map(item => item.sessionId))
  const agents =
    snapshot.device.dataScope === 'all' && snapshot.device.scopes.includes('view') && snapshot.customAgents
      ? [...(snapshot.generalAgent ? [snapshot.generalAgent] : []), ...snapshot.customAgents].slice(0, MAX_NAMES)
      : undefined
  const sessions = snapshot.tasks.filter(
    task => !task.archived && !task.agent && !task.generalChat && !task.reviewOf && !task.roomOf && !task.projectCoordinatorOf,
  )
  sessions.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id))
  const cursor = context.after ? sessions.findIndex(task => task.id === context.after) : undefined
  const offset = cursor === undefined ? 0 : cursor < 0 ? sessions.length : cursor + 1
  const page = sessions.slice(offset, offset + PAGE_SIZE)
  const keep = new Set(page.map(task => task.id))
  const feed = new Set(snapshot.notifications?.items.map(item => item.sessionId))
  const tasks = snapshot.tasks.flatMap(task => {
    const live = active(task) && !task.archived
    const needed = keep.has(task.id) || live || approvals.has(task.id)
    if (!needed && !(feed.has(task.id) && (task.roomOf || task.reviewOf))) return []
    const mark = keep.has(task.id) ? markOf(task) : undefined
    return [
      {
        id: task.id,
        status: task.status,
        updatedAt: task.updatedAt,
        ...(needed ? { title: [...task.title].slice(0, 80).join('') } : {}),
        ...(mark ? { mark } : {}),
        ...(grouped.has(task.id) ? { background: true as const } : {}),
        ...(task.archived ? { archived: true } : {}),
        ...(task.roomOf ? { roomOf: {} } : {}),
        ...(task.reviewOf ? { reviewOf: {} } : {}),
        ...(task.agent ? { agent: {} } : {}),
        ...(task.generalChat ? { generalChat: true } : {}),
        ...(task.workspaceId ? { workspaceId: task.workspaceId } : {}),
        ...(task.board?.group ? { board: { group: task.board.group } } : {}),
        ...(task.pendingQuestions ? { pendingQuestions: task.pendingQuestions } : {}),
        ...(live && task.live
          ? {
              live: {
                activity: task.live.activity,
                lastEventAt: task.live.lastEventAt,
                ...(task.live.unrecognized ? { unrecognized: { at: task.live.unrecognized.at } } : {}),
              },
            }
          : {}),
      },
    ]
  })
  const agentNames = new Map<string, string>(agents?.map(agent => [agent.id, agent.name]) ?? [])
  const schedules: ComputerScheduleSummary[] | undefined =
    agents && snapshot.automations
      ? snapshot.automations.slice(0, MAX_SCHEDULES).flatMap(item => {
          const agentId = item.customAgentId ?? 'general'
          const name = [...item.name].slice(0, 80).join('').trim()
          if (!name) return []
          return [
            {
              id: item.id,
              name,
              customAgentId: agentId,
              agentName: agentNames.get(agentId) ?? agentId,
              enabled: item.enabled,
              state: item.state,
              ...(item.nextRunAt ? { nextRunAt: item.nextRunAt } : {}),
              ...(item.lastRun?.at ? { lastRunAt: item.lastRun.at } : {}),
              ...(item.lastRun?.state ? { lastRunState: item.lastRun.state } : {}),
            },
          ]
        })
      : undefined
  const timezone = snapshot.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone
  const directory = {
    version: 1,
    sessionIds: page.map(task => task.id),
    ...(projectActivity.length ? { projectActivity } : {}),
    hasMore: offset + PAGE_SIZE < sessions.length,
    ...(timezone ? { timezone } : {}),
    ...(agents
      ? {
          agents: roster(snapshot, agents, byId, approvals, context.teams ?? [], context.handoffs ?? [], context.chats),
          rooms:
            context.rooms
              ?.filter(room => !room.archived)
              .slice(0, MAX_NAMES)
              .map(roomRow) ?? [],
          ...(schedules ? { schedules } : {}),
        }
      : {}),
  }
  return {
    directory,
    tasks,
    approvals: snapshot.approvals.map(({ sessionId, requestedAt }) => ({ sessionId, requestedAt })),
    ...(agents
      ? {
          customAgents: agents
            .filter(agent => agent.id !== 'general')
            .map(({ id, name, available, workComputer }) => ({ id, name, available, ...(workComputer ? { workComputer: true } : {}) })),
        }
      : {}),
    ...(context.teams?.length ? { teams: context.teams.map(({ leadSessionId, state }) => ({ leadSessionId, state })) } : {}),
  }
}
