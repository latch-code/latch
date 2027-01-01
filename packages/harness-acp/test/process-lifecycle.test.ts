import { chmod, lstat, mkdir, mkdtemp, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import { join } from 'node:path'
import { FAKE_ACP_AGENT } from '@latch-code/testkit'
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { loginFinished } from '../src/index.ts'
import type { RuntimeContext } from '../src/runtime/context.ts'
import { removeTemporaryDirectory } from '../src/runtime/tmp-dirs.ts'
import { assistantText, alive, fakeAgent, settled, systemText, until } from './helpers/fake-bridge.ts'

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

describe('a process that forgot the session it opened', () => {
  // Answers as many prompts as its first argument says by not knowing the session, then with what it was asked so far.
  const AGENT = `
    const [forgets, resumes] = process.argv.slice(1)
    const asked = []
    let forgotten = 0
    const frame = value => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...value }) + '\\n')
    const say = text => frame({ method: 'session/update', params: { sessionId: 's', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } } })
    require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
      const { id, method } = JSON.parse(line)
      if (id === undefined) return
      if (method === 'initialize') return frame({ id, result: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { resume: {} } } } })
      asked.push(method.slice('session/'.length))
      if (method === 'session/new') return frame({ id, result: { sessionId: 's' } })
      if (method === 'session/resume') return resumes === 'hangs' ? undefined : frame({ id, result: {} })
      if (method !== 'session/prompt') return
      if (resumes === 'late') say('begun')
      if (forgotten++ < Number(forgets)) return frame({ id, error: { code: -32002, message: 'Session not found' } })
      say(asked.join(' '))
      frame({ id, result: { stopReason: 'end_turn' } })
    })
  `
  const turn = async (...args: string[]) => {
    const fixture = await fakeAgent({}, {}, { args: ['-e', AGENT, ...args] })
    const bridge = await fixture.open()
    return { bridge, sessionId: await fixture.start(bridge, 'one') }
  }

  it('is asked to open it once more and given the prompt again, and only then is it lost', async () => {
    const found = await turn('1')
    const detail = await settled(found.bridge, found.sessionId)
    expect(detail.messages.map(message => message.text)).toEqual(['one', 'new prompt resume prompt'])
    expect(detail.summary.status).toBe('idle')

    const lost = await turn('2')
    const failed = await settled(lost.bridge, lost.sessionId)
    expect([failed.summary.status, systemText(failed)]).toEqual(['failed', 'Fake 找不到这个会话，请新建会话。'])
    expect(assistantText(failed)).toBe('')
  })

  it('is not given a prompt again that it had begun to answer', async () => {
    const { bridge, sessionId } = await turn('1', 'late')
    const detail = await settled(bridge, sessionId)
    expect([detail.summary.status, assistantText(detail)]).toEqual(['failed', 'begun'])
  })

  it('can be stopped while it opens the session again', async () => {
    const { bridge, sessionId } = await turn('1', 'hangs')
    await vi.waitFor(async () => expect((await bridge.detail(sessionId)).activity?.phase).toBe('model'))
    await new Promise(resolve => setTimeout(resolve, 100))
    expect(await bridge.cancel(sessionId)).toBe(true)
    const detail = await bridge.detail(sessionId)
    expect([detail.summary.status, systemText(detail)]).toEqual(['cancelled', ''])
  })
})

it('says the name of a notification it does not know once, and nothing of what it holds', async () => {
  const AGENT = `
    const frame = value => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...value }) + '\\n')
    require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
      const { id, method } = JSON.parse(line)
      if (method === 'initialize') return frame({ id, result: { protocolVersion: 1, agentCapabilities: {}, agentInfo: { name: 'fake', version: '1.2.3' } } })
      if (method === 'session/new') return frame({ id, result: { sessionId: 's' } })
      if (method !== 'session/prompt') return
      for (let index = 0; index < 60; index++) {
        frame({ method: 'vendor/news', params: { private: 'words' } })
        frame({ method: 'vendor/' + index + '\\u001b[2J' + 'x'.repeat(500), params: {} })
      }
      frame({ id, result: { stopReason: 'end_turn' } })
    })
  `
  const fixture = await fakeAgent({}, {}, { args: ['-e', AGENT] })
  const bridge = await fixture.open()
  await settled(bridge, await fixture.start(bridge, 'one'))
  const said = fixture.diagnostics.filter(line => line.includes('不认识的通知'))
  expect(said[0]).toBe('Harness fake 1.2.3 发来 Latch 不认识的通知 vendor/news，已忽略。')
  expect(said).toHaveLength(50)
  expect(Math.max(...said.map(line => line.length))).toBeLessThan(200)
  expect(said.join('')).not.toMatch(/words|\u001b/u)
})

it.skipIf(process.platform === 'win32')(
  'removes a temporary directory with folders nobody may write into, and touches nothing a link leads to',
  async () => {
    const root = await realpath(await mkdtemp(join(os.tmpdir(), 'latch-tmp-')))
    const outside = join(root, 'outside')
    const directory = join(root, 'tmp', 'session')
    const locked = [join(directory, 'cache', 'module'), join(directory, 'cache'), outside]
    onTestFinished(async () => {
      for (const path of locked.reverse()) await chmod(path, 0o700).catch(() => {})
      await rm(root, { recursive: true, force: true })
    })
    await mkdir(join(root, 'tmp'), { mode: 0o700 })
    await mkdir(locked[0]!, { recursive: true })
    await mkdir(outside)
    await writeFile(join(locked[0]!, 'file.go'), '')
    await symlink(outside, join(locked[0]!, 'link'))
    for (const path of locked) await chmod(path, 0o555)
    const context = { options: { tmpRoot: join(root, 'tmp') }, agent: { name: 'Fake' } } as unknown as RuntimeContext
    await removeTemporaryDirectory(context, directory)
    await expect(lstat(directory)).rejects.toMatchObject({ code: 'ENOENT' })
    expect((await lstat(outside)).mode & 0o777).toBe(0o555)
  },
)
