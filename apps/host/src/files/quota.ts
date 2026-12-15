import { AppError } from '@latch-code/sdk'

const REMOTE_READ_BYTES = 200 * 1024 * 1024

/** Per-device parallelism and a remote byte budget, independent of the route request-rate bucket. */
export class FileReadQuota {
  private readonly entries = new Map<string, { active: number; bytes: number; since: number }>()
  constructor(private readonly now: () => number) {}

  begin(deviceId: string, local: boolean) {
    const time = this.now()
    for (const [id, entry] of this.entries) if (entry.active === 0 && time - entry.since >= 60_000) this.entries.delete(id)
    const entry = this.entries.get(deviceId) ?? { active: 0, bytes: 0, since: time }
    if (this.entries.size >= 4096 && !this.entries.has(deviceId)) throw new AppError(429, 'rate-limited', '文件读取繁忙，请稍后再试')
    if (entry.active >= 8) throw new AppError(429, 'rate-limited', '同时读取的文件过多，请稍后再试')
    entry.active++
    this.entries.set(deviceId, entry)
    let released = false
    const consumeOrWait = (bytes: number) => {
      const now = this.now()
      if (now - entry.since >= 60_000) {
        entry.since = now
        entry.bytes = 0
      }
      if (!local && entry.bytes + bytes > REMOTE_READ_BYTES) return entry.since + 60_000 - now
      entry.bytes += bytes
      return 0
    }
    return {
      consumeOrWait,
      consume: (bytes: number) => {
        if (consumeOrWait(bytes)) throw new AppError(429, 'rate-limited', '这台设备的文件读取量已达每分钟上限，请稍后再试')
      },
      release: () => {
        if (!released) {
          released = true
          entry.active--
        }
      },
    }
  }
}
