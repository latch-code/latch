'use strict'
const { currentLocale, defineCopy } = require('./locale.cjs')
const { agentSilenced, attentionOf, attentionTitle } = require('./notifications.cjs')

const COPY = defineCopy(
  {
    tooltipIdle: 'Latch · 全部空闲',
    statusIdle: '全部空闲',
    waiting: count => `${count} 项需要你`,
    problems: count => `${count} 个异常待查看`,
    running: count => `${count} 个运行中`,
    unread: count => `${count} 个已完成未读`,
    sectionAttention: '需要你',
    sectionRunning: '正在运行',
    sectionRecent: '最近完成',
    openNeedsYou: '打开「需要你」',
    openLatch: '打开 Latch',
    openSettings: '通知设置…',
    testNotification: '发送测试通知',
    privateSession: '私有会话',
    untitled: '未命名会话',
    tagDecision: '需要你',
    tagProblem: '异常',
    tagRunning: '运行中',
    tagReady: '已完成',
  },
  {
    tooltipIdle: 'Latch · All clear',
    statusIdle: 'All clear',
    waiting: count => `${count} ${count === 1 ? 'needs' : 'need'} you`,
    problems: count => `${count} issues`,
    running: count => `${count} running`,
    unread: count => `${count} finished, unread`,
    sectionAttention: 'Needs you',
    sectionRunning: 'Running',
    sectionRecent: 'Recently finished',
    openNeedsYou: 'Open Needs you',
    openLatch: 'Open Latch',
    openSettings: 'Notification Settings…',
    testNotification: 'Send Test Notification',
    privateSession: 'Private session',
    untitled: 'Untitled session',
    tagDecision: 'Needs you',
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
  const waitingSessionIds = new Set()
  for (const item of waitingItems) waitingSessionIds.add(item.taskId)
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

  // Surface rooms that wait to be continued, room member failures, and recently finished sessions/rooms from the notification feed.
  let extraWaiting = 0
  const feedItems = snapshot.notifications?.items
  const activeFeedIds = Array.isArray(snapshot.notifications?.activeIds) ? new Set(snapshot.notifications.activeIds) : undefined
  if (Array.isArray(feedItems)) {
    const seenIds = new Set()
    for (const row of rows) seenIds.add(row.sessionId || row.roomId)
    for (let index = feedItems.length - 1; index >= 0; index -= 1) {
      const entry = feedItems[index]
      if (!entry || typeof entry.eventId !== 'string') continue
      const isActive = activeFeedIds ? activeFeedIds.has(entry.eventId) : entry.active === true
      if (isActive && typeof entry.roomId === 'string' && !seenIds.has(entry.roomId)) {
        if (entry.kind === 'room-limit') {
          extraWaiting += 1
          seenIds.add(entry.roomId)
          rows.push({
            priority: 3,
            category: 'decision',
            sourceKey: source.key,
            ...(source.hostId ? { hostId: source.hostId } : {}),
            ...(source.name ? { sourceName: source.name } : {}),
            roomId: entry.roomId,
            eventId: entry.eventId,
            title: attentionTitle(entry.sessionTitle, TITLE_LIMIT) || COPY.untitled,
            updatedAt: typeof entry.at === 'string' ? entry.at : '',
          })
          continue
        }
        if (entry.category === 'problem' && entry.opened !== true && !isRemote) {
          problemCount += 1
          seenIds.add(entry.roomId)
          rows.push({
            priority: 2,
            category: 'problem',
            sourceKey: source.key,
            ...(source.hostId ? { hostId: source.hostId } : {}),
            ...(source.name ? { sourceName: source.name } : {}),
            roomId: entry.roomId,
            ...(typeof entry.targetId === 'string' ? { targetId: entry.targetId } : {}),
            eventId: entry.eventId,
            title: attentionTitle(entry.sessionTitle, TITLE_LIMIT) || COPY.untitled,
            updatedAt: typeof entry.at === 'string' ? entry.at : '',
          })
          continue
        }
        if (entry.category === 'ready' && entry.opened !== true && rows.length < MAX_MENU_ITEMS * 2) {
          seenIds.add(entry.roomId)
          rows.push({
            priority: 0,
            category: 'ready',
            sourceKey: source.key,
            ...(source.hostId ? { hostId: source.hostId } : {}),
            ...(source.name ? { sourceName: source.name } : {}),
            roomId: entry.roomId,
            ...(typeof entry.targetId === 'string' ? { targetId: entry.targetId } : {}),
            eventId: entry.eventId,
            title: attentionTitle(entry.sessionTitle, TITLE_LIMIT) || COPY.untitled,
            updatedAt: typeof entry.at === 'string' ? entry.at : '',
          })
          continue
        }
      }
      if (entry.category !== 'ready' || typeof entry.sessionId !== 'string' || seenIds.has(entry.sessionId)) continue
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
    waitingCount: attention.count + extraWaiting,
    problemCount,
    runningCount,
    rows: rows.slice(0, MAX_MENU_ITEMS),
  }
}

const MARK_DARK = 0.3
const MARK_LIGHT = 0.7
const MARK_MARGIN = 0.06

/**
 * The mark alone, for the menu bar. macOS draws a template image from its alpha only, and the app icon is an opaque
 * tile, which comes out as a blank rounded square. Here the light shapes of the artwork become the glyph, the accent
 * between them a half tone and the tile nothing; `box` is the square around the mark, to crop to.
 * @param {Uint8Array} bitmap The icon's BGRA rows.
 * @param {number} width
 * @param {number} height
 * @returns {{ data: Buffer, box: { x: number, y: number, width: number, height: number } } | undefined}
 */
function markGlyph(bitmap, width, height) {
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width < 1 || height < 1) return undefined
  if (bitmap.length !== width * height * 4) return undefined
  const data = Buffer.alloc(bitmap.length)
  let left = width,
    top = height,
    right = -1,
    bottom = -1
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const at = (y * width + x) * 4
      const light = ((0.0722 * bitmap[at] + 0.7152 * bitmap[at + 1] + 0.2126 * bitmap[at + 2]) / 255) * (bitmap[at + 3] / 255)
      const alpha = Math.round(255 * Math.min(1, Math.max(0, (light - MARK_DARK) / (MARK_LIGHT - MARK_DARK))))
      if (alpha === 0) continue
      data[at + 3] = alpha
      if (alpha < 32) continue
      if (x < left) left = x
      if (x > right) right = x
      if (y < top) top = y
      if (y > bottom) bottom = y
    }
  }
  if (right < 0) return undefined
  const extent = Math.max(right - left + 1, bottom - top + 1)
  const side = Math.min(width, height, extent + 2 * Math.round(extent * MARK_MARGIN))
  const place = (from, to, limit) => Math.min(limit - side, Math.max(0, Math.round((from + to + 1) / 2 - side / 2)))
  return { data, box: { x: place(left, right, width), y: place(top, bottom, height), width: side, height: side } }
}

/**
 * The menu bar image: the mark at 18 points, drawn at twice that for a Retina menu bar, as a template so macOS tints it
 * for a light or dark bar. Undefined when the icon is missing or holds no mark.
 * @param {Pick<typeof Electron.nativeImage, 'createFromBitmap' | 'createFromBuffer'>} nativeImage
 * @param {Electron.NativeImage} icon
 */
function markImage(nativeImage, icon) {
  if (icon.isEmpty()) return undefined
  const { width, height } = icon.getSize()
  const glyph = markGlyph(icon.toBitmap(), width, height)
  if (!glyph) return undefined
  const mark = nativeImage
    .createFromBitmap(glyph.data, { width, height })
    .crop(glyph.box)
    .resize({ width: 36, height: 36, quality: 'best' })
  const image = nativeImage.createFromBuffer(mark.toPNG(), { scaleFactor: 2 })
  image.setTemplateImage(true)
  return image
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
  /** @type {Map<string, { instanceId: string, revision: number, sourceName: string | undefined, locale: string }>} */
  const sourceVersions = new Map()
  /** @type {{ setTitle?: (title: string) => void, setToolTip?: (text: string) => void, setContextMenu?: (menu: unknown) => void, destroy?: () => void } | null} */
  let tray = null
  /** @type {string | null} */
  let lastTitle = null
  /** @type {string | null} */
  let lastTooltip = null
  /** @type {string | null} */
  let lastMenuFingerprint = null
  let closed = false
  /** Finished sessions nobody read on this Mac, which main counts (see `createUnreadReady`). */
  let unread = 0
  /** What this Mac's page lists under 「需要你」, failures included; undefined while no page says (`createNeedsYou`). */
  let needsYou = /** @type {number | undefined} */ (undefined)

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
    let topRows
    if (sources.size <= 1) {
      const only = sources.values().next().value
      if (only) {
        waitingTotal = only.waitingCount
        problemTotal = only.problemCount
        runningTotal = only.runningCount
        topRows = only.rows
      } else {
        topRows = []
      }
    } else {
      const allRows = []
      for (const summary of sources.values()) {
        waitingTotal += summary.waitingCount
        problemTotal += summary.problemCount
        runningTotal += summary.runningCount
        for (const row of summary.rows) allRows.push(row)
      }
      allRows.sort((a, b) => b.priority - a.priority || b.updatedAt.localeCompare(a.updatedAt))
      topRows = allRows.slice(0, MAX_MENU_ITEMS)
    }

    // The page's number already holds the failures, so they are not named a second time beside it.
    if (needsYou !== undefined) {
      waitingTotal = needsYou
      problemTotal = 0
    }
    const urgent = waitingTotal + problemTotal
    const shown = urgent + unread
    const title = shown > 0 ? String(Math.min(shown, 999)) : ''
    if (title !== lastTitle) {
      lastTitle = title
      tray.setTitle?.(title)
    }

    const parts = []
    if (waitingTotal > 0) parts.push(COPY.waiting(waitingTotal))
    if (problemTotal > 0) parts.push(COPY.problems(problemTotal))
    if (unread > 0) parts.push(COPY.unread(unread))
    if (runningTotal > 0) parts.push(COPY.running(runningTotal))
    const summaryText = parts.length > 0 ? parts.join(' · ') : COPY.statusIdle
    const tooltip = parts.length > 0 ? `Latch · ${summaryText}` : COPY.tooltipIdle
    if (tooltip !== lastTooltip) {
      lastTooltip = tooltip
      tray.setToolTip?.(tooltip)
    }

    const fingerprint = `${currentLocale()}|${summaryText}|${topRows.map(r => `${r.sourceKey}:${r.sessionId ?? r.roomId}:${r.targetId ?? ''}:${r.category}:${r.title}`).join(';')}`
    if (fingerprint === lastMenuFingerprint) return
    lastMenuFingerprint = fingerprint

    /** @type {Array<{ label?: string, enabled?: boolean, type?: string, click?: () => void }>} */
    const template = [{ label: summaryText, enabled: false }]
    if (topRows.length > 0 || urgent > 0) template.push({ type: 'separator' })
    for (const row of topRows) {
      template.push({
        label: rowLabel(row),
        click: () => {
          if (row.roomId) {
            if (row.hostId) options.onOpenRemoteRoom?.(row.hostId, row.roomId)
            else options.onOpenRoom?.(row.roomId, row.targetId, row.eventId)
            return
          }
          if (row.hostId) options.onOpenRemote?.(row.hostId, row.sessionId)
          else options.onOpenSession?.(row.sessionId, row.targetId)
        },
      })
    }
    // The page counts things no row here stands for (a proposal, a followed result, a step of a project), and a long
    // list is cut. Two numbers cannot tell whether that is so now, so the page itself is always one press away.
    if (urgent > 0) template.push({ label: COPY.openNeedsYou, click: () => options.onOpenNeedsYou?.() })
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
      const instanceId = typeof snapshot.instanceId === 'string' && snapshot.instanceId ? snapshot.instanceId : undefined
      const revision = Number.isSafeInteger(snapshot.revision) && snapshot.revision > 0 ? snapshot.revision : undefined
      const locale = currentLocale()
      if (instanceId !== undefined && revision !== undefined) {
        const prev = sourceVersions.get(source.key)
        if (
          prev
          && prev.instanceId === instanceId
          && prev.revision === revision
          && prev.sourceName === source.name
          && prev.locale === locale
        ) {
          return
        }
        sourceVersions.set(source.key, { instanceId, revision, sourceName: source.name, locale })
      } else {
        sourceVersions.delete(source.key)
      }
      sources.set(source.key, summarizeForTray(source, snapshot))
      if (tray) sync()
    },
    forget(sourceKey) {
      sourceVersions.delete(sourceKey)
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
          sourceVersions.delete(key)
          removed = true
        }
      }
      if (removed && tray) sync()
    },
    refresh() {
      if (tray) sync()
    },
    /** @param {number} value */
    setUnread(value) {
      if (closed || unread === value) return
      unread = value
      if (tray) sync()
    },
    setNeedsYou(value) {
      if (closed || needsYou === value) return
      needsYou = value
      if (tray) sync()
    },
    close() {
      closed = true
      sources.clear()
      sourceVersions.clear()
      lastTitle = null
      lastTooltip = null
      lastMenuFingerprint = null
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

module.exports = { createTrayController, markGlyph, markImage, summarizeForTray }
