import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import { writeFileAtomic } from '@latch-code/core/node-kit'
import { readPushFile } from './apple-push.ts'
import type { InterruptedNoticeLog } from './notifications.ts'

const MAX_ENTRIES = 256
const fileSchema = z.strictObject({
  version: z.literal(1),
  told: z.array(z.string().min(1).max(320)).max(MAX_ENTRIES),
})

/**
 * identity/interrupted-notices.json (0600): the notification IDs of runs a restart interrupted that the Host has already
 * told about, newest last. An unreadable file starts empty: at worst one restart's interruptions are told again.
 */
export class InterruptedNotices implements InterruptedNoticeLog {
  private tail: Promise<void> = Promise.resolve()
  private constructor(
    private readonly path: string,
    private told: string[],
  ) {}
  static async open(dataDir: string): Promise<InterruptedNotices> {
    const folder = join(dataDir, 'identity')
    await mkdir(folder, { recursive: true, mode: 0o700 })
    const path = join(folder, 'interrupted-notices.json')
    let told: string[] = []
    try {
      const raw = await readPushFile(path)
      if (raw) told = fileSchema.parse(JSON.parse(raw.toString('utf8'))).told
    } catch {
      told = []
    }
    return new InterruptedNotices(path, told)
  }
  has(eventId: string): boolean {
    return this.told.includes(eventId)
  }
  add(eventId: string): void {
    if (this.has(eventId)) return
    this.told = [...this.told, eventId].slice(-MAX_ENTRIES)
    const content = `${JSON.stringify({ version: 1, told: this.told })}\n`
    this.tail = this.tail.then(() => writeFileAtomic(this.path, content)).catch(() => {})
  }
  /** Resolves once every recorded ID is written. */
  settled(): Promise<void> {
    return this.tail
  }
}
