// A Harness's subscription limits on the Host (docs/HARNESSES.md#额度): who is sent them, and that only numbers and a
// masked address leave it. Codex is the fake app-server: no network, no model.
import { randomUUID } from 'node:crypto'
import { chmod, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { createAcpAgentPlugin } from '@latch-code/harness-acp'
import type { AppSnapshot, HarnessQuota, ProviderSettings, QuotaResetReceipt, TaskDetail } from '@latch-code/protocol'
import { FAKE_ACP_AGENT, FAKE_CODEX_APP_SERVER, startFakeModels } from '@latch-code/testkit'
import { startTestHost } from './helpers/host.ts'

const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

const HOUR = 3_600_000
const seconds = (ms: number) => Math.floor(ms / 1000)

/** Every file below `directory`, read whole. */
async function everything(directory: string): Promise<string> {
  let text = ''
  for (const entry of await readdir(directory, { withFileTypes: true, recursive: true }))
    if (entry.isFile()) text += await readFile(join(entry.parentPath, entry.name), 'utf8').catch(() => '')
  return text
}

it('sends the limits with the Harness to every device that is sent the Harness, and to no one else; nothing of them is stored, logged or sent raw', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'latch-host-quota-')))
  cleanups.push(() => rm(root, { recursive: true, force: true }))
  const now = Date.now()
  const limits = JSON.stringify({
    ordinaryUsageAllowed: true,
    rateLimits: {
      limitId: 'codex',
      limitName: 'A name of the vendor',
      primary: { usedPercent: 12, windowDurationMins: 300, resetsAt: seconds(now + 2 * HOUR) },
      secondary: { usedPercent: 86, windowDurationMins: 10080, resetsAt: seconds(now + 143 * HOUR) },
      planType: 'plus',
      rateLimitReachedType: null,
    },
    rateLimitsByLimitId: null,
    rateLimitResetCredits: null,
    accountId: 'acct_private_0123456789',
    rateLimitUpsell: { headline: 'A banner of the vendor' },
  })
  await mkdir(join(root, 'bin'))
  const command = join(root, 'bin', 'codex')
  await writeFile(
    command,
    `#!/bin/sh\nexport FAKE_CODEX_RATE_LIMITS='${limits}'\nexec '${process.execPath}' '${FAKE_CODEX_APP_SERVER}' "$@"\n`,
  )
  await chmod(command, 0o755)
  const lines: string[] = []
  const t = await startTestHost({ demo: false, log: line => void lines.push(line) })
  cleanups.push(() => t.close())
  const desktop = await t.enroll({ listener: 'unix' })
  await desktop.confirmedJson('agents', { body: { id: 'codex', name: 'Codex', presetId: 'codex', command, args: [], env: {} } })
  await desktop.confirmedJson('agents', {
    body: { id: 'other', name: 'Other', command: process.execPath, args: [FAKE_ACP_AGENT], env: {} },
  })
  const viewer = await t.enroll({ scopes: ['view'] })
  const quotaOf = async (device: typeof desktop, id = 'codex'): Promise<HarnessQuota | undefined> =>
    (await device.json<AppSnapshot>('snapshot')).catalog?.harnesses.find(harness => harness.id === id)?.quota

  expect(await quotaOf(desktop)).toBeUndefined()
  await desktop.confirmedJson('tasks', { body: { prompt: 'echo hi', requestId: randomUUID(), harnessId: 'codex' } })
  await vi.waitFor(async () => expect(await quotaOf(desktop)).toBeDefined(), { timeout: 8_000, interval: 20 })

  const quota = (await quotaOf(desktop))!
  expect(quota).toEqual({
    windows: [
      { kind: 'five-hour', usedPercent: 12, resetsAt: new Date(seconds(now + 2 * HOUR) * 1000).toISOString() },
      { kind: 'weekly', usedPercent: 86, resetsAt: new Date(seconds(now + 143 * HOUR) * 1000).toISOString() },
    ],
    plan: 'plus',
    account: 'p•••@e•••.com',
    state: 'near',
    observedAt: expect.any(String),
  })
  // The scope that shows a device the Harness shows it this; a Harness that reports nothing has no such field at all.
  expect(await quotaOf(viewer)).toEqual(quota)
  expect((await viewer.json<AppSnapshot>('snapshot')).catalog?.harnesses.find(harness => harness.id === 'other')).not.toHaveProperty(
    'quota',
  )
  // No credential, no catalogue.
  const anonymous = await t.raw('loopback-tcp', 'api/snapshot')
  expect(anonymous.status).toBe(401)
  expect((await anonymous.text()).includes('usedPercent'), 'anonymous snapshot contains quota').toBe(false)

  // The snapshot can show the numbers before the asynchronous write keeps them for a restart.
  const persisted = await vi.waitFor(
    async () => {
      const text = await everything(t.dataDir)
      expect(text.includes('usedPercent'), 'quota usage is on disk').toBe(true)
      return text
    },
    { timeout: 8_000, interval: 20 },
  )
  const sent = JSON.stringify(await desktop.json<AppSnapshot>('snapshot'))
  const log = lines.join('\n')
  for (const raw of ['person@example.com', 'acct_private', 'A banner of the vendor', 'A name of the vendor']) {
    expect(sent.includes(raw), 'snapshot contains unmasked quota data').toBe(false)
    expect(persisted.includes(raw), 'disk contains unmasked quota data').toBe(false)
    expect(log.includes(raw), 'log contains unmasked quota data').toBe(false)
  }
  for (const word of ['usedPercent', 'p•••@e•••']) expect(log.includes(word), 'log contains quota data').toBe(false)
})

it('asks a Codex session on a model service nothing about the plan, logged in or not, and shows no limits for it', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'latch-host-quota-route-')))
  cleanups.push(() => rm(root, { recursive: true, force: true }))
  const log = join(root, 'agent.jsonl')
  const limits = JSON.stringify({ rateLimits: { limitId: 'codex', primary: { usedPercent: 50, windowDurationMins: 300, resetsAt: null } } })
  await mkdir(join(root, 'bin'))
  const command = join(root, 'bin', 'codex')
  // No login at all: the session answers with the service's key, and a read of the plan's limits would have none to use.
  await writeFile(
    command,
    `#!/bin/sh\nexport FAKE_ACP_LOG='${log}' FAKE_CODEX_LOGGED_OUT=1 FAKE_CODEX_RATE_LIMITS='${limits}'\nexec '${process.execPath}' '${FAKE_CODEX_APP_SERVER}' "$@"\n`,
  )
  await chmod(command, 0o755)
  const models = await startFakeModels({ replies: [{ text: 'from the service' }] })
  cleanups.push(() => models.close())
  const t = await startTestHost({
    demo: false,
    commandDirectories: () => [join(root, 'bin')],
    loginPrograms: (name: string) => (name === 'codex' ? command : undefined),
    detectPreset: (preset: { id: string }) => (preset.id === 'codex' ? { found: true, path: command } : { found: false }),
  })
  cleanups.push(() => t.close())
  const owner = await t.enroll({ listener: 'unix' })
  const created = await owner.confirmed('providers', {
    method: 'POST',
    body: {
      name: 'A service',
      kind: 'openai-responses',
      baseURL: `${models.origin}/v1`,
      apiKey: 'sk-test-quota-route-0123456789abcdef',
      models: ['service-model'],
      defaultModel: 'service-model',
      confirmOrigin: true,
    },
  })
  expect(created.status).toBe(201)
  const provider = ((await created.json()) as { provider: ProviderSettings }).provider
  await owner.confirmedJson('agents', { body: { id: 'codex', name: 'Codex', presetId: 'codex', command: 'codex', args: [], env: {} } })
  const { sessionId } = await owner.json<{ sessionId: string }>('tasks', {
    method: 'POST',
    body: { harnessId: 'codex', prompt: 'first', requestId: randomUUID(), model: { providerId: provider.id, model: 'service-model' } },
  })
  const detail = () => owner.json<TaskDetail>(`tasks/${sessionId}`)
  await vi.waitFor(async () => expect((await detail()).summary.status).toBe('idle'), { timeout: 10_000 })
  const settled = await detail()
  expect(settled.messages.filter(message => message.role === 'assistant').map(message => message.text)).toEqual(['from the service'])
  expect(settled.summary.modelRoute).toMatchObject({ providerId: provider.id })
  const events = (await readFile(log, 'utf8'))
    .split('\n')
    .filter(Boolean)
    .map(line => JSON.parse(line) as { event: string; method?: string })
  expect(events.filter(entry => entry.event === 'rate-limits-read')).toHaveLength(0)
  expect(events.filter(entry => entry.event === 'recv' && entry.method === 'account/rateLimits/read')).toHaveLength(0)
  expect((await owner.json<AppSnapshot>('snapshot')).catalog?.harnesses.find(harness => harness.id === 'codex')).not.toHaveProperty('quota')
})

it('reads the limits when someone with the right to start a session looks, before any session, on the record and only once a minute', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'latch-host-quota-look-')))
  cleanups.push(() => rm(root, { recursive: true, force: true }))
  const log = join(root, 'agent.jsonl')
  const now = Date.now()
  const limits = JSON.stringify({
    rateLimits: {
      limitId: 'codex',
      primary: { usedPercent: 7, windowDurationMins: 300, resetsAt: seconds(now + 2 * HOUR) },
      planType: 'pro',
    },
  })
  await mkdir(join(root, 'bin'))
  const command = join(root, 'bin', 'codex')
  await writeFile(
    command,
    `#!/bin/sh\nexport FAKE_ACP_LOG='${log}' FAKE_CODEX_RATE_LIMITS='${limits}'\nexec '${process.execPath}' '${FAKE_CODEX_APP_SERVER}' "$@"\n`,
  )
  await chmod(command, 0o755)
  const t = await startTestHost({ demo: false })
  cleanups.push(() => t.close())
  const owner = await t.enroll({ listener: 'unix' })
  await owner.confirmedJson('agents', { body: { id: 'codex', name: 'Codex', presetId: 'codex', command, args: [], env: {} } })
  await owner.confirmedJson('agents', { body: { id: 'other', name: 'Other', command: process.execPath, args: [FAKE_ACP_AGENT], env: {} } })
  const events = async (event: string) =>
    (await readFile(log, 'utf8').catch(() => ''))
      .split('\n')
      .filter(Boolean)
      .map(line => JSON.parse(line) as { event: string; method?: string })
      .filter(entry => entry.event === event)
  const harness = async (id = 'codex') => (await owner.json<AppSnapshot>('snapshot')).catalog?.harnesses.find(item => item.id === id)
  const audited = vi.spyOn(t.host.security.audit, 'append')

  // A device that may only look sees the last values and starts nothing.
  const viewer = await t.enroll({ scopes: ['view'] })
  expect((await viewer.request('quota/refresh', { body: {} })).status).toBe(403)
  expect(await events('start')).toHaveLength(0)

  // Only Harnesses that can report are asked.
  expect(await owner.json('quota/refresh', { method: 'POST', body: {} })).toEqual({ asked: ['codex'] })
  await vi.waitFor(async () => expect((await harness())?.quota).toBeDefined(), { timeout: 8_000, interval: 20 })
  expect((await harness())?.quota).toMatchObject({ windows: [{ kind: 'five-hour', usedPercent: 7 }], plan: 'pro', state: 'ok' })
  await vi.waitFor(async () => expect(await events('exit')).toHaveLength(1), { timeout: 8_000, interval: 20 })
  expect(await events('rate-limits-read')).toHaveLength(1)
  expect((await events('recv')).filter(entry => entry.method === 'thread/start' || entry.method === 'turn/start')).toHaveLength(0)
  expect(audited.mock.calls.map(([event]) => event).filter(event => event.action === 'agent.quota.requested')).toEqual([
    expect.objectContaining({ target: 'codex', detail: { agentId: 'codex' } }),
  ])
  expect((await harness('other'))?.quotaRead).toBeUndefined()

  // Opening the view again at once asks nothing more.
  await owner.json('quota/refresh', { method: 'POST', body: { ids: ['codex'] } })
  await new Promise(resolve => setTimeout(resolve, 200))
  expect(await events('start')).toHaveLength(1)
})

it('redeems a Codex reset pass once per requestId with strict audit, scope checks, and conflict detection', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'latch-host-quota-reset-')))
  cleanups.push(() => rm(root, { recursive: true, force: true }))
  const log = join(root, 'agent.jsonl')
  const limitsFile = join(root, 'limits.json')
  const now = Date.now()
  await writeFile(
    limitsFile,
    JSON.stringify({
      rateLimits: {
        limitId: 'codex',
        primary: { usedPercent: 100, windowDurationMins: 300, resetsAt: seconds(now + 2 * HOUR) },
        secondary: { usedPercent: 75, windowDurationMins: 10080, resetsAt: seconds(now + 120 * HOUR) },
        planType: 'pro',
        rateLimitReachedType: 'rate_limit_reached',
      },
      rateLimitResetCredits: {
        availableCount: 2,
        credits: [
          { id: 'pass-1', resetType: 'codexRateLimits', status: 'available', expiresAt: seconds(now + 10 * HOUR) },
          { id: 'pass-2', resetType: 'codexRateLimits', status: 'available', expiresAt: seconds(now + 30 * HOUR) },
        ],
      },
    }),
  )
  await mkdir(join(root, 'bin'))
  const command = join(root, 'bin', 'codex')
  await writeFile(
    command,
    `#!/bin/sh\nexport FAKE_ACP_LOG='${log}' FAKE_CODEX_RATE_LIMITS_FILE='${limitsFile}'\nexec '${process.execPath}' '${FAKE_CODEX_APP_SERVER}' "$@"\n`,
  )
  await chmod(command, 0o755)
  const t = await startTestHost({ demo: false })
  cleanups.push(() => t.close())
  const owner = await t.enroll({ listener: 'unix' })
  const otherRunner = await t.enroll({ scopes: ['view', 'run'] })
  const viewer = await t.enroll({ scopes: ['view'] })
  await owner.confirmedJson('agents', { body: { id: 'codex', name: 'Codex', presetId: 'codex', command, args: [], env: {} } })
  await owner.confirmedJson('agents', { body: { id: 'other', name: 'Other', command: process.execPath, args: [FAKE_ACP_AGENT], env: {} } })

  const snap = await owner.json<AppSnapshot>('snapshot')
  expect(snap.catalog?.features?.quotaReset).toBe(true)
  expect(snap.catalog?.harnesses.find(item => item.id === 'codex')?.capabilities.models.quotaReset).toBe(true)
  expect(snap.catalog?.harnesses.find(item => item.id === 'other')?.capabilities.models.quotaReset).toBeUndefined()

  const requestId = randomUUID()
  // View-only device is rejected with 403 and starts no process.
  expect((await viewer.request('agents/codex/quota/reset', { method: 'POST', body: { requestId } })).status).toBe(403)
  // Unsupported and unknown harnesses are rejected with 409 / 404.
  const unsupported = await owner.request('agents/other/quota/reset', { method: 'POST', body: { requestId } })
  expect(unsupported.status).toBe(409)
  expect(await unsupported.json()).toMatchObject({ error: 'quota-reset-unsupported' })
  expect((await owner.request('agents/missing/quota/reset', { method: 'POST', body: { requestId } })).status).toBe(404)

  // Fails closed if audit fails, and cleans up the pending receipt so GET returns 404.
  const realAppend = t.host.security.audit.append.bind(t.host.security.audit)
  const auditSpy = vi
    .spyOn(t.host.security.audit, 'append')
    .mockImplementation(event =>
      event.action === 'agent.quota.reset' ? Promise.reject(new Error('audit unavailable')) : realAppend(event),
    )
  const auditFailedRes = await owner.request('agents/codex/quota/reset', { method: 'POST', body: { requestId } })
  expect(auditFailedRes.status).toBe(500)
  expect((await owner.request(`agents/codex/quota/resets/${requestId}`)).status).toBe(404)
  auditSpy.mockRestore()

  // Real reset succeeds, writes strict audit, updates quota, and records done receipt.
  const audited = vi.spyOn(t.host.security.audit, 'append')
  const receipt = await owner.json<QuotaResetReceipt>('agents/codex/quota/reset', { method: 'POST', body: { requestId } })
  expect(receipt).toMatchObject({
    requestId,
    harnessId: 'codex',
    state: 'done',
    outcome: 'reset',
    quota: {
      windows: [
        { kind: 'five-hour', usedPercent: 0 },
        { kind: 'weekly', usedPercent: 0 },
      ],
      state: 'ok',
      resetCredits: { availableCount: 1 },
    },
  })
  const resetAudits = audited.mock.calls.map(([event]) => event).filter(event => event.action === 'agent.quota.reset')
  expect(resetAudits).toHaveLength(1)
  expect(resetAudits[0]).toMatchObject({
    target: 'codex',
    detail: { agentId: 'codex', requestHash: expect.stringMatching(/^[a-f0-9]{64}$/u) },
  })
  expect(JSON.stringify(resetAudits[0])).not.toContain('pass-1')

  // GET receipt works for owner, and rejects other devices or different harnessId with 404.
  expect(await owner.json<QuotaResetReceipt>(`agents/codex/quota/resets/${requestId}`)).toMatchObject({
    requestId,
    harnessId: 'codex',
    state: 'done',
    outcome: 'reset',
  })
  expect((await otherRunner.request(`agents/codex/quota/resets/${requestId}`)).status).toBe(404)
  expect((await owner.request(`agents/other/quota/resets/${requestId}`)).status).toBe(404)

  // Retry with the same requestId returns the same done receipt without sending a second RPC.
  const replayed = await owner.json<QuotaResetReceipt>('agents/codex/quota/reset', { method: 'POST', body: { requestId } })
  expect(replayed).toEqual(receipt)
  const consumeEvents = (await readFile(log, 'utf8'))
    .split('\n')
    .filter(Boolean)
    .map(line => JSON.parse(line) as { event: string })
    .filter(entry => entry.event === 'rate-limit-reset-consume')
  expect(consumeEvents).toHaveLength(1)

  // Reusing requestId on another harness or another device returns 409 request-conflict.
  const wrongHarness = await owner.request('agents/other/quota/reset', { method: 'POST', body: { requestId } })
  expect(wrongHarness.status).toBe(409)
  expect(await wrongHarness.json()).toMatchObject({ error: 'request-conflict' })
  const wrongDevice = await otherRunner.request('agents/codex/quota/reset', { method: 'POST', body: { requestId } })
  expect(wrongDevice.status).toBe(409)
  expect(await wrongDevice.json()).toMatchObject({ error: 'request-conflict' })
})

it('rejects unconfirmed commands and keeps pending receipts across timeouts and restarts', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'latch-host-quota-reset-retry-')))
  cleanups.push(() => rm(root, { recursive: true, force: true }))
  const log = join(root, 'agent.jsonl')
  const limitsFile = join(root, 'limits.json')
  const now = Date.now()
  const baseLimits = {
    rateLimits: {
      limitId: 'codex',
      primary: { usedPercent: 100, windowDurationMins: 300, resetsAt: seconds(now + 2 * HOUR) },
      planType: 'plus',
      rateLimitReachedType: 'rate_limit_reached',
    },
    rateLimitResetCredits: {
      availableCount: 1,
      credits: [{ id: 'pass-1', resetType: 'codexRateLimits', status: 'available', expiresAt: seconds(now + 12 * HOUR) }],
    },
  }
  await writeFile(limitsFile, JSON.stringify({ ...baseLimits, _consumeDelayMs: 30_000 }))
  await mkdir(join(root, 'bin'))
  const command = join(root, 'bin', 'codex')
  await writeFile(
    command,
    `#!/bin/sh\nexport FAKE_ACP_LOG='${log}' FAKE_CODEX_RATE_LIMITS_FILE='${limitsFile}'\nexec '${process.execPath}' '${FAKE_CODEX_APP_SERVER}' "$@"\n`,
  )
  await chmod(command, 0o755)

  // First test unconfirmed command rejection.
  const dataDir0 = join(root, 'data-unconfirmed')
  const workspace0 = join(root, 'workspace-unconfirmed')
  await mkdir(dataDir0, { recursive: true })
  await mkdir(workspace0, { recursive: true })
  const unconfirmedHost = await startTestHost({ demo: false, dataDir: dataDir0, workspaceRoot: workspace0 })
  const owner0 = await unconfirmedHost.enroll({ listener: 'unix' })
  await owner0.confirmedJson('agents', { body: { id: 'codex', name: 'Codex', presetId: 'codex', command, args: [], env: {} } })
  await unconfirmedHost.close()
  const settingsPath = join(dataDir0, 'settings.json')
  const settings = JSON.parse(await readFile(settingsPath, 'utf8'))
  for (const agent of settings.agents) delete agent.confirmedCommand
  await writeFile(settingsPath, JSON.stringify(settings))
  const unconfirmedReopened = await startTestHost({ demo: false, dataDir: dataDir0, workspaceRoot: workspace0 })
  cleanups.push(() => unconfirmedReopened.close())
  const ownerUnconfirmed = await unconfirmedReopened.enroll({ listener: 'unix' })
  const unconfirmedRes = await ownerUnconfirmed.request('agents/codex/quota/reset', {
    method: 'POST',
    body: { requestId: randomUUID() },
  })
  expect(unconfirmedRes.status).toBe(409)
  expect(await unconfirmedRes.json()).toMatchObject({ error: 'harness-unconfirmed' })

  // Signed-out refusal cleans up pending receipt so GET returns 404.
  await mkdir(join(root, 'bin-out'))
  const signedOutCmd = join(root, 'bin-out', 'codex')
  await writeFile(
    signedOutCmd,
    `#!/bin/sh\nexport FAKE_CODEX_LOGGED_OUT=1 FAKE_CODEX_RATE_LIMITS_FILE='${limitsFile}'\nexec '${process.execPath}' '${FAKE_CODEX_APP_SERVER}' "$@"\n`,
  )
  await chmod(signedOutCmd, 0o755)
  const signedOutHost = await startTestHost({ demo: false })
  cleanups.push(() => signedOutHost.close())
  const ownerOut = await signedOutHost.enroll({ listener: 'unix' })
  await ownerOut.confirmedJson('agents', {
    body: { id: 'codex-out', name: 'Codex Out', presetId: 'codex', command: signedOutCmd, args: [], env: {} },
  })
  const outRequestId = randomUUID()
  const outRes = await ownerOut.request('agents/codex-out/quota/reset', {
    method: 'POST',
    body: { requestId: outRequestId },
  })
  expect(outRes.status).toBe(409)
  expect(await outRes.json()).toMatchObject({ error: 'agent-auth-required' })
  expect((await ownerOut.request(`agents/codex-out/quota/resets/${outRequestId}`)).status).toBe(404)

  // Now test timeout -> 202 pending across restart -> retry settles with exact idempotencyKey.
  const dataDir = join(root, 'data-retry')
  const workspace = join(root, 'workspace-retry')
  await mkdir(dataDir, { recursive: true })
  await mkdir(workspace, { recursive: true })
  const t1 = await startTestHost({
    demo: false,
    dataDir,
    workspaceRoot: workspace,
    agentPlugin: (agent, host) =>
      createAcpAgentPlugin(agent, {
        accounts: host.accounts,
        requireConfirmedCommand: true,
        // The program's start has the same limit, and takes seconds on a busy machine.
        requestTimeoutMs: 5_000,
        stopGraceMs: 200,
        log: () => {},
      }),
  })
  const owner1 = await t1.enroll({ listener: 'unix' })
  await owner1.confirmedJson('agents', { body: { id: 'codex', name: 'Codex', presetId: 'codex', command, args: [], env: {} } })
  const requestId = randomUUID()
  const timedOut = await owner1.request('agents/codex/quota/reset', { method: 'POST', body: { requestId } })
  expect(timedOut.status).toBe(504)
  expect(await timedOut.json()).toMatchObject({ error: 'agent-timeout' })

  const pendingRes = await owner1.request(`agents/codex/quota/resets/${requestId}`)
  expect(pendingRes.status).toBe(202)
  expect(await pendingRes.json()).toEqual({ requestId, harnessId: 'codex', state: 'pending' })
  await t1.close()

  // Simulate retry after Host restart using the exact same device credential.
  await writeFile(limitsFile, JSON.stringify(baseLimits))
  const t2 = await startTestHost({ demo: false, dataDir, workspaceRoot: workspace })
  cleanups.push(() => t2.close())
  const auth = { authorization: `Latch-Device ${owner1.credential}` }
  const pendingAfterRestart = await t2.raw('unix', `api/agents/codex/quota/resets/${requestId}`, { headers: auth })
  expect(pendingAfterRestart.status).toBe(202)
  expect(await pendingAfterRestart.json()).toEqual({ requestId, harnessId: 'codex', state: 'pending' })

  const settledRes = await t2.raw('unix', 'api/agents/codex/quota/reset', {
    method: 'POST',
    headers: auth,
    body: { requestId },
  })
  expect(settledRes.status).toBe(200)
  const settled = (await settledRes.json()) as QuotaResetReceipt
  expect(settled).toMatchObject({
    requestId,
    harnessId: 'codex',
    state: 'done',
    outcome: 'reset',
    quota: { windows: [{ kind: 'five-hour', usedPercent: 0 }], resetCredits: { availableCount: 0 } },
  })
  const consumeParams = (await readFile(log, 'utf8'))
    .split('\n')
    .filter(Boolean)
    .map(line => JSON.parse(line) as { event: string; params?: { idempotencyKey?: string } })
    .filter(entry => entry.event === 'rate-limit-reset-consume')
    .map(entry => entry.params?.idempotencyKey)
  expect(consumeParams).toHaveLength(2)
  expect(consumeParams[0]).toBeTruthy()
  expect(consumeParams[0]).toBe(consumeParams[1])
}, 25_000)
