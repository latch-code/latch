import { useOverlay, useCanvasRect } from './surface.ts'
import { BrowserControl } from './BrowserControl.tsx'
import { BrowserDrawer } from './BrowserDrawer.tsx'
import { PageDialog } from './PageDialog.tsx'
import { useDesktopInput } from './InputHandoff.tsx'
import { useStableCallback } from '../../hooks/useStableCallback.ts'
import { setPreference, usePreferences } from '../../preferences.ts'
import { shortcutMatches } from '../../workbenchShortcuts.ts'
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type FormEvent } from 'react'
import {
  Camera,
  CircleAlert,
  ShieldCheck,
  CornerDownLeft,
  Terminal,
  Dot,
  RotateCw,
  SquareDashedMousePointer,
  History,
  Moon,
  LockKeyhole,
  Search,
  Timer,
  Check,
} from 'lucide-react'
import type { TerminalSummary } from '@latch-code/protocol'
import {
  Button,
  ConfirmDialog,
  Badge,
  isLayoutMoving,
  watchLayoutMoving,
  Icon,
  IconButton,
  InlineNotice,
  Loading,
  Menu,
  PanelTabs,
  Spinner,
  type IconComponent,
  type MenuSection,
  type PanelTab,
  ChevronLeftGlyph,
  ChevronRightGlyph,
  CloseGlyph,
  GlobeGlyph,
  MoreGlyph,
  PlusGlyph,
  RefreshGlyph,
  Tooltip,
} from '@latch-code/ui'
import { AgentsGlyph } from '../../agents/AgentAvatar.tsx'
import { errorMessage, MessageError } from '../../core/api.ts'
import { useApi } from '../../core/hostScope.tsx'
import type { BrowserStylePatch, BrowserPageCommand, BrowserImage, BrowserPreset, BrowserRect, ShellBrowser } from '../../core/shell.ts'
import { VisibleText } from '../../components/VisibleText.tsx'
import {
  BROWSER_TAB_LIMIT,
  PICK_LIMIT,
  PRESETS,
  RETRY_EVERY_MS,
  RETRY_FOR_MS,
  SCHEMES,
  cropBox,
  designBatchDraft,
  drawDesignOverview,
  pointInside,
  footerParts,
  hostLabel,
  imageName,
  isBlank,
  pageLabel,
  placeView,
  presetCaption,
  PHONE_BEZEL,
  safeAreaHint,
  readRecent,
  saveRecent,
  tabTitle,
  troubleOf,
  withRecent,
  type DesignPin,
} from './model.ts'
import type { DesignAnchor } from './useDesignDraft.ts'
import { useInspector } from './useInspector.ts'
import { PageFind } from './PageFind.tsx'
import { DesignOverlay } from './DesignOverlay.tsx'
import { useBrowserTabs } from './useBrowserTabs.ts'
import { defineCopy, formatNumber, plural } from '../../core/i18n.ts'

const COPY = defineCopy(
  {
    styleFailed: '无法预览样式，请重新选取此元素',
    float: '自动显示网页小窗',
    find: '在网页中查找',
    saved: '保留登录',
    temporary: '临时浏览',
    openSaved: '新建保留登录的标签…',
    openTemporary: '新建临时标签',
    saveTitle: '在新标签里保留项目登录？',
    saveMessage:
      '这个项目的保留登录标签会共用 Cookie 和网站数据，退出 Latch 后仍会保留。获准操作此页的 Agent 也能看到登录后的内容。可在「更多」中清除。临时标签不受影响。',
    savedHint: '这个项目的保留登录标签共用网站数据，退出后仍保留。',
    openSavedConfirm: '新建并保留登录',
    openFailed: '无法新建标签，请重试。',
    partition: '此标签与项目内的临时标签共用网站数据，退出 Latch 后清除。最近打开的地址会保留在这台设备。',
    protected: '敏感输入保护中',
    protectionHint:
      '接下来 15 分钟内，Agent 只能读取控件类型和引用，无法查看日志。截图需要单次批准，敏感字段会被遮挡。离开当前路径后结束保护。',
    start: '打开网页',
    startHint: '在地址栏输入网址或端口号',
    forget: '清空最近记录',
    currentCertificate: '仅本次接受的本机证书',
    safeArea: '安全区示意',
    noElement: '那里没有可以选取的元素',
    pageChanged: '页面在选取时变了，只加入了截图',
    redacted: '加入的内容里有像密钥的文字，已隐藏',
    noScreenshot: '没有截到画面，请重试',
    viewport: '视口',
    fit: '适应面板',
    rotate: '旋转',
    pickSize: '先选一个尺寸',
    appearance: '外观',
    zoomValue: (percent: number) => `缩放 ${formatNumber(percent)}%`,
    zoom: '缩放',
    zoomIn: '放大',
    zoomOut: '缩小',
    actualSize: '实际大小',
    devTools: '开发者工具',
    schemePaused: '外观已暂停',
    trustLocal: '查看本机证书…',
    trustTitle: '仅为这次访问接受自签证书？',
    trustOnly: '仅打开一次',
    trustInfo: '请与本机开发服务核对证书指纹。仅在新的临时标签中打开一次，不共用项目登录，不允许 Agent 操作。请勿输入真实账号或密码。',
    trustFail: '证书可能已变化或确认已过期，请重新载入原页面后核对。',
    localOnce: '本次使用自签证书，仅供本机预览。关闭标签后清除数据。',
    systemBrowser: '在系统浏览器中打开',
    noPage: '这个标签还没有打开网页',
    dialogPending: '请先处理网页提示',
    clearData: '清除这个项目的浏览数据…',
    close: (value1: string | number) => `关闭 ${value1}`,
    browser: '浏览器',
    tabs: '浏览器标签',
    otherTabs: '其他会话的标签',
    closeOther: '关闭其他会话的标签',
    closeAll: '全部关闭',
    otherTabCount: (count: number) => `其他会话的标签 · ${formatNumber(count)}`,
    newTab: '新标签',
    tabLimit: (limit: number) => `最多 ${formatNumber(limit)} 个标签`,
    toolbar: '浏览器工具',
    back: '后退',
    forward: '前进',
    stop: '停止',
    reload: '重新载入',
    address: '地址',
    addressHint: '网址或 localhost 端口',
    screenshot: '截图',
    screenshotInfo: '截图放进草稿 · 发送后交给模型服务',
    noAttachment: '现在不能添加附件',
    selectElement: '选取元素',
    more: '更多',
    readingTabs: '正在读取标签…',
    waiting: (value1: string | number) => `等待 ${value1}…`,
    crashed: '页面崩溃了',
    connectFailed: (value1: string | number, value2: string | number) => `连不上 ${value1}（${value2}）`,
    selectAria: '选取元素：点按一个元素，⇧ 点按可多选，esc 结束',
    selectHelp: '点按或拖框 · 滚动浏览 · ⌥ 量间距 · 方向键选元素 · Esc 结束',
    clearPins: '清空',
    addPins: (count: number) => `加入对话 (${formatNumber(count)})`,
    pinLimit: (limit: number) => `最多暂存 ${formatNumber(limit)} 个锚点`,
    regionPin: '区域',
    removePin: (label: string) => `移除 ${label}`,
    clearTitle: '清除这个项目的浏览数据？',
    clearMessage: '会关闭这个项目在所有会话中的网页标签，清除临时和保留的登录、Cookie、缓存及最近打开的地址。未保存的网页输入会丢失。',
    clear: '清除',
    clearFailed: '没有清除，请重试',
    cleared: '已清除这个项目的浏览数据',
    noServices: '终端里的本地服务会列在这里',
    services: '本地服务',
    recent: '最近打开',
    allowAgentOrigin: (host: string) => `允许 Agent 操作 ${host}`,
    agentAllowedOrigin: (host: string) => `Agent 可操作 ${host}`,
    revokeAgentOrigin: '收回',
    originGrantFailed: '未能更新站点操作许可，请重试',
  },
  {
    styleFailed: 'Couldn’t preview styles. Select the element again.',
    float: 'Auto-show floating preview',
    find: 'Find on page',
    saved: 'Saved sign-in',
    temporary: 'Temporary browsing',
    openSaved: 'New tab with saved sign-in…',
    openTemporary: 'New temporary tab',
    saveTitle: 'Keep this project signed in in a new tab?',
    saveMessage:
      'Tabs with saved sign-in in this project share cookies and site data across restarts. Agents with access to the page can see signed-in content. You can clear the data in More. Temporary tabs stay separate.',
    savedHint: 'Tabs with saved sign-in in this project share site data across restarts.',
    openSavedConfirm: 'Open with saved sign-in',
    openFailed: 'Couldn’t open a tab. Try again.',
    partition: 'Temporary tabs in this project share site data until you quit Latch. Recent addresses stay on this device.',
    protected: 'Sensitive input protected',
    protectionHint:
      'For 15 minutes or until you leave this path, the agent sees only control types and references. Logs are hidden. Each screenshot needs approval and masks sensitive fields.',
    start: 'Open a page',
    startHint: 'Enter a URL or port in the address bar',
    forget: 'Clear recent addresses',
    currentCertificate: 'Local certificate accepted for this visit',
    safeArea: 'Safe area guide',
    noElement: 'There’s no selectable element there',
    pageChanged: 'The page changed during selection. Only the screenshot was added.',
    redacted: 'Text resembling a secret key was hidden from the added content',
    noScreenshot: 'Couldn’t capture the screen. Try again.',
    viewport: 'Viewport',
    fit: 'Fit to panel',
    rotate: 'Rotate',
    pickSize: 'Choose a size first',
    appearance: 'Appearance',
    zoomValue: (percent: number) => `Zoom ${formatNumber(percent)}%`,
    zoom: 'Zoom',
    zoomIn: 'Zoom in',
    zoomOut: 'Zoom out',
    actualSize: 'Actual size',
    devTools: 'Developer tools',
    schemePaused: 'Appearance paused',
    trustLocal: 'Review local certificate…',
    trustTitle: 'Accept this self-signed certificate for one visit?',
    trustOnly: 'Open once',
    trustInfo:
      'Check the fingerprint against your local development server. The page will open once in a separate temporary tab without project sign-in or agent access. Don’t enter real credentials.',
    trustFail: 'The certificate may have changed or expired. Reload the original page to check again.',
    localOnce: 'Self-signed certificate for local preview. Data is cleared when this tab closes.',
    systemBrowser: 'Open in system browser',
    noPage: 'This tab hasn’t opened a page yet',
    dialogPending: 'Respond to the website prompt first',
    clearData: 'Clear browsing data for this project…',
    close: (value1: string | number) => `Close ${value1}`,
    browser: 'Browser',
    tabs: 'Browser tabs',
    otherTabs: 'Tabs from other sessions',
    closeOther: 'Close tabs from other sessions',
    closeAll: 'Close all',
    otherTabCount: (count: number) => `Tabs from other sessions · ${formatNumber(count)}`,
    newTab: 'New tab',
    tabLimit: (limit: number) => `Up to ${plural(limit, { one: '{n} tab', other: '{n} tabs' })}`,
    toolbar: 'Browser tools',
    back: 'Back',
    forward: 'Forward',
    stop: 'Stop',
    reload: 'Reload',
    address: 'Address',
    addressHint: 'URL or localhost port',
    screenshot: 'Screenshot',
    screenshotInfo: 'Add a screenshot to the draft. It goes to the model service when sent.',
    noAttachment: 'Attachments aren’t available right now',
    selectElement: 'Select element',
    more: 'More',
    readingTabs: 'Reading tabs…',
    waiting: (value1: string | number) => `Waiting for ${value1}…`,
    crashed: 'The page crashed',
    connectFailed: (value1: string | number, value2: string | number) => `Couldn’t connect to ${value1} (${value2})`,
    selectAria: 'Select an element. Shift-click to select several. Press Esc to finish.',
    selectHelp: 'Click or drag · Scroll · ⌥ measure · Arrows to select · Esc to finish',
    clearPins: 'Clear',
    addPins: (count: number) => `Add to chat (${formatNumber(count)})`,
    pinLimit: (limit: number) => `Up to ${plural(limit, { one: '{n} pin', other: '{n} pins' })}`,
    regionPin: 'Region',
    removePin: (label: string) => `Remove ${label}`,
    clearTitle: 'Clear this project’s browsing data?',
    clearMessage:
      'This closes the project’s tabs across all sessions and clears temporary and saved logins, cookies, cache and recent addresses. Unsaved input will be lost.',
    clear: 'Clear',
    clearFailed: 'Couldn’t clear the data. Try again.',
    cleared: 'Browsing data cleared for this project',
    noServices: 'Local services started in a terminal will appear here',
    services: 'Local services',
    recent: 'Recently opened',
    allowAgentOrigin: (host: string) => `Allow agent on ${host}`,
    agentAllowedOrigin: (host: string) => `Agent allowed on ${host}`,
    revokeAgentOrigin: 'Revoke',
    originGrantFailed: 'Couldn’t update site access. Try again.',
  },
)

/** Below this the network log keeps to its essentials. */
const NARROW = 480

const LoadingGlyph = (({ className }: { className?: string }) => <Spinner size={12} className={className} />) as unknown as IconComponent

export interface BrowserPanelProps {
  shell: ShellBrowser
  sessionId: string
  projectId: string
  deviceId: string
  /** The tab is on screen: tabs are placed over the canvas only then. */
  shown: boolean
  /** The session has a terminal tab here: the blank page lists the local services its terminals announced. */
  terminals: boolean
  /**
   * A new tab to open: at an address (a local service the terminal announced), or blank (the right panel's 「+」);
   * `nonce` makes each request new.
   */
  request?: { url?: string; tabId?: string; command?: BrowserPageCommand; nonce: number } | undefined
  onShowing?: ((tabId: string | undefined) => void) | undefined
  onAnchors?: ((anchors: DesignAnchor[]) => void) | undefined
  /** Puts text into the composer draft without sending; absent while the composer takes none. */
  onCompose?: ((text: string) => void) | undefined
  /** Puts images into the draft's attachments. */
  onAttach?: ((files: File[]) => void) | undefined
}

/**
 * The frame Latch draws around a preset's page, outside it: a plain line, and for a phone a rounded bezel whose inner
 * edge marks how far the top and bottom safe area reach into the page. The page itself is not told (no
 * `env(safe-area-inset-*)`); the native view covers anything drawn over it, so nothing is.
 */
function PresetFrame({
  rect,
  hint,
}: {
  rect: BrowserRect
  hint: { side: 'vertical' | 'horizontal'; start: number; end: number } | undefined
}) {
  if (!hint)
    return (
      <span
        className="browser-preset-frame"
        style={{ left: rect.x - 1, top: rect.y - 1, width: rect.width + 2, height: rect.height + 2 }}
      />
    )
  const vertical = hint.side === 'vertical'
  const mark = (at: 'start' | 'end', size: number) =>
    size > 0 ? (
      <span
        key={at}
        className="browser-safe-area"
        data-side={hint.side}
        data-at={at}
        style={
          vertical
            ? { height: size, [at === 'start' ? 'top' : 'bottom']: PHONE_BEZEL }
            : { width: size, [at === 'start' ? 'left' : 'right']: PHONE_BEZEL }
        }
      />
    ) : null
  return (
    <span
      className="browser-phone-frame"
      role="img"
      aria-label={COPY.safeArea}
      style={{
        left: rect.x - PHONE_BEZEL,
        top: rect.y - PHONE_BEZEL,
        width: rect.width + PHONE_BEZEL * 2,
        height: rect.height + PHONE_BEZEL * 2,
      }}>
      {mark('start', hint.start)}
      {mark('end', hint.end)}
    </span>
  )
}

async function imageFile(image: BrowserImage, name: string): Promise<File> {
  return new File([image.data.slice().buffer], name, { type: 'image/png' })
}

/** Crops a box from an already-decoded frozen frame bitmap (avoids decoding the frame PNG once per pin). */
async function cropBitmap(bitmap: ImageBitmap, box: BrowserRect, name: string): Promise<File | undefined> {
  try {
    const canvas = document.createElement('canvas')
    canvas.width = box.width
    canvas.height = box.height
    canvas.getContext('2d')?.drawImage(bitmap, box.x, box.y, box.width, box.height, 0, 0, box.width, box.height)
    const blob = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, 'image/png'))
    return blob ? new File([blob], name, { type: 'image/png' }) : undefined
  } catch {
    return undefined
  }
}

/** Renders a monochrome numbered overview PNG onto a copy of the decoded frozen frame. */
async function overviewBitmap(
  bitmap: ImageBitmap,
  rects: readonly BrowserRect[],
  frame: { width: number; height: number },
  viewWidth: number,
  name: string,
): Promise<File | undefined> {
  try {
    const canvas = document.createElement('canvas')
    canvas.width = frame.width
    canvas.height = frame.height
    const ctx = canvas.getContext('2d')
    if (!ctx) return undefined
    ctx.drawImage(bitmap, 0, 0)
    drawDesignOverview(ctx, rects, frame, viewWidth)
    const blob = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, 'image/png'))
    return blob ? new File([blob], name, { type: 'image/png' }) : undefined
  } catch {
    return undefined
  }
}

/** A part of a frame as a PNG file, cut by the page from the frame it froze. */
async function cropFile(frame: BrowserImage, box: BrowserRect, name: string): Promise<File | undefined> {
  try {
    const bitmap = await createImageBitmap(new Blob([frame.data.slice().buffer], { type: 'image/png' }))
    try {
      return await cropBitmap(bitmap, box, name)
    } finally {
      bitmap.close()
    }
  } catch {
    return undefined
  }
}

function useObjectUrl(image: BrowserImage | null): string | undefined {
  const [url, setUrl] = useState<string>()
  useLayoutEffect(() => {
    if (!image) {
      setUrl(undefined)
      return
    }
    const value = URL.createObjectURL(new Blob([image.data.slice().buffer], { type: 'image/png' }))
    setUrl(value)
    return () => URL.revokeObjectURL(value)
  }, [image])
  return url
}

/**
 * The 浏览器 tab: this session's preview tabs, which the desktop app's main process lays over the canvas. Only the
 * desktop app's own window on this Mac gets here (`latchShell.browser` version 2); the page never sees inside a tab,
 * only what main reports, and its own overlays stand in with the tab's last frame.
 */
export function BrowserPanel({
  shell,
  sessionId,
  projectId,
  deviceId,
  shown,
  terminals,
  request,
  onShowing,
  onAnchors,
  onCompose,
  onAttach,
}: BrowserPanelProps) {
  const api = useApi()
  const { browserFloat = true } = usePreferences()
  const id = useId()
  const sent = useRef(new Map<string, string>())
  // Main hid a tab: it is placed again from scratch.
  const browser = useBrowserTabs({ shell, sessionId, projectId, onHidden: tabId => sent.current.delete(tabId) })
  const { tabs, current } = browser
  const state = current?.state
  const section = useRef<HTMLElement>(null)
  const canvas = useRef<HTMLDivElement>(null)
  const [width, setWidth] = useState(0)
  const [now, setNow] = useState(() => Date.now())
  const [address, setAddress] = useState<string>()
  const [standIn, setStandIn] = useState<{ tabId: string; image: BrowserImage }>()
  const tabId = current?.tabId
  const frame = standIn && standIn.tabId === tabId ? standIn.image : null
  const setFrame = useCallback((image: BrowserImage | null) => setStandIn(tabId && image ? { tabId, image } : undefined), [tabId])
  const [picking, setPicking] = useState(false)
  const [pins, setPins] = useState<DesignPin[]>([])
  const [activePin, setActivePin] = useState<DesignPin | null>(null)
  const [editingPinId, setEditingPinId] = useState<number | null>(null)
  const nextPinId = useRef(1)
  const regionProbeSeq = useRef(0)
  const [drawer, setDrawer] = useState(false)
  const [busy, setBusy] = useState<'capture' | 'pick'>()
  const [grant, setGrant] = useState<{ id: string; tabId: string; origin: string; fingerprint: string }>()
  const [saveLogin, setSaveLogin] = useState(false)
  const addressRef = useRef<HTMLInputElement>(null)
  const [finding, setFinding] = useState(0)
  const [clearing, setClearing] = useState(false)
  const [originBusy, setOriginBusy] = useState(false)
  const toggleOriginGrant = async (origin: string, allowed: boolean) => {
    if (originBusy) return
    setOriginBusy(true)
    try {
      await api(`tasks/${encodeURIComponent(sessionId)}/browser-origins`, {
        method: 'POST',
        body: { origin, allowed },
      })
    } catch (cause) {
      browser.say(() => errorMessage(cause) || COPY.originGrantFailed)
    } finally {
      setOriginBusy(false)
    }
  }
  const [recent, setRecent] = useState(() => readRecent(deviceId, projectId))
  const [services, setServices] = useState<string[]>([])
  const canvasRect = useCanvasRect(canvas, shown)
  const covered = useOverlay(canvas, shown && !!current)
  const blank = !current || isBlank(state)
  const trouble = troubleOf(current, now)
  const placed = canvasRect && state ? placeView(canvasRect, state.viewport.preset, state.viewport.rotated) : null
  /** The page shows in the view only while nothing of the page's own stands in for it. */
  const showsView = shown && !!current && !blank && trouble === null
  const dialogPending = !!state?.dialog
  const interactive = showsView && !dialogPending
  const freeze = showsView && (covered || (picking && !dialogPending))
  const input = useDesktopInput(shell, current?.tabId, state?.inputState, browser.say)

  useEffect(() => {
    const element = section.current
    if (!element) return
    let deferred = false
    let settleFrame = 0
    const observer = new ResizeObserver(() => {
      if (isLayoutMoving()) {
        deferred = true
        return
      }
      setWidth(element.clientWidth)
    })
    const unwatch = watchLayoutMoving(() => {
      if (!isLayoutMoving() && deferred) {
        deferred = false
        if (!settleFrame) {
          settleFrame = requestAnimationFrame(() => {
            settleFrame = 0
            setWidth(element.clientWidth)
          })
        }
      }
    })
    observer.observe(element)
    return () => {
      if (settleFrame) cancelAnimationFrame(settleFrame)
      unwatch()
      observer.disconnect()
    }
  }, [])

  // Each tab of this session goes where the panel says: the shown one over the canvas, the rest hidden.
  // Layout-effect so bounds and `showing` reach main before paint, eliminating a full frame delay on auto-open.
  useLayoutEffect(() => {
    for (const tab of tabs) {
      const bounds = tab.tabId === current?.tabId && showsView && placed && placed.rect.width > 0 ? placed.rect : null
      const key = JSON.stringify(bounds)
      if (sent.current.get(tab.tabId) === key) continue
      sent.current.set(tab.tabId, key)
      void shell.setBounds(tab.tabId, bounds)
    }
  })
  useLayoutEffect(() => {
    if (shown) onShowing?.(showsView ? current?.tabId : undefined)
  }, [shown, showsView, current?.tabId, onShowing])

  // Main can target an already visible panel without changing the conversation layout.
  useLayoutEffect(() => {
    if (!shell.showing) return
    void shell.showing(shown ? sessionId : null)
    return () => {
      if (shown) void shell.showing?.(null)
    }
  }, [shell, sessionId, shown])
  // The tabs stay with main when the panel goes (another session, another computer on stage): hidden until a panel places
  // them again. Before paint, as a native view would stand over what comes next.
  useLayoutEffect(() => {
    const placedTabs = sent.current
    return () => {
      for (const tabId of placedTabs.keys()) {
        void shell.setBounds(tabId, null)
      }
      placedTabs.clear()
    }
  }, [shell, sessionId])

  // An overlay of the page over the canvas, or 选取元素: the view hides and its last frame stands in.
  useLayoutEffect(() => {
    if (!freeze || !tabId) {
      setFrame(null)
      return
    }
    let live = true
    void shell
      .occlude(tabId, true)
      .then(answer => {
        if (live && answer.ok) setFrame(answer.image)
      })
      .catch(() => {
        if (live) setFrame(null)
      })
    return () => {
      live = false
      void shell.occlude(tabId, false).catch(() => {})
    }
  }, [shell, freeze, tabId, setFrame])

  // A local address that refuses the connection is a dev server starting: try again every two seconds for a minute.
  useEffect(() => {
    if (!shown || !current || current.refusedSince === undefined) return
    const left = current.refusedSince + RETRY_FOR_MS - Date.now()
    if (left <= 0) return
    const timer = setTimeout(
      () => {
        setNow(Date.now())
        if (!current.state.loading && Date.now() - (current.refusedSince ?? 0) < RETRY_FOR_MS) void shell.reload(current.tabId)
      },
      Math.min(RETRY_EVERY_MS, left),
    )
    return () => clearTimeout(timer)
  }, [shown, current, now])
  useEffect(() => {
    setNow(Date.now())
  }, [state])

  // The project's recent addresses on this device, as tabs load them.
  useEffect(() => {
    if (
      !state
      || state.loading
      || state.error !== null
      || state.localException
      || state.inputState
      || state.protectedUntil
      || isBlank(state)
    )
      return
    setRecent(previous => {
      const next = withRecent(previous, state.url)
      if (next.join('\n') !== previous.join('\n')) saveRecent(deviceId, projectId, next)
      return next
    })
  }, [state?.url, state?.loading, state?.error])

  // The blank page lists the local services this session's terminals announced.
  useEffect(() => {
    if (!shown || !blank || !terminals) return
    const controller = new AbortController()
    void api<{ terminals: TerminalSummary[] }>(`tasks/${encodeURIComponent(sessionId)}/terminals`, { signal: controller.signal })
      .then(answer => {
        const origins = answer.terminals.flatMap(terminal =>
          terminal.status === 'running' ? terminal.services.map(item => item.origin) : [],
        )
        setServices([...new Set(origins)])
      })
      .catch(() => {
        if (!controller.signal.aborted) setServices([])
      })
    return () => controller.abort()
  }, [api, shown, blank, terminals, sessionId])

  /** Reuse the current tab for a typed address or recent service. Terminal requests always open separately. */
  const openAddress = async (text: string) => {
    if (current) return browser.navigate(current.tabId, text)
    return browser.open(text)
  }

  // A local service the terminal asked to open.
  // Starts empty: the panel mounts after the terminal set the request it was opened for.
  const handled = useRef<number | undefined>(undefined)
  useEffect(() => {
    if (!request || handled.current === request.nonce || browser.listed !== 'ready') return
    handled.current = request.nonce
    if (request.tabId !== undefined) {
      if (tabs.some(tab => tab.tabId === request.tabId)) {
        browser.select(request.tabId)
        if (request.command === 'address') addressRef.current?.focus()
        if (request.command === 'find' && !dialogPending) setFinding(n => n + 1)
        if (request.command === 'pick' && onCompose && !dialogPending) setPicking(true)
      }
    } else if (request.url === undefined) {
      if (browser.total < BROWSER_TAB_LIMIT) void browser.open()
    } else void browser.open(request.url)
  }, [request, browser, tabs, onCompose, dialogPending])

  const refreshInspector = useInspector({
    shell,
    tabId: current?.tabId,
    enabled: picking && !covered && interactive,
    active: activePin,
    pins,
    setActive: setActivePin,
    setPins,
    setFrame,
    onError: () => {
      stopPicking()
      browser.say(() => COPY.noScreenshot)
    },
  })
  const pendingStyles = useRef(new Map<string, string>())
  const styleSeq = useRef(0)
  const [styling, setStyling] = useState(false)
  const restore = (pin: DesignPin | null) => {
    const handle = pin?.target?.handle
    const owner = handle && pendingStyles.current.get(handle)
    if (handle && owner) {
      pendingStyles.current.delete(handle)
      void shell.previewStyle?.(owner, handle, {}).catch(() => {})
    }
  }
  useLayoutEffect(() => {
    const pending = pendingStyles.current
    return () => {
      for (const [handle, owner] of pending) void shell.previewStyle?.(owner, handle, {}).catch(() => {})
      pending.clear()
    }
  }, [shell, current?.tabId, picking])
  const changeStyle = async (patch: BrowserStylePatch) => {
    if (!shell.previewStyle || !current || activePin?.kind !== 'element' || !activePin.target.handle) return
    const { handle } = activePin.target
    const seq = ++styleSeq.current
    pendingStyles.current.set(handle, current.tabId)
    setStyling(true)
    const reply = await shell.previewStyle(current.tabId, handle, patch).catch(() => undefined)
    if (seq !== styleSeq.current) return
    setStyling(false)
    if (!pendingStyles.current.has(handle)) return
    if (!reply?.ok) {
      browser.say(() => COPY.styleFailed)
      return
    }
    const update = (pin: DesignPin): DesignPin =>
      pin.kind === 'element' && pin.target.handle === handle ? { ...pin, changes: reply.changes } : pin
    setActivePin(previous => (previous ? update(previous) : null))
    setPins(previous => previous.map(update))
    refreshInspector()
  }
  const dismissActive = useStableCallback(() => {
    if (editingPinId === null) restore(activePin)
    setActivePin(null)
    setEditingPinId(null)
  })
  const stopPicking = () => {
    setPicking(false)
    setPins([])
    setActivePin(null)
    setEditingPinId(null)
    regionProbeSeq.current += 1
  }
  useEffect(() => {
    stopPicking()
    return () => {
      regionProbeSeq.current += 1
    }
  }, [interactive, current?.tabId, state?.url])

  useEffect(() => {
    if (!interactive) setFinding(0)
  }, [interactive])
  // ⇧⌘S toggles inspection mode; Esc dismisses an open popover first, then exits inspection mode.
  useEffect(() => {
    if (!shown) return
    const keys = (event: KeyboardEvent) => {
      if (event.isComposing) return
      if (event.key === 'Escape' && picking) {
        event.preventDefault()
        if (activePin) {
          dismissActive()
        } else {
          stopPicking()
        }
        return
      }
      if (shortcutMatches(event, 'pick', true) && interactive && onCompose) {
        event.preventDefault()
        if (picking) stopPicking()
        else setPicking(true)
      }
    }
    window.addEventListener('keydown', keys)
    return () => window.removeEventListener('keydown', keys)
  }, [shown, picking, activePin, interactive, onCompose, dismissActive])

  const pickPoint = async (point: { x: number; y: number }) => {
    if (!current || !onCompose || busy) return
    const generation = regionProbeSeq.current
    setBusy('pick')
    try {
      const answer = await shell.annotate(current.tabId, point, { ancestorStep: 0 })
      if (generation !== regionProbeSeq.current) return
      if (!answer.ok) {
        browser.say(() => COPY.noElement)
        return
      }
      const { target } = answer
      const matches = pointInside(target.rect, point, 2)
      if (!matches) {
        const name = imageName('元素', target.url)
        const area = { x: point.x - 60, y: point.y - 30, width: 120, height: 60 }
        const box = frame && placed ? cropBox(area, frame, placed.rect.width) : null
        const crop = frame && box ? await cropFile(frame, box, name) : undefined
        if (generation !== regionProbeSeq.current) return
        if (crop) onAttach?.([crop])
        browser.say(() => COPY.pageChanged)
        stopPicking()
        return
      }
      const id = nextPinId.current++
      setEditingPinId(null)
      if (editingPinId === null) restore(activePin)
      setActivePin({ id, kind: 'element', point, target, note: '' })
    } finally {
      setBusy(undefined)
    }
  }

  const pickRegion = (rect: BrowserRect) => {
    if (!current || !onCompose || busy) return
    const id = nextPinId.current++
    const url = state?.url ?? ''
    setEditingPinId(null)
    if (editingPinId === null) restore(activePin)
    setActivePin({ id, kind: 'region', url, rect, note: '' })
    // Best-effort non-blocking probe at region center to enrich region draft with source/selector context.
    const seq = ++regionProbeSeq.current
    const center = { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 }
    void shell.annotate(current.tabId, center, { ancestorStep: 0 }).then(answer => {
      if (seq !== regionProbeSeq.current || !answer.ok) return
      setActivePin(prev => (prev && prev.id === id && prev.kind === 'region' ? { ...prev, target: answer.target } : prev))
      setPins(prev => prev.map(item => (item.id === id && item.kind === 'region' ? { ...item, target: answer.target } : item)))
    })
  }

  const stepAncestor = async (delta: 1 | -1, sibling = false) => {
    if (!current || !activePin || activePin.kind !== 'element' || busy) return
    const generation = regionProbeSeq.current
    const currentStep = activePin.target.step ?? 0
    const maxStep = activePin.target.depth ?? 0
    const nextStep = Math.max(0, Math.min(maxStep, currentStep + delta))
    if (sibling ? !activePin.target.handle : nextStep === currentStep) return
    setBusy('pick')
    try {
      const answer = await shell.annotate(
        current.tabId,
        activePin.point,
        sibling ? { handle: activePin.target.handle!, sibling: delta } : { ancestorStep: nextStep },
      )
      if (!answer.ok || generation !== regionProbeSeq.current) return
      restore(activePin)
      const rect = answer.target.rect
      const point = sibling ? { x: Math.max(0, rect.x + rect.width / 2), y: Math.max(0, rect.y + rect.height / 2) } : activePin.point
      const updated: DesignPin = { ...activePin, point, changes: undefined, target: answer.target }
      setActivePin(updated)
      if (editingPinId === activePin.id) {
        setPins(prev => prev.map(item => (item.id === activePin.id ? updated : item)))
      }
    } finally {
      setBusy(undefined)
    }
  }

  const stageActivePin = () => {
    if (!activePin || styling) return
    if (editingPinId !== null) {
      setPins(prev => prev.map(item => (item.id === editingPinId ? activePin : item)))
      setActivePin(null)
      setEditingPinId(null)
      return
    }
    if (pins.length >= PICK_LIMIT) {
      browser.say(() => COPY.pinLimit(PICK_LIMIT))
      return
    }
    setPins(prev => [...prev, activePin])
    setActivePin(null)
  }

  const openStagedPin = (pinId: number) => {
    const found = pins.find(item => item.id === pinId)
    if (!found) return
    if (editingPinId === null) restore(activePin)
    setEditingPinId(pinId)
    setActivePin(found)
  }

  const removePin = (pinId: number) => {
    restore(pins.find(pin => pin.id === pinId) ?? (activePin?.id === pinId ? activePin : null))
    setPins(prev => prev.filter(item => item.id !== pinId))
    if (activePin?.id === pinId) {
      setActivePin(null)
      setEditingPinId(null)
    }
  }

  const commitPins = async (includeActive: boolean) => {
    if (!onCompose || busy || styling) return
    const generation = regionProbeSeq.current
    let batch: DesignPin[] = pins
    if (includeActive && activePin) {
      if (editingPinId !== null) batch = pins.map(item => (item.id === editingPinId ? activePin : item))
      else batch = [...pins, activePin]
    }
    if (batch.length === 0) return
    setBusy('pick')
    try {
      const viewWidth = placed?.rect.width ?? 0
      const scale = placed?.scale ?? 1
      const files: File[] = []
      let bitmap: ImageBitmap | undefined
      if (frame && viewWidth > 0) {
        try {
          bitmap = await createImageBitmap(new Blob([frame.data.slice().buffer], { type: 'image/png' }))
        } catch {
          bitmap = undefined
        }
      }
      try {
        const rects = batch.map(item => (item.kind === 'element' ? item.target.rect : item.rect))
        const firstUrl = batch[0]!.kind === 'element' ? batch[0]!.target.url : batch[0]!.url
        // Multi-pin batches or dragged regions get a numbered full-frame overview image so spatial layout is clear.
        if (bitmap && frame && viewWidth > 0 && (batch.length > 1 || batch.some(item => item.kind === 'region'))) {
          const overview = await overviewBitmap(bitmap, rects, frame, viewWidth, imageName('标注总览', firstUrl))
          if (overview) files.push(overview)
        }
        for (const pin of batch) {
          const rect = pin.kind === 'element' ? pin.target.rect : pin.rect
          const url = pin.kind === 'element' ? pin.target.url : pin.url
          const name = imageName(pin.kind === 'region' ? '区域' : '元素', url)
          const box = frame && viewWidth > 0 ? cropBox(rect, frame, viewWidth) : null
          const cropped =
            (bitmap && box ? await cropBitmap(bitmap, box, name) : undefined)
            ?? (pin.kind === 'element' && pin.target.image ? await imageFile(pin.target.image, name) : undefined)
          if (cropped) files.push(cropped)
        }
      } finally {
        bitmap?.close()
      }
      if (generation !== regionProbeSeq.current) return
      if (files.length > 0) onAttach?.(files)
      const draft = designBatchDraft(batch, scale)
      if (draft) {
        onCompose(draft.text)
        if (current && onAnchors) {
          const anchors = batch.map((pin, i) => {
            const handle = pin.kind === 'element' ? pin.target.handle : undefined
            const label =
              pin.kind === 'element' ? pin.target.source?.components?.at(-1) || pin.target.label || pin.target.tag : COPY.regionPin
            if (handle && pin.kind === 'element' && pin.changes?.length) pendingStyles.current.delete(handle)
            return {
              text: draft.excerpts[i]!,
              hasNote: !!pin.note.trim(),
              label,
              tabId: current.tabId,
              ...(handle && pin.kind === 'element' && pin.changes?.length ? { handle } : {}),
            }
          })
          onAnchors(anchors)
        }
        if (draft.redacted) browser.say(() => COPY.redacted)
      }
      stopPicking()
    } finally {
      setBusy(undefined)
    }
  }

  const screenshot = async () => {
    if (!current || !onAttach) return
    const generation = regionProbeSeq.current
    setBusy('capture')
    try {
      const answer = await shell.capture(current.tabId)
      if (!answer.ok) {
        browser.say(() => COPY.noScreenshot)
        return
      }
      const shot = await imageFile(answer.image, imageName('截图', state?.url ?? ''))
      if (generation === regionProbeSeq.current) onAttach([shot])
    } finally {
      setBusy(undefined)
    }
  }

  const submitAddress = (event: FormEvent) => {
    event.preventDefault()
    const text = (address ?? '').trim()
    if (!text) return
    void openAddress(text).then(ok => {
      if (ok) {
        setAddress(undefined)
        ;(document.activeElement as HTMLElement | null)?.blur()
      }
    })
  }

  const narrow = width > 0 && width < NARROW
  const preset = state?.viewport.preset ?? 'fit'
  const rotated = state?.viewport.rotated ?? false
  const scheme = state?.colorScheme ?? 'system'
  const full = browser.total >= BROWSER_TAB_LIMIT
  const presetLabel = PRESETS.find(item => item.id === preset)?.label
  const schemeLabel = SCHEMES.find(item => item.id === scheme)?.label
  const viewSection: MenuSection = {
    id: 'view',
    items: [
      {
        id: 'viewport',
        label: COPY.viewport,
        choices: [
          { id: 'fit', label: COPY.fit, checked: preset === 'fit', onSelect: () => void setViewport('fit', false) },
          ...PRESETS.map(item => ({
            id: item.id,
            label: item.label,
            meta: `${item.width} × ${item.height}${item.ratio !== 1 ? ` @${item.ratio}x` : ''}`,
            checked: preset === item.id,
            onSelect: () => void setViewport(item.id, rotated),
          })),
        ],
      },
      {
        id: 'rotate',
        label: COPY.rotate,
        icon: RotateCw,
        ...(preset === 'fit' ? { disabledReason: COPY.pickSize } : {}),
        onSelect: () => void setViewport(preset, !rotated),
      },
      {
        id: 'scheme',
        label: COPY.appearance,
        choices: SCHEMES.map(item => ({
          id: item.id,
          label: item.label,
          checked: scheme === item.id,
          onSelect: () => {
            if (current) void browser.colorScheme(current.tabId, item.id)
          },
        })),
      },
    ],
  }
  // Set apart from the defaults, the page is not what a plain window shows: the address bar says how.
  const viewTag = [
    preset !== 'fit' ? presetLabel : undefined,
    state?.schemePaused ? COPY.schemePaused : scheme !== 'system' ? schemeLabel : undefined,
  ]
    .filter(Boolean)
    .join(' · ')
  const setViewport = async (next: BrowserPreset, turn: boolean) => {
    if (current) await browser.viewport(current.tabId, next, next === 'fit' ? false : turn)
  }
  const pageUrl = state && !isBlank(state) ? state.url : undefined
  const protection = state?.protectedUntil
  useEffect(() => {
    if (!protection || protection <= Date.now()) return
    const timer = setTimeout(() => setNow(Date.now()), protection - Date.now() + 1)
    return () => clearTimeout(timer)
  }, [protection])
  const protectedPage = protection !== undefined && protection > now
  const modeHint = state?.localException ? COPY.localOnce : state?.persistent ? COPY.savedHint : COPY.partition
  const moreSections: MenuSection[] = [
    ...(shell.protocolVersion >= 5
      ? [
          {
            id: 'session',
            items: [
              {
                id: 'temporary',
                label: COPY.openTemporary,
                icon: Timer,
                ...(full ? { disabledReason: COPY.tabLimit(BROWSER_TAB_LIMIT) } : {}),
                onSelect: () => void browser.open(),
              },
              {
                id: 'saved',
                label: COPY.openSaved,
                icon: History,
                ...(full ? { disabledReason: COPY.tabLimit(BROWSER_TAB_LIMIT) } : {}),
                onSelect: () => setSaveLogin(true),
              },
              {
                id: 'float',
                label: COPY.float,
                ...(browserFloat ? { icon: Check } : {}),
                onSelect: () => setPreference('browserFloat', !browserFloat),
              },
            ],
          },
        ]
      : []),
    viewSection,
    {
      id: 'zoom',
      label: state ? COPY.zoomValue(Math.round(state.zoom * 100)) : COPY.zoom,
      items: [
        { id: 'zoom-in', label: COPY.zoomIn, onSelect: () => current && void shell.zoom(current.tabId, 'in') },
        { id: 'zoom-out', label: COPY.zoomOut, onSelect: () => current && void shell.zoom(current.tabId, 'out') },
        { id: 'zoom-reset', label: COPY.actualSize, onSelect: () => current && void shell.zoom(current.tabId, 'reset') },
      ],
    },
    {
      id: 'tools',
      items: [
        ...(shell.find
          ? [
              {
                id: 'find',
                label: COPY.find,
                icon: Search,
                meta: '⌘F',
                ...(interactive ? {} : { disabledReason: dialogPending ? COPY.dialogPending : COPY.noPage }),
                onSelect: () => setFinding(n => n + 1),
              },
            ]
          : []),
        ...(shell.input && !state?.localException && interactive && !picking && state?.inputState !== 'waiting' ? [input.item] : []),
        { id: 'devtools', label: COPY.devTools, onSelect: () => current && void shell.devTools(current.tabId) },
        {
          id: 'external',
          label: COPY.systemBrowser,
          ...(pageUrl ? {} : { disabledReason: COPY.noPage }),
          onSelect: () => {
            if (pageUrl) window.open(pageUrl, '_blank', 'noopener,noreferrer')
          },
        },
      ],
    },
    {
      id: 'data',
      items: [{ id: 'clear', label: COPY.clearData, danger: true, onSelect: () => setClearing(true) }],
    },
  ]

  // The Agent's tabs, and those it acts in now, carry its mark; loading still spins.
  const panelTabs: Array<PanelTab<string>> = tabs.map(tab => ({
    value: tab.tabId,
    label: tabTitle(tab.state),
    icon: tab.state.dialog
      ? Dot
      : tab.state.loading
        ? LoadingGlyph
        : tab.state.parked
          ? Moon
          : tab.state.persistent
            ? History
            : tab.state.opener === 'agent' || tab.state.control === 'agent'
              ? AgentsGlyph
              : GlobeGlyph,
    controls: id,
    closeLabel: COPY.close(tabTitle(tab.state)),
  }))
  const shownAddress = address ?? (state && !isBlank(state) ? state.url : '')
  const parts = footerParts(state?.logs)
  /** Who acts in the tab shown: the Agent, or the person who took it over. */
  const control = state?.control ?? null
  const viewRect = placed && canvasRect ? { ...placed.rect, x: placed.rect.x - canvasRect.x, y: placed.rect.y - canvasRect.y } : null
  const frameUrl = useObjectUrl(frame)

  return (
    <section ref={section} className="browser-panel" aria-label={COPY.browser} data-narrow={narrow ? '' : undefined}>
      <PanelTabs
        label={COPY.tabs}
        className="browser-tabs"
        value={current?.tabId ?? ''}
        tabs={panelTabs}
        onValueChange={browser.select}
        onClose={tabId => void browser.close(tabId)}
        actions={
          <>
            {browser.others.length > 0 && (
              <Menu
                label={COPY.otherTabs}
                align="end"
                sections={[
                  {
                    id: 'others',
                    label: COPY.closeOther,
                    items: browser.others.map(tab => ({
                      id: tab.tabId,
                      label: tabTitle(tab.state),
                      ...(hostLabel(tab.state.url) ? { meta: hostLabel(tab.state.url) } : {}),
                      icon: CloseGlyph,
                      onSelect: () => void browser.close(tab.tabId),
                    })),
                  },
                  {
                    id: 'all',
                    items: [
                      {
                        id: 'all',
                        label: COPY.closeAll,
                        onSelect: () => {
                          for (const tab of browser.others) void browser.close(tab.tabId)
                        },
                      },
                    ],
                  },
                ]}
                trigger={props => (
                  <Button {...props} size="xs" variant="ghost">
                    {COPY.otherTabCount(browser.others.length)}
                  </Button>
                )}
              />
            )}
            <IconButton
              size="xs"
              icon={PlusGlyph}
              label={COPY.newTab}
              {...(full ? { tooltip: COPY.tabLimit(BROWSER_TAB_LIMIT) } : {})}
              disabled={full}
              onClick={() => void browser.open()}
            />
          </>
        }
      />
      <div className="browser-toolbar" role="toolbar" aria-label={COPY.toolbar}>
        <IconButton
          size="xs"
          icon={ChevronLeftGlyph}
          label={COPY.back}
          disabled={!state?.canGoBack}
          onClick={() => current && void shell.back(current.tabId)}
        />
        <IconButton
          size="xs"
          icon={ChevronRightGlyph}
          label={COPY.forward}
          disabled={!state?.canGoForward}
          onClick={() => current && void shell.forward(current.tabId)}
        />
        {state?.loading ? (
          <IconButton size="xs" icon={CloseGlyph} label={COPY.stop} onClick={() => current && void shell.stop(current.tabId)} />
        ) : (
          <IconButton
            size="xs"
            icon={RefreshGlyph}
            label={COPY.reload}
            disabled={!pageUrl}
            onClick={() => current && void shell.reload(current.tabId)}
          />
        )}
        <form className="browser-address" onSubmit={submitAddress}>
          <Tooltip content={modeHint}>
            <span
              className="browser-mode"
              role="img"
              aria-label={state?.localException ? COPY.currentCertificate : state?.persistent ? COPY.saved : COPY.temporary}>
              {state?.localException || state?.certificate ? (
                <Icon icon={CircleAlert} size={14} />
              ) : state?.persistent ? (
                <Icon icon={History} size={14} />
              ) : pageUrl?.startsWith('https:') ? (
                <Icon icon={LockKeyhole} size={12} />
              ) : (
                <Icon icon={GlobeGlyph} size={14} />
              )}
              {state?.persistent && <span className="browser-mode-label">{COPY.saved}</span>}
            </span>
          </Tooltip>
          <input
            ref={addressRef}
            type="text"
            aria-label={COPY.address}
            placeholder={COPY.addressHint}
            spellCheck={false}
            autoCapitalize="off"
            autoComplete="off"
            value={shownAddress}
            onChange={event => {
              setAddress(event.target.value)
              browser.setFailure(undefined)
            }}
            onFocus={event => {
              setAddress(shownAddress)
              event.currentTarget.select()
            }}
            onBlur={() => setAddress(undefined)}
            onKeyDown={event => {
              if (event.key === 'Escape') {
                setAddress(undefined)
                event.currentTarget.blur()
              }
            }}
          />
          {protectedPage && (
            <Tooltip content={COPY.protectionHint}>
              <span className="browser-mode" role="img" aria-label={COPY.protected}>
                <Icon icon={ShieldCheck} size={14} />
              </span>
            </Tooltip>
          )}
          {viewTag && <Badge className="browser-address-tag">{viewTag}</Badge>}
        </form>
        <IconButton
          size="xs"
          icon={Camera}
          label={COPY.screenshot}
          tooltip={dialogPending ? COPY.dialogPending : onAttach ? COPY.screenshotInfo : COPY.noAttachment}
          disabled={!interactive || !onAttach || busy === 'capture'}
          onClick={() => void screenshot()}
        />
        <IconButton
          size="xs"
          icon={SquareDashedMousePointer}
          label={COPY.selectElement}
          tooltip={dialogPending ? COPY.dialogPending : COPY.selectElement}
          shortcut="⇧⌘S"
          pressed={picking}
          disabled={!interactive || !onCompose}
          onClick={() => (picking ? stopPicking() : setPicking(true))}
        />
        <Menu
          label={COPY.more}
          align="end"
          sections={moreSections}
          trigger={props => (
            <IconButton {...props} size="xs" icon={MoreGlyph} label={COPY.more} disabled={!current && shell.protocolVersion < 5} />
          )}
        />
      </div>
      {finding > 0 && shell.find && current && interactive && (
        <PageFind key={current.tabId} shell={shell} tabId={current.tabId} focusRequest={finding} onClose={() => setFinding(0)} />
      )}
      {current && state?.dialog && <PageDialog key={state.dialog.id} tabId={current.tabId} shell={shell} dialog={state.dialog} />}
      {state?.localException && (
        <p className="browser-notice" role="status">
          {COPY.localOnce}
        </p>
      )}
      {input.notice}
      {(browser.failure || browser.notice) && (
        <p className="browser-notice" role="status">
          {browser.failure ?? browser.notice}
        </p>
      )}
      <div
        ref={canvas}
        className="browser-canvas"
        id={id}
        role="tabpanel"
        aria-label={current ? tabTitle(state) : COPY.browser}
        data-preset={preset !== 'fit' && showsView ? '' : undefined}
        data-picking={picking ? '' : undefined}
        data-agent={control === 'agent' ? '' : undefined}>
        {browser.listed === 'loading' && tabs.length === 0 ? (
          <Loading label={COPY.readingTabs} />
        ) : blank ? (
          <BlankPage
            focusAddress={() => addressRef.current?.focus()}
            forget={() => {
              saveRecent(deviceId, projectId, [])
              setRecent([])
            }}
            services={services}
            recent={recent}
            onOpen={url => {
              void openAddress(url)
            }}
          />
        ) : trouble ? (
          <div className="browser-trouble" role="status">
            {trouble.kind === 'waiting' ? (
              <span className="browser-waiting">
                <Spinner size={14} />
                <VisibleText text={COPY.waiting(trouble.host)} />
              </span>
            ) : (
              <InlineNotice
                tone="error"
                action={
                  <>
                    {current && shell.trustLocal && state?.certificate && (
                      <Button variant="outline" size="xs" onClick={() => setGrant({ tabId: current.tabId, ...state.certificate! })}>
                        {COPY.trustLocal}
                      </Button>
                    )}
                    <Button size="xs" icon={RefreshGlyph} onClick={() => current && void shell.reload(current.tabId)}>
                      {COPY.reload}
                    </Button>
                  </>
                }>
                {trouble.kind === 'crashed' ? COPY.crashed : COPY.connectFailed(trouble.host, trouble.reason)}
              </InlineNotice>
            )}
          </div>
        ) : (
          <>
            {viewRect && placed?.size && <PresetFrame rect={viewRect} hint={safeAreaHint(preset, rotated, placed.scale)} />}
            {viewRect && placed?.size && (
              <span
                className="browser-caption"
                style={{ top: viewRect.y + viewRect.height + 4 + (safeAreaHint(preset, rotated, 1) ? PHONE_BEZEL : 0) }}>
                {presetCaption(placed.size, placed.scale, PRESETS.find(item => item.id === preset)?.ratio)}
              </span>
            )}
            {viewRect && frameUrl && (
              <img
                className="browser-frame"
                src={frameUrl}
                alt=""
                style={{ left: viewRect.x, top: viewRect.y, width: viewRect.width, height: viewRect.height }}
              />
            )}
            {viewRect && picking && interactive && current && (
              <DesignOverlay
                shell={shell}
                tabId={current.tabId}
                viewRect={viewRect}
                scale={placed?.scale ?? 1}
                busy={busy === 'pick' || styling}
                pins={pins}
                active={activePin}
                editingExisting={editingPinId !== null}
                onPickPoint={point => void pickPoint(point)}
                onPickRegion={pickRegion}
                onStepAncestor={(delta, sibling) => void stepAncestor(delta, sibling)}
                onScroll={refreshInspector}
                onStyle={patch => void changeStyle(patch)}
                onOpenPin={openStagedPin}
                onChangeNote={note => setActivePin(prev => (prev ? { ...prev, note } : prev))}
                onStageActive={stageActivePin}
                onDeleteActive={() => {
                  if (activePin) removePin(activePin.id)
                }}
                onDismissActive={dismissActive}
                onCommit={() => void commitPins(true)}
              />
            )}
          </>
        )}
      </div>
      {drawer && current && !blank && (
        <BrowserDrawer
          shell={shell}
          shown={shown}
          tabId={current.tabId}
          page={pageLabel(state?.url ?? '') || hostLabel(state?.url ?? '')}
          onCompose={onCompose}
          onNotice={browser.say}
        />
      )}
      <footer className="browser-foot" data-control={control ?? undefined}>
        {control && state && tabId && !dialogPending && !picking ? (
          <BrowserControl key={tabId + control} shell={shell} tabId={tabId} state={state} />
        ) : picking ? (
          pins.length > 0 ? (
            <div className="browser-foot-pins">
              <div className="browser-pin-strip">
                {pins.map((pin, index) => {
                  const label =
                    pin.kind === 'region' ? COPY.regionPin : pin.target.source?.components?.at(-1) || pin.target.label || pin.target.tag
                  return (
                    <span key={pin.id} className="browser-pin-chip" data-active={editingPinId === pin.id ? '' : undefined}>
                      <button type="button" className="browser-pin-chip-open" onClick={() => openStagedPin(pin.id)}>
                        <span className="browser-pin-chip-num">{index + 1}</span>
                        <span className="browser-pin-chip-label">{label}</span>
                      </button>
                      <button
                        type="button"
                        className="browser-pin-chip-del"
                        aria-label={COPY.removePin(label)}
                        onClick={() => removePin(pin.id)}>
                        <Icon icon={CloseGlyph} size={12} />
                      </button>
                    </span>
                  )
                })}
              </div>
              <Button
                size="xs"
                variant="ghost"
                disabled={busy === 'pick'}
                onClick={() => {
                  pins.forEach(restore)
                  setPins([])
                  dismissActive()
                }}>
                {COPY.clearPins}
              </Button>
              <Button size="xs" variant="primary" disabled={busy === 'pick' || styling} onClick={() => void commitPins(false)}>
                {COPY.addPins(pins.length)}
              </Button>
            </div>
          ) : (
            <span className="browser-foot-pick">{COPY.selectHelp}</span>
          )
        ) : (
          // Where the project's logins live is the foot's tooltip: it takes no room beside the page's state.
          <Tooltip content={modeHint}>
            <button
              type="button"
              className="browser-foot-logs"
              aria-expanded={drawer}
              disabled={!current || blank}
              onClick={() => setDrawer(value => !value)}>
              {parts.map((part, index) => (
                <span key={index} data-tone={part.tone} className={part.tone ? undefined : 'browser-foot-label'}>
                  {index > 0 && !part.tone && <span className="browser-foot-dot">·</span>}
                  {part.text}
                </span>
              ))}
            </button>
          </Tooltip>
        )}
        <span className="browser-space" />
        {current && current.sessionId === sessionId && !blank && state?.externalOrigin && control === null && !picking && (
          <span className="browser-foot-origin">
            {state.agentAllowed ? (
              <>
                <span className="browser-foot-origin-host">{COPY.agentAllowedOrigin(hostLabel(state.externalOrigin))}</span>
                <Button
                  size="xs"
                  variant="ghost"
                  disabled={originBusy}
                  onClick={() => void toggleOriginGrant(state.externalOrigin!, false)}>
                  {COPY.revokeAgentOrigin}
                </Button>
              </>
            ) : (
              <Button
                size="xs"
                variant="ghost"
                icon={AgentsGlyph}
                disabled={originBusy}
                onClick={() => void toggleOriginGrant(state.externalOrigin!, true)}>
                {COPY.allowAgentOrigin(hostLabel(state.externalOrigin))}
              </Button>
            )}
          </span>
        )}
      </footer>
      {grant && (
        <ConfirmDialog
          title={COPY.trustTitle}
          message={
            <span className="browser-cert" data-secure="">
              <bdi dir="ltr">{grant.origin}</bdi>
              <code dir="ltr">SHA-256 {grant.fingerprint}</code>
              {COPY.trustInfo}
            </span>
          }
          confirmLabel={COPY.trustOnly}
          onClose={() => setGrant(undefined)}
          onConfirm={async () => {
            if (grant.tabId !== current?.tabId || grant.id !== state?.certificate?.id) throw new MessageError(COPY.trustFail)
            const result = await shell.trustLocal?.(grant.tabId, grant.id)
            if (!result?.ok) throw new MessageError(COPY.trustFail)
            browser.select(result.tabId)
          }}
        />
      )}
      {input.confirm}
      {saveLogin && (
        <ConfirmDialog
          title={COPY.saveTitle}
          message={COPY.saveMessage}
          confirmLabel={COPY.openSavedConfirm}
          onConfirm={async () => {
            if (!(await browser.open(undefined, true))) throw new MessageError(COPY.openFailed)
          }}
          onClose={() => setSaveLogin(false)}
        />
      )}
      {clearing && (
        <ConfirmDialog
          danger
          title={COPY.clearTitle}
          message={COPY.clearMessage}
          confirmLabel={COPY.clear}
          onConfirm={async () => {
            const answer = await shell.clearData(projectId)
            if (!answer.ok) throw new MessageError(COPY.clearFailed)
            saveRecent(deviceId, projectId, [])
            setRecent([])
            browser.say(() => COPY.cleared)
          }}
          onClose={() => setClearing(false)}
        />
      )}
    </section>
  )
}

/** The blank tab: the local services this session's terminals announced, then the project's recent addresses. */
function BlankPage({
  services,
  recent,
  onOpen,
  focusAddress,
  forget,
}: {
  services: string[]
  recent: string[]
  onOpen(url: string): void
  focusAddress(): void
  forget(): void
}) {
  const origins = new Set(services.map(service => new URL(service).origin))
  const others = recent.filter(url => {
    try {
      const address = new URL(url)
      return address.pathname !== '/' || !origins.has(address.origin)
    } catch {
      return false
    }
  })
  if (!services.length && !others.length)
    return (
      <div className="browser-blank-empty">
        <strong>{COPY.newTab}</strong>
        <span>{COPY.startHint}</span>
        <Button variant="secondary" size="sm" onClick={focusAddress}>
          {COPY.start}
        </Button>
        <span>{COPY.noServices}</span>
      </div>
    )
  return (
    <div className="browser-blank">
      {services.length > 0 && (
        <div className="browser-blank-group">
          <h3>{COPY.services}</h3>
          {services.map(url => (
            <button key={url} type="button" className="browser-blank-row" onClick={() => onOpen(url)}>
              <Icon icon={Terminal} size={14} />
              <span>
                <VisibleText text={hostLabel(url)} />
              </span>
              <Icon icon={CornerDownLeft} className="browser-blank-open" size={12} />
            </button>
          ))}
        </div>
      )}
      {others.length > 0 && (
        <div className="browser-blank-group">
          <div className="browser-blank-heading">
            <h3>{COPY.recent}</h3>
            <Button variant="ghost" size="xs" onClick={forget}>
              {COPY.forget}
            </Button>
          </div>
          {others.map(url => (
            <button key={url} type="button" className="browser-blank-row" onClick={() => onOpen(url)}>
              <Icon icon={History} size={14} />
              <span>
                <VisibleText text={pageLabel(url)} />
              </span>
              <Icon icon={CornerDownLeft} className="browser-blank-open" size={12} />
            </button>
          ))}
        </div>
      )}
    </div>
  )
}
