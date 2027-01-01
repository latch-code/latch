/**
 * Persistence: memory is authoritative, and what changed is written in lanes: one for each session, whose log a commit
 * only appends to, and one for the index that lists the sessions and holds what belongs to none. This holds what each
 * lane has to write, when that is due and who waits for it.
 */
import { isoTime, unsavedMessage, WRITE_ATTEMPTS, writeRetryDelay, type RowSnapshots } from '@latch-code/core/node-kit'
import { AppError } from '@latch-code/sdk'
import type { AcpReceipt, AcpStore } from '../store.ts'
import type { RuntimeContext } from './context.ts'
import type { AcpState, RowSnapshot, Run } from './types.ts'

/** Delay of a write after any change other than a running call's output. */
const WRITE_DELAY_MS = 150
/**
 * Delay while only running calls' output or an open reply changed: a restart marks such a call's result unknown either
 * way, and the reply is only kept for one. Longer when the last such write was large, one second for each megabyte.
 */
const OUTPUT_WRITE_DELAY_MS = 2_000
const OUTPUT_WRITE_DELAY_MOST_MS = 30_000
const OUTPUT_BYTES_PER_MS = 1_000
const WRITES_AT_ONCE = 4
/** Sessions in the form of earlier versions are written in the new one once the Host has had time to start. */
const CONVERT_DELAY_MS = 10_000

/** What the pump uses of the runtime. `state` is replaced while the runtime starts, so it is read each time. */
interface WritePumpHost {
  readonly state: AcpState
  /** Whether the store has been read; nothing is written before. */
  readonly loaded: boolean
  readonly store: AcpStore
  readonly runs: ReadonlyMap<string, Run>
  readonly rowSnapshots: RowSnapshots<RowSnapshot>
  readonly detailStaticCache: Pick<Map<string, unknown>, 'delete'>
  readonly messagesRevisions: Map<string, number>
  readonly staticRevisions: Map<string, number>
  dirtyMessages(taskId: string): void
  dirtyStatic(taskId: string): void
  requestCancel(run: Run, withGrace: boolean): void
}

interface Lane {
  /** Absent for the index. */
  id?: string
  /** Counts the changes, and how many of them the last acknowledged commit had. */
  version: number
  durable: number
  waiters: Array<{ version: number; resolve(): void; reject(error: unknown): void }>
  /** Keys of receipts that changed since the last acknowledged commit. */
  receipts: Set<string>
  timer?: NodeJS.Timeout
  /** Attempts that failed since the last commit, and from the third on what is said of it: the lane cannot be saved. */
  failures: number
  error?: AppError
  /** Output alone or an open reply waits for a write of its own; `output`: a flush takes it along. */
  later?: { timer: NodeJS.Timeout; output: boolean }
  /** Nothing but output and an open reply changed since the last commit began, and the bytes of the last such commit. */
  onlyOutput: boolean
  outputBytes: number
  /** Something uses its file now; a cleaning that gives way to a commit has a signal. */
  busy: boolean
  cleaning?: AbortController
}

function newLane(id?: string): Lane {
  return {
    ...(id === undefined ? {} : { id }),
    version: 0,
    durable: 0,
    waiters: [],
    receipts: new Set(),
    failures: 0,
    onlyOutput: true,
    outputBytes: 0,
    busy: false,
  }
}

export class WritePump {
  private readonly lanes = new Map<string, Lane>()
  private readonly index = newLane()
  /** Sessions the index has to say something new about, and the version of its lane that says it. */
  private readonly indexed = new Map<string, number>()
  /** Lanes whose write is due, and what is done when none is. */
  private readonly due = new Set<Lane>()
  private readonly background = new Map<string, 'convert' | 'clean' | 'clean-now'>()
  private working = 0
  private convertTimer?: NodeJS.Timeout
  private closed = false

  constructor(
    private readonly context: { readonly limits: Pick<RuntimeContext['limits'], 'log'> },
    private readonly host: WritePumpHost,
  ) {}

  private lane(taskId: string): Lane {
    let lane = this.lanes.get(taskId)
    if (!lane) this.lanes.set(taskId, (lane = newLane(taskId)))
    return lane
  }

  /** This session's record changed: its caches are dropped unless `keepCaches` is set. */
  mark(taskId: string, options?: { keepCaches?: boolean }): void {
    if (!options?.keepCaches) {
      this.host.dirtyMessages(taskId)
      this.host.dirtyStatic(taskId)
    }
    const lane = this.lane(taskId)
    lane.onlyOutput = false
    lane.version++
    if (!Object.hasOwn(this.host.state.tasks, taskId)) this.markIndex(taskId)
    this.schedule(lane)
  }

  /** Records a receipt's new value; it is written with the session, or with the index when it belongs there. */
  changeReceipt(key: string, receipt?: AcpReceipt): void {
    const before = this.host.state.receipts[key]
    const changed = receipt ?? before
    if (!changed) return
    if (receipt === undefined) delete this.host.state.receipts[key]
    else this.host.state.receipts[key] = receipt
    const lane = this.lane(changed.taskId)
    if (changed.kind === 'create') return this.markIndex(changed.taskId)
    lane.receipts.add(key)
    lane.onlyOutput = false
    lane.version++
    this.schedule(lane)
  }

  private markIndex(taskId: string): void {
    this.markMeta()
    this.indexed.set(taskId, this.index.version)
  }

  /** What belongs to no session changed: the catalogue, the quota. */
  markMeta(): void {
    this.index.version++
    this.schedule(this.index)
  }

  private schedule(lane: Lane): void {
    if (lane.timer !== undefined || this.closed || !this.host.loaded) return
    lane.timer = setTimeout(() => this.request(lane), WRITE_DELAY_MS)
    lane.timer.unref()
  }

  markProgress(taskId: string): void {
    this.markLater(taskId, true)
  }

  /**
   * The session's open reply changed: it is written with the session's next write, and by one of its own when none
   * comes.
   */
  markDraft(taskId: string): void {
    this.markLater(taskId, false)
  }

  private markLater(taskId: string, output: boolean): void {
    if (this.closed) return
    const lane = this.lane(taskId)
    if (lane.later) {
      lane.later.output ||= output
      return
    }
    const delay = Math.min(OUTPUT_WRITE_DELAY_MOST_MS, Math.max(OUTPUT_WRITE_DELAY_MS, lane.outputBytes / OUTPUT_BYTES_PER_MS))
    const timer = setTimeout(() => {
      this.takeLater(lane)
      // After a failure the next attempt is already set, and takes this along.
      if (!lane.failures) this.request(lane)
    }, delay)
    timer.unref()
    lane.later = { timer, output }
  }

  /** What waited for a write of its own is part of the next one. */
  private takeLater(lane: Lane): void {
    if (!lane.later) return
    clearTimeout(lane.later.timer)
    delete lane.later
    lane.version++
  }

  /** Waits until this session is on disk as it is now, and the index with whatever it has to say of it; or everything. */
  async flush(taskId?: string): Promise<void> {
    const lanes = taskId === undefined ? [...this.lanes.values()] : [this.lane(taskId)]
    for (const lane of lanes) if (lane.later?.output) this.takeLater(lane)
    const landed = await Promise.allSettled(lanes.map(lane => this.landed(lane, lane.version)))
    // Read after the sessions' commits: the first of a new one is what the index waits for.
    const version = taskId === undefined ? this.index.version : this.indexed.get(taskId)
    if (version !== undefined) await this.landed(this.index, version)
    for (const lane of landed) if (lane.status === 'rejected') throw lane.reason
  }

  /** Whether what changed of this session, or of the index for it, cannot be saved now. */
  failing(taskId: string): boolean {
    return this.lanes.get(taskId)?.error !== undefined || (this.indexed.has(taskId) && this.index.error !== undefined)
  }

  /** Whether nothing of this session waits to be written or is being written or cleaned. */
  settled(taskId: string): boolean {
    const lane = this.lanes.get(taskId)
    return !lane || (!lane.busy && !lane.later && lane.durable >= lane.version)
  }

  /** Waits until what belongs to no session is on disk. */
  flushMeta(): Promise<void> {
    return this.landed(this.index, this.index.version)
  }

  private landed(lane: Lane, version: number): Promise<void> {
    if (lane.durable >= version) return Promise.resolve()
    return new Promise((resolve, reject) => {
      lane.waiters.push({ version, resolve, reject })
      // Between the first attempts it waits with the others; later each who asks gets an attempt at once.
      if (!lane.failures || lane.error) this.request(lane)
    })
  }

  private request(lane: Lane): void {
    clearTimeout(lane.timer)
    delete lane.timer
    lane.cleaning?.abort()
    this.due.add(lane)
    this.pump()
  }

  /** Starts what is due while there is room: what somebody waits for first, cleaning and converting last. */
  private pump(): void {
    while (this.working < WRITES_AT_ONCE && this.host.loaded) {
      const ready = [...this.due].filter(lane => !lane.busy)
      const lane = ready.find(({ waiters }) => waiters.length > 0) ?? ready[0]
      if (lane) {
        this.due.delete(lane)
        void this.work(lane, () => this.write(lane))
        continue
      }
      // One at a time, so that a slot stays free for what somebody waits for.
      const next = [...this.background].find(([id]) => !this.lanes.get(id)?.busy)
      if (!next || this.closed || [...this.lanes.values()].some(({ cleaning }) => cleaning)) return
      const [id, what] = next
      this.background.delete(id)
      if (!Object.hasOwn(this.host.state.tasks, id) || (what === 'clean' && this.host.runs.has(id))) continue
      void this.work(this.lane(id), () => this.tend(this.lane(id), id, what))
    }
  }

  private async work(lane: Lane, work: () => Promise<void>): Promise<void> {
    this.working++
    lane.busy = true
    await work()
    lane.busy = false
    this.working--
    this.pump()
  }

  /** Converts or cleans a session's file. One that fails stays as it was, and its next commit decides again. */
  private async tend(lane: Lane, id: string, what: 'convert' | 'clean' | 'clean-now'): Promise<void> {
    lane.cleaning = new AbortController()
    try {
      if (what === 'convert') await this.host.store.commit(this.host.state, id)
      else await this.host.store.clean(id, what === 'clean' ? lane.cleaning.signal : undefined)
    } catch {
      // Nothing is lost: the file is the one that was there.
    }
    delete lane.cleaning
  }

  private async write(lane: Lane): Promise<void> {
    clearTimeout(lane.timer)
    delete lane.timer
    // A write carries whatever there is, so nothing waits for one of its own any more.
    if (lane.later) this.takeLater(lane)
    const { version, onlyOutput } = lane
    if (lane.durable >= version) return
    // Once a lane is failing, each new caller requests a fresh attempt. A late error belongs only to
    // those already waiting when this attempt began, even if the next caller needs the same version.
    const retryWaiters = lane.error ? lane.waiters.length : undefined
    lane.onlyOutput = true
    try {
      if (lane.id === undefined) await this.host.store.commitIndex(this.host.state)
      else {
        const bytes = await this.writeSession(lane, lane.id)
        if (onlyOutput) lane.outputBytes = bytes
      }
    } catch (error) {
      lane.onlyOutput &&= onlyOutput
      this.failed(lane, error, retryWaiters)
      return
    }
    lane.durable = version
    lane.failures = 0
    delete lane.error
    if (lane === this.index) for (const [id, needed] of this.indexed) if (needed <= version) this.indexed.delete(id)
    const ready = lane.waiters.filter(waiter => waiter.version <= version)
    lane.waiters = lane.waiters.filter(waiter => waiter.version > version)
    for (const waiter of ready) waiter.resolve()
    // If nobody waits for what was marked meanwhile, let it coalesce.
    if (lane.waiters.length) this.due.add(lane)
    else if (lane.version > version) this.schedule(lane)
    else if (lane.id !== undefined && !Object.hasOwn(this.host.state.tasks, lane.id)) this.lanes.delete(lane.id)
  }

  private async writeSession(lane: Lane, id: string): Promise<number> {
    const { state, store } = this.host
    if (!Object.hasOwn(state.tasks, id)) {
      this.host.rowSnapshots.delete(id)
      this.host.detailStaticCache.delete(id)
      this.host.messagesRevisions.delete(id)
      this.host.staticRevisions.delete(id)
      this.background.delete(id)
      return 0
    }
    this.syncLiveDraft(id)
    const receipts = [...lane.receipts]
    lane.receipts.clear()
    try {
      const bytes = await store.commit(state, id, receipts)
      // The index lists a new session only now, and a session removed meanwhile has left a file.
      if (!store.isListed(id) || !Object.hasOwn(state.tasks, id)) this.markIndex(id)
      const cleaning = store.wantsCleaning(id)
      if (cleaning) this.background.set(id, cleaning === 'now' ? 'clean-now' : 'clean')
      else this.background.delete(id)
      return bytes
    } catch (error) {
      for (const key of receipts) lane.receipts.add(key)
      throw error
    }
  }

  /**
   * Copies the session's open reply into its record, and drops the copy of one that settled or was withdrawn: the record
   * then holds the row or the draft, never both.
   */
  private syncLiveDraft(id: string): void {
    const { acp } = this.host.state.tasks[id]!
    const segment = this.host.runs.get(id)?.segment
    if (segment && (segment.text || segment.reasoning))
      acp.liveDraft = {
        id: segment.id,
        text: segment.text,
        ...(segment.reasoning ? { reasoning: segment.reasoning } : {}),
        createdAt: isoTime(segment.createdAt),
        ...(segment.codexPhase ? { codexPhase: segment.codexPhase } : {}),
      }
    else if (acp.liveDraft) delete acp.liveDraft
  }

  /** Nothing is done that is not on record: a run that cannot be recorded any more is stopped. Other sessions go on. */
  private failed(lane: Lane, error: unknown, retryWaiters: number | undefined): void {
    lane.failures++
    clearTimeout(lane.timer)
    lane.timer = setTimeout(() => this.request(lane), writeRetryDelay(lane.failures))
    if (lane.failures < WRITE_ATTEMPTS) return
    if (this.closed) this.stopTimers(lane)
    else lane.timer.unref()
    if (!lane.error)
      this.context.limits.log(
        `${lane.id === undefined ? 'Harness 会话索引' : `Harness 会话 ${lane.id}`} 没能保存，会继续重试：${String(error)}`,
      )
    lane.error = new AppError(503, 'storage-unavailable', unsavedMessage(error))
    for (const waiter of lane.waiters.splice(0, retryWaiters ?? lane.waiters.length)) waiter.reject(lane.error)
    const run = lane.id === undefined ? undefined : this.host.runs.get(lane.id)
    if (run) this.host.requestCancel(run, true)
  }

  private stopTimers(lane: Lane): void {
    clearTimeout(lane.timer)
    delete lane.timer
    clearTimeout(lane.later?.timer)
    delete lane.later
  }

  /** Writes the sessions that are still in the form of earlier versions in the new one, one at a time, a while from now. */
  convertLater(): void {
    if (this.host.store.old().length === 0) return
    this.convertTimer = setTimeout(() => {
      for (const id of this.host.store.old()) this.background.set(id, 'convert')
      this.pump()
    }, CONVERT_DELAY_MS)
    this.convertTimer.unref()
  }

  /** Writes what is left and then nothing more. */
  async close(): Promise<void> {
    this.closed = true
    clearTimeout(this.convertTimer)
    for (const lane of this.lanes.values()) lane.cleaning?.abort()
    if (this.host.loaded) await this.flush().catch(() => {})
    for (const lane of [this.index, ...this.lanes.values()]) this.stopTimers(lane)
  }
}
