'use strict'
// The computers this desktop app reaches: the Host on this Mac (host.sock) and other computers' Hosts over HTTPS. The
// list belongs to this app, not to any Host: `userData/computers.json` (0600) holds each computer's hostId, address,
// name and when it was added, never a credential. Each computer's credential stays in its own
// `latch-devices/<hostId>.json` (credentials.cjs) with its own enrollment and device key; that encrypted record alone
// decides where the credential may go (origin and certificate pin), and a listed origin that disagrees is corrected.
const { randomUUID } = require('node:crypto')
const { lstat, mkdir, open, readFile, rename, rm } = require('node:fs/promises')
const { join } = require('node:path')
const { attentionOf, attentionTitle, sameName } = require('./notifications.cjs')
const { directoryOf, directorySessions, watchDirectory } = require('./computer-directory.cjs')
const { parseSshTarget } = require('./ssh-computers.cjs')

const FILE = 'computers.json'
const COMPUTER_LIMIT = 16
const HOST_ID = /^[a-z2-7]{52}$/
const RECORD_KEYS = new Set(['hostId', 'kind', 'origin', 'sshTarget', 'name', 'addedAt', 'lastSeenAt', 'lastVersion'])
const VERSION = /^\d{1,6}\.\d{1,6}\.\d{1,6}(?:-[0-9A-Za-z.-]{1,32})?$/u
const STATES = [
  'online',
  'connecting',
  'offline',
  'stopping',
  'sleeping',
  'revoked',
  'wrong-host',
  'cert-error',
  'cert-changed',
  'outdated',
]
/** While online, `lastSeenAt` is written at most this often; leaving online writes it at once. */
const SEEN_WRITE_MS = 10 * 60 * 1000
/** While a computer answers: every 15 seconds while a Latch window is in front, every minute otherwise. */
const PROBE_FRONT_MS = 15_000
const PROBE_BACK_MS = 60_000
const PROBE_RETRY_MS = 15_000
const PROBE_MAX_MS = 5 * 60 * 1000
/** Looks at a computer that has not answered yet after a wake, sooner than the regular retry. */
const WAKE_RETRY_MS = [3_000, 8_000]

/** Exactly an HTTPS origin (`https://host[:port]`), as `URL.origin` writes it; anything else is undefined. */
function httpsOrigin(raw) {
  if (typeof raw !== 'string' || raw.length > 512) return undefined
  try {
    const url = new URL(raw)
    return url.protocol === 'https:' && url.origin === raw ? raw : undefined
  } catch {
    return undefined
  }
}

const isTime = value => typeof value === 'string' && value.length <= 40 && Number.isFinite(Date.parse(value))
/** One line of at most 80 characters, counted in code points as the Host's names are cut. */
const isName = value => typeof value === 'string' && value.trim().length > 0 && [...value].length <= 80 && !/[\p{C}]/u.test(value)

/** Exactly a Host's loopback origin `http://h-<hostId>.localhost:<port>` for an SSH-tunneled computer. */
function sshLoopbackOrigin(raw, hostId) {
  if (typeof raw !== 'string' || raw.length > 512) return undefined
  try {
    const url = new URL(raw)
    const port = Number(url.port)
    return url.protocol === 'http:'
      && url.origin === raw
      && url.hostname === `h-${hostId}.localhost`
      && Number.isInteger(port)
      && port >= 1
      && port <= 65535
      ? raw
      : undefined
  } catch {
    return undefined
  }
}

function canonicalSshTarget(raw) {
  const parsed = parseSshTarget(raw)
  return parsed && parsed.display === raw ? raw : undefined
}

/** One record, strictly: unknown members, a local record with an address or a remote one without make it invalid. */
function parseComputer(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  if (Object.keys(value).some(key => !RECORD_KEYS.has(key))) return undefined
  if (typeof value.hostId !== 'string' || !HOST_ID.test(value.hostId)) return undefined
  if (value.kind !== 'local' && value.kind !== 'https' && value.kind !== 'ssh') return undefined
  if (value.kind === 'local' && (value.origin !== undefined || value.sshTarget !== undefined)) return undefined
  if (value.kind === 'https' && (httpsOrigin(value.origin) === undefined || value.sshTarget !== undefined)) return undefined
  if (
    value.kind === 'ssh'
    && (sshLoopbackOrigin(value.origin, value.hostId) === undefined || canonicalSshTarget(value.sshTarget) === undefined)
  )
    return undefined
  if (!isName(value.name) || !isTime(value.addedAt)) return undefined
  if (value.lastSeenAt !== undefined && !isTime(value.lastSeenAt)) return undefined
  if (value.lastVersion !== undefined && !(typeof value.lastVersion === 'string' && VERSION.test(value.lastVersion))) return undefined
  return {
    hostId: value.hostId,
    kind: value.kind,
    ...(value.kind === 'https' || value.kind === 'ssh' ? { origin: value.origin } : {}),
    ...(value.kind === 'ssh' ? { sshTarget: value.sshTarget } : {}),
    name: value.name,
    addedAt: value.addedAt,
    ...(value.lastSeenAt !== undefined ? { lastSeenAt: value.lastSeenAt } : {}),
    ...(value.lastVersion !== undefined ? { lastVersion: value.lastVersion } : {}),
  }
}

/** `{ version: 1, computers }`, strict, at most 16 computers, each hostId once; undefined for anything else. */
function parseComputers(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  if (Object.keys(value).some(key => key !== 'version' && key !== 'computers') || value.version !== 1) return undefined
  if (!Array.isArray(value.computers) || value.computers.length > COMPUTER_LIMIT) return undefined
  const computers = []
  const seen = new Set()
  for (const item of value.computers) {
    const record = parseComputer(item)
    if (!record || seen.has(record.hostId)) return undefined
    seen.add(record.hostId)
    computers.push(record)
  }
  return { version: 1, computers }
}

/**
 * The saved list. A missing file is an empty list; a file that does not parse is not guessed at: the list is empty and
 * `damaged`, and the next write first moves the file aside to `computers.json.damaged`.
 * @returns {Promise<{ computers: NonNullable<ReturnType<typeof parseComputer>>[], damaged: boolean }>}
 */
async function readComputers(directory, { uid = /** @type {() => number} */ (process.getuid)() } = {}) {
  const file = join(directory, FILE)
  let stats
  try {
    stats = await lstat(file)
  } catch (error) {
    return { computers: [], damaged: /** @type {NodeJS.ErrnoException} */ (error).code !== 'ENOENT' }
  }
  if (stats.isSymbolicLink() || !stats.isFile() || stats.uid !== uid) return { computers: [], damaged: true }
  try {
    const parsed = parseComputers(JSON.parse(await readFile(file, 'utf8')))
    return parsed ? { computers: parsed.computers, damaged: false } : { computers: [], damaged: true }
  } catch {
    return { computers: [], damaged: true }
  }
}

/**
 * Writes the list atomically (0600 temporary file, fsync, rename). Only records the reader accepts are written, each
 * hostId once and at most 16: one bad record never costs the others. Resolves how many records were left out.
 */
async function writeComputers(directory, computers, { damaged = false } = {}) {
  const seen = new Set()
  const valid = []
  for (const item of computers) {
    const record = parseComputer(item)
    if (!record || seen.has(record.hostId) || valid.length >= COMPUTER_LIMIT) continue
    seen.add(record.hostId)
    valid.push(record)
  }
  const value = { version: 1, computers: valid }
  await mkdir(directory, { recursive: true, mode: 0o700 })
  const file = join(directory, FILE)
  if (damaged) await rename(file, `${file}.damaged`).catch(() => {})
  const temporary = join(directory, `.${FILE}-${randomUUID()}.tmp`)
  const handle = await open(temporary, 'wx', 0o600)
  try {
    try {
      await handle.writeFile(JSON.stringify(value))
      await handle.sync()
    } finally {
      await handle.close()
    }
    await rename(temporary, file)
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => {})
    throw error
  }
  return computers.length - valid.length
}

/**
 * A remote computer's next state after what main learned. `revoked` stays until the computer is removed or added again;
 * a Host that announced it is stopping or sleeping stays so until its `retryAfter` has passed, even while unreachable.
 * @param {{ state: string, until?: number, reason?: string, lastSeenAt?: number }} current
 * @param {{ kind: string, state?: string, reason?: string, retryAfter?: number }} event
 * @param {number} at
 */
function nextState(current, event, at) {
  const seen = current.lastSeenAt !== undefined ? { lastSeenAt: current.lastSeenAt } : {}
  if (current.state === 'revoked') return current
  switch (event.kind) {
    case 'online':
      return { state: 'online', lastSeenAt: at }
    case 'connecting':
      return { state: 'connecting', ...seen }
    case 'revoked':
    case 'wrong-host':
    case 'cert-error':
    case 'cert-changed':
    case 'outdated':
      return { state: event.kind, ...seen }
    case 'offline':
      if ((current.state === 'stopping' || current.state === 'sleeping') && (current.until ?? 0) > at) return current
      return { state: 'offline', ...seen }
    case 'host-state':
      if (event.state === 'awake') return { state: 'connecting', lastSeenAt: at }
      if (event.state === 'stopping' || event.state === 'sleeping')
        return {
          state: event.state,
          ...(event.reason ? { reason: event.reason } : {}),
          until: at + Math.max(1, Math.min(event.retryAfter ?? 30, 3600)) * 1000,
          lastSeenAt: at,
        }
      return current
    default:
      return current
  }
}

/**
 * When main looks at a computer again: every 15 seconds while it answers and a Latch window is in front, every minute
 * while none is, backing off from 15 seconds to five minutes while it does not answer.
 */
function probeDelay(current, failures, at, focused = true) {
  if (current.state === 'revoked') return undefined
  if (current.state === 'online' || current.state === 'connecting') return focused ? PROBE_FRONT_MS : PROBE_BACK_MS
  if ((current.state === 'stopping' || current.state === 'sleeping') && (current.until ?? 0) > at)
    return Math.max(1_000, (current.until ?? at) - at + 1_000)
  return Math.min(PROBE_MAX_MS, PROBE_RETRY_MS * 2 ** Math.min(Math.max(failures - 1, 0), 10))
}

/**
 * Each name once: a name two other computers share gets the first four characters of each one's hostId. This Mac is
 * 「这台 Mac」 on the page, so its own name never collides.
 */
function distinctNames(items) {
  // A name that mixes Latin with a script of Latin look-alikes (build-mіni, Cyrillic і) always carries its hostId.
  // Compared as a person reads them: look-alikes (another width, case, a variation selector) count as the same name.
  const counts = new Map()
  for (const item of items) if (!item.local) counts.set(sameName(item.name), (counts.get(sameName(item.name)) ?? 0) + 1)
  return items.map(item =>
    !item.local && ((counts.get(sameName(item.name)) ?? 0) > 1 || mixedScript(item.name))
      ? { ...item, name: `${item.name} ${item.hostId.slice(0, 4)}` }
      : item,
  )
}

/** A first name for a computer before its Host has told it: the first label of its address. */
function nameFromOrigin(origin) {
  try {
    const host = new URL(origin).hostname
    return (/^[\d.]+$|:/u.test(host) ? host : host.split('.')[0]).slice(0, 80) || '电脑'
  } catch {
    return '电脑'
  }
}

/** A first name for an SSH-tunneled computer before its Host has told it: the host label of its SSH target. */
function nameFromSshTarget(target) {
  const parsed = parseSshTarget(target)
  if (!parsed) return nameFromOrigin('')
  const at = parsed.destination.indexOf('@')
  const host = at >= 0 ? parsed.destination.slice(at + 1) : parsed.destination
  return nameFromOrigin(`https://${host.includes(':') ? `[${host}]` : host}`)
}

/**
 * Opens one window per computer however many calls race: concurrent calls for one hostId share one attempt, and an open
 * window is brought forward instead of a second one.
 * @param {{ existing(hostId: string): any, create(hostId: string): Promise<any>, focus(window: any): void }} options
 */
function createWindowOpener({ existing, create, focus }) {
  const opening = new Map()
  return function open(hostId) {
    const window = existing(hostId)
    if (window) {
      focus(window)
      return Promise.resolve(window)
    }
    let attempt = opening.get(hostId)
    if (!attempt) {
      attempt = create(hostId).finally(() => opening.delete(hostId))
      opening.set(hostId, attempt)
    }
    return attempt
  }
}

/** Scripts whose letters pass for Latin ones. Han, kana and Hangul beside Latin (「王的 MacBook」) are ordinary names. */
const LOOK_ALIKE =
  /[\p{Script=Cyrillic}\p{Script=Greek}\p{Script=Armenian}\p{Script=Cherokee}\p{Script=Coptic}\p{Script=Lisu}\p{Script=Canadian_Aboriginal}\p{Script=Tifinagh}\p{Script=Glagolitic}\p{Script=Georgian}]/u
function mixedScript(name) {
  const text = String(name).normalize('NFKC')
  return /\p{Script=Latin}/u.test(text) && LOOK_ALIKE.test(text)
}

/**
 * Sends each other computer's window the list only when what it may see changed: what waits on another computer is not
 * in its view, so a change to it sends that window nothing (not even the moment it happened).
 * @param {(target: any, view: any) => void} send
 */
function createViewSender(send) {
  const sent = new WeakMap()
  const push = (target, view) => {
    const text = JSON.stringify(view)
    if (sent.get(target) === text) return false
    sent.set(target, text)
    send(target, view)
    return true
  }
  /** What the window read itself (`list()`), so the first push after it is compared with that too. */
  push.seen = (target, view) => {
    sent.set(target, JSON.stringify(view))
    return view
  }
  return push
}

/**
 * Which page an IPC call came from: `{ kind: 'full' }` for this Mac's own window, `{ kind: 'remote', hostId }` for a
 * listed computer's own window, otherwise undefined (a child frame, another document, an unknown window).
 * @param {{ homeOf: (contents: any) => string, isAppUrl: (url: string, home: string) => boolean, localHome: string, mainContents: () => any, isRemoteContents: (hostId: string, contents: any) => boolean, has: (hostId: string) => boolean }} options
 */
function createSenderOf({ homeOf, isAppUrl, localHome, mainContents, isRemoteContents, has }) {
  return event => {
    const frame = event?.senderFrame
    const contents = event?.sender
    if (!frame || frame.detached || frame.parent || !contents) return undefined
    const home = homeOf(contents)
    if (typeof home !== 'string' || !isAppUrl(frame.url, home)) return undefined
    if (home === localHome) return contents === mainContents() ? { kind: 'full' } : undefined
    const hostId = home.slice(2)
    return has(hostId) && isRemoteContents(hostId, contents) ? { kind: 'remote', hostId } : undefined
  }
}

const FORBIDDEN = Object.freeze({ ok: false, error: 'forbidden', message: '只接受 Latch 页面的请求。' })
const NO_GESTURE = Object.freeze({ ok: false, error: 'gesture-required', message: '请在 Latch 页面上点按后再试。' })
const NOT_FOUND = Object.freeze({ ok: false, error: 'computer-not-found', message: '找不到这台电脑。' })

const START_DRAFT_LIMIT = 64_000

/**
 * `latch:computers:start` (新会话 on a computer): only from a Latch page, only after a real click or key on it, only for a
 * listed computer; a remote computer's page only for itself or this Mac. Carries at most 64,000 characters of plain-text draft.
 * @param {{ senderOf: (event: any) => ({ kind: string, hostId?: string } | undefined), gestureOf: (event: any) => boolean, has: (hostId: string) => boolean, localHostId: string, startOn: (hostId: string, draftText?: string) => any }} options
 */
function createStartHandler({ senderOf, gestureOf, has, localHostId, startOn }) {
  return (event, hostId, draftText) => {
    const sender = senderOf(event)
    if (!sender) return FORBIDDEN
    // Everything that refuses without a gesture is checked first, so a refused call never uses one up.
    if (typeof hostId !== 'string' || !has(hostId)) return NOT_FOUND
    if (sender.kind === 'remote' && hostId !== sender.hostId && hostId !== localHostId) return FORBIDDEN
    if (draftText !== undefined && typeof draftText !== 'string') return FORBIDDEN
    if (!gestureOf(event)) return NO_GESTURE
    const draft = typeof draftText === 'string' && draftText.trim().length > 0 ? draftText.slice(0, START_DRAFT_LIMIT) : undefined
    return startOn(hostId, draft)
  }
}

const CUSTOM_AGENT = /^agt_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u
const unavailableAgent = () => refusal(409, 'work-computer-unavailable', '那台电脑上的 Agent 暂不可用。')
// What this Mac can say without naming anything of the other computer's roster: that it does not answer, what this
// device may do there by its own grant, and whether that Latch knows work computers at all.
const offlineWorkComputer = () => refusal(409, 'work-computer-offline', '绑定的电脑现在连不上。')
const noWorkAccess = () => refusal(403, 'work-computer-access', '这台 Mac 在那台电脑上缺少查看或运行权限，或不能查看全部数据。')
const outdatedWorkComputer = () => refusal(409, 'work-computer-outdated', '那台电脑上的 Latch 不支持绑定到其他电脑。')

/** Why an answering computer offers no assistants to this device; one that is deleted, unavailable or bound stays "unavailable". */
function workRefusal(snapshot, hostId) {
  if (snapshot?.host?.hostId !== hostId) return unavailableAgent()
  const scopes = snapshot.device?.scopes
  if (snapshot.device?.dataScope !== 'all' || !Array.isArray(scopes) || !['view', 'run'].every(scope => scopes.includes(scope)))
    return noWorkAccess()
  if (snapshot.catalog?.features?.agentWorkComputer !== true) return outdatedWorkComputer()
  return unavailableAgent()
}

function canRunWorkAgents(snapshot, hostId) {
  return (
    snapshot?.host?.hostId === hostId
    && snapshot?.device?.dataScope === 'all'
    && Array.isArray(snapshot.device.scopes)
    && ['view', 'run'].every(scope => snapshot.device.scopes.includes(scope))
    && snapshot.catalog?.features?.agentWorkComputer === true
    && Array.isArray(snapshot.customAgents)
  )
}

/** The target's authenticated snapshot alone decides which assistants may receive work there. */
function workAgents(snapshot, hostId) {
  if (!canRunWorkAgents(snapshot, hostId)) return undefined
  return snapshot.customAgents.flatMap(agent => {
    if (
      !agent
      || typeof agent.id !== 'string'
      || !CUSTOM_AGENT.test(agent.id)
      || agent.available !== true
      || agent.workComputer !== undefined
    )
      return []
    const name = attentionTitle(agent.name)
    return name ? [{ id: agent.id, name }] : []
  })
}

/** Only the local top-level page can choose a target or open it. The native picker keeps the rest of the remote roster private. */
function createWorkComputerHandler({ senderOf, gestureOf, localHostId, proxyFor, choose, navigate, localSnapshot }) {
  return async (event, hostId, agentId, owner) => {
    if (senderOf(event)?.kind !== 'full') return FORBIDDEN
    if (typeof hostId !== 'string' || !HOST_ID.test(hostId) || hostId === localHostId) return NOT_FOUND
    if (agentId !== undefined || owner !== undefined) {
      if (typeof agentId !== 'string' || !CUSTOM_AGENT.test(agentId) || typeof owner !== 'string' || !CUSTOM_AGENT.test(owner))
        return unavailableAgent()
    }
    const proxy = proxyFor(hostId)
    if (!proxy) return NOT_FOUND
    if (!gestureOf(event)) return NO_GESTURE
    const allowed = async () => {
      const source = await localSnapshot()
      if (senderOf(event)?.kind !== 'full' || proxyFor(hostId) !== proxy || !canRunWorkAgents(source, localHostId)) return false
      // A click from a stale page must not open an old or removed binding.
      return (
        owner === undefined
        || source.customAgents.some(
          agent => agent?.id === owner && agent.workComputer?.hostId === hostId && agent.workComputer.agentId === agentId,
        )
      )
    }
    /** The assistants this device may give work to there, or the refusal that says why there are none. */
    const agents = async () => {
      if (!(await allowed())) return { refused: unavailableAgent() }
      const result = await proxy.probe()
      if (proxyFor(hostId) !== proxy) return { refused: NOT_FOUND }
      if (result?.state !== 'online') return { refused: offlineWorkComputer() }
      const list = workAgents(result.snapshot, hostId)
      return list ? { list } : { refused: workRefusal(result.snapshot, hostId) }
    }
    try {
      const { list, refused } = await agents()
      if (!list) return refused
      if (!(await allowed())) return unavailableAgent()
      if (agentId !== undefined) {
        if (!list.some(item => item.id === agentId)) return unavailableAgent()
        return navigate(hostId, agentId)
      }
      const selected = await choose(hostId, list)
      if (!selected) return refusal(409, 'canceled', '')
      const again = await agents()
      if (!again.list) return again.refused
      if (!(await allowed())) return unavailableAgent()
      if (selected === 'new') return navigate(hostId, 'new')
      if (!again.list.some(item => item.id === selected)) return unavailableAgent()
      return { ok: true, hostId, agentId: selected }
    } catch {
      return unavailableAgent()
    }
  }
}

/**
 * Sends to a window once its page has loaded, or now; a load that fails or a window that goes takes the wait with it,
 * so no handler is left behind.
 */
function whenLoaded(contents, send) {
  if (!contents.isLoading()) {
    send()
    return
  }
  const done = () => {
    contents.removeListener('did-finish-load', loaded)
    contents.removeListener('did-fail-load', done)
    contents.removeListener('destroyed', done)
  }
  const loaded = () => {
    done()
    send()
  }
  contents.once('did-finish-load', loaded)
  contents.once('did-fail-load', done)
  contents.once('destroyed', done)
}

function refusal(status, error, message) {
  return { ok: false, status, error, message }
}

/**
 * The registry of remote computers: their records, credential stores, scheme handlers, states and probes.
 * @param {object} options
 * @param {string} options.directory  userData
 * @param {string} options.localHostId  the Host on this Mac's host.sock
 * @param {() => { name?: string, state: string }} options.local  this Mac's Host as the list shows it
 * @param {(hostId: string) => Promise<any>} options.openStore  credentials.cjs openCredentialStore for that hostId
 * @param {(input: { hostId: string, origin: string, kind?: 'https' | 'ssh', sshTarget?: string, store: any, onStatus: (event: any) => void }) => any} options.makeProxy
 * @param {(link: { origin: string, code: string }, hooks: { transport?: 'https' | 'ssh', key?: any, request?: any, signal: AbortSignal, onWaiting: (state: { fingerprint: string, hostId: string }) => void, refuse: (hostId: string) => { code: string, message: string } | undefined }) => Promise<{ hostId: string, certificate?: string, key: any, deviceId: string, credential: string }>} options.enroll
 * @param {(link: string) => { origin: string, code: string } | undefined} options.parseLink
 * @param {(hostId: string) => Promise<void> | void} [options.forgetPartition]  closes the computer's windows and clears its storage
 * @param {(kind?: 'list' | 'attention') => void} [options.onChange]  the list, a state or what waits on a computer changed
 * @param {() => boolean} [options.focused]  a Latch window is in front
 * @param {(hostId: string, snapshot: any) => void} [options.onSnapshot]  a computer's authenticated snapshot (notifications)
 * @param {(message: string) => void} [options.log]
 * @param {() => number} [options.now]
 * @param {(callback: () => void, ms: number) => any} [options.setTimer]
 * @param {(timer: any) => void} [options.clearTimer]
 */
function createComputers(options) {
  const {
    directory,
    localHostId,
    local,
    openStore,
    makeProxy,
    enroll,
    parseLink,
    forgetPartition = () => {},
    onChange = () => {},
    focused = () => true,
    onSnapshot = () => {},
    log = () => {},
    now = Date.now,
    setTimer = setTimeout,
    clearTimer = clearTimeout,
  } = options
  /**
   * `attention`: what waited on that computer at its last authenticated snapshot (attentionOf); kept while it is away,
   * so the page can say what waited before it went, and dropped when it removes this device.
   * `sessions`: that computer's Code sessions at its last authenticated snapshot (sessionsOf), for this Mac's unified
   * list; in memory only, kept while it is away and dropped when it removes this device.
   * @type {Map<string, { record: any, store: any, proxy: any, status: any, failures: number, timer?: any, seenWritten: number, stopRenewal?: () => void, dueAt?: number, probing?: Promise<void>, attention?: { count: number, items: any[], running: number }, attentionKey?: string, sessions?: any[], sessionsKey?: string, directory?: any, watcher?: ReturnType<typeof watchDirectory>, page?: any, authority?: string, pagedSessionIds?: Set<string>, systemdStatus?: string, lastSnapshot?: any }>}
   */
  const entries = new Map()
  // Passwords and OTPs never survive the prompt. A session that needed one may keep its authenticated
  // master until disconnect. A replacement is adopted only after checking the original binding.
  const logins = new Map()
  function closeLogin(hostId) {
    const previous = logins.get(hostId)
    logins.delete(hostId)
    void previous?.close().catch(() => {})
  }
  let damaged = false
  /** The saved list was read whole at start: only then does a computer missing from it mean one that was removed. */
  let whole = false
  let adding
  let promptSeq = 0
  let directoryGeneration = 0
  let writes = Promise.resolve()
  let stopped = false
  /**
   * Computers whose credential store could not be opened at start. The list is then read-only until that is fixed (the
   * next start): nothing is written over the file and no page storage is deleted, so nothing is lost by a passing fault.
   */
  const unavailable = new Set()
  const readOnly = () => unavailable.size > 0
  const READ_ONLY = '无法打开其他电脑的设备凭据，电脑列表暂时只读。请检查后重新打开 Latch。'
  /**
   * Whether `start` has read the saved list, and a promise that settles when it has. The window opens before that, so
   * additions and removals made earlier wait for it: they would save a list without the computers still to be read.
   */
  let listed = false
  /** @type {(value?: unknown) => void} */
  let markListed = () => {}
  const whenListed = new Promise(done => {
    markListed = done
  })

  function records() {
    return [...entries.values()].map(entry => entry.record)
  }

  function save() {
    if (readOnly()) return Promise.resolve()
    const list = records()
    const next = writes.then(async () => {
      await writeComputers(directory, list, { damaged })
      damaged = false
    })
    writes = next.catch(error => log(`无法保存电脑列表：${error instanceof Error ? error.message : '未知错误'}`))
    return next
  }

  /** `attention`: only what waits on a computer changed, which no other computer's window sees. */
  /** @param {'list' | 'attention'} [kind] */
  function changed(kind = 'list') {
    try {
      onChange(kind)
    } catch {
      /* A closed window is not the registry's trouble. */
    }
  }

  function schedule(entry) {
    if (entry.timer !== undefined) clearTimer(entry.timer)
    entry.timer = undefined
    if (stopped) return
    const delay =
      entry.status.state === 'online' && entry.watcher?.open ? PROBE_BACK_MS : probeDelay(entry.status, entry.failures, now(), focused())
    if (delay === undefined) return
    entry.dueAt = now() + delay
    entry.timer = setTimer(() => void probe(entry.record.hostId), delay)
    entry.timer?.unref?.()
  }

  /** A record changed on input; one that would not be accepted is never adopted. */
  function adopt(entry, next) {
    const record = parseComputer(next)
    if (!record) return false
    entry.record = record
    void save()
    return true
  }

  function apply(entry, event) {
    const before = entry.status
    const after = nextState(before, event, now())
    if (after === before) return
    entry.status = after
    const record = entry.record
    if (['revoked', 'wrong-host', 'cert-error', 'cert-changed'].includes(after.state)) closeLogin(record.hostId)
    if (after.lastSeenAt !== undefined) {
      const leaving = before.state === 'online' && after.state !== 'online'
      if (leaving || now() - entry.seenWritten > SEEN_WRITE_MS) {
        entry.seenWritten = now()
        adopt(entry, { ...record, lastSeenAt: new Date(after.lastSeenAt).toISOString() })
      }
    }
    if (after.state === 'online' || after.state === 'connecting') entry.failures = 0
    // A computer that removed this device: nothing it said before stands.
    if (after.state === 'revoked' || after.state === 'wrong-host') {
      entry.lastSnapshot = undefined
      entry.attention = undefined
      entry.attentionKey = undefined
      entry.sessions = undefined
      entry.sessionsKey = undefined
      entry.directory = undefined
      entry.page = undefined
      entry.pagedSessionIds = undefined
    }
    if (after.state !== 'online' && entry.watcher) {
      entry.watcher.close()
      entry.watcher = undefined
    }
    if (before.state !== after.state) {
      // A state that may change by itself is looked at again soon.
      schedule(entry)
      changed()
    }
  }

  /**
   * Looks at a computer once. Looks at one computer run one after another, so its snapshots apply in order; nothing a
   * look throws or rejects stops the computer from being looked at again.
   * @param {string} hostId
   * @param {{ force?: boolean }} [probeOptions]
   */
  function probe(hostId, probeOptions) {
    const entry = entries.get(hostId)
    if (!entry || stopped) return Promise.resolve()
    const next = (entry.probing ?? Promise.resolve()).then(() => look(hostId, entry, probeOptions))
    entry.probing = next.catch(() => {})
    return entry.probing
  }

  async function look(hostId, entry, probeOptions) {
    if (entries.get(hostId) !== entry || stopped) return
    let result
    try {
      result = probeOptions ? await entry.proxy.probe(probeOptions) : await entry.proxy.probe()
    } catch {
      result = { state: 'offline' }
    }
    if (entries.get(hostId) !== entry || stopped || entry.status.state === 'revoked') return
    try {
      observe(hostId, entry, result)
    } catch {
      log('无法读取其他电脑的状态')
    } finally {
      schedule(entry)
    }
  }

  function observe(hostId, entry, result) {
    if (result.state !== 'online') entry.failures += 1
    // The proxy hands back the very object of its last look while that computer says nothing changed. What was read
    // from it stands, so it is not read, compared and serialised again at every look.
    const unchanged =
      result.state === 'online' && result.snapshot && entry.lastSnapshot === result.snapshot && entry.sessionsKey !== undefined
    if (unchanged) {
      // Leaving `online` closes the watcher; coming back with the same answer opens it again.
      if (entry.directory && !entry.watcher && entry.proxy.handle) {
        entry.watcher = watchDirectory(entry.proxy, () => (entries.get(hostId) === entry && !stopped ? probe(hostId) : Promise.resolve()))
      }
      try {
        onSnapshot(hostId, result.snapshot)
      } catch {
        /* Notifications cannot stop the list. */
      }
    } else if (result.state === 'online' && result.snapshot) {
      entry.lastSnapshot = undefined
      const directory = directoryOf(result.snapshot, hostId, entry.proxy.deviceId?.())
      if (result.snapshot.directory !== undefined && !directory) {
        const held = entry.attention !== undefined || entry.sessions !== undefined || entry.directory !== undefined
        entry.attention =
          entry.attentionKey =
          entry.sessions =
          entry.sessionsKey =
          entry.directory =
          entry.page =
          entry.pagedSessionIds =
            undefined
        entry.watcher?.close()
        entry.watcher = undefined
        // Looked at again every few seconds while it stays this way: only the first look has anything to tell the page.
        if (held) changed('attention')
        apply(entry, { kind: result.snapshot.host?.hostId !== hostId ? 'wrong-host' : 'offline' })
        return
      }
      let attention
      try {
        attention = attentionOf(result.snapshot, { now: now() })
      } catch {
        // A snapshot that cannot be read says nothing about what waits there; the last one stands.
        attention = entry.attention
      }
      let sessions
      try {
        sessions = directorySessions(result.snapshot)
      } catch {
        sessions = entry.sessions
      }
      const attentionKey = attention === entry.attention ? entry.attentionKey : JSON.stringify(attention)
      const authority = authorityOf(result.snapshot)
      const sshAllowed = Boolean(directory?.canRun && result.snapshot.device?.dataScope === 'all')
      const generation = entry.authority === authority && entry.directory ? entry.directory.generation : ++directoryGeneration
      if (entry.authority !== authority || !directory) {
        entry.page = undefined
        entry.pagedSessionIds = undefined
      }
      if (!directory && entry.watcher) {
        entry.watcher.close()
        entry.watcher = undefined
      }
      entry.authority = authority
      const sessionsKey = JSON.stringify([sessions, directory, authority])
      if (directory && !entry.watcher && entry.proxy.handle) {
        entry.watcher = watchDirectory(entry.proxy, () => (entries.get(hostId) === entry && !stopped ? probe(hostId) : Promise.resolve()))
      }
      if (attentionKey !== entry.attentionKey || sessionsKey !== entry.sessionsKey) {
        entry.attention = attention
        entry.attentionKey = attentionKey
        entry.sessions = sessions
        entry.directory = directory ? { ...directory, sshAllowed, generation } : undefined
        entry.sessionsKey = sessionsKey
        // Both are this Mac's page's alone: no other computer's window hears of the change.
        changed('attention')
      }
      entry.lastSnapshot = result.snapshot
      try {
        onSnapshot(hostId, result.snapshot)
      } catch {
        /* Notifications cannot stop the list. */
      }
    }
    if (result.state === 'online') {
      const record = entry.record
      const target = sshBinding(hostId)?.sshTarget
      const name = target && parseSshTarget(target)?.isAlias ? nameFromSshTarget(target) : (result.name ?? record.name)
      const version = result.version ?? record.lastVersion
      if (
        (name !== record.name || version !== record.lastVersion)
        && adopt(entry, { ...record, name, ...(version ? { lastVersion: version } : {}) })
      )
        changed()
    }
    apply(entry, { kind: result.state })
  }

  // The editable list can describe a tunnel, but it cannot grant SSH management.
  function sshBinding(hostId) {
    const entry = entries.get(hostId)
    if (!entry || !entry.store.current() || !['online', 'offline', 'connecting', 'sleeping', 'stopping'].includes(entry.status.state))
      return
    const bound = entry.store.binding?.()
    if (!bound || bound.origin !== entry.record.origin || !canonicalSshTarget(bound.sshTarget)) return
    return {
      sshTarget: bound.sshTarget,
      managedKey: bound.managedKey === true,
      ...(bound.kind === 'ssh' ? { loopbackPort: Number(new URL(bound.origin).port) } : {}),
    }
  }

  function sshToolsBinding(hostId, projectId) {
    const entry = entries.get(hostId)
    if (
      !entry
      || entry.status.state !== 'online'
      || !entry.directory?.sshAllowed
      || (projectId !== undefined && !entry.directory.projects.some(item => item.id === projectId))
    )
      return
    return sshBinding(hostId)
  }

  async function attach(listed, store, options = {}) {
    // The encrypted record decides where the credential goes; a listed origin or SSH target that disagrees is not used.
    const bound = store.binding?.()
    let record = listed
    if (bound?.kind === 'ssh') {
      if (listed.kind !== 'ssh' || bound.origin !== listed.origin || bound.sshTarget !== listed.sshTarget) {
        log('电脑列表中的地址与加密凭据不一致，已按凭据恢复')
        const { origin: _o, sshTarget: _s, ...rest } = listed
        record = { ...rest, kind: 'ssh', origin: bound.origin, sshTarget: bound.sshTarget }
      }
    } else if (bound && (listed.kind !== 'https' || bound.origin !== listed.origin)) {
      log('电脑列表中的地址与加密凭据不一致，已按凭据恢复')
      const { sshTarget: _s, ...rest } = listed
      record = { ...rest, kind: 'https', origin: bound.origin }
    }
    /** @type {any} */
    let entry
    const proxy = makeProxy({
      hostId: record.hostId,
      kind: record.kind,
      origin: record.origin,
      ...(record.sshTarget ? { sshTarget: record.sshTarget } : {}),
      ...(options.initialUiSource ? { initialUiSource: options.initialUiSource } : {}),
      store,
      onStatus: event => {
        if (entry && entries.get(record.hostId) === entry) apply(entry, event)
      },
    })
    entry = {
      record,
      store,
      proxy,
      status: {
        // No credential on this Mac (a restore or a migration leaves the list without the excluded credential files)
        // ends the same way as a removal there, with nothing to connect with; it is not the same news, so it says which.
        ...(store.current() ? { state: 'connecting' } : { state: 'revoked', reason: 'credential-missing' }),
        ...(record.lastSeenAt ? { lastSeenAt: Date.parse(record.lastSeenAt) } : {}),
      },
      failures: 0,
      seenWritten: now(),
    }
    entry.stopRenewal = proxy.startRenewalTimer?.()
    entries.set(record.hostId, entry)
    if (record !== listed) void save()
    return entry
  }

  /** Loads the saved list and starts looking at each computer. */
  async function start() {
    try {
      const saved = await readComputers(directory)
      damaged = saved.damaged
      whole = !saved.damaged
      if (damaged) log('电脑列表文件无法读取，已按空列表处理')
      const remoteRecords = saved.computers.filter(
        record => (record.kind === 'https' || record.kind === 'ssh') && record.hostId !== localHostId,
      )
      // Open all remote credential stores concurrently while attaching in saved order.
      const opened = await Promise.all(
        remoteRecords.map(async record => {
          try {
            return { record, store: await openStore(record.hostId) }
          } catch (error) {
            return { record, error }
          }
        }),
      )
      for (const item of opened) {
        if ('error' in item) {
          unavailable.add(item.record.hostId)
          log(`无法打开其他电脑的设备凭据：${item.error instanceof Error ? item.error.message : '未知错误'}`)
          continue
        }
        try {
          const entry = await attach(item.record, item.store)
          void probe(entry.record.hostId)
        } catch (error) {
          unavailable.add(item.record.hostId)
          log(`无法打开其他电脑的设备凭据：${error instanceof Error ? error.message : '未知错误'}`)
        }
      }
    } finally {
      listed = true
      // Told before anything that waited for the list goes on: a place opened on a computer the moment the list is read
      // must find that computer already on the page. (The push leaves in a microtask; those waiters resume in later ones.)
      changed()
      markListed()
    }
  }

  /**
   * The list as a page sees it. `full` (this Mac's own page) adds each address and an addition in progress; another
   * computer's page gets names, states and versions only.
   */
  function view({ full = false } = {}) {
    const here = local()
    const items = [
      { hostId: localHostId, name: here.name ?? '这台 Mac', local: true, state: here.state },
      ...[...entries.values()].map(entry => ({
        hostId: entry.record.hostId,
        name: entry.record.name,
        local: false,
        state: entry.status.state,
        // Another computer's page learns when one was last seen only while it is away, to the minute: a look at a
        // computer that answers moves nothing it can see.
        ...(entry.status.lastSeenAt !== undefined && (full || (entry.status.state !== 'online' && entry.status.state !== 'connecting'))
          ? { lastSeenAt: new Date(full ? entry.status.lastSeenAt : Math.floor(entry.status.lastSeenAt / 60_000) * 60_000).toISOString() }
          : {}),
        ...(entry.record.lastVersion ? { version: entry.record.lastVersion } : {}),
        ...(entry.status.reason ? { reason: entry.status.reason } : {}),
        ...(full && entry.record.kind === 'https' ? { origin: entry.record.origin } : {}),
        ...(full && sshBinding(entry.record.hostId) ? { sshTarget: sshBinding(entry.record.hostId)?.sshTarget } : {}),
        ...(full && logins.has(entry.record.hostId) ? { sshAuth: logins.get(entry.record.hostId).type } : {}),
        // What waits there, for this Mac's own page only: titles and kinds, never a message, path or argument.
        ...(full && entry.attention
          ? {
              waiting: entry.attention.items.map(item => ({ hostId: entry.record.hostId, ...item })),
              running: entry.attention.running,
            }
          : {}),
        // That computer's sessions for the unified list, for this Mac's own page only: never another computer's window.
        ...(full && entry.sessions ? { sessions: entry.sessions } : {}),
        ...(full && entry.directory ? entry.directory : {}),
        ...(full && entry.systemdStatus ? { systemdStatus: entry.systemdStatus } : {}),
      })),
    ]
    const computers = distinctNames(items)
    if (!full) return { computers }
    return {
      computers,
      ...(readOnly() ? { problem: 'credentials' } : whole && listed ? { complete: true } : {}),
      adding: adding
        ? {
            stage: adding.stage,
            ...(adding.origin ? { origin: adding.origin } : {}),
            ...(adding.alias ? { alias: adding.alias } : {}),
            ...(adding.sshTarget ? { sshTarget: adding.sshTarget } : {}),
            ...(adding.fingerprint ? { fingerprint: adding.fingerprint } : {}),
            ...(adding.prompt ? { prompt: adding.prompt } : {}),
            ...(adding.managing ? { managing: adding.managing } : {}),
            ...(adding.step ? { step: adding.step } : {}),
            ...(adding.percent !== undefined ? { percent: adding.percent } : {}),
          }
        : null,
    }
  }

  /**
   * Adds the computer of an invitation link (from the clipboard or a code file, read by main). Concurrent calls are
   * refused. A computer already in the list is refused unless it had removed this device, and is then replaced.
   * With `ssh`, the link (or dual-mode HTTPS + SSH tunnel links) is what `ssh.read` fetched over SSH once every refusal
   * here has passed, so a refused add makes no invitation there; while it runs the addition is in progress (`stage: 'ssh'`)
   * and 取消 stops it.
   * @param {string | undefined} text
   * @param {{ existingId?: string, alias?: string, sshTarget?: string, generateKey?: () => any, parseTunnelLink?: (raw: string) => any, openTunnel?: (input: { target: string, remotePort: number, controlPath?: string, managedKey?: boolean }) => any, read: (signal: AbortSignal, publicKey?: string, onPrompt?: (prompt: any) => Promise<any>, onStep?: (step:string, progress?:number)=>void) => Promise<string | { primary: string, tunnel?: string, managedKeyInstalled?: boolean, port?:number, update?:string, systemdStatus?: string, temporaryAuth?:string, controlPath?: string, closeControlMaster?: () => Promise<void> }> }} [ssh]
   */
  async function add(text, ssh) {
    if (!listed) await whenListed
    if (readOnly()) return refusal(409, 'computers-read-only', READ_ONLY)
    if (adding) return refusal(409, 'add-busy', '正在添加其他电脑。')
    const given = ssh ? undefined : parseLink(text ?? '')
    if (!ssh && !given) return refusal(400, 'invalid-link', '没有找到电脑链接。请在那台电脑的 Latch 里点「复制链接」。')
    const existing = ssh?.existingId ? entries.get(ssh.existingId) : undefined
    if (ssh?.existingId && (!existing || !ssh.sshTarget || ssh.sshTarget !== sshBinding(ssh.existingId)?.sshTarget))
      return refusal(403, 'forbidden', '无法核对 SSH 连接。')
    if (!existing && entries.size + 1 >= COMPUTER_LIMIT && ![...entries.values()].some(entry => entry.status.state === 'revoked'))
      return refusal(409, 'too-many-computers', `最多添加 ${COMPUTER_LIMIT - 1} 台其他电脑。`)
    const controller = new AbortController()
    const sshLabel = ssh?.sshTarget ?? ssh?.alias
    /** @type {{ stage: string, origin?: string, alias?: string, sshTarget?: string, fingerprint?: string, prompt?: any, step?:string, percent?:number, managing?:string, resolvePrompt?: (value: any) => boolean, controller: AbortController }} */
    const progress = given
      ? { stage: 'checking', origin: given.origin, controller }
      : {
          stage: 'ssh',
          ...(ssh?.existingId ? { managing: ssh.existingId } : {}),
          ...(ssh?.alias ? { alias: ssh.alias } : {}),
          ...(ssh?.sshTarget ? { sshTarget: ssh.sshTarget } : {}),
          controller,
        }
    adding = progress
    changed()
    const onStep = (step, percent) => {
      if (adding !== progress || controller.signal.aborted) return
      progress.step = step
      progress.percent = percent
      changed('attention')
    }
    const refuseHost = hostId => {
      if (hostId === localHostId) return { code: 'computer-self', message: '这是这台 Mac 自己。' }
      const existing = entries.get(hostId)
      return existing && existing.status.state !== 'revoked' ? { code: 'computer-added', message: '已添加这台电脑。' } : undefined
    }
    const onWaiting = ({ fingerprint }) => {
      if (!adding) return
      adding.stage = 'waiting'
      adding.fingerprint = fingerprint
      changed()
    }
    const onPrompt = promptInfo =>
      new Promise(resolvePrompt => {
        if (!adding || adding !== progress || controller.signal.aborted) {
          resolvePrompt(null)
          return
        }
        const id = `ask_${++promptSeq}`
        progress.prompt = { id, ...promptInfo }
        progress.resolvePrompt = value => {
          if (progress.prompt?.id !== id) return false
          delete progress.prompt
          delete progress.resolvePrompt
          changed()
          resolvePrompt(value)
          return true
        }
        changed()
      })
    let closeControlMaster
    let temporaryAuth
    function retainLogin(hostId, controlPath) {
      closeLogin(hostId)
      if (temporaryAuth && closeControlMaster && controlPath) {
        logins.set(hostId, { type: temporaryAuth, controlPath, close: closeControlMaster })
        closeControlMaster = undefined
      }
    }
    try {
      const preparedKey = ssh?.generateKey ? ssh.generateKey() : undefined
      let httpsLink = given
      let tunnelLink
      let managedKeyInstalled = false
      let fetchedControlPath
      let fetchedSystemdStatus
      if (!httpsLink && ssh) {
        const fetched = await ssh.read(controller.signal, preparedKey?.publicKey, onPrompt, onStep)
        if (typeof fetched === 'object' && fetched !== null) {
          closeControlMaster = fetched.closeControlMaster
          fetchedControlPath = fetched.controlPath
          managedKeyInstalled = fetched.managedKeyInstalled === true
          temporaryAuth = fetched.temporaryAuth
          fetchedSystemdStatus = fetched.systemdStatus
        }
        if (controller.signal.aborted) throw Object.assign(new Error('已取消添加'), { code: 'add-cancelled', status: 499 })
        if (existing && ssh.existingId) {
          const hostId = ssh.existingId
          const bound = existing.store.binding?.()
          if (!bound || entries.get(hostId) !== existing || sshBinding(hostId)?.sshTarget !== sshLabel || typeof fetched !== 'object')
            return refusal(403, 'forbidden', '连接已改变，请重试。')
          // The Host binds devices to the whole origin. Sending a still-valid credential to a
          // different port would cause a listener-mismatch and lose this pairing.
          if (bound.kind === 'ssh' && fetched.port !== undefined && fetched.port !== Number(new URL(bound.origin).port))
            return refusal(409, 'ssh-port-changed', '远端 Host 使用的端口已改变，原配对已保留。')
          if (fetched.update === 'current' && !managedKeyInstalled && !temporaryAuth) {
            if (fetchedSystemdStatus) {
              existing.systemdStatus = fetchedSystemdStatus
              changed()
            }
            return { ok: true, hostId, update: 'current', ...(fetchedSystemdStatus ? { systemdStatus: fetchedSystemdStatus } : {}) }
          }
          if (fetchedSystemdStatus && !fetched.update && !managedKeyInstalled && !temporaryAuth && existing.status.state === 'online') {
            existing.systemdStatus = fetchedSystemdStatus
            retainLogin(hostId, fetchedControlPath)
            changed()
            return { ok: true, hostId, systemdStatus: fetchedSystemdStatus }
          }
          if (managedKeyInstalled && !bound.managedKey) await existing.store.setBinding({ ...bound, managedKey: true })
          if (entries.get(hostId) !== existing || controller.signal.aborted || existing.status.state === 'revoked')
            return refusal(409, 'add-cancelled', '已取消连接')
          retainLogin(hostId, fetchedControlPath)
          const priorUiSource = existing.proxy.uiSource?.()
          if (existing.timer !== undefined) clearTimer(existing.timer)
          existing.watcher?.close()
          existing.stopRenewal?.()
          existing.proxy.close?.()
          const entry = await attach(existing.record, existing.store, { initialUiSource: priorUiSource })
          if (fetchedSystemdStatus) entry.systemdStatus = fetchedSystemdStatus
          else if (existing.systemdStatus) entry.systemdStatus = existing.systemdStatus
          await probe(hostId, { force: true })
          changed()
          if (entry.status.state !== 'online') return refusal(502, 'ssh-paired-offline', '已配对，未能重新连接。')
          const uiReloadRequired = priorUiSource === 'remote' && entry.proxy.state?.().uiMode === 'headless'
          return {
            ok: true,
            hostId,
            ...(fetched.update ? { update: fetched.update } : {}),
            ...(fetchedSystemdStatus ? { systemdStatus: fetchedSystemdStatus } : {}),
            ...(uiReloadRequired ? { uiReloadRequired: true } : {}),
          }
        }
        const primaryText = typeof fetched === 'string' ? fetched : (fetched?.primary ?? '')
        const secondaryText = typeof fetched === 'object' && fetched !== null ? fetched.tunnel : undefined
        httpsLink = parseLink(primaryText)
        tunnelLink = ssh.parseTunnelLink ? ssh.parseTunnelLink(secondaryText ?? primaryText) : undefined
        if (!httpsLink && !tunnelLink) {
          throw Object.assign(new Error('没能经 SSH 取得那台电脑的邀请。'), { code: 'ssh-failed', status: 502 })
        }
      }

      const enrollViaTunnel = async candidate => {
        if (!ssh?.openTunnel || !sshLabel) {
          throw Object.assign(new Error('没能经 SSH 取得那台电脑的邀请。'), { code: 'ssh-failed', status: 502 })
        }
        progress.stage = 'checking'
        delete progress.origin
        changed()
        const tunnelTransport = ssh.openTunnel({
          target: sshLabel,
          remotePort: candidate.port,
          ...(fetchedControlPath ? { controlPath: fetchedControlPath } : {}),
          ...(managedKeyInstalled ? { managedKey: true } : {}),
        })
        try {
          const enrolled = await enroll(
            { origin: candidate.origin, code: candidate.code },
            {
              transport: 'ssh',
              ...(preparedKey ? { key: preparedKey } : {}),
              request: tunnelTransport,
              signal: controller.signal,
              onWaiting,
              refuse: refuseHost,
            },
          )
          return { enrolled, mode: 'ssh', origin: candidate.origin }
        } finally {
          tunnelTransport.close?.()
        }
      }

      let outcome
      if (httpsLink) {
        progress.stage = 'checking'
        progress.origin = httpsLink.origin
        changed()
        try {
          const enrolled = await enroll(httpsLink, {
            ...(preparedKey ? { key: preparedKey } : {}),
            signal: controller.signal,
            onWaiting,
            refuse: refuseHost,
          })
          outcome = { enrolled, mode: 'https', origin: httpsLink.origin }
        } catch (error) {
          const state = error && typeof error === 'object' ? Reflect.get(error, 'state') : undefined
          const canFallback =
            tunnelLink !== undefined
            && ssh?.openTunnel !== undefined
            && !controller.signal.aborted
            && (state === 'offline' || state === 'cert-error')
          if (!canFallback) throw error
          outcome = await enrollViaTunnel(tunnelLink)
        }
      } else {
        outcome = await enrollViaTunnel(tunnelLink)
      }

      const { enrolled: result, mode, origin } = outcome
      const previous = entries.get(result.hostId)
      if (previous) await drop(previous)
      const store = await openStore(result.hostId)
      if (mode === 'ssh') {
        await store.commit({
          key: result.key,
          deviceId: result.deviceId,
          credential: result.credential,
          binding: {
            kind: 'ssh',
            sshTarget: sshLabel,
            origin,
            ...(managedKeyInstalled ? { managedKey: true } : {}),
          },
        })
      } else {
        await store.commit({
          key: result.key,
          deviceId: result.deviceId,
          credential: result.credential,
          ...(result.certificate
            ? {
                binding: {
                  origin,
                  certificate: result.certificate,
                  // Hybrid enrollment: keep the independently established management channel only for
                  // the identity named by the key-bound invitation delivered in this same SSH exchange.
                  ...(preparedKey && sshLabel && tunnelLink?.hostId === result.hostId
                    ? { sshTarget: sshLabel, ...(managedKeyInstalled ? { managedKey: true } : {}) }
                    : {}),
                },
              }
            : {}),
        })
      }
      const record =
        mode === 'ssh'
          ? {
              hostId: result.hostId,
              kind: 'ssh',
              sshTarget: sshLabel,
              origin,
              name: nameFromSshTarget(sshLabel),
              addedAt: new Date(now()).toISOString(),
            }
          : {
              hostId: result.hostId,
              kind: 'https',
              origin,
              name: nameFromOrigin(origin),
              addedAt: new Date(now()).toISOString(),
            }
      if (store.binding?.()?.sshTarget) retainLogin(result.hostId, fetchedControlPath)
      const entry = await attach(record, store)
      if (fetchedSystemdStatus) entry.systemdStatus = fetchedSystemdStatus
      await save().catch(() => {})
      await probe(entry.record.hostId)
      changed()
      if (ssh && entry.status.state !== 'online')
        return refusal(502, 'ssh-paired-offline', '已配对，未能建立日常连接。请在电脑列表中重新登录。')
      return { ok: true, hostId: result.hostId, ...(fetchedSystemdStatus ? { systemdStatus: fetchedSystemdStatus } : {}) }
    } catch (error) {
      const failure = /** @type {{ status?: unknown, code?: unknown, state?: unknown, message?: unknown }} */ (error ?? {})
      // Only main's own refusals (a ProxyError's code, a RemoteError's state) keep their words: another error may repeat
      // what the link held.
      const own = typeof failure.code === 'string' ? failure.code : typeof failure.state === 'string' ? failure.state : undefined
      if (own === undefined) log('添加电脑失败')
      const status = typeof failure.status === 'number' ? failure.status : 502
      const message = own !== undefined && typeof failure.message === 'string' ? failure.message : '无法添加这台电脑，请重试。'
      return refusal(status, own ?? 'add-failed', message)
    } finally {
      await closeControlMaster?.().catch(() => {})
      adding = undefined
      changed()
    }
  }

  function answerSshPrompt(promptId, input) {
    if (!adding || typeof promptId !== 'string' || adding.prompt?.id !== promptId || typeof adding.resolvePrompt !== 'function') {
      return refusal(409, 'prompt-expired', '')
    }
    if (!input || typeof input !== 'object') return refusal(400, 'invalid', '')
    if (['host-key', 'install', 'macos-install', 'update', 'start-host', 'restart-host'].includes(adding.prompt.kind)) {
      adding.resolvePrompt({
        accept: input.accept === true,
        ...(adding.prompt.kind === 'install' || adding.prompt.kind === 'update'
          ? { configureSystemd: input.configureSystemd === true }
          : {}),
      })
      return { ok: true }
    }
    if (typeof input.secret !== 'string' || input.secret.length > 1024) return refusal(400, 'invalid', '')
    adding.resolvePrompt({ secret: input.secret, installKey: input.installKey === true })
    return { ok: true }
  }

  function cancelAdd() {
    if (adding?.resolvePrompt) adding.resolvePrompt(null)
    adding?.controller.abort()
    return { ok: true }
  }

  async function drop(entry) {
    if (adding?.managing === entry.record.hostId) cancelAdd()
    closeLogin(entry.record.hostId)
    if (entry.timer !== undefined) clearTimer(entry.timer)
    entry.stopRenewal?.()
    entry.watcher?.close()
    entry.proxy.close?.()
    entries.delete(entry.record.hostId)
    await entry.store.clear().catch(() => log('无法删除其他电脑的设备凭据'))
    try {
      await forgetPartition(entry.record.hostId)
    } catch {
      log('无法清除其他电脑的页面数据')
    }
  }

  /**
   * Removes a computer: revokes this device there when that Host can still be reached as itself, then deletes the
   * credential, the record and the computer's page storage. `revokedThere` says whether that Host confirmed it.
   */
  async function remove(hostId) {
    if (!listed) await whenListed
    if (readOnly()) return refusal(409, 'computers-read-only', READ_ONLY)
    const entry = typeof hostId === 'string' ? entries.get(hostId) : undefined
    if (!entry) return refusal(404, 'computer-not-found', '找不到这台电脑。')
    // Latch's own public key was added to that computer's authorized_keys when it was set up over SSH. Removing the
    // computer here does not reach into that file: the person is told, since this Mac keeps the key for its other computers.
    const keyLeftThere = entry.store.binding?.()?.managedKey === true
    // `revoked` because that computer removed this device: nothing is left to revoke there. `revoked` because this Mac
    // lost the credential: that computer still lists this device, and without the credential it cannot be told.
    const revokedThere = entry.status.state === 'revoked' ? entry.status.reason !== 'credential-missing' : await entry.proxy.revokeSelf()
    if (entries.get(hostId) !== entry) return { ok: true, revokedThere }
    await drop(entry)
    await save().catch(() => {})
    changed()
    return { ok: true, revokedThere, ...(keyLeftThere ? { keyLeftThere: true } : {}) }
  }

  /**
   * Trusts the new certificate of a computer whose certificate changed, after the person chose to: only when its Host
   * proves it serves that certificate with its identity key (remote-proxy.cjs).
   */
  async function trustCertificate(hostId) {
    if (!listed) await whenListed
    if (readOnly()) return refusal(409, 'computers-read-only', READ_ONLY)
    const entry = typeof hostId === 'string' ? entries.get(hostId) : undefined
    if (!entry || entry.status.state !== 'cert-changed') return refusal(404, 'computer-not-found', '找不到这台电脑。')
    const result = await entry.proxy.acceptCertificate()
    if (!result.ok) {
      if (result.reason === 'outdated')
        return refusal(409, 'outdated', '这个地址上的 Latch 不能证明新证书，没有信任它。请先更新那台电脑上的 Latch。')
      if (result.reason === 'offline') return refusal(502, 'host-unavailable', '无法连接到这台电脑，请稍后再试。')
      return refusal(409, 'certificate-refused', '这个地址上的服务器没能证明它是那台电脑，新证书没有被信任。')
    }
    await probe(hostId)
    return { ok: true }
  }

  /** Every session that waits on the person on the computers that answer now; the Dock adds this Mac's own. */
  function waitingTotal() {
    let total = 0
    for (const entry of entries.values()) if (entry.status.state === 'online') total += entry.attention?.count ?? 0
    return total
  }

  /**
   * Whether `taskId` is a session of that computer as main last read it (one that waits there, or one of its listed
   * sessions): this Mac's page opens only these on another computer.
   */
  function waits(hostId, taskId) {
    const entry = entries.get(hostId)
    return (
      entry?.attention?.items.some(item => item.taskId === taskId && !item.room) === true
      || entry?.sessions?.some(item => item.taskId === taskId) === true
      || entry?.pagedSessionIds?.has(taskId) === true
      || entry?.page?.items.some(item => item.taskId === taskId) === true
    )
  }

  function authorityOf(snapshot) {
    const device = snapshot?.device
    return JSON.stringify([
      snapshot?.instanceId,
      device?.id,
      device?.dataScope,
      Array.isArray(device?.scopes) ? [...device.scopes].sort() : null,
    ])
  }

  /** Bounded per-Host paged navigation authority (retains loaded pages 2..N until authority changes or device is revoked). */
  const MAX_PAGED_SESSIONS = 2_000
  async function olderSessions(hostId, after) {
    const entry = entries.get(hostId)
    if (!entry || entry.status.state !== 'online' || !entry.directory || !entry.authority || typeof after !== 'string') return
    if (after !== entry.sessions?.at(-1)?.taskId && after !== entry.page?.items.at(-1)?.taskId) return
    const authority = entry.authority
    const result = await entry.proxy.probe({ after })
    if (
      entries.get(hostId) !== entry
      || stopped
      || entry.status.state !== 'online'
      || entry.authority !== authority
      || result.state !== 'online'
      || authorityOf(result.snapshot) !== authority
    )
      return
    const directory = directoryOf(result.snapshot, hostId, entry.proxy.deviceId?.())
    if (!directory) return
    const items = directorySessions(result.snapshot)
    if (items.some(item => item.taskId === after)) return
    entry.pagedSessionIds ??= new Set()
    for (const item of items) {
      entry.pagedSessionIds.delete(item.taskId)
      entry.pagedSessionIds.add(item.taskId)
      while (entry.pagedSessionIds.size > MAX_PAGED_SESSIONS) {
        const oldest = entry.pagedSessionIds.values().next().value
        if (oldest !== undefined) entry.pagedSessionIds.delete(oldest)
      }
    }
    entry.page = { items, hasMore: directory.hasMoreSessions === true }
    return entry.page
  }

  /**
   * On-demand verification for older remote sessions evicted past the 2,000-entry `pagedSessionIds` cap.
   * Immediately refuses when offline, revoked, or lacking authorized directory scope; re-verifies authority after fetch.
   */
  async function verifyTask(hostId, taskId) {
    if (waits(hostId, taskId)) return true
    const entry = entries.get(hostId)
    if (
      !entry
      || entry.status.state !== 'online'
      || !entry.directory
      || !entry.authority
      || typeof taskId !== 'string'
      || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/u.test(taskId)
      || typeof entry.proxy?.handle !== 'function'
    )
      return false
    const authority = entry.authority
    try {
      const response = await entry.proxy.handle(
        new Request(`latch://h-${hostId}/link/api/tasks/${encodeURIComponent(taskId)}?history=tail`, {
          method: 'GET',
          headers: { accept: 'application/json' },
        }),
        AbortSignal.timeout(8_000),
      )
      if (
        response.status !== 200
        || entries.get(hostId) !== entry
        || stopped
        || entry.status.state !== 'online'
        || entry.authority !== authority
      )
        return false
      const body = await response.json().catch(() => undefined)
      if (entries.get(hostId) !== entry || stopped || entry.status.state !== 'online' || entry.authority !== authority) return false
      const summary = body?.summary
      if (
        !summary
        || summary.id !== taskId
        || summary.archived === true
        || summary.agent
        || summary.generalChat
        || summary.reviewOf
        || summary.roomOf
        || summary.projectCoordinatorOf
      )
        return false
      entry.pagedSessionIds ??= new Set()
      entry.pagedSessionIds.delete(taskId)
      entry.pagedSessionIds.add(taskId)
      while (entry.pagedSessionIds.size > MAX_PAGED_SESSIONS) {
        const oldest = entry.pagedSessionIds.values().next().value
        if (oldest !== undefined) entry.pagedSessionIds.delete(oldest)
      }
      return true
    } catch {
      return false
    }
  }

  /**
   * A Latch window came to the front: computers that answer are looked at again at the faster rate. One that did not
   * answer is asked now instead of at the end of a backoff of up to five minutes: the person is looking at "offline"
   * and has usually just brought the computer or the network back. At most once per retry interval, so switching
   * windows back and forth does not turn into a stream of requests; a computer that said when it returns is left to that.
   */
  function refocus() {
    for (const [hostId, entry] of entries) {
      const { state, until } = entry.status
      const wait = (entry.dueAt ?? Infinity) - now()
      if (state === 'online' || state === 'connecting') {
        if (wait > PROBE_FRONT_MS) schedule(entry)
      } else if (
        state !== 'revoked'
        && wait > PROBE_RETRY_MS
        && !((state === 'stopping' || state === 'sleeping') && (until ?? 0) > now())
      ) {
        entry.failures = 0
        entry.dueAt = now() + PROBE_RETRY_MS
        void probe(hostId, { force: true })
      }
    }
  }

  /**
   * The person asked for a look at one computer that is not answering. The backoff is dropped; a look already under way
   * is the one that answers. Resolves the state after it, or undefined for a computer that is not listed or was removed.
   */
  async function retry(hostId) {
    const entry = entries.get(hostId)
    if (stopped || !entry || entry.status.state === 'revoked') return undefined
    if (entry.status.state !== 'online') {
      entry.failures = 0
      await probe(hostId, { force: true })
    }
    return entries.get(hostId) === entry ? entry.status.state : undefined
  }

  /** The Mac woke from sleep: drop offline backoff on every non-revoked computer and probe at once. */
  function resume() {
    if (stopped) return
    for (const [hostId, entry] of entries) {
      if (entry.status.state === 'revoked') continue
      entry.failures = 0
      entry.proxy.resetRenewalBackoff?.()
      entry.watcher?.reconnect()
      if (entry.timer !== undefined) {
        clearTimer(entry.timer)
        entry.timer = undefined
      }
      void probe(hostId, { force: true })
      // The first look usually runs before the network is back, and the next would be 15 seconds later.
      for (const delay of WAKE_RETRY_MS) {
        const timer = setTimer(() => {
          if (stopped || entries.get(hostId) !== entry || entry.status.state === 'online' || entry.status.state === 'revoked') return
          entry.failures = 0
          void probe(hostId, { force: true })
        }, delay)
        timer?.unref?.()
      }
    }
  }

  return {
    start,
    view,
    waitingTotal,
    olderSessions,
    waits,
    verifyTask,
    refocus,
    resume,
    retry,
    /** The name the list shows for a computer (two that share one get part of their hostId). */
    nameOf: hostId => view().computers.find(item => item.hostId === hostId)?.name,
    /** Whether `start` has read the saved list; until then only this Mac is known. */
    isListed: () => listed,
    /** Settles once `start` has read the saved list: what names a computer waits for it, as add and remove do. */
    whenListed: () => whenListed,
    add,
    answerSshPrompt,
    cancelAdd,
    remove,
    trustCertificate,
    probe,
    /** The scheme handlers of a computer in the list. */
    proxyFor: hostId => entries.get(hostId)?.proxy,
    sshBinding,
    sshToolsBinding,
    sshPluginBinding(hostId) {
      // An SSH-managed Mac still serves plugin requests as the paired device. Only headless Hosts accept the CLI route.
      if (entries.get(hostId)?.lastSnapshot?.host?.runtime?.headless !== true) return
      return sshToolsBinding(hostId, undefined)
    },
    sshMaster: hostId => logins.get(hostId)?.controlPath,
    requireSshIdentity: hostId => entries.get(hostId)?.directory?.directoryVersion === 1 || entries.get(hostId)?.record.kind === 'https',
    stateOf: hostId => entries.get(hostId)?.status.state,
    generation: hostId => entries.get(hostId)?.directory?.generation,
    has: hostId => hostId === localHostId || entries.has(hostId),
    /** Listed, even when its credentials could not be opened, or not to be told from a list that did not read: its page storage stays. */
    known: hostId => !whole || entries.has(hostId) || unavailable.has(hostId),
    remotes: () => [...entries.keys()],
    /** Set of remote computer hostIds currently online, without rebuilding the full view. */
    onlineRemotes() {
      const ids = new Set()
      for (const [hostId, entry] of entries) if (entry.status.state === 'online') ids.add(hostId)
      return ids
    },
    stop() {
      stopped = true
      cancelAdd()
      for (const hostId of logins.keys()) closeLogin(hostId)
      for (const entry of entries.values()) {
        if (entry.timer !== undefined) clearTimer(entry.timer)
        entry.stopRenewal?.()
        entry.watcher?.close()
        entry.proxy.close?.()
      }
    },
    /** Resolves once every pending write of the list has finished (tests). */
    settled: () => writes,
  }
}

module.exports = {
  FILE,
  COMPUTER_LIMIT,
  STATES,
  httpsOrigin,
  sshLoopbackOrigin,
  parseComputer,
  parseComputers,
  readComputers,
  writeComputers,
  nextState,
  probeDelay,
  PROBE_FRONT_MS,
  PROBE_BACK_MS,
  distinctNames,
  mixedScript,
  nameFromOrigin,
  nameFromSshTarget,
  createWindowOpener,
  createViewSender,
  createComputers,
  createSenderOf,
  createStartHandler,
  createWorkComputerHandler,
  workAgents,
  whenLoaded,
}
