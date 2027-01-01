import { afterEach, describe, expect, it } from 'vitest'
import { CARRY_METHOD, FORK_METHOD, GOAL_META, GOAL_UPDATE } from '../src/protocol.ts'
import { ForkRefused, type OwnTurn } from '../src/wires/types.ts'
import { setCodexStopLimits } from '../src/wires/codex.ts'
import { codexHome, waitFor, type Update } from './helpers/codex-wire.ts'

afterEach(() => setCodexStopLimits(undefined))

/** What the session was told of the goal, from the first one on. */
const statuses = (updates: Update[]) => {
  const all = updates
    .filter(update => update.sessionUpdate === GOAL_UPDATE)
    .map(update => (update.goal as { status: string } | null)?.status ?? null)
  return all.slice(all.findIndex(status => status !== null))
}
const goalTurns = async (home: Awaited<ReturnType<typeof codexHome>>) => (await home.log()).filter(entry => entry.event === 'goal-turn')

describe('a goal of Codex’s', () => {
  it('is one run over every turn Codex begins for it, and ends with the goal', async () => {
    const home = await codexHome({ FAKE_CODEX_GOAL_TURNS: '3' })
    const codex = await home.start()
    await codex.open()
    await expect(codex.prompt('/goal echo a step')).resolves.toMatchObject({ stopReason: 'end_turn' })
    expect(await goalTurns(home)).toHaveLength(3)
    expect(codex.text().match(/a step/gu)).toHaveLength(3)
    expect(statuses(codex.updates)).toEqual(['active', 'complete'])
    expect((await home.sent('thread/goal/set')).map(entry => entry.params)).toEqual([
      { threadId: codex.sessionId, origin: 'user', objective: 'echo a step', status: 'active' },
    ])
    expect(await home.sent('turn/start')).toHaveLength(0)
  })

  it('settles the run when Codex begins no turn, after setting the goal once more', async () => {
    setCodexStopLimits({ goalMs: 40 })
    const home = await codexHome({ FAKE_CODEX_GOALS: 'idle' })
    const codex = await home.start()
    await codex.open()
    await expect(codex.prompt('/goal echo a step')).resolves.toMatchObject({ stopReason: 'end_turn' })
    expect(await home.order('thread/goal/set', 'thread/goal/clear')).toEqual(['thread/goal/set', 'thread/goal/clear', 'thread/goal/set'])
    expect(statuses(codex.updates)).toEqual(['active'])
  })

  it('is paused by a stop before the turn is interrupted, and goes on when it is resumed', async () => {
    const home = await codexHome()
    const codex = await home.start()
    await codex.open()
    const run = codex.prompt('/goal sleep')
    await waitFor(async () => expect(await goalTurns(home)).toHaveLength(1))
    codex.cancel()
    await expect(run).resolves.toMatchObject({ stopReason: 'cancelled' })
    expect(statuses(codex.updates)).toEqual(['active', 'paused'])
    expect(await home.order('thread/goal/set', 'turn/interrupt')).toEqual(['thread/goal/set', 'thread/goal/set', 'turn/interrupt'])
    const again = codex.prompt('/goal resume')
    await waitFor(async () => expect(await goalTurns(home)).toHaveLength(2))
    codex.cancel()
    await again
    expect(statuses(codex.updates)).toEqual(['active', 'paused', 'active', 'paused'])
  })

  it('takes /goal, /goal pause and /goal clear in a running turn, and leaves another goal to the next prompt', async () => {
    const home = await codexHome({ FAKE_CODEX_GOAL_TURNS: '100' })
    const codex = await home.start()
    await codex.open()
    const run = codex.prompt('/goal progress')
    await waitFor(async () => expect((await goalTurns(home)).length).toBeGreaterThan(1))
    await expect(codex.steer('/goal')).resolves.toEqual({ outcome: 'injected' })
    expect(codex.lines()).toEqual(['目标进行中\nprogress'])
    await expect(codex.steer('/goal something else')).resolves.toEqual({ outcome: 'promptRequired' })
    await expect(codex.steer('/goal resume')).resolves.toEqual({ outcome: 'promptRequired' })
    await expect(codex.steer('/goal pause')).resolves.toEqual({ outcome: 'injected' })
    await expect(run).resolves.toMatchObject({ stopReason: 'end_turn' })
    const turns = (await goalTurns(home)).length
    await expect(codex.prompt('/goal clear')).resolves.toEqual({ stopReason: 'end_turn' })
    await codex.prompt('echo on')
    expect(await goalTurns(home)).toHaveLength(turns)
    expect(statuses(codex.updates)).toEqual(['active', 'paused', null])
    expect(await home.sent('turn/interrupt')).toHaveLength(0)
  })

  it('runs its next turns on what was chosen meanwhile', async () => {
    const home = await codexHome({ FAKE_CODEX_GOAL_TURNS: '100' })
    const codex = await home.start()
    await codex.open()
    await codex.choose('mode', 'workspace-write')
    const run = codex.prompt('/goal progress')
    await waitFor(async () => expect(await goalTurns(home)).toHaveLength(1))
    await codex.choose('mode', 'read-only')
    await waitFor(async () => expect(await goalTurns(home)).toHaveLength(2))
    codex.cancel()
    await run
    expect((await goalTurns(home)).slice(0, 2).map(entry => (entry.policy!.sandboxPolicy as { type: string }).type)).toEqual([
      'workspaceWrite',
      'readOnly',
    ])
  })

  it('rests when a change of settings cannot reach its next turns', async () => {
    const home = await codexHome({ FAKE_CODEX_GOAL_TURNS: '100', FAKE_CODEX_SETTINGS: 'none' })
    const codex = await home.start()
    await codex.open()
    const run = codex.prompt('/goal progress')
    await waitFor(async () => expect(await goalTurns(home)).toHaveLength(1))
    await codex.choose('mode', 'workspace-write')
    await expect(run).resolves.toMatchObject({ stopReason: 'end_turn' })
    expect(statuses(codex.updates)).toEqual(['active', 'paused'])
    expect(await goalTurns(home)).toHaveLength(1)
  })

  it('is blocked by a turn that failed, and so is the run', async () => {
    const home = await codexHome()
    const codex = await home.start()
    await codex.open()
    await expect(codex.prompt('/goal fail')).rejects.toThrow('The model service failed')
    expect(await goalTurns(home)).toHaveLength(1)
    expect(statuses(codex.updates)).toEqual(['active', 'blocked'])
  })

  it('refuses what Codex would not carry out', async () => {
    const home = await codexHome({ FAKE_CODEX_COLLABORATION: '1' })
    const codex = await home.start()
    await codex.open()
    await expect(codex.prompt('/goal resume')).rejects.toThrow('没有目标可以继续')
    await expect(codex.prompt(`/goal ${'x'.repeat(4_001)}`)).rejects.toThrow('目标最多 4000 字')
    await codex.prompt('/plan')
    await expect(codex.prompt('/goal echo a step')).rejects.toThrow('规划模式')
    expect(await home.sent('thread/goal/set')).toHaveLength(0)

    const without = await home.start({ FAKE_CODEX_GOALS: 'off' })
    await without.open()
    await expect(without.prompt('/goal echo a step')).rejects.toThrow('这个 Codex 不支持 /goal')
    await expect(without.prompt('/goal')).rejects.toThrow('这个 Codex 不支持 /goal')
    await expect(without.prompt('echo on')).resolves.toMatchObject({ stopReason: 'end_turn' })
  })

  describe('that was active when its process ended', () => {
    async function interrupted() {
      const home = await codexHome()
      const codex = await home.start()
      await codex.open()
      await codex.prompt('echo hello')
      const run = codex.prompt('/goal sleep').catch(() => {})
      await waitFor(async () => expect(await goalTurns(home)).toHaveLength(1))
      await codex.wire.stop('kill', 100)
      await run
      return { home, sessionId: codex.sessionId }
    }

    it('is paused before the thread is resumed, and shown so', async () => {
      const { home, sessionId } = await interrupted()
      const before = (await home.log()).length
      const codex = await home.start()
      const answer = await codex.open('session/resume', { sessionId })
      expect(answer._meta?.[GOAL_META]).toMatchObject({ objective: 'sleep', status: 'paused' })
      const since = (await home.log()).slice(before).flatMap(entry => (entry.event === 'recv' ? [entry.method] : []))
      expect(since.filter(method => method?.startsWith('thread/goal/') || method === 'thread/resume')).toEqual([
        'thread/goal/get',
        'thread/goal/set',
        'thread/resume',
      ])
      await codex.prompt('echo on')
      expect(await goalTurns(home)).toHaveLength(1)
    })

    it('leaves the session closed when it cannot be paused', async () => {
      const { home, sessionId } = await interrupted()
      const codex = await home.start({ FAKE_CODEX_GOALS: 'stuck' })
      await expect(codex.open('session/resume', { sessionId })).rejects.toThrow('没有暂停')
      expect(await home.sent('thread/resume')).toHaveLength(1)
      expect(await goalTurns(home)).toHaveLength(1)
    })

    it('comes with a fork, resting there until it is resumed', async () => {
      setCodexStopLimits({ goalMs: 40 })
      const { home, sessionId } = await interrupted()
      const codex = await home.start()
      const answer = await codex.open(CARRY_METHOD, { sessionId })
      expect(answer._meta?.[GOAL_META]).toMatchObject({ status: 'paused' })
      expect((await home.sent('thread/fork')).at(-1)?.params).toMatchObject({ deferGoalContinuation: true })
      expect(await goalTurns(home)).toHaveLength(1)
      const run = codex.prompt('/goal resume')
      await waitFor(async () => expect(await goalTurns(home)).toHaveLength(2))
      codex.cancel()
      await expect(run).resolves.toMatchObject({ stopReason: 'cancelled' })
      expect(statuses(codex.updates).at(-1)).toBe('paused')
    })
  })

  it('refuses a fork at a message whose goal turns would come with it', async () => {
    const home = await codexHome({ FAKE_CODEX_VERSION: '0.180.0' })
    const codex = await home.start()
    await codex.open()
    const { sessionId } = codex
    const marked = (text: string, messageId: string) =>
      codex.wire.request('session/prompt', { sessionId, prompt: [{ type: 'text', text }] }, 5_000, undefined, undefined, { messageId })
    await marked('echo one', 'message-1')
    await codex.prompt('/goal echo a step')
    await marked('echo two', 'message-2')
    const fork = await home.start()
    await expect(fork.open(FORK_METHOD, { sessionId, through: 'message-1' })).rejects.toThrow(
      new ForkRefused('这一轮之后，它又为目标推进了几轮'),
    )
    await expect(fork.open(FORK_METHOD, { sessionId, through: 'message-2' })).resolves.toMatchObject({ sessionId: expect.any(String) })
  })

  describe('that goes on while no run is open', () => {
    it('is a run of its own once Latch takes it', async () => {
      const taken: OwnTurn[] = []
      const home = await codexHome()
      const codex = await home.start({}, { ownTurn: async (_session, turn) => taken.push(turn) > 0 })
      await codex.open()
      await codex.outside('thread/goal/set', { objective: 'echo a step', status: 'active' })
      await waitFor(() => expect(taken).toHaveLength(1))
      expect(taken[0]!.cause).toBe('goal')
      await expect(taken[0]!.done).resolves.toMatchObject({ stopReason: 'end_turn' })
      expect(codex.text().match(/a step/gu)).toHaveLength(2)
      expect(taken).toHaveLength(1)
    })

    it('is paused and stopped when Latch does not take it, asking and reporting nothing', async () => {
      const asked: string[] = []
      const home = await codexHome()
      const codex = await home.start(
        {},
        {
          ownTurn: async () => false,
          request: async method => {
            asked.push(method)
            return { outcome: { outcome: 'selected', optionId: 'accept' } }
          },
        },
      )
      await codex.open()
      await codex.outside('thread/goal/set', { objective: 'sleep late', status: 'active' })
      await waitFor(async () => expect(await home.sent('turn/interrupt')).toHaveLength(1))
      await expect(codex.prompt('echo on')).resolves.toMatchObject({ stopReason: 'end_turn' })
      expect((await home.log()).filter(entry => entry.event === 'answered')).toMatchObject([
        { method: 'late', answer: { decision: 'cancel' } },
      ])
      expect(asked).toEqual([])
      expect(codex.text()).toBe('echo: echo on')
      expect(codex.of('tool_call')).toEqual([])
      expect(statuses(codex.updates).at(-1)).toBe('paused')
      expect(codex.wire.hasRunningExecution).toBe(false)
    })

    it('is stopped when the turn was on its way as the goal was paused', async () => {
      const home = await codexHome()
      const codex = await home.start({}, { ownTurn: async () => true })
      await codex.open()
      const run = codex.prompt('/goal sleep')
      await waitFor(async () => expect(await goalTurns(home)).toHaveLength(1))
      codex.cancel()
      await run
      codex.report('turn/started', { turn: { id: 'turn-late' } })
      await waitFor(async () => expect((await home.sent('turn/interrupt')).at(-1)?.params?.turnId).toBe('turn-late'))
      expect(codex.wire.hasRunningExecution).toBe(true)
      codex.report('turn/completed', { turn: { id: 'turn-late', status: 'interrupted' } })
      expect(codex.wire.hasRunningExecution).toBe(false)
    })

    it('ends with the process when Codex does not stop it', async () => {
      setCodexStopLimits({ unaskedMs: 100 })
      let exited = false
      const home = await codexHome({ FAKE_CODEX_INTERRUPT_NEVER: '1' })
      const codex = await home.start({}, { ownTurn: async () => false, exit: () => void (exited = true) })
      await codex.open()
      await codex.outside('thread/goal/set', { objective: 'sleep', status: 'active' })
      await waitFor(() => expect(exited).toBe(true))
    })
  })
})
