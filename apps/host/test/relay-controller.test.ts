import { randomBytes } from 'node:crypto'
import { mkdir, mkdtemp, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { afterEach, expect, it, vi } from 'vitest'
import { CLOSE, hex, routeId, routeKey, UTC_DAY } from '@latch-code/link-wire'
import { nodeCrypto, RelayClosed, RelayControl, type RelayDialLease } from '@latch-code/link-client'
import { HostRelayController, type RelayControllerOptions } from '../src/relay/controller.ts'
import type { RelayProfile } from '../src/relay/profiles.ts'

const DAY = 20_800
vi.mock('node:timers/promises', { spy: true })
let controller: HostRelayController | undefined
afterEach(async () => {
  await controller?.close()
  controller = undefined
  vi.restoreAllMocks()
  vi.useRealTimers()
})

/** The controller against a node that records what it is sent, with one phone whose removal the phone acknowledged. */
async function denialsAt(seconds: number) {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(seconds * 1000)
  const seed = randomBytes(32),
    relayId = randomBytes(16)
  const profile: RelayProfile = {
    relayId: relayId.toString('hex'),
    url: 'https://relay.example/',
    spkiHash: randomBytes(32).toString('hex'),
    seeds: [`lrs1.${seed.toString('base64url')}`, `lrs1.${randomBytes(32).toString('base64url')}`],
    activeSlot: 0,
    rotationDay: 0,
    rotations: 0,
  }
  const denied: string[] = []
  let closed = false,
    stop!: (error: Error) => void
  const ended = new Promise<Error>(resolve => {
    stop = resolve
  })
  const control = {
    closed: ended,
    permitted: () => true,
    isClosed: () => closed,
    close() {
      closed = true
      stop(new Error('closed'))
    },
    register: async () => ({ token: randomBytes(32) }),
    deny: async (id: Uint8Array, tags: Uint8Array[]) => {
      denied.push(hex(id))
      return { count: tags.length }
    },
    accept: () => ended.then(error => Promise.reject(error)),
  }
  vi.spyOn(RelayControl, 'connect').mockResolvedValue(control as unknown as RelayControl)
  controller = new HostRelayController({
    profiles: { snapshot: () => ({ profiles: [profile] }), rotate: async () => {} },
    devices: {
      nativeReachable: () => true,
      nativeRevocations: () => [{ id: 'dev_removed', revokedAt: seconds * 1000, acknowledged: true }],
      nativeTransportCandidates: () => [],
    },
    audit: { append: async () => {} },
    resolve: async () => ({ address: '127.0.0.1', permitted: () => true }),
    accept: async () => {},
    closePaths() {},
  } as unknown as RelayControllerOptions)
  const route = async (day: number) =>
    hex(await routeId(nodeCrypto, await nodeCrypto.publicKey(await routeKey(nodeCrypto, seed, relayId, day))))
  return { denied, route, status: () => controller!.status()[0]?.status, closed: () => closed }
}

it('sends a removed phone to the routes whose passes are still good, and stays connected', async () => {
  // Midday: yesterday's passes ended at 00:15, so the node would refuse a denial for that route and close the connection.
  const node = await denialsAt(DAY * UTC_DAY + UTC_DAY / 2)
  await vi.waitFor(() => expect(node.status()).toBe('connected'))
  expect(new Set(node.denied)).toEqual(new Set([await node.route(DAY), await node.route(DAY + 1)]))
  expect(node.denied).not.toContain(await node.route(DAY - 1))
  expect(node.closed()).toBe(false)
})

it("still sends it to yesterday's route during the fifteen minutes its passes outlive the day", async () => {
  const node = await denialsAt(DAY * UTC_DAY + 600)
  await vi.waitFor(() => expect(node.status()).toBe('connected'))
  expect(new Set(node.denied)).toEqual(new Set([await node.route(DAY), await node.route(DAY + 1), await node.route(DAY - 1)]))
})

function relayProfile(): RelayProfile {
  return {
    relayId: randomBytes(16).toString('hex'),
    url: 'https://localhost:18443/',
    spkiHash: randomBytes(32).toString('hex'),
    seeds: ['lrs1.' + randomBytes(32).toString('base64url'), 'lrs1.' + randomBytes(32).toString('base64url')],
    activeSlot: 0,
    rotationDay: 0,
    rotations: 0,
  }
}

it('reports a registration refusal only when the relay explicitly refuses the test route', async () => {
  const profile = relayProfile()
  controller = new HostRelayController({
    profiles: { snapshot: () => ({ profiles: [] }) },
    devices: { nativeReachable: () => false },
  } as unknown as RelayControllerOptions)
  const register = vi.fn()
  const connect = vi.spyOn(RelayControl, 'connect').mockResolvedValue({
    permitted: () => true,
    register,
    closed: Promise.resolve(new RelayClosed(1000)),
    close() {},
  } as unknown as RelayControl)
  for (const [error, failure] of [
    [new Error('Relay control unavailable'), 'unreachable'],
    [new Error('Relay registration timed out'), 'unreachable'],
    [new RelayClosed(CLOSE.drain), 'unreachable'],
    [new RelayClosed(CLOSE.admission), 'refused'],
    [new RelayClosed(CLOSE.overload), 'refused'],
    [new RelayClosed(CLOSE.quota), 'refused'],
    [new RelayClosed(CLOSE.conflict), 'refused'],
    [new RelayClosed(CLOSE.superseded), 'refused'],
  ] as const) {
    register.mockRejectedValueOnce(error)
    expect(await controller.test(profile, () => {})).toEqual({ reached: 'identity', failure })
  }
  connect.mockRejectedValueOnce(new RelayClosed(CLOSE.overload))
  expect(await controller.test(profile, () => {})).toEqual({ reached: 'none', failure: 'unreachable' })
})

it.each([false, true])('retries the original cold-start route before rotating (still occupied: %s)', async stillOccupied => {
  const profile = relayProfile()
  const rotate = vi.fn()
  const routes: string[] = []
  let retry!: () => void
  vi.mocked(delay).mockReturnValueOnce(new Promise<void>(resolve => (retry = resolve)))
  vi.spyOn(RelayControl, 'connect').mockImplementation(async () => {
    let finish!: (error: Error) => void
    const closed = new Promise<Error>(resolve => (finish = resolve))
    return {
      close: () => finish(new RelayClosed(1000)),
      closed,
      isClosed: () => false,
      permitted: () => true,
      accept: () => closed.then(error => Promise.reject(error)),
      register: async ({ routeKey }: Parameters<RelayControl['register']>[0]) => {
        routes.push(hex(await routeId(nodeCrypto, await nodeCrypto.publicKey(routeKey))))
        if (routes.length === 1 || stillOccupied) throw new RelayClosed(CLOSE.conflict)
        return { token: randomBytes(32) }
      },
    } as unknown as RelayControl
  })
  controller = new HostRelayController({
    profiles: { snapshot: () => ({ profiles: [profile] }), rotate },
    devices: { nativeReachable: () => true, nativeRevocations: () => [] },
    audit: { append: async () => {} },
  } as unknown as RelayControllerOptions)

  try {
    await vi.waitFor(() => expect(routes).toHaveLength(1))
    expect(rotate).not.toHaveBeenCalled()
    expect(vi.mocked(delay).mock.lastCall?.[0]).toBeGreaterThanOrEqual(20_000)
    expect(controller.status()[0]?.status).toBe('waiting')
  } finally {
    retry()
  }
  if (stillOccupied) await vi.waitFor(() => expect(rotate).toHaveBeenCalledOnce())
  else {
    await vi.waitFor(() => expect(controller!.status()[0]?.status).toBe('connected'))
    expect(rotate).not.toHaveBeenCalled()
  }
  expect(routes[1]).toBe(routes[0])
})

it('departs only the test route and keeps a confirmed registration if departure fails', async () => {
  const profile = relayProfile()
  controller = new HostRelayController({
    profiles: { snapshot: () => ({ profiles: [] }) },
    devices: { nativeReachable: () => false },
  } as unknown as RelayControllerOptions)
  const depart = vi.fn().mockRejectedValueOnce(new Error('connection closed after registration'))
  vi.spyOn(RelayControl, 'connect').mockResolvedValue({
    permitted: () => true,
    register: async () => ({ routeId: randomBytes(16), token: randomBytes(32) }),
    depart,
    closed: Promise.resolve(new RelayClosed(1000)),
    close() {},
  } as unknown as RelayControl)
  const test = await controller.test(profile, () => {})
  expect(test.reached).toBe('registered')
  expect(test.failure).toBeUndefined()
  expect(depart).toHaveBeenCalledExactlyOnceWith(1)
  await controller.verify(profile, () => {})
  expect(depart).toHaveBeenCalledTimes(1)
})

it('revokes each role socket by its own origin and locked address', async () => {
  const profile = relayProfile()
  const a = new URL('https://localhost:18443/v1/h')
  const b = new URL('https://localhost:18444/v1/d')
  const allowed = new Set([a.origin, b.origin])
  let leases: RelayDialLease[] | undefined
  vi.spyOn(RelayControl, 'connect').mockImplementation(async options => {
    const paths = await Promise.all([a, b, b].map(url => options.resolveAddress!(url)))
    leases = paths as RelayDialLease[]
    await new Promise(resolve => options.signal!.addEventListener('abort', resolve, { once: true }))
    throw new Error('fixture ended')
  })
  controller = new HostRelayController({
    profiles: { snapshot: () => ({ profiles: [profile] }) },
    devices: { nativeReachable: () => true },
    resolve: async (url: URL) => ({ address: '127.0.0.1', permitted: () => allowed.has(url.origin) }),
  } as unknown as RelayControllerOptions)
  await vi.waitFor(() => expect(leases).toHaveLength(3))
  expect(leases!.map(lease => [lease.origin, lease.address])).toEqual([
    [a.origin, '127.0.0.1'],
    [b.origin, '127.0.0.1'],
    [b.origin, '127.0.0.1'],
  ])
  allowed.delete(b.origin)
  controller.reconcile()
  expect(leases!.map(lease => lease.revoked.aborted)).toEqual([false, true, true])
  expect(leases![0]!.permitted()).toBe(true)
})

it('wakes backed-off relay nodes immediately and probes open control connections on wake()', async () => {
  const profile = relayProfile()
  const probe = vi.fn()
  let attempts = 0
  let finish!: (error: Error) => void
  const closed = new Promise<Error>(resolve => {
    finish = resolve
  })
  vi.spyOn(RelayControl, 'connect').mockImplementation(async () => {
    attempts++
    if (attempts === 1) throw new Error('network sleeping')
    return {
      close: () => finish(new RelayClosed(1000)),
      closed,
      isClosed: () => false,
      permitted: () => true,
      probe,
      accept: () => closed.then(error => Promise.reject(error)),
      register: async () => ({ token: randomBytes(32) }),
    } as unknown as RelayControl
  })
  controller = new HostRelayController({
    profiles: { snapshot: () => ({ profiles: [profile] }) },
    devices: { nativeReachable: () => true, nativeRevocations: () => [] },
    audit: { append: async () => {} },
  } as unknown as RelayControllerOptions)

  // First dial fails and enters backoff wait; wake() interrupts it at once instead of waiting out the timer.
  await vi.waitFor(() => expect(controller!.status()[0]?.status).toBe('waiting'))
  controller.wake()
  await vi.waitFor(() => expect(controller!.status()[0]?.status).toBe('connected'))
  expect(attempts).toBe(2)

  // Calling wake() while connected probes the live control socket for half-open sleep breakage.
  controller.wake()
  expect(probe).toHaveBeenCalledOnce()
})

it('keeps CONTROL alive when a single DATA accept fails and sends depart(1) on close()', async () => {
  const profile = relayProfile()
  let connects = 0
  let accepts = 0
  const order: string[] = []
  let finish!: (error: Error) => void
  const closed = new Promise<Error>(resolve => {
    finish = resolve
  })
  let isClosed = false
  vi.spyOn(RelayControl, 'connect').mockImplementation(async () => {
    connects++
    return {
      close: () => {
        order.push('close')
        isClosed = true
        finish(new RelayClosed(1000))
      },
      closed,
      isClosed: () => isClosed,
      permitted: () => true,
      depart: vi.fn(async (scope: number) => {
        order.push(`depart:${scope}`)
      }),
      accept: () => {
        accepts++
        if (accepts === 1) return Promise.reject(new RelayClosed(4100))
        return closed.then(error => Promise.reject(error))
      },
      register: async () => ({ token: randomBytes(32) }),
    } as unknown as RelayControl
  })
  controller = new HostRelayController({
    profiles: { snapshot: () => ({ profiles: [profile] }) },
    devices: { nativeReachable: () => true, nativeRevocations: () => [] },
    audit: { append: async () => {} },
  } as unknown as RelayControllerOptions)

  await vi.waitFor(() => expect(accepts).toBeGreaterThanOrEqual(2))
  expect(connects).toBe(1)
  expect(controller.status()[0]?.status).toBe('connected')

  await controller.close()
  controller = undefined
  expect(order.slice(0, 2)).toEqual(['depart:1', 'close'])
})

it('persists relay resume tokens (0600) across Host restarts so routes reclaim immediately without 21s blackout', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'latch-test-relay-resume-'))
  try {
    await mkdir(join(dir, 'native'), { mode: 0o700 })
    const profile = relayProfile()
    const issued = new Map<number, Uint8Array>()
    const seenPrevious: Array<{ day: number; previous?: Uint8Array }> = []
    const makeControl = () => {
      let closed = false
      let stop!: (error: Error) => void
      const ended = new Promise<Error>(resolve => {
        stop = resolve
      })
      return {
        close: () => {
          closed = true
          stop(new RelayClosed(1000))
        },
        closed: ended,
        isClosed: () => closed,
        permitted: () => true,
        accept: () => ended.then(error => Promise.reject(error)),
        register: async (input: { day: number; previous?: Uint8Array }) => {
          seenPrevious.push({ day: input.day, ...(input.previous ? { previous: input.previous } : {}) })
          const token = randomBytes(32)
          issued.set(input.day, token)
          return { token }
        },
      } as unknown as RelayControl
    }
    vi.spyOn(RelayControl, 'connect').mockImplementation(async () => makeControl())
    const opts = {
      dataDir: dir,
      profiles: { snapshot: () => ({ profiles: [profile] }) },
      devices: { nativeReachable: () => true, nativeRevocations: () => [] },
      audit: { append: async () => {} },
    } as unknown as RelayControllerOptions

    controller = new HostRelayController(opts)
    await vi.waitFor(() => expect(controller!.status()[0]?.status).toBe('connected'))
    const firstIssued = new Map(issued)
    await controller.close()
    controller = undefined

    const resumePath = join(dir, 'native', 'relay-resume.json')
    expect((await stat(resumePath)).mode & 0o077).toBe(0)

    // Second controller simulates a Host restart reading persisted tokens from disk.
    seenPrevious.length = 0
    controller = new HostRelayController(opts)
    await vi.waitFor(() => expect(controller!.status()[0]?.status).toBe('connected'))
    expect(seenPrevious.length).toBeGreaterThanOrEqual(3)
    for (const entry of seenPrevious) {
      expect(entry.previous).toBeDefined()
      expect(Buffer.from(entry.previous!).equals(Buffer.from(firstIssued.get(entry.day)!))).toBe(true)
    }
  } finally {
    await controller?.close()
    controller = undefined
    await rm(dir, { recursive: true, force: true })
  }
})

it('caches relay egress DNS leases briefly across DATA-leg dials and invalidates on policy revocation or wake()', async () => {
  const profile = relayProfile()
  const origin = new URL('https://localhost:18445/v1/d')
  let permitted = true
  let resolveCalls = 0
  let resolveAddress!: (url: URL) => Promise<string | RelayDialLease>
  const ready = new Promise<void>(done => {
    vi.spyOn(RelayControl, 'connect').mockImplementation(async options => {
      resolveAddress = options.resolveAddress!
      done()
      await new Promise(resolve => options.signal!.addEventListener('abort', resolve, { once: true }))
      throw new Error('fixture ended')
    })
  })
  controller = new HostRelayController({
    profiles: { snapshot: () => ({ profiles: [profile] }) },
    devices: { nativeReachable: () => true },
    resolve: async () => {
      resolveCalls++
      if (!permitted) throw new Error('egress denied')
      return { address: '127.0.0.1', permitted: () => permitted }
    },
  } as unknown as RelayControllerOptions)
  await ready

  // Consecutive DATA-leg resolutions for the same origin reuse the short-TTL lease without extra DNS lookups.
  const first = (await resolveAddress(origin)) as RelayDialLease
  const second = (await resolveAddress(origin)) as RelayDialLease
  expect(first.address).toBe('127.0.0.1')
  expect(second.address).toBe('127.0.0.1')
  expect(resolveCalls).toBe(1)

  // wake() clears the cached lease so the next dial resolves fresh DNS on the new network.
  controller.wake()
  const third = (await resolveAddress(origin)) as RelayDialLease
  expect(third.address).toBe('127.0.0.1')
  expect(resolveCalls).toBe(2)

  // Policy tightening invalidates the cached lease immediately and refuses the next dial.
  permitted = false
  controller.reconcile()
  expect(third.revoked.aborted).toBe(true)
  await expect(resolveAddress(origin)).rejects.toThrow('egress denied')
  expect(resolveCalls).toBe(3)
})

it('arms standby DATA route only while an adaptive phone relay tunnel is active and clears it on close or strict mode', async () => {
  const { PassThrough } = await import('node:stream')
  const { ascii, holder } = await import('@latch-code/link-wire')
  const seed = randomBytes(32),
    relayIdBytes = randomBytes(16)
  const profile: RelayProfile = {
    relayId: relayIdBytes.toString('hex'),
    url: 'https://localhost:18443/',
    spkiHash: randomBytes(32).toString('hex'),
    seeds: [`lrs1.${seed.toString('base64url')}`, `lrs1.${randomBytes(32).toString('base64url')}`],
    activeSlot: 0,
    rotationDay: 0,
    rotations: 0,
  }
  const today = Math.floor(Date.now() / 1000 / UTC_DAY)
  const passTag = (await holder(nodeCrypto, seed, relayIdBytes, ascii('dev_phone'), today)).tag
  let paddingMode: 'adaptive' | 'strict' = 'adaptive'
  const coverModes: string[] = []
  const standbyRoutes: Array<string | undefined> = []
  let openTunnel!: (tunnel: InstanceType<typeof PassThrough>, routeIdBytes: Uint8Array) => void
  let finishControl!: (error: Error) => void
  const closed = new Promise<Error>(resolve => {
    finishControl = resolve
  })
  let isClosed = false
  let registeredTodayRoute: Uint8Array | undefined
  vi.spyOn(RelayControl, 'connect').mockImplementation(async () => {
    let calls = 0
    return {
      close: () => {
        isClosed = true
        finishControl(new RelayClosed(1000))
      },
      closed,
      isClosed: () => isClosed,
      permitted: () => true,
      setCoverMode: (mode: 'adaptive' | 'strict') => {
        coverModes.push(mode)
      },
      setStandbyRoute: (route?: Uint8Array) => {
        standbyRoutes.push(route ? hex(route) : undefined)
      },
      accept: () => {
        calls++
        if (calls === 1) {
          return new Promise(resolve => {
            openTunnel = (tunnel, routeIdBytes) =>
              resolve({
                stream: tunnel as never,
                passTag,
                routeId: routeIdBytes,
                profile: 'outer-pad-v2',
                finishSetup() {},
              })
          })
        }
        return closed.then(error => Promise.reject(error))
      },
      register: async ({ routeKey: key, day }: Parameters<RelayControl['register']>[0]) => {
        const id = await routeId(nodeCrypto, await nodeCrypto.publicKey(key))
        if (day === today) registeredTodayRoute = id
        return { routeId: id, token: randomBytes(32), status: 0 as const }
      },
    } as unknown as RelayControl
  })
  controller = new HostRelayController({
    profiles: { snapshot: () => ({ profiles: [profile], paddingMode }) },
    devices: {
      nativeReachable: () => true,
      nativeRevocations: () => [],
      nativeTransportCandidates: () => [{ id: 'dev_phone' }],
    },
    audit: { append: async () => {} },
    accept: async () => {},
  } as unknown as RelayControllerOptions)

  await vi.waitFor(() => expect(controller!.status()[0]?.status).toBe('connected'))
  expect(standbyRoutes.at(-1)).toBeUndefined()
  expect(registeredTodayRoute).toBeDefined()

  const activeTunnel = new PassThrough()
  openTunnel(activeTunnel, registeredTodayRoute!)
  await vi.waitFor(() => expect(standbyRoutes.at(-1)).toBe(hex(registeredTodayRoute!)))

  paddingMode = 'strict'
  controller.reconcile()
  expect(coverModes.at(-1)).toBe('strict')
  expect(standbyRoutes.at(-1)).toBeUndefined()

  paddingMode = 'adaptive'
  controller.reconcile()
  expect(standbyRoutes.at(-1)).toBe(hex(registeredTodayRoute!))

  activeTunnel.destroy()
  await vi.waitFor(() => expect(standbyRoutes.at(-1)).toBeUndefined())
})
