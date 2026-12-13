import { mkdir, mkdtemp, readFile, rm, rmdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { writeFileAtomic } from '@latch-code/core/node-kit'
import { SESSION_META_FILE, SessionMetaStore } from '../src/session-meta.ts'

vi.mock('@latch-code/core/node-kit', async original => {
  const actual = await original<typeof import('@latch-code/core/node-kit')>()
  return { ...actual, writeFileAtomic: vi.fn(actual.writeFileAtomic) }
})

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  vi.mocked(writeFileAtomic).mockClear()
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

async function dataDir(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'lt-meta-batch-'))
  cleanups.push(() => rm(directory, { recursive: true, force: true }))
  return directory
}

const stored = async (directory: string): Promise<Array<Record<string, unknown>>> =>
  JSON.parse(await readFile(join(directory, SESSION_META_FILE), 'utf8')).sessions

describe('a burst of session metadata changes', () => {
  it('writes the changes asked for together, or during a write, in one write, each answered once it is on disk', async () => {
    const directory = await dataDir()
    const store = await SessionMetaStore.open(directory)
    const first = store.update('task-0', () => ({ title: 'first' }))
    // Asked for in one go: they share one write, in order, on top of each other.
    const burst = Array.from({ length: 30 }, (_, index) => store.update(`task-${index % 3}`, meta => ({ ...meta, title: `t-${index}` })))
    const renamed = store.update('task-1', meta => ({ ...meta, title: 'renamed' }))
    await Promise.all([first, ...burst, renamed])
    expect(vi.mocked(writeFileAtomic)).toHaveBeenCalledTimes(1)
    expect(store.get('task-0')).toEqual({ title: 't-27' })
    expect(store.get('task-1')).toEqual({ title: 'renamed' })
    expect(await stored(directory)).toEqual([
      { id: 'task-0', title: 't-27' },
      { id: 'task-1', title: 'renamed' },
      { id: 'task-2', title: 't-29' },
    ])
    // Nothing left that changes anything: no write at all.
    await store.update('task-2', meta => meta)
    expect(vi.mocked(writeFileAtomic)).toHaveBeenCalledTimes(1)
    // Asked for while a write is under way: one more write for all of them.
    const running = store.update('task-0', () => ({ title: 'again' }))
    await vi.waitFor(() => expect(vi.mocked(writeFileAtomic)).toHaveBeenCalledTimes(2))
    const during = Array.from({ length: 10 }, (_, index) => store.update(`late-${index}`, () => ({ title: 'late' })))
    expect(store.get('late-0')).toBeUndefined()
    await Promise.all([running, ...during])
    expect(vi.mocked(writeFileAtomic)).toHaveBeenCalledTimes(3)
    expect((await stored(directory)).filter(entry => entry.title === 'late')).toHaveLength(10)
  })

  it('fails only the change that throws, and every change of a batch whose write fails, leaving memory as it was', async () => {
    const directory = await dataDir()
    const store = await SessionMetaStore.open(directory)
    await store.update('kept', () => ({ title: 'kept' }))
    const blocker = store.update('kept', meta => ({ ...meta, pinned: true }))
    const refused = store.update('bad', () => ({ title: 'x'.repeat(201) }))
    const fine = store.update('fine', () => ({ title: 'fine' }))
    await expect(refused).rejects.toMatchObject({ code: 'session-meta-invalid' })
    await Promise.all([blocker, fine])
    expect(store.get('fine')).toEqual({ title: 'fine' })
    expect(store.get('bad')).toBeUndefined()

    // A directory in the file's place makes the rename fail.
    await rm(join(directory, SESSION_META_FILE))
    await mkdir(join(directory, SESSION_META_FILE))
    const failing = [
      store.update('kept', () => ({ title: 'lost' })),
      store.update('new', () => ({ title: 'lost' })),
      store.record('new', receipt()),
    ]
    for (const result of failing) await expect(result).rejects.toThrow()
    expect(store.get('kept')).toEqual({ title: 'kept', pinned: true })
    expect(store.get('new')).toBeUndefined()
    await rmdir(join(directory, SESSION_META_FILE))
    await store.update('kept', meta => meta)
    expect((await stored(directory)).map(entry => entry.id)).toEqual(['kept', 'fine', 'new'])
  })
})

function receipt() {
  return {
    kind: 'approval' as const,
    approvalId: 'approval-1',
    requestId: 'request-approval-1',
    deviceId: 'dev_AAAAAAAAAAAAAAAAAAAAAA',
    decision: 'allow' as const,
    optionId: 'allow_once',
    optionKind: 'allow_once' as const,
    at: new Date().toISOString(),
  }
}
