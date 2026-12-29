'use strict'
const { constants } = require('node:fs')
const { lstat, mkdir, open, rename, rm } = require('node:fs/promises')
const { randomUUID } = require('node:crypto')
const { join } = require('node:path')
const { currentLocale, defineCopy } = require('./locale.cjs')
const COPY = defineCopy(
  {
    approval: '有一个请求需要你处理。',
    approvalElevated: '有一个高风险操作需要你确认。',
    planApproval: '实现方案已就绪，需要你确认。',
    question: '有一个问题需要你回答。',
    questions: count => `有 ${count} 个问题需要你回答。`,
    proposalReady: '团队分工草案已就绪，需要你确认。',
    roomLimit: '聊天室连续自动回应已达上限，需要你确认。',
    stuck: '一个会话遇到阻塞，需要你处理。',
    failure: '一个会话失败了。',
    loginRequired: '一个会话需要重新登录后才能继续。',
    processExited: '一个会话的进程意外退出，点击查看。',
    turnEnded: '一个会话的回合意外中断，点击查看。',
    hostStopped: 'Latch 重启打断了一个会话，点击查看。',
    unknownOutcome: '一个会话中断，有结果未知待核对。',
    unknownOutcomeCount: count => `一个会话中断，有 ${count} 条结果未知待核对。`,
    schedulePaused: '一个定时任务已暂停，需要你检查。',
    completion: '一个会话已完成。',
    roomMention: '聊天室中有成员 @ 了你。',
    roomReady: '聊天室本轮讨论已完成。',
    teamReady: '团队本轮工作已完成汇总。',
    scheduleResult: '一个定时任务已完成。',
    prFeedback: '跟进的 PR 有新评审或检查反馈。',
    remoteApproval: '其他电脑上的任务需要你审批，请到那台电脑处理。',
    remoteCompleted: '其他电脑上的任务已完成。',
    remoteFailed: '其他电脑上的任务执行失败。',
    untitled: '未命名会话',
    otherComputer: '其他电脑',
    test: '这是一条测试通知。',
    actionHandle: '去处理',
    actionInspect: '去查看',
    actionView: '查看结果',
    dismissAction: '忽略',
    statusApproval: '待审批',
    statusApprovalElevated: '高风险审批',
    statusPlanApproval: '方案待确认',
    statusQuestion: 'Agent 提问',
    statusQuestions: count => `${count} 个待回答`,
    statusProposalReady: '分工待确认',
    statusRoomLimit: '回应达上限',
    statusStuck: '会话遇阻',
    statusCompleted: '会话已完成',
    statusRoomMention: '有人 @ 你',
    statusRoomReady: '聊天室已完成',
    statusTeamReady: '团队已汇总',
    statusScheduleResult: '定时任务已完成',
    statusPrFeedback: 'PR 新反馈',
    statusFailed: '执行失败',
    statusLoginRequired: '需要重新登录',
    statusProcessExited: '进程异常退出',
    statusTurnEnded: '回合意外中断',
    statusHostStopped: '被 Latch 重启打断',
    statusUnknownOutcome: '结果待核对',
    statusUnknownOutcomeCount: count => `${count} 条结果待核对`,
    statusSchedulePaused: '定时任务已暂停',
    problemExcerpt: (status, text) => `${status}：${text}`,
    speakerExcerpt: (speaker, text) => `${speaker}：${text}`,
    batchTitle: '新提醒',
    batchSummary: parts => `${parts.join(' · ')}，点击查看。`,
    batchDecisions: count => `${count} 项需要你`,
    batchProblems: count => `${count} 个异常`,
    batchReady: count => `${count} 个已完成`,
  },
  {
    approval: 'A request needs your attention.',
    approvalElevated: 'A high-risk request needs your confirmation.',
    planApproval: 'A plan is ready for your review.',
    question: 'A question needs an answer.',
    questions: count => `${count} questions need your answers.`,
    proposalReady: 'A team proposal is ready for your review.',
    roomLimit: 'A chat room reached its auto-reply cap and needs you.',
    stuck: 'A session is blocked and needs you.',
    failure: 'A session failed.',
    loginRequired: 'A session needs you to sign in again.',
    processExited: 'A session process exited unexpectedly.',
    turnEnded: 'A session turn ended unexpectedly.',
    hostStopped: 'A Latch restart interrupted a session.',
    unknownOutcome: 'A session ended with unverified actions.',
    unknownOutcomeCount: count => `A session ended with ${count} unverified actions.`,
    schedulePaused: 'A scheduled run paused and needs attention.',
    completion: 'A session finished.',
    roomMention: 'Someone mentioned you in a chat room.',
    roomReady: 'A chat room round finished.',
    teamReady: 'A team round finished.',
    scheduleResult: 'A scheduled run finished.',
    prFeedback: 'A followed PR has new feedback.',
    remoteApproval: 'A task on another computer needs your approval there.',
    remoteCompleted: 'A task on another computer finished.',
    remoteFailed: 'A task on another computer failed.',
    untitled: 'Untitled session',
    otherComputer: 'Another computer',
    test: 'This is a test notification.',
    actionHandle: 'Review',
    actionInspect: 'Inspect',
    actionView: 'View',
    dismissAction: 'Dismiss',
    statusApproval: 'Approval needed',
    statusApprovalElevated: 'High-risk approval',
    statusPlanApproval: 'Plan ready',
    statusQuestion: 'Question',
    statusQuestions: count => `${count} questions`,
    statusProposalReady: 'Proposal ready',
    statusRoomLimit: 'Auto-reply cap',
    statusStuck: 'Blocked',
    statusCompleted: 'Session finished',
    statusRoomMention: 'Mentioned you',
    statusRoomReady: 'Chat room finished',
    statusTeamReady: 'Team ready',
    statusScheduleResult: 'Scheduled run finished',
    statusPrFeedback: 'PR feedback',
    statusFailed: 'Failed',
    statusLoginRequired: 'Sign in required',
    statusProcessExited: 'Process exited',
    statusTurnEnded: 'Turn interrupted',
    statusHostStopped: 'Interrupted by a Latch restart',
    statusUnknownOutcome: 'Unverified actions',
    statusUnknownOutcomeCount: count => `${count} unverified`,
    statusSchedulePaused: 'Schedule paused',
    problemExcerpt: (status, text) => `${status}: ${text}`,
    speakerExcerpt: (speaker, text) => `${speaker}: ${text}`,
    batchTitle: 'New alerts',
    batchSummary: parts => `${parts.join(' · ')}. Click to view.`,
    batchDecisions: count => `${count} waiting`,
    batchProblems: count => `${count} issues`,
    batchReady: count => `${count} finished`,
  },
)
const DEFAULTS = Object.freeze({ completion: false, failure: false, approval: false, title: false, sound: true })
const REQUIRED_PREFERENCE_KEYS = ['completion', 'approval', 'title']
const ALLOWED_PREFERENCE_KEYS = new Set(['completion', 'failure', 'approval', 'title', 'sound'])
const CONSENTS = new Set(['unasked', 'accepted', 'declined'])
const FEED_KINDS = new Set([
  'approval',
  'plan-approval',
  'question',
  'proposal-ready',
  'room-limit',
  'stuck',
  'completed',
  'room-mention',
  'room-ready',
  'team-ready',
  'schedule-result',
  'pr-feedback',
  'unknown-outcome',
  'failed',
  'schedule-paused',
])
const STATEFUL_FEED_KINDS = new Set([
  'approval',
  'plan-approval',
  'question',
  'proposal-ready',
  'room-limit',
  'stuck',
  'unknown-outcome',
  'failed',
  'schedule-paused',
])
const FEED_CATEGORIES = new Set(['decision', 'ready', 'problem'])
const BURST_WINDOW_MS = 2_000
const fresh = () => ({ version: 1, preferences: { ...DEFAULTS }, consent: 'unasked' })
function validPreferences(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const keys = Object.keys(value)
  if (!keys.every(key => ALLOWED_PREFERENCE_KEYS.has(key) && typeof value[key] === 'boolean')) return false
  return REQUIRED_PREFERENCE_KEYS.every(key => Object.hasOwn(value, key) && typeof value[key] === 'boolean')
}
function normalizePreferences(value) {
  return {
    completion: value.completion,
    failure: Object.hasOwn(value, 'failure') ? value.failure : value.completion,
    approval: value.approval,
    title: value.title,
    sound: Object.hasOwn(value, 'sound') ? value.sound : true,
  }
}
function record(value) {
  if (validPreferences(value)) {
    const preferences = normalizePreferences(value)
    return {
      version: 1,
      preferences,
      consent: preferences.completion || preferences.failure || preferences.approval ? 'accepted' : 'unasked',
    }
  }
  if (
    !value
    || typeof value !== 'object'
    || Object.keys(value).length !== 3
    || value.version !== 1
    || !['version', 'preferences', 'consent'].every(key => Object.hasOwn(value, key))
    || !validPreferences(value.preferences)
    || !CONSENTS.has(value.consent)
  )
    return undefined
  return { version: 1, preferences: normalizePreferences(value.preferences), consent: value.consent }
}
async function readPreferences(directory) {
  let fd
  try {
    const path = join(directory, 'notifications.json'),
      before = await lstat(path)
    if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1 || before.size > 4096) return fresh()
    fd = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
    const info = await fd.stat()
    if (!info.isFile() || info.dev !== before.dev || info.ino !== before.ino || info.size !== before.size) return fresh()
    const bytes = Buffer.alloc(4097)
    let offset = 0
    while (offset < bytes.length) {
      const part = await fd.read(bytes, offset, bytes.length - offset, offset)
      if (!part.bytesRead) break
      offset += part.bytesRead
    }
    const after = await fd.stat()
    if (offset > 4096 || after.size !== info.size || after.mtimeMs !== info.mtimeMs || after.ctimeMs !== info.ctimeMs) return fresh()
    return record(JSON.parse(bytes.subarray(0, offset).toString('utf8'))) ?? fresh()
  } catch {
    return fresh()
  } finally {
    await fd?.close()
  }
}
async function writePreferences(directory, value) {
  const checked = record(value)
  if (!checked) throw new Error('invalid-notification-preferences')
  await mkdir(directory, { recursive: true, mode: 0o700 })
  const temporary = join(directory, '.notifications-' + randomUUID()),
    path = join(directory, 'notifications.json')
  let fd
  try {
    fd = await open(temporary, 'wx', 0o600)
    await fd.writeFile(JSON.stringify(checked) + '\n')
    await fd.sync()
    await fd.close()
    fd = undefined
    await rename(temporary, path)
    if (process.platform !== 'win32') {
      const parent = await open(directory, 'r')
      try {
        await parent.sync()
      } finally {
        await parent.close()
      }
    }
  } finally {
    await fd?.close()
    await rm(temporary, { force: true })
  }
}
const ATTENTION_LIMIT = 50
const TITLE_LIMIT = 80
const EXCERPT_LIMIT = 120
const RUNNING_LIMIT = 100_000
/** A session ID as the preload accepts it; anything else from a Host is not listed. */
const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/u
/**
 * Characters that change how a line reads without being seen: controls, format characters (bidi overrides), line and
 * paragraph separators, unassigned and private-use code points, and default-ignorable ones (variation selectors).
 */
const INVISIBLE = /[\p{C}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/gu
const stamp = value => {
  const at = Date.parse(value)
  return Number.isFinite(at) ? at : undefined
}
/** A title as other computers' rows show it: one visible line of at most `limit` code points. */
function attentionTitle(value, limit = TITLE_LIMIT) {
  return [...String(typeof value === 'string' ? value : '').replace(INVISIBLE, '')].slice(0, limit).join('').trim()
}
/** A sanitized one-line notification title (at most `limit` code points, appending `…` when truncated). */
function notificationTitle(value, limit = TITLE_LIMIT) {
  if (typeof value !== 'string') return ''
  const cleaned = value
    .replace(/[\r\n\t]+/gu, ' ')
    .replace(INVISIBLE, '')
    .replace(/\s{2,}/gu, ' ')
    .trim()
  if (!cleaned) return ''
  const chars = [...cleaned]
  if (chars.length <= limit) return cleaned
  return `${chars
    .slice(0, Math.max(1, limit - 1))
    .join('')
    .trimEnd()}…`
}
/** A sanitized one-line latest message excerpt for desktop banners (at most `limit` code points). */
function attentionExcerpt(value, limit = EXCERPT_LIMIT) {
  if (typeof value !== 'string') return ''
  const cleaned = value
    .replace(/[\r\n\t]+/gu, ' ')
    .replace(INVISIBLE, '')
    .replace(/\s{2,}/gu, ' ')
    .trim()
  if (!cleaned) return ''
  const chars = [...cleaned]
  if (chars.length <= limit) return cleaned
  return `${chars
    .slice(0, Math.max(1, limit - 1))
    .join('')
    .trimEnd()}…`
}
/**
 * What 需要你 lists, as items: sessions with a request or a question (`approval`, `question`), a request Latch did not
 * recognise and nothing since (`stuck`); a stop already asked for answers all of these.
 * Unread results and running work do not count. `count` is every such session, `items` the newest `limit` of them with
 * the title and when it began to wait, and `running` the sessions running without waiting on the person. Nothing else
 * of the snapshot is kept: no message, path, argument or project.
 */
function attentionOf(snapshot, { limit = ATTENTION_LIMIT, now = Date.now() } = {}) {
  // A Host's snapshot is data: entries that are not objects with a session ID of the accepted shape are left out.
  const listed = value => value !== null && typeof value === 'object' && !Array.isArray(value)
  const rawTasks = Array.isArray(snapshot?.tasks) ? snapshot.tasks : []
  const excludedIds = new Set()
  const roomIds = new Set()
  const stopped = new Set()
  /** @type {Map<string, any>} */
  const byId = new Map()
  /** @type {any[]} */
  const candidates = []
  for (const task of rawTasks) {
    if (!listed(task) || typeof task.id !== 'string') continue
    if (listed(task.reviewOf) || task.archived === true) {
      excludedIds.add(task.id)
      continue
    }
    if (listed(task.roomOf)) roomIds.add(task.id)
    if (!SESSION_ID.test(task.id)) continue
    candidates.push(task)
  }
  /** @type {any[]} */
  const tasks = []
  for (const task of candidates) {
    if (excludedIds.has(task.id)) continue
    tasks.push(task)
    byId.set(task.id, task)
    if ((task.status === 'running' || task.status === 'waiting-approval') && task.live?.activity === 'cancelling') {
      stopped.add(task.id)
    }
  }
  /** @type {Map<string, { kind: 'approval' | 'question' | 'stuck', since: number | undefined }>} */
  const waiting = new Map()
  const rawApprovals = Array.isArray(snapshot?.approvals) ? snapshot.approvals : []
  for (const approval of rawApprovals) {
    if (!listed(approval) || typeof approval.sessionId !== 'string') continue
    const sessionId = approval.sessionId
    if (!SESSION_ID.test(sessionId) || excludedIds.has(sessionId) || stopped.has(sessionId)) continue
    const at = stamp(approval.requestedAt)
    const before = waiting.get(sessionId)
    const since = before?.since === undefined ? at : at === undefined ? before.since : Math.min(before.since, at)
    waiting.set(sessionId, { kind: 'approval', since })
  }
  let running = 0
  for (const task of tasks) {
    const id = task.id
    if (stopped.has(id)) continue
    if (!waiting.has(id)) {
      const asked = stamp(task.live?.unrecognized?.at)
      const stuck = asked !== undefined && asked >= (stamp(task.live?.lastEventAt) ?? Infinity)
      // A question also holds a session at waiting-approval; a real request is in the approvals above.
      if (task.status === 'waiting-approval' && !(task.pendingQuestions > 0)) {
        waiting.set(id, { kind: 'approval', since: stamp(task.live?.lastEventAt) })
        continue
      }
      if ((task.status === 'running' || task.status === 'waiting-approval') && task.pendingQuestions > 0) {
        waiting.set(id, { kind: 'question', since: stamp(task.live?.lastEventAt) })
        continue
      }
      if (task.status === 'running' && stuck && !roomIds.has(id)) {
        waiting.set(id, { kind: 'stuck', since: asked })
        continue
      }
      if (task.status === 'running' && !roomIds.has(id)) running += 1
    }
  }
  const count = waiting.size
  if (limit <= 0 || count === 0) return { count, items: [], running: Math.min(running, RUNNING_LIMIT) }
  const ranked = []
  for (const [taskId, item] of waiting) {
    const task = byId.get(taskId)
    const sinceMs = item.since ?? stamp(task?.updatedAt) ?? now
    ranked.push({ taskId, task, kind: item.kind, sinceMs })
  }
  ranked.sort((a, b) => b.sinceMs - a.sinceMs)
  const items = []
  const take = Math.min(ranked.length, limit)
  const ROOM_MEMBERSHIP_ID = /^(?:rm_[A-Za-z0-9_-]{22}|remote:dev_[A-Za-z0-9_-]{22}:rm_[A-Za-z0-9_-]{22})$/u
  for (let i = 0; i < take; i += 1) {
    const entry = ranked[i]
    const rawRoomId = listed(entry.task?.roomOf) && typeof entry.task.roomOf.roomId === 'string' ? entry.task.roomOf.roomId : undefined
    items.push({
      taskId: entry.taskId,
      title: attentionTitle(entry.task?.title),
      kind: entry.kind,
      since: new Date(entry.sinceMs).toISOString(),
      ...(roomIds.has(entry.taskId)
        ? {
            room: true,
            ...(rawRoomId && ROOM_MEMBERSHIP_ID.test(rawRoomId) ? { roomId: rawRoomId } : {}),
          }
        : {}),
    })
  }
  return { count, items, running: Math.min(running, RUNNING_LIMIT) }
}
/** How many of another computer's sessions this Mac's unified list holds. */
const SESSION_LIMIT = 60
const PROJECT_ID = /^[A-Za-z0-9_-]{1,64}$/u
/** The name of a Harness's icon; the page draws the neutral one for a name it does not have. */
const HARNESS_MARK = /^[a-z][a-z-]{0,31}$/u
/**
 * Another computer's Code sessions for this Mac's unified list: not archived, not 我的 Agent's, newest first, at most
 * `limit`. Each keeps its ID, title, one status word, when it changed and its saved project's ID and name; nothing else
 * of the snapshot (no message, folder, path, argument or model) is kept.
 */
function sessionsOf(snapshot, { limit = SESSION_LIMIT } = {}) {
  const listed = value => value !== null && typeof value === 'object' && !Array.isArray(value)
  const projects = new Map()
  for (const project of Array.isArray(snapshot?.catalog?.workspaces) ? snapshot.catalog.workspaces : [])
    if (listed(project) && typeof project.id === 'string' && PROJECT_ID.test(project.id) && project.id !== 'default') {
      const name = attentionTitle(project.name)
      if (name) projects.set(project.id, name)
    }
  const ranked = []
  for (const task of Array.isArray(snapshot?.tasks) ? snapshot.tasks : []) {
    if (!listed(task) || typeof task.id !== 'string' || !SESSION_ID.test(task.id)) continue
    if (
      task.archived === true
      || task.agent
      || task.generalChat === true
      || listed(task.projectCoordinatorOf)
      || listed(task.reviewOf)
      || listed(task.roomOf)
    )
      continue
    const updated = stamp(task.updatedAt)
    if (updated === undefined) continue
    ranked.push({ task, updated })
  }
  ranked.sort((a, b) => b.updated - a.updated)
  const items = []
  const take = Math.min(ranked.length, limit)
  for (let i = 0; i < take; i += 1) {
    const { task, updated } = ranked[i]
    const status =
      task.status === 'waiting-approval' || task.pendingQuestions > 0
        ? 'waiting'
        : task.status === 'running'
          ? 'running'
          : task.status === 'failed'
            ? 'failed'
            : 'idle'
    const projectName = typeof task.workspaceId === 'string' ? projects.get(task.workspaceId) : undefined
    const boardGroup =
      listed(task.board) && ['attention', 'running', 'deliver', 'done'].includes(task.board.group) ? task.board.group : undefined
    items.push({
      taskId: task.id,
      title: attentionTitle(task.title),
      status,
      ...(boardGroup ? { boardGroup } : {}),
      ...(typeof task.mark === 'string' && HARNESS_MARK.test(task.mark) ? { mark: task.mark } : {}),
      updatedAt: new Date(updated).toISOString(),
      ...(projectName ? { project: { id: task.workspaceId, name: projectName } } : {}),
    })
  }
  return items
}
/** The per-Agent switch each kind of notification answers to (CustomAgent.notifications). */
const AGENT_SETTING = Object.freeze({ completion: 'completed', failure: 'failed', approval: 'waiting', question: 'waiting' })
/**
 * Whether an Agent or schedule turned this kind of notification off, from the same authenticated snapshot: a session is
 * the Agent's when it is one of its topics, or a run of one of its schedules. Anything not shaped as expected leaves it on.
 */
function agentSilenced(snapshot) {
  const listed = value => value !== null && typeof value === 'object' && !Array.isArray(value)
  const settings = new Map()
  for (const agent of Array.isArray(snapshot?.customAgents) ? snapshot.customAgents : [])
    if (listed(agent) && typeof agent.id === 'string' && listed(agent.notifications)) settings.set(agent.id, agent.notifications)
  const owners = new Map()
  const scheduleNotify = new Map()
  for (const automation of Array.isArray(snapshot?.automations) ? snapshot.automations : [])
    if (listed(automation) && typeof automation.id === 'string') {
      if (typeof automation.customAgentId === 'string') owners.set(automation.id, automation.customAgentId)
      if (typeof automation.notify === 'boolean') scheduleNotify.set(automation.id, automation.notify)
    }
  return (task, kind) => {
    if (kind === 'completion' && typeof task.automationId === 'string' && scheduleNotify.get(task.automationId) === false) return true
    const own = listed(task.agent) && typeof task.agent.customAgentId === 'string' ? task.agent.customAgentId : undefined
    const owner = own ?? (typeof task.automationId === 'string' ? owners.get(task.automationId) : undefined)
    const setting = owner === undefined ? undefined : settings.get(owner)
    return setting !== undefined && setting[AGENT_SETTING[kind]] === false
  }
}
/** A name as two names are compared: NFKC, nothing invisible, case folded, so look-alikes count as one. */
function sameName(value) {
  return String(value).normalize('NFKC').replace(INVISIBLE, '').toLowerCase()
}
/** How many sessions `attentionOf` lists; the Dock also adds unhandled failed/unknown board attention items. */
function waitingCount(snapshot) {
  return attentionOf(snapshot, { limit: 0 }).count
}

/**
 * This Mac's part of what the Dock counts as 「需要你」 while no page is open to say it (`createNeedsYou`). Main adds the
 * other computers' part and the finished sessions nobody read (`createUnreadReady`).
 */
function dockBadgeCount(snapshot) {
  const live = attentionOf(snapshot, { limit: Number.POSITIVE_INFINITY })
  const seen = new Set(live.items.map(item => item.taskId))
  const silenced = agentSilenced(snapshot)
  let extra = 0
  for (const task of Array.isArray(snapshot?.tasks) ? snapshot.tasks : []) {
    if (!task || typeof task !== 'object' || typeof task.id !== 'string' || !SESSION_ID.test(task.id)) continue
    if (
      task.archived === true
      || Boolean(task.teamOf)
      || Boolean(task.reviewOf)
      || Boolean(task.roomOf)
      || Boolean(task.personal)
      || seen.has(task.id)
    )
      continue
    if (
      task.board?.group === 'attention'
      && (task.board.reason === 'failed' || task.board.reason === 'unknown')
      && !silenced(task, 'failure')
    ) {
      seen.add(task.id)
      extra += 1
    }
  }
  if (validFeed(snapshot?.notifications)) {
    const activeIds = new Set(snapshot.notifications.activeIds)
    const openedIds = new Set(
      snapshot.notifications.items
        .filter(item => item && typeof item === 'object' && item.opened === true && typeof item.eventId === 'string')
        .map(item => item.eventId),
    )
    for (const id of activeIds) {
      if (typeof id !== 'string' || openedIds.has(id)) continue
      if (id.startsWith('lim:room:') || id.startsWith('err:room:')) extra += 1
    }
  }
  return live.count + extra
}

/** A delegation followed on a work computer (`rwa:`, `rwd:`, `rwf:` from the Host) has no session here. */
const REMOTE_WORK_EVENT = /^rw[adf]:/u
const WORK_ITEM_ID = /^itm_[A-Za-z0-9_-]{22}$/u
const ROOM_ID = /^rm_[A-Za-z0-9_-]{22}$/u
const ROOM_MSG_ID = /^rmsg_[A-Za-z0-9_-]{16,32}$/u

/**
 * The 待办 a remote delegation's banner opens, as its row in the notification center does (`remoteWorkItemOf` in the
 * page's notificationCenter.ts); undefined for any other item. Main hands a page nothing but a well-formed item ID.
 */
function remoteWorkItemOf(item) {
  return typeof item.eventId === 'string'
    && REMOTE_WORK_EVENT.test(item.eventId)
    && !item.sessionId
    && typeof item.itemId === 'string'
    && WORK_ITEM_ID.test(item.itemId)
    ? item.itemId
    : undefined
}

function feedBody(item) {
  if (REMOTE_WORK_EVENT.test(item.eventId) && !item.sessionId)
    return item.kind === 'approval' ? COPY.remoteApproval : item.kind === 'failed' ? COPY.remoteFailed : COPY.remoteCompleted
  switch (item.kind) {
    case 'approval':
      return item.risk === 'elevated' ? COPY.approvalElevated : COPY.approval
    case 'plan-approval':
      return COPY.planApproval
    case 'question':
      return Number.isSafeInteger(item.questionCount) && item.questionCount > 1 ? COPY.questions(item.questionCount) : COPY.question
    case 'proposal-ready':
      return COPY.proposalReady
    case 'room-limit':
      return COPY.roomLimit
    case 'stuck':
      return COPY.stuck
    case 'room-mention':
      return COPY.roomMention
    case 'room-ready':
      return COPY.roomReady
    case 'team-ready':
      return COPY.teamReady
    case 'schedule-result':
      return COPY.scheduleResult
    case 'pr-feedback':
      return COPY.prFeedback
    case 'unknown-outcome':
      return Number.isSafeInteger(item.unknownCount) && item.unknownCount > 0
        ? COPY.unknownOutcomeCount(item.unknownCount)
        : COPY.unknownOutcome
    case 'failed':
      if (item.endReason === 'login-required') return COPY.loginRequired
      if (item.endReason === 'process-exited') return COPY.processExited
      if (item.endReason === 'turn-ended') return COPY.turnEnded
      if (item.endReason === 'host-stopped') return COPY.hostStopped
      return COPY.failure
    case 'schedule-paused':
      return COPY.schedulePaused
    default:
      return COPY.completion
  }
}

function feedStatusLabel(item) {
  switch (item.kind) {
    case 'approval':
      return item.risk === 'elevated' ? COPY.statusApprovalElevated : COPY.statusApproval
    case 'plan-approval':
      return COPY.statusPlanApproval
    case 'question':
      return Number.isSafeInteger(item.questionCount) && item.questionCount > 1
        ? COPY.statusQuestions(item.questionCount)
        : COPY.statusQuestion
    case 'proposal-ready':
      return COPY.statusProposalReady
    case 'room-limit':
      return COPY.statusRoomLimit
    case 'stuck':
      return COPY.statusStuck
    case 'room-mention':
      return COPY.statusRoomMention
    case 'room-ready':
      return COPY.statusRoomReady
    case 'team-ready':
      return COPY.statusTeamReady
    case 'schedule-result':
      return COPY.statusScheduleResult
    case 'pr-feedback':
      return COPY.statusPrFeedback
    case 'unknown-outcome':
      return Number.isSafeInteger(item.unknownCount) && item.unknownCount > 0
        ? COPY.statusUnknownOutcomeCount(item.unknownCount)
        : COPY.statusUnknownOutcome
    case 'failed':
      if (item.endReason === 'login-required') return COPY.statusLoginRequired
      if (item.endReason === 'process-exited') return COPY.statusProcessExited
      if (item.endReason === 'turn-ended') return COPY.statusTurnEnded
      if (item.endReason === 'host-stopped') return COPY.statusHostStopped
      return COPY.statusFailed
    case 'schedule-paused':
      return COPY.statusSchedulePaused
    default:
      return COPY.statusCompleted
  }
}

function validFeed(feed) {
  return (
    feed !== null
    && typeof feed === 'object'
    && Number.isSafeInteger(feed.sequence)
    && feed.sequence >= 0
    && Array.isArray(feed.activeIds)
    && Array.isArray(feed.items)
  )
}

/**
 * Only authenticated Host snapshots decide notification contents; the renderer never supplies text. This Mac's Host is
 * read by `poll` (driven immediately by SSE hints and backed by a periodic safety timer); another computer's snapshots
 * arrive through `observeRemote` (computers.cjs reads them), each compared with that computer's own previous one, under
 * the same preferences, with its name before the title.
 */
function createNotifications(options) {
  let polling = false,
    pollAgain = false,
    pollFailures = 0,
    closed = false,
    state = fresh(),
    writes = Promise.resolve()
  /** The local snapshot the badge, tray and notifications stand at, until something clears them. */
  let applied
  /** The previous snapshot of each legacy source: `local`, or a remote computer's hostId. */
  const previous = new Map()
  /** Per-source `HostNotificationsView` sequence watermark and Host `instanceId` when the Host supplies `snapshot.notifications`. */
  const watermarks = new Map()
  const instanceIds = new Map()
  /** Open OS notification handles by `${sourceKey}\0${eventId}`, retracted when the Host resolves or removes them or the session is opened. */
  const activeHandles = new Map()
  const last = new Map(),
    now = options.now ?? Date.now
  const LAST_MAX_ENTRIES = 128
  const LAST_TTL_MS = 10_000
  const recordLast = (key, ts) => {
    last.set(key, ts)
    if (last.size <= LAST_MAX_ENTRIES) return
    const cutoff = ts - LAST_TTL_MS
    for (const [entryKey, seenAt] of last) {
      if (seenAt < cutoff) last.delete(entryKey)
    }
  }
  const isSourceFocused = sourceKey => options.focused(sourceKey) === true
  const view = () => ({
    ...state.preferences,
    supported: options.supported(),
    consent: state.consent,
  })
  const change = make => {
    if (closed) return Promise.resolve(undefined)
    const pending = writes
      .catch(() => {})
      .then(async () => {
        const next = make(state)
        if (JSON.stringify(next) !== JSON.stringify(state)) {
          await options.save?.(next)
          state = next
          try {
            if (!closed) options.changed?.(view())
          } catch {
            /* A closed window cannot undo a durable preference. */
          }
        }
        return view()
      })
    writes = pending.then(
      () => {},
      () => {},
    )
    return pending
  }
  // Turns all event switches on at the first background event (decision, completion or failure) while consent is unasked.
  const ensureOptIn = async sourceKey => {
    if (!isSourceFocused(sourceKey) && options.supported() && state.consent === 'unasked') {
      await change(value =>
        value.consent === 'unasked'
          ? {
              ...value,
              preferences: { ...value.preferences, completion: true, failure: true, approval: true },
              consent: 'accepted',
            }
          : value,
      )
    }
  }
  const storeHandle = (sourceKey, eventId, handle, { sessionId, roomId, stateful, category }) => {
    if (!handle || typeof handle.close !== 'function') return
    const key = `${sourceKey}\u0000${eventId}`
    activeHandles.get(key)?.handle.close()
    activeHandles.set(key, { sessionId, roomId, stateful, category, handle })
    if (activeHandles.size > 256) {
      const first = activeHandles.keys().next().value
      if (first !== undefined) activeHandles.delete(first)
    }
  }
  const ACTIVE_TRACKED_READY = /^(?:rdy|prf|rwd):/u
  const retractMissing = (sourceKey, keepIds, executingIds, openedIds) => {
    const prefix = `${sourceKey}\u0000`
    for (const [key, entry] of activeHandles) {
      if (!key.startsWith(prefix)) continue
      const eventId = key.slice(prefix.length)
      if (openedIds?.has(eventId)) {
        activeHandles.delete(key)
        try {
          entry.handle.close()
        } catch {
          /* Closing an already-dismissed OS notification is a no-op. */
        }
        continue
      }
      const staleForExecuting =
        executingIds !== undefined
        && entry.sessionId !== undefined
        && executingIds.has(entry.sessionId)
        && entry.category !== 'decision'
        && !eventId.startsWith('aps:')
      if (staleForExecuting) {
        activeHandles.delete(key)
        try {
          entry.handle.close()
        } catch {
          /* Closing an already-dismissed OS notification is a no-op. */
        }
        continue
      }
      if (!entry.stateful && !ACTIVE_TRACKED_READY.test(eventId) && !eventId.startsWith('end:')) continue
      if (!keepIds.has(eventId)) {
        activeHandles.delete(key)
        try {
          entry.handle.close()
        } catch {
          /* Closing an already-dismissed OS notification is a no-op. */
        }
      }
    }
  }
  const retractEvent = (sourceKey, eventId) => {
    const key = `${sourceKey}\u0000${eventId}`
    const entry = activeHandles.get(key)
    if (!entry) return
    activeHandles.delete(key)
    try {
      entry.handle.close()
    } catch {
      /* Closing an already-dismissed OS notification is a no-op. */
    }
  }
  const retractSession = (sourceKey, sessionId) => {
    if (typeof sessionId !== 'string' || !SESSION_ID.test(sessionId)) return
    const prefix = `${sourceKey}\u0000`
    for (const [key, entry] of activeHandles) {
      if (!key.startsWith(prefix) || entry.sessionId !== sessionId) continue
      activeHandles.delete(key)
      try {
        entry.handle.close()
      } catch {
        /* Closing an already-dismissed OS notification is a no-op. */
      }
    }
  }
  const retractRoom = (sourceKey, roomId) => {
    if (typeof roomId !== 'string' || !ROOM_ID.test(roomId)) return
    const prefix = `${sourceKey}\u0000`
    for (const [key, entry] of activeHandles) {
      if (!key.startsWith(prefix) || entry.roomId !== roomId) continue
      activeHandles.delete(key)
      try {
        entry.handle.close()
      } catch {
        /* Closing an already-dismissed OS notification is a no-op. */
      }
    }
  }
  const actionTextFor = category =>
    category === 'decision' ? COPY.actionHandle : category === 'problem' ? COPY.actionInspect : COPY.actionView
  const showFormatted = (source, sessionTitle, body, sessionId, eventId, meta = {}) => {
    const named = meta.fixedTitle
      ? meta.fixedTitle
      : state.preferences.title
        ? notificationTitle(sessionTitle) || COPY.untitled
        : meta.statusTitle || COPY.statusCompleted
    const title = source.name ? `${source.name} · ${named}` : named
    const validSession = typeof sessionId === 'string' && SESSION_ID.test(sessionId) ? sessionId : undefined
    const validRoom = typeof meta.roomId === 'string' && ROOM_ID.test(meta.roomId) ? meta.roomId : undefined
    const validRoomMessage = typeof meta.roomMessageId === 'string' && ROOM_MSG_ID.test(meta.roomMessageId) ? meta.roomMessageId : undefined
    const validTarget = typeof meta.targetId === 'string' && SESSION_ID.test(meta.targetId) ? meta.targetId : undefined
    const workItem =
      !validSession && !validRoom && typeof meta.itemId === 'string' && WORK_ITEM_ID.test(meta.itemId) ? meta.itemId : undefined
    const payload = {
      title,
      body,
      ...(meta.category ? { actionText: actionTextFor(meta.category), closeText: COPY.dismissAction } : {}),
      ...(!state.preferences.sound ? { silent: true } : {}),
      onClick: () => {
        if (validRoom && source.openRoom && (!validSession || meta.category !== 'decision' || meta.kind === 'room-limit')) {
          const readEventId = meta.readId ?? eventId
          if (eventId) retractEvent(source.key, eventId)
          retractRoom(source.key, validRoom)
          source.openRoom(validRoom, validRoomMessage, readEventId)
        } else if (validSession) {
          retractSession(source.key, validSession)
          if (validTarget) source.open(validSession, validTarget)
          else source.open(validSession)
        } else if (workItem && source.openItem) {
          // A delegation on a work computer has no session here: 「去处理」 and 「查看」 open its 待办.
          if (eventId) retractEvent(source.key, eventId)
          source.openItem(workItem, meta.readId)
        }
      },
    }
    const handle = options.show(payload)
    if (meta.category === 'decision' || meta.category === 'problem') options.bounce?.()
    if (eventId)
      storeHandle(source.key, eventId, handle, {
        sessionId: validSession,
        roomId: validRoom,
        stateful: meta.stateful === true,
        category: meta.category,
      })
  }
  const notifyLegacy = (source, task, kind, silenced, eventId) => {
    if (silenced(task, kind)) return
    const setting = kind === 'failure' ? 'failure' : kind === 'question' ? 'approval' : kind
    const key = `${source.key}\u0000${task.id}`
    if (
      closed
      || isSourceFocused(source.key)
      || !options.supported()
      || !state.preferences[setting]
      || now() - (last.get(key) ?? -Infinity) < 10_000
    )
      return
    recordLast(key, now())
    const body = kind === 'approval' || kind === 'question' || kind === 'failure' ? COPY[kind] : COPY.completion
    const statusTitle =
      kind === 'approval'
        ? COPY.statusApproval
        : kind === 'question'
          ? COPY.statusQuestion
          : kind === 'failure'
            ? COPY.statusFailed
            : COPY.statusCompleted
    const stateful = kind === 'approval' || kind === 'question'
    const category = kind === 'failure' ? 'problem' : stateful ? 'decision' : 'ready'
    const targetId = kind === 'approval' && typeof eventId === 'string' && eventId.startsWith('apr:') ? eventId.slice(4) : undefined
    showFormatted(source, task.title, body, task.id, eventId, { stateful, category, statusTitle, targetId })
  }
  async function observeFeed(source, snapshot) {
    const feed = snapshot.notifications
    const activeIds = new Set()
    for (const id of feed.activeIds) {
      if (typeof id === 'string' && id.length > 0 && id.length <= 320) activeIds.add(id)
    }
    const rawTasks = Array.isArray(snapshot?.tasks) ? snapshot.tasks : []
    const reviewTaskIds = new Set()
    const roomTaskIds = new Set()
    const executingIds = new Set()
    for (const task of rawTasks) {
      if (!task || typeof task !== 'object' || typeof task.id !== 'string') continue
      if (task.reviewOf !== undefined && task.reviewOf !== null) reviewTaskIds.add(task.id)
      if (task.roomOf !== undefined && task.roomOf !== null) roomTaskIds.add(task.id)
      if (!task.archived && (task.status === 'running' || task.status === 'waiting-approval')) executingIds.add(task.id)
    }
    if (Array.isArray(snapshot?.teams)) {
      for (const team of snapshot.teams) {
        if (
          team
          && typeof team === 'object'
          && typeof team.leadSessionId === 'string'
          && (team.state === 'running' || team.state === 'returning')
        ) {
          executingIds.add(team.leadSessionId)
        }
      }
    }
    const openedIds = new Set()
    for (const item of feed.items) {
      if (item && typeof item === 'object' && item.opened === true && typeof item.eventId === 'string') {
        openedIds.add(item.eventId)
      }
    }
    retractMissing(source.key, activeIds, executingIds, openedIds)
    const nextInstanceId = typeof snapshot.instanceId === 'string' && snapshot.instanceId ? snapshot.instanceId : undefined
    const prevInstanceId = instanceIds.get(source.key)
    const instanceChanged = nextInstanceId !== undefined && prevInstanceId !== undefined && nextInstanceId !== prevInstanceId
    if (nextInstanceId !== undefined) instanceIds.set(source.key, nextInstanceId)
    const prevWatermark = watermarks.get(source.key)
    if (prevWatermark === undefined || instanceChanged || feed.sequence < prevWatermark) {
      watermarks.set(source.key, feed.sequence)
      return
    }
    watermarks.set(source.key, Math.max(prevWatermark, feed.sequence))
    const eligible = []
    for (const item of feed.items) {
      if (
        !item
        || typeof item !== 'object'
        || !Number.isSafeInteger(item.seq)
        || item.seq <= prevWatermark
        || typeof item.eventId !== 'string'
        || !FEED_KINDS.has(item.kind)
        || !FEED_CATEGORIES.has(item.category)
      )
        continue
      if (item.opened === true) continue
      const validRoomId = typeof item.roomId === 'string' && ROOM_ID.test(item.roomId) ? item.roomId : undefined
      if (typeof item.sessionId === 'string') {
        if (reviewTaskIds.has(item.sessionId)) continue
        if (!validRoomId && roomTaskIds.has(item.sessionId) && (item.category !== 'decision' || item.kind === 'stuck')) continue
      }
      const stateful = STATEFUL_FEED_KINDS.has(item.kind)
      const activeTracked = stateful || ACTIVE_TRACKED_READY.test(item.eventId)
      if (!item.active && activeTracked) continue
      if (
        item.category !== 'decision'
        && item.kind !== 'schedule-paused'
        && typeof item.sessionId === 'string'
        && executingIds.has(item.sessionId)
      )
        continue
      await ensureOptIn(source.key)
      const setting = item.category === 'decision' ? 'approval' : item.category === 'problem' ? 'failure' : 'completion'
      const preferenceEnabled =
        item.kind === 'room-mention'
          ? Boolean(state.preferences.completion || state.preferences.approval)
          : Boolean(state.preferences[setting])
      const burstTarget = validRoomId ?? item.sessionId ?? item.eventId
      const burstScope = item.kind === 'room-mention' ? item.eventId : item.category
      const burstKey = `${source.key}\u0000${burstTarget}\u0000${burstScope}`
      if (
        closed
        || isSourceFocused(source.key)
        || !options.supported()
        || !preferenceEnabled
        || now() - (last.get(burstKey) ?? -Infinity) < BURST_WINDOW_MS
      )
        continue
      eligible.push({ item, stateful, burstKey })
    }
    if (eligible.length === 0) return
    if (eligible.length > 2) {
      let decisions = 0
      let problems = 0
      let ready = 0
      const rank = category => (category === 'decision' ? 3 : category === 'problem' ? 2 : 1)
      let primary = eligible[0]
      for (const entry of eligible) {
        recordLast(entry.burstKey, now())
        if (entry.item.category === 'decision') decisions += 1
        else if (entry.item.category === 'problem') problems += 1
        else ready += 1
        if (rank(entry.item.category) > rank(primary.item.category)) primary = entry
      }
      const parts = []
      if (decisions > 0) parts.push(COPY.batchDecisions(decisions))
      if (problems > 0) parts.push(COPY.batchProblems(problems))
      if (ready > 0) parts.push(COPY.batchReady(ready))
      const top = primary.item
      const targetId = top.kind === 'approval' || top.kind === 'plan-approval' ? top.targetId : undefined
      const topRoomId = typeof top.roomId === 'string' && ROOM_ID.test(top.roomId) ? top.roomId : undefined
      const topRoomMessageId = topRoomId && typeof top.targetId === 'string' && ROOM_MSG_ID.test(top.targetId) ? top.targetId : undefined
      const batchItem = remoteWorkItemOf(top)
      showFormatted(source, undefined, COPY.batchSummary(parts), top.sessionId, `batch:${source.key}:${feed.sequence}`, {
        fixedTitle: COPY.batchTitle,
        stateful: false,
        category: top.category,
        kind: top.kind,
        targetId,
        ...(topRoomId ? { roomId: topRoomId, readId: top.eventId, ...(topRoomMessageId ? { roomMessageId: topRoomMessageId } : {}) } : {}),
        ...(batchItem ? { itemId: batchItem, readId: top.eventId } : {}),
      })
      return
    }
    for (const { item, stateful, burstKey } of eligible) {
      recordLast(burstKey, now())
      const targetId = item.kind === 'approval' || item.kind === 'plan-approval' ? item.targetId : undefined
      const validRoomId = typeof item.roomId === 'string' && ROOM_ID.test(item.roomId) ? item.roomId : undefined
      const roomMessageId = validRoomId && typeof item.targetId === 'string' && ROOM_MSG_ID.test(item.targetId) ? item.targetId : undefined
      const workItem = remoteWorkItemOf(item)
      const isRemoteDelegation = REMOTE_WORK_EVENT.test(item.eventId) && !item.sessionId && !validRoomId
      const statusTitle = feedStatusLabel(item)
      // Show the sanitized latest reply / question excerpt as the banner body ONLY when session titles/previews are
      // explicitly enabled (`title: true`). Prefix problem items so failures are never mistaken for completions.
      const rawExcerpt = state.preferences.title && !isRemoteDelegation ? attentionExcerpt(item.excerpt) : ''
      const speaker =
        rawExcerpt && validRoomId && (item.kind === 'room-mention' || item.kind === 'room-ready') ? attentionTitle(item.agentName, 40) : ''
      const excerpt = speaker ? attentionExcerpt(COPY.speakerExcerpt(speaker, rawExcerpt)) : rawExcerpt
      const body = excerpt
        ? item.category === 'problem'
          ? attentionExcerpt(COPY.problemExcerpt(statusTitle, excerpt))
          : excerpt
        : feedBody(item)
      showFormatted(source, item.sessionTitle, body, item.sessionId, item.eventId, {
        stateful,
        category: item.category,
        kind: item.kind,
        statusTitle,
        targetId,
        ...(validRoomId ? { roomId: validRoomId, ...(roomMessageId ? { roomMessageId } : {}) } : {}),
        ...(workItem ? { itemId: workItem, readId: item.eventId } : {}),
      })
    }
  }
  /** Compares a source's snapshot with its previous one; the first only sets the baseline. */
  async function observe(source, snapshot) {
    if (validFeed(snapshot.notifications)) {
      await observeFeed(source, snapshot)
      return
    }
    const isDetachedRemoteRoom = task => typeof task?.roomOf?.roomId === 'string' && task.roomOf.roomId.startsWith('remote:')
    const visibleTasks = snapshot.tasks.filter(task => !task.reviewOf && !isDetachedRemoteRoom(task))
    const visibleIds = new Set(visibleTasks.map(task => task.id))
    const visibleApprovals = snapshot.approvals.filter(approval => visibleIds.has(approval.sessionId))
    const current = new Map(visibleTasks.map(task => [task.id, { ...task }]))
    const before = previous.get(source.key)
    const silenced = agentSilenced(snapshot)
    const keepLegacyIds = new Set()
    for (const approval of visibleApprovals) if (typeof approval.id === 'string') keepLegacyIds.add(`apr:${approval.id}`)
    for (const task of visibleTasks) {
      if ((Number.isSafeInteger(task.pendingQuestions) ? task.pendingQuestions : 0) > 0) keepLegacyIds.add(`qst:${task.id}`)
      if (task.status === 'idle' || task.status === 'failed') keepLegacyIds.add(`end:${task.id}`)
    }
    retractMissing(source.key, keepLegacyIds)
    if (before) {
      for (const task of visibleTasks) {
        if (task.roomOf) continue
        const earlier = before.tasks.get(task.id)
        if (!earlier || !['running', 'waiting-approval'].includes(earlier.status)) continue
        const outcome =
          task.status === 'failed' || (task.status === 'idle' && task.runOutcome === 'failed')
            ? 'failure'
            : task.status === 'idle' && (task.runOutcome === undefined || task.runOutcome === 'completed')
              ? 'completion'
              : undefined
        if (!outcome || silenced(task, outcome)) continue
        await ensureOptIn(source.key)
        notifyLegacy(source, task, outcome, silenced, `end:${task.id}`)
      }
      for (const approval of visibleApprovals)
        if (!before.approvals.has(approval.id)) {
          const task = current.get(approval.sessionId)
          if (task && !silenced(task, 'approval')) {
            await ensureOptIn(source.key)
            notifyLegacy(source, task, 'approval', silenced, typeof approval.id === 'string' ? `apr:${approval.id}` : undefined)
          }
        }
      // A new question from the agent waits for the person as a request does; the list says only how many there are.
      for (const task of visibleTasks) {
        const asked = Number.isSafeInteger(task.pendingQuestions) ? task.pendingQuestions : 0
        const earlier = before.tasks.get(task.id)?.pendingQuestions
        if (asked > (Number.isSafeInteger(earlier) ? earlier : 0) && !silenced(task, 'question')) {
          await ensureOptIn(source.key)
          notifyLegacy(source, task, 'question', silenced, `qst:${task.id}`)
        }
      }
    }
    previous.set(source.key, { tasks: current, approvals: new Set(visibleApprovals.map(item => item.id)) })
    const prefix = `${source.key}\u0000`
    for (const key of last.keys()) {
      if (!key.startsWith(prefix)) continue
      const rest = key.slice(prefix.length)
      const sessionId = rest.split('\u0000')[0]
      if (!current.has(sessionId)) last.delete(key)
    }
  }
  const valid = snapshot =>
    snapshot
    && Array.isArray(snapshot.tasks)
    && Array.isArray(snapshot.approvals)
    && snapshot.tasks.every(task => task !== null && typeof task === 'object' && typeof task.id === 'string')
    && snapshot.approvals.every(item => item !== null && typeof item === 'object')
  return {
    configure(value) {
      const next = record(value)
      if (!next) return false
      state = next
      return true
    },
    view,
    set(value) {
      if (!validPreferences(value)) return Promise.resolve(undefined)
      return change(current => {
        const preferences = {
          completion: value.completion,
          failure: Object.hasOwn(value, 'failure') ? value.failure : value.completion,
          approval: value.approval,
          title: value.title,
          sound: Object.hasOwn(value, 'sound') ? value.sound : current.preferences.sound,
        }
        return {
          ...current,
          preferences,
          consent: 'accepted',
        }
      })
    },
    /**
     * 「发送测试通知」: one notification with fixed words, whatever the switches say, so the system's own prompt and
     * banner show while the person is here. True only says it was handed to the system; Latch cannot read whether
     * macOS shows it.
     */
    test() {
      if (closed || !options.supported()) return false
      return (
        options.show({ title: 'Latch', body: COPY.test, ...(!state.preferences.sound ? { silent: true } : {}), onClick: () => {} })
        !== undefined
      )
    },
    retractSession,
    retractRoom,
    noteResume() {
      last.clear()
    },
    clearLocal() {
      pollFailures = 0
      applied = undefined
      if (closed) return
      options.badge?.(0)
      options.onLocalOffline?.()
    },
    async poll() {
      if (closed) return
      if (polling) {
        pollAgain = true
        return
      }
      polling = true
      try {
        do {
          pollAgain = false
          const snapshot = await options.snapshot()
          if (closed) break
          // The tray words its rows as it is given them, so another language applies the same snapshot again.
          if (applied && snapshot === applied.snapshot && unchanged.has(snapshot) && applied.locale === currentLocale()) {
            pollFailures = 0
            continue
          }
          applied = undefined
          if (!valid(snapshot)) {
            pollFailures += 1
            if (pollFailures >= 2) {
              options.badge?.(0)
              options.onLocalOffline?.()
            }
            break
          }
          pollFailures = 0
          const localSource = {
            key: 'local',
            open: (id, targetId) => (targetId ? options.open(id, targetId) : options.open(id)),
            ...(options.openRoom ? { openRoom: (roomId, messageId, eventId) => options.openRoom(roomId, messageId, eventId) } : {}),
            ...(options.openItem ? { openItem: (itemId, eventId) => options.openItem(itemId, eventId) } : {}),
          }
          // Set before anything waits, so a `clearLocal` meanwhile is not undone.
          applied = { snapshot, locale: currentLocale() }
          options.badge?.(dockBadgeCount(snapshot))
          options.onSnapshot?.(localSource, snapshot)
          await observe(localSource, snapshot)
        } while (pollAgain && !closed)
      } catch {
        /* A disconnected Host or failed preference write cannot authorize a new notification. */
        applied = undefined
        pollFailures += 1
        if (!closed && pollFailures >= 2) {
          options.badge?.(0)
          options.onLocalOffline?.()
        }
      } finally {
        polling = false
      }
    },
    /**
     * Another computer's authenticated snapshot, read by main (computers.cjs). `name` is how the list names it; a click
     * opens that computer's window on the session.
     */
    async observeRemote(hostId, name, snapshot) {
      if (closed || typeof hostId !== 'string' || !valid(snapshot)) return
      try {
        const shown = attentionTitle(name) || COPY.otherComputer
        const remoteSource = {
          key: `h-${hostId}`,
          hostId,
          name: shown,
          open: id => options.openRemote?.(hostId, id),
          ...(options.openRemoteRoom ? { openRoom: roomId => options.openRemoteRoom(hostId, roomId) } : {}),
        }
        options.onSnapshot?.(remoteSource, snapshot)
        await observe(remoteSource, snapshot)
      } catch {
        /* A failed preference write cannot authorize a new notification. */
      }
    },
    /** A removed computer: its baseline goes, so adding it again starts from a fresh one. */
    forgetRemote(hostId) {
      const key = `h-${hostId}`
      previous.delete(key)
      watermarks.delete(key)
      instanceIds.delete(key)
      for (const [id, entry] of activeHandles) {
        if (!id.startsWith(`${key}\u0000`)) continue
        activeHandles.delete(id)
        try {
          entry.handle.close()
        } catch {
          /* Ignore already-closed OS notification handles. */
        }
      }
      for (const id of last.keys()) if (id.startsWith(`${key}\u0000`)) last.delete(id)
    },
    async close() {
      closed = true
      for (const entry of activeHandles.values()) {
        try {
          entry.handle.close()
        } catch {
          /* Ignore already-closed OS notification handles. */
        }
      }
      activeHandles.clear()
      last.clear()
      previous.clear()
      watermarks.clear()
      instanceIds.clear()
      await writes
    },
  }
}

/** Snapshots a Host confirmed with a 304: `poll` need not derive anything from one it already applied. */
const unchanged = new WeakSet()

/**
 * One Host's attention snapshot, read conditionally on the last full answer: a 304 answers with that same object, added
 * to `unchanged`. Any other outcome, or a 304 of another Host instance, forgets the answer first.
 * `request` takes the headers to add; every Host needs a reader of its own.
 */
function createAttentionReader(request) {
  /** @type {{ etag: string, snapshot: any } | undefined} */
  let held
  return async function read() {
    const asked = held
    held = undefined
    const { status, headers, json } = await request(asked ? { 'if-none-match': asked.etag } : {})
    if (status === 304 && asked) {
      if (headers.get('x-latch-instance') !== asked.snapshot.instanceId) return read()
      held = asked
      unchanged.add(asked.snapshot)
      return asked.snapshot
    }
    if (status !== 200) return undefined
    const etag = headers.get('etag')
    if (etag && json) held = { etag, snapshot: json }
    return json
  }
}

/**
 * Subscribes to a Host's `/link/api/events` stream so `notifications.poll()` runs within ~40ms of any session change
 * instead of waiting for the safety timer. Reconnects with bounded backoff and a stall watchdog until `close()`.
 */
function watchNotificationEvents({ openStream, onSignal, initialDelayMs = 1_000, maxDelayMs = 15_000, stallMs = 45_000 }) {
  let closed = false,
    open = false,
    immediateRetry = false,
    attempt = 0
  /** @type {AbortController | null} */
  let activeAbort = null
  /** @type {ReadableStreamDefaultReader<Uint8Array> | null} */
  let activeReader = null
  /** @type {ReturnType<typeof setTimeout> | null} */
  let retryTimer = null
  /** @type {(() => void) | null} */
  let wake = null
  /** Leading + trailing burst coalescer so streaming events do not storm /snapshot polls. */
  let lastSignalAt = -Infinity
  /** @type {ReturnType<typeof setTimeout> | null} */
  let signalTimer = null
  const emitSignal = () => {
    if (closed) return
    const elapsed = Date.now() - lastSignalAt
    if (elapsed >= 250) {
      if (signalTimer) {
        clearTimeout(signalTimer)
        signalTimer = null
      }
      lastSignalAt = Date.now()
      onSignal()
      return
    }
    if (!signalTimer) {
      signalTimer = setTimeout(() => {
        signalTimer = null
        if (closed) return
        lastSignalAt = Date.now()
        onSignal()
      }, 250 - elapsed)
      signalTimer.unref?.()
    }
  }

  /** @param {number} ms */
  const wait = ms =>
    new Promise(resolve => {
      const done = () => {
        if (retryTimer) clearTimeout(retryTimer)
        retryTimer = null
        wake = null
        resolve(undefined)
      }
      wake = done
      const timer = setTimeout(done, ms)
      timer.unref?.()
      retryTimer = timer
    })

  void (async () => {
    while (!closed) {
      const controller = new AbortController()
      activeAbort = controller
      /** @type {ReadableStreamDefaultReader<Uint8Array> | null} */
      let reader = null
      /** @type {ReturnType<typeof setTimeout> | null} */
      let stallTimer = null
      const armStall = () => {
        if (stallTimer) clearTimeout(stallTimer)
        if (stallMs <= 0) return
        stallTimer = setTimeout(() => {
          controller.abort()
          void reader?.cancel().catch(() => {})
        }, stallMs)
        stallTimer.unref?.()
      }
      try {
        // Arm stall watchdog before awaiting headers so a hung connect cannot stall forever.
        armStall()
        const response = await openStream(controller.signal)
        if (!closed && response?.ok && response.body) {
          open = true
          attempt = 0
          const currentReader = response.body.getReader()
          reader = currentReader
          activeReader = currentReader
          const decoder = new TextDecoder()
          let buffer = '',
            eventName = ''
          armStall()
          while (!closed && !controller.signal.aborted) {
            const { value, done } = await currentReader.read()
            if (done) break
            armStall()
            buffer += decoder.decode(value, { stream: true })
            let pos = 0
            let newline
            while ((newline = buffer.indexOf('\n', pos)) !== -1) {
              const rawLine = buffer.slice(pos, newline)
              pos = newline + 1
              const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine
              if (line === '') {
                if (eventName === 'refresh' || eventName === 'tasks-invalidated') emitSignal()
                eventName = ''
              } else if (line.startsWith('event:')) {
                eventName = line.slice(6).trim()
              }
            }
            if (pos > 0) buffer = buffer.slice(pos)
            else if (buffer.length > 256 * 1024) buffer = ''
          }
        } else {
          void response?.body?.cancel().catch(() => {})
        }
      } catch {
        /* Reconnect after backoff while the desktop app stays open. */
      } finally {
        open = false
        if (stallTimer) clearTimeout(stallTimer)
        controller.abort()
        void reader?.cancel().catch(() => {})
        if (activeReader === reader) activeReader = null
        if (activeAbort === controller) activeAbort = null
      }
      if (closed) break
      if (immediateRetry) {
        immediateRetry = false
        continue
      }
      const delay = Math.min(maxDelayMs, initialDelayMs * 2 ** Math.min(attempt++, 6))
      await wait(delay)
    }
  })()

  return {
    get open() {
      return open
    },
    reconnect() {
      if (closed) return
      attempt = 0
      if (wake) {
        wake()
        return
      }
      if (activeAbort) {
        immediateRetry = true
        activeAbort.abort()
        void activeReader?.cancel().catch(() => {})
      }
    },
    close() {
      closed = true
      if (signalTimer) {
        clearTimeout(signalTimer)
        signalTimer = null
      }
      if (wake) wake()
      else if (retryTimer) clearTimeout(retryTimer)
      retryTimer = null
      activeAbort?.abort()
      void activeReader?.cancel().catch(() => {})
    },
  }
}

const UNREAD_LIMIT = 500
const EVENT_ID_LIMIT = 320
/** Finished work the Host withdraws by itself once the session goes on, so main can tell when it stops counting. */
const TRACKED_READY = /^(?:rdy|prf|rwd):/u

/**
 * The finished items a page says nobody read on it: event IDs of the Host's own shape and nothing else.
 * @param {unknown} value
 * @returns {string[] | undefined}
 */
function unreadIds(value) {
  if (!Array.isArray(value)) return undefined
  const ids = new Set()
  for (const id of value.slice(0, UNREAD_LIMIT)) if (typeof id === 'string' && id.length > 0 && id.length <= EVENT_ID_LIMIT) ids.add(id)
  return [...ids]
}

/** @param {any} snapshot */
function activeReadyIds(snapshot) {
  const feed = snapshot?.notifications
  if (!validFeed(feed)) return []
  const openedIds = new Set(
    feed.items
      .filter(item => item && typeof item === 'object' && item.opened === true && typeof item.eventId === 'string')
      .map(item => item.eventId),
  )
  return feed.activeIds.filter(id => typeof id === 'string' && id.length <= EVENT_ID_LIMIT && TRACKED_READY.test(id) && !openedIds.has(id))
}

/**
 * Finished sessions nobody has read on this Mac, for the Dock and the menu bar. Read marks live in the page, so an open
 * page says which ones are unread, and which of them (`listed`) its 「需要你」 list already holds: those stand in that
 * number (`createNeedsYou`), not in this one too. With no page (the window closed, or Latch opened at login) whatever
 * finishes from then on is unread, and an item stops counting when the Host withdraws it. What had already finished
 * before the first snapshot is not counted: nothing here says whether it was read.
 */
function createUnreadReady() {
  let paged = false
  let seeded = false
  let offline = false
  /** @type {Set<string>} */
  let active = new Set()
  /** @type {Set<string>} */
  let unread = new Set()
  /** @type {Set<string>} */
  let held = new Set()
  return {
    /** @param {string[]} ids @param {string[]} [listed] */
    report(ids, listed = []) {
      paged = true
      unread = new Set(ids)
      held = new Set(listed.filter(id => unread.has(id)))
    },
    leave() {
      paged = false
    },
    /** @param {string[]} ids The finished items active in this Mac's Host snapshot. */
    observe(ids) {
      const next = new Set(ids)
      if (!paged) {
        if (seeded) for (const id of next) if (!active.has(id)) unread.add(id)
        for (const id of unread) if (!next.has(id)) unread.delete(id)
      }
      active = next
      seeded = true
      offline = false
    },
    /** A stopped or unreachable Host leaves no number behind. */
    offline() {
      offline = true
    },
    count() {
      if (offline) return 0
      if (paged) return unread.size - held.size
      let count = 0
      for (const id of unread) if (active.has(id)) count += 1
      return count
    },
  }
}

const NEEDS_LIMIT = 9999
/** @param {unknown} value */
const needsAmount = value =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? Math.min(value, NEEDS_LIMIT) : undefined

/**
 * How many things 「需要你」 lists, for the Dock and the menu bar. An open page has the whole list and says how many of it
 * are this Mac's and how many other computers'; the Dock then shows the number the page does. With no page main falls
 * back to what it counts itself from the snapshots it reads (`own`), and a Host that does not answer leaves no number.
 */
function createNeedsYou() {
  /** @type {{ here: number, elsewhere: number } | undefined} */
  let reported
  let offline = false
  return {
    /** @param {number} here @param {number} elsewhere */
    report(here, elsewhere) {
      reported = { here, elsewhere }
    },
    leave() {
      reported = undefined
    },
    /** @param {boolean} value Whether this Mac's own Host is out of reach. */
    setOffline(value) {
      offline = value
    },
    /** The page's number; undefined while no page says one. */
    reported() {
      return reported && (offline ? 0 : reported.here) + reported.elsewhere
    },
    /** @param {number} own What main counts by itself. */
    count(own) {
      return this.reported() ?? own
    },
  }
}

/**
 * The one page whose numbers the Dock and the menu bar show (`createUnreadReady`, `createNeedsYou`). They are only good
 * while its signed-in workbench stands, so they go when that page says it left, when another document takes its place
 * (`did-navigate` is the main frame's alone, and comes only once the page before is gone), or when its process or its
 * window ends. The next report follows the page again.
 * @param {() => void} left
 */
function createReportingPage(left) {
  /** @type {Electron.WebContents | undefined} */
  let page
  let release = () => {}
  const leave = (/** @type {Electron.WebContents} */ sender) => {
    if (page !== sender) return
    page = undefined
    release()
    left()
  }
  return {
    /** @param {Electron.WebContents} sender */
    follow(sender) {
      if (page === sender) return
      release()
      page = sender
      const gone = () => leave(sender)
      sender.on('did-navigate', gone)
      sender.on('render-process-gone', gone)
      sender.once('destroyed', gone)
      release = () => {
        sender.removeListener('did-navigate', gone)
        sender.removeListener('render-process-gone', gone)
        sender.removeListener('destroyed', gone)
      }
    },
    leave,
  }
}

/**
 * No notification IPC accepts text, paths, arbitrary IDs or a secondary-frame sender. The test notification and the
 * system settings page also need a real press on the page a moment before (`gesture` takes it), and take no input.
 */
function handleNotificationRequests({
  ipcMain,
  trusted,
  controller,
  gesture = /** @type {(event: Electron.IpcMainInvokeEvent) => boolean} */ (() => false),
  openSettings = /** @type {(() => Promise<boolean>) | undefined} */ (undefined),
  onUnread = /** @type {((sender: Electron.WebContents, ids: string[], listed: string[]) => void) | undefined} */ (undefined),
  onNeedsYou = /** @type {((sender: Electron.WebContents, here: number, elsewhere: number) => void) | undefined} */ (undefined),
  onLeave = /** @type {((sender: Electron.WebContents) => void) | undefined} */ (undefined),
}) {
  // Which finished items are unread on this Mac's page, for the Dock and the menu bar: only the page knows what was
  // read here. Event IDs and nothing else.
  if (onUnread)
    ipcMain.on('latch:notifications:unread', (event, value, listed) => {
      const ids = unreadIds(value)
      if (ids && trusted(event)) onUnread(event.sender, ids, unreadIds(listed) ?? [])
    })
  // How many things 「需要你」 lists on this Mac's page: two numbers and nothing else.
  if (onNeedsYou)
    ipcMain.on('latch:notifications:needs-you', (event, value) => {
      const here = needsAmount(value?.here)
      const elsewhere = needsAmount(value?.elsewhere)
      if (here !== undefined && elsewhere !== undefined && trusted(event)) onNeedsYou(event.sender, here, elsewhere)
    })
  // That page's signed-in workbench is gone (signed out, revoked, locked): neither number is said any more.
  if (onLeave)
    ipcMain.on('latch:notifications:leave', event => {
      if (trusted(event)) onLeave(event.sender)
    })
  ipcMain.handle('latch:notifications:get', event => (trusted(event) ? controller.view() : undefined))
  ipcMain.handle('latch:notifications:set', (event, input) => (trusted(event) ? controller.set(input) : undefined))
  ipcMain.handle('latch:notifications:test', event => trusted(event) && gesture(event) === true && controller.test() === true)
  ipcMain.handle('latch:notifications:open-settings', async event => {
    if (!openSettings || !trusted(event) || gesture(event) !== true) return false
    return (await openSettings()) === true
  })
}
module.exports = {
  createNotifications,
  createAttentionReader,
  watchNotificationEvents,
  readPreferences,
  writePreferences,
  validPreferences,
  handleNotificationRequests,
  attentionOf,
  sessionsOf,
  SESSION_LIMIT,
  agentSilenced,
  attentionTitle,
  sameName,
  waitingCount,
  dockBadgeCount,
  activeReadyIds,
  createUnreadReady,
  createNeedsYou,
  createReportingPage,
  ATTENTION_LIMIT,
}
