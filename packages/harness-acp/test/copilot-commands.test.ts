import { describe, expect, it } from 'vitest'
import { fakeAgent, settled } from './helpers/fake-bridge.ts'
import { storedState, writeStoredState } from './helpers/stored.ts'

const MODES = 'https://agentclientprotocol.com/protocol/session-modes'
const [AGENT, PLAN, AUTOPILOT] = ['agent', 'plan', 'autopilot'].map(mode => `${MODES}#${mode}`) as [string, string, string]
const LISTED = ['compact', 'cwd', 'mcp', 'model', 'plan', 'plugin', 'remote', 'rename', 'sandbox', 'session', 'share', 'skills', 'memory']

const copilot = (env: Record<string, string> = {}) =>
  fakeAgent(
    {
      FAKE_ACP_CONFIG: 'options',
      FAKE_ACP_CAPS: 'load',
      FAKE_ACP_MODES: [AGENT, PLAN, AUTOPILOT].join(','),
      FAKE_ACP_INITIAL_MODE: AGENT,
      FAKE_ACP_COMMANDS: JSON.stringify([...LISTED, 'autopilot', 'add-dir'].map(name => ({ name }))),
      FAKE_ACP_SETUP_COMMANDS: '1',
      ...env,
    },
    {},
    { presetId: 'copilot' },
  )
type Fixture = Awaited<ReturnType<typeof copilot>>
const steps = (...list: unknown[]) => `steps ${JSON.stringify(list)}`
const mode = (currentModeId: string) => ({ update: { sessionUpdate: 'current_mode_update', currentModeId } })
/** The modes it was set to, in order, by whichever of ACP's two ways. */
const set = async (fixture: Fixture) =>
  (await fixture.log())
    .filter(entry => entry.event === 'recv' && ['session/set_mode', 'session/set_config_option'].includes(String(entry.method)))
    .map(entry => entry.params as { modeId?: string; value?: string })
    .map(params => params.modeId ?? params.value)
let requests = 0
const rid = () => `copilot-${++requests}`

describe('Copilot’s modes', () => {
  it('withholds the prompt when the session does not report its permission mode', async () => {
    const fixture = await copilot({ FAKE_ACP_MODES: '' })
    const bridge = await fixture.open()
    const id = await fixture.start(bridge, 'echo do not send')
    expect((await settled(bridge, id)).summary.status).toBe('failed')
    expect((await fixture.log()).some(entry => entry.method === 'session/prompt')).toBe(false)
  })

  it('offers working and planning, read back before every prompt, and never the one that approves everything', async () => {
    const fixture = await copilot()
    const bridge = await fixture.open()
    const id = await fixture.start(bridge, 'echo one')
    const detail = await settled(bridge, id)
    const option = detail.config?.find(item => item.category === 'mode')
    expect(option).toMatchObject({ currentValue: AGENT, options: [{ value: AGENT }, { value: PLAN }] })
    expect(detail.permission).toMatchObject({ readback: 'mode', expectedMode: AGENT })
    await bridge.setConfig!(id, option!.id, PLAN)
    await fixture.prompt(bridge, id, 'echo two')
    expect((await settled(bridge, id)).permission?.expectedMode).toBe(PLAN)
    await expect(bridge.setConfig!(id, option!.id, AUTOPILOT)).rejects.toMatchObject({ code: 'config-value-invalid' })
    const refused = await settled(bridge, await fixture.start(bridge, 'echo', { config: [{ configId: 'mode', value: AUTOPILOT }] }))
    expect(refused.summary.status).toBe('failed')
    expect(await set(fixture)).toEqual([PLAN])
  })

  it('goes on with a session stored before its modes were read', async () => {
    const fixture = await copilot()
    const before = await fixture.open()
    const id = await fixture.start(before, 'echo one')
    await settled(before, id)
    await before.close()
    const state = await storedState(fixture.dataDir)
    const stored = state.tasks[id]
    expect(stored.acp.expectedMode).toBeUndefined()
    stored.config = stored.config.filter((option: { category?: string }) => option.category !== 'mode')
    await writeStoredState(fixture.dataDir, state)
    const bridge = await fixture.open()
    await fixture.prompt(bridge, id, 'echo two')
    const detail = await settled(bridge, id)
    expect(detail.summary.status).toBe('idle')
    expect(detail.permission).toMatchObject({ readback: 'mode', expectedMode: AGENT })
    expect(detail.config?.find(item => item.category === 'mode')?.currentValue).toBe(AGENT)
  })

  it('stays in the mode of its own /plan until it leaves it, and never goes on in autopilot', async () => {
    const fixture = await copilot({
      FAKE_ACP_COMMAND_STEPS: JSON.stringify({ plan: [mode(PLAN), { say: 'planned' }], skills: [mode(AUTOPILOT), { wait: 200 }] }),
    })
    const bridge = await fixture.open()
    const id = await fixture.start(bridge, '/plan the parser')
    expect((await settled(bridge, id)).permission?.expectedMode).toBe(PLAN)
    await fixture.prompt(bridge, id, 'echo more')
    const planning = await settled(bridge, id)
    expect(planning.config?.find(item => item.category === 'mode')?.currentValue).toBe(PLAN)
    // It goes back to work once the plan is approved, which is no more than was chosen in Latch.
    await fixture.prompt(bridge, id, steps(mode(AGENT), { say: 'working' }))
    expect((await settled(bridge, id)).permission).toMatchObject({ expectedMode: AGENT })
    expect(await set(fixture)).toEqual([])
    await fixture.prompt(bridge, id, '/skills')
    expect((await settled(bridge, id)).summary.runOutcome).toBe('cancelled')
    await fixture.prompt(bridge, id, steps(mode(AUTOPILOT), { wait: 200 }))
    await settled(bridge, id)
    expect(await set(fixture)).toEqual([AGENT])
    await expect(bridge.prompt(id, 'again', rid())).rejects.toMatchObject({ code: 'permission-drift' })
  })
})

describe('Copilot’s own commands', () => {
  it('refuses the uses that widen, install, publish, delete or write settings, and sends the rest', async () => {
    const fixture = await copilot()
    const bridge = await fixture.open()
    const id = await fixture.start(bridge, 'echo one')
    expect((await settled(bridge, id)).commands?.map(command => command.name)).toEqual(LISTED)
    for (const [prompt, why] of [
      ['/autopilot on', 'mode'],
      ['/GOAL ship', 'mode'],
      ['/add-dir ../other', 'folders'],
      ['/cwd ../other', 'folders'],
      ['/cd ../other', 'folders'],
      ['/sandbox disable', 'mode'],
      ['/mcp add x', 'extensions'],
      ['/plugin install x', 'extensions'],
      ['/skills add ./x', 'extensions'],
      ['/session delete-all', 'session'],
      ['/sessions prune --older-than 1', 'session'],
      ['/share', 'publish'],
      ['/export gist', 'publish'],
      ['/remote on', 'publish'],
      ['/model gpt --global', 'settings'],
      ['/memory off', 'settings'],
      ['/init suppress', 'settings'],
      ['/delegate fix it', 'publish'],
      ['/worktree', 'folders'],
      ['/update', 'program'],
      ['/clear', 'terminal'],
      ['/undo', 'terminal'],
    ])
      await expect(bridge.prompt(id, prompt!, rid()), prompt).rejects.toMatchObject({ code: 'command-refused', details: { why } })
    for (const prompt of ['/cwd', '/sandbox status', '/mcp list', '/session info', '/share off', '/remote', '/model gpt', '/memory show']) {
      await fixture.prompt(bridge, id, prompt)
      expect((await settled(bridge, id)).summary.status, prompt).toBe('idle')
    }
  })
})
