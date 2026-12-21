import { createHmac, generateKeyPairSync, scryptSync, webcrypto } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { hex, REGISTRATION_WORK } from '@latch-code/link-wire'
import { nodeCrypto } from '@latch-code/link-client/crypto'
import { addressPrefix } from '@latch-code/relay'
import { webLinkCrypto } from '../src/crypto.ts'
import { createEdgeWorker } from '../src/edge.ts'
import releasedWorker from '../src/worker.ts'
import { edgeAddressPrefix } from '../src/prefix.ts'
import { checkWork, encodeWorkRequest, scrypt } from '../src/scrypt.ts'
import type { EdgeEnv, EdgeSubtle } from '../src/platform.ts'
import { FakeClock, FakeObjects, FakeResponse, fakePlatform, request } from './harness.ts'

const subtle = webcrypto.subtle as unknown as EdgeSubtle
const ADMIN = 'a'.repeat(40)
function setup(overrides: Partial<EdgeEnv> = {}) {
  const clock = new FakeClock(),
    platform = fakePlatform(clock)
  let env: EdgeEnv = {}
  const objects = new FakeObjects(platform, () => env)
  env = {
    NODE: objects.namespace(),
    NODE_HOSTS: 'latch-relay-ne.example.workers.dev, ne.relay.example',
    LOCATION_HINT: 'apac-ne',
    RELAY_ID: hex(new Uint8Array(16).fill(7)),
    OPEN_REGISTRATION: 'true',
    RELAY_SIGNING_SEED: hex(new Uint8Array(32).fill(9)),
    ADMIN_TOKEN: ADMIN,
    ...overrides,
  }
  return { worker: createEdgeWorker(platform), env, objects }
}
const upgrade = (extra: Record<string, string | undefined> = {}) =>
  Object.fromEntries(
    Object.entries({
      upgrade: 'websocket',
      connection: 'Upgrade',
      'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==',
      'sec-websocket-version': '13',
      'sec-websocket-protocol': 'latch-relay.2',
      'cf-connecting-ip': '203.0.113.77',
      ...extra,
    }).filter((entry): entry is [string, string] => entry[1] !== undefined),
  )

describe('edge Worker front', () => {
  it('serves the published entry: health in the Worker, a checked upgrade at the shard object', async () => {
    const t = setup()
    const url = 'https://latch-relay-ne.example.workers.dev'
    expect((await releasedWorker.fetch(request(`${url}/healthz`, 'GET'), t.env)).status).toBe(200)
    expect(t.objects.requests).toEqual([])
    expect((await releasedWorker.fetch(request(`${url}/v1/c/0`, 'GET', upgrade()), t.env)).status).toBe(101)
    expect(t.objects.requests.map(item => item.url)).toEqual(['https://node/ws'])
  })
  it('routes a checked upgrade to the shard object near its hint and passes only the role and the prefix', async () => {
    const t = setup({ SHARDS: '2' })
    for (const host of ['latch-relay-ne.example.workers.dev', 'ne.relay.example']) {
      const response = await t.worker.fetch(request(`https://${host}/v1/c/1`, 'GET', upgrade()), t.env)
      expect(response.status).toBe(101)
    }
    const sent = t.objects.requests.filter(item => item.url === 'https://node/ws')
    expect(sent.map(item => item.headers)).toEqual([
      { Upgrade: 'websocket', 'X-Latch-Role': 'client', 'X-Latch-Prefix': '203.0.113.0/24' },
      { Upgrade: 'websocket', 'X-Latch-Role': 'client', 'X-Latch-Prefix': '203.0.113.0/24' },
    ])
    expect(JSON.stringify(t.objects.requests)).not.toContain('203.0.113.77')
    expect(sent[0]!.name).toBe(`${t.env.RELAY_ID}:1:1`)
    expect(t.objects.hints.get(sent[0]!.name)).toBe('apac-ne')
  })

  it('refuses what the self-hosted relay refuses, without saying why', async () => {
    const t = setup()
    const url = 'https://latch-relay-ne.example.workers.dev'
    for (const [path, headers, status] of [
      ['/v1/c/0', upgrade({ origin: 'https://evil.example' }), 400],
      ['/v1/c/0', upgrade({ 'sec-websocket-extensions': 'permessage-deflate' }), 400],
      ['/v1/c/0', upgrade({ 'sec-websocket-protocol': 'latch-relay.1' }), 400],
      ['/v1/c/0', upgrade({ 'sec-websocket-key': 'short' }), 400],
      ['/v1/c/0', upgrade({ 'content-length': '3' }), 400],
      ['/v1/c/0', upgrade({ 'cf-connecting-ip': undefined }), 400],
      ['/v1/c/0', upgrade({ 'cf-connecting-ip': 'not-an-ip' }), 400],
      ['/v1/c/1', upgrade(), 400],
      ['/v1/c', upgrade(), 404],
      ['/v1/x/0', upgrade(), 404],
      ['/v1/c/0?pass=1', upgrade(), 404],
    ] as const) {
      const response = await t.worker.fetch(request(`${url}${path}`, 'GET', headers), t.env)
      expect(response.status).toBe(status)
      expect(await response.text()).toBe('')
    }
    // Edge-consumed handshake headers may be absent.
    const minimal = upgrade({ 'sec-websocket-key': undefined, 'sec-websocket-version': undefined, connection: undefined })
    expect((await t.worker.fetch(request(`${url}/v1/h/0`, 'GET', minimal), t.env)).status).toBe(101)
    expect((await t.worker.fetch(request('https://other.example/v1/c/0', 'GET', upgrade()), t.env)).status).toBe(503)
    // Without a hint the platform places the node itself.
    const unhinted = setup({ LOCATION_HINT: undefined })
    expect((await unhinted.worker.fetch(request(`${url}/v1/c/0`, 'GET', upgrade()), unhinted.env)).status).toBe(101)
    expect([...unhinted.objects.hints.values()]).toEqual([undefined])
    for (const env of [{ RELAY_SIGNING_SEED: undefined }, { RELAY_ID: 'zz' }, { SHARDS: '17' }, { LOCATION_HINT: 'mars' }]) {
      const broken = setup(env)
      expect((await broken.worker.fetch(request(`${url}/v1/c/0`, 'GET', upgrade()), broken.env)).status).toBe(503)
    }
  })

  it('serves health openly and status and drain only with the admin token', async () => {
    const t = setup()
    const url = 'https://latch-relay-ne.example.workers.dev'
    expect((await t.worker.fetch(request(`${url}/healthz`), t.env)).status).toBe(200)
    for (const authorization of [undefined, 'Bearer short', `Bearer ${'b'.repeat(40)}`, ADMIN])
      expect((await t.worker.fetch(request(`${url}/admin/status`, 'GET', authorization ? { authorization } : {}), t.env)).status).toBe(404)
    const status = (await t.worker.fetch(
      request(`${url}/admin/status`, 'GET', { authorization: `Bearer ${ADMIN}` }),
      t.env,
    )) as FakeResponse
    expect(status.status).toBe(200)
    expect(JSON.parse(status.body!).shards[0]).toMatchObject({ ready: true, routes: 0, pairs: 0, startedAt: expect.any(Number) })
    expect((await t.worker.fetch(request(`${url}/admin/drain`, 'GET', { authorization: `Bearer ${ADMIN}` }), t.env)).status).toBe(404)
    expect((await t.worker.fetch(request(`${url}/admin/drain`, 'POST', { authorization: `Bearer ${ADMIN}` }), t.env)).status).toBe(200)
    // Health never reaches a node object (no billed request); the drain shows in the admin status.
    expect((await t.worker.fetch(request(`${url}/healthz`), t.env)).status).toBe(200)
    const drained = (await t.worker.fetch(
      request(`${url}/admin/status`, 'GET', { authorization: `Bearer ${ADMIN}` }),
      t.env,
    )) as FakeResponse
    expect(JSON.parse(drained.body!).shards[0]).toMatchObject({ ready: false, draining: true })
    const requests = t.objects.requests.length
    await t.worker.fetch(request(`${url}/healthz`), t.env)
    expect(t.objects.requests.length).toBe(requests)
    const unset = setup({ ADMIN_TOKEN: undefined })
    expect((await unset.worker.fetch(request(`${url}/admin/drain`, 'POST', { authorization: `Bearer ${ADMIN}` }), unset.env)).status).toBe(
      404,
    )
  })

  it('serves the stateless zero-knowledge APNs push bridge (/v1/push) without waking Durable Objects', async () => {
    const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
    const apnsPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
    const outbound: Array<{ url: string; headers: Record<string, string>; body: string }> = []
    const clock = new FakeClock()
    const platform = fakePlatform(clock, {
      fetch: async (targetUrl, init) => {
        outbound.push({ url: targetUrl, headers: init.headers ?? {}, body: String(init.body ?? '') })
        return { status: 200, text: async () => '' }
      },
    })
    let env: EdgeEnv = {}
    const objects = new FakeObjects(platform, () => env)
    const PUSH_TOKEN = 'p'.repeat(40)
    env = {
      NODE: objects.namespace(),
      NODE_HOSTS: 'latch-relay-ne.example.workers.dev',
      LOCATION_HINT: 'apac-ne',
      RELAY_ID: hex(new Uint8Array(16).fill(7)),
      OPEN_REGISTRATION: 'true',
      RELAY_SIGNING_SEED: hex(new Uint8Array(32).fill(9)),
      PUSH_TOKEN,
      APNS_KEY_PEM: apnsPem,
      APNS_KEY_ID: 'ABC1234567',
      APNS_TEAM_ID: 'TEAM123456',
      APNS_TOPIC: 'codes.latch.ios',
    }
    const worker = createEdgeWorker(platform)
    const url = 'https://latch-relay-ne.example.workers.dev/v1/push'
    const payload = new TextEncoder().encode(
      JSON.stringify({
        deviceToken: 'a'.repeat(64),
        kind: 'alert',
        attention: 'completed',
        ticket: 'ticket_1234567890abcdef',
        route: '11111111-2222-4333-8444-555555555555',
        badge: 1,
      }),
    )
    // Unauthenticated or wrong token is 404 (no oracle).
    expect((await worker.fetch(request(url, 'POST', {}, payload), env)).status).toBe(404)
    expect((await worker.fetch(request(url, 'POST', { authorization: `Bearer ${'x'.repeat(40)}` }, payload), env)).status).toBe(404)

    // Authorized push signs ES256 JWT, uses 24h TTL for completed, and NEVER wakes a Durable Object.
    const ok = (await worker.fetch(
      request(url, 'POST', { authorization: `Bearer ${PUSH_TOKEN}`, 'content-type': 'application/json' }, payload),
      env,
    )) as FakeResponse
    expect(ok.status).toBe(200)
    expect(JSON.parse(ok.body!)).toEqual({ delivery: 'accepted', status: 200 })
    expect(objects.requests).toEqual([])
    expect(outbound).toHaveLength(1)
    expect(outbound[0]!.url).toBe(`https://api.push.apple.com/3/device/${'a'.repeat(64)}`)
    expect(outbound[0]!.headers['apns-topic']).toBe('codes.latch.ios')
    expect(outbound[0]!.headers['apns-push-type']).toBe('alert')
    expect(Number(outbound[0]!.headers['apns-expiration']) - Math.floor(clock.now / 1000)).toBe(86_400)
    expect(JSON.parse(outbound[0]!.body)).toMatchObject({
      aps: {
        alert: { title: 'Latch', subtitle: '会话已完成', body: '一个会话已完成，点按查看结果。' },
        category: 'latch.session.ready',
        badge: 1,
      },
      route: '11111111-2222-4333-8444-555555555555',
      ticket: 'ticket_1234567890abcdef',
    })

    // Live Activity start (with closed-vocabulary preview + sealed session) and end both work via the same bridge.
    const startPayload = new TextEncoder().encode(
      JSON.stringify({
        deviceToken: 'a'.repeat(64),
        kind: 'live-activity-start',
        attention: 'approval',
        ticket: 'ticket_1234567890abcdef',
        route: '11111111-2222-4333-8444-555555555555',
        agent: 'codex',
        approvalPreview: { approvalOperation: 'runCommand', approvalCommand: 'swift test', approvalAgent: 'codex' },
        approvalSession: 'A'.repeat(64),
      }),
    )
    const startRes = (await worker.fetch(
      request(url, 'POST', { authorization: `Bearer ${PUSH_TOKEN}`, 'content-type': 'application/json' }, startPayload),
      env,
    )) as FakeResponse
    expect(startRes.status).toBe(200)
    expect(outbound[1]!.headers['apns-topic']).toBe('codes.latch.ios.push-type.liveactivity')
    expect(outbound[1]!.headers['apns-push-type']).toBe('liveactivity')
    expect(JSON.parse(outbound[1]!.body).aps).toMatchObject({
      event: 'start',
      'attributes-type': 'LatchQuestionAttributes',
      attributes: { approval: true, route: '11111111-2222-4333-8444-555555555555', ticket: 'ticket_1234567890abcdef' },
      'content-state': {
        approvalOperation: 'runCommand',
        approvalCommand: 'swift test',
        approvalAgent: 'codex',
        approvalSession: 'A'.repeat(64),
      },
    })

    const endPayload = new TextEncoder().encode(
      JSON.stringify({
        deviceToken: 'a'.repeat(64),
        kind: 'live-activity-end',
        ticket: 'ticket_1234567890abcdef',
        route: '11111111-2222-4333-8444-555555555555',
        ttlSeconds: 300,
      }),
    )
    const endRes = (await worker.fetch(
      request(url, 'POST', { authorization: `Bearer ${PUSH_TOKEN}`, 'content-type': 'application/json' }, endPayload),
      env,
    )) as FakeResponse
    expect(endRes.status).toBe(200)
    expect(outbound[2]!.headers['apns-topic']).toBe('codes.latch.ios.push-type.liveactivity')
    expect(outbound[2]!.headers['apns-priority']).toBe('5')
    expect(JSON.parse(outbound[2]!.body).aps).toMatchObject({ event: 'end', 'content-state': {} })

    // Sealed alertSession passes through with mutable-content: 1, and badge-sync uses apns-push-type: alert + priority 5.
    const sealedAlertPayload = new TextEncoder().encode(
      JSON.stringify({
        deviceToken: 'a'.repeat(64),
        kind: 'alert',
        attention: 'completed',
        ticket: 'ticket_1234567890abcdef',
        route: '11111111-2222-4333-8444-555555555555',
        badge: 1,
        alertSession: 'B'.repeat(64),
      }),
    )
    const sealedRes = (await worker.fetch(
      request(url, 'POST', { authorization: `Bearer ${PUSH_TOKEN}`, 'content-type': 'application/json' }, sealedAlertPayload),
      env,
    )) as FakeResponse
    expect(sealedRes.status).toBe(200)
    expect(JSON.parse(outbound[3]!.body)).toMatchObject({
      aps: { 'mutable-content': 1, badge: 1 },
      alertSession: 'B'.repeat(64),
    })

    const badgeSyncPayload = new TextEncoder().encode(
      JSON.stringify({
        deviceToken: 'a'.repeat(64),
        kind: 'badge-sync',
        route: '11111111-2222-4333-8444-555555555555',
        badge: 0,
      }),
    )
    const badgeRes = (await worker.fetch(
      request(url, 'POST', { authorization: `Bearer ${PUSH_TOKEN}`, 'content-type': 'application/json' }, badgeSyncPayload),
      env,
    )) as FakeResponse
    expect(badgeRes.status).toBe(200)
    expect(outbound[4]!.headers['apns-push-type']).toBe('alert')
    expect(outbound[4]!.headers['apns-priority']).toBe('5')
    expect(outbound[4]!.headers['apns-collapse-id']).toBe('badge:11111111-2222-4333-8444-555555555555')
    expect(JSON.parse(outbound[4]!.body)).toEqual({ aps: { badge: 0 } })

    // Withdrawing alerts handled elsewhere is a background push: no text, the base topic, priority 5, 1 h.
    const push = (body: Record<string, unknown>) =>
      worker.fetch(
        request(
          url,
          'POST',
          { authorization: `Bearer ${PUSH_TOKEN}`, 'content-type': 'application/json' },
          new TextEncoder().encode(JSON.stringify(body)),
        ),
        env,
      ) as Promise<FakeResponse>
    const dismissRes = await push({
      deviceToken: 'a'.repeat(64),
      kind: 'dismiss',
      route: '11111111-2222-4333-8444-555555555555',
      tickets: ['c'.repeat(32)],
      badge: 3,
    })
    expect(dismissRes.status).toBe(200)
    expect(outbound[5]!.headers).toMatchObject({ 'apns-push-type': 'background', 'apns-priority': '5', 'apns-topic': 'codes.latch.ios' })
    expect(outbound[5]!.headers['apns-collapse-id']).toBeUndefined()
    expect(Number(outbound[5]!.headers['apns-expiration']) - Math.floor(clock.now / 1000)).toBe(3_600)
    expect(JSON.parse(outbound[5]!.body)).toEqual({
      aps: { 'content-available': 1 },
      route: '11111111-2222-4333-8444-555555555555',
      dismiss: ['c'.repeat(32)],
      badgeCount: 3,
    })
    // Without PUSH_TOKEN the bearer is derived from the registration token; the token itself is refused.
    const registration = new Uint8Array(32).fill(5)
    const derived = createHmac('sha256', registration).update('latch-relay-push-bridge-v1').digest('hex')
    const { PUSH_TOKEN: _unused, OPEN_REGISTRATION: _open, ...rest } = env
    const byRegistration: EdgeEnv = { ...rest, REGISTRATION_TOKEN: hex(registration) }
    const sent = outbound.length
    expect(
      (await worker.fetch(request(url, 'POST', { authorization: `Bearer ${hex(registration)}` }, payload), byRegistration)).status,
    ).toBe(404)
    expect(outbound).toHaveLength(sent)
    expect((await worker.fetch(request(url, 'POST', { authorization: `Bearer ${derived}` }, payload), byRegistration)).status).toBe(200)
    expect(outbound).toHaveLength(sent + 1)
    outbound.length = sent
    for (const body of [
      { deviceToken: 'a'.repeat(64), kind: 'dismiss', route: '11111111-2222-4333-8444-555555555555', tickets: [] },
      {
        deviceToken: 'a'.repeat(64),
        kind: 'dismiss',
        route: '11111111-2222-4333-8444-555555555555',
        tickets: ['c'.repeat(32)],
        detail: 'stuck',
      },
      {
        deviceToken: 'a'.repeat(64),
        kind: 'alert',
        attention: 'completed',
        ticket: 'ticket_1234567890abcdef',
        route: '11111111-2222-4333-8444-555555555555',
        tickets: ['c'.repeat(32)],
      },
    ])
      expect((await push(body)).status).toBe(400)
    const stopped = await push({
      deviceToken: 'a'.repeat(64),
      kind: 'alert',
      attention: 'failed',
      detail: 'host-stopped',
      ticket: 'ticket_1234567890abcdef',
      route: '11111111-2222-4333-8444-555555555555',
    })
    expect(stopped.status).toBe(200)
    expect(JSON.parse(outbound.at(-1)!.body).aps.alert).toMatchObject({ subtitle: '被 Latch 重启打断' })
  })
})

describe('edge building blocks match the Node implementations', () => {
  it('WebCrypto LinkCrypto signs, derives and hashes as Node does', async () => {
    const crypto = webLinkCrypto(subtle, size => webcrypto.getRandomValues(new Uint8Array(size)))
    const seed = new Uint8Array(32).fill(3),
      input = Uint8Array.of(1, 2, 3)
    expect(await crypto.publicKey(seed)).toEqual(await nodeCrypto.publicKey(seed))
    expect(await crypto.sign(seed, input)).toEqual(await nodeCrypto.sign(seed, input))
    expect(await crypto.verify(await nodeCrypto.publicKey(seed), input, await nodeCrypto.sign(seed, input))).toBe(true)
    expect(await crypto.verify(await nodeCrypto.publicKey(seed), Uint8Array.of(9), await nodeCrypto.sign(seed, input))).toBe(false)
    expect(await crypto.hash(input)).toEqual(await nodeCrypto.hash(input))
    expect(await crypto.hmac(seed, input)).toEqual(await nodeCrypto.hmac(seed, input))
    expect(await crypto.derive(seed, input, input, 32)).toEqual(await nodeCrypto.derive(seed, input, input, 32))
  })

  it('computes the fairness prefix exactly as the self-hosted relay does', () => {
    for (const address of [
      '203.0.113.77',
      '::ffff:198.51.100.4',
      '2001:db8:abcd:12::1',
      '2001:0db8:0000:0001:0000:0000:0000:0001',
      '::1',
      '2400:cb00::',
      '64:ff9b::192.0.2.1',
      'FE80::1',
    ])
      expect(edgeAddressPrefix(address)).toBe(addressPrefix(address))
    for (const bad of ['', '1.2.3', '256.1.1.1', '1::2::3', 'gggg::1', '1.2.3.4.5', '1:2:3:4:5:6:7:8:9'])
      expect(() => edgeAddressPrefix(bad)).toThrow()
  })

  it('verifies registration work with the same scrypt as the self-hosted relay', async () => {
    const { N, r, p, keyLength, maxMemory } = REGISTRATION_WORK
    const password = Uint8Array.from({ length: 200 }, (_, index) => index),
      salt = new Uint8Array(32).fill(5)
    expect(hex(await scrypt(subtle, password, salt))).toBe(hex(scryptSync(password, salt, keyLength, { N, r, p, maxmem: maxMemory })))
    expect(await checkWork(subtle, encodeWorkRequest({ bits: 0, salt, input: password }))).toBe(true)
    expect(await checkWork(subtle, encodeWorkRequest({ bits: 0, salt, input: password.subarray(0, 8) }))).toBe(false)
    expect(await checkWork(subtle, Uint8Array.of(23, ...salt, ...password))).toBe(false)
  }, 30_000)
})
