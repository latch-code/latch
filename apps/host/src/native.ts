import { createServer, type Socket, type Server, type AddressInfo } from 'node:net'
import { createServer as createHttp2Server, type ServerHttp2Session } from 'node:http2'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Duplex } from 'node:stream'
import { once } from 'node:events'
import { acceptNative, createTransportCertificate, validateNativeTlsBinary, RelayTunnel } from '@latch-code/link-client'
import { formatPairingPayload, hex, invitationSecret, type KnockBinding, type PaddingMode } from '@latch-code/link-wire'
import type { Device } from '@latch-code/protocol'
import { AppError } from '@latch-code/sdk'
import type { DeviceStore, EnrollmentService } from './auth.ts'
import type { NativeClose, NativeCloseReason } from './diagnostics.ts'
import type { HostIdentity } from './identity.ts'
import { canonicalBindAddress, type ListenerContext } from './listeners.ts'

export interface NativeOpening {
  deviceId: string
  pairing: boolean
  listener: ListenerContext
  source: string
  localAddress?: string
  invitationHash?: string
  /** Set once this opening presented the keys of an enrollment. */
  enrollmentId?: string
  /** Pairing requests this connection sent that could not prove proximity. */
  gateRefusals?: number
  windowHash?: string
  controlUsed?: boolean
  bulkAttempted?: boolean
  bulk?: { handle: string; etag: string; requestId: string; windowHash: string; expiresAt: number; attachment?: boolean }
  /** The bulk upload role: this connection carries only this upload's parts and progress. */
  bulkUpload?: { uploadId: string; requestId: string; windowHash: string; expiresAt: number }
  /** Part body bytes this connection's bulk upload received: its progress, not the phone's PINGs or padding. */
  bulkReceived?: number
  /**
   * `lifetimeMs`: until the earlier of the content window and the absolute bulk limit; never extended. `progress`: a
   * count that grows while the transfer moves; by default the payload the Host's transport confirmed written.
   */
  activateBulk?(lifetimeMs: number, progress?: () => number): void
  close?(): Promise<void>
  /** Names why this connection is about to end, before the site that ends it. The first reason given stands. */
  closing?(reason: NativeCloseReason): void
  signal?: AbortSignal
  guardTransportWrites?(check: () => boolean): void
  hasActiveControl?(): boolean
  padding?: {
    activity(key: object, active: boolean): void
    protect(): void
    protectUntil(deadline: number): void
    guard(check: () => boolean): void
    setMode(mode: PaddingMode): void
    setStandby(standby: boolean): void
    queuedBytes?(): number
    onLowWater?(listener: () => void): () => void
    onPayloadActivity?(listener: () => void): void
  }
}
export interface NativeHostOptions {
  tlsBinary: string
  identity: HostIdentity
  devices: DeviceStore
  enrollments: EnrollmentService
  bind?: { host: string; port: number }
  relayAvailable?(): boolean
  /** Current relay cover-traffic mode; defaults to `'adaptive'`. */
  paddingMode?(): PaddingMode
  handler(req: IncomingMessage, res: ServerResponse, opening: NativeOpening): void | Promise<void>
  /** Told once per accepted socket when it ends, and once per socket refused before it was counted. */
  closed?(close: NativeClose): void
}
/** What the entry keeps per accepted socket. */
interface NativeSocketState {
  id?: string
  knockId?: string
  relayId?: string
  localAddress?: string
  bulk?: boolean
  pairing?: boolean
  opened: number
  /** When the authenticated HTTP/2 session was handed its socket. */
  ready?: number
  lastActive: number
  source: string
  revoked?: boolean
  padding?: NativeOpening['padding']
  /** Why the Host is ending it; unset when the Host closed nothing. */
  reason?: NativeCloseReason
  /** The transport's or HTTP/2's error, kept for its code. */
  failure?: unknown
}

/** A bulk connection ends at its content window, its absolute limit, or after this long without delivered payload. */
export const NATIVE_BULK = {
  maximumMs: 600_000,
  stalledMs: 15_000,
  streamWindow: 2 * 1024 * 1024,
  connectionWindow: 4 * 1024 * 1024,
} as const
/** A direct, paired connection has no padding queue to protect, so uploads get a window near a LAN's BDP. */
export const NATIVE_DIRECT = { streamWindow: 262_144, connectionWindow: 1_048_576, sessionMemoryMb: 4 } as const

export async function startNativeHost(options: NativeHostOptions) {
  const origin = `https://native-${options.identity.hostId}.invalid`
  const cooldowns = new Map<string, number>()
  const bulkSlots = new Map<string, object>(),
    bulkSettlements = new Set<Promise<void>>()
  const sockets = new Map<Duplex, NativeSocketState>(),
    replay = new Map<string, number>()
  /** Marks why a socket is about to end. The first reason stands: a later site only sees one that is already ending. */
  const ending = (state: NativeSocketState | undefined, reason: NativeCloseReason, error?: unknown) => {
    if (!state || state.reason) return
    state.reason = reason
    if (error !== undefined) state.failure = error
  }
  const hasCode = (error: unknown) => typeof (error as { code?: unknown } | null)?.code === 'string'
  let certificate = createTransportCertificate(),
    rotatedAt = Date.now(),
    closing = false
  let server: Server | undefined, bind: NativeHostOptions['bind']
  const retired = new Map<Server, Promise<void>>()
  const authenticating = new Set<Promise<void>>(),
    helpers = new Set<Promise<void>>()
  const sessions = new Set<ServerHttp2Session>(),
    requests = new Set<Promise<void>>()
  const staging = new Set<Server>(),
    stopped = new AbortController()
  const acceptOnce = async (
    stream: Duplex,
    binding: KnockBinding,
    source: string,
    expectedDeviceId?: string,
    localAddress?: string,
  ): Promise<void> => {
    const refuse = (reason: NativeCloseReason) => {
      options.closed?.({ path: binding.path, role: 'unauthenticated', reason, openMs: 0, idleMs: 0 })
      stream.destroy()
    }
    if (closing) {
      refuse('host-stopping')
      return
    }
    if (sockets.size >= 64 || authenticating.size + helpers.size >= 64) {
      // While a QR is live, connections that have not even knocked must not keep the real phone out. They go oldest first.
      const idle =
        binding.path === 'direct' && options.enrollments.nativeInvitations().length > 0
          ? [...sockets].filter(([, item]) => !item.knockId && !item.id).toSorted((a, b) => a[1].opened - b[1].opened)[0]
          : undefined
      if (!idle || helpers.size >= 64) {
        refuse('connection-limit')
        return
      }
      ending(idle[1], 'evicted')
      sockets.delete(idle[0])
      idle[0].destroy()
    }
    const state: NativeSocketState = {
      opened: Date.now(),
      lastActive: Date.now(),
      source,
      ...(localAddress ? { localAddress } : {}),
      ...(binding.path === 'relay' ? { relayId: hex(binding.relayId!) } : {}),
    }
    sockets.set(stream, state)
    stream.once('close', () => {
      sockets.delete(stream)
      const now = Date.now()
      options.closed?.({
        path: binding.path,
        role: state.bulk ? 'bulk' : state.pairing ? 'pairing' : state.ready !== undefined ? 'session' : 'unauthenticated',
        // Unmarked, nothing here chose to close it. Before the session exists that is a knock, TLS or device check that
        // did not finish; after, the phone, the relay or the network ended it, and only a system error says more.
        reason:
          state.reason ?? (state.ready === undefined ? 'handshake-failed' : hasCode(state.failure) ? 'transport-error' : 'peer-closed'),
        openMs: now - state.opened,
        idleMs: now - state.lastActive,
        ...(state.ready !== undefined ? { handshakeMs: state.ready - state.opened } : {}),
        ...(state.failure !== undefined ? { error: state.failure } : {}),
      })
    })
    stream.on('error', error => {
      if (state.failure === undefined && hasCode(error)) state.failure = error
    })
    try {
      if (Date.now() - rotatedAt > 30 * 60_000) {
        certificate = createTransportCertificate()
        rotatedAt = Date.now()
      }
      // Only the direct listener opens for a pairing QR: a relay or carrier path never reaches an enrollment.
      const pairable = () => (binding.path === 'direct' ? options.enrollments.nativeInvitations() : [])
      const all = [...options.devices.nativeTransportCandidates(), ...pairable()]
      const candidates = expectedDeviceId === undefined ? all : all.filter(item => item.id === expectedDeviceId)
      const accepted = await acceptNative(stream, binding, {
        tlsBinary: options.tlsBinary,
        identity: options.identity,
        certificate,
        devices: () => candidates,
        replay,
        paddingMode: options.paddingMode?.() ?? 'adaptive',
        onKnock(id) {
          if (options.devices.get(id)?.status === 'revoked') {
            if ([...sockets].filter(([peer, item]) => !peer.destroyed && item.revoked).length >= 2) {
              ending(state, 'device-limit')
              throw new Error('Native tombstone connection limit')
            }
            state.revoked = true
            const timer = setTimeout(() => {
              ending(state, 'revoked')
              stream.destroy()
            }, 5000)
            timer.unref()
            stream.once('close', () => clearTimeout(timer))
          }
          const related = [...sockets].filter(([socket, item]) => socket !== stream && !socket.destroyed && item.knockId === id)
          const pending = related.filter(([, item]) => !item.id).sort((a, b) => a[1].opened - b[1].opened)
          let total = related.length
          if (candidates.find(item => item.id === id)?.kind === 'pairing') {
            // A live QR never refuses a knock, or its holder could keep the real phone from presenting it. A peer loses its
            // own oldest socket first, so one holder flooding knocks closes only what it opened.
            const oldestFirst = related.toSorted((a, b) => a[1].opened - b[1].opened)
            const evict = (list: typeof related) => {
              const victim = list.find(([, item]) => item.source === source) ?? list[0]
              if (!victim) return
              ending(victim[1], 'evicted')
              victim[0].destroy()
              list.splice(list.indexOf(victim), 1)
              const at = oldestFirst.indexOf(victim)
              if (at >= 0) oldestFirst.splice(at, 1)
              total--
            }
            while (pending.length >= 2) evict(pending)
            while (total >= 4) evict(oldestFirst)
          } else {
            const now = Date.now()
            const evictableEstablished = related
              .filter(([, item]) => {
                if (item.id !== id || item.bulk) return false
                // Authenticated same-device knocks immediately reclaim relay session slots instead of waiting 140 s;
                // direct same-IP connections keep their 10 s active pool bound unless failing over to relay or changing IP.
                if (item.relayId) return true
                const staleIp = bind !== undefined && item.localAddress !== bind.host
                return staleIp || binding.path === 'relay' || now - item.lastActive >= 10_000
              })
              .sort((a, b) => {
                // Evict stale direct-IP sockets first, then silent sockets (>= 1 s), then oldest non-bulk sockets of this authenticated device.
                const staleA = !a[1].relayId && bind !== undefined && a[1].localAddress !== bind.host ? 0 : 1
                const staleB = !b[1].relayId && bind !== undefined && b[1].localAddress !== bind.host ? 0 : 1
                if (staleA !== staleB) return staleA - staleB
                const silentA = now - a[1].lastActive >= 1_000 ? 0 : 1
                const silentB = now - b[1].lastActive >= 1_000 ? 0 : 1
                return silentA - silentB || a[1].lastActive - b[1].lastActive
              })
            while (pending.length >= 2 || total >= 4) {
              // Reclaim stale-IP or >= 1 s silent established sockets before touching an in-flight < 1 s racing handshake;
              // when all 4 slots are non-bulk established sockets of this same authenticated device, evict the oldest immediately.
              const headEstablished = evictableEstablished[0]
              const preferEstablished =
                headEstablished !== undefined
                && ((!headEstablished[1].relayId && bind !== undefined && headEstablished[1].localAddress !== bind.host)
                  || now - headEstablished[1].lastActive >= 1_000)
              const victim =
                pending.length >= 2
                  ? pending.shift()
                  : preferEstablished
                    ? evictableEstablished.shift()
                    : (pending.shift() ?? evictableEstablished.shift())
              if (!victim) {
                ending(state, 'device-limit')
                throw new Error('Native device connection limit')
              }
              // The same device knocked again: its unfinished, silent or oldest non-bulk socket gives way to the new one.
              ending(victim[1], 'superseded')
              victim[0].destroy()
              total--
            }
          }
          state.knockId = id
        },
        isActive: id => [...options.devices.nativeTransportCandidates(), ...pairable()].some(item => item.id === id),
      })
      if (closing || stream.destroyed || accepted.socket.destroyed) {
        if (closing) ending(state, 'host-stopping')
        accepted.socket.destroy()
        stream.destroy()
        await accepted.closed
        return
      }
      helpers.add(accepted.closed)
      void accepted.closed.finally(() => helpers.delete(accepted.closed))
      const candidate = candidates.find(item => item.id === accepted.deviceId)!
      const rawClosed = new Promise<void>(resolve => {
          if (stream.closed) resolve()
          else stream.once('close', resolve)
        }),
        settled = Promise.all([accepted.closed, rawClosed]).then(() => {})
      const disconnected = new AbortController()
      stream.once('close', () => disconnected.abort())
      accepted.socket.once('close', () => disconnected.abort())
      accepted.socket.on('data', () => {
        state.lastActive = Date.now()
      })
      accepted.padding?.onPayloadActivity?.(() => {
        state.lastActive = Date.now()
      })
      if (stream.destroyed || accepted.socket.destroyed) disconnected.abort()
      for (const [id, deadline] of cooldowns) if (deadline <= performance.now()) cooldowns.delete(id)
      state.padding = accepted.padding
      const cooldown = cooldowns.get(accepted.deviceId)
      if (cooldown !== undefined) accepted.padding?.protectUntil(cooldown)
      let session: ServerHttp2Session | undefined
      let activeControlRequests = 0
      const opening: NativeOpening = {
        signal: disconnected.signal,
        hasActiveControl: () => activeControlRequests > 0,
        ...(stream instanceof RelayTunnel ? { guardTransportWrites: (check: () => boolean) => stream.guardWrites(check) } : {}),
        closing: reason => ending(state, reason),
        async close() {
          ending(state, 'host-closed')
          disconnected.abort()
          stream.destroy()
          await settled
        },
        activateBulk(lifetimeMs: number, progress?: () => number) {
          if (binding.path !== 'relay' || accepted.pairing || !accepted.padding || bulkSlots.has(accepted.deviceId))
            throw new AppError(409, 'native-bulk-busy', '文件连接正在准备，请稍后重试')
          const padding = accepted.padding
          const lease = {}
          state.bulk = true
          bulkSlots.set(accepted.deviceId, lease)
          bulkSettlements.add(settled)
          const timer = setTimeout(
            () => {
              ending(state, 'bulk-expired')
              stream.destroy()
            },
            Math.max(0, Math.min(lifetimeMs, NATIVE_BULK.maximumMs)),
          )
          timer.unref()
          // Progress is payload the transport confirmed written, so a reader that stops pulling cannot hold the slot; an
          // upload's is the part bytes it received.
          const moved = progress ?? (() => padding.traffic().payloadBytes)
          let delivered = moved(),
            progressAt = performance.now()
          const watchdog = setInterval(() => {
            const now = performance.now(),
              current = moved()
            if (current !== delivered) {
              delivered = current
              progressAt = now
            } else if (now - progressAt >= NATIVE_BULK.stalledMs) {
              ending(state, 'bulk-stalled')
              stream.destroy()
            }
          }, NATIVE_BULK.stalledMs / 15)
          watchdog.unref()
          void settled.finally(() => {
            clearTimeout(timer)
            clearInterval(watchdog)
            bulkSettlements.delete(settled)
            if (bulkSlots.get(accepted.deviceId) === lease) bulkSlots.delete(accepted.deviceId)
          })
          // Bounded windows for this connection only; the control connection keeps the shape its phone queue relies on.
          if (session && !session.destroyed) {
            session.settings({ initialWindowSize: NATIVE_BULK.streamWindow })
            session.setLocalWindowSize(NATIVE_BULK.connectionWindow)
          }
          padding.enableBulk()
        },
        ...(accepted.padding ? { padding: accepted.padding } : {}),
        deviceId: accepted.deviceId,
        pairing: accepted.pairing,
        source,
        ...(localAddress ? { localAddress } : {}),
        listener: { listener: binding.path === 'direct' ? 'native-direct' : 'native-relay', origin },
        ...(candidate.kind === 'pairing' ? { invitationHash: Buffer.from(candidate.knockKey).toString('hex') } : {}),
      }
      state.id = accepted.deviceId
      state.pairing = accepted.pairing
      // A relay phone's padding queue holds 64 KiB, so its windows stay small; a pairing opening stays small everywhere.
      const direct = binding.path === 'direct' && !accepted.pairing
      const h2 = createHttp2Server(
        {
          // Paired relay connections may promote to a 4 MiB bulk window; only unauthenticated pairing stays at 1 MiB.
          maxSessionMemory: accepted.pairing ? 1 : NATIVE_DIRECT.sessionMemoryMb,
          settings: {
            headerTableSize: 0,
            maxConcurrentStreams: accepted.pairing ? 8 : direct ? 32 : 16,
            maxHeaderListSize: 8192,
            initialWindowSize: direct ? NATIVE_DIRECT.streamWindow : 32_768,
          },
        },
        (request, response) => {
          state.lastActive = Date.now()
          const isEventStream =
            (request.method === 'GET' || request.method === 'HEAD') && (request.url ?? '').startsWith('/link/api/events')
          if (!isEventStream) {
            activeControlRequests++
            let released = false
            const releaseControl = () => {
              if (released) return
              released = true
              activeControlRequests = Math.max(0, activeControlRequests - 1)
            }
            response.once('finish', releaseControl)
            response.once('close', releaseControl)
          }
          if (request.method === 'GET' || request.method === 'HEAD') {
            // Node otherwise resets unread request streams after finishing a response, racing queued END_STREAM frames.
            request.on('data', () => {
              ending(state, 'protocol-error')
              accepted.socket.destroy()
            })
            request.resume()
          }
          if (
            !accepted.pairing
            && request.method === 'POST'
            && /\/(?:cancel|approve|deny|reject|decision)$|\/approvals\//u.test(request.url ?? '')
          ) {
            const deadline = performance.now() + 15000
            cooldowns.set(accepted.deviceId, deadline)
            for (const item of sockets.values()) if (item.id === accepted.deviceId) item.padding?.protectUntil(deadline)
          }
          const handled = Promise.resolve().then(() =>
            options.handler(request as unknown as IncomingMessage, response as unknown as ServerResponse, opening),
          )
          // File and attachment readers own descriptors after socket teardown; execution requests settle with the Harness shutdown instead.
          if (
            (request.method === 'GET' || request.method === 'HEAD')
            && /^(?:\/link\/api\/files\/[A-Za-z0-9_-]{22}(?:\/meta)?|\/link\/api\/attachments\/[A-Za-z0-9_-]{22}\/content)(?:\?|$)/u.test(
              request.url ?? '',
            )
          )
            requests.add(handled)
          void handled
            .finally(() => requests.delete(handled))
            .catch(() => {
              ending(state, 'request-failed')
              accepted.socket.destroy()
            })
        },
      )
      h2.on('session', created => {
        session = created
        state.lastActive = Date.now()
        created.on('ping', () => {
          state.lastActive = Date.now()
        })
        created.on('remoteSettings', () => {
          state.lastActive = Date.now()
        })
        if (direct) created.setLocalWindowSize(NATIVE_DIRECT.connectionWindow)
        sessions.add(created)
        const close = () => created.destroy()
        stream.once('close', close)
        accepted.socket.once('close', close)
        created.once('close', () => {
          sessions.delete(created)
          stream.off('close', close)
          accepted.socket.off('close', close)
        })
      })
      const failed = (error: unknown) => {
        ending(state, 'http2-error', error)
        accepted.socket.destroy()
      }
      h2.on('error', failed)
      h2.on('sessionError', failed)
      // Adaptive relay suppresses client HTTP/2 PINGs up to 70 s + 30 s iOS background standby while dummy cells
      // are stripped below HTTP/2; 135 s gives safe headroom over relay without relaxing direct LAN's 90 s timeout.
      h2.setTimeout(direct ? 90_000 : 135_000, () => {
        ending(state, 'idle-timeout')
        accepted.socket.destroy()
      })
      state.ready = Date.now()
      h2.emit('connection', accepted.socket)
    } catch {
      stream.destroy()
    }
  }
  const accept = (
    stream: Duplex,
    binding: KnockBinding,
    source: string,
    expectedDeviceId?: string,
    localAddress?: string,
  ): Promise<void> => {
    const operation = acceptOnce(stream, binding, source, expectedDeviceId, localAddress)
    authenticating.add(operation)
    void operation.finally(() => authenticating.delete(operation)).catch(() => {})
    return operation
  }
  async function ensureTransport(): Promise<void> {
    try {
      await validateNativeTlsBinary(options.tlsBinary)
    } catch {
      throw new AppError(503, 'native-component-unavailable', '手机连接组件不可用，请更新并重新构建 Latch 后重试')
    }
  }
  options.devices.onRevoked(id => {
    for (const [socket, state] of sockets)
      if (state.id === id || state.knockId === id) {
        ending(state, 'revoked')
        socket.destroy()
      }
  })
  async function prepareBind(next: NativeHostOptions['bind']) {
    if (closing) throw new AppError(503, 'host-stopping', 'Host 正在停止')
    if (next?.host === bind?.host && (next?.port === bind?.port || (server && next?.port === (server.address() as AddressInfo).port)))
      return { commit() {}, async cancel() {} }
    if (next) await ensureTransport()
    let active = false,
      settled = false
    const prepared = next
      ? createServer((socket: Socket) => {
          if (active) {
            socket.setNoDelay(true)
            socket.setKeepAlive(true, 10_000)
            void accept(socket, { path: 'direct' }, socket.remoteAddress ?? '直连', undefined, socket.localAddress)
          } else socket.destroy()
        })
      : undefined
    if (prepared && next) {
      staging.add(prepared)
      // Above the gate in `acceptOnce`, which decides who gives way while a QR is live.
      prepared.maxConnections = 96
      try {
        prepared.listen(next.port, canonicalBindAddress(next.host))
        await once(prepared, 'listening', { signal: stopped.signal })
        // Keep a post-listen error listener so transient interface drops do not crash the Host.
        prepared.on('error', () => {})
      } catch {
        staging.delete(prepared)
        prepared.close(() => {})
        throw new AppError(409, 'native-listener-unavailable', '无法启用这个地址，请确认网络和端口后重试')
      }
    }
    return {
      commit() {
        if (settled) return
        if (closing) throw new AppError(503, 'host-stopping', 'Host 正在停止')
        settled = true
        active = true
        if (prepared) staging.delete(prepared)
        const previous = server
        const previousHost = bind?.host
        server = prepared
        bind = next ? { ...next } : undefined
        if (previous) {
          const done = new Promise<void>(resolve =>
            previous.close(() => {
              retired.delete(previous)
              resolve()
            }),
          )
          retired.set(previous, done)
        }
        const moved = (stream: Duplex, state: NativeSocketState) => {
          ending(state, 'address-changed')
          stream.destroy()
        }
        if (!next) {
          for (const [stream, state] of sockets) if (!state.relayId) moved(stream, state)
        } else if (previousHost && previousHost !== next.host) {
          for (const [stream, state] of sockets) if (!state.relayId && state.localAddress !== next.host) moved(stream, state)
        }
      },
      async cancel() {
        if (settled) return
        settled = true
        if (prepared) staging.delete(prepared)
        if (prepared) await new Promise<void>(resolve => prepared.close(() => resolve()))
      },
    }
  }
  if (options.bind) (await prepareBind(options.bind)).commit()
  return {
    origin,
    get enabled(): boolean {
      return Boolean(server || options.relayAvailable?.())
    },
    get port(): number | undefined {
      return server ? (server.address() as AddressInfo).port : undefined
    },
    get direct(): { host: string; port: number } | null {
      return server && bind ? { host: bind.host, port: (server.address() as AddressInfo).port } : null
    },
    prepareBind,
    ensureTransport,
    async invite(input: { inviter?: Device }, actor: Parameters<EnrollmentService['createInvitation']>[1]) {
      if (!server || !bind) throw new AppError(409, 'native-no-lan', '这台 Mac 没有连接 Wi‑Fi 或有线网络。')
      await ensureTransport()
      const host = canonicalBindAddress(bind.host).replace(/^\[|\]$/gu, '')
      if (host.includes('%')) throw new AppError(409, 'native-no-lan', '这台 Mac 没有连接 Wi‑Fi 或有线网络。')
      const lan = [{ address: host, port: (server.address() as AddressInfo).port }]
      const invitation = await options.enrollments.createInvitation({ ...input, listener: 'native-direct', origin }, actor)
      return {
        id: invitation.id,
        payload: formatPairingPayload({
          rootSpki: options.identity.publicKeySpki,
          secret: invitationSecret(invitation.code),
          expiresAt: Math.floor(Date.parse(invitation.expiresAt) / 1000),
          lan,
        }),
        expiresAt: invitation.expiresAt,
      }
    },
    acceptCarrier(stream: Duplex, binding: KnockBinding): Promise<void> {
      if (closing || binding.path !== 'carrier' || (!server && !options.relayAvailable?.())) {
        stream.destroy()
        return Promise.reject(new Error('Native carrier unavailable'))
      }
      return accept(stream, binding, '插件连接')
    },
    acceptRelay(stream: Duplex, binding: KnockBinding, expectedDeviceId?: string): Promise<void> {
      if (binding.path !== 'relay') {
        stream.destroy()
        return Promise.reject(new Error('Invalid native relay binding'))
      }
      return accept(stream, binding, '中继路径', expectedDeviceId)
    },
    closeRelay(relayId: Uint8Array): void {
      const key = hex(relayId)
      for (const [stream, item] of sockets)
        if (item.relayId === key) {
          ending(item, 'relay-removed')
          stream.destroy()
        }
    },
    setPaddingMode(mode: PaddingMode): void {
      for (const item of sockets.values()) item.padding?.setMode(mode)
    },
    async close(): Promise<void> {
      closing = true
      cooldowns.clear()
      stopped.abort()
      for (const [stream, state] of sockets) {
        ending(state, 'host-stopping')
        stream.destroy()
      }
      await Promise.all(
        [...sessions].map(
          session =>
            new Promise<void>(resolve => {
              session.once('close', resolve)
              session.destroy()
            }),
        ),
      )
      await Promise.allSettled([
        ...authenticating,
        ...helpers,
        ...bulkSettlements,
        ...retired.values(),
        ...[...staging, ...(server ? [server] : [])].map(item => new Promise<void>(resolve => item.close(() => resolve()))),
      ])
      await Promise.allSettled(requests)
    },
  }
}
