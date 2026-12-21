'use strict'
// SSH tools belong to the local workbench. Remote pages may only request that the trusted
// local sheet be shown. They never receive a pty, a port number on this Mac, or terminal output.
const { spawn } = require('node:child_process')
const { createServer } = require('node:net')
const { lstat } = require('node:fs/promises')
const { settings, sshEnvironment } = require('./ssh-computers.cjs')
const { openSshPty, masterArgs } = require('./ssh-pty.cjs')
const CHANNEL = 'latch:computers:ssh-tool-event'
const PORT_LIMIT = 8
const SOCKET_LIMIT = 24
const validPort = value => Number.isInteger(value) && value > 0 && value <= 65535
const denied = { ok: false, error: 'forbidden' }
const closed = { ok: false, error: 'ssh-unreachable' }

// Bind the OS-assigned port only on IPv4 loopback. Each browser connection gets one direct-tcpip
// channel on the verified master. No forwarding directives from the person's ssh config are added.
async function forwardLoopback({ target, remotePort, master, active, recheck }) {
  const sockets = new Set()
  let stopped = false
  let refreshing
  const server = createServer({ pauseOnConnect: true }, socket => {
    socket.on('error', () => socket.destroy())
    if (stopped || !active() || sockets.size >= SOCKET_LIMIT) {
      socket.destroy()
      return
    }
    sockets.add(socket)
    socket.once('close', () => sockets.delete(socket))
    const serve = async () => {
      // OpenSSH expires an idle ControlMaster. Verify the identity again before replacing it.
      if (!(await lstat(master.path).catch(() => undefined))?.isSocket()) {
        refreshing ??= recheck().finally(() => {
          refreshing = undefined
        })
        const next = await refreshing
        if (!next || next.port === remotePort) {
          socket.destroy()
          return
        }
        master = next
      }
      if (stopped || !active() || socket.destroyed) {
        socket.destroy()
        return
      }
      const child = spawn(settings.sshPath, ['-T', '-W', `127.0.0.1:${remotePort}`, ...masterArgs(target, master.path)], {
        env: sshEnvironment(process.env),
        stdio: ['pipe', 'pipe', 'ignore'],
        windowsHide: true,
      })
      child.stdin.on('error', () => socket.destroy())
      child.stdout.on('error', () => socket.destroy())
      child.once('error', () => socket.destroy())
      child.once('close', () => socket.end())
      socket.once('close', () => {
        if (child.exitCode === null) child.kill()
      })
      socket.pipe(child.stdin)
      child.stdout.pipe(socket)
    }
    void serve().catch(() => socket.destroy())
  })
  function close() {
    if (stopped) return
    stopped = true
    server.close()
    for (const socket of sockets) socket.destroy()
  }
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject)
      resolve(undefined)
    })
  })
  server.on('error', close)
  const address = server.address()
  if (!address || typeof address === 'string') {
    close()
    throw new Error('Missing loopback listener')
  }
  return { localPort: address.port, remotePort, close }
}

function createSshTools({ binding, master, authorize, visit, openPty = openSshPty, forward = forwardLoopback }) {
  const sessions = new Map()
  const launches = new Map()
  const ports = new Map()
  const owners = new WeakSet()
  let disposed = false
  function valid(session) {
    return (
      !disposed
      && !session.cancelled
      && !session.owner.isDestroyed()
      && session.owner.mainFrame === session.frame
      && binding(session.hostId, session.projectId)?.sshTarget === session.sshTarget
    )
  }
  const send = (session, body) => {
    if (session.owner.isDestroyed() || session.owner.mainFrame !== session.frame) return
    session.owner.send(CHANNEL, { hostId: session.hostId, ...body })
  }
  function cleanup(owner) {
    // Navigation can reuse a main frame. Cancel authorizations already awaiting SSH as well.
    for (const pending of launches.values()) if (pending.owner === owner || !valid(pending)) pending.cancelled = true
    for (const item of [...ports.values(), ...sessions.values()]) {
      if (item.owner === owner || !valid(item)) item.close()
    }
  }
  function watch(owner) {
    if (owners.has(owner)) return
    owners.add(owner)
    owner.once('destroyed', () => cleanup(owner))
    owner.on('did-start-navigation', event => {
      if (event.isMainFrame && !event.isSameDocument) cleanup(owner)
    })
    owner.on('render-process-gone', () => cleanup(owner))
  }
  const list = (owner, hostId) =>
    [...ports.values()]
      .filter(item => item.owner === owner && item.hostId === hostId && valid(item))
      .map(({ localPort, remotePort }) => ({ localPort, remotePort }))
  async function invoke(owner, raw, gesture) {
    if (disposed || !raw || typeof raw !== 'object' || owner.isDestroyed()) return denied
    const { op, id, hostId, projectId, remotePort } = raw
    const live = sessions.get(id)
    if (!live && op === 'close' && typeof id === 'string') {
      for (const pending of launches.values()) {
        if (pending.id === id && pending.owner === owner && pending.frame === owner.mainFrame) {
          pending.cancelled = true
          send(pending, { type: 'exit', id, code: 0 })
          return { ok: true }
        }
      }
      return denied
    }
    if (live && live.owner === owner && live.frame === owner.mainFrame) {
      if (op === 'close') {
        live.close(0)
        return { ok: true }
      }
      if (!valid(live)) {
        live.close()
        return denied
      }
      if (op === 'input') return { ok: live.pty?.input(raw.bytes) === true }
      if (op === 'size') {
        live.pty?.resize(raw.cols, raw.rows)
        return { ok: true }
      }
      if (op === 'ack') {
        live.pty?.acknowledge(raw.sequence)
        return { ok: true }
      }
    }
    if (
      !/^[a-z2-7]{52}$/u.test(hostId)
      || (projectId !== undefined && (typeof projectId !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/u.test(projectId)))
    )
      return denied
    const current = binding(hostId, projectId)
    if (!current) return denied
    if (op === 'list') return { ok: true, ports: list(owner, hostId) }
    if (!gesture()) return { ok: false, error: 'gesture-required' }
    const key = `${hostId}:${remotePort}`
    const item = ports.get(key)
    if (op === 'remove' || op === 'visit') {
      if (!validPort(remotePort) || !item || item.owner !== owner || !valid(item)) return denied
      if (op === 'remove') item.close()
      else if (!(await visit(`http://127.0.0.1:${item.localPort}/`))) return denied
      return { ok: true, ports: list(owner, hostId) }
    }
    if (op !== 'start' && op !== 'forward') return denied
    if (op === 'start' && (typeof id !== 'string' || !/^[a-f0-9-]{36}$/u.test(id) || live || sessions.size >= 4)) return denied
    if (op === 'forward' && (!validPort(remotePort) || ports.size >= PORT_LIMIT || item)) return denied
    if (launches.has(hostId)) return { ok: false, error: 'busy' }
    const session = {
      owner,
      frame: owner.mainFrame,
      hostId,
      projectId,
      sshTarget: current.sshTarget,
      cancelled: false,
      id: op === 'start' ? id : undefined,
    }
    launches.set(hostId, session)
    watch(owner)
    try {
      if (!(await authorize()) || !valid(session)) return denied
      const recheck = () => master({ hostId, ...current })
      const verified = await recheck()
      if (!verified || !valid(session)) return closed
      if (op === 'forward') {
        if (!validPort(verified.port) || verified.port === remotePort) return { ok: false, error: 'ssh-protected-port' }
        const port = await forward({ target: current.sshTarget, remotePort, master: verified, active: () => valid(session), recheck })
        if (!valid(session) || ports.has(key) || ports.size >= PORT_LIMIT) {
          port.close()
          return denied
        }
        ports.set(key, {
          ...session,
          remotePort,
          localPort: port.localPort,
          close: () => {
            ports.delete(key)
            port.close()
          },
        })
        return { ok: true, ports: list(owner, hostId) }
      }
      if (sessions.has(id) || sessions.size >= 4) return denied
      // A started helper is not yet a remote shell. Do not let input race ssh's tty setup.
      let markReady = _value => {}
      const ready = new Promise(resolve => {
        markReady = resolve
      })
      const deadline = setTimeout(() => markReady(false), 15000)
      const terminal = {
        ...session,
        pty: /** @type {Awaited<ReturnType<typeof openSshPty>> | undefined} */ (undefined),
        close: (code = -1) => {
          if (sessions.get(id) !== terminal) return
          sessions.delete(id)
          markReady(false)
          terminal.pty?.close()
          send(session, { type: 'exit', id, code })
        },
      }
      sessions.set(id, terminal)
      try {
        const pty = await openPty({
          target: current.sshTarget,
          path: verified.path,
          hostId,
          projectId,
          cols: raw.cols,
          rows: raw.rows,
          onData: (bytes, sequence) => {
            if (sessions.get(id) === terminal && valid(session)) {
              markReady(true)
              send(session, { type: 'output', id, bytes, sequence })
            } else terminal.close()
          },
          onExit: code => {
            if (sessions.get(id) === terminal) {
              markReady(false)
              sessions.delete(id)
              send(session, { type: 'exit', id, code })
            }
          },
        })
        if (!valid(session) || sessions.get(id) !== terminal) {
          pty.close()
          return closed
        }
        terminal.pty = pty
        if (!(await ready) || !valid(session) || sessions.get(id) !== terminal) {
          terminal.close()
          return closed
        }
        return { ok: true }
      } catch {
        terminal.close()
        return closed
      } finally {
        clearTimeout(deadline)
      }
    } catch {
      return closed
    } finally {
      launches.delete(hostId)
    }
  }
  return {
    invoke,
    busy: hostId => launches.has(hostId) || [...sessions.values(), ...ports.values()].some(item => item.hostId === hostId),
    reconcile: () => cleanup(undefined),
    closeAll() {
      disposed = true
      cleanup(undefined)
    },
  }
}
module.exports = { createSshTools, forwardLoopback, CHANNEL }
