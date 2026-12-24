import { webcrypto } from 'node:crypto'
import { mkdtemp, open, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, relative, sep } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ModelProvider } from '@latch-code/sdk'
import {
  createReceiptKey,
  createRuntime,
  createSnapshotStore,
  emptyRuntimeState,
  type RuntimeState,
  type StoredTask,
} from '@latch-code/core'
import { sessionFileName, sessionFiles, sha256Hex, type AtomicWriteFs } from '@latch-code/core/node-kit'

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

  it('hashes and writes the same large UTF-8 bytes, with deduplication after reopening and an atomic retry', async () => {
    const dataDir = await directory()
    const id = 'task-large'
    const target = sessionPath(id)
    let fail = false
    const { fs, renamed } = recording(dataDir, path => fail && path === target)
    const written: Uint8Array[] = []
    const openFile = fs.open
    fs.open = async (path, flags, mode) => {
      const handle = await openFile(path, flags, mode)
      const write = handle.writeFile.bind(handle)
      vi.spyOn(handle, 'writeFile').mockImplementation((data, options) => {
        // The small session beside it is written as bytes too; only the large one is hashed off the event loop.
        if (data instanceof Uint8Array && data.length > 8 * 1024 * 1024) written.push(data)
        return write(data, options)
      })
      return handle
    }
    const digest = vi.spyOn(webcrypto.subtle, 'digest')
    const store = createSnapshotStore(dataDir, { fs })
    const file = join(dataDir, 'runtime-store', target)
    const body = 'x'.repeat(8 * 1024 * 1024)
    let committed: RuntimeState
    try {
      await store.load()
      const original = task(id)
      original.messages[0]!.text = body + '旧😀'
      const small = task('task-small', 'original')
      const state = { ...emptyRuntimeState(), tasks: { [id]: original, 'task-small': small } }
      await store.commit(state)
      expect(digest).toHaveBeenCalledTimes(1)
      expect(written[0]).toBe(digest.mock.calls[0]![1])
      const before = await readFile(file)
      expect(before.equals(Buffer.from(`${JSON.stringify({ id, state: { task: original } })}\n`))).toBe(true)

      const replacement = { ...original, revision: 2, messages: [{ ...original.messages[0]!, text: body + '新🍵' }] }
      const changed = { ...state, tasks: { ...state.tasks, [id]: replacement } }
      fail = true
      await expect(
        store.commit({ ...changed, tasks: { ...changed.tasks, 'task-small': task('task-small', 'partially committed') } }),
      ).rejects.toThrow(`Crashed before ${target}`)
      expect((await readFile(file)).equals(before)).toBe(true)
      fail = false
      await store.commit(changed)
      committed = changed
      expect(written[2]).toBe(digest.mock.calls[2]![1])
    } finally {
      digest.mockRestore()
      await store.close()
    }
    renamed.length = 0
    const reopened = createSnapshotStore(dataDir, { fs })
    try {
      const state = await reopened.load()
      expect(state.tasks[id]?.messages[0]?.text.slice(-3)).toBe('新🍵')
      expect(state.tasks['task-small']?.messages[0]?.text).toBe('original')
      // A schema can reorder keys on load; deduplication compares the exact bytes committed before closing.
      await reopened.commit(committed)
      expect(renamed).not.toContain(target)
    } finally {
      await reopened.close()
    }
  })

  it('migrates runtime.json, deleting it once the layout reads back as it, and finishes a migration a crash stopped', async () => {
    const dataDir = await directory()
    const state = twoSessions()
    const legacy = JSON.stringify(state)
    await writeFile(join(dataDir, 'runtime.json'), legacy)
    // A backup an earlier version kept beside its migration holds sessions removed since: it goes too.
    await writeFile(join(dataDir, 'runtime.json.migrated'), legacy)
    const { fs } = recording(dataDir, target => target === 'index.json')
    await expect(createSnapshotStore(dataDir, { fs }).load()).rejects.toMatchObject({ code: 'store-corrupt' })
    expect(await readFile(join(dataDir, 'runtime.json'), 'utf8')).toBe(legacy)
    const said: string[] = []
    expect(await loaded(dataDir, text => void said.push(text))).toEqual(state)
    expect(said).toEqual([expect.stringContaining('已删除原来的单个文件')])
    expect((await readdir(dataDir)).filter(name => name.startsWith('runtime.json'))).toEqual([])
    // A crash between the index and the delete: the same file, which the layout reads back as, is deleted.
    await writeFile(join(dataDir, 'runtime.json'), legacy)
    expect(await loaded(dataDir)).toEqual(state)
    await expect(readFile(join(dataDir, 'runtime.json'))).rejects.toMatchObject({ code: 'ENOENT' })
    // The same crash, with a session file that no longer reads back as the migration: refused, the file kept.
    await writeFile(join(dataDir, 'runtime.json'), legacy)
    await writeFile(join(dataDir, 'runtime-store', sessionPath('task-two')), 'changed')
    await expect(loaded(dataDir)).rejects.toMatchObject({ code: 'store-corrupt' })
    expect(await readFile(join(dataDir, 'runtime.json'), 'utf8')).toBe(legacy)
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

/** Every file under `root` with its text, for a check that something is nowhere on disk. */
async function everyFile(root: string): Promise<Array<{ path: string; text: string }>> {
  const names = await readdir(root, { recursive: true, withFileTypes: true })
  return Promise.all(
    names
      .filter(entry => entry.isFile())
      .map(async entry => {
        const path = join(entry.parentPath, entry.name)
        return { path: relative(root, path), text: await readFile(path, 'utf8') }
      }),
  )
}

/** A session as `HarnessRuntime.create` leaves it: its first message carries the request its creation receipt is keyed by. */
function created(id: string, text = id): { task: StoredTask; key: string } {
  const made = task(id, text)
  made.messages[0]!.requestId = `${id}-request`
  return { task: made, key: createReceiptKey(`${id}-request`) }
}

describe('session files, by the form a state is given in', () => {
  /** The bytes of `text` cut at these places, inside a character where one falls there. */
  function pieces(text: string, ...cuts: number[]): Uint8Array[] {
    const bytes = Buffer.from(text, 'utf8')
    return [0, ...cuts].map((from, index) => bytes.subarray(from, cuts[index] ?? bytes.length))
  }

  async function opened(dataDir: string, fs: AtomicWriteFs) {
    const files = sessionFiles({ directory: join(dataDir, 'runtime-store'), legacyFile: join(dataDir, 'none.json'), emptyHeader: '{}', fs })
    await files.open({
      header: state => state,
      session: (_id, state) => state,
      legacy: () => ({ header: '{}', sessions: [] }),
      verify: () => ({ removed: [] }),
    })
    return files
  }

  it('writes a state in pieces as the file its text gives, small or large, and neither again while it is the same', async () => {
    const dataDir = await directory()
    const { fs, renamed } = recording(dataDir)
    const files = await opened(dataDir, fs)
    const small = JSON.stringify({ task: { text: '旧😀 small' } })
    const large = JSON.stringify({ task: { text: `${'x'.repeat(8 * 1024 * 1024)}新🍵` } })
    const order = ['session-small', 'session-large']
    const fileOf = (id: string) => readFile(join(dataDir, 'runtime-store', sessionPath(id)))
    await files.commit({
      sessions: [
        ['session-small', pieces(small, 1, 19, 20)],
        ['session-large', pieces(large, 5, 8 * 1024 * 1024)],
      ],
      order,
      header: '{}',
    })
    expect((await fileOf('session-small')).toString('utf8')).toBe(`{"id":"session-small","state":${small}}\n`)
    expect(sha256Hex(await fileOf('session-large'))).toBe(sha256Hex(`{"id":"session-large","state":${large}}\n`))
    expect(files.sizes().get('session-small')).toBe((await fileOf('session-small')).length)
    expect(files.sizes().get('session-large')).toBe((await fileOf('session-large')).length)

    // The same state in other pieces, or as its text, is the file that is there.
    renamed.length = 0
    await files.commit({
      sessions: [
        ['session-small', pieces(small)],
        ['session-large', large],
      ],
      order,
    })
    await files.commit({
      sessions: [
        ['session-small', small],
        ['session-large', pieces(large, 3)],
      ],
      order,
    })
    expect(renamed).toEqual([])
    const changed = small.replace('small', 'changed')
    await files.commit({
      sessions: [
        ['session-small', pieces(changed, 7)],
        ['session-large', pieces(large)],
      ],
      order,
    })
    expect(renamed).toEqual([sessionPath('session-small')])
    expect((await fileOf('session-small')).toString('utf8')).toBe(`{"id":"session-small","state":${changed}}\n`)
  })

  it('encodes a small session once: the bytes that were hashed are the ones written, for a text and for pieces', async () => {
    const dataDir = await directory()
    const { fs } = recording(dataDir)
    const written: Array<string | Uint8Array> = []
    const openFile = fs.open
    fs.open = async (path, flags, mode) => {
      const handle = await openFile(path, flags, mode)
      if (!path.includes(`${sep}sessions${sep}`)) return handle
      const write = handle.writeFile.bind(handle)
      vi.spyOn(handle, 'writeFile').mockImplementation((data, options) => {
        if (typeof data === 'string' || data instanceof Uint8Array) written.push(data)
        return write(data, options)
      })
      return handle
    }
    const files = await opened(dataDir, fs)
    const text = JSON.stringify({ task: { text: '旧😀 as a text' } })
    const inPieces = JSON.stringify({ task: { text: '新🍵 in pieces' } })
    const alone = JSON.stringify({ task: { text: 'committed alone' } })
    const order = ['session-text', 'session-pieces', 'session-alone']
    await files.commit({
      sessions: [
        ['session-text', text],
        ['session-pieces', pieces(inPieces, 12)],
        ['session-alone', '{}'],
      ],
      order,
      header: '{}',
    })
    await files.commitSession('session-alone', alone)
    expect(written.map(data => (typeof data === 'string' ? 'text' : Buffer.from(data).toString('utf8'))).sort()).toEqual(
      [
        `{"id":"session-text","state":${text}}\n`,
        `{"id":"session-pieces","state":${inPieces}}\n`,
        '{"id":"session-alone","state":{}}\n',
        `{"id":"session-alone","state":${alone}}\n`,
      ].sort(),
    )
  })
})

describe('the Standard store, damaged or after a migration', () => {
  it('refuses an index that lost a session its creation receipt names, before tidying, and keeps the file', async () => {
    const dataDir = await directory()
    const one = created('task-one')
    const two = created('task-two')
    const state: RuntimeState = {
      ...emptyRuntimeState(),
      tasks: { 'task-one': one.task, 'task-two': two.task },
      receipts: { [one.key]: { taskId: 'task-one', payloadHash: 'a' }, [two.key]: { taskId: 'task-two', payloadHash: 'b' } },
    }
    const first = createSnapshotStore(dataDir)
    await first.load()
    await first.commit(state)
    await first.close()
    const indexPath = join(dataDir, 'runtime-store', 'index.json')
    const index = JSON.parse(await readFile(indexPath, 'utf8'))
    // The index keeps both creation receipts; the damage drops a session from its order alone.
    expect(Object.keys(index.state.receipts).toSorted()).toEqual([one.key, two.key].toSorted())
    await writeFile(indexPath, JSON.stringify({ ...index, order: ['task-one'] }))
    const file = join(dataDir, 'runtime-store', sessionPath('task-two'))
    const before = await readFile(file, 'utf8')
    await expect(loaded(dataDir)).rejects.toMatchObject({ code: 'store-corrupt' })
    expect(await readFile(file, 'utf8')).toBe(before)
    await expect(readdir(join(dataDir, 'runtime-store', 'unlisted'))).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('moves a session file no index lists aside instead of deleting it, and deletes our temporary files', async () => {
    const dataDir = await directory()
    const first = createSnapshotStore(dataDir)
    await first.load()
    await first.commit(twoSessions())
    await first.close()
    const sessions = join(dataDir, 'runtime-store', 'sessions')
    const stray = `${JSON.stringify({ id: 'task-stray', state: { task: task('task-stray') } })}\n`
    await writeFile(join(sessions, sessionFileName('task-stray')), stray)
    await writeFile(join(sessions, '.runtime-left.tmp'), 'partial')
    const said: string[] = []
    expect(Object.keys((await loaded(dataDir, text => void said.push(text))).tasks)).toEqual(['task-one', 'task-two'])
    expect((await readdir(sessions)).toSorted()).toEqual([sessionFileName('task-one'), sessionFileName('task-two')].toSorted())
    expect(await readFile(join(dataDir, 'runtime-store', 'unlisted', sessionFileName('task-stray')), 'utf8')).toBe(stray)
    expect(said).toEqual([expect.stringContaining(join('unlisted', sessionFileName('task-stray')))])
  })

  it('removes a session file a failed removal left behind, by the index’s record of the removal', async () => {
    const dataDir = await directory()
    const store = createSnapshotStore(dataDir)
    const state = await store.load()
    Object.assign(state, twoSessions())
    await store.commit(state)
    const file = join(dataDir, 'runtime-store', sessionPath('task-two'))
    const kept = await readFile(file, 'utf8')
    const { 'task-two': _gone, ...rest } = state.tasks
    // Removed without a tombstone: only the layout's own record says the file may go.
    const { 'create-two': _receipt, ...receipts } = state.receipts
    await store.commit({ ...state, tasks: rest, receipts })
    await store.close()
    await writeFile(file, kept)
    expect(Object.keys((await loaded(dataDir)).tasks)).toEqual(['task-one'])
    await expect(readFile(file)).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(readdir(join(dataDir, 'runtime-store', 'unlisted'))).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('after migrating runtime.json, removing a session leaves none of its content in any file of the data directory', async () => {
    const dataDir = await directory()
    const one = created('task-one', 'first conversation')
    const two = created('task-two', 'the secret conversation and its tool output')
    two.task.history.push({ role: 'tool', content: 'the secret tool output', toolCallId: 'call' })
    const legacy: RuntimeState = {
      ...emptyRuntimeState(),
      tasks: { 'task-one': one.task, 'task-two': two.task },
      receipts: {
        [one.key]: { taskId: 'task-one', payloadHash: 'a' },
        [two.key]: { taskId: 'task-two', payloadHash: 'b' },
        prompt: { taskId: 'task-two', payloadHash: 'c' },
      },
    }
    await writeFile(join(dataDir, 'runtime.json'), JSON.stringify(legacy))
    const store = createSnapshotStore(dataDir)
    const state = await store.load()
    const { 'task-two': _removed, ...rest } = state.tasks
    await store.commit({ ...state, tasks: rest, tombstones: { 'task-two': { deletedAt: '2026-12-02T00:00:00.000Z' } } })
    await store.close()
    const files = await everyFile(dataDir)
    expect(files.filter(file => file.text.includes('secret'))).toEqual([])
    // Its ID stays only where a retried request is answered from: the index's tombstone and receipts.
    expect(files.filter(file => file.text.includes('task-two')).map(file => file.path)).toEqual([join('runtime-store', 'index.json')])
    expect(files.some(file => file.text.includes('first conversation'))).toBe(true)
  })

  it('folds thousands of one session’s receipts without copying them for each one', async () => {
    const dataDir = await directory()
    const store = createSnapshotStore(dataDir)
    try {
      let state = await store.load()
      state = { ...state, tasks: { 'task-long': task('task-long') } }
      await store.commit(state, { immutableTasks: true })
      const receipts: RuntimeState['receipts'] = {}
      for (let n = 0; n < 5_000; n++) receipts[`prompt-${n}`] = { taskId: 'task-long', payloadHash: `${n}` }
      state = { ...state, tasks: { 'task-long': { ...task('task-long', 'later'), revision: 2 } }, receipts }
      const started = performance.now()
      await store.commit(state, { immutableTasks: true })
      // Bench note: copying the session's receipts for each one folded in (12.5M property copies for these 5,000) took
      // about 3 s on the Host's main thread here; one assignment per receipt takes about 3 ms.
      expect(performance.now() - started).toBeLessThan(1_500)
    } finally {
      await store.close()
    }
    expect(Object.keys((await loaded(dataDir)).receipts)).toHaveLength(5_000)
  })
})

function provider(calls: { count: number }): ModelProvider {
  return {
    id: 'fixture',
    name: 'Fixture provider',
    model: 'fixture-model',
    async *stream({ signal }) {
      signal.throwIfAborted()
      calls.count++
      yield { type: 'text', text: '完成' }
      yield { type: 'finish', reason: 'stop' }
    },
  }
}

describe('a Standard session whose file does not read back', () => {
  it('answers a retried create with its session, never running the request again', async () => {
    const dataDir = await directory()
    const calls = { count: 0 }
    const start = () =>
      createRuntime({
        dataDir,
        workspaceRoot: dataDir,
        registry: { acquire: () => ({ provider: provider(calls), tools: [], release: () => {} }) },
        providerId: 'fixture',
      })
    const first = start()
    const { sessionId } = await first.createTask({ prompt: 'Run once', requestId: 'first-request' })
    await vi.waitFor(async () => expect((await first.detail(sessionId)).summary.status).toBe('idle'), { timeout: 5_000 })
    await first.close()
    expect(calls.count).toBe(1)
    // The answer was lost, and the session's file no longer reads back.
    await writeFile(join(dataDir, 'runtime-store', sessionPath(sessionId)), 'not json')
    const again = start()
    try {
      expect(await again.listTasks()).toEqual([])
      expect(again.heldTaskIds!()).toEqual([sessionId])
      expect(await again.createTask({ prompt: 'Run once', requestId: 'first-request' })).toEqual({ sessionId })
      await expect(again.createTask({ prompt: 'Something else', requestId: 'first-request' })).rejects.toMatchObject({
        code: 'request-conflict',
      })
      expect(await again.listTasks()).toEqual([])
      expect(calls.count).toBe(1)
    } finally {
      await again.close()
    }
    expect(await readFile(join(dataDir, 'runtime-store', sessionPath(sessionId)), 'utf8')).toBe('not json')
  })

  it('keeps the unidentified creation receipts of a session made before messages carried the request in the index', async () => {
    const dataDir = await directory()
    // An older runtime.json: the session's first message has no requestId, so nothing says which receipt created it.
    const old = task('task-old')
    const key = createReceiptKey('old-request')
    const state: RuntimeState = {
      ...emptyRuntimeState(),
      tasks: { 'task-old': old },
      receipts: {
        [key]: { taskId: 'task-old', payloadHash: 'a' },
        'steer-old': { taskId: 'task-old', payloadHash: 's', steer: 'injected' },
      },
    }
    await writeFile(join(dataDir, 'runtime.json'), JSON.stringify(state))
    expect(await loaded(dataDir)).toEqual(state)
    const index = JSON.parse(await readFile(join(dataDir, 'runtime-store', 'index.json'), 'utf8'))
    expect(Object.keys(index.state.receipts)).toEqual([key])
    // Its file no longer reads back: the receipt still answers a retried create.
    await writeFile(join(dataDir, 'runtime-store', sessionPath('task-old')), 'not json')
    const store = createSnapshotStore(dataDir)
    try {
      expect((await store.load()).receipts[key]).toEqual({ taskId: 'task-old', payloadHash: 'a' })
      expect(store.held!()).toEqual(['task-old'])
    } finally {
      await store.close()
    }
  })

  it('moves such a receipt out of a session file only once an index that has it is on disk', async () => {
    const dataDir = await directory()
    const old = task('task-old')
    const key = createReceiptKey('old-request')
    const receipt = { taskId: 'task-old', payloadHash: 'a' }
    const sessionsDir = join(dataDir, 'runtime-store', 'sessions')
    const sessionText = async () => JSON.parse(await readFile(join(sessionsDir, sessionFileName('task-old')), 'utf8'))
    // A layout an earlier version wrote: the receipt is in the session's own file.
    const first = createSnapshotStore(dataDir)
    await first.load()
    await first.commit({ ...emptyRuntimeState(), tasks: { 'task-old': old }, receipts: { [key]: receipt } })
    await first.close()
    expect((await sessionText()).state.receipts).toEqual({ [key]: receipt })
    // A crash before the index: the session's file still has it.
    const { fs } = recording(dataDir, target => target === 'index.json')
    const crashing = createSnapshotStore(dataDir, { fs })
    const loadedState = await crashing.load()
    const later = { ...loadedState, tasks: { 'task-old': task('task-old', 'later') } }
    await expect(crashing.commit(later, { immutableTasks: true })).rejects.toThrow('Crashed before index.json')
    await crashing.close()
    expect((await sessionText()).state.receipts).toEqual({ [key]: receipt })
    expect((await loaded(dataDir)).receipts[key]).toEqual(receipt)
    // Committed: the index has it, and the next write of the session leaves it out of the file.
    const store = createSnapshotStore(dataDir)
    try {
      const current = await store.load()
      await store.commit({ ...current, tasks: { 'task-old': task('task-old', 'one') } }, { immutableTasks: true })
      const index = JSON.parse(await readFile(join(dataDir, 'runtime-store', 'index.json'), 'utf8'))
      expect(index.state.receipts).toEqual({ [key]: receipt })
      expect((await sessionText()).state.receipts).toEqual({ [key]: receipt })
      const next = { ...current, tasks: { 'task-old': task('task-old', 'two') } }
      await store.commit(next, { immutableTasks: true })
      expect((await sessionText()).state.receipts).toBeUndefined()
    } finally {
      await store.close()
    }
    expect((await loaded(dataDir)).receipts[key]).toEqual(receipt)
  })
})

describe('per-session commit concurrency', () => {
  it('lets another session commit and finish turns while one session file write is blocked, preserving both on reload', async () => {
    const dataDir = await directory()
    let blockedTarget: string | undefined
    let enteredBlockedRename!: () => void
    const blockedEntered = new Promise<void>(resolve => {
      enteredBlockedRename = resolve
    })
    let releaseBlockedRename!: () => void
    const blockedGate = new Promise<void>(resolve => {
      releaseBlockedRename = resolve
    })
    const fs: AtomicWriteFs = {
      open: (path, flags, mode) => open(path, flags, mode),
      async rename(from, to) {
        const target = relative(join(dataDir, 'runtime-store'), to)
        if (blockedTarget && target === blockedTarget) {
          enteredBlockedRename()
          await blockedGate
        }
        await rename(from, to)
      },
    }
    const store = createSnapshotStore(dataDir, { fs })
    const calls = { count: 0 }
    const runtime = createRuntime({
      dataDir,
      workspaceRoot: dataDir,
      store,
      registry: { acquire: () => ({ provider: provider(calls), tools: [], release: () => {} }) },
      providerId: 'fixture',
    })
    let sessionA = ''
    let sessionB = ''
    try {
      sessionA = (await runtime.createTask({ prompt: 'init A', requestId: 'create-a' })).sessionId
      sessionB = (await runtime.createTask({ prompt: 'init B', requestId: 'create-b' })).sessionId
      await vi.waitFor(async () => expect((await runtime.detail(sessionA)).summary.status).toBe('idle'), { timeout: 5_000 })
      await vi.waitFor(async () => expect((await runtime.detail(sessionB)).summary.status).toBe('idle'), { timeout: 5_000 })

      // Block Session A's next session-file rename while sending follow-up prompts to both sessions.
      blockedTarget = sessionPath(sessionA)
      const promptA = runtime.prompt(sessionA, 'second A', 'prompt-a-2')
      await blockedEntered

      // Session B must NOT be blocked by Session A's in-flight file write: it accepts its prompt, runs its turn,
      // and persists to disk while Session A is still paused inside rename().
      await runtime.prompt(sessionB, 'second B', 'prompt-b-2')
      await vi.waitFor(
        async () => {
          const detailB = await runtime.detail(sessionB)
          expect(detailB.summary.status).toBe('idle')
          expect(detailB.messages.some(m => m.text === 'second B')).toBe(true)
          const onDiskB = await readFile(join(dataDir, 'runtime-store', sessionPath(sessionB)), 'utf8')
          expect(onDiskB).toContain('second B')
        },
        { timeout: 5_000 },
      )

      // Release Session A and verify both sessions settle cleanly without clobbering each other.
      blockedTarget = undefined
      releaseBlockedRename()
      await promptA
      await vi.waitFor(
        async () => {
          const detailA = await runtime.detail(sessionA)
          expect(detailA.summary.status).toBe('idle')
          expect(detailA.messages.some(m => m.text === 'second A')).toBe(true)
        },
        { timeout: 5_000 },
      )
    } finally {
      releaseBlockedRename()
      await runtime.close()
    }

    const back = await loaded(dataDir)
    expect(back.tasks[sessionA]?.messages.some(m => m.text === 'second A')).toBe(true)
    expect(back.tasks[sessionB]?.messages.some(m => m.text === 'second B')).toBe(true)
    expect(Object.keys(back.receipts)).toEqual(expect.arrayContaining([createReceiptKey('create-a'), createReceiptKey('create-b')]))
    expect(Object.values(back.receipts).filter(r => r.taskId === sessionA)).toHaveLength(2)
    expect(Object.values(back.receipts).filter(r => r.taskId === sessionB)).toHaveLength(2)
  })
})
