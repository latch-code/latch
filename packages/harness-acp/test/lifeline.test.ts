import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { once } from 'node:events'
import { readFileSync } from 'node:fs'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { expect, it, onTestFinished, vi } from 'vitest'
import { FAKE_ACP_AGENT } from '@latch-code/testkit'
import type { ExitInfo } from '../src/wires/process.ts'

/** Set while a test wants the watcher's own start to fail. */
const broken = vi.hoisted(() => ({ lifeline: false }))
vi.mock('node:child_process', async original => {
  const actual = await original<typeof import('node:child_process')>()
  const failing = ((command: string, ...rest: unknown[]) =>
    // A shell that is not there fails as a start does that the system refuses: later, as an event.
    Reflect.apply(actual.spawn, undefined, [
      broken.lifeline && command === '/bin/sh' ? '/nonexistent/sh' : command,
      ...rest,
    ])) as typeof actual.spawn
  return { ...actual, spawn: failing }
})
const { AgentProcess } = await import('../src/wires/process.ts')

const TSX_LOADER = pathToFileURL(resolve('node_modules/tsx/dist/loader.mjs')).href
const HOST = fileURLToPath(new URL('./fixtures/lifeline-host.mjs', import.meta.url))
const posix = it.skipIf(process.platform === 'win32')

/** Whether the process still runs. One that has ended and that nobody has collected yet (a container's init may not) has ended. */
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
  } catch {
    return false
  }
  if (process.platform !== 'linux') return true
  try {
    return !/^\d+ \(.*\) Z /su.test(readFileSync(`/proc/${pid}/stat`, 'utf8'))
  } catch {
    return false
  }
}

/** A stand-in Host running the fake agent with these switches; whatever is left of either goes with the test. */
async function host(env: Record<string, string>) {
  const root = await mkdtemp(join(tmpdir(), 'latch-lifeline-'))
  const logFile = join(root, 'agent.log')
  const child: ChildProcessWithoutNullStreams = spawn(process.execPath, ['--import', TSX_LOADER, HOST, process.execPath, FAKE_ACP_AGENT], {
    env: { PATH: process.env.PATH, FAKE_ACP_LOG: logFile, ...env },
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  let stderr = ''
  child.stderr.on('data', chunk => {
    stderr += String(chunk)
  })
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
  const said = async (): Promise<Record<string, unknown>> => {
    const { value, done } = await lines.next()
    if (done) throw new Error(`The stand-in Host ended without an answer: ${stderr}`)
    return JSON.parse(value) as Record<string, unknown>
  }
  const agent = (await said()).agent as number
  const events = async () =>
    (await readFile(logFile, 'utf8').catch(() => ''))
      .split('\n')
      .filter(Boolean)
      .map(line => JSON.parse(line) as { event: string; grandchild?: number })
  onTestFinished(async () => {
    const helper = (await events()).find(entry => entry.event === 'grandchild')?.grandchild
    for (const pid of [child.pid!, agent, ...(helper ? [helper] : [])]) {
      try {
        process.kill(pid, 'SIGKILL')
      } catch {
        /* Already gone. */
      }
    }
    await rm(root, { recursive: true, force: true })
  })
  // The agent is up once it has logged its start, with its handlers in place.
  await vi.waitFor(async () => expect((await events()).some(entry => entry.event === 'start')).toBe(true), { timeout: 5_000, interval: 10 })
  return {
    child,
    agent,
    events,
    /** Ends the agent as a Host does, and how it ended. */
    async stop(reason: 'stop' | 'kill', graceMs: number): Promise<ExitInfo> {
      child.stdin.write(`${reason} ${graceMs}\n`)
      return (await said()).exit as ExitInfo
    },
    /** As a Host that is killed outright: nothing of it runs again. */
    async killed(): Promise<void> {
      child.kill('SIGKILL')
      await once(child, 'exit')
    },
  }
}

posix('ends an agent that ignores the end of its stdin, with the helper in its group, once its Host is killed', async () => {
  const fixture = await host({ FAKE_ACP_IGNORE_EOF: '1', FAKE_ACP_GRANDCHILD: '1' })
  const helper = (await fixture.events()).find(entry => entry.event === 'grandchild')!.grandchild!
  expect(alive(fixture.agent) && alive(helper)).toBe(true)
  await fixture.killed()
  await vi.waitFor(() => expect(alive(fixture.agent) || alive(helper)).toBe(false), { timeout: 3_000, interval: 20 })
  // A signal ended it: this agent never exits by itself once its stdin has ended.
  expect((await fixture.events()).map(entry => entry.event)).not.toContain('exit')
})

posix('kills an agent that ignores SIGTERM as well, after the grace', { timeout: 15_000 }, async () => {
  const fixture = await host({ FAKE_ACP_IGNORE_EOF: '1', FAKE_ACP_IGNORE_TERM: '1' })
  await fixture.killed()
  // SIGTERM first: the agent says it got one and stays.
  await vi.waitFor(async () => expect((await fixture.events()).map(entry => entry.event)).toContain('sigterm-ignored'), {
    timeout: 3_000,
    interval: 20,
  })
  expect(alive(fixture.agent)).toBe(true)
  await vi.waitFor(() => expect(alive(fixture.agent)).toBe(false), { timeout: 6_000, interval: 20 })
  expect((await fixture.events()).filter(entry => entry.event === 'sigterm-ignored')).toHaveLength(1)
})

posix('leaves every stop of a living Host as it was: its signals, its waits and its exit reason', { timeout: 15_000 }, async () => {
  // An agent that ends with its stdin: no signal at all.
  const polite = await host({})
  expect(await polite.stop('stop', 2_000)).toMatchObject({ reason: 'stop', code: 0, signal: null })
  expect((await polite.events()).map(entry => entry.event)).toContain('exit')

  // One that ignores both: the Host's own SIGTERM, once, then its SIGKILL after both waits.
  const stubborn = await host({ FAKE_ACP_IGNORE_EOF: '1', FAKE_ACP_IGNORE_TERM: '1' })
  const began = performance.now()
  expect(await stubborn.stop('stop', 300)).toMatchObject({ reason: 'stop', code: null, signal: 'SIGKILL' })
  expect(performance.now() - began).toBeGreaterThanOrEqual(600)
  expect((await stubborn.events()).filter(entry => entry.event === 'sigterm-ignored')).toHaveLength(1)

  const forced = await host({ FAKE_ACP_IGNORE_EOF: '1' })
  expect(await forced.stop('kill', 300)).toMatchObject({ reason: 'kill', code: null, signal: 'SIGTERM' })

  // A Host that goes after its agents ended leaves nothing for a watcher to do: the pid it watched may be anyone's by
  // then, and a process that takes the place of the agent's group is not signalled.
  for (const fixture of [polite, stubborn, forced]) {
    fixture.child.stdin.end()
    await once(fixture.child, 'exit')
  }
})

posix('starts the agent without a watcher when the watcher cannot start, and says so once', async () => {
  broken.lifeline = true
  onTestFinished(() => {
    broken.lifeline = false
  })
  const logged: string[] = []
  const start = () => {
    const records: unknown[] = []
    const agent = AgentProcess.spawn(
      {
        command: process.execPath,
        args: ['-e', `console.log(JSON.stringify({ up: true })); process.stdin.resume()`],
        cwd: process.cwd(),
        env: {},
        maxLineBytes: 1024,
        redact: text => text.replaceAll('/nonexistent/sh', '[redacted]'),
        log: text => void logged.push(text),
      },
      { record: row => void records.push(row), closed() {} },
    )
    onTestFinished(async () => void (await agent.stop('kill', 0)))
    return { agent, records }
  }
  const first = start()
  const second = start()
  for (const { records } of [first, second]) await vi.waitFor(() => expect(records).toEqual([{ up: true }]), { timeout: 5_000 })
  expect(logged).toHaveLength(1)
  expect(logged[0]).toContain('看护进程')
  // What the system said goes through the definition's redaction like everything else in that log.
  expect(logged[0]).toContain('[redacted]')
  expect(logged[0]).not.toContain('/nonexistent/sh')
  expect(await first.agent.stop('stop', 2_000)).toMatchObject({ reason: 'stop', code: 0 })
})
