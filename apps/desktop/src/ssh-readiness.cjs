'use strict'
const { execFile } = require('node:child_process')
const { access, readFile, realpath, stat } = require('node:fs/promises')
const net = require('node:net')
const { hostname: osHostname, networkInterfaces: osInterfaces, userInfo } = require('node:os')
const { dirname, join, resolve } = require('node:path')
const { packagedHostDataDir, packagedLegacyHostDataDir } = require('./packaged.cjs')
const { validSshTarget } = require('./ssh-computers.cjs')

const USER_NAME = /^[A-Za-z0-9._][A-Za-z0-9._-]{0,63}$/u
const BONJOUR_LABEL = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/u
const FAILURE_RETRY_MS = 3_000
const defaultFileExists = path =>
  access(path).then(
    () => true,
    () => false,
  )

async function canonicalPath(path, resolveRealpath = realpath) {
  try {
    return await resolveRealpath(path)
  } catch {
    return resolve(path)
  }
}

/**
 * Resolves the exact default data directory that a non-interactive SSH `latch` invocation selects (mirroring
 * `resolveDataDirectory` in `apps/host/src/paths.ts`: legacy `Application Support/Latch/Host` is only selected when
 * `~/.latch/host` does not exist yet).
 * @param {{ home?: string, appData?: string, platform?: NodeJS.Platform }} [options]
 */
async function resolveDefaultSshDataDir({ home, appData, platform = process.platform } = {}) {
  const resolvedHome = home ?? userInfo().homedir
  const resolvedAppData = appData ?? (platform === 'darwin' ? join(resolvedHome, 'Library', 'Application Support') : undefined)
  const primary = packagedHostDataDir({ platform, home: resolvedHome, appData: resolvedAppData })
  const legacy = packagedLegacyHostDataDir({ platform, appData: resolvedAppData })
  if (legacy && !(await defaultFileExists(primary))) {
    const legacyDir = await stat(legacy).then(
      info => info.isDirectory(),
      () => false,
    )
    if (legacyDir) return legacy
  }
  return primary
}

/**
 * Whether `hostStatePath` belongs to the default data directory that non-interactive SSH `latch` commands select.
 * @param {{ hostStatePath?: string, home?: string, appData?: string, platform?: NodeJS.Platform, resolveRealpath?: typeof realpath }} [options]
 */
async function matchesDefaultHostDataDir({ hostStatePath, home, appData, platform = process.platform, resolveRealpath = realpath } = {}) {
  if (typeof hostStatePath !== 'string' || !hostStatePath) return false
  const expectedDir = await resolveDefaultSshDataDir({ home, appData, platform })
  const [actualCanonical, expectedCanonical] = await Promise.all([
    canonicalPath(dirname(hostStatePath), resolveRealpath),
    canonicalPath(expectedDir, resolveRealpath),
  ])
  return actualCanonical === expectedCanonical
}

async function readRecordedHostId(statePath) {
  if (typeof statePath !== 'string' || !statePath) return undefined
  try {
    const parsed = JSON.parse(await readFile(statePath, 'utf8'))
    return typeof parsed?.hostId === 'string' ? parsed.hostId : null
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') return undefined
    return null
  }
}

async function executableFingerprint(executable) {
  try {
    const resolved = await realpath(executable)
    const info = await stat(resolved)
    if (!info.isFile()) return undefined
    return `${resolved}\0${info.size}\0${info.mtimeMs}`
  } catch {
    return undefined
  }
}

/**
 * Executes `<cliPath> status --json` in a clean, minimal non-interactive SSH environment (`HOME` + `/usr/bin:/bin`,
 * without `LATCH_DATA_DIR` or interactive shell `PATH`) to verify both Node compatibility and Host identity match.
 * @param {string} cliPath
 * @param {{ home: string, timeoutMs?: number }} options
 * @returns {Promise<{ ok: true, status?: string, hostId?: string, dataDir?: string, nodeCompatible?: boolean } | { ok: false, reason: 'runtime-incompatible' | 'failed' }>}
 */
function defaultProbeCliHost(cliPath, { home, timeoutMs = 4_000 }) {
  return new Promise(resolveProbe => {
    execFile(
      cliPath,
      ['status', '--json'],
      {
        cwd: home,
        env: { HOME: home, PATH: '/usr/bin:/bin' },
        timeout: timeoutMs,
        maxBuffer: 64 * 1024,
        encoding: 'utf8',
      },
      (error, stdout) => {
        if (error) {
          const code = typeof error.code === 'number' ? error.code : undefined
          resolveProbe({ ok: false, reason: code === 9 ? 'runtime-incompatible' : 'failed' })
          return
        }
        try {
          const parsed = JSON.parse(stdout)
          if (!parsed || typeof parsed !== 'object') {
            resolveProbe({ ok: false, reason: 'failed' })
            return
          }
          if (parsed.nodeCompatible === false) {
            resolveProbe({ ok: false, reason: 'runtime-incompatible' })
            return
          }
          resolveProbe({
            ok: true,
            status: typeof parsed.status === 'string' ? parsed.status : undefined,
            hostId: typeof parsed.hostId === 'string' ? parsed.hostId : undefined,
            dataDir: typeof parsed.dataDir === 'string' ? parsed.dataDir : undefined,
            nodeCompatible: parsed.nodeCompatible !== false,
          })
        } catch {
          resolveProbe({ ok: false, reason: 'failed' })
        }
      },
    )
  })
}

function isLanIPv4(address) {
  return net.isIP(address) === 4 && /^(?:10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/u.test(address)
}

function isTailnetIPv4(address) {
  if (net.isIP(address) !== 4) return false
  const parts = address.split('.').map(Number)
  return parts[0] === 100 && parts[1] !== undefined && parts[1] >= 64 && parts[1] <= 127
}

/**
 * Checks whether a local SSH daemon accepts TCP connections on loopback without spawning external processes.
 */
function probeLocalSshPort({ host = '127.0.0.1', port = 22, timeoutMs = 250, createConnection = net.createConnection } = {}) {
  return new Promise(resolveProbe => {
    let settled = false
    let socket
    const finish = listening => {
      if (settled) return
      settled = true
      try {
        socket?.destroy()
      } catch {}
      resolveProbe(listening)
    }
    try {
      socket = createConnection({ host, port })
      socket.unref?.()
    } catch {
      finish(false)
      return
    }
    socket.setTimeout(timeoutMs)
    socket.once('connect', () => finish(true))
    socket.once('timeout', () => finish(false))
    socket.once('error', () => finish(false))
  })
}

/**
 * Copy-ready `user@host` addresses for this Mac (`.local` Bonjour name, primary LAN IPv4 and optional Tailscale IPv4),
 * each strictly validated by `validSshTarget`. Never includes MAC addresses, link-local addresses or unvalidated text.
 * @param {{ username?: string, hostName?: string, interfaces?: Record<string, Array<{ address?: string, internal?: boolean }> | undefined> }} [options]
 */
function localSshTargets({ username, hostName, interfaces } = {}) {
  if (typeof username !== 'string' || !USER_NAME.test(username)) return []
  const candidates = []
  const add = host => {
    const target = `${username}@${host}`
    if (validSshTarget(target) && !candidates.includes(target)) candidates.push(target)
  }
  if (typeof hostName === 'string') {
    const base = hostName
      .trim()
      .replace(/\.+$/u, '')
      .replace(/\.local$/iu, '')
    if (BONJOUR_LABEL.test(base)) add(`${base}.local`)
  }
  const addresses = Object.values(interfaces ?? {}).flatMap(entries =>
    (entries ?? []).flatMap(entry => (entry && !entry.internal && typeof entry.address === 'string' ? [entry.address] : [])),
  )
  const lan = addresses.find(address => isLanIPv4(address))
  if (lan) add(lan)
  const tailnet = addresses.find(address => isTailnetIPv4(address))
  if (tailnet) add(tailnet)
  return candidates.slice(0, 3)
}

/**
 * Whether remote non-interactive SSH (`PATH_PROBE`) can already find `latch` on this Mac:
 * - `'linked'`: `~/.local/bin/latch` points to this installation's CLI;
 * - `'occupied'`: `~/.local/bin/latch` is taken by another file (which shadows `/Applications/Latch.app` in `PATH_PROBE`);
 * - `'bundled'`: packaged `Latch.app` sits in `/Applications` or `~/Applications`, which `PATH_PROBE` probes directly;
 * - otherwise `'unlinked'` or `'unavailable'`.
 * @param {{ packaged: boolean, target?: string, home?: string, cliStatus: string, fileExists?: (path: string) => boolean | Promise<boolean> }} options
 * @returns {Promise<'bundled' | 'linked' | 'unlinked' | 'occupied' | 'unavailable'>}
 */
async function cliVisibility({ packaged, target, home, cliStatus, fileExists = defaultFileExists }) {
  if (cliStatus === 'linked') return 'linked'
  if (cliStatus === 'occupied') return 'occupied'
  if (packaged && typeof target === 'string' && typeof home === 'string') {
    const resolvedTarget = resolve(target)
    const standardLocations = [
      '/Applications/Latch.app/Contents/Resources/bin/latch',
      join(resolve(home), 'Applications/Latch.app/Contents/Resources/bin/latch'),
    ]
    if (standardLocations.includes(resolvedTarget) && Boolean(await fileExists(resolvedTarget))) return 'bundled'
  }
  if (cliStatus === 'unlinked') return 'unlinked'
  return 'unavailable'
}

/**
 * @typedef {'bundled' | 'linked' | 'unlinked' | 'occupied' | 'host-mismatch' | 'runtime-incompatible' | 'unavailable'} SshCliStatus
 * @param {{
 *   cli?: { view?: () => Promise<{ status?: string, path?: string } | undefined> },
 *   packaged: boolean,
 *   target?: string,
 *   home?: string,
 *   appData?: string,
 *   platform?: NodeJS.Platform,
 *   localHostId?: string,
 *   hostStatePath?: string,
 *   getUsername?: () => string,
 *   getHostname?: () => string,
 *   getInterfaces?: () => NodeJS.Dict<import('node:os').NetworkInterfaceInfo[]>,
 *   probePort?: () => Promise<boolean>,
 *   probeCliHost?: (cliPath: string, options: { home: string }) => Promise<{ ok: true, status?: string, hostId?: string, dataDir?: string, nodeCompatible?: boolean } | { ok: false, reason: 'runtime-incompatible' | 'failed' }>,
 *   fileExists?: (path: string) => boolean | Promise<boolean>,
 *   now?: () => number,
 * }} options
 */
function createSshReadiness({
  cli,
  packaged,
  target,
  home,
  appData,
  platform = process.platform,
  localHostId,
  hostStatePath,
  getUsername = () => userInfo().username,
  getHostname = osHostname,
  getInterfaces = osInterfaces,
  probePort = () => probeLocalSshPort(),
  probeCliHost = defaultProbeCliHost,
  fileExists = defaultFileExists,
  now = Date.now,
}) {
  /** @type {Promise<{ remoteLogin: 'on' | 'off', cli: SshCliStatus, targets: string[] }> | undefined} */
  let pending
  /** @type {{ key: string, healthy: boolean, expiresAt: number, cli: SshCliStatus } | undefined} */
  let cachedCliProbe

  async function verifyReadyCli(baseCli, cliView, resolvedHome) {
    let defaultStateFile
    if (hostStatePath !== undefined) {
      const defaultDir = await resolveDefaultSshDataDir({ home: resolvedHome, appData, platform })
      defaultStateFile = join(defaultDir, 'host.json')
      const [actualCanonical, expectedCanonical] = await Promise.all([canonicalPath(dirname(hostStatePath)), canonicalPath(defaultDir)])
      if (actualCanonical !== expectedCanonical) return /** @type {const} */ ('host-mismatch')
    }
    if (baseCli !== 'linked' && baseCli !== 'bundled') return baseCli
    if (!localHostId || !resolvedHome) return baseCli
    const executable =
      baseCli === 'linked'
        ? typeof cliView?.path === 'string' && cliView.path
          ? cliView.path
          : join(resolvedHome, '.local', 'bin', 'latch')
        : resolve(target ?? '')
    if (!executable) return baseCli

    // Fast real-time host.json identity check (<0.15ms, zero subprocess spawn) whenever host.json exists on disk.
    const recordedHostId = defaultStateFile ? await readRecordedHostId(defaultStateFile) : undefined
    if (recordedHostId !== undefined && recordedHostId !== localHostId) {
      return /** @type {const} */ ('host-mismatch')
    }

    const fileSig = (await executableFingerprint(executable)) ?? executable
    const cacheKey = `${baseCli}\0${fileSig}\0${localHostId}\0${hostStatePath ?? ''}\0${recordedHostId ?? 'missing'}`
    if (cachedCliProbe && cachedCliProbe.key === cacheKey && (cachedCliProbe.healthy || cachedCliProbe.expiresAt > now())) {
      return cachedCliProbe.cli
    }

    const probed = await Promise.resolve(probeCliHost(executable, { home: resolvedHome })).catch(() => ({
      ok: /** @type {const} */ (false),
      reason: /** @type {const} */ ('failed'),
    }))
    /** @type {SshCliStatus} */
    let verified = baseCli
    if (!probed.ok) {
      verified = probed.reason === 'runtime-incompatible' ? 'runtime-incompatible' : 'host-mismatch'
    } else if (probed.nodeCompatible === false) {
      verified = 'runtime-incompatible'
    } else if (probed.status !== 'running' || probed.hostId !== localHostId) {
      verified = 'host-mismatch'
    }
    const healthy = verified === baseCli
    cachedCliProbe = {
      key: cacheKey,
      healthy,
      expiresAt: healthy ? Number.POSITIVE_INFINITY : now() + FAILURE_RETRY_MS,
      cli: verified,
    }
    return verified
  }

  async function runInspect() {
    const [listening, cliView] = await Promise.all([
      Promise.resolve(probePort()).catch(() => false),
      Promise.resolve(cli?.view?.()).catch(() => undefined),
    ])
    let username = ''
    let resolvedHome = home
    try {
      if (resolvedHome === undefined) resolvedHome = userInfo().homedir
      username = getUsername()
    } catch {}
    const baseCli = await cliVisibility({
      packaged,
      target,
      home: resolvedHome,
      cliStatus: cliView?.status ?? 'unavailable',
      fileExists,
    })
    const cliState = await verifyReadyCli(baseCli, cliView, resolvedHome)
    return {
      remoteLogin: /** @type {'on' | 'off'} */ (listening ? 'on' : 'off'),
      cli: cliState,
      targets: localSshTargets({
        username,
        hostName: getHostname(),
        interfaces: getInterfaces(),
      }),
    }
  }
  return {
    inspect() {
      pending ??= runInspect().finally(() => {
        pending = undefined
      })
      return pending
    },
    invalidate() {
      cachedCliProbe = undefined
    },
  }
}

module.exports = {
  cliVisibility,
  createSshReadiness,
  defaultProbeCliHost,
  localSshTargets,
  matchesDefaultHostDataDir,
  probeLocalSshPort,
}
