import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { GOAL_META, GOAL_UPDATE } from '../src/protocol.ts'
import { goalControl, sessionGoalOf } from '../src/wires/opencode-goal.ts'
import type { OwnTurn } from '../src/wires/types.ts'
import { beginSteerableTurn, cleanUp, promptOf, started, type Fake } from './helpers/fake-opencode.ts'

afterEach(cleanUp)

type Started = Awaited<ReturnType<typeof started>>

const COMMANDS = [{ name: 'goal', description: 'keep working until an objective is met [pause|resume|clear]' }, { name: 'review' }]
const withGoal = (fake: Fake) => void fake.routes.set('GET /api/command', () => ({ body: { data: COMMANDS } }))
const goal = (status: string, more: Record<string, unknown> = {}) => ({
  id: 'g1',
  objective: 'Ship it',
  status,
  rounds: 0,
  maxRounds: 50,
  ...more,
})

const commandsSent = (fake: Fake) =>
  fake.seen.filter(item => item.method === 'POST' && item.path.endsWith('/command')).map(item => (item.body as { text: string }).text)
const goalsOf = ({ updates }: Started) =>
  updates.filter(item => item.update.sessionUpdate === GOAL_UPDATE).map(item => item.update.goal as Record<string, unknown> | null)
const textOf = ({ updates }: Started) =>
  updates
    .flatMap(item => (item.update.sessionUpdate === 'agent_message_chunk' ? [(item.update.content as { text: string }).text] : []))
    .join('')

function wake(fake: Fake, sessionID: string, source: string, inboxID: string, text: string) {
  fake.emit('session.inbox.enqueued', { sessionID, inboxID, item: { type: 'synthetic', payload: { metadata: { source } } } })
  fake.emit('session.execution.started', { sessionID })
  fake.emit('session.inbox.delivered', { sessionID, inboxID })
  fake.emit('session.text.delta', { sessionID, assistantMessageID: `m_${inboxID}`, ordinal: 0, delta: text })
}

/** `/goal` typed, its first round done, a shell it started still running in the background. */
async function waitingGoal(ownTurn?: (sessionId: string, turn: OwnTurn) => Promise<boolean>) {
  const opened = await started(undefined, withGoal, ownTurn ? { ownTurn } : {})
  const { fake, wire, created } = opened
  const sessionID = created.sessionId
  let jobs: unknown[] = [{ kind: 'shell', id: 'sh_1', sessionID, status: 'running' }]
  fake.routes.set('GET /api/experimental/job', () => ({ body: { data: jobs } }))
  fake.routes.set(`GET /api/session/${sessionID}/message`, () => ({
    body: { data: commandsSent(fake).length ? [{ id: 'msg_1', type: 'synthetic', metadata: { source: 'goal' } }] : [] },
  }))
  const answers: unknown[] = []
  const turn = wire.request('session/prompt', { sessionId: sessionID, prompt: [{ type: 'text', text: '/goal Ship it' }] })
  void turn.then(
    result => answers.push(result),
    error => answers.push(error),
  )
  await vi.waitFor(() => expect(commandsSent(fake)).toEqual(['Ship it']))
  fake.emit('rpc.opencode.goal.changed', { sessionID, goal: goal('active') })
  wake(fake, sessionID, 'goal', 'msg_1', 'one ')
  fake.emit('experimental.job.updated', { info: jobs[0] })
  fake.emit('session.execution.succeeded', { sessionID })
  await vi.waitFor(() => expect(fake.seen.some(item => item.path.startsWith('/api/experimental/job?'))).toBe(true))
  await new Promise(resolve => setTimeout(resolve, 100))
  expect(answers).toEqual([])
  return {
    ...opened,
    sessionID,
    turn,
    endJob() {
      jobs = []
      fake.emit('experimental.job.updated', { info: { kind: 'shell', id: 'sh_1', sessionID, status: 'completed' } })
    },
  }
}

describe('OpenCode’s /goal', () => {
  it('is one turn from the command to the end of its last run, with waits for background work between', async () => {
    const ownTurn = vi.fn(async () => true)
    const opened = await waitingGoal(ownTurn)
    const { fake, sessionID, turn } = opened
    opened.endJob()
    wake(fake, sessionID, 'shell', 'msg_2', 'two')
    fake.emit('rpc.opencode.goal.changed', { sessionID, goal: goal('complete', { reason: 'All tests pass' }) })
    fake.emit('session.execution.succeeded', { sessionID })
    await expect(turn).resolves.toMatchObject({ stopReason: 'end_turn' })
    expect(textOf(opened)).toBe('one two')
    expect(ownTurn).not.toHaveBeenCalled()
    expect(goalsOf(opened)).toEqual([
      { objective: 'Ship it', status: 'active', commands: { pause: '/goal pause', clear: '/goal clear' } },
      { objective: 'Ship it', status: 'complete', reason: 'All tests pass', commands: { clear: '/goal clear' } },
    ])
  })

  it('does not hold the turn for a goal nothing will wake', async () => {
    const { fake, wire, created } = await started(undefined, withGoal)
    const sessionID = created.sessionId
    const { turn } = await beginSteerableTurn(fake, wire, sessionID, 'x')
    fake.emit('rpc.opencode.goal.changed', { sessionID, goal: goal('active') })
    fake.emit('session.execution.succeeded', { sessionID })
    await expect(turn).resolves.toMatchObject({ stopReason: 'end_turn' })
  })

  it('ends the waiting turn when the goal is paused, and when the work it waits for wakes nothing', async () => {
    const paused = await waitingGoal()
    paused.fake.emit('rpc.opencode.goal.changed', { sessionID: paused.sessionID, goal: goal('paused', { reason: 'Paused by the user' }) })
    await expect(paused.turn).resolves.toMatchObject({ stopReason: 'end_turn' })
    const silent = await waitingGoal()
    silent.endJob()
    await expect(silent.turn).resolves.toMatchObject({ stopReason: 'end_turn' })
  })

  it('pauses a waiting goal with a stop, and lets nothing go on after it', async () => {
    const ownTurn = vi.fn(async () => false)
    const { fake, wire, sessionID, turn } = await waitingGoal(ownTurn)
    expect(wire.hasRunningExecution).toBe(true)
    wire.notify('session/cancel', { sessionId: sessionID })
    await expect(turn).resolves.toMatchObject({ stopReason: 'cancelled' })
    expect(commandsSent(fake)).toEqual(['Ship it', 'pause'])
    // What still runs in the background no longer keeps the process.
    expect(wire.hasRunningExecution).toBe(false)
    const interrupts = () => fake.seen.filter(item => item.path.endsWith('/interrupt')).length
    const before = interrupts()
    wake(fake, sessionID, 'shell', 'msg_2', 'late')
    await vi.waitFor(() => expect(interrupts()).toBe(before + 1))
  })

  it('pauses the goal also when its run ends while the stop is on its way', async () => {
    const { fake, wire, created } = await started(undefined, withGoal)
    const sessionID = created.sessionId
    const { turn } = await beginSteerableTurn(fake, wire, sessionID, 'x')
    fake.emit('rpc.opencode.goal.changed', { sessionID, goal: goal('active') })
    await wire.request('_session/steering', { sessionId: sessionID, prompt: [{ type: 'text', text: 'more' }] }, 5_000)
    const item = (promptOf(fake).body as { id: string }).id
    fake.routes.set(`DELETE /api/session/${sessionID}/inbox/${item}`, () => {
      fake.emit('session.execution.succeeded', { sessionID })
      return { status: 204, replyAfter: new Promise(resolve => setTimeout(resolve, 100)) }
    })
    wire.notify('session/cancel', { sessionId: sessionID })
    await turn
    await vi.waitFor(() => expect(commandsSent(fake)).toEqual(['pause']))
  })

  it('goes on at once with what is added while it waits', async () => {
    const { fake, wire, sessionID, turn } = await waitingGoal()
    const added = wire.request('_session/steering', { sessionId: sessionID, prompt: [{ type: 'text', text: 'also this' }] }, 5_000)
    await expect(added).resolves.toEqual({ outcome: 'injected' })
    expect(promptOf(fake).body).toMatchObject({ text: 'also this', resume: true })
    const inboxID = (promptOf(fake).body as { id: string }).id
    fake.emit('session.execution.started', { sessionID })
    fake.emit('session.inbox.delivered', { sessionID, inboxID })
    fake.emit('rpc.opencode.goal.changed', { sessionID, goal: null })
    fake.emit('session.execution.succeeded', { sessionID })
    await expect(turn).resolves.toMatchObject({ stopReason: 'end_turn' })
  })

  it('takes pause and clear during a run, and leaves any other words for a turn of their own', async () => {
    const opened = await started(undefined, withGoal)
    const { fake, wire, created } = opened
    const sessionID = created.sessionId
    expect([wire.steerCommands?.has('goal'), wire.idleCommands?.has('goal'), wire.commandsWithoutContext?.has('goal')]).toEqual([
      true,
      false,
      true,
    ])
    const { turn } = await beginSteerableTurn(fake, wire, sessionID, 'x')
    const steer = (text: string) => wire.request('_session/steering', { sessionId: sessionID, prompt: [{ type: 'text', text }] }, 5_000)
    await expect(steer('/goal "Pause"')).resolves.toEqual({ outcome: 'injected' })
    await expect(steer('/goal clear')).resolves.toEqual({ outcome: 'injected' })
    for (const text of ['/goal resume', '/goal clear the table', '/goal'])
      await expect(steer(text)).resolves.toEqual({ outcome: 'promptRequired' })
    expect(commandsSent(fake)).toEqual(['pause', 'clear'])
    fake.routes.set(`POST /api/session/${sessionID}/command`, () => ({
      status: 500,
      body: { _tag: 'CommandExecutionError', command: 'goal', message: 'No goal is set.' },
    }))
    await expect(steer('/goal clear')).rejects.toThrow('No goal is set.')
    fake.emit('session.execution.succeeded', { sessionID })
    await turn
  })

  it('offers no buttons for a goal when the command of that name is the person’s own', async () => {
    const opened = await started(undefined, fake => {
      withGoal(fake)
      fake.routes.set('GET /api/config', () => ({ body: [{ type: 'document', info: { commands: { goal: { template: 'x' } } } }] }))
    })
    const { fake, wire, created } = opened
    expect([wire.steerCommands?.has('goal'), wire.idleCommands?.has('goal')]).toEqual([false, true])
    fake.emit('rpc.opencode.goal.changed', { sessionID: created.sessionId, goal: goal('active') })
    await vi.waitFor(() => expect(goalsOf(opened)).toEqual([{ objective: 'Ship it', status: 'active' }]))
  })

  it('reads the goal a session is opened with; one left over from another process rests', async () => {
    const { fake, wire, cwd, created } = await started(undefined, withGoal)
    let stored: unknown = goal('active')
    const asked: unknown[] = []
    fake.routes.set('POST /api/rpc/opencode.goal/get', body => {
      asked.push(body)
      return { body: { output: stored } }
    })
    const resume = async () =>
      (
        (await wire.request('session/resume', { sessionId: created.sessionId, cwd, mcpServers: [] }, 5_000)) as {
          _meta?: Record<string, unknown>
        }
      )._meta
    expect(await resume()).toEqual({
      [GOAL_META]: { objective: 'Ship it', status: 'paused', commands: { resume: '/goal resume', clear: '/goal clear' } },
    })
    expect(asked).toEqual([{ input: { sessionID: created.sessionId } }])
    stored = null
    expect(await resume()).toBeUndefined()
  })

  it('says why a goal stopped, and that it reached its limit', () => {
    const of = (reason: string) => sessionGoalOf(goal('paused', { reason }), { controlled: false })
    expect(of('Stopped by the user')).toEqual({ objective: 'Ship it', status: 'paused' })
    expect(of('Reached the limit of 50 rounds')).toEqual({ objective: 'Ship it', status: 'limited', reason: '已到 50 轮上限' })
    expect(of('Not making progress: $1 is missing')).toMatchObject({ reason: '没有进展：$1 is missing' })
    expect(of('Needs a login')).toMatchObject({ reason: 'Needs a login' })
    expect(sessionGoalOf({ objective: 'x', status: 'odd' }, { controlled: true })).toBeUndefined()
    expect(['“Pause”', "'clear'", ' RESUME ', 'pause it'].map(goalControl)).toEqual(['pause', 'clear', 'resume', undefined])
  })
})

describe('runs OpenCode begins by itself', () => {
  it('hands over the run a background command wakes, reported and ended like a prompt’s', async () => {
    const turns: OwnTurn[] = []
    const opened = await started(undefined, undefined, {
      ownTurn: async (_, turn) => {
        turns.push(turn)
        return true
      },
    })
    const { fake, created } = opened
    const sessionID = created.sessionId
    wake(fake, sessionID, 'shell', 'msg_n', 'finished')
    await vi.waitFor(() => expect(turns.map(turn => turn.cause)).toEqual(['background']))
    fake.emit('session.execution.succeeded', { sessionID })
    await expect(turns[0]!.done).resolves.toMatchObject({ stopReason: 'end_turn' })
    expect(textOf(opened)).toBe('finished')
    // The next one is told by what woke it, not by what woke the one before.
    wake(fake, sessionID, 'goal', 'msg_g', ' again')
    await vi.waitFor(() => expect(turns.map(turn => turn.cause)).toEqual(['background', 'goal']))
    fake.emit('session.execution.failed', { sessionID, error: { type: 'provider.error', message: 'model is gone' } })
    await expect(turns[1]!.done).rejects.toThrow('model is gone')
  })

  it('announces a run before it reports anything of it, and says nothing more once Latch does not take it', async () => {
    const reported: number[] = []
    let shown = () => 0
    const opened = await started(undefined, undefined, {
      ownTurn: async () => {
        reported.push(shown())
        await new Promise(resolve => setTimeout(resolve, 50))
        return false
      },
    })
    const { fake, created, updates } = opened
    const sessionID = created.sessionId
    const before = updates.length
    shown = () => updates.length - before
    wake(fake, sessionID, 'shell', 'msg_n', 'early')
    // The runtime keeps these with the question, and drops them with its answer.
    await vi.waitFor(() => expect(textOf(opened)).toBe('early'))
    expect(reported).toEqual([0])
    await vi.waitFor(() => expect(fake.seen.some(item => item.path.endsWith('/interrupt'))).toBe(true))
    fake.emit('session.text.delta', { sessionID, assistantMessageID: 'm_late', ordinal: 0, delta: 'late' })
    fake.emit('session.created', { sessionID: 'ses_kid', parentID: sessionID })
    fake.emit('session.execution.started', { sessionID: 'ses_kid' })
    fake.emit('session.text.delta', { sessionID: 'ses_kid', assistantMessageID: 'm_kid', ordinal: 0, delta: 'kid' })
    fake.emit('session.execution.interrupted', { sessionID, reason: 'user' })
    await new Promise(resolve => setTimeout(resolve, 100))
    expect(textOf(opened)).toBe('early')
  })

  it('stops one Latch does not take, shows nothing of it, and sends a prompt only once it has ended', async () => {
    const opened = await started(undefined, undefined, { ownTurn: async () => false })
    const { fake, wire, created } = opened
    const sessionID = created.sessionId
    fake.routes.set('GET /api/session/active', () => ({ body: { data: { [sessionID]: {} } } }))
    fake.emit('session.inbox.enqueued', { sessionID, inboxID: 'msg_n', item: { type: 'synthetic', payload: {} } })
    fake.emit('session.execution.started', { sessionID })
    await vi.waitFor(() => expect(fake.seen.some(item => item.path === `/api/session/${sessionID}/interrupt`)).toBe(true))
    fake.emit('session.text.delta', { sessionID, assistantMessageID: 'm', ordinal: 0, delta: 'unwanted' })
    const turn = wire.request('session/prompt', { sessionId: sessionID, prompt: [{ type: 'text', text: 'mine' }] })
    await new Promise(resolve => setTimeout(resolve, 100))
    expect(promptOf(fake)).toBeUndefined()
    fake.emit('session.execution.interrupted', { sessionID, reason: 'user' })
    await vi.waitFor(() => expect(promptOf(fake).body).toMatchObject({ text: 'mine' }))
    fake.emit('session.inbox.delivered', { sessionID, inboxID: (promptOf(fake).body as { id: string }).id })
    fake.emit('session.execution.succeeded', { sessionID })
    await expect(turn).resolves.toMatchObject({ stopReason: 'end_turn' })
    expect(textOf(opened)).toBe('')
  })

  it('ends the server when a run Latch does not take goes on after its stop, and only then', async () => {
    const refused = async (active: (sessionID: string) => unknown) => {
      const opened = await started(undefined, undefined, { ownTurn: async () => false })
      const { fake, wire, created } = opened
      const sessionID = created.sessionId
      fake.routes.set('GET /api/session/active', () => ({ body: { data: active(sessionID) } }))
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      wake(fake, sessionID, 'shell', 'msg_n', 'x')
      await vi.waitFor(() => expect(fake.seen.some(item => item.path.endsWith('/interrupt'))).toBe(true))
      const asked = () => fake.seen.filter(item => item.path === '/api/session/active').length
      const before = asked()
      await vi.advanceTimersByTimeAsync(9_000)
      expect(asked()).toBe(before)
      await vi.advanceTimersByTimeAsync(1_000)
      vi.useRealTimers()
      await vi.waitFor(() => expect(asked()).toBe(before + 1))
      return { ...opened, sessionID }
    }
    onTestFinished(() => void vi.useRealTimers())
    const runs = await refused(sessionID => ({ [sessionID]: {} }))
    await vi.waitFor(() => expect(runs.wire.closed).toBe(true))

    // Its end was only never said: the server stays, and the session is free again.
    const over = await refused(() => ({}))
    const { turn } = await beginSteerableTurn(over.fake, over.wire, over.sessionID, 'mine')
    over.fake.emit('session.execution.succeeded', { sessionID: over.sessionID })
    await expect(turn).resolves.toMatchObject({ stopReason: 'end_turn' })
    expect(over.wire.closed).toBe(false)
  })

  it('holds a stop that comes while a prompt still waits for such a run to end', async () => {
    const { fake, wire, created } = await started(undefined, undefined, { ownTurn: async () => false })
    const sessionID = created.sessionId
    wake(fake, sessionID, 'shell', 'msg_n', 'x')
    await vi.waitFor(() => expect(fake.seen.some(item => item.path.endsWith('/interrupt'))).toBe(true))
    const turn = wire.request('session/prompt', { sessionId: sessionID, prompt: [{ type: 'text', text: 'mine' }] })
    wire.notify('session/cancel', { sessionId: sessionID })
    fake.emit('session.execution.interrupted', { sessionID, reason: 'user' })
    await expect(turn).resolves.toMatchObject({ stopReason: 'cancelled' })
    expect(promptOf(fake)).toBeUndefined()
  })

  it('takes a run that finds nothing to do for none', async () => {
    const ownTurn = vi.fn(async () => true)
    const { fake, wire, created } = await started(undefined, undefined, { ownTurn })
    const sessionID = created.sessionId
    fake.emit('session.execution.started', { sessionID })
    fake.emit('session.execution.succeeded', { sessionID })
    const { turn } = await beginSteerableTurn(fake, wire, sessionID, 'x')
    fake.emit('session.execution.succeeded', { sessionID })
    await turn
    expect(ownTurn).not.toHaveBeenCalled()
    // One that does something is one, also when nothing said what woke it.
    fake.emit('session.execution.started', { sessionID })
    fake.emit('session.step.started', { sessionID })
    await vi.waitFor(() => expect(ownTurn).toHaveBeenCalledWith(sessionID, expect.objectContaining({ cause: 'other' })))
  })
})
