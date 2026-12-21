import '../../styles/lazy/terminal.css'
import { useEffect, useRef, useState } from 'react'
import type { Terminal as Xterm } from '@xterm/xterm'
import { Button, CopyButton, Dialog, IconButton, InlineNotice, TerminalGlyph, motionAllowed, watchMotion } from '@latch-code/ui'
import { ExternalLink, Unplug } from 'lucide-react'
import { ConfirmDialog } from '../../components/overlays.tsx'
import type { ComputerView, SshPort, SshTools } from '../../core/shell.ts'
import { defineCopy, useLocale } from '../../core/i18n.ts'
import { terminalTheme, watchTerminalTheme } from './theme.ts'
import { keyLeavesTerminal } from './model.ts'

const COPY = defineCopy(
  {
    title: (name: string) => `SSH · ${name}`,
    terminal: 'SSH 终端',
    start: '打开终端',
    restart: '重新打开',
    location: '启动目录',
    home: '用户主目录',
    hint: '命令在远端执行。收起后继续运行，结束终端会中断前台命令。',
    missing: '原项目已移除。请选择其他目录。',
    ports: '端口转发',
    port: '远端端口',
    forward: '转发',
    open: '在浏览器中打开',
    copy: '复制本机地址',
    remove: '停止转发',
    exit: '终端已退出',
    portsHint: '远端的 127.0.0.1 端口会映射到这台 Mac。本机程序可访问，离线、移除电脑或退出应用后关闭。',
    failed: '无法建立 SSH 连接。请在电脑设置中重新登录。',
    lost: '连接已中断。请检查远端状态后重新打开。',
    invalid: '输入 1 到 65535 之间的端口号。',
    protected: '不能转发这台电脑的 Latch 服务端口。',
    busy: '正在连接，请稍后再试。',
    existing: '此端口已转发。',
    portFailure: '未能操作该端口。请检查 SSH 连接后重试。',
    interrupted: '输入未送达。请查看终端后重试。',
    end: '结束 SSH 终端？',
    consequence: '关闭终端会中断正在执行的前台命令。已开启的端口转发会保留。',
    confirm: '结束终端',
    close: '关闭',
    hide: '收起',
    connecting: '正在连接…',
  },
  {
    title: (name: string) => `SSH · ${name}`,
    terminal: 'SSH terminal',
    start: 'Open terminal',
    restart: 'Reopen',
    location: 'Starting folder',
    home: 'Home directory',
    hint: 'Commands run remotely and continue when minimized. Ending the terminal interrupts foreground commands.',
    missing: 'The original project was removed. Choose another directory.',
    ports: 'Port forwarding',
    port: 'Remote port',
    forward: 'Forward',
    open: 'Open in browser',
    copy: 'Copy local URL',
    remove: 'Stop forwarding',
    exit: 'Terminal exited',
    portsHint:
      'Forward a remote loopback port to this Mac. Local apps can reach it until you disconnect, remove the computer or quit Latch.',
    failed: 'Could not establish SSH. Sign in again in Computers.',
    lost: 'Connection interrupted. Check the remote computer before reopening.',
    invalid: 'Enter a port from 1 to 65535.',
    protected: 'The Latch service port cannot be forwarded.',
    busy: 'Connecting. Try again shortly.',
    existing: 'This port is already forwarded.',
    portFailure: 'Could not change this port. Check the SSH connection and retry.',
    interrupted: 'Input was not delivered. Check the terminal before retrying.',
    end: 'End SSH terminal?',
    consequence: 'Closing interrupts the foreground command. Active port forwards will remain available.',
    confirm: 'End terminal',
    close: 'Close',
    hide: 'Minimize',
    connecting: 'Connecting…',
  },
)

export function SshToolsDialog({
  computer,
  project,
  api,
  onClose,
  open,
}: {
  computer: ComputerView
  project?: string | undefined
  api: SshTools
  onClose: (keep: boolean) => void
  open: boolean
}) {
  useLocale()
  const { hostId } = computer
  const [workspace, setWorkspace] = useState(project ?? '')
  const [ports, setPorts] = useState<SshPort[]>([])
  const [port, setPort] = useState('')
  const [problem, setProblem] = useState('')
  const [portProblem, setPortProblem] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [status, setStatus] = useState<'idle' | 'starting' | 'running' | 'ended'>('idle')
  const [ready, setReady] = useState(false)
  const [confirm, setConfirm] = useState(false)
  const instance = useRef<string | null>(null)
  const element = useRef<HTMLDivElement>(null)
  const terminal = useRef<Xterm | null>(null)
  const active = status === 'running' || status === 'starting'
  const online = computer.state === 'online' && computer.sshAllowed
  const missing = Boolean(workspace && !computer.projects?.some(item => item.id === workspace))
  const sequence = useRef(0)

  useEffect(() => {
    let mounted = true
    const stop = api.subscribe(event => {
      if (event.hostId !== hostId || event.type === 'show' || event.id !== instance.current) return
      if (event.type === 'output') {
        terminal.current?.write(event.bytes, () => {
          void api.ack(event.id, event.sequence)
        })
      } else {
        instance.current = null
        if (terminal.current) terminal.current.options.disableStdin = true
        setStatus('ended')
        setConfirm(false)
        if (event.code !== 0) setProblem(COPY.lost)
      }
    })
    const at = sequence.current
    void api
      .ports('list', hostId)
      .then(result => {
        if (mounted && result.ok && sequence.current === at) setPorts(result.ports)
      })
      .catch(() => {})
    return () => {
      mounted = false
      stop()
      const id = instance.current
      instance.current = null
      if (id) void api.close(id)
    }
  }, [api, hostId])

  useEffect(() => {
    if (!online) setPorts([])
  }, [online])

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

  const start = async () => {
    const screen = terminal.current
    if (!screen || instance.current || !online || missing) return
    const id = crypto.randomUUID()
    instance.current = id
    setStatus('starting')
    setProblem('')
    screen.reset()
    const result = await api.start(id, hostId, workspace || undefined, screen.cols, screen.rows).catch(() => undefined)
    if (instance.current !== id) {
      if (result?.ok) void api.close(id)
      return
    }
    if (!result?.ok) {
      instance.current = null
      setProblem(COPY.failed)
      setStatus('idle')
      return
    }
    setStatus('running')
    screen.options.disableStdin = false
    void api.size(id, screen.cols, screen.rows)
    screen.focus()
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
    setPortProblem('')
    sequence.current++
    try {
      const result = await api.ports(op, hostId, value)
      if (!result.ok)
        setPortProblem(result.error === 'busy' ? COPY.busy : result.error === 'ssh-protected-port' ? COPY.protected : COPY.portFailure)
      else {
        setPorts(result.ports)
        if (op === 'forward') setPort('')
      }
    } catch {
      setPortProblem(COPY.portFailure)
    } finally {
      setSubmitting(false)
    }
  }
  useEffect(() => {
    const screen = terminal.current
    if (screen) {
      screen.options.cursorBlink = open && status === 'running' && motionAllowed()
      if (open && status === 'running') screen.focus()
    }
  }, [open, status])
  const exit = () => {
    onClose(!!instance.current || ports.length > 0 || submitting)
  }
  return (
    <>
      <Dialog
        open={open}
        secure
        size="xl"
        title={COPY.title(computer.name)}
        className="ssh-tools"
        closeLabel={active || ports.length > 0 || submitting ? COPY.hide : COPY.close}
        onClose={exit}>
        <div className="ssh-tools-body" data-ssh-tools-panel="" data-status={status}>
          <section aria-label={COPY.terminal}>
            <div className="ssh-tools-bar">
              <strong>{COPY.terminal}</strong>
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
                <Button
                  size="sm"
                  variant="primary"
                  icon={TerminalGlyph}
                  disabled={!online || !ready || submitting || missing}
                  onClick={() => void start()}>
                  {status === 'ended' ? COPY.restart : COPY.start}
                </Button>
              )}
              {active && (
                <>
                  <Button size="sm" variant="secondary" onClick={exit}>
                    {COPY.hide}
                  </Button>
                  <Button size="sm" variant="ghost" onClick={() => setConfirm(true)}>
                    {COPY.confirm}
                  </Button>
                </>
              )}
            </div>
            <p role="status">
              {!online
                ? COPY.lost
                : missing && !active
                  ? COPY.missing
                  : status === 'ended'
                    ? COPY.exit
                    : status === 'starting'
                      ? COPY.connecting
                      : COPY.hint}
            </p>
            {problem && (
              <InlineNotice tone="error" onClose={() => setProblem('')}>
                {problem}
              </InlineNotice>
            )}
            <div className="login-terminal-screen ssh-terminal" hidden={status === 'idle'}>
              <div className="terminal-screen" ref={element} />
            </div>
          </section>
          <section aria-label={COPY.ports}>
            <form
              className="ssh-tools-bar"
              onSubmit={event => {
                event.preventDefault()
                void change('forward', Number(port))
              }}>
              <strong>{COPY.ports}</strong>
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
              <Button type="submit" size="sm" variant="secondary" disabled={!online || !port || submitting || status === 'starting'}>
                {COPY.forward}
              </Button>
            </form>
            <p>{COPY.portsHint}</p>
            {portProblem && (
              <InlineNotice tone="error" onClose={() => setPortProblem('')}>
                {portProblem}
              </InlineNotice>
            )}
            {ports.map(item => {
              const url = `http://127.0.0.1:${item.localPort}`
              return (
                <div key={item.remotePort} className="ssh-tools-bar" data-forwarded-port={item.remotePort}>
                  <code>
                    {item.remotePort} → {url}
                  </code>
                  <CopyButton size="xs" label={COPY.copy} text={url} />
                  <IconButton
                    size="sm"
                    label={COPY.open}
                    tooltip={COPY.open}
                    icon={ExternalLink}
                    onClick={() => void change('visit', item.remotePort)}
                  />
                  <IconButton
                    size="sm"
                    label={COPY.remove}
                    tooltip={COPY.remove}
                    icon={Unplug}
                    onClick={() => void change('remove', item.remotePort)}
                  />
                </div>
              )
            })}
          </section>
        </div>
      </Dialog>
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
    </>
  )
}
