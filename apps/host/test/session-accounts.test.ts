// `POST /tasks/:id/config` with `account`: a session moves to another account of its preset, against the fake Codex
// app-server. Both accounts are bound to temporary directories; nothing reads a person's own Codex home.
import { randomUUID } from 'node:crypto'
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import {
  ownChoice,
  serviceChoice,
  type AgentSettings,
  type AppSnapshot,
  type CustomAgent,
  type HarnessInfo,
  type ProviderSettings,
  type TaskDetail,
} from '@latch-code/protocol'
import { FAKE_ACP_AGENT, FAKE_CODEX_APP_SERVER, startFakeModels } from '@latch-code/testkit'
import { startTestHost, type TestHost } from './helpers/host.ts'

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

async function computer() {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'latch-session-accounts-')))
  cleanups.push(() => rm(root, { recursive: true, force: true }))
  const bin = join(root, 'bin')
  const homeA = join(root, 'home-a')
  const homeB = join(root, 'home-b')
  for (const directory of [bin, homeA, homeB]) await mkdir(directory)
  const command = join(bin, 'codex')
  await writeFile(
    command,
    `#!/bin/sh\nexport FAKE_ACP_LOG='${join(root, 'agent.jsonl')}' FAKE_CODEX_STATE='${join(root, 'threads.json')}'\nexec '${process.execPath}' '${FAKE_CODEX_APP_SERVER}' "$@"\n`,
  )
  await chmod(command, 0o755)
  const options = {
    demo: false,
    dataDir: join(root, 'data'),
    workspaceRoot: join(root, 'project'),
    commandDirectories: () => [bin],
    loginPrograms: (name: string) => (name === 'codex' ? command : undefined),
    detectPreset: (preset: { id: string }) => (preset.id === 'codex' ? { found: true, path: command } : { found: false }),
  }
  let host: TestHost = await startTestHost(options)
  cleanups.push(() => host.close())
  const restart = async () => {
    await host.close()
    host = await startTestHost(options)
    return host
  }
  return { root, homeA, homeB, options, host: () => host, restart }
}

const audit = async (dataDir: string) =>
  (await readFile(join(dataDir, 'audit', 'audit.jsonl'), 'utf8'))
    .trim()
    .split('\n')
    .map(line => JSON.parse(line) as { action: string; detail: Record<string, unknown> })
    .filter(entry => entry.action === 'session.account.changed')

it('moves a session to another account of its preset: checked, audited, with the text record only across stores', async () => {
  const c = await computer()
  let owner = await c.host().enroll({ listener: 'unix' })
  const codex = { presetId: 'codex', command: 'codex', args: [], env: {}, enabled: true, sessions: 'separate' }
  const define = async (name: string, accountDirectory: string) =>
    (await owner.confirmedJson<{ agent: AgentSettings }>('agents', { body: { ...codex, name, accountDirectory } })).agent.id
  const A = await define('Work A', c.homeA)
  const B = await define('Work B', c.homeB)
  await owner.confirmedJson('agents', {
    body: { id: 'plain', name: 'Plain', command: process.execPath, args: [FAKE_ACP_AGENT], env: {}, enabled: true },
  })
  const stores = async () => {
    const harnesses = (await owner.json<{ catalog: { harnesses: HarnessInfo[] } }>('snapshot')).catalog.harnesses
    return Object.fromEntries(harnesses.map(item => [item.id, item]))
  }
  let listed = await stores()
  expect(listed[A]?.capabilities.models.accountSwitch).toBe(true)
  expect(listed['plain']?.capabilities.models.accountSwitch).toBeUndefined()
  expect(listed[A]?.sessionStore).toMatch(/^[0-9a-f]{16}$/u)
  expect(listed[A]?.sessionStore).not.toBe(listed[B]?.sessionStore)
  expect(listed['plain']?.sessionStore).toBeUndefined()
  expect(JSON.stringify(listed)).not.toContain(c.homeA)

  const { sessionId } = await owner.json<{ sessionId: string }>('tasks', {
    method: 'POST',
    body: { harnessId: A, prompt: 'echo one', requestId: randomUUID() },
  })
  const path = `tasks/${sessionId}`
  const detail = () => owner.json<TaskDetail>(path)
  await vi.waitFor(async () => expect((await detail()).summary.status).toBe('idle'), { timeout: 10_000 })
  const option = (await detail()).config!.find(item => item.category === 'model')!
  const move = (account: string, extra: Record<string, unknown> = {}) =>
    owner.request(`${path}/config`, {
      method: 'POST',
      body: { configId: option.id, value: option.currentValue, account, requestId: randomUUID(), ...extra },
    })
  const error = async (response: Response) => ((await response.json()) as { error: string }).error

  const viewer = await c.host().enroll({ listener: 'unix', scopes: ['view'] })
  expect(
    (await viewer.request(`${path}/config`, { method: 'POST', body: { configId: option.id, value: option.currentValue, account: B } }))
      .status,
  ).toBe(403)
  const missing = await move('codex-z')
  expect([missing.status, await error(missing)]).toEqual([400, 'account-invalid'])
  const other = await move('plain')
  expect([other.status, await error(other)]).toEqual([400, 'account-invalid'])
  expect((await owner.confirmed(`agents/${B}`, { method: 'PUT', body: { enabled: false } })).status).toBe(200)
  const off = await move(B)
  expect([off.status, await error(off)]).toEqual([409, 'harness-account-unavailable'])
  expect((await owner.confirmed(`agents/${B}`, { method: 'PUT', body: { enabled: true } })).status).toBe(200)
  expect(await audit(c.options.dataDir)).toEqual([])

  // Another store: a new thread as B, which receives the record with the next message.
  expect((await move(B)).status).toBe(200)
  let current = await detail()
  expect(current.summary).toMatchObject({ harnessId: A, account: B })
  expect(current.messages.at(-1)).toMatchObject({ role: 'system', text: '账号改为 Work B · 带文字记录' })
  expect(await audit(c.options.dataDir)).toEqual([expect.objectContaining({ detail: { sessionId, from: A, to: B, sameStore: false } })])
  await owner.json(`${path}/prompt`, { method: 'POST', body: { prompt: 'echo two', requestId: randomUUID() } })
  await vi.waitFor(async () => expect((await detail()).summary.status).toBe('idle'), { timeout: 10_000 })
  current = await detail()
  const seeded = current.messages.filter(message => message.role === 'user').at(-1)!
  expect(seeded.text).toMatch(/^以下是这个会话在 Work A 上到第 1 轮为止的记录\n<会话记录>/u)
  expect(seeded.text.endsWith('echo two')).toBe(true)
  expect(seeded.accountSeed).toEqual({ from: 'Work A', prefixLength: seeded.text.length - 'echo two'.length })

  // B links its sessions to A's home (as binding it that way would): the two share a store, and a session moves to B
  // and back on one thread, with no record.
  await c.host().close()
  const settingsFile = join(c.options.dataDir, 'settings.json')
  const settings = JSON.parse(await readFile(settingsFile, 'utf8')) as { agents: Array<Record<string, unknown>> }
  for (const agent of settings.agents) if (agent.id === B) agent.sharedSessions = { home: c.homeA }
  await writeFile(settingsFile, JSON.stringify(settings))
  const host = await c.restart()
  owner = await host.enroll({ listener: 'unix' })
  listed = await stores()
  expect(listed[A]?.sessionStore).toBe(listed[B]?.sessionStore)
  expect(listed[B]?.sharedSessions).toBe(true)
  expect(listed[A]?.sharedSessions).toBeUndefined()
  const second = await owner.json<{ sessionId: string }>('tasks', {
    method: 'POST',
    body: { harnessId: A, prompt: 'echo one', requestId: randomUUID() },
  })
  const next = `tasks/${second.sessionId}`
  const read = () => owner.json<TaskDetail>(next)
  await vi.waitFor(async () => expect((await read()).summary.status).toBe('idle'), { timeout: 10_000 })
  const pick = (account: string) =>
    owner.request(`${next}/config`, {
      method: 'POST',
      body: { configId: option.id, value: option.currentValue, account, requestId: randomUUID() },
    })
  expect((await pick(B)).status).toBe(200)
  expect((await read()).messages.at(-1)).toMatchObject({ role: 'system', text: '账号改为 Work B' })
  // As B, the session moves to a service and back to the harness's own login as itself, each move on its own launch.
  const models = await startFakeModels({ replies: [{ text: 'via service' }] })
  cleanups.push(() => models.close())
  const { provider } = await owner.confirmedJson<{ provider: ProviderSettings }>('providers', {
    body: {
      name: 'Service',
      kind: 'openai-responses',
      baseURL: `${models.origin}/v1`,
      apiKey: 'sk-test-account-switch-0123456789',
      models: ['svc-model'],
      defaultModel: 'svc-model',
      confirmOrigin: true,
    },
  })
  const routed = await owner.request(`${next}/config`, {
    method: 'POST',
    body: { configId: option.id, value: serviceChoice({ providerId: provider.id, model: 'svc-model' }), requestId: randomUUID() },
  })
  expect(routed.status).toBe(200)
  expect((await read()).summary).toMatchObject({ account: B, modelRoute: { providerId: provider.id, model: 'svc-model' } })
  const own = await owner.request(`${next}/config`, {
    method: 'POST',
    body: { configId: option.id, value: ownChoice(option.currentValue), account: B, requestId: randomUUID() },
  })
  expect(own.status).toBe(200)
  const onOwn = await read()
  expect(onOwn.summary.account).toBe(B)
  expect(onOwn.summary.modelRoute).toBeUndefined()
  expect((await pick(A)).status).toBe(200)
  const back = await read()
  expect(back.summary.account).toBeUndefined()
  expect(back.messages.at(-1)).toMatchObject({ role: 'system', text: '账号改为 Work A' })
  expect((await audit(c.options.dataDir)).slice(-3).map(entry => entry.detail)).toEqual([
    { sessionId: second.sessionId, from: A, to: B, sameStore: true },
    { sessionId: second.sessionId, from: B, to: B, sameStore: true },
    { sessionId: second.sessionId, from: B, to: A, sameStore: true },
  ])
  await owner.json(`${next}/prompt`, { method: 'POST', body: { prompt: 'echo two', requestId: randomUUID() } })
  await vi.waitFor(async () => expect((await read()).summary.status).toBe('idle'), { timeout: 10_000 })
  const users = (await read()).messages.filter(message => message.role === 'user')
  expect(users.map(message => [message.text, message.accountSeed])).toEqual([
    ['echo one', undefined],
    ['echo two', undefined],
  ])
})

it('refuses a model the other account does not have, and the session stays where it was', async () => {
  const c = await computer()
  const owner = await c.host().enroll({ listener: 'unix' })
  const codex = { presetId: 'codex', command: 'codex', args: [], env: {}, enabled: true, sessions: 'separate' }
  const define = async (name: string, accountDirectory: string) =>
    (await owner.confirmedJson<{ agent: AgentSettings }>('agents', { body: { ...codex, name, accountDirectory } })).agent.id
  const A = await define('Work A', c.homeA)
  const B = await define('Work B', c.homeB)
  const { sessionId } = await owner.json<{ sessionId: string }>('tasks', {
    method: 'POST',
    body: { harnessId: A, prompt: 'echo one', requestId: randomUUID() },
  })
  const detail = () => owner.json<TaskDetail>(`tasks/${sessionId}`)
  await vi.waitFor(async () => expect((await detail()).summary.status).toBe('idle'), { timeout: 10_000 })
  const before = await detail()
  const option = before.config!.find(item => item.category === 'model')!
  const moved = await owner.request(`tasks/${sessionId}/config`, {
    method: 'POST',
    body: { configId: option.id, value: 'no-such-model', account: B, requestId: randomUUID() },
  })
  // Refused by B's own list when the Host has read it; otherwise B's process does not land on it and the move is undone.
  expect([400, 409]).toContain(moved.status)
  const after = await detail()
  expect(after.summary.account).toBeUndefined()
  expect(after.config!.find(item => item.category === 'model')!.currentValue).toBe(option.currentValue)
  expect(after.messages.filter(message => message.role === 'system' && message.text.startsWith('账号改为'))).toEqual([])
})

it('uses a cached target catalogue to switch accounts and thinking levels without cold-starting before the next prompt', async () => {
  const c = await computer()
  const owner = await c.host().enroll({ listener: 'unix' })
  const codex = { presetId: 'codex', command: 'codex', args: [], env: {}, enabled: true, sessions: 'separate' }
  const define = async (name: string, accountDirectory: string) =>
    (await owner.confirmedJson<{ agent: AgentSettings }>('agents', { body: { ...codex, name, accountDirectory } })).agent.id
  const A = await define('Work A', c.homeA)
  const B = await define('Work B', c.homeB)
  // Populate B's catalogue first, as the composer does in normal use.
  expect((await owner.request(`agents/${B}/catalogue`, { method: 'POST', body: { auto: false } })).status).toBe(200)

  const { sessionId } = await owner.json<{ sessionId: string }>('tasks', {
    method: 'POST',
    body: { harnessId: A, prompt: 'echo one', requestId: randomUUID() },
  })
  const path = `tasks/${sessionId}`
  const detail = () => owner.json<TaskDetail>(path)
  await vi.waitFor(async () => expect((await detail()).summary.status).toBe('idle'), { timeout: 10_000 })
  const logLines = async () =>
    (await readFile(join(c.root, 'agent.jsonl'), 'utf8'))
      .trim()
      .split('\n')
      .filter(Boolean)
      .map(line => JSON.parse(line) as { event: string; method?: string; params?: Record<string, unknown>; codexHome?: string })
  const startsBefore = (await logLines()).filter(entry => entry.event === 'start').length

  const moved = await owner.request(`${path}/config`, {
    method: 'POST',
    body: { configId: 'model', value: 'gpt-fake-mini', account: B, requestId: randomUUID() },
  })
  expect(moved.status, await moved.clone().text()).toBe(200)
  const thinking = (await detail()).config?.find(item => item.category === 'thought_level')
  expect(thinking?.options.map(item => item.value)).toContain('medium')
  const setLevel = await owner.request(`${path}/config`, {
    method: 'POST',
    body: { configId: thinking!.id, value: 'medium', requestId: randomUUID() },
  })
  expect(setLevel.status, await setLevel.clone().text()).toBe(200)
  expect((await detail()).config?.find(item => item.category === 'thought_level')?.currentValue).toBe('medium')
  // Neither the account switch nor the thinking change spawned B yet.
  expect((await logLines()).filter(entry => entry.event === 'start')).toHaveLength(startsBefore)

  await owner.json(`${path}/prompt`, { method: 'POST', body: { prompt: 'echo two', requestId: randomUUID() } })
  await vi.waitFor(async () => expect((await detail()).summary.status).toBe('idle'), { timeout: 10_000 })
  const entries = await logLines()
  const turn = entries.filter(entry => entry.event === 'recv' && entry.method === 'turn/start').at(-1)!
  expect(turn.params).toMatchObject({ model: 'gpt-fake-mini', effort: 'medium' })
})

it('keeps shared-store account changes in place and requires a confirmed switch for independent stores', async () => {
  const c = await computer()
  const homeC = join(c.root, 'home-c')
  await mkdir(homeC)
  let owner = await c.host().enroll({ listener: 'unix' })
  const codex = { presetId: 'codex', command: 'codex', args: [], env: {}, enabled: true, sessions: 'separate' }
  const define = async (name: string, accountDirectory: string) =>
    (await owner.confirmedJson<{ agent: AgentSettings }>('agents', { body: { ...codex, name, accountDirectory } })).agent.id
  const A = await define('Work A', c.homeA)
  const B = await define('Work B', c.homeB)
  const C = await define('Separate C', homeC)
  await owner.confirmedJson('agents', {
    body: { id: 'plain', name: 'Plain', command: process.execPath, args: [FAKE_ACP_AGENT], env: {}, enabled: true },
  })
  // Link B to A's session store (sharedSessions); C remains an independent store.
  await c.host().close()
  const settingsFile = join(c.options.dataDir, 'settings.json')
  const settings = JSON.parse(await readFile(settingsFile, 'utf8')) as { agents: Array<Record<string, unknown>> }
  for (const agent of settings.agents) if (agent.id === B) agent.sharedSessions = { home: c.homeA }
  await writeFile(settingsFile, JSON.stringify(settings))
  const host = await c.restart()
  owner = await host.enroll({ listener: 'unix' })

  const created = await owner.json<CustomAgent>('custom-agents', {
    method: 'POST',
    body: {
      requestId: randomUUID(),
      name: '专业 Reviewer',
      description: '代码审阅',
      harnessId: A,
      mode: 'agent',
      instructions: '只报真实问题',
      skills: [],
    },
  })
  // An unconfirmed change to another session store or Harness is refused.
  const toSeparate = await owner.request(`custom-agents/${created.id}`, {
    method: 'PATCH',
    body: { requestId: randomUUID(), baseRevision: created.revision, harnessId: C },
  })
  expect(toSeparate.status).toBe(409)
  expect(await toSeparate.json()).toMatchObject({ error: 'agent-harness-fixed' })
  const toOtherHarness = await owner.request(`custom-agents/${created.id}`, {
    method: 'PATCH',
    body: { requestId: randomUUID(), baseRevision: created.revision, harnessId: 'plain' },
  })
  expect(toOtherHarness.status).toBe(409)
  expect(await toOtherHarness.json()).toMatchObject({ error: 'agent-harness-fixed' })
  // A disabled shared-store account is refused until re-enabled.
  expect((await owner.confirmed(`agents/${B}`, { method: 'PUT', body: { enabled: false } })).status).toBe(200)
  const toDisabled = await owner.request(`custom-agents/${created.id}`, {
    method: 'PATCH',
    body: { requestId: randomUUID(), baseRevision: created.revision, harnessId: B },
  })
  expect(toDisabled.status).toBe(409)
  expect(await toDisabled.json()).toMatchObject({ error: 'agent-harness-fixed' })
  expect((await owner.confirmed(`agents/${B}`, { method: 'PUT', body: { enabled: true } })).status).toBe(200)

  // Start the Agent's personal chat on A, then switch both the Agent definition and its idle chat to shared-store B.
  const { sessionId } = await owner.json<{ sessionId: string }>('tasks', {
    method: 'POST',
    body: { customAgentId: created.id, prompt: 'echo review', requestId: randomUUID() },
  })
  const chatPath = `tasks/${sessionId}`
  const readChat = () => owner.json<TaskDetail>(chatPath)
  await vi.waitFor(async () => expect((await readChat()).summary.status).toBe('idle'), { timeout: 10_000 })
  const modelOpt = (await readChat()).config!.find(item => item.category === 'model')!

  // Moving the personal chat to separate-store account C is refused on the Host.
  const separateChatMove = await owner.request(`${chatPath}/config`, {
    method: 'POST',
    body: { configId: modelOpt.id, value: modelOpt.currentValue, account: C, requestId: randomUUID() },
  })
  expect(separateChatMove.status).toBe(409)
  expect(await separateChatMove.json()).toMatchObject({ error: 'account-switch-unsupported' })

  // Switching the saved Agent to ready shared-store account B succeeds and updates its harnessId.
  const patched = await owner.json<CustomAgent>(`custom-agents/${created.id}`, {
    method: 'PATCH',
    body: { requestId: randomUUID(), baseRevision: created.revision, harnessId: B },
  })
  expect(patched).toMatchObject({ id: created.id, harnessId: B, revision: created.revision + 1 })

  // Moving the idle personal chat to shared-store account B stays on one thread with no carried text record.
  const sharedChatMove = await owner.request(`${chatPath}/config`, {
    method: 'POST',
    body: { configId: modelOpt.id, value: modelOpt.currentValue, account: B, requestId: randomUUID() },
  })
  expect(sharedChatMove.status).toBe(200)
  const movedChat = await readChat()
  expect(movedChat.summary).toMatchObject({ harnessId: A, account: B })
  expect(movedChat.messages.at(-1)).toMatchObject({ role: 'system', text: '账号改为 Work B' })
  const moved = await owner.json<CustomAgent>(`custom-agents/${created.id}`, {
    method: 'PATCH',
    body: { requestId: randomUUID(), baseRevision: patched.revision, harnessId: C, switchHarness: true },
  })
  expect(moved.harnessId).toBe(C)
  expect((await owner.json<AppSnapshot>('snapshot')).agentChats?.[created.id]).toMatchObject({
    state: 'empty',
    carryContextFrom: sessionId,
    history: [{ sessionId, fromHarnessId: B, toHarnessId: C }],
  })
})
