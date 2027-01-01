import { connect, createServer, type AddressInfo } from 'node:net'
import type { ClientHttp2Session } from 'node:http2'
import { createHash, createPrivateKey, generateKeyPairSync, randomUUID, sign } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import {
  connectNative,
  PaddedStream,
  RelaySocket,
  RelayTunnel,
  createTransportCertificate,
  renewDeviceCertificate,
  NativeWorkspace,
  openNativeHttp,
  NativeHttpClient,
  verifyNativeRevocation,
  verifyAddressBook,
} from '@latch-code/link-client'
import {
  discoveryEpochInput,
  invitationCode,
  knock,
  nativeKnockSecret,
  nativeRevocationInput,
  nativeVerificationText,
  parsePairingPayload,
} from '@latch-code/link-wire'
import { nodeCrypto } from '@latch-code/link-client/crypto'
import { FAKE_ACP_AGENT, seedLegacyAgents, type TestDevice } from '@latch-code/testkit'
import type {
  AppSnapshot,
  CustomAgent,
  GitPrState,
  TaskDetail,
  WorkItemAnswer,
  WorkPostAnswer,
  WorkPostReplyAnswer,
  WorkThreadAnswer,
} from '@latch-code/protocol'
import type { Bridge, HarnessPlugin, ModelProvider } from '@latch-code/sdk'
import type { PresenceBackend } from '../src/presence.ts'
import { startTestHost, type TestHost } from './helpers/host.ts'
import { NATIVE_BULK, startNativeHost, type NativeOpening } from '../src/native.ts'
import { loadOrCreateHostIdentity } from '../src/identity.ts'
import { NativeReplay } from '../src/native-replay.ts'
import { RelayProfiles } from '../src/relay/profiles.ts'
import { FileDirectoryReader } from '../src/files/directory.ts'
import { buildFilesHelper } from '../scripts/build-files.ts'
import { GitDelivery } from '../src/git-delivery.ts'
import { HarnessHub } from '../src/hub.ts'
import { REFERENCE_TOOL } from '../src/conversation-references.ts'
import { messageCarrierFixture } from './helpers/message-carrier.ts'
import { connectPluginTransport } from '../src/native-transports.ts'

/** Every native entry a Host starts here, so a test can hand it a relay connection as the relay controller would. */
const nativeHosts = vi.hoisted(() => [] as Array<{ acceptRelay: (stream: import('node:stream').Duplex, binding: never) => Promise<void> }>)
vi.mock('../src/native.ts', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/native.ts')>()
  return {
    ...actual,
    startNativeHost: async (...args: Parameters<typeof actual.startNativeHost>) => {
      const started = await actual.startNativeHost(...args)
      nativeHosts.push(started as never)
      return started
    },
  }
})

const cleanup: (() => void | Promise<void>)[] = []
afterEach(async () => {
  vi.restoreAllMocks()
  for (const close of cleanup.splice(0).toReversed()) await close()
})
function body<T>(result: { status: number; body: unknown }, status = 200): T {
  expect(result.status).toBe(status)
  return result.body as T
}
const desktops = new WeakMap<TestHost, TestDevice>()
async function desktopOf(host: TestHost): Promise<TestDevice> {
  const known = desktops.get(host)
  if (known) return known
  const desktop = await host.enroll({ listener: 'unix' })
  desktops.set(host, desktop)
  return desktop
}
async function pair(
  host: TestHost,
  inviter?: TestDevice,
  open?: (options: Parameters<typeof openNativeHttp>[2]) => Promise<NativeHttpClient>,
) {
  const sheet = inviter ?? (await desktopOf(host))
  const response = await sheet.request('native/pairings', { method: 'POST', body: {} })
  expect(response.status).toBe(201)
  const { invitation } = (await response.json()) as { invitation: { id: string; payload: string } }
  const payload = parsePairingPayload(invitation.payload),
    code = invitationCode(payload.secret)
  const device = createTransportCertificate(),
    verification = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
  const knockKey = createHash('sha256').update(code).digest()
  const raw = connect(host.host.nativePort!, '127.0.0.1')
  raw.on('error', () => {})
  const temporary = await openNativeHttp(raw, { path: 'direct' }, { rootSpki: payload.rootSpki, knockKey, pairing: true })
  cleanup.push(() => temporary.close())
  const spy = vi.spyOn(host.presence as PresenceBackend, 'confirm')
  const enrollment = body<{ enrollment: { id: string; nonce: string; status: string } }>(
    await temporary.request('POST', '/link/api/enrollments', {
      name: '原生测试手机',
      publicKey: device.spki.toString('base64url'),
      invitation: code,
      gatewayHash: '0'.repeat(64),
      native: {
        certificate: device.cert,
        verificationKey: verification.publicKey.export({ format: 'der', type: 'spki' }).toString('base64url'),
      },
    }),
    202,
  ).enrollment
  // The Mac's sheet names the phone and asks for no code.
  expect(spy.mock.calls.at(-1)?.[0]).not.toHaveProperty('pairingCode')
  expect(spy.mock.calls.at(-1)?.[0].preview).toMatchObject({
    action: 'device.enroll-native',
    reason: expect.stringMatching(/^允许「原生测试手机(?: \(\d\))?」连接这台 Mac$/u),
  })
  await vi.waitFor(async () => {
    expect(
      body<{ enrollment: { status: string } }>(await temporary.request('GET', `/link/api/enrollments/${enrollment.id}`)).enrollment.status,
    ).toBe('approved')
  })
  const signature = sign('sha256', Buffer.from(`latch-enroll-v1\n${host.host.hostId}\n${enrollment.id}\n${enrollment.nonce}`), {
    key: createPrivateKey(device.key),
    dsaEncoding: 'ieee-p1363',
  }).toString('base64url')
  const registered = body<{ device: { id: string } }>(
    await temporary.request('POST', `/link/api/enrollments/${enrollment.id}/complete`, { signature }),
  )
  temporary.close()
  // The sheet closes, so the next phone is a new pairing rather than contention.
  const closed = await sheet.request(`native/pairings/${invitation.id}`, { method: 'DELETE' })
  expect(closed.status).toBe(200)
  const nativeRaw = open ? undefined : connect(host.host.nativePort!, '127.0.0.1')
  nativeRaw?.on('error', () => {})
  const clientOptions = {
    rootSpki: payload.rootSpki,
    knockKey: await nodeCrypto.hash(
      await nativeKnockSecret(nodeCrypto, knockKey, device.spki, verification.publicKey.export({ format: 'der', type: 'spki' })),
    ),
    certificate: device.cert,
    key: device.key,
  }
  const client = open ? await open(clientOptions) : await openNativeHttp(nativeRaw!, { path: 'direct' }, clientOptions)
  cleanup.push(() => client.close())
  return { client, deviceId: registered.device.id, verification, invitation: code, invitationInfo: invitation, clientOptions }
}
async function verifyDevice(
  host: TestHost,
  client: NativeHttpClient,
  deviceId: string,
  key: ReturnType<typeof generateKeyPairSync>['privateKey'],
) {
  const challenge = body<{ nonce: string; appOpenId: string; expiresAt: number }>(
    await client.request('POST', '/link/api/native/verification/challenge', { appOpenId: 'application-open-fixture' }),
  )
  const text = nativeVerificationText(host.host.hostId, deviceId, challenge.nonce, challenge.expiresAt, challenge.appOpenId)
  const signature = sign('sha256', Buffer.from(text), { key, dsaEncoding: 'ieee-p1363' }).toString('base64url')
  const result = await client.request('POST', '/link/api/native/verification', { signature })
  const receipt = body<{ verifiedUntil: string; windowToken: string }>(result)
  expect((await client.request('POST', '/link/api/native/verification', { signature })).status).toBe(403)
  return { ...receipt, appOpenId: challenge.appOpenId }
}
describe('native Host entry with existing authorization', () => {
  it(
    'keeps conversation references out of automatic PR turns and rechecks the phone window at acceptance',
    { timeout: 20_000 },
    async () => {
      let time = Date.now()
      let poll!: () => Promise<void>
      const turns: Array<{ prompt: string; canReadReference: boolean }> = []
      const provider: ModelProvider = {
        id: 'pr-fixture',
        name: 'PR fixture',
        model: 'fake',
        async *stream({ messages, tools }) {
          turns.push({
            prompt: messages.findLast(message => message.role === 'user')!.content,
            canReadReference: tools.some(tool => tool.name === REFERENCE_TOOL.name),
          })
          yield { type: 'text', text: 'Reviewed' }
          yield { type: 'finish', reason: 'stop' }
        },
      }
      const host = await startTestHost({
        native: { host: '127.0.0.1', port: 0 },
        now: () => time,
        providerId: provider.id,
        plugins: [
          {
            id: 'pr-fixture',
            name: 'PR fixture',
            version: '1',
            description: '',
            activate(ctx) {
              ctx.registerProvider(provider)
            },
          },
        ],
        gitDelivery: {
          registerPoll: tick => {
            poll = tick
          },
        },
      })
      cleanup.push(() => host.close())
      const owner = await desktopOf(host)
      const phone = await pair(host, owner)
      const verified = await verifyDevice(host, phone.client, phone.deviceId, phone.verification.privateKey)
      const settled = async (id: string) =>
        expect.poll(async () => (await owner.json<TaskDetail>(`tasks/${id}`)).summary.status).toBe('idle')
      const start = async (prompt: string) => {
        const { sessionId } = await owner.json<{ sessionId: string }>('tasks', {
          method: 'POST',
          body: { requestId: randomUUID(), prompt, mode: 'agent', workspaceId: 'default' },
        })
        await settled(sessionId)
        return sessionId
      }
      const source = await start('Reference material')
      const target = await start('Initial work')
      const path = `tasks/${target}/git/pr/follow`
      const binding = { number: 7, url: 'https://github.com/acme/widgets/pull/7', base: 'main', head: 'feature' }
      await host.host.bridge.bindPr(target, binding)
      await owner.json(`tasks/${target}/conversation-references`, { method: 'POST', body: { requestId: randomUUID(), source } })

      const state: GitPrState = {
        pr: { ...binding, headSha: 'a'.repeat(40), title: 'Review', state: 'open', draft: false },
        checks: [],
        discussion: [],
      }
      vi.spyOn(GitDelivery.prototype, 'prState').mockImplementation(async () => structuredClone(state))
      const matchesHead = vi.spyOn(GitDelivery.prototype, 'matchesPrHead').mockResolvedValue(true)
      expect(
        body(
          await phone.client.request('POST', '/link/api/' + path, {
            requestId: randomUUID(),
            revision: null,
            number: 7,
            enabled: true,
            automatic: true,
          }),
        ),
      ).toMatchObject({ follow: { automatic: true } })

      state.discussion!.push({ kind: 'comment', body: 'First review', author: 'reviewer' })
      await poll()
      await settled(target)
      expect(await owner.json(path)).toMatchObject({ follow: { notice: { outcome: 'sent' } } })
      expect(turns.at(-1)).toMatchObject({ prompt: expect.stringContaining('First review'), canReadReference: false })

      await owner.json(`tasks/${target}/prompt`, { method: 'POST', body: { requestId: randomUUID(), prompt: 'Manual follow-up' } })
      await settled(target)
      expect(turns.at(-1)).toMatchObject({ prompt: 'Manual follow-up', canReadReference: true })

      state.discussion!.push({ kind: 'comment', body: 'Later review', author: 'reviewer' })
      matchesHead
        .mockClear()
        .mockResolvedValueOnce(true)
        .mockImplementationOnce(async () => {
          time = Date.parse(verified.verifiedUntil) + 1
          return true
        })
      await poll()
      expect(matchesHead).toHaveBeenCalledTimes(2)
      expect(await owner.json(path)).toMatchObject({ follow: { notice: { outcome: 'policy' } } })
      const task = await owner.json<TaskDetail>(`tasks/${target}`)
      expect(task.messages.some(message => message.role === 'user' && message.text.includes('Later review'))).toBe(false)
    },
  )

  it('gives an Agent made in the app the defaults of a blank creation page, and one made on a page only what it names', async () => {
    const host = await startTestHost({ native: { host: '127.0.0.1', port: 0 } })
    cleanup.push(() => host.close())
    const phone = await pair(host)
    await verifyDevice(host, phone.client, phone.deviceId, phone.verification.privateKey)
    const powers = ['canDispatchCode', 'canConsultAgents', 'canConsultLocalAgents', 'canSearchWeb', 'canUseGitHub'] as const
    // What the iPhone and Android apps send: their creation page has no switches, so none is named.
    const request = (extra: object = {}) => ({
      requestId: randomUUID(),
      name: '手机建的',
      instructions: '先给结论。',
      harnessId: 'standard',
      mode: 'agent',
      ...extra,
    })
    const on = (agent: object) => powers.filter(key => (agent as Record<string, unknown>)[key] === true)
    const fromApp = async (extra?: object) =>
      body<CustomAgent>(await phone.client.request('POST', '/link/api/custom-agents', request(extra)), 201)
    expect(on(await fromApp())).toEqual([...powers])
    expect(on(await fromApp({ mode: 'chat' }))).toEqual([])
    expect(on(await fromApp({ canSearchWeb: false }))).toEqual([])
    expect(on(await fromApp({ canSearchWeb: true }))).toEqual(['canSearchWeb'])
    for (const listener of ['unix', 'loopback-tcp'] as const) {
      const page = await host.enroll({ listener, scopes: ['view', 'run', 'admin'], dataScope: 'all' })
      const made = await page.json<CustomAgent>('custom-agents', { method: 'POST', body: request() })
      expect(on(made)).toEqual([])
      expect(on(await page.json<CustomAgent>('custom-agents', { method: 'POST', body: request({ canUseGitHub: true }) }))).toEqual([
        'canUseGitHub',
      ])
    }
    // A page cannot pass as the app: what a browser adds to a request is refused on the app's own connection.
    const session = Reflect.get(phone.client, 'session') as ClientHttp2Session
    for (const [header, value] of [
      ['origin', 'https://example.test'],
      ['cookie', 'harness_link=x'],
      ['authorization', 'Bearer x'],
    ] as const) {
      const status = await new Promise<number>((resolve, reject) => {
        const sent = session.request({ ':method': 'POST', ':path': '/link/api/custom-agents', [header]: value })
        sent.once('response', headers => resolve(Number(headers[':status'])))
        sent.once('error', reject)
        sent.end(JSON.stringify(request()))
      })
      expect(status).toBe(403)
    }
  })
  it('fits the newest PR discussion within the native JSON budget after checking the current scope', { timeout: 20_000 }, async () => {
    const limit = 960 * 1024
    let time = Date.now()
    const host = await startTestHost({ native: { host: '127.0.0.1', port: 0 }, now: () => time })
    cleanup.push(() => host.close())
    const owner = await desktopOf(host)
    const registered = await pair(host, owner)
    const { sessionId } = await host.host.bridge.createTask({ prompt: 'Check delivery', requestId: randomUUID(), mode: 'chat' })
    const path = `tasks/${sessionId}/git/pr`
    const nativePath = `/link/api/${path}`
    const draft: GitPrState = { checks: [], draft: { title: 'Add the filter', base: 'main' } }
    const read = vi.spyOn(GitDelivery.prototype, 'prState').mockResolvedValue(draft)

    expect((await registered.client.request('GET', nativePath)).status).toBe(403)
    const window = await verifyDevice(host, registered.client, registered.deviceId, registered.verification.privateKey)
    expect(body(await registered.client.request('GET', nativePath))).toEqual(draft)

    const texts = ['注'.repeat(7500), '🙂'.repeat(3700), '\t审阅"\\\n'.repeat(1200)]
    const discussion: NonNullable<GitPrState['discussion']> = Array.from({ length: 84 }, (_, index) => ({
      kind: 'comment',
      author: 'reviewer',
      body: `${index}: ${texts[index % texts.length]!}`,
    }))
    const state = {
      pr: {
        number: 7,
        url: 'https://github.com/acme/widgets/pull/7',
        title: 'Add the filter',
        base: 'main',
        head: 'feature',
        headSha: 'a'.repeat(40),
        state: 'open',
        reviewDecision: 'changes-requested',
        draft: false,
      },
      checks: [
        { name: 'lint', state: 'pass' },
        { name: 'tests', state: 'fail', job: '82' },
      ],
      discussion,
    } satisfies GitPrState
    read.mockImplementation(async () => structuredClone(state))

    const web = await host.enroll({ listener: 'loopback-tcp', scopes: ['view'], dataScope: 'files' })
    const webResponse = await web.request(path, { headers: { 'x-latch-native': '1' } })
    expect(webResponse.status).toBe(200)
    const webJson = await webResponse.text()
    expect(Buffer.byteLength(webJson)).toBeGreaterThan(1024 * 1024)
    expect(JSON.parse(webJson)).toEqual(state)

    const session = Reflect.get(registered.client, 'session') as ClientHttp2Session
    const response = session.request({ ':method': 'GET', ':path': nativePath })
    let status = 0
    response.once('response', headers => {
      status = Number(headers[':status'])
    })
    response.end()
    const chunks: Buffer[] = []
    for await (const chunk of response) chunks.push(chunk as Buffer)
    const wire = Buffer.concat(chunks)
    expect(status).toBe(200)
    expect(wire.length).toBeLessThanOrEqual(limit)
    const native = JSON.parse(wire.toString('utf8')) as GitPrState
    expect(native.pr).toEqual(state.pr)
    expect(native.checks).toEqual(state.checks)
    expect(native.discussionCapped).toBe(true)
    expect(native.discussion!.length).toBeGreaterThan(0)
    const first = discussion.length - native.discussion!.length
    expect(first).toBeGreaterThan(0)
    expect(native.discussion).toEqual(discussion.slice(first))
    expect(Buffer.byteLength(JSON.stringify({ ...native, discussion: discussion.slice(first - 1) }))).toBeGreaterThan(limit)

    const upstream = { ...state, discussion: discussion.slice(-1), discussionCapped: true as const }
    read.mockResolvedValueOnce(upstream)
    expect(body(await registered.client.request('GET', nativePath))).toEqual(upstream)

    read.mockImplementationOnce(async input => {
      expect(input.discussion).toBe(true)
      expect((await owner.request(`devices/${registered.deviceId}`, { method: 'PATCH', body: { dataScope: 'work' } })).status).toBe(200)
      return { ...structuredClone(state), discussionCapped: true }
    })
    expect(body(await registered.client.request('GET', nativePath))).toEqual({ pr: state.pr, checks: state.checks })
    let expiredDuringRead = false
    read.mockImplementationOnce(async input => {
      expect(input.discussion).toBe(false)
      time = Date.parse(window.verifiedUntil) + 1
      expiredDuringRead = true
      return { pr: state.pr, checks: state.checks }
    })
    const expired = await registered.client.request('GET', nativePath).catch(() => undefined)
    expect(expiredDuringRead).toBe(true)
    if (expired) expect(body(expired, 403)).toMatchObject({ error: 'native-verification-required' })
  })

  it.each([false, true])(
    'keeps a legal large tool result readable to all-data native clients with a private summary: %s',
    async marked => {
      const text = 'x'.repeat(360_000)
      const plugin: HarnessPlugin = {
        id: 'large-summary',
        name: 'Large summary',
        version: '1',
        description: '',
        activate(context) {
          context.registerTool({
            name: 'large_status',
            kind: 'read',
            description: 'Fixture status',
            parameters: {},
            requiresApproval: false,
            execute: async () => ({ text, ...(marked ? { textWithoutFiles: text } : {}) }),
          })
          context.registerProvider({
            id: 'large-summary',
            name: 'Large summary',
            model: 'fixture',
            async *stream({ messages }) {
              if (messages.at(-1)?.role === 'tool') {
                yield { type: 'text', text: 'done' }
                yield { type: 'finish', reason: 'stop' }
              } else {
                yield { type: 'tool-call', call: { id: randomUUID(), name: 'large_status', arguments: {} } }
                yield { type: 'finish', reason: 'tool-calls' }
              }
            },
          })
        },
      }
      const host = await startTestHost({ native: { host: '127.0.0.1', port: 0 }, demo: false, providerId: plugin.id, plugins: [plugin] })
      cleanup.push(() => host.close())
      const owner = await desktopOf(host),
        registered = await pair(host, owner)
      await verifyDevice(host, registered.client, registered.deviceId, registered.verification.privateKey)
      expect(body<AppSnapshot>(await registered.client.request('GET', '/link/api/snapshot')).device.dataScope).toBe('all')
      const { sessionId } = await owner.json<{ sessionId: string }>('tasks', {
        method: 'POST',
        body: { mode: 'agent', prompt: 'Get the fixture status', requestId: randomUUID() },
      })
      await expect.poll(async () => (await host.host.bridge.detail(sessionId)).approvals.length).toBe(1)
      const pending = await host.host.bridge.detail(sessionId)
      const session = Reflect.get(registered.client, 'session') as ClientHttp2Session
      // A phone's HTTP/2 stack opens large windows; Node's 64 KiB default would take a state of nearly a megabyte many
      // round trips, long enough on a busy machine for the Host to drop the stream as a lagging reader (STREAMING).
      session.setLocalWindowSize(8 * 1024 * 1024)
      await new Promise<void>(done => session.settings({ initialWindowSize: 8 * 1024 * 1024 }, () => done()))
      const response = session.request({
        ':method': 'GET',
        ':path': `/link/api/events?sessionId=${sessionId}`,
        'x-latch-state': 'delta-v1',
      })
      cleanup.push(() => response.close())
      const frames: Array<{ type: string; detail?: TaskDetail }> = []
      let wire = ''
      const decoder = new TextDecoder()
      response.on('data', (data: Buffer) => {
        wire += decoder.decode(data, { stream: true })
        let end: number
        while ((end = wire.indexOf('\n\n')) >= 0) {
          const frame = wire.slice(0, end)
          wire = wire.slice(end + 2)
          const data = frame
            .split('\n')
            .find(line => line.startsWith('data: '))
            ?.slice(6)
          if (data) frames.push(JSON.parse(data) as { type: string; detail?: TaskDetail })
        }
      })
      let dropped = false
      response.once('close', () => {
        dropped = true
      })
      const opened = new Promise<number>(resolve => response.once('response', headers => resolve(Number(headers[':status']))))
      response.end()
      expect(await opened).toBe(200)
      await owner.json(`approvals/${pending.approvals[0]!.id}`, { method: 'POST', body: { decision: 'allow', requestId: randomUUID() } })
      await expect.poll(async () => (await host.host.bridge.summary(sessionId)).status).toBe('idle')
      const detail = await owner.json<TaskDetail>(`tasks/${sessionId}`)
      const stored = (await host.host.bridge.detail(sessionId)).messages.find(message => message.role === 'tool')!
      expect(stored.tool!.outputWithoutFiles).toBe(marked ? text : undefined)
      const row = detail.messages.find(message => message.role === 'tool')!
      expect(row.text.length).toBe(text.length)
      expect(row.tool!.output!.length).toBe(text.length)
      expect.soft(row.tool!.outputWithoutFiles !== undefined).toBe(false)
      expect.soft(Buffer.byteLength(JSON.stringify(detail))).toBeLessThan(1_048_000)
      // The idle state carries the whole detail, close to a megabyte, and a busy machine takes more than a second to pass it.
      // Should the Host still drop the stream as lagging, a phone opens it again, takes `refresh` and reads the detail
      // itself over the same connection: that read must hold the same result.
      await expect
        .poll(
          async () => {
            if (frames.some(frame => frame.type === 'task-state' && frame.detail?.summary.status === 'idle')) return true
            if (!dropped) return false
            const read = body<TaskDetail>(await registered.client.request('GET', `/link/api/tasks/${sessionId}`))
            const tool = read.messages.find(message => message.role === 'tool')
            return (
              read.summary.status === 'idle' && tool?.tool?.output?.length === text.length && tool.tool.outputWithoutFiles === undefined
            )
          },
          { timeout: 15_000 },
        )
        .toBe(true)
      expect(frames.some(frame => frame.detail?.messages.some(message => message.tool?.outputWithoutFiles !== undefined))).toBe(false)
    },
    20_000,
  )

  const nativeFrameCases = [
    [undefined, false],
    ['delta-v0', false],
    ['delta-v1', false],
    ['delta-v2', false],
    ['delta-v2', true],
  ] as const
  it.each(nativeFrameCases)(
    'negotiates native text frames without changing canonical replay: %s with a windowed history: %s',
    async (protocol, oversized) => {
      let currentTime = Date.now()
      const steps = Array.from({ length: 5 }, () => {
        let release!: () => void
        const promise = new Promise<void>(resolve => {
          release = resolve
        })
        return { promise, release }
      })
      let streamStarted = false
      const host = await startTestHost({
        native: { host: '127.0.0.1', port: 0 },
        now: () => currentTime,
        plugins: [
          {
            id: 'native-delta-fixture',
            name: 'Native delta fixture',
            version: '1',
            description: '',
            activate(context) {
              context.registerProvider({
                id: 'native-delta-fixture',
                name: 'Native delta fixture',
                model: 'fixture',
                async *stream() {
                  streamStarted = true
                  await steps[0]!.promise
                  yield { type: 'text', text: '正文' }
                  await steps[1]!.promise
                  yield { type: 'text', text: '追加🙂' }
                  await steps[2]!.promise
                  yield { type: 'text', text: '第三段' }
                  await steps[3]!.promise
                  yield { type: 'text', text: 'After scope change' }
                  await steps[4]!.promise
                  yield { type: 'finish', reason: 'stop' }
                },
              })
            },
          },
        ],
      })
      cleanup.push(() => host.close())
      cleanup.push(() => {
        for (const step of steps) step.release()
      })
      const registered = await pair(host)
      await verifyDevice(host, registered.client, registered.deviceId, registered.verification.privateKey)
      // Only this wire-level consumer opts in; the existing public Node and Swift clients still request complete frames.
      const session = Reflect.get(registered.client, 'session') as ClientHttp2Session
      const openPath = async (path: string, header?: string) => {
        const response = session.request({
          ':method': 'GET',
          ':path': path,
          ...(header ? { 'x-latch-state': header } : {}),
        })
        cleanup.push(() => response.close())
        const frames: Array<{ id: string | undefined; value: Record<string, unknown> }> = []
        const decoder = new TextDecoder()
        let pending = ''
        response.on('data', (chunk: Buffer) => {
          pending += decoder.decode(chunk, { stream: true })
          let end: number
          while ((end = pending.indexOf('\n\n')) >= 0) {
            const frame = pending.slice(0, end)
            pending = pending.slice(end + 2)
            const lines = frame.split('\n')
            const data = lines.find(line => line.startsWith('data: '))?.slice(6)
            if (data)
              frames.push({ id: lines.find(line => line.startsWith('id: '))?.slice(4), value: JSON.parse(data) as Record<string, unknown> })
          }
        })
        const opened = new Promise<number>(resolve => response.once('response', headers => resolve(Number(headers[':status']))))
        response.end()
        expect(await opened).toBe(200)
        return {
          response,
          frames,
          body: () => frames.filter(frame => ['task-state', 'task-delta', 'task-messages'].includes(String(frame.value.type))),
        }
      }
      const listObserver = await openPath('/link/api/events')
      await expect.poll(() => listObserver.frames.some(frame => frame.value.type === 'refresh')).toBe(true)
      const started = body<{ sessionId: string }>(
        await registered.client.request('POST', '/link/api/tasks', {
          prompt: 'Native stream',
          requestId: randomUUID(),
          harnessId: 'standard',
          mode: 'chat',
          model: { providerId: 'native-delta-fixture', model: 'fixture' },
        }),
        201,
      )
      // Drain the task's initial running summary/change flush before opening session streams so `readTask` does not
      // race with stream registration and enqueue a pre-step-0 `liveText: ''` body frame under heavy CI load.
      await expect.poll(() => streamStarted).toBe(true)
      await expect
        .poll(() =>
          listObserver.frames.some(frame => frame.value.type === 'tasks-invalidated' && frame.value.sessionId === started.sessionId),
        )
        .toBe(true)
      await new Promise(resolve => setTimeout(resolve, 25))
      const reported: TaskDetail[] = []
      const fullDetail = host.host.bridge.detail.bind(host.host.bridge)
      vi.spyOn(host.host.bridge, 'detail').mockImplementation(async id => {
        const value = await fullDetail(id)
        if (id !== started.sessionId) return value
        // A driver-reported historical edit: authentication, replay and per-reader encoding remain real.
        const detail: TaskDetail = {
          ...value,
          messages: [
            ...value.messages,
            ...(oversized ? [{ id: 'long-history', role: 'assistant' as const, text: 'x'.repeat(401_000) }] : []),
            {
              id: 'reported-read',
              role: 'tool',
              text: 'NATIVE_READ_BODY_9125',
              tool: { kind: 'read', output: 'NATIVE_READ_BODY_9125', outputWithoutFiles: 'READ_COMPLETED' },
            },
            {
              id: 'reported-edit',
              role: 'tool' as const,
              state: 'completed' as const,
              text: 'NATIVE_FILE_BODY_6281',
              tool: {
                kind: 'edit' as const,
                locations: ['notes.txt'],
                output: 'NATIVE_FILE_BODY_6281',
                outputWithoutFiles: 'NATIVE_SAFE_STATUS',
                decision: { outcome: 'allowed', at: '2026-11-14T00:00:00.000Z', via: 'other-device' },
                diffs: [{ path: 'notes.txt', newText: 'NATIVE_FILE_BODY_6281' }],
              },
            },
          ],
        }
        reported.push(detail)
        return detail
      })
      const open = (header: string | undefined, resume = '') => openPath(`/link/api/events?sessionId=${started.sessionId}${resume}`, header)
      const selected = await open(protocol),
        old = await open(undefined)
      steps[0]!.release()
      await expect.poll(() => selected.body().length).toBe(1)
      await expect.poll(() => old.body().length).toBe(1)
      const first = selected.body()[0]!
      expect(first.id).toBe(old.body()[0]!.id)
      expect(first.value).toMatchObject({ type: 'task-state', detail: { liveText: '正文' } })
      expect(JSON.stringify(first.value)).toContain('NATIVE_FILE_BODY_6281')
      expect(JSON.stringify(first.value)).not.toContain('outputWithoutFiles')
      expect(JSON.stringify(first.value)).not.toContain('NATIVE_SAFE_STATUS')
      if (oversized) expect(first.value).toMatchObject({ detail: { messageWindow: { total: 4 } } })
      // The retained work view must be a value, even if the trusted driver later mutates a returned nested object.
      for (const detail of reported) detail.messages.at(-1)!.tool!.decision!.at = 'LATE_DRIVER_MUTATION'
      steps[1]!.release()
      await expect.poll(() => selected.body().length).toBe(2)
      await expect.poll(() => old.body().length).toBe(2)
      expect(selected.body()[1]!.id).toBe(old.body()[1]!.id)
      expect(old.body()[1]!.value).toMatchObject({ type: 'task-state', detail: { liveText: '正文追加🙂' } })
      expect(old.body().some(frame => Object.hasOwn(frame.value, 'stream'))).toBe(false)
      if (protocol === 'delta-v1' || protocol === 'delta-v2') {
        expect(first.value.stream).toMatchObject({ protocol, stateSeq: 1 })
        expect(selected.body()[1]!.value).toMatchObject({
          type: 'task-delta',
          baseSeq: 1,
          stream: { stateSeq: 2 },
          text: { offset: 6, append: '追加🙂' },
        })
        const [epoch, sequence] = first.id!.split(':')
        const resumed = await open(protocol, `&resumeEpoch=${epoch}&resumeAfter=${sequence}`)
        await expect.poll(() => resumed.body().length).toBe(1)
        expect(resumed.body()[0]).toMatchObject({
          id: selected.body()[1]!.id,
          value: { type: 'task-state', detail: { liveText: '正文追加🙂' }, stream: { stateSeq: 1 } },
        })
        expect(resumed.body()[0]!.value.stream).not.toEqual(first.value.stream)
        steps[2]!.release()
        await expect.poll(() => resumed.body().length).toBe(2)
        await expect.poll(() => selected.body().length).toBe(3)
        expect(resumed.body()[1]).toMatchObject({
          id: selected.body()[2]!.id,
          value: { type: 'task-delta', baseSeq: 1, text: { offset: 16, append: '第三段' } },
        })
        const owner = await desktopOf(host)
        expect((await owner.request(`devices/${registered.deviceId}`, { method: 'PATCH', body: { dataScope: 'work' } })).status).toBe(200)
        steps[3]!.release()
        await expect.poll(() => selected.body().length).toBe(4)
        // The public task remains readable, but a scope change cannot reuse the preceding reader baseline.
        expect(selected.body()[3]!.value).toMatchObject({
          type: 'task-state',
          stream: { stateSeq: 4 },
          detail: { liveText: '正文追加🙂第三段After scope change' },
        })
        expect(JSON.stringify(selected.body()[3]!.value)).not.toContain('NATIVE_FILE_BODY_6281')
        expect(JSON.stringify(selected.body()[3]!.value)).toContain('notes.txt')
        const limitedReplay = await open(protocol, `&resumeEpoch=${epoch}&resumeAfter=${sequence}`)
        // Above the replay budget a single windowed frame carries the newest canonical cursor.
        await expect.poll(() => limitedReplay.body().length).toBe(oversized ? 1 : 3)
        expect(limitedReplay.body()[0]!.id).toBe(selected.body()[oversized ? 3 : 1]!.id)
        expect(limitedReplay.body()[0]!.value).toMatchObject({ type: 'task-state', stream: { stateSeq: 1 } })
        expect(JSON.stringify(limitedReplay.body())).not.toContain('NATIVE_FILE_BODY_6281')
        expect(JSON.stringify(limitedReplay.body())).not.toContain('NATIVE_READ_BODY_9125')
        expect(JSON.stringify(limitedReplay.body()[0]!.value)).toContain('READ_COMPLETED')
        if (oversized) expect(limitedReplay.body()[0]!.value).toMatchObject({ detail: { messageWindow: { total: 4 } } })
        expect(JSON.stringify(limitedReplay.body())).toContain('NATIVE_SAFE_STATUS')
        expect(JSON.stringify(limitedReplay.body())).not.toContain('LATE_DRIVER_MUTATION')
        expect(JSON.stringify(limitedReplay.body())).toContain('2026-11-14T00:00:00.000Z')
        expect(JSON.stringify(limitedReplay.body())).not.toContain('outputWithoutFiles')
        const closed = new Promise<void>(resolve => selected.response.once('close', resolve))
        currentTime += 600_001
        steps[4]!.release()
        await closed
        expect(selected.body().length).toBe(4)
        expect((await registered.client.request('GET', '/link/api/snapshot')).status).toBe(200)
      } else {
        expect(selected.body()[1]!.value).toMatchObject({ type: 'task-state', detail: { liveText: '正文追加🙂' } })
        expect(selected.body().some(frame => Object.hasOwn(frame.value, 'stream'))).toBe(false)
      }
      steps[2]!.release()
      steps[3]!.release()
      steps[4]!.release()
      if (protocol !== 'delta-v1' && protocol !== 'delta-v2')
        await expect
          .poll(() => selected.body().at(-1)?.value)
          .toMatchObject({ type: 'task-state', detail: { summary: { status: 'idle' } } })
    },
  )

  it('delivers delta-v2 task-messages frames on native streams and coalesces contiguous replay metadata bursts', async () => {
    let releaseTurn!: () => void
    const turnGate = new Promise<void>(resolve => {
      releaseTurn = resolve
    })
    let releaseSecond!: () => void
    const secondGate = new Promise<void>(resolve => {
      releaseSecond = resolve
    })
    const host = await startTestHost({
      native: { host: '127.0.0.1', port: 0 },
      plugins: [
        {
          id: 'native-delta-v2-fixture',
          name: 'Native delta-v2 fixture',
          version: '1',
          description: '',
          activate(context) {
            context.registerProvider({
              id: 'native-delta-v2-fixture',
              name: 'Native delta-v2 fixture',
              model: 'fixture',
              async *stream() {
                yield { type: 'text', text: '增量回复' }
                await turnGate
                yield { type: 'finish', reason: 'stop' }
              },
            })
            context.registerProvider({
              id: 'native-delta-v2-step2',
              name: 'Native delta-v2 step 2',
              model: 'fixture',
              async *stream() {
                await secondGate
                yield { type: 'text', text: '第二轮回复' }
                yield { type: 'finish', reason: 'stop' }
              },
            })
          },
        },
      ],
    })
    cleanup.push(() => {
      releaseTurn()
      releaseSecond()
      return host.close()
    })
    const registered = await pair(host)
    await verifyDevice(host, registered.client, registered.deviceId, registered.verification.privateKey)
    const firstTurn = body<{ sessionId: string }>(
      await registered.client.request('POST', '/link/api/tasks', {
        prompt: 'First historical turn',
        requestId: randomUUID(),
        harnessId: 'standard',
        mode: 'chat',
        model: { providerId: 'native-delta-v2-fixture', model: 'fixture' },
      }),
      201,
    )
    releaseTurn()
    await expect
      .poll(
        async () =>
          body<{ summary: { status: string } }>(await registered.client.request('GET', `/link/api/tasks/${firstTurn.sessionId}`)).summary
            .status,
      )
      .toBe('idle')

    const session = Reflect.get(registered.client, 'session') as ClientHttp2Session
    const openStream = async (path: string, header?: string) => {
      const response = session.request({
        ':method': 'GET',
        ':path': path,
        ...(header ? { 'x-latch-state': header } : {}),
      })
      cleanup.push(() => response.close())
      const frames: Array<{ id: string | undefined; type: string; value: Record<string, unknown> }> = []
      const decoder = new TextDecoder()
      let pending = ''
      let replayEnd: number | undefined
      response.on('data', (chunk: Buffer) => {
        pending += decoder.decode(chunk, { stream: true })
        let end: number
        while ((end = pending.indexOf('\n\n')) >= 0) {
          const raw = pending.slice(0, end)
          pending = pending.slice(end + 2)
          const lines = raw.split('\n')
          if (lines.includes(': resumed')) replayEnd ??= frames.length
          const data = lines.find(line => line.startsWith('data: '))?.slice(6)
          const eventType = lines.find(line => line.startsWith('event: '))?.slice(7) ?? ''
          if (data) {
            frames.push({
              id: lines.find(line => line.startsWith('id: '))?.slice(4),
              type: eventType,
              value: JSON.parse(data) as Record<string, unknown>,
            })
          }
        }
      })
      const status = await new Promise<number>(resolve => response.once('response', headers => resolve(Number(headers[':status']))))
      response.end()
      expect(status).toBe(200)
      return { response, frames, replayEnd: () => replayEnd }
    }

    const live = await openStream(`/link/api/events?sessionId=${firstTurn.sessionId}`, 'delta-v2')
    await expect.poll(() => live.frames.some(frame => frame.type === 'refresh')).toBe(true)

    expect(
      (
        await registered.client.request('POST', `/link/api/tasks/${firstTurn.sessionId}/prompt`, {
          prompt: 'Second turn',
          requestId: randomUUID(),
          model: { providerId: 'native-delta-v2-step2', model: 'fixture' },
        })
      ).status,
    ).toBe(200)
    await expect.poll(() => live.frames.some(frame => frame.type === 'task-state')).toBe(true)
    const anchorCursor = live.frames.find(frame => frame.type === 'task-state')!.id!
    releaseSecond()
    await expect.poll(() => live.frames.some(frame => frame.type === 'task-messages')).toBe(true)
    await expect
      .poll(
        async () =>
          body<{ summary: { status: string } }>(await registered.client.request('GET', `/link/api/tasks/${firstTurn.sessionId}`)).summary
            .status,
      )
      .toBe('idle')

    const messageFrames = live.frames.filter(frame => frame.type === 'task-messages')
    expect(messageFrames.length).toBeGreaterThan(0)
    expect(messageFrames[0]!.value).toMatchObject({
      type: 'task-messages',
      stream: { protocol: 'delta-v2' },
    })
    expect((messageFrames[0]!.value.messages as { keep: number }).keep).toBeGreaterThanOrEqual(2)
    expect(JSON.stringify(messageFrames[0]!.value.messages)).not.toContain('First historical turn')

    // Trigger several metadata invalidations on another session and verify resume coalesces contiguous invalidations.
    const observer = await openStream('/link/api/events')
    await expect.poll(() => observer.frames.some(frame => frame.type === 'refresh')).toBe(true)
    const other = body<{ sessionId: string }>(
      await registered.client.request('POST', '/link/api/tasks', {
        prompt: 'Other noisy session',
        requestId: randomUUID(),
        harnessId: 'standard',
        mode: 'chat',
        model: { providerId: 'native-delta-v2-fixture', model: 'fixture' },
      }),
      201,
    )
    await expect
      .poll(
        async () =>
          body<{ summary: { status: string } }>(await registered.client.request('GET', `/link/api/tasks/${other.sessionId}`)).summary
            .status,
      )
      .toBe('idle')
    for (let idx = 1; idx <= 4; idx++) {
      const seen = observer.frames.filter(frame => frame.type === 'tasks-invalidated').length
      expect((await registered.client.request('PATCH', `/link/api/tasks/${other.sessionId}`, { title: `Renamed ${idx}` })).status).toBe(200)
      await expect.poll(() => observer.frames.filter(frame => frame.type === 'tasks-invalidated').length).toBeGreaterThan(seen)
    }
    const [epoch, after] = anchorCursor.split(':')
    const replayed = await openStream(`/link/api/events?resumeEpoch=${epoch}&resumeAfter=${after}`)
    // Live invalidations can share a packet with the replay. Only the prefix before the resume marker is compacted.
    await expect.poll(replayed.replayEnd).toBeGreaterThan(0)
    const replay = replayed.frames.slice(0, replayed.replayEnd())
    let adjacentInvalidations = 0
    for (let i = 1; i < replay.length; i++) {
      if (replay[i - 1]!.type === 'tasks-invalidated' && replay[i]!.type === 'tasks-invalidated') {
        adjacentInvalidations++
      }
    }
    expect(adjacentInvalidations).toBe(0)
    expect(replay.filter(frame => frame.type === 'tasks-invalidated').length).toBeLessThan(
      observer.frames.filter(frame => frame.type === 'tasks-invalidated').length,
    )
  })

  it('keeps a session’s states only while a phone reads it or may come back to it, and marks the first one left out', async () => {
    let currentTime = Date.now()
    const steps = Array.from({ length: 5 }, () => {
      let release!: () => void
      const promise = new Promise<void>(resolve => {
        release = resolve
      })
      return { promise, release }
    })
    const host = await startTestHost({
      native: { host: '127.0.0.1', port: 0 },
      now: () => currentTime,
      plugins: [
        {
          id: 'native-hold-fixture',
          name: 'Native hold fixture',
          version: '1',
          description: '',
          activate(context) {
            context.registerProvider({
              id: 'native-hold-fixture',
              name: 'Native hold fixture',
              model: 'fixture',
              async *stream() {
                for (const [index, text] of ['alpha ', 'beta ', 'gamma ', 'delta '].entries()) {
                  await steps[index]!.promise
                  yield { type: 'text', text }
                }
                await steps[4]!.promise
                yield { type: 'finish', reason: 'stop' }
              },
            })
          },
        },
      ],
    })
    cleanup.push(() => host.close())
    cleanup.push(() => {
      for (const step of steps) step.release()
    })
    const published = vi.spyOn(NativeReplay.prototype, 'publish'),
      marked = vi.spyOn(NativeReplay.prototype, 'bodyRefresh')
    const registered = await pair(host)
    await verifyDevice(host, registered.client, registered.deviceId, registered.verification.privateKey)
    const startTask = async () =>
      body<{ sessionId: string }>(
        await registered.client.request('POST', '/link/api/tasks', {
          prompt: 'Native hold',
          requestId: randomUUID(),
          harnessId: 'standard',
          mode: 'chat',
          model: { providerId: 'native-hold-fixture', model: 'fixture' },
        }),
        201,
      ).sessionId
    const sessionId = await startTask()
    const session = Reflect.get(registered.client, 'session') as ClientHttp2Session
    const open = async (id: string, resume?: string) => {
      const [epoch, after] = resume?.split(':') ?? []
      const response = session.request({
        ':method': 'GET',
        ':path': `/link/api/events?sessionId=${id}${resume ? `&resumeEpoch=${epoch}&resumeAfter=${after}` : ''}`,
      })
      cleanup.push(() => response.close())
      const frames: Array<{ id: string | undefined; value: Record<string, unknown> }> = []
      const decoder = new TextDecoder()
      let pending = ''
      response.on('data', (chunk: Buffer) => {
        pending += decoder.decode(chunk, { stream: true })
        let end: number
        while ((end = pending.indexOf('\n\n')) >= 0) {
          const lines = pending.slice(0, end).split('\n')
          pending = pending.slice(end + 2)
          const data = lines.find(line => line.startsWith('data: '))?.slice(6)
          if (data)
            frames.push({ id: lines.find(line => line.startsWith('id: '))?.slice(4), value: JSON.parse(data) as Record<string, unknown> })
        }
      })
      const opened = new Promise<number>(resolve => response.once('response', headers => resolve(Number(headers[':status']))))
      response.end()
      expect(await opened).toBe(200)
      return {
        frames,
        states: () => frames.filter(frame => frame.value.type === 'task-state'),
        /** Closes the stream; the request after it on the same connection lands once the Host has let the stream go. */
        async close() {
          response.close()
          expect((await registered.client.request('GET', '/link/api/snapshot')).status).toBe(200)
        },
      }
    }
    const statesOf = (id: string) =>
      published.mock.calls.flatMap(([event, keep], index) =>
        event.type === 'task-state' && event.sessionId === id
          ? [{ event, keep, retained: published.mock.results[index]?.value as unknown }]
          : [],
      )

    // The phone is paired but reads no session: what a desktop reader is sent is not kept for it.
    const desktop = await desktopOf(host)
    const controller = new AbortController()
    const watching = await desktop.request(`events?sessionId=${sessionId}`, { signal: controller.signal })
    expect(watching.status).toBe(200)
    steps[0]!.release()
    await expect.poll(() => statesOf(sessionId).some(({ event }) => event.detail.liveText.endsWith('alpha '))).toBe(true)
    controller.abort()
    expect(statesOf(sessionId).every(({ event, keep, retained }) => keep === false && retained === event)).toBe(true)
    expect(marked).not.toHaveBeenCalled()

    const stateWith = (reader: Awaited<ReturnType<typeof open>>, liveText: string) =>
      reader.states().find(frame => (frame.value.detail as TaskDetail).liveText === liveText)
    const sequenceOf = (id: string | undefined) => Number(id?.split(':')[1])

    // A phone back within the hold resumes from its cursor.
    const first = await open(sessionId)
    steps[1]!.release()
    await expect.poll(() => stateWith(first, 'alpha beta ')).toBeDefined()
    await first.close()
    steps[2]!.release()
    // With no stream open, a state that follows a kept one by less than half a second is kept when its timer runs.
    await expect
      .poll(() => statesOf(sessionId).some(({ event, keep }) => keep && event.detail.liveText.endsWith('gamma ')), { timeout: 5_000 })
      .toBe(true)
    const second = await open(sessionId, stateWith(first, 'alpha beta ')!.id)
    await expect.poll(() => stateWith(second, 'alpha beta gamma ')).toBeDefined()
    expect(second.frames.some(frame => frame.value.resumeRequired)).toBe(false)
    await second.close()

    // After the hold, the first state left out is marked once, and a phone resuming from before it reads the session again.
    currentTime += 90_001
    steps[3]!.release()
    await expect.poll(() => marked.mock.calls.length).toBe(1)
    expect(marked.mock.calls[0]![2]).toBe(sessionId)
    const resumeFrom = stateWith(second, 'alpha beta gamma ')!.id
    const third = await open(sessionId, resumeFrom)
    const marker = () =>
      third.frames.find(frame => frame.value.type === 'refresh' && !('discoveryEpoch' in frame.value) && !frame.value.resumeRequired)
    await expect.poll(marker).toBeDefined()
    expect(sequenceOf(marker()!.id)).toBeGreaterThan(sequenceOf(resumeFrom))
    steps[4]!.release()
    await expect.poll(() => third.states().at(-1)?.value).toMatchObject({ detail: { summary: { status: 'idle' } } })
    expect(JSON.stringify(third.states().at(-1)!.value)).toContain('alpha beta gamma delta')
    expect(marked).toHaveBeenCalledTimes(1)
    const cursor = third.states().at(-1)!.id!
    await third.close()

    // A cursor from before the session's record began, or for a session without one, gets a checkpoint.
    const older = await open(sessionId, `${cursor.split(':')[0]}:0`)
    await expect.poll(() => older.frames.length).toBeGreaterThan(0)
    expect(older.frames[0]!.value).toMatchObject({ type: 'refresh', resumeRequired: true })
    const other = await open(await startTask(), cursor)
    await expect.poll(() => other.frames.length).toBeGreaterThan(0)
    expect(other.frames[0]!.value).toMatchObject({ type: 'refresh', resumeRequired: true })
  })

  it('gives a checkpoint to a cursor at or past a left-out session’s mark, which no stream of that session handed out', async () => {
    let currentTime = Date.now()
    const host = await startTestHost({
      native: { host: '127.0.0.1', port: 0 },
      now: () => currentTime,
      plugins: [
        {
          id: 'native-mark-fixture',
          name: 'Native mark fixture',
          version: '1',
          description: '',
          activate(context) {
            context.registerProvider({
              id: 'native-mark-fixture',
              name: 'Native mark fixture',
              model: 'fixture',
              async *stream() {
                yield { type: 'text', text: 'reply ' }
                yield { type: 'finish', reason: 'stop' }
              },
            })
          },
        },
      ],
    })
    cleanup.push(() => host.close())
    const marked = vi.spyOn(NativeReplay.prototype, 'bodyRefresh')
    const registered = await pair(host)
    await verifyDevice(host, registered.client, registered.deviceId, registered.verification.privateKey)
    const statusOf = async (id: string) => body<TaskDetail>(await registered.client.request('GET', `/link/api/tasks/${id}`)).summary.status
    const startTask = async () => {
      const { sessionId } = body<{ sessionId: string }>(
        await registered.client.request('POST', '/link/api/tasks', {
          prompt: 'Native mark',
          requestId: randomUUID(),
          harnessId: 'standard',
          mode: 'chat',
          model: { providerId: 'native-mark-fixture', model: 'fixture' },
        }),
        201,
      )
      await expect.poll(() => statusOf(sessionId)).toBe('idle')
      return sessionId
    }
    const again = async (id: string) => {
      const sent = await registered.client.request('POST', `/link/api/tasks/${id}/prompt`, { prompt: 'Again', requestId: randomUUID() })
      expect(sent.status).toBeLessThan(300)
      await expect.poll(() => statusOf(id)).toBe('idle')
    }
    const session = Reflect.get(registered.client, 'session') as ClientHttp2Session
    const open = async (query: string) => {
      const response = session.request({ ':method': 'GET', ':path': `/link/api/events${query}` })
      cleanup.push(() => response.close())
      const frames: Array<{ id: string | undefined; value: Record<string, unknown> }> = []
      let pending = ''
      response.setEncoding('utf8')
      response.on('data', (chunk: string) => {
        pending += chunk
        let end: number
        while ((end = pending.indexOf('\n\n')) >= 0) {
          const lines = pending.slice(0, end).split('\n')
          pending = pending.slice(end + 2)
          const data = lines.find(line => line.startsWith('data: '))?.slice(6)
          if (data)
            frames.push({ id: lines.find(line => line.startsWith('id: '))?.slice(4), value: JSON.parse(data) as Record<string, unknown> })
        }
      })
      const opened = new Promise<number>(resolve => response.once('response', headers => resolve(Number(headers[':status']))))
      response.end()
      expect(await opened).toBe(200)
      return {
        frames,
        async close() {
          response.close()
          expect((await registered.client.request('GET', '/link/api/snapshot')).status).toBe(200)
        },
      }
    }
    const sequenceOf = (id: string | undefined) => Number(id?.split(':')[1])

    // The phone reads the session, leaves, and stays away past the hold: its next state is left out and marked once.
    const sessionId = await startTask()
    const reader = await open(`?sessionId=${sessionId}`)
    await expect.poll(() => reader.frames.length).toBeGreaterThan(0)
    await reader.close()
    currentTime += 90_001
    await again(sessionId)
    expect(marked).toHaveBeenCalledTimes(1)
    const replay = marked.mock.contexts[0] as NativeReplay
    const mark = sequenceOf(replay.cursorOf(marked.mock.results[0]!.value as Parameters<NativeReplay['cursorOf']>[0]))

    // A list stream sees another session start, so it holds a cursor past the mark; the session changes again unmarked.
    const list = await open('')
    await startTask()
    await expect.poll(() => list.frames.filter(frame => sequenceOf(frame.id) > mark).length).toBeGreaterThan(0)
    const foreign = list.frames.findLast(frame => sequenceOf(frame.id) > mark)!.id!
    await list.close()
    await again(sessionId)
    expect(marked).toHaveBeenCalledTimes(1)

    // That cursor never saw the mark: answered from it, the phone would hear nothing of the session.
    const [epoch, after] = foreign.split(':')
    const resumed = await open(`?sessionId=${sessionId}&resumeEpoch=${epoch}&resumeAfter=${after}`)
    await expect.poll(() => resumed.frames.length).toBeGreaterThan(0)
    expect(resumed.frames[0]!.value).toMatchObject({ type: 'refresh', resumeRequired: true })

    // A valid cursor is still unsafe to resume if the replay and its final cursor overflow the phone's ledger.
    const beforeBurst = replay.sequence()
    const revision = Number(resumed.frames[0]!.value.revision)
    for (let i = 0; i < 4; i++) {
      replay.bodyRefresh(replay.epoch, revision, sessionId)
      replay.publish({ type: 'refresh', instanceId: replay.epoch, revision })
    }
    const checkpoint = await open(`?sessionId=${sessionId}&resumeEpoch=${epoch}&resumeAfter=${beforeBurst}`)
    await expect.poll(() => checkpoint.frames[0]?.value).toMatchObject({ type: 'refresh', resumeRequired: true })
    expect(sequenceOf(checkpoint.frames[0]!.id)).toBeGreaterThanOrEqual(beforeBurst + 8)

    // The list has a separate 64-element delivery buffer. A distinct hint for each room plus resumed won't fit.
    const beforeRooms = replay.sequence()
    for (let i = 0; i < 64; i++)
      replay.publish({ type: 'tasks-invalidated', instanceId: replay.epoch, revision, roomLive: { roomId: `room-${i}`, liveRevision: 1 } })
    const listCheckpoint = await open(`?resumeEpoch=${epoch}&resumeAfter=${beforeRooms}`)
    await expect.poll(() => listCheckpoint.frames[0]?.value).toMatchObject({ type: 'refresh', resumeRequired: true })
    expect(sequenceOf(listCheckpoint.frames[0].id)).toBeGreaterThanOrEqual(beforeRooms + 64)
  })

  it('reports whether a phone that can approve is paired, from the registry and not from who is connected', async () => {
    const host = await startTestHost({ native: { host: '127.0.0.1', port: 0 } })
    cleanup.push(() => host.close())
    const owner = await host.enroll({ listener: 'unix' })
    type Reach = { reachability: { relayConfigured: boolean; phonePaired?: boolean; phoneAlerts?: boolean } }
    // Another desktop is not a phone.
    expect((await owner.json<Reach>('handoff-target')).reachability).toMatchObject({ phonePaired: false, phoneAlerts: false })
    const phone = await pair(host, owner)
    phone.client.close()
    // The phone is in a pocket, not connected: it still counts. No push subscription, so no alerts.
    expect((await owner.json<Reach>('handoff-target')).reachability).toMatchObject({
      relayConfigured: false,
      phonePaired: true,
      phoneAlerts: false,
    })
    // The snapshot every viewing device reads says nothing about phones.
    expect((await owner.json<Reach>('snapshot')).reachability).toEqual({
      relayConfigured: false,
      relayConnected: false,
      pushConfigured: false,
    })
    await host.host.security.devices.revoke(phone.deviceId, 'manual', { listener: 'host' })
    expect((await owner.json<Reach>('handoff-target')).reachability).toMatchObject({ phonePaired: false, phoneAlerts: false })
  })

  it('grants the fixed phone scopes and all data through exactly one confirmation', async () => {
    const host = await startTestHost({ native: { host: '127.0.0.1', port: 0 } })
    cleanup.push(() => host.close())
    const owner = await host.enroll({ listener: 'unix' }),
      shown = host.presence.requests.length
    const registered = await pair(host, owner)
    expect(host.presence.requests.slice(shown).map(request => request.preview.action)).toEqual(['device.enroll-native'])
    expect(host.presence.requests.at(-1)?.preview.lines).toContainEqual({ label: '数据范围', value: '全部' })
    await verifyDevice(host, registered.client, registered.deviceId, registered.verification.privateKey)
    const snapshot = body<{
      device: { dataScope: string; status: string; scopes: string[] }
      catalog: { features: { pairingV3?: boolean } }
    }>(await registered.client.request('GET', '/link/api/snapshot'))
    expect(snapshot.device).toMatchObject({
      dataScope: 'all',
      status: 'active',
      scopes: ['view', 'run', 'approve:standard', 'approve:elevated'],
    })
    expect(snapshot.catalog.features.pairingV3).toBe(true)
    const task = body<{ sessionId: string }>(
      await registered.client.request('POST', '/link/api/tasks', {
        mode: 'chat',
        prompt: 'Plan the day',
        requestId: randomUUID(),
      }),
      201,
    )
    await expect
      .poll(async () => body<TaskDetail>(await registered.client.request('GET', '/link/api/tasks/' + task.sessionId)).summary.status)
      .toBe('idle')
    expect(host.presence.requests).toHaveLength(shown + 1)
    expect((await registered.client.request('POST', '/link/api/native/pairings', {})).status).toBe(403)
  })

  it('binds a pending configuration to its original native opening and never replays it after a new window', async () => {
    let time = Date.now(),
      value = 'low',
      entered = false,
      changes = 0,
      release!: () => void
    const gate = new Promise<void>(resolve => {
      release = resolve
    })
    const host = await startTestHost({ native: { host: '127.0.0.1', port: 0 }, now: () => time })
    cleanup.push(() => host.close())
    cleanup.push(() => release())
    const owner = await host.enroll({ listener: 'unix' }),
      registered = await pair(host),
      id = 'task-native-config-window'
    const summary: TaskDetail['summary'] = {
      harnessId: 'standard',
      id,
      title: 'Native config fixture',
      status: 'idle',
      updatedAt: new Date(time).toISOString(),
      cwd: host.workspaceRoot,
      mode: 'agent',
    }
    const bridge: Bridge = {
      async start() {},
      async close() {},
      async listTasks() {
        return [summary]
      },
      async detail() {
        return {
          summary,
          messages: [],
          approvals: [],
          liveText: '',
          cursor: 0,
          config: [
            {
              id: 'effort',
              name: 'Effort',
              type: 'select',
              currentValue: value,
              options: [
                { value: 'low', name: 'Low' },
                { value: 'high', name: 'High' },
              ],
            },
          ],
        }
      },
      async createTask() {
        return { sessionId: id }
      },
      async prompt() {},
      async cancel() {},
      approvals() {
        return []
      },
      async decide() {
        return false
      },
      subscribe() {
        return () => {}
      },
      async classifyConfigChange() {
        return 'neutral'
      },
      async setConfig(_id, _config, next, options) {
        entered = true
        await gate
        options?.authorize?.()
        value = next
        changes++
      },
    }
    // A private test-only built-in mounting seam supplies an L1 config implementation; actual ACPs remain L3.
    await host.host.bridge.detach('standard')
    await host.host.bridge.attach(
      { id: 'standard', name: 'fixture', version: '1', capabilities: { permission: { enforcement: 'latch' } }, create: () => bridge },
      { kind: 'builtin', create: () => bridge, release() {} },
    )
    const path = `/link/api/tasks/${id}`,
      request = { requestId: randomUUID(), configId: 'effort', value: 'high' }
    await verifyDevice(host, registered.client, registered.deviceId, registered.verification.privateKey)
    const pending = registered.client.request('POST', path + '/config', request)
    await expect.poll(() => entered).toBe(true)
    const renewed = await verifyDevice(host, registered.client, registered.deviceId, registered.verification.privateKey)
    release()
    expect((await pending).status).toBe(503)
    expect(changes).toBe(0)
    expect(body(await registered.client.request('GET', path + '/config-requests/' + request.requestId))).toEqual({ state: 'unknown' })
    expect((await registered.client.request('POST', path + '/config', request)).status).toBe(503)
    expect(changes).toBe(0)
    time = Date.parse(renewed.verifiedUntil) + 1
    expect((await registered.client.request('GET', path + '/config-requests/' + request.requestId)).status).toBe(403)
    expect(await owner.json(path.slice('/link/api/'.length) + '/config-requests/' + request.requestId)).toEqual({ state: 'unknown' })
  })

  it('runs the shipped local MessagePort example through the shared native consumer', async () => {
    const module = (await import(pathToFileURL(resolve('examples/message-port/host.mjs')).href)) as {
        default: HarnessPlugin
        descriptor: import('@latch-code/sdk').TransportDescriptor
      },
      host = await startTestHost({ native: { host: '127.0.0.1', port: 0 }, plugins: [module.default] })
    cleanup.push(() => host.close())
    const managed: Array<Awaited<ReturnType<typeof connectPluginTransport>>> = []
    cleanup.push(async () => {
      for (const connection of managed) await connection.close()
    })
    const registered = await pair(host, undefined, async identity => {
      const connection = await connectPluginTransport(host.host.registry, module.descriptor, identity)
      managed.push(connection)
      return connection.client
    })
    expect(body<{ device: { status: string } }>(await registered.client.request('GET', '/link/api/snapshot')).device.status).toBe('active')
    await verifyDevice(host, registered.client, registered.deviceId, registered.verification.privateKey)
    expect((await registered.client.request('POST', '/link/api/native/address-book', {})).status).toBe(200)
    await host.host.registry.disable(module.default.id)
    await Promise.all(managed.map(connection => connection.closed))
    expect(registered.client.isClosed()).toBe(true)
  })
  it('keeps plugin listeners closed until native is configured', async () => {
    const fixture = messageCarrierFixture(),
      host = await startTestHost({
        plugins: [
          {
            id: 'custom-message',
            name: 'Custom message',
            version: '1',
            description: 'Fixture',
            activate(context) {
              context.registerTransport(fixture.driver)
            },
          },
        ],
      })
    cleanup.push(() => host.close())
    expect(fixture.listen).not.toHaveBeenCalled()
    expect(host.host.registry.list().find(plugin => plugin.id === 'custom-message')?.capabilities).toEqual([
      'transport:interactive-fixture',
    ])
  })
  it('consumes a custom reliable message plugin through real TLS and the body window, then closes it on retirement', async () => {
    let started = 0
    const fixture = messageCarrierFixture(),
      host = await startTestHost({
        native: { host: '127.0.0.1', port: 0 },
        plugins: [
          {
            id: 'custom-message',
            name: 'Custom message',
            version: '1',
            description: 'Fixture',
            activate(context) {
              context.registerTransport(fixture.driver)
              context.registerProvider({
                id: 'carrier-wait',
                name: 'Carrier wait fixture',
                model: 'wait',
                async *stream({ signal }) {
                  started++
                  yield { type: 'text', text: 'Carrier running' }
                  await new Promise<void>(resolve => {
                    if (signal.aborted) resolve()
                    else signal.addEventListener('abort', () => resolve(), { once: true })
                  })
                },
              })
            },
          },
        ],
      })
    cleanup.push(() => host.close())
    await vi.waitFor(() => expect(fixture.listen).toHaveBeenCalledTimes(1))
    const managed: Array<Awaited<ReturnType<typeof connectPluginTransport>>> = []
    cleanup.push(async () => {
      for (const connection of managed) await connection.close()
    })
    const registered = await pair(host, undefined, async identity => {
      const connection = await connectPluginTransport(host.host.registry, fixture.descriptor, identity)
      managed.push(connection)
      return connection.client
    })
    const snapshot = body<{ device: { status: string; scopes: string[] } }>(await registered.client.request('GET', '/link/api/snapshot'))
    expect(snapshot.device).toMatchObject({ status: 'active', scopes: ['view', 'run', 'approve:standard', 'approve:elevated'] })
    const task = await host.host.bridge.createTask({ prompt: 'carrier body fixture', mode: 'chat', requestId: randomUUID() })
    expect((await registered.client.request('GET', `/link/api/tasks/${task.sessionId}`)).status).toBe(403)
    await verifyDevice(host, registered.client, registered.deviceId, registered.verification.privateKey)
    expect((await registered.client.request('GET', `/link/api/tasks/${task.sessionId}`)).status).toBe(200)
    const input = {
        prompt: 'one carrier run',
        mode: 'chat',
        requestId: randomUUID(),
        model: { providerId: 'carrier-wait', model: 'wait' },
      },
      created = body<{ sessionId: string }>(await registered.client.request('POST', '/link/api/tasks', input), 201),
      replay = await registered.client.request('POST', '/link/api/tasks', input)
    expect(replay.status).toBe(201)
    expect((replay.body as { sessionId: string }).sessionId).toBe(created.sessionId)
    await vi.waitFor(() => expect(started).toBe(1))
    const cancellation = { requestId: randomUUID() },
      cancelled = await registered.client.request('POST', `/link/api/tasks/${created.sessionId}/cancel`, cancellation)
    expect(cancelled.status).toBe(200)
    const cancellationReplay = body<{ accepted: boolean; receipt: object }>(
      await registered.client.request('POST', `/link/api/tasks/${created.sessionId}/cancel`, cancellation),
    )
    expect(cancellationReplay).toEqual({ accepted: true, receipt: { ...(cancelled.body as { receipt: object }).receipt, replay: true } })
    expect(body<TaskDetail>(await registered.client.request('GET', `/link/api/tasks/${created.sessionId}`)).summary.runOutcome).toBe(
      'cancelled',
    )
    host.host.registry.retire('custom-message')
    expect(() => host.host.registry.acquireTransport(fixture.descriptor.driverId)).toThrow('请先安装')
    await vi.waitFor(() => expect(registered.client.isClosed()).toBe(true))
    await Promise.all(managed.map(connection => connection.closed))
  })
  it('consumes empty GET request streams and closes a GET payload without deleting the enrolled identity', async () => {
    const host = await startTestHost({ native: { host: '127.0.0.1', port: 0 } })
    cleanup.push(() => host.close())
    const registered = await pair(host)
    await expect(registered.client.request('GET', '/link/api/snapshot', { unexpected: true })).rejects.toThrow()
    const raw = connect(host.host.nativePort!, '127.0.0.1')
    raw.on('error', () => {})
    const fresh = await openNativeHttp(raw, { path: 'direct' }, registered.clientOptions)
    cleanup.push(() => fresh.close())
    expect(body<{ device: { id: string } }>(await fresh.request('GET', '/link/api/snapshot')).device.id).toBe(registered.deviceId)
  })
  describe.skipIf(process.platform !== 'darwin')('directory body-window authorization', () => {
    beforeAll(async () => {
      await buildFilesHelper()
    }, 130_000)

    it('keeps directory names behind the body window and discards a listing when its original window expires', async () => {
      let time = Date.now()
      const host = await startTestHost({ native: { host: '127.0.0.1', port: 0 }, now: () => time })
      cleanup.push(() => host.close())
      const owner = await host.enroll({ listener: 'unix' }),
        registered = await pair(host)
      expect((await owner.confirmed(`devices/${registered.deviceId}`, { method: 'PATCH', body: { dataScope: 'all' } })).status).toBe(200)
      await writeFile(join(host.workspaceRoot, 'never-unverified.txt'), 'private body')
      const task = await host.host.bridge.createTask({ prompt: 'hello', requestId: randomUUID(), mode: 'chat' })
      const path = `/link/api/tasks/${task.sessionId}/files`
      expect((await registered.client.request('GET', `${path}/list?rootId=default`)).status).toBe(403)
      expect((await registered.client.request('POST', `${path}/resolve`, { paths: ['never-unverified.txt'] })).status).toBe(403)
      const receipt = await verifyDevice(host, registered.client, registered.deviceId, registered.verification.privateKey)
      expect(JSON.stringify(body(await registered.client.request('GET', `${path}/list?rootId=default`)))).toContain('never-unverified.txt')
      let entered!: () => void, release!: () => void
      const arrived = new Promise<void>(done => {
          entered = done
        }),
        barrier = new Promise<void>(done => {
          release = done
        })
      cleanup.push(release)
      const original = FileDirectoryReader.prototype.list
      vi.spyOn(FileDirectoryReader.prototype, 'list').mockImplementationOnce(async function (this: FileDirectoryReader, input) {
        const result = await original.call(this, input)
        entered()
        await barrier
        return result
      })
      const pending = registered.client.request('GET', `${path}/list?rootId=default`).catch(() => undefined)
      await arrived
      time = Date.parse(receipt.verifiedUntil) + 1
      release()
      const result = await pending
      if (result) {
        expect(result.status).toBe(403)
        expect(JSON.stringify(result.body)).not.toContain('never-unverified')
      }
    })
  })
  it('keeps question bodies private before App verification and refuses an answer after its window expires', async () => {
    let time = Date.now(),
      continued = 0
    const prompt = 'Private question body',
      option = 'Private option label'
    const plugin: HarnessPlugin = {
      id: 'native-question-fixture',
      name: '',
      version: '1',
      description: '',
      activate(ctx) {
        ctx.registerProvider({
          id: 'native-question',
          name: 'Native question',
          model: 'fake',
          async *stream({ messages }) {
            if (messages.at(-1)?.role === 'tool') {
              continued++
              yield { type: 'text', text: 'Continued' }
              yield { type: 'finish', reason: 'stop' }
            } else {
              yield {
                type: 'tool-call',
                call: {
                  id: `question-${randomUUID()}`,
                  name: 'ask_user',
                  arguments: {
                    prompt,
                    questions: [{ id: 'choice', label: 'Choose', options: [{ id: 'one', label: option }] }],
                  },
                },
              }
              yield { type: 'finish', reason: 'tool-calls' }
            }
          },
        })
      },
    }
    const host = await startTestHost({
      native: { host: '127.0.0.1', port: 0 },
      now: () => time,
      demo: false,
      plugins: [plugin],
      providerId: 'native-question',
    })
    cleanup.push(() => host.close())
    const owner = await host.enroll({ listener: 'unix' }),
      registered = await pair(host)
    const { sessionId } = await owner.json<{ sessionId: string }>('tasks', {
      method: 'POST',
      body: { prompt: 'Question session', requestId: randomUUID() },
    })
    const path = `/link/api/tasks/${sessionId}`
    await expect.poll(async () => (await owner.json<TaskDetail>(`tasks/${sessionId}`)).questions?.length).toBe(1)
    const question = (await owner.json<TaskDetail>(`tasks/${sessionId}`)).questions![0]!
    const submission = { requestId: randomUUID(), answers: [{ questionId: 'choice', optionIds: ['one'] }] }
    const snapshot = body<{ tasks: Array<{ id: string; pendingQuestions?: number }> }>(
      await registered.client.request('GET', '/link/api/snapshot'),
    )
    expect(snapshot.tasks.find(task => task.id === sessionId)?.pendingQuestions).toBe(1)
    expect(JSON.stringify(snapshot)).not.toContain(prompt)
    expect(JSON.stringify(snapshot)).not.toContain(option)
    expect((await registered.client.request('GET', path)).status).toBe(403)
    expect((await registered.client.request('POST', `${path}/questions/${question.id}/answer`, submission)).status).toBe(403)
    const receipt = await verifyDevice(host, registered.client, registered.deviceId, registered.verification.privateKey)
    expect(JSON.stringify(body(await registered.client.request('GET', path)))).toContain(prompt)
    time = Date.parse(receipt.verifiedUntil) + 1
    expect((await registered.client.request('POST', `${path}/questions/${question.id}/answer`, submission)).status).toBe(403)
    expect(continued).toBe(0)
    await verifyDevice(host, registered.client, registered.deviceId, registered.verification.privateKey)
    expect(body(await registered.client.request('POST', `${path}/questions/${question.id}/answer`, submission))).toMatchObject({
      answered: true,
    })
    await expect.poll(() => continued).toBe(1)
  })
  async function nativeQueue() {
    let time = Date.now(),
      calls = 0
    let release: (() => void) | undefined
    const plugin: HarnessPlugin = {
      id: 'native-queue-fixture',
      name: 'Native queue fixture',
      version: '1',
      description: '',
      activate(ctx) {
        ctx.registerProvider({
          id: 'native-queue',
          name: 'Native queue',
          model: 'fake',
          async *stream({ signal }) {
            yield { type: 'text', text: 'Waiting for the fixture' }
            await new Promise<void>(done => {
              const finish = () => {
                signal.removeEventListener('abort', finish)
                done()
              }
              release = finish
              calls++
              signal.addEventListener('abort', finish, { once: true })
              if (signal.aborted) finish()
            })
            yield { type: 'finish', reason: 'stop' }
          },
        })
      },
    }
    const host = await startTestHost({
      native: { host: '127.0.0.1', port: 0 },
      now: () => time,
      demo: false,
      plugins: [plugin],
      providerId: 'native-queue',
    })
    cleanup.push(() => host.close())
    const owner = await host.enroll({ listener: 'unix' })
    const registered = await pair(host)
    const receipt = await verifyDevice(host, registered.client, registered.deviceId, registered.verification.privateKey)
    const { sessionId } = body<{ sessionId: string }>(
      await registered.client.request('POST', '/link/api/tasks', {
        prompt: 'First',
        requestId: randomUUID(),
        model: { providerId: 'native-queue', model: 'fake' },
      }),
      201,
    )
    await expect.poll(() => calls, { timeout: 10_000 }).toBe(1)
    const path = `/link/api/tasks/${sessionId}`
    const detail = () => owner.json<TaskDetail>(`tasks/${sessionId}`)
    const verify = () => verifyDevice(host, registered.client, registered.deviceId, registered.verification.privateKey)
    const expire = () => {
      time = Date.parse(receipt.verifiedUntil) + 1
    }
    return { host, owner, registered, sessionId, path, detail, verify, expire, calls: () => calls, release: () => release!() }
  }

  it.each(['expired', 'replaced'] as const)(
    'drains three verified phone prompts once in order after the reading window is %s',
    async change => {
      const { owner, sessionId, registered, path, detail, verify, expire, calls, release } = await nativeQueue()
      const prompts = ['Follow-up one', 'Follow-up two', 'Follow-up three']
      const requests = prompts.map(prompt => ({ prompt, requestId: randomUUID(), queue: true }))
      const enqueue = (request: (typeof requests)[number]) => registered.client.request('POST', path + '/prompt', request)
      for (const request of requests) expect((await enqueue(request)).status).toBe(202)
      const first = (await detail()).queue![0]!
      expect(body(await enqueue(requests[0]!), 202)).toMatchObject({ queued: { id: first.id } })
      if (change === 'expired') {
        expire()
        expect((await registered.client.request('GET', path)).status).toBe(403)
        expect((await enqueue({ ...requests[0]!, requestId: randomUUID() })).status).toBe(403)
      } else {
        await verify()
        registered.client.close()
      }
      const item = `tasks/${sessionId}/queue/${first.id}`
      prompts[0] = 'Updated from the desktop'
      expect((await owner.request(item, { method: 'PATCH', body: { text: prompts[0], contentRevision: 0 } })).status).toBe(200)
      const before = await detail()
      expect(before.queue?.[0]).toMatchObject({ id: first.id, state: 'waiting', contentRevision: 1, text: prompts[0] })
      const attempt = await owner.request(`${item}/steer`, {
        method: 'POST',
        body: { runId: before.summary.runId, contentRevision: 0 },
      })
      expect(attempt.status).toBe(409)
      expect(await attempt.json()).toMatchObject({ error: 'queue-content-changed' })
      expect((await detail()).queue).toEqual(before.queue)
      for (let i = 0; i < prompts.length; i++) {
        release()
        await expect
          .poll(
            async () => {
              const rows = (await detail()).queue!
              return rows.some(row => row.state !== 'waiting') ? rows.map(row => row.reason ?? row.state) : calls()
            },
            { timeout: 10_000 },
          )
          .toBe(i + 2)
      }
      await expect.poll(async () => (await detail()).queue, { timeout: 10_000 }).toEqual([])
      expect((await detail()).messages.filter(m => m.role === 'user').map(m => m.text)).toEqual(['First', ...prompts])
      release()
      await expect.poll(async () => (await detail()).summary.runOutcome, { timeout: 10_000 }).toBe('completed')
      expect(calls()).toBe(4)
    },
  )

  it.each(['revoked', 'narrowed', 'missing run'] as const)('blocks accepted phone prompts when the device is %s', async change => {
    const { owner, registered, path, detail, expire, calls, release } = await nativeQueue()
    for (const prompt of ['First queued', 'Second queued']) {
      expect((await registered.client.request('POST', path + '/prompt', { prompt, requestId: randomUUID(), queue: true })).status).toBe(202)
    }
    expire()
    const route = `devices/${registered.deviceId}`
    const response =
      change === 'revoked'
        ? await owner.request(route, { method: 'DELETE' })
        : await owner.request(route, { method: 'PATCH', body: change === 'narrowed' ? { dataScope: 'work' } : { scopes: ['view'] } })
    expect(response.status).toBe(200)
    release()
    await expect.poll(async () => (await detail()).queue?.map(row => row.state), { timeout: 10_000 }).toEqual(['dropped', 'parked'])
    expect(calls()).toBe(1)
  })

  it('allows a desktop to steer an admitted phone item once after the window expires, including a PC edit', async () => {
    const { owner, registered, path, sessionId, detail, expire, release, calls } = await nativeQueue()
    const request = { prompt: 'From the phone', requestId: randomUUID(), queue: true }
    const { queued } = body<{ queued: { id: string } }>(await registered.client.request('POST', path + '/prompt', request), 202)
    expire()
    const item = `tasks/${sessionId}/queue/${queued.id}`
    const text = 'Latest desktop edit'
    expect((await owner.request(item, { method: 'PATCH', body: { text, contentRevision: 0 } })).status).toBe(200)
    const action = { runId: (await detail()).summary.runId, contentRevision: 1 }
    expect((await registered.client.request('POST', `${path}/queue/${queued.id}/steer`, action)).status).toBe(403)
    for (let i = 0; i < 2; i++) expect((await owner.request(`${item}/steer`, { method: 'POST', body: action })).status).toBe(200)
    const after = await detail()
    expect(after.messages.filter(message => message.steered).map(message => message.text)).toEqual([text])
    expect(after.queue).toEqual([])
    expect(calls()).toBe(1)
    release()
  })

  it('resumes a stopped App queue directly with the latest desktop edit and hides bodies from unverified snapshots', async () => {
    const { host, owner, registered, sessionId, path, expire, calls } = await nativeQueue()
    const nextText = 'A private queued follow-up'
    const queued = body<{ queued: { id: string } }>(
      await registered.client.request('POST', `/link/api/tasks/${sessionId}/prompt`, {
        prompt: nextText,
        requestId: randomUUID(),
        queue: true,
      }),
      202,
    )
    const raw = connect(host.host.nativePort!, '127.0.0.1')
    raw.on('error', () => {})
    const unverified = await openNativeHttp(raw, { path: 'direct' }, registered.clientOptions)
    cleanup.push(() => unverified.close())
    expect(JSON.stringify(body(await unverified.request('GET', '/link/api/snapshot')))).not.toContain(nextText)
    expect((await unverified.request('GET', `/link/api/tasks/${sessionId}`)).status).toBe(403)
    expect((await registered.client.request('POST', path + '/cancel', { requestId: randomUUID() })).status).toBe(200)
    expire()
    await expect
      .poll(async () => (await owner.json<TaskDetail>(`tasks/${sessionId}`)).queue)
      .toMatchObject([{ id: queued.queued.id, text: nextText, state: 'parked' }])
    expect(calls()).toBe(1)
    const item = `tasks/${sessionId}/queue/${queued.queued.id}`
    const updated = 'Edited after stop'
    expect((await owner.request(item, { method: 'PATCH', body: { text: updated, contentRevision: 0 } })).status).toBe(200)
    const send = `${item}/send`
    expect((await registered.client.request('POST', `/link/api/${send}`, {})).status).toBe(403)
    await verifyDevice(host, registered.client, registered.deviceId, registered.verification.privateKey)
    const confirm = { confirmWindow: true, contentRevision: 0 }
    expect(body(await registered.client.request('POST', `/link/api/${send}`, confirm), 409)).toMatchObject({
      error: 'queue-content-changed',
    })
    expect(calls()).toBe(1)
    const detail = await owner.json<TaskDetail>(`tasks/${sessionId}`)
    expect(JSON.stringify(detail)).not.toContain('nativeWindowHash')
    expect(detail.queue).toMatchObject([{ text: updated, state: 'parked', contentRevision: 1 }])
    const revision = { contentRevision: 1 }
    expect(body(await registered.client.request('POST', `/link/api/${send}`, revision))).toMatchObject({ accepted: true })
    await expect.poll(calls).toBe(2)
    expect(body(await registered.client.request('POST', `/link/api/${send}`, { ...confirm, ...revision }))).toMatchObject({
      accepted: true,
    })
    expect((await owner.request(send, { method: 'POST', body: {} })).status).toBe(200)
    expect((await owner.json<TaskDetail>(`tasks/${sessionId}`)).messages.filter(m => m.role === 'user').map(m => m.text)).toEqual([
      'First',
      updated,
    ])
    const pending = body<{ queued: { id: string } }>(
      await registered.client.request('POST', `${path}/prompt`, { prompt: 'Into this turn', requestId: randomUUID(), queue: true }),
      202,
    )
    const runId = (await owner.json<TaskDetail>(`tasks/${sessionId}`)).summary.runId
    await verifyDevice(host, registered.client, registered.deviceId, registered.verification.privateKey)
    const steer = `${path}/queue/${pending.queued.id}/steer`
    for (let i = 0; i < 2; i++)
      expect(body(await registered.client.request('POST', steer, { ...confirm, runId }))).toMatchObject({ steered: true })
    const after = await owner.json<TaskDetail>(`tasks/${sessionId}`)
    expect(after.messages.filter(message => message.steered && message.text === 'Into this turn')).toHaveLength(1)
    expect(after.queue).toEqual([])
    expect(calls()).toBe(2)
  })

  it('notifies another verified phone after a durable discovery rotation without changing epochs when books are issued', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'latch-native-epochs-'))
    cleanup.push(() => rm(dataDir, { recursive: true, force: true }))
    const firstRelay = { relayId: '1'.repeat(32), url: 'https://first.relay.example/', spkiHash: 'a'.repeat(64) }
    const secondRelay = { relayId: '2'.repeat(32), url: 'https://second.relay.example/', spkiHash: 'b'.repeat(64) }
    const seeded = await RelayProfiles.open(dataDir)
    await seeded.replace([firstRelay, secondRelay])
    const host = await startTestHost({
      dataDir,
      native: { host: '127.0.0.1', port: 0 },
      egressLookup: (_hostname, _options, callback) => callback(new Error('fixture refuses network'), []),
    })
    cleanup.push(() => host.close())
    const a = await pair(host),
      b = await pair(host)
    await verifyDevice(host, b.client, b.deviceId, b.verification.privateKey)
    const epoch = async () =>
      body<{ host: { native: { discoveryEpoch: string } } }>(await b.client.request('GET', '/link/api/snapshot')).host.native.discoveryEpoch
    const before = await epoch()
    expect(before).toMatch(/^[a-f0-9]{64}$/u)
    const workspace = new NativeWorkspace({ ...b.clientOptions, hostId: host.host.hostId, deviceId: b.deviceId })
    cleanup.push(() => workspace.close())
    await workspace.migrate([{ id: 'epoch-lan', kind: 'direct', address: '127.0.0.1', port: host.host.nativePort! }])
    expect(workspace.checkpoint()?.discoveryEpoch).toBe(before)
    expect((await workspace.request('POST', '/link/api/native/address-book', {})).status).toBe(403)
    const book = async () => {
      const value = body<{ addressBook: string }>(await b.client.request('POST', '/link/api/native/address-book', {}))
      return verifyAddressBook(value.addressBook, b.clientOptions.rootSpki, { hostId: host.host.hostId, deviceId: b.deviceId })
    }
    const first = await book(),
      second = await book()
    expect(second.generation).toBeGreaterThan(first.generation)
    expect(createHash('sha256').update(discoveryEpochInput(first.discoveryKey)).digest('hex')).toBe(before)
    expect(await epoch()).toBe(before)
    const stream = b.client.events('/link/api/events')
    stream.on('error', () => {})
    cleanup.push(async () => {
      stream.close()
    })
    let frames = ''
    stream.setEncoding('utf8')
    stream.on('data', (chunk: string) => {
      frames += chunk
    })
    await vi.waitFor(() => expect(frames).toContain(before))
    await host.host.security.devices.revoke(a.deviceId, 'manual', { listener: 'host' })
    await vi.waitFor(() => {
      const hints = [...frames.matchAll(/"discoveryEpoch":"([a-f0-9]{64})"/gu)].map(match => match[1])
      expect(hints.some(value => value !== before)).toBe(true)
    })
    const after = await epoch(),
      refreshed = await book()
    expect(after).not.toBe(before)
    await workspace.refresh()
    expect(workspace.checkpoint()?.discoveryEpoch).toBe(after)
    expect(createHash('sha256').update(discoveryEpochInput(refreshed.discoveryKey)).digest('hex')).toBe(after)
    expect(refreshed.generation).toBeGreaterThan(second.generation)
    expect((await b.client.request('GET', '/link/api/snapshot')).status).toBe(200)

    // Reordering configured relays advances relayEpoch on both snapshot and SSE refresh without rotating discoveryEpoch.
    const relayBefore = body<{ host: { native: { relayEpoch: string } } }>(await b.client.request('GET', '/link/api/snapshot')).host.native
      .relayEpoch
    expect(relayBefore).toMatch(/^[a-f0-9]{64}$/u)
    const desktop = await host.enroll({ listener: 'unix' })
    const orderRes = await desktop.request('native/relays/order', {
      method: 'PUT',
      body: { order: [secondRelay.relayId, firstRelay.relayId] },
    })
    expect(orderRes.status).toBe(200)
    await vi.waitFor(() => {
      const relayHints = [...frames.matchAll(/"relayEpoch":"([a-f0-9]{64})"/gu)].map(match => match[1])
      expect(relayHints.some(value => value !== relayBefore)).toBe(true)
    })
    await workspace.refresh()
    expect(workspace.checkpoint()?.relayEpoch).not.toBe(relayBefore)
    expect(workspace.checkpoint()?.discoveryEpoch).toBe(after)
  })

  it('requires the same native connection verification window for proximity and keeps unknown networks remote', async () => {
    const host = await startTestHost({ native: { host: '127.0.0.1', port: 0 } })
    cleanup.push(() => host.close())
    const phone = await pair(host),
      scopes = host.host.security.devices.get(phone.deviceId)!.scopes
    expect((await phone.client.request('POST', '/link/api/native/proximity', { gatewayHash: '0'.repeat(64) })).status).toBe(403)
    await verifyDevice(host, phone.client, phone.deviceId, phone.verification.privateKey)
    expect(body(await phone.client.request('POST', '/link/api/native/proximity', { gatewayHash: '0'.repeat(64) }))).toEqual({
      nearby: false,
    })
    expect(host.host.security.devices.get(phone.deviceId)!.scopes).toEqual(scopes)
    expect(
      (await phone.client.request('POST', '/link/api/native/proximity', { gatewayHash: '0'.repeat(64), source: '192.168.1.9' })).status,
    ).toBe(400)
  })
  it('reports a missing native TLS component and keeps a disabled entry closed without falling back to Node TLS', async () => {
    const host = await startTestHost()
    cleanup.push(() => host.close())
    const native = await startNativeHost({
      tlsBinary: join(host.dataDir, 'missing-native-component'),
      identity: await loadOrCreateHostIdentity(host.dataDir),
      devices: host.host.security.devices,
      enrollments: host.host.security.enrollments,
      relayAvailable: () => true,
      handler(_request, response) {
        response.end()
      },
    })
    cleanup.push(() => native.close())
    await expect(native.ensureTransport()).rejects.toMatchObject({ code: 'native-component-unavailable' })
    await expect(native.prepareBind({ host: '127.0.0.1', port: 0 })).rejects.toMatchObject({ code: 'native-component-unavailable' })
    expect(native.port).toBeUndefined()
    await expect(native.invite({}, { listener: 'host' })).rejects.toMatchObject({ code: 'native-no-lan' })
    const disabled = await native.prepareBind(undefined)
    disabled.commit()
    expect(native.port).toBeUndefined()
  })
  it('replays real missed task projections across a new authenticated path without letting a list checkpoint skip body events', async () => {
    let notify: (id?: string) => void = () => {}
    let exists = true
    let currentTime = Date.now()
    const detail: TaskDetail = {
      summary: { harnessId: 'standard', id: 'replay-fixture', title: 'Replay fixture', status: 'idle', updatedAt: '2026-10-25' },
      messages: [],
      approvals: [],
      liveText: '',
      cursor: 0,
    }
    const bridge: Bridge = {
      async start() {},
      async close() {},
      async listTasks() {
        return exists ? [detail.summary] : []
      },
      async detail() {
        return structuredClone(detail)
      },
      async createTask() {
        throw new Error('Unused')
      },
      async prompt() {},
      async cancel() {},
      approvals() {
        return []
      },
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
    const published = vi.spyOn(NativeReplay.prototype, 'publish')
    const host = await startTestHost({
      native: { host: '127.0.0.1', port: 0 },
      now: () => currentTime,
      harnessId: 'replay',
      plugins: [
        {
          id: 'replay-fixture',
          name: 'Replay fixture',
          version: '1',
          description: 'Local deterministic fixture',
          activate(ctx) {
            ctx.registerHarness({ id: 'replay', name: 'Replay', version: '1', create: () => bridge })
          },
        },
      ],
    })
    cleanup.push(() => host.close())
    const registered = await pair(host),
      workspace = new NativeWorkspace({ ...registered.clientOptions, hostId: host.host.hostId, deviceId: registered.deviceId })
    cleanup.push(() => workspace.close())
    const paths = [{ id: 'replay-lan', kind: 'direct' as const, address: '127.0.0.1', port: host.host.nativePort! }]
    await workspace.migrate(paths)
    await workspace.verify(async statement =>
      sign('sha256', Buffer.from(statement), { key: registered.verification.privateKey, dsaEncoding: 'ieee-p1363' }),
    )
    const initial = workspace.events(detail.summary.id)
    expect((await initial.next()).value).toMatchObject({ type: 'refresh', value: { resumeRequired: true } })
    const reading = initial.next().catch(() => ({ done: true }))
    await workspace.refresh()
    workspace.networkChanged()
    await workspace.migrate(paths)
    await reading
    await initial.return(undefined)
    detail.liveText = 'missed while no stream was open'
    detail.cursor++
    notify(detail.summary.id)
    await vi.waitFor(() =>
      expect(published.mock.calls.some(([event]) => event.type === 'task-state' && event.detail.liveText === detail.liveText)).toBe(true),
    )
    await workspace.refresh()
    const resumed = workspace.events(detail.summary.id)
    let found = false
    for (let count = 0; count < 4; count++) {
      const next = await resumed.next()
      expect(next.done).toBe(false)
      expect(next.value).not.toMatchObject({ value: { resumeRequired: true } })
      if (next.value?.type === 'task-state') {
        expect(next.value).toMatchObject({ value: { detail: { liveText: detail.liveText, cursor: 1 } } })
        found = true
        break
      }
    }
    expect(found).toBe(true)
    await resumed.return(undefined)
    exists = false
    notify()
    const removed = workspace.events(detail.summary.id)
    await expect(removed.next()).rejects.toThrow('event stream ended')
    exists = true
    currentTime += 10 * 60_000 + 1
    const expired = workspace.events(detail.summary.id)
    await expect(expired.next()).rejects.toThrow('event stream ended')
  })
  it('never names a private session to a phone without the full data scope, live or in a replay after reconnecting', async () => {
    let notify: (id?: string) => void = () => {}
    const open: TaskDetail = {
      summary: { harnessId: 'standard', id: 'open-fixture', title: 'Open', status: 'idle', updatedAt: '2026-10-25' },
      messages: [],
      approvals: [],
      liveText: '',
      cursor: 0,
    }
    const hidden: TaskDetail = {
      summary: {
        harnessId: 'standard',
        id: 'private-fixture-id',
        title: 'Private',
        status: 'idle',
        updatedAt: '2026-10-25',
        agentPrivate: true,
      },
      messages: [],
      approvals: [],
      liveText: '',
      cursor: 0,
    }
    const details = [open, hidden]
    const bridge: Bridge = {
      async start() {},
      async close() {},
      async listTasks() {
        return details.map(detail => detail.summary)
      },
      async detail(id) {
        return structuredClone(details.find(detail => detail.summary.id === id)!)
      },
      async createTask() {
        throw new Error('Unused')
      },
      async prompt() {},
      async cancel() {},
      approvals() {
        return []
      },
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
    const published = vi.spyOn(NativeReplay.prototype, 'publish')
    const host = await startTestHost({
      native: { host: '127.0.0.1', port: 0 },
      harnessId: 'replay',
      plugins: [
        {
          id: 'private-replay-fixture',
          name: 'Private replay fixture',
          version: '1',
          description: 'Local deterministic fixture',
          activate(ctx) {
            ctx.registerHarness({ id: 'replay', name: 'Replay', version: '1', create: () => bridge })
          },
        },
      ],
    })
    cleanup.push(() => host.close())
    const owner = await desktopOf(host)
    const registered = await pair(host, owner)
    expect((await owner.request(`devices/${registered.deviceId}`, { method: 'PATCH', body: { dataScope: 'work' } })).status).toBe(200)
    const workspace = new NativeWorkspace({ ...registered.clientOptions, hostId: host.host.hostId, deviceId: registered.deviceId })
    cleanup.push(() => workspace.close())
    const paths = [{ id: 'private-lan', kind: 'direct' as const, address: '127.0.0.1', port: host.host.nativePort! }]
    await workspace.migrate(paths)
    await workspace.verify(async statement =>
      sign('sha256', Buffer.from(statement), { key: registered.verification.privateKey, dsaEncoding: 'ieee-p1363' }),
    )
    const heard: string[] = []
    const until = async (
      events: AsyncGenerator<{ type: string; value: Record<string, unknown> }>,
      done: (value: Record<string, unknown>) => boolean,
    ) => {
      for (let count = 0; count < 8; count++) {
        const next = await events.next()
        expect(next.done).toBe(false)
        heard.push(JSON.stringify(next.value))
        if (done(next.value!.value)) return
      }
      throw new Error('the awaited event never came')
    }
    // Live: the private session's change sends nothing; the next thing heard is the open session's own change.
    const live = workspace.events(open.summary.id)
    await until(live, () => true)
    const first = heard.length
    hidden.summary = { ...hidden.summary, title: 'Private, changed', status: 'running' }
    notify(hidden.summary.id)
    await vi.waitFor(() => expect(published.mock.calls.filter(([event]) => event.type === 'tasks-invalidated').length).toBe(1))
    open.liveText = 'after the private change'
    open.cursor++
    notify(open.summary.id)
    await until(live, value => value.type === 'task-state')
    expect(heard.slice(first).some(event => event.includes('"type":"tasks-invalidated"'))).toBe(false)
    await live.return(undefined)
    // Replay: changes made while no stream was open come back from the log after reconnecting.
    hidden.summary = { ...hidden.summary, status: 'idle' }
    notify(hidden.summary.id)
    await vi.waitFor(() => expect(published.mock.calls.filter(([event]) => event.type === 'tasks-invalidated').length).toBe(2))
    open.liveText = 'after the second private change'
    open.cursor++
    notify(open.summary.id)
    await vi.waitFor(() =>
      expect(published.mock.calls.some(([event]) => event.type === 'task-state' && event.detail.liveText === open.liveText)).toBe(true),
    )
    await workspace.refresh()
    const resumed = workspace.events(open.summary.id)
    const before = heard.length
    await until(resumed, value => value.type === 'task-state')
    await resumed.return(undefined)
    expect(heard.slice(before).some(event => event.includes('"type":"tasks-invalidated"'))).toBe(false)
    expect(heard.some(event => event.includes('resumeRequired'))).toBe(true)
    expect(heard.slice(before).some(event => event.includes('resumeRequired'))).toBe(false)
    expect(heard.join('\n')).not.toContain(hidden.summary.id)
    // The phone's snapshot never lists it either.
    expect(JSON.stringify(body(await registered.client.request('GET', '/link/api/snapshot')))).not.toContain(hidden.summary.id)
  })
  it('delivers only a Root-authenticated revocation and supports idempotent acknowledgement within its retention', async () => {
    const host = await startTestHost({ native: { host: '127.0.0.1', port: 0 } })
    cleanup.push(() => host.close())
    const registered = await pair(host)
    await host.host.security.devices.revoke(registered.deviceId, 'manual', { listener: 'host' })
    await vi.waitFor(() => expect(registered.client.isClosed()).toBe(true))
    const socket = connect(host.host.nativePort!, '127.0.0.1')
    socket.on('error', () => {})
    const client = await openNativeHttp(socket, { path: 'direct' }, registered.clientOptions)
    cleanup.push(() => client.close())
    expect((await client.request('GET', '/link/api/snapshot')).status).toBe(401)
    expect((await client.request('POST', '/link/api/native/verification/challenge', { appOpenId: 'revoked-opening-fixture' })).status).toBe(
      401,
    )
    const response = body<{ revocation: unknown }>(await client.request('GET', '/link/api/native/revocation')),
      item = verifyNativeRevocation(response.revocation, {
        ...registered.clientOptions,
        hostId: host.host.hostId,
        deviceId: registered.deviceId,
      })
    expect(item.deviceId).toBe(registered.deviceId)
    expect(() =>
      verifyNativeRevocation(
        { ...item, revokedAt: item.revokedAt + 1 },
        { ...registered.clientOptions, hostId: host.host.hostId, deviceId: registered.deviceId },
      ),
    ).toThrow()
    expect(
      (await client.request('POST', '/link/api/native/revocation/ack', { requestId: randomUUID(), tombstoneHash: '0'.repeat(64) })).status,
    ).toBe(401)
    expect(host.host.security.devices.nativeRevocations()[0]!.acknowledged).toBe(false)
    const ack = {
      requestId: randomUUID(),
      tombstoneHash: createHash('sha256')
        .update(nativeRevocationInput(item.hostId, item.deviceId, item.revokedAt))
        .digest('hex'),
    }
    expect(body(await client.request('POST', '/link/api/native/revocation/ack', ack))).toEqual({ acknowledged: true })
    expect(body(await client.request('POST', '/link/api/native/revocation/ack', ack))).toEqual({ acknowledged: true })
    expect(host.host.security.devices.nativeRevocations()[0]!.acknowledged).toBe(true)
    expect(host.host.security.devices.nativeCandidates().some(device => device.id === registered.deviceId)).toBe(false)
    expect(host.host.security.devices.nativeTransportCandidates().some(device => device.id === registered.deviceId)).toBe(true)
    const disk = JSON.parse(await readFile(join(host.dataDir, 'auth/devices.json'), 'utf8')) as {
      devices: Array<{ id: string; native?: { revocationAcknowledgedAt?: number } }>
    }
    expect(disk.devices.find(device => device.id === registered.deviceId)?.native?.revocationAcknowledgedAt).toBeTypeOf('number')
  })
  it('stops a native workspace only after a fixed Root revocation and retains tombstone recovery beyond relay grace', async () => {
    let now = Date.now()
    const host = await startTestHost({ native: { host: '127.0.0.1', port: 0 }, now: () => now })
    cleanup.push(() => host.close())
    const registered = await pair(host),
      workspace = new NativeWorkspace({ ...registered.clientOptions, hostId: host.host.hostId, deviceId: registered.deviceId })
    cleanup.push(() => workspace.close())
    const paths = [{ id: 'lan', kind: 'direct' as const, address: '127.0.0.1', port: host.host.nativePort! }]
    await workspace.migrate(paths)
    await host.host.security.devices.revoke(registered.deviceId, 'manual', { listener: 'host' })
    expect(host.host.security.devices.nativeTransportCandidates().some(device => device.id === registered.deviceId)).toBe(true)
    await workspace.migrate(paths)
    expect(workspace.revoked()?.deviceId).toBe(registered.deviceId)
    expect(workspace.checkpoint()).toBeUndefined()
    await expect(workspace.migrate(paths)).rejects.toThrow('revoked')
    const another = await pair(host)
    await host.host.security.devices.revoke(another.deviceId, 'manual', { listener: 'host' })
    now += 7 * 86400_000
    expect(host.host.security.devices.nativeTransportCandidates().some(device => device.id === another.deviceId)).toBe(true)
    expect(host.host.security.devices.nativeRevocations().find(device => device.id === another.deviceId)?.acknowledged).toBe(false)
  })
  it('keeps only the Root tombstone available through direct transport after seven days and an earlier acknowledgement', async () => {
    let now = Date.now()
    const host = await startTestHost({ native: { host: '127.0.0.1', port: 0 }, now: () => now })
    cleanup.push(() => host.close())
    const phone = await pair(host)
    await host.host.security.devices.revoke(phone.deviceId, 'manual', { listener: 'host' })
    now += 8 * 86400_000
    const open = async () => {
      const raw = connect(host.host.nativePort!, '127.0.0.1')
      raw.on('error', () => {})
      const client = await openNativeHttp(raw, { path: 'direct' }, phone.clientOptions)
      cleanup.push(() => client.close())
      return client
    }
    const client = await open()
    expect((await client.request('GET', '/link/api/snapshot')).status).toBe(401)
    const value = body<{ revocation: unknown }>(await client.request('GET', '/link/api/native/revocation'))
    const revocation = verifyNativeRevocation(value.revocation, {
      ...phone.clientOptions,
      hostId: host.host.hostId,
      deviceId: phone.deviceId,
    })
    const tombstoneHash = createHash('sha256')
      .update(nativeRevocationInput(revocation.hostId, revocation.deviceId, revocation.revokedAt))
      .digest('hex')
    expect((await client.request('POST', '/link/api/native/revocation/ack', { requestId: randomUUID(), tombstoneHash })).status).toBe(200)
    client.close()
    const again = await open()
    expect((await again.request('GET', '/link/api/native/revocation')).status).toBe(200)
    expect((await again.request('GET', '/link/api/snapshot')).status).toBe(401)
    expect(host.host.security.devices.nativeCandidates().some(item => item.id === phone.deviceId)).toBe(false)
    expect(host.host.security.devices.nativeTransportCandidates().some(item => item.id === phone.deviceId)).toBe(true)
    again.close()
    now += 83 * 86400_000
    expect(host.host.security.devices.nativeTransportCandidates().some(item => item.id === phone.deviceId)).toBe(false)
    await expect(open()).rejects.toThrow()
  })
  it('bounds tombstone transports separately and closes them on an absolute deadline even while they stay active', async () => {
    const host = await startTestHost({ native: { host: '127.0.0.1', port: 0 } })
    cleanup.push(() => host.close())
    const a = await pair(host),
      b = await pair(host),
      c = await pair(host),
      active = await pair(host)
    for (const phone of [a, b, c]) await host.host.security.devices.revoke(phone.deviceId, 'manual', { listener: 'host' })
    const open = async (phone: typeof a) => {
      const raw = connect(host.host.nativePort!, '127.0.0.1')
      raw.on('error', () => {})
      const client = await openNativeHttp(raw, { path: 'direct' }, phone.clientOptions)
      cleanup.push(() => client.close())
      return client
    }
    const first = await open(a),
      second = await open(b)
    await expect(open(c)).rejects.toThrow()
    const normal = await open(active)
    expect((await normal.request('GET', '/link/api/snapshot')).status).toBe(200)
    let completed = 0
    const heartbeat = setInterval(() => {
      void first
        .request('GET', '/link/api/native/revocation')
        .then(() => completed++)
        .catch(() => {})
    }, 250)
    cleanup.push(async () => {
      clearInterval(heartbeat)
    })
    await vi.waitFor(
      () => {
        expect(first.isClosed()).toBe(true)
        expect(second.isClosed()).toBe(true)
      },
      { timeout: 6500 },
    )
    clearInterval(heartbeat)
    expect(completed).toBeGreaterThan(1)
    const recovered = await open(c)
    expect((await recovered.request('GET', '/link/api/native/revocation')).status).toBe(200)
    expect((await normal.request('GET', '/link/api/snapshot')).status).toBe(200)
  })
  it('keeps the old listener until commit and closes a staged replacement during shutdown', async () => {
    const host = await startTestHost({ native: { host: '127.0.0.1', port: 0 } })
    cleanup.push(() => host.close())
    const registered = await pair(host)
    const native = await startNativeHost({
      tlsBinary: resolve('dist/native/latch-native-tls'),
      identity: await loadOrCreateHostIdentity(host.dataDir),
      devices: host.host.security.devices,
      enrollments: host.host.security.enrollments,
      bind: { host: '127.0.0.1', port: 0 },
      handler(_request, response) {
        response.writeHead(200, { 'content-type': 'application/json' })
        response.end('{}')
      },
    })
    cleanup.push(() => native.close())
    const actual = native.direct!
    ;(await native.prepareBind(actual)).commit()
    expect(native.direct).toEqual(actual)
    const socket = connect(native.port!, '127.0.0.1')
    socket.on('error', () => {})
    const client = await openNativeHttp(socket, { path: 'direct' }, registered.clientOptions)
    cleanup.push(async () => {
      client.close()
    })
    const discarded = await native.prepareBind(undefined)
    await discarded.cancel()
    expect((await client.request('GET', '/link/api/snapshot')).status).toBe(200)
    const disabled = await native.prepareBind(undefined)
    disabled.commit()
    await vi.waitFor(() => expect(client.isClosed()).toBe(true))
    expect(native.port).toBeUndefined()
    const staged = await native.prepareBind({ host: '127.0.0.1', port: 0 })
    await native.close()
    expect(() => staged.commit()).toThrow('Host 正在停止')
    await staged.cancel()
  })
  describe('transport windows and the bulk deadline', () => {
    const settled = async (client: NativeHttpClient) => {
      expect((await client.request('GET', '/link/api/ping')).status).toBe(200)
      const session = (client as unknown as { session: ClientHttp2Session }).session
      return { stream: session.remoteSettings.initialWindowSize, connection: session.state.remoteWindowSize }
    }
    async function fixture(handler: (path: string, response: import('node:http').ServerResponse, opening: NativeOpening) => void) {
      const host = await startTestHost({ native: { host: '127.0.0.1', port: 0 } })
      cleanup.push(() => host.close())
      const registered = await pair(host)
      const native = await startNativeHost({
        tlsBinary: resolve('dist/native/latch-native-tls'),
        identity: await loadOrCreateHostIdentity(host.dataDir),
        devices: host.host.security.devices,
        enrollments: host.host.security.enrollments,
        bind: { host: '127.0.0.1', port: 0 },
        handler(request, response, opening) {
          handler(request.url ?? '', response, opening)
        },
      })
      cleanup.push(() => native.close())
      const binding = { path: 'relay' as const, relayId: new Uint8Array(16).fill(3), routeId: new Uint8Array(16).fill(4) }
      const relay = createServer(socket => {
        socket.on('error', () => {})
        void native.acceptRelay(socket, binding).catch(() => {})
      })
      relay.listen(0, '127.0.0.1')
      await new Promise(done => relay.once('listening', done))
      cleanup.push(() => new Promise<void>(done => relay.close(() => done())))
      const open = async (path: 'direct' | 'relay') => {
        const raw = connect(path === 'direct' ? native.port! : (relay.address() as AddressInfo).port, '127.0.0.1')
        raw.on('error', () => {})
        const client = new NativeHttpClient(await connectNative(raw, path === 'direct' ? { path } : binding, registered.clientOptions))
        cleanup.push(() => client.close())
        return client
      }
      return { open }
    }
    const answer = (response: import('node:http').ServerResponse) => {
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end('{}')
    }
    it('gives a direct phone 256 KiB stream and 1 MiB connection upload windows, and keeps a relay control connection small and clocked', async () => {
      let relayOpening: NativeOpening | undefined
      const { open } = await fixture((_path, response, opening) => {
        if (opening.listener.listener === 'native-relay') relayOpening = opening
        answer(response)
      })
      expect(await settled(await open('direct'))).toEqual({ stream: 262_144, connection: 1_048_576 })
      const control = await open('relay')
      expect(await settled(control)).toEqual({ stream: 32_768, connection: 65_535 })
      // Past the bulk delay, an idle control connection still sends its dummy cells on the clock.
      const padding = relayOpening!.padding as PaddedStream
      await new Promise(done => setTimeout(done, 3600))
      const before = padding.traffic().cells
      await new Promise(done => setTimeout(done, 800))
      expect(padding.traffic().cells - before).toBeGreaterThanOrEqual(2)
      expect(padding.traffic().bulkBytes).toBe(0)
    }, 30_000)
    it('opens bulk windows only on an activated relay connection and closes it after its progress stops, never later than its lifetime', async () => {
      const stalled = NATIVE_BULK.stalledMs
      Object.assign(NATIVE_BULK as { stalledMs: number }, { stalledMs: 1500 })
      cleanup.push(() => {
        Object.assign(NATIVE_BULK as { stalledMs: number }, { stalledMs: stalled })
      })
      let lifetime = 60_000,
        trickle = 0
      const { open } = await fixture((path, response, opening) => {
        if (path === '/link/api/bulk') opening.activateBulk!(lifetime)
        if (path !== '/link/api/trickle') {
          answer(response)
          return
        }
        response.writeHead(200, { 'content-type': 'application/octet-stream' })
        const timer = setInterval(() => {
          if (--trickle < 0) clearInterval(timer)
          else response.write(Buffer.alloc(512, 1))
        }, 300)
        response.once('close', () => clearInterval(timer))
      })
      const bulk = await open('relay')
      expect((await bulk.request('POST', '/link/api/bulk')).status).toBe(200)
      expect(await settled(bulk)).toEqual({ stream: NATIVE_BULK.streamWindow, connection: NATIVE_BULK.connectionWindow })
      trickle = 10
      const started = performance.now()
      void bulk.request('GET', '/link/api/trickle').catch(() => {})
      await vi.waitFor(() => expect(bulk.isClosed()).toBe(true), { timeout: 10_000, interval: 50 })
      const lasted = performance.now() - started
      // Three seconds of progress kept it open; it closed within the stall limit after the last byte.
      expect(lasted).toBeGreaterThan(3000)
      expect(lasted).toBeLessThan(3000 + 1500 + 1500)
      lifetime = 700
      const short = await open('relay')
      expect((await short.request('POST', '/link/api/bulk')).status).toBe(200)
      trickle = 100
      const begun = performance.now()
      void short.request('GET', '/link/api/trickle').catch(() => {})
      await vi.waitFor(() => expect(short.isClosed()).toBe(true), { timeout: 5000, interval: 50 })
      expect(performance.now() - begun).toBeLessThan(1500)
    }, 30_000)
  })
  describe('the bulk upload role', () => {
    const MiB = 1_048_576
    async function fixture() {
      let now = Date.now()
      const host = await startTestHost({ native: { host: '127.0.0.1', port: 0 }, now: () => now })
      cleanup.push(() => host.close())
      const native = nativeHosts.at(-1)!
      const desktop = await desktopOf(host)
      await desktop.confirmedJson('agents', {
        body: { id: 'acp', name: 'ACP', command: process.execPath, args: [FAKE_ACP_AGENT] },
      })
      expect((await desktop.confirmed('agents/acp/probe', { body: { requestId: randomUUID() } })).status).toBe(200)
      const registered = await pair(host)
      const receipt = await verifyDevice(host, registered.client, registered.deviceId, registered.verification.privateKey)
      const binding = { path: 'relay' as const, relayId: new Uint8Array(16).fill(5), routeId: new Uint8Array(16).fill(6) }
      const relay = createServer(socket => {
        socket.on('error', () => {})
        void native.acceptRelay(socket, binding as never).catch(() => {})
      })
      relay.listen(0, '127.0.0.1')
      await new Promise(done => relay.once('listening', done))
      cleanup.push(() => new Promise<void>(done => relay.close(() => done())))
      /** A fresh relay connection that resumed the phone's window and has carried nothing else. */
      const companion = async () => {
        const raw = connect((relay.address() as AddressInfo).port, '127.0.0.1')
        raw.on('error', () => {})
        const client = new NativeHttpClient(await connectNative(raw, binding, registered.clientOptions))
        cleanup.push(() => client.close())
        const resumed = await client.request('POST', '/link/api/native/verification/resume', {
          appOpenId: receipt.appOpenId,
          windowToken: receipt.windowToken,
        })
        expect(resumed.status).toBe(200)
        return client
      }
      // One megabyte and ten bytes: the Node client sends on the phone's clock, so the part it carries is the short one.
      const content = Buffer.concat([Buffer.alloc(MiB, 'a'), Buffer.alloc(10, 'b')])
      const start = async (client: NativeHttpClient | TestDevice, requestId = randomUUID()) => {
        const input = {
          requestId,
          name: 'notes.txt',
          kind: 'text',
          size: content.length,
          sha256: createHash('sha256').update(content).digest('hex'),
          selection: { harnessId: 'acp' },
        }
        const answer =
          client instanceof NativeHttpClient
            ? await client.request('POST', '/link/api/attachments/uploads', input)
            : { status: 0, body: await client.json('attachments/uploads', { body: input }) }
        if (answer.status) expect(answer.status).toBe(201)
        return (answer.body as { upload: { id: string; requestId: string } }).upload
      }
      /** A raw part PUT: the convenience client sends JSON only. */
      const put = (client: NativeHttpClient, id: string, index: number, bytes: Buffer) =>
        new Promise<{ status: number; body: Record<string, unknown> }>((done, reject) => {
          const session = Reflect.get(client, 'session') as ClientHttp2Session
          const stream = session.request({
            ':method': 'PUT',
            ':path': `/link/api/attachments/uploads/${id}/parts/${index}`,
            'content-type': 'application/octet-stream',
            'content-length': String(bytes.length),
          })
          let status = 0
          const chunks: Buffer[] = []
          stream.once('response', headers => (status = Number(headers[':status'])))
          stream.on('data', (chunk: Buffer) => chunks.push(chunk))
          stream.once('error', reject)
          stream.once('close', () =>
            status ? done({ status, body: JSON.parse(Buffer.concat(chunks).toString() || '{}') as never }) : reject(new Error('closed')),
          )
          stream.end(bytes)
        })
      return {
        host,
        registered,
        companion,
        start,
        put,
        content,
        advance: (ms: number) => {
          now += ms
        },
      }
    }
    it('narrows a fresh relay connection to one upload of this device, answers its parts in any order within the window and closes on anything else', async () => {
      const { host, registered, companion, start, put, content } = await fixture()
      const upload = await start(registered.client)
      const activate = (client: NativeHttpClient, uploadId = upload.id, requestId = upload.requestId) =>
        client.request('POST', '/link/api/native/bulk-upload', { uploadId, requestId })
      // Another device's upload is not this phone's to carry.
      const other = await start(await host.enroll({ scopes: ['view', 'run'] }))
      const foreign = await companion()
      await expect(activate(foreign, other.id, other.requestId)).rejects.toThrow()
      await vi.waitFor(() => expect(foreign.isClosed()).toBe(true))
      // Nor another request's, nor on a connection that already carried business.
      const mismatched = await companion()
      await expect(activate(mismatched, upload.id, randomUUID())).rejects.toThrow()
      const used = await companion()
      expect((await used.request('GET', '/link/api/snapshot')).status).toBe(200)
      await expect(activate(used)).rejects.toThrow()
      await vi.waitFor(() => expect(used.isClosed()).toBe(true))
      const bulk = await companion()
      const activated = await activate(bulk)
      expect(activated.status).toBe(200)
      expect(Object.keys(activated.body as object)).toEqual(['expiresAt'])
      // One bulk slot per device, whichever direction: a second companion is refused while this one lives.
      const busy = await companion()
      await expect(activate(busy)).rejects.toThrow()
      // The short last part first, out of order; then the progress of this upload. A refusal is answered, not closed.
      const last = await put(bulk, upload.id, 1, content.subarray(MiB))
      expect(last).toMatchObject({ status: 200, body: { upload: { next: 0, bitmap: '01' } } })
      expect(await put(bulk, upload.id, 1, Buffer.alloc(10, 'c'))).toMatchObject({ status: 409, body: { error: 'upload-part-conflict' } })
      expect(
        body<{ upload: { bitmap: string } }>(await bulk.request('GET', `/link/api/attachments/uploads/${upload.id}`)).upload.bitmap,
      ).toBe('01')
      expect(bulk.isClosed()).toBe(false)
      // The first part on the control connection, then the completion there too.
      expect((await put(registered.client, upload.id, 0, content.subarray(0, MiB))).status).toBe(200)
      expect((await registered.client.request('POST', `/link/api/attachments/uploads/${upload.id}/complete`, {})).status).toBe(201)
      // Anything but its parts and progress closes the companion: completion, another route.
      await expect(bulk.request('POST', `/link/api/attachments/uploads/${upload.id}/complete`, {})).rejects.toThrow()
      await vi.waitFor(() => expect(bulk.isClosed()).toBe(true))
      const second = await start(registered.client)
      const narrow = await companion()
      expect((await activate(narrow, second.id, second.requestId)).status).toBe(200)
      await expect(narrow.request('GET', '/link/api/snapshot')).rejects.toThrow()
      await vi.waitFor(() => expect(narrow.isClosed()).toBe(true))
    }, 60_000)
    it('ends a bulk upload connection after its part bytes stop and when its content window expires', async () => {
      const stalled = NATIVE_BULK.stalledMs
      Object.assign(NATIVE_BULK as { stalledMs: number }, { stalledMs: 1500 })
      cleanup.push(() => {
        Object.assign(NATIVE_BULK as { stalledMs: number }, { stalledMs: stalled })
      })
      const { registered, companion, start, advance } = await fixture()
      const upload = await start(registered.client)
      const activate = (client: NativeHttpClient) =>
        client.request('POST', '/link/api/native/bulk-upload', { uploadId: upload.id, requestId: upload.requestId })
      // Part bytes keep it open; once they stop, it closes within the stall limit.
      const slow = await companion()
      expect((await activate(slow)).status).toBe(200)
      const session = Reflect.get(slow, 'session') as ClientHttp2Session
      const stream = session.request({
        ':method': 'PUT',
        ':path': `/link/api/attachments/uploads/${upload.id}/parts/0`,
        'content-type': 'application/octet-stream',
      })
      stream.on('error', () => {})
      const started = performance.now()
      let sent = 0
      const timer = setInterval(() => {
        if (++sent > 10) clearInterval(timer)
        else stream.write(Buffer.alloc(512, 'a'))
      }, 300)
      cleanup.push(() => clearInterval(timer))
      await vi.waitFor(() => expect(slow.isClosed()).toBe(true), { timeout: 10_000, interval: 50 })
      expect(performance.now() - started).toBeGreaterThan(3000)
      expect(performance.now() - started).toBeLessThan(3000 + 1500 + 1500)
      // The content window ends the role: its next part closes the connection rather than being read.
      const late = await companion()
      expect((await activate(late)).status).toBe(200)
      advance(10 * 60_000 + 1)
      await expect(late.request('GET', `/link/api/attachments/uploads/${upload.id}`)).rejects.toThrow()
      await vi.waitFor(() => expect(late.isClosed()).toBe(true))
    }, 60_000)
  })
  describe('how each phone connection ended, for 诊断导出', () => {
    type Ending = {
      at: string
      path: string
      role: string
      reason: string
      openSeconds: number
      idleSeconds: number
      handshakeMs?: number
      code?: string
    }
    async function fixture() {
      let now = Date.now()
      const host = await startTestHost({ native: { host: '127.0.0.1', port: 0 }, now: () => now })
      cleanup.push(() => host.close())
      const native = nativeHosts.at(-1)!
      const registered = await pair(host)
      const binding = { path: 'relay' as const, relayId: new Uint8Array(16).fill(7), routeId: new Uint8Array(16).fill(8) }
      const relay = createServer(socket => {
        socket.on('error', () => {})
        void native.acceptRelay(socket, binding as never).catch(() => {})
      })
      relay.listen(0, '127.0.0.1')
      await new Promise(done => relay.once('listening', done))
      cleanup.push(() => new Promise<void>(done => relay.close(() => done())))
      const viaRelay = async () => {
        const raw = connect((relay.address() as AddressInfo).port, '127.0.0.1')
        raw.on('error', () => {})
        const client = new NativeHttpClient(await connectNative(raw, binding, registered.clientOptions))
        cleanup.push(() => client.close())
        return client
      }
      const exported = async () => {
        const response = await (await desktopOf(host)).request('diagnostics', { method: 'POST', body: {} })
        expect(response.status).toBe(200)
        const text = await response.text()
        const bundle = JSON.parse(text) as { connections: { native: { closed: Record<string, number>; recent: Ending[] } } }
        return { text, ...bundle.connections.native }
      }
      return {
        host,
        native,
        binding,
        registered,
        viaRelay,
        exported,
        advance: (ms: number) => {
          now += ms
        },
      }
    }
    it('names the expired window that ended a relay connection, apart from a phone that left by itself', async () => {
      const { host, registered, viaRelay, exported, advance } = await fixture()
      const phone = await viaRelay()
      await verifyDevice(host, phone, registered.deviceId, registered.verification.privateKey)
      expect((await phone.request('GET', '/link/api/snapshot')).status).toBe(200)
      // Nothing has ended but the pairing connection, which the phone closed once it was registered.
      await vi.waitFor(async () => expect((await exported()).closed).toEqual({ 'direct/pairing/peer-closed': 1 }), {
        timeout: 10_000,
        interval: 50,
      })
      advance(10 * 60_000 + 1)
      await phone.request('GET', '/link/api/snapshot').catch(() => {})
      await vi.waitFor(() => expect(phone.isClosed()).toBe(true), { timeout: 10_000, interval: 50 })
      registered.client.close()
      await vi.waitFor(
        async () =>
          expect((await exported()).closed).toEqual({
            'direct/pairing/peer-closed': 1,
            'direct/session/peer-closed': 1,
            'relay/session/window-expired': 1,
          }),
        { timeout: 10_000, interval: 50 },
      )
      const { recent, text } = await exported()
      expect(recent.map(ending => `${ending.path}/${ending.role}/${ending.reason}`)).toEqual([
        'direct/pairing/peer-closed',
        'relay/session/window-expired',
        'direct/session/peer-closed',
      ])
      // Enumerations and durations only: no device, address or request path.
      for (const ending of recent) {
        expect(Object.keys(ending).sort()).toEqual(['at', 'handshakeMs', 'idleSeconds', 'openSeconds', 'path', 'reason', 'role'])
        expect(ending.handshakeMs).toBeGreaterThan(0)
        expect(ending.openSeconds).toBeLessThan(60)
      }
      expect(text).not.toContain(registered.deviceId)
      expect(text).not.toContain('127.0.0.1')
    }, 30_000)
    it('tells a window that a newer App open replaced from one that expired, and names a revocation', async () => {
      const { host, registered, viaRelay, exported } = await fixture()
      const first = await viaRelay()
      await verifyDevice(host, first, registered.deviceId, registered.verification.privateKey)
      // The same phone opens the App again on a second connection: the first one's window is no longer current.
      const second = await viaRelay()
      await verifyDevice(host, second, registered.deviceId, registered.verification.privateKey)
      await first.request('GET', '/link/api/snapshot').catch(() => {})
      await vi.waitFor(() => expect(first.isClosed()).toBe(true), { timeout: 10_000, interval: 50 })
      await vi.waitFor(async () => expect((await exported()).closed).toMatchObject({ 'relay/session/window-replaced': 1 }), {
        timeout: 10_000,
        interval: 50,
      })
      expect((await host.raw('unix', `api/devices/${registered.deviceId}`, { method: 'DELETE' })).status).toBe(200)
      await vi.waitFor(() => expect(second.isClosed() && registered.client.isClosed()).toBe(true), { timeout: 10_000, interval: 50 })
      await vi.waitFor(
        async () =>
          expect((await exported()).closed).toEqual({
            'direct/pairing/peer-closed': 1,
            'direct/session/revoked': 1,
            'relay/session/revoked': 1,
            'relay/session/window-replaced': 1,
          }),
        { timeout: 10_000, interval: 50 },
      )
    }, 30_000)
    it('counts a socket that never finished its handshake without listing it', async () => {
      const { host, exported } = await fixture()
      const stranger = connect(host.host.nativePort!, '127.0.0.1')
      stranger.on('error', () => {})
      await new Promise(done => stranger.once('connect', done))
      stranger.end(Buffer.alloc(32, 1))
      await vi.waitFor(async () => expect((await exported()).closed).toMatchObject({ 'direct/unauthenticated/handshake-failed': 1 }), {
        timeout: 10_000,
        interval: 50,
      })
      expect((await exported()).recent.every(ending => ending.role !== 'unauthenticated')).toBe(true)
    }, 30_000)
    it('distinguishes RelayTunnel transport errors and relay close codes from a clean phone disconnect', async () => {
      const { host, native, binding, registered, exported } = await fixture()
      const openTunnelPair = async () => {
        let hostOuter!: import('node:net').Socket
        const pipe = createServer(socket => {
          socket.on('error', () => {})
          hostOuter = socket
          const hostPeer = new RelaySocket(socket, true)
          void native.acceptRelay(new RelayTunnel(hostPeer), binding as never).catch(() => {})
        })
        pipe.listen(0, '127.0.0.1')
        await new Promise(done => pipe.once('listening', done))
        cleanup.push(() => new Promise<void>(done => pipe.close(() => done())))
        const clientOuter = connect((pipe.address() as AddressInfo).port, '127.0.0.1')
        clientOuter.on('error', () => {})
        const clientPeer = new RelaySocket(clientOuter, false)
        const client = new NativeHttpClient(await connectNative(new RelayTunnel(clientPeer), binding, registered.clientOptions))
        cleanup.push(() => client.close())
        expect((await client.request('GET', '/link/api/snapshot')).status).toBe(200)
        return { client, clientPeer, hostOuter }
      }
      // 1. An underlying socket reset on the Host's relay leg must surface as transport-error with ECONNRESET, not peer-closed.
      const reset = await openTunnelPair()
      reset.hostOuter.destroy(Object.assign(new Error('reset by peer'), { code: 'ECONNRESET' }))
      await vi.waitFor(() => expect(reset.client.isClosed()).toBe(true), { timeout: 10_000, interval: 50 })
      // 2. An abnormal relay close code (4302) must surface as transport-error with RELAY_CLOSE_4302.
      const kicked = await openTunnelPair()
      kicked.clientPeer.close(4302)
      await vi.waitFor(() => expect(kicked.client.isClosed()).toBe(true), { timeout: 10_000, interval: 50 })
      // 3. A normal WebSocket close (1000) stays peer-closed without an error code.
      const clean = await openTunnelPair()
      clean.clientPeer.close(1000)
      await vi.waitFor(() => expect(clean.client.isClosed()).toBe(true), { timeout: 10_000, interval: 50 })
      await vi.waitFor(
        async () =>
          expect((await exported()).closed).toMatchObject({
            'relay/session/transport-error': 2,
            'relay/session/peer-closed': 1,
          }),
        { timeout: 10_000, interval: 50 },
      )
      const relayEndings = (await exported()).recent.filter(ending => ending.path === 'relay')
      expect(relayEndings.map(ending => [ending.reason, ending.code])).toEqual([
        ['transport-error', 'ECONNRESET'],
        ['transport-error', 'RELAY_CLOSE_4302'],
        ['peer-closed', undefined],
      ])
    }, 30_000)
    it('records bulk-failed when bulk activation is refused on a relay connection', async () => {
      const { viaRelay, exported } = await fixture()
      const bulk = await viaRelay()
      await bulk
        .request('POST', '/link/api/native/bulk', { handle: 'a'.repeat(22), etag: `"${'0'.repeat(32)}"`, requestId: randomUUID() })
        .catch(() => {})
      await vi.waitFor(() => expect(bulk.isClosed()).toBe(true), { timeout: 10_000, interval: 50 })
      await vi.waitFor(async () => expect((await exported()).closed).toMatchObject({ 'relay/session/bulk-failed': 1 }), {
        timeout: 10_000,
        interval: 50,
      })
      expect((await exported()).closed['relay/session/host-closed']).toBeUndefined()
    }, 30_000)
  })
  it('reclaims the oldest pending handshake and bounds the authenticated connection pool per device', async () => {
    const host = await startTestHost({ native: { host: '127.0.0.1', port: 0 } })
    cleanup.push(() => host.close())
    const registered = await pair(host)
    const pending: Array<ReturnType<typeof connect>> = []
    for (let index = 0; index < 3; index++) {
      const socket = connect(host.host.nativePort!, '127.0.0.1')
      socket.on('error', () => {})
      cleanup.push(() => {
        socket.destroy()
      })
      const reply = new Promise<void>((resolve, reject) => {
        socket.once('data', () => resolve())
        socket.once('error', reject)
      })
      socket.write(await knock(nodeCrypto, registered.clientOptions.knockKey, { path: 'direct' }, Date.now()))
      await reply
      pending.push(socket)
    }
    await vi.waitFor(() => expect(pending[0]!.destroyed).toBe(true))
    expect(pending[1]!.destroyed || pending[2]!.destroyed).toBe(false)
    for (const socket of pending) socket.destroy()
    const open = async () => {
      const raw = connect(host.host.nativePort!, '127.0.0.1')
      raw.on('error', () => {})
      return openNativeHttp(raw, { path: 'direct' }, registered.clientOptions)
    }
    const clients: NativeHttpClient[] = []
    for (let index = 0; index < 3; index++) {
      const client = await open()
      cleanup.push(() => client.close())
      clients.push(client)
    }
    await expect(open()).rejects.toThrow()
    expect((await registered.client.request('GET', '/link/api/snapshot')).status).toBe(200)
    clients[0]!.close()
    await vi.waitFor(() => expect(clients[0]!.isClosed()).toBe(true))
    const replacement = await open()
    cleanup.push(() => replacement.close())
    expect((await replacement.request('GET', '/link/api/snapshot')).status).toBe(200)
  })
  it('keeps at most two pairing QRs live even when local requests arrive before the first audit settles', async () => {
    const host = await startTestHost({ native: { host: '127.0.0.1', port: 0 } })
    cleanup.push(() => host.close())
    const desktop = await desktopOf(host)
    const responses = await Promise.all(Array.from({ length: 5 }, () => desktop.request('native/pairings', { method: 'POST', body: {} })))
    expect(responses.filter(item => item.status === 201)).toHaveLength(5)
    expect(host.host.security.enrollments.nativeInvitations()).toHaveLength(2)
  })
  it('automatically reconnects one workspace after its Host restarts without sending a session write', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'latch-native-reconnect-'))
    cleanup.push(() => rm(directory, { recursive: true, force: true }))
    const options = {
      native: { host: '127.0.0.1', port: 0 },
      dataDir: join(directory, 'data'),
      workspaceRoot: join(directory, 'workspace'),
    }
    const first = await startTestHost(options)
    cleanup.push(() => first.close())
    const registered = await pair(first)
    const workspace = new NativeWorkspace({ ...registered.clientOptions, hostId: first.host.hostId, deviceId: registered.deviceId })
    let port = first.host.nativePort!
    const candidates = () => [{ id: 'automatic-lan', kind: 'direct' as const, address: '127.0.0.1', port }]
    const request = vi.spyOn(NativeHttpClient.prototype, 'request')
    const states: string[] = []
    const owner = workspace.reconnect(candidates, { baseDelayMs: 100, maxDelayMs: 200, onState: state => states.push(state) })
    cleanup.push(async () => {
      workspace.close()
      await owner.done
    })
    expect(workspace.reconnect(candidates)).toBe(owner)
    await vi.waitFor(() => expect(workspace.checkpoint()?.value).toMatchObject({ device: { id: registered.deviceId } }))
    const previous = workspace.checkpoint()!.instanceId
    await first.close()
    await vi.waitFor(() => expect(states).toContain('waiting'))
    const second = await startTestHost(options)
    cleanup.push(() => second.close())
    port = second.host.nativePort!
    workspace.networkChanged()
    await vi.waitFor(() => expect(workspace.checkpoint()!.instanceId).not.toBe(previous))
    expect(workspace.bodyVerifiedUntil()).toBe(0)
    expect(
      request.mock.calls.every(
        ([method, path]) => method === 'GET' && ['/link/api/snapshot', '/link/api/native/revocation'].includes(path),
      ),
    ).toBe(true)
    workspace.close()
    await owner.done
    expect(states.at(-1)).toBe('stopped')
  })
  it('renews an expired presentation after restart while retaining the enrolled identity and inactive view-only policy', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'latch-native-renewal-'))
    cleanup.push(() => rm(directory, { recursive: true, force: true }))
    const options = {
      native: { host: '127.0.0.1', port: 0 },
      dataDir: join(directory, 'data'),
      workspaceRoot: join(directory, 'workspace'),
    }
    const first = await startTestHost(options)
    cleanup.push(() => first.close())
    const registered = await pair(first)
    const prior = await verifyDevice(first, registered.client, registered.deviceId, registered.verification.privateKey)
    registered.client.close()
    await first.close()
    const expired = renewDeviceCertificate(registered.clientOptions.key, Date.now() - 7_200_000)
    const file = join(first.dataDir, 'auth/devices.json')
    const saved = JSON.parse(await readFile(file, 'utf8')) as {
      devices: Array<{ id: string; native?: { certificate: string; lastVerifiedAt: number } }>
    }
    const enrolled = saved.devices.find(device => device.id === registered.deviceId)!.native!
    enrolled.certificate = expired.cert
    enrolled.lastVerifiedAt = Date.now() - 31 * 86_400_000
    await writeFile(file, JSON.stringify(saved), { mode: 0o600 })
    const second = await startTestHost(options)
    cleanup.push(() => second.close())
    const workspace = new NativeWorkspace({
      ...registered.clientOptions,
      certificate: expired.cert,
      hostId: second.host.hostId,
      deviceId: registered.deviceId,
    })
    cleanup.push(() => workspace.close())
    expect(await workspace.migrate([{ id: 'rejoined-lan', kind: 'direct', address: '127.0.0.1', port: second.host.nativePort! }])).toBe(
      'connected',
    )
    expect(workspace.checkpoint()?.value).toMatchObject({ device: { id: registered.deviceId, scopes: ['view'] } })
    expect(
      (
        await workspace.request('POST', '/link/api/native/verification/resume', {
          appOpenId: prior.appOpenId,
          windowToken: prior.windowToken,
        })
      ).status,
    ).toBe(403)
    expect(
      await workspace.verify(async statement =>
        sign('sha256', Buffer.from(statement), { key: registered.verification.privateKey, dsaEncoding: 'ieee-p1363' }),
      ),
    ).toBe('verified')
    const snapshot = body<{ device: { id: string; scopes: string[] } }>(await workspace.request('GET', '/link/api/snapshot'))
    expect(snapshot.device.id).toBe(registered.deviceId)
    expect(snapshot.device.scopes).toContain('run')
  })
  it('recovers a lost verification acknowledgement through the next authenticated path without signing again', async () => {
    let now = Date.now()
    const host = await startTestHost({ native: { host: '127.0.0.1', port: 0 }, now: () => now })
    cleanup.push(() => host.close())
    const registered = await pair(host)
    const workspace = new NativeWorkspace({ ...registered.clientOptions, hostId: host.host.hostId, deviceId: registered.deviceId })
    cleanup.push(() => workspace.close())
    const paths = [{ id: 'current-lan', kind: 'direct' as const, address: '127.0.0.1', port: host.host.nativePort! }]
    expect(await workspace.migrate(paths)).toBe('connected')
    expect(workspace.checkpoint()?.value).toMatchObject({ device: { id: registered.deviceId } })
    expect((await workspace.request('GET', '/link/api/tasks/missing')).status).toBe(403)
    const request = NativeHttpClient.prototype.request
    let loseVerification = true
    vi.spyOn(NativeHttpClient.prototype, 'request').mockImplementation(async function (this: NativeHttpClient, ...input) {
      const result = await request.apply(this, input)
      if (input[1] === '/link/api/native/verification' && loseVerification) {
        loseVerification = false
        this.close()
        throw new Error('Acknowledgement lost in the fixture')
      }
      return result
    })
    const signStatement = vi.fn(async (statement: string) =>
      sign('sha256', Buffer.from(statement), { key: registered.verification.privateKey, dsaEncoding: 'ieee-p1363' }),
    )
    const verification = workspace.verify(signStatement)
    expect(workspace.verify(signStatement)).toBe(verification)
    expect(await verification).toBe('unknown')
    expect(workspace.bodyVerifiedUntil()).toBe(0)
    workspace.networkChanged()
    expect(await workspace.migrate(paths)).toBe('connected')
    const deadline = workspace.bodyVerifiedUntil()
    expect(deadline).toBe(now + 10 * 60_000)
    expect((await workspace.request('GET', '/link/api/tasks/missing')).status).toBe(404)
    expect(await workspace.verify(signStatement)).toBe('verified')
    expect(signStatement).toHaveBeenCalledOnce()
    const events = workspace.events()
    expect((await events.next()).value).toMatchObject({ type: 'refresh' })
    workspace.networkChanged()
    expect(await workspace.migrate(paths)).toBe('connected')
    expect((await events.next()).done).toBe(true)
    expect(workspace.bodyVerifiedUntil()).toBe(deadline)
    now = deadline + 1
    workspace.networkChanged()
    expect(await workspace.migrate(paths)).toBe('connected')
    expect(workspace.bodyVerifiedUntil()).toBe(0)
    expect((await workspace.request('GET', '/link/api/tasks/missing')).status).toBe(403)
    expect(signStatement).toHaveBeenCalledOnce()
  })
  it('renews a workspace window before it ends and reads a renewal whose answer was lost from the next path', async () => {
    let now = Date.now()
    const host = await startTestHost({ native: { host: '127.0.0.1', port: 0 }, now: () => now })
    cleanup.push(() => host.close())
    const registered = await pair(host)
    const workspace = new NativeWorkspace({ ...registered.clientOptions, hostId: host.host.hostId, deviceId: registered.deviceId })
    cleanup.push(() => workspace.close())
    const paths = [{ id: 'current-lan', kind: 'direct' as const, address: '127.0.0.1', port: host.host.nativePort! }]
    expect(await workspace.migrate(paths)).toBe('connected')
    const signStatement = vi.fn(async (statement: string) =>
      sign('sha256', Buffer.from(statement), { key: registered.verification.privateKey, dsaEncoding: 'ieee-p1363' }),
    )
    // The phone's wall clock moves with the Host's: both bound a challenge to about a minute.
    vi.spyOn(Date, 'now').mockImplementation(() => now)
    expect(await workspace.renew(signStatement)).toBe('expired')
    expect(await workspace.verify(signStatement)).toBe('verified')
    const first = workspace.bodyVerifiedUntil()
    expect(first).toBe(now + 10 * 60_000)
    expect(await workspace.renew(signStatement)).toBe('early')
    expect(signStatement).toHaveBeenCalledOnce()
    now += 9 * 60_000
    const renewal = workspace.renew(signStatement)
    expect(workspace.renew(signStatement)).toBe(renewal)
    expect(await renewal).toBe('renewed')
    expect(signStatement).toHaveBeenCalledTimes(2)
    const second = workspace.bodyVerifiedUntil()
    expect(second).toBe(now + 10 * 60_000)
    // The same token resumes on a new path under the extended deadline.
    workspace.networkChanged()
    expect(await workspace.migrate(paths)).toBe('connected')
    expect(workspace.bodyVerifiedUntil()).toBe(second)
    expect((await workspace.request('GET', '/link/api/tasks/missing')).status).toBe(404)
    // The Host extends the window, the answer is lost with the connection, and the receipt keeps its older deadline.
    now += 9 * 60_000
    const request = NativeHttpClient.prototype.request
    let lose = true
    vi.spyOn(NativeHttpClient.prototype, 'request').mockImplementation(async function (this: NativeHttpClient, ...input) {
      const result = await request.apply(this, input)
      if (input[1] === '/link/api/native/verification/renew' && lose) {
        lose = false
        this.close()
        throw new Error('Acknowledgement lost in the fixture')
      }
      return result
    })
    expect(await workspace.renew(signStatement)).toBe('unknown')
    workspace.networkChanged()
    expect(await workspace.migrate(paths)).toBe('connected')
    expect(workspace.bodyVerifiedUntil()).toBe(now + 10 * 60_000)
    now += 5 * 60_000
    expect((await workspace.request('GET', '/link/api/tasks/missing')).status).toBe(404)
    expect(signStatement).toHaveBeenCalledTimes(3)
  })
  it('keeps the extended window across concurrent renewal and path migration, and clears a Host-rejected window before re-verifying', async () => {
    let now = Date.now()
    const host = await startTestHost({ native: { host: '127.0.0.1', port: 0 }, now: () => now })
    cleanup.push(() => host.close())
    const registered = await pair(host)
    const workspace = new NativeWorkspace({ ...registered.clientOptions, hostId: host.host.hostId, deviceId: registered.deviceId })
    cleanup.push(() => workspace.close())
    const paths = [{ id: 'current-lan', kind: 'direct' as const, address: '127.0.0.1', port: host.host.nativePort! }]
    expect(await workspace.migrate(paths)).toBe('connected')
    const signStatement = vi.fn(async (statement: string) =>
      sign('sha256', Buffer.from(statement), { key: registered.verification.privateKey, dsaEncoding: 'ieee-p1363' }),
    )
    vi.spyOn(Date, 'now').mockImplementation(() => now)
    expect(await workspace.verify(signStatement)).toBe('verified')
    now += 9 * 60_000
    // Pause migrate() right after /verification/resume returns the old deadline, let renew() complete on the old path,
    // then let migrate() finish installing the new path. The extended deadline must remain bound to the new path.
    const request = NativeHttpClient.prototype.request
    let resumeReached!: () => void
    const reached = new Promise<void>(resolve => {
      resumeReached = resolve
    })
    let releaseSnapshot!: () => void
    const gate = new Promise<void>(resolve => {
      releaseSnapshot = resolve
    })
    let heldSnapshot = false
    const spy = vi.spyOn(NativeHttpClient.prototype, 'request').mockImplementation(async function (this: NativeHttpClient, ...input) {
      if (input[1] === '/link/api/snapshot' && !heldSnapshot) {
        heldSnapshot = true
        resumeReached()
        await gate
      }
      return request.apply(this, input)
    })
    workspace.networkChanged()
    const migrating = workspace.migrate(paths)
    await reached
    expect(await workspace.renew(signStatement)).toBe('renewed')
    const renewedDeadline = now + 10 * 60_000
    releaseSnapshot()
    expect(await migrating).toBe('connected')
    spy.mockRestore()
    expect(workspace.bodyVerifiedUntil()).toBe(renewedDeadline)
    expect((await workspace.request('GET', '/link/api/tasks/missing')).status).toBe(404)
    // Another opening supersedes the window while its original deadline has not passed yet.
    const raw = connect(host.host.nativePort!, '127.0.0.1')
    raw.on('error', () => {})
    const other = await openNativeHttp(raw, { path: 'direct' }, registered.clientOptions)
    cleanup.push(() => other.close())
    expect((await other.request('POST', '/link/api/native/verification/challenge', { appOpenId: 'newer-app-opening-01' })).status).toBe(200)
    // renew() sees the explicit 403 and discards the stale window & proof so verify() actually re-verifies with the Host.
    expect(await workspace.renew(signStatement)).toBe('expired')
    expect(workspace.bodyVerifiedUntil()).toBe(0)
    expect(await workspace.verify(signStatement)).toBe('verified')
    expect(signStatement).toHaveBeenCalledTimes(3)
    expect((await workspace.request('GET', '/link/api/tasks/missing')).status).toBe(404)
  })
  it('keeps a write outcome unknown across path replacement and never resends it automatically', async () => {
    const host = await startTestHost({ native: { host: '127.0.0.1', port: 0 } })
    cleanup.push(() => host.close())
    const registered = await pair(host)
    const workspace = new NativeWorkspace({ ...registered.clientOptions, hostId: host.host.hostId, deviceId: registered.deviceId })
    cleanup.push(() => workspace.close())
    const path = { id: 'current-lan', kind: 'direct' as const, address: '127.0.0.1', port: host.host.nativePort! }
    expect(await workspace.migrate([path])).toBe('connected')
    const request = NativeHttpClient.prototype.request
    const observed: unknown[] = []
    let loseWrite = true
    vi.spyOn(NativeHttpClient.prototype, 'request').mockImplementation(async function (this: NativeHttpClient, ...input) {
      const result = await request.apply(this, input)
      if (input[1] === '/link/api/tasks/missing/cancel') {
        observed.push(input[2])
        if (loseWrite) {
          loseWrite = false
          this.close()
          throw new Error('Write result unknown')
        }
      }
      return result
    })
    const original = { requestId: 'native_cancel_recovery_001' }
    await expect(workspace.request('POST', '/link/api/tasks/missing/cancel', original)).rejects.toThrow('unknown')
    workspace.networkChanged()
    expect(await workspace.migrate([path])).toBe('connected')
    expect(observed).toEqual([original])
    expect((await workspace.request('POST', '/link/api/tasks/missing/cancel', original)).status).toBe(404)
    expect(observed).toEqual([original, original])
    const wrong = new NativeWorkspace({
      ...registered.clientOptions,
      rootSpki: createTransportCertificate().spki,
      hostId: host.host.hostId,
      deviceId: registered.deviceId,
    })
    cleanup.push(() => wrong.close())
    expect(await wrong.migrate([path])).toBe('unchanged')
    expect(wrong.checkpoint()).toBeUndefined()
  })
  it('discards an old connection snapshot that finishes after another authenticated path is installed', async () => {
    const host = await startTestHost({ native: { host: '127.0.0.1', port: 0 } })
    cleanup.push(() => host.close())
    const registered = await pair(host)
    const workspace = new NativeWorkspace({ ...registered.clientOptions, hostId: host.host.hostId, deviceId: registered.deviceId })
    cleanup.push(() => workspace.close())
    const path = { id: 'current-lan', kind: 'direct' as const, address: '127.0.0.1', port: host.host.nativePort! }
    expect(await workspace.migrate([path])).toBe('connected')
    const instanceId = workspace.checkpoint()!.instanceId
    let release!: () => void,
      observed = false,
      hold = true
    const gate = new Promise<void>(resolve => {
      release = resolve
    })
    const request = NativeHttpClient.prototype.request
    vi.spyOn(NativeHttpClient.prototype, 'request').mockImplementation(async function (this: NativeHttpClient, ...input) {
      const result = await request.apply(this, input)
      if (input[1] === '/link/api/snapshot' && hold) {
        hold = false
        observed = true
        await gate
        return { ...result, body: { ...(result.body as object), instanceId: 'obsolete-fixture-epoch' } }
      }
      return result
    })
    const old = workspace.refresh()
    await vi.waitFor(() => expect(observed).toBe(true))
    workspace.networkChanged()
    expect(await workspace.migrate([path])).toBe('connected')
    release()
    expect(await old).toBe(false)
    expect(workspace.checkpoint()?.instanceId).toBe(instanceId)
  })
  it('pairs through one confirmation on the Mac and only exposes session bodies after a signed verification', async () => {
    const host = await startTestHost({ native: { host: '127.0.0.1', port: 0 } })
    cleanup.push(() => host.close())
    expect((await host.raw('loopback-tcp', 'api/native/pairings', { method: 'POST', body: {} })).status).toBe(401)
    const registered = await pair(host)
    const snapshot = body<{ device: { listener: string }; approvals: unknown[] }>(
      await registered.client.request('GET', '/link/api/snapshot'),
    )
    expect(snapshot.device.listener).toBe('native-direct')
    expect(snapshot.approvals).toEqual([])
    expect((await registered.client.request('GET', '/link/api/tasks/not-a-session')).status).toBe(403)
    expect((await registered.client.request('GET', '/link/api/files/missing')).status).toBe(403)
    expect((await registered.client.request('GET', '/link/api/files/missing/meta')).status).toBe(403)
    expect((await registered.client.request('POST', '/link/api/tasks/missing/files/resolve', { paths: ['notes.md'] })).status).toBe(403)
    expect((await registered.client.request('POST', '/link/api/tasks/missing/files/search', { q: 'notes' })).status).toBe(403)
    expect((await registered.client.request('POST', '/link/api/credentials/challenge', {})).status).toBe(403)
    await verifyDevice(host, registered.client, registered.deviceId, registered.verification.privateKey)
    expect((await registered.client.request('GET', '/link/api/tasks/not-a-session')).status).toBe(404)
    expect((await registered.client.request('GET', '/link/api/files/missing')).status).toBe(400)
    expect((await registered.client.request('POST', '/link/api/tasks/missing/files/resolve', { paths: ['notes.md'] })).status).toBe(404)
    expect((await registered.client.request('GET', '/link/api/host-info')).status).toBe(404)
    expect(await readFile(join(host.dataDir, 'auth/devices.json'), 'utf8')).not.toContain(registered.invitation)
    const owner = await host.enroll({ listener: 'unix' })
    expect((await owner.request(`devices/${registered.deviceId}`, { method: 'DELETE' })).status).toBe(200)
    await expect(registered.client.request('GET', '/link/api/snapshot')).rejects.toThrow()
  })
  it('expires body access independently from TLS and keeps an inactive identity in view-only mode until fresh verification', async () => {
    let now = Date.now()
    const host = await startTestHost({ native: { host: '127.0.0.1', port: 0 }, now: () => now })
    cleanup.push(() => host.close())
    const registered = await pair(host)
    await verifyDevice(host, registered.client, registered.deviceId, registered.verification.privateKey)
    now += 10 * 60_000 + 1
    expect((await registered.client.request('GET', '/link/api/tasks/not-a-session')).status).toBe(403)
    now += 31 * 86_400_000
    const inactive = body<{ device: { scopes: string[] } }>(await registered.client.request('GET', '/link/api/snapshot'))
    expect(inactive.device.scopes).toEqual(['view'])
    await verifyDevice(host, registered.client, registered.deviceId, registered.verification.privateKey)
    const renewed = body<{ device: { scopes: string[] } }>(await registered.client.request('GET', '/link/api/snapshot'))
    expect(renewed.device.scopes).toContain('run')
  })
  it.each([
    { change: 'window expiry', error: 'native-verification-required' },
    { change: 'a data scope reduction', error: 'device-scope-changed' },
  ])('withholds a snapshot after $change during a private chat preview read', async ({ error }) => {
    let now = Date.now()
    const seed = seedLegacyAgents({ general: { instructions: '先说结论', skills: [] } })
    const host = await startTestHost({ demo: true, native: { host: '127.0.0.1', port: 0 }, now: () => now, seed })
    cleanup.push(() => host.close())
    const owner = await desktopOf(host)
    const { client, deviceId, verification } = await pair(host, owner)
    const { sessionId } = await owner.json<{ sessionId: string }>('tasks', {
      method: 'POST',
      body: { requestId: randomUUID(), customAgentId: 'general', prompt: '你好' },
    })
    await vi.waitFor(async () => expect((await owner.json<TaskDetail>(`tasks/${sessionId}`)).summary.status).toBe('idle'))
    const receipt = await verifyDevice(host, client, deviceId, verification.privateKey)
    const original = HarnessHub.prototype.transcriptMessage
    const read = vi.spyOn(HarnessHub.prototype, 'transcriptMessage').mockImplementationOnce(async function (this: HarnessHub, id, index) {
      if (error === 'native-verification-required') now = Date.parse(receipt.verifiedUntil) + 1
      else await host.host.security.devices.setScopes(deviceId, { dataScope: 'work' }, { listener: 'host' }, 'none')
      return original.call(this, id, index)
    })
    const refused = await client.request('GET', '/link/api/snapshot')
    expect(read).toHaveBeenCalledWith(sessionId, 'latest')
    expect(body(refused, 403)).toMatchObject({ error })
    expect(refused.body).not.toHaveProperty('agentChats')
    expect(refused.body).not.toHaveProperty('generalAgent')
    const locked = body<AppSnapshot>(await client.request('GET', '/link/api/snapshot'))
    expect(locked.agentChats).toBeUndefined()
    expect(locked.generalAgent).toBeUndefined()
  })
  it('keeps a locked snapshot readable and redacted when verification finishes during its listing', async () => {
    const seed = seedLegacyAgents({ general: { instructions: '先说结论', skills: [] } })
    const host = await startTestHost({ demo: true, native: { host: '127.0.0.1', port: 0 }, seed })
    cleanup.push(() => host.close())
    const { client, deviceId, verification } = await pair(host)
    // Enrollment can trigger a background task listing. Only the snapshot awaits the Host view alongside its listing.
    const available = host.presence.availability.bind(host.presence)
    let verifiedUntil: string | undefined
    vi.spyOn(host.presence, 'availability').mockImplementationOnce(async () => {
      verifiedUntil = (await verifyDevice(host, client, deviceId, verification.privateKey)).verifiedUntil
      return available()
    })
    const locked = body<AppSnapshot>(await client.request('GET', '/link/api/snapshot'))
    expect(verifiedUntil).toBeDefined()
    expect(locked.device.native?.bodyVerifiedUntil).toBeUndefined()
    expect(locked.generalAgent).toBeUndefined()
    expect(locked.agentChats).toBeUndefined()
    const unlocked = body<AppSnapshot>(await client.request('GET', '/link/api/snapshot'))
    expect(unlocked.device.native?.bodyVerifiedUntil).toBe(verifiedUntil)
    expect(unlocked.generalAgent?.id).toBe('general')
  })
  it('renews a reading window in place near its end, keeping its token, its app opening and other connections', async () => {
    let now = Date.now()
    const host = await startTestHost({ native: { host: '127.0.0.1', port: 0 }, now: () => now })
    cleanup.push(() => host.close())
    const registered = await pair(host)
    const { client, deviceId, verification } = registered
    const receipt = await verifyDevice(host, client, deviceId, verification.privateKey)
    const raw = connect(host.host.nativePort!, '127.0.0.1')
    raw.on('error', () => {})
    const second = await openNativeHttp(raw, { path: 'direct' }, registered.clientOptions)
    cleanup.push(() => second.close())
    const resume = (via: NativeHttpClient) =>
      via.request('POST', '/link/api/native/verification/resume', { appOpenId: receipt.appOpenId, windowToken: receipt.windowToken })
    expect(body<{ verifiedUntil: string }>(await resume(second)).verifiedUntil).toBe(receipt.verifiedUntil)
    const challenge = (via: NativeHttpClient, appOpenId = receipt.appOpenId) =>
      via.request('POST', '/link/api/native/verification/renew/challenge', { appOpenId })
    const signed = (value: { nonce: string; expiresAt: number }, key = verification.privateKey) =>
      sign('sha256', Buffer.from(nativeVerificationText(host.host.hostId, deviceId, value.nonce, value.expiresAt, receipt.appOpenId)), {
        key,
        dsaEncoding: 'ieee-p1363',
      }).toString('base64url')
    // A fresh window is not renewed: one signature and one audit entry per five minutes at most.
    expect(body<{ error: string }>(await challenge(client), 409).error).toBe('native-renewal-early')
    now += 9 * 60_000
    expect((await challenge(client, 'another-application-open')).status).toBe(403)
    // A forged signature consumes the challenge and extends nothing.
    const forged = body<{ nonce: string; expiresAt: number }>(await challenge(client))
    const stranger = generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).privateKey
    expect((await client.request('POST', '/link/api/native/verification/renew', { signature: signed(forged, stranger) })).status).toBe(403)
    expect((await client.request('POST', '/link/api/native/verification/renew', { signature: signed(forged) })).status).toBe(403)
    const issued = body<{ nonce: string; expiresAt: number; appOpenId: string; generation?: number }>(await challenge(client))
    expect(issued).toEqual({ nonce: expect.any(String), expiresAt: now + 60_000, appOpenId: receipt.appOpenId })
    // Unlike a verification challenge, this one leaves the window open on every connection that holds it.
    expect((await second.request('GET', '/link/api/tasks/missing')).status).toBe(404)
    const signature = signed(issued)
    // A renewal signature is not a verification: no verification challenge was issued on this opening.
    expect((await client.request('POST', '/link/api/native/verification', { signature })).status).toBe(403)
    const renewed = body<{ verifiedUntil: string }>(await client.request('POST', '/link/api/native/verification/renew', { signature }))
    expect(renewed).toEqual({ verifiedUntil: new Date(now + 10 * 60_000).toISOString() })
    expect((await client.request('POST', '/link/api/native/verification/renew', { signature })).status).toBe(403)
    // Past the original deadline both connections still read, under the same token and the extended deadline.
    now += 5 * 60_000
    expect(Date.parse(receipt.verifiedUntil)).toBeLessThan(now)
    expect((await client.request('GET', '/link/api/tasks/missing')).status).toBe(404)
    expect((await second.request('GET', '/link/api/tasks/missing')).status).toBe(404)
    expect(body<{ verifiedUntil: string }>(await resume(second)).verifiedUntil).toBe(renewed.verifiedUntil)
    const snapshot = body<{ device: { native: { bodyVerifiedUntil?: string } } }>(await client.request('GET', '/link/api/snapshot'))
    expect(snapshot.device.native.bodyVerifiedUntil).toBe(renewed.verifiedUntil)
    // A verification challenge from a newer opening supersedes the window, and a renewal in flight with it.
    const late = body<{ nonce: string; expiresAt: number }>(await challenge(client))
    expect((await second.request('POST', '/link/api/native/verification/challenge', { appOpenId: 'next-application-open' })).status).toBe(
      200,
    )
    expect((await client.request('POST', '/link/api/native/verification/renew', { signature: signed(late) })).status).toBe(403)
    expect((await challenge(client)).status).toBe(403)
    expect((await client.request('GET', '/link/api/tasks/missing')).status).toBe(403)
  })
  it('keeps a padded relay connection across the original deadline once its window is renewed, and closes it when it is not', async () => {
    let now = Date.now()
    const host = await startTestHost({ native: { host: '127.0.0.1', port: 0 }, now: () => now })
    cleanup.push(() => host.close())
    const native = nativeHosts.at(-1)!
    const registered = await pair(host)
    const binding = { path: 'relay' as const, relayId: new Uint8Array(16).fill(5), routeId: new Uint8Array(16).fill(6) }
    const relay = createServer(socket => {
      socket.on('error', () => {})
      void native.acceptRelay(socket, binding as never).catch(() => {})
    })
    relay.listen(0, '127.0.0.1')
    await new Promise(done => relay.once('listening', done))
    cleanup.push(() => new Promise<void>(done => relay.close(() => done())))
    const raw = connect((relay.address() as AddressInfo).port, '127.0.0.1')
    raw.on('error', () => {})
    const client = new NativeHttpClient(await connectNative(raw, binding, registered.clientOptions))
    cleanup.push(() => client.close())
    const receipt = await verifyDevice(host, client, registered.deviceId, registered.verification.privateKey)
    now += 9 * 60_000
    const issued = body<{ nonce: string; expiresAt: number }>(
      await client.request('POST', '/link/api/native/verification/renew/challenge', { appOpenId: receipt.appOpenId }),
    )
    const signature = sign(
      'sha256',
      Buffer.from(nativeVerificationText(host.host.hostId, registered.deviceId, issued.nonce, issued.expiresAt, receipt.appOpenId)),
      { key: registered.verification.privateKey, dsaEncoding: 'ieee-p1363' },
    ).toString('base64url')
    expect((await client.request('POST', '/link/api/native/verification/renew', { signature })).status).toBe(200)
    // Two minutes past the deadline the window first had: the Host's padding clock has ticked many times and still sends.
    now += 3 * 60_000
    await new Promise(done => setTimeout(done, 600))
    expect(client.isClosed()).toBe(false)
    expect((await client.request('GET', '/link/api/tasks/missing')).status).toBe(404)
    // Without a renewal the same clock closes the whole connection at the deadline, which is what a phone then reconnects from.
    now += 8 * 60_000
    await vi.waitFor(() => expect(client.isClosed()).toBe(true), { timeout: 5000, interval: 50 })
  })
  it('never renews an expired window or a revoked phone', async () => {
    let now = Date.now()
    const host = await startTestHost({ native: { host: '127.0.0.1', port: 0 }, now: () => now })
    cleanup.push(() => host.close())
    const { client, deviceId, verification } = await pair(host)
    const receipt = await verifyDevice(host, client, deviceId, verification.privateKey)
    const challenge = () => client.request('POST', '/link/api/native/verification/renew/challenge', { appOpenId: receipt.appOpenId })
    const signed = (value: { nonce: string; expiresAt: number }) =>
      sign('sha256', Buffer.from(nativeVerificationText(host.host.hostId, deviceId, value.nonce, value.expiresAt, receipt.appOpenId)), {
        key: verification.privateKey,
        dsaEncoding: 'ieee-p1363',
      }).toString('base64url')
    now += 10 * 60_000 - 1000
    const issued = body<{ nonce: string; expiresAt: number }>(await challenge())
    // The signature arrives after the deadline: an expired window needs a fresh verification, with its own confirmation.
    now += 1001
    expect((await client.request('POST', '/link/api/native/verification/renew', { signature: signed(issued) })).status).toBe(403)
    expect((await challenge()).status).toBe(403)
    expect((await client.request('GET', '/link/api/tasks/missing')).status).toBe(403)
    await verifyDevice(host, client, deviceId, verification.privateKey)
    now += 9 * 60_000
    const pending = body<{ nonce: string; expiresAt: number }>(await challenge())
    const desktop = await desktopOf(host)
    expect((await desktop.confirmed(`devices/${deviceId}`, { method: 'DELETE' })).status).toBe(200)
    const answer = await client
      .request('POST', '/link/api/native/verification/renew', { signature: signed(pending) })
      .catch(() => undefined)
    expect(answer?.status ?? 401).not.toBe(200)
  })
  it('allows only one renewal and one audit entry when sibling connections hold concurrent renewal challenges', async () => {
    let now = Date.now()
    const host = await startTestHost({ native: { host: '127.0.0.1', port: 0 }, now: () => now })
    cleanup.push(() => host.close())
    const registered = await pair(host)
    const { client, deviceId, verification } = registered
    const receipt = await verifyDevice(host, client, deviceId, verification.privateKey)
    const raw = connect(host.host.nativePort!, '127.0.0.1')
    raw.on('error', () => {})
    const second = await openNativeHttp(raw, { path: 'direct' }, registered.clientOptions)
    cleanup.push(() => second.close())
    expect(
      (
        await second.request('POST', '/link/api/native/verification/resume', {
          appOpenId: receipt.appOpenId,
          windowToken: receipt.windowToken,
        })
      ).status,
    ).toBe(200)
    const signChallenge = (value: { nonce: string; expiresAt: number }) =>
      sign('sha256', Buffer.from(nativeVerificationText(host.host.hostId, deviceId, value.nonce, value.expiresAt, receipt.appOpenId)), {
        key: verification.privateKey,
        dsaEncoding: 'ieee-p1363',
      }).toString('base64url')
    const before = host.host.security.audit.head().seq
    now += 6 * 60_000
    const [firstChallenge, secondChallenge] = await Promise.all([
      client.request('POST', '/link/api/native/verification/renew/challenge', { appOpenId: receipt.appOpenId }),
      second.request('POST', '/link/api/native/verification/renew/challenge', { appOpenId: receipt.appOpenId }),
    ])
    const firstIssued = body<{ nonce: string; expiresAt: number }>(firstChallenge)
    const secondIssued = body<{ nonce: string; expiresAt: number }>(secondChallenge)
    const [firstAnswer, secondAnswer] = await Promise.all([
      client.request('POST', '/link/api/native/verification/renew', { signature: signChallenge(firstIssued) }),
      second.request('POST', '/link/api/native/verification/renew', { signature: signChallenge(secondIssued) }),
    ])
    expect([firstAnswer.status, secondAnswer.status].toSorted((a, b) => a - b)).toEqual([200, 409])
    expect(host.host.security.audit.head().seq).toBe(before + 1)
    expect(host.host.security.audit.lastOf('device.native.verified')?.seq).toBe(before + 1)
  })
  it('guards private work items and checks the window again after reading an exact reply', async () => {
    let now = Date.now()
    // 通用 exists only on a data directory an earlier version left with one in it.
    const seed = seedLegacyAgents({ general: { instructions: '先说结论', skills: [] } })
    const host = await startTestHost({ demo: true, native: { host: '127.0.0.1', port: 0 }, now: () => now, seed })
    cleanup.push(() => host.close())
    const owner = await desktopOf(host)
    const registered = await pair(host, owner)
    const { sessionId } = await owner.json<{ sessionId: string }>('tasks', {
      method: 'POST',
      body: { requestId: randomUUID(), customAgentId: 'general', prompt: '你好' },
    })
    const detail = () => owner.json<TaskDetail>(`tasks/${sessionId}`)
    await vi.waitFor(async () => expect((await detail()).summary.status).toBe('idle'))
    const { item } = await owner.json<WorkItemAnswer>('work/items', {
      method: 'POST',
      body: { requestId: randomUUID(), title: '私有待办标题', prompt: '私有待办要求' },
    })
    const root = `work/items/${item.id}`
    for (let index = 0; index < 33; index++)
      await owner.json(`${root}/posts`, { method: 'POST', body: { requestId: randomUUID(), text: `讨论 ${index}` } })
    const { post } = await owner.json<WorkPostAnswer>(`${root}/posts`, {
      method: 'POST',
      body: { requestId: randomUUID(), text: '私有讨论正文', target: { customAgentId: 'general' } },
    })
    await vi.waitFor(async () => expect((await detail()).summary.status).toBe('idle'))
    const snapshot = async () => body<AppSnapshot>(await registered.client.request('GET', '/link/api/snapshot'))
    const reply = `/link/api/${root}/posts/${post.id}/reply`
    expect((await snapshot()).items ?? []).toEqual([])
    expect((await registered.client.request('GET', reply)).status).toBe(403)
    const verification = await verifyDevice(host, registered.client, registered.deviceId, registered.verification.privateKey)
    expect((await snapshot()).items?.find(row => row.id === item.id)?.title).toBe(item.title)
    expect(body<WorkItemAnswer>(await registered.client.request('GET', `/link/api/${root}`)).item.prompt).toBe(item.prompt)
    const first = body<WorkThreadAnswer>(await registered.client.request('GET', `/link/api/${root}/posts`))
    expect(first.posts).toHaveLength(32)
    expect(first.posts.at(-1)?.id).toBe(post.id)
    const prior = body<WorkThreadAnswer>(await registered.client.request('GET', `/link/api/${root}/posts?before=${first.before}`))
    expect(prior.posts.map(row => row.text)).toEqual(['讨论 0', '讨论 1'])
    expect(body<WorkPostReplyAnswer>(await registered.client.request('GET', reply)).turn.sessionId).toBe(sessionId)

    let read = false
    let release!: () => void
    const gate = new Promise<void>(resolve => {
      release = resolve
    })
    const saved = host.host.bridge.detail.bind(host.host.bridge)
    vi.spyOn(host.host.bridge, 'detail').mockImplementationOnce(async id => {
      const found = await saved(id)
      read = true
      await gate
      return found
    })
    const late = registered.client.request('GET', reply)
    try {
      await vi.waitFor(() => expect(read).toBe(true))
      now = Date.parse(verification.verifiedUntil) + 1
    } finally {
      release()
    }
    expect(body<{ error: string }>(await late, 403).error).toBe('native-verification-required')
    expect((await snapshot()).items ?? []).toEqual([])
    expect((await registered.client.request('GET', `/link/api/${root}/posts/${post.id}`)).status).toBe(403)
  })
  it('retains the native identity across Host restart while invalidating window receipts', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'latch-native-restart-'))
    cleanup.push(() => rm(directory, { recursive: true, force: true }))
    const options = {
      native: { host: '127.0.0.1', port: 0 },
      dataDir: join(directory, 'data'),
      workspaceRoot: join(directory, 'workspace'),
    }
    const first = await startTestHost(options)
    cleanup.push(() => first.close())
    const registered = await pair(first),
      receipt = await verifyDevice(first, registered.client, registered.deviceId, registered.verification.privateKey)
    registered.client.close()
    await first.close()
    const second = await startTestHost(options)
    cleanup.push(() => second.close())
    expect(second.host.hostId).toBe(first.host.hostId)
    const raw = connect(second.host.nativePort!, '127.0.0.1')
    raw.on('error', () => {})
    const resumed = await openNativeHttp(raw, { path: 'direct' }, registered.clientOptions)
    cleanup.push(() => resumed.close())
    const snapshot = body<{ device: { id: string; scopes: string[] } }>(await resumed.request('GET', '/link/api/snapshot'))
    expect(snapshot.device.id).toBe(registered.deviceId)
    expect(snapshot.device.scopes).toContain('run')
    expect((await resumed.request('POST', '/link/api/native/verification/resume', receipt)).status).toBe(400)
    expect(
      (
        await resumed.request('POST', '/link/api/native/verification/resume', {
          windowToken: receipt.windowToken,
          appOpenId: receipt.appOpenId,
        })
      ).status,
    ).toBe(403)
  })
  it('revokes native descendants when their inviter is revoked', async () => {
    const host = await startTestHost({ native: { host: '127.0.0.1', port: 0 } })
    cleanup.push(() => host.close())
    const owner = await host.enroll({ listener: 'unix' }),
      registered = await pair(host, owner)
    await verifyDevice(host, registered.client, registered.deviceId, registered.verification.privateKey)
    expect((await host.raw('unix', `api/devices/${owner.id}`, { method: 'DELETE' })).status).toBe(200)
    expect(host.host.security.devices.get(registered.deviceId)).toMatchObject({ status: 'revoked', revokedReason: 'cascade' })
    await expect(registered.client.request('GET', '/link/api/snapshot')).rejects.toThrow()
  })
  it('binds each connection to its app-open receipt and rejects an older opening that verifies late', async () => {
    const host = await startTestHost({ native: { host: '127.0.0.1', port: 0 } })
    cleanup.push(() => host.close())
    const registered = await pair(host)
    const raw = connect(host.host.nativePort!, '127.0.0.1')
    raw.on('error', () => {})
    const second = await openNativeHttp(raw, { path: 'direct' }, registered.clientOptions)
    cleanup.push(() => second.close())
    const proof = async (client: NativeHttpClient, appOpenId: string) => {
      const challenge = body<{ nonce: string; expiresAt: number }>(
        await client.request('POST', '/link/api/native/verification/challenge', { appOpenId }),
      )
      return sign(
        'sha256',
        Buffer.from(nativeVerificationText(host.host.hostId, registered.deviceId, challenge.nonce, challenge.expiresAt, appOpenId)),
        { key: registered.verification.privateKey, dsaEncoding: 'ieee-p1363' },
      ).toString('base64url')
    }
    const old = await proof(registered.client, 'old-application-open')
    const fresh = await proof(second, 'new-application-open')
    const receipt = body<{ windowToken: string; verifiedUntil: string }>(
      await second.request('POST', '/link/api/native/verification', { signature: fresh }),
    )
    const locked = body<{ device: { native: { bodyVerifiedUntil?: string } } }>(
      await registered.client.request('GET', '/link/api/snapshot'),
    )
    const unlocked = body<{ device: { native: { bodyVerifiedUntil?: string } } }>(await second.request('GET', '/link/api/snapshot'))
    expect(locked.device.native.bodyVerifiedUntil).toBeUndefined()
    expect(unlocked.device.native.bodyVerifiedUntil).toBe(receipt.verifiedUntil)
    expect((await registered.client.request('POST', '/link/api/native/verification', { signature: old })).status).toBe(403)
    expect((await registered.client.request('GET', '/link/api/tasks/missing')).status).toBe(403)
    expect((await second.request('GET', '/link/api/tasks/missing')).status).toBe(404)
    expect(
      (
        await registered.client.request('POST', '/link/api/native/verification/resume', {
          windowToken: receipt.windowToken,
          appOpenId: 'old-application-open',
        })
      ).status,
    ).toBe(403)
    const resumed = body<{ verifiedUntil: string }>(
      await registered.client.request('POST', '/link/api/native/verification/resume', {
        windowToken: receipt.windowToken,
        appOpenId: 'new-application-open',
      }),
    )
    expect(resumed.verifiedUntil).toBe(receipt.verifiedUntil)
    expect((await registered.client.request('GET', '/link/api/tasks/missing')).status).toBe(404)
    await proof(second, 'next-application-open')
    expect(
      (
        await registered.client.request('POST', '/link/api/native/verification/resume', {
          windowToken: receipt.windowToken,
          appOpenId: 'new-application-open',
        })
      ).status,
    ).toBe(403)
  })
  it('allows controlled cancel, plain rejection and removing itself while the body window is locked', async () => {
    const host = await startTestHost({ native: { host: '127.0.0.1', port: 0 } })
    cleanup.push(() => host.close())
    const registered = await pair(host)
    expect((await registered.client.request('POST', '/link/api/tasks/missing/cancel', { requestId: 'free_cancel_001' })).status).toBe(404)
    expect(
      (
        await registered.client.request('POST', '/link/api/tasks/missing/cancel', {
          requestId: 'free_cancel_002',
          prompt: 'not an input route',
        })
      ).status,
    ).toBe(400)
    expect(
      (await registered.client.request('POST', '/link/api/approvals/missing', { decision: 'reject', requestId: 'free_reject_001' })).status,
    ).toBe(409)
    expect((await registered.client.request('POST', '/link/api/approvals/missing', { decision: 'allow' })).status).toBe(403)
    expect((await registered.client.request('POST', '/link/api/approvals/missing', { decision: 'reject', note: 'new input' })).status).toBe(
      403,
    )
    // Removing itself needs no window. The connection closes with the revocation; the next one reads the tombstone.
    await registered.client.request('DELETE', '/link/api/devices/current').catch(() => {})
    expect(host.host.security.devices.get(registered.deviceId)?.status).toBe('revoked')
    const raw = connect(host.host.nativePort!, '127.0.0.1')
    raw.on('error', () => {})
    const again = await openNativeHttp(raw, { path: 'direct' }, registered.clientOptions)
    cleanup.push(() => again.close())
    expect(body<{ revocation: { deviceId: string } }>(await again.request('GET', '/link/api/native/revocation')).revocation.deviceId).toBe(
      registered.deviceId,
    )
  })

  it('omits chat-room backing sessions from unverified native snapshots instead of stripping roomOf into Code', async () => {
    const host = await startTestHost({ native: { host: '127.0.0.1', port: 0 }, demo: true })
    cleanup.push(() => host.close())
    const owner = await host.enroll({ listener: 'unix' })
    const registered = await pair(host)
    expect((await owner.confirmed(`devices/${registered.deviceId}`, { method: 'PATCH', body: { dataScope: 'all' } })).status).toBe(200)

    // Create a visible Code session and an Agent Chat Room with a live backing session.
    const { sessionId: codeSessionId } = await host.host.bridge.createTask({
      prompt: '普通代码会话',
      requestId: randomUUID(),
      mode: 'chat',
    })
    const createdAgent = await owner.json<{ id?: string; agent?: { id: string } }>('custom-agents', {
      method: 'POST',
      body: {
        requestId: randomUUID(),
        name: '专业评分王',
        description: '算法评审',
        harnessId: 'standard',
        mode: 'agent',
        instructions: '你是专业评分王',
        skills: [],
      },
    })
    const agentId = createdAgent.id ?? createdAgent.agent!.id
    const createdRoom = await owner.json<{ room: { room: { id: string } } }>('agent-rooms', {
      method: 'POST',
      body: { requestId: randomUUID(), title: 'Eval 算法讨论交流群', memberIds: [agentId] },
    })
    const roomId = createdRoom.room.room.id
    expect(
      (
        await owner.request(`agent-rooms/${roomId}/messages`, {
          method: 'POST',
          body: { requestId: randomUUID(), text: '请给出评测结论' },
        })
      ).status,
    ).toBe(201)
    await expect
      .poll(async () => {
        const detail = await owner.json<{ members: { agentId: string; sessionId?: string }[] }>(`agent-rooms/${roomId}`)
        return detail.members.find(m => m.agentId === agentId)?.sessionId
      })
      .toBeTruthy()
    const roomDetail = await owner.json<{ members: { agentId: string; sessionId?: string }[] }>(`agent-rooms/${roomId}`)
    const roomSessionId = roomDetail.members.find(m => m.agentId === agentId)!.sessionId!

    // Before native body window verification, room backing sessions must NOT leak into snapshot.tasks with stripped roomOf.
    const locked = body<AppSnapshot>(await registered.client.request('GET', '/link/api/snapshot'))
    expect(locked.tasks.some(t => t.id === codeSessionId)).toBe(true)
    expect(locked.tasks.some(t => t.id === roomSessionId)).toBe(false)
    expect(locked.agentRooms).toBeUndefined()

    // Once the body window opens, agentRooms and the backing session (with intact roomOf) are both present.
    await verifyDevice(host, registered.client, registered.deviceId, registered.verification.privateKey)
    const unlocked = body<AppSnapshot>(await registered.client.request('GET', '/link/api/snapshot'))
    expect(unlocked.tasks.some(t => t.id === codeSessionId)).toBe(true)
    expect(unlocked.tasks.find(t => t.id === roomSessionId)?.roomOf).toEqual({ roomId, agentId })
    expect(unlocked.agentRooms?.some(r => r.id === roomId)).toBe(true)

    // Native GET /agent-rooms/:id returns the room detail bounded under the native payload cap.
    const firstRoom = await registered.client.request('GET', `/link/api/agent-rooms/${roomId}?limit=20`)
    expect(firstRoom.status).toBe(200)
    expect(Buffer.byteLength(JSON.stringify(firstRoom.body))).toBeLessThanOrEqual(380 * 1024)
    expect((firstRoom.body as { room: { id: string } }).room.id).toBe(roomId)
  })

  it('supports ETag 304 on GET /link/api/snapshot across window, content, scope and revocation changes', async () => {
    const host = await startTestHost({ native: { host: '127.0.0.1', port: 0 }, demo: true })
    cleanup.push(() => host.close())
    const owner = await desktopOf(host)
    const registered = await pair(host, owner)

    // 1. Unverified snapshot returns a valid snap-* ETag; matching If-None-Match answers 304 with window=0 headers.
    const first = await registered.client.request('GET', '/link/api/snapshot')
    expect(first.status).toBe(200)
    const lockedEtag = first.headers.etag
    expect(lockedEtag).toMatch(/^"snap-[a-f0-9]{32}"$/u)
    const firstSnap = first.body as AppSnapshot

    const cachedLocked = await registered.client.request('GET', '/link/api/snapshot', undefined, {
      'if-none-match': lockedEtag!,
    })
    expect(cachedLocked.status).toBe(304)
    expect(cachedLocked.headers.etag).toBe(lockedEtag)
    expect(cachedLocked.headers['x-latch-instance']).toBe(firstSnap.instanceId)
    expect(cachedLocked.headers['x-latch-window']).toBe('0')
    expect(Number(cachedLocked.headers['x-latch-revision'])).toBeGreaterThanOrEqual(firstSnap.revision!)
    expect(cachedLocked.headers['x-latch-host-time']).toBeTruthy()

    // 2. Opening the body window changes the projected ETag, so the old locked ETag misses with 200 OK.
    await verifyDevice(host, registered.client, registered.deviceId, registered.verification.privateKey)
    const unlocked = await registered.client.request('GET', '/link/api/snapshot', undefined, {
      'if-none-match': lockedEtag!,
    })
    expect(unlocked.status).toBe(200)
    const unlockedEtag = unlocked.headers.etag
    expect(unlockedEtag).toMatch(/^"snap-[a-f0-9]{32}"$/u)
    expect(unlockedEtag).not.toBe(lockedEtag)

    const cachedUnlocked = await registered.client.request('GET', '/link/api/snapshot', undefined, {
      'if-none-match': unlockedEtag!,
    })
    expect(cachedUnlocked.status).toBe(304)
    expect(cachedUnlocked.headers.etag).toBe(unlockedEtag)
    expect(cachedUnlocked.headers['x-latch-window']).toBe('1')

    // 3. Adding a task invalidates the snapshot ETag and yields a fresh 200 response.
    await host.host.bridge.createTask({ prompt: 'ETag invalidation task', requestId: randomUUID(), mode: 'chat' })
    const afterTask = await registered.client.request('GET', '/link/api/snapshot', undefined, {
      'if-none-match': unlockedEtag!,
    })
    expect(afterTask.status).toBe(200)
    expect(afterTask.headers.etag).not.toBe(unlockedEtag)
    const afterTaskEtag = afterTask.headers.etag!

    // 4. Tightening device dataScope changes the projected ETag immediately.
    expect((await owner.confirmed(`devices/${registered.deviceId}`, { method: 'PATCH', body: { dataScope: 'work' } })).status).toBe(200)
    const afterScope = await registered.client.request('GET', '/link/api/snapshot', undefined, {
      'if-none-match': afterTaskEtag,
    })
    expect(afterScope.status).toBe(200)
    expect(afterScope.headers.etag).not.toBe(afterTaskEtag)
    const scopedEtag = afterScope.headers.etag!

    // 5. Revoking the device fails `beforeSend` even when If-None-Match matches (never answers 304 to a revoked device).
    expect((await owner.request(`devices/${registered.deviceId}`, { method: 'DELETE' })).status).toBe(200)
    await expect(
      registered.client.request('GET', '/link/api/snapshot', undefined, { 'if-none-match': scopedEtag }).then(r => r.status),
    ).rejects.toThrow()
  })

  it('evicts the oldest non-bulk relay session immediately on same-device 5th knock while preserving active bulk attachment downloads', async () => {
    const host = await startTestHost({ native: { host: '127.0.0.1', port: 0 }, demo: true })
    cleanup.push(() => host.close())
    const native = nativeHosts.at(-1)!
    const registered = await pair(host)
    // Close the initial direct pairing-era session so all 4 slots belong to relay sessions.
    registered.client.close()
    await vi.waitFor(() => expect(registered.client.isClosed()).toBe(true))

    const binding = { path: 'relay' as const, relayId: new Uint8Array(16).fill(3), routeId: new Uint8Array(16).fill(4) }
    const relayServer = createServer(socket => {
      socket.on('error', () => {})
      void native.acceptRelay(socket, binding as never).catch(() => {})
    })
    relayServer.listen(0, '127.0.0.1')
    await new Promise(done => relayServer.once('listening', done))
    cleanup.push(() => new Promise<void>(done => relayServer.close(() => done())))
    const viaRelay = async () => {
      const raw = connect((relayServer.address() as AddressInfo).port, '127.0.0.1')
      raw.on('error', () => {})
      const client = new NativeHttpClient(await connectNative(raw, binding, registered.clientOptions))
      cleanup.push(() => client.close())
      return client
    }

    // Slot 1: primary relay control connection; verify body window and confirm nativeBulkAttachment feature flag.
    const relay1 = await viaRelay()
    const verified = await verifyDevice(host, relay1, registered.deviceId, registered.verification.privateKey)
    const snap = body<AppSnapshot>(await relay1.request('GET', '/link/api/snapshot'))
    expect(snap.catalog?.features?.nativeBulkAttachment).toBe(true)

    // Upload a 200 KiB file attachment (>= 128 KiB bulk threshold) and resolve its preview handle + ETag.
    const fileBytes = Buffer.alloc(200 * 1024, 0x5a)
    const sha256 = createHash('sha256').update(fileBytes).digest('hex')
    const started = body<{ upload: { id: string; requestId: string } }>(
      await relay1.request('POST', '/link/api/attachments/uploads', {
        requestId: randomUUID(),
        name: 'trace.bin',
        kind: 'file',
        size: fileBytes.length,
        sha256,
        selection: { harnessId: 'standard' },
      }),
      201,
    ).upload
    const putPart = await new Promise<number>((done, reject) => {
      const session = Reflect.get(relay1, 'session') as ClientHttp2Session
      const stream = session.request({
        ':method': 'PUT',
        ':path': `/link/api/attachments/uploads/${started.id}/parts/0`,
        'content-type': 'application/octet-stream',
        'content-length': String(fileBytes.length),
      })
      let status = 0
      stream.once('response', headers => (status = Number(headers[':status'])))
      stream.resume()
      stream.once('error', reject)
      stream.once('close', () => done(status))
      stream.end(fileBytes)
    })
    expect(putPart).toBe(200)
    const completed = body<{ attachment: { id: string } }>(
      await relay1.request('POST', `/link/api/attachments/uploads/${started.id}/complete`, {}),
      201,
    ).attachment
    const resolved = body<{ file: { handle: string; etag: string } }>(
      await relay1.request('POST', `/link/api/attachments/${completed.id}/resolve`, {}),
    ).file

    // Slot 2: activate a dedicated bulk attachment companion via verification/resume + { attachment: true }.
    const relayBulk = await viaRelay()
    expect(
      (
        await relayBulk.request('POST', '/link/api/native/verification/resume', {
          windowToken: verified.windowToken,
          appOpenId: verified.appOpenId,
        })
      ).status,
    ).toBe(200)
    expect(
      (
        await relayBulk.request('POST', '/link/api/native/bulk', {
          handle: resolved.handle,
          etag: resolved.etag,
          requestId: randomUUID(),
          attachment: true,
        })
      ).status,
    ).toBe(200)
    const readAttachment = async (client: NativeHttpClient) =>
      new Promise<{ status: number; bytes: Buffer }>((done, reject) => {
        const session = Reflect.get(client, 'session') as ClientHttp2Session
        const stream = session.request({
          ':method': 'GET',
          ':path': `/link/api/attachments/${resolved.handle}/content`,
          'if-match': resolved.etag,
          range: `bytes=0-${fileBytes.length - 1}`,
        })
        let status = 0
        const chunks: Buffer[] = []
        stream.once('response', headers => (status = Number(headers[':status'])))
        stream.on('data', (chunk: Buffer) => chunks.push(Buffer.from(chunk)))
        stream.once('error', reject)
        stream.once('close', () => done({ status, bytes: Buffer.concat(chunks) }))
        stream.end()
      })
    const firstRead = await readAttachment(relayBulk)
    expect(firstRead.status).toBe(206)
    expect(firstRead.bytes.equals(fileBytes)).toBe(true)

    // Slots 3 and 4: two more relay session connections (now all 4 device slots are full, all < 140 s old).
    const relay2 = await viaRelay()
    const relay3 = await viaRelay()
    expect((await relay2.request('GET', '/link/api/snapshot')).status).toBe(200)
    expect((await relay3.request('GET', '/link/api/snapshot')).status).toBe(200)

    // 5th authenticated relay connection immediately evicts the oldest non-bulk relay session (relay1) without waiting 140 s,
    // while keeping relayBulk (active bulk transfer), relay2 and relay3 alive!
    const relay5 = await viaRelay()
    expect((await relay5.request('GET', '/link/api/snapshot')).status).toBe(200)
    await vi.waitFor(() => expect(relay1.isClosed()).toBe(true), { timeout: 5_000, interval: 25 })
    expect(relayBulk.isClosed()).toBe(false)
    expect(relay2.isClosed()).toBe(false)
    expect(relay3.isClosed()).toBe(false)
    const secondRead = await readAttachment(relayBulk)
    expect(secondRead.status).toBe(206)
    expect(secondRead.bytes.length).toBe(fileBytes.length)
  }, 30_000)

  it('interleaves control requests during large >= 200 KiB relay SSE frames and filters cross-session phase invalidations', async () => {
    let emitLargeReply!: () => void
    let emitOtherPhase!: () => void
    const provider: ModelProvider = {
      id: 'relay-sse-slice-fixture',
      name: 'Relay SSE Slice Fixture',
      model: 'fake',
      async *stream({ messages }) {
        const prompt = messages.findLast(m => m.role === 'user')?.content ?? ''
        if (prompt === 'watch-session') {
          await new Promise<void>(resolve => {
            emitLargeReply = resolve
          })
          yield { type: 'text', text: 'X'.repeat(220_000) }
          yield { type: 'finish', reason: 'stop' }
          return
        }
        yield { type: 'text', text: 'step-1 ' }
        await new Promise<void>(resolve => {
          emitOtherPhase = resolve
        })
        yield { type: 'reasoning', text: 'thinking-phase-change' }
        yield { type: 'text', text: 'done' }
        yield { type: 'finish', reason: 'stop' }
      },
    }
    const host = await startTestHost({
      native: { host: '127.0.0.1', port: 0 },
      providerId: provider.id,
      plugins: [
        {
          id: provider.id,
          name: provider.name,
          version: '1',
          description: '',
          activate(ctx) {
            ctx.registerProvider(provider)
          },
        },
      ],
    })
    cleanup.push(() => host.close())
    const native = nativeHosts.at(-1)!
    const registered = await pair(host)
    const binding = { path: 'relay' as const, relayId: new Uint8Array(16).fill(9), routeId: new Uint8Array(16).fill(10) }
    const relayServer = createServer(socket => {
      socket.on('error', () => {})
      void native.acceptRelay(socket, binding as never).catch(() => {})
    })
    relayServer.listen(0, '127.0.0.1')
    await new Promise(done => relayServer.once('listening', done))
    cleanup.push(() => new Promise<void>(done => relayServer.close(() => done())))
    const raw = connect((relayServer.address() as AddressInfo).port, '127.0.0.1')
    raw.on('error', () => {})
    const relayClient = new NativeHttpClient(await connectNative(raw, binding, registered.clientOptions))
    cleanup.push(() => relayClient.close())
    await verifyDevice(host, relayClient, registered.deviceId, registered.verification.privateKey)

    const watched = await host.host.bridge.createTask({ prompt: 'watch-session', requestId: randomUUID(), mode: 'chat' })
    const background = await host.host.bridge.createTask({ prompt: 'other-session', requestId: randomUUID(), mode: 'chat' })
    cleanup.push(() => {
      emitOtherPhase?.()
      emitLargeReply?.()
    })
    await vi.waitFor(() => expect(typeof emitLargeReply === 'function' && typeof emitOtherPhase === 'function').toBe(true))

    const sessionStream = relayClient.events(`/link/api/events?sessionId=${watched.sessionId}`)
    sessionStream.on('error', () => {})
    cleanup.push(() => sessionStream.close())
    let sessionEvents = ''
    sessionStream.setEncoding('utf8')
    sessionStream.on('data', (chunk: string) => {
      sessionEvents += chunk
    })
    await vi.waitFor(() => expect(sessionEvents).toContain('"type":"refresh"'))
    const baselineEvents = sessionEvents

    // Trigger phase/completion churn on background session; sessionStream for watched.sessionId must stay clean of phase-only noise,
    // and concurrent control requests during watched.sessionId's 220 KiB SSE frame must answer promptly!
    emitOtherPhase()
    emitLargeReply()
    const controlDuringLargeSse = await relayClient.request('GET', '/link/api/snapshot')
    expect(controlDuringLargeSse.status).toBe(200)
    await vi.waitFor(() => expect(sessionEvents.length - baselineEvents.length).toBeGreaterThan(200_000), {
      timeout: 10_000,
      interval: 25,
    })
    expect(background.sessionId).not.toBe(watched.sessionId)
  }, 30_000)
})
