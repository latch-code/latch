import { createHash, createHmac, randomBytes, randomUUID, X509Certificate } from 'node:crypto'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { createServer, type Server } from 'node:https'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { makeTestTls } from '@latch-code/testkit'
import { bridgeDeliver, type AppleMessage } from '../src/apple-push.ts'
import { postRelayPush, relayPushBearer, RelayPushBridges, type RelayPushTarget } from '../src/relay-push.ts'

const cleanup: Array<() => Promise<void> | void> = []
afterEach(async () => {
  for (const close of cleanup.splice(0).toReversed()) await close()
})

const alert = (): AppleMessage => ({
  kind: 'alert',
  token: 'a'.repeat(64),
  route: randomUUID(),
  ticket: 'b'.repeat(32),
  attention: 'completed',
})

function target(fingerprint: string, extra: Partial<RelayPushTarget> = {}): RelayPushTarget {
  return { relayId: fingerprint, fingerprint, urls: [`https://${fingerprint}.example`], token: randomBytes(32), ...extra }
}

it('finds the relay that has a bridge, sends through it, and passes over one that answers 404', async () => {
  const calls: Array<{ fingerprint: string; body: string }> = []
  const answers: Record<string, (body: string) => { status: number; json?: unknown }> = {
    none: () => ({ status: 404 }),
    gone: body => (body === '{}' ? { status: 400 } : { status: 404 }),
    bridge: body => (body === '{}' ? { status: 400 } : { status: 200, json: { delivery: 'accepted', status: 200 } }),
  }
  let listed = [target('none'), target('gone'), target('bridge')]
  let changed = 0
  const bridges = new RelayPushBridges({
    targets: () => listed,
    resolve: async () => ({ address: '127.0.0.1', permitted: () => true }),
    post: async (relay, _url, body) => {
      calls.push({ fingerprint: relay.fingerprint, body })
      return answers[relay.fingerprint]!(body)
    },
    changed: () => changed++,
    probeIntervalMs: 60_000,
  })
  cleanup.push(() => bridges.close())
  expect(bridges.ready()).toBe(false)
  await bridges.tick()
  expect(bridges.ready()).toBe(true)
  expect(changed).toBe(1)
  // Probes are an empty body; a relay without a bridge is not asked again within the hour.
  expect(calls.map(call => [call.fingerprint, call.body])).toEqual([
    ['none', '{}'],
    ['gone', '{}'],
    ['bridge', '{}'],
  ])
  await bridges.tick()
  expect(calls).toHaveLength(3)

  // `gone` lost its bridge after the probe: the push goes on to the next relay and `gone` is remembered as absent.
  calls.length = 0
  expect(await bridges.send(alert(), new AbortController().signal)).toBe('accepted')
  expect(calls.map(call => call.fingerprint)).toEqual(['gone', 'bridge'])
  expect(JSON.parse(calls[1]!.body)).toMatchObject({ kind: 'alert', attention: 'completed' })
  calls.length = 0
  await bridges.send(alert(), new AbortController().signal)
  expect(calls.map(call => call.fingerprint)).toEqual(['bridge'])

  // A changed relay list asks every relay again, except a bridge already known.
  calls.length = 0
  listed = [target('none'), target('bridge', { fingerprint: 'bridge' })]
  await bridges.tick()
  expect(calls.map(call => call.fingerprint)).toEqual(['none'])

  // No relay left with a bridge: not ready, and a push says retry.
  listed = [target('none')]
  await bridges.tick()
  expect(bridges.ready()).toBe(false)
  expect(changed).toBe(2)
  expect(await bridges.send(alert(), new AbortController().signal)).toBe('retry')
})

it('sends to a pinned relay only after its key and name check out, with the registration key as the bearer', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'latch-test-relay-push-'))
  cleanup.push(() => rm(dir, { recursive: true, force: true }))
  const tls = await makeTestTls(join(dir, 'tls'))
  const cert = await readFile(tls.certPath)
  const seen: Array<{ authorization?: string; body: string }> = []
  const server: Server = createServer({ cert, key: await readFile(tls.keyPath), minVersion: 'TLSv1.3' }, (req, res) => {
    let body = ''
    req.on('data', chunk => (body += String(chunk)))
    req.on('end', () => {
      seen.push({ ...(req.headers.authorization ? { authorization: req.headers.authorization } : {}), body })
      res.writeHead(400, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ delivery: 'invalid-request' }))
    })
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  cleanup.push(() => new Promise<void>(resolve => server.close(() => resolve())))
  const url = new URL(`https://${tls.hostname}:${(server.address() as AddressInfo).port}/v1/push`)
  const spki = createHash('sha256')
    .update(new X509Certificate(cert).publicKey.export({ type: 'spki', format: 'der' }))
    .digest()
  const token = randomBytes(32)
  const resolve = async () => ({ address: '127.0.0.1', permitted: () => true })

  const reply = await postRelayPush({ resolve }, { spki, token }, url, '{}', AbortSignal.timeout(5_000))
  expect(reply.status).toBe(400)
  // The bearer is derived: the registration token itself is never on the wire.
  expect(seen).toEqual([{ authorization: `Bearer ${relayPushBearer(token)}`, body: '{}' }])
  expect(relayPushBearer(token)).toBe(createHmac('sha256', token).update('latch-relay-push-bridge-v1').digest('hex'))
  expect(seen[0]!.authorization).not.toContain(token.toString('hex'))

  // A different pinned key, a lease that is no longer permitted, or an unpinned self-signed node: nothing is written.
  await expect(postRelayPush({ resolve }, { spki: randomBytes(32), token }, url, '{}', AbortSignal.timeout(5_000))).rejects.toThrow(
    'Relay certificate identity mismatch',
  )
  await expect(
    postRelayPush(
      { resolve: async () => ({ address: '127.0.0.1', permitted: () => false }) },
      { spki, token },
      url,
      '{}',
      AbortSignal.timeout(5_000),
    ),
  ).rejects.toThrow('Relay egress unavailable')
  await expect(postRelayPush({ resolve }, { token }, url, '{}', AbortSignal.timeout(5_000))).rejects.toThrow()
  expect(seen).toHaveLength(1)
  // Errors carry fixed text, never the bearer.
  const failure = await postRelayPush({ resolve }, { spki: randomBytes(32), token }, url, '{}', AbortSignal.timeout(5_000)).catch(
    (error: Error) => error.message,
  )
  expect(failure).not.toContain(token.toString('hex'))
  expect(failure).not.toContain(relayPushBearer(token))
})

it('keeps working with a relay that predates the withdraw push and the restart detail', async () => {
  const bodies: Array<Record<string, unknown>> = []
  // An older relay refuses any field or kind it does not know with 400.
  const old = async (body: string) => {
    const parsed = JSON.parse(body) as Record<string, unknown>
    bodies.push(parsed)
    return parsed.kind === 'dismiss' || parsed.kind === 'badge-sync' || parsed.detail === 'host-stopped' || 'alertSession' in parsed
      ? { status: 400 }
      : { status: 200, json: { delivery: 'accepted', status: 200 } }
  }
  const signal = new AbortController().signal
  expect(await bridgeDeliver(old, { ...alert(), attention: 'failed', detail: 'host-stopped' }, { environment: 'sandbox' }, signal)).toBe(
    'accepted',
  )
  expect(bodies.map(body => [body.detail, body.environment])).toEqual([
    ['host-stopped', 'sandbox'],
    [undefined, 'sandbox'],
  ])
  bodies.length = 0
  // A sealed title it does not know is left out of the second try; the file's bundle topic travels with both.
  const sealed = 'B'.repeat(64)
  expect(await bridgeDeliver(old, { ...alert(), alertSession: sealed }, { topic: 'com.example.latch' }, signal)).toBe('accepted')
  expect(bodies.map(body => [body.alertSession, body.topic])).toEqual([
    [sealed, 'com.example.latch'],
    [undefined, 'com.example.latch'],
  ])
  bodies.length = 0
  // A badge push it cannot carry is dropped, not retried.
  const badge: AppleMessage = { ...alert(), kind: 'badge', badge: 1 }
  expect(await bridgeDeliver(old, badge, undefined, signal)).toBe('invalid')
  expect(bodies).toHaveLength(1)
  expect(bodies[0]).toMatchObject({ kind: 'badge-sync', badge: 1, collapseId: `badge:${badge.route}` })
  bodies.length = 0
  const dismiss: AppleMessage = { ...alert(), kind: 'dismiss', dismiss: ['c'.repeat(32)], badge: 2 }
  // A withdraw it cannot carry is dropped, not retried.
  expect(await bridgeDeliver(old, dismiss, undefined, signal)).toBe('invalid')
  expect(bodies).toEqual([
    { deviceToken: 'a'.repeat(64), kind: 'dismiss', route: dismiss.route, tickets: ['c'.repeat(32)], ttlSeconds: 3600, badge: 2 },
  ])
})
