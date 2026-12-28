import { z } from 'zod'
import { canonicalJson, sha256Hex } from '@latch-code/core/node-kit'
import type { WorktreeBatchRemovalResult } from '@latch-code/protocol'
import { AppError } from '@latch-code/sdk'
import { AgentJournal } from './agent-journal.ts'
import { WORK_RECEIPT_TTL_MS } from './work-items.ts'

const count = z.number().int().nonnegative()
const digest = z.string().regex(/^[a-f0-9]{64}$/u)
const answer = z.strictObject({
  results: z.array(
    z.strictObject({
      name: z.string(),
      folderId: z.string().optional(),
      folderName: z.string().optional(),
      removed: z.boolean(),
      discarded: count,
      branch: z.enum(['deleted', 'kept', 'none']),
      branchName: z.string().optional(),
      code: z.string().optional(),
      error: z.string().optional(),
    }),
  ),
  removedCount: count,
  keptCount: count,
  branchesDeleted: count,
})
const file = z.strictObject({
  version: z.literal(1),
  receipts: z.array(
    z.strictObject({
      key: digest,
      hash: digest,
      at: count,
      batch: digest,
      result: answer.optional(),
    }),
  ),
})
const unknown = () => new AppError(503, 'agent-write-unknown', '未取得原回收结果，请重新核对工作树列表。')
const conflict = () => new AppError(409, 'request-conflict', '同一个请求标识不能用于不同修改。')

interface Request {
  deviceId: string
  projectId: string
  full: boolean
  input: { requestId: string; receiptOnly?: boolean }
  authorize: () => void
}

/**
 * A claim is durable before the first Git operation. Even after a crash a claim without a
 * result can only be inspected, never run again against a folder that might have a new owner.
 */
export class WorktreeCleanupReceipts {
  private readonly running = new Map<string, { hash: string; task: Promise<WorktreeBatchRemovalResult> }>()
  private constructor(
    private readonly journal: AgentJournal<z.infer<typeof file>>,
    private readonly now: () => number,
  ) {}

  static async open(dataDir: string, now: () => number) {
    const journal = await AgentJournal.open(
      dataDir,
      'worktree-cleanups.json',
      file,
      { version: 1, receipts: [] },
      { directory: 'projects', retryMs: 1000 },
    )
    return new WorktreeCleanupReceipts(journal, now)
  }

  close() {
    return this.journal.close()
  }

  async run<T>(request: Request, list: () => Promise<T[]>, execute: (entries: T[]) => Promise<WorktreeBatchRemovalResult>) {
    const { deviceId, projectId, full, authorize } = request
    const { requestId, receiptOnly, ...body } = request.input
    const key = sha256Hex(canonicalJson([deviceId, requestId]))
    const hash = sha256Hex(canonicalJson([projectId, full, body]))
    authorize()
    const existing = this.running.get(key)
    if (existing && existing.hash !== hash) throw conflict()
    const task = existing?.task ?? this.once(key, hash, !!receiptOnly, authorize, list, execute)
    if (!existing) this.running.set(key, { hash, task })
    try {
      const result = await task
      authorize()
      return result
    } finally {
      if (!existing) this.running.delete(key)
    }
  }

  private async once<T>(
    key: string,
    hash: string,
    receiptOnly: boolean,
    authorize: () => void,
    list: () => Promise<T[]>,
    execute: (entries: T[]) => Promise<WorktreeBatchRemovalResult>,
  ): Promise<WorktreeBatchRemovalResult> {
    await this.journal.recover()
    authorize()
    const prior = this.journal.read(state => state.receipts.find(row => row.key === key))
    if (prior) {
      if (prior.hash !== hash) throw conflict()
      if (!prior.result) throw unknown()
      return prior.result
    }
    if (receiptOnly) throw unknown()
    const entries = await list()
    // Retain a fingerprint of the initial snapshot, never the paths or private marker records.
    const batch = sha256Hex(canonicalJson(entries))
    const at = this.now()
    await this.journal.change(
      'claim:' + key,
      hash,
      state => {
        // Compact old answers to tombstones. Eviction must never make an old request executable.
        for (const row of state.receipts) if (row.at < at - WORK_RECEIPT_TTL_MS) delete row.result
        state.receipts.push({ key, hash, batch, at })
        return { value: null }
      },
      authorize,
    )
    try {
      const result = await execute(entries)
      // Publish the outcome even if this device disconnected. Recheck access before returning it.
      await this.journal.change('finish:' + key, hash, state => {
        const receipt = state.receipts.find(row => row.key === key)
        if (!receipt || receipt.hash !== hash) throw unknown()
        receipt.result = result
        return { value: null }
      })
      return result
    } catch {
      throw unknown()
    }
  }
}
