'use strict'
// SSH tools belong to the local workbench. Remote pages may only request that the trusted
// local dock/sheet be shown. They never receive a pty, a port number on this Mac, or terminal output.
const { spawn } = require('node:child_process')
const { lstatSync } = require('node:fs')
const { createServer } = require('node:net')
const { lstat } = require('node:fs/promises')
const { parseSshTarget, settings, sshEnvironment } = require('./ssh-computers.cjs')
const { openSshPty } = require('./ssh-pty.cjs')
const CHANNEL = 'latch:computers:ssh-tool-event'
const PORT_LIMIT = 8
const SESSION_LIMIT = 8
const FORWARD_TIMEOUT_MS = 5_000
const validPort = value => Number.isInteger(value) && value > 0 && value <= 65535
const denied = { ok: false, error: 'forbidden' }
const closed = { ok: false, error: 'ssh-unreachable' }

/** Reserves a free ephemeral loopback port on 127.0.0.1 so ControlMaster can bind it cleanly. */
async function pickLoopbackPort() {
  const probe = createServer()
  try {
    await new Promise((resolve, reject) => {
      probe.once('error', reject)
      probe.listen(0, '127.0.0.1', () => {
        probe.off('error', reject)
        resolve(undefined)
      })
    })
    const address = probe.address()
    if (!address || typeof address === 'string' || !validPort(address.port)) throw new Error('Missing loopback port')
    return address.port
  } finally {
    await new Promise(resolve => probe.close(() => resolve(undefined)))
  }
}

/** Runs an OpenSSH ControlMaster `-O forward` or `-O cancel` for a single IPv4 loopback tunnel. */
function runControlForward({ parsed, controlPath, operation, localPort, remotePort, spawnProcess = spawn }) {
  const args = [
    '-O',
    operation,
    '-S',
    controlPath,
    '-F',
    '/dev/null',
    '-o',
    'ProxyCommand=/usr/bin/false',
    '-o',
    'ClearAllForwardings=no',
    '-o',
    'ExitOnForwardFailure=yes',
    ...(parsed.port !== undefined ? ['-p', String(parsed.port)] : []),
    '-L',
    `127.0.0.1:${localPort}:127.0.0.1:${remotePort}`,
    '--',
    parsed.destination,
  ]
  return new Promise(resolve => {
    let child
    try {
      child = spawnProcess(settings.sshPath, args, {
        stdio: 'ignore',
        env: sshEnvironment(process.env),
        windowsHide: true,
        timeout: FORWARD_TIMEOUT_MS,
        killSignal: 'SIGKILL',
      })
    } catch {
      resolve(false)
      return
    }
    child.once('error', () => resolve(false))
    child.once('close', code => resolve(code === 0))
  })
}

/**
 * Native zero-fork loopback forwarding via OpenSSH ControlMaster (`-O forward` / `-O cancel`): all concurrent TCP
 * streams (HTTP/2, HMR, WebSockets) multiplex directly inside the single verified ControlMaster process without
 * spawning `ssh -W` per connection. No forwarding directives from `~/.ssh/config` are read (`-F /dev/null`).
 */
async function forwardLoopback({ target, remotePort, master, active, recheck, spawnProcess = spawn }) {
  const parsed = parseSshTarget(target)
  if (!parsed) throw new Error('Invalid SSH target')
  let activeMaster = master
  let socket = await lstat(activeMaster.path).catch(() => undefined)
  if (!socket?.isSocket()) {
    const next = await recheck()
    if (!next || next.port === remotePort) throw new Error('SSH master unavailable')
    activeMaster = next
    socket = await lstat(next.path)
    if (!socket.isSocket()) throw new Error('SSH master unavailable')
  }
  // ControlPersist can expire while the ports view is hidden. A successor at the same path owns different listeners.
  const alive = () => {
    try {
      const current = lstatSync(activeMaster.path, { throwIfNoEntry: false })
      return Boolean(
        current?.isSocket() && current.dev === socket.dev && current.ino === socket.ino && current.birthtimeMs === socket.birthtimeMs,
      )
    } catch {
      // An I/O error does not establish that the listener is gone.
      return true
    }
  }
  if (!active()) throw new Error('SSH session inactive')
  let boundPort
  for (let attempt = 0; attempt < 3; attempt++) {
    const candidate = await pickLoopbackPort()
    if (!active() || !alive()) throw new Error('SSH master unavailable')
    const ok = await runControlForward({
      parsed,
      controlPath: activeMaster.path,
      operation: 'forward',
      localPort: candidate,
      remotePort,
      spawnProcess,
    })
    if (ok) {
      boundPort = candidate
      break
    }
  }
  if (boundPort === undefined) throw new Error('SSH port forward failed')
  let stopped = false
  let closing
  async function close() {
    if (stopped || !alive()) return true
    if (closing) return closing
    closing = (async () => {
      const ok = await runControlForward({
        parsed,
        controlPath: activeMaster.path,
        operation: 'cancel',
        localPort: boundPort,
        remotePort,
        spawnProcess,
      })
      // If `-O cancel` failed only because the control master socket is already gone, the forward is also gone.
      const confirmedGone = ok || !alive()
      if (confirmedGone) stopped = true
      return confirmedGone
    })().finally(() => {
      closing = undefined
    })
    return closing
  }
  return { localPort: boundPort, remotePort, close, alive }
}

function createSshTools({ binding, master, authorize, visit, openPty = openSshPty, forward = forwardLoopback }) {
  const sessions = new Map()
  const launches = new Map()
  const ports = new Map()
  const owners = new WeakSet()
  let orphanSeq = 0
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
    if (!session.owner || session.owner.isDestroyed() || session.owner.mainFrame !== session.frame) return
    session.owner.send(CHANNEL, { hostId: session.hostId, ...body })
  }
  function pruneExpiredPorts() {
    for (const [key, port] of ports) {
      if (port.alive?.() === false) {
        port.clearRetry()
        ports.delete(key)
      }
    }
  }
  function cleanup(owner) {
    // Navigation can reuse a main frame. Cancel authorizations already awaiting SSH as well.
    for (const pending of launches.values()) if (pending.owner === owner || !valid(pending)) pending.cancelled = true
    for (const item of [...sessions.values()]) {
      if (item.owner === owner || !valid(item)) item.close()
    }
    for (const item of [...ports.values()]) {
      if (item.orphaned) {
        if (!disposed && !item.stopping) void item.stopOnce()
        continue
      }
      if (item.owner === owner || !valid(item)) {
        item.orphan()
      }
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
      .filter(item => item.hostId === hostId && ((item.owner === owner && valid(item)) || item.orphaned))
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
    if (op !== 'start') pruneExpiredPorts()
    if (op === 'list') return { ok: true, ports: list(owner, hostId) }
    if (!gesture()) return { ok: false, error: 'gesture-required' }
    const key = `${hostId}:${remotePort}`
    const item = ports.get(key)
    if (op === 'remove' || op === 'visit') {
      const owned = Boolean(item && item.owner === owner && valid(item))
      const recoverableOrphan = Boolean(op === 'remove' && item && item.orphaned)
      if (!validPort(remotePort) || (!owned && !recoverableOrphan)) return denied
      if (op === 'remove') {
        // If an automatic orphan cleanup attempt is already in flight, wait for it before rejecting or retrying.
        if (item.orphaned && item.stoppingPromise) {
          await item.stoppingPromise
          if (!ports.has(key)) return { ok: true, ports: list(owner, hostId) }
        }
        if (item.stopping) return { ok: false, error: 'busy' }
        const stopped = await item.stopOnce()
        if (!stopped) return { ok: false, error: 'ssh-port-stop-failed', ports: list(owner, hostId) }
      } else if (!(await visit(`http://127.0.0.1:${item.localPort}/`))) return denied
      return { ok: true, ports: list(owner, hostId) }
    }
    if (op !== 'start' && op !== 'forward') return denied
    if (op === 'start' && (typeof id !== 'string' || !/^[a-f0-9-]{36}$/u.test(id) || live)) return denied
    if (op === 'forward' && (!validPort(remotePort) || item)) return denied
    // A full table is not a broken connection: say so, or the person goes looking for an SSH problem that is not there.
    if (op === 'start' && sessions.size >= SESSION_LIMIT) return { ok: false, error: 'ssh-session-limit' }
    if (op === 'forward' && ports.size >= PORT_LIMIT) return { ok: false, error: 'ssh-port-limit', ports: list(owner, hostId) }
    const launchKey = op === 'start' ? `term:${hostId}:${id}` : `port:${hostId}:${remotePort}`
    if (launches.has(launchKey) || (op === 'start' && [...launches.values()].some(p => p.hostId === hostId && p.id === id)))
      return { ok: false, error: 'busy' }
    const session = {
      owner,
      frame: owner.mainFrame,
      hostId,
      projectId,
      sshTarget: current.sshTarget,
      cancelled: false,
      id: op === 'start' ? id : undefined,
    }
    launches.set(launchKey, session)
    watch(owner)
    try {
      if (!(await authorize()) || !valid(session)) return denied
      const recheck = () => master({ hostId, ...current })
      const verified = await recheck()
      if (!verified || !valid(session)) return closed
      if (op === 'forward') {
        if (!validPort(verified.port) || verified.port === remotePort) return { ok: false, error: 'ssh-protected-port' }
        const port = await forward({ target: current.sshTarget, remotePort, master: verified, active: () => valid(session), recheck })
        const makeManagedPort = (mapKey, baseSession) => {
          let retryTimer
          let retryDelay = 2000
          const clearRetry = () => {
            if (retryTimer !== undefined) {
              clearTimeout(retryTimer)
              retryTimer = undefined
            }
          }
          const finalizeRemoved = () => {
            clearRetry()
            if (ports.get(mapKey) === entry) ports.delete(mapKey)
          }
          const stop = () => {
            let raw
            try {
              raw = port.close()
            } catch {
              return Promise.resolve(false)
            }
            if (raw && typeof raw.then === 'function') {
              return raw
                .then(ok => {
                  if (ok !== false) {
                    finalizeRemoved()
                    return true
                  }
                  return false
                })
                .catch(() => false)
            }
            if (raw !== false) {
              finalizeRemoved()
              return Promise.resolve(true)
            }
            return Promise.resolve(false)
          }
          const scheduleOrphanRetry = () => {
            if (disposed || ports.get(mapKey) !== entry || !entry.orphaned || retryTimer !== undefined) return
            const wait = retryDelay
            retryDelay = Math.min(30_000, retryDelay * 2)
            retryTimer = setTimeout(() => {
              retryTimer = undefined
              if (disposed || ports.get(mapKey) !== entry || entry.stopping) return
              void entry.stopOnce()
            }, wait)
            retryTimer.unref?.()
          }
          const entry = {
            ...baseSession,
            remotePort,
            localPort: port.localPort,
            alive: port.alive,
            stopping: false,
            stoppingPromise: /** @type {Promise<boolean> | undefined} */ (undefined),
            orphaned: false,
            stop,
            stopOnce: () => {
              clearRetry()
              entry.stopping = true
              const attempt = stop().then(ok => {
                entry.stopping = false
                if (entry.stoppingPromise === attempt) entry.stoppingPromise = undefined
                // Unify manual remove and orphan cleanup: if the page reloaded/closed while a manual stop was
                // in flight and the cancel failed, hand off seamlessly to bounded automatic retry.
                if (!ok && entry.orphaned && !disposed && ports.get(mapKey) === entry) {
                  scheduleOrphanRetry()
                }
                return ok
              })
              entry.stoppingPromise = attempt
              return attempt
            },
            orphan: () => {
              // Isolate the old/revoked page immediately while keeping the record until cancel is confirmed or master exits.
              entry.orphaned = true
              entry.owner = null
              entry.frame = null
              if (entry.stopping) return
              void entry.stopOnce()
            },
            clearRetry,
          }
          ports.set(mapKey, entry)
          return entry
        }
        // Even if the page reloaded/closed right as forward established, register it under main-process management
        // so cancel retries until confirmed or master exits, and `busy(hostId)` stays accurate.
        if (!valid(session) || ports.has(key) || ports.size >= PORT_LIMIT) {
          const orphanKey = ports.has(key) ? `${key}#orphan-${++orphanSeq}` : key
          const orphanEntry = makeManagedPort(orphanKey, session)
          orphanEntry.orphan()
          return denied
        }
        makeManagedPort(key, session)
        return { ok: true, ports: list(owner, hostId) }
      }
      if (sessions.has(id) || sessions.size >= SESSION_LIMIT) return denied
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
      launches.delete(launchKey)
    }
  }
  return {
    invoke,
    busy: hostId => {
      pruneExpiredPorts()
      return [...launches.values(), ...sessions.values(), ...ports.values()].some(item => item.hostId === hostId)
    },
    reconcile: () => cleanup(undefined),
    closeAll() {
      disposed = true
      for (const item of ports.values()) item.clearRetry?.()
      cleanup(undefined)
    },
  }
}
module.exports = { createSshTools, forwardLoopback, runControlForward, CHANNEL }
