/**
 * Which sessions have their rows in memory: those somebody works in or read a short while ago, and of the others as many
 * as fit. The rest stay on disk until somebody needs them.
 */
import type { RowSnapshots } from '@latch-code/core/node-kit'
import type { Message } from '@latch-code/protocol'
import type { AcpStore } from '../store.ts'
import type { RuntimeContext } from './context.ts'
import type { AcpState, AcpTask, RowSnapshot } from './types.ts'

/** What this uses of the runtime. `state` is replaced while the runtime starts, so it is read each time. */
interface LoadedRowsHost {
  readonly state: AcpState
  readonly store: AcpStore
  readonly rowSnapshots: RowSnapshots<RowSnapshot>
  readonly detailStaticCache: Pick<Map<string, unknown>, 'delete'>
  /** Whether the session has a turn, a process, or a change that is not on disk yet. */
  worksIn(sessionId: string): boolean
  /** The session's file turned out damaged: it is left out as one is that does not read back at start. */
  holdBack(sessionId: string): void
}

export class LoadedRows {
  /** How many calls under way need the session's rows. */
  private readonly users = new Map<string, number>()
  /** When each session was last needed, the latest at the end. */
  private readonly needed = new Map<string, number>()
  private timer?: NodeJS.Timeout
  private closed = false

  constructor(
    private readonly context: Pick<RuntimeContext, 'clock' | 'limits'>,
    private readonly host: LoadedRowsHost,
  ) {}

  /** Runs `work` with the session's rows in memory, where they stay at least until it is done. */
  async using<T>(sessionId: string, work: () => T | Promise<T>): Promise<T> {
    this.users.set(sessionId, (this.users.get(sessionId) ?? 0) + 1)
    try {
      const task = Object.hasOwn(this.host.state.tasks, sessionId) ? this.host.state.tasks[sessionId] : undefined
      // Nothing is awaited for rows that are there: what follows is then one step with what came before.
      if (task && !this.host.store.isLoaded(sessionId)) await this.read(sessionId, () => this.host.store.loadRows(task))
      return await work()
    } finally {
      const users = this.users.get(sessionId)! - 1
      if (users) this.users.set(sessionId, users)
      else this.users.delete(sessionId)
      this.needed.delete(sessionId)
      this.needed.set(sessionId, this.context.clock())
      this.letGoLater()
    }
  }

  /** Some rows of a session that stays as it is, in memory or not: this does not count as working in it. */
  pick(task: AcpTask, choose: (rows: readonly Message[]) => number[]): Promise<ReadonlyMap<number, Message>> {
    return this.read(task.summary.id, () => this.host.store.pickRows(task, choose))
  }

  private async read<T>(sessionId: string, read: () => Promise<T>): Promise<T> {
    try {
      return await read()
    } catch (error) {
      if (this.host.store.held().includes(sessionId)) this.host.holdBack(sessionId)
      throw error
    }
  }

  letGoLater(): void {
    if (this.timer || this.closed) return
    this.timer = setTimeout(() => {
      delete this.timer
      if (this.letGo()) this.letGoLater()
    }, this.context.limits.rowMemory.graceMs)
    this.timer.unref()
  }

  /** Lets go of what nobody needs, longest ago first, until the rest fits. Answers whether more is loaded than that. */
  private letGo(): boolean {
    const { state, store, rowSnapshots, detailStaticCache } = this.host
    const { bytes, graceMs } = this.context.limits.rowMemory
    const sizes = store.sizes()
    for (const id of this.needed.keys()) if (!Object.hasOwn(state.tasks, id)) this.needed.delete(id)
    const loaded = Object.keys(state.tasks).filter(id => store.isLoaded(id))
    let held = loaded.reduce((sum, id) => sum + (sizes.get(id) ?? 0), 0)
    for (const id of [...loaded.filter(id => !this.needed.has(id)), ...this.needed.keys()]) {
      if (held <= bytes) return false
      if (!store.isLoaded(id) || this.users.has(id) || this.host.worksIn(id)) continue
      if (this.context.clock() - (this.needed.get(id) ?? 0) < graceMs) continue
      if (!store.letGo(state.tasks[id]!, rowSnapshots.get(id)?.rows)) continue
      rowSnapshots.delete(id)
      detailStaticCache.delete(id)
      held -= sizes.get(id) ?? 0
    }
    return held > bytes
  }

  close(): void {
    this.closed = true
    clearTimeout(this.timer)
  }
}
