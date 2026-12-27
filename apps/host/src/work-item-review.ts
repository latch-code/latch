import { z } from 'zod'
import { AppError } from '@latch-code/sdk'
import { canonicalJson, sha256Hex } from '@latch-code/core/node-kit'
import { WORK_ITEM_LIMITS, type TaskSummary, type WorkItemReviewReceipt } from '@latch-code/protocol'
import { opaqueId } from './audit-actions/fields.ts'
import type { WorkItemRecord, WorkItemStore, WorkReceipt } from './work-items.ts'

export const itemReviewInput = z
  .strictObject({
    requestId: z.string().uuid(),
    baseRevision: z.number().int().positive(),
    projectId: opaqueId,
    threadRevision: z.number().int().nonnegative(),
    sources: z
      .array(
        z.strictObject({
          sessionId: opaqueId,
          runId: opaqueId,
          updatedAt: z.iso.datetime({ offset: true }),
          notesRevision: z.number().int().positive().optional(),
        }),
      )
      .min(1)
      .max(WORK_ITEM_LIMITS.sessions),
  })
  .refine(value => new Set(value.sources.map(s => s.sessionId)).size === value.sources.length)
type Review = z.infer<typeof itemReviewInput>
const stale = () => new AppError(409, 'work-review-stale', '待办、讨论或执行结果已有变化，请重新核对。')

/** Only requests currently validating a review need a fence against concurrent starts and settlements. */
export class ReviewChanges {
  private readonly reads = new Set<{ ids: Set<string>; dirty: boolean }>()
  touch(id: string) {
    for (const read of this.reads) if (read.ids.has(id)) read.dirty = true
  }
  async check<T>(ids: string[], run: (assertUnchanged: () => void) => Promise<T>) {
    const read = { ids: new Set(ids), dirty: false }
    this.reads.add(read)
    try {
      return await run(() => {
        if (read.dirty) throw stale()
      })
    } finally {
      this.reads.delete(read)
    }
  }
}

interface Dependencies {
  store: WorkItemStore
  changes: ReviewChanges
  current: () => WorkItemRecord
  starting: () => boolean
  thread: () => number
  read: (sessionId: string) => Promise<TaskSummary | undefined>
  pending: (sessionId: string, notesRevision?: number) => boolean
  audit: () => Promise<void>
  changed: (record: WorkItemRecord) => void
}

/** A review closes this task only. No approval, Git operation, or new turn is inferred from the receipt. */
export async function confirmItemReview(deps: Dependencies, id: string, deviceId: string, body: Review): Promise<WorkItemReviewReceipt> {
  const { store } = deps
  const { requestId, sources } = body
  const hash = sha256Hex(canonicalJson([id, body]))
  const replay = (prior: WorkReceipt) => {
    if (prior.itemId !== id || prior.requestHash !== hash) throw new AppError(409, 'request-conflict', '同一个请求标识不能用于不同验收。')
    return { requestId, itemId: id, at: prior.at }
  }
  const pending = (item: WorkItemRecord) => {
    if (
      item.closedAt
      || item.revision !== body.baseRevision
      || deps.starting()
      || deps.thread() !== body.threadRevision
      || item.sessionIds.length !== sources.length
      || !sources.every(s => item.sessionIds.includes(s.sessionId) && !deps.pending(s.sessionId, s.notesRevision))
    )
      throw stale()
  }
  const current = deps.current()
  const prior = store.receipt('review', deviceId, requestId)
  if (prior) return replay(prior)
  pending(current)
  return deps.changes.check(current.sessionIds, async assertUnchanged => {
    const tasks = await Promise.all(sources.map(source => deps.read(source.sessionId)))
    pending(deps.current())
    for (const [i, task] of tasks.entries()) {
      const source = sources[i]
      if (
        !task
        || task.id !== source.sessionId
        || task.workspaceId !== body.projectId
        || task.status !== 'idle'
        || task.runOutcome !== 'completed'
        || task.runId !== source.runId
        || task.updatedAt !== source.updatedAt
        || task.permissionDrift
        || task.archived
        || task.board?.group === 'attention'
      )
        throw stale()
    }
    assertUnchanged()
    await deps.audit()
    const outcome = await store.transact((state, at) => {
      deps.current()
      const existing = state.receipts.find(r => r.kind === 'review' && r.deviceId === deviceId && r.requestId === requestId)
      if (existing) return { result: replay(existing), changed: false }
      const record = state.items.get(id)
      if (!record) throw stale()
      pending(record)
      assertUnchanged()
      record.closedAt = at
      record.reviewed = { at, count: sources.length }
      record.updatedAt = at
      record.revision++
      state.receipts.push({ kind: 'review', deviceId, requestId, itemId: id, at, state: 'done', requestHash: hash, payloadHash: hash })
      return { result: { itemId: id, requestId, at }, changed: true }
    })
    deps.changed(deps.current())
    return outcome
  })
}
