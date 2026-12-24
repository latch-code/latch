/**
 * Persistence: memory is authoritative, snapshots are written in order and coalesced. This holds what changed since the
 * last write, when the next one is due and who waits for it. A write that failed is final until the Host restarts.
 */
import { isoTime, type RowSnapshots } from '@latch-code/core/node-kit'
import { AppError } from '@latch-code/sdk'
import type { AcpReceipt, AcpStore } from '../store.ts'
import type { AcpState, RowSnapshot, Run } from './types.ts'

/** Snapshot delay after any change other than a running call's output. */
const WRITE_DELAY_MS = 150
/** Snapshot delay while only running calls' output changed: a restart marks such a call's result unknown either way. */
const PROGRESS_WRITE_DELAY_MS = 2_000
/**
 * How long an open reply may wait for the write that saves it, at least: longer when the last write was slow, so
 * saving a reply never takes more than about a twentieth of the time it streams, and never longer than the most.
 */
const DRAFT_WRITE_DELAY_MS = 2_000
const DRAFT_WRITE_DELAY_MOST_MS = 30_000

/** What the pump uses of the runtime. `state` is replaced while the runtime starts, so it is read each time. */
interface WritePumpHost {
  readonly state: AcpState
  /** Whether the store has been read; nothing is written before. */
  readonly loaded: boolean
  readonly store: AcpStore
  readonly runs: ReadonlyMap<string, Run>
  readonly rowSnapshots: RowSnapshots<RowSnapshot>
  readonly detailStaticCache: Pick<Map<string, unknown>, 'delete' | 'clear'>
  readonly messagesRevisions: Map<string, number>
  readonly staticRevisions: Map<string, number>
  dirtyMessages(taskId: string): void
  dirtyStatic(taskId: string): void
  requestCancel(run: Run, withGrace: boolean): void
}

export class WritePump {
  storageFailure?: unknown
  /** Sessions whose open reply waits for a write of its own (`markDraft`). */
  private draftWrites = new Map<string, NodeJS.Timeout>()
  /** How long the last write to the store took, serialising included. */
  private lastWriteMs = 0
  private writing?: Promise<void>
  writeTimer?: ReturnType<typeof setTimeout>
  /** Pending output-only changes enter the write queue at their deadline or when that session is flushed. */
  private readonly progressWrites = new Map<string, ReturnType<typeof setTimeout>>()
  private version = 0
  private durable = 0
  private waiters: Array<{ version: number; resolve(): void; reject(error: unknown): void }> = []
  /** Sessions changed since the last write began; each has its own file (`createAcpStore`). */
  readonly unwritten = new Set<string>()
  /** A change that names no session (`mark()`): every session is compared with its file at the next write. */
  private allUnwritten = false
  /** Top-level catalogue, quota, or other metadata changed. */
  headerUnwritten = false
  /** Receipt key to task ID, including receipts removed since the last write began. */
  private readonly receiptsUnwritten = new Map<string, string>()

  constructor(private readonly host: WritePumpHost) {}

  invalidateCaches(taskId?: string): void {
    if (taskId !== undefined) {
      this.unwritten.add(taskId)
      this.host.dirtyMessages(taskId)
      this.host.dirtyStatic(taskId)
    } else {
      this.allUnwritten = true
      this.host.rowSnapshots.clear()
      this.host.detailStaticCache.clear()
      this.host.messagesRevisions.clear()
      this.host.staticRevisions.clear()
    }
  }

  private schedulePump(): void {
    if (this.writing || this.storageFailure || !this.host.loaded || this.durable >= this.version) return
    if (this.waiters.length > 0) {
      this.pump()
      return
    }
    if (this.writeTimer !== undefined) return
    this.writeTimer = setTimeout(() => {
      this.writeTimer = undefined
      this.pump()
    }, WRITE_DELAY_MS)
    this.writeTimer.unref()
  }

  /** One task's record changed (`taskId`), or, without one, any task's: only those caches are dropped unless `keepCaches` is set. */
  mark(taskId?: string, options?: { keepCaches?: boolean }): void {
    if (taskId !== undefined && options?.keepCaches) this.unwritten.add(taskId)
    else this.invalidateCaches(taskId)
    this.markWrite()
  }

  /** Records a receipt's new value before the caller marks the write, together with any accompanying task changes. */
  changeReceipt(key: string, receipt?: AcpReceipt): void {
    const id = receipt?.taskId ?? this.host.state.receipts[key]?.taskId
    if (id === undefined) return
    if (receipt === undefined) delete this.host.state.receipts[key]
    else this.host.state.receipts[key] = receipt
    this.receiptsUnwritten.set(key, id)
  }

  markWrite(): void {
    this.version++
    this.schedulePump()
  }

  /** Marks top-level metadata dirty without marking a session. */
  markMeta(): void {
    this.headerUnwritten = true
    this.markWrite()
  }

  markProgress(taskId: string): void {
    if (this.storageFailure || this.progressWrites.has(taskId)) return
    const timer = setTimeout(() => {
      this.progressWrites.delete(taskId)
      this.unwritten.add(taskId)
      this.version++
      this.pump()
    }, PROGRESS_WRITE_DELAY_MS)
    timer.unref()
    this.progressWrites.set(taskId, timer)
  }

  /**
   * The session's open reply changed: it is written with the session's next write, and by one of its own when none
   * comes. A deferred write already waiting for the session carries it.
   */
  markDraft(taskId: string): void {
    if (this.storageFailure || this.draftWrites.has(taskId) || this.progressWrites.has(taskId)) return
    const timer = setTimeout(
      () => {
        this.draftWrites.delete(taskId)
        this.unwritten.add(taskId)
        this.version++
        this.pump()
      },
      Math.min(DRAFT_WRITE_DELAY_MOST_MS, Math.max(DRAFT_WRITE_DELAY_MS, this.lastWriteMs * 20)),
    )
    timer.unref()
    this.draftWrites.set(taskId, timer)
  }

  private clearDraftWrite(taskId: string): void {
    const timer = this.draftWrites.get(taskId)
    if (timer === undefined) return
    clearTimeout(timer)
    this.draftWrites.delete(taskId)
  }

  private clearProgressWrite(taskId: string): boolean {
    const timer = this.progressWrites.get(taskId)
    if (timer === undefined) return false
    clearTimeout(timer)
    this.progressWrites.delete(taskId)
    return true
  }

  /**
   * Copies each written session's open reply into its record, and drops the copy of one that settled or was withdrawn:
   * the record then holds the row or the draft, never both.
   */
  private syncLiveDrafts(sessions: 'all' | ReadonlySet<string>): void {
    const ids = sessions === 'all' ? Object.keys(this.host.state.tasks) : sessions
    for (const id of ids) {
      const task = this.host.state.tasks[id]
      if (!task) continue
      const segment = this.host.runs.get(id)?.segment
      if (segment && (segment.text || segment.reasoning))
        task.acp.liveDraft = {
          id: segment.id,
          text: segment.text,
          ...(segment.reasoning ? { reasoning: segment.reasoning } : {}),
          createdAt: isoTime(segment.createdAt),
          ...(segment.codexPhase ? { codexPhase: segment.codexPhase } : {}),
        }
      else if (task.acp.liveDraft) delete task.acp.liveDraft
    }
  }

  /** Writes what changed since the last write began; the store serializes it before its first await. */
  private writeChanges(): Promise<void> {
    const sessions = this.allUnwritten ? ('all' as const) : new Set(this.unwritten)
    const progress = sessions === 'all' ? this.progressWrites.keys() : sessions
    for (const id of progress) this.clearProgressWrite(id)
    for (const id of sessions === 'all' ? [...this.draftWrites.keys()] : sessions) this.clearDraftWrite(id)
    this.syncLiveDrafts(sessions)
    const header = this.headerUnwritten
    const receipts = new Map(this.receiptsUnwritten)
    this.receiptsUnwritten.clear()
    this.unwritten.clear()
    this.allUnwritten = false
    this.headerUnwritten = false
    for (const id of this.host.rowSnapshots.sessions()) {
      if (Object.hasOwn(this.host.state.tasks, id)) continue
      this.host.rowSnapshots.delete(id)
      this.host.detailStaticCache.delete(id)
      this.host.messagesRevisions.delete(id)
      this.host.staticRevisions.delete(id)
    }
    return this.host.store.write(this.host.state, { sessions, header, receipts })
  }

  /** Waits for queued changes and the deferred output of this session, or all deferred output on a full flush. */
  flush(taskId?: string): Promise<void> {
    if (this.storageFailure)
      return Promise.reject(new AppError(503, 'storage-unavailable', '持久化失败，运行节点已停止接收新操作。请检查数据存储。'))
    const progress = taskId === undefined ? this.progressWrites.keys() : [taskId]
    for (const id of progress) {
      if (!this.clearProgressWrite(id)) continue
      this.unwritten.add(id)
      this.version++
    }
    if (this.durable >= this.version) return Promise.resolve()
    if (this.writeTimer !== undefined) {
      clearTimeout(this.writeTimer)
      this.writeTimer = undefined
    }
    return new Promise((resolve, reject) => {
      this.waiters.push({ version: this.version, resolve, reject })
      this.pump()
    })
  }

  private pump(): void {
    if (this.writing || this.storageFailure || !this.host.loaded || this.durable >= this.version) return
    if (this.writeTimer !== undefined) {
      clearTimeout(this.writeTimer)
      this.writeTimer = undefined
    }
    this.writing = (async () => {
      while (this.durable < this.version) {
        const version = this.version
        const began = performance.now()
        await this.writeChanges()
        this.lastWriteMs = performance.now() - began
        this.durable = version
        const ready = this.waiters.filter(waiter => waiter.version <= version)
        this.waiters = this.waiters.filter(waiter => waiter.version > version)
        for (const waiter of ready) waiter.resolve()
        // If no durability waiter is pending and another fire-and-forget mark arrived mid-write, let it coalesce.
        if (this.durable < this.version && this.waiters.length === 0) break
      }
    })()
      .catch(error => {
        this.storageFailure = error
        for (const id of this.progressWrites.keys()) this.clearProgressWrite(id)
        for (const id of [...this.draftWrites.keys()]) this.clearDraftWrite(id)
        for (const waiter of this.waiters.splice(0))
          waiter.reject(new AppError(503, 'storage-unavailable', '持久化失败，运行节点已停止接收新操作。请检查数据存储。'))
        for (const run of this.host.runs.values()) this.host.requestCancel(run, true)
      })
      .finally(() => {
        this.writing = undefined
        // A change marked after the last write but before this ran found a write still under way and left it to that one.
        if (this.durable < this.version) this.schedulePump()
      })
  }
}
