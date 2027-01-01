import type { Message, TaskSummary } from '@latch-code/protocol'
import { AppError } from '@latch-code/sdk'

export interface UnattendedRunsOptions {
  now(): number
  summary(sessionId: string): Promise<Pick<TaskSummary, 'status' | 'runId' | 'harnessId'>>
  cancel(sessionId: string, runId: string | undefined): Promise<unknown>
  /** How long an approval of a run nobody watches may wait, by Harness (`policy.json` `unattended.approvalTtlHours`). */
  approvalTtlMs(harnessId: string): number
  log(text: string): void
  tickMs?: number
}

interface Watched {
  startedAt: number
  runId?: string
  cancelled?: true
  release?: () => void
  misses: number
}

const active = ({ status }: Pick<TaskSummary, 'status'>) => status === 'running' || status === 'waiting-approval'

/** The run a message opened, as its row says: the session's own may by now be a later one, begun by a person. */
export function openedRun(summary: Pick<TaskSummary, 'status' | 'runId'>, message: Message | undefined): string | undefined {
  return message?.turnId ?? (active(summary) ? summary.runId : undefined)
}

/** Reads of a session that fail for another reason than its deletion before the watch gives up on it. */
const MAX_MISSES = 120

/**
 * Runs nobody pressed for in sessions that are not schedules (an Agent given its code result, a plugin's trigger): an
 * approval one of them raises is cancelled once it has waited as long as a schedule's would (`automations.ts`), counted
 * from the run's start and naming the run, so a later run of the session is never stopped. Nothing is kept on disk: the
 * Host ends every run when it stops.
 */
export class UnattendedRuns {
  private readonly watched = new Map<string, Watched>()
  private readonly timer: ReturnType<typeof setInterval>
  private ticking = false

  constructor(private readonly options: UnattendedRunsOptions) {
    this.timer = setInterval(() => {
      if (this.watched.size === 0) return
      void this.tick().catch(error => this.options.log(`无人值守巡检异常：${error instanceof Error ? error.message : String(error)}`))
    }, options.tickMs ?? 1000)
    this.timer.unref()
  }

  /**
   * Watches the session's run that starts (or started) now, `runId` when the caller knows it. `release` runs once the run
   * has ended; a later watch of the same session takes over, and the earlier one is released.
   */
  watch(sessionId: string, release?: () => void, runId?: string): void {
    this.end(sessionId)
    const entry: Watched = { startedAt: this.options.now(), misses: 0, ...(release ? { release } : {}), ...(runId ? { runId } : {}) }
    this.watched.set(sessionId, entry)
    // That a known run ended before it was watched is told no more: until the next tick, a person's turn that follows at
    // once would be taken for one nobody pressed.
    if (runId) void this.look(sessionId, entry)
  }

  /** A run settled: its watch ends now rather than at the next look, so a turn that follows is not taken for it. */
  settled(sessionId: string, runId: string): void {
    const entry = this.watched.get(sessionId)
    // A watch that has not learnt its run yet waits for a look: an earlier run's late news must not end it.
    if (entry?.runId === runId) this.end(sessionId, entry)
  }

  has(sessionId: string): boolean {
    return this.watched.has(sessionId)
  }

  close(): void {
    clearInterval(this.timer)
    for (const sessionId of [...this.watched.keys()]) this.end(sessionId)
  }

  /** One look at every watched run; overlapping looks are skipped. */
  async tick(): Promise<void> {
    if (this.ticking) return
    this.ticking = true
    try {
      for (const [sessionId, entry] of [...this.watched]) {
        if (this.watched.get(sessionId) !== entry) continue
        await this.look(sessionId, entry)
      }
    } finally {
      this.ticking = false
    }
  }

  private async look(sessionId: string, entry: Watched): Promise<void> {
    let summary: Pick<TaskSummary, 'status' | 'runId' | 'harnessId'>
    try {
      summary = await this.options.summary(sessionId)
    } catch (error) {
      if ((error instanceof AppError && error.status === 404) || ++entry.misses > MAX_MISSES) this.end(sessionId, entry)
      return
    }
    if (this.watched.get(sessionId) !== entry) return
    entry.misses = 0
    if (!active(summary) || (entry.runId !== undefined && summary.runId !== entry.runId)) {
      this.end(sessionId, entry)
      return
    }
    entry.runId ??= summary.runId
    if (
      summary.status === 'waiting-approval'
      && !entry.cancelled
      && this.options.now() - entry.startedAt >= this.options.approvalTtlMs(summary.harnessId)
    ) {
      entry.cancelled = true
      await this.options.cancel(sessionId, entry.runId).catch(error => {
        // Tried again at the next look.
        delete entry.cancelled
        this.options.log(`无人值守运行 ${sessionId} 的审批已到期，但没有取消：${error instanceof Error ? error.message : String(error)}`)
      })
    }
  }

  private end(sessionId: string, entry?: Watched): void {
    const current = this.watched.get(sessionId)
    if (!current || (entry && current !== entry)) return
    this.watched.delete(sessionId)
    current.release?.()
  }
}
