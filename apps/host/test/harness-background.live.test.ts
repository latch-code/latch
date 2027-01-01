import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { promisify } from 'node:util'
import { afterAll, beforeAll, expect, it } from 'vitest'
import type { AppSnapshot, BackgroundWork, TaskDetail } from '@latch-code/protocol'
import { liveHarnesses, startRealHarnessHost, systemNotes, type RealHarnessHost } from './helpers/real-harnesses.ts'
import { lastUserText, offeredTools, type UpstreamReply, type UpstreamRequest } from './helpers/recording-upstream.ts'

/**
 * A command a real Harness leaves running after its turn (the switches of the gateway live tests, a local recording
 * service for the model): the session lists it, stopping a later turn leaves it alone, and it can be stopped by itself.
 */

/** Odd lengths of sleep, so that the processes of this run are found by them. */
const seconds = () => 1000 + Math.floor(Math.random() * 9000)
const call: Record<string, (command: string, background: boolean) => NonNullable<UpstreamReply['tool']>> = {
  codex: (cmd, background) => ({ name: 'exec_command', input: { cmd, yield_time_ms: background ? 500 : 30_000 } }),
  claude: (command, background) => ({
    name: 'Bash',
    // Claude lists a command by what the model says of it.
    input: { command, description: command, ...(background ? { run_in_background: true } : {}) },
  }),
}
const harnesses = liveHarnesses.filter(id => id in call)

/** What a prompt makes the model run, once. */
const asks = new Map<string, NonNullable<UpstreamReply['tool']>>()
function plan({ wire, body }: UpstreamRequest): UpstreamReply {
  const text = lastUserText(wire, body)
  const [mark, tool] = [...asks].find(([asked]) => text.includes(asked)) ?? []
  // A request for a title or a summary offers no tools.
  if (!mark || !tool || !offeredTools(body).some(({ name }) => name === tool.name)) return { text: 'Done.' }
  asks.delete(mark)
  return { tool }
}

const running = async (command: string): Promise<boolean> =>
  promisify(execFile)('pgrep', ['-f', command]).then(
    () => true,
    () => false,
  )

let live: RealHarnessHost
beforeAll(async () => {
  if (harnesses.length) live = await startRealHarnessHost({ real: false, plan })
}, 120_000)
afterAll(async () => live?.close())

/** Allows what is asked until `done`, within a minute. */
async function until(sessionId: string, done: (detail: TaskDetail) => boolean | Promise<boolean>): Promise<TaskDetail> {
  for (const limit = Date.now() + 60_000; ;) {
    const current = await live.detail(sessionId)
    if (await done(current)) return current
    for (const { id } of current.approvals)
      await live.owner.json(`approvals/${id}`, { method: 'POST', body: { decision: 'allow', requestId: randomUUID() } })
    if (Date.now() > limit) throw new Error(`waited too long: ${JSON.stringify(current.background)} ${systemNotes(current)}`)
    await new Promise(resolve => setTimeout(resolve, 200))
  }
}
const atRest = ({ summary }: TaskDetail) => !['running', 'waiting-approval'].includes(summary.status)

if (harnesses.length === 0) it.skip('keeps what a real Harness left running in the background (no Harness switch set)', () => {})
else
  it.each(harnesses)(
    'lists a command %s left running, keeps it over a stopped turn and stops it by itself',
    async harness => {
      const left = `sleep ${seconds()}`
      const own = `sleep ${seconds()}`
      const marks = [`${harness.toUpperCase()}-ONE`, `${harness.toUpperCase()}-TWO`] as const
      asks.set(marks[0], call[harness]!(left, true))
      asks.set(marks[1], call[harness]!(own, false))
      const body = { harnessId: harness, prompt: marks[0], requestId: randomUUID(), ...live.model(harness) }
      const created = await live.owner.confirmed('tasks', { method: 'POST', body })
      expect(created.status, await created.clone().text()).toBe(201)
      const { sessionId } = (await created.json()) as { sessionId: string }

      const first = await until(sessionId, detail => atRest(detail) && !!detail.background?.length)
      expect(first.summary.status, systemNotes(first)).toBe('idle')
      expect(first.background).toEqual([
        expect.objectContaining<Partial<BackgroundWork>>({ kind: 'command', label: expect.stringContaining(left), stoppable: true }),
      ])
      expect(await running(left)).toBe(true)
      const { tasks } = await live.owner.json<AppSnapshot>('snapshot')
      expect(tasks.find(task => task.id === sessionId)?.background).toEqual({ tasks: 0, commands: 1 })

      await live.owner.json(`tasks/${sessionId}/prompt`, { method: 'POST', body: { prompt: marks[1], requestId: randomUUID() } })
      const { summary } = await until(sessionId, () => running(own))
      await live.owner.json(`tasks/${sessionId}/cancel`, { method: 'POST', body: { requestId: randomUUID(), runId: summary.runId } })
      const stopped = await until(sessionId, atRest)
      expect(stopped.summary.status, systemNotes(stopped)).toBe('cancelled')
      await expect.poll(() => running(own), { timeout: 10_000 }).toBe(false)
      expect(stopped.background?.map(({ id }) => id)).toEqual(first.background!.map(({ id }) => id))
      expect(await running(left)).toBe(true)

      await live.owner.json(`tasks/${sessionId}/stop-background`, { method: 'POST', body: { workId: stopped.background![0]!.id } })
      await until(sessionId, detail => !detail.background?.length)
      await expect.poll(() => running(left), { timeout: 10_000 }).toBe(false)
    },
    240_000,
  )
