'use strict'
// Latch desktop shell. Started as:
//   electron apps/desktop/src/main.cjs --latch-host-state=<data>/host.json [--latch-user-data=<dir>] [--latch-onboarding=done]
// The renderer loads latch://app/link/; main answers that scheme over the Host's unix socket and
// holds the device key and credential. No environment variable carries a URL or a credential.
const electron = require('electron')

if (typeof electron === 'string' || !electron.app) {
  console.error('[Latch] 桌面端必须由 Electron 启动；检测到 ELECTRON_RUN_AS_NODE，已退出。')
  process.exit(1)
}

const {
  app,
  BaseWindow,
  BrowserWindow,
  clipboard,
  ClipboardItem,
  dialog,
  ipcMain,
  Menu,
  nativeImage,
  Notification,
  nativeTheme,
  powerMonitor,
  powerSaveBlocker,
  protocol,
  safeStorage,
  screen,
  session,
  shell,
  Tray,
  autoUpdater,
  WebContentsView,
  webContents,
} = electron
const { constants: fsConstants } = require('node:fs')
const { createHash } = require('node:crypto')
const { lstat, open: openFile, readdir, readFile, realpath, rm, stat } = require('node:fs/promises')
const { homedir, hostname, totalmem } = require('node:os')
const { dirname, join, resolve } = require('node:path')
const { readHostStateFile, inspectHostState: inspectHostRecord, readBody, resetSocketPool, socketRequest } = require('./host.cjs')
const { coalesceChanges } = require('./coalesce-changes.cjs')
const { generateDeviceKey, openCredentialStore, secureStorageProblem } = require('./credentials.cjs')
// Through the module objects, so the multi-computer end-to-end test's bootstrap can trust its test certificate.
const remotes = require('./remote-proxy.cjs')
const { createLocalUi } = require('./local-ui.cjs')
// Through the module object, so the multi-computer end-to-end test's bootstrap can give it a fake ssh and home.
const sshComputers = require('./ssh-computers.cjs')
const sshControlMod = require('./ssh-control.cjs')
const { createSshPluginAdminHandler } = require('./ssh-plugin-admin.cjs')
const sshDiscoveryMod = require('./ssh-discovery.cjs')
const { createSshTools, CHANNEL: SSH_TOOL_EVENT } = require('./ssh-tools.cjs')
const {
  createComputers,
  createSenderOf,
  createStartHandler,
  createWorkComputerHandler,
  createViewSender,
  createWindowOpener,
  whenLoaded,
} = require('./computers.cjs')
const { apiOf, createPlaceOpener } = require('./computer-navigation.cjs')
const { createWorkDelegationHandler, followDelegations } = require('./work-delegations.cjs')
const { createSessionHandoffHandler } = require('./session-handoff.cjs')
const { createHandoffTrail } = require('./handoff-trail.cjs')
const { createRoomDelegationHandler, followRoomDelegations } = require('./room-delegations.cjs')
const {
  canManageHarnessAccounts,
  createFolderActions,
  createHarnessAccountDirectoryPicker,
  HARNESS_ACCOUNT_DIRECTORY_CHANNEL,
  isTrustedSender,
} = require('./folders.cjs')
const {
  activeReadyIds,
  createAttentionReader,
  createNotifications,
  createUnreadReady,
  createNeedsYou,
  createReportingPage,
  watchNotificationEvents,
  readPreferences: readNotificationPreferences,
  writePreferences: writeNotificationPreferences,
  handleNotificationRequests,
} = require('./notifications.cjs')
const { createTrayController, markImage } = require('./tray.cjs')
const { applyTileBudget } = require('./tile-budget.cjs')
const { createFileActions } = require('./files.cjs')
const { createEditors, readEditorChoice, writeEditorChoice } = require('./editors.cjs')
const { execFile } = require('node:child_process')
const { packagedHostDataDir, packagedLegacyHostDataDir, packagedNode, startPackagedHost } = require('./packaged.cjs')
const cliLinks = require('./cli-link.cjs')
const sshReadinessMod = require('./ssh-readiness.cjs')
const dictationRequests = require('./dictation.cjs')
const { createNetworkSink } = require('./network.cjs')
const { createPreviewBrowser, handleBrowserRequests } = require('./browser.cjs')
const { createAgentRunner, createBrowserProvider } = require('./browser-agent.cjs')
// Through the module objects, so the end-to-end test's bootstrap can give the updater a local feed and a fake installer.
const updates = require('./updater.cjs')
const menus = require('./menu.cjs')
const { createWorkbenchRecovery } = require('./workbench-recovery.cjs')
const {
  ABOUT_BACKGROUND,
  ABOUT_SIZE,
  ABOUT_URL,
  aboutCopy,
  aboutResponse,
  parseAboutAppearance,
  followAboutAppearance,
} = require('./about.cjs')
const { createLocale, currentLocale, defineCopy } = require('./locale.cjs')
const {
  GUIDE_ALLOWED_URL,
  GUIDE_CLOSE_CHANNEL,
  GUIDE_URL,
  LOCAL_NETWORK_OPEN_CHANNEL,
  createLocalNetworkGuide,
  guideBounds,
  guideResponse,
  guideWindowOptions,
} = require('./local-network-guide.cjs')
const {
  LIFECYCLE_CHANNELS,
  createHostSupervisor,
  createKeepAwake,
  createDesktopReports,
  createLoginItem,
  createSystemQuit,
  excludeFromBackup,
  readLaunchRecord,
  readLifecyclePreferences,
  spawnHost,
  writeLaunchRecord,
  writeLifecyclePreferences,
} = require('./lifecycle.cjs')
const {
  createDialogGate,
  OPEN_IN_BROWSER,
  COPY_COMPUTER_LINK,
  createBrowserOpener,
  createLinkCopier,
  concealedClipboardEntry,
  createExternalGesture,
  createExternalOpener,
  createShellProxy,
  debugFlagProblems,
  errorResponse,
  isAllowedRendererDetails,
  allowsFrameNavigation,
  isAppSender,
  isAppUrl,
  parseHostProxyPath,
  sanitizeCrossHostResponse,
  appPermissionHandlers,
  LOCAL_HOME,
  LOCAL_NETWORK_SETTINGS,
  NOTIFICATION_SETTINGS,
  MICROPHONE_SETTINGS,
  SPEECH_SETTINGS,
  SHARING_SETTINGS,
  unexpectedArguments,
} = require('./proxy.cjs')
const { handleOnboardingRequests } = require('./onboarding.cjs')
const { STARTUP_CSP, STARTUP_SIZE, prepareStartup, startupAction, startupDiagnostics, startupPage } = require('./startup-page.cjs')

const APP_URL = 'latch://app/link/'
/** A development run is Electron's own bundle, whose version is Electron's; the repository's manifest says this app's, as the packager writes it into Info.plist. */
const DESKTOP_VERSION = app.isPackaged ? app.getVersion() : /** @type {string} */ (require('../../../package.json').version)
const log = text => console.error(`[Latch] ${text}`)
/** Whether the asking page's window is in full screen: nothing goes in, a boolean comes out, for any window's top page. */
const FULL_SCREEN_CHANNEL = 'latch:window:full-screen'

/** The line the page's top row stands on, in px from the window's top (--lights-line in the page's styles). */
const LIGHTS_LINE = 27

/**
 * Where the traffic lights go so that their centre is LIGHTS_LINE. Electron places them by their top edge, and macOS
 * draws them 14px tall from macOS 26 and 12px in a 16px box before it (preload.cjs tells the page where they end).
 */
function trafficLights() {
  const major = Number.parseInt(process.getSystemVersion(), 10)
  return { x: 16, y: LIGHTS_LINE - (major >= 26 ? 7 : 8) }
}

/** The Host start script of this checkout: the only script the desktop app starts (see lifecycle.cjs). */
const HOST_SCRIPT = resolve(__dirname, '../../../dist/start.js')
const DICTATION_HELPER = resolve(__dirname, '../../../dist/native/latch-dictation')
const PACKAGED_CLI = resolve(__dirname, '../../../../bin/latch')
const SOURCE_CLI = resolve(__dirname, '../../../dist/bin/latch')
const CHECK_INTERVAL_MS = 5_000
/** After a failed request: a short wait gathers the other requests failing with it into one check. */
const LOST_CHECK_DELAY_MS = 100
const LOST_CHECK_INTERVAL_MS = 1_000
const NOTIFICATION_SAFETY_POLL_MS = 30_000

function argument(name) {
  const prefix = `--${name}=`
  const found = process.argv.find(arg => arg.startsWith(prefix))
  return found === undefined ? undefined : found.slice(prefix.length) || undefined
}

const debugFlags = debugFlagProblems([...process.execArgv, ...process.argv], process.env)
if (app.isPackaged) {
  const refused = [...new Set([...debugFlags, ...unexpectedArguments(process.argv.slice(1))])]
  if (refused.length > 0) {
    log(`检测到调试参数或未知参数（${refused.join('、')}），已拒绝启动。`)
    process.exit(1)
  }
} else if (debugFlags.length > 0) {
  // Development runs are driven by test tooling; the Host and shell code are locally modifiable there anyway.
  log(`开发运行：检测到调试参数（${debugFlags.join('、')}）。打包版本会拒绝这些参数。`)
}

app.setName('Latch')
app.setPath('userData', resolve(argument('latch-user-data') ?? join(app.getPath('appData'), 'Latch', 'Desktop')))
const desktopLocale = createLocale(app.getPath('userData'), () => app.getPreferredSystemLanguages())
const NATIVE_COPY = defineCopy(
  {
    chooseConnectionFile: '选择连接文件',
    newWorkAgent: '在这台电脑新建 Agent…',
    exportDiagnostics: '导出诊断',
    workbenchUnavailable: '工作台未能打开',
    reloadWorkbench: '重新载入',
    recoverStart: '回到起始页',
    dismissRecovery: '稍后',
  },
  {
    chooseConnectionFile: 'Choose connection file',
    newWorkAgent: 'Create an Agent on this computer…',
    exportDiagnostics: 'Export diagnostics',
    workbenchUnavailable: 'The workbench could not open',
    reloadWorkbench: 'Reload',
    recoverStart: 'Open Start Page',
    dismissRecovery: 'Later',
  },
)
let hostStatePath = argument('latch-host-state')

protocol.registerSchemesAsPrivileged([
  {
    scheme: 'latch-frame',
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: false,
      stream: false,
      corsEnabled: false,
      allowServiceWorkers: false,
      bypassCSP: false,
    },
  },
  {
    scheme: 'latch',
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      stream: true,
      corsEnabled: false,
      allowServiceWorkers: false,
      bypassCSP: false,
      // V8 keeps the compiled page scripts in each session's own Code Cache, which goes with a removed computer's partition.
      codeCache: true,
    },
  },
])
app.enableSandbox()

// The application icon, the same file the page uses (apps/web/public/icon.png).
const icon = nativeImage.createFromPath(join(__dirname, '../../web/public/icon.png'))
let ready = false

// Below the page's phone breakpoint it drops the title row, and with it what moves the window.
const DESKTOP_MIN_WIDTH = 768

/** @param {{ preload?: boolean, partition?: string, sshManaged?: boolean }} [options] @returns {Electron.WebPreferences} */
function appWebPreferences({ preload = true, partition = undefined, sshManaged = false } = {}) {
  const additionalArguments = []
  // The preload cannot load update-source.cjs from its sandbox; main tells it which build this is.
  if (updates.signedRelease({ packaged: app.isPackaged })) additionalArguments.push('--latch-signed-release')
  if (preload && !partition && app.isPackaged) additionalArguments.push(`--latch-cli-executable=${PACKAGED_CLI}`)
  if (sshManaged && partition) additionalArguments.push('--latch-ssh-managed')
  return {
    ...(preload ? { preload: join(__dirname, 'preload.cjs') } : {}),
    additionalArguments,
    ...(partition ? { partition } : {}),
    focusOnNavigation: false,
    sandbox: true,
    contextIsolation: true,
    nodeIntegration: false,
    nodeIntegrationInWorker: false,
    nodeIntegrationInSubFrames: false,
    webviewTag: false,
    navigateOnDragDrop: false,
    spellcheck: false,
    webSecurity: true,
    allowRunningInsecureContent: false,
    experimentalFeatures: false,
    safeDialogs: true,
    devTools: !app.isPackaged,
  }
}

const workbenchBackground = () => (nativeTheme.shouldUseDarkColors ? '#09090b' : '#ebebef')

/** @param {{ width?: number, height?: number, preload?: boolean, partition?: string, sshManaged?: boolean }} [options] */
function createWindow({ width = 1250, height = 850, preload = true, partition, sshManaged = false } = {}) {
  const window = new BrowserWindow({
    width,
    height,
    minWidth: Math.min(width, DESKTOP_MIN_WIDTH),
    minHeight: Math.min(height, 560),
    title: 'Latch',
    // The window's own colour (--sidebar in @latch-code/ui), so the window shows no flash before the first paint.
    backgroundColor: workbenchBackground(),
    icon,
    // The page's top row holds the traffic lights and moves the window. Their centre is the row's own line, 27px from
    // the window's top in both layouts (the 52px row of 侧栏 stands on it, the 56px bar of 顶栏 within half a pixel);
    // before the shell the enrollment, connection and crash screens draw a strip of the same height. The local error
    // page, which has neither, keeps the standard bar.
    ...(preload && process.platform === 'darwin' ? { titleBarStyle: 'hiddenInset', trafficLightPosition: trafficLights() } : {}),
    webPreferences: appWebPreferences({ preload, partition, sshManaged }),
  })
  // Full screen hides the traffic lights: the page's top row is told, so it starts where it does without them.
  const tellFullScreen = () => {
    if (!window.webContents.isDestroyed()) window.webContents.send(FULL_SCREEN_CHANNEL, window.isFullScreen())
  }
  window.on('enter-full-screen', tellFullScreen)
  window.on('leave-full-screen', tellFullScreen)
  const updateRecovery = () => recoveryOf(contentsOf(window))?.update()
  window.on('show', updateRecovery)
  window.on('hide', updateRecovery)
  window.on('restore', updateRecovery)
  window.on('minimize', updateRecovery)
  return window
}

/** The window that shows the page; folder and file actions answer only its own top-level page. */
let mainWindow
/** What the computers part does when the main window closes, from `startComputers`. */
let mainWindowClosed = () => {}
/** The other computer the main window's page shows, as that page last said; undefined while it shows this Mac. */
let stagedHostId
/** 返回这台 Mac: the main window comes forward showing this Mac, from `startComputers`. */
let returnToMac = () => {}
let latestPlace = 0
/** Marks a request to bring a place forward as the latest one; the answer says whether it still is. */
function beginPlace() {
  const place = ++latestPlace
  return () => place === latestPlace
}
/** @type {WeakMap<Electron.WebContents, ReturnType<typeof createWorkbenchRecovery>>} */
const workbenchRecoveries = new WeakMap()
/** @param {Electron.WebContents | undefined} contents */
const recoveryOf = contents => (contents ? workbenchRecoveries.get(contents) : undefined)
const ownerOf = contents => BrowserWindow.fromWebContents(contents)
function contentsOf(window) {
  return window && !window.isDestroyed() && !window.webContents.isDestroyed() ? window.webContents : undefined
}

/** @param {Electron.BrowserWindow} window @param {Electron.WebContents} contents @param {string} url */
function trackWorkbench(window, contents, url) {
  const recovery = createWorkbenchRecovery(contents, {
    url,
    log,
    active: () => contentsOf(window) === contents && window.isVisible() && !window.isMinimized(),
    offerReload: signal =>
      dialog
        .showMessageBox(window, {
          type: 'warning',
          message: NATIVE_COPY.workbenchUnavailable,
          buttons: [NATIVE_COPY.reloadWorkbench, NATIVE_COPY.recoverStart, NATIVE_COPY.dismissRecovery],
          defaultId: 0,
          cancelId: 2,
          signal,
        })
        .then(answer => (answer.response === 0 ? 'reload' : answer.response === 1 ? 'start' : undefined)),
  })
  workbenchRecoveries.set(contents, recovery)
  return recovery
}

const refusedFolders = { status: 'failed', code: 'shell-refused' }
const trusted = event => isTrustedSender(event, mainWindow?.webContents)
/** @type {ReturnType<typeof dictationRequests.handleDictationRequests> | undefined} */
let dictation
/**
 * Which computer each window's page belongs to: `app` (this Mac, the default) or `h-<hostId>`. Navigation, frames and
 * the renderer's requests stay inside it.
 */
const homes = new WeakMap()
const homeOf = contents => homes.get(contents) ?? LOCAL_HOME
/** Each page's last native click or key, which main checks before an action only a person may start. */
const gestures = new WeakMap()
const dictationGestures = new WeakMap()
/** Other computers' windows by hostId; each in its own partition. */
const remoteWindows = new Map()
const partitionOf = hostId => `persist:latch-host-${hostId}`

function focusWindow(window) {
  if (window.isMinimized()) window.restore()
  window.show()
  window.focus()
  contentsOf(window)?.focus()
}

function revealLocalWorkbench() {
  beginPlace()
  if (!mainWindow || mainWindow.isDestroyed()) openWindow()
  else focusWindow(mainWindow)
}

/**
 * 关于 Latch (about.cjs): one small window with a static page main serves at latch://app/about. It has no preload and
 * runs no script, uses the app session (whose only route is the black-hole proxy), and the navigation guard of every
 * window keeps it on Latch's own address.
 */
let cachedAboutInput
const aboutInput = () =>
  (cachedAboutInput ??= {
    version: app.isPackaged ? app.getVersion() : DESKTOP_VERSION,
    icon: icon.resize({ width: 168, height: 168 }).toDataURL(),
  })
let aboutWindow
const aboutAppearances = new WeakMap()
let aboutOwner
let refreshAbout
/** The window a menu command acts on: the focused one that shows a Latch page (never 关于), else this Mac's. */
function focusedAppWindow() {
  const focused = BrowserWindow.getFocusedWindow()
  const window = focused && focused !== aboutWindow ? focused : mainWindow
  return window && !window.isDestroyed() ? window : null
}

function syncReturnToMac() {
  const item = Menu.getApplicationMenu()?.getMenuItemById('return-to-mac')
  const contents = contentsOf(focusedAppWindow())
  if (item) item.enabled = Boolean(contents && (homeOf(contents) !== LOCAL_HOME || stagedHostId !== undefined))
}

/** The macOS Edit menu invokes native plain-text paste without going through a DOM keydown. */
async function pastePlainText() {
  const window = BrowserWindow.getFocusedWindow()
  if (!window || window === aboutWindow) return
  const contents = contentsOf(window)
  if (!contents) return
  const frame = contents.focusedFrame
  if (!contents.isFocused() || !frame || frame !== contents.mainFrame || !isAppUrl(frame.url, homeOf(contents))) return
  const url = frame.url
  // Mark the focused element before invoking Chromium's paste. Only the native paste event carries clipboard data.
  const marked = await frame.executeJavaScript("document.activeElement?.dispatchEvent(new Event('latch:plain-paste'))").catch(() => false)
  if (
    marked === true
    && !window.isDestroyed()
    && window.isFocused()
    && contentsOf(window) === contents
    && contents.isFocused()
    && contents.focusedFrame === frame
    && !frame.isDestroyed()
    && frame.url === url
  )
    contents.pasteAndMatchStyle()
}

function showAbout() {
  const focused = BrowserWindow.getFocusedWindow()
  if (!aboutWindow || (focused && focused !== aboutWindow)) aboutOwner = contentsOf(focusedAppWindow())
  if (aboutWindow && !aboutWindow.isDestroyed()) {
    refreshAbout(true)
    return
  }
  const fallback = () => (nativeTheme.shouldUseDarkColors ? ABOUT_BACKGROUND.dark : ABOUT_BACKGROUND.light)
  const window = new BrowserWindow({
    ...ABOUT_SIZE,
    resizable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    show: false,
    title: aboutCopy.title,
    backgroundColor: aboutAppearances.get(aboutOwner)?.background ?? fallback(),
    ...(process.platform === 'darwin' ? { titleBarStyle: 'hiddenInset' } : {}),
    webPreferences: {
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      javascript: false,
      webviewTag: false,
      spellcheck: false,
      devTools: false,
    },
  })
  aboutWindow = window
  window.setMenuBarVisibility(false)
  window.once('closed', () => {
    if (aboutWindow === window) {
      aboutWindow = undefined
      aboutOwner = undefined
      refreshAbout = undefined
    }
  })
  // The page takes no keys of its own: Escape closes it, as ⌘W does through the menu.
  window.webContents.on('before-input-event', (event, input) => {
    if (input.type === 'keyDown' && input.key === 'Escape') {
      event.preventDefault()
      window.close()
    }
  })
  refreshAbout = followAboutAppearance(window, () => aboutAppearances.get(aboutOwner), fallback)
  void window.loadURL(ABOUT_URL)
}

/** main as its Host's browser provider (browser-agent.cjs), from `start`; it runs only while the window is open. */
let browserProvider

/**
 * The Local Network guide (local-network-guide.cjs), from `start`: a floating window over System Settings after
 * 「打开系统设置」, in the packaged app only.
 * @type {ReturnType<typeof createLocalNetworkGuide> | undefined}
 */
let localNetworkGuide
let cachedGuideIcon
const guideIcon = () => (cachedGuideIcon ??= { icon: icon.resize({ width: 44, height: 44 }).toDataURL() })

/** The guide's window at the bottom centre of the display nearest the cursor, never focused. */
function openGuideWindow({ onClosed }) {
  const place = () => guideBounds(screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).workArea)
  const window = new BrowserWindow(
    guideWindowOptions({
      preload: join(__dirname, 'local-network-guide-preload.cjs'),
      bounds: place(),
      darwin: process.platform === 'darwin',
    }),
  )
  const contents = window.webContents
  window.setAlwaysOnTop(true, 'floating')
  window.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true })
  window.once('ready-to-show', () => window.showInactive())
  window.once('closed', onClosed)
  void window.loadURL(GUIDE_URL)
  return {
    contents,
    reveal() {
      if (window.isDestroyed()) return
      window.setBounds(place())
      window.showInactive()
    },
    // The same document at #allowed: the page shows 已允许 through :target, with no message to it.
    allowed() {
      if (!window.isDestroyed()) void window.loadURL(GUIDE_ALLOWED_URL)
    },
    close() {
      if (!window.isDestroyed()) window.close()
    },
  }
}

let mainPageUnavailable = false
let mainPageHtmlFullScreen = false

function syncPreviewVisibility() {
  previewBrowser.setWorkbenchVisible(!mainPageHtmlFullScreen)
}

function openWindow() {
  const window = createWindow()
  mainWindow = window
  mainPageUnavailable = false
  mainPageHtmlFullScreen = false
  syncPreviewVisibility()
  // Hide any attached preview-browser WebContentsView while an element in the local page is in HTML fullscreen.
  const setHtmlFullScreen = active => {
    if (mainWindow !== window || mainPageHtmlFullScreen === active) return
    mainPageHtmlFullScreen = active
    syncPreviewVisibility()
  }
  window.webContents.on('did-navigate', (_event, _url, httpResponseCode) => {
    if (httpResponseCode === 502) mainPageUnavailable = true
    else if (httpResponseCode >= 200 && httpResponseCode < 400) mainPageUnavailable = false
    setHtmlFullScreen(false)
    // A new document starts on this Mac, and says so when it goes elsewhere.
    stagedHostId = undefined
    syncReturnToMac()
  })
  window.webContents.on('enter-html-full-screen', () => setHtmlFullScreen(true))
  window.webContents.on('leave-html-full-screen', () => setHtmlFullScreen(false))
  window.webContents.on('render-process-gone', () => setHtmlFullScreen(false))
  window.on('focus', () => localNetworkGuide?.mainFocused())
  previewBrowser.attach(window)
  // Without the window there is no provider: the Host fails the Agent's browser calls at once and never opens Latch.
  browserProvider?.start()
  window.once('closed', () => {
    if (mainWindow === window) mainPageHtmlFullScreen = false
    browserProvider?.stop()
    mainWindowClosed()
  })
  void trackWorkbench(window, window.webContents, APP_URL)
    .load()
    ?.catch(() => {})
  return window
}

/** A session ID as Hosts write them; main hands a page nothing else to open. */
const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/u

/**
 * Brings forward this Mac's window (opening it when closed) on a session of this Mac's Host: the page's notification
 * subscription opens it, and a message that arrives before the page subscribes waits in the preload.
 */
function openLocalSession(sessionId, targetId) {
  revealLocalWorkbench()
  const contents = mainWindow.webContents
  whenLoaded(contents, () => contents.send('latch:notifications:open', sessionId, targetId))
}

/** A 待办's ID as the Host writes it, and a remote delegation's notification event (`rwa:`, `rwd:`, `rwf:`). */
const WORK_ITEM_ID = /^itm_[A-Za-z0-9_-]{22}$/u
const REMOTE_WORK_EVENT_ID = /^rw[adf]:[A-Za-z0-9._:-]{1,300}$/u
const ROOM_ID = /^rm_[A-Za-z0-9_-]{22}$/u
const ROOM_MSG_ID = /^rmsg_[A-Za-z0-9_-]{16,32}$/u
const ROOM_EVENT_ID = /^(?:rdy:(?:at|room)|lim:room|err:room|apr|qst|batch):[A-Za-z0-9._:-]{1,300}$/u

/**
 * Brings forward this Mac's window on a 待办 of this Mac's Host, from the notification of a delegation on a work
 * computer (it has no session here); as with a session, a message that arrives before the page subscribes waits.
 */
function openLocalWorkItem(itemId, eventId) {
  if (typeof itemId !== 'string' || !WORK_ITEM_ID.test(itemId)) return
  revealLocalWorkbench()
  const contents = mainWindow.webContents
  const readId = typeof eventId === 'string' && REMOTE_WORK_EVENT_ID.test(eventId) ? eventId : undefined
  whenLoaded(contents, () => contents.send('latch:notifications:open-item', itemId, readId))
}

/**
 * Brings forward this Mac's window on an Agent Chat Room of this Mac's Host, optionally anchored to one message ID.
 */
function openLocalRoom(roomId, messageId, eventId) {
  if (typeof roomId !== 'string' || !ROOM_ID.test(roomId)) return
  revealLocalWorkbench()
  const contents = mainWindow.webContents
  const msgId = typeof messageId === 'string' && ROOM_MSG_ID.test(messageId) ? messageId : undefined
  const readId = typeof eventId === 'string' && ROOM_EVENT_ID.test(eventId) ? eventId : undefined
  whenLoaded(contents, () => contents.send('latch:notifications:open-room', roomId, msgId, readId))
}

/** The Dock's icon, the page's (a development run would show Electron's); setting it takes a while, so not first. */
function showDockIcon() {
  if (process.platform === 'darwin') app.dock?.setIcon(icon)
}

/**
 * Shows the local error page served by the latch scheme (the renderer may load nothing else), then quits on close.
 * `code` names the step that failed (startup-page.cjs); `detail` is the raw reason, shown behind 详情 and never copied.
 * 重试 starts the app afresh: handlers registered before the failure cannot be registered twice in this process.
 */
function fatal(code, detail) {
  log(`启动失败（${code}）${detail ? `：${detail}` : ''}`)
  showDockIcon()
  const logPath = hostStatePath ? join(dirname(hostStatePath), 'host.log') : undefined
  let copied = false
  if (protocol.isProtocolHandled('latch')) protocol.unhandle('latch')
  protocol.handle(
    'latch',
    () =>
      new Response(
        startupPage({ code, detail, packaged: app.isPackaged, platform: process.platform, log: logPath !== undefined, copied }),
        {
          status: 200,
          headers: { 'content-type': 'text/html; charset=utf-8', 'content-security-policy': STARTUP_CSP, 'cache-control': 'no-store' },
        },
      ),
  )
  const window = createWindow({ ...STARTUP_SIZE, preload: false })
  const contents = window.webContents
  // The page's own record of its last click or key: the shared one is cleared when navigation starts, which a link's
  // click does before `will-navigate`.
  const pressed = createExternalGesture()
  contents.on('before-mouse-event', (_event, input) => pressed.mouse(input))
  contents.on('before-input-event', (_event, input) => pressed.key(input))
  contents.on('will-navigate', event => {
    const action = startupAction(event.url)
    if (!action) return
    event.preventDefault()
    if (!pressed.take()) return
    if (action === 'retry') {
      app.relaunch()
      app.quit()
    } else if (action === 'log' && logPath) {
      void lstat(logPath).then(
        info => shell.showItemInFolder(info.isFile() ? logPath : dirname(logPath)),
        () => shell.showItemInFolder(dirname(logPath)),
      )
    } else if (action === 'copy') {
      const text = startupDiagnostics({
        code,
        version: app.isPackaged ? app.getVersion() : DESKTOP_VERSION,
        packaged: app.isPackaged,
        platform: process.platform,
        arch: process.arch,
        electron: process.versions.electron,
      })
      void clipboard.writeText(text).then(
        () => {
          copied = true
          if (!contents.isDestroyed()) contents.reload()
        },
        () => {},
      )
    }
  })
  void window.loadURL(APP_URL)
  return window
}

async function hardenSession(target, home = LOCAL_HOME) {
  // Only clipboard writes and user-activated fullscreen from the window's own top-level page (proxy.cjs); everything else stays refused.
  const permissions = appPermissionHandlers(home, {
    fromWebContents: contents => ({ webContents: contentsOf(ownerOf(contents)) }),
    homeOf,
    isPreviewTab: contents => previewBrowser.owns(contents),
    gestureOf: contents => gestures.get(contents),
  })
  target.setPermissionRequestHandler(permissions.request)
  target.setPermissionCheckHandler(permissions.check)
  target.setDevicePermissionHandler(() => false)
  // The renderer has no network of its own; every Host connection goes through main, and only to its own computer.
  target.webRequest.onBeforeRequest((details, callback) => {
    callback({ cancel: !isAllowedRendererDetails(details, { packaged: app.isPackaged, home }) })
  })
  const sink = await createNetworkSink()
  app.once('will-quit', () => {
    void sink.close()
  })
  await target.setProxy(sink.proxy)
}

// One native dialog at a time: the external-link confirmation and the folder dialogs share it.
const dialogGate = createDialogGate()
const openExternal = createExternalOpener({
  confirm: (options, parent) => (parent ? dialog.showMessageBox(parent, options) : dialog.showMessageBox(options)),
  open: url => shell.openExternal(url),
  gate: dialogGate,
  log,
})

/** The 浏览器 tab: untrusted pages in their own partitions and with their own rules, driven by `latchShell.browser`. */
const previewBrowser = createPreviewBrowser({
  exchange: (offer, receive, signal) => browserProvider?.exchange(offer, receive, signal) ?? Promise.resolve('expired'),
  BaseWindow,
  WebContentsView,
  Menu,
  nativeImage,
  fromPartition: partition => session.fromPartition(partition),
  window: () => mainWindow,
  // browser.cjs hands over only an internet address the person clicked in the tab a moment ago.
  openExternal: url => openExternal(url, mainWindow, { userGesture: true }),
  log,
})

/**
 * Checks host.json against the Host over host.sock (host.cjs); a Host that checks out also shuts its model gateway's
 * loopback port to the preview tabs, as host-info names it.
 */
async function inspectHostState(state) {
  const result = await inspectHostRecord(state)
  if (result.ok) previewBrowser.blockHost(state, result.info)
  return result
}

app.on('web-contents-created', (_event, contents) => {
  contents.setWebRTCIPHandlingPolicy('disable_non_proxied_udp')
  // A preview tab, or the developer tools opened for one, never gets the app page's rules or network.
  if (previewBrowser.owns(contents)) {
    previewBrowser.guard(contents)
    return
  }
  const gesture = createExternalGesture()
  gestures.set(contents, gesture)
  const dictationGesture = dictationRequests.createDictationGesture()
  dictationGestures.set(contents, dictationGesture)
  contents.on('before-mouse-event', (_event, input) => {
    if (input.type !== 'mouseDown' && input.type !== 'mouseUp') return
    gesture.mouse(input)
    dictationGesture.mouse(input)
  })
  contents.on('before-input-event', (_event, input) => {
    gesture.key(input)
    dictationGesture.key(input)
  })
  const clear = () => {
    gesture.clear()
    dictationGesture.clear()
  }
  contents.on('blur', clear)
  contents.on('did-start-navigation', clear)
  contents.on('render-process-gone', clear)
  contents.setWindowOpenHandler(({ url }) => {
    const owner = ownerOf(contents)
    if (contentsOf(owner) !== contents) return { action: 'deny' }
    // Only this Mac's own page opens a clicked link without a confirmation; another computer's page always confirms.
    const userGesture = contents === mainWindow?.webContents && isAppUrl(contents.getURL()) && gesture.take()
    void openExternal(url, owner ?? undefined, { userGesture })
    return { action: 'deny' }
  })
  const guard = (event, url) => {
    if (!isAppUrl(event.url ?? url, homeOf(contents))) event.preventDefault()
  }
  contents.on('will-navigate', guard)
  contents.on('will-redirect', guard)
  contents.on('will-frame-navigate', event => {
    const home = homeOf(contents)
    if (!(event.isMainFrame ? isAppUrl(event.url, home) : allowsFrameNavigation(event, home))) event.preventDefault()
  })
  contents.on('will-attach-webview', event => event.preventDefault())
})

/** What main reads of a Host's snapshot: sessions, approvals, notifications, Agents and project names. */
const ATTENTION_SNAPSHOT = '/link/api/snapshot?part=attention'

/** A Host API call of main's own, through the proxy with the shell's credential (never one the page made). */
async function hostRequest(proxy, method, path, body, { timeoutMs = 30_000, headers = {} } = {}) {
  const response = await proxy.handle(
    new Request(`latch://app${path}`, {
      method,
      headers: { accept: 'application/json', ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      ...(timeoutMs > 0 ? { signal: AbortSignal.timeout(timeoutMs) } : {}),
    }),
    { shell: true },
  )
  const json = await response.json().catch(() => undefined)
  return { status: response.status, headers: response.headers, json }
}

/**
 * `latchShell.folders`: the native open panel, dropped folders after a native confirmation, a session's own folder
 * saved as a project after a native confirmation, and showing a project's folder in Finder. Main adds folders to the
 * Host itself, through `shellRequest` (the renderer's own requests to the add routes get 403 shell-managed) and signed
 * with the device key; the page never sends a path for these. Every call from anything but the main window's own page
 * is refused.
 */
function handleFolders(proxy, store) {
  const actions = createFolderActions({
    request: (method, path, body) => proxy.shellRequest(method, path, body),
    sign: body => store.signFolders(body),
    pick: options => (mainWindow ? dialog.showOpenDialog(mainWindow, options) : dialog.showOpenDialog(options)),
    confirm: options => (mainWindow ? dialog.showMessageBox(mainWindow, options) : dialog.showMessageBox(options)),
    show: path => {
      shell.showItemInFolder(path)
    },
    async inspect(path) {
      const real = await realpath(path)
      return { real, directory: (await stat(real)).isDirectory() }
    },
    home: () => app.getPath('home'),
    focused: () => mainWindow !== undefined && !mainWindow.isDestroyed() && mainWindow.isFocused(),
    gate: dialogGate,
    log,
  })
  ipcMain.handle('latch:folders:pick', (event, input) => (trusted(event) ? actions.pickFolders(input) : refusedFolders))
  ipcMain.handle('latch:folders:drop', (event, input) => (trusted(event) ? actions.dropFolders(input) : refusedFolders))
  ipcMain.handle('latch:folders:reveal', (event, input) => (trusted(event) ? actions.revealFolder(input) : refusedFolders))
  ipcMain.handle('latch:folders:save-session', (event, input) => (trusted(event) ? actions.saveSessionFolder(input) : refusedFolders))
  ipcMain.handle('latch:folders:clone', (event, input) => (trusted(event) ? actions.cloneRepository(input) : refusedFolders))
  ipcMain.handle('latch:folders:export', (event, input) => (trusted(event) ? actions.exportData(input) : refusedFolders))
  ipcMain.handle('latch:folders:export-agent', (event, input) => (trusted(event) ? actions.exportAgentFolder(input) : refusedFolders))
  const windowFor = event =>
    mainWindow && !mainWindow.isDestroyed() && trusted(event) && event.senderFrame === event.sender.mainFrame ? mainWindow : undefined
  const takeGesture = event => gestures.get(event.sender)?.take() === true
  ipcMain.handle(
    HARNESS_ACCOUNT_DIRECTORY_CHANNEL,
    createHarnessAccountDirectoryPicker({
      windowFor,
      takeGesture,
      canManage: () => canManageHarnessAccounts(proxy),
      pick: (window, options) => dialog.showOpenDialog(window, options),
      home: () => app.getPath('home'),
      gate: dialogGate,
    }),
  )
}

/** One request to the Host over host.sock without a credential, as the command line makes it; resolves with the status. */
async function reportToHost(socketPath, body) {
  const payload = Buffer.from(JSON.stringify(body))
  const { response } = await socketRequest(socketPath, {
    method: 'POST',
    path: '/link/api/host/state',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: payload,
    timeoutMs: 5_000,
  })
  await readBody(response, 64 * 1024, { timeoutMs: 5_000 })
  if (response.statusCode !== 200) throw new Error(`host/state 返回 ${response.statusCode}`)
}

function isAlive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error instanceof Error && 'code' in error && error.code === 'EPERM'
  }
}

/**
 * The supervisor of the Host whose host.json is `statePath`. It may start the Host before the lifecycle runs (the
 * desktop app finding none at startup), so what it reports goes through `hooks`, which startLifecycle fills in.
 */
function hostSupervisor(hostId, statePath, hooks) {
  const dataDir = dirname(statePath)
  return createHostSupervisor({
    hostId,
    async readState() {
      const state = await readHostStateFile(statePath)
      previewBrowser.blockHost(state)
      return state
    },
    inspect: async state => {
      const result = await inspectHostState(state)
      if (result.ok) hooks.onVerified?.(state)
      return result
    },
    alive: isAlive,
    readLaunch: () => readLaunchRecord(dataDir, { script: HOST_SCRIPT, usePackagedNode: app.isPackaged }),
    writeLaunch: record => writeLaunchRecord(dataDir, record),
    startHost: async launch =>
      spawnHost(app.isPackaged ? { ...launch, node: await packagedNode(PACKAGED_CLI) } : launch, { dataDir, env: process.env }),
    terminate: pid => process.kill(pid, 'SIGTERM'),
    report: reportToHost,
    log,
    onChange: view => hooks.onChange(view),
    onActivity: activity => hooks.onActivity(activity),
  })
}

/** A quit within 30 seconds of macOS announcing a logout, restart or shutdown: the system's, which nothing holds. */
const systemQuit = createSystemQuit()

/**
 * Starts the Host again after a crash, keeps the Mac awake while it has work, tells it about sleep and shutdown, and
 * answers the page's lifecycle requests (Settings › 通用). On macOS all of this goes on with no window open: the app
 * keeps running until it is quit. Returns whether macOS opened the app at login, and `watch`, which checks the Host
 * once and then keeps checking it (run after the window opens).
/**
 * @param {{ supervisor: ReturnType<typeof hostSupervisor>, hooks: any, preferences: { keepAwake: boolean }, localHostId: string }} input
 */
function startLifecycle({ supervisor, hooks, preferences, localHostId }) {
  const cliTarget = app.isPackaged ? PACKAGED_CLI : SOURCE_CLI
  const appData = app.getPath('appData')
  const cliAvailable = async () => {
    if (app.isPackaged) return true
    if (argument('latch-user-data')) return false
    if (!(await sshReadinessMod.matchesDefaultHostDataDir({ hostStatePath, appData }))) return false
    return lstat(SOURCE_CLI).then(
      info => info.isFile(),
      () => false,
    )
  }
  const cli = cliLinks.createCliLink({ target: cliTarget, available: cliAvailable })
  /** @type {ReturnType<typeof sshReadinessMod.createSshReadiness> | undefined} */
  let sshReadiness
  ipcMain.handle('latch:cli:get', event => (trusted(event) ? cli.view() : undefined))
  ipcMain.handle('latch:cli:install', async event => {
    if (!trusted(event) || gestures.get(event.sender)?.take() !== true) return undefined
    try {
      const installed = await cli.install()
      sshReadiness?.invalidate?.()
      return installed
    } catch {
      sshReadiness?.invalidate?.()
      return { ...(await cli.view()), error: '无法创建命令行链接，请检查 ~/.local/bin 的权限。' }
    }
  })
  if (process.platform === 'darwin') {
    const readiness = sshReadinessMod.createSshReadiness({
      cli,
      packaged: app.isPackaged,
      target: cliTarget,
      appData,
      localHostId,
      hostStatePath,
    })
    sshReadiness = readiness
    ipcMain.handle('latch:ssh-readiness:get', event => (trusted(event) ? readiness.inspect() : undefined))
    ipcMain.handle('latch:ssh-readiness:open-sharing', event =>
      trusted(event) && gestures.get(event.sender)?.take() === true
        ? openExternal(SHARING_SETTINGS, mainWindow, { userGesture: true })
        : false,
    )
  }
  const userData = app.getPath('userData')
  const managedSsh = { directory: join(userData, 'latch-ssh'), safeStorage }
  let started = false
  const lifecycleView = () => ({ loginItem: loginItem.view(), keepAwake: keepAwake.view(), host: supervisor.view() })
  const broadcast = () => {
    if (!started) return
    // This Mac's lifecycle is for this Mac's page alone; another computer's window has no lifecycle.
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send(LIFECYCLE_CHANNELS.changed, lifecycleView())
  }
  const loginItem = createLoginItem({ app, platform: process.platform, packaged: app.isPackaged })
  // The Host shows in 「电脑」 what this app keeps awake, and that it runs at all.
  // With this process's pid: 「操控这台 Mac」 refuses calls aimed at it (an accident guard, docs/MCP.md).
  const reports = createDesktopReports({ send: body => supervisor.announce({ ...body, pid: process.pid }) })
  const keepAwake = createKeepAwake({
    blocker: powerSaveBlocker,
    onBattery: () => powerMonitor.isOnBatteryPower(),
    enabled: preferences.keepAwake,
    onChange: view => {
      broadcast()
      reports.update(view, supervisor.instance())
    },
  })
  hooks.onChange = hostView => {
    broadcast()
    if (hostView?.status === 'running' && mainPageUnavailable && mainWindow && !mainWindow.isDestroyed()) {
      mainPageUnavailable = false
      void mainWindow.loadURL(APP_URL).catch(() => {})
    }
  }
  hooks.onActivity = activity => {
    keepAwake.setActivity(activity)
    reports.update(keepAwake.view(), supervisor.instance())
  }
  started = true

  const refused = { ok: false, error: 'forbidden', message: '只接受 Latch 页面的请求。' }
  ipcMain.handle(LIFECYCLE_CHANNELS.get, event => (isAppSender(event) ? { ok: true, lifecycle: lifecycleView() } : refused))
  ipcMain.handle(LIFECYCLE_CHANNELS.setLoginItem, (event, enabled) => {
    if (!isAppSender(event) || typeof enabled !== 'boolean') return refused
    try {
      loginItem.set(enabled)
    } catch (error) {
      log(`无法更改登录项：${error instanceof Error ? error.message : '未知错误'}`)
      return { ok: false, error: 'login-item-failed', message: '无法更改登录项，请在「系统设置 › 通用 › 登录项」中检查。' }
    }
    broadcast()
    return { ok: true, lifecycle: lifecycleView() }
  })
  ipcMain.handle(LIFECYCLE_CHANNELS.setKeepAwake, async (event, enabled) => {
    if (!isAppSender(event) || typeof enabled !== 'boolean') return refused
    try {
      await writeLifecyclePreferences(userData, { keepAwake: enabled })
    } catch (error) {
      log(`无法保存设置：${error instanceof Error ? error.message : '未知错误'}`)
      return { ok: false, error: 'preferences-failed', message: '无法保存设置，请重试。' }
    }
    keepAwake.setEnabled(enabled)
    return { ok: true, lifecycle: lifecycleView() }
  })
  ipcMain.handle(LIFECYCLE_CHANNELS.restartHost, async event => {
    if (!isAppSender(event)) return refused
    const result = await supervisor.restartNow()
    broadcast()
    return result.ok ? { ok: true, lifecycle: lifecycleView() } : result
  })
  // The crash-loop banner's 显示日志: host.log selected in the file manager, as the startup page's 打开日志 does. Only
  // the place is shown; nothing of the log reaches the page.
  ipcMain.handle(LIFECYCLE_CHANNELS.showLog, async event => {
    if (!isAppSender(event)) return refused
    const logPath = hostStatePath ? join(dirname(hostStatePath), 'host.log') : undefined
    if (!logPath) return { ok: false, error: 'log-missing', message: '找不到 host.log。' }
    await lstat(logPath).then(
      info => shell.showItemInFolder(info.isFile() ? logPath : dirname(logPath)),
      () => shell.showItemInFolder(dirname(logPath)),
    )
    return { ok: true, lifecycle: lifecycleView() }
  })

  powerMonitor.on('suspend', () => void supervisor.announce({ state: 'sleeping' }))
  powerMonitor.on('resume', () => {
    resetSocketPool()
    // Verify Host socket first so `announce({ state: 'awake' })` hits the current Host, with one retry if still waking.
    void supervisor
      .check()
      .catch(() => {})
      .then(async () => {
        const accepted = await supervisor.announce({ state: 'awake' })
        if (!accepted) {
          setTimeout(() => {
            void supervisor.announce({ state: 'awake' })
          }, 1_500).unref?.()
        }
      })
    hooks.onResume?.()
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send(LIFECYCLE_CHANNELS.resume)
    for (const window of remoteWindows.values()) {
      if (!window.isDestroyed()) window.webContents.send(LIFECYCLE_CHANNELS.resume)
    }
  })
  powerMonitor.on('on-ac', () => keepAwake.powerChanged())
  powerMonitor.on('on-battery', () => keepAwake.powerChanged())
  // A logout, restart or shutdown: the notice records the reason with the Host (it lapses after a minute), and the quit
  // macOS then asks of this app stops the Host while the network is still up (see createSystemQuit).
  powerMonitor.on('shutdown', () => {
    systemQuit.noticed()
    void supervisor.announce({ state: 'stopping', reason: 'shutdown' })
  })
  app.on('before-quit', event => {
    if (!systemQuit.take()) return
    event.preventDefault()
    void supervisor.systemShutdown().finally(() => app.quit())
  })
  let checkTimer
  let lifecycleStopped = false
  const scheduleCheck = () => {
    if (lifecycleStopped) return
    checkTimer = setTimeout(() => {
      checkTimer = undefined
      void supervisor.check().finally(scheduleCheck)
    }, CHECK_INTERVAL_MS)
    checkTimer.unref?.()
  }
  app.on('will-quit', () => {
    lifecycleStopped = true
    if (checkTimer) {
      clearTimeout(checkTimer)
      checkTimer = undefined
    }
    // Best effort while the app ends: the Host hears that nothing is kept awake now.
    void reports.stop()
    supervisor.stop()
    keepAwake.stop()
  })
  // The device credentials and managed SSH key passphrase are encrypted with a key in this Mac's keychain; stay out of backups.
  void excludeFromBackup([join(userData, 'latch-devices'), join(userData, 'latch-ssh')], { log })
  return {
    atLogin: loginItem.openedAtLogin(),
    async watch(options) {
      await supervisor.check(options)
      scheduleCheck()
    },
  }
}

/**
 * `latchShell.updates` and the menu bar. The updater (updater.cjs) reads one fixed feed, verifies it and the download,
 * and installs through the gate; the page only sees its view. 「检查更新…」 in the app menu checks and shows
 * Settings › 关于.
 */
/** @type {(accelerators?: { code: string | null, agents: string | null }) => void} */
let buildMenu = () => {}

/** @param {{ proxy: ReturnType<typeof createShellProxy>, supervisor: ReturnType<typeof hostSupervisor>, preferences: { autoDownload: boolean } }} input */
function startUpdates({ proxy, supervisor, preferences }) {
  const userData = app.getPath('userData')
  const managedSsh = { directory: join(userData, 'latch-ssh'), safeStorage }
  const config = updates.configuration()
  const unsupported = updates.unsupportedReason({ packaged: app.isPackaged, platform: process.platform, source: config })
  const appVersion = app.isPackaged ? app.getVersion() : DESKTOP_VERSION
  const broadcast = view => {
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send(updates.UPDATE_CHANNELS.changed, view)
  }
  const source = unsupported
    ? {
        latest: () => Promise.reject(new updates.UpdateError('check', 'unsupported')),
        download: () => Promise.reject(new Error('unsupported')),
      }
    : updates.createFeedSource({
        feedUrl: /** @type {string} */ (config.feedUrl),
        publicKey: /** @type {string} */ (config.publicKey),
        redirectHosts: config.redirectHosts ?? [],
        assetBase: config.assetBase ?? null,
        platform: process.platform,
        arch: process.arch,
        cacheDir: join(userData, 'updates'),
      })
  const gate = updates.createHostGate({
    request: (method, path, body) => proxy.shellRequest(method, path, body),
    async activity() {
      const state = hostStatePath ? await readHostStateFile(hostStatePath) : undefined
      const checked = state ? await inspectHostState(state) : undefined
      if (!checked?.ok) return undefined
      const { info } = checked
      const activity = info.activity ?? { running: info.activeSessions ?? 0, waiting: 0 }
      return { running: activity.running, waiting: activity.waiting, version: info.version, protocol: info.protocol }
    },
  })
  const updater = updates.createUpdater({
    appVersion,
    platform: process.platform,
    source,
    installer: updates.createElectronInstaller({
      autoUpdater,
      stopHost: () => supervisor.stopForUpdate(),
      restartHost: () => supervisor.restartNow(),
      serve: file => updates.serveVerifiedFile(file),
    }),
    gate,
    preferences,
    savePreferences: value => updates.writeUpdatePreferences(userData, value),
    unsupported,
    log,
    onChange: broadcast,
  })
  const channels = updates.UPDATE_CHANNELS
  const answer = handler => (event, input) => (isAppSender(event) ? handler(input) : undefined)
  ipcMain.handle(
    channels.get,
    answer(() => updater.view()),
  )
  ipcMain.handle(
    channels.check,
    answer(() => updater.check()),
  )
  ipcMain.handle(
    channels.download,
    answer(() => updater.download()),
  )
  ipcMain.handle(
    channels.install,
    answer(when => updater.install(when === 'at-quit' ? 'at-quit' : 'now')),
  )
  ipcMain.handle(
    channels.cancelWaiting,
    answer(() => updater.cancelWaiting()),
  )
  ipcMain.handle(
    channels.setAutoDownload,
    answer(async enabled => {
      if (typeof enabled !== 'boolean') return updater.view()
      try {
        return await updater.setAutoDownload(enabled)
      } catch (error) {
        log(`无法保存更新设置：${error instanceof Error ? error.message : '未知错误'}`)
        return updater.view()
      }
    }),
  )

  // 检查更新…: the main window comes forward on 设置 › 关于, and a check starts.
  const showUpdates = () => {
    void updater.check()
    if (!ready) return
    revealLocalWorkbench()
    const contents = mainWindow.webContents
    whenLoaded(contents, () => contents.send(channels.show))
  }
  // Code and 我的 Agent from the menu: the focused window's page goes there; only the place's name crosses.
  const showSpace = space => {
    if (space !== 'code' && space !== 'agents') return
    contentsOf(focusedAppWindow())?.send('latch:space', space)
  }
  // 用默认外观打开: the focused window's page is loaded again with `#safe` (menu.cjs).
  const openSafeMode = () => {
    const contents = contentsOf(focusedAppWindow())
    if (contents) menus.openSafeMode(contents, { home: homeOf(contents) })
  }
  const reloadPage = () => {
    const workbench = contentsOf(focusedAppWindow())
    if (recoveryOf(workbench)?.reloadFailed()) return
    const focused = webContents.getFocusedWebContents()
    if (focused) (webContents.getAllWebContents().find(contents => contents.devToolsWebContents === focused) ?? focused).reload()
    else workbench?.reload()
  }
  // The menu bar, built again when the focused window's keys for Code and 我的 Agent differ (`menus.spaceMenu`).
  buildMenu = accelerators => {
    if (process.platform !== 'darwin') return
    Menu.setApplicationMenu(
      Menu.buildFromTemplate(
        menus.menuTemplate({
          packaged: app.isPackaged,
          onAbout: showAbout,
          onSettings: () => contentsOf(focusedAppWindow())?.send('latch:settings:show'),
          onCheckForUpdates: showUpdates,
          onPastePlainText: () => void pastePlainText(),
          onSpace: showSpace,
          onSafeMode: openSafeMode,
          onReturnToMac: () => returnToMac(),
          onReload: reloadPage,
          ...(accelerators ? { accelerators } : {}),
        }),
      ),
    )
    syncReturnToMac()
  }
  buildMenu()

  // The same gate for a quit the user starts: an install at quit waits for nothing that runs; a waiting install is given
  // up. A quit macOS starts (logout, restart, shutdown) is never held; the update waits for the next time.
  let quitHeld = false
  app.on('before-quit', event => {
    if (quitHeld || systemQuit.active() || !updater.holdsQuit({ system: false })) return
    event.preventDefault()
    quitHeld = true
    void updater.quitting().then(
      tookOver => {
        if (!tookOver) app.quit()
      },
      () => app.quit(),
    )
  })
  powerMonitor.on('resume', () => updater.resume())
  app.on('will-quit', () => updater.stop())
  updater.start()
}

/**
 * `latchShell.files`: a file a message refers to, shown in Finder, previewed with Quick Look or opened with its
 * default application. The page sends the session and the reference; main asks the Host, which checks the file,
 * audits the action and gives main the real path. Every call from anything but the main window's own page is refused.
 */
function handleFiles(proxy) {
  const home = app.getPath('home')
  const editors = createEditors({
    // Application bundles in the usual folders only; JetBrains Toolbox keeps its IDEs in a folder of its own.
    async listApps() {
      const folders = ['/Applications', join(home, 'Applications'), join(home, 'Applications', 'JetBrains Toolbox')]
      const lists = await Promise.all(
        folders.map(folder =>
          readdir(folder)
            .then(names => names.filter(name => name.endsWith('.app')).map(name => join(folder, name)))
            .catch(() => []),
        ),
      )
      // The real bundle: the one whose Info.plist is checked is the one `open -a` starts.
      const real = await Promise.all(lists.flat().map(path => realpath(path).catch(() => undefined)))
      return [...new Set(real.flatMap(path => (path !== undefined && path.endsWith('.app') ? [path] : [])))]
    },
    bundleIdOf: appPath =>
      new Promise(done => {
        execFile(
          '/usr/bin/plutil',
          ['-extract', 'CFBundleIdentifier', 'raw', '-o', '-', join(appPath, 'Contents', 'Info.plist')],
          { timeout: 5_000, maxBuffer: 4096, shell: false },
          (error, stdout) => done(error ? undefined : String(stdout).trim()),
        )
      }),
    launch: args =>
      new Promise((done, fail) => {
        execFile('/usr/bin/open', args, { timeout: 15_000, shell: false }, error => (error ? fail(error) : done()))
      }),
    readChoice: () => readEditorChoice(app.getPath('userData')),
    writeChoice: id => writeEditorChoice(app.getPath('userData'), id),
    platform: process.platform,
  })
  const actions = createFileActions({
    request: (method, path, body) => hostRequest(proxy, method, path, body),
    show: path => {
      shell.showItemInFolder(path)
    },
    quickLook: (path, name) => {
      if (!mainWindow) throw new Error('没有窗口')
      mainWindow.previewFile(path, name)
    },
    open: path => shell.openPath(path),
    editor: (path, line) => editors.openPath(path, line),
    async inspect(path) {
      const info = await lstat(path)
      return { real: await realpath(path), file: info.isFile(), symlink: info.isSymbolicLink() }
    },
    async readHead(path, bytes) {
      const handle = await openFile(path, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | fsConstants.O_NONBLOCK)
      try {
        const buffer = Buffer.alloc(bytes)
        const { bytesRead } = await handle.read(buffer, 0, bytes, 0)
        return new Uint8Array(buffer.subarray(0, bytesRead))
      } finally {
        await handle.close()
      }
    },
    platform: process.platform,
    log,
  })
  ipcMain.handle('latch:files:inspect', (event, input) => (trusted(event) ? actions.inspectFile(input) : refusedFolders))
  ipcMain.handle('latch:files:known', (event, input) => (trusted(event) ? actions.knownFiles(input) : refusedFolders))
  ipcMain.handle('latch:files:reveal', (event, input) => (trusted(event) ? actions.revealFile(input) : refusedFolders))
  ipcMain.handle('latch:files:quicklook', (event, input) => (trusted(event) ? actions.quickLookFile(input) : refusedFolders))
  ipcMain.handle('latch:files:open', (event, input) => (trusted(event) ? actions.openFile(input) : refusedFolders))
  // An application starts only for the main window's own page, right after a real click or key there, and only once a
  // chosen editor is installed: the Host's audit record is not written for a launch that cannot happen.
  ipcMain.handle('latch:files:editor', async (event, input) => {
    if (!trusted(event)) return refusedFolders
    if (gestures.get(event.sender)?.take() !== true) return { status: 'refused', code: 'gesture-required' }
    if ((await editors.list()).chosen === null) return { status: 'refused', code: 'no-editor' }
    return actions.editorFile(input)
  })
  ipcMain.handle('latch:editors:list', event => (trusted(event) ? editors.list() : refusedFolders))
  // 诊断导出 (设置 › 关于): main asks the Host for the bundle and writes it where the person chose in the save panel.
  // The page learns only whether a file was written; the bundle never passes through it.
  ipcMain.handle('latch:diagnostics:export', async event => {
    if (!trusted(event)) return refusedFolders
    if (!mainWindow || mainWindow.isDestroyed() || !mainWindow.isFocused()) return { status: 'refused', code: 'not-focused' }
    const stamp = new Date().toISOString().slice(0, 10)
    if (!dialogGate.enter()) return { status: 'busy' }
    let chosen
    try {
      chosen = await dialog.showSaveDialog(mainWindow, {
        title: NATIVE_COPY.exportDiagnostics,
        defaultPath: join(app.getPath('downloads'), `latch-diagnostics-${stamp}.json`),
        filters: [{ name: 'JSON', extensions: ['json'] }],
        properties: ['createDirectory', 'showOverwriteConfirmation'],
      })
    } finally {
      dialogGate.leave()
    }
    if (!chosen || chosen.canceled || !chosen.filePath) return { status: 'canceled' }
    try {
      const answer = await hostRequest(proxy, 'POST', '/link/api/diagnostics', {})
      if (answer.status !== 200 || answer.json?.format !== 'latch-diagnostics') {
        const code =
          typeof answer.json?.error === 'string' && /^[a-z0-9-]{1,64}$/.test(answer.json.error) ? answer.json.error : 'host-unavailable'
        return { status: 'failed', code }
      }
      const handle = await openFile(
        chosen.filePath,
        fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_TRUNC | (fsConstants.O_NOFOLLOW ?? 0),
        0o600,
      )
      try {
        await handle.chmod(0o600)
        await handle.writeFile(JSON.stringify(answer.json, null, 2) + '\n')
      } finally {
        await handle.close()
      }
      return { status: 'saved' }
    } catch {
      log('无法导出诊断')
      return { status: 'failed', code: 'write-failed' }
    }
  })
  ipcMain.handle('latch:editors:choose', async (event, id) => {
    if (!trusted(event)) return refusedFolders
    try {
      return await editors.choose(id)
    } catch {
      log('无法保存编辑器设置')
      return { status: 'failed', code: 'save-failed' }
    }
  })
}

/** This Mac's name as other computers list this app: `<name> 上的 Latch`, one plain line. */
function deviceNameHere() {
  const name = hostname()
    .replace(/\.local$/u, '')
    .replace(/[^\p{L}\p{N} ._-]/gu, '')
    .trim()
    .slice(0, 40)
  return name ? `${name} 上的 Latch` : 'Mac 上的 Latch'
}

const COMPUTER_CHANNELS = Object.freeze({
  list: 'latch:computers:list',
  open: 'latch:computers:open',
  /** Main → a computer's own window: open that session. */
  session: 'latch:computers:session',
  /** Main → this Mac's page: show that computer, and a place on it. */
  shellNavigate: 'latch:computers:shell-navigate',
  /** Page → main: start a new session on that computer. */
  start: 'latch:computers:start',
  /** Main → a computer's own window: show your start screen, or an Agent's page. */
  startHere: 'latch:computers:start-here',
  add: 'latch:computers:add',
  cancelAdd: 'latch:computers:cancel-add',
  /** This Mac's page: the SSH aliases of ~/.ssh/config, and adding one's computer over SSH. */
  sshHosts: 'latch:computers:ssh-hosts',
  addSsh: 'latch:computers:add-ssh',
  sshPrompt: 'latch:computers:ssh-prompt',
  startSshHost: 'latch:computers:start-ssh-host',
  manageSsh: 'latch:computers:manage-ssh',
  trustCertificate: 'latch:computers:trust-certificate',
  remove: 'latch:computers:remove',
  changed: 'latch:computers:changed',
  cloudHandoffChanged: 'latch:computers:cloud-handoff-changed',
})
const CODE_FILE_LIMIT = 4096

/**
 * Other computers (computers.cjs, remote-proxy.cjs), each in a partition of its own whose `latch:` and `latch-frame:`
 * schemes reach only that computer's Host. The main window's page draws them itself; a computer opens in a window of its
 * own when asked for one, or when its Latch speaks another API version. Main alone reads the link from the clipboard or
 * a code file. The handlers are registered at once; `load` reads the saved list and starts looking at each computer.
 */
function startComputers({ localHostId, localState, localSnapshot, localRequest, onSnapshot, onChange, onForget }) {
  const userData = app.getPath('userData')
  const handoffTrail = createHandoffTrail({ directory: userData })
  const localUi = createLocalUi({ uiDir: resolve(__dirname, '../../../dist/web') })
  const managedSsh = { directory: join(userData, 'latch-ssh'), safeStorage }
  const sshControl = sshControlMod.createSshControl({
    managedSsh,
    requireIdentity: id => computers.requireSshIdentity(id),
    authorized: (hostId, target) => controlBinding(hostId)?.sshTarget === target,
    sharedMaster: id => computers.sshMaster(id),
  })
  const sshPluginAdmin = createSshPluginAdminHandler({
    control: sshControl,
    sshBinding: hostId => computers.sshPluginBinding(hostId),
    localRequest,
    onMutated: hostId => void computers.probe(hostId),
  })
  const setup = { cache: join(userData, 'linux-runtime') }
  /** Each partition is hardened and given its handlers once, however many opens race for it. */
  const prepared = new Map()
  /** @type {ReturnType<typeof createComputers>} */
  let computers

  function prepareSession(hostId) {
    let pending = prepared.get(hostId)
    if (!pending) {
      const target = session.fromPartition(partitionOf(hostId))
      pending = (async () => {
        await hardenSession(target, `h-${hostId}`)
        // Removed while this ran: its handlers are not registered, so a later add starts clean.
        if (prepared.get(hostId) !== pending) throw new Error('这台电脑已移除')
        for (const scheme of ['latch', 'latch-frame']) if (target.protocol.isProtocolHandled(scheme)) target.protocol.unhandle(scheme)
        const missing = () => new Response(null, { status: 404 })
        target.protocol.handle('latch', request => {
          const proxy = computers.proxyFor(hostId)
          return proxy?.handle(request, request.signal, { pluginAdmin: pluginAdminFor(hostId, request, proxy, false) }) ?? missing()
        })
        target.protocol.handle('latch-frame', request => computers.proxyFor(hostId)?.previewFrame(request) ?? missing())
        return target
      })()
      prepared.set(hostId, pending)
      pending.catch(() => {
        if (prepared.get(hostId) === pending) prepared.delete(hostId)
      })
    }
    return pending
  }

  const notFound = { ok: false, error: 'computer-not-found', message: '找不到这台电脑。' }
  /** Each other computer's window hears of a change only when its own view changed (never what waits elsewhere). */
  const sendRemote = createViewSender((contents, view) => contents.send(COMPUTER_CHANNELS.changed, view))
  // Several changes in one turn (a computer coming online, an upload's progress) are one push of the view after them.
  const broadcast = coalesceChanges(kind => {
    // Before the saved list is read only this Mac is known, and a page would take the others to be gone.
    if (!computers.isListed()) return
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send(COMPUTER_CHANNELS.changed, computers.view({ full: true }))
    // What waits on a computer is this Mac's page's alone: other computers' windows hear nothing of it.
    if (kind === 'attention') return
    const view = computers.view()
    for (const window of remoteWindows.values()) if (!window.isDestroyed()) sendRemote(window.webContents, view)
  })

  /** @typedef {import('./computer-navigation.cjs').Place} Place */

  /**
   * Asks the main window's page for a computer and a place on it. The page goes there, or says why not; which computer
   * is in front is what it reports (`set-active`), never what it was asked.
   * @param {string} hostId @param {Place} place
   */
  function showInMain(hostId, { destination, draft }) {
    revealLocalWorkbench()
    const contents = mainWindow.webContents
    whenLoaded(contents, () => {
      if (computers.has(hostId))
        contents.send(COMPUTER_CHANNELS.shellNavigate, hostId, destination, destination?.kind === 'new-session' ? draft : undefined)
    })
    return { ok: true }
  }

  /**
   * Opens (or brings forward) a computer's own window on a place. The IDs go only to that computer's own page, which
   * opens a session as its notification click would.
   * @param {string} hostId @param {Place} [place]
   */
  async function showInOwn(hostId, { destination, draft } = {}) {
    beginPlace()
    if (!computers.isListed()) await computers.whenListed()
    const proxy = computers.proxyFor(hostId)
    if (!proxy) return notFound
    let window
    try {
      window = await openRemote(hostId)
    } catch {
      return notFound
    }
    if (!window || window.isDestroyed() || computers.proxyFor(hostId) !== proxy) return notFound
    if (!destination) return { ok: true }
    const contents = window.webContents
    whenLoaded(contents, () => {
      if (computers.proxyFor(hostId) !== proxy) return
      if (destination.kind === 'session') contents.send(COMPUTER_CHANNELS.session, destination.taskId, destination.messageId)
      else if (destination.kind === 'new-session') contents.send(COMPUTER_CHANNELS.startHere, undefined, draft)
      else contents.send(COMPUTER_CHANNELS.startHere, destination.kind === 'new-agent' ? 'new' : destination.agentId)
    })
    return { ok: true }
  }

  const goTo = createPlaceOpener({
    localHostId,
    computers: {
      isListed: () => computers.isListed(),
      whenListed: () => computers.whenListed(),
      proxyFor: hostId => computers.proxyFor(hostId),
      stateOf: hostId => computers.stateOf(hostId),
      probe: hostId => computers.probe(hostId),
    },
    begin: beginPlace,
    hasOwnWindow: hostId => remoteWindows.get(hostId)?.isDestroyed() === false,
    api: (hostId, proxy) =>
      apiOf(
        proxy.state(),
        computers.view({ full: true }).computers.find(item => item.hostId === hostId)?.apiVersion,
        remotes.LOCAL_API_VERSION,
      ),
    showInMain,
    showInOwn,
  })

  const isSessionId = value => typeof value === 'string' && SESSION_ID.test(value)
  const isRoomId = value => typeof value === 'string' && /^rm_[A-Za-z0-9_-]{22}$/u.test(value)
  /** @returns {Place} */
  const sessionPlace = (taskId, messageId = undefined) =>
    isSessionId(taskId) ? { destination: { kind: 'session', taskId, ...(isSessionId(messageId) ? { messageId } : {}) } } : {}
  /** Shows a computer, or a session of it, in the window it is shown in. */
  const showComputer = (hostId, taskId, messageId = undefined) => goTo(hostId, sessionPlace(taskId, messageId))
  const showComputerRoom = (hostId, roomId) => goTo(hostId, isRoomId(roomId) ? { destination: { kind: 'room', roomId } } : {})
  /** 「需要你」 on this Mac's page, which lists what waits on every computer. */
  const showNeedsYou = () => goTo(localHostId, { destination: { kind: 'inbox' } })
  /** Shows a session in the computer's own window, opening one; this Mac's is the main window. */
  const openComputer = (hostId, taskId, messageId = undefined) =>
    (hostId === localHostId ? goTo : showInOwn)(hostId, sessionPlace(taskId, messageId))

  // One window per computer: opens that race share one attempt, and an open window is brought forward.
  const openRemote = createWindowOpener({
    existing: hostId => {
      const window = remoteWindows.get(hostId)
      return window && !window.isDestroyed() ? window : undefined
    },
    focus: focusWindow,
    async create(hostId) {
      const proxy = computers.proxyFor(hostId)
      if (!proxy) throw new Error('这台电脑已移除')
      await prepareSession(hostId)
      if (computers.proxyFor(hostId) !== proxy) throw new Error('这台电脑已移除')
      const window = createWindow({ partition: partitionOf(hostId), sshManaged: Boolean(computers.sshBinding(hostId)) })
      homes.set(window.webContents, `h-${hostId}`)
      remoteWindows.set(hostId, window)
      window.on('closed', () => {
        if (remoteWindows.get(hostId) === window) remoteWindows.delete(hostId)
      })
      void trackWorkbench(window, window.webContents, `latch://h-${hostId}/link/`)
        .load()
        ?.catch(() => {})
      return window
    },
  })

  /** @type {ReturnType<typeof followDelegations> | undefined} */
  let delegations
  /** @type {ReturnType<typeof followRoomDelegations> | undefined} */
  let roomDelegations
  /** @type {Map<string, { live: boolean, room: boolean, cancel: boolean }>} */
  const remoteDeliveryFeatures = new Map()
  let localRoomWakeTimer

  computers = createComputers({
    directory: userData,
    localHostId,
    local: () => ({ name: hostname().replace(/\.local$/u, ''), state: localState() }),
    openStore: hostId => openCredentialStore({ directory: join(userData, 'latch-devices'), hostId, safeStorage, log }),
    makeProxy: input => {
      const bound = input.store?.binding?.()
      if (bound && 'kind' in bound && bound.kind === 'ssh') {
        const port = Number(new URL(bound.origin).port)
        const tunnel = sshComputers.createSshTunnel({
          target: bound.sshTarget,
          remotePort: port,
          controlPath: () => computers.sshMaster(input.hostId),
          ...(bound.managedKey === true ? { managedSsh } : {}),
        })
        return remotes.createRemoteProxy({
          ...input,
          kind: 'ssh',
          origin: bound.origin,
          request: remotes.createSshRequest(tunnel),
          localUi,
          log,
        })
      }
      return remotes.createRemoteProxy({ ...input, localUi, log })
    },
    enroll: (link, hooks) => remotes.enrollRemote({ link, name: deviceNameHere(), ...hooks }),
    parseLink: text => remotes.parseComputerLink(text),
    async forgetPartition(hostId) {
      void sshControl.close(hostId)
      const target = session.fromPartition(partitionOf(hostId))
      const preparing = prepared.get(hostId)
      prepared.delete(hostId)
      remoteWindows.delete(hostId)
      // Every window of that computer's partition goes, not only the one in the list.
      for (const window of BrowserWindow.getAllWindows())
        if (!window.isDestroyed() && window.webContents.session === target) window.destroy()
      // A first open may still be preparing the partition: let it finish (it then registers nothing), then unregister.
      await preparing?.catch(() => {})
      for (const scheme of ['latch', 'latch-frame']) if (target.protocol.isProtocolHandled(scheme)) target.protocol.unhandle(scheme)
      await target.clearStorageData()
      await target.clearCache()
      // Chromium may still write a file or two after the session is cleared; the folder goes again a moment later, and
      // any that is left is removed at the next start (below).
      const folder = join(userData, 'Partitions', `latch-host-${hostId}`)
      await rm(folder, { recursive: true, force: true }).catch(() => {})
      setTimeout(() => {
        if (!computers.known(hostId)) void rm(folder, { recursive: true, force: true }).catch(() => {})
      }, 2_000).unref()
      remoteDeliveryFeatures.delete(hostId)
      onForget(hostId)
      // Where sessions were handed to it names the computer and its sessions: that goes with the computer.
      void handoffTrail.removeHost(hostId).catch(() => {})
    },
    onChange: kind => {
      try {
        sshTools.reconcile()
      } catch (error) {
        log?.(`ssh-tools reconcile failed: ${error instanceof Error ? error.message : String(error)}`)
      }
      broadcast(kind)
      onChange(kind)
      if (kind !== 'attention' && computers.remotes().length > 0) {
        delegations?.soon()
        roomDelegations?.soon()
      }
    },
    focused: () => BrowserWindow.getAllWindows().some(window => !window.isDestroyed() && window.isFocused()),
    onSnapshot: (hostId, snapshot) => {
      const features = snapshot?.catalog?.features
      if (features && typeof features === 'object') {
        remoteDeliveryFeatures.set(hostId, {
          live: features.agentDeliveryLive === true,
          room: features.agentDeliveryRoom === true,
          cancel: features.agentDeliveryCancel === true,
        })
      }
      onSnapshot(hostId, computers.nameOf(hostId), snapshot)
      roomDelegations?.soonForHost?.(hostId)
    },
    log,
  })

  /** `full` for this Mac's page, `remote` for a listed computer's own window, otherwise undefined. */
  const senderCheck = createSenderOf({
    homeOf,
    isAppUrl,
    localHome: LOCAL_HOME,
    mainContents: () => mainWindow?.webContents,
    isRemoteContents: (hostId, contents) => {
      const window = remoteWindows.get(hostId)
      return window && !window.isDestroyed() && window.webContents === contents
    },
    has: hostId => computers.has(hostId),
  })
  const senderOf = event => senderCheck(event)?.kind
  const refused = { ok: false, error: 'forbidden', message: '只接受 Latch 页面的请求。' }
  const noGesture = { ok: false, error: 'gesture-required', message: '请在 Latch 页面上点按后再试。' }
  const isDisplayedPage = contents => {
    const owner = ownerOf(contents)
    return Boolean(owner && !owner.isDestroyed() && owner.webContents === contents)
  }
  /** Calls whose gesture was taken before the saved list was read (listedFor), as if it were taken now. */
  const takenEarly = new WeakSet()
  const gestureOf = event => takenEarly.delete(event) || (isDisplayedPage(event.sender) && gestures.get(event.sender)?.take() === true)
  /**
   * The window opens before the saved list of computers is read (load), so the first calls would see only this Mac. A
   * call that names a computer not known yet waits for the list; its gesture, good for a second, is taken first and
   * counts when the handler asks for it. Once the list is read nothing waits and a refused call uses no gesture.
   * False when the call needed a gesture now and had none.
   */
  async function listedFor(event, hostId) {
    if (computers.isListed() || typeof hostId !== 'string' || computers.has(hostId)) return true
    if (!gestureOf(event)) return false
    takenEarly.add(event)
    await computers.whenListed()
    return true
  }

  ipcMain.on('latch:computers:set-active', (event, hostId) => {
    if (senderOf(event) !== 'full' || event.senderFrame !== event.sender.mainFrame) return
    if (typeof hostId !== 'string' || !computers.has(hostId)) return
    stagedHostId = hostId === localHostId ? undefined : hostId
    syncReturnToMac()
  })
  ipcMain.handle(COMPUTER_CHANNELS.list, async event => {
    if (!senderOf(event)) return refused
    if (!computers.isListed()) await computers.whenListed()
    // Checked again: the page may have gone while the list was read.
    const sender = senderOf(event)
    if (!sender) return refused
    return sender === 'full' ? computers.view({ full: true }) : sendRemote.seen(event.sender, computers.view())
  })
  // One look at a computer that is not answering, on a person's press. The list itself carries the result to the page.
  ipcMain.handle('latch:computers:retry', async (event, hostId) => {
    const frame = event.senderFrame
    if (!frame || frame !== event.sender.mainFrame || senderOf(event) !== 'full' || !gestureOf(event)) return refused
    if (typeof hostId !== 'string' || !/^[a-z2-7]{52}$/u.test(hostId)) return refused
    const state = await computers.retry(hostId)
    return state ? { ok: true, state } : refused
  })
  ipcMain.handle('latch:computers:older', async (event, hostId, after) => {
    const frame = event.senderFrame
    if (!frame || frame !== event.sender.mainFrame || senderOf(event) !== 'full' || !gestureOf(event)) return
    const page = await computers.olderSessions(hostId, after)
    if (!event.sender.isDestroyed() && event.senderFrame === frame && senderOf(event) === 'full') return page
  })
  ipcMain.handle(COMPUTER_CHANNELS.open, async (event, hostId, taskId) => {
    const frame = event.senderFrame
    if (!senderOf(event) || !frame || frame !== event.sender.mainFrame) return refused
    if (!(await listedFor(event, hostId))) return noGesture
    const sender = senderOf(event)
    if (!sender) return refused
    // A page may not pull a window to the front on its own: only after a click or key on it.
    if (!gestureOf(event)) return noGesture
    if (typeof hostId !== 'string' || !computers.has(hostId)) return { ok: false, error: 'computer-not-found', message: '找不到这台电脑。' }
    // Only this Mac's page opens a session on another computer, and only one main last saw there (waiting or listed),
    // or verified on-demand when scrolled past the in-memory pagination cap.
    if (taskId !== undefined) {
      if (sender !== 'full' || typeof taskId !== 'string') return notFound
      if (!computers.waits(hostId, taskId) && !(await computers.verifyTask(hostId, taskId))) return notFound
      if (event.sender.isDestroyed() || event.senderFrame !== frame || senderOf(event) !== 'full') return refused
    }
    return openComputer(hostId, taskId)
  })
  const startHandler = createStartHandler({
    senderOf: senderCheck,
    gestureOf,
    has: hostId => computers.has(hostId),
    localHostId,
    startOn: (hostId, draft) => goTo(hostId, { destination: { kind: 'new-session' }, draft }),
  })
  ipcMain.handle(COMPUTER_CHANNELS.start, async (event, hostId, draftText) => {
    if (!senderCheck(event)) return refused
    return (await listedFor(event, hostId)) ? startHandler(event, hostId, draftText) : noGesture
  })
  const workComputer = createWorkComputerHandler({
    senderOf: event => (isDisplayedPage(event.sender) ? senderCheck(event) : undefined),
    gestureOf,
    localHostId,
    proxyFor: hostId => computers.proxyFor(hostId),
    localSnapshot,
    navigate: (hostId, agentId) => goTo(hostId, { destination: agentId === 'new' ? { kind: 'new-agent' } : { kind: 'agent', agentId } }),
    choose: (hostId, list) =>
      new Promise(resolve => {
        const window = mainWindow
        if (!window || window.isDestroyed() || !window.isFocused()) return resolve(undefined)
        const header = { label: computers.nameOf(hostId) ?? '', enabled: false }
        const seenNames = new Set()
        const duplicateNames = new Set()
        for (const item of list) {
          if (seenNames.has(item.name)) duplicateNames.add(item.name)
          seenNames.add(item.name)
        }
        const choices = list.map(({ id, name }) => ({
          label: name.replaceAll('&', '&&') + (duplicateNames.has(name) ? ' · ' + id.slice(-8) : ''),
          click: () => resolve(id),
        }))
        const menu = Menu.buildFromTemplate([
          header,
          ...choices,
          { type: 'separator' },
          { label: NATIVE_COPY.newWorkAgent, click: () => resolve('new') },
        ])
        // The native menu can close before its selected item's click is delivered.
        menu.popup({ window, callback: () => setImmediate(() => resolve(undefined)) })
      }),
  })
  ipcMain.handle('latch:computers:work-agent', workComputer)
  const workPosts = createWorkDelegationHandler({
    senderOf: event => (!event.sender.isDestroyed() && isDisplayedPage(event.sender) ? senderCheck(event) : undefined),
    gestureOf,
    localRequest,
    proxyFor: hostId => computers.proxyFor(hostId),
    // Keep the source work item available for a follow-up while the result opens at its exact turn.
    openSession: openComputer,
    async confirm({ hostId, agentId, agentName, text }) {
      const parent = mainWindow
      if (!parent || parent.isDestroyed() || !parent.isFocused() || !dialogGate.enter()) return false
      try {
        const english = currentLocale() === 'en'
        const name = computers.nameOf(hostId) ?? ''
        // Show invisible formatting marks literally; they must not reorder or hide the destination or the message.
        const visible = value =>
          value.replace(/[\p{Cf}\p{Cc}]/gu, c => (['\n', '\t'].includes(c) ? c : '⟨U+' + c.codePointAt(0).toString(16).toUpperCase() + '⟩'))
        const choice = await dialog.showMessageBox(parent, {
          type: 'question',
          buttons: english ? ['Cancel', 'Send'] : ['取消', '发送'],
          defaultId: 0,
          cancelId: 0,
          noLink: true,
          message: english
            ? 'Send this post to the linked computer? The target Agent will use its own permissions to handle it.'
            : '发给绑定的电脑？目标 Agent 会按自己的权限处理这条发言。',
          detail: [
            english
              ? 'The source work item keeps this post if that computer is offline or the request times out. Check the status there and click Retry to send again.'
              : '如果那台电脑离线或发送超时，发言会保存在来源待办。可在那里刷新状态，需要再次发送时请点「重试」。',
            '',
            visible(name) + ' · ' + hostId,
            visible(agentName ?? 'Agent') + ' · ' + agentId,
            '',
            visible(text),
          ].join('\n'),
        })
        return choice.response === 1
      } finally {
        dialogGate.leave()
      }
    },
  })
  ipcMain.handle('latch:computers:work-post', async (event, action, itemId, input) => {
    const result = await workPosts(event, action, itemId, input)
    if (result?.ok && (action === 'delegate' || action === 'retry')) delegations?.soon()
    return result
  })
  const cloudHandoffs = createSessionHandoffHandler({
    trail: handoffTrail,
    senderOf: event => (!event.sender.isDestroyed() && isDisplayedPage(event.sender) ? senderCheck(event) : undefined),
    gestureOf,
    localRequest,
    proxyFor: hostId => computers.proxyFor(hostId),
    onPendingChanged(sourceKey, pending) {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send(COMPUTER_CHANNELS.cloudHandoffChanged, { sourceKey, pending })
      }
    },
    async confirm({
      hostId,
      mode,
      workspaceName,
      folderName,
      repoKey,
      branch,
      commit,
      siblingFolders,
      harnessName,
      agentName,
      useWorktree,
      text,
    }) {
      const parent = mainWindow
      if (!parent || parent.isDestroyed() || !parent.isFocused() || !dialogGate.enter()) return false
      try {
        const english = currentLocale() === 'en'
        const name = computers.nameOf(hostId) ?? ''
        const visible = value =>
          String(value ?? '').replace(/[\p{Cf}\p{Cc}]/gu, c =>
            ['\n', '\t'].includes(c) ? c : '⟨U+' + (c.codePointAt(0) ?? 0).toString(16).toUpperCase() + '⟩',
          )
        const targetLine =
          mode === 'agent'
            ? english
              ? `Agent: ${visible(agentName || 'Agent')}`
              : `接手的 Agent：${visible(agentName || 'Agent')}`
            : [
                workspaceName
                  ? english
                    ? `Project: ${visible(workspaceName)}`
                    : `项目：${visible(workspaceName)}`
                  : english
                    ? 'Project: Default workspace'
                    : '项目：默认目录',
                folderName ? (english ? `Folder: ${visible(folderName)}` : `文件夹：${visible(folderName)}`) : '',
                repoKey ? visible(repoKey) : '',
                branch || commit ? [branch ? visible(branch) : '', commit ? `@${visible(commit)}` : ''].filter(Boolean).join(' ') : '',
                harnessName ? `Harness: ${visible(harnessName)}` : '',
                useWorktree
                  ? english
                    ? 'New Git worktree from verified target HEAD'
                    : '从接手的电脑上已核验的 HEAD 新建独立 Git 工作树'
                  : '',
              ]
                .filter(Boolean)
                .join(' · ')
        const siblingSummary =
          mode === 'code' && useWorktree && Array.isArray(siblingFolders) && siblingFolders.length > 0
            ? (english
                ? 'Additional Git folders in this project that will also create worktrees from their HEAD: '
                : '同项目还将从各自 HEAD 同步新建工作树的仓库目录：')
              + siblingFolders
                .map(folder => {
                  const ref = [folder.branch ? visible(folder.branch) : '', folder.commit ? `@${visible(folder.commit)}` : '']
                    .filter(Boolean)
                    .join(' ')
                  return ref ? `${visible(folder.name)} (${ref})` : visible(folder.name)
                })
                .join(english ? ', ' : '、')
            : ''
        const charCount = [...text].length
        const choice = await dialog.showMessageBox(parent, {
          type: 'question',
          buttons: english ? ['Cancel', 'Hand off'] : ['取消', '交给其他电脑'],
          defaultId: 0,
          cancelId: 0,
          noLink: true,
          message: english ? `Hand off this task to ${visible(name)}?` : `将任务交给 ${visible(name)} 继续执行？`,
          detail: [
            english
              ? 'Starts a new task on the destination computer from this summary. Local uncommitted changes will not be synced, the local session will not stop automatically, and approvals/questions still require your confirmation.'
              : '将基于下方完整说明在接手的电脑新建任务；本机未提交的改动不会同步，本机原会话也不会自动停止。若中途触发审批或提问，仍需你确认后继续。',
            '',
            `${visible(name)} · ${hostId}`,
            targetLine,
            ...(siblingSummary ? [siblingSummary] : []),
            english ? `Full outgoing content (${charCount} chars):` : `完整外发内容（共 ${charCount} 字）：`,
            '',
            visible(text),
          ].join('\n'),
        })
        return choice.response === 1
      } finally {
        dialogGate.leave()
      }
    },
  })
  ipcMain.handle('latch:computers:cloud-handoff', (event, op, input) => cloudHandoffs(event, op, input))
  // Delegations to a work computer go on while no 待办 page is open: main reads their receipts in the background.
  delegations = followDelegations(workPosts, {
    localRequest,
    hasRemotes: () => computers.remotes().length > 0,
    idleMs: 60_000,
  })
  app.on('will-quit', () => delegations?.stop())
  const roomTurns = createRoomDelegationHandler({
    senderOf: event => (!event.sender.isDestroyed() && isDisplayedPage(event.sender) ? senderCheck(event) : undefined),
    gestureOf,
    localRequest,
    proxyFor: hostId => computers.proxyFor(hostId),
    featuresFor: hostId => remoteDeliveryFeatures.get(hostId),
    openSession: showComputer,
  })
  ipcMain.handle('latch:computers:room-turn', async (event, action, roomId, input) => {
    if (action === 'sync') {
      if (senderOf(event) !== 'full' || !isDisplayedPage(event.sender)) return refused
      roomDelegations?.soon()
      return { ok: true }
    }
    const result = await roomTurns(event, action, roomId, input)
    if (result?.ok && (action === 'dispatch' || action === 'retry' || action === 'cancel')) roomDelegations?.soon()
    return result
  })
  roomDelegations = followRoomDelegations(roomTurns, {
    localRequest,
    withMeta: true,
    activeEveryMs: 700,
    hasRemotes: () => computers.remotes().length > 0,
    isHostOnline: hostId => computers.stateOf(hostId) === 'online',
    isFocused: () => BrowserWindow.getAllWindows().some(window => !window.isDestroyed() && window.isVisible()),
    idleMs: 60_000,
  })
  app.on('will-quit', () => {
    if (localRoomWakeTimer) clearTimeout(localRoomWakeTimer)
    roomDelegations?.stop()
  })
  ipcMain.handle(COMPUTER_CHANNELS.add, async (event, source) => {
    if (senderOf(event) !== 'full') return refused
    if (!gestureOf(event)) return noGesture
    let text
    if (source === 'file') {
      if (!dialogGate.enter()) return { ok: false, error: 'busy', message: '另一个对话框正在打开。' }
      try {
        const picked = await dialog.showOpenDialog(mainWindow, {
          title: NATIVE_COPY.chooseConnectionFile,
          properties: ['openFile', 'dontAddToRecent'],
        })
        if (picked.canceled || picked.filePaths.length !== 1) return { ok: false, error: 'canceled', message: '' }
        const path = picked.filePaths[0]
        const info = await lstat(path)
        if (!info.isFile() || info.size > CODE_FILE_LIMIT) return { ok: false, error: 'invalid-file', message: '这个文件不是连接文件。' }
        text = await readFile(path, 'utf8')
      } catch {
        return { ok: false, error: 'file-unreadable', message: '无法读取这个文件。' }
      } finally {
        dialogGate.leave()
      }
    } else text = await clipboard.readText()
    const added = await computers.add(text)
    // A file without a link says so as a file, not as the clipboard.
    const result =
      source === 'file' && !added.ok && 'error' in added && added.error === 'invalid-link'
        ? { ...added, error: 'invalid-file', message: '这个文件不是连接文件。' }
        : added
    // A link that added its computer is spent: the clipboard forgets it if it still holds it.
    if (result.ok && source !== 'file') {
      const digest = value => createHash('sha256').update(value).digest('hex')
      const used = digest(text)
      if (digest(String(await clipboard.readText())) === used) await clipboard.clear()
    }
    return result
  })
  ipcMain.handle(COMPUTER_CHANNELS.cancelAdd, event => (senderOf(event) === 'full' ? computers.cancelAdd() : refused))
  // ~/.ssh/config of the person who runs Latch; a separate user-data folder (as the tests use) reads none.
  const sshHome = () => sshComputers.settings.home ?? (argument('latch-user-data') === undefined ? homedir() : undefined)
  ipcMain.handle(COMPUTER_CHANNELS.sshHosts, async event => {
    if (senderOf(event) !== 'full') return refused
    return { ok: true, hosts: await sshComputers.readSshHosts({ home: sshHome() }).catch(() => []) }
  })
  const sshDiscovery = sshDiscoveryMod.createSshDiscovery()
  /** @type {Map<number, () => void>} */
  const discoveryStops = new Map()
  const stopDiscoveryFor = id => {
    const stop = discoveryStops.get(id)
    if (!stop) return
    discoveryStops.delete(id)
    stop()
  }
  app.on('will-quit', () => sshDiscovery.stopAll())
  ipcMain.on('latch:computers:ssh-discover:start', event => {
    if (senderOf(event) !== 'full' || event.senderFrame !== event.sender.mainFrame || !isDisplayedPage(event.sender)) return
    const contents = event.sender
    const id = contents.id
    stopDiscoveryFor(id)
    const release = sshDiscovery.subscribe(hosts => {
      if (!contents.isDestroyed() && senderOf({ sender: contents, senderFrame: contents.mainFrame }) === 'full') {
        contents.send('latch:computers:ssh-discovered', { hosts })
      }
    })
    const cleanup = () => stopDiscoveryFor(id)
    contents.once('destroyed', cleanup)
    contents.once('did-start-navigation', cleanup)
    discoveryStops.set(id, () => {
      contents.removeListener('destroyed', cleanup)
      contents.removeListener('did-start-navigation', cleanup)
      release()
    })
  })
  ipcMain.on('latch:computers:ssh-discover:stop', event => {
    if (event.sender) stopDiscoveryFor(event.sender.id)
  })
  ipcMain.handle(COMPUTER_CHANNELS.addSsh, async (event, rawTarget) => {
    if (senderOf(event) !== 'full') return refused
    const parsed = sshComputers.parseSshTarget(rawTarget)
    if (!parsed) return { ok: false, error: 'ssh-target-invalid', message: '请输入有效的 SSH 主机别名或 user@host[:端口]。' }
    if (!gestureOf(event)) return noGesture
    return computers.add(undefined, {
      ...(parsed.isAlias ? { alias: parsed.display } : {}),
      sshTarget: parsed.display,
      generateKey: generateDeviceKey,
      parseTunnelLink: text => remotes.parseSshTunnelLink(text),
      openTunnel: ({ target, remotePort, controlPath, managedKey }) =>
        remotes.createSshRequest(
          sshComputers.createSshTunnel({
            target,
            remotePort,
            ...(controlPath ? { controlPath } : {}),
            ...(managedKey ? { managedSsh } : {}),
          }),
        ),
      read: (signal, publicKey, onPrompt, onStep) =>
        sshComputers.fetchSshInvitations({
          target: parsed.display,
          publicKey,
          onPrompt,
          onStep,
          setup,
          managedSsh,
          signal,
        }),
    })
  })
  const sshTools = createSshTools({
    binding: (hostId, projectId) => computers.sshToolsBinding(hostId, projectId),
    master: sshControl.verifiedMaster,
    authorize: async () => {
      const device = (await localSnapshot())?.device
      return device?.listener === 'unix' && device.dataScope === 'all' && device.scopes?.includes('run') === true
    },
    // The trusted local panel has just consumed a gesture for this owned loopback listener.
    visit: url => openExternal(url, mainWindow, { userGesture: true }),
  })
  // The SSH page can ask this Mac to show its own sheet. Starting a terminal or a port
  // still needs a second, local gesture. No terminal or forwarding data goes back to it.
  ipcMain.handle('latch:computers:ssh-show', (event, requestedId, projectId) => {
    const sender = senderCheck(event)
    const hostId = sender?.kind === 'full' ? requestedId : sender?.hostId
    if (!sender || !hostId || !computers.sshToolsBinding(hostId, projectId) || !isDisplayedPage(event.sender)) return refused
    // In the trusted local main window, check the 1s press without burning the one-shot allowance so the newly opened
    // SSH terminal tab can consume that exact press to connect immediately; remote windows still require a second local gesture.
    const localPress =
      sender.kind === 'full'
      && (gestures.get(event.sender)?.recent(1000) === true || gestures.get(event.sender)?.takePanelShortcut() === true)
    if (!localPress && !gestureOf(event) && !(sender.kind === 'remote' && gestures.get(event.sender)?.takePanelShortcut())) return noGesture
    const window = mainWindow
    if (!window || window.isDestroyed()) return refused
    focusWindow(window)
    window.webContents.send(SSH_TOOL_EVENT, { type: 'show', hostId, projectId })
    return { ok: true }
  })
  ipcMain.handle('latch:computers:ssh-action', (event, input) => {
    if (senderOf(event) !== 'full' || event.senderFrame !== event.sender.mainFrame) return refused
    if (!['ack', 'close'].includes(input?.op) && !isDisplayedPage(event.sender)) return refused
    return sshTools.invoke(event.sender, input, () => gestureOf(event)).catch(() => refused)
  })
  ipcMain.handle(COMPUTER_CHANNELS.manageSsh, async (event, hostId, mode) => {
    if (senderOf(event) !== 'full' || typeof hostId !== 'string' || !['reconnect', 'update', 'systemd'].includes(mode)) return refused
    const binding = computers.sshBinding(hostId)
    if (!binding || ((mode === 'update' || mode === 'systemd') && !controlBinding(hostId))) return refused
    if (!gestureOf(event)) return noGesture
    if (mode === 'update' && sshTools.busy(hostId))
      return { ok: false, error: 'ssh-host-busy', message: '请先关闭这台电脑的 SSH 终端和端口转发。' }
    const existing = {
      hostId,
      mode,
      managedKey: binding.managedKey,
      loopbackPort: binding.loopbackPort,
      requireIdentity: computers.requireSshIdentity(hostId),
    }
    return computers.add(undefined, {
      existingId: hostId,
      sshTarget: binding.sshTarget,
      read: (signal, _publicKey, onPrompt, onStep) =>
        sshComputers.fetchSshInvitations({ target: binding.sshTarget, existing, setup, signal, onPrompt, onStep, managedSsh }),
    })
  })
  ipcMain.handle(COMPUTER_CHANNELS.sshPrompt, (event, promptId, input) => {
    if (senderOf(event) !== 'full') return refused
    if (!gestureOf(event)) return noGesture
    return computers.answerSshPrompt(promptId, input)
  })
  ipcMain.handle(COMPUTER_CHANNELS.startSshHost, async (event, targetOrHostId) => {
    if (senderOf(event) !== 'full') return refused
    if (typeof targetOrHostId !== 'string' || !targetOrHostId.trim()) {
      return { ok: false, error: 'ssh-target-invalid', message: '请输入有效的 SSH 主机别名或 user@host[:端口]。' }
    }
    const raw = targetOrHostId.trim()
    const listedBinding = /^[a-z2-7]{52}$/u.test(raw) ? computers.sshBinding(raw) : undefined
    if (!listedBinding) return refused
    if (!gestureOf(event)) return noGesture
    const result = await sshControl.startHost({ hostId: raw, ...listedBinding })
    if (result.ok && listedBinding) void computers.probe(raw, { force: true })
    return result
  })
  function controlBinding(hostId, { allowOffline = false } = {}) {
    if (!allowOffline && computers.stateOf(hostId) !== 'online') return
    return !allowOffline && computers.requireSshIdentity(hostId)
      ? computers.sshToolsBinding(hostId, undefined)
      : computers.sshBinding(hostId)
  }
  // Navigation chooses the UI source after window creation. This hint is per document,
  // and grants no authority: pluginAdminFor checks it and the device on every call.
  ipcMain.handle('latch:ssh-plugin-management', event => {
    const sender = senderCheck(event)
    return Boolean(
      sender?.kind === 'remote'
      && isDisplayedPage(event.sender)
      && computers.sshBinding(sender.hostId)
      && computers.proxyFor(sender.hostId)?.uiSource() === 'local',
    )
  })
  const sshControlHandlers = sshControlMod.createSshControlHandlers({
    senderOf: event => (!event.sender.isDestroyed() && isDisplayedPage(event.sender) ? senderCheck(event) : undefined),
    gestureOf,
    sshBinding: hostId => controlBinding(hostId),
    control: sshControl,
    onMutated: hostId => void computers.probe(hostId),
  })
  const offlineDiagnosticHandlers = sshControlMod.createSshControlHandlers({
    senderOf: event => (!event.sender.isDestroyed() && isDisplayedPage(event.sender) ? senderCheck(event) : undefined),
    gestureOf,
    sshBinding: hostId => controlBinding(hostId, { allowOffline: true }),
    control: sshControl,
    onMutated: hostId => void computers.probe(hostId),
  })
  for (const [channel, baseHandler] of Object.entries(sshControlHandlers)) {
    const isDiagnostic = channel === sshControlMod.SSH_CONTROL_CHANNELS.doctor || channel === sshControlMod.SSH_CONTROL_CHANNELS.logs
    const handler = isDiagnostic ? offlineDiagnosticHandlers[channel] : baseHandler
    ipcMain.handle(channel, async (event, ...args) => {
      const sender = senderCheck(event)
      let targetHostId
      if (sender?.kind === 'full') {
        targetHostId = typeof args[0] === 'string' && /^[a-z2-7]{52}$/u.test(args[0]) ? args[0] : undefined
      } else if (sender?.kind === 'remote' && sender.hostId) {
        targetHostId = sender.hostId
      }
      if (!targetHostId) return refused
      const frame = event.senderFrame
      const generation = computers.generation(targetHostId)
      const result = await handler(event, ...args)
      if (event.sender.isDestroyed() || event.sender.mainFrame !== frame) return refused
      if (
        !isDiagnostic
        && channel !== sshControlMod.SSH_CONTROL_CHANNELS.restartHost
        && (computers.generation(targetHostId) !== generation || !controlBinding(targetHostId))
      )
        return refused
      return result
    })
  }
  ipcMain.handle(COMPUTER_CHANNELS.trustCertificate, (event, hostId) => {
    if (senderOf(event) !== 'full') return refused
    if (!gestureOf(event)) return noGesture
    return computers.trustCertificate(hostId)
  })
  ipcMain.handle(COMPUTER_CHANNELS.remove, (event, hostId) => {
    if (senderOf(event) !== 'full') return refused
    if (!gestureOf(event)) return noGesture
    return computers.remove(hostId)
  })
  // 显示 › Code and 我的 Agent work only while the focused window's page has said it has the two places (its Host has
  // 我的 Agent). The page sends only that yes or no; a page that loads a new document says it again.
  const spaceMenu = menus.spaceMenu({
    // The window the items act on: the focused one, else this Mac's (as showSpace does).
    focused: () => contentsOf(focusedAppWindow()) ?? null,
    item: id => Menu.getApplicationMenu()?.getMenuItemById(id),
    rebuild: accelerators => buildMenu(accelerators),
  })
  const syncSpaceMenu = (rebuildLabels = false) => {
    spaceMenu.sync(rebuildLabels)
    syncReturnToMac()
  }
  mainWindowClosed = () => {
    stagedHostId = undefined
    syncSpaceMenu()
  }
  returnToMac = () => void goTo(localHostId)
  ipcMain.on('latch:locale', (event, preference, language) => {
    if (!trusted(event)) return
    if (desktopLocale.set(preference, language)) syncSpaceMenu(true)
  })
  ipcMain.on('latch:about:appearance', (event, value) => {
    const frame = event.senderFrame
    if (
      !senderOf(event)
      || !frame
      || frame.detached
      || frame !== event.sender.mainFrame
      || !frame.url.startsWith(`latch://${homeOf(event.sender)}/link/`)
    )
      return
    const appearance = parseAboutAppearance(value)
    if (!appearance || aboutAppearances.get(event.sender)?.css === appearance.css) return
    aboutAppearances.set(event.sender, appearance)
    if (event.sender === aboutOwner) refreshAbout?.()
  })
  ipcMain.on('latch:space:ready', (event, ready) => {
    if (!senderOf(event) || typeof ready !== 'boolean') return
    spaceMenu.ready(event.sender, ready)
  })
  // The page's keys for Code and 我的 Agent and whether a binding already uses ⌘⇧V.
  ipcMain.on('latch:space:keys', (event, keys) => {
    const sender = senderOf(event)
    if (!sender) return
    if (sender === 'remote') gestures.get(event.sender)?.setPanelChord(menus.spaceAccelerator(keys?.terminal) ? keys.terminal : undefined)
    spaceMenu.keys(event.sender, keys)
  })
  app.on('browser-window-blur', (_event, window) => {
    const contents = contentsOf(window)
    if (contents) gestures.get(contents)?.clear()
    syncSpaceMenu()
  })
  app.on('will-quit', () => {
    sshTools.closeAll()
    computers.stop()
    void sshControl.closeAll()
  })
  app.on('browser-window-focus', () => {
    computers.refocus()
    syncSpaceMenu()
  })
  async function load() {
    await computers.start()
    // The page storage of a computer that is no longer listed (removed while Chromium still wrote to it).
    const partitions = await readdir(join(userData, 'Partitions')).catch(() => [])
    for (const name of partitions) {
      const match = /^latch-host-([a-z2-7]{52})$/u.exec(name)
      if (match && !computers.known(match[1]))
        await rm(join(userData, 'Partitions', name), { recursive: true, force: true }).catch(() => {})
    }
  }
  function wake() {
    delegations?.soon()
    roomDelegations?.soon()
  }
  function wakeRoomsDebounced() {
    if (!computers.remotes().length || localRoomWakeTimer) return
    localRoomWakeTimer = setTimeout(() => {
      localRoomWakeTimer = undefined
      roomDelegations?.soon()
    }, 150)
    localRoomWakeTimer.unref?.()
  }

  /**
   * Routes `/link/hosts/<hostId>/api/*` requests from Mac's unified `latch://app/` workbench to the owning Host's proxy
   * with full TLS certificate pinning, credential isolation, and response sanitization (never leaking cookies or HTML).
   */
  function rewriteProxyRequest(url, request) {
    const hasBody = request.method !== 'GET' && request.method !== 'HEAD' && request.body !== null
    return new Request(url, {
      method: request.method,
      headers: request.headers,
      ...(hasBody ? { body: request.body, duplex: 'half' } : {}),
      signal: request.signal,
    })
  }

  // webRequest admits these calls only from the top frame. Keep the window, frame,
  // proxy and device authority bound across every await, including reconnects.
  function pluginAdminFor(hostId, request, proxy, unified) {
    if (!request.url.includes('/api/plugin') && !request.url.includes('/api/ssh-plugin-settings/')) return undefined
    const deviceId = proxy.deviceId()
    const home = unified ? LOCAL_HOME : `h-${hostId}`
    const window = unified ? mainWindow : remoteWindows.get(hostId)
    const contents = window && !window.isDestroyed() ? window.webContents : undefined
    const frame = contents?.mainFrame
    const claimGesture = gestures.get(contents)?.capture()
    const generation = computers.generation(hostId)
    const current = () =>
      Boolean(
        contents
        && !contents.isDestroyed()
        && isDisplayedPage(contents)
        && contents.mainFrame === frame
        && isAppUrl(frame.url, home)
        && computers.proxyFor(hostId) === proxy
        && proxy.deviceId() === deviceId
        && computers.generation(hostId) === generation
        && (unified || proxy.uiSource() === 'local'),
      )
    return () =>
      sshPluginAdmin({
        hostId,
        request,
        current,
        deviceId,
        prepareAutoReply: body =>
          proxy.handle(
            new Request(`latch://h-${hostId}/link/api/plugins/lark/auto-reply/prepare`, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body,
              signal: request.signal,
            }),
            request.signal,
            { sameApiOnly: true },
          ),
        origin: `latch://${home}`,
        hasGesture: () => current() && claimGesture?.() === true,
      })
  }

  async function routeHostRequest(request, localProxy) {
    const parsed = parseHostProxyPath(request.url)
    if (!parsed) return undefined
    if (request.headers.get('origin') === 'null') {
      return errorResponse(403, 'untrusted-frame', '文档预览不能访问工作台接口')
    }
    if (!computers.isListed()) await computers.whenListed()
    if (parsed.hostId === localHostId) {
      return localProxy.handle(rewriteProxyRequest(`latch://${LOCAL_HOME}/link/${parsed.apiPath}${parsed.search}`, request))
    }
    const remoteProxy = computers.proxyFor(parsed.hostId)
    if (!remoteProxy) return errorResponse(404, 'computer-not-found', '找不到这台电脑。')
    const rewritten = rewriteProxyRequest(`latch://h-${parsed.hostId}/link/${parsed.apiPath}${parsed.search}`, request)
    const response = await remoteProxy.handle(rewritten, request.signal, {
      sameApiOnly: true,
      pluginAdmin: pluginAdminFor(parsed.hostId, rewritten, remoteProxy, true),
    })
    return sanitizeCrossHostResponse(response, { download: parsed.download })
  }

  /** Serves per-host isolated sandbox frames (`latch-frame://h-<hostId>/...`) embedded inside Mac's unified shell. */
  async function routeHostFrame(request) {
    let url
    try {
      url = new URL(request.url)
    } catch {
      return undefined
    }
    const match = /^h-([a-z2-7]{52})$/u.exec(url.hostname)
    if (!match) return undefined
    if (!computers.isListed()) await computers.whenListed()
    const remoteProxy = computers.proxyFor(match[1])
    if (!remoteProxy) return errorResponse(404, 'preview-unavailable', '文档预览器不可用')
    return remoteProxy.previewFrame(request, { ancestorHome: LOCAL_HOME })
  }

  return {
    computers,
    showComputer,
    showComputerRoom,
    showNeedsYou,
    routeHostRequest,
    routeHostFrame,
    load,
    wake,
    wakeRoomsDebounced,
  }
}

async function start() {
  // Before anything awaits: the first page's process reads the switch when it starts.
  applyTileBudget({ commandLine: app.commandLine, displays: screen.getAllDisplays(), memoryBytes: totalmem() })
  // Independent startup I/O runs concurrently while keeping session hardening, locale and credentials ready before any window.
  const userData = app.getPath('userData')
  const managedSsh = { directory: join(userData, 'latch-ssh'), safeStorage }
  /** @type {{ onChange: (view: { status?: string }) => void, onActivity: (activity: { running: number, waiting: number }) => void, onVerified?: (state: { socketPath: string, instanceId?: string }) => void, onResume?: () => void }} */
  const hooks = { onChange: () => {}, onActivity: () => {} }
  const boot = await prepareStartup({
    loadLocale: () => desktopLocale.load(),
    hardenSession: () => hardenSession(session.defaultSession),
    readPreferences: () =>
      Promise.all([readNotificationPreferences(userData), readLifecyclePreferences(userData), updates.readUpdatePreferences(userData)]),
    storageProblem: () => secureStorageProblem(safeStorage),
    packaged: app.isPackaged,
    hostStatePath,
    startPackagedHost: () => {
      const appData = app.getPath('appData')
      return startPackagedHost({
        launcher: PACKAGED_CLI,
        dataDir: packagedHostDataDir({ appData }),
        legacyDataDir: packagedLegacyHostDataDir({ appData }),
      })
    },
    readHostState: path => readHostStateFile(path),
    inspectHost: state => inspectHostState(state),
    restartFromLaunchRecord: async statePath => {
      // Not running: the launch record left by an earlier start says how to start it (after a crash, or at login). One
      // attempt, by the supervisor that then watches this Host; when it fails, the page below says so.
      const record = await readLaunchRecord(dirname(statePath), { script: HOST_SCRIPT, usePackagedNode: app.isPackaged })
      if (!record?.launch) return undefined
      const supervisedId = record.hostId
      const supervisor = hostSupervisor(record.hostId, statePath, hooks)
      const started = await supervisor.restartNow({ retry: false })
      if (!started.ok) return { supervisor, supervisedId }
      const state = await readHostStateFile(statePath)
      const checked = state ? await inspectHostState(state) : undefined
      return { supervisor, supervisedId, state, checked }
    },
    openCredentials: hostId => openCredentialStore({ directory: join(userData, 'latch-devices'), hostId, safeStorage, log }),
  })
  if (boot.hostStatePath) hostStatePath = boot.hostStatePath
  if (!boot.ok) return fatal(boot.code, boot.detail)
  const { state, checked, store, preferences } = boot
  let { supervisor, supervisedId } = boot
  previewBrowser.blockHost(state)
  if (!supervisor || supervisedId !== state.hostId) supervisor = hostSupervisor(state.hostId, hostStatePath, hooks)

  let socketPath = state.socketPath
  let socketInstanceId = state.instanceId
  let socketGeneration = 1
  let verifying
  hooks.onVerified = verified => {
    if (verified.socketPath !== socketPath || verified.instanceId !== socketInstanceId) {
      socketPath = verified.socketPath
      socketInstanceId = verified.instanceId
      socketGeneration++
      resetSocketPool()
    }
  }
  // A request or stream that found no Host has main look at once rather than at its next 5 s check: a crashed Host is
  // started again a second later. At most one such look a second.
  let lostCheck
  let lostCheckAt = 0
  const hostLost = () => {
    if (lostCheck !== undefined) return
    lostCheck = setTimeout(
      () => {
        lostCheck = undefined
        lostCheckAt = Date.now()
        void supervisor?.check({ prompted: true }).catch(() => {})
      },
      Math.max(LOST_CHECK_DELAY_MS, lostCheckAt + LOST_CHECK_INTERVAL_MS - Date.now()),
    )
    lostCheck.unref?.()
  }
  const proxy = createShellProxy({
    hostId: state.hostId,
    store,
    log,
    hostLost,
    resolveSocket() {
      if (socketPath) return Promise.resolve(socketPath)
      // After a connection error, accept a restarted Host only if host.json still names the same identity.
      verifying ??= (async () => {
        const next = await readHostStateFile(hostStatePath)
        previewBrowser.blockHost(next)
        if (!next || next.hostId !== state.hostId) throw new Error('Latch 服务未运行')
        const result = await inspectHostState(next)
        if (!result.ok) throw new Error(result.reason)
        socketPath = next.socketPath
        socketInstanceId = next.instanceId
        socketGeneration++
        resetSocketPool()
        return socketPath
      })().finally(() => {
        verifying = undefined
      })
      return verifying
    },
    socketGeneration: () => socketGeneration,
    // Main's copy of the page's hashed assets belongs to the verified Host instance; none while it is unknown.
    hostInstance: () => (socketPath ? socketInstanceId : undefined),
    invalidateSocket(expectedGen) {
      if (expectedGen !== undefined && expectedGen !== socketGeneration) return
      socketPath = undefined
      resetSocketPool()
    },
    // 「重启 Latch」, an update or a crash restart: the window shows it is reconnecting, and the log stays quiet.
    hostTransitioning: () => supervisor.transitioning(),
  })
  protocol.handle('latch', async request => {
    if (request.url === ABOUT_URL) {
      const response = aboutResponse(request, aboutInput())
      if (response) return response
    } else if (request.url === GUIDE_URL) {
      const response = guideResponse(request, guideIcon())
      if (response) return response
    }
    if (reach) {
      const routed = await reach.routeHostRequest(request, proxy)
      if (routed) return routed
    }
    return proxy.handle(request)
  })
  protocol.handle('latch-frame', async request => {
    if (reach) {
      const routed = await reach.routeHostFrame(request)
      if (routed) return routed
    }
    return proxy.previewFrame(request)
  })
  handleFolders(proxy, store)
  // Asked by a window's own top page only; a preview tab or a frame is no window and gets false.
  ipcMain.handle(FULL_SCREEN_CHANNEL, event => {
    const window = event.senderFrame === event.sender.mainFrame ? ownerOf(event.sender) : null
    return window && contentsOf(window) === event.sender ? window.isFullScreen() : false
  })
  // The renderer may only trigger this; main makes the invitation and gives it to the default browser.
  const openInBrowser = createBrowserOpener({
    invite: () => proxy.browserInvitation(),
    open: url => shell.openExternal(url),
    platform: process.platform,
    log,
  })
  ipcMain.handle(OPEN_IN_BROWSER, event =>
    isAppSender(event)
      ? openInBrowser()
      : { ok: false, status: 403, error: 'browser-open-failed', message: '无法在浏览器中打开 Latch，请重试。' },
  )
  // 「复制链接」 for another computer: main makes the invitation and puts the link on the clipboard, concealed.
  const copyComputerLink = createLinkCopier({
    invite: () => proxy.computerInvitation(),
    clipboard: {
      writeConcealed: text => clipboard.write([new ClipboardItem(concealedClipboardEntry(text))]),
      readText: () => clipboard.readText(),
      clear: () => clipboard.clear(),
    },
    platform: process.platform,
    log,
  })
  ipcMain.handle(COPY_COMPUTER_LINK, event =>
    isAppSender(event) ? copyComputerLink() : { ok: false, status: 403, error: 'copy-link-failed', message: '无法复制链接，请重试。' },
  )
  handleFiles(proxy)
  dictation = dictationRequests.handleDictationRequests({
    ipcMain,
    path: DICTATION_HELPER,
    windowFor: event =>
      mainWindow && !mainWindow.isDestroyed() && trusted(event) && event.senderFrame === event.sender.mainFrame ? mainWindow : undefined,
    takeGesture: contents => dictationGestures.get(contents)?.take() === true,
    pressed: contents => gestures.get(contents)?.take() === true,
    openSettings: permission =>
      openExternal(permission === 'speech' ? SPEECH_SETTINGS : MICROPHONE_SETTINGS, mainWindow, { userGesture: true }),
  })
  app.once('will-quit', () => dictation?.close())
  localNetworkGuide = createLocalNetworkGuide({
    packaged: app.isPackaged && process.platform === 'darwin',
    openWindow: openGuideWindow,
    async readAccess() {
      const answer = await hostRequest(proxy, 'GET', '/link/api/native/info')
      return answer.status === 200 && typeof answer.json?.localNetwork === 'string' ? answer.json.localNetwork : undefined
    },
  })
  // 「打开系统设置」: this Mac's own page, a real press a moment ago, then the one settings address; the guide follows.
  ipcMain.handle(LOCAL_NETWORK_OPEN_CHANNEL, async event => {
    if (!trusted(event) || gestures.get(event.sender)?.take() !== true) return false
    const opened = await openExternal(LOCAL_NETWORK_SETTINGS, mainWindow, { userGesture: true })
    if (opened) localNetworkGuide?.show()
    return opened
  })
  ipcMain.on(GUIDE_CLOSE_CHANNEL, event => {
    if (localNetworkGuide?.owns(event.sender)) localNetworkGuide.close()
  })
  handleBrowserRequests({
    ipcMain,
    trusted,
    controller: previewBrowser,
    authorize: details => browserProvider?.authorize(details) ?? Promise.resolve(false),
    gesture: event => gestures.get(event.sender)?.take() === true,
  })
  // The Agent's browser calls: main registers with this Mac's Host over host.sock, signed with the device key.
  const browserAccess = previewBrowser.agentAccess()
  browserProvider = createBrowserProvider({
    request: (method, path, body, options) => proxy.shellRequest(method, path, body, options),
    stream: (path, body, signal) =>
      proxy.handle(
        new Request(`latch://app${path}`, {
          method: 'POST',
          headers: { accept: 'text/event-stream', 'content-type': 'application/json' },
          body: JSON.stringify(body),
          signal,
        }),
        { shell: true },
      ),
    putImage: async (path, data) => {
      const response = await proxy.handle(
        new Request(`latch://app${path}`, { method: 'PUT', headers: { 'content-type': 'image/png' }, body: data }),
        { shell: true },
      )
      await response.body?.cancel().catch(() => {})
      return { status: response.status }
    },
    sign: body => store.signFolders(body),
    runner: createAgentRunner({ access: browserAccess, controller: previewBrowser }),
    onTabs: listener => browserAccess.onTabs(listener),
    log,
  })
  if (mainWindow && !mainWindow.isDestroyed()) browserProvider.start()
  // The Dock counts what waits on this Mac and on every other computer that answers now.
  let localWaiting = 0
  /** @type {ReturnType<typeof startComputers> | undefined} */
  let reach
  // Finished sessions nobody read on this Mac count too, as they do on the page's bell.
  const unreadReady = createUnreadReady()
  const needsYou = createNeedsYou()
  /** @type {string | null} */
  let lastDockBadge = null
  const updateBadge = () => {
    const unread = unreadReady.count()
    const total = Math.min(999, needsYou.count(localWaiting + (reach?.computers.waitingTotal() ?? 0)) + unread)
    const nextBadge = total ? String(total) : ''
    if (app.dock && nextBadge !== lastDockBadge) {
      lastDockBadge = nextBadge
      app.dock.setBadge(nextBadge)
    }
    tray.setUnread(unread)
    tray.setNeedsYou(needsYou.reported())
  }
  const tray = createTrayController({
    createTray: () => {
      if (process.platform !== 'darwin' || process.env.LATCH_ELECTRON_E2E === '1') return null
      return new Tray(markImage(nativeImage, icon) ?? icon)
    },
    buildMenu: template => Menu.buildFromTemplate(template),
    onOpenSession: (id, targetId) => {
      notifications.retractSession('local', id)
      openLocalSession(id, targetId)
    },
    onOpenRoom: (roomId, messageId, eventId) => {
      notifications.retractRoom('local', roomId)
      openLocalRoom(roomId, messageId, eventId)
    },
    onOpenRemote: (hostId, sessionId) => {
      notifications.retractSession(`h-${hostId}`, sessionId)
      void reach?.showComputer(hostId, sessionId)
    },
    onOpenRemoteRoom: (hostId, roomId) => {
      notifications.retractRoom(`h-${hostId}`, roomId)
      void reach?.showComputerRoom(hostId, roomId)
    },
    onOpenNeedsYou: () => void reach?.showNeedsYou(),
    onShowWindow: () => revealLocalWorkbench(),
    onOpenSettings: () => {
      revealLocalWorkbench()
      const contents = mainWindow.webContents
      whenLoaded(contents, () => contents.send('latch:settings:show'))
    },
    onTestNotification: () => notifications.test(),
  })
  const notifications = createNotifications({
    save: value => writeNotificationPreferences(app.getPath('userData'), value),
    changed: value => {
      if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('latch:notifications:state', value)
    },
    // The part of the snapshot notifications, the tray and the computer list read; an older Host answers in full.
    snapshot: createAttentionReader(headers => hostRequest(proxy, 'GET', ATTENTION_SNAPSHOT, undefined, { headers })),
    onSnapshot: (source, snapshot) => {
      tray.observe(source, snapshot)
      if (source.key !== 'local') return
      unreadReady.observe(activeReadyIds(snapshot))
      needsYou.setOffline(false)
      updateBadge()
    },
    onLocalOffline: () => {
      tray.forget('local')
      unreadReady.offline()
      needsYou.setOffline(true)
      updateBadge()
    },
    focused: sourceKey => {
      if (!sourceKey) return BrowserWindow.getAllWindows().some(window => !window.isDestroyed() && window.isFocused())
      const mainInFront = Boolean(mainWindow && !mainWindow.isDestroyed() && mainWindow.isFocused())
      if (sourceKey === 'local') return mainInFront && stagedHostId === undefined
      if (sourceKey.startsWith('h-')) {
        const hostId = sourceKey.slice(2)
        if (mainInFront && stagedHostId === hostId) return true
        const remote = remoteWindows.get(hostId)
        return Boolean(remote && !remote.isDestroyed() && remote.isFocused())
      }
      return false
    },
    supported: () => Notification.isSupported(),
    badge: count => {
      localWaiting = count
      updateBadge()
    },
    bounce: () => {
      if (process.platform === 'darwin') app.dock?.bounce('informational')
    },
    show: ({ title, subtitle, body, silent, actionText, closeText, onClick }) => {
      if (Notification.isSupported()) {
        const darwin = process.platform === 'darwin'
        const item = new Notification({
          title,
          ...(subtitle ? { subtitle } : {}),
          body,
          ...(silent ? { silent: true } : {}),
          ...(darwin && actionText ? { actions: [{ type: 'button', text: actionText }] } : {}),
          ...(darwin && closeText ? { closeButtonText: closeText } : {}),
        })
        item.on('click', onClick)
        item.on('action', onClick)
        item.show()
        return { close: () => item.close?.() }
      }
      return undefined
    },
    open: (id, targetId) => {
      notifications.retractSession('local', id)
      openLocalSession(id, targetId)
    },
    openRoom: (roomId, messageId, eventId) => {
      notifications.retractRoom('local', roomId)
      openLocalRoom(roomId, messageId, eventId)
    },
    openItem: (itemId, eventId) => openLocalWorkItem(itemId, eventId),
    openRemote: (hostId, sessionId) => {
      notifications.retractSession(`h-${hostId}`, sessionId)
      void reach?.showComputer(hostId, sessionId)
    },
    openRemoteRoom: (hostId, roomId) => {
      notifications.retractRoom(`h-${hostId}`, roomId)
      void reach?.showComputerRoom(hostId, roomId)
    },
  })
  reach = startComputers({
    localHostId: state.hostId,
    localRequest: (method, path, body, options) => proxy.shellRequest(method, path, body, options),
    localSnapshot: async () => (await hostRequest(proxy, 'GET', ATTENTION_SNAPSHOT)).json,
    localState: () => (['running', 'unresponsive'].includes(supervisor.view().status) ? 'online' : 'offline'),
    onSnapshot: (hostId, name, snapshot) => void notifications.observeRemote(hostId, name, snapshot),
    onChange: kind => {
      updateBadge()
      if (reach && kind !== 'attention') tray.syncOnlineRemotes(reach.computers.onlineRemotes())
    },
    onForget: hostId => {
      tray.forget(`h-${hostId}`)
      notifications.forgetRemote(hostId)
    },
  })
  const [notificationPreferences, lifecyclePreferences, updatePreferences] = await preferences
  notifications.configure(notificationPreferences)
  /** Without a signed-in page nothing reads a session and nothing lists what waits, so main counts from there on. */
  const reportingPage = createReportingPage(() => {
    unreadReady.leave()
    needsYou.leave()
    updateBadge()
  })
  handleNotificationRequests({
    ipcMain,
    trusted,
    controller: notifications,
    gesture: event => gestures.get(event.sender)?.take() === true,
    onUnread: (sender, ids, listed) => {
      reportingPage.follow(sender)
      unreadReady.report(ids, listed)
      updateBadge()
    },
    onNeedsYou: (sender, here, elsewhere) => {
      reportingPage.follow(sender)
      needsYou.report(here, elsewhere)
      updateBadge()
    },
    onLeave: sender => reportingPage.leave(sender),
    ...(process.platform === 'darwin'
      ? { openSettings: () => openExternal(NOTIFICATION_SETTINGS, mainWindow, { userGesture: true }) }
      : {}),
  })
  handleOnboardingRequests({
    ipcMain,
    trusted,
    directory: app.getPath('userData'),
    preset: argument('latch-onboarding') === 'done',
  })
  let lastNotificationPollAt = 0
  const pollNotifications = () => {
    lastNotificationPollAt = Date.now()
    void notifications.poll()
  }
  const notificationEvents = watchNotificationEvents({
    openStream: signal =>
      proxy.handle(
        new Request('latch://app/link/api/events?directory=1', {
          method: 'GET',
          headers: { accept: 'text/event-stream' },
          signal,
        }),
        { shell: true },
      ),
    onSignal: () => {
      pollNotifications()
      reach?.wakeRoomsDebounced?.()
    },
  })
  hooks.onResume = () => {
    proxy.resetRenewalBackoff()
    notifications.noteResume()
    notificationEvents.reconnect()
    pollNotifications()
    browserProvider?.reconnect()
    reach?.computers.resume()
    reach?.wake()
  }
  const onWindowFocus = () => pollNotifications()
  app.on('browser-window-focus', onWindowFocus)
  const notificationTimer = setInterval(() => {
    if (notificationEvents.open && Date.now() - lastNotificationPollAt < NOTIFICATION_SAFETY_POLL_MS) return
    pollNotifications()
  }, CHECK_INTERVAL_MS)
  notificationTimer.unref?.()
  app.on('will-quit', () => {
    app.removeListener('browser-window-focus', onWindowFocus)
    notificationEvents.close()
    clearInterval(notificationTimer)
    tray.close()
    lastDockBadge = ''
    if (app.dock) app.dock.setBadge('')
    void notifications.close()
  })
  const lifecycle = startLifecycle({ supervisor, hooks, preferences: lifecyclePreferences, localHostId: state.hostId })
  const lifecycleOnChange = hooks.onChange
  let lastHostStatus = supervisor.view().status
  hooks.onChange = hostView => {
    lifecycleOnChange(hostView)
    const status = hostView?.status
    if (status === lastHostStatus) return
    lastHostStatus = status
    if (status === 'running') pollNotifications()
    else if (status && status !== 'unresponsive') notifications.clearLocal()
  }
  startUpdates({ proxy, supervisor, preferences: updatePreferences })
  ready = true
  // Opened at login, Latch keeps running in the background; the Dock icon opens the window.
  if (!lifecycle.atLogin) openWindow()
  // Every handler the page calls is registered; what is left does not hold up the window. A renewal the page's requests
  // meet is joined by them (proxy.cjs). The Host is checked before the list of computers is read, whose first view
  // says whether this Mac is online.
  try {
    // Kick off post-window async I/O before synchronous Dock/Tray AppKit setup so they overlap.
    // Let the initial attention snapshot populate `x-latch-renew-after` first so a fresh credential is not needlessly
    // rotated while `/link/api/events` is already open (which would close the initial stream 60 s later after grace).
    lastNotificationPollAt = Date.now()
    const initialPoll = Promise.resolve(notifications.poll()).catch(() => {})
    const postWindow = Promise.all([
      initialPoll
        .then(() => (store.current() ? (proxy.renewIfDue ? proxy.renewIfDue() : proxy.renew()) : Promise.resolve(false)))
        .then(() => proxy.startRenewalTimer()),
      lifecycle.watch({ initial: { state, info: checked.info } }).then(() => reach?.load()),
    ])
    showDockIcon()
    tray.start()
    await postWindow
  } catch (error) {
    // As before the window opened: the error page, and the app ends with it.
    ready = false
    const page = startupFailed(error)
    for (const window of BrowserWindow.getAllWindows()) if (window !== page && !window.isDestroyed()) window.destroy()
  }
}

function startupFailed(error) {
  return fatal('startup-failed', error instanceof Error ? error.message : undefined)
}

if (!app.requestSingleInstanceLock()) {
  log('同一数据目录的 Latch 桌面端已在运行。')
  app.quit()
} else {
  app.on('second-instance', () => {
    if (mainWindow && !mainWindow.isDestroyed()) focusWindow(mainWindow)
    else if (ready) openWindow()
  })
  app.whenReady().then(start).catch(startupFailed)
  // The Dock brings back this Mac's window, also while only other computers' windows are open.
  app.on('activate', () => {
    if (ready && (!mainWindow || mainWindow.isDestroyed())) openWindow()
  })
  // On macOS closing the last window leaves the app running, as Mac apps do, so crash restarts and keeping the Mac
  // awake go on; the Dock icon opens the window again and Quit ends the app. The Host keeps running either way. The
  // error page (before `ready`) and other systems end with their last window.
  app.on('window-all-closed', () => {
    if (!ready || process.platform !== 'darwin') app.quit()
  })
}
