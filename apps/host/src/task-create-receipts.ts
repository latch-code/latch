import { constants } from 'node:fs'
import { mkdir, open } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { z } from 'zod'
import { sha256Hex, writeFileAtomic } from '@latch-code/core/node-kit'

const INDEX = 'task-create-receipts.json'
const LIMIT = 4096
const CHECKPOINT_INTERVAL = 256

const row = z.strictObject({
  key: z.string().min(1).max(200),
  sessionId: z.string().min(1).max(256),
  payloadHash: z.string().regex(/^[0-9a-f]{64}$/u),
})

const checkpoint = z.strictObject({
  version: z.literal(1),
  receipts: z.array(row).max(LIMIT),
})

export type TaskCreateReceipt = Omit<z.infer<typeof row>, 'key'>

async function readIndex(path: string, maxBytes: number): Promise<string | undefined> {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch((error: unknown) => {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return undefined
    throw error
  })
  if (!file) return undefined
  try {
    const info = await file.stat()
    if (!info.isFile() || info.size > maxBytes) throw new Error('Invalid task receipt file')
    return await file.readFile('utf8')
  } finally {
    await file.close()
  }
}

/** A bounded, device-scoped lookup. The version-1 checkpoint remains readable by older Hosts. */
export class TaskCreateReceipts {
  private readonly receipts = new Map<string, TaskCreateReceipt>()
  private readonly changes = new Map<string, TaskCreateReceipt>()
  private scheduled?: Promise<void> | undefined
  private writing?: Promise<void> | undefined
  private journalRows = 0
  private journalBytes = 0

  private constructor(
    private readonly path: string,
    private readonly limit: number,
    private readonly log?: (line: string) => void,
  ) {}

  static async open(dataDir: string, options: { limit?: number; log?: (line: string) => void } = {}): Promise<TaskCreateReceipts> {
    const limit = Math.max(1, Math.min(options.limit ?? LIMIT, LIMIT))
    const store = new TaskCreateReceipts(join(dataDir, INDEX), limit, options.log)
    await store.restore()
    return store
  }

  private get journal() {
    return this.path + '.log'
  }

  private async restore() {
    try {
      const text = await readIndex(this.path, 12 * 1024 * 1024)
      if (!text) return
      for (const item of checkpoint.parse(JSON.parse(text)).receipts.slice(-this.limit)) this.remember(item)
      const journal = await readIndex(this.journal, 1024 * 1024)
      if (!journal) return
      const lines = journal.split('\n')
      // A crash between the two atomic replacements can leave the previous checkpoint's journal.
      if (lines.shift() !== sha256Hex(text)) return
      const tail = lines.pop()
      for (const line of lines) this.remember(row.parse(JSON.parse(line)))
      // Preserve the valid prefix of a torn append. The next write replaces the damaged file.
      if (tail !== '') return
      this.journalRows = lines.length
      this.journalBytes = Buffer.byteLength(journal)
    } catch {
      this.log?.('任务请求索引未完整读取，已保留可核对的回执。')
    }
  }

  private remember({ key, sessionId, payloadHash }: z.infer<typeof row>) {
    this.receipts.delete(key)
    this.receipts.set(key, { sessionId, payloadHash })
    if (this.receipts.size > this.limit) {
      const oldest = this.receipts.keys().next().value!
      this.receipts.delete(oldest)
      this.changes.delete(oldest)
    }
  }

  get(key: string): TaskCreateReceipt | undefined {
    return this.receipts.get(key)
  }

  put(key: string, sessionId: string, payloadHash: string): Promise<void> {
    const prior = this.receipts.get(key)
    if (prior?.sessionId === sessionId && prior.payloadHash === payloadHash && this.journalBytes) {
      return this.flush()
    }
    this.remember({ key, sessionId, payloadHash })
    this.changes.delete(key)
    this.changes.set(key, { sessionId, payloadHash })
    return this.scheduleWrite()
  }

  private scheduleWrite(): Promise<void> {
    if (!this.scheduled) {
      // Coalesce a burst, including writes arriving while the previous batch syncs.
      const previous = this.writing
      this.scheduled = Promise.resolve().then(async () => {
        if (previous) await previous
        this.scheduled = undefined
        this.writing = this.persist()
        await this.writing
        this.writing = undefined
      })
    }
    return this.scheduled
  }

  private async persist() {
    const changes = [...this.changes]
    this.changes.clear()
    try {
      if (!this.journalBytes || this.journalRows + changes.length >= CHECKPOINT_INTERVAL) {
        const receipts = Array.from(this.receipts, ([key, value]) => ({ key, ...value }))
        const text = JSON.stringify({ version: 1, receipts }) + '\n'
        const header = sha256Hex(text) + '\n'
        await mkdir(dirname(this.path), { recursive: true, mode: 0o700 })
        await writeFileAtomic(this.path, text, { prefix: INDEX + '.' })
        await writeFileAtomic(this.journal, header)
        this.journalRows = 0
        this.journalBytes = Buffer.byteLength(header)
        return
      }
      const lines = changes.map(([key, value]) => JSON.stringify({ key, ...value }) + '\n').join('')
      const file = await open(this.journal, constants.O_WRONLY | constants.O_APPEND | constants.O_NOFOLLOW | constants.O_NONBLOCK)
      try {
        const info = await file.stat()
        if (!info.isFile() || info.size !== this.journalBytes || info.nlink !== 1 || (info.mode & 0o077) !== 0)
          throw new Error('Task receipt journal changed')
        await file.writeFile(lines)
        await file.sync()
        this.journalRows += changes.length
        this.journalBytes += Buffer.byteLength(lines)
      } finally {
        await file.close()
      }
    } catch {
      // The underlying session has already been accepted. Retry a full checkpoint on the next write.
      this.journalBytes = 0
      this.log?.('无法写入任务请求索引，当前 Host 仍保留这次请求的回执。')
    }
  }

  async flush(): Promise<void> {
    while (this.scheduled || this.writing) await (this.scheduled ?? this.writing)
  }

  async close(): Promise<void> {
    await this.flush()
    if (!this.receipts.size || (this.journalBytes && !this.journalRows)) return
    // A planned rollback to a previous CLI must still see every accepted start in its version-1 file.
    this.journalBytes = 0
    await this.scheduleWrite()
  }
}
