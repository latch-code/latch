// The broker between the browser tools (the built-in harness's, and external harnesses' through the tool gateway) and the desktop app's preview tabs. The desktop app's main
// process registers as the one provider over host.sock and keeps a stream open; each call goes down that stream and
// comes back as a result main posts. Nothing queues: with no provider a call fails at once, and the Host never starts the
// desktop app. A call is audited before it is sent, and a stop is confirmed only once main says the call settled. The
// tab table main reports lives in memory only: the phone reads it, the risk classifier reads where each tab is.
import { randomBytes, randomUUID } from 'node:crypto'
import { isIP } from 'node:net'
import type { ServerResponse } from 'node:http'
import { z } from 'zod'
import { AppError } from '@latch-code/sdk'
import { sha256Hex } from '@latch-code/core/node-kit'

export const BROWSER_TOOLS = [
  'browser_batch',
  'browser_tabs',
  'browser_open',
  'browser_navigate',
  'browser_read',
  'browser_find',
  'browser_screenshot',
  'browser_scroll',
  'browser_viewport',
  'browser_console',
  'browser_network',
  'browser_wait',
  'browser_click',
  'browser_key',
  'browser_select',
  'browser_type',
  'browser_close',
] as const
export type BrowserTool = (typeof BROWSER_TOOLS)[number]

const reference = z.string().regex(/^e[0-9]{1,6}$/u)
const batch = z.strictObject({
  tabId: z.string().regex(/^brw_[A-Za-z0-9_-]{22}$/u),
  steps: z
    .array(
      z.discriminatedUnion('action', [
        z.strictObject({ action: z.literal('click'), ref: reference, double: z.boolean().optional(), hover: z.boolean().optional() }),
        z.strictObject({
          action: z.literal('type'),
          ref: reference,
          text: z.string().max(10000),
          clear: z.boolean().optional(),
          submit: z.boolean().optional(),
        }),
        z.strictObject({ action: z.literal('select'), ref: reference, value: z.string().max(500) }),
        z.strictObject({
          action: z.literal('key'),
          key: z.enum([
            'Enter',
            'Tab',
            'Escape',
            'Backspace',
            'Delete',
            'Space',
            'ArrowLeft',
            'ArrowRight',
            'ArrowUp',
            'ArrowDown',
            'Home',
            'End',
            'PageUp',
            'PageDown',
          ]),
        }),
        z.strictObject({
          action: z.literal('scroll'),
          direction: z.enum(['left', 'right', 'up', 'down']),
          amount: z.number().int().min(1).max(10000).optional(),
        }),
      ]),
    )
    .min(1)
    .max(10),
})
/** What only looks: no approval on this Mac's own addresses. */
export const BROWSER_READS: ReadonlySet<BrowserTool> = new Set([
  'browser_tabs',
  'browser_read',
  'browser_find',
  'browser_screenshot',
  'browser_scroll',
  'browser_viewport',
  'browser_console',
  'browser_network',
  'browser_wait',
])
/** Tools that work on a tab anywhere: listing and closing. Every other tool needs the tab on this Mac's own addresses. */
const ANYWHERE: ReadonlySet<BrowserTool> = new Set(['browser_tabs', 'browser_close'])
export const isBrowserTool = (name: string): name is BrowserTool => (BROWSER_TOOLS as readonly string[]).includes(name)

/** Where an address is: this Mac (`loopback`), the local network (`private`), the internet, or nowhere yet (`none`). */
export type OriginClass = 'loopback' | 'private' | 'internet' | 'none'

function v4(host: string): number[] | undefined {
  if (isIP(host) !== 4) return undefined
  return host.split('.').map(Number)
}

/** The eight groups of an IPv6 address (no dotted tail: URL writes one as hex), or undefined. */
function v6(text: string): number[] | undefined {
  const address = text.toLowerCase()
  if (isIP(address) !== 6 || address.includes('.')) return undefined
  const [head = '', tail = ''] = address.split('::')
  const left = head ? head.split(':') : []
  const right = address.includes('::') && tail ? tail.split(':') : []
  const missing = 8 - left.length - right.length
  const groups = [...left, ...Array.from({ length: address.includes('::') ? missing : 0 }, () => '0'), ...right]
  return groups.length === 8 ? groups.map(group => Number.parseInt(group, 16)) : undefined
}

/**
 * This Mac as the Agent may use it, the same set main uses (`agentLocalHost` in browser.cjs): localhost, `*.localhost`,
 * 127/8, ::1 and IPv4-mapped 127/8. Not 0.0.0.0 or ::, which name no one address.
 */
export function isLoopbackName(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/\.$/u, '')
  if (host === 'localhost' || host.endsWith('.localhost')) return true
  const bytes = v4(host)
  if (bytes) return bytes[0] === 127
  const groups = host.startsWith('[') && host.endsWith(']') ? v6(host.slice(1, -1)) : undefined
  if (!groups) return false
  if (groups.slice(0, 7).every(group => group === 0) && groups[7] === 1) return true
  return groups.slice(0, 5).every(group => group === 0) && groups[5] === 0xffff && (groups[6] ?? 0) >> 8 === 127
}

function privateV4(a: number, b: number): boolean {
  return (
    a === 0
    || a === 10
    || a === 127
    || (a === 100 && b >= 64 && b <= 127)
    || (a === 169 && b === 254)
    || (a === 172 && b >= 16 && b <= 31)
    || (a === 192 && b === 168)
    || (a === 198 && (b === 18 || b === 19))
    || a >= 224
  )
}

/** Match the desktop's address classes, including IPv4-compatible, mapped and NAT64 literals. */
function isPrivateName(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/\.$/u, '')
  const bytes = v4(host)
  if (bytes) return privateV4(bytes[0] ?? 0, bytes[1] ?? 0)
  if (host.startsWith('[')) {
    const groups = v6(host.slice(1, -1))
    if (!groups) return true
    const first = groups[0] ?? 0
    if ((first & 0xfe00) === 0xfc00 || (first & 0xffc0) === 0xfe80 || (first & 0xff00) === 0xff00) return true
    const embedded =
      (groups.slice(0, 5).every(value => value === 0) && (groups[5] === 0 || groups[5] === 0xffff))
      || (first === 0x64 && groups[1] === 0xff9b && groups.slice(2, 6).every(value => value === 0))
    const high = groups[6] ?? 0
    return embedded && privateV4(high >> 8, high & 0xff)
  }
  return /\.(?:local|lan|internal|home\.arpa)$/u.test(host) || !host.includes('.')
}

/** The class of an address; anything but an http(s) address is `none` (a blank tab). */
export function originClass(raw: string | undefined): OriginClass {
  if (!raw) return 'none'
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    return 'none'
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return 'none'
  if (isLoopbackName(url.hostname)) return 'loopback'
  return isPrivateName(url.hostname) ? 'private' : 'internet'
}

const originOf = (raw: string | undefined): string | undefined => {
  try {
    const url = new URL(raw ?? '')
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.origin : undefined
  } catch {
    return undefined
  }
}

/** Normalizes a typed or tool URL argument (`5173`, `localhost:5173`, `https://example.com/path`) to an http(s) href. */
export function normalizeBrowserTargetUrl(raw: string | undefined): string | undefined {
  if (typeof raw !== 'string') return undefined
  const value = raw.trim()
  if (!value || value.length > 2048 || /[\s\u0000-\u001f\u007f]/u.test(value)) return undefined
  if (/^\d{1,5}$/u.test(value)) {
    const port = Number(value)
    return port >= 1 && port <= 65_535 ? `http://localhost:${port}/` : undefined
  }
  let candidate = value
  if (!/^[a-z][a-z0-9+.-]*:\/\//iu.test(value)) {
    try {
      const hostname = new URL(`http://${value}`).hostname
      const local = isLoopbackName(hostname) || isPrivateName(hostname)
      candidate = `${local ? 'http' : 'https'}://${value}`
    } catch {
      return undefined
    }
  }
  try {
    const url = new URL(candidate)
    if ((url.protocol !== 'http:' && url.protocol !== 'https:') || url.username || url.password || !url.hostname) return undefined
    return url.href.length <= 2048 ? url.href : undefined
  } catch {
    return undefined
  }
}

/** Canonical `http(s)://host[:port]` when `raw` names a public internet origin (never loopback or private LAN). */
export function canonicalInternetOrigin(raw: string | undefined): string | undefined {
  const normalized = normalizeBrowserTargetUrl(raw)
  if (!normalized || originClass(normalized) !== 'internet') return undefined
  return originOf(normalized)
}

/** A tab as main reports it: never the query of its address. */
export interface BrowserTab {
  tabId: string
  sessionId: string
  title: string
  /** Origin and path. */
  url: string
  loading: boolean
  /** An Agent action runs in it (`agent`), or the person took it over (`person`). */
  control: 'agent' | 'person' | null
  opener: 'agent' | 'person'
}

/** What a call's result carries back from main. */
export interface ProviderResult {
  callId: string
  ok: boolean
  /** Whether the action reached the page: false for a refusal before anything happened. */
  dispatched: boolean
  text?: string
  error?: string
  /** The tab the call worked on, as it is after the call. */
  tab?: { tabId: string; url: string; title: string }
  /** Element references the call handed out, and whether each names a field whose value is never read. */
  refs?: Record<string, boolean>
  /** A picture follows (`PUT …/results/:callId/image`), which main sends before this result. */
  image?: boolean
}

export type BrokerOutcome =
  | { ok: true; text: string; image?: Buffer; dispatched: boolean }
  | { ok: false; error: string; dispatched: boolean; detail?: string; failedStep?: number }

export interface BrowserCallInput {
  sessionId: string
  projectId: string
  tool: BrowserTool
  args: Record<string, unknown>
  risk: 'R0' | 'R1' | 'R2'
  /** The Host checked unattended policy and marked outsideContent for this particular call. */
  readsInternet?: boolean
  /** A one-time capture must still be on the origin recorded for the approval, including after a takeover. */
  approvedOrigin?: string
  /** The runtime's ID of the tool call, as the session and `approval.decided` record it. */
  toolCallId?: string
  /** The approval the person gave this call, when it asked. */
  approvalId?: string
  signal: AbortSignal
  /** Marks time spent waiting for the person (a takeover) as waiting. */
  waitForUser?: () => () => void
  /** The call came from an external harness's `latch-browser` server through the tool gateway. */
  via?: 'mcp'
}

export interface BrowserAuditInput {
  sessionId: string
  callId: string
  tool: BrowserTool
  tabId?: string
  origin: OriginClass
  originHash?: string
  risk: 'R0' | 'R1' | 'R2'
  toolCallId?: string
  approvalId?: string
  via?: 'mcp'
}

export interface BrowserBrokerOptions {
  /** Appends `browser.call` before a call is sent; a rejection keeps the call from going out. */
  auditCall: (input: BrowserAuditInput) => Promise<void>
  /** `browser.provider.registered` and `browser.provider.ended`; best effort. */
  auditProvider?: (event: 'registered' | 'ended', deviceId: string) => void
  now?: () => number
  /** How long a takeover holds a call, how long main has to settle a cancel, and the deadlines; tests shorten them. */
  takeoverMs?: number
  settleMs?: number
  deadlineMs?: number
  longDeadlineMs?: number
  heartbeatMs?: number
}

const TAKEOVER_MS = 10 * 60_000
const SETTLE_MS = 5_000
const DEADLINE_MS = 15_000
const LONG_DEADLINE_MS = 30_000
const HEARTBEAT_MS = 15_000
const IMAGE_LIMIT = 5 * 1024 * 1024
const TAB_LIMIT = 64
const REF_LIMIT = 2_000
const ORIGIN_GRANT_LIMIT = 32
const SESSION_ORIGIN_LIMIT = 256
/** Calls that may take long: loading a page and waiting for something on it. */
const LONG: ReadonlySet<BrowserTool> = new Set(['browser_open', 'browser_navigate', 'browser_wait'])

interface Pending {
  callId: string
  sessionId: string
  tool: BrowserTool
  resolve: (result: ProviderResult | 'gone') => void
  image?: Buffer
}

interface Provider {
  id: string
  deviceId: string
  stream?: ServerResponse
  heartbeat?: ReturnType<typeof setInterval>
}

/** A failure the broker answers with, before or without main. */
const refused = (error: string, dispatched = false, detail?: string): BrokerOutcome => ({
  ok: false,
  error,
  dispatched,
  ...(detail ? { detail } : {}),
})

export class BrowserBroker {
  private provider: Provider | undefined
  private readonly tabs = new Map<string, BrowserTab>()
  /** Per tab: the element references main handed out, and whether each names a field whose value is never read. */
  private readonly refs = new Map<string, Map<string, boolean>>()
  /** Per session: public internet origins (`https://example.com`) the person allowed the Agent to read and act on. */
  private readonly allowedOrigins = new Map<string, Set<string>>()
  private readonly pending = new Map<string, Pending>()
  /** Sessions with a call out: one at a time each. */
  private readonly busy = new Set<string>()
  /** Who waits for the tab table to change (a takeover ending). */
  private readonly watchers = new Set<() => void>()
  private readonly now: () => number
  private readonly takeoverMs: number
  private readonly settleMs: number
  private readonly deadlineMs: number
  private readonly longDeadlineMs: number
  private readonly heartbeatMs: number

  constructor(private readonly options: BrowserBrokerOptions) {
    this.now = options.now ?? Date.now
    this.takeoverMs = options.takeoverMs ?? TAKEOVER_MS
    this.settleMs = options.settleMs ?? SETTLE_MS
    this.deadlineMs = options.deadlineMs ?? DEADLINE_MS
    this.longDeadlineMs = options.longDeadlineMs ?? LONG_DEADLINE_MS
    this.heartbeatMs = options.heartbeatMs ?? HEARTBEAT_MS
  }

  /** Whether a provider is registered with an open stream. */
  available(): boolean {
    return this.provider?.stream !== undefined
  }

  /**
   * A new provider for `deviceId`; the one before it, if any, ends with its stream and its calls. Returns the provider's
   * ID, which main names on every later request.
   */
  register(deviceId: string): string {
    this.end('replaced')
    const id = `bpv_${randomBytes(16).toString('base64url')}`
    this.provider = { id, deviceId }
    this.options.auditProvider?.('registered', deviceId)
    return id
  }

  /** The provider `providerId` of `deviceId`, if it is the current one. */
  private current(deviceId: string, providerId: unknown): Provider | undefined {
    const provider = this.provider
    return provider && provider.id === providerId && provider.deviceId === deviceId ? provider : undefined
  }

  provides(deviceId: string, providerId: string): boolean {
    return !!this.current(deviceId, providerId)?.stream
  }

  /** Opens the provider's stream; false when `providerId` is not the current provider of this device. */
  openStream(deviceId: string, providerId: unknown, res: ServerResponse): boolean {
    const provider = this.current(deviceId, providerId)
    if (!provider || provider.stream) return false
    res.on('error', () => {
      if (this.provider === provider) this.end('closed')
    })
    res.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-store, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    })
    provider.stream = res
    if (!this.writeRaw(res, ': open\n\n')) {
      this.end('closed')
      return true
    }
    for (const [sessionId, origins] of this.allowedOrigins) {
      if (origins.size > 0) this.send('session-origins', { sessionId, origins: [...origins] })
    }
    provider.heartbeat = setInterval(() => {
      if (!this.writeRaw(res, ': heartbeat\n\n') && this.provider === provider) this.end('closed')
    }, this.heartbeatMs)
    provider.heartbeat.unref?.()
    res.once('close', () => {
      if (this.provider === provider) this.end('closed')
    })
    return true
  }

  /** Ends the provider: its stream closes, its calls fail, its tabs are forgotten. */
  end(_why: 'replaced' | 'closed' | 'stopping'): void {
    const provider = this.provider
    if (!provider) return
    this.provider = undefined
    if (provider.heartbeat) clearInterval(provider.heartbeat)
    if (provider.stream && !provider.stream.destroyed && !provider.stream.writableEnded) {
      try {
        provider.stream.end(frame('ended', {}))
      } catch {
        provider.stream.destroy()
      }
    }
    for (const pending of this.pending.values()) pending.resolve('gone')
    this.pending.clear()
    this.tabs.clear()
    this.refs.clear()
    this.wake()
    this.options.auditProvider?.('ended', provider.deviceId)
  }

  private writeRaw(stream: ServerResponse, payload: string): boolean {
    if (stream.destroyed || stream.writableEnded || stream.writableLength > 524_288) {
      if (!stream.destroyed) stream.destroy()
      return false
    }
    try {
      stream.write(payload)
      return true
    } catch {
      if (!stream.destroyed) stream.destroy()
      return false
    }
  }

  private send(event: string, data: unknown): boolean {
    const stream = this.provider?.stream
    if (!stream) return false
    if (!this.writeRaw(stream, frame(event, data))) {
      this.end('closed')
      return false
    }
    return true
  }

  /** The tab table main reported, whole. */
  reportTabs(deviceId: string, providerId: unknown, tabs: BrowserTab[]): boolean {
    if (!this.current(deviceId, providerId)) return false
    const known = new Set<string>()
    for (const tab of tabs.slice(0, TAB_LIMIT)) {
      known.add(tab.tabId)
      this.tabs.set(tab.tabId, tab)
    }
    for (const tabId of [...this.tabs.keys()])
      if (!known.has(tabId)) {
        this.tabs.delete(tabId)
        this.refs.delete(tabId)
      }
    this.wake()
    return true
  }

  /** A call's picture, which main sends before the call's result. */
  putImage(deviceId: string, callId: string, data: Buffer): boolean {
    const pending = this.pending.get(callId)
    if (!pending || !this.provider || this.provider.deviceId !== deviceId) return false
    if (data.length > IMAGE_LIMIT || !isPng(data)) return false
    pending.image = data
    return true
  }

  /** A call's result. False when nothing waits for it (late, or from another provider). */
  settle(deviceId: string, result: ProviderResult): boolean {
    const pending = this.pending.get(result.callId)
    if (!pending || !this.provider || this.provider.deviceId !== deviceId) return false
    this.pending.delete(result.callId)
    pending.resolve(result)
    return true
  }

  /** The session's tabs, for the phone's read-only list. */
  tabsOf(sessionId: string): BrowserTab[] {
    return [...this.tabs.values()].filter(tab => tab.sessionId === sessionId)
  }

  tabOrigin(sessionId: string, tabId: unknown): string | undefined {
    const tab = typeof tabId === 'string' ? this.tabs.get(tabId) : undefined
    return tab?.sessionId === sessionId ? originOf(tab.url) : undefined
  }

  /** Where a tab of the session is, and who opened it; undefined when the session has no such tab. */
  tabFacts(sessionId: string, tabId: unknown): { origin: OriginClass; opener: 'agent' | 'person' } | undefined {
    const tab = typeof tabId === 'string' ? this.tabs.get(tabId) : undefined
    return tab && tab.sessionId === sessionId ? { origin: originClass(tab.url), opener: tab.opener } : undefined
  }

  /** Whether a reference of the tab names a field whose value is never read; undefined when it was never handed out. */
  refSensitive(sessionId: string, tabId: unknown, ref: unknown): boolean | undefined {
    if (typeof tabId !== 'string' || typeof ref !== 'string' || this.tabs.get(tabId)?.sessionId !== sessionId) return undefined
    return this.refs.get(tabId)?.get(ref)
  }

  /** Public internet origins currently granted to `sessionId`. */
  originsOf(sessionId: string): string[] {
    return [...(this.allowedOrigins.get(sessionId) ?? [])]
  }

  /** True when `rawUrl` is on a public internet origin granted to `sessionId`. */
  isOriginAllowed(sessionId: string, rawUrl: string | undefined): boolean {
    const origin = canonicalInternetOrigin(rawUrl)
    return origin !== undefined && (this.allowedOrigins.get(sessionId)?.has(origin) ?? false)
  }

  /** Grants or revokes a public internet origin for `sessionId` in memory, notifies main, and wakes waiting calls. */
  setOriginAllowed(sessionId: string, rawOrigin: string, allowed: boolean): string {
    const origin = canonicalInternetOrigin(rawOrigin)
    if (!origin) throw new AppError(400, 'invalid-origin', '只支持对公开的 http(s) 外部站点变更浏览器访问授权。')
    if (allowed) {
      let set = this.allowedOrigins.get(sessionId)
      if (!set) {
        if (this.allowedOrigins.size >= SESSION_ORIGIN_LIMIT) {
          const oldest = this.allowedOrigins.keys().next().value
          if (oldest !== undefined) this.forgetSession(oldest)
        }
        set = new Set()
        this.allowedOrigins.set(sessionId, set)
      }
      if (!set.has(origin) && set.size >= ORIGIN_GRANT_LIMIT) {
        const oldest = set.values().next().value
        if (oldest !== undefined) set.delete(oldest)
      }
      set.add(origin)
    } else {
      const set = this.allowedOrigins.get(sessionId)
      if (set) {
        set.delete(origin)
        if (set.size === 0) this.allowedOrigins.delete(sessionId)
      }
    }
    this.send('session-origins', { sessionId, origins: this.originsOf(sessionId) })
    this.wake()
    return origin
  }

  /** Drops any external origin grants held for a deleted session. */
  forgetSession(sessionId: string): void {
    if (!this.allowedOrigins.delete(sessionId)) return
    this.send('session-origins', { sessionId, origins: [] })
    this.wake()
  }

  /**
   * Inspects a browser call before running: returns `'private'` when it targets a private LAN address (never allowed),
   * or the ungranted public internet origins that need the person's approval first.
   */
  ungrantedInternetOrigins(
    sessionId: string,
    tool: BrowserTool,
    args: Record<string, unknown>,
  ): { kind: 'ok'; origins: string[]; readsInternet: boolean } | { kind: 'private' } {
    if (ANYWHERE.has(tool)) {
      const readsInternet = tool === 'browser_tabs' && this.tabsOf(sessionId).some(tab => this.isOriginAllowed(sessionId, tab.url))
      return { kind: 'ok', origins: [], readsInternet }
    }
    const needed = new Set<string>()
    // A history navigation has no explicit URL. The desktop checks the actual entry against the grants.
    let readsInternet =
      tool === 'browser_navigate' && (args.action === 'back' || args.action === 'forward') && !!this.allowedOrigins.get(sessionId)?.size
    const tabId = typeof args.tabId === 'string' ? args.tabId : undefined
    const tab = tabId ? this.tabs.get(tabId) : undefined
    if (tab && tab.sessionId === sessionId) {
      const cls = originClass(tab.url)
      if (cls === 'private') return { kind: 'private' }
      if (cls === 'internet') {
        readsInternet = true
        const origin = originOf(tab.url)
        if (origin && !this.isOriginAllowed(sessionId, origin)) needed.add(origin)
      }
    }
    if (typeof args.url === 'string') {
      const normalized = normalizeBrowserTargetUrl(args.url)
      if (normalized) {
        const cls = originClass(normalized)
        if (cls === 'private') return { kind: 'private' }
        if (cls === 'internet') {
          readsInternet = true
          const origin = originOf(normalized)
          if (origin && !this.isOriginAllowed(sessionId, origin)) needed.add(origin)
        }
      }
    }
    return { kind: 'ok', origins: [...needed], readsInternet }
  }

  /** Wait until `predicate` holds, the signal aborts, or `ms` elapse. */
  async waitUntil(predicate: () => boolean, signal: AbortSignal, ms: number): Promise<boolean> {
    const deadline = this.now() + ms
    while (!predicate()) {
      if (signal.aborted) return false
      const left = deadline - this.now()
      if (left <= 0) return false
      await this.changed(signal, left)
    }
    return true
  }

  /** The session ended (archived or deleted): main closes its tabs and forgets its origin grants. */
  sessionEnded(sessionId: string): void {
    this.allowedOrigins.delete(sessionId)
    this.send('session-origins', { sessionId, origins: [] })
    this.send('session-ended', { sessionId })
  }

  /** A turn of the session ended: main ends any takeover of its tabs. */
  turnEnded(sessionId: string): void {
    this.send('turn-ended', { sessionId })
  }

  private wake(): void {
    for (const watcher of [...this.watchers]) watcher()
  }

  /** Resolves when the tab table changes, the signal aborts or `ms` pass. */
  private changed(signal: AbortSignal, ms: number): Promise<void> {
    return new Promise(done => {
      const finish = () => {
        clearTimeout(timer)
        signal.removeEventListener('abort', finish)
        this.watchers.delete(finish)
        done()
      }
      const timer = setTimeout(finish, ms)
      signal.addEventListener('abort', finish, { once: true })
      this.watchers.add(finish)
    })
  }

  /**
   * Holds a call while the person has the tab, up to the takeover limit. False when the limit passed with the person
   * still holding it; the signal's abort ends the wait too (the caller sees the signal).
   */
  private async takenOver(input: BrowserCallInput, tabId: string | undefined, deadline: number): Promise<boolean> {
    if (!tabId || this.tabs.get(tabId)?.control !== 'person') return true
    const close = input.waitForUser?.()
    try {
      while (this.tabs.get(tabId)?.control === 'person') {
        if (input.signal.aborted) return true
        const left = deadline - this.now()
        if (left <= 0) return false
        await this.changed(input.signal, left)
      }
      return true
    } finally {
      close?.()
    }
  }

  /**
   * One call of the built-in harness's browser tools. Refused here, without main, when there is no provider, when the
   * tab is not the session's or not on this Mac. Otherwise audited, then sent;
   * a person's takeover holds it for up to ten minutes. A stop sends `cancel` and waits for main to report the call
   * settled; a call main does not settle in time, or a provider that goes away, leaves its result unknown when it may
   * have acted.
   */
  async call(input: BrowserCallInput): Promise<BrokerOutcome> {
    const { sessionId, tool, args } = input
    if (!this.available()) return refused('browser-unavailable')
    if (this.busy.has(sessionId)) return refused('busy')
    const tabId = typeof args.tabId === 'string' ? args.tabId : undefined
    if (tool !== 'browser_tabs' && tool !== 'browser_open') {
      if (!tabId || this.tabs.get(tabId)?.sessionId !== sessionId) return refused('not-found')
    }
    const tab = tabId ? this.tabs.get(tabId) : undefined
    const target = typeof args.url === 'string' ? args.url : undefined
    if (!ANYWHERE.has(tool)) {
      const here = tab ? originClass(tab.url) : 'none'
      const tabAllowed = here === 'loopback' || here === 'none' || (here === 'internet' && this.isOriginAllowed(sessionId, tab?.url))
      if (!tabAllowed) return refused('not-local')
      if (target !== undefined) {
        const normalized = normalizeBrowserTargetUrl(target)
        if (!normalized) return refused('invalid-url')
        const targetClass = originClass(normalized)
        if (targetClass !== 'loopback' && !(targetClass === 'internet' && this.isOriginAllowed(sessionId, normalized)))
          return refused('not-local')
      }
    }
    this.busy.add(sessionId)
    try {
      if (tool === 'browser_batch') return await this.runBatch(input)
      const takeoverDeadline = this.now() + this.takeoverMs
      for (;;) {
        if (!(await this.takenOver(input, tabId, takeoverDeadline))) return refused('taken-over')
        input.signal.throwIfAborted()
        const outcome = await this.dispatch(input, tabId)
        // The person took the tab between the table and main: wait for them again, within the same ten minutes.
        if (!outcome.ok && outcome.error === 'taken-over' && !outcome.dispatched && this.now() < takeoverDeadline) {
          const current = tabId ? this.tabs.get(tabId) : undefined
          if (current && current.control !== 'person') this.tabs.set(tabId!, { ...current, control: 'person' })
          continue
        }
        return outcome
      }
    } finally {
      this.busy.delete(sessionId)
    }
  }

  /** One session lock, one origin and an audited dispatch for every concrete action. Never replay a partial batch. */
  private async runBatch(input: BrowserCallInput): Promise<BrokerOutcome> {
    const parsed = batch.safeParse(input.args)
    if (!parsed.success || input.risk !== 'R1') return refused('invalid')
    const { tabId, steps } = parsed.data
    const initial = this.tabs.get(tabId)
    const origin = originOf(initial?.url)
    const provider = this.provider
    if (!origin || !initial || initial.sessionId !== input.sessionId) return refused('not-found')
    // Refuse the entire plan before executing a prefix if it contains an unverified input field.
    const sensitive = steps.findIndex(step => step.action === 'type' && this.refSensitive(input.sessionId, tabId, step.ref) !== false)
    if (sensitive >= 0) return { ok: false, error: 'sensitive-field', dispatched: false, failedStep: sensitive + 1 }
    const lines: string[] = []
    const deadline = this.now() + this.longDeadlineMs
    for (const [index, { action, ...args }] of steps.entries()) {
      const failed = (error: string, dispatched = false): BrokerOutcome => ({
        ok: false,
        error,
        dispatched: dispatched || index > 0,
        failedStep: index + 1,
      })
      if (input.signal.aborted) return failed('cancelled')
      if (this.now() >= deadline) return failed('timeout')
      const current = this.tabs.get(tabId)
      if (!current || current.sessionId !== input.sessionId || provider !== this.provider) return failed('not-found')
      if (current.control === 'person') return failed('batch-interrupted')
      if (
        originOf(current.url) !== origin
        || (originClass(current.url) !== 'loopback' && !this.isOriginAllowed(input.sessionId, current.url))
      )
        return failed('origin-changed')
      const result = await this.dispatch(
        { ...input, tool: `browser_${action}`, args: { tabId, ...args }, risk: action === 'scroll' ? 'R0' : 'R1' },
        tabId,
      )
      if (!result.ok) return failed(result.error === 'taken-over' ? 'batch-interrupted' : result.error, result.dispatched)
      lines.push(`${index + 1}. ${result.text.slice(0, 1800)}`)
    }
    return { ok: true, dispatched: true, text: lines.join('\n') }
  }

  private async dispatch(input: BrowserCallInput, tabId: string | undefined): Promise<BrokerOutcome> {
    const { sessionId, tool, signal } = input
    if (!this.available()) return refused('browser-unavailable')
    const tab = tabId ? this.tabs.get(tabId) : undefined
    const provider = this.provider
    const targetUrl = typeof input.args.url === 'string' ? normalizeBrowserTargetUrl(input.args.url) : undefined
    const origin = originOf(tab?.url)
    if (input.approvedOrigin !== undefined && input.approvedOrigin !== origin) return refused('origin-changed')
    const auditOriginUrl = tab?.url || targetUrl
    const auditOrigin = originOf(auditOriginUrl)
    const callId = randomUUID()
    try {
      await this.options.auditCall({
        sessionId,
        callId,
        tool,
        ...(tabId ? { tabId } : {}),
        origin: originClass(auditOriginUrl),
        ...(auditOrigin ? { originHash: sha256Hex(auditOrigin) } : {}),
        risk: input.risk,
        ...(input.toolCallId ? { toolCallId: input.toolCallId } : {}),
        ...(input.approvalId ? { approvalId: input.approvalId } : {}),
        ...(input.via ? { via: input.via } : {}),
      })
    } catch {
      return refused('audit-failed')
    }
    signal.throwIfAborted()
    // A provider or grant may have disappeared while the audit write was pending.
    if (provider !== this.provider || !this.available()) return refused('browser-unavailable')
    if (tabId) {
      const current = this.tabs.get(tabId)
      if (!current || current.sessionId !== sessionId) return refused('not-found')
      if (!ANYWHERE.has(tool) && originOf(current.url) !== origin) return refused('origin-changed')
      if (current.control === 'person') return refused('taken-over')
    }
    const gate = this.ungrantedInternetOrigins(sessionId, tool, input.args)
    if (gate.kind === 'private' || gate.origins.length || (gate.readsInternet && input.readsInternet === false)) return refused('not-local')
    let settle!: (result: ProviderResult | 'gone') => void
    const answered = new Promise<ProviderResult | 'gone'>(resolve => {
      settle = resolve
    })
    const pending: Pending = { callId, sessionId, tool, resolve: settle }
    this.pending.set(callId, pending)
    const ms = LONG.has(tool) ? this.longDeadlineMs : this.deadlineMs
    const sent = this.send('call', {
      callId,
      sessionId,
      projectId: input.projectId,
      tool,
      args: input.args,
      // Where the tab was when the call was classified: main refuses it if the tab has gone elsewhere since.
      origin: origin ?? null,
      readsInternet: gate.readsInternet && input.readsInternet === true,
      risk: input.risk,
      deadline: ms,
    })
    if (!sent) {
      this.pending.delete(callId)
      return refused('browser-unavailable')
    }
    const stop = new AbortController()
    const onAbort = () => stop.abort()
    signal.addEventListener('abort', onAbort, { once: true })
    const timer = setTimeout(() => stop.abort(), ms)
    let result: ProviderResult | 'gone' | 'stopped'
    try {
      result = await Promise.race([
        answered,
        new Promise<'stopped'>(done => {
          if (stop.signal.aborted) done('stopped')
          else stop.signal.addEventListener('abort', () => done('stopped'), { once: true })
        }),
      ])
      if (result === 'stopped') {
        // Main stops waiting or loading and reports whether the action reached the page; until then nothing is settled.
        this.send('cancel', { callId })
        const late = await Promise.race([answered, delay(this.settleMs).then(() => 'late' as const)])
        this.pending.delete(callId)
        const reason = signal.aborted ? 'cancelled' : 'timeout'
        if (late === 'late' || late === 'gone')
          return refused(BROWSER_READS.has(tool) ? reason : 'result-unknown', !BROWSER_READS.has(tool))
        this.learn(late)
        return late.ok ? outcomeOf(late, pending) : refused(reason, late.dispatched)
      }
    } finally {
      clearTimeout(timer)
      signal.removeEventListener('abort', onAbort)
    }
    if (result === 'gone') return BROWSER_READS.has(tool) ? refused('browser-unavailable') : refused('result-unknown', true)
    this.learn(result)
    return outcomeOf(result, pending)
  }

  /** What a result tells the table: where the tab is now, and the references it handed out. */
  private learn(result: ProviderResult): void {
    const tab = result.tab ? this.tabs.get(result.tab.tabId) : undefined
    if (tab && result.tab) this.tabs.set(tab.tabId, { ...tab, url: result.tab.url, title: result.tab.title })
    if (result.tab && result.refs) {
      const known = this.refs.get(result.tab.tabId) ?? new Map<string, boolean>()
      for (const [ref, sensitive] of Object.entries(result.refs)) {
        if (known.size >= REF_LIMIT) known.delete(known.keys().next().value!)
        known.set(ref, sensitive === true)
      }
      this.refs.set(result.tab.tabId, known)
    }
  }
}

function outcomeOf(result: ProviderResult, pending: Pending): BrokerOutcome {
  if (!result.ok) return refused(result.error ?? 'failed', result.dispatched)
  return {
    ok: true,
    text: result.text ?? '',
    dispatched: result.dispatched,
    ...(result.image && pending.image ? { image: pending.image } : {}),
  }
}

function frame(event: string, data: unknown): string {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`
}

function delay(ms: number): Promise<void> {
  return new Promise(done => setTimeout(done, ms))
}

function isPng(data: Buffer): boolean {
  return data.length > 24 && data.readUInt32BE(0) === 0x89504e47 && data.toString('latin1', 12, 16) === 'IHDR'
}
