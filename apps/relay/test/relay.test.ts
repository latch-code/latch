import { mkdtemp, rm, readdir, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { connect as tlsConnect } from 'node:tls'
import { request as httpsRequest } from 'node:https'
import { createHash, createHmac, generateKeyPairSync, createPublicKey, randomBytes, sign } from 'node:crypto'
import { once } from 'node:events'
import { resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { loadRelayConfig } from '../src/config.ts'
import {
  attachMac,
  equal,
  hex,
  holder,
  issuePass,
  makeProof,
  registrationInput,
  registrationMac,
  routeId,
  routeKey,
  UTC_DAY,
  type RelayMessage,
} from '@latch-code/link-wire'
import {
  acceptNative,
  connectNative,
  connectRelay,
  connectRelayTunnel,
  createTransportCertificate,
  nodeCrypto,
  registerRelay,
  RelayControl,
} from '@latch-code/link-client'
import { RelayCore, type RelayPeer } from '../src/core.ts'
import { addressPrefix, startRelay } from '../src/server.ts'

const cleanup: (() => void | Promise<void>)[] = []
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close()
})
async function credentials(now: number, relayId: Uint8Array) {
  const day = Math.floor(now / 1000 / UTC_DAY),
    seed = nodeCrypto.random(32),
    key = await routeKey(nodeCrypto, seed, relayId, day),
    publicKey = await nodeCrypto.publicKey(key),
    device = await holder(nodeCrypto, seed, relayId, new Uint8Array([1]), day)
  const pass = await issuePass(nodeCrypto, key, {
    pairing: false,
    relayId,
    day,
    notBefore: day * UTC_DAY,
    notAfter: (day + 1) * UTC_DAY,
    routePub: publicKey,
    holderPub: await nodeCrypto.publicKey(device.seed),
    tag: device.tag,
  })
  return { day, key, publicKey, device, pass, routeId: await routeId(nodeCrypto, publicKey) }
}
function peer(id: number, prefix = '192.0.2.0/24'): RelayPeer & { output: RelayMessage[]; closed?: number; spliced: boolean } {
  return {
    id,
    prefix,
    output: [],
    spliced: false,
    markSpliced() {
      this.spliced = true
    },
    async send(message) {
      this.output.push(message)
    },
    close(code) {
      this.closed = code
    },
  }
}
describe('relay trust and bounded state', () => {
  it('charges discarded v2 padding without treating it as authentication or extending the original deadline', async () => {
    let now = 0
    const waitWire = vi.fn(async () => true),
      client = { ...peer(1), profile: 'outer-pad-v2' as const }
    const core = new RelayCore({
      crypto: nodeCrypto,
      relayId: nodeCrypto.random(16),
      registrationToken: nodeCrypto.random(32),
      now: () => now,
      waitWire,
    })
    core.connect(client, 'client')
    expect(await core.reserveWire(1, 4096, 'in')).toBe(true)
    await core.receive(1, { type: 'pad', data: new Uint8Array(4087) })
    expect(waitWire).toHaveBeenCalledWith(1, ['192.0.2.0/24'], 'setup:1', 4096, 'in')
    expect(client.output).toEqual([])
    now = 8001
    core.sweep()
    expect(client.closed).toBe(4100)
  })
  it('requires private registration authentication before allocating a route', async () => {
    const now = Date.now(),
      relayId = nodeCrypto.random(16),
      token = nodeCrypto.random(32),
      data = await credentials(now, relayId),
      control = peer(1)
    const core = new RelayCore({ crypto: nodeCrypto, relayId, registrationToken: token, now: () => now })
    core.connect(control, 'host')
    await core.receive(1, { type: 'hello' })
    const hello = control.output[0]
    if (hello?.type !== 'challenge') throw new Error('No challenge')
    const input = registrationInput(relayId, hello.nonce, data.day, data.publicKey)
    await core.receive(1, {
      type: 'register',
      previous: new Uint8Array(32),
      day: data.day,
      routePub: data.publicKey,
      signature: await nodeCrypto.sign(data.key, input),
      regMac: new Uint8Array(16),
      alternate: false,
    })
    expect(control.closed).toBe(4100)
    expect(core.status().routes).toBe(0)
  })
  it('rejects proof replay, scopes DENY to the route, and leaves DATA alive across control reconnects', async () => {
    let now = Date.now()
    const relayId = nodeCrypto.random(16),
      token = nodeCrypto.random(32),
      data = await credentials(now, relayId)
    const core = new RelayCore({ crypto: nodeCrypto, relayId, registrationToken: token, now: () => now })
    const control = peer(1)
    core.connect(control, 'host')
    await core.receive(1, { type: 'hello' })
    const hello = control.output.shift()
    if (hello?.type !== 'challenge') throw new Error('No challenge')
    const input = registrationInput(relayId, hello.nonce, data.day, data.publicKey)
    await core.receive(1, {
      type: 'register',
      previous: new Uint8Array(32),
      day: data.day,
      routePub: data.publicKey,
      signature: await nodeCrypto.sign(data.key, input),
      regMac: await registrationMac(nodeCrypto, token, input),
      alternate: false,
    })
    const registered = control.output.shift()
    if (registered?.type !== 'registered') throw new Error('Not registered')
    const client = peer(2),
      proof = await makeProof(nodeCrypto, data.device.seed, data.pass, now)
    core.connect(client, 'client')
    await core.receive(2, { type: 'admit', proof })
    const open = control.output.shift()
    if (open?.type !== 'open') throw new Error('No pending connection')
    const replay = peer(3)
    core.connect(replay, 'client')
    await core.receive(3, { type: 'admit', proof })
    expect(replay.closed).toBe(4100)
    expect(replay.spliced).toBe(false)
    expect(client.spliced).toBe(false)
    const upstream = peer(4),
      nonce = nodeCrypto.random(16)
    core.connect(upstream, 'data')
    await core.receive(4, {
      type: 'attach',
      routeId: registered.routeId,
      connection: open.connection,
      nonce,
      mac: await attachMac(nodeCrypto, registered.token, registered.routeId, open.connection, nonce),
    })
    expect(upstream.output.map(value => value.type)).toEqual(['attached', 'spliced'])
    expect(upstream.spliced).toBe(true)
    expect(client.spliced).toBe(true)
    expect(control.spliced).toBe(false)
    core.disconnect(1)
    now += 25_000
    core.sweep()
    await core.receive(2, { type: 'data', data: new Uint8Array([9]) })
    expect(upstream.output.at(-1)).toEqual({ type: 'data', data: new Uint8Array([9]) })
    expect(client.closed).toBeUndefined()
  })
  it('counts distinct holders per route instead of rejecting the same device after 32 reconnects', async () => {
    const now = Date.now(),
      relayId = nodeCrypto.random(16),
      data = await credentials(now, relayId),
      control = peer(1)
    const core = new RelayCore({ crypto: nodeCrypto, relayId, openRegistration: true, now: () => now })
    core.connect(control, 'host')
    await core.receive(1, { type: 'hello' })
    const challenge = control.output.shift()
    if (challenge?.type !== 'challenge') throw new Error('Missing challenge')
    const input = registrationInput(relayId, challenge.nonce, data.day, data.publicKey)
    await core.receive(1, {
      type: 'register',
      day: data.day,
      routePub: data.publicKey,
      signature: await nodeCrypto.sign(data.key, input),
      regMac: new Uint8Array(16),
      previous: new Uint8Array(32),
      alternate: false,
    })
    for (let attempt = 0; attempt < 40; attempt++) {
      const client = peer(attempt + 2)
      core.connect(client, 'client')
      await core.receive(client.id, { type: 'admit', proof: await makeProof(nodeCrypto, data.device.seed, data.pass, now) })
      expect(client.output[0]?.type).toBe('admitted')
      expect(client.closed).toBeUndefined()
      core.disconnect(client.id)
    }
    for (let distinct = 1; distinct <= 32; distinct++) {
      const device = await holder(nodeCrypto, nodeCrypto.random(32), relayId, new Uint8Array([distinct]), data.day)
      const pass = await issuePass(nodeCrypto, data.key, {
        pairing: false,
        relayId,
        day: data.day,
        notBefore: data.day * UTC_DAY,
        notAfter: (data.day + 1) * UTC_DAY,
        routePub: data.publicKey,
        holderPub: await nodeCrypto.publicKey(device.seed),
        tag: device.tag,
      })
      const client = peer(100 + distinct)
      core.connect(client, 'client')
      await core.receive(client.id, { type: 'admit', proof: await makeProof(nodeCrypto, device.seed, pass, now) })
      if (distinct < 32) expect(client.output[0]?.type).toBe('admitted')
      else expect(client.closed).toBe(4102)
      core.disconnect(client.id)
    }
  })
  it('counts one holder across alternate pass tags for the two-pending and four-spliced limits', async () => {
    const now = Date.now(),
      relayId = nodeCrypto.random(16),
      data = await credentials(now, relayId),
      control = peer(1)
    const core = new RelayCore({ crypto: nodeCrypto, relayId, openRegistration: true, now: () => now })
    core.connect(control, 'host')
    await core.receive(1, { type: 'hello' })
    const challenge = control.output.shift()
    if (challenge?.type !== 'challenge') throw new Error('Missing challenge')
    const input = registrationInput(relayId, challenge.nonce, data.day, data.publicKey)
    await core.receive(1, {
      type: 'register',
      day: data.day,
      routePub: data.publicKey,
      signature: await nodeCrypto.sign(data.key, input),
      regMac: new Uint8Array(16),
      previous: new Uint8Array(32),
      alternate: false,
    })
    const registered = control.output.shift()
    if (registered?.type !== 'registered') throw new Error('Missing registration')
    const admit = async (id: number) => {
      const pass = await issuePass(nodeCrypto, data.key, {
        pairing: false,
        relayId,
        day: data.day,
        notBefore: data.day * UTC_DAY,
        notAfter: (data.day + 1) * UTC_DAY,
        routePub: data.publicKey,
        holderPub: await nodeCrypto.publicKey(data.device.seed),
        tag: nodeCrypto.random(16),
      })
      const client = peer(id)
      core.connect(client, 'client')
      await core.receive(id, { type: 'admit', proof: await makeProof(nodeCrypto, data.device.seed, pass, now) })
      return client
    }
    const first = await admit(2),
      second = await admit(3),
      excessPending = await admit(4)
    expect(first.output[0]?.type).toBe('admitted')
    expect(second.output[0]?.type).toBe('admitted')
    expect(excessPending.closed).toBe(4102)
    core.disconnect(2)
    core.disconnect(3)
    control.output.length = 0
    for (let index = 0; index < 4; index++) {
      const client = await admit(10 + index)
      expect(client.output[0]?.type).toBe('admitted')
      const open = control.output.pop()
      if (open?.type !== 'open') throw new Error('Missing open')
      const upstream = peer(100 + index),
        nonce = nodeCrypto.random(16)
      core.connect(upstream, 'data')
      await core.receive(upstream.id, {
        type: 'attach',
        routeId: registered.routeId,
        connection: open.connection,
        nonce,
        mac: await attachMac(nodeCrypto, registered.token, registered.routeId, open.connection, nonce),
      })
      expect(upstream.output.at(-1)?.type).toBe('spliced')
    }
    expect((await admit(50)).closed).toBe(4102)
  })
  it('isolates replay capacity by both endpoint prefixes so one valid tenant cannot fill the node ledger', async () => {
    const now = Date.now(),
      relayId = nodeCrypto.random(16),
      core = new RelayCore({ crypto: nodeCrypto, relayId, openRegistration: true, now: () => now, maxPrefixFraction: 0.0002 })
    const register = async (id: number, prefix: string) => {
      const data = await credentials(now, relayId),
        control = peer(id, prefix)
      core.connect(control, 'host')
      await core.receive(id, { type: 'hello' })
      const challenge = control.output.shift()
      if (challenge?.type !== 'challenge') throw new Error('Missing challenge')
      const input = registrationInput(relayId, challenge.nonce, data.day, data.publicKey)
      await core.receive(id, {
        type: 'register',
        day: data.day,
        routePub: data.publicKey,
        signature: await nodeCrypto.sign(data.key, input),
        regMac: new Uint8Array(16),
        previous: new Uint8Array(32),
        alternate: false,
      })
      return data
    }
    const first = await register(1, '192.0.2.0/24'),
      second = await register(2, '203.0.113.0/24')
    for (let attempt = 0; attempt < 4; attempt++) {
      const client = peer(10 + attempt, '198.51.100.0/24')
      core.connect(client, 'client')
      await core.receive(client.id, { type: 'admit', proof: await makeProof(nodeCrypto, first.device.seed, first.pass, now) })
      if (attempt < 3) expect(client.output[0]?.type).toBe('admitted')
      else expect(client.closed).toBe(4100)
      core.disconnect(client.id)
    }
    const independent = peer(30, '198.51.101.0/24')
    core.connect(independent, 'client')
    await core.receive(30, { type: 'admit', proof: await makeProof(nodeCrypto, second.device.seed, second.pass, now) })
    expect(independent.output[0]?.type).toBe('admitted')
  })
  it('reclaims the oldest unauthenticated peer from the largest prefix share and allows nine hosts behind one NAT', () => {
    let now = 0
    const core = new RelayCore({
      crypto: nodeCrypto,
      relayId: nodeCrypto.random(16),
      openRegistration: true,
      now: () => ++now,
      maxConnections: 10,
      maxPreauthConnections: 3,
    })
    const a = peer(1),
      b = peer(2),
      c = peer(3),
      outsider = peer(4, '198.51.100.0/24')
    core.connect(a, 'host')
    core.connect(b, 'host')
    core.connect(c, 'client')
    expect(core.connect(outsider, 'client')).toBe(true)
    expect(a.closed).toBe(4302)
    expect(b.closed).toBeUndefined()
    expect(outsider.closed).toBeUndefined()
    const nat = new RelayCore({ crypto: nodeCrypto, relayId: nodeCrypto.random(16), openRegistration: true, now: () => now })
    for (let id = 1; id <= 9; id++) expect(nat.connect(peer(id), 'host')).toBe(true)
    expect(nat.status().connections).toBe(9)
  })
  it('bounds route occupancy per source prefix without evicting previously registered routes', async () => {
    const now = Date.now(),
      relayId = nodeCrypto.random(16)
    const core = new RelayCore({ crypto: nodeCrypto, relayId, openRegistration: true, now: () => now, maxRoutes: 4, maxRoutesPerPrefix: 1 })
    const register = async (id: number, prefix: string) => {
      const control = peer(id, prefix),
        data = await credentials(now, relayId)
      core.connect(control, 'host')
      await core.receive(id, { type: 'hello' })
      const hello = control.output.shift()
      if (hello?.type !== 'challenge') throw new Error('No challenge')
      const input = registrationInput(relayId, hello.nonce, data.day, data.publicKey)
      await core.receive(id, {
        type: 'register',
        previous: new Uint8Array(32),
        day: data.day,
        routePub: data.publicKey,
        signature: await nodeCrypto.sign(data.key, input),
        regMac: new Uint8Array(16),
        alternate: false,
      })
      return control
    }
    const first = await register(1, '192.0.2.0/24'),
      excess = await register(2, '192.0.2.0/24'),
      outsider = await register(3, '198.51.100.0/24')
    expect(first.closed).toBeUndefined()
    expect(excess.closed).toBe(4302)
    expect(outsider.closed).toBeUndefined()
    expect(core.status().routes).toBe(2)
  })
  it('preserves an authenticated control when its prefix capacity is full', async () => {
    const now = Date.now(),
      relayId = nodeCrypto.random(16),
      data = await credentials(now, relayId),
      control = peer(1)
    const core = new RelayCore({ crypto: nodeCrypto, relayId, openRegistration: true, now: () => now, maxPerPrefix: 1 })
    core.connect(control, 'host')
    await core.receive(1, { type: 'hello' })
    const challenge = control.output.shift()
    if (challenge?.type !== 'challenge') throw new Error('Missing challenge')
    const input = registrationInput(relayId, challenge.nonce, data.day, data.publicKey)
    await core.receive(1, {
      type: 'register',
      day: data.day,
      routePub: data.publicKey,
      signature: await nodeCrypto.sign(data.key, input),
      regMac: new Uint8Array(16),
      previous: new Uint8Array(32),
      alternate: false,
    })
    const newcomer = peer(2)
    expect(core.connect(newcomer, 'host')).toBe(false)
    expect(newcomer.closed).toBe(4302)
    expect(control.closed).toBeUndefined()
    expect(core.status()).toMatchObject({ connections: 1, controls: 1 })
  })
  it('keeps the prefix bound while replacing its oldest unauthenticated peer, then expires the remaining peers', async () => {
    let now = Date.now()
    const core = new RelayCore({
      crypto: nodeCrypto,
      relayId: nodeCrypto.random(16),
      openRegistration: true,
      now: () => now,
      maxConnections: 8,
      maxPerPrefix: 2,
    })
    const oldest = peer(1),
      second = peer(2),
      replacement = peer(3)
    expect(core.connect(oldest, 'client')).toBe(true)
    expect(core.connect(second, 'host')).toBe(true)
    expect(core.connect(replacement, 'host')).toBe(true)
    expect(oldest.closed).toBe(4302)
    expect(second.closed).toBeUndefined()
    expect(core.status().connections).toBe(2)
    now += 8001
    core.sweep()
    expect(core.status().connections).toBe(0)
    expect(addressPrefix('::ffff:192.0.2.3')).toBe('192.0.2.0/24')
    expect(addressPrefix('2001:0db8:0001::3')).toBe('2001:db8:1::/48')
  })
})
describe('real TLS over an opaque self-hosted relay', () => {
  it('returns bounded HTTP 503 when admission is refused before the WebSocket upgrade', async () => {
    const certificate = createTransportCertificate(Date.now(), 3_600_000, 'localhost')
    const relay = await startRelay({
      cert: certificate.cert,
      key: certificate.key,
      host: '127.0.0.1',
      port: 0,
      relayId: nodeCrypto.random(16),
      openRegistration: true,
    })
    cleanup.push(() => relay.close())
    relay.drain()
    const socket = tlsConnect({ host: '127.0.0.1', port: relay.port, rejectUnauthorized: false })
    cleanup.push(() => {
      socket.destroy()
    })
    await once(socket, 'secureConnect')
    socket.write(
      'GET /v1/h HTTP/1.1\r\nHost: localhost\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Key: AQEBAQEBAQEBAQEBAQEBAQ==\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Protocol: latch-relay.1\r\n\r\n',
    )
    let response = ''
    for await (const data of socket) response += String(data)
    expect(response).toBe('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\nContent-Length: 0\r\n\r\n')
    expect(relay.status().connections).toBe(0)
  })
  it('shares one control across independent routes and drops or denies only the named membership', async () => {
    const certificate = createTransportCertificate(Date.now(), 3_600_000, 'localhost'),
      relayId = nodeCrypto.random(16),
      token = nodeCrypto.random(32)
    const relay = await startRelay({
      cert: certificate.cert,
      key: certificate.key,
      host: '127.0.0.1',
      port: 0,
      relayId,
      registrationToken: token,
    })
    cleanup.push(() => relay.close())
    const resolved = vi.fn(async () => '127.0.0.1')
    const endpoint = {
      url: new URL(`https://localhost:${relay.port}`),
      relayId,
      ca: certificate.cert,
      spki: createHash('sha256').update(certificate.spki).digest(),
      resolveAddress: resolved,
    }
    const control = await RelayControl.connect({ ...endpoint, registrationToken: token, profile: 'outer-pad-v2' })
    cleanup.push(() => control.close())
    const first = await credentials(Date.now(), relayId),
      second = await credentials(Date.now(), relayId)
    const routes = await Promise.all(
      [first, second].map(value => control.register({ routeKey: value.key, day: value.day, alternate: false })),
    )
    expect(relay.status()).toMatchObject({ routes: 2, connections: 1, controls: 1, withoutAlternate: 1 })
    const setups = [control.accept(), control.accept()]
    const downstream = await Promise.all(
      [first, second].map(value => connectRelayTunnel({ ...endpoint, pass: value.pass, holderKey: value.device.seed })),
    )
    const upstream = await Promise.all(setups)
    for (const value of upstream) {
      value.finishSetup()
      value.stream.on('error', () => {})
      value.stream.on('data', chunk => value.stream.write(chunk))
      cleanup.push(() => {
        value.stream.destroy()
      })
    }
    for (const stream of downstream) {
      stream.on('error', () => {})
      cleanup.push(() => {
        stream.destroy()
      })
    }
    const echo = async (index: number) => {
      const response = once(downstream[index]!, 'data')
      downstream[index]!.write(`route ${index}`)
      expect((await response)[0].toString()).toBe(`route ${index}`)
    }
    await echo(0)
    await echo(1)
    expect(resolved.mock.calls.length).toBe(5)
    await control.drop(routes[0]!.routeId)
    await echo(0)
    await echo(1)
    await control.deny(routes[1]!.routeId, [first.device.tag])
    await echo(1)
    await control.deny(routes[1]!.routeId, [second.device.tag])
    await vi.waitFor(() => expect(downstream[1]!.destroyed).toBe(true))
    await echo(0)
    control.close()
    await echo(0)
  })
  it.each([undefined, 'outer-pad-v2'] as const)(
    'splices mutual TLS and Host identity verification with fixed profile %s',
    async profile => {
      const certificate = createTransportCertificate(Date.now(), 3_600_000, 'localhost'),
        relayId = nodeCrypto.random(16),
        token = nodeCrypto.random(32)
      const relay = await startRelay({
        cert: certificate.cert,
        key: certificate.key,
        host: '127.0.0.1',
        port: 0,
        relayId,
        registrationToken: token,
      })
      cleanup.push(() => relay.close())
      const forbidden = await fetch(`http://127.0.0.1:${relay.adminPort}/drain`, {
        method: 'POST',
        headers: { origin: 'https://untrusted.invalid', 'x-latch-relay-admin': '1' },
      })
      expect(forbidden.status).toBe(403)
      expect(relay.status().draining).toBe(false)
      const endpoint = {
          url: new URL(`https://localhost:${relay.port}`),
          profile,
          relayId,
          ca: certificate.cert,
          spki: createHash('sha256').update(certificate.spki).digest(),
        },
        data = await credentials(Date.now(), relayId)
      const control = await registerRelay({ ...endpoint, routeKey: data.key, day: data.day, registrationToken: token, alternate: false })
      cleanup.push(() => control.close())
      expect(equal(control.routeId, data.routeId)).toBe(true)
      const pending = control.accept(),
        downstream = await connectRelayTunnel({ ...endpoint, pass: data.pass, holderKey: data.device.seed }),
        upstream = await pending
      downstream.on('error', () => {})
      upstream.stream.on('error', () => {})
      cleanup.push(() => {
        downstream.destroy()
        upstream.stream.destroy()
      })
      expect(hex(upstream.passTag)).toBe(hex(data.device.tag))
      const hostCertificate = createTransportCertificate(),
        device = createTransportCertificate(),
        root = generateKeyPairSync('ec', { namedCurve: 'prime256v1' }),
        knockKey = nodeCrypto.random(32)
      const binding = { path: 'relay' as const, relayId, routeId: control.routeId, profile }
      const accepted = acceptNative(upstream.stream, binding, {
        tlsBinary: resolve('dist/native/latch-native-tls'),
        certificate: hostCertificate,
        identity: {
          publicKeySpki: root.publicKey.export({ format: 'der', type: 'spki' }),
          sign: (input: Uint8Array) => sign('sha256', input, { key: root.privateKey, dsaEncoding: 'ieee-p1363' }),
        },
        devices: () => [{ id: 'one', kind: 'registered' as const, certificate: device.cert, knockKey }],
        isActive: () => true,
        replay: new Map(),
      })
      const secure = await connectNative(downstream, binding, {
          rootSpki: createPublicKey(root.privateKey).export({ format: 'der', type: 'spki' }),
          knockKey,
          certificate: device.cert,
          key: device.key,
        }),
        host = await accepted
      secure.on('error', () => {})
      host.socket.on('error', () => {})
      cleanup.push(() => {
        secure.destroy()
        host.socket.destroy()
      })
      const response = once(host.socket, 'data')
      secure.write('opaque encrypted session')
      expect((await response)[0].toString()).toBe('opaque encrypted session')
      expect(host.deviceId).toBe('one')
      expect(relay.status()).toMatchObject({ connections: 3, routes: 1, pending: 0 })
    },
  )
})

it('refuses a v2 client on a legacy control without sending a v1 OPEN or silently retrying its profile', async () => {
  const certificate = createTransportCertificate(Date.now(), 3_600_000, 'localhost'),
    relayId = nodeCrypto.random(16),
    token = nodeCrypto.random(32)
  const relay = await startRelay({
    cert: certificate.cert,
    key: certificate.key,
    host: '127.0.0.1',
    port: 0,
    relayId,
    registrationToken: token,
  })
  cleanup.push(() => relay.close())
  const endpoint = {
    url: new URL(`https://localhost:${relay.port}`),
    relayId,
    ca: certificate.cert,
    spki: createHash('sha256').update(certificate.spki).digest(),
  }
  const data = await credentials(Date.now(), relayId)
  const control = await registerRelay({ ...endpoint, routeKey: data.key, day: data.day, registrationToken: token, alternate: false })
  cleanup.push(() => control.close())
  await expect(connectRelayTunnel({ ...endpoint, profile: 'outer-pad-v2', pass: data.pass, holderKey: data.device.seed })).rejects.toThrow()
  expect(relay.status()).toMatchObject({ routes: 1, pending: 0 })
})

it('acknowledges durable denials and restores them across DROP, DEPART and a real Node relay restart', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'relay-deny-restart-'))
  cleanup.push(() => rm(dataDir, { recursive: true, force: true }))
  const certificate = createTransportCertificate(Date.now(), 3_600_000, 'localhost'),
    relayId = nodeCrypto.random(16),
    token = nodeCrypto.random(32)
  const options = { dataDir, cert: certificate.cert, key: certificate.key, host: '127.0.0.1', port: 0, relayId, registrationToken: token }
  let relay = await startRelay(options)
  cleanup.push(() => relay.close())
  const endpoint = () => ({
    url: new URL(`https://localhost:${relay.port}`),
    relayId,
    ca: certificate.cert,
    spki: createHash('sha256').update(certificate.spki).digest(),
  })
  const data = await credentials(Date.now(), relayId),
    control = await RelayControl.connect({ ...endpoint(), registrationToken: token })
  await control.register({ routeKey: data.key, day: data.day, alternate: false })
  const receipt = await control.deny(data.routeId, [data.device.tag, data.device.tag])
  expect(receipt.count).toBe(1)
  const files = await readdir(join(dataDir, 'denials'))
  expect(files).toHaveLength(1)
  expect(await readFile(join(dataDir, 'denials', files[0]!), 'utf8')).not.toContain(hex(data.routeId))
  await control.drop(data.routeId)
  control.close()
  await relay.close()
  relay = await startRelay(options)
  const reopened = await RelayControl.connect({ ...endpoint(), registrationToken: token })
  cleanup.push(() => reopened.close())
  await reopened.register({ routeKey: data.key, day: data.day, alternate: false })
  await expect(connectRelayTunnel({ ...endpoint(), pass: data.pass, holderKey: data.device.seed })).rejects.toThrow()
  expect((await reopened.deny(data.routeId, [data.device.tag])).count).toBe(1)
  await reopened.depart(1)
  await relay.close()
})
it('rejects actual outer TLS session resumption in the Node validation adapter', async () => {
  const certificate = createTransportCertificate(Date.now(), 3_600_000, 'localhost')
  const relay = await startRelay({
    cert: certificate.cert,
    key: certificate.key,
    host: '127.0.0.1',
    port: 0,
    relayId: nodeCrypto.random(16),
    registrationToken: nodeCrypto.random(32),
  })
  cleanup.push(() => relay.close())
  const dial = async (session?: Buffer) => {
    const socket = tlsConnect({
      host: '127.0.0.1',
      port: relay.port,
      ca: certificate.cert,
      servername: 'localhost',
      ALPNProtocols: ['http/1.1'],
      minVersion: 'TLSv1.3',
      maxVersion: 'TLSv1.3',
      ...(session ? { session } : {}),
    })
    let tickets = 0,
      received: Buffer | undefined
    socket.on('session', session => {
      tickets++
      received = session
    })
    await once(socket, 'secureConnect')
    socket.write('GET /healthz HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n')
    socket.resume()
    const resumed = socket.isSessionReused(),
      initial = socket.getSession()
    await once(socket, 'close')
    return { resumed, stored: received ?? initial, tickets }
  }
  const first = await dial()
  expect(first.resumed).toBe(false)
  const second = await dial(first.stored)
  expect(second.resumed).toBe(false)
})

it('derives the push bridge bearer from the registration token unless a bridge token file is set', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'latch-relay-bridge-'))
  cleanup.push(() => rm(directory, { recursive: true, force: true }))
  const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
  const registration = randomBytes(32)
  const file = (name: string) => join(directory, name)
  await writeFile(file('apns.p8'), privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 })
  await writeFile(file('registration.token'), registration, { mode: 0o600 })
  await writeFile(file('bridge.token'), `${'t'.repeat(48)}\n`, { mode: 0o600 })
  const certificate = createTransportCertificate(Date.now(), 3_600_000, 'localhost')
  await writeFile(file('certificate.pem'), certificate.cert, { mode: 0o600 })
  await writeFile(file('key.pem'), certificate.key, { mode: 0o600 })
  const write = (pushBridge: Record<string, unknown>) =>
    writeFile(
      file('relay.json'),
      JSON.stringify({
        version: 1,
        host: '127.0.0.1',
        port: 0,
        adminPort: 0,
        relayId: 'a'.repeat(32),
        certificateFile: file('certificate.pem'),
        keyFile: file('key.pem'),
        registrationTokenFile: file('registration.token'),
        pushBridge: { apnsKeyFile: file('apns.p8'), keyId: 'KEY1234567', teamId: 'TEAM123456', ...pushBridge },
      }),
      { mode: 0o600 },
    )
  await write({})
  // The token a Host registers with never doubles as a bearer: both ends derive one from it.
  const derived = (await loadRelayConfig(file('relay.json'))).pushBridge?.authToken
  expect(derived).toBe(createHmac('sha256', registration).update('latch-relay-push-bridge-v1').digest('hex'))
  expect(derived).not.toBe(registration.toString('hex'))
  await write({ tokenFile: file('bridge.token') })
  expect((await loadRelayConfig(file('relay.json'))).pushBridge?.authToken).toBe('t'.repeat(48))
})

it('serves optional authenticated zero-knowledge APNs push bridge (/v1/push) on self-hosted relay', async () => {
  const certificate = createTransportCertificate(Date.now(), 3_600_000, 'localhost')
  const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
  const apnsKeyPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
  const delivered: Array<{ origin: string; path: string; headers: Record<string, string>; body: string }> = []
  const authToken = 's'.repeat(40)
  const relay = await startRelay({
    cert: certificate.cert,
    key: certificate.key,
    host: '127.0.0.1',
    port: 0,
    relayId: nodeCrypto.random(16),
    registrationToken: nodeCrypto.random(32),
    pushBridge: {
      apnsKeyPem,
      keyId: 'KEY1234567',
      teamId: 'TEAM123456',
      authToken,
      sendApns: async req => {
        delivered.push(req)
        return { status: 200, body: '' }
      },
    },
  })
  cleanup.push(() => relay.close())
  expect(relay.status().pushBridge).toBe(true)

  const postPush = (token?: string, body?: Record<string, unknown>) =>
    new Promise<{ status: number; body: string }>((resolve, reject) => {
      const payload = JSON.stringify(body ?? {})
      const req = httpsRequest(
        {
          host: '127.0.0.1',
          port: relay.port,
          path: '/v1/push',
          method: 'POST',
          ca: certificate.cert,
          servername: 'localhost',
          headers: {
            'content-type': 'application/json',
            'content-length': Buffer.byteLength(payload),
            ...(token ? { authorization: `Bearer ${token}` } : {}),
          },
        },
        res => {
          const chunks: Buffer[] = []
          res.on('data', c => chunks.push(c as Buffer))
          res.once('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }))
        },
      )
      req.once('error', reject)
      req.end(payload)
    })

  const validBody = {
    kind: 'alert',
    deviceToken: 'b'.repeat(64),
    attention: 'completed',
    ticket: 'ticket_abcdef1234567890',
    route: '11111111-2222-4333-8444-555555555555',
    badge: 2,
  }
  expect((await postPush(undefined, validBody)).status).toBe(404)
  expect((await postPush('wrong'.repeat(8), validBody)).status).toBe(404)
  const ok = await postPush(authToken, validBody)
  expect(ok.status).toBe(200)
  expect(JSON.parse(ok.body)).toEqual({ delivery: 'accepted', status: 200 })
  expect(delivered).toHaveLength(1)
  expect(delivered[0]!.path).toBe(`/3/device/${'b'.repeat(64)}`)
  expect(JSON.parse(delivered[0]!.body)).toMatchObject({
    aps: {
      alert: { title: '会话已完成', body: '一个会话已完成，点按查看结果。' },
      category: 'latch.session.ready',
      badge: 2,
    },
    route: '11111111-2222-4333-8444-555555555555',
    ticket: 'ticket_abcdef1234567890',
  })

  // Live Activity start and end match iOS LatchQuestionAttributes format.
  const startOk = await postPush(authToken, {
    kind: 'live-activity-start',
    deviceToken: 'b'.repeat(64),
    attention: 'approval',
    ticket: 'ticket_abcdef1234567890',
    route: '11111111-2222-4333-8444-555555555555',
    approvalPreview: { approvalOperation: 'runCommand', approvalCommand: 'pnpm test' },
    approvalSession: 'B'.repeat(64),
  })
  expect(startOk.status).toBe(200)
  expect(delivered[1]!.headers['apns-topic']).toBe('codes.latch.ios.push-type.liveactivity')
  expect(JSON.parse(delivered[1]!.body).aps).toMatchObject({
    event: 'start',
    'attributes-type': 'LatchQuestionAttributes',
    'content-state': { approvalOperation: 'runCommand', approvalCommand: 'pnpm test', approvalSession: 'B'.repeat(64) },
  })

  const endOk = await postPush(authToken, {
    kind: 'live-activity-end',
    deviceToken: 'b'.repeat(64),
    ttlSeconds: 300,
  })
  expect(endOk.status).toBe(200)
  expect(delivered[2]!.headers['apns-priority']).toBe('5')
  expect(JSON.parse(delivered[2]!.body).aps).toMatchObject({ event: 'end', 'content-state': {} })
  // Withdrawing alerts handled elsewhere is a background push: no text, the base topic, priority 5, no collapse id.
  const dismissOk = await postPush(authToken, {
    kind: 'dismiss',
    deviceToken: 'b'.repeat(64),
    environment: 'sandbox',
    route: '11111111-2222-4333-8444-555555555555',
    tickets: ['a'.repeat(32), 'b'.repeat(32)],
    badge: 0,
  })
  expect(dismissOk.status).toBe(200)
  expect(delivered[3]!.origin).toBe('https://api.sandbox.push.apple.com')
  expect(delivered[3]!.headers).toMatchObject({ 'apns-push-type': 'background', 'apns-priority': '5', 'apns-topic': 'codes.latch.ios' })
  expect(delivered[3]!.headers['apns-collapse-id']).toBeUndefined()
  expect(JSON.parse(delivered[3]!.body)).toEqual({
    aps: { 'content-available': 1 },
    route: '11111111-2222-4333-8444-555555555555',
    dismiss: ['a'.repeat(32), 'b'.repeat(32)],
    badgeCount: 0,
  })
  // Text, a ticket or more than 16 tickets make it invalid; the Host's probe body is invalid too.
  for (const body of [
    { kind: 'dismiss', deviceToken: 'b'.repeat(64), route: '11111111-2222-4333-8444-555555555555', tickets: [] },
    {
      kind: 'dismiss',
      deviceToken: 'b'.repeat(64),
      route: '11111111-2222-4333-8444-555555555555',
      tickets: Array(17).fill('a'.repeat(32)),
    },
    {
      kind: 'dismiss',
      deviceToken: 'b'.repeat(64),
      route: '11111111-2222-4333-8444-555555555555',
      tickets: ['a'.repeat(32)],
      attention: 'completed',
    },
    {},
  ])
    expect((await postPush(authToken, body)).status).toBe(400)

  const stopped = await postPush(authToken, { ...validBody, attention: 'failed', detail: 'host-stopped' })
  expect(stopped.status).toBe(200)
  expect(JSON.parse(delivered[4]!.body).aps.alert).toMatchObject({ title: '被 Latch 重启打断' })
})

describe('same-holder zombie eviction, adaptive cover negotiation and 0-RTT standby DATA splicing', () => {
  it('evicts >= 1 s same-holder zombies with 4201 without letting outbound host traffic keep a silent phone alive, while rejecting < 1 s floods with 4102', async () => {
    let now = Date.now()
    const relayId = nodeCrypto.random(16),
      data = await credentials(now, relayId),
      control = peer(1)
    const core = new RelayCore({ crypto: nodeCrypto, relayId, openRegistration: true, now: () => now })
    core.connect(control, 'host')
    await core.receive(1, { type: 'hello' })
    const challenge = control.output.shift()
    if (challenge?.type !== 'challenge') throw new Error('Missing challenge')
    const input = registrationInput(relayId, challenge.nonce, data.day, data.publicKey)
    await core.receive(1, {
      type: 'register',
      day: data.day,
      routePub: data.publicKey,
      signature: await nodeCrypto.sign(data.key, input),
      regMac: new Uint8Array(16),
      previous: new Uint8Array(32),
      alternate: false,
    })
    const registered = control.output.shift()
    if (registered?.type !== 'registered') throw new Error('Missing registration')

    const admit = async (id: number) => {
      const client = peer(id)
      core.connect(client, 'client')
      await core.receive(id, { type: 'admit', proof: await makeProof(nodeCrypto, data.device.seed, data.pass, now) })
      return client
    }

    // Pending slots: sub-second burst rejects 3rd with 4102; after >= 1 s, 3rd evicts oldest pending with 4201.
    const p1 = await admit(10)
    now += 200
    const p2 = await admit(11)
    expect((await admit(12)).closed).toBe(4102)
    now += 900
    const p3 = await admit(13)
    expect(p3.output[0]?.type).toBe('admitted')
    expect(p1.closed).toBe(4201)
    expect(p2.closed).toBeUndefined()
    core.disconnect(11)
    core.disconnect(13)
    control.output.length = 0

    // Active spliced slots: fill 4 active connections.
    const activeClients: ReturnType<typeof peer>[] = []
    const activeUpstreams: ReturnType<typeof peer>[] = []
    for (let index = 0; index < 4; index++) {
      now += 100
      const client = await admit(20 + index)
      const open = control.output.pop()
      if (open?.type !== 'open') throw new Error('Missing open')
      const upstream = peer(120 + index),
        nonce = nodeCrypto.random(16)
      core.connect(upstream, 'data')
      await core.receive(upstream.id, {
        type: 'attach',
        routeId: registered.routeId,
        connection: open.connection,
        nonce,
        mac: await attachMac(nodeCrypto, registered.token, registered.routeId, open.connection, nonce),
      })
      activeClients.push(client)
      activeUpstreams.push(upstream)
    }
    // Within < 1 s of all 4 active connections, a 5th simultaneous connection is still rejected with 4102.
    expect((await admit(29)).closed).toBe(4102)

    // Advance >= 1 s and have Mac upstream send DATA to slot 0: outbound host traffic must NOT refresh client lastActive.
    now += 1_500
    await core.receive(activeUpstreams[0]!.id, { type: 'data', data: new Uint8Array([1, 2, 3]) })
    // Meanwhile slot 1 receives real inbound client DATA, refreshing its lastActive.
    await core.receive(activeClients[1]!.id, { type: 'data', data: new Uint8Array([4]) })

    const fifth = await admit(30)
    expect(fifth.output[0]?.type).toBe('admitted')
    expect(activeClients[0]!.closed).toBe(4201)
    expect(activeUpstreams[0]!.closed).toBe(1000)
    expect(activeClients[1]!.closed).toBeUndefined()
  })

  it('splices pre-warmed ZERO_8 standby DATA in 0-RTT, rejects standby nonce replay, preserves strict outer cover, and cleans up standby sockets', async () => {
    const now = Date.now(),
      relayId = nodeCrypto.random(16),
      data = await credentials(now, relayId),
      control = peer(1),
      zeroConnection = new Uint8Array(8),
      peerMetrics = (coverActive: boolean) => () => ({
        bufferedBytes: 0,
        pendingWriteBytes: 0,
        writtenBytes: 0,
        coverActive,
      })
    const core = new RelayCore({ crypto: nodeCrypto, relayId, openRegistration: true, now: () => now })
    core.connect(control, 'host')
    await core.receive(1, { type: 'hello' })
    const challenge = control.output.shift()
    if (challenge?.type !== 'challenge') throw new Error('Missing challenge')
    const input = registrationInput(relayId, challenge.nonce, data.day, data.publicKey)
    await core.receive(1, {
      type: 'register',
      day: data.day,
      routePub: data.publicKey,
      signature: await nodeCrypto.sign(data.key, input),
      regMac: new Uint8Array(16),
      previous: new Uint8Array(32),
      alternate: false,
    })
    const registered = control.output.shift()
    if (registered?.type !== 'registered') throw new Error('Missing registration')
    control.output.length = 0

    // Attach standby DATA with ZERO_8 connection ID; replay of the same nonce is rejected with 4100.
    const standby1 = { ...peer(10), outerCoverSkipped: true, metrics: peerMetrics(false) }
    const nonce1 = nodeCrypto.random(16),
      mac1 = await attachMac(nodeCrypto, registered.token, registered.routeId, zeroConnection, nonce1)
    core.connect(standby1, 'data')
    await core.receive(10, { type: 'attach', routeId: registered.routeId, connection: zeroConnection, nonce: nonce1, mac: mac1 })
    expect(standby1.output.map(m => m.type)).toEqual(['attached'])
    expect(standby1.spliced).toBe(false)

    const replayStandby = peer(11)
    core.connect(replayStandby, 'data')
    await core.receive(11, { type: 'attach', routeId: registered.routeId, connection: zeroConnection, nonce: nonce1, mac: mac1 })
    expect(replayStandby.closed).toBe(4100)

    // Strict client — even after >= 3 s when its outer cover timer already finished (`coverActive === false`) —
    // has `outerCoverSkipped === false` and must NOT splice onto an uncovered adaptive standby socket.
    const strictClient = { ...peer(12), outerCoverSkipped: false, metrics: peerMetrics(false) }
    core.connect(strictClient, 'client')
    await core.receive(12, { type: 'admit', proof: await makeProof(nodeCrypto, data.device.seed, data.pass, now) })
    expect(strictClient.spliced).toBe(false)
    expect(control.output.at(-1)?.type).toBe('open')
    core.disconnect(12)
    control.output.length = 0

    // Adaptive client (`outerCoverSkipped === true`) splices immediately in 0-RTT without emitting OPEN on control!
    const adaptiveClient = { ...peer(13), outerCoverSkipped: true, metrics: peerMetrics(false) }
    core.connect(adaptiveClient, 'client')
    await core.receive(13, { type: 'admit', proof: await makeProof(nodeCrypto, data.device.seed, data.pass, now) })
    expect(control.output).toEqual([])
    expect(adaptiveClient.output.map(m => m.type)).toEqual(['admitted', 'spliced'])
    expect(standby1.output.map(m => m.type)).toEqual(['attached', 'spliced'])
    expect(adaptiveClient.spliced).toBe(true)
    expect(standby1.spliced).toBe(true)
    await core.receive(13, { type: 'data', data: new Uint8Array([7, 8]) })
    expect(standby1.output.at(-1)).toEqual({ type: 'data', data: new Uint8Array([7, 8]) })
    core.disconnect(13)

    // Remaining standby sockets close cleanly when control disconnects.
    const standby2 = peer(14),
      nonce2 = nodeCrypto.random(16)
    core.connect(standby2, 'data')
    await core.receive(14, {
      type: 'attach',
      routeId: registered.routeId,
      connection: zeroConnection,
      nonce: nonce2,
      mac: await attachMac(nodeCrypto, registered.token, registered.routeId, zeroConnection, nonce2),
    })
    expect(standby2.closed).toBeUndefined()

    // Over a long-lived route registration (> 256 standby cycles), FIFO nonce eviction keeps fresh standby attaches working
    // while still rejecting recent nonce replays.
    let recentNonce!: Uint8Array
    let recentMac!: Uint8Array
    for (let cycle = 0; cycle < 265; cycle++) {
      const id = 100 + cycle
      const item = peer(id)
      const nonce = nodeCrypto.random(16)
      const mac = await attachMac(nodeCrypto, registered.token, registered.routeId, zeroConnection, nonce)
      core.connect(item, 'data')
      await core.receive(id, { type: 'attach', routeId: registered.routeId, connection: zeroConnection, nonce, mac })
      expect(item.closed).toBeUndefined()
      expect(item.output.map(m => m.type)).toEqual(['attached'])
      recentNonce = nonce
      recentMac = mac
      core.disconnect(id)
    }
    const recentReplay = peer(999)
    core.connect(recentReplay, 'data')
    await core.receive(999, {
      type: 'attach',
      routeId: registered.routeId,
      connection: zeroConnection,
      nonce: recentNonce,
      mac: recentMac,
    })
    expect(recentReplay.closed).toBe(4100)

    core.disconnect(1)
    expect(standby2.closed).toBe(1000)
  })

  it('negotiates X-Latch-Cover: adaptive, preserves strict outer cover on mixed strict-client/adaptive-host cold OPENs, and replenishes standby DATA', async () => {
    const now = Date.now(),
      certificate = createTransportCertificate(now, 3_600_000, 'localhost'),
      relayId = nodeCrypto.random(16),
      registrationToken = nodeCrypto.random(32),
      data = await credentials(now, relayId)
    const relay = await startRelay({
      cert: certificate.cert,
      key: certificate.key,
      relayId,
      registrationToken,
      host: '127.0.0.1',
      port: 0,
    })
    cleanup.push(() => relay.close())
    const spki = createHash('sha256').update(certificate.spki).digest()
    const endpoint = {
      url: new URL(`https://localhost:${relay.port}`),
      ca: certificate.cert,
      spki,
      relayId,
      registrationToken,
      resolveAddress: async () => '127.0.0.1',
    }
    const control = await RelayControl.connect({
      ...endpoint,
      profile: 'outer-pad-v2',
      coverMode: 'adaptive',
    })
    cleanup.push(() => control.close())
    expect(control.supportsDataStandby).toBe(true)
    const registered = await control.register({ routeKey: data.key, day: data.day, alternate: false })
    expect(registered.status).toBe(0)
    control.setStandbyRoute(registered.routeId)

    // Wait for the pre-warmed standby DATA socket to attach (1 control + 1 standby = 2 connections).
    await vi.waitFor(() => expect(relay.status().connections).toBe(2), { timeout: 5_000, interval: 25 })

    // Connect an adaptive client socket directly to verify X-Latch-Cover: adaptive skips outer cover.
    const clientSocket = await connectRelay({
      url: new URL(`https://localhost:${relay.port}/v1/c`),
      ca: certificate.cert,
      spki,
      profile: 'outer-pad-v2',
      coverMode: 'adaptive',
      address: '127.0.0.1',
    })
    cleanup.push(() => clientSocket.close())
    expect(clientSocket.outerCoverSkipped).toBe(true)
    expect(clientSocket.metrics().coverActive).toBe(false)
    clientSocket.close()

    // Connect an adaptive client tunnel: it splices in 0-RTT onto the standby DATA socket and hands off via control.accept(),
    // while RelayControl automatically replenishes the standby socket in the background!
    const accepting = control.accept()
    const clientTunnel = await connectRelayTunnel({
      url: new URL(`https://localhost:${relay.port}`),
      ca: certificate.cert,
      spki,
      relayId,
      pass: data.pass,
      holderKey: data.device.seed,
      profile: 'outer-pad-v2',
      coverMode: 'adaptive',
      resolveAddress: async () => '127.0.0.1',
    })
    cleanup.push(() => {
      clientTunnel.destroy()
    })
    expect(clientTunnel.outerCoverActive()).toBe(false)
    const accepted = await accepting
    cleanup.push(() => {
      accepted.finishSetup()
      accepted.stream.destroy()
    })

    // Verify bidirectional data flow across the 0-RTT standby tunnel and automatic replenishment (control + 1 active pair + 1 standby = 4).
    const received = new Promise<Buffer>(resolve => accepted.stream.once('data', chunk => resolve(Buffer.from(chunk))))
    clientTunnel.write(Buffer.from('zero-rtt-standby'))
    expect((await received).toString('utf8')).toBe('zero-rtt-standby')
    await vi.waitFor(() => expect(relay.status().connections).toBe(4), { timeout: 5_000, interval: 25 })

    // A strict client connecting while Host RelayControl is in adaptive mode must NOT splice onto the uncovered standby socket
    // AND its cold /v1/d ATTACH (via X-Latch-Open) must keep outer cover active on both legs!
    const strictAccepting = control.accept()
    const strictClientTunnel = await connectRelayTunnel({
      url: new URL(`https://localhost:${relay.port}`),
      ca: certificate.cert,
      spki,
      relayId,
      pass: data.pass,
      holderKey: data.device.seed,
      profile: 'outer-pad-v2',
      coverMode: 'strict',
      resolveAddress: async () => '127.0.0.1',
    })
    cleanup.push(() => {
      strictClientTunnel.destroy()
    })
    expect(strictClientTunnel.outerCoverActive()).toBe(true)
    const strictAccepted = await strictAccepting
    cleanup.push(() => {
      strictAccepted.finishSetup()
      strictAccepted.stream.destroy()
    })
    expect(strictAccepted.stream.outerCoverActive()).toBe(true)
    const strictReceived = new Promise<Buffer>(resolve => strictAccepted.stream.once('data', chunk => resolve(Buffer.from(chunk))))
    strictClientTunnel.write(Buffer.from('strict-covered-both-legs'))
    expect((await strictReceived).toString('utf8')).toBe('strict-covered-both-legs')

    // Switching coverMode to 'strict' immediately tears down the uncovered standby socket (leaving control + 2 active pairs = 5).
    control.setCoverMode('strict')
    await vi.waitFor(() => expect(relay.status().connections).toBe(5), { timeout: 5_000, interval: 25 })

    // Close the active tunnels, re-enable adaptive standby without calling accept(), let a client splice into readySetups,
    // and verify drop(routeId) destroys the queued readySetup instead of leaking it to a future accept().
    clientTunnel.destroy()
    accepted.stream.destroy()
    strictClientTunnel.destroy()
    strictAccepted.stream.destroy()
    await vi.waitFor(() => expect(relay.status().connections).toBe(1), { timeout: 5_000, interval: 25 })
    control.setCoverMode('adaptive')
    await vi.waitFor(() => expect(relay.status().connections).toBe(2), { timeout: 5_000, interval: 25 })
    const queuedClient = await connectRelayTunnel({
      url: new URL(`https://localhost:${relay.port}`),
      ca: certificate.cert,
      spki,
      relayId,
      pass: data.pass,
      holderKey: data.device.seed,
      profile: 'outer-pad-v2',
      coverMode: 'adaptive',
      resolveAddress: async () => '127.0.0.1',
    })
    cleanup.push(() => {
      queuedClient.destroy()
    })
    await control.drop(registered.routeId)
    await vi.waitFor(() => expect(relay.status().connections).toBe(1), { timeout: 5_000, interval: 25 })
  })
})
