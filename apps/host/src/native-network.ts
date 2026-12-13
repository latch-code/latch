import { AppError } from '@latch-code/sdk'
import { createSocket } from 'node:dgram'
import { isIP } from 'node:net'
import { nodeCrypto } from '@latch-code/link-client'
import {
  equal,
  gatewayHash,
  isDiscoveryPeer,
  isPrivateDiscoveryAddress,
  mdnsDigest,
  parseIp,
  sameSubnet,
  UTC_DAY,
  type NativeLanAddress,
} from '@latch-code/link-wire'
import { sha256Hex, canonicalJson } from '@latch-code/core/node-kit'
import type { LocalNetworkAccess } from '@latch-code/protocol'
import type { AuditLog } from './audit.ts'
import { base32 } from './crypto.ts'
import type { NativeOpening } from './native.ts'
import { NativeNetworks, knownNetworkHash, knownTetherHash } from './native-networks.ts'
import {
  NativeNetworkChangedError,
  networkSnapshotSchema,
  type NativeNetworkBackend,
  type NativeNetworkInterface,
  type NativeNetworkSnapshot,
  type NativeNetworkService,
} from './native-network-backend.ts'
import { RelayProfiles, secretBytes, type NativeDirect } from './relay/profiles.ts'

/** A proven network to remember, a routed connection requiring a code comparison, or refusal. */
export type NativePairingProof = string | { compareCode: true } | false

interface NetworkOptions {
  profiles: RelayProfiles
  audit: AuditLog
  networks: NativeNetworks
  backend(): Promise<NativeNetworkBackend>
  direct(): { host: string; port: number } | null
  pairing(): boolean
  discoveryReady(): boolean
  synchronizeDiscovery?(): Promise<void>
  now?(): number
  automatic?(): boolean
  rebind?(snapshot: NativeNetworkSnapshot): Promise<void>
  /** Closes a listener nobody wants, which must not wait for the network component. */
  release?(): Promise<void>
  /** Makes the system resolve the LAN router's hardware address; by default one datagram to it from the LAN address. */
  wake?(gateway: string, local: string): Promise<void>
  /** Called when the OS reports a network interface change (e.g. Wi-Fi reconnect after wake). */
  onNetworkChange?(): void
}

/**
 * One byte to the router's discard port, from the LAN address, then a moment for the answer. The system only knows a
 * neighbour it has talked to, and a Mac whose default route is another interface (a cable beside Wi-Fi, a hotspot
 * joined for pairing) never talks to this LAN's router.
 */
async function wakeGateway(gateway: string, local: string): Promise<void> {
  const family = isIP(gateway)
  if (!family || family !== isIP(local)) return
  await new Promise<void>(resolve => {
    const socket = createSocket(family === 4 ? 'udp4' : 'udp6')
    let done = false
    const finish = () => {
      if (done) return
      done = true
      try {
        socket.close()
      } catch {
        // Already closed.
      }
      resolve()
    }
    socket.once('error', finish)
    socket.bind(0, local, () => socket.send(new Uint8Array(1), 9, gateway, () => setTimeout(finish, 150).unref()))
    setTimeout(finish, 1000).unref()
  })
}
function physical(row: NativeNetworkInterface): boolean {
  return row.kind !== 'tunnel' && /^en[0-9]+$/u.test(row.name) && isPrivateDiscoveryAddress(row.address)
}
function sameIp(a: string, b: string): boolean {
  try {
    const x = parseIp(a),
      y = parseIp(b)
    return x.family === y.family && equal(x.bytes, y.bytes)
  } catch {
    return false
  }
}
function linkLocal(address: string): boolean {
  const ip = parseIp(address)
  return ip.family === 4 ? ip.bytes[0] === 169 && ip.bytes[1] === 254 : ip.bytes[0] === 254 && (ip.bytes[1]! & 192) === 128
}

/** Cross-subnet comparison is limited to RFC 1918 and IPv6 ULA on both ends. */
function routedPrivateFamily(address: string): 4 | 6 | undefined {
  if (!isPrivateDiscoveryAddress(address)) return undefined
  const ip = parseIp(address)
  if (ip.family === 6) return (ip.bytes[0]! & 254) === 252 ? 6 : undefined
  return [10, 172, 192].includes(ip.bytes[0]!) ? 4 : undefined
}

/**
 * A logical auto setting remains stable while the bound address follows this snapshot. No wildcard or tunnel is chosen.
 * An iPhone sharing its connection over the cable comes first: the one listener goes where the phone in hand can reach
 * it, and phones on the Wi‑Fi use their relay while the cable is in. Then Wi‑Fi before a wired port: a phone joins a
 * Wi‑Fi (a Mac on its Personal Hotspot included), never the Mac's cable, and a wired network is often another subnet
 * the phone cannot reach. The bound address is kept only while nothing of a better kind is up, so a Mac that started
 * on its wired port moves to Wi‑Fi once that comes up. Nothing about the cable grants a scope.
 */
export function selectAutoDirect(
  snapshot: NativeNetworkSnapshot,
  config: NativeDirect,
  current: NativeDirect | null,
): NativeDirect | undefined {
  if (config.host !== 'auto') return config
  const all = snapshot.interfaces
      .filter(row => physical(row) && !linkLocal(row.address))
      .toSorted((a, b) => parseIp(a.address).family - parseIp(b.address).family || a.index - b.index || a.address.localeCompare(b.address)),
    tethers = all.filter(row => row.tether),
    wifi = all.filter(row => row.kind === 'wifi'),
    choices = tethers.length > 0 ? tethers : wifi.length > 0 ? wifi : all
  const selected = choices.find(row => current && sameIp(row.address, current.host)) ?? choices[0]
  return selected ? { host: selected.address, port: config.port || current?.port || 0 } : undefined
}

/** Owns system observations and discovery; a confirmed logical setting owns binding. Proximity never grants a scope. */
export class NativeNetwork {
  private backend: NativeNetworkBackend | undefined
  private opening: Promise<void> | undefined
  private snapshot: NativeNetworkSnapshot | undefined
  private book: NativeLanAddress[] = []
  private generation = 0
  private published = ''
  private readonly remove: Array<() => void> = []
  private readonly timer: ReturnType<typeof setInterval>
  private operation: Promise<void> | undefined
  private dirty = false
  private stopping = false
  private retryAt = 0
  private failures = 0
  private readonly proofs = new Set<NativeOpening>()
  private readonly pairingProofs = new Set<NativeOpening>()
  private pairingQueue: Promise<unknown> = Promise.resolve()
  private readonly routers = new Map<string, { epoch: string; hash: string; at: number }>()
  /** The helper's last word on Local Network access; `denied` holds until it reports `ready`. */
  private access: 'unknown' | 'allowed' | 'denied' = 'unknown'
  /** Whether the bound non-cable interface's router showed its hardware address on the last pass. */
  private table: 'unknown' | 'visible' | 'hidden' = 'unknown'
  constructor(private readonly options: NetworkOptions) {
    this.timer = setInterval(() => this.reconcile(), 1000)
    this.timer.unref()
    this.reconcile()
  }
  private now(): number {
    return this.options.now?.() ?? Date.now()
  }
  lan(): NativeLanAddress[] {
    return this.book.map(row => ({ ...row, gatewayHash: new Uint8Array(row.gatewayHash) }))
  }
  invalidate(): void {
    this.generation++
    if (this.backend && this.snapshot) void this.backend.publish([], this.snapshot.epoch).catch(() => {})
    this.book = []
    this.published = ''
    this.routers.clear()
    this.reconcile()
  }
  /** Clears transient retry backoff after Mac wake so interface discovery and binding recover at once. */
  wake(): void {
    this.retryAt = 0
    this.failures = 0
    this.reconcile()
  }
  reconcile(): void {
    if (this.stopping) return
    if (this.operation) {
      this.dirty = true
      return
    }
    this.dirty = false
    this.operation = this.refresh()
      .then(() => {
        this.failures = 0
      })
      .catch(async error => {
        if (error instanceof NativeNetworkChangedError) {
          // The helper is debouncing a fresh OS network change; keep it alive so its `network` event and wake arrive.
          this.published = ''
          return
        }
        this.book = []
        this.published = ''
        const backoff = [1_000, 2_000, 5_000, 15_000, 30_000][Math.min(this.failures++, 4)]!
        this.retryAt = this.now() + backoff
        await this.disconnect()
      })
      .finally(() => {
        this.operation = undefined
        if (this.dirty) this.reconcile()
      })
  }
  private async disconnect(): Promise<void> {
    const backend = this.backend
    this.backend = undefined
    this.snapshot = undefined
    for (const remove of this.remove.splice(0)) remove()
    await backend?.close()
  }
  /** The neighbour entries for `source`, asking the router to show itself when the system has not met it yet. */
  private async neighbours(backend: NativeNetworkBackend, row: NativeNetworkInterface, source: string, epoch: string) {
    let observed = await backend.neighbors(row.index, source)
    for (let attempt = 0; attempt < 2 && row.gateway && !observed.gatewayMac && observed.epoch === epoch && !this.stopping; attempt++) {
      await (this.options.wake ?? wakeGateway)(row.gateway, row.address).catch(() => {})
      observed = await backend.neighbors(row.index, source)
    }
    return observed
  }
  private rows(): NativeNetworkInterface[] {
    const direct = this.options.direct()
    return direct ? (this.snapshot?.interfaces ?? []).filter(row => physical(row) && sameIp(row.address, direct.host)) : []
  }
  currentEpoch(): string | undefined {
    return this.snapshot?.epoch
  }
  /**
   * macOS Local Network access as far as this Host can tell; undefined before anything is bound or observed. `denied`:
   * the helper's Bonjour registration was refused. `unreadable`: a bound Wi‑Fi or wired interface's router shows no
   * hardware address even after being asked, which is how the neighbour table looks to a process without access.
   */
  localNetwork(): LocalNetworkAccess | undefined {
    if (!this.options.direct() || !this.snapshot) return undefined
    if (this.access === 'denied') return 'denied'
    if (this.table === 'hidden') return 'unreadable'
    return this.access === 'allowed' || this.table === 'visible' ? 'allowed' : undefined
  }
  /** Whether the bound address is on an iPhone's USB hotspot, for the sheet's label only. */
  cable(): boolean {
    return this.rows().some(row => row.tether === true)
  }
  async resolveDirect(config: NativeDirect | null, current: NativeDirect | null): Promise<NativeDirect | undefined> {
    if (!config) return undefined
    if (config.host !== 'auto') return config
    try {
      await this.connect()
      if (!this.snapshot || this.stopping) throw new Error('Network unavailable')
      return selectAutoDirect(this.snapshot, config, current)
    } catch {
      throw new AppError(503, 'native-network-unavailable', '手机连接组件不可用，请更新并重新构建 Latch 后重试')
    }
  }
  private connect(): Promise<void> {
    if (this.stopping) return Promise.reject(new Error('Network stopped'))
    if (this.opening) return this.opening
    if (this.backend && this.snapshot) return Promise.resolve()
    this.opening = (async () => {
      const backend = await this.options.backend()
      if (this.stopping) {
        await backend.close()
        return
      }
      this.backend = backend
      this.remove.push(
        backend.onChange(snapshot => {
          this.snapshot = networkSnapshotSchema.parse(snapshot)
          this.retryAt = 0
          this.failures = 0
          this.access = 'unknown'
          this.table = 'unknown'
          this.invalidate()
          this.options.onNetworkChange?.()
        }),
        backend.onStatus(status => {
          // A refusal for want of Local Network access does not end by retrying: the helper waits for access and says
          // `ready`, and only then does the Host publish again. Invalidating here would publish into the same refusal.
          if (status === 'denied') {
            this.access = 'denied'
            return
          }
          if (status === 'ready') {
            const was = this.access
            this.access = 'allowed'
            if (was === 'denied') {
              this.retryAt = 0
              this.invalidate()
            }
            return
          }
          if (status === 'blocked' || status === 'conflict') {
            this.retryAt = this.now() + 30_000
            this.invalidate()
          }
        }),
      )
      const generation = this.generation,
        snapshot = await backend.snapshot()
      if (generation === this.generation) this.snapshot = snapshot
    })()
      .catch(async error => {
        await this.disconnect()
        throw error
      })
      .finally(() => {
        this.opening = undefined
      })
    return this.opening
  }
  private async refresh(): Promise<void> {
    let direct = this.options.direct()
    const automatic = this.options.automatic?.() === true
    if (!automatic && (!direct || !isIP(direct.host) || !isPrivateDiscoveryAddress(direct.host))) {
      this.book = []
      this.published = ''
      await this.disconnect()
      return
    }
    if (automatic) await this.options.release?.()
    if (this.now() < this.retryAt) return
    await this.connect()
    const before = this.snapshot
    if (automatic && before) await this.options.rebind?.(before)
    if (before !== this.snapshot || this.stopping) return
    direct = this.options.direct()
    if (!direct || !isIP(direct.host) || !isPrivateDiscoveryAddress(direct.host)) {
      this.book = []
      this.published = ''
      if (this.backend && this.snapshot) await this.backend.publish([], this.snapshot.epoch)
      return
    }
    const backend = this.backend,
      snapshot = this.snapshot,
      generation = this.generation
    if (!backend) return
    if (!snapshot) return
    if (!this.options.discoveryReady()) {
      this.book = []
      this.published = ''
      await backend.publish([], snapshot.epoch)
      await this.options.synchronizeDiscovery?.()
      if (this.options.discoveryReady()) this.dirty = true
      return
    }
    const state = this.options.profiles.snapshot(),
      key = secretBytes(state.discoveryKey),
      day = Math.floor(this.now() / 1000 / UTC_DAY)
    const instance = base32(await mdnsDigest(nodeCrypto, key, day)).slice(0, 12),
      alternate = base32(await mdnsDigest(nodeCrypto, key, day, true)).slice(0, 12)
    const services: NativeNetworkService[] = [],
      book: NativeLanAddress[] = []
    let table: 'unknown' | 'visible' | 'hidden' = 'unknown'
    for (const row of this.rows()) {
      if (!row.gateway) {
        if (this.options.pairing()) services.push({ index: row.index, port: direct.port, instance, alternate, addresses: [row.address] })
        continue
      }
      let cached = this.routers.get(`${row.index}:${row.address}`)
      if (!cached || cached.epoch !== snapshot.epoch || this.now() - cached.at >= 30_000) {
        const neighbor = await this.neighbours(backend, row, row.address, snapshot.epoch)
        if (neighbor.epoch !== snapshot.epoch) return
        cached =
          neighbor.gatewayMac && neighbor.gateway && sameIp(neighbor.gateway, row.gateway)
            ? { epoch: snapshot.epoch, at: this.now(), hash: knownNetworkHash(row, neighbor.gatewayMac) }
            : undefined
        if (cached) this.routers.set(`${row.index}:${row.address}`, cached)
        else this.routers.delete(`${row.index}:${row.address}`)
      }
      // The cable needs no neighbour table for a hidden router to mean anything: see `proveNeighbour`.
      if (row.tether !== true) table = cached ? 'visible' : table === 'visible' ? 'visible' : 'hidden'
      // A cable hotspot known by its subnet alone (proven without the table) advertises without the router's MAC too.
      if (
        this.options.pairing()
        || (cached && this.options.networks.has(cached.hash))
        || (row.tether === true && this.options.networks.has(knownTetherHash(row)))
      )
        services.push({ index: row.index, port: direct.port, instance, alternate, addresses: [row.address] })
      if (!linkLocal(row.address))
        book.push({
          address: row.address,
          kind: row.kind,
          port: direct.port,
          prefixLength: row.prefixLength,
          gatewayHash: await gatewayHash(nodeCrypto, row.address, row.prefixLength, row.gateway),
        })
    }
    if (generation === this.generation) this.table = table
    if (
      this.stopping
      || generation !== this.generation
      || !this.options.discoveryReady()
      || this.options.profiles.snapshot().discoveryKey !== state.discoveryKey
    )
      return
    const fingerprint = sha256Hex(canonicalJson({ epoch: snapshot.epoch, services }))
    if (fingerprint !== this.published) {
      await backend.publish(services, snapshot.epoch)
      if (generation !== this.generation || this.stopping) return
      this.published = fingerprint
    }
    this.book = book.slice(0, 8)
  }
  async nearby(opening: NativeOpening, phoneGatewayHash: Uint8Array, recheck: () => void): Promise<boolean> {
    recheck()
    if (this.proofs.has(opening) || this.proofs.size >= 2) return false
    this.proofs.add(opening)
    try {
      return await this.proveNearby(opening, phoneGatewayHash, recheck)
    } finally {
      this.proofs.delete(opening)
    }
  }
  /** A nearby phone proves its network. A routed phone must compare a code and proves no network. */
  async pairingNearby(opening: NativeOpening, phoneGatewayHash: Uint8Array | undefined, compareCode = false): Promise<NativePairingProof> {
    if (this.pairingProofs.has(opening) || this.pairingProofs.size >= 16) return false
    this.pairingProofs.add(opening)
    // One at a time: the holder of a QR cannot use up the helper's request slots before the real phone's proof.
    const proof = this.pairingQueue.then(async (): Promise<NativePairingProof> => {
      if (opening.listener.listener !== 'native-direct' || !opening.pairing || !opening.localAddress) return false
      await this.connect()
      if (!this.snapshot || this.stopping) return false
      const row = this.rows().find(item => sameIp(item.address, opening.localAddress!))
      if (!row) return false
      const routedFamily = compareCode ? routedPrivateFamily(opening.source) : undefined
      if (
        routedFamily !== undefined
        && routedPrivateFamily(row.address) === routedFamily
        && !sameSubnet(opening.source, row.address, row.prefixLength)
        && !this.snapshot.interfaces.some(item => sameIp(item.address, opening.source))
      )
        return { compareCode: true }
      return phoneGatewayHash ? ((await this.proveNeighbour(opening, phoneGatewayHash, true)) ?? false) : false
    })
    this.pairingQueue = proof.then(
      () => {},
      () => {},
    )
    try {
      return await proof
    } catch {
      return false
    } finally {
      this.pairingProofs.delete(opening)
    }
  }
  /** Marks a network known, once a phone proven on it has actually paired. Never blocks that pairing. */
  async remember(networkHash: string): Promise<void> {
    if (this.options.networks.has(networkHash)) return
    await this.options.audit.append({
      action: 'native.network.remembered',
      actor: { listener: 'native-direct', via: 'http' },
      detail: { networkHash },
    })
    await this.options.networks.remember(networkHash)
    this.reconcile()
  }
  private async proveNearby(opening: NativeOpening, phoneGatewayHash: Uint8Array, recheck: () => void): Promise<boolean> {
    const networkHash = await this.proveNeighbour(opening, phoneGatewayHash, false, recheck)
    if (!networkHash) return false
    const generation = this.generation,
      epoch = this.snapshot?.epoch
    if (!this.options.networks.has(networkHash)) {
      await this.options.audit.append({
        action: 'native.network.remembered',
        actor: { deviceId: opening.deviceId, listener: opening.listener.listener, via: 'http' },
        detail: { networkHash },
      })
      recheck()
      if (generation !== this.generation || this.stopping) return false
      await this.options.networks.remember(networkHash)
    }
    recheck()
    if (this.stopping || generation !== this.generation || this.snapshot?.epoch !== epoch) return false
    this.reconcile()
    return true
  }
  /** The neighbour evidence for this socket: the known-network hash it proves, or undefined. */
  private async proveNeighbour(
    opening: NativeOpening,
    phoneGatewayHash: Uint8Array,
    pairing: boolean,
    recheck: () => void = () => {},
  ): Promise<string | undefined> {
    recheck()
    if (opening.listener.listener !== 'native-direct' || !opening.localAddress) return undefined
    if (!this.backend || !this.snapshot) return undefined
    const backend = this.backend,
      snapshot = this.snapshot,
      generation = this.generation
    const own = snapshot.interfaces.map(row => row.address),
      row = this.rows().find(
        item => sameIp(item.address, opening.localAddress!) && isDiscoveryPeer(opening.source, item.address, item.prefixLength, own),
      )
    if (!row?.gateway || phoneGatewayHash.byteLength !== 32) return undefined
    const expected = await gatewayHash(nodeCrypto, row.address, row.prefixLength, row.gateway)
    if (!equal(expected, phoneGatewayHash)) return undefined
    let observed
    try {
      observed = await this.neighbours(backend, row, opening.source, snapshot.epoch)
    } catch (error) {
      if (error instanceof NativeNetworkChangedError) return undefined
      throw error
    }
    recheck()
    if (this.stopping || generation !== this.generation || observed.epoch !== snapshot.epoch || this.snapshot?.epoch !== snapshot.epoch)
      return undefined
    // An iPhone sharing its connection over the cable is that cable's gateway, and the only device that can be: the USB
    // interface is a point-to-point link to it, and the phone routes but does not forward inbound traffic to the Mac, so
    // a socket from the gateway's own address on it is the phone in hand. Its hotspot clients (Wi‑Fi, Bluetooth, another
    // cable) keep their own addresses and fall through to the neighbour rule below. This needs no neighbour table, which
    // macOS hides from a process without Local Network access (a Host started under pnpm or fnm), so it holds for daily
    // proximity as for pairing. The network is named by its subnet alone (`knownTetherHash`): every iPhone hotspot shares
    // it, so knowing it only means advertising anonymous names on that cable; authentication is unchanged.
    if (row.tether === true && sameIp(opening.source, row.gateway) && (!observed.gateway || sameIp(observed.gateway, row.gateway))) {
      this.routers.delete(`${row.index}:${row.address}`)
      return knownTetherHash(row)
    }
    if (!observed.peerMac || !observed.gatewayMac || !observed.gateway || !sameIp(observed.gateway, row.gateway)) return undefined
    // A router forwarding traffic shows up with its own MAC. Only pairing lets that through, and only for its own IP.
    if (observed.peerMac === observed.gatewayMac && !(pairing && sameIp(opening.source, observed.gateway))) return undefined
    this.routers.delete(`${row.index}:${row.address}`)
    return knownNetworkHash(row, observed.gatewayMac)
  }
  async close(): Promise<void> {
    this.stopping = true
    this.generation++
    clearInterval(this.timer)
    this.book = []
    for (const remove of this.remove.splice(0)) remove()
    await this.backend?.close()
    await this.opening?.catch(() => {})
    await this.operation
    this.backend = undefined
  }
}
