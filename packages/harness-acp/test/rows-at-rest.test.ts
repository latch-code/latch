import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { sessionLogName } from '@latch-code/core/node-kit'
import type { DriverTaskDetail } from '@latch-code/protocol'
import type { Bridge, RowSelection } from '@latch-code/sdk'
import { collectGarbage } from '@latch-code/testkit'
import { createAcpStore, type AcpStore } from '../src/store.ts'
import { readsAtOnce } from './helpers/at-rest.ts'
import { assistantText, fakeAgent, settled, systemText, until } from './helpers/fake-bridge.ts'

/** Nothing stays in memory but what is in use. */
const NOTHING = { rowMemory: { bytes: 0, graceMs: 5 } }
const storeOf = (bridge: Bridge) => (bridge as unknown as { store: AcpStore }).store
const atRest = (bridge: Bridge, id: string) =>
  vi.waitFor(() => expect(storeOf(bridge).isLoaded(id)).toBe(false), { timeout: 10_000, interval: 5 })

it('gives of a session on disk what it gives of one in memory, and reads nothing of it at once', async () => {
  const fixture = await fakeAgent({ FAKE_ACP_CONFIG: 'options' }, NOTHING)
  const first = await fixture.open()
  const id = await fixture.start(first, 'echo one')
  await settled(first, id)
  for (const prompt of ['fixed', 'subagent late', 'plan']) {
    await fixture.prompt(first, id, prompt)
    await settled(first, id)
  }
  const { messages } = await first.detail(id)
  await first.close()

  const bridge = await fixture.open()
  const counted = readsAtOnce()
  const reads: Record<string, () => Promise<unknown>> = {
    summary: () => bridge.taskSummary!(id),
    list: () => bridge.listTasks(),
    head: () => bridge.taskHead!(id),
    text: () => bridge.conversationText!(id, 'all', true),
    message: () => bridge.taskMessage!(id, 1),
    latest: () => bridge.taskMessage!(id, 'latest'),
    missing: () => bridge.taskMessage!(id, messages.length),
    detail: () => bridge.detail(id),
  }
  const selections: RowSelection[] = [
    'last-turn',
    'first-user',
    'inputs',
    'spoken',
    'all',
    { recentDirectTurns: 2 },
    { requestId: messages[0]!.requestId! },
    { id: messages.at(-1)!.id },
  ]
  for (const selection of selections) reads[JSON.stringify(selection)] = () => bridge.taskRows!(id, selection)
  const resting: Record<string, unknown> = {}
  for (const [name, read] of Object.entries(reads)) {
    await atRest(bridge, id)
    resting[name] = await read()
  }
  const { rows } = bridge as unknown as { rows: { using<T>(id: string, work: () => Promise<T>): Promise<T> } }
  await rows.using(id, async () => {
    for (const [name, read] of Object.entries(reads)) {
      expect(storeOf(bridge).isLoaded(id)).toBe(true)
      expect({ [name]: resting[name] }).toEqual({ [name]: await read() })
    }
  })
  expect((resting.detail as DriverTaskDetail).messages).toEqual(messages)
  expect((resting.detail as DriverTaskDetail).plan).toBeDefined()
  expect((resting.head as DriverTaskDetail).plan).toEqual((resting.detail as DriverTaskDetail).plan)
  expect(counted()).toBe(0)
})

it('changes an option of a session on disk without writing its rows, and takes its next turn as before', async () => {
  const fixture = await fakeAgent({ FAKE_ACP_CONFIG: 'options', FAKE_ACP_CAPS: 'resume' }, NOTHING)
  const first = await fixture.open()
  const id = await fixture.start(first, 'echo one')
  await settled(first, id)
  await first.close()

  const bridge = await fixture.open()
  const counted = readsAtOnce()
  const log = () => readFile(join(fixture.dataDir, 'acp-store', 'sessions', sessionLogName(id)), 'utf8')
  const before = await log()
  await bridge.setConfig!(id, 'model', 'large')
  const added = (await log()).slice(before.length)
  expect(added).toContain('"currentValue":"large"')
  expect(added).not.toContain('["b"')
  await fixture.prompt(bridge, id, 'echo two')
  const detail = await settled(bridge, id)
  expect(detail.summary.model).toBe('Large')
  expect(assistantText(detail)).toMatch(/one.*two/s)
  expect(counted()).toBe(0)
})

it('loads after a crash the session whose turn it broke off, and no other', async () => {
  const fixture = await fakeAgent({}, NOTHING)
  const first = await fixture.open()
  const ids: string[] = []
  for (const prompt of ['echo one', 'echo two', 'echo three']) {
    ids.push(await fixture.start(first, prompt))
    await settled(first, ids.at(-1)!)
  }
  await first.close()
  const [broken, ...others] = ids as [string, ...string[]]
  const store = createAcpStore(fixture.dataDir)
  const state = await store.load()
  state.tasks[broken]!.summary.status = 'running'
  await store.loadRows(state.tasks[broken]!)
  state.tasks[broken]!.messages.push({ id: 'cut', role: 'user', text: 'cut off', requestId: 'cut' })
  await store.commit(state, broken)
  await store.close()

  const bridge = await fixture.open()
  const loads = vi.spyOn(storeOf(bridge), 'loadRows')
  for (const id of others) expect(storeOf(bridge).isLoaded(id)).toBe(false)
  expect(systemText(await bridge.detail(broken))).toContain('重启')
  await atRest(bridge, broken)
  expect(loads.mock.calls.filter(([task]) => others.includes(task.summary.id))).toEqual([])
})

it('says of a session on disk whether a message has attachments, and which checklist is the current one, without reading it', async () => {
  const fixture = await fakeAgent({}, NOTHING)
  const first = await fixture.open()
  const plain = await fixture.start(first, 'echo one')
  const attached = await fixture.start(first, 'echo two')
  for (const id of [plain, attached]) await settled(first, id)
  await first.close()
  const store = createAcpStore(fixture.dataDir)
  const state = await store.load()
  await store.loadRows(state.tasks[attached]!)
  const ref = { id: 'a'.repeat(22), name: 'a.txt', mime: 'text/plain' as const, kind: 'text' as const, size: 1, sha256: 'a'.repeat(64) }
  const plan = [{ content: 'Look', priority: 'medium' as const, status: 'completed' as const }]
  state.tasks[attached]!.messages.push({ id: 'file', role: 'user', text: '', requestId: 'file', attachments: [ref], turn: { plan } })
  await store.commit(state, attached)
  await store.close()

  const bridge = await fixture.open()
  const { mayHaveAttachments } = bridge as unknown as { mayHaveAttachments(id: string): boolean }
  expect([plain, attached].map(id => mayHaveAttachments.call(bridge, id))).toEqual([false, true])
  expect((await bridge.taskHead!(attached)).plan).toEqual(plan)
  expect((await bridge.taskHead!(plain)).plan).toBeUndefined()
  expect([plain, attached].map(id => storeOf(bridge).isLoaded(id))).toEqual([false, false])
})

it('keeps a session in memory while it works, while somebody reads it and while it waits for the disk', async () => {
  const fixture = await fakeAgent({}, NOTHING)
  const bridge = await fixture.open()
  const id = await fixture.start(bridge, 'hang')
  await until(bridge, id, detail => detail.messages.some(message => message.role === 'tool'))
  const { rows } = bridge as unknown as { rows: { letGo(): boolean } }
  expect(rows.letGo()).toBe(true)
  expect(storeOf(bridge).isLoaded(id)).toBe(true)
  await bridge.cancel(id)
  await settled(bridge, id)
})

it('lets go of the longest unused sessions first, and of no more than the limit asks', async () => {
  let now = 0
  const fixture = await fakeAgent({}, { rowMemory: { bytes: 0, graceMs: 1_000 } })
  const first = await fixture.open()
  const ids: string[] = []
  for (const prompt of ['echo one', 'echo two', 'echo three']) ids.push(await fixture.start(first, prompt))
  for (const id of ids) await settled(first, id)
  await first.close()
  const bridge = await fixture.open({ clock: () => now })
  const { rows, context } = bridge as unknown as {
    rows: { letGo(): boolean }
    context: { limits: { rowMemory: { bytes: number } } }
  }
  for (const id of ids.toReversed()) {
    await bridge.detail(id)
    now += 1_000
  }
  await bridge.detail(ids[1]!)
  context.limits.rowMemory.bytes = Math.max(...storeOf(bridge).sizes().values()) * 2
  expect(rows.letGo()).toBe(false)
  expect(ids.map(id => storeOf(bridge).isLoaded(id))).toEqual([true, true, false])
  context.limits.rowMemory.bytes = 0
  // The one read just now stays.
  expect(rows.letGo()).toBe(true)
  expect(ids.map(id => storeOf(bridge).isLoaded(id))).toEqual([false, true, false])
})

it('keeps nothing of a session it let go, and takes up again the rows a reader still has', async () => {
  const fixture = await fakeAgent({}, NOTHING)
  const first = await fixture.open()
  const id = await fixture.start(first, 'echo one')
  await settled(first, id)
  await first.close()
  const bridge = await fixture.open()
  // In a function of its own, whose variables are gone when it returns.
  const readTwice = async () => {
    const { messages } = await bridge.detail(id)
    await atRest(bridge, id)
    expect((await bridge.detail(id)).messages[0]).toBe(messages[0])
    return new WeakRef(messages[0]!)
  }
  const row = await readTwice()
  await atRest(bridge, id)
  await collectGarbage()
  expect(row.deref()).toBeUndefined()
})

it('holds back a session whose file was damaged after the start, and leaves the others alone', async () => {
  const fixture = await fakeAgent({}, NOTHING)
  const first = await fixture.open()
  const ids: string[] = []
  for (const prompt of ['echo one', 'echo two']) {
    ids.push(await fixture.start(first, prompt))
    await settled(first, ids.at(-1)!)
  }
  await first.close()
  const bridge = await fixture.open()
  const file = join(fixture.dataDir, 'acp-store', 'sessions', sessionLogName(ids[0]!))
  await writeFile(file, (await readFile(file, 'utf8')).replace('"role":"assistant"', '"role":"assistent"'))
  await expect(bridge.detail(ids[0]!)).rejects.toMatchObject({ code: 'store-corrupt' })
  await expect(bridge.detail(ids[0]!)).rejects.toMatchObject({ code: 'task-not-found' })
  expect((await bridge.listTasks()).map(({ id }) => id)).toEqual([ids[1]])
  expect(assistantText(await bridge.detail(ids[1]!))).toContain('two')
})
