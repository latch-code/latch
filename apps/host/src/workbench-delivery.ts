import type { GitDeliveryState, GitPrState, WorkbenchDelivery, WorkbenchDeliveryEntry, WorkbenchRepository } from '@latch-code/protocol'
import { AppError } from '@latch-code/sdk'
import { isOrdinaryWorkbenchFolder } from './workbench-git-eligibility.ts'

interface Source {
  now(): number
  state(folder: string, signal?: AbortSignal): Promise<GitDeliveryState>
  pr(sessionId: string, folder: string): Promise<GitPrState>
}

interface Observed<T> {
  value: T
  at: string
}

interface PendingRead<T> {
  promise: Promise<T>
  controller: AbortController
  waiters: number
}

const ABORTED = Symbol('workbench-delivery-aborted')

type RepositoryRead = { state: WorkbenchRepository } | { notApplicable: 'not-repository' }

export interface WorkbenchDeliveryTarget {
  sessionId: string
  folder?: string
  boundPr: boolean
  error?: WorkbenchDeliveryEntry['error']
}

function repository(state: GitDeliveryState): WorkbenchRepository {
  const { staged, stagedCount, unstaged, untracked, conflicted, hooks: _hooks, filters: _filters, ...rest } = state
  return {
    ...rest,
    // Past the listed 2,000 too: what a commit takes.
    staged: stagedCount ?? staged.length,
    unstaged: unstaged.length,
    untracked: untracked.length,
    conflicted: conflicted.length,
    files: new Set([...staged.map(file => file.path), ...unstaged.map(file => file.path), ...untracked, ...conflicted]).size,
  }
}

export function workbenchReadFailure(error: unknown): NonNullable<WorkbenchDeliveryEntry['error']> {
  return { code: error instanceof AppError ? error.code : 'git-failed', message: '暂时无法读取交付状态' }
}

/**
 * Bounded reads for visible workbench cards and the board's own reads (`board.ts`). Only reads under way are shared; the
 * board keeps what it concluded. `boundPr: false` never starts `gh` or reaches a remote.
 */
export class WorkbenchDeliveryReader {
  private readonly states = new Map<string, PendingRead<Observed<RepositoryRead>>>()
  private readonly prs = new Map<string, PendingRead<Observed<Pick<GitPrState, 'pr' | 'checks'>>>>()

  constructor(private readonly source: Source) {}

  async read(targets: WorkbenchDeliveryTarget[], signal?: AbortSignal): Promise<WorkbenchDelivery> {
    if (signal?.aborted) return { observedAt: this.stamp(), entries: [] }
    const entries: WorkbenchDeliveryEntry[] = new Array(targets.length)
    const batchStates = new Map<string, Promise<Observed<RepositoryRead>>>()
    let next = 0
    const state = (folder: string) => {
      let pending = batchStates.get(folder)
      if (!pending) {
        pending = this.coalesce(
          this.states,
          folder,
          async sharedSignal => {
            let value: RepositoryRead
            try {
              value = { state: repository(await this.source.state(folder, sharedSignal)) }
            } catch (error) {
              if (
                sharedSignal.aborted
                || !(error instanceof AppError)
                || error.code !== 'git-not-repository'
                || !(await isOrdinaryWorkbenchFolder(folder))
              )
                throw error
              value = { notApplicable: 'not-repository' }
            }
            return { value, at: this.stamp() }
          },
          signal,
        )
        // Prevent unhandled rejections if a batch caller aborts while another worker created this promise.
        pending.catch(() => {})
        batchStates.set(folder, pending)
      }
      return pending
    }
    const worker = async () => {
      while (next < targets.length && !signal?.aborted) {
        const index = next++
        const target = targets[index]!
        const entry: WorkbenchDeliveryEntry = { sessionId: target.sessionId, observedAt: this.stamp() }
        if (!target.folder) entry.error = target.error ?? { code: 'git-folder-unavailable', message: '找不到这个会话的文件夹' }
        else {
          try {
            const observed = await state(target.folder)
            if ('state' in observed.value) entry.state = observed.value.state
            else entry.notApplicable = observed.value.notApplicable
            entry.observedAt = observed.at
          } catch (error) {
            if (error === ABORTED || signal?.aborted) return
            entry.error = workbenchReadFailure(error)
          }
          // An unbound session must not start gh or query a remote merely because its home page is visible.
          if (target.boundPr && entry.state && !signal?.aborted) {
            try {
              const observed = await this.coalesce(
                this.prs,
                `${target.sessionId}\n${target.folder}`,
                async () => {
                  const value = await this.source.pr(target.sessionId, target.folder!)
                  return { value: { ...(value.pr ? { pr: value.pr } : {}), checks: value.checks }, at: this.stamp() }
                },
                signal,
              )
              entry.pr = observed.value
              entry.prObservedAt = observed.at
            } catch (error) {
              if (error === ABORTED || signal?.aborted) return
              entry.prError = workbenchReadFailure(error)
            }
          }
        }
        entries[index] = entry
      }
    }
    await Promise.all(Array.from({ length: Math.min(3, targets.length) }, worker))
    return { observedAt: this.stamp(), entries: signal?.aborted ? [] : entries }
  }

  private stamp(): string {
    return new Date(this.source.now()).toISOString()
  }

  private coalesce<T>(
    pending: Map<string, PendingRead<T>>,
    key: string,
    read: (signal: AbortSignal) => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T> {
    if (signal?.aborted) return Promise.reject(ABORTED)
    let entry = pending.get(key)
    if (!entry) {
      const controller = new AbortController()
      const created: PendingRead<T> = {
        controller,
        waiters: 0,
        promise: read(controller.signal).finally(() => {
          if (pending.get(key) === created) pending.delete(key)
        }),
      }
      // Keep an aborted underlying read from turning into an unhandled rejection after all callers leave.
      created.promise.catch(() => {})
      pending.set(key, created)
      entry = created
    }
    entry.waiters++
    if (!signal) {
      return entry.promise.finally(() => {
        entry.waiters--
      })
    }
    return new Promise<T>((resolve, reject) => {
      let done = false
      const leave = (aborted: boolean) => {
        if (done) return false
        done = true
        signal.removeEventListener('abort', onAbort)
        entry.waiters--
        // Only cancel the shared underlying read when the last interested caller has disconnected.
        if (aborted && entry.waiters <= 0) entry.controller.abort()
        return true
      }
      const onAbort = () => {
        if (leave(true)) reject(ABORTED)
      }
      signal.addEventListener('abort', onAbort, { once: true })
      entry.promise.then(
        value => {
          if (leave(false)) resolve(value)
        },
        error => {
          if (leave(false)) reject(error)
        },
      )
    })
  }
}
