import { chmod, mkdtemp, rename, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import { join } from 'node:path'
import { FAKE_ACP_AGENT } from '@latch-code/testkit'
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { loginFinished } from '../src/index.ts'
import { alive, fakeAgent, settled, systemText, until } from './helpers/fake-bridge.ts'

// When a session's process is ended, replaced or asked again, through the real driver.

afterEach(() => void vi.restoreAllMocks())

const working = (detail: Awaited<ReturnType<typeof settled>>) => detail.messages.some(message => message.id === 'tool:1:call_1')

it('ends the process at once for a second stop that says so, and never before two seconds or for plain ones', async () => {
  let now = 1_000_000
  const fixture = await fakeAgent({}, { cancelGraceMs: 60_000 })
  const bridge = await fixture.open({ clock: () => now })
  const sessionId = await fixture.start(bridge, 'hang')
  await until(bridge, sessionId, working)
  const { pid } = (await fixture.log()).find(entry => entry.event === 'start')!
  const runId = (await bridge.detail(sessionId)).summary.runId!

  // Nobody asked for this run to stop yet, so it is an ordinary stop.
  const first = bridge.cancel(sessionId, { runId, force: true })
  await until(bridge, sessionId, detail => detail.activity?.phase === 'cancelling')
  now += 1_999
  const early = bridge.cancel(sessionId, { runId, force: true })
  await bridge.detail(sessionId)
  now += 60_000
  const plain = bridge.cancel(sessionId, { runId })
  expect(alive(pid)).toBe(true)
  // The run is not ended by naming another one.
  expect(await bridge.cancel(sessionId, { runId: 'other', force: true })).toBe(false)
  expect(alive(pid)).toBe(true)

  expect(await Promise.all([bridge.cancel(sessionId, { runId, force: true }), first, early, plain])).toEqual([true, true, true, true])
  const detail = await bridge.detail(sessionId)
  expect(detail.summary).toMatchObject({
    status: 'interrupted',
    runEnd: { reason: 'forced-stop', unknownResults: [{ name: 'Stuck job' }] },
  })
  // It did not run out of the time a stop has.
  expect(systemText(detail)).toContain('进程已被强制结束')
  expect(systemText(detail)).not.toContain('秒内完成')
  expect(alive(pid)).toBe(false)
  expect((await fixture.log()).filter(entry => entry.method === 'session/cancel')).toHaveLength(1)
})

describe('before an idle process takes the next turn', () => {
  const address = (value: string, internal = false) => ({
    address: value,
    netmask: '',
    mac: '00:00:00:00:00:00',
    cidr: null,
    internal,
    ...(value.includes(':') ? { family: 'IPv6' as const, scopeid: 0 } : { family: 'IPv4' as const }),
  })

  /** A session that answered once under the networks given; `turn` sends another prompt and says in which process it ran. */
  async function session(caps: string, definition: { command?: string; args?: string[] } = {}) {
    const networks: NodeJS.Dict<os.NetworkInterfaceInfo[]> = {
      lo0: [address('127.0.0.1', true)],
      en0: [address('192.0.2.7'), address('2001:db8:1:2::7')],
    }
    vi.spyOn(os, 'networkInterfaces').mockImplementation(() => networks)
    const fixture = await fakeAgent({ FAKE_ACP_CAPS: caps }, {}, definition)
    const bridge = await fixture.open()
    const sessionId = await fixture.start(bridge, 'echo one')
    await settled(bridge, sessionId)
    const prompts = async () => (await fixture.log()).filter(entry => entry.method === 'session/prompt')
    const turn = async () => {
      const before = (await prompts()).length
      await fixture.prompt(bridge, sessionId, 'echo more')
      expect((await settled(bridge, sessionId)).summary.status).toBe('idle')
      const all = await prompts()
      expect(all).toHaveLength(before + 1)
      return all.at(-1)!
    }
    return { fixture, networks, turn, first: (await prompts())[0]! }
  }

  it('replaces one started on other networks, and only then', async () => {
    const { networks, turn, first } = await session('resume')
    // What comes and goes by itself: a temporary address of the same network, a link-local one, a loopback one, and the
    // networks of virtual machines and containers on this computer.
    networks.en0 = [address('192.0.2.7'), address('2001:db8:1:2:a:b:c:d'), address('fe80::1'), address('169.254.3.4')]
    networks.lo0!.push(address('::1', true))
    for (const [name, value] of Object.entries({ bridge100: '192.168.64.1', docker0: '172.17.0.1', 'br-5f0c': '172.18.0.1' }))
      networks[name] = [address(value)]
    expect((await turn()).pid).toBe(first.pid)
    networks.utun4 = [address('10.8.0.2')]
    const moved = await turn()
    expect(moved.pid).not.toBe(first.pid)
    expect((await turn()).pid).toBe(moved.pid)
  })

  it('keeps one whose session could not be opened again', async () => {
    const { networks, turn, first } = await session('')
    networks.en0 = [address('198.51.100.9')]
    expect((await turn()).pid).toBe(first.pid)
  })

  it.skipIf(process.platform === 'win32')('replaces one whose program was upgraded', async () => {
    const directory = await mkdtemp(join(os.tmpdir(), 'latch-program-'))
    onTestFinished(() => rm(directory, { recursive: true, force: true }))
    const program = join(directory, 'agent')
    const install = async (path: string) => {
      await writeFile(path, `#!/bin/sh\nexec '${process.execPath}' '${FAKE_ACP_AGENT}' "$@"\n`)
      await chmod(path, 0o755)
    }
    await install(program)
    const { turn, first } = await session('resume', { command: program, args: [] })
    expect((await turn()).pid).toBe(first.pid)
    await install(`${program}.new`)
    await rename(`${program}.new`, program)
    expect((await turn()).pid).not.toBe(first.pid)
  })
})

it('releases the idle processes of a definition once its login is over, and no working one', async () => {
  const fixture = await fakeAgent({ FAKE_ACP_CAPS: 'resume' })
  const bridge = await fixture.open()
  const idle = [await fixture.start(bridge, 'echo one'), await fixture.start(bridge, 'echo two')]
  for (const sessionId of idle) await settled(bridge, sessionId)
  const busy = await fixture.start(bridge, 'hang')
  await until(bridge, busy, working)
  const pids = (await fixture.log()).filter(entry => entry.event === 'start').map(entry => entry.pid)
  expect(pids).toHaveLength(3)

  loginFinished('another')
  await bridge.detail(busy)
  expect(pids.map(alive)).toEqual([true, true, true])
  loginFinished('fake')
  await vi.waitFor(() => expect(pids.map(alive)).toEqual([false, false, true]))
  await fixture.prompt(bridge, idle[0]!, 'echo again')
  expect((await settled(bridge, idle[0]!)).summary.status).toBe('idle')
  void bridge.cancel(busy)
})
