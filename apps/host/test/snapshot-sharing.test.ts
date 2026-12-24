import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { afterEach, describe, expect, it } from 'vitest'
import type { AppSnapshot, TaskSummary } from '@latch-code/protocol'
import type { Bridge } from '@latch-code/sdk'
import type { TestDevice } from '@latch-code/testkit'
import { briefBlocking, onBlocking } from '@latch-code/core/node-kit'
import { createOfflineTicket } from '../src/auth.ts'
import { startTestHost } from './helpers/host.ts'

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>(done => {
    resolve = done
  })
  return { promise, resolve }
}

/** A Host with one driver whose next listing waits for the test, holding what it read when it began. */
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'latch-snapshot-'))
  cleanups.push(() => rm(root, { recursive: true, force: true }))
  const dataDir = join(root, 'data')
  const at = new Date(Math.floor(Date.now() / 60_000) * 60_000).toISOString()
  const sessions: TaskSummary[] = [
    { harnessId: 'shared-list', id: 'one', title: 'One', status: 'idle', updatedAt: at },
    { harnessId: 'shared-list', id: 'two', title: 'Two', status: 'idle', updatedAt: at },
  ]
  let notify: (sessionId?: string) => void = () => {}
  let held: { entered: () => void; release: Promise<void> } | undefined
  const bridge: Bridge = {
    async start() {},
    async close() {},
    async listTasks() {
      const listing = structuredClone(sessions)
      const hold = held
      held = undefined
      if (hold) {
        hold.entered()
        await hold.release
      }
      return listing
    },
    async taskSummary(sessionId) {
      const found = sessions.find(session => session.id === sessionId)
      return found && structuredClone(found)
    },
    async detail(sessionId) {
      const summary = sessions.find(session => session.id === sessionId)
      if (!summary) throw new Error('Not found')
      return { summary: structuredClone(summary), messages: [], approvals: [], liveText: '', cursor: 1 }
    },
    async createTask() {
      throw new Error('Unused fixture operation')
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
  const { code } = await createOfflineTicket(join(dataDir, 'auth'))
  const t = await startTestHost({
    dataDir,
    demo: false,
    harnessId: 'shared-list',
    plugins: [
      {
        id: 'shared-list-driver',
        name: 'Shared listing fixture',
        version: '1',
        description: 'Driver whose listing the test holds',
        activate(ctx) {
          ctx.registerHarness({ id: 'shared-list', name: 'Shared list', version: '1', create: () => bridge })
        },
      },
    ],
  })
  cleanups.push(() => t.close())
  const device: TestDevice = await t.enroll({ listener: 'unix', offlineCode: code })
  // Routes both sessions, so their driver's own summaries answer for them.
  await device.json<AppSnapshot>('snapshot')
  await delay(100)
  /** Starts a snapshot whose listing waits until `release` is called. */
  const heldSnapshot = async () => {
    const entered = deferred()
    const release = deferred()
    held = { entered: entered.resolve, release: release.promise }
    const pending = device.json<AppSnapshot>('snapshot')
    await entered.promise
    return { pending, release: release.resolve }
  }
  const settled = async (promise: Promise<unknown>) => {
    let done = false
    void promise.then(
      () => (done = true),
      () => (done = true),
    )
    await delay(150)
    return done
  }
  return { sessions, notify: (id?: string) => notify(id), device, heldSnapshot, settled }
}

describe('snapshot reads shared across revisions', () => {
  it('shares a listing in progress when only single sessions changed since, with those sessions read again', async () => {
    const { sessions, notify, device, heldSnapshot, settled } = await fixture()
    const first = await heldSnapshot()
    sessions[0]!.title = 'One, renamed'
    notify('one')
    await delay(20)
    const second = device.json<AppSnapshot>('snapshot')
    // It waits for the listing in progress rather than reading every session again.
    expect(await settled(second)).toBe(false)
    first.release()
    const [a, b] = await Promise.all([first.pending, second])
    expect(b.revision!).toBeGreaterThan(a.revision!)
    expect(a.tasks.find(task => task.id === 'one')?.title).toBe('One')
    expect(b.tasks.find(task => task.id === 'one')?.title).toBe('One, renamed')
    expect(b.tasks.find(task => task.id === 'two')?.title).toBe('Two')
    expect(b.tasks.map(task => task.id).sort()).toEqual(['one', 'two'])
    // The watermark is from before the shared listing began.
    expect(b.tasksAsOf).toBe(a.tasksAsOf)
  })

  it('does not share a listing in progress after a change that is not one session alone', async () => {
    const { sessions, notify, device, heldSnapshot, settled } = await fixture()
    const first = await heldSnapshot()
    sessions[1]!.title = 'Two, renamed'
    notify()
    await delay(20)
    const second = device.json<AppSnapshot>('snapshot')
    try {
      expect(await settled(second)).toBe(true)
      const b = await second
      expect(b.tasks.find(task => task.id === 'two')?.title).toBe('Two, renamed')
    } finally {
      first.release()
      await first.pending
    }
  })

  it('reads every session again for a session the listing in progress does not hold', async () => {
    const { sessions, notify, device, heldSnapshot, settled } = await fixture()
    const first = await heldSnapshot()
    sessions.push({ harnessId: 'shared-list', id: 'three', title: 'Three', status: 'idle', updatedAt: sessions[0]!.updatedAt })
    notify('three')
    await delay(20)
    const second = device.json<AppSnapshot>('snapshot')
    try {
      // It waits for the listing in progress, finds the session missing there and lists every session itself.
      expect(await settled(second)).toBe(false)
    } finally {
      first.release()
    }
    const b = await second
    expect(b.tasks.map(task => task.id).sort()).toEqual(['one', 'three', 'two'])
    await first.pending
  })
})

describe('the attention part of a snapshot', () => {
  it('pages remote Code at the Host while retaining live attention outside the page, without sending private detail', async () => {
    const { device, sessions, notify } = await fixture()
    for (let i = 0; i < 3000; i++) {
      sessions.push({
        ...sessions[0]!,
        id: `code-${String(i).padStart(7, '0')}`,
        title: 'Review integration results for data import and sync',
        updatedAt: new Date(Date.now() - i * 1_000).toISOString(),
      })
    }
    sessions.at(-1)!.status = 'waiting-approval'
    notify()
    const read = async (after?: string) => {
      const res = await device.request('snapshot?part=attention', {
        headers: { 'x-latch-directory': 'v1', ...(after ? { 'x-latch-directory-after': after } : {}) },
      })
      expect(res.status).toBe(200)
      const body = await res.text()
      expect(Buffer.byteLength(body)).toBeLessThan(32 * 1024)
      return JSON.parse(body) as { directory: { version: number; sessionIds: string[]; hasMore: boolean }; tasks: TaskSummary[] }
    }
    const first = await read()
    expect(first.directory).toMatchObject({ version: 1, hasMore: true })
    expect(first.directory.sessionIds).toHaveLength(60)
    expect(first.tasks).toHaveLength(61)
    expect(first.tasks.find(item => item.id === sessions.at(-1)!.id)).toMatchObject({ status: 'waiting-approval' })
    expect(first.tasks[0]).not.toHaveProperty('harnessId')
    expect(first).not.toHaveProperty('tasksComplete')
    const second = await read(first.directory.sessionIds.at(-1))
    expect(second.directory.sessionIds).toHaveLength(60)
    expect(new Set([...first.directory.sessionIds, ...second.directory.sessionIds]).size).toBe(120)
    expect(
      (await device.request('snapshot?part=attention', { headers: { 'x-latch-directory': 'v1', 'x-latch-directory-after': '../invalid' } }))
        .status,
    ).toBe(400)
  })

  it('holds what the desktop app reads, with the same sessions, and leaves the rest out', async () => {
    const { device } = await fixture()
    const full = await device.json<AppSnapshot>('snapshot')
    const part = await device.json<Record<string, unknown> & AppSnapshot>('snapshot?part=attention')
    expect(part.instanceId).toBe(full.instanceId)
    expect(part.host.hostId).toBe(full.host.hostId)
    expect({ ...part.device, lastSeenAt: undefined }).toEqual({ ...full.device, lastSeenAt: undefined })
    expect(part.hostName).toBe(full.hostName)
    expect(part.version).toBe(full.version)
    expect(part.tasks).toEqual(full.tasks)
    expect(part.tasksComplete).toBe(full.tasksComplete)
    expect(part.approvals).toEqual(full.approvals)
    expect(part.notifications).toEqual(full.notifications)
    expect(part.customAgents).toEqual(full.customAgents)
    expect(part.automations).toEqual(full.automations)
    expect(part.catalog).toEqual({
      features: full.catalog!.features,
      workspaces: full.catalog!.workspaces.map(({ id, name }) => ({ id, name })),
    })
    for (const key of ['execution', 'harness', 'customization', 'apps', 'items', 'agentChats', 'workProposals', 'teams'])
      expect(part).not.toHaveProperty(key)
  })

  it('reconciles the notifications once for snapshots that arrive together', async () => {
    const { heldSnapshot, device } = await fixture()
    const passes = () => {
      const brief = briefBlocking().get('notifications.reconcile')?.count ?? 0
      return brief + long
    }
    let long = 0
    const off = onBlocking(section => {
      if (section.label === 'notifications.reconcile') long++
    })
    try {
      const first = await heldSnapshot()
      const before = passes()
      const others = Array.from({ length: 7 }, () => device.json<AppSnapshot>('snapshot'))
      // All of them have reached the Host and wait for the listing the first one holds.
      await delay(200)
      first.release()
      const snapshots = await Promise.all([first.pending, ...others])
      expect(snapshots.map(snapshot => snapshot.tasks.map(task => task.id))).toEqual(Array.from({ length: 8 }, () => ['one', 'two']))
      expect(passes() - before).toBe(1)
    } finally {
      off()
    }
  })

  it('refuses a part it does not know', async () => {
    const { device } = await fixture()
    const response = await device.request('snapshot?part=everything')
    expect(response.status).toBe(400)
    expect(await response.json()).toMatchObject({ error: 'snapshot-part-invalid' })
  })
})
