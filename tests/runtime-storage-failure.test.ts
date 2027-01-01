import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import { createRuntime, createSnapshotStore } from '@latch-code/core'
import { nodeFs, type AtomicWriteFs } from '@latch-code/core/node-kit'
import type { Bridge, ModelProvider } from '@latch-code/sdk'
import { storedRuntime } from './helpers/snapshot.ts'

// What the built-in Harness does when the disk takes nothing more, and that it works again once the disk does.

const FULL = { status: 503, code: 'storage-unavailable', message: expect.stringContaining('磁盘已满') }

/** A runtime over a disk that has no room left for the files `full` names. A `hang` prompt answers until it is stopped. */
async function fixture() {
  const dataDir = await mkdtemp(join(tmpdir(), 'latch-storage-'))
  onTestFinished(() => rm(dataDir, { recursive: true, force: true }))
  const disk = { full: (_target: string): boolean => false, attempts: 0 }
  const fs: AtomicWriteFs = {
    ...nodeFs,
    async rename(from, to) {
      if (disk.full(to)) {
        disk.attempts++
        throw Object.assign(new Error('no space left on device'), { code: 'ENOSPC' })
      }
      await nodeFs.rename(from, to)
    },
  }
  const asked: string[] = []
  const provider: ModelProvider = {
    id: 'fixture',
    name: 'Fixture provider',
    model: 'fixture-model',
    async *stream({ messages, signal }) {
      const last = messages.at(-1)!.content
      asked.push(last)
      yield { type: 'text', text: `answer: ${last}` }
      if (last === 'hang') await new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason)))
      yield { type: 'finish', reason: 'stop' }
    },
  }
  const open = () => {
    const bridge = createRuntime({
      dataDir,
      workspaceRoot: dataDir,
      registry: { acquire: () => ({ provider, tools: [], release: () => {} }) },
      providerId: provider.id,
      store: createSnapshotStore(dataDir, { fs }),
    })
    onTestFinished(() => bridge.close())
    return bridge
  }
  const create = async (bridge: Bridge, prompt: string, requestId: string) => (await bridge.createTask({ prompt, requestId })).sessionId
  return { dataDir, disk, asked, open, create }
}

const until = (bridge: Bridge, id: string, status: string) =>
  vi.waitFor(async () => expect((await bridge.detail(id)).summary.status).toBe(status), 5_000)

it('stops only the run that can no longer be recorded, and says and saves how it ended once it can', async () => {
  const t = await fixture()
  const bridge = t.open()
  const id = await t.create(bridge, 'hang', 'one')
  const other = await t.create(bridge, 'hang', 'other')
  await vi.waitFor(() => expect(t.asked).toHaveLength(2))
  t.disk.full = target => target.includes(id)
  await expect(bridge.cancel(id)).rejects.toMatchObject({ status: 503, code: 'storage-unavailable' })
  expect((await bridge.detail(id)).summary.status).toBe('cancelled')
  expect((await bridge.detail(other)).summary.status).toBe('running')
  // It is refused as long as it cannot be written, and nothing of what was refused stays or is sent.
  const rows = (await bridge.detail(id)).messages
  await expect(bridge.prompt(id, 'two', 'two')).rejects.toMatchObject(FULL)
  expect((await bridge.detail(id)).messages).toEqual(rows)
  expect(t.asked).toEqual(['hang', 'hang'])
  await bridge.cancel(other)
  await bridge.prompt(other, 'still', 'still')
  await until(bridge, other, 'idle')
  // Without a restart and without anyone asking: the next attempt writes it.
  expect((await storedRuntime(t.dataDir)).tasks[id]!.summary.status).toBe('running')
  t.disk.full = () => false
  await vi.waitFor(async () => expect((await storedRuntime(t.dataDir)).tasks[id]!.summary.status).toBe('cancelled'), 5_000)
  await bridge.prompt(id, 'two', 'two')
  await until(bridge, id, 'idle')
  await bridge.prompt(id, 'two', 'two')
  expect(t.asked.filter(prompt => prompt === 'two')).toHaveLength(1)
})

it('tries a failed write twice more before it refuses what the write was for', async () => {
  const t = await fixture()
  const bridge = t.open()
  const id = await t.create(bridge, 'one', 'one')
  await until(bridge, id, 'idle')
  t.disk.full = target => target.includes(id) && t.disk.attempts < 2
  await bridge.prompt(id, 'two', 'two')
  await until(bridge, id, 'idle')
  expect(t.disk.attempts).toBe(2)
  t.disk.attempts = -1
  t.disk.full = target => target.includes(id)
  await expect(bridge.prompt(id, 'three', 'three')).rejects.toMatchObject(FULL)
  expect(t.disk.attempts).toBe(2)
  await expect(bridge.prompt(id, 'three', 'three')).rejects.toMatchObject(FULL)
  expect(t.disk.attempts).toBe(3)
})

it('leaves nothing of a session it could not record, keeps one it could not remove, and does both when asked again', async () => {
  const t = await fixture()
  const bridge = t.open()
  const kept = await t.create(bridge, 'kept', 'kept')
  await until(bridge, kept, 'idle')
  t.disk.full = target => target.endsWith('index.json')
  await expect(t.create(bridge, 'one', 'one')).rejects.toMatchObject(FULL)
  await expect(bridge.remove!(kept)).rejects.toMatchObject(FULL)
  expect((await bridge.listTasks()).map(task => task.id)).toEqual([kept])
  expect(t.asked).toEqual(['kept'])
  // What needs no change of the index goes on.
  await bridge.prompt(kept, 'more', 'more')
  await until(bridge, kept, 'idle')
  t.disk.full = () => false
  const id = await t.create(bridge, 'one', 'one')
  await until(bridge, id, 'idle')
  expect(await t.create(bridge, 'one', 'one')).toBe(id)
  // The index names what was made, and nothing of the attempts that failed.
  expect(Object.keys((await storedRuntime(t.dataDir)).tasks)).toEqual([kept, id])
  await bridge.remove!(kept)
  expect(Object.keys((await storedRuntime(t.dataDir)).tasks)).toEqual([id])
  await bridge.close()
  const again = t.open()
  expect((await again.listTasks()).map(task => task.id)).toEqual([id])
  await expect(t.create(again, 'kept', 'kept')).rejects.toMatchObject({ code: 'task-deleted' })
})

it('starts, and can be read, while what the last stop left cannot be written', async () => {
  const t = await fixture()
  const first = t.open()
  const id = await t.create(first, 'hang', 'one')
  await vi.waitFor(() => expect(t.asked).toHaveLength(1))
  t.disk.full = () => true
  await first.close()
  expect((await storedRuntime(t.dataDir)).tasks[id]!.summary.status).toBe('running')
  const second = t.open()
  await second.start()
  expect((await second.detail(id)).summary.status).toBe('interrupted')
  await expect(second.prompt(id, 'two', 'two')).rejects.toMatchObject(FULL)
  t.disk.full = () => false
  await vi.waitFor(async () => expect((await storedRuntime(t.dataDir)).tasks[id]!.summary.status).toBe('interrupted'), 5_000)
  await second.prompt(id, 'two', 'two')
  await until(second, id, 'idle')
})
