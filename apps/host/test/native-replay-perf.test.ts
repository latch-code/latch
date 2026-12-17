import { connect } from 'node:net'
import { createHash, createPrivateKey, generateKeyPairSync, randomUUID, sign } from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createTransportCertificate, openNativeHttp, type NativeHttpClient } from '@latch-code/link-client'
import { invitationCode, nativeKnockSecret, nativeVerificationText, parsePairingPayload } from '@latch-code/link-wire'
import { nodeCrypto } from '@latch-code/link-client/crypto'
import type { TaskDetail } from '@latch-code/protocol'
import type { Bridge, HarnessPlugin } from '@latch-code/sdk'
import { startTestHost, type TestHost } from './helpers/host.ts'
import { NativeReplay } from '../src/native-replay.ts'

const cleanup: (() => void | Promise<void>)[] = []
afterEach(async () => {
  vi.restoreAllMocks()
  for (const close of cleanup.splice(0).toReversed()) await close()
})

async function pairNative(host: TestHost, existingDesktop?: Awaited<ReturnType<TestHost['enroll']>>) {
  const desktop = existingDesktop ?? (await host.enroll({ listener: 'unix' }))
  const response = await desktop.request('native/pairings', { method: 'POST', body: {} })
  expect(response.status).toBe(201)
  const { invitation } = (await response.json()) as { invitation: { id: string; payload: string } }
  const payload = parsePairingPayload(invitation.payload)
  const code = invitationCode(payload.secret)
  const device = createTransportCertificate()
  const verification = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
  const knockKey = createHash('sha256').update(code).digest()
  const raw = connect(host.host.nativePort!, '127.0.0.1')
  raw.on('error', () => {})
  const temporary = await openNativeHttp(raw, { path: 'direct' }, { rootSpki: payload.rootSpki, knockKey, pairing: true })
  cleanup.push(() => temporary.close())
  const enrollment = (
    (
      await temporary.request('POST', '/link/api/enrollments', {
        name: 'Replay测试手机',
        publicKey: device.spki.toString('base64url'),
        invitation: code,
        gatewayHash: '0'.repeat(64),
        native: {
          certificate: device.cert,
          verificationKey: verification.publicKey.export({ format: 'der', type: 'spki' }).toString('base64url'),
        },
      })
    ).body as { enrollment: { id: string; nonce: string } }
  ).enrollment
  await vi.waitFor(async () => {
    const polled = await temporary.request('GET', `/link/api/enrollments/${enrollment.id}`)
    expect((polled.body as { enrollment: { status: string } }).enrollment.status).toBe('approved')
  })
  const signature = sign('sha256', Buffer.from(`latch-enroll-v1\n${host.host.hostId}\n${enrollment.id}\n${enrollment.nonce}`), {
    key: createPrivateKey(device.key),
    dsaEncoding: 'ieee-p1363',
  }).toString('base64url')
  const registered = (
    (await temporary.request('POST', `/link/api/enrollments/${enrollment.id}/complete`, { signature })).body as {
      device: { id: string }
    }
  ).device
  temporary.close()
  await desktop.request(`native/pairings/${invitation.id}`, { method: 'DELETE' })
  const clientOptions = {
    rootSpki: payload.rootSpki,
    knockKey: await nodeCrypto.hash(
      await nativeKnockSecret(nodeCrypto, knockKey, device.spki, verification.publicKey.export({ format: 'der', type: 'spki' })),
    ),
    certificate: device.cert,
    key: device.key,
  }
  const dial = async () => {
    const socket = connect(host.host.nativePort!, '127.0.0.1')
    socket.on('error', () => {})
    const client = await openNativeHttp(socket, { path: 'direct' }, clientOptions)
    cleanup.push(() => client.close())
    return client
  }
  return { desktop, deviceId: registered.id, verification, client: await dial(), dial }
}

async function verifyWindow(
  host: TestHost,
  client: NativeHttpClient,
  deviceId: string,
  privateKey: ReturnType<typeof generateKeyPairSync>['privateKey'],
) {
  const appOpenId = randomUUID()
  const challenge = (await client.request('POST', '/link/api/native/verification/challenge', { appOpenId })).body as {
    nonce: string
    expiresAt: number
  }
  const statement = nativeVerificationText(host.host.hostId, deviceId, challenge.nonce, challenge.expiresAt, appOpenId)
  const signature = sign('sha256', Buffer.from(statement), { key: privateKey, dsaEncoding: 'ieee-p1363' }).toString('base64url')
  const verified = await client.request('POST', '/link/api/native/verification', { signature })
  expect(verified.status).toBe(200)
}

interface ParsedSseFrame {
  id?: string
  event: string
  data: string
  bytes: number
  receivedAt: number
}

async function openSse(client: NativeHttpClient, path: string, headers: Record<string, string>) {
  const stream = client.events(path, headers)
  const responseHeaders: Record<string, string> = {}
  const frames: ParsedSseFrame[] = []
  let buffer = ''
  const ready = new Promise<void>((resolve, reject) => {
    stream.once('response', hdrs => {
      for (const [k, v] of Object.entries(hdrs)) {
        if (typeof v === 'string') responseHeaders[k.toLowerCase()] = v
      }
      resolve()
    })
    stream.once('error', reject)
  })
  stream.on('data', (chunk: Buffer) => {
    buffer += chunk.toString('utf8')
    let idx: number
    while ((idx = buffer.indexOf('\n\n')) >= 0) {
      const block = buffer.slice(0, idx)
      buffer = buffer.slice(idx + 2)
      let id: string | undefined
      let event = 'message'
      let data = ''
      let comment = ''
      for (const line of block.split('\n')) {
        if (line.startsWith('id: ')) id = line.slice(4)
        else if (line.startsWith('event: ')) event = line.slice(7)
        else if (line.startsWith('data: ')) data += line.slice(6)
        else if (line.startsWith(': ')) comment = line.slice(2)
      }
      frames.push({
        id,
        event: data ? event : comment || 'comment',
        data,
        bytes: Buffer.byteLength(block) + 2,
        receivedAt: performance.now(),
      })
    }
  })
  await ready
  return {
    headers: responseHeaders,
    frames,
    close() {
      stream.close()
    },
  }
}

describe('native replay, snapshot 304 and resumable delta continuity', () => {
  it('revalidates GET /link/api/snapshot with strong ETag/304 and invalidates on window, scope or task changes', async () => {
    let notify: (id?: string) => void = () => {}
    const detail: TaskDetail = {
      summary: { harnessId: 'snap', id: 'snap-1', title: 'Initial title', status: 'idle', updatedAt: '2026-12-17T00:00:00.000Z' },
      messages: [{ id: 'm1', role: 'user', text: 'hello' }],
      approvals: [],
      liveText: 'token-0',
      cursor: 0,
    }
    const bridge: Bridge = {
      async start() {},
      async close() {},
      async listTasks() {
        return [detail.summary]
      },
      async detail() {
        return structuredClone(detail)
      },
      async createTask() {
        throw new Error('Unused')
      },
      async prompt() {},
      async cancel() {},
      approvals: () => [],
      async decide() {
        return false
      },
      subscribe(listener) {
        notify = listener
        return () => {
          notify = () => {}
        }
      },
    }
    const plugin: HarnessPlugin = {
      id: 'snap-fixture',
      name: 'Snap fixture',
      version: '1',
      description: '',
      activate(ctx) {
        ctx.registerHarness({ id: 'snap', name: 'Snap', version: '1', create: () => bridge })
      },
    }
    const host = await startTestHost({ native: { host: '127.0.0.1', port: 0 }, harnessId: 'snap', plugins: [plugin] })
    cleanup.push(() => host.close())
    const phone = await pairNative(host)

    // 1. Snapshot without window returns ETag, repeat hits 304 with 0-byte body.
    const first = await phone.client.request('GET', '/link/api/snapshot')
    expect(first.status).toBe(200)
    expect(first.headers.etag).toMatch(/^"[a-f0-9]{32}"$/u)
    const second = await phone.client.request('GET', '/link/api/snapshot', undefined, { 'if-none-match': first.headers.etag! })
    expect(second.status).toBe(304)
    expect(second.body).toBeUndefined()
    expect(second.headers.etag).toBe(first.headers.etag)
    expect(second.headers['x-latch-instance']).toBe((first.body as { instanceId: string }).instanceId)
    expect(Number(second.headers['x-latch-revision'])).toBeGreaterThanOrEqual((first.body as { revision: number }).revision)
    expect(second.headers['x-latch-host-time']).toBeTruthy()

    // 2. Streaming liveText bumps global revision while summary stays identical -> STILL hits 304 with bumped x-latch-revision!
    const prevRev = Number(second.headers['x-latch-revision'])
    detail.liveText += ' more streaming text'
    detail.cursor++
    notify(detail.summary.id)
    await vi.waitFor(async () => {
      const third = await phone.client.request('GET', '/link/api/snapshot', undefined, { 'if-none-match': first.headers.etag! })
      expect(third.status).toBe(304)
      expect(Number(third.headers['x-latch-revision'])).toBeGreaterThan(prevRev)
    })

    // 3. Opening body window changes snapshot state -> MUST return 200 with a new ETag!
    await verifyWindow(host, phone.client, phone.deviceId, phone.verification.privateKey)
    const opened = await phone.client.request('GET', '/link/api/snapshot', undefined, { 'if-none-match': first.headers.etag! })
    expect(opened.status).toBe(200)
    expect(opened.headers.etag).not.toBe(first.headers.etag)
    const opened304 = await phone.client.request('GET', '/link/api/snapshot', undefined, { 'if-none-match': opened.headers.etag! })
    expect(opened304.status).toBe(304)

    // 4. Changing task summary invalidates immediately -> MUST return 200 with new ETag!
    detail.summary = { ...detail.summary, title: 'Updated title' }
    notify(detail.summary.id)
    const changed = await phone.client.request('GET', '/link/api/snapshot', undefined, { 'if-none-match': opened.headers.etag! })
    expect(changed.status).toBe(200)
    expect(changed.headers.etag).not.toBe(opened.headers.etag)
  })

  it('seeds delta-v2 from HTTP ETag and resumes parked SSE baselines across reconnects with >200x wire savings', async () => {
    let notify: (id?: string) => void = () => {}
    const heavyHistory = Array.from({ length: 120 }, (_, index) =>
      Object.freeze({
        id: `hist-${index}`,
        role: index % 2 === 0 ? ('user' as const) : ('assistant' as const),
        text: `History message #${index}: ${'x'.repeat(1_800)}`,
      }),
    )
    const detail: TaskDetail = {
      summary: {
        harnessId: 'perf',
        id: 'long-session',
        title: 'Long Session',
        status: 'idle',
        updatedAt: '2026-12-17T00:00:00.000Z',
      },
      messages: heavyHistory,
      approvals: [],
      liveMessageId: 'live-1',
      liveText: 'Start: ',
      cursor: 1,
    }
    const bridge: Bridge = {
      async start() {},
      async close() {},
      async listTasks() {
        return [detail.summary]
      },
      async detail() {
        return { ...detail, summary: { ...detail.summary, live: detail.summary.live ? { ...detail.summary.live } : undefined } }
      },
      async createTask() {
        throw new Error('Unused')
      },
      async prompt() {},
      async cancel() {},
      approvals: () => [],
      async decide() {
        return false
      },
      subscribe(listener) {
        notify = listener
        return () => {
          notify = () => {}
        }
      },
    }
    const plugin: HarnessPlugin = {
      id: 'perf-fixture',
      name: 'Perf fixture',
      version: '1',
      description: '',
      activate(ctx) {
        ctx.registerHarness({ id: 'perf', name: 'Perf', version: '1', create: () => bridge })
      },
    }
    const published = vi.spyOn(NativeReplay.prototype, 'publish')
    const host = await startTestHost({ native: { host: '127.0.0.1', port: 0 }, harnessId: 'perf', plugins: [plugin] })
    cleanup.push(() => host.close())
    const phoneA = await pairNative(host)
    const phoneB = await pairNative(host, phoneA.desktop)
    detail.summary = {
      ...detail.summary,
      status: 'running',
      runId: 'run-1',
      live: {
        runId: 'run-1',
        activity: 'model',
        since: '2026-12-17T00:00:00.000Z',
        lastEventAt: '2026-12-17T00:00:00.000Z',
        lastOutputAt: '2026-12-17T00:00:00.000Z',
      },
    }
    await verifyWindow(host, phoneA.client, phoneA.deviceId, phoneA.verification.privateKey)
    await verifyWindow(host, phoneB.client, phoneB.deviceId, phoneB.verification.privateKey)

    // Step 1: Phone A reads GET /link/api/tasks/long-session (reader-v1) and gets strong ETag.
    const httpDetail = await phoneA.client.request('GET', '/link/api/tasks/long-session', undefined, {
      'x-latch-body': 'reader-v1',
      'x-latch-queue': 'preview-v1',
    })
    expect(httpDetail.status).toBe(200)
    const etag = httpDetail.headers.etag!
    expect(etag).toMatch(/^"[a-f0-9]{32}"$/u)
    const fullDetailBytes = Buffer.byteLength(JSON.stringify(httpDetail.body))
    expect(fullDetailBytes).toBeGreaterThan(220_000)

    // Security check: Phone B MUST NOT be allowed to seed using Phone A's ETag!
    const crossDevice = await openSse(phoneB.client, '/link/api/events?sessionId=long-session', {
      'x-latch-state': 'delta-v2',
      'x-latch-queue': 'preview-v1',
      'x-latch-base-etag': etag,
    })
    expect(crossDevice.headers['x-latch-base-subscription']).toBeUndefined()
    crossDevice.close()

    // Step 2: Phone A opens SSE with x-latch-base-etag -> Host seeds delta-v2 baseline at stateSeq=1!
    const stream1 = await openSse(phoneA.client, '/link/api/events?sessionId=long-session', {
      'x-latch-state': 'delta-v2',
      'x-latch-queue': 'preview-v1',
      'x-latch-base-etag': etag,
    })
    const subId = stream1.headers['x-latch-base-subscription']!
    expect(subId).toMatch(/^[A-Za-z0-9_-]{8,128}$/u)
    expect(stream1.headers['x-latch-base-seq']).toBe('1')
    expect(stream1.headers['x-latch-base-etag']).toBe(etag)

    // Measure leading-edge TTFT after an idle gap + verify first SSE frame is a tiny task-delta, NOT a >220 KiB task-state!
    await new Promise(resolve => setTimeout(resolve, 60))
    const emitStart = performance.now()
    detail.liveText += 'hello world'
    detail.cursor++
    notify('long-session')
    await vi.waitFor(() => expect(stream1.frames.some(f => f.event === 'task-delta')).toBe(true), { interval: 5 })
    const delta1 = stream1.frames.find(f => f.event === 'task-delta')!
    const firstTokenMs = delta1.receivedAt - emitStart
    expect(delta1.bytes).toBeLessThan(800)
    expect(JSON.parse(delta1.data)).toMatchObject({
      type: 'task-delta',
      baseSeq: 1,
      stream: { protocol: 'delta-v2', subscriptionId: subId, stateSeq: 2 },
      text: { offset: Buffer.byteLength('Start: '), append: 'hello world' },
    })
    // Leading-edge flush should beat the old 40 ms trailing floor cleanly (allow small CI headroom).
    expect(firstTokenMs).toBeLessThan(35)
    const savedCursor = delta1.id!
    const [resumeEpoch, resumeAfter] = savedCursor.split(':')
    expect(resumeEpoch).toBeTruthy()
    expect(Number(resumeAfter)).toBeGreaterThan(0)

    // Step 3: Disconnect Stream 1 (parks baseline at subId / stateSeq=2) and publish 20 large streaming updates while disconnected.
    stream1.close()
    await new Promise(resolve => setTimeout(resolve, 30))
    for (let step = 1; step <= 20; step++) {
      detail.liveText += ` chunk-${step}`
      detail.cursor++
      notify('long-session')
      const expectedText = detail.liveText
      await vi.waitFor(() =>
        expect(
          published.mock.calls.some(
            ([ev]) => ev.type === 'task-state' && ev.sessionId === 'long-session' && ev.detail.liveText === expectedText,
          ),
        ).toBe(true),
      )
    }

    // Security check: Phone B MUST NOT be able to claim Phone A's parked subscription!
    const stealAttempt = await openSse(
      phoneB.client,
      `/link/api/events?sessionId=long-session&resumeEpoch=${resumeEpoch}&resumeAfter=${resumeAfter}`,
      {
        'x-latch-state': 'delta-v2',
        'x-latch-queue': 'preview-v1',
        'x-latch-resume-subscription': subId,
        'x-latch-resume-seq': '2',
      },
    )
    expect(stealAttempt.headers['x-latch-base-subscription']).toBeUndefined()
    stealAttempt.close()

    // Step 4: Phone A reconnects with resumeEpoch/resumeAfter + x-latch-resume-subscription ->
    // 20 large missed updates (20 * 225 KiB = 4.5 MiB > 2 MiB ring!) replay WITHOUT checkpoint AND as a single ~700 B task-delta!
    const stream2 = await openSse(
      phoneA.client,
      `/link/api/events?sessionId=long-session&resumeEpoch=${resumeEpoch}&resumeAfter=${resumeAfter}`,
      {
        'x-latch-state': 'delta-v2',
        'x-latch-queue': 'preview-v1',
        'x-latch-resume-subscription': subId,
        'x-latch-resume-seq': '2',
      },
    )
    expect(stream2.headers['x-latch-base-subscription']).toBe(subId)
    expect(stream2.headers['x-latch-base-seq']).toBe('2')
    await vi.waitFor(() => expect(stream2.frames.some(f => f.event === 'resumed')).toBe(true))
    expect(stream2.frames.some(f => f.event === 'refresh')).toBe(false)
    expect(stream2.frames.some(f => f.event === 'task-state')).toBe(false)
    const replayedDelta = stream2.frames.find(f => f.event === 'task-delta')!
    expect(replayedDelta.bytes).toBeLessThan(1_200)
    expect(JSON.parse(replayedDelta.data)).toMatchObject({
      type: 'task-delta',
      baseSeq: 2,
      stream: { protocol: 'delta-v2', subscriptionId: subId, stateSeq: 3 },
    })
    // Ratio check: >200x wire reduction compared to resending full >220 KiB task-state!
    expect(fullDetailBytes / replayedDelta.bytes).toBeGreaterThan(200)

    // Step 5: Append a new message while connected -> arrives as tiny task-messages (<2 KiB)!
    detail.messages = [...detail.messages, Object.freeze({ id: 'new-msg', role: 'assistant', text: 'Appended message!' })]
    detail.summary = { ...detail.summary, status: 'idle', live: undefined }
    detail.liveText = ''
    detail.cursor++
    notify('long-session')
    await vi.waitFor(() => expect(stream2.frames.some(f => f.event === 'task-messages')).toBe(true))
    const msgFrame = stream2.frames.find(f => f.event === 'task-messages')!
    expect(msgFrame.bytes).toBeLessThan(2_000)
    stream2.close()

    // One-time claim verification: re-claiming old seq=2 after it was already consumed must fail closed.
    const reuseAttempt = await openSse(
      phoneA.client,
      `/link/api/events?sessionId=long-session&resumeEpoch=${resumeEpoch}&resumeAfter=${resumeAfter}`,
      {
        'x-latch-state': 'delta-v2',
        'x-latch-queue': 'preview-v1',
        'x-latch-resume-subscription': subId,
        'x-latch-resume-seq': '2',
      },
    )
    expect(reuseAttempt.headers['x-latch-base-subscription']).toBeUndefined()
    reuseAttempt.close()
  })
})
