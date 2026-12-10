import { mkdir, readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { z } from 'zod'
import { QUOTA_RESET_OUTCOMES } from '@latch-code/protocol'
import { AppError } from '@latch-code/sdk'
import { sha256Hex, writeFileAtomic } from '@latch-code/core/node-kit'

const QUOTA_RESETS_FILE = join('harnesses', 'quota-resets.json')
const MAX_RECEIPTS = 512
const isoTime = z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u)

const receiptSchema = z.strictObject({
  requestId: z.string().uuid(),
  deviceId: z.string().min(1).max(64),
  harnessId: z.string().min(1).max(128),
  idempotencyKey: z.string().uuid(),
  state: z.enum(['pending', 'done']),
  outcome: z.enum(QUOTA_RESET_OUTCOMES).optional(),
  at: isoTime,
})

export type QuotaResetRecord = z.infer<typeof receiptSchema>

const fileSchema = z.strictObject({
  version: z.literal(1),
  receipts: z.array(receiptSchema).max(MAX_RECEIPTS),
})

/** Deterministic RFC-4122-shaped UUID scoped to `(deviceId, harnessId, requestId)` for idempotent reset passes. */
export function quotaResetIdempotencyKey(deviceId: string, harnessId: string, requestId: string): string {
  const digest = sha256Hex(`${deviceId}:${harnessId}:${requestId}`)
  const variant = ((Number.parseInt(digest[16]!, 16) & 0x3) | 0x8).toString(16)
  return `${digest.slice(0, 8)}-${digest.slice(8, 12)}-4${digest.slice(13, 16)}-${variant}${digest.slice(17, 20)}-${digest.slice(20, 32)}`
}

/** Persisted idempotency receipts for Harness quota reset pass redemptions, written atomically. */
export class QuotaResetReceipts {
  private queue: Promise<void> = Promise.resolve()

  private constructor(
    private readonly path: string,
    private receipts: Map<string, QuotaResetRecord>,
  ) {}

  static async open(dataDir: string): Promise<QuotaResetReceipts> {
    const path = join(dataDir, QUOTA_RESETS_FILE)
    const text = await readFile(path, 'utf8').catch((error: unknown) => {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return undefined
      throw error
    })
    const receipts = new Map<string, QuotaResetRecord>()
    if (text !== undefined) {
      let parsed: z.infer<typeof fileSchema>
      try {
        parsed = fileSchema.parse(JSON.parse(text))
      } catch {
        throw new AppError(500, 'config-corrupt', `额度重置记录文件 ${path} 无法读取，原文件已保留；请修复或移走后重启`)
      }
      for (const receipt of parsed.receipts) receipts.set(receipt.requestId, receipt)
    }
    return new QuotaResetReceipts(path, receipts)
  }

  get(requestId: string): QuotaResetRecord | undefined {
    const receipt = this.receipts.get(requestId)
    return receipt && structuredClone(receipt)
  }

  put(receipt: QuotaResetRecord): Promise<void> {
    return this.change(next => {
      next.delete(receipt.requestId)
      next.set(receipt.requestId, receiptSchema.parse(receipt))
      for (const [key, value] of next) {
        if (next.size <= MAX_RECEIPTS) break
        if (value.state === 'done') next.delete(key)
      }
      if (next.size > MAX_RECEIPTS) throw new AppError(409, 'quota-reset-limit', '未完成的额度重置请求过多，请稍后再试。')
    })
  }

  delete(requestId: string): Promise<void> {
    return this.change(next => {
      next.delete(requestId)
    })
  }

  flush(): Promise<void> {
    return this.queue
  }

  private change(edit: (next: Map<string, QuotaResetRecord>) => void): Promise<void> {
    const run = this.queue.then(async () => {
      const next = new Map(this.receipts)
      edit(next)
      await mkdir(dirname(this.path), { recursive: true, mode: 0o700 })
      await writeFileAtomic(this.path, JSON.stringify({ version: 1, receipts: [...next.values()] }) + '\n', {
        prefix: 'quota-resets.json.',
      })
      this.receipts = next
    })
    this.queue = run.then(
      () => {},
      () => {},
    )
    return run
  }
}
