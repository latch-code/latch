// Turns Claude begins by itself on the SDK wire, in the frame orders of Claude Code 2.1.358.
import { randomUUID } from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { BACKGROUND_UPDATE } from '../src/protocol.ts'
import { harness, tick, updates, type FakeQuery, type Harness } from './helpers/claude-query.ts'

afterEach(() => void vi.useRealTimers())

const state = (value: string) => ({ type: 'system', subtype: 'session_state_changed', state: value })
const say = (id: string, text: string) => ({
  type: 'assistant',
  parent_tool_use_id: null,
  message: { id, content: [{ type: 'text', text }] },
})
const result = (over: Record<string, unknown> = {}) => ({ type: 'result', subtype: 'success', is_error: false, ...over })
const texts = (h: Harness) => updates(h, 'agent_message_chunk').map(update => (update.content as { text: string }).text)

/** A session whose first prompt was answered, as Claude reports it. */
async function open(takes: Harness['takes'] = () => true) {
  const h = harness()
  h.takes = takes
  const { sessionId } = (await h.wire.request('session/new', { cwd: '/work', mcpServers: [] })) as { sessionId: string }
  const q = h.queries[0]!
  const init = (uuids?: unknown[]) => ({
    type: 'system',
    subtype: 'init',
    session_id: sessionId,
    ...(uuids ? { user_message_uuids: uuids } : {}),
  })
  const prompt = (text: string) => h.wire.request('session/prompt', { sessionId, prompt: [{ type: 'text', text }] })
  /** Claude works through the last prompt it was sent. */
  const answer = (text: string) => {
    const id = q.prompts.at(-1)!.uuid
    q.out.push({ type: 'command_lifecycle', state: 'started', command_uuid: id, session_id: sessionId })
    q.out.push(init([id]))
    q.out.push(say(`m-${text}`, text))
    q.out.push(result({ user_message_uuids: [id] }))
    q.out.push(state('idle'))
  }
  const first = prompt('first')
  await tick()
  answer('one')
  await first
  await tick()
  /** Background work ended, and Claude begins the turn that takes it up. */
  const background = () => {
    q.out.push({ type: 'system', subtype: 'task_notification', task_id: 't1', status: 'completed' })
    q.out.push(state('running'))
    q.out.push(init())
  }
  const cancel = () => h.wire.notify('session/cancel', { sessionId })
  return { h, q, sessionId, init, prompt, answer, background, cancel }
}

const crons = (q: FakeQuery, ...timers: unknown[]) =>
  (q.options.hooks as { Stop: [{ hooks: [(input: unknown) => Promise<unknown>] }] }).Stop[0].hooks[0]({
    session_crons: timers,
  })

describe('a turn Claude begins by itself', () => {
  it('is offered with its cause before anything of it is reported, and settles with its result', async () => {
    const { h, q, sessionId, background } = await open()
    background()
    q.out.push(say('b', 'the build is done'))
    await tick()
    expect(h.own).toMatchObject([{ sessionId, cause: 'background' }])
    expect(h.wire.hasRunningExecution).toBe(true)
    q.out.push(result({ origin: { kind: 'task-notification' }, usage: { input_tokens: 3, output_tokens: 2 } }))
    await expect(h.own[0]!.done).resolves.toMatchObject({ stopReason: 'end_turn', usage: { inputTokens: 3, outputTokens: 2 } })
    expect(texts(h)).toEqual(['one', 'the build is done'])
    q.out.push(state('idle'))

    // A timer says so itself, before its `init`; the second begins only once the first has settled.
    for (const source of ['schedule_wakeup', 'loop_wakeup']) {
      const count = h.own.length
      q.out.push(state('running'))
      q.out.push({ type: 'command_lifecycle', state: 'started', command_uuid: randomUUID(), wakeup_source: source, session_id: sessionId })
      q.out.push({ type: 'system', subtype: 'init', session_id: sessionId })
      await tick()
      expect(h.own).toHaveLength(count + 1)
      expect(h.own.at(-1)!.cause).toBe('timer')
      q.out.push(result({ queued_turn_count: 1 }))
      await h.own.at(-1)!.done
    }
    expect(h.wire.hasRunningExecution).toBe(false)
  })

  it('is stopped like a prompt', async () => {
    const { h, q, background, cancel } = await open()
    background()
    await tick()
    cancel()
    expect(q.calls.filter(call => call[0] === 'interrupt')).toHaveLength(1)
    q.interruptAck!()
    q.out.push(result({ subtype: 'error_during_execution', is_error: true }))
    await expect(h.own[0]!.done).resolves.toMatchObject({ stopReason: 'cancelled' })
  })

  it('that Latch refuses is interrupted, says nothing more, asks nothing, and the next prompt waits for its end', async () => {
    const { h, q, prompt, answer, background } = await open(() => false)
    background()
    await tick()
    expect(q.calls.filter(call => call[0] === 'interrupt')).toHaveLength(1)
    q.out.push(say('b', 'nobody hears this'))
    expect(await q.canUseTool('Bash', { command: 'ls' }, 'toolu_own')).toMatchObject({ behavior: 'deny' })
    expect(h.asked).toEqual([])
    const next = prompt('second')
    await tick()
    expect(q.prompts).toHaveLength(1)
    q.interruptAck!()
    q.out.push(result({ subtype: 'error_during_execution', is_error: true, result: 'nor this' }))
    q.out.push(state('idle'))
    await vi.waitFor(() => expect(q.prompts).toHaveLength(2))
    answer('two')
    await expect(next).resolves.toMatchObject({ stopReason: 'end_turn' })
    expect(texts(h)).toEqual(['one', 'two'])
    expect(h.wire.hasRunningExecution).toBe(false)
  })

  it('that Latch refuses and Claude does not end takes the process with it', async () => {
    const { h, prompt, background } = await open(() => false)
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    background()
    await tick()
    const next = expect(prompt('second')).rejects.toThrow()
    await vi.advanceTimersByTimeAsync(10_000)
    await next
    expect(h.exits).toMatchObject([{ reason: 'kill' }])
  })

  it('gives up a prompt cancelled while it waits, without sending it', async () => {
    const { q, prompt, background, cancel } = await open(() => false)
    background()
    await tick()
    const next = prompt('second')
    cancel()
    await expect(next).resolves.toEqual({ stopReason: 'cancelled' })
    expect(q.prompts).toHaveLength(1)
  })

  it('just ahead of a prompt does not end that prompt', async () => {
    const { h, q, prompt, answer, background } = await open()
    const next = prompt('second')
    await tick()
    background()
    q.out.push(say('b', 'background'))
    q.out.push(result({ origin: { kind: 'task-notification' }, queued_turn_count: 1 }))
    const settled = vi.fn()
    void next.then(settled)
    await tick()
    await tick()
    expect(settled).not.toHaveBeenCalled()
    expect(h.own).toEqual([])
    answer('two')
    await expect(next).resolves.toMatchObject({ stopReason: 'end_turn' })
    expect(texts(h)).toEqual(['one', 'background', 'two'])
  })

  it('just ahead of a prompt is stopped with it, and the prompt never runs', async () => {
    const { q, prompt, background, cancel } = await open()
    const next = prompt('second')
    await tick()
    background()
    await tick()
    cancel()
    expect(q.interrupts).toEqual([{ cancelQueued: true }])
    q.interruptAck!({ still_queued: [], cancelled: [q.prompts[1]!.uuid] })
    q.out.push(result({ subtype: 'error_during_execution', is_error: true }))
    await expect(next).resolves.toMatchObject({ stopReason: 'cancelled' })
  })

  it('that ended before the stop reached Claude leaves the withdrawn prompt settled', async () => {
    const { q, prompt, background, cancel } = await open()
    const next = prompt('second')
    await tick()
    background()
    await tick()
    cancel()
    q.out.push(result({ queued_turn_count: 1 }))
    await tick()
    q.interruptAck!({ still_queued: [], cancelled: [q.prompts[1]!.uuid] })
    await expect(next).resolves.toEqual({ stopReason: 'cancelled' })
  })

  it('interrupts again when a stopped prompt starts after all', async () => {
    const { q, sessionId, prompt, background, cancel } = await open()
    const next = prompt('second')
    await tick()
    background()
    await tick()
    cancel()
    q.interruptAck!({ still_queued: [q.prompts[1]!.uuid] })
    await tick()
    q.out.push(result({ subtype: 'error_during_execution', is_error: true, queued_turn_count: 1 }))
    const id = q.prompts[1]!.uuid
    q.out.push({ type: 'command_lifecycle', state: 'started', command_uuid: id, session_id: sessionId })
    await tick()
    expect(q.interrupts).toHaveLength(2)
    q.out.push(result({ subtype: 'error_during_execution', is_error: true, user_message_uuids: [id] }))
    await expect(next).resolves.toMatchObject({ stopReason: 'cancelled' })
  })

  it('is not read from an init of a Claude that never names the messages it answers', async () => {
    const h = harness()
    const { sessionId } = (await h.wire.request('session/new', { cwd: '/work', mcpServers: [] })) as { sessionId: string }
    const q = h.queries[0]!
    q.out.push(state('running'))
    q.out.push({ type: 'system', subtype: 'init', session_id: sessionId })
    await tick()
    expect(h.own).toEqual([])
  })
})

describe('what Claude goes on with in the background', () => {
  it('is listed but for what it runs for itself, and a command names the call that began it', async () => {
    const { h, q, sessionId, cancel } = await open()
    const listed = () => updates(h, BACKGROUND_UPDATE).at(-1)!.work
    const start_time = Date.parse('2027-01-01T00:00:00.000Z')
    const tasks = [
      { task_id: 'b1', task_type: 'local_bash', description: 'Serve the site', start_time },
      { task_id: 'a1', task_type: 'local_agent', description: 'No call of it is known' },
      { task_id: 'm1', task_type: 'monitor', description: 'Watch the log' },
      { task_id: 'x1', task_type: 'local_bash', description: 'its own', ambient: true },
    ]
    q.out.push({ type: 'system', subtype: 'background_tasks_changed', tasks })
    q.out.push({ type: 'system', subtype: 'task_started', task_id: 'b1', tool_use_id: 'toolu_1', task_type: 'local_bash' })
    await tick()
    const command = {
      id: 'b1',
      kind: 'command',
      label: 'Serve the site',
      since: '2027-01-01T00:00:00.000Z',
      toolCallId: 'toolu_1',
      stoppable: true,
    }
    const monitor = { id: 'm1', kind: 'task', label: 'Watch the log', stoppable: true }
    expect(listed()).toEqual([command, monitor])
    q.out.push({ type: 'system', subtype: 'task_started', task_id: 'a1', task_type: 'local_agent' })
    await tick()
    expect(listed()).toEqual([command, { id: 'a1', kind: 'agent', label: 'No call of it is known', stoppable: true }, monitor])

    await h.wire.stopBackground!(sessionId, 'b1')
    expect(q.calls).toContainEqual(['stopTask', 'b1'])
    vi.spyOn(q, 'stopTask').mockRejectedValue(new Error('no such task'))
    await expect(h.wire.stopBackground!(sessionId, 'm1')).rejects.toThrow('no such task')

    // A stop of the turn leaves Claude's timers set.
    await crons(q, { id: 'b', recurring: true, prompt: 'look again' })
    cancel()
    q.out.push({ type: 'system', subtype: 'background_tasks_changed', tasks: [] })
    await tick()
    expect(listed()).toEqual([{ id: 'timer:b', kind: 'timer', label: 'look again' }])
  })
})

describe('timers Claude has set', () => {
  const RECURRING = { id: 'a', schedule: '*/5 * * * *', recurring: true, prompt: 'check' }
  const once = (at?: number) => ({ id: 'b', schedule: '5 9 1 1 *', recurring: false, prompt: 'go on', next_fire_at: at })

  it('keep the process until they are gone or the person stops', async () => {
    const { h, q, cancel } = await open()
    expect(h.wire.hasRunningExecution).toBe(false)
    expect(await crons(q, RECURRING, once(Date.now() + 5_000))).toEqual({})
    expect(h.wire.hasRunningExecution).toBe(true)
    await crons(q)
    expect(h.wire.hasRunningExecution).toBe(false)
    await crons(q, RECURRING)
    // Nothing runs, so there is nothing to interrupt.
    cancel()
    expect(h.wire.hasRunningExecution).toBe(false)
    expect(q.interrupts).toEqual([])
  })

  it.each([
    ['one that fires once', () => [once(Date.now())], false],
    ['one that fires once, its time not said', () => [once()], false],
    ['another due later', () => [once(Date.now()), once(Date.now() + 3_600_000)], true],
    ['a recurring one', () => [RECURRING], true],
  ])('after the turn it woke failed: %s', async (_, timers, pending) => {
    const { h, q, sessionId } = await open()
    await crons(q, ...timers())
    q.out.push(state('running'))
    q.out.push({
      type: 'command_lifecycle',
      state: 'started',
      command_uuid: randomUUID(),
      wakeup_source: 'loop_wakeup',
      session_id: sessionId,
    })
    await tick()
    q.out.push(result({ is_error: true, result: 'API Error: 500' }))
    await expect(h.own[0]!.done).rejects.toThrow('API Error')
    expect(h.wire.hasRunningExecution).toBe(pending)
  })

  it('that never fire stop counting once their time is past', async () => {
    const { h, q } = await open()
    await crons(q, once(Date.now() - 120_000))
    expect(h.wire.hasRunningExecution).toBe(false)
  })
})
