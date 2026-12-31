import { useCallback, useEffect, useRef, useState } from 'react'
import type { Terminal as Xterm } from '@xterm/xterm'
import type { FitAddon as XtermFitAddon } from '@xterm/addon-fit'
import {
  Button,
  CopyButton,
  Icon,
  IconButton,
  InfoGlyph,
  InlineNotice,
  TerminalGlyph,
  Tooltip,
  motionAllowed,
  watchMotion,
} from '@latch-code/ui'
import { ChevronDown, ExternalLink, Network, Plus, Unplug, X } from 'lucide-react'
import { ConfirmDialog } from '../../components/overlays.tsx'
import type { ComputerView, SshPort, SshTools } from '../../core/shell.ts'
import { defineCopy, useLocale } from '../../core/i18n.ts'
import { terminalTheme, watchTerminalTheme } from './theme.ts'
import { keyLeavesTerminal } from './model.ts'

const MAX_TABS_PER_HOST = 4
const DOCK_MIN_HEIGHT = 180
const DOCK_MAX_RATIO = 0.72

const COPY = defineCopy(
  {
    title: (name: string) => `SSH · ${name}`,
    terminal: 'SSH 终端',
    tab: (index: number) => `终端 ${index}`,
    newTab: '新建终端标签',
    closeTab: '关闭标签',
    start: '打开终端',
    restart: '重新打开',
    location: '工作目录',
    home: '用户主目录',
    ready: '远端 Shell',
    running: '运行中',
    hint: '命令在远端执行。收起后继续运行，结束终端会中断前台命令。',
    missing: '原项目已移除。请选择其他目录。',
    ports: '端口转发',
    portsShort: '回环复用',
    port: '远端端口',
    forward: '转发',
    open: '在浏览器中打开',
    copy: '复制本机地址',
    remove: '停止转发',
    exit: '终端已退出',
    portsHint: '远端的 127.0.0.1 端口经 ControlMaster 原生复用映射到本机。离线、移除电脑或退出应用后自动关闭。',
    failed: '无法建立 SSH 连接。请在电脑设置中重新登录。',
    lost: '连接已中断。请检查远端状态后重新打开。',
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
    resize: '调整 SSH 终端高度',
  },
  {
    title: (name: string) => `SSH · ${name}`,
    terminal: 'SSH terminal',
    tab: (index: number) => `Terminal ${index}`,
    newTab: 'New terminal tab',
    closeTab: 'Close tab',
    start: 'Open terminal',
    restart: 'Reopen',
    location: 'Starting folder',
    home: 'Home directory',
    ready: 'Remote shell',
    running: 'Running',
    hint: 'Commands run remotely and continue when minimized. Ending the terminal interrupts foreground commands.',
    missing: 'The original project was removed. Choose another directory.',
    ports: 'Port forwarding',
    portsShort: 'Loopback tunnel',
    port: 'Remote port',
    forward: 'Forward',
    open: 'Open in browser',
    copy: 'Copy local URL',
    remove: 'Stop forwarding',
    exit: 'Terminal exited',
    portsHint:
      'Forwards remote loopback ports natively over the SSH ControlMaster to this Mac until you disconnect, remove the computer, or quit Latch.',
    failed: 'Could not establish SSH. Sign in again in Computers.',
    lost: 'Connection interrupted. Check the remote computer before reopening.',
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
    resize: 'Resize SSH terminal height',
  },
)

export interface SshDockPlacement {
  left: number
  right?: number
  bottom: number
  height: number
  onResizeHeight: (height: number) => void
}

type TabStatus = 'idle' | 'starting' | 'running' | 'ended'

interface SshTabRecord {
  key: string
  number: number
  initialWorkspace: string
}

function SshTerminalTabPane({
  computer,
  api,
  initialWorkspace,
  requestedProject,
  visible,
  open,
  onStatusChange,
}: {
  computer: ComputerView
  api: SshTools
  initialWorkspace: string
  requestedProject?: string | undefined
  visible: boolean
  open: boolean
  onStatusChange: (status: TabStatus) => void
}) {
  const { hostId } = computer
  const [workspace, setWorkspace] = useState(initialWorkspace)
  const [problem, setProblem] = useState('')
  const [status, setStatus] = useState<TabStatus>('idle')
  const [ready, setReady] = useState(false)
  const [confirm, setConfirm] = useState(false)
  const instance = useRef<string | null>(null)
  const element = useRef<HTMLDivElement>(null)
  const terminal = useRef<Xterm | null>(null)
  const fitAddon = useRef<XtermFitAddon | null>(null)
  const pendingAck = useRef<{ id: string; sequence: number; bytes: number } | null>(null)
  const ackTimer = useRef<number>(0)
  const active = status === 'running' || status === 'starting'
  const online = computer.state === 'online' && computer.sshAllowed
  const missing = Boolean(workspace && !computer.projects?.some(item => item.id === workspace))

  useEffect(() => {
    onStatusChange(status)
  }, [status, onStatusChange])

  // Sync updated project selection when reopened from a different remote project while idle.
  useEffect(() => {
    if (status === 'idle' && requestedProject !== undefined) setWorkspace(requestedProject)
  }, [requestedProject, status])

  const flushAck = useCallback(() => {
    if (ackTimer.current) {
      cancelAnimationFrame(ackTimer.current)
      ackTimer.current = 0
    }
    const pending = pendingAck.current
    if (!pending) return
    pendingAck.current = null
    void api.ack(pending.id, pending.sequence)
  }, [api])

  useEffect(() => {
    const stop = api.subscribe(event => {
      if (event.hostId !== hostId || event.type === 'show' || event.id !== instance.current) return
      if (event.type === 'output') {
        const chunkLen = event.bytes.byteLength
        terminal.current?.write(event.bytes, () => {
          const prev = pendingAck.current
          const bytes = (prev && prev.id === event.id ? prev.bytes : 0) + chunkLen
          pendingAck.current = { id: event.id, sequence: event.sequence, bytes }
          if (bytes >= 32 * 1024) {
            flushAck()
          } else if (!ackTimer.current) {
            ackTimer.current = requestAnimationFrame(flushAck)
          }
        })
      } else {
        flushAck()
        instance.current = null
        if (terminal.current) terminal.current.options.disableStdin = true
        setStatus('ended')
        setConfirm(false)
        if (event.code !== 0) setProblem(COPY.lost)
      }
    })
    return () => {
      stop()
      flushAck()
      const id = instance.current
      instance.current = null
      if (id) void api.close(id)
    }
  }, [api, hostId, flushAck])

  useEffect(() => {
    let disposed = false
    const cleanup: (() => void)[] = []
    void Promise.all([import('@xterm/xterm'), import('@xterm/addon-fit'), import('@xterm/xterm/css/xterm.css')])
      .then(([{ Terminal }, { FitAddon }]) => {
        if (disposed || !element.current) return
        const host = element.current
        const { fontFamily, fontSize, ...theme } = terminalTheme(host)
        const screen = new Terminal({
          fontFamily,
          fontSize,
          theme,
          scrollback: 5000,
          lineHeight: 1.2,
          minimumContrastRatio: 4.5,
          cursorBlink: motionAllowed(),
          allowProposedApi: false,
          disableStdin: true,
        })
        const fit = new FitAddon()
        screen.loadAddon(fit)
        screen.open(host)
        screen.attachCustomKeyEventHandler(event => event.key !== 'Escape' || instance.current !== null)
        terminal.current = screen
        fitAddon.current = fit
        const send = (bytes: Uint8Array) => {
          const id = instance.current
          if (!id) return
          if (bytes.length > 65536) {
            setProblem(COPY.interrupted)
            return
          }
          void api.input(id, bytes).then(
            result => {
              if (!result.ok) setProblem(COPY.interrupted)
            },
            () => setProblem(COPY.interrupted),
          )
        }
        const typed = screen.onData(input => send(new TextEncoder().encode(input)))
        const binary = screen.onBinary(input => send(Uint8Array.from(input, c => c.charCodeAt(0) & 255)))
        const resized = screen.onResize(({ cols, rows }) => {
          if (instance.current) void api.size(instance.current, cols, rows)
        })
        const layout = () => {
          if (host.clientWidth && host.clientHeight) fit.fit()
        }
        const observer = new ResizeObserver(layout)
        observer.observe(host)
        const unwatchTheme = watchTerminalTheme(host, screen, layout)
        const unwatchMotion = watchMotion(() => {
          screen.options.cursorBlink = !!instance.current && motionAllowed()
        })
        const keepKeys = (event: KeyboardEvent) => {
          if (instance.current && !keyLeavesTerminal(event)) event.stopPropagation()
        }
        host.addEventListener('keydown', keepKeys)
        cleanup.push(() => {
          host.removeEventListener('keydown', keepKeys)
          unwatchTheme()
          unwatchMotion()
          observer.disconnect()
          resized.dispose()
          binary.dispose()
          typed.dispose()
          screen.dispose()
          terminal.current = null
          fitAddon.current = null
        })
        setReady(true)
      })
      .catch(() => {
        if (!disposed) setProblem(COPY.failed)
      })
    return () => {
      disposed = true
      for (const dispose of cleanup) dispose()
    }
  }, [api])

  useEffect(() => {
    const screen = terminal.current
    if (!screen) return
    screen.options.cursorBlink = open && visible && status === 'running' && motionAllowed()
    if (open && visible) {
      requestAnimationFrame(() => {
        const host = element.current
        if (host && host.clientWidth && host.clientHeight) fitAddon.current?.fit()
        if (status === 'running') screen.focus()
      })
    }
  }, [open, visible, status])

  const start = async () => {
    const screen = terminal.current
    if (!screen || instance.current || !online || missing) return
    const id = crypto.randomUUID()
    instance.current = id
    setStatus('starting')
    setProblem('')
    screen.reset()
    // Measure visible dimensions before opening the remote PTY so we never flash 80x24.
    await new Promise<void>(resolve =>
      requestAnimationFrame(() => {
        const host = element.current
        if (host && host.clientWidth && host.clientHeight) fitAddon.current?.fit()
        resolve()
      }),
    )
    const result = await api.start(id, hostId, workspace || undefined, screen.cols, screen.rows).catch(() => undefined)
    if (instance.current !== id) {
      if (result?.ok) void api.close(id)
      return
    }
    if (!result?.ok) {
      instance.current = null
      setProblem(result?.error === 'ssh-session-limit' ? COPY.sessionLimit : COPY.failed)
      setStatus('idle')
      return
    }
    setStatus('running')
    screen.options.disableStdin = false
    void api.size(id, screen.cols, screen.rows)
    screen.focus()
  }

  return (
    <div className="ssh-dock-pane" hidden={!visible} data-status={status}>
      <div className="ssh-tools-bar ssh-dock-controls">
        <select
          aria-label={COPY.location}
          className="ui-input"
          value={workspace}
          disabled={active}
          onChange={event => setWorkspace(event.currentTarget.value)}>
          <option value="">{COPY.home}</option>
          {missing && (
            <option value={workspace} disabled>
              {COPY.missing}
            </option>
          )}
          {computer.projects?.map(item => (
            <option key={item.id} value={item.id}>
              {item.name}
            </option>
          ))}
        </select>
        {!active && (
          <Button size="sm" variant="primary" icon={TerminalGlyph} disabled={!online || !ready || missing} onClick={() => void start()}>
            {status === 'ended' ? COPY.restart : COPY.start}
          </Button>
        )}
        {active && (
          <Button size="sm" variant="ghost" className="ssh-end-btn" onClick={() => setConfirm(true)}>
            {COPY.confirm}
          </Button>
        )}
        <Tooltip content={COPY.hint}>
          <span className="ssh-dock-status" role="status" tabIndex={0}>
            {!online
              ? COPY.lost
              : missing && !active
                ? COPY.missing
                : status === 'ended'
                  ? COPY.exit
                  : status === 'starting'
                    ? COPY.connecting
                    : status === 'running'
                      ? COPY.running
                      : COPY.ready}
            <Icon icon={InfoGlyph} size={12} />
          </span>
        </Tooltip>
      </div>
      {problem && (
        <InlineNotice tone="error" onClose={() => setProblem('')}>
          {problem}
        </InlineNotice>
      )}
      <div className="login-terminal-screen ssh-terminal" data-idle={status === 'idle' ? 'true' : undefined}>
        <div className="terminal-screen" ref={element} />
      </div>
      {confirm && (
        <ConfirmDialog
          danger
          title={COPY.end}
          message={COPY.consequence}
          confirmLabel={COPY.confirm}
          onClose={() => setConfirm(false)}
          onConfirm={async () => {
            const id = instance.current
            if (id) await api.close(id)
            setConfirm(false)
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
    if (el.hasAttribute('hidden')) return false
    const hiddenAncestor = el.closest('[hidden]')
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
}: {
  computer: ComputerView
  project?: string | undefined
  api: SshTools
  onClose: (keep: boolean) => void
  open: boolean
  dock?: SshDockPlacement | undefined
}) {
  useLocale()
  const { hostId } = computer
  const nextTabNumber = useRef(2)
  const [tabs, setTabs] = useState<SshTabRecord[]>(() => [{ key: 'tab-1', number: 1, initialWorkspace: project ?? '' }])
  const [statuses, setStatuses] = useState<Record<string, TabStatus>>({})
  const [activeView, setActiveView] = useState<string>('tab-1')
  const [ports, setPorts] = useState<SshPort[]>([])
  const [port, setPort] = useState('')
  const [portProblem, setPortProblem] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [stoppingPort, setStoppingPort] = useState<number | null>(null)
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

  const showPorts = activeView === 'ports'
  useEffect(() => {
    if (!online) {
      sequence.current++
      setPorts([])
      return
    }
    if (!open || submitting) return
    let mounted = true
    const refresh = () => {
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
  }, [api, hostId, online, open, showPorts, submitting])

  const handleStatusChange = useCallback((key: string, next: TabStatus) => {
    setStatuses(previous => (previous[key] === next ? previous : { ...previous, [key]: next }))
  }, [])

  const addTab = () => {
    if (tabs.length >= MAX_TABS_PER_HOST) return
    const num = nextTabNumber.current++
    const key = `tab-${num}`
    setTabs(previous => [...previous, { key, number: num, initialWorkspace: project ?? '' }])
    setActiveView(key)
  }

  const removeTab = (key: string) => {
    if (tabs.length <= 1) return
    setTabs(previous => {
      const next = previous.filter(item => item.key !== key)
      if (activeView === key && next[0]) setActiveView(next[0].key)
      return next
    })
    setStatuses(previous => {
      const { [key]: _removed, ...rest } = previous
      return rest
    })
  }

  const change = async (op: 'forward' | 'remove' | 'visit', value: number) => {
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

  const startResize = (event: React.PointerEvent<HTMLDivElement>) => {
    if (!dock) return
    event.preventDefault()
    const target = event.currentTarget
    target.setPointerCapture(event.pointerId)
    const startY = event.clientY
    const startHeight = dock.height
    const maxHeight = Math.max(DOCK_MIN_HEIGHT, Math.round(window.innerHeight * DOCK_MAX_RATIO))
    const move = (nextEvent: PointerEvent) => {
      const delta = startY - nextEvent.clientY
      dock.onResizeHeight(Math.max(DOCK_MIN_HEIGHT, Math.min(maxHeight, Math.round(startHeight + delta))))
    }
    const end = () => {
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', end)
      window.removeEventListener('pointercancel', end)
    }
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', end)
    window.addEventListener('pointercancel', end)
  }

  const portsSection = (
    <section className="ssh-ports-pane" aria-label={COPY.ports} hidden={activeView !== 'ports'}>
      <form
        className="ssh-tools-bar"
        onSubmit={event => {
          event.preventDefault()
          void change('forward', Number(port))
        }}>
        <input
          type="text"
          className="ui-input"
          inputMode="numeric"
          pattern="[0-9]{1,5}"
          maxLength={5}
          placeholder={COPY.port}
          aria-label={COPY.port}
          value={port}
          onChange={event => setPort(event.currentTarget.value)}
          disabled={!online || submitting}
        />
        <Button type="submit" size="sm" variant="secondary" disabled={!online || !port || submitting}>
          {COPY.forward}
        </Button>
        <Tooltip content={COPY.portsHint}>
          <span className="ssh-dock-status" tabIndex={0}>
            {COPY.portsShort}
            <Icon icon={InfoGlyph} size={12} />
          </span>
        </Tooltip>
      </form>
      {portProblem && (
        <InlineNotice tone="error" onClose={() => setPortProblem('')}>
          {portProblem}
        </InlineNotice>
      )}
      <div className="ssh-ports-list">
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
                size="sm"
                label={COPY.open}
                tooltip={COPY.open}
                icon={ExternalLink}
                disabled={isStopping}
                onClick={() => void change('visit', item.remotePort)}
              />
              <IconButton
                size="sm"
                label={isStopping ? COPY.stopping : COPY.remove}
                tooltip={isStopping ? COPY.stopping : COPY.remove}
                icon={Unplug}
                disabled={submitting}
                onClick={() => void change('remove', item.remotePort)}
              />
            </div>
          )
        })}
      </div>
    </section>
  )

  const currentTabStatus = statuses[activeView] ?? 'idle'

  const mode = dock ? 'dock' : 'dialog'

  // Keep a single stable element tree across dock <-> dialog transitions so resizing the window,
  // toggling the sidebar, or opening Settings NEVER unmounts running SSH terminals or drops scrollback.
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
      style={dock ? { left: dock.left, right: dock.right ?? 0, bottom: dock.bottom, height: dock.height } : undefined}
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
        {dock && (
          <div
            className="ssh-dock-resize"
            role="separator"
            aria-orientation="horizontal"
            aria-label={COPY.resize}
            onPointerDown={startResize}
          />
        )}
        <div
          className={dock ? 'ssh-tools-body ssh-tools-body-dock' : 'ssh-tools-body'}
          data-ssh-tools-panel=""
          data-status={activeView === 'ports' ? 'idle' : currentTabStatus}>
          <div className="ssh-dock-head">
            <div className="ssh-dock-tabs" role="tablist" aria-label={COPY.title(computer.name)}>
              <span className="ssh-dock-host">{COPY.title(computer.name)}</span>
              {tabs.map(tab => {
                const tabStatus = statuses[tab.key] ?? 'idle'
                const selected = activeView === tab.key
                return (
                  <div key={tab.key} className="ssh-dock-tab-wrap" data-active={selected ? 'true' : undefined}>
                    <button
                      type="button"
                      role="tab"
                      aria-selected={selected}
                      className="ssh-dock-tab"
                      onClick={() => setActiveView(tab.key)}>
                      <span className="ssh-dock-dot" data-state={tabStatus} aria-hidden />
                      <span>{COPY.tab(tab.number)}</span>
                    </button>
                    {tabs.length > 1 && tabStatus !== 'running' && tabStatus !== 'starting' && (
                      <button type="button" className="ssh-dock-tab-close" aria-label={COPY.closeTab} onClick={() => removeTab(tab.key)}>
                        <X size={11} aria-hidden />
                      </button>
                    )}
                  </div>
                )
              })}
              {tabs.length < MAX_TABS_PER_HOST && (
                <IconButton size="xs" icon={Plus} label={COPY.newTab} tooltip={COPY.newTab} onClick={addTab} />
              )}
              <button
                type="button"
                role="tab"
                aria-selected={activeView === 'ports'}
                className="ssh-dock-tab ssh-dock-ports-tab"
                data-active={activeView === 'ports' ? 'true' : undefined}
                onClick={() => setActiveView('ports')}>
                <Network size={12} aria-hidden />
                <span>{COPY.ports}</span>
                {ports.length > 0 && <span className="ssh-dock-badge">{ports.length}</span>}
              </button>
            </div>
            <div className="ssh-dock-actions">
              <IconButton
                size="xs"
                icon={anyActive || ports.length > 0 || submitting ? ChevronDown : X}
                label={anyActive || ports.length > 0 || submitting ? COPY.hide : COPY.close}
                tooltip={anyActive || ports.length > 0 || submitting ? COPY.hide : COPY.close}
                onClick={exit}
              />
            </div>
          </div>
          <div className="ssh-dock-main">
            {tabs.map(tab => (
              <SshTerminalTabPane
                key={tab.key}
                computer={computer}
                api={api}
                initialWorkspace={tab.initialWorkspace}
                requestedProject={tab.key === activeView ? project : undefined}
                visible={activeView === tab.key}
                open={open}
                onStatusChange={next => handleStatusChange(tab.key, next)}
              />
            ))}
            {portsSection}
          </div>
        </div>
      </div>
    </section>
  )
}
