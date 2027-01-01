/** The commands Codex goes on running after the turn that began them ended by itself, as its own terminal shows them. */
import { z } from 'zod'
import type { ReportedWork } from '../protocol.ts'

/** How long a command in the background keeps the process. */
const KEPT_MS = 7 * 24 * 60 * 60_000
const PAGES = 20

/** `thread/backgroundTerminals/list`: the commands Codex still runs, each with its item and, when it has one, its OS process. */
const page = z.object({
  data: z
    .array(
      z.object({
        itemId: z.string().max(512),
        processId: z.string().max(200),
        command: z.string().catch(''),
        osPid: z.number().int().positive().nullish().catch(undefined),
      }),
    )
    .max(1000),
  nextCursor: z.string().max(1024).nullish().catch(undefined),
})
const terminated = z.object({ terminated: z.literal(true) })
export type RunningCommand = z.infer<typeof page>['data'][number] & { thread: string }

const workId = ({ thread, processId }: RunningCommand): string => `${thread}/${processId}`

/** The key of an item in any thread: Codex's item IDs are only unique within one. */
export const commandKey = (threadId: string | undefined, itemId: string): string => JSON.stringify([threadId ?? null, itemId])

export class LeftCommands {
  private readonly commands = new Map<string, RunningCommand & { leftAt: number }>()

  constructor(
    private readonly send: (method: string, params: unknown, timeoutMs: number) => Promise<unknown>,
    private readonly report: (work: ReportedWork[]) => void,
  ) {}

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

  keep(left: ReadonlyArray<readonly [string, RunningCommand]>): void {
    for (const [key, command] of left) this.commands.set(key, { ...command, leftAt: Date.now() })
    if (left.length) this.changed()
  }

  ended(key: string): void {
    if (this.commands.delete(key)) this.changed()
  }

  /** Has Codex end one, by the ID it was reported under. Its item says when it did; rejects while Codex still runs it. */
  async terminate(id: string, ms: number): Promise<void> {
    const found = [...this.commands].find(([, command]) => workId(command) === id)
    if (!found) throw new Error('no such command')
    const [key, { thread, processId }] = found
    const answer = await this.send('thread/backgroundTerminals/terminate', { threadId: thread, processId }, ms)
    if (terminated.safeParse(answer).success) return
    // Codex had it no longer, or would not.
    await this.recheck(ms)
    if (this.commands.has(key)) throw new Error('Codex did not end it')
  }

  private changed(): void {
    this.report(
      [...this.commands.values()].map(command => ({
        id: workId(command),
        kind: 'command',
        label: command.command,
        toolCallId: command.itemId,
        stoppable: true,
      })),
    )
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
