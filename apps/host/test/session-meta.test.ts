import { mkdir, mkdtemp, readFile, rm, rmdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  RECEIPT_TTL_MS,
  RECEIPTS_PER_DEVICE,
  SESSION_META_FILE,
  SessionMetaStore,
  type ApprovalRecord,
  type CancelRecord,
  type StoredMeta,
} from '../src/session-meta.ts'

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

async function dataDir(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'lt-meta-'))
  cleanups.push(() => rm(directory, { recursive: true, force: true }))
  return directory
}

const T0 = Date.parse('2026-10-25T08:00:00.000Z')
const DEVICE = 'dev_AAAAAAAAAAAAAAAAAAAAAA'
const OTHER = 'dev_BBBBBBBBBBBBBBBBBBBBBB'

function approval(approvalId: string, at = T0, deviceId = DEVICE): ApprovalRecord {
  return {
    kind: 'approval',
    approvalId,
    requestId: `request-${approvalId}`,
    deviceId,
    decision: 'allow',
    optionId: 'allow_once',
    optionKind: 'allow_once',
    at: new Date(at).toISOString(),
  }
}

function cancel(requestId: string, at = T0): CancelRecord {
  return {
    kind: 'cancel',
    requestId,
    deviceId: DEVICE,
    runId: 'run-1',
    outcome: 'stopped',
    status: 'cancelled',
    at: new Date(at).toISOString(),
  }
}

async function stored(directory: string): Promise<{ version: number; sessions: Array<Record<string, unknown>> }> {
  return JSON.parse(await readFile(join(directory, SESSION_META_FILE), 'utf8'))
}

it('only ordinary known sessions can make a project listing incomplete', async () => {
  const store = await SessionMetaStore.open(await dataDir())
  await store.update('ordinary', () => ({ workspaceId: 'latch' }))
  await store.update('other', () => ({ workspaceId: 'another' }))
  await store.update('automated', () => ({ workspaceId: 'latch', automationId: 'task' }))
  await store.update('private', () => ({ workspaceId: 'latch', agentPrivate: true }))
  await store.update('unpersisted-private', () => ({ workspaceId: 'latch' }))
  const isPrivate = (id: string) => id === 'unpersisted-private'
  expect(store.hasUnlistedCodeSession('latch', new Set(), isPrivate)).toBe(true)
  expect(store.hasUnlistedCodeSession('latch', new Set(['ordinary']), isPrivate)).toBe(false)
  expect(store.hasUnlistedCodeSession('default', new Set(), isPrivate)).toBe(false)
})

describe('session store receipts', () => {
  it('keeps receipts with their session across a reopen, and removes them with the session', async () => {
    const directory = await dataDir()
    const store = await SessionMetaStore.open(directory, { now: () => T0 })
    await store.update('task-a', meta => ({ ...meta, title: '标题' }))
    await store.record('task-a', approval('approval-1'))
    await store.record('task-a', cancel('cancel-0001'))
    await store.record('task-b', approval('approval-2'))
    expect(await stored(directory)).toEqual({
      version: 1,
      sessions: [
        { id: 'task-a', title: '标题', receipts: [approval('approval-1'), cancel('cancel-0001')] },
        { id: 'task-b', receipts: [approval('approval-2')] },
      ],
    })

    const reopened = await SessionMetaStore.open(directory, { now: () => T0 })
    expect(reopened.get('task-a')).toEqual({ title: '标题' })
    expect(reopened.approval('approval-1')).toEqual({ sessionId: 'task-a', record: approval('approval-1') })
    expect(reopened.cancel('task-a', DEVICE, 'cancel-0001')).toEqual(cancel('cancel-0001'))
    expect(reopened.cancel('task-a', OTHER, 'cancel-0001')).toBeUndefined()
    expect(reopened.cancel('task-b', DEVICE, 'cancel-0001')).toBeUndefined()
    expect(reopened.has('task-b')).toBe(true)

    await reopened.remove('task-a')
    expect(reopened.approval('approval-1')).toBeUndefined()
    expect(reopened.cancel('task-a', DEVICE, 'cancel-0001')).toBeUndefined()
    expect(reopened.has('task-a')).toBe(false)
    expect(await stored(directory)).toEqual({ version: 1, sessions: [{ id: 'task-b', receipts: [approval('approval-2')] }] })
  })

  it('reads a file written before receipts existed, and leaves out receipts it cannot read', async () => {
    const directory = await dataDir()
    await writeFile(join(directory, SESSION_META_FILE), JSON.stringify({ version: 1, sessions: [{ id: 'task-a', pinned: true }] }))
    const legacy = await SessionMetaStore.open(directory, { now: () => T0 })
    expect(legacy.get('task-a')).toEqual({ pinned: true })
    expect(legacy.approval('approval-1')).toBeUndefined()

    const later = { kind: 'prompt', requestId: 'prompt-0001', deviceId: DEVICE, at: new Date(T0).toISOString() }
    const damaged = { ...approval('approval-2'), decision: 'maybe' }
    await writeFile(
      join(directory, SESSION_META_FILE),
      JSON.stringify({ version: 1, sessions: [{ id: 'task-a', pinned: true, receipts: [later, damaged, approval('approval-3')] }] }),
    )
    const logs: string[] = []
    const mixed = await SessionMetaStore.open(directory, { now: () => T0, log: text => logs.push(text) })
    expect(mixed.approval('approval-3')?.record).toEqual(approval('approval-3'))
    expect(mixed.approval('approval-2')).toBeUndefined()
    expect(logs).toEqual(['会话设置文件中有 2 条无法识别的回执，已忽略'])
    await mixed.update('task-a', meta => ({ ...meta, archived: true }))
    expect((await stored(directory)).sessions).toEqual([{ id: 'task-a', pinned: true, archived: true, receipts: [approval('approval-3')] }])

    await writeFile(join(directory, SESSION_META_FILE), JSON.stringify({ version: 1, sessions: [{ id: 'task-a', receipts: 'none' }] }))
    await expect(SessionMetaStore.open(directory)).rejects.toMatchObject({ code: 'config-corrupt' })
  })

  it('forgets receipts after 7 days and keeps at most 10,000 per device, oldest first', async () => {
    const directory = await dataDir()
    const time = { now: T0 + RECEIPT_TTL_MS }
    const many = Array.from({ length: RECEIPTS_PER_DEVICE + 1 }, (_, index) => approval(`approval-${index}`, T0 + 1 + index))
    await writeFile(
      join(directory, SESSION_META_FILE),
      JSON.stringify({
        version: 1,
        sessions: [
          { id: 'task-old', receipts: [approval('expired', T0 - 1, OTHER)] },
          { id: 'task-many', receipts: many },
        ],
      }),
    )
    const store = await SessionMetaStore.open(directory, { now: () => time.now })
    expect(store.approval('expired')).toBeUndefined()
    expect(store.approval('approval-0')).toBeUndefined()
    expect(store.approval('approval-1')).toBeDefined()
    expect(store.approval(`approval-${RECEIPTS_PER_DEVICE}`)).toBeDefined()

    await store.record('task-other', approval('other-device', time.now, OTHER))
    expect(store.approval('approval-1')).toBeDefined()
    await store.record('task-many', approval('newest', time.now))
    expect(store.approval('approval-1')).toBeUndefined()
    expect(store.approval('approval-2')).toBeDefined()
    expect(store.approval('other-device')).toBeDefined()

    time.now += 4
    expect(store.approval('approval-2')).toBeUndefined()
    expect(store.approval('approval-3')).toBeDefined()
    expect(store.approval('newest')).toBeDefined()
  })

  it('answers from memory at once, and a receipt whose write failed goes into the next write', async () => {
    const directory = await dataDir()
    const store = await SessionMetaStore.open(directory, { now: () => T0 })
    // A directory in the file's place makes the rename fail.
    await mkdir(join(directory, SESSION_META_FILE))
    const failing = store.record('task-a', approval('approval-1'))
    expect(store.approval('approval-1')?.record).toEqual(approval('approval-1'))
    await expect(failing).rejects.toThrow()
    expect(store.approval('approval-1')?.record).toEqual(approval('approval-1'))
    await rmdir(join(directory, SESSION_META_FILE))
    await store.record('task-a', approval('approval-2'))
    expect((await stored(directory)).sessions).toEqual([{ id: 'task-a', receipts: [approval('approval-1'), approval('approval-2')] }])
  })

  it('writes receipts recorded while a write is queued in that one write, and a later receipt in a new one', async () => {
    const directory = await dataDir()
    const store = await SessionMetaStore.open(directory, { now: () => T0 })
    const together = Array.from({ length: 20 }, (_, index) => store.record(`task-${index}`, approval(`approval-${index}`)))
    expect(new Set(together).size).toBe(1)
    await Promise.all(together)
    expect((await stored(directory)).sessions).toHaveLength(20)
    const later = store.record('task-late', approval('approval-late'))
    expect(later).not.toBe(together[0])
    await later
    const reopened = await SessionMetaStore.open(directory, { now: () => T0 })
    expect(reopened.approval('approval-0')?.sessionId).toBe('task-0')
    expect(reopened.approval('approval-late')?.sessionId).toBe('task-late')
  })

  it('reopens a file with sessions that hold only receipts beside the most sessions with metadata', async () => {
    const directory = await dataDir()
    const sessions = [
      ...Array.from({ length: 100_000 }, (_, index) => ({ id: `task-${index}`, pinned: true })),
      { id: 'task-receipts', receipts: [approval('approval-1')] },
    ]
    await writeFile(join(directory, SESSION_META_FILE), JSON.stringify({ version: 1, sessions }))
    const store = await SessionMetaStore.open(directory, { now: () => T0 })
    expect(store.get('task-99999')).toEqual({ pinned: true })
    expect(store.approval('approval-1')?.sessionId).toBe('task-receipts')
  })
})

describe('session board metadata', () => {
  it('keeps tags, priority and the board marker across a reopen, and reads a file without them as it is', async () => {
    const directory = await dataDir()
    await writeFile(
      join(directory, SESSION_META_FILE),
      JSON.stringify({ version: 1, sessions: [{ id: 'old', title: 'Before tags', pinned: true }] }) + '\n',
    )
    const store = await SessionMetaStore.open(directory, { now: () => T0 })
    expect(store.get('old')).toEqual({ title: 'Before tags', pinned: true })
    await store.update('task-1', meta => ({
      ...meta,
      tags: ['前端', 'review'],
      priority: 'high',
      attended: { settle: 'run-1', opened: true, checked: true },
    }))
    const reopened = await SessionMetaStore.open(directory, { now: () => T0 })
    expect(reopened.get('task-1')).toEqual({
      tags: ['前端', 'review'],
      priority: 'high',
      attended: { settle: 'run-1', opened: true, checked: true },
    })
    expect(reopened.get('old')).toEqual({ title: 'Before tags', pinned: true })
  })

  it('refuses a change it could not read back, and writes nothing', async () => {
    const directory = await dataDir()
    const store = await SessionMetaStore.open(directory, { now: () => T0 })
    for (const bad of [
      { tags: [] },
      { tags: ['a\nb'] },
      { tags: ['x'.repeat(25)] },
      { tags: Array.from({ length: 9 }, (_, index) => `t${index}`) },
      { priority: 'mid' },
      { attended: { settle: '' } },
      { attended: { settle: 'run-1', opened: false } },
      { attended: { settle: 'run-1', extra: true } },
    ])
      await expect(
        store.update('task-1', meta => ({ ...meta, ...bad }) as never),
        JSON.stringify(bad),
      ).rejects.toMatchObject({
        code: 'session-meta-invalid',
      })
    expect(store.get('task-1')).toBeUndefined()
    await expect(readFile(join(directory, SESSION_META_FILE), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })
  })
})

describe('writing the session store', () => {
  const attend = (settle: string) => (meta: StoredMeta) => ({ ...meta, attended: { settle, opened: true as const } })

  it('writes a change that leaves an entry as it was only while the file may lack what memory holds', async () => {
    const directory = await dataDir()
    const file = join(directory, SESSION_META_FILE)
    // An older form: written by hand, with a receipt this version cannot read.
    await writeFile(file, JSON.stringify({ version: 1, sessions: [{ id: 'task-a', receipts: [{ kind: 'future' }] }] }) + '\n')
    const store = await SessionMetaStore.open(directory, { now: () => T0 })
    // The first change rewrites the file in this store's own form, even though it changes nothing.
    await store.update('task-a', meta => meta)
    expect(await stored(directory)).toEqual({ version: 1, sessions: [] })

    await store.update('task-a', attend('run-1'))
    // A directory in the file's place makes any write fail: the call settling shows that none was tried.
    await rm(file)
    await mkdir(file)
    await store.update('task-a', attend('run-1'))
    await store.update('task-b', meta => meta)
    await expect(store.update('task-a', attend('run-2'))).rejects.toThrow()
    expect(store.get('task-a')).toEqual({ attended: { settle: 'run-1', opened: true } })
    // After a failed write the same unchanged call writes, so what memory holds reaches the file.
    await expect(store.update('task-a', attend('run-1'))).rejects.toThrow()
    await rmdir(file)
    await store.update('task-a', attend('run-1'))
    expect(await stored(directory)).toEqual({ version: 1, sessions: [{ id: 'task-a', attended: { settle: 'run-1', opened: true } }] })
    // Written once more, the file is its own again: an unchanged entry is not written back.
    await rm(file)
    await store.update('task-a', attend('run-1'))
    await expect(readFile(file, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('writes the removal of a session that only had receipts', async () => {
    const directory = await dataDir()
    const store = await SessionMetaStore.open(directory, { now: () => T0 })
    await store.update('task-a', attend('run-1'))
    await store.record('task-b', approval('approval-1'))
    await store.remove('task-b')
    expect(await stored(directory)).toEqual({ version: 1, sessions: [{ id: 'task-a', attended: { settle: 'run-1', opened: true } }] })
  })
})
