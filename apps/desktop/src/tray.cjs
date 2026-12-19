'use strict'
const { currentLocale, defineCopy } = require('./locale.cjs')
const { agentSilenced, attentionOf, attentionTitle } = require('./notifications.cjs')

const COPY = defineCopy(
  {
    tooltipIdle: 'Latch · 全部空闲',
    statusIdle: '全部空闲',
    waiting: count => `${count} 个等你处理`,
    problems: count => `${count} 个异常待查看`,
    running: count => `${count} 个运行中`,
    sectionAttention: '需要处理',
    sectionRunning: '正在运行',
    sectionRecent: '最近完成',
    openLatch: '打开 Latch',
    openSettings: '通知设置…',
    testNotification: '发送测试通知',
    privateSession: '私有会话',
    untitled: '未命名会话',
    tagDecision: '待处理',
    tagProblem: '异常',
    tagRunning: '运行中',
    tagReady: '已完成',
  },
  {
    tooltipIdle: 'Latch · All clear',
    statusIdle: 'All clear',
    waiting: count => `${count} waiting`,
    problems: count => `${count} issues`,
    running: count => `${count} running`,
    sectionAttention: 'Needs attention',
    sectionRunning: 'Running',
    sectionRecent: 'Recently finished',
    openLatch: 'Open Latch',
    openSettings: 'Notification Settings…',
    testNotification: 'Send Test Notification',
    privateSession: 'Private session',
    untitled: 'Untitled session',
    tagDecision: 'Waiting',
    tagProblem: 'Issue',
    tagRunning: 'Running',
    tagReady: 'Done',
  },
)

const MAX_MENU_ITEMS = 6
const TITLE_LIMIT = 44

function safeRowTitle(task) {
  if (task.agentPrivate || task.personal || task.agent) return COPY.privateSession
  return attentionTitle(task.title, TITLE_LIMIT) || COPY.untitled
}

function isUnhandledProblem(task, silenced) {
  if (task.archived || task.teamOf !== undefined || task.reviewOf !== undefined || task.roomOf !== undefined || task.personal !== undefined)
    return false
  if (task.board?.group !== 'attention') return false
  if (task.board.reason !== 'failed' && task.board.reason !== 'unknown') return false
  return !silenced(task, 'failure')
}

/**
 * Extracts a tiny, bounded status snapshot for one computer (local or remote) from an already-fetched Host snapshot.
 * Runs in O(N) over tasks with zero timers and zero extra network requests.
 */
function summarizeForTray(source, snapshot) {
  const attention = attentionOf(snapshot)
  const silenced = agentSilenced(snapshot)
  const isRemote = Boolean(source.hostId)
  const waitingItems = attention.items
  const waitingSessionIds = new Set(waitingItems.map(item => item.taskId))
  const approvalsBySession = new Map()
  for (const approval of snapshot.approvals ?? []) {
    if (typeof approval?.sessionId === 'string' && typeof approval?.id === 'string' && !approvalsBySession.has(approval.sessionId)) {
      approvalsBySession.set(approval.sessionId, approval.id)
    }
  }
  const tasksById = new Map()
  let runningCount = 0
  let problemCount = 0
  const rows = []

  for (const task of snapshot.tasks ?? []) {
    if (
      !task
      || typeof task.id !== 'string'
      || task.archived
      || task.teamOf !== undefined
      || task.reviewOf !== undefined
      || task.roomOf !== undefined
    )
      continue
    tasksById.set(task.id, task)
    if (waitingSessionIds.has(task.id)) continue
    if (!isRemote && isUnhandledProblem(task, silenced)) {
      problemCount += 1
      rows.push({
        priority: 2,
        category: 'problem',
        sourceKey: source.key,
        ...(source.hostId ? { hostId: source.hostId } : {}),
        ...(source.name ? { sourceName: source.name } : {}),
        sessionId: task.id,
        title: safeRowTitle(task),
        updatedAt: typeof task.updatedAt === 'string' ? task.updatedAt : '',
      })
    } else if (task.status === 'running') {
      runningCount += 1
      rows.push({
        priority: 1,
        category: 'running',
        sourceKey: source.key,
        ...(source.hostId ? { hostId: source.hostId } : {}),
        ...(source.name ? { sourceName: source.name } : {}),
        sessionId: task.id,
        title: safeRowTitle(task),
        updatedAt: typeof task.updatedAt === 'string' ? task.updatedAt : '',
      })
    }
  }

  for (const item of waitingItems) {
    const task = tasksById.get(item.taskId)
    rows.push({
      priority: 3,
      category: 'decision',
      sourceKey: source.key,
      ...(source.hostId ? { hostId: source.hostId } : {}),
      ...(source.name ? { sourceName: source.name } : {}),
      sessionId: item.taskId,
      ...(item.kind === 'approval' && approvalsBySession.has(item.taskId) ? { targetId: approvalsBySession.get(item.taskId) } : {}),
      title: task ? safeRowTitle(task) : attentionTitle(item.title, TITLE_LIMIT) || COPY.untitled,
      updatedAt: item.since || '',
    })
  }

  // Surface recently finished sessions from the authoritative notification feed when space remains.
  const feedItems = snapshot.notifications?.items
  if (Array.isArray(feedItems)) {
    const seenIds = new Set(rows.map(row => row.sessionId))
    for (let index = feedItems.length - 1; index >= 0; index -= 1) {
      const entry = feedItems[index]
      if (!entry || entry.category !== 'ready' || typeof entry.sessionId !== 'string' || seenIds.has(entry.sessionId)) continue
      const task = tasksById.get(entry.sessionId)
      if (!task || task.archived || task.status !== 'idle') continue
      seenIds.add(entry.sessionId)
      rows.push({
        priority: 0,
        category: 'ready',
        sourceKey: source.key,
        ...(source.hostId ? { hostId: source.hostId } : {}),
        ...(source.name ? { sourceName: source.name } : {}),
        sessionId: entry.sessionId,
        title: safeRowTitle(task),
        updatedAt: typeof entry.at === 'string' ? entry.at : '',
      })
      if (rows.length >= MAX_MENU_ITEMS * 2) break
    }
  }

  rows.sort((a, b) => b.priority - a.priority || b.updatedAt.localeCompare(a.updatedAt))
  return {
    waitingCount: attention.count,
    problemCount,
    runningCount,
    rows: rows.slice(0, MAX_MENU_ITEMS),
  }
}

function rowLabel(row) {
  const tag =
    row.category === 'decision'
      ? COPY.tagDecision
      : row.category === 'problem'
        ? COPY.tagProblem
        : row.category === 'running'
          ? COPY.tagRunning
          : COPY.tagReady
  const prefix = row.sourceName ? `${row.sourceName} · ` : ''
  return `[${tag}] ${prefix}${row.title}`
}

/**
 * Fingerprint-memoized macOS Menu Bar Tray controller.
 * Rebuilds the native menu and updates the title ONLY when visible counts or top rows actually change,
 * ensuring zero AppKit/IPC overhead during fast LLM streaming.
 */
function createTrayController(options) {
  const sources = new Map()
  /** @type {{ setTitle?: (title: string) => void, setToolTip?: (text: string) => void, setContextMenu?: (menu: unknown) => void, destroy?: () => void } | null} */
  let tray = null
  /** @type {string | null} */
  let lastTitle = null
  /** @type {string | null} */
  let lastTooltip = null
  /** @type {string | null} */
  let lastMenuFingerprint = null
  let closed = false

  function ensureTray() {
    if (closed) return null
    if (!tray) {
      tray = options.createTray() ?? null
      if (tray) sync()
    }
    return tray
  }

  function sync() {
    if (closed || !tray) return
    let waitingTotal = 0
    let problemTotal = 0
    let runningTotal = 0
    const allRows = []
    for (const summary of sources.values()) {
      waitingTotal += summary.waitingCount
      problemTotal += summary.problemCount
      runningTotal += summary.runningCount
      for (const row of summary.rows) allRows.push(row)
    }
    allRows.sort((a, b) => b.priority - a.priority || b.updatedAt.localeCompare(a.updatedAt))
    const topRows = allRows.slice(0, MAX_MENU_ITEMS)

    const urgent = waitingTotal + problemTotal
    const title = urgent > 0 ? String(Math.min(urgent, 999)) : ''
    if (title !== lastTitle) {
      lastTitle = title
      tray.setTitle?.(title)
    }

    const parts = []
    if (waitingTotal > 0) parts.push(COPY.waiting(waitingTotal))
    if (problemTotal > 0) parts.push(COPY.problems(problemTotal))
    if (runningTotal > 0) parts.push(COPY.running(runningTotal))
    const summaryText = parts.length > 0 ? parts.join(' · ') : COPY.statusIdle
    const tooltip = parts.length > 0 ? `Latch · ${summaryText}` : COPY.tooltipIdle
    if (tooltip !== lastTooltip) {
      lastTooltip = tooltip
      tray.setToolTip?.(tooltip)
    }

    const fingerprint = `${currentLocale()}|${summaryText}|${topRows.map(r => `${r.sourceKey}:${r.sessionId}:${r.targetId ?? ''}:${r.category}:${r.title}`).join(';')}`
    if (fingerprint === lastMenuFingerprint) return
    lastMenuFingerprint = fingerprint

    /** @type {Array<{ label?: string, enabled?: boolean, type?: string, click?: () => void }>} */
    const template = [{ label: summaryText, enabled: false }]
    if (topRows.length > 0) {
      template.push({ type: 'separator' })
      for (const row of topRows) {
        template.push({
          label: rowLabel(row),
          click: () => {
            if (row.hostId) options.onOpenRemote?.(row.hostId, row.sessionId)
            else options.onOpenSession?.(row.sessionId, row.targetId)
          },
        })
      }
    }
    template.push(
      { type: 'separator' },
      { label: COPY.openLatch, click: () => options.onShowWindow?.() },
      { label: COPY.openSettings, click: () => options.onOpenSettings?.() },
      { label: COPY.testNotification, click: () => options.onTestNotification?.() },
    )
    tray.setContextMenu?.(options.buildMenu(template))
  }

  return {
    start() {
      ensureTray()
    },
    observe(source, snapshot) {
      if (closed || !snapshot) return
      sources.set(source.key, summarizeForTray(source, snapshot))
      if (tray) sync()
    },
    forget(sourceKey) {
      if (!sources.delete(sourceKey)) return
      if (tray) sync()
    },
    /** Drops cached summaries for any remote computer (`h-*`) no longer online so offline hosts leave no stale count. */
    syncOnlineRemotes(onlineHostIds) {
      let removed = false
      for (const key of [...sources.keys()]) {
        if (!key.startsWith('h-')) continue
        if (!onlineHostIds.has(key.slice(2))) {
          sources.delete(key)
          removed = true
        }
      }
      if (removed && tray) sync()
    },
    refresh() {
      if (tray) sync()
    },
    close() {
      closed = true
      sources.clear()
      if (tray) {
        try {
          tray.destroy?.()
        } catch {
          /* Ignore already-destroyed tray handles on quit. */
        }
        tray = null
      }
    },
  }
}

module.exports = { createTrayController, summarizeForTray }
