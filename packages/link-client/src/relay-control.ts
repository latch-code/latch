import { setTimeout as delay } from 'node:timers/promises'
import {
  encodeMessage,
  attachMac,
  denyBatchDigest,
  equal,
  hex,
  registrationInput,
  registrationMac,
  routeId,
  type PaddingMode,
  type RelayMessage,
  type RelayTransportProfile,
} from '@latch-code/link-wire'
import { solveRegistrationWork } from './registration-work.ts'
import { nodeCrypto } from './crypto.ts'
import { openRelay, RelayTunnel, type RelayEndpoint } from './tunnel.ts'
import { RelayClosed, type RelaySocket } from './websocket.ts'

const ZERO_8 = new Uint8Array(8)
type Registered = Extract<RelayMessage, { type: 'registered' }>
type Open = Extract<RelayMessage, { type: 'open' }>
type DenyAck = Extract<RelayMessage, { type: 'deny-ack' }>
export interface RelaySetup {
  stream: RelayTunnel
  passTag: Uint8Array
  routeId: Uint8Array
  profile?: RelayTransportProfile
  /** Called after native authentication settles; close also releases the bounded setup slot. */
  finishSetup(): void
}
/** One control socket, one receive pump, at most eight route memberships and eight queued/authenticating opens. */
export class RelayControl {
  readonly closed: Promise<Error>
  readonly permitted: () => boolean
  readonly supportsDataStandby: boolean
  private resolveClosed!: (error: Error) => void
  private readonly peer: RelaySocket
  private readonly markGood: () => void
  private readonly options: RelayEndpoint & { registrationToken?: Uint8Array }
  private readonly nonce: Uint8Array
  /** Milliseconds from HELLO to the node's challenge on this connection: the Host's nearest-region measurement. */
  readonly roundTripMs: number
  private readonly routes = new Map<string, Registered>()
  private readonly opens: Open[] = []
  private readonly readySetups: RelaySetup[] = []
  private readonly waiters: Array<{ resolve(value: Open | RelaySetup): void; reject(error: Error): void }> = []
  private readonly attaching = new Set<RelaySocket>()
  private readonly pendingData = new AbortController()
  private standbyRouteHex?: string
  private standbyLoop?: {
    routeHex: string
    abort: AbortController
    socket?: RelaySocket
    retryWake?: AbortController
  }
  private readonly denials = new Map<
    string,
    {
      promise: Promise<DenyAck>
      resolve(value: DenyAck): void
      reject(error: Error): void
      count: number
      timer: ReturnType<typeof setTimeout>
    }
  >()
  private registration?: {
    routeId: Uint8Array
    packet: Uint8Array
    abort: AbortController
    challenged: boolean
    proofSent: boolean
    proofSending: boolean
    reply?: Registered
    work?: Promise<Uint8Array>
    resolve(value: Registered): void
    reject(error: Error): void
    timer: ReturnType<typeof setTimeout>
  }
  private queue = Promise.resolve()
  private queuedRegistrations = 0
  private setups = 0
  private failure?: Error
  private openWindow = Date.now()
  private openCount = 0
  private constructor(
    peer: RelaySocket,
    options: RelayEndpoint & { registrationToken?: Uint8Array },
    nonce: Uint8Array,
    roundTripMs: number,
    permitted: () => boolean,
    markGood: () => void,
  ) {
    this.markGood = markGood
    this.peer = peer
    this.supportsDataStandby = peer.supportsDataStandby
    this.options = options
    this.nonce = nonce
    this.roundTripMs = roundTripMs
    this.permitted = permitted
    this.closed = new Promise(resolve => {
      this.resolveClosed = resolve
    })
    void this.receive()
  }
  static async connect(
    options: RelayEndpoint & { registrationToken?: Uint8Array; signal?: AbortSignal; guardWrites?: () => boolean },
  ): Promise<RelayControl> {
    const started = performance.now()
    const { peer, hello, permitted, markGood } = await openRelay(options, 'host', options.signal, options.guardWrites)
    try {
      if (!hello || (hello.requiresToken && options.registrationToken?.length !== 32)) throw new Error('Relay challenge rejected')
      return new RelayControl(peer, options, hello.nonce, performance.now() - started, permitted, markGood)
    } catch (error) {
      peer.close()
      throw error
    }
  }
  private fail(error: Error): void {
    if (this.failure) return
    this.failure = error
    this.pendingData.abort()
    let stopping = Promise.resolve()
    for (const pending of this.denials.values()) {
      clearTimeout(pending.timer)
      pending.reject(error)
    }
    this.denials.clear()
    if (this.registration) {
      clearTimeout(this.registration.timer)
      const pending = this.registration
      this.registration = undefined
      pending.abort.abort()
      stopping =
        pending.work?.then(
          () => {},
          () => {},
        ) ?? Promise.resolve()
      void stopping.then(() => pending.reject(error))
    }
    for (const waiter of this.waiters.splice(0)) waiter.reject(error)
    this.opens.length = 0
    for (const setup of this.readySetups.splice(0)) setup.stream.destroy()
    this.stopStandby()
    for (const peer of this.attaching) peer.close()
    this.attaching.clear()
    this.peer.close()
    void stopping.then(() => this.resolveClosed(error))
  }
  close(): void {
    this.fail(new RelayClosed(1000))
  }
  isClosed(): boolean {
    return this.failure !== undefined
  }
  /** Actively tests the control and any parked standby DATA socket after sleep or a network switch. */
  probe(timeoutMs = 5_000): void {
    if (this.failure) return
    this.peer.probe(timeoutMs)
    this.standbyLoop?.socket?.probe(timeoutMs)
    this.standbyLoop?.retryWake?.abort()
  }
  setCoverMode(mode: PaddingMode): void {
    this.options.coverMode = mode
    if (mode !== 'adaptive') this.stopStandby()
    else if (this.standbyRouteHex) this.syncStandby()
  }
  setStandbyRoute(routeId?: Uint8Array): void {
    this.standbyRouteHex = routeId ? hex(routeId) : undefined
    this.syncStandby()
  }
  private stopStandby(): void {
    const active = this.standbyLoop
    if (!active) return
    this.standbyLoop = undefined
    active.abort.abort()
    active.retryWake?.abort()
    active.socket?.close()
  }
  private syncStandby(): void {
    const desired =
      !this.failure
      && this.supportsDataStandby
      && (this.options.coverMode ?? 'strict') === 'adaptive'
      && this.standbyRouteHex
      && this.routes.has(this.standbyRouteHex)
        ? this.standbyRouteHex
        : undefined
    if (!desired) {
      this.stopStandby()
      return
    }
    if (this.standbyLoop?.routeHex === desired) return
    this.stopStandby()
    const loop: NonNullable<RelayControl['standbyLoop']> = { routeHex: desired, abort: new AbortController() }
    this.standbyLoop = loop
    void this.maintainStandby(loop)
  }
  private async maintainStandby(loop: NonNullable<RelayControl['standbyLoop']>): Promise<void> {
    let attempts = 0
    while (!this.failure && this.standbyLoop === loop && !loop.abort.signal.aborted && this.routes.has(loop.routeHex)) {
      if (this.opens.length + this.readySetups.length + this.setups >= 8) {
        try {
          await delay(250, undefined, { signal: loop.abort.signal })
        } catch {
          return
        }
        continue
      }
      let data: RelaySocket | undefined
      try {
        const route = this.routes.get(loop.routeHex)
        if (!route) return
        data = (
          await openRelay(
            { ...this.options, profile: 'outer-pad-v2', coverMode: 'adaptive' },
            'data',
            AbortSignal.any([this.pendingData.signal, loop.abort.signal]),
          )
        ).peer
        if (this.failure || this.standbyLoop !== loop || loop.abort.signal.aborted) {
          data.close()
          return
        }
        const nonce = nodeCrypto.random(16)
        await data.send({
          type: 'attach',
          routeId: route.routeId,
          connection: ZERO_8,
          nonce,
          mac: await attachMac(nodeCrypto, route.token, route.routeId, ZERO_8, nonce),
        })
        const attached = await data.receive(5000)
        if (attached.type !== 'attached') throw new Error('Relay standby attach refused')
        loop.socket = data
        attempts = 0
        const spliced = await data.receive(0)
        loop.socket = undefined
        if (
          spliced.type !== 'spliced'
          || this.failure
          || this.standbyLoop !== loop
          || loop.abort.signal.aborted
          || !this.routes.has(loop.routeHex)
          || this.opens.length + this.readySetups.length + this.setups >= 8
        ) {
          data.close()
          continue
        }
        const handedOff = data
        data = undefined
        const stream = new RelayTunnel(handedOff)
        let finished = false
        const finishSetup = () => {
          if (finished) return
          finished = true
          this.setups--
          stream.off('close', finishSetup)
        }
        const setup: RelaySetup = {
          stream,
          passTag: spliced.passTag,
          routeId: route.routeId,
          profile: 'outer-pad-v2',
          finishSetup,
        }
        const waiter = this.waiters.shift()
        if (waiter) {
          this.setups++
          stream.once('close', finishSetup)
          waiter.resolve(setup)
        } else {
          const dropQueued = () => {
            const at = this.readySetups.indexOf(setup)
            if (at >= 0) this.readySetups.splice(at, 1)
          }
          stream.once('close', dropQueued)
          ;(setup as RelaySetup & { detachQueue?: () => void }).detachQueue = () => stream.off('close', dropQueued)
          this.readySetups.push(setup)
        }
      } catch {
        loop.socket = undefined
        data?.close()
        if (this.failure || this.standbyLoop !== loop || loop.abort.signal.aborted || !this.routes.has(loop.routeHex)) return
        const waitMs = Math.min(30_000, 1000 * 2 ** Math.min(attempts++, 5))
        const retryWake = new AbortController()
        loop.retryWake = retryWake
        try {
          await delay(waitMs, undefined, { signal: AbortSignal.any([loop.abort.signal, retryWake.signal]) })
        } catch {
          if (loop.abort.signal.aborted) return
          attempts = 0
        } finally {
          if (loop.retryWake === retryWake) loop.retryWake = undefined
        }
      }
    }
  }
  private finishRegistration(pending: NonNullable<RelayControl['registration']>, message: Registered): void {
    if (this.failure || this.registration !== pending) return
    this.registration = undefined
    pending.abort.abort()
    clearTimeout(pending.timer)
    this.routes.set(hex(message.routeId), message)
    // A registered route: this origin is the one to try first next time.
    this.markGood()
    pending.resolve(message)
  }
  private async receive(): Promise<void> {
    try {
      for (;;) {
        const message = await this.peer.receive(0)
        if (message.type === 'registration-work') {
          const pending = this.registration
          if (!pending || pending.challenged || !equal(pending.routeId, message.routeId)) throw new Error('Unexpected relay work challenge')
          pending.challenged = true
          const nonce = message.nonce.slice()
          const work = solveRegistrationWork({
            relayId: this.options.relayId,
            helloNonce: this.nonce,
            workNonce: nonce,
            register: pending.packet,
            bits: message.bits,
            signal: pending.abort.signal,
          })
          pending.work = work
          void work
            .then(async solution => {
              if (this.failure || this.registration !== pending || pending.abort.signal.aborted) return
              pending.proofSending = true
              await this.peer.send({ type: 'registration-proof', routeId: pending.routeId, nonce, solution })
              if (this.failure || this.registration !== pending || pending.abort.signal.aborted) return
              pending.proofSending = false
              pending.proofSent = true
              if (pending.reply) this.finishRegistration(pending, pending.reply)
            })
            .catch(() => this.fail(new Error('Relay registration work unavailable')))
        } else if (message.type === 'registered') {
          const pending = this.registration
          if (!pending || !equal(pending.routeId, message.routeId)) throw new Error('Unexpected relay registration response')
          if (pending.challenged && !pending.proofSent) {
            if (!pending.proofSending || pending.reply) throw new Error('Unexpected early relay registration response')
            pending.reply = message
          } else this.finishRegistration(pending, message)
        } else if (message.type === 'deny-ack') {
          const key = `${hex(message.routeId)}:${hex(message.digest)}`,
            pending = this.denials.get(key)
          if (!pending || message.count < pending.count) throw new Error('Unexpected relay DENY acknowledgement')
          this.denials.delete(key)
          clearTimeout(pending.timer)
          pending.resolve(message)
        } else if (message.type === 'open') {
          const now = Date.now()
          if (now - this.openWindow >= 1000) {
            this.openWindow = now
            this.openCount = 0
          }
          if (++this.openCount > 16) throw new Error('Relay OPEN rate limit')
          if (!this.routes.has(hex(message.routeId))) continue
          if (this.opens.length + this.readySetups.length + this.setups >= 8) continue
          const waiter = this.waiters.shift()
          if (waiter) {
            this.setups++
            waiter.resolve(message)
          } else this.opens.push(message)
        } else if (message.type === 'goaway') {
          // Only this node's retry owner sees this hint; it cannot affect identities or other candidates.
          throw new RelayClosed(4300)
        } else throw new Error('Unexpected relay control message')
      }
    } catch (error) {
      this.fail(error instanceof RelayClosed ? error : new Error('Relay control unavailable'))
    }
  }
  register(input: { routeKey: Uint8Array; day: number; previous?: Uint8Array; alternate: boolean }): Promise<Registered> {
    if (this.queuedRegistrations >= 8) return Promise.reject(new Error('Relay registration queue limit'))
    this.queuedRegistrations++
    const result = this.queue.then(async () => {
      if (this.failure) throw this.failure
      const routePub = await nodeCrypto.publicKey(input.routeKey),
        id = await routeId(nodeCrypto, routePub)
      if (this.routes.size >= 8 && !this.routes.has(hex(id))) throw new Error('Relay route membership limit')
      const signed = registrationInput(this.options.relayId, this.nonce, input.day, routePub)
      const signature = await nodeCrypto.sign(input.routeKey, signed),
        regMac = this.options.registrationToken
          ? await registrationMac(nodeCrypto, this.options.registrationToken, signed)
          : new Uint8Array(16)
      if (this.failure) throw this.failure
      const message: Extract<RelayMessage, { type: 'register' }> = {
        type: 'register',
        routePub,
        day: input.day,
        previous: input.previous?.slice() ?? new Uint8Array(32),
        signature,
        regMac,
        alternate: input.alternate,
      }
      const packet = encodeMessage(message)
      const pending = new Promise<Registered>((resolve, reject) => {
        const timer = setTimeout(() => this.fail(new Error('Relay registration timed out')), 15_000)
        timer.unref()
        this.registration = {
          routeId: id,
          packet,
          abort: new AbortController(),
          challenged: false,
          proofSent: false,
          proofSending: false,
          resolve,
          reject,
          timer,
        }
      })
      try {
        await this.peer.send(message)
      } catch {
        this.fail(new Error('Relay registration write failed'))
      }
      return pending
    })
    this.queue = result.then(
      () => {},
      () => {},
    )
    return result.finally(() => {
      this.queuedRegistrations--
    })
  }
  async deny(routeId: Uint8Array, tags: Uint8Array[]): Promise<DenyAck> {
    if (this.failure) throw this.failure
    if (!this.routes.has(hex(routeId))) throw new Error('Relay route not registered')
    const id = routeId.slice(),
      batch = tags.map(tag => tag.slice()),
      digest = await denyBatchDigest(nodeCrypto, id, batch),
      key = `${hex(id)}:${hex(digest)}`
    if (this.failure) throw this.failure
    const previous = this.denials.get(key)
    if (previous) return previous.promise
    if (this.denials.size >= 8) throw new Error('Relay DENY queue limit')
    let resolve!: (value: DenyAck) => void, reject!: (error: Error) => void
    const promise = new Promise<DenyAck>((done, failed) => {
      resolve = done
      reject = failed
    })
    const timer = setTimeout(() => this.fail(new Error('Relay DENY result unknown; retry the same batch')), 5000)
    timer.unref()
    this.denials.set(key, { promise, resolve, reject, count: new Set(batch.map(hex)).size, timer })
    // Install the acknowledgement waiter before writing; a fast relay may reply during send().
    void this.peer
      .send({ type: 'deny', routeId: id, tags: batch })
      .catch(() => this.fail(new Error('Relay DENY result unknown; retry the same batch')))
    return promise
  }
  async drop(routeId: Uint8Array): Promise<void> {
    if (this.failure) throw this.failure
    const key = hex(routeId)
    if (!this.routes.has(key)) return
    if (this.standbyRouteHex === key) this.setStandbyRoute(undefined)
    await this.peer.send({ type: 'drop', routeId })
    this.routes.delete(key)
    for (let index = this.opens.length - 1; index >= 0; index--) if (equal(this.opens[index]!.routeId, routeId)) this.opens.splice(index, 1)
    for (let index = this.readySetups.length - 1; index >= 0; index--) {
      const queued = this.readySetups[index] as (RelaySetup & { detachQueue?: () => void }) | undefined
      if (queued && equal(queued.routeId, routeId)) {
        this.readySetups.splice(index, 1)
        queued.detachQueue?.()
        queued.stream.destroy()
      }
    }
  }
  async depart(state: 1 | 2 | 3): Promise<void> {
    if (this.failure) return
    try {
      await this.peer.send({ type: 'depart', state })
    } finally {
      this.close()
    }
  }
  async accept(): Promise<RelaySetup> {
    if (this.failure) throw this.failure
    const ready = this.readySetups.shift() as (RelaySetup & { detachQueue?: () => void }) | undefined
    if (ready) {
      ready.detachQueue?.()
      this.setups++
      ready.stream.once('close', ready.finishSetup)
      return ready
    }
    let next: Open | RelaySetup | undefined = this.opens.shift()
    if (next) this.setups++
    else {
      if (this.waiters.length >= 8) throw new Error('Relay accept queue limit')
      next = await new Promise<Open | RelaySetup>((resolve, reject) => this.waiters.push({ resolve, reject }))
    }
    if ('stream' in next) return next
    const request = next
    let stream: RelayTunnel | undefined,
      finished = false
    const finishSetup = () => {
      if (finished) return
      finished = true
      this.setups--
      stream?.off('close', finishSetup)
    }
    let data: RelaySocket | undefined
    try {
      const route = this.routes.get(hex(request.routeId))
      if (!route || this.failure) throw new Error('Relay route unavailable')
      data = (
        await openRelay({ ...this.options, profile: request.profile, openId: hex(request.connection) }, 'data', this.pendingData.signal)
      ).peer
      this.attaching.add(data)
      if (this.failure) throw this.failure
      const nonce = nodeCrypto.random(16)
      await data.send({
        type: 'attach',
        routeId: route.routeId,
        connection: request.connection,
        nonce,
        mac: await attachMac(nodeCrypto, route.token, route.routeId, request.connection, nonce),
      })
      const attached = await data.receive(5000),
        spliced = await data.receive(5000)
      if (attached.type !== 'attached' || spliced.type !== 'spliced' || !equal(spliced.connection, request.connection))
        throw new Error('Relay attach refused')
      this.attaching.delete(data)
      stream = new RelayTunnel(data)
      stream.once('close', finishSetup)
      return { stream, passTag: spliced.passTag, routeId: route.routeId, profile: request.profile, finishSetup }
    } catch (error) {
      data?.close()
      if (data) this.attaching.delete(data)
      finishSetup()
      throw error
    }
  }
}
