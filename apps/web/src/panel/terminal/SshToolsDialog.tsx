import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import type { Terminal as Xterm } from '@xterm/xterm'
import type { FitAddon as XtermFitAddon } from '@xterm/addon-fit'
import {
  AlertGlyph,
  Button,
  CloseGlyph,
  CopyButton,
  CopyGlyph,
  FolderGlyph,
  GlobeGlyph,
  Icon,
  IconButton,
  InlineNotice,
  Loading,
  Menu,
  MoreGlyph,
  PanelTabs,
  PlusGlyph,
  ResizeHandle,
  SearchGlyph,
  Spinner,
  TerminalGlyph,
  Tooltip,
  isLayoutMoving,
  motionAllowed,
  watchLayoutMoving,
  watchMotion,
  writeClipboard,
  type MenuItem,
  type PanelTab,
  type ResizePhase,
} from '@latch-code/ui'
import { ChevronDown, ExternalLink, MessageSquarePlus, Network, RotateCcw, SquareActivity, Unplug } from 'lucide-react'
import { ConfirmDialog } from '../../components/overlays.tsx'
import { VisibleText } from '../../components/VisibleText.tsx'
import type { ComputerView, SshPort, SshTools } from '../../core/shell.ts'
import { defineCopy, formatNumber, useLocale } from '../../core/i18n.ts'
import { TerminalFind } from './TerminalFind.tsx'
import { findTerminalLine, type TerminalMatch } from './find.ts'
import { draftText, keyLeavesTerminal } from './model.ts'
import type { PeerTerminalTab, SshTerminalTargetOption } from './TerminalPanel.tsx'
import {
  RESIZE_SETTLE_MS,
  TERMINAL_LINE_HEIGHT,
  createSshIoController,
  extractScreenText,
  loadXterm,
  measuredTerminalSize,
} from './runtime.ts'
import { terminalTheme, watchTerminalTheme } from './theme.ts'

const MAX_TABS_PER_HOST = 4
const DOCK_MIN_HEIGHT = 180
const DOCK_MAX_RATIO = 0.72

const COPY = defineCopy(
  {
    title: (name: string) => `SSH · ${name}`,
    terminal: 'SSH 终端',
    tab: (index: number) => `终端 ${formatNumber(index)}`,
    hostTab: (name: string, index: number, total: number) => (total > 1 ? `${name} · ${formatNumber(index)}` : `SSH · ${name}`),
    newTab: '新建终端标签',
    tabLimit: (limit: number) => `每台电脑最多 ${formatNumber(limit)} 个 SSH 终端标签`,
    closeTab: (name: string) => `关闭 ${name}`,
    start: '打开终端',
    restart: '重新打开',
    location: '工作目录',
    switchFolder: '切换工作目录',
    home: '用户主目录',
    homeShort: '~',
    running: '运行中',
    hint: '以远端账户运行的 SSH 登录 shell，不是沙箱。收起面板后继续运行，关闭终端会中断前台命令。',
    missing: '原项目已移除。请选择其他目录。',
    ports: '端口转发',
    portsCount: (count: number) => `端口 · ${formatNumber(count)}`,
    port: '远端端口，如 5173',
    forward: '转发',
    forwardQuick: (port: number) => `转发 :${port}`,
    open: '在浏览器中打开',
    openForwarded: (remotePort: number, localPort: number) => `远端 :${remotePort} → 127.0.0.1:${localPort}`,
    copy: '复制本机地址',
    copySsh: '复制 SSH 命令',
    remove: '停止转发',
    closePorts: '收起端口转发',
    exit: '终端已退出',
    portsHint: '远端的 127.0.0.1 端口经 ControlMaster 原生复用映射到本机。离线、移除电脑或退出应用后自动关闭。',
    failed: '无法建立 SSH 连接。请在电脑设置中重新登录。',
    lost: '连接已中断。请检查远端状态后重新打开。',
    offlineShort: '连接已断开',
    invalid: '输入 1 到 65535 之间的端口号。',
    protected: '不能转发这台电脑的 Latch 服务端口。',
    busy: '正在连接，请稍后再试。',
    existing: '此端口已转发。',
    portFailure: '未能操作该端口。请检查 SSH 连接后重试。',
    sessionLimit: '同时打开的 SSH 终端已到上限（8 个）。关掉一个再开。',
    portLimit: '同时转发的端口已到上限（8 个）。停掉一个再加。',
    portStopFailed: '未能确认停止该端口转发，请重试。',
    stopping: '正在停止…',
    interrupted: '输入未送达。请查看终端后重试。',
    end: '结束 SSH 终端？',
    consequence: '关闭终端会中断正在执行的前台命令。已开启的端口转发会保留。',
    confirm: '结束终端',
    close: '关闭',
    hide: '收起',
    connecting: '正在连接…',
    resize: '调整终端高度',
    find: '查找终端输出',
    attach: '加入对话',
    errorToDraft: '把最近报错加入草稿',
    errorLabel: (name: string) => `${name} · 最近报错`,
    selected: '把选中的输出加入草稿',
    recent: '把最近的输出加入草稿',
    noOutput: '没有可以加入的输出',
    noDiagnostic: '最近的输出里没有报错',
    possibleSecret: '加入的内容可能含密钥，发送前检查草稿',
    newLocalTerminal: '新建本机终端',
    more: '更多终端操作',
  },
  {
    title: (name: string) => `SSH · ${name}`,
    terminal: 'SSH terminal',
    tab: (index: number) => `Terminal ${formatNumber(index)}`,
    hostTab: (name: string, index: number, total: number) => (total > 1 ? `${name} · ${formatNumber(index)}` : `SSH · ${name}`),
    newTab: 'New terminal tab',
    tabLimit: (limit: number) => `Up to ${formatNumber(limit)} SSH terminal tabs per computer`,
    closeTab: (name: string) => `Close ${name}`,
    start: 'Open terminal',
    restart: 'Reopen',
    location: 'Working folder',
    switchFolder: 'Switch working folder',
    home: 'Home directory',
    homeShort: '~',
    running: 'Running',
    hint: 'An SSH login shell running under your remote account, with no sandbox. Commands continue when minimized; closing ends foreground commands.',
    missing: 'The original project was removed. Choose another directory.',
    ports: 'Port forwarding',
    portsCount: (count: number) => `Ports · ${formatNumber(count)}`,
    port: 'Remote port, e.g. 5173',
    forward: 'Forward',
    forwardQuick: (port: number) => `Forward :${port}`,
    open: 'Open in browser',
    openForwarded: (remotePort: number, localPort: number) => `Remote :${remotePort} → 127.0.0.1:${localPort}`,
    copy: 'Copy local URL',
    copySsh: 'Copy SSH command',
    remove: 'Stop forwarding',
    closePorts: 'Close port forwarding',
    exit: 'Terminal exited',
    portsHint:
      'Forwards remote loopback ports natively over the SSH ControlMaster to this Mac until you disconnect, remove the computer, or quit Latch.',
    failed: 'Could not establish SSH. Sign in again in Computers.',
    lost: 'Connection interrupted. Check the remote computer before reopening.',
    offlineShort: 'Offline',
    invalid: 'Enter a port from 1 to 65535.',
    protected: 'The Latch service port cannot be forwarded.',
    busy: 'Connecting. Try again shortly.',
    existing: 'This port is already forwarded.',
    portFailure: 'Could not change this port. Check the SSH connection and retry.',
    sessionLimit: 'The limit of 8 open SSH terminals is reached. Close one to open another.',
    portLimit: 'The limit of 8 forwarded ports is reached. Stop one to add another.',
    portStopFailed: 'Could not confirm stopping this port forward. Try again.',
    stopping: 'Stopping…',
    interrupted: 'Input was not delivered. Check the terminal before retrying.',
    end: 'End SSH terminal?',
    consequence: 'Closing interrupts the foreground command. Active port forwards will remain available.',
    confirm: 'End terminal',
    close: 'Close',
    hide: 'Minimize',
    connecting: 'Connecting…',
    resize: 'Resize terminal height',
    find: 'Find terminal output',
    attach: 'Add to chat',
    errorToDraft: 'Add latest error to draft',
    errorLabel: (name: string) => `${name} · Latest error`,
    selected: 'Add selected output to the draft',
    recent: 'Add recent output to the draft',
    noOutput: 'No output to add',
    noDiagnostic: 'No error in recent output',
    possibleSecret: 'The added content may contain secret keys. Check the draft before sending.',
    newLocalTerminal: 'New local terminal',
    more: 'More terminal actions',
  },
)

export interface SshDockPlacement {
  left: number
  right?: number
  bottom: number
  height: number
  maxHeight?: number
  onResizeHeight: (height: number, phase?: ResizePhase) => void
  onDragStart?: () => void
  onResetHeight?: () => void
}

type TabStatus = 'idle' | 'starting' | 'running' | 'ended'

interface SshTabRecord {
  key: string
  number: number
  initialWorkspace: string
  autoStart?: boolean
}

interface SshTabHandle {
  start(nextWorkspace?: string, autoInitiated?: boolean): Promise<void>
  requestEnd(): void
  closeNow(): Promise<void>
  focus(): void
  find(query: string, previous: number | undefined, direction: 1 | -1): TerminalMatch | undefined
  extract(selection: string, errorOnly?: boolean): ReturnType<typeof extractScreenText> | undefined
  getWorkspace(): string
  setWorkspace(next: string): void
}

function SshTerminalTabPane({
  paneId,
  tabLabel,
  computer,
  api,
  initialWorkspace,
  autoStart = false,
  autoStartNonce,
  requestedProject,
  visible,
  open,
  onCompose,
  onToggleFind,
  onTogglePorts,
  onDetectedPort,
  onStatusChange,
  onWorkspaceChange,
  onSelectionChange,
  onProblem,
  onNotice,
  onHandle,
  onRemoveTab,
  canRemoveTab,
}: {
  paneId: string
  tabLabel: string
  computer: ComputerView
  api: SshTools
  initialWorkspace: string
  autoStart?: boolean | undefined
  autoStartNonce?: number | undefined
  requestedProject?: string | undefined
  visible: boolean
  open: boolean
  onCompose?: ((text: string) => void) | undefined
  onToggleFind: () => void
  onTogglePorts: () => void
  onDetectedPort: (port: number) => void
  onStatusChange: (status: TabStatus) => void
  onWorkspaceChange: (workspace: string) => void
  onSelectionChange: (text: string) => void
  onProblem: (problem: string) => void
  onNotice: (notice: { tone: 'warn' | 'error'; text: string } | undefined) => void
  onHandle: (handle: SshTabHandle | null) => void
  onRemoveTab: () => void
  canRemoveTab: boolean
}) {
  const { hostId } = computer
  const [workspace, setWorkspaceState] = useState(initialWorkspace)
  const [status, setStatus] = useState<TabStatus>('idle')
  const [ready, setReady] = useState(false)
  const [confirm, setConfirm] = useState<'end' | 'remove' | null>(null)
  const [selection, setSelection] = useState('')
  const instance = useRef<string | null>(null)
  const containerRef = useRef<HTMLDivElement>(null)
  const element = useRef<HTMLDivElement>(null)
  const terminal = useRef<Xterm | null>(null)
  const fitAddon = useRef<XtermFitAddon | null>(null)
  const resizeTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const lastSentSize = useRef<{ id: string; cols: number; rows: number } | null>(null)
  const visibleRef = useRef(visible && open)
  visibleRef.current = visible && open
  const statusRef = useRef(status)
  statusRef.current = status
  const workspaceRef = useRef(workspace)
  workspaceRef.current = workspace
  const active = status === 'running' || status === 'starting'
  const online = computer.state === 'online' && computer.sshAllowed
  const missing = Boolean(workspace && !computer.projects?.some(item => item.id === workspace))

  const callbacksRef = useRef({
    api,
    onDetectedPort,
    onStatusChange,
    onWorkspaceChange,
    onSelectionChange,
    onProblem,
  })
  callbacksRef.current = {
    api,
    onDetectedPort,
    onStatusChange,
    onWorkspaceChange,
    onSelectionChange,
    onProblem,
  }

  const setWorkspace = useCallback((next: string) => {
    workspaceRef.current = next
    setWorkspaceState(next)
    callbacksRef.current.onWorkspaceChange(next)
  }, [])

  useEffect(() => {
    callbacksRef.current.onWorkspaceChange(workspace)
    // eslint-disable-next-line react-hooks/exhaustive-deps -- Report initial workspace once on mount.
  }, [])

  useEffect(() => {
    callbacksRef.current.onStatusChange(status)
  }, [status])

  // Sync updated project selection when reopened from a different remote project while idle.
  useEffect(() => {
    if (status === 'idle' && requestedProject !== undefined && requestedProject !== workspaceRef.current) {
      setWorkspace(requestedProject)
    }
  }, [requestedProject, status, setWorkspace])

  const ioRef = useRef<ReturnType<typeof createSshIoController> | null>(null)
  if (!ioRef.current) {
    ioRef.current = createSshIoController({
      transport: {
        input: (id, bytes) => callbacksRef.current.api.input(id, bytes),
        ack: (id, seq) => callbacksRef.current.api.ack(id, seq),
      },
      onInputFailed: () => callbacksRef.current.onProblem(COPY.interrupted),
      onDetectedPort: port => callbacksRef.current.onDetectedPort(port),
    })
  }

  const syncRemoteSize = useCallback((immediate = false) => {
    const screen = terminal.current
    const host = element.current
    if (!screen || !host || !visibleRef.current || host.clientWidth === 0 || host.clientHeight === 0) return
    // If xterm opened while an ancestor was hidden (`display: none`), `.xterm-screen` measured 0x0 and `fit()` alone
    // is a no-op when pre-computed (cols, rows) already match; nudge once so xterm re-measures character cells.
    const xtermScreen = host.querySelector<HTMLElement>('.xterm-screen')
    if (xtermScreen && xtermScreen.clientWidth === 0) {
      screen.resize(screen.cols > 20 ? screen.cols - 1 : screen.cols + 1, screen.rows)
    }
    fitAddon.current?.fit()
    screen.refresh(0, Math.max(0, screen.rows - 1))
    const id = instance.current
    if (!id || statusRef.current !== 'running') return
    const push = () => {
      if (instance.current !== id) return
      const prev = lastSentSize.current
      if (prev && prev.id === id && prev.cols === screen.cols && prev.rows === screen.rows) return
      lastSentSize.current = { id, cols: screen.cols, rows: screen.rows }
      void callbacksRef.current.api.size(id, screen.cols, screen.rows)
    }
    clearTimeout(resizeTimer.current)
    if (immediate) push()
    else resizeTimer.current = setTimeout(push, RESIZE_SETTLE_MS)
  }, [])

  useEffect(() => {
    const io = ioRef.current!
    const stop = callbacksRef.current.api.subscribe(event => {
      if (event.hostId !== hostId || event.type === 'show' || event.id !== instance.current) return
      if (event.type === 'output') {
        io.handleOutput(event.id, event.bytes, event.sequence)
      } else {
        io.flushAck()
        io.setSession(null)
        instance.current = null
        lastSentSize.current = null
        if (terminal.current) terminal.current.options.disableStdin = true
        setStatus('ended')
        setConfirm(null)
        if (event.code !== 0) callbacksRef.current.onProblem(COPY.lost)
      }
    })
    return () => {
      stop()
      clearTimeout(resizeTimer.current)
      const id = instance.current
      instance.current = null
      io.dispose()
      if (id) void callbacksRef.current.api.close(id)
    }
  }, [hostId])

  useEffect(() => {
    let disposed = false
    const cleanup: Array<() => void> = []
    const io = ioRef.current!
    void loadXterm()
      .then(([{ Terminal }, { FitAddon }]) => {
        if (disposed || !element.current) return
        const host = element.current
        const { fontFamily, fontSize, ...theme } = terminalTheme(host)
        const initialSize = measuredTerminalSize(host)
        const screen = new Terminal({
          fontFamily,
          fontSize,
          theme,
          cols: initialSize.cols,
          rows: initialSize.rows,
          scrollback: 5000,
          lineHeight: TERMINAL_LINE_HEIGHT,
          minimumContrastRatio: 4.5,
          cursorBlink: motionAllowed() && statusRef.current === 'running',
          cursorInactiveStyle: statusRef.current === 'running' ? 'outline' : 'none',
          rightClickSelectsWord: true,
          allowProposedApi: false,
          disableStdin: statusRef.current !== 'running',
        })
        const fit = new FitAddon()
        screen.loadAddon(fit)
        screen.open(host)
        screen.attachCustomKeyEventHandler(event => event.key !== 'Escape' || instance.current !== null)
        terminal.current = screen
        fitAddon.current = fit
        io.attachScreen(screen)
        const typed = screen.onData(input => io.sendText(input))
        const binary = screen.onBinary(input => io.sendBytes(Uint8Array.from(input, c => c.charCodeAt(0) & 255)))
        const selected = screen.onSelectionChange(() => {
          const text = screen.getSelection()
          setSelection(text)
          callbacksRef.current.onSelectionChange(text)
        })
        let deferredLayout = false
        let settleFrame = 0
        const observer = new ResizeObserver(() => {
          if (isLayoutMoving()) {
            deferredLayout = true
            return
          }
          syncRemoteSize()
        })
        const unwatchLayout = watchLayoutMoving(() => {
          if (!isLayoutMoving() && deferredLayout) {
            deferredLayout = false
            if (!settleFrame) {
              settleFrame = requestAnimationFrame(() => {
                settleFrame = 0
                syncRemoteSize()
              })
            }
          }
        })
        observer.observe(host)
        const unwatchTheme = watchTerminalTheme(host, screen, () => syncRemoteSize())
        const unwatchMotion = watchMotion(() => {
          screen.options.cursorBlink = !!instance.current && visibleRef.current && motionAllowed()
        })
        const keepKeys = (event: KeyboardEvent) => {
          if (instance.current && !keyLeavesTerminal(event)) event.stopPropagation()
        }
        host.addEventListener('keydown', keepKeys)
        cleanup.push(() => {
          if (settleFrame) cancelAnimationFrame(settleFrame)
          io.attachScreen(null)
          host.removeEventListener('keydown', keepKeys)
          unwatchLayout()
          unwatchTheme()
          unwatchMotion()
          observer.disconnect()
          selected.dispose()
          binary.dispose()
          typed.dispose()
          screen.dispose()
          terminal.current = null
          fitAddon.current = null
        })
        setReady(true)
      })
      .catch(() => {
        if (!disposed) callbacksRef.current.onProblem(COPY.failed)
      })
    return () => {
      disposed = true
      for (const dispose of cleanup) dispose()
    }
  }, [hostId, syncRemoteSize])

  const start = useCallback(
    async (overrideWorkspace?: string, autoInitiated = false) => {
      const screen = terminal.current
      const currentWorkspace = overrideWorkspace ?? workspaceRef.current
      const isMissing = Boolean(currentWorkspace && !computer.projects?.some(item => item.id === currentWorkspace))
      if (!screen || instance.current || !online || isMissing) return
      if (overrideWorkspace !== undefined && overrideWorkspace !== workspaceRef.current) {
        setWorkspace(overrideWorkspace)
      }
      const id = crypto.randomUUID()
      instance.current = id
      lastSentSize.current = null
      ioRef.current?.setSession(id)
      setStatus('starting')
      onProblem('')
      screen.reset()
      // Pre-fit to exact visible geometry before opening the remote PTY so prompts never wrap at 80x24.
      await new Promise<void>(resolve =>
        requestAnimationFrame(() => {
          const host = element.current
          if (host && host.clientWidth > 0 && host.clientHeight > 0) {
            fitAddon.current?.fit()
          } else if (containerRef.current && containerRef.current.clientWidth > 0 && containerRef.current.clientHeight > 0) {
            const box = measuredTerminalSize(containerRef.current)
            if (screen.cols !== box.cols || screen.rows !== box.rows) screen.resize(box.cols, box.rows)
          }
          resolve()
        }),
      )
      if (instance.current !== id) return
      const initialCols = screen.cols
      const initialRows = screen.rows
      const result = await api.start(id, hostId, currentWorkspace || undefined, initialCols, initialRows).catch(() => undefined)
      if (instance.current !== id) {
        if (result?.ok) void api.close(id)
        return
      }
      if (!result?.ok) {
        instance.current = null
        ioRef.current?.setSession(null)
        setStatus('idle')
        // When opened by a shortcut or remote-window signal without a consumable main-window press, wait quietly for click/Enter.
        if (autoInitiated && result?.error === 'gesture-required') return
        onProblem(result?.error === 'ssh-session-limit' ? COPY.sessionLimit : COPY.failed)
        return
      }
      lastSentSize.current = { id, cols: initialCols, rows: initialRows }
      setStatus('running')
      screen.options.disableStdin = false
      syncRemoteSize(true)
      if (visibleRef.current) screen.focus()
    },
    [api, computer.projects, hostId, onProblem, online, setWorkspace, syncRemoteSize],
  )

  const autoStartedInitial = useRef(false)
  useEffect(() => {
    if (!autoStart || autoStartedInitial.current || !ready || !open || !visible) return
    autoStartedInitial.current = true
    if (statusRef.current === 'idle') void start(undefined, true)
  }, [autoStart, open, ready, start, visible])

  const lastAutoNonce = useRef(0)
  useEffect(() => {
    if (!autoStartNonce || autoStartNonce === lastAutoNonce.current) return
    if (!ready || !open || !visible) return
    lastAutoNonce.current = autoStartNonce
    if (statusRef.current === 'idle') void start(undefined, true)
  }, [autoStartNonce, open, ready, start, visible])

  useEffect(() => {
    const screen = terminal.current
    if (!screen) return
    screen.options.cursorBlink = open && visible && status === 'running' && motionAllowed()
    screen.options.cursorInactiveStyle = status === 'running' ? 'outline' : 'none'
    if (open && visible) {
      requestAnimationFrame(() => {
        syncRemoteSize()
        if (statusRef.current === 'running') screen.focus()
      })
    }
  }, [open, visible, status, syncRemoteSize])

  useLayoutEffect(() => {
    onHandle({
      start: (nextWorkspace, autoInitiated) => start(nextWorkspace, autoInitiated),
      requestEnd: () => {
        if (instance.current) setConfirm('end')
      },
      closeNow: async () => {
        const id = instance.current
        if (id) await api.close(id)
      },
      focus: () => terminal.current?.focus(),
      find: (query, previous, direction) => (terminal.current ? findTerminalLine(terminal.current, query, previous, direction) : undefined),
      extract: (currentSelection, errorOnly = false) =>
        terminal.current ? extractScreenText(terminal.current, currentSelection, undefined, errorOnly) : undefined,
      getWorkspace: () => workspaceRef.current,
      setWorkspace,
    })
    return () => onHandle(null)
  }, [api, onHandle, setWorkspace, start])

  const attachToChat = (errorOnly = false) => {
    if (!onCompose || !terminal.current) return
    const extract = extractScreenText(terminal.current, selection, undefined, errorOnly)
    if (!extract.text.trim()) {
      onNotice({ tone: 'warn', text: errorOnly ? COPY.noDiagnostic : COPY.noOutput })
      return
    }
    const baseLabel = `SSH · ${computer.name} · ${tabLabel}`
    onCompose(`${draftText(errorOnly ? COPY.errorLabel(baseLabel) : baseLabel, extract)}\n`)
    if (extract.mayContainSecret) onNotice({ tone: 'warn', text: COPY.possibleSecret })
  }

  const folderItems: MenuItem[] = [
    {
      id: 'home',
      label: COPY.home,
      icon: FolderGlyph,
      checked: workspace === '',
      onSelect: () => setWorkspace(''),
    },
    ...(computer.projects ?? []).map(item => ({
      id: `proj-${item.id}`,
      label: item.name,
      icon: FolderGlyph,
      checked: workspace === item.id,
      onSelect: () => setWorkspace(item.id),
    })),
  ]

  const selectedFolderLabel = missing
    ? COPY.missing
    : workspace
      ? (computer.projects?.find(item => item.id === workspace)?.name ?? workspace)
      : COPY.home

  return (
    <div id={paneId} ref={containerRef} className="terminal-pane ssh-dock-pane" hidden={!visible} data-status={status}>
      <div className="terminal-screen" ref={element} data-status={status} />
      {status === 'starting' && (
        <div className="terminal-empty">
          <Loading label={COPY.connecting} />
        </div>
      )}
      {status === 'idle' && (
        <div className="terminal-empty">
          <div className="ssh-launch-row">
            {(computer.projects?.length ?? 0) > 0 || missing ? (
              <Menu
                label={COPY.location}
                sections={[{ id: 'folders', items: folderItems }]}
                trigger={props => (
                  <Button {...props} size="sm" variant="secondary" icon={FolderGlyph}>
                    <VisibleText text={selectedFolderLabel} />
                  </Button>
                )}
              />
            ) : (
              <span className="ssh-launch-folder">
                <Icon icon={FolderGlyph} size={14} />
                <span>{COPY.home}</span>
              </span>
            )}
            <Button size="sm" variant="primary" icon={TerminalGlyph} disabled={!online || !ready || missing} onClick={() => void start()}>
              {COPY.start}
            </Button>
          </div>
        </div>
      )}
      {visible && (status === 'running' || status === 'ended') && (
        <Menu
          label={tabLabel}
          context={() => document.getElementById(paneId)}
          sections={[
            {
              id: 'output',
              items: [
                ...(selection ? [{ id: 'copy', label: COPY.copy, icon: CopyGlyph, onSelect: () => void writeClipboard(selection) }] : []),
                ...(onCompose
                  ? [
                      { id: 'attach', label: COPY.attach, icon: MessageSquarePlus, onSelect: () => attachToChat(false) },
                      { id: 'quote-error', label: COPY.errorToDraft, icon: AlertGlyph, onSelect: () => attachToChat(true) },
                    ]
                  : []),
                { id: 'find', label: COPY.find, icon: SearchGlyph, onSelect: onToggleFind },
                { id: 'ports', label: COPY.ports, icon: Network, onSelect: onTogglePorts },
              ],
            },
            {
              id: 'lifecycle',
              items: [
                ...(status === 'ended'
                  ? [{ id: 'reopen', label: COPY.restart, icon: RotateCcw, onSelect: () => void start() }]
                  : [
                      {
                        id: 'end',
                        label: COPY.confirm,
                        icon: CloseGlyph,
                        danger: true,
                        onSelect: () => setConfirm(canRemoveTab ? 'remove' : 'end'),
                      },
                    ]),
              ],
            },
          ]}
        />
      )}
      {confirm && (
        <ConfirmDialog
          danger
          title={COPY.end}
          message={COPY.consequence}
          confirmLabel={COPY.confirm}
          onClose={() => setConfirm(null)}
          onConfirm={async () => {
            const mode = confirm
            const id = instance.current
            if (id) await api.close(id)
            setConfirm(null)
            if (mode === 'remove') onRemoveTab()
          }}
        />
      )}
    </div>
  )
}

const FOCUSABLE_SELECTOR =
  'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])'

function visibleFocusables(root: HTMLElement): HTMLElement[] {
  return [...root.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)].filter(el => {
    if (el.getAttribute('tabindex') === '-1') return false
    if (el.hasAttribute('hidden') || el.hasAttribute('inert')) return false
    const hiddenAncestor = el.closest('[hidden], [inert]')
    if (hiddenAncestor && root.contains(hiddenAncestor)) return false
    return true
  })
}

function isNativeModalOpen(dialog: Element): boolean {
  try {
    return dialog.matches(':modal')
  } catch {
    return false
  }
}

function hasActiveModalLayer(root: HTMLElement | null, target?: EventTarget | null): boolean {
  if (target instanceof Element && target.closest('dialog[open]')) return true
  if (root?.querySelector('dialog[open]')) return true
  return Array.from(document.querySelectorAll('dialog[open]')).some(isNativeModalOpen)
}

export function SshToolsDialog({
  computer,
  project,
  api,
  onClose,
  open,
  dock,
  autoStartNonce,
  peerTabs,
  sshTargets,
  onOpenLocalTerminal,
  onCompose,
  onOpenService,
  onTabsChange,
  activateTabKey,
  closeTabKey,
}: {
  computer: ComputerView
  project?: string | undefined
  api: SshTools
  onClose: (keep: boolean) => void
  open: boolean
  dock?: SshDockPlacement | undefined
  autoStartNonce?: number | undefined
  peerTabs?: readonly PeerTerminalTab[] | undefined
  sshTargets?: readonly SshTerminalTargetOption[] | undefined
  onOpenLocalTerminal?: (() => void) | undefined
  onCompose?: ((text: string) => void) | undefined
  onOpenService?: ((origin: string) => void) | undefined
  onTabsChange?: ((hostId: string, tabs: ReadonlyArray<{ key: string; label: string; busy: boolean }>) => void) | undefined
  activateTabKey?: { key: string; nonce: number } | undefined
  closeTabKey?: { key: string; nonce: number } | undefined
}) {
  useLocale()
  const regionId = useId()
  const { hostId } = computer
  const nextTabNumber = useRef(2)
  const [tabs, setTabs] = useState<SshTabRecord[]>(() => [{ key: 'tab-1', number: 1, initialWorkspace: project ?? '' }])
  const [statuses, setStatuses] = useState<Record<string, TabStatus>>({})
  const [workspaces, setWorkspaces] = useState<Record<string, string>>(() => ({ 'tab-1': project ?? '' }))
  const [selections, setSelections] = useState<Record<string, string>>({})
  const [activeTabKey, setActiveTabKey] = useState<string>('tab-1')
  const tabsRef = useRef(tabs)
  tabsRef.current = tabs
  const activeTabKeyRef = useRef(activeTabKey)
  activeTabKeyRef.current = activeTabKey
  const [portsOpen, setPortsOpen] = useState(false)
  const [findOpen, setFindOpen] = useState(false)
  const [ports, setPorts] = useState<SshPort[]>([])
  const [detectedPorts, setDetectedPorts] = useState<number[]>([])
  const [port, setPort] = useState('')
  const [problem, setProblem] = useState('')
  const [notice, setNotice] = useState<{ tone: 'warn' | 'error'; text: string } | undefined>()
  const [portProblem, setPortProblem] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [stoppingPort, setStoppingPort] = useState<number | null>(null)
  const [confirmCloseKey, setConfirmCloseKey] = useState<string | null>(null)
  const handles = useRef(new Map<string, SshTabHandle>())
  const portInputRef = useRef<HTMLInputElement>(null)
  const sequence = useRef(0)
  const dialogRef = useRef<HTMLElement>(null)
  const previousFocusRef = useRef<HTMLElement | null>(null)
  const wasModalOpenRef = useRef(false)
  const online = computer.state === 'online' && computer.sshAllowed
  const anyActive = Object.values(statuses).some(value => value === 'running' || value === 'starting')
  const isModalDialog = open && !dock

  useEffect(() => {
    if (isModalDialog) {
      if (hasActiveModalLayer(dialogRef.current)) return
      if (!wasModalOpenRef.current) {
        const active = document.activeElement
        if (active instanceof HTMLElement && !dialogRef.current?.contains(active)) {
          previousFocusRef.current = active
        }
      }
      wasModalOpenRef.current = true
      const root = dialogRef.current
      if (root && !root.contains(document.activeElement)) {
        const first = visibleFocusables(root)[0]
        ;(first ?? root).focus({ preventScroll: true })
      }
      return
    }
    if (wasModalOpenRef.current) {
      wasModalOpenRef.current = false
      if (!open && previousFocusRef.current?.isConnected) {
        const restore = previousFocusRef.current
        previousFocusRef.current = null
        restore.focus({ preventScroll: true })
      } else if (!open) {
        previousFocusRef.current = null
      }
    }
  }, [isModalDialog, open])

  const submittingRef = useRef(submitting)
  submittingRef.current = submitting

  useEffect(() => {
    if (!online) {
      sequence.current++
      setPorts([])
      return
    }
    if (!open) return
    let mounted = true
    const refresh = () => {
      if (submittingRef.current) return
      const at = ++sequence.current
      void api
        .ports('list', hostId)
        .then(result => {
          if (mounted && result.ok && sequence.current === at) setPorts(result.ports)
        })
        .catch(() => {})
    }
    refresh()
    window.addEventListener('focus', refresh)
    return () => {
      mounted = false
      window.removeEventListener('focus', refresh)
    }
  }, [api, hostId, online, open, portsOpen])

  useEffect(() => {
    if (portsOpen) {
      requestAnimationFrame(() => portInputRef.current?.focus())
    }
  }, [portsOpen])

  const lastActivateNonce = useRef(0)
  useEffect(() => {
    if (!activateTabKey || activateTabKey.nonce === lastActivateNonce.current) return
    lastActivateNonce.current = activateTabKey.nonce
    if (tabs.some(item => item.key === activateTabKey.key)) {
      setActiveTabKey(activateTabKey.key)
      requestAnimationFrame(() => handles.current.get(activateTabKey.key)?.focus())
    }
  }, [activateTabKey, tabs])

  const handleStatusChange = useCallback((key: string, next: TabStatus) => {
    setStatuses(previous => (previous[key] === next ? previous : { ...previous, [key]: next }))
  }, [])

  const handleWorkspaceChange = useCallback((key: string, next: string) => {
    setWorkspaces(previous => (previous[key] === next ? previous : { ...previous, [key]: next }))
  }, [])

  const handleSelectionChange = useCallback((key: string, next: string) => {
    setSelections(previous => ((previous[key] ?? '') === next ? previous : { ...previous, [key]: next }))
  }, [])

  const handleDetectedPort = useCallback((candidate: number) => {
    setDetectedPorts(previous => (previous.includes(candidate) ? previous : [...previous.slice(-3), candidate]))
  }, [])

  const hasPeers = (peerTabs?.length ?? 0) > 0
  const labelForTab = useCallback(
    (tab: SshTabRecord) => (hasPeers ? COPY.hostTab(computer.name, tab.number, tabs.length) : COPY.tab(tab.number)),
    [computer.name, hasPeers, tabs.length],
  )

  const onTabsChangeRef = useRef(onTabsChange)
  onTabsChangeRef.current = onTabsChange
  const tabsSignature = tabs
    .map(tab => `${tab.key}:${COPY.hostTab(computer.name, tab.number, tabs.length)}:${statuses[tab.key] ?? 'idle'}`)
    .join('|')
  useEffect(() => {
    onTabsChangeRef.current?.(
      hostId,
      tabs.map(tab => ({
        key: tab.key,
        label: COPY.hostTab(computer.name, tab.number, tabs.length),
        busy: statuses[tab.key] === 'running' || statuses[tab.key] === 'starting',
      })),
    )
    // eslint-disable-next-line react-hooks/exhaustive-deps -- Report summary changes only when tab signature updates.
  }, [hostId, tabsSignature])

  const addTab = (workspaceId?: string) => {
    if (tabs.length >= MAX_TABS_PER_HOST) return
    const num = nextTabNumber.current++
    const key = `tab-${num}`
    const initial = workspaceId ?? workspaces[activeTabKey] ?? project ?? ''
    setTabs(previous => [...previous, { key, number: num, initialWorkspace: initial, autoStart: true }])
    setWorkspaces(previous => ({ ...previous, [key]: initial }))
    setActiveTabKey(key)
  }

  const removeTabNow = useCallback((key: string) => {
    const current = tabsRef.current
    if (current.length <= 1) return
    const idx = current.findIndex(item => item.key === key)
    if (idx < 0) return
    const next = current.filter(item => item.key !== key)
    setTabs(next)
    if (activeTabKeyRef.current === key && next.length > 0) {
      const fallback = next[Math.min(idx, next.length - 1)] ?? next[0]!
      setActiveTabKey(fallback.key)
    }
    setStatuses(previous => {
      const { [key]: _removed, ...rest } = previous
      return rest
    })
    setWorkspaces(previous => {
      const { [key]: _removed, ...rest } = previous
      return rest
    })
    setSelections(previous => {
      const { [key]: _removed, ...rest } = previous
      return rest
    })
  }, [])

  const requestCloseTab = useCallback(
    (key: string) => {
      const state = statuses[key] ?? 'idle'
      if (state === 'running' || state === 'starting') {
        setConfirmCloseKey(key)
        return
      }
      if (tabsRef.current.length > 1) {
        removeTabNow(key)
      } else {
        onClose(ports.length > 0 || submitting)
      }
    },
    [onClose, ports.length, removeTabNow, statuses, submitting],
  )

  const lastCloseNonce = useRef(0)
  useEffect(() => {
    if (!closeTabKey || closeTabKey.nonce === lastCloseNonce.current) return
    lastCloseNonce.current = closeTabKey.nonce
    if (tabsRef.current.some(item => item.key === closeTabKey.key)) {
      requestCloseTab(closeTabKey.key)
    }
  }, [closeTabKey, requestCloseTab])

  const changePort = async (op: 'forward' | 'remove' | 'visit', value: number) => {
    if (submitting) return
    if (!Number.isInteger(value) || value <= 0 || value > 65535) {
      setPortProblem(COPY.invalid)
      return
    }
    if (op === 'forward' && ports.some(item => item.remotePort === value)) {
      setPortProblem(COPY.existing)
      return
    }
    setSubmitting(true)
    if (op === 'remove') setStoppingPort(value)
    setPortProblem('')
    const at = ++sequence.current
    try {
      const result = await api.ports(op, hostId, value)
      if (sequence.current !== at) return
      if (!result.ok)
        setPortProblem(
          result.error === 'busy'
            ? COPY.busy
            : result.error === 'ssh-protected-port'
              ? COPY.protected
              : result.error === 'ssh-port-stop-failed'
                ? COPY.portStopFailed
                : result.error === 'ssh-port-limit'
                  ? COPY.portLimit
                  : COPY.portFailure,
        )
      else {
        setPorts(result.ports)
        if (op === 'forward') setPort('')
      }
    } catch {
      setPortProblem(op === 'remove' ? COPY.portStopFailed : COPY.portFailure)
    } finally {
      setSubmitting(false)
      if (op === 'remove') setStoppingPort(null)
    }
  }

  const exit = useCallback(() => {
    onClose(anyActive || ports.length > 0 || submitting)
  }, [anyActive, onClose, ports.length, submitting])

  useEffect(() => {
    if (!open || dock) return undefined
    const onKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.key !== 'Escape') return
      const target = event.target
      if (target instanceof HTMLElement && target.classList.contains('xterm-helper-textarea')) return
      if (hasActiveModalLayer(dialogRef.current, target)) return
      event.preventDefault()
      exit()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [open, dock, exit])

  const currentTab = tabs.find(item => item.key === activeTabKey) ?? tabs[0]!
  const currentTabStatus = statuses[currentTab.key] ?? 'idle'
  const currentWorkspace = workspaces[currentTab.key] ?? currentTab.initialWorkspace
  const currentSelection = selections[currentTab.key] ?? ''
  const currentMissing = Boolean(currentWorkspace && !computer.projects?.some(item => item.id === currentWorkspace))
  const currentFolderName = currentMissing
    ? COPY.missing
    : currentWorkspace
      ? (computer.projects?.find(item => item.id === currentWorkspace)?.name ?? currentWorkspace)
      : COPY.homeShort

  const attachCurrentToChat = (errorOnly = false) => {
    if (!onCompose) return
    const handle = handles.current.get(currentTab.key)
    const extract = handle?.extract(currentSelection, errorOnly)
    if (!extract || !extract.text.trim()) {
      setNotice({ tone: 'warn', text: errorOnly ? COPY.noDiagnostic : COPY.noOutput })
      return
    }
    const baseLabel = `SSH · ${computer.name} · ${COPY.tab(currentTab.number)}`
    onCompose(`${draftText(errorOnly ? COPY.errorLabel(baseLabel) : baseLabel, extract)}\n`)
    if (extract.mayContainSecret) setNotice({ tone: 'warn', text: COPY.possibleSecret })
  }

  const folderMenuItems = (forKey: string): MenuItem[] => {
    const activeFolder = workspaces[forKey] ?? ''
    const pick = (folderId: string) => {
      setActiveTabKey(forKey)
      const state = statuses[forKey] ?? 'idle'
      const handle = handles.current.get(forKey)
      if (state === 'idle' || state === 'ended') {
        handle?.setWorkspace(folderId)
        void handle?.start(folderId)
      } else if (tabs.length < MAX_TABS_PER_HOST) {
        addTab(folderId)
      }
    }
    return [
      {
        id: 'folder-home',
        label: COPY.home,
        icon: FolderGlyph,
        checked: activeFolder === '',
        onSelect: () => pick(''),
      },
      ...(computer.projects ?? []).map(item => ({
        id: `folder-${item.id}`,
        label: item.name,
        icon: FolderGlyph,
        checked: activeFolder === item.id,
        onSelect: () => pick(item.id),
      })),
    ]
  }

  const peerTabMap = new Map((peerTabs ?? []).map(peer => [`peer:${peer.id}`, peer]))
  const panelTabs: Array<PanelTab<string>> = [
    ...(peerTabs ?? []).map(peer => ({
      value: `peer:${peer.id}`,
      label: peer.label,
      icon: peer.busy ? SquareActivity : TerminalGlyph,
      ...(peer.onClose && peer.closeLabel ? { closeLabel: peer.closeLabel } : {}),
    })),
    ...tabs.map(tab => {
      const state = statuses[tab.key] ?? 'idle'
      const label = labelForTab(tab)
      return {
        value: tab.key,
        label,
        icon: state === 'running' ? SquareActivity : TerminalGlyph,
        controls: `${regionId}-screens`,
        closeLabel: COPY.closeTab(label),
        menu: [
          ...folderMenuItems(tab.key),
          {
            id: 'ports',
            label: COPY.ports,
            icon: Network,
            onSelect: () => setPortsOpen(previous => !previous),
          },
        ],
      }
    }),
  ]

  const forwardedSet = new Set(ports.map(item => item.remotePort))
  const unforwardedSuggestions = detectedPorts.filter(candidate => !forwardedSet.has(candidate))
  const latestSuggestedPort = unforwardedSuggestions.at(-1)
  const fullTabs = tabs.length >= MAX_TABS_PER_HOST
  const mode = dock ? 'dock' : 'dialog'
  const dockMax =
    dock?.maxHeight ?? (typeof window === 'undefined' ? 640 : Math.max(DOCK_MIN_HEIGHT, Math.round(window.innerHeight * DOCK_MAX_RATIO)))

  // Keep a single stable element tree across dock <-> dialog transitions AND stage switches so resizing the window,
  // toggling the sidebar, switching computers, or opening Settings NEVER unmounts running SSH terminals or drops scrollback.
  return (
    <section
      ref={dialogRef}
      className={dock ? 'ssh-tools ssh-tools-dock' : 'ssh-tools ssh-tools-overlay'}
      data-mode={mode}
      data-secure=""
      role={dock ? 'region' : 'dialog'}
      aria-modal={dock ? undefined : true}
      aria-label={COPY.title(computer.name)}
      tabIndex={dock ? undefined : -1}
      hidden={!open}
      style={
        dock ? { left: dock.left, right: dock.right ?? 0, bottom: dock.bottom, height: `var(--dock-height, ${dock.height}px)` } : undefined
      }
      onKeyDownCapture={event => {
        if (event.metaKey && !event.altKey && !event.shiftKey && event.key.toLowerCase() === 'f') {
          event.preventDefault()
          event.stopPropagation()
          setFindOpen(true)
        }
      }}
      onKeyDown={event => {
        if (!isModalDialog || event.defaultPrevented || (event.key !== 'Escape' && event.key !== 'Tab')) return
        const target = event.target
        if (hasActiveModalLayer(dialogRef.current, target)) return
        if (event.key === 'Escape') {
          if (target instanceof HTMLElement && target.classList.contains('xterm-helper-textarea')) return
          event.preventDefault()
          event.stopPropagation()
          exit()
          return
        }
        const root = dialogRef.current
        if (!root) return
        const items = visibleFocusables(root)
        if (!items.length) {
          event.preventDefault()
          root.focus({ preventScroll: true })
          return
        }
        const first = items[0]!
        const last = items[items.length - 1]!
        const active = document.activeElement
        if (event.shiftKey) {
          if (active === first || !root.contains(active)) {
            event.preventDefault()
            last.focus({ preventScroll: true })
          }
        } else if (active === last || !root.contains(active)) {
          event.preventDefault()
          first.focus({ preventScroll: true })
        }
      }}
      onMouseDown={event => {
        if (!dock && event.target === event.currentTarget) exit()
      }}>
      <div className="ssh-tools-surface">
        {dock && dockMax >= DOCK_MIN_HEIGHT && (
          <ResizeHandle
            className="terminal-resize ssh-dock-resize"
            label={COPY.resize}
            orientation="horizontal"
            edge="start"
            value={dock.height}
            min={DOCK_MIN_HEIGHT}
            max={dockMax}
            {...(dock.onDragStart ? { onDragStart: dock.onDragStart } : {})}
            onResize={(nextHeight, phase) => dock.onResizeHeight(nextHeight, phase)}
            onReset={() => {
              if (dock.onResetHeight) dock.onResetHeight()
              else dock.onResizeHeight(300, 'commit')
            }}
          />
        )}
        <div
          className={dock ? 'terminal-panel ssh-tools-body ssh-tools-body-dock' : 'terminal-panel ssh-tools-body'}
          data-ssh-tools-panel=""
          data-status={currentTabStatus}>
          <PanelTabs
            label={COPY.title(computer.name)}
            className="terminal-tabs"
            value={currentTab.key}
            tabs={panelTabs}
            onValueChange={value => {
              const peer = peerTabMap.get(value)
              if (peer) {
                peer.onSelect()
                return
              }
              if (tabs.some(item => item.key === value)) {
                setActiveTabKey(value)
                requestAnimationFrame(() => handles.current.get(value)?.focus())
              }
            }}
            onClose={value => {
              const peer = peerTabMap.get(value)
              if (peer) {
                peer.onClose?.()
                return
              }
              requestCloseTab(value)
            }}
            actions={
              <>
                {ports.map(item => {
                  const url = `http://127.0.0.1:${item.localPort}`
                  return (
                    <Tooltip key={item.remotePort} content={COPY.openForwarded(item.remotePort, item.localPort)}>
                      <a
                        className="terminal-service"
                        href={url}
                        target="_blank"
                        rel="noopener noreferrer"
                        onClick={event => {
                          event.preventDefault()
                          if (onOpenService && !event.metaKey && !event.ctrlKey) onOpenService(url)
                          else void changePort('visit', item.remotePort)
                        }}>
                        <Icon icon={GlobeGlyph} size={12} />
                        {`:${item.remotePort} → :${item.localPort}`}
                      </a>
                    </Tooltip>
                  )
                })}
                <Button
                  size="xs"
                  variant="ghost"
                  icon={Network}
                  aria-label={ports.length > 0 ? COPY.portsCount(ports.length) : COPY.ports}
                  aria-pressed={portsOpen}
                  tooltip={COPY.portsHint}
                  onClick={() => setPortsOpen(previous => !previous)}>
                  <span className="ssh-tab-action-words">{ports.length > 0 ? COPY.portsCount(ports.length) : COPY.ports}</span>
                </Button>
                <IconButton
                  size="xs"
                  icon={SearchGlyph}
                  label={COPY.find}
                  aria-pressed={findOpen}
                  onClick={() => setFindOpen(previous => !previous)}
                />
                {onCompose && (currentTabStatus === 'running' || currentTabStatus === 'ended') && (
                  <Button
                    size="xs"
                    variant="ghost"
                    icon={MessageSquarePlus}
                    aria-label={COPY.attach}
                    tooltip={currentSelection ? COPY.selected : COPY.recent}
                    onClick={() => attachCurrentToChat(false)}>
                    <span className="ssh-tab-action-words">{COPY.attach}</span>
                  </Button>
                )}
                <Menu
                  label={COPY.more}
                  align="end"
                  sections={() =>
                    [
                      ...(onCompose && (currentTabStatus === 'running' || currentTabStatus === 'ended')
                        ? [
                            {
                              id: 'quote',
                              items: [
                                {
                                  id: 'quote-error',
                                  label: COPY.errorToDraft,
                                  icon: AlertGlyph,
                                  onSelect: () => attachCurrentToChat(true),
                                },
                              ],
                            },
                          ]
                        : []),
                      {
                        id: 'folders',
                        label: COPY.location,
                        items: folderMenuItems(currentTab.key),
                      },
                      {
                        id: 'actions',
                        items: [
                          {
                            id: 'toggle-ports',
                            label: COPY.ports,
                            icon: Network,
                            checked: portsOpen,
                            onSelect: () => setPortsOpen(previous => !previous),
                          },
                          ...(computer.sshTarget
                            ? [
                                {
                                  id: 'copy-ssh',
                                  label: COPY.copySsh,
                                  icon: CopyGlyph,
                                  onSelect: () => void writeClipboard(`ssh ${computer.sshTarget}`),
                                },
                              ]
                            : []),
                          ...(currentTabStatus === 'running' || currentTabStatus === 'starting'
                            ? [
                                {
                                  id: 'end-shell',
                                  label: COPY.confirm,
                                  icon: CloseGlyph,
                                  danger: true,
                                  onSelect: () => handles.current.get(currentTab.key)?.requestEnd(),
                                },
                              ]
                            : []),
                        ],
                      },
                      ...(onOpenLocalTerminal || (sshTargets && sshTargets.length > 0)
                        ? [
                            {
                              id: 'other-ssh',
                              items: [
                                ...(onOpenLocalTerminal
                                  ? [
                                      {
                                        id: 'new-local-terminal',
                                        label: COPY.newLocalTerminal,
                                        icon: TerminalGlyph,
                                        onSelect: onOpenLocalTerminal,
                                      },
                                    ]
                                  : []),
                                ...(sshTargets ?? [])
                                  .filter(target => target.hostId !== hostId)
                                  .map(target => ({
                                    id: `ssh-${target.hostId}`,
                                    label: `SSH · ${target.name}`,
                                    icon: TerminalGlyph,
                                    onSelect: target.onOpen,
                                  })),
                              ],
                            },
                          ]
                        : []),
                    ].filter(section => section.items.length > 0)
                  }
                  trigger={props => <IconButton {...props} size="xs" icon={MoreGlyph} label={COPY.more} />}
                />
                <IconButton
                  size="xs"
                  icon={PlusGlyph}
                  label={COPY.newTab}
                  {...(fullTabs ? { tooltip: COPY.tabLimit(MAX_TABS_PER_HOST) } : {})}
                  disabled={fullTabs || !online}
                  onClick={() => addTab()}
                />
                {!dock && (
                  <IconButton
                    size="xs"
                    icon={anyActive || ports.length > 0 || submitting ? ChevronDown : CloseGlyph}
                    label={anyActive || ports.length > 0 || submitting ? COPY.hide : COPY.close}
                    tooltip={anyActive || ports.length > 0 || submitting ? COPY.hide : COPY.close}
                    onClick={exit}
                  />
                )}
              </>
            }
          />
          {open && findOpen && (
            <TerminalFind
              key={currentTab.key}
              find={(query, previous, direction) => handles.current.get(currentTab.key)?.find(query, previous, direction)}
              close={() => {
                setFindOpen(false)
                handles.current.get(currentTab.key)?.focus()
              }}
            />
          )}
          <section className="ssh-ports-bar" aria-label={COPY.ports} hidden={!portsOpen}>
            <form
              className="ssh-ports-form"
              onSubmit={event => {
                event.preventDefault()
                void changePort('forward', Number(port))
              }}>
              <input
                ref={portInputRef}
                type="text"
                className="ui-input ssh-port-input"
                inputMode="numeric"
                pattern="[0-9]{1,5}"
                maxLength={5}
                placeholder={COPY.port}
                aria-label={COPY.port}
                value={port}
                onChange={event => setPort(event.currentTarget.value)}
                onKeyDown={event => {
                  if (event.key === 'Escape') {
                    event.preventDefault()
                    event.stopPropagation()
                    setPortsOpen(false)
                    handles.current.get(currentTab.key)?.focus()
                  }
                }}
                disabled={!online || submitting}
              />
              <Button type="submit" size="xs" variant="secondary" disabled={!online || !port || submitting}>
                {COPY.forward}
              </Button>
            </form>
            {unforwardedSuggestions.map(candidate => (
              <Button
                key={candidate}
                size="xs"
                variant="ghost"
                icon={PlusGlyph}
                disabled={!online || submitting}
                onClick={() => void changePort('forward', candidate)}>
                {`:${candidate}`}
              </Button>
            ))}
            <div className="ssh-ports-chips">
              {ports.map(item => {
                const url = `http://127.0.0.1:${item.localPort}`
                const isStopping = stoppingPort === item.remotePort
                return (
                  <div
                    key={item.remotePort}
                    className="ssh-port-row"
                    data-forwarded-port={item.remotePort}
                    data-stopping={isStopping ? 'true' : undefined}>
                    <code>
                      {item.remotePort} → {url}
                      {isStopping ? ` · ${COPY.stopping}` : ''}
                    </code>
                    <CopyButton size="xs" label={COPY.copy} text={url} />
                    <IconButton
                      size="xs"
                      label={COPY.open}
                      tooltip={COPY.open}
                      icon={ExternalLink}
                      disabled={isStopping}
                      onClick={() => void changePort('visit', item.remotePort)}
                    />
                    <IconButton
                      size="xs"
                      label={isStopping ? COPY.stopping : COPY.remove}
                      tooltip={isStopping ? COPY.stopping : COPY.remove}
                      icon={Unplug}
                      disabled={submitting}
                      onClick={() => void changePort('remove', item.remotePort)}
                    />
                  </div>
                )
              })}
            </div>
            <span className="terminal-space" />
            <IconButton
              size="xs"
              icon={CloseGlyph}
              label={COPY.closePorts}
              onClick={() => {
                setPortsOpen(false)
                handles.current.get(currentTab.key)?.focus()
              }}
            />
          </section>
          {portProblem && portsOpen && (
            <InlineNotice tone="error" className="terminal-notice" onClose={() => setPortProblem('')}>
              {portProblem}
            </InlineNotice>
          )}
          {notice && (
            <InlineNotice tone={notice.tone} className="terminal-notice" onClose={() => setNotice(undefined)}>
              {notice.text}
            </InlineNotice>
          )}
          {problem && (
            <InlineNotice tone="error" className="terminal-notice" onClose={() => setProblem('')}>
              {problem}
            </InlineNotice>
          )}
          <div className="terminal-screens ssh-dock-main" id={`${regionId}-screens`} role="tabpanel" aria-label={labelForTab(currentTab)}>
            {tabs.map(tab => (
              <SshTerminalTabPane
                key={tab.key}
                paneId={`${regionId}-${tab.key}`}
                tabLabel={COPY.tab(tab.number)}
                computer={computer}
                api={api}
                initialWorkspace={tab.initialWorkspace}
                autoStart={tab.autoStart}
                autoStartNonce={tab.key === currentTab.key ? autoStartNonce : undefined}
                requestedProject={tab.key === currentTab.key ? project : undefined}
                visible={currentTab.key === tab.key}
                open={open}
                onCompose={onCompose}
                onToggleFind={() => setFindOpen(true)}
                onTogglePorts={() => setPortsOpen(true)}
                onDetectedPort={handleDetectedPort}
                onStatusChange={next => handleStatusChange(tab.key, next)}
                onWorkspaceChange={next => handleWorkspaceChange(tab.key, next)}
                onSelectionChange={next => handleSelectionChange(tab.key, next)}
                onProblem={setProblem}
                onNotice={setNotice}
                onHandle={handle => {
                  if (handle) handles.current.set(tab.key, handle)
                  else handles.current.delete(tab.key)
                }}
                canRemoveTab={tabs.length > 1}
                onRemoveTab={() => removeTabNow(tab.key)}
              />
            ))}
          </div>
          <footer className="terminal-foot" data-ended={currentTabStatus === 'ended' ? '' : undefined}>
            {currentTabStatus === 'ended' ? (
              <>
                <span className="terminal-ended" role="status">
                  {COPY.exit}
                </span>
                <Button
                  size="xs"
                  variant="primary"
                  icon={RotateCcw}
                  disabled={!online || currentMissing}
                  onClick={() => void handles.current.get(currentTab.key)?.start()}>
                  {COPY.restart}
                </Button>
                {((computer.projects?.length ?? 0) > 0 || currentMissing) && (
                  <Menu
                    label={COPY.switchFolder}
                    sections={[{ id: 'folders', items: folderMenuItems(currentTab.key) }]}
                    trigger={props => (
                      <Button {...props} size="xs" variant="ghost" icon={FolderGlyph}>
                        <VisibleText text={currentFolderName} />
                      </Button>
                    )}
                  />
                )}
              </>
            ) : (
              <span className="terminal-facts">
                <Tooltip content={COPY.hint}>
                  <span className="terminal-where" tabIndex={0}>
                    <VisibleText text={`ssh · ${computer.name} · ${currentFolderName}`} />
                  </span>
                </Tooltip>
                {currentTabStatus === 'starting' && (
                  <span className="terminal-running" role="status">
                    <Spinner size={12} />
                    <span>{COPY.connecting}</span>
                  </span>
                )}
                {!online && (
                  <span className="terminal-reconnecting" role="status">
                    {COPY.offlineShort}
                  </span>
                )}
              </span>
            )}
            <span className="terminal-space" />
            {latestSuggestedPort !== undefined && !portsOpen && online && (
              <Button
                size="xs"
                variant="ghost"
                icon={Network}
                disabled={submitting}
                onClick={() => void changePort('forward', latestSuggestedPort)}>
                {COPY.forwardQuick(latestSuggestedPort)}
              </Button>
            )}
          </footer>
        </div>
      </div>
      {confirmCloseKey && (
        <ConfirmDialog
          danger
          title={COPY.end}
          message={COPY.consequence}
          confirmLabel={COPY.confirm}
          onClose={() => setConfirmCloseKey(null)}
          onConfirm={async () => {
            const key = confirmCloseKey
            setConfirmCloseKey(null)
            await handles.current.get(key)?.closeNow()
            if (tabsRef.current.length > 1) {
              removeTabNow(key)
            } else {
              onClose(ports.length > 0 || submitting)
            }
          }}
        />
      )}
    </section>
  )
}
