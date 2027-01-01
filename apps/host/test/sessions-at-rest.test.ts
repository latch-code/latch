// A Host whose external sessions stay in memory only while something uses them: a person's day comes out as on one that
// keeps them all, no row is read at once on the way, and nothing of a session nobody reads is kept.
import { randomUUID } from 'node:crypto'
import { access, mkdtemp, readFile, realpath, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { briefBlocking, onBlocking, sessionLogName } from '@latch-code/core/node-kit'
import { createAcpAgentPlugin, type AcpAgentOptions } from '@latch-code/harness-acp'
import { HISTORY_TAIL_TURNS, type AttachmentRef, type Message, type SearchResults, type TaskDetail } from '@latch-code/protocol'
import { collectGarbage, FAKE_ACP_AGENT, readStoredSession, type TestDevice } from '@latch-code/testkit'
import { startTestHost, type TestHost } from './helpers/host.ts'

const cleanups: Array<() => Promise<unknown>> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

const SLOW = { timeout: 15_000, interval: 10 }
const NOTHING = { bytes: 0, graceMs: 2 }

/** Counts from here on how often rows at rest were read by somebody who did not wait for them. */
function readsAtOnce(): () => number {
  const brief = () => briefBlocking().get('store.load.now')?.count ?? 0
  const before = brief()
  let long = 0
  const stop = onBlocking(({ label }) => void (label === 'store.load.now' && long++))
  cleanups.push(async () => stop())
  return () => brief() - before + long
}

interface Store {
  isLoaded(id: string): boolean
  loadRows(...args: unknown[]): Promise<void>
}

/** A Host with one agent, whose driver keeps as many rows as `rowMemory` says. `restart` opens the same data again. */
async function computer(rowMemory?: AcpAgentOptions['rowMemory']) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'latch-at-rest-')))
  cleanups.push(() => rm(root, { recursive: true, force: true }))
  const options = {
    dataDir: join(root, 'data'),
    workspaceRoot: join(root, 'workspace'),
    agentPlugin: (agent: Parameters<typeof createAcpAgentPlugin>[0]) =>
      createAcpAgentPlugin(agent, { stopGraceMs: 100, cancelGraceMs: 500, log: () => {}, ...(rowMemory ? { rowMemory } : {}) }),
  }
  let host: TestHost = await startTestHost(options)
  cleanups.push(() => host.close())
  let owner = await host.enroll({ listener: 'unix' })
  await owner.confirmedJson('agents', {
    body: {
      id: 'fake',
      name: 'Fake',
      command: process.execPath,
      args: [FAKE_ACP_AGENT],
      env: { FAKE_ACP_STATE: join(root, 'agent.json'), FAKE_ACP_CAPS: 'resume,steer,fork,close,delete' },
    },
  })
  const detail = (id: string) => owner.json<TaskDetail>(`tasks/${id}`)
  const until = (id: string, ready: (detail: TaskDetail) => boolean) =>
    vi.waitFor(async () => {
      const now = await detail(id)
      if (!ready(now)) throw new Error(`${now.summary.status}: ${now.messages.map(({ role, text }) => `${role} ${text}`).join(' | ')}`)
      return now
    }, SLOW)
  const settled = (id: string) => until(id, ({ summary }) => summary.status !== 'running' && summary.status !== 'waiting-approval')
  /** Also what its replies wrote is known, which takes a moment after a turn. */
  const complete = (id: string) =>
    until(id, ({ messages, fileChanges }) => !fileChanges && !messages.some(message => message.outputsPending))
  return {
    root,
    detail,
    until,
    settled,
    complete,
    host: () => host,
    owner: (): TestDevice => owner,
    /** The driver's own store. */
    store: () => (host.host.bridge as unknown as { entries: Map<string, { bridge: { store: Store } }> }).entries.get('fake')!.bridge.store,
    async start(prompt: string, more: Record<string, unknown> = {}) {
      const { sessionId } = await owner.confirmedJson<{ sessionId: string }>('tasks', {
        body: { prompt, requestId: randomUUID(), mode: 'agent', harnessId: 'fake', workspaceId: 'default', ...more },
      })
      return sessionId
    },
    send: (id: string, prompt: string, more: Record<string, unknown> = {}) =>
      owner.json(`tasks/${id}/prompt`, { body: { prompt, requestId: randomUUID(), ...more } }),
    async restart(meanwhile?: () => Promise<void>) {
      await host.close()
      await meanwhile?.()
      host = await startTestHost(options)
      owner = await host.enroll({ listener: 'unix' })
    },
  }
}
type Computer = Awaited<ReturnType<typeof computer>>

/** What a client that takes changes is sent of one session. */
async function reader(device: TestDevice, sessionId: string) {
  const controller = new AbortController()
  const response = await device.request(`events?sessionId=${sessionId}&history=tail`, {
    signal: controller.signal,
    headers: { 'x-latch-state': 'delta-v2' },
  })
  expect(response.status).toBe(200)
  const frames: Array<{ type?: string }> = []
  const consumed = (async () => {
    let text = ''
    const decoder = new TextDecoder()
    for await (const chunk of response.body!) {
      const blocks = (text += decoder.decode(chunk, { stream: true })).split('\n\n')
      text = blocks.pop()!
      for (const block of blocks) {
        const data = block.split('\n').find(line => line.startsWith('data: '))
        if (data) frames.push(JSON.parse(data.slice(6)) as { type?: string })
      }
    }
  })().catch(error => {
    if (!controller.signal.aborted) throw error
  })
  return {
    frames,
    types: () => frames.map(({ type }) => type),
    async close() {
      controller.abort()
      await consumed
    },
  }
}

const atRest = (c: Computer, id: string) => vi.waitFor(() => expect(c.store().isLoaded(id)).toBe(false), SLOW)

/** What a person and an agent do in a day, and what is on disk after it: what names a moment or a thing is left out. */
async function day(rowMemory?: AcpAgentOptions['rowMemory']): Promise<unknown> {
  const c = await computer(rowMemory)
  const main = await c.start('echo one')
  await c.settled(main)
  await c.send(main, 'subagent late')
  await c.settled(main)

  const steered = await c.start('steerable')
  await c.until(steered, ({ liveText }) => liveText.includes('working'))
  await c.send(steered, 'look there', { steer: true })
  await c.settled(steered)

  const asked = await c.start('permission')
  const { approvals } = await c.until(asked, detail => detail.approvals.length > 0)
  await c.owner().json(`approvals/${approvals[0]!.id}`, { body: { decision: 'allow', requestId: randomUUID() } })
  await c.settled(asked)

  const stopped = await c.start('hang')
  await c.until(stopped, ({ messages }) => messages.some(message => message.role === 'tool'))
  await c.owner().json(`tasks/${stopped}/cancel`, { body: { requestId: randomUUID() } })
  await c.settled(stopped)

  await c.owner().json(`tasks/${main}`, { method: 'PATCH', body: { title: 'the first' } })
  await c.owner().json(`tasks/${steered}`, { method: 'PATCH', body: { archived: true } })
  const upToMessageId = (await c.detail(main)).messages.findLast(({ role }) => role === 'assistant')!.id
  const fork = await c.start('echo on from there', { forkOf: { taskId: main, upToMessageId } })
  await c.settled(fork)
  await c.owner().json(`tasks/${asked}`, { method: 'DELETE' })

  const broken = await c.start('hang')
  await c.until(broken, ({ messages }) => messages.some(message => message.role === 'tool'))
  const before = await c.complete(main)
  await Promise.all([steered, stopped, fork].map(c.complete))
  await c.restart()
  expect((await c.detail(main)).messages).toEqual(before.messages)
  await c.send(main, 'echo after')
  await c.settled(main)
  await c.complete(main)
  const shown = await Promise.all([main, steered, stopped, fork, broken].map(c.detail))
  await c.host().close()
  const sessions = join(c.root, 'data', 'harnesses', 'fake', 'acp-store', 'sessions')
  const files = (await readdir(sessions)).filter(name => name.endsWith('.jsonl'))
  expect(files).toHaveLength(5)
  const stored = await Promise.all(files.map(async name => (await readStoredSession(join(sessions, name))).task as { messages: Message[] }))
  for (const { messages } of shown)
    expect(
      stored.some(
        task =>
          task.messages.length === messages.length
          && task.messages.every(({ id, text }, at) => messages[at]!.id === id && messages[at]!.text === text),
      ),
    ).toBe(true)
  const names = new Map<string, string>()
  const plain = JSON.stringify({
    shown,
    stored: shown.map(({ messages }) => stored.find(task => task.messages[0]!.id === messages[0]!.id)),
  })
    .replaceAll(c.root, '')
    .replaceAll(/\d{4}-\d\d-\d\dT[\d:.]+Z/gu, 'then')
    .replaceAll(/"(activeMs|waitMs|revision|cursor)":\d+/gu, '"$1":0')
    .replaceAll(
      /[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}|[0-9a-f]{64}/gu,
      id => names.get(id) ?? (names.set(id, `#${names.size}`), names.get(id)!),
    )
  return JSON.parse(plain)
}

it('comes through a day with nothing kept in memory as with everything kept, and reads no row at once', async () => {
  const counted = readsAtOnce()
  const kept = await day()
  expect(await day(NOTHING)).toEqual(kept)
  expect(counted()).toBe(0)
}, 60_000)

/** A session of more turns than a reader gets at first, in a Host started since. */
async function longSession(c: Computer): Promise<string> {
  const id = await c.start('echo turn 0')
  await c.settled(id)
  for (let turn = 1; turn <= HISTORY_TAIL_TURNS; turn++) {
    await c.send(id, `echo turn ${turn}`)
    await c.settled(id)
  }
  await c.restart()
  await atRest(c, id)
  return id
}

it('opens, pages, searches and streams a session at rest without reading it at once, and shows a reader only what changed', async () => {
  const c = await computer(NOTHING)
  const id = await longSession(c)
  const counted = readsAtOnce()
  const loads = vi.spyOn(c.store(), 'loadRows')
  const search = await c.owner().json<SearchResults>('search', { body: { q: 'turn 7' } })
  expect(search.hits.length).toBeGreaterThan(0)
  await c.owner().json('snapshot')
  expect(loads).not.toHaveBeenCalled()

  const tail = () => c.owner().json<TaskDetail>(`tasks/${id}?history=tail`)
  const first = await tail()
  expect(first.history!.start).toBeGreaterThan(0)
  await atRest(c, id)
  await c.owner().json(`tasks/${id}/history?before=${first.history!.cursor}`)
  await atRest(c, id)
  expect((await tail()).history).toEqual(first.history)

  const stream = await reader(c.owner(), id)
  await c.owner().json(`tasks/${id}`, { method: 'PATCH', body: { title: 'renamed' } })
  await vi.waitFor(() => expect(stream.types()).toContain('task-state'), SLOW)
  await atRest(c, id)
  await c.send(id, 'echo at last')
  await c.settled(id)
  await vi.waitFor(() => expect(JSON.stringify(stream.frames)).toContain('at last'), SLOW)
  expect(stream.types().filter(type => type === 'task-state')).toHaveLength(1)
  await stream.close()
  expect(counted()).toBe(0)
}, 60_000)

it('keeps nothing of a session that was listed, opened, paged, searched, streamed and closed', async () => {
  const c = await computer(NOTHING)
  const id = await longSession(c)
  const read = async () => {
    const { messages } = await c.host().host.bridge.detail(id)
    await c.owner().json(`tasks/${id}`)
    const { history } = await c.owner().json<TaskDetail>(`tasks/${id}?history=tail`)
    await c.owner().json(`tasks/${id}/history?before=${history!.cursor}`)
    await c.owner().json('search', { body: { q: 'turn' } })
    const stream = await reader(c.owner(), id)
    await c.owner().json(`tasks/${id}`, { method: 'PATCH', body: { title: 'renamed' } })
    await vi.waitFor(() => expect(stream.types()).toContain('task-state'), SLOW)
    await stream.close()
    return messages.map(message => new WeakRef(message))
  }
  const rows = await read()
  await atRest(c, id)
  await vi.waitFor(async () => {
    await collectGarbage()
    expect(rows.filter(row => row.deref())).toHaveLength(0)
  }, SLOW)
}, 60_000)

it('removes at start the files it can tell no message needs, and keeps those of a message and of a session it cannot read', async () => {
  const c = await computer(NOTHING)
  const upload = async (name: string) => {
    const metadata = { requestId: randomUUID(), name, size: 5, selection: { harnessId: 'fake' } }
    const response = await c.owner().request('attachments', {
      method: 'POST',
      headers: {
        'content-type': 'application/octet-stream',
        'x-latch-attachment': Buffer.from(JSON.stringify(metadata)).toString('base64url'),
      },
      rawBody: Buffer.from('notes'),
    })
    expect(response.status).toBe(201)
    return ((await response.json()) as { attachment: AttachmentRef }).attachment.id
  }
  const [unsent, named, unread] = [await upload('a.txt'), await upload('b.txt'), await upload('c.txt')]
  const plain = await c.start('echo one')
  const attached = await c.start('echo two', { attachmentIds: [named] })
  const broken = await c.start('echo three', { attachmentIds: [unread] })
  for (const id of [plain, attached, broken]) {
    await c.settled(id)
    await c.complete(id)
  }
  const files = join(c.root, 'data', 'attachments')
  await c.restart(async () => {
    // As when the Host stopped after the message was written and before its file was the session's.
    const index = JSON.parse(await readFile(join(files, 'index.json'), 'utf8')) as {
      entries: Record<string, { taskId?: string; claim?: unknown; createdAt: number }>
    }
    for (const [id, sessionId] of [
      [unsent, plain],
      [named, attached],
      [unread, broken],
    ] as const) {
      const entry = index.entries[id]!
      if (entry.taskId) await rename(join(files, sessionId, id), join(files, '_drafts', id))
      delete entry.taskId
      entry.claim = { requestId: randomUUID(), sessionId }
      // Long enough ago to be given up.
      entry.createdAt = 0
    }
    await writeFile(join(files, 'index.json'), JSON.stringify(index))
    const log = join(c.root, 'data', 'harnesses', 'fake', 'acp-store', 'sessions', sessionLogName(broken))
    await writeFile(log, (await readFile(log, 'utf8')).replace('"role":"user"', '"role":"usir"'))
  })
  const there = (...path: string[]) =>
    access(join(files, ...path)).then(
      () => true,
      () => false,
    )
  expect({
    unsent: await there('_drafts', unsent),
    named: await there(attached, named),
    unread: await there('_drafts', unread),
  }).toEqual({ unsent: false, named: true, unread: true })
})
