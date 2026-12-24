import { spawn } from 'node:child_process'
import { afterEach, expect, it, vi } from 'vitest'
import { AgentProcess, setProcessLister } from '../src/wires/process.ts'

afterEach(() => {
  setProcessLister(undefined)
  vi.restoreAllMocks()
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
