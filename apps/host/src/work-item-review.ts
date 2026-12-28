import { z } from 'zod'
import { AppError } from '@latch-code/sdk'
import { canonicalJson, sha256Hex } from '@latch-code/core/node-kit'
import { WORK_ITEM_LIMITS, type ProjectProofBatch, type TaskSummary, type WorkItemReviewReceipt } from '@latch-code/protocol'
import { proofConfirmation, proofStale, returnReason, type ProofRead } from './project-proofs.ts'
import { opaqueId } from './audit-actions/fields.ts'
import type { WorkItemRecord, WorkItemStore, WorkReceipt } from './work-items.ts'

export const itemReviewInput = z
  .strictObject({
    requestId: z.string().uuid(),
    baseRevision: z.number().int().positive(),
    projectId: opaqueId,
    threadRevision: z.number().int().nonnegative(),
    proof: proofConfirmation.optional(),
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
export const itemReworkInput = itemReviewInput.safeExtend({ proof: proofConfirmation, reason: returnReason })
type Review = z.infer<typeof itemReviewInput> | z.infer<typeof itemReworkInput>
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
  proof: (item: WorkItemRecord) => Promise<ProofRead>
  audit: (batch?: ProjectProofBatch) => Promise<void>
  changed: (record: WorkItemRecord) => void
}

/** A review closes this task only. No approval, Git operation, or new turn is inferred from the receipt. */
export async function confirmItemReview(deps: Dependencies, id: string, deviceId: string, body: Review): Promise<WorkItemReviewReceipt> {
  const { store } = deps
  const { requestId, sources } = body
  const reason = 'reason' in body ? body.reason : undefined
  const kind = reason ? 'rework' : 'review'
  const hash = sha256Hex(canonicalJson([id, body]))
  const replay = (prior: WorkReceipt) => {
    if (prior.kind !== kind || prior.itemId !== id || prior.requestHash !== hash)
      throw new AppError(409, 'request-conflict', '同一个请求标识不能用于不同验收。')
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
  const prior = store.receipt('review', deviceId, requestId) ?? store.receipt('rework', deviceId, requestId)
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
    const { proof, recheck } = await deps.proof(current)
    recheck()
    assertUnchanged()
    const batch = proof?.batch
    if (proof || body.proof) {
      if (
        !batch
        || !body.proof
        || proof?.token !== body.proof.token
        || body.proof.version !== batch.version
        || (!reason
          && batch.criteria.some(c => !c.verified || c.patchVersion !== batch.version || c.decisionChoiceHash !== batch.decisionChoiceHash))
        || (current.proofHistory?.length ?? 0) >= 128
      )
        throw proofStale()
    }
    await deps.audit(batch)
    const outcome = await store.transact((state, at) => {
      deps.current()
      const existing = state.receipts.find(
        r => (r.kind === 'review' || r.kind === 'rework') && r.deviceId === deviceId && r.requestId === requestId,
      )
      if (existing) return { result: replay(existing), changed: false }
      const record = state.items.get(id)
      if (!record) throw stale()
      pending(record)
      assertUnchanged()
      recheck()
      if (batch) {
        const history = (record.proofHistory ??= [])
        history.push({ batch, at, byDeviceId: deviceId, ...(reason ? { reason } : {}) })
      }
      if (!reason) {
        record.closedAt = at
        record.reviewed = { at, count: sources.length }
      }
      record.updatedAt = at
      record.revision++
      state.receipts.push({ kind, deviceId, requestId, itemId: id, at, state: 'done', requestHash: hash, payloadHash: hash })
      return { result: { itemId: id, requestId, at }, changed: true }
    })
    deps.changed(deps.current())
    return outcome
  })
}
