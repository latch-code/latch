/**
 * The goal of a Claude session (`/goal`), from the session's own transcript. Claude Code (2.1.358) says over the SDK that a
 * goal was not met yet, never that it was met, given up or cleared; its transcript records each of those.
 */
import { open, readdir, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'

export interface ClaudeGoal {
  objective: string
  /** `open`: Claude goes on with it in the next turn. `failed`: Claude judged that it cannot be met and gave it up. */
  state: 'open' | 'met' | 'failed'
  reason?: string
}

const optional = z.string().optional().catch(undefined)
const flag = z.boolean().optional().catch(undefined)
const entry = z.object({
  type: z.literal('attachment'),
  isSidechain: flag,
  attachment: z.object({
    type: z.literal('goal_status'),
    condition: z.string().trim().min(1),
    met: z.boolean(),
    failed: flag,
    /** Written by the command that set or cleared the goal, not by a check. */
    sentinel: flag,
    reason: optional,
  }),
})

const MARK = Buffer.from('"goal_status"')
const NEWLINE = 10
const CHUNK_BYTES = 1024 * 1024
/** Of a long transcript only the end is read: a goal nobody touched for longer is not shown. */
const MAX_READ_BYTES = 32 * 1024 * 1024
const MAX_LINE_BYTES = 256 * 1024
const NOTHING = Buffer.alloc(0)

export class GoalRecord {
  private file?: string
  /** Everything before it was read, up to a whole line. */
  private offset = 0
  private goal: ClaudeGoal | null = null
  private reading: Promise<unknown> = Promise.resolve()

  constructor(
    /** Claude's configuration folder. */
    private readonly store: string,
    /** A UUID: it names the file. */
    private readonly sessionId: string,
  ) {}

  /** The goal as recorded last; null for none, undefined without a transcript. */
  read(): Promise<ClaudeGoal | null | undefined> {
    const next = this.reading.then(() => this.readOn())
    this.reading = next.catch(() => {})
    return next
  }

  /** Changes with everything written to the transcript; undefined without one. */
  async stamp(): Promise<string | undefined> {
    this.file ??= await this.find()
    if (!this.file) return undefined
    const { size, mtimeMs } = await stat(this.file)
    return `${size}:${mtimeMs}`
  }

  private async readOn(): Promise<ClaudeGoal | null | undefined> {
    this.file ??= await this.find()
    if (!this.file) return undefined
    const file = await open(this.file, 'r')
    try {
      const { size } = await file.stat()
      if (size < this.offset) this.offset = 0
      let position = Math.max(this.offset, size - MAX_READ_BYTES)
      let skipping = position > this.offset
      let line = NOTHING
      const chunk = Buffer.allocUnsafe(Math.min(CHUNK_BYTES, Math.max(size - position, 1)))
      while (position < size) {
        const { bytesRead } = await file.read(chunk, 0, Math.min(chunk.length, size - position), position)
        if (!bytesRead) break
        const read = chunk.subarray(0, bytesRead)
        let from = 0
        for (let end = read.indexOf(NEWLINE); end >= 0; end = read.indexOf(NEWLINE, from)) {
          if (!skipping) this.take(line.length ? Buffer.concat([line, read.subarray(from, end)]) : read.subarray(from, end))
          skipping = false
          line = NOTHING
          from = end + 1
          this.offset = position + from
        }
        if (skipping || line.length + bytesRead - from > MAX_LINE_BYTES) {
          skipping = true
          line = NOTHING
        } else line = Buffer.concat([line, read.subarray(from)])
        position += bytesRead
      }
    } finally {
      await file.close()
    }
    return this.goal
  }

  private take(line: Buffer): void {
    if (line.length > MAX_LINE_BYTES || !line.includes(MARK)) return
    let read: z.infer<typeof entry>
    try {
      read = entry.parse(JSON.parse(line.toString('utf8')))
    } catch {
      return
    }
    if (read.isSidechain) return
    const { condition, met, failed, sentinel, reason } = read.attachment
    if (met && sentinel) this.goal = null
    else this.goal = { objective: condition, state: met ? 'met' : failed ? 'failed' : 'open', ...(reason ? { reason } : {}) }
  }

  /** Claude files a session under a name it makes from the folder it started in; the session's own ID finds it there. */
  private async find(): Promise<string | undefined> {
    const root = join(this.store, 'projects')
    const folders = await readdir(root).catch(() => [])
    const found = await Promise.all(
      folders.map(async folder => {
        const path = join(root, folder, `${this.sessionId}.jsonl`)
        const info = await stat(path).catch(() => undefined)
        return info?.isFile() ? { path, at: info.mtimeMs } : undefined
      }),
    )
    return found.reduce((newest, item) => (item && (!newest || item.at > newest.at) ? item : newest), undefined)?.path
  }
}
