import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'

const { createSshTools, runControlForward, forwardLoopback } = createRequire(import.meta.url)('../src/ssh-tools.cjs') as {
  createSshTools(options: Record<string, unknown>): {
    invoke(owner: EventEmitter, request: unknown, gesture: () => boolean): Promise<Record<string, unknown>>
    busy(hostId: string): boolean
    reconcile(): void
    closeAll(): void
  }
  runControlForward(options: Record<string, unknown>): Promise<boolean>
  forwardLoopback(options: Record<string, unknown>): Promise<{ localPort: number; alive(): boolean; close(): Promise<boolean> }>
}
const { createOutputCoalescer, FRAME_LIMIT } = createRequire(import.meta.url)('../src/ssh-pty.cjs') as {
  createOutputCoalescer(options: {
    onFlush: (view: Uint8Array, sequence: number) => void
    coalesceBytes?: number
    maxFrameBytes?: number
    coalesceMs?: number
  }): { push(buf: Buffer): void; flush(): void; sent(): number }
  FRAME_LIMIT: number
}
const hostId = 'a'.repeat(52)
const projectId = 'workspace-2'
const port = 18424
function page() {
  return Object.assign(new EventEmitter(), { send: vi.fn(), mainFrame: {}, isDestroyed: () => false })
}
interface Driver {
  onData: (data: Uint8Array, sequence: number) => void
  onExit: (code: number) => void
}
function fixture() {
  const owner = page()
  const binding = vi.fn((target: string, project?: string) =>
    target === hostId && (!project || project === projectId) ? { sshTarget: 'build' } : undefined,
  )
  const authorize = vi.fn(async () => true)
  const master = vi.fn(async () => ({ port, path: '/fixture/control' }))
  const visit = vi.fn(async () => true)
  const pty = { input: vi.fn(() => true), acknowledge: vi.fn(), resize: vi.fn(), close: vi.fn() }
  const openPty = vi.fn(async (driver: Driver) => {
    driver.onData(Buffer.from('ready'), 1)
    return pty
  })
  const stop = vi.fn()
  const forward = vi.fn(async () => ({ localPort: 15372, close: stop }))
  const tools = createSshTools({ binding, master, authorize, visit, openPty, forward })
  const invoke = (body: Record<string, unknown>, gesture = true, sender = owner) => tools.invoke(sender, body, () => gesture)
  const id = randomUUID()
  return {
    tools,
    owner,
    invoke,
    binding,
    authorize,
    master,
    visit,
    pty,
    openPty,
    stop,
    forward,
    id,
    start: { op: 'start', hostId, id, projectId, cols: 80, rows: 28 },
    preview: { op: 'forward', hostId, remotePort: 8080 },
  }
}
describe('SSH tools on the trusted local workbench', () => {
  it('requires a bound project, real gesture, local permission and verified master', async () => {
    const { start, invoke, authorize, master, openPty, tools } = fixture()
    expect(await invoke({ ...start, projectId: 'other' })).toMatchObject({ ok: false })
    expect(await invoke(start, false)).toMatchObject({ ok: false, error: 'gesture-required' })
    expect(authorize).not.toHaveBeenCalled()
    authorize.mockResolvedValueOnce(false)
    expect(await invoke(start)).toMatchObject({ ok: false })
    expect(master).not.toHaveBeenCalled()
    master.mockRejectedValueOnce(new Error('not displayed'))
    expect(await invoke(start)).toEqual({ ok: false, error: 'ssh-unreachable' })
    expect(openPty).not.toHaveBeenCalled()
    expect(tools.busy(hostId)).toBe(false)
  })
  it('does not attach an in-flight launch to a replacement document, even with a reused main frame', async () => {
    const { owner, start, invoke, authorize, tools, master } = fixture()
    let complete!: (value: boolean) => void
    const pending = new Promise<boolean>(resolve => {
      complete = resolve
    })
    authorize.mockImplementationOnce(() => pending)
    const launch = invoke(start)
    expect(tools.busy(hostId)).toBe(true)
    expect(await invoke(start)).toMatchObject({ error: 'busy' })
    owner.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false })
    complete(true)
    expect(await launch).toMatchObject({ ok: false })
    expect(master).not.toHaveBeenCalled()
    expect(tools.busy(hostId)).toBe(false)
  })
  it('can cancel a shell while its connection is pending', async () => {
    const { owner, start, invoke, openPty, id } = fixture()
    const launch = invoke(start)
    expect(await invoke({ op: 'close', id }, false)).toEqual({ ok: true })
    expect(await launch).toMatchObject({ ok: false })
    expect(openPty).not.toHaveBeenCalled()
    expect(owner.send).toHaveBeenCalledWith(expect.any(String), { type: 'exit', hostId, id, code: 0 })
  })

  it('routes streams only to the owning document, closes on lost authority and drops late bytes', async () => {
    const { owner, start, invoke, binding, pty, tools, openPty, id } = fixture()
    expect(await invoke(start)).toEqual({ ok: true })
    expect(openPty).toHaveBeenCalledWith(expect.objectContaining({ projectId, hostId, target: 'build', path: '/fixture/control' }))
    expect(owner.send).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ type: 'output', hostId, id, sequence: 1 }))
    const input = { op: 'input', id, bytes: Buffer.from('word') }
    expect(await invoke(input, false, page())).toMatchObject({ ok: false })
    expect(pty.input).not.toHaveBeenCalled()
    expect(await invoke(input, false)).toEqual({ ok: true })
    await invoke({ op: 'size', id, cols: 128, rows: 40 }, false)
    await invoke({ op: 'ack', id, sequence: 1 }, false)
    expect(pty.resize).toHaveBeenCalledWith(128, 40)
    expect(pty.acknowledge).toHaveBeenCalledWith(1)
    owner.emit('did-start-navigation', { isMainFrame: true, isSameDocument: true })
    expect(tools.busy(hostId)).toBe(true)
    binding.mockReturnValue(undefined)
    tools.reconcile()
    expect(pty.close).toHaveBeenCalledTimes(1)
    expect(tools.busy(hostId)).toBe(false)
    openPty.mock.calls[0]![0].onData(Buffer.from('late'), 2)
    expect(owner.send).toHaveBeenCalledTimes(2)
    expect(await invoke(input, false)).toMatchObject({ ok: false })
  })
  it('ends a session cleanly when the remote shell fails before producing its first byte', async () => {
    const { start, invoke, openPty, pty, tools } = fixture()
    openPty.mockImplementationOnce(async driver => {
      driver.onExit(1)
      return pty
    })
    expect(await invoke(start)).toMatchObject({ ok: false, error: 'ssh-unreachable' })
    expect(tools.busy(hostId)).toBe(false)
    expect(pty.close).toHaveBeenCalledOnce()
  })
  it('never forwards the Host itself or a renderer-provided address and stops all listeners on reload', async () => {
    const { preview, invoke, owner, visit, forward, stop, tools } = fixture()
    expect(await invoke({ ...preview, remotePort: port })).toMatchObject({ error: 'ssh-protected-port' })
    for (const remotePort of [0, -1, 65536, 1.5, '8080']) expect(await invoke({ ...preview, remotePort })).toMatchObject({ ok: false })
    expect(forward).not.toHaveBeenCalled()
    expect(await invoke(preview)).toEqual({ ok: true, ports: [{ localPort: 15372, remotePort: 8080 }] })
    expect((await invoke({ hostId, op: 'list' }, false, page())).ports).toEqual([])
    const open = { ...preview, op: 'visit', url: 'https://other.invalid/' }
    expect(await invoke(open, false)).toMatchObject({ ok: false })
    expect(await invoke(open, true, page())).toMatchObject({ ok: false })
    expect(visit).not.toHaveBeenCalled()
    visit.mockResolvedValueOnce(false)
    expect(await invoke(open)).toMatchObject({ ok: false })
    expect(await invoke(open)).toMatchObject({ ok: true })
    expect(visit).toHaveBeenCalledWith('http://127.0.0.1:15372/')
    owner.emit('render-process-gone')
    expect(stop).toHaveBeenCalledOnce()
    expect(tools.busy(hostId)).toBe(false)
    tools.closeAll()
    expect(await invoke(preview)).toMatchObject({ ok: false })
  })

  it.skipIf(process.platform === 'win32')(
    'drops expired forwards without visiting a reused port or cancelling a successor master',
    async () => {
      const directory = await mkdtemp(join(tmpdir(), 'latch-ctl-'))
      const path = join(directory, 'm')
      const socket = createServer()
      const replacement = createServer()
      const spawnProcess = vi.fn(() => {
        const child = new EventEmitter()
        queueMicrotask(() => child.emit('close', 0))
        return child
      })
      try {
        await new Promise<void>(resolve => socket.listen(path, resolve))
        const forwarding = await forwardLoopback({
          master: { path, port },
          target: 'build',
          remotePort: 8080,
          active: () => true,
          spawnProcess,
        })
        const { preview, invoke, tools, forward, visit } = fixture()
        forward.mockResolvedValueOnce({ ...forwarding, close: vi.fn(forwarding.close) })
        expect(await invoke(preview)).toMatchObject({ ok: true })
        expect(tools.busy(hostId)).toBe(true)
        await new Promise<void>(resolve => socket.close(() => resolve()))
        await new Promise<void>(resolve => replacement.listen(path, resolve))
        expect(forwarding.alive()).toBe(false)
        expect(tools.busy(hostId)).toBe(false)
        expect(await invoke({ op: 'list', hostId }, false)).toEqual({ ok: true, ports: [] })
        expect(await invoke({ ...preview, op: 'visit' })).toMatchObject({ ok: false })
        expect(visit).not.toHaveBeenCalled()
        expect(await forwarding.close()).toBe(true)
        expect(spawnProcess).toHaveBeenCalledTimes(1)
        expect(await invoke(preview)).toMatchObject({ ok: true })
        tools.closeAll()
      } finally {
        for (const server of [socket, replacement]) if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()))
        await rm(directory, { force: true, recursive: true })
      }
    },
  )

  it('says that the table is full instead of blaming the connection when the ninth terminal or port is asked for', async () => {
    const { invoke, start, forward } = fixture()
    let next = 15_000
    forward.mockImplementation(async () => ({ localPort: next++, close: vi.fn() }))
    for (let index = 0; index < 8; index++) {
      expect(await invoke({ ...start, id: randomUUID() })).toMatchObject({ ok: true })
      expect(await invoke({ op: 'forward', hostId, remotePort: 9000 + index })).toMatchObject({ ok: true })
    }
    expect(await invoke({ ...start, id: randomUUID() })).toEqual({ ok: false, error: 'ssh-session-limit' })
    const full = await invoke({ op: 'forward', hostId, remotePort: 9100 })
    expect(full).toMatchObject({ ok: false, error: 'ssh-port-limit' })
    expect((full as { ports: unknown[] }).ports).toHaveLength(8)
  })

  it('uses OpenSSH ControlMaster -O forward / -O cancel with -F /dev/null and allows multiple terminal tabs per host', async () => {
    const calls: string[][] = []
    const spawnProcess = vi.fn((_bin: string, args: string[]) => {
      calls.push(args)
      const child = new EventEmitter()
      queueMicrotask(() => child.emit('close', 0))
      return child
    })
    const okForward = await runControlForward({
      parsed: { destination: 'dev@box.example', port: 2222 },
      controlPath: '/tmp/latch-ctl/m',
      operation: 'forward',
      localPort: 45123,
      remotePort: 5173,
      spawnProcess,
    })
    expect(okForward).toBe(true)
    expect(calls[0]).toEqual([
      '-O',
      'forward',
      '-S',
      '/tmp/latch-ctl/m',
      '-F',
      '/dev/null',
      '-o',
      'ProxyCommand=/usr/bin/false',
      '-o',
      'ClearAllForwardings=no',
      '-o',
      'ExitOnForwardFailure=yes',
      '-p',
      '2222',
      '-L',
      '127.0.0.1:45123:127.0.0.1:5173',
      '--',
      'dev@box.example',
    ])

    const { invoke, start, openPty, preview, stop } = fixture()
    const tab2 = { ...start, id: randomUUID() }
    expect(await invoke(start)).toEqual({ ok: true })
    expect(await invoke(tab2)).toEqual({ ok: true })
    expect(openPty).toHaveBeenCalledTimes(2)

    // Stopping a forwarded port keeps the entry when cancel fails, then removes it once confirmed.
    stop.mockResolvedValueOnce(false).mockResolvedValueOnce(true)
    expect(await invoke(preview)).toEqual({ ok: true, ports: [{ localPort: 15372, remotePort: 8080 }] })
    expect(await invoke({ ...preview, op: 'remove' })).toEqual({
      ok: false,
      error: 'ssh-port-stop-failed',
      ports: [{ localPort: 15372, remotePort: 8080 }],
    })
    expect((await invoke({ hostId, op: 'list' }, false)).ports).toEqual([{ localPort: 15372, remotePort: 8080 }])
    expect(await invoke({ ...preview, op: 'remove' })).toEqual({ ok: true, ports: [] })
  })

  it('never emits a coalesced terminal frame above 65,536 bytes and delivers exact byte-for-byte sequences', () => {
    const received: Array<{ bytes: Buffer; seq: number }> = []
    const coalescer = createOutputCoalescer({
      onFlush(view, seq) {
        expect(view.byteLength).toBeLessThanOrEqual(FRAME_LIMIT)
        received.push({ bytes: Buffer.from(view), seq })
      },
    })
    const f1 = Buffer.from([0x41])
    const f2 = Buffer.alloc(1024, 0x42)
    const f3 = Buffer.alloc(65_536, 0x43)
    const f4 = Buffer.alloc(70_000, 0x44)
    coalescer.push(f1)
    coalescer.push(f2)
    coalescer.push(f3)
    coalescer.push(f4)
    coalescer.flush()

    const expected = Buffer.concat([f1, f2, f3, f4])
    const actual = Buffer.concat(received.map(item => item.bytes))
    expect(actual.equals(expected)).toBe(true)
    expect(received.at(-1)?.seq).toBe(expected.length)
    let running = 0
    for (const item of received) {
      running += item.bytes.length
      expect(item.seq).toBe(running)
    }
  })

  it('retains orphaned port records when automatic reload cleanup fails, isolates the old page, and recovers once cancel succeeds', async () => {
    const { preview, invoke, owner, stop, tools } = fixture()
    stop.mockResolvedValueOnce(false).mockResolvedValueOnce(true)
    expect(await invoke(preview)).toEqual({ ok: true, ports: [{ localPort: 15372, remotePort: 8080 }] })

    // Window reloads while `-O cancel` fails: old owner is isolated, main retains the pending record so busy stays true.
    owner.emit('render-process-gone')
    await Promise.resolve()
    expect(stop).toHaveBeenCalledTimes(1)
    expect(tools.busy(hostId)).toBe(true)

    // Reloaded authorized page on the same host sees the lingering port and can retry cancelling it cleanly.
    const reloadedOwner = page()
    expect((await invoke({ hostId, op: 'list' }, false, reloadedOwner)).ports).toEqual([{ localPort: 15372, remotePort: 8080 }])
    expect(await invoke({ ...preview, op: 'remove' }, true, reloadedOwner)).toEqual({ ok: true, ports: [] })
    expect(tools.busy(hostId)).toBe(false)
  })

  it('registers and retries cancelling a port forward if the page reloads right as establishment completes (A4)', async () => {
    const { preview, invoke, owner, stop, forward, tools } = fixture()
    let releaseForward!: (port: { localPort: number; remotePort: number; close: typeof stop }) => void
    forward.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          releaseForward = resolve
        }),
    )
    stop.mockResolvedValueOnce(false).mockResolvedValueOnce(true)

    const inFlight = invoke(preview)
    await vi.waitFor(() => expect(forward).toHaveBeenCalledTimes(1))
    // Page reloads BEFORE `forward(...)` finishes establishing the listener.
    owner.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false })
    releaseForward({ localPort: 19001, remotePort: 8080, close: stop })

    expect(await inFlight).toEqual({ ok: false, error: 'forbidden' })
    expect(stop).toHaveBeenCalledTimes(1)
    // Because the first cancel returned false, main MUST keep the orphaned port managed (`busy === true`).
    expect(tools.busy(hostId)).toBe(true)

    // Reloaded page sees it and manually cancels it cleanly.
    const reloadedOwner = page()
    expect((await invoke({ hostId, op: 'list' }, false, reloadedOwner)).ports).toEqual([{ localPort: 19001, remotePort: 8080 }])
    expect(await invoke({ ...preview, op: 'remove' }, true, reloadedOwner)).toEqual({ ok: true, ports: [] })
    expect(stop).toHaveBeenCalledTimes(2)
    expect(tools.busy(hostId)).toBe(false)
  })

  it('hands off to automatic orphan retry if the page reloads while a manual port remove is in flight and later fails (S7)', async () => {
    vi.useFakeTimers()
    try {
      const { preview, invoke, owner, stop, tools } = fixture()
      let resolveManualStop!: (ok: boolean) => void
      stop
        .mockImplementationOnce(
          () =>
            new Promise<boolean>(resolve => {
              resolveManualStop = resolve
            }),
        )
        .mockResolvedValueOnce(true)

      expect(await invoke(preview)).toEqual({ ok: true, ports: [{ localPort: 15372, remotePort: 8080 }] })
      const removing = invoke({ ...preview, op: 'remove' })
      await Promise.resolve()
      expect(stop).toHaveBeenCalledTimes(1)

      // Page reloads/crashes WHILE manual remove is still in flight.
      owner.emit('render-process-gone')
      // The in-flight manual `-O cancel` then fails!
      resolveManualStop(false)
      expect(await removing).toMatchObject({ ok: false, error: 'ssh-port-stop-failed' })
      expect(tools.busy(hostId)).toBe(true)

      // Automatic orphan retry MUST fire without any further user action and clear the leaked forward.
      await vi.advanceTimersByTimeAsync(2_100)
      expect(stop).toHaveBeenCalledTimes(2)
      expect(tools.busy(hostId)).toBe(false)
    } finally {
      vi.useRealTimers()
    }
  })

  it('never crashes in reconcile() after a failed orphan port cancel and avoids overlapping cancels (R5 P1 #3)', async () => {
    const { preview, invoke, owner, stop, tools } = fixture()
    let resolveSecondStop!: (ok: boolean) => void
    stop
      .mockResolvedValueOnce(false)
      .mockImplementationOnce(
        () =>
          new Promise<boolean>(resolve => {
            resolveSecondStop = resolve
          }),
      )
      .mockResolvedValueOnce(true)

    expect(await invoke(preview)).toEqual({ ok: true, ports: [{ localPort: 15372, remotePort: 8080 }] })
    // Orphan the forward while first `-O cancel` fails.
    owner.emit('render-process-gone')
    await new Promise(resolve => setImmediate(resolve))
    expect(stop).toHaveBeenCalledTimes(1)
    expect(tools.busy(hostId)).toBe(true)

    // Calling reconcile() (as main.cjs `onChange` does) MUST NOT throw `item.retryOrphan is not a function`.
    expect(() => tools.reconcile()).not.toThrow()
    expect(stop).toHaveBeenCalledTimes(2)

    // A second reconcile() while cancel #2 is still in flight MUST NOT spawn overlapping cancel #3.
    expect(() => tools.reconcile()).not.toThrow()
    expect(stop).toHaveBeenCalledTimes(2)

    resolveSecondStop(true)
    await new Promise(resolve => setImmediate(resolve))
    expect(tools.busy(hostId)).toBe(false)
  })
})
