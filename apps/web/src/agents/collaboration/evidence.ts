import {
  projectSessionEligible,
  SESSION_FOLLOW_LIMITS,
  type AppSnapshot,
  type SessionFollow,
  type SessionSourceVersion,
  type TaskSummary,
} from '@latch-code/protocol'
import { defineCopy, formatNumber, plural } from '../../core/i18n.ts'
import { listedAgents, readsAgents } from '../model.ts'

export interface ReviewExcerpt {
  text: string
  projectId?: string
  mixedProjects?: true
  /** The inspected session or task advanced while the room picker was open. */
  sourceStale?: boolean
}

export interface EvidenceSelection {
  agentId?: string
  sessionId?: string
  noticeId?: string
  /** A private message is looked up in the currently open conversation only, never copied to shell state. */
  messageId?: string
}
export function canReviewSessions(snapshot: AppSnapshot) {
  return (
    readsAgents(snapshot)
    && snapshot.device.status === 'active'
    && snapshot.device.scopes.includes('view')
    && snapshot.device.scopes.includes('run')
    && snapshot.catalog?.features?.sessionFollows === true
  )
}
export const eligibleAgents = (snapshot: AppSnapshot) => (listedAgents(snapshot) ?? []).filter(a => a.available && !a.workComputer)
export function sourceVersion(task: TaskSummary): SessionSourceVersion {
  return { sessionId: task.id, updatedAt: task.updatedAt, ...(task.runId ? { runId: task.runId } : {}) }
}
export function sourceCurrent(task: TaskSummary | undefined, version: SessionSourceVersion) {
  return task?.id === version.sessionId && task.runId === version.runId && task.updatedAt === version.updatedAt
}
export function sourceGroup(snapshot: AppSnapshot, task: TaskSummary) {
  const project = task.workspaceId ?? 'default'
  const item = snapshot.items?.find(
    row => row.sessionIds.includes(task.id) && !row.closedAt && (!row.projectId || row.projectId === project),
  )
  if (!item) return undefined
  const members = snapshot.tasks.filter(
    candidate =>
      item.sessionIds.includes(candidate.id) && projectSessionEligible(candidate, project) && !candidate.archived && candidate.runId,
  )
  if (members.length !== item.sessionIds.length) return undefined
  return { item, members }
}

/** Freeze only the sessions the person selected. An unrelated run in the task must not move the preview. */
export function followSelectionCurrent(
  snapshot: AppSnapshot,
  project: string,
  selected: readonly TaskSummary[],
  group?: ReturnType<typeof sourceGroup>,
) {
  if (!selected.length || selected.length > SESSION_FOLLOW_LIMITS.sources || new Set(selected.map(t => t.id)).size !== selected.length)
    return false
  if (group) {
    const item = snapshot.items?.find(i => i.id === group.item.id)
    if (
      !item
      || item.closedAt
      || item.revision !== group.item.revision
      || (item.projectId && item.projectId !== project)
      || selected.some(s => !item.sessionIds.includes(s.id) || !group.members.some(m => m.id === s.id))
    )
      return false
  } else if (selected.length !== 1) return false
  return selected.every(task => {
    const current = snapshot.tasks.find(row => row.id === task.id)
    return (
      !!current
      && !!task.runId
      && !current.archived
      && projectSessionEligible(current, project)
      && sourceCurrent(current, sourceVersion(task))
    )
  })
}

export const EVIDENCE_COPY = defineCopy(
  {
    open: '会话依据',
    short: '依据',
    manage: '查看依据与跟进',
    title: '会话依据',
    read: '只读',
    from: '来源',
    all: '所有项目',
    search: '搜索会话、项目或分支',
    pick: '选择会话',
    empty: '这里还没有可查看的代码会话。',
    noMatch: '没有匹配的会话。',
    more: '查看更多',
    start: '选择一条会话，查看状态、最近答复和改动。',
    who: '与哪位 Agent 讨论',
    choose: '选择本机 Agent',
    none: '还没有可用的本机 Agent。',
    create: '添加 Agent',
    chooseFirst: '先选一位本机 Agent。预览不会发出消息。',
    target: '回到主对话',
    stamped: '来源更新于',
    latest: '最近完成的答复',
    noReply: '还没有完成的答复。',
    incomplete: '部分会话暂时没有同步。',
    offline: '电脑未连接。重新连接后再核对来源。',
    retry: '重新读取',
    stale: '来源已有更新。重新查看后再提问或分享。',
    unavailable: '会话或访问权限已变化。请重新选择来源。',
    loading: '正在读取依据…',
    refresh: '查看新结果',
    close: '关闭',
    inspect: '进入原会话',
    draft: '填入主对话草稿',
    draftNote: '草稿只会加入来源引用和问题。由你决定是否发送。',
    noDraft: '当前 Agent 暂时无法在主对话里查看此来源。',
    working: '请先处理主对话里的待发消息或等待当前回合结束。',
    ready: '已加入主对话草稿，尚未发送。',
    share: '请大家一起评审',
    review: '分享摘录',
    summary: '摘要',
    changes: '改动',
    recent_turns: '最近对话',
    changesMissing: '未能读取改动。请在原会话里核对文件。',
    noChanges: '没有检测到文件改动。',
    someFiles: '仅列出部分文件。',
    files: (n: string) => n + ' 个文件',
    you: '你',
    agent: 'Agent',
    recent: '最近 6 条已结束的消息',
    noTurns: '没有可展示的消息。',
    recentWork: '项目会话',
    work: '正在跟进',
    watched: '跟进与提醒',
    deviceFollow: '本设备跟进',
    pendingFollow: '有未读提醒',
    otherFollow: '其他跟进与提醒',
    back: '返回列表',
    next: '继续',
    follow: '让 Agent 跟进',
    notice: '跟进提醒',
    sessions: (count: number) => formatNumber(count) + ' 条会话',
    once: '仅提醒一次',
    task: '至待办完成',
    manual: '至手动停止',
    both: '结果与决定',
    result: '新结果',
    attention: '需要你',
    done: '已结束',
    fresh: '有更新',
    ack: '标为已读',
    stop: '停止跟进',
    ask: (marker: string) => marker + ' 请只读查看这份依据，告诉我哪些结论已经验证，还有什么需要我决定。',
  },
  {
    open: 'Session sources',
    short: 'Sources',
    manage: 'Review sources and follows',
    title: 'Session sources',
    read: 'Read only',
    from: 'Source',
    all: 'All projects',
    search: 'Search sessions, projects or branches',
    pick: 'Choose a session',
    empty: 'No eligible code sessions yet.',
    noMatch: 'No matching sessions.',
    more: 'Show more',
    start: 'Select a session to see its status, recent reply and changes.',
    who: 'Discuss with',
    choose: 'Choose a local Agent',
    none: 'No local Agents are available.',
    create: 'Add Agent',
    chooseFirst: 'Choose a local Agent first. A preview sends no messages.',
    target: 'Open chat',
    stamped: 'Source updated',
    latest: 'Latest completed reply',
    noReply: 'No completed replies yet.',
    incomplete: 'Some sessions have not synced yet.',
    offline: 'This computer is offline. Reconnect to review the source.',
    retry: 'Read again',
    stale: 'The source has changed. Review the update before asking or sharing.',
    unavailable: 'This session or your access changed. Select the source again.',
    loading: 'Reading source…',
    refresh: 'Review update',
    close: 'Close',
    inspect: 'Open session',
    draft: 'Add to chat draft',
    draftNote: 'Only the source reference and question are added. You decide when to send it.',
    noDraft: 'This Agent cannot currently inspect this source in chat.',
    working: 'Finish the current turn or review pending messages in chat first.',
    ready: 'Added to the chat draft. Nothing sent.',
    share: 'Invite a group review',
    review: 'Share excerpt',
    summary: 'Summary',
    changes: 'Changes',
    recent_turns: 'Recent turns',
    changesMissing: 'Changes were unavailable. Check the source session.',
    noChanges: 'No file changes detected.',
    someFiles: 'Only some files are shown.',
    files: (n: string) => n + ' files',
    you: 'You',
    agent: 'Agent',
    recent: 'Last 6 settled messages',
    noTurns: 'No messages available.',
    recentWork: 'Project sessions',
    work: 'Following',
    watched: 'Follows and notices',
    deviceFollow: 'Following on this device',
    pendingFollow: 'Unread notice',
    otherFollow: 'Other follows and notices',
    back: 'Back to sources',
    next: 'Continue',
    follow: 'Follow with Agent',
    notice: 'Follow notice',
    sessions: (count: number) => plural(count, { one: '{n} session', other: '{n} sessions' }),
    once: 'Once',
    task: 'Until the task is done',
    manual: 'Until stopped',
    both: 'Results and decisions',
    result: 'New result',
    attention: 'Needs your attention',
    done: 'Ended',
    fresh: 'Updated',
    ack: 'Mark as read',
    stop: 'Stop following',
    ask: (marker: string) => marker + ' Read only this source. What has been verified, and what still needs my decision?',
  },
)

export interface SessionWatch {
  active?: SessionFollow
  notices: number
}

/** One entry per visible session, even if a finished notice overlaps a newer follow.
 * A member's notice never implies that the other members need action. */
export function sessionWatches(
  rows: readonly SessionFollow[] | undefined,
  owner: string | undefined,
  sessions: ReadonlyMap<string, TaskSummary>,
) {
  const watched = new Map<string, SessionWatch>()
  if (!owner) return watched
  for (const row of rows ?? []) {
    if (row.agentId !== owner) continue
    for (const id of row.sessionIds) {
      const task = sessions.get(id)
      if (!task || (task.workspaceId ?? 'default') !== row.projectId) continue
      const count = row.notices.filter(notice => notice.sessionId === id).length
      if (row.finished && !count) continue
      const mark: SessionWatch = watched.get(id) ?? { notices: 0 }
      if (!row.finished) mark.active = row
      mark.notices += count
      watched.set(id, mark)
    }
  }
  return watched
}
export function watchSummary({ active, notices }: SessionWatch) {
  const c = EVIDENCE_COPY
  return [
    notices && c.pendingFollow + ' ' + formatNumber(notices),
    active && c.deviceFollow,
    active && c[active.events],
    active && c[active.duration],
  ]
    .filter(Boolean)
    .join(' · ')
}
