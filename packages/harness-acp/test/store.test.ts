import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { constants } from 'node:fs'
import { copyFile, cp, mkdtemp, open, readFile, readdir, readlink, rename, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  bootId,
  bootTime,
  deepFreeze,
  nodeFs,
  pidNamespace,
  sessionFileName,
  sessionLogName,
  type AtomicWriteFs,
} from '@latch-code/core/node-kit'
import type { Message } from '@latch-code/protocol'
import type { AppError } from '@latch-code/sdk'
import { readStoredSession, writeStoredSession } from '@latch-code/testkit'
import { createAcpStore, emptyAcpState, type AcpState, type AcpStoreOptions, type AcpTask } from '../src/store.ts'
import { commitAll } from './helpers/stored.ts'

const roots: string[] = []
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
})

async function directory(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'latch-acp-store-'))
  roots.push(root)
  return root
}

function task(id: string, text = id): AcpTask {
  return {
    summary: { id, title: id, status: 'idle', updatedAt: '2026-12-01T00:00:00.000Z' },
    messages: [{ id: `${id}-user`, role: 'user', text, requestId: `${id}-request` }],
    revision: 1,
    acp: { cwd: '/work', turnSeq: 1 },
  }
}

/** Two sessions, each with its creation and prompt receipt, and a removed session's receipt. */
function twoSessions(): AcpState {
  const state = emptyAcpState()
  for (const id of ['session-one', 'session-two']) {
    state.tasks[id] = task(id)
    state.receipts[`create-${id}`] = { taskId: id, payloadHash: 'c', kind: 'create' }
    state.receipts[`prompt-${id}`] = { taskId: id, payloadHash: 'p', kind: 'prompt' }
  }
  state.receipts['create-gone'] = { taskId: 'gone', payloadHash: 'g', kind: 'create', deleted: true }
  state.customModels = ['typed-model']
  return state
}

/** Records every rename into the store and throws, as a crash would stop the write there, on the first that `crash` names. */
function recording(dataDir: string, crash?: (target: string) => boolean): { fs: AtomicWriteFs; renamed: string[] } {
  const renamed: string[] = []
  return {
    renamed,
    fs: {
      ...nodeFs,
      async rename(from, to) {
        const target = relative(join(dataDir, 'acp-store'), to)
        if (crash?.(target)) throw new Error(`Crashed before ${target}`)
        await rename(from, to)
        renamed.push(target)
      },
    },
  }
}

const sessionPath = (id: string) => join('sessions', sessionLogName(id))

async function written(dataDir: string, state: AcpState, options: Parameters<typeof createAcpStore>[1] = {}): Promise<void> {
  const store = createAcpStore(dataDir, options)
  try {
    await store.load()
    await commitAll(store, state)
  } finally {
    await store.close()
  }
}

async function loaded(dataDir: string, log?: (text: string) => void): Promise<AcpState> {
  const store = createAcpStore(dataDir, log ? { log } : {})
  try {
    return await store.load()
  } finally {
    await store.close()
  }
}

/** What another reader finds while the store is open. */
async function loadedCopy(dataDir: string): Promise<AcpState> {
  const copy = await directory()
  await cp(join(dataDir, 'acp-store'), join(copy, 'acp-store'), { recursive: true })
  return loaded(copy)
}

/** Puts a session's file into the form earlier versions wrote. */
async function asEarlier(dataDir: string, id: string): Promise<void> {
  const file = join(dataDir, 'acp-store', sessionPath(id))
  await writeStoredSession(file, id, await readStoredSession(file))
}

describe('the ACP store, one log per session', () => {
  it('reads back what it wrote, each session with its own receipts and the index with the rest', async () => {
    const dataDir = await directory()
    const state = twoSessions()
    // A short ID is named by its hash, never by itself.
    state.tasks.t1 = task('t1')
    await written(dataDir, state)
    expect(await loaded(dataDir)).toEqual(state)
    expect((await readdir(join(dataDir, 'acp-store', 'sessions'))).sort()).toEqual(
      ['session-one', 'session-two', 't1'].map(sessionLogName).sort(),
    )
    const index = JSON.parse(await readFile(join(dataDir, 'acp-store', 'index.json'), 'utf8'))
    expect(index.order).toEqual(['session-one', 'session-two', 't1'])
    expect(Object.keys(index.state.receipts).sort()).toEqual(['create-gone', 'create-session-one', 'create-session-two'])
    const one = await readStoredSession(join(dataDir, 'acp-store', sessionPath('session-one')))
    expect(Object.keys(one.receipts!)).toEqual(['prompt-session-one'])
  })

  it('appends what changed to the session’s own log, and replaces the index only when it changed', async () => {
    const dataDir = await directory()
    const { fs, renamed } = recording(dataDir)
    const store = createAcpStore(dataDir, { fs })
    const sizes = async () =>
      Promise.all(['session-one', 'session-two'].map(async id => (await stat(join(dataDir, 'acp-store', sessionPath(id)))).size))
    try {
      const state = await store.load()
      Object.assign(state, twoSessions())
      await commitAll(store, state)
      // An empty index first, then the sessions, then the index that lists them.
      expect(renamed).toEqual(['index.json', sessionPath('session-one'), sessionPath('session-two'), 'index.json'])
      renamed.length = 0
      const [one, two] = (await sizes()) as [number, number]

      // A prompt: the user message and its receipt, in one commit at the end of the session's log.
      state.tasks['session-two']!.messages.push({ id: 'again', role: 'user', text: 'again', requestId: 'r2' })
      state.receipts['prompt-again'] = { taskId: 'session-two', payloadHash: 'q', kind: 'prompt' }
      const bytes = await store.commit(state, 'session-two', ['prompt-again'])
      expect(await sizes()).toEqual([one, two + bytes])
      const log = await readFile(join(dataDir, 'acp-store', sessionPath('session-two')), 'utf8')
      const lines = log.slice(two).trimEnd().split('\n')
      expect(lines.map(line => line.split(',', 2).join())).toEqual([
        '["b","1"',
        '["h","task"',
        '["h","receipt/prompt-again"',
        '["c",{"n":2',
      ])

      // Nothing changed: nothing written.
      await commitAll(store, state)
      expect(await sizes()).toEqual([one, two + bytes])
      expect(renamed).toEqual([])

      state.catalogueRead = { definitionHash: 'a'.repeat(64), at: '2026-12-01T00:00:00.000Z', ok: true }
      await store.commitIndex(state)
      expect(renamed).toEqual(['index.json'])
      renamed.length = 0

      // A removal: the index first, then the file goes.
      delete state.tasks['session-two']
      for (const [key, receipt] of Object.entries(state.receipts)) {
        if (receipt.taskId !== 'session-two') continue
        if (receipt.kind === 'create') receipt.deleted = true
        else delete state.receipts[key]
      }
      await store.commitIndex(state)
      expect(renamed).toEqual(['index.json'])
      expect(await readdir(join(dataDir, 'acp-store', 'sessions'))).toEqual([sessionLogName('session-one')])
    } finally {
      await store.close()
    }
    const back = await loaded(dataDir)
    expect(Object.keys(back.tasks)).toEqual(['session-one'])
    expect(back.receipts['create-session-two']).toMatchObject({ deleted: true })
  })

  it('serializes one row of 10,000 when one changed, and nothing of the session’s other records', async () => {
    const dataDir = await directory()
    const store = createAcpStore(dataDir)
    try {
      const state = await store.load()
      let serialized: string[] = []
      const counted = (id: string, text: string): Message => {
        const toJSON = () => (serialized.push(id), {})
        return { id, role: 'assistant', text, turn: Object.defineProperty({}, 'toJSON', { value: toJSON }) }
      }
      state.tasks['session-long'] = { ...task('session-long'), messages: [] }
      const { messages } = state.tasks['session-long']
      for (let n = 0; n < 10_000; n++) messages.push(counted(`row-${n}`, 'x'.repeat(100)))
      state.tasks['session-long'].config = [{ id: 'model', name: 'Model', currentValue: 'a', options: [{ value: 'a', name: 'A' }] }]
      await commitAll(store, state)
      expect(serialized).toHaveLength(10_000)
      serialized = []
      messages[5_000] = counted('row-5000', 'edited')
      state.tasks['session-long'].revision++
      const bytes = await store.commit(state, 'session-long')
      expect(serialized).toEqual(['row-5000'])
      expect(bytes).toBeLessThan(1_000)
    } finally {
      await store.close()
    }
    expect((await loaded(dataDir)).tasks['session-long']!.messages[5_000]!.text).toBe('edited')
  })

  it('looks only at the receipts it is told of', async () => {
    const dataDir = await directory()
    const initial = twoSessions()
    for (let i = 0; i < 128; i++) initial.receipts[`other-${i}`] = { taskId: 'session-two', payloadHash: 'p', kind: 'prompt' }
    await written(dataDir, initial)
    const store = createAcpStore(dataDir)
    try {
      const state = await store.load()
      let enumerations = 0
      const reads: string[] = []
      state.receipts = new Proxy(state.receipts, {
        ownKeys(target) {
          enumerations++
          return Reflect.ownKeys(target)
        },
        get(target, key, receiver) {
          if (typeof key === 'string') reads.push(key)
          return Reflect.get(target, key, receiver)
        },
      })
      state.receipts['steer-one'] = { taskId: 'session-one', payloadHash: 's', kind: 'steer', steer: 'sending' }
      await store.commit(state, 'session-one', ['steer-one'])
      const file = join(dataDir, 'acp-store', sessionPath('session-one'))
      expect((await readStoredSession(file)).receipts!['steer-one']).toMatchObject({ steer: 'sending' })
      delete state.receipts['steer-one']
      await store.commit(state, 'session-one', ['steer-one'])
      expect(reads).toEqual(['steer-one', 'steer-one'])
      expect(enumerations).toBe(0)
    } finally {
      await store.close()
    }
    expect((await loaded(dataDir)).receipts).toEqual(initial.receipts)
  })

  it('reads back the session as it is in memory through every edit of its rows and of a subagent’s steps', async () => {
    const dataDir = await directory()
    const store = createAcpStore(dataDir)
    const id = 'session-rows'
    const row = (n: number | string): Message => ({ id: `row-${n}`, role: 'assistant', text: `第 ${n} 行 😀\u2028`, state: 'completed' })
    const agent = (steps: Message[]): Message => ({
      id: 'agent',
      role: 'tool',
      text: 'work',
      subagent: { title: 'work', status: 'running', steps },
    })
    try {
      const state = await store.load()
      const messages: Message[] = [row(1), row(2), agent([row('a'), agent([row('deep')])]), row(3)]
      state.tasks[id] = { ...task(id), messages }
      await commitAll(store, state)
      const file = join(dataDir, 'acp-store', sessionPath(id))
      const check = async () => expect((await readStoredSession(file)).task).toEqual(state.tasks[id])
      await check()
      // What is written is frozen from then on, all the way down: an edit replaces the row, and its parents.
      expect(() => void (messages[1]!.text = 'in place')).toThrow(TypeError)
      expect(() => void messages[2]!.subagent!.steps.push(row('b'))).toThrow(TypeError)
      messages[1] = { ...messages[1]!, text: 'edited' }
      messages.push(row(4))
      await store.commit(state, id)
      await check()
      const [a, nested] = messages[2]!.subagent!.steps
      messages[2] = agent([a!, { ...nested!, subagent: { ...nested!.subagent!, steps: [...nested!.subagent!.steps, row('deeper')] } }])
      const before = (await stat(file)).size
      await store.commit(state, id)
      await check()
      // The step that is new, and the rows above it: neither the step beside it nor its text.
      const appended = (await readFile(file, 'utf8')).slice(
        Buffer.from(await readFile(file))
          .subarray(0, before)
          .toString('utf8').length,
      )
      expect([...appended.matchAll(/^\["b","([^"]+)"/gmu)].map(match => match[1])).toEqual(['2', '2/1', '2/1/1'])
      messages.splice(0, 1)
      messages.reverse()
      messages[2] = row('a plain row now')
      await store.commit(state, id)
      await check()
    } finally {
      await store.close()
    }
    const back = await loaded(dataDir)
    expect(back.tasks[id]!.messages.map(message => message.id)).toEqual(['row-4', 'row-3', 'row-a plain row now', 'row-2'])
  })

  it('gives a large field, the open reply and each receipt a record of its own, written only when it changed', async () => {
    const dataDir = await directory()
    const store = createAcpStore(dataDir)
    const file = join(dataDir, 'acp-store', sessionPath('session-one'))
    try {
      const state = await store.load()
      Object.assign(state, twoSessions())
      const one = state.tasks['session-one']!
      one.acp.seed = 'a long seed'
      await commitAll(store, state)
      const since = async (change: () => void): Promise<string[]> => {
        const before = (await readFile(file, 'utf8')).length
        change()
        await store.commit(state, 'session-one')
        return [...(await readFile(file, 'utf8')).slice(before).matchAll(/^\["h","([^"]+)"/gmu)].map(match => match[1]!)
      }
      expect(await since(() => void (one.acp.liveDraft = { id: 'draft', text: 'so far', createdAt: '2026-12-01T00:00:00.000Z' }))).toEqual([
        'acp.liveDraft',
      ])
      expect(await since(() => void one.revision++)).toEqual(['task'])
      expect(await since(() => void (one.plan = [{ content: 'step', status: 'pending', priority: 'medium' }]))).toEqual(['plan'])
      // Gone, it has no line: the commit no longer names it.
      expect(await since(() => void delete one.acp.liveDraft)).toEqual([])
      expect((await loadedCopy(dataDir)).tasks['session-one']).toEqual(one)
    } finally {
      await store.close()
    }
  })

  it('writes a receipt again whose commit failed', async () => {
    const dataDir = await directory()
    await written(dataDir, twoSessions())
    let fail = true
    const fs: AtomicWriteFs = {
      ...nodeFs,
      async open(path, flags, mode) {
        if (fail && path.endsWith(sessionLogName('session-one')) && typeof flags === 'number' && flags & constants.O_RDWR)
          throw new Error('The disk is full')
        return open(path, flags, mode)
      },
    }
    const store = createAcpStore(dataDir, { fs })
    try {
      const state = await store.load()
      state.receipts['steer-retry'] = { taskId: 'session-one', payloadHash: 's', kind: 'steer', steer: 'sending' }
      await expect(store.commit(state, 'session-one', ['steer-retry'])).rejects.toThrow('The disk is full')
      fail = false
      await store.commit(state, 'session-one', ['steer-retry'])
    } finally {
      await store.close()
    }
    expect((await loaded(dataDir)).receipts['steer-retry']).toMatchObject({ steer: 'sending' })
  })

  it('writes the index again whose write failed', async () => {
    const dataDir = await directory()
    await written(dataDir, twoSessions())
    let fail = true
    const { fs } = recording(dataDir, target => fail && target === 'index.json')
    const store = createAcpStore(dataDir, { fs })
    try {
      const state = await store.load()
      state.customModels = ['new-model']
      await expect(store.commitIndex(state)).rejects.toThrow('Crashed before index.json')
      fail = false
      await store.commitIndex(state)
    } finally {
      await store.close()
    }
    expect((await loaded(dataDir)).customModels).toEqual(['new-model'])
  })

  it('lists a new session, and answers its creation, only once the session itself is on disk', async () => {
    const dataDir = await directory()
    const store = createAcpStore(dataDir)
    const index = async () => JSON.parse(await readFile(join(dataDir, 'acp-store', 'index.json'), 'utf8'))
    try {
      const state = await store.load()
      Object.assign(state, twoSessions())
      await store.commit(state, 'session-two')
      await store.commitIndex(state)
      expect(store.isListed('session-one')).toBe(false)
      expect(await index()).toMatchObject({ order: ['session-two'] })
      expect((await index()).state.receipts).not.toHaveProperty('create-session-one')
      await store.commit(state, 'session-one')
      await store.commitIndex(state)
      expect((await index()).order).toEqual(['session-one', 'session-two'])
      expect((await index()).state.receipts).toHaveProperty('create-session-one')
    } finally {
      await store.close()
    }
  })

  it('reads sessions in the form of earlier versions, and writes each in the new one at its next commit', async () => {
    const dataDir = await directory()
    const state = twoSessions()
    state.tasks['session-two']!.acp.liveDraft = { id: 'draft', text: 'so far', createdAt: '2026-12-01T00:00:00.000Z' }
    await written(dataDir, state)
    const sessions = join(dataDir, 'acp-store', 'sessions')
    for (const id of Object.keys(state.tasks)) await asEarlier(dataDir, id)
    // As the earlier version left it: its index has layout 1.
    const index = join(dataDir, 'acp-store', 'index.json')
    await writeFile(index, JSON.stringify({ ...JSON.parse(await readFile(index, 'utf8')), layout: 1 }))
    const store = createAcpStore(dataDir)
    try {
      const read = await store.load()
      expect(read).toEqual(state)
      expect([...store.old()].sort()).toEqual(['session-one', 'session-two'])
      // Opening changes nothing.
      expect((await readdir(sessions)).sort()).toEqual(['session-one', 'session-two'].map(sessionFileName).sort())
      await store.commit(read, 'session-one')
      expect(store.old()).toEqual(['session-two'])
      expect((await readdir(sessions)).sort()).toEqual([sessionLogName('session-one'), sessionFileName('session-two')].sort())
      expect(JSON.parse(await readFile(index, 'utf8')).layout).toBe(2)
    } finally {
      await store.close()
    }
    expect(await loaded(dataDir)).toEqual(state)
  })

  it('migrates acp.json on the first load and deletes it once the layout reads back as it', async () => {
    const dataDir = await directory()
    const state = twoSessions()
    const legacy = JSON.stringify(state)
    await writeFile(join(dataDir, 'acp.json'), legacy)
    // Backups an earlier version kept beside its migration hold sessions removed since: they go too.
    await writeFile(join(dataDir, 'acp.json.migrated'), legacy)
    await writeFile(join(dataDir, 'acp.json.migrated.2'), legacy)
    const said: string[] = []
    expect(await loaded(dataDir, text => void said.push(text))).toEqual(state)
    expect((await readdir(dataDir)).filter(name => name.startsWith('acp.json'))).toEqual([])
    expect(said).toEqual([expect.stringContaining('已删除原来的单个文件')])
    // Opened again, it reads the layout.
    expect(await loaded(dataDir)).toEqual(state)
  })

  it('refuses a corrupt acp.json as before and keeps it, writing nothing', async () => {
    const dataDir = await directory()
    await writeFile(join(dataDir, 'acp.json'), '{broken')
    await expect(loaded(dataDir)).rejects.toMatchObject({ status: 500, code: 'store-corrupt' })
    expect(await readFile(join(dataDir, 'acp.json'), 'utf8')).toBe('{broken')
    await expect(readdir(join(dataDir, 'acp-store', 'sessions'))).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('finishes a migration that a crash stopped before its index, and one stopped before the old file went', async () => {
    const dataDir = await directory()
    const state = twoSessions()
    const legacy = JSON.stringify(state)
    await writeFile(join(dataDir, 'acp.json'), legacy)
    // A crash before the migration's index: both sessions are on disk, the old file is where it was.
    const { fs } = recording(dataDir, target => target === 'index.json')
    await expect(createAcpStore(dataDir, { fs }).load()).rejects.toMatchObject({ code: 'store-corrupt' })
    expect((await readdir(join(dataDir, 'acp-store', 'sessions'))).length).toBe(2)
    await expect(readFile(join(dataDir, 'acp-store', 'index.json'))).rejects.toMatchObject({ code: 'ENOENT' })
    expect(await readFile(join(dataDir, 'acp.json'), 'utf8')).toBe(legacy)
    expect(await loaded(dataDir)).toEqual(state)
    await expect(readFile(join(dataDir, 'acp.json'), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })

    // A crash after the index, before the old file went: the index records this very file, which then goes.
    await writeFile(join(dataDir, 'acp.json'), legacy)
    expect(await loaded(dataDir)).toEqual(state)
    await expect(readFile(join(dataDir, 'acp.json'), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })
    // Unless the layout no longer reads back as its migration: then both stay as they are.
    await writeFile(join(dataDir, 'acp.json'), legacy)
    await writeFile(join(dataDir, 'acp-store', sessionPath('session-one')), '{}')
    await expect(loaded(dataDir)).rejects.toMatchObject({ code: 'store-corrupt' })
    expect(await readFile(join(dataDir, 'acp.json'), 'utf8')).toBe(legacy)
    expect(await readFile(join(dataDir, 'acp-store', sessionPath('session-one')), 'utf8')).toBe('{}')
  })

  it('refuses an acp.json written after the migration, changing neither copy', async () => {
    const dataDir = await directory()
    await writeFile(join(dataDir, 'acp.json'), JSON.stringify(twoSessions()))
    await loaded(dataDir)
    // An older version ran here again: it found no acp.json and started one of its own.
    const older = JSON.stringify({ ...emptyAcpState(), tasks: { 'session-new': task('session-new') } })
    await writeFile(join(dataDir, 'acp.json'), older)
    const index = await readFile(join(dataDir, 'acp-store', 'index.json'), 'utf8')
    await expect(loaded(dataDir)).rejects.toMatchObject({ status: 409, code: 'store-conflict' })
    expect(await readFile(join(dataDir, 'acp.json'), 'utf8')).toBe(older)
    expect(await readFile(join(dataDir, 'acp-store', 'index.json'), 'utf8')).toBe(index)
  })

  it('after a crash between the session files and the index, loads the last index with every session at a complete version', async () => {
    const dataDir = await directory()
    const before = twoSessions()
    await written(dataDir, before)
    const { fs } = recording(dataDir, target => target === 'index.json')
    const store = createAcpStore(dataDir, { fs })
    const state = await store.load()
    // A prompt to one session and a new session with its creation receipt, in one write.
    state.tasks['session-one']!.messages.push({ id: 'later', role: 'user', text: 'later', requestId: 'later' })
    state.receipts['prompt-later'] = { taskId: 'session-one', payloadHash: 'l', kind: 'prompt' }
    state.tasks['session-new'] = task('session-new')
    state.receipts['create-new'] = { taskId: 'session-new', payloadHash: 'n', kind: 'create' }
    await expect(commitAll(store, state, ['session-one', 'session-new'])).rejects.toThrow('Crashed before index.json')
    await store.close()
    expect(await readdir(join(dataDir, 'acp-store', 'sessions'))).toContain(sessionLogName('session-new'))
    const back = await loaded(dataDir)
    // The new session was never acknowledged: no index lists it, and its file is moved aside, not loaded and not deleted.
    // No receipt lacks its session.
    expect(Object.keys(back.tasks)).toEqual(['session-one', 'session-two'])
    expect(back.receipts['create-new']).toBeUndefined()
    expect(await readdir(join(dataDir, 'acp-store', 'sessions'))).not.toContain(sessionLogName('session-new'))
    expect(await readdir(join(dataDir, 'acp-store', 'unlisted'))).toEqual([sessionLogName('session-new')])
    // The prompt landed with its receipt, in the session's own file.
    expect(back.tasks['session-one']!.messages.at(-1)).toMatchObject({ id: 'later', requestId: 'later' })
    expect(back.receipts['prompt-later']).toMatchObject({ taskId: 'session-one' })
    expect(back.tasks['session-two']).toEqual(before.tasks['session-two'])
  })

  it('after a crash past the index of a removal, removes the session file left behind', async () => {
    const dataDir = await directory()
    await written(dataDir, twoSessions())
    const kept = join(await directory(), 'kept.json')
    await copyFile(join(dataDir, 'acp-store', sessionPath('session-two')), kept)
    const store = createAcpStore(dataDir)
    const state = await store.load()
    delete state.tasks['session-two']
    state.receipts['create-session-two']!.deleted = true
    delete state.receipts['prompt-session-two']
    await store.commitIndex(state)
    await store.close()
    // As if the unlink after the index had not happened.
    await copyFile(kept, join(dataDir, 'acp-store', sessionPath('session-two')))
    const back = await loaded(dataDir)
    expect(Object.keys(back.tasks)).toEqual(['session-one'])
    expect(back.receipts['create-session-two']).toMatchObject({ deleted: true })
    expect(await readdir(join(dataDir, 'acp-store', 'sessions'))).toEqual([sessionLogName('session-one')])
  })

  it('holds back a session whose file does not read, keeps the file as it is, and opens the others', async () => {
    const dataDir = await directory()
    await written(dataDir, twoSessions())
    const broken = join(dataDir, 'acp-store', sessionPath('session-two'))
    await writeFile(broken, '{"id":"session-two","state":{"task":')
    const said: string[] = []
    const store = createAcpStore(dataDir, { log: text => void said.push(text) })
    try {
      const state = await store.load()
      expect(Object.keys(state.tasks)).toEqual(['session-one'])
      // Its creation receipt stays in the index: a retried create is still answered.
      expect(state.receipts['create-session-two']).toMatchObject({ taskId: 'session-two' })
      expect(said).toEqual([expect.stringContaining('session-two')])
      state.tasks['session-one']!.messages.push({ id: 'more', role: 'assistant', text: 'more' })
      state.customModels = ['another']
      await commitAll(store, state)
    } finally {
      await store.close()
    }
    expect(await readFile(broken, 'utf8')).toBe('{"id":"session-two","state":{"task":')
    const index = JSON.parse(await readFile(join(dataDir, 'acp-store', 'index.json'), 'utf8'))
    expect(index.order).toEqual(['session-one', 'session-two'])
    // A session file that does not match the schema is held back the same way.
    await writeFile(broken, JSON.stringify({ id: 'session-two', state: { task: { summary: { id: 'session-two' } } } }))
    expect(Object.keys((await loaded(dataDir)).tasks)).toEqual(['session-one'])
  })

  it('saves a readable session when a held session came first in the index', async () => {
    const dataDir = await directory()
    await written(dataDir, twoSessions())
    const broken = join(dataDir, 'acp-store', sessionPath('session-one'))
    await writeFile(broken, 'broken')
    const store = createAcpStore(dataDir, { log: () => {} })
    try {
      const state = await store.load()
      const task = state.tasks['session-two']!
      task.revision++
      await store.commit(state, 'session-two')
    } finally {
      await store.close()
    }
    expect(await readFile(broken, 'utf8')).toBe('broken')
    const back = await loaded(dataDir, () => {})
    expect(back.tasks['session-two']?.revision).toBe(2)
    expect(back.receipts['create-session-one']).toMatchObject({ taskId: 'session-one' })
  })

  it('refuses a missing index beside session files instead of starting empty', async () => {
    const dataDir = await directory()
    await written(dataDir, twoSessions())
    await rm(join(dataDir, 'acp-store', 'index.json'))
    await expect(loaded(dataDir)).rejects.toMatchObject({ code: 'store-corrupt' })
    expect((await readdir(join(dataDir, 'acp-store', 'sessions'))).length).toBe(2)
  })

  it('refuses an index that lost a session its creation receipt names, before tidying anything, and keeps the file', async () => {
    const dataDir = await directory()
    await written(dataDir, twoSessions())
    const indexPath = join(dataDir, 'acp-store', 'index.json')
    const index = JSON.parse(await readFile(indexPath, 'utf8'))
    // Damage: the order lost session-two while its creation receipt, kept in the index, still names it.
    await writeFile(indexPath, JSON.stringify({ ...index, order: ['session-one'] }))
    const file = join(dataDir, 'acp-store', sessionPath('session-two'))
    const before = await readFile(file, 'utf8')
    await expect(loaded(dataDir)).rejects.toMatchObject({ status: 500, code: 'store-corrupt' })
    expect(await readFile(file, 'utf8')).toBe(before)
    await expect(readdir(join(dataDir, 'acp-store', 'unlisted'))).rejects.toMatchObject({ code: 'ENOENT' })
    // Put right, it opens as before.
    await writeFile(indexPath, JSON.stringify(index))
    expect(Object.keys((await loaded(dataDir)).tasks)).toEqual(['session-one', 'session-two'])
  })

  it('reports the sessions it holds back', async () => {
    const dataDir = await directory()
    await written(dataDir, twoSessions())
    await writeFile(join(dataDir, 'acp-store', sessionPath('session-two')), 'not json')
    const store = createAcpStore(dataDir, { log: () => {} })
    try {
      await store.load()
      expect(store.held()).toEqual(['session-two'])
    } finally {
      await store.close()
    }
  })

  it('after migrating acp.json, removing a session leaves none of its content in any file of the data directory', async () => {
    const dataDir = await directory()
    const state = twoSessions()
    state.tasks['session-two']!.messages.push({ id: 'tool', role: 'tool', text: 'the secret tool output' })
    state.tasks['session-two']!.messages[0]!.text = 'the secret conversation'
    // A session with no creation receipt (one brought in from the agent's own record): only the layout records its removal.
    state.tasks['session-imported'] = task('session-imported', 'the imported secret')
    await writeFile(join(dataDir, 'acp.json'), JSON.stringify(state))
    const store = createAcpStore(dataDir, { log: () => {} })
    const back = await store.load()
    const leftovers: Record<string, string> = {}
    for (const id of ['session-two', 'session-imported']) {
      leftovers[id] = await readFile(join(dataDir, 'acp-store', sessionPath(id)), 'utf8')
      delete back.tasks[id]
      for (const [key, receipt] of Object.entries(back.receipts)) {
        if (receipt.taskId !== id) continue
        if (receipt.kind === 'create') receipt.deleted = true
        else delete back.receipts[key]
      }
    }
    await store.commitIndex(back)
    await store.close()
    const everyFile = async () =>
      Promise.all(
        (await readdir(dataDir, { recursive: true, withFileTypes: true }))
          .filter(entry => entry.isFile())
          .map(async entry => ({
            path: relative(dataDir, join(entry.parentPath, entry.name)),
            text: await readFile(join(entry.parentPath, entry.name), 'utf8'),
          })),
      )
    const check = async () => {
      const files = await everyFile()
      expect(files.filter(file => file.text.includes('secret'))).toEqual([])
      // The IDs stay only in the index: in the creation receipt marked deleted, which answers a retried create, and in its
      // record of the removal until the index is next written.
      for (const id of ['session-two', 'session-imported'])
        expect(files.filter(file => file.text.includes(id)).map(file => file.path)).toEqual([join('acp-store', 'index.json')])
    }
    await check()
    // As if the unlinks after the index had not happened: the next open removes them, by the receipt or by the layout's
    // own record of the removal, and moves nothing aside.
    for (const [id, text] of Object.entries(leftovers)) await writeFile(join(dataDir, 'acp-store', sessionPath(id)), text)
    expect(Object.keys((await loaded(dataDir)).tasks)).toEqual(['session-one'])
    await check()
    // The next index written drops the removals that are complete.
    const later = createAcpStore(dataDir)
    const again = await later.load()
    again.customModels = ['another']
    await later.commitIndex(again)
    await later.close()
    const index = await readFile(join(dataDir, 'acp-store', 'index.json'), 'utf8')
    expect(index).not.toContain('session-imported')
    expect(JSON.parse(index)).not.toHaveProperty('removed')
  })
})

describe('the lock of the ACP store', () => {
  const BOOT = 'a1a1a1a1-0000-4000-8000-00000000b007'
  const EARLIER_BOOT = 'b2b2b2b2-0000-4000-8000-00000000b007'
  const SPACE = 'pid:[4026531836]'
  const OTHER_SPACE = 'pid:[4026532999]'
  type Platform = NonNullable<AcpStoreOptions['platform']>
  /** A machine that knows its boot and its pid namespace, unless a case says otherwise. */
  const machine = (said: { bootId?: string | undefined; pidNamespace?: string | null | undefined } = {}): Platform => ({
    bootId: async () => ('bootId' in said ? said.bootId : BOOT),
    pidNamespace: async () => ('pidNamespace' in said ? said.pidNamespace : SPACE),
  })
  const lockPath = (dataDir: string) => join(dataDir, 'acp.lock')
  const plant = (dataDir: string, record: Record<string, unknown>) => writeFile(lockPath(dataDir), JSON.stringify(record), { mode: 0o600 })
  const held = (dataDir: string) => readFile(lockPath(dataDir), 'utf8').then(text => JSON.parse(text) as Record<string, unknown>)
  /** A process of this boot that is not this one, alive until `end`. */
  async function bystander(): Promise<{ pid: number; end(): Promise<void> }> {
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })
    await once(child, 'spawn')
    const end = async () => {
      if (child.exitCode !== null || child.signalCode !== null) return
      child.kill('SIGKILL')
      await once(child, 'exit')
    }
    return { pid: child.pid!, end }
  }
  /** Loads the store over the planted lock and says who holds the lock afterwards. */
  async function takes(dataDir: string, platform?: Platform): Promise<Record<string, unknown>> {
    const store = createAcpStore(dataDir, platform ? { platform } : {})
    try {
      await store.load()
      return await held(dataDir)
    } finally {
      await store.close()
    }
  }
  /** The planted lock is in use: loading is refused and the file is as it was. */
  async function refused(record: Record<string, unknown>, platform?: Platform): Promise<void> {
    const dataDir = await directory()
    await plant(dataDir, record)
    const store = createAcpStore(dataDir, platform ? { platform } : {})
    await expect(store.load(), JSON.stringify(record)).rejects.toMatchObject({ status: 409, code: 'store-in-use' })
    await store.close()
    expect(await held(dataDir)).toEqual(record)
  }

  it('records what the platform says of this boot and pid namespace, and leaves out what it does not say', async () => {
    const dataDir = await directory()
    expect(await takes(dataDir, machine())).toEqual({ pid: process.pid, token: expect.any(String), bootId: BOOT, pidNamespace: SPACE })
    // Pids of the whole machine, and a platform that says nothing.
    expect(await takes(dataDir, machine({ pidNamespace: null }))).toEqual({ pid: process.pid, token: expect.any(String), bootId: BOOT })
    expect(await takes(dataDir, machine({ bootId: undefined, pidNamespace: undefined }))).toEqual({
      pid: process.pid,
      token: expect.any(String),
    })
    // The real platform: the kernel's own identities on Linux, which no clock sets.
    const [boot, space] = [await bootId(), await pidNamespace()]
    if (process.platform === 'linux') {
      expect(boot).toBe((await readFile('/proc/sys/kernel/random/boot_id', 'utf8')).trim())
      expect(space).toBe(await readlink('/proc/self/ns/pid'))
    } else expect(space).toBeNull()
    expect(await takes(dataDir)).toEqual({
      pid: process.pid,
      token: expect.any(String),
      ...(boot !== undefined ? { bootId: boot } : {}),
      ...(typeof space === 'string' ? { pidNamespace: space } : {}),
    })
    await expect(readFile(lockPath(dataDir), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('is held by a live process of this boot, and by another store of this process', async () => {
    const other = await bystander()
    try {
      await refused({ pid: other.pid, token: randomUUID(), bootId: BOOT, pidNamespace: SPACE }, machine())
    } finally {
      await other.end()
    }
    const dataDir = await directory()
    const first = createAcpStore(dataDir, { platform: machine() })
    try {
      await first.load()
      const lock = await held(dataDir)
      const second = createAcpStore(dataDir, { platform: machine() })
      await expect(second.load()).rejects.toMatchObject({ status: 409, code: 'store-in-use' })
      await second.close()
      // The store that was refused left the holder's lock alone.
      expect(await held(dataDir)).toEqual(lock)
    } finally {
      await first.close()
    }
    await expect(readFile(lockPath(dataDir), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('takes over a lock written in another boot, though its pid is alive now', async () => {
    const other = await bystander()
    try {
      const dataDir = await directory()
      await plant(dataDir, { pid: other.pid, token: randomUUID(), bootId: EARLIER_BOOT, pidNamespace: SPACE })
      expect(await takes(dataDir, machine())).toMatchObject({ pid: process.pid, bootId: BOOT })
    } finally {
      await other.end()
    }
  })

  it('never takes a live process’s lock on what a clock says: without a boot identity on both sides the pid decides', async () => {
    const other = await bystander()
    try {
      const token = randomUUID()
      // Boot times an hour apart, as after the clock was set while the holder ran, and no identity in the lock.
      await refused({ pid: other.pid, token, bootTime: (await bootTime()) - 3_600 }, machine())
      await refused({ pid: other.pid, token, bootTime: (await bootTime()) - 3_600 })
      // An identity in the lock, none read here.
      await refused({ pid: other.pid, token, bootId: EARLIER_BOOT, pidNamespace: SPACE }, machine({ bootId: undefined }))
    } finally {
      await other.end()
    }
  })

  it('takes over a lock that names this process with a token no store here holds, written in this boot and pid namespace', async () => {
    // A pid namespace on both sides, and a machine whose pids are its own (no namespace on either side).
    for (const [record, platform] of [
      [{ bootId: BOOT, pidNamespace: SPACE }, machine()],
      [{ bootId: BOOT }, machine({ pidNamespace: null })],
    ] as const) {
      const dataDir = await directory()
      const token = randomUUID()
      await plant(dataDir, { pid: process.pid, token, ...record })
      const holder = await takes(dataDir, platform)
      expect(holder).toMatchObject({ pid: process.pid })
      expect(holder.token).not.toBe(token)
    }
  })

  it('leaves a lock that names this pid where the pid may be another process’s: another or an unknown namespace, or an unknown boot', async () => {
    const own = { pid: process.pid, token: randomUUID() }
    // Two containers that share the directory are both pid 1.
    await refused({ ...own, bootId: BOOT, pidNamespace: OTHER_SPACE }, machine())
    // The lock does not say, or this process cannot read its own.
    await refused({ ...own, bootId: BOOT }, machine())
    await refused({ ...own, bootId: BOOT, pidNamespace: SPACE }, machine({ pidNamespace: undefined }))
    // A lock that names a namespace was not written where pids are the machine's.
    await refused({ ...own, bootId: BOOT, pidNamespace: SPACE }, machine({ pidNamespace: null }))
    // The same namespace, but nothing says it is the same boot.
    await refused({ ...own, pidNamespace: SPACE }, machine())
    await refused({ ...own, bootId: BOOT, pidNamespace: SPACE }, machine({ bootId: undefined }))
  })

  it('says of a lock with this process’s own number that it cannot take that an earlier run left it, and which file to delete', async () => {
    const message = async (record: Record<string, unknown>, platform: Platform): Promise<string> => {
      const dataDir = await directory()
      await plant(dataDir, record)
      const store = createAcpStore(dataDir, { platform })
      const error = await store.load().then(
        () => undefined,
        (reason: unknown) => reason as AppError,
      )
      await store.close()
      expect(error, JSON.stringify(record)).toMatchObject({ status: 409, code: 'store-in-use' })
      // Read with the directory's own name taken out, so that two cases compare.
      return error!.message.replace(lockPath(dataDir), '<lock>')
    }
    const other = await bystander()
    try {
      const inUse = await message({ pid: other.pid, token: randomUUID(), bootId: BOOT, pidNamespace: SPACE }, machine())
      expect(inUse).not.toContain('<lock>')
      // A Host that is pid 1 in a container made again, and a lock from before boots and namespaces were recorded.
      const rebuilt = await message({ pid: process.pid, token: randomUUID(), bootId: BOOT, pidNamespace: OTHER_SPACE }, machine())
      const legacy = await message({ pid: process.pid }, machine())
      for (const said of [rebuilt, legacy]) {
        expect(said).toContain('<lock>')
        expect(said).not.toBe(inUse)
      }
      expect(legacy).toBe(rebuilt)
    } finally {
      await other.end()
    }
    // A lock another store of this very process holds is an instance that runs: the ordinary refusal.
    const dataDir = await directory()
    const first = createAcpStore(dataDir, { platform: machine() })
    await first.load()
    const second = createAcpStore(dataDir, { platform: machine() })
    const error = await second.load().then(
      () => undefined,
      (reason: unknown) => reason as AppError,
    )
    expect(error).toMatchObject({ status: 409, code: 'store-in-use' })
    expect(error!.message).not.toContain(lockPath(dataDir))
    await second.close()
    await first.close()
  })

  it('judges a lock without the new fields by its pid alone', async () => {
    const other = await bystander()
    const dataDir = await directory()
    const legacy = { pid: other.pid, token: randomUUID() }
    try {
      await plant(dataDir, legacy)
      await expect(loaded(dataDir)).rejects.toMatchObject({ status: 409, code: 'store-in-use' })
    } finally {
      await other.end()
    }
    // The same file once its process is gone.
    expect(await held(dataDir)).toEqual(legacy)
    expect(await takes(dataDir)).toMatchObject({ pid: process.pid })
    // This process's own pid is a live pid like any other.
    await refused({ pid: process.pid, token: randomUUID() }, machine())
    await refused({ pid: process.pid, token: randomUUID() })
  })

  it('refuses a lock it cannot read rather than guess', async () => {
    for (const text of ['', '{"pid":0}', '{"pid":"7"}', JSON.stringify({ pid: process.pid, token: randomUUID(), bootId: 7 })]) {
      const dataDir = await directory()
      await writeFile(lockPath(dataDir), text, { mode: 0o600 })
      await expect(loaded(dataDir)).rejects.toMatchObject({ status: 409, code: 'store-lock-invalid' })
      expect(await readFile(lockPath(dataDir), 'utf8')).toBe(text)
    }
  })
})
