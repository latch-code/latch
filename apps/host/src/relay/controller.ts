import { createHmac } from 'node:crypto'
import { constants, lstatSync, openSync, readFileSync, closeSync, fstatSync } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import type { Duplex } from 'node:stream'
import { z } from 'zod'
import { ascii, CLOSE, hex, holder, routeId, routeKey, UTC_DAY, type KnockBinding, type PaddingMode } from '@latch-code/link-wire'
import { nodeCrypto, RelayClosed, RelayControl, type RelayDialLease, type RelaySetup } from '@latch-code/link-client'
import { sha256Hex, writeFileAtomic } from '@latch-code/core/node-kit'
import { AppError } from '@latch-code/sdk'
import type { AuditLog } from '../audit.ts'
import type { DeviceStore } from '../auth.ts'
import {
  assertRelayUsable,
  profileFingerprint,
  relayEndpointOf,
  relayUsable,
  RelayProfiles,
  secretBytes,
  type RelayProfile,
} from './profiles.ts'
import type { HostRelayDirectory } from './directory.ts'

type Lease = { address: string; addresses?: readonly string[]; permitted(): boolean }
const MAX_DIAL_LEASES = 256
/** How far a 测试 got: `identity` means connected and the node proved its key; `registered` means all of it. */
export interface RelayTest {
  reached: 'none' | 'identity' | 'registered'
  failure?: 'unreachable' | 'mismatch' | 'refused'
  latencyMs?: number
}
/** A failed dial: the node answered with another key or certificate, or could not be reached at all. */
export function classify(error: unknown): 'mismatch' | 'refused' | 'unreachable' {
  if (error instanceof RelayClosed && [4100, 4302, 4304].includes(error.closeCode)) return 'refused'
  const message = error instanceof Error ? error.message : ''
  return /identity|certificate/iu.test(message) ? 'mismatch' : 'unreachable'
}
function routeConflict(error: unknown): boolean {
  return error instanceof RelayClosed && (error.closeCode === CLOSE.conflict || error.closeCode === CLOSE.superseded)
}
type Verification = { routeId: Uint8Array; token: Uint8Array; permitted(): boolean }
interface NodeState {
  fingerprint: string
  abort: AbortController
  done: Promise<void>
  control?: RelayControl
  activeRouteId?: Uint8Array
  readonly activeTunnels: Set<Duplex>
  tokens: Map<string, Uint8Array>
  status: 'connecting' | 'connected' | 'waiting' | 'attention' | 'refused' | 'mismatch'
  retryAt?: number
  retryWake?: AbortController
  woken?: boolean
  connectedAt?: number
  /** The node's region and the latest HELLO round trip on its control connection, for the nearest-region hint. */
  region?: string
  roundTripMs?: number
}
export interface RelayControllerOptions {
  profiles: RelayProfiles
  devices: DeviceStore
  audit: AuditLog
  /** Private Host data directory; when supplied, relay resume tokens persist across Host restarts (mode 0600). */
  dataDir?: string
  resolve(url: URL): Promise<Lease>
  directory?: HostRelayDirectory
  resolvePublic?(url: URL, address: string): Promise<Lease>
  accept(stream: Duplex, binding: KnockBinding, expectedDeviceId?: string): Promise<void>
  closePaths(relayId: Uint8Array): void
  /** Additional platform trust anchors are explicit process configuration, never received from a node. */
  ca?: string | Buffer
}

const persistedResumeSchema = z.strictObject({
  version: z.literal(1),
  entries: z.record(
    z.string().regex(/^[a-f0-9]{32}$/u),
    z.strictObject({
      fingerprint: z.string().regex(/^[a-f0-9]{64}$/u),
      tokens: z.record(
        z.string().regex(/^[a-f0-9]{32,64}$/u),
        z.strictObject({
          day: z.int().nonnegative(),
          token: z.base64(),
        }),
      ),
    }),
  ),
})

type RetainedResume = { fingerprint: string; tokens: Map<string, Uint8Array>; days: Map<string, number> }

/** Exactly one retry owner and control connection per configured node. No node response can erase an identity. */
export class HostRelayController {
  private readonly options: RelayControllerOptions
  private readonly resumePath?: string
  private readonly nodes = new Map<string, NodeState>()
  private readonly retiring = new Map<string, Promise<void>>()
  private readonly resumeTokens = new Map<string, RetainedResume>()
  private resumeWrite: Promise<void> = Promise.resolve()
  private readonly dialLeases = new Map<RelayDialLease, AbortController>()
  private readonly timer: ReturnType<typeof setInterval>
  private checking?: { abort: AbortController; done: Promise<Verification> }
  /** One 测试 at a time; its route is derived per relay and day, and re-registered with the token it got. */
  private probing = false
  private readonly probeTokens = new Map<string, { fingerprint: string; day: number; token: Uint8Array }>()
  /** Bounded cache of derived holder pass tags keyed by relayId/day/seed/deviceId so accepts resolve in O(1) without HKDF loops. */
  private readonly holderTags = new Map<string, string>()
  /** Short-TTL DNS/egress cache for relay DATA/CONTROL legs; always rechecks `permitted()` and clears on wake or dial failure. */
  private readonly resolvedCache = new Map<string, { lease: Lease; expiresAt: number }>()
  private stopped = false
  private region?: string
  constructor(options: RelayControllerOptions) {
    this.options = options
    this.resumePath = options.dataDir ? join(options.dataDir, 'native', 'relay-resume.json') : undefined
    this.loadPersistedResumeTokens()
    this.timer = setInterval(() => this.reconcile(), 1000)
    this.timer.unref()
    this.reconcile()
  }
  private loadPersistedResumeTokens(): void {
    if (!this.resumePath) return
    let fd: number | undefined
    try {
      const folder = lstatSync(join(this.options.dataDir!, 'native'))
      const uid = process.getuid?.()
      if (!folder.isDirectory() || folder.isSymbolicLink() || (folder.mode & 0o077) !== 0 || (uid !== undefined && folder.uid !== uid))
        return
      fd = openSync(this.resumePath, constants.O_RDONLY | constants.O_NOFOLLOW)
      const info = fstatSync(fd)
      if (!info.isFile() || info.size > 64 * 1024 || (info.mode & 0o077) !== 0 || (uid !== undefined && info.uid !== uid)) return
      const parsed = persistedResumeSchema.safeParse(JSON.parse(readFileSync(fd, 'utf8')))
      if (!parsed.success) return
      const minDay = Math.floor(Date.now() / 1000 / UTC_DAY) - 1
      for (const [relayId, entry] of Object.entries(parsed.data.entries)) {
        const tokens = new Map<string, Uint8Array>()
        const days = new Map<string, number>()
        for (const [routeHex, record] of Object.entries(entry.tokens)) {
          if (record.day < minDay) continue
          const bytes = Buffer.from(record.token, 'base64')
          if (bytes.length === 0 || bytes.length > 64) continue
          tokens.set(routeHex, bytes)
          days.set(routeHex, record.day)
        }
        if (tokens.size > 0) this.resumeTokens.set(relayId, { fingerprint: entry.fingerprint, tokens, days })
      }
    } catch {
      /* Missing or unreadable resume cache simply falls back to a cold register. */
    } finally {
      if (fd !== undefined) {
        try {
          closeSync(fd)
        } catch {
          /* Ignore close error. */
        }
      }
    }
  }
  private persistResumeTokens(): void {
    if (!this.resumePath) return
    const path = this.resumePath
    const entries: Record<string, { fingerprint: string; tokens: Record<string, { day: number; token: string }> }> = {}
    const minDay = Math.floor(Date.now() / 1000 / UTC_DAY) - 1
    for (const [relayId, retained] of this.resumeTokens) {
      const serialized: Record<string, { day: number; token: string }> = {}
      for (const [routeHex, token] of retained.tokens) {
        const day = retained.days.get(routeHex) ?? Math.floor(Date.now() / 1000 / UTC_DAY)
        if (day < minDay) continue
        serialized[routeHex] = { day, token: Buffer.from(token).toString('base64') }
      }
      if (Object.keys(serialized).length > 0) entries[relayId] = { fingerprint: retained.fingerprint, tokens: serialized }
    }
    const payload = `${JSON.stringify({ version: 1, entries })}\n`
    const next = this.resumeWrite.then(async () => {
      await mkdir(dirname(path), { recursive: true, mode: 0o700 })
      await writeFileAtomic(path, payload)
    })
    this.resumeWrite = next.catch(() => {})
  }
  status(): Array<{ relayId: string; status: NodeState['status']; retryAt?: number; connectedAt?: number; latencyMs?: number }> {
    return [...this.nodes].map(([relayId, state]) => ({
      relayId,
      status: state.status,
      ...(state.status === 'connected' && state.roundTripMs !== undefined ? { latencyMs: Math.round(state.roundTripMs) } : {}),
      ...(state.retryAt === undefined ? {} : { retryAt: state.retryAt }),
      ...(state.connectedAt === undefined ? {} : { connectedAt: state.connectedAt }),
    }))
  }
  /**
   * The region of the connected node with the shortest measured round trip, if any node has a region. Signed into the
   * address book so that phones try the nearest official node first; it never decides identity or permission.
   */
  nearestRegion(): string | undefined {
    let best: NodeState | undefined, current: NodeState | undefined
    for (const state of this.nodes.values()) {
      if (state.status !== 'connected' || !state.region || state.roundTripMs === undefined) continue
      if (state.region === this.region) current = state
      if (!best || state.roundTripMs < best.roundTripMs!) best = state
    }
    // Hysteresis: the signed region changes only for a clearly nearer node (25% and 20 ms), so that jitter between two
    // similar round trips does not re-sign every phone's address book.
    if (current && best && best !== current && best.roundTripMs! > Math.min(current.roundTripMs! * 0.75, current.roundTripMs! - 20))
      best = current
    this.region = best?.region
    return this.region
  }
  /** Called synchronously after policy/config updates; old sockets cannot keep an allowance that was removed. */
  reconcile(): void {
    if (this.stopped) return
    for (const [lease, abort] of this.dialLeases) if (!lease.permitted()) abort.abort()
    const now = Date.now()
    for (const [origin, cached] of this.resolvedCache) {
      if (cached.expiresAt <= now || !cached.lease.permitted()) this.resolvedCache.delete(origin)
    }
    // The built-in relays run while a phone can use them, and only a phone paired on the LAN can get here; never while
    // the person has turned the official relay off.
    const reachable = this.options.devices.nativeReachable()
    const snapshot = this.options.profiles.snapshot()
    const paddingMode: PaddingMode = snapshot.paddingMode ?? 'adaptive'
    const profiles = snapshot.profiles.filter(
      profile => relayUsable(profile) && !profile.disabled && (!profile.builtIn || (reachable && !snapshot.officialOff)),
    )
    let prunedResume = false
    for (const [id, retained] of this.resumeTokens) {
      const profile =
        profiles.find(item => item.relayId === id)
        ?? (snapshot.pendingRelay?.profile.relayId === id ? snapshot.pendingRelay.profile : undefined)
      if (!profile || retained.fingerprint !== profileFingerprint(profile)) {
        this.resumeTokens.delete(id)
        prunedResume = true
      }
    }
    if (prunedResume) this.persistResumeTokens()
    for (const id of this.probeTokens.keys()) if (!snapshot.profiles.some(item => item.relayId === id)) this.probeTokens.delete(id)
    for (const [id, state] of this.nodes) {
      const profile = profiles.find(item => item.relayId === id)
      if (!profile || state.fingerprint !== profileFingerprint(profile)) {
        state.abort.abort()
        state.control?.close()
        this.options.closePaths(Buffer.from(id, 'hex'))
        this.nodes.delete(id)
        this.retiring.set(id, state.done)
        void state.done
          .finally(() => {
            if (this.retiring.get(id) === state.done) this.retiring.delete(id)
            this.reconcile()
          })
          .catch(() => {})
      }
    }
    for (const state of this.nodes.values()) this.syncNodeStandby(state)
    for (const profile of profiles) {
      if (this.nodes.has(profile.relayId) || this.retiring.has(profile.relayId) || this.retiring.size >= 16) continue
      const fingerprint = profileFingerprint(profile),
        retained = this.resumeTokens.get(profile.relayId) ?? {
          fingerprint,
          tokens: new Map<string, Uint8Array>(),
          days: new Map<string, number>(),
        }
      // Reconnecting a configured node after egress changes must retain its route tokens.
      this.resumeTokens.set(profile.relayId, retained)
      const state: NodeState = {
        fingerprint,
        abort: new AbortController(),
        done: Promise.resolve(),
        activeTunnels: new Set(),
        tokens: retained.tokens,
        status: 'connecting',
        ...(profile.region ? { region: profile.region } : {}),
      }
      this.nodes.set(profile.relayId, state)
      state.done = this.run(profile, state)
    }
  }
  /** Interrupts long retry backoffs and probes open control connections after Mac wake or a network change. */
  wake(): void {
    if (this.stopped) return
    this.resolvedCache.clear()
    for (const state of this.nodes.values()) {
      if (state.retryWake) {
        state.woken = true
        state.retryWake.abort()
      } else if (state.control && !state.control.isClosed()) {
        state.control.probe?.()
      }
    }
    this.reconcile()
  }
  private async resolve(
    signal: AbortSignal,
    url: URL,
    fixed?: { address: string; permitted(): boolean },
    lifetime?: AbortSignal,
  ): Promise<RelayDialLease> {
    signal.throwIfAborted()
    if (this.stopped || this.dialLeases.size >= MAX_DIAL_LEASES) throw new Error('Relay egress unavailable')
    const now = Date.now()
    let lease: Lease | undefined
    if (!fixed) {
      const cached = this.resolvedCache.get(url.origin)
      if (cached) {
        if (cached.expiresAt > now && cached.lease.permitted()) lease = cached.lease
        else this.resolvedCache.delete(url.origin)
      }
    }
    if (!lease) {
      const operation = fixed
        ? (this.options
            .resolvePublic?.(url, fixed.address)
            .then(resolved => ({ address: resolved.address, permitted: () => fixed.permitted() && resolved.permitted() }))
          ?? Promise.reject(new Error('Directory transport unavailable')))
        : this.options.resolve(url)
      const timeout = new AbortController()
      try {
        lease = await Promise.race([
          operation,
          delay(5000, undefined, { signal: AbortSignal.any([signal, timeout.signal]), ref: false }).then(() => {
            throw new Error('Relay address deadline')
          }),
        ])
      } finally {
        timeout.abort()
      }
      if (!fixed && !signal.aborted && !this.stopped && lease.permitted()) {
        if (this.resolvedCache.size >= 32) this.resolvedCache.delete(this.resolvedCache.keys().next().value!)
        this.resolvedCache.set(url.origin, { lease, expiresAt: Date.now() + 20_000 })
      }
    }
    if (signal.aborted || this.stopped || !lease.permitted() || this.dialLeases.size >= MAX_DIAL_LEASES)
      throw new Error('Relay egress unavailable')
    const abort = new AbortController()
    const stop = () => abort.abort()
    lifetime?.addEventListener('abort', stop, { once: true })
    const path: RelayDialLease = {
      origin: url.origin,
      address: lease.address,
      ...(lease.addresses ? { addresses: lease.addresses } : {}),
      revoked: abort.signal,
      permitted: () => !abort.signal.aborted && lease.permitted(),
      release: () => {
        lifetime?.removeEventListener('abort', stop)
        this.dialLeases.delete(path)
      },
    }
    this.dialLeases.set(path, abort)
    return path
  }
  /** Proves outbound policy, pin, relay ID and real registration before this profile can enter a signed address book. */
  async verify(profile: RelayProfile, authorize: () => void): Promise<Verification> {
    const abort = new AbortController()
    if (this.stopped || this.checking) throw new Error('Relay verification unavailable')
    const done = this.verifyRegistration(profile, authorize, abort.signal)
    this.checking = { abort, done }
    try {
      return await done
    } finally {
      this.checking = undefined
    }
  }
  /**
   * 测试: dials the node now and reports how far it got: connected and key verified, then a registration. It registers a
   * test route of its own, never this Host's live one, so the live control connection is not superseded. One test runs at
   * a time.
   */
  async test(profile: RelayProfile, authorize: () => void): Promise<RelayTest> {
    if (this.probing) throw new AppError(409, 'native-relay-testing', '另一项中继测试正在进行，请稍后再试。')
    const abort = new AbortController()
    if (this.stopped) return { reached: 'none', failure: 'unreachable' }
    this.probing = true
    const timer = setTimeout(() => abort.abort(), 15_000)
    timer.unref()
    const started = performance.now()
    const progress: { stage: RelayTest['reached'] } = { stage: 'none' }
    try {
      await this.verifyRegistration(profile, authorize, abort.signal, {
        probe: true,
        onIdentity: () => {
          progress.stage = 'identity'
        },
      })
      return { reached: 'registered', latencyMs: Math.round(performance.now() - started) }
    } catch (error) {
      const reached = progress.stage
      const failure = classify(error)
      if (reached === 'identity') return { reached, failure: failure === 'refused' || routeConflict(error) ? 'refused' : 'unreachable' }
      return { reached, failure: failure === 'mismatch' ? 'mismatch' : 'unreachable' }
    } finally {
      clearTimeout(timer)
      this.probing = false
    }
  }
  private async verifyRegistration(
    profile: RelayProfile,
    authorize: () => void,
    signal: AbortSignal,
    options: { probe?: boolean; onIdentity?: () => void } = {},
  ): Promise<Verification> {
    assertRelayUsable(profile)
    const relayId = Buffer.from(profile.relayId, 'hex')
    let transportPermitted = () => true
    const permitted = () => !signal.aborted && !this.stopped && transportPermitted()
    const check = () => {
      authorize()
      if (!permitted()) throw new Error('Relay egress unavailable')
    }
    check()
    const control = await RelayControl.connect({
      ...relayEndpointOf(profile),
      profile: 'outer-pad-v2',
      coverMode: this.options.profiles.snapshot().paddingMode ?? 'adaptive',
      resolveAddress: (url, attemptSignal) => {
        check()
        return this.resolve(attemptSignal ?? signal, url)
      },
      ...(this.options.ca ? { ca: this.options.ca } : {}),
      registrationToken: profile.registrationKey ? secretBytes(profile.registrationKey) : undefined,
      guardWrites: () => {
        try {
          check()
          return true
        } catch {
          return false
        }
      },
      signal,
    })
    transportPermitted = control.permitted
    options.onIdentity?.()
    const abort = () => control.close()
    signal.addEventListener('abort', abort, { once: true })
    try {
      const day = Math.floor(Date.now() / 1000 / UTC_DAY)
      const fingerprint = profileFingerprint(profile)
      // 测试 registers its own route, never the live one, so the control connection is not superseded. The route is the
      // same for every test of this relay on this day, so repeated tests replace one route instead of leaving new ones.
      const seed = options.probe
        ? createHmac('sha256', secretBytes(profile.seeds[0])).update(`latch-relay-test-route-v1:${day}`).digest()
        : secretBytes(profile.seeds[profile.activeSlot])
      const routeKeyBytes = await routeKey(nodeCrypto, seed, relayId, day)
      const currentRoute = hex(await routeId(nodeCrypto, await nodeCrypto.publicKey(routeKeyBytes)))
      const retained = this.resumeTokens.get(profile.relayId),
        probe = this.probeTokens.get(profile.relayId)
      const previous = options.probe
        ? probe?.fingerprint === fingerprint && probe.day === day
          ? probe.token
          : undefined
        : retained?.fingerprint === fingerprint
          ? retained.tokens.get(currentRoute)
          : undefined
      check()
      const { routeId: registeredRoute, token } = await control.register({ routeKey: routeKeyBytes, day, previous, alternate: false })
      check()
      if (options.probe) {
        this.probeTokens.set(profile.relayId, { fingerprint, day, token })
        // A restarted Host can immediately reuse a departed test route without its in-memory token.
        // A failed departure cannot undo the registration the relay already acknowledged.
        await control.depart(1).catch(() => {})
        check()
      }
      return { routeId: registeredRoute, token, permitted }
    } finally {
      signal.removeEventListener('abort', abort)
      control.close()
      await control.closed
    }
  }
  rememberVerifiedRegistration(profile: RelayProfile, verification: Verification): void {
    const fingerprint = profileFingerprint(profile)
    const retained = this.resumeTokens.get(profile.relayId)
    const tokens = retained?.fingerprint === fingerprint ? retained.tokens : new Map<string, Uint8Array>()
    const days = retained?.fingerprint === fingerprint ? retained.days : new Map<string, number>()
    const routeHex = hex(verification.routeId)
    tokens.set(routeHex, verification.token)
    days.set(routeHex, Math.floor(Date.now() / 1000 / UTC_DAY))
    this.resumeTokens.set(profile.relayId, { fingerprint, tokens, days })
    this.persistResumeTokens()
  }
  cancelVerification(): void {
    this.checking?.abort.abort()
  }
  private async connect(profile: RelayProfile, state: NodeState): Promise<RelayControl> {
    const coverMode: PaddingMode = this.options.profiles.snapshot().paddingMode ?? 'adaptive'
    const create = (url: string, fixed?: { address: string; permitted(): boolean }) =>
      RelayControl.connect({
        ...relayEndpointOf(profile),
        url: new URL(url),
        profile: 'outer-pad-v2',
        coverMode,
        // Each origin of an edge node is resolved and checked against the outbound policy on its own.
        resolveAddress: (target, signal) =>
          this.resolve(signal ? AbortSignal.any([state.abort.signal, signal]) : state.abort.signal, target, fixed, state.abort.signal),
        ...(this.options.ca ? { ca: this.options.ca } : {}),
        registrationToken: profile.registrationKey ? secretBytes(profile.registrationKey) : undefined,
        signal: state.abort.signal,
      })
    try {
      return await create(profile.url)
    } catch (original) {
      this.resolvedCache.clear()
      // The address directory pins self-hosted nodes by TLS key and IP; an edge node is reached only by its origins.
      if (state.abort.signal.aborted || !this.options.directory || profile.kind === 'edge' || !profile.spkiHash) throw original
      await this.options.directory.refresh()
      const pin = profile.spkiHash
      for (const candidate of this.options.directory.candidates(profile.relayId, pin)) {
        if (state.abort.signal.aborted) throw original
        const permitted = () =>
          this.options
            .directory!.candidates(profile.relayId, pin)
            .some(item => item.url === candidate.url && item.address === candidate.address)
        try {
          return await create(candidate.url, { address: candidate.address, permitted })
        } catch {
          /* Another address of the same approved identity may still be reachable. */
        }
      }
      throw original
    }
  }
  private async register(
    profile: RelayProfile,
    state: NodeState,
    control: RelayControl,
  ): Promise<Map<string, { day: number; seed: Buffer }>> {
    const relayId = Buffer.from(profile.relayId, 'hex'),
      day = Math.floor(Date.now() / 1000 / UTC_DAY)
    const seed = secretBytes(profile.seeds[profile.activeSlot]),
      members = new Map<string, { day: number; seed: Buffer }>()
    const retained = this.resumeTokens.get(profile.relayId)
    for (const date of [day, day + 1, day - 1]) {
      const key = await routeKey(nodeCrypto, seed, relayId, date),
        rawId = await routeId(nodeCrypto, await nodeCrypto.publicKey(key)),
        id = hex(rawId)
      const result = await control.register({ routeKey: key, day: date, previous: state.tokens.get(id), alternate: false })
      if (date === day) state.activeRouteId = rawId
      state.tokens.set(id, result.token)
      retained?.days.set(id, date)
      members.set(id, { day: date, seed })
    }
    for (const id of state.tokens.keys()) {
      if (!members.has(id)) {
        state.tokens.delete(id)
        retained?.days.delete(id)
      }
    }
    this.persistResumeTokens()
    return members
  }
  private async synchronizeDenials(
    profile: RelayProfile,
    control: RelayControl,
    members: Map<string, { day: number; seed: Buffer }>,
    delivered: Set<string>,
  ): Promise<void> {
    const revoked = this.options.devices
        .nativeRevocations()
        .filter(item => item.acknowledged || Date.now() - item.revokedAt >= 7 * 86400_000),
      relayId = Buffer.from(profile.relayId, 'hex')
    for (const [id, member] of members) {
      // A day's passes end 15 minutes into the next day, and the node keeps no denial past that: yesterday's route stays
      // registered but admits nothing, and a denial sent for it is refused by closing this control connection.
      if (Date.now() / 1000 > (member.day + 1) * UTC_DAY + 900) continue
      const batch: Array<{ deviceId: string; tag: Uint8Array }> = []
      for (const device of revoked) {
        if (delivered.has(`${id}:${device.id}`)) continue
        const tag = (await holder(nodeCrypto, member.seed, relayId, ascii(device.id), member.day)).tag
        batch.push({ deviceId: device.id, tag })
      }
      for (let at = 0; at < batch.length; at += 1024) {
        const part = batch.slice(at, at + 1024)
        await control.deny(
          Buffer.from(id, 'hex'),
          part.map(item => item.tag),
        )
        for (const item of part) delivered.add(`${id}:${item.deviceId}`)
      }
    }
  }
  private async holderTagHex(relayId: Uint8Array, seed: Buffer, deviceId: string, day: number): Promise<string> {
    const cacheKey = `${hex(relayId)}:${day}:${seed.toString('hex')}:${deviceId}`
    const cached = this.holderTags.get(cacheKey)
    if (cached !== undefined) return cached
    const tag = hex((await holder(nodeCrypto, seed, relayId, ascii(deviceId), day)).tag)
    if (this.holderTags.size >= 256) this.holderTags.delete(this.holderTags.keys().next().value!)
    this.holderTags.set(cacheKey, tag)
    return tag
  }
  private syncNodeStandby(state: NodeState): void {
    if (!state.control || state.control.isClosed()) return
    const paddingMode: PaddingMode = this.options.profiles.snapshot().paddingMode ?? 'adaptive'
    state.control.setCoverMode?.(paddingMode)
    state.control.setStandbyRoute?.(
      this.options.devices.nativeReachable() && paddingMode === 'adaptive' && state.activeTunnels.size > 0
        ? state.activeRouteId
        : undefined,
    )
  }
  private async serve(
    profile: RelayProfile,
    state: NodeState,
    control: RelayControl,
    members: Map<string, { day: number; seed: Buffer }>,
  ): Promise<void> {
    const relayId = Buffer.from(profile.relayId, 'hex')
    while (!state.abort.signal.aborted && !control.isClosed()) {
      let setup: RelaySetup
      try {
        setup = await control.accept()
      } catch {
        this.resolvedCache.clear()
        if (state.abort.signal.aborted || control.isClosed()) return
        // A single phone DATA-leg failure (e.g. direct LAN won the race and closed the tunnel) must not drop CONTROL.
        continue
      }
      try {
        if (state.abort.signal.aborted) {
          setup.stream.destroy()
          return
        }
        const member = members.get(hex(setup.routeId))
        if (!member) {
          setup.stream.destroy()
          continue
        }
        let expected: string | undefined
        const wantedTag = hex(setup.passTag)
        for (const candidate of this.options.devices.nativeTransportCandidates()) {
          if ((await this.holderTagHex(relayId, member.seed, candidate.id, member.day)) === wantedTag) {
            expected = candidate.id
            break
          }
        }
        if (!expected || state.abort.signal.aborted) {
          setup.stream.destroy()
          continue
        }
        await this.options.accept(setup.stream, { path: 'relay', relayId, routeId: setup.routeId, profile: setup.profile }, expected)
        if (!setup.stream.destroyed && !setup.stream.closed && !state.abort.signal.aborted) {
          const tunnel = setup.stream
          state.activeTunnels.add(tunnel)
          this.syncNodeStandby(state)
          const onTunnelClose = () => {
            if (state.activeTunnels.delete(tunnel)) this.syncNodeStandby(state)
          }
          tunnel.once('close', onTunnelClose)
          if (tunnel.destroyed || tunnel.closed) onTunnelClose()
        }
      } catch {
        setup.stream.destroy()
      } finally {
        setup.finishSetup()
      }
    }
  }
  private async run(profile: RelayProfile, state: NodeState): Promise<void> {
    let attempts = 0
    let canRetryColdRoute = state.tokens.size === 0
    while (!state.abort.signal.aborted) {
      try {
        state.status = 'connecting'
        delete state.retryAt
        const control = await this.connect(profile, state)
        if (state.abort.signal.aborted) {
          control.close()
          return
        }
        state.control = control
        state.roundTripMs = control.roundTripMs
        const members = await this.register(profile, state, control)
        canRetryColdRoute = false
        const delivered = new Set<string>()
        await this.synchronizeDenials(profile, control, members, delivered)
        if (!control.permitted()) throw new Error('Relay egress unavailable')
        state.status = 'connected'
        state.connectedAt = Date.now()
        attempts = 0
        this.syncNodeStandby(state)
        // A relay added with the Host stopped enters address books only now that the node has proved its key.
        if (profile.unverified)
          await this.options.profiles
            .markVerified(profile, () => {
              if (state.abort.signal.aborted || control.isClosed() || !control.permitted()) throw new Error('Relay egress unavailable')
            })
            .catch(() => {})
        const workers = Array.from({ length: 4 }, () => this.serve(profile, state, control, members).catch(() => control.close()))
        const date = Math.floor(Date.now() / 1000 / UTC_DAY)
        let syncing = false
        let rotatingDay = false
        const renewal = setInterval(() => {
          if (Math.floor(Date.now() / 1000 / UTC_DAY) !== date) {
            rotatingDay = true
            control.close()
          }
          if (!syncing && !control.isClosed()) {
            syncing = true
            void this.synchronizeDenials(profile, control, members, delivered)
              .catch(() => control.close())
              .finally(() => {
                syncing = false
              })
          }
        }, 1000)
        renewal.unref()
        try {
          const error = await control.closed
          if (!state.abort.signal.aborted && !rotatingDay) throw error
        } finally {
          clearInterval(renewal)
          control.close()
          if (state.control === control) {
            state.control = undefined
            state.activeRouteId = undefined
          }
          await Promise.allSettled(workers)
        }
      } catch (error) {
        const retryColdRoute =
          canRetryColdRoute && state.control !== undefined && error instanceof RelayClosed && error.closeCode === CLOSE.conflict
        state.control?.close()
        state.control = undefined
        state.activeRouteId = undefined
        if (state.abort.signal.aborted) return
        if (retryColdRoute) canRetryColdRoute = false
        else if (routeConflict(error)) {
          try {
            await this.options.audit.append({
              action: 'native.relay.conflict',
              actor: { listener: 'host' },
              detail: { relayHash: sha256Hex(profile.relayId) },
            })
            await this.options.profiles.rotate(profile.relayId, Math.floor(Date.now() / 1000 / UTC_DAY))
            this.reconcile()
            return
          } catch {
            state.status = 'attention'
          }
        }
        // The node refused this Host's registration (token, or a full node), or answered with another key.
        const kind = classify(error)
        if (kind === 'refused') state.status = 'refused'
        else if (kind === 'mismatch') state.status = 'mismatch'
        else if (state.status !== 'attention') state.status = 'waiting'
        // Resume tokens live in memory. After an unclean crash the relay holds a disconnected route for 20 seconds before
        // its original key alone can reclaim it. A second conflict after that window still rotates the route.
        const baseWait = Math.min(60_000, 1000 * 2 ** Math.min(attempts++, 6))
        const wait = retryColdRoute ? 21_000 : Math.round(baseWait * (0.75 + Math.random() * 0.5))
        state.retryAt = Date.now() + wait
        const retryWake = retryColdRoute ? undefined : new AbortController()
        if (retryWake) state.retryWake = retryWake
        const signal = retryWake ? AbortSignal.any([state.abort.signal, retryWake.signal]) : state.abort.signal
        try {
          await delay(wait, undefined, { signal })
        } catch {
          if (state.abort.signal.aborted) return
          if (state.woken) {
            state.woken = false
            attempts = 0
            continue
          }
          return
        } finally {
          if (state.retryWake === retryWake) state.retryWake = undefined
          state.retryAt = undefined
        }
      }
    }
  }
  async close(): Promise<void> {
    this.stopped = true
    clearInterval(this.timer)
    const checking = this.checking
    checking?.abort.abort()
    const states = [...this.nodes.values()]
    // Depart cleanly before revoking dial leases so a restarting Host can immediately reclaim its route without a 20s wait.
    const activeControls = states
      .map(state => state.control)
      .filter((control): control is RelayControl => Boolean(control && !control.isClosed() && typeof control.depart === 'function'))
    if (activeControls.length > 0) {
      let timer: ReturnType<typeof setTimeout> | undefined
      await Promise.race([
        Promise.allSettled(activeControls.map(control => Promise.resolve().then(() => control.depart(1)))),
        new Promise<void>(resolve => {
          timer = setTimeout(resolve, 400)
          timer.unref()
        }),
      ])
      if (timer) clearTimeout(timer)
    }
    for (const abort of this.dialLeases.values()) abort.abort()
    for (const state of states) {
      state.abort.abort()
      state.control?.close()
    }
    await Promise.allSettled([
      ...states.map(state => state.done),
      ...this.retiring.values(),
      ...(checking ? [checking.done] : []),
      this.resumeWrite,
    ])
    this.nodes.clear()
    this.resumeTokens.clear()
    this.resolvedCache.clear()
  }
}
