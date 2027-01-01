/** The commands Codex goes on running after the turn that began them ended by itself, as its own terminal shows them. */
import { z } from 'zod'

/** How long a command in the background keeps the process. */
const KEPT_MS = 7 * 24 * 60 * 60_000
const PAGES = 20

/** `thread/backgroundTerminals/list`: the commands Codex still runs, each with its item and, when it has one, its OS process. */
const page = z.object({
  data: z
    .array(
      z.object({
        itemId: z.string().max(512),
        processId: z.string().max(512),
        osPid: z.number().int().positive().nullish().catch(undefined),
      }),
    )
    .max(1000),
  nextCursor: z.string().max(1024).nullish().catch(undefined),
})
export type RunningCommand = z.infer<typeof page>['data'][number] & { thread: string }

/** The key of an item in any thread: Codex's item IDs are only unique within one. */
export const commandKey = (threadId: string | undefined, itemId: string): string => JSON.stringify([threadId ?? null, itemId])

export class LeftCommands {
  private readonly commands = new Map<string, RunningCommand & { leftAt: number }>()

  constructor(private readonly send: (method: string, params: unknown, timeoutMs: number) => Promise<unknown>) {}

  has(key: string): boolean {
    return this.commands.has(key)
  }

  /** Whether one of them still keeps the process. */
  get working(): boolean {
    const since = Date.now() - KEPT_MS
    return [...this.commands.values()].some(command => command.leftAt > since)
  }

  /** What Codex says it runs, by thread; without a thread it did not answer for within `ms`, or an older Codex does not know. */
  async list(threads: Iterable<string>, ms: number): Promise<Map<string, RunningCommand[]>> {
    const until = Date.now() + ms
    const listed = new Map<string, RunningCommand[]>()
    for (const thread of threads)
      try {
        const found: RunningCommand[] = []
        let cursor: string | null | undefined
        for (let read = 0; read < PAGES; read++) {
          const params = { threadId: thread, limit: 100, ...(cursor ? { cursor } : {}) }
          const answer = page.parse(await this.send('thread/backgroundTerminals/list', params, Math.max(1, until - Date.now())))
          found.push(...answer.data.map(command => ({ ...command, thread })))
          cursor = answer.nextCursor
          if (!cursor) break
        }
        listed.set(thread, found)
      } catch {
        /* Nobody knows what runs there. */
      }
    return listed
  }

  keep(key: string, command: RunningCommand): void {
    this.commands.set(key, { ...command, leftAt: Date.now() })
  }

  ended(key: string): void {
    this.commands.delete(key)
  }

  /** Lets go of those Codex no longer lists: it did not say how they went. */
  async recheck(ms: number): Promise<void> {
    const known = [...this.commands]
    const listed = await this.list(new Set(known.map(([, { thread }]) => thread)), ms)
    for (const [key, { thread, processId }] of known)
      if (listed.get(thread)?.some(command => command.processId === processId) === false) this.ended(key)
  }

  clear(): void {
    this.commands.clear()
  }
}
