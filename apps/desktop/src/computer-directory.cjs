'use strict'

const { attentionTitle, sessionsOf, SESSION_LIMIT, watchNotificationEvents } = require('./notifications.cjs')

const PROJECT = /^[A-Za-z0-9_-]{1,64}$/u
const AGENT = /^(?:general|agt_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/u
const ROOM = /^rm_[A-Za-z0-9_-]{22}$/u
const SCHEDULE_ID = /^[A-Za-z0-9_-]{1,80}$/u
const TIMEZONE = /^[A-Za-z0-9_/+.-]{1,64}$/u
const STATUSES = new Set(['waiting', 'running', 'idle', 'failed'])
const SCHEDULE_STATES = new Set(['off', 'ready', 'running', 'paused'])
const SCHEDULE_RUN_STATES = new Set([
  'running',
  'waiting',
  'completed',
  'failed',
  'cancelled',
  'interrupted',
  'unknown',
  'missed',
  'skipped',
])
const validTime = value => typeof value === 'string' && value.length <= 40 && Number.isFinite(Date.parse(value))
const validId = (value, pattern) => typeof value === 'string' && pattern.test(value)
const vector = value => typeof value === 'string' && /^[a-z]{1,12}$/u.test(value)
const activityCount = value => Number.isSafeInteger(value) && value > 0 && value <= 1000000
const list = value => (Array.isArray(value) ? value.slice(0, 256) : [])

function avatarOf(value) {
  if (!value || !vector(value.bracket) || !vector(value.hue) || !vector(value.eyes)) return
  const { bracket, hue, eyes } = value
  if (value.kind === 'matrix' && vector(value.icon))
    return { kind: 'matrix', bracket, hue, eyes, icon: value.icon, tone: value.tone === 'tint' ? 'tint' : 'spark' }
  if (value.kind === 'face') return { kind: 'face', bracket, hue, eyes }
}

/** Projection for the local window only. Never spread a Host record into the page. */
function directoryOf(snapshot, hostId, deviceId) {
  const device = snapshot?.device
  if (
    snapshot?.host?.hostId !== hostId
    || (deviceId && device?.id !== deviceId)
    || !Array.isArray(device?.scopes)
    || !device.scopes.includes('view')
  )
    return
  const directory = snapshot.directory
  if (directory?.version !== 1 || !Array.isArray(directory.sessionIds) || directory.sessionIds.length > SESSION_LIMIT) return
  const activity = new Map()
  for (const item of list(directory.projectActivity)) if (validId(item?.id, PROJECT)) activity.set(item.id, item)
  const projects = list(snapshot.catalog?.workspaces).flatMap(item => {
    const name = attentionTitle(item?.name)
    if (!name || !validId(item?.id, PROJECT) || item.id === 'default') return []
    const row = activity.get(item.id)
    return [
      {
        id: item.id,
        name,
        ...(activityCount(row?.waiting) ? { waiting: row.waiting } : {}),
        ...(activityCount(row?.running) ? { running: row.running } : {}),
        ...(row?.hasCoordinator === true && (device.dataScope === 'files' || device.dataScope === 'all') ? { hasCoordinator: true } : {}),
      },
    ]
  })
  const apiVersion = Number.isSafeInteger(snapshot.apiVersion) && snapshot.apiVersion > 0 ? snapshot.apiVersion : undefined
  const uiMode = snapshot.uiMode === 'bundled' || snapshot.uiMode === 'headless' ? snapshot.uiMode : undefined
  const rawTimezone = typeof directory.timezone === 'string' ? directory.timezone : snapshot.timezone
  const timezone = typeof rawTimezone === 'string' && TIMEZONE.test(rawTimezone) ? rawTimezone : undefined
  const reach = snapshot.reachability
  const reachability =
    reach && typeof reach === 'object'
      ? {
          relayConfigured: reach.relayConfigured === true || reach.relay === true,
          relayConnected: reach.relayConnected === true,
          pushConfigured: reach.pushConfigured === true || reach.pushChannels === true,
          ...(typeof reach.phonePaired === 'boolean' ? { phonePaired: reach.phonePaired } : {}),
          ...(typeof reach.phoneAlerts === 'boolean' ? { phoneAlerts: reach.phoneAlerts } : {}),
        }
      : undefined
  const base = {
    directoryVersion: 1,
    projects,
    canRun: device.scopes.includes('run'),
    canDeliverAgent: snapshot.catalog?.features?.agentDelivery === true,
    ...(directory.hasMore === true ? { hasMoreSessions: true } : {}),
    ...(apiVersion !== undefined ? { apiVersion } : {}),
    ...(uiMode !== undefined ? { uiMode } : {}),
    ...(timezone ? { timezone } : {}),
    ...(reachability ? { reachability } : {}),
  }
  if (device.dataScope !== 'all' || !Array.isArray(directory.agents)) return base
  const agents = list(directory.agents).flatMap(item => {
    const name = attentionTitle(item?.name)
    if (!name || !validId(item?.id, AGENT) || typeof item.available !== 'boolean' || !STATUSES.has(item.status)) return []
    const avatar = avatarOf(item.avatar)
    return [
      {
        id: item.id,
        name,
        status: item.status,
        available: item.available,
        ...(avatar ? { avatar } : {}),
        ...(Number.isSafeInteger(item.activeCodeCount) && item.activeCodeCount >= 0 && item.activeCodeCount <= 100000
          ? { activeCodeCount: item.activeCodeCount }
          : {}),
        ...(validTime(item.updatedAt) ? { updatedAt: item.updatedAt } : {}),
        ...(validTime(item.lastReplyAt) ? { lastReplyAt: item.lastReplyAt } : {}),
      },
    ]
  })
  const projectIds = new Set(projects.map(item => item.id))
  const rooms = list(directory.rooms).flatMap(item => {
    const title = attentionTitle(item?.title)
    if (!title || !validId(item?.id, ROOM) || !STATUSES.has(item.status) || !validTime(item.updatedAt)) return []
    return [
      {
        id: item.id,
        ...(projectIds.has(item.workspaceId) ? { workspaceId: item.workspaceId } : {}),
        title,
        status: item.status,
        updatedAt: item.updatedAt,
        ...(validTime(item.lastReplyAt) ? { lastReplyAt: item.lastReplyAt } : {}),
        ...(validTime(item.lastMentionAt) ? { lastMentionAt: item.lastMentionAt } : {}),
      },
    ]
  })
  const schedules = Array.isArray(directory.schedules)
    ? directory.schedules.slice(0, 64).flatMap(item => {
        const name = attentionTitle(item?.name)
        const agentName = attentionTitle(item?.agentName)
        if (
          !name
          || !agentName
          || !validId(item?.id, SCHEDULE_ID)
          || !validId(item?.customAgentId, AGENT)
          || typeof item.enabled !== 'boolean'
          || !SCHEDULE_STATES.has(item.state)
        )
          return []
        return [
          {
            id: item.id,
            name,
            customAgentId: item.customAgentId,
            agentName,
            enabled: item.enabled,
            state: item.state,
            ...(validTime(item.nextRunAt) ? { nextRunAt: item.nextRunAt } : {}),
            ...(validTime(item.lastRunAt) ? { lastRunAt: item.lastRunAt } : {}),
            ...(SCHEDULE_RUN_STATES.has(item.lastRunState) ? { lastRunState: item.lastRunState } : {}),
          },
        ]
      })
    : undefined
  return { ...base, agents, rooms, ...(schedules ? { schedules } : {}) }
}

function directorySessions(snapshot) {
  if (snapshot?.directory?.version !== 1) return sessionsOf(snapshot)
  if (!Array.isArray(snapshot.directory.sessionIds) || !Array.isArray(snapshot.tasks)) return []
  // The cursor is the final ID in the Host's stable order, including timestamp ties.
  const wanted = new Set(snapshot.directory.sessionIds.slice(0, SESSION_LIMIT))
  const rows = sessionsOf({ catalog: snapshot.catalog, tasks: snapshot.tasks.filter(task => wanted.has(task?.id)) })
  const background = new Set(snapshot.tasks.filter(task => task?.background === true).map(task => task.id))
  const byId = new Map(rows.map(row => [row.taskId, background.has(row.taskId) && row.project ? { ...row, background: true } : row]))
  return [...wanted].flatMap(id => byId.get(id) ?? [])
}

/** Reuse the authenticated list-only stream and its stall watchdog. A burst can queue at most
 * one extra fetch behind a slow read. This never subscribes to a session's transcript. */
function watchDirectory(proxy, read) {
  let reading = false
  let again = false
  let stopped = false
  async function signal() {
    if (stopped) return
    if (reading) {
      again = true
      return
    }
    reading = true
    try {
      do {
        again = false
        await read()
      } while (again && !stopped)
    } finally {
      reading = false
    }
  }
  const stream = watchNotificationEvents({
    openStream: abort =>
      proxy.handle(
        new Request(`latch://${proxy.home}/link/api/events?directory=1`, { headers: { accept: 'text/event-stream' }, signal: abort }),
      ),
    onSignal: () => void signal().catch(() => {}),
  })
  return {
    get open() {
      return stream.open
    },
    reconnect: () => stream.reconnect(),
    close() {
      stopped = true
      stream.close()
    },
  }
}
module.exports = { directoryOf, directorySessions, watchDirectory }
