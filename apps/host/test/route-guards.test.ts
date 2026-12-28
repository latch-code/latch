import { connect } from 'node:net'
import { setTimeout as delay } from 'node:timers/promises'
import { createHash, createPrivateKey, generateKeyPairSync, randomBytes, randomUUID, sign, type KeyObject } from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createTransportCertificate, openNativeHttp, type NativeHttpClient } from '@latch-code/link-client'
import { nodeCrypto } from '@latch-code/link-client/crypto'
import { invitationCode, nativeKnockSecret, nativeVerificationText, parsePairingPayload } from '@latch-code/link-wire'
import type { HarnessPlugin, ModelProvider } from '@latch-code/sdk'
import { testDeviceKey, type TestDevice } from '@latch-code/testkit'
import { startTestHost, type TestHost } from './helpers/host.ts'
import * as applePush from '../src/apple-push.ts'

const cleanups: Array<() => void | Promise<void>> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

const ADMIN = ['view', 'run', 'approve:standard', 'admin'] as const
const UNKNOWN_DEVICE = `dev_${'Z'.repeat(22)}`
const UNKNOWN_ENROLLMENT = `enr_${'Z'.repeat(22)}`

type Outcome = [status: number, error?: string]
type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'
/** A route as each caller sends it, with the status and error code that caller gets. */
type Row<Caller extends string> = [method: Method, path: string, body: unknown, expected: Partial<Record<Caller, Outcome>>]

function outcomeOf(status: number, body: unknown): Outcome {
  const error = typeof body === 'object' && body !== null ? (body as { error?: unknown }).error : undefined
  return typeof error === 'string' ? [status, error] : [status]
}

async function responseOutcome(response: Response): Promise<Outcome> {
  const text = await response.text()
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    parsed = undefined
  }
  return outcomeOf(response.status, parsed)
}

/** A phone paired through the native entry the way the App pairs, with its pairing opening still open. */
async function pairPhone(t: TestHost) {
  const created = await (await t.enroll({ listener: 'unix' })).request('native/pairings', { method: 'POST', body: {} })
  expect(created.status).toBe(201)
  const { invitation } = (await created.json()) as { invitation: { payload: string } }
  const payload = parsePairingPayload(invitation.payload),
    code = invitationCode(payload.secret)
  const rootSpki = payload.rootSpki
  const knockKey = createHash('sha256').update(code).digest()
  const device = createTransportCertificate()
  const verification = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
  const verificationSpki = verification.publicKey.export({ format: 'der', type: 'spki' })
  const open = async (options: Parameters<typeof openNativeHttp>[2]): Promise<NativeHttpClient> => {
    const socket = connect(t.host.nativePort!, '127.0.0.1')
    socket.on('error', () => {})
    const client = await openNativeHttp(socket, { path: 'direct' }, options)
    cleanups.push(() => client.close())
    return client
  }
  const pairing = await open({ rootSpki, knockKey, pairing: true })
  return {
    pairing,
    async enroll() {
      const answer = await pairing.request('POST', '/link/api/enrollments', {
        name: '守卫测试手机',
        publicKey: device.spki.toString('base64url'),
        invitation: code,
        gatewayHash: '0'.repeat(64),
        native: { certificate: device.cert, verificationKey: verificationSpki.toString('base64url') },
      })
      expect(answer.status).toBe(202)
      const { enrollment } = answer.body as { enrollment: { id: string; nonce: string } }
      await vi.waitFor(async () => {
        const status = await pairing.request('GET', `/link/api/enrollments/${enrollment.id}`)
        expect((status.body as { enrollment: { status: string } }).enrollment.status).toBe('approved')
      })
      const signature = sign('sha256', Buffer.from(`latch-enroll-v1\n${t.host.hostId}\n${enrollment.id}\n${enrollment.nonce}`), {
        key: createPrivateKey(device.key),
        dsaEncoding: 'ieee-p1363',
      }).toString('base64url')
      const completed = await pairing.request('POST', `/link/api/enrollments/${enrollment.id}/complete`, { signature })
      expect(completed.status).toBe(200)
      const deviceId = (completed.body as { device: { id: string } }).device.id
      const phoneKnockKey = await nodeCrypto.hash(await nativeKnockSecret(nodeCrypto, knockKey, device.spki, verificationSpki))
      const reopen = () =>
        open({
          rootSpki,
          knockKey: phoneKnockKey,
          certificate: device.cert,
          key: device.key,
        })
      const phone = await reopen()
      return { phone, reopen, deviceId, verificationKey: verification.privateKey }
    },
  }
}

async function verifyPhone(t: TestHost, phone: NativeHttpClient, deviceId: string, key: KeyObject): Promise<void> {
  const challenge = (await phone.request('POST', '/link/api/native/verification/challenge', { appOpenId: 'route-guard-open-0001' }))
    .body as { nonce: string; appOpenId: string; expiresAt: number }
  const text = nativeVerificationText(t.host.hostId, deviceId, challenge.nonce, challenge.expiresAt, challenge.appOpenId)
  const signature = sign('sha256', Buffer.from(text), { key, dsaEncoding: 'ieee-p1363' }).toString('base64url')
  expect((await phone.request('POST', '/link/api/native/verification', { signature })).status).toBe(200)
}

describe('route guards', () => {
  it('takes an actual approval to a registered phone through a content window and rejects the same hint after settlement', async () => {
    const delivered: applePush.AppleMessage[] = []
    const sender = vi.spyOn(applePush, 'appleSender').mockResolvedValue(async message => {
      // The silent push that lowers the badge after a decision is not one to open.
      if (message.kind !== 'badge') delivered.push(message)
      return 'accepted'
    })
    cleanups.push(() => sender.mockRestore())
    const t = await startTestHost({ native: { host: '127.0.0.1', port: 0 } })
    cleanups.push(() => t.close())
    const owner = await t.enroll({ listener: 'unix' })
    const { phone, reopen, deviceId, verificationKey } = await (await pairPhone(t)).enroll()
    const registration = { route: randomUUID(), token: randomBytes(32).toString('hex') }
    const subscriptions = '/link/api/native/attention-subscription',
      targets = '/link/api/native/attention-target'
    expect((await owner.request('native/attention-subscription', { method: 'POST', body: registration })).status).toBe(403)
    expect((await phone.request('POST', subscriptions, registration)).status).toBe(403)
    await verifyPhone(t, phone, deviceId, verificationKey)
    expect((await phone.request('POST', subscriptions, registration)).status).toBe(200)
    const readyApproval = (sessionId: string, notifications: number) =>
      vi.waitFor(
        async () => {
          expect(delivered).toHaveLength(notifications)
          // Push reads the driver's pending list, which can precede the approval's commit to session detail.
          const { approvals } = await t.host.bridge.detail(sessionId)
          expect(approvals).toHaveLength(1)
          return approvals[0]!
        },
        { timeout: 12000 },
      )
    const { sessionId } = await t.host.bridge.createTask({ prompt: '生成一份需要审批的报告', requestId: randomUUID() })
    const approval = await readyApproval(sessionId, 1)
    const hint = { route: registration.route, ticket: delivered[0]!.ticket }
    expect((await phone.request('POST', targets, hint)).body).toMatchObject({
      target: { session: sessionId, id: approval.id, kind: 'approval' },
    })
    const decision = await owner.request('approvals/' + approval.id, {
      method: 'POST',
      body: { decision: 'reject', requestId: randomUUID() },
    })
    expect(decision.status).toBe(200)
    expect((await phone.request('POST', targets, hint)).body).toEqual({ target: null })
    const second = await t.host.bridge.createTask({ prompt: '请审批这份报告', requestId: randomUUID() })
    const exact = await readyApproval(second.sessionId, 2)
    const freshHint = { route: registration.route, ticket: delivered[1]!.ticket }
    expect((await phone.request('POST', targets, freshHint)).body).toMatchObject({ target: { id: exact.id } })
    const acted = await phone.request('POST', '/link/api/approvals/' + exact.id, { decision: 'allow', requestId: randomUUID() })
    expect(acted.status).toBe(200)
    expect((await phone.request('POST', targets, freshHint)).body).toEqual({ target: null })

    // A background-woken Live Activity without an open content window may register ONLY its `update` token so deciding
    // on Mac dismisses the Lock Screen Live Activity, while subscription changes still require the verification window.
    const third = await t.host.bridge.createTask({ prompt: '后台灵动岛审批闭环', requestId: randomUUID() })
    const thirdApproval = await readyApproval(third.sessionId, 3)
    const thirdTicket = delivered[2]!.ticket
    const backgroundPhone = await reopen()
    const updateToken = randomBytes(32).toString('hex')
    const rotatedToken = randomBytes(32).toString('hex')
    expect(
      (await owner.request('native/attention-token', { method: 'POST', body: { route: registration.route, token: rotatedToken } })).status,
    ).toBe(403)
    expect((await backgroundPhone.request('POST', subscriptions, { disabled: true })).status).toBe(403)
    expect(
      (await backgroundPhone.request('POST', '/link/api/native/attention-token', { route: randomUUID(), token: rotatedToken })).status,
    ).toBe(409)
    expect(
      (await backgroundPhone.request('POST', '/link/api/native/attention-token', { route: registration.route, token: rotatedToken }))
        .status,
    ).toBe(200)
    expect((await backgroundPhone.request('POST', '/link/api/native/push/test', { target: 'apns' })).status).toBe(403)
    expect((await phone.request('POST', '/link/api/native/push/test', { target: 'apns' })).status).toBe(200)
    expect((await backgroundPhone.request('POST', '/link/api/native/attention-activity', { disabled: true })).status).toBe(400)
    expect(
      (
        await backgroundPhone.request('POST', '/link/api/native/attention-activity', {
          route: registration.route,
          ticket: thirdTicket,
          update: updateToken,
        })
      ).status,
    ).toBe(200)
    expect(
      (
        await owner.request('approvals/' + thirdApproval.id, {
          method: 'POST',
          body: { decision: 'allow', requestId: randomUUID() },
        })
      ).status,
    ).toBe(200)
    await vi.waitFor(() => {
      const endMsg = delivered.find(item => item.kind === 'end' && item.ticket === thirdTicket)
      expect(endMsg).toMatchObject({ kind: 'end', token: updateToken, ticket: thirdTicket })
    })
    await backgroundPhone.close()

    expect((await phone.request('POST', subscriptions, { disabled: true })).status).toBe(200)
  }, 20000)

  it('keeps every terminal route from a verified phone on the native entry', async () => {
    const t = await startTestHost({ native: { host: '127.0.0.1', port: 0 } })
    cleanups.push(() => t.close())
    const { phone, reopen, deviceId, verificationKey } = await (await pairPhone(t)).enroll()
    await verifyPhone(t, phone, deviceId, verificationKey)
    const base = '/link/api/tasks/session/terminals'
    const routes: Array<[Method, string, unknown?]> = [
      ['GET', base],
      ['POST', base, { cols: 80, rows: 24 }],
      ['GET', `${base}/term/stream`],
      ['POST', `${base}/term/input`, { data: 'bHM=' }],
      ['POST', `${base}/term/resize`, { cols: 80, rows: 24 }],
      ['POST', `${base}/term/attach`, {}],
      ['POST', `${base}/term/close`, {}],
    ]
    for (const [method, path, body] of routes) {
      const answer = await phone.request(method, path, body)
      expect([path, outcomeOf(answer.status, answer.body)]).toEqual([path, [403, 'local-only']])
    }
    const snapshot = await phone.request('GET', '/link/api/snapshot')
    expect((snapshot.body as { catalog: { features: { terminal?: boolean } } }).catalog.features.terminal).toBeUndefined()
  })

  it('keeps every device, enrollment, pairing and native route to its listeners and scopes', async () => {
    const t = await startTestHost({ tls: true, native: { host: '127.0.0.1', port: 0 } })
    cleanups.push(() => t.close())
    const desktop = await t.enroll({ listener: 'unix', name: 'Desktop' })
    const member = await t.enroll({ listener: 'unix', name: 'Member', scopes: ['view', 'run'] })
    const viewer = await t.enroll({ name: 'Viewer', scopes: ['view'] })
    const browser = await t.enroll({ name: 'Browser', scopes: [...ADMIN] })
    const phone = await t.enroll({ listener: 'tls', name: 'Phone', scopes: [...ADMIN] })
    const devices: Record<string, TestDevice> = { desktop, member, viewer, browser, phone }
    type Caller = 'anonymous' | 'loopback' | 'tls' | 'desktop' | 'member' | 'viewer' | 'browser' | 'phone'
    const call = (caller: Caller, method: Method, path: string, body: unknown): Promise<Response> => {
      const init = { method, ...(body === undefined ? {} : { body }) }
      if (caller === 'anonymous') return t.raw('unix', `api/${path}`, init)
      if (caller === 'loopback') return t.raw('loopback-tcp', `api/${path}`, init)
      if (caller === 'tls') return t.raw('tls', `api/${path}`, init)
      return devices[caller]!.request(path, init)
    }
    const raise = { scopes: ['view', 'run'] }
    const rows: Array<Row<Caller>> = [
      [
        'POST',
        'browser-provider/access',
        {},
        { browser: [403, 'local-only'], phone: [403, 'local-only'], desktop: [400, 'invalid-input'] },
      ],
      ['POST', 'browser-provider/input', {}, { browser: [403, 'local-only'], phone: [403, 'local-only'], desktop: [400, 'invalid-input'] }],
      [
        'POST',
        'browser-provider/input-result',
        {},
        { browser: [403, 'local-only'], phone: [403, 'local-only'], desktop: [400, 'invalid-input'] },
      ],
      [
        'POST',
        'tasks/session/browser-input',
        {},
        { browser: [403, 'browser-input-scope'], desktop: [403, 'browser-input-scope'], viewer: [403, 'browser-input-scope'] },
      ],
      ['POST', 'login', {}, { loopback: [410, 'login-removed'], browser: [410, 'login-removed'] }],
      ['POST', 'pair', {}, { tls: [410, 'login-removed'] }],
      ['GET', 'enrollment-info', undefined, { anonymous: [200], loopback: [200], tls: [200] }],
      [
        'POST',
        'host-proof',
        { nonce: 'n'.repeat(22) },
        { anonymous: [404, 'not-found'], loopback: [404, 'not-found'], tls: [200], browser: [404, 'not-found'] },
      ],
      ['POST', 'host-proof', { nonce: 'short' }, { tls: [400, 'invalid-input'] }],
      [
        'POST',
        'enrollment-invitation',
        { invitation: 'lpi1-AAAAAAAAAAAAAAAAAAAAAAAAAA' },
        { anonymous: [403, 'invitation-invalid'], loopback: [403, 'invitation-invalid'], tls: [403, 'invitation-invalid'] },
      ],
      [
        'POST',
        'enrollments',
        { publicKey: testDeviceKey().spki, name: 'x' },
        { loopback: [403, 'invitation-required'], tls: [403, 'invitation-required'], browser: [403, 'invitation-required'] },
      ],
      [
        'GET',
        `enrollments/${UNKNOWN_ENROLLMENT}`,
        undefined,
        { loopback: [404, 'enrollment-not-found'], anonymous: [404, 'enrollment-not-found'] },
      ],
      ['GET', `enrollments/${'e'.repeat(65)}`, undefined, { loopback: [404, 'enrollment-not-found'] }],
      ['DELETE', `enrollments/${UNKNOWN_ENROLLMENT}`, undefined, { tls: [404, 'enrollment-not-found'] }],
      [
        'POST',
        `enrollments/${UNKNOWN_ENROLLMENT}/prepare`,
        { signature: 'x' },
        { anonymous: [401, 'unauthorized'], tls: [401, 'unauthorized'] },
      ],
      ['POST', `enrollments/${UNKNOWN_ENROLLMENT}/complete`, { signature: 'x' }, { loopback: [404, 'enrollment-not-found'] }],
      ['GET', 'credentials/challenge', undefined, { browser: [404, 'not-found'] }],
      ['POST', 'credentials/challenge', {}, { anonymous: [401, 'unauthorized'], loopback: [401, 'unauthorized'] }],
      ['POST', 'credentials/renew', { nonce: 'x', signature: 'x' }, { anonymous: [401, 'unauthorized'], tls: [401, 'unauthorized'] }],
      ['GET', 'devices/current', undefined, { anonymous: [401, 'unauthorized'], viewer: [404, 'not-found'] }],
      ['PATCH', 'devices/current', { name: 'x' }, { anonymous: [401, 'unauthorized'], loopback: [401, 'unauthorized'] }],
      ['DELETE', 'devices/current', undefined, { anonymous: [401, 'unauthorized'] }],
      [
        'GET',
        'devices',
        undefined,
        {
          anonymous: [200],
          loopback: [401, 'unauthorized'],
          viewer: [403, 'scope-required'],
          member: [403, 'scope-required'],
          browser: [200],
        },
      ],
      [
        'DELETE',
        `devices/${UNKNOWN_DEVICE}`,
        undefined,
        {
          anonymous: [404, 'device-not-found'],
          loopback: [401, 'unauthorized'],
          viewer: [403, 'scope-required'],
          member: [403, 'scope-required'],
          browser: [404, 'device-not-found'],
        },
      ],
      ['DELETE', `devices/${browser.id}`, undefined, { browser: [409, 'current-device'] }],
      [
        'PATCH',
        `devices/${viewer.id}`,
        raise,
        {
          anonymous: [401, 'unauthorized'],
          viewer: [403, 'scope-required'],
          member: [403, 'scope-required'],
          browser: [403, 'local-only'],
          phone: [403, 'local-only'],
        },
      ],
      ['PATCH', `devices/${viewer.id}`, { scopes: ['view', 'secrets'] }, { desktop: [400, 'scope-not-grantable'] }],
      [
        'GET',
        'enrollments',
        undefined,
        {
          anonymous: [401, 'unauthorized'],
          member: [403, 'scope-required'],
          browser: [403, 'local-only'],
          phone: [403, 'local-only'],
          desktop: [200],
        },
      ],
      [
        'POST',
        'pairings',
        {},
        {
          loopback: [401, 'unauthorized'],
          member: [403, 'scope-required'],
          browser: [403, 'local-only'],
          phone: [403, 'local-only'],
          anonymous: [201],
        },
      ],
      [
        'POST',
        'pairings',
        { target: 'ssh' },
        {
          desktop: [403, 'cli-only'],
          browser: [403, 'local-only'],
          anonymous: [201],
        },
      ],
      [
        'GET',
        'presence/pending',
        undefined,
        {
          anonymous: [200],
          desktop: [403, 'cli-only'],
          member: [403, 'cli-only'],
          loopback: [401, 'unauthorized'],
          browser: [404, 'not-found'],
          phone: [404, 'not-found'],
        },
      ],
      [
        'POST',
        'presence/decide',
        { nonce: 'n'.repeat(22), previewHash: '0'.repeat(64), decision: 'approve' },
        {
          anonymous: [409, 'presence-unavailable'],
          desktop: [403, 'cli-only'],
          member: [403, 'cli-only'],
          loopback: [401, 'unauthorized'],
          browser: [404, 'not-found'],
          phone: [404, 'not-found'],
        },
      ],
      [
        'GET',
        'native/info',
        undefined,
        // Any admin device reads the relay state; only this Mac changes it.
        { member: [403, 'scope-required'], browser: [200], phone: [200], anonymous: [200] },
      ],
      [
        'PUT',
        'native/official-relay',
        { enabled: false },
        {
          loopback: [401, 'unauthorized'],
          member: [403, 'scope-required'],
          browser: [403, 'local-only'],
          phone: [403, 'local-only'],
          anonymous: [401, 'unauthorized'],
        },
      ],
      [
        'POST',
        'native/pairings',
        {},
        {
          loopback: [401, 'unauthorized'],
          member: [403, 'scope-required'],
          browser: [403, 'local-only'],
          phone: [403, 'local-only'],
          anonymous: [401, 'unauthorized'],
        },
      ],
      [
        'GET',
        `native/pairings/inv_${'A'.repeat(22)}`,
        undefined,
        {
          loopback: [401, 'unauthorized'],
          member: [403, 'scope-required'],
          browser: [403, 'local-only'],
          phone: [403, 'local-only'],
          anonymous: [401, 'unauthorized'],
        },
      ],
      [
        'DELETE',
        `native/pairings/inv_${'A'.repeat(22)}`,
        undefined,
        {
          loopback: [401, 'unauthorized'],
          member: [403, 'scope-required'],
          browser: [403, 'local-only'],
          phone: [403, 'local-only'],
          anonymous: [401, 'unauthorized'],
        },
      ],
      [
        'DELETE',
        `native/pairings/inv_${'A'.repeat(22)}/device`,
        undefined,
        {
          loopback: [401, 'unauthorized'],
          member: [403, 'scope-required'],
          browser: [403, 'local-only'],
          phone: [403, 'local-only'],
          anonymous: [401, 'unauthorized'],
        },
      ],
      [
        'DELETE',
        'native/directory',
        undefined,
        {
          loopback: [401, 'unauthorized'],
          member: [403, 'scope-required'],
          browser: [403, 'local-only'],
          phone: [403, 'local-only'],
          anonymous: [401, 'unauthorized'],
        },
      ],
      [
        'DELETE',
        `native/relays/${'a'.repeat(32)}`,
        undefined,
        {
          loopback: [401, 'unauthorized'],
          member: [403, 'scope-required'],
          browser: [403, 'local-only'],
          phone: [403, 'local-only'],
          anonymous: [401, 'unauthorized'],
        },
      ],
      [
        'PATCH',
        `devices/${UNKNOWN_DEVICE}/name`,
        { name: '新名字' },
        {
          loopback: [401, 'unauthorized'],
          member: [403, 'scope-required'],
          browser: [403, 'local-only'],
          phone: [403, 'local-only'],
          anonymous: [401, 'unauthorized'],
        },
      ],
      [
        'PATCH',
        `native/relays/${'a'.repeat(32)}`,
        { disabled: true },
        {
          loopback: [401, 'unauthorized'],
          member: [403, 'scope-required'],
          browser: [403, 'local-only'],
          phone: [403, 'local-only'],
          anonymous: [401, 'unauthorized'],
        },
      ],
      [
        'POST',
        `native/relays/${'a'.repeat(32)}/test`,
        {},
        {
          loopback: [401, 'unauthorized'],
          member: [403, 'scope-required'],
          browser: [403, 'local-only'],
          phone: [403, 'local-only'],
          anonymous: [404, 'native-relay-missing'],
        },
      ],
      [
        'PUT',
        'native/padding-mode',
        { mode: 'strict' },
        {
          loopback: [401, 'unauthorized'],
          member: [403, 'scope-required'],
          browser: [403, 'local-only'],
          phone: [403, 'local-only'],
          desktop: [200],
        },
      ],
      [
        'GET',
        'native/push/status',
        undefined,
        {
          loopback: [401, 'unauthorized'],
          member: [403, 'scope-required'],
          desktop: [200],
          browser: [200],
        },
      ],
      [
        'GET',
        'native/push-channels',
        undefined,
        {
          loopback: [401, 'unauthorized'],
          member: [403, 'scope-required'],
          browser: [403, 'local-only'],
          phone: [403, 'local-only'],
          desktop: [200],
        },
      ],
      [
        'POST',
        'native/push-channels',
        {},
        {
          loopback: [401, 'unauthorized'],
          member: [403, 'scope-required'],
          browser: [403, 'local-only'],
          phone: [403, 'local-only'],
          desktop: [400, 'invalid-input'],
        },
      ],
      [
        'DELETE',
        `native/push-channels/pch_${'0'.repeat(22)}`,
        undefined,
        {
          loopback: [401, 'unauthorized'],
          member: [403, 'scope-required'],
          browser: [403, 'local-only'],
          phone: [403, 'local-only'],
          desktop: [404, 'push-channel-missing'],
        },
      ],
      [
        'POST',
        'native/push/test',
        { target: 'channel', channelId: `pch_${'0'.repeat(22)}` },
        {
          loopback: [401, 'unauthorized'],
          member: [403, 'scope-required'],
          browser: [403, 'local-only'],
          phone: [403, 'local-only'],
          desktop: [404, 'push-channel-missing'],
        },
      ],
      ['POST', 'native/attention-token', {}, { anonymous: [401, 'unauthorized'], browser: [403, 'native-push-device'] }],
      ['GET', 'native/pairing', undefined, { anonymous: [401, 'unauthorized'], browser: [401, 'unauthorized'] }],
      ['GET', 'native/revocation', undefined, { anonymous: [401, 'unauthorized'], browser: [404, 'not-found'] }],
      ['POST', 'native/revocation/ack', {}, { browser: [404, 'not-found'] }],
      ['POST', 'native/bulk', {}, { anonymous: [401, 'unauthorized'], browser: [401, 'unauthorized'] }],
      ['POST', 'native/address-book', {}, { anonymous: [401, 'unauthorized'], phone: [401, 'unauthorized'] }],
      ['POST', 'native/proximity', { gatewayHash: '0'.repeat(64) }, { anonymous: [401, 'unauthorized'], browser: [404, 'not-found'] }],
      ['POST', 'native/verification/challenge', { appOpenId: 'route-guard-open-0001' }, { browser: [404, 'not-found'] }],
      ['POST', 'native/verification', { signature: 'x' }, { phone: [404, 'not-found'] }],
      ['POST', 'native/verification/recover', {}, { browser: [404, 'not-found'] }],
      ['POST', 'native/verification/resume', {}, { browser: [404, 'not-found'] }],
      ['POST', 'native/verification/renew/challenge', { appOpenId: 'route-guard-open-0001' }, { browser: [404, 'not-found'] }],
      ['POST', 'native/verification/renew', { signature: 'x' }, { phone: [404, 'not-found'] }],
    ]
    const results: Record<string, Outcome> = {}
    const expected: Record<string, Outcome> = {}
    for (const [method, path, body, outcomes] of rows)
      for (const [caller, outcome] of Object.entries(outcomes) as Array<[Caller, Outcome]>) {
        const key = `${caller} ${method} /link/api/${path}`
        expected[key] = outcome
        results[key] = await responseOutcome(await call(caller, method, path, body))
      }
    expect(results).toEqual(expected)
  })

  it('keeps every handoff route to its scopes: reading takes view, every change run', async () => {
    const t = await startTestHost()
    cleanups.push(() => t.close())
    const viewer = await t.enroll({ name: 'Viewer', scopes: ['view'] })
    const member = await t.enroll({ listener: 'unix', name: 'Member', scopes: ['view', 'run'] })
    const devices: Record<string, TestDevice> = { viewer, member }
    type Caller = 'anonymous' | 'viewer' | 'member'
    const call = (caller: Caller, method: Method, path: string, body: unknown): Promise<Response> => {
      const init = { method, ...(body === undefined ? {} : { body }) }
      return caller === 'anonymous' ? t.raw('unix', `api/${path}`, init) : devices[caller]!.request(path, init)
    }
    const unknown = `handoffs/hof_${'0'.repeat(8)}-0000-4000-8000-${'0'.repeat(12)}`
    const rows: Array<Row<Caller>> = [
      [
        'GET',
        'handoffs?sessionId=none',
        undefined,
        { anonymous: [401, 'unauthorized'], viewer: [404, 'task-not-found'], member: [404, 'task-not-found'] },
      ],
      ['GET', 'handoffs', undefined, { viewer: [400, 'invalid-input'] }],
      ['POST', 'handoffs', {}, { anonymous: [401, 'unauthorized'], viewer: [403, 'scope-required'], member: [400, 'invalid-input'] }],
      ['PUT', 'handoffs', {}, { member: [404, 'not-found'] }],
      ['GET', unknown, undefined, { anonymous: [401, 'unauthorized'], viewer: [404, 'handoff-not-found'] }],
      ['GET', 'handoffs/hof_bad', undefined, { viewer: [404, 'not-found'] }],
      [
        'POST',
        `${unknown}/return`,
        { requestId: 'return-request-01', summary: 'x', evidence: [] },
        { anonymous: [401, 'unauthorized'], viewer: [403, 'scope-required'], member: [404, 'handoff-not-found'] },
      ],
      [
        'POST',
        `${unknown}/withdraw`,
        { requestId: 'withdraw-request' },
        { anonymous: [401, 'unauthorized'], viewer: [403, 'scope-required'], member: [404, 'handoff-not-found'] },
      ],
    ]
    const results: Record<string, Outcome> = {}
    const expected: Record<string, Outcome> = {}
    for (const [method, path, body, outcomes] of rows)
      for (const [caller, outcome] of Object.entries(outcomes) as Array<[Caller, Outcome]>) {
        const key = `${caller} ${method} /link/api/${path}`
        expected[key] = outcome
        results[key] = await responseOutcome(await call(caller, method, path, body))
      }
    expect(results).toEqual(expected)
  })

  it('keeps every 待办 route to its scopes: reading takes view, every change run', async () => {
    const t = await startTestHost()
    cleanups.push(() => t.close())
    const viewer = await t.enroll({ name: 'Viewer', scopes: ['view'] })
    const member = await t.enroll({ listener: 'unix', name: 'Member', scopes: ['view', 'run'] })
    const devices: Record<string, TestDevice> = { viewer, member }
    type Caller = 'anonymous' | 'viewer' | 'member'
    const call = (caller: Caller, method: Method, path: string, body: unknown): Promise<Response> => {
      const init = { method, ...(body === undefined ? {} : { body }) }
      return caller === 'anonymous' ? t.raw('unix', `api/${path}`, init) : devices[caller]!.request(path, init)
    }
    const unknown = `work/items/itm_${'0'.repeat(22)}`
    const rows: Array<Row<Caller>> = [
      ['POST', 'work/items', {}, { anonymous: [401, 'unauthorized'], viewer: [403, 'scope-required'], member: [400, 'invalid-input'] }],
      ['GET', 'workspaces/sample/ledger', undefined, { anonymous: [401, 'unauthorized'] }],
      ['POST', 'workspaces/sample/excerpts', {}, { anonymous: [401, 'unauthorized'], viewer: [403, 'scope-required'] }],
      ['POST', 'workspaces/sample/decisions', {}, { anonymous: [401, 'unauthorized'], viewer: [403, 'scope-required'] }],
      ['POST', 'workspaces/sample/proposals', {}, { anonymous: [401, 'unauthorized'], viewer: [403, 'scope-required'] }],
      [
        'POST',
        'workspaces/sample/proposals/00000000-0000-4000-b000-000000000000/transition',
        {},
        { anonymous: [401, 'unauthorized'], viewer: [403, 'scope-required'] },
      ],
      ['GET', 'workspaces/sample/governance', undefined, { anonymous: [401, 'unauthorized'] }],
      ['POST', 'workspaces/sample/governance', {}, { anonymous: [401, 'unauthorized'], viewer: [403, 'scope-required'] }],
      ['GET', 'work/items', undefined, { member: [404, 'not-found'] }],
      ['GET', unknown, undefined, { anonymous: [401, 'unauthorized'], viewer: [404, 'item-not-found'] }],
      ['GET', unknown + '/proof?projectId=sample', undefined, { anonymous: [401, 'unauthorized'], viewer: [404, 'item-not-found'] }],
      [
        'POST',
        unknown + '/rework',
        {},
        { anonymous: [401, 'unauthorized'], viewer: [403, 'scope-required'], member: [400, 'invalid-input'] },
      ],
      ['GET', 'work/items/itm_bad', undefined, { viewer: [404, 'item-not-found'] }],
      [
        'PATCH',
        unknown,
        { baseRevision: 1, closed: true },
        { anonymous: [401, 'unauthorized'], viewer: [403, 'scope-required'], member: [404, 'item-not-found'] },
      ],
      ['DELETE', unknown, { baseRevision: 1 }, { viewer: [403, 'scope-required'], member: [404, 'item-not-found'] }],
      [
        'POST',
        `${unknown}/start`,
        { requestId: '6f1c2b1e-0a51-4f7e-9d0c-2b9b8f8f6b11', baseRevision: 1 },
        { viewer: [403, 'scope-required'], member: [404, 'item-not-found'] },
      ],
      ['POST', `${unknown}/sessions`, { sessionId: 's' }, { viewer: [403, 'scope-required'], member: [404, 'item-not-found'] }],
      ['DELETE', `${unknown}/sessions/s`, undefined, { viewer: [403, 'scope-required'], member: [404, 'item-not-found'] }],
    ]
    const results: Record<string, Outcome> = {}
    const expected: Record<string, Outcome> = {}
    for (const [method, path, body, outcomes] of rows)
      for (const [caller, outcome] of Object.entries(outcomes) as Array<[Caller, Outcome]>) {
        const key = `${caller} ${method} /link/api/${path}`
        expected[key] = outcome
        results[key] = await responseOutcome(await call(caller, method, path, body))
      }
    expect(results).toEqual(expected)
  })

  it('keeps every history route to run and data scope all, before reading anything', async () => {
    const t = await startTestHost()
    cleanups.push(() => t.close())
    const viewer = await t.enroll({ name: 'Viewer', scopes: ['view'] })
    const member = await t.enroll({ listener: 'unix', name: 'Member', scopes: ['view', 'run'] })
    const work = await t.enroll({ listener: 'loopback-tcp', name: 'Work', scopes: ['view', 'run'] })
    await t.host.security.devices.setScopes(work.id, { dataScope: 'work' }, { listener: 'unix' }, 'lpc-local')
    const devices: Record<string, TestDevice> = { viewer, member, work }
    type Caller = 'anonymous' | 'viewer' | 'member' | 'work'
    const call = (caller: Caller, method: Method, path: string, body: unknown): Promise<Response> => {
      const init = { method, ...(body === undefined ? {} : { body }) }
      return caller === 'anonymous' ? t.raw('unix', `api/${path}`, init) : devices[caller]!.request(path, init)
    }
    const denied: Partial<Record<Caller, Outcome>> = {
      anonymous: [401, 'unauthorized'],
      viewer: [403, 'scope-required'],
      work: [403, 'history-scope'],
    }
    const rows: Array<Row<Caller>> = [
      ['GET', 'history/sources', undefined, { ...denied, member: [200] }],
      ['GET', 'history/sources?projectId=missing', undefined, { member: [409, 'workspace-unavailable'] }],
      ['POST', 'history/list', {}, { ...denied, member: [400, 'invalid-input'] }],
      ['POST', 'history/list', { projectId: 'missing', harnessId: 'codex' }, { member: [409, 'workspace-unavailable'] }],
      ['POST', 'history/previews', {}, { ...denied, member: [400, 'invalid-input'] }],
      ['POST', 'history/previews', { handle: `hh_${'0'.repeat(32)}` }, { member: [410, 'history-handle-expired'] }],
      ['POST', 'history/imports', { requestId: 'import-request-01' }, { ...denied, member: [400, 'invalid-input'] }],
      ['GET', 'history/imports/import-request-01', undefined, { ...denied, member: [404, 'history-import-not-found'] }],
      [
        'DELETE',
        `history/previews/hp_${'0'.repeat(32)}`,
        undefined,
        { anonymous: [401, 'unauthorized'], viewer: [403, 'scope-required'], member: [204] },
      ],
      ['PUT', 'history/list', {}, { member: [404, 'not-found'] }],
    ]
    const results: Record<string, Outcome> = {}
    const expected: Record<string, Outcome> = {}
    for (const [method, path, body, outcomes] of rows)
      for (const [caller, outcome] of Object.entries(outcomes) as Array<[Caller, Outcome]>) {
        const key = `${caller} ${method} /link/api/${path}`
        expected[key] = outcome
        results[key] = await responseOutcome(await call(caller, method, path, body))
      }
    expect(results).toEqual(expected)
  })

  it('keeps every plugin page route to its scopes: reading takes view, every change run, before any page check', async () => {
    const t = await startTestHost()
    cleanups.push(() => t.close())
    const viewer = await t.enroll({ name: 'Viewer', scopes: ['view'] })
    const member = await t.enroll({ listener: 'unix', name: 'Member', scopes: ['view', 'run'] })
    const devices: Record<string, TestDevice> = { viewer, member }
    type Caller = 'anonymous' | 'viewer' | 'member'
    const call = (caller: Caller, method: Method, path: string, body: unknown): Promise<Response> => {
      const init = { method, ...(body === undefined ? {} : { body }) }
      return caller === 'anonymous' ? t.raw('unix', `api/${path}`, init) : devices[caller]!.request(path, init)
    }
    const revision = 'a'.repeat(64)
    const via = { app: 'p/main', revision }
    const page = `app=p%2Fmain&revision=${revision}`
    const requestId = '00000000-0000-4000-8000-000000000000'
    const rows: Array<Row<Caller>> = [
      ['GET', `apps/p/data?scope=plugin&${page}`, undefined, { anonymous: [401, 'unauthorized'], viewer: [404, 'app-not-found'] }],
      ['GET', `apps/p/data/status?${page}`, undefined, { viewer: [404, 'app-not-found'] }],
      ['GET', `apps/p/data/plugin/k?${page}`, undefined, { viewer: [404, 'app-not-found'] }],
      [
        'PUT',
        'apps/p/data/plugin/k',
        { via, requestId, ifVersion: 0, value: 1 },
        { anonymous: [401, 'unauthorized'], viewer: [403, 'scope-required'], member: [404, 'app-not-found'] },
      ],
      [
        'DELETE',
        'apps/p/data/plugin/k',
        { via, requestId, ifVersion: 1 },
        { viewer: [403, 'scope-required'], member: [404, 'app-not-found'] },
      ],
      ['POST', 'apps/p/data/migrate/lease', { via }, { viewer: [403, 'scope-required'], member: [404, 'app-not-found'] }],
      [
        'POST',
        'apps/p/data/migrate',
        { via, requestId, lease: 'A'.repeat(22), fromGeneration: 1, toVersion: 2, documents: [] },
        { viewer: [403, 'scope-required'], member: [404, 'app-not-found'] },
      ],
      ['GET', `apps/p/diagnostics?${page}`, undefined, { anonymous: [401, 'unauthorized'], viewer: [404, 'app-not-found'] }],
      ['POST', 'apps/p/diagnostics', { via, source: 'runtime', message: 'x' }, { viewer: [404, 'app-not-found'] }],
      ['GET', `apps/p/pages/main/lookup/${requestId}?revision=${revision}`, undefined, { viewer: [404, 'app-not-found'] }],
      ['GET', `apps/p/pages/main/sessions/s/last-reply?revision=${revision}`, undefined, { viewer: [404, 'app-not-found'] }],
      ['GET', 'apps/p/elsewhere', undefined, { viewer: [404, 'not-found'] }],
      [
        'POST',
        'tasks',
        { via, requestId, prompt: 'x' },
        { anonymous: [401, 'unauthorized'], viewer: [403, 'scope-required'], member: [404, 'app-not-found'] },
      ],
      ['POST', 'tasks/s/prompt', { via, requestId, prompt: 'x' }, { viewer: [403, 'scope-required'], member: [404, 'app-not-found'] }],
    ]
    const results: Record<string, Outcome> = {}
    const expected: Record<string, Outcome> = {}
    for (const [method, path, body, outcomes] of rows)
      for (const [caller, outcome] of Object.entries(outcomes) as Array<[Caller, Outcome]>) {
        const key = `${caller} ${method} /link/api/${path}`
        expected[key] = outcome
        results[key] = await responseOutcome(await call(caller, method, path, body))
      }
    expect(results).toEqual(expected)
  })

  it('keeps native openings to pairing, their verification window and the routes a phone may use', async () => {
    const t = await startTestHost({ native: { host: '127.0.0.1', port: 0 } })
    cleanups.push(() => t.close())
    const viewer = await t.enroll({ name: 'Viewer', scopes: ['view'] })
    const paired = await pairPhone(t)
    const results: Record<string, Outcome> = {}
    const expected: Record<string, Outcome> = {}
    const check = async (stage: string, client: NativeHttpClient, rows: Array<Row<'phone'>>) => {
      for (const [method, path, body, outcomes] of rows) {
        const key = `${stage} ${method} /link/api/${path}`
        expected[key] = outcomes.phone!
        const answer = await client.request(method, `/link/api/${path}`, body)
        results[key] = outcomeOf(answer.status, answer.body)
      }
    }
    await check('pairing', paired.pairing, [
      ['GET', 'native/pairing', undefined, { phone: [200] }],
      ['GET', 'health', undefined, { phone: [401, 'unauthorized'] }],
      ['GET', 'devices', undefined, { phone: [401, 'unauthorized'] }],
      ['POST', 'credentials/challenge', {}, { phone: [401, 'unauthorized'] }],
      ['GET', `enrollments/${UNKNOWN_ENROLLMENT}`, undefined, { phone: [401, 'unauthorized'] }],
    ])
    const { phone, deviceId, verificationKey } = await paired.enroll()
    await check('unverified', phone, [
      ['GET', 'native/pairing', undefined, { phone: [401, 'unauthorized'] }],
      ['GET', 'native/revocation', undefined, { phone: [200] }],
      ['GET', 'enrollment-info', undefined, { phone: [200] }],
      ['POST', 'enrollments', { publicKey: testDeviceKey().spki, name: 'x' }, { phone: [401, 'unauthorized'] }],
      ['POST', 'enrollment-invitation', { invitation: 'lpi1-AAAAAAAAAAAAAAAAAAAAAAAAAA' }, { phone: [401, 'unauthorized'] }],
      ['POST', 'credentials/challenge', {}, { phone: [403, 'native-credential-route'] }],
      ['POST', 'native/address-book', {}, { phone: [403, 'native-verification-required'] }],
      ['POST', 'native/proximity', { gatewayHash: '0'.repeat(64) }, { phone: [403, 'native-verification-required'] }],
      ['GET', 'devices', undefined, { phone: [403, 'native-verification-required'] }],
      ['GET', 'native/info', undefined, { phone: [403, 'native-verification-required'] }],
      ['POST', 'native/relays', {}, { phone: [403, 'native-verification-required'] }],
      ['GET', 'native/relay-files', undefined, { phone: [403, 'native-verification-required'] }],
      ['POST', `native/relays/${'a'.repeat(32)}/test`, {}, { phone: [403, 'native-verification-required'] }],
      ['PATCH', `native/relays/${'a'.repeat(32)}`, { disabled: true }, { phone: [403, 'native-verification-required'] }],
      ['POST', 'pairings', {}, { phone: [403, 'native-verification-required'] }],
      ['GET', 'custom-agents', undefined, { phone: [403, 'native-verification-required'] }],
      ['GET', 'automations', undefined, { phone: [403, 'native-verification-required'] }],
      ['GET', 'handoffs?sessionId=s', undefined, { phone: [403, 'native-verification-required'] }],
      ['POST', 'handoffs', {}, { phone: [403, 'native-verification-required'] }],
      ['GET', `work/items/itm_${'0'.repeat(22)}`, undefined, { phone: [403, 'native-verification-required'] }],
      ['POST', 'work/items', {}, { phone: [403, 'native-verification-required'] }],
      ['POST', 'history/list', {}, { phone: [403, 'native-verification-required'] }],
      ['GET', `apps/p/data/status?app=p%2Fmain&revision=${'a'.repeat(64)}`, undefined, { phone: [403, 'native-verification-required'] }],
    ])
    const locked = await phone.request('GET', '/link/api/snapshot')
    expect(locked.status).toBe(200)
    expect(locked.body).not.toHaveProperty('customAgents')
    expect(locked.body).not.toHaveProperty('automations')
    await verifyPhone(t, phone, deviceId, verificationKey)
    await check('verified', phone, [
      ['POST', 'credentials/renew', { nonce: 'x', signature: 'x' }, { phone: [403, 'native-credential-route'] }],
      ['GET', 'devices', undefined, { phone: [403, 'scope-required'] }],
      ['PATCH', `devices/${viewer.id}`, { scopes: ['view', 'run'] }, { phone: [403, 'scope-required'] }],
      ['DELETE', `devices/${UNKNOWN_DEVICE}`, undefined, { phone: [403, 'scope-required'] }],
      ['GET', 'enrollments', undefined, { phone: [403, 'local-only'] }],
      ['POST', 'pairings', {}, { phone: [403, 'local-only'] }],
      ['GET', 'native/info', undefined, { phone: [403, 'scope-required'] }],
      ['POST', 'native/relays', {}, { phone: [403, 'local-only'] }],
      ['GET', 'native/relay-files', undefined, { phone: [403, 'local-only'] }],
      ['POST', `native/relays/${'a'.repeat(32)}/test`, {}, { phone: [403, 'scope-required'] }],
      ['PATCH', `native/relays/${'a'.repeat(32)}`, { disabled: true }, { phone: [403, 'local-only'] }],
      ['PUT', 'native/official-relay', { enabled: false }, { phone: [403, 'local-only'] }],
      ['POST', 'native/pairings', {}, { phone: [403, 'local-only'] }],
      ['POST', 'native/proximity', { gatewayHash: '0'.repeat(64) }, { phone: [200] }],
    ])
    expect(results).toEqual(expected)
  })
})

/** A Harness run that raises its decision only when the test opens its gate: after every pass its start planned. */
function gatedDecisions() {
  const gates = new Map<'approval' | 'question', { open: () => void; opened: Promise<void>; reached: boolean }>()
  for (const kind of ['approval', 'question'] as const) {
    let open!: () => void
    const opened = new Promise<void>(resolve => (open = resolve))
    gates.set(kind, { open, opened, reached: false })
  }
  const provider: ModelProvider = {
    id: 'push-gate',
    name: 'Push gate',
    model: 'fake',
    async *stream({ messages, signal }) {
      if (messages.at(-1)?.role === 'tool') {
        yield { type: 'text', text: '好了。' }
        yield { type: 'finish', reason: 'stop' }
        return
      }
      const kind = messages.findLast(message => message.role === 'user')?.content.includes('提问') ? 'question' : 'approval'
      const gate = gates.get(kind)!
      gate.reached = true
      await Promise.race([gate.opened, new Promise((_, reject) => signal.addEventListener('abort', reject, { once: true }))])
      const call =
        kind === 'question'
          ? {
              name: 'ask_user',
              arguments: {
                prompt: '先确认方案',
                questions: [
                  {
                    id: 'language',
                    label: '选择语言',
                    multiple: false,
                    options: [
                      { id: 'ts', label: 'TypeScript' },
                      { id: 'swift', label: 'Swift' },
                    ],
                  },
                ],
              },
            }
          : { name: 'write_report', arguments: {} }
      yield { type: 'tool-call', call: { id: `gate-${randomUUID()}`, ...call } }
      yield { type: 'finish', reason: 'tool-calls' }
    },
  }
  const plugin: HarnessPlugin = {
    id: 'push-gate',
    name: '',
    version: '1',
    description: '',
    activate(context) {
      context.registerProvider(provider)
    },
  }
  return { plugin, providerId: provider.id, gates }
}

interface Flight {
  message: applePush.AppleMessage
  signal: AbortSignal
}

/**
 * A verified phone registered for push, and a fake Apple sender that answers at once or, held, only when withdrawn.
 * Nothing here opens an event stream: the phone and the owner only send requests.
 */
async function pushedPhone(options: { held: boolean }) {
  const flights: Flight[] = []
  const sender = vi.spyOn(applePush, 'appleSender').mockResolvedValue(
    (message, signal) =>
      new Promise(resolve => {
        flights.push({ message, signal })
        if (!options.held) return resolve('accepted')
        signal.addEventListener('abort', () => resolve('retry'), { once: true })
      }),
  )
  cleanups.push(() => sender.mockRestore())
  const { plugin, providerId, gates } = gatedDecisions()
  const t = await startTestHost({ native: { host: '127.0.0.1', port: 0 }, plugins: [plugin], providerId })
  cleanups.push(() => t.close())
  const owner = await t.enroll({ listener: 'unix' })
  const { phone, deviceId, verificationKey } = await (await pairPhone(t)).enroll()
  await verifyPhone(t, phone, deviceId, verificationKey)
  const route = randomUUID()
  expect(
    (await phone.request('POST', '/link/api/native/attention-subscription', { route, token: randomBytes(32).toString('hex') })).status,
  ).toBe(200)
  /** Starts a run that holds its decision, lets every pass its start planned go by, then lets the decision through. */
  const raise = async (kind: 'approval' | 'question') => {
    const gate = gates.get(kind)!
    const { sessionId } = await t.host.bridge.createTask({
      prompt: kind === 'question' ? '请先提问' : '请写报告',
      requestId: randomUUID(),
    })
    await vi.waitFor(() => expect(gate.reached).toBe(true))
    // Past the 40 ms event batch and the 350 ms push debounce of the run's start; the idle pass is 30 s away.
    await delay(1000)
    const before = flights.length
    gate.open()
    return { sessionId, before, released: performance.now() }
  }
  return { t, owner, phone, route, flights, raise }
}

describe('push with no event stream open', () => {
  it('sends a phone a decision a Harness run raises, approval or question, within a pass of its arrival', async () => {
    const { flights, raise } = await pushedPhone({ held: false })
    expect(flights).toEqual([])
    for (const kind of ['approval', 'question'] as const) {
      const { before, released } = await raise(kind)
      expect(flights).toHaveLength(before)
      await vi.waitFor(
        () => expect(flights.slice(before).map(flight => flight.message)).toMatchObject([{ kind: 'alert', attention: kind }]),
        {
          timeout: 8000,
        },
      )
      // Planned by the decision's arrival, not by the idle pass that would come 30 s after the last one.
      expect(performance.now() - released).toBeLessThan(8000)
    }
  }, 30000)

  it('withdraws a send still in flight once its approval is answered, and does not send it again', async () => {
    const { t, owner, phone, route, flights, raise } = await pushedPhone({ held: true })
    const { sessionId, before } = await raise('approval')
    await vi.waitFor(() => expect(flights.slice(before).map(flight => flight.message)).toMatchObject([{ attention: 'approval' }]), {
      timeout: 8000,
    })
    const flight = flights[before]
    const approval = await vi.waitFor(async () => {
      const { approvals } = await t.host.bridge.detail(sessionId)
      expect(approvals).toHaveLength(1)
      return approvals[0]
    })
    expect(flight.signal.aborted).toBe(false)
    expect(
      (await owner.request('approvals/' + approval.id, { method: 'POST', body: { decision: 'reject', requestId: randomUUID() } })).status,
    ).toBe(200)
    await vi.waitFor(() => expect(flight.signal.aborted).toBe(true))
    expect((await phone.request('POST', '/link/api/native/attention-target', { route, ticket: flight.message.ticket })).body).toEqual({
      target: null,
    })
    await vi.waitFor(async () => expect((await t.host.bridge.summary(sessionId)).status).toBe('idle'), { timeout: 8000 })
    await delay(1000)
    expect(flights.filter(item => item.message.ticket === flight.message.ticket)).toEqual([flight])
  }, 30000)
})
