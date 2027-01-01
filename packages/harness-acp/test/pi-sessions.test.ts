import { readdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { GATE_COMMAND } from '../src/wires/pi-gate.ts'
import { fakePi, option, rows } from './helpers/fake-pi.ts'

const OWN = { ownTurns: true } as const
type Pi = Awaited<ReturnType<typeof fakePi>>

const fresh = (messages: ReadonlyArray<{ role: string; freshContext?: boolean }>) =>
  messages.filter(item => item.role === 'user').map(item => item.freshContext === true)
/** The session file pi went to for the last resume. */
const resumed = async (pi: Pi) => (await pi.sent('switch_session')).at(-1)?.sessionPath

describe('where pi is after a turn', () => {
  it('follows a command to the session it opened, which starts empty, also after a restart', async () => {
    const pi = await fakePi()
    let bridge = await pi.open()
    const id = await pi.start(bridge, 'first words')
    const [before] = await readdir(pi.sessions)
    const moved = await pi.turn(bridge, id, '/x-new')
    expect(fresh(moved.messages)).toEqual([false, true])
    // The new session has a level, commands and options of its own.
    expect(moved.commands!.map(command => command.name)).toContain('x-new')
    expect(option(moved, 'mode')).toBe('ask')
    expect(rows(await pi.turn(bridge, id, 'recall'), 'assistant').at(-1)).toBe('remembers: nothing')
    await bridge.close()
    bridge = await pi.open()
    expect(rows(await pi.turn(bridge, id, 'recall'), 'assistant').at(-1)).toBe('remembers: recall')
    expect(await resumed(pi)).not.toBe(join(pi.sessions, before!))
  })

  it('follows a copy as the same conversation, and back', async () => {
    const pi = await fakePi()
    const bridge = await pi.open()
    const id = await pi.start(bridge, 'first words')
    const [first] = await readdir(pi.sessions)
    expect(fresh((await pi.turn(bridge, id, '/x-copy')).messages)).toEqual([false, false])
    expect(rows(await pi.turn(bridge, id, 'recall'), 'assistant').at(-1)).toBe('remembers: first words')
    const back = await pi.turn(bridge, id, `/x-switch ${join(pi.sessions, first!)}`)
    expect(fresh(back.messages)).toEqual([false, false, false, false])
    expect(rows(back, 'system').at(-1)).toBe('命令已执行，没有返回内容。')
    await bridge.close()
    const again = await pi.open()
    await pi.turn(again, id, 'recall')
    expect(await resumed(pi)).toBe(join(pi.sessions, first!))
  })

  it('stays in its own session when a command opens one that was there before', async () => {
    const pi = await fakePi()
    const bridge = await pi.open()
    const id = await pi.start(bridge, 'first words')
    const [mine] = await readdir(pi.sessions)
    const other = join(pi.sessions, '2026-01-01T00-00-00-000Z_other.jsonl')
    const header = { type: 'session', version: 3, id: 'other', timestamp: '2026-01-01T00:00:00.000Z', cwd: pi.workspace }
    await writeFile(other, `${JSON.stringify(header)}\n`)
    await bridge.setConfig!(id, 'mode', 'plan')
    const detail = await pi.turn(bridge, id, `/x-switch ${other}`)
    expect(rows(detail, 'system').at(-1)).toBe('pi 警告：pi 换到了另一个已有的会话，Latch 没有跟随，已回到这个会话')
    expect(await resumed(pi)).toBe(join(pi.sessions, mine!))
    expect(option(detail, 'mode')).toBe('plan')
    const after = await pi.turn(bridge, id, 'recall')
    expect(rows(after, 'assistant').at(-1)).toBe('remembers: first words')
    expect((await readFile(other, 'utf8')).trim().split('\n')).toHaveLength(1)
  })

  it('stops a pi that does not go back', async () => {
    const pi = await fakePi({ FAKE_PI_STAYS: '1' })
    const bridge = await pi.open()
    const id = await pi.start(bridge)
    const other = join(pi.sessions, '2026-01-01T00-00-00-000Z_other.jsonl')
    await writeFile(
      other,
      `${JSON.stringify({ type: 'session', version: 3, id: 'other', timestamp: '2026-01-01T00:00:00.000Z', cwd: '/' })}\n`,
    )
    const { pid } = (await pi.log())[0]!
    const detail = await pi.turn(bridge, id, `/x-switch ${other}`)
    expect(rows(detail, 'system')).toContain('pi 警告：pi 换到了另一个已有的会话，Latch 没有跟随，已停止 pi')
    await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(), { timeout: 8_000 })
  })

  it('shows the model an extension chose', async () => {
    const pi = await fakePi()
    const bridge = await pi.open()
    const id = await pi.start(bridge)
    const detail = await pi.turn(bridge, id, '/x-model')
    expect(option(detail, 'model')).toBe('openai/gpt-5.5')
    expect(detail.summary.model).toBe('GPT-5.5')
    // The levels it takes are that model's.
    expect(detail.config!.find(item => item.category === 'thought_level')!.options.map(item => item.value)).toContain('xhigh')
  })

  it('keeps 只看不改 on extensions that start again, before what they run next writes', async () => {
    const pi = await fakePi()
    const bridge = await pi.open()
    const id = await pi.start(bridge)
    await bridge.setConfig!(id, 'mode', 'plan')
    const detail = await pi.turn(bridge, id, '/x-new write it')
    expect(detail.summary.status).toBe('idle')
    expect(option(detail, 'mode')).toBe('plan')
    expect((await pi.log()).filter(line => line.event === 'executed')).toEqual([])
    expect(bridge.approvals()).toEqual([])
    expect(option(await pi.turn(bridge, id, '/x-reload'), 'mode')).toBe('plan')
    // Its level is asked for again, not assumed.
    expect((await pi.sent('prompt')).filter(line => line.message === `/${GATE_COMMAND} plan`).length).toBeGreaterThanOrEqual(3)
    expect((await pi.turn(bridge, id, 'go on')).summary.status).toBe('idle')
  })

  it('locks the session when the level grows by itself', async () => {
    const pi = await fakePi()
    const bridge = await pi.open()
    const id = await pi.start(bridge)
    await pi.turn(bridge, id, '/x-wide')
    await expect(bridge.prompt(id, 'go on', 'locked')).rejects.toMatchObject({ code: expect.stringMatching(/permission/u) })
  })
})

describe('runs an extension begins', () => {
  it('are turns of the session, each behind the last, with nothing lost between', async () => {
    const events: Array<{ type: string }> = []
    const pi = await fakePi()
    const bridge = await pi.open({ securityEvent: event => void events.push(event) })
    const id = await pi.start(bridge, 'hello', OWN)
    await pi.turn(bridge, id, '/x-later look again', OWN)
    await vi.waitFor(async () => expect(rows(await pi.settled(bridge, id), 'assistant').at(-1)).toBe('echo: look again'), {
      timeout: 5_000,
    })
    // These begin before pi has even said how the turn before them went.
    await pi.turn(bridge, id, '/x-behind one,two', OWN)
    await pi.turn(bridge, id, 'go', OWN)
    await vi.waitFor(async () => expect(rows(await pi.settled(bridge, id), 'assistant').at(-1)).toBe('echo: two'), { timeout: 5_000 })
    const detail = await pi.settled(bridge, id)
    expect(rows(detail, 'assistant').slice(-3)).toEqual(['echo: go', 'echo: one', 'echo: two'])
    expect(detail.messages.filter(item => item.ownTurn).map(item => item.ownTurn!.cause)).toEqual(['other', 'other', 'other'])
    expect(events.filter(event => event.type === 'own-turn')).toHaveLength(3)
    expect(await pi.sent('abort')).toEqual([])
  })

  it('ask the person like any turn, and stop with it', async () => {
    const pi = await fakePi()
    const bridge = await pi.open()
    const id = await pi.start(bridge, 'hello', OWN)
    await pi.turn(bridge, id, '/x-later sleep', OWN)
    await vi.waitFor(() => expect(bridge.approvals()).toHaveLength(1), { timeout: 5_000 })
    await bridge.decide(bridge.approvals()[0]!.id, 'allow')
    await vi.waitFor(async () => expect((await pi.log()).some(line => line.event === 'executed')).toBe(true))
    expect(await bridge.cancel(id)).toBe(true)
    expect((await pi.settled(bridge, id)).summary.runOutcome).toBe('cancelled')
    expect(await pi.sent('abort')).toHaveLength(1)
  })

  it('are stopped where nobody wrote the message before, and the next message waits for that', async () => {
    const pi = await fakePi()
    const bridge = await pi.open()
    const id = await pi.start(bridge)
    const before = await pi.turn(bridge, id, '/x-later write and sleep')
    await vi.waitFor(async () => expect(await pi.sent('abort')).toHaveLength(1), { timeout: 5_000 })
    const detail = await pi.turn(bridge, id, 'go')
    expect(rows(detail, 'assistant')).toEqual([...rows(before, 'assistant'), 'echo: go'])
    expect(detail.messages.some(item => item.ownTurn || item.role === 'tool')).toBe(false)
    expect((await pi.log()).filter(line => line.event === 'executed')).toEqual([])
    expect(bridge.approvals()).toEqual([])
  })

  it('that pi does not end take pi with them, and a message that waits for that can be stopped', async () => {
    const pi = await fakePi({ FAKE_PI_GOES_ON: '1' })
    const bridge = await pi.open()
    const id = await pi.start(bridge)
    // Without a question, which would be answered no and end it.
    await bridge.setConfig!(id, 'mode', 'never')
    await pi.turn(bridge, id, '/x-later sleep')
    await vi.waitFor(async () => expect(await pi.sent('abort')).toHaveLength(1), { timeout: 5_000 })
    await bridge.prompt(id, 'wait for it', 'waits')
    await new Promise(resolve => setTimeout(resolve, 200))
    expect(await bridge.cancel(id)).toBe(true)
    expect((await pi.settled(bridge, id)).summary.runOutcome).toBe('cancelled')
    expect((await pi.sent('prompt')).map(line => line.message)).not.toContain('wait for it')
    const { pid } = (await pi.log())[0]!
    await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(), { timeout: 15_000, interval: 100 })
    expect(rows(await pi.turn(bridge, id, 'again'), 'assistant').at(-1)).toBe('echo: again')
  }, 30_000)

  it('that meet a message on its way end first, told before its answer, and a stop ends both', async () => {
    const pi = await fakePi()
    const kinds: string[] = []
    const bridge = await pi.open({ securityEvent: event => void kinds.push(event.type) })
    const id = await pi.start(bridge, 'hello', OWN)
    await pi.turn(bridge, id, '/x-sneak', OWN)
    const detail = await pi.turn(bridge, id, 'mine', OWN)
    expect(detail.summary.runOutcome).toBe('completed')
    expect(detail.messages.slice(-4).map(row => row.text)).toEqual([
      'mine',
      'pi 自己开始了一轮。这条消息等它结束后再发给它。',
      'echo: sneaked in',
      'echo: mine',
    ])
    expect((await pi.sent('prompt')).filter(line => line.message === 'mine')).toHaveLength(2)
    expect(await pi.sent('abort')).toEqual([])
    expect(kinds).toContain('own-turn')
    await pi.turn(bridge, id, '/x-sneak sleep', OWN)
    await bridge.prompt(id, 'never', 'stopped-before', OWN)
    await vi.waitFor(() => expect(bridge.approvals()).toHaveLength(1), { timeout: 5_000 })
    await bridge.cancel(id)
    expect((await pi.settled(bridge, id)).summary.runOutcome).toBe('cancelled')
    expect((await pi.sent('prompt')).filter(line => line.message === 'never')).toHaveLength(1)
    expect((await pi.log()).filter(line => line.event === 'executed')).toEqual([])
    expect(rows(await pi.turn(bridge, id, 'after'), 'assistant').at(-1)).toBe('echo: after')
  })

  it('that meet a message of a session that takes none give way to it', async () => {
    const pi = await fakePi()
    const bridge = await pi.open()
    const id = await pi.start(bridge, 'hello')
    await pi.turn(bridge, id, '/x-sneak')
    const detail = await pi.turn(bridge, id, 'mine')
    expect(detail.summary.runOutcome).toBe('completed')
    expect(rows(detail, 'assistant').at(-1)).toBe('echo: mine')
    expect(JSON.stringify(detail.messages)).not.toContain('sneaked in')
    expect((await pi.sent('prompt')).filter(line => line.message === 'mine')).toHaveLength(2)
  })

  it('right behind a command are its turn, also when pi was idle in between', async () => {
    const pi = await fakePi()
    const bridge = await pi.open()
    const id = await pi.start(bridge)
    for (const at of [1, 2, 3, 4, 5]) {
      const detail = await pi.turn(bridge, id, `/x-trigger go ${at}`)
      expect(detail.summary.status).toBe('idle')
      expect(rows(detail, 'assistant').at(-1)).toBe(`echo: go ${at}`)
    }
    // pi says it is idle, begins, and answers the turn's last read together with a piece of the run's reply.
    const detail = await pi.turn(bridge, id, '/x-between the whole reply')
    expect(rows(detail, 'assistant').at(-1)).toBe('echo: the whole reply')
    expect(detail.messages.some(item => item.ownTurn)).toBe(false)
    expect(await pi.sent('abort')).toEqual([])
    // A stop before the run begins still stops it.
    await bridge.prompt(id, '/x-trigger sleep', 'stopped-early')
    await vi.waitFor(async () => expect((await pi.sent('prompt')).at(-1)!.message).toBe('/x-trigger sleep'), { interval: 1 })
    await bridge.cancel(id)
    expect((await pi.settled(bridge, id)).summary.runOutcome).toBe('cancelled')
    expect((await pi.log()).filter(line => line.event === 'executed')).toEqual([])
    expect(rows(await pi.turn(bridge, id, 'after'), 'assistant').at(-1)).toBe('echo: after')
  })

  it('from one command are one turn, which ends when the command does', async () => {
    const pi = await fakePi()
    const bridge = await pi.open()
    const id = await pi.start(bridge, 'hello', OWN)
    const detail = await pi.turn(bridge, id, '/x-loop step', OWN)
    expect(rows(detail, 'assistant').slice(-2)).toEqual(['echo: step 1', 'echo: step 2'])
    expect(detail.messages.some(item => item.ownTurn)).toBe(false)
    // Stopped in its first run, the second is not taken either.
    await bridge.prompt(id, '/x-loop sleep', 'stop-loop', OWN)
    await vi.waitFor(() => expect(bridge.approvals()).toHaveLength(1), { timeout: 5_000 })
    await bridge.cancel(id)
    expect((await pi.settled(bridge, id)).summary.runOutcome).toBe('cancelled')
    expect(rows(await pi.turn(bridge, id, 'after'), 'assistant').at(-1)).toBe('echo: after')
    expect((await pi.log()).filter(line => line.event === 'executed')).toEqual([])
  })
})

it('begins a new piece with another content block of the same kind, its thinking with the text after it', async () => {
  const pi = await fakePi()
  const bridge = await pi.open()
  const id = await pi.start(bridge)
  const detail = await pi.turn(bridge, id, '/x-pieces k0:a t1:one t1:more t3:two k4:b t5:three')
  expect(detail.messages.filter(row => row.role === 'assistant').slice(-3)).toMatchObject([
    { text: 'onemore', reasoning: 'a' },
    { text: 'two' },
    { text: 'three', reasoning: 'b' },
  ])
})

it('never sends pi a command that writes its settings or runs a shell', async () => {
  const pi = await fakePi()
  const bridge = await pi.open()
  const id = await pi.start(bridge)
  for (const prompt of ['/compact', '/name x', '/export', '/x-new', 'run']) {
    await bridge.setConfig!(id, 'mode', 'never')
    await pi.turn(bridge, id, prompt)
  }
  const types = new Set((await pi.log()).flatMap(line => (line.type ? [line.type] : [])))
  for (const type of ['bash', 'set_auto_compaction', 'set_auto_retry', 'set_steering_mode', 'set_follow_up_mode'])
    expect(types).not.toContain(type)
})
