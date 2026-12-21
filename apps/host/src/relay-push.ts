import { createHash, createHmac, X509Certificate } from 'node:crypto'
import { request as httpRequest } from 'node:http'
import { isIP, type LookupFunction } from 'node:net'
import { checkServerIdentity, connect as tlsConnect, type ConnectionOptions, type TLSSocket } from 'node:tls'
import { bridgeDeliver, type AppleSend, type BridgePost } from './apple-push.ts'

/** Domain label of the push-bridge bearer; the same string is in apps/relay `config.ts` and apps/relay-edge `push.ts`. */
const BRIDGE_BEARER_LABEL = 'latch-relay-push-bridge-v1'

/**
 * The `/v1/push` bearer of a relay: HMAC-SHA256 of a fixed label under its registration token, lowercase hex. The
 * registration token itself never leaves the Host: on a relay reached without a pinned key the bearer is protected by
 * WebPKI alone, and a bearer someone captured can only ask the bridge to push, not register routes.
 */
export function relayPushBearer(token: Uint8Array): string {
  return createHmac('sha256', Buffer.from(token)).update(BRIDGE_BEARER_LABEL).digest('hex')
}

/** One of the person's own relays that may carry pushes: usable, with a registration key. */
export interface RelayPushTarget {
  relayId: string
  /** `profileFingerprint`: a changed profile is a new target and is probed again. */
  fingerprint: string
  /** The node's origins, primary first. */
  urls: readonly string[]
  /** Self-hosted nodes: the pinned SHA-256 of the TLS key. Edge nodes have none and use WebPKI. */
  spki?: Uint8Array
  /** The 32-byte registration token. */
  token: Uint8Array
}
type Lease = { address: string; addresses?: readonly string[]; permitted(): boolean }
export interface RelayPushOptions {
  targets(): RelayPushTarget[]
  /** The relay controller's own outbound policy for a relay origin. */
  resolve(url: URL): Promise<Lease>
  /** Extra trust anchors for edge nodes (tests only), as the relay controller takes them. */
  ca?: string | Buffer
  /** Readiness changed: the Host refreshes its view. */
  changed?(): void
  now?(): number
  /** Replaces the network POST (tests). */
  post?(target: RelayPushTarget, url: URL, body: string, signal: AbortSignal): Promise<{ status: number; json?: unknown }>
  probeIntervalMs?: number
}
type Memo = { state: 'bridge' | 'absent' | 'unreachable'; at: number }
const STALE_MS: Record<Memo['state'], number> = {
  bridge: 6 * 60 * 60_000,
  absent: 60 * 60_000,
  unreachable: 2 * 60_000,
}
const REQUEST_TIMEOUT_MS = 8_000
const MAX_REPLY_BYTES = 4096

/**
 * POST `/v1/push` to a relay over a TLS socket opened and checked before any byte is written: the relay controller's
 * egress lease decides the address, a self-hosted node must present its pinned key (and the name it is reached by), an
 * edge node must pass WebPKI. The bearer is derived from the registration token and exists only in the request header.
 */
export async function postRelayPush(
  options: { resolve: RelayPushOptions['resolve']; ca?: string | Buffer },
  target: Pick<RelayPushTarget, 'spki' | 'token'>,
  url: URL,
  body: string,
  signal: AbortSignal,
): Promise<{ status: number; json?: unknown }> {
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) throw new Error('Relay push target invalid')
  signal.throwIfAborted()
  const lease = await options.resolve(url)
  signal.throwIfAborted()
  if (!lease.permitted()) throw new Error('Relay egress unavailable')
  const addresses = lease.addresses?.length ? lease.addresses : [lease.address]
  const hostname = url.hostname.replace(/^\[|\]$/gu, '')
  const port = Number(url.port || 443)
  const lookup: LookupFunction = (_name, lookupOptions, callback) => {
    if (typeof lookupOptions === 'object' && lookupOptions.all)
      callback(
        null,
        addresses.map(address => ({ address, family: isIP(address) })),
      )
    else callback(null, addresses[0]!, isIP(addresses[0]!))
  }
  const tlsOptions: ConnectionOptions & { autoSelectFamily: boolean } = {
    host: hostname,
    port,
    lookup,
    autoSelectFamily: true,
    ...(isIP(hostname) ? {} : { servername: hostname }),
    minVersion: 'TLSv1.3',
    maxVersion: 'TLSv1.3',
    ALPNProtocols: ['http/1.1'],
    // A pinned node is checked below, before any byte is written; an edge node must pass the platform trust store.
    rejectUnauthorized: !target.spki,
    ...(!target.spki && options.ca ? { ca: options.ca } : {}),
  }
  const socket: TLSSocket = tlsConnect(tlsOptions)
  const abort = () => socket.destroy(new Error('Relay push cancelled'))
  signal.addEventListener('abort', abort, { once: true })
  try {
    await new Promise<void>((resolve, reject) => {
      socket.once('secureConnect', resolve)
      socket.once('error', reject)
    })
    const peer = socket.getPeerCertificate(true)
    const connected = socket.remoteAddress?.replace(/^::ffff:/iu, '').toLowerCase()
    if (!lease.permitted() || !connected || !addresses.some(address => address.toLowerCase() === connected))
      throw new Error('Relay egress unavailable')
    if (target.spki) {
      if (!peer?.raw?.length || peer.raw.length > 16_384) throw new Error('Relay certificate identity mismatch')
      const cert = new X509Certificate(peer.raw)
      const spki = createHash('sha256')
        .update(cert.publicKey.export({ type: 'spki', format: 'der' }))
        .digest()
      if (!spki.equals(Buffer.from(target.spki))) throw new Error('Relay certificate identity mismatch')
      if (checkServerIdentity(hostname, peer)) throw new Error('Relay certificate identity mismatch')
      const now = Date.now()
      if (now < Date.parse(cert.validFrom) || now > Date.parse(cert.validTo)) throw new Error('Relay certificate expired')
    } else if (!socket.authorized) throw new Error('Relay certificate identity mismatch')
    return await new Promise<{ status: number; json?: unknown }>((resolve, reject) => {
      const request = httpRequest(
        {
          createConnection: () => socket,
          method: 'POST',
          path: '/v1/push',
          headers: {
            host: url.host,
            authorization: `Bearer ${relayPushBearer(target.token)}`,
            'content-type': 'application/json',
            'content-length': String(Buffer.byteLength(body)),
            connection: 'close',
          },
        },
        response => {
          const status = response.statusCode ?? 0
          const chunks: Buffer[] = []
          let size = 0
          response.on('data', (chunk: Buffer) => {
            if (size + chunk.length <= MAX_REPLY_BYTES) chunks.push(chunk)
            size += chunk.length
          })
          response.once('end', () => {
            let json: unknown
            if (status === 200 && size <= MAX_REPLY_BYTES) {
              try {
                json = JSON.parse(Buffer.concat(chunks).toString('utf8'))
              } catch {
                json = undefined
              }
            }
            resolve({ status, ...(json !== undefined ? { json } : {}) })
          })
          response.once('error', () => reject(new Error('Relay push reply failed')))
        },
      )
      // Fixed wording: a transport error must never carry a header back into a log or a reply.
      request.once('error', () => reject(new Error('Relay push failed')))
      request.end(body)
    })
  } finally {
    signal.removeEventListener('abort', abort)
    socket.destroy()
  }
}

/**
 * Lock-screen push through the bridge of one of the person's own relays, when the Mac holds no Apple key. Each relay is
 * probed with an empty request: a bridge checks the bearer first and answers 400 to the empty body, a relay without one
 * (or with a separate bridge token) answers 404. Answers are remembered per relay and probed again when they age or the
 * relay list changes; a relay that answers 404 to a real push is passed over for the next.
 */
export class RelayPushBridges {
  private readonly memo = new Map<string, Memo>()
  private readonly timer: ReturnType<typeof setInterval>
  private readonly first: ReturnType<typeof setTimeout>
  private probing?: Promise<void>
  private listKey = ''
  private wasReady = false
  private closed = false
  readonly send: AppleSend
  constructor(private readonly options: RelayPushOptions) {
    const interval = options.probeIntervalMs ?? 15_000
    this.timer = setInterval(() => void this.tick(), interval)
    this.timer.unref()
    this.first = setTimeout(() => void this.tick(), Math.min(interval, 1_000))
    this.first.unref()
    const send: AppleSend = async (message, signal) => {
      if (signal.aborted || this.closed) return 'retry'
      for (const target of this.bridged()) {
        for (const origin of target.urls) {
          const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS)
          const post: BridgePost = (body, current) =>
            this.post(target, new URL('/v1/push', origin), body, AbortSignal.any([current, timeout]))
          let outcome: Awaited<ReturnType<typeof bridgeDeliver>>
          try {
            outcome = await bridgeDeliver(post, message, undefined, signal)
          } catch {
            if (signal.aborted) return 'retry'
            continue
          }
          if (outcome === 'absent') {
            this.remember(target, 'absent')
            break
          }
          return outcome
        }
      }
      return 'retry'
    }
    send.mode = 'relay-bridge'
    send.close = () => this.close()
    this.send = send
  }
  private now(): number {
    return this.options.now?.() ?? Date.now()
  }
  private post(target: RelayPushTarget, url: URL, body: string, signal: AbortSignal) {
    return this.options.post
      ? this.options.post(target, url, body, signal)
      : postRelayPush({ resolve: this.options.resolve, ...(this.options.ca ? { ca: this.options.ca } : {}) }, target, url, body, signal)
  }
  private targets(): RelayPushTarget[] {
    if (this.closed) return []
    const targets = this.options.targets()
    // Order follows the control connections; only a different set of relays is a new list.
    const key = targets
      .map(target => target.fingerprint)
      .toSorted()
      .join(',')
    if (key !== this.listKey) {
      this.listKey = key
      // A changed relay list is a reason to ask every relay again.
      for (const [fingerprint, memo] of this.memo) if (memo.state !== 'bridge' || !key.includes(fingerprint)) this.memo.delete(fingerprint)
    }
    return targets
  }
  private bridged(): RelayPushTarget[] {
    return this.targets().filter(target => this.memo.get(target.fingerprint)?.state === 'bridge')
  }
  private remember(target: RelayPushTarget, state: Memo['state']): void {
    this.memo.set(target.fingerprint, { state, at: this.now() })
    this.notify()
  }
  private notify(): void {
    const ready = this.ready()
    if (ready === this.wasReady) return
    this.wasReady = ready
    this.options.changed?.()
  }
  /** A relay is known to carry pushes. */
  ready(): boolean {
    return this.bridged().length > 0
  }
  /** Probes every relay whose answer is missing or aged. One pass at a time. */
  tick(): Promise<void> {
    if (this.closed) return Promise.resolve()
    if (this.probing) return this.probing
    const run = (async () => {
      const targets = this.targets()
      for (const target of targets) {
        if (this.closed) return
        const memo = this.memo.get(target.fingerprint)
        if (memo && this.now() - memo.at < STALE_MS[memo.state]) continue
        let state: Memo['state'] = 'unreachable'
        for (const origin of target.urls) {
          try {
            const reply = await this.post(target, new URL('/v1/push', origin), '{}', AbortSignal.timeout(REQUEST_TIMEOUT_MS))
            state = reply.status === 400 ? 'bridge' : reply.status === 404 ? 'absent' : 'unreachable'
          } catch {
            state = 'unreachable'
          }
          if (state !== 'unreachable') break
        }
        this.remember(target, state)
      }
      this.notify()
    })().finally(() => {
      this.probing = undefined
    })
    this.probing = run
    return run
  }
  close(): void {
    this.closed = true
    clearInterval(this.timer)
    clearTimeout(this.first)
  }
}
