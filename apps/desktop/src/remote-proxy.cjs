'use strict'

const { defineCopy } = require('./locale.cjs')
// Another computer's Host, reached over its HTTPS entry. Each one gets its own origin `latch://h-<hostId>/` in its own
// session partition; main forwards that origin's requests to the Host and attaches only that Host's credential, picked
// by the request's origin and never by which computer is chosen.
// What binds the credential to that Host is its certificate: the system's trust store must accept it (there is no way
// to trust one anyway), and every request carrying a credential is made only after the handshake showed the exact
// certificate (SHA-256) recorded when the computer was added; any other certificate ends the connection before a byte
// of the request is written. Connections are kept for reuse only per computer and per pinned certificate, each checked
// before its first request (`createConnectionPool`). The origin and that pin live in the encrypted credential record (credentials.cjs), never
// only in computers.json. The hostId in the public health answer guards against a different Latch at the address.
// A new certificate (a renewal) is pinned only when the person asks and the Host proves it serves it: a signature by
// the Host's identity key, whose SHA-256 is the hostId, over the certificate the Host itself serves on that connection
// (`POST /host-proof`). A server without that key cannot sign, and one that relays to the real Host gets a signature
// over the real certificate. Nothing here stops a party that holds the pinned certificate's private key, or the Host's
// identity key.
// The exported helpers are pure where they can be, so they can be tested without Electron.
const http = require('node:http')
const https = require('node:https')
const net = require('node:net')
const tls = require('node:tls')
const { createHash, createPublicKey, randomBytes, verify: verifySignature } = require('node:crypto')
const { isIP } = require('node:net')
const { exchange, readBody } = require('./host.cjs')
const { base32, generateDeviceKey, enrollSigningText, renewSigningText } = require('./credentials.cjs')
const {
  CLEARING_CODES,
  FILE_EDIT_BODY_LIMIT,
  FILE_EDIT_PATH,
  PLUGIN_DRAFT_BODY_LIMIT,
  REQUEST_BODY_LIMIT,
  ProxyError,
  authFailureAction,
  bufferUpstream,
  bufferedResponse,
  cachedAssetResponse,
  classifyRoute,
  createAssetCache,
  appFrameCsp,
  discardRequestBody,
  errorResponse,
  forwardResponseHeaders,
  htmlErrorPage,
  HTML_CSP,
  isAppFrameUrl,
  previewFrameCsp,
  previewFrameName,
  readRequestBody,
  streamedResponse,
  uploadOptions,
  upstreamTarget,
} = require('./proxy.cjs')

const ATTACHMENT_PROCESS_PATH = /^\/link\/api\/attachments\/(?:uploads\/[A-Za-z0-9_-]{22}\/complete|[A-Za-z0-9_-]{22}\/reuse)$/u
const ATTACHMENT_CONTENT_PATH = /^\/link\/api\/attachments\/[A-Za-z0-9_-]{22}\/content$/u
const HOST_ID = /^[a-z2-7]{52}$/
const INVITATION = /^lpi1-[A-Z2-7]{26}$/
/** Host HTTP/SSE API protocol version supported by this Mac Desktop's local UI (matches HOST_API_VERSION). */
const LOCAL_API_VERSION = 1
/** What this Mac's page is told about a computer it cannot drive; that computer's own window still opens its own page. */
const API_MISMATCH = '这台电脑上的 Latch 版本与这台 Mac 不同，请在它自己的窗口中打开。'
/** An invitation link as another computer's 「复制链接」 or `pnpm latch device invite --code-file` writes it. */
const LINK_LIMIT = 2048
const CONTROL_TIMEOUT_MS = 15_000
const HEALTH_TIMEOUT_MS = 10_000
/** A verified hostId is trusted this long; a connection error ends it sooner. Every request still checks the pin. */
const VERIFY_TTL_MS = 60_000
const RENEW_INTERVAL_MS = 24 * 60 * 60 * 1000
const RENEW_RETRY_MS = 60_000
const RENEW_RETRY_MAX_MS = 10 * 60 * 1000
const FIRST_USE_PATH = '/link/api/audit/head'
const SNAPSHOT_LIMIT = 8 * 1024 * 1024
/** Header names a page's request never carries to another computer: its cookies and credentials, and fetch metadata. */
const DROPPED_REQUEST_HEADERS = new Set([
  'cookie',
  'authorization',
  'x-latch-ssh-device-id',
  'x-latch-ssh-gesture',
  'host',
  'origin',
  'referer',
  'forwarded',
  'content-length',
  'expect',
  'connection',
  'keep-alive',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
])
/** Node's names for a certificate the system does not trust or that does not name the address. */
const CERTIFICATE_ERROR = /CERT|SELF_SIGNED|UNABLE_TO_(?:GET|VERIFY)|ERR_TLS_|HOSTNAME|ALTNAME/u
const STATE_UNAVAILABLE = '无法连接到这台电脑。'
const REMOTE_MANAGED = '在这台电脑上由 Latch 应用处理'
const HANDSHAKE_TIMEOUT_MS = 15_000
/** The error code of a handshake that showed another certificate than the pinned one. */
const CERTIFICATE_CHANGED = 'ERR_LATCH_CERTIFICATE_CHANGED'
const FINGERPRINT = /^(?:[0-9A-F]{2}:){31}[0-9A-F]{2}$/u
/** Requests that may share one computer's kept connections at once. */
const POOL_MAX_SOCKETS = 8
/** How long a kept connection waits idle: below the Host's keep-alive (65 s). */
const POOL_IDLE_MS = 30_000
/** Per-computer immutable hashed asset cache (never shared across computers). */
const REMOTE_ASSET_CACHE_BYTES = 16 * 1024 * 1024
const IDEMPOTENT_METHODS = new Set(['GET', 'HEAD', 'OPTIONS'])
const RETRYABLE_RESET_CODES = new Set(['ECONNRESET', 'EPIPE'])

function headerValue(headers, lowerName) {
  const direct = headers[lowerName]
  if (direct !== undefined) return direct
  for (const key in headers) {
    if (key.toLowerCase() === lowerName) return headers[key]
  }
  return undefined
}

/** What a remote request failed on, for the computer's state; `message` is for the page. */
class RemoteError extends Error {
  /** @param {'offline' | 'cert-error' | 'cert-changed' | 'wrong-host' | 'outdated' | 'revoked'} state */
  constructor(state, message) {
    super(message)
    this.state = state
  }
}

const STATE_MESSAGES = {
  offline: '无法连接到这台电脑，请确认它已开机并运行 Latch。',
  'cert-error': '这台电脑的 HTTPS 证书不受信任或与地址不符，已停止连接。',
  'cert-changed': '这台电脑的 HTTPS 证书和添加时不同，在这台 Mac 的 设置 › 电脑 里确认后再连接。',
  'wrong-host': '这个地址上的不是添加时的那台电脑，已停止连接。',
  outdated: '这台电脑上的 Latch 版本较旧，请先在那台电脑上更新。',
  revoked: '这台电脑已移除这台设备，请重新添加。',
}

const HOST_TIMEOUT_COPY = defineCopy(
  { timeout: '那台电脑没有在时限内回答，请稍后再试。' },
  { timeout: 'That computer did not answer in time. Try again in a moment.' },
)
const HOST_TIMEOUT = () => HOST_TIMEOUT_COPY.timeout

const REMOTE_PAGE_FAILURE = defineCopy(
  { ...STATE_MESSAGES, unavailable: STATE_UNAVAILABLE },
  {
    offline: 'Couldn’t reach this computer. Check that it is on and running Latch.',
    'cert-error': 'The HTTPS certificate is untrusted or does not match this address. The connection stopped.',
    'cert-changed': 'The HTTPS certificate changed. Confirm it in Settings › Computers on this Mac to reconnect.',
    'wrong-host': 'This address points to a different computer. The connection stopped.',
    outdated: 'Update Latch on the other computer and try again.',
    revoked: 'This computer removed this device. Add it again.',
    unavailable: 'Couldn’t reach this computer.',
  },
)

const REVOKED_PAGE = defineCopy(
  { text: () => `${STATE_MESSAGES.revoked}在这台 Mac 的 设置 › 电脑 里移除后重新添加。` },
  { text: () => 'This computer removed this device. Remove the computer in Settings › Computers on this Mac and add it again.' },
)

const UI_MISMATCH_PAGE = defineCopy(
  {
    desktopTooOld: '这台电脑上的 Latch 服务协议版本较新，请先更新这台 Mac 上的 Latch 桌面端。',
    localUiMissing: '本机 Latch 桌面端缺少工作区页面资源，请重新安装或构建桌面端。',
  },
  {
    desktopTooOld: 'This computer runs a newer Latch API protocol. Update Latch on this Mac first.',
    localUiMissing: 'Local Latch workspace UI assets are missing on this Mac. Reinstall or rebuild Latch.',
  },
)

/**
 * The HTTPS origin and invitation code of a link for adding a computer: exactly `https://<host>[:port]/link/#pair=<code>`,
 * nothing else around it. Returns undefined for anything else, so main never guesses at a pasted text.
 */
function parseComputerLink(raw) {
  if (typeof raw !== 'string') return undefined
  const text = raw.trim()
  if (text.length === 0 || text.length > LINK_LIMIT || /\s/u.test(text)) return undefined
  let url
  try {
    url = new URL(text)
  } catch {
    return undefined
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.pathname !== '/link/' || url.search) return undefined
  const match = /^#pair=(lpi1-[A-Z2-7]{26})$/u.exec(url.hash)
  if (!match || !INVITATION.test(match[1])) return undefined
  return { origin: url.origin, code: match[1] }
}

/**
 * The loopback origin and invitation code of a link fetched over SSH for a managed SSH tunnel:
 * `http://h-<hostId>.localhost:<port>/link/#pair=<code>`. Never accepted from the clipboard or a file.
 */
function parseSshTunnelLink(raw) {
  if (typeof raw !== 'string') return undefined
  const text = raw.trim()
  if (text.length === 0 || text.length > LINK_LIMIT || /\s/u.test(text)) return undefined
  let url
  try {
    url = new URL(text)
  } catch {
    return undefined
  }
  const hostMatch = /^h-([a-z2-7]{52})\.localhost$/u.exec(url.hostname)
  const port = Number(url.port)
  if (
    url.protocol !== 'http:'
    || !hostMatch
    || !Number.isInteger(port)
    || port < 1
    || port > 65535
    || url.username
    || url.password
    || url.pathname !== '/link/'
    || url.search
  )
    return undefined
  const match = /^#pair=(lpi1-[A-Z2-7]{26})$/u.exec(url.hash)
  if (!match || !INVITATION.test(match[1])) return undefined
  return { origin: url.origin, hostId: hostMatch[1], port, code: match[1] }
}

/** The certificates main trusts for another computer: Node's bundled roots and this system's own trust store. */
let cachedSystemCerts
function systemCertificates() {
  if (!cachedSystemCerts) {
    cachedSystemCerts = [...new Set([...tls.getCACertificates('bundled'), ...tls.getCACertificates('system')])]
  }
  return cachedSystemCerts
}

/**
 * The TLS options of every remote request to `origin`. Product code uses the system's trust for every origin; the tests
 * replace this export (through the module object) to trust their own test certificates.
 * @param {string} _origin
 * @returns {{ ca: string[], lookup?: import('node:net').LookupFunction }}
 */
function tlsOptions(_origin) {
  return { ca: systemCertificates() }
}

/** Whether a request error is the certificate's rather than the network's. */
function certificateFailure(error) {
  const code = error && typeof error === 'object' ? String(Reflect.get(error, 'code') ?? '') : ''
  return CERTIFICATE_ERROR.test(code)
}

/** The certificate each socket of ours showed in its handshake, for a request that reuses a pooled one. */
const fingerprints = new WeakMap()

/**
 * Opens one TLS connection to `url`'s host and hands it to `done` only after the handshake: with `pin`, a certificate
 * other than that one ends the connection before anything is written on it. No session is resumed, so every
 * connection shows its certificate. `reason` names why a connection closed before the hand-off, when the caller knows.
 * @param {URL} url
 * @param {string | undefined} pin
 * @param {(error: Error | null, socket?: import('node:tls').TLSSocket) => void} done
 * @param {() => Error | undefined} [reason]
 * @returns {import('node:tls').TLSSocket}
 */
function openPinned(url, pin, done, reason = () => undefined) {
  const options = module.exports.tlsOptions(url.origin)
  // `URL.hostname` keeps an IPv6 address in brackets; TLS wants it bare, and never as a server name.
  const host = url.hostname.replace(/^\[(.*)\]$/u, '$1')
  let settled = false
  let handed = false
  const finish = (error, socket) => {
    if (settled) return
    settled = true
    done(error, socket)
  }
  const socket = tls.connect({
    host,
    port: Number(url.port || 443),
    ...(isIP(host) ? {} : { servername: host }),
    ca: options.ca,
    rejectUnauthorized: true,
    ALPNProtocols: ['http/1.1'],
    ...(options.lookup ? { lookup: options.lookup } : {}),
  })
  socket.setNoDelay(true)
  socket.setKeepAlive(true, 15_000)
  // A handshake that never ends is given up, also for a stream that has no response timeout. The listener goes with the
  // handshake: a pooled socket's idle timeout must not end it as one.
  const stalled = () => socket.destroy(Object.assign(new Error('TLS 握手超时'), { code: 'ETIMEDOUT' }))
  socket.setTimeout(HANDSHAKE_TIMEOUT_MS, stalled)
  socket.once('error', error => finish(error))
  // Ended before the hand-off (the request's timeout or abort, or the server): the request learns it now.
  socket.once('close', () => {
    if (!handed) finish(reason() ?? Object.assign(new Error('Latch 服务连接中断'), { code: 'ECONNRESET' }))
  })
  socket.once('secureConnect', () => {
    socket.setTimeout(0, stalled)
    const seen = socket.getPeerCertificate()?.fingerprint256
    if (pin !== undefined && seen !== pin) {
      socket.destroy()
      finish(Object.assign(new Error('证书变了'), { code: CERTIFICATE_CHANGED }))
      return
    }
    if (seen) fingerprints.set(socket, seen)
    handed = true
    finish(null, socket)
  })
  return socket
}

/**
 * The kept connections of one other computer: one keep-alive agent per origin and pinned certificate, whose every new
 * socket passes `openPinned` before the agent writes a request on it. Each computer's proxy has a pool of its own, so a
 * socket never carries a request of another computer, and a socket shown one certificate never carries a request pinned
 * to another. At most `maxSockets` requests use it at once; one more goes over a connection of its own rather than
 * waiting, so a slow or held response never starves the rest. Idle sockets close after `idleMs`, below the Host's
 * keep-alive (65 s), so a socket the Host is about to close is rarely picked.
 * @param {{ maxSockets?: number, idleMs?: number }} [options]
 */
function createConnectionPool({ maxSockets = POOL_MAX_SOCKETS, idleMs = POOL_IDLE_MS } = {}) {
  /** @type {Map<string, import('node:https').Agent>} */
  let agents = new Map()
  let busy = 0
  let closed = false

  function agentFor(origin, pin) {
    const key = `${origin}\n${pin}`
    let agent = agents.get(key)
    if (!agent) {
      const url = new URL(origin)
      agent = new https.Agent({ keepAlive: true, keepAliveMsecs: 15_000, maxFreeSockets: maxSockets, timeout: idleMs, scheduling: 'lifo' })
      // The agent's own connections would resume TLS sessions and check nothing; ours check the pin first.
      agent.createConnection = /** @type {any} */ (
        (_options, oncreate) => {
          openPinned(url, pin, oncreate)
          return undefined
        }
      )
      agents.set(key, agent)
    }
    return agent
  }

  /** Lets every in-use socket finish its request and close then; idle ones close now. */
  function retire(agent) {
    agent.keepAlive = false
    for (const sockets of Object.values(agent.freeSockets)) for (const socket of [...(sockets ?? [])]) socket.destroy()
  }

  return {
    /**
     * An agent for one request pinned to `pin`, with `release` for when that request closes; undefined when the pool
     * is closed or full, and the request then takes a connection of its own.
     * @param {string} origin
     * @param {string} pin
     */
    acquire(origin, pin) {
      if (closed || busy >= maxSockets) return undefined
      busy += 1
      let released = false
      return {
        agent: agentFor(origin, pin),
        release: () => {
          if (released) return
          released = true
          // The socket returns to the agent right after the request's close: the slot frees after that, so the next
          // request finds the socket idle rather than opening one more.
          setImmediate(() => {
            busy -= 1
          })
        },
      }
    },
    /** Drops the kept connections, letting requests under way finish (a renewed credential, a failed connection). */
    retire() {
      for (const agent of agents.values()) retire(agent)
      agents = new Map()
    },
    /** Ends every connection, also those under way (a new pin). */
    drop() {
      for (const agent of agents.values()) agent.destroy()
      agents = new Map()
    },
    /** Ends every connection and keeps none again (a removed computer). */
    close() {
      closed = true
      this.drop()
    },
    /** Test view: sockets per state. */
    sockets() {
      let active = 0
      let idle = 0
      for (const agent of agents.values()) {
        for (const list of Object.values(agent.sockets)) active += list?.length ?? 0
        for (const list of Object.values(agent.freeSockets)) idle += list?.length ?? 0
      }
      return { active, idle, busy }
    },
  }
}

/**
 * One HTTPS request to `origin` + `path`, resolving once the response headers arrive (like `socketRequest`), with the
 * SHA-256 of the certificate the handshake showed. Main opens the TLS connection itself and hands it to the request only
 * after the handshake: with `pin`, a certificate other than that one ends the connection before the request (and any
 * credential in it) is written. With `pool` (the computer's own), a pinned GET, HEAD or OPTIONS that is no event stream
 * may reuse a connection of that pool that showed the same pin; anything else opens a connection of its own.
 * @param {string} origin
 * @param {{ method?: string, path: string, headers?: Record<string, string>, body?: Buffer, bodyStream?: ReadableStream<Uint8Array>, bodyLimit?: number, check?: () => void, signal?: AbortSignal, timeoutMs?: number, pin?: string, pool?: ReturnType<typeof createConnectionPool> }} init
 * @returns {Promise<{ request: import('node:http').ClientRequest, response: import('node:http').IncomingMessage, certificate?: string }>}
 */
async function httpsRequest(origin, { method = 'GET', path, headers = {}, body, pin, pool, ...rest }) {
  const url = new URL(path, origin)
  const outgoing = { ...headers }
  if (body !== undefined) outgoing['content-length'] = String(body.length)
  const accept = headerValue(outgoing, 'accept')
  const stream = typeof accept === 'string' && accept.toLowerCase().includes('text/event-stream')
  const idempotent = IDEMPOTENT_METHODS.has(method.toUpperCase())
  const poolable = pool !== undefined && pin !== undefined && !stream && !rest.bodyStream
  const slot = poolable ? pool.acquire(url.origin, pin) : undefined
  if (slot) {
    try {
      const result = await exchange(
        () => {
          let req
          try {
            req = https.request(url, { method, headers: outgoing, agent: slot.agent })
          } catch (error) {
            slot.release()
            throw error
          }
          req.once('close', slot.release)
          return req
        },
        { body, ...rest },
      )
      const socket = result.request.socket
      const certificate = socket ? fingerprints.get(socket) : undefined
      return { ...result, ...(certificate ? { certificate } : {}) }
    } catch (error) {
      slot.release()
      const code = error && typeof error === 'object' ? Reflect.get(error, 'code') : undefined
      const reused = error && typeof error === 'object' && Reflect.get(error, 'reusedSocket') === true
      // A kept socket the Host closed as it was picked: idempotent reads go once more on a new one; writes never replay.
      if (!(idempotent && reused && !rest.signal?.aborted && typeof code === 'string' && RETRYABLE_RESET_CODES.has(code))) throw error
    }
  }
  /** @type {string | undefined} */
  let certificate
  /** @type {import('node:tls').TLSSocket | undefined} */
  let handshake
  let handed = false
  /** Why the request was destroyed before the hand-off, which the request then reports. */
  let ended
  /** @type {(options: object, done: (error: Error | null, socket?: import('node:net').Socket) => void) => undefined} */
  const connect = (_options, done) => {
    handshake = openPinned(
      url,
      pin,
      (error, socket) => {
        if (socket) {
          handed = true
          certificate = fingerprints.get(socket)
        }
        done(error, socket)
      },
      () => ended,
    )
    return undefined
  }
  const result = await exchange(
    () => {
      const req = https.request(url, { method, headers: outgoing, createConnection: /** @type {any} */ (connect) })
      // The request's timeout or the page's abort (both destroy the request) end a handshake still under way at once.
      const destroy = req.destroy.bind(req)
      req.destroy = error => {
        if (!handed) {
          ended = error
          handshake?.destroy()
        }
        return destroy(error)
      }
      req.once('close', () => {
        if (!handed) handshake?.destroy()
      })
      return req
    },
    { body, ...rest },
  )
  return { ...result, ...(certificate ? { certificate } : {}) }
}

/**
 * Creates a `request(origin, init)` transport backed by a managed persistent SSH Unix-socket tunnel (`createSshTunnel`).
 * Uses a dedicated HTTP/1.1 keep-alive agent over the private local 0600 socket so sequential and concurrent API requests
 * multiplex over the single SSH connection without opening a local TCP port or spawning `ssh` per request.
 * @param {{ connect: (signal?: AbortSignal) => Promise<string>, close: () => void }} tunnel
 * @returns {typeof httpsRequest & { close: () => void }}
 */
function createSshRequest(tunnel) {
  let activeSocketPath
  let agent
  function agentFor(socketPath) {
    if (agent && activeSocketPath === socketPath) return agent
    if (agent) agent.destroy()
    activeSocketPath = socketPath
    agent = new http.Agent({
      keepAlive: true,
      keepAliveMsecs: 15_000,
      maxSockets: POOL_MAX_SOCKETS,
      maxFreeSockets: POOL_MAX_SOCKETS,
      timeout: POOL_IDLE_MS,
      scheduling: 'lifo',
    })
    agent.createConnection = (_options, oncreate) => {
      const socket = net.connect(socketPath)
      let handed = false
      socket.once('connect', () => {
        handed = true
        oncreate(null, socket)
      })
      socket.once('error', error => {
        if (!handed) oncreate(error)
      })
      return undefined
    }
    return agent
  }

  /** @type {(origin: string, init: Parameters<typeof httpsRequest>[1]) => ReturnType<typeof httpsRequest>} */
  const sendBase = async (origin, { method = 'GET', path, headers = {}, body, pin: _pin, pool: _pool, ...rest }) => {
    const url = new URL(path, origin)
    const outgoing = { ...headers, host: url.host }
    if (body !== undefined) outgoing['content-length'] = String(body.length)
    const accept = headerValue(outgoing, 'accept')
    const stream = typeof accept === 'string' && accept.toLowerCase().includes('text/event-stream')
    const idempotent = IDEMPOTENT_METHODS.has(method.toUpperCase())
    const useAgent = !stream && !rest.bodyStream
    const attempt = async () => {
      const socketPath = await tunnel.connect(rest.signal)
      const chosenAgent = useAgent ? agentFor(socketPath) : false
      return exchange(
        () =>
          http.request({
            socketPath,
            path: `${url.pathname}${url.search}`,
            method,
            headers: outgoing,
            agent: chosenAgent,
          }),
        { body, ...rest },
      )
    }
    try {
      return await attempt()
    } catch (error) {
      const code = error && typeof error === 'object' ? Reflect.get(error, 'code') : undefined
      const reused = error && typeof error === 'object' && Reflect.get(error, 'reusedSocket') === true
      if (idempotent && reused && !rest.signal?.aborted && typeof code === 'string' && RETRYABLE_RESET_CODES.has(code)) {
        return await attempt()
      }
      throw error
    }
  }
  const send = Object.assign(sendBase, {
    /**
     * Drops the kept connections through the tunnel, letting requests under way finish: the proxy's own pool is not
     * used here (`pool` is ignored above), so its `retire` would leave these, quiet or not, for the next request.
     */
    retire: () => {
      if (!agent) return
      agent.keepAlive = false
      for (const sockets of Object.values(agent.freeSockets)) for (const socket of [...(sockets ?? [])]) socket.destroy()
      agent = undefined
      activeSocketPath = undefined
    },
    close: () => {
      if (agent) {
        agent.destroy()
        agent = undefined
        activeSocketPath = undefined
      }
      tunnel.close()
    },
  })
  return send
}

/** The page's headers without its cookies, credentials, origin or fetch metadata, and with this Host's credential. */
function remoteRequestHeaders(headers, cookie) {
  const result = {}
  const iterable = headers instanceof Headers ? headers : new Headers(headers)
  for (const [name, value] of iterable) {
    const key = headers instanceof Headers ? name : name.toLowerCase()
    if (DROPPED_REQUEST_HEADERS.has(key) || key.startsWith('proxy-') || key.startsWith('x-forwarded-') || key.startsWith('sec-')) continue
    result[key] = value
  }
  if (cookie !== undefined) result.cookie = cookie
  return result
}

/** The value of the credential cookie `name` among a response's Set-Cookie headers; a cleared cookie is none. */
function credentialFromSetCookie(headers, name) {
  const raw = headers?.['set-cookie']
  for (const line of Array.isArray(raw) ? raw : raw === undefined ? [] : [raw]) {
    const text = String(line)
    if (!text.startsWith(`${name}=`)) continue
    const value = text
      .slice(name.length + 1)
      .split(';')[0]
      .trim()
    return value || undefined
  }
  return undefined
}

/** The `host-state` frames of an event stream as they pass, from chunks that may split a frame anywhere. */
function createHostStateReader(onState) {
  let buffer = ''
  return chunk => {
    buffer += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk)
    // Frames end with a blank line; anything longer than a frame can be is dropped rather than kept.
    if (buffer.length > 256 * 1024) buffer = buffer.slice(-64 * 1024)
    let end
    while ((end = buffer.indexOf('\n\n')) >= 0) {
      const frame = buffer.slice(0, end)
      buffer = buffer.slice(end + 2)
      if (!/^event: host-state$/mu.test(frame)) continue
      const data = /^data: (.*)$/mu.exec(frame)?.[1]
      try {
        const value = JSON.parse(data ?? '')
        if (value && value.type === 'host-state' && ['stopping', 'sleeping', 'awake'].includes(value.state))
          onState({
            state: value.state,
            ...(typeof value.reason === 'string' ? { reason: value.reason } : {}),
            ...(Number.isFinite(value.retryAfter) && value.retryAfter > 0 ? { retryAfter: Math.min(value.retryAfter, 3600) } : {}),
          })
      } catch {
        /* Not a frame of the Host's: ignored. */
      }
    }
  }
}

/**
 * Reads the Host's public health answer (without a credential and without a pin) and returns its hostId, optional
 * `apiVersion`/`uiMode`, and the certificate the handshake showed, or throws a RemoteError: `wrong-host` for another
 * Host's, `outdated` for a Host that does not say.
 * @returns {Promise<{ hostId: string, certificate: string | undefined, apiVersion?: number, uiMode?: 'bundled' | 'headless' }>}
 */
async function readHealth(origin, request = httpsRequest) {
  let result
  let certificate
  try {
    const answer = await request(origin, {
      path: '/link/api/health',
      headers: { accept: 'application/json' },
      timeoutMs: HEALTH_TIMEOUT_MS,
    })
    certificate = typeof answer.certificate === 'string' && FINGERPRINT.test(answer.certificate) ? answer.certificate : undefined
    result = await bufferUpstream(answer)
  } catch (error) {
    throw certificateFailure(error)
      ? new RemoteError('cert-error', STATE_MESSAGES['cert-error'])
      : new RemoteError('offline', STATE_MESSAGES.offline)
  }
  if (result.status !== 200 || !result.json || result.json.ok !== true) throw new RemoteError('offline', STATE_MESSAGES.offline)
  const hostId = result.json.hostId
  if (hostId === undefined) throw new RemoteError('outdated', STATE_MESSAGES.outdated)
  if (typeof hostId !== 'string' || !HOST_ID.test(hostId)) throw new RemoteError('wrong-host', STATE_MESSAGES['wrong-host'])
  const apiVersion = Number.isSafeInteger(result.json.apiVersion) && result.json.apiVersion > 0 ? result.json.apiVersion : undefined
  const uiMode = result.json.uiMode === 'bundled' || result.json.uiMode === 'headless' ? result.json.uiMode : undefined
  return {
    hostId,
    certificate,
    ...(apiVersion !== undefined ? { apiVersion } : {}),
    ...(uiMode !== undefined ? { uiMode } : {}),
  }
}

/** The name of a computer as its Host gives it: without `.local`, one line, at most 80 characters (code points). */
function computerNameOf(hostName) {
  if (typeof hostName !== 'string') return undefined
  const name = [
    ...hostName
      .replace(/\.local$/u, '')
      .replace(/[\p{C}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/gu, '')
      .trim(),
  ]
    .slice(0, 80)
    .join('')
    .trim()
  return name || undefined
}

/**
 * What the Host signs with its identity key for `POST /host-proof`: the certificate (Node's `fingerprint256`) it serves
 * on the connection that asked, for the asker's nonce. The same as `certificateProofText` in apps/host/src/identity.ts.
 */
function certificateProofText(hostId, nonce, certificate) {
  return `latch-cert-proof-v1
${hostId}
${nonce}
${certificate}`
}

/**
 * Whether the Host's answer to `POST /host-proof` proves `certificate` for `hostId`: its public key hashes to the hostId
 * (base32 of SHA-256, as apps/host/src/identity.ts derives it) and signs the proof text (ECDSA P-256, IEEE P1363).
 */
function verifyCertificateProof(answer, hostId, nonce, certificate) {
  if (!answer || typeof answer.publicKey !== 'string' || typeof answer.signature !== 'string') return false
  try {
    const spki = Buffer.from(answer.publicKey, 'base64url')
    if (base32(createHash('sha256').update(spki).digest()) !== hostId) return false
    const key = createPublicKey({ key: spki, format: 'der', type: 'spki' })
    return verifySignature(
      'sha256',
      Buffer.from(certificateProofText(hostId, nonce, certificate), 'utf8'),
      { key, dsaEncoding: 'ieee-p1363' },
      Buffer.from(answer.signature, 'base64url'),
    )
  } catch {
    return false
  }
}

/** A version as the Host reports it, or undefined. */
function versionOf(value) {
  return typeof value === 'string' && /^\d{1,6}\.\d{1,6}\.\d{1,6}(?:-[0-9A-Za-z.-]{1,32})?$/u.test(value) ? value : undefined
}

/**
 * Enrolls this Mac with another computer's Host through an invitation link, with a fresh device key that no other Host
 * has seen. The Host asks for its owner's confirmation on that computer; `onWaiting` gets the key's fingerprint to
 * compare meanwhile. Every call after the health answer is pinned to the certificate that answer showed. Resolves the
 * hostId, the certificate, the key, the device ID and the credential; nothing here is logged.
 * @param {object} options
 * @param {{ origin: string, code: string }} options.link
 * @param {string} options.name  this device's name on that Host
 * @param {'https' | 'ssh'} [options.transport]
 * @param {ReturnType<typeof generateDeviceKey>} [options.key]
 * @param {typeof httpsRequest & { close?: () => void }} [options.request]
 * @param {(state: { fingerprint: string, hostId: string }) => void} [options.onWaiting]
 * @param {AbortSignal} [options.signal]
 * @param {(hostId: string) => { code: string, message: string } | undefined} [options.refuse]  main's refusal of a hostId it will not add (`computer-self`, `computer-added`)
 * @param {() => ReturnType<typeof generateDeviceKey>} [options.generateKey]
 * @param {(ms: number) => Promise<void>} [options.wait]
 */
async function enrollRemote({
  link,
  name,
  transport = 'https',
  key: providedKey,
  request = httpsRequest,
  onWaiting,
  signal,
  refuse,
  generateKey = generateDeviceKey,
  wait,
}) {
  const pause = wait ?? (ms => new Promise(done => setTimeout(done, ms)))
  const sshTunnel = transport === 'ssh'
  const { hostId, certificate } = await readHealth(link.origin, request)
  if (!sshTunnel && certificate === undefined) throw new RemoteError('cert-error', STATE_MESSAGES['cert-error'])
  const refused = refuse?.(hostId)
  if (refused) throw new ProxyError(409, refused.code, refused.message)
  const call = async (method, path, value) => {
    if (signal?.aborted) throw new ProxyError(499, 'add-cancelled', '已取消添加')
    try {
      return await bufferUpstream(
        await request(link.origin, {
          method,
          path,
          headers:
            value === undefined ? { accept: 'application/json' } : { accept: 'application/json', 'content-type': 'application/json' },
          ...(value === undefined ? {} : { body: Buffer.from(JSON.stringify(value)) }),
          timeoutMs: CONTROL_TIMEOUT_MS,
          ...(sshTunnel ? {} : { pin: certificate }),
        }),
      )
    } catch (error) {
      if (error instanceof ProxyError) throw error
      throw !sshTunnel && certificateFailure(error)
        ? new RemoteError('cert-error', STATE_MESSAGES['cert-error'])
        : new RemoteError('offline', STATE_MESSAGES.offline)
    }
  }
  // Enrollment failures cross into desktop IPC. Only recognized protocol codes can leave the remote response.
  const publicFailures = new Set([
    'invitation-invalid',
    'invitation-required',
    'enrollment-expired',
    'enrollment-cancelled',
    'presence-unavailable',
    'presence-busy',
    'presence-blocked',
    'presence-cooldown',
    'rate-limited',
  ])
  const failed = result =>
    new ProxyError(
      result.status || 502,
      publicFailures.has(result.json?.error) ? result.json.error : 'add-failed',
      '无法添加这台电脑，请重试。',
    )
  // Every enrollment has a key of its own: a key is never shared between two Hosts.
  const key = providedKey ?? generateKey()
  const created = await call('POST', '/link/api/enrollments', {
    publicKey: key.publicKey,
    name,
    dataScope: 'all',
    invitation: link.code,
  })
  const enrollment = created.json?.enrollment
  if (created.status !== 202 || typeof enrollment?.id !== 'string' || !/^enr_[A-Za-z0-9_-]{22}$/u.test(enrollment.id)) throw failed(created)
  const cancel = () => call('DELETE', `/link/api/enrollments/${enrollment.id}`).catch(() => undefined)
  if (enrollment.fingerprint !== key.fingerprint || typeof enrollment.nonce !== 'string') {
    await cancel()
    throw new ProxyError(502, 'fingerprint-mismatch', '这台设备的密钥和那台电脑读到的不一致，已停止添加。')
  }
  let status = enrollment.status
  if (status === 'pending') onWaiting?.({ fingerprint: key.fingerprint, hostId })
  const until = Math.max(Date.parse(enrollment.expiresAt ?? '') || 0, Date.now() + 120_000) + 5_000
  while (status === 'pending') {
    if (signal?.aborted) {
      await cancel()
      throw new ProxyError(499, 'add-cancelled', '已取消添加')
    }
    if (Date.now() > until) {
      await cancel()
      throw new ProxyError(408, 'add-expired', '等待确认超时，请在那台电脑上重新复制链接。')
    }
    await pause(1_000)
    const polled = await call('GET', `/link/api/enrollments/${enrollment.id}`)
    if (polled.status === 429) continue
    if (polled.status !== 200) throw failed(polled)
    status = polled.json?.enrollment?.status
  }
  if (status !== 'approved')
    throw new ProxyError(403, 'add-denied', status === 'denied' ? '那台电脑拒绝了这台设备。' : '那台电脑没有确认这台设备。')
  const completed = await call('POST', `/link/api/enrollments/${enrollment.id}/complete`, {
    signature: key.sign(enrollSigningText(hostId, enrollment.id, enrollment.nonce)),
  })
  const deviceId = completed.json?.device?.id
  const cookiePrefix = sshTunnel ? `latch_${hostId.slice(0, 8)}` : `__Host-latch_${hostId.slice(0, 8)}`
  const credential = credentialFromSetCookie(completed.headers, cookiePrefix)
  if (completed.status !== 200 || typeof deviceId !== 'string' || credential === undefined) throw failed(completed)
  return { hostId, ...(certificate ? { certificate } : {}), key, deviceId, credential }
}

/**
 * The scheme handlers of one remote computer: its page, its API, its event streams and its preview bootstraps.
 * @param {object} options
 * @param {string} options.hostId
 * @param {string} options.origin  the Host's HTTPS origin as computers.json lists it; the encrypted record's wins
 * @param {'https' | 'ssh'} [options.kind]
 * @param {Awaited<ReturnType<typeof import('./credentials.cjs').openCredentialStore>>} options.store  this Host's alone
 * @param {(event: { kind: string, [key: string]: unknown }) => void} [options.onStatus]  what main learned about the computer
 * @param {(message: string) => void} [options.log]
 * @param {() => number} [options.now]
 * @param {typeof httpsRequest & { close?: () => void }} [options.request]
 * @param {ReturnType<typeof import('./local-ui.cjs').createLocalUi>} [options.localUi]
 * @param {'local' | 'remote'} [options.initialUiSource]
 */
function createRemoteProxy(options) {
  const { hostId, store, onStatus = () => {}, log = () => {}, now = Date.now, request = httpsRequest, localUi, initialUiSource } = options
  const bound = store.binding?.()
  // Never trust `options.kind === 'ssh'` without an HMAC-authenticated encrypted SSH binding in the credential store.
  const sshTunnel = bound !== undefined && 'kind' in bound && bound.kind === 'ssh'
  /** Where the credential goes: the encrypted record's origin, never only what computers.json says. */
  const origin = bound?.origin ?? options.origin
  /**
   * The certificate every credentialed HTTPS request must see, from the encrypted record. Without one nothing is trusted
   * on first sight: the computer is `cert-changed` until its Host proves the certificate (`acceptCertificate`).
   */
  let pin = sshTunnel ? undefined : bound && 'certificate' in bound ? bound.certificate : undefined
  /** A changed certificate the health answer showed for the right hostId, waiting for the person. */
  let offered
  /** This computer's kept connections: never another computer's, and only those that showed the current pin. */
  const pool = createConnectionPool()
  // A sender with kept connections of its own (the SSH tunnel's) retires them whenever the pool is retired.
  if (typeof Reflect.get(request, 'retire') === 'function') {
    const retirePool = pool.retire
    pool.retire = () => {
      retirePool()
      Reflect.get(request, 'retire')()
    }
  }
  /** This computer's immutable content-hashed assets, isolated per proxy and cleared on pin/identity changes. */
  const assets = createAssetCache({ maxBytes: REMOTE_ASSET_CACHE_BYTES })
  if (!HOST_ID.test(hostId)) throw new Error('hostId 格式不正确')
  if (store.hostId !== hostId) throw new Error('设备凭据不属于这台电脑')
  const home = `h-${hostId}`
  const cookieName = sshTunnel ? `latch_${hostId.slice(0, 8)}` : `__Host-latch_${hostId.slice(0, 8)}`
  const assetKey = () => `${origin}\n${sshTunnel ? 'ssh' : (pin ?? '')}`
  let verifiedAt = 0
  let verifying
  let renewing
  let renewAfter = 0
  let retryAt = 0
  let failures = 0
  /** Set when the Host refused this device for good; nothing more is sent with it. */
  let revoked = false
  /**
   * Latest protocol/UI mode seen in `/link/api/health`.
   * @type {{ apiVersion?: number, uiMode?: 'bundled' | 'headless' }}
   */
  let remoteHealth = {}
  /**
   * Document-scoped UI source locked on document load (`/link/` or `/link/index.html`) after credentials + Host
   * identity + pin verification succeed. Subresources and `latch-frame:` follow this lock and never mix sources.
   * May be seeded on relogin from the replaced proxy so an open document keeps loading lazy chunks & frames seamlessly.
   * @type {'local' | 'remote' | undefined}
   */
  let activeUiSource = initialUiSource === 'local' || initialUiSource === 'remote' ? initialUiSource : undefined
  let uiReloadNeeded = false

  function report(event) {
    try {
      onStatus(event)
    } catch {
      /* The state machine's trouble is not the request's. */
    }
  }

  /**
   * The Host's identity, read at most once per VERIFY_TTL_MS and again after any connection error: its hostId, and the
   * certificate, which must be the pinned one (a computer without a pin yet takes this one).
   */
  function verify({ force = false } = {}) {
    if (!force && verifiedAt !== 0 && now() - verifiedAt < VERIFY_TTL_MS) return Promise.resolve()
    verifying ??= (async () => {
      try {
        const seen = await readHealth(origin, request)
        if (seen.hostId !== hostId) throw new RemoteError('wrong-host', STATE_MESSAGES['wrong-host'])
        if (!sshTunnel) {
          if (seen.certificate === undefined) throw new RemoteError('cert-error', STATE_MESSAGES['cert-error'])
          if (seen.certificate !== pin) {
            offered = seen.certificate
            throw new RemoteError('cert-changed', STATE_MESSAGES['cert-changed'])
          }
        }
        verifiedAt = now()
        remoteHealth = { apiVersion: seen.apiVersion, uiMode: seen.uiMode }
      } catch (error) {
        verifiedAt = 0
        pool.retire()
        if (error instanceof RemoteError) {
          if (error.state !== 'offline') {
            assets.clear()
            activeUiSource = undefined
          }
          report({ kind: error.state })
        }
        throw error
      }
    })().finally(() => {
      verifying = undefined
    })
    return verifying
  }

  /**
   * A request to the verified Host; a connection error ends the verification and reports the computer unreachable.
   * @param {string} method
   * @param {string} path
   * @param {Record<string, string>} headers
   * @param {Buffer | undefined} [body]
   * @param {{ skipVerify?: boolean, signal?: AbortSignal, timeoutMs?: number, bodyStream?: ReadableStream<Uint8Array>, bodyLimit?: number }} [extra]
   */
  async function upstream(method, path, headers, body, extra = {}) {
    const { skipVerify = false, ...requestExtra } = extra
    if (!skipVerify) await verify()
    try {
      return await request(origin, { method, path, headers, body, ...requestExtra, pin, pool })
    } catch (error) {
      // A renderer/caller abort is not a remote Host failure; never mark the computer offline or clear verifiedAt.
      if (requestExtra.signal?.aborted) throw new ProxyError(499, 'request-aborted', '请求已取消')
      // One slow answer on a connection that stood is not a computer that is gone. Calling it offline here also closed
      // that computer's SSH terminals and port forwards and greyed its sessions; the regular look decides that instead.
      if (error && typeof error === 'object' && Reflect.get(error, 'code') === 'ETIMEDOUT' && Reflect.get(error, 'answering') === true) {
        // The kept connections may be the ones that went quiet: the next request opens its own. Requests under way finish.
        pool.retire()
        throw new ProxyError(504, 'host-timeout', HOST_TIMEOUT())
      }
      verifiedAt = 0
      pool.retire()
      const code = error && typeof error === 'object' ? Reflect.get(error, 'code') : undefined
      if (code === 'body-too-large') throw error
      if (code === CERTIFICATE_CHANGED) {
        // Another certificate at the address since the last check: nothing was sent; the health answer says what it is.
        await verify({ force: true })
        report({ kind: 'offline' })
        throw new RemoteError('offline', STATE_MESSAGES.offline)
      }
      const state = certificateFailure(error) ? 'cert-error' : 'offline'
      if (state === 'cert-error') assets.clear()
      report({ kind: state })
      throw new RemoteError(state, STATE_MESSAGES[state])
    }
  }

  function credentialCookie() {
    if (revoked) return undefined
    const current = store.current()
    return current ? `${cookieName}=${current.credential}` : undefined
  }

  async function forget(credential) {
    revoked = true
    pool.retire()
    assets.clear()
    heldLook = undefined
    activeUiSource = undefined
    report({ kind: 'revoked' })
    if (store.current()?.credential !== credential) return
    await store.clear()
    log('另一台电脑已移除这台设备，已删除它的凭据与密钥')
  }

  /** The Host's answer about a credential: online when it took it, revoked when it refused it for good. */
  async function judge(status, json, credential) {
    const action = authFailureAction(status, json)
    if (action === 'clear' && credential !== undefined) await forget(credential)
    else if (status !== 401 && status < 500) report({ kind: 'online' })
    return action
  }

  function renewDue() {
    return store.current() !== undefined && !revoked && now() >= retryAt && (renewAfter === 0 || now() >= renewAfter)
  }

  function resetRenewalBackoff() {
    retryAt = 0
    failures = 0
  }

  /** Challenge, sign, renew; the new credential arrives as a cookie, which main keeps and the page never sees. */
  function renew() {
    renewing ??= (async () => {
      const current = store.current()
      if (!current || revoked) return false
      let renewed = false
      try {
        renewed = await renewCredential(current)
      } catch (error) {
        log(`另一台电脑的设备凭据续期失败：${error instanceof Error ? error.message : '未知错误'}`)
      }
      failures = renewed ? 0 : failures + 1
      retryAt = renewed ? 0 : now() + Math.min(RENEW_RETRY_MAX_MS, RENEW_RETRY_MS * 2 ** Math.min(failures - 1, 10))
      return renewed
    })().finally(() => {
      renewing = undefined
    })
    return renewing
  }

  async function control(path, credential, value) {
    const headers = { accept: 'application/json', 'content-type': 'application/json', cookie: `${cookieName}=${credential}` }
    return bufferUpstream(await upstream('POST', path, headers, Buffer.from(JSON.stringify(value)), { timeoutMs: CONTROL_TIMEOUT_MS }))
  }

  async function renewCredential(current) {
    const challenge = await control('/link/api/credentials/challenge', current.credential, {})
    if (challenge.status !== 200 || typeof challenge.json?.nonce !== 'string') {
      await judge(challenge.status, challenge.json, current.credential)
      return false
    }
    const signature = store.sign(renewSigningText(hostId, current.deviceId, challenge.json.nonce))
    const result = await control('/link/api/credentials/renew', current.credential, { nonce: challenge.json.nonce, signature })
    const next = credentialFromSetCookie(result.headers, cookieName)
    if (result.status !== 200 || next === undefined) {
      await judge(result.status, result.json, current.credential)
      return false
    }
    try {
      await store.setCredential(next)
    } catch (error) {
      log(`另一台电脑的设备凭据已续期，但保存失败，继续使用原凭据：${error instanceof Error ? error.message : '未知错误'}`)
      return false
    }
    // Connections kept for the old credential are not reused for the new one.
    pool.retire()
    const due = Date.parse(result.json?.device?.renewAfter ?? '')
    renewAfter = Number.isFinite(due) ? due : now() + RENEW_INTERVAL_MS
    // The Host drops a renewed credential that stays unused for 10 minutes; present it once now.
    try {
      const used = await bufferUpstream(
        await upstream('GET', FIRST_USE_PATH, { accept: 'application/json', cookie: `${cookieName}=${next}` }, undefined, {
          timeoutMs: CONTROL_TIMEOUT_MS,
        }),
      )
      await judge(used.status, used.json, next)
    } catch {
      /* The next request presents it instead. */
    }
    return store.current() !== undefined
  }

  /** Forwards one page request with this Host's credential; renews once on renewal-required (the Host did nothing). */
  async function forward(request, target, route, signal) {
    const api = target.pathname.startsWith('/link/api/')
    const isDocument =
      !api
      && (request.method === 'GET' || request.method === 'HEAD')
      && (target.pathname === '/link/' || target.pathname === '/link' || target.pathname === '/link/index.html')
    // Without a credential the page could only reach an enrollment it cannot finish here: say what to do instead.
    if (isDocument && !credentialCookie()) {
      await discardRequestBody(request)
      activeUiSource = undefined
      return new Response(htmlErrorPage(REVOKED_PAGE.text()), {
        status: 200,
        headers: { 'content-type': 'text/html; charset=utf-8', 'content-security-policy': HTML_CSP, 'cache-control': 'no-store' },
      })
    }
    if (api && !route.public && !credentialCookie()) {
      await discardRequestBody(request)
      return errorResponse(401, revoked ? 'device-revoked' : 'unauthorized', STATE_MESSAGES.revoked)
    }
    // Document navigation decides once (after Host identity + TLS pin verification) whether this page uses Mac's local
    // `dist/web` or the remote Host's bundled UI. Never serve an unverified/revoked local shell or mix asset sources.
    if (isDocument) {
      uiReloadNeeded = false
      await verify()
      const { apiVersion, uiMode } = remoteHealth
      if (apiVersion !== undefined && apiVersion > LOCAL_API_VERSION) {
        if (uiMode === 'bundled') {
          activeUiSource = 'remote'
        } else {
          activeUiSource = undefined
          return new Response(htmlErrorPage(UI_MISMATCH_PAGE.desktopTooOld), {
            status: 502,
            headers: { 'content-type': 'text/html; charset=utf-8', 'content-security-policy': HTML_CSP, 'cache-control': 'no-store' },
          })
        }
      } else if (apiVersion !== undefined && apiVersion < LOCAL_API_VERSION) {
        if (uiMode === 'bundled') {
          activeUiSource = 'remote'
        } else {
          activeUiSource = undefined
          throw new RemoteError('outdated', STATE_MESSAGES.outdated)
        }
      } else if (apiVersion === LOCAL_API_VERSION) {
        if (localUi?.available()) {
          activeUiSource = 'local'
          return localUi.serveAsset(request, target.pathname)
        }
        if (uiMode === 'bundled') {
          activeUiSource = 'remote'
        } else {
          activeUiSource = undefined
          return new Response(htmlErrorPage(UI_MISMATCH_PAGE.localUiMissing), {
            status: 502,
            headers: { 'content-type': 'text/html; charset=utf-8', 'content-security-policy': HTML_CSP, 'cache-control': 'no-store' },
          })
        }
      } else {
        activeUiSource = 'remote'
      }
    }
    if (!api && route.public && activeUiSource === 'local' && localUi?.available()) {
      if (!credentialCookie()) {
        await discardRequestBody(request)
        return errorResponse(401, revoked ? 'device-revoked' : 'unauthorized', STATE_MESSAGES.revoked)
      }
      if (verifiedAt === 0) await verify()
      // If re-verification discovered an incompatible remote API after relogin/upgrade, release the stale lock.
      if (remoteHealth.apiVersion !== undefined && remoteHealth.apiVersion !== LOCAL_API_VERSION) {
        activeUiSource = remoteHealth.uiMode === 'bundled' ? 'remote' : undefined
        if (activeUiSource !== 'remote') return errorResponse(502, 'ui-protocol-mismatch', UI_MISMATCH_PAGE.desktopTooOld)
      } else {
        return localUi.serveAsset(request, target.pathname)
      }
    }
    if (!api && route.public && activeUiSource === 'remote' && localUi?.available()) {
      const checkHeadlessFallback = async () => {
        if (remoteHealth.uiMode !== 'headless' || remoteHealth.apiVersion !== LOCAL_API_VERSION) return undefined
        if (!credentialCookie()) {
          await discardRequestBody(request)
          return errorResponse(401, revoked ? 'device-revoked' : 'unauthorized', STATE_MESSAGES.revoked)
        }
        // Serve exact-path/same-hash compatibility assets (preview-assets, licenses, matching chunks) from Mac's local UI.
        // Never substitute a different hashed JS chunk into an old remote document; flag safe reload instead.
        if (await localUi.hasAsset(target.pathname)) {
          return localUi.serveAsset(request, target.pathname)
        }
        uiReloadNeeded = true
        return new Response(
          JSON.stringify({
            error: 'ui-reload-required',
            message: '远端 Host 已升级为无界面服务，请保存草稿后重新加载页面以切换到本机界面。',
          }),
          {
            status: 410,
            headers: {
              'content-type': 'application/json; charset=utf-8',
              'cache-control': 'no-store',
              'x-latch-ui-reload-required': '1',
            },
          },
        )
      }
      if (remoteHealth.uiMode === 'headless') {
        const handled = await checkHeadlessFallback()
        if (handled) return handled
      }
      if (assets.eligible(request.method, target, request.headers)) {
        const remoteRes = await forwardAsset(request, target, route, signal)
        if (remoteRes.status === 404) {
          await verify().catch(() => {})
          const fallback = await checkHeadlessFallback()
          if (fallback) return fallback
        }
        return remoteRes
      }
    }
    if (!api && route.public && assets.eligible(request.method, target, request.headers)) {
      return forwardAsset(request, target, route, signal)
    }
    const pluginDraft =
      (request.method === 'POST' && target.pathname === '/link/api/plugin-packages')
      || (request.method === 'PUT' && /^\/link\/api\/plugin-packages\/[A-Za-z0-9_-]{1,64}$/u.test(target.pathname))
    const fileEdit = request.method === 'PUT' && FILE_EDIT_PATH.test(target.pathname)
    const body = await readRequestBody(
      request,
      pluginDraft ? PLUGIN_DRAFT_BODY_LIMIT : fileEdit ? FILE_EDIT_BODY_LIMIT : REQUEST_BODY_LIMIT,
    )
    if (api && (renewing || (renewAfter !== 0 && renewDue()))) await renew()
    // The Host can check the entire file before answering. As on this Mac, the page bounds that wait.
    const processingAttachment =
      (request.method === 'POST' && ATTACHMENT_PROCESS_PATH.test(target.path))
      || ((request.method === 'GET' || request.method === 'HEAD') && ATTACHMENT_CONTENT_PATH.test(target.path))
    const accept = request.headers.get('accept') ?? ''
    const isEventStream = accept.toLowerCase().includes('text/event-stream')
    // Static files are public: they go without a credential.
    let cookie = api ? credentialCookie() : undefined
    const send = () =>
      upstream(request.method, target.path, remoteRequestHeaders(request.headers, cookie), body, {
        ...(signal ? { signal } : {}),
        ...(isEventStream || processingAttachment ? {} : { timeoutMs: 30_000 }),
      })
    let result = await send()
    if (api && result.response.statusCode === 401) {
      let failure = await bufferUpstream(result)
      let action = authFailureAction(401, failure.json)
      if (action === 'renew' && cookie !== undefined) {
        // Another request may already have renewed the credential this one was sent with.
        const latest = credentialCookie()
        const renewed = latest !== undefined && latest !== cookie ? true : renewing || now() >= retryAt ? await renew() : false
        if (renewed && credentialCookie()) {
          cookie = credentialCookie()
          result = await send()
          if (result.response.statusCode !== 401) return finish(result, request.method, route, target)
          failure = await bufferUpstream(result)
          action = authFailureAction(401, failure.json)
        }
      }
      if (cookie !== undefined) await judge(401, failure.json, cookie.slice(cookieName.length + 1))
      return bufferedResponse(failure, request.method)
    }
    return finish(result, request.method, route, target)
  }

  /** Serves an immutable content-hashed static asset for this remote computer from its isolated cache when verified. */
  async function forwardAsset(request, target, route, signal) {
    const key = assetKey()
    if (verifiedAt !== 0) {
      const kept = assets.get(key, target.pathname)
      if (kept) {
        const hit = cachedAssetResponse(request, kept)
        if (hit) return hit
      }
    }
    const result = await upstream(request.method, target.path, remoteRequestHeaders(request.headers, undefined), undefined, {
      ...(signal ? { signal } : {}),
      timeoutMs: 30_000,
    })
    const { response } = result
    if (request.method !== 'GET' || !assets.keepable(response)) return finish(result, request.method, route, target)
    /** @type {Buffer[] | undefined} */
    let chunks = []
    let size = 0
    const dropChunks = () => {
      chunks = undefined
    }
    response.once('error', dropChunks)
    response.once('close', dropChunks)
    response.once('end', () => {
      if (!chunks || !response.complete || assetKey() !== key) return
      const headers = /** @type {Array<[string, string]>} */ ([...forwardResponseHeaders(response.headers)])
      const encoding =
        typeof response.headers['content-encoding'] === 'string' ? response.headers['content-encoding'].trim().toLowerCase() : undefined
      const etag = typeof response.headers.etag === 'string' ? response.headers.etag.trim() : undefined
      assets.put(key, target.pathname, {
        status: response.statusCode,
        headers,
        bytes: Buffer.concat(chunks, size),
        ...(encoding ? { encoding } : {}),
        ...(etag ? { etag } : {}),
      })
      chunks = undefined
    })
    return streamedResponse(result, request.method, chunk => {
      if (!chunks) return
      size += chunk.length
      if (size > assets.maxEntryBytes) chunks = undefined
      else chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
    })
  }

  async function finish(result, method, route, target) {
    const status = result.response.statusCode
    if (target.pathname.startsWith('/link/api/') && status < 500 && status !== 401) report({ kind: 'online' })
    if (route.selfRevoke && status >= 200 && status < 300) {
      const current = store.current()
      if (current) await forget(current.credential)
    }
    const observe =
      target.pathname === '/link/api/events' ? createHostStateReader(state => report({ kind: 'host-state', ...state })) : undefined
    return streamedResponse(result, method, observe)
  }

  async function forwardUpload(request, target, signal) {
    const cookie = credentialCookie()
    if (!cookie) {
      await discardRequestBody(request)
      return errorResponse(401, revoked ? 'device-revoked' : 'unauthorized', STATE_MESSAGES.revoked)
    }
    const upload = await uploadOptions(request, target)
    let result
    try {
      result = await upstream(request.method, target.path, remoteRequestHeaders(request.headers, cookie), undefined, {
        ...upload,
        signal,
      })
    } catch (error) {
      if (error && typeof error === 'object' && Reflect.get(error, 'code') === 'body-too-large')
        throw new ProxyError(413, 'body-too-large', '请求内容过长')
      throw error
    }
    if (result.response.statusCode !== 401) return finish(result, request.method, { kind: 'forward' }, target)
    const failure = await bufferUpstream(result)
    const action = await judge(401, failure.json, cookie.slice(cookieName.length + 1))
    if (action === 'renew' && (renewing || now() >= retryAt) && (await renew()))
      return errorResponse(409, 'upload-retry', '连接凭据已更新，请重试上传。')
    return bufferedResponse(failure, request.method)
  }

  function refused(pathname, error) {
    const message = error instanceof RemoteError ? error.message : STATE_UNAVAILABLE
    const code = error instanceof RemoteError ? (error.state === 'offline' ? 'host-unavailable' : error.state) : 'host-unavailable'
    if (pathname.startsWith('/link/api/')) return errorResponse(502, code, message)
    const display =
      error instanceof RemoteError ? (REMOTE_PAGE_FAILURE[error.state] ?? REMOTE_PAGE_FAILURE.unavailable) : REMOTE_PAGE_FAILURE.unavailable
    return new Response(htmlErrorPage(display), {
      status: 502,
      headers: { 'content-type': 'text/html; charset=utf-8', 'content-security-policy': HTML_CSP, 'cache-control': 'no-store' },
    })
  }

  /** The scheme handler of this computer's partition. Main can bound a foreground operation including its response body.
   * @param {Request} request
   * @param {AbortSignal} [signal]
   * @param {{ sameApiOnly?: boolean, pluginAdmin?: () => Promise<Response | undefined> }} [options] `sameApiOnly`: the caller is this Mac's own page, which only speaks this build's API.
   */
  async function handle(request, signal, { sameApiOnly = false, pluginAdmin } = {}) {
    if (request.headers.get('origin') === 'null') {
      await discardRequestBody(request)
      return errorResponse(403, 'untrusted-frame', '文档预览不能访问工作台接口')
    }
    const target = upstreamTarget(request.url, home)
    if (!target) {
      await discardRequestBody(request)
      return errorResponse(404, 'not-found', '页面不存在')
    }
    try {
      const canManagePlugins =
        pluginAdmin
        && (sameApiOnly || activeUiSource === 'local')
        && (target.pathname.startsWith('/link/api/plugin') || target.pathname.startsWith('/link/api/ssh-plugin-settings/'))
      if (sameApiOnly || canManagePlugins) {
        // Decided on the pinned health answer and before anything is forwarded: a Host that reports another version, or none
        // (it predates the field), gets no request written for this build's API.
        await verify()
        if (remoteHealth.apiVersion !== LOCAL_API_VERSION) {
          await discardRequestBody(request)
          return errorResponse(409, 'computer-update-required', API_MISMATCH)
        }
      }
      if (canManagePlugins && credentialCookie()) {
        const response = await pluginAdmin()
        if (response) return response
      }
      const route = classifyRoute(request.method, target.pathname)
      // What only this Mac's own Host does with the desktop app: credentials, enrollment, links for other devices,
      // reporting sleep and stops, updates, files and folders. Another computer's page has none of them.
      if (
        [
          'credentials',
          'cli-presence',
          'host-state',
          'host-update',
          'work-receipt',
          'shell-files',
          'folders',
          'enroll',
          'complete',
        ].includes(route.kind)
        || route.pairing
      ) {
        await discardRequestBody(request)
        return errorResponse(403, 'shell-managed', REMOTE_MANAGED)
      }
      const combinedSignal = request.signal && signal ? AbortSignal.any([request.signal, signal]) : (request.signal ?? signal)
      if (route.kind === 'attachment-upload') return await forwardUpload(request, target, combinedSignal)
      return await forward(request, target, route, combinedSignal)
    } catch (error) {
      if (error instanceof ProxyError) return errorResponse(error.status, error.code, error.message)
      if (!(error instanceof RemoteError)) log(`转发到另一台电脑的请求失败：${error instanceof Error ? error.message : '未知错误'}`)
      return refused(target.pathname, error)
    }
  }

  /** The `latch-frame:` handler of this computer's partition: its fixed preview and plugin page bootstraps. */
  async function previewFrame(request, { ancestorHome = home } = {}) {
    if (!['GET', 'HEAD'].includes(request.method)) return errorResponse(404, 'not-found', '页面不存在')
    const app = isAppFrameUrl(request.url, home)
    const name = app ? undefined : previewFrameName(request.url, home)
    if (!app && name === undefined) return errorResponse(404, 'not-found', '页面不存在')
    if (activeUiSource === 'local' && localUi?.available()) {
      if (!credentialCookie()) return errorResponse(404, 'preview-unavailable', '文档预览器不可用')
      if (verifiedAt === 0) {
        try {
          await verify()
        } catch {
          return errorResponse(404, 'preview-unavailable', '文档预览器不可用')
        }
      }
      return localUi.serveFrame(request, home, ancestorHome)
    }
    // Sandboxed preview/app frames communicate only via postMessage, so a remote-sourced window whose Host upgraded
    // in-place to pure headless (`uiMode: 'headless'`) can safely serve local verified frames instead of returning 404.
    if (
      activeUiSource === 'remote'
      && remoteHealth.uiMode === 'headless'
      && remoteHealth.apiVersion === LOCAL_API_VERSION
      && localUi?.available()
    ) {
      if (!credentialCookie()) return errorResponse(404, 'preview-unavailable', '文档预览器不可用')
      return localUi.serveFrame(request, home, ancestorHome)
    }
    try {
      // The Host serves a bootstrap off host.sock only to a frame; main fetches it as one, without a credential.
      const result = await upstream('GET', app ? '/link/app-frame/runtime.html' : `/link/preview-frame/${name}.html`, {
        'sec-fetch-dest': 'iframe',
      })
      if (result.response.statusCode === 404 && activeUiSource === 'remote' && localUi?.available()) {
        await verify().catch(() => {})
        if (remoteHealth.uiMode === 'headless' && remoteHealth.apiVersion === LOCAL_API_VERSION && credentialCookie()) {
          return localUi.serveFrame(request, home, ancestorHome)
        }
      }
      const bytes = await readBody(result.response, app ? 16 * 1024 * 1024 : 32 * 1024 * 1024)
      const hash = result.response.headers['x-latch-frame-hash']
      const scripts = [...bytes.toString('utf8').matchAll(/<script>([\s\S]*?)<\/script>/gu)]
      if (
        result.response.statusCode !== 200
        || typeof hash !== 'string'
        || !/^sha256-[A-Za-z0-9+/]{43}=$/u.test(hash)
        || scripts.length !== 1
        || `sha256-${createHash('sha256').update(scripts[0][1]).digest('base64')}` !== hash
      )
        return errorResponse(404, 'preview-unavailable', '文档预览器不可用')
      return new Response(request.method === 'HEAD' ? null : bytes, {
        headers: {
          'content-type': 'text/html; charset=utf-8',
          'cache-control': 'no-store',
          'x-content-type-options': 'nosniff',
          'referrer-policy': 'no-referrer',
          'content-security-policy': app ? appFrameCsp(hash, ancestorHome) : previewFrameCsp(name, hash, ancestorHome),
        },
      })
    } catch {
      return errorResponse(404, 'preview-unavailable', '文档预览器不可用')
    }
  }

  /**
   * Main's own look at the computer: when already verified and not forced, proves liveness, TLS pin and auth in a
   * single RTT via the authenticated attention snapshot and refreshes `verifiedAt`. Falls back to `verify({ force: true })`
   * when unverified, forced (e.g. on wake/reconnect), or after a connection/auth/status failure.
   * @param {{ force?: boolean, after?: string }} [probeOptions]
   */
  async function probe(probeOptions = {}) {
    return probeOnce(0, probeOptions?.force === true, probeOptions.after)
  }

  /**
   * The last answer to the periodic look and its tag, for this credential and page. The Host answers 304 while nothing
   * it would send has changed, so a quiet computer costs a few header bytes per look instead of its whole directory,
   * and the caller gets the same object back and can tell at once that nothing moved.
   * @type {{ key: string, etag: string, json: any } | undefined}
   */
  let heldLook

  async function probeOnce(attempt, force, after) {
    if (revoked || !store.current()) {
      if (verifiedAt === 0 && !revoked) {
        try {
          await verify({ force: true })
        } catch (error) {
          return { state: error instanceof RemoteError ? error.state : 'offline' }
        }
      }
      return { state: 'revoked' }
    }
    let verifiedHere = false
    if (force || verifiedAt === 0 || (!sshTunnel && pin === undefined)) {
      try {
        await verify({ force: true })
        verifiedHere = true
      } catch (error) {
        return { state: error instanceof RemoteError ? error.state : 'offline' }
      }
    }
    if (revoked || !store.current()) return { state: 'revoked' }
    if (renewing || (renewAfter !== 0 && renewDue())) await renew()
    const cookie = credentialCookie()
    if (!cookie) return { state: 'revoked' }
    if (verifiedAt === 0 || (!sshTunnel && pin === undefined)) {
      try {
        await verify({ force: true })
        verifiedHere = true
      } catch (error) {
        return { state: error instanceof RemoteError ? error.state : 'offline' }
      }
    }
    const fastPath = !verifiedHere
    const pageAfter = after && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/u.test(after) ? after : undefined
    // A digest, so the held answer does not keep a second copy of the credential.
    const lookKey = `${pageAfter ?? ''}\0${createHash('sha256').update(cookie).digest('base64url')}`
    const held = heldLook?.key === lookKey ? heldLook : undefined
    try {
      // Only what main reads of it; an older Host ignores `part` and answers in full.
      const result = await upstream(
        'GET',
        '/link/api/snapshot?part=attention',
        {
          accept: 'application/json',
          cookie,
          'x-latch-directory': 'v1',
          ...(pageAfter ? { 'x-latch-directory-after': pageAfter } : {}),
          ...(held ? { 'if-none-match': held.etag } : {}),
        },
        undefined,
        {
          timeoutMs: CONTROL_TIMEOUT_MS,
          skipVerify: true,
        },
      )
      let body
      try {
        body = await readBody(result.response, SNAPSHOT_LIMIT, { timeoutMs: 30_000 })
      } catch (error) {
        verifiedAt = 0
        pool.retire()
        throw error
      }
      let json
      let status = result.response.statusCode
      if (status === 304 && held) {
        // Nothing changed there: what was read last time is the answer.
        json = held.json
        status = 200
      } else {
        try {
          json = JSON.parse(body.toString('utf8'))
        } catch {
          json = undefined
        }
        const etag = typeof result.response.headers?.etag === 'string' ? result.response.headers.etag.trim() : ''
        heldLook =
          status === 200 && json && typeof json === 'object' && /^"[\x21\x23-\x7e]{1,128}"$/u.test(etag)
            ? { key: lookKey, etag, json }
            : undefined
      }
      if (status === 401) {
        const action = await judge(401, json, cookie.slice(cookieName.length + 1))
        if (attempt === 0 && action === 'renew' && (renewing || now() >= retryAt) && (await renew())) return probeOnce(1, false, after)
        if (revoked) return { state: 'revoked' }
        if (fastPath) {
          verifiedAt = 0
          pool.retire()
          try {
            await verify({ force: true })
          } catch (error) {
            return { state: error instanceof RemoteError ? error.state : 'offline' }
          }
        }
        return { state: revoked ? 'revoked' : 'offline' }
      }
      // What this device may see changed while the Host was answering: it is there, and what it says now is what counts.
      if (attempt === 0 && status === 403 && json?.error === 'device-scope-changed') return probeOnce(1, false, after)
      if (status !== 200) {
        verifiedAt = 0
        pool.retire()
        if (fastPath) {
          try {
            await verify({ force: true })
          } catch (error) {
            return { state: error instanceof RemoteError ? error.state : 'offline' }
          }
        }
        return { state: 'offline' }
      }
      if (!json || typeof json !== 'object') {
        if (fastPath) {
          verifiedAt = 0
          pool.retire()
          try {
            await verify({ force: true })
          } catch (error) {
            return { state: error instanceof RemoteError ? error.state : 'offline' }
          }
        }
        return { state: 'online', name: undefined, version: undefined }
      }
      const reportedHostId = json.host && typeof json.host === 'object' ? json.host.hostId : undefined
      if (reportedHostId !== undefined && reportedHostId !== hostId) {
        verifiedAt = 0
        pool.retire()
        assets.clear()
        heldLook = undefined
        report({ kind: 'wrong-host' })
        return { state: 'wrong-host' }
      }
      verifiedAt = now()
      if (renewAfter === 0) {
        const due = Date.parse(json?.device?.renewAfter ?? '')
        if (Number.isFinite(due)) renewAfter = due
      }
      return {
        state: 'online',
        name: computerNameOf(json?.hostName),
        version: versionOf(json?.version),
        // For main alone (computers.cjs keeps only what waits there; notifications compare it): never given to a page.
        snapshot: json,
      }
    } catch (error) {
      return { state: error instanceof RemoteError ? error.state : 'offline' }
    }
  }

  /**
   * Revokes this device on that Host (`DELETE /devices/current`) when it can still be reached as itself. Resolves
   * whether the Host confirmed it; the caller deletes the local credential either way.
   */
  async function revokeSelf() {
    const cookie = credentialCookie()
    if (!cookie) return false
    try {
      const result = await bufferUpstream(
        await upstream('DELETE', '/link/api/devices/current', { accept: 'application/json', cookie }, undefined, {
          timeoutMs: CONTROL_TIMEOUT_MS,
        }),
      )
      if (result.status >= 200 && result.status < 300) return true
      // Already gone there: nothing is left to revoke.
      return result.status === 401 && CLEARING_CODES.has(result.json?.error)
    } catch {
      return false
    }
  }

  /** Renews when due: checks at least every 12 hours, and again once a failed attempt's wait has passed. */
  function startRenewalTimer({ setTimer = setTimeout, clearTimer = clearTimeout } = {}) {
    let timer
    let stopped = false
    const tick = async () => {
      if (renewDue()) await renew()
      if (stopped) return
      const due = Math.max(renewAfter, retryAt)
      timer = setTimer(tick, Math.min(12 * 60 * 60 * 1000, Math.max(RENEW_RETRY_MS, due - now())))
      timer?.unref?.()
    }
    timer = setTimer(tick, RENEW_RETRY_MS)
    timer?.unref?.()
    return () => {
      stopped = true
      clearTimer(timer)
    }
  }

  /**
   * Pins the certificate the last check offered, after the person asked to: only when the Host at the address, reached
   * over a connection that shows exactly that certificate, signs it with the identity key whose hash is this hostId.
   * A Host without the route is refused: a real one that reports its hostId has it, so a 404 is no reason to trust.
   * @returns {Promise<{ ok: true } | { ok: false, reason: 'nothing' | 'offline' | 'refused' | 'outdated' }>}
   */
  async function acceptCertificate() {
    const candidate = offered
    const current = store.current()
    if (candidate === undefined || !current || revoked) return { ok: false, reason: 'nothing' }
    let seen
    try {
      seen = await readHealth(origin, request)
    } catch {
      return { ok: false, reason: 'offline' }
    }
    if (seen.hostId !== hostId || seen.certificate !== candidate) return { ok: false, reason: 'refused' }
    const nonce = randomBytes(24).toString('base64url')
    let answer
    try {
      answer = await bufferUpstream(
        await request(origin, {
          method: 'POST',
          path: '/link/api/host-proof',
          headers: { accept: 'application/json', 'content-type': 'application/json' },
          body: Buffer.from(JSON.stringify({ nonce })),
          timeoutMs: CONTROL_TIMEOUT_MS,
          pin: candidate,
        }),
      )
    } catch {
      return { ok: false, reason: 'offline' }
    }
    if (answer.status === 404) return { ok: false, reason: 'outdated' }
    if (answer.status !== 200 || !verifyCertificateProof(answer.json, hostId, nonce, candidate)) return { ok: false, reason: 'refused' }
    try {
      await store.setBinding({
        origin,
        certificate: candidate,
        ...(bound?.sshTarget ? { sshTarget: bound.sshTarget, ...(bound.managedKey ? { managedKey: true } : {}) } : {}),
      })
    } catch {
      return { ok: false, reason: 'offline' }
    }
    pin = candidate
    pool.drop()
    assets.clear()
    activeUiSource = undefined
    if (offered === candidate) offered = undefined
    verifiedAt = now()
    report({ kind: 'connecting' })
    return { ok: true }
  }

  return {
    hostId,
    home,
    origin,
    acceptCertificate,
    deviceId: () => (revoked ? undefined : store.current()?.deviceId),
    handle,
    previewFrame,
    probe,
    renew,
    resetRenewalBackoff,
    revokeSelf,
    startRenewalTimer,
    uiSource: () => activeUiSource,
    uiReloadRequired: () => uiReloadNeeded,
    /** Ends this computer's kept connections for good: it was removed, or main stops. */
    close: () => {
      pool.close()
      assets.clear()
      activeUiSource = undefined
      uiReloadNeeded = false
      const closable = /** @type {{ close?: () => void }} */ (request)
      closable.close?.()
    },
    /** Test and diagnostics view; never contains keys or credentials. */
    state() {
      return {
        verified: verifiedAt !== 0,
        revoked,
        renewAfter,
        retryAt,
        pinned: sshTunnel || pin !== undefined,
        uiSource: activeUiSource,
        uiReloadRequired: uiReloadNeeded,
        apiVersion: remoteHealth.apiVersion,
        uiMode: remoteHealth.uiMode,
        sockets: pool.sockets(),
      }
    },
  }
}

module.exports = {
  HOST_ID,
  LOCAL_API_VERSION,
  VERIFY_TTL_MS,
  STATE_MESSAGES,
  RemoteError,
  parseComputerLink,
  parseSshTunnelLink,
  createSshRequest,
  systemCertificates,
  tlsOptions,
  certificateFailure,
  httpsRequest,
  createConnectionPool,
  remoteRequestHeaders,
  credentialFromSetCookie,
  createHostStateReader,
  readHealth,
  CERTIFICATE_CHANGED,
  certificateProofText,
  verifyCertificateProof,
  computerNameOf,
  versionOf,
  enrollRemote,
  createRemoteProxy,
}
