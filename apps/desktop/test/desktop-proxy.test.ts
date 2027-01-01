import { createHash, createPrivateKey, createPublicKey, randomBytes, randomUUID, verify, type KeyObject } from 'node:crypto'
import { createServer, request as httpRequest, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { chmod, mkdir, mkdtemp, open, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { setTimeout as delay } from 'node:timers/promises'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { TaskMessagesEvent, TaskStateEvent } from '@latch-code/protocol'
import {
  BASE32_VECTORS,
  CANONICAL_JSON_CASES,
  CANONICAL_JSON_VECTOR,
  ENROLL_SIGNING_VECTOR,
  FOLDERS_SIGNING_VECTOR,
  P256_VECTOR,
  RENEW_SIGNING_VECTOR,
} from '@latch-code/testkit'
import { startTestHost } from './helpers/host.ts'

const require = createRequire(import.meta.url)
const { createAttentionReader } = require('../src/notifications.cjs')

interface DeviceKey {
  publicKey: string
  fingerprint: string
  sign(text: string): string
  exportPem(): string
}
interface CredentialStore {
  file: string
  current(): { deviceId: string; credential: string } | undefined
  sign(text: string): string
  signFolders(body: Record<string, unknown>): string
  commit(input: { key: DeviceKey; deviceId: string; credential: string }): Promise<void>
  setCredential(credential: string): Promise<void>
  clear(): Promise<void>
}
interface SafeStorageLike {
  isEncryptionAvailable(): boolean
  encryptString(text: string): Buffer
  decryptString(data: Buffer): string
  getSelectedStorageBackend?(): string
}
interface DialogOptions {
  type: string
  title: string
  message: string
  detail: string
  buttons: string[]
  defaultId: number
  cancelId: number
  noLink: boolean
}
type InvitationResult = { ok: true; url: string } | { ok: false; status: number; error: string; message: string; retryAfter?: number }
interface ShellProxy {
  handle(request: Request, options?: { shell?: boolean }): Promise<Response>
  shellRequest(method: string, path: string, body?: unknown, options?: { timeoutMs?: number }): Promise<{ status: number; json: unknown }>
  renew(): Promise<boolean>
  renewIfDue(): Promise<boolean>
  browserInvitation(): Promise<InvitationResult>
  computerInvitation(): Promise<InvitationResult>
  startRenewalTimer(timers?: { setTimer?(callback: () => void, ms: number): unknown; clearTimer?(timer: unknown): void }): () => void
  state(): { renewAfter: number; retryAt: number; pendingEnrollments: number }
}
interface RouteInfo {
  kind: string
  enrollmentId?: string
  cancelEnrollment?: string
  selfRevoke?: boolean
  public?: boolean
  pairing?: boolean
}

const proxy = require('../src/proxy.cjs') as {
  HTML_CSP: string
  REQUEST_BODY_LIMIT: number
  STREAM_HIGH_WATER_BYTES: number
  RENEW_RETRY_MS: number
  RENEW_RETRY_MAX_MS: number
  EXTERNAL_URL_LIMIT: number
  ProxyError: new (...args: never[]) => Error & { status: number; code: string }
  isAllowedRendererRequest(url: string, options: { packaged: boolean; home?: string }): boolean
  isAllowedRendererDetails(
    details: { url: string; resourceType?: string; frame?: { parent?: unknown; url?: string } | null },
    options: { packaged: boolean; home?: string },
  ): boolean
  parseHostProxyPath(url: string): { hostId: string; apiPath: string; search: string; download: boolean } | undefined
  sanitizeCrossHostResponse(response: Response, options?: { download?: boolean }): Response
  isAppUrl(url: string): boolean
  externalUrl(url: string, userGesture?: boolean): string | undefined
  LOCAL_NETWORK_SETTINGS: string
  NOTIFICATION_SETTINGS: string
  MICROPHONE_SETTINGS: string
  SPEECH_SETTINGS: string
  SHARING_SETTINGS: string
  externalLinkDialog(url: string): DialogOptions
  createDialogGate(): { enter(): boolean; leave(): void }
  createExternalGesture(now?: () => number): {
    mouse(input: { type: string; button?: string }): void
    key(input: { type: string; key: string; code?: string; meta?: boolean; alt?: boolean; isAutoRepeat?: boolean }): void
    setPanelChord(chord: string | undefined): void
    takePanelShortcut(): boolean
    take(): boolean
    capture(): () => boolean
    clear(): void
  }
  createExternalOpener(options: {
    confirm(options: DialogOptions, parent?: unknown): Promise<{ response: number }>
    open(url: string): Promise<unknown>
    gate?: { enter(): boolean; leave(): void }
    log?(text: string): void
  }): (url: string, parent?: unknown, options?: { userGesture?: boolean }) => Promise<boolean>
  BROWSER_INVITATION: { target: string; scopes: string[] }
  COMPUTER_INVITATION: { target: string; scopes: string[] }
  COPIED_LINK_MS: number
  browserInvitationUrl(url: unknown, hostId: string): string | undefined
  computerInvitationUrl(url: unknown, origin: string): string | undefined
  isAppSender(event: unknown): boolean
  createBrowserOpener(options: {
    invite(): Promise<InvitationResult>
    open(url: string): Promise<unknown>
    platform: string
    log?(text: string): void
  }): () => Promise<{ ok: true } | Exclude<InvitationResult, { ok: true }>>
  concealedClipboardEntry(text: string): Record<string, string>
  createLinkCopier(options: {
    invite(): Promise<InvitationResult>
    clipboard: { writeConcealed(text: string): Promise<void>; readText(): Promise<string>; clear(): void | Promise<void> }
    platform: string
    log?(text: string): void
    setTimer?(callback: () => void, ms: number): unknown
    clearTimer?(timer: unknown): void
  }): () => Promise<{ ok: true } | Exclude<InvitationResult, { ok: true }>>
  debugFlagProblems(argv: string[], env: Record<string, string | undefined>): string[]
  unexpectedArguments(args: string[]): string[]
  upstreamTarget(url: string): { path: string; pathname: string } | undefined
  classifyRoute(method: string, pathname: string): RouteInfo
  forwardRequestHeaders(headers: HeadersInit, credential?: string): Record<string, string>
  forwardResponseHeaders(headers: Record<string, string | string[] | undefined> | HeadersInit): Headers
  rewriteEnrollmentBody(text: string, publicKey: string): string
  stripCredential(value: unknown): unknown
  authFailureAction(status: number, body: unknown): 'renew' | 'clear' | undefined
  createShellProxy(options: {
    hostId: string
    store: CredentialStore
    resolveSocket(): Promise<string>
    socketGeneration?(): number
    invalidateSocket?(expectedGeneration?: number): void
    hostTransitioning?(): boolean
    hostLost?(): void
    hostInstance?(): string | undefined
    assetCache?: AssetCache
    log?(text: string): void
    now?(): number
  }): ShellProxy
  createAssetCache(options?: { maxBytes?: number; maxEntryBytes?: number }): AssetCache
  streamedResponse(
    upstream: {
      request: { destroy(): void }
      response: {
        statusCode: number
        headers: Record<string, string | string[] | undefined>
        errored?: Error | null
        destroyed?: boolean
        readableEnded?: boolean
        on(event: string, listener: (chunk: Buffer) => void): void
        once(event: string, listener: (error?: Error) => void): void
        pause(): void
        resume(): void
        destroy(): void
      }
    },
    method: string,
    observe?: (chunk: Buffer) => void,
    broken?: () => void,
  ): Response
}
interface AssetCache {
  get(instance: string | undefined, path: string): { bytes: Buffer } | undefined
  put(instance: string | undefined, path: string, entry: { status: number; headers: Array<[string, string]>; bytes: Buffer }): void
  stats(): { entries: number; bytes: number }
}
const credentials = require('../src/credentials.cjs') as {
  NO_SECURE_STORAGE: string
  base32(bytes: Uint8Array): string
  deviceFingerprint(spki: Uint8Array): string
  enrollSigningText(hostId: string, id: string, nonce: string): string
  renewSigningText(hostId: string, deviceId: string, nonce: string): string
  foldersSigningText(hostId: string, deviceId: string, nonce: string, bodyHash: string): string
  canonicalJson(value: unknown): string
  foldersBodyHash(body: Record<string, unknown>): string
  generateDeviceKey(): DeviceKey
  deviceKeyFrom(privateKey: KeyObject): DeviceKey
  secureStorageProblem(storage: Partial<SafeStorageLike>, platform?: string): string | undefined
  openCredentialStore(options: {
    directory: string
    hostId: string
    safeStorage: SafeStorageLike
    log?(text: string): void
  }): Promise<CredentialStore>
}
const hostModule = require('../src/host.cjs') as {
  parseHostState(value: unknown): Record<string, unknown> | undefined
  readHostStateFile(path: string): Promise<Record<string, unknown> | undefined>
  socketRequest(
    socketPath: string,
    options?: { method?: string; path?: string; headers?: Record<string, string>; body?: Buffer; signal?: AbortSignal; timeoutMs?: number },
  ): Promise<{ request: import('node:http').ClientRequest; response: import('node:http').IncomingMessage }>
  resetSocketPool(): void
  readBody(stream: import('node:http').IncomingMessage, limit: number): Promise<Buffer>
  inspectHostState(
    state: unknown,
    options?: { timeoutMs?: number },
  ): Promise<{ ok: true; info: Record<string, unknown> } | { ok: false; reason: string }>
}

const HOST_ID = P256_VECTOR.hostId
const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

async function directory() {
  const path = await mkdtemp(join(tmpdir(), 'latch-shell-'))
  cleanups.push(() => rm(path, { recursive: true, force: true }))
  return path
}

/** Reversible stand-in for Electron's safeStorage; the output never contains the plaintext. */
function fakeSafeStorage(): SafeStorageLike & { failEncrypt: boolean } {
  const mask = (data: Buffer) => Buffer.from(data.map(byte => byte ^ 0x5a))
  return {
    failEncrypt: false,
    isEncryptionAvailable: () => true,
    encryptString(text) {
      if (this.failEncrypt) throw new Error('Error while encrypting the text provided')
      return Buffer.concat([Buffer.from('fake1'), mask(Buffer.from(text, 'utf8'))])
    },
    decryptString: data => {
      if (data.subarray(0, 5).toString() !== 'fake1') throw new Error('not encrypted by this storage')
      return mask(data.subarray(5)).toString('utf8')
    },
  }
}

function verifyP1363(spki: string, text: string, signature: string) {
  const key = createPublicKey({ key: Buffer.from(spki, 'base64url'), format: 'der', type: 'spki' })
  return verify('sha256', Buffer.from(text, 'utf8'), { key, dsaEncoding: 'ieee-p1363' }, Buffer.from(signature, 'base64url'))
}

const id = (prefix: string) => `${prefix}_${randomBytes(16).toString('base64url')}`
const newCredential = (deviceId: string) => `ldc1.${deviceId}.${randomBytes(32).toString('base64url')}`

interface Seen {
  method: string
  url: string
  headers: IncomingMessage['headers']
  body: string
}
interface FakeDevice {
  publicKey: string
  credential: string
  /** Issued by a renewal and current only from its first use, like the real Host. */
  pending?: { credential: string; issuedAt: number }
  previous: Array<{ credential: string; graceUntil: number }>
}

const PENDING_LIFETIME = 10 * 60_000
const ROTATION_GRACE = 60_000

/**
 * A Host stand-in on a unix socket that implements enrollment, renewal and a few API routes. Renewal follows the
 * real Host: the new credential becomes current on first use, the replaced one is accepted for 60 s, and using it
 * after that revokes the device as a replay.
 */
async function fakeHost(now: () => number = Date.now) {
  const root = await directory()
  const runtime = join(root, 'run')
  await mkdir(runtime, { mode: 0o700 })
  const socketPath = join(runtime, 'host.sock')
  const seen: Seen[] = []
  const state = {
    fingerprintOverride: undefined as string | undefined,
    enrollments: new Map<string, { publicKey: string; nonce: string }>(),
    devices: new Map<string, FakeDevice>(),
    challenges: new Map<string, string>(),
    /** Devices whose current credential is due; cleared when a renewed credential is first used. */
    renewalRequired: new Set<string>(),
    revoked: new Set<string>(),
    replays: 0,
    failChallenge: false,
    failRenew: false,
    /** The renewal is stored but its answer never reaches the shell. */
    dropRenewAnswer: false,
    /** Runs after the Host has issued a renewed credential and before it answers. */
    onRenew: undefined as (() => void) | undefined,
    streamClosed: false,
    renewAfterHeader: undefined as string | undefined,
    invitationUrl: `http://h-${HOST_ID}.localhost:4317/link/#pair=lpi1-${'A'.repeat(26)}`,
    /** The HTTPS entry host-info reports, and the link a `tls` invitation answers with. */
    tlsOrigin: null as string | null,
    computerUrl: `https://latch.example.com:8443/link/#pair=lpi1-${'B'.repeat(26)}`,
  }
  const sendJson = (res: ServerResponse, status: number, value: unknown, headers: Record<string, string | string[]> = {}) => {
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', ...headers })
    res.end(JSON.stringify(value))
  }
  const authenticate = (
    req: IncomingMessage,
    renewal = false,
  ): { error: string; status?: number } | { deviceId: string; device: FakeDevice } => {
    const header = req.headers.authorization
    if (!header?.startsWith('Latch-Device ')) return { error: 'unauthorized' }
    const credential = header.slice('Latch-Device '.length)
    const deviceId = credential.split('.')[1] ?? ''
    const device = state.devices.get(deviceId)
    if (!device) return { error: 'unauthorized' }
    const time = now()
    if (device.pending && time - device.pending.issuedAt > PENDING_LIFETIME) delete device.pending
    if (device.pending?.credential === credential && !state.revoked.has(deviceId)) {
      device.previous.unshift({ credential: device.credential, graceUntil: time + ROTATION_GRACE })
      device.credential = credential
      delete device.pending
      state.renewalRequired.delete(deviceId)
    }
    const previous = device.previous.find(entry => entry.credential === credential)
    if (device.credential !== credential && !previous) return { error: 'unauthorized' }
    if (state.revoked.has(deviceId)) return { error: 'device-revoked' }
    if (previous && time > previous.graceUntil) {
      state.revoked.add(deviceId)
      state.replays++
      return { error: 'device-revoked' }
    }
    if (previous && renewal) return { error: 'credential-rotated', status: 409 }
    return { deviceId, device }
  }
  const server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', chunk => chunks.push(chunk))
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8')
      const url = req.url ?? '/'
      seen.push({ method: req.method ?? 'GET', url, headers: req.headers, body })
      const completeMatch = /^\/link\/api\/enrollments\/([^/]+)\/complete$/.exec(url)
      if (req.method === 'POST' && url === '/link/api/enrollments') {
        const input = JSON.parse(body) as { publicKey: string }
        const enrollmentId = id('enr')
        const nonce = randomBytes(16).toString('base64url')
        state.enrollments.set(enrollmentId, { publicKey: input.publicKey, nonce })
        const fingerprint = state.fingerprintOverride ?? credentials.deviceFingerprint(Buffer.from(input.publicKey, 'base64url'))
        sendJson(res, 202, {
          enrollment: { id: enrollmentId, status: 'pending', fingerprint, nonce, expiresAt: new Date(Date.now() + 120_000).toISOString() },
        })
        return
      }
      if (req.method === 'POST' && completeMatch) {
        const enrollment = state.enrollments.get(completeMatch[1]!)
        if (!enrollment) {
          sendJson(res, 404, { error: 'enrollment-not-found', message: '找不到这个连接请求' })
          return
        }
        const { signature } = JSON.parse(body) as { signature: string }
        if (!verifyP1363(enrollment.publicKey, credentials.enrollSigningText(HOST_ID, completeMatch[1]!, enrollment.nonce), signature)) {
          sendJson(res, 401, { error: 'invalid-signature', message: '签名校验失败' })
          return
        }
        const deviceId = id('dev')
        const credential = newCredential(deviceId)
        state.devices.set(deviceId, { publicKey: enrollment.publicKey, credential, previous: [] })
        sendJson(res, 200, { device: { id: deviceId, name: '测试', listener: 'unix' }, credential }, { 'set-cookie': ['leak=1; Path=/'] })
        return
      }
      if (req.method === 'DELETE' && url.startsWith('/link/api/enrollments/')) {
        sendJson(res, 200, { cancelled: true })
        return
      }
      if (req.method === 'POST' && url === '/link/api/credentials/challenge') {
        if (state.failChallenge) {
          sendJson(res, 503, { error: 'host-closing', message: 'Latch 服务正在关闭' })
          return
        }
        const auth = authenticate(req, true)
        if ('error' in auth) {
          sendJson(res, auth.status ?? 401, { error: auth.error, message: 'x' })
          return
        }
        const nonce = randomBytes(16).toString('base64url')
        state.challenges.set(auth.deviceId, nonce)
        sendJson(res, 200, { nonce, expiresAt: new Date(Date.now() + 60_000).toISOString() })
        return
      }
      if (req.method === 'POST' && url === '/link/api/credentials/renew') {
        const auth = authenticate(req, true)
        if ('error' in auth) {
          sendJson(res, auth.status ?? 401, { error: auth.error, message: 'x' })
          return
        }
        if (state.failRenew) {
          sendJson(res, 503, { error: 'host-closing', message: 'Latch 服务正在关闭' })
          return
        }
        const input = JSON.parse(body) as { nonce: string; signature: string }
        if (
          state.challenges.get(auth.deviceId) !== input.nonce
          || !verifyP1363(auth.device.publicKey, credentials.renewSigningText(HOST_ID, auth.deviceId, input.nonce), input.signature)
        ) {
          sendJson(res, 401, { error: 'invalid-signature', message: '签名校验失败' })
          return
        }
        const credential = newCredential(auth.deviceId)
        auth.device.pending = { credential, issuedAt: now() }
        state.onRenew?.()
        if (state.dropRenewAnswer) {
          res.socket?.destroy()
          return
        }
        sendJson(res, 200, { device: { id: auth.deviceId, renewAfter: new Date(now() + 86_400_000).toISOString() }, credential })
        return
      }
      if (url === '/link/api/events') {
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' })
        res.write(': hello\n\n')
        const timer = setInterval(() => res.write('event: refresh\ndata: {}\n\n'), 50)
        res.on('close', () => {
          clearInterval(timer)
          state.streamClosed = true
        })
        return
      }
      if (url === '/link/' || url === '/link/index.html') {
        res.writeHead(200, {
          'content-type': 'text/html; charset=utf-8',
          'content-security-policy': "default-src 'self'",
          'set-cookie': 'harness_link=old',
        })
        res.end('<!doctype html><title>Latch</title>')
        return
      }
      if (url === '/link/assets/app.js') {
        res.writeHead(200, { 'content-type': 'text/javascript', 'content-security-policy': "default-src 'self'" })
        res.end('console.log(1)')
        return
      }
      if (req.method === 'POST' && url === '/link/api/pairings') {
        const auth = authenticate(req)
        if ('error' in auth) {
          sendJson(res, auth.status ?? 401, { error: auth.error, message: 'x' })
          return
        }
        if (state.renewalRequired.has(auth.deviceId)) {
          sendJson(res, 401, { error: 'renewal-required', message: '设备凭据需要续期' })
          return
        }
        const tls = (JSON.parse(body || '{}') as { target?: string }).target === 'tls'
        sendJson(res, 201, { invitation: { url: tls ? state.computerUrl : state.invitationUrl } })
        return
      }
      if (req.method === 'GET' && url === '/link/api/host-info') {
        const auth = authenticate(req)
        if ('error' in auth) {
          sendJson(res, auth.status ?? 401, { error: auth.error, message: 'x' })
          return
        }
        sendJson(res, 200, { hostId: HOST_ID, tlsOrigin: state.tlsOrigin })
        return
      }
      if (url.startsWith('/link/api/')) {
        const auth = authenticate(req)
        if ('error' in auth) {
          sendJson(res, auth.status ?? 401, { error: auth.error, message: 'x' })
          return
        }
        if (state.renewalRequired.has(auth.deviceId)) {
          sendJson(res, 401, { error: 'renewal-required', message: '设备凭据需要续期' })
          return
        }
        const headers: Record<string, string> = { 'set-cookie': 'latch_x=leak; Path=/' }
        if (state.renewAfterHeader !== undefined) headers['x-latch-renew-after'] = state.renewAfterHeader
        sendJson(res, 200, { ok: true, method: req.method, body }, headers)
        return
      }
      sendJson(res, 404, { error: 'not-found', message: '页面不存在' })
    })
  })
  await new Promise<void>(resolve => server.listen(socketPath, resolve))
  cleanups.push(async () => {
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
  })
  return { socketPath, runtime, seen, state }
}

async function shell(options: { now?: () => number; safeStorage?: SafeStorageLike } = {}) {
  const host = await fakeHost(options.now)
  const devices = join(await directory(), 'latch-devices')
  const store = await credentials.openCredentialStore({
    directory: devices,
    hostId: HOST_ID,
    safeStorage: options.safeStorage ?? fakeSafeStorage(),
  })
  let invalidated = 0
  const logs: string[] = []
  const handler = proxy.createShellProxy({
    hostId: HOST_ID,
    store,
    now: options.now,
    log: text => logs.push(text),
    resolveSocket: async () => host.socketPath,
    invalidateSocket: () => {
      invalidated++
    },
  })
  const request = (path: string, init: RequestInit = {}) => handler.handle(new Request(`latch://app${path}`, init))
  return { host, store, devices, handler, request, logs, invalidated: () => invalidated }
}

const HOUR = 60 * 60 * 1000
const NOT_ENROLLED = { error: 'unauthorized', message: '请先在本机确认这台设备' }

/** Drives the renewal timer by hand: `run` fires the last scheduled callback and waits for the next one. */
function manualTimers(handler: ShellProxy) {
  const timers: Array<{ callback: () => void; ms: number }> = []
  const stop = handler.startRenewalTimer({ setTimer: (callback, ms) => timers.push({ callback, ms }), clearTimer: () => {} })
  const run = async () => {
    const count = timers.length
    timers.at(-1)!.callback()
    await vi.waitFor(() => expect(timers.length).toBe(count + 1))
  }
  return { timers, run, stop }
}

/** Drives the renderer side of enrollment: no key, an empty completion body. */
async function enroll(context: Awaited<ReturnType<typeof shell>>) {
  const created = await context.request('/link/api/enrollments', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: '我的电脑', publicKey: 'renderer-key', scopes: ['view'] }),
  })
  expect(created.status).toBe(202)
  const { enrollment } = (await created.json()) as { enrollment: { id: string } }
  const completed = await context.request(`/link/api/enrollments/${enrollment.id}/complete`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ signature: 'forged' }),
  })
  return { enrollmentId: enrollment.id, completed }
}

describe('desktop shell policy', () => {
  it('lets the renderer reach only the latch scheme, plus devtools in development', () => {
    for (const url of ['latch://app/link/', 'latch://app/link/api/events?sessionId=x']) {
      expect(proxy.isAllowedRendererRequest(url, { packaged: true })).toBe(true)
    }
    for (const url of [
      'https://example.com/',
      'http://127.0.0.1:4317/link/',
      'ws://127.0.0.1:1/',
      'wss://example.com/',
      'file:///etc/passwd',
      'data:text/html,hi',
      'blob:latch://app/1',
      'chrome-extension://x/',
      'ftp://example.com/',
      'not a url',
    ])
      expect(proxy.isAllowedRendererRequest(url, { packaged: false }), url).toBe(false)
    expect(proxy.isAllowedRendererRequest('devtools://devtools/bundled/inspector.html', { packaged: false })).toBe(true)
    expect(proxy.isAllowedRendererRequest('devtools://devtools/bundled/inspector.html', { packaged: true })).toBe(false)
  })

  it('keeps navigation inside latch://app and opens only plain https links externally', () => {
    expect(proxy.isAppUrl('latch://app/link/')).toBe(true)
    for (const url of ['latch://other/link/', 'latch://app:1/link/', 'latch://user@app/link/', 'https://example.com/', 'about:blank']) {
      expect(proxy.isAppUrl(url), url).toBe(false)
    }
    expect(proxy.externalUrl('https://example.com/a?b=1')).toBe('https://example.com/a?b=1')
    for (const url of [
      'http://example.com/',
      'javascript:alert(1)',
      'file:///etc/passwd',
      'https://user:pass@example.com/',
      'latch://app/',
      `https://example.com/${'a'.repeat(proxy.EXTERNAL_URL_LIMIT)}`,
    ])
      expect(proxy.externalUrl(url), url).toBeUndefined()
    // One system-settings page, exactly and only on a click; nothing else of that scheme.
    expect(proxy.LOCAL_NETWORK_SETTINGS).toBe('x-apple.systempreferences:com.apple.preference.security?Privacy_LocalNetwork')
    expect(proxy.externalUrl(proxy.LOCAL_NETWORK_SETTINGS, true)).toBe(proxy.LOCAL_NETWORK_SETTINGS)
    expect(proxy.externalUrl(proxy.LOCAL_NETWORK_SETTINGS)).toBeUndefined()
    expect(proxy.NOTIFICATION_SETTINGS).toBe('x-apple.systempreferences:com.apple.Notifications-Settings.extension')
    expect(proxy.externalUrl(proxy.NOTIFICATION_SETTINGS, true)).toBe(proxy.NOTIFICATION_SETTINGS)
    expect(proxy.externalUrl(proxy.NOTIFICATION_SETTINGS)).toBeUndefined()
    expect(proxy.SHARING_SETTINGS).toBe('x-apple.systempreferences:com.apple.Sharing-Settings.extension')
    expect(proxy.externalUrl(proxy.SHARING_SETTINGS, true)).toBe(proxy.SHARING_SETTINGS)
    expect(proxy.externalUrl(proxy.SHARING_SETTINGS)).toBeUndefined()
    expect(proxy.externalUrl(`${proxy.SHARING_SETTINGS}?x=1`, true)).toBeUndefined()
    for (const pane of [proxy.MICROPHONE_SETTINGS, proxy.SPEECH_SETTINGS]) {
      expect(pane).toMatch(/^x-apple\.systempreferences:com\.apple\.preference\.security\?Privacy_(?:Microphone|SpeechRecognition)$/u)
      expect(proxy.externalUrl(pane, true)).toBe(pane)
      expect(proxy.externalUrl(pane)).toBeUndefined()
    }
    expect(proxy.externalUrl(`${proxy.NOTIFICATION_SETTINGS}?id=other`, true)).toBeUndefined()
    for (const url of [
      'x-apple.systempreferences:com.apple.preference.security?Privacy_FullDisk',
      'x-apple.systempreferences:com.apple.preference.security?Privacy_LocalNetwork&x',
      'X-APPLE.SYSTEMPREFERENCES:com.apple.preference.security?Privacy_LocalNetwork',
      'x-apple.systempreferences:',
    ])
      expect(proxy.externalUrl(url, true), url).toBeUndefined()
    // What the confirmation shows is printable ASCII: no bidi overrides, controls or look-alike host names.
    for (const url of ['https://example.com/\u202egnp.exe?\u0007#\u200f', 'https://exаmple.com/']) {
      expect(proxy.externalUrl(url), url).toMatch(/^[\x21-\x7e]+$/)
    }
  })

  it('consumes only recent native click or activation keys once and forgets them on blur', () => {
    let time = 1000
    const gesture = proxy.createExternalGesture(() => time)
    expect(gesture.take()).toBe(false)
    gesture.mouse({ type: 'mouseMove', button: 'left' })
    gesture.key({ type: 'keyDown', key: 'a' })
    expect(gesture.take()).toBe(false)
    gesture.mouse({ type: 'mouseUp', button: 'left' })
    expect(gesture.take()).toBe(true)
    expect(gesture.take()).toBe(false)
    gesture.key({ type: 'keyDown', key: 'Enter', isAutoRepeat: true })
    expect(gesture.take()).toBe(false)
    gesture.key({ type: 'keyDown', key: 'Enter' })
    time += 1000
    expect(gesture.take()).toBe(false)
    gesture.key({ type: 'keyDown', key: ' ' })
    gesture.clear()
    expect(gesture.take()).toBe(false)
  })

  it('binds a delayed SSH check to the original press, sharing the native one-shot allowance', () => {
    let time = 1000
    const gesture = proxy.createExternalGesture(() => time)
    const beforeClick = gesture.capture()
    const press = () => gesture.mouse({ type: 'mouseUp', button: 'left' })
    press()
    expect(beforeClick()).toBe(false)
    const first = gesture.capture()
    const second = gesture.capture()
    time += 1500
    expect(gesture.capture()()).toBe(false)
    expect(first()).toBe(true)
    expect(second()).toBe(false)
    press()
    const old = gesture.capture()
    press()
    expect(old()).toBe(false)
    const concurrent = gesture.capture()
    expect(gesture.take()).toBe(true)
    expect(concurrent()).toBe(false)
    press()
    const blurred = gesture.capture()
    gesture.clear()
    expect(blurred()).toBe(false)
  })

  it('accepts the current SSH panel shortcut once without granting a general-purpose gesture', () => {
    let time = 1000
    const gesture = proxy.createExternalGesture(() => time)
    const press = { type: 'keyDown', key: 'j', code: 'KeyJ', meta: true }
    gesture.key(press)
    expect(gesture.takePanelShortcut()).toBe(false)
    gesture.setPanelChord('Mod+KeyJ')
    gesture.key(press)
    expect(gesture.take()).toBe(false)
    expect(gesture.takePanelShortcut()).toBe(true)
    expect(gesture.takePanelShortcut()).toBe(false)
    gesture.key(press)
    gesture.setPanelChord('Mod+Alt+KeyJ')
    expect(gesture.takePanelShortcut()).toBe(false)
    gesture.key(press)
    expect(gesture.takePanelShortcut()).toBe(false)
    gesture.key({ ...press, alt: true, isAutoRepeat: true })
    expect(gesture.takePanelShortcut()).toBe(false)
    gesture.key({ ...press, alt: true })
    time += 1000
    expect(gesture.takePanelShortcut()).toBe(false)
    gesture.key({ ...press, alt: true })
    gesture.clear()
    expect(gesture.takePanelShortcut()).toBe(false)
  })

  it('opens a requested web or mail link directly and never delegates a dangerous scheme to the system', async () => {
    const confirm = vi.fn(async () => ({ response: 0 }))
    const opened: string[] = []
    const open = proxy.createExternalOpener({ confirm, open: async url => opened.push(url) })
    for (const url of ['https://example.com/a', 'http://localhost:8000/page', 'mailto:person@example.com']) {
      expect(await open(url, undefined, { userGesture: true })).toBe(true)
    }
    expect(opened).toEqual(['https://example.com/a', 'http://localhost:8000/page', 'mailto:person@example.com'])
    for (const url of ['javascript:alert(1)', 'file:///etc/passwd', 'latch://app/', 'https://user:secret@example.com/'])
      expect(await open(url, undefined, { userGesture: true })).toBe(false)
    expect(confirm).not.toHaveBeenCalled()
    const log = vi.fn()
    const failed = proxy.createExternalOpener({
      confirm,
      open: async () => {
        throw new Error('https://example.com/?private=document-secret')
      },
      log,
    })
    expect(await failed('https://example.com/', undefined, { userGesture: true })).toBe(false)
    expect(log).toHaveBeenCalledWith('无法打开链接')
  })

  it('asks for a programmatic external link, with one native dialog at a time', async () => {
    const asked: Array<{ options: DialogOptions; parent: unknown }> = []
    const opened: string[] = []
    let answer: (value: { response: number }) => void = () => {}
    const openExternal = proxy.createExternalOpener({
      confirm: (options, parent) => {
        asked.push({ options, parent })
        return new Promise(resolve => {
          answer = resolve
        })
      },
      open: async url => {
        opened.push(url)
      },
    })
    const url = 'https://example.com/docs?q=1#part'
    const cancelled = openExternal(url, 'window')
    expect(await openExternal('https://example.com/other')).toBe(false)
    expect(asked).toEqual([
      {
        parent: 'window',
        options: {
          type: 'question',
          title: 'Latch',
          message: '在浏览器中打开以下链接？',
          detail: url,
          buttons: ['打开', '取消'],
          defaultId: 1,
          cancelId: 1,
          noLink: true,
        },
      },
    ])
    answer({ response: 1 })
    expect(await cancelled).toBe(false)
    expect(opened).toEqual([])

    const confirmed = openExternal(url)
    answer({ response: 0 })
    expect(await confirmed).toBe(true)
    expect(opened).toEqual([url])

    for (const raw of [
      'http://example.com/',
      'javascript:alert(1)',
      'https://user:pw@example.com/',
      `https://example.com/${'a'.repeat(proxy.EXTERNAL_URL_LIMIT)}`,
    ]) {
      expect(await openExternal(raw), raw).toBe(false)
    }
    expect(asked).toHaveLength(2)
    expect(opened).toEqual([url])

    // Another native dialog holding the shared gate (a folder picker) drops the link without asking.
    const gate = proxy.createDialogGate()
    const shared = proxy.createExternalOpener({ confirm: async () => ({ response: 0 }), open: async item => opened.push(item), gate })
    expect(gate.enter()).toBe(true)
    expect(await shared(url)).toBe(false)
    gate.leave()
    expect(await shared(url)).toBe(true)
    expect(gate.enter()).toBe(true)
  })

  it("hands the browser only this Host's loopback page with an invitation, and listens only to the app's top frame", () => {
    const valid = `http://h-${HOST_ID}.localhost:4317/link/#pair=lpi1-${'A'.repeat(26)}`
    expect(proxy.browserInvitationUrl(valid, HOST_ID)).toBe(valid)
    for (const raw of [
      `https://h-${HOST_ID}.localhost:4317/link/#pair=lpi1-${'A'.repeat(26)}`,
      `http://h-${'b'.repeat(52)}.localhost:4317/link/#pair=lpi1-${'A'.repeat(26)}`,
      `http://h-${HOST_ID}.localhost/link/#pair=lpi1-${'A'.repeat(26)}`,
      `http://user@h-${HOST_ID}.localhost:4317/link/#pair=lpi1-${'A'.repeat(26)}`,
      `http://h-${HOST_ID}.localhost:4317/link/?pair=lpi1-${'A'.repeat(26)}`,
      `http://h-${HOST_ID}.localhost:4317/link/api/#pair=lpi1-${'A'.repeat(26)}`,
      `http://h-${HOST_ID}.localhost:4317/link/#pair=lpo1-${'A'.repeat(26)}`,
      `http://h-${HOST_ID}.localhost:4317/link/#pair=lpi1-${'A'.repeat(26)}&x=1`,
      `http://127.0.0.1:4317/link/#pair=lpi1-${'A'.repeat(26)}`,
      'not a url',
      undefined,
    ]) {
      expect(proxy.browserInvitationUrl(raw, HOST_ID), String(raw)).toBeUndefined()
    }

    expect(proxy.isAppSender({ senderFrame: { url: 'latch://app/link/', parent: null } })).toBe(true)
    expect(proxy.isAppSender({ senderFrame: { url: 'latch://app/link/', parent: {} } })).toBe(false)
    expect(proxy.isAppSender({ senderFrame: { url: 'https://example.com/', parent: null } })).toBe(false)
    expect(proxy.isAppSender({ senderFrame: null })).toBe(false)
    expect(proxy.isAppSender(undefined)).toBe(false)
  })

  it('opens the browser only on macOS, one attempt at a time, and never logs the link', async () => {
    const url = `http://h-${HOST_ID}.localhost:4317/link/#pair=lpi1-${'A'.repeat(26)}`
    const opened: string[] = []
    const logs: string[] = []
    let invitations = 0
    let release: (() => void) | undefined
    const invite = async () => {
      invitations++
      await new Promise<void>(resolve => {
        release = resolve
      })
      return { ok: true as const, url }
    }
    const other = proxy.createBrowserOpener({ invite, open: async link => opened.push(link), platform: 'linux' })
    expect(await other()).toMatchObject({ ok: false, error: 'browser-open-unsupported' })
    expect(invitations).toBe(0)

    const openInBrowser = proxy.createBrowserOpener({ invite, open: async link => opened.push(link), platform: 'darwin' })
    const first = openInBrowser()
    const second = openInBrowser()
    await vi.waitFor(() => expect(invitations).toBe(1))
    release?.()
    expect(await first).toEqual({ ok: true })
    expect(await second).toEqual({ ok: true })
    expect(opened).toEqual([url])

    const refused = { ok: false as const, status: 403, error: 'scope-required', message: 'x' }
    expect(await proxy.createBrowserOpener({ invite: async () => refused, open: async () => {}, platform: 'darwin' })()).toEqual(refused)
    const failing = proxy.createBrowserOpener({
      invite: async () => ({ ok: true as const, url }),
      open: async link => {
        throw new Error(`cannot open ${link}`)
      },
      platform: 'darwin',
      log: text => logs.push(text),
    })
    expect(await failing()).toMatchObject({ ok: false, error: 'browser-open-failed' })
    expect(logs.join('\n')).not.toContain('lpi1-')
  })

  it("accepts another computer's link only on the Host's HTTPS origin", () => {
    const origin = 'https://latch.example.com:8443'
    const valid = `${origin}/link/#pair=lpi1-${'A'.repeat(26)}`
    expect(proxy.computerInvitationUrl(valid, origin)).toBe(valid)
    expect(
      proxy.computerInvitationUrl(`https://latch.example.com/link/#pair=lpi1-${'A'.repeat(26)}`, 'https://latch.example.com:443'),
    ).toBe(`https://latch.example.com/link/#pair=lpi1-${'A'.repeat(26)}`)
    for (const [raw, expected] of [
      [`http://latch.example.com:8443/link/#pair=lpi1-${'A'.repeat(26)}`, origin],
      [valid, 'http://latch.example.com:8443'],
      [`https://latch.example.com:9443/link/#pair=lpi1-${'A'.repeat(26)}`, origin],
      [`https://evil.example.com:8443/link/#pair=lpi1-${'A'.repeat(26)}`, origin],
      [`https://user@latch.example.com:8443/link/#pair=lpi1-${'A'.repeat(26)}`, origin],
      [`${origin}/link/?pair=lpi1-${'A'.repeat(26)}`, origin],
      [`${origin}/link/?x=1#pair=lpi1-${'A'.repeat(26)}`, origin],
      [`${origin}/link/api/#pair=lpi1-${'A'.repeat(26)}`, origin],
      [`${origin}/link/#pair=lpo1-${'A'.repeat(26)}`, origin],
      [`${origin}/link/#pair=lpi1-${'A'.repeat(26)}&x=1`, origin],
      ['not a url', origin],
      [valid, 'not a url'],
      [undefined, origin],
    ] as const) {
      expect(proxy.computerInvitationUrl(raw, expected), `${String(raw)} ${expected}`).toBeUndefined()
    }
  })

  it('copies the link as one concealed entry on macOS, one attempt at a time, and clears it after 10 minutes only if it is still there', async () => {
    const url = `https://latch.example.com:8443/link/#pair=lpi1-${'A'.repeat(26)}`
    expect(proxy.concealedClipboardEntry(url)).toEqual({
      'text/plain': url,
      'electron application/osclipboard;format="org.nspasteboard.ConcealedType"': '',
    })
    let board = 'before'
    let clears = 0
    const clipboard = {
      writeConcealed: async (text: string) => {
        board = text
      },
      readText: async () => board,
      clear: () => {
        clears++
        board = ''
      },
    }
    const timers: { callback: () => void; ms: number; cleared: boolean }[] = []
    const setTimer = (callback: () => void, ms: number) => {
      const timer = { callback, ms, cleared: false }
      timers.push(timer)
      return timer
    }
    const clearTimer = (timer: unknown) => {
      ;(timer as { cleared: boolean }).cleared = true
    }
    let invitations = 0
    let release: (() => void) | undefined
    const invite = async () => {
      invitations++
      await new Promise<void>(resolve => {
        release = resolve
      })
      return { ok: true as const, url }
    }
    const other = proxy.createLinkCopier({ invite, clipboard, platform: 'linux', setTimer, clearTimer })
    expect(await other()).toMatchObject({ ok: false, error: 'copy-link-unsupported' })
    expect(invitations).toBe(0)

    const copy = proxy.createLinkCopier({ invite, clipboard, platform: 'darwin', setTimer, clearTimer })
    const first = copy()
    const second = copy()
    await vi.waitFor(() => expect(invitations).toBe(1))
    release?.()
    expect(await first).toEqual({ ok: true })
    expect(await second).toEqual({ ok: true })
    expect(board).toBe(url)
    expect(timers).toHaveLength(1)
    expect(timers[0]!.ms).toBe(10 * 60 * 1000)
    expect(proxy.COPIED_LINK_MS).toBe(10 * 60 * 1000)

    // Something else copied since: the clipboard is left alone.
    board = 'the owner copied this'
    timers[0]!.callback()
    await Promise.resolve()
    await vi.waitFor(() => expect(board).toBe('the owner copied this'))
    expect(clears).toBe(0)

    // A second press restarts the wait; the clipboard still holds the link when it ends, so it is cleared.
    const again = copy()
    await vi.waitFor(() => expect(invitations).toBe(2))
    release?.()
    expect(await again).toEqual({ ok: true })
    const third = copy()
    await vi.waitFor(() => expect(invitations).toBe(3))
    release?.()
    expect(await third).toEqual({ ok: true })
    expect(timers).toHaveLength(3)
    expect(timers[1]!.cleared).toBe(true)
    timers[2]!.callback()
    await vi.waitFor(() => expect(clears).toBe(1))
    expect(board).toBe('')

    const refused = { ok: false as const, status: 409, error: 'tls-not-configured', message: 'x' }
    const notConfigured = proxy.createLinkCopier({ invite: async () => refused, clipboard, platform: 'darwin', setTimer, clearTimer })
    expect(await notConfigured()).toEqual(refused)
    expect(board).toBe('')

    const logs: string[] = []
    const failing = proxy.createLinkCopier({
      invite: async () => ({ ok: true as const, url }),
      clipboard: {
        ...clipboard,
        writeConcealed: async text => {
          throw new Error(`cannot write ${text}`)
        },
      },
      platform: 'darwin',
      log: text => logs.push(text),
      setTimer,
      clearTimer,
    })
    expect(await failing()).toEqual({ ok: false, status: 502, error: 'copy-link-failed', message: '无法复制链接，请重试。' })
    expect(logs.join('\n')).not.toContain('lpi1-')
    expect(timers).toHaveLength(3)
  })

  it('reports debugging switches from argv, NODE_OPTIONS and ELECTRON_RUN_AS_NODE', () => {
    expect(proxy.debugFlagProblems(['electron', 'main.cjs', '--latch-host-state=/x'], {})).toEqual([])
    expect(
      proxy.debugFlagProblems(
        ['electron', '--inspect=0', '--remote-debugging-port=0', '--inspect-brk', '--use-mock-keychain', '--inspector-not-a-flag'],
        { NODE_OPTIONS: '--max-old-space-size=100 --inspect=9229', ELECTRON_RUN_AS_NODE: '1' },
      ),
    ).toEqual([
      '--inspect',
      '--remote-debugging-port',
      '--inspect-brk',
      '--use-mock-keychain',
      'NODE_OPTIONS --inspect',
      'ELECTRON_RUN_AS_NODE',
    ])
    // Chromium also honours a single dash, and the inspector switches have several spellings.
    expect(
      proxy.debugFlagProblems(
        [
          'electron',
          '-remote-debugging-port=0',
          '--inspect-brk-node=0',
          '-inspect=0',
          '--remote-debugging-pipe',
          '--remote-debugging-address=0.0.0.0',
          '--inspect-publish-uid=http',
          '--debug-port=9229',
          '--REMOTE-DEBUGGING-PORT=1',
        ],
        { NODE_OPTIONS: '-r /tmp/x.js --import=/tmp/y.mjs --inspect-brk-node' },
      ),
    ).toEqual([
      '-remote-debugging-port',
      '--inspect-brk-node',
      '-inspect',
      '--remote-debugging-pipe',
      '--remote-debugging-address',
      '--inspect-publish-uid',
      '--debug-port',
      '--REMOTE-DEBUGGING-PORT',
      'NODE_OPTIONS -r',
      'NODE_OPTIONS --import',
      'NODE_OPTIONS --inspect-brk-node',
    ])
  })

  it('accepts only the shell arguments, once each, for packaged builds', () => {
    expect(proxy.unexpectedArguments([])).toEqual([])
    expect(proxy.unexpectedArguments(['--latch-host-state=/data/host.json', '--latch-user-data=/user'])).toEqual([])
    expect(proxy.unexpectedArguments(['--latch-host-state=/data/host.json', '--latch-onboarding=done'])).toEqual([])
    expect(proxy.unexpectedArguments(['--latch-onboarding=', '--latch-onboarding=open'])).toEqual([
      '--latch-onboarding',
      '--latch-onboarding',
    ])
    expect(
      proxy.unexpectedArguments([
        '--latch-host-state=/data/host.json',
        '--latch-host-state=/other/host.json',
        '--enable-logging',
        '-remote-allow-origins=*',
        'latch://app/',
        '--latch-user-data=',
      ]),
    ).toEqual(['--latch-host-state', '--enable-logging', '-remote-allow-origins', '（位置参数）', '--latch-user-data'])
  })

  it('maps latch://app/link paths to the Host and refuses everything else', () => {
    expect(proxy.upstreamTarget('latch://app/link/api/events?sessionId=a%20b')).toEqual({
      path: '/link/api/events?sessionId=a%20b',
      pathname: '/link/api/events',
    })
    expect(proxy.upstreamTarget('latch://app/link')).toEqual({ path: '/link', pathname: '/link' })
    for (const url of ['latch://app/', 'latch://app/other', 'latch://app/linker', 'latch://evil/link/', 'https://app/link/']) {
      expect(proxy.upstreamTarget(url), url).toBeUndefined()
    }
  })

  it('classifies credential, enrollment and device routes regardless of encoding, case or extra slashes', () => {
    for (const path of [
      '/link/api/credentials/renew',
      '/link/api/credentials/challenge',
      '/link/api/credentials',
      '/link/api//credentials/renew',
      '/link/api/%63redentials/renew',
      '/LINK/API/Credentials/Renew',
      '/link/api/credentials/renew/',
    ])
      expect(proxy.classifyRoute('POST', path), path).toEqual({ kind: 'credentials' })
    expect(proxy.classifyRoute('POST', '/link/api/enrollments')).toEqual({ kind: 'enroll' })
    expect(proxy.classifyRoute('POST', '/link/api/enrollments/')).toEqual({ kind: 'enroll' })
    expect(proxy.classifyRoute('GET', '/link/api/enrollments')).toEqual({ kind: 'forward' })
    expect(proxy.classifyRoute('POST', '/link/api/enrollments/enr_AbC/complete')).toEqual({ kind: 'complete', enrollmentId: 'enr_AbC' })
    expect(proxy.classifyRoute('GET', '/link/api/enrollments/enr_AbC/complete')).toEqual({ kind: 'complete', enrollmentId: 'enr_AbC' })
    expect(proxy.classifyRoute('DELETE', '/link/api/enrollments/enr_AbC')).toEqual({ kind: 'forward', cancelEnrollment: 'enr_AbC' })
    expect(proxy.classifyRoute('GET', '/link/api/enrollments/enr_AbC')).toEqual({ kind: 'forward' })
    expect(proxy.classifyRoute('DELETE', '/link/api/devices/current')).toEqual({ kind: 'forward', selfRevoke: true })
    for (const [method, path] of [
      ['GET', '/link/api/devices'],
      ['DELETE', '/link/api/devices/dev_x'],
      ['GET', '/link/api/pairings'],
    ] as const) {
      expect(proxy.classifyRoute(method, path)).toEqual({ kind: 'forward' })
    }
    for (const path of ['/link/api/pairings', '/link/api//pairings/', '/link/api/%70airings', '/LINK/API/Pairings'])
      expect(proxy.classifyRoute('POST', path), path).toEqual({ kind: 'forward', pairing: true })
    expect(proxy.classifyRoute('GET', '/link/api/snapshot')).toEqual({ kind: 'forward' })
    // 诊断导出 is main's alone: the page cannot ask the Host for the bundle, however the path is spelled.
    for (const path of ['/link/api/diagnostics', '/link/api/Diagnostics', '/link/api/diagnostics/', '/link//api/%64iagnostics'])
      expect(proxy.classifyRoute('POST', path), path).toEqual({ kind: 'diagnostics' })
    for (const path of [
      '/link/api/files/AAAAAAAAAAAAAAAAAAAAAA/local',
      '/link/api/files',
      '/link/api/%66iles/x/local',
      '/LINK/API/Files/x/local',
      '/link/api//files/x/local',
      '/link/api/tasks/task-1/files',
      '/link/api/tasks/a%2Fb/files/resolve',
      '/link/api/tasks/a%2Fb%2Fc/%66iles/resolve',
      '/link/api/workspaces/project-1/files/local',
      '/link/api/workspaces/a%2Fb/files/list',
      '/LINK/API/WORKSPACES/project-1/FILES/list',
    ])
      expect(proxy.classifyRoute('POST', path), path).toEqual({ kind: 'shell-files' })
    for (const [method, path] of [
      ['POST', '/link/api/tasks/task-1/files/resolve'],
      ['POST', '/link/api/tasks/task-1/files/search'],
      ['GET', '/link/api/tasks/task-1/files/list'],
      ['GET', '/link/api/workspaces/project-1/files/list'],
      ['POST', '/link/api/workspaces/project-1/files/resolve'],
      ['POST', '/link/api/workspaces/project-1/files/search'],
      ['POST', '/link/api/tasks/task-1/files/grep'],
      ['POST', '/link/api/workspaces/project-1/files/grep'],
      ['GET', '/link/api/files/AAAAAAAAAAAAAAAAAAAAAA'],
      ['HEAD', '/link/api/files/AAAAAAAAAAAAAAAAAAAAAA/meta'],
      ['PUT', '/link/api/tasks/task-1/files/AAAAAAAAAAAAAAAAAAAAAA'],
    ])
      expect(proxy.classifyRoute(method, path), path).toEqual({ kind: 'forward' })
    // Only a PUT of one handle in a session is an edit; nothing else under files/ is written from the page.
    for (const [method, path] of [
      ['POST', '/link/api/tasks/task-1/files/AAAAAAAAAAAAAAAAAAAAAA'],
      ['PUT', '/link/api/tasks/task-1/files/AAAAAAAAAAAAAAAAAAAAAA/local'],
      ['PUT', '/link/api/workspaces/project-1/files/AAAAAAAAAAAAAAAAAAAAAA'],
      ['PUT', '/link/api/files/AAAAAAAAAAAAAAAAAAAAAA'],
    ])
      expect(proxy.classifyRoute(method, path), path).toEqual({ kind: 'shell-files' })
    expect(proxy.classifyRoute('POST', '/link/api/tasks/task-1/prompt')).toEqual({ kind: 'forward' })
    expect(proxy.classifyRoute('GET', '/link/api/tasks/files')).toEqual({ kind: 'forward' })
  })

  it('keeps the folder-add routes for main, however the page spells them', () => {
    for (const [method, path] of [
      ['POST', '/link/api/workspaces'],
      ['POST', '/link/api/workspaces/'],
      ['POST', '/link//api/workspaces'],
      ['POST', '/link/api/Workspaces'],
      ['POST', '/LINK/API/WORKSPACES'],
      ['POST', '/link/api/%77orkspaces'],
      ['post', '/link/api/workspaces'],
      ['POST', '/link/api/folder-grants'],
      ['GET', '/link/api/folder-grants'],
      ['POST', '/link/api/Folder-Grants/'],
      ['POST', '/link/api/folder%2Dgrants'],
      ['POST', '/link/api/workspaces/shop/folders'],
      ['PUT', '/link/api/workspaces/shop/folders'],
      ['POST', '/link/api/workspaces/shop%2Ffolders'],
      ['POST', '/link/api/Workspaces/shop/Folders/'],
      ['POST', '/link/api/workspaces//shop//folders'],
      ['POST', '/link/api/workspaces/clone'],
      ['POST', '/link/api/Workspaces/Clone/'],
      ['POST', '/link/api/workspaces/%63lone'],
      ['POST', '/link/api/data/export'],
      ['POST', '/link/api/Data/Export/'],
      ['POST', '/link/api/data/%65xport'],
    ] as const)
      expect(proxy.classifyRoute(method, path), `${method} ${path}`).toEqual({ kind: 'folders' })
    for (const [method, path] of [
      ['GET', '/link/api/workspaces'],
      ['PATCH', '/link/api/workspaces/shop'],
      ['DELETE', '/link/api/workspaces/shop'],
      ['DELETE', '/link/api/workspaces/shop/folders/api'],
      // A clone's progress and its cancel are the page's.
      ['GET', '/link/api/workspaces/clone/0b5c7a8e-3d2f-4a5b-9c1d-2e3f4a5b6c7d'],
      ['POST', '/link/api/workspaces/clone/0b5c7a8e-3d2f-4a5b-9c1d-2e3f4a5b6c7d/cancel'],
    ] as const)
      expect(proxy.classifyRoute(method, path), `${method} ${path}`).toEqual({ kind: 'forward' })
  })

  it('lets only static files and enrollment routes go to the Host without a credential', () => {
    const enrollmentId = id('enr')
    for (const [method, path] of [
      ['GET', '/link'],
      ['GET', '/link/'],
      ['HEAD', '/link/assets/app.js'],
      ['GET', '/link/manifest.webmanifest'],
      ['GET', '/link/api/health'],
      ['GET', '/link/api/enrollment-info'],
      ['GET', `/link/api/enrollments/${enrollmentId}`],
    ] as const)
      expect(proxy.classifyRoute(method, path), `${method} ${path}`).toEqual({ kind: 'forward', public: true })
    expect(proxy.classifyRoute('DELETE', `/link/api/enrollments/${enrollmentId}`)).toEqual({
      kind: 'forward',
      cancelEnrollment: enrollmentId,
      public: true,
    })
    for (const [method, path] of [
      ['POST', '/link/'],
      ['GET', '/link/api'],
      ['GET', '/link/api/snapshot'],
      ['GET', '/link/api/events'],
      ['POST', '/link/api/health'],
      ['GET', '/link/api/%68ealth'],
      ['GET', '/link//api/health'],
      ['GET', '/link/API/health'],
      ['GET', '/link/%61pi/devices'],
      ['GET', '/link/api/enrollments'],
      ['GET', '/link/api/enrollments/enr_short'],
      ['GET', `/link/api/enrollments/${enrollmentId}/`],
      ['PUT', `/link/api/enrollments/${enrollmentId}`],
      ['GET', '/link/api/devices'],
      ['POST', '/link/api/pairings'],
    ] as const)
      expect(proxy.classifyRoute(method, path).public, `${method} ${path}`).toBeUndefined()
  })

  it('filters request headers and adds only the shell credential', () => {
    const forwarded = proxy.forwardRequestHeaders(
      {
        cookie: 'latch_abc=stolen',
        authorization: 'Latch-Device ldc1.renderer',
        host: 'evil',
        origin: 'https://evil',
        'content-length': '10',
        connection: 'keep-alive',
        'x-forwarded-for': '1.2.3.4',
        forwarded: 'for=1.2.3.4',
        'proxy-authorization': 'x',
        'content-type': 'application/json',
        accept: 'text/event-stream',
        'x-latch-confirmation': 'cfm_1',
        'x-latch-ssh-device-id': 'dev_' + 'x'.repeat(22),
        'x-latch-ssh-gesture': '1',
        'x-latch-state': 'delta-v1',
      },
      'ldc1.dev_x.y',
    )
    expect(forwarded).toEqual({
      'content-type': 'application/json',
      accept: 'text/event-stream',
      'x-latch-confirmation': 'cfm_1',
      'x-latch-state': 'delta-v1',
      authorization: 'Latch-Device ldc1.dev_x.y',
    })
    expect(proxy.forwardRequestHeaders({ authorization: 'Latch-Device x', accept: '*/*' })).toEqual({ accept: '*/*' })
  })

  it('drops cookies from responses and replaces the CSP of HTML documents only', () => {
    const html = proxy.forwardResponseHeaders({
      'content-type': 'text/html; charset=utf-8',
      'content-security-policy': 'default-src *',
      'set-cookie': ['a=1', 'b=2'],
      connection: 'keep-alive',
      'transfer-encoding': 'chunked',
      'x-frame-options': 'DENY',
    })
    expect(html.get('content-security-policy')).toBe(proxy.HTML_CSP)
    expect(html.get('set-cookie')).toBeNull()
    expect(html.get('connection')).toBeNull()
    expect(html.get('transfer-encoding')).toBeNull()
    expect(html.get('x-frame-options')).toBe('DENY')
    expect(proxy.forwardResponseHeaders({ 'content-type': 'application/xhtml+xml' }).get('content-security-policy')).toBe(proxy.HTML_CSP)
    expect(
      proxy
        .forwardResponseHeaders({ 'content-type': 'text/javascript', 'content-security-policy': "default-src 'self'" })
        .get('content-security-policy'),
    ).toBe("default-src 'self'")
    expect(proxy.forwardResponseHeaders({ 'content-type': 'application/json' }).get('content-security-policy')).toBeNull()
    expect(proxy.HTML_CSP).toContain("connect-src 'self'")
    expect(proxy.HTML_CSP).toContain("frame-ancestors 'none'")
  })

  it('rewrites the enrollment body with the shell key and strips credentials', () => {
    expect(
      JSON.parse(
        proxy.rewriteEnrollmentBody(
          JSON.stringify({ name: 'n', publicKey: 'renderer', scopes: ['view'], offlineCode: 'lpo1-X' }),
          'main-key',
        ),
      ),
    ).toEqual({ name: 'n', publicKey: 'main-key', scopes: ['view'], offlineCode: 'lpo1-X' })
    expect(JSON.parse(proxy.rewriteEnrollmentBody('{"name":"n"}', 'k'))).toEqual({ name: 'n', publicKey: 'k' })
    expect(() => proxy.rewriteEnrollmentBody('nope', 'k')).toThrow(proxy.ProxyError)
    expect(() => proxy.rewriteEnrollmentBody('[]', 'k')).toThrow(proxy.ProxyError)
    expect(proxy.stripCredential({ device: { id: 'd' }, credential: 'ldc1.x' })).toEqual({ device: { id: 'd' } })
    expect(proxy.authFailureAction(401, { error: 'renewal-required' })).toBe('renew')
    for (const code of ['device-revoked', 'credential-expired', 'listener-mismatch'])
      expect(proxy.authFailureAction(401, { error: code })).toBe('clear')
    expect(proxy.authFailureAction(401, { error: 'unauthorized' })).toBeUndefined()
    expect(proxy.authFailureAction(403, { error: 'device-revoked' })).toBeUndefined()
  })
})

describe('desktop credential storage', () => {
  it('matches the shared base32, fingerprint and signing-text vectors', () => {
    for (const vector of BASE32_VECTORS) expect(credentials.base32(Buffer.from(vector.utf8, 'utf8'))).toBe(vector.base32)
    expect(credentials.deviceFingerprint(Buffer.from(P256_VECTOR.spki, 'base64url'))).toBe(P256_VECTOR.fingerprint)
    const vectorKey = credentials.deviceKeyFrom(createPrivateKey({ key: P256_VECTOR.privateJwk, format: 'jwk' }))
    expect(vectorKey.publicKey).toBe(P256_VECTOR.spki)
    expect(vectorKey.fingerprint).toBe(P256_VECTOR.fingerprint)

    const enroll = ENROLL_SIGNING_VECTOR.example
    expect(credentials.enrollSigningText(enroll.hostId, enroll.enrollmentId, enroll.nonce)).toBe(enroll.text)
    const renew = RENEW_SIGNING_VECTOR.example
    expect(credentials.renewSigningText(renew.hostId, renew.deviceId, renew.nonce)).toBe(renew.text)
    // ECDSA signatures are randomized: the shell's own signature must verify like the vector's does.
    expect(verifyP1363(P256_VECTOR.spki, enroll.text, enroll.signature)).toBe(true)
    const signature = vectorKey.sign(enroll.text)
    expect(Buffer.from(signature, 'base64url')).toHaveLength(64)
    expect(verifyP1363(P256_VECTOR.spki, enroll.text, signature)).toBe(true)
    expect(verifyP1363(P256_VECTOR.spki, renew.text, vectorKey.sign(renew.text))).toBe(true)
    const fresh = credentials.generateDeviceKey()
    expect(fresh.publicKey).not.toBe(credentials.generateDeviceKey().publicKey)
    expect(verifyP1363(fresh.publicKey, enroll.text, fresh.sign(enroll.text))).toBe(true)
  })

  it('hashes and signs a folder add exactly as the shared canonical JSON and folder signing vectors say', () => {
    for (const vector of [CANONICAL_JSON_VECTOR, ...CANONICAL_JSON_CASES]) {
      expect(credentials.canonicalJson(vector.input)).toBe(vector.output)
      expect(createHash('sha256').update(credentials.canonicalJson(vector.input), 'utf8').digest('hex')).toBe(vector.sha256)
    }
    const folders = FOLDERS_SIGNING_VECTOR.example
    expect(credentials.canonicalJson(folders.body)).toBe(folders.canonicalBody)
    expect(credentials.foldersBodyHash(folders.body)).toBe(folders.bodyHash)
    expect(credentials.foldersSigningText(folders.hostId, folders.deviceId, folders.nonce, folders.bodyHash)).toBe(folders.text)
    expect(verifyP1363(P256_VECTOR.spki, folders.text, folders.signature)).toBe(true)
    const vectorKey = credentials.deviceKeyFrom(createPrivateKey({ key: P256_VECTOR.privateJwk, format: 'jwk' }))
    expect(verifyP1363(P256_VECTOR.spki, folders.text, vectorKey.sign(folders.text))).toBe(true)
    // What main cannot encode as the Host does is refused, never hashed some other way.
    for (const value of [{ a: Number.NaN }, { a: () => {} }, [undefined], { a: new Date(0) }, { a: 1n }])
      expect(() => credentials.canonicalJson(value)).toThrow()
    expect(credentials.canonicalJson({ a: undefined, b: 1 })).toBe('{"b":1}')
  })

  it('signs a folder add body with the stored device, and refuses without a credential', async () => {
    const store = await credentials.openCredentialStore({
      directory: join(await directory(), 'latch-devices'),
      hostId: HOST_ID,
      safeStorage: fakeSafeStorage(),
    })
    const body = { nonce: 'BAUGBwgJCgsMDQ4PEBESEw', via: 'picker', paths: ['/Users/me/site'] }
    expect(() => store.signFolders(body)).toThrow()
    const key = credentials.generateDeviceKey()
    const deviceId = id('dev')
    await store.commit({ key, deviceId, credential: newCredential(deviceId) })
    const text = credentials.foldersSigningText(HOST_ID, deviceId, body.nonce, credentials.foldersBodyHash(body))
    expect(verifyP1363(key.publicKey, text, store.signFolders(body))).toBe(true)
    expect(verifyP1363(key.publicKey, text, store.signFolders({ ...body, paths: ['/Users/me/other'] }))).toBe(false)
  })

  it('refuses to store credentials without secure storage', () => {
    const { NO_SECURE_STORAGE } = credentials
    expect(credentials.secureStorageProblem({ isEncryptionAvailable: () => false }, 'darwin')).toBe(NO_SECURE_STORAGE)
    expect(
      credentials.secureStorageProblem({ isEncryptionAvailable: () => true, getSelectedStorageBackend: () => 'basic_text' }, 'linux'),
    ).toBe(NO_SECURE_STORAGE)
    expect(
      credentials.secureStorageProblem({ isEncryptionAvailable: () => true, getSelectedStorageBackend: () => 'gnome_libsecret' }, 'linux'),
    ).toBeUndefined()
    expect(credentials.secureStorageProblem({ isEncryptionAvailable: () => true }, 'darwin')).toBeUndefined()
    expect(
      credentials.secureStorageProblem(
        {
          isEncryptionAvailable: () => {
            throw new Error('x')
          },
        },
        'darwin',
      ),
    ).toBe(NO_SECURE_STORAGE)
  })

  it('keeps the key and credential encrypted in a 0600 file and forgets both on clear', async () => {
    const root = await directory()
    const devices = join(root, 'latch-devices')
    const safeStorage = fakeSafeStorage()
    const store = await credentials.openCredentialStore({ directory: devices, hostId: HOST_ID, safeStorage })
    expect(store.current()).toBeUndefined()
    const key = credentials.generateDeviceKey()
    const deviceId = id('dev')
    const credential = newCredential(deviceId)
    await expect(store.commit({ key, deviceId, credential: 'ldc1.wrong' })).rejects.toThrow()
    await store.commit({ key, deviceId, credential })
    expect((await stat(devices)).mode & 0o777).toBe(0o700)
    expect((await stat(store.file)).mode & 0o777).toBe(0o600)
    const raw = await readFile(store.file, 'utf8')
    expect(raw).not.toContain('ldc1.')
    expect(raw).not.toContain('PRIVATE KEY')
    expect(Object.keys(JSON.parse(raw)).sort()).toEqual(['credential', 'deviceId', 'hostId', 'privateKey', 'v'])

    const reopened = await credentials.openCredentialStore({ directory: devices, hostId: HOST_ID, safeStorage })
    expect(reopened.current()).toEqual({ deviceId, credential })
    expect(verifyP1363(key.publicKey, 'x', reopened.sign('x'))).toBe(true)
    const rotated = newCredential(deviceId)
    await reopened.setCredential(rotated)
    await expect(reopened.setCredential(newCredential(id('dev')))).rejects.toThrow()
    expect((await credentials.openCredentialStore({ directory: devices, hostId: HOST_ID, safeStorage })).current()?.credential).toBe(
      rotated,
    )

    await reopened.clear()
    await expect(stat(store.file)).rejects.toMatchObject({ code: 'ENOENT' })
    expect(reopened.current()).toBeUndefined()
  })

  it('ignores records that cannot be decrypted or belong to another Host', async () => {
    const devices = join(await directory(), 'latch-devices')
    const store = await credentials.openCredentialStore({ directory: devices, hostId: HOST_ID, safeStorage: fakeSafeStorage() })
    const deviceId = id('dev')
    await store.commit({ key: credentials.generateDeviceKey(), deviceId, credential: newCredential(deviceId) })
    const otherStorage = {
      ...fakeSafeStorage(),
      decryptString: () => {
        throw new Error('other keychain')
      },
    }
    expect(
      (await credentials.openCredentialStore({ directory: devices, hostId: HOST_ID, safeStorage: otherStorage })).current(),
    ).toBeUndefined()
    const value = JSON.parse(await readFile(store.file, 'utf8')) as Record<string, unknown>
    await writeFile(store.file, JSON.stringify({ ...value, hostId: 'a'.repeat(52) }))
    await chmod(store.file, 0o644)
    expect(
      (await credentials.openCredentialStore({ directory: devices, hostId: HOST_ID, safeStorage: fakeSafeStorage() })).current(),
    ).toBeUndefined()
    expect((await stat(store.file)).mode & 0o777).toBe(0o600)
    await expect(
      credentials.openCredentialStore({ directory: devices, hostId: '../escape', safeStorage: fakeSafeStorage() }),
    ).rejects.toThrow()
  })

  it('keeps using a credential whose file still carries a rotation mark from an older shell', async () => {
    const devices = join(await directory(), 'latch-devices')
    const store = await credentials.openCredentialStore({ directory: devices, hostId: HOST_ID, safeStorage: fakeSafeStorage() })
    const deviceId = id('dev')
    const credential = newCredential(deviceId)
    await store.commit({ key: credentials.generateDeviceKey(), deviceId, credential })
    const value = JSON.parse(await readFile(store.file, 'utf8')) as Record<string, unknown>
    await writeFile(store.file, JSON.stringify({ ...value, rotating: true }))
    const logs: string[] = []
    const reopened = await credentials.openCredentialStore({
      directory: devices,
      hostId: HOST_ID,
      safeStorage: fakeSafeStorage(),
      log: text => logs.push(text),
    })
    expect(reopened.current()).toEqual({ deviceId, credential })
    expect(logs).toEqual([])
    // The next write drops the mark.
    const renewed = newCredential(deviceId)
    await reopened.setCredential(renewed)
    expect(Object.keys(JSON.parse(await readFile(store.file, 'utf8'))).sort()).toEqual([
      'credential',
      'deviceId',
      'hostId',
      'privateKey',
      'v',
    ])
  })

  it('removes its temporary file and keeps the stored record when a write fails', async () => {
    const devices = join(await directory(), 'latch-devices')
    const store = await credentials.openCredentialStore({ directory: devices, hostId: HOST_ID, safeStorage: fakeSafeStorage() })
    const deviceId = id('dev')
    const credential = newCredential(deviceId)
    await store.commit({ key: credentials.generateDeviceKey(), deviceId, credential })
    const probe = await open(store.file, 'r')
    const fileHandle = Object.getPrototypeOf(probe) as { writeFile(...args: unknown[]): Promise<void>; sync(): Promise<void> }
    await probe.close()
    const noSpace = () => Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' })
    try {
      for (const method of ['writeFile', 'sync'] as const) {
        const spy = vi.spyOn(fileHandle, method).mockRejectedValueOnce(noSpace())
        await expect(store.setCredential(newCredential(deviceId)), method).rejects.toMatchObject({ code: 'ENOSPC' })
        expect(spy).toHaveBeenCalledTimes(1)
        spy.mockRestore()
        expect(await readdir(devices), method).toEqual([`${HOST_ID}.json`])
        expect(store.current(), method).toEqual({ deviceId, credential })
        expect(
          (await credentials.openCredentialStore({ directory: devices, hostId: HOST_ID, safeStorage: fakeSafeStorage() })).current(),
          method,
        ).toEqual({ deviceId, credential })
      }
    } finally {
      vi.restoreAllMocks()
    }
  })
})

describe('desktop shell proxy', () => {
  it('enrolls with the shell key, signs completion in main and returns only the device', async () => {
    const context = await shell()
    const { enrollmentId, completed } = await enroll(context)
    const created = context.host.seen.find(item => item.url === '/link/api/enrollments')!
    const sent = JSON.parse(created.body) as { publicKey: string; name: string; scopes: string[] }
    expect(sent.publicKey).not.toBe('renderer-key')
    expect(sent).toMatchObject({ name: '我的电脑', scopes: ['view'] })
    expect(created.headers.host).toBe('latch.unix')
    expect(created.headers.authorization).toBeUndefined()

    const completion = context.host.seen.find(item => item.url === `/link/api/enrollments/${enrollmentId}/complete`)!
    const signature = (JSON.parse(completion.body) as { signature: string }).signature
    expect(signature).not.toBe('forged')
    expect(completed.status).toBe(200)
    expect(completed.headers.get('set-cookie')).toBeNull()
    const body = (await completed.json()) as Record<string, unknown>
    expect(Object.keys(body)).toEqual(['device'])
    expect(JSON.stringify(body)).not.toContain('ldc1.')
    expect(context.store.current()?.deviceId).toBe((body.device as { id: string }).id)
    expect(context.handler.state().pendingEnrollments).toBe(0)

    // A second completion of the same enrollment has no pending key and never reaches the Host.
    const before = context.host.seen.length
    const again = await context.request(`/link/api/enrollments/${enrollmentId}/complete`, { method: 'POST', body: '{}' })
    expect(again.status).toBe(404)
    expect(context.host.seen).toHaveLength(before)
  })

  it('stops an enrollment whose fingerprint does not match the shell key', async () => {
    const context = await shell()
    context.host.state.fingerprintOverride = 'AAAA BBBB CCCC DDDD EEEE'
    const response = await context.request('/link/api/enrollments', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{"name":"x"}',
    })
    expect(response.status).toBe(502)
    expect(await response.json()).toMatchObject({ error: 'fingerprint-mismatch' })
    expect(context.host.seen.some(item => item.method === 'DELETE' && item.url.startsWith('/link/api/enrollments/enr_'))).toBe(true)
    expect(context.handler.state().pendingEnrollments).toBe(0)
  })

  it('adds the credential, ignores renderer cookies and authorization, and strips Set-Cookie', async () => {
    const context = await shell()
    await enroll(context)
    const { credential } = context.store.current()!
    const response = await context.request('/link/api/snapshot', {
      headers: { cookie: 'latch_x=1', authorization: 'Latch-Device ldc1.other', origin: 'https://evil' },
    })
    expect(response.status).toBe(200)
    expect(response.headers.get('set-cookie')).toBeNull()
    const seen = context.host.seen.at(-1)!
    expect(seen.headers.authorization).toBe(`Latch-Device ${credential}`)
    expect(seen.headers.cookie).toBeUndefined()
    expect(seen.headers.origin).toBeUndefined()
    expect(seen.headers.host).toBe('latch.unix')

    const posted = await context.request('/link/api/tasks', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{"prompt":"hi"}',
    })
    expect(await posted.json()).toMatchObject({ method: 'POST', body: '{"prompt":"hi"}' })

    const page = await context.request('/link/')
    expect(page.headers.get('content-security-policy')).toBe(proxy.HTML_CSP)
    expect(page.headers.get('set-cookie')).toBeNull()
    expect(await page.text()).toContain('<title>Latch</title>')
    const script = await context.request('/link/assets/app.js')
    expect(script.headers.get('content-security-policy')).toBe("default-src 'self'")

    const before = context.host.seen.length
    const tooLarge = await context.request('/link/api/tasks', { method: 'POST', body: 'x'.repeat(proxy.REQUEST_BODY_LIMIT + 1) })
    expect(tooLarge.status).toBe(413)
    expect(context.host.seen).toHaveLength(before)
  })

  it('streams at most 8 MiB to an exact attachment part PUT and keeps other writes at the JSON limit', async () => {
    const context = await shell()
    await enroll(context)
    const root = '/link/api/attachments/uploads/0123456789abcdefghij_-'
    const part = `${root}/parts/0`
    const headers = { 'content-type': 'application/octet-stream' }
    const put = (path: string, body: string) => context.request(path, { method: 'PUT', headers, body })
    const limit = 8 * 1024 * 1024
    const response = await put(part, 'a'.repeat(limit))
    expect(response.status).toBe(200)
    await response.body?.cancel()
    const sent = context.host.seen.at(-1)!
    expect(sent.method).toBe('PUT')
    expect(sent.url).toBe(part)
    expect(sent.body.length).toBe(limit)
    expect(sent.headers['transfer-encoding']).toBe('chunked')
    expect((await put(part, 'a'.repeat(limit + 1))).status).toBe(413)

    const before = context.host.seen.length
    const body = 'b'.repeat(proxy.REQUEST_BODY_LIMIT + 1)
    for (const path of [`${root}/parts/-1`, `${root}/parts/12345678901`, `${root}/parts/0/`, `${root}x/parts/0`, `${root}/complete`])
      expect((await put(path, body)).status, path).toBe(413)
    expect((await context.request(part, { method: 'POST', headers, body })).status).toBe(413)
    expect((await context.request(part, { method: 'PUT', body })).status).toBe(415)
    expect((await context.request(part, { method: 'PUT', headers: { ...headers, 'content-encoding': 'gzip' }, body })).status).toBe(415)
    expect((await put(`${part}?extra=1`, body)).status).toBe(415)
    expect(context.host.seen).toHaveLength(before)
  })

  it('renews once and asks the page to replay a streamed part instead of resending a consumed body', async () => {
    const context = await shell()
    await enroll(context)
    context.host.state.renewalRequired.add(context.store.current()!.deviceId)
    const path = '/link/api/attachments/uploads/0123456789abcdefghij_-/parts/1234567890'
    const send = () => context.request(path, { method: 'PUT', headers: { 'content-type': 'application/octet-stream' }, body: 'last' })
    const first = await send()
    expect(first.status).toBe(409)
    expect(await first.json()).toMatchObject({ error: 'upload-retry' })
    expect(context.host.seen.filter(item => item.url === path)).toHaveLength(1)
    expect(await (await send()).json()).toMatchObject({ method: 'PUT', body: 'last' })
  })

  it('waits for an in-flight attachment upload carrying the prior credential to drain before promoting a renewed credential', async () => {
    const context = await shell()
    await enroll(context)
    const before = context.store.current()!.credential
    const path = '/link/api/attachments/uploads/0123456789abcdefghij_-/parts/1234567890'
    let finishStream!: () => void
    let startedStream!: () => void
    const streamStarted = new Promise<void>(resolve => {
      startedStream = resolve
    })
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('part-1:'))
        startedStream()
        finishStream = () => {
          controller.enqueue(new TextEncoder().encode('part-2'))
          controller.close()
        }
      },
    })
    const uploadPromise = context.request(path, {
      method: 'PUT',
      headers: { 'content-type': 'application/octet-stream' },
      body,
      duplex: 'half',
    } as RequestInit)
    await streamStarted
    // Give socketRequest a tick to enter trackCredentialStart and begin writing chunks.
    await new Promise(resolve => setTimeout(resolve, 30))
    let renewSettled = false
    const renewPromise = context.handler.renew().then(ok => {
      renewSettled = true
      return ok
    })
    await new Promise(resolve => setTimeout(resolve, 40))
    expect(renewSettled).toBe(false)
    expect(context.host.seen.some(item => item.url === '/link/api/credentials/renew')).toBe(true)
    expect(
      context.host.seen.filter(item => item.url === '/link/api/host-info' && item.headers.authorization !== `Latch-Device ${before}`),
    ).toEqual([])
    finishStream()
    const [uploadRes, renewed] = await Promise.all([uploadPromise, renewPromise])
    expect(uploadRes.status).toBe(200)
    expect(await uploadRes.json()).toMatchObject({ method: 'PUT', body: 'part-1:part-2' })
    expect(renewed).toBe(true)
    expect(context.store.current()!.credential).not.toBe(before)
  })

  it('forwards larger plugin drafts with a finite limit without widening execution routes', async () => {
    const context = await shell()
    await enroll(context)
    const body = JSON.stringify({ content: 'x'.repeat(proxy.REQUEST_BODY_LIMIT) })
    for (const [method, path] of [
      ['POST', '/link/api/plugin-packages'],
      ['PUT', '/link/api/plugin-packages/my-plugin'],
    ]) {
      const response = await context.request(path!, { method, headers: { 'content-type': 'application/json' }, body })
      expect(response.status).toBe(200)
      expect(await response.json()).toMatchObject({ body })
      expect(context.host.seen.at(-1)?.body).toBe(body)
    }
    for (const [method, path] of [
      ['POST', '/link/api/plugin-packages/my-plugin/apply'],
      ['POST', '/link/api/plugin-packages/my-plugin/enabled'],
      ['DELETE', '/link/api/plugin-packages/my-plugin'],
      ['POST', '/link/api/tasks'],
    ]) {
      const before = context.host.seen.length
      const response = await context.request(path!, { method, body })
      expect(response.status).toBe(413)
      expect(context.host.seen).toHaveLength(before)
    }
    const before = context.host.seen.length
    const response = await context.request('/link/api/plugin-packages', { method: 'POST', body: 'x'.repeat(8 * 1024 * 1024 + 65537) })
    expect(response.status).toBe(413)
    expect(context.host.seen).toHaveLength(before)
  })

  it("forwards a file edit's larger body to its own route only", async () => {
    const context = await shell()
    await enroll(context)
    const body = JSON.stringify({ content: 'x'.repeat(proxy.REQUEST_BODY_LIMIT) })
    const path = '/link/api/tasks/task-1/files/AAAAAAAAAAAAAAAAAAAAAA'
    const response = await context.request(path, { method: 'PUT', headers: { 'content-type': 'application/json' }, body })
    expect(response.status).toBe(200)
    expect(context.host.seen.at(-1)?.body).toBe(body)
    let before = context.host.seen.length
    expect((await context.request('/link/api/tasks/task-1/prompt', { method: 'POST', body })).status).toBe(413)
    expect(context.host.seen).toHaveLength(before)
    before = context.host.seen.length
    expect((await context.request(path, { method: 'PUT', body: 'x'.repeat(6 * 1024 * 1024 + 4097) })).status).toBe(413)
    expect(context.host.seen).toHaveLength(before)
  })

  it('answers renderer credential calls itself and keeps anonymous device routes closed', async () => {
    const context = await shell()
    for (const path of [
      '/link/api/credentials/challenge',
      '/link/api/credentials/renew',
      '/link/api//credentials/renew',
      '/link/api/%63redentials/renew',
    ]) {
      const response = await context.request(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })
      expect(response.status, path).toBe(403)
      expect(await response.json()).toEqual({ error: 'shell-managed', message: '设备凭据由 Latch 桌面端管理' })
    }
    // Sleep, wake and stop reasons come from main itself; the page cannot report them on its behalf.
    const seen = context.host.seen.length
    for (const path of ['/link/api/host/state', '/link/api//host/state', '/link/api/HOST/%73tate', '/link/api/host/state/']) {
      const response = await context.request(path, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ state: 'sleeping' }),
      })
      expect(response.status, path).toBe(403)
      expect(await response.json()).toEqual({ error: 'shell-managed', message: '电脑的运行状态由 Latch 桌面端报告' })
    }
    for (const [method, path] of [
      ['POST', '/link/api/work/items/item/posts/remote'],
      ['GET', '/link/api/work/items/item%2fposts/post/%72emote?dispatch=1'],
      ['PATCH', '/link/api/WORK//items/item/posts/post/REMOTE/'],
    ] as const) {
      const response = await context.request(path, { method })
      expect(response.status, path).toBe(403)
      expect(await response.json()).toMatchObject({ error: 'shell-managed' })
    }
    // The install window is main's too (updater.cjs): the page cannot hold the Host's starts or read it.
    for (const [method, path] of [
      ['POST', '/link/api/host/update-window'],
      ['GET', '/link/api/host/update-window'],
      ['POST', '/link/api//host/update-window'],
      ['POST', '/link/api/HOST/update-%77indow'],
      ['POST', '/link/api/host/update-window/'],
    ] as const) {
      const response = await context.request(path, {
        method,
        ...(method === 'POST' ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify({ open: true }) } : {}),
      })
      expect(response.status, path).toBe(403)
      expect(await response.json()).toEqual({ error: 'shell-managed', message: '更新由 Latch 桌面端处理' })
    }
    expect(context.host.seen).toHaveLength(seen)
    for (const [method, path] of [
      ['GET', '/link/api/devices'],
      ['DELETE', '/link/api/devices/dev_x'],
      ['POST', '/link/api/pairings'],
    ] as const) {
      const response = await context.request(path, {
        method,
        ...(method === 'POST' ? { body: '{}', headers: { 'content-type': 'application/json' } } : {}),
      })
      expect(response.status, path).toBe(401)
      expect(await response.json()).toEqual(NOT_ENROLLED)
    }
    expect(context.host.seen).toHaveLength(0)
    expect((await context.request('/other')).status).toBe(404)
    expect(context.host.seen).toHaveLength(0)
  })

  it('answers renderer folder adds itself and lets only main’s own request reach the Host', async () => {
    const context = await shell()
    await enroll(context)
    const before = context.host.seen.length
    for (const path of [
      '/link/api/workspaces',
      '/link/api/Workspaces/',
      '/link/api/folder-grants',
      '/link/api/workspaces/shop%2Ffolders',
    ]) {
      const response = await context.request(path, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{"paths":["/"]}',
      })
      expect(response.status, path).toBe(403)
      expect(await response.json()).toEqual({ error: 'shell-managed', message: '添加文件夹由 Latch 桌面端处理' })
    }
    expect(context.host.seen).toHaveLength(before)
    expect((await context.request('/link/api/workspaces')).status).toBe(200)

    const { credential } = context.store.current()!
    expect(await context.handler.shellRequest('POST', '/link/api/folder-grants', {})).toEqual({
      status: 200,
      json: { ok: true, method: 'POST', body: '{}' },
    })
    const seen = context.host.seen.at(-1)!
    expect(seen).toMatchObject({ method: 'POST', url: '/link/api/folder-grants' })
    expect(seen.headers.authorization).toBe(`Latch-Device ${credential}`)
    expect(seen.headers['content-type']).toBe('application/json')
  })

  it('answers the page’s requests to the browser provider routes itself: only main is the provider', async () => {
    const context = await shell()
    await enroll(context)
    const before = context.host.seen.length
    for (const [method, path] of [
      ['POST', '/link/api/browser-provider/nonce'],
      ['POST', '/link/api/browser-provider/register'],
      ['POST', '/link/api/Browser-Provider/stream'],
      ['POST', '/link/api/browser%2Dprovider/results'],
      ['PUT', '/link/api/browser-provider/results/00000000-0000-4000-8000-000000000000/image'],
      ['POST', '/link//api/browser-provider/tabs'],
    ] as const) {
      expect(proxy.classifyRoute(method, path), path).toEqual({ kind: 'browser-provider' })
      const response = await context.request(path, { method, headers: { 'content-type': 'application/json' }, body: '{}' })
      expect(response.status, path).toBe(403)
      expect(await response.json()).toEqual({ error: 'shell-managed', message: '浏览器由 Latch 桌面端提供' })
    }
    expect(context.host.seen).toHaveLength(before)
    // The phone's read-only list is an ordinary read.
    expect(proxy.classifyRoute('GET', '/link/api/tasks/s1/browser-tabs')).toEqual({ kind: 'forward' })
    expect(await context.handler.shellRequest('POST', '/link/api/browser-provider/nonce', {})).toMatchObject({ status: 200 })
    expect(context.host.seen.at(-1)).toMatchObject({ method: 'POST', url: '/link/api/browser-provider/nonce' })
  })

  it('keeps native file actions in main while forwarding adjudicated preview routes to the Host', async () => {
    const context = await shell()
    await enroll(context)
    const { credential } = context.store.current()!
    const before = context.host.seen.length
    for (const path of ['/link/api/files/AAAAAAAAAAAAAAAAAAAAAA/local', '/link/api/%66iles/x/local']) {
      const response = await context.request(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })
      expect(response.status, path).toBe(403)
      expect(await response.json()).toEqual({ error: 'shell-managed', message: '文件操作由 Latch 桌面端管理' })
    }
    expect(context.host.seen).toHaveLength(before)
    const preview = await context.request('/link/api/tasks/task-1/files/resolve', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{"paths":["a.md"]}',
    })
    expect(preview.status).toBe(200)
    const opaque = await context.request('/link/api/tasks/task-1/files/resolve', {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: 'null' },
      body: '{"paths":["a.md"]}',
    })
    expect(opaque.status).toBe(403)
    expect(await opaque.json()).toMatchObject({ error: 'untrusted-frame' })
    expect(context.host.seen).toHaveLength(before + 1)
    const own = await context.handler.handle(
      new Request('latch://app/link/api/tasks/task-1/files/resolve', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{"paths":["a.md"]}',
      }),
      { shell: true },
    )
    expect(own.status).toBe(200)
    expect(context.host.seen.at(-1)).toMatchObject({ method: 'POST', url: '/link/api/tasks/task-1/files/resolve' })
    expect(context.host.seen.at(-1)!.headers.authorization).toBe(`Latch-Device ${credential}`)
  })

  it('forwards only public routes while the shell holds no credential', async () => {
    const context = await shell()
    const enrollmentId = id('enr')
    for (const [method, path] of [
      ['GET', '/link/'],
      ['GET', '/link/assets/app.js'],
      ['GET', '/link/api/health'],
      ['GET', '/link/api/enrollment-info'],
      ['GET', `/link/api/enrollments/${enrollmentId}`],
      ['DELETE', `/link/api/enrollments/${enrollmentId}`],
    ] as const) {
      await context.request(path, { method })
      expect(context.host.seen.at(-1), `${method} ${path}`).toMatchObject({ method, url: path })
      expect(context.host.seen.at(-1)!.headers.authorization).toBeUndefined()
    }
    const forwarded = context.host.seen.length
    for (const [method, path] of [
      ['GET', '/link/api/snapshot'],
      ['GET', '/link/api/events'],
      ['POST', '/link/api/tasks'],
      ['GET', '/link/api/devices'],
      ['DELETE', '/link/api/devices/dev_x'],
      ['POST', '/link/api/pairings'],
      ['GET', '/link/api/%68ealth'],
      ['GET', '/link//api/devices'],
      ['GET', '/link/%61pi/devices'],
      ['POST', '/link/'],
      ['GET', '/link/api/enrollments/enr_short'],
    ] as const) {
      const response = await context.request(path, { method, ...(method === 'POST' ? { body: '{}' } : {}) })
      expect(response.status, `${method} ${path}`).toBe(401)
      expect(await response.json()).toEqual(NOT_ENROLLED)
    }
    expect(context.host.seen).toHaveLength(forwarded)
  })

  it('never sends a request without authorization after renewal finds the device revoked', async () => {
    let time = Date.now()
    const context = await shell({ now: () => time })
    await enroll(context)
    context.host.state.revoked.add(context.store.current()!.deviceId)
    time += 25 * HOUR
    const before = context.host.seen.length
    const response = await context.request('/link/api/tasks', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    })
    expect(response.status).toBe(401)
    expect(await response.json()).toEqual(NOT_ENROLLED)
    expect(context.store.current()).toBeUndefined()
    // Only the renewal challenge reached the Host, and it carried the old credential.
    expect(context.host.seen.slice(before).map(item => item.url)).toEqual(['/link/api/credentials/challenge'])
    expect(context.host.seen.at(-1)!.headers.authorization).toBeDefined()
  })

  it('refuses a request whose credential disappears while its body is still arriving', async () => {
    const context = await shell()
    await enroll(context)
    let controller: ReadableStreamDefaultController<Uint8Array> | undefined
    let read!: () => void
    const reading = new Promise<void>(resolve => (read = resolve))
    const body = new ReadableStream<Uint8Array>(
      {
        start(value) {
          controller = value
        },
        pull() {
          read()
        },
      },
      { highWaterMark: 0 },
    )
    const pending = context.request('/link/api/devices/dev_other', { method: 'DELETE', body, duplex: 'half' } as RequestInit)
    await reading
    expect((await context.request('/link/api/devices/current', { method: 'DELETE' })).status).toBe(200)
    expect(context.store.current()).toBeUndefined()
    controller!.enqueue(new TextEncoder().encode('{}'))
    controller!.close()
    const response = await pending
    expect(response.status).toBe(401)
    expect(await response.json()).toEqual(NOT_ENROLLED)
    expect(context.host.seen.some(item => item.url === '/link/api/devices/dev_other')).toBe(false)
  })

  it('keeps presenting the stored credential when a renewal answer is lost, and renews again later', async () => {
    let time = Date.now()
    const context = await shell({ now: () => time })
    await enroll(context)
    const before = context.store.current()!
    const device = context.host.state.devices.get(before.deviceId)!
    time += 25 * HOUR
    context.host.state.dropRenewAnswer = true
    expect(await context.handler.renew()).toBe(false)
    expect(device.pending).toBeDefined()
    expect(context.store.current()).toEqual(before)
    // A restarted shell finds the same credential and may use it.
    expect(
      (await credentials.openCredentialStore({ directory: context.devices, hostId: HOST_ID, safeStorage: fakeSafeStorage() })).current(),
    ).toEqual(before)

    // Well past the 60 s a replaced credential is honoured, the stored one still works: the Host never switched.
    time += 5 * 60_000
    expect((await context.request('/link/api/snapshot')).status).toBe(200)
    expect(context.host.seen.at(-1)!.headers.authorization).toBe(`Latch-Device ${before.credential}`)

    context.host.state.dropRenewAnswer = false
    time = context.handler.state().retryAt
    expect(await context.handler.renew()).toBe(true)
    const renewed = context.store.current()!
    expect(renewed.credential).not.toBe(before.credential)
    // The shell presents the new credential once right away, which makes it current on the Host.
    expect(context.host.seen.at(-1)).toMatchObject({
      method: 'GET',
      url: '/link/api/audit/head',
      headers: { authorization: `Latch-Device ${renewed.credential}` },
    })
    expect(device.credential).toBe(renewed.credential)
    expect(device.pending).toBeUndefined()
    expect(
      (await credentials.openCredentialStore({ directory: context.devices, hostId: HOST_ID, safeStorage: fakeSafeStorage() })).current(),
    ).toEqual(renewed)

    time += 5 * 60_000
    expect((await context.request('/link/api/snapshot')).status).toBe(200)
    expect(context.host.seen.at(-1)!.headers.authorization).toBe(`Latch-Device ${renewed.credential}`)
    expect(context.host.state.revoked.size).toBe(0)
    expect(context.host.state.replays).toBe(0)
  })

  it('keeps the stored credential when the renewed one cannot be saved', async () => {
    let time = Date.now()
    const storage = fakeSafeStorage()
    const context = await shell({ now: () => time, safeStorage: storage })
    await enroll(context)
    const before = context.store.current()!
    const device = context.host.state.devices.get(before.deviceId)!
    time += 25 * HOUR
    // The write fails only after the Host has issued the new credential.
    context.host.state.onRenew = () => {
      storage.failEncrypt = true
    }
    expect(await context.handler.renew()).toBe(false)
    context.host.state.onRenew = undefined
    storage.failEncrypt = false
    expect(context.logs.some(text => text.startsWith('设备凭据已续期，但保存失败，继续使用原凭据'))).toBe(true)
    // The unsaved credential is never presented, so the Host keeps the stored one current.
    expect(context.store.current()).toEqual(before)
    expect(device.credential).toBe(before.credential)
    expect(context.host.seen.some(item => item.headers.authorization === `Latch-Device ${device.pending!.credential}`)).toBe(false)

    time += 30_000
    expect((await context.request('/link/api/snapshot')).status).toBe(200)
    expect(context.host.seen.at(-1)!.headers.authorization).toBe(`Latch-Device ${before.credential}`)
    const restarted = await credentials.openCredentialStore({ directory: context.devices, hostId: HOST_ID, safeStorage: fakeSafeStorage() })
    expect(restarted.current()).toEqual(before)

    // Once the wait has passed, the next request renews first and goes out with a fresh, stored credential.
    time = context.handler.state().retryAt
    expect((await context.request('/link/api/snapshot')).status).toBe(200)
    const renewed = context.store.current()!
    expect(renewed.credential).not.toBe(before.credential)
    expect(context.host.seen.at(-1)!.headers.authorization).toBe(`Latch-Device ${renewed.credential}`)
    expect(device.credential).toBe(renewed.credential)
    expect(
      (await credentials.openCredentialStore({ directory: context.devices, hostId: HOST_ID, safeStorage: fakeSafeStorage() })).current(),
    ).toEqual(renewed)
    expect(context.host.state.revoked.size).toBe(0)
  })

  it('keeps the stored credential usable when the Host refuses a renewal', async () => {
    let time = Date.now()
    const context = await shell({ now: () => time })
    await enroll(context)
    const before = context.store.current()!
    time += 25 * HOUR
    context.host.state.failRenew = true
    expect(await context.handler.renew()).toBe(false)
    expect(context.store.current()).toEqual(before)
    expect(
      (await credentials.openCredentialStore({ directory: context.devices, hostId: HOST_ID, safeStorage: fakeSafeStorage() })).current(),
    ).toEqual(before)
  })

  it('renews once on renewal-required and replays the request with the new credential', async () => {
    const context = await shell()
    await enroll(context)
    const before = context.store.current()!
    context.host.state.renewalRequired.add(before.deviceId)
    const response = await context.request('/link/api/tasks', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{"prompt":"again"}',
    })
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ body: '{"prompt":"again"}' })
    const after = context.store.current()!
    expect(after.deviceId).toBe(before.deviceId)
    expect(after.credential).not.toBe(before.credential)
    expect(context.host.seen.map(item => item.url)).toEqual(
      expect.arrayContaining(['/link/api/credentials/challenge', '/link/api/credentials/renew']),
    )
    expect(context.host.seen.at(-1)!.headers.authorization).toBe(`Latch-Device ${after.credential}`)
    expect(context.handler.state().renewAfter).toBeGreaterThan(Date.now() + 86_000_000)
  })

  it('adopts x-latch-renew-after on cold start and skips redundant startup credential rotation until due', async () => {
    let time = Date.now()
    const host = await fakeHost(() => time)
    const devices = join(await directory(), 'latch-devices')
    const storage = fakeSafeStorage()
    const seeded = await credentials.openCredentialStore({ directory: devices, hostId: HOST_ID, safeStorage: storage })
    const key = credentials.generateDeviceKey()
    const deviceId = id('dev')
    const credential = newCredential(deviceId)
    await seeded.commit({ key, deviceId, credential })
    host.state.devices.set(deviceId, { publicKey: key.publicKey, credential, previous: [] })

    // Reopen as a cold-started Desktop shell (`renewAfter === 0`).
    const store = await credentials.openCredentialStore({ directory: devices, hostId: HOST_ID, safeStorage: storage })
    const handler = proxy.createShellProxy({
      hostId: HOST_ID,
      store,
      now: () => time,
      resolveSocket: async () => host.socketPath,
    })
    expect(handler.state().renewAfter).toBe(0)

    const futureDue = time + 20 * HOUR
    host.state.renewAfterHeader = new Date(futureDue).toISOString()
    const poll = await handler.shellRequest('GET', '/link/api/snapshot?part=attention')
    expect(poll.status).toBe(200)
    expect(handler.state().renewAfter).toBe(futureDue)

    // `renewIfDue()` sees the credential is still fresh, so it does not rotate or interrupt open SSE streams.
    expect(await handler.renewIfDue()).toBe(false)
    expect(host.seen.filter(item => item.url.startsWith('/link/api/credentials/'))).toEqual([])
    expect(store.current()?.credential).toBe(credential)

    // Once `renewAfter` arrives, `renewIfDue()` rotates cleanly.
    time = futureDue
    expect(await handler.renewIfDue()).toBe(true)
    expect(store.current()?.credential).not.toBe(credential)
  })

  it('buffers multi-chunk event-stream bursts up to STREAM_HIGH_WATER_BYTES without per-chunk socket pauses, and pauses past the budget', async () => {
    const listeners = new Map<string, Array<(arg?: unknown) => void>>()
    let pauses = 0
    let resumes = 0
    const upstreamResponse = {
      statusCode: 200,
      headers: { 'content-type': 'text/event-stream' },
      errored: null,
      destroyed: false,
      readableEnded: false,
      on(event: string, listener: (chunk: Buffer) => void) {
        const list = listeners.get(event) ?? []
        list.push(listener as (arg?: unknown) => void)
        listeners.set(event, list)
      },
      once(event: string, listener: (error?: Error) => void) {
        const list = listeners.get(event) ?? []
        list.push(listener as (arg?: unknown) => void)
        listeners.set(event, list)
      },
      pause() {
        pauses++
      },
      resume() {
        resumes++
      },
      destroy() {
        this.destroyed = true
      },
    }
    const response = proxy.streamedResponse(
      {
        request: { destroy() {} },
        response: upstreamResponse,
      },
      'GET',
    )
    const emitChunk = (bytes: number) => {
      const chunk = Buffer.alloc(bytes, 0x61)
      for (const listener of listeners.get('data') ?? []) listener(chunk)
    }
    // 48 * 8 KiB = 384 KiB (typical large SSE frame over macOS 8 KiB host.sock): must not pause once.
    for (let i = 0; i < 48; i++) emitChunk(8 * 1024)
    expect(pauses).toBe(0)
    expect(proxy.STREAM_HIGH_WATER_BYTES).toBe(512 * 1024)

    // Pushing past 512 KiB while unread pauses the upstream socket; pulling drains and resumes.
    for (let i = 0; i < 20; i++) emitChunk(8 * 1024)
    expect(pauses).toBeGreaterThan(0)
    const reader = response.body!.getReader()
    let readBytes = 0
    while (readBytes < 68 * 8 * 1024) {
      const { value, done } = await reader.read()
      if (done) break
      readBytes += value.byteLength
    }
    expect(readBytes).toBe(68 * 8 * 1024)
    expect(resumes).toBeGreaterThan(0)
    await reader.cancel()
  })

  it('says when the upstream ends without finishing its body, and not when it ends or the page cancels', async () => {
    const run = async (end: 'end' | 'close' | 'error' | 'cancel') => {
      const listeners = new Map<string, Array<(arg?: unknown) => void>>()
      const upstreamResponse = {
        statusCode: 200,
        headers: { 'content-type': 'text/event-stream' },
        on(event: string, listener: (chunk: Buffer) => void) {
          listeners.set(event, [...(listeners.get(event) ?? []), listener as (arg?: unknown) => void])
        },
        once(event: string, listener: (error?: Error) => void) {
          listeners.set(event, [...(listeners.get(event) ?? []), listener as (arg?: unknown) => void])
        },
        pause() {},
        resume() {},
        destroy() {},
      }
      let broken = 0
      const response = proxy.streamedResponse({ request: { destroy() {} }, response: upstreamResponse }, 'GET', undefined, () => broken++)
      const reader = response.body!.getReader()
      const emit = (event: string, arg?: unknown) => {
        for (const listener of listeners.get(event) ?? []) listener(arg)
      }
      if (end === 'cancel') await reader.cancel()
      else if (end === 'end') emit('end')
      else if (end === 'error') emit('error', new Error('ECONNRESET'))
      emit('close')
      await reader.read().catch(() => {})
      return broken
    }
    expect(await run('close')).toBe(1)
    expect(await run('error')).toBe(1)
    expect(await run('end')).toBe(0)
    expect(await run('cancel')).toBe(0)
  })

  it('joins an in-flight startup renewal when renewAfter is still 0 so event streams open on the fresh credential', async () => {
    const context = await shell()
    await enroll(context)
    const initial = context.store.current()!
    // Simulate a fresh desktop launch loading a stored credential (`renewAfter === 0`).
    const freshProxy = proxy.createShellProxy({
      hostId: HOST_ID,
      store: context.store,
      resolveSocket: async () => context.host.socketPath,
      log: () => {},
    })
    expect(freshProxy.state().renewAfter).toBe(0)
    const [renewed, eventsResponse] = await Promise.all([
      freshProxy.renew(),
      freshProxy.handle(new Request('latch://app/link/api/snapshot', { headers: { accept: 'application/json' } })),
    ])
    expect(renewed).toBe(true)
    expect(eventsResponse.status).toBe(200)
    const rotated = context.store.current()!
    expect(rotated.credential).not.toBe(initial.credential)
    const snapshotSeen = context.host.seen.filter(item => item.url === '/link/api/snapshot').at(-1)!
    expect(snapshotSeen.headers.authorization).toBe(`Latch-Device ${rotated.credential}`)
  })

  it('renews before forwarding once renewAfter has passed', async () => {
    let time = Date.now()
    const context = await shell({ now: () => time })
    await enroll(context)
    const before = context.store.current()!.credential
    time += 25 * 60 * 60 * 1000
    expect((await context.request('/link/api/snapshot')).status).toBe(200)
    expect(context.store.current()!.credential).not.toBe(before)
    expect(context.host.seen.filter(item => item.url === '/link/api/credentials/renew')).toHaveLength(1)
  })

  it('waits out a failed renewal instead of renewing on every renewal-required answer', async () => {
    let time = Date.now()
    const context = await shell({ now: () => time })
    await enroll(context)
    const { deviceId } = context.store.current()!
    context.host.state.renewalRequired.add(deviceId)
    context.host.state.failChallenge = true
    const challenges = () => context.host.seen.filter(item => item.url === '/link/api/credentials/challenge').length
    const snapshot = async () => {
      const response = await context.request('/link/api/snapshot')
      return { status: response.status, error: ((await response.json()) as { error?: string }).error }
    }

    expect(await snapshot()).toEqual({ status: 401, error: 'renewal-required' })
    expect(challenges()).toBe(1)
    for (let index = 0; index < 5; index++) expect(await snapshot()).toEqual({ status: 401, error: 'renewal-required' })
    expect(challenges()).toBe(1)

    // Each further failure doubles the wait, up to the cap.
    const waits: number[] = []
    for (let attempt = 2; attempt <= 6; attempt++) {
      waits.push(context.handler.state().retryAt - time)
      time = context.handler.state().retryAt - 1
      await snapshot()
      expect(challenges()).toBe(attempt - 1)
      time += 1
      await snapshot()
      expect(challenges()).toBe(attempt)
    }
    waits.push(context.handler.state().retryAt - time)
    expect(waits).toEqual([60_000, 120_000, 240_000, 480_000, 600_000, 600_000])
    expect(proxy.RENEW_RETRY_MAX_MS).toBe(600_000)

    context.host.state.failChallenge = false
    time = context.handler.state().retryAt
    expect(await snapshot()).toEqual({ status: 200, error: undefined })
    expect(context.handler.state().retryAt).toBe(0)
    expect(context.host.state.renewalRequired.has(deviceId)).toBe(false)
  })

  it('renews on schedule and retries a failed renewal a minute later', async () => {
    let time = Date.now()
    const context = await shell({ now: () => time })
    await enroll(context)
    const { timers, run, stop } = manualTimers(context.handler)
    expect(timers.at(-1)!.ms).toBe(12 * HOUR)

    time += 12 * HOUR
    await run()
    expect(context.host.seen.some(item => item.url === '/link/api/credentials/challenge')).toBe(false)
    expect(timers.at(-1)!.ms).toBe(12 * HOUR)

    time += 13 * HOUR
    context.host.state.failChallenge = true
    const before = context.store.current()!.credential
    await run()
    expect(context.store.current()!.credential).toBe(before)
    expect(timers.at(-1)!.ms).toBe(60_000)
    // While the retry back-off runs, ordinary requests are not delayed by repeated renewal attempts.
    const attempts = context.host.seen.filter(item => item.url === '/link/api/credentials/challenge').length
    expect((await context.request('/link/api/snapshot')).status).toBe(200)
    expect(context.host.seen.filter(item => item.url === '/link/api/credentials/challenge')).toHaveLength(attempts)

    context.host.state.failChallenge = false
    time += 60_000
    await run()
    expect(context.store.current()!.credential).not.toBe(before)
    expect(timers.at(-1)!.ms).toBe(12 * HOUR)
    stop()
  })

  it("makes a browser invitation with the shell's credential, renews once when asked, and refuses a link that is not this Host's page", async () => {
    const context = await shell()
    expect(await context.handler.browserInvitation()).toMatchObject({ ok: false, status: 401, error: 'unauthorized' })
    await enroll(context)
    const before = context.store.current()!
    context.host.state.renewalRequired.add(before.deviceId)
    expect(await context.handler.browserInvitation()).toEqual({ ok: true, url: context.host.state.invitationUrl })
    const after = context.store.current()!
    expect(after.credential).not.toBe(before.credential)
    const pairing = context.host.seen.filter(item => item.url === '/link/api/pairings').at(-1)!
    expect(pairing.headers.authorization).toBe(`Latch-Device ${after.credential}`)
    expect(JSON.parse(pairing.body)).toEqual(proxy.BROWSER_INVITATION)
    // The desktop app can raise it later with a confirmation, so a browser it opens does not start out managing the Host.
    expect(proxy.BROWSER_INVITATION.scopes).not.toContain('admin')

    context.host.state.invitationUrl = 'https://example.com/#pair=lpi1-AAAAAAAAAAAAAAAAAAAAAAAAAA'
    expect(await context.handler.browserInvitation()).toMatchObject({ ok: false, error: 'browser-open-failed' })
    context.host.state.revoked.add(after.deviceId)
    expect(await context.handler.browserInvitation()).toMatchObject({ ok: false, status: 401, error: 'device-revoked' })
    expect(context.store.current()).toBeUndefined()
  })

  it("never forwards the page's own request for a device link, whatever it asks for", async () => {
    const context = await shell()
    await enroll(context)
    const post = (path: string, body?: string) =>
      context.request(path, { method: 'POST', ...(body === undefined ? {} : { headers: { 'content-type': 'application/json' }, body }) })
    const before = context.host.seen.length
    for (const [path, body] of [
      ['/link/api/pairings', undefined],
      ['/link/api/pairings', '{}'],
      ['/link/api/pairings', '{"target":"tls"}'],
      ['/link/api/pairings', '{"target":"tls","scopes":["view","run"]}'],
      ['/link/api/pairings', '{"target":"loopback"}'],
      ['/link/api/pairings', '{"target":"loopback","target":"tls"}'],
      ['/link/api//pairings/', '{"target":"tls"}'],
      ['/link/api/%70airings', '{}'],
      ['/link/api/pairings', 'not json'],
    ] as const) {
      const response = await post(path, body)
      expect(response.status, `${path} ${body}`).toBe(403)
      expect(await response.json()).toEqual({ error: 'shell-managed', message: '设备链接只由 Latch 桌面端申请' })
    }
    expect(context.host.seen).toHaveLength(before)
  })

  it("makes another computer's link only on the Host's HTTPS entry, and refuses a Host without one", async () => {
    const context = await shell()
    expect(await context.handler.computerInvitation()).toMatchObject({ ok: false, status: 401, error: 'unauthorized' })
    await enroll(context)
    const before = context.host.seen.length
    expect(await context.handler.computerInvitation()).toEqual({
      ok: false,
      status: 409,
      error: 'tls-not-configured',
      message: '尚未配置 HTTPS 入口，无法生成链接',
    })
    // No invitation is spent on a Host that cannot be reached over HTTPS.
    expect(context.host.seen.slice(before).map(item => item.url)).toEqual(['/link/api/host-info'])

    context.host.state.tlsOrigin = 'https://latch.example.com:8443'
    expect(await context.handler.computerInvitation()).toEqual({ ok: true, url: context.host.state.computerUrl })
    const pairing = context.host.seen.filter(item => item.url === '/link/api/pairings').at(-1)!
    expect(pairing.headers.authorization).toBe(`Latch-Device ${context.store.current()!.credential}`)
    expect(JSON.parse(pairing.body)).toEqual({ target: 'tls', scopes: proxy.BROWSER_INVITATION.scopes })
    expect(proxy.COMPUTER_INVITATION.scopes).not.toContain('admin')

    context.host.state.computerUrl = `https://other.example.com:8443/link/#pair=lpi1-${'B'.repeat(26)}`
    expect(await context.handler.computerInvitation()).toMatchObject({ ok: false, error: 'copy-link-failed' })
    context.host.state.renewalRequired.add(context.store.current()!.deviceId)
    context.host.state.computerUrl = `https://latch.example.com:8443/link/#pair=lpi1-${'C'.repeat(26)}`
    expect(await context.handler.computerInvitation()).toEqual({ ok: true, url: context.host.state.computerUrl })
    context.host.state.revoked.add(context.store.current()!.deviceId)
    expect(await context.handler.computerInvitation()).toMatchObject({ ok: false, status: 401, error: 'device-revoked' })
    expect(context.store.current()).toBeUndefined()
    expect(context.logs.join('\n')).not.toContain('lpi1-')
  })

  it('forgets the device when the Host reports it revoked, then passes the 401 through', async () => {
    const context = await shell()
    await enroll(context)
    const { deviceId } = context.store.current()!
    context.host.state.revoked.add(deviceId)
    const response = await context.request('/link/api/snapshot')
    expect(response.status).toBe(401)
    expect(await response.json()).toMatchObject({ error: 'device-revoked' })
    expect(context.store.current()).toBeUndefined()
    await expect(stat(context.store.file)).rejects.toMatchObject({ code: 'ENOENT' })
    expect(context.host.seen.at(-1)!.headers.authorization).toBeDefined()
    // Later requests are answered by the shell; none reaches host.sock without authorization.
    const before = context.host.seen.length
    const later = await context.request('/link/api/snapshot')
    expect(later.status).toBe(401)
    expect(await later.json()).toEqual(NOT_ENROLLED)
    expect(context.host.seen).toHaveLength(before)
  })

  it('streams event bodies as they arrive and closes the Host connection on cancel', async () => {
    const context = await shell()
    await enroll(context)
    const response = await context.request('/link/api/events', { headers: { accept: 'text/event-stream' } })
    expect(response.headers.get('content-type')).toBe('text/event-stream')
    const reader = response.body!.getReader()
    const decoder = new TextDecoder()
    let text = ''
    while (!text.includes('event: refresh')) {
      const { value, done } = await reader.read()
      expect(done).toBe(false)
      text += decoder.decode(value, { stream: true })
    }
    expect(context.host.state.streamClosed).toBe(false)
    await reader.cancel()
    await vi.waitFor(() => expect(context.host.state.streamClosed).toBe(true))
  })

  it('reports an unreachable Host without hanging and asks for re-verification', async () => {
    const store = await credentials.openCredentialStore({
      directory: join(await directory(), 'd'),
      hostId: HOST_ID,
      safeStorage: fakeSafeStorage(),
    })
    let invalidated = 0
    const missing = join(await directory(), 'missing.sock')
    const handler = proxy.createShellProxy({
      hostId: HOST_ID,
      store,
      log: () => {},
      resolveSocket: async () => missing,
      invalidateSocket: () => {
        invalidated++
      },
    })
    const api = await handler.handle(new Request('latch://app/link/api/enrollment-info'))
    expect(api.status).toBe(502)
    expect(await api.json()).toMatchObject({ error: 'host-unavailable' })
    const page = await handler.handle(new Request('latch://app/link/'))
    expect(page.status).toBe(502)
    expect(page.headers.get('content-type')).toContain('text/html')
    expect(page.headers.get('content-security-policy')).toBe(proxy.HTML_CSP)
    expect(invalidated).toBe(2)
  })

  it('stays quiet while the Host restarts and logs a Host that stays gone once per outage', async () => {
    const store = await credentials.openCredentialStore({
      directory: join(await directory(), 'd'),
      hostId: HOST_ID,
      safeStorage: fakeSafeStorage(),
    })
    const socketPath = join(await directory(), 'host.sock')
    let time = 1_000_000
    let restarting = true
    let listening: Server | undefined
    const lines: string[] = []
    let lost = 0
    const handler = proxy.createShellProxy({
      hostId: HOST_ID,
      store,
      now: () => time,
      log: text => lines.push(text),
      hostTransitioning: () => restarting,
      hostLost: () => lost++,
      // After a failure main re-verifies host.json; no Host there yet reads as not running.
      resolveSocket: async () => {
        if (!listening) throw new Error('Latch 服务未运行')
        return socketPath
      },
    })
    const ask = async () => (await handler.handle(new Request('latch://app/link/api/enrollment-info'))).status
    // This app's own restart: however long it takes, the window gets 502 (and shows it reconnects) and nothing is logged.
    expect(await ask()).toBe(502)
    time += 40_000
    expect(await ask()).toBe(502)
    expect(lines).toEqual([])
    expect(lost).toBe(0)
    // The restart has ended without a Host, or another launch restarts it: quiet for a grace period, then logged once.
    // Main is told at once, so it looks for the Host before its next regular check.
    restarting = false
    time += 5_000
    expect(await ask()).toBe(502)
    expect(lines).toEqual([])
    expect(lost).toBe(1)
    time += 15_000
    expect(await ask()).toBe(502)
    time += 5_000
    expect(await ask()).toBe(502)
    expect(lines).toEqual(['转发请求失败：Latch 服务未运行'])

    // Back: answered, and the next outage is a new one.
    const server = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end('{}')
    })
    await new Promise<void>(resolve => server.listen(socketPath, resolve))
    listening = server
    expect(await ask()).toBe(200)
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
    listening = undefined
    expect(await ask()).toBe(502)
    time += 20_000
    expect(await ask()).toBe(502)
    expect(lines).toHaveLength(2)
  })
})

describe('the page’s hashed assets', () => {
  async function assetHost(control: { immutable: boolean } = { immutable: true }) {
    const socketPath = join(await directory(), 'host.sock')
    const asked: string[] = []
    const server = createServer((req, res) => {
      asked.push(`${req.method} ${req.url}`)
      const name = (req.url ?? '').split('/').pop() ?? ''
      res.writeHead(name.startsWith('missing') ? 404 : 200, {
        'content-type': 'text/javascript',
        'cache-control':
          control.immutable && (req.url ?? '').startsWith('/link/assets/') ? 'public, max-age=31536000, immutable' : 'no-cache',
      })
      res.end(req.method === 'HEAD' ? undefined : `// ${name} ${'x'.repeat(name.startsWith('big') ? 4096 : 10)}`)
    })
    await new Promise<void>(resolve => server.listen(socketPath, resolve))
    cleanups.push(async () => {
      server.closeAllConnections()
      await new Promise<void>(resolve => server.close(() => resolve()))
    })
    return { socketPath, asked }
  }

  async function shell(socketPath: string, instance: { id: string | undefined }, assetCache?: AssetCache) {
    const store = await credentials.openCredentialStore({
      directory: join(await directory(), 'd'),
      hostId: HOST_ID,
      safeStorage: fakeSafeStorage(),
    })
    return proxy.createShellProxy({
      hostId: HOST_ID,
      store,
      log: () => {},
      resolveSocket: async () => socketPath,
      hostInstance: () => instance.id,
      ...(assetCache ? { assetCache } : {}),
    })
  }
  const asset = 'latch://app/link/assets/index-AbCdEf12.js'

  it('answers an immutable hashed asset from main once the Host served it whole, per Host instance', async () => {
    const host = await assetHost()
    const instance: { id: string | undefined } = { id: randomUUID() }
    const handler = await shell(host.socketPath, instance)
    const first = await handler.handle(new Request(asset))
    const text = await first.text()
    expect(first.headers.get('cache-control')).toContain('immutable')
    const second = await handler.handle(new Request(asset))
    expect(await second.text()).toBe(text)
    expect(second.headers.get('content-type')).toBe('text/javascript')
    expect((await handler.handle(new Request(asset, { method: 'HEAD' }))).status).toBe(200)
    expect(host.asked).toEqual(['GET /link/assets/index-AbCdEf12.js'])
    // A restarted Host is a new instance: its assets are read from it again.
    instance.id = randomUUID()
    expect(await (await handler.handle(new Request(asset))).text()).toBe(text)
    expect(host.asked).toHaveLength(2)
    // While the instance is unknown (the Host is being verified again), nothing is answered from main's copy.
    instance.id = undefined
    await (await handler.handle(new Request(asset))).text()
    await (await handler.handle(new Request(asset))).text()
    expect(host.asked).toHaveLength(4)
  })

  it('keeps only immutable, hashed, whole 200 answers to plain requests', async () => {
    const control = { immutable: false }
    const host = await assetHost(control)
    const handler = await shell(host.socketPath, { id: randomUUID() })
    const twice = async (url: string, init?: RequestInit) => {
      for (let i = 0; i < 2; i++) await (await handler.handle(new Request(url, init))).text()
    }
    await twice(asset)
    control.immutable = true
    await twice('latch://app/link/assets/missing-AbCdEf12.js')
    await twice('latch://app/link/assets/index.js')
    await twice('latch://app/link/assets/index-AbCdEf12.js?v=1')
    await twice('latch://app/link/assets/other-AbCdEf12.js', { headers: { range: 'bytes=0-1' } })
    await twice('latch://app/link/index.html')
    expect(host.asked).toHaveLength(12)
    // Cancelled part way: nothing kept.
    const cancelled = await handler.handle(new Request('latch://app/link/assets/big-AbCdEf12.js'))
    await cancelled.body?.cancel()
    await twice('latch://app/link/assets/big-AbCdEf12.js')
    expect(host.asked.filter(line => line.includes('big-'))).toHaveLength(2)
  })

  it('bounds main’s copy by bytes, dropping the least recently used first', () => {
    const cache = proxy.createAssetCache({ maxBytes: 10, maxEntryBytes: 6 })
    const entry = (size: number) => ({ status: 200, headers: [] as Array<[string, string]>, bytes: Buffer.alloc(size) })
    cache.put('i', '/a', entry(4))
    cache.put('i', '/b', entry(4))
    expect(cache.get('i', '/a')).toBeDefined()
    cache.put('i', '/c', entry(4))
    expect(cache.get('i', '/b')).toBeUndefined()
    expect(cache.get('i', '/a')).toBeDefined()
    cache.put('i', '/big', entry(7))
    expect(cache.get('i', '/big')).toBeUndefined()
    expect(cache.stats()).toEqual({ entries: 2, bytes: 8 })
    expect(cache.get('j', '/a')).toBeUndefined()
    expect(cache.stats()).toEqual({ entries: 0, bytes: 0 })
  })

  it('honors Accept-Encoding and If-None-Match 304 on cached immutable assets', async () => {
    const socketPath = join(await directory(), 'host.sock')
    const asked: string[] = []
    const server = createServer((req, res) => {
      asked.push(`${req.method} ${req.url} ${req.headers['accept-encoding'] ?? ''}`)
      const accept = String(req.headers['accept-encoding'] ?? '')
      const useBr = accept.includes('br')
      res.writeHead(200, {
        'content-type': 'text/javascript',
        'cache-control': 'public, max-age=31536000, immutable',
        etag: '"bundle-v1"',
        ...(useBr ? { 'content-encoding': 'br', vary: 'accept-encoding' } : {}),
      })
      res.end(useBr ? 'br-bytes' : 'raw-bytes')
    })
    await new Promise<void>(resolve => server.listen(socketPath, resolve))
    cleanups.push(async () => {
      server.closeAllConnections()
      await new Promise<void>(resolve => server.close(() => resolve()))
    })
    const handler = await shell(socketPath, { id: randomUUID() })
    const first = await handler.handle(new Request(asset, { headers: { 'accept-encoding': 'br, gzip' } }))
    expect(await first.text()).toBe('br-bytes')
    expect(asked).toHaveLength(1)

    // Compatible encoding hits cache; matching ETag returns 304 with no upstream round-trip.
    const cached = await handler.handle(new Request(asset, { headers: { 'accept-encoding': 'br' } }))
    expect(await cached.text()).toBe('br-bytes')
    const notModified = await handler.handle(new Request(asset, { headers: { 'accept-encoding': 'br', 'if-none-match': '"bundle-v1"' } }))
    expect(notModified.status).toBe(304)
    expect(asked).toHaveLength(1)

    // Request without br does not receive br-compressed bytes from cache.
    const plain = await handler.handle(new Request(asset))
    expect(await plain.text()).toBe('raw-bytes')
    expect(asked).toHaveLength(2)
  })
})

/**
 * Passes host.sock traffic through unchanged, except that while `dropRenewAnswer` is set the answer to a renewal is
 * thrown away after the Host has sent it, as when the connection breaks at the wrong moment.
 */
async function renewalRelay(target: string) {
  const runtime = join(await directory(), 'run')
  await mkdir(runtime, { mode: 0o700 })
  const socketPath = join(runtime, 'relay.sock')
  const control = { dropRenewAnswer: false }
  const server = createServer((req, res) => {
    const upstream = httpRequest({ socketPath: target, method: req.method, path: req.url, headers: req.headers }, answer => {
      if (control.dropRenewAnswer && req.url === '/link/api/credentials/renew') {
        answer.resume()
        res.socket?.destroy()
        return
      }
      res.writeHead(answer.statusCode ?? 502, answer.headers)
      answer.pipe(res)
    })
    upstream.on('error', () => res.socket?.destroy())
    req.pipe(upstream)
  })
  await new Promise<void>(resolve => server.listen(socketPath, resolve))
  cleanups.push(async () => {
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
  })
  return { socketPath, control }
}

async function enrolledShell(tls = false) {
  const testHost = await startTestHost({ tls })
  cleanups.push(() => testHost.close())
  const { host } = testHost
  const store = await credentials.openCredentialStore({
    directory: join(await directory(), 'latch-devices'),
    hostId: host.hostId,
    safeStorage: fakeSafeStorage(),
  })
  const handler = proxy.createShellProxy({ hostId: host.hostId, store, log: () => {}, resolveSocket: async () => host.socketPath })
  const request = (path: string, init: RequestInit = {}) => handler.handle(new Request(`latch://app${path}`, init))
  const created = await request('/link/api/enrollments', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: '桌面端' }),
  })
  const { enrollment } = (await created.json()) as { enrollment: { id: string } }
  await vi.waitFor(async () => {
    const status = await request(`/link/api/enrollments/${enrollment.id}`)
    expect(((await status.json()) as { enrollment: { status: string } }).enrollment.status).toBe('approved')
  })
  expect((await request(`/link/api/enrollments/${enrollment.id}/complete`, { method: 'POST', body: '{}' })).status).toBe(200)
  return { testHost, host, store, handler, request }
}

describe('desktop shell against the Host', () => {
  it('answers the attention snapshot of an unchanged Host without a body, and in full once a session changes', async () => {
    const { host, handler } = await enrolledShell()
    const answers: Array<{ status: number; bytes: number }> = []
    const read = createAttentionReader(async (headers: Record<string, string>) => {
      const response = await handler.handle(new Request('latch://app/link/api/snapshot?part=attention', { headers }), { shell: true })
      const text = await response.text()
      answers.push({ status: response.status, bytes: text.length })
      return { status: response.status, headers: response.headers, json: text ? JSON.parse(text) : undefined }
    })
    const first = await read()
    expect(first.instanceId).toBe(host.instanceId)
    expect(await read()).toBe(first)
    expect(answers).toEqual([
      { status: 200, bytes: answers[0]!.bytes },
      { status: 304, bytes: 0 },
    ])
    const { sessionId } = await host.bridge.createTask({ prompt: 'hello', mode: 'chat', requestId: randomUUID() })
    const changed = await read()
    expect(answers.at(-1)!.status).toBe(200)
    expect(changed.tasks.map((task: { id: string }) => task.id)).toContain(sessionId)
  })

  it('keeps the negotiated stream through a slow desktop read of a large baseline and the next update', async () => {
    const { host, request } = await enrolledShell()
    // Install before creation: its final broadcast can still be in flight when the first reader subscribes.
    const text = 'x'.repeat(4 * 1024 * 1024)
    const detail = host.bridge.detail.bind(host.bridge)
    const large = vi.spyOn(host.bridge, 'detail').mockImplementation(async id => ({
      ...(await detail(id)),
      messages: [{ id: 'large', role: 'assistant', text }],
    }))
    cleanups.push(async () => large.mockRestore())
    const { sessionId } = await host.bridge.createTask({ prompt: 'hello', mode: 'chat', requestId: randomUUID() })
    await expect.poll(async () => (await host.bridge.summary(sessionId)).status).toBe('idle')
    const response = await request(`/link/api/events?sessionId=${sessionId}&activity=1&history=tail&steps=1`, {
      headers: { accept: 'text/event-stream', 'x-latch-state': 'delta-v2' },
    })
    expect(response.status).toBe(200)
    const reader = response.body!.getReader()
    try {
      const decoder = new TextDecoder()
      let pending = ''
      let paced = 0
      let bytes = 0
      const readTask = async () => {
        for (;;) {
          const end = pending.indexOf('\n\n')
          if (end >= 0) {
            const frame = pending.slice(0, end)
            pending = pending.slice(end + 2)
            if (!frame.includes('event: task-')) continue
            return JSON.parse(frame.split('\ndata: ')[1]!) as TaskStateEvent | TaskMessagesEvent
          }
          const chunk = await reader.read()
          if (chunk.done) throw new Error('Desktop stream ended early')
          pending += decoder.decode(chunk.value, { stream: true })
          // Fill the proxy's 512 KiB queue, then drain it slowly enough to backpressure host.sock.
          bytes += chunk.value.byteLength
          if (bytes >= 64 * 1024 && paced < 5) {
            bytes = 0
            paced++
            await delay(160)
          }
        }
      }
      await host.bridge.updateMeta(sessionId, { title: 'Baseline' })
      const baseline = await readTask()
      if (baseline.type !== 'task-state' || baseline.stream?.protocol !== 'delta-v2') throw new Error('Missing desktop stream baseline')
      expect(baseline.detail.messages[0]?.text === text).toBe(true)
      expect(paced).toBe(5)
      await host.bridge.updateMeta(sessionId, { title: 'After drain' })
      let previous = baseline.stream
      for (;;) {
        const next = await readTask()
        if (next.type !== 'task-messages') throw new Error('Lost desktop stream baseline')
        expect(next.stream.subscriptionId).toBe(previous.subscriptionId)
        expect(next.baseSeq).toBe(previous.stateSeq)
        if (next.set.summary?.title === 'After drain') break
        previous = next.stream
      }
    } finally {
      await reader.cancel().catch(() => {})
    }
  })

  it('gets a one-time loopback invitation over host.sock that enrolls only a browser on loopback', async () => {
    const { testHost, host, store, handler } = await enrolledShell()
    const desktop = store.current()!

    const result = await handler.browserInvitation()
    if (!result.ok) throw new Error(result.error)
    expect(result.url).toMatch(new RegExp(`^${host.loopbackOrigin}/link/#pair=lpi1-[A-Z2-7]{26}$`))
    expect(host.security.audit.lastOf('pairing.invited')).toMatchObject({
      actor: { deviceId: desktop.deviceId, listener: 'unix' },
      detail: { scopes: ['view', 'run', 'approve:standard', 'approve:elevated'], listener: 'loopback-tcp' },
    })
    const invitation = new URL(result.url).hash.slice('#pair='.length)
    // Asking for more is refused without spending it: the enrollment page repeats the request without admin.
    await expect(testHost.enroll({ invitation, scopes: ['view', 'admin'] })).rejects.toThrow('scope-not-grantable')
    const browser = await testHost.enroll({ invitation, scopes: ['view', 'run'] })
    expect(browser.device).toMatchObject({ listener: 'loopback-tcp', pairedBy: { method: 'invitation', deviceId: desktop.deviceId } })
    expect(testHost.presence.requests.at(-1)!.preview.lines.at(-1)).toEqual({ label: '邀请来源', value: '桌面端' })
  })
})

describe("desktop shell's link for another computer against the Host", () => {
  it('gets a one-time link on the HTTPS entry over host.sock that enrolls a browser on that entry', async () => {
    const { testHost, host, store, handler, request } = await enrolledShell(true)
    const result = await handler.computerInvitation()
    if (!result.ok) throw new Error(result.error)
    expect(result.url).toMatch(new RegExp(`^${host.tlsOrigin}/link/#pair=lpi1-[A-Z2-7]{26}$`))
    expect(host.security.audit.lastOf('pairing.invited')).toMatchObject({
      actor: { deviceId: store.current()!.deviceId, listener: 'unix' },
      detail: { scopes: ['view', 'run', 'approve:standard', 'approve:elevated'], listener: 'lan-tls' },
    })
    const invitation = new URL(result.url).hash.slice('#pair='.length)
    const browser = await testHost.enroll({ listener: 'tls', invitation, scopes: ['view', 'run'] })
    expect(browser.device).toMatchObject({ listener: 'lan-tls' })
    // The page cannot ask for one itself.
    const own = await request('/link/api/pairings', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })
    expect(own.status).toBe(403)
  })

  it('refuses before making an invitation when the Host has no HTTPS entry', async () => {
    const { host, handler } = await enrolledShell(false)
    const before = host.security.audit.lastOf('pairing.invited')
    expect(await handler.computerInvitation()).toMatchObject({ ok: false, status: 409, error: 'tls-not-configured' })
    expect(host.security.audit.lastOf('pairing.invited')).toEqual(before)
  })
})

describe('desktop shell renewal against the Host', () => {
  it('survives a lost renewal answer: the stored credential keeps working and the next renewal takes over', async () => {
    let time = Date.now()
    const now = () => time
    const testHost = await startTestHost({ now })
    cleanups.push(() => testHost.close())
    const { host } = testHost
    const relay = await renewalRelay(host.socketPath)
    const devices = join(await directory(), 'latch-devices')
    const store = await credentials.openCredentialStore({ directory: devices, hostId: host.hostId, safeStorage: fakeSafeStorage() })
    const handler = proxy.createShellProxy({ hostId: host.hostId, store, now, log: () => {}, resolveSocket: async () => relay.socketPath })
    const request = (path: string, init: RequestInit = {}) => handler.handle(new Request(`latch://app${path}`, init))

    const created = await request('/link/api/enrollments', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: '桌面端' }),
    })
    expect(created.status).toBe(202)
    const { enrollment } = (await created.json()) as { enrollment: { id: string } }
    await vi.waitFor(async () => {
      const status = await request(`/link/api/enrollments/${enrollment.id}`)
      expect(((await status.json()) as { enrollment: { status: string } }).enrollment.status).toBe('approved')
    })
    expect((await request(`/link/api/enrollments/${enrollment.id}/complete`, { method: 'POST', body: '{}' })).status).toBe(200)
    const before = store.current()!
    const reopen = async () =>
      (await credentials.openCredentialStore({ directory: devices, hostId: host.hostId, safeStorage: fakeSafeStorage() })).current()

    // The renewal reaches the Host, which issues a new credential, but its answer is lost.
    time += 23 * HOUR
    relay.control.dropRenewAnswer = true
    expect(await handler.renew()).toBe(false)
    expect(host.security.audit.lastOf('device.credential.issued')?.target).toBe(before.deviceId)
    expect(store.current()).toEqual(before)
    expect(await reopen()).toEqual(before)

    // Long after a replaced credential would have run out of grace, the stored one still works.
    time += 5 * 60_000
    expect((await request('/link/api/snapshot')).status).toBe(200)
    expect(host.security.devices.get(before.deviceId)?.status).toBe('active')

    relay.control.dropRenewAnswer = false
    time = handler.state().retryAt
    expect(await handler.renew()).toBe(true)
    const renewed = store.current()!
    expect(renewed.credential).not.toBe(before.credential)
    // The shell used the new credential once, so it is current on the Host now.
    expect(host.security.audit.lastOf('device.credential.rotated')?.target).toBe(before.deviceId)
    expect(await reopen()).toEqual(renewed)

    time += 5 * 60_000
    expect((await request('/link/api/snapshot')).status).toBe(200)
    expect(host.security.devices.get(before.deviceId)?.status).toBe('active')
    expect(host.security.audit.lastOf('device.revoked')).toBeUndefined()
  })
})

/** A minimal Host on a unix socket that answers host-info like the real one. */
async function hostInfoServer(info: { pid: number; hostId: string; instanceId: string }, extra: Record<string, unknown> = {}) {
  const root = await directory()
  const runtime = join(root, 'latch-run')
  await mkdir(runtime, { mode: 0o700 })
  const socketPath = join(runtime, 'host.sock')
  const server = createServer((req, res) => {
    if (req.url !== '/link/api/host-info') {
      res.writeHead(404)
      res.end()
      return
    }
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(
      JSON.stringify({
        product: 'Latch',
        version: '0.1.0',
        ...info,
        startedAt: new Date().toISOString(),
        loopbackOrigin: 'http://h.localhost:1',
        tlsOrigin: null,
        devMode: true,
        presence: { status: 'unavailable' },
        activeSessions: 0,
        ...extra,
      }),
    )
  })
  await new Promise<void>(resolve => server.listen(socketPath, resolve))
  cleanups.push(async () => {
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
  })
  const state = {
    version: 2,
    pid: info.pid,
    hostId: info.hostId,
    instanceId: info.instanceId,
    socketPath,
    loopbackOrigin: 'http://h.localhost:1',
    tlsOrigin: null,
    startedAt: new Date().toISOString(),
    dataDir: root,
  }
  return { root, runtime, socketPath, state }
}

describe('desktop Host verification (CommonJS)', () => {
  it('parses host.json v2 strictly', async () => {
    const { state, root } = await hostInfoServer({ pid: process.pid, hostId: HOST_ID, instanceId: randomUUID() })
    expect(hostModule.parseHostState(state)).toEqual(state)
    expect(hostModule.parseHostState({ ...state, extra: 1 })).toBeUndefined()
    expect(hostModule.parseHostState({ ...state, version: 1 })).toBeUndefined()
    expect(hostModule.parseHostState({ ...state, hostId: 'ABC' })).toBeUndefined()
    expect(hostModule.parseHostState({ ...state, instanceId: 'x' })).toBeUndefined()
    expect(hostModule.parseHostState({ ...state, socketPath: 'relative.sock' })).toBeUndefined()
    expect(hostModule.parseHostState({ ...state, loopbackOrigin: 'nope' })).toBeUndefined()
    const path = join(root, 'host.json')
    await writeFile(path, JSON.stringify(state))
    expect(await hostModule.readHostStateFile(path)).toEqual(state)
    await writeFile(path, '{')
    expect(await hostModule.readHostStateFile(path)).toBeUndefined()
    expect(await hostModule.readHostStateFile(join(root, 'missing.json'))).toBeUndefined()
  })

  it('accepts only a live Host whose socket, directory and identity match', async () => {
    const instanceId = randomUUID()
    const { state, runtime } = await hostInfoServer({ pid: process.pid, hostId: HOST_ID, instanceId })
    const ok = await hostModule.inspectHostState(state)
    expect(ok).toMatchObject({ ok: true, info: { pid: process.pid, hostId: HOST_ID, instanceId } })
    expect(await hostModule.inspectHostState({ ...state, instanceId: randomUUID() })).toMatchObject({ ok: false })
    expect(await hostModule.inspectHostState({ ...state, hostId: 'a'.repeat(52) })).toMatchObject({ ok: false })
    const exited = spawnSync(process.execPath, ['-e', ''])
    expect(await hostModule.inspectHostState({ ...state, pid: exited.pid })).toMatchObject({ ok: false, reason: 'Host 进程已退出' })
    await chmod(runtime, 0o755)
    expect(await hostModule.inspectHostState(state)).toMatchObject({ ok: false, reason: '运行目录权限不是 0700' })
    await chmod(runtime, 0o700)
    expect(await hostModule.inspectHostState({ ...state, socketPath: join(runtime, 'other.sock') })).toMatchObject({ ok: false })
  })

  it('reads the running and waiting counts from host-info, and refuses a malformed one as host-state.ts does', async () => {
    const instanceId = randomUUID()
    const counted = await hostInfoServer(
      { pid: process.pid, hostId: HOST_ID, instanceId },
      { activeSessions: 3, activity: { running: 1, waiting: 2 } },
    )
    expect(await hostModule.inspectHostState(counted.state)).toMatchObject({ ok: true, info: { activity: { running: 1, waiting: 2 } } })
    const background = { running: 0, waiting: 0, backgroundTasks: 1, backgroundCommands: 2 }
    const busy = await hostInfoServer({ pid: process.pid, hostId: HOST_ID, instanceId }, { activity: background })
    expect(await hostModule.inspectHostState(busy.state)).toMatchObject({ ok: true, info: { activity: background } })
    for (const activity of [
      { running: 'many' },
      { running: -1, waiting: 0 },
      { running: 0, waiting: -2 },
      [0, 0],
      { ...background, backgroundTasks: '1' },
      { ...background, backgroundTasks: -1 },
      { ...background, backgroundCommands: null },
      { ...background, backgroundCommands: 1.5 },
    ]) {
      const malformed = await hostInfoServer({ pid: process.pid, hostId: HOST_ID, instanceId }, { activity })
      expect(await hostModule.inspectHostState(malformed.state), JSON.stringify(activity)).toMatchObject({
        ok: false,
        reason: '无法通过 host.sock 读取 Host 信息',
      })
    }
  })

  it('retries GET once on a reused keep-alive Unix socket ECONNRESET, but never blindly retries POST', async () => {
    const dir = await directory()
    const socketPath = join(dir, 'ka.sock')
    let connections = 0
    let resets = 0
    let postAttempts = 0
    const counts = new WeakMap<import('node:net').Socket, number>()
    const server = createServer((req, res) => {
      const n = (counts.get(req.socket) ?? 0) + 1
      counts.set(req.socket, n)
      if (req.url === '/mutate') postAttempts++
      // Drop the second request on any reused keep-alive connection, and drop /mutate mid-request, to trigger ECONNRESET.
      if (n === 2 || req.url === '/mutate') {
        resets++
        req.socket.destroy()
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ method: req.method, path: req.url, connection: connections }))
    })
    server.on('connection', () => {
      connections++
    })
    await new Promise<void>(resolve => server.listen(socketPath, resolve))
    cleanups.push(async () => {
      hostModule.resetSocketPool()
      server.closeAllConnections()
      await new Promise<void>(resolve => server.close(() => resolve()))
    })
    // Warm up pooled connection #1, then send GET which hits the reused-socket ECONNRESET and transparently retries on #2.
    const first = await hostModule.socketRequest(socketPath, { method: 'GET', path: '/first' })
    expect(JSON.parse((await hostModule.readBody(first.response, 4096)).toString('utf8'))).toEqual({
      method: 'GET',
      path: '/first',
      connection: 1,
    })
    const second = await hostModule.socketRequest(socketPath, { method: 'GET', path: '/second' })
    expect(JSON.parse((await hostModule.readBody(second.response, 4096)).toString('utf8'))).toEqual({
      method: 'GET',
      path: '/second',
      connection: 2,
    })
    expect(resets).toBe(1)
    expect(connections).toBe(2)

    // Connection #2 is now warm in the keep-alive pool (its next request would hit n === 2 and reset).
    // Non-idempotent POST bypasses the pool so a stale pooled socket never causes an unretryable ECONNRESET.
    const post = await hostModule.socketRequest(socketPath, { method: 'POST', path: '/mutate-fresh', body: Buffer.from('{}') })
    expect(JSON.parse((await hostModule.readBody(post.response, 4096)).toString('utf8'))).toEqual({
      method: 'POST',
      path: '/mutate-fresh',
      connection: 3,
    })
    expect(resets).toBe(1)
    // If a POST's own socket drops mid-request, socketRequest must reject and never blindly replay the mutation.
    await expect(hostModule.socketRequest(socketPath, { method: 'POST', path: '/mutate', body: Buffer.from('{}') })).rejects.toMatchObject({
      code: expect.stringMatching(/^ECONNRESET|EPIPE$/u),
    })
    expect(resets).toBe(2)
    expect(postAttempts).toBe(1)
    expect(connections).toBe(4)
  })

  it('re-resolves once when a Host restarts on a new socket path, and does not invalidate on caller abort', async () => {
    const store = await credentials.openCredentialStore({
      directory: join(await directory(), 'd'),
      hostId: HOST_ID,
      safeStorage: fakeSafeStorage(),
    })
    const stale = join(await directory(), 'stale.sock')
    const fresh = join(await directory(), 'fresh.sock')
    let abortedOnServer = false
    let holdNext = false
    let holdResponse!: () => void
    const server = createServer((req, res) => {
      if (holdNext) {
        holdNext = false
        req.once('close', () => {
          abortedOnServer = true
        })
        void new Promise<void>(resolve => {
          holdResponse = resolve
        }).then(() => {
          if (!res.destroyed) {
            res.writeHead(200, { 'content-type': 'application/json' })
            res.end(JSON.stringify({ ok: true }))
          }
        })
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ hostId: HOST_ID, ok: true }))
    })
    await new Promise<void>(resolve => server.listen(fresh, resolve))
    cleanups.push(async () => {
      holdResponse?.()
      hostModule.resetSocketPool()
      server.closeAllConnections()
      await new Promise<void>(resolve => server.close(() => resolve()))
    })
    let current = stale
    let invalidated = 0
    const logs: string[] = []
    const handler = proxy.createShellProxy({
      hostId: HOST_ID,
      store,
      log: text => logs.push(text),
      resolveSocket: async () => current,
      invalidateSocket: () => {
        invalidated++
        current = fresh
      },
    })
    // First request hits stale ENOENT socket -> invalidates once, resolves new socket path, and succeeds without 502.
    const ok = await handler.handle(new Request('latch://app/link/api/enrollment-info'))
    expect(ok.status).toBe(200)
    expect(invalidated).toBe(1)

    // Caller aborting an in-flight forwarded request must propagate to host.sock without invalidating or logging an outage.
    holdNext = true
    const abort = new AbortController()
    const slow = handler.handle(new Request('latch://app/link/api/enrollment-info', { signal: abort.signal }))
    await vi.waitFor(() => expect(holdResponse).toBeTypeOf('function'))
    abort.abort()
    const aborted = await slow
    expect(aborted.status).toBe(499)
    await vi.waitFor(() => expect(abortedOnServer).toBe(true))
    expect(invalidated).toBe(1)
    expect(logs).toEqual([])
  })

  it('retries same-path restarts via socketGeneration, ignores stale invalidations, and keeps socket on ETIMEDOUT', async () => {
    const store = await credentials.openCredentialStore({
      directory: join(await directory(), 'd'),
      hostId: HOST_ID,
      safeStorage: fakeSafeStorage(),
    })
    const samePath = join(await directory(), 'host.sock')
    let server: ReturnType<typeof createServer> | undefined
    const startFresh = async () => {
      server = createServer((_req, res) => {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ hostId: HOST_ID, ok: true }))
      })
      await new Promise<void>(resolve => server!.listen(samePath, resolve))
    }
    cleanups.push(async () => {
      hostModule.resetSocketPool()
      if (server) {
        server.closeAllConnections()
        await new Promise<void>(resolve => server!.close(() => resolve()))
      }
    })
    let gen = 1
    const invalidatedGens: Array<number | undefined> = []
    // First attempt hits ENOENT on samePath (gen 1); invalidateSocket bumps gen to 2 and resolveSocket starts listening
    // on the exact same path -> upstream() retries once and succeeds without surfacing 502.
    const resolveWithStart = proxy.createShellProxy({
      hostId: HOST_ID,
      store,
      socketGeneration: () => gen,
      resolveSocket: async () => {
        if (gen === 2 && !server) await startFresh()
        return samePath
      },
      invalidateSocket: expectedGen => {
        invalidatedGens.push(expectedGen)
        if (expectedGen !== undefined && expectedGen !== gen) return
        gen++
      },
    })
    const ok = await resolveWithStart.handle(new Request('latch://app/link/api/enrollment-info'))
    expect(ok.status).toBe(200)
    expect(invalidatedGens).toEqual([1])
    expect(gen).toBe(2)

    // Simulate a slow handler timing out via shellRequest with a tiny timeout: ETIMEDOUT must NOT invalidate the socket.
    const slowPath = join(await directory(), 'slow.sock')
    let releaseSlow!: () => void
    const slowServer = createServer((_req, res) => {
      void new Promise<void>(resolve => {
        releaseSlow = resolve
      }).then(() => {
        if (!res.destroyed) {
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end('{}')
        }
      })
    })
    await new Promise<void>(resolve => slowServer.listen(slowPath, resolve))
    cleanups.push(async () => {
      releaseSlow?.()
      slowServer.closeAllConnections()
      await new Promise<void>(resolve => slowServer.close(() => resolve()))
    })
    let slowInvalidated = 0
    const slowStore = await credentials.openCredentialStore({
      directory: join(await directory(), 'slow-cred'),
      hostId: HOST_ID,
      safeStorage: fakeSafeStorage(),
    })
    await slowStore.commit({
      key: credentials.generateDeviceKey(),
      deviceId: 'dev_aaaaaaaaaaaaaaaaaaaaaa',
      credential: newCredential('dev_aaaaaaaaaaaaaaaaaaaaaa'),
    })
    const slowProxy = proxy.createShellProxy({
      hostId: HOST_ID,
      store: slowStore,
      resolveSocket: async () => slowPath,
      invalidateSocket: () => {
        slowInvalidated++
      },
    })
    const timedOut = await slowProxy.shellRequest('GET', '/link/api/host-info', undefined, { timeoutMs: 80 })
    expect(timedOut.status).toBe(499)
    expect(slowInvalidated).toBe(0)
  })

  it('parses and sanitizes unified single-shell cross-host proxy requests and isolated remote frames', async () => {
    const remoteId = 'b'.repeat(52)
    expect(proxy.parseHostProxyPath(`latch://app/link/hosts/${remoteId}/api/snapshot?part=full`)).toEqual({
      hostId: remoteId,
      apiPath: 'api/snapshot',
      search: '?part=full',
      download: false,
    })
    // Rejects non-API paths, invalid host IDs, and remote origins
    expect(proxy.parseHostProxyPath(`latch://app/link/hosts/${remoteId}/index.html`)).toBeUndefined()
    expect(proxy.parseHostProxyPath('latch://app/link/hosts/short/api/snapshot')).toBeUndefined()
    expect(proxy.parseHostProxyPath(`latch://h-${remoteId}/link/hosts/${remoteId}/api/snapshot`)).toBeUndefined()

    // Strips Set-Cookie and neutralizes HTML/SVG responses from remote Hosts
    const withCookie = proxy.sanitizeCrossHostResponse(
      new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'content-type': 'application/json', 'set-cookie': '__Host-latch_12345678=secret; HttpOnly' },
      }),
    )
    expect(withCookie.headers.get('set-cookie')).toBeNull()
    expect(withCookie.headers.get('x-content-type-options')).toBe('nosniff')
    expect(await withCookie.json()).toEqual({ ok: true })

    const svgDownload = proxy.sanitizeCrossHostResponse(
      new Response('<svg onload="alert(1)"/>', { status: 200, headers: { 'content-type': 'image/svg+xml' } }),
    )
    expect(svgDownload.headers.get('content-type')).toBe('application/octet-stream')
    expect(svgDownload.headers.get('content-disposition')).toBe('attachment')

    const htmlError = proxy.sanitizeCrossHostResponse(
      new Response('<html>oops</html>', { status: 502, headers: { 'content-type': 'text/html; charset=utf-8' } }),
    )
    expect(htmlError.status).toBe(502)
    expect(htmlError.headers.get('content-type')).toContain('application/json')

    // Renderer request gate allows `/link/hosts/<id>/api/*` ONLY from top-level `latch://app/` and remote frames ONLY as subFrame
    expect(
      proxy.isAllowedRendererDetails(
        {
          url: `latch://app/link/hosts/${remoteId}/api/snapshot`,
          resourceType: 'xhr',
          frame: { parent: null, url: 'latch://app/link/' },
        },
        { packaged: true, home: 'app' },
      ),
    ).toBe(true)
    expect(
      proxy.isAllowedRendererDetails(
        {
          url: `latch://app/link/hosts/${remoteId}/api/snapshot`,
          resourceType: 'xhr',
          frame: { parent: {}, url: `latch-frame://h-${remoteId}/html.html` },
        },
        { packaged: true, home: 'app' },
      ),
    ).toBe(false)
    expect(
      proxy.isAllowedRendererDetails(
        { url: `latch-frame://h-${remoteId}/app/runtime.html`, resourceType: 'subFrame' },
        { packaged: true, home: 'app' },
      ),
    ).toBe(true)
    expect(
      proxy.isAllowedRendererDetails(
        { url: `latch-frame://h-${remoteId}/html-script.html`, resourceType: 'subFrame' },
        { packaged: true, home: 'app' },
      ),
    ).toBe(false)
  })

  it("never lets another computer's bytes load as code or as a page in the unified shell", async () => {
    const remoteId = 'b'.repeat(52)
    const top = { parent: null, url: 'latch://app/link/' }
    const allowed = (url: string, resourceType: string, home = 'app') =>
      proxy.isAllowedRendererDetails({ url, resourceType, frame: top }, { packaged: true, home })
    const api = `latch://app/link/hosts/${remoteId}/api`
    // Data, pictures and media drawn in place; nothing the page would run, style itself with, or navigate to.
    for (const type of ['xhr', 'image', 'media']) expect(allowed(`${api}/tasks`, type)).toBe(true)
    for (const type of ['script', 'stylesheet', 'font', 'object', 'mainFrame', 'webSocket', 'ping', 'cspReport', 'other'])
      expect(allowed(`${api}/ui-modules/x/${'a'.repeat(64)}.mjs`, type)).toBe(false)
    // The address a module specifier with `..` segments resolves to is still this route, and still refused as a script.
    const traversed = new URL(`/link/api/ui-modules/p/../../../hosts/${remoteId}/api/x.mjs`, 'latch://app/link/').href
    expect(traversed).toBe(`${api}/x.mjs`)
    expect(allowed(traversed, 'script')).toBe(false)
    // Only this Mac's own shell reaches other computers; another computer's window never does.
    expect(
      proxy.isAllowedRendererDetails(
        {
          url: `latch://h-${remoteId}/link/hosts/${remoteId}/api/tasks`,
          resourceType: 'xhr',
          frame: { parent: null, url: `latch://h-${remoteId}/link/` },
        },
        { packaged: true, home: `h-${remoteId}` },
      ),
    ).toBe(false)
    expect(allowed(`latch://app/link/hosts/${remoteId}/index.html`, 'xhr')).toBe(false)

    // A file saved to disk: only the two file routes carry the mark, and the mark never reaches the other computer.
    const handle = 'A'.repeat(22)
    expect(proxy.parseHostProxyPath(`${api}/attachments/${handle}/content?latch-download=1`)).toEqual({
      hostId: remoteId,
      apiPath: `api/attachments/${handle}/content`,
      search: '',
      download: true,
    })
    expect(proxy.parseHostProxyPath(`${api}/files/${handle}?v=abc&latch-download=1`)).toMatchObject({ search: '?v=abc', download: true })
    expect(proxy.parseHostProxyPath(`${api}/tasks?latch-download=1`)).toMatchObject({ search: '', download: false })
    expect(proxy.parseHostProxyPath(`${api}/files/${handle}?latch-download=1&latch-download=1`)).toMatchObject({ download: false })
    expect(allowed(`${api}/attachments/${handle}/content?latch-download=1`, 'mainFrame')).toBe(true)
    expect(allowed(`${api}/tasks?latch-download=1`, 'mainFrame')).toBe(false)

    // Types the local origin would interpret reach the page as plain bytes.
    for (const type of [
      'text/html',
      'application/xhtml+xml',
      'image/svg+xml',
      'text/xml',
      'application/xml',
      'application/rss+xml',
      'text/javascript',
      'application/javascript',
      'application/wasm',
      'text/css',
      'application/pdf',
      'text/x-unknown',
    ]) {
      const inert = proxy.sanitizeCrossHostResponse(
        new Response('x', { status: 200, headers: { 'content-type': `${type}; charset=utf-8` } }),
      )
      expect(inert.headers.get('content-type'), type).toBe('application/octet-stream')
      expect(inert.headers.get('x-content-type-options')).toBe('nosniff')
    }
    for (const type of [
      'application/json',
      'text/event-stream',
      'application/octet-stream',
      'text/plain',
      'image/png',
      'video/mp4',
      'audio/mpeg',
    ]) {
      const kept = proxy.sanitizeCrossHostResponse(new Response('x', { status: 200, headers: { 'content-type': type } }))
      expect(kept.headers.get('content-type'), type).toBe(type)
    }
    // A type that only starts like an allowed one is not allowed.
    expect(
      proxy.sanitizeCrossHostResponse(new Response('x', { headers: { 'content-type': 'image/pngx' } })).headers.get('content-type'),
    ).toBe('application/octet-stream')

    // A saved file is an attachment of plain bytes whatever the other computer says it is; a refusal changes nothing.
    const saved = proxy.sanitizeCrossHostResponse(
      new Response('<script>1</script>', {
        status: 200,
        headers: { 'content-type': 'text/html', 'content-disposition': 'inline', 'content-security-policy': "default-src 'none'" },
      }),
      { download: true },
    )
    expect(saved.headers.get('content-type')).toBe('application/octet-stream')
    expect(saved.headers.get('content-disposition')).toBe('attachment')
    const named = proxy.sanitizeCrossHostResponse(
      new Response('x', { status: 200, headers: { 'content-type': 'image/png', 'content-disposition': 'attachment; filename="a.png"' } }),
      { download: true },
    )
    expect(named.headers.get('content-disposition')).toBe('attachment; filename="a.png"')
    const refusedSave = proxy.sanitizeCrossHostResponse(
      new Response('{"error":{"code":"not-found"}}', { status: 404, headers: { 'content-type': 'application/json' } }),
      { download: true },
    )
    expect(refusedSave.status).toBe(204)
    expect(await refusedSave.text()).toBe('')
  })

  it("lets no answer of another computer steer the page's request or its storage", async () => {
    // Electron follows a redirect: a 307 would carry the request and its body to this Mac's own API, with its credential.
    for (const status of [301, 302, 303, 307, 308]) {
      const redirect = () => new Response(null, { status, headers: { location: 'latch://app/link/api/tasks', 'x-latch-audit': 'ok' } })
      const refused = proxy.sanitizeCrossHostResponse(redirect())
      expect(refused.status, String(status)).toBe(502)
      expect(refused.headers.get('location')).toBeNull()
      expect(((await refused.json()) as { error: string }).error).toBe('host-unavailable')
      expect(proxy.sanitizeCrossHostResponse(redirect(), { download: true }).status, String(status)).toBe(204)
    }
    // What describes the bytes, and Latch's own marks, arrive; what tells a browser to act does not.
    const unchanged = proxy.sanitizeCrossHostResponse(
      new Response(null, {
        status: 304,
        headers: { etag: '"4"', 'x-latch-instance': 'i', 'x-latch-revision': '7', location: '/link/api/tasks' },
      }),
    )
    expect(unchanged.status).toBe(304)
    expect(Object.fromEntries(unchanged.headers)).toEqual({
      etag: '"4"',
      'x-content-type-options': 'nosniff',
      'x-latch-instance': 'i',
      'x-latch-revision': '7',
    })
    const media = proxy.sanitizeCrossHostResponse(
      new Response('x', {
        status: 206,
        headers: {
          'content-type': 'video/mp4',
          'content-range': 'bytes 0-0/9',
          'accept-ranges': 'bytes',
          'cache-control': 'no-store',
          'clear-site-data': '"*"',
          link: '</link/api/x>; rel=preload',
          location: '/link/api/tasks',
          refresh: '0; url=/link/api/tasks',
          'reporting-endpoints': 'a="https://example.test/"',
          'service-worker-allowed': '/',
        },
      }),
    )
    expect([...media.headers.keys()]).toEqual(['accept-ranges', 'cache-control', 'content-range', 'content-type', 'x-content-type-options'])
  })
})
