import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { RowSnapshots } from '@latch-code/core/node-kit'
import { WritePump } from '../src/runtime/write-pump.ts'
import { emptyAcpState, type AcpStore, type AcpTask } from '../src/store.ts'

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
  private readonly waiting = new Map<string, (error?: Error) => void>()

  async add(entry: string): Promise<void> {
    this.begun.push(entry)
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
  const store = {
    async commit(_state, id) {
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
  const pump = new WritePump({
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
  })
  return { pump, state, writes, bytes, cleaning, runs, requestCancel, listed: () => [...listed] }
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
})
