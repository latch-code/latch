import {
  PROJECT_SESSIONS_LIMIT,
  escapeSecurityText,
  looksSecret,
  projectSessionEligible,
  type AppSnapshot,
  type Approval,
  type CustomAgentSummary,
  type TaskSummary,
  type WorkspaceInfo,
} from '@latch-code/protocol'
import { currentLocale, defineCopy } from '../core/i18n.ts'
import { isPersonalChat, personalChat } from './chat.ts'

export const PROJECT_WORK_COPY = defineCopy(
  {
    title: '项目会话',
    codeProjectTitle: 'Code 项目会话',
    project: '项目',
    allProjects: '所有项目',
    questionProject: '要问哪个项目？',
    chooseProject: '选择项目',
    attention: '等你处理',
    running: '运行中',
    recent: '最近',
    pastDay: '过去 24 小时',
    sinceMark: '上次标记后',
    markViewed: '标记已查看',
    markedThrough: (when: string) => `已标记至 ${when}`,
    markUnavailable: '等会话列表完整同步后即可标记。',
    markFailed: '浏览器未能保存阅读标记。',
    timeRange: '时间范围',
    allTime: '全部时间',
    emptyAttention: '这里没有等你处理的会话。',
    emptyRunning: '这里没有正在运行的会话。',
    emptyRecent: '过去 24 小时没有会话更新。',
    emptySinceMark: '上次标记后没有会话更新。',
    noProjects: '保存项目后，可以在这里查看它的代码会话。',
    projectUnavailable: '这个项目已不可用。请选择另一个项目。',
    unconfirmed: '会话列表不完整。',
    partial: '有些会话暂时读不到。',
    lastKnown: '显示上次确认的会话状态。',
    recipient: '提问对象',
    chooseRecipient: '请选择',
    observedCount: (count: string) => `已看到 ${count} 条及以上`,
    count: (count: string) => `${count} 条`,
    filterTitle: '筛选会话标题',
    noTitleMatches: '没有标题匹配的会话。',
    shownRows: (shown: string, total: string) => `显示 ${shown} / ${total} 条`,
    askInChat: '查看项目进展',
    askProject: '填入项目问题',
    projectLabel: (name: string) => `「${name}」`,
    namedProjectId: (name: string, id: string) => `「${name}」（ID 为 ${id}）`,
    askAttention: (project: string) => `请查看项目${project}目前等我处理的代码会话，列出每条需要我做什么。`,
    askRunning: (project: string) => `请查看项目${project}当前运行中的代码会话，简要说明它们各在做什么。`,
    askRecent: (project: string, since: string) =>
      `请回顾项目${project}过去 24 小时（从 ${since} 开始）更新的代码会话，总结进展和需要我处理的事项。`,
    askSinceMark: (project: string, since: string) =>
      `请回顾项目${project}自我上次标记（${since}）以来更新的代码会话，概括进展。另请列出目前仍等我处理的会话，也包括标记之前留下的事项。`,
    askAll: (project: string) => `请回顾项目${project}全部时间的代码会话，总结最近进展和需要我处理的事项。`,
    back: '返回项目会话',
    backToChat: '返回 Agent 聊天',
    readMore: '查看更多会话',
    showLess: '收起会话',
    sources: '项目会话结果',
    missingSources: '这里暂时没有可以打开的会话。',
    noSources: '这次查询没有找到会话。',
    sourcesOffline: '重新连接后可以打开来源会话。',
    moreSources: '还有其他匹配的会话。',
    emptyProject: '这里没有可显示的会话。',
    chooseInChat: '选择一个项目后再问。',
    approval: '待审批',
    question: '有问题待回答',
    failure: '失败',
    review: '待核对',
    deliver: '待交付',
    stopping: '正在停止',
    archived: '已归档',
  },
  {
    title: 'Project sessions',
    codeProjectTitle: 'Code project sessions',
    project: 'Project',
    allProjects: 'All projects',
    questionProject: 'Which project would you like to ask about?',
    chooseProject: 'Choose a project',
    attention: 'Needs attention',
    running: 'Running',
    recent: 'Recent',
    pastDay: 'Past 24 hours',
    sinceMark: 'Since last mark',
    markViewed: 'Mark as viewed',
    markedThrough: (when: string) => `Marked through ${when}`,
    markUnavailable: 'Marking is available after the full session list syncs.',
    markFailed: 'The browser could not save the reading mark.',
    timeRange: 'Time range',
    allTime: 'All time',
    emptyAttention: 'There are no sessions waiting for you here.',
    emptyRunning: 'There are no running sessions here.',
    emptyRecent: 'No session updates in the past 24 hours.',
    emptySinceMark: 'No session updates since the last mark.',
    noProjects: 'Save a project to see its Code sessions here.',
    projectUnavailable: 'This project is no longer available. Choose another project.',
    unconfirmed: 'The session list is incomplete.',
    partial: 'Some sessions are temporarily unavailable.',
    lastKnown: 'Showing the last confirmed session status.',
    recipient: 'Agent to ask',
    chooseRecipient: 'Choose an Agent',
    observedCount: (count: string) => `${count} or more observed`,
    count: (count: string) => `${count} sessions`,
    filterTitle: 'Filter session titles',
    noTitleMatches: 'No session titles match.',
    shownRows: (shown: string, total: string) => `Showing ${shown} of ${total}`,
    askInChat: 'Ask for a project update',
    askProject: 'Add question to draft',
    projectLabel: (name: string) => `“${name}”`,
    namedProjectId: (name: string, id: string) => `“${name}” (ID ${id})`,
    askAttention: (project: string) =>
      `Check the Code sessions in ${project} that need my attention now. Tell me what each one needs from me.`,
    askRunning: (project: string) => `Check the Code sessions currently running in ${project}. Briefly summarize what each one is doing.`,
    askRecent: (project: string, since: string) =>
      `Check the Code sessions in ${project} updated in the past 24 hours, starting at ${since}. Summarize the progress and what needs my attention.`,
    askSinceMark: (project: string, since: string) =>
      `Check the Code sessions in ${project} updated since my last reading mark at ${since}. Summarize the progress, then list anything still waiting for me, including sessions from before that mark.`,
    askAll: (project: string) =>
      `Check the Code sessions in ${project} across all time. Summarize recent progress and what needs my attention.`,
    back: 'Back to project sessions',
    backToChat: 'Back to Agent chat',
    readMore: 'Show more sessions',
    showLess: 'Show fewer sessions',
    sources: 'Project session results',
    missingSources: 'None of these sessions can be opened here right now.',
    noSources: 'This query found no sessions.',
    sourcesOffline: 'Reconnect to open the source sessions.',
    moreSources: 'More sessions matched this query.',
    emptyProject: 'There are no sessions to show here.',
    chooseInChat: 'Choose a project and ask again.',
    approval: 'Approval needed',
    question: 'Question waiting',
    failure: 'Failed',
    review: 'Needs review',
    deliver: 'Ready to deliver',
    stopping: 'Stopping',
    archived: 'Archived',
  },
)

export const PROJECT_DAY = 24 * 60 * 60 * 1000
export const PROJECT_FILTERS = ['attention', 'running', 'recent'] as const
export type ProjectFilter = (typeof PROJECT_FILTERS)[number]
export type ProjectRecentRange = 'day' | 'all' | 'marked'
export type ProjectQueryScope = { filter: ProjectFilter; recentRange: ProjectRecentRange; markedAt?: number }
export type ProjectWorkSelection = Omit<ProjectQueryScope, 'markedAt'> & {
  projectId: string
  expanded: boolean
  recipientId?: string
  titleQuery?: string
}
export type ProjectSessionSource = { projectId: string; sessionId: string }

export const DEFAULT_PROJECT_SELECTION: ProjectWorkSelection = { projectId: '', filter: 'attention', expanded: false, recentRange: 'day' }

/** Lists share the Host tool's identity rules. An old or unsaved folder has no selected project. */
export function projectWorkIndex(tasks: readonly TaskSummary[], workspaces: readonly WorkspaceInfo[]) {
  const projects = new Map(workspaces.filter(workspace => workspace.id !== 'default').map(project => [project.id, project]))
  const defaultProject = workspaces.find(workspace => workspace.id === 'default')
  const sessions = new Map<string, TaskSummary>()
  for (const task of tasks) {
    const projectId = task.workspaceId ?? 'default'
    if (!projectSessionEligible(task, projectId)) continue
    const saved = projects.has(projectId)
    if (!saved && projectId !== defaultProject?.id) continue
    sessions.set(task.id, task)
  }
  return { projects, defaultProject, sessions }
}
export type ProjectWorkIndex = ReturnType<typeof projectWorkIndex>

/** Approval order comes from the Host. Use the earliest still-visible decision, when there is one. */
export function projectDecisions(approvals: readonly Approval[]) {
  const decisions = new Map<string, Approval>()
  for (const approval of approvals) {
    const previous = decisions.get(approval.sessionId)
    if (!previous || approval.requestedAt < previous.requestedAt) decisions.set(approval.sessionId, approval)
  }
  return decisions
}

export function projectGroup(task: TaskSummary, hasApproval: boolean, stopping: boolean): ProjectFilter {
  if (stopping) return 'running'
  if (hasApproval || task.board?.group === 'attention' || task.status === 'waiting-approval' || task.pendingQuestions) return 'attention'
  if (task.board?.group === 'running' || task.status === 'running') return 'running'
  return 'recent'
}

type ProjectBucket = { count: number; rows: TaskSummary[] }

/** Count the whole visible set. Keep only the actionable prefix for each view, ordered as it is read. */
export function projectBuckets(
  selectedProject: string,
  index: ProjectWorkIndex,
  decisions: ReadonlyMap<string, Approval>,
  stopping: ReadonlySet<string>,
  since: number | undefined,
  titleQuery = '',
) {
  const buckets: Record<ProjectFilter, ProjectBucket> = {
    attention: { count: 0, rows: [] },
    running: { count: 0, rows: [] },
    recent: { count: 0, rows: [] },
  }
  const add = (task: TaskSummary, filter: ProjectFilter) => {
    const bucket = buckets[filter]
    bucket.count++
    const at = bucket.rows.findIndex(other => {
      const approvalOrder = filter === 'attention' ? Number(decisions.has(task.id)) - Number(decisions.has(other.id)) : 0
      return (approvalOrder || task.updatedAt.localeCompare(other.updatedAt) || other.id.localeCompare(task.id)) > 0
    })
    if (at === -1) {
      if (bucket.rows.length < PROJECT_SESSIONS_LIMIT) bucket.rows.push(task)
      return
    }
    bucket.rows.splice(at, 0, task)
    if (bucket.rows.length > PROJECT_SESSIONS_LIMIT) bucket.rows.pop()
  }
  for (const task of index.sessions.values()) {
    const projectId = task.workspaceId ?? 'default'
    if (task.archived || !index.projects.has(projectId) || (selectedProject && projectId !== selectedProject)) continue
    if (titleQuery && !task.title.toLocaleLowerCase().includes(titleQuery)) continue
    const group = projectGroup(task, decisions.has(task.id), stopping.has(task.id))
    if (group !== 'recent') add(task, group)
    if (since === undefined || Date.parse(task.updatedAt) >= since) add(task, 'recent')
  }
  return buckets
}

export function projectStatus(task: TaskSummary, hasApproval: boolean, stopping: boolean) {
  if (task.archived) return { tone: 'neutral', words: PROJECT_WORK_COPY.archived } as const
  if (stopping || task.live?.activity === 'cancelling') return { tone: 'neutral', words: PROJECT_WORK_COPY.stopping } as const
  const group = projectGroup(task, hasApproval, stopping)
  if (group === 'attention') {
    if (hasApproval || task.board?.reason === 'approval') return { tone: 'waiting', words: PROJECT_WORK_COPY.approval } as const
    if (task.pendingQuestions || task.board?.reason === 'question') return { tone: 'waiting', words: PROJECT_WORK_COPY.question } as const
    if (task.status === 'failed' || task.runOutcome === 'failed') return { tone: 'failed', words: PROJECT_WORK_COPY.failure } as const
    return { tone: 'waiting', words: PROJECT_WORK_COPY.review } as const
  }
  if (group === 'running') return { tone: 'neutral', words: PROJECT_WORK_COPY.running } as const
  if (task.status === 'failed' || task.runOutcome === 'failed') return { tone: 'failed', words: PROJECT_WORK_COPY.failure } as const
  if (task.board?.group === 'deliver') return { tone: 'neutral', words: PROJECT_WORK_COPY.deliver } as const
  return undefined
}

export function projectSourceTask(index: ProjectWorkIndex, source: ProjectSessionSource): TaskSummary | undefined {
  const task = index.sessions.get(source.sessionId)
  return task && (task.workspaceId ?? 'default') === source.projectId ? task : undefined
}

export function projectQueryAvailable(
  snapshot: AppSnapshot,
  owner: string,
  current: TaskSummary | undefined,
  agent?: CustomAgentSummary,
): boolean {
  if (snapshot.device.dataScope !== 'all' || snapshot.catalog?.features?.projectSessionLookup !== true) return false
  const chat = personalChat(snapshot, owner)
  if (!chat || chat.state === 'starting' || !agent || agent.workComputer) return false
  const harnessId = agent.harnessId
  if (chat.state === 'ready') {
    return (
      current?.id === chat.sessionId
      && current.harnessId === 'standard'
      && current.mode === 'agent'
      && !current.archived
      && !current.forkOf
      && !current.imported
    )
  }
  return harnessId === 'standard' && agent.mode !== 'chat'
}

function ambiguousName(project: Pick<WorkspaceInfo, 'name' | 'id'>) {
  const requested = project.name.trim()
  const lowerName = requested.toLowerCase()
  // The Host resolves exact IDs before names. A name can also be another project's ID.
  return (other: WorkspaceInfo) => other.id !== project.id && (other.id === requested || other.name.trim().toLowerCase() === lowerName)
}

/**
 * A quiet overview can point out decisions in this Agent's own saved project. Mirror the Host's attention
 * filter, without collecting titles or looking up session details. The agent and project names are data.
 */
export function projectAttention(snapshot: AppSnapshot, agent: CustomAgentSummary, current: TaskSummary, stopping: ReadonlySet<string>) {
  const id = agent.defaultProjectId
  if (
    !id
    || id === 'default'
    || !snapshot.tasksComplete
    || !isPersonalChat(snapshot, current)
    || !projectQueryAvailable(snapshot, agent.id, current, agent)
  )
    return undefined
  const projects = snapshot.catalog?.workspaces
  const project = projects?.find(item => item.id === id)
  if (
    !project?.name.trim()
    || project.name.trim() === 'default'
    || projects?.some(ambiguousName(project))
    || looksSecret(project.name)
    || escapeSecurityText(project.name) !== project.name
    || /[@「」“”\p{Cc}\p{Zl}\p{Zp}]/u.test(project.name)
  )
    return undefined
  let count = 0
  for (const task of snapshot.tasks) {
    if (!task.archived && task.board?.group === 'attention' && projectSessionEligible(task, id)) {
      if (stopping.has(task.id) || task.live?.activity === 'cancelling') return undefined
      count++
    }
  }
  return count ? { name: project.name, count } : undefined
}

export function projectQuestion(
  project: Pick<WorkspaceInfo, 'id' | 'name'>,
  index: ProjectWorkIndex,
  now: number,
  scope: ProjectQueryScope,
): string {
  const safe = !looksSecret(project.name)
  const name = safe ? escapeSecurityText(project.name) : project.id
  const requested = project.name.trim()
  const conflicts = ambiguousName(project)
  const includeId =
    safe
    && (name !== project.name
      || (requested === 'default' && project.id !== 'default')
      || (index.defaultProject && conflicts(index.defaultProject))
      || [...index.projects.values()].some(conflicts))
  const label = includeId ? PROJECT_WORK_COPY.namedProjectId(name, project.id) : PROJECT_WORK_COPY.projectLabel(name)
  if (scope.filter === 'attention') return PROJECT_WORK_COPY.askAttention(label)
  if (scope.filter === 'running') return PROJECT_WORK_COPY.askRunning(label)
  if (scope.recentRange === 'all') return PROJECT_WORK_COPY.askAll(label)
  if (scope.recentRange === 'marked' && scope.markedAt !== undefined)
    return PROJECT_WORK_COPY.askSinceMark(label, projectTimeStamp(scope.markedAt, true))
  return PROJECT_WORK_COPY.askRecent(label, projectTimeStamp(Math.floor(now / 60_000) * 60_000 - PROJECT_DAY))
}

/**
 * The saved project whose Code sessions changed last, asked about in `owner`'s chat: the label's project name and the
 * question. Absent when that chat cannot look up project sessions, or no saved project has any.
 */
export function recentProjectQuestion(
  snapshot: AppSnapshot,
  owner: string,
  agent: CustomAgentSummary | undefined,
  now: number,
): { project: string; text: string } | undefined {
  const chat = personalChat(snapshot, owner)
  const current = chat?.state === 'ready' ? snapshot.tasks.find(task => task.id === chat.sessionId) : undefined
  if (!projectQueryAvailable(snapshot, owner, current, agent)) return undefined
  const index = projectWorkIndex(snapshot.tasks, snapshot.catalog?.workspaces ?? [])
  let latest: TaskSummary | undefined
  for (const task of index.sessions.values())
    if (index.projects.has(task.workspaceId ?? 'default') && (!latest || task.updatedAt > latest.updatedAt)) latest = task
  const project = latest && index.projects.get(latest.workspaceId ?? 'default')
  if (!latest || !project) return undefined
  const day = Date.parse(latest.updatedAt) >= Math.floor(now / 60_000) * 60_000 - PROJECT_DAY
  return {
    project: looksSecret(project.name) ? project.id : escapeSecurityText(project.name),
    text: projectQuestion(project, index, now, { filter: 'recent', recentRange: day ? 'day' : 'all' }),
  }
}

export function projectTimeStamp(at: number, precise = false): string {
  return new Intl.DateTimeFormat(currentLocale(), {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
    timeZoneName: 'shortOffset',
    ...(precise ? { second: '2-digit', fractionalSecondDigits: 3 } : {}),
  }).format(at)
}
