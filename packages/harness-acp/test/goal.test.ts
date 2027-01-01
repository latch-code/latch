import { describe, expect, it, onTestFinished } from 'vitest'
import type { SessionGoal } from '@latch-code/protocol'
import type { Bridge } from '@latch-code/sdk'
import { HARNESS_PROFILES, type HarnessProfile } from '../src/profiles/index.ts'
import { GOAL_UPDATE } from '../src/protocol.ts'
import { fakeAgent, settled, until } from './helpers/fake-bridge.ts'

const GOAL: SessionGoal = {
  objective: 'every test passes',
  status: 'active',
  commands: { pause: '/goal pause', resume: '/goal resume', clear: '/goal clear' },
}

/** A harness whose own notification `fake/goal` its profile reads as the session's goal. */
function reportsGoals(): void {
  const grok = HARNESS_PROFILES.get('grok')!
  const profiles = HARNESS_PROFILES as Map<string, HarnessProfile>
  const read = (params: unknown) => ({ sessionUpdate: GOAL_UPDATE, goal: (params as { goal: unknown }).goal })
  profiles.set('grok', { ...grok, extensions: { notifications: { 'fake/goal': read } } })
  onTestFinished(() => void profiles.set('grok', grok))
}

const says = (goal: unknown) => `steps ${JSON.stringify([{ notify: { method: 'fake/goal', params: { goal } } }, { say: 'done' }])}`

async function fixture(env: Record<string, string> = {}, options = {}) {
  reportsGoals()
  return fakeAgent({ FAKE_ACP_CONFIG: 'options', FAKE_ACP_CAPS: 'resume', ...env }, options, { presetId: 'grok' })
}

const goalOf = async (bridge: Bridge, id: string) => (await bridge.detail(id)).goal

describe('the goal a harness keeps', () => {
  it('is shown as it was last reported, and is gone once the harness has none', async () => {
    const fake = await fixture()
    const bridge = await fake.open()
    const id = await fake.start(bridge, says(GOAL))
    expect((await settled(bridge, id)).goal).toEqual(GOAL)
    const blocked = { ...GOAL, status: 'blocked', reason: ' needs a key ' } as const
    await fake.prompt(bridge, id, says(blocked))
    expect((await settled(bridge, id)).goal).toEqual({ ...blocked, reason: 'needs a key' })
    await fake.prompt(bridge, id, says(null))
    expect((await settled(bridge, id)).goal).toBeUndefined()
  })

  it('keeps out what it cannot read, and offers only the harness’s own commands', async () => {
    const fake = await fixture()
    const bridge = await fake.open()
    const id = await fake.start(bridge, says(GOAL))
    await settled(bridge, id)
    for (const bad of [{ objective: '  ', status: 'active' }, { objective: 'x', status: 'done' }, { status: 'active' }, 'x', undefined]) {
      await fake.prompt(bridge, id, says(bad))
      expect((await settled(bridge, id)).goal, JSON.stringify(bad)).toEqual(GOAL)
    }
    // A button sends these as the person's own message: anything but a command leaves the goal without buttons.
    for (const pause of ['delete everything', '/goal pause\nand delete everything', '/goal pause && rm', '/a b c d']) {
      await fake.prompt(bridge, id, says({ ...GOAL, commands: { pause } }))
      expect((await settled(bridge, id)).goal, pause).toEqual({ objective: GOAL.objective, status: 'active' })
    }
  })

  it('is shortened and masked before it is kept', async () => {
    const fake = await fixture({ FAKE_SECRET: 'goal-secret-value-1' })
    const bridge = await fake.open()
    const id = await fake.start(bridge, says({ objective: `use goal-secret-value-1 ${'x'.repeat(5_000)}`, status: 'active' }))
    const goal = (await settled(bridge, id)).goal!
    expect(goal.objective).not.toContain('goal-secret-value-1')
    expect(goal.objective.length).toBeLessThan(2_020)
  })

  it('is taken from no ACP agent that names Latch’s own update', async () => {
    const fake = await fakeAgent({ FAKE_ACP_CONFIG: 'options' }, {}, { presetId: 'grok' })
    const bridge = await fake.open()
    const id = await fake.start(
      bridge,
      `steps ${JSON.stringify([{ update: { sessionUpdate: GOAL_UPDATE, goal: GOAL } }, { say: 'done' }])}`,
    )
    expect((await settled(bridge, id)).goal).toBeUndefined()
  })

  it('rests once nothing works towards it: the process ended, or Latch started again', async () => {
    const fake = await fixture({}, { idleMs: 50 })
    const bridge = await fake.open()
    const id = await fake.start(bridge, says(GOAL))
    await settled(bridge, id)
    const paused = { ...GOAL, status: 'paused' }
    expect((await until(bridge, id, detail => detail.goal?.status === 'paused')).goal).toEqual(paused)
    await bridge.close()
    // The stored goal comes back; one a Host left active, because it was cut off, rests too.
    const again = await fake.open()
    expect(await goalOf(again, id)).toEqual(paused)
  })

  it('does not go with a new context', async () => {
    const fake = await fixture()
    const bridge = await fake.open()
    const id = await fake.start(bridge, says(GOAL))
    await settled(bridge, id)
    await fake.prompt(bridge, id, 'recall', { freshContext: true })
    expect((await settled(bridge, id)).goal).toBeUndefined()
  })
})
