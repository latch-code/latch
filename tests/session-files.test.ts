import { mkdtemp, open, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createSnapshotStore, emptyRuntimeState, type RuntimeState, type StoredTask } from '@latch-code/core'
import { sessionFileName, type AtomicWriteFs } from '@latch-code/core/node-kit'

const roots: string[] = []
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
})

async function directory(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'latch-session-files-'))
  roots.push(root)
  return root
}

function task(id: string, text = id): StoredTask {
  return {
    summary: { id, title: id, status: 'idle', updatedAt: '2026-12-01T00:00:00.000Z', mode: 'agent' },
    messages: [{ id: `${id}-user`, role: 'user', text }],
    history: [{ role: 'user', content: text }],
    revision: 1,
  }
}

function twoSessions(): RuntimeState {
  return {
    ...emptyRuntimeState(),
    tasks: { 'task-one': task('task-one'), 'task-two': task('task-two') },
    receipts: {
      'create-one': { taskId: 'task-one', payloadHash: 'a' },
      'create-two': { taskId: 'task-two', payloadHash: 'b' },
      'create-gone': { taskId: 'task-gone', payloadHash: 'c' },
    },
    tombstones: { 'task-gone': { deletedAt: '2026-12-01T00:00:00.000Z' } },
  }
}

/** Records every rename into the store, and throws on the first that `crash` names, as a crash would stop there. */
function recording(dataDir: string, crash?: (target: string) => boolean): { fs: AtomicWriteFs; renamed: string[] } {
  const renamed: string[] = []
  return {
    renamed,
    fs: {
      open: (path, flags, mode) => open(path, flags, mode),
      async rename(from, to) {
        const target = relative(join(dataDir, 'runtime-store'), to)
        if (crash?.(target)) throw new Error(`Crashed before ${target}`)
        await rename(from, to)
        renamed.push(target)
      },
    },
  }
}

const sessionPath = (id: string) => join('sessions', sessionFileName(id))

async function loaded(dataDir: string, log?: (text: string) => void): Promise<RuntimeState> {
  const store = createSnapshotStore(dataDir, log ? { log } : {})
  try {
    return await store.load()
  } finally {
    await store.close()
  }
}

describe('session file names', () => {
  it('uses a plain lower-case ID of eight or more characters as it is, and a hash for any other', () => {
    expect(sessionFileName('task-0b1c2d3e')).toBe('task-0b1c2d3e.json')
    for (const id of ['t1', 'con', 'Task-ABCDEFGH', '../../../escape', 'a/b/c/d/e/f', 'x'.repeat(200)])
      expect(sessionFileName(id)).toMatch(/^=[0-9a-f]{64}\.json$/u)
    expect(sessionFileName('Task-ABCDEFGH')).not.toBe(sessionFileName('task-abcdefgh'))
  })
})

describe('the Standard store, one file per session', () => {
  it('commits only the sessions and receipts that are new objects, and the index only when it changed', async () => {
    const dataDir = await directory()
    const { fs, renamed } = recording(dataDir)
    const store = createSnapshotStore(dataDir, { fs })
    try {
      await store.load()
      let state = twoSessions()
      await store.commit(state, { immutableTasks: true })
      expect(renamed.sort()).toEqual(['index.json', 'index.json', sessionPath('task-one'), sessionPath('task-two')].sort())
      renamed.length = 0

      // A turn of one session: its record and a new receipt, as the runtime's draft replaces them.
      state = {
        ...state,
        tasks: { ...state.tasks, 'task-one': { ...task('task-one', 'later'), revision: 2 } },
        receipts: { ...state.receipts, 'prompt-one': { taskId: 'task-one', payloadHash: 'p' } },
      }
      await store.commit(state, { immutableTasks: true })
      expect(renamed).toEqual([sessionPath('task-one')])
      renamed.length = 0

      // Nothing new: nothing written.
      await store.commit({ ...state, tasks: { ...state.tasks }, receipts: { ...state.receipts } }, { immutableTasks: true })
      expect(renamed).toEqual([])

      // A removal: the index takes the tombstone and the session's receipts, then its file goes.
      const { 'task-two': _removed, ...rest } = state.tasks
      state = { ...state, tasks: rest, tombstones: { ...state.tombstones, 'task-two': { deletedAt: '2026-12-02T00:00:00.000Z' } } }
      await store.commit(state, { immutableTasks: true })
      expect(renamed).toEqual(['index.json'])
      expect(await readdir(join(dataDir, 'runtime-store', 'sessions'))).toEqual([sessionFileName('task-one')])
      const index = JSON.parse(await readFile(join(dataDir, 'runtime-store', 'index.json'), 'utf8'))
      expect(Object.keys(index.state.receipts).sort()).toEqual(['create-gone', 'create-two'])
    } finally {
      await store.close()
    }
    const back = await loaded(dataDir)
    expect(Object.keys(back.tasks)).toEqual(['task-one'])
    expect(back.receipts['prompt-one']).toEqual({ taskId: 'task-one', payloadHash: 'p' })
    expect(back.tombstones).toHaveProperty('task-two')
  })

  it('migrates runtime.json, keeping it as runtime.json.migrated, and finishes a migration a crash stopped', async () => {
    const dataDir = await directory()
    const state = twoSessions()
    const legacy = JSON.stringify(state)
    await writeFile(join(dataDir, 'runtime.json'), legacy)
    const { fs } = recording(dataDir, target => target === 'index.json')
    await expect(createSnapshotStore(dataDir, { fs }).load()).rejects.toMatchObject({ code: 'store-corrupt' })
    expect(await readFile(join(dataDir, 'runtime.json'), 'utf8')).toBe(legacy)
    expect(await loaded(dataDir)).toEqual(state)
    expect(await readFile(join(dataDir, 'runtime.json.migrated'), 'utf8')).toBe(legacy)
    await expect(readFile(join(dataDir, 'runtime.json'))).rejects.toMatchObject({ code: 'ENOENT' })
    // A crash between the index and the move: the same file is only moved aside, under a name no backup has.
    await writeFile(join(dataDir, 'runtime.json'), legacy)
    expect(await loaded(dataDir)).toEqual(state)
    expect(await readFile(join(dataDir, 'runtime.json.migrated.2'), 'utf8')).toBe(legacy)
    // Another runtime.json, written by an older version after the migration: refused, both kept.
    await writeFile(join(dataDir, 'runtime.json'), JSON.stringify(emptyRuntimeState()))
    await expect(loaded(dataDir)).rejects.toMatchObject({ status: 409, code: 'store-conflict' })
    expect(JSON.parse(await readFile(join(dataDir, 'runtime.json'), 'utf8'))).toEqual(emptyRuntimeState())
  })

  it('after a crash between the session files and the index, keeps every receipt with its session', async () => {
    const dataDir = await directory()
    const first = createSnapshotStore(dataDir)
    await first.load()
    const before = twoSessions()
    await first.commit(before)
    await first.close()
    const { fs } = recording(dataDir, target => target === 'index.json')
    const store = createSnapshotStore(dataDir, { fs })
    const state = await store.load()
    const next: RuntimeState = {
      ...state,
      tasks: { ...state.tasks, 'task-one': task('task-one', 'later'), 'task-new': task('task-new') },
      receipts: {
        ...state.receipts,
        'prompt-one': { taskId: 'task-one', payloadHash: 'p' },
        'create-new': { taskId: 'task-new', payloadHash: 'n' },
      },
    }
    await expect(store.commit(next, { immutableTasks: true })).rejects.toThrow('Crashed before index.json')
    await store.close()
    const back = await loaded(dataDir)
    expect(Object.keys(back.tasks)).toEqual(['task-one', 'task-two'])
    expect(back.receipts['create-new']).toBeUndefined()
    expect(back.tasks['task-one']!.messages[0]!.text).toBe('later')
    expect(back.receipts['prompt-one']).toEqual({ taskId: 'task-one', payloadHash: 'p' })
    expect(await readdir(join(dataDir, 'runtime-store', 'sessions'))).not.toContain(sessionFileName('task-new'))
  })

  it('holds back a session whose file does not read, and keeps it and its place untouched', async () => {
    const dataDir = await directory()
    const first = createSnapshotStore(dataDir)
    await first.load()
    await first.commit(twoSessions())
    await first.close()
    const broken = join(dataDir, 'runtime-store', sessionPath('task-two'))
    await writeFile(broken, 'not json')
    const said: string[] = []
    const store = createSnapshotStore(dataDir, { log: text => void said.push(text) })
    try {
      const state = await store.load()
      expect(Object.keys(state.tasks)).toEqual(['task-one'])
      expect(said).toEqual([expect.stringContaining('task-two')])
      await store.commit({ ...state, tasks: { ...state.tasks, 'task-one': task('task-one', 'more') } }, { immutableTasks: true })
    } finally {
      await store.close()
    }
    expect(await readFile(broken, 'utf8')).toBe('not json')
    const index = JSON.parse(await readFile(join(dataDir, 'runtime-store', 'index.json'), 'utf8'))
    expect(index.order).toEqual(['task-one', 'task-two'])
    // Put right, it opens again with its receipts.
    await writeFile(
      broken,
      `${JSON.stringify({ id: 'task-two', state: { task: task('task-two'), receipts: { 'create-two': { taskId: 'task-two', payloadHash: 'b' } } } })}\n`,
    )
    const back = await loaded(dataDir)
    expect(Object.keys(back.tasks)).toEqual(['task-one', 'task-two'])
  })
})
