import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { createRequire } from 'node:module'
import { describe, expect, it, vi } from 'vitest'

const { createSshTools } = createRequire(import.meta.url)('../src/ssh-tools.cjs') as {
  createSshTools(options: Record<string, unknown>): {
    invoke(owner: EventEmitter, request: unknown, gesture: () => boolean): Promise<Record<string, unknown>>
    busy(hostId: string): boolean
    reconcile(): void
    closeAll(): void
  }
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
})
