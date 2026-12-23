import { useCallback, useEffect, useLayoutEffect, useRef, useState, type FormEvent, type KeyboardEvent } from 'react'
import {
  AppWindow,
  Camera,
  ChevronDown,
  Circle,
  Hand,
  House,
  Keyboard,
  LayoutGrid,
  Link,
  Lock,
  Minus,
  Moon,
  PenLine,
  Plus,
  Power,
  RefreshCw,
  RotateCcw,
  RotateCw,
  Scan,
  ScrollText,
  Smartphone,
  Square,
  Sun,
  Tablet,
  Video,
} from 'lucide-react'
import { Button, Icon, IconButton, Menu, Spinner, StatusWord } from '@latch-code/ui'
import type {
  SimulatorAppView,
  SimulatorControlView,
  SimulatorInputEvent,
  SimulatorInputOwner,
  SimulatorLiveDescription,
  SimulatorPrivacyAction,
  SimulatorPrivacyService,
} from '@latch-code/protocol'
import { AgentsGlyph } from '../../agents/AgentAvatar.tsx'
import { ApiError, MessageError, errorMessage } from '../../core/api.ts'
import { useApi } from '../../core/hostScope.tsx'
import { currentShell } from '../../core/shell.ts'
import { VisibleText, escapeHiddenCharacters } from '../../components/VisibleText.tsx'
import { DeviceAnnotate, type AnnotateImage } from './DeviceAnnotate.tsx'
import { DeviceApps, SERVICE_LABELS } from './DeviceApps.tsx'
import { DeviceLogs } from './DeviceLogs.tsx'
import { DeviceFrame } from './DeviceFrame.tsx'
import { DeviceScreen, type LiveState } from './DeviceScreen.tsx'
import { InputSender, deviceInput, inputReason, parseControl, queueInput, writtenTouch } from './live.ts'
import { rememberDevice, rememberedDevice, rememberedList, rememberList } from './listCache.ts'
import { NewDeviceDialog } from './NewDeviceDialog.tsx'
import {
  activeSimulators,
  agentActionLabel,
  frameDelay,
  LIST_EVERY_MS,
  chooseDevice,
  clock,
  deviceLabel,
  isEditable,
  panelShortcut,
  parseApps,
  parseOrientation,
  parseRecording,
  parseSimulators,
  shotName,
  sortDevices,
  type DeviceAgentActivity,
  type SimulatorList,
} from './model.ts'
import { deviceLayout, readZoom, writeZoom, zoomIn, zoomLabel, zoomOut, type Zoom } from './zoom.ts'
import { defineCopy, useLocale } from '../../core/i18n.ts'
import { useLasting } from '../../hooks/useMounted.ts'

const COPY = defineCopy(
  {
    idle: '空闲',
    idleDescription: '模拟器输入空闲',
    you: '你',
    youDescription: '你已接管模拟器输入',
    local: '其他窗口',
    localDescription: '这台 Mac 上的另一个窗口已接管模拟器输入',
    agentDescription: 'Agent 正在向模拟器输入',
    asciiInput: '只能逐键输入可打印的 ASCII 字符；中文等请在 Device Hub 里输入',
    unreadable: '没有读懂截图',
    recordingEnded: '录屏已结束',
    devices: '设备',
    noXcode: '未安装 Xcode',
    failed: '失败',
    bootFailed: '模拟器无法启动，请稍后重试。',
    booting: '启动中',
    shuttingDown: '关机中',
    recordingLimits: '最长 1 分钟或 25 MB · 关闭面板或切换设备会丢弃录屏',
    recording: '录屏 ',
    agentUseInfo: '当前会话的 Agent 正在操作这台设备',
    agentUse: 'Agent 正在使用',
    runningDevices: '运行中的模拟器',
    notEntered: '文字未输入',
    hubFallback: (value1: string | number) => `${value1} · 可在 Device Hub 中点按`,
    inputUnavailable: '输入不可用',
    noTwoFingers: (value1: string | number) => `实时画面 · 两指不可用：${value1}`,
    snapshot: (value1: string | number) => `截图画面${value1}`,
    running: '运行中',
    notRunning: '未启动',
    choose: '选择设备',
    osRunning: (value1: string | number) => `${value1} · 运行中`,
    newDevice: '新建设备…',
    shell: '设备外壳',
    retryLive: '重新连接实时画面',
    preview: '截图预览',
    reconnectInput: '重新连接输入',
    pan: '按住 ⌥ 滚动可平移画面',
    zoom: '缩放',
    zoomOut: '缩小',
    actual: '切到 1:1（一个设备像素对一个屏幕像素）',
    fitPanel: '适应面板',
    fitToActual: '缩放：适应，切到 1:1',
    actualToFit: (value1: string | number) => `缩放：${value1}，切到适应`,
    fit: '适应',
    zoomIn: '放大',
    shutdown: '关机',
    boot: '启动',
    owned: '只关闭 Latch 启动的设备',
    address: '设备上打开的地址',
    addressHint: 'https://… 或 myapp://…',
    screenOf: (value1: string | number) => `${value1} 的画面`,
    noSimulator: '没有模拟器',
    tools: '设备工具',
    rotateLeft: '向左旋转',
    rotateRight: '向右旋转',
    left90: '向左转 90°',
    right90: '向右转 90°',
    cannotRotate: '这台设备不能旋转',
    screenshot: '截图',
    screenshotDraft: '截图放进草稿 · 发送后交给模型服务',
    screenshotDownload: '截图下载到这台电脑',
    stopRecording: '停止录屏',
    record: '录屏',
    saveRecording: '停止并保存到这台电脑',
    recordInfo: '录屏 · 最长 1 分钟或 25 MB · 停止后保存到这台电脑，关闭面板或切换设备会丢弃录屏',
    home: '主屏幕',
    lock: '锁屏',
    lockKey: '锁屏键',
    keyboard: '键盘输入到设备',
    keys: (value1: string | number) => `⏎ ⌫ ⇥ ⎋ 与方向键发到设备 · 文字：${value1}`,
    keyboardInfo: '按键与 ASCII 文字发到设备 · 文字只在设备的 English (US) 键盘上输入',
    annotate: '标注截图',
    annotateDraft: '截图后标注，再放进草稿',
    noAttachment: '现在不能添加附件',
    appActions: '设备上的 App：启动、结束、预先授权',
    logs: '日志',
    logsInfo: '设备的实时日志 · 只在这里显示，不保存',
    openAddress: '打开地址',
    openAddressInfo: '在设备上打开网址或深链接',
    dark: '外观：深色',
    light: '外观：浅色',
    changeAppearance: '切换设备的浅色与深色',
    openHub: '在 Device Hub 中打开',
    hubInfo: '在 Device Hub 里查看和点按',
  },
  {
    idle: 'Idle',
    idleDescription: 'Simulator input is idle',
    you: 'You',
    youDescription: 'You’re controlling simulator input',
    local: 'Other window',
    localDescription: 'Another window on this Mac is controlling simulator input',
    agentDescription: 'Agent is sending input to the simulator',
    asciiInput: 'Key-by-key entry supports printable ASCII. Use Device Hub to enter Chinese and other text.',
    unreadable: 'Couldn’t read the screenshot',
    recordingEnded: 'Recording ended',
    devices: 'Devices',
    noXcode: 'Xcode isn’t installed',
    failed: 'Failed',
    bootFailed: 'The simulator could not start. Try again shortly.',
    booting: 'Starting',
    shuttingDown: 'Shutting down',
    recordingLimits: 'Up to 1 minute or 25 MB · Closing the panel or switching devices discards the recording',
    recording: 'Recording ',
    agentUseInfo: 'An agent is operating this simulator',
    agentUse: 'Agent in use',
    runningDevices: 'Running simulators',
    notEntered: 'Text wasn’t entered',
    hubFallback: (value1: string | number) => `${value1} · Use Device Hub for touch input`,
    inputUnavailable: 'Input unavailable',
    noTwoFingers: (value1: string | number) => `Live view · Two-finger input unavailable: ${value1}`,
    snapshot: (value1: string | number) => `Screenshot view${value1}`,
    running: 'Running',
    notRunning: 'Not running',
    choose: 'Choose device',
    osRunning: (value1: string | number) => `${value1} · Running`,
    newDevice: 'New device…',
    shell: 'Device frame',
    retryLive: 'Reconnect live view',
    preview: 'Screenshot preview',
    reconnectInput: 'Reconnect input',
    pan: 'Hold ⌥ and scroll to pan',
    zoom: 'Zoom',
    zoomOut: 'Zoom out',
    actual: 'Switch to 1:1 (one device pixel per screen pixel)',
    fitPanel: 'Fit to panel',
    fitToActual: 'Zoom: Fit · Switch to 1:1',
    actualToFit: (value1: string | number) => `Zoom: ${value1} · Switch to Fit`,
    fit: 'Fit',
    zoomIn: 'Zoom in',
    shutdown: 'Shut down',
    boot: 'Start',
    owned: 'Only devices started by Latch can be shut down here',
    address: 'Address to open on the device',
    addressHint: 'https://… or myapp://…',
    screenOf: (value1: string | number) => `Screen for ${value1}`,
    noSimulator: 'No simulators',
    tools: 'Device tools',
    rotateLeft: 'Rotate left',
    rotateRight: 'Rotate right',
    left90: 'Rotate left 90°',
    right90: 'Rotate right 90°',
    cannotRotate: 'This device can’t rotate',
    screenshot: 'Screenshot',
    screenshotDraft: 'Add a screenshot to the draft. It goes to the model service when sent.',
    screenshotDownload: 'Download the screenshot to this computer',
    stopRecording: 'Stop recording',
    record: 'Record screen',
    saveRecording: 'Stop and save to this computer',
    recordInfo:
      'Record screen · Up to 1 minute or 25 MB · Saved locally when stopped. Closing the panel or switching devices discards the recording.',
    home: 'Home screen',
    lock: 'Lock screen',
    lockKey: 'Lock button',
    keyboard: 'Send keyboard input to device',
    keys: (value1: string | number) => `⏎ ⌫ ⇥ ⎋ and arrow keys go to the device · Text: ${value1}`,
    keyboardInfo: 'Keys and ASCII text go to the device. Text entry requires its English (US) keyboard.',
    annotate: 'Annotate screenshot',
    annotateDraft: 'Capture and annotate a screenshot, then add it to the draft',
    noAttachment: 'Attachments aren’t available right now',
    appActions: 'Apps on the device: launch, quit and grant permissions',
    logs: 'Logs',
    logsInfo: 'Live device logs appear here and aren’t saved',
    openAddress: 'Open address',
    openAddressInfo: 'Open a URL or deep link on the device',
    dark: 'Appearance: Dark',
    light: 'Appearance: Light',
    changeAppearance: 'Switch device appearance between light and dark',
    openHub: 'Open in Device Hub',
    hubInfo: 'View and tap in Device Hub',
  },
)

export interface DevicePanelProps {
  /** Whether the panel is on screen: frames and the list are read only then. */
  shown: boolean
  /** Puts a picture in the draft as an attachment; absent while the draft takes none. */
  onAttach?: ((files: File[]) => void) | undefined
  /** Live Agent simulator activity for the current session, pushed over `/simulators/events`. */
  agentActivity?: DeviceAgentActivity | undefined
  /** Incremented whenever a simulator boots or shuts down so the list refreshes immediately. */
  devicesRevision?: number | undefined
}

type Pending = 'boot' | 'shutdown' | 'appearance' | 'shot' | 'url' | 'hub' | 'rotate' | 'record' | 'annotate'

/** The longest a device's other reads wait for its first picture. Each is an xcrun process beside the capture's start. */
const SETTLE_MS = 1_500

const INPUT_OWNER = {
  none: {
    icon: Circle,
    get label() {
      return COPY.idle
    },
    get title() {
      return COPY.idleDescription
    },
  },
  you: {
    icon: Hand,
    get label() {
      return COPY.you
    },
    get title() {
      return COPY.youDescription
    },
  },
  other: {
    icon: AppWindow,
    get label() {
      return COPY.local
    },
    get title() {
      return COPY.localDescription
    },
  },
  agent: {
    icon: AgentsGlyph,
    label: 'Agent',
    get title() {
      return COPY.agentDescription
    },
  },
} as const

/** Hands a file to the person: into the draft when it takes one, else as a download. */
function deliver(file: File, onAttach: DevicePanelProps['onAttach']): void {
  if (onAttach) {
    onAttach([file])
    return
  }
  const url = URL.createObjectURL(file)
  const link = document.createElement('a')
  link.href = url
  link.download = file.name
  link.click()
  setTimeout(() => URL.revokeObjectURL(url), 30_000)
}

/**
 * 设备: this Mac's iOS simulators through the Host's simctl and devicectl routes. The chosen device's live picture
 * (latch-simulator's stream), or screenshots refreshed while the panel shows when there is none, at the panel's fit or a
 * chosen zoom. Pointer, wheel, keys, Home and Lock go to the device through the person's idb_companion once they act on
 * it (taking control, recorded once); where that is unavailable the state says why and Device Hub stays the way to tap.
 * The bottom bar has the device's tools; each button is one Host action, recorded there.
 */
export function DevicePanel({ shown, onAttach, agentActivity, devicesRevision = 0 }: DevicePanelProps) {
  const api = useApi()
  useLocale()
  const [list, setList] = useState<SimulatorList | null>(() => rememberedList(api) ?? null)
  const [chosen, setChosen] = useState(() => rememberedDevice(api))
  const [pending, setPending] = useState<Pending>()
  const [failure, setFailure] = useState<{ udid: string } & ({ text: string } | { kind: 'boot' })>()
  const [frame, setFrame] = useState<{ udid: string; url: string; width: number; height: number }>()
  const [frameMs, setFrameMs] = useState<number>()
  /** Why the last frames did not come, once two in a row failed; the panel then asks less often. */
  const [frameFailure, setFrameFailure] = useState<string>()
  const [appearance, setAppearance] = useState<'light' | 'dark'>()
  const [address, setAddress] = useState<string>()
  const [rotatable, setRotatable] = useState(false)
  const [recording, setRecording] = useState<{ udid: string; since: number }>()
  const [now, setNow] = useState(() => Date.now())
  const [annotating, setAnnotating] = useState<AnnotateImage>()
  const [pane, setPane] = useState<'apps' | 'logs'>()
  const [apps, setApps] = useState<SimulatorAppView[]>()
  const [appRevision, setAppRevision] = useState(0)
  const [appBusy, setAppBusy] = useState<string>()
  const [creating, setCreating] = useState(false)
  const [framed, setFramed] = useState(true)
  const [zoom, setZoom] = useState<Zoom>('fit')
  const [box, setBox] = useState({ width: 0, height: 0 })
  /** The live picture of a device: connecting, on, or unavailable (then screenshots). */
  const [live, setLive] = useState<{
    udid: string
    state: LiveState
    reason?: string
    orientation?: SimulatorLiveDescription['orientation']
    size?: { width: number; height: number }
  }>()
  /** The device whose first picture came, or was waited for long enough; its other reads start then. */
  const [settledUdid, setSettledUdid] = useState<string>()
  const [liveOwner, setLiveOwner] = useState<{ udid: string; value: SimulatorInputOwner }>()
  /** What input can do on the device, once the person took control of it. */
  const [control, setControl] = useState<{ udid: string; view: SimulatorControlView }>()
  const [inputFailure, setInputFailure] = useState<{ udid: string; text: string; textOnly?: true }>()
  const [keysOn, setKeysOn] = useState(false)
  const addressInput = useRef<HTMLInputElement>(null)
  const canvas = useRef<HTMLDivElement>(null)
  const devices = list ? sortDevices(list.devices) : []
  const device = chooseDevice(devices, chosen)
  const udid = device?.udid
  const running = device?.state === 'booted'
  const abilities = list?.abilities ?? { rotate: false, record: false, logs: false }
  const desktop = currentShell() !== null
  const pixelRatio = typeof window === 'undefined' ? 1 : window.devicePixelRatio || 1

  useEffect(() => rememberDevice(api, chosen), [api, chosen])

  const [revision, setRevision] = useState(0)
  const refresh = () => setRevision(value => value + 1)
  useEffect(() => {
    if (!shown) return
    const controller = new AbortController()
    const { signal } = controller
    let timer: ReturnType<typeof setTimeout> | undefined
    const read = async () => {
      try {
        const answer = await api<unknown>('simulators', { timeoutMs: 30_000, signal })
        if (signal.aborted) return
        const fresh = parseSimulators(answer)
        rememberList(api, fresh)
        setList(fresh)
        setFailure(previous => (previous?.udid === '' ? undefined : previous))
      } catch (error) {
        if (signal.aborted) return
        setList(previous => previous ?? { xcode: true, devices: [], abilities: { rotate: false, record: false, logs: false } })
        setFailure({ udid: '', text: errorMessage(error) })
      }
      timer = setTimeout(() => void read(), LIST_EVERY_MS)
    }
    void read()
    return () => {
      controller.abort()
      clearTimeout(timer)
    }
  }, [api, shown, devicesRevision, revision])

  // Follow the simulator the current session's Agent is acting on (keyed by nonce so manual picks stick afterwards).
  const followedNonce = useRef<number | undefined>(undefined)
  useEffect(() => {
    if (!agentActivity?.udid || followedNonce.current === agentActivity.nonce) return
    followedNonce.current = agentActivity.nonce
    // Following another device discards a recording or an in-progress annotation.
    if (recording || annotating || pending === 'record' || pending === 'annotate') return
    setChosen(agentActivity.udid)
    setFailure(undefined)
  }, [agentActivity, recording, annotating, pending])

  // The zoom this browser kept for the device.
  useEffect(() => {
    setZoom(udid ? readZoom(udid) : 'fit')
  }, [udid])

  useLayoutEffect(() => {
    const element = canvas.current
    if (!element) return
    const observer = new ResizeObserver(([entry]) => {
      if (entry) setBox({ width: Math.max(0, entry.contentRect.width - 32), height: Math.max(0, entry.contentRect.height - 32) })
    })
    observer.observe(element)
    return () => observer.disconnect()
  }, [list !== null && list.xcode])

  const liveHere = live?.udid === udid ? live : undefined
  const liveOff = liveHere?.state === 'unavailable'
  const liveOn = running && liveHere?.state === 'live'
  // Screenshots only while shown, the device runs and there is no live picture: the next once the last arrived.
  useEffect(() => {
    if (!shown || !udid || !running || !liveOff || annotating) return
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
    let last: string | undefined
    const times: number[] = []
    let failures = 0
    const next = async () => {
      const started = performance.now()
      try {
        const bytes = await api<ArrayBuffer>(`simulators/${udid}/frame`, {
          response: 'bytes',
          signal: controller.signal,
          timeoutMs: 30_000,
        })
        if (controller.signal.aborted) return
        const blob = new Blob([bytes], { type: 'image/jpeg' })
        const bitmap = await createImageBitmap(blob).catch(() => undefined)
        if (!bitmap) throw new MessageError(COPY.unreadable)
        const { width, height } = bitmap
        bitmap.close()
        if (controller.signal.aborted) return
        const url = URL.createObjectURL(blob)
        if (last) URL.revokeObjectURL(last)
        last = url
        setFrame({ udid, url, width, height })
        setSettledUdid(udid)
        times.push(performance.now() - started)
        if (times.length > 10) times.shift()
        setFrameMs(Math.round(times.reduce((sum, value) => sum + value, 0) / times.length))
        failures = 0
        setFrameFailure(undefined)
      } catch (error) {
        if (controller.signal.aborted) return
        failures++
        if (failures >= 2) setFrameFailure(errorMessage(error))
      }
      timer = setTimeout(() => void next(), frameDelay(failures))
    }
    void next()
    return () => {
      controller.abort()
      if (timer) clearTimeout(timer)
      if (last) URL.revokeObjectURL(last)
      setFrame(undefined)
      setFrameMs(undefined)
      setFrameFailure(undefined)
    }
  }, [api, shown, udid, running, liveOff, annotating])

  // A new device, or the same one started again: its live picture is tried first.
  useEffect(() => {
    setLive(undefined)
  }, [udid, running, shown])

  // ── Input: control is taken when the person first acts on the device, and given back when the panel leaves it ──

  const takingRef = useRef<{ udid: string; waiting: SimulatorInputEvent[] } | undefined>(undefined)
  const controlRef = useRef(control)
  const sender = useRef<{ udid: string; sender: InputSender } | undefined>(undefined)
  const feedback = useRef(new WeakMap<SimulatorInputEvent, () => void>())

  const senderFor = (target: string): InputSender => {
    if (sender.current?.udid === target) return sender.current.sender
    const created: InputSender = new InputSender(
      async events => {
        if (sender.current?.sender !== created) return
        const receipt = await api<unknown>(`simulators/${target}/input`, { method: 'POST', body: { events }, timeoutMs: 15_000 })
        if (sender.current?.sender !== created) return
        const touch = writtenTouch(receipt, events)
        if (touch) feedback.current.get(touch)?.()
      },
      error => {
        if (sender.current?.sender !== created) return
        // Text the device's keyboard would change is refused whole; control stays.
        const code = error instanceof ApiError ? error.code : undefined
        if (code === 'simulator-text-unavailable' || code === 'simulator-text-unsupported') {
          setInputFailure({ udid: target, text: errorMessage(error), textOnly: true })
          return
        }
        setInputFailure({ udid: target, text: errorMessage(error) })
        // Control lapsed (the Host restarted or the companion stopped): the next touch takes it again.
        sender.current = undefined
        controlRef.current = undefined
        setControl(current => (current?.udid === target ? undefined : current))
      },
    )
    sender.current = { udid: target, sender: created }
    return created
  }

  const sendInput = (event: SimulatorInputEvent, written?: () => void) => {
    if (!udid || !shown || !running) return
    const target = udid
    if (written) feedback.current.set(event, written)
    const held = controlRef.current
    if (held?.udid === target) {
      const kind =
        event.type === 'touch'
          ? held.view.touch
          : event.type === 'key'
            ? held.view.keys
            : event.type === 'text'
              ? held.view.text
              : held.view.buttons
      if (event.type === 'text') setInputFailure(current => (current?.textOnly ? undefined : current))
      if (kind.available) senderFor(target).send(event)
      // Not sent, and said so: never dropped without a word.
      else setInputFailure({ udid: target, text: inputReason(kind), ...(event.type === 'text' ? { textOnly: true as const } : {}) })
      return
    }
    if (takingRef.current?.udid === target) {
      queueInput(takingRef.current.waiting, event)
      return
    }
    // A late move or lift must never retake a device the panel already released.
    if (event.type === 'touch' && event.phase !== 'down') return
    takeControl(target, [event])
  }

  const takeControl = (target: string, waiting: SimulatorInputEvent[]) => {
    const taking = { udid: target, waiting }
    takingRef.current = taking
    setInputFailure(undefined)
    void api<unknown>(`simulators/${target}/control`, { method: 'POST', body: { action: 'take' }, timeoutMs: 45_000 })
      .then(answer => {
        if (takingRef.current !== taking) {
          if (takingRef.current?.udid !== target && controlRef.current?.udid !== target)
            void api(`simulators/${target}/control`, { method: 'POST', body: { action: 'release' } }).catch(() => undefined)
          return
        }
        const view = parseControl(answer)
        controlRef.current = { udid: target, view }
        setControl({ udid: target, view })
        takingRef.current = undefined
        for (const event of taking.waiting) sendInput(event)
      })
      .catch(error => {
        if (takingRef.current !== taking) return
        takingRef.current = undefined
        setInputFailure({ udid: target, text: errorMessage(error) })
      })
  }

  // The panel hidden, another device chosen or the device stopped: control is given back.
  useEffect(() => {
    if (!shown || !udid || !running) return
    const target = udid
    return () => {
      sender.current = undefined
      takingRef.current = undefined
      controlRef.current = undefined
      setControl(undefined)
      setInputFailure(undefined)
      setKeysOn(false)
      void api(`simulators/${target}/control`, { method: 'POST', body: { action: 'release' } }).catch(() => {})
    }
  }, [api, shown, udid, running])

  // Keys to the device while the toggle is on and focus is in the panel, never while a field of Latch's has focus.
  const section = useRef<HTMLElement>(null)
  useEffect(() => {
    if (!keysOn || !running || !shown || annotating) return
    const onKey = (event: globalThis.KeyboardEvent) => {
      if (isEditable(event.target) || !(event.target instanceof Node) || !section.current?.contains(event.target)) return
      const input = deviceInput(event)
      if (!input) return
      event.preventDefault()
      event.stopPropagation()
      if (input === 'refused') {
        if (udid) setInputFailure({ udid, text: COPY.asciiInput, textOnly: true })
        return
      }
      sendInput(input)
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [keysOn, running, udid, shown, annotating, sendInput])

  // The first picture goes first: the reads below wait for it (set where it arrives), or this long.
  const settled = udid !== undefined && settledUdid === udid
  useEffect(() => {
    if (!shown || !udid || !running) return
    const timer = setTimeout(() => setSettledUdid(udid), SETTLE_MS)
    return () => {
      clearTimeout(timer)
      setSettledUdid(undefined)
    }
  }, [shown, udid, running])

  useEffect(() => {
    setAppearance(undefined)
    if (!shown || !udid || !running || !settled) return
    const controller = new AbortController()
    void api<{ appearance: 'light' | 'dark' | null }>(`simulators/${udid}/appearance`, { signal: controller.signal })
      .then(answer => {
        if (!controller.signal.aborted && answer.appearance) setAppearance(answer.appearance)
      })
      .catch(() => {})
    return () => controller.abort()
  }, [api, shown, udid, running, settled])

  // Whether devicectl can turn this device: asked again a few times, since right after a boot it may not say yet.
  useEffect(() => {
    setRotatable(false)
    if (!shown || !udid || !running || !settled || !abilities.rotate) return
    const controller = new AbortController()
    let tries = 0
    let timer: ReturnType<typeof setTimeout> | undefined
    const ask = () => {
      void api<unknown>(`simulators/${udid}/orientation`, { signal: controller.signal, timeoutMs: 30_000 })
        .then(answer => {
          if (controller.signal.aborted) return
          const { supported } = parseOrientation(answer)
          setRotatable(supported)
          if (!supported && ++tries < 6) timer = setTimeout(ask, 5_000)
        })
        .catch(() => {})
    }
    ask()
    return () => {
      controller.abort()
      if (timer) clearTimeout(timer)
    }
  }, [api, shown, udid, running, settled, abilities.rotate])

  const fail = (text: string) => udid && setFailure({ udid, text })

  const act = async (kind: Pending, path: string, body?: object) => {
    if (!udid) return
    setPending(kind)
    setFailure(undefined)
    try {
      await api(`simulators/${udid}/${path}`, { method: 'POST', ...(body ? { body } : {}), timeoutMs: kind === 'boot' ? 150_000 : 60_000 })
      return true
    } catch (error) {
      setFailure(
        kind === 'boot' && error instanceof ApiError && error.code === 'simulator-failed'
          ? { udid, kind: 'boot' }
          : { udid, text: errorMessage(error) },
      )
      return false
    } finally {
      setPending(undefined)
      if (kind === 'boot' || kind === 'shutdown' || kind === 'hub') refresh()
    }
  }

  const takePicture = async (): Promise<ArrayBuffer | undefined> => {
    if (!udid) return
    try {
      return await api<ArrayBuffer>(`simulators/${udid}/screenshot`, { method: 'POST', response: 'bytes', timeoutMs: 30_000 })
    } catch (error) {
      setFailure({ udid, text: errorMessage(error) })
      return
    }
  }

  const screenshot = async () => {
    if (!udid || !device || pending) return
    setPending('shot')
    setFailure(undefined)
    const bytes = await takePicture()
    if (bytes) deliver(new File([bytes], shotName(device), { type: 'image/png' }), onAttach)
    setPending(undefined)
  }

  const annotationRequest = useRef<AbortController | undefined>(undefined)
  useLayoutEffect(() => () => annotationRequest.current?.abort(), [udid, shown, running])
  const annotate = async () => {
    if (!udid || !device || pending || !onAttach) return
    setChosen(udid)
    const request = new AbortController()
    annotationRequest.current = request
    setPending('annotate')
    setFailure(undefined)
    try {
      const bytes = await takePicture()
      if (!bytes || request.signal.aborted) return
      const blob = new Blob([bytes], { type: 'image/png' })
      const bitmap = await createImageBitmap(blob).catch(() => undefined)
      if (!bitmap) {
        if (!request.signal.aborted) fail(COPY.unreadable)
        return
      }
      const { width, height } = bitmap
      bitmap.close()
      if (!request.signal.aborted) setAnnotating({ url: URL.createObjectURL(blob), width, height, name: shotName(device) })
    } finally {
      annotationRequest.current = undefined
      setPending(undefined)
    }
  }

  useLasting(() => {
    if (!annotating) return
    return () => URL.revokeObjectURL(annotating.url)
  }, [annotating])
  const closeAnnotate = () => setAnnotating(undefined)

  const rotate = async (direction: 'left' | 'right') => {
    if (!rotatable || pending) return
    await act('rotate', 'rotate', { direction })
  }

  // ── Recording: started and stopped here, ended by the Host at a minute or 25 MB, thrown away if the panel goes ──

  /** A take in flight: the timer's poll and the button must not both take it. */
  const taking = useRef(false)
  const takeRecording = useCallback(
    async (target: string, name: string) => {
      if (taking.current) return
      taking.current = true
      setPending('record')
      try {
        const bytes = await api<ArrayBuffer>(`simulators/${target}/record`, {
          method: 'POST',
          body: { action: 'stop' },
          response: 'bytes',
          timeoutMs: 60_000,
        })
        // A movie is saved, not put in the draft: most model services take no video, and the draft's limits would refuse it.
        deliver(new File([bytes], name, { type: 'video/mp4' }), undefined)
      } catch (error) {
        setFailure({ udid: target, text: errorMessage(error) })
      } finally {
        taking.current = false
        setRecording(undefined)
        setPending(undefined)
      }
    },
    [api],
  )

  const record = async () => {
    if (!udid || !device || !abilities.record) return
    if (recording) {
      await takeRecording(recording.udid, shotName(device, new Date(recording.since), 'mp4'))
      return
    }
    if (pending) return
    setChosen(udid)
    setPending('record')
    setFailure(undefined)
    try {
      const view = parseRecording(
        await api<unknown>(`simulators/${udid}/record`, { method: 'POST', body: { action: 'start' }, timeoutMs: 30_000 }),
      )
      if (view.state === 'recording') setRecording({ udid, since: Date.now() - (view.seconds ?? 0) * 1000 })
    } catch (error) {
      setFailure({ udid, text: errorMessage(error) })
    } finally {
      setPending(undefined)
    }
  }

  // The timer, and whether the Host ended it by itself (then it is taken at once).
  useEffect(() => {
    if (!recording || !device || recording.udid !== udid || !shown || !running) return
    const controller = new AbortController()
    let polling = false
    const target = recording.udid
    const name = shotName(device, new Date(recording.since), 'mp4')
    const timer = setInterval(() => {
      setNow(Date.now())
      if (polling || taking.current) return
      polling = true
      void api<unknown>(`simulators/${target}/record`, { timeoutMs: 10_000, signal: controller.signal })
        .then(answer => {
          if (controller.signal.aborted || taking.current) return
          const view = parseRecording(answer)
          if (view.state === 'ready') void takeRecording(target, name)
          else if (view.state === 'none') {
            setRecording(undefined)
            setFailure({ udid: target, text: COPY.recordingEnded })
          }
        })
        .catch(() => {})
        .finally(() => {
          polling = false
        })
    }, 1_000)
    return () => {
      controller.abort()
      clearInterval(timer)
    }
  }, [api, recording, udid, running, shown, takeRecording])

  // Hidden, another device chosen or the device stopped: a recording is thrown away.
  useEffect(() => {
    if (!recording) return
    if (shown && recording.udid === udid && running) return
    void api(`simulators/${recording.udid}/record`, { method: 'POST', body: { action: 'discard' } }).catch(() => {})
    setRecording(undefined)
  }, [api, shown, udid, running, recording])

  // ── Apps ──

  useEffect(() => {
    setApps(undefined)
    if (!pane || !udid || !running || !shown) return
    const controller = new AbortController()
    const { signal } = controller
    void api<unknown>(`simulators/${udid}/apps`, { timeoutMs: 30_000, signal })
      .then(answer => {
        if (!signal.aborted) setApps(parseApps(answer))
      })
      .catch(error => {
        if (signal.aborted) return
        setApps([])
        setFailure({ udid, text: errorMessage(error) })
      })
    return () => controller.abort()
  }, [api, pane, udid, running, shown, appRevision])

  useEffect(() => {
    if (!running) setPane(undefined)
  }, [running])

  const appAction = async (app: SimulatorAppView, path: 'launch' | 'terminate', body: object) => {
    if (!udid) return
    setAppBusy(app.bundleId)
    setFailure(undefined)
    try {
      await api(`simulators/${udid}/${path}`, { method: 'POST', body, timeoutMs: 30_000 })
    } catch (error) {
      setFailure({ udid, text: errorMessage(error) })
    } finally {
      setAppBusy(undefined)
    }
  }

  const privacy = async (app: SimulatorAppView, action: SimulatorPrivacyAction, service: SimulatorPrivacyService) => {
    if (!udid) return
    setAppBusy(app.bundleId)
    setFailure(undefined)
    try {
      await api(`simulators/${udid}/privacy`, { method: 'POST', body: { action, service, bundleId: app.bundleId }, timeoutMs: 30_000 })
    } catch (error) {
      setFailure({ udid, text: `${SERVICE_LABELS[service]}：${errorMessage(error)}` })
    } finally {
      setAppBusy(undefined)
    }
  }

  const openAddress = async (event: FormEvent) => {
    event.preventDefault()
    const url = address?.trim()
    if (!url) return
    if (await act('url', 'open-url', { url })) setAddress(undefined)
  }

  useEffect(() => {
    if (address !== undefined) addressInput.current?.focus()
  }, [address !== undefined])

  const changeZoom = (next: Zoom) => {
    setZoom(next)
    if (udid) writeZoom(udid, next)
  }

  /** ⌘S, ⇧⌘R, ⌘← and ⌘→ while focus is in the panel; only in the desktop app, where the panel exists, never in a field. */
  const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (!desktop || !running || annotating) return
    const shortcut = panelShortcut({
      key: event.key,
      metaKey: event.metaKey,
      ctrlKey: event.ctrlKey,
      altKey: event.altKey,
      shiftKey: event.shiftKey,
      editable: isEditable(event.target),
    })
    if (!shortcut) return
    if ((shortcut === 'rotate-left' || shortcut === 'rotate-right') && !rotatable) return
    if (shortcut === 'record' && !abilities.record) return
    event.preventDefault()
    event.stopPropagation()
    if (shortcut === 'shot') void screenshot()
    else if (shortcut === 'record') void record()
    else void rotate(shortcut === 'rotate-left' ? 'left' : 'right')
  }

  if (list === null)
    return (
      <section className="sim-panel" aria-label={COPY.devices} aria-busy="true">
        <div className="sim-canvas sim-quiet">
          {agentActivity ? (
            <span className="sim-agent-bar" role="status">
              <Spinner size={12} />
              <span className="sim-agent-bar-text">{agentActionLabel(agentActivity.action)}</span>
            </span>
          ) : (
            <Spinner size={14} />
          )}
        </div>
      </section>
    )
  if (!list.xcode)
    return (
      <section className="sim-panel" aria-label={COPY.devices}>
        <div className="sim-canvas sim-quiet">
          <span>{COPY.noXcode}</span>
        </div>
      </section>
    )

  const failureHere = failure?.udid === '' || failure?.udid === udid ? failure : undefined
  const failed = failureHere ? ('text' in failureHere ? failureHere.text : COPY.bootFailed) : running ? frameFailure : undefined
  // Running, but no picture yet: still starting as far as anyone can see.
  const pictured = liveOn || (running && frame !== undefined && frame.udid === udid)
  const owner = (liveOff ? device?.inputOwner : liveOwner?.udid === udid ? liveOwner?.value : undefined) ?? 'none'
  const ownerLabel = INPUT_OWNER[owner]
  const controlHere = control && control.udid === udid ? control.view : undefined
  const inputFailed = inputFailure && inputFailure.udid === udid && !inputFailure.textOnly ? inputFailure.text : undefined
  const textFailed = inputFailure && inputFailure.udid === udid && inputFailure.textOnly ? inputFailure.text : undefined
  const inputOff = controlHere && !controlHere.touch.available ? inputReason(controlHere.touch) : inputFailed
  const booting = pending === 'boot' || device?.state === 'booting' || (running && !pictured && !failed)
  const stopping = pending === 'shutdown' || device?.state === 'shutting-down'
  const runningList = activeSimulators(devices)
  const agentOnThisDevice =
    agentActivity !== undefined && (agentActivity.udid === undefined || agentActivity.udid === udid) ? agentActivity : undefined
  const agent = device?.agent === true || (running && list.agentUnnamed === true) || agentOnThisDevice !== undefined
  const agentAction = agentOnThisDevice?.action ?? device?.agentAction
  const agentText = agentAction ? agentActionLabel(agentAction) : undefined
  const recordingHere = recording !== undefined && recording.udid === udid
  const state = failed ? (
    <StatusWord tone="failed" title={failed}>
      {COPY.failed}
    </StatusWord>
  ) : booting ? (
    <StatusWord tone="running">{COPY.booting}</StatusWord>
  ) : stopping ? (
    <StatusWord tone="running">{COPY.shuttingDown}</StatusWord>
  ) : recordingHere ? (
    <StatusWord tone="running" title={COPY.recordingLimits}>
      {COPY.recording}
      {clock((now - recording.since) / 1000)}
    </StatusWord>
  ) : pictured && agent ? (
    <StatusWord tone="running" title={COPY.agentUseInfo}>
      {COPY.agentUse}
    </StatusWord>
  ) : pictured && textFailed ? (
    <StatusWord tone="warn" title={textFailed}>
      {COPY.notEntered}
    </StatusWord>
  ) : pictured && inputOff ? (
    <StatusWord tone="warn" title={COPY.hubFallback(inputOff)}>
      {COPY.inputUnavailable}
    </StatusWord>
  ) : pictured ? (
    <StatusWord
      tone="neutral"
      title={
        liveOn
          ? COPY.noTwoFingers(inputReason(controlHere?.twoFingers ?? { available: false, reason: 'single-touch' }))
          : COPY.snapshot(liveHere?.reason ? ` · ${liveHere.reason}` : '')
      }>
      {COPY.running}
    </StatusWord>
  ) : device ? (
    <StatusWord tone="neutral">{COPY.notRunning}</StatusWord>
  ) : null

  const natural =
    liveOn && liveHere?.size
      ? liveHere.size
      : frame && frame.udid === udid
        ? { width: frame.width, height: frame.height }
        : { width: 0, height: 0 }
  const layout = deviceLayout(zoom, natural, box, pixelRatio, device?.family, framed)
  const { fit, size } = layout
  const busy = pending !== undefined
  const tools = running && !annotating

  return (
    <section ref={section} className="sim-panel" aria-label={COPY.devices} tabIndex={-1} onKeyDown={onKeyDown}>
      <div className="sim-toolbar" role="toolbar" aria-label={COPY.devices}>
        <Menu
          label={COPY.choose}
          selection
          sections={[
            {
              id: 'devices',
              items: devices.map(item => ({
                id: item.udid,
                label: item.name,
                meta: item.state === 'booted' ? COPY.osRunning(item.os) : item.os,
                checked: item.udid === udid,
                onSelect: () => {
                  setChosen(item.udid)
                  setFailure(undefined)
                },
              })),
            },
            { id: 'new', items: [{ id: 'new', label: COPY.newDevice, icon: Plus, onSelect: () => setCreating(true) }] },
          ]}
          trigger={props => (
            <Button
              {...props}
              size="xs"
              variant="ghost"
              icon={device?.family === 'iPad' ? Tablet : Smartphone}
              className="sim-picker"
              title={device ? escapeHiddenCharacters(deviceLabel(device)) : undefined}>
              <span className="sim-picker-label">{device ? <VisibleText text={deviceLabel(device)} /> : COPY.choose}</span>
              {running && <span className="sim-on" aria-label={COPY.running} role="img" />}
              <Icon icon={ChevronDown} size={12} />
            </Button>
          )}
        />
        <span className="sim-state">{state}</span>
        <span className="sim-spacer" />
        {pictured && !annotating && (
          <span className="sim-zoom" role="group" aria-label={COPY.zoom}>
            <IconButton
              size="xs"
              icon={Minus}
              label={COPY.zoomOut}
              disabled={zoom === 'fit'}
              onClick={() => changeZoom(zoomOut(zoom, fit))}
            />
            <button
              type="button"
              className="sim-zoom-value"
              title={zoom === 'fit' ? COPY.actual : `${COPY.fitPanel} · ${COPY.pan}`}
              aria-label={zoom === 'fit' ? COPY.fitToActual : COPY.actualToFit(zoomLabel(zoom, fit))}
              onClick={() => changeZoom(zoom === 'fit' ? 1 : 'fit')}>
              {zoom === 'fit' ? COPY.fit : zoomLabel(zoom, fit)}
            </button>
            <IconButton size="xs" icon={Plus} label={COPY.zoomIn} disabled={zoom === 2} onClick={() => changeZoom(zoomIn(zoom, fit))} />
          </span>
        )}
        <IconButton
          size="xs"
          icon={Power}
          label={running ? COPY.shutdown : COPY.boot}
          tooltip={running && !device?.ours ? COPY.owned : running ? COPY.shutdown : COPY.boot}
          pressed={running}
          disabled={!device || busy || booting || stopping || (running && !device.ours)}
          onClick={() => void (running ? act('shutdown', 'shutdown') : act('boot', 'boot'))}
        />
      </div>
      {runningList.length > 1 && (
        <div className="sim-running-strip" role="tablist" aria-label={COPY.runningDevices}>
          {runningList.map(item => {
            const selected = item.udid === udid
            const itemAgent = item.agent === true || agentActivity?.udid === item.udid
            return (
              <button
                key={item.udid}
                type="button"
                role="tab"
                aria-selected={selected}
                className="sim-running-pill"
                onClick={() => {
                  setChosen(item.udid)
                  setFailure(undefined)
                }}>
                {itemAgent ? <Icon icon={AgentsGlyph} size={12} /> : <span className="sim-on" aria-hidden="true" />}
                <VisibleText text={item.name} />
              </button>
            )
          })}
        </div>
      )}
      {address !== undefined && (
        <form className="sim-address" onSubmit={event => void openAddress(event)}>
          <input
            ref={addressInput}
            type="text"
            aria-label={COPY.address}
            placeholder={COPY.addressHint}
            spellCheck={false}
            autoCapitalize="off"
            autoComplete="off"
            value={address}
            onChange={event => setAddress(event.target.value)}
            onKeyDown={event => {
              if (event.key === 'Escape') setAddress(undefined)
            }}
          />
        </form>
      )}
      {running && desktop && !annotating && (
        <div className="sim-input-status">
          {agentText ? (
            <span className="sim-agent-bar" data-owner={owner !== 'none' ? owner : 'agent'} role="status">
              <Spinner size={12} />
              <span className="sim-agent-bar-text">{agentText}</span>
            </span>
          ) : inputOff ? (
            <Button
              size="xs"
              variant="ghost"
              icon={RefreshCw}
              onClick={() => {
                controlRef.current = undefined
                setControl(undefined)
                if (udid) takeControl(udid, [])
              }}>
              {COPY.reconnectInput}
            </Button>
          ) : (
            (pictured || owner !== 'none') && (
              <span className="sim-input-owner" data-owner={owner} role="status" aria-label={ownerLabel.title}>
                <Icon icon={ownerLabel.icon} size={12} />
                {ownerLabel.label}
              </span>
            )
          )}
          <span className="sim-spacer" />
          {liveOff && (
            <Button
              size="xs"
              variant="ghost"
              icon={RefreshCw}
              title={liveHere?.reason ? `${COPY.retryLive} · ${liveHere.reason}` : COPY.retryLive}
              aria-label={COPY.retryLive}
              onClick={() => setLive(undefined)}>
              {COPY.preview}
            </Button>
          )}
          {pictured && layout.model && (
            <IconButton size="xs" icon={Scan} label={COPY.shell} pressed={framed} onClick={() => setFramed(value => !value)} />
          )}
        </div>
      )}
      <div
        ref={canvas}
        className="sim-canvas"
        data-running={running ? '' : undefined}
        data-agent={agent ? '' : undefined}
        data-frame-ms={frameMs}
        data-zoom={zoom === 'fit' ? 'fit' : String(zoom)}
        data-pane={pane}>
        {annotating ? (
          <DeviceAnnotate
            image={annotating}
            onCancel={closeAnnotate}
            onFailure={fail}
            onDone={file => {
              onAttach?.([file])
              closeAnnotate()
            }}
          />
        ) : running && shown && udid && device ? (
          <>
            <DeviceFrame layout={layout} orientation={liveHere?.orientation}>
              {!liveOff ? (
                <DeviceScreen
                  key={udid}
                  udid={udid}
                  name={device.name}
                  size={size}
                  onState={(nextState, detail) => {
                    // A slow control handshake can outlive the display used to locate the first touch.
                    if (nextState === 'connecting' && takingRef.current?.udid === udid) {
                      takingRef.current.waiting = takingRef.current.waiting.filter(event => event.type !== 'touch')
                    }
                    setLive({ udid, state: nextState, ...detail })
                    if (nextState === 'live') setSettledUdid(udid)
                    // The picture ended (the device stopped elsewhere, perhaps): the list says so now, not at its next read.
                    if (nextState === 'unavailable') refresh()
                  }}
                  onOwner={value => setLiveOwner(value ? { udid, value } : undefined)}
                  onInput={desktop ? sendInput : undefined}
                  agentGesture={
                    agentOnThisDevice?.gesture ? { nonce: agentOnThisDevice.nonce, gesture: agentOnThisDevice.gesture } : undefined
                  }
                />
              ) : frame?.udid === udid ? (
                <img className="sim-screen" src={frame.url} alt={COPY.screenOf(device.name)} draggable={false} />
              ) : null}
            </DeviceFrame>
            {!pictured && (
              <span className="sim-loading">{failed ? <span className="sim-quiet">{failed}</span> : <Spinner size={14} />}</span>
            )}
          </>
        ) : running ? null : (
          <ul className="sim-list" aria-label={COPY.devices}>
            {devices.length === 0 && <li className="sim-quiet">{COPY.noSimulator}</li>}
            {devices.map(item => {
              const selected = item.udid === udid
              return (
                <li key={item.udid} data-selected={selected ? '' : undefined}>
                  <button type="button" className="sim-row" aria-pressed={selected} onClick={() => setChosen(item.udid)}>
                    <Icon icon={item.family === 'iPad' ? Tablet : Smartphone} size={14} />
                    <span className="sim-row-name">
                      <VisibleText text={item.name} />
                    </span>
                    <span className="sim-row-os">{item.os}</span>
                    {item.state === 'booted' && <span className="sim-on" aria-label={COPY.running} role="img" />}
                  </button>
                  <span className="sim-row-action" aria-hidden={!selected}>
                    {selected && item.state === 'shutdown' && (
                      <Button size="xs" variant="ghost" disabled={busy} onClick={() => void act('boot', 'boot')}>
                        {pending === 'boot' ? <Spinner size={12} /> : COPY.boot}
                      </Button>
                    )}
                  </span>
                </li>
              )
            })}
          </ul>
        )}
      </div>
      {pane === 'apps' && shown && udid && running && (
        <DeviceApps
          apps={apps}
          busy={appBusy}
          onLaunch={app => void appAction(app, 'launch', { bundleId: app.bundleId })}
          onTerminate={app => void appAction(app, 'terminate', { bundleId: app.bundleId })}
          onPrivacy={(app, action, service) => void privacy(app, action, service)}
          onReload={() => setAppRevision(value => value + 1)}
          onClose={() => setPane(undefined)}
        />
      )}
      {pane === 'logs' && shown && udid && running && (
        <DeviceLogs key={udid} udid={udid} apps={apps ?? []} onClose={() => setPane(undefined)} />
      )}
      <div className="sim-foot" role="toolbar" aria-label={COPY.tools}>
        <IconButton
          size="xs"
          icon={House}
          label={COPY.home}
          tooltip={controlHere && !controlHere.buttons.available ? inputReason(controlHere.buttons) : COPY.home}
          disabled={!tools || !desktop || (controlHere !== undefined && !controlHere.buttons.available)}
          onClick={() => sendInput({ type: 'button', button: 'home' })}
        />
        <IconButton
          size="xs"
          icon={Lock}
          label={COPY.lock}
          tooltip={controlHere && !controlHere.buttons.available ? inputReason(controlHere.buttons) : COPY.lockKey}
          disabled={!tools || !desktop || (controlHere !== undefined && !controlHere.buttons.available)}
          onClick={() => sendInput({ type: 'button', button: 'lock' })}
        />
        <IconButton
          size="xs"
          icon={Keyboard}
          label={COPY.keyboard}
          tooltip={
            controlHere && !controlHere.keys.available
              ? inputReason(controlHere.keys)
              : controlHere && !controlHere.text.available
                ? COPY.keys(inputReason(controlHere.text))
                : COPY.keyboardInfo
          }
          pressed={keysOn}
          disabled={!tools || !desktop || (controlHere !== undefined && !controlHere.keys.available)}
          onClick={() => {
            setKeysOn(value => !value)
            section.current?.querySelector<HTMLElement>('canvas.sim-live')?.focus()
          }}
        />
        <span className="sim-foot-gap" />
        {abilities.rotate
          && (['left', 'right'] as const).map(direction => (
            <IconButton
              key={direction}
              size="xs"
              icon={direction === 'left' ? RotateCcw : RotateCw}
              label={direction === 'left' ? COPY.rotateLeft : COPY.rotateRight}
              tooltip={rotatable ? (direction === 'left' ? COPY.left90 : COPY.right90) : COPY.cannotRotate}
              shortcut={desktop && rotatable ? (direction === 'left' ? '⌘←' : '⌘→') : undefined}
              disabled={!tools || !rotatable || busy}
              busy={pending === 'rotate'}
              onClick={() => void rotate(direction)}
            />
          ))}
        <IconButton
          size="xs"
          icon={Camera}
          label={COPY.screenshot}
          tooltip={onAttach ? COPY.screenshotDraft : COPY.screenshotDownload}
          shortcut={desktop ? '⌘S' : undefined}
          disabled={!tools || busy}
          busy={pending === 'shot'}
          onClick={() => void screenshot()}
        />
        {abilities.record && (
          <IconButton
            size="xs"
            icon={recordingHere ? Square : Video}
            label={recordingHere ? COPY.stopRecording : COPY.record}
            tooltip={recordingHere ? COPY.saveRecording : COPY.recordInfo}
            shortcut={desktop ? '⇧⌘R' : undefined}
            pressed={recordingHere}
            className={recordingHere ? 'sim-recording' : undefined}
            disabled={(!tools && !recordingHere) || busy || (recording !== undefined && !recordingHere)}
            busy={pending === 'record'}
            onClick={() => void record()}
          />
        )}
        <IconButton
          size="xs"
          icon={PenLine}
          label={COPY.annotate}
          tooltip={onAttach ? COPY.annotateDraft : COPY.noAttachment}
          disabled={!tools || busy || !onAttach}
          busy={pending === 'annotate'}
          onClick={() => void annotate()}
        />
        <span className="sim-foot-gap" />
        <IconButton
          size="xs"
          icon={LayoutGrid}
          label="App"
          tooltip={COPY.appActions}
          pressed={pane === 'apps'}
          disabled={!tools}
          onClick={() => setPane(value => (value === 'apps' ? undefined : 'apps'))}
        />
        {abilities.logs && (
          <IconButton
            size="xs"
            icon={ScrollText}
            label={COPY.logs}
            tooltip={COPY.logsInfo}
            pressed={pane === 'logs'}
            disabled={!tools}
            onClick={() => setPane(value => (value === 'logs' ? undefined : 'logs'))}
          />
        )}
        <IconButton
          size="xs"
          icon={Link}
          label={COPY.openAddress}
          tooltip={COPY.openAddressInfo}
          pressed={address !== undefined}
          disabled={!tools}
          onClick={() => setAddress(value => (value === undefined ? '' : undefined))}
        />
        <IconButton
          size="xs"
          icon={appearance === 'dark' ? Moon : Sun}
          label={appearance === 'dark' ? COPY.dark : COPY.light}
          tooltip={COPY.changeAppearance}
          pressed={appearance === 'dark'}
          disabled={!tools || busy}
          onClick={async () => {
            const next = appearance === 'dark' ? 'light' : 'dark'
            if (await act('appearance', 'appearance', { appearance: next })) setAppearance(next)
          }}
        />
        <IconButton
          size="xs"
          icon={AppWindow}
          label={COPY.openHub}
          tooltip={COPY.hubInfo}
          disabled={!device || busy}
          onClick={() => void act('hub', 'device-hub')}
        />
      </div>
      <NewDeviceDialog
        open={creating}
        onClose={() => setCreating(false)}
        onCreated={created => {
          setCreating(false)
          setChosen(created)
          refresh()
        }}
      />
    </section>
  )
}
