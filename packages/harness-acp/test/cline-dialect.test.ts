import { expect, it, vi } from 'vitest'
import type { AcpAgentOptions } from '../src/index.ts'
import { fakeAgent, settled, systemText, until } from './helpers/fake-bridge.ts'

const open = async (env: Record<string, string> = {}, options: AcpAgentOptions = {}) => {
  const fixture = await fakeAgent(
    {
      FAKE_ACP_CONFIG: 'options',
      FAKE_ACP_CAPS: 'load',
      FAKE_ACP_MODES: 'act,plan',
      FAKE_ACP_BUILT_MODE: '1',
      ...env,
    },
    options,
    { presetId: 'cline' },
  )
  return { ...fixture, bridge: await fixture.open() }
}
type Fixture = Awaited<ReturnType<typeof open>>

/** The mode Cline worked in, prompt by prompt. */
const worked = async ({ log }: Fixture) => (await log()).filter(entry => entry.event === 'built').map(entry => entry.mode)
const set = async ({ log }: Fixture) =>
  (await log())
    .filter(entry => entry.event === 'recv' && entry.method === 'session/set_config_option')
    .map(entry => entry.params as { configId: string; value: string })
    .map(({ configId, value }) => `${configId}=${value}`)
const shown = async ({ bridge }: Fixture, id: string) =>
  (await bridge.detail(id)).config?.find(option => option.id === 'mode')?.currentValue
const say = async (fixture: Fixture, id: string) => {
  await fixture.prompt(fixture.bridge, id, 'echo again')
  return settled(fixture.bridge, id)
}

it('works on in the mode that is chosen after it began', async () => {
  const fixture = await open()
  const id = await fixture.start(fixture.bridge, 'echo one')
  await settled(fixture.bridge, id)
  await fixture.bridge.setConfig!(id, 'mode', 'plan')
  expect(await shown(fixture, id)).toBe('plan')
  await say(fixture, id)
  await fixture.bridge.setConfig!(id, 'mode', 'act')
  // Nothing was built since, so there is nothing to build again.
  await fixture.bridge.setConfig!(id, 'mode', 'plan')
  await fixture.bridge.setConfig!(id, 'mode', 'act')
  await say(fixture, id)
  expect(await worked(fixture)).toEqual(['act', 'plan', 'act'])
  expect(await set(fixture)).toEqual(['mode=plan', 'provider=cline', 'mode=act', 'provider=cline', 'mode=plan', 'mode=act'])
})

it('begins in the mode of the draft without building anything twice', async () => {
  const fixture = await open()
  const id = await fixture.start(fixture.bridge, 'echo one', { config: [{ configId: 'mode', value: 'plan' }] })
  await settled(fixture.bridge, id)
  expect(await worked(fixture)).toEqual(['plan'])
  expect(await set(fixture)).toEqual(['mode=plan'])
})

it('comes back to its mode, provider and model in another process, which opens it on the defaults', async () => {
  const fixture = await open({}, { idleMs: 60 })
  const { bridge } = fixture
  const gone = (processes: number) =>
    vi.waitFor(async () => {
      const over = (await fixture.log()).filter(entry => entry.event === 'exit' || entry.event === 'signal')
      expect(new Set(over.map(entry => entry.pid)).size).toBe(processes)
    })
  const id = await fixture.start(bridge, 'echo one', { config: [{ configId: 'mode', value: 'plan' }] })
  await settled(bridge, id)
  await gone(1)
  await say(fixture, id)
  expect(await worked(fixture)).toEqual(['plan', 'plan'])
  expect((await set(fixture)).slice(1)).toEqual(['mode=plan', 'provider=cline'])

  await bridge.setConfig!(id, 'provider', 'cline-pass')
  await bridge.setConfig!(id, 'model', 'large')
  await gone(2)
  const before = (await set(fixture)).length
  await say(fixture, id)
  expect(await worked(fixture)).toEqual(['plan', 'plan', 'plan'])
  expect((await set(fixture)).slice(before)).toEqual(['provider=cline-pass', 'model=large', 'mode=plan'])
})

it('keeps a mode and a provider chosen while a turn runs for the next one, since a change would break the turn off', async () => {
  const fixture = await open()
  const { bridge } = fixture
  const id = await fixture.start(bridge, `steps ${JSON.stringify([{ say: 'at it' }, { wait: 400 }])}`)
  await until(bridge, id, detail => detail.liveText === 'at it')
  await bridge.setConfig!(id, 'mode', 'plan')
  await bridge.setConfig!(id, 'provider', 'cline-pass')
  await bridge.setConfig!(id, 'model', 'large')
  await settled(bridge, id)
  expect(await set(fixture)).toEqual(['model=large'])
  await say(fixture, id)
  expect(await worked(fixture)).toEqual(['act', 'plan'])
  expect(await shown(fixture, id)).toBe('plan')
  expect((await set(fixture)).slice(1)).toEqual(['provider=cline-pass', 'mode=plan'])
})

it('says so when Cline does not build it again, and shows the mode it goes on in', async () => {
  const fixture = await open({ FAKE_ACP_BUILT_MODE: 'fixed' })
  const { bridge } = fixture
  const id = await fixture.start(bridge, 'echo one')
  await settled(bridge, id)
  await expect(bridge.setConfig!(id, 'mode', 'plan')).rejects.toThrow(/会话仍在 act 模式/u)
  expect(await shown(fixture, id)).toBe('act')
  const detail = await say(fixture, id)
  expect(await worked(fixture)).toEqual(['act', 'act'])
  expect(systemText(detail)).not.toContain('无法确认')
  expect(await set(fixture)).toEqual(['mode=plan', 'provider=cline', 'mode=act'])
})
