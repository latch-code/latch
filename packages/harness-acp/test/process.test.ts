import { spawn } from 'node:child_process'
import { afterEach, expect, it, onTestFinished, vi } from 'vitest'
import { AgentProcess, groupAlive, groupsSince, killProcess, setProcessLister, setWriteQueueLimit } from '../src/wires/process.ts'

afterEach(() => {
  setProcessLister(undefined)
  setWriteQueueLimit(undefined)
  vi.restoreAllMocks()
})

it('keeps a detached group when the displayed start time can round back across the turn boundary', async () => {
  setProcessLister(async () =>
    [
      '501 1 501 Thu Jan 1 11:50:00 2026',
      '502 501 502 Thu Jan 1 12:00:00 2026',
      '503 501 503 Thu Jan 1 11:59:59 2026',
      '504 501 501 Thu Jan 1 12:00:01 2026',
    ].join('\n'),
  )
  expect(await groupsSince(501, Date.UTC(2026, 0, 1, 12, 0, 1, 700))).toEqual([502])
})

it.skipIf(process.platform === 'win32')('retries a failed process listing before ending the parent of a detached command', async () => {
  let reportCommand!: (pid: number) => void
  const ready = new Promise<number>(resolve => {
    reportCommand = resolve
  })
  const agent = AgentProcess.spawn(
    {
      command: process.execPath,
      args: [
        '-e',
        `
        const { spawn } = require('node:child_process')
        const child = spawn('/bin/sleep', ['10'], { detached: true, stdio: 'ignore' })
        child.once('spawn', () => console.log(JSON.stringify({ pid: child.pid })))
        process.stdin.resume()
      `,
      ],
      cwd: process.cwd(),
      env: {},
      maxLineBytes: 1024,
      redact: value => value,
    },
    {
      record: row => {
        if (typeof row.pid === 'number') reportCommand(row.pid)
      },
      closed() {},
    },
  )
  let command: number | undefined
  try {
    command = await ready
    const listing = `${command} ${agent.pid} ${command}`
    const read = vi.fn<() => Promise<string | undefined>>().mockResolvedValueOnce(undefined).mockResolvedValue(listing)
    setProcessLister(read)
    await agent.stop('kill', 200)
    expect(read).toHaveBeenCalledTimes(2)
    await vi.waitFor(() => expect(() => process.kill(command!, 0)).toThrowError(expect.objectContaining({ code: 'ESRCH' })))
  } finally {
    setProcessLister(undefined)
    if (command !== undefined) {
      try {
        process.kill(command, 'SIGKILL')
      } catch {
        /* Already gone. */
      }
    }
    await agent.stop('kill', 0)
  }
})

it('does not signal PIDs from a process listing that finishes after the owned leader has exited', async () => {
  const foreign = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })
  const agent = AgentProcess.spawn(
    {
      command: process.execPath,
      args: ['-e', 'setInterval(() => {}, 1000)'],
      cwd: process.cwd(),
      env: {},
      maxLineBytes: 1024,
      redact: value => value,
    },
    { record() {}, closed() {} },
  )
  let listed!: () => void
  const reading = new Promise<void>(resolve => {
    listed = resolve
  })
  let release!: (value: string) => void
  setProcessLister(() => {
    listed()
    return new Promise<string>(resolve => {
      release = resolve
    })
  })
  try {
    const stopping = agent.stop('kill', 50)
    await reading
    process.kill(agent.pid!, 'SIGTERM')
    await agent.exited
    const signals = vi.spyOn(process, 'kill')
    // This PID could have been re-used after the old leader exited. A stale ancestry claim must no longer authorize it.
    release(`${foreign.pid} ${agent.pid} ${foreign.pid}`)
    await stopping
    expect(signals.mock.calls.some(([pid]) => Math.abs(pid) === foreign.pid)).toBe(false)
    expect(() => process.kill(foreign.pid!, 0)).not.toThrow()
  } finally {
    setProcessLister(undefined)
    foreign.kill('SIGKILL')
    await agent.stop('kill', 0)
  }
})

it.skipIf(process.platform === 'win32')(
  'marks killing and clears detached descendants before SIGKILL when a graceful stop escalates',
  async () => {
    let reportCommand!: (pid: number) => void
    const ready = new Promise<number>(resolve => {
      reportCommand = resolve
    })
    const agent = AgentProcess.spawn(
      {
        command: process.execPath,
        args: [
          '-e',
          `
          const { spawn } = require('node:child_process')
          process.on('SIGTERM', () => {})
          const child = spawn('/bin/sleep', ['10'], { detached: true, stdio: 'ignore' })
          child.once('spawn', () => console.log(JSON.stringify({ pid: child.pid })))
          setInterval(() => {}, 1000)
        `,
        ],
        cwd: process.cwd(),
        env: {},
        maxLineBytes: 1024,
        redact: value => value,
      },
      {
        record: row => {
          if (typeof row.pid === 'number') reportCommand(row.pid)
        },
        closed() {},
      },
    )
    let command: number | undefined
    let killingDuringList: boolean | undefined
    try {
      command = await ready
      setProcessLister(async () => {
        killingDuringList = agent.killing
        return `${command} ${agent.pid} ${command}`
      })
      await agent.stop('stop', 50)
      expect(killingDuringList).toBe(true)
      expect(agent.killing).toBe(true)
      await vi.waitFor(() => expect(() => process.kill(command!, 0)).toThrowError(expect.objectContaining({ code: 'ESRCH' })))
    } finally {
      setProcessLister(undefined)
      if (command !== undefined) {
        try {
          process.kill(command, 'SIGKILL')
        } catch {
          /* Already gone. */
        }
      }
      await agent.stop('kill', 0)
    }
  },
)

function spawnScript(script: string) {
  return AgentProcess.spawn(
    { command: process.execPath, args: ['-e', script], cwd: process.cwd(), env: {}, maxLineBytes: 1024, redact: value => value },
    { record() {}, closed() {} },
  )
}

it('ends an agent whose unread messages pass the limit, under a reason of its own', async () => {
  // It never reads stdin, so the pipe fills and what Latch sends waits in the queue.
  const agent = spawnScript('setInterval(() => {}, 1000)')
  const megabyte = 'x'.repeat(1024 * 1024)
  for (let sent = 0; sent < 80 && !agent.stopping; sent++) agent.write({ megabyte })
  const info = await agent.exited
  expect(info.reason).toBe('stalled')
})

it('stops an agent that left too much unread once, however much more is sent to it meanwhile', async () => {
  setWriteQueueLimit(64 * 1024)
  // What a forced stop reads to find the agent's own commands: here, that it has none.
  const listings = vi.fn(async () => '')
  setProcessLister(listings)
  const agent = spawnScript('setInterval(() => {}, 1000)')
  const line = 'x'.repeat(16 * 1024)
  // All in one go, as the answers to a burst of the agent's own requests are written: long before it can be gone.
  for (let sent = 0; sent < 2_000; sent++) agent.write({ line })
  const queue = agent as unknown as { queue: string[]; queued: number }
  expect(queue.queue).toEqual([])
  expect(queue.queued).toBe(0)
  const info = await agent.exited
  expect(info.reason).toBe('stalled')
  // One stop, which looks before each of its two signals; not one for every message past the limit.
  expect(listings.mock.calls.length).toBeGreaterThanOrEqual(1)
  expect(listings.mock.calls.length).toBeLessThanOrEqual(2)
})

it('counts the lines on stdout that were no message, and reports them when the process ends', async () => {
  const agent = spawnScript(`
    console.log('starting up...')
    console.log(JSON.stringify({ jsonrpc: '2.0', method: 'ready' }))
    console.log('[1, 2]')
  `)
  const info = await agent.exited
  expect(info.noise).toBe(2)
  expect(info.reason).toBeUndefined()
})

const child = (script: string) => ({
  command: process.execPath,
  args: ['-e', script],
  cwd: process.cwd(),
  env: {},
  maxLineBytes: 1024,
  redact: (value: string) => value,
})

it('ends an agent that closed its output and stays, and says it exited by itself', async () => {
  const records: unknown[] = []
  const agent = AgentProcess.spawn(child(`console.log('{"last":1}'); require('node:fs').closeSync(1); setInterval(() => {}, 1000)`), {
    record: row => records.push(row),
    closed() {},
  })
  onTestFinished(() => void agent.stop('kill', 0))
  const info = await agent.exited
  expect(info.signal).toBe('SIGTERM')
  expect(info.reason).toBeUndefined()
  expect(records).toEqual([{ last: 1 }])
})

it('leaves one alone that speaks elsewhere and closed its output', async () => {
  const agent = AgentProcess.spawn(child(`require('node:fs').closeSync(1); setTimeout(() => process.exit(7), 800)`), {
    text() {},
    closed() {},
  })
  onTestFinished(() => void agent.stop('kill', 0))
  expect(await agent.exited).toMatchObject({ code: 7, signal: null })
})

it('writes no half of a surrogate pair, and changes nothing that only looks like one', async () => {
  const sent = { half: 'a\ud83d', other: '\udc00b', pair: '😀', typed: '\\ud83d', both: '\\\ud83d' }
  const back = await new Promise<Record<string, unknown>>(resolve => {
    const agent = AgentProcess.spawn(child(`process.stdin.pipe(process.stdout)`), { record: resolve, closed() {} })
    onTestFinished(() => void agent.stop('kill', 0))
    agent.write(sent)
  })
  expect(back).toEqual({ half: 'a\ufffd', other: '\ufffdb', pair: '😀', typed: '\\ud83d', both: '\\\ufffd' })
})

it('reads a batch on one line as its messages', async () => {
  const records: unknown[] = []
  const agent = AgentProcess.spawn(child(`console.log('[{"id":1},{"id":2},3]'); console.log('[4]')`), {
    record: row => records.push(row),
    closed() {},
  })
  expect((await agent.exited).noise).toBe(1)
  expect(records).toEqual([{ id: 1 }, { id: 2 }])
})

/** An agent that starts two commands in groups of their own, says their PIDs, and ends by `exit` or by a signal. */
async function leaving() {
  const rows: Array<{ pids?: number[] }> = []
  const agent = AgentProcess.spawn(
    {
      command: process.execPath,
      args: [
        '-e',
        `
        const { spawn } = require('node:child_process')
        const start = () => spawn('/bin/sleep', ['30'], { detached: true, stdio: 'ignore' }).pid
        console.log(JSON.stringify({ pids: [start(), start()] }))
        process.stdin.on('data', () => process.exit(0))
      `,
      ],
      cwd: process.cwd(),
      env: {},
      maxLineBytes: 1024,
      redact: value => value,
    },
    { record: row => void rows.push(row), closed() {} },
  )
  await vi.waitFor(() => expect(rows).toHaveLength(1))
  const pids = rows[0]!.pids!
  onTestFinished(async () => {
    await agent.stop('kill', 0)
    for (const pid of pids) killProcess(pid, pid)
  })
  const listed = vi.fn<() => Promise<string>>()
  setProcessLister(listed)
  /** As `ps` lists them, each with when it started. */
  const lists = (ppid: number, starts: string[]) =>
    listed.mockResolvedValueOnce(pids.map((pid, index) => `${pid} ${ppid} ${pid} ${starts[index]}`).join('\n'))
  return { agent, pids, listed, lists }
}

it.skipIf(process.platform === 'win32')(
  'ends the commands a crashed agent left, and no process that has the PID of one since',
  async () => {
    const { agent, pids, lists } = await leaving()
    lists(agent.pid!, ['Fri Jan  1 10:00:00 2027', 'Fri Jan  1 10:00:00 2027'])
    await agent.noteStrays()
    lists(1, ['Fri Jan  1 10:00:00 2027', 'Fri Jan  1 11:00:00 2027'])
    process.kill(agent.pid!, 'SIGKILL')
    await agent.exited
    await vi.waitFor(() => expect(groupAlive(pids[0]!)).toBe(false))
    expect(groupAlive(pids[1]!)).toBe(true)
  },
)

it.skipIf(process.platform === 'win32')('leaves them where the agent ended by itself in order', async () => {
  const { agent, pids, listed, lists } = await leaving()
  lists(agent.pid!, ['Fri Jan  1 10:00:00 2027', 'Fri Jan  1 10:00:00 2027'])
  await agent.noteStrays()
  agent.write({ go: true })
  expect(await agent.exited).toMatchObject({ code: 0 })
  expect(listed).toHaveBeenCalledTimes(1)
  expect(pids.every(groupAlive)).toBe(true)
})
