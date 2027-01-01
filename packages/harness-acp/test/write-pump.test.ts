import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { RowSnapshots } from '@latch-code/core/node-kit'
import { WritePump } from '../src/runtime/write-pump.ts'
import { emptyAcpState, type AcpReceipt, type AcpStore, type AcpTask } from '../src/store.ts'

const task = (id: string): AcpTask => ({
  summary: { id, title: id, status: 'idle', updatedAt: '2026-12-01T00:00:00.000Z' },
  messages: [],
  revision: 1,
  acp: { cwd: '/work', turnSeq: 1 },
})

/** What the store was asked for, each entry answered when the test says so, or at once. */
class Writes {
  readonly begun: string[] = []
  readonly signals = new Map<string, AbortSignal | undefined>()
  /** Entries that wait for `finish`. */
  held = new Set<string>()
  /** Entries whose write fails, and with what. */
  readonly failing = new Map<string, Error>()
  private readonly waiting = new Map<string, (error?: Error) => void>()

  async add(entry: string): Promise<void> {
    this.begun.push(entry)
    const error = this.failing.get(entry)
    if (error) throw error
    if (!this.held.has(entry)) return
    await new Promise<void>((resolve, reject) => this.waiting.set(entry, error => (error ? reject(error) : resolve())))
  }

  finish(entry: string, error?: Error): void {
    this.held.delete(entry)
    this.waiting.get(entry)!(error)
    this.waiting.delete(entry)
  }

  take(): string[] {
    return this.begun.splice(0)
  }
}

function fixture(ids: string[], options: { old?: string[]; listed?: string[] } = {}) {
  const writes = new Writes()
  const state = emptyAcpState()
  for (const id of ids) state.tasks[id] = task(id)
  const old = new Set(options.old)
  const files = new Set(options.listed ?? ids)
  let listed = new Set(files)
  const bytes = new Map<string, number>()
  const cleaning = new Map<string, 'idle' | 'now'>()
  const runs = new Map()
  /** The receipts each commit was told of. */
  const receiptsOf: string[][] = []
  const store = {
    async commit(_state, id, receipts) {
      receiptsOf.push([...(receipts ?? [])])
      await writes.add(id)
      files.add(id)
      old.delete(id)
      return bytes.get(id) ?? 1
    },
    async commitIndex() {
      const next = new Set([...files].filter(id => Object.hasOwn(state.tasks, id)))
      await writes.add('index')
      listed = next
    },
    isListed: id => listed.has(id),
    old: () => [...old],
    wantsCleaning: id => cleaning.get(id),
    async clean(id, signal) {
      writes.signals.set(id, signal)
      cleaning.delete(id)
      await writes.add(`clean ${id}`)
    },
  } satisfies Partial<AcpStore>
  const requestCancel = vi.fn()
  const log = vi.fn()
  const pump = new WritePump(
    { limits: { log } },
    {
      state,
      loaded: true,
      store: store as unknown as AcpStore,
      runs,
      rowSnapshots: new RowSnapshots(),
      detailStaticCache: new Map(),
      messagesRevisions: new Map(),
      staticRevisions: new Map(),
      dirtyMessages: () => {},
      dirtyStatic: () => {},
      requestCancel,
    },
  )
  return { pump, state, writes, bytes, cleaning, runs, requestCancel, log, receiptsOf, listed: () => [...listed] }
}

/** Lets everything that waits for no timer go on. */
const settle = () => vi.advanceTimersByTimeAsync(0)

describe('the lanes of the write pump', () => {
  beforeEach(() => void vi.useFakeTimers())
  afterEach(() => void vi.useRealTimers())

  it('writes one session while the write of another hangs, and a flush waits for its own alone', async () => {
    const { pump, writes } = fixture(['slow', 'other'])
    writes.held.add('slow')
    pump.mark('slow')
    const slow = vi.fn()
    void pump.flush('slow').then(slow)
    pump.mark('other')
    await pump.flush('other')
    pump.mark('other')
    await pump.flush('other')
    expect(writes.take()).toEqual(['slow', 'other', 'other'])
    expect(slow).not.toHaveBeenCalled()
    writes.finish('slow')
    await settle()
    expect(slow).toHaveBeenCalledOnce()
  })

  it('runs four writes at once, those somebody waits for first', async () => {
    const { pump, writes } = fixture(['a', 'b', 'c', 'd', 'e', 'f'])
    for (const id of ['a', 'b', 'c', 'd', 'e', 'f']) {
      writes.held.add(id)
      pump.mark(id)
    }
    await vi.advanceTimersByTimeAsync(150)
    expect(writes.take()).toEqual(['a', 'b', 'c', 'd'])
    void pump.flush('f')
    writes.finish('a')
    await settle()
    expect(writes.take()).toEqual(['f'])
    writes.finish('b')
    await settle()
    expect(writes.take()).toEqual(['e'])
  })

  it('puts a new session into the index after its first commit, which its flush waits for', async () => {
    const { pump, writes, listed } = fixture(['new', 'known'], { listed: ['known'] })
    writes.held.add('new')
    pump.changeReceipt('create', { taskId: 'new', payloadHash: 'c', kind: 'create' })
    pump.mark('new')
    const created = pump.flush('new')
    await settle()
    expect(writes.take()).toEqual(['new'])
    writes.finish('new')
    await created
    expect(writes.take()).toEqual(['index'])
    expect(listed().sort()).toEqual(['known', 'new'])
    // From then on the session’s own file is all its flush waits for, even while the index is being written.
    writes.held.add('index')
    pump.markMeta()
    await vi.advanceTimersByTimeAsync(150)
    pump.changeReceipt('prompt', { taskId: 'new', payloadHash: 'p', kind: 'prompt' })
    await pump.flush('new')
    expect(writes.take()).toEqual(['index', 'new'])
  })

  it('takes a removed session out of the index, and writes nothing of it again', async () => {
    const { pump, state, writes, listed } = fixture(['gone', 'known'])
    pump.changeReceipt('prompt', { taskId: 'gone', payloadHash: 'p', kind: 'prompt' })
    writes.held.add('gone')
    await vi.advanceTimersByTimeAsync(150)
    expect(writes.take()).toEqual(['gone'])
    delete state.tasks.gone
    pump.changeReceipt('prompt')
    pump.mark('gone')
    const removed = pump.flush('gone')
    writes.finish('gone')
    await removed
    expect(listed()).toEqual(['known'])
    pump.mark('gone')
    pump.markDraft('gone')
    await vi.advanceTimersByTimeAsync(5_000)
    expect(new Set(writes.take())).toEqual(new Set(['index']))
  })

  it('spaces the writes of output alone by what the last one wrote, and lets any other change take it along', async () => {
    const { pump, writes, bytes } = fixture(['busy'])
    const after = async (ms: number) => {
      pump.markDraft('busy')
      pump.markProgress('busy')
      await vi.advanceTimersByTimeAsync(ms - 1)
      expect(writes.take()).toEqual([])
      await vi.advanceTimersByTimeAsync(1)
      expect(writes.take()).toEqual(['busy'])
    }
    bytes.set('busy', 5_000_000)
    await after(2_000)
    bytes.set('busy', 80_000_000)
    await after(5_000)
    bytes.set('busy', 10)
    await after(30_000)
    await after(2_000)
    // An ordinary change is written as soon as ever, whatever its size, and says nothing of the next output.
    bytes.set('busy', 80_000_000)
    pump.markProgress('busy')
    pump.mark('busy')
    await vi.advanceTimersByTimeAsync(150)
    expect(writes.take()).toEqual(['busy'])
    await vi.advanceTimersByTimeAsync(1_900)
    expect(writes.take()).toEqual([])
    await after(2_000)
  })

  it('converts the sessions of earlier versions later, one at a time, and after anything that is due', async () => {
    const { pump, writes } = fixture(['one', 'two', 'three'], { old: ['one', 'two'] })
    writes.held.add('one')
    pump.convertLater()
    await vi.advanceTimersByTimeAsync(9_999)
    expect(writes.take()).toEqual([])
    await vi.advanceTimersByTimeAsync(1)
    expect(writes.take()).toEqual(['one'])
    pump.mark('three')
    await pump.flush('three')
    expect(writes.take()).toEqual(['three'])
    writes.finish('one')
    await settle()
    expect(writes.take()).toEqual(['two'])
  })

  it('cleans a session nobody works in, and stops when something of it has to be written', async () => {
    const { pump, writes, cleaning, runs } = fixture(['long'])
    cleaning.set('long', 'idle')
    runs.set('long', {})
    pump.mark('long')
    await pump.flush('long')
    await settle()
    expect(writes.take()).toEqual(['long'])
    runs.clear()
    pump.mark('long')
    writes.held.add('clean long')
    await pump.flush('long')
    await settle()
    expect(writes.take()).toEqual(['long', 'clean long'])
    const signal = writes.signals.get('long')!
    pump.mark('long')
    const flushed = pump.flush('long')
    expect(signal.aborted).toBe(true)
    writes.finish('clean long')
    await flushed
    expect(writes.take()).toEqual(['long'])
  })
  const full = Object.assign(new Error('no space left on device'), { code: 'ENOSPC' })
  const receipt = (taskId: string): AcpReceipt => ({ taskId, payloadHash: 'p', kind: 'prompt' })

  it('tries a failed write twice more before it tells anyone', async () => {
    const { pump, writes, requestCancel, receiptsOf } = fixture(['one'])
    writes.failing.set('one', full)
    pump.changeReceipt('prompt', receipt('one'))
    const saved = pump.flush('one')
    await vi.advanceTimersByTimeAsync(249)
    // Who comes meanwhile waits with the others.
    const later = pump.flush('one')
    expect(writes.take()).toEqual(['one'])
    await vi.advanceTimersByTimeAsync(1)
    expect(writes.take()).toEqual(['one'])
    writes.failing.clear()
    await vi.advanceTimersByTimeAsync(999)
    expect(writes.take()).toEqual([])
    await vi.advanceTimersByTimeAsync(1)
    await Promise.all([saved, later])
    expect(writes.take()).toEqual(['one'])
    expect(receiptsOf).toEqual([['prompt'], ['prompt'], ['prompt']])
    expect(requestCancel).not.toHaveBeenCalled()
    expect(pump.failing('one')).toBe(false)
  })

  it('refuses a session that cannot be saved and stops its run, and only its own, until a write succeeds', async () => {
    const { pump, writes, runs, requestCancel, log } = fixture(['one', 'other'])
    const run = {}
    runs.set('one', run).set('other', {})
    writes.failing.set('one', full)
    pump.mark('one')
    const refused = expect(pump.flush('one')).rejects.toMatchObject({
      status: 503,
      code: 'storage-unavailable',
      message: expect.stringContaining('磁盘已满'),
    })
    await vi.advanceTimersByTimeAsync(1_250)
    await refused
    expect(requestCancel.mock.calls).toEqual([[run, true]])
    expect([pump.failing('one'), pump.failing('other')]).toEqual([true, false])
    pump.mark('other')
    await pump.flush('other')
    expect(writes.take()).toEqual(['one', 'one', 'one', 'other'])
    // It goes on by itself, ever more rarely, whatever else is marked meanwhile.
    for (const seconds of [1, 2, 4, 8, 15, 15]) {
      pump.mark('one')
      pump.markProgress('one')
      await vi.advanceTimersByTimeAsync(seconds * 1_000 - 1)
      expect(writes.take()).toEqual([])
      await vi.advanceTimersByTimeAsync(1)
      expect(writes.take()).toEqual(['one'])
    }
    // Who asks gets an attempt at once, and the truth of it.
    writes.failing.set('one', new Error('EIO'))
    await expect(pump.flush('one')).rejects.toMatchObject({ message: expect.not.stringContaining('磁盘已满') })
    writes.failing.clear()
    await pump.flush('one')
    expect(pump.failing('one')).toBe(false)
    expect(writes.take()).toEqual(['one', 'one'])
    expect(log).toHaveBeenCalledOnce()
    // The next failure is a first one again.
    writes.failing.set('one', full)
    pump.mark('one')
    void pump.flush('one').catch(() => {})
    await vi.advanceTimersByTimeAsync(250)
    expect(writes.take()).toEqual(['one', 'one'])
    expect(pump.failing('one')).toBe(false)
  })

  it('gives a retry after space was freed its own write even if the previous failure is still in flight', async () => {
    const { pump, writes, receiptsOf } = fixture(['one'])
    writes.failing.set('one', full)
    pump.mark('one')
    const refused = expect(pump.flush('one')).rejects.toMatchObject({ code: 'storage-unavailable' })
    await vi.advanceTimersByTimeAsync(1_250)
    await refused
    expect(writes.take()).toEqual(['one', 'one', 'one'])

    writes.failing.clear()
    writes.held.add('one')
    const previous = expect(pump.flush('one')).rejects.toMatchObject({ code: 'storage-unavailable' })
    expect(writes.take()).toEqual(['one'])
    // The earlier write ran out of space before either caller asked. Only its error comes back late.
    const retry = pump.flush('one')
    pump.changeReceipt('prompt', receipt('one'))
    const withReceipt = pump.flush('one')
    writes.finish('one', full)
    await Promise.all([previous, retry, withReceipt])
    expect(writes.take()).toEqual(['one'])
    expect(receiptsOf.at(-1)).toEqual(['prompt'])
    expect(pump.failing('one')).toBe(false)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('reports the current index failure to a caller that overtook a background retry', async () => {
    const { pump, writes } = fixture([])
    writes.failing.set('index', full)
    pump.markMeta()
    const refused = expect(pump.flushMeta()).rejects.toMatchObject({ code: 'storage-unavailable' })
    await vi.advanceTimersByTimeAsync(1_250)
    await refused
    writes.failing.clear()
    writes.held.add('index')
    await vi.advanceTimersByTimeAsync(1_000)
    expect(writes.take()).toEqual(['index', 'index', 'index', 'index'])
    writes.failing.set('index', new Error('EIO'))
    const retry = expect(pump.flushMeta()).rejects.toMatchObject({
      code: 'storage-unavailable',
      message: expect.not.stringContaining('磁盘已满'),
    })
    writes.finish('index', full)
    await retry
    expect(writes.take()).toEqual(['index'])
    writes.failing.clear()
    await pump.flushMeta()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('refuses what needs the index while that cannot be written, and nothing else', async () => {
    const { pump, writes, runs, requestCancel, listed } = fixture(['new', 'known'], { listed: ['known'] })
    runs.set('known', {})
    writes.failing.set('index', full)
    pump.mark('new')
    const refused = expect(pump.flush('new')).rejects.toMatchObject({ code: 'storage-unavailable' })
    await vi.advanceTimersByTimeAsync(1_250)
    await refused
    await expect(pump.flushMeta()).rejects.toMatchObject({ code: 'storage-unavailable' })
    expect([pump.failing('new'), pump.failing('known')]).toEqual([true, false])
    pump.mark('known')
    await pump.flush('known')
    expect(requestCancel).not.toHaveBeenCalled()
    writes.failing.clear()
    await vi.advanceTimersByTimeAsync(15_000)
    expect(pump.failing('new')).toBe(false)
    expect(listed().sort()).toEqual(['known', 'new'])
  })

  it('closes after three attempts at what cannot be written, and tries nothing more', async () => {
    const { pump, writes } = fixture(['one', 'other'])
    writes.failing.set('one', full)
    pump.mark('one')
    pump.mark('other')
    const closed = pump.close()
    await vi.advanceTimersByTimeAsync(1_250)
    await closed
    expect(writes.take().sort()).toEqual(['one', 'one', 'one', 'other'])
    expect(vi.getTimerCount()).toBe(0)
  })
})
