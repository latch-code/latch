import { mkdtemp, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import type { NativeLinkInfo, PushChannelView, PushStatusResponse } from '@latch-code/protocol'
import { PushChannelDispatcher } from '../src/push-channels.ts'
import type { PendingPush, SettlementPush } from '../src/native-push.ts'
import { startTestHost } from './helpers/host.ts'

const cleanup: Array<() => Promise<void>> = []
afterEach(async () => {
  vi.restoreAllMocks()
  for (const close of cleanup.splice(0).toReversed()) await close()
})

it('dispatches Bark, ntfy, and custom webhook alerts, redacts secrets, protects private sessions, and deduplicates across restarts', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'latch-test-push-channels-'))
  cleanup.push(() => rm(dir, { recursive: true, force: true }))

  const delivered: Array<{ url: string; redirect?: RequestRedirect; headers: Record<string, string>; body: Record<string, unknown> }> = []
  const fakeFetch = vi.fn(async (input: string, init?: RequestInit) => {
    const hdrs: Record<string, string> = {}
    new Headers(init?.headers).forEach((value, key) => {
      hdrs[key] = value
    })
    delivered.push({ url: input, redirect: init?.redirect, headers: hdrs, body: JSON.parse(String(init?.body)) })
    return new Response(JSON.stringify({ code: 200 }), { status: 200 })
  })

  const pending: PendingPush[] = []
  let seq = 5
  let settlements: SettlementPush[] = [
    { seq: 5, eventId: 'cmp:historical:r0', sessionId: 'old', kind: 'completed', private: false, scope: 'view' },
  ]
  const titles = new Map<string, string>([
    ['sess-public', 'Refactor relay hibernation'],
    ['sess-private', 'Top Secret Private Session'],
  ])
  const createDispatcher = () =>
    PushChannelDispatcher.open(dir, {
      pending: async () => pending,
      settlements: () => ({ sequence: seq, items: settlements }),
      settledApproval: () => false,
      sessionTitle: id => titles.get(id),
      fetch: fakeFetch,
    })

  const dispatcher = await createDispatcher()
  cleanup.push(() => dispatcher.close())

  const barkKey = 'bark_secret_device_key_9876'
  const ntfyToken = 'tk_ntfy_secret_token_5555'
  const webhookSecret = 'wh_bearer_secret_4444'

  const bark = await dispatcher.create({
    kind: 'bark',
    name: 'My iPhone Bark',
    serverUrl: 'https://api.day.app',
    deviceKey: barkKey,
    sound: 'minuet',
    group: 'Latch',
    includeTitle: true,
    events: { approval: true, question: true, completed: true, failed: true },
  })
  const ntfy = await dispatcher.create({
    kind: 'ntfy',
    name: 'My Android ntfy',
    serverUrl: 'https://ntfy.sh',
    topic: 'latch-alerts-test',
    authToken: ntfyToken,
    events: { approval: false, question: false, completed: true, failed: true },
  })
  const webhook = await dispatcher.create({
    kind: 'webhook',
    name: 'Team Webhook',
    url: 'https://hooks.example.com/latch?token=should-not-leak',
    bearerToken: webhookSecret,
    includeTitle: false,
    events: { approval: true, question: false, completed: false, failed: true },
  })

  // Private file permissions must be 0600 and views must NEVER expose raw secrets or query params!
  expect((await stat(join(dir, 'identity', 'push-channels.json'))).mode & 0o077).toBe(0)
  const listed = JSON.stringify(dispatcher.list())
  expect(listed).not.toContain(barkKey)
  expect(listed).not.toContain(ntfyToken)
  expect(listed).not.toContain(webhookSecret)
  expect(listed).not.toContain('should-not-leak')
  expect(bark.channel.endpointSummary).toBe('api.day.app · ***9876')
  expect(ntfy.channel.endpointSummary).toBe('ntfy.sh/latch-alerts-test')
  expect(webhook.channel.endpointSummary).toBe('hooks.example.com/latch')

  // Historical settlement (seq 5) seeded at creation must NOT fire.
  await dispatcher.flush()
  expect(delivered).toHaveLength(0)

  // Public completion fires Bark (with title) + ntfy (without title); Webhook skipped (completed=false).
  seq = 6
  settlements.push({
    seq: 6,
    eventId: 'cmp:pub:r1',
    sessionId: 'sess-public',
    kind: 'completed',
    private: false,
    scope: 'view',
    agent: 'codex',
  })
  await dispatcher.flush()
  expect(delivered).toHaveLength(2)
  // Bark secret goes in JSON body (`device_key`) on `/push`, NEVER in the URL!
  expect(delivered[0]!.url).toBe('https://api.day.app/push')
  expect(delivered[0]!.url).not.toContain(barkKey)
  expect(delivered[0]!.redirect).toBe('error')
  expect(delivered[0]!.body).toMatchObject({ device_key: barkKey, group: 'Latch', sound: 'minuet', level: 'active' })
  expect(String(delivered[0]!.body.body)).toContain('Refactor relay hibernation')
  expect(delivered[1]!.url).toBe('https://ntfy.sh/')
  expect(delivered[1]!.redirect).toBe('error')
  expect(delivered[1]!.headers.authorization).toBe(`Bearer ${ntfyToken}`)
  expect(delivered[1]!.body).toMatchObject({ topic: 'latch-alerts-test' })
  expect(String(delivered[1]!.body.message)).not.toContain('Refactor relay hibernation')

  // Private failure NEVER leaks session title even when includeTitle=true!
  seq = 7
  settlements.push({
    seq: 7,
    eventId: 'fld:priv:r1',
    sessionId: 'sess-private',
    kind: 'failed',
    private: true,
    scope: 'view',
    detail: 'process-exited',
  })
  await dispatcher.flush()
  expect(delivered).toHaveLength(5) // Bark + ntfy + Webhook
  for (const call of delivered.slice(2)) {
    expect(JSON.stringify(call.body)).not.toContain('Top Secret Private Session')
    expect(JSON.stringify(call.body)).not.toContain('process-exited')
  }
  expect(delivered[4]!.headers.authorization).toBe(`Bearer ${webhookSecret}`)

  // Test notification succeeds and updates channel runtime health.
  const testResult = await dispatcher.sendTest(bark.channel.id)
  expect(testResult).toEqual({ ok: true, statusCode: 200 })
  expect(dispatcher.list().find(item => item.id === bark.channel.id)?.lastStatus).toBe('ok')

  // Secret-to-destination binding: moving a channel to a new URL never carries the old secret to the new origin.
  await expect(dispatcher.update(bark.channel.id, { serverUrl: 'https://bark-other.example' })).rejects.toMatchObject({
    code: 'push-channel-key-required',
  })
  const movedNtfy = await dispatcher.update(ntfy.channel.id, { serverUrl: 'https://ntfy-other.example' })
  expect(movedNtfy.channel.hasSecret).toBe(false)
  const movedHook = await dispatcher.update(webhook.channel.id, { url: 'https://hooks-other.example/latch' })
  expect(movedHook.channel.hasSecret).toBe(false)
  await dispatcher.close()

  // Simulate Host restart: sequence resets to 1 while persisted deliveredSettlementIds skips old eventId and delivers new one!
  seq = 2
  settlements = [
    { seq: 1, eventId: 'cmp:pub:r1', sessionId: 'sess-public', kind: 'completed', private: false, scope: 'view' },
    { seq: 2, eventId: 'cmp:after-restart:r1', sessionId: 'sess-public', kind: 'completed', private: false, scope: 'view' },
  ]
  const restarted = await createDispatcher()
  cleanup.push(() => restarted.close())
  const beforeRestartFlush = delivered.length
  await restarted.flush()
  // Only `cmp:after-restart:r1` sent (Bark + ntfy = 2 calls), NOT `cmp:pub:r1`!
  expect(delivered.length - beforeRestartFlush).toBe(2)
})

it('blocks SSRF to private and metadata addresses by default', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'latch-test-push-ssrf-'))
  cleanup.push(() => rm(dir, { recursive: true, force: true }))
  const dispatcher = await PushChannelDispatcher.open(dir, {
    pending: async () => [],
    settlements: () => ({ sequence: 0, items: [] }),
    settledApproval: () => false,
    lookup: (hostname, _options, callback) => {
      if (hostname === 'internal.example') return callback(null, [{ address: '10.0.0.5', family: 4 }])
      if (hostname === 'meta.example') return callback(null, [{ address: '169.254.169.254', family: 4 }])
      return callback(new Error('nxdomain'), [])
    },
  })
  cleanup.push(() => dispatcher.close())

  // Rejects plain HTTP when allowPrivate is false.
  await expect(
    dispatcher.create({
      kind: 'webhook',
      name: 'Insecure HTTP',
      url: 'http://internal.example/hook',
      allowPrivate: false,
    }),
  ).rejects.toThrow()

  // Refuses private IP at connect time when allowPrivate is false.
  const priv = await dispatcher.create({
    kind: 'webhook',
    name: 'DNS rebind private',
    url: 'https://internal.example/hook',
    allowPrivate: false,
  })
  const blockedPriv = await dispatcher.sendTest(priv.channel.id)
  expect(blockedPriv.ok).toBe(false)
  expect(blockedPriv.error).toBe('egress-private')

  // Metadata IP is ALWAYS refused even when allowPrivate is true!
  const meta = await dispatcher.create({
    kind: 'webhook',
    name: 'Cloud metadata',
    url: 'https://meta.example/hook',
    allowPrivate: true,
  })
  const blockedMeta = await dispatcher.sendTest(meta.channel.id)
  expect(blockedMeta.ok).toBe(false)
  expect(blockedMeta.error).toBe('egress-metadata')
})

it('exposes Host HTTP routes for push channels, push status, and live padding-mode switching', async () => {
  const host = await startTestHost({ native: { host: '127.0.0.1', port: 0 } })
  cleanup.push(() => host.close())
  const desktop = await host.enroll({ listener: 'unix' })

  // Default padding mode is adaptive (omitted from NativeLinkInfo, explicit in push/status).
  const initialStatus = await desktop.json<PushStatusResponse>('native/push/status')
  expect(initialStatus.paddingMode).toBe('adaptive')
  expect(initialStatus.health.apns.state).toBe('not-configured')
  expect(initialStatus.health.channels).toEqual({ total: 0, enabled: 0 })
  expect(initialStatus.channels).toEqual([])

  // Switch to strict cover and back to adaptive via PUT /link/api/native/padding-mode.
  const strictInfo = await desktop.json<NativeLinkInfo>('native/padding-mode', { method: 'PUT', body: { mode: 'strict' } })
  expect(strictInfo.paddingMode).toBe('strict')
  const strictStatus = await desktop.json<PushStatusResponse>('native/push/status')
  expect(strictStatus.paddingMode).toBe('strict')
  const adaptiveInfo = await desktop.json<NativeLinkInfo>('native/padding-mode', { method: 'PUT', body: { mode: 'adaptive' } })
  expect(adaptiveInfo.paddingMode).toBeUndefined()

  // CRUD for Bark push channel via Host HTTP routes.
  const created = await desktop.json<{ channel: PushChannelView; channels: PushChannelView[] }>('native/push-channels', {
    method: 'POST',
    body: {
      kind: 'bark',
      name: 'Work iPhone',
      deviceKey: 'super_secret_bark_key_1234',
    },
  })
  expect(created.channel.endpointSummary).toBe('api.day.app · ***1234')
  expect(created.channels).toHaveLength(1)

  const updated = await desktop.json<{ channel: PushChannelView; channels: PushChannelView[] }>(
    `native/push-channels/${created.channel.id}`,
    {
      method: 'PUT',
      body: { enabled: false, name: 'Work iPhone (Paused)' },
    },
  )
  expect(updated.channel.enabled).toBe(false)
  expect(updated.channel.name).toBe('Work iPhone (Paused)')

  const removed = await desktop.json<{ channels: PushChannelView[] }>(`native/push-channels/${created.channel.id}`, {
    method: 'DELETE',
  })
  expect(removed.channels).toEqual([])
})

it('resets push-channel settlement watermark when Host instanceId changes even above the old watermark and skips already-opened items', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'latch-test-push-channels-restart-'))
  cleanup.push(() => rm(dir, { recursive: true, force: true }))
  const delivered: Array<Record<string, unknown>> = []
  const fakeFetch = vi.fn(async (_input: string, init?: RequestInit) => {
    delivered.push(JSON.parse(String(init?.body)) as Record<string, unknown>)
    return new Response(JSON.stringify({ code: 200 }), { status: 200 })
  })
  let instanceId = 'inst-a'
  let seq = 1
  let settlements: SettlementPush[] = []
  const dispatcher = await PushChannelDispatcher.open(dir, {
    pending: async () => [],
    settlements: () => ({ instanceId, sequence: seq, items: settlements }),
    settledApproval: () => false,
    fetch: fakeFetch,
  })
  cleanup.push(() => dispatcher.close())
  await dispatcher.create({ kind: 'bark', name: 'Phone', deviceKey: 'bark_restart_key_1234' })

  // Deliver seq 2 on inst-a.
  seq = 2
  settlements = [{ seq: 2, eventId: 'rdy:s1:r1', sessionId: 's1', kind: 'completed', active: true, private: false, scope: 'view' }]
  await dispatcher.flush()
  expect(delivered).toHaveLength(1)

  // Host restarts (`inst-b`) with a burst reaching seq 3 (> old watermark 2): seq 1 must still deliver, while `opened: true` seq 2 skips!
  instanceId = 'inst-b'
  seq = 3
  settlements = [
    { seq: 1, eventId: 'rdy:s2:r1', sessionId: 's2', kind: 'completed', active: true, private: false, scope: 'view' },
    { seq: 2, eventId: 'rdy:s3:r1', sessionId: 's3', kind: 'completed', active: true, opened: true, private: false, scope: 'view' },
  ]
  await dispatcher.flush()
  expect(delivered).toHaveLength(2)
})
