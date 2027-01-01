import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { once } from 'node:events'
import { readFileSync } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { expect, it, onTestFinished, vi } from 'vitest'
import { FAKE_ACP_AGENT } from '@latch-code/testkit'
import type { ExitInfo } from '../src/wires/process.ts'

/** Set while a test wants the watcher's own start to fail: its shell is not there, or the system has no descriptors left. */
const broken = vi.hoisted(() => ({ lifeline: false as false | 'missing' | 'descriptors' }))
vi.mock('node:child_process', async original => {
  const actual = await original<typeof import('node:child_process')>()
  const { EventEmitter } = await import('node:events')
  const failing = ((command: string, ...rest: unknown[]) => {
    if (broken.lifeline === 'descriptors' && command === '/bin/sh') {
      // What Node hands back when the start ran out of descriptors: a child without pid or pipes, and the cause later.
      const child = Object.assign(new EventEmitter(), { pid: undefined, stdin: undefined, stdout: undefined, stderr: undefined })
      process.nextTick(() =>
        child.emit('error', Object.assign(new Error('spawn /bin/sh EMFILE'), { code: 'EMFILE', syscall: 'spawn /bin/sh' })),
      )
      return child
    }
    // A shell that is not there fails as a start does that the system refuses: later, as an event.
    return Reflect.apply(actual.spawn, undefined, [
      broken.lifeline === 'missing' && command === '/bin/sh' ? '/nonexistent/sh' : command,
      ...rest,
    ])
  }) as typeof actual.spawn
  return { ...actual, spawn: failing }
})
const { LIFELINE_SCRIPT } = await import('../src/wires/process.ts')

const TSX_LOADER = pathToFileURL(resolve('node_modules/tsx/dist/loader.mjs')).href
const HOST = fileURLToPath(new URL('./fixtures/lifeline-host.mjs', import.meta.url))
const posix = it.skipIf(process.platform === 'win32')
/** How long a test waits for another process to do its part: long enough for a machine that is busy with other tests. */
const PATIENCE = { timeout: 20_000, interval: 20 }
/** Every test here starts programs and waits on them, so none is given the suite's ordinary limit. */
const LIMIT = { timeout: 60_000 }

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
  /** The first entry of that kind in the agent's log, waited for: the agent writes it a moment after what leads to it. */
  const logged = async (event: string) => {
    let found: { event: string; grandchild?: number } | undefined
    await vi.waitFor(async () => {
      found = (await events()).find(entry => entry.event === event)
      expect(found, `the agent never logged ${event}: ${stderr}`).toBeDefined()
    }, PATIENCE)
    return found!
  }
  // The agent is up once it has logged its start, with its handlers in place.
  await logged('start')
  return {
    child,
    agent,
    events,
    logged,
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

posix('ends an agent that ignores the end of its stdin, with the helper in its group, once its Host is killed', LIMIT, async () => {
  const fixture = await host({ FAKE_ACP_IGNORE_EOF: '1', FAKE_ACP_GRANDCHILD: '1' })
  // The helper is started after the agent says it is up, so its pid is waited for, not read once.
  const helper = (await fixture.logged('grandchild')).grandchild!
  expect(alive(fixture.agent) && alive(helper)).toBe(true)
  await fixture.killed()
  await vi.waitFor(() => expect(alive(fixture.agent) || alive(helper)).toBe(false), PATIENCE)
  // A signal ended it: this agent never exits by itself once its stdin has ended.
  expect((await fixture.events()).map(entry => entry.event)).not.toContain('exit')
})

posix('ends what an agent left in a group of its own once its Host is killed, and nothing of anyone else', LIMIT, async () => {
  const fixture = await host({ FAKE_ACP_GRANDCHILD: 'detached', FAKE_ACP_IGNORE_EOF: '1' })
  const other = await host({ FAKE_ACP_GRANDCHILD: 'detached', FAKE_ACP_IGNORE_EOF: '1' })
  const command = (await fixture.logged('grandchild')).grandchild!
  const kept = (await other.logged('grandchild')).grandchild!
  await fixture.killed()
  await vi.waitFor(() => expect(alive(fixture.agent) || alive(command)).toBe(false), PATIENCE)
  expect(alive(other.agent) && alive(kept)).toBe(true)
})

posix('kills an agent that ignores SIGTERM as well, after the grace', LIMIT, async () => {
  const fixture = await host({ FAKE_ACP_IGNORE_EOF: '1', FAKE_ACP_IGNORE_TERM: '1' })
  await fixture.killed()
  // SIGTERM first: the agent says it got one, which only an agent that outlived it can say. Whether it is still there
  // a moment later is not asked: on a busy machine the grace may be over by the time this test looks.
  await fixture.logged('sigterm-ignored')
  await vi.waitFor(() => expect(alive(fixture.agent)).toBe(false), PATIENCE)
  // One SIGTERM, then the signal it cannot ignore: it never exited by itself.
  const events = (await fixture.events()).map(entry => entry.event)
  expect(events.filter(event => event === 'sigterm-ignored')).toHaveLength(1)
  expect(events).not.toContain('exit')
})

posix('leaves every stop of a living Host as it was: its signals, its waits and its exit reason', LIMIT, async () => {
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

posix('sends SIGTERM and stops there where it has no `sleep` to count the grace with', LIMIT, async () => {
  const root = await mkdtemp(join(tmpdir(), 'latch-lifeline-'))
  // A group of its own whose leader ignores SIGTERM, as the watcher's argument names one.
  const stubborn = spawn(
    process.execPath,
    ['-e', `process.on('SIGTERM', () => console.log('term')); console.log('up'); setInterval(() => {}, 1000)`],
    { stdio: ['ignore', 'pipe', 'ignore'], detached: true },
  )
  onTestFinished(async () => {
    try {
      process.kill(-stubborn.pid!, 'SIGKILL')
    } catch {
      /* Already gone. */
    }
    await rm(root, { recursive: true, force: true })
  })
  const lines = createInterface({ input: stubborn.stdout })[Symbol.asyncIterator]()
  expect((await lines.next()).value).toBe('up')
  // The watcher's own script, with a PATH in which nothing is found.
  const watcher = spawn('/bin/sh', ['-c', LIFELINE_SCRIPT, 'latch-agent-lifeline', String(stubborn.pid)], {
    cwd: '/',
    env: { PATH: root },
    stdio: ['pipe', 'ignore', 'ignore'],
  })
  // The Host is gone: the pipe ends with nothing said on it.
  watcher.stdin.end()
  // It ends by itself, which a loop that cannot wait and goes on would not within this test's limit.
  const [code] = (await once(watcher, 'exit')) as [number | null]
  expect(code).toBe(0)
  expect((await lines.next()).value).toBe('term')
  // The watcher has gone and can signal nothing more: the group is as SIGTERM left it, with no SIGKILL for a grace
  // that was never counted. A watcher that spent the grace in an instant would have killed it before it went.
  expect(alive(stubborn.pid!)).toBe(true)
})

posix('leaves a process that is no longer the one it saw below the agent', LIMIT, async () => {
  const root = await mkdtemp(join(tmpdir(), 'latch-lifeline-'))
  const started = ['-e', 'console.log("up"); setInterval(() => {}, 1000)']
  const [agent, command] = [1, 2].map(() => spawn(process.execPath, started, { stdio: ['ignore', 'pipe', 'ignore'], detached: true }))
  onTestFinished(async () => {
    for (const child of [agent, command]) child!.kill('SIGKILL')
    await rm(root, { recursive: true, force: true })
  })
  await Promise.all([agent, command].map(child => once(child!.stdout, 'data')))
  // Its PID was given to another process while the agent had its grace: `ps` says another start.
  const listing = `${agent!.pid} 1 ${agent!.pid} Fri Jan  1 10:00:00 2027\n${command!.pid} ${agent!.pid} ${command!.pid} Fri Jan  1 10:00:00 2027`
  const asked = join(root, 'asked')
  await writeFile(
    join(root, 'ps'),
    `#!/bin/sh\ncase "$*" in\n-A*) echo '${listing}' ;;\n*) echo "$*" >> '${asked}'; echo '${command!.pid} Fri Jan  1 10:00:02 2027' ;;\nesac\n`,
    { mode: 0o755 },
  )
  const watcher = spawn('/bin/sh', ['-c', LIFELINE_SCRIPT, 'latch-agent-lifeline', String(agent!.pid)], {
    cwd: '/',
    env: { PATH: `${root}:/usr/bin:/bin` },
    stdio: ['pipe', 'ignore', 'ignore'],
  })
  watcher.stdin.end()
  await once(watcher, 'exit')
  expect(await readFile(asked, 'utf8')).toContain(`-p ${command!.pid}`)
  expect([alive(agent!.pid!), alive(command!.pid!)]).toEqual([false, true])
})

/** Starts two agents while the watcher cannot start, and what the Host's log got. */
async function withoutWatcher(how: 'missing' | 'descriptors') {
  broken.lifeline = how
  onTestFinished(() => {
    broken.lifeline = false
  })
  // A fresh copy of the module: it logs a watcher's failure once for the whole process.
  vi.resetModules()
  const { AgentProcess } = await import('../src/wires/process.ts')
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
  for (const { records } of [first, second]) await vi.waitFor(() => expect(records).toEqual([{ up: true }]), PATIENCE)
  return { logged, first }
}

posix('starts the agent without a watcher when the watcher cannot start, and says so once', LIMIT, async () => {
  const { logged, first } = await withoutWatcher('missing')
  expect(logged).toHaveLength(1)
  expect(logged[0]).toContain('看护进程')
  // What the system said goes through the definition's redaction like everything else in that log.
  expect(logged[0]).toContain('[redacted]')
  expect(logged[0]).not.toContain('/nonexistent/sh')
  expect(await first.agent.stop('stop', 2_000)).toMatchObject({ reason: 'stop', code: 0 })
})

posix('says what the system said when the watcher’s start left it without a pipe, not what Latch tripped over', LIMIT, async () => {
  const { logged, first } = await withoutWatcher('descriptors')
  expect(logged).toHaveLength(1)
  expect(logged[0]).toContain('看护进程')
  expect(logged[0]).toContain('EMFILE')
  expect(await first.agent.stop('stop', 2_000)).toMatchObject({ reason: 'stop', code: 0 })
})
