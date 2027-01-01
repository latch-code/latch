import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setImmediate as nextTurn } from 'node:timers/promises'
import { expect, it, onTestFinished } from 'vitest'
import { nodeFs, rowName, sessionLogName } from '@latch-code/core/node-kit'
import { currentTurnPlan, type AttachmentRef, type Message } from '@latch-code/protocol'
import { selectRows, type RowSelection } from '@latch-code/sdk'
import { createAcpStore, restingPlan, type AcpState, type AcpStore, type AcpTask } from '../src/store.ts'
import { commitAll } from './helpers/stored.ts'
import { readsAtOnce } from './helpers/at-rest.ts'

const ID = 'session-rows'

async function directory(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'latch-acp-rest-'))
  onTestFinished(() => rm(root, { recursive: true, force: true }))
  return root
}

const task = (messages: Message[], id = ID): AcpTask => ({
  summary: { id, title: id, status: 'idle', updatedAt: '2026-12-01T00:00:00.000Z' },
  messages,
  revision: 1,
  acp: { cwd: '/work', turnSeq: 1 },
})

/** The same numbers for the same seed. */
function random(seed: number) {
  const next = () => {
    seed = (Math.imul(seed, 1_664_525) + 1_013_904_223) >>> 0
    return seed / 2 ** 32
  }
  const int = (min: number, max: number) => min + Math.floor(next() * (max - min + 1))
  return { int, bool: (likely = 0.5) => next() < likely, pick: <T>(items: readonly T[]) => items[int(0, items.length - 1)]! }
}
type Rng = ReturnType<typeof random>

/** A row of any kind a turn leaves, `n` being its own. */
function anyRow(rng: Rng, n: number): Message {
  const plan = [{ content: `step ${n}`, priority: 'medium' as const, status: 'pending' as const }]
  const turn = {
    ...(rng.bool(0.3) ? { plan } : {}),
    ...(rng.bool() ? { endedAt: '2026-12-01T00:01:00.000Z' } : {}),
  }
  const file: AttachmentRef = {
    id: `${n}`.padStart(22, '0'),
    kind: 'text',
    name: 'a.txt',
    mime: 'text/plain',
    size: 1,
    sha256: 'a'.repeat(64),
  }
  const attachments = rng.bool(0.2) ? { attachments: [file] } : {}
  // What the scan looks for, where it is only text.
  const text = rng.pick([`row ${n}`, '"requestId":"r1"', '{"id":"x","role":"user"}', '第 😀 行\u2028'])
  const step = (name: string): Message => ({ id: name, role: 'tool', text: '', state: rng.pick(['completed', 'running'] as const) })
  return rng.pick<() => Message>([
    () => ({
      id: `u${n}`,
      role: 'user',
      text,
      turn,
      ...attachments,
      requestId: `r${rng.int(0, 3)}`,
      ...(rng.bool(0.3) ? { steered: true, ...(rng.bool() ? { steerDelivery: 'pending' as const } : {}) } : {}),
      ...(rng.bool(0.3) ? { personalChatInput: 'direct' as const } : {}),
      ...(rng.bool(0.1) ? { freshContext: true as const } : {}),
    }),
    () => ({ id: `a${n}`, role: 'assistant', text, ...attachments, ...(rng.bool(0.2) ? { outputsPending: true, requestId: 'r1' } : {}) }),
    () => ({ id: `s${n}`, role: 'system', text, ...(rng.bool() ? { ownTurn: { cause: 'other' as const }, turn } : {}) }),
    () => step(`t${n}`),
    () => ({
      id: `g${n}`,
      role: 'tool',
      text: '',
      subagent: { title: text, status: rng.pick(['running', 'done'] as const), steps: [step('one'), step('two')].slice(rng.int(0, 2)) },
    }),
  ])()
}

/** One edit as the driver makes them: rows are replaced, added and taken away, never changed. */
function edit(rng: Rng, rows: Message[], n: number): void {
  const change = rng.int(0, 5)
  if (change === 0 && rows.length) rows[rng.int(0, rows.length - 1)] = anyRow(rng, n)
  else if (change === 1 && rows.length) rows.length = rng.int(0, rows.length)
  else if (change === 2 && rows.length) rows.splice(rng.int(0, rows.length - 1), 1)
  else for (let more = rng.int(1, 4); more > 0; more--) rows.push(anyRow(rng, n * 10 + more))
}

const picked = async (store: AcpStore, resting: AcpTask, selection: RowSelection) => {
  let firstUser = -1
  const rows = await store.pickRows(resting, all => {
    const chosen = selectRows(all, selection)
    firstUser = chosen.firstUser
    return chosen.rows.map(row => row.index)
  })
  return { firstUser, rows: [...rows].map(([index, message]) => ({ index, message })) }
}

it('knows of a session’s rows what it would learn by reading them, through every edit, and picks rows as from the whole session', async () => {
  const counted = readsAtOnce()
  for (let seed = 1; seed <= 15; seed++) {
    const rng = random(seed)
    const dataDir = await directory()
    const store = createAcpStore(dataDir)
    const state = await store.load()
    const rows: Message[] = Array.from({ length: rng.int(0, 12) }, (_, n) => anyRow(rng, n))
    state.tasks[ID] = task(rows)
    for (let n = 20; n < 28; n++) {
      await commitAll(store, state)
      // The same rows written by themselves: what the head says of them is not carried over from edits.
      state.tasks[`${ID}-${n}`] = task(structuredClone(rows), `${ID}-${n}`)
      await commitAll(store, state, [`${ID}-${n}`])
      expect(store.rowFacts(ID)).toMatchObject({ count: rows.length })
      expect(store.rowFacts(ID)).toEqual(store.rowFacts(`${ID}-${n}`))
      edit(rng, rows, n)
    }
    await commitAll(store, state)
    await store.close()

    const again = createAcpStore(dataDir)
    const { tasks } = await again.load()
    const open = rows.some(
      row =>
        row.steerDelivery === 'pending'
        || row.outputsPending
        || (row.role === 'tool' && !row.subagent && row.state === 'running')
        || row.subagent?.status === 'running'
        || row.subagent?.steps.some(step => step.state === 'running'),
    )
    // Only a session with something to settle is read as the store opens.
    expect(again.isLoaded(ID)).toBe(open)
    const sessionPlan = [{ content: 'session', priority: 'low' as const, status: 'pending' as const }]
    expect(restingPlan(again.rowFacts(ID), sessionPlan)).toEqual(currentTurnPlan(rows, sessionPlan))
    if (open) expect(again.letGo(tasks[ID]!)).toBe(true)
    for (const selection of [
      'last-turn',
      'first-user',
      'inputs',
      'spoken',
      'all',
      { recentDirectTurns: 2 },
      { requestId: 'r1' },
      { id: rows.at(-1)?.id ?? 'none' },
    ] satisfies RowSelection[])
      expect({ selection, ...(await picked(again, tasks[ID]!, selection)) }).toEqual({ selection, ...selectRows(rows, selection) })
    expect(again.isLoaded(ID)).toBe(false)
    await again.loadRows(tasks[ID]!)
    expect(tasks[ID]!.messages).toEqual(rows)
    await again.close()
  }
  expect(counted()).toBe(0)
  // Several hundred writes that wait for the disk.
}, 60_000)

it('reads, lets go, picks and writes in any order: nothing is lost, nothing old comes back, and a row keeps its name', async () => {
  for (let seed = 1; seed <= 25; seed++) {
    const rng = random(seed)
    const dataDir = await directory()
    const first = createAcpStore(dataDir)
    const rows: Message[] = Array.from({ length: 6 }, (_, n) => anyRow(rng, n))
    const initial = await first.load()
    initial.tasks[ID] = task(rows.slice())
    await commitAll(first, initial)
    await first.close()

    const store = createAcpStore(dataDir)
    const state = await store.load()
    const resting = state.tasks[ID]!
    const names = new Map<string, unknown>()
    let writes: Promise<unknown> = Promise.resolve()
    const waiting: Promise<unknown>[] = []
    for (let n = 20; n < 50; n++) {
      const act = rng.int(0, 5)
      if (act === 0) waiting.push(store.loadRows(resting))
      else if (act === 1) store.letGo(resting)
      else if (act === 2) waiting.push(picked(store, resting, 'all'))
      else if (act === 3) {
        // As the driver does: it changes the rows at once, whatever is being read, and writes one commit after another.
        const row = anyRow(rng, n)
        resting.messages.push(row)
        rows.push(row)
        writes = writes.then(() => store.commit(state, ID))
      } else if (act === 4) {
        resting.summary.title = `title ${n}`
        writes = writes.then(() => store.commit(state, ID))
      } else await (rng.bool() ? nextTurn() : writes)
      expect(store.isLoaded(ID)).toBe('value' in Object.getOwnPropertyDescriptor(resting, 'messages')!)
      if (store.isLoaded(ID))
        for (const row of resting.messages) {
          if (!Object.isFrozen(row)) continue
          const name = names.get(row.id) ?? rowName(row)
          names.set(row.id, name)
          expect(rowName(row)).toBe(name)
        }
    }
    await Promise.all([writes, ...waiting])
    await store.loadRows(resting)
    expect(resting.messages).toEqual(rows)
    await store.close()
    const again = createAcpStore(dataDir)
    const { tasks } = await again.load()
    expect(tasks[ID]!.messages).toEqual(rows)
    expect(tasks[ID]!.summary.title).toBe(resting.summary.title)
    await again.close()
  }
})

it('ends a read under way when the session is removed, and holds nothing back for it', async () => {
  const dataDir = await directory()
  const store = createAcpStore(dataDir)
  const state = await store.load()
  for (const id of [ID, 'session-other']) state.tasks[id] = task([{ id: 'u', role: 'user', text: id }], id)
  await commitAll(store, state)
  const removed = state.tasks[ID]!
  store.letGo(removed)
  // Once before the removal is on its way, once behind it.
  const reading = store.loadRows(removed)
  delete state.tasks[ID]
  const removing = store.commitIndex(state)
  const picking = store.pickRows(removed, rows => [...rows.keys()])
  await expect(reading).resolves.toBeUndefined()
  await removing
  await picking.catch(error => expect(error).toMatchObject({ code: 'task-not-found' }))
  expect(store.held()).toEqual([])
  await store.close()
  const again = createAcpStore(dataDir)
  expect(Object.keys((await again.load()).tasks)).toEqual(['session-other'])
  await again.close()
})

it('leaves the rows of a session let go unchangeable through what somebody still holds', async () => {
  const store = createAcpStore(await directory())
  onTestFinished(() => store.close())
  const state = await store.load()
  state.tasks[ID] = task([{ id: 'u', role: 'user', text: 'one' }])
  // Rows that are not on disk yet are never let go.
  expect(store.letGo(state.tasks[ID])).toBe(false)
  await commitAll(store, state)
  const { messages } = state.tasks[ID]
  messages.push({ id: 'a', role: 'assistant', text: 'two' })
  expect(store.letGo(state.tasks[ID])).toBe(false)
  await store.commit(state, ID)
  expect(store.letGo(state.tasks[ID])).toBe(true)
  expect(() => messages.push({ id: 'late', role: 'assistant', text: 'late' })).toThrow(TypeError)
  // A change of its head leaves the rows where they are, and writes none of them.
  state.tasks[ID].summary.title = 'renamed'
  expect(await store.commit(state, ID)).toBeLessThan(600)
  expect(store.isLoaded(ID)).toBe(false)
  // Rows put in place of ones nobody read would be lost without a word.
  await expect(store.commit({ ...state, tasks: { [ID]: task([]) } } as AcpState, ID)).rejects.toThrow('without being read')
})

it('holds back a session found damaged when it is read, and not one whose file cannot be read just now', async () => {
  const dataDir = await directory()
  const refused = { once: '' }
  const fs = {
    ...nodeFs,
    open: async (...args: Parameters<typeof nodeFs.open>) => {
      const code = args[0].toString().endsWith(sessionLogName(ID)) ? refused.once : ''
      if (!code) return nodeFs.open(...args)
      refused.once = ''
      throw Object.assign(new Error(code), { code })
    },
  }
  const messages: Message[] = [
    { id: 'u', role: 'user', text: 'hello' },
    { id: 'a', role: 'assistant', text: 'there' },
  ]
  const first = createAcpStore(dataDir)
  const initial = await first.load()
  initial.tasks[ID] = task(messages)
  await commitAll(first, initial)
  await first.close()

  // More sessions than files the process may open are each read again later.
  const store = createAcpStore(dataDir, { fs })
  const { tasks } = await store.load()
  for (const code of ['EMFILE', 'EIO']) {
    store.letGo(tasks[ID]!)
    refused.once = code
    const read = code === 'EMFILE' ? store.loadRows(tasks[ID]!) : store.pickRows(tasks[ID]!, () => [0])
    await read.catch(error => expect(error).toMatchObject({ status: 503, code: 'storage-unavailable' }))
    expect(store.held()).toEqual([])
    await store.loadRows(tasks[ID]!)
    expect(tasks[ID]!.messages).toEqual(messages)
  }
  await store.close()

  for (const way of ['load', 'pick', 'at once'] as const) {
    const copy = await directory()
    await cp(join(dataDir, 'acp-store'), join(copy, 'acp-store'), { recursive: true })
    const file = join(copy, 'acp-store', 'sessions', sessionLogName(ID))
    const lines: string[] = []
    const damaged = createAcpStore(copy, { log: line => lines.push(line) })
    const { tasks: found } = await damaged.load()
    const text = (await readFile(file, 'utf8')).replace('"role":"assistant"', '"role":"assistent"')
    await writeFile(file, text)
    const read = async () =>
      way === 'load'
        ? damaged.loadRows(found[ID]!)
        : way === 'pick'
          ? damaged.pickRows(found[ID]!, rows => [...rows.keys()])
          : found[ID]!.messages
    await expect(read()).rejects.toMatchObject({ status: 500, code: 'store-corrupt' })
    expect(damaged.held()).toEqual([ID])
    expect(lines.join()).toContain(ID)
    await damaged.close()
    expect(await readFile(file, 'utf8')).toBe(text)
  }
})
