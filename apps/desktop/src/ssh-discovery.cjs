'use strict'
const { spawn } = require('node:child_process')
const { hostname: osHostname, userInfo } = require('node:os')
const { validSshTarget } = require('./ssh-computers.cjs')

const USER_NAME = /^[A-Za-z0-9._][A-Za-z0-9._-]{0,63}$/u
const BONJOUR_HOST = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.local$/iu
const BROWSE_LINE = /^\s*\S+\s+(Add|Rmv)\s+\d+\s+(\d+)\s+(\S+)\s+(_ssh\._tcp\.?)\s+(.+?)\s*$/u
const LOOKUP_LINE = /\bcan be reached at\s+([A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.local)\.?[:.](\d{1,5})\b/iu
const DISCOVERY_LIMIT = 16
const CONCURRENT_LOOKUPS = 4

function baseHostLabel(hostName) {
  return typeof hostName === 'string'
    ? hostName
        .trim()
        .replace(/\.+$/u, '')
        .replace(/\.local$/iu, '')
        .toLowerCase()
    : ''
}

/**
 * Parses one output line of `/usr/bin/dns-sd -B _ssh._tcp local.`, preserving `interfaceIndex` so dual-interface Macs
 * (`en0` + `en1` / `awdl0`) stay visible until the last active interface removes the service.
 * @param {string} line
 * @returns {{ action: 'Add' | 'Rmv', interfaceIndex: string, domain: string, instanceName: string } | undefined}
 */
function parseDnsSdBrowseLine(line) {
  if (typeof line !== 'string' || line.length > 512) return undefined
  const match = BROWSE_LINE.exec(line)
  if (!match) return undefined
  const action = /** @type {'Add' | 'Rmv'} */ (match[1])
  const interfaceIndex = match[2]
  const domain = match[3].replace(/\.+$/u, '') || 'local'
  const instanceName = match[5].trim()
  if (!instanceName || [...instanceName].length > 64 || /[\p{C}]/u.test(instanceName)) return undefined
  return { action, interfaceIndex, domain, instanceName }
}

/**
 * Parses the target line of `/usr/bin/dns-sd -L <instance> _ssh._tcp local.`.
 * @param {string} line
 * @returns {{ hostName: string, port: number } | undefined}
 */
function parseDnsSdLookupLine(line) {
  if (typeof line !== 'string' || line.length > 512) return undefined
  const match = LOOKUP_LINE.exec(line)
  if (!match) return undefined
  const hostName = match[1].replace(/\.+$/u, '')
  const port = Number(match[2])
  if (!BONJOUR_HOST.test(hostName) || !Number.isInteger(port) || port < 1 || port > 65535) return undefined
  return { hostName, port }
}

/**
 * Builds a validated SSH target (`user@host.local[:port]`) for a resolved Bonjour host.
 * @param {{ hostName: string, port: number, username?: string }} input
 * @returns {{ hostName: string, port: number, target: string } | undefined}
 */
function buildDiscoveredSshTarget({ hostName, port, username }) {
  if (typeof hostName !== 'string') return undefined
  const cleanHost = hostName.trim().replace(/\.+$/u, '')
  if (!BONJOUR_HOST.test(cleanHost)) return undefined
  if (!Number.isInteger(port) || port < 1 || port > 65535) return undefined
  const userPrefix = typeof username === 'string' && USER_NAME.test(username) ? `${username}@` : ''
  const portSuffix = port === 22 ? '' : `:${port}`
  const target = `${userPrefix}${cleanHost}${portSuffix}`
  if (!validSshTarget(target)) return undefined
  return { hostName: cleanHost, port, target }
}

/**
 * On-demand Bonjour `_ssh._tcp` discovery for macOS. Spawns `dns-sd` strictly while at least one subscriber is open
 * (when the user opens「添加电脑」) and terminates all `dns-sd` child processes immediately when closed.
 * @param {{
 *   platform?: NodeJS.Platform,
 *   dnsSdPath?: string,
 *   spawnProcess?: typeof spawn,
 *   getUsername?: () => string,
 *   getHostname?: () => string,
 *   lookupTimeoutMs?: number,
 *   maxLifetimeMs?: number,
 * }} [options]
 */
function createSshDiscovery({
  platform = process.platform,
  dnsSdPath = '/usr/bin/dns-sd',
  spawnProcess = spawn,
  getUsername = () => userInfo().username,
  getHostname = osHostname,
  lookupTimeoutMs = 2_500,
  maxLifetimeMs = 60_000,
} = {}) {
  /** @type {Set<(hosts: Array<{ name: string, hostName: string, port: number, target: string }>) => void>} */
  const listeners = new Set()
  /** @type {Map<string, { name: string, hostName: string, port: number, target: string }>} */
  const resolvedByInstance = new Map()
  /** @type {Map<string, Set<string>>} */
  const interfacesByInstance = new Map()
  /** @type {string[]} */
  const lookupQueue = []
  /** @type {Map<string, { kill: () => void }>} */
  const activeLookups = new Map()
  /** @type {import('node:child_process').ChildProcess | undefined} */
  let browserChild
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let lifetimeTimer
  let sessionSelfBase = ''
  let sessionUsername = ''

  function currentList() {
    const byHost = new Map()
    for (const item of resolvedByInstance.values()) {
      const key = item.hostName.toLowerCase()
      if (!byHost.has(key)) byHost.set(key, item)
    }
    return [...byHost.values()].sort((a, b) => a.name.localeCompare(b.name)).slice(0, DISCOVERY_LIMIT)
  }

  function emit() {
    const snapshot = currentList()
    for (const listener of listeners) {
      try {
        listener(snapshot)
      } catch {}
    }
  }

  function killChild(child) {
    if (!child) return
    try {
      child.stdout?.destroy()
    } catch {}
    try {
      child.kill('SIGTERM')
    } catch {}
  }

  function teardown() {
    if (lifetimeTimer !== undefined) {
      clearTimeout(lifetimeTimer)
      lifetimeTimer = undefined
    }
    killChild(browserChild)
    browserChild = undefined
    for (const lookup of activeLookups.values()) lookup.kill()
    activeLookups.clear()
    lookupQueue.length = 0
    interfacesByInstance.clear()
    resolvedByInstance.clear()
  }

  function pumpLookups() {
    if (!browserChild) return
    while (activeLookups.size < CONCURRENT_LOOKUPS && lookupQueue.length > 0) {
      const instanceName = lookupQueue.shift()
      if (
        !instanceName
        || !interfacesByInstance.has(instanceName)
        || activeLookups.has(instanceName)
        || resolvedByInstance.has(instanceName)
      )
        continue
      let child
      try {
        child = spawnProcess(dnsSdPath, ['-L', instanceName, '_ssh._tcp', 'local.'], {
          env: { PATH: '/usr/bin:/bin' },
          stdio: ['ignore', 'pipe', 'ignore'],
        })
      } catch {
        continue
      }
      let buffer = ''
      let settled = false
      const stopLookup = () => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        activeLookups.delete(instanceName)
        killChild(child)
        pumpLookups()
      }
      const timer = setTimeout(stopLookup, lookupTimeoutMs)
      timer.unref?.()
      activeLookups.set(instanceName, { kill: stopLookup })
      child.stdout?.setEncoding('utf8')
      child.stdout?.on('data', chunk => {
        if (settled) return
        buffer = (buffer + chunk).slice(-4096)
        const lines = buffer.split(/\r?\n/u)
        buffer = lines.pop() ?? ''
        for (const line of lines) {
          const hit = parseDnsSdLookupLine(line)
          if (!hit) continue
          if (sessionSelfBase && baseHostLabel(hit.hostName) === sessionSelfBase) {
            stopLookup()
            return
          }
          const built = buildDiscoveredSshTarget({ hostName: hit.hostName, port: hit.port, username: sessionUsername })
          if (built && interfacesByInstance.has(instanceName) && resolvedByInstance.size < DISCOVERY_LIMIT) {
            resolvedByInstance.set(instanceName, { name: instanceName, ...built })
            emit()
          }
          stopLookup()
          return
        }
      })
      child.once('error', stopLookup)
      child.once('close', stopLookup)
    }
  }

  function ensureStarted() {
    if (browserChild || platform !== 'darwin') return
    sessionSelfBase = ''
    sessionUsername = ''
    try {
      sessionSelfBase = baseHostLabel(getHostname())
    } catch {}
    try {
      sessionUsername = getUsername()
    } catch {}
    try {
      browserChild = spawnProcess(dnsSdPath, ['-B', '_ssh._tcp', 'local.'], {
        env: { PATH: '/usr/bin:/bin' },
        stdio: ['ignore', 'pipe', 'ignore'],
      })
    } catch {
      browserChild = undefined
      return
    }
    let buffer = ''
    browserChild.stdout?.setEncoding('utf8')
    browserChild.stdout?.on('data', chunk => {
      buffer = (buffer + chunk).slice(-8192)
      const lines = buffer.split(/\r?\n/u)
      buffer = lines.pop() ?? ''
      let removedAny = false
      for (const line of lines) {
        const parsed = parseDnsSdBrowseLine(line)
        if (!parsed) continue
        if (parsed.action === 'Add') {
          let interfaces = interfacesByInstance.get(parsed.instanceName)
          if (!interfaces) {
            if (interfacesByInstance.size >= DISCOVERY_LIMIT * 2) continue
            interfaces = new Set([parsed.interfaceIndex])
            interfacesByInstance.set(parsed.instanceName, interfaces)
            lookupQueue.push(parsed.instanceName)
          } else {
            interfaces.add(parsed.interfaceIndex)
          }
        } else {
          const interfaces = interfacesByInstance.get(parsed.instanceName)
          if (!interfaces) continue
          interfaces.delete(parsed.interfaceIndex)
          if (interfaces.size === 0) {
            interfacesByInstance.delete(parsed.instanceName)
            const running = activeLookups.get(parsed.instanceName)
            if (running) running.kill()
            if (resolvedByInstance.delete(parsed.instanceName)) removedAny = true
          }
        }
      }
      if (removedAny) emit()
      pumpLookups()
    })
    const onExit = () => {
      browserChild = undefined
    }
    browserChild.once('error', onExit)
    browserChild.once('close', onExit)
    lifetimeTimer = setTimeout(() => {
      killChild(browserChild)
      browserChild = undefined
      for (const lookup of activeLookups.values()) lookup.kill()
      activeLookups.clear()
    }, maxLifetimeMs)
    lifetimeTimer.unref?.()
  }

  return {
    /**
     * Subscribes while the「添加电脑」panel is open; returns an unsubscribe callback that stops `dns-sd` when the last
     * subscriber leaves.
     * @param {(hosts: Array<{ name: string, hostName: string, port: number, target: string }>) => void} listener
     */
    subscribe(listener) {
      if (platform !== 'darwin' || typeof listener !== 'function') return () => {}
      listeners.add(listener)
      ensureStarted()
      listener(currentList())
      return () => {
        if (!listeners.delete(listener)) return
        if (listeners.size === 0) teardown()
      }
    },
    stopAll() {
      listeners.clear()
      teardown()
    },
    isActive() {
      return Boolean(browserChild)
    },
  }
}

module.exports = {
  buildDiscoveredSshTarget,
  createSshDiscovery,
  parseDnsSdBrowseLine,
  parseDnsSdLookupLine,
}
