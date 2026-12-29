'use strict'
// The only thing the renderer learns about the shell. Keys and credentials stay in the main process.
// `folders` asks main for the system file manager: the native open panel, dropped folders, saving a session's own
// folder as a project and showing a project's folder in Finder. A dropped File's path is read here, in the isolated
// preload, so the page never handles it; a session's folder is looked up by main.
const { contextBridge, ipcRenderer, webUtils } = require('electron')

const PROJECT_ID = /^[A-Za-z0-9_-]{1,64}$/
const HARNESS_MARK = /^[a-z][a-z-]{0,31}$/
const FOLDER_ID = /^[a-z0-9][a-z0-9-]{0,31}$/
const AGENT_ID = /^(?:general|agt_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/
const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/
const FOLDER_LIMIT = 8
// A click can reopen the window: its message then arrives before the page has subscribed, and waits for the first subscriber.
let earlySession
const holdEarlySession = (_event, sessionId, targetId) => {
  if (typeof sessionId === 'string' && SESSION_ID.test(sessionId)) {
    earlySession = {
      sessionId,
      targetId: typeof targetId === 'string' && SESSION_ID.test(targetId) ? targetId : undefined,
    }
  }
}
ipcRenderer.on('latch:notifications:open', holdEarlySession)
// The same for a remote delegation's notification, which opens its 待办 (an item ID, and the event to mark read).
const WORK_ITEM_ID = /^itm_[A-Za-z0-9_-]{22}$/
const REMOTE_WORK_EVENT_ID = /^rw[adf]:[A-Za-z0-9._:-]{1,300}$/
const workItemOpen = (itemId, eventId) =>
  typeof itemId === 'string' && WORK_ITEM_ID.test(itemId)
    ? { itemId, eventId: typeof eventId === 'string' && REMOTE_WORK_EVENT_ID.test(eventId) ? eventId : undefined }
    : undefined
let earlyWorkItem
const holdEarlyWorkItem = (_event, itemId, eventId) => {
  const opened = workItemOpen(itemId, eventId)
  if (opened) earlyWorkItem = opened
}
ipcRenderer.on('latch:notifications:open-item', holdEarlyWorkItem)
const ROOM_OPEN_ID = /^rm_[A-Za-z0-9_-]{22}$/
const ROOM_OPEN_MSG_ID = /^rmsg_[A-Za-z0-9_-]{16,32}$/
const ROOM_OPEN_EVENT_ID = /^(?:rdy:(?:at|room)|lim:room|err:room|apr|qst|batch):[A-Za-z0-9._:-]{1,300}$/
const roomOpen = (roomId, messageId, eventId) =>
  typeof roomId === 'string' && ROOM_OPEN_ID.test(roomId)
    ? {
        roomId,
        messageId: typeof messageId === 'string' && ROOM_OPEN_MSG_ID.test(messageId) ? messageId : undefined,
        eventId: typeof eventId === 'string' && ROOM_OPEN_EVENT_ID.test(eventId) ? eventId : undefined,
      }
    : undefined
let earlyRoom
const holdEarlyRoom = (_event, roomId, messageId, eventId) => {
  const opened = roomOpen(roomId, messageId, eventId)
  if (opened) earlyRoom = opened
}
ipcRenderer.on('latch:notifications:open-room', holdEarlyRoom)
let earlyRemoteSession
const holdEarlyRemoteSession = (_event, sessionId, messageId) => {
  if (typeof sessionId === 'string' && SESSION_ID.test(sessionId))
    earlyRemoteSession = { sessionId, messageId: typeof messageId === 'string' && SESSION_ID.test(messageId) ? messageId : undefined }
}
// 新会话 on this computer, asked from another window before this page subscribed: waits for the first subscriber.
// true is the session start screen; an ID or "new" opens the Agent page on this computer.
const START_DRAFT_LIMIT = 64_000
let earlyStart
const validWorkAgent = value => typeof value === 'string' && value !== 'general' && AGENT_ID.test(value)
const startTarget = value => (value === undefined ? true : value === 'new' || validWorkAgent(value) ? value : undefined)
const validStartDraft = value =>
  typeof value === 'string' && value.trim().length > 0 && value.length <= START_DRAFT_LIMIT ? value : undefined
const holdEarlyStart = (_event, value, draftValue) => {
  const target = startTarget(value)
  if (target !== undefined) earlyStart = { target, draft: target === true ? validStartDraft(draftValue) : undefined }
}
ipcRenderer.on('latch:computers:start-here', holdEarlyStart)
const INVALID = Object.freeze({ status: 'failed', code: 'invalid' })
const CANCELED = Object.freeze({ status: 'canceled' })
const NOTIFICATION_CONSENT = new Set(['unasked', 'accepted', 'declined'])
const NOTIFICATION_REQUIRED_BOOLS = ['completion', 'approval', 'title', 'supported']
const NOTIFICATION_OPTIONAL_BOOLS = ['failure', 'sound']
const NOTIFICATION_ALLOWED_KEYS = new Set([...NOTIFICATION_REQUIRED_BOOLS, ...NOTIFICATION_OPTIONAL_BOOLS, 'consent'])
function notificationState(value) {
  if (
    !value
    || typeof value !== 'object'
    || Array.isArray(value)
    || !Object.keys(value).every(key => NOTIFICATION_ALLOWED_KEYS.has(key))
    || !NOTIFICATION_REQUIRED_BOOLS.every(key => Object.hasOwn(value, key) && typeof value[key] === 'boolean')
    || !NOTIFICATION_OPTIONAL_BOOLS.every(key => !Object.hasOwn(value, key) || typeof value[key] === 'boolean')
    || (Object.hasOwn(value, 'consent') && !NOTIFICATION_CONSENT.has(value.consent))
  )
    return undefined
  return {
    completion: value.completion,
    ...(Object.hasOwn(value, 'failure') ? { failure: value.failure } : {}),
    approval: value.approval,
    title: value.title,
    ...(Object.hasOwn(value, 'sound') ? { sound: value.sound } : {}),
    supported: value.supported,
    ...(Object.hasOwn(value, 'consent') ? { consent: value.consent } : {}),
  }
}
const NOTIFICATION_SET_REQUIRED = ['completion', 'approval', 'title']
const NOTIFICATION_SET_ALLOWED = new Set([...NOTIFICATION_SET_REQUIRED, ...NOTIFICATION_OPTIONAL_BOOLS])
function notificationPreferenceInput(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const keys = Object.keys(value)
  if (!keys.every(key => NOTIFICATION_SET_ALLOWED.has(key) && typeof value[key] === 'boolean')) return undefined
  if (!NOTIFICATION_SET_REQUIRED.every(key => Object.hasOwn(value, key) && typeof value[key] === 'boolean')) return undefined
  return {
    completion: value.completion,
    ...(Object.hasOwn(value, 'failure') ? { failure: value.failure } : {}),
    approval: value.approval,
    title: value.title,
    ...(Object.hasOwn(value, 'sound') ? { sound: value.sound } : {}),
  }
}

function onboardingState(value) {
  return value !== null && typeof value === 'object' && Object.keys(value).length === 1 && typeof value.done === 'boolean'
    ? { done: value.done }
    : undefined
}

// `updates`: main's updater (updater.cjs). Only this checked view crosses: states, versions, counts, notes and codes,
// never a URL or a path. 「检查更新…」 in the menu asks the page to show the update area; a request that arrives before
// the page subscribes waits for the first subscriber.
const UPDATE_STATES = new Set([
  'idle',
  'checking',
  'up-to-date',
  'available',
  'downloading',
  'ready',
  'waiting',
  'installing',
  'failed',
  'unsupported',
])
const UPDATE_STAGES = new Set(['check', 'download', 'verify', 'install', 'gate'])
const UPDATE_REASONS = new Set(['development', 'not-configured', 'unsigned', 'platform'])
const UPDATE_CODE = /^[a-z0-9-]{1,40}$/
const VERSION_TEXT = /^\d{1,6}\.\d{1,6}\.\d{1,6}$/
const count = value => Number.isSafeInteger(value) && value >= 0
const shortText = (value, limit) => typeof value === 'string' && value.length <= limit
const pluginList = value =>
  Array.isArray(value) && value.length <= 64 && value.every(item => item && shortText(item.id, 64) && shortText(item.name, 80))
    ? value.map(item => ({ id: item.id, name: item.name }))
    : undefined
function updateView(value) {
  if (!value || typeof value !== 'object' || !UPDATE_STATES.has(value.state)) return undefined
  if (!shortText(value.appVersion, 32) || typeof value.autoDownload !== 'boolean' || typeof value.installAtQuit !== 'boolean')
    return undefined
  const held = pluginList(value.heldPlugins)
  if (!held) return undefined
  const view = {
    state: value.state,
    appVersion: value.appVersion,
    autoDownload: value.autoDownload,
    installAtQuit: value.installAtQuit,
    heldPlugins: held,
  }
  if (value.reason !== undefined) {
    if (!UPDATE_REASONS.has(value.reason)) return undefined
    view.reason = value.reason
  }
  if (value.checkedAt !== undefined) {
    if (!shortText(value.checkedAt, 40)) return undefined
    view.checkedAt = value.checkedAt
  }
  const release = value.release
  if (release !== undefined) {
    if (!release || !VERSION_TEXT.test(release.version) || !shortText(release.publishedAt, 40) || !count(release.size)) return undefined
    if (!release.notes || !shortText(release.notes['zh-CN'], 4000) || !shortText(release.notes.en, 4000)) return undefined
    if (release.plan !== 'app' && release.plan !== 'host') return undefined
    const incompatible = pluginList(release.incompatiblePlugins)
    if (!incompatible) return undefined
    view.release = {
      version: release.version,
      publishedAt: release.publishedAt,
      notes: { 'zh-CN': release.notes['zh-CN'], en: release.notes.en },
      size: release.size,
      plan: release.plan,
      incompatiblePlugins: incompatible,
    }
  }
  if (value.progress !== undefined) {
    if (!value.progress || !count(value.progress.received) || !count(value.progress.total)) return undefined
    view.progress = { received: value.progress.received, total: value.progress.total }
  }
  if (value.waiting !== undefined) {
    const waiting = value.waiting
    const keys = ['count', 'running', 'waiting', 'unknown', 'queued', 'terminals', 'services']
    if (!waiting || !keys.every(key => count(waiting[key]))) return undefined
    view.waiting = Object.fromEntries(keys.map(key => [key, waiting[key]]))
  }
  if (value.failure !== undefined) {
    if (!value.failure || !UPDATE_STAGES.has(value.failure.stage) || !UPDATE_CODE.test(value.failure.code)) return undefined
    view.failure = { stage: value.failure.stage, code: value.failure.code }
  }
  return view
}
const updateCall = (channel, input) => ipcRenderer.invoke(channel, input).then(updateView)
let earlyShow = false
const holdEarlyShow = () => {
  earlyShow = true
}
ipcRenderer.on('latch:updates:show', holdEarlyShow)

/**
 * `spaces`: Code or 我的 Agent chosen in the menu bar, for any window's page. Only the two names cross; anything else
 * from main is dropped here.
 */
/** `settings`: 设置… chosen in the menu bar, for any window's page. Nothing but the signal crosses. */
const settingsApi = Object.freeze({
  onShow: callback => {
    if (typeof callback !== 'function') return () => {}
    const listener = () => callback()
    ipcRenderer.on('latch:settings:show', listener)
    return () => ipcRenderer.removeListener('latch:settings:show', listener)
  },
})
const spacesApi = Object.freeze({
  onShow: callback => {
    if (typeof callback !== 'function') return () => {}
    const listener = (_event, space) => {
      if (space === 'code' || space === 'agents') callback(space)
    }
    ipcRenderer.on('latch:space', listener)
    // The page has the two places: main enables 显示 › Code and 我的 Agent for its window, until it stops listening.
    ipcRenderer.send('latch:space:ready', true)
    return () => {
      ipcRenderer.removeListener('latch:space', listener)
      ipcRenderer.send('latch:space:ready', false)
    }
  },
  /** The page's keys for the two places and whether its bindings already use the plain-text paste shortcut. */
  setKeys: keys => {
    if (!keys || typeof keys !== 'object') return
    const chord = value => (typeof value === 'string' && value.length <= 32 && /^[A-Za-z0-9+]+$/u.test(value) ? value : null)
    ipcRenderer.send('latch:space:keys', {
      code: chord(keys.code),
      agents: chord(keys.agents),
      ...(SSH_MANAGED ? { terminal: chord(keys.terminal) } : {}),
      pastePlainTextConflict: keys.pastePlainTextConflict === true,
    })
  },
})

/** Absent is null; a given ID must match, otherwise undefined and the call is refused here. */
function optionalId(value, pattern) {
  if (value === undefined || value === null) return null
  return typeof value === 'string' && pattern.test(value) ? value : undefined
}

const HANDLE = /^[A-Za-z0-9_-]{22}$/
const REFERENCE_LIMIT = 4096
const KNOWN_LIMIT = 64

/**
 * A file action's input: the session and either the reference as the message wrote it (a string) or `{ handle }`
 * from the Host. Only these plain values cross to main; anything else never leaves the preload.
 */
function fileInput(sessionId, target) {
  if (
    sessionId
    && typeof sessionId === 'object'
    && Object.keys(sessionId).length === 2
    && typeof sessionId.workspaceId === 'string'
    && /^[A-Za-z0-9_-]{1,64}$/.test(sessionId.workspaceId)
    && typeof sessionId.harnessId === 'string'
    && /^[A-Za-z0-9][A-Za-z0-9_.:@+-]{0,127}$/.test(sessionId.harnessId)
    && target
    && typeof target === 'object'
    && typeof target.handle === 'string'
    && HANDLE.test(target.handle)
  )
    return { workspaceId: sessionId.workspaceId, harnessId: sessionId.harnessId, handle: target.handle }
  if (typeof sessionId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.:@+-]{0,255}$/.test(sessionId)) return undefined
  if (typeof target === 'string') return target.length > 0 && target.length <= REFERENCE_LIMIT ? { sessionId, path: target } : undefined
  const handle = target !== null && typeof target === 'object' ? target.handle : undefined
  return typeof handle === 'string' && HANDLE.test(handle) ? { sessionId, handle } : undefined
}

/** Which references are files: the session and 1–64 references as strings, nothing else. */
function knownInput(sessionId, paths) {
  if (typeof sessionId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.:@+-]{0,255}$/.test(sessionId)) return undefined
  if (!Array.isArray(paths) || paths.length === 0 || paths.length > KNOWN_LIMIT) return undefined
  const copy = Array.from(paths)
  return copy.every(path => typeof path === 'string' && path.length > 0 && path.length <= REFERENCE_LIMIT)
    ? { sessionId, paths: copy }
    : undefined
}

const fileCall = channel => (sessionId, target) => {
  const input = fileInput(sessionId, target)
  return input ? ipcRenderer.invoke(channel, input) : Promise.resolve(INVALID)
}

// `browser`: the preview tabs, which main keeps (browser.cjs). Every call names a tab main handed out (or a project);
// only these plain values cross to main, and only checked events come back.
const BROWSER_TAB = /^brw_[A-Za-z0-9_-]{22}$/
const BROWSER_INVALID = Object.freeze({ ok: false, error: 'invalid' })
const BROWSER_NOTICES = new Set(['permission', 'download', 'popup', 'navigation', 'certificate'])
const browserNumber = (value, min, max) => typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max
const browserCall = (channel, input) => (input ? ipcRenderer.invoke(channel, input) : Promise.resolve(BROWSER_INVALID))
const browserTab = tabId => (typeof tabId === 'string' && BROWSER_TAB.test(tabId) ? { tabId } : undefined)
const browserProject = projectId => (typeof projectId === 'string' && PROJECT_ID.test(projectId) ? projectId : undefined)
const BROWSER_SESSION = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/
const browserSession = sessionId => (typeof sessionId === 'string' && BROWSER_SESSION.test(sessionId) ? sessionId : undefined)
const BROWSER_PRESETS = new Set(['fit', 'phone-small', 'phone', 'phone-large', 'android', 'tablet', 'desktop'])
const BROWSER_SCHEMES = new Set(['system', 'light', 'dark'])
/** Exactly x and y, finite and not negative: a point of the tab in CSS pixels of the page. */
const browserPoint = point =>
  point
  && typeof point === 'object'
  && Object.keys(point).length === 2
  && browserNumber(point.x, 0, 100_000)
  && browserNumber(point.y, 0, 100_000)
    ? { x: point.x, y: point.y }
    : undefined
/** Optional ancestor step for `annotate` (0..16), validated strictly on both preload and main sides. */
const browserHandle = value => typeof value === 'string' && /^an_[A-Za-z0-9_-]{22}$/.test(value)
const browserAnnotateOptions = options => {
  if (options === undefined) return {}
  if (!options || typeof options !== 'object' || Array.isArray(options)) return undefined
  const keys = Object.keys(options)
  if (keys.length === 0) return {}
  if (keys.length === 2 && browserHandle(options.handle) && [1, -1].includes(options.sibling))
    return { handle: options.handle, sibling: options.sibling }
  if (keys.length !== 1 || keys[0] !== 'ancestorStep') return undefined
  const step = options.ancestorStep
  return Number.isInteger(step) && step >= 0 && step <= 16 ? { ancestorStep: step } : undefined
}
const browserCount = value => Number.isSafeInteger(value) && value >= 0 && value <= 100_000
const browserAddress = url => (typeof url === 'string' && url.length > 0 && url.length <= 2048 ? url : undefined)
const browserGo = action => tabId => {
  const tab = browserTab(tabId)
  return browserCall('latch:browser:go', tab && { tabId: tab.tabId, action })
}

/** Exactly x, y, width and height, finite: the panel's rectangle in the page's CSS pixels. */
function browserRect(value) {
  if (!value || typeof value !== 'object' || Object.keys(value).length !== 4) return undefined
  const { x, y, width, height } = value
  if (!browserNumber(x, -100_000, 100_000) || !browserNumber(y, -100_000, 100_000)) return undefined
  return browserNumber(width, 0, 100_000) && browserNumber(height, 0, 100_000) ? { x, y, width, height } : undefined
}

function browserState(value) {
  if (!value || typeof value !== 'object') return undefined
  const { url, title, loading, canGoBack, canGoForward, zoom, crashed, error } = value
  if (typeof url !== 'string' || url.length > 8192 || typeof title !== 'string' || title.length > 256) return undefined
  if (![loading, canGoBack, canGoForward, crashed].every(item => typeof item === 'boolean') || !browserNumber(zoom, 0.25, 5))
    return undefined
  if (error !== null && !(Number.isInteger(error) && error < 0 && error > -1000)) return undefined
  const { viewport, colorScheme, logs } = value
  if (!viewport || typeof viewport !== 'object' || !BROWSER_PRESETS.has(viewport.preset) || typeof viewport.rotated !== 'boolean')
    return undefined
  if (!BROWSER_SCHEMES.has(colorScheme)) return undefined
  if (!logs || typeof logs !== 'object' || ![logs.errors, logs.warnings, logs.failed].every(browserCount)) return undefined
  const { opener = 'person', control = null, activity = null, externalOrigin, agentAllowed } = value
  if (!['agent', 'person'].includes(opener) || ![null, 'agent', 'person'].includes(control)) return undefined
  if (activity !== null && (typeof activity !== 'string' || activity.length > 200)) return undefined
  if (externalOrigin !== undefined && externalOrigin !== null && (typeof externalOrigin !== 'string' || externalOrigin.length > 512))
    return undefined
  if (
    value.icon !== undefined
    && (typeof value.icon !== 'string' || value.icon.length > 5600 || !/^data:image\/png;base64,[a-z0-9+/]+=*$/i.test(value.icon))
  )
    return undefined
  if (value.persistent !== undefined && value.persistent !== true) return undefined
  if (agentAllowed !== undefined && typeof agentAllowed !== 'boolean') return undefined
  return {
    url,
    title,
    loading,
    canGoBack,
    canGoForward,
    zoom,
    crashed,
    error,
    viewport: { preset: viewport.preset, rotated: viewport.rotated },
    colorScheme,
    ...(value.certificate
    && typeof value.certificate.origin === 'string'
    && value.certificate.origin.length <= 512
    && /^[a-f0-9-]{36}$/.test(value.certificate.id)
    && /^(?:[A-F0-9]{2}:){31}[A-F0-9]{2}$/.test(value.certificate.fingerprint)
      ? { certificate: { id: value.certificate.id, origin: value.certificate.origin, fingerprint: value.certificate.fingerprint } }
      : {}),
    ...(value.localException === true ? { localException: true } : {}),
    ...(value.dialog
    && ['alert', 'prompt', 'confirm'].includes(value.dialog.kind)
    && /^[a-f0-9-]{36}$/.test(value.dialog.id)
    && typeof value.dialog.origin === 'string'
    && value.dialog.origin.length <= 512
    && typeof value.dialog.message === 'string'
    && value.dialog.message.length <= 1024
      ? { dialog: { id: value.dialog.id, kind: value.dialog.kind, origin: value.dialog.origin, message: value.dialog.message } }
      : {}),
    ...(['waiting', 'filled', 'unknown', 'stale', 'expired'].includes(value.inputState) ? { inputState: value.inputState } : {}),
    ...(Number.isSafeInteger(value.protectedUntil) && value.protectedUntil > 0 ? { protectedUntil: value.protectedUntil } : {}),
    ...(value.parked === true ? { parked: true } : {}),
    ...(value.schemePaused === true ? { schemePaused: true } : {}),
    logs: { errors: logs.errors, warnings: logs.warnings, failed: logs.failed },
    opener,
    control,
    activity,
    ...(externalOrigin !== undefined ? { externalOrigin } : {}),
    ...(value.icon ? { icon: value.icon } : {}),
    ...(value.persistent ? { persistent: true } : {}),
    ...(agentAllowed !== undefined ? { agentAllowed } : {}),
  }
}

/** A tab's state, a notice (with the permission or the reason it names), panel reveal, or its end; anything else is dropped. */
function browserEvent(value) {
  if (!value || typeof value !== 'object') return undefined
  if (value.type === 'reveal-panel') {
    const sessionId = browserSession(value.sessionId)
    const tabId = value.tabId === undefined ? undefined : browserTab(value.tabId)?.tabId
    if (!sessionId || (value.tabId !== undefined && !tabId)) return undefined
    return { type: 'reveal-panel', sessionId, ...(tabId ? { tabId } : {}) }
  }
  if (typeof value.tabId !== 'string' || !BROWSER_TAB.test(value.tabId)) return undefined
  const tabId = value.tabId
  if (value.type === 'command' && ['find', 'address', 'pick'].includes(value.command))
    return { type: 'command', tabId, command: value.command }
  if (value.type === 'matches' && browserCount(value.count) && browserCount(value.active) && value.active <= value.count)
    return { type: 'matches', tabId, count: value.count, active: value.active }
  if (value.type === 'closed' || value.type === 'hidden' || value.type === 'reveal') return { type: value.type, tabId }
  if (value.type === 'state') {
    const state = browserState(value.state)
    return state ? { type: 'state', tabId, state } : undefined
  }
  if (value.type === 'opened') {
    const state = browserState(value.state)
    const projectId = browserProject(value.projectId)
    const sessionId = browserSession(value.sessionId)
    return state && projectId && sessionId ? { type: 'opened', tabId, projectId, sessionId, state } : undefined
  }
  if (value.type !== 'notice' || !BROWSER_NOTICES.has(value.notice)) return undefined
  const detail = typeof value.detail === 'string' && /^[A-Za-z][A-Za-z-]{0,39}$/.test(value.detail) ? value.detail : undefined
  return { type: 'notice', tabId, notice: value.notice, ...(detail ? { detail } : {}) }
}

/** The disk paths of dropped File objects; anything that is not a File backed by a file on disk drops the whole set. */
function diskPaths(files) {
  let list
  try {
    list = Array.from(files ?? [])
  } catch {
    return []
  }
  if (list.length === 0 || list.length > FOLDER_LIMIT) return []
  const paths = []
  for (const file of list) {
    let path = ''
    try {
      // '' for a File that no file on disk backs (one the page made itself); a throw for anything that is not a File.
      path = webUtils.getPathForFile(file)
    } catch {
      return []
    }
    if (typeof path !== 'string' || !path) return []
    paths.push(path)
  }
  return paths
}

// `computers`: the computers this app reaches (computers.cjs). Only this checked view crosses: hostIds, names, states,
// times and versions, and on this Mac's own page each address, an addition in progress and what waits on each other
// computer (session IDs, titles, kinds and times, and how many run). Never a link, a code, a credential or a message:
// main reads a link from the clipboard or a code file itself.
const HOST_ID = /^[a-z2-7]{52}$/
const COMPUTER_STATES = new Set([
  'online',
  'connecting',
  'offline',
  'stopping',
  'sleeping',
  'revoked',
  'wrong-host',
  'cert-error',
  'cert-changed',
  'outdated',
])
const HOST_STATE_REASONS = new Set(['restart', 'update', 'sleep', 'shutdown', 'credential-missing'])
const ADD_STAGES = new Set(['ssh', 'checking', 'waiting'])
const SSH_PROMPT_ID = /^ask_[1-9][0-9]{0,5}$/
const SSH_KEY_FINGERPRINT = /^(?:[A-Z0-9-]+ )?(?:SHA256:[A-Za-z0-9+/=]{20,64}|(?:MD5:)?[0-9a-fA-F]{2}(?::[0-9a-fA-F]{2}){15})$/
const SSH_AUTH_KINDS = new Set(['password', 'passphrase', 'otp'])
const SSH_PHASES = new Set(['runtime', 'transfer', 'starting', 'key', 'pairing'])
const HOST_RELEASE = /^\d{1,6}\.\d{1,6}\.\d{1,6}(?:-[0-9a-zA-Z.-]{1,32})?$/u
function sshPromptView(value) {
  if (!value || typeof value !== 'object' || typeof value.id !== 'string' || !SSH_PROMPT_ID.test(value.id)) return undefined
  if (value.kind === 'host-key') {
    if (typeof value.keyFingerprint !== 'string' || !SSH_KEY_FINGERPRINT.test(value.keyFingerprint)) return undefined
    return { id: value.id, kind: 'host-key', keyFingerprint: value.keyFingerprint }
  }
  if (value.kind === 'start-host' || value.kind === 'restart-host') return { id: value.id, kind: value.kind }
  if (value.kind === 'macos-install') {
    if (value.retry !== undefined && typeof value.retry !== 'boolean') return undefined
    return { id: value.id, kind: 'macos-install', ...(value.retry === true ? { retry: true } : {}) }
  }
  if (value.kind === 'install' || value.kind === 'update') {
    if (
      !['x64', 'arm64'].includes(value.arch)
      || !matches(value.version, HOST_RELEASE)
      || (value.previousVersion !== undefined && (value.kind !== 'update' || !matches(value.previousVersion, HOST_RELEASE)))
      || (value.runtime !== undefined && !matches(value.runtime, HOST_RELEASE))
      || !Number.isSafeInteger(value.bytes)
      || value.bytes <= 0
      || value.bytes > 96 * 1024 * 1024
    )
      return undefined
    return {
      id: value.id,
      kind: value.kind,
      arch: value.arch,
      version: value.version,
      bytes: value.bytes,
      ...(value.previousVersion ? { previousVersion: value.previousVersion } : {}),
      ...(value.runtime ? { runtime: value.runtime } : {}),
      ...(value.systemdAvailable === true ? { systemdAvailable: true } : {}),
      ...(value.dropsBundledWeb === true ? { dropsBundledWeb: true } : {}),
    }
  }
  if (!SSH_AUTH_KINDS.has(value.kind)) return undefined
  if (value.retry !== undefined && typeof value.retry !== 'boolean') return undefined
  if (value.canBootstrapKey !== undefined && typeof value.canBootstrapKey !== 'boolean') return undefined
  return {
    id: value.id,
    kind: value.kind,
    ...(value.retry === true ? { retry: true } : {}),
    ...(value.canBootstrapKey === true ? { canBootstrapKey: true } : {}),
  }
}
/** An SSH alias as main offers it (ALIAS in ssh-computers.cjs), and the user and host name shown under it. */
const SSH_ALIAS = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/
const SSH_HOST_NAME = /^[A-Za-z0-9._:-]{1,253}$/
const SSH_USER = /^[A-Za-z0-9._][A-Za-z0-9._-]{0,63}$/
const SSH_TARGET = /^(?:[A-Za-z0-9._][A-Za-z0-9._-]{0,63}@)?(?:\[[0-9a-fA-F:]+\]|[A-Za-z0-9][A-Za-z0-9._-]{0,252})(?::[1-9][0-9]{0,4})?$/
function sshTargetText(value) {
  if (!shortText(value, 256) || value.startsWith('-') || !SSH_TARGET.test(value)) return false
  const bracketClose = value.lastIndexOf(']')
  const colon = value.lastIndexOf(':')
  if (colon > 0 && (bracketClose < 0 || colon > bracketClose)) {
    const portText = value.slice(colon + 1)
    if (!/^\d{1,5}$/.test(portText)) return false
    const port = Number(portText)
    if (port < 1 || port > 65535) return false
  }
  return true
}
const SSH_HOST_LIMIT = 64
const FINGERPRINT = /^[A-Z2-7]{4}(?: [A-Z2-7]{4}){4}$/
const ATTENTION_KINDS = new Set(['approval', 'question', 'stuck'])
const ATTENTION_LIMIT = 50
const ROOM_OR_REMOTE_ROOM_ID = /^(?:rm_[A-Za-z0-9_-]{22}|remote:dev_[A-Za-z0-9_-]{22}:rm_[A-Za-z0-9_-]{22})$/
function attentionItem(value, hostId) {
  if (!value || typeof value !== 'object' || value.hostId !== hostId) return undefined
  if (typeof value.taskId !== 'string' || !SESSION_ID.test(value.taskId) || !ATTENTION_KINDS.has(value.kind)) return undefined
  if (!shortText(value.title, 160) || [...value.title].length > 80 || /[\p{C}]/u.test(value.title)) return undefined
  if (!shortText(value.since, 40) || !Number.isFinite(Date.parse(value.since))) return undefined
  if (value.room !== undefined && value.room !== true) return undefined
  if (value.roomId !== undefined && (typeof value.roomId !== 'string' || !ROOM_OR_REMOTE_ROOM_ID.test(value.roomId))) return undefined
  return {
    hostId,
    taskId: value.taskId,
    title: value.title,
    kind: value.kind,
    since: value.since,
    ...(value.room === true ? { room: true } : {}),
    ...(typeof value.roomId === 'string' ? { roomId: value.roomId } : {}),
  }
}
const httpsOriginText = value => {
  if (!shortText(value, 512)) return false
  try {
    const url = new URL(value)
    return url.protocol === 'https:' && url.origin === value
  } catch {
    return false
  }
}
const SESSION_STATUSES = new Set(['waiting', 'running', 'failed', 'idle'])
const SESSION_LIMIT = 60
const oneLine = (value, limit) => shortText(value, limit * 2) && [...value].length <= limit && !/[\p{C}]/u.test(value)
const ROOM_ID = /^rm_[A-Za-z0-9_-]{22}$/
const matches = (value, pattern) => typeof value === 'string' && pattern.test(value)
function destinationOf(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return
  const { kind } = value
  switch (kind) {
    case 'session':
      if (!matches(value.taskId, SESSION_ID)) return
      return { kind, taskId: value.taskId, ...(matches(value.messageId, SESSION_ID) ? { messageId: value.messageId } : {}) }
    case 'agent':
      if (!matches(value.agentId, AGENT_ID)) return
      if (value.tab === undefined) return { kind, agentId: value.agentId }
      if (['home', 'code', 'collaboration', 'memory', 'schedules', 'settings'].includes(value.tab))
        return { kind, agentId: value.agentId, tab: value.tab }
      return
    case 'room':
      return matches(value.roomId, ROOM_ID) ? { kind, roomId: value.roomId } : undefined
    case 'new-session':
      if (value.workspaceId === undefined) return { kind }
      return matches(value.workspaceId, PROJECT_ID) ? { kind, workspaceId: value.workspaceId } : undefined
    case 'new-agent':
    case 'add-project':
    // 「需要你」 as it stands: which of its rows is chosen is the page's own.
    case 'inbox':
      return { kind }
    case 'settings':
      if (['workspaces', 'engines', 'providers'].includes(value.section)) return { kind, section: value.section }
      return
    case 'space':
      if (value.space === 'code' || value.space === 'agents') return { kind, space: value.space }
  }
}
/** One session of another computer for this Mac's unified list: its ID, title, status word, icon name, time and project only. */
function sessionItem(value) {
  if (!value || typeof value !== 'object' || typeof value.taskId !== 'string' || !SESSION_ID.test(value.taskId)) return undefined
  if (!oneLine(value.title, 80) || !SESSION_STATUSES.has(value.status)) return undefined
  if (!shortText(value.updatedAt, 40) || !Number.isFinite(Date.parse(value.updatedAt))) return undefined
  const item = { taskId: value.taskId, title: value.title, status: value.status, updatedAt: value.updatedAt }
  if (['attention', 'running', 'deliver', 'done'].includes(value.boardGroup)) item.boardGroup = value.boardGroup
  if (matches(value.mark, HARNESS_MARK)) item.mark = value.mark
  if (value.project !== undefined) {
    const project = value.project
    if (!project || typeof project !== 'object' || typeof project.id !== 'string' || !PROJECT_ID.test(project.id)) return undefined
    if (!oneLine(project.name, 80) || project.name.length === 0) return undefined
    item.project = { id: project.id, name: project.name }
  }
  return item
}
const directoryTime = value => shortText(value, 40) && Number.isFinite(Date.parse(value))
function directoryAvatar(value) {
  if (
    !value
    || !['round', 'curly', 'square', 'angle'].includes(value.bracket)
    || !['dot', 'arc', 'oval', 'sleepy'].includes(value.eyes)
    || !['ink', 'slate', 'pine', 'plum', 'wisteria', 'cocoa', 'sand', 'moss', 'mist', 'cobalt', 'teal', 'rose', 'coral'].includes(value.hue)
  )
    return
  const face = { bracket: value.bracket, eyes: value.eyes, hue: value.hue }
  if (
    value.kind === 'matrix'
    && [
      'cat',
      'shiba',
      'bear',
      'rabbit',
      'panda',
      'orca',
      'owl',
      'fox',
      'duck',
      'penguin',
      'octo',
      'ghost',
      'sprout',
      'cloud',
      'heart',
      'invader',
      'mech',
      'visor',
      'astro',
      'brackets',
      'terminal',
      'shield',
      'radar',
      'branch',
      'bug',
      'rocket',
      'book',
      'compass',
      'spark',
      'bell',
      'globe',
      'bolt',
    ].includes(value.icon)
  )
    return { kind: 'matrix', ...face, icon: value.icon, tone: value.tone === 'tint' ? 'tint' : 'spark' }
  if (value.kind === 'face') return { kind: 'face', ...face }
}
function directoryItems(value, kind) {
  if (!Array.isArray(value) || value.length > 256) return
  const result = []
  const seen = new Set()
  for (const row of value) {
    const id = row?.id
    if (!matches(id, kind === 'projects' ? PROJECT_ID : kind === 'rooms' ? ROOM_ID : AGENT_ID) || seen.has(id)) return
    seen.add(id)
    const name = kind === 'rooms' ? row.title : row.name
    if (!oneLine(name, 80) || !name) return
    if (kind === 'projects') {
      if (id !== 'default') result.push({ id, name })
      continue
    }
    if (!SESSION_STATUSES.has(row.status)) return
    const status = {
      status: row.status,
      ...(directoryTime(row.lastReplyAt) ? { lastReplyAt: row.lastReplyAt } : {}),
      ...(directoryTime(row.updatedAt) ? { updatedAt: row.updatedAt } : {}),
    }
    if (kind === 'rooms') {
      if (!status.updatedAt) return
      result.push({ id, title: name, ...status })
      continue
    }
    if (typeof row.available !== 'boolean') return
    const avatar = directoryAvatar(row.avatar)
    const count = row.activeCodeCount
    result.push({
      id,
      name,
      ...status,
      available: row.available,
      ...(avatar ? { avatar } : {}),
      ...(Number.isSafeInteger(count) && count >= 0 && count <= 100_000 ? { activeCodeCount: count } : {}),
    })
  }
  return result
}
function computerItem(value, full) {
  if (!value || typeof value !== 'object' || typeof value.hostId !== 'string' || !HOST_ID.test(value.hostId)) return undefined
  if (!shortText(value.name, 90) || value.name.length === 0 || typeof value.local !== 'boolean' || !COMPUTER_STATES.has(value.state))
    return undefined
  const item = { hostId: value.hostId, name: value.name, local: value.local, state: value.state }
  if (value.lastSeenAt !== undefined) {
    if (!shortText(value.lastSeenAt, 40)) return undefined
    item.lastSeenAt = value.lastSeenAt
  }
  if (value.version !== undefined) {
    if (!shortText(value.version, 48)) return undefined
    item.version = value.version
  }
  if (value.reason !== undefined) {
    if (!HOST_STATE_REASONS.has(value.reason)) return undefined
    item.reason = value.reason
  }
  if (value.origin !== undefined) {
    if (!httpsOriginText(value.origin)) return undefined
    item.origin = value.origin
  }
  if (value.sshTarget !== undefined) {
    if (!sshTargetText(value.sshTarget)) return undefined
    item.sshTarget = value.sshTarget
    if (full && value.sshAllowed === true && value.state === 'online') item.sshAllowed = true
    if (full && ['temporary', 'key-unverified'].includes(value.sshAuth)) item.sshAuth = value.sshAuth
  }
  // What waits there comes from that computer's Host: anything malformed drops it for that computer alone, never the list.
  const waiting =
    !value.local && Array.isArray(value.waiting) && value.waiting.length <= ATTENTION_LIMIT
      ? value.waiting.map(entry => attentionItem(entry, item.hostId))
      : undefined
  const running = value.running === undefined || (Number.isSafeInteger(value.running) && value.running >= 0 && value.running <= 100_000)
  if (waiting && !waiting.some(entry => entry === undefined) && running) {
    item.waiting = waiting
    if (value.running !== undefined) item.running = value.running
  }
  // That computer's sessions: anything malformed drops them for that computer alone.
  const sessions =
    !value.local && Array.isArray(value.sessions) && value.sessions.length <= SESSION_LIMIT ? value.sessions.map(sessionItem) : undefined
  if (sessions && !sessions.some(entry => entry === undefined)) item.sessions = sessions
  if (full && !value.local && value.directoryVersion === 1 && value.state !== 'revoked') {
    item.directoryVersion = 1
    if (Number.isSafeInteger(value.generation) && value.generation > 0) item.generation = value.generation
    item.canRun = value.canRun === true
    if (typeof value.canDeliverAgent === 'boolean') item.canDeliverAgent = value.canDeliverAgent
    if (value.hasMoreSessions === true) item.hasMoreSessions = true
    if (Number.isSafeInteger(value.apiVersion) && value.apiVersion > 0) item.apiVersion = value.apiVersion
    if (value.uiMode === 'bundled' || value.uiMode === 'headless') item.uiMode = value.uiMode
    if (['enabled', 'enabled-no-linger', 'skipped-external', 'unavailable', 'failed'].includes(value.systemdStatus))
      item.systemdStatus = value.systemdStatus
    if (value.reachability && typeof value.reachability === 'object') {
      item.reachability = {
        relayConfigured: value.reachability.relayConfigured === true,
        relayConnected: value.reachability.relayConnected === true,
        pushConfigured: value.reachability.pushConfigured === true,
        ...(typeof value.reachability.phonePaired === 'boolean' ? { phonePaired: value.reachability.phonePaired } : {}),
        ...(typeof value.reachability.phoneAlerts === 'boolean' ? { phoneAlerts: value.reachability.phoneAlerts } : {}),
      }
    }
    if (typeof value.timezone === 'string' && /^[A-Za-z0-9_/+.-]{1,64}$/u.test(value.timezone)) item.timezone = value.timezone
    for (const key of ['projects', 'agents', 'rooms']) {
      const rows = directoryItems(value[key], key)
      if (rows) item[key] = rows
    }
    if (Array.isArray(value.schedules) && value.schedules.length <= 64) {
      const schedules = []
      let valid = true
      for (const row of value.schedules) {
        if (
          !row
          || typeof row !== 'object'
          || typeof row.id !== 'string'
          || !/^[A-Za-z0-9_-]{1,80}$/u.test(row.id)
          || !oneLine(row.name, 80)
          || !row.name
          || !matches(row.customAgentId, AGENT_ID)
          || !oneLine(row.agentName, 80)
          || !row.agentName
          || typeof row.enabled !== 'boolean'
          || !['off', 'ready', 'running', 'paused'].includes(row.state)
        ) {
          valid = false
          break
        }
        schedules.push({
          id: row.id,
          name: row.name,
          customAgentId: row.customAgentId,
          agentName: row.agentName,
          enabled: row.enabled,
          state: row.state,
          ...(directoryTime(row.nextRunAt) ? { nextRunAt: row.nextRunAt } : {}),
          ...(directoryTime(row.lastRunAt) ? { lastRunAt: row.lastRunAt } : {}),
          ...(['running', 'waiting', 'completed', 'failed', 'cancelled', 'interrupted', 'unknown', 'missed', 'skipped'].includes(
            row.lastRunState,
          )
            ? { lastRunState: row.lastRunState }
            : {}),
        })
      }
      if (valid) item.schedules = schedules
    }
  }
  return item
}
function computersView(value, full) {
  if (!value || typeof value !== 'object' || !Array.isArray(value.computers) || value.computers.length > 17) return undefined
  const computers = value.computers.map(item => computerItem(item, full))
  if (computers.some(item => item === undefined)) return undefined
  // Another computer's page never holds what waits elsewhere, whatever arrives.
  if (!full)
    for (const item of computers) {
      delete item.sshTarget
      delete item.origin
      delete item.waiting
      delete item.running
      delete item.sessions
    }
  const view = { computers }
  if (full && value.complete === true) view.complete = true
  if (value.problem !== undefined) {
    if (value.problem !== 'credentials') return undefined
    view.problem = 'credentials'
  }
  if (value.adding !== undefined) {
    const adding = value.adding
    if (adding === null) view.adding = null
    else if (
      adding
      && typeof adding === 'object'
      && ADD_STAGES.has(adding.stage)
      && (adding.alias === undefined || (typeof adding.alias === 'string' && SSH_ALIAS.test(adding.alias)))
      && (adding.sshTarget === undefined || sshTargetText(adding.sshTarget))
      // Over SSH there is no address while ssh runs; afterwards there is an HTTPS address or an SSH target.
      && (adding.stage === 'ssh'
        ? adding.origin === undefined && (adding.alias !== undefined || adding.sshTarget !== undefined)
        : adding.origin !== undefined
          ? httpsOriginText(adding.origin)
          : adding.alias !== undefined || adding.sshTarget !== undefined)
      && (adding.fingerprint === undefined || (typeof adding.fingerprint === 'string' && FINGERPRINT.test(adding.fingerprint)))
      && (adding.prompt === undefined || (adding.stage === 'ssh' && sshPromptView(adding.prompt) !== undefined))
    ) {
      const prompt = adding.prompt !== undefined ? sshPromptView(adding.prompt) : undefined
      view.adding = {
        stage: adding.stage,
        ...(adding.origin ? { origin: adding.origin } : {}),
        ...(adding.alias ? { alias: adding.alias } : {}),
        ...(adding.sshTarget ? { sshTarget: adding.sshTarget } : {}),
        ...(matches(adding.managing, HOST_ID) ? { managing: adding.managing } : {}),
        ...(SSH_PHASES.has(adding.step) ? { step: adding.step } : {}),
        ...(Number.isInteger(adding.percent) && adding.percent >= 0 && adding.percent <= 100 ? { percent: adding.percent } : {}),
        ...(adding.fingerprint ? { fingerprint: adding.fingerprint } : {}),
        ...(prompt ? { prompt } : {}),
      }
    } else return undefined
  }
  return view
}
/** main's SSH aliases, each an alias, maybe a user and a host name, and whether it looks like a code host (hidden); anything else makes the list empty. */
function sshHostsView(value) {
  if (!value || typeof value !== 'object' || !Array.isArray(value.hosts) || value.hosts.length > SSH_HOST_LIMIT) return []
  const hosts = []
  for (const item of value.hosts) {
    if (!item || typeof item !== 'object' || typeof item.alias !== 'string' || !SSH_ALIAS.test(item.alias)) return []
    if (item.hostName !== undefined && (typeof item.hostName !== 'string' || !SSH_HOST_NAME.test(item.hostName))) return []
    if (item.user !== undefined && (typeof item.user !== 'string' || !SSH_USER.test(item.user))) return []
    if (item.hidden !== undefined && item.hidden !== true) return []
    hosts.push({
      alias: item.alias,
      ...(item.user ? { user: item.user } : {}),
      ...(item.hostName ? { hostName: item.hostName } : {}),
      ...(item.hidden ? { hidden: true } : {}),
    })
  }
  return hosts
}
const SSH_READINESS_CLI = new Set(['bundled', 'linked', 'unlinked', 'occupied', 'host-mismatch', 'runtime-incompatible', 'unavailable'])
const DISCOVERED_SSH_HOST = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.local$/iu
function discoveredSshHostsView(value) {
  if (!value || typeof value !== 'object' || !Array.isArray(value.hosts) || value.hosts.length > 16) return []
  const hosts = []
  for (const item of value.hosts) {
    if (!item || typeof item !== 'object') return []
    if (!oneLine(item.name, 64) || item.name.trim().length === 0) return []
    if (typeof item.hostName !== 'string' || !DISCOVERED_SSH_HOST.test(item.hostName)) return []
    if (!Number.isInteger(item.port) || item.port < 1 || item.port > 65535) return []
    if (!sshTargetText(item.target)) return []
    hosts.push({
      name: item.name,
      hostName: item.hostName,
      port: item.port,
      target: item.target,
    })
  }
  return hosts
}
function sshReadinessState(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  if (value.remoteLogin !== 'on' && value.remoteLogin !== 'off') return undefined
  if (!SSH_READINESS_CLI.has(value.cli)) return undefined
  if (!Array.isArray(value.targets) || value.targets.length > 4 || !value.targets.every(sshTargetText)) return undefined
  return {
    remoteLogin: value.remoteLogin,
    cli: value.cli,
    targets: [...value.targets],
  }
}

/** A refusal or an outcome from main, as plain fields. */
function computerResult(value) {
  if (!value || typeof value !== 'object' || typeof value.ok !== 'boolean') return { ok: false, error: 'failed', message: '' }
  if (value.ok)
    return {
      ok: true,
      ...(typeof value.hostId === 'string' && HOST_ID.test(value.hostId) ? { hostId: value.hostId } : {}),
      ...(typeof value.revokedThere === 'boolean' ? { revokedThere: value.revokedThere } : {}),
      ...(value.keyLeftThere === true ? { keyLeftThere: true } : {}),
      ...(['current', 'installed'].includes(value.update) ? { update: value.update } : {}),
      ...(['enabled', 'enabled-no-linger', 'skipped-external', 'unavailable', 'failed'].includes(value.systemdStatus)
        ? { systemdStatus: value.systemdStatus }
        : {}),
      ...(value.uiReloadRequired === true ? { uiReloadRequired: true } : {}),
    }
  return {
    ok: false,
    error: typeof value.error === 'string' && /^[a-z0-9-]{1,40}$/.test(value.error) ? value.error : 'failed',
    message: shortText(value.message, 200) ? value.message : '',
  }
}
function sshToolsApi() {
  const port = n => Number.isSafeInteger(n) && n >= 1 && n <= 65535
  const terminal = /^[0-9a-f-]{36}$/u
  const project = value => value === undefined || matches(value, /^[a-zA-Z0-9_-]{1,64}$/u)
  const reject = () => Promise.resolve({ ok: false, error: 'invalid-input', message: '' })
  const call = async request => {
    const response = await ipcRenderer.invoke('latch:computers:ssh-action', request)
    if (!response?.ok || !response.ports) return computerResult(response)
    if (
      !Array.isArray(response.ports)
      || response.ports.length > 8
      || !response.ports.every(p => port(p?.localPort) && port(p?.remotePort))
    )
      return reject()
    return { ok: true, ports: response.ports.map(({ localPort, remotePort }) => ({ localPort, remotePort })) }
  }
  return Object.freeze({
    show: (hostId, projectId) =>
      matches(hostId, HOST_ID) && project(projectId)
        ? ipcRenderer.invoke('latch:computers:ssh-show', hostId, projectId).then(computerResult)
        : reject(),
    start: (id, hostId, projectId, cols, rows) =>
      matches(id, terminal) && matches(hostId, HOST_ID) && project(projectId) && Number.isInteger(cols) && Number.isInteger(rows)
        ? call({ op: 'start', id, hostId, projectId, cols, rows })
        : reject(),
    close: id => (matches(id, terminal) ? call({ op: 'close', id }) : reject()),
    input: (id, bytes) =>
      matches(id, terminal) && bytes instanceof Uint8Array && bytes.length <= 65536 ? call({ op: 'input', id, bytes }) : reject(),
    size: (id, cols, rows) =>
      matches(id, terminal) && Number.isInteger(cols) && Number.isInteger(rows) ? call({ op: 'size', id, cols, rows }) : reject(),
    ack: (id, sequence) => (matches(id, terminal) && Number.isSafeInteger(sequence) ? call({ op: 'ack', id, sequence }) : reject()),
    ports: (op, hostId, remotePort) =>
      matches(hostId, HOST_ID) && (op === 'list' || (['forward', 'remove', 'visit'].includes(op) && port(remotePort)))
        ? call({ op, hostId, remotePort })
        : reject(),
    subscribe: callback => {
      if (typeof callback !== 'function') return () => {}
      const listener = (_event, value) => {
        if (!value || !matches(value.hostId, HOST_ID)) return
        const { type, hostId, projectId, id, bytes, sequence, code } = value
        if (type === 'show' && project(projectId)) callback({ type, hostId, projectId })
        if (!matches(id, terminal)) return
        if (type === 'output' && bytes instanceof Uint8Array && bytes.length <= 65536 && Number.isSafeInteger(sequence))
          callback({ type, hostId, id, bytes, sequence })
        if (type === 'exit' && Number.isInteger(code)) callback({ type, hostId, id, code })
      }
      ipcRenderer.on('latch:computers:ssh-tool-event', listener)
      return () => ipcRenderer.removeListener('latch:computers:ssh-tool-event', listener)
    },
  })
}

function computersApi(full) {
  const api = {
    list: () => ipcRenderer.invoke('latch:computers:list').then(value => computersView(value, full)),
    /** Main pushes each change; returns the function that stops listening. */
    subscribe: callback => {
      if (typeof callback !== 'function') return () => {}
      const listener = (_event, value) => {
        const view = computersView(value, full)
        if (view) callback(view)
      }
      ipcRenderer.on('latch:computers:changed', listener)
      return () => ipcRenderer.removeListener('latch:computers:changed', listener)
    },
    /**
     * Opens (or brings forward) that computer's window; on this Mac's page, with `taskId`, on a session main last saw
     * waiting there.
     */
    open: (hostId, taskId) =>
      typeof hostId === 'string' && HOST_ID.test(hostId)
        ? ipcRenderer
            .invoke('latch:computers:open', hostId, ...(full && typeof taskId === 'string' && SESSION_ID.test(taskId) ? [taskId] : []))
            .then(computerResult)
        : Promise.resolve(computerResult(undefined)),
  }
  /** 新会话 on that computer: its start screen comes forward, carrying an optional plain-text draft. */
  api.start = (hostId, draftText) => {
    if (typeof hostId !== 'string' || !HOST_ID.test(hostId) || (draftText !== undefined && typeof draftText !== 'string'))
      return Promise.resolve(computerResult(undefined))
    const draft = typeof draftText === 'string' && draftText.trim().length > 0 ? draftText.slice(0, START_DRAFT_LIMIT) : undefined
    return (
      draft !== undefined ? ipcRenderer.invoke('latch:computers:start', hostId, draft) : ipcRenderer.invoke('latch:computers:start', hostId)
    ).then(computerResult)
  }
  /** Another window asked this one to show its start screen. */
  api.subscribeStart = callback => {
    if (typeof callback !== 'function') return () => {}
    const deliver = (target, draft) => {
      if (target === true) {
        if (draft !== undefined) callback(undefined, draft)
        else callback()
      } else callback(target)
    }
    const listener = (_event, value, draftValue) => {
      const target = startTarget(value)
      if (target !== undefined) deliver(target, target === true ? validStartDraft(draftValue) : undefined)
    }
    ipcRenderer.removeListener('latch:computers:start-here', holdEarlyStart)
    ipcRenderer.on('latch:computers:start-here', listener)
    if (earlyStart !== undefined) {
      const held = earlyStart
      earlyStart = undefined
      deliver(held.target, held.draft)
    }
    return () => ipcRenderer.removeListener('latch:computers:start-here', listener)
  }
  if (!full) ipcRenderer.on('latch:computers:session', holdEarlyRemoteSession)
  if (!full)
    /**
     * A session of this page's own Host that main was asked to open (from this Mac's 需要你 or a notification); one
     * that arrives before the page subscribes waits for the first subscriber.
     */
    api.subscribeSession = callback => {
      if (typeof callback !== 'function') return () => {}
      const listener = (_event, sessionId, messageId) => {
        if (typeof sessionId === 'string' && SESSION_ID.test(sessionId)) {
          if (typeof messageId === 'string' && SESSION_ID.test(messageId)) callback(sessionId, messageId)
          else callback(sessionId)
        }
      }
      ipcRenderer.removeListener('latch:computers:session', holdEarlyRemoteSession)
      ipcRenderer.on('latch:computers:session', listener)
      const early = earlyRemoteSession
      earlyRemoteSession = undefined
      if (early !== undefined) listener(undefined, early.sessionId, early.messageId)
      return () => ipcRenderer.removeListener('latch:computers:session', listener)
    }
  if (full) {
    api.olderSessions = async (hostId, after) => {
      if (!matches(hostId, HOST_ID) || !matches(after, SESSION_ID)) return
      const page = await ipcRenderer.invoke('latch:computers:older', hostId, after)
      if (!page || !Array.isArray(page.items) || page.items.length > SESSION_LIMIT || typeof page.hasMore !== 'boolean') return
      const items = page.items.map(sessionItem)
      if (items.every(Boolean)) return { items, hasMore: page.hasMore }
    }
    /** Looks at a computer that is not answering now, not at its next turn. The list brings what it found. */
    api.retryComputer = hostId =>
      matches(hostId, HOST_ID)
        ? ipcRenderer.invoke('latch:computers:retry', hostId).then(computerResult)
        : Promise.resolve(computerResult(undefined))
    /** Choosing returns only the one assistant picked in the native menu. Opening never takes a free-form route. */
    api.pickWorkAgent = hostId =>
      typeof hostId === 'string' && HOST_ID.test(hostId)
        ? ipcRenderer.invoke('latch:computers:work-agent', hostId).then(value => {
            if (value?.ok !== true || (value.hostId === undefined && value.agentId === undefined)) return computerResult(value)
            return value.hostId === hostId && validWorkAgent(value.agentId)
              ? { ok: true, hostId, agentId: value.agentId }
              : computerResult(undefined)
          })
        : Promise.resolve(computerResult(undefined))
    api.openWorkAgent = (hostId, agentId, owner) =>
      typeof hostId === 'string' && HOST_ID.test(hostId) && validWorkAgent(agentId) && validWorkAgent(owner)
        ? ipcRenderer.invoke('latch:computers:work-agent', hostId, agentId, owner).then(computerResult)
        : Promise.resolve(computerResult(undefined))
    const workPost = (action, itemId, value) =>
      typeof itemId === 'string' && /^itm_[A-Za-z0-9_-]{22}$/u.test(itemId)
        ? ipcRenderer.invoke('latch:computers:work-post', action, itemId, value).then(computerResult)
        : Promise.resolve(computerResult(undefined))
    api.delegateWorkPost = (itemId, input) => {
      if (!input || typeof input !== 'object') return Promise.resolve(computerResult(undefined))
      const { requestId, text, customAgentId, hostId, agentId } = input
      return workPost('delegate', itemId, { requestId, text, customAgentId, hostId, agentId })
    }
    api.retryWorkPost = (itemId, postId) => workPost('retry', itemId, postId)
    api.refreshWorkPost = (itemId, postId) => workPost('refresh', itemId, postId)
    api.openWorkPost = (itemId, postId) => workPost('open', itemId, postId)
    const roomTurn = (action, roomId, value) =>
      typeof roomId === 'string' && /^rm_[A-Za-z0-9_-]{22}$/u.test(roomId)
        ? ipcRenderer.invoke('latch:computers:room-turn', action, roomId, value).then(computerResult)
        : Promise.resolve(computerResult(undefined))
    api.dispatchRoomTurns = (roomId, messageIds) => {
      if (!Array.isArray(messageIds) || messageIds.length === 0 || messageIds.length > 8) return Promise.resolve(computerResult(undefined))
      const valid = messageIds.every(id => typeof id === 'string' && /^rmsg_[A-Za-z0-9_-]{16,32}$/u.test(id))
      return valid ? roomTurn('dispatch', roomId, messageIds) : Promise.resolve(computerResult(undefined))
    }
    api.retryRoomTurn = (roomId, messageId) => roomTurn('retry', roomId, messageId)
    api.refreshRoomTurn = (roomId, messageId) => roomTurn('refresh', roomId, messageId)
    api.openRoomTurn = (roomId, messageId) => roomTurn('open', roomId, messageId)
    api.cancelRoomTurn = (roomId, messageId) => roomTurn('cancel', roomId, messageId)
    api.syncRoomTurns = () => ipcRenderer.invoke('latch:computers:room-turn', 'sync').then(computerResult)
    /** Inspects available Harnesses, workspaces (with on-demand repo keys/HEAD), Agents, and reachability on a paired remote computer. */
    api.inspectCloudHandoff = (hostId, sourceWorkspaceId) =>
      matches(hostId, HOST_ID)
        ? ipcRenderer
            .invoke('latch:computers:cloud-handoff', 'inspect', {
              hostId,
              ...(typeof sourceWorkspaceId === 'string' && PROJECT_ID.test(sourceWorkspaceId) ? { sourceWorkspaceId } : {}),
            })
            .then(value => {
              if (!value || value.ok !== true || value.hostId !== hostId) return computerResult(value)
              const harnesses = Array.isArray(value.harnesses)
                ? value.harnesses
                    .filter(
                      item =>
                        item
                        && typeof item.id === 'string'
                        && /^[A-Za-z0-9][A-Za-z0-9_.:@+-]{0,127}$/u.test(item.id)
                        && oneLine(item.name, 80)
                        && typeof item.available === 'boolean',
                    )
                    .slice(0, 64)
                    .map(({ id, name, available }) => ({ id, name, available }))
                : []
              const REPO_KEY_RE = /^[a-z0-9.-]{1,100}(?::\d{1,5})?\/[A-Za-z0-9._/-]{1,140}$/u
              const BRANCH_RE = /^[A-Za-z0-9._/@+-]{1,80}$/u
              const COMMIT_RE = /^[0-9a-f]{7,40}$/iu
              const FULL_COMMIT_RE = /^[0-9a-f]{40}$/iu
              const workspaces = Array.isArray(value.workspaces)
                ? value.workspaces
                    .filter(
                      item =>
                        item && typeof item.id === 'string' && PROJECT_ID.test(item.id) && item.id !== 'default' && oneLine(item.name, 80),
                    )
                    .slice(0, 256)
                    .map(item => {
                      const repoKeys = Array.isArray(item.repoKeys)
                        ? item.repoKeys.filter(key => typeof key === 'string' && REPO_KEY_RE.test(key)).slice(0, 4)
                        : []
                      const folders = Array.isArray(item.folders)
                        ? item.folders
                            .filter(f => f && typeof f.id === 'string' && PROJECT_ID.test(f.id) && oneLine(f.name, 80))
                            .slice(0, 8)
                            .map(f => {
                              const fKeys = Array.isArray(f.repoKeys)
                                ? f.repoKeys.filter(key => typeof key === 'string' && REPO_KEY_RE.test(key)).slice(0, 4)
                                : []
                              return {
                                id: f.id,
                                name: f.name,
                                ...(fKeys.length ? { repoKeys: fKeys } : {}),
                                ...(typeof f.branch === 'string' && BRANCH_RE.test(f.branch) ? { branch: f.branch } : {}),
                                ...(typeof f.commit === 'string' && COMMIT_RE.test(f.commit)
                                  ? { commit: f.commit.slice(0, 7).toLowerCase() }
                                  : {}),
                                ...(typeof f.fullCommit === 'string' && FULL_COMMIT_RE.test(f.fullCommit)
                                  ? { fullCommit: f.fullCommit.toLowerCase() }
                                  : {}),
                              }
                            })
                        : []
                      return {
                        id: item.id,
                        name: item.name,
                        ...(repoKeys.length ? { repoKeys } : {}),
                        ...(typeof item.branch === 'string' && BRANCH_RE.test(item.branch) ? { branch: item.branch } : {}),
                        ...(typeof item.commit === 'string' && COMMIT_RE.test(item.commit)
                          ? { commit: item.commit.slice(0, 7).toLowerCase() }
                          : {}),
                        ...(typeof item.fullCommit === 'string' && FULL_COMMIT_RE.test(item.fullCommit)
                          ? { fullCommit: item.fullCommit.toLowerCase() }
                          : {}),
                        ...(folders.length ? { folders } : {}),
                      }
                    })
                : []
              const sourceRepoKeys = Array.isArray(value.sourceRepoKeys)
                ? value.sourceRepoKeys.filter(key => typeof key === 'string' && REPO_KEY_RE.test(key)).slice(0, 4)
                : []
              const agents = Array.isArray(value.agents)
                ? value.agents
                    .filter(item => item && validWorkAgent(item.id) && oneLine(item.name, 80))
                    .slice(0, 64)
                    .map(({ id, name }) => ({ id, name }))
                : []
              return {
                ok: true,
                hostId,
                canRun: value.canRun === true,
                harnesses,
                ...(typeof value.defaultHarnessId === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:@+-]{0,127}$/u.test(value.defaultHarnessId)
                  ? { defaultHarnessId: value.defaultHarnessId }
                  : {}),
                workspaces,
                ...(sourceRepoKeys.length ? { sourceRepoKeys } : {}),
                agents,
                canDeliverAgent: value.canDeliverAgent === true,
                ...(value.reachability && typeof value.reachability === 'object'
                  ? {
                      reachability: {
                        relayConfigured: value.reachability.relayConfigured === true,
                        relayConnected: value.reachability.relayConnected === true,
                        pushConfigured: value.reachability.pushConfigured === true,
                        ...(typeof value.reachability.phonePaired === 'boolean' ? { phonePaired: value.reachability.phonePaired } : {}),
                        ...(typeof value.reachability.phoneAlerts === 'boolean' ? { phoneAlerts: value.reachability.phoneAlerts } : {}),
                      },
                    }
                  : {}),
              }
            })
        : Promise.resolve(computerResult(undefined))
    /** Hands off a local session or agent task to a cloud computer after native confirmation. */
    api.cloudHandoff = input => {
      if (!input || typeof input !== 'object' || !matches(input.hostId, HOST_ID)) return Promise.resolve(computerResult(undefined))
      const {
        hostId,
        hostName,
        sourceKey,
        mode,
        requestId,
        text,
        workspaceId,
        expectedFolderId,
        expectedCommit,
        harnessId,
        agentId,
        useWorktree,
        retry,
      } = input
      if (
        (mode !== 'code' && mode !== 'agent')
        || typeof requestId !== 'string'
        || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u.test(requestId)
        || typeof text !== 'string'
        || text.trim().length === 0
        || text.length > 16_000
      )
        return Promise.resolve(computerResult(undefined))
      const payload = {
        hostId,
        ...(typeof hostName === 'string' && hostName.trim().length > 0 && hostName.length <= 120 ? { hostName: hostName.trim() } : {}),
        ...(typeof sourceKey === 'string' && sourceKey.length > 0 && sourceKey.length <= 200 ? { sourceKey } : {}),
        mode,
        requestId,
        text,
        ...(typeof workspaceId === 'string' && PROJECT_ID.test(workspaceId) ? { workspaceId } : {}),
        ...(typeof expectedFolderId === 'string' && PROJECT_ID.test(expectedFolderId) ? { expectedFolderId } : {}),
        ...(typeof expectedCommit === 'string' && /^[0-9a-f]{40}$/iu.test(expectedCommit)
          ? { expectedCommit: expectedCommit.toLowerCase() }
          : {}),
        ...(typeof harnessId === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:@+-]{0,127}$/u.test(harnessId) ? { harnessId } : {}),
        ...(validWorkAgent(agentId) ? { agentId } : {}),
        ...(useWorktree === true ? { useWorktree: true } : {}),
        ...(retry === true ? { retry: true } : {}),
      }
      const VALID_STATUSES = new Set([
        'sending',
        'running',
        'waiting-approval',
        'completed',
        'failed',
        'cancelled',
        'interrupted',
        'unknown',
      ])
      return ipcRenderer.invoke('latch:computers:cloud-handoff', 'handoff', payload).then(value => {
        if (!value || value.ok !== true || value.hostId !== hostId) {
          const base = computerResult(value)
          const rawBaseline = value?.baseline
          const baseline =
            rawBaseline && typeof rawBaseline === 'object'
              ? {
                  ...(typeof rawBaseline.folderId === 'string' && PROJECT_ID.test(rawBaseline.folderId)
                    ? { folderId: rawBaseline.folderId }
                    : {}),
                  ...(typeof rawBaseline.repoKey === 'string'
                  && /^[a-z0-9.-]{1,100}(?::\d{1,5})?\/[A-Za-z0-9._/-]{1,140}$/u.test(rawBaseline.repoKey)
                    ? { repoKey: rawBaseline.repoKey }
                    : {}),
                  ...(typeof rawBaseline.branch === 'string' && /^[A-Za-z0-9._/@+-]{1,80}$/u.test(rawBaseline.branch)
                    ? { branch: rawBaseline.branch }
                    : {}),
                  ...(typeof rawBaseline.commit === 'string' && /^[0-9a-f]{7,40}$/iu.test(rawBaseline.commit)
                    ? { commit: rawBaseline.commit.slice(0, 7).toLowerCase() }
                    : {}),
                  ...(typeof rawBaseline.fullCommit === 'string' && /^[0-9a-f]{40}$/iu.test(rawBaseline.fullCommit)
                    ? { fullCommit: rawBaseline.fullCommit.toLowerCase() }
                    : {}),
                }
              : undefined
          return {
            ...base,
            ...(value?.unknown === true ? { unknown: true } : {}),
            ...(value?.deliveryStatus === 'sending' ? { deliveryStatus: 'sending' } : {}),
            ...(value?.canRetry === true ? { canRetry: true } : {}),
            ...(matches(value?.sessionId, SESSION_ID) ? { sessionId: value.sessionId } : {}),
            ...(baseline && Object.keys(baseline).length ? { baseline } : {}),
          }
        }
        const status = typeof value.status === 'string' && VALID_STATUSES.has(value.status) ? value.status : undefined
        const failure = shortText(value.failure, 240) ? value.failure : undefined
        return {
          ok: true,
          hostId,
          mode: value.mode === 'agent' ? 'agent' : 'code',
          ...(matches(value.sessionId, SESSION_ID) ? { sessionId: value.sessionId } : {}),
          ...(validWorkAgent(value.agentId) ? { agentId: value.agentId } : {}),
          ...(status ? { status } : {}),
          ...(failure ? { failure } : {}),
          ...(value.canRetry === true ? { canRetry: true } : {}),
        }
      })
    }
    const VALID_PENDING_STATES = new Set(['submitting', 'sending', 'unknown', 'done', 'rejected'])
    const VALID_PENDING_STATUSES = new Set([
      'sending',
      'running',
      'waiting-approval',
      'completed',
      'failed',
      'cancelled',
      'interrupted',
      'unknown',
    ])
    const pendingCloudHandoffView = (sourceKey, entry) => {
      if (
        typeof sourceKey !== 'string'
        || sourceKey.length === 0
        || sourceKey.length > 200
        || !entry
        || typeof entry !== 'object'
        || !matches(entry.hostId, HOST_ID)
        || typeof entry.requestId !== 'string'
        || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u.test(entry.requestId)
        || (entry.mode !== 'code' && entry.mode !== 'agent')
        || !VALID_PENDING_STATES.has(entry.state)
        || typeof entry.brief !== 'string'
      )
        return undefined
      return {
        sourceKey,
        requestId: entry.requestId,
        hostId: entry.hostId,
        hostName: shortText(entry.hostName, 80) ? entry.hostName : entry.hostId,
        mode: entry.mode,
        workspaceId: typeof entry.workspaceId === 'string' && PROJECT_ID.test(entry.workspaceId) ? entry.workspaceId : '',
        ...(typeof entry.folderId === 'string' && PROJECT_ID.test(entry.folderId) ? { folderId: entry.folderId } : {}),
        ...(typeof entry.expectedCommit === 'string' && /^[0-9a-f]{40}$/iu.test(entry.expectedCommit)
          ? { expectedCommit: entry.expectedCommit.toLowerCase() }
          : {}),
        harnessId:
          typeof entry.harnessId === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:@+-]{0,127}$/u.test(entry.harnessId) ? entry.harnessId : '',
        agentId: validWorkAgent(entry.agentId) ? entry.agentId : '',
        useWorktree: entry.useWorktree === true,
        brief: entry.brief.slice(0, 16_000),
        state: entry.state,
        error: typeof entry.error === 'string' ? entry.error.slice(0, 240) : '',
        ...(typeof entry.errorCode === 'string' && /^[a-z0-9-]{1,40}$/u.test(entry.errorCode) ? { errorCode: entry.errorCode } : {}),
        ...(typeof entry.canRetry === 'boolean' ? { canRetry: entry.canRetry } : {}),
        ...(matches(entry.sessionId, SESSION_ID) ? { sessionId: entry.sessionId } : {}),
        ...(typeof entry.status === 'string' && VALID_PENDING_STATUSES.has(entry.status) ? { status: entry.status } : {}),
        ...(shortText(entry.failure, 240) ? { failure: entry.failure } : {}),
      }
    }
    /** Reads main-process in-memory pending Cloud Handoff record for `sourceKey` (survives renderer reload without browser storage). */
    api.pendingCloudHandoff = sourceKey => {
      if (typeof sourceKey !== 'string' || sourceKey.length === 0 || sourceKey.length > 200) return Promise.resolve(undefined)
      return ipcRenderer.invoke('latch:computers:cloud-handoff', 'pending', { sourceKey }).then(value => {
        const entry = value?.ok === true ? value.pending : undefined
        return pendingCloudHandoffView(sourceKey, entry)
      })
    }
    /** Subscribes to live main-process Cloud Handoff state transitions so reloaded pages never stay stuck in `submitting`. */
    api.subscribeCloudHandoffPending = callback => {
      if (typeof callback !== 'function') return () => {}
      const listener = (_event, raw) => {
        if (!raw || typeof raw !== 'object') return
        const sourceKey = typeof raw.sourceKey === 'string' && raw.sourceKey.length > 0 && raw.sourceKey.length <= 200 ? raw.sourceKey : ''
        if (!sourceKey) return
        if (raw.pending === null || raw.pending === undefined) {
          callback({ sourceKey, pending: null })
          return
        }
        const pending = pendingCloudHandoffView(sourceKey, raw.pending)
        if (pending) callback({ sourceKey, pending })
      }
      ipcRenderer.on('latch:computers:cloud-handoff-changed', listener)
      return () => ipcRenderer.removeListener('latch:computers:cloud-handoff-changed', listener)
    }
    const cloudHandoffTrailView = (sourceKey, entry) => {
      if (
        !entry
        || typeof entry !== 'object'
        || entry.sourceKey !== sourceKey
        || !matches(entry.hostId, HOST_ID)
        || (entry.mode !== 'code' && entry.mode !== 'agent')
        || typeof entry.at !== 'string'
        || !Number.isFinite(Date.parse(entry.at))
      )
        return undefined
      return {
        sourceKey,
        hostId: entry.hostId,
        hostName: shortText(entry.hostName, 80) ? entry.hostName : entry.hostId,
        mode: entry.mode,
        ...(entry.mode === 'code' && matches(entry.sessionId, SESSION_ID) ? { sessionId: entry.sessionId } : {}),
        ...(entry.mode === 'agent' && validWorkAgent(entry.agentId) ? { agentId: entry.agentId } : {}),
        ...(entry.unconfirmed === true ? { unconfirmed: true } : {}),
        at: entry.at,
      }
    }
    /** Where `sourceKey` was last handed off, kept across restarts; never the brief. */
    api.cloudHandoffTrail = sourceKey => {
      if (typeof sourceKey !== 'string' || sourceKey.length === 0 || sourceKey.length > 200) return Promise.resolve(undefined)
      return ipcRenderer
        .invoke('latch:computers:cloud-handoff', 'trail', { sourceKey })
        .then(value => (value?.ok === true ? cloudHandoffTrailView(sourceKey, value.trail) : undefined))
    }
    /**
     * Asks the destination what became of this source's unanswered handoff. `arrived` carries where it went; `absent`
     * and `not-started` mean nothing runs there from it; `unknown` and `unreachable` leave the question open.
     */
    api.verifyCloudHandoff = sourceKey => {
      if (typeof sourceKey !== 'string' || sourceKey.length === 0 || sourceKey.length > 200) return Promise.resolve(undefined)
      return ipcRenderer.invoke('latch:computers:cloud-handoff', 'verify', { sourceKey }).then(value => {
        // A request still held by the app is settled by its own retry: nothing here to ask about.
        if (value?.ok === false && value.error === 'handoff-pending') return { outcome: 'none' }
        if (value?.ok !== true) return undefined
        const outcome = ['arrived', 'absent', 'not-started', 'unknown', 'unreachable', 'none'].includes(value.outcome)
          ? value.outcome
          : 'unknown'
        if (outcome !== 'arrived') return { outcome }
        const view = cloudHandoffTrailView(sourceKey, value.trail)
        return view && !view.unconfirmed ? { outcome, trail: view } : { outcome: 'unknown' }
      })
    }
    /** Forgets that record on a person's press; the work on the other computer is untouched. */
    api.forgetCloudHandoffTrail = sourceKey => {
      if (typeof sourceKey !== 'string' || sourceKey.length === 0 || sourceKey.length > 200)
        return Promise.resolve(computerResult(undefined))
      return ipcRenderer.invoke('latch:computers:cloud-handoff', 'forget-trail', { sourceKey }).then(computerResult)
    }
    /** Explicitly discards the main-process pending Cloud Handoff record for `sourceKey`. */
    api.discardCloudHandoff = (sourceKey, requestId) => {
      if (typeof sourceKey !== 'string' || sourceKey.length === 0 || sourceKey.length > 200)
        return Promise.resolve(computerResult(undefined))
      return ipcRenderer.invoke('latch:computers:cloud-handoff', 'discard', { sourceKey, requestId }).then(computerResult)
    }
    /** `clipboard`: the link another computer's 复制链接 put there; `file`: a code file chosen in the system's panel. */
    api.add = source => ipcRenderer.invoke('latch:computers:add', source === 'file' ? 'file' : 'clipboard').then(computerResult)
    api.cancelAdd = () => ipcRenderer.invoke('latch:computers:cancel-add').then(computerResult)
    /** The SSH aliases main read from ~/.ssh/config, resolved with ssh -G: names, users and host names only. */
    api.sshHosts = () => ipcRenderer.invoke('latch:computers:ssh-hosts').then(sshHostsView)
    /** Subscribes to on-demand Bonjour `_ssh._tcp` discovery while the 添加电脑 panel is open; cleanup stops `dns-sd`. */
    api.subscribeDiscoveredSsh = callback => {
      if (typeof callback !== 'function') return () => {}
      const listener = (_event, value) => {
        callback(discoveredSshHostsView(value))
      }
      ipcRenderer.on('latch:computers:ssh-discovered', listener)
      ipcRenderer.send('latch:computers:ssh-discover:start')
      return () => {
        ipcRenderer.removeListener('latch:computers:ssh-discovered', listener)
        ipcRenderer.send('latch:computers:ssh-discover:stop')
      }
    }
    /** Adds that SSH computer (alias or user@host[:port]): main runs ssh, gets a key-bound link and connects via HTTPS or SSH tunnel. */
    api.addOverSsh = target => {
      const trimmed = typeof target === 'string' ? target.trim() : ''
      return sshTargetText(trimmed)
        ? ipcRenderer.invoke('latch:computers:add-ssh', trimmed).then(computerResult)
        : Promise.resolve(computerResult({ ok: false, error: 'ssh-target-invalid', message: '' }))
    }
    api.answerSshPrompt = (promptId, input) => {
      if (typeof promptId !== 'string' || !SSH_PROMPT_ID.test(promptId) || !input || typeof input !== 'object') {
        return Promise.resolve(computerResult(undefined))
      }
      const payload = {}
      if (input.accept !== undefined) {
        if (typeof input.accept !== 'boolean') return Promise.resolve(computerResult(undefined))
        payload.accept = input.accept
      }
      if (input.secret !== undefined) {
        if (typeof input.secret !== 'string' || input.secret.length > 1024) return Promise.resolve(computerResult(undefined))
        payload.secret = input.secret
      }
      if (input.installKey !== undefined) {
        if (typeof input.installKey !== 'boolean') return Promise.resolve(computerResult(undefined))
        payload.installKey = input.installKey
      }
      if (input.configureSystemd !== undefined) {
        if (typeof input.configureSystemd !== 'boolean') return Promise.resolve(computerResult(undefined))
        payload.configureSystemd = input.configureSystemd
      }
      return ipcRenderer.invoke('latch:computers:ssh-prompt', promptId, payload).then(computerResult)
    }
    api.sshTools = sshToolsApi()
    api.manageSsh = (hostId, mode) =>
      matches(hostId, HOST_ID) && (mode === 'reconnect' || mode === 'update' || mode === 'systemd')
        ? ipcRenderer.invoke('latch:computers:manage-ssh', hostId, mode).then(computerResult)
        : Promise.resolve(computerResult(undefined))
    /** Starts a stopped remote Latch Host over SSH for a verified binding only. */
    api.startSshHost = targetOrHostId => {
      const trimmed = typeof targetOrHostId === 'string' ? targetOrHostId.trim() : ''
      if (!HOST_ID.test(trimmed)) {
        return Promise.resolve({ ok: false, error: 'ssh-target-invalid', message: '' })
      }
      return ipcRenderer.invoke('latch:computers:start-ssh-host', trimmed).then(value => {
        if (!value || typeof value !== 'object' || typeof value.ok !== 'boolean') {
          return { ok: false, error: 'failed', message: '' }
        }
        if (value.ok) return { ok: true, ...(value.data && typeof value.data === 'object' ? { data: value.data } : {}) }
        return computerResult(value)
      })
    }
    /** 信任新证书 of a computer whose certificate changed: main pins it only when that Host proves it serves it. */
    api.trustCertificate = hostId =>
      typeof hostId === 'string' && HOST_ID.test(hostId)
        ? ipcRenderer.invoke('latch:computers:trust-certificate', hostId).then(computerResult)
        : Promise.resolve(computerResult(undefined))
    api.remove = hostId =>
      typeof hostId === 'string' && HOST_ID.test(hostId)
        ? ipcRenderer.invoke('latch:computers:remove', hostId).then(computerResult)
        : Promise.resolve(computerResult(undefined))
    /** Tells main which computer this page shows: whose notifications are in view, and whether 返回这台 Mac has an effect. */
    api.setActiveHost = hostId => {
      if (typeof hostId === 'string' && HOST_ID.test(hostId)) ipcRenderer.send('latch:computers:set-active', hostId)
    }
    /**
     * Main asks this page to show a computer and, with a destination, a place on it (from the menu bar, a notification
     * or another window); 新会话 may carry a plain-text draft. One that arrives before the page subscribes waits for the
     * first subscriber, the newest alone.
     */
    const navigationOf = (hostId, value, draftValue) => {
      if (!matches(hostId, HOST_ID)) return undefined
      const destination = value === undefined ? undefined : destinationOf(value)
      if (value !== undefined && !destination) return undefined
      return { hostId, destination, draft: destination?.kind === 'new-session' ? validStartDraft(draftValue) : undefined }
    }
    let earlyNavigation
    const holdEarlyNavigation = (_event, ...message) => {
      earlyNavigation = navigationOf(...message) ?? earlyNavigation
    }
    ipcRenderer.on('latch:computers:shell-navigate', holdEarlyNavigation)
    api.subscribeShellNavigate = callback => {
      if (typeof callback !== 'function') return () => {}
      const deliver = ({ hostId, destination, draft }) =>
        draft === undefined ? callback(hostId, destination) : callback(hostId, destination, draft)
      const listener = (_event, ...message) => {
        const navigation = navigationOf(...message)
        if (navigation) deliver(navigation)
      }
      ipcRenderer.removeListener('latch:computers:shell-navigate', holdEarlyNavigation)
      ipcRenderer.on('latch:computers:shell-navigate', listener)
      const held = earlyNavigation
      earlyNavigation = undefined
      if (held) deliver(held)
      return () => ipcRenderer.removeListener('latch:computers:shell-navigate', listener)
    }
  }
  return Object.freeze(api)
}

const APP_PAGE_URL = (() => {
  try {
    const url = new URL(String(Reflect.get(Reflect.get(globalThis, 'location') ?? {}, 'href')))
    return url.protocol === 'latch:' ? url : undefined
  } catch {
    return undefined
  }
})()
/** Which computer this page belongs to: `app` (this Mac), `h-<hostId>` (another computer's Host) or neither. */
const HOME = APP_PAGE_URL?.hostname ?? ''
const REMOTE = /^h-[a-z2-7]{52}$/.test(HOME)
const SSH_MANAGED = REMOTE && process.isMainFrame && process.argv.includes('--latch-ssh-managed')
// Main passes this only in the app the owner signed and notarized (updater.cjs `signedRelease`).
const DEV_MODE = process.argv?.includes('--latch-signed-release') !== true
const REMOTE_CONTROL_INVALID = Object.freeze({ ok: false, error: 'invalid-input', message: '请求参数无效。' })
const remoteControlResult = value => {
  if (!value || typeof value !== 'object' || typeof value.ok !== 'boolean') {
    return { ok: false, error: 'failed', message: '远端操作未能完成。' }
  }
  if (value.ok) return { ok: true, data: value.data }
  return {
    ok: false,
    error: typeof value.error === 'string' && /^[a-z0-9-]{1,40}$/.test(value.error) ? value.error : 'failed',
    message: shortText(value.message, 240) ? value.message : '远端操作未能完成。',
  }
}
const remoteControlApi = SSH_MANAGED
  ? Object.freeze({
      showTools: projectId => ipcRenderer.invoke('latch:computers:ssh-show', undefined, projectId).then(computerResult),
      browse: input => {
        if (input !== undefined && (!input || typeof input !== 'object' || Array.isArray(input))) {
          return Promise.resolve(REMOTE_CONTROL_INVALID)
        }
        return ipcRenderer.invoke('latch:ssh-control:browse', input ?? {}).then(remoteControlResult)
      },
      addProject: input => {
        if (!input || typeof input !== 'object' || Array.isArray(input) || !Array.isArray(input.paths)) {
          return Promise.resolve(REMOTE_CONTROL_INVALID)
        }
        return ipcRenderer.invoke('latch:ssh-control:project-add', input).then(remoteControlResult)
      },
      addProjectFolders: input => {
        if (
          !input
          || typeof input !== 'object'
          || Array.isArray(input)
          || typeof input.projectId !== 'string'
          || !Array.isArray(input.paths)
        ) {
          return Promise.resolve(REMOTE_CONTROL_INVALID)
        }
        return ipcRenderer.invoke('latch:ssh-control:project-add-folders', input).then(remoteControlResult)
      },
      removeProject: projectId => {
        if (typeof projectId !== 'string' || !PROJECT_ID.test(projectId)) return Promise.resolve(REMOTE_CONTROL_INVALID)
        return ipcRenderer.invoke('latch:ssh-control:project-remove', projectId).then(remoteControlResult)
      },
      cloneProject: input => {
        if (
          !input
          || typeof input !== 'object'
          || Array.isArray(input)
          || typeof input.url !== 'string'
          || typeof input.parent !== 'string'
        ) {
          return Promise.resolve(REMOTE_CONTROL_INVALID)
        }
        return ipcRenderer.invoke('latch:ssh-control:project-clone', input).then(remoteControlResult)
      },
      listHarnesses: recheck => {
        if (recheck !== undefined && typeof recheck !== 'boolean') return Promise.resolve(REMOTE_CONTROL_INVALID)
        return ipcRenderer.invoke('latch:ssh-control:harnesses-list', recheck === true).then(remoteControlResult)
      },
      enableHarness: presetId => {
        if (typeof presetId !== 'string' || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(presetId)) return Promise.resolve(REMOTE_CONTROL_INVALID)
        return ipcRenderer.invoke('latch:ssh-control:harnesses-enable', presetId).then(remoteControlResult)
      },
      disableHarness: id => {
        if (typeof id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.:@+-]{0,127}$/.test(id)) return Promise.resolve(REMOTE_CONTROL_INVALID)
        return ipcRenderer.invoke('latch:ssh-control:harnesses-disable', id).then(remoteControlResult)
      },
      listProviders: () => ipcRenderer.invoke('latch:ssh-control:providers-list').then(remoteControlResult),
      addProvider: input => {
        if (!input || typeof input !== 'object' || Array.isArray(input)) return Promise.resolve(REMOTE_CONTROL_INVALID)
        return ipcRenderer.invoke('latch:ssh-control:providers-add', input).then(remoteControlResult)
      },
      setProviderKey: input => {
        if (!input || typeof input !== 'object' || Array.isArray(input)) return Promise.resolve(REMOTE_CONTROL_INVALID)
        return ipcRenderer.invoke('latch:ssh-control:providers-set-key', input).then(remoteControlResult)
      },
      removeProvider: id => {
        if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(id)) return Promise.resolve(REMOTE_CONTROL_INVALID)
        return ipcRenderer.invoke('latch:ssh-control:providers-remove', id).then(remoteControlResult)
      },
      restartHost: force => {
        if (force !== undefined && typeof force !== 'boolean') return Promise.resolve(REMOTE_CONTROL_INVALID)
        return ipcRenderer.invoke('latch:ssh-control:host-restart', force === true).then(remoteControlResult)
      },
      doctor: () => ipcRenderer.invoke('latch:ssh-control:host-doctor').then(remoteControlResult),
      logs: lines => {
        if (lines !== undefined && (!Number.isInteger(lines) || lines < 1 || lines > 300)) return Promise.resolve(REMOTE_CONTROL_INVALID)
        return ipcRenderer.invoke('latch:ssh-control:host-logs', lines).then(remoteControlResult)
      },
    })
  : undefined
/** Parameterized SSH control plane exposed only to Mac's unified top-level `latch://app/` workbench. */
const localRemoteControlApi =
  !REMOTE && HOME === 'app' && process.isMainFrame
    ? Object.freeze({
        showTools: (hostId, projectId) => {
          if (typeof hostId !== 'string' || !HOST_ID.test(hostId)) return Promise.resolve(computerResult(undefined))
          return ipcRenderer.invoke('latch:computers:ssh-show', hostId, projectId).then(computerResult)
        },
        browse: (hostId, input) => {
          if (typeof hostId !== 'string' || !HOST_ID.test(hostId)) return Promise.resolve(REMOTE_CONTROL_INVALID)
          if (input !== undefined && (!input || typeof input !== 'object' || Array.isArray(input)))
            return Promise.resolve(REMOTE_CONTROL_INVALID)
          return ipcRenderer.invoke('latch:ssh-control:browse', hostId, input ?? {}).then(remoteControlResult)
        },
        addProject: (hostId, input) => {
          if (typeof hostId !== 'string' || !HOST_ID.test(hostId)) return Promise.resolve(REMOTE_CONTROL_INVALID)
          if (!input || typeof input !== 'object' || Array.isArray(input) || !Array.isArray(input.paths))
            return Promise.resolve(REMOTE_CONTROL_INVALID)
          return ipcRenderer.invoke('latch:ssh-control:project-add', hostId, input).then(remoteControlResult)
        },
        addProjectFolders: (hostId, input) => {
          if (typeof hostId !== 'string' || !HOST_ID.test(hostId)) return Promise.resolve(REMOTE_CONTROL_INVALID)
          if (
            !input
            || typeof input !== 'object'
            || Array.isArray(input)
            || typeof input.projectId !== 'string'
            || !Array.isArray(input.paths)
          )
            return Promise.resolve(REMOTE_CONTROL_INVALID)
          return ipcRenderer.invoke('latch:ssh-control:project-add-folders', hostId, input).then(remoteControlResult)
        },
        removeProject: (hostId, projectId) => {
          if (typeof hostId !== 'string' || !HOST_ID.test(hostId) || typeof projectId !== 'string' || !PROJECT_ID.test(projectId))
            return Promise.resolve(REMOTE_CONTROL_INVALID)
          return ipcRenderer.invoke('latch:ssh-control:project-remove', hostId, projectId).then(remoteControlResult)
        },
        cloneProject: (hostId, input) => {
          if (typeof hostId !== 'string' || !HOST_ID.test(hostId)) return Promise.resolve(REMOTE_CONTROL_INVALID)
          if (
            !input
            || typeof input !== 'object'
            || Array.isArray(input)
            || typeof input.url !== 'string'
            || typeof input.parent !== 'string'
          )
            return Promise.resolve(REMOTE_CONTROL_INVALID)
          return ipcRenderer.invoke('latch:ssh-control:project-clone', hostId, input).then(remoteControlResult)
        },
        listHarnesses: (hostId, recheck) => {
          if (typeof hostId !== 'string' || !HOST_ID.test(hostId)) return Promise.resolve(REMOTE_CONTROL_INVALID)
          if (recheck !== undefined && typeof recheck !== 'boolean') return Promise.resolve(REMOTE_CONTROL_INVALID)
          return ipcRenderer.invoke('latch:ssh-control:harnesses-list', hostId, recheck === true).then(remoteControlResult)
        },
        enableHarness: (hostId, presetId) => {
          if (
            typeof hostId !== 'string'
            || !HOST_ID.test(hostId)
            || typeof presetId !== 'string'
            || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(presetId)
          )
            return Promise.resolve(REMOTE_CONTROL_INVALID)
          return ipcRenderer.invoke('latch:ssh-control:harnesses-enable', hostId, presetId).then(remoteControlResult)
        },
        disableHarness: (hostId, id) => {
          if (
            typeof hostId !== 'string'
            || !HOST_ID.test(hostId)
            || typeof id !== 'string'
            || !/^[A-Za-z0-9][A-Za-z0-9_.:@+-]{0,127}$/.test(id)
          )
            return Promise.resolve(REMOTE_CONTROL_INVALID)
          return ipcRenderer.invoke('latch:ssh-control:harnesses-disable', hostId, id).then(remoteControlResult)
        },
        listProviders: hostId => {
          if (typeof hostId !== 'string' || !HOST_ID.test(hostId)) return Promise.resolve(REMOTE_CONTROL_INVALID)
          return ipcRenderer.invoke('latch:ssh-control:providers-list', hostId).then(remoteControlResult)
        },
        addProvider: (hostId, input) => {
          if (typeof hostId !== 'string' || !HOST_ID.test(hostId) || !input || typeof input !== 'object' || Array.isArray(input))
            return Promise.resolve(REMOTE_CONTROL_INVALID)
          return ipcRenderer.invoke('latch:ssh-control:providers-add', hostId, input).then(remoteControlResult)
        },
        setProviderKey: (hostId, input) => {
          if (typeof hostId !== 'string' || !HOST_ID.test(hostId) || !input || typeof input !== 'object' || Array.isArray(input))
            return Promise.resolve(REMOTE_CONTROL_INVALID)
          return ipcRenderer.invoke('latch:ssh-control:providers-set-key', hostId, input).then(remoteControlResult)
        },
        removeProvider: (hostId, id) => {
          if (typeof hostId !== 'string' || !HOST_ID.test(hostId) || typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(id))
            return Promise.resolve(REMOTE_CONTROL_INVALID)
          return ipcRenderer.invoke('latch:ssh-control:providers-remove', hostId, id).then(remoteControlResult)
        },
        restartHost: (hostId, force) => {
          if (typeof hostId !== 'string' || !HOST_ID.test(hostId)) return Promise.resolve(REMOTE_CONTROL_INVALID)
          if (force !== undefined && typeof force !== 'boolean') return Promise.resolve(REMOTE_CONTROL_INVALID)
          return ipcRenderer.invoke('latch:ssh-control:host-restart', hostId, force === true).then(remoteControlResult)
        },
        doctor: hostId => {
          if (typeof hostId !== 'string' || !HOST_ID.test(hostId)) return Promise.resolve(REMOTE_CONTROL_INVALID)
          return ipcRenderer.invoke('latch:ssh-control:host-doctor', hostId).then(remoteControlResult)
        },
        logs: (hostId, lines) => {
          if (typeof hostId !== 'string' || !HOST_ID.test(hostId)) return Promise.resolve(REMOTE_CONTROL_INVALID)
          if (lines !== undefined && (!Number.isInteger(lines) || lines < 1 || lines > 300)) return Promise.resolve(REMOTE_CONTROL_INVALID)
          return ipcRenderer.invoke('latch:ssh-control:host-logs', hostId, lines).then(remoteControlResult)
        },
      })
    : undefined
const DICTATION_ID = /^[A-Za-z0-9_-]{1,80}$/u
const DICTATION_LANG = /^[A-Za-z0-9-]{1,80}$/u
const DICTATION_EVENTS = 'latch:dictation:event'
const dictationId = value => typeof value === 'string' && DICTATION_ID.test(value)
const dictationAction = channel => async id => {
  if (dictationId(id)) await ipcRenderer.invoke(channel, id)
}
const dictationApi = Object.freeze({
  available: () => ipcRenderer.invoke('latch:dictation:available').then(value => value === true),
  start: async (id, locale) =>
    dictationId(id)
    && typeof locale === 'string'
    && DICTATION_LANG.test(locale)
    && (await ipcRenderer.invoke('latch:dictation:start', id, locale)) === true,
  stop: dictationAction('latch:dictation:stop'),
  cancel: dictationAction('latch:dictation:cancel'),
  // 「打开系统设置」 after macOS refused: main picks the pane and opens it after a real press; nothing goes in.
  openSettings: () => ipcRenderer.invoke('latch:dictation:open-settings').then(value => value === true),
  subscribe: callback => {
    if (typeof callback !== 'function') return () => {}
    const listener = (_event, value) => {
      if (!value || typeof value !== 'object' || !dictationId(value.id)) return
      const { id, type, text, reason } = value
      if (type === 'ready' || type === 'canceled') callback({ id, type })
      if ((type === 'partial' || type === 'final') && shortText(text, 16_384)) callback({ id, type, text })
      if (type === 'error' && ['denied', 'unavailable', 'failed'].includes(reason)) callback({ id, type, reason })
    }
    ipcRenderer.on(DICTATION_EVENTS, listener)
    return () => ipcRenderer.removeListener(DICTATION_EVENTS, listener)
  },
})
const ABOUT =
  process.isMainFrame && (HOME === 'app' || REMOTE)
    ? Object.freeze({
        setAppearance: appearance => {
          if (typeof appearance === 'string' && /^(?:light|dark)(?: #[0-9a-f]{6}){4}$/.test(appearance))
            ipcRenderer.send('latch:about:appearance', appearance)
        },
      })
    : undefined
const CLI_EXECUTABLE =
  HOME === 'app' && process.isMainFrame
    ? process.argv.find(value => value.startsWith('--latch-cli-executable='))?.slice('--latch-cli-executable='.length)
    : undefined

/**
 * Where the traffic lights end, in px from the window's left edge, so the page's top row starts clear of them: they
 * begin at 16 (main.cjs) and are three of 14px at a pitch of 23 from macOS 26, of 12px at 20 before it. A number of
 * this window's own chrome; nothing about the computer beyond what the page's user agent already says.
 */
const LIGHTS =
  process.platform === 'darwin' && typeof process.getSystemVersion === 'function'
    ? Object.freeze({
        end: Number.parseInt(process.getSystemVersion(), 10) >= 26 ? 76 : 68,
        /** Full screen hides the lights. Nothing goes to main; only a boolean comes back. */
        fullScreen: () => ipcRenderer.invoke('latch:window:full-screen').then(value => value === true),
        onFullScreen: callback => {
          if (typeof callback !== 'function') return () => {}
          const listener = (_event, value) => callback(value === true)
          ipcRenderer.on('latch:window:full-screen', listener)
          return () => ipcRenderer.removeListener('latch:window:full-screen', listener)
        },
      })
    : undefined

// Another computer's page: none of this Mac's folders, files, preview browser, lifecycle, notifications or updates,
// which all act on this Mac. It behaves as the page does without a shell for them, as in a browser.
if (REMOTE)
  contextBridge.exposeInMainWorld(
    'latchShell',
    Object.freeze({
      kind: 'electron',
      remote: true,
      devMode: DEV_MODE,
      platform: process.platform,
      computers: computersApi(false),
      ...(remoteControlApi
        ? {
            remoteControl: remoteControlApi,
            sshPluginManagement: async () => (await ipcRenderer.invoke('latch:ssh-plugin-management')) === true,
          }
        : {}),
      spaces: spacesApi,
      settings: settingsApi,
      ...(ABOUT ? { about: ABOUT } : {}),
      ...(LIGHTS ? { lights: LIGHTS } : {}),
      // Only that this Mac woke, with nothing about it, so the page reconnects at once instead of after its backoff.
      wake: Object.freeze({
        onResume: callback => {
          if (typeof callback !== 'function') return () => {}
          const listener = () => callback()
          ipcRenderer.on('latch:lifecycle:resume', listener)
          return () => ipcRenderer.removeListener('latch:lifecycle:resume', listener)
        },
      }),
    }),
  )

// The channels are OPEN_IN_BROWSER and COPY_COMPUTER_LINK in proxy.cjs, LIFECYCLE_CHANNELS in lifecycle.cjs and CHANNELS in browser.cjs, which
// a sandboxed preload cannot load, and the latch:folders:* handlers in main.cjs; main accepts each only from the
// latch://app/ page in a window's top frame.
if (!REMOTE)
  contextBridge.exposeInMainWorld(
    'latchShell',
    Object.freeze({
      kind: 'electron',
      devMode: DEV_MODE,
      computers: computersApi(true),
      ...(localRemoteControlApi ? { remoteControlForHost: localRemoteControlApi } : {}),
      spaces: spacesApi,
      settings: settingsApi,
      ...(ABOUT ? { about: ABOUT } : {}),
      locale: Object.freeze({
        set: (preference, language) => {
          if (language !== 'zh-CN' && language !== 'en') return
          if (preference === 'system' || preference === language) ipcRenderer.send('latch:locale', preference, language)
        },
      }),
      ...(LIGHTS ? { lights: LIGHTS } : {}),
      platform: process.platform,
      previews: Object.freeze({ protocolVersion: 1, htmlScripts: true, widgets: true }),
      ...(HOME === 'app' && APP_PAGE_URL?.pathname.startsWith('/link/') && process.isMainFrame
        ? {
            ...(process.platform === 'darwin' ? { dictation: dictationApi } : {}),
            harnessAccounts: Object.freeze({
              chooseConfigDirectory: () =>
                ipcRenderer
                  .invoke('latch:harness-accounts:choose-config-directory')
                  .then(value => (typeof value === 'string' ? value : undefined)),
            }),
          }
        : {}),
      cli: Object.freeze({
        ...(CLI_EXECUTABLE ? { executable: CLI_EXECUTABLE } : {}),
        get: () => ipcRenderer.invoke('latch:cli:get'),
        install: () => ipcRenderer.invoke('latch:cli:install'),
      }),
      folders: Object.freeze({
        protocolVersion: 1,
        /** No project: a new project. A project: more folders for it; with a folder, that folder chosen again. */
        pick: (projectId, replaceFolderId) => {
          const project = optionalId(projectId, PROJECT_ID)
          const replace = optionalId(replaceFolderId, FOLDER_ID)
          if (project === undefined || replace === undefined || (replace !== null && project === null)) return Promise.resolve(INVALID)
          return ipcRenderer.invoke('latch:folders:pick', { projectId: project, replaceFolderId: replace })
        },
        /** `drop(files)` makes a new project of the dropped folders; `drop(projectId, files)` adds them to that project. */
        drop: (projectOrFiles, maybeFiles) => {
          const named = projectOrFiles === undefined || projectOrFiles === null || typeof projectOrFiles === 'string'
          const project = named ? optionalId(projectOrFiles, PROJECT_ID) : null
          if (project === undefined) return Promise.resolve(INVALID)
          const paths = diskPaths(named ? maybeFiles : projectOrFiles)
          return paths.length === 0 ? Promise.resolve(CANCELED) : ipcRenderer.invoke('latch:folders:drop', { projectId: project, paths })
        },
        /** Finder shows one of the project's folders; without a folder, its primary folder. */
        reveal: (projectId, folderId) => {
          const folder = optionalId(folderId, FOLDER_ID)
          if (typeof projectId !== 'string' || !PROJECT_ID.test(projectId) || folder === undefined) return Promise.resolve(INVALID)
          return ipcRenderer.invoke('latch:folders:reveal', { projectId, folderId: folder })
        },
        revealAgentHome: agentId => {
          if (typeof agentId !== 'string' || !AGENT_ID.test(agentId)) return Promise.resolve(INVALID)
          return ipcRenderer.invoke('latch:folders:reveal', { agentId })
        },
        /** 存为项目: the folder the Host made for this session becomes a new project's primary folder. */
        saveSessionFolder: sessionId => {
          if (typeof sessionId !== 'string' || !SESSION_ID.test(sessionId)) return Promise.resolve(INVALID)
          return ipcRenderer.invoke('latch:folders:save-session', { sessionId })
        },
        /** 设置 › 数据: Finder shows the Host's data directory, whose path main reads from the Host. */
        revealData: () => ipcRenderer.invoke('latch:folders:reveal', { data: true }),
        /** 导出全部: main asks where with the native panel, then the Host writes the export into a new folder there. */
        exportData: () => ipcRenderer.invoke('latch:folders:export', {}),
        /** 导出后删除: main asks where with the native panel, then the Host writes the Agent folder's archive there and deletes. */
        exportAgentFolder: target => {
          if (typeof target !== 'object' || target === null || typeof target.requestId !== 'string') return Promise.resolve(INVALID)
          const input =
            typeof target.agentId === 'string'
              ? { agentId: target.agentId, requestId: target.requestId }
              : { folder: target.folder, requestId: target.requestId }
          return ipcRenderer.invoke('latch:folders:export-agent', input)
        },
        /** 克隆: main asks where with the native panel, then the Host clones the address into a new project folder. */
        clone: url => {
          if (typeof url !== 'string' || url.length === 0 || url.length > 2048) return Promise.resolve(INVALID)
          return ipcRenderer.invoke('latch:folders:clone', { url })
        },
      }),
      // Main makes a one-time invitation and opens the browser with it; the renderer only learns whether that worked.
      openInBrowser: () => ipcRenderer.invoke('latch:open-in-browser'),
      // Main makes a one-time link for another computer and puts it on the clipboard; the renderer never sees the link.
      copyComputerLink: () => ipcRenderer.invoke('latch:copy-computer-link'),
      // 「打开系统设置」 in the local-network hint: main opens the Local Network settings page and, in the packaged app,
      // the guide over it (local-network-guide.cjs). Nothing goes in; whether it opened comes back.
      localNetwork: Object.freeze({
        openSettings: () => ipcRenderer.invoke('latch:local-network:open-settings').then(value => value === true),
      }),
      ...(process.platform === 'darwin'
        ? {
            sshReadiness: Object.freeze({
              get: () => ipcRenderer.invoke('latch:ssh-readiness:get').then(sshReadinessState),
              openSharingSettings: () => ipcRenderer.invoke('latch:ssh-readiness:open-sharing').then(value => value === true),
            }),
          }
        : {}),
      // Login item, keeping the Mac awake and the Host's restarts (Settings › 通用); main owns all of them.
      lifecycle: Object.freeze({
        get: () => ipcRenderer.invoke('latch:lifecycle'),
        setLoginItem: enabled => ipcRenderer.invoke('latch:lifecycle:login-item', enabled === true),
        setKeepAwake: enabled => ipcRenderer.invoke('latch:lifecycle:keep-awake', enabled === true),
        restartHost: () => ipcRenderer.invoke('latch:lifecycle:restart-host'),
        showLog: () => ipcRenderer.invoke('latch:lifecycle:show-log'),
        subscribe: callback => {
          const listener = (_event, value) => callback(value)
          ipcRenderer.on('latch:lifecycle:changed', listener)
          return () => ipcRenderer.removeListener('latch:lifecycle:changed', listener)
        },
        onResume: callback => {
          if (typeof callback !== 'function') return () => {}
          const listener = () => callback()
          ipcRenderer.on('latch:lifecycle:resume', listener)
          return () => ipcRenderer.removeListener('latch:lifecycle:resume', listener)
        },
      }),
      notifications: Object.freeze({
        get: () => ipcRenderer.invoke('latch:notifications:get').then(notificationState),
        set: value => {
          const checked = notificationPreferenceInput(value)
          return checked ? ipcRenderer.invoke('latch:notifications:set', checked).then(notificationState) : Promise.resolve(undefined)
        },
        /**
         * The finished items unread on this page, and which of them its 「需要你」 list already holds, for the Dock and the
         * menu bar: main takes event IDs and nothing else.
         */
        unread: (ids, listed) => {
          const events = value => value.filter(id => typeof id === 'string').slice(0, 500)
          if (Array.isArray(ids)) ipcRenderer.send('latch:notifications:unread', events(ids), Array.isArray(listed) ? events(listed) : [])
        },
        /** How many things 「需要你」 lists on this page, this Mac's and other computers', for the Dock and the menu bar. */
        needsYou: (here, elsewhere) => {
          if (Number.isSafeInteger(here) && Number.isSafeInteger(elsewhere) && here >= 0 && elsewhere >= 0)
            ipcRenderer.send('latch:notifications:needs-you', { here, elsewhere })
        },
        /** The signed-in workbench left this page: main lets go of both and counts by itself. Nothing goes with it. */
        leave: () => ipcRenderer.send('latch:notifications:leave'),
        /** 「发送测试通知」: main shows one with its own fixed words after a real press; true only means it was handed over. */
        test: () => ipcRenderer.invoke('latch:notifications:test').then(value => value === true),
        // 「打开系统设置」: macOS's Notifications settings, opened by main after a real press; nothing goes in.
        ...(process.platform === 'darwin'
          ? { openSettings: () => ipcRenderer.invoke('latch:notifications:open-settings').then(value => value === true) }
          : {}),
        subscribeState: callback => {
          if (typeof callback !== 'function') return () => {}
          const listener = (_event, value) => {
            const state = notificationState(value)
            if (state) callback(state)
          }
          ipcRenderer.on('latch:notifications:state', listener)
          return () => ipcRenderer.removeListener('latch:notifications:state', listener)
        },
        subscribe: callback => {
          const listener = (_event, sessionId, targetId) => {
            if (typeof sessionId === 'string' && SESSION_ID.test(sessionId)) {
              if (typeof targetId === 'string' && SESSION_ID.test(targetId)) callback(sessionId, targetId)
              else callback(sessionId)
            }
          }
          ipcRenderer.removeListener('latch:notifications:open', holdEarlySession)
          ipcRenderer.on('latch:notifications:open', listener)
          const early = earlySession
          earlySession = undefined
          if (early !== undefined) {
            if (early.targetId) callback(early.sessionId, early.targetId)
            else callback(early.sessionId)
          }
          return () => ipcRenderer.removeListener('latch:notifications:open', listener)
        },
        /** A remote delegation's notification was clicked: its 待办's ID, and the event to mark read. */
        subscribeWorkItem: callback => {
          if (typeof callback !== 'function') return () => {}
          const deliver = opened => (opened.eventId ? callback(opened.itemId, opened.eventId) : callback(opened.itemId))
          const listener = (_event, itemId, eventId) => {
            const opened = workItemOpen(itemId, eventId)
            if (opened) deliver(opened)
          }
          ipcRenderer.removeListener('latch:notifications:open-item', holdEarlyWorkItem)
          ipcRenderer.on('latch:notifications:open-item', listener)
          const early = earlyWorkItem
          earlyWorkItem = undefined
          if (early !== undefined) deliver(early)
          return () => ipcRenderer.removeListener('latch:notifications:open-item', listener)
        },
        /** An Agent Chat Room notification was clicked: its room ID, optional message ID, and the event to mark read. */
        subscribeRoom: callback => {
          if (typeof callback !== 'function') return () => {}
          const deliver = opened => callback(opened.roomId, opened.messageId, opened.eventId)
          const listener = (_event, roomId, messageId, eventId) => {
            const opened = roomOpen(roomId, messageId, eventId)
            if (opened) deliver(opened)
          }
          ipcRenderer.removeListener('latch:notifications:open-room', holdEarlyRoom)
          ipcRenderer.on('latch:notifications:open-room', listener)
          const early = earlyRoom
          earlyRoom = undefined
          if (early !== undefined) deliver(early)
          return () => ipcRenderer.removeListener('latch:notifications:open-room', listener)
        },
      }),
      // Whether this Mac's app showed its first-run flow (onboarding.cjs); main keeps the record, the page only asks.
      onboarding: Object.freeze({
        get: () => ipcRenderer.invoke('latch:onboarding:get').then(onboardingState),
        finish: () => ipcRenderer.invoke('latch:onboarding:finish').then(onboardingState),
      }),
      // This app's own updates (Settings › 关于). Main owns the feed, the files and the install; the page gets the view.
      updates: Object.freeze({
        get: () => updateCall('latch:updates'),
        check: () => updateCall('latch:updates:check'),
        download: () => updateCall('latch:updates:download'),
        /** 'now' (重启并安装) or 'at-quit' (下次退出时安装). */
        install: when => updateCall('latch:updates:install', when === 'at-quit' ? 'at-quit' : 'now'),
        cancelWaiting: () => updateCall('latch:updates:cancel-waiting'),
        setAutoDownload: enabled => updateCall('latch:updates:auto-download', enabled === true),
        onChange: callback => {
          if (typeof callback !== 'function') return () => {}
          const listener = (_event, value) => {
            const view = updateView(value)
            if (view) callback(view)
          }
          ipcRenderer.on('latch:updates:changed', listener)
          return () => ipcRenderer.removeListener('latch:updates:changed', listener)
        },
        /** 「检查更新…」 was chosen in the menu: the page shows Settings › 关于. */
        onShow: callback => {
          if (typeof callback !== 'function') return () => {}
          const listener = () => callback()
          ipcRenderer.removeListener('latch:updates:show', holdEarlyShow)
          ipcRenderer.on('latch:updates:show', listener)
          if (earlyShow) {
            earlyShow = false
            callback()
          }
          return () => ipcRenderer.removeListener('latch:updates:show', listener)
        },
      }),
      files: Object.freeze({
        protocolVersion: 2,
        inspect: (sessionId, path) =>
          typeof path === 'string' ? fileCall('latch:files:inspect')(sessionId, path) : Promise.resolve(INVALID),
        known: (sessionId, paths) => {
          const input = knownInput(sessionId, paths)
          return input ? ipcRenderer.invoke('latch:files:known', input) : Promise.resolve(INVALID)
        },
        reveal: fileCall('latch:files:reveal'),
        quickLook: fileCall('latch:files:quicklook'),
        open: fileCall('latch:files:open'),
        /** 在编辑器中打开, at `line` when it is known; needs a real click or key on the page a moment before. */
        editor: (context, target, line) => {
          const input = fileInput(context, target)
          if (!input) return Promise.resolve(INVALID)
          if (line === undefined || line === null) return ipcRenderer.invoke('latch:files:editor', input)
          return Number.isSafeInteger(line) && line >= 1 && line <= 10_000_000
            ? ipcRenderer.invoke('latch:files:editor', { ...input, line })
            : Promise.resolve(INVALID)
        },
      }),
      // 诊断导出 (设置 › 关于): main shows the save panel, asks the Host and writes the file; the page learns the outcome.
      diagnostics: Object.freeze({ export: () => ipcRenderer.invoke('latch:diagnostics:export') }),
      // The editors found on this Mac and the one chosen (设置 › 通用); main finds, remembers and starts them.
      editors: Object.freeze({
        protocolVersion: 1,
        list: () => ipcRenderer.invoke('latch:editors:list'),
        choose: id =>
          typeof id === 'string' && /^[a-z][a-z-]{0,31}$/.test(id)
            ? ipcRenderer.invoke('latch:editors:choose', id)
            : Promise.resolve(INVALID),
      }),
      // The 浏览器 tab. Main lays each tab's page over the panel rectangle the page sends and keeps every way a guest page
      // could reach the shell or the Host shut.
      browser: Object.freeze({
        protocolVersion: 5,
        previewStyle: (tabId, handle, patch) => {
          const valid =
            browserTab(tabId)
            && browserHandle(handle)
            && patch
            && typeof patch === 'object'
            && !Array.isArray(patch)
            && Object.entries(patch).every(
              ([key, value]) =>
                typeof value === 'string'
                && (key === 'color'
                  ? /^#[a-f0-9]{6}$/i.test(value)
                  : ['font-size', 'border-radius', 'gap', 'padding'].includes(key)
                    && /^(?:0|[1-9]\d?|1[01]\d|12[0-8])px$/.test(value)
                    && (key !== 'font-size' || Number.parseInt(value, 10) >= 6)),
            )
          return browserCall('latch:browser:preview-style', valid ? { tabId, handle, patch } : undefined)
        },
        inspector: (tabId, handles, scroll, force = false) => {
          const valid =
            browserTab(tabId)
            && Array.isArray(handles)
            && handles.length <= 6
            && handles.every(browserHandle)
            && typeof force === 'boolean'
            && (scroll === null
              || (scroll
                && Object.keys(scroll).length === 4
                && browserNumber(scroll.x, 0, 100_000)
                && browserNumber(scroll.y, 0, 100_000)
                && browserNumber(scroll.dx, -4096, 4096)
                && browserNumber(scroll.dy, -4096, 4096)))
          return browserCall('latch:browser:inspector', valid ? { tabId, handles, scroll, force } : undefined)
        },
        find: (tabId, text, direction = 'start') => {
          const tab = browserTab(tabId)
          return browserCall(
            'latch:browser:find',
            tab && typeof text === 'string' && text.length <= 256 && ['start', 'next', 'previous'].includes(direction)
              ? { tabId: tab.tabId, text, direction }
              : undefined,
          )
        },
        composing: active => browserCall('latch:browser:composing', typeof active === 'boolean' ? { active } : undefined),
        reducedMotion: active => browserCall('latch:browser:reduced-motion', typeof active === 'boolean' ? { active } : undefined),
        /**
         * A new tab of a session, in its project's own partition, empty or at an address as typed in the address field.
         */
        open: (projectId, sessionId, url, persistent = false) => {
          const project = browserProject(projectId)
          const session = browserSession(sessionId)
          const address = url === undefined || url === null ? null : browserAddress(url)
          return browserCall(
            'latch:browser:open',
            project && session && address !== undefined && typeof persistent === 'boolean'
              ? { projectId: project, sessionId: session, url: address, ...(persistent ? { persistent: true } : {}) }
              : undefined,
          )
        },
        /** Every tab of the window with its session and project: what a page that reloaded shows again. */
        list: () => ipcRenderer.invoke('latch:browser:list', {}),
        close: tabId => browserCall('latch:browser:close', browserTab(tabId)),
        navigate: (tabId, url) => {
          const tab = browserTab(tabId)
          const address = browserAddress(url)
          return browserCall('latch:browser:navigate', tab && address ? { tabId: tab.tabId, url: address } : undefined)
        },
        back: browserGo('back'),
        forward: browserGo('forward'),
        reload: browserGo('reload'),
        stop: browserGo('stop'),
        /** The panel's rectangle in CSS pixels of the page; null hides the tab. */
        setBounds: (tabId, bounds, mini = false) => {
          const tab = browserTab(tabId)
          const rect = bounds === null ? null : browserRect(bounds)
          return browserCall(
            'latch:browser:bounds',
            tab && rect !== undefined && typeof mini === 'boolean'
              ? { tabId: tab.tabId, bounds: rect, ...(mini ? { mini } : {}) }
              : undefined,
          )
        },
        /** While an overlay of the page covers the panel: the tab hides, and the frame it showed comes back to stand in. */
        occlude: (tabId, occluded) => {
          const tab = browserTab(tabId)
          return browserCall('latch:browser:occlude', tab && typeof occluded === 'boolean' ? { tabId: tab.tabId, occluded } : undefined)
        },
        focus: tabId => browserCall('latch:browser:focus', browserTab(tabId)),
        capture: tabId => browserCall('latch:browser:capture', browserTab(tabId)),
        /** 标注: the element at a point of the tab (optionally stepped up `ancestorStep` parents). */
        annotate: (tabId, point, options) => {
          const tab = browserTab(tabId)
          const at = browserPoint(point)
          const extra = browserAnnotateOptions(options)
          return browserCall('latch:browser:annotate', tab && at && extra ? { tabId: tab.tabId, point: at, ...extra } : undefined)
        },
        /** 选取元素 over the frozen frame: the tag and box of the element at a point, nothing else. */
        hitTest: (tabId, point) => {
          const tab = browserTab(tabId)
          const at = browserPoint(point)
          return browserCall('latch:browser:hit-test', tab && at ? { tabId: tab.tabId, point: at } : undefined)
        },
        /** 适应面板, 手机, 平板 or 桌面, turned when rotated. */
        setViewport: (tabId, preset, rotated) => {
          const tab = browserTab(tabId)
          const valid = BROWSER_PRESETS.has(preset) && typeof rotated === 'boolean'
          return browserCall('latch:browser:viewport', tab && valid ? { tabId: tab.tabId, preset, rotated } : undefined)
        },
        /** What `prefers-color-scheme` the tab's pages see: the system's, light or dark. */
        setColorScheme: (tabId, scheme) => {
          const tab = browserTab(tabId)
          return browserCall('latch:browser:color-scheme', tab && BROWSER_SCHEMES.has(scheme) ? { tabId: tab.tabId, scheme } : undefined)
        },
        /** The 控制台 and 网络 lists: messages and request summaries, never headers or bodies. */
        logs: tabId => browserCall('latch:browser:logs', browserTab(tabId)),
        zoom: (tabId, direction) => {
          const tab = browserTab(tabId)
          const valid = direction === 'in' || direction === 'out' || direction === 'reset'
          return browserCall('latch:browser:zoom', tab && valid ? { tabId: tab.tabId, direction } : undefined)
        },
        devTools: tabId => browserCall('latch:browser:devtools', browserTab(tabId)),
        /** 清除数据 of a project's partition: its storage, cookies, cache and saved credentials. */
        clearData: projectId => {
          const project = browserProject(projectId)
          return browserCall('latch:browser:clear-data', project && { projectId: project })
        },
        state: tabId => browserCall('latch:browser:state', browserTab(tabId)),
        /** 接手 and 交还给 Agent: the person takes a tab the Agent works in, and gives it back. */
        takeOver: tabId => browserCall('latch:browser:take-over', browserTab(tabId)),
        handBack: tabId => browserCall('latch:browser:hand-back', browserTab(tabId)),
        trustLocal: (tabId, id) =>
          browserCall(
            'latch:browser:trust-local',
            browserTab(tabId) && typeof id === 'string' && /^[a-f0-9-]{36}$/.test(id) ? { tabId, id } : undefined,
          ),
        dialog: (tabId, id, accept, text) =>
          browserCall(
            'latch:browser:dialog',
            browserTab(tabId)
              && typeof id === 'string'
              && /^[a-f0-9-]{36}$/.test(id)
              && typeof accept === 'boolean'
              && (text == null || (accept && typeof text === 'string' && text.length <= 512))
              ? { tabId, id, accept, text: text ?? null }
              : undefined,
          ),
        input: (tabId, action, challenge = null) =>
          browserCall(
            'latch:browser:input',
            browserTab(tabId)
              && (action === 'open'
                ? typeof challenge === 'string' && /^[a-f0-9-]{36}$/.test(challenge)
                : ['bind', 'cancel'].includes(action) && challenge === null)
              ? { tabId, action, challenge }
              : undefined,
          ),
        /** Which session's 浏览器 panel this page shows now (null: none): the Agent works only in a tab in sight. */
        showing: sessionId => {
          const session = sessionId === null ? null : browserSession(sessionId)
          return browserCall('latch:browser:showing', session === undefined ? undefined : { sessionId: session })
        },
        subscribe: callback => {
          if (typeof callback !== 'function') return () => {}
          const listener = (_event, value) => {
            const event = browserEvent(value)
            if (event) callback(event)
          }
          ipcRenderer.on('latch:browser:event', listener)
          return () => ipcRenderer.removeListener('latch:browser:event', listener)
        },
      }),
    }),
  )
